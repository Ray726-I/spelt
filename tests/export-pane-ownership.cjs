const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

const mainText = '# Main A\n\nAlpha\n';
const companionText = '# Companion B\n\nBeta\n\n```mermaid\ngraph TD\nCompanion-->Diagram\n```\n';

async function runCommand(page, name) {
  await page.evaluate(() => openCommands());
  await page.locator('#command-search').fill(`export as ${name}`);
  await page.keyboard.press('Enter');
}

(async () => {
  const session = await openEditor(mainText);
  const { page } = session;
  try {
    await page.evaluate(content => {
      current.documentId = 'main-a';
      registerDocument(current);
      const companion = { documentId: 'companion-b', path: '/tmp/companion-b.md', name: 'Companion B.md', content, saved: content, active: true };
      registerDocument(companion);
      showReadingCompanion(companion, false);
      $('companion-scroll').focus();
      const native = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = (command, args) => {
        if (command === 'prepare_html_export') {
          window.calls.push({ command, args });
          return new Promise(resolve => { window.finishHtmlPreparation = resolve; });
        }
        if (command === 'mermaid_render_request') {
          window.companionDiagram = args.request.id;
          return Promise.resolve(null);
        }
        return native(command, args);
      };
    }, companionText);
    await runCommand(page, 'html');
    await page.waitForFunction(() => window.finishHtmlPreparation);
    await page.evaluate(() => { $('reader-scroll').focus(); window.finishHtmlPreparation({ jobs: [], maxAssets: 0 }); });
    await page.waitForFunction(() => window.calls.some(call => call.command === 'export_html'));
    const calls = await page.evaluate(() => window.calls.filter(({ command }) => ['prepare_html_export', 'export_html'].includes(command)));
    assert.deepEqual(calls.map(({ args }) => [args.documentId, args.content]), [
      ['companion-b', companionText], ['companion-b', companionText]
    ]);

    await page.waitForFunction(() => $('companion-preview').querySelector('h1')?.textContent === 'Companion B');
    await page.evaluate(() => {
      window.printCount = 0;
      window.print = () => {
        window.dispatchEvent(new Event('beforeprint'));
        window.printCount++;
      };
      $('companion-scroll').focus();
    });
    const printedHeadings = async (count) => {
      await page.waitForFunction(expected => window.printCount === expected, count);
      await page.emulateMedia({ media: 'print' });
      const result = await page.evaluate(() => [...document.querySelectorAll('#preview h1, #companion-preview h1')]
        .filter(heading => heading.getClientRects().length).map(heading => heading.textContent));
      await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
      await page.emulateMedia({ media: 'screen' });
      return result;
    };
    await runCommand(page, 'pdf');
    await page.waitForFunction(() => window.companionDiagram && $('app-status').textContent.includes('Preparing PDF'));
    assert.equal(await page.evaluate(() => window.printCount), 0);
    await page.evaluate(() => {
      for (const callback of window.listeners['mermaid-render-result']) {
        callback({ payload: { id: window.companionDiagram, ok: true, sanitized: true, svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>Companion diagram</text></svg>' } });
      }
    });
    const companionPdf = await printedHeadings(1);
    assert.equal(await page.locator('#companion-preview .mermaid-host svg').count(), 1);
    await page.evaluate(() => {
      $('reader-scroll').focus();
      setDocumentMode('source');
      changeContent('# Main A from Source\n\nAlpha\n');
      documentReadOnly = true;
      syncDocumentMode();
    });
    await runCommand(page, 'pdf');
    assert.deepEqual([companionPdf, await printedHeadings(2)], [['Companion B'], ['Main A from Source']]);
    assert.deepEqual(await page.evaluate(() => [documentMode, documentReadOnly]), ['source', true]);
    assert.deepEqual(session.errors, []);
    console.log('PASS: HTML keeps its captured owner across native preparation; PDF prints only the focused pane');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
