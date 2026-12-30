'use strict';
const { app, BrowserWindow, ipcMain, shell, dialog, nativeTheme, nativeImage, Tray, Menu, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');

const { Engine, human } = require('./engine/core');
const { TEXTY, OFFICY, TEXTUTIL, isSensitive, ocrAvailable, extractText } = require('./engine/text');
const { HOME, SUPPORT, RULES, APP_NAME, BUNDLE_ID, isICloudDrivePath } = require('./engine/storage/paths');
const json = require('./engine/storage/json');
const events = require('./engine/storage/events');
const rust = require('./engine/rust-core');
const { cloudRequester } = require('./engine/cloud-retry');
const { isProtectedPackage, issue } = require('./engine/transfer');
// Electron 的缓存别和业务数据混在同一层
app.setPath('userData', path.join(SUPPORT, 'Electron'));
const LOGIN_PLIST = path.join(HOME, 'Library', 'LaunchAgents', BUNDLE_ID + '.plist');
const BOOT_SH = path.join(SUPPORT, 'boot.sh');
const THEME_FILE = path.join(SUPPORT, 'theme.json');

/* —— 主题：主进程存一份，保证窗口出现前就是对的颜色，不闪 —— */
const TRANSPARENT_WALL = '#00000000';
function readThemeSource() {
  try {
    const o = JSON.parse(fs.readFileSync(THEME_FILE, 'utf8'));
    if (o && ['system', 'light', 'dark'].includes(o.source)) return o.source;
  } catch (err) { if (err.code !== 'ENOENT') events.record('theme.read', err); }
  return 'system';
}
function writeThemeSource(source) {
  json.save(THEME_FILE, { source }, undefined, { backup: false });
}
function resolveTheme(source) {
  if (source === 'light' || source === 'dark') return source;
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}
let themeSource = 'system';

const AGENT_MARK = path.join(SUPPORT, '.agent_launch');
function agentLaunched() {
  try {
    const ts = Number(fs.readFileSync(AGENT_MARK, 'utf8').trim() || 0);
    fs.rmSync(AGENT_MARK, { force: true });
    return Date.now() / 1000 - ts < 120;
  } catch (_) { return false; }
}
const SILENT = process.argv.includes('--silent') || agentLaunched();
let win = null;
let tray = null;
let trayMenu = null;
let nativeStatusMenu = false;
let engine = null;
let timer = null;
let nativeSettings;
if (process.platform === 'darwin') {
  const modulePath = path.join(__dirname, 'assets', 'filefilter-settings.node');
  if (fs.existsSync(modulePath)) {
    try {
      nativeSettings = require(modulePath);
      nativeSettings.onAction((message) => {
        const action = JSON.parse(message);
        if (action.action === 'status-menu') runTrayAction(action.value, action.input);
        else send('ff:settings-action', action);
      });
    } catch (err) { events.record('settings.native', err); }
  }
}

let backgroundError = null;
let queueScanning = false;
let queueScanFailed = false;
let fatal = false;
let quitting = false;
const fastInbox = process.env.FF_SERIAL_SCAN !== '1';
let taskTail = Promise.resolve();
const pendingJobs = new Set();
const cloudMoves = new Set();
const cloudDownloads = new Map();
let automaticArchive;

function serial(fn) {
  const task = taskTail.then(fn);
  taskTail = task.catch(() => {});
  return task;
}

function send(channel, payload) {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
}

function showBackground(event, message, err) {
  events.record(event, err);
  backgroundError = { message, at: new Date().toISOString() };
  send('ff:background-error', backgroundError);
}

function runBackground(event, fn) {
  if (pendingJobs.has(event) || fatal || quitting) return;
  pendingJobs.add(event);
  serial(fn).catch((err) => {
    const message = err.ffCode === 'CONFIG_CHANGED' ? err.message : '后台任务失败';
    showBackground(event, message, err);
  }).finally(() => pendingJobs.delete(event));
}

function failApp(event, err, message) {
  if (fatal) return;
  fatal = true;
  events.record(event, err?.cause || err);
  if (timer) clearInterval(timer);
  stopWatcher();
  const detail = message || 'FileFilter 遇到错误，已停止后台任务。';
  dialog.showErrorBox('FileFilter', detail + '\n\n日志：' + events.file);
  app.exit(1);
}

function showWindow() {
  if (!win || win.isDestroyed()) {
    createWindow(true);
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function openView(view, folder) {
  showWindow();
  const current = win;
  const navigate = () => {
    if (win === current && !current.isDestroyed()) send('ff:navigate', folder ? { view, folder } : view);
  };
  if (current.webContents.isLoadingMainFrame()) current.webContents.once('did-finish-load', navigate);
  else navigate();
}

function updateTrayMenu() {
  if (!nativeStatusMenu && !trayMenu) return;
  const denied = engine.deniedWatches?.length || 0;
  const watch = engine.watchDirs();
  const watched = new Set(watch);
  const destinations = new Map();
  let pending = 0;
  let ready = 0;
  let due = 0;
  let total = 0;
  let bytes = 0;
  for (const row of engine.lastRows) {
    if (row.state === 'skipped' || row.state === 'held') continue;
    total += 1;
    bytes += row.size || 0;
    const state = row.dueState || row.state;
    if (state === 'due' || state === 'due_bin') due += 1;
    const dest = routeGroup(row);
    if ((!row.assigned && !row.adopted && state !== 'due_bin') || !dest || watched.has(dest)) pending += 1;
    else {
      const folder = destinations.get(dest) || { path: dest, name: path.basename(dest), count: 0, bytes: 0 };
      folder.count += 1;
      folder.bytes += row.size || 0;
      destinations.set(dest, folder);
    }
    if (!cloudMoves.has(row.path) && engine.archiveOps.matchedTarget(row)) ready += 1;
  }
  const format = (number) => number.toLocaleString('zh-CN');
  const inbox = denied && denied === watch.length ? '需要访问监视文件夹'
    : engine.scannedAt ? '待分配 ' + format(pending) + ' · 可归档 ' + format(ready) : '等待读取监视文件夹';
  const scan = queueScanning ? '正在扫描…' : queueScanFailed ? '上次扫描未完成'
    : denied && denied < watch.length ? '部分监视文件夹无法访问' : '';
  if (nativeStatusMenu) {
    const sourceName = (folder) => path.basename(folder) === 'Downloads' ? '下载文件夹' : path.basename(folder) || folder;
    const routes = [...destinations.values()].sort((a, b) => b.count - a.count || b.bytes - a.bytes);
    const lastScan = engine.scannedAt ? new Date(engine.scannedAt).toLocaleTimeString('zh-CN',
      { hour: '2-digit', minute: '2-digit', hour12: false }) : '';
    const model = {
      source: watch.length === 1 ? sourceName(watch[0]) : '监视位置 ' + format(watch.length),
      locations: watch.map(sourceName), total: format(total), size: human(bytes),
      pending: format(pending), ready: format(ready), due: format(due),
      status: scan || (denied && denied === watch.length ? inbox : lastScan ? '上次扫描 ' + lastScan : inbox),
      routeCount: routes.length, routes: routes.slice(0, 4).map((route) => ({ ...route, size: human(route.bytes) })),
    };
    nativeSettings.updateStatusMenu(inbox, scan, queueScanning, JSON.stringify(model));
  }
  else {
    trayMenu.getMenuItemById('tray-status').label = inbox;
    trayMenu.getMenuItemById('tray-scan').label = queueScanning ? scan : '重新扫描';
    trayMenu.getMenuItemById('tray-scan').enabled = !queueScanning;
    tray.setContextMenu(trayMenu);
  }
}

function runTrayAction(action, folder) {
  if (action === 'scan') rescan().catch((err) => showBackground('tray.scan', '未能完成扫描', err));
  else if (action === 'quit') app.quit();
  else if (action === 'route' && engine.lastRows.some(row => routeGroup(row) === folder)) openView('inbox', folder);
  else if (['inbox', 'activity', 'settings'].includes(action)) openView(action);
}

const dockFile = path.join(SUPPORT, 'dock.json');
let showDock = true;
async function applyDock(enabled) {
  if (enabled) await app.dock.show();
  else app.dock.hide();
}

function registerTray() {
  const asset = (name) => path.join(__dirname, 'assets', 'symbols', name + '.png');
  nativeStatusMenu = nativeSettings?.createStatusMenu?.(asset('funnelTemplate'), APP_NAME) === true;
  try { showDock = JSON.parse(fs.readFileSync(dockFile, 'utf8')).visible !== false; }
  catch (err) { if (err.code !== 'ENOENT') events.record('dock.read', err); }
  applyDock(showDock).catch(err => events.record('dock.show', err));
  if (nativeStatusMenu) {
    updateTrayMenu();
    return;
  }
  const template = (name, size) => {
    const image = nativeImage.createFromPath(asset(name));
    const icon = size ? image.resize({ width: size, height: size, quality: 'best' }) : image;
    icon.setTemplateImage(true);
    return icon;
  };
  tray = new Tray(template('funnelTemplate'));
  tray.setToolTip(APP_NAME);
  trayMenu = Menu.buildFromTemplate([
    { id: 'tray-status', label: '等待读取监视文件夹', enabled: false },
    { label: '打开收件箱', icon: template('inbox', 16), click: () => runTrayAction('inbox') },
    { id: 'tray-scan', label: '重新扫描', icon: template('refresh', 16), click: () => runTrayAction('scan') },
    { type: 'separator' },
    { label: '归档记录', icon: template('activity', 16), click: () => openView('activity') },
    { label: '设置…', icon: template('settings', 16), click: () => openView('settings') },
    { type: 'separator' },
    { role: 'quit', label: '退出 FileFilter' },
  ]);
  updateTrayMenu();
}

function createWindow(showOnReady = !SILENT) {
  const resolved = resolveTheme(themeSource);
  win = new BrowserWindow({
    width: Number(process.env.FF_WIN_W || 1180),
    height: Number(process.env.FF_WIN_H || 760),
    minWidth: 870,
    minHeight: 600,
    transparent: true,
    backgroundColor: TRANSPARENT_WALL,
    titleBarStyle: 'hiddenInset',
    // The native buttons are 14 pt tall, centered on the 58 pt toolbar.
    trafficLightPosition: { x: 16, y: 22 },
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // 主题走 query 传给渲染层：theme.js 在样式表之前就能拿到，首帧不会闪
  const current = win;
  win.webContents.on('did-start-loading', () => nativeSettings?.sync(current.getNativeWindowHandle(), 'null'));
  win.webContents.on('render-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit' || current.isDestroyed()) return;
    failApp('renderer.gone', { ffCode: details.reason.toUpperCase().replaceAll('-', '_') },
      '界面进程已退出。请重新打开 FileFilter。');
  });
  win.webContents.on('preload-error', (_event, _file, err) => {
    failApp('renderer.preload', err, '界面组件无法加载。');
  });
  win.on('closed', () => {
    if (win === current) win = null;
    engine?.archiveOps.previews.clear();
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'), {
    query: { t: resolved, s: themeSource, p: 'darwin' },
  }).catch((err) => {
    if (!current.isDestroyed()) failApp('renderer.load', err, '界面无法加载。');
  });
  let revealed = false;
  const reveal = () => {
    if (revealed || current.isDestroyed()) return;
    revealed = true;
    if (showOnReady) current.show();
  };
  current.once('ready-to-show', reveal);
  current.webContents.once('did-finish-load', reveal);
  current.on('close', event => {
    if (quitting || fatal || current.webContents.isCrashed() || !(nativeStatusMenu || tray)) return;
    event.preventDefault();
    current.hide();
  });
  if (process.argv.includes('--dev')) win.webContents.openDevTools({ mode: 'detach' });
  if (process.argv.includes('--shot')) {
    setTimeout(async () => {
      try {
        const v = process.env.FF_SHOT_VIEW;
        if (v) {
          await win.webContents.executeJavaScript(
            `document.querySelector('[data-view=\"${v}\"]').click()`);
          await new Promise((r) => setTimeout(r, 700));
        }
        if (process.env.FF_SHOT_JS) {
          await win.webContents.executeJavaScript(process.env.FF_SHOT_JS);
          await new Promise((r) => setTimeout(r, 450));
        }
        const img = await win.webContents.capturePage();
        fs.writeFileSync(process.env.FF_SHOT_PATH || '/tmp/ff-shot.png', img.toPNG());
        console.log('shot saved');
      } catch (err) { events.record('debug.screenshot', err); app.exit(1); return; }
      app.quit();
    }, 3500);
  }
}

const previewCache = new Map();
const pendingPreviews = new Map();
const videoTypes = new Set(['.mp4', '.mov', '.m4v', '.webm', '.ogv']);
const directImageTypes = new Set(['.png', '.jpg', '.jpeg']);
const audioTypes = new Set(['.mp3', '.m4a', '.aac', '.wav', '.flac', '.ogg', '.opus']);

function previewableFile(p, downloadedVersion) {
  const verifiedCloud = typeof downloadedVersion === 'string' && isICloudDrivePath(p)
    && engine.watchDirs().includes(path.dirname(p));
  if (typeof p !== 'string' || !engine.lastRows.some((row) => row.path === p && !row.is_dir
    && (row.state !== 'cloud' || verifiedCloud))) return null;
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!st?.isFile() || !st.size || st.blocks === 0) return null;
  if (rust.moduleBinding().isDataless(p)) return null;
  if (downloadedVersion && (!verifiedCloud || downloadedVersion !== engine.scanIdentity(st))) return null;
  const name = path.basename(p).toLowerCase();
  if (engine.cfg.guards.skip_ext.some((ext) => name.endsWith(ext.toLowerCase()))) return null;
  return st;
}

async function imageFor(p, ext, bytes, bounds) {
  if ((!fastInbox || bounds.width > 128) && directImageTypes.has(ext) && bytes <= 8 * 1024 * 1024) {
    const image = nativeImage.createFromPath(p);
    if (!image.isEmpty()) {
      const { width, height } = image.getSize();
      const ratio = Math.min(1, bounds.width / width, bounds.height / height);
      if (ratio === 1) return image;
      return image.resize({
        width: Math.max(1, Math.round(width * ratio)),
        height: Math.max(1, Math.round(height * ratio)),
        quality: 'best',
      });
    }
  }
  // An unresponsive Quick Look provider must release the preview queue.
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Preview timed out')), 4000);
    });
    return await Promise.race([nativeImage.createThumbnailFromPath(p, bounds), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function createPreview(p, ext, bytes) {
  if (TEXTY.has(ext)) {
    const file = await fs.promises.open(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const buffer = Buffer.alloc(12000);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead && !buffer.subarray(0, bytesRead).includes(0)) {
        return { kind: 'text', value: buffer.subarray(0, bytesRead).toString('utf8') };
      }
    } finally {
      await file.close();
    }
  }
  const media = videoTypes.has(ext) ? 'video' : audioTypes.has(ext) ? 'audio' : null;
  if (media) return { kind: media, value: pathToFileURL(p).href };
  try {
    const image = await imageFor(p, ext, bytes, { width: 740, height: 820 });
    if (!image.isEmpty()) return { kind: 'image', value: image.toDataURL() };
  } catch (_) {
    // Quick Look reports unsupported formats as thumbnail failures.
  }
  if (OFFICY.has(ext) || TEXTUTIL.has(ext)) {
    const value = await extractText(p, 12000, 5);
    if (value) return { kind: 'text', value };
  }
  return null;
}

async function previewFor(p) {
  const st = previewableFile(p);
  if (!st || isSensitive(p)) return null;
  const key = p + '|' + engine.scanIdentity(st);
  if (previewCache.has(key)) {
    const cached = previewCache.get(key);
    previewCache.delete(key);
    previewCache.set(key, cached);
    return cached;
  }
  if (pendingPreviews.has(key)) return pendingPreviews.get(key);
  const task = createPreview(p, path.extname(p).toLowerCase(), st.size).then((result) => {
    if (previewCache.size >= 16) previewCache.delete(previewCache.keys().next().value);
    previewCache.set(key, result);
    return result;
  }).finally(() => pendingPreviews.delete(key));
  pendingPreviews.set(key, task);
  return task;
}

const thumbnails = new Map();
async function thumbnailFor(p) {
  const st = previewableFile(p);
  if (!st || isSensitive(p)) return null;
  const key = p + '|' + engine.scanIdentity(st);
  if (thumbnails.has(key)) return thumbnails.get(key);
  const pending = (async () => {
    const ext = path.extname(p).toLowerCase();
    if (TEXTY.has(ext)) {
      const data = await previewFor(p);
      if (data?.kind === 'text') return { kind: 'text', value: data.value.slice(0, 180) };
    }
    try {
      const image = await imageFor(p, ext, st.size, { width: 104, height: 112 });
      return image.isEmpty() ? null : { kind: 'image', value: image.toDataURL() };
    } catch (_) { return null; }
  })();
  if (thumbnails.size >= 160) thumbnails.delete(thumbnails.keys().next().value);
  thumbnails.set(key, pending);
  return pending;
}

const discoveredFolders = new Map();
function routeGroup(row) {
  return engine.destinationGroup(row.dest && (row.assigned || row.adopted || (row.dueState || row.state) === 'due_bin')
    ? row.dest : row.suggestion);
}

async function folderKnown(folder) {
  if (typeof folder !== 'string' || isProtectedPackage(folder, engine.cfg.guards)) return false;
  return engine.watchDirs().includes(folder)
    || discoveredFolders.has(folder)
    || engine.lastRows.some((row) => (row.is_dir && row.path === folder) || row.dest === folder || row.suggestion === folder || routeGroup(row) === folder)
    || engine.recentTargets(14).some((target) => target.path === folder)
    || (await engine.groups()).some((group) => group.dirs.includes(folder));
}

async function folderChildren(folder) {
  if (!(await folderKnown(folder))) throw new Error('文件夹不在当前视图');
  const root = discoveredFolders.get(folder) || folder;
  const choices = await rust.run({ command: 'children', folder, root });
  for (const child of choices) discoveredFolders.set(child.path, root);
  return choices;
}

function folderExists(folder) {
  try { return fs.statSync(folder).isDirectory(); } catch (_) { return false; }
}

async function popupMenu(commands, x, y) {
  if (!commands.length || !win || win.isDestroyed()) return;
  const menu = Menu.buildFromTemplate(commands);
  const location = Number.isFinite(x) && Number.isFinite(y)
    ? { x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) } : {};
  await new Promise((resolve) => menu.popup({ window: win, ...location, callback: resolve }));
}

async function dueContext({ source, x, y } = {}) {
  const enabled = engine.lastRows.some((row) => ['due', 'due_bin'].includes(row.dueState || row.state)
    && (!source || path.dirname(row.path) === source));
  let picked = false;
  await popupMenu([{ label: '预览到期…', enabled, click: () => { picked = true; } }], x, y);
  return picked;
}

async function fileContext({ file, x, y } = {}) {
  const row = engine.lastRows.find((item) => item.path === file && !item.is_dir);
  if (!row) return null;
  let picked = null;
  const item = (label, action) => ({ label, click: () => { picked = action; } });
  const cloud = row.state === 'cloud';
  const commands = [
    item('快速查看', 'preview'),
    ...(cloud ? [item('下载到本地', 'download')] : []),
    item('在 Finder 中显示', 'reveal'),
  ];
  if (row.scanIdentity && !cloudMoves.has(file)) {
    const review = row.review ? [item('恢复整理', 'resume'), { type: 'separator' }] : [];
    commands.push({ type: 'separator' }, { label: '文件处理', submenu: [
      ...review, item('忽略', 'ignore'), item('保留 30 天', 'hold'), item('直接删除（移到废纸篓）', 'trash'),
    ] });
  }
  await popupMenu(commands, x, y);
  if (picked === 'reveal') {
    if (fs.existsSync(file)) shell.showItemInFolder(file);
    else if (cloud) await shell.openPath(path.dirname(file));
  }
  if (picked === 'preview') {
    const version = cloud ? await prepareCloudPreview({ file, version: row.scanIdentity }) : null;
    if (previewableFile(file, version)) win?.previewFile(file, path.basename(file));
  }
  if (picked === 'trash' && cloud) return 'cloud-trash';
  return ['download', 'ignore', 'hold', 'resume', 'trash'].includes(picked) ? picked : null;
}

async function folderContext({ folder, origin, related: showRelated, selected, x, y } = {}) {
  const sources = origin ? engine.watchDirs().filter((dir) => (!folder || folder === dir)
    && (folderExists(dir) || isICloudDrivePath(dir))) : [];
  if (!origin && !(await folderKnown(folder))) return null;
  const commands = [];
  let picked = null;
  const item = (label, action, target) => ({ label, click: () => { picked = { action, target }; } });
  const finderItems = (target) => [
    ...(isICloudDrivePath(target) ? [item('下载到本地', 'download', target)] : []),
    item('在 Finder 中显示', 'reveal', target),
    item('打开文件夹', 'open', target),
  ];

  if (origin) {
    if (sources.length === 1) commands.push(...finderItems(sources[0]));
    else if (sources.length) {
      for (const dir of sources) commands.push({ label: path.basename(dir) || dir, submenu: finderItems(dir) });
    }
  } else if (folderExists(folder) || isICloudDrivePath(folder)) {
    commands.push(...finderItems(folder));
  }

  const related = [];
  const isTarget = engine.lastRows.some((row) => routeGroup(row) === folder && (row.assigned || row.adopted || row.state === 'due_bin' || row.state === 'cloud'))
    || engine.recentTargets(14).some((target) => target.path === folder);
  if (showRelated && isTarget) related.push(item('查看待归档文件', 'show-files', folder));
  const selectedRow = engine.lastRows.find((row) => row.path === selected && !['skipped', 'held'].includes(row.state));
  if (showRelated && selectedRow && origin) {
    related.push(item('新建文件夹并分配…', 'create'), item('选择其他去向…', 'choose'));
  } else if (showRelated && selectedRow && selected !== folder && folderExists(folder)) {
    related.push(item('设为所选文件的归档去向', 'assign', folder));
  }
  if (commands.length && related.length) commands.push({ type: 'separator' });
  commands.push(...related);
  await popupMenu(commands, x, y);
  if (!picked) return null;
  if (picked.action === 'reveal' || picked.action === 'open') {
    if (!folderExists(picked.target)) throw new Error('文件夹已移动或不可访问');
    if (picked.action === 'reveal') shell.showItemInFolder(picked.target);
    else if (await shell.openPath(picked.target)) throw new Error('无法打开此文件夹');
    return null;
  }
  return picked;
}

function pushChanged() { send('ff:changed'); }

async function downloadCloud(target) {
  const listed = engine.lastRows.some((row) => row.path === target && row.state === 'cloud');
  if (!isICloudDrivePath(target) || (!listed && !(await folderKnown(target)))) {
    throw new Error('此 iCloud 项目不在当前收件箱');
  }
  await requestCloudDownload(target);
  watchOnce(3000);
}

function requestCloudDownload(target) {
  if (!nativeSettings?.downloadCloud) throw new Error('当前版本无法提交 iCloud 下载请求');
  return nativeSettings.downloadCloud(target);
}

async function waitForCloudFile(job) {
  const { src, sourceKey } = job;
  const pending = cloudDownloads.get(src);
  if (pending) {
    if (pending.sourceKey !== sourceKey) throw issue('FILE_CHANGED', 'iCloud 文件已变化');
    return pending.task;
  }
  const task = hydrateCloudJob(job);
  cloudDownloads.set(src, { sourceKey, task });
  try { return await task; }
  finally { cloudDownloads.delete(src); }
}

async function cloudChildren(folder) {
  const pending = [];
  for (const entry of await fs.promises.readdir(folder, { withFileTypes: true })) {
    const child = path.join(folder, entry.name);
    const legacy = /^\.([^./][^/]*)\.icloud$/i.exec(entry.name);
    if (isProtectedPackage(child, engine.cfg.guards) || entry.isSymbolicLink()) {
      throw issue('PROTECTED_SOURCE', '文件夹包含受保护的项目');
    }
    const st = await fs.promises.lstat(child);
    if (legacy) pending.push({ request: path.join(folder, legacy[1]), path: child, key: engine.fileKey(st) });
    else if (rust.moduleBinding().isDataless(child) || (st.isFile() && st.size > 0 && st.blocks === 0)) {
      pending.push({ request: child, path: child, key: engine.fileKey(st) });
    } else if (st.isDirectory()) pending.push(...await cloudChildren(child));
    else if (!st.isFile()) throw issue('UNSAFE_TYPE', '文件夹包含特殊文件');
  }
  return pending;
}

async function hydrateCloudJob(job) {
  const deadline = Date.now() + 10 * 60 * 1000;
  const wait = async (ready) => {
    for (;;) {
      const value = await ready();
      if (value) return value;
      if (Date.now() >= deadline) throw issue('CLOUD_DOWNLOAD_TIMEOUT', 'iCloud 下载尚未完成');
      await delay(400);
    }
  };
  const checked = () => engine.downloadedCloudFile(job);
  const requestAgain = cloudRequester(requestCloudDownload);
  const local = await wait(async () => {
    const file = checked();
    if (!file) await requestAgain(job.src);
    return file;
  });
  if (!job.isDir) return local;
  return wait(async () => {
    const folder = checked();
    if (!folder) return null;
    const pending = await cloudChildren(job.src);
    if (!pending.length) return folder;
    for (const { request, path: placeholder, key } of pending) {
      const st = fs.lstatSync(placeholder, { throwIfNoEntry: false });
      if (!st || engine.fileKey(st) !== key) continue;
      await requestAgain(request);
    }
    return null;
  });
}

async function withHydration(paths, jobs, action) {
  if (paths.some((file) => cloudMoves.has(file))) throw issue('CLOUD_MOVE_ACTIVE', '所选项目正在处理');
  if (!jobs.length) return action();
  for (const file of paths) cloudMoves.add(file);
  pushChanged();
  try {
    send('ff:progress', { kind: 'download', done: 0, total: jobs.length });
    for (let start = 0; start < jobs.length; start += 3) {
      await Promise.all(jobs.slice(start, start + 3).map(waitForCloudFile));
      send('ff:progress', { kind: 'download', done: Math.min(start + 3, jobs.length), total: jobs.length });
    }
    return await action();
  } finally {
    for (const file of paths) cloudMoves.delete(file);
    pushChanged();
  }
}

function archiveProgress(done, total) {
  send('ff:progress', { kind: 'archive', done, total });
}

function showArchiveMovement(result, automatic) {
  const items = result.moved.map(({ src, dst }) => ({ src, dst, group: engine.destinationGroup(path.dirname(dst)) }));
  send('ff:archive-moved', { items, total: result.count, automatic });
}

async function archiveBatch(prepare, automatic = false) {
  const { plans, config } = await serial(() => ({ plans: prepare(), config: JSON.stringify(engine.cfg) }));
  if (!plans.length) return { count: 0, failed: 0, receipt: null };
  return withHydration(plans.map((plan) => plan.src), plans.flatMap((plan) => plan.cloud ? [plan.cloud] : []), () => serial(async () => {
    engine.assertConfigCurrent();
    if (config !== JSON.stringify(engine.cfg) || engine.archiveOps.reviewing()) {
      throw issue('STALE_SCAN', '归档设置或预览已变化，请重试');
    }
    const result = await engine.archiveOps.execute(engine.archiveOps.readyPlans(plans), archiveProgress);
    if (result.count) showArchiveMovement(result, automatic);
    await updateQueue({ quiet: fastInbox });
    return result;
  }));
}

async function prepareCloudPreview({ file, version } = {}) {
  if (previewableFile(file)) return null;
  const job = engine.prepareCloudFile(file, version);
  const local = await waitForCloudFile(job);
  watchOnce(150);
  return engine.scanIdentity(local);
}

async function moveCloudFile({ file, folder, version } = {}) {
  if (cloudMoves.has(file)) throw issue('CLOUD_MOVE_ACTIVE', '这个文件正在下载并移动');
  const job = engine.prepareCloudMove(file, folder, version);
  cloudMoves.add(file);
  pushChanged();
  try {
    await waitForCloudFile(job);
    return await serial(async () => {
      const result = await engine.finishCloudMove(job, (done, total) => send('ff:progress', { kind: 'archive', done, total }));
      if (!result.count) throw issue('CLOUD_MOVE_FAILED', result.reason || '文件未移动，请重试');
      showArchiveMovement(result, false);
      try { await updateQueue(); } catch (error) { showBackground('cloud.move.scan', '归档后刷新失败', error); }
      return result;
    });
  } finally {
    cloudMoves.delete(file);
    pushChanged();
  }
}

// Only publication uses the mutation queue. OCR and inference never hold it.
let recognitionStart;
let recognitionAfter = 0;
let retryGeneration;
function scheduleRecognition() {
  if (!fastInbox || quitting || fatal || recognitionStart || recognizing) return;
  recognitionStart = setTimeout(() => {
    recognitionStart = null;
    recognizeInbox();
  }, Math.max(0, recognitionAfter - Date.now()));
}
let recognizing = false;
let recognitionTimer;
let initialRows;
const deferredAuto = new Map();
function publishRecognition(delay) {
  if (quitting || fatal || (recognitionTimer && delay)) return;
  clearTimeout(recognitionTimer);
  recognitionTimer = setTimeout(() => {
    recognitionTimer = null;
    serial(() => updateQueue({ quiet: true })).catch(err =>
      showBackground('recognition.publish', '刷新识别结果失败', err));
  }, delay);
}

async function recognizeInbox() {
  if (!fastInbox || recognizing || quitting || fatal) return;
  recognizing = true;
  let changed = false;
  const cache = engine.classifications;
  let started = new Map();
  let incomplete = false;
  try {
    await engine.ensureSyllabus();
    if (engine.semCfg.enabled !== false && engine.semantic.directoryStamp === null) {
      if (await engine.semantic.prepareScan() && cache.size) engine.classifications = new Map();
    }
    // The syllabus can replace the cache while an inventory is awaiting a root.
    // Rebuild jobs against the new generation before dispatching any of them.
    const jobs = engine.pendingRecognition.slice();
    started = new Map(jobs.map(job => [job.file, job.identity]));
    if (cache !== engine.classifications || jobs.some(job => job.cache !== cache)) {
      changed = true;
      return;
    }
    let next = 0;
    async function worker() {
      while (next < jobs.length && !quitting && !fatal && cache === engine.classifications) {
        const job = jobs[next++];
        try {
          if (await engine.recognize(job)) {
            changed = true;
            publishRecognition(400);
          } else incomplete = true;
        } catch (err) { incomplete = true; events.record('recognition.file', err); }
        // Yield in small batches even when Electron has no native IO to wake it.
        if (next % 12 === 0) await delay(1);
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, jobs.length) }, worker));
  } catch (err) {
    started = new Map(engine.pendingRecognition.map(job => [job.file, job.identity]));
    incomplete = true;
    showBackground('recognition.prepare', '读取课程词表失败', err);
  } finally {
    recognizing = false;
    if (changed || cache !== engine.classifications || engine.pendingRecognition.some(job =>
      !started.has(job.file) || started.get(job.file) !== job.identity)) publishRecognition(0);
    else if (incomplete && retryGeneration !== cache) {
      // Recheck transient file changes once. Persistent failures wait for a watcher or timer.
      retryGeneration = cache;
      publishRecognition(450);
    }
  }
}

