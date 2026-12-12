// Oberfläche der Aufgaben-App.

import { CONFIG } from '../config.js';
import { Store, INBOX_ID, FILE_DELETE_GRACE_MS, newId } from './store.js';
import { SyncEngine } from './sync.js';
import { PCloud } from './pcloud.js';
import {
  todayStr, addDays, nextMonday, dueState, formatDue, formatLongDate, formatDateTime, formatSyncTime,
} from './dates.js';
import { icon } from './icons.js';
import {
  MAX_BYTES, safeFileName, formatSize, formatShortDate, fileKind, badgeText, cloudErrorText, processPendingDeletes,
} from './attachments.js';

const APP_VERSION = '1.1 · Anhänge';
const UI_KEY = 'aufgaben.ui.v1';
const SMART = {
  myday: { name: 'Mein Tag', icon: 'sun' },
  important: { name: 'Wichtig', icon: 'star' },
  planned: { name: 'Geplant', icon: 'calendar' },
};

const store = new Store();
const cloud = new PCloud(CONFIG);
const sync = new SyncEngine(store, cloud);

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

function readJson(key) {
  try { return JSON.parse(localStorage.getItem(key)) || {}; } catch { return {}; }
}
function saveUi() {
  try { localStorage.setItem(UI_KEY, JSON.stringify(ui)); } catch { /* egal */ }
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

// ================= Navigation =================
// #/            Übersicht (nur Handy)
// #/l/<ansicht> Liste oder Ansicht (myday, important, planned, Listen-ID)
// #/l/<ansicht>/t/<aufgabe>  mit geöffneter Aufgabe

const viewHref = (v) => `#/l/${encodeURIComponent(v)}`;
const taskHref = (v, id) => `${viewHref(v)}/t/${encodeURIComponent(id)}`;
const normHash = (h) => (h && h !== '#' ? h : '#/');

function parseHash() {
  const m = location.hash.match(/^#\/l\/([^/]+)(?:\/t\/([^/]+))?$/);
  return m ? { view: decodeURIComponent(m[1]), task: m[2] ? decodeURIComponent(m[2]) : null } : { view: null, task: null };
}

const viewExists = (v) => !!SMART[v] || !!store.list(v);
const viewName = (v) => SMART[v]?.name ?? store.list(v)?.name ?? '';
const listName = (id) => store.list(id)?.name ?? store.list(INBOX_ID).name;

function onRoute() {
  const r = parseHash();
  if (r.view && !viewExists(r.view)) { location.replace(wide.matches ? viewHref('myday') : '#/'); return; }
  if (!r.view && wide.matches) { location.replace(viewHref(viewExists(ui.lastView) ? ui.lastView : 'myday')); return; }
  if (r.task && !store.task(r.task)) { location.replace(viewHref(r.view)); return; }
  route = r;
  if (r.view && ui.lastView !== r.view) { ui.lastView = r.view; saveUi(); }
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

function renderSidebar() {
  const c = store.counts(today);
  const oldNav = els.sidebar.querySelector('.nav');
  const scroll = oldNav ? oldNav.scrollTop : 0;
  els.sidebar.innerHTML = `
    <header class="side-head">
      <div class="brand"><img class="brand-logo" src="icons/icon-192.png" alt=""><span>Aufgaben</span></div>
      <button class="icon-btn" data-action="settings" aria-label="Einstellungen" title="Einstellungen">${icon('settings')}</button>
    </header>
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
      <div class="nav-sep" role="separator"></div>
      ${store.lists().map((l) => {
        const lc = c.lists[l.id];
        return navItem(l.id, 'list', l.name, pills(lc.overdue, lc.today) + count(lc.open));
      }).join('')}
    </nav>
    <button class="new-list" data-action="new-list">${icon('plus')}<span>Neue Liste</span></button>
    ${syncStatusHtml()}`;
  const nav = els.sidebar.querySelector('.nav');
  if (nav) nav.scrollTop = scroll;
}

function syncText() {
  const s = sync.status;
  if (!cloud.isConnected()) return cloud.isConfigured() ? 'Nur auf diesem Gerät · mit pCloud verbinden' : 'Nur auf diesem Gerät gespeichert';
  switch (s.state) {
    case 'syncing': return s.at ? `Synchronisiert · ${formatSyncTime(s.at)}` : 'Synchronisiere …';
    case 'ok': return `Synchronisiert · ${formatSyncTime(s.at)}`;
    case 'offline': return 'Offline · Änderungen werden nachgeholt';
    case 'auth': return 'pCloud-Anmeldung ungültig · neu verbinden';
    case 'error': return 'Sync-Fehler · Details in den Einstellungen';
    default: return 'Mit pCloud verbunden';
  }
}

function syncStatusHtml() {
  const st = cloud.isConnected() ? sync.status.state : 'local';
  const ic = st === 'offline' || st === 'local' ? 'cloudOff' : 'cloud';
  return `<button class="sync-status state-${st}" data-action="settings">${icon(ic)}<span>${esc(syncText())}</span></button>`;
}

function renderMainSkeleton() {
  renderedView = route.view;
  const v = route.view;
  if (!v) { els.main.innerHTML = ''; return; }
  els.main.className = `pane main view-${SMART[v] ? v : 'list'}`;
  els.main.innerHTML = `
    <header class="main-head">
      <button class="icon-btn back-btn" data-action="back-home" aria-label="Zurück zur Übersicht">${icon('back')}</button>
      <div class="head-titles">
        <h1 class="view-title">${icon(SMART[v]?.icon ?? 'list')}<span class="view-name"></span></h1>
        <div class="view-sub"></div>
      </div>
      <button class="icon-btn" data-action="view-menu" aria-label="Optionen für diese Liste" title="Optionen">${icon('more')}</button>
    </header>
    <form class="add-task" autocomplete="off">
      <span class="add-plus" aria-hidden="true">${icon('plus')}</span>
      <input name="taskTitle" type="text" placeholder="Aufgabe hinzufügen" enterkeyhint="done" maxlength="500" aria-label="Neue Aufgabe">
      <button type="submit" class="add-btn" aria-label="Hinzufügen">${icon('check')}</button>
    </form>
    <div class="task-scroll"></div>`;
  updateMainHeader();
}

function updateMainHeader() {
  const v = route.view;
  if (!v) { document.title = 'Aufgaben'; return; }
  els.main.querySelector('.view-name').textContent = viewName(v);
  els.main.querySelector('.view-sub').textContent = v === 'myday' ? formatLongDate(new Date()) : '';
  document.title = `${viewName(v)} – Aufgaben`;
}

function tasksForView(v) {
  const all = store.tasks();
  if (v === 'myday') return all.filter((t) => t.myDay === today);
  if (v === 'important') return all.filter((t) => t.important);
  if (v === 'planned') return all.filter((t) => t.due);
  return all.filter((t) => store.listIdOf(t) === v);
}

const byCreatedDesc = (a, b) => b.createdAt - a.createdAt;
const byDue = (a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : b.createdAt - a.createdAt);

function renderTaskList() {
  const box = els.main.querySelector('.task-scroll');
  if (!box || !route.view) return;
  const v = route.view;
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
  } else if (open.length) {
    html += `<ul class="tasks">${open.sort(byCreatedDesc).map((t) => taskRow(t, showList)).join('')}</ul>`;
  }

  if (!open.length) html += emptyState(v, done.length);

  if (done.length) {
    const show = !!ui.showDone[v];
    html += `<button class="done-toggle" data-action="toggle-show-done" aria-expanded="${show}">`
      + `${icon(show ? 'chevronDown' : 'chevronRight')}<span>Erledigt</span><span class="count">${done.length}</span></button>`;
    if (show) html += `<ul class="tasks done-list">${done.map((t) => taskRow(t, showList)).join('')}</ul>`;
  }

  const scroll = box.scrollTop;
  box.innerHTML = html;
  box.scrollTop = scroll;
}

function taskRow(t, showList) {
  const ds = dueState(t, today);
  const meta = [];
  if (showList) meta.push(`<span class="meta-list">${esc(listName(t.listId))}</span>`);
  if (t.myDay === today && route.view !== 'myday') meta.push(`<span class="meta-myday">${icon('sun')}Mein Tag</span>`);
  if (t.due) {
    meta.push(`<span class="meta-due ${ds || ''}">${icon('calendar')}${ds === 'overdue' ? 'Überfällig · ' : ''}${esc(formatDue(t.due, today))}</span>`);
  }
  const nAtt = t.attachments?.length || 0;
  const extras = (nAtt ? `<span class="meta-att" title="${nAtt === 1 ? '1 Anhang' : `${nAtt} Anhänge`}">${icon('paperclip')}${nAtt}</span>` : '')
    + (t.note && t.note.trim() ? `<span class="meta-note" title="Hat eine Notiz">${icon('note')}</span>` : '');
  const metaHtml = meta.join('<span class="sep">·</span>') + extras;
  const cls = ['task', t.done && 'done', ds === 'overdue' && 'overdue', ds === 'today' && 'due-today', route.task === t.id && 'selected']
    .filter(Boolean).join(' ');
  return `<li class="${cls}" data-id="${esc(t.id)}">
    <button class="check" data-action="toggle-done" aria-label="${t.done ? 'Als nicht erledigt markieren' : 'Als erledigt markieren'}" aria-pressed="${t.done}">${icon('check')}</button>
    <a class="task-body" href="${taskHref(route.view, t.id)}">
      <span class="task-title">${esc(t.title)}</span>
      ${metaHtml ? `<span class="task-meta">${metaHtml}</span>` : ''}
    </a>
    <button class="star${t.important ? ' on' : ''}" data-action="toggle-star" aria-label="Wichtig" aria-pressed="${t.important}">${icon('star', t.important ? 'filled' : '')}</button>
  </li>`;
}

function emptyState(v, doneCount) {
  const texts = {
    myday: ['sun', 'Was steht heute an?', 'Tragen Sie hier Aufgaben für heute ein oder wählen Sie in einer Aufgabe „Zu Mein Tag hinzufügen“.'],
    important: ['star', 'Noch nichts als wichtig markiert', 'Tippen Sie bei einer Aufgabe auf den Stern, dann erscheint sie hier.'],
    planned: ['calendar', 'Nichts geplant', 'Aufgaben mit Fälligkeitsdatum erscheinen hier, sortiert nach Datum.'],
  };
  const [ic, title, text] = texts[v] ?? (doneCount
    ? ['check', 'Alles erledigt!', 'In dieser Liste ist nichts mehr offen.']
    : ['list', 'Noch keine Aufgaben', 'Oben eintippen und mit der Eingabetaste hinzufügen.']);
  return `<div class="empty">${icon(ic)}<p class="empty-title">${title}</p><p>${text}</p></div>`;
}

function renderDetail() {
  const t = route.task ? store.task(route.task) : null;
  document.body.classList.toggle('has-detail', !!t);
  if (!t) {
    els.detail.innerHTML = '';
    els.detail.dataset.id = '';
    return;
  }
  // Nicht neu zeichnen, während in Titel oder Notiz getippt wird
  const active = document.activeElement;
  if (els.detail.dataset.id === t.id && els.detail.contains(active) && active.matches('textarea, input[type="text"]')) {
    detailStale = true;
    return;
  }
  detailStale = false;
  els.detail.dataset.id = t.id;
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
      <div class="card title-card${t.done ? ' done' : ''}">
        <button class="check" data-action="toggle-done" aria-label="${t.done ? 'Als nicht erledigt markieren' : 'Als erledigt markieren'}" aria-pressed="${t.done}">${icon('check')}</button>
        <textarea class="title-input" data-field="title" rows="1" maxlength="500" aria-label="Titel der Aufgabe">${esc(t.title)}</textarea>
        <button class="star${t.important ? ' on' : ''}" data-action="toggle-star" aria-label="Wichtig" aria-pressed="${t.important}">${icon('star', t.important ? 'filled' : '')}</button>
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
      </div>

      <div class="card">
        <label class="row-btn select-row">${icon('list')}<span>Liste</span>
          <select data-field="listId" aria-label="Liste">${store.lists().map((l) => `<option value="${esc(l.id)}"${l.id === store.listIdOf(t) ? ' selected' : ''}>${esc(l.name)}</option>`).join('')}</select>
        </label>
      </div>

      ${attachmentsCard(t)}

      <div class="card">
        <textarea class="note-input" data-field="note" rows="4" placeholder="Notiz hinzufügen" aria-label="Notiz">${esc(t.note || '')}</textarea>
      </div>
    </div>
    <footer class="detail-foot">
      <span>Erstellt ${esc(formatDateTime(t.createdAt))}</span>
      <button class="icon-btn danger" data-action="delete-task" aria-label="Aufgabe löschen" title="Aufgabe löschen">${icon('trash')}</button>
    </footer>`;
  autosize(els.detail.querySelector('.title-input'));
  prefetchLinks(t);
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
              <span class="att-sub">${esc(formatSize(a.size))} · ${esc(formatShortDate(a.addedAt))}</span></span>
          </a>
          <button class="icon-btn att-del" data-action="delete-att" data-att="${esc(a.id)}" aria-label="Anhang ${esc(a.name)} löschen" title="Anhang löschen">${icon('close')}</button>
        </div>`;
}

function uploadRow(u) {
  return `<div class="att uploading${uploadIndeterminate(u) ? ' indet' : ''}" data-upload="${esc(u.id)}">
          <span class="att-main">
            <span class="att-badge kind-${fileKind(u.name, u.type)}">${esc(badgeText(u.name, u.type))}</span>
            <span class="att-text"><span class="att-name">${esc(u.name)}</span>
              <span class="att-sub"><span class="att-bar"><span class="att-bar-fill" style="width:${Math.round(u.progress * 100)}%"></span></span>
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

// ---------- Anhänge (Links zum Öffnen) ----------
// pCloud liefert pro Datei einen zeitlich begrenzten Link. Er wird beim Öffnen der Aufgabe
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
  if (!cloud.isConnected() || navigator.onLine === false) return;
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

function autosize(el) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = el.scrollHeight + 'px';
}

// ================= Aktionen =================

function toggleDone(id, button) {
  const t = store.task(id);
  if (!t) return;
  if (t.done) { store.updateTask(id, { done: false, doneAt: null }); return; }
  const row = button.closest('.task, .title-card');
  if (row?.classList.contains('completing')) return;
  row?.classList.add('completing');
  setTimeout(() => store.updateTask(id, { done: true, doneAt: Date.now() }), 180);
}

function deleteTaskWithUndo(id) {
  const t = store.deleteTask(id);
  if (!t) return;
  // Sofort ersetzen statt history.back(): das läuft zeitversetzt und könnte sich mit dem nächsten Tippen überschneiden
  if (route.task === id) location.replace(viewHref(route.view));
  toast(`„${trunc(t.title, 40)}“ gelöscht`, 'Rückgängig', () => store.restoreTask(t));
  // Nach Ablauf der Frist die Anhänge in pCloud löschen (der Abgleich stößt das Aufräumen an)
  if (t.attachments?.length) setTimeout(() => sync.sync('cleanup'), FILE_DELETE_GRACE_MS + 1000);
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
    title: 'pCloud-Verbindung nötig',
    text: `Anhänge werden in Ihrer pCloud gespeichert (Ordner ${cloud.attFolder}). Verbinden Sie die App dazu zuerst mit pCloud.`,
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
      if (!store.addAttachment(taskId, att)) {
        // Die Aufgabe wurde während des Hochladens gelöscht: Datei wieder entfernen
        store.queueFileDeletes([att.fileId]);
        sync.sync('cleanup');
      }
    } catch (e) {
      uploads.delete(u.id);
      toast(`„${trunc(u.name, 30)}“ wurde nicht hochgeladen. ${cloudErrorText(e)}`, null, null, 10000);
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
    const missing = e.code === 2009;
    box.querySelector('.att-dlg-msg').textContent = missing
      ? 'Diese Datei gibt es in pCloud nicht mehr.'
      : `Der Anhang lässt sich gerade nicht öffnen. ${cloudErrorText(e)}`;
    box.querySelector('.dlg-actions').innerHTML = missing
      ? `<button type="button" class="btn" data-dlg-close="">Schließen</button>
         <button type="button" class="btn danger" data-dlg-close="remove">Anhang entfernen</button>`
      : `<a class="btn btn-link" href="${esc(cloud.webUrl())}" target="_blank" rel="noopener noreferrer" data-dlg-close="">In pCloud öffnen</a>
         <button type="button" class="btn primary" data-dlg-close="">OK</button>`;
  }
  if ((await closed) === 'remove') store.removeAttachment(taskId, attId);
}

async function deleteAttachment(taskId, attId) {
  const att = findAttachment(taskId, attId);
  if (!att) return;
  const ok = await confirmDialog({
    title: 'Anhang löschen?',
    text: `„${att.name}“ wird aus der Aufgabe entfernt und in pCloud gelöscht.`,
    ok: 'Löschen',
    danger: true,
  });
  if (ok) store.removeAttachment(taskId, attId);
}

let cleaning = null;
/** Dateien gelöschter Anhänge in pCloud entfernen (nach jedem erfolgreichen Abgleich). */
function cleanupFiles() {
  if (cleaning) return;
  cleaning = processPendingDeletes(store, cloud)
    .catch((e) => console.warn('Aufräumen in pCloud fehlgeschlagen', e))
    .finally(() => { cleaning = null; });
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
  const items = [{ value: 'done', label: showing ? 'Erledigte Aufgaben ausblenden' : 'Erledigte Aufgaben anzeigen', icon: 'eye' }];
  if (isList) items.push({ value: 'rename', label: 'Liste umbenennen', icon: 'edit' });
  if (isList && v !== INBOX_ID) items.push({ value: 'delete', label: 'Liste löschen', icon: 'trash', danger: true });

  const choice = await sheetDialog(viewName(v), items);
  if (choice === 'done') {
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

function addTask(form) {
  const input = form.elements.taskTitle;
  const title = input.value.replace(/\s+/g, ' ').trim();
  if (!title) return;
  const v = route.view;
  const fields = { title, listId: SMART[v] ? INBOX_ID : v };
  if (v === 'myday') fields.myDay = today;
  if (v === 'important') fields.important = true;
  if (v === 'planned') fields.due = today;
  store.createTask(fields);
  input.value = '';
  form.classList.remove('has-text');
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
  } else if (field === 'due') {
    store.updateTask(id, { due: el.value || null });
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
      <p>${esc(text)}</p>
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
      ${items.map((i) => `<button type="button" class="sheet-item${i.danger ? ' danger' : ''}" data-dlg-close="${i.value}">${icon(i.icon)}<span>${esc(i.label)}</span></button>`).join('')}
      <button type="button" class="btn sheet-cancel" data-dlg-close="">Abbrechen</button>
    </div>`);
}

// ---------- Einstellungen ----------

function settingsHtml() {
  const s = sync.status;
  const connected = cloud.isConnected();
  const detected = cloud.detectedRegion();
  const region = cloud.regionSetting();
  const opt = (v, label) => `<option value="${v}"${region === v ? ' selected' : ''}>${label}</option>`;
  return `
  <div class="dlg settings">
    <header class="dlg-head">
      <h2>Einstellungen</h2>
      <button type="button" class="icon-btn" data-dlg-close="" aria-label="Schließen">${icon('close')}</button>
    </header>

    <section class="set-sec">
      <h3>${icon('cloud')}pCloud-Synchronisierung</h3>
      ${cloud.isConfigured() ? '' : '<p class="note-warn">Noch nicht eingerichtet: In der Datei <code>config.js</code> fehlt die Client-ID Ihrer pCloud-App (siehe Anleitung, Schritt 4).</p>'}
      ${connected ? `
        <p class="set-status state-${s.state}">${esc(syncText())}</p>
        <p class="set-error"${(s.state === 'error' || s.state === 'auth') && s.message ? '' : ' hidden'}>${esc(s.message)}</p>
        <dl class="kv">
          <dt>Konto</dt><dd>${esc(cloud.auth.email || '–')}</dd>
          <dt>Rechenzentrum</dt><dd>${esc(cloud.regionLabel())}</dd>
          <dt>Ordner</dt><dd>${esc(cloud.folder)}</dd>
        </dl>
        <label class="field">Rechenzentrum
          <select data-setting="region">
            ${opt('auto', `Automatisch${detected ? ` (erkannt: ${detected === 'eu' ? 'Europa' : 'USA'})` : ''}`)}
            ${opt('us', 'USA (api.pcloud.com)')}
            ${opt('eu', 'Europa (eapi.pcloud.com)')}
          </select>
        </label>
        <div class="btn-row">
          <button type="button" class="btn primary" data-action="sync-now">Jetzt synchronisieren</button>
          <button type="button" class="btn" data-action="self-test">Verbindung testen</button>
          ${s.state === 'auth' ? '<button type="button" class="btn" data-action="connect">Neu verbinden</button>' : ''}
          <button type="button" class="btn danger-text" data-action="disconnect">Trennen</button>
        </div>
        <div class="selftest"></div>
      ` : `
        <p>Ihre Aufgaben liegen im Moment nur auf diesem Gerät. Verbinden Sie die App mit pCloud, damit alle Geräte denselben Stand haben.</p>
        <div class="btn-row">
          <button type="button" class="btn primary" data-action="connect"${cloud.isConfigured() ? '' : ' disabled'}>Mit pCloud verbinden</button>
        </div>
      `}
    </section>

    <section class="set-sec">
      <h3>Einrichtung</h3>
      <p class="small">Weiterleitungs-URL (so in der pCloud-App eintragen):</p>
      <div class="copy-row"><code>${esc(cloud.redirectUri())}</code>
        <button type="button" class="btn small" data-action="copy" data-copy="${esc(cloud.redirectUri())}">Kopieren</button></div>
      <p class="small">Client-ID: ${cloud.isConfigured() ? `<code>${esc(cloud.clientId)}</code>` : '<em>fehlt</em>'}</p>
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

    <footer class="set-foot">Aufgaben ${APP_VERSION}</footer>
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
  try { cloud.login(); } catch (e) { toast(e.message, null, null, 8000); }
}

async function disconnect() {
  const ok = await confirmDialog({
    title: 'Verbindung zu pCloud trennen?',
    text: 'Ihre Aufgaben bleiben auf diesem Gerät und in pCloud erhalten, werden aber nicht mehr abgeglichen.',
    ok: 'Trennen',
    danger: true,
  });
  if (!ok) return;
  cloud.logout();
  linkCache.clear();
  sync.setStatus({ state: 'local', message: '' });
  renderSidebar();
  toast('Verbindung getrennt');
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
    <textarea class="code" rows="3" placeholder="Code hier einfügen (beginnt mit AUFG1.)"></textarea>
    <button type="button" class="btn primary small" data-action="apply-code">Übernehmen</button>`;
  els.dialog.querySelector('.code-box textarea').focus();
}

async function applyCode() {
  const text = els.dialog.querySelector('.code-box textarea')?.value || '';
  try {
    await cloud.importCode(text);
    toast('Mit pCloud verbunden');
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

  const el = target.closest('[data-action]');
  if (!el) return;
  const id = el.closest('[data-id]')?.dataset.id;
  switch (el.dataset.action) {
    case 'toggle-done': toggleDone(id, el); break;
    case 'toggle-star': { const t = store.task(id); if (t) store.updateTask(id, { important: !t.important }); break; }
    case 'toggle-myday': { const t = store.task(id); if (t) store.updateTask(id, { myDay: t.myDay === today ? null : today }); break; }
    case 'set-due': {
      const d = el.dataset.due;
      const due = d === 'today' ? today : d === 'tomorrow' ? addDays(today, 1) : d === 'nextweek' ? nextMonday(today) : null;
      store.updateTask(id, { due });
      break;
    }
    case 'delete-task': deleteTaskWithUndo(id); break;
    case 'add-att': pickFiles(id); break;
    case 'open-att': {
      const url = freshLink(el.dataset.file);
      if (url) { el.href = url; break; } // Link liegt bereit: der Browser öffnet ihn selbst (neuer Tab)
      e.preventDefault();
      openAttachment(id, el.dataset.att);
      break;
    }
    case 'delete-att': deleteAttachment(id, el.dataset.att); break;
    case 'toggle-show-done': ui.showDone[route.view] = !ui.showDone[route.view]; saveUi(); renderTaskList(); break;
    case 'back-home': goBack('#/'); break;
    case 'close-detail': goBack(viewHref(route.view)); break;
    case 'new-list': newList(); break;
    case 'view-menu': viewMenu(); break;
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
  if (!e.target.classList.contains('add-task')) return;
  e.preventDefault();
  addTask(e.target);
});

document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.name === 'taskTitle') t.form.classList.toggle('has-text', !!t.value.trim());
  if (t.classList.contains('title-input')) autosize(t);
  if (t.matches('#detail textarea[data-field]')) scheduleCommit(t);
});

