// Datumsfunktionen. Fälligkeitsdaten werden als "JJJJ-MM-TT" (lokales Datum) gespeichert.

const pad = (n) => String(n).padStart(2, '0');

export function ymd(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function todayStr(now = new Date()) {
  return ymd(now);
}

export function parseYmd(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function addDays(s, n) {
  const d = parseYmd(s);
  d.setDate(d.getDate() + n);
  return ymd(d);
}

/** Nächster Montag nach dem angegebenen Tag (für „Nächste Woche“). */
export function nextMonday(s) {
  const d = parseYmd(s);
  const delta = ((8 - d.getDay()) % 7) || 7;
  return addDays(s, delta);
}

/** 'overdue' | 'today' | 'future' | null (kein Datum oder erledigt) */
export function dueState(task, today) {
  if (!task.due || task.done) return null;
  if (task.due < today) return 'overdue';
  if (task.due === today) return 'today';
  return 'future';
}

const fmtShort = new Intl.DateTimeFormat('de-DE', { weekday: 'short', day: 'numeric', month: 'short' });
const fmtYear = new Intl.DateTimeFormat('de-DE', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const fmtLong = new Intl.DateTimeFormat('de-DE', { weekday: 'long', day: 'numeric', month: 'long' });
const fmtDateTime = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short' });
const fmtTime = new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit' });
const fmtDayTime = new Intl.DateTimeFormat('de-DE', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });

export function formatDue(s, today) {
  if (s === today) return 'Heute';
  if (s === addDays(today, 1)) return 'Morgen';
  if (s === addDays(today, -1)) return 'Gestern';
  const d = parseYmd(s);
  return (d.getFullYear() === parseYmd(today).getFullYear() ? fmtShort : fmtYear).format(d);
}

export function formatLongDate(d) {
  return fmtLong.format(d);
}

export function formatDateTime(ts) {
  return fmtDateTime.format(ts);
}

export function formatSyncTime(ts) {
  if (!ts) return '–';
  const d = new Date(ts);
  return ymd(d) === todayStr() ? fmtTime.format(d) : fmtDayTime.format(d);
}
