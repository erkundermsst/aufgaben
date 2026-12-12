// Übernahme aus Microsoft To Do über die offizielle Schnittstelle Microsoft Graph.
//
// Ablauf: Der Nutzer meldet sich im Graph Explorer von Microsoft an, erlaubt dort „Tasks.Read“ und
// kopiert den Zugangsschlüssel (gilt etwa eine Stunde). Die App liest damit Listen, Aufgaben,
// Schritte und Anhänge. Der Schlüssel wird nur an graph.microsoft.com geschickt und nicht gespeichert.
//
// Geprüft (Dez. 2026, mit ungültigem Schlüssel): graph.microsoft.com erlaubt Browser-Zugriffe (CORS).
// Laut Doku: persönliche Konten werden mit Tasks.Read unterstützt; Anhänge liefern ihren Inhalt
// (contentBytes) nur einzeln; „Mein Tag“ gibt es in der Schnittstelle nicht.

import { NetworkError } from './errors.js';
import { addDays } from './dates.js';
import { normalizeRepeat } from './repeat.js';

const GRAPH = 'https://graph.microsoft.com/v1.0';
const GRAPH_BETA = 'https://graph.microsoft.com/beta';
const DAYS = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };

export class GraphError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.name = 'GraphError';
    this.code = code;
    this.status = status;
  }
}

/** Kurze, stabile ID aus einer langen Graph-ID (damit eine zweite Übernahme nichts doppelt anlegt). */
export function hashId(s) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

// ---------------- Zugriff auf Microsoft Graph ----------------

export class GraphClient {
  constructor(token) {
    this.token = String(token || '').trim().replace(/^Bearer\s+/i, '').replace(/\s+/g, '');
  }

  async get(pathOrUrl) {
    return (await this.request(pathOrUrl)).json();
  }

  /** Rohe Datei (für „…/$value“). */
  async getBlob(pathOrUrl) {
    return (await this.request(pathOrUrl)).blob();
  }

  async request(pathOrUrl, attempt = 0) {
    const url = pathOrUrl.startsWith('https://') ? pathOrUrl : GRAPH + pathOrUrl;
    if (!url.startsWith('https://graph.microsoft.com/')) throw new GraphError('url', 'Unerwartete Adresse');
    let res;
    try {
      res = await fetch(url, {
        headers: { Authorization: `Bearer ${this.token}` },
        cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
      });
    } catch {
      throw new NetworkError('Microsoft ist nicht erreichbar (offline?)');
    }
    if (res.ok) return res;
    if (res.status === 429 && attempt < 3) {
      const header = res.headers.get('Retry-After');
      const wait = header !== null && Number.isFinite(Number(header)) ? Math.min(20, Number(header)) : 2;
      await new Promise((r) => setTimeout(r, wait * 1000));
      return this.request(pathOrUrl, attempt + 1);
    }
    let detail = '';
    try { detail = (await res.json())?.error?.code || ''; } catch { /* keine JSON-Antwort */ }
    if (res.status === 401) {
      throw new GraphError('auth', 'Der Zugangsschlüssel wird von Microsoft nicht angenommen (abgelaufen oder unvollständig kopiert). Bitte im Graph Explorer neu kopieren.', 401);
    }
    if (res.status === 403) {
      throw new GraphError('forbidden', 'Microsoft verweigert den Zugriff auf die Aufgaben. Bitte im Graph Explorer unter „Berechtigungen ändern“ (Modify permissions) „Tasks.Read“ erlauben und den Zugangsschlüssel danach neu kopieren.', 403);
    }
    throw new GraphError(`http_${res.status}`, `Microsoft antwortet mit HTTP ${res.status}${detail ? ` (${detail})` : ''}.`, res.status);
  }

  /** Alle Seiten einer Liste (folgt @odata.nextLink). */
  async getAll(path) {
    const out = [];
    let next = path;
    for (let guard = 0; next && guard < 200; guard++) {
      const page = await this.get(next);
      out.push(...(page.value || []));
      next = page['@odata.nextLink'] || null;
    }
    return out;
  }
}

const enc = encodeURIComponent;

export async function loadLists(client) {
  return client.getAll('/me/todo/lists');
}

/** Aufgaben einer Liste samt Schritten. Klappt das Mitladen der Schritte nicht, werden sie einzeln geholt. */
export async function loadTasks(client, listId) {
  const base = `/me/todo/lists/${enc(listId)}/tasks`;
  let tasks;
  try {
    tasks = await client.getAll(`${base}?$top=100&$expand=checklistItems`);
  } catch (e) {
    if (e.code !== 'http_400') throw e;
    tasks = await client.getAll(`${base}?$top=100`);
  }
  const missing = tasks.filter((t) => !Array.isArray(t.checklistItems));
  for (let i = 0; i < missing.length; i += 4) {
    await Promise.all(missing.slice(i, i + 4).map(async (t) => {
      t.checklistItems = await client.getAll(`${base}/${enc(t.id)}/checklistItems`);
    }));
  }
  return tasks;
}