document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.matches('#detail [data-field]')) commitField(t);
  if (t.matches('[data-setting="region"]')) {
    cloud.setRegion(t.value);
    rerenderSettings();
    sync.sync('region');
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.classList?.contains('title-input')) { e.preventDefault(); e.target.blur(); }
  if (e.key === 'Escape' && route.task && !els.dialog.open) goBack(viewHref(route.view));
});

els.detail.addEventListener('focusout', (e) => {
  if (e.target.matches('textarea[data-field]')) commitField(e.target);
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

function init() {
  const redirect = cloud.handleRedirect();

  store.addEventListener('change', (e) => {
    renderAll();
    if (e.detail.local) sync.schedule();
  });
  sync.addEventListener('status', () => {
    const el = els.sidebar.querySelector('.sync-status');
    if (el) el.outerHTML = syncStatusHtml();
    refreshSettingsStatus();
    if (sync.status.state === 'ok') cleanupFiles();
  });
  document.body.append(filePicker);
  filePicker.addEventListener('change', () => {
    const files = [...filePicker.files];
    filePicker.value = '';
    if (files.length && pickerTaskId) addFiles(pickerTaskId, files);
  });
  window.addEventListener('hashchange', (e) => {
    prevHash = new URL(e.oldURL).hash;
    onRoute();
  });
  wide.addEventListener('change', onRoute);
  onRoute();

  if (redirect?.ok) {
    toast('Mit pCloud verbunden – Ihre Aufgaben werden abgeglichen.');
    (redirect.needsRegion ? cloud.detectRegion() : cloud.refreshUserInfo())
      .catch(() => {})
      .finally(() => sync.sync('login'));
  } else {
    if (redirect?.error) toast(redirect.error, null, null, 12000);
    sync.sync('start');
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    checkDay();
    sync.sync('visible');
  });
  window.addEventListener('online', () => sync.sync('online'));
  setInterval(() => {
    checkDay();
    if (document.visibilityState === 'visible') sync.sync('poll');
  }, 60_000);

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch((err) => console.warn('Offline-Modus nicht verfügbar', err));
  }
}

init();
