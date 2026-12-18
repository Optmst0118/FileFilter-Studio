'use strict';

const nativeSettings = (() => {
  const pane = document.getElementById('settings');
  const body = document.getElementById('settings-body');
  const notice = document.getElementById('notice');
  const sheet = document.getElementById('sheet');
  const bridge = window.ff;
  if (!bridge?.syncSettings) return;
  const action = (button) => button && ({
    action: button.dataset.action, value: button.dataset.value || '',
    text: button.textContent.trim(), title: button.title,
  });
  function sections() {
    return Array.from(body.querySelectorAll('.settings-group'), (section) => ({
      title: section.querySelector('h2').textContent,
      button: action(section.querySelector('.section-head button')),
      rows: Array.from(section.querySelectorAll('.setting-row'), (row) => {
        const label = row.querySelector('.setting-label > :first-child, .watch-name');
        const control = row.querySelector('input');
        const segments = Array.from(row.querySelectorAll('.segmented button'), (button) => ({
          ...action(button), selected: button.getAttribute('aria-pressed') === 'true',
        }));
        return { label: label.textContent, help: row.querySelector('.tip')?.dataset.tip || '',
          folder: row.dataset.folderContext || '', segments, button: segments.length ? null : action(row.querySelector('button')),
          input: control ? { id: control.id, type: control.type, checked: control.checked, value: control.value } : null };
      }),
    }));
  }

  let frame;
  let previous;
  let revision = 0;
  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(async () => {
      frame = 0;
      let data = null;
      if (!pane.hidden && !sheet.open && body.querySelector('.settings-group')) {
        const { left, right, top: paneTop, bottom } = pane.getBoundingClientRect();
        const top = Math.max(paneTop, document.querySelector('.window-titlebar').getBoundingClientRect().bottom);
        data = { rect: [left, top, right - left, bottom - top], theme: document.documentElement.dataset.theme,
          sections: sections(), notice: notice.hidden ? '' : notice.textContent, error: notice.classList.contains('error') };
      }
      const serialized = JSON.stringify(data);
      if (serialized === previous) return;
      previous = serialized;
      const current = ++revision;
      const shown = await bridge.syncSettings(data).catch(() => false);
      if (current === revision) pane.toggleAttribute('data-native', shown === true);
    });
  }

  const observer = new MutationObserver(schedule);
  observer.observe(body, { childList: true, subtree: true });
  observer.observe(notice, { childList: true, attributes: true });
  observer.observe(sheet, { attributeFilter: ['open'] });
  observer.observe(pane, { attributeFilter: ['hidden'] });
  observer.observe(document.documentElement, { attributeFilter: ['data-theme'] });
  new ResizeObserver(schedule).observe(pane);
  return { sync: () => { previous = undefined; schedule(); } };
})();
