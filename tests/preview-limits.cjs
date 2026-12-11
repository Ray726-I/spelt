const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// An over-limit document opens as complete, editable Markdown. Find, save,
// source inspection and recovery of the formatted editor remain available.
const limited = '# Large document\n\nLIMIT\n\nCafé 日本語 😀 é\n\n' + 'Full source, never truncated. '.repeat(80) + '\n';
const small = '# Small again\n\nBack under the limit.\n';
const huge = '# Huge\n\n' + '日'.repeat(750_000) + '\n\nFALLBACK NEEDLE\n' + 'line\n'.repeat(300);
(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const errors = [];
    async function createPage() {
      const page = await browser.newPage();
      page.on('pageerror', error => errors.push(String(error)));
      await page.addInitScript(({ small, huge }) => {
        const startup = new URLSearchParams(location.search).get('startup-check');
        // Keep idle warming from masking a serialized foreground load.
        if (startup) window.requestIdleCallback = () => 0;
        window.docContent = startup === 'oversized' ? huge : startup ? small : '';
        window.savedContent = null; window.checkFailure = false;
        window.__TAURI__ = { core: { invoke: async (command, args = {}) => {
          if (command === 'bootstrap') return { paths: startup ? ['/tmp/doc.md'] : [], platform: 'linux', theme: null };
          if (command === 'open_document') return { path: '/tmp/doc.md', name: 'doc.md', content: window.docContent, lineEnding: 'LF' };
          if (command === 'preview_check') {
            if (startup && !window.finishStartupCheck) {
              const limited = await new Promise(resolve => { window.finishStartupCheck = resolve; });
              return { limited, blocks: limited ? 0 : 2 };
            }
            if (window.checkFailure) throw new Error('Temporary render failure');
            return { limited: args.content.includes('LIMIT') ? 'nodes' : null, blocks: 2 };
          }
          if (command === 'render_markdown') return { html: '<p>Safe render</p>' };
          if (command === 'highlight_code') return { html: '' };
          if (command === 'save_document') { window.savedContent = args.content; return { path: '/tmp/doc.md', name: 'doc.md' }; }
          return null;
        } }, event: { listen: async () => () => {} }, webview: { getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) } };
      }, { small, huge });
      return page;
    }
    const page = await createPage();
    await page.goto(pathToFileURL(path.resolve('ui/index.html')).href);
    await page.waitForFunction(() => typeof busy !== 'undefined' && !busy);
    await page.evaluate(text => { window.docContent = text; return requestOpen('/tmp/doc.md'); }, limited);
    const shown = page.locator('#document-source');
    await shown.waitFor({ state: 'visible' });
    assert.match(await page.locator('#editor-notice-message').textContent(), /too large or complex/);
    assert.equal(await page.locator('#document-mode-label').textContent(), 'Source', 'an over-limit document starts in Source');
    assert.equal(await page.locator('#document-mode-button').isDisabled(), false, 'the mode selector exposes the available Source mode');
    assert.equal(await page.evaluate(() => current.content), limited, 'the canonical buffer is complete');
    assert.equal(await shown.inputValue(), limited, 'the complete Markdown is shown, not truncated');
    assert.equal(await page.locator('#retry-preview').isDisabled(), true, 'unchanged structural limits are permanent');
    const guard = await shown.evaluate(input => {
      const initial = current.content;
      const oversized = '日'.repeat(Math.ceil(20 * 1024 * 1024 / 3));
      input.setSelectionRange(1, 3, 'backward');
      const typing = new InputEvent('beforeinput', { cancelable: true, inputType: 'insertText', data: oversized });
      input.dispatchEvent(typing);
      const clipboard = new DataTransfer();
      clipboard.setData('text/plain', oversized);
      const paste = new ClipboardEvent('paste', { cancelable: true, clipboardData: clipboard });
      input.dispatchEvent(paste);
      const before = new InputEvent('beforeinput', { inputType: 'insertCompositionText', data: oversized });
      input.dispatchEvent(before);
      input.value = oversized;
      input.dispatchEvent(new InputEvent('input', { inputType: 'insertCompositionText' }));
      return { typing: typing.defaultPrevented, paste: paste.defaultPrevented,
        preserved: current.content === initial && input.value === initial,
        selection: [input.selectionStart, input.selectionEnd, input.selectionDirection] };
    });
    assert.deepEqual(guard, { typing: true, paste: true, preserved: true, selection: [1, 3, 'backward'] });
    await page.keyboard.press('Control+f');
    await page.locator('#find-input').fill('LIMIT');
    assert.equal(await page.locator('#find-result').textContent(), '1 / 1');
    assert.deepEqual(await shown.evaluate(input => [input.selectionStart, input.selectionEnd]), [limited.indexOf('LIMIT'), limited.indexOf('LIMIT') + 5]);
    await page.evaluate(() => openReplace());
    await page.locator('#replace-input').fill('Updated');
    await page.locator('#replace-all').click();
    assert.equal(await page.evaluate(() => current.content), limited.replace('LIMIT', 'Updated'));
    await page.evaluate(() => undoRedo());
    assert.equal(await page.evaluate(() => current.content), limited, 'native fallback Replace all is a single undo step');
    await page.locator('#find-close').click();
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await shown.focus();
    await page.keyboard.press(modifier + '+End');
    await page.keyboard.insertText('UNDO');
    assert.equal(await page.evaluate(() => current.content.includes('UNDO')), true, 'the native input edits the canonical buffer');
    await page.keyboard.press(modifier + '+z');
    assert.equal(await page.evaluate(() => current.content), limited, 'the native textarea undo restores the canonical buffer');
    const edited = limited + 'Edited from Source.\n';
    await shown.fill(edited);
    assert.equal(await page.evaluate(() => current.content), edited);
    await page.keyboard.press('Control+s');
    await page.waitForFunction(() => savedContent !== null);
    assert.equal(await page.evaluate(() => savedContent), edited, 'save writes the exact bytes');
    // The snapshot remains copyable without a mounted editor.
    await page.locator('#view-menu-button').click();
    await page.locator('#source-snapshot').click();
    assert.equal(await page.locator('#source-snapshot-text').inputValue(), edited, 'the snapshot shows the exact buffer');
    await page.locator('#source-snapshot-close').click();
    // A document the native probe accepts can still be too large for the JS
    // editor; the single-editor build must keep refusing to parse it.
    await page.evaluate(text => { window.docContent = text; return requestOpen('/tmp/huge.md'); }, huge);
    const virtual = page.locator('#virtual-source .cm-content');
    await virtual.waitFor({ state: 'visible' });
    assert.equal(await page.locator('#editor-notice').isVisible(), true);
    assert.equal(await page.evaluate(() => virtualSource.content.length), huge.length);
    await page.keyboard.press('Control+f');
    await page.locator('#find-input').fill('FALLBACK NEEDLE');
    await page.waitForFunction(() => $('find-result').textContent === '1 / 1');
    await page.locator('#virtual-source .source-active-match').waitFor();
    assert.equal(await page.evaluate(() => {
      const { anchor, head } = virtualSource.selection;
      return current.content.slice(anchor, head);
    }), 'FALLBACK NEEDLE');
    const longMatch = await page.evaluate(() => {
      const from = current.content.indexOf('FALLBACK NEEDLE'), to = current.content.length;
      revealSourceRange($('document-source'), { from, to });
      return virtualSource.selection.head === to && wrappedSourceProbe === null;
    });
    assert.ok(longMatch, 'virtual selection reaches the last line without a textarea layout probe');
    await page.locator('#find-close').click();

    // Dropping back under the limit restores the editor.
    await page.evaluate(text => replaceSourceText(0, current.content.length, text), small);
    await page.locator('#retry-preview').click();
    await page.locator('#preview .ProseMirror h1').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#editor-notice').isVisible(), false, 'the notice clears for a normal document');
    assert.equal(await page.locator('[data-dock-tab="outline"]').isDisabled(), false, 'the outline rail returns after the editor restores');
    assert.equal(await page.evaluate(() => current.content), small);
    await page.evaluate(text => { window.docContent = text; window.checkFailure = true; return openPath('/tmp/failed.md', true); }, small);
    await shown.waitFor({ state: 'visible' });
    assert.match(await page.locator('#editor-notice-message').textContent(), /could not load/);
    await page.evaluate(() => { window.checkFailure = false; });
    await page.locator('#retry-preview').click();
    await page.locator('#preview .ProseMirror h1').waitFor({ state: 'visible' });

    const start = (page, scenario) => {
      const url = pathToFileURL(path.resolve('ui/index.html'));
      url.searchParams.set('startup-check', scenario);
      return page.goto(url.href, { waitUntil: 'domcontentloaded' });
    };
    await start(page, 'allowed');
    await page.waitForFunction(() => typeof window.finishStartupCheck === 'function');
    await page.waitForFunction(() => window.FolioEditor &&
      document.querySelector('link[href="vendor/editor/editor.css"]')?.sheet, null, { timeout: 3000 })
      .catch(() => assert.fail('editor JS and CSS should load while the startup budget check is pending'));
    assert.equal(await page.locator('#preview .ProseMirror').count(), 0, 'startup must not mount until the budget check succeeds');
    await page.evaluate(() => window.finishStartupCheck(null));
    await page.locator('#preview .ProseMirror h1').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#preview .ProseMirror h1').textContent(), 'Small again');

    await start(page, 'oversized');
    await virtual.waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => typeof window.finishStartupCheck), 'undefined', 'oversized startup skips the native check');
    assert.equal(await page.locator('head [src="vendor/editor/editor.js"], head [href="vendor/editor/editor.css"]').count(), 0,
      'oversized startup skips rich assets on the foreground path');

    const deniedPage = await createPage();
    const deniedSource = deniedPage.locator('#document-source');
    let releaseStyles;
    const stylesPending = new Promise(resolve => { releaseStyles = resolve; });
    await deniedPage.route('**/vendor/editor/editor.css', async route => {
      await stylesPending;
      await route.continue();
    });
    const styles = deniedPage.locator('link[href="vendor/editor/editor.css"]');
    try {
      await start(deniedPage, 'denied');
      await deniedPage.waitForFunction(() => typeof window.finishStartupCheck === 'function');
      await styles.waitFor({ state: 'attached' });
      await deniedPage.evaluate(() => window.finishStartupCheck('nodes'));
      await deniedSource.waitFor({ state: 'visible', timeout: 3000 });
      assert.equal(await deniedPage.locator('#preview .ProseMirror').count(), 0, 'native limits still deny rich mounting');
      assert.equal(await deniedSource.inputValue(), small, 'native limits preserve the full source');
      assert.equal(await styles.evaluate(link => link.sheet), null, 'Source does not wait for rich assets');
    } finally { releaseStyles(); }
    await deniedPage.unrouteAll({ behavior: 'wait' });

    const failedPage = await createPage();
    await failedPage.route('**/vendor/editor/editor.js', route => route.abort(), { times: 1 });
    const failedAsset = failedPage.waitForEvent('requestfailed', request => request.url().endsWith('/vendor/editor/editor.js'));
    await Promise.all([start(failedPage, 'asset-failure'), failedAsset]);
    await failedPage.waitForFunction(() => typeof window.finishStartupCheck === 'function');
    await failedPage.evaluate(() => window.finishStartupCheck(null));
    await failedPage.locator('#document-source').waitFor({ state: 'visible' });
    assert.match(await failedPage.locator('#editor-notice-message').textContent(), /could not load/);
    await failedPage.locator('#retry-preview').click();
    await failedPage.locator('#preview .ProseMirror h1').waitFor({ state: 'visible' });
    assert.deepEqual(errors, []);
    console.log('PASS: startup overlaps rich assets with the preview check; large documents support Source, Find, exact saves and retry.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exit(1); });