async function updateQueue({ auto = false, quiet = false } = {}) {
  if (!quiet) {
    queueScanning = true;
    updateTrayMenu();
    send('ff:scanning', true);
  }
  let progressAt = 0;
  function progress(done, total) {
    if (!win?.isVisible() || win.isMinimized()) return;
    const now = Date.now();
    if (now - progressAt < 120 && done !== total) return;
    progressAt = now;
    send('ff:progress', { kind: 'scan', done, total });
  }
  try {
    const rows = await engine.scan(quiet ? null : progress, fastInbox, partial => {
      initialRows = partial;
      pushChanged();
    });
    initialRows = null;
    scheduleRecognition();
    // Carry only identities seen at the scheduled tick over to recognition publications.
    // A manual refresh alone never authorizes a move or cloud download.
    if (!engine.autoArchive) deferredAuto.clear();
    else if (auto) for (const row of rows) {
      if (row.scanIdentity && row.state !== 'cloud') deferredAuto.set(row.path, row.scanIdentity);
    }
    if (deferredAuto.size && !automaticArchive && engine.autoArchive) {
      const waiting = new Set(engine.pendingRecognition.map(job => job.file));
      const eligible = new Map();
      for (const row of rows) {
        if (!deferredAuto.has(row.path)) continue;
        if (row.scanIdentity === deferredAuto.get(row.path)) {
          if (waiting.has(row.path) && !row.assigned) continue;
          if (['due', 'due_bin'].includes(row.state)) eligible.set(row.path, row.scanIdentity);
        }
        deferredAuto.delete(row.path);
      }
      for (const file of deferredAuto.keys()) if (!waiting.has(file)) deferredAuto.delete(file);
      if (eligible.size) automaticArchive = archiveBatch(() => engine.autoArchive && !engine.archiveOps.reviewing()
        ? engine.archiveOps.build(engine.lastRows.filter(row => !cloudMoves.has(row.path)
          && row.state !== 'cloud' && eligible.has(row.path) && eligible.get(row.path) === row.scanIdentity))
          .filter(plan => !plan.cloud) : [], true)
        .then((result) => {
          if (result.failed) showBackground('background.archive', '部分文件未能自动归档', { ffCode: 'ARCHIVE_INCOMPLETE' });
          else if (result.count && backgroundError) {
            backgroundError = null;
            send('ff:background-error', null);
          }
        })
        .catch((error) => showBackground('background.archive', error.message || '自动归档未完成', error))
        .finally(() => {
          automaticArchive = null;
          if (deferredAuto.size && !recognizing) publishRecognition(0);
        });
    }
    engine.semantic.flushCache();
    for (const dir of engine.offlineWatches) {
      watchHandles.get(dir)?.close();
      watchHandles.delete(dir);
    }
    attachWatchers(engine.watchDirs().filter((dir) => !engine.deniedWatches.includes(dir)));
    pushChanged();
    queueScanFailed = false;
    return rows;
  } catch (err) {
    initialRows = null;
    deferredAuto.clear();
    queueScanFailed = true;
    throw err;
  } finally {
    queueScanning = false;
    updateTrayMenu();
    if (!quiet) send('ff:scanning', false);
  }
}

