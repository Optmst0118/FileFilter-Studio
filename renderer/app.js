'use strict';

const $ = (id) => document.getElementById(id);
const bridge = window.ff;
const titles = { inbox: '收件箱', recognition: '识别', activity: '归档记录', settings: '设置' };
const list = $('file-list');
const sheet = $('sheet');
const search = $('search');
const rowHeight = Number.parseInt(getComputedStyle(document.documentElement).getPropertyValue('--row-height'), 10);
const sortNames = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const initialSource = localStorage.getItem('ff-inbox-source') || '';
const state = {
  view: 'inbox',
  mode: localStorage.getItem('ff-inbox-view') === 'list' ? 'list' : 'flow',
  flowSelected: null,
  boardTargets: new Set(),
  flowFolder: null,
  flowDrawer: null,
  flowPending: false,
  source: initialSource,
  activityTab: 'records',
  openReceipt: null,
  receiptDetail: null,
  chart: { period: 'all', metric: 'bytes', time: null, folder: null, restored: false, limit: 60 },
  semanticFilter: 'all',
  snapshots: {},
  rows: [],
  archiveSelection: [],
  dueCount: 0,
  suggestionCount: 0,
  filtered: [],
  selected: null,
  selection: new Map(),
  selectionAnchor: null,
  rangeBase: null,
  filter: 'active',
  showSkipped: false,
  scanning: false,
  action: '',
  error: null,
};

let refreshRequested = false;
let refreshTask;
let listFrame = 0;
let lastWindow = '';
let lastInspector = '';
let noticeTimer;
let quickLookRequest;
let receiptRequest = 0;
let routingSnapshot;
let routingRows;
let routingGroup;
let routingScope;


function setHtml(el, value) {
  if (el.lastMarkup === value) return;
  el.lastMarkup = value;
  el.innerHTML = value;
}

function notify(message, error = false) {
  const notice = $('notice');
  clearTimeout(noticeTimer);
  notice.hidden = false;
  notice.classList.toggle('error', error);
  notice.textContent = message;
  noticeTimer = setTimeout(() => { notice.hidden = true; }, error ? 5200 : 2500);
}

function status() {
  const snapshot = state.snapshots[state.view];
  const busy = (sheet.open ? '' : state.action) || (state.scanning ? '正在扫描…' : '');
  const text = busy || state.error?.message
    || (state.view === 'inbox' && state.mode === 'list' && sourceDenied(snapshot)
      ? sourceOffline(snapshot) ? '监视位置离线' : '需要访问监视文件夹' : '');
  const label = $('status');
  if (label.textContent !== text) label.textContent = text;
  label.hidden = !text;
  label.title = text;
  $('diagnostics').hidden = !state.error;
  $('progress').hidden = !busy && !snapshot?.recognizing;
  if (!busy) $('progress').removeAttribute('value');
  const busyQueue = state.scanning || Boolean(state.action);
  document.querySelector('[data-action="refresh"]').disabled = busyQueue;
  $('assign-all').disabled = busyQueue || !state.suggestionCount;
  $('archive-matched-button').disabled = busyQueue || !state.archiveSelection.length;
}

let activeAction;
async function withAction(label, action) {
  if (state.action) { notify(state.action); return; }
  const token = activeAction = {};
  state.action = label;
  status();
  try { return await action(); }
  catch (err) { notify(err.message || '操作未完成', true); }
  finally {
    if (activeAction === token) {
      activeAction = null;
      state.action = '';
      status();
    }
  }
}

// Project individual edits over fresh snapshots until the main process confirms them.
// Other files stay interactive, but a second operation on the same file cannot race.
const editing = new Map();
let projectedInbox;
function inboxSnapshot() {
  const snap = state.snapshots.inbox;
  if (!snap || !editing.size) return snap;
  if (projectedInbox?.source === snap) return projectedInbox.value;
  const rows = [];
  for (const row of snap.rows) {
    const edit = editing.get(row.path);
    if (!edit || row.version !== edit.version) rows.push(row);
    else if (edit.folder) {
      const dest = edit.folder === row.origin ? null : edit.folder;
      rows.push({ ...row, dest, assigned: Boolean(dest), adopted: false, state: row.state === 'cloud' ? 'cloud' : 'pending',
        routeGroup: dest && (row.suggestion === dest || row.dest === dest ? row.routeGroup || dest : dest),
        dueState: null, archiveDest: null, suggestion: null, saving: true });
    }
  }
  projectedInbox = { source: snap, value: { ...snap, rows } };
  return projectedInbox.value;
}

async function editFile(row, folder, commit) {
  if (row.moving || row.saving || editing.has(row.path)) throw new Error('此文件正在处理');
  if (!row.version) {
    const result = await commit();
    await refresh();
    return result;
  }
  editing.set(row.path, { folder, version: row.version });
  projectedInbox = null;
  activeAction = null;
  state.action = '';
  try {
    if (state.view === 'inbox') renderInbox();
    return await commit();
  } finally {
    try { await refresh(); }
    finally {
      editing.delete(row.path);
      projectedInbox = null;
      if (state.view === 'inbox') renderInbox();
    }
  }
}

function updateArchiveAction() {
  const matched = state.archiveSelection.length;
  $('archive-matched-label').textContent = '一键归档' + (matched ? ' · ' + ui.integer(matched) : '');
}

