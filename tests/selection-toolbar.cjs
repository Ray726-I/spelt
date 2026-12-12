const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

// Contextual formatting preserves the selected text and surrounding blocks.
(async () => {
  const source = [
    '# Top heading',
    '',
    'plain and **bold** words here.',
    '',
    'Unformatted paragraph for keyboard formatting.',
    '',
    '| A | B |',
    '|---|---|',
    '| 1 | 2 |',
    '',
  ].join('\n');
  const session = await openEditor(source, { width: 1100, height: 700 });
  try {
    const { page } = session;
    const toolbar = page.locator('.selection-format');
    const bold = toolbar.locator('[data-action="bold"]');
    const picker = page.locator('.folio-slash-menu');
    const selectSource = async (needle, length) => {
      await page.evaluate(({ needle, length }) => {
        const at = current.content.indexOf(needle);
        editor.selectRange(at, at + length, true);
      }, { needle, length });
      await toolbar.waitFor({ state: length ? 'visible' : 'hidden' });
    };

    await selectSource('Unformatted', 11);
    await page.locator('#selection-count').waitFor({timeout:1500});
    assert.equal(await page.locator('#selection-count').innerText(),'1 word selected');
    assert.equal(await bold.getAttribute('aria-pressed'), 'false', 'plain text is not bold');
    const before = await page.evaluate(() => editor.getSelection());
    await bold.click();
    await toolbar.locator('[data-action="bold"][aria-pressed="true"]').waitFor();
    assert.ok((await page.evaluate(() => current.content)).includes('**Unformatted**'), 'bold writes Markdown');
    const after = await page.evaluate(() => editor.getSelection());
    assert.ok(after.head - after.anchor >= before.head - before.anchor, 'selection still covers the formatted words');

    // Mixed selection reports an indeterminate state and applies consistently.
    await selectSource('plain and **bold**', 'plain and **bold**'.length);
    const mixedBold = toolbar.locator('[data-action="bold"][data-mixed="true"]');
    await mixedBold.click();
    await mixedBold.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => current.content),
      source.replace('**bold**', 'bold').replace('Unformatted', '**Unformatted**'),
      'toggling a mixed Bold selection clears only its bold delimiters');

    // Table cells disable block actions.
    await page.evaluate(() => {
      const cell = document.querySelector('#preview table td');
      const range = document.createRange(); range.selectNodeContents(cell);
      const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
    await toolbar.locator('[data-action="quote"]:disabled').waitFor();
    assert.equal(await toolbar.locator('[data-action="bullet"]').isDisabled(), true, 'list is disabled inside tables');

    // Escape dismisses it and returns focus to the editor.
    await selectSource('Unformatted', 11);
    await toolbar.locator('[data-action="quote"]:enabled').waitFor();
    await page.keyboard.press('Escape');
    await toolbar.waitFor({ state: 'hidden' });
    await page.locator('#preview .ProseMirror:focus').waitFor();

    // Keyboard formatting keeps the selection round-trip intact.
    await selectSource('keyboard', 8);
    await page.keyboard.press('Control+b');
    await page.waitForFunction(() => current.content.includes('**keyboard**'));
    await toolbar.locator('[data-action="bold"][aria-pressed="true"]').waitFor();
    assert.equal(await page.evaluate(() => getSelection().toString()), 'keyboard',
      'keyboard formatting keeps the originally selected word selected');

    // More opens the existing block picker, anchored to its button, and block
    // actions convert the current line instead of replacing the selection.
    await page.locator('.selection-format-button[data-action="more"]').click();
    await picker.locator('.folio-slash-row').filter({ hasText: 'Heading' }).first().click();
    await page.locator('.folio-slash-sublist .folio-slash-row').filter({ hasText: 'Heading 3' }).click();
    await picker.waitFor({ state: 'detached' });
    assert.ok(/\n### .*\*\*keyboard\*\*/.test(await page.evaluate(() => current.content)), 'block menu applies heading syntax to the line');

    // Hovering the overflow button opens the picker without a click, and the
    // editor root is an anchor rather than a trigger: outside clicks dismiss.
    await selectSource('keyboard', 0);
    await selectSource('keyboard', 8);
    await page.locator('.selection-format-button[data-action="more"]').hover();
    await picker.waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('ProseMirror')), true, 'hover does not steal editor focus');
    await page.locator('#reader-scroll').click({ position: { x: 40, y: 300 } });
    await picker.waitFor({ state: 'detached' });
    // Dismissal is synchronous, not deferred to the dialog's queued toggle
    // event; otherwise a visible check racing that task still sees the picker.
    await selectSource('keyboard', 8);
    const synchronousDismissal = await page.evaluate(() => {
      const button = document.querySelector('.selection-format-button[data-action="more"]');
      editor.openBlockMenu(button.getBoundingClientRect(), button, false);
      const opened = document.querySelectorAll('.folio-slash-menu').length;
      openCommands();
      const dismissed = document.querySelectorAll('.folio-slash-menu').length;
      $('command-dialog').close();
      return { opened, dismissed };
    });
    assert.equal(synchronousDismissal.opened, 1, 'block picker opens for the synchronous dismissal check');
    assert.equal(synchronousDismissal.dismissed, 0, 'opening the command window dismisses the block picker in the same task');

    const standaloneSource = 'Before.\n\nKeep this **text**.\n\nAfter.\n';
    for (const [label, block] of [
      ['Code block', '```\n\n```'],
      ['Table', '| Column 1 | Column 2 |\n| --- | --- |\n|  |  |']
    ]) {
      await page.evaluate(source => editor.replaceContent(source), standaloneSource);
      await selectSource('Keep this', 'Keep this'.length);
      await page.locator('.selection-format-button[data-action="more"]').click();
      await page.locator('.folio-slash-menu .folio-slash-row').filter({ hasText: label }).click();
      assert.equal(await page.evaluate(() => current.content),
        'Before.\n\n' + block + '\n\nKeep this **text**.\n\nAfter.\n',
        `inserting a ${label.toLowerCase()} leaves the original paragraphs intact`);
      assert.equal(await page.locator('#preview p').filter({ hasText: /^After\.$/ }).count(), 1);
      await page.evaluate(() => editor.undo());
      assert.equal(await page.evaluate(() => current.content), standaloneSource, 'undo restores the exact input');
    }

    await selectSource('Keep this', 'Keep this'.length);
    const quoteButton = page.getByRole('button', { name: 'Blockquote', exact: true });
    await quoteButton.click();
    assert.equal(await page.locator('#preview blockquote').count(), 1);
    await selectSource('Keep this', 'Keep this'.length);
    await quoteButton.click();
    assert.equal(await page.locator('#preview blockquote').count(), 0, 'using Blockquote again removes one quote level');
    assert.equal(await page.evaluate(() => current.content), standaloneSource);
    assert.deepEqual(session.errors, []);
    console.log('PASS: the selection toolbar preserves text, selection and undo while formatting');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
