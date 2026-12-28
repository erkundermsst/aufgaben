// Dropbox-Anbindung: Anmeldung per OAuth 2.0 mit PKCE (ohne eigenen Server, ohne App-Geheimnis)
// und Dateizugriff über die Dropbox-HTTP-Schnittstelle.
//
// Die App bekommt nur ihren eigenen „App-Ordner“ in Dropbox (Dropbox → Apps → Name der App).
// Alle Pfade hier sind relativ zu diesem Ordner: /tasks.json und /attachments/…
//
// Geprüft (Dez. 2026, aus dem Browser mit ungültigem Schlüssel): api.dropboxapi.com und
// content.dropboxapi.com lassen Browser-Zugriffe mit „Authorization“-Kopfzeile zu (CORS),
// auch das Hochladen mit Fortschrittsanzeige und die Anmeldung (/oauth2/token).
//
// Anmeldung: Dropbox liefert einen kurzlebigen Zugangsschlüssel (ca. 4 Stunden) und einen
// dauerhaften „Refresh-Token“. Mit diesem holt die App sich selbst neue Zugangsschlüssel.

import { NetworkError, ApiError } from './errors.js';

const KEY_AUTH = 'aufgaben.dropbox.v1';
const KEY_PKCE = 'aufgaben.dropbox.pkce';
const API = 'https://api.dropboxapi.com';
const CONTENT = 'https://content.dropboxapi.com';
const AUTHORIZE = 'https://www.dropbox.com/oauth2/authorize';
const LINK_HOURS = 4; // so lange gilt ein Link zum Öffnen (laut Dropbox)

function readJson(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}

function base64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomBytes(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return a;
}

/** PKCE: Prüfwert zum Geheimwert (SHA-256, Base64url). */
export async function pkceChallenge(verifier) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(hash));
}

/** JSON für die Kopfzeile „Dropbox-API-Arg“: Umlaute usw. als \uXXXX (Kopfzeilen sind nur ASCII). */
export function headerJson(value) {
  return JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

/** Fehlercode aus „error_summary“, z. B. "path/not_found/.." → "path/not_found". */
function summaryCode(summary) {
  return String(summary || '').split('/').filter(Boolean).slice(0, 2).join('/');
}

/** Macht aus einer Fehlerantwort von Dropbox einen ApiError mit verständlichem Code. */
async function errorOf(res) {
  const text = await res.text().catch(() => '');
  let json = null;
  try { json = JSON.parse(text); } catch { /* kein JSON (z. B. HTTP 400 mit Klartext) */ }
  if (res.status === 401 || res.status === 403) {
    const tag = json?.error?.['.tag'] || 'invalid_access_token';
    if (tag === 'missing_scope') {
      const scope = json?.error?.required_scope || '?';
      const err = new ApiError('missing_scope',
        `In der Dropbox-App fehlt die Berechtigung „${scope}“. Bitte in der Dropbox App Console unter „Permissions“ anhaken, „Submit“ klicken und die App neu verbinden.`);
      err.scope = scope;
      return err;
    }
    return new ApiError(tag, `Dropbox-Anmeldung ungültig (${tag})`);
  }
  if (res.status === 409 && json) {
    const code = summaryCode(json.error_summary);
    return new ApiError(code || 'conflict', `Dropbox: ${json.error_summary || 'Fehler'}`);
  }
  if (res.status === 429) return new ApiError('too_many_requests', 'Dropbox: zu viele Anfragen, bitte kurz warten.');
  return new ApiError(`http_${res.status}`, `Dropbox antwortet mit HTTP ${res.status}${text ? `: ${text.slice(0, 160)}` : ''}`);
}

/** Hochladen mit Fortschrittsanzeige (fetch kann das nicht). */
/**
 * Verweis auf einen Anhang: nur Dropbox-Datei-IDs („id:…“), nie Pfade. Sonst könnte eine manipulierte
 * tasks.json über einen „Anhang“ z. B. „/tasks.json“ öffnen oder löschen lassen.
 */
export function fileRef(fileId) {
  const s = String(fileId ?? '');
  if (!/^id:[A-Za-z0-9_\-+=]{1,200}$/.test(s)) throw new ApiError('bad_file_id', 'Ungültiger Verweis auf eine Datei.');
  return s;
}

/** Links zum Öffnen nur von Dropbox selbst (https, eigene Adressen von Dropbox). */
export function isDropboxLink(link) {
  try {
    const u = new URL(String(link));
    return u.protocol === 'https:' && /(^|\.)(dropboxusercontent\.com|dropbox\.com)$/.test(u.hostname);
  } catch {
    return false;
  }
}

/**
 * fetch mit Zeitlimit bis zur Antwort. Ohne Limit bliebe die App bei stummem Netz (Funkloch) ewig beim
 * Abgleich hängen, und „Offline“ erschiene nie. ms = 0: ohne Limit (große Uploads).
 */
async function fetchTimed(url, init, ms) {
  if (!ms) return fetch(url, init);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Nächstes Stück eines Downloads; kommt ms lang nichts mehr (Funkloch mitten im Laden), gilt das Netz als weg. */
async function readTimed(reader, ms) {
  let timer;
  try {
    return await Promise.race([reader.read(), new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new NetworkError('Dropbox antwortet nicht mehr (offline?)'));
        reader.cancel().catch(() => {});
      }, ms);
    })]);
  } catch (e) {
    throw e instanceof NetworkError ? e : new NetworkError('Verbindung zu Dropbox abgebrochen');
  } finally {
    clearTimeout(timer);
  }
}

