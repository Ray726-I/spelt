'use strict';
const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const redo = process.platform === 'win32' ? 'Control+y' : `${mod}+Shift+z`;

async function exercise(kib, fallback) {
  const tail = 'Final unique phrase.';
  const paragraph = 'A paragraph with plain text for this document. '.repeat(6) + '\n\n';
  const source = paragraph.repeat(Math.ceil(kib * 1024 / paragraph.length)) + tail;
  const session = await openEditor(source, undefined, { allowFallback: true });
  try {
    const { page } = session;
    assert.equal(await page.evaluate(() => documentLimited), fallback);
    await page.evaluate(() => { setDocumentMode('source'); jumpToSource(current.content.length); });
    await page.locator('#virtual-source .cm-content').waitFor({ state: 'visible' });
    assert.ok(await page.locator('#virtual-source .cm-line').count() < 300);
    await page.keyboard.type('!!!');
    assert.equal(await page.evaluate(() => current.content.endsWith('phrase.!!!')), true);
    if (fallback) {
      assert.equal(await page.evaluate(() => replaceSourceText(0, 0, '日'.repeat(7 * 1024 * 1024))), false);
      assert.equal(await page.evaluate(() => current.content.endsWith('phrase.!!!')), true);
    }
    await page.keyboard.press(`${mod}+z`);
    await page.waitForFunction(() => current.content.endsWith('phrase.') && virtualSource.content === current.content);
    await page.keyboard.press(redo);
    await page.waitForFunction(() => current.content.endsWith('phrase.!!!') && virtualSource.content === current.content);
    await page.evaluate(() => openReplace());
    await page.locator('#find-input').fill(tail);
    await page.waitForFunction(() => $('find-result').textContent === '1 / 1');
    await page.locator('#replace-input').fill('Replacement');
    await page.locator('#replace-one').click();
    assert.equal(await page.evaluate(() => current.content.endsWith('Replacement!!!')), true);
    await page.evaluate(() => { closeFind(); });
    await page.keyboard.press('Control+s');
    await page.waitForFunction(() => savedContent === current.content);
    await page.evaluate(() => { toggleDocumentReadOnly(); focusSource(); });
    await page.keyboard.type('x');
    assert.equal(await page.evaluate(() => savedContent === current.content), true);
    await page.evaluate(() => toggleDocumentReadOnly());
    assert.equal(await page.evaluate(() => {
      const end = documentBuffer(current).length;
      return replaceSourceText(end, end, 'x') && virtualSource.buffer.text === undefined;
    }), true, 'typing keeps the changed CodeMirror snapshot as a rope');
    assert.deepEqual(session.errors, []);
  } finally { await session.close(); }
}
(async () => { await exercise(3072, true); await exercise(1024, false); })()
  .catch(error => { console.error(error); process.exitCode = 1; });