/** Feste ID eines übernommenen Anhangs: So erkennt eine zweite Übernahme, was schon da ist. */
export const attachmentId = (graphId) => `ma${hashId(String(graphId))}`;

/**
 * Anhänge einer Aufgabe laden.
 * Bekanntes Problem (Microsoft-Forum, Okt. 2026): Bei privaten Konten lehnt Microsoft das Lesen der
 * Anhänge mit 401 ab, obwohl Listen und Aufgaben gehen. Dann wird die beta-Schnittstelle versucht; die
 * funktionierende merkt sich der Client. Klappt beides nicht: GraphError „attachments_denied“.
 * @param skip(graphId) true, wenn der Anhang schon übernommen ist (wird dann nicht geladen)
 * @returns [{ graphId, name, type, blob }]
 */
export async function loadAttachments(client, listId, taskId, skip = () => false) {
  const path = `/me/todo/lists/${enc(listId)}/tasks/${enc(taskId)}/attachments`;
  let list;
  for (const root of client.attachmentRoot ? [client.attachmentRoot] : [GRAPH, GRAPH_BETA]) {
    try {
      list = await client.getAll(root + path);
      client.attachmentRoot = root;
      break;
    } catch (e) {
      if (!['auth', 'forbidden'].includes(e.code)) throw e;
      if (root === GRAPH && !client.attachmentRoot) continue; // zweiter Versuch über beta
      throw new GraphError('attachments_denied', `Microsoft verweigert das Lesen der Anhänge (HTTP ${e.status}).`, e.status);
    }
  }
  const base = client.attachmentRoot + path;
  const out = [];
  for (const a of list) {
    if (skip(a.id)) continue;
    const full = await client.get(`${base}/${enc(a.id)}`);
    const type = full.contentType || a.contentType || '';
    let blob;
    if (full.contentBytes) {
      const bin = atob(full.contentBytes);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      blob = new Blob([bytes], { type });
    } else {
      blob = await client.getBlob(`${base}/${enc(a.id)}/$value`); // Inhalt fehlt in der Antwort: roh holen
    }
    out.push({ graphId: a.id, name: full.name || a.name || 'Anhang', type, blob });
  }
  return out;
}

// ---------------- Umwandeln ----------------

/**
 * Fälligkeitsdatum. To Do speichert den Tag oft als Mitternacht in der Zeitzone des Geräts,
 * umgerechnet nach UTC (Deutschland: 23:00 bzw. 22:00 Uhr am Vortag). Deshalb wird bei UTC auf
 * den nächstgelegenen Tag gerundet: ab 12 Uhr zählt der folgende Tag.
 */
export function convertDate(dt) {
  if (!dt?.dateTime) return null;
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})/.exec(dt.dateTime);
  if (!m) return null;
  const isUtc = !dt.timeZone || /^(utc|gmt|coordinated universal time)$/i.test(dt.timeZone);
  return isUtc && Number(m[2]) >= 12 ? addDays(m[1], 1) : m[1];
}

function toTimestamp(dt) {
  if (!dt) return null;
  const s = typeof dt === 'string' ? dt : dt.dateTime;
  if (!s) return null;
  const iso = s.replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(/[zZ]|[+-]\d{2}:\d{2}$/.test(iso) ? iso : `${iso}Z`);
  return Number.isFinite(ms) ? ms : null;
}

