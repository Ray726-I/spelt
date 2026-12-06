const assert = require('node:assert/strict');
const { buildEditorBundle, openIsolatedEditor } = require('./editor-temp-bundle.cjs');

// Link/Image/Math are authoring commands, not just source-reveal shortcuts.
// Each must insert usable Markdown at the exact source selection, keep the
// history exact, and undo back to the byte-identical document.
(async () => {
  const bundle = buildEditorBundle();
  process.on('exit', () => bundle.cleanup());
  const source = '# H\n\nlabel text\n\nhttps://example.org/a\n\nx^2\n\nassets/pic.png\n';
  const session = await openIsolatedEditor(source, bundle.outfile, { width: 1000, height: 700 });
  const { page, errors } = session;
  page.setDefaultTimeout(5000);
  try {
    await page.waitForFunction(() => !editor.isSource());
    const select = text => page.evaluate(value => {
      const offset = current.content.indexOf(value);
      editor.selectRange(offset, offset + value.length, true);
    }, text);

    const command = async (name, expected, selected) => {
      await page.evaluate(command => editor.command(command), name);
      await page.waitForFunction(value => current.content === value, expected);
      const state = await page.evaluate(() => {
        const selection = editor.getSelection();
        return {
          content: current.content,
          selection,
          selected: current.content.slice(Math.min(selection.anchor, selection.head), Math.max(selection.anchor, selection.head))
        };
      });
      assert.equal(state.content, expected, `${name} must insert exact Markdown`);
      assert.equal(state.selected, selected, `${name} must select its editable placeholder`);
      await page.keyboard.press('Control+z');
      await page.waitForFunction(value => current.content === value, source);
    };

    const url = page.getByRole('textbox', { name: 'Link URL' });
    await select('label text');
    await page.getByRole('button', { name: 'Link', exact: true }).click();
    assert.equal(await page.evaluate(() => current.content), source, 'opening the link dialog leaves the buffer intact');
    assert.equal(await url.evaluate(input => input === document.activeElement), true);
    await url.fill('https://example.org/draft');
    await url.press('Escape');
    assert.equal(await page.evaluate(() => current.content), source, 'cancel leaves the buffer intact');

    const shortcut = process.platform === 'darwin' ? 'Meta+k' : 'Control+k';
    await page.keyboard.press(shortcut);
    await url.fill('javascript:alert(1)');
    await url.press('Enter');
    assert.equal(await url.isVisible(), true, 'invalid destinations can be corrected in place');
    assert.equal(await page.evaluate(() => current.content), source);
    await url.fill('https://example.org/releases(v2)');
    await url.press('Enter');
    await page.getByRole('link', { name: 'label text', exact: true }).waitFor();
    assert.equal(await page.getByRole('link', { name: 'label text', exact: true }).getAttribute('href'), 'https://example.org/releases(v2)');
    await page.evaluate(() => {
      const inside = current.content.indexOf('label text') + 2;
      editor.selectRange(inside, inside, true);
    });
    await page.keyboard.press(shortcut);
    assert.equal(await url.inputValue(), 'https://example.org/releases(v2)', 'the shortcut opens the existing link destination');
    await url.fill('notes with spaces.md');
    await url.press('Enter');
    assert.equal(await page.getByRole('link', { name: 'label text', exact: true }).getAttribute('href'), 'notes%20with%20spaces.md');
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+z');
    await page.waitForFunction(value => current.content === value, source);

    await select('https://example.org/a');
    await page.keyboard.press(shortcut);
    assert.equal(await url.inputValue(), 'https://example.org/a', 'selected URLs prefill the destination');
    await url.press('Enter');
    await page.waitForFunction(() => current.content.includes('[https://example.org/a](https://example.org/a)'));
    await page.keyboard.press('Control+z');
    await page.waitForFunction(value => current.content === value, source);

    await select('x^2');
    await command('math', '# H\n\nlabel text\n\nhttps://example.org/a\n\n$x^2$\n\nassets/pic.png\n', 'x^2');

    await select('assets/pic.png');
    await command('image', '# H\n\nlabel text\n\nhttps://example.org/a\n\nx^2\n\n![image](assets/pic.png)\n', 'image');

    // Collapsed insertion supplies a complete editable placeholder.
    await page.evaluate(() => { const offset = current.content.indexOf('label text'); editor.selectRange(offset + 'label text'.length, offset + 'label text'.length, true); });
    await page.evaluate(() => editor.command('math'));
    await page.waitForFunction(() => current.content.includes('label text$x$'));
    assert.equal(await page.evaluate(() => current.content), '# H\n\nlabel text$x$\n\nhttps://example.org/a\n\nx^2\n\nassets/pic.png\n');
    assert.equal(await page.evaluate(() => {
      const selection = editor.getSelection();
      return current.content.slice(Math.min(selection.anchor, selection.head), Math.max(selection.anchor, selection.head));
    }), 'x', 'collapsed math keeps its placeholder selected for immediate typing');

    await page.evaluate(() => {
      activeFolder = '/tmp';
      const from = current.content.indexOf('label text'); editor.selectRange(from, from + 10, true);
    });
    const folderBefore = await page.evaluate(() => folderVisible);
    await page.keyboard.press('Control+b');
    assert.ok((await page.evaluate(() => current.content)).includes('**label text**'), 'Ctrl+B in the editor formats the selection');
    assert.equal(await page.evaluate(() => folderVisible), folderBefore, 'Ctrl+B in the editor does not toggle the folder');

    await page.evaluate(() => { editor.replaceContent(''); editor.focus(); });
    await page.keyboard.press(shortcut);
    await url.fill('https://spelt.dev/releases');
    await url.press('Enter');
    assert.equal(await page.getByRole('link', { name: 'https://spelt.dev/releases', exact: true }).count(), 1,
      'with an empty paragraph, the URL can also serve as the link label');

    assert.deepEqual(errors, []);
    console.log('PASS: the link dialog adds and edits destinations, and image and math commands keep exact Markdown and undo.');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
