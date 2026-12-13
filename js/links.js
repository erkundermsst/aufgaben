// Links in Notizen erkennen, damit die App sie als antippbare Zeilen anzeigen kann.
// Sicherheit: Nur echte Webadressen (http/https) werden zu Links – nie „javascript:“, „data:“ o. Ä.
// Angezeigt wird die Website so, wie der Browser sie versteht (u. a. mit „@“-Tricks oder Ersatzbuchstaben
// erkennbar), damit niemand mit einem harmlos aussehenden Text auf eine andere Seite lockt.

const MAX_LINKS = 20;
const MAX_URL = 2000; // längere „Adressen“ sind nicht echt – und könnten die Erkennung ausbremsen
const MAX_TEXT = 100_000;
// Kandidaten: ab „http(s)://“ oder „www.“ bis zum nächsten Leerraum bzw. typischen Trennzeichen
const CANDIDATE = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi;
const TRAILING = '.,;:!?\'"»“';

/**
 * Satzzeichen am Ende gehören meist nicht zur Adresse („Siehe https://x.de.“); Klammern nur, wenn offen.
 * Zählt einmal und geht dann rückwärts – die Laufzeit wächst nur mit der Länge, nie im Quadrat
 * (sonst könnte eine präparierte Adresse mit Zehntausenden Klammern die App einfrieren).
 */
function trimEnd(s) {
  let open = 0;
  let close = 0;
  for (const c of s) {
    if (c === '(') open++;
    else if (c === ')') close++;
  }
  const hasOpenBracket = s.includes('[');
  let end = s.length;
  while (end > 0) {
    const c = s[end - 1];
    if (TRAILING.includes(c)) { end--; continue; }
    if (c === ')' && open < close) { close--; end--; continue; }
    if (c === ']' && !hasOpenBracket) { end--; continue; }
    break;
  }
  return s.slice(0, end);
}

/**
 * Findet Webadressen in einem Text.
 * @returns [{ href, host, rest }] – href zum Öffnen, host für die fette Anzeige, rest = Pfad/Abfrage
 */
export function extractLinks(text) {
  const out = [];
  const seen = new Set();
  for (const m of String(text || '').slice(0, MAX_TEXT).matchAll(CANDIDATE)) {
    if (m[0].length > MAX_URL) continue;
    const raw = trimEnd(m[0]);
    let url;
    try {
      url = new URL(/^www\./i.test(raw) ? `https://${raw}` : raw);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
    if (!url.hostname || !url.hostname.includes('.')) continue;
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    const rest = `${url.pathname === '/' ? '' : url.pathname}${url.search}${url.hash}`;
    out.push({ href: url.href, host: url.hostname.replace(/^www\./, ''), rest, withLogin: !!(url.username || url.password) });
    if (out.length >= MAX_LINKS) break;
  }
  return out;
}
