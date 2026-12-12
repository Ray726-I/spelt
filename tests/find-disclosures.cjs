const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');
const source = ['# Report', '', 'Ordinary text here.', '', '<details>', '<summary>Outside</summary>', '',
  '<details>', '<summary>Inside</summary>', '', 'The transect average.', '', '</details>', '', '</details>', '',
  '```mermaid', 'graph TD', 'A-->B', '```', '', '- [x] Done', '- [ ] Pending', ''].join('\n');

(async () => {
  const s = await openEditor(source);
  const { page } = s;
  try {
    const folds = page.locator('#preview details');
    await folds.first().waitFor();
    async function find(term) {
      await page.keyboard.press('Control+f');
      await page.locator('#find-input').fill(term);
      await page.waitForFunction(t => activeFindMatch()?.from === current.content.indexOf(t), term);
    }
    await find('transect');
    assert.equal(await page.locator('#preview details[open]').count(), 2);
    assert.ok(await page.locator('#find-input').evaluate(el => el === document.activeElement));
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#preview details[open]').count(), 0);
    await find('A-->B');
    assert.ok(await page.locator('#find-show-source').isVisible());
    await page.keyboard.press('Escape');
    await find('Ordinary');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
    assert.ok(await page.locator('.selection-format').isHidden());
    await page.evaluate(() => { showReadingCompanion(current); });
    await page.locator('#companion-preview details').first().waitFor();
    assert.equal(await page.locator('#companion-preview .task-complete').count(), 1);
    assert.equal(await page.locator('#companion-preview .task-item input:disabled').count(), 2);
    await page.evaluate(() => openCompanionFind());
    await page.locator('#companion-find input').fill('transect');
    await page.waitForFunction(() => companionMatches.length > 0);
    assert.equal(await page.locator('#companion-preview details[open]').count(), 2);
    await page.locator('#companion-preview details details summary').click();
    await page.locator('#companion-preview details details summary').click();
    await page.evaluate(() => closeCompanionFind(false));
    assert.equal(await page.locator('#companion-preview details[open]').count(), 1);
    assert.equal(await page.evaluate(() => current.content), source);
    assert.deepEqual(s.errors, []);
    console.log('PASS: Find reveals folded results and respects manual toggles without opening formatting controls');
  } finally { await s.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
