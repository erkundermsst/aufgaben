// Suche über alle Listen: Titel, Notiz, Schritte und Namen von Anhängen.
// Groß-/Kleinschreibung und Akzente zählen nicht („mull“ findet „Müll“, „strasse“ findet „Straße“).
// Bei mehreren Wörtern müssen alle vorkommen, egal wo.

const MARKS = /\p{M}+/gu;

/** Vergleichbare Fassung eines Textes: klein, ohne Akzente, ß → ss. */
export function fold(s) {
  return String(s ?? '').normalize('NFD').replace(MARKS, '').toLocaleLowerCase('de-DE').replace(/ß/g, 'ss');
}

/** Wie fold, merkt sich aber zu jedem Zeichen die Stelle im Originaltext (für Textausschnitte). */
export function foldWithMap(s) {
  let text = '';
  const map = [];
  let i = 0;
  for (const ch of String(s ?? '')) {
    const f = fold(ch);
    for (let k = 0; k < f.length; k++) map.push(i);
    text += f;
    i += ch.length;
  }
  map.push(i);
  return { text, map };
}

/** Suchwörter aus der Eingabe. */
export function parseQuery(q) {
  return fold(q).split(/\s+/).filter(Boolean);
}

/** Ausschnitt rund um den ersten Treffer, z. B. „… Belege im Ordner Steuer …“. */
export function snippet(text, words, before = 25, total = 90) {
  const flat = (s) => s.replace(/\s+/g, ' ').trim();
  const src = String(text ?? '');
  const { text: f, map } = foldWithMap(src);
  let pos = -1;
  for (const w of words) {
    const p = f.indexOf(w);
    if (p >= 0 && (pos < 0 || p < pos)) pos = p;
  }
  if (pos < 0) {
    const all = flat(src);
    return all.length > total ? all.slice(0, total - 1) + '…' : all;
  }
  const start = map[pos];
  let from = Math.max(0, start - before);
  if (from > 0) { // nicht mitten im Wort beginnen
    const space = src.slice(from, start).search(/\s/);
    if (space >= 0) from += space + 1;
  }
  const to = Math.min(src.length, from + total);
  return (from > 0 ? '… ' : '') + flat(src.slice(from, to)) + (to < src.length ? ' …' : '');
}

/**
 * Prüft eine Aufgabe. Liefert null (kein Treffer) oder { rank, hint }:
 * rank 0 = alle Wörter im Titel, 1 = einige, 2 = keins (Treffer nur in Notiz, Schritten, Anhängen).
 * hint zeigt, wo ein Wort außerhalb des Titels gefunden wurde: { kind: 'note'|'step'|'att', text }.
 */
export function matchTask(task, words) {
  if (!words.length) return null;
  const fields = [
    { kind: 'title', text: task.title || '' },
    { kind: 'note', text: task.note || '' },
    ...(task.steps || []).map((s) => ({ kind: 'step', text: s.title || '' })),
    ...(task.attachments || []).map((a) => ({ kind: 'att', text: a.name || '' })),
  ];
  for (const x of fields) x.folded = fold(x.text);
  const all = fields.map((x) => x.folded).join('\n');
  if (!words.every((w) => all.includes(w))) return null;

  const missing = words.filter((w) => !fields[0].folded.includes(w));
  let hint = null;
  if (missing.length) {
    const hit = fields.slice(1).find((x) => missing.some((w) => x.folded.includes(w)));
    if (hit) hint = { kind: hit.kind, text: hit.kind === 'note' ? snippet(hit.text, missing) : hit.text };
  }
  const rank = missing.length === 0 ? 0 : missing.length < words.length ? 1 : 2;
  return { rank, hint };
}
