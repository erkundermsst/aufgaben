// Datenformat und Konfliktlösung.
//
// tasks.json: { format: 1, lists: { <id>: Liste }, tasks: { <id>: Aufgabe } }
// Jeder Eintrag hat einen eigenen Zeitstempel "updatedAt". Beim Zusammenführen zweier Stände
// gewinnt pro Eintrag die neuere Fassung; bei Aufgaben getrennt für die Schritte (stepsAt) und
// alles Übrige (baseAt), damit ein neues Datum keine alte Schrittliste zurückholt. Gelöschte Einträge bleiben als Löschvermerk
// ({ id, deleted: true, updatedAt }) erhalten, damit sie auf anderen Geräten nicht wieder
// auftauchen. Löschvermerke werden nach TOMBSTONE_DAYS Tagen entfernt.

import { normalizeRepeat } from './repeat.js';

export const FORMAT = 1;
export const TOMBSTONE_DAYS = 180;

export function emptyDoc() {
  return { format: FORMAT, lists: {}, tasks: {} };
}

// ---------- Prüfen der Daten ----------
// tasks.json kommt von außen (Dropbox) und könnte beschädigt oder manipuliert sein. Bevor die App
// etwas davon verwendet, bekommt jedes bekannte Feld den erwarteten Typ; Unpassendes wird ersetzt.
// So kann eine fehlerhafte Datei die App weder lahmlegen noch interne Tabellen verbiegen.

/** Namen, die in JavaScript-Objekten eine Sonderbedeutung haben – nie als ID annehmen. */
const BAD_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v, max) => (typeof v === 'string' ? v : v == null ? '' : String(v)).slice(0, max);
const num = (v, fallback) => (Number.isFinite(v) ? v : fallback);
const day = (v) => (typeof v === 'string' && DAY.test(v) ? v : null);

function cleanStep(s) {
  return { ...s, id: text(s.id, 100), title: text(s.title, 2000), done: s.done === true };
}

function cleanAttachment(a) {
  return {
    ...a,
    id: text(a.id, 100),
    fileId: text(a.fileId, 300),
    name: text(a.name, 300) || 'Anhang',
    size: num(a.size, 0),
    type: text(a.type, 200),
    addedAt: num(a.addedAt, 0),
  };
}

function cleanTask(t) {
  if (t.deleted) return { id: t.id, deleted: true, updatedAt: t.updatedAt };
  const out = {
    ...t,
    listId: typeof t.listId === 'string' && !BAD_IDS.has(t.listId) ? t.listId : 'inbox',
    title: text(t.title, 2000),
    note: text(t.note, 100_000),
    due: day(t.due),
    done: t.done === true,
    doneAt: Number.isFinite(t.doneAt) ? t.doneAt : null,
    important: t.important === true,
    myDay: day(t.myDay),
    steps: Array.isArray(t.steps) ? t.steps.filter(isObj).slice(0, 500).map(cleanStep) : [],
    attachments: Array.isArray(t.attachments) ? t.attachments.filter(isObj).slice(0, 200).map(cleanAttachment) : [],
    createdAt: num(t.createdAt, t.updatedAt),
  };
  for (const k of ['stepsAt', 'baseAt']) if (k in t && !Number.isFinite(t[k])) delete out[k];
  if ('repeat' in t) out.repeat = normalizeRepeat(t.repeat);
  return out;
}

function cleanList(l) {
  if (l.deleted) return { id: l.id, deleted: true, updatedAt: l.updatedAt };
  return { ...l, name: text(l.name, 200) || 'Liste', order: num(l.order, 0), createdAt: num(l.createdAt, 0) };
}

/** Übernimmt nur gültige Einträge und bringt ihre Felder in Form; unbekannte Felder bleiben erhalten. */
export function normalizeDoc(raw) {
  const doc = emptyDoc();
  if (!isObj(raw)) return doc;
  for (const [key, clean] of [['lists', cleanList], ['tasks', cleanTask]]) {
    const src = raw[key];
    if (!isObj(src)) continue;
    for (const [id, rec] of Object.entries(src)) {
      if (BAD_IDS.has(id) || id.length > 200) continue;
      if (isObj(rec) && rec.id === id && Number.isFinite(rec.updatedAt)) doc[key][id] = clean(rec);
    }
  }
  return doc;
}

function newer(a, b) {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
  // Gleicher Zeitstempel: Löschen gewinnt, sonst eindeutige (geräteunabhängige) Wahl
  if (!!a.deleted !== !!b.deleted) return a.deleted ? a : b;
  return stableStringify(a) >= stableStringify(b) ? a : b;
}

/**
 * Wann wurden die Schritte (stepsAt) und wann die übrigen Angaben (baseAt) zuletzt geändert?
 * Ohne diese Felder, oder wenn updatedAt jünger ist als beide (Änderung durch eine ältere App-Version,
 * „Rückgängig“ nach dem Löschen), gilt updatedAt für beides.
 */
export function partTimes(t) {
  const { stepsAt, baseAt, updatedAt } = t;
  if (!Number.isFinite(stepsAt) || !Number.isFinite(baseAt) || Math.max(stepsAt, baseAt) !== updatedAt) {
    return { stepsAt: updatedAt, baseAt: updatedAt };
  }
  return { stepsAt, baseAt };
}

/** Schritte und übrige Angaben einer Aufgabe getrennt zusammenführen: Je Teil gewinnt die neuere Fassung. */
function mergeTask(a, b) {
  const win = newer(a, b);
  if (a.deleted || b.deleted) return win;
  const lose = win === a ? b : a;
  const w = partTimes(win);
  const l = partTimes(lose);
  const steps = l.stepsAt > w.stepsAt ? lose : win;
  const base = l.baseAt > w.baseAt ? lose : win;
  if (steps === base) return win;
  const stepsAt = Math.max(w.stepsAt, l.stepsAt);
  const baseAt = Math.max(w.baseAt, l.baseAt);
  return { ...base, steps: steps.steps, stepsAt, baseAt, updatedAt: Math.max(stepsAt, baseAt) };
}

function mergeMap(x, y, pick) {
  const out = { ...x };
  for (const [id, rec] of Object.entries(y)) {
    out[id] = out[id] ? pick(out[id], rec) : rec;
  }
  return out;
}

export function mergeDocs(a, b) {
  return {
    format: FORMAT,
    lists: mergeMap(a.lists, b.lists, newer),
    tasks: mergeMap(a.tasks, b.tasks, mergeTask),
  };
}

export function pruneTombstones(doc, now = Date.now()) {
  const limit = now - TOMBSTONE_DAYS * 864e5;
  const out = emptyDoc();
  for (const key of ['lists', 'tasks']) {
    for (const [id, rec] of Object.entries(doc[key])) {
      if (!(rec.deleted && rec.updatedAt < limit)) out[key][id] = rec;
    }
  }
  return out;
}

/** JSON mit sortierten Schlüsseln, damit zwei inhaltsgleiche Stände gleich aussehen. */
export function stableStringify(v) {
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort()
      .filter((k) => v[k] !== undefined)
      .map((k) => JSON.stringify(k) + ':' + stableStringify(v[k]))
      .join(',') + '}';
  }
  return JSON.stringify(v) ?? 'null';
}

export function sameDoc(a, b) {
  return stableStringify(a) === stableStringify(b);
}
