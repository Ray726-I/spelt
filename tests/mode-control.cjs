const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

(async () => {
  const source = '# Document\n\n' + 'A long line that wraps at the source editor width. '.repeat(140)
    + '\n\n## Passage\n\nSee the [manual](https://example.invalid/hidden-path).\n\n'
    + 'Another paragraph below the heading.\n\n'.repeat(40);
  const session = await openEditor(source, { width: 850, height: 740 }, { reading: true });
  try {
    const { page, errors } = session;
    const selector = page.locator('#document-mode-button');
    const menu = page.locator('#document-mode-menu');
    const selected = page.locator('#document-mode-label');
    const lock = page.locator('#document-lock-state');

    assert.equal(await selected.textContent(), 'Read');
    assert.equal(await selector.getAttribute('aria-haspopup'), 'menu');
    assert.equal(await selector.getAttribute('aria-expanded'), 'false');
    const colors = [];
    for (const mode of ['Read', 'Edit', 'Source']) {
      await selector.click();
      assert.equal(await menu.isVisible(), true);
      assert.deepEqual(await menu.getByRole('menuitemradio').allTextContents(), ['Read', 'Edit', 'Source']);
      await menu.getByRole('menuitemradio', { name: mode, exact: true }).click();
      await page.mouse.move(0, 0);
      assert.equal(await selected.textContent(), mode);
      assert.equal(await selector.getAttribute('aria-expanded'), 'false');
      colors.push(await selector.evaluate(button => getComputedStyle(button).color));
    }
    assert.equal(new Set(colors).size, 3, 'each mode has its own selected color');
    await selector.click();
    await menu.getByRole('menuitemcheckbox', { name: 'Open as read-only' }).click();
    assert.equal(await selected.textContent(), 'Source');
    assert.equal(await lock.isVisible(), true, 'lock is independent of presentation');
    assert.equal(await page.locator('#document-source').evaluate(input => input.readOnly), true);
    await selector.focus();
    await page.keyboard.press('ArrowDown');
    assert.equal(await menu.isVisible(), true);
    await page.keyboard.press('Escape');
    assert.equal(await menu.isVisible(), false);
    assert.equal(await selector.evaluate(button => document.activeElement === button && getComputedStyle(button).outlineStyle === 'solid'), true);
    await selector.click();
    await menu.getByRole('menuitemcheckbox', { name: 'Open as read-only' }).click();
    await page.evaluate(() => setDocumentMode('reading'));
    const anchor = source.indexOf('## Passage') + 3;
    const position = await page.evaluate(async offset => {
      restoreDocumentViewportAnchor(offset);
      const before = documentViewportAnchor();
      setDocumentMode('source');
      await new Promise(requestAnimationFrame);
      const input = $('document-source');
      const sourceTop = sourceTopAtOffset(input, offset), sourceScroll = input.scrollTop;
      const sourceOffset = documentViewportAnchor();
      setDocumentMode('reading');
      await new Promise(requestAnimationFrame);
      const richOffset = documentViewportAnchor();
      return { before, sourceTop, sourceScroll, sourceOffset, richOffset, offset };
    }, anchor);
    assert.ok(Math.abs(position.sourceOffset - anchor) < 100, `wrapped Source lands near the rendered passage: ${JSON.stringify(position)}`);
    assert.ok(Math.abs(position.richOffset - anchor) < 100, `Read returns to the same passage: ${JSON.stringify(position)}`);
    await page.evaluate(() => openFind());
    await page.locator('#find-input').fill('hidden-path');
    await page.locator('#find-show-source').click();
    await page.waitForFunction(() => document.activeElement.id === 'document-source');
    assert.equal(await page.locator('#document-source').evaluate(input => input.value.slice(input.selectionStart, input.selectionEnd)), 'hidden-path');
    assert.equal(await page.locator('#find-show-source').isHidden(), true, 'the source reveal action is hidden in Source mode');

    await page.setViewportSize({ width: 1180, height: 740 });
    const longSource = Array.from({ length: 1550 }, (_, index) => `Paragraph ${index} has its own line.`).join('\n\n');
    const deferred = await page.evaluate(async text => {
      setDocumentMode('edit');
      await new Promise(requestAnimationFrame);
      editor.replaceContent(text);
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const offset = text.indexOf('Paragraph 1300') + 4;
      const block = $('preview').querySelectorAll('.ProseMirror > p')[1300];
      if (getComputedStyle(block).contentVisibility !== 'auto') return null;
      const blockTop = block.getBoundingClientRect().top;
      const coords = editor.coordsAtSource(offset);
      restoreDocumentViewportAnchor(offset);
      await new Promise(requestAnimationFrame);
      const richBefore = documentViewportAnchor();
      setDocumentMode('source');
      await new Promise(requestAnimationFrame);
      const sourceBefore = documentViewportAnchor();
      setDocumentMode('edit');
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      return { blockTop, coords, offset, richBefore, sourceBefore, restored: documentViewportAnchor() };
    }, longSource);
    if (deferred) {
      assert.ok(deferred.blockTop > 1000 && Math.abs(deferred.coords.top - deferred.blockTop) < 20, 'an offscreen paragraph returns its real coordinates');
      assert.ok(Math.abs(deferred.restored - deferred.offset) < 100, `Read/Source preserves a deferred passage: ${JSON.stringify(deferred)}`);
    }
    assert.deepEqual(errors, []);
    console.log('PASS: mode and lock controls, wrapped Source viewport anchors, and exact navigation to hidden Markdown matches.');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