function go(view) {
  if (!Object.hasOwn(titles, view)) return;
  if (view !== 'inbox') folderTree.hide();
  state.view = view;
  for (const name of Object.keys(titles)) $(name).hidden = name !== view;
  for (const button of document.querySelectorAll('[data-view]')) {
    if (button.dataset.view === view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  $('home-brand').hidden = view !== 'inbox';
  document.querySelector('.toolbar').hidden = view === 'settings';
  $('page-title').hidden = true;
  $('page-title').textContent = titles[view];
  $('activity-nav').hidden = view !== 'activity';
  syncMode();
  $('search-box').hidden = view !== 'inbox';
  $('assign-all').hidden = view !== 'inbox';
  $('archive-matched-button').hidden = view !== 'inbox';
  document.querySelector('[data-action="refresh"]').hidden = !['inbox', 'recognition'].includes(view);
  if (view === 'activity') renderActivity();
  else if (state.snapshots[view]) applySnapshot(view, state.snapshots[view]);
  else {
    if (view === 'inbox') renderInbox();
    if (view === 'recognition') setHtml($('recognition-summary'), '<div class="empty">' + ui.empty('scan', '正在读取识别结果…') + '</div>');
    if (view === 'activity') setHtml($('activity-body'), '<div class="empty">' + ui.empty('archive', '正在读取归档记录…') + '</div>');
    if (view === 'settings') setHtml($('settings-body'), '<div class="empty">' + ui.empty('settings', '正在读取设置…') + '</div>');
  }
  status();
  refresh();
}

function syncMode() {
  $('flow-mode').hidden = state.mode !== 'flow';
  $('list-mode').hidden = state.mode !== 'list';
  for (const button of document.querySelectorAll('[data-mode]')) {
    button.setAttribute('aria-pressed', String(button.dataset.mode === state.mode));
  }
  flow.setVisible(state.view === 'inbox' && state.mode === 'flow');
}

function setMode(mode) {
  if (mode !== 'flow' && mode !== 'list') return;
  state.mode = mode;
  if (mode !== 'flow') {
    folderTree.hide();
    state.flowDrawer = state.flowFolder = state.flowSelected = null;
    state.flowPending = false;
  }
  localStorage.setItem('ff-inbox-view', mode);
  syncMode();
  filterList();
}

function renderConsole(group, drawerFolder) {
  const watch = state.snapshots.inbox?.watch || [];
  const folder = group ? state.flowFolder : null;
  const pending = group && !folder && state.flowPending;
  let rows = state.filtered;
  if (folder) {
    const files = new Set(group.list.find(item => item.path === folder)?.rows || []);
    rows = rows.filter(row => files.has(row));
  }
  else if (pending) {
    const paths = new Set(group.pending.map((row) => row.path));
    rows = rows.filter((row) => paths.has(row.path));
  }
  if (group && state.flowSelected && !rows.some((row) => row.path === state.flowSelected)
      && !drawerFolder?.rows.some((row) => row.path === state.flowSelected)) state.flowSelected = null;
  hardware.render({ filter: state.filter,
    screen: { rows, file: group ? null : selectedRow(), selected: group ? state.flowSelected : null,
      name: folder ? ui.leaf(folder) : pending ? '待分配' : group && watch.length > 1
        ? (state.source ? flow.sourceLabel(state.source, watch) : '全部来源') : '',
      path: folder, interactive: Boolean(group) } });
}

function renderFlow({ immediate = false, revealRoute = false } = {}) {
  // Keep the native drag source and its drop targets mounted during a rescan.
  if ($('flow-mode').classList.contains('dragging')) return;
  const snap = inboxSnapshot();
  const watch = snap?.watch || [];
  const multi = watch.length > 1;
  const denied = snap?.deniedWatches || [];
  const offline = snap?.offlineWatches || [];
  const message = $('flow-message');
  const unavailable = !multi && sourceDenied(snap) && !state.filtered.length;
  const pendingLoad = !snap?.scannedAt && !snap?.partial;
  const cloudFolder = watch.find((path) => path.includes('/Mobile Documents/com~apple~CloudDocs'));
  message.hidden = !unavailable && !pendingLoad;
  $('flow-stage').classList.toggle('has-message', !message.hidden);
  if (unavailable) setHtml(message, offline.length
    ? ui.empty('folder', '监视位置离线', ui.button('refresh', '重新扫描'))
    : cloudFolder ? ui.empty('cloud', '无法读取 iCloud 文件夹', ui.button('download-cloud', '下载到本地', { icon: 'cloud', value: cloudFolder }))
    : ui.empty('lock', '无法访问监视文件夹', ui.button('privacy', '打开系统设置…')));
  else if (pendingLoad) setHtml(message, state.error
    ? ui.empty('warning', state.error.message, ui.button('refresh', '重试'))
    : ui.empty('scan', '正在读取文件…'));
  $('flow-info').closest('.flow-heading').hidden = !message.hidden;
  if (!routingGroup || routingSnapshot !== snap) {
    routingSnapshot = snap;
    const targets = new Set(state.boardTargets);
    if (state.flowFolder) targets.add(state.flowFolder);
    routingGroup = flow.collect(snap?.rows || [], watch, targets);
  }
  if (state.source && routingRows !== state.rows) {
    routingRows = state.rows;
    routingScope = flow.collect(routingRows, watch);
  }
  const group = routingGroup;
  const scope = state.source ? routingScope : group;
  if (state.flowFolder && !group.list.some((folder) => folder.path === state.flowFolder)) state.flowFolder = null;
  const destination = message.hidden && group.list.find((folder) => folder.path === state.flowDrawer);
  const drawerFolder = destination ? {
    path: destination.path,
    rows: scope.list.find((folder) => folder.path === destination.path)?.rows || [],
  } : message.hidden && state.flowDrawer === 'pending' ? {
    path: 'pending', rows: scope.pending, scope: state.source ? flow.sourceLabel(state.source, watch) : '全部来源',
  } : null;
  if (!drawerFolder) state.flowDrawer = null;
  flow.render({ group, watch, source: state.source, pending: scope.pending.length, denied, offline,
    selectedFolder: state.flowFolder, drawer: state.flowDrawer,
    showPending: state.flowPending }, { immediate });
  renderConsole(scope, drawerFolder);
  hardware.renderDrawer(drawerFolder, state.flowSelected, multi && !state.source ? watch : []);
  const file = state.flowSelected && flowRow();
  const route = file && scope.list.find((folder) => folder.path === file.routeGroup
    && folder.rows.includes(file));
  const path = route?.path || (file && scope.pending.includes(file) ? 'pending' : null);
  flow.selectRoute(path ? { path, origin: file.origin } : null, {
    reveal: revealRoute, source: state.source, target: state.flowFolder || (state.flowPending ? 'pending' : null),
  });
}

function setFlowDrawer(path) {
  const previous = state.flowDrawer;
  if (path) changeSource('', { target: path, drawer: path });
  else {
    state.flowDrawer = null;
    folderTree.hide();
    renderFlow();
  }
  if (state.flowDrawer) {
    $('flow-file-drawer').querySelector('[data-action="flow-close-files"]').focus({ preventScroll: true });
  } else if (previous) {
    $('flow-stage').querySelector('[data-action="flow-drawer"][data-value="' + CSS.escape(previous) + '"]')
      ?.focus({ preventScroll: true });
  }
}

function applySnapshot(view, data) {
  if (view === 'inbox') renderInbox();
  if (view === 'recognition') {
    const results = ui.recognition(data);
    setHtml($('recognition-summary'), results.summary);
    setHtml($('recognition-channels'), results.channels);
    renderSemantic(data);
    const library = $('course-library');
    const open = new Set([...library.querySelectorAll('details[open]')].map((el) => el.dataset.course));
    setHtml(library, ui.courseLibrary(data));
    for (const row of library.querySelectorAll('details')) row.open = open.has(row.dataset.course);
  }
  if (view === 'activity') renderActivity();
  if (view === 'settings') renderSettings(data);
  status();
}

function refresh() {
  if (!bridge || (document.hidden && state.view !== 'inbox' && !editing.size)) return Promise.resolve();
  refreshRequested = true;
  if (!refreshTask) {
    refreshTask = (async () => {
      while (refreshRequested && (!document.hidden || state.view === 'inbox' || editing.size)) {
        refreshRequested = false;
        const view = state.view;
        try {
          const key = view === 'activity' && state.activityTab === 'stats' ? 'archive-stats' : view;
          const data = await bridge.snapshot(key);
          state.snapshots[key] = data;
          if (view !== state.view || (view === 'activity' && key !== (state.activityTab === 'stats' ? 'archive-stats' : 'activity'))) continue;
          state.error = data.background_error;
          applySnapshot(view, data);
        } catch (err) {
          state.error = { message: err.message || '无法读取界面数据' };
          status();
        }
      }
    })().finally(() => { refreshTask = null; });
  }
  return refreshTask;
}

function renderActivity() {
  const nav = $('activity-nav');
  const segment = document.activeElement.closest('.glass-segments button');
  setHtml(nav, insights.tabs(state.activityTab));
  const snapshot = state.snapshots[state.activityTab === 'stats' ? 'archive-stats' : 'activity'];
  const body = $('activity-body');
  const previous = body.querySelector('.archive-heatmap');
  const focusedReceipt = body.contains(document.activeElement) && document.activeElement.matches('.receipt-disclosure')
    ? document.activeElement.dataset.value : null;
  const focusedDay = previous?.contains(document.activeElement) ? document.activeElement.dataset.value : null;
  setHtml(body, snapshot
    ? state.activityTab === 'stats' ? insights.chartStats(snapshot.history, state.chart)
      : insights.records(snapshot, state.chart.period, state.openReceipt, state.receiptDetail)
    : '<div class="empty">' + ui.empty('archive', '正在读取归档记录…') + '</div>');
  const calendar = body.querySelector('.archive-heatmap');
  if (calendar && calendar !== previous) {
    const sameRange = previous?.dataset.period === state.chart.period;
    calendar.dataset.period = state.chart.period;
    calendar.scrollLeft = sameRange ? previous.scrollLeft : calendar.scrollWidth;
    if (focusedDay) calendar.querySelector('[data-value="' + CSS.escape(focusedDay) + '"]')?.focus({ preventScroll: true });
  }
  if (segment && !segment.isConnected) {
    const { action, value } = segment.dataset;
    $('activity').closest('.main').querySelector('.glass-segments button[data-action="' + CSS.escape(action)
      + '"][data-value="' + CSS.escape(value) + '"]')?.focus({ preventScroll: true });
  }
  if (focusedReceipt) body.querySelector('.receipt-disclosure[data-value="' + CSS.escape(focusedReceipt) + '"]')
    ?.focus({ preventScroll: true });
}

async function loadReceipt(file) {
  const request = ++receiptRequest;
  state.openReceipt = file;
  state.receiptDetail = null;
  renderActivity();
  if (!file) return;
  const result = await bridge.receiptDetail(file).catch((error) => ({ error: error.message }));
  if (request !== receiptRequest) return;
  state.receiptDetail = result;
  if (state.view === 'activity') renderActivity();
}

function renderSemantic(data = state.snapshots.recognition) {
  if (!data) return;
  const section = $('semantic-insights');
  const open = new Set([...section.querySelectorAll('details[open]')].map((el) => el.dataset.insightKey));
  setHtml(section, insights.semanticOverview(data, state.semanticFilter));
  for (const details of section.querySelectorAll('details')) details.open = open.has(details.dataset.insightKey);
}

function sourceDenied(snapshot) {
  const denied = snapshot?.deniedWatches || [];
  return state.source ? denied.includes(state.source) : denied.length > 0 && denied.length === snapshot.watch.length;
}

function sourceOffline(snapshot) {
  const offline = snapshot?.offlineWatches || [];
  return state.source ? offline.includes(state.source) : offline.length > 0 && offline.length === snapshot.watch.length;
}

function renderSettings(data) {
  setHtml($('settings-body'), ui.settings(data, window.ffTheme.get().source));
}

function pending(row) {
  return row.state !== 'skipped' && row.state !== 'held' && !row.assigned && !row.adopted;
}

function due(row) {
  return ['due', 'due_bin'].includes(row.dueState || row.state);
}

function selectedFiles() {
  return state.filtered.filter((row) => state.selection.has(row.path));
}

function batchSelection() {
  return state.mode === 'list' && state.selection.size > 1 ? selectedFiles() : null;
}

function updateInboxActions() {
  const rows = batchSelection() || state.rows;
  state.archiveSelection = rows.filter((row) => row.archiveDest)
    .map((row) => ({ path: row.path, dest: row.archiveDest, version: row.version }));
  state.suggestionCount = rows.filter((row) => !['skipped', 'held'].includes(row.state)
    && !row.saving && !row.moving && !row.assigned && row.suggestion).length;
  $('assign-all').title = state.suggestionCount ? '手动采纳 ' + ui.integer(state.suggestionCount) + ' 项建议' : '手动采纳建议';
  updateArchiveAction();
}

function renderInbox() {
  const snap = inboxSnapshot();
  const sources = snap?.watch || [];
  if (snap && !sources.includes(state.source)) state.source = '';
  const picker = $('watch-source');
  setHtml(picker, '<option value="">全部来源</option>' + sources.map((source) =>
    '<option value="' + ui.esc(source) + '" title="' + ui.esc(ui.shortPath(source)) + '">'
    + ui.esc(flow.sourceLabel(source, sources)) + '</option>').join(''));
  picker.value = state.source;
  $('source-control').hidden = sources.length < 2;
  state.rows = (snap?.rows || []).filter((r) => !state.source || r.origin === state.source)
    .sort((a, b) => sortNames.compare(a.name, b.name));
  const active = state.rows.filter((row) => row.state !== 'skipped');
  state.dueCount = active.filter(due).length;
  const filters = $('filters');
  filters.querySelector('[data-filter="active"]').title = '全部 ' + ui.integer(active.length) + ' 项';
  filters.querySelector('[data-filter="pending"]').title = '待整理 ' + ui.integer(active.filter(pending).length) + ' 项';
  filters.querySelector('[data-filter="due"]').title = '已到期 ' + ui.integer(state.dueCount) + ' 项';
  $('show-skipped').hidden = active.length === state.rows.length;
  $('show-skipped').setAttribute('aria-pressed', String(state.showSkipped));
  filterList();
}

function filterList({ reset = false } = {}) {
  const query = search.value.trim().toLocaleLowerCase();
  state.filtered = state.rows.filter((row) => {
    if (row.state === 'skipped' && !(state.showSkipped && state.filter === 'active')) return false;
    if (state.filter === 'pending' && !pending(row)) return false;
    if (state.filter === 'due' && !due(row)) return false;
    return !query || row.name.toLocaleLowerCase().includes(query);
  });
  if (reset) list.scrollTop = 0;
  const available = new Map(state.filtered.map((row) => [row.path, row.identity]));
  for (const selected of [state.selection, state.rangeBase]) {
    if (!selected) continue;
    for (const [path, identity] of selected) {
      if (!available.has(path) || available.get(path) !== identity) selected.delete(path);
    }
  }
  if (reset || !available.has(state.selectionAnchor)) state.rangeBase = null;
  if (!available.has(state.selected)) {
    const first = state.filtered.find((row) => state.selection.has(row.path)) || state.filtered[0];
    state.selected = first?.path || null;
    if (first) state.selection.set(first.path, first.identity);
  }
  if (!available.has(state.selectionAnchor)) state.selectionAnchor = state.selected;
  updateInboxActions();
  const snap = inboxSnapshot();
  const empty = $('list-empty');
  const emptyState = state.filtered.length === 0;
  list.hidden = emptyState;
  empty.hidden = !emptyState;
  if (emptyState) {
    const denied = sourceDenied(snap);
    if (denied) setHtml(empty, sourceOffline(snap)
      ? ui.empty('folder', '监视位置离线', ui.button('refresh', '重新扫描'))
      : ui.empty('lock', '无法访问监视文件夹', ui.button('privacy', '打开系统设置…')));
    else if (!snap?.scannedAt && !state.error) setHtml(empty, ui.empty('scan', '正在读取文件…'));
    else if (state.error && !snap?.scannedAt) setHtml(empty, ui.empty('warning', state.error.message, ui.button('refresh', '重试')));
    else if (query) setHtml(empty, ui.empty('search', '没有匹配的文件', ui.button('clear-search', '清除搜索')));
    else {
      const names = { active: '收件箱是空的', pending: '没有待整理的文件', due: '没有到期文件' };
      setHtml(empty, ui.empty(state.filter === 'due' ? 'clock' : 'inbox', names[state.filter]));
    }
  }
  if (state.mode === 'flow') renderFlow();
  else {
    renderVisibleRows();
    renderInspector();
  }
  status();
}

function renderVisibleRows() {
  if (state.view !== 'inbox' || state.mode !== 'list') return;
  const count = state.filtered.length;
  $('list-height').style.height = count * rowHeight + 'px';
  const start = Math.max(0, Math.floor(list.scrollTop / rowHeight) - 5);
  const end = Math.min(count, start + Math.ceil(list.clientHeight / rowHeight) + 12);
  const rows = state.filtered.slice(start, end);
  const key = JSON.stringify([start, count, rows.map((r) => [
    r.path, r.state, r.dest, r.suggestion, r.note, r.size, r.moving, ui.fileStatus(r)[0],
  ])]);
  const container = $('file-rows');
  if (key !== lastWindow) {
    lastWindow = key;
    container.style.transform = 'translateY(' + start * rowHeight + 'px)';
    container.innerHTML = rows.map((r, offset) => ui.fileRow(r, start + offset, state.selection.has(r.path))).join('');
    thumbnails.observe(container);
    for (const row of container.children) row.setAttribute('aria-setsize', count);
  }
  let activeId = '';
  for (const row of container.children) {
    row.setAttribute('aria-selected', String(state.selection.has(row.dataset.path)));
    row.toggleAttribute('data-active', row.dataset.path === state.selected);
    if (row.dataset.path === state.selected) activeId = row.id;
  }
  if (activeId) list.setAttribute('aria-activedescendant', activeId);
  else list.removeAttribute('aria-activedescendant');
}

function queueVisibleRows() {
  if (!listFrame && state.view === 'inbox' && state.mode === 'list') {
    listFrame = requestAnimationFrame(() => {
      listFrame = 0;
      renderVisibleRows();
    });
  }
}

function selectedRow() {
  return state.filtered.find((row) => row.path === state.selected && state.selection.has(row.path))
    || state.filtered.find((row) => state.selection.has(row.path));
}

function selectionChanged() {
  updateInboxActions();
  renderVisibleRows();
  renderInspector();
  status();
}

function select(row, { shiftKey = false, metaKey = false } = {}) {
  if (!row) return;
  if (shiftKey) {
    const anchor = state.filtered.findIndex((item) => item.path === (state.selectionAnchor || state.selected));
    const index = state.filtered.indexOf(row);
    if (!state.rangeBase) state.rangeBase = metaKey ? new Map(state.selection) : new Map();
    const start = anchor < 0 ? index : anchor;
    state.selection = new Map(state.rangeBase);
    for (const item of state.filtered.slice(Math.min(start, index), Math.max(start, index) + 1)) {
      state.selection.set(item.path, item.identity);
    }
  } else {
    state.selectionAnchor = row.path;
    state.rangeBase = null;
    if (!metaKey) state.selection.clear();
    if (metaKey && state.selection.has(row.path)) state.selection.delete(row.path);
    else state.selection.set(row.path, row.identity);
  }
  state.selected = row.path;
  selectionChanged();
}

function renderInspector() {
  const selected = state.selection.size > 1 ? selectedFiles() : [];
  const active = selectedRow();
  const row = active && state.selection.has(active.path) ? active : selected[0]
    || state.filtered.find((item) => state.selection.has(item.path));
  renderConsole();
  const recent = state.snapshots.inbox?.recentTargets || [];
  const key = JSON.stringify([row && [row.path, row.version, row.state, row.dest, row.suggestion, row.source, row.due, row.note, row.moving],
    selected.map((item) => [item.path, item.version, item.state]), recent]);
  if (key === lastInspector) return;
  lastInspector = key;
  const inspector = $('inspector');
  inspector.scrollTop = 0;
  setHtml(inspector, selected.length > 1 ? ui.inspectorStack(selected, row) : ui.inspector(row, recent));
  if (selected.length > 1) thumbnails.observe(inspector);
  else if (row && !row.isDir && row.state !== 'cloud') fillPreview(row, $('media-preview'));
}

async function fillPreview(row, container, { showUnavailable = false } = {}) {
  if (!container) return;
  const showMessage = (message) => {
    const label = document.createElement('span');
    label.className = 'preview-message';
    label.textContent = message;
    container.replaceChildren(label);
  };
  const unavailable = () => {
    if (showUnavailable) showMessage('可在快速查看中尝试打开此文件');
    else container.hidden = true;
  };
  const loading = setTimeout(() => {
    if (!container.isConnected) return;
    container.hidden = false;
    showMessage('正在载入预览…');
  }, 180);
  try {
    const data = await bridge.preview(row.path);
    if (!container.isConnected) return;
    if (!data) { unavailable(); return; }
    const tag = { image: 'img', text: 'pre', video: 'video', audio: 'audio' }[data.kind];
    if (!tag) { unavailable(); return; }
    const content = document.createElement(tag);
    container.dataset.previewKind = data.kind;
    if (data.kind === 'text') content.textContent = data.value;
    else {
      if (data.kind === 'image') content.alt = '';
      else {
        content.controls = true;
        content.preload = 'metadata';
        content.setAttribute('aria-label', row.name);
      }
      content.addEventListener('error', unavailable, { once: true });
      content.src = data.value;
    }
    container.replaceChildren(content);
    container.hidden = false;
  } catch (_) {
    if (container.isConnected) unavailable();
  } finally {
    clearTimeout(loading);
  }
}

async function quickLook(row) {
  if (!row || row.isDir) return;
  const { view, mode } = state;
  if (quickLookRequest?.path === row.path && quickLookRequest.mode === mode) return;
  const request = { path: row.path, mode };
  quickLookRequest = request;
  const current = () => quickLookRequest === request && state.view === view && state.mode === mode
    && (mode === 'flow' ? state.flowSelected : state.selected) === row.path && !sheet.open;
  try {
    const version = row.state === 'cloud' ? await bridge.prepareCloudPreview({ file: row.path, version: row.version }) : null;
    if (row.state !== 'cloud' || current()) await bridge.quickLook(row.path, version);
  } catch (error) {
    if (current()) notify(error.message, true);
  } finally {
    if (quickLookRequest === request) quickLookRequest = null;
  }
}

async function showFilePreview(row) {
  if (!row || sheet.open) return;
  if (row.state === 'cloud') return quickLook(row);
  if (row.isDir) return bridge.openPath(row.path);
  const choice = choose(row.name, '<div class="preview-media preview-sheet-media" id="sheet-media-preview" aria-label="文件预览"></div>',
    [{ label: '打开文件', value: 'open' }, { label: '快速查看', value: 'quick-look', primary: true }]);
  fillPreview(row, $('sheet-media-preview'), { showUnavailable: true });
  const action = await choice;
  if (action === 'quick-look') await bridge.quickLook(row.path);
  if (action === 'open') await bridge.openPath(row.path);
}

function choose(title, body, actions, { dismiss = true } = {}) {
  if (sheet.open) return Promise.resolve(null);
  const buttons = actions.map(({ label, value, primary, danger, disabled }) =>
    '<button type="button" class="button ' + (primary ? 'primary ' : '') + (danger ? 'danger' : '')
    + '" data-choice="' + ui.esc(value) + '"' + (disabled ? ' disabled' : '') + '>' + ui.esc(label) + '</button>').join('');
  sheet.innerHTML = '<div class="sheet-frame"><header class="sheet-heading"><h2 id="sheet-title">' + ui.esc(title)
    + '</h2><button type="button" class="icon-button small" aria-label="关闭" data-choice="">'
    + ui.glyph('close') + '</button></header><div class="sheet-body">' + body + '</div>'
    + (actions.length ? '<footer class="sheet-footer">' + buttons + '</footer>' : '') + '</div>';
  sheet.returnValue = '';
  return new Promise((resolve) => {
    sheet.addEventListener('close', () => {
      const value = sheet.returnValue || null;
      sheet.replaceChildren();
      status();
      resolve(value);
    }, { once: true });
    sheet.showModal();
    status();
    if (dismiss) sheet.querySelector('.sheet-heading button').focus();
  });
}

const cancel = { label: '取消', value: '' };
const confirm = (label, options = {}) => ({ label, value: 'confirm', primary: true, ...options });

async function pickFolder(row) {
  const groups = await bridge.groups();
  const known = [...new Set([
    row.suggestion,
    ...(state.snapshots.inbox?.recentTargets || []).map((target) => target.path),
    ...groups.flatMap((group) => group.dirs),
  ].filter(Boolean))].slice(0, 18);
  if (!known.length) return bridge.pickDir();
  const folders = known.map((folder, index) => '<button type="button" data-choice="folder-' + index
    + '" title="' + ui.esc(ui.shortPath(folder)) + '" data-folder-context="' + ui.esc(folder) + '">' + ui.glyph('folder')
    + '<span>' + ui.esc(ui.leaf(folder)) + '</span></button>').join('');
  const selection = await choose('选择文件夹', '<div class="folder-list">' + folders + '</div>',
    [cancel, { label: '其他位置…', value: 'finder', primary: true }]);
  if (selection === 'finder') return bridge.pickDir();
  return selection?.startsWith('folder-') ? known[Number(selection.slice(7))] : null;
}

// Assigning changes the file route only. The user controls which folder the console shows.
async function assign(row, folder, useSuggestion = false) {
  if (!row || !folder) return;
  const payload = { path: row.path, dest: folder, version: row.version };
  const result = await editFile(row, folder, () =>
    useSuggestion ? bridge.acceptSuggestion(payload) : bridge.assign(payload));
  if (state.mode !== 'flow') notify(result.status === 'assigned' ? '已指定归档去向' : '已取消指定');
  return result;
}

async function previewArchive() {
  const { token, items } = await bridge.archivePreview(state.source);
  try {
    if (!items.length) { notify('没有到期文件'); return; }
    const ready = items.filter((item) => item.status !== 'blocked').length;
    const choice = await choose('预览归档 · ' + items.length + ' 项', ui.archive(items),
      [cancel, confirm('归档 ' + ready + ' 项', { disabled: !ready })]);
    if (choice !== 'confirm') return;
    const result = await bridge.archiveConfirm(token);
    await refresh();
    notify('已归档 ' + result.count + ' 项' + (result.failed ? ' · ' + result.failed + ' 项未完成' : ''), Boolean(result.failed));
  } finally {
    await bridge.archiveCancel(token);
  }
}

async function archiveMatched() {
  const expected = state.archiveSelection;
  if (!expected.length) return;
  try {
    const result = await bridge.archiveMatched(expected);
    const summary = '已归档 ' + result.count + ' 项' + (result.failed ? ' · ' + result.failed + ' 项未完成' : '');
    notify(summary + (result.reason ? ' · ' + result.reason : ''), Boolean(result.failed));
  } finally {
    await refresh();
  }
}

async function showEvidence(row) {
  const data = await bridge.explain(row.path);
  if (!data) { notify('暂无识别结果'); return; }
  await choose('识别依据', '<p class="sheet-caption"><strong>' + ui.esc(row.name) + '</strong></p>' + ui.evidence(data), []);
}

async function maintenance() {
  const found = await bridge.maintenance(false);
  const total = found.dsstore.length + found.empties.length;
  const body = '<div class="group"><div class="setting-row"><strong>系统缓存</strong><span>'
    + found.dsstore.length + ' 项</span></div><div class="setting-row"><strong>空文件夹</strong><span>'
    + found.empties.length + ' 项</span></div></div>';
  if (await choose('目录维护', body, [cancel, confirm('移到废纸篓', { danger: true, disabled: !total })]) !== 'confirm') return;
  const out = await bridge.maintenance(true);
  notify('已移到废纸篓 ' + out.count + ' 项', Boolean(out.failed));
}

async function saveNumber(id, key) {
  const input = $(id);
  if (!input || !input.value || !input.checkValidity()) {
    input?.reportValidity();
    return;
  }
  await bridge.saveSetting({ [key]: Number(input.value) });
  await refresh();
  notify('已保存');
}

async function trashFile(row, { direct = false } = {}) {
  if (!row) return;
  if (!direct) {
    const choice = await choose('移到废纸篓？', '<p class="sheet-caption">' + ui.esc(row.name) + '</p>',
      [cancel, confirm('移到废纸篓', { danger: true })]);
    if (choice !== 'confirm') return;
  }
  const result = await editFile(row, null, () => bridge.trash([row.path], row.version));
  notify(result.count ? '已移到废纸篓' : '未能移到废纸篓', !result.count);
}

function flowRow(path = state.flowSelected) {
  return state.rows.find((row) => row.path === path);
}

function openInList(path) {
  if (!flowRow(path)) return;
  state.selected = path;
  state.selection.clear();
  const row = flowRow(path);
  state.selection.set(path, row.identity);
  setMode('list');
  const index = state.filtered.findIndex((row) => row.path === path);
  if (index >= 0) {
    list.scrollTop = Math.max(0, index * rowHeight - rowHeight * 2);
    renderVisibleRows();
    renderInspector();
  }
}

async function createFolder(row) {
  const parent = await bridge.pickDir();
  if (!parent) return;
  const name = await new Promise((resolve) => {
    const selection = choose('新建文件夹', '<p class="sheet-caption">' + ui.esc(ui.shortPath(parent))
      + '</p><input id="folder-name" class="flow-folder-field" placeholder="名称" aria-label="文件夹名称" maxlength="100">',
      [cancel, confirm('新建')], { dismiss: false });
    const input = $('folder-name');
    input?.focus();
    input?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && input.value.trim()) sheet.close('confirm');
    });
    let current = '';
    input?.addEventListener('input', () => { current = input.value.trim(); });
    selection.then((choice) => resolve(choice === 'confirm' ? current : ''));
  });
  if (!name) return;
  const folder = await bridge.mkdir({ parent, name });
  await assign(row, folder);
}

