// Anhänge auf diesem Gerät (iPhone/iPad): Einmal geladene Dateien bleiben im Speicher des Browsers
// (IndexedDB) und öffnen sich danach sofort – auch ohne Internet.
//
// Warum ein eigener Speicher: Die Offline-Dateien der Dropbox-App kann die Aufgaben-App nicht lesen,
// iOS trennt die Speicher der Apps voneinander. Bisher holte die App jeden Anhang bei jedem Öffnen
// komplett aus Dropbox und warf ihn beim Schließen wieder weg.
//
// Gespeichert wird pro Dropbox-Datei-ID, getrennt in zwei Tabellen:
//   meta: { fileId, size, type, rev, savedAt, usedAt }  – klein, wird beim Start ganz gelesen
//   data: der Inhalt als ArrayBuffer                    – wird nur beim Öffnen gelesen
// ArrayBuffer statt Blob: Blobs in IndexedDB scheitern in Web-Apps vom Home-Bildschirm älterer iOS-Versionen.
// Ist die Obergrenze erreicht, fliegen die am längsten nicht geöffneten Dateien zuerst heraus.
//
// Fehler (privater Modus, Speicher voll, IndexedDB fehlt) sind nie schlimm: Dann wird eben wie
// bisher aus Dropbox geladen.

import { guessType } from './attachments.js';

const DB_NAME = 'aufgaben-anhaenge';
const DB_VERSION = 1;
const META = 'meta';
const DATA = 'data';
/** So viel Platz dürfen gespeicherte Anhänge auf dem Gerät höchstens belegen. */
export const CACHE_LIMIT_BYTES = 300 * 1024 * 1024;
/** Vorab geladen werden nur Dateien bis zu dieser Größe (größere erst beim Antippen). */
export const PREFETCH_MAX_BYTES = 20 * 1024 * 1024;
/** Antwortet der Speicher des Browsers so lange nicht, geht es ohne ihn weiter (dann wird aus Dropbox geladen). */
const OPEN_TIMEOUT_MS = 4000;
const TOUCH_EVERY_MS = 60_000; // „zuletzt geöffnet“ höchstens so oft neu schreiben

const promised = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

const finished = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error);
  tx.onabort = () => reject(tx.error || new Error('Speichern abgebrochen'));
});

export class FileCache extends EventTarget {
  constructor({ limitBytes = CACHE_LIMIT_BYTES, idb = globalThis.indexedDB, storage = globalThis.navigator?.storage, openTimeoutMs = OPEN_TIMEOUT_MS } = {}) {
    super();
    this.openTimeoutMs = openTimeoutMs;
    this.limit = limitBytes;
    this.idb = idb;
    this.storage = storage;
    this.index = new Map(); // fileId → meta
    this.loaded = false; // Verzeichnis gelesen (oder endgültig nicht verfügbar)
    this.broken = false; // kein Speicher möglich (z. B. privater Modus)
    this.wiped = false; // Speicher wurde gelöscht (Trennen mit Löschen): bis zum Neuladen nichts mehr annehmen
    this.db = null;
    this.opening = null;
    this.loading = null;
    this.persistAsked = false;
  }

  emit() {
    this.dispatchEvent(new Event('change'));
  }

