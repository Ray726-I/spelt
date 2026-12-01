'use strict';
// Sustained real keyboard input with the outline visible. Each pause allows
// debounced work to run before the next burst. Run each mode in isolation.
const { openEditor } = require('../tests/editor-browser.cjs');
const { stats } = require('./bench-keystrokes.cjs');

(async () => {
  const [mode = 'rich', kib = '100', count = '120'] = process.argv.slice(2);
  const bytes = Number(kib) * 1024, edits = Number(count);
  if (!['source', 'rich', 'fallback'].includes(mode) || !Number.isSafeInteger(bytes) ||
      bytes < 1024 || bytes > 20 * 1024 ** 2 || !Number.isSafeInteger(edits) || edits < 1) {
    throw new Error('Usage: node scripts/bench-session.cjs rich|source|fallback KiB edits');
  }
  const para = 'A paragraph with **bold**, some plain text and an ending. '.repeat(4);
  const block = '## Section\n\n' + (para + '\n\n').repeat(6);
  const source = block.repeat(Math.ceil(bytes / block.length)).slice(0, bytes);
  const session = await openEditor(source, undefined, { allowFallback: true });
  try {
    const { page } = session;
    await page.evaluate(mode => {
      if (documentLimited !== (mode === 'fallback')) throw new Error('Requested mode does not match the fixture');
      dockVisible = true; dockTab = 'outline'; renderNavigationDock();
      setDocumentMode(mode === 'rich' ? 'edit' : 'source');
      refreshEditorOutline(true);
      jumpToSource(current.content.lastIndexOf('plain text') + 2);
      window.sessionFrames = []; window.sessionLongTasks = [];
      const observer = new PerformanceObserver(list => sessionLongTasks.push(...list.getEntries().map(entry => entry.duration)));
      observer.observe({ type: 'longtask' });
      document.addEventListener('keydown', e => {
        if (e.key !== 'x') return;
        const start = performance.now();
        requestAnimationFrame(() => requestAnimationFrame(() => sessionFrames.push(performance.now() - start)));
      }, true);
    }, mode);
    await page.waitForTimeout(900);
    await page.evaluate(() => { sessionLongTasks.length = 0; });
    for (let i = 0; i < edits; i++) {
      await page.keyboard.type('x');
      await page.waitForTimeout(i % 12 === 11 ? 900 : 110);
    }
    await page.waitForFunction(edits => sessionFrames.length === edits, edits);
    const { frames, longTasks, added } = await page.evaluate(bytes => ({
      frames: sessionFrames, longTasks: sessionLongTasks, added: current.content.length - bytes
    }), bytes);
    if (added !== edits || session.errors.length) throw new Error('Input did not round-trip: ' + JSON.stringify(session.errors));
    console.log(JSON.stringify({ mode, bytes, edits, browser: session.browser.version(), keyToDoubleRAF: stats(frames),
      longTasks: stats(longTasks), longTaskTotalMs: longTasks.reduce((a, b) => a + b, 0) }, null, 2));
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