function withFlowFile(label, callback) {
  const row = flowRow();
  if (!row) { notify('请先选择或拖入一个文件'); return; }
  return withAction(label, () => callback(row));
}

function downloadCloud(path) {
  return withAction('正在请求 iCloud 下载…', async () => {
    await bridge.downloadCloud(path);
    notify('已请求下载到本地');
  });
}

async function moveCloudFile(row, folder) {
  if (!folder || row.moving) return;
  notify('正在下载并移动…');
  try {
    await bridge.moveCloudFile({ file: row.path, folder, version: row.version });
    notify('已移到「' + ui.leaf(folder) + '」');
  } catch (error) { notify(error.message, true); }
}

async function showFolderMenu(target, x, y) {
  const origin = target.hasAttribute('data-folder-origin');
  const folder = target.dataset.folderContext;
  const selected = state.mode === 'flow' ? flowRow() : selectedRow();
  const picked = await bridge.folderContext({ folder, origin,
    related: state.view === 'inbox' && !sheet.open, selected: selected?.path, x, y });
  if (!picked) return;
  if (picked.action === 'download') return downloadCloud(picked.target);
  if (picked.action === 'show-files') {
    if (state.mode !== 'flow') setMode('flow');
    setFlowDrawer(picked.target);
  }
  if (!selected) return;
  if (picked.action === 'assign') return withAction('正在保存去向…', () => assign(selected, picked.target));
  if (picked.action === 'create') return withAction('正在新建文件夹…', () => createFolder(selected));
  if (picked.action === 'choose') return withAction('正在选择去向…', async () => assign(selected, await bridge.pickDir()));
}

