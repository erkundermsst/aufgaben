// Oberfläche der Aufgaben-App.

import { CONFIG } from '../config.js';
import { Store, INBOX_ID, FILE_DELETE_GRACE_MS, newId } from './store.js';
import { SyncEngine } from './sync.js';
import { Dropbox } from './dropbox.js';
import {
  todayStr, addDays, nextMonday, dueState, formatDue, formatLongDate, formatDateTime, formatSyncTime,
} from './dates.js';
import { icon } from './icons.js';
import {
  MAX_BYTES, safeFileName, formatSize, formatShortDate, fileKind, badgeText, guessType, cloudErrorText, processPendingDeletes,
} from './attachments.js';
import { FileCache, AttachmentLoader, PREFETCH_MAX_BYTES } from './filecache.js';
import { parseQuery, matchTask } from './search.js';
import { extractLinks } from './links.js';
import { processInbox } from './eingang.js';
import {
  presetRepeat, repeatLabel, normalizeRepeat, UNIT_NAMES, WEEKDAYS,
} from './repeat.js';
import {
  GraphClient, loadLists, loadTasks, loadAttachments, attachmentId, planImport, importableLists, isDefaultList,
} from './msimport.js';
import {
  badgeCount, badgeState, isAppleDevice, applyBadge, requestBadgePermission,
} from './badge.js';

const APP_NAME = 'To Do'; // auch in index.html (title, apple-mobile-web-app-title) und manifest.webmanifest
const APP_VERSION = '1.21 · Links zu Claude-Chats';
const UI_KEY = 'aufgaben.ui.v1';
const SEARCH_KEY = 'aufgaben.search.v1';
const SMART = {
  myday: { name: 'Mein Tag', icon: 'sun' },
  important: { name: 'Wichtig', icon: 'star' },
  planned: { name: 'Geplant', icon: 'calendar' },
  unplanned: { name: 'Unverplant', icon: 'calendarOff' }, // offene Aufgaben ohne Fälligkeitsdatum
  all: { name: 'Alle', icon: 'all' }, // alle offenen Aufgaben, nach Listen geordnet
  completed: { name: 'Abgeschlossen', icon: 'checkCircle' }, // alle erledigten Aufgaben (Name wie bei Microsoft To Do)
};
const SEARCH = 'search';
/** iPhone/iPad: Anhänge in der App anzeigen. Dropbox-Links bleiben dort im eingebetteten Browserfenster hängen. */
const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
/** Wo Anhänge in der App angezeigt werden, bleiben sie auch auf dem Gerät gespeichert (offline verfügbar). */
const OFFLINE_FILES = IOS;
const FONT_SIZES = { m: 'Normal', l: 'Groß', xl: 'Sehr groß' };
const DEFAULT_FONT_SIZE = 'l';

const store = new Store();
const cloud = new Dropbox(CONFIG);
const sync = new SyncEngine(store, cloud);
const fileCache = new FileCache();
const files = new AttachmentLoader(fileCache, cloud, { canPrefetch: () => canPrefetchFiles() });

const $ = (sel, root = document) => root.querySelector(sel);
const els = {
  sidebar: $('#sidebar'), main: $('#main'), detail: $('#detail'), dialog: $('#dialog'), toast: $('#toast'),
};
const wide = matchMedia('(min-width: 760px)');
const finePointer = matchMedia('(pointer: fine)');

const ui = { showDone: {}, lastView: 'myday', ...readJson(UI_KEY) };
let today = todayStr();
let route = { view: null, task: null };
let renderedView;
let detailStale = false;
let prevHash = null;
let routedHash = null;
let searchQuery = readSession(SEARCH_KEY);
let stepDraft = { taskId: null, text: '' }; // angefangener, noch nicht hinzugefügter Schritt
let selecting = false; // Mehrfachauswahl („Aufgaben auswählen“) aktiv
const picked = new Set(); // ausgewählte Aufgaben

function readSession(key) {
  try { return sessionStorage.getItem(key) || ''; } catch { return ''; }
}
function saveSearch() {
  try { sessionStorage.setItem(SEARCH_KEY, searchQuery); } catch { /* egal */ }
}

function readJson(key) {
  try { return JSON.parse(localStorage.getItem(key)) || {}; } catch { return {}; }
}
function saveUi() {
  try { localStorage.setItem(UI_KEY, JSON.stringify(ui)); } catch { /* egal */ }
}
const fontSize = () => (FONT_SIZES[ui.fontSize] ? ui.fontSize : DEFAULT_FONT_SIZE);
/** Neue Aufgaben gleich „heute fällig, täglich“ (Standard: ja; pro Gerät abschaltbar). */
const newTaskDaily = () => ui.newTaskDaily !== false;
/** Schriftgröße gilt pro Gerät (z. B. am iPhone größer als am PC). */
function applyFontSize() {
  document.documentElement.dataset.fs = fontSize();
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

// ================= Navigation =================
// #/            Übersicht (nur Handy)
// #/l/<ansicht> Liste oder Ansicht (myday, important, planned, Listen-ID)
// #/l/<ansicht>/t/<aufgabe>  mit geöffneter Aufgabe
// #/l/search    Suche (der Suchbegriff steht nicht in der Adresse, sondern im Sitzungsspeicher)

const viewHref = (v) => `#/l/${encodeURIComponent(v)}`;
const taskHref = (v, id) => `${viewHref(v)}/t/${encodeURIComponent(id)}`;
const normHash = (h) => (h && h !== '#' ? h : '#/');

function parseHash() {
  const m = location.hash.match(/^#\/l\/([^/]+)(?:\/t\/([^/]+))?$/);
  if (!m) return { view: null, task: null };
  try {
    return { view: decodeURIComponent(m[1]), task: m[2] ? decodeURIComponent(m[2]) : null };
  } catch {
    return { view: null, task: null }; // kaputte Adresse (z. B. „%E0“): zur Übersicht statt Absturz
  }
}

const viewExists = (v) => !!SMART[v] || v === SEARCH || !!store.list(v);
const viewName = (v) => (v === SEARCH ? 'Suche' : SMART[v]?.name ?? store.list(v)?.name ?? '');
const listName = (id) => store.list(id)?.name ?? store.list(INBOX_ID).name;

function onRoute() {
  if (location.hash !== routedHash) { prevHash = routedHash; routedHash = location.hash; }
  const r = parseHash();
  if (r.view && !viewExists(r.view)) { location.replace(wide.matches ? viewHref('myday') : '#/'); return; }
  if (!r.view && wide.matches) { location.replace(viewHref(viewExists(ui.lastView) ? ui.lastView : 'myday')); return; }
  if (r.task && !store.task(r.task)) { location.replace(viewHref(r.view)); return; }
  route = r;
  if (r.view && r.view !== SEARCH && ui.lastView !== r.view) { ui.lastView = r.view; saveUi(); }
  document.body.classList.remove('route-home', 'route-list', 'route-task');
  document.body.classList.add(r.task ? 'route-task' : r.view ? 'route-list' : 'route-home');
  renderAll();
}

/** Zurück: echter Browser-Schritt zurück, wenn man von dort kam, sonst direkt hinspringen. */
function goBack(parent) {
  if (prevHash !== null && normHash(prevHash) === normHash(parent)) history.back();
  else location.replace(parent);
}

// ================= Darstellung =================

function renderAll() {
  renderSidebar();
  if (route.view !== renderedView) renderMainSkeleton();
  else updateMainHeader();
  renderTaskList();
  renderDetail();
}

const count = (n) => (n ? `<span class="count">${n}</span>` : '');

function pills(overdue, dueToday) {
  return (overdue ? `<span class="pill pill-overdue" title="Überfällig" aria-label="${overdue} überfällig">${overdue}</span>` : '')
    + (dueToday ? `<span class="pill pill-today" title="Heute fällig" aria-label="${dueToday} heute fällig">${dueToday}</span>` : '');
}

function navItem(id, ic, name, extra, cls = '') {
  return `<a class="nav-item ${cls}${route.view === id ? ' active' : ''}" href="${viewHref(id)}">${icon(ic)}`
    + `<span class="nav-name">${esc(name)}</span><span class="nav-counts">${extra}</span></a>`;
}

/** Feld „Neue Aufgabe“ unten in der Übersicht (nur Handy): legt die Aufgabe an wie in „Geplant“. */
function quickAddHtml() {
  return `<form class="quick-add" autocomplete="off">
      <span class="add-plus" aria-hidden="true">${icon('plus')}</span>
      <input name="taskTitle" type="text" placeholder="Neue Aufgabe" enterkeyhint="done" maxlength="500" aria-label="Neue Aufgabe für „Geplant“">
      <button type="submit" class="add-btn" aria-label="Hinzufügen">${icon('check')}</button>
    </form>`;
}

function renderSidebar() {
  const c = store.counts(today);
  // Das Feld „Neue Aufgabe“ entsteht nur einmal und bleibt stehen, wenn der Rest neu gezeichnet wird.
  // Sonst wäre ein halb getippter Titel weg, sobald der Abgleich beim Öffnen der App Änderungen bringt.
  let body = els.sidebar.querySelector('.side-body');
  if (!body) {
    els.sidebar.innerHTML = `<div class="side-body"></div>${quickAddHtml()}`;
    body = els.sidebar.querySelector('.side-body');
  }
  const oldNav = body.querySelector('.nav');
  const scroll = oldNav ? oldNav.scrollTop : 0;
  body.innerHTML = `
    <header class="side-head">
      <div class="brand"><img class="brand-logo" src="icons/icon-192.png" alt=""><span>${APP_NAME}</span></div>
      <button class="icon-btn" data-action="settings" aria-label="Einstellungen" title="Einstellungen">${icon('settings')}</button>
    </header>
    <button class="search-open${route.view === SEARCH ? ' active' : ''}" data-action="open-search" title="Suchen (Strg + F)">${icon('search')}<span>Suchen</span></button>
    <div class="summary">
      <a class="sum-tile sum-overdue${c.overdue ? '' : ' zero'}" href="${viewHref('planned')}">
        <span class="sum-num">${c.overdue}</span><span class="sum-lbl">Überfällig</span></a>
      <a class="sum-tile sum-today${c.today ? '' : ' zero'}" href="${viewHref('planned')}">
        <span class="sum-num">${c.today}</span><span class="sum-lbl">Heute fällig</span></a>
    </div>
    <nav class="nav">
      ${navItem('myday', 'sun', 'Mein Tag', count(c.myday), 'smart-myday')}
      ${navItem('important', 'star', 'Wichtig', count(c.important), 'smart-important')}
      ${navItem('planned', 'calendar', 'Geplant', pills(c.overdue, c.today) + count(c.planned), 'smart-planned')}
      ${navItem('unplanned', 'calendarOff', 'Unverplant', count(c.unplanned), 'smart-unplanned')}
      ${navItem('all', 'all', 'Alle', count(c.all), 'smart-all')}
      ${navItem('completed', 'checkCircle', 'Abgeschlossen', '', 'smart-completed')}
      <div class="nav-sep" role="separator"></div>
      ${store.lists().map((l) => {
        const lc = c.lists[l.id];
        return navItem(l.id, 'list', l.name, pills(lc.overdue, lc.today) + count(lc.open));
      }).join('')}
    </nav>
    <button class="new-list" data-action="new-list">${icon('plus')}<span>Neue Liste</span></button>
    ${syncStatusHtml()}`;
  const nav = body.querySelector('.nav');
  if (nav) nav.scrollTop = scroll;
  applyBadge(badgeCount(c)); // Zahl auf dem App-Symbol, wo möglich
}

function syncText() {
  const s = sync.status;
  if (!cloud.isConnected()) return cloud.isConfigured() ? `Nur auf diesem Gerät · mit ${cloud.label} verbinden` : 'Nur auf diesem Gerät gespeichert';
  switch (s.state) {
    case 'syncing':
      if (s.retry) return 'Offline · Änderungen werden nachgeholt'; // neuer Versuch nach Netzausfall: still im Hintergrund
      if (s.slow) return `Verbinde mit ${cloud.label} …`; // dauert länger: alten Stand nicht als aktuell zeigen
      return s.at ? `Synchronisiert · ${formatSyncTime(s.at)}` : 'Synchronisiere …';
    case 'ok': return `Synchronisiert · ${formatSyncTime(s.at)}`;
    case 'offline': return 'Offline · Änderungen werden nachgeholt';
    case 'auth': return `${cloud.label}-Anmeldung ungültig · neu verbinden`;
    case 'error': return 'Sync-Fehler · Details in den Einstellungen';
    default: return `Mit ${cloud.label} verbunden`;
  }
}

function syncStatusHtml() {
  let st = cloud.isConnected() ? sync.status.state : 'local';
  if (st === 'syncing' && sync.status.retry) st = 'offline'; // neuer Versuch nach Netzausfall: weiter als offline zeigen
  const ic = st === 'offline' || st === 'local' ? 'cloudOff' : 'cloud';
  return `<button class="sync-status state-${st}" data-action="settings">${icon(ic)}<span>${esc(syncText())}</span></button>`;
}

function renderMainSkeleton() {
  renderedView = route.view;
  selecting = false; // andere Ansicht: Auswahl beenden
  picked.clear();
  const v = route.view;
  if (!v) { els.main.innerHTML = ''; return; }
  if (v === SEARCH) {
    els.main.className = 'pane main view-search';
    els.main.innerHTML = `
    <header class="main-head search-head">
      <button class="icon-btn back-btn" data-action="back-home" aria-label="Zurück zur Übersicht">${icon('back')}</button>
      <label class="search-field">${icon('search')}
        <input type="search" class="search-input" value="${esc(searchQuery)}" placeholder="Suchen" enterkeyhint="search"
          autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" maxlength="200" aria-label="Suchbegriff">
      </label>
    </header>
    <div class="task-scroll"></div>`;
    updateMainHeader();
    return;
  }
  els.main.className = `pane main view-${SMART[v] ? v : 'list'}`;
  els.main.innerHTML = `
    <header class="main-head">
      <button class="icon-btn back-btn" data-action="back-home" aria-label="Zurück zur Übersicht">${icon('back')}</button>
      <div class="head-titles">
        <h1 class="view-title">${icon(SMART[v]?.icon ?? 'list')}<span class="view-name"></span></h1>
        <div class="view-sub"></div>
      </div>
      <button class="icon-btn head-menu" data-action="view-menu" aria-label="Optionen für diese Liste" title="Optionen">${icon('more')}</button>
      <button class="sel-cancel" data-action="sel-cancel">Fertig</button>
    </header>
    ${v === 'completed' ? '' : `<form class="add-task" autocomplete="off">
      <span class="add-plus" aria-hidden="true">${icon('plus')}</span>
      <input name="taskTitle" type="text" placeholder="Aufgabe hinzufügen" enterkeyhint="done" maxlength="500" aria-label="Neue Aufgabe">
      <button type="submit" class="add-btn" aria-label="Hinzufügen">${icon('check')}</button>
    </form>`}
    <div class="task-scroll"></div>
    <div class="select-bar" hidden>
      <div class="select-count" role="status" aria-live="polite"></div>
      <div class="select-actions">
        <button class="sel-btn" data-action="sel-all">${icon('select')}<span>Alle</span></button>
        <button class="sel-btn" data-action="sel-due">${icon('calendar')}<span>Datum</span></button>
        <button class="sel-btn" data-action="sel-move">${icon('move')}<span>Verschieben</span></button>
        <button class="sel-btn" data-action="sel-done">${icon('check')}<span>Erledigt</span></button>
        <button class="sel-btn danger" data-action="sel-delete">${icon('trash')}<span>Löschen</span></button>
      </div>
    </div>`;
  updateMainHeader();
}

function updateMainHeader() {
  const v = route.view;
  if (!v) { document.title = APP_NAME; return; }
  if (v === SEARCH) { document.title = `Suche – ${APP_NAME}`; return; }
  els.main.querySelector('.view-name').textContent = viewName(v);
  els.main.querySelector('.view-sub').textContent = v === 'myday' ? formatLongDate(new Date()) : '';
  document.title = `${viewName(v)} – ${APP_NAME}`;
}

function tasksForView(v) {
  const all = store.tasks();
  if (v === SEARCH) return [];
  if (v === 'myday') return all.filter((t) => t.myDay === today);
  if (v === 'important') return all.filter((t) => t.important);
  if (v === 'planned') return all.filter((t) => t.due);
  if (v === 'unplanned') return all.filter((t) => !t.due);
  if (v === 'all') return all;
  if (v === 'completed') return all.filter((t) => t.done);
  return all.filter((t) => store.listIdOf(t) === v);
}

const byCreatedDesc = (a, b) => b.createdAt - a.createdAt;
const byDue = (a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : b.createdAt - a.createdAt);

function renderTaskList() {
  if (swipe?.active) { swipeListStale = true; return; } // nicht unter dem Finger neu zeichnen
  const box = els.main.querySelector('.task-scroll');
  if (!box || !route.view) return;
  const v = route.view;
  if (v === SEARCH) { setListHtml(box, searchResultsHtml()); return; }
  const all = tasksForView(v);
  const open = all.filter((t) => !t.done);
  const done = all.filter((t) => t.done).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0));
  const showList = !!SMART[v];
  let html = '';

  if (v === 'planned') {
    const tomorrow = addDays(today, 1);
    const groups = [
      ['overdue', 'Überfällig', (t) => t.due < today],
      ['today', 'Heute', (t) => t.due === today],
      ['tomorrow', 'Morgen', (t) => t.due === tomorrow],
      ['later', 'Später', (t) => t.due > tomorrow],
    ];
    for (const [key, title, match] of groups) {
      const items = open.filter(match).sort(byDue);
      if (!items.length) continue;
      html += `<h2 class="group-title g-${key}">${title} <span class="group-count">${items.length}</span></h2>`
        + `<ul class="tasks">${items.map((t) => taskRow(t, showList)).join('')}</ul>`;
    }
  } else if (v === 'all') {
    // nach Listen geordnet, in der Reihenfolge der Seitenleiste
    for (const l of store.lists()) {
      const items = open.filter((t) => store.listIdOf(t) === l.id).sort(byCreatedDesc);
      if (!items.length) continue;
      html += `<h2 class="group-title g-list">${esc(l.name)} <span class="group-count">${items.length}</span></h2>`
        + `<ul class="tasks">${items.map((t) => taskRow(t, false)).join('')}</ul>`;
    }
  } else if (v === 'completed') {
    if (done.length) html += `<ul class="tasks done-list">${done.map((t) => taskRow(t, true)).join('')}</ul>`;
  } else if (open.length) {
    html += `<ul class="tasks">${open.sort(byCreatedDesc).map((t) => taskRow(t, showList)).join('')}</ul>`;
  }

  if (v === 'completed') {
    if (!done.length) html += emptyState(v, 0);
  } else {
    if (!open.length) html += emptyState(v, done.length);
    html += doneSection(v, done.length, () => done.map((t) => taskRow(t, showList)).join(''));
  }
  setListHtml(box, html);
  renderSelectBar();
}

