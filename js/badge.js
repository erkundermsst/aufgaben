// Zahl auf dem App-Symbol (Badging API): heute fällige plus überfällige Aufgaben.
//
// iPhone/iPad (ab iOS/iPadOS 16.4): nur in der App vom Home-Bildschirm und nur mit der Erlaubnis
// für Mitteilungen. Die App schickt keine Mitteilungen, Apple verlangt die Erlaubnis nur für die Zahl.
// Chrome/Edge (Windows, Android …): bei installierter App, ohne Erlaubnis.
// Die Zahl ändert sich nur, solange die App läuft. Wird nachts eine Aufgabe überfällig, zeigt
// das Symbol das erst nach dem nächsten Öffnen.

export function badgeCount(counts) {
  return (counts?.today || 0) + (counts?.overdue || 0);
}

export function isAppleDevice(nav = navigator) {
  const ua = nav.userAgent || '';
  if (/iPhone|iPad|iPod/.test(ua)) return true;
  if (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1) return true; // iPad mit Desktop-Ansicht
  return /Safari\//.test(ua) && !/Chrome|Chromium|CriOS|Edg|Firefox|FxiOS|OPR/.test(ua); // Safari auf dem Mac
}

export function isStandalone(win = window) {
  if (win.navigator.standalone === true) return true;
  const mq = (m) => !!win.matchMedia?.(`(display-mode: ${m})`).matches;
  return mq('standalone') || mq('fullscreen') || mq('minimal-ui');
}

/**
 * 'on'            Zahl wird angezeigt
 * 'ask'           Apple: Erlaubnis für Mitteilungen nötig, noch nicht erteilt
 * 'denied'        Apple: Erlaubnis abgelehnt
 * 'not-installed' geht nur in der installierten App (iPhone: vom Home-Bildschirm)
 * 'unsupported'   dieser Browser kann es nicht
 */
export function badgeState(win = window) {
  const nav = win.navigator;
  const apple = isAppleDevice(nav);
  const standalone = isStandalone(win);
  if (!('setAppBadge' in nav)) return apple && !standalone ? 'not-installed' : 'unsupported';
  if (!standalone) return 'not-installed';
  if (apple) {
    const p = win.Notification?.permission;
    if (p === 'denied') return 'denied';
    if (p !== 'granted') return 'ask';
  }
  return 'on';
}

/** Darf die Zahl gesetzt werden? (Chrome setzt sie auch aus einem Tab für die installierte App.) */
function canSet(win) {
  const nav = win.navigator;
  if (!('setAppBadge' in nav)) return false;
  return !isAppleDevice(nav) || win.Notification?.permission === 'granted';
}

let last = null;

/** Setzt die Zahl (0 = entfernen). Ruft das System nur bei einer Änderung auf. */
export async function applyBadge(n, win = window) {
  if (!canSet(win)) return false;
  if (n === last) return true;
  last = n;
  try {
    if (n > 0) await win.navigator.setAppBadge(n);
    else await win.navigator.clearAppBadge();
    return true;
  } catch {
    last = null;
    return false;
  }
}

export function resetBadgeCache() {
  last = null;
}

/**
 * Fragt nach der Erlaubnis für Mitteilungen. Muss direkt beim Antippen aufgerufen werden
 * (sonst zeigt das iPhone die Frage nicht). Liefert 'granted', 'denied' oder 'default'.
 */
export async function requestBadgePermission(win = window) {
  const N = win.Notification;
  if (!N?.requestPermission) return 'default';
  try {
    const p = await N.requestPermission();
    resetBadgeCache();
    return p || N.permission || 'default';
  } catch {
    return N.permission || 'default';
  }
}