async function handle(action, control) {
  const row = selectedRow();
  const value = control?.dataset.value;
  switch (action) {
    case 'download-cloud': return downloadCloud(value);
    case 'move-cloud-picker':
      if (row?.state === 'cloud' || row?.cloudFolder) return moveCloudFile(row, await bridge.pickDir());
      return;
    case 'activity-tab':
      state.activityTab = value;
      renderActivity();
      return refresh();
    case 'stats-period':
      Object.assign(state.chart, { period: value, time: null, limit: 60 });
      return renderActivity();
    case 'stats-metric':
      state.chart.metric = value;
      return renderActivity();
    case 'stats-time':
    case 'stats-folder': {
      const key = action === 'stats-time' ? 'time' : 'folder';
      state.chart[key] = state.chart[key] === value ? null : value;
      state.chart.limit = 60;
      return renderActivity();
    }
    case 'stats-clear':
      Object.assign(state.chart, { time: null, folder: null, limit: 60 });
      return renderActivity();
    case 'stats-more':
      state.chart.limit += 60;
      return renderActivity();
    case 'semantic-filter':
      state.semanticFilter = value;
      return renderSemantic();
    case 'analysis-file':
      return withAction('正在读取识别依据…', () => showEvidence({ path: value, name: ui.leaf(value) }));
    case 'watch-add':
      return withAction('正在添加监视位置…', async () => {
        const result = await bridge.addWatch();
        await refresh();
        if (result.count) notify('已添加 ' + result.count + ' 个监视位置');
      });
    case 'watch-remove':
      return withAction('正在更新监视位置…', async () => {
        await bridge.removeWatch(value);
        if (state.source === value) changeSource('');
        await refresh();
        notify('已移除监视位置');
      });
    case 'flow-all-sources':
    case 'flow-source': return changeSource('');
    case 'flow-select-source': return changeSource(state.source === value ? '' : value);
    case 'flow-pending': return changeSource('', { target: state.flowPending ? null : 'pending' });
    case 'flow-target': return changeSource('', { target: state.flowFolder === value ? null : value });
    case 'flow-drawer':
      return setFlowDrawer(state.flowDrawer === value ? null : value);
    case 'flow-close-files':
      return setFlowDrawer(null);
    case 'flow-open-folder':
      if (state.flowDrawer && state.flowDrawer !== 'pending') return bridge.openPath(state.flowDrawer);
      return;
    case 'screen-file':
      if (state.mode === 'list') return openInList(value);
      state.flowSelected = value;
      renderFlow({ revealRoute: true });
      control.focus({ preventScroll: true });
      return;
    case 'screen-more':
      return hardware.more();
    case 'flow-deeper':
      return folderTree.deeper(value);
    case 'flow-up':
      return folderTree.up();
    case 'flow-close-tree':
      return folderTree.hide({ focus: true });
    case 'flow-subfolder':
      folderTree.hide();
      return withFlowFile('正在保存去向…', (item) => assign(item, value));
    case 'flow-preview':
      return showFilePreview(flowRow(value));
    case 'frequent':
      return folderTree.frequent();
    case 'board-add':
    case 'board-remove':
      folderTree.hide();
      if (action === 'board-add') state.boardTargets.add(value);
      else {
        state.boardTargets.delete(value);
        if (state.flowFolder === value) state.flowFolder = state.flowDrawer = null;
      }
      routingGroup = null;
      renderFlow({ immediate: true });
      if (action === 'board-add') flow.revealTarget(value);
      return;
    case 'flow-pick':
      return withFlowFile('正在选择去向…', async (file) => assign(file, await bridge.pickDir()));
    case 'flow-create':
      return withFlowFile('正在新建文件夹…', createFolder);
    case 'flow-trash':
      return withFlowFile('正在准备移动…', trashFile);
    case 'refresh':
      return withAction('正在扫描…', async () => { await bridge.rescan(); await refresh(); });
    case 'archive-matched':
      return withAction('正在归档已匹配文件…', archiveMatched);
    case 'assign-all':
      return withAction('正在采纳建议…', async () => {
        const selected = batchSelection()?.map(({ path, version }) => ({ path, version }));
        const out = await bridge.assignAll(state.source, selected);
        await refresh();
        notify('已采纳 ' + out.ok + ' 项建议' + (out.failed.length ? ' · ' + out.failed.length + ' 项未完成' : ''), Boolean(out.failed.length));
      });
    case 'toggle-skipped':
      state.showSkipped = !state.showSkipped;
      state.filter = 'active';
      updateFilters();
      return renderInbox();
    case 'clear-search':
      search.value = '';
      filterList({ reset: true });
      return search.focus();
    case 'accept':
      return withAction('正在保存去向…', () => assign(row, row?.suggestion, true));
    case 'pick-folder':
      if (row) return withAction('正在选择去向…', async () => assign(row, await pickFolder(row)));
      break;
    case 'assign-recent':
      return withAction('正在保存去向…', () => assign(row, value));
    case 'unassign':
      return withAction('正在取消指定…', () => assign(row, row?.origin));
    case 'preview-file':
      return showFilePreview(row);
    case 'folder-menu': {
      const folder = $('inspector').querySelector('.inspector-top[data-folder-context]');
      const rect = control?.getBoundingClientRect();
      if (folder) return showFolderMenu(folder, rect?.left, rect?.bottom);
      break;
    }
    case 'open-file':
      if (row) return withAction('正在打开…', async () => {
        if (row.state === 'cloud') await bridge.prepareCloudPreview({ file: row.path, version: row.version });
        return bridge.openPath(row.path);
      });
      break;
    case 'reveal-file':
      if (row) return bridge.reveal(row.path);
      break;
    case 'explain':
      if (row) return withAction('正在读取识别结果…', () => showEvidence(row));
      break;
    case 'trash':
      if (row) return withAction('正在准备移动…', () => trashFile(row));
      break;
    case 'rebuild':
      return withAction('正在更新词表…', async () => {
        await bridge.rebuildSyllabus();
        await refresh();
        notify('课程词表已更新');
      });
    case 'receipt-detail':
      return loadReceipt(state.openReceipt === value ? null : value);
    case 'rollback':
      return withAction('正在读取归档记录…', async () => {
        const choice = await choose('撤回这次归档？', '<p class="sheet-caption">文件将移回原位置。重名时会保留两份。</p>',
          [cancel, confirm('撤回归档')]);
        if (choice !== 'confirm') return;
        const item = control?.dataset.receiptItem;
        const result = await bridge.rollback(value, item == null ? undefined : Number(item));
        await refresh();
        if (state.openReceipt === value) await loadReceipt(value);
        notify('已撤回 ' + result.ok + ' 项' + (result.fail ? ' · ' + result.errors[0] : ''), Boolean(result.fail));
      });
    case 'open-receipts': return bridge.openPath(state.snapshots.activity.receiptsDir);
    case 'theme':
      return withAction('正在切换外观…', async () => {
        await window.ffTheme.set(value);
        renderSettings(state.snapshots.settings);
      });
    case 'save-days': return withAction('正在保存…', () => saveNumber('days', 'staging_days'));
    case 'save-threshold': return withAction('正在保存…', () => saveNumber('threshold', 'threshold'));
    case 'maintenance': return withAction('正在检查目录…', maintenance);
    case 'clear-cache':
      return withAction('正在清除缓存…', async () => { await bridge.clearCache(); notify('已清除识别缓存'); });
    case 'rules': return bridge.openPath(state.snapshots.settings.settings.rules);
    case 'privacy': return bridge.openPrivacy('privacy');
    case 'logs': return bridge.openLogs();
  }
}

