// Lokaler Datenbestand: liegt im Browser (localStorage), funktioniert offline.
// Jede Änderung bekommt einen Zeitstempel und markiert den Bestand als "noch nicht hochgeladen".

import { emptyDoc, normalizeDoc, mergeDocs, partTimes, pruneTombstones } from './merge.js';
import { dueState } from './dates.js';
import { nextDue, normalizeRepeat, rebaseRepeat } from './repeat.js';

export const INBOX_ID = 'inbox';
/** So lange kann „Rückgängig“ eine gelöschte Aufgabe samt Anhängen zurückholen. */
export const FILE_DELETE_GRACE_MS = 20_000;
const KEY_DOC = 'aufgaben.doc.v1';
const KEY_META = 'aufgaben.meta.v1';
const MAX_DELETE_TRIES = 5;

const fileIdsOf = (task) => (task?.attachments || []).map((a) => a.fileId).filter((f) => f != null);

export function newId(prefix = '') {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return prefix + Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('');
}

/** Neuer Zeitstempel, garantiert jünger als die bisherige Fassung (auch bei verstellter Uhr). */
function stamp(prev) {
  return Math.max(Date.now(), (prev?.updatedAt ?? 0) + 1);
}

/** Zeitstempel für eine geänderte Aufgabe; Schritte und übrige Angaben werden getrennt gezählt. */
function taskStamps(prev, { steps = false, base = false }) {
  const updatedAt = stamp(prev);
  const old = partTimes(prev);
  return { stepsAt: steps ? updatedAt : old.stepsAt, baseAt: base ? updatedAt : old.baseAt, updatedAt };
}

export class Store extends EventTarget {
  constructor(storage = globalThis.localStorage) {
    super();
    this.storage = storage;
    this.version = 0; // zählt lokale Änderungen (nur im Speicher)
    this.saveError = null;
    this.load();
    if (typeof window !== 'undefined' && storage === globalThis.localStorage) {
      // Änderungen aus einem anderen Tab desselben Browsers übernehmen
      window.addEventListener('storage', (e) => {
        if (e.key !== KEY_DOC && e.key !== KEY_META) return;
        this.load();
        this.version++;
        this.emit(false);
      });
    }
  }

  // ---------- Laden / Speichern ----------

  load() {
    this.doc = pruneTombstones(normalizeDoc(this.readJson(KEY_DOC) ?? emptyDoc()));
    this.meta = { dirty: false, remoteVersion: null, lastSync: 0, ...(this.readJson(KEY_META) ?? {}) };
    if (!Array.isArray(this.meta.pendingDeletes)) this.meta.pendingDeletes = [];
    this.ensureInbox();
  }

  readJson(key) {
    try {
      const s = this.storage.getItem(key);
      return s ? JSON.parse(s) : null;
    } catch {
      return null;
    }
  }

  /**
   * Löscht alle Aufgaben dieses Geräts aus dem Browser (beim Trennen, z. B. an einem fremden Rechner).
   * Danach wird nichts mehr gespeichert; die App lädt die Seite gleich neu.
   */
  wipe() {
    this.wiped = true;
    for (const key of [KEY_DOC, KEY_META]) {
      try { this.storage.removeItem(key); } catch { /* egal */ }
    }
  }

  persist() {
    if (this.wiped) return;
    try {
      this.storage.setItem(KEY_DOC, JSON.stringify(this.doc));
      this.storage.setItem(KEY_META, JSON.stringify(this.meta));
      this.saveError = null;
    } catch (e) {
      this.saveError = e;
      console.error('Speichern im Browser fehlgeschlagen', e);
    }
  }

  emit(local) {
    this.dispatchEvent(new CustomEvent('change', { detail: { local } }));
  }

  /** Mehrere Änderungen als eine: gespeichert, gemeldet und abgeglichen wird erst am Ende. */
  batch(fn) {
    if (this.batching) return fn();
    this.batching = true;
    this.batchChanged = false;
    try {
      return fn();
    } finally {
      this.batching = false;
      if (this.batchChanged) this.commit();
    }
  }

