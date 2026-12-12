const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

const filename = 'Evaluation_expansion_master_guide_2026-12-08.md';
const folder = '/docs';
const entries = [
  {name:'Notes', directory:true, depth:0, path:'/docs/Notes'},
  {name:'Nested.md', directory:false, depth:1, path:'/docs/Notes/Nested.md'},
  {name:filename, directory:false, depth:0, path:'/docs/' + filename},
  {name:'LOCAL-CHANGES.md', directory:false, depth:0, path:'/docs/LOCAL-CHANGES.md'},
  {name:'Intro.md', directory:false, depth:0, path:'/docs/Intro.md'}
];
(async () => {
  const session = await openEditor('# Guide\n\n> A `small` example\n\n---\n\n## Chapter\n');
  const {page} = session;
  try {
    await page.evaluate(({folder, entries}) => {
      updateFolderListing({ path:folder, name:'Documents', entries });
      setFolderVisible(true);
      renderFolderEntries();
    }, {folder, entries});
    const tree = page.locator('#folder-items');
    const item = tree.getByRole('treeitem', { name:filename, exact:true });
    assert.equal(await page.locator('#file-browser h2').innerText(), 'Documents');
    await tree.getByRole('treeitem', { name:'Notes' }).click();
    await page.evaluate(() => document.fonts.ready);
    for (const width of [200,520]) {
      await page.locator('#file-browser').evaluate((el,w)=>el.style.setProperty('--dock-sidebar-width', w+'px'),width);
      const info = await item.evaluate(row=>{
        const head = row.querySelector('.tree-stem'), end = row.querySelector('.tree-tail');
        return {full:row.textContent, end:end.textContent, clipped:head.scrollWidth > head.clientWidth,
          suffixFits:end.getBoundingClientRect().right <= row.getBoundingClientRect().right,
          positions:[...document.querySelectorAll('.folder-entry .tree-label')].map(el=>el.getBoundingClientRect().left)};
      });
      assert.ok(await tree.locator('.tree-tail').evaluateAll(tails => tails.every(t => t.scrollWidth <= t.clientWidth + 1)),
        'filename endings must not be clipped even when the full label fits');
      assert.equal(info.full,filename);
      assert.ok(info.end.endsWith('12-08.md') && info.suffixFits);
      assert.equal(info.clipped,width === 200);
      assert.equal(info.positions[0],info.positions[2]);
      assert.ok(info.positions[1] > info.positions[0]);
    }
    await page.locator('#folder-quick-open').click();
    assert.equal(await page.locator('#command-scope').textContent(), 'Quick open');
    await page.locator('#command-search').fill('12-08');
    assert.equal(await page.locator('#command-list .command-label').first().textContent(),filename);
    await page.keyboard.press('Escape');
    await page.evaluate(() => { applyTheme('nord',false); setLabExtension('retro-terminal',true); });
    await page.waitForFunction(()=>document.getElementById('lab-retro-style')?.sheet);
    for (const theme of ['nord','system']) {
      await page.evaluate(t => applyTheme(t,false),theme);
      const css = await page.locator('#preview').evaluate(el=>{
        const style = s => getComputedStyle(el.querySelector(s));
        return [style('h1').borderBottomWidth,style('h2').borderBottomWidth,style('hr').borderTopStyle,
          style('blockquote').borderTopWidth,style('blockquote').borderLeftWidth,style('blockquote code').borderLeftWidth];
      });
      assert.deepEqual(css,['0px','0px','solid','0px','2px','0px']);
    }
    assert.deepEqual(session.errors,[]);
    console.log('PASS: file tree alignment, long labels, Quick open and restrained Retro Terminal rules');
  } finally {await session.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
