// Wiederkehrende Aufgaben: Rechenregeln und Beschriftungen.
//
// Eine Wiederholung steht in der Aufgabe als repeat: { unit, interval, weekdays?, day?, month? }
//   unit      'day' | 'week' | 'month' | 'year'
//   interval  alle N Einheiten (1–99)
//   weekdays  nur bei 'week': Wochentage 0–6 (0 = Sonntag, wie Date.getDay)
//   day       bei 'month'/'year': Tag im Monat (1–31), damit z. B. „am 31.“ nicht abwandert
//   month     bei 'year': Monat 1–12
// Wird eine wiederkehrende Aufgabe abgehakt, entsteht eine neue mit dem nächsten Fälligkeitsdatum.

import { parseYmd, ymd, addDays } from './dates.js';

const UNITS = {
  day: ['Tag', 'Tage'],
  week: ['Woche', 'Wochen'],
  month: ['Monat', 'Monate'],
  year: ['Jahr', 'Jahre'],
};
export const UNIT_NAMES = Object.fromEntries(Object.entries(UNITS).map(([k, v]) => [k, v[1]]));
/** Wochentage in der Reihenfolge Mo–So (Werte wie Date.getDay). */
export const WEEKDAYS = [[1, 'Mo'], [2, 'Di'], [3, 'Mi'], [4, 'Do'], [5, 'Fr'], [6, 'Sa'], [0, 'So']];
const MONTHS = ['Jan.', 'Feb.', 'März', 'Apr.', 'Mai', 'Juni', 'Juli', 'Aug.', 'Sept.', 'Okt.', 'Nov.', 'Dez.'];

const clampInt = (v, min, max, dflt) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
};

/** Prüft und bereinigt eine Wiederholung; null, wenn sie nicht gültig ist. */
export function normalizeRepeat(r) {
  if (!r || typeof r !== 'object' || !UNITS[r.unit]) return null;
  const out = { unit: r.unit, interval: clampInt(r.interval, 1, 99, 1) };
  if (r.unit === 'week' && Array.isArray(r.weekdays)) {
    const w = [...new Set(r.weekdays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
    if (w.length) out.weekdays = w;
  }
  if ((r.unit === 'month' || r.unit === 'year') && r.day != null) out.day = clampInt(r.day, 1, 31, 1);
  if (r.unit === 'year' && r.month != null) out.month = clampInt(r.month, 1, 12, 1);
  return out;
}

/** Vorgaben aus dem Menü, passend zum Fälligkeitsdatum. */
export function presetRepeat(kind, due) {
  const d = parseYmd(due);
  switch (kind) {
    case 'daily': return { unit: 'day', interval: 1 };
    case 'weekdays': return { unit: 'week', interval: 1, weekdays: [1, 2, 3, 4, 5] };
    case 'weekly': return { unit: 'week', interval: 1, weekdays: [d.getDay()] };
    case 'monthly': return { unit: 'month', interval: 1, day: d.getDate() };
    case 'yearly': return { unit: 'year', interval: 1, day: d.getDate(), month: d.getMonth() + 1 };
    default: return null;
  }
}

/** Nach einer Änderung des Fälligkeitsdatums: Tag bzw. einzelnen Wochentag mitziehen. */
export function rebaseRepeat(repeat, due) {
  const r = normalizeRepeat(repeat);
  if (!r || !due) return r;
  const d = parseYmd(due);
  if (r.unit === 'week' && r.weekdays?.length === 1) r.weekdays = [d.getDay()];
  if (r.unit === 'month') r.day = d.getDate();
  if (r.unit === 'year') { r.day = d.getDate(); r.month = d.getMonth() + 1; }
  return r;
}

/** Monate addieren und dabei den Tag festhalten (31. → 28./29./30., danach wieder 31.). */
function addMonthsAnchored(due, months, anchorDay) {
  const d = parseYmd(due);
  const first = new Date(d.getFullYear(), d.getMonth() + months, 1);
  const daysInMonth = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  return ymd(new Date(first.getFullYear(), first.getMonth(), Math.min(anchorDay, daysInMonth)));
}

const mondayOf = (date) => {
  const x = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return x;
};

/** Ein Schritt weiter: der nächste Termin nach dem Datum due. */
function step(due, r) {
  switch (r.unit) {
    case 'day':
      return addDays(due, r.interval);
    case 'week': {
      if (!r.weekdays?.length) return addDays(due, 7 * r.interval);
      const m0 = mondayOf(parseYmd(due));
      for (let i = 1; i <= 7 * (r.interval + 1); i++) {
        const c = parseYmd(addDays(due, i));
        const weeks = Math.round((mondayOf(c) - m0) / (7 * 864e5));
        if (weeks % r.interval === 0 && r.weekdays.includes(c.getDay())) return ymd(c);
      }
      return addDays(due, 7 * r.interval);
    }
    case 'month':
      return addMonthsAnchored(due, r.interval, r.day || parseYmd(due).getDate());
    case 'year': {
      const d = parseYmd(due);
      return addMonthsAnchored(due, 12 * r.interval, r.day || d.getDate());
    }
    default:
      return null;
  }
}

/**
 * Nächstes Fälligkeitsdatum nach dem bisherigen. Lag die Aufgabe länger zurück, wird so weit
 * vorgerückt, dass der neue Termin nicht vor heute liegt (sonst wäre die neue gleich überfällig).
 */
export function nextDue(due, repeat, today = null) {
  const r = normalizeRepeat(repeat);
  if (!r || !due) return null;
  let next = step(due, r);
  for (let guard = 0; today && next && next < today && guard < 2000; guard++) next = step(next, r);
  return next;
}

/** Kurze Beschreibung, z. B. „Wöchentlich (Mo)“ oder „Alle 2 Wochen (Di, Do)“. */
export function repeatLabel(repeat) {
  const r = normalizeRepeat(repeat);
  if (!r) return '';
  const n = r.interval;
  const every = (single, plural) => (n === 1 ? single : `Alle ${n} ${plural}`);
  switch (r.unit) {
    case 'day':
      return every('Täglich', 'Tage');
    case 'week': {
      const w = r.weekdays || [];
      if (n === 1 && w.join() === '1,2,3,4,5') return 'Wochentags';
      const names = WEEKDAYS.filter(([d]) => w.includes(d)).map(([, name]) => name).join(', ');
      return every('Wöchentlich', 'Wochen') + (names ? ` (${names})` : '');
    }
    case 'month':
      return every('Monatlich', 'Monate') + (r.day ? ` (am ${r.day}.)` : '');
    case 'year':
      return every('Jährlich', 'Jahre') + (r.day && r.month ? ` (${r.day}. ${MONTHS[r.month - 1]})` : '');
    default:
      return '';
  }
}