  open() {
    if (this.wiped) return Promise.reject(new Error('Speicher wurde gelöscht'));
    if (this.db) return Promise.resolve(this.db);
    if (!this.opening) {
      this.opening = new Promise((resolve, reject) => {
        if (!this.idb) { reject(new Error('Kein IndexedDB in diesem Browser')); return; }
        const req = this.idb.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'fileId' });
          if (!db.objectStoreNames.contains(DATA)) db.createObjectStore(DATA);
        };
        req.onsuccess = () => {
          const db = req.result;
          if (this.wiped) { db.close(); reject(new Error('Speicher wurde gelöscht')); return; }
          // Ein anderer Tab löscht den Speicher (Trennen mit Löschen): loslassen, sonst wartet er – und
          // hier nichts Neues mehr anlegen, sonst lägen die Anhänge gleich wieder auf dem Gerät
          db.onversionchange = (e) => {
            db.close();
            if (this.db === db) { this.db = null; this.opening = null; }
            if (e.newVersion === null) this.shut();
          };
          this.db = db;
          resolve(db);
        };
        req.onerror = () => reject(req.error);
      }).catch((e) => { this.opening = null; throw e; });
    }
    return this.opening;
  }

  /** Ab jetzt nichts mehr speichern oder liefern (der Speicher ist gelöscht). */
  shut() {
    this.wiped = true;
    this.broken = true;
    this.loaded = true;
    this.index.clear();
    this.emit();
  }

  /** Verzeichnis der gespeicherten Dateien lesen (einmal; danach sofort erledigt). */
  ready() {
    if (!this.loading) {
      this.loading = (async () => {
        let timer;
        const take = (all) => { this.index = new Map(all.filter((m) => m && m.fileId).map((m) => [String(m.fileId), m])); };
        let read;
        try {
          read = this.open().then((db) => promised(db.transaction(META).objectStore(META).getAll()));
          const all = await Promise.race([read, new Promise((_, reject) => {
            timer = setTimeout(() => reject(Object.assign(new Error('Speicher des Browsers antwortet nicht'), { late: true })), this.openTimeoutMs);
          })]);
          if (this.wiped) return;
          take(all);
        } catch (e) {
          this.broken = true;
          // Nur langsam statt kaputt: Sobald er doch antwortet, ist er wieder nutzbar
          if (e.late) read.then((all) => { if (!this.wiped) { take(all); this.broken = false; this.emit(); } }, () => {});
          console.warn('Anhänge lassen sich auf diesem Gerät nicht speichern', e);
        } finally {
          clearTimeout(timer);
        }
        this.loaded = true;
        this.emit();
      })();
    }
    return this.loading;
  }

  has(fileId) {
    return this.index.has(String(fileId));
  }

  entry(fileId) {
    return this.index.get(String(fileId)) || null;
  }

  /** Belegter Platz: { count, bytes } */
  usage() {
    let bytes = 0;
    for (const m of this.index.values()) bytes += Number(m.size) || 0;
    return { count: this.index.size, bytes };
  }

  /** Gespeicherte Datei als { blob, rev } oder null. */
  async get(fileId) {
    const id = String(fileId);
    await this.ready();
    const meta = this.index.get(id);
    if (this.broken || !meta) return null;
    let data;
    try {
      const db = await this.open();
      data = await promised(db.transaction(DATA).objectStore(DATA).get(id));
    } catch (e) {
      console.warn('Gespeicherten Anhang nicht lesbar', e);
      return null;
    }
    if (!(data instanceof ArrayBuffer)) { // Verzeichnis und Inhalt passen nicht zusammen: aufräumen
      await this.remove(id);
      return null;
    }
    const now = Date.now();
    if (now - (meta.usedAt || 0) > TOUCH_EVERY_MS) {
      meta.usedAt = now;
      this.writeMeta(meta).catch(() => { /* egal */ });
    }
    return { blob: new Blob([data], { type: meta.type || '' }), rev: meta.rev || null };
  }

  /**
   * Datei speichern. Macht bei Bedarf Platz (am längsten nicht geöffnete zuerst).
   * @returns true, wenn gespeichert
   */
  async put(fileId, blob, { type = blob?.type || '', rev = null } = {}) {
    const id = String(fileId);
    await this.ready();
    if (this.broken || !blob || blob.size > this.limit) return false;
    let data;
    try { data = await blob.arrayBuffer(); } catch { return false; }
    const now = Date.now();
    const meta = { fileId: id, size: data.byteLength, type: String(type || ''), rev: rev || null, savedAt: now, usedAt: now };
    await this.makeRoom(meta.size, id);
    try {
      await this.write(meta, data);
    } catch (e) {
      if (e?.name !== 'QuotaExceededError') { console.warn('Anhang nicht gespeichert', e); return false; }
      // Das Gerät gibt weniger Platz her als die Obergrenze: ältere Dateien opfern, ein zweiter Versuch
      await this.makeRoom(meta.size, id, Math.floor(this.usage().bytes / 2));
      try { await this.write(meta, data); } catch { return false; }
    }
    if (this.wiped) return false; // währenddessen gelöscht (destroy räumt auch diese Datei weg)
    this.index.set(id, meta);
    this.emit();
    this.askPersist();
    return true;
  }

  async write(meta, data) {
    const db = await this.open();
    const tx = db.transaction([META, DATA], 'readwrite');
    tx.objectStore(DATA).put(data, meta.fileId);
    tx.objectStore(META).put(meta);
    await finished(tx);
  }

  async writeMeta(meta) {
    const db = await this.open();
    const tx = db.transaction(META, 'readwrite');
    tx.objectStore(META).put(meta);
    await finished(tx);
  }

  /** Bekannte Fassung nachtragen (für Dateien, deren Fassung beim Speichern unbekannt war). */
  async setRev(fileId, rev) {
    const meta = this.index.get(String(fileId));
    if (!meta || !rev) return;
    meta.rev = rev;
    await this.writeMeta(meta).catch(() => { /* egal */ });
  }

  /**
   * Platz schaffen, bis size zusätzlich unter die Obergrenze passt.
   * @param keep  diese Datei nie entfernen (sie wird gerade gespeichert)
   * @param limit Obergrenze für diesen Durchgang (Standard: die eingestellte)
   */
  async makeRoom(size, keep, limit = this.limit) {
    const others = [...this.index.values()].filter((m) => m.fileId !== keep);
    let total = others.reduce((sum, m) => sum + (Number(m.size) || 0), 0);
    if (total + size <= limit) return;
    others.sort((a, b) => (a.usedAt || 0) - (b.usedAt || 0));
    const out = [];
    for (const m of others) {
      if (total + size <= limit) break;
      out.push(m.fileId);
      total -= Number(m.size) || 0;
    }
    await this.removeMany(out);
  }

  remove(fileId) {
    return this.removeMany([String(fileId)]);
  }

  async removeMany(ids) {
    const list = ids.map(String).filter((id) => this.index.has(id));
    if (!list.length || this.broken) return 0;
    try {
      const db = await this.open();
      const tx = db.transaction([META, DATA], 'readwrite');
      for (const id of list) {
        tx.objectStore(META).delete(id);
        tx.objectStore(DATA).delete(id);
      }
      await finished(tx);
    } catch (e) {
      console.warn('Gespeicherte Anhänge nicht entfernt', e);
      return 0;
    }
    for (const id of list) this.index.delete(id);
    this.emit();
    return list.length;
  }

  /** Alles entfernen, was keine Aufgabe mehr braucht (gelöschte Anhänge und Aufgaben). */
  async prune(keepIds) {
    await this.ready();
    const keep = new Set([...keepIds].map(String));
    return this.removeMany([...this.index.keys()].filter((id) => !keep.has(id)));
  }

  /** Alle gespeicherten Anhänge entfernen („Speicher leeren“). */
  async clear() {
    await this.ready();
    if (this.broken) return;
    const db = await this.open();
    const tx = db.transaction([META, DATA], 'readwrite');
    tx.objectStore(META).clear();
    tx.objectStore(DATA).clear();
    await finished(tx);
    this.index.clear();
    this.emit();
  }

  /**
   * Speicher samt Datenbank löschen (Trennen mit Löschen, z. B. an einem fremden Gerät).
   * Wartet höchstens maxWaitMs, falls ein anderer Tab die Datenbank noch offen hält.
   * @returns true, wenn die Inhalte nachweislich weg sind
   */
  async destroy(maxWaitMs = 3000) {
    const db = this.db;
    // Zuerst zumachen: Ein Anhang, der gerade noch geladen oder gespeichert wird, darf nach dem Löschen
    // keinen neuen Speicher anlegen – sonst bliebe er auf dem fremden Gerät zurück
    this.shut();
    this.db = null;
    this.opening = null;
    if (!this.idb) return true;
    let gone = false;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, maxWaitMs);
      const done = () => { clearTimeout(timer); resolve(); };
      try {
        if (db) {
          const tx = db.transaction([META, DATA], 'readwrite');
          tx.objectStore(META).clear();
          tx.objectStore(DATA).clear();
          tx.oncomplete = () => { gone = true; };
          db.close(); // schließt, sobald alles Laufende fertig ist
        }
      } catch { /* weiter mit dem Löschen */ }
      try {
        const req = this.idb.deleteDatabase(DB_NAME);
        req.onsuccess = () => { gone = true; done(); };
        req.onerror = done;
      } catch { done(); }
    });
    return gone;
  }

  /** Den Browser bitten, den Speicher nicht von sich aus zu räumen (Home-Bildschirm-App: meist ja). */
  askPersist() {
    if (this.persistAsked) return;
    this.persistAsked = true;
    try { this.storage?.persist?.().catch(() => {}); } catch { /* egal */ }
  }
}

