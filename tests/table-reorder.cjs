const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

const source = [
  '| A | B | C |', '| --- | --- | --- |', '| 1 | 2 | 3 |', '',
  '| Step | Time | Loss |', '| :--- | ---: | ---: |',
  '| First | `12` | **one** |', '| Second | `14` | two |', '| Last | `~16` | `~18` |', ''
].join('\n');

(async () => {
  const session = await openEditor(source, {width: 1460, height: 850});
  const { page } = session;
  try {
    const host = page.locator('#preview .tableWrapper').last();
    const dialog = page.getByRole('dialog', {name: 'Expanded table'});
    const grid = dialog.locator('table');
    const order = table => table.locator('tr > :first-child').allTextContents();
    const original = ['Step', 'First', 'Second', 'Last'];
    const drag = async (root, kind, from, to, cancel = false) => {
      const row = kind === 'row';
      const items = root.locator(row ? 'table tr' : 'table th');
      const start = await items.nth(from).boundingBox();
      const target = await items.nth(to).boundingBox();
      await page.mouse.move(row ? Math.max(60, start.x + 3) : start.x + start.width / 2, start.y + (row ? start.height / 2 : 3));
      const handle = page.locator('[data-handle-' + kind + '="' + from + '"]:visible');
      await handle.waitFor({timeout:2000});
      const grip = await handle.boundingBox();
      const x = grip.x + grip.width / 2, y = grip.y + grip.height / 2;
      await page.mouse.move(x,y);
      await page.mouse.down();
      await page.mouse.move(row ? x : target.x + target.width * .8, row ? target.y + target.height * (from < to ? .8 : .2) : y, { steps: 5 });
      await page.locator('.folio-table-drop-line:visible').waitFor({timeout:2000});
      if (cancel) await page.keyboard.press('Escape');
      await page.mouse.up();
      assert.equal(await page.locator('.folio-table-drag-preview').count(), 0);
    };
    await host.locator('.diagram-expand').click();
    await dialog.getByRole('button', {name: 'Zoom in'}).click();
    await drag(dialog, 'row', 1, 2, true);
    assert.ok(await dialog.isVisible());
    assert.equal(await page.evaluate(() => current.content),source);
    await drag(dialog,'row',1,2);
    assert.deepEqual(await order(grid), ['Step','Second','First','Last']);
    assert.deepEqual(await order(host), await order(grid));
    await drag(dialog,'col',0,1);
    assert.deepEqual(await grid.locator('th').allTextContents(), ['Time','Step','Loss']);
    assert.deepEqual(await host.locator('th').allTextContents(), ['Time','Step','Loss']);
    assert.equal(await dialog.locator('.diagram-viewer-zoom').textContent(),'125%');
    await page.keyboard.press('Control+z');
    assert.deepEqual(await order(grid), ['Step','Second','First','Last']);
    await page.keyboard.press('Control+Shift+z');
    assert.deepEqual(await grid.locator('th').allTextContents(), ['Time','Step','Loss']);
    await page.keyboard.press('Control+z');
    const grip = dialog.locator('[data-handle-col]');
    await grid.locator('th').first().hover();
    await grip.focus();
    await page.keyboard.press('ArrowRight');
    assert.deepEqual(await grid.locator('th').allTextContents(), ['Time','Step','Loss']);
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    await page.keyboard.press('Control+z');
    await page.waitForFunction(text => current.content === text,source, {timeout:2500});
    await host.locator('.block-width').click();
    await drag(host,'row',2,1);
    assert.deepEqual(await order(host), ['Step','Second','First','Last']);
    await page.keyboard.press('Control+z');
    await page.waitForFunction(text => current.content === text,source, {timeout:2500});
    assert.deepEqual(await order(host),original);
    await page.evaluate(() => setDocumentMode('reading'));
    await host.locator('.diagram-expand').click();
    await grid.locator('td').first().hover({position:{x:3,y:20}});
    assert.equal(await dialog.locator('[data-handle-row]').count(),0);
    assert.deepEqual(session.errors,[]);
    console.log('PASS: expanded and wide table moves, zoom, cancel, undo and reading protection');
  } finally { await session.close(); }
})().catch(error => {console.error(error); process.exitCode = 1;});