let manualScan = null;
function rescan() {
  if (!manualScan) manualScan = serial(() => updateQueue()).finally(() => { manualScan = null; });
  return manualScan;
}

function scheduleAuto() {
  if (timer) clearInterval(timer);
  const secs = Math.max(30, Number(engine.cfg.tick_seconds || 60));
  timer = setInterval(() => runBackground('background.timer', () => updateQueue({ auto: true })), secs * 1000);
}

/* —— 文件监听：保存进下载目录后尽快处理 ——
   浏览器/网盘写文件是渐进的，立刻读会拿到半截内容，所以引擎有 min_age_seconds 保护。
   监听器在事件后短暂防抖 扫一次（老文件即时处理），若有文件还太新，
   再在它「满龄」后补扫一次 —— 保证保存后 1 分钟内一定被处理。 */
const watchHandles = new Map();
let watchDebounce = 0;
let watchFollow = 0;

function stopWatcher() {
  for (const handle of watchHandles.values()) handle.close();
  watchHandles.clear();
  clearTimeout(watchDebounce);
  clearTimeout(watchFollow);
}

function watchOnce(delay) {
  clearTimeout(watchFollow);
  watchFollow = setTimeout(() => runBackground('background.follow_up', async () => {
    await updateQueue();
  }), delay);
}

