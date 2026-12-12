const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

const source = [
  'Ordinary paragraph.', '',
  '| First | Second |', '| --- | --- |', '| One | Two |', '',
  '```mermaid', 'graph LR', 'A-->B', '```', '',
  '$$', 'x^2+y^2', '$$', '',
  '<details open>', '<summary>A nested table</summary>', '',
  '| Col | Result |', '| --- | --- |', '| Nested | OK |', '', '</details>', '',
  '```csv', 'Name,Count', 'Apple,3', '```', ''
].join('\n');

(async () => {
  const session = await openEditor(source, { width: 1720, height: 930 });
  const { page } = session;
  try {
    const reader = page.locator('#reader-scroll');
    const paragraph = page.locator('#preview .ProseMirror > p').first();
    const width = locator => locator.evaluate(el => el.getBoundingClientRect().width);
    const textWidth = await width(paragraph);
    await page.locator('.code-table-toggle:visible').click();
    for (const selector of ['.tableWrapper', '.mermaid-host', '.math-block', 'details .projected-table', '.code-container[data-table-view]']) {
      const host = page.locator('#preview ' + selector).first();
      const button = host.locator(':scope > .block-tools > .block-width');
      await button.waitFor({ timeout: 4000 });
      await host.hover();
      assert.ok(await host.evaluate(el => {
        const tools = el.querySelector(':scope > .block-tools').getBoundingClientRect();
        const edge = el.getBoundingClientRect().right - tools.right;
        const content = el.querySelector('table, svg, .katex-display').getBoundingClientRect();
        return edge >= -1 && edge <= 10 && tools.bottom <= content.top + 1;
      }), selector + ' groups controls at the top right without covering content');
      const formulaSize = () => host.locator('.katex-html').evaluate(el => parseFloat(getComputedStyle(el).fontSize));
      const math = selector === '.math-block';
      const font = math ? await formulaSize() : 0;
      const before = await width(host);
      await button.click();
      assert.equal(await button.getAttribute('aria-pressed'), 'true');
      assert.ok(await width(host) > before + 100, selector + ' gains reading space');
      if (math) assert.ok(await formulaSize() >= font * 1.4, 'formula itself grows inline');
      if (await host.locator('table').count()) {
        assert.ok(await width(host.locator('th').last()) > 200, selector + ' spreads out the columns');
      }
      assert.equal(await width(paragraph), textWidth);
      assert.equal(await page.locator('#diagram-viewer[open]').count(), 0);
      const fits = () => host.evaluate(el => {
        const pane = el.closest('.reader-scroll');
        const left = el.getBoundingClientRect().left - pane.getBoundingClientRect().left;
        const right = pane.clientWidth - left - el.getBoundingClientRect().width;
        return left >= 0 && left < 32 && right >= 0 && right < 32 && pane.scrollWidth <= pane.clientWidth + 1;
      });
      assert.ok(await fits(), selector + ' stays inside the reader');
      await page.setViewportSize({ width: 1150, height: 930 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.ok(await fits(), selector + ' adapts to a resize');
      await page.setViewportSize({ width: 1720, height: 930 });
      await button.focus();
      await page.keyboard.press('Enter');
      assert.equal(await button.getAttribute('aria-pressed'), 'false');
      assert.equal(await width(host), before);
      if (math) assert.equal(await formulaSize(), font);
    }
    const csv = page.locator('#preview .code-container[data-language="csv"]');
    await csv.locator('.block-width').click();
    await csv.locator('.code-table-toggle').click();
    assert.equal(await csv.locator('.block-wrap').count(), 1);
    assert.equal(await csv.locator('.block-width').getAttribute('aria-pressed'), 'false');
    assert.equal(await width(csv), textWidth);
    await page.evaluate(() => setDocumentMode('reading'));
    await page.locator('#preview .tableWrapper .block-width').click();
    assert.ok(await width(page.locator('#preview .tableWrapper')) > textWidth);
    await page.evaluate(() => showReadingCompanion(current));
    const other = page.locator('#companion-preview .projected-table').first();
    await other.locator('.block-width').click();
    assert.ok(await other.evaluate(el => el.getBoundingClientRect().left >= el.closest('#companion-scroll').getBoundingClientRect().left));
    await page.locator('#companion-preview .math-block .block-width').click({timeout:3000});
    assert.equal(await reader.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    assert.equal(await page.evaluate(() => current.content), source);
    assert.deepEqual(session.errors, []);
    console.log('PASS: inline width toggles independently, fits each pane and preserves Markdown.');
  } finally { await session.close(); }

  const narrow = await openEditor([
    '| Item | Status | Quoted | Text | Value |',
    '| --- | --- | --- | --- | --- |',
    '| one | two | three | four | five |', ''
  ].join('\n'), { width: 480, height: 700 });
  try {
    const table = narrow.page.locator('#preview .tableWrapper');
    await table.evaluate(el => { el.scrollLeft = el.scrollWidth; });
    await table.locator('th:last-child').hover({ position: { x: 20, y: 3 } });
    const grip = narrow.page.locator('.folio-table-handle[data-handle-col]');
    await grip.waitFor({ timeout: 3000 });
    const handle = await grip.boundingBox();
    const controls = await table.locator('.block-tools').boundingBox();
    assert.ok(handle.x + handle.width <= controls.x, 'last column grip stays clear of the width control');
    assert.deepEqual(narrow.errors, []);
  } finally { await narrow.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
