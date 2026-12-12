const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');
(async () => {
  const s = await openEditor('# First\n\nCheck [local](missing.md)\n');
  const { page } = s;
  try {
    await page.evaluate(() => {
      const invoke = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = (name,args) => name === 'check_document_links'
        ? Promise.resolve({checked:2, findings:[
          {line:3, target:'missing.md', reason:'Missing file', uncertain:false},
          {line:3, target:'<img>', reason:'Parent path not checked', uncertain:true}
        ]}) : invoke(name,args);
      editor.selectRange(3);
    });
    await page.keyboard.type('new');
    const caret = await page.evaluate(() => editor.getSelection().head);
    await page.evaluate(() => editor.selectRange(0));
    await page.evaluate(() => runAppAction('last-edit'));
    assert.equal(await page.evaluate(() => editor.getSelection().head),caret);
    await page.evaluate(() => runAppAction('check-links'));
    await page.locator('#review-list button').first().waitFor({timeout:1800});
    assert.equal(await page.locator('#review-list img').count(),0);
    assert.match(await page.locator('#review-list').innerText(),/Not checked/);
    await page.locator('#review-list button').first().click();
    assert.equal(await page.evaluate(() => documentMode),'source');
    assert.equal(await page.evaluate(() => sourceCaret($('document-source')).head === current.content.indexOf('Check')),true);
    assert.deepEqual(s.errors,[]);
    console.log('PASS: return to last edit and review links without interpreting target markup');
  } finally { await s.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