function onWatchEvent() {
  clearTimeout(watchDebounce);
  watchDebounce = setTimeout(() => runBackground('background.watch_scan', async () => {
    const rows = await updateQueue();
    const young = rows.some((r) => r.state === 'skipped' && r.note && r.note.includes('刚写入'));
    if (young) watchOnce((Number(engine.cfg.min_age_seconds ?? 30) + 8) * 1000);
  }), fastInbox ? 220 : 2500);
}

function startWatcher() {
  stopWatcher();
  attachWatchers(engine.watchDirs());
}

function attachWatchers(dirs) {
  for (const dir of dirs) {
    if (watchHandles.has(dir)) continue;
    const report = (err) => {
      if (dir.startsWith('/Volumes/') && ['ENOENT', 'ENOTDIR', 'ENODEV', 'ESTALE'].includes(err.code)) return;
      showBackground('background.watcher', '目录监听失败', err);
    };
    try {
      const handle = fs.watch(dir, { persistent: false }, onWatchEvent);
      watchHandles.set(dir, handle);
      handle.on('error', (err) => { report(err); handle.close(); });
      handle.on('close', () => { if (watchHandles.get(dir) === handle) watchHandles.delete(dir); });
    } catch (err) { report(err); }
  }
}

function registerIpc() {
  const handle = (channel, fn, queued = false) => ipcMain.handle(channel, async (_event, ...args) => {
    try { return { ok: true, data: await (queued ? serial(() => fn(...args)) : fn(...args)) }; }
    catch (err) {
      events.record('ipc.' + channel.slice(3), err?.cause || err);
      return { ok: false, error: err.ffCode ? err.message : (err.code ? '操作失败（' + err.code + '）' : err.message) };
    }
  });

  handle('ff:snapshot', async (view) => {
    const rows = initialRows || engine.lastRows;
    const base = {
      scannedAt: engine.scannedAt,
      partial: Boolean(initialRows),
      recognizing: engine.pendingRecognition.length,
      scanning: Boolean(engine.scanning),
      overview: engine.overview(rows),
      background_error: backgroundError,
    };
    if (view === 'recognition') {
      return { ...base, recognition: engine.recognitionSummary(rows), syllabus: engine.syllabusInfo(), ocr: ocrAvailable() };
    }
    if (view === 'activity') {
      return { ...base, receipts: engine.listReceipts(), receiptsDir: engine.receiptsDir() };
    }
    if (view === 'archive-stats') return { ...base, history: engine.archiveOps.history() };
    if (view === 'settings') {
      return { ...base, settings: {
        staging_days: engine.stagingDays,
        auto_archive: engine.autoArchive,
        content_match: engine.cfg.content_match !== false,
        threshold: engine.matcher.threshold,
        watch: engine.watchDirs(),
        auto_adopt: engine.autoAdopt,
        rules: RULES,
        show_dock: showDock,
        login_installed: fs.existsSync(LOGIN_PLIST),
      } };
    }
    return {
      ...base,
      rows: rows.map((r) => ({
        name: r.name, path: r.path, size: r.size_h, bytes: r.size, state: r.state,
        note: ['skipped', 'held', 'cloud'].includes(r.state) ? r.note : null, review: r.review || null,
        days: r.days_left, due: r.due, dueState: r.dueState, isDir: r.is_dir, assigned: Boolean(r.assigned),
        dest: r.assigned || r.adopted || (r.dueState || r.state) === 'due_bin' ? r.dest : null,
        routeGroup: routeGroup(r), cloudFolder: r.is_dir && isICloudDrivePath(r.path),
        adopted: Boolean(r.adopted), origin: path.dirname(r.path),
        suggestion: r.suggestion, source: r.recognition?.source, moving: cloudMoves.has(r.path),
        archiveDest: cloudMoves.has(r.path) ? null : engine.archiveOps.matchedTarget(r),
        version: r.scanIdentity, identity: r.selectionIdentity, kind: r.rule,
      })),
      recentTargets: engine.recentTargets(8),
      watch: engine.watchDirs(),
      deniedWatches: engine.deniedWatches || [],
      offlineWatches: engine.offlineWatches || [],
    };
  });
  handle('ff:rescan', async () => { await rescan(); });
  ipcMain.handle('ff:native-settings', (event, view) => {
    if (event.sender !== win?.webContents || !nativeSettings) return { ok: true, data: false };
    return { ok: true, data: nativeSettings.sync(win.getNativeWindowHandle(), JSON.stringify(view ?? null)) };
  });

  const updateAfter = (fn) => async (...args) => {
    const result = await fn(...args);
    await updateQueue({ quiet: fastInbox });
    return result;
  };

  handle('ff:archive-preview', async (source) => engine.archivePreview(source), true);
  handle('ff:archive-cancel', async (token) => engine.archiveOps.cancel(token));
  handle('ff:archive-confirm', (token) => archiveBatch(() => engine.archiveOps.takePreview(token, engine.lastRows)));
  handle('ff:archive-matched', (expected) => archiveBatch(() => engine.prepareMatched(expected)));

  handle('ff:groups', async () => engine.groups());

  handle('ff:set-theme', async (source) => {
    const s = ['system', 'light', 'dark'].includes(source) ? source : 'system';
    writeThemeSource(s);
    themeSource = s;
    nativeTheme.themeSource = s;
    const theme = resolveTheme(s);
    return { source: s, theme };
  });

  handle('ff:preview', previewFor);
  handle('ff:thumbnail', thumbnailFor);
  handle('ff:quick-look', async (p, downloadedVersion) => {
    if (!previewableFile(p, downloadedVersion)) throw new Error('文件已移动或暂时无法预览');
    win?.previewFile(p, path.basename(p));
  });
  handle('ff:folder-context', folderContext);
  handle('ff:frequent', () => {
    const targets = engine.frequentTargets();
    for (const target of targets) discoveredFolders.set(target.path, target.path);
    return targets;
  });
  handle('ff:dock', async (visible) => {
    if (typeof visible !== 'boolean') throw new Error('无效设置');
    await applyDock(visible);
    try {
      json.save(dockFile, { visible }, undefined, { backup: false });
      showDock = visible;
    } catch (err) { await applyDock(showDock); throw err; }
  });
  handle('ff:folder-children', folderChildren);
  handle('ff:file-context', fileContext);
  handle('ff:cloud-download', downloadCloud);
  handle('ff:cloud-preview', prepareCloudPreview);
  handle('ff:cloud-move', moveCloudFile);
  handle('ff:due-context', dueContext);
  handle('ff:review-file', updateAfter((payload) => engine.reviewFile(payload.path, payload.action, payload.version)), true);

  function checkVersion(file, version) {
    if (!version) return;
    const row = engine.lastRows.find(r => r.path === file);
    if (row?.state === 'cloud' || (row?.is_dir && isICloudDrivePath(file))) {
      engine.prepareCloudFile(file, version, { directoryCheck: true });
      return;
    }
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st || engine.scanIdentity(st) !== version) throw issue('FILE_CHANGED', '文件已变化，请刷新后重试');
  }
  handle('ff:assign', updateAfter(payload => {
    checkVersion(payload.path, payload.version);
    return engine.assign(payload.path, payload.dest);
  }), true);
  handle('ff:accept-suggestion', updateAfter(payload => {
    checkVersion(payload.path, payload.version);
    return engine.acceptSuggestion(payload.path, payload.dest);
  }), true);
  handle('ff:assignAll', updateAfter((source, selected) => engine.assignAll(source, selected, fastInbox)), true);
  handle('ff:mkdir', async (payload) => engine.makeDir(payload.parent, payload.name), true);

  handle('ff:pick-dir', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: '选择目标文件夹',
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: '归入这里',
    });
    return res.canceled ? null : res.filePaths[0];
  });

  handle('ff:receipt-detail', (file) => engine.archiveOps.detail(file));
  handle('ff:rollback', updateAfter((file, item) => engine.rollback(file, item)), true);

  handle('ff:trash', async (paths, version) => {
    const list = [...new Set((Array.isArray(paths) ? paths : [paths]).filter(Boolean))].slice(0, 40);
    if (!list.length) throw new Error('没有选择文件');
    if (list.length === 1) checkVersion(list[0], version);
    const jobs = list.flatMap((file) => {
      const row = engine.lastRows.find((item) => item.path === file);
      return row && (row.state === 'cloud' || (row.is_dir && isICloudDrivePath(file)))
        ? [engine.prepareCloudFile(file, row.scanIdentity, { directoryCheck: true })] : [];
    });
    return withHydration(list, jobs, () => serial(updateAfter(() => {
      for (const job of jobs) {
        if (!engine.downloadedCloudFile(job)) throw issue('FILE_CHANGED', 'iCloud 项目已变化，请刷新');
      }
      if (!jobs.length && list.length === 1) checkVersion(list[0], version);
      return engine.trash(list);
    })));
  });

  handle('ff:syllabus-rebuild', updateAfter(() => engine.ensureSyllabus({ force: true })), true);
  handle('ff:explain', async (p) => engine.explainFile(p));

  handle('ff:maintenance', async (apply) => apply ? engine.maintenanceClean() : engine.maintenanceScan(), true);

  handle('ff:watch-add', async () => {
    const picked = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'multiSelections'], buttonLabel: '添加监视位置' });
    if (picked.canceled || !picked.filePaths.length) return { count: 0 };
    return serial(async () => {
      const existing = engine.watchDirs();
      const identities = new Set(existing.map((dir) => {
        try { return fs.realpathSync(dir); } catch (_) { return dir; }
      }));
      const added = [];
      for (const selected of picked.filePaths) {
        const dir = fs.realpathSync(selected);
        if (dir === '/' || !folderExists(dir) || identities.has(dir)) continue;
        identities.add(dir);
        added.push(dir);
      }
      if (added.length) {
        engine.setWatchDirs([...existing, ...added]);
        startWatcher();
        await updateQueue();
      }
      return { count: added.length, added };
    });
  });
  handle('ff:watch-remove', updateAfter((dir) => {
    const remaining = engine.watchDirs().filter((watch) => watch !== dir);
    deferredAuto.clear();
    engine.setWatchDirs(remaining);
    startWatcher();
    return true;
  }), true);

  handle('ff:save-setting', updateAfter((patch) => {
    const next = {};
    for (const key of ['staging_days', 'auto_archive', 'auto_adopt', 'content_match']) {
      if (Object.hasOwn(patch, key)) next[key] = patch[key];
    }
    if (Object.hasOwn(patch, 'threshold')) next.match_threshold = patch.threshold;
    deferredAuto.clear();
    engine.saveConfig(next);
    return true;
  }), true);

  handle('ff:clear-cache', updateAfter(() => engine.clearCache()), true);
  handle('ff:renderer-error', async () => events.record('renderer.runtime'));
  handle('ff:open-logs', async () => {
    if (fs.existsSync(events.file)) shell.showItemInFolder(events.file);
  });

  handle('ff:reveal', async (p) => {
    const target = p && fs.existsSync(p) ? p : HOME;
    shell.showItemInFolder(target);
    return true;
  });

  handle('ff:open-path', async (p) => {
    const error = await shell.openPath(p);
    if (error) throw new Error('无法打开此项目');
    return true;
  });

  handle('ff:login', async (enable) => {
    if (!enable) {
      fs.rmSync(LOGIN_PLIST, { force: true });
      execFile('launchctl', ['bootout', `gui/${process.getuid()}`, LOGIN_PLIST], () => {});
      return { installed: false };
    }
    const appPath = path.join(HOME, 'Applications', APP_NAME + '.app');
    fs.mkdirSync(path.dirname(LOGIN_PLIST), { recursive: true });
    fs.mkdirSync(path.dirname(BOOT_SH), { recursive: true });
    fs.writeFileSync(BOOT_SH, [
      '#!/bin/bash',
      '# 由 filefilter 自动生成：登录时静默拉起',
      `SUP="${path.dirname(BOOT_SH)}"`,
      'mkdir -p "$SUP"',
      `if /usr/bin/pgrep -f "${APP_NAME}\\\\.app/Contents/MacOS/filefilter" >/dev/null 2>&1; then exit 0; fi`,
      'echo $(/bin/date +%s) > "$SUP/.agent_launch"',
      'exec /usr/bin/open -g -a "$APP"',
      '',
    ].join('\n').replace('$APP', appPath), { mode: 0o755 });
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${BUNDLE_ID}</string>
<key>ProgramArguments</key><array><string>/bin/bash</string><string>${BOOT_SH}</string></array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><false/>
<key>ThrottleInterval</key><integer>30</integer>
<key>ProcessType</key><string>Interactive</string>
<key>StandardOutPath</key><string>${path.join(engine.receiptsDir(), 'ff.log')}</string>
<key>StandardErrorPath</key><string>${path.join(engine.receiptsDir(), 'ff.err')}</string>
</dict></plist>`;
    fs.writeFileSync(LOGIN_PLIST, plist, 'utf8');
    execFile('launchctl', ['bootstrap', `gui/${process.getuid()}`, LOGIN_PLIST], () => {});
    return { installed: true };
  });

  handle('ff:open-settings', async (which) => {
    const url = which === 'privacy'
      ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders'
      : 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles';
    await shell.openExternal(url);
    return true;
  });
}

function registerMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'FileFilter', submenu: [
      { role: 'about', label: '关于 FileFilter' },
      { type: 'separator' },
      { label: '设置…', accelerator: 'CmdOrCtrl+,', click: () => openView('settings') },
      { type: 'separator' },
      { role: 'hide', label: '隐藏 FileFilter' },
      { role: 'quit', label: '退出 FileFilter' },
    ] },
    { label: '编辑', submenu: [
      { role: 'undo', label: '撤销' }, { role: 'redo', label: '重做' }, { type: 'separator' },
      { role: 'cut', label: '剪切' }, { role: 'copy', label: '复制' },
      { role: 'paste', label: '粘贴' }, { role: 'selectAll', label: '全选' },
    ] },
    { label: '窗口', submenu: [
      { role: 'minimize', label: '最小化' }, { role: 'togglefullscreen', label: '切换全屏' },
      { role: 'close', label: '关闭窗口' },
    ] },
  ]));
}

// 单实例锁：第二个实例直接退出并唤起已运行的窗口。
// 防止两个实例并发写同一份账本 state.json 互相覆盖（分配状态丢失类数据异常的根因）。
// FF_ALLOW_MULTI=1 仅供自动化测试绕过（显式设置才会生效）。
if (process.env.FF_ALLOW_MULTI !== '1' && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);

  app.whenReady().then(() => {
    themeSource = readThemeSource();
    nativeTheme.themeSource = themeSource;
    engine = new Engine({ reconcileOnScan: fastInbox, trash: (p) => nativeSettings?.trashFile ? nativeSettings.trashFile(p) : shell.trashItem(p) });
    registerIpc();
    if (process.platform === 'darwin') registerTray();
    createWindow();
    registerMenu();
    scheduleAuto();
    powerMonitor.on('resume', () => {
      if (quitting || fatal) return;
      stopWatcher();
      runBackground('background.resume', () => updateQueue({ auto: true }));
    });
    if (!fastInbox) startWatcher();
    recognitionAfter = Date.now() + 120;
    runBackground('background.start', () => updateQueue());
    app.on('activate', showWindow);
  }).catch((err) => {
    const detail = err.ffCode === 'INVALID_CONFIG' || /^rules\.json|^state\.json/.test(err.message)
      ? err.message + '\n\n数据目录：' + SUPPORT : 'FileFilter 无法启动。';
    failApp('main.startup', err, detail);
  });
}

process.on('uncaughtException', (err) => failApp('main.exception', err));
process.on('unhandledRejection', (err) => showBackground('main.rejection', '应用任务失败', err));
app.on('child-process-gone', (_event, details) => {
  if (details.reason !== 'clean-exit') showBackground('main.child_gone', '应用子进程退出', {
    ffCode: details.reason.toUpperCase().replaceAll('-', '_'),
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  quitting = true;
  clearTimeout(recognitionStart);
  clearTimeout(recognitionTimer);
  if (timer) clearInterval(timer);
  stopWatcher();
  engine?.semantic.flushCache({ force: true });
});

nativeTheme.on('updated', () => {
  const payload = { source: themeSource, theme: resolveTheme(themeSource) };
  if (win && !win.isDestroyed()) {
    win.webContents.send('ff:theme', payload);
  }
});
