'use strict';

const hardware = (() => {
  const dial = document.getElementById('filter-dial');
  const movement = document.getElementById('flow-motion');
  const screenFiles = document.getElementById('screen-files');
  const drawer = document.getElementById('flow-file-drawer');
  const drawerList = document.getElementById('flow-file-list');
  const filters = ['active', 'pending', 'due'];
  const labels = ['全部', '待整理', '已到期'];
  const dialStops = [-32, 0, 32];
  const buttons = [...document.querySelectorAll('#filters [data-filter]')];
  const alignDial = () => {
    const box = dial.getBoundingClientRect();
    if (!box.width || drag) return;
    buttons.forEach((button, i) => {
      const label = button.getBoundingClientRect();
      dialStops[i] = Math.atan2(label.left + label.width / 2 - box.left - box.width / 2,
        box.top + box.height / 2 - label.top - label.height / 2) * 180 / Math.PI;
    });
    showFilter(selected);
  };
  let selected = 0;
  let drag = null;
  let filesKey = '';
  let contextKey = '';
  let listScroll = 0;
  let limit = 36;
  let lastScreen;
  let drawerKey = '';
  let drawerPath;
  let scrollbarTimer;

  screenFiles.addEventListener('scroll', () => {
    screenFiles.dataset.scrolling = '';
    clearTimeout(scrollbarTimer);
    scrollbarTimer = setTimeout(() => delete screenFiles.dataset.scrolling, 650);
  }, { passive: true });

  const alignment = new ResizeObserver(alignDial);
  [dial, ...buttons].forEach(node => alignment.observe(node));

  function showFilter(index) {
    selected = index;
    dial.style.setProperty('--dial-angle', dialStops[index] + 'deg');
    dial.setAttribute('aria-valuenow', index);
    dial.setAttribute('aria-valuetext', labels[index]);
  }

  function choose(index) {
    const value = Math.max(0, Math.min(filters.length - 1, index));
    if (value === selected) return;
    document.querySelector('[data-filter="' + filters[value] + '"]').click();
  }

  function angleAt(event) {
    const box = dial.getBoundingClientRect();
    return Math.atan2(event.clientX - box.left - box.width / 2, box.top + box.height / 2 - event.clientY) * 180 / Math.PI;
  }

  dial.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    const angle = angleAt(event);
    drag = { id: event.pointerId, angle, position: dialStops[selected] };
    dial.setPointerCapture(event.pointerId);
    dial.dataset.dragging = 'true';
  });
  dial.addEventListener('pointermove', (event) => {
    if (drag?.id !== event.pointerId) return;
    const angle = angleAt(event);
    const delta = (angle - drag.angle + 540) % 360 - 180;
    drag.angle = angle;
    drag.position = Math.max(dialStops[0], Math.min(dialStops[2], drag.position + delta));
    choose(drag.position < (dialStops[0] + dialStops[1]) / 2 ? 0
      : drag.position > (dialStops[1] + dialStops[2]) / 2 ? 2 : 1);
    dial.style.setProperty('--dial-angle', drag.position + 'deg');
  });
  dial.addEventListener('lostpointercapture', () => {
    drag = null;
    delete dial.dataset.dragging;
    alignDial();
  });
  dial.addEventListener('keydown', (event) => {
    const targets = { ArrowLeft: selected - 1, ArrowDown: selected - 1, ArrowRight: selected + 1,
      ArrowUp: selected + 1, Home: 0, End: 2 };
    if (!Object.hasOwn(targets, event.key)) return;
    event.preventDefault();
    choose(targets[event.key]);
  });
  dial.addEventListener('wheel', (event) => {
    if (document.activeElement !== dial || Math.abs(event.deltaY) < 5) return;
    event.preventDefault();
    choose(selected + Math.sign(event.deltaY));
  }, { passive: false });

  function fileButton(row, { preview = false, interactive, detail = false, source = '' }) {
    const file = ui.esc(row.path);
    const action = preview ? 'flow-preview' : 'screen-file';
    const cloud = row.state === 'cloud';
    const suggestion = cloud && (row.dest || row.suggestion) ? flow.folderName(row.dest || row.suggestion) : '';
    const label = [row.name, source, row.moving ? '正在下载并移动' : cloud && row.note,
      suggestion && (row.assigned || row.adopted ? '归入 ' : '建议归入 ') + suggestion].filter(Boolean).join(' · ');
    const title = '<span class="screen-file-name">' + ui.esc(row.name) + '</span>';
    const summary = suggestion ? '<span class="screen-file-summary">' + title
      + '<small>' + ui.glyph('folder') + ui.esc(suggestion) + '</small></span>' : title;
    return '<button type="button" class="screen-file" data-action="' + action
      + '" data-flow-file="' + file + '" data-value="' + file + '"'
      + (row.isDir ? ' data-folder-context="' + file + '"' : '')
      + (interactive ? ' aria-pressed="false"' : '')
      + (interactive && !preview && !row.review && !row.moving && row.state !== 'skipped' ? ' draggable="true"' : '')
      + (row.moving ? ' aria-busy="true"' : '')
      + ' title="' + ui.esc(label) + '" aria-label="' + ui.esc((preview && !cloud ? '预览 ' : '') + label) + '">'
      + ui.fileIcon(row, true) + (detail ? '<span class="flow-file-copy"><strong>' + ui.esc(row.name)
      + '</strong><small>' + ui.esc([cloud ? row.note : row.size, source].filter(Boolean).join(' · ')) + '</small></span>' : summary)
      + (preview ? ui.glyph('scan') : '') + '</button>';
  }

  function select(list, path) {
    for (const card of list.querySelectorAll('[data-flow-file][aria-pressed]')) {
      const pressed = String(card.dataset.flowFile === path);
      if (card.getAttribute('aria-pressed') !== pressed) card.setAttribute('aria-pressed', pressed);
    }
  }

  function renderDrawer(folder, selected, sources) {
    drawer.inert = !folder;
    if (!folder) return;
    const key = JSON.stringify([folder.path, sources, folder.rows.map(({ path, name, version, review, moving }) => [path, name, version, review, moving])]);
    if (drawerKey !== key) {
      drawerKey = key;
      const sameFolder = drawerPath === folder.path;
      const scroll = drawerList.scrollTop;
      const focused = drawerList.contains(document.activeElement) ? document.activeElement.dataset.flowFile : null;
      drawerPath = folder.path;
      const title = document.getElementById('flow-file-title');
      title.textContent = ui.leaf(folder.path);
      title.title = folder.path;
      const path = document.getElementById('flow-file-path');
      path.textContent = folder.path;
      path.title = folder.path;
      const count = document.getElementById('flow-file-count');
      count.textContent = ui.integer(folder.rows.length);
      const cloudCount = folder.rows.filter((row) => row.state === 'cloud').length;
      count.setAttribute('aria-label', cloudCount
        ? count.textContent + ' 个文件，其中 ' + ui.integer(cloudCount) + ' 个为云端建议'
        : count.textContent + ' 个待归档文件');
      drawerList.innerHTML = folder.rows.map((row) => fileButton(row, {
        interactive: true, detail: true, source: sources.length ? flow.sourceLabel(row.origin, sources) : '',
      })).join('');
      drawerList.scrollTop = sameFolder ? scroll : 0;
      if (sameFolder && focused) drawerList.querySelector('[data-flow-file="' + CSS.escape(focused) + '"]')?.focus({ preventScroll: true });
      thumbnails.observe(drawerList);
    }
    select(drawerList, selected);
  }

  function renderScreen(screen) {
    lastScreen = screen;
    const { rows, name, path, file, interactive, selected } = screen;
    const count = document.getElementById('screen-count');
    count.textContent = ui.integer(rows.length).padStart(2, '0');
    count.setAttribute('aria-label', ui.integer(rows.length) + ' 个文件');
    const folder = document.getElementById('screen-folder');
    folder.hidden = !name;
    folder.textContent = name;
    folder.title = path ? ui.shortPath(path) : name;

    const context = JSON.stringify([name, path, interactive]);
    if (context !== contextKey) {
      contextKey = context;
      limit = 36;
      listScroll = 0;
    } else if (!screenFiles.classList.contains('show-preview')) {
      listScroll = screenFiles.scrollLeft;
    }
    const items = file ? [file] : rows.slice(0, limit);
    const key = JSON.stringify([context, file?.path, rows.length,
      items.map((row) => [row.path, row.name, row.version, row.review, row.state, row.suggestion, row.moving])]);
    if (key === filesKey) { select(screenFiles, selected); return; }
    filesKey = key;
    if (file) {
      screenFiles.innerHTML = fileButton(file, { preview: true, interactive });
    } else {
      screenFiles.innerHTML = items.map((row) => fileButton(row, { interactive })).join('')
        + (rows.length > limit ? ui.button('screen-more', '显示更多') : '')
        + (!items.length ? '<span class="screen-empty">没有文件</span>' : '');
    }
    screenFiles.classList.toggle('show-preview', Boolean(file));
    screenFiles.scrollLeft = file ? 0 : listScroll;
    thumbnails.observe(screenFiles);
    select(screenFiles, selected);
  }

  function render({ filter, screen }) {
    showFilter(Math.max(0, filters.indexOf(filter)));
    renderScreen(screen);
  }

  function more() {
    if (!lastScreen) return;
    limit += 36;
    renderScreen(lastScreen);
  }

  function setMotion(value) {
    movement.setAttribute('aria-checked', String(value));
    localStorage.setItem('ff-flow-motion', String(value));
  }

  return { render, renderDrawer, more, setMotion, movement };
})();
