const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

(async () => {
  const explicitPath = '/tmp/explicit-note.md';
  const restoredPath = '/tmp/previous-note.md';
  const duplicatePath = '/tmp/another/restored.md';
  const folderPath = '/tmp/folio-notes';
  const session = await openEditor('# Startup\n\n' + 'A paragraph.\n\n'.repeat(90));
  try {
    const { page } = session;
    const openScenario = scenario => {
      const url = new URL(page.url());
      url.searchParams.set('startup', scenario);
      return page.goto(url.href);
    };
    await page.addInitScript(({ explicitPath, restoredPath, duplicatePath, folderPath }) => {
      const scenario = new URLSearchParams(location.search).get('startup');
      const unavailable = scenario === 'stale' ? ['/tmp/missing.md', '/tmp/denied.md'] : [];
      const additional = scenario === 'append' ? [duplicatePath] : [];
      localStorage.setItem('folio.workspaceLayout', JSON.stringify({
        paths: [restoredPath, ...unavailable, ...additional], activePath: restoredPath, folder: { path: folderPath, expanded: [folderPath + '/notes'] },
        views: [{ path: restoredPath, mode: 'source', sourceScroll: 80 }]
      }));
      const backgroundOpens = new Map();
      window.releaseStartupOpen = new Map();
      if (scenario === 'append') {
        for (const path of [restoredPath, duplicatePath]) {
          backgroundOpens.set(path, new Promise(resolve => {
            window.releaseStartupOpen.set(path, resolve);
          }));
        }
      }
      window.startupOpens = [];
      window.startupToasts = [];
      new MutationObserver(() => {
        const notice = document.querySelector('#toast:not([hidden])');
        if (notice?.textContent && startupToasts.at(-1) !== notice.textContent) startupToasts.push(notice.textContent);
      }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
      let bridge = window.__TAURI__;
      function instrument(value) {
        const original = value.core.invoke;
        value.core.invoke = async (command, args) => {
          if (command === 'bootstrap') return Promise.resolve({ paths: scenario === 'restore-only' ? [] : [explicitPath], platform: 'linux' });
          if (command === 'open_document') {
            startupOpens.push(args);
            if (args.path.endsWith('/missing.md') || args.path.endsWith('/denied.md')) return Promise.reject(new Error(`Cannot open ${args.path}`));
            if (args.background) await backgroundOpens.get(args.path);
            const id = args.path === explicitPath ? 'explicit' : args.path === duplicatePath ? 'duplicate' : 'restored';
            return { documentId: id, path: args.path, name: id === 'explicit' ? 'explicit.md' : 'restored.md', content: window.documentSource };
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
    }, { explicitPath, restoredPath, duplicatePath, folderPath });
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

    await openScenario('append');
    await page.waitForFunction(path => startupOpens.some(open => open.path === path && open.background), restoredPath);
    await page.evaluate(path => {
      window.explicitTab = $('tab-explicit');
      explicitTab.focus();
      releaseStartupOpen.get(path)();
    }, restoredPath);
    await page.waitForFunction(path => startupOpens.some(open => open.path === path && open.background), duplicatePath);
    assert.equal(await page.locator('#tab-restored').isVisible(), true, 'a restored tab is visible while the next open is pending');
    assert.equal(await page.evaluate(() => $('tab-explicit') === explicitTab), true, 'a background append keeps the existing tab mounted');
    assert.equal(await page.evaluate(() => document.activeElement === explicitTab), true, 'a background append retains tab focus');
    assert.equal(await page.locator('#tab-explicit').getAttribute('aria-selected'), 'true', 'a background append retains selection');
    assert.equal(await page.locator('#tab-restored > span').textContent(), 'restored.md', 'a unique basename needs no disambiguation');
    await page.evaluate(path => releaseStartupOpen.get(path)(), duplicatePath);
    await page.waitForFunction(() => !restoringWorkspace && !busy);
    assert.deepEqual(await page.locator('#tab-list .document-tab > span').allTextContents(),
      ['explicit.md', 'restored.md — tmp', 'restored.md — another'], 'duplicate basenames update both labels in restore order');

    const movementJump = await page.evaluate(() => {
      const list = $('tab-list'), row = $('tab-explicit').parentElement;
      // Freeze an in-flight move; a second layout change must resume from
      // where the row is painted rather than restarting at its layout box.
      row.getAnimations().forEach(animation => animation.cancel());
      const left = row.getBoundingClientRect().left;
      animateTabPositions(new Map([[row, { left: left + 50 }]]), list);
      const freeze = () => {
        const latest = row.getAnimations().at(-1);
        latest.pause(); latest.currentTime = 0;
      };
      freeze();
      const painted = row.getBoundingClientRect();
      row.style.position = 'relative'; row.style.left = '15px';
      animateTabPositions(new Map([[row, painted]]), list);
      freeze();
      const jump = Math.abs(row.getBoundingClientRect().left - painted.left);
      row.style.position = ''; row.style.left = '';
      row.getAnimations().forEach(animation => animation.cancel());
      return jump;
    });
    assert.ok(movementJump < 1, `overlapping tab movements should stay continuous (jumped ${movementJump}px)`);

    await page.evaluate(() => registerDocument({ ...documents.get('restored') }));
    await page.locator('#tab-explicit').focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => current === documents.get('restored') && !busy);
    await page.locator('#tab-explicit').click();
    await page.waitForFunction(() => current.documentId === 'explicit' && !busy);
    await page.locator('#tab-restored').click();
    assert.equal(await page.evaluate(async () => {
      await queue;
      return current === documents.get('restored');
    }), true, 'tab clicks activate the live replacement session');
    assert.deepEqual(session.errors, []);
    console.log('PASS: startup restores views and appends background tabs without remounting unchanged controls.');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
