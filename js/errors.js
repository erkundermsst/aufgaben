/** Keine Verbindung (offline, Zeitüberschreitung, Server nicht erreichbar). */
export class NetworkError extends Error {
  constructor(message = 'Keine Verbindung') {
    super(message);
    this.name = 'NetworkError';
  }
}

/** Fehlermeldung von pCloud ("result" ungleich 0) oder unerwartete Antwort. */
export class ApiError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
  }

  /** Anmeldung ungültig, abgelaufen oder widerrufen */
  get isAuth() {
    return [1000, 2000, 2094, 2095].includes(this.code);
  }
}

/** Sync bewusst abgebrochen, um Daten in pCloud nicht zu beschädigen. */
export class SyncError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SyncError';
    this.code = code;
  }
}