// A source shows every outgoing route. A destination spans all sources.
function changeSource(source, { target = null, drawer = null } = {}) {
  folderTree.hide();
  if (state.mode === 'flow') {
    state.filter = 'active';
    updateFilters();
  }
  state.source = source;
  localStorage.setItem('ff-inbox-source', source);
  state.flowSelected = null;
  if (state.flowFolder && state.flowFolder !== target) routingGroup = null;
  state.flowFolder = target === 'pending' ? null : target;
  state.flowPending = target === 'pending';
  state.flowDrawer = drawer;
  state.selection.clear();
  state.selected = state.selectionAnchor = state.rangeBase = null;
  list.scrollTop = 0;
  renderInbox();
}

$('watch-source').addEventListener('change', (event) => changeSource(event.target.value));
$('activity-body').addEventListener('change', (event) => {
  if (event.target.id !== 'stats-restored') return;
  state.chart.restored = event.target.checked;
  renderActivity();
});

function updateFilters() {
  for (const button of $('filters').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.filter === state.filter));
  }
}

document.addEventListener('click', (event) => {
  if (dropClickPending && event.detail > 0 && event.target.closest('#inbox')) {
    dropClickPending = false;
    event.preventDefault();
    return;
  }
  const page = event.target.closest('[data-view]');
  if (page) { go(page.dataset.view); return; }
  const mode = event.target.closest('[data-mode]');
  if (mode) { setMode(mode.dataset.mode); return; }
  const filter = event.target.closest('[data-filter]');
  if (filter) {
    state.filter = filter.dataset.filter;
    updateFilters();
    filterList({ reset: true });
    return;
  }
  const choice = event.target.closest('[data-choice]');
  if (choice && sheet.open) { sheet.close(choice.dataset.choice); return; }
  const control = event.target.closest('[data-action]');
  if (control && bridge) Promise.resolve(handle(control.dataset.action, control)).catch((err) => notify(err.message, true));
});

