const assert = require('node:assert/strict');
const {openEditor} = require('./editor-browser.cjs');
(async()=>{
  const session = await openEditor('Current draft\n');
  const {page}=session;
  try {
    await page.evaluate(()=>{
      const base=window.__TAURI__.core.invoke;
      current.documentId='original';
      current.path='/tmp/original.md';
      registerDocument(current);
      window.__TAURI__.core.invoke=(name,args)=>{
        if(name==='document_versions') return Promise.resolve(args.action==='list'?[{time:12345,id:'one',bytes:12}]:'Old content\n');
        if(name==='new_document') return Promise.resolve({documentId:'copy'});
        if(name==='save_document') { window.lastLimit=args.versionLimit; return Promise.resolve({path:current.path,name:'original.md'}); }
        return base(name,args);
      };
    });
    await page.evaluate(()=>save());
    assert.equal(await page.evaluate(()=>window.lastLimit),0);
    await page.evaluate(()=>{openPreferencesPanel();showSettingsSection('workspace');});
    await page.locator('#preference-versions').selectOption('10');
    await page.locator('#preferences-workspace-reset').click();
    assert.equal(await page.locator('#preference-versions').inputValue(),'0');
    await page.locator('#preference-versions').selectOption('5');
    await page.keyboard.press('Escape');
    await page.evaluate(()=>save());
    assert.equal(await page.evaluate(()=>window.lastLimit),5);
    await page.evaluate(()=>runAppAction('versions'));
    await page.locator('#review-list button').first().click({timeout:2500});
    await page.locator('.conflict-comparison textarea').first().waitFor({timeout:2500});
    assert.deepEqual(await page.locator('.conflict-comparison textarea').evaluateAll(nodes=>nodes.map(n=>n.value)),['Current draft\n','Old content\n']);
    await page.getByRole('button',{name:'Restore as copy'}).click();
    await page.waitForFunction(()=>current.documentId==='copy' && !transitionLocked,null,{timeout:4000});
    assert.deepEqual(await page.evaluate(()=>[current.path,current.content,dirty(),documents.get('original').content]),[null,'Old content\n',true,'Current draft\n']);
    assert.deepEqual(session.errors,[]);
    console.log('PASS: version retention is opt-in and compare restores a separate unsaved copy');
  } finally { await session.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