function xhrSend(url, headers, body, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let progressed = false;
    xhr.open('POST', url);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => {
      progressed = true;
      if (e.lengthComputable && e.total) onProgress?.(e.loaded / e.total);
    };
    xhr.onload = () => resolve(new Response(xhr.responseText, { status: xhr.status }));
    xhr.onerror = () => {
      const err = new NetworkError('Dropbox ist nicht erreichbar (offline?)');
      err.progressed = progressed;
      reject(err);
    };
    xhr.onabort = xhr.onerror;
    xhr.send(body);
  });
}

const fileMeta = (m) => ({ fileid: m.id, name: m.name, size: m.size, contenttype: '', rev: m.rev });

export class Dropbox {
  constructor(config) {
    this.label = 'Dropbox';
    this.clientId = String(config.dropboxAppKey || '').trim();
    // So lange auf eine Antwort von Dropbox warten. Nötig, weil das iPhone im Flugmodus weder „offline“
    // meldet noch Anfragen abbricht – sie hängen einfach. Kleine Abfragen (Anmeldung, „gibt es Neues?“)
    // bekommen ein kürzeres Limit, damit schnell „Offline“ erscheint.
    this.timeoutMs = Number(config.requestTimeoutMs) || 20000;
    this.quickTimeoutMs = Math.min(10000, this.timeoutMs);
    const base = String(config.dropboxFolder || '').replace(/^\/+|\/+$/g, '');
    this.folder = base ? `/${base}` : '';
    this.file = `${this.folder}/tasks.json`;
    this.attFolder = `${this.folder}/attachments`;
    this.inboxFolder = `${this.folder}/Eingang`; // Aufgaben per Kurzbefehl, siehe eingang.js
    this.folderLabel = `Dropbox › Apps › (Ihre App)${this.folder.replace(/\//g, ' › ')}`;
    this.attFolderLabel = `${this.folderLabel} › attachments`;
    this.historyHint = 'Ältere Fassungen finden Sie in Dropbox über die Datei → „Versionsverlauf“.';
    this.auth = readJson(KEY_AUTH);
    this.refreshing = null;
    this.xhrBroken = false;
  }

  // ---------- Zustand ----------

  isConfigured() { return !!this.clientId; }
  isConnected() { return !!this.auth?.refresh; }

  save() {
    if (this.auth) localStorage.setItem(KEY_AUTH, JSON.stringify(this.auth));
  }

