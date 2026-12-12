const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

const source = [
  '<details open>',
  '<summary><strong>Extreme Nesting Test: 3-Level Collapsible with Table, Math &amp; Mermaid</strong></summary>',
  '',
  '| Feature | Status | Description | Destination | Duration | Priority |',
  '| --- | --- | --- | --- | --- | --- |',
  '| Tests | OK | Short | Local | Short | High |',
  '',
  '</details>',
  '',
  '> [!NOTE]',
  '> Some text.',
  '',
  '> [!warning]- Collapsed',
  '> Hidden text.',
  '',
  '| Service | Region | Status | Duration | Throughput | Latency | Priority |',
  '| --- | --- | --- | --- | --- | --- | --- |',
  '| A | B | C | 98,765.43 | E | F | `gateway` |',
  '',
  '```js',
  'const firstLine = "A long line in a code block should stay clear of the language picker.";',
  '```',
  ''
].join('\n');

(async () => {
  const session = await openEditor(source, { width: 1030, height: 900 });
  try {
    const { page } = session;
    const summary = page.locator('#preview .extension-preview > details:not(.markdown-alert) > summary');
    await summary.waitFor();
    const folded = page.locator('#preview details.markdown-alert-warning');
    await folded.waitFor();
    assert.equal(await folded.evaluate(node => node.open), false);
    assert.equal(await folded.locator('summary').textContent(), 'Collapsed');
    await page.evaluate(() => document.fonts.ready);
    const issues = [];
    for (const width of [1030, 480]) {
      await page.setViewportSize({ width, height: 900 });
      await summary.hover();
      const problems = await page.locator('#preview').evaluate(root => {
        const failures = [];
        const rects = node => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return [...range.getClientRects()];
        };
        function checkOverlap(text, controls) {
          const box = root.querySelector(controls).getBoundingClientRect();
          if (rects(root.querySelector(text)).some(r => r.right > box.left && r.left < box.right &&
              r.bottom > box.top && r.top < box.bottom)) failures.push(controls + ' covers text');
        }
        if (root.querySelector('.extension-actions')) failures.push('obsolete preview controls');
        checkOverlap('.code-surface code', '.code-fence-info');
        for (const cell of root.querySelectorAll('th, .tableWrapper td')) {
          const text = cell.querySelector('code') || cell.querySelector('p') || cell;
          if (rects(text).length > 1) failures.push('split cell ' + cell.textContent);
        }
        for (const element of root.querySelectorAll('.extension-preview, .ProseMirror')) {
          if (element.scrollWidth > element.clientWidth + 1) failures.push('overflow in ' + element.className);
        }
        for (const alert of root.querySelectorAll('.markdown-alert')) {
          const last = alert.matches('details:not([open])') ? alert.querySelector('summary') : alert.lastElementChild;
          if (parseFloat(getComputedStyle(last).marginBottom)) failures.push('extra space below ' + last.textContent);
        }
        return failures;
      });
      issues.push(...problems.map(problem => width + 'px ' + problem));
    }
    assert.deepEqual(issues, []);
    // Projected HTML tables have no editor table wrapper. They must scroll
    // themselves, without moving the document or trapping the final cells.
    const nestedTable = page.locator('#preview details table');
    const isLastColumnVisible = () => {
      const table = document.querySelector('#preview details table');
      const last = table.querySelector('th:last-child').getBoundingClientRect();
      return last.right <= table.getBoundingClientRect().right + 1;
    };
    assert.equal(await page.evaluate(isLastColumnVisible), false);
    await nestedTable.hover();
    await page.mouse.wheel(1000, 0);
    await page.waitForFunction(isLastColumnVisible, undefined, { timeout: 5000 });
    await summary.click();
    assert.equal(await summary.evaluate(s => s.parentElement.open), false);
    await summary.focus();
    await page.keyboard.press('Enter');
    assert.equal(await summary.evaluate(s => s.parentElement.open), true);
    await page.evaluate(() => {
      setDocumentMode('reading');
      document.documentElement.setAttribute('data-plain-tables', '');
    });
    const plain = await page.locator('.tableWrapper tbody tr:last-child td').nth(1).evaluate(cell =>
      [getComputedStyle(cell).borderLeftColor, getComputedStyle(cell.parentElement).backgroundColor]);
    assert.deepEqual(plain, ['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)'], 'plain tables hide guides and row tint');
    assert.equal(await page.evaluate(() => current.content), source);
    assert.deepEqual(session.errors, []);
    console.log('PASS: disclosure controls, narrow tables, code labels and callout spacing.');
  } finally {
    await session.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
