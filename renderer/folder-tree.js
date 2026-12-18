'use strict';

const folderTree = (() => {
  const graph = document.getElementById('flow-mode');
  const stage = document.getElementById('flow-stage');
  const panel = document.getElementById('folder-tree');
  const destinations = document.getElementById('flow-destinations');
  const sort = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
  let hierarchy = [];
  let request = 0;
  let hoverTimer;
  let hoveredFolder;

  const clock = document.getElementById('frequent-button');
  const isFrequent = () => hierarchy[0] === 'frequent';
  async function frequent(drag = false) {
    if (isFrequent()) { if (!drag) hide({ focus: true }); return; }
    stopHover();
    const id = ++request;
    if (!open(['frequent'])) return;
    clock.setAttribute('aria-expanded', 'true');
    panel.setAttribute('aria-label', '常用去向');
    panel.innerHTML = '<header>' + ui.glyph('clock') + '<strong>常用去向</strong>'
      + ui.iconButton('flow-close-tree', 'close', '关闭常用去向', 'small')
      + '</header><div class="tree-content" aria-live="polite"><p>正在读取…</p></div>';
    position();
    const content = panel.querySelector('.tree-content');
    try {
      const rows = await window.ff.frequent();
      if (request !== id) return;
      content.innerHTML = rows.length ? '<ul>' + rows.map(({ path, count }) =>
        '<li><button type="button" class="child-folder frequent-row" data-flow-drop="folder" data-action="board-add" data-value="'
        + ui.esc(path) + '" data-folder-context="' + ui.esc(path) + '" title="' + ui.esc(ui.shortPath(path))
        + ' · 近 30 天归档 ' + count + ' 项">' + ui.glyph('folder') + '<span>' + ui.esc(flow.folderName(path))
        + '</span><small>' + ui.integer(count) + '</small></button></li>').join('') + '</ul>' : '<p>近 30 天暂无归档</p>';
    } catch { if (request === id) content.innerHTML = '<p>无法读取归档记录</p>'; }
  }

  function anchor() {
    if (isFrequent()) return clock;
    return [...destinations.querySelectorAll('.flow-target-row')].find((el) => el.dataset.value === hierarchy[0]);
  }

  function position() {
    if (panel.hidden) return;
    const row = anchor();
    if (!row) { hide(); return; }
    if (graph.classList.contains('tree-overlay')) {
      const bank = destinations.parentElement;
      panel.style.right = (stage.clientWidth - bank.offsetLeft + 9) + 'px';
    }
    const top = (row.getBoundingClientRect().top - stage.getBoundingClientRect().top) / flow.boardScale();
    panel.style.top = Math.max(1, Math.min(top, stage.clientHeight - panel.offsetHeight - 4)) + 'px';
  }

  function stopHover() {
    clearTimeout(hoverTimer);
    hoveredFolder = null;
  }

  function hide({ focus = false } = {}) {
    stopHover();
    request += 1;
    const target = isFrequent() ? clock : anchor()?.querySelector('.flow-target');
    clock.setAttribute('aria-expanded', 'false');
    panel.setAttribute('aria-label', '子文件夹');
    hierarchy = [];
    panel.hidden = true;
    graph.classList.remove('has-folder-tree', 'tree-overlay');
    panel.style.removeProperty('right');
    if (focus) target?.focus();
  }

  const childRow = ({ path, name }) => '<li><button type="button" class="child-folder" data-action="flow-subfolder" data-flow-drop="folder"'
    + ' data-value="' + ui.esc(path) + '" data-folder-context="' + ui.esc(path) + '" title="' + ui.esc(ui.shortPath(path)) + '">'
    + ui.glyph('folder') + '<span>' + ui.esc(name) + '</span></button>'
    + ui.iconButton('flow-deeper', 'chevron', '查看子文件夹', 'small', path) + '</li>';

  function open(parts) {
    hierarchy = parts;
    if (!anchor()) { hide(); return false; }
    graph.classList.add('tree-overlay');
    graph.classList.add('has-folder-tree');
    if (panel.hidden) {
      panel.getAnimations().forEach((animation) => animation.cancel());
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
        panel.animate([{ opacity: 0, translate: '4px 0' }, { opacity: 1, translate: '0 0' }],
          { duration: 180, easing: 'cubic-bezier(.2,.75,.25,1)' });
      }
    }
    panel.hidden = false;
    return true;
  }

  async function show(parts, { focus = false } = {}) {
    const id = ++request;
    if (!open(parts)) return;
    const folder = parts.at(-1);
    panel.innerHTML = '<header>'
      + (parts.length > 1 ? ui.iconButton('flow-up', 'chevron', '上一级', 'small tree-back') : ui.glyph('folder'))
      + '<strong title="' + ui.esc(ui.shortPath(folder)) + '">' + ui.esc(ui.leaf(folder)) + '</strong>'
      + ui.iconButton('flow-close-tree', 'close', '关闭子文件夹', 'small') + '</header>'
      + '<div class="tree-content" aria-live="polite"></div>';
    position();
    if (focus) panel.querySelector('[data-action="flow-close-tree"]').focus({ preventScroll: true });
    let content;
    try {
      const rows = await window.ff.folderChildren(folder);
      rows.sort((a, b) => sort.compare(a.name, b.name));
      content = rows.length ? '<ul>' + rows.map(childRow).join('') + '</ul>' : '<p>无子文件夹</p>';
    } catch (_) {
      content = '<p>无法读取子文件夹</p>';
    }
    if (request !== id) return;
    panel.querySelector('.tree-content').innerHTML = content;
    position();
  }

  function hover(target) {
    if (isFrequent()) return;
    const row = target?.closest('.flow-target-row');
    const folder = row?.matches('[data-flow-drop="folder"]') ? row.dataset.value : null;
    if (folder === hoveredFolder) return;
    stopHover();
    if (!folder || folder === hierarchy[0]) return;
    hoveredFolder = folder;
    hoverTimer = setTimeout(() => {
      if (graph.classList.contains('dragging') && hoveredFolder === folder) show([folder]);
    }, 1200);
  }

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && isFrequent()) { event.preventDefault(); hide({ focus: true }); }
  });
  new ResizeObserver(position).observe(stage);
  new MutationObserver(position).observe(destinations, { childList: true });
  graph.addEventListener('flow-camera-change', position);
  panel.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    hide({ focus: true });
  });
  return {
    hide, hover, frequent,
    deeper: (folder) => show([...hierarchy, folder], { focus: true }),
    up: () => show(hierarchy.slice(0, -1), { focus: true }),
  };
})();
