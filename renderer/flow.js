'use strict';

// Keep layout, camera movement, and particle animation independent.
const flow = (() => {
  const root = document.getElementById('flow-mode');
  const board = document.getElementById('flow-board');
  const world = document.getElementById('flow-world');
  const resetView = document.getElementById('flow-reset-view');
  const stage = document.getElementById('flow-stage');
  const origin = document.getElementById('flow-origin');
  const pendingCard = document.getElementById('flow-pending');
  const allSources = document.getElementById('flow-all-sources');
  const sourceHeading = document.getElementById('flow-source-heading');
  const destinations = document.getElementById('flow-destinations');
  const destinationBank = destinations.parentElement;
  const ribbons = document.getElementById('flow-ribbons');
  const movingLights = document.getElementById('flow-particles');
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const bin = /\/(待分类|待归类|未匹配)\/?$/;
  let folders = [];
  let lastGroup;
  let graphKey;
  let originKey;
  let ribbonKey;
  let frame = 0;
  let layoutDirty = true;
  let viewDirty = true;
  let edges = [];
  let destinationOffset = 0;
  let paintedOffset = 0;
  let destinationLimit = 0;
  let destinationToReveal = null;
  let stageHeight = 0;
  let stageTop = 0;
  let bankBottom = 0;
  let boardHeight = 0;
  let motionBands = [];
  let visible = false;
  let particlesEnabled = true;
  let sidebarMoving = false;
  let motionHold = 0;
  let motionSource = '';
  let deferredRender = null;
  let holdTimer;
  let selectedRoute = null;
  let dragRoute = null;
  let selectedSource = '';
  let selectedTarget = '';
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  let grabbed = null;

  function paintView() {
    viewDirty = false;
    const { clientWidth, clientHeight } = board;
    if (!clientWidth || !clientHeight) return false;
    boardHeight = clientHeight;
    const bound = (offset, size) => {
      const edge = size * (1 - zoom);
      const margin = Math.min(88, size * .18);
      return Math.max(Math.min(0, edge) - margin, Math.min(Math.max(0, edge) + margin, offset));
    };
    panX = bound(panX, clientWidth);
    panY = bound(panY, clientHeight);
    const moved = zoom !== 1 || panX !== 0 || panY !== 0;
    const transform = moved ? `translate(${panX}px, ${panY}px) scale(${zoom})` : '';
    resetView.hidden = !moved;
    if (world.style.transform === transform) return false;
    world.style.transform = transform;
    return true;
  }

  board.addEventListener('wheel', (event) => {
    const { ctrlKey, deltaMode, deltaX, deltaY, shiftKey, target } = event;
    const vertical = !shiftKey && Math.abs(deltaY) >= Math.abs(deltaX);
    const list = target.closest('.flow-source-list, .flow-file-list, .folder-tree');
    if (!ctrlKey && vertical && list?.scrollHeight > list?.clientHeight) return;
    if (event.defaultPrevented) return;
    const unit = deltaMode === 1 ? 16 : deltaMode === 2 ? stageHeight : 1;
    if (!ctrlKey && vertical && target.closest('.flow-target-bank, .flow-heading-target')) {
      event.preventDefault();
      moveDestinations(destinationOffset + deltaY * unit / zoom);
      return;
    }
    if (root.classList.contains('dragging')) return;
    event.preventDefault();
    if (ctrlKey) {
      const fit = Math.max(.3, Math.min(.7, boardHeight / (stageTop + bankBottom + 4)));
      const next = Math.max(fit, Math.min(2.4, zoom * Math.exp(-deltaY * unit * .008)));
      const rect = board.getBoundingClientRect();
      const x = (event.clientX - rect.left) * board.clientWidth / rect.width;
      const y = event.clientY - rect.top;
      panX = x - (x - panX) * next / zoom;
      panY = y - (y - panY) * next / zoom;
      zoom = next;
    } else {
      panX -= (shiftKey && !deltaX ? deltaY : deltaX) * unit;
      if (!shiftKey) panY -= deltaY * unit;
    }
    viewDirty = true;
    schedule();
  }, { passive: false });

  board.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target.closest('button, [draggable="true"], .flow-target-bank, .flow-file-drawer, .folder-tree')) return;
    grabbed = { id: event.pointerId, x: event.clientX - panX, y: event.clientY - panY };
    board.setPointerCapture(event.pointerId);
    board.setAttribute('data-panning', '');
  });
  board.addEventListener('pointermove', (event) => {
    if (grabbed?.id !== event.pointerId) return;
    panX = event.clientX - grabbed.x;
    panY = event.clientY - grabbed.y;
    viewDirty = true;
    schedule();
  });
  board.addEventListener('lostpointercapture', () => {
    grabbed = null;
    board.removeAttribute('data-panning');
  });
  resetView.addEventListener('click', () => {
    zoom = 1;
    panX = panY = 0;
    destinationOffset = 0;
    viewDirty = true;
    schedule();
  });

  function moveDestinations(next) {
    const offset = Math.min(destinationLimit, Math.max(0, next));
    if (offset === destinationOffset) return;
    destinationOffset = offset;
    schedule();
  }

  function size(bytes) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let n = Math.max(0, bytes || 0);
    let i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i += 1; }
    return (i ? n.toFixed(1) : String(n)) + ' ' + units[i];
  }

  function folderName(path) {
    const last = ui.leaf(path);
    const match = /^(\d{7,10})\s*-\s*(.+)$/.exec(last);
    if (!match) return last;
    const course = match[2].split(/\s+-\s+/)[0];
    return course === course.toUpperCase() && /[A-Z]{4}/.test(course)
      ? course.toLowerCase().replace(/\b[a-z]/g, (char) => char.toUpperCase()) : course;
  }

  function collect(rows, watch, extras = []) {
    const map = new Map();
    const sourceCounts = new Map();
    const pending = [];
    const pendingCounts = new Map();
    const active = rows.filter((row) => row.state !== 'skipped');
    for (const row of active) {
      sourceCounts.set(row.origin, (sourceCounts.get(row.origin) || 0) + 1);
      if (row.state === 'held') continue;
      const cloud = row.state === 'cloud';
      const dest = row.routeGroup;
      const routed = row.assigned || row.adopted || (row.dueState || row.state) === 'due_bin';
      if (!routed || !dest || watch.includes(dest)) {
        pending.push(row);
        pendingCounts.set(row.origin, (pendingCounts.get(row.origin) || 0) + 1);
        continue;
      }
      if (!map.has(dest)) map.set(dest, { path: dest, rows: [], bytes: 0, cloud: 0, routes: new Map() });
      const group = map.get(dest);
      group.rows.push(row);
      group.bytes += row.bytes || 0;
      if (cloud) group.cloud += 1;
      if (!group.routes.has(row.origin)) group.routes.set(row.origin, { count: 0, bytes: 0, cloud: 0 });
      const route = group.routes.get(row.origin);
      route.count += 1;
      route.bytes += row.bytes || 0;
      if (cloud) route.cloud += 1;
    }
    for (const path of extras) {
      if (!watch.includes(path) && !map.has(path)) {
        map.set(path, { path, rows: [], bytes: 0, cloud: 0, routes: new Map() });
      }
    }
    const list = [...map.values()].sort((a, b) => b.rows.length - a.rows.length || b.bytes - a.bytes);
    return { list, pending, pendingCounts, sourceCounts };
  }

  function sourceLabel(path, watch = []) {
    const name = ui.leaf(path);
    if (watch.some((other) => other !== path && ui.leaf(other) === name)) {
      if (name === 'Downloads' && /^[A-Za-z]:/.test(path)
        && !watch.some(other => other !== path && ui.leaf(other) === name && other.slice(0, 2) === path.slice(0, 2))) {
        return path.slice(0, 2) + ' 下载';
      }
      return ui.shortPath(path);
    }
    return name === 'Downloads' ? '下载文件夹' : name;
  }

  function sourceIcon(path) {
    if (path.includes('/Library/CloudStorage/') || path.includes('/Mobile Documents/com~apple~CloudDocs')) return 'cloud';
    if (path.startsWith('/Volumes/')) return 'drive';
    return ui.leaf(path) === 'Downloads' ? 'inbox' : 'folder';
  }

  function sourceCard(path, watch, group, state) {
    const multi = watch.length > 1;
    const label = sourceLabel(path, watch);
    const count = group.sourceCounts.get(path) || 0;
    const status = state === 'offline' ? '离线' : state === 'denied' ? '无法访问' : '';
    const waiting = group.pendingCounts.get(path) || 0;
    const summary = label + '，' + (status || ui.integer(count) + ' 项，待分配 ' + ui.integer(waiting) + ' 项');
    return '<button type="button" class="flow-source" data-action="' + (multi ? 'flow-select-source' : 'flow-source') + '"'
      + ' data-value="' + ui.esc(path) + '" data-folder-origin data-folder-context="' + ui.esc(path) + '"'
      + (status ? ' data-unavailable' : ' data-flow-drop="source"')
      + ' aria-label="' + ui.esc(summary) + '" title="' + ui.esc(ui.shortPath(path) + ' · ' + summary) + '">'
      + '<span class="flow-source-icon">' + ui.glyph(sourceIcon(path)) + '</span><span class="flow-source-number">'
      + (status || ui.integer(count)) + '</span><span class="flow-source-label">' + ui.esc(label) + '</span>'
      + (multi && !status ? '<span class="source-waiting">待分配 <b>' + ui.integer(waiting) + '</b></span>' : '')
      + '</button>';
  }

  function render(data, { immediate = false } = {}) {
    const { group, watch, source, pending, denied, offline, selectedFolder, drawer, showPending } = data;
    root.classList.toggle('has-route-files', Boolean(drawer));
    if (!immediate && visible && Date.now() < motionHold && source === motionSource) {
      deferredRender = data;
      return;
    }
    if (immediate) deferredRender = null;
    motionSource = source;
    const { list } = group;
    const multi = watch.length > 1;
    root.classList.toggle('has-multiple-sources', multi);
    sourceHeading.hidden = multi;
    allSources.hidden = !multi;
    allSources.setAttribute('aria-pressed', String(!source && !selectedFolder && !showPending));
    folders = list;
    const status = (path) => offline.includes(path) ? 'offline' : denied.includes(path) ? 'denied' : '';
    const nextOrigins = JSON.stringify(watch.map((path) => [path, status(path)]));
    let nodesChanged = false;
    if (nextOrigins !== originKey) {
      nodesChanged = true;
      originKey = nextOrigins;
      const focused = origin.contains(document.activeElement) ? document.activeElement : null;
      const scroll = origin.querySelector('.flow-source-list')?.scrollTop || 0;
      const cards = watch.map((path) => sourceCard(path, watch, group, status(path))).join('');
      origin.innerHTML = multi ? '<div class="flow-source-list">' + cards + '</div>' : cards;
      const list = origin.querySelector('.flow-source-list');
      if (list) list.scrollTop = scroll;
      if (focused?.dataset.value) originCard(focused.dataset.value)?.focus({ preventScroll: true });
      else if (focused) origin.querySelector('.flow-source')?.focus({ preventScroll: true });
    }
    const nextGraph = JSON.stringify(list.map((f) => [f.path, Boolean(f.rows.length)]));
    if (nextGraph !== graphKey) {
      nodesChanged = true;
      graphKey = nextGraph;
      destinationBank.style.setProperty('--flow-destination-count', Math.max(1, list.length));
      const previousTargets = new Set([...destinations.children].map((row) => row.dataset.value));
      const destinationHadFiles = previousTargets.size > 0;
      destinations.innerHTML = list.map((folder, i) => {
        const name = folderName(folder.path);
        return '<div class="flow-target-row" data-folder-index="' + i + '" data-value="' + ui.esc(folder.path) + '"'
          + (folder.rows.length > 2 ? ' data-loaded="true"' : '')
          + ' data-folder-context="' + ui.esc(folder.path) + '"' + (!bin.test(folder.path) ? ' data-flow-drop="folder"' : '') + '><button type="button" class="flow-target"'
          + (bin.test(folder.path) ? '' : ' data-flow-drop="folder"')
          + ' data-action="flow-target" data-value="' + ui.esc(folder.path) + '"'
          + ' data-folder-context="' + ui.esc(folder.path) + '"'
          + ' title="' + ui.esc(ui.shortPath(folder.path)) + '"><span class="flow-target-icon">'
          + ui.glyph('folder') + '</span><span class="flow-target-copy"><strong>' + ui.esc(name)
          + '</strong><small>' + ui.esc(size(folder.bytes)) + '</small></span><span class="flow-target-volume">'
          + '<span class="flow-target-cloud" role="img" hidden>' + ui.glyph('cloud') + '</span><span class="flow-target-count" aria-label="'
          + ui.integer(folder.rows.length) + ' 项">' + ui.integer(folder.rows.length) + '</span></span></button>'
          + (!folder.rows.length ? ui.iconButton('board-remove', 'close', '从画板移除', 'small flow-screen-arrow', folder.path)
          : '<button type="button" class="flow-screen-arrow icon-button small" data-action="flow-drawer"'
          + ' data-value="' + ui.esc(folder.path) + '" aria-label="查看 ' + ui.esc(name) + ' 的待归档文件" title="待归档文件"'
          + ' aria-expanded="false" aria-controls="flow-file-drawer">'
          + ui.glyph('chevron') + '</button>')
          + '</div>';
      }).join('') || '<p class="flow-no-targets">暂无去向</p>';
      if (destinationHadFiles && !reduceMotion.matches) {
        for (const row of destinations.querySelectorAll('.flow-target-row')) {
          if (!previousTargets.has(row.dataset.value)) {
            row.animate([{ opacity: .3 }, { opacity: 1 }],
              { duration: 210, easing: 'cubic-bezier(.2,.75,.25,1)' });
          }
        }
      }
    }

    for (const row of destinations.querySelectorAll('.flow-target-row')) {
      const folder = folders[Number(row.dataset.folderIndex)];
      const scope = source ? folder.routes.get(source) : { count: folder.rows.length, bytes: folder.bytes, cloud: folder.cloud };
      const target = row.querySelector('.flow-target');
      const count = scope?.count || 0;
      const counter = target.querySelector('.flow-target-count');
      const label = ui.integer(count);
      if (counter.textContent !== label) {
        counter.textContent = label;
        counter.setAttribute('aria-label', label + ' 项');
      }
      const cloud = target.querySelector('.flow-target-cloud');
      if (cloud.hidden === Boolean(scope?.cloud)) cloud.hidden = !scope?.cloud;
      if (scope?.cloud) {
        const status = ui.integer(scope.cloud) + ' 项仅在云端';
        if (cloud.title !== status) {
          cloud.title = status;
          cloud.setAttribute('aria-label', status);
        }
      }
      const amount = target.querySelector('.flow-target-copy small');
      const bytes = size(scope?.bytes);
      if (amount.textContent !== bytes) amount.textContent = bytes;
      row.toggleAttribute('data-loaded', count > 2);
      target.setAttribute('aria-pressed', String(target.dataset.value === selectedFolder));
    }
    for (const arrow of destinations.querySelectorAll('[data-action="flow-drawer"]')) {
      arrow.setAttribute('aria-expanded', String(arrow.dataset.value === drawer));
    }
    const scopeLabel = source ? sourceLabel(source, watch) : multi ? '全部来源' : sourceLabel(watch[0] || '');
    const pendingScope = pendingCard.querySelector('small');
    if (pendingScope.textContent !== scopeLabel) pendingScope.textContent = scopeLabel;
    pendingCard.title = scopeLabel + ' · 待分配 ' + ui.integer(pending) + ' 项';
    const pendingArrow = pendingCard.nextElementSibling;
    pendingArrow.setAttribute('aria-expanded', String(drawer === 'pending'));
    pendingArrow.disabled = !group.pending.length && drawer !== 'pending';
    pendingCard.setAttribute('aria-pressed', String(!selectedFolder && showPending));
    const pendingCount = pendingCard.querySelector('strong');
    const count = ui.integer(pending);
    if (pendingCount.textContent !== count) pendingCount.textContent = count;
    for (const card of origin.querySelectorAll('.flow-source')) {
      const path = card.dataset.value;
      if (!status(path)) {
        const total = ui.integer(group.sourceCounts.get(path) || 0);
        const waiting = ui.integer(group.pendingCounts.get(path) || 0);
        const number = card.querySelector('.flow-source-number');
        const pending = card.querySelector('.source-waiting b');
        if (number.textContent !== total) number.textContent = total;
        if (pending && pending.textContent !== waiting) pending.textContent = waiting;
        const summary = sourceLabel(path, watch) + '，' + total + ' 项，待分配 ' + waiting + ' 项';
        card.setAttribute('aria-label', summary);
        card.title = ui.shortPath(path) + ' · ' + summary;
      }
      card.setAttribute('aria-pressed', String(multi ? path === source : !selectedFolder && !showPending));
    }
    if (nodesChanged) paintHighlight();
    if (group !== lastGroup) {
      lastGroup = group;
      scheduleLayout();
    }
  }

  function originCard(path) {
    return origin.querySelector('.flow-source[data-value="' + CSS.escape(path) + '"]');
  }

  function schedule() {
    if (!visible || document.hidden || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const moved = viewDirty && paintView();
      const redraw = layoutDirty && !sidebarMoving;
      if (redraw) measureRoutes();
      if (moved || redraw) {
        destinationLimit = Math.max(0, bankBottom + 4 - ((boardHeight - panY) / zoom - stageTop));
        destinationOffset = Math.min(destinationOffset, destinationLimit);
      }
      if (destinationToReveal) {
        revealDestination(destinationToReveal);
        destinationToReveal = null;
      }
      const shifted = paintedOffset !== destinationOffset;
      if (shifted) {
        paintedOffset = destinationOffset;
        destinationBank.style.transform = paintedOffset ? `translate3d(0, ${-paintedOffset}px, 0)` : '';
      }
      if (redraw || shifted) paintRoutes();
      if (redraw || shifted || moved) updateVisibleLights();
      if (moved || shifted) board.dispatchEvent(new Event('flow-camera-change', { bubbles: true }));
    });
  }

  function scheduleLayout() {
    layoutDirty = true;
    schedule();
  }

  function measureRoutes() {
    layoutDirty = false;
    const box = stage.getBoundingClientRect();
    if (!box.width || !box.height) return;
    stageHeight = box.height / zoom;
    const width = parseFloat(getComputedStyle(stage).width);
    const horizontalScale = box.width / width;
    const viewBox = '0 0 ' + width + ' ' + stageHeight;
    if (ribbons.getAttribute('viewBox') !== viewBox) {
      ribbons.setAttribute('viewBox', viewBox);
      movingLights.setAttribute('viewBox', viewBox);
    }
    stageTop = (box.top - board.getBoundingClientRect().top - panY) / zoom;
    bankBottom = destinationBank.offsetTop + destinationBank.offsetHeight;

    const bounds = (element, shift = 0) => {
      const rect = element.getBoundingClientRect();
      return {
        left: (rect.left - box.left) / horizontalScale,
        right: (rect.right - box.left) / horizontalScale,
        top: (rect.top - box.top) / zoom + shift,
        bottom: (rect.bottom - box.top) / zoom + shift,
        height: rect.height / zoom,
      };
    };
    const sourceList = origin.querySelector('.flow-source-list');
    const sources = new Map([...origin.querySelectorAll('.flow-source')].map((card) => [card.dataset.value, bounds(card)]));
    let maxCount = 1;
    let maxBytes = 1;
    for (const folder of folders) {
      for (const { count, bytes } of folder.routes.values()) {
        maxCount = Math.max(count, maxCount);
        maxBytes = Math.max(bytes, maxBytes);
      }
    }
    edges = folders.flatMap((folder, index) => {
      const to = bounds(destinations.children[index], paintedOffset);
      return [...folder.routes].flatMap(([path, route]) => {
        const from = sources.get(path);
        if (!from) return [];
        const width = 7 + 27 * Math.pow(.6 * route.count / maxCount + .4 * route.bytes / maxBytes, .72);
        return [{ path, folder, from, to, count: route.count, suggestOnly: route.cloud === route.count, width }];
      });
    });
    const pendingBounds = bounds(pendingCard);
    const pendingTarget = { path: 'pending' };
    for (const [path, from] of sources) {
      const count = lastGroup?.pendingCounts.get(path);
      if (!count) continue;
      edges.push({ path, from, to: pendingBounds, folder: pendingTarget, count, pending: true,
        width: Math.min(14, 4 + Math.sqrt(count) * 2.2) });
    }
    const gap = 2;
    const fromGroups = Map.groupBy(edges, (edge) => edge.from);
    const toGroups = Map.groupBy(edges, (edge) => edge.to);
    for (const group of toGroups.values()) group.sort((a, b) => a.from.top - b.from.top);
    const widths = (group) => group.reduce((sum, edge) => sum + edge.width, 0);
    const fit = (groups, inset, key) => {
      for (const [rect, group] of groups) {
        const scale = Math.min(1, Math.max(1, rect.height - inset) / (widths(group) + gap * (group.length - 1)));
        for (const edge of group) edge[key] = scale;
      }
    };
    fit(fromGroups, sourceList ? 11 : 28, 'sourceScale');
    fit(toGroups, 12, 'targetScale');
    for (const edge of edges) edge.width *= Math.min(edge.sourceScale, edge.targetScale);
    const centers = (groups, key) => {
      for (const [rect, group] of groups) {
        const total = widths(group);
        const padding = Math.max(0, Math.min(gap, (rect.height - total) / Math.max(1, group.length - 1)));
        let cursor = rect.top + (rect.height - total - padding * (group.length - 1)) / 2;
        for (const edge of group) {
          edge[key] = cursor + edge.width / 2;
          cursor += edge.width + padding;
        }
      }
    };
    centers(fromGroups, 'y1');
    centers(toGroups, 'y2');

    const nextRibbon = JSON.stringify([reduceMotion.matches,
      edges.map(({ path, folder, count, suggestOnly }) => [path, folder.path, count, suggestOnly])]);
    if (ribbonKey !== nextRibbon) {
      ribbonKey = nextRibbon;
      mountRibbons();
    }
    const bands = ribbons.querySelectorAll('.flow-band');
    edges.forEach((edge, index) => {
      edge.paths = bands[index].children;
      edge.paths[0].setAttribute('stroke-width', edge.width + 10);
      edge.start = edge.from.right - 6;
      edge.end = edge.to.left + 3;
      const dx = edge.end - edge.start;
      edge.first = edge.start + dx * .31;
      edge.second = edge.end - dx * .32;
      edge.sag = Math.min(17, dx * .055);
      // With the details pane open there may be too little horizontal room.
      // Fan into the upper edge of the shared node instead of a vertical hairline.
      if (edge.pending && dx < 74 && edge.y1 < edge.to.top - 12) {
        const offset = (edge.to.top + edge.to.height / 2) - edge.y2;
        edge.port = edge.to.left + (edge.to.right - edge.to.left) / 2 + offset;
      }
    });
  }

  function mountRibbons() {
    const defs = '<defs><linearGradient id="flow-silver"><stop stop-color="#878d94"/>'
      + '<stop offset="54%" stop-color="#c2c8d0"/><stop offset="100%" stop-color="#959ba3"/></linearGradient>'
      + '<linearGradient id="flow-glass-color"><stop class="band-start"/>'
      + '<stop class="band-middle" offset="55%"/><stop class="band-end" offset="100%"/></linearGradient>'
      + '<linearGradient id="flow-glass-edge"><stop stop-color="#ffe1bf" stop-opacity=".78"/>'
      + '<stop offset="42%" stop-color="#fff3da" stop-opacity=".34"/>'
      + '<stop offset="75%" stop-color="#ffd9cf" stop-opacity=".64"/>'
      + '<stop offset="100%" stop-color="#ffe3df" stop-opacity=".44"/></linearGradient>'
      + '<radialGradient id="flow-glass-glint"><stop stop-color="#fff5de" stop-opacity=".94"/>'
      + '<stop offset="100%" stop-color="#ffbb91" stop-opacity="0"/></radialGradient></defs>';
    const bands = [];
    const particles = [];
    const particleLimit = Math.max(1, Math.floor(60 / edges.length));
    edges.forEach(({ path, folder, count, suggestOnly, width, pending }, index) => {
      const id = 'flow-route-' + index;
      const paint = pending ? 'url(#flow-silver)' : 'url(#flow-glass-color)';
      const rim = pending ? '#e3e8ef' : 'url(#flow-glass-edge)';
      const scope = ' data-route="' + ui.esc(folder.path) + '" data-origin="' + ui.esc(path) + '"';
      bands.push('<g class="flow-band"' + scope + (suggestOnly ? ' data-cloud-suggestion' : '') + '>'
        + '<path class="band-glow" stroke="' + paint + '"/>'
        + '<path class="band-fill" fill="' + paint + '"/>'
        + '<path class="band-reflection" fill="' + rim + '"/>'
        + '<path class="band-refraction" fill="' + paint + '"/>'
        + '<path class="band-edge band-edge-top" stroke="' + rim + '"/>'
        + '<path class="band-edge band-edge-bottom" stroke="' + rim + '"/>'
        + '<path id="' + id + '" class="band-center"/></g>');
      if (suggestOnly || reduceMotion.matches) return;
      const particleCount = Math.min(6, 2 + count, particleLimit);
      const duration = 9 - Math.min(4, Math.log2(count + 1));
      const lights = [];
      for (let k = 0; k < particleCount; k += 1) {
        lights.push('<g class="flow-particle"' + scope + '>'
          + '<ellipse rx="' + Math.max(1.5, Math.min(8, width * .28)) + '" ry="' + Math.max(1, Math.min(3.8, width * .16))
          + '" fill="url(#flow-glass-glint)"/><circle class="particle-core" r="' + (1 + width * .012) + '"/>'
          + '<animateMotion rotate="auto" dur="' + duration + 's" repeatCount="indefinite" begin="-' + (duration * k / particleCount) + 's">'
          + '<mpath href="#' + id + '"/></animateMotion>'
          + '<animate attributeName="opacity" values="0;.8;.55;0" keyTimes="0;.15;.85;1" dur="' + duration
          + 's" repeatCount="indefinite" begin="-' + (duration * k / particleCount) + 's"/></g>');
      }
      particles.push('<g data-light-edge="' + index + '">' + lights.join('') + '</g>');
    });
    ribbons.toggleAttribute('data-many-routes', edges.length > 12);
    ribbons.innerHTML = defs + bands.join('');
    movingLights.innerHTML = particles.join('');
    motionBands = [...movingLights.children];
    paintHighlight();
    setParticles(particlesEnabled);
  }

  function updateVisibleLights() {
    const top = Math.max(0, -panY / zoom - stageTop);
    const bottom = (boardHeight - panY) / zoom - stageTop;
    for (const group of motionBands) {
      const { y2, pending } = edges[Number(group.dataset.lightEdge)];
      const center = pending ? y2 : y2 - paintedOffset;
      group.toggleAttribute('hidden', center < top - 26 || center > bottom + 26);
    }
  }

  function paintRoutes() {
    for (const { start, end, first, second, sag, width, y1, y2, paths, pending, port, to } of edges) {
      const a = y1;
      const b = pending ? y2 : y2 - paintedOffset;
      // Offset the same cubic to draw the glass faces and the particle track.
      // Fixed-size curves keep the work per route small even during a pan.
      const point = (x, y) => x + ' ' + Math.round(y * 100) / 100;
      const turn = (x, y, offset) => point(x - offset, y);
      const forward = port ? offset => 'M' + point(start, a + offset) + 'C'
        + point(port - offset, a + offset) + ',' + turn(port, to.top - 18, offset) + ',' + turn(port, to.top + 4, offset)
        : (offset) => 'M' + point(start, a + offset) + 'C' + point(first, a + sag + offset)
        + ',' + point(second, b + offset) + ',' + point(end, b + offset);
      const backward = port ? offset => 'L' + turn(port, to.top + 4, offset) + 'C'
        + turn(port, to.top - 18, offset) + ',' + point(port - offset, a + offset) + ',' + point(start, a + offset) + 'Z'
        : (offset) => 'L' + point(end, b + offset) + 'C' + point(second, b + offset)
        + ',' + point(first, a + sag + offset) + ',' + point(start, a + offset) + 'Z';
      const center = forward(0);
      const top = forward(-width * .5);
      const bottom = backward(width * .5);
      [center, top + bottom, top + backward(-width * .27), forward(width * .32) + bottom,
        top, forward(width * .5), center].forEach((d, index) => paths[index].setAttribute('d', d));
    }
  }

  function setVisible(next) {
    visible = next;
    if (!visible || document.hidden) {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      movingLights.pauseAnimations();
      return;
    }
    setParticles(particlesEnabled);
    schedule();
  }

  function paintHighlight() {
    const route = dragRoute ?? selectedRoute;
    const activeTargets = new Set();
    const activeOrigins = new Set();
    if (route) activeOrigins.add(route.origin);
    else if (!selectedTarget && selectedSource) activeOrigins.add(selectedSource);
    for (const part of stage.querySelectorAll('.flow-ribbons [data-route]')) {
      const match = route ? part.dataset.route === route.path && part.dataset.origin === route.origin
        : selectedTarget ? part.dataset.route === selectedTarget && (!selectedSource || part.dataset.origin === selectedSource)
          : Boolean(selectedSource) && part.dataset.origin === selectedSource;
      part.classList.toggle('highlighted', match);
      if (match) {
        activeTargets.add(part.dataset.route);
        activeOrigins.add(part.dataset.origin);
      }
    }
    root.toggleAttribute('data-highlight', Boolean(route || selectedTarget || selectedSource));
    pendingCard.toggleAttribute('data-route-highlight', activeTargets.has('pending') || selectedTarget === 'pending');
    for (const card of origin.querySelectorAll('.flow-source')) {
      card.toggleAttribute('data-route-highlight', activeOrigins.has(card.dataset.value));
    }
    for (const row of destinations.querySelectorAll('.flow-target-row')) {
      row.toggleAttribute('data-route-highlight', activeTargets.has(row.dataset.value)
        || row.dataset.value === (route?.path || selectedTarget));
    }
  }

  function revealDestination(route) {
    if (!route || route === 'pending') return;
    const row = destinations.querySelector('.flow-target-row[data-value="' + CSS.escape(route) + '"]');
    if (!row) return;
    const stageTop = stage.getBoundingClientRect().top;
    const viewport = board.getBoundingClientRect();
    const card = row.getBoundingClientRect();
    const top = Math.max(stageTop, viewport.top);
    if (card.top < top) moveDestinations(paintedOffset + (card.top - top) / zoom);
    else if (card.bottom > viewport.bottom - 4 * zoom) {
      moveDestinations(paintedOffset + (card.bottom - viewport.bottom) / zoom + 4);
    }
  }

  function selectRoute(route, { reveal, source, target }) {
    const changed = selectedRoute?.path !== route?.path || selectedRoute?.origin !== route?.origin
      || selectedSource !== source || selectedTarget !== target;
    selectedRoute = route;
    selectedSource = source;
    selectedTarget = target;
    if (reveal && route) {
      destinationToReveal = route.path;
      schedule();
    }
    if (changed) paintHighlight();
  }

  function focusTarget(el, source) {
    const path = el?.closest('[data-folder-index]')?.dataset.value
      ?? (el?.closest('.pending-node') ? 'pending' : null);
    dragRoute = path && source ? { path, origin: source } : null;
    paintHighlight();
  }

  function fly(from, to, name, { archived = false } = {}) {
    if (!visible || document.hidden || reduceMotion.matches || !to || !from) return;
    const a = from.getBoundingClientRect();
    const b = to.getBoundingClientRect();
    if (!a.width || !b.width) return;
    const x = a.left + a.width / 2;
    const y = a.top + a.height / 2;
    const dx = b.left + b.width / 2 - x;
    const dy = b.top + b.height / 2 - y;
    const ghost = document.createElement('div');
    ghost.className = 'flow-flight';
    ghost.innerHTML = ui.glyph(archived ? 'archive' : 'file') + '<span>' + ui.esc(name) + '</span>';
    ghost.style.left = x + 'px';
    ghost.style.top = y + 'px';
    document.body.append(ghost);
    const animation = ghost.animate([
      { transform: 'translate(-50%, -50%) scale(1)', opacity: 1 },
      { transform: 'translate(calc(-50% + ' + dx * .64 + 'px), calc(-50% + ' + (dy * .5 + 10) + 'px)) scale(.86)', opacity: .95 },
      { transform: 'translate(calc(-50% + ' + dx + 'px), calc(-50% + ' + dy + 'px)) scale(.56)', opacity: 0 },
    ], { duration: archived ? 520 : 270, easing: 'cubic-bezier(.22,.72,.27,1)' });
    animation.finished.then(() => {
      if (to.isConnected) to.animate([
        { transform: 'scale(.989)' }, { transform: 'scale(1.012)' }, { transform: 'scale(1)' },
      ], { duration: 240, easing: 'ease-out' });
    }).catch(() => {}).finally(() => ghost.remove());
  }

  function archived(items) {
    if (!visible || document.hidden || reduceMotion.matches) return;
    const targets = [...destinations.querySelectorAll('[data-folder-index]')];
    const used = new Set();
    for (const { src, dst, group } of items) {
      const folder = group || ui.parentPath(dst);
      const source = ui.parentPath(src);
      const key = JSON.stringify([source, folder]);
      if (used.has(key)) continue;
      used.add(key);
      const to = targets.find((el) => el.dataset.value === folder);
      if (!to) continue;
      const from = originCard(source);
      if (!from || !from.checkVisibility()) continue;
      fly(from, to, ui.leaf(src), { archived: true });
      motionHold = Date.now() + 550;
    }
    if (motionHold <= Date.now()) return;
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      motionHold = 0;
      const data = deferredRender;
      deferredRender = null;
      if (data && data.source === motionSource && !root.classList.contains('dragging')) render(data);
    }, 565);
  }

  const geometry = new ResizeObserver(scheduleLayout);
  geometry.observe(stage);
  geometry.observe(destinations);
  geometry.observe(origin);
  geometry.observe(pendingCard);
  new ResizeObserver(() => { viewDirty = true; scheduleLayout(); }).observe(board);
  destinations.addEventListener('focusin', (event) => {
    if (!event.target.matches(':focus-visible')) return;
    destinationToReveal = event.target.closest('.flow-target-row')?.dataset.value;
    schedule();
  });
  origin.addEventListener('scroll', scheduleLayout, { capture: true, passive: true });
  reduceMotion.addEventListener('change', scheduleLayout);
  document.addEventListener('visibilitychange', () => setVisible(visible));
  document.addEventListener('sidebar-motion-start', () => {
    sidebarMoving = true;
    setParticles(particlesEnabled);
  });
  document.addEventListener('sidebar-motion-end', () => {
    sidebarMoving = false;
    setParticles(particlesEnabled);
    schedule();
  });
  function setParticles(enabled) {
    particlesEnabled = enabled;
    if (enabled && visible && !document.hidden && !sidebarMoving) movingLights.unpauseAnimations();
    else movingLights.pauseAnimations();
  }

  function revealTarget(path) {
    destinationToReveal = path;
    scheduleLayout();
    const card = destinations.querySelector('.flow-target[data-value="' + CSS.escape(path) + '"]');
    card?.focus({ preventScroll: true });
  }

  return { collect, revealTarget, sourceLabel, folderName, render, setVisible, setParticles, selectRoute, focusTarget, fly, archived, boardScale: () => zoom };
})();
