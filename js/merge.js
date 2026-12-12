// Datenformat und Konfliktlösung.
//
// tasks.json: { format: 1, lists: { <id>: Liste }, tasks: { <id>: Aufgabe } }
// Jeder Eintrag hat einen eigenen Zeitstempel "updatedAt". Beim Zusammenführen zweier Stände
// gewinnt pro Eintrag die neuere Fassung. Gelöschte Einträge bleiben als Löschvermerk
// ({ id, deleted: true, updatedAt }) erhalten, damit sie auf anderen Geräten nicht wieder
// auftauchen. Löschvermerke werden nach TOMBSTONE_DAYS Tagen entfernt.

export const FORMAT = 1;
export const TOMBSTONE_DAYS = 180;

export function emptyDoc() {
  return { format: FORMAT, lists: {}, tasks: {} };
}

/** Übernimmt nur gültige Einträge; unbekannte Felder bleiben erhalten. */
export function normalizeDoc(raw) {
  const doc = emptyDoc();
  if (!raw || typeof raw !== 'object') return doc;
  for (const key of ['lists', 'tasks']) {
    const src = raw[key];
    if (!src || typeof src !== 'object') continue;
    for (const [id, rec] of Object.entries(src)) {
      if (rec && typeof rec === 'object' && rec.id === id && typeof rec.updatedAt === 'number') {
        doc[key][id] = rec;
      }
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

function mergeMap(x, y) {
  const out = { ...x };
  for (const [id, rec] of Object.entries(y)) {
    out[id] = out[id] ? newer(out[id], rec) : rec;
  }
  return out;
}

export function mergeDocs(a, b) {
  return {
    format: FORMAT,
    lists: mergeMap(a.lists, b.lists),
    tasks: mergeMap(a.tasks, b.tasks),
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