function setListHtml(box, html) {
  const scroll = box.scrollTop;
  box.innerHTML = html;
  box.scrollTop = scroll;
}

/** Aufklappbarer Bereich „Erledigt“. rows() liefert die Zeilen erst, wenn er aufgeklappt ist. */
function doneSection(v, n, rows) {
  if (!n) return '';
  const show = !!ui.showDone[v];
  return `<button class="done-toggle" data-action="toggle-show-done" aria-expanded="${show}">`
    + `${icon(show ? 'chevronDown' : 'chevronRight')}<span>Erledigt</span><span class="count">${n}</span></button>`
    + (show ? `<ul class="tasks done-list">${rows()}</ul>` : '');
}

const HINT_LABEL = { note: 'Notiz', step: 'Schritt', att: 'Anhang' };

function searchResultsHtml() {
  const words = parseQuery(searchQuery);
  if (!words.length) {
    return `<div class="empty">${icon('search')}<p class="empty-title">Aufgaben durchsuchen</p>`
      + '<p>Gesucht wird in allen Listen: in Titeln, Notizen, Schritten und Namen von Anhängen.</p></div>';
  }
  const hits = [];
  for (const t of store.tasks()) {
    const m = matchTask(t, words);
    if (m) hits.push({ t, m });
  }
  const order = (a, b) => a.m.rank - b.m.rank || b.t.createdAt - a.t.createdAt;
  const open = hits.filter((h) => !h.t.done).sort(order);
  const done = hits.filter((h) => h.t.done).sort(order);
  const row = (h) => taskRow(h.t, true, h.m.hint);
  if (!hits.length) {
    return `<div class="empty">${icon('search')}<p class="empty-title">Keine Treffer für „${esc(searchQuery.trim())}“</p>`
      + '<p>Prüfen Sie die Schreibweise oder suchen Sie nach einem anderen Wort.</p></div>';
  }
  return `<p class="search-count">${hits.length === 1 ? '1 Treffer' : `${hits.length} Treffer`}`
    + `${done.length ? `, davon ${done.length} erledigt` : ''}</p>`
    + (open.length ? `<ul class="tasks">${open.map(row).join('')}</ul>` : '')
    + doneSection(SEARCH, done.length, () => done.map(row).join(''));
}

function taskRow(t, showList, hint = null) {
  const ds = dueState(t, today);
  const meta = [];
  if (showList) meta.push(`<span class="meta-list">${esc(listName(t.listId))}</span>`);
  if (t.myDay === today && route.view !== 'myday') meta.push(`<span class="meta-myday">${icon('sun')}Mein Tag</span>`);
  const steps = t.steps || [];
  if (steps.length) {
    const nDone = steps.filter((s) => s.done).length;
    meta.push(`<span class="meta-steps${nDone === steps.length ? ' all' : ''}" title="Schritte">${nDone} von ${steps.length}</span>`);
  }
  if (t.due) {
    const rep = t.repeat ? `<span class="meta-repeat" title="${esc(repeatLabel(t.repeat))}">${icon('repeat')}</span>` : '';
    meta.push(`<span class="meta-due ${ds || ''}">${icon('calendar')}${ds === 'overdue' ? 'Überfällig · ' : ''}${esc(formatDue(t.due, today))}${rep}</span>`);
  }
  const nAtt = t.attachments?.length || 0;
  const extras = (nAtt ? `<span class="meta-att" title="${nAtt === 1 ? '1 Anhang' : `${nAtt} Anhänge`}">${icon('paperclip')}${nAtt}</span>` : '')
    + (t.note && t.note.trim() ? `<span class="meta-note" title="Hat eine Notiz">${icon('note')}</span>` : '');
  const metaHtml = meta.join('<span class="sep">·</span>') + extras;
  const cls = ['task', t.done && 'done', ds === 'overdue' && 'overdue', ds === 'today' && 'due-today', route.task === t.id && 'selected',
    selecting && picked.has(t.id) && 'picked'].filter(Boolean).join(' ');
  return `<li class="${cls}" data-id="${esc(t.id)}">
    <button class="check" data-action="toggle-done" aria-label="${t.done ? 'Als nicht erledigt markieren' : 'Als erledigt markieren'}" aria-pressed="${t.done}">${icon('check')}</button>
    <a class="task-body" href="${taskHref(route.view, t.id)}">
      <span class="task-title">${esc(t.title)}</span>
      ${metaHtml ? `<span class="task-meta">${metaHtml}</span>` : ''}
      ${hint ? `<span class="task-hint"><b>${HINT_LABEL[hint.kind]}:</b> ${esc(hint.text)}</span>` : ''}
    </a>
    <button class="star${t.important ? ' on' : ''}" data-action="toggle-star" aria-label="Wichtig" aria-pressed="${t.important}">${icon('star', t.important ? 'filled' : '')}</button>
  </li>`;
}

function emptyState(v, doneCount) {
  const texts = {
    myday: ['sun', 'Was steht heute an?', 'Tragen Sie hier Aufgaben für heute ein oder wählen Sie in einer Aufgabe „Zu Mein Tag hinzufügen“.'],
    important: ['star', 'Noch nichts als wichtig markiert', 'Tippen Sie bei einer Aufgabe auf den Stern, dann erscheint sie hier.'],
    planned: ['calendar', 'Nichts geplant', 'Aufgaben mit Fälligkeitsdatum erscheinen hier, sortiert nach Datum.'],
    unplanned: ['calendarOff', 'Alles verplant', 'Hier erscheinen offene Aufgaben ohne Fälligkeitsdatum.'],
    all: ['all', doneCount ? 'Alles erledigt!' : 'Keine offenen Aufgaben', 'Hier erscheinen alle offenen Aufgaben aus allen Listen.'],
    completed: ['checkCircle', 'Noch nichts abgeschlossen', 'Abgehakte Aufgaben aus allen Listen erscheinen hier, die zuletzt erledigten oben.'],
  };
  const [ic, title, text] = texts[v] ?? (doneCount
    ? ['check', 'Alles erledigt!', 'In dieser Liste ist nichts mehr offen.']
    : ['list', 'Noch keine Aufgaben', 'Bei „Aufgabe hinzufügen“ eintippen und mit der Eingabetaste hinzufügen.']);
  return `<div class="empty">${icon(ic)}<p class="empty-title">${title}</p><p>${text}</p></div>`;
}

function renderDetail(force = false) {
  const t = route.task ? store.task(route.task) : null;
  document.body.classList.toggle('has-detail', !!t);
  if (!t) {
    els.detail.innerHTML = '';
    els.detail.dataset.id = '';
    return;
  }
  // Nicht neu zeichnen, während in Titel, Notiz oder einem Schritt getippt oder ein Schritt gezogen wird
  const active = document.activeElement;
  const sameTask = els.detail.dataset.id === t.id;
  if (!force && sameTask && stepDrag) { detailStale = true; return; }
  if (!force && sameTask && els.detail.contains(active) && active.matches('textarea, input[type="text"]')) {
    detailStale = true;
    return;
  }
  detailStale = false;
  const scroll = sameTask ? els.detail.querySelector('.detail-scroll')?.scrollTop || 0 : 0;
  els.detail.dataset.id = t.id;
  const steps = t.steps || [];
  const ds = dueState(t, today);
  const inMyDay = t.myDay === today;
  const dueLabel = t.due
    ? `${ds === 'overdue' ? 'Überfällig · ' : 'Fällig: '}${esc(formatDue(t.due, today))}`
    : 'Fälligkeitsdatum hinzufügen';

  els.detail.innerHTML = `
    <header class="detail-head">
      <button class="icon-btn back-btn" data-action="close-detail" aria-label="Zurück">${icon('back')}</button>
      <span class="detail-crumb">${icon('list')}${esc(listName(t.listId))}</span>
      <button class="icon-btn close-btn" data-action="close-detail" aria-label="Schließen" title="Schließen">${icon('close')}</button>
    </header>
    <div class="detail-scroll">
      <div class="card task-card">
        <div class="title-card${t.done ? ' done' : ''}">
          <button class="check" data-action="toggle-done" aria-label="${t.done ? 'Als nicht erledigt markieren' : 'Als erledigt markieren'}" aria-pressed="${t.done}">${icon('check')}</button>
          <textarea class="title-input" data-field="title" rows="1" maxlength="500" aria-label="Titel der Aufgabe">${esc(t.title)}</textarea>
          <button class="star${t.important ? ' on' : ''}" data-action="toggle-star" aria-label="Wichtig" aria-pressed="${t.important}">${icon('star', t.important ? 'filled' : '')}</button>
        </div>
        ${steps.length ? `<ul class="steps" aria-label="Schritte">${steps.map(stepRow).join('')}</ul>` : ''}
        <form class="add-step" autocomplete="off">
          <span class="add-step-plus" aria-hidden="true">${icon('plus')}</span>
          <textarea class="step-new" name="stepTitle" rows="1" placeholder="${steps.length ? 'Nächster Schritt' : 'Schritt hinzufügen'}" maxlength="500" enterkeyhint="enter" aria-label="Neuer Schritt">${esc(stepDraft.taskId === t.id ? stepDraft.text : '')}</textarea>
        </form>
      </div>

      <div class="card">
        <button class="row-btn${inMyDay ? ' on' : ''}" data-action="toggle-myday">${icon('sun')}
          <span>${inMyDay ? 'In „Mein Tag“' : 'Zu „Mein Tag“ hinzufügen'}</span>${inMyDay ? `<span class="row-end">${icon('close')}</span>` : ''}</button>
      </div>

      <div class="card">
        <div class="row-btn date-row${t.due ? ' on' : ''}${ds ? ' ' + ds : ''}">${icon('calendar')}<span>${dueLabel}</span>
          <input type="date" class="date-input" data-field="due" value="${esc(t.due || '')}" aria-label="Fälligkeitsdatum wählen">
        </div>
        <div class="chips">
          <button class="chip" data-action="set-due" data-due="today">Heute</button>
          <button class="chip" data-action="set-due" data-due="tomorrow">Morgen</button>
          <button class="chip" data-action="set-due" data-due="nextweek">Nächste Woche</button>
          ${t.due ? '<button class="chip chip-clear" data-action="set-due" data-due="">Entfernen</button>' : ''}
        </div>
        <div class="repeat-row${t.repeat ? ' on' : ''}">
          <button class="row-btn" data-action="repeat-menu">${icon('repeat')}<span>${t.repeat ? esc(repeatLabel(t.repeat)) : 'Wiederholen'}</span></button>
          ${t.repeat ? `<button class="icon-btn repeat-clear" data-action="repeat-clear" aria-label="Wiederholung entfernen" title="Wiederholung entfernen">${icon('close')}</button>` : ''}
        </div>
      </div>

      <div class="card">
        <label class="row-btn select-row">${icon('list')}<span>Liste</span>
          <select data-field="listId" aria-label="Liste">${store.lists().map((l) => `<option value="${esc(l.id)}"${l.id === store.listIdOf(t) ? ' selected' : ''}>${esc(l.name)}</option>`).join('')}</select>
        </label>
      </div>

      ${attachmentsCard(t)}

      <div class="card">
        <textarea class="note-input" data-field="note" rows="4" placeholder="Notiz hinzufügen" aria-label="Notiz">${esc(t.note || '')}</textarea>
        ${noteLinksHtml(t.note)}
      </div>
    </div>
    <footer class="detail-foot">
      <span>Erstellt ${esc(formatDateTime(t.createdAt))}</span>
      <button class="icon-btn danger" data-action="delete-task" aria-label="Aufgabe löschen" title="Aufgabe löschen">${icon('trash')}</button>
    </footer>`;
  autosize(els.detail.querySelector('.title-input'));
  for (const el of els.detail.querySelectorAll('.step-input, .step-new, .note-input')) autosize(el);
  // Schon hier und direkt am Griff anmelden: Der Browser legt zu Beginn der Berührung fest, ob er auf die Seite
  // wartet, und nach einem Neuzeichnen gehen Berührungen weiter an den alten Griff.
  for (const el of els.detail.querySelectorAll('.step-grip')) el.addEventListener('touchmove', blockScroll, { passive: false });
  // Breite der Fortschrittsbalken per Skript setzen (die Schutzregeln der Seite verbieten style-Attribute)
  for (const el of els.detail.querySelectorAll('.att-bar-fill[data-p]')) el.style.width = `${el.dataset.p}%`;
  if (scroll) els.detail.querySelector('.detail-scroll').scrollTop = scroll;
  prefetchLinks(t);
  prefetchFiles(t);
}

/**
 * Links aus der Notiz als antippbare Zeilen (im Textfeld selbst lassen sie sich nicht antippen).
 * Fett steht die Website, auf die der Link wirklich führt; geöffnet wird in einem neuen Fenster.
 * Links auf einen Claude-Chat öffnen die Claude-App, deshalb ohne neues Fenster (es bliebe leer stehen).
 */
function noteLinksHtml(note) {
  const links = extractLinks(note);
  if (!links.length) return '';
  return `<div class="note-links" aria-label="Links in der Notiz">${links.map((l) => (l.claudeChat ? `
    <a class="note-link" href="${esc(l.href)}" rel="noopener noreferrer" title="${esc(l.href)}">${icon('link')}
      <span class="nl-text"><span class="nl-host">Chat in Claude öffnen</span><span class="nl-rest">Nur am PC mit der Claude-App</span></span>
    </a>` : `
    <a class="note-link" href="${esc(l.href)}" target="_blank" rel="noopener noreferrer" title="${esc(l.href)}">${icon('link')}
      <span class="nl-text"><span class="nl-host">${esc(l.host)}</span>${l.rest ? `<span class="nl-rest">${esc(l.rest)}</span>` : ''}${
        l.withLogin ? '<span class="nl-warn">Vorsicht: Die Adresse enthält einen Anmeldenamen und führt zur fett gezeigten Seite.</span>' : ''}</span>
    </a>`)).join('')}</div>`;
}