/**
 * Laden von Anhängen mit dem Speicher auf dem Gerät: Mehrere Anfragen für dieselbe Datei teilen
 * sich einen Download; Vorabladen läuft im Hintergrund, eine Datei nach der anderen.
 */
export class AttachmentLoader {
  /**
   * @param cache  FileCache
   * @param cloud  Objekt mit downloadFile(fileId, type, onProgress, { maxBytes }) → { blob, rev } und fileRev(fileId) → rev;
   *               ist die Datei größer als maxBytes, bricht downloadFile mit dem Fehler „too_big“ ab
   * @param canPrefetch  () → boolean: Darf gerade vorab geladen werden (Verbindung, Einstellung)?
   */
  constructor(cache, cloud, { canPrefetch = () => true, prefetchMaxBytes = PREFETCH_MAX_BYTES, retryMs = 60_000 } = {}) {
    this.cache = cache;
    this.cloud = cloud;
    this.canPrefetch = canPrefetch;
    this.prefetchMaxBytes = prefetchMaxBytes;
    this.retryMs = retryMs;
    this.jobs = new Map(); // fileId → { promise, progress, listeners }
    this.queue = [];
    this.failedAt = new Map(); // fileId → Zeitpunkt des letzten Fehlschlags
    this.onTapOnly = new Set(); // größer als angegeben oder nicht speicherbar: bis zum Neustart nur beim Antippen laden
    this.pumping = null;
  }

