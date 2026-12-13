// Eingang: Aufgaben, die als kleine Textdatei in den Dropbox-Ordner „Eingang“ gelegt wurden, z. B. per
// Kurzbefehl vom iPhone-Sperrbildschirm. Die App macht beim Abgleich Aufgaben daraus und löscht die Dateien.
//
// Der Inhalt gilt als unsicher (jeder mit Zugriff auf die Dropbox könnte Dateien hineinlegen):
// nur Textdateien (.txt oder ohne Endung), höchstens 16 KB und 20 Stück pro Durchgang, nur Text,
// Steuerzeichen werden entfernt. Andere Dateien im Ordner bleiben unberührt.

import { INBOX_ID } from './store.js';
import { presetRepeat } from './repeat.js';

export const INBOX_MAX_BYTES = 16 * 1024;
export const INBOX_MAX_FILES = 20;
const TITLE_MAX = 500;
const NOTE_MAX = 5000;
// Steuerzeichen (außer Tabulator und Zeilenumbruch), unsichtbare Zeichen und Schreibrichtungs-Umschalter,
// mit denen sich ein Titel anders anzeigen ließe, als er ist
const INVISIBLE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g;

const cut = (s, n) => [...s].slice(0, n).join('');

/**
 * Text einer Eingangsdatei → { title, note } oder null (leer).
 * Erste nicht leere Zeile = Titel, der Rest = Notiz.
 */
export function parseInboxText(text) {
  const lines = String(text ?? '').slice(0, INBOX_MAX_BYTES).replace(/\r\n?/g, '\n').replace(INVISIBLE, '').split('\n');
  const first = lines.findIndex((l) => l.trim());
  if (first < 0) return null;
  const title = cut(lines[first].replace(/\s+/g, ' ').trim(), TITLE_MAX);
  const note = cut(lines.slice(first + 1).join('\n').trim(), NOTE_MAX);
  return { title, note };
}

/**
 * Aufgaben-ID aus der Dropbox-ID der Datei. Holen zwei Geräte dieselbe Datei gleichzeitig ab, entsteht
 * so trotzdem nur eine Aufgabe; eine schon gelöschte wird nicht wieder angelegt.
 */
export function inboxTaskId(fileId) {
  const m = /^id:([A-Za-z0-9_\-+=]{1,200})$/.exec(String(fileId ?? ''));
  return m ? 'in' + m[1].replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 100) : null;
}

/**
 * Dateiendung, wenn es eine echte ist („txt“, „jpg“ …), sonst ''. Ein Kurzbefehl benennt Dateien oft mit
 * Datum und Uhrzeit („Aufgabe 13.12.2026 14.05.33“) – „33“ ist dann keine Endung.
 */
function extensionOf(name) {
  const m = /\.([^.]*)$/.exec(name);
  return m && /^[a-z][a-z0-9]{0,5}$/i.test(m[1]) ? m[1].toLowerCase() : '';
}

/** Nur kleine Textdateien (.txt oder ohne Endung) mit gültiger ID, älteste zuerst, höchstens INBOX_MAX_FILES. */
export function pickInboxFiles(files) {
  return (Array.isArray(files) ? files : [])
    .filter((f) => f && typeof f.name === 'string' && !f.name.startsWith('.') && ['txt', ''].includes(extensionOf(f.name))
      && Number.isFinite(f.size) && f.size <= INBOX_MAX_BYTES && inboxTaskId(f.id))
    .sort((a, b) => String(a.modified ?? '').localeCompare(String(b.modified ?? '')))
    .slice(0, INBOX_MAX_FILES);
}

/**
 * Holt den Eingang ab: legt Aufgaben an (wie in „Geplant“: heute fällig, bei daily täglich) und löscht
 * die abgeholten Dateien. Andere Dateien im Ordner bleiben unberührt.
 * @param cloud Objekt mit inboxFiles(), readInboxFile(id, maxBytes), deleteInboxFile(id)
 * @returns { added, ids }
 */
export async function processInbox(store, cloud, { today, daily }) {
  const files = pickInboxFiles(await cloud.inboxFiles());
  const records = [];
  const done = []; // Datei-IDs, die gelöscht werden dürfen
  for (const f of files) {
    let text;
    try {
      text = await cloud.readInboxFile(f.id, INBOX_MAX_BYTES);
    } catch (e) {
      if (e.name === 'NetworkError') break; // offline: beim nächsten Abgleich weiter
      continue; // z. B. inzwischen von einem anderen Gerät abgeholt oder zu groß: liegen lassen
    }
    if (text.includes('\u0000')) continue; // kein Text (z. B. ein Bild ohne Endung): liegen lassen
    const parsed = parseInboxText(text);
    done.push(f.id);
    if (!parsed) continue; // leere Datei: nur wegräumen
    const now = Date.now();
    const task = {
      id: inboxTaskId(f.id), listId: INBOX_ID, title: parsed.title, note: parsed.note,
      due: today, done: false, doneAt: null, important: false, myDay: null, steps: [], attachments: [],
      createdAt: now, updatedAt: now,
    };
    if (daily) task.repeat = presetRepeat('daily', today);
    records.push(task);
  }
  const { addedIds } = records.length ? store.importRecords([], records) : { addedIds: new Set() };
  // Erst löschen, wenn die Aufgaben sicher auf dem Gerät gespeichert sind
  if (!store.saveError) {
    for (const id of done) {
      try { await cloud.deleteInboxFile(id); } catch (e) { if (e.name === 'NetworkError') break; }
    }
  }
  return { added: addedIds.size, ids: [...addedIds] };
}
