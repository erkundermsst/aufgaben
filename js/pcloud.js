// pCloud-Anbindung: Anmeldung per OAuth 2.0 (Token-Verfahren, ohne eigenen Server) und Dateizugriff.
//
// Geprüft (Dez. 2026): api.pcloud.com und eapi.pcloud.com erlauben Browser-Zugriffe (CORS: *),
// aber keinen "Authorization"-Header. Der Zugangsschlüssel wird deshalb als Formularfeld
// "access_token" mitgeschickt. Formular-POSTs und Datei-Uploads (multipart) brauchen keine
// CORS-Vorabanfrage.

import { NetworkError, ApiError } from './errors.js';

const KEY_AUTH = 'aufgaben.pcloud.v1';
const KEY_STATE = 'aufgaben.oauth.state';
export const HOSTS = { us: 'api.pcloud.com', eu: 'eapi.pcloud.com' };
const REGION_NAMES = { us: 'USA', eu: 'Europa' };

function readJson(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}

function randomString() {
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Erkennt pCloud-Fehlermeldungen im Text einer Datei-Antwort. */
function apiErrorIn(text) {
  if (!text || text[0] !== '{' || text.length > 2000) return null;
  try {
    const o = JSON.parse(text);
    if (typeof o.result === 'number' && o.result !== 0 && typeof o.error === 'string' && !('format' in o)) {
      return new ApiError(o.result, `${o.error} (Code ${o.result})`);
    }
  } catch { /* kein JSON-Fehlerobjekt */ }
  return null;
}

const versionOf = (m) => `${m.hash}:${m.size}:${m.modified}`;

function parseUpload(status, text) {
  let json;
  try { json = JSON.parse(text); } catch {
    throw new ApiError(-1, `Unerwartete Antwort von pCloud (uploadfile, HTTP ${status})`);
  }
  if (json.result !== 0) throw new ApiError(json.result, `${json.error || 'Fehler'} (uploadfile, Code ${json.result})`);
  if (!json.metadata?.[0]) throw new ApiError(-1, 'pCloud hat keine Dateiangaben zurückgegeben (uploadfile)');
  return json.metadata[0];
}

/** Hochladen mit Fortschrittsanzeige (fetch kann das nicht). */
function xhrPost(url, body, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let progressed = false;
    xhr.open('POST', url);
    xhr.upload.onprogress = (e) => {
      progressed = true;
      if (e.lengthComputable && e.total) onProgress?.(e.loaded / e.total);
    };
    xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText });
    xhr.onerror = () => {
      const err = new NetworkError('pCloud ist nicht erreichbar (offline?)');
      err.progressed = progressed;
      reject(err);
    };
    xhr.onabort = xhr.onerror;
    xhr.send(body);
  });
}

export class PCloud {
  constructor(config) {
    this.clientId = String(config.pcloudClientId || '').trim();
    this.folder = '/' + String(config.pcloudFolder || 'ToDoApp').replace(/^\/+|\/+$/g, '');
    this.file = `${this.folder}/tasks.json`;
    this.attName = 'attachments';
    this.attFolder = `${this.folder}/${this.attName}`;
    this.auth = readJson(KEY_AUTH);
    this.folderId = null;
    this.attFolderId = null;
    this.xhrBroken = false; // true, falls pCloud das Hochladen mit Fortschrittsanzeige ablehnt
    this.diag = { readMethod: this.auth?.readMethod || null, readErrors: {} };
  }

  resetFolders() {
    this.folderId = null;
    this.attFolderId = null;
  }

  // ---------- Zustand ----------

  isConfigured() { return !!this.clientId; }
  isConnected() { return !!this.auth?.token; }
  regionSetting() { return this.auth?.region || 'auto'; }

  detectedRegion() {
    const h = this.auth?.hostname;
    return h === HOSTS.eu ? 'eu' : h === HOSTS.us ? 'us' : null;
  }

  get host() {
    const r = this.regionSetting();
    if (r === 'us' || r === 'eu') return HOSTS[r];
    return this.auth?.hostname || HOSTS.us;
  }

  regionLabel() {
    const r = this.host === HOSTS.eu ? 'eu' : 'us';
    return `${REGION_NAMES[r]} (${this.host})`;
  }

  save() {
    if (this.auth) localStorage.setItem(KEY_AUTH, JSON.stringify(this.auth));
  }

  /** Muss in der pCloud-App exakt so als Redirect-URI eingetragen sein. */
  redirectUri() {
    return new URL('./', location.href).href;
  }

  setRegion(region) {
    if (!this.auth) return;
    this.auth.region = region;
    this.resetFolders();
    this.save();
  }

