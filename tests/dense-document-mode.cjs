'use strict';
const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

(async () => {
  const session = await openEditor('# First');
  try {
    const { page } = session;
    await page.evaluate(async () => {
      const invoke = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = (command, args) => {
        if (command === 'preview_check') return Promise.resolve({ limited: null, blocks: 5100 });
        return invoke(command, args);
      };
      await requestOpen('/dense.md');
    });
    assert.equal(await page.evaluate(() => documentLimited), true);
    assert.equal(await page.locator('#retry-preview').isEnabled(), true);
    await page.locator('#retry-preview').click();
    await page.waitForFunction(() => editor && !documentLimited && !busy);
    assert.equal(await page.evaluate(() => documentMode), 'edit');
    assert.deepEqual(session.errors, []);
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
