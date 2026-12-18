'use strict';

const continuousCorners = (() => {
  const surfaces = [
    '.window', '.workbench-shell', '.workbench-recess', '.instrument', '.instrument-screen', '.hardware-keybed', '.hardware-key',
    '.flow-source', '.flow-pending', '.flow-target', '.folder-tree', '.flow-flight', '.settings-card', '.sheet', '.notice',
    '.sidebar button', '.search-box', '.button', '.icon-button', '.segmented', '.segmented button', '.file-row', '.file-glyph',
    '.preview-media', '.folder-tile', '.drop-target', '.course-row summary', '.chip', '.setting-row input',
    '.folder-list button', '.chart-track', '.insight-rank', '.rank-track', '.rank-track i',
    '.learned-pill', '.candidate-used', '.metric-track', '.metric-track i', '.evidence-score > div',
    '.source-control', '.text-switch button', '.screen-file',
    '.dial-cap > i', '.flow-folder-field', '.child-folder', '.flow-file-drawer',
  ].join(',');
  const rimmed = [
    '.instrument', '.instrument-screen', '.workbench-shell', '.workbench-recess', '.hardware-key', '.hardware-keybed',
    '.flow-source', '.flow-target', '.flow-pending', '.folder-tree', '.sheet',
    '.button', '.icon-button', '.file-row', '.search-box', '.drop-target', '.insight-rank', '.folder-list button',
    '.flow-folder-field', '.notice', '.segmented button', '.screen-file', '.flow-file-drawer',
  ].join(',');

  // Two mirrored cubic segments share a tangent and curvature at the
  // diagonal. Their straight-edge joins have zero curvature.
  const peak = 2 ** (-1 / 4);
  const midpointY = 1 - peak;
  const midpointCurvature = 3 * 2 ** (-1 / 4);
  const handle = peak - midpointY - 3 * Math.SQRT2 * midpointY ** 2 * midpointCurvature;
  const shoulder = peak - midpointY;

  // Coefficients of the first cubic in Horner order. The GPU mirrors the
  // same polynomial to get the edge position and its normal.
  const curve = [3 * handle - 3 * shoulder + peak, 3 * shoulder - 6 * handle, 3 * handle, midpointY];
  const measured = new WeakMap();

  function outline(width, height, radius) {
    const limit = Math.min(width / 2, height / 2, radius);
    const corners = [
      (x, y, r) => [width - r + x, y],
      (x, y, r) => [width - y, height - r + x],
      (x, y, r) => [r - x, height - y],
      (x, y, r) => [y, r - x],
    ];
    return corners.map((rotate, index) => {
      const r = limit;
      const point = (x, y) => rotate(x * r, y * r, r).join(' ');
      const start = (index === 0 ? 'M' : 'L') + point(0, 0);
      if (!r) return start;
      return start + ' C' + [point(handle, 0), point(shoulder, 0), point(peak, midpointY)].join(' ')
        + ' C' + [point(1, 2 * midpointY), point(1, 1 - handle), point(1, 1)].join(' ');
    }).join(' ') + 'Z';
  }

  function geometry(target, style = getComputedStyle(target)) {
    const size = measured.get(target);
    const width = size?.inlineSize || parseFloat(style.width);
    const height = size?.blockSize || parseFloat(style.height);
    const radius = Math.max(0, Math.min(width / 2, height / 2, parseFloat(style.getPropertyValue('--continuous-radius')) || 0));
    return { width, height, radius };
  }

  function insetRim(path, width, height, radius, line) {
    const inner = outline(width - 2 * line, height - 2 * line, Math.max(0, radius - line));
    return '<svg xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="none" viewBox="0 0 ' + width + ' ' + height + '">'
      + '<mask id="rim-cut" maskUnits="userSpaceOnUse" x="0" y="0" width="' + width + '" height="' + height + '">'
      + '<rect width="100%" height="100%" fill="white"/><path fill="black" d="' + inner
      + '" transform="translate(' + line + ' ' + line + ')"/></mask>'
      + '<path fill="white" mask="url(#rim-cut)" d="' + path + '"/></svg>';
  }

  const observer = new ResizeObserver((entries) => {
    const clips = new Map();
    const strokes = new Map();
    const updates = [];
    for (const { target, borderBoxSize } of entries) {
      const size = borderBoxSize[0];
      const style = getComputedStyle(target);
      measured.set(target, size);
      const { width, height, radius } = geometry(target, style);
      if (!width || !height || !radius) continue;
      const key = [width, height, radius].join(':');
      if (!clips.has(key)) clips.set(key, outline(width, height, radius));
      const path = clips.get(key);
      const clip = 'path("' + path + '")';
      const update = { target, clip };
      updates.push(update);
      if (!target.matches(rimmed)) continue;
      const line = parseFloat(style.getPropertyValue('--rim-width')) || 1;
      update.borders = ['Top', 'Right', 'Bottom', 'Left'].map((edge) => parseFloat(style['border' + edge + 'Width']) || 0);
      const rim = key + ':' + line;
      if (!strokes.has(rim)) {
        const svg = insetRim(path, width, height, radius, line);
        strokes.set(rim, 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '")');
      }
      update.stroke = strokes.get(rim);
    }
    for (const { target, clip, borders, stroke } of updates) {
      if (target.matches('.window')) {
        const fillsDisplay = window.outerWidth >= screen.width && window.outerHeight >= screen.height;
        document.documentElement.style.setProperty('--window-outline', fillsDisplay ? 'none' : clip);
        continue;
      }
      target.style.setProperty('--continuous-outline', clip);
      target.classList.add('continuous-corner');
      if (!stroke) continue;
      target.style.setProperty('--continuous-layer-inset', borders.map((value) => -value + 'px').join(' '));
      target.style.setProperty('--continuous-layer-width', borders[1] + borders[3] + 'px');
      target.style.setProperty('--continuous-layer-height', borders[0] + borders[2] + 'px');
      target.style.setProperty('--continuous-stroke', stroke);
      target.classList.add('continuous-rim');
    }
  });

  function watch(node, observe) {
    if (node.nodeType !== Node.ELEMENT_NODE || (observe ? !node.isConnected : node.isConnected)) return;
    if (node.matches(surfaces)) update(node);
    node.querySelectorAll(surfaces).forEach(update);
    function update(element) {
      if (observe && element.matches('.search-box, .source-control, .inspector-tools button, .inspector-actions button')) return;
      if (observe && element.closest('#settings') && element.matches('input, button, .segmented')) return;
      if (observe) observer.observe(element, { box: 'border-box' });
      else observer.unobserve(element);
    }
  }

  watch(document.body, true);
  new MutationObserver((records) => {
    for (const record of records) {
      record.addedNodes.forEach((node) => watch(node, true));
      record.removedNodes.forEach((node) => watch(node, false));
    }
  }).observe(document.body, { childList: true, subtree: true });

  return { curve, peak, geometry };
})();
