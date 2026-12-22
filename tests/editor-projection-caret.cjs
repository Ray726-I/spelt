const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

const source = '# First heading\n\n' + 'More text.\n\n'.repeat(120)
  + '> [!NOTE]\n> This is a note callout.\n\n::: warning\nSecond block.\n:::\n\n'
  + 'After.\n\n'.repeat(25);

(async () => {
  const session = await openEditor(source);
  try {
    const { page } = session;
    await page.locator('#preview .extension-block').first().evaluate(node => node.scrollIntoView({ block: 'center' }));
    await page.locator('#preview .markdown-alert-title').nth(1).waitFor();
    await page.evaluate(() => document.fonts.ready);
    for (const title of await page.locator('#preview .markdown-alert-title').all()) {
      const [x, y, label] = await title.evaluate(node => {
        const range = document.createRange();
        range.selectNodeContents(node.lastChild);
        const rect = range.getBoundingClientRect();
        return [rect.right - 1, rect.top + rect.height / 2, node.textContent];
      });
      await page.mouse.click(x, y);
      assert.ok(await title.evaluate(node => {
        const caret = window.getSelection();
        return caret.isCollapsed && caret.focusNode === node.lastChild && caret.focusOffset === node.lastChild.length;
      }), "caret landed after the final letter");
      for (const key of ['Backspace', 'Delete', 'x']) {
        await page.keyboard.press(key);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await title.textContent(), label, key);
        assert.equal(await page.evaluate(() => current.content), source);
        assert.ok(Math.abs((await title.boundingBox()).y - y) < 40, 'callout remains in place');
      }
    }
    assert.deepEqual(session.errors, []);
    console.log('PASS: editing keys leave rendered callouts and the previous caret location untouched.');
  } finally { await session.close(); }
})();
