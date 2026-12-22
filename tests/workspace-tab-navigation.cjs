const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');
(async () => {
 const source = Array.from({length:140},(_,i)=>`Paragraph ${i} with ordinary document text.\n`).join('\n');
 const s = await openEditor(source,{width:1000,height:650});
 try { const {page}=s;
  await page.evaluate(async source=>{const original=window.__TAURI__.core.invoke;let n=0;window.__TAURI__.core.invoke=async(cmd,args={})=>{if(cmd==='open_document')return {documentId:'doc-'+(++n),path:args.path,name:args.path.slice(1),content:source,writable:true};if(cmd==='new_document')return {documentId:'doc-'+(++n),revision:0};if(/^(activate_document|close_document|recovery_)/.test(cmd))return cmd==='recovery_list'?[]:null;return original(cmd,args)};await requestOpen('/a.md');},source);
  await page.evaluate(() => { window.firstTabSurface = $('preview').querySelector('.ProseMirror'); });
  await page.evaluate(()=>{const el=$('reader-scroll');el.scrollTop=950}); await page.waitForTimeout(100);
  const saved=await page.evaluate(()=>$('reader-scroll').scrollTop); assert.ok(saved>500);
  await page.evaluate(()=>requestOpen('/b.md')); await page.evaluate(() => { window.firstTabButton = $('tab-doc-1'); }); await page.evaluate(()=>$('reader-scroll').scrollTop=500); await page.waitForTimeout(100);
  await page.evaluate(() => setDocumentMode('reading'));
  assert.equal(await page.locator('#lock-document use').getAttribute('href'), '#i-lock');
  assert.equal(await page.evaluate(() => firstTabSurface.isConnected && firstTabSurface.closest('.parked-preview').inert), true,
    'the parked editor stays connected and inert');
  await page.locator('.document-tab').first().click(); await page.waitForFunction(()=>current.name==='a.md' && !busy); await page.waitForTimeout(350);
  assert.equal(await page.evaluate(() => $('preview').querySelector('.ProseMirror') === window.firstTabSurface), true,
    'a warm switch reuses the document editor');
  assert.equal(await page.evaluate(() => $('tab-doc-1') === window.firstTabButton), true,
    'a warm switch preserves the existing tab button');
  assert.equal(await page.locator('#lock-document use').getAttribute('href'), '#i-unlock');
  const actual=await page.evaluate(()=>$('reader-scroll').scrollTop);
  assert.ok(Math.abs(actual-saved)<3,`tab must restore scroll ${saved}, got ${actual}`);
  await page.keyboard.press('Control+h');
  await page.locator('#find-input').fill('Paragraph');
  await page.locator('#find-case').click();
  await page.locator('#replace-input').fill('A replacement');
  await page.waitForTimeout(100);
  assert.equal(await page.locator('#replace-bar').isVisible(),true,'replace bar is open on the active tab');
  await page.locator('.document-tab').nth(1).click(); await page.waitForFunction(()=>current.name==='b.md' && !busy);
  await page.evaluate(() => setDocumentMode('edit'));
  assert.equal(await page.locator('#replace-bar').isVisible(),false,'replace bar is per-tab');
  assert.equal(await page.locator('#find-case').getAttribute('aria-pressed'), 'false', 'a new tab uses its own search options');
  await page.locator('.document-tab').nth(0).click(); await page.waitForFunction(()=>current.name==='a.md' && !busy);
  assert.equal(await page.evaluate(()=>document.activeElement?.id),'tab-doc-1','clicking a tab focuses it for keyboard navigation');
  assert.equal(await page.locator('#tab-doc-1').evaluate(tab => tab.hasAttribute('data-pointer-focus')), true);
  assert.equal(await page.locator('#tab-doc-1').evaluate(tab => getComputedStyle(tab).outlineStyle), 'none');
  await page.keyboard.press('ArrowRight'); await page.waitForFunction(()=>current.name==='b.md' && !busy);
  assert.equal(await page.locator('#tab-doc-2').evaluate(tab => getComputedStyle(tab).outlineStyle), 'solid');
  await page.keyboard.press('ArrowLeft'); await page.waitForFunction(()=>current.name==='a.md' && !busy);
  assert.equal(await page.locator('#replace-bar').isVisible(),true,'returning to a tab restores its replace bar');
  assert.equal(await page.locator('#find-case').getAttribute('aria-pressed'), 'true', 'returning restores the tab’s case option');
  assert.equal(await page.locator('#replace-input').inputValue(), 'A replacement', 'returning restores the tab’s replacement text');
  await page.evaluate(() => { $('find-input').value = 'Paragraph'; updateFind(); nextFind(1); nextFind(1); });
  await page.locator('.document-tab').nth(1).click(); await page.waitForFunction(()=>current.name==='b.md' && !busy);
  await page.locator('.document-tab').nth(0).click(); await page.waitForFunction(()=>current.name==='a.md' && !busy);
  assert.match(await page.locator('#find-result').textContent(), /^3 \/ /, 'restored counter agrees with the saved match');
  await page.evaluate(() => { window.openTabButtons = [...document.querySelectorAll('.document-tab')]; });
  await page.evaluate(() => { $('replace-input').value = 'REPLACED'; replaceMatches(false); });
  assert.equal(await page.evaluate(() => current.content.indexOf('REPLACED')), source.indexOf('Paragraph 2'), 'replace changes the visibly restored match');
  assert.equal(await page.evaluate(() => openTabButtons.every(tab => tab.isConnected)), true, 'the first edit keeps the existing tab buttons');
  assert.match(await page.locator('#tab-doc-1').getAttribute('aria-label'), /unsaved changes/);
  await page.mouse.move(10, 300);
  const dirtyIndicator = () => page.locator('#tab-doc-1 .tab-unsaved').evaluate(dot => getComputedStyle(dot).visibility);
  assert.equal(await dirtyIndicator(), 'visible');
  await page.evaluate(source => editor.replaceContent(source), source);
  assert.equal(await page.evaluate(() => openTabButtons.every(tab => tab.isConnected)), true, 'returning to the saved text keeps the tab buttons');
  assert.doesNotMatch(await page.locator('#tab-doc-1').getAttribute('aria-label'), /unsaved changes/);
  assert.equal(await dirtyIndicator(), 'hidden');
  await page.keyboard.press('Escape');
  await page.evaluate(() => setDocumentMode('source')); await page.waitForTimeout(100);
  await page.evaluate(() => { const input=$('document-source'); input.setSelectionRange(0,0); input.scrollTop=950; }); await page.waitForTimeout(100);
  const sourceSaved=await page.evaluate(()=>$('document-source').scrollTop); assert.ok(sourceSaved>500);
  await page.locator('.document-tab').nth(1).click(); await page.waitForFunction(()=>current.name==='b.md' && !busy);
  await page.locator('.document-tab').nth(0).click(); await page.waitForFunction(()=>current.name==='a.md' && !busy); await page.waitForTimeout(300);
  const sourceActual=await page.evaluate(()=>$('document-source').scrollTop);
  assert.ok(Math.abs(sourceActual-sourceSaved)<3,`source tab must restore scroll ${sourceSaved}, got ${sourceActual}`);
  await page.evaluate(()=>newDocument()); await page.locator('.document-tab').first().click(); await page.waitForFunction(()=>current.name==='a.md' && !busy);
  assert.ok(Math.abs(await page.evaluate(()=>$('document-source').scrollTop)-sourceSaved)<3,'opening a new document preserves the outgoing tab position');
  const first=page.locator('.tab-item').first(), second=page.locator('.tab-item').nth(1);
  const a=await first.boundingBox(),b=await second.boundingBox();
  await page.mouse.move(a.x+a.width/2,a.y+a.height/2);await page.mouse.down();await page.mouse.move(b.x+b.width-4,b.y+b.height/2,{steps:8});
  assert.equal(await page.locator('.tab-drag-preview').count(),1,'drag has a visible preview');
  assert.equal(await page.locator('#tab-doc-1').count(),1,'preview does not duplicate document IDs');
  await page.mouse.up();
  const order=await page.locator('#tab-list .document-tab').allTextContents();assert.ok(order[0].includes('b.md')&&order[1].includes('a.md'),`drag changes tab order: ${order}`);
  assert.ok(Math.abs(await page.evaluate(()=>$('document-source').scrollTop)-sourceSaved)<3,'reordering keeps reading position');
  await page.waitForTimeout(250); await page.evaluate(()=>{renderedTabs='';renderTabs();});
  assert.ok((await page.locator('.document-tab').first().innerText()).includes('b.md'),'order survives a tab redraw');
  await page.locator('.document-tab').nth(1).focus();await page.keyboard.press('Alt+Shift+ArrowLeft');
  assert.ok((await page.locator('.document-tab').first().innerText()).includes('a.md'),'keyboard users can reorder tabs');
  const a2=await page.locator('.tab-item').first().boundingBox(), b2=await page.locator('.tab-item').nth(1).boundingBox();
  await page.mouse.move(a2.x+a2.width/2,a2.y+a2.height/2);await page.mouse.down();await page.mouse.move(b2.x+b2.width-3,b2.y+b2.height/2,{steps:5}); await page.keyboard.press('Escape');await page.mouse.up();
  assert.ok((await page.locator('.document-tab').first().innerText()).includes('a.md'),'Escape cancels tab reordering');
  await page.evaluate(()=>setDocumentMode('edit'));
  await page.locator('#preview .ProseMirror').click();
  const beforeTabName=await page.evaluate(()=>current.name);
  await page.keyboard.press('Control+Tab');
  await page.waitForFunction(name=>current.name!==name&&!busy,beforeTabName);
  assert.equal(await page.evaluate(()=>document.activeElement?.classList.contains('ProseMirror')),true,'Ctrl+Tab returns focus to the new document');
  await page.locator('#reader-scroll').click();
  await page.keyboard.press('Control+w');
  await page.waitForFunction(()=>documents.size===2 && !busy);
  assert.equal(await page.evaluate(()=>document.activeElement?.id),'reader-scroll','closing the active tab moves keyboard focus into the surviving document');
  await page.keyboard.press('Control+w');
  await page.waitForFunction(()=>documents.size===1 && !busy);
  await page.keyboard.press('Control+w');
  await page.waitForFunction(()=>documents.size===0 && !busy);
  assert.equal(await page.evaluate(()=>document.activeElement?.id),'welcome-open','closing the last tab focuses the welcome action');
  await page.evaluate(async () => {
    const invoke = window.__TAURI__.core.invoke;
    window.__TAURI__.core.invoke = async (command, args = {}) => {
      const result = await invoke(command, args);
      if (command === 'open_document' && args.path === '/reading.md') {
        return { ...result, content: result.content.trim().replaceAll('\n', '\n\n') };
      }
      return result;
    };
    await requestOpen('/reading.md');
    await setDocumentMode('reading');
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const reader = $('reader-scroll');
    // Model a tall asynchronous projection above the passage. On remount
    // it starts short and expands after the saved scroll offset is applied.
    window.expandReadingProjection = () => {
      $('preview').querySelector('.ProseMirror > p').style.minHeight = '500px';
    };
    expandReadingProjection();
    reader.scrollTop = 1400;
  });
  const readingTop = await page.evaluate(() => $('reader-scroll').scrollTop);
  assert.ok(readingTop > 500);
  await page.evaluate(() => requestOpen('/other.md'));
  for (let i = 0; i < 2; i++) {
    await page.getByRole('tab', { name: 'reading.md' }).click();
    await page.waitForFunction(() => current.name === 'reading.md' && !busy);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.evaluate(() => expandReadingProjection());
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const restoredTop = await page.evaluate(() => $('reader-scroll').scrollTop);
    assert.ok(Math.abs(restoredTop - readingTop) < 2, `late projection layout must keep the saved reading position (${readingTop} → ${restoredTop})`);
    await page.getByRole('tab', { name: 'other.md' }).click();
    await page.waitForFunction(() => current.name === 'other.md' && !busy);
  }
  const supportsSkipping = await page.evaluate(() => CSS.supports('content-visibility', 'auto') && CSS.supports('contain-intrinsic-block-size', 'auto 1lh'));
  if (supportsSkipping) {
    const line = 'A long paragraph wraps on the screen and uses multiple lines of layout. '.repeat(8);
    const large = Array.from({ length: 1500 }, (_, i) =>
      `Block ${i}. ${i % 2 ? line.trim() : 'A short paragraph.'}`).join('\n\n');
    await page.evaluate(async content => {
      const invoke = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = async (command, args = {}) => {
        if (command === 'open_document' && args.path === '/large.md') return { documentId: 'doc-large', path: args.path, name: 'large.md', content, writable: true };
        return invoke(command, args);
      };
      await requestOpen('/large.md');
      const paragraphs = $('preview').querySelectorAll('.ProseMirror > p');
      paragraphs[125].scrollIntoView({ block: 'start', behavior: 'instant' });
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, large);
    assert.equal(await page.locator('#preview .ProseMirror > p').first().evaluate(node => getComputedStyle(node).contentVisibility),
      'auto', 'short paragraphs can skip layout in the same document');
    assert.equal(await page.locator('#preview .ProseMirror > p').last().evaluate(node => getComputedStyle(node).contentVisibility),
      'visible', 'long wrapped paragraphs keep their actual layout height');
    const anchor = await page.evaluate(() => documentViewportAnchor());
    assert.ok(anchor > large.indexOf('Block 100.'), 'the large tab has a viewport anchor well inside the document');
    await page.evaluate(() => requestOpen('/small.md'));
    await page.locator('#tab-doc-large').click();
    await page.waitForFunction(() => current.name === 'large.md' && !busy);
    await page.waitForFunction(() => !outlineFollowSuspended);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const restored = await page.evaluate(() => documentViewportAnchor());
    assert.ok(restored !== null && Math.abs(restored - anchor) < line.length,
      `large wrapped tab restores the same passage (${anchor} → ${restored})`);
    await page.evaluate(() => {
      openFind();
      const input = $('find-input');
      input.value = 'A short paragraph';
      input.dispatchEvent(new Event('input'));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true }));
    });
    await page.waitForFunction(() => $('find-result').textContent === '750 / 750');
    assert.equal(await page.evaluate(() => matches[findIndex].from), large.lastIndexOf('A short paragraph'));
  }
  await page.evaluate(async () => {
    const base = window.__TAURI__.core.invoke;
    window.__TAURI__.core.invoke = async (command, args = {}) => {
      if (command === 'activate_document' && args.documentId === window.delayedTab) {
        window.delayedTab = null;
        await new Promise(resolve => { window.finishTabActivation = resolve; });
      }
      return base(command, args);
    };
    for (const name of ['first', 'second', 'third', 'fourth', 'fifth']) await requestOpen('/focus-' + name + '.md');
    const focusTabs = [...documents.values()].filter(doc => doc.path?.startsWith('/focus-'));
    await activateDocument(focusTabs[0]);
    window.delayedTab = focusTabs[1].documentId;
    document.getElementById('tab-' + focusTabs[0].documentId).focus();
  });
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => typeof window.finishTabActivation === 'function');
  await page.keyboard.press('ArrowRight');
  await page.evaluate(() => window.finishTabActivation());
  await page.waitForFunction(() => !busy);
  assert.deepEqual(await page.evaluate(() => [current.path, document.activeElement?.getAttribute('aria-selected')]),
    ['/focus-third.md', 'true'], 'two arrows move through two tabs even while the first activation is pending');
  await page.keyboard.press('Tab');
  assert.match(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), /Close focus-third/);
  await page.keyboard.press('Tab');
  assert.ok(await page.evaluate(() => !document.activeElement.classList.contains('tab-close')),
    'tabbing across the strip skips the inactive close buttons');
  await page.getByRole('button', { name: 'Close focus-third.md', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !busy);
  assert.deepEqual(await page.evaluate(() => [current.path, document.activeElement?.getAttribute('aria-selected')]),
    ['/focus-fourth.md', 'true'], 'close focuses and shows the neighboring tab');
  await page.setViewportSize({ width: 2100, height: 720 });
  await page.evaluate(async () => {
    for (const suffix of ['Questions', 'Answers']) await requestOpen('/CIC-305-Unit-IV-12-' + suffix + '.md');
  });
  await page.setViewportSize({ width: 760, height: 720 });
  await page.waitForFunction(() => {
    const list = $('tab-list'), bounds = list.getBoundingClientRect();
    const active = list.querySelector('[aria-selected=true]').getBoundingClientRect();
    return list.scrollWidth > list.clientWidth && active.left >= bounds.left && active.right <= bounds.right + 1;
  });
  const endings = await page.locator('#tab-list .tree-tail').evaluateAll(labels =>
    labels.filter(el => el.scrollWidth <= el.clientWidth + 1).map(el => el.textContent));
  assert.deepEqual(endings.slice(-2), ['Questions.md', 'Answers.md'], 'related tabs preserve distinguishing endings');
  console.log('PASS: tab switching preserves scroll, focus and keyboard navigation');
 } finally { await s.close(); }
})().catch(e=>{console.error(e);process.exitCode=1});
