'use strict';

const thumbnails = (() => {
  const queue = [];
  let active = 0;
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      queue.push(entry.target);
    }
    run();
  });

  function run() {
    while (active < 3 && queue.length) {
      const slot = queue.shift();
      if (!slot.isConnected || !window.ff || !slot.getClientRects().length) continue;
      active += 1;
      window.ff.thumbnail(slot.dataset.thumbnail).then((data) => {
        if (!data || !slot.isConnected) return;
        const child = document.createElement(data.kind === 'image' ? 'img' : 'span');
        if (data.kind === 'image') {
          child.alt = '';
          child.src = data.value;
        } else {
          child.className = 'mini-text';
          child.textContent = data.value;
        }
        slot.classList.add('has-thumbnail');
        slot.replaceChildren(child);
      }).catch(() => {}).finally(() => { active -= 1; run(); });
    }
  }

  return { observe(root) { root.querySelectorAll('[data-thumbnail]:not(.has-thumbnail)').forEach((slot) => observer.observe(slot)); } };
})();
