// Anhänge: Hilfsfunktionen und das Aufräumen gelöschter Dateien in Dropbox.
//
// Ein Anhang ist in der Aufgabe gespeichert als { id, fileId, name, size, type, addedAt }.
// Die Datei selbst liegt im App-Ordner von Dropbox unter attachments und wird über ihre
// Datei-ID (fileId, beginnt mit "id:") gefunden – auch wenn sie dort umbenannt wird.

export const MAX_BYTES = 100 * 1024 * 1024;

/** Dateiname, den Dropbox sicher annimmt (keine Schrägstriche, Steuerzeichen usw.). */
export function safeFileName(name) {
  let n = String(name || '').normalize('NFC')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '');
  if (!n) n = 'Anhang';
  if (n.length > 150) {
    const dot = n.lastIndexOf('.');
    const ext = dot > 0 && n.length - dot <= 10 ? n.slice(dot) : '';
    n = n.slice(0, 150 - ext.length).trim() + ext;
  }
  return n;
}

const NUM1 = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1 });

export function formatSize(bytes) {
  const b = Math.max(0, Number(bytes) || 0);
  if (b < 1024) return `${b} Byte`;
  if (b < 1024 * 1024) return `${Math.round(b / 1024)} KB`;
  if (b < 1024 ** 3) return `${NUM1.format(b / 1024 / 1024)} MB`;
  return `${NUM1.format(b / 1024 ** 3)} GB`;
}

const SHORT_DATE = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
export const formatShortDate = (ts) => (ts ? SHORT_DATE.format(new Date(ts)) : '');

const extOf = (name) => {
  const m = /\.([a-z0-9]{1,8})$/i.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
};

const IMAGE = ['jpg', 'jpeg', 'png', 'gif', 'heic', 'heif', 'webp', 'bmp', 'tif', 'tiff', 'svg'];
const DOC = ['doc', 'docx', 'odt', 'rtf', 'txt', 'pages', 'md'];
const SHEET = ['xls', 'xlsx', 'ods', 'csv', 'numbers'];

/** Art der Datei, bestimmt die Farbe des Kästchens: pdf, image, doc, sheet oder other. */
export function fileKind(name, type = '') {
  const ext = extOf(name);
  const t = String(type || '');
  if (ext === 'pdf' || t === 'application/pdf') return 'pdf';
  if (t.startsWith('image/') || IMAGE.includes(ext)) return 'image';
  if (DOC.includes(ext)) return 'doc';
  if (SHEET.includes(ext)) return 'sheet';
  return 'other';
}

const TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  heic: 'image/heic', heif: 'image/heif', bmp: 'image/bmp', svg: 'image/svg+xml', pdf: 'application/pdf',
  mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/mp4', mp3: 'audio/mpeg', m4a: 'audio/mp4',
  wav: 'audio/wav', txt: 'text/plain',
};

/** Dateityp aus der Endung, falls beim Hochladen keiner bekannt war (für die Anzeige). */
export function guessType(name) {
  return TYPES[extOf(name)] || 'application/octet-stream';
}

/** Kurzer Text im Kästchen vor dem Dateinamen, z. B. "PDF" oder "JPG". */
export function badgeText(name, type = '') {
  const ext = extOf(name);
  if (ext && ext.length <= 4) return ext.toUpperCase();
  return fileKind(name, type) === 'image' ? 'BILD' : 'DATEI';
}

/** Verständliche Fehlermeldung für Cloud-Fehler beim Hochladen und Öffnen. */
export function cloudErrorText(e, label = 'Dropbox') {
  if (e?.name === 'NetworkError') return `Keine Verbindung zu ${label}.`;
  if (e?.isFull) return `Ihr ${label}-Speicher ist voll.`;
  if (e?.code === 'missing_scope') return e.message;
  if (e?.isAuth) return `Die ${label}-Anmeldung ist ungültig – bitte in den Einstellungen neu verbinden.`;
  return e?.message || String(e);
}

/**
 * Löscht in Dropbox die Dateien gelöschter Anhänge (Warteschlange im Store).
 * Wird nach einem erfolgreichen Abgleich aufgerufen: Ist ein Anhang inzwischen wieder in einer
 * Aufgabe eingetragen (z. B. weil ein anderes Gerät die Aufgabe später geändert hat), bleibt
 * seine Datei erhalten.
 * @returns Anzahl der gelöschten Dateien
 */
export async function processPendingDeletes(store, cloud, now = Date.now()) {
  if (!cloud.isConnected()) return 0;
  const due = store.pendingFileDeletes().filter((p) => p.notBefore <= now);
  if (!due.length) return 0;
  const inUse = store.referencedFileIds();
  let deleted = 0;
  for (const p of due) {
    if (inUse.has(String(p.fileId))) {
      store.dropFileDelete(p.fileId);
      continue;
    }
    try {
      await cloud.deleteFile(p.fileId);
      store.dropFileDelete(p.fileId);
      deleted++;
    } catch (e) {
      if (e.code === 'bad_file_id') { store.dropFileDelete(p.fileId); continue; } // kein gültiger Verweis: nie löschen
      if (e.name === 'NetworkError' || e.isAuth) break; // später noch einmal
      if (!store.fileDeleteFailed(p.fileId)) console.warn('Anhang konnte in Dropbox nicht gelöscht werden', p.fileId, e);
    }
  }
  return deleted;
}
