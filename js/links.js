// Links in Notizen erkennen, damit die App sie als antippbare Zeilen anzeigen kann.
// Sicherheit: Nur echte Webadressen (http/https) werden zu Links – nie „javascript:“, „data:“ o. Ä.
// Angezeigt wird die Website so, wie der Browser sie versteht (u. a. mit „@“-Tricks oder Ersatzbuchstaben
// erkennbar), damit niemand mit einem harmlos aussehenden Text auf eine andere Seite lockt.

const MAX_LINKS = 20;
// Kandidaten: ab „http(s)://“ oder „www.“ bis zum nächsten Leerraum bzw. typischen Trennzeichen
const CANDIDATE = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi;

/** Satzzeichen am Ende gehören meist nicht zur Adresse („Siehe https://x.de.“); Klammern nur, wenn offen. */
function trimEnd(s) {
  let out = s;
  for (;;) {
    const last = out.slice(-1);
    if ('.,;:!?\'"»“'.includes(last)) { out = out.slice(0, -1); continue; }
    if (last === ')' && (out.match(/\(/g) || []).length < (out.match(/\)/g) || []).length) { out = out.slice(0, -1); continue; }
    if (last === ']' && !out.includes('[')) { out = out.slice(0, -1); continue; }
    return out;
  }
}

/**
 * Findet Webadressen in einem Text.
 * @returns [{ href, host, rest }] – href zum Öffnen, host für die fette Anzeige, rest = Pfad/Abfrage
 */
export function extractLinks(text) {
  const out = [];
  const seen = new Set();
  for (const m of String(text || '').matchAll(CANDIDATE)) {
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
