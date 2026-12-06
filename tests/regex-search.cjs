const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');
(async () => {
  const s = await openEditor('a'.repeat(26) + '!\n');
  const { page } = s;
  try {
    const csp = require('../tauri.conf.json').app.security.csp;
    await page.evaluate(csp => { const meta = document.createElement('meta'); meta.httpEquiv = 'Content-Security-Policy'; meta.content = csp; document.head.append(meta); }, csp);
    await page.keyboard.press('Control+h');
    const duration = await page.evaluate(() => {
      $('find-regex').setAttribute('aria-pressed', 'true');
      $('find-input').value = '(a+)+$';
      const start = performance.now(); updateFind(); return performance.now() - start;
    });
    assert.ok(duration < 200, `regex search must leave the UI responsive, took ${duration}ms`);
    await page.waitForFunction(() => $('find-result').textContent.includes('too long'));
    await page.locator('#find-input').fill('a{2}');
    await page.waitForFunction(() => $('find-result').textContent === '1 / 13');
    await page.locator('#find-next').click();
    assert.equal(await page.locator('#find-result').textContent(), '2 / 13');
    await page.locator('#replace-input').fill('x');
    await page.evaluate(() => replaceMatches(true));
    await page.waitForFunction(() => current.content === 'x'.repeat(13) + '!\n');
    await page.evaluate(() => editor.replaceContent('a'.repeat(26) + '!\n'));
    await page.locator('#find-input').fill('(a+)+$');
    await page.evaluate(() => replaceMatches(true));
    await page.waitForFunction(() => $('find-result').textContent.includes('too long'));
    assert.equal(await page.evaluate(() => current.content), 'a'.repeat(26) + '!\n', 'timed-out replace preserves source');
    // A late worker must not overwrite results for a newer query.
    await page.locator('#find-input').fill('(a+)+$');
    await page.locator('#find-input').fill('!');
    await page.waitForFunction(() => $('find-result').textContent === '1 / 1');
    await page.waitForTimeout(700);
    assert.equal(await page.locator('#find-result').textContent(), '1 / 1');
    await page.evaluate(() => editor.replaceContent('😀a😀'));
    await page.locator('#find-input').fill('(?=😀)');
    await page.waitForFunction(() => $('find-result').textContent === '1 / 2');
    await page.evaluate(async () => {
      editor.replaceContent('aaa bbb\n'); $('find-input').value = 'a'; await updateFind();
      editor.replaceContent('aaa bbb!\n'); $('replace-input').value = 'X';
      const pending = replaceMatches(false);
      $('find-regex').setAttribute('aria-pressed', 'false'); $('find-input').value = 'bbb'; updateFind();
      await pending;
    });
    assert.equal(await page.evaluate(() => current.content), 'aaa bbb!\n', 'a canceled replace must not act on a newer query');
    await page.evaluate(async () => {
      // Delay delivery, keeping worker execution real, to expose the pending
      // 140ms refresh race deterministically on fast machines.
      const NativeWorker = window.Worker;
      window.Worker = class {
        constructor(url) {
          this.worker = new NativeWorker(url);
          this.worker.onmessage = event => { this.timer = setTimeout(() => this.onmessage?.(event), 200); };
          this.worker.onerror = event => this.onerror?.(event);
        }
        postMessage(data) { this.worker.postMessage(data); }
        terminate() { clearTimeout(this.timer); this.worker.terminate(); }
      };
      try {
        $('find-regex').setAttribute('aria-pressed', 'true'); $('find-input').value = 'X'; $('replace-input').value = 'Y';
        editor.replaceContent('X aaa!\n');
        await replaceMatches(true);
      } finally { window.Worker = NativeWorker; }
    });
    assert.equal(await page.evaluate(() => current.content), 'Y aaa!\n', 'a scheduled edit refresh must not cancel explicit replacement');
    const largeFind = await page.evaluate(async () => {
      editor.replaceContent('Title\n\n' + 'Filler paragraph.\n\n'.repeat(8000) + 'One a.b, some axb, another a.b.\n');
      $('find-regex').setAttribute('aria-pressed', 'false');
      $('find-input').value = 'a.b';
      const first = updateFind();
      const asynchronous = first instanceof Promise;
      await first;
      const worker = regexSearch.worker;
      const literalCount = $('find-result').textContent;
      $('find-input').value = 'axb';
      await updateFind();
      return { asynchronous, literalCount, nextCount: $('find-result').textContent, reused: Boolean(worker && worker === regexSearch.worker) };
    });
    assert.equal(largeFind.asynchronous, true, 'large literal find runs off the main thread');
    assert.equal(largeFind.literalCount, '1 / 2', 'literal punctuation remains escaped in the worker');
    assert.equal(largeFind.nextCount, '1 / 1');
    assert.ok(largeFind.reused, 'completed searches share a worker');
    const debounced = await page.evaluate(() => {
      editor.replaceContent('ALPHA then BETA\n' + 'z '.repeat(34000));
      editor.selectRange(0);
      setDocumentMode('source');
      $('find-input').value = 'ALPHA';
      updateFind();
      $('replace-input').value = 'changed';
      $('find-input').value = 'BETA';
      $('find-input').dispatchEvent(new Event('input', { bubbles: true }));
      $('replace-one').click();
      replaceMatches(false);
      return { text: current.content.slice(0, 16), disabled: $('replace-one').disabled, count: findMachine.context.matches };
    });
    assert.deepEqual(debounced, { text: 'ALPHA then BETA\n', disabled: true, count: 0 },
      'the previous offsets and controls are invalid while the new query is debounced');
    await page.locator('#find-input').press('Enter');
    await page.waitForFunction(() => $('find-result').textContent === '1 / 1');
    await page.locator('#replace-one').click();
    assert.match(await page.evaluate(() => current.content.slice(0, 19)), /^ALPHA then changed\n/);
    const changedCase = await page.evaluate(() => {
      $('find-input').value = 'alpha';
      updateFind();
      $('find-case').setAttribute('aria-pressed', 'true');
      replaceMatches(false);
      return current.content.slice(0, 5);
    });
    assert.equal(changedCase, 'ALPHA', 'Replace never uses offsets from a previous search option');
    assert.deepEqual(s.errors, []);
    console.log('PASS: bounded regex search/replace, cancellation, normal matching and Unicode empty matches');
  } finally { await s.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