/** Nur die Link-Zeilen unter der Notiz erneuern (auch während getippt wird, ohne das Feld zu stören). */
function refreshNoteLinks(noteEl) {
  const old = noteEl.parentElement?.querySelector('.note-links');
  const html = noteLinksHtml(noteEl.value);
  if (old) old.outerHTML = html || '';
  else if (html) noteEl.insertAdjacentHTML('afterend', html);
}

function stepRow(s, i, all) {
  // Griff zum Verschieben erst ab zwei Schritten
  const grip = all?.length > 1
    ? `<button type="button" class="icon-btn step-grip" aria-label="Schritt „${esc(s.title)}“ verschieben (ziehen oder Pfeiltasten)" title="Ziehen zum Verschieben">${icon('grip')}</button>`
    : '';
  return `<li class="step${s.done ? ' done' : ''}" data-step="${esc(s.id)}">
          <button class="check" data-action="toggle-step" aria-label="${s.done ? 'Schritt als nicht erledigt markieren' : 'Schritt als erledigt markieren'}" aria-pressed="${s.done}">${icon('check')}</button>
          <textarea class="step-input" rows="1" maxlength="500" enterkeyhint="done" aria-label="Schritt">${esc(s.title)}</textarea>
          <button class="icon-btn step-del" data-action="delete-step" aria-label="Schritt „${esc(s.title)}“ löschen" title="Schritt löschen">${icon('close')}</button>
          ${grip}
        </li>`;
}

// ---------- Anhänge (Darstellung) ----------

const uploads = new Map(); // laufende Uploads: id → { id, taskId, name, type, size, progress, state, file }

function attachmentsCard(t) {
  const atts = t.attachments || [];
  const ups = [...uploads.values()].filter((u) => u.taskId === t.id);
  return `
      <div class="card att-card">
        ${atts.map(attRow).join('')}
        ${ups.map(uploadRow).join('')}
        <button class="row-btn att-add" data-action="add-att">${icon('paperclip')}<span>Datei hinzufügen</span></button>
      </div>`;
}

function attRow(a) {
  return `<div class="att">
          <a class="att-main att-open" data-action="open-att" data-att="${esc(a.id)}" data-file="${esc(a.fileId)}" href="${esc(freshLink(a.fileId) || '#')}" target="_blank" rel="noopener noreferrer">
            <span class="att-badge kind-${fileKind(a.name, a.type)}">${esc(badgeText(a.name, a.type))}</span>
            <span class="att-text"><span class="att-name">${esc(a.name)}</span>
              <span class="att-sub"><span>${esc(formatSize(a.size))} · ${esc(formatShortDate(a.addedAt))}</span>${OFFLINE_FILES && fileCache.has(a.fileId) ? LOCAL_MARK : ''}</span></span>
          </a>
          <button class="icon-btn att-del" data-action="delete-att" data-att="${esc(a.id)}" aria-label="Anhang ${esc(a.name)} löschen" title="Anhang löschen">${icon('close')}</button>
        </div>`;
}

function uploadRow(u) {
  return `<div class="att uploading${uploadIndeterminate(u) ? ' indet' : ''}" data-upload="${esc(u.id)}">
          <span class="att-main">
            <span class="att-badge kind-${fileKind(u.name, u.type)}">${esc(badgeText(u.name, u.type))}</span>
            <span class="att-text"><span class="att-name">${esc(u.name)}</span>
              <span class="att-sub"><span class="att-bar"><span class="att-bar-fill" data-p="${Math.round(u.progress * 100)}"></span></span>
              <span class="att-pct">${uploadLabel(u)}</span></span></span>
          </span>
        </div>`;
}

const uploadIndeterminate = (u) => u.state === 'uploading' && !u.progress;
const uploadLabel = (u) => (u.state === 'waiting' ? 'Wartet …' : u.progress ? `${Math.round(u.progress * 100)} %` : 'Lädt hoch …');

/** Fortschritt ändern, ohne die ganze Detailansicht neu zu zeichnen. */
function updateUploadRow(u) {
  const row = els.detail.querySelector(`[data-upload="${CSS.escape(u.id)}"]`);
  if (!row) return;
  row.classList.toggle('indet', uploadIndeterminate(u));
  row.querySelector('.att-bar-fill').style.width = `${Math.round(u.progress * 100)}%`;
  row.querySelector('.att-pct').textContent = uploadLabel(u);
}

const LOCAL_MARK = `<span class="att-local">${icon('check')}offline verfügbar</span>`;

/** Hinweis „offline verfügbar“ in der offenen Aufgabe nachziehen, ohne sie neu zu zeichnen. */
function updateLocalMarks() {
  for (const el of els.detail.querySelectorAll('.att-open[data-file]')) {
    const sub = el.querySelector('.att-sub');
    const mark = sub?.querySelector('.att-local');
    const has = fileCache.has(el.dataset.file);
    if (has && sub && !mark) sub.insertAdjacentHTML('beforeend', LOCAL_MARK);
    else if (!has && mark) mark.remove();
  }
}

// ---------- Anhänge (Links zum Öffnen) ----------
// Die Cloud liefert pro Datei einen zeitlich begrenzten Link. Er wird beim Öffnen der Aufgabe
// schon geholt, damit ein Antippen den Anhang sofort öffnet (wichtig fürs iPhone).

const linkCache = new Map(); // fileId → { url, until }
const linkRequests = new Map(); // fileId → Promise
const linkFailedAt = new Map(); // fileId → Zeitpunkt des letzten Fehlschlags

function freshLink(fileId) {
  const l = linkCache.get(String(fileId));
  return l && l.until > Date.now() ? l.url : null;
}

function getLink(fileId) {
  const key = String(fileId);
  const fresh = freshLink(key);
  if (fresh) return Promise.resolve(fresh);
  if (linkRequests.has(key)) return linkRequests.get(key);
  const p = cloud.fileLink(key)
    .then(({ url, expires }) => {
      linkCache.set(key, { url, until: Math.min(expires - 60_000, Date.now() + 15 * 60_000) });
      linkFailedAt.delete(key);
      return url;
    })
    .catch((e) => { linkFailedAt.set(key, Date.now()); throw e; })
    .finally(() => linkRequests.delete(key));
  linkRequests.set(key, p);
  return p;
}

function prefetchLinks(t) {
  if (IOS || !cloud.isConnected() || navigator.onLine === false) return;
  for (const a of t.attachments || []) {
    const key = String(a.fileId);
    if (freshLink(key) || linkRequests.has(key) || Date.now() - (linkFailedAt.get(key) || 0) < 60_000) continue;
    getLink(key)
      .then((url) => {
        for (const el of els.detail.querySelectorAll(`.att-open[data-file="${CSS.escape(key)}"]`)) el.href = url;
      })
      .catch(() => { /* wird beim Antippen erneut versucht */ });
  }
}

// ---------- Anhänge vorab laden (iPhone/iPad) ----------
// Beim Öffnen einer Aufgabe holt die App deren Anhänge im Hintergrund auf das Gerät (Einstellung,
// Standard: an). Danach öffnet ein Antippen sie sofort, auch im Flugmodus.

const prefetchOn = () => ui.attPrefetch !== false;
const looksOffline = () => navigator.onLine === false || sync.status.state === 'offline';

function canPrefetchFiles() {
  return OFFLINE_FILES && prefetchOn() && cloud.isConnected() && !looksOffline();
}

function prefetchFiles(t) {
  if (t.attachments?.length && canPrefetchFiles()) files.prefetch(t.attachments);
}

function autosize(el) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = el.scrollHeight + 'px';
}

// ================= Aktionen =================

function toggleDone(id, button) {
  const t = store.task(id);
  if (!t) return;
  if (t.done) { store.uncompleteTask(id); return; }
  const row = button.closest('.task, .title-card');
  if (row?.classList.contains('completing')) return;
  row?.classList.add('completing');
  setTimeout(() => {
    const next = store.completeTask(id, today);
    // Wiederkehrende Aufgabe: Bescheid geben, wann die nächste fällig ist (mit „Rückgängig“)
    if (next) toast(`Nächste Wiederholung: ${formatDue(next.due, today)}`, 'Rückgängig', () => store.uncompleteTask(id), 8000);
  }, 180);
}

// ---------- Wiederholungen ----------

async function repeatMenu(id) {
  const t = store.task(id);
  if (!t) return;
  const items = [
    { value: 'daily', label: 'Täglich', icon: 'repeat' },
    { value: 'weekdays', label: 'Wochentags (Mo–Fr)', icon: 'repeat' },
    { value: 'weekly', label: 'Wöchentlich', icon: 'repeat' },
    { value: 'monthly', label: 'Monatlich', icon: 'repeat' },
    { value: 'yearly', label: 'Jährlich', icon: 'repeat' },
    { value: 'custom', label: 'Benutzerdefiniert …', icon: 'edit' },
  ];
  if (t.repeat) items.push({ value: 'none', label: 'Nicht mehr wiederholen', icon: 'close', danger: true });
  const choice = await sheetDialog('Wiederholen', items);
  if (!choice) return;
  if (choice === 'none') { store.setRepeat(id, null); return; }
  if (choice === 'custom') { repeatCustom(id); return; }
  store.setRepeat(id, presetRepeat(choice, t.due || today), today);
}

/** Eigener Rhythmus: „Alle N Tage/Wochen/Monate/Jahre“, bei Wochen mit Wochentagen. */
async function repeatCustom(id) {
  const t = store.task(id);
  if (!t) return;
  const due = t.due || today;
  const cur = normalizeRepeat(t.repeat) || presetRepeat('weekly', due);
  const days = cur.unit === 'week' && cur.weekdays ? cur.weekdays : [new Date(`${due}T12:00`).getDay()];
  const unitOpt = (u) => `<option value="${u}"${cur.unit === u ? ' selected' : ''}>${UNIT_NAMES[u]}</option>`;
  const closed = showDialog(`
    <form class="dlg repeat-dlg">
      <h2>Wiederholen</h2>
      <div class="repeat-line">
        <span>Alle</span>
        <input type="number" name="n" min="1" max="99" value="${cur.interval}" inputmode="numeric" aria-label="Anzahl">
        <select name="unit" aria-label="Einheit">${['day', 'week', 'month', 'year'].map(unitOpt).join('')}</select>
      </div>
      <div class="wd-row"${cur.unit === 'week' ? '' : ' hidden'} role="group" aria-label="Wochentage">
        ${WEEKDAYS.map(([d, name]) => `<button type="button" class="wd${days.includes(d) ? ' on' : ''}" data-action="wd-toggle" data-wd="${d}" aria-pressed="${days.includes(d)}">${name}</button>`).join('')}
      </div>
      <div class="dlg-actions">
        <button type="button" class="btn" data-dlg-close="">Abbrechen</button>
        <button type="submit" class="btn primary">Speichern</button>
      </div>
    </form>`);
  const form = els.dialog.querySelector('form');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const unit = form.elements.unit.value;
    const r = { unit, interval: Number(form.elements.n.value) || 1 };
    if (unit === 'week') {
      const picked = [...form.querySelectorAll('.wd.on')].map((b) => Number(b.dataset.wd));
      r.weekdays = picked.length ? picked : [new Date(`${due}T12:00`).getDay()];
    }
    if (unit === 'month' || unit === 'year') {
      const d = new Date(`${due}T12:00`);
      r.day = d.getDate();
      if (unit === 'year') r.month = d.getMonth() + 1;
    }
    form.dataset.value = JSON.stringify(r);
    els.dialog.close('ok');
  });
  if ((await closed) === 'ok') store.setRepeat(id, JSON.parse(form.dataset.value), today);
}

/** Löschen mit Sicherheitsabfrage (auf Wunsch statt „Rückgängig“, wie bei Microsoft To Do). */
async function deleteTaskConfirmed(id) {
  const task = store.task(id);
  if (!task) return;
  const n = task.attachments?.length || 0;
  const ok = await confirmDialog({
    title: `„${trunc(task.title, 60)}“ wird endgültig gelöscht.`,
    text: n ? `${n === 1 ? 'Der Anhang wird' : `Die ${n} Anhänge werden`} in ${cloud.label} ebenfalls gelöscht.` : '',
    ok: 'Aufgabe löschen',
    danger: true,
  });
  if (!ok) return false;
  const t = store.deleteTask(id);
  if (!t) return false;
  // Sofort ersetzen statt history.back(): das läuft zeitversetzt und könnte sich mit dem nächsten Tippen überschneiden
  if (route.task === id) location.replace(viewHref(route.view));
  // Nach der kurzen Frist die Anhänge in der Cloud löschen (der Abgleich stößt das Aufräumen an)
  if (t.attachments?.length) setTimeout(() => sync.sync('cleanup'), FILE_DELETE_GRACE_MS + 1000);
  return true;
}

// ---------- Wischen zum Löschen (Handy) ----------
// Eine Aufgabe in der Liste weit nach links wischen – mindestens die halbe Zeilenbreite –, dann kommt die
// gewohnte Sicherheitsabfrage. Kürzer gewischt springt die Zeile zurück; ab der Hälfte zeigt der Hintergrund
// „Jetzt loslassen“. Nur mit Finger oder Stift. Senkrechtes Scrollen bleibt dem Browser überlassen.

const SWIPE_START_PX = 14; // so weit waagerecht, bevor das Wischen beginnt
const SWIPE_SHARE = 0.5; // Anteil der Zeilenbreite, ab dem nach dem Loslassen gefragt wird
let swipe = null;
let swipeListStale = false; // Liste während des Wischens nicht neu zeichnen, danach nachholen
let swallowClickUntil = 0;

function swipeStart(e) {
  if (swipe || selecting || stepDrag || els.dialog.open) return;
  if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return;
  const row = e.target.closest?.('#main .task[data-id]');
  if (!row) return;
  swipe = { row, id: row.dataset.id, pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, dx: 0, active: false, armed: false, under: null };
}

function swipeMove(e) {
  const s = swipe;
  if (!s || e.pointerId !== s.pointerId) return;
  const dx = e.clientX - s.x0;
  const dy = e.clientY - s.y0;
  if (!s.active) {
    if (Math.abs(dy) > SWIPE_START_PX && Math.abs(dy) >= Math.abs(dx)) { swipe = null; return; } // senkrecht: scrollen
    if (dx > -SWIPE_START_PX || Math.abs(dx) < Math.abs(dy) * 1.5) return; // noch zu wenig, schräg oder nach rechts
    if (!s.row.isConnected) { swipe = null; return; }
    s.active = true;
    s.width = s.row.offsetWidth;
    const under = document.createElement('div');
    under.className = 'swipe-under';
    under.innerHTML = `<span><span class="swipe-label">Löschen</span>${icon('trash')}</span>`;
    Object.assign(under.style, {
      top: `${s.row.offsetTop}px`, left: `${s.row.offsetLeft}px`, width: `${s.width}px`, height: `${s.row.offsetHeight}px`,
    });
    s.row.parentElement.append(under);
    s.under = under;
    s.row.classList.add('swiping');
    try { s.row.setPointerCapture(e.pointerId); } catch { /* ältere Browser: Ereignisse kommen trotzdem am Dokument an */ }
  }
  s.dx = Math.max(-s.width, Math.min(0, dx));
  s.row.style.transform = `translateX(${s.dx}px)`;
  const armed = -s.dx >= s.width * SWIPE_SHARE;
  if (armed !== s.armed) {
    s.armed = armed;
    s.under.classList.toggle('armed', armed);
    s.under.querySelector('.swipe-label').textContent = armed ? 'Jetzt loslassen' : 'Löschen';
  }
}

async function swipeEnd(e, cancel = false) {
  const s = swipe;
  if (!s || (e && e.pointerId !== s.pointerId)) return;
  swipe = null;
  if (!s.active) return;
  swallowClickUntil = Date.now() + 600; // das folgende „click“ öffnet die Aufgabe nicht
  const back = () => {
    s.row.classList.add('swipe-back');
    s.row.style.transform = '';
    setTimeout(() => { s.row.classList.remove('swiping', 'swipe-back'); s.under?.remove(); }, 250);
    if (swipeListStale) { swipeListStale = false; renderTaskList(); }
  };
  if (cancel || !s.armed || !store.task(s.id)) { back(); return; }
  s.row.classList.add('swipe-back');
  s.row.style.transform = `translateX(${-s.width}px)`;
  s.under.querySelector('.swipe-label').textContent = 'Löschen?';
  const deleted = await deleteTaskConfirmed(s.id); // gewohnte Sicherheitsabfrage
  if (!deleted) back();
  else if (swipeListStale) { swipeListStale = false; renderTaskList(); }
}

