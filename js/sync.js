// Synchronisierung mit einem entfernten Speicher (Dropbox oder Test-Attrappe).
//
// Ablauf eines Laufs:
//  1. Versionskennung der Datei in der Cloud abfragen (stat).
//  2. Hat sie sich seit dem letzten Lauf geändert: herunterladen und mit dem lokalen Stand
//     zusammenführen (pro Eintrag gewinnt die neuere Fassung).
//  3. Unterscheidet sich das Ergebnis vom Stand in der Cloud: hochladen. Geschrieben wird nur,
//     wenn die Datei noch die gelesene Fassung ist; sonst (Konflikt) beginnt der Lauf von vorn.
//  4. Ergebnis lokal übernehmen.
// Ohne Verbindung bleiben Änderungen lokal markiert und werden beim nächsten Lauf hochgeladen.

import { FORMAT, mergeDocs, normalizeDoc, pruneTombstones, sameDoc } from './merge.js';
import { NetworkError, SyncError } from './errors.js';

export class SyncEngine extends EventTarget {
  /**
   * @param store  Store
   * @param remote Objekt mit isConnected(), stat() -> {exists, version}, read() -> Text,
   *               write(Text, erwartete Version) -> version (Fehler mit isConflict bei Konflikt)
   */
  constructor(store, remote, { debounceMs = 800, slowMs = 4000 } = {}) {
    super();
    this.store = store;
    this.remote = remote;
    this.debounceMs = debounceMs;
    this.slowMs = slowMs; // ab dann gilt der Abgleich als „dauert länger“ (Anzeige „Verbinde …“)
    this.running = null;
    this.again = false;
    this.timer = null;
    this.status = { state: remote.isConnected() ? 'idle' : 'local', at: store.meta.lastSync || 0, message: '' };
  }

  setStatus(patch) {
    this.status = { ...this.status, ...patch };
    this.dispatchEvent(new CustomEvent('status', { detail: this.status }));
  }

  /** Nach einer Änderung: kurz warten, damit schnelle Folgeänderungen gemeinsam hochgeladen werden. */
  schedule(ms = this.debounceMs) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.sync('change'), ms);
  }

  sync(reason = '') {
    if (!this.remote.isConnected()) {
      this.setStatus({ state: 'local', message: '' });
      return Promise.resolve();
    }
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.run(reason).finally(() => { this.running = null; });
    return this.running;
  }

  async run() {
    let rounds = 0;
    // War die App schon offline, laufen neue Versuche still im Hintergrund: Die Anzeige bleibt bei
    // „Offline“, bis ein Abgleich wirklich klappt (statt jede Minute „Verbinde …“ zu zeigen).
    this.retry = this.status.state === 'offline';
    // Dauert der Abgleich länger, soll die Anzeige nicht den alten Stand („Synchronisiert · …“) zeigen
    const slowTimer = setTimeout(() => { if (this.status.state === 'syncing') this.setStatus({ slow: true }); }, this.slowMs);
    try {
      do {
        this.again = false;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new NetworkError();
        await this.once();
        rounds++;
      } while ((this.again || this.store.meta.dirty) && rounds < 4);
      this.setStatus({ state: 'ok', at: this.store.meta.lastSync, message: '', slow: false, retry: false });
    } catch (e) {
      const state = e.name === 'NetworkError' ? 'offline' : e.isAuth ? 'auth' : 'error';
      this.setStatus({ state, message: e.message || String(e), slow: false, retry: false });
      if (state === 'error') console.error('Sync-Fehler', e);
    } finally {
      clearTimeout(slowTimer);
    }
  }

  /** Das Gerät meldet „keine Verbindung“: sofort anzeigen, nicht erst auf das Zeitlimit warten. */
  markOffline() {
    if (this.remote.isConnected()) this.setStatus({ state: 'offline', message: 'Keine Verbindung', slow: false });
  }

  async once() {
    const { store, remote } = this;
    this.setStatus({ state: 'syncing', retry: !!this.retry });
    const startVersion = store.version;
    const local = store.doc;

    const info = await remote.stat();
    let merged = local;
    let needUpload;
    let version = info.exists ? info.version : null;

    if (!info.exists) {
      needUpload = true;
    } else if (info.version === store.meta.remoteVersion) {
      needUpload = store.meta.dirty;
    } else {
      const remoteDoc = parseRemote(await remote.read(), remote);
      merged = pruneTombstones(mergeDocs(local, remoteDoc));
      needUpload = !sameDoc(merged, remoteDoc);
    }

    if (needUpload) {
      try {
        version = await remote.write(JSON.stringify(merged, null, 1), info.exists ? info.version : null);
      } catch (e) {
        if (!e.isConflict) throw e;
        this.again = true; // ein anderes Gerät war schneller: neu lesen und zusammenführen
        return;
      }
    }
    store.applySyncResult(merged, startVersion, version);
  }
}

function parseRemote(text, remote) {
  const where = remote.label ? `in ${remote.label}` : 'in der Cloud';
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SyncError('corrupt',
      `Die Datei tasks.json ${where} ist beschädigt und wird nicht überschrieben. ${remote.historyHint || ''}`.trim());
  }
  if (!raw || typeof raw !== 'object' || !raw.tasks || !raw.lists) {
    throw new SyncError('foreign', `Die Datei tasks.json ${where} stammt nicht von dieser App und wird nicht überschrieben.`);
  }
  if (typeof raw.format === 'number' && raw.format > FORMAT) {
    throw new SyncError('format', `Die Daten ${where} stammen von einer neueren App-Version. Bitte die App neu laden.`);
  }
  return normalizeDoc(raw);
}
