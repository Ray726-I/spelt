const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

(async () => {
  const session = await openEditor('# PDF preparation');
  const { page } = session;
  try {
    await page.clock.install();
    await page.evaluate(() => {
      window.printed = [];
      window.print = () => {
        window.dispatchEvent(new Event('beforeprint'));
        const host = $('preview').querySelector('.mermaid-host');
        window.printed.push({
          hasSvg: Boolean(host.querySelector('svg')?.getClientRects().length),
          text: host.innerText
        });
        window.dispatchEvent(new Event('afterprint'));
      };
      const native = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = (command, args) => {
        if (command === 'mermaid_render_request') {
          window.withheldDiagram = args.request.id;
          return Promise.resolve(null);
        }
        return native(command, args);
      };
      changeContent('# PDF preparation\n\n```mermaid\ngraph TD\nSlow-->Ready\n```\n');
      runAppAction('pdf');
    });
    await page.waitForFunction(() => window.withheldDiagram);
    await page.clock.fastForward(8500);
    assert.deepEqual(await page.evaluate(() => window.printed), [], 'slow rendering must never print without consent');
    const dialog = page.locator('#confirm-dialog');
    await dialog.waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    assert.deepEqual(await page.evaluate(() => window.printed), []);

    await page.evaluate(() => runAppAction('pdf'));
    await page.clock.fastForward(8500);
    await dialog.waitFor({ state: 'visible' });
    const continueButton = dialog.getByRole('button', { name: /print with fallbacks/i, includeHidden: true });
    await page.emulateMedia({ media: 'print' });
    // Print CSS hides the dialog, as it would during the native preview.
    await continueButton.evaluate(button => button.click());
    const [fallback] = await page.evaluate(() => window.printed);
    assert.equal(fallback.hasSvg, false);
    assert.match(fallback.text, /Slow-->Ready/);
    assert.doesNotMatch(fallback.text, /Rendering diagram/);

    await page.emulateMedia({ media: 'screen' });
    await page.evaluate(() => runAppAction('pdf'));
    await page.clock.fastForward(8500);
    await dialog.waitFor({ state: 'visible' });
    await page.evaluate(() => { setTransitionLocked(true); setTransitionLocked(false); });
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.printed.length), 1, 'document transitions dismiss pending print decisions');

    await page.evaluate(() => runAppAction('pdf'));
    await page.evaluate(() => {
      for (const callback of window.listeners['mermaid-render-result']) {
        callback({ payload: { id: window.withheldDiagram, ok: true, sanitized: true, svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>Ready</text></svg>' } });
      }
    });
    await page.waitForFunction(() => window.printed.length === 2);
    assert.equal(await page.evaluate(() => window.printed[1].hasSvg), true);
    assert.deepEqual(session.errors, []);
    console.log('PASS: PDF waits for Mermaid and offers cancel or readable fallbacks when preparation takes too long');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