document.addEventListener('pointerdown', swipeStart);
document.addEventListener('pointermove', swipeMove);
document.addEventListener('pointerup', (e) => swipeEnd(e));
document.addEventListener('pointercancel', (e) => swipeEnd(e, true));
// Nach dem Wischen kein „Antippen“ auslösen (Aufgabe öffnen, abhaken, Stern)
document.addEventListener('click', (e) => {
  if (Date.now() < swallowClickUntil && e.target.closest?.('#main .task')) { e.preventDefault(); e.stopPropagation(); }
}, true);

// ---------- Schritte ----------

function addStep(form) {
  const input = form.elements.stepTitle;
  const taskId = els.detail.dataset.id;
  if (!store.addStep(taskId, input.value)) { input.focus(); return; }
  stepDraft = { taskId: null, text: '' };
  // Gleich neu zeichnen (sonst erst nach dem Verlassen des Felds) und im Feld bleiben,
  // damit man den nächsten Schritt direkt eintippen kann
  renderDetail(true);
  const next = els.detail.querySelector('.step-new');
  next?.focus();
  next?.scrollIntoView({ block: 'nearest' });
}

const stepOf = (taskId, stepId) => store.task(taskId)?.steps?.find((s) => s.id === stepId) || null;

function commitStep(el) {
  const taskId = els.detail.dataset.id;
  const stepId = el.closest('[data-step]')?.dataset.step;
  const s = stepOf(taskId, stepId);
  if (!s) return;
  const title = el.value.replace(/\s+/g, ' ').trim();
  if (!title) { el.value = s.title; return; } // leer lassen geht nicht: alter Titel bleibt
  store.updateStep(taskId, stepId, { title });
}

function toggleStep(taskId, stepId) {
  const s = stepOf(taskId, stepId);
  if (s) store.updateStep(taskId, stepId, { done: !s.done });
}

/** Schritt löschen mit Sicherheitsabfrage (auf Wunsch statt „Rückgängig“, wie bei Aufgaben). */
async function deleteStep(taskId, stepId) {
  const s = stepOf(taskId, stepId);
  if (!s) return;
  const ok = await confirmDialog({
    title: `Schritt „${trunc(s.title, 60)}“ wird endgültig gelöscht.`,
    ok: 'Schritt löschen',
    danger: true,
  });
  if (ok) store.removeStep(taskId, stepId);
}

// ---------- Schritte verschieben ----------
// Am Griff (drei Striche) mit Finger oder Maus ziehen. Die anderen Schritte rücken dabei zur Seite;
// gespeichert wird erst beim Loslassen. Mit dem Finger beginnt das Ziehen erst nach kurzem Halten: Der Griff
// liegt dort, wo beim Scrollen der Daumen wischt, und sonst verrutschen Schritte aus Versehen. Am PC geht auch: Griff mit Tab ansteuern, dann Pfeil hoch/runter.

const STEP_HOLD_MS = 300; // so lange den Griff halten, bis der Schritt sich ziehen lässt
const STEP_HOLD_MOVE_PX = 8; // bewegt sich der Finger vorher weiter, ist es Scrollen
const STEP_SWAP_SHARE = 0.7; // so weit muss der Nachbar überdeckt sein, bis die Plätze tauschen
let stepDrag = null;
let stepHold = null; // Finger liegt auf dem Griff, Ziehen hat noch nicht begonnen

/** Während des Ziehens darf der Browser nicht scrollen. */
function blockScroll(e) { if (stepDrag && e.cancelable) e.preventDefault(); }

function holdStep(e, grip) {
  cancelStepHold();
  if (stepDrag) return;
  const hold = { pointerId: e.pointerId, x: e.clientX, y: e.clientY };
  hold.timer = setTimeout(() => {
    if (stepHold !== hold) return;
    stepHold = null;
    startStepDrag({ button: 0, pointerId: hold.pointerId, clientY: hold.y, preventDefault() {} }, grip);
  }, STEP_HOLD_MS);
  stepHold = hold;
}

function cancelStepHold() {
  if (stepHold) clearTimeout(stepHold.timer);
  stepHold = null;
}

function startStepDrag(e, grip) {
  if (e.button > 0 || stepDrag) return; // nur linke Maustaste bzw. ein Finger
  const stepId = grip.closest('[data-step]')?.dataset.step;
  const taskId = els.detail.dataset.id;
  e.preventDefault();
  // Ein offenes Textfeld erst verlassen (speichert es). Das kann die Details neu zeichnen, deshalb danach neu suchen.
  const typing = document.activeElement;
  if (els.detail.contains(typing) && typing.matches('textarea, input[type="text"]')) typing.blur();
  const ul = els.detail.querySelector('.steps');
  const rows = ul ? [...ul.children] : [];
  const from = rows.findIndex((r) => r.dataset.step === stepId);
  if (from < 0) return;
  const handle = rows[from].querySelector('.step-grip');
  try { handle.setPointerCapture(e.pointerId); } catch { /* ältere Browser: Ereignisse kommen trotzdem am Dokument an */ }
  const scroller = els.detail.querySelector('.detail-scroll');
  stepDrag = {
    taskId, stepId, rows, from, to: from, pointerId: e.pointerId, scroller,
    startY: e.clientY, y: e.clientY, startScroll: scroller.scrollTop,
    tops: rows.map((r) => r.offsetTop), heights: rows.map((r) => r.offsetHeight),
  };
  ul.classList.add('sorting');
  rows[from].classList.add('dragging');
  document.body.classList.add('step-dragging');
  stepDrag.raf = requestAnimationFrame(stepDragTick);
}

/** Gezogenen Schritt dem Finger folgen lassen und die anderen zur Seite rücken. */
function layoutStepDrag() {
  const d = stepDrag;
  const last = d.rows.length - 1;
  const dy = d.y - d.startY + (d.scroller.scrollTop - d.startScroll);
  const min = d.tops[0] - d.tops[d.from];
  const max = d.tops[last] + d.heights[last] - d.tops[d.from] - d.heights[d.from];
  const off = Math.min(Math.max(dy, min), max);
  // Platz tauschen, sobald die Unterkante (beim Ziehen nach unten) bzw. die Oberkante (nach oben) den
  // Nachbarn zu gut zwei Dritteln überdeckt. (Mit der Mitte des gezogenen Schritts ging es bei gleich hohen Schritten
  // nie ganz nach oben oder unten – bei zwei Schritten also gar nicht.)
  const top = d.tops[d.from] + off;
  const bottom = top + d.heights[d.from];
  let to = d.from;
  for (let j = d.from + 1; j <= last; j++) if (bottom > d.tops[j] + d.heights[j] * STEP_SWAP_SHARE) to = j;
  for (let j = d.from - 1; j >= 0; j--) if (top < d.tops[j] + d.heights[j] * (1 - STEP_SWAP_SHARE)) to = j;
  d.to = to;
  const h = d.heights[d.from];
  d.rows.forEach((r, j) => {
    const shift = j === d.from ? off : j > d.from && j <= to ? -h : j < d.from && j >= to ? h : 0;
    r.style.transform = shift ? `translateY(${shift}px)` : '';
  });
}

/** Am oberen oder unteren Rand mitscrollen, solange gezogen wird. */
function stepDragTick() {
  const d = stepDrag;
  if (!d) return;
  const box = d.scroller.getBoundingClientRect();
  const edge = 56;
  let v = 0;
  if (d.y < box.top + edge) v = -Math.min(14, Math.ceil((box.top + edge - d.y) / 4));
  else if (d.y > box.bottom - edge) v = Math.min(14, Math.ceil((d.y - box.bottom + edge) / 4));
  if (v) {
    const before = d.scroller.scrollTop;
    d.scroller.scrollTop += v;
    if (d.scroller.scrollTop !== before) layoutStepDrag();
  }
  d.raf = requestAnimationFrame(stepDragTick);
}

function endStepDrag(e, cancel = false) {
  const d = stepDrag;
  if (!d || (e && e.pointerId !== d.pointerId)) return;
  cancelAnimationFrame(d.raf);
  stepDrag = null;
  document.body.classList.remove('step-dragging');
  d.rows.forEach((r) => { r.style.transform = ''; r.classList.remove('dragging'); });
  d.rows[0]?.parentElement?.classList.remove('sorting');
  const moved = !cancel && d.to !== d.from && store.moveStep(d.taskId, d.stepId, d.to);
  if (!moved && detailStale) renderDetail();
  if (moved) toast('Schritt verschoben', 'Rückgängig', () => store.moveStep(d.taskId, d.stepId, d.from));
}

document.addEventListener('pointerdown', (e) => {
  const grip = e.target.closest?.('.step-grip');
  if (!grip || !els.detail.contains(grip)) return;
  if (e.pointerType === 'mouse') startStepDrag(e, grip);
  else holdStep(e, grip);
});
// Langes Drücken auf den Griff soll kein Menü öffnen (Android)
document.addEventListener('contextmenu', (e) => { if (e.target.closest?.('.step-grip')) e.preventDefault(); });
document.addEventListener('pointermove', (e) => {
  if (stepHold && e.pointerId === stepHold.pointerId
    && Math.hypot(e.clientX - stepHold.x, e.clientY - stepHold.y) > STEP_HOLD_MOVE_PX) cancelStepHold();
  if (!stepDrag || e.pointerId !== stepDrag.pointerId) return;
  stepDrag.y = e.clientY;
  layoutStepDrag();
});
document.addEventListener('pointerup', (e) => { cancelStepHold(); endStepDrag(e); });
document.addEventListener('pointercancel', (e) => { cancelStepHold(); endStepDrag(e, true); });

/** Pfeil hoch/runter auf dem Griff: Schritt um eins verschieben, Griff behält den Fokus. */
function moveStepByKey(grip, delta) {
  const taskId = els.detail.dataset.id;
  const stepId = grip.closest('[data-step]')?.dataset.step;
  const index = store.task(taskId)?.steps?.findIndex((s) => s.id === stepId) ?? -1;
  if (index < 0 || !store.moveStep(taskId, stepId, index + delta)) return;
  els.detail.querySelector(`[data-step="${CSS.escape(stepId)}"] .step-grip`)?.focus();
}

// ---------- Suche ----------

/**
 * Öffnet die Suche und setzt den Cursor ins Suchfeld. Läuft direkt im Antippen ab (ohne Umweg
 * über die Adresszeile), sonst öffnet das iPhone die Tastatur nicht.
 */
function openSearch() {
  if (route.view !== SEARCH || route.task) {
    history.pushState(null, '', viewHref(SEARCH));
    onRoute();
  }
  const input = els.main.querySelector('.search-input');
  if (!input) return;
  input.focus();
  input.select();
}

function onSearchInput(el) {
  searchQuery = el.value;
  saveSearch();
  renderTaskList();
}

// ---------- Zahl auf dem App-Symbol ----------

/** Beim ersten Start in der iPhone-App: erklären und um Erlaubnis bitten (nur einmal von selbst). */
function maybeAskBadge() {
  if (ui.badgeAsked || badgeState() !== 'ask' || els.dialog.open) return;
  ui.badgeAsked = true;
  saveUi();
  const c = store.counts(today);
  const n = badgeCount(c);
  showDialog(`
    <div class="dlg badge-dlg">
      <div class="badge-demo" aria-hidden="true"><img src="icons/icon-192.png" alt=""><span>${n || 3}</span></div>
      <h2>Zahl auf dem App-Symbol</h2>
      <p>Die App kann auf ihrem Symbol anzeigen, wie viele Aufgaben <b>heute fällig</b> oder <b>überfällig</b> sind${n ? ` – im Moment ${n}` : ''}.</p>
      <p>Dafür verlangt Apple die Erlaubnis für Mitteilungen. Die App schickt Ihnen <b>keine</b> Mitteilungen; die Erlaubnis dient nur der Zahl am Symbol.</p>
      <p class="small">Sie können das später in den Einstellungen der App ändern.</p>
      <div class="dlg-actions">
        <button type="button" class="btn" data-dlg-close="">Später</button>
        <button type="button" class="btn primary" data-action="allow-badge">Erlauben</button>
      </div>
    </div>`);
}

async function allowBadge() {
  const asking = requestBadgePermission(); // muss sofort beim Antippen starten
  if (els.dialog.querySelector('.badge-dlg')) els.dialog.close('');
  const result = await asking;
  renderSidebar(); // setzt die Zahl, falls jetzt erlaubt
  rerenderSettings();
  if (result === 'granted') toast('Die Zahl auf dem App-Symbol ist eingeschaltet.');
  else if (result === 'denied') toast('Ohne Erlaubnis zeigt das Symbol keine Zahl. Ändern: Einstellungen der App.', null, null, 9000);
}

function badgeSettingsHtml() {
  const state = badgeState();
  const n = badgeCount(store.counts(today));
  const apple = isAppleDevice(navigator);
  const texts = {
    on: `<p class="set-ok">Eingeschaltet – im Moment ${n === 1 ? '1 Aufgabe' : `${n} Aufgaben`}.</p>
      <p class="small">Die Zahl wird aktualisiert, wenn die App geöffnet ist. Wird über Nacht eine Aufgabe überfällig, zeigt das Symbol das erst nach dem nächsten Öffnen.</p>`,
    ask: `<p class="small">Dafür verlangt Apple die Erlaubnis für Mitteilungen. Die App schickt keine Mitteilungen.</p>
      <div class="btn-row"><button type="button" class="btn primary" data-action="allow-badge">Erlauben</button></div>`,
    denied: '<p class="small">Die Erlaubnis für Mitteilungen ist abgelehnt. Einschalten können Sie sie in den iPhone-Einstellungen unter <b>Mitteilungen → To Do</b>.</p>',
    'not-installed': apple
      ? '<p class="small">Geht nur in der App vom Home-Bildschirm (Safari → Teilen → „Zum Home-Bildschirm“), nicht im normalen Safari-Fenster.</p>'
      : '<p class="small">Geht nur, wenn die App installiert ist (Chrome oder Edge: Symbol „App installieren“ rechts in der Adressleiste).</p>',
    unsupported: '<p class="small">Dieser Browser kann keine Zahl auf dem App-Symbol anzeigen. Die Zähler „Überfällig“ und „Heute fällig“ in der App gibt es trotzdem.</p>',
  };
  return `
    <section class="set-sec badge-sec">
      <h3>${icon('appBadge')}Zahl auf dem App-Symbol</h3>
      <p class="small">Heute fällige und überfällige Aufgaben.</p>
      ${texts[state]}
    </section>`;
}

// ---------- Anhänge auf diesem Gerät (Einstellungen) ----------

function fileCacheUsageText() {
  if (!fileCache.loaded) return 'Wird ermittelt …';
  if (fileCache.broken) return `Dieser Browser erlaubt hier keinen Speicher für Anhänge (zum Beispiel im privaten Modus). Sie werden dann bei jedem Öffnen aus ${cloud.label} geladen.`;
  const { count, bytes } = fileCache.usage();
  return count
    ? `Belegt: ${count === 1 ? '1 Anhang' : `${count} Anhänge`}, ${formatSize(bytes)} (höchstens ${formatSize(fileCache.limit)}).`
    : `Noch keine Anhänge gespeichert (Platz für bis zu ${formatSize(fileCache.limit)}).`;
}

function fileCacheSettingsHtml() {
  const on = prefetchOn();
  const empty = !fileCache.usage().count;
  return `
    <section class="set-sec">
      <h3>${icon('paperclip')}Anhänge auf diesem Gerät</h3>
      <p class="small">Geöffnete Anhänge bleiben auf diesem Gerät gespeichert und öffnen sich danach sofort – auch ohne Internet. Wird es zu voll, fliegen die am längsten nicht geöffneten zuerst heraus. In ${esc(cloud.label)} bleibt alles erhalten.</p>
      <div class="seg seg-2" role="radiogroup" aria-label="Anhänge vorab laden">
        <button type="button" class="seg-btn${on ? ' on' : ''}" role="radio" aria-checked="${on}" data-action="att-prefetch" data-on="1">Vorab laden</button>
        <button type="button" class="seg-btn${on ? '' : ' on'}" role="radio" aria-checked="${!on}" data-action="att-prefetch" data-on="0">Erst beim Antippen</button>
      </div>
      <p class="small">„Vorab laden“: Beim Öffnen einer Aufgabe werden ihre Anhänge (bis ${formatSize(PREFETCH_MAX_BYTES).replace(' ', '\u00a0')} je Datei) schon im Hintergrund geholt, höchstens ${formatSize(fileCache.limit / 2).replace(' ', '\u00a0')} pro Aufgabe, auch über Mobilfunk.</p>
      <p class="small att-usage">${esc(fileCacheUsageText())}</p>
      <div class="btn-row"><button type="button" class="btn att-clear" data-action="clear-att-cache"${empty ? ' disabled' : ''}>Speicher leeren</button></div>
    </section>`;
}