  logout() {
    this.auth = null;
    this.resetFolders();
    localStorage.removeItem(KEY_AUTH);
  }

  /** pCloud im Browser (Ausweg, falls ein Anhang sich nicht direkt öffnen lässt). */
  webUrl() {
    return this.attFolderId != null
      ? `https://my.pcloud.com/#page=filemanager&folder=${encodeURIComponent(this.attFolderId)}`
      : 'https://my.pcloud.com/';
  }

  // ---------- Anmeldung ----------

  login() {
    if (!this.isConfigured()) throw new Error('In config.js ist noch keine pCloud-Client-ID eingetragen (siehe Anleitung).');
    const state = randomString();
    localStorage.setItem(KEY_STATE, state);
    const url = new URL('https://my.pcloud.com/oauth2/authorize');
    url.search = new URLSearchParams({
      client_id: this.clientId,
      response_type: 'token',
      redirect_uri: this.redirectUri(),
      state,
    }).toString();
    // Im selben Fenster öffnen: so bleibt die Anmeldung in der Home-Bildschirm-App (iPhone)
    location.assign(url.href);
  }

  /** Wertet die Rückkehr von pCloud aus (#access_token=…&hostname=…). */
  handleRedirect() {
    const frag = new URLSearchParams(location.hash.replace(/^#/, ''));
    const query = new URLSearchParams(location.search);
    const p = frag.has('access_token') || frag.has('error') ? frag
      : query.has('access_token') || query.has('error') ? query : null;
    if (!p) return null;

    history.replaceState(null, '', location.pathname); // Schlüssel aus der Adresszeile entfernen
    const expected = localStorage.getItem(KEY_STATE);
    localStorage.removeItem(KEY_STATE);

    if (p.has('error')) return { error: `pCloud hat die Anmeldung nicht durchgeführt (${p.get('error')}).` };
    if (!expected || p.get('state') !== expected) {
      return { error: 'Die Anmeldung konnte nicht bestätigt werden (Sicherheitsprüfung). Bitte noch einmal „Mit pCloud verbinden“ wählen.' };
    }
    const token = p.get('access_token');
    if (!token) return { error: 'pCloud hat keinen Zugangsschlüssel geliefert.' };

    // Rechenzentrum: pCloud nennt es in "hostname" (api.pcloud.com = USA, eapi.pcloud.com = Europa)
    const hostname = Object.values(HOSTS).includes(p.get('hostname')) ? p.get('hostname') : null;
    this.auth = { token, hostname, region: 'auto', uid: p.get('uid') || null, connectedAt: Date.now() };
    this.resetFolders();
    this.save();
    return { ok: true, needsRegion: !hostname };
  }

  /** Falls pCloud kein Rechenzentrum genannt hat: ausprobieren, wo der Schlüssel gilt. */
  async detectRegion() {
    for (const host of [HOSTS.eu, HOSTS.us]) {
      try {
        const r = await this.call('userinfo', {}, host);
        this.auth.hostname = host;
        this.auth.email = r.email;
        this.save();
        return host;
      } catch (e) {
        if (e.name === 'NetworkError') throw e;
      }
    }
    throw new ApiError(2094, 'Der Zugangsschlüssel wird von keinem pCloud-Rechenzentrum angenommen.');
  }

  async refreshUserInfo() {
    const r = await this.call('userinfo');
    this.auth.email = r.email;
    this.save();
    return r;
  }

  // ---------- Anmeldung auf ein anderes Gerät übertragen (Notlösung) ----------

  exportCode() {
    const payload = { t: this.auth.token, h: this.auth.hostname, r: this.auth.region };
    return 'AUFG1.' + btoa(JSON.stringify(payload));
  }

  async importCode(code) {
    const m = String(code).trim().match(/^AUFG1\.([A-Za-z0-9+/=]+)$/);
    if (!m) throw new Error('Das ist kein gültiger Zugangscode.');
    let o;
    try { o = JSON.parse(atob(m[1])); } catch { throw new Error('Der Zugangscode ist unvollständig.'); }
    if (!o.t) throw new Error('Der Zugangscode ist unvollständig.');
    const previous = this.auth;
    this.auth = {
      token: o.t,
      hostname: Object.values(HOSTS).includes(o.h) ? o.h : null,
      region: ['us', 'eu'].includes(o.r) ? o.r : 'auto',
      connectedAt: Date.now(),
    };
    this.resetFolders();
    try {
      if (this.auth.hostname) await this.refreshUserInfo(); else await this.detectRegion();
      this.save();
    } catch (e) {
      this.auth = previous;
      throw e;
    }
  }

  // ---------- API ----------

  async request(url, init = {}) {
    try {
      return await fetch(url, { referrerPolicy: 'no-referrer', cache: 'no-store', credentials: 'omit', ...init });
    } catch {
      throw new NetworkError('pCloud ist nicht erreichbar (offline?)');
    }
  }

  async call(method, params = {}, host = this.host) {
    const body = new URLSearchParams({ ...params, access_token: this.auth?.token || '' });
    const res = await this.request(`https://${host}/${method}`, { method: 'POST', body });
    let json;
    try { json = await res.json(); } catch {
      throw new ApiError(-1, `Unerwartete Antwort von pCloud (${method}, HTTP ${res.status})`);
    }
    if (json.result !== 0) throw new ApiError(json.result, `${json.error || 'Fehler'} (${method}, Code ${json.result})`);
    return json;
  }

  async ensureFolder() {
    if (this.folderId != null) return this.folderId;
    const r = await this.call('createfolderifnotexists', { path: this.folder });
    this.folderId = r.metadata.folderid;
    return this.folderId;
  }

  async upload(folderId, filename, blob) {
    const query = new URLSearchParams({ access_token: this.auth?.token || '', folderid: String(folderId), nopartial: '1' });
    const form = new FormData();
    form.append('file', blob, filename);
    const res = await this.request(`https://${this.host}/uploadfile?${query}`, { method: 'POST', body: form });
    return parseUpload(res.status, await res.text());
  }

  // ---------- Anhänge ----------

  async ensureAttachmentFolder() {
    if (this.attFolderId != null) return this.attFolderId;
    const parent = await this.ensureFolder();
    const r = await this.call('createfolderifnotexists', { folderid: String(parent), name: this.attName });
    this.attFolderId = r.metadata.folderid;
    return this.attFolderId;
  }

  /**
   * Lädt eine Datei in den Anhang-Ordner. Gleichnamige Dateien werden nicht überschrieben,
   * pCloud benennt die neue dann um ("Name (2).pdf").
   * @param onProgress Rückruf mit dem Anteil 0…1
   * @returns { meta: pCloud-Metadaten (fileid, name, size …), withProgress }
   */
  async uploadAttachment(file, filename, onProgress) {
    const folderId = await this.ensureAttachmentFolder();
    const query = new URLSearchParams({
      access_token: this.auth?.token || '', folderid: String(folderId), nopartial: '1', renameifexists: '1',
    });
    const url = `https://${this.host}/uploadfile?${query}`;
    const form = () => {
      const f = new FormData();
      f.append('file', file, filename);
      return f;
    };
    let xhrFailed = false;
    if (!this.xhrBroken && typeof XMLHttpRequest !== 'undefined') {
      try {
        const r = await xhrPost(url, form(), onProgress);
        return { meta: parseUpload(r.status, r.text), withProgress: true };
      } catch (e) {
        // Ohne jeden Fortschritt abgebrochen: vielleicht lässt pCloud die Fortschrittsanzeige
        // nicht zu (CORS-Vorabanfrage). Dann ohne Fortschritt noch einmal versuchen.
        if (e.name !== 'NetworkError' || e.progressed) throw e;
        xhrFailed = true;
      }
    }
    const res = await this.request(url, { method: 'POST', body: form() });
    const meta = parseUpload(res.status, await res.text());
    if (xhrFailed) this.xhrBroken = true;
    return { meta, withProgress: false };
  }

  /** Link zum Öffnen einer Datei. Wird ohne Referrer geöffnet (pCloud verlangt das). */
  async fileLink(fileId) {
    const r = await this.call('getfilelink', { fileid: String(fileId) });
    const host = r.hosts?.[0];
    if (typeof host !== 'string' || !/^[a-z0-9.-]+(:\d+)?$/i.test(host) || typeof r.path !== 'string' || r.path[0] !== '/') {
      throw new ApiError(-1, 'pCloud hat keinen gültigen Link geliefert.');
    }
    const expires = Date.parse(r.expires);
    return { url: `https://${host}${r.path}`, expires: Number.isFinite(expires) ? expires : Date.now() + 30 * 60_000 };
  }

  /** Löscht eine Datei. Gibt es sie schon nicht mehr, zählt das ebenfalls als erledigt. */
  async deleteFile(fileId) {
    try {
      await this.call('deletefile', { fileid: String(fileId) });
    } catch (e) {
      if (e.code !== 2009) throw e;
    }
    return true;
  }

  /** Lesen über den API-Server (gettextfile liefert den Inhalt direkt). */
  async readTextfile(path) {
    const body = new URLSearchParams({
      access_token: this.auth?.token || '', path, fromencoding: 'utf-8', toencoding: 'utf-8',
    });
    const res = await this.request(`https://${this.host}/gettextfile`, { method: 'POST', body });
    const text = await res.text();
    const err = apiErrorIn(text);
    if (err) throw err;
    if (!res.ok) throw new ApiError(-1, `gettextfile antwortet mit HTTP ${res.status}`);
    return text;
  }

  /** Lesen über einen Download-Link (Ausweichweg, falls gettextfile nicht geht). */
  async readFilelink(path) {
    const r = await this.call('getfilelink', { path });
    const url = `https://${r.hosts[0]}${r.path}`;
    let res;
    try {
      res = await fetch(url, { referrerPolicy: 'no-referrer', cache: 'no-store', credentials: 'omit' });
    } catch {
      throw new ApiError(-3, 'Der Download-Server von pCloud lässt keinen Browser-Zugriff zu (CORS).');
    }
    if (!res.ok) throw new ApiError(-1, `Download-Server antwortet mit HTTP ${res.status}`);
    return res.text();
  }

  // ---------- Schnittstelle für den Sync ----------

  async stat() {
    try {
      const r = await this.call('stat', { path: this.file });
      return { exists: true, version: versionOf(r.metadata) };
    } catch (e) {
      if (e.code === 2009 || e.code === 2005) return { exists: false }; // Datei / Ordner fehlt
      throw e;
    }
  }

  async read() {
    const order = this.diag.readMethod === 'filelink' ? ['filelink', 'gettextfile'] : ['gettextfile', 'filelink'];
    for (const method of order) {
      try {
        const text = method === 'gettextfile' ? await this.readTextfile(this.file) : await this.readFilelink(this.file);
        if (this.diag.readMethod !== method) {
          this.diag.readMethod = method;
          if (this.auth) { this.auth.readMethod = method; this.save(); }
        }
        delete this.diag.readErrors[method];
        return text;
      } catch (e) {
        if (e.name === 'NetworkError') throw e;
        this.diag.readErrors[method] = e.message;
      }
    }
    const details = Object.entries(this.diag.readErrors).map(([m, msg]) => `${m}: ${msg}`).join(' | ');
    throw new ApiError(-2, `tasks.json konnte nicht gelesen werden. ${details}`);
  }

  async write(text) {
    const folderId = await this.ensureFolder();
    const meta = await this.upload(folderId, 'tasks.json', new Blob([text], { type: 'application/json' }));
    return versionOf(meta);
  }

  // ---------- Verbindungstest (Einstellungen) ----------

  async selfTest() {
    const out = [];
    const step = async (name, fn) => {
      try {
        out.push({ name, ok: true, detail: (await fn()) || '' });
        return true;
      } catch (e) {
        out.push({ name, ok: false, detail: e.message || String(e) });
        return false;
      }
    };
    if (!await step('Anmeldung', async () => { const r = await this.refreshUserInfo(); return `${r.email} · ${this.regionLabel()}`; })) return out;
    this.resetFolders();
    this.xhrBroken = false; // Fortschrittsanzeige frisch prüfen, nicht den gemerkten Zustand melden
    if (!await step(`Ordner ${this.folder}`, async () => { await this.ensureFolder(); return 'vorhanden'; })) return out;
    const name = 'verbindungstest.txt';
    const path = `${this.folder}/${name}`;
    const content = `Verbindungstest äöüß ${new Date().toISOString()}`;
    if (!await step('Hochladen', async () => { await this.upload(this.folderId, name, new Blob([content], { type: 'text/plain' })); return 'ok'; })) return out;
    await step('Lesen (gettextfile)', async () => {
      const t = await this.readTextfile(path);
      if (t !== content) throw new Error(`Inhalt weicht ab: ${t.slice(0, 60)}`);
      return 'ok';
    });
    await step('Lesen (Download-Link)', async () => {
      const t = await this.readFilelink(path);
      if (t !== content) throw new Error(`Inhalt weicht ab: ${t.slice(0, 60)}`);
      return 'ok';
    });
    let att = null;
    if (await step(`Anhänge: Ordner ${this.attFolder}`, async () => { await this.ensureAttachmentFolder(); return 'vorhanden'; })) {
      if (await step('Anhänge: Hochladen', async () => {
        const r = await this.uploadAttachment(new Blob([content], { type: 'text/plain' }), 'verbindungstest-anhang.txt');
        att = r.meta;
        return r.withProgress ? 'ok (mit Fortschrittsanzeige)' : 'ok (ohne Fortschrittsanzeige)';
      })) {
        await step('Anhänge: Link zum Öffnen', async () => { await this.fileLink(att.fileid); return 'ok'; });
      }
    }
    await step('Aufräumen', async () => {
      await this.call('deletefile', { path });
      if (att) await this.deleteFile(att.fileid);
      return 'ok';
    });
    return out;
  }
}
