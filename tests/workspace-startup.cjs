const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

(async () => {
  const explicitPath = '/tmp/explicit-note.md';
  const restoredPath = '/tmp/previous-note.md';
  const folderPath = '/tmp/folio-notes';
  const session = await openEditor('# Startup\n\n' + 'A paragraph.\n\n'.repeat(90));
  try {
    const { page } = session;
    const openScenario = scenario => {
      const url = new URL(page.url());
      url.searchParams.set('startup', scenario);
      return page.goto(url.href);
    };
    await page.addInitScript(({ explicitPath, restoredPath, folderPath }) => {
      const scenario = new URLSearchParams(location.search).get('startup');
      const unavailable = scenario === 'stale' ? ['/tmp/missing.md', '/tmp/denied.md'] : [];
      localStorage.setItem('folio.workspaceLayout', JSON.stringify({
        paths: [restoredPath, ...unavailable], activePath: restoredPath, folder: { path: folderPath, expanded: [folderPath + '/notes'] },
        views: [{ path: restoredPath, mode: 'source', sourceScroll: 80 }]
      }));
      window.startupOpens = [];
      window.startupToasts = [];
      new MutationObserver(() => {
        const notice = document.querySelector('#toast:not([hidden])');
        if (notice?.textContent && startupToasts.at(-1) !== notice.textContent) startupToasts.push(notice.textContent);
      }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
      let bridge = window.__TAURI__;
      function instrument(value) {
        const original = value.core.invoke;
        value.core.invoke = (command, args) => {
          if (command === 'bootstrap') return Promise.resolve({ paths: scenario === 'restore-only' ? [] : [explicitPath], platform: 'linux' });
          if (command === 'open_document') {
            startupOpens.push(args);
            if (args.path.endsWith('/missing.md') || args.path.endsWith('/denied.md')) return Promise.reject(new Error(`Cannot open ${args.path}`));
            const id = args.path === explicitPath ? 'explicit' : 'restored';
            return Promise.resolve({ documentId: id, path: args.path, name: id + '.md', content: window.documentSource });
          }
          if (command === 'open_folder' && scenario === 'stale') return Promise.reject(new Error('Workspace folder moved.'));
          return original(command, args);
        };
        return value;
      }
      if (bridge) bridge = instrument(bridge);
      Object.defineProperty(window, '__TAURI__', {
        get: () => bridge,
        set: value => { bridge = instrument(value); }
      });
    }, { explicitPath, restoredPath, folderPath });
    await openScenario('explicit');
    await page.waitForFunction(() => documents.size === 2 && !busy && !restoringWorkspace);
    const readerOutline = () => page.locator('#reader-scroll').evaluate(reader => getComputedStyle(reader).outlineStyle);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'reader-scroll');
    assert.equal(await readerOutline(), 'none', 'automatic startup focus does not outline the reader');
    await page.keyboard.press('ArrowDown');
    assert.equal(await readerOutline(), 'solid', 'using the keyboard makes reader focus visible');
    assert.equal(await page.evaluate(() => current.path), explicitPath, 'the previous session cannot replace an explicit launch target');
    assert.equal(await page.evaluate(() => startupOpens.find(open => open.path === '/tmp/previous-note.md')?.background), true);
    assert.equal(await page.evaluate(() => activeFolder.path), folderPath, 'the workspace folder is restored alongside the tabs');
    assert.deepEqual(await page.evaluate(() => [...expandedFolders]), [folderPath + '/notes']);
    await page.evaluate(path => requestOpen(path), restoredPath);
    assert.equal(await page.evaluate(() => documentMode), 'source', 'a restored tab remembers its mode');
    const position = await page.evaluate(() => $('document-source').scrollTop);
    assert.ok(Math.abs(position - 80) <= 2, `a restored tab remembers its reading position (got ${position})`);

    await openScenario('stale');
    await page.waitForFunction(() => documents.size === 2 && !busy && !restoringWorkspace && startupToasts.length > 0);
    assert.equal(await page.evaluate(() => current.path), explicitPath, 'a moved workspace folder cannot hide the explicit file');
    assert.equal(await page.evaluate(() => activeFolder), null, 'a moved workspace folder is not adopted');
    const toasts = await page.evaluate(() => startupToasts);
    assert.equal(toasts.length, 1, 'unavailable session items share one notice');
    assert.match(toasts[0], /Could not restore 3 workspace items/);
    await openScenario('restore-only');
    await page.waitForFunction(() => current.name === 'restored.md' && !busy && !restoringWorkspace);
    assert.equal(await readerOutline(), 'none', 'restoring a session does not outline the reader');
    assert.deepEqual(session.errors, []);
    console.log('PASS: explicit launch targets stay active and session views restore on activation.');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