  /** Muss in der Dropbox-App exakt so als Redirect-URI eingetragen sein. */
  redirectUri() {
    return new URL('./', location.href).href;
  }

  logout() {
    this.auth = null;
    localStorage.removeItem(KEY_AUTH);
  }

  /**
   * Meldet dieses Gerät bei Dropbox ab: Zugangsschlüssel und dauerhafte Anmeldung werden dort ungültig.
   * So nützt eine Kopie des Schlüssels (z. B. von einem fremden Rechner) niemandem mehr. Andere Geräte
   * haben eigene Anmeldungen und bleiben verbunden. Liefert false, wenn Dropbox nicht erreichbar war.
   */
  async revoke(maxWaitMs = 5000) {
    if (!this.auth?.refresh) return false;
    const attempt = this.rpc('auth/token/revoke').then(() => true, () => false);
    return Promise.race([attempt, new Promise((r) => setTimeout(() => r(false), maxWaitMs))]);
  }

  /** Dropbox im Browser (Ausweg, falls ein Anhang sich nicht direkt öffnen lässt). */
  webUrl() {
    return 'https://www.dropbox.com/home/Apps';
  }

  // ---------- Anmeldung ----------

  /** Adresse der Dropbox-Anmeldeseite; merkt sich Geheimwert und Prüfwort für die Rückkehr. */
  async authorizeUrl() {
    if (!this.isConfigured()) throw new Error('In config.js ist noch kein Dropbox-App-Key eingetragen (siehe Anleitung).');
    const verifier = base64url(randomBytes(48));
    const state = base64url(randomBytes(16));
    localStorage.setItem(KEY_PKCE, JSON.stringify({ verifier, state, at: Date.now() }));
    const url = new URL(AUTHORIZE);
    url.search = new URLSearchParams({
      client_id: this.clientId,
      response_type: 'code',
      code_challenge: await pkceChallenge(verifier),
      code_challenge_method: 'S256',
      token_access_type: 'offline', // dauerhafte Anmeldung (Refresh-Token)
      redirect_uri: this.redirectUri(),
      state,
    }).toString();
    return url.href;
  }

  async login() {
    // Im selben Fenster öffnen: so bleibt die Anmeldung in der Home-Bildschirm-App (iPhone)
    location.assign(await this.authorizeUrl());
  }

  /**
   * Wertet die Rückkehr von Dropbox aus (?code=…&state=…). Liefert null (keine Rückkehr) oder ein
   * Promise mit { ok } bzw. { error }.
   */
  handleRedirect() {
    const query = new URLSearchParams(location.search);
    if (!query.has('code') && !query.has('error')) return null;
    const pkce = readJson(KEY_PKCE);

    history.replaceState(null, '', location.pathname + location.hash); // Code aus der Adresszeile entfernen
    localStorage.removeItem(KEY_PKCE);

    // Keine Anmeldung offen (z. B. ein fremder, präparierter Link): still ignorieren, keinen Text anzeigen
    if (!pkce?.verifier) return null;
    const fresh = Date.now() - (Number(pkce.at) || 0) < 30 * 60_000;
    if (query.get('state') !== pkce.state || !fresh) {
      return Promise.resolve({ error: 'Die Anmeldung konnte nicht bestätigt werden (Sicherheitsprüfung). Bitte noch einmal „Mit Dropbox verbinden“ wählen.' });
    }
    if (query.has('error')) {
      // Text von Dropbox nur nach bestandener Prüfung zeigen, gekürzt
      const why = query.get('error') === 'access_denied' ? 'Zugriff nicht erlaubt' : String(query.get('error_description') || query.get('error')).slice(0, 160);
      return Promise.resolve({ error: `Dropbox hat die Anmeldung nicht durchgeführt (${why}).` });
    }
    return this.exchange(query.get('code'), pkce.verifier)
      .then(() => ({ ok: true }))
      .catch((e) => ({ error: `Dropbox-Anmeldung fehlgeschlagen: ${e.message}` }));
  }