  commit() {
    if (this.batching) { this.batchChanged = true; return; }
    this.version++;
    this.meta.dirty = true;
    this.persist();
    this.emit(true);
  }

  /** Die Standardliste "Aufgaben" hat auf allen Geräten dieselbe ID, damit sie nicht doppelt entsteht. */
  ensureInbox() {
    const l = this.doc.lists[INBOX_ID];
    if (!l || l.deleted) {
      this.doc.lists[INBOX_ID] = { id: INBOX_ID, name: 'Aufgaben', order: 0, createdAt: 0, updatedAt: l ? stamp(l) : 0 };
    }
  }

  // ---------- Abfragen ----------

  list(id) {
    const l = this.doc.lists[id];
    return l && !l.deleted ? l : null;
  }

  lists() {
    return Object.values(this.doc.lists)
      .filter((l) => !l.deleted)
      .sort((a, b) => {
        if (a.id === INBOX_ID) return -1;
        if (b.id === INBOX_ID) return 1;
        return (a.order ?? 0) - (b.order ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0);
      });
  }

  task(id) {
    const t = this.doc.tasks[id];
    return t && !t.deleted ? t : null;
  }

  tasks() {
    return Object.values(this.doc.tasks).filter((t) => !t.deleted);
  }

  /** Liste einer Aufgabe; wurde die Liste auf einem anderen Gerät gelöscht, landet die Aufgabe in "Aufgaben". */
  listIdOf(task) {
    return this.list(task.listId) ? task.listId : INBOX_ID;
  }

  counts(today) {
    const c = { lists: {}, myday: 0, important: 0, planned: 0, unplanned: 0, all: 0, completed: 0, today: 0, overdue: 0 };
    for (const l of this.lists()) c.lists[l.id] = { open: 0, today: 0, overdue: 0 };
    for (const t of this.tasks()) {
      if (t.done) { c.completed++; continue; }
      const lc = c.lists[this.listIdOf(t)];
      lc.open++;
      c.all++;
      if (!t.due) c.unplanned++;
      const ds = dueState(t, today);
      if (ds === 'overdue') { lc.overdue++; c.overdue++; }
      if (ds === 'today') { lc.today++; c.today++; }
      if (t.myDay === today) c.myday++;
      if (t.important) c.important++;
      if (t.due) c.planned++;
    }
    return c;
  }

  // ---------- Änderungen ----------

  createList(name) {
    const id = newId('l');
    const order = Math.max(0, ...this.lists().map((l) => l.order ?? 0)) + 1;
    const now = Date.now();
    this.doc.lists[id] = { id, name, order, createdAt: now, updatedAt: now };
    this.commit();
    return id;
  }

  renameList(id, name) {
    const l = this.list(id);
    if (!l || !name || l.name === name) return;
    this.doc.lists[id] = { ...l, name, updatedAt: stamp(l) };
    this.commit();
  }

  deleteList(id) {
    const l = this.list(id);
    if (!l || id === INBOX_ID) return;
    this.doc.lists[id] = { id, deleted: true, updatedAt: stamp(l) };
    for (const t of this.tasks()) {
      if (t.listId !== id) continue;
      this.queueFileDeletes(fileIdsOf(t));
      this.doc.tasks[t.id] = { id: t.id, deleted: true, updatedAt: stamp(t) };
    }
    this.commit();
  }

  createTask(fields) {
    const now = Date.now();
    const id = newId('t');
    this.doc.tasks[id] = {
      id,
      listId: INBOX_ID,
      title: '',
      note: '',
      due: null,
      done: false,
      doneAt: null,
      important: false,
      myDay: null,
      steps: [],
      attachments: [],
      createdAt: now,
      ...fields,
      updatedAt: now,
    };
    this.commit();
    return id;
  }

  updateTask(id, patch) {
    const t = this.task(id);
    if (!t) return;
    const changed = Object.keys(patch).filter((k) => JSON.stringify(t[k]) !== JSON.stringify(patch[k]));
    if (!changed.length) return;
    const parts = { steps: changed.includes('steps'), base: changed.some((k) => k !== 'steps') };
    this.doc.tasks[id] = { ...t, ...patch, ...taskStamps(t, parts) };
    this.commit();
  }

