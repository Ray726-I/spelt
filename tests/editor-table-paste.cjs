const assert = require('node:assert/strict');
const { buildEditorBundle, openIsolatedEditor } = require('./editor-temp-bundle.cjs');

(async () => {
  const bundle = buildEditorBundle();
  process.on('exit', () => bundle.cleanup());
  const source = 'Before.\n\n| Item | Score |\n| --- | ---: |\n| Keep | Old |\n\nAfter.\n';
  const session = await openIsolatedEditor(source, bundle.outfile, { width: 1000, height: 700 });
  try {
    const { page, errors } = session;
    const paste = (text, html) => page.evaluate(({ text, html }) => {
      const data = new DataTransfer();
      data.setData('text/plain', text);
      if (html) data.setData('text/html', html);
      document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, { text, html });
    const select = text => page.evaluate(text => {
      const offset = current.content.indexOf(text);
      editor.selectRange(offset, offset, true);
    }, text);
    const rows = () => page.locator('#preview table tr').evaluateAll(rows =>
      rows.map(row => Array.from(row.cells, cell => cell.innerText.trim())));
    await select('Old');
    await paste('42\t"first\nsecond"\r\n0\tA | <b> &amp; $x$\r\n');
    const pasted = [['Item', 'Score', ''], ['Keep', '42', 'first\nsecond'], ['', '0', 'A | <b> &amp; $x$']];
    assert.deepEqual(await rows(), pasted, 'a TSV rectangle grows the table from the destination cell');
    assert.equal(await page.locator('#preview table th').nth(1).evaluate(cell => cell.style.textAlign), 'right');
    const updated = await page.evaluate(() => current.content);
    assert.match(updated, /^Before\.\n\n[\s\S]*\n\nAfter\.\n$/);
    await page.evaluate(() => { setDocumentMode('source'); setDocumentMode('edit'); });
    assert.deepEqual(await rows(), pasted, 'special characters remain literal after reparsing');
    await page.evaluate(() => editor.undo());
    assert.equal(await page.evaluate(() => current.content), source, 'undo restores the exact original Markdown');

    await select('Old');
    await paste('one\ntwo', '<table><tr><td>one</td></tr><tr><td>two</td></tr></table>');
    assert.deepEqual(await rows(), [['Item', 'Score'], ['Keep', 'one'], ['', 'two']], 'one-column spreadsheet data uses the HTML table shape');
    await page.evaluate(() => editor.undo());

    await select('Old');
    await page.evaluate(async () => {
      const formats = { 'text/plain': 'one\ntwo', 'text/html': '<table><tr><td>one</td></tr><tr><td>two</td></tr></table>' };
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        readText: async () => formats['text/plain'],
        read: async () => [{ types: Object.keys(formats), getType: async type => new Blob([formats[type]], { type }) }]
      } });
      await editClipboard('paste');
    });
    assert.deepEqual(await rows(), [['Item', 'Score'], ['Keep', 'one'], ['', 'two']], 'Edit menu Paste uses the same clipboard table shape');
    await page.evaluate(() => editor.undo());

    await select('Old');
    await paste('ordinary\nmultiline text');
    assert.equal((await rows()).length, 2, 'ordinary multiline text stays inside a single cell');
    assert.deepEqual(errors, []);
    console.log('PASS: spreadsheet paste grows tables, preserves cell text and alignment, and undoes in one edit.');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
