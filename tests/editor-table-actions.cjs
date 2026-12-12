const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

(async () => {
  const source = '| Name | Score |\n| --- | --- |\n| Alpha | 2 |\n| Beta | 1 |\n| Gamma | 3 |\n';
  const session = await openEditor(source);
  try {
    const { page } = session;
    const hoverEdge = async edge => {
      const box = await page.locator('#preview table').boundingBox();
      const point = edge === 'bottom' ? [box.x + box.width / 2, box.y + box.height - 3]
        : edge === 'right' ? [box.x + box.width - 3, box.y + box.height / 2]
          : edge === 'top' ? [box.x + box.width / 2, box.y + 3]
            : [box.x + 3, box.y + box.height * .4];
      await page.mouse.move(...point);
    };
    await page.locator('#preview td').first().click();
    await page.locator('[data-handle-row="1"]:visible').waitFor({timeout:1500});
    assert.ok(await page.locator('[data-handle-col="0"]').isVisible(), 'cell hover reveals both grips');
    const appendRow = page.locator('.folio-table-add[data-table-append="row"]');
    const appendColumn = page.locator('.folio-table-add[data-table-append="column"]');
    await hoverEdge('bottom'); await appendRow.waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => current.content), source, 'table controls do not edit on reveal');
    await appendRow.click();
    assert.equal(await page.locator('#preview tr').count(), 5);
    await page.keyboard.press('Control+z');
    await page.waitForFunction(text => current.content === text, source);
    await page.locator('#preview td').first().click();
    await hoverEdge('right'); await appendColumn.click();
    assert.equal(await page.locator('#preview tr').first().locator('th').count(), 3);
    await page.keyboard.press('Control+z');
    await page.waitForFunction(text => current.content === text, source);

    await page.locator('#preview td').first().click({ button: 'right' });
    const menu = page.getByRole('menu', { name: 'Table menu' });
    await menu.waitFor({ state: 'visible' });
    assert.equal(await page.locator('.folio-table-submenu:visible').count(), 0, 'opening the menu does not automatically open a submenu');
    await menu.getByRole('button', { name: 'Row submenu' }).hover();
    const boxes = await page.evaluate(() => {
      const main = document.querySelector('.folio-table-menu').getBoundingClientRect();
      const sub = document.querySelector('.folio-table-submenu:not([hidden])').getBoundingClientRect();
      return { mainRight: main.right, subLeft: sub.left, x: sub.left + 30, y: sub.top + 20 };
    });
    assert.ok(boxes.subLeft >= boxes.mainRight - 12, `submenu appears beside the main menu, not clipped inside it: ${JSON.stringify(boxes)}`);
    await page.mouse.move(boxes.x, boxes.y, { steps: 12 });
    assert.equal(await page.locator('.folio-table-submenu:visible').count(), 1, 'submenu stays open when moving into it');
    for (const label of ['Insert row above', 'Duplicate row']) assert.equal(await menu.getByRole('menuitem', { name: label, exact: true }).count(), 1, `${label} is available`);
    await menu.getByRole('button', { name: 'Column submenu' }).hover();
    for (const label of ['Insert column left', 'Duplicate column', 'Align center']) assert.equal(await menu.getByRole('menuitem', { name: label, exact: true }).count(), 1, `${label} is available`);
    assert.equal(await menu.getByRole('menuitem', { name: 'Sort ascending', exact: true }).count(), 1);
    await menu.getByRole('button', { name: 'Row submenu' }).hover();
    await menu.getByRole('menuitem', { name: 'Duplicate row' }).click();
    assert.equal(await page.locator('#preview tr').count(), 5);
    await page.keyboard.press('Control+z');
    await page.waitForFunction(text => current.content === text, source);

    await page.locator('#preview td').first().click({ button: 'right' });
    await menu.waitFor({ state: 'visible' });
    await page.keyboard.press('ArrowDown'); // Edit Markdown
    await page.keyboard.press('ArrowDown'); // Copy table
    await page.keyboard.press('ArrowDown'); // Row submenu
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.locator('.folio-table-submenu:visible').count(), 1, 'keyboard opens the submenu');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await page.locator('.folio-table-submenu:visible').count(), 0, 'keyboard returns to the main menu');
    await page.keyboard.press('Escape');
    assert.equal(await menu.isHidden(), true, 'Escape closes the main menu');

    await page.locator('#preview td').first().click();
    await hoverEdge('left');
    const row = page.locator('[data-handle-row="1"]');
    await row.focus(); await page.keyboard.press('ArrowDown');
    assert.equal(await page.locator('#preview tr').nth(1).locator('td').first().innerText(), 'Beta', 'keyboard row movement changes order');
    await page.keyboard.press('Control+z');
    await page.waitForFunction(text => current.content === text, source);
    await page.locator('#preview td').first().click();
    await hoverEdge('left');
    const dragRow = page.locator('[data-handle-row="1"]');
    const targetRow = page.locator('#preview tr').nth(3);
    const start = await dragRow.boundingBox(), target = await targetRow.boundingBox();
    assert.ok(start && target, 'row handle and drop target exist');
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(start.x + start.width / 2, target.y + target.height - 1, { steps: 12 });
    await page.locator('.folio-table-drag-preview').waitFor({ state: 'visible' });
    assert.equal(await page.locator('.folio-table-drag-source').count(), 1, 'drag marks the original row');
    assert.equal(await page.locator('.folio-table-drag-preview *').count(), 0, 'drag uses a lightweight outline');
    assert.ok(await page.locator('.folio-table-drop-line').isVisible());
    assert.ok(await page.locator('#preview tr > *').evaluateAll(cells => cells.every(cell =>
      getComputedStyle(cell).visibility === 'visible' && getComputedStyle(cell).transform === 'none')));
    assert.equal(await page.evaluate(() => current.content), source, 'no changes until drop');
    await page.mouse.up();
    assert.equal(await page.locator('#preview tr').nth(1).locator('td').first().innerText(), 'Beta', 'dragging a row changes its order');
    assert.equal(await page.locator('style[data-folio-table-live]').count(), 0, 'row drag removes its scoped animation styles');
    assert.equal(await page.evaluate(() => [...document.querySelectorAll('#preview table')].some(table => [...table.classList].some(name => name.startsWith('folio-table-live-')))), false, 'row drag leaves no animation scope class');
    assert.equal(await page.evaluate(() => window.getSelection().toString()), '', 'dragging does not leave text selected');
    assert.equal(await page.locator('#preview .selectedCell').count(), 0, 'dragging does not leave a cell range selected');
    await page.keyboard.press('Control+z');
    await page.waitForFunction(text => current.content === text, source);

    // Columns use the same outline and insertion line.
    await page.locator('#preview td').first().click();
    await hoverEdge('top');
    const dragColumn = page.locator('[data-handle-col="0"]');
    const tableBox = await page.locator('#preview table').boundingBox();
    const columnStart = await dragColumn.boundingBox();
    await page.mouse.move(columnStart.x + columnStart.width / 2, columnStart.y + columnStart.height / 2);
    await page.mouse.down();
    await page.mouse.move(tableBox.x + tableBox.width + 4, tableBox.y + tableBox.height / 2, { steps: 12 });
    await page.locator('.folio-table-drag-preview').waitFor({ state: 'visible' });
    assert.equal(await page.locator('.folio-table-drag-preview *').count(), 0, 'drag uses a lightweight outline');
    assert.ok(await page.locator('.folio-table-drop-line').isVisible());
    assert.ok(await page.locator('#preview tr > *').evaluateAll(cells => cells.every(cell =>
      getComputedStyle(cell).visibility === 'visible' && getComputedStyle(cell).transform === 'none')));
    assert.equal(await page.evaluate(() => current.content), source, 'no changes until drop');
    await page.mouse.up();
    assert.deepEqual(await page.locator('#preview tr').first().locator('th').allTextContents(), ['Score', 'Name'], 'dragging a column changes its order');
    assert.equal(await page.locator('style[data-folio-table-live]').count(), 0, 'column drag removes its scoped animation styles');
    await page.keyboard.press('Control+z');
    await page.waitForFunction(text => current.content === text, source);

    await page.locator('#document-mode-menu-button').click(); await page.locator('#lock-document').click();
    await hoverEdge('bottom');
    assert.equal(await appendRow.isDisabled(), true, 'lock disables append');
    assert.equal(await page.evaluate(() => current.content), source);

    await page.locator('#document-mode-menu-button').click();
    await page.locator('#lock-document').click();
    const rowLine = value => `| ${Array(18).fill(value).join(' | ')} |\n`;
    const wideTable = rowLine('Column') + rowLine('---') + rowLine('Value').repeat(30);
    await page.evaluate(text => editor.replaceContent(text), wideTable);
    const wrapper = page.locator('#preview .tableWrapper');
    await wrapper.locator('td').first().hover({ position: { x: 3, y: 12 } });
    await page.locator('[data-handle-row="1"]').hover();
    const scroller = page.locator('#reader-scroll');
    const top = await scroller.evaluate(node => node.scrollTop);
    const left = await wrapper.evaluate(node => node.scrollLeft);
    await page.mouse.wheel(200, 200);
    await page.waitForFunction(({ top, left }) =>
      $('reader-scroll').scrollTop > top && document.querySelector('#preview .tableWrapper').scrollLeft > left,
    { top, left }, { timeout: 5000 });
    assert.equal(await page.evaluate(() => current.content), wideTable, 'wheel scrolling over table controls never edits the table');
    assert.deepEqual(session.errors, []);
    console.log('PASS: table controls support actions, arrangement, scrolling, undo and lock.');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