  async exchange(code, verifier) {
    const r = await this.tokenRequest(new URLSearchParams({
      code,
      grant_type: 'authorization_code',
      code_verifier: verifier,
      client_id: this.clientId,
      redirect_uri: this.redirectUri(),
    }));
    if (!r.refresh_token) throw new ApiError('no_refresh_token', 'Dropbox hat keine dauerhafte Anmeldung geliefert.');
    this.auth = {
      refresh: r.refresh_token,
      access: r.access_token,
      expiresAt: Date.now() + (Number(r.expires_in) || 14400) * 1000 - 60_000,
      accountId: r.account_id || null,
      connectedAt: Date.now(),
    };
    this.save();
  }

  async tokenRequest(body) {
    let res;
    try {
      res = await fetchTimed(`${API}/oauth2/token`, { method: 'POST', body, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' }, this.quickTimeoutMs);
    } catch {
      throw new NetworkError('Dropbox ist nicht erreichbar (offline?)');
    }
    let json = null;
    try { json = await res.json(); } catch { /* leer */ }
    if (!res.ok || !json?.access_token) {
      const raw = String(json?.error || `http_${res.status}`);
      const code = raw.split(':')[0].trim(); // z. B. "invalid_grant: …"
      const detail = json?.error_description || raw;
      throw new ApiError(code, `Dropbox-Anmeldung abgelehnt (${detail})`);
    }
    return json;
  }

  /** Gültiger Zugangsschlüssel; erneuert ihn bei Bedarf mit dem Refresh-Token. */
  async accessToken(force = false) {
    if (!this.auth?.refresh) throw new ApiError('invalid_access_token', 'Nicht mit Dropbox verbunden.');
    if (!force && this.auth.access && Date.now() < this.auth.expiresAt) return this.auth.access;
    if (!this.refreshing) {
      const auth = this.auth;
      this.refreshing = this.tokenRequest(new URLSearchParams({
        grant_type: 'refresh_token', refresh_token: auth.refresh, client_id: this.clientId,
      })).then((r) => {
        if (this.auth !== auth) throw new ApiError('invalid_access_token', 'Nicht mehr mit Dropbox verbunden.');
        this.auth = { ...auth, access: r.access_token, expiresAt: Date.now() + (Number(r.expires_in) || 14400) * 1000 - 60_000 };
        this.save();
        return this.auth.access;
      }).finally(() => { this.refreshing = null; });
    }
    return this.refreshing;
  }

  async refreshUserInfo() {
    const r = await this.rpc('users/get_current_account');
    this.auth.email = r.email || this.auth.email;
    this.save();
    return r;
  }

  // ---------- Anmeldung auf ein anderes Gerät übertragen (Notlösung) ----------

  exportCode() {
    return 'AUFG2.' + btoa(JSON.stringify({ k: 'dropbox', r: this.auth.refresh }));
  }

  async importCode(code) {
    const text = String(code).trim();
    const m = text.match(/^AUFG2\.([A-Za-z0-9+/=]+)$/);
    if (!m) throw new Error('Das ist kein gültiger Zugangscode.');
    let o;
    try { o = JSON.parse(atob(m[1])); } catch { throw new Error('Der Zugangscode ist unvollständig.'); }
    if (o.k !== 'dropbox' || !o.r) throw new Error('Der Zugangscode ist unvollständig.');
    const previous = this.auth;
    this.auth = { refresh: o.r, access: null, expiresAt: 0, connectedAt: Date.now() };
    try {
      await this.refreshUserInfo();
      this.save();
    } catch (e) {
      this.auth = previous;
      throw e;
    }
  }

  // ---------- API ----------

  /** Anfrage mit Zugangsschlüssel; ist er abgelaufen, wird er erneuert und die Anfrage wiederholt. */
  async fetchApi(url, init = {}, attempt = 0) {
    const token = await this.accessToken();
    // Zeitlimit für Abfragen, Downloads und kleine Uploads (tasks.json); große Anhänge dürfen länger dauern
    const big = typeof Blob !== 'undefined' && init.body instanceof Blob && init.body.size > 1_000_000;
    const quick = url.startsWith(API); // Abfragen ohne Dateiinhalt (z. B. „gibt es Neues?“)
    let res;
    try {
      res = await fetchTimed(url, {
        ...init,
        headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` },
        cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
      }, big ? 0 : quick ? this.quickTimeoutMs : this.timeoutMs);
    } catch {
      throw new NetworkError('Dropbox ist nicht erreichbar (offline?)');
    }
    if (res.ok) return res;
    const err = await errorOf(res);
    if (attempt === 0 && err.code === 'expired_access_token') {
      await this.accessToken(true);
      return this.fetchApi(url, init, 1);
    }
    if (attempt === 0 && res.status === 429) {
      const wait = Math.min(10, Number(res.headers.get('Retry-After')) || 1);
      await new Promise((r) => setTimeout(r, wait * 1000));
      return this.fetchApi(url, init, 1);
    }
    throw err;
  }

  async rpc(endpoint, args) {
    const init = { method: 'POST' };
    if (args !== undefined) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(args);
    }
    const res = await this.fetchApi(`${API}/2/${endpoint}`, init);
    return res.json();
  }

  async download(path) {
    const res = await this.fetchApi(`${CONTENT}/2/files/download`, {
      method: 'POST', headers: { 'Dropbox-API-Arg': headerJson({ path }) },
    });
    return res.text();
  }

  /** Lädt eine Datei hoch. mode: 'add', 'overwrite' oder { '.tag': 'update', update: rev }. */
  async upload(path, blob, mode, { autorename = false, onProgress = null } = {}) {
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Dropbox-API-Arg': headerJson({ path, mode, autorename, mute: true, strict_conflict: false }),
    };
    const url = `${CONTENT}/2/files/upload`;
    if (onProgress && !this.xhrBroken && typeof XMLHttpRequest !== 'undefined') {
      let res;
      try {
        res = await xhrSend(url, { ...headers, Authorization: `Bearer ${await this.accessToken()}` }, blob, onProgress);
      } catch (e) {
        // Ohne jeden Fortschritt abgebrochen: ohne Fortschrittsanzeige noch einmal versuchen
        if (e.name !== 'NetworkError' || e.progressed) throw e;
        const meta = await this.uploadFetch(url, headers, blob);
        this.xhrBroken = true;
        return { meta, withProgress: false };
      }
      if (res.ok) return { meta: await res.json(), withProgress: true };
      const err = await errorOf(res);
      if (err.code !== 'expired_access_token') throw err;
      // Schlüssel abgelaufen: der normale Weg erneuert ihn
    }
    return { meta: await this.uploadFetch(url, headers, blob), withProgress: false };
  }

  async uploadFetch(url, headers, blob) {
    const res = await this.fetchApi(url, { method: 'POST', headers, body: blob });
    return res.json();
  }

  // ---------- Anhänge ----------

  /**
   * Lädt eine Datei in den Anhang-Ordner. Gleichnamige Dateien werden nicht überschrieben,
   * Dropbox benennt die neue dann um ("Name (1).pdf").
   * @returns { meta: { fileid, name, size, contenttype }, withProgress }
   */
  async uploadAttachment(file, filename, onProgress) {
    const r = await this.upload(`${this.attFolder}/${filename}`, file, 'add', { autorename: true, onProgress: onProgress || (() => {}) });
    return { meta: fileMeta(r.meta), withProgress: r.withProgress };
  }

  /** Link zum Öffnen einer Datei (gilt laut Dropbox vier Stunden). */
  async fileLink(fileId) {
    const r = await this.rpc('files/get_temporary_link', { path: fileRef(fileId) });
    if (!isDropboxLink(r.link)) throw new ApiError(-1, 'Dropbox hat keinen gültigen Link geliefert.');
    return { url: r.link, expires: Date.now() + LINK_HOURS * 3600_000 };
  }

  /**
   * Lädt einen Anhang in die App (zum Anzeigen auf iPhone/iPad, wo die Links von Dropbox im
   * eingebetteten Browserfenster hängen bleiben; danach bleibt er auf dem Gerät, siehe filecache.js).
   * @param type     Dateityp für die Anzeige (z. B. image/jpeg)
   * @param onProgress Rückruf mit dem Anteil 0…1, falls Dropbox die Größe mitteilt
   * @param maxBytes größere Dateien abbrechen, Fehler „too_big“ (0 = ohne Grenze)
   * @returns { blob, rev } – rev ist die Fassung der Datei in Dropbox (null, falls nicht mitgeteilt)
   */
  async downloadFile(fileId, type = '', onProgress = null, { maxBytes = 0 } = {}) {
    const res = await this.fetchApi(`${CONTENT}/2/files/download`, {
      method: 'POST', headers: { 'Dropbox-API-Arg': headerJson({ path: fileRef(fileId) }) },
    });
    let rev = null;
    try { rev = JSON.parse(res.headers.get('Dropbox-API-Result') || 'null')?.rev || null; } catch { /* ohne Fassung */ }
    const total = Number(res.headers.get('Content-Length')) || 0;
    const tooBig = () => new ApiError('too_big', 'Datei größer als angegeben');
    if (maxBytes && total > maxBytes) {
      res.body?.cancel?.().catch(() => {});
      throw tooBig();
    }
    if (!res.body?.getReader) {
      const blob = await res.blob();
      if (maxBytes && blob.size > maxBytes) throw tooBig();
      return { blob: new Blob([blob], { type }), rev };
    }
    const reader = res.body.getReader();
    const chunks = [];
    let received = 0;
    for (;;) {
      const { done, value } = await readTimed(reader, this.timeoutMs);
      if (done) break;
      received += value.length;
      if (maxBytes && received > maxBytes) { // mehr als erlaubt: abbrechen, Rest nicht mehr laden
        reader.cancel().catch(() => {});
        throw tooBig();
      }
      chunks.push(value);
      if (total) onProgress?.(Math.min(1, received / total));
    }
    return { blob: new Blob(chunks, { type }), rev };
  }

  /** Aktuelle Fassung eines Anhangs in Dropbox (um eine gespeicherte Kopie zu prüfen). */
  async fileRev(fileId) {
    const m = await this.rpc('files/get_metadata', { path: fileRef(fileId) });
    return m.rev || null;
  }

  /** Löscht einen Anhang (nur über seine Datei-ID). Gibt es ihn schon nicht mehr, zählt das als erledigt. */
  async deleteFile(fileId) {
    return this.remove(fileRef(fileId));
  }

  /** Löscht über ID oder festen Pfad – nur intern (Verbindungstest), nie mit Werten aus tasks.json. */
  async remove(ref) {
    try {
      await this.rpc('files/delete_v2', { path: ref });
    } catch (e) {
      if (e.code !== 'path_lookup/not_found') throw e;
    }
    return true;
  }

  // ---------- Eingang (Aufgaben per Kurzbefehl, siehe eingang.js) ----------

  /**
   * Dateien im Ordner „Eingang“. Fehlt der Ordner, wird er angelegt, damit er sich im Kurzbefehl
   * als Ziel auswählen lässt.
   */
  async inboxFiles() {
    try {
      const r = await this.rpc('files/list_folder', { path: this.inboxFolder, limit: 100 });
      return (Array.isArray(r?.entries) ? r.entries : []).filter((e) => e?.['.tag'] === 'file')
        .map((e) => ({ id: e.id, name: e.name, size: e.size, modified: e.server_modified }));
    } catch (e) {
      if (e.code !== 'path/not_found') throw e;
      try {
        await this.rpc('files/create_folder_v2', { path: this.inboxFolder, autorename: false });
      } catch (e2) {
        if (e2.code !== 'path/conflict') throw e2; // gerade von einem anderen Gerät angelegt
      }
      return [];
    }
  }

  /**
   * Inhalt einer Eingangsdatei – nur über ihre Datei-ID und höchstens maxBytes. Wurde die Datei nach dem
   * Auflisten gegen eine große ausgetauscht, wird sie nicht geladen (Fehler „too_big“, Datei bleibt liegen).
   */
  async readInboxFile(fileId, maxBytes) {
    const res = await this.fetchApi(`${CONTENT}/2/files/download`, {
      method: 'POST', headers: { 'Dropbox-API-Arg': headerJson({ path: fileRef(fileId) }) },
    });
    const tooBig = () => new ApiError('too_big', 'Eingangsdatei zu groß');
    if (Number(res.headers.get('Content-Length')) > maxBytes) {
      res.body?.cancel?.().catch(() => {});
      throw tooBig();
    }
    if (!res.body?.getReader) {
      const text = await res.text();
      if (new Blob([text]).size > maxBytes) throw tooBig();
      return text;
    }
    const reader = res.body.getReader();
    const bytes = new Uint8Array(maxBytes);
    let used = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (used + value.length > maxBytes) { // mehr als erlaubt: abbrechen, Rest nicht mehr laden
        reader.cancel().catch(() => {});
        throw tooBig();
      }
      bytes.set(value, used);
      used += value.length;
    }
    return new TextDecoder().decode(bytes.subarray(0, used));
  }

  /** Abgeholte Eingangsdatei löschen – nur über ihre Datei-ID. */
  deleteInboxFile(fileId) {
    return this.remove(fileRef(fileId));
  }

  // ---------- Schnittstelle für den Sync ----------

  async stat() {
    try {
      const m = await this.rpc('files/get_metadata', { path: this.file });
      return { exists: true, version: m.rev };
    } catch (e) {
      if (e.code === 'path/not_found') return { exists: false };
      throw e;
    }
  }

  read() {
    return this.download(this.file);
  }

  /**
   * Schreibt tasks.json – aber nur, wenn die Datei in Dropbox noch die erwartete Fassung ist.
   * Hat ein anderes Gerät sie inzwischen geändert, meldet Dropbox einen Konflikt; der Abgleich
   * holt dann den neuen Stand und führt erneut zusammen.
   */
  async write(text, expectedVersion = null) {
    const mode = expectedVersion ? { '.tag': 'update', update: expectedVersion } : 'add';
    try {
      const { meta } = await this.upload(this.file, new Blob([text], { type: 'application/json' }), mode);
      return meta.rev;
    } catch (e) {
      if (e.code === 'path/conflict') throw new ApiError('conflict', 'tasks.json wurde inzwischen auf einem anderen Gerät geändert.');
      throw e;
    }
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
    if (!await step('Anmeldung', async () => { const r = await this.refreshUserInfo(); return r.email || 'ok'; })) return out;
    this.xhrBroken = false;
    const path = `${this.folder}/verbindungstest.txt`;
    const content = `Verbindungstest äöüß ${new Date().toISOString()}`;
    if (!await step('Hochladen', async () => { await this.upload(path, new Blob([content], { type: 'text/plain' }), 'overwrite'); return 'ok'; })) return out;
    await step('Lesen', async () => {
      const t = await this.download(path);
      if (t !== content) throw new Error(`Inhalt weicht ab: ${t.slice(0, 60)}`);
      return 'ok';
    });
    let att = null;
    if (await step('Anhänge: Hochladen', async () => {
      const r = await this.uploadAttachment(new Blob([content], { type: 'text/plain' }), 'verbindungstest-anhang äö.txt', () => {});
      att = r.meta;
      return r.withProgress ? 'ok (mit Fortschrittsanzeige)' : 'ok (ohne Fortschrittsanzeige)';
    })) {
      await step('Anhänge: Link zum Öffnen', async () => { await this.fileLink(att.fileid); return 'ok'; });
    }
    await step('Aufräumen', async () => {
      await this.remove(path); // eigene Testdatei mit festem Pfad
      if (att) await this.deleteFile(att.fileid);
      return 'ok';
    });
    return out;
  }
}
