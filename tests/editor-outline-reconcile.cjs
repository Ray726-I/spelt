const assert = require('node:assert/strict');
const { buildEditorBundle, openIsolatedEditor } = require('./editor-temp-bundle.cjs');

(async () => {
  const bundle = buildEditorBundle();
  const source = '# Parent\n\n## Child\n\nProse here.\n\n# Repeat\n\n# Repeat\n';
  const session = await openIsolatedEditor(source, bundle.outfile);
  const { page } = session;
  try {
    await page.evaluate(() => { if (document.getElementById('outline').hidden) setOutline(true); });
    await page.waitForFunction(() => outlineEntries.length === 4);
    await page.evaluate(async () => {
      window.replacedEditor = new WeakRef($('preview').querySelector('.ProseMirror'));
      await requestOpenLocation('/tmp/outline-replacement.md');
    });
    await page.waitForFunction(() => outlineEntries.length === 4);
    const cdp = await page.context().newCDPSession(page);
    // The outgoing view can still have a scheduled DOMObserver flush or
    // animation-frame callback. Give those callbacks time to finish before
    // treating a live WeakRef as retention by the new outline.
    let retained = true;
    for (let frame = 0; retained && frame < 16; frame++) {
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await cdp.send('HeapProfiler.collectGarbage');
      retained = await page.evaluate(() => Boolean(window.replacedEditor.deref()));
    }
    await cdp.detach();
    assert.equal(retained, false, 'the new outline must not retain the replaced editor');
    await page.evaluate(() => {
      window.FolioEditor.headings = () => { throw new Error('ordinary outline refresh must reuse parsed metadata'); };
      window.originalOutlineButtons = outlineEntries.map(entry => entry.button);
      window.originalOutlineKeys = outlineEntries.map(entry => entry.key);
      toggleOutlineEntry(outlineEntries[0], false);
      editor.selectRange(current.content.indexOf('Prose') + 2);
    });
    await page.keyboard.type('added');
    await page.evaluate(() => { outlineEntries[0].button.focus(); refreshEditorOutline(); });
    assert.equal(await page.evaluate(() => outlineEntries.every((entry, index) => entry.button === originalOutlineButtons[index])), true,
      'prose edits retain outline rows instead of rebuilding');
    assert.equal(await page.evaluate(() => document.activeElement === originalOutlineButtons[0]), true, 'refresh preserves focused row');
    assert.equal(await page.evaluate(() => outlineEntries[1].row.hidden), true, 'collapse survives offset changes');
    assert.equal(await page.evaluate(() => outlineEntries[2].offset), (await page.evaluate(() => current.content)).indexOf('# Repeat'), 'offset shifts reach existing entries');
    await page.evaluate(() => { editor.selectRange(current.content.indexOf('Parent') + 6); });
    await page.keyboard.insertText('Renamed');
    await page.evaluate(() => refreshEditorOutline());
    assert.equal(await page.evaluate(() => outlineEntries[0].button === originalOutlineButtons[0]), true, 'renamed headings retain their row');
    assert.equal(await page.evaluate(() => outlineEntries[0].text), 'ParentRenamed');
    assert.equal(await page.evaluate(() => outlineEntries[1].row.hidden), true, 'rename retains collapsed descendants');
    await page.evaluate(() => { editor.selectRange(current.content.length); });
    await page.keyboard.insertText('\n\n# Inserted\n');
    await page.evaluate(() => refreshEditorOutline());
    assert.equal(await page.evaluate(() => outlineEntries.slice(0, 4).every((entry, index) => entry.button === originalOutlineButtons[index])), true,
      'inserting a heading preserves preceding duplicate identities');
    assert.equal(await page.evaluate(() => {
      const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'tabIndex');
      let writes = 0;
      for (const entry of outlineEntries) Object.defineProperty(entry.button, 'tabIndex', {
        configurable: true, get() { return descriptor.get.call(this); },
        set(value) { writes++; descriptor.set.call(this, value); }
      });
      setActiveOutline(0); writes = 0; setActiveOutline(3);
      return writes;
    }), 2, 'active section changes update only the old and new tab stop');
    await page.evaluate(() => {
      outlineEntries[2].button.focus();
      editor.replaceContent(current.content.replace('# Repeat\n\n', ''));
      refreshEditorOutline();
    });
    assert.equal(await page.evaluate(() => document.activeElement === outlineEntries[2].button), true,
      'deleting the focused heading moves focus to the nearest surviving row');
    const sourceResult = await page.evaluate(async () => {
      setDocumentMode('source');
      const source = 'Intro.\n\n# Parent\n\nChild\n-----\n';
      const shift = 'One more paragraph.\n\n';
      const preview = $('preview');
      const query = preview.querySelectorAll.bind(preview);
      let headingQueries = 0;
      preview.querySelectorAll = selector => {
        if (selector === 'h1,h2,h3,h4,h5,h6') headingQueries++;
        return query(selector);
      };
      editor.replaceSource(source, { anchor: 0, head: 0 });
      await refreshEditorOutline();
      const parent = outlineEntries[0], child = outlineEntries[1];
      toggleOutlineEntry(parent, false);
      parent.button.focus();
      editor.replaceSource(shift + source, { anchor: 0, head: 0 });
      await refreshEditorOutline();
      const scanned = await limitedOutlineWorker.run('First\nline\n===\n\n~~~\nHidden\n---\n~~~\n');
      const words = await wordCountWorker.run('one\u00a0two\u3000three\n');
      return { headingQueries, retained: parent === outlineEntries[0] && child === outlineEntries[1],
        focused: document.activeElement === parent.button, collapsed: child.row.hidden,
        offset: parent.offset, expectedOffset: (shift + source).indexOf('# Parent'), scanned, words,
        workerLoaded: typeof runOutlineWorker === 'function' };
    });
    assert.deepEqual(sourceResult, {
      headingQueries: 0, retained: true, focused: true, collapsed: true,
      offset: sourceResult.expectedOffset, expectedOffset: sourceResult.expectedOffset,
      scanned: [{ text: 'First line', offset: 0, lineNumber: 0, level: 1 }], words: 3, workerLoaded: true
    });
    assert.deepEqual(session.errors, []);
    console.log('PASS: outline row reconciliation preserves focus, collapse and source offsets across edits');
  } finally { await session.close(); bundle.cleanup(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
