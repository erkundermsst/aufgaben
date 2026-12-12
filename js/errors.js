/** Keine Verbindung (offline, Zeitüberschreitung, Server nicht erreichbar). */
export class NetworkError extends Error {
  constructor(message = 'Keine Verbindung') {
    super(message);
    this.name = 'NetworkError';
  }
}

// Dropbox-Codes, die „Anmeldung ungültig, abgelaufen oder widerrufen“ bedeuten
// (bei missing_scope fehlt eine Berechtigung der App → nach dem Ergänzen neu verbinden)
const AUTH_CODES = ['invalid_access_token', 'expired_access_token', 'invalid_grant', 'missing_scope', 'user_suspended'];

/** Fehlermeldung von Dropbox oder unerwartete Antwort. */
export class ApiError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
  }

  get isAuth() {
    return AUTH_CODES.includes(this.code);
  }

  /** Speicher voll */
  get isFull() {
    return this.code === 'path/insufficient_space';
  }

  /** Datei wurde inzwischen von einem anderen Gerät geändert */
  get isConflict() {
    return this.code === 'conflict';
  }
}

/** Sync bewusst abgebrochen, um Daten in der Cloud nicht zu beschädigen. */
export class SyncError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SyncError';
    this.code = code;
  }
}