  /** Vom Gerät: { blob, rev } oder null. */
  cached(att) {
    return this.cache.get(String(att.fileId));
  }

  /**
   * Aus Dropbox laden und auf dem Gerät speichern. onProgress bekommt den Anteil 0…1.
   * @param maxBytes größere Dateien abbrechen (0 = ohne Grenze)
   */
  load(att, onProgress = null, { maxBytes = 0 } = {}) {
    const id = String(att.fileId);
    let job = this.jobs.get(id);
    if (!job) {
      const j = { progress: 0, listeners: new Set(), maxBytes };
      j.promise = this.download(att, j).finally(() => this.jobs.delete(id));
      this.jobs.set(id, j);
      job = j;
    }
    // Läuft gerade das Vorabladen mit Grenze und wird jetzt angetippt: notfalls ohne Grenze noch einmal
    const result = job.maxBytes && !maxBytes
      ? job.promise.catch((e) => { if (e?.code !== 'too_big') throw e; return this.load(att, onProgress); })
      : job.promise;
    if (!onProgress) return result;
    job.listeners.add(onProgress);
    if (job.progress) onProgress(job.progress);
    return result.finally(() => job.listeners.delete(onProgress));
  }

  async download(att, job) {
    const id = String(att.fileId);
    const type = att.type || guessType(att.name);
    let result;
    try {
      result = await this.cloud.downloadFile(id, type, (p) => {
        job.progress = p;
        for (const fn of job.listeners) fn(p);
      }, { maxBytes: job.maxBytes });
    } catch (e) {
      if (e?.code === 'too_big') this.onTapOnly.add(id);
      this.failedAt.set(id, Date.now());
      throw e;
    }
    this.failedAt.delete(id);
    // Nicht speicherbar (Gerät voll): nicht bei jedem Öffnen der Aufgabe im Hintergrund von vorn laden
    if (!await this.cache.put(id, result.blob, { type, rev: result.rev }).catch(() => false)) this.onTapOnly.add(id);
    return result;
  }

