const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

(async () => {
  const session = await openEditor('word '.repeat(1800) + 'needle');
  try {
    const { page } = session;
    const positions = await page.evaluate(() => {
      setDocumentMode('source');
      jumpToSource(5500);
      const input = $('document-source'), before = input.scrollTop;
      syncDocumentMode();
      return [before, input.scrollTop];
    });
    assert.ok(positions[0] > 0);
    assert.equal(positions[1], positions[0], 'refresh preserves the wrapped viewport');
    await page.evaluate(() => {
      current.path = '/docs/test.md';
      activeFolder = { path: '/docs', name: 'docs' };
      openFolderSearch();
      $('folder-search-input').value = 'needle';
      return searchFolderContents();
    });
    await page.locator('.grep-match').first().click();
    assert.equal(await page.locator('#document-source').evaluate(input =>
      input.value.slice(input.selectionStart, input.selectionEnd)), 'needle');
    await page.evaluate(() => { setDocumentMode('edit'); revealSourceForEdit(5500, 5506); });
    assert.equal(await page.evaluate(() => documentMode), 'source');
    assert.deepEqual(session.errors, []);
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
