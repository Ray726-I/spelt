const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

(async () => {
  const session = await openEditor('# Note\n\nText\n', { width: 1100, height: 800 });
  try {
    const { page, errors } = session;
    await page.evaluate(() => setDocumentMode('reading'));
    await page.waitForFunction(() => typeof window.dragDropHandler === 'function');
    await page.evaluate(paths => window.dragDropHandler({ payload: { type: 'drop', paths, position: { x: 500, y: 400 } } }), ['/tmp/screenshot.png']);
    await page.waitForFunction(() => current.content.includes('![](image.png)'), undefined, { timeout: 5000 });
    const result = await page.evaluate(() => ({ content: current.content, mode: documentMode, calls: window.imageCommandCalls }));
    assert.equal(result.content, '# Note\n\nText\n![](image.png)');
    assert.equal(result.mode, 'edit', 'dropping an image into Reading mode opens editing for the insertion');
    assert.equal(result.calls.length, 1, 'one dropped image is saved once');
    assert.equal(result.calls[0].command, 'import_document_image');
    assert.equal(result.calls[0].args.path, '/tmp/screenshot.png');

    await page.evaluate(() => {
      const original = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = (command, args) => command === 'import_document_image'
        ? new Promise(resolve => { window.finishImage = () => resolve({ name: 'delayed.png' }); })
        : original(command, args);
      window.dragDropHandler({ payload: { type: 'drop', paths: ['/tmp/delayed.png'] } });
    });
    await page.waitForFunction(() => typeof window.finishImage === 'function');
    await page.evaluate(() => {
      editor.replaceContent('# A newer buffer\n\nNew paragraph\n');
      editor.selectRange(current.content.indexOf("New paragraph"));
      window.finishImage();
    });
    await page.getByRole('heading', { name: 'Image saved' }).waitFor();
    assert.equal(await page.evaluate(() => current.content), '# A newer buffer\n\nNew paragraph\n',
      'a completed background image save cannot insert at a stale offset');
    await page.getByRole('button', { name: 'Insert at current cursor' }).click();
    await page.waitForFunction(() => current.content.includes('![](delayed.png)New paragraph'));
    assert.deepEqual(errors, []);
    console.log('PASS: dropped images are copied beside the document and inserted as Markdown.');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
