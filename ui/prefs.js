'use strict';
// Applies persisted appearance before first paint. This must stay a small,
// non-deferred script: theme.js/app.js run later and need DOM state.
(() => {
  const read = key => { try { return JSON.parse(localStorage.getItem(`folio.${key}`)); } catch { return undefined; } };
  const root = document.documentElement;
  const theme = read('theme');
  // 'omarchy' needs native palette data from bootstrap, so it starts on system.
  const retroEnabled = read('labRetroEnabled') ?? theme === 'retro-terminal';
  if (retroEnabled) {
    root.setAttribute('data-retro-terminal', '');
    const style = document.createElement('link');
    style.id = 'lab-retro-style'; style.rel = 'stylesheet'; style.href = 'retro-terminal.css';
    document.head.append(style);
  }
  if (theme === 'omarchy') root.setAttribute('data-theme-pending', 'omarchy');
  root.dataset.theme = typeof theme === 'string' && theme && theme !== 'omarchy' && theme !== 'retro-terminal' ? theme : 'system';
  root.dataset.readingFont = ['serif', 'sans', 'mono'].includes(read('readingFont')) ? read('readingFont') : 'sans';
  // Code blocks wrap by default; folio.codeWrap=false opts into horizontal scrolling.
  if (read('codeWrap') === false) root.setAttribute('data-code-nowrap', '');
  // WebKitGTK can skip painting visible blocks under content-visibility: auto.
  const ua = navigator.userAgent || '';
  if (/AppleWebKit/i.test(ua) && /Linux/i.test(ua) && !/Chrom(e|ium)|Edg/i.test(ua)) {
    root.setAttribute('data-webkitgtk', '');
  }
})();
