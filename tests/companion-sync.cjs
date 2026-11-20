const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');
(async () => {
  const source = Array.from({ length: 60 }, (_, i) => `## Section ${i + 1}\n\nParagraph ${i + 1}: text for the reader to follow.\n`).join('\n');
  const session = await openEditor(source, { width: 1200, height: 650 });
  const { page } = session;
  try {
    await page.evaluate(() => showReadingCompanion());
    await page.waitForSelector('#companion-preview h2');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const sync = page.getByRole('checkbox', { name: 'Sync scroll' });
    assert.equal(await sync.isVisible(), true);
    await page.locator('#reader-scroll').evaluate(el => { el.scrollTop = el.scrollHeight * .5; });
    await sync.check();
    await page.waitForFunction(() => document.getElementById('companion-scroll').scrollTop > 500, null, { timeout: 3000 });
    const alignment = await page.evaluate(() => {
      const main = $('reader-scroll').getBoundingClientRect(), right = $('companion-scroll').getBoundingClientRect();
      const offset = editor.sourceAtCoords({ left: main.left + main.width / 2, top: main.top + 16 });
      const leftLine = offset == null ? null : current.content.slice(0, offset).split('\n').length;
      const visible = companionSyncPositions.find(entry => entry.node.getBoundingClientRect().bottom > right.top + 2);
      return { leftLine, rightLine: visible?.line };
    });
    assert.notEqual(alignment.leftLine, null, 'formatted editor maps screen position to source');
    assert.ok(Math.abs(alignment.leftLine - alignment.rightLine) <= 4, `panes show the same source area: ${JSON.stringify(alignment)}`);
    await page.evaluate(() => { $('companion-scroll').scrollTop = 0; $('reader-scroll').scrollTop = $('reader-scroll').scrollHeight * .7; });
    await page.waitForFunction(() => document.getElementById('companion-scroll').scrollTop > 800, null, { timeout: 3000 });
    await page.evaluate(() => { window.otherDoc = { documentId: 'other', name: 'Other.md', content: '# Other', saved: '# Other', active: true, revision: 0 }; showReadingCompanion(window.otherDoc, false); });
    assert.equal(await sync.isVisible(), false, 'sync is hidden for different documents');
    await page.waitForFunction(() => $('companion-preview').querySelector('h1')?.textContent === 'Other');
    await page.locator('#companion-scroll').focus();
    await page.keyboard.press('Control+f');
    await page.locator('#companion-find input').fill('Other');
    assert.equal(await page.locator('#companion-find [role=status]').textContent(), '1 / 1 blocks');
    await page.evaluate(() => showReadingCompanion(current, false));
    await page.waitForFunction(() => $('companion-preview').querySelector('h2')?.textContent === 'Section 1');
    await page.waitForFunction(() => $('companion-find').querySelector('[role=status]').textContent === 'No matching blocks');
    await page.locator('#companion-find input').fill('Section');
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('#companion-find [role=status]').textContent(), '2 / 60 blocks', 'Enter advances to the next matching block');
    await page.keyboard.press('Shift+Enter');
    assert.equal(await page.locator('#companion-find [role=status]').textContent(), '1 / 60 blocks', 'Shift+Enter goes back');
    await page.keyboard.press('Escape');
    assert.equal(await sync.isVisible(), true, 'sync is offered for the same document even when pinned');
    await page.waitForFunction(() => $('companion-preview').querySelectorAll('h2').length === 60);
    await sync.check();
    await page.evaluate(() => { $('companion-scroll').scrollTop = 0; $('reader-scroll').scrollTop = 0; });
    await page.evaluate(() => { $('reader-scroll').scrollTop = $('reader-scroll').scrollHeight * .5; });
    await page.waitForFunction(() => $('companion-scroll').scrollTop > 500, null, { timeout: 3000 });
    await page.evaluate(() => setDocumentMode('reading'));
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.evaluate(() => { $('companion-scroll').scrollTop = 0; $('reader-scroll').scrollTop = $('reader-scroll').scrollHeight * .6; });
    await page.waitForFunction(() => $('companion-scroll').scrollTop > 500, null, { timeout: 3000 });
    await page.evaluate(() => setDocumentMode('source'));
    await page.locator('#document-source').evaluate(el => { el.scrollTop = el.scrollHeight * .7; });
    await page.waitForFunction(() => $('companion-scroll').scrollTop > 800, null, { timeout: 3000 });
    await page.evaluate(async () => {
      closeReadingCompanion();
      showReadingCompanion(current, false);
      clearTimeout(companionTimer);
      const original = window.__TAURI__.core.invoke;
      const root = $('companion-preview'), scroll = $('companion-scroll');
      scroll.style.scrollBehavior = 'auto';
      scroll.style.overflowAnchor = 'none';
      const fixture = (lead, trail) => `
        <div style="height:${lead}px"></div><h2 id="doc-café" data-sourcepos="5:1-5:6">Anchor</h2>
        <a href="#doc-caf%C3%A9">Jump</a><div style="height:${trail}px"></div>`;
      root.innerHTML = fixture(950, 1800);
      scroll.scrollTop = 930;
      const before = root.querySelector('h2').getBoundingClientRect().top;
      window.__TAURI__.core.invoke = (cmd, args) => cmd === 'render_markdown'
        ? Promise.resolve({ html: fixture(250, 900) }) : original(cmd, args);
      await renderReadingCompanion();
      window.anchorTest = { before, after: root.querySelector('h2').getBoundingClientRect().top, fragment: root.querySelector('a').getAttribute('href') };
    });
    const anchor = await page.evaluate(() => window.anchorTest);
    assert.ok(Math.abs(anchor.before - anchor.after) <= 1, 'companion refresh preserves the visible source anchor');
    assert.equal(anchor.fragment, '#companion-doc-café', 'Unicode fragment points to the local companion anchor');
    assert.deepEqual(session.errors, []);
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