  /** Löscht die Aufgabe und gibt die alte Fassung zurück (für „Rückgängig“). */
  deleteTask(id) {
    const t = this.task(id);
    if (!t) return null;
    // Dateien erst nach der Frist für „Rückgängig“ in Dropbox löschen
    this.queueFileDeletes(fileIdsOf(t), FILE_DELETE_GRACE_MS);
    this.doc.tasks[id] = { id, deleted: true, updatedAt: stamp(t) };
    this.commit();
    return t;
  }

  restoreTask(task) {
    const current = this.doc.tasks[task.id];
    const { deleted, ...rest } = task;
    this.cancelFileDeletes(fileIdsOf(task));
    this.doc.tasks[task.id] = { ...rest, updatedAt: stamp(current ?? task) };
    this.commit();
  }

  // ---------- Übernahme (Microsoft To Do) ----------

  /**
   * Fügt übernommene Listen und Aufgaben ein. Was es schon gibt (auch gelöscht), bleibt unangetastet:
   * Eine zweite Übernahme legt nichts doppelt an und holt keine absichtlich gelöschten Aufgaben zurück.
   * @returns { addedLists, addedTasks, existing, addedIds: Set }
   */
  importRecords(lists, tasks) {
    let addedLists = 0;
    let existing = 0;
    const addedIds = new Set();
    for (const l of lists) {
      if (this.doc.lists[l.id]) continue;
      this.doc.lists[l.id] = { ...l };
      addedLists++;
    }
    for (const t of tasks) {
      if (this.doc.tasks[t.id]) { existing++; continue; }
      this.doc.tasks[t.id] = { ...t };
      addedIds.add(t.id);
    }
    if (addedLists || addedIds.size) this.commit();
    return { addedLists, addedTasks: addedIds.size, existing, addedIds };
  }

  // ---------- Erledigen und Wiederholungen ----------