/** Belegten Platz in den offenen Einstellungen nachziehen. */
function refreshFileCacheUsage() {
  if (!isSettingsOpen()) return;
  const el = els.dialog.querySelector('.att-usage');
  if (el) el.textContent = fileCacheUsageText();
  const btn = els.dialog.querySelector('.att-clear');
  if (btn) btn.disabled = !fileCache.usage().count;
}

async function clearFileCache() {
  try {
    await fileCache.clear();
    toast(`Die gespeicherten Anhänge wurden von diesem Gerät gelöscht. In ${cloud.label} bleiben sie erhalten.`);
  } catch (e) {
    toast(`Der Speicher ließ sich nicht leeren (${e?.message || e}).`, null, null, 8000);
  }
}

// ---------- Anhänge ----------

// Ein einziges, dauerhaftes Dateifeld: Die Detailansicht wird oft neu gezeichnet (z. B. nach
// einem Abgleich), ein Feld darin ginge verloren, während die Dateiauswahl noch offen ist.
const filePicker = document.createElement('input');
filePicker.type = 'file';
filePicker.multiple = true;
filePicker.className = 'file-picker';
filePicker.tabIndex = -1;
filePicker.setAttribute('aria-hidden', 'true');
let pickerTaskId = null;

function pickFiles(taskId) {
  if (!cloud.isConnected()) { needCloud(); return; }
  if (navigator.onLine === false) {
    toast('Keine Internetverbindung – Anhänge lassen sich nur online hinzufügen.', null, null, 8000);
    return;
  }
  pickerTaskId = taskId;
  filePicker.click();
}

async function needCloud() {
  const ok = await confirmDialog({
    title: `${cloud.label}-Verbindung nötig`,
    text: `Anhänge werden in Ihrer ${cloud.label} gespeichert (Ordner ${cloud.attFolderLabel}). Verbinden Sie die App dazu zuerst mit ${cloud.label}.`,
    ok: 'Zu den Einstellungen',
  });
  if (ok) openSettings();
}

async function addFiles(taskId, files) {
  const queue = [];
  for (const file of files) {
    if (file.size > MAX_BYTES) {
      toast(`„${trunc(file.name, 40)}“ ist zu groß (höchstens ${formatSize(MAX_BYTES)}).`, null, null, 8000);
      continue;
    }
    const u = { id: newId('u'), taskId, name: file.name || 'Datei', type: file.type || '', size: file.size, progress: 0, state: 'waiting', file };
    uploads.set(u.id, u);
    queue.push(u);
  }
  if (!queue.length) return;
  renderDetail();
  for (const u of queue) { // nacheinander, damit langsame Verbindungen nicht überlastet werden
    u.state = 'uploading';
    updateUploadRow(u);
    try {
      const { meta } = await cloud.uploadAttachment(u.file, safeFileName(u.name), (p) => { u.progress = p; updateUploadRow(u); });
      const att = {
        id: newId('a'),
        fileId: meta.fileid,
        name: meta.name || u.name,
        size: meta.size ?? u.size,
        type: u.type || meta.contenttype || '',
        addedAt: Date.now(),
      };
      uploads.delete(u.id);
      // Die Datei ist ja schon hier: gleich auf dem Gerät behalten (sofort und offline zu öffnen);
      // große wie beim Vorabladen erst, wenn sie einmal geöffnet werden
      if (OFFLINE_FILES && u.size <= PREFETCH_MAX_BYTES) fileCache.put(att.fileId, u.file, { type: att.type || guessType(att.name), rev: meta.rev }).catch(() => {});
      if (!store.addAttachment(taskId, att)) {
        // Die Aufgabe wurde während des Hochladens gelöscht: Datei wieder entfernen
        store.queueFileDeletes([att.fileId]);
        sync.sync('cleanup');
      }
    } catch (e) {
      uploads.delete(u.id);
      toast(`„${trunc(u.name, 30)}“ wurde nicht hochgeladen. ${cloudErrorText(e, cloud.label)}`, null, null, 10000);
    }
    renderDetail();
  }
}

function findAttachment(taskId, attId) {
  return store.task(taskId)?.attachments?.find((a) => a.id === attId) || null;
}

/** Öffnen, wenn noch kein Link bereitliegt: kurz warten, dann „Öffnen“ antippen lassen. */
async function openAttachment(taskId, attId) {
  const att = findAttachment(taskId, attId);
  if (!att) return;
  if (!cloud.isConnected()) { needCloud(); return; }
  const closed = showDialog(`
    <div class="dlg att-dlg">
      <h2>${esc(att.name)}</h2>
      <p class="att-dlg-msg">Anhang wird vorbereitet …</p>
      <div class="dlg-actions"><button type="button" class="btn" data-dlg-close="">Abbrechen</button></div>
    </div>`);
  const box = els.dialog.querySelector('.att-dlg');
  try {
    const url = await getLink(att.fileId);
    if (!box.isConnected) return;
    box.querySelector('.att-dlg-msg').textContent = `${formatSize(att.size)} · bereit zum Öffnen.`;
    box.querySelector('.dlg-actions').innerHTML = `
      <button type="button" class="btn" data-dlg-close="">Abbrechen</button>
      <a class="btn primary btn-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer" data-dlg-close="opened">Öffnen</a>`;
    box.querySelector('a.btn').focus();
  } catch (e) {
    if (!box.isConnected) return;
    const missing = e.code === 'path/not_found';
    box.querySelector('.att-dlg-msg').textContent = missing
      ? `Diese Datei gibt es in ${cloud.label} nicht mehr.`
      : `Der Anhang lässt sich gerade nicht öffnen. ${cloudErrorText(e, cloud.label)}`;
    box.querySelector('.dlg-actions').innerHTML = missing
      ? `<button type="button" class="btn" data-dlg-close="">Schließen</button>
         <button type="button" class="btn danger" data-dlg-close="remove">Anhang entfernen</button>`
      : `<a class="btn btn-link" href="${esc(cloud.webUrl())}" target="_blank" rel="noopener noreferrer" data-dlg-close="">In ${esc(cloud.label)} öffnen</a>
         <button type="button" class="btn primary" data-dlg-close="">OK</button>`;
  }
  if ((await closed) === 'remove') store.removeAttachment(taskId, attId);
}

// ---------- Anhänge anzeigen (iPhone/iPad) ----------
// Die Datei wird über die Dropbox-Schnittstelle in die App geladen und hier angezeigt: Fotos,
// PDFs, Videos und Töne direkt, alles andere über „Teilen / Sichern“ (z. B. in „Dateien“).
// Einmal geladen bleibt sie auf dem Gerät (filecache.js) und öffnet sich danach sofort, auch offline.

let viewerFile = null;

async function openViewer(taskId, attId) {
  const att = findAttachment(taskId, attId);
  if (!att) return;
  await fileCache.ready();
  const local = fileCache.has(att.fileId);
  if (!local) {
    if (!cloud.isConnected()) { needCloud(); return; }
    if (navigator.onLine === false) {
      toast('Keine Internetverbindung – dieser Anhang ist noch nicht auf diesem Gerät gespeichert.', null, null, 8000);
      return;
    }
  }
  const type = att.type || guessType(att.name);
  const kind = fileKind(att.name, type);
  viewerFile = null;
  const closed = showDialog(`
    <div class="dlg viewer">
      <header class="viewer-head">
        <h2>${esc(att.name)}</h2>
        <button type="button" class="icon-btn" data-dlg-close="" aria-label="Schließen" title="Schließen">${icon('close')}</button>
      </header>
      <div class="viewer-body"><p class="viewer-msg">${local ? 'Wird geöffnet …' : 'Wird geladen …'}</p></div>
      <div class="viewer-actions"></div>
    </div>`);
  const box = els.dialog.querySelector('.viewer');
  const msg = box.querySelector('.viewer-msg');
  let url = null;
  let downloadUrl = null;
  const release = () => {
    if (url) URL.revokeObjectURL(url);
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    url = null;
    downloadUrl = null;
  };
  closed.then(() => {
    viewerFile = null;
    release();
  });

  const show = (blob) => {
    if (!box.isConnected) return;
    release();
    // Nur sichere Darstellungen: Eine „PDF“ wird immer als PDF gezeigt, nie als Webseite – auch wenn der
    // gespeicherte Dateityp etwas anderes behauptet (sonst liefe eine eingeschleuste Seite mit den Rechten der App).
    url = URL.createObjectURL(kind === 'pdf' ? new Blob([blob], { type: 'application/pdf' }) : blob);
    const body = box.querySelector('.viewer-body');
    if (kind === 'image') body.innerHTML = `<img class="viewer-img" src="${url}" alt="${esc(att.name)}">`;
    else if (kind === 'pdf') body.innerHTML = `<iframe class="viewer-frame" src="${url}" title="${esc(att.name)}"></iframe>`;
    else if (type.startsWith('video/')) body.innerHTML = `<video class="viewer-media" src="${url}" controls playsinline></video>`;
    else if (type.startsWith('audio/')) body.innerHTML = `<audio src="${url}" controls></audio>`;
    else {
      body.innerHTML = `<p class="viewer-msg">Diese Datei (${esc(badgeText(att.name, att.type))}, ${esc(formatSize(att.size))}) kann die App nicht selbst anzeigen. `
        + 'Über „Teilen / Sichern“ öffnen Sie sie in einer anderen App oder sichern sie in „Dateien“.</p>';
    }
    const file = new File([blob], att.name, { type: blob.type || 'application/octet-stream' });
    const canShare = typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] });
    // Herunterladen als reine Datei: wird gespeichert, nie in der App geöffnet
    if (!canShare) downloadUrl = URL.createObjectURL(new Blob([blob], { type: 'application/octet-stream' }));
    box.querySelector('.viewer-actions').innerHTML = canShare
      ? `<button type="button" class="btn primary" data-action="viewer-share">${icon('share')}<span>Teilen / Sichern</span></button>`
      : `<a class="btn primary btn-link" href="${downloadUrl}" download="${esc(att.name)}">Herunterladen</a>`;
    viewerFile = file;
  };

  const fail = (e) => {
    if (!box.isConnected) return;
    const missing = e.code === 'path/not_found';
    const text = missing
      ? `Diese Datei gibt es in ${cloud.label} nicht mehr.`
      : `Der Anhang lässt sich gerade nicht laden. ${cloudErrorText(e, cloud.label)}`;
    const body = box.querySelector('.viewer-body');
    body.innerHTML = `<p class="viewer-msg">${esc(text)}</p>`;
    box.querySelector('.viewer-actions').innerHTML = missing
      ? '<button type="button" class="btn danger" data-dlg-close="remove">Anhang entfernen</button>'
      : '';
  };

  const cached = local ? await files.cached(att) : null;
  if (cached) {
    show(cached.blob);
    // Im Hintergrund prüfen, ob die Datei in Dropbox inzwischen geändert oder gelöscht wurde
    if (cloud.isConnected() && !looksOffline()) {
      files.check(att).then(async (state) => {
        if (!box.isConnected) return;
        if (state === 'missing') {
          // Die Kopie auf dem Gerät ist jetzt die einzige: weiter zeigen, „Teilen / Sichern“ bleibt
          box.querySelector('.viewer-actions').insertAdjacentHTML('afterbegin',
            `<p class="viewer-note">Diese Datei gibt es in ${esc(cloud.label)} nicht mehr – angezeigt wird die Kopie auf diesem Gerät.</p>`);
          box.querySelector('.viewer-actions').insertAdjacentHTML('beforeend',
            '<button type="button" class="btn danger" data-dlg-close="remove">Anhang entfernen</button>');
        } else if (state === 'changed') {
          try { show((await files.load(att)).blob); } catch { /* die bisherige Fassung bleibt sichtbar */ }
        }
      });
    }
  } else if (!cloud.isConnected() || navigator.onLine === false) {
    if (!cloud.isConnected()) fail(new Error(`Nicht mit ${cloud.label} verbunden.`));
    else fail({ name: 'NetworkError' });
  } else {
    try {
      const { blob } = await files.load(att, (p) => {
        if (msg.isConnected) msg.textContent = `Wird geladen … ${Math.round(p * 100)} %`;
      });
      show(blob);
    } catch (e) {
      fail(e);
    }
  }
  if ((await closed) === 'remove') store.removeAttachment(taskId, attId);
}

/** Teilen-Menü des iPhones (Sichern in „Dateien“, „Bild sichern“, in anderer App öffnen). Läuft direkt im Antippen. */
function shareViewerFile() {
  if (!viewerFile) return;
  navigator.share({ files: [viewerFile], title: viewerFile.name }).catch(() => { /* abgebrochen */ });
}

// ---------- Übernahme aus Microsoft To Do ----------
// Assistent in einem Dialog: 1. Zugangsschlüssel einfügen, 2. Listen laden und auswählen,
// 3. übernehmen (danach Anhänge nach Dropbox), 4. Bericht.

const GRAPH_EXPLORER = 'https://developer.microsoft.com/graph/graph-explorer';

