/* --------------------------------------------------------------------------
   theme.js —— 必须在样式表之前同步执行
   1) 从 URL query（主进程写入）拿到已解析的主题，首帧就是对的，不闪
   2) 暴露 window.ffTheme.set(source)，负责切换动画 + 通知主进程持久化
   3) source=system 时跟随系统外观变化
   -------------------------------------------------------------------------- */
(function () {
  'use strict';

  var root = document.documentElement;
  var mq = window.matchMedia('(prefers-color-scheme: dark)');
  var qs = new URLSearchParams(window.location.search);
  root.setAttribute('data-platform', qs.get('p') || (/Win/i.test(navigator.platform) ? 'win32' : 'unknown'));

  function normalize(v) {
    return v === 'light' || v === 'dark' ? v : null;
  }

  var state = {
    source: ['system', 'light', 'dark'].indexOf(qs.get('s')) >= 0 ? qs.get('s') : 'system',
    theme: normalize(qs.get('t')) || (mq.matches ? 'dark' : 'light'),
  };

  function paint(theme, source) {
    root.setAttribute('data-theme', theme);
    root.setAttribute('data-theme-source', source);
    root.style.colorScheme = theme;   // 原生滚动条 / 表单控件跟着走
  }

  paint(state.theme, state.source);

  var timer = 0;
  function animateOnce() {
    root.classList.add('theme-anim');
    clearTimeout(timer);
    timer = setTimeout(function () { root.classList.remove('theme-anim'); }, 320);
  }

  function fallback(source) {
    return {
      source: source,
      theme: source === 'system' ? (mq.matches ? 'dark' : 'light') : source,
    };
  }

  window.ffTheme = {
    get: function () { return { theme: state.theme, source: state.source }; },
    set: function (source) {
      var s = ['system', 'light', 'dark'].indexOf(source) >= 0 ? source : 'system';
      animateOnce();
      var done = function (r) {
        state = { theme: normalize(r.theme) || state.theme, source: r.source || s };
        paint(state.theme, state.source);
        return state;
      };
      if (!window.ff || !window.ff.setTheme) return Promise.resolve(done(fallback(s)));
      return window.ff.setTheme(s).then(done, function () { return done(fallback(s)); });
    },
  };

  // 系统外观变化（只有 source=system 时才应该跟着变）
  mq.addEventListener('change', function (e) {
    if (state.source !== 'system') return;
    animateOnce();
    state.theme = e.matches ? 'dark' : 'light';
    paint(state.theme, state.source);
  });

  // 主进程也会广播一次，去重后再落
  if (window.ff && window.ff.onTheme) {
    window.ff.onTheme(function (p) {
      if (!p || !p.theme) return;
      if (p.theme === state.theme && p.source === state.source) return;
      animateOnce();
      state = { theme: p.theme, source: p.source || state.source };
      paint(state.theme, state.source);
    });
  }
})();
