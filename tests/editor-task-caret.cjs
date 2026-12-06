const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

(async () => {
  const initialSource = [
    '# Task Caret Regression',
    '',
    'Alpha beta',
    '',
    '- [ ] First task',
    '- [ ] Buy milk',
    '- [ ] Third task',
    '',
    'Separator paragraph',
    '',
    '- [x] Raw ==done==',
    '- [ ] Raw pending ==item==',
    ''
  ].join('\n');

  const session = await openEditor(initialSource);
  try {
    const { page } = session;
    await page.waitForSelector('#preview li input[type=checkbox]');
    await page.waitForSelector('#preview .extension-block input[type=checkbox][data-task-index]:not([disabled])');

    // 1. Regular task checkbox with caret in another paragraph (check & uncheck).
    const alphaOffset = await page.evaluate(() => {
      const idx = current.content.indexOf('Alpha beta') + 'Alpha'.length;
      editor.selectRange(idx, idx, true);
      return idx;
    });
    const firstBox = page.locator('#preview li.task-item input[type=checkbox]').nth(0);
    await firstBox.click();
    await page.waitForFunction(() => current.content.includes('- [x] First task'));
    assert.deepEqual(
      await page.evaluate(() => editor.getSelection()),
      { anchor: alphaOffset, head: alphaOffset },
      'checking another task keeps the caret in Alpha beta'
    );
    await firstBox.click();
    await page.waitForFunction(() => current.content.includes('- [ ] First task'));
    assert.deepEqual(
      await page.evaluate(() => editor.getSelection()),
      { anchor: alphaOffset, head: alphaOffset },
      'unchecking another task keeps the caret in Alpha beta'
    );
    await page.keyboard.type('X');
    await page.waitForFunction(() => current.content.includes('AlphaX beta'));
    assert.ok(
      (await page.evaluate(() => current.content)).includes('AlphaX beta'),
      'typing after task toggle inserts at the preserved caret'
    );

    // 2. Regular task checkbox with caret inside the same task item and sibling toggle.
    const buyOffset = await page.evaluate(() => {
      const idx = current.content.indexOf('- [ ] Buy milk') + '- [ ] Buy'.length;
      editor.selectRange(idx, idx, true);
      return idx;
    });
    const buyBox = page.locator('#preview li.task-item input[type=checkbox]').nth(1);
    const thirdBox = page.locator('#preview li.task-item input[type=checkbox]').nth(2);
    await buyBox.click();
    await page.waitForFunction(() => current.content.includes('- [x] Buy milk'));
    assert.deepEqual(
      await page.evaluate(() => editor.getSelection()),
      { anchor: buyOffset, head: buyOffset },
      'toggling the caret task item keeps the caret between Buy and milk'
    );
    await thirdBox.click();
    await page.waitForFunction(() => current.content.includes('- [x] Third task'));
    assert.deepEqual(
      await page.evaluate(() => editor.getSelection()),
      { anchor: buyOffset, head: buyOffset },
      'toggling a sibling task item keeps the caret between Buy and milk'
    );
    await page.keyboard.type('s');
    await page.waitForFunction(() => current.content.includes('- [x] Buys milk'));

    // 3. Non-empty text selection preserved across task toggle.
    const rangeOffsets = await page.evaluate(() => {
      const anchor = current.content.indexOf('beta');
      const head = anchor + 'beta'.length;
      editor.selectRange(anchor, head, true);
      return { anchor, head };
    });
    await firstBox.click();
    await page.waitForFunction(() => current.content.includes('- [x] First task'));
    assert.deepEqual(
      await page.evaluate(() => editor.getSelection()),
      rangeOffsets,
      'non-empty text selection remains intact across task toggle'
    );
    await page.keyboard.type('Z');
    await page.waitForFunction(() => current.content.includes('AlphaX Z'));

    // 4. Raw-projection task checkbox keeps caret and preserves undo/redo.
    const rawCaretOffset = await page.evaluate(() => {
      const idx = current.content.indexOf('AlphaX Z') + 'AlphaX'.length;
      editor.selectRange(idx, idx, true);
      return idx;
    });
    const beforeRawToggle = await page.evaluate(() => current.content);
    const rawBox = page.locator('#preview .extension-block input[type=checkbox][data-task-index]').nth(1);
    await rawBox.click();
    const afterRawToggle = beforeRawToggle.replace('- [ ] Raw pending ==item==', '- [x] Raw pending ==item==');
    await page.waitForFunction(expected => current.content === expected, afterRawToggle);
    assert.deepEqual(
      await page.evaluate(() => editor.getSelection()),
      { anchor: rawCaretOffset, head: rawCaretOffset },
      'raw projection task toggle keeps the caret in AlphaX Z'
    );
    await page.keyboard.press('Control+z');
    await page.waitForFunction(expected => current.content === expected, beforeRawToggle);
    assert.deepEqual(
      await page.evaluate(() => editor.getSelection()),
      { anchor: rawCaretOffset, head: rawCaretOffset },
      'undo restores raw task without jumping caret to task line'
    );
    await page.keyboard.press('Control+Shift+z');
    await page.waitForFunction(expected => current.content === expected, afterRawToggle);
    assert.deepEqual(
      await page.evaluate(() => editor.getSelection()),
      { anchor: rawCaretOffset, head: rawCaretOffset },
      'redo restores raw task without jumping caret to task line'
    );
    await page.keyboard.type('Y');
    await page.waitForFunction(() => current.content.includes('AlphaXY Z'));

    assert.deepEqual(session.errors, []);
  } finally {
    await session.close();
  }

  // 5. Tall scrolled viewport and unfocused editor cases.
  const filler = Array.from({ length: 60 }, (_, i) => `Filler paragraph ${i + 1} with enough text to push the task list far below the fold.`).join('\n\n');
  const tallSource = `Top anchor paragraph\n\n${filler}\n\n- [ ] Bottom first\n- [ ] Bottom second\n`;
  const tallSession = await openEditor(tallSource, { width: 1000, height: 600 });
  try {
    const { page } = tallSession;
    await page.waitForSelector('#preview li input[type=checkbox]');

    const topCaret = await page.evaluate(() => {
      const idx = current.content.indexOf('Top anchor paragraph') + 'Top anchor'.length;
      editor.selectRange(idx, idx, true);
      return idx;
    });
    const bottomFirst = page.locator('#preview li.task-item input[type=checkbox]').nth(0);
    await bottomFirst.scrollIntoViewIfNeeded();
    const scrollBeforeFocused = await page.evaluate(() => document.getElementById('reader-scroll').scrollTop);
    assert.ok(scrollBeforeFocused > 500, `expected scrolled viewport, got scrollTop=${scrollBeforeFocused}`);

    await bottomFirst.click();
    await page.waitForFunction(() => current.content.includes('- [x] Bottom first'));
    const focusedCheck = await page.evaluate(() => ({
      selection: editor.getSelection(),
      scrollTop: document.getElementById('reader-scroll').scrollTop
    }));
    assert.deepEqual(focusedCheck.selection, { anchor: topCaret, head: topCaret }, 'tall document keeps top caret');
    assert.ok(
      Math.abs(focusedCheck.scrollTop - scrollBeforeFocused) <= 2,
      `viewport must not jump back to top caret (before=${scrollBeforeFocused}, after=${focusedCheck.scrollTop})`
    );

    // Unfocused editor: blur the editor (focus outside .ProseMirror), scroll, click second checkbox.
    await page.evaluate(() => {
      document.querySelector('.ProseMirror')?.blur();
      const box = document.querySelectorAll('#preview li.task-item input[type=checkbox]')[1];
      box?.scrollIntoView({ block: 'center' });
    });
    const scrollBeforeBlurred = await page.evaluate(() => document.getElementById('reader-scroll').scrollTop);
    const activeBefore = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
    assert.notEqual(activeBefore, '', 'focus is outside the editor');
    assert.equal(await page.evaluate(() => document.querySelector('.ProseMirror').contains(document.activeElement)), false);

    const bottomSecond = page.locator('#preview li.task-item input[type=checkbox]').nth(1);
    await bottomSecond.click();
    await page.waitForFunction(() => current.content.includes('- [x] Bottom second'));
    const blurredCheck = await page.evaluate(() => ({
      insideEditor: document.querySelector('.ProseMirror').contains(document.activeElement),
      activeId: document.activeElement?.id || null,
      selection: editor.getSelection(),
      scrollTop: document.getElementById('reader-scroll').scrollTop
    }));
    assert.equal(blurredCheck.insideEditor, false, 'unfocused editor stays unfocused when clicking a checkbox');
    assert.deepEqual(blurredCheck.selection, { anchor: topCaret, head: topCaret }, 'logical selection remains unchanged');
    assert.ok(
      Math.abs(blurredCheck.scrollTop - scrollBeforeBlurred) <= 2,
      `blurred checkbox click must not jump scroll (before=${scrollBeforeBlurred}, after=${blurredCheck.scrollTop})`
    );

    assert.deepEqual(tallSession.errors, []);
    console.log('PASS: toggling task checkboxes preserves caret, selection, focus, undo/redo, and scroll position.');
  } finally {
    await tallSession.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