async function msImport() {
  const closed = showDialog('<div class="dlg import-dlg"></div>');
  const box = els.dialog.querySelector('.import-dlg');
  let open = true;
  closed.then(() => { open = false; });
  const show = (html) => { if (open) box.innerHTML = html; };
  const cancelBtn = (label = 'Abbrechen') => `<button type="button" class="btn" data-dlg-close="">${label}</button>`;

  // Schritt 1: Zugangsschlüssel
  const askToken = (error = '') => new Promise((resolve) => {
    show(`
      <form class="imp-form">
        <h2>Übernahme aus Microsoft To Do</h2>
        <ol class="imp-steps">
          <li>Öffnen Sie <a href="${GRAPH_EXPLORER}" target="_blank" rel="noopener noreferrer"><b>Graph Explorer</b></a>, eine Seite von Microsoft. Am besten am PC.</li>
          <li>Oben rechts auf <b>Anmelden</b> (Sign in) und mit dem Microsoft-Konto anmelden, mit dem Sie To Do benutzen.</li>
          <li>Auf <b>Berechtigungen ändern</b> (Modify permissions), dort <b>Tasks.Read</b> suchen und <b>Zustimmen</b> (Consent).</li>
          <li>Den Reiter <b>Zugriffstoken</b> (Access token) öffnen und den langen Text kopieren.</li>
          <li>Hier einfügen:</li>
        </ol>
        <textarea name="token" rows="4" placeholder="Zugriffstoken hier einfügen" autocomplete="off" spellcheck="false" aria-label="Zugriffstoken"></textarea>
        <p class="imp-error"${error ? '' : ' hidden'}>${esc(error)}</p>
        <p class="small">Der Schlüssel gilt etwa eine Stunde, geht nur an Microsoft und wird nicht gespeichert. Behandeln Sie ihn wie ein Passwort.</p>
        <div class="dlg-actions">${cancelBtn()}<button type="submit" class="btn primary">Weiter</button></div>
      </form>`);
    const form = box.querySelector('form');
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const token = form.elements.token.value.trim();
      if (token.replace(/^Bearer\s+/i, '').length < 40) {
        const err = form.querySelector('.imp-error');
        err.textContent = 'Das sieht nicht nach einem vollständigen Zugriffstoken aus. Bitte den ganzen Text aus dem Reiter „Zugriffstoken“ kopieren.';
        err.hidden = false;
        return;
      }
      resolve(token);
    });
    closed.then(() => resolve(null));
  });

  const progress = (title, text) => show(`<h2>${esc(title)}</h2><p class="imp-progress">${esc(text)}</p><div class="dlg-actions">${cancelBtn()}</div>`);

  // Schritt 2: Listen und Aufgaben laden
  let client;
  let data;
  let error = '';
  for (;;) {
    const token = await askToken(error);
    if (!token || !open) return;
    client = new GraphClient(token);
    try {
      progress('Übernahme aus Microsoft To Do', 'Verbinde mit Microsoft …');
      const lists = importableLists(await loadLists(client));
      data = [];
      for (const [i, list] of lists.entries()) {
        if (!open) return;
        progress('Übernahme aus Microsoft To Do', `Lese Liste ${i + 1} von ${lists.length}: „${list.displayName}“ …`);
        data.push({ list, tasks: await loadTasks(client, list.id) });
      }
      break;
    } catch (e) {
      error = e.message || String(e);
    }
  }
  if (!open) return;

  // Schritt 3: Auswahl
  const choice = await new Promise((resolve) => {
    const rows = data.map(({ list, tasks }) => {
      const openCount = tasks.filter((t) => t.status !== 'completed').length;
      const doneCount = tasks.length - openCount;
      const name = isDefaultList(list) ? `${list.displayName} → „Aufgaben“` : list.displayName;
      return `<label class="imp-list"><input type="checkbox" name="list" value="${esc(list.id)}" checked>
        <span class="imp-name">${esc(name)}</span><span class="imp-count">${openCount} offen${doneCount ? `, ${doneCount} erledigt` : ''}</span></label>`;
    }).join('');
    show(`
      <form class="imp-form">
        <h2>Was soll übernommen werden?</h2>
        <div class="imp-lists">${rows || '<p class="small">In Microsoft To Do wurden keine Listen gefunden.</p>'}</div>
        <label class="imp-list imp-done"><input type="checkbox" name="done"><span class="imp-name">Erledigte Aufgaben auch übernehmen</span></label>
        <p class="small">Gibt es hier schon eine Liste mit demselben Namen, kommen die Aufgaben dort hinein.
          Schon übernommene Aufgaben werden nicht doppelt angelegt, fehlende Anhänge werden nachgeholt.</p>
        <div class="dlg-actions">${cancelBtn()}<button type="submit" class="btn primary"${rows ? '' : ' disabled'}>Übernehmen</button></div>
      </form>`);
    const form = box.querySelector('form');
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      resolve({
        selected: new Set([...form.querySelectorAll('input[name="list"]:checked')].map((c) => c.value)),
        includeDone: form.elements.done.checked,
      });
    });
    closed.then(() => resolve(null));
  });
  if (!choice || !open) return;

  // Schritt 4: übernehmen
  const plan = planImport(store.lists(), data, { ...choice, inboxId: INBOX_ID });
  const result = store.importRecords(plan.lists, plan.tasks);
  // Anhänge: für neue und schon früher übernommene Aufgaben (so lassen sich fehlende nachholen)
  const jobs = plan.attachmentJobs.filter((j) => store.task(j.taskId));
  let attOk = 0;
  let attFailed = 0;
  let attLastError = '';
  let attStop = null; // Microsoft verweigert die Anhänge oder der Schlüssel ist abgelaufen
  const attSkipped = cloud.isConnected() ? 0 : jobs.length;
  if (cloud.isConnected()) {
    for (const [i, job] of jobs.entries()) {
      if (!open) break;
      progress('Übernahme aus Microsoft To Do', `Übertrage Anhänge nach Dropbox: Aufgabe ${i + 1} von ${jobs.length} …`);
      const have = (gid) => !!store.task(job.taskId)?.attachments?.some((a) => a.id === attachmentId(gid));
      try {
        for (const a of await loadAttachments(client, job.graphListId, job.graphTaskId, have)) {
          const { meta } = await cloud.uploadAttachment(a.blob, safeFileName(a.name));
          const ok = store.addAttachment(job.taskId, {
            id: attachmentId(a.graphId), fileId: meta.fileid, name: meta.name || a.name, size: meta.size ?? a.blob.size, type: a.type, addedAt: Date.now(),
          });
          if (ok) attOk++;
        }
      } catch (e) {
        console.warn('Anhang aus To Do nicht übertragen', e);
        if (['attachments_denied', 'auth', 'forbidden'].includes(e.code)) { attStop = e; break; }
        attFailed++;
        attLastError = e.code?.startsWith?.('http_') || e.name === 'NetworkError' ? e.message : cloudErrorText(e);
      }
    }
  }

  client.token = ''; // Zugangsschlüssel von Microsoft nicht länger als nötig im Speicher halten

  // Schritt 5: Bericht
  const s = plan.stats;
  const notes = [];
  let warning = '';
  if (attStop && attOk === 0) {
    warning = `${attStop.message} Das ist laut Berichten im Microsoft-Forum derzeit ein Fehler bei Microsoft, der private Konten trifft. `
      + 'Ein Versuch: Im Graph Explorer unter „Berechtigungen ändern“ zusätzlich „Tasks.ReadWrite“ zustimmen, ein neues Zugriffstoken kopieren '
      + 'und die Übernahme noch einmal starten – dann werden nur die fehlenden Anhänge geholt. Diese App liest nur und ändert nichts in Microsoft To Do.';
  } else if (attStop) {
    warning = 'Der Zugangsschlüssel ist zwischendurch abgelaufen. Bitte ein neues Zugriffstoken kopieren und die Übernahme noch einmal starten – '
      + 'die fehlenden Anhänge werden dann nachgeholt.';
  }
  if (cloud.isConnected()) {
    notes.push(s.attachments
      ? `${s.attachments === 1 ? '1 Aufgabe hat' : `${s.attachments} Aufgaben haben`} laut Microsoft To Do Anhänge`
        + `${attOk ? `; ${attOk === 1 ? '1 Anhang wurde' : `${attOk} Anhänge wurden`} nach Dropbox übertragen` : attStop ? '' : '; alle sind schon da'}.`
      : 'Laut Microsoft To Do hat keine der Aufgaben einen Anhang.');
  }
  if (result.existing) notes.push(`${result.existing} Aufgaben gab es hier schon (frühere Übernahme); sie wurden nicht noch einmal angelegt.`);
  if (s.skippedDone) notes.push(`${s.skippedDone} erledigte Aufgaben wurden nicht übernommen (Haken war aus).`);
  if (s.reminders) notes.push(`${s.reminders} Aufgaben hatten eine Erinnerung. Erinnerungen gibt es in dieser App nicht.`);
  if (s.approxRepeats) notes.push(`${s.approxRepeats} Wiederholungen wie „jeden ersten Montag“ wurden zu „monatlich bzw. jährlich am gleichen Tag“. Bitte bei Bedarf anpassen.`);
  if (attSkipped) notes.push(`Anhänge von ${attSkipped} Aufgaben wurden nicht übernommen, weil die App nicht mit Dropbox verbunden ist.`);
  if (attFailed) notes.push(`Bei ${attFailed} Aufgaben ließen sich Anhänge nicht übertragen (${attLastError}). Eine weitere Übernahme holt sie nach.`);
  notes.push('„Mein Tag“ lässt sich aus Microsoft To Do nicht auslesen.');
  const attText = attOk === 1 ? '1 Anhang' : `${attOk} Anhänge`;
  const summary = result.addedTasks
    ? `${result.addedTasks} Aufgaben übernommen`
      + `${result.addedLists ? `, ${result.addedLists} neue Listen` : ''}`
      + ` (davon ${s.repeats} wiederkehrend, ${s.steps} Schritte${attOk ? `, ${attText}` : ''}).`
    : `Keine neuen Aufgaben.${attOk ? ` ${attText} nachgeholt.` : ''}`;
  if (!open) { toast(summary, null, null, 10000); return; }
  show(`
    <h2>Übernahme abgeschlossen</h2>
    <p class="imp-summary">${esc(summary)}</p>
    ${warning ? `<p class="imp-warn">${esc(warning)}</p>` : ''}
    <ul class="imp-notes">${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>
    <div class="dlg-actions"><button type="button" class="btn primary" data-dlg-close="">Fertig</button></div>`);
}

async function deleteAttachment(taskId, attId) {
  const att = findAttachment(taskId, attId);
  if (!att) return;
  const ok = await confirmDialog({
    title: 'Anhang löschen?',
    text: `„${att.name}“ wird aus der Aufgabe entfernt und in ${cloud.label} gelöscht.`,
    ok: 'Löschen',
    danger: true,
  });
  if (ok) store.removeAttachment(taskId, attId);
}

let cleaning = null;
/** Dateien gelöschter Anhänge in der Cloud entfernen (nach jedem erfolgreichen Abgleich). */
function cleanupFiles() {
  if (cleaning) return;
  cleaning = processPendingDeletes(store, cloud)
    .catch((e) => console.warn(`Aufräumen in ${cloud.label} fehlgeschlagen`, e))
    .finally(() => { cleaning = null; });
}

/** Gespeicherte Anhänge entfernen, die keine Aufgabe mehr braucht (nach dem Abgleich). */
function pruneFileCache() {
  if (!OFFLINE_FILES || !fileCache.loaded || !fileCache.usage().count) return;
  fileCache.prune(store.referencedFileIds()).catch(() => { /* beim nächsten Mal */ });
}

let inboxRun = null;
let inboxAt = 0;
const INBOX_PAUSE_MS = 20000;
/**
 * Ordner „Eingang“ abholen (nach einem erfolgreichen Abgleich, höchstens alle 20 Sekunden): Textdateien,
 * die z. B. ein Kurzbefehl vom iPhone dort abgelegt hat, werden zu Aufgaben in „Geplant“.
 */
function checkInbox() {
  if (inboxRun || !cloud.isConnected() || !cloud.inboxFiles || Date.now() - inboxAt < INBOX_PAUSE_MS) return;
  inboxAt = Date.now();
  inboxRun = processInbox(store, cloud, { today, daily: newTaskDaily() })
    .then(({ added }) => {
      if (!added) return;
      toast(added === 1 ? '1 Aufgabe aus dem Eingang ist jetzt in „Geplant“.' : `${added} Aufgaben aus dem Eingang sind jetzt in „Geplant“.`,
        'Anzeigen', () => { location.hash = viewHref('planned'); });
    })
    .catch((e) => console.warn(`Eingang in ${cloud.label} nicht abgerufen`, e))
    .finally(() => { inboxRun = null; });
}

async function newList() {
  const name = await promptDialog({ title: 'Neue Liste', placeholder: 'Name der Liste', ok: 'Erstellen' });
  if (!name) return;
  const id = store.createList(name);
  location.hash = viewHref(id);
}

async function viewMenu() {
  const v = route.view;
  const isList = !SMART[v];
  const showing = !!ui.showDone[v];
  const items = [{ value: 'select', label: 'Aufgaben auswählen', icon: 'select' }];
  if (v !== 'completed') items.push({ value: 'done', label: showing ? 'Erledigte Aufgaben ausblenden' : 'Erledigte Aufgaben anzeigen', icon: 'eye' });
  if (isList) items.push({ value: 'rename', label: 'Liste umbenennen', icon: 'edit' });
  if (isList && v !== INBOX_ID) items.push({ value: 'delete', label: 'Liste löschen', icon: 'trash', danger: true });

  const choice = await sheetDialog(viewName(v), items);
  if (choice === 'select') {
    startSelect();
  } else if (choice === 'done') {
    ui.showDone[v] = !showing;
    saveUi();
    renderTaskList();
  } else if (choice === 'rename') {
    const name = await promptDialog({ title: 'Liste umbenennen', value: viewName(v), ok: 'Speichern' });
    if (name) store.renameList(v, name);
  } else if (choice === 'delete') {
    const n = tasksForView(v).length;
    const what = n ? ` und ${n === 1 ? 'die Aufgabe darin' : `alle ${n} Aufgaben darin`}` : '';
    const ok = await confirmDialog({
      title: 'Liste löschen?',
      text: `„${viewName(v)}“${what} werden auf allen Geräten gelöscht.`,
      ok: 'Löschen',
      danger: true,
    });
    if (ok) {
      store.deleteList(v);
      location.replace(wide.matches ? viewHref('myday') : '#/');
    }
  }
}

// ---------- Mehrfachauswahl ----------
// Über das Menü „…“ → „Aufgaben auswählen“. Antippen markiert statt zu öffnen; unten erscheint
// eine Leiste für alle markierten Aufgaben: Datum, Verschieben, Erledigt, Löschen.

const countText = (n) => (n === 1 ? '1 Aufgabe' : `${n} Aufgaben`);
const pickedIds = () => [...picked].filter((id) => store.task(id));
const visibleIds = () => [...els.main.querySelectorAll('.task[data-id]')].map((r) => r.dataset.id);

function startSelect() {
  selecting = true;
  picked.clear();
  if (route.task) location.replace(viewHref(route.view)); // Details schließen
  renderTaskList();
}

function exitSelect() {
  selecting = false;
  picked.clear();
  renderTaskList();
}

function togglePick(id) {
  if (picked.has(id)) picked.delete(id); else picked.add(id);
  els.main.querySelector(`.task[data-id="${CSS.escape(id)}"]`)?.classList.toggle('picked', picked.has(id));
  renderSelectBar();
}

function renderSelectBar() {
  els.main.classList.toggle('selecting', selecting);
  const bar = els.main.querySelector('.select-bar');
  if (!bar) return;
  bar.hidden = !selecting;
  if (!selecting) return;
  for (const id of [...picked]) if (!store.task(id)) picked.delete(id); // inzwischen gelöscht
  const n = picked.size;
  bar.querySelector('.select-count').textContent = n ? `${countText(n)} ausgewählt` : 'Aufgaben antippen, um sie auszuwählen';
  const visible = visibleIds();
  const all = visible.length > 0 && visible.every((id) => picked.has(id));
  bar.querySelector('[data-action="sel-all"] span').textContent = all ? 'Keine' : 'Alle';
  bar.querySelector('[data-action="sel-all"]').disabled = !visible.length;
  for (const b of bar.querySelectorAll('.sel-btn:not([data-action="sel-all"])')) b.disabled = !n;
}

function selAll() {
  const visible = visibleIds();
  if (visible.every((id) => picked.has(id))) picked.clear();
  else visible.forEach((id) => picked.add(id));
  renderTaskList();
}

/** Nimmt den Stand vorher auf, damit „Rückgängig“ ihn wiederherstellen kann. */
function snapshot(ids, fields) {
  return ids.map((id) => {
    const t = store.task(id);
    return { id, ...Object.fromEntries(fields.map((f) => [f, t[f] ?? null])) };
  });
}
function restore(snap) {
  store.batch(() => snap.forEach(({ id, ...fields }) => store.updateTask(id, fields)));
}

async function datePrompt(title) {
  const closed = showDialog(`
    <form class="dlg">
      <h2>${esc(title)}</h2>
      <input type="date" name="d" class="date-field" value="${today}" required aria-label="Datum">
      <div class="dlg-actions">
        <button type="button" class="btn" data-dlg-close="">Abbrechen</button>
        <button type="submit" class="btn primary">Übernehmen</button>
      </div>
    </form>`);
  const form = els.dialog.querySelector('form');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!form.elements.d.value) return;
    form.dataset.value = form.elements.d.value;
    els.dialog.close('ok');
  });
  return (await closed) === 'ok' ? form.dataset.value : null;
}

async function selDue() {
  const ids = pickedIds();
  if (!ids.length) return;
  const tomorrow = addDays(today, 1);
  const monday = nextMonday(today);
  const choice = await sheetDialog('Fälligkeitsdatum ändern', [
    { value: 'today', label: 'Heute', icon: 'calendar' },
    { value: 'tomorrow', label: 'Morgen', icon: 'calendar' },
    { value: 'nextweek', label: 'Nächste Woche (Montag)', icon: 'calendar' },
    { value: 'pick', label: 'Datum wählen …', icon: 'edit' },
    { value: 'none', label: 'Fälligkeitsdatum entfernen', icon: 'close', danger: true },
  ]);
  if (!choice) return;
  let due = { today, tomorrow, nextweek: monday, none: null }[choice];
  if (choice === 'pick') {
    due = await datePrompt('Fälligkeitsdatum wählen');
    if (!due) return;
  }
  const snap = snapshot(ids, ['due', 'repeat']);
  store.batch(() => ids.forEach((id) => store.setDue(id, due)));
  exitSelect();
  toast(`${countText(ids.length)}: ${due ? `fällig ${formatDue(due, today)}` : 'ohne Fälligkeitsdatum'}`, 'Rückgängig', () => restore(snap), 8000);
}

async function selMove() {
  const ids = pickedIds();
  if (!ids.length) return;
  const items = store.lists().map((l) => ({ value: l.id, label: l.name, icon: 'list' }));
  const target = await sheetDialog('In Liste verschieben', items);
  if (!target || !store.list(target)) return;
  const snap = snapshot(ids, ['listId']);
  store.batch(() => ids.forEach((id) => store.updateTask(id, { listId: target })));
  exitSelect();
  toast(`${countText(ids.length)} nach „${listName(target)}“ verschoben`, 'Rückgängig', () => restore(snap), 8000);
}

function selDone() {
  const ids = pickedIds().filter((id) => !store.task(id).done);
  if (!ids.length) { exitSelect(); return; }
  store.batch(() => ids.forEach((id) => store.completeTask(id, today)));
  exitSelect();
  toast(`${countText(ids.length)} erledigt`, 'Rückgängig', () => store.batch(() => ids.forEach((id) => store.uncompleteTask(id))), 8000);
}

