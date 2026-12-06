const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

(async () => {
  for (const key of ['Delete', 'Backspace']) {
    const session = await openEditor('# Heading\n\nText with a table below.\n\n| A |\n| --- |\n| B |\n');
    try {
      const { page } = session;
      await page.locator('#view-menu-button').focus();
      await page.evaluate(() => requestOpen('/tmp/another.md'));
      await page.waitForFunction(() => current.path === '/tmp/another.md' && !busy);
      await page.keyboard.press('Control+a');
      assert.equal(await page.evaluate(() => document.activeElement.classList.contains('ProseMirror')), true);
      await page.keyboard.press(key);
      assert.equal(await page.evaluate(() => current.content), '');
    } finally { await session.close(); }
  }

  // Find refresh preserves a live counter and highlight while the document changes.
  {
    const session = await openEditor('Alpha beta. Gamma beta.\n', { width: 1000, height: 700 });
    try {
      const { page, errors } = session;
      await page.keyboard.press('Control+f');
      await page.waitForTimeout(150);
      await page.keyboard.type('beta');
      await page.waitForTimeout(350);
      assert.equal(await page.locator('#find-result').textContent(), '1 / 2', 'find starts with both hits');
      const point = await page.evaluate(() => { const p = document.querySelector('#preview p'); const r = p.getBoundingClientRect(); return { x: r.left + 8, y: r.top + r.height / 2 }; });
      await page.mouse.click(point.x, point.y);
      await page.keyboard.press('End');
      await page.keyboard.type(' beta');
      await page.waitForTimeout(550);
      assert.equal(await page.locator('#find-result').textContent(), '1 / 3', 'edits refresh the find counter without closing the bar');
      assert.deepEqual(errors, []);
    } finally { await session.close(); }
  }

  // Source-mode Find paints the active range while the query keeps focus.
  {
    const source = '# H\n\n' + 'filler line here.\n\n'.repeat(40) + 'NEEDLE here.\n\n'
      + 'wrapped filler '.repeat(180) + 'NEEDLE here.\n\n' + 'tail line.\n\n'.repeat(10);
    const session = await openEditor(source, { width: 1000, height: 700 });
    try {
      const { page } = session;
      await page.evaluate(() => setDocumentMode('source'));
      await page.waitForTimeout(250);
      await page.keyboard.press('Control+f');
      await page.waitForTimeout(120);
      await page.keyboard.type('NEEDLE');
      await page.waitForTimeout(450);
      const findState = () => page.evaluate(() => {
        const input = document.querySelector('#document-source');
        const mark = document.querySelector('#source-find-overlay span');
        const rect = mark?.getBoundingClientRect(), bounds = input.getBoundingClientRect();
        return {
          start: input.selectionStart, end: input.selectionEnd, scrollTop: input.scrollTop,
          scrollLeft: input.scrollLeft, active: document.activeElement?.id,
          visible: Boolean(rect && rect.width > 0 && rect.height > 0
            && rect.top >= bounds.top && rect.bottom <= bounds.bottom
            && rect.left >= bounds.left && rect.right <= bounds.right)
        };
      });
      const found = await findState();
      assert.equal(found.start, source.indexOf('NEEDLE'), 'the first match is selected in the textarea');
      assert.ok(found.scrollTop > 0, 'a distant match is scrolled into view');
      assert.equal(found.active, 'find-input', 'the query field keeps focus');
      assert.ok(found.visible, 'the unfocused textarea has a painted match in its viewport');
      await page.keyboard.press('Enter');
      assert.equal(await page.locator('#find-result').textContent(), '2 / 2');
      const wrapped = await findState();
      assert.equal(wrapped.start, source.lastIndexOf('NEEDLE'), 'Enter selects the second match');
      assert.ok(wrapped.visible, 'the second match is painted on its wrapped visual row');

      await page.evaluate(() => setCodeWrapEnabled(false));
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.press('Enter');
      const unwrapped = await findState();
      assert.ok(unwrapped.scrollLeft > 0 && unwrapped.visible, 'Find scrolls horizontally to a match on an unwrapped source line');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'document-source', 'closing Find returns focus to source editing');
      await page.keyboard.type('ZZ');
      await page.waitForTimeout(250);
      assert.ok((await page.evaluate(() => current.content)).includes('ZZ'), 'typing after Escape reaches the source field');

      await page.evaluate(() => openReplace());
      await page.locator('#find-input').fill('NEEDLE');
      await page.locator('#replace-input').fill('REPLACED');
      await page.locator('#replace-one').click();
      assert.equal(await page.evaluate(() => current.content), source.replace('NEEDLE', 'REPLACED').replace('NEEDLE', 'ZZ'),
        'Source Replace changes the selected match and preserves the rest of the Markdown');
      assert.equal(await page.locator('#find-result').textContent(), 'No matches');
    } finally { await session.close(); }
  }

  // The slash picker stays open with an empty state and restores results.
  {
    const session = await openEditor('Body.\n', { width: 1000, height: 700 });
    try {
      const { page, errors } = session;
      await page.locator('.editor-trailing-input').click();
      await page.keyboard.type('/');
      await page.locator('.folio-slash-menu').waitFor({ state: 'visible' });
      await page.keyboard.type('zzzz');
      await page.waitForTimeout(200);
      assert.equal(await page.locator('.folio-slash-menu').count(), 1, 'the picker stays open when nothing matches');
      assert.equal(await page.locator('.folio-slash-empty').textContent(), 'No blocks match');
      for (let i = 0; i < 4; i++) await page.keyboard.press('Backspace');
      await page.waitForTimeout(200);
      assert.equal(await page.locator('.folio-slash-empty').count(), 0, 'the empty state clears');
      assert.ok(await page.locator('.folio-slash-row').count() > 0, 'results return after backspacing');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(150);
      assert.equal(await page.locator('.folio-slash-menu').count(), 0, 'Escape dismisses the picker');
      assert.deepEqual(errors, []);
    } finally { await session.close(); }
  }

  {
    const session = await openEditor('| A | B |\n| --- | --- |\n| one | two |\n');
    try {
      const { page, errors } = session;
      await page.locator('.ProseMirror td').last().click();
      await page.keyboard.press('End');
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { readText: async () => 'x|y' }
        });
      });
      await page.evaluate(() => editClipboard('paste'));
      assert.equal(await page.locator('.ProseMirror td').last().textContent(), 'twox|y');
      await page.keyboard.press('Tab');
      assert.equal(await page.locator('.editor-trailing-input:focus').count(), 0);

      const caret = await page.evaluate(() => editor.getSelection().head);
      await page.evaluate(() => setDocumentMode('source'));
      const textarea = page.locator('#document-source');
      await textarea.waitFor();
      assert.equal(await textarea.evaluate(input => input.selectionStart), caret);
      await textarea.evaluate(input => input.setSelectionRange(2, 3, 'backward'));
      await page.evaluate(() => setDocumentMode('edit'));
      assert.deepEqual(await page.evaluate(() => editor.getSelection()), { anchor: 3, head: 2 });

      await page.evaluate(() => {
        setDocumentMode('source');
        openReplace();
        const find = document.querySelector('#find-input');
        find.value = 'one';
        find.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('#replace-input').value = 'changed';
        document.querySelector('#replace-all').click();
      });
      assert.match(await page.evaluate(() => current.content), /changed/);
      assert.deepEqual(errors, []);
    } finally { await session.close(); }
  }

  console.log('PASS: Find refreshes in place, source Find reveals and restores editing focus, and the slash picker has a recoverable empty state.');
})().catch(error => { console.error(error); process.exit(1); });
