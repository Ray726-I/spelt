const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { openEditor } = require('./editor-browser.cjs');
(async () => {
  const browser = await chromium.launch({headless:true});
  const page = await browser.newPage({viewport:{width:900,height:700}});
  try {
    const image = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"%3E%3Crect width="1600" height="900" fill="red"/%3E%3C/svg%3E';
    await page.setContent(`<article id="preview" class="markdown"><span class="image-widget" contenteditable="false"><img alt="Example image" src='${image}'></span><span class="image-widget"><img alt="Broken image" src="data:image/png;base64,broken"></span><div class="extension-preview"><img src='${image}' alt="Unlinked"><a href="#target"><img src='${image}' alt="Linked"></a></div></article>`);
    await page.addStyleTag({path:path.resolve('ui/styles.css')});
    await page.addStyleTag({path:path.resolve('ui/diagram-viewer.css')});
    await page.addScriptTag({path:path.resolve('ui/diagram-viewer.js')});
    const host = page.locator('.image-widget').first();
    const expand = host.getByRole('button',{name:'Expand image'});
    await expand.waitFor({timeout:3000});
    assert.equal(await host.locator('.diagram-expand').count(), 0);
    assert.equal(await page.locator('.extension-preview img[data-zoomable]').count(), 1);
    assert.equal(await page.locator('.extension-preview a [data-zoomable]').count(), 0);
    assert.equal(await expand.evaluate(el=>el.tagName), 'IMG');
    assert.equal(await expand.evaluate(el=>getComputedStyle(el).cursor),'zoom-in');
    assert.equal(await page.locator('.image-widget').nth(1).getByRole('button',{name:'Expand image'}).count(),0,'broken images have no expand action');
    await expand.focus(); await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog',{name:'Expanded image'}); await dialog.waitFor();
    assert.equal(await dialog.locator('img').getAttribute('alt'),'Example image');
    const picture=dialog.locator('img'); const fitWidth=await picture.evaluate(el=>el.getBoundingClientRect().width);
    await dialog.getByRole('button',{name:'Actual size'}).click();
    assert.ok(await picture.evaluate(el=>el.getBoundingClientRect().width)>fitWidth);
    await dialog.getByRole('button',{name:'Fit image'}).click();
    await page.keyboard.press('Escape'); await dialog.waitFor({state:'hidden'});
    assert.equal(await expand.evaluate(el=>el===document.activeElement),true,'focus returns to the image action');
    await expand.click(); await dialog.waitFor();
    await picture.click();
    assert.ok(await dialog.isVisible());
    await dialog.locator('.diagram-viewer-canvas').click({ position: { x: 5, y: 5 } });
    await dialog.waitFor({ state:'hidden', timeout:2000 });
    await expand.focus(); await page.keyboard.press('Space'); await dialog.waitFor();
    await host.locator('img').evaluate(el=>el.remove());
    await dialog.waitFor({state:'hidden'});
  } finally { await browser.close(); }
  const session = await openEditor('Text.\n');
  try {
    const { page } = session;
    await page.evaluate(() => {
      const invoke = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = (command, args) => command === 'resolve_document_image'
        ? Promise.resolve({src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aao8AAAAASUVORK5CYII='})
        : invoke(command, args);
      editor.replaceContent('![Landscape](local.png)\n');
    });
    const image = page.locator('#preview .image-widget img'); await image.waitFor();
    const expand = page.getByRole('button', {name:'Expand image'}); await expand.waitFor({timeout:3000});
    const before = await page.evaluate(() => current.content);
    await expand.click(); const dialog = page.locator('dialog.diagram-viewer'); await dialog.waitFor({state:'visible'});
    assert.equal(await dialog.locator('img').getAttribute('alt'),'Landscape');
    assert.equal(await page.evaluate(() => current.content), before, 'opening the viewer never changes Markdown');
    // Fire the viewer's own close control directly. A late image-node refresh
    // can close the viewer before Playwright resolves it by role, so address
    // the dialog and its control by CSS and tolerate an already-closed viewer.
    const close = dialog.locator('button[aria-label="Close image"]');
    await close.waitFor({state:'attached'});
    if (await dialog.evaluate(element => element.open)) await close.evaluate(button => button.click());
    await dialog.waitFor({state:'hidden'});
    assert.deepEqual(session.errors, []);
  } finally { await session.close(); }

  // Regression: scrolling down from a higher caret position, clicking the
  // image to zoom, and dismissing via Escape or backdrop must keep
  // #reader-scroll.scrollTop unchanged and restore focus to the image.
  const filler = Array.from({ length: 45 }, (_, i) => `Paragraph ${i + 1}: ` + 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(4)).join('\n\n');
  const scrollSession = await openEditor(`# Top\n\nCaret anchor paragraph.\n\n${filler}\n\n![Landscape](local.png)\n\n${filler.slice(0, 1200)}\n`);
  try {
    const { page } = scrollSession;
    await page.evaluate(() => {
      const invoke = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = (command, args) => command === 'resolve_document_image'
        ? Promise.resolve({src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aao8AAAAASUVORK5CYII='})
        : invoke(command, args);
    });
    const scrollHost = page.locator('#preview .image-widget');
    await scrollHost.waitFor({ timeout: 5000 });
    await scrollHost.evaluate(node => node.scrollIntoView({ block: 'center' }));
    const scrollExpand = page.getByRole('button', { name: 'Expand image' });
    await scrollExpand.waitFor({ timeout: 5000 });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => {
      const scroller = document.getElementById('reader-scroll');
      const key = `${scroller.offsetWidth}:${scroller.scrollHeight}`;
      const now = performance.now();
      if (window.__lastLayoutKey !== key) { window.__lastLayoutKey = key; window.__lastLayoutChange = now; return false; }
      return now - window.__lastLayoutChange >= 500;
    }, undefined, { timeout: 5000 });
    const dialog = page.locator('dialog.diagram-viewer');
    for (const dismiss of ['escape', 'backdrop']) {
      const caretScroll = await page.evaluate(() => {
        const p = [...document.querySelectorAll('#preview p')].find(el => el.textContent.includes('Caret anchor'));
        p.scrollIntoView({ block: 'center' });
        const range = document.createRange();
        range.setStart(p.firstChild, 0); range.collapse(true);
        const sel = window.getSelection();
        sel.removeAllRanges(); sel.addRange(range);
        document.querySelector('#preview .ProseMirror').focus({ preventScroll: true });
        return document.getElementById('reader-scroll').scrollTop;
      });
      const baseline = await scrollHost.evaluate(node => {
        node.scrollIntoView({ block: 'center' });
        return document.getElementById('reader-scroll').scrollTop;
      });
      assert.ok(baseline > caretScroll + 500, `expected scrolled distance (${baseline} vs ${caretScroll})`);
      await scrollExpand.click();
      await dialog.waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => document.getElementById('reader-scroll').scrollTop), baseline, `${dismiss}: scrollTop unchanged on open`);
      if (dismiss === 'escape') await page.keyboard.press('Escape');
      else await page.mouse.click(1, 1);
      await dialog.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => !document.querySelector('.diagram-viewer img'));
      assert.equal(await page.evaluate(() => document.getElementById('reader-scroll').scrollTop), baseline, `${dismiss}: scrollTop unchanged on close`);
      await page.waitForTimeout(150);
      assert.equal(await page.evaluate(() => document.getElementById('reader-scroll').scrollTop), baseline, `${dismiss}: scrollTop unchanged 150ms after close`);
      assert.equal(await scrollExpand.evaluate(node => node === document.activeElement), true, `${dismiss}: focus returns to invoking image`);
    }
    assert.deepEqual(scrollSession.errors, []);
    console.log('PASS: image expansion supports direct clicks, fit, zoom, focus, cleanup and editor integrity');
  } finally { await scrollSession.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
