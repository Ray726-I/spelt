const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');
(async () => {
  const s = await openEditor('A\n', {width: 515, height: 460});
  const {page} = s;
  try {
    await page.evaluate(() => {
      for (const dir of ['Lab/Raw','Field/Raw','Archive','Team']) {
        registerDocument({...current, documentId:dir, path:'/project/'+dir+'/Survey.md',name:'Survey.md', saved:'B'});
      }
      renderTabs();
    });
    for(const scope of ['files','documents']) {
      await page.evaluate(scope => openCommands(scope),scope);
      await page.locator('#command-search').fill('survey');
      const rows = await page.locator('#command-list .command-item').allInnerTexts();
      assert.equal(new Set(rows).size,4);
      assert.ok(rows.some(text=>text.includes('Field/Raw')));
      await page.keyboard.press('Escape');
    }
    assert.ok(await page.locator('.document-tab[data-dirty] .tab-unsaved').first().isVisible());
    assert.deepEqual(s.errors,[]);
    console.log('PASS: narrow pickers distinguish file names and dirty tabs keep their indicator');
  } finally { await s.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
