const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');
const { openMarkdown } = require('./editor-test-actions.cjs');

const example = '<figure>\n  <svg aria-label="' + 'unbroken'.repeat(42) + '"></svg>\n</figure>';
const source = [
  '# Tools', '', example.replaceAll('<', '&lt;').replaceAll('>', '&gt;'), '',
  '```html', example, '```', '',
  '```mermaid', '%% diagram', 'flowchart TB', 'A-->B', '```', '',
  '```mermaid', 'sequenceDiagram', 'Alice->>Bob: Hi', '```', ''
].join('\n');

(async () => {
  const session = await openEditor(source, { width: 1600, height: 900 });
  const { page } = session;
  try {
    const preview = page.locator('#preview');
    const code = preview.locator('.code-container[data-language="html"]');
    const literal = preview.locator('.escaped-html-example');
    await literal.waitFor();
    const exampleHost = literal.locator('..');
    const wrapped = pre => pre.evaluate(el => el.scrollWidth <= el.clientWidth + 1);
    assert.ok(await wrapped(literal), 'escaped HTML wraps without a horizontal scrollbar');
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async text => { window.copiedCode = text; } }, configurable: true
    }));
    for (const host of [exampleHost, code]) {
      const pre = host.locator('.escaped-html-example,.code-surface');
      const wrap = host.getByRole('button', { name: 'Wrap lines', exact: true });
      await wrap.waitFor({timeout:2500});
      assert.equal(await wrap.getAttribute('aria-pressed'), 'true');
      await wrap.click();
      assert.equal(await wrapped(pre), false);
      assert.equal(await page.evaluate(() => document.documentElement.hasAttribute('data-code-nowrap')), false);
      const right = (await wrap.boundingBox()).x;
      await pre.evaluate(el => { el.scrollLeft = 125; });
      assert.equal((await wrap.boundingBox()).x, right, 'horizontal scrolling keeps the controls in place');
      await wrap.click();
      assert.ok(await wrapped(pre));
      assert.equal(await pre.locator('code').textContent(), example);
      await host.getByRole('button', {name:'Copy code'}).click({timeout:1600});
      assert.equal(await page.evaluate(() => window.copiedCode), example);
      await page.evaluate(() => { window.copiedCode = null; });
      await pre.click({ button: 'right' });
      await page.locator('.folio-document-menu').getByRole('menuitem', { name: 'Copy code' }).click({ timeout: 2500 });
      assert.equal(await page.evaluate(() => window.copiedCode), example, 'wrapping adds no line breaks to the clipboard');
      const width = host.locator('.block-width');
      const before = await host.evaluate(el => el.clientWidth);
      await width.click();
      assert.ok(await host.evaluate(el => el.clientWidth) > before);
      await width.click();
      await host.getByRole('button', {name:'Expand code'}).click();
      const dialog = page.getByRole('dialog',{name:'Expanded code'});
      await dialog.waitFor({timeout:2000});
      assert.equal(await dialog.locator('code').textContent(), example);
      assert.equal(await dialog.locator('svg').count(), 0, 'markup stays literal');
      const viewerWrap = dialog.getByRole('button', {name:'Wrap lines'});
      const region = dialog.locator('.diagram-viewer-viewport');
      await region.focus();
      await page.keyboard.press('Tab');
      assert.ok(await viewerWrap.evaluate(el => el === document.activeElement), 'Tab skips hidden Fit control');
      assert.ok(await wrapped(region));
      await viewerWrap.click();
      assert.equal(await wrapped(region), false);
      await viewerWrap.click();
      await dialog.getByRole('button', {name:'Zoom in'}).click();
      assert.ok(await wrapped(region));
      assert.equal(await dialog.locator('code').textContent(), example);
      await page.keyboard.press('Escape');
      await dialog.waitFor({state:'hidden'});
    }
    await page.evaluate(() => setCodeWrapEnabled(false));
    assert.equal(await wrapped(literal), false);
    await exampleHost.locator('.block-wrap').click();
    assert.equal(await wrapped(literal), true);
    assert.equal(await wrapped(code.locator('.code-surface')), false);
    await page.evaluate(() => setCodeWrapEnabled(true));
    async function checkDiagrams(surface) {
      const hosts = surface.locator('.mermaid-host');
      const dialog = page.getByRole('dialog', { name: 'Expanded diagram' });
      for (const index of [0, 1]) {
        const host = hosts.nth(index);
        await host.locator('svg[data-zoomable]').waitFor({ timeout: 5000 });
        const expand = host.locator('button.diagram-expand');
        assert.equal(await expand.count(), 1, 'each Mermaid diagram has an Expand button');
        await expand.click({ timeout: 3000 });
        await dialog.waitFor({ timeout: 2500 });
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
      }
    }
    await checkDiagrams(preview);
    await openMarkdown(literal);
    await page.locator('.folio-source-edit').waitFor();
    await page.keyboard.press('Escape');
    await page.evaluate(() => showReadingCompanion(current));
    const companion = page.locator('#companion-preview');
    await companion.locator('.escaped-html-example').waitFor();
    assert.equal(await companion.locator('.block-wrap').count(), 2);
    await checkDiagrams(companion);
    assert.equal(await page.evaluate(() => current.content), source);
    assert.deepEqual(session.errors, []);
    console.log('PASS: local code controls, literal escaped HTML, Mermaid expansion and companion parity.');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