  /**
   * Hakt eine Aufgabe ab. Wiederholt sie sich, entsteht die nächste mit neuem Fälligkeitsdatum.
   * Deren ID ergibt sich aus Serie und Datum: Haken zwei Geräte dieselbe Aufgabe ab, entsteht
   * trotzdem nur eine neue.
   * @returns die neue Aufgabe oder null
   */
  completeTask(id, today) {
    const t = this.task(id);
    if (!t || t.done) return null;
    const now = Date.now();
    let next = null;
    const repeat = normalizeRepeat(t.repeat);
    const due = repeat && t.due ? nextDue(t.due, repeat, today) : null;
    if (due) {
      const series = t.series || t.id;
      // Feste ID, damit zwei Geräte, die gleichzeitig abhaken, dieselbe Folgeaufgabe anlegen. Eine schon
      // vorhandene Aufgabe mit dieser ID wird aber nur übernommen, wenn sie wirklich dieser Termin ist:
      // Wurde ihr Datum inzwischen geändert (z. B. auf gestern), ist sie eine andere Aufgabe – dann eine neue
      // anlegen, sonst gäbe es keine offene Folgeaufgabe („Nächste Wiederholung: Gestern“).
      // Ebenso, wenn dieser Termin schon einmal abgehakt wurde (Fehler vom 28.12.2026: Aufgabe auf heute
      // zurückgeholt und wieder abgehakt, danach blieb nur Erledigtes übrig).
      const isNext = (x) => x && !x.deleted && !x.done && x.due === due;
      let nextId = `${series}~${due}`;
      let existing = this.doc.tasks[nextId];
      for (let n = 2; existing && !existing.deleted && !isNext(existing) && n < 1000; n++) {
        nextId = `${series}~${due}~${n}`;
        existing = this.doc.tasks[nextId];
      }
      // Läuft die Serie schon mit einer offenen Aufgabe ab diesem Termin weiter, keine zweite anlegen
      const running = this.tasks()
        .filter((x) => x.id !== id && x.series === series && !x.done && x.due && x.due >= due)
        .sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : 0))[0];
      if (isNext(existing) || running) {
        next = isNext(existing) ? existing : running;
      } else {
        const ts = stamp(existing);
        next = {
          id: nextId,
          series,
          listId: t.listId,
          title: t.title,
          note: t.note || '',
          due,
          done: false,
          doneAt: null,
          important: !!t.important,
          myDay: null,
          repeat,
          steps: (t.steps || []).map((s) => ({ ...s })), // abgehakte Schritte bleiben abgehakt (so gewünscht)
          attachments: (t.attachments || []).map((a) => ({ ...a })), // dieselben Dateien
          createdAt: ts,
          updatedAt: ts,
        };
        this.doc.tasks[nextId] = next;
      }
    }
    this.doc.tasks[id] = { ...t, done: true, doneAt: now, spawned: next ? next.id : null, ...taskStamps(t, { base: true }) };
    this.commit();
    return next;
  }

  /** Hebt „erledigt“ auf. Die daraus entstandene nächste Aufgabe verschwindet, solange sie unverändert ist. */
  uncompleteTask(id) {
    const t = this.task(id);
    if (!t || !t.done) return;
    const s = t.spawned ? this.task(t.spawned) : null;
    if (s && !s.done && s.updatedAt === s.createdAt) {
      this.doc.tasks[s.id] = { id: s.id, deleted: true, updatedAt: stamp(s) };
    }
    this.doc.tasks[id] = { ...t, done: false, doneAt: null, spawned: null, ...taskStamps(t, { base: true }) };
    this.commit();
  }

  /** Wiederholung setzen (null = entfernen). Ohne Fälligkeitsdatum wird today eingetragen. */
  setRepeat(id, repeat, today) {
    const t = this.task(id);
    if (!t) return;
    const r = normalizeRepeat(repeat);
    const patch = { repeat: r };
    if (r && !t.due) patch.due = today;
    this.updateTask(id, patch);
  }

  /** Fälligkeitsdatum ändern; eine Wiederholung zieht mit bzw. entfällt ohne Datum. */
  setDue(id, due) {
    const t = this.task(id);
    if (!t) return;
    const patch = { due: due || null };
    if (t.repeat) patch.repeat = due ? rebaseRepeat(t.repeat, due) : null;
    this.updateTask(id, patch);
  }

  // ---------- Schritte (Unteraufgaben) ----------
  // Schritte gehören zur Aufgabe und werden mit ihr abgeglichen (die neuere Schrittliste gewinnt,
  // unabhängig von Änderungen an Datum, Titel usw.).

  /** Hängt einen Schritt hinten an. Liefert seine ID, oder null bei leerem Titel. */
  addStep(taskId, title) {
    const t = this.task(taskId);
    const clean = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!t || !clean) return null;
    const step = { id: newId('s'), title: clean, done: false };
    this.updateTask(taskId, { steps: [...(t.steps || []), step] });
    return step.id;
  }

  updateStep(taskId, stepId, patch) {
    const t = this.task(taskId);
    if (!t?.steps?.some((s) => s.id === stepId)) return;
    this.updateTask(taskId, { steps: t.steps.map((s) => (s.id === stepId ? { ...s, ...patch } : s)) });
  }

  /** Entfernt einen Schritt und liefert ihn mit seiner Position (für „Rückgängig“). */
  removeStep(taskId, stepId) {
    const t = this.task(taskId);
    const index = t?.steps ? t.steps.findIndex((s) => s.id === stepId) : -1;
    if (index < 0) return null;
    const step = t.steps[index];
    this.updateTask(taskId, { steps: t.steps.filter((s) => s.id !== stepId) });
    return { step, index };
  }

  /** Verschiebt einen Schritt an eine neue Position (0 = ganz oben). */
  moveStep(taskId, stepId, toIndex) {
    const t = this.task(taskId);
    const steps = [...(t?.steps || [])];
    const from = steps.findIndex((s) => s.id === stepId);
    if (from < 0) return false;
    const to = Math.min(Math.max(Math.trunc(toIndex) || 0, 0), steps.length - 1);
    if (to === from) return false;
    const [step] = steps.splice(from, 1);
    steps.splice(to, 0, step);
    this.updateTask(taskId, { steps });
    return true;
  }

  /** Setzt einen entfernten Schritt wieder an seine alte Stelle. */
  insertStep(taskId, step, index) {
    const t = this.task(taskId);
    if (!t || (t.steps || []).some((s) => s.id === step.id)) return;
    const steps = [...(t.steps || [])];
    steps.splice(Math.min(Math.max(index, 0), steps.length), 0, step);
    this.updateTask(taskId, { steps });
  }

  // ---------- Anhänge ----------

  /** Hängt einen fertig hochgeladenen Anhang an. false, wenn es die Aufgabe nicht mehr gibt. */
  addAttachment(taskId, att) {
    const t = this.task(taskId);
    if (!t) return false;
    this.updateTask(taskId, { attachments: [...(t.attachments || []), att] });
    return true;
  }

  /** Entfernt einen Anhang; seine Datei wird beim nächsten Abgleich in Dropbox gelöscht. */
  removeAttachment(taskId, attId) {
    const t = this.task(taskId);
    const att = t?.attachments?.find((a) => a.id === attId);
    if (!att) return null;
    this.queueFileDeletes(fileIdsOf({ attachments: [att] }));
    this.updateTask(taskId, { attachments: t.attachments.filter((a) => a.id !== attId) });
    return att;
  }

  /** Datei-IDs, die noch in einer (nicht gelöschten) Aufgabe stehen. */
  referencedFileIds() {
    const ids = new Set();
    for (const t of this.tasks()) for (const f of fileIdsOf(t)) ids.add(String(f));
    return ids;
  }

  // Warteschlange „in Dropbox löschen“: liegt nur auf diesem Gerät (nicht in tasks.json)

  pendingFileDeletes() {
    return this.meta.pendingDeletes;
  }

  queueFileDeletes(fileIds, delayMs = 0) {
    if (!fileIds.length) return;
    const notBefore = Date.now() + delayMs;
    for (const fileId of fileIds) {
      const existing = this.meta.pendingDeletes.find((p) => String(p.fileId) === String(fileId));
      if (existing) existing.notBefore = Math.min(existing.notBefore, notBefore);
      else this.meta.pendingDeletes.push({ fileId, notBefore, tries: 0 });
    }
    this.persist();
  }

  cancelFileDeletes(fileIds) {
    const ids = new Set(fileIds.map(String));
    const before = this.meta.pendingDeletes.length;
    this.meta.pendingDeletes = this.meta.pendingDeletes.filter((p) => !ids.has(String(p.fileId)));
    if (this.meta.pendingDeletes.length !== before) this.persist();
  }

  dropFileDelete(fileId) {
    this.cancelFileDeletes([fileId]);
  }

  /** Zählt einen Fehlversuch. false, wenn aufgegeben wird (nach mehreren Versuchen). */
  fileDeleteFailed(fileId) {
    const p = this.meta.pendingDeletes.find((x) => String(x.fileId) === String(fileId));
    if (!p) return false;
    p.tries = (p.tries || 0) + 1;
    if (p.tries >= MAX_DELETE_TRIES) { this.dropFileDelete(fileId); return false; }
    this.persist();
    return true;
  }

  // ---------- Synchronisierung ----------


  /**
   * Übernimmt das Ergebnis eines Sync-Laufs. Wurde während des Laufs lokal etwas geändert,
   * wird das Ergebnis mit dem aktuellen Stand zusammengeführt (die lokale Änderung ist jünger
   * und bleibt erhalten) und der Bestand bleibt als "noch hochzuladen" markiert.
   */
  applySyncResult(merged, startVersion, remoteVersion) {
    const changedMeanwhile = this.version !== startVersion;
    const contentChanged = merged !== this.doc;
    if (contentChanged) this.doc = changedMeanwhile ? mergeDocs(this.doc, merged) : merged;
    this.ensureInbox();
    this.meta.remoteVersion = remoteVersion;
    this.meta.lastSync = Date.now();
    if (!changedMeanwhile) this.meta.dirty = false;
    this.persist();
    if (contentChanged) this.emit(false);
  }
}