document.addEventListener('contextmenu', async (event) => {
  const dueFilter = event.target.closest('#filters [data-filter="due"]');
  const folder = event.target.closest('[data-folder-context], [data-folder-origin]');
  const target = event.target.closest('[data-flow-file], .file-row, [data-file-context]');
  if ((!dueFilter && !folder && !target) || !bridge) return;
  event.preventDefault();
  try {
    if (dueFilter) {
      if (state.action || state.scanning || sheet.open) return;
      const source = state.source;
      const picked = await bridge.dueContext({ source, x: event.clientX, y: event.clientY });
      if (picked && state.view === 'inbox' && state.source === source) {
        await withAction('正在准备归档…', previewArchive);
      }
      return;
    }
    if (folder) return await showFolderMenu(folder, event.clientX, event.clientY);
    const file = target.dataset.flowFile || target.dataset.path || target.dataset.fileContext;
    const row = state.rows.find((item) => item.path === file);
    if (!row) return;
    const action = await bridge.fileContext({ file, x: event.clientX, y: event.clientY });
    if (!action) return;
    if (action === 'download') return downloadCloud(file);
    if (action === 'cloud-trash') return withAction('正在准备移动…', () => trashFile(row, { direct: true }));
    await withAction('正在处理文件…', async () => {
      const commit = () => bridge.reviewFile({ path: file, action, version: row.version });
      const out = action === 'trash' ? await editFile(row, null, commit) : await commit();
      if (action !== 'trash') await refresh();
      if (action === 'trash' && !out.count) throw new Error('无法移到废纸篓');
      notify({ ignore: '已忽略', hold: '已保留 30 天', resume: '已恢复整理', trash: '已移到废纸篓' }[action]);
    });
  } catch (err) { notify(err.message, true); }
});

search.addEventListener('input', () => filterList({ reset: true }));
list.addEventListener('scroll', queueVisibleRows, { passive: true });
new ResizeObserver(queueVisibleRows).observe(list);