async function selDelete() {
  const ids = pickedIds();
  if (!ids.length) return;
  const ok = await confirmDialog({
    title: `${countText(ids.length)} löschen?`,
    text: `${ids.length === 1 ? 'Die ausgewählte Aufgabe wird' : `Die ${ids.length} ausgewählten Aufgaben werden`} endgültig gelöscht, auf allen Geräten.`,
    ok: ids.length === 1 ? 'Aufgabe löschen' : `${ids.length} Aufgaben löschen`,
    danger: true,
  });
  if (!ok) return;
  const removed = store.batch(() => ids.map((id) => store.deleteTask(id)).filter(Boolean));
  exitSelect();
  // Anhänge nach der kurzen Frist in der Cloud löschen
  if (removed.some((t) => t.attachments?.length)) setTimeout(() => sync.sync('cleanup'), FILE_DELETE_GRACE_MS + 1000);
}

function addTask(form) {
  const input = form.elements.taskTitle;
  const title = input.value.replace(/\s+/g, ' ').trim();
  if (!title) return;
  // Feld „Neue Aufgabe“ in der Übersicht (Handy): angelegt wie in „Geplant“
  const quick = form.classList.contains('quick-add');
  const v = quick ? 'planned' : route.view;
  const fields = { title, listId: SMART[v] ? INBOX_ID : v };
  if (v === 'myday') fields.myDay = today;
  if (v === 'important') fields.important = true;
  // Standard (Wunsch des Nutzers): heute fällig und gleich täglich wiederholend, damit ein versehentliches
  // Abhaken die Aufgabe nicht verschwinden lässt. Abschaltbar in den Einstellungen; ändern über „Wiederholen“.
  // Ausnahme „Unverplant“: Mit Datum wäre die Aufgabe dort sofort wieder weg.
  const daily = newTaskDaily() && v !== 'unplanned';
  if (daily || v === 'planned') fields.due = today;
  if (daily) fields.repeat = presetRepeat('daily', today);
  const id = store.createTask(fields);
  input.value = '';
  form.classList.remove('has-text');
  if (quick) {
    // Die Aufgabe ist in der Übersicht nicht zu sehen: Tastatur schließen, damit die Bestätigung sichtbar wird
    input.blur();
    toast(`„${trunc(title, 40)}“ steht jetzt in „Geplant“.`, 'Anzeigen', () => { location.hash = taskHref('planned', id); });
    return;
  }
  // Die neue Aufgabe zeigen (auf dem Handy steht das Eingabefeld unten, die Aufgabe oft weiter oben)
  els.main.querySelector(`.task[data-id="${CSS.escape(String(id))}"]`)?.scrollIntoView({ block: 'nearest' });
}

const commitTimers = new Map();
function scheduleCommit(el) {
  clearTimeout(commitTimers.get(el));
  commitTimers.set(el, setTimeout(() => commitField(el), 500));
}

function commitField(el) {
  clearTimeout(commitTimers.get(el));
  const id = els.detail.dataset.id;
  const t = store.task(id);
  if (!t) return;
  const field = el.dataset.field;
  if (field === 'title') {
    const value = el.value.replace(/\s+/g, ' ').trim();
    if (!value) { if (document.activeElement !== el) el.value = t.title; return; }
    store.updateTask(id, { title: value });
  } else if (field === 'note') {
    store.updateTask(id, { note: el.value });
    refreshNoteLinks(el);
  } else if (field === 'due') {
    store.setDue(id, el.value || null);
  } else if (field === 'listId' && store.list(el.value)) {
    store.updateTask(id, { listId: el.value });
  }
}

// ================= Dialoge =================

let dialogSeq = 0;

/**
 * Zeigt den Dialog und liefert beim Schließen dessen Ergebnis (data-dlg-close-Wert).
 * Der Browser meldet das Schließen erst kurz danach. Damit eine verspätete Meldung des
 * vorigen Dialogs nicht beim neuen landet, zählt jeder Dialog mit (dialogSeq).
 */
function showDialog(html) {
  const seq = ++dialogSeq;
  if (els.dialog.open) els.dialog.close();
  els.dialog.innerHTML = html;
  els.dialog.returnValue = '';
  els.dialog.showModal();
  return new Promise((resolve) => {
    const onClose = () => {
      if (seq !== dialogSeq) { // durch einen neueren Dialog ersetzt
        els.dialog.removeEventListener('close', onClose);
        resolve('');
        return;
      }
      if (els.dialog.open) return; // verspätete Meldung des vorigen Dialogs
      els.dialog.removeEventListener('close', onClose);
      resolve(els.dialog.returnValue);
    };
    els.dialog.addEventListener('close', onClose);
  });
}

async function promptDialog({ title, value = '', placeholder = '', ok = 'OK' }) {
  const closed = showDialog(`
    <form class="dlg">
      <h2>${esc(title)}</h2>
      <input type="text" name="v" value="${esc(value)}" placeholder="${esc(placeholder)}" maxlength="200" autocomplete="off" enterkeyhint="done">
      <div class="dlg-actions">
        <button type="button" class="btn" data-dlg-close="">Abbrechen</button>
        <button type="submit" class="btn primary">${esc(ok)}</button>
      </div>
    </form>`);
  const form = els.dialog.querySelector('form');
  const input = form.elements.v;
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = input.value.replace(/\s+/g, ' ').trim();
    if (!v) { input.focus(); return; }
    form.dataset.value = v;
    els.dialog.close('ok');
  });
  setTimeout(() => { input.focus(); input.select(); }, 30);
  return (await closed) === 'ok' ? form.dataset.value : null;
}

async function confirmDialog({ title, text, ok = 'OK', danger = false }) {
  const r = await showDialog(`
    <div class="dlg">
      <h2>${esc(title)}</h2>
      ${text ? `<p>${esc(text)}</p>` : ''}
      <div class="dlg-actions">
        <button type="button" class="btn" data-dlg-close="">Abbrechen</button>
        <button type="button" class="btn ${danger ? 'danger' : 'primary'}" data-dlg-close="ok">${esc(ok)}</button>
      </div>
    </div>`);
  return r === 'ok';
}

function sheetDialog(title, items) {
  return showDialog(`
    <div class="dlg sheet">
      <h2>${esc(title)}</h2>
      ${items.map((i) => `<button type="button" class="sheet-item${i.danger ? ' danger' : ''}" data-dlg-close="${esc(i.value)}">${icon(i.icon)}<span>${esc(i.label)}</span></button>`).join('')}
      <button type="button" class="btn sheet-cancel" data-dlg-close="">Abbrechen</button>
    </div>`);
}

// ---------- Einstellungen ----------

function settingsHtml() {
  const s = sync.status;
  const connected = cloud.isConnected();
  return `
  <div class="dlg settings">
    <header class="dlg-head">
      <h2>Einstellungen</h2>
      <button type="button" class="icon-btn" data-dlg-close="" aria-label="Schließen">${icon('close')}</button>
    </header>

    <section class="set-sec">
      <h3>${icon('cloud')}Dropbox-Synchronisierung</h3>
      ${cloud.isConfigured() ? '' : '<p class="note-warn">Noch nicht eingerichtet: In der Datei <code>config.js</code> fehlt der App key Ihrer Dropbox-App (siehe Anleitung, Schritt 4 und 5).</p>'}
      ${connected ? `
        <p class="set-status state-${s.state}">${esc(syncText())}</p>
        <p class="set-error"${(s.state === 'error' || s.state === 'auth') && s.message ? '' : ' hidden'}>${esc(s.message)}</p>
        <dl class="kv">
          <dt>Konto</dt><dd>${esc(cloud.auth.email || '–')}</dd>
          <dt>Ordner</dt><dd>${esc(cloud.folderLabel)}</dd>
          ${cloud.inboxFolder ? `<dt>Eingang</dt><dd>${esc(cloud.folderLabel)} › Eingang</dd>` : ''}
        </dl>
        ${cloud.inboxFolder ? '<p class="small">Textdateien im Ordner „Eingang“ (z. B. von einem Kurzbefehl auf dem iPhone-Sperrbildschirm) werden beim Abgleich zu Aufgaben in „Geplant“ und danach dort gelöscht.</p>' : ''}
        <div class="btn-row">
          <button type="button" class="btn primary" data-action="sync-now">Jetzt synchronisieren</button>
          <button type="button" class="btn" data-action="self-test">Verbindung testen</button>
          ${s.state === 'auth' ? '<button type="button" class="btn" data-action="connect">Neu verbinden</button>' : ''}
          <button type="button" class="btn danger-text" data-action="disconnect">Trennen</button>
        </div>
        <div class="selftest"></div>
      ` : `
        <p>Ihre Aufgaben liegen im Moment nur auf diesem Gerät. Verbinden Sie die App mit Dropbox, damit alle Geräte denselben Stand haben.</p>
        <div class="btn-row">
          <button type="button" class="btn primary" data-action="connect"${cloud.isConfigured() ? '' : ' disabled'}>Mit Dropbox verbinden</button>
        </div>
      `}
    </section>

    <section class="set-sec">
      <h3>${icon('download')}Übernahme aus Microsoft To Do</h3>
      <p class="small">Holt Ihre Listen und Aufgaben einmalig aus Microsoft To Do, mit Notizen, Schritten, Wiederholungen und Anhängen. Eine zweite Übernahme legt nichts doppelt an.</p>
      <div class="btn-row"><button type="button" class="btn" data-action="ms-import">Aufgaben übernehmen …</button></div>
    </section>

    <section class="set-sec">
      <h3>${icon('textSize')}Schriftgröße</h3>
      <div class="seg" role="radiogroup" aria-label="Schriftgröße">
        ${Object.entries(FONT_SIZES).map(([k, label]) => `<button type="button" class="seg-btn seg-${k}${fontSize() === k ? ' on' : ''}" role="radio" aria-checked="${fontSize() === k}" data-action="font-size" data-size="${k}">${label}</button>`).join('')}
      </div>
      <p class="small">Gilt nur für dieses Gerät.</p>
    </section>

    <section class="set-sec">
      <h3>${icon('repeat')}Neue Aufgaben</h3>
      <div class="seg seg-2" role="radiogroup" aria-label="Neue Aufgaben">
        <button type="button" class="seg-btn${newTaskDaily() ? ' on' : ''}" role="radio" aria-checked="${newTaskDaily()}" data-action="new-daily" data-on="1">Täglich ab heute</button>
        <button type="button" class="seg-btn${newTaskDaily() ? '' : ' on'}" role="radio" aria-checked="${!newTaskDaily()}" data-action="new-daily" data-on="0">Ohne Wiederholung</button>
      </div>
      <p class="small">„Täglich ab heute“: Jede neue Aufgabe ist heute fällig und wiederholt sich täglich – versehentliches Abhaken lässt sie nicht verschwinden. Ausnahme „Unverplant“: Dort entsteht sie ohne Datum. Gilt nur für dieses Gerät.</p>
    </section>
    ${badgeSettingsHtml()}
    ${OFFLINE_FILES ? fileCacheSettingsHtml() : ''}

    <section class="set-sec">
      <h3>Einrichtung</h3>
      <p class="small">Weiterleitungs-URL (so in der Dropbox-App unter „Redirect URIs“ eintragen):</p>
      <div class="copy-row"><code>${esc(cloud.redirectUri())}</code>
        <button type="button" class="btn small" data-action="copy" data-copy="${esc(cloud.redirectUri())}">Kopieren</button></div>
      <p class="small">App key: ${cloud.isConfigured() ? `<code>${esc(cloud.clientId)}</code>` : '<em>fehlt</em>'}</p>
    </section>

    <section class="set-sec">
      <h3>Anmeldung übertragen</h3>
      <p class="small">Nur nötig, falls die Anmeldung auf einem Gerät nicht klappt: auf einem verbundenen Gerät den Code anzeigen und auf dem anderen einfügen. Den Code wie ein Passwort behandeln.</p>
      <div class="btn-row">
        ${connected ? '<button type="button" class="btn" data-action="show-code">Code anzeigen</button>' : ''}
        <button type="button" class="btn" data-action="enter-code">Code einfügen</button>
      </div>
      <div class="code-box"></div>
    </section>

    <footer class="set-foot">${APP_NAME} ${APP_VERSION}</footer>
  </div>`;
}

function isSettingsOpen() {
  return els.dialog.open && !!els.dialog.querySelector('.settings');
}

function openSettings() {
  showDialog(settingsHtml());
}

function rerenderSettings() {
  if (isSettingsOpen()) els.dialog.innerHTML = settingsHtml();
}

function refreshSettingsStatus() {
  if (!isSettingsOpen()) return;
  const s = sync.status;
  const status = els.dialog.querySelector('.set-status');
  if (status) {
    status.className = `set-status state-${s.state}`;
    status.textContent = syncText();
  }
  const err = els.dialog.querySelector('.set-error');
  if (err) {
    err.hidden = !((s.state === 'error' || s.state === 'auth') && s.message);
    err.textContent = s.message || '';
  }
}

function connect() {
  cloud.login().catch((e) => toast(e.message, null, null, 8000));
}

const WIPED_KEY = 'aufgaben.wiped'; // Hinweis nach dem Neuladen (sessionStorage)

async function disconnect() {
  const files = OFFLINE_FILES && fileCache.usage().count > 0; // gespeicherte Anhänge auf diesem Gerät
  const choice = await showDialog(`
    <div class="dlg">
      <h2>Verbindung zu ${esc(cloud.label)} trennen?</h2>
      <p>Ihre Aufgaben bleiben in ${esc(cloud.label)} erhalten. Auf diesem Gerät werden sie nicht mehr abgeglichen.</p>
      <div class="choice-list">
        <button type="button" class="choice" data-dlg-close="keep">
          <b>Nur trennen</b><span>Die Aufgaben${files ? ' und die gespeicherten Anhänge' : ''} bleiben auf diesem Gerät.</span></button>
        <button type="button" class="choice danger" data-dlg-close="wipe">
          <b>Trennen und von diesem Gerät löschen</b><span>Zum Beispiel an einem fremden oder geteilten Rechner.</span></button>
      </div>
      <div class="dlg-actions"><button type="button" class="btn" data-dlg-close="">Abbrechen</button></div>
    </div>`);
  if (choice === 'keep') {
    showDialog(`<div class="dlg"><h2>Trenne …</h2><p>Die Anmeldung wird bei ${esc(cloud.label)} abgemeldet.</p></div>`);
    const revoked = await cloud.revoke(); // Schlüssel auch bei Dropbox ungültig machen
    if (els.dialog.open) els.dialog.close('');
    cloud.logout();
    linkCache.clear();
    sync.setStatus({ state: 'local', message: '' });
    renderSidebar();
    toast(revoked ? 'Verbindung getrennt' : `Verbindung getrennt. ${cloud.label} war nicht erreichbar – die Anmeldung wurde nur auf diesem Gerät vergessen.`, null, null, revoked ? 6000 : 10000);
  } else if (choice === 'wipe') {
    await disconnectAndWipe();
  }
}

/** Erst alles nach Dropbox bringen, dann trennen und die Aufgaben aus diesem Browser löschen. */
async function disconnectAndWipe() {
  const busy = [...uploads.values()].filter((u) => u.state !== 'error').length;
  if (busy) {
    await confirmDialog({ title: 'Anhänge werden noch hochgeladen', text: 'Bitte warten Sie, bis alle Anhänge in Dropbox angekommen sind, und trennen Sie dann.', ok: 'OK' });
    return;
  }
  showDialog(`<div class="dlg"><h2>Gleiche mit ${esc(cloud.label)} ab …</h2><p>Damit nichts verloren geht, wird vor dem Löschen noch einmal abgeglichen.</p></div>`);
  await sync.sync('wipe');
  while (sync.running) await sync.running; // ein zweiter Durchgang kann folgen
  await processPendingDeletes(store, cloud, Infinity).catch(() => {}); // gelöschte Anhänge auch in Dropbox entfernen
  const failedUploads = [...uploads.values()].filter((u) => u.state === 'error').length;
  const synced = sync.status.state === 'ok' && !store.meta.dirty;
  if (!synced || failedUploads) {
    const why = !synced
      ? `Der letzte Abgleich hat nicht geklappt (${sync.status.message || syncText()}).`
      : `${failedUploads === 1 ? '1 Anhang wurde' : `${failedUploads} Anhänge wurden`} nicht hochgeladen.`;
    const ok = await confirmDialog({
      title: `Nicht alles ist in ${cloud.label} angekommen`,
      text: `${why} Wenn Sie jetzt löschen, gehen die Änderungen dieses Geräts seit dem letzten Abgleich verloren. Besser: später mit Internet noch einmal versuchen.`,
      ok: 'Trotzdem löschen',
      danger: true,
    });
    if (!ok) return;
  } else if (els.dialog.open) {
    els.dialog.close('');
  }
  const revoked = await cloud.revoke(); // Schlüssel auch bei Dropbox ungültig machen (wichtig an fremden Rechnern)
  cloud.logout();
  store.wipe();
  const filesGone = await fileCache.destroy(); // auch die auf dem Gerät gespeicherten Anhänge
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith('aufgaben.')) { try { localStorage.removeItem(key); } catch { /* egal */ } } // Einstellungen dieses Geräts
  }
  try { sessionStorage.clear(); sessionStorage.setItem(WIPED_KEY, (revoked ? 'abgemeldet' : 'lokal') + (filesGone ? '' : '+anhaenge')); } catch { /* egal */ }
  // Neu laden, damit nichts davon im Speicher der Seite bleibt
  const url = `${location.pathname}#/`;
  if (location.search) location.replace(url);
  else { history.replaceState(null, '', url); location.reload(); }
}