  /**
   * Anhänge im Hintergrund holen, die noch nicht auf dem Gerät sind (große erst beim Antippen).
   * Pro Aufgabe höchstens der halbe Speicher: Sonst verdrängen sich ihre Anhänge gegenseitig und werden bei
   * jedem Neuzeichnen wieder geladen. Die Größe steht in tasks.json und kann falsch sein; deshalb bricht
   * pump() ab, sobald eine Datei größer ist als angegeben.
   */
  prefetch(atts) {
    const now = Date.now();
    const seen = new Set();
    let room = this.cache.limit / 2;
    for (const a of atts || []) {
      const id = String(a?.fileId ?? '');
      const size = Number(a?.size);
      if (!id || seen.has(id) || !(size > 0 && size <= this.prefetchMaxBytes)) continue;
      seen.add(id);
      if (size > room) continue;
      room -= size;
      if (this.cache.has(id) || this.jobs.has(id) || this.onTapOnly.has(id)) continue;
      if (this.queue.some((q) => String(q.fileId) === id)) continue;
      if (now - (this.failedAt.get(id) || 0) < this.retryMs) continue;
      this.queue.push(a);
    }
    if (this.queue.length && !this.pumping) {
      this.pumping = this.pump().finally(() => { this.pumping = null; });
    }
    return this.pumping || Promise.resolve();
  }

  async pump() {
    await this.cache.ready();
    if (this.cache.broken) { this.queue.length = 0; return; }
    while (this.queue.length) {
      if (!this.canPrefetch()) { this.queue.length = 0; return; }
      const a = this.queue.shift();
      if (this.cache.has(a.fileId)) continue;
      try {
        await this.load(a, null, { maxBytes: Number(a.size) });
      } catch (e) {
        // Ohne Netz oder Anmeldung lohnen die übrigen Versuche nicht; beim nächsten Öffnen noch einmal
        if (e?.name === 'NetworkError' || e?.isAuth) { this.queue.length = 0; return; }
      }
    }
  }

  /**
   * Prüft, ob die gespeicherte Datei noch der Fassung in Dropbox entspricht.
   * @returns 'same', 'changed' (load() holt die neue Fassung; bis das klappt, bleibt die alte auf dem Gerät),
   *          'missing' (in Dropbox gelöscht – die Kopie auf dem Gerät bleibt, sie ist dann die einzige) oder
   *          'unknown' (nicht prüfbar)
   */
  async check(att) {
    const id = String(att.fileId);
    const entry = this.cache.entry(id);
    if (!entry) return 'unknown';
    let rev;
    try {
      rev = await this.cloud.fileRev(id);
    } catch (e) {
      return e?.code === 'path/not_found' ? 'missing' : 'unknown';
    }
    if (!rev) return 'unknown';
    if (!entry.rev) { await this.cache.setRev(id, rev); return 'same'; }
    return entry.rev === rev ? 'same' : 'changed';
  }
}