/** HTML aus dem Notizfeld in reinen Text umwandeln. */
export function bodyText(body) {
  if (!body?.content) return '';
  if ((body.contentType || 'text').toLowerCase() !== 'html') return body.content.trim();
  const html = body.content.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li)>/gi, '\n');
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return (doc.body.textContent || '').replace(/ /g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Wiederholung umwandeln. „Jeden ersten Montag“ (relativeMonthly/-Yearly) kennt unsere App nicht;
 * daraus wird monatlich bzw. jährlich am Tag des Fälligkeitsdatums (approx = true).
 */
export function convertRecurrence(rec, due) {
  const p = rec?.pattern;
  if (!p || !due) return { repeat: null, approx: false };
  const interval = p.interval || 1;
  const dueDate = new Date(`${due}T12:00`);
  switch (p.type) {
    case 'daily':
      return { repeat: normalizeRepeat({ unit: 'day', interval }), approx: false };
    case 'weekly': {
      const weekdays = (p.daysOfWeek || []).map((d) => DAYS[String(d).toLowerCase()]).filter((d) => d != null);
      return { repeat: normalizeRepeat({ unit: 'week', interval, weekdays: weekdays.length ? weekdays : [dueDate.getDay()] }), approx: false };
    }
    case 'absoluteMonthly':
      return { repeat: normalizeRepeat({ unit: 'month', interval, day: p.dayOfMonth || dueDate.getDate() }), approx: false };
    case 'absoluteYearly':
      return { repeat: normalizeRepeat({ unit: 'year', interval, day: p.dayOfMonth || dueDate.getDate(), month: p.month || dueDate.getMonth() + 1 }), approx: false };
    case 'relativeMonthly':
      return { repeat: normalizeRepeat({ unit: 'month', interval, day: dueDate.getDate() }), approx: true };
    case 'relativeYearly':
      return { repeat: normalizeRepeat({ unit: 'year', interval, day: dueDate.getDate(), month: dueDate.getMonth() + 1 }), approx: true };
    default:
      return { repeat: null, approx: true };
  }
}

/** Eine To-Do-Aufgabe in eine Aufgabe dieser App umwandeln. */
export function convertTask(t, listId, now = Date.now()) {
  const due = convertDate(t.dueDateTime);
  const { repeat, approx } = convertRecurrence(t.recurrence, due);
  const done = t.status === 'completed';
  const created = toTimestamp(t.createdDateTime) || now;
  return {
    task: {
      id: `ms${hashId(t.id)}`,
      listId,
      title: String(t.title || '').replace(/\s+/g, ' ').trim() || '(ohne Titel)',
      note: bodyText(t.body),
      due,
      done,
      doneAt: done ? (toTimestamp(t.completedDateTime) || now) : null,
      important: t.importance === 'high',
      myDay: null,
      repeat,
      steps: (t.checklistItems || []).map((c) => ({
        id: `s${hashId(c.id || c.displayName || '')}`,
        title: String(c.displayName || '').replace(/\s+/g, ' ').trim() || '(Schritt)',
        done: !!c.isChecked,
      })),
      attachments: [],
      createdAt: created,
      updatedAt: now,
    },
    approxRepeat: approx && !!repeat,
    hasReminder: !!t.isReminderOn,
    hasAttachments: !!t.hasAttachments,
  };
}

/** Listen, die übernommen werden können (ohne „Gekennzeichnete E-Mails“). */
export function importableLists(lists) {
  return lists.filter((l) => l.wellknownListName !== 'flaggedEmails');
}

export const isDefaultList = (l) => l.wellknownListName === 'defaultList';

/**
 * Plant die Übernahme: ordnet die To-Do-Listen den Listen dieser App zu und wandelt die Aufgaben um.
 * - „Aufgaben“ (defaultList) → Standardliste „Aufgaben“
 * - gibt es schon eine Liste mit demselben Namen, wird sie benutzt, sonst wird eine neue angelegt
 * @param existingLists Listen dieser App ({ id, name, order })
 * @param data          [{ list: Graph-Liste, tasks: Graph-Aufgaben }]
 * @param options       { includeDone, selected: Set der Graph-Listen-IDs, inboxId, now }
 */
export function planImport(existingLists, data, { includeDone = false, selected = null, inboxId = 'inbox', now = Date.now() } = {}) {
  const byName = new Map(existingLists.map((l) => [String(l.name).trim().toLowerCase(), l.id]));
  let order = Math.max(0, ...existingLists.map((l) => l.order ?? 0));
  const lists = [];
  const tasks = [];
  const attachmentJobs = [];
  const usedLists = new Set();
  const stats = { tasks: 0, done: 0, steps: 0, repeats: 0, approxRepeats: 0, reminders: 0, attachments: 0, skippedDone: 0 };
  for (const { list, tasks: graphTasks } of data) {
    if (list.wellknownListName === 'flaggedEmails') continue;
    if (selected && !selected.has(list.id)) continue;
    let listId;
    if (isDefaultList(list)) {
      listId = inboxId;
    } else {
      const name = String(list.displayName || 'Liste').replace(/\s+/g, ' ').trim() || 'Liste';
      listId = byName.get(name.toLowerCase());
      if (!listId) {
        listId = `msl${hashId(list.id)}`;
        lists.push({ id: listId, name, order: ++order, createdAt: now, updatedAt: now });
        byName.set(name.toLowerCase(), listId);
      }
    }
    for (const gt of graphTasks) {
      const c = convertTask(gt, listId, now);
      if (c.task.done && !includeDone) { stats.skippedDone++; continue; }
      tasks.push(c.task);
      usedLists.add(listId);
      stats.tasks++;
      if (c.task.done) stats.done++;
      stats.steps += c.task.steps.length;
      if (c.task.repeat) stats.repeats++;
      if (c.approxRepeat) stats.approxRepeats++;
      if (c.hasReminder) stats.reminders++;
      if (c.hasAttachments) stats.attachments++;
      if (c.hasAttachments) attachmentJobs.push({ taskId: c.task.id, graphListId: list.id, graphTaskId: gt.id });
    }
  }
  stats.lists = usedLists.size;
  return { lists, tasks, attachmentJobs, stats };
}