list.addEventListener('click', (event) => {
  const node = event.target.closest('.file-row');
  if (!node) return;
  select(state.filtered[Number(node.dataset.index)], event);
  list.focus({ preventScroll: true });
});
list.addEventListener('dblclick', (event) => {
  if (event.target.closest('.file-row')) handle('preview-file').catch((err) => notify(err.message, true));
});
list.addEventListener('keydown', (event) => {
  const index = state.filtered.findIndex((row) => row.path === state.selected);
  if (event.metaKey && event.key.toLowerCase() === 'a') {
    event.preventDefault();
    state.selection = new Map(state.filtered.map((row) => [row.path, row.identity]));
    state.rangeBase = null;
    selectionChanged();
    return;
  }
  if (event.key === 'Enter' || event.code === 'Space') {
    event.preventDefault();
    const row = selectedRow();
    if (event.code === 'Space' && row && !row.isDir) quickLook(row);
    else if (event.key === 'Enter') handle('preview-file').catch((err) => notify(err.message, true));
    return;
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const next = Math.max(0, Math.min(state.filtered.length - 1,
    { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: state.filtered.length - 1 }[event.key]));
  if (!state.filtered[next]) return;
  const top = next * rowHeight;
  if (top < list.scrollTop) list.scrollTop = top;
  else if (top + rowHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + rowHeight - list.clientHeight;
  select(state.filtered[next], event);
});

const dragType = 'application/x-filefilter-path';
list.addEventListener('dragstart', (event) => {
  const node = event.target.closest('.file-row[draggable]');
  if (!node || !event.dataTransfer) return;
  event.dataTransfer.setData(dragType, node.dataset.path);
  event.dataTransfer.effectAllowed = 'move';
  if (!state.selection.has(node.dataset.path)) select(state.filtered[Number(node.dataset.index)]);
});
$('inspector').addEventListener('dragover', (event) => {
  const drop = event.target.closest('[data-drop], [data-drop-picker]');
  if (!drop || !event.dataTransfer.types.includes(dragType)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  drop.classList.add('drag-over');
});
$('inspector').addEventListener('dragleave', (event) => {
  const drop = event.target.closest('[data-drop], [data-drop-picker]');
  if (drop && !drop.contains(event.relatedTarget)) drop.classList.remove('drag-over');
});
$('inspector').addEventListener('drop', async (event) => {
  const drop = event.target.closest('[data-drop], [data-drop-picker]');
  const row = state.rows.find((item) => item.path === event.dataTransfer.getData(dragType));
  if (!drop || !row) return;
  event.preventDefault();
  drop.classList.remove('drag-over');
  withAction('正在保存去向…', async () => assign(row, drop.dataset.drop || await bridge.pickDir()));
});

const sidebarToggle = $('sidebar-toggle');
const sidebar = $('sidebar');
const appWindow = sidebar.closest('.window');
const toolbarTitle = appWindow.querySelector('.toolbar-title');
const reduceSidebarMotion = matchMedia('(prefers-reduced-motion: reduce)');
let sidebarAnimations = [];

function showSidebar(expanded, { animate = false } = {}) {
  animate &&= !reduceSidebarMotion.matches;
  const page = $(state.view);
  const movePage = animate && state.view !== 'settings' && !$('flow-mode').classList.contains('dragging');
  const previous = movePage && page.getBoundingClientRect();
  const previousLeft = sidebar.getBoundingClientRect().left;
  const previousTitle = toolbarTitle.getBoundingClientRect().left;
  const interrupted = sidebarAnimations.length > 0;
  sidebarAnimations.forEach((animation) => animation.cancel());
  sidebarAnimations = [];

  sidebarToggle.setAttribute('aria-expanded', String(expanded));
  const label = expanded ? '隐藏侧边栏' : '显示侧边栏';
  sidebarToggle.setAttribute('aria-label', label);
  sidebarToggle.title = label;
  sidebar.inert = !expanded;
  appWindow.classList.toggle('sidebar-moving', animate);
  localStorage.setItem('ff-sidebar-collapsed', String(!expanded));
  const layout = () => appWindow.classList.toggle('sidebar-collapsed', !expanded);
  if (!animate) {
    layout();
    if (interrupted) appWindow.dispatchEvent(new Event('sidebar-motion-end', { bubbles: true }));
    return;
  }

  appWindow.dispatchEvent(new Event('sidebar-motion-start', { bubbles: true }));
  const windowLeft = appWindow.getBoundingClientRect().left;
  const sidebarWidth = sidebar.offsetWidth;
  const offset = expanded ? sidebarWidth : 0;
  const timing = { duration: expanded ? 235 : 195, easing: 'cubic-bezier(.22,.75,.24,1)', fill: 'forwards' };
  const slide = (element, start, end) => element.animate([
    { transform: 'translateX(' + start + 'px)' }, { transform: 'translateX(' + end + 'px)' },
  ], timing);
  const motion = [slide(sidebar, previousLeft - windowLeft, expanded ? 0 : -sidebarWidth)];
  if (!toolbarTitle.closest('.toolbar').hidden) {
    const style = getComputedStyle(appWindow);
    const inset = parseFloat(style.getPropertyValue('--window-inset'));
    const leading = parseFloat(style.getPropertyValue('--titlebar-leading')) + 10;
    const base = toolbarTitle.getBoundingClientRect().left;
    const target = windowLeft + (expanded && !matchMedia('(max-width: 740px)').matches ? offset + inset : leading);
    if (base !== target || previousTitle !== base) motion.push(slide(toolbarTitle, previousTitle - base, target - base));
  }
  if (previous?.width) {
    const base = page.getBoundingClientRect();
    const startScale = previous.width / base.width;
    const endScale = (appWindow.clientWidth - offset) / base.width;
    motion.push(page.animate([
      { transform: 'translateX(' + (previous.left - base.left) + 'px) scaleX(' + startScale + ')' },
      { transform: 'translateX(' + (windowLeft + offset - base.left) + 'px) scaleX(' + endScale + ')' },
    ], timing));
  }
  sidebarAnimations = motion;
  Promise.allSettled(motion.map((animation) => animation.finished)).then(() => {
    if (sidebarAnimations !== motion) return;
    layout();
    sidebarAnimations = [];
    motion.forEach((animation) => animation.cancel());
    appWindow.classList.remove('sidebar-moving');
    appWindow.dispatchEvent(new Event('sidebar-motion-end', { bubbles: true }));
  });
}
showSidebar(localStorage.getItem('ff-sidebar-collapsed') !== 'true');
sidebarToggle.addEventListener('click', () => showSidebar(sidebar.inert, { animate: true }));

const graph = $('flow-mode');
const inbox = $('inbox');
let motionEnabled = localStorage.getItem('ff-flow-motion') !== 'false';
hardware.setMotion(motionEnabled);
flow.setParticles(motionEnabled);
hardware.movement.addEventListener('click', () => {
  motionEnabled = !motionEnabled;
  hardware.setMotion(motionEnabled);
  flow.setParticles(motionEnabled);
});
let draggedCard = null;
let draggedRow = null;
// AppKit/Chromium can deliver a mouse click at the release target after a drag.
// A later deliberate click has its own pointerdown; keyboard clicks have detail 0.
let dropClickPending = false;
document.addEventListener('pointerdown', () => { dropClickPending = false; }, true);

let hoveredTarget = null;
const connection = $('drag-connection');
const dragCurve = connection.querySelector('path');
const dragDot = connection.querySelector('circle');
let dragFrame = 0;
let dragPoint;

function clearConnection() {
  if (dragFrame) cancelAnimationFrame(dragFrame);
  dragFrame = 0;
  connection.setAttribute('hidden', '');
}

function trackConnection(event, target) {
  dragPoint = { x: event.clientX, y: event.clientY, target };
  if (dragFrame) return;
  dragFrame = requestAnimationFrame(() => {
    dragFrame = 0;
    if (!draggedCard?.isConnected) return clearConnection();
    const rect = draggedCard.getBoundingClientRect();
    const aim = dragPoint.target?.getBoundingClientRect();
    const x = aim ? aim.left : dragPoint.x;
    const y = aim ? aim.top + aim.height / 2 : dragPoint.y;
    const startX = Math.max(rect.left + 12, Math.min(x, rect.right - 12));
    const startY = rect.top + 3;
    const reach = Math.max(26, Math.abs(y - startY) * .45);
    dragCurve.setAttribute('d', 'M ' + startX + ' ' + startY + ' C '
      + startX + ' ' + (startY - reach) + ', ' + (x - 35) + ' ' + y + ', ' + x + ' ' + y);
    dragDot.setAttribute('cx', x);
    dragDot.setAttribute('cy', y);
    connection.removeAttribute('hidden');
  });
}

function highlightDrop(target) {
  if (hoveredTarget === target) return;
  hoveredTarget?.classList.remove('drag-over');
  hoveredTarget = target;
  target?.classList.add('drag-over');
  flow.focusTarget(target, draggedCard && flowRow(draggedCard.dataset.flowFile)?.origin);
}

function flowDropTarget(event, row) {
  const target = event.target.closest('[data-flow-drop]');
  if (target?.dataset.flowDrop === 'folder' && !target.dataset.value) return null;
  if (target?.hasAttribute('data-folder-origin') && target.dataset.value !== row?.origin) return null;
  return target;
}

function endFlowDrag() {
  if (!draggedCard) return;
  draggedCard = draggedRow = null;
  highlightDrop(null);
  graph.classList.remove('dragging');
  clearConnection();
  requestAnimationFrame(() => {
    if (draggedCard) return;
    folderTree.hide();
    if (state.view === 'inbox' && state.mode === 'flow') renderFlow();
  });
}

inbox.addEventListener('dragstart', (event) => {
  const card = event.target.closest('[data-flow-file][draggable]');
  if (state.mode !== 'flow' || !card || !event.dataTransfer) return;
  draggedRow = flowRow(card.dataset.flowFile);
  if (!draggedRow || draggedRow.saving) { event.preventDefault(); return; }
  draggedCard = card;
  event.dataTransfer.setData(dragType, card.dataset.flowFile);
  event.dataTransfer.effectAllowed = 'move';
  graph.classList.add('dragging');
  trackConnection(event, null);
});
inbox.addEventListener('dragend', endFlowDrag);
inbox.addEventListener('dragover', (event) => {
  if (!draggedCard || !event.dataTransfer.types.includes(dragType)) return;
  const target = flowDropTarget(event, flowRow(draggedCard.dataset.flowFile));
  trackConnection(event, target);
  if (event.target.closest('#frequent-button')) folderTree.frequent(true);
  else folderTree.hover(target);
  if (!target) { highlightDrop(null); return; }
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  highlightDrop(target);
});
inbox.addEventListener('dragleave', (event) => {
  if (!inbox.contains(event.relatedTarget) &&
      (!event.relatedTarget ? !inbox.contains(document.elementFromPoint(event.clientX, event.clientY)) : true)) {
    highlightDrop(null);
    clearConnection();
    folderTree.hide();
  }
});
inbox.addEventListener('drop', (event) => {
  if (!draggedCard || event.dataTransfer.getData(dragType) !== draggedRow?.path) return;
  const row = flowRow(draggedRow.path);
  if (!row || row.identity !== draggedRow.identity || row.version !== draggedRow.version || row.review || row.moving || row.state === 'skipped') {
    event.preventDefault();
    endFlowDrag();
    notify('文件已变化，请重新选择', true);
    return;
  }
  const target = flowDropTarget(event, row);
  if (!target) return;
  const sourceCard = draggedCard;
  event.preventDefault();
  dropClickPending = true;
  endFlowDrag();
  const action = target.dataset.flowDrop;
  const folderValue = target.dataset.value;
  const folder = folderValue && row.routeGroup === folderValue ? row.dest || row.suggestion || folderValue : folderValue;
  if (action === 'folder' || action === 'source') {
    flow.fly(sourceCard, target, row.name);
    const destination = action === 'folder' ? folder : row.origin;
    withAction('正在保存去向…', () => assign(row, destination));
  } else if (action === 'pick') {
    withAction('正在选择去向…', async () => assign(row, await bridge.pickDir()));
  } else if (action === 'create') {
    withAction('正在新建文件夹…', () => createFolder(row));
  } else if (action === 'trash') {
    flow.fly(sourceCard, target, row.name);
    withAction('正在移到废纸篓…', () => trashFile(row, { direct: true }));
  }
});
inbox.addEventListener('dblclick', (event) => {
  const card = event.target.closest('[data-flow-file]');
  const row = card && flowRow(card.dataset.flowFile);
  if (row && !sheet.open) showFilePreview(row).catch((err) => notify(err.message, true));
});
inbox.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || sheet.open) return;
  const onFile = event.target.closest('[data-flow-file]');
  const inDrawer = $('flow-file-drawer').contains(event.target);
  if (event.code === 'Escape' && state.flowDrawer && (inDrawer || event.target.matches('[data-action="flow-drawer"]'))) {
    event.preventDefault();
    setFlowDrawer(null);
    return;
  }
  if (event.code === 'Escape' && onFile && state.mode === 'flow' && state.flowSelected) {
    event.preventDefault();
    state.flowSelected = null;
    renderFlow();
    return;
  }
  if (event.code !== 'Space' || !onFile) return;
  const row = state.mode === 'flow' ? flowRow() : flowRow(onFile.dataset.flowFile);
  if (!row || row.isDir) return;
  event.preventDefault();
  if (!event.repeat) quickLook(row);
});