async function runSelfTest(button) {
  const box = els.dialog.querySelector('.selftest');
  button.disabled = true;
  box.innerHTML = '<p class="small">Teste die Verbindung …</p>';
  const results = await cloud.selfTest();
  box.innerHTML = `<ul class="test-list">${results.map((r) => `<li class="${r.ok ? 'ok' : 'bad'}">${r.ok ? '✓' : '✗'} <b>${esc(r.name)}</b>${r.detail ? ` – ${esc(r.detail)}` : ''}</li>`).join('')}</ul>`;
  button.disabled = false;
  sync.sync('selftest');
}

function showCode() {
  const code = cloud.exportCode();
  els.dialog.querySelector('.code-box').innerHTML = `
    <textarea class="code" readonly rows="3">${esc(code)}</textarea>
    <button type="button" class="btn small" data-action="copy" data-copy="${esc(code)}">Code kopieren</button>`;
}

function enterCode() {
  els.dialog.querySelector('.code-box').innerHTML = `
    <textarea class="code" rows="3" placeholder="Code hier einfügen (beginnt mit AUFG)"></textarea>
    <button type="button" class="btn primary small" data-action="apply-code">Übernehmen</button>`;
  els.dialog.querySelector('.code-box textarea').focus();
}

async function applyCode() {
  const text = els.dialog.querySelector('.code-box textarea')?.value || '';
  try {
    await cloud.importCode(text);
    toast(`Mit ${cloud.label} verbunden`);
    rerenderSettings();
    renderSidebar();
    sync.sync('code');
  } catch (e) {
    toast(e.message, null, null, 8000);
  }
}

function copyText(text) {
  navigator.clipboard.writeText(text)
    .then(() => toast('Kopiert'))
    .catch(() => toast('Kopieren nicht möglich – bitte von Hand markieren und kopieren.'));
}

// ---------- Hinweis unten ----------

let toastTimer;
function toast(message, actionLabel, action, ms = 6000) {
  // Ist ein Dialog offen, muss der Hinweis in den Dialog, sonst liegt er hinter dem Abdunkeln
  const host = els.dialog.open ? els.dialog : document.body;
  if (els.toast.parentNode !== host) host.append(els.toast);
  els.toast.innerHTML = `<span class="toast-msg">${esc(message)}</span>${actionLabel ? `<button type="button" class="toast-btn">${esc(actionLabel)}</button>` : ''}`;
  if (actionLabel) {
    els.toast.querySelector('.toast-btn').addEventListener('click', () => { action(); hideToast(); }, { once: true });
  }
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, ms);
}
function hideToast() {
  els.toast.classList.remove('show');
}

// ================= Ereignisse =================

document.addEventListener('click', (e) => {
  const target = e.target;
  if (target.classList?.contains('date-input') && finePointer.matches) {
    try { target.showPicker(); } catch { /* ältere Browser öffnen den Kalender selbst */ }
  }
  if (target === els.dialog) { els.dialog.close(''); return; } // Klick neben den Dialog
  const closer = target.closest('[data-dlg-close]');
  if (closer) { els.dialog.close(closer.dataset.dlgClose); return; }

  // Mehrfachauswahl: Antippen einer Aufgabe markiert sie (statt sie zu öffnen oder abzuhaken)
  if (selecting) {
    const row = target.closest('#main .task[data-id]');
    if (row) { e.preventDefault(); togglePick(row.dataset.id); return; }
  }

  const el = target.closest('[data-action]');
  if (!el) return;
  // Steht der Cursor noch in einem Textfeld der Details (z. B. „Schritt hinzufügen“), erst das Feld
  // verlassen: Sonst wartet die Anzeige mit dem Neuzeichnen, bis das Feld verlassen wird. Auf dem
  // iPhone bekommt ein angetippter Knopf den Cursor nicht von selbst.
  const typing = document.activeElement;
  if (typing !== el && els.detail.contains(el) && els.detail.contains(typing) && typing.matches('textarea, input[type="text"]')) {
    typing.blur();
  }
  const id = el.closest('[data-id]')?.dataset.id;
  switch (el.dataset.action) {
    case 'toggle-done': toggleDone(id, el); break;
    case 'toggle-star': { const t = store.task(id); if (t) store.updateTask(id, { important: !t.important }); break; }
    case 'toggle-myday': { const t = store.task(id); if (t) store.updateTask(id, { myDay: t.myDay === today ? null : today }); break; }
    case 'set-due': {
      const d = el.dataset.due;
      const due = d === 'today' ? today : d === 'tomorrow' ? addDays(today, 1) : d === 'nextweek' ? nextMonday(today) : null;
      store.setDue(id, due);
      break;
    }
    case 'repeat-menu': repeatMenu(id); break;
    case 'repeat-clear': store.setRepeat(id, null); break;
    case 'wd-toggle': {
      const on = !el.classList.contains('on');
      el.classList.toggle('on', on);
      el.setAttribute('aria-pressed', String(on));
      break;
    }
    case 'delete-task': deleteTaskConfirmed(id); break;
    case 'add-att': pickFiles(id); break;
    case 'open-att': {
      if (IOS) { e.preventDefault(); openViewer(id, el.dataset.att); break; }
      const url = freshLink(el.dataset.file);
      if (url) { el.href = url; break; } // Link liegt bereit: der Browser öffnet ihn selbst (neuer Tab)
      e.preventDefault();
      openAttachment(id, el.dataset.att);
      break;
    }
    case 'delete-att': deleteAttachment(id, el.dataset.att); break;
    case 'viewer-share': shareViewerFile(); break;
    case 'att-prefetch':
      ui.attPrefetch = el.dataset.on === '1';
      saveUi();
      rerenderSettings();
      break;
    case 'clear-att-cache': clearFileCache(); break;
    case 'ms-import': msImport(); break;
    case 'toggle-step': toggleStep(id, el.closest('[data-step]')?.dataset.step); break;
    case 'delete-step': deleteStep(id, el.closest('[data-step]')?.dataset.step); break;
    case 'open-search': openSearch(); break;
    case 'allow-badge': allowBadge(); break;
    case 'font-size': {
      ui.fontSize = el.dataset.size;
      saveUi();
      applyFontSize();
      rerenderSettings();
      renderDetail(true); // Höhe von Titel und Schritten neu berechnen
      break;
    }
    case 'new-daily': ui.newTaskDaily = el.dataset.on === '1'; saveUi(); rerenderSettings(); break;
    case 'toggle-show-done': ui.showDone[route.view] = !ui.showDone[route.view]; saveUi(); renderTaskList(); break;
    case 'back-home': goBack('#/'); break;
    case 'close-detail': goBack(viewHref(route.view)); break;
    case 'new-list': newList(); break;
    case 'view-menu': viewMenu(); break;
    case 'sel-cancel': exitSelect(); break;
    case 'sel-all': selAll(); break;
    case 'sel-due': selDue(); break;
    case 'sel-move': selMove(); break;
    case 'sel-done': selDone(); break;
    case 'sel-delete': selDelete(); break;
    case 'settings': openSettings(); break;
    case 'connect': connect(); break;
    case 'disconnect': disconnect(); break;
    case 'sync-now': sync.sync('manual'); break;
    case 'self-test': runSelfTest(el); break;
    case 'copy': copyText(el.dataset.copy); break;
    case 'show-code': showCode(); break;
    case 'enter-code': enterCode(); break;
    case 'apply-code': applyCode(); break;
    default: break;
  }
});

document.addEventListener('submit', (e) => {
  if (e.target.classList.contains('add-task') || e.target.classList.contains('quick-add')) { e.preventDefault(); addTask(e.target); }
  if (e.target.classList.contains('add-step')) { e.preventDefault(); addStep(e.target); }
});

document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.classList.contains('search-input')) { onSearchInput(t); return; }
  if (t.name === 'stepTitle') stepDraft = { taskId: els.detail.dataset.id, text: t.value };
  if (t.name === 'taskTitle') t.form.classList.toggle('has-text', !!t.value.trim());
  if (t.classList.contains('title-input') || t.classList.contains('step-input') || t.classList.contains('step-new') || t.classList.contains('note-input')) autosize(t);
  if (t.matches('#detail textarea[data-field]')) scheduleCommit(t);
});

document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.matches('#detail [data-field]')) commitField(t);
  if (t.matches('#detail .step-input')) commitStep(t);
  if (t.matches('.repeat-dlg select[name="unit"]')) t.form.querySelector('.wd-row').hidden = t.value !== 'week';
});

document.addEventListener('keydown', (e) => {
  const t = e.target;
  if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && t.classList?.contains('step-grip')) {
    e.preventDefault();
    moveStepByKey(t, e.key === 'ArrowUp' ? -1 : 1);
    return;
  }
  if (e.key === 'Escape' && stepDrag) { endStepDrag(null, true); return; }
  // Neuer Schritt: Das Feld bricht lange Texte selbst um, Enter legt den Schritt an
  if (e.key === 'Enter' && !e.isComposing && t.classList?.contains('step-new')) { e.preventDefault(); addStep(t.form); return; }
  if (e.key === 'Enter' && (t.classList?.contains('title-input') || t.classList?.contains('step-input'))) { e.preventDefault(); t.blur(); return; }
  if (e.key === 'Enter' && t.classList?.contains('search-input')) { t.blur(); return; } // Tastatur schließen, Treffer stehen schon da
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f' && !els.dialog.open) { e.preventDefault(); openSearch(); return; }
  if (e.key === 'Escape' && t.classList?.contains('search-input') && t.value) { t.value = ''; onSearchInput(t); e.preventDefault(); return; }
  if (e.key === 'Escape' && selecting && !els.dialog.open) { exitSelect(); return; }
  if (e.key === 'Escape' && route.task && !els.dialog.open) goBack(viewHref(route.view));
});

// iPhone: Für ein Eingabefeld am unteren Rand schiebt Safari die Seite über die Tastatur. Danach bleibt sie
// in Home-Bildschirm-Apps manchmal verschoben stehen; dann zurückschieben.
document.addEventListener('focusout', (e) => {
  if (!e.target.matches?.('.add-task input, .quick-add input')) return;
  setTimeout(() => {
    if (!document.activeElement?.matches?.('input, textarea, select') && (window.scrollY || document.documentElement.scrollTop)) window.scrollTo(0, 0);
  }, 60);
});

els.detail.addEventListener('focusout', (e) => {
  if (e.target.matches('textarea[data-field]')) commitField(e.target);
  if (e.target.matches('.step-input')) commitStep(e.target);
  setTimeout(() => {
    if (detailStale && !els.detail.contains(document.activeElement)) renderDetail();
  }, 0);
});

function checkDay() {
  const now = todayStr();
  if (now === today) return;
  today = now;
  renderedView = undefined;
  renderAll();
}

// ================= Start =================

/**
 * Schutz vor Einbetten in fremde Seiten (Clickjacking): GitHub Pages kann das per Server nicht verbieten.
 * In einem Rahmen startet die App nur, wenn die umgebende Seite von derselben Adresse stammt (eigene Tests).
 */
function framedByOtherSite() {
  if (window.top === window.self) return false;
  try {
    return window.top.location.origin !== location.origin;
  } catch {
    return true; // fremde Seite: Zugriff verweigert
  }
}

function init() {
  if (framedByOtherSite()) {
    document.body.textContent = '';
    const p = document.createElement('p');
    p.className = 'noscript';
    const a = document.createElement('a');
    a.href = location.href;
    a.target = '_top';
    a.rel = 'noopener noreferrer';
    a.textContent = 'To Do in einem eigenen Fenster öffnen';
    p.append('Diese App lässt sich aus Sicherheitsgründen nicht in andere Seiten einbetten. ', a);
    document.body.append(p);
    return;
  }
  applyFontSize();
  // Rückkehr von der Dropbox-Anmeldung? Dann wird der Schlüssel gerade abgeholt (Promise)
  const redirect = cloud.handleRedirect();
  // Beim Öffnen der App gleich „Geplant“ (Wunsch des Nutzers). Wer mit einer Adresse kommt (Neuladen,
  // Link auf eine Liste oder Aufgabe), bleibt dort.
  if (!location.hash || location.hash === '#') history.replaceState(null, '', `${location.pathname}${location.search}${viewHref('planned')}`);

  store.addEventListener('change', (e) => {
    renderAll();
    if (e.detail.local) sync.schedule();
  });
  sync.addEventListener('status', () => {
    const el = els.sidebar.querySelector('.sync-status');
    if (el) el.outerHTML = syncStatusHtml();
    refreshSettingsStatus();
    if (sync.status.state === 'ok') { cleanupFiles(); checkInbox(); pruneFileCache(); }
  });
  if (OFFLINE_FILES) {
    fileCache.addEventListener('change', () => { updateLocalMarks(); refreshFileCacheUsage(); });
    fileCache.ready().then(pruneFileCache);
  }
  document.body.append(filePicker);
  filePicker.addEventListener('change', () => {
    const files = [...filePicker.files];
    filePicker.value = '';
    if (files.length && pickerTaskId) addFiles(pickerTaskId, files);
  });
  // hashchange: Links und Adresszeile; popstate: Zurück zu einem Schritt, der per pushState entstand (Suche)
  const routeIfChanged = () => { if (location.hash !== routedHash) onRoute(); };
  window.addEventListener('hashchange', routeIfChanged);
  window.addEventListener('popstate', routeIfChanged);
  wide.addEventListener('change', onRoute);
  onRoute();
  setTimeout(maybeAskBadge, 1500);
  try {
    const wiped = sessionStorage.getItem(WIPED_KEY);
    if (wiped) {
      sessionStorage.removeItem(WIPED_KEY);
      const [login, filesLeft] = wiped.split('+');
      const extra = (login === 'lokal'
        ? ` Abmelden bei ${cloud.label} hat nicht geklappt: Entfernen Sie die App dort unter „Einstellungen → Verbundene Apps“, wenn Sie sichergehen möchten.`
        : '')
        + (filesLeft ? ' Ob auch die gespeicherten Anhänge gelöscht sind, ließ sich nicht prüfen: Löschen Sie zur Sicherheit die App vom Home-Bildschirm oder die Websitedaten im Browser.' : '');
      toast(`Verbindung getrennt. Die Aufgaben wurden von diesem Gerät gelöscht und liegen weiter in ${cloud.label}.${extra}`, null, null, extra ? 15000 : 10000);
    }
  } catch { /* egal */ }

  Promise.resolve(redirect).then((r) => {
    if (r?.ok) {
      toast(`Mit ${cloud.label} verbunden – Ihre Aufgaben werden abgeglichen.`);
      renderSidebar();
      rerenderSettings();
      cloud.refreshUserInfo()
        .catch(() => {})
        .finally(() => sync.sync('login'));
    } else {
      if (r?.error) toast(r.error, null, null, 12000);
      sync.sync('start');
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    checkDay();
    sync.sync('visible');
  });
  // In einem anderen Tab getrennt (und vielleicht gelöscht): diesen Tab neu laden, sonst holt er die
  // Aufgaben mit seiner alten Anmeldung wieder aus Dropbox
  window.addEventListener('storage', (e) => {
    if (e.key === 'aufgaben.dropbox.v1' && !e.newValue && cloud.isConnected()) location.reload();
  });
  window.addEventListener('online', () => sync.sync('online'));
  window.addEventListener('offline', () => sync.markOffline());
  setInterval(() => {
    checkDay();
    if (document.visibilityState === 'visible') sync.sync('poll');
  }, 60_000);

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch((err) => console.warn('Offline-Modus nicht verfügbar', err));
  }
}

init();