async function changeSetting(input) {
  if (!['auto', 'auto-adopt', 'content', 'launch', 'dock'].includes(input.id) || !bridge) return;
  const value = input.checked;
  if (state.action) { input.checked = !value; return; }
  await withAction('正在保存…', async () => {
    try {
      if (input.id === 'launch') await bridge.login(value);
      else if (input.id === 'dock') await bridge.dock(value);
      else await bridge.saveSetting({ [{ auto: 'auto_archive', 'auto-adopt': 'auto_adopt', content: 'content_match' }[input.id]]: value });
      await refresh();
    } catch (err) {
      input.checked = !value;
      throw err;
    }
  });
}
$('settings-body').addEventListener('change', (event) => changeSetting(event.target));

document.addEventListener('keydown', (event) => {
  if (sheet.open || !(event.metaKey || event.ctrlKey)) return;
  const key = event.key.toLowerCase();
  if (key === 'f') {
    event.preventDefault();
    if (state.view !== 'inbox') go('inbox');
    search.focus();
  } else if (key === 'r' && bridge) {
    event.preventDefault();
    handle('refresh');
  } else if (key === ',') {
    event.preventDefault();
    go('settings');
  }
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh();
});

if (bridge) {
  bridge.onSettingsAction?.(async ({ action, value, input }) => {
    if (state.view !== 'settings' || sheet.open) return;
    const body = $('settings-body');
    try {
      if (action === 'folder-reveal' || action === 'folder-open') {
        if (!state.snapshots.settings?.settings.watch.includes(value)) return;
        await (action === 'folder-reveal' ? bridge.reveal(value) : bridge.openPath(value));
      } else if (action === 'toggle') {
        const toggle = $(input);
        if (!toggle || !body.contains(toggle) || toggle.type !== 'checkbox') return;
        toggle.checked = value === '1';
        await changeSetting(toggle);
      } else {
        if (input) {
          const field = $(input);
          if (!field || !body.contains(field) || field.type !== 'number') return;
          field.value = value;
          if (!field.value || !field.checkValidity()) { notify('请输入有效的数值', true); return; }
        }
        const button = Array.from(body.querySelectorAll('button[data-action]')).find((control) =>
          control.dataset.action === action && (input || (control.dataset.value || '') === value));
        if (button) await handle(action, button);
      }
    } catch (err) { notify(err.message, true); }
    finally { nativeSettings?.sync(); }
  });
  bridge.onNavigate(async (target) => {
    if (typeof target === 'string') return go(target);
    if (target?.view !== 'inbox' || typeof target.folder !== 'string') return;
    go('inbox');
    await refresh();
    if (state.view !== 'inbox') return;
    if (state.mode !== 'flow') setMode('flow');
    setFlowDrawer(target.folder);
  });
  bridge.onArchiveMoved(({ items, total, automatic }) => {
    if (document.hidden) return;
    flow.archived((items || []).filter((item) => !state.source || ui.parentPath(item.src) === state.source));
    if (automatic) notify('已自动归档 ' + total + ' 项');
  });
  bridge.onChange(refresh);
  bridge.onScan((scanning) => {
    state.scanning = scanning;
    if (!scanning) $('progress').removeAttribute('value');
    status();
  });
  bridge.onProgress(({ done, total }) => {
    if (document.hidden || !total) return;
    $('progress').hidden = false;
    $('progress').max = total;
    $('progress').value = done;
  });
  bridge.onBackgroundError((error) => {
    state.error = error;
    if (state.view === 'inbox' && !state.snapshots.inbox?.scannedAt) filterList();
    status();
  });
  window.addEventListener('error', () => { bridge.rendererError().catch(() => {}); });
  window.addEventListener('unhandledrejection', () => { bridge.rendererError().catch(() => {}); });
} else {
  state.error = { message: '应用连接已中断，请重新打开 FileFilter' };
}
go('inbox');
