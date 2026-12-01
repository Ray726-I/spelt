'use strict';
const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');
(async () => {
  const tail = 'A wrapped paragraph with ordinary prose. '.repeat(5) + 'Distinct paragraph near the end.';
  const source = '# Large document\n\nEditable opening paragraph.\n\n' + 'A paragraph with **bold** and a [link](https://example.com).\n\n'.repeat(1800) + tail + '\n';
  const session = await openEditor(source);
  try {
    const { page, errors } = session;
    await page.addInitScript(() => {
      let delivery = false;
      window.__selectionReadsDuringMutation = 0;
      const Observer = window.MutationObserver;
      window.MutationObserver = class extends Observer {
        constructor(callback) { super((records, observer) => { const previous = delivery; delivery = true; try { callback(records, observer); } finally { delivery = previous; } }); }
      };
      const selection = window.getSelection.bind(window);
      window.getSelection = () => {
        if (delivery && new Error().stack.includes('affordances.js')) window.__selectionReadsDuringMutation++;
        return selection();
      };
    });
    await page.reload();
    await page.waitForFunction(() => typeof editor !== 'undefined' && editor && !busy);
    await page.evaluate(() => { setDocumentMode('edit'); editor.selectRange(current.content.indexOf('opening') + 3, current.content.indexOf('opening') + 3); });
    await page.waitForTimeout(100);
    await page.evaluate(() => {
      __selectionReadsDuringMutation = 0;
      window.__selectionPaintScans = 0;
      window.__modalScans = 0;
      const queryDocument = document.querySelector;
      document.querySelector = function(selector) {
        if (selector === 'dialog[open]') __modalScans++;
        return queryDocument.call(this, selector);
      };
      const query = Element.prototype.querySelectorAll;
      Element.prototype.querySelectorAll = function(selector) {
        if (this.matches('.ProseMirror') && ['.mermaid-host, .math-block, .math-inline, .image-widget', '.code-selection-painted', '.code-container'].includes(selector)) __selectionPaintScans++;
        return query.call(this, selector);
      };
    });
    await page.keyboard.type('xyz');
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => __selectionReadsDuringMutation), 0, 'typing affordances do not force selection/layout reads during mutation delivery');
    assert.equal(await page.evaluate(() => __selectionPaintScans), 0, 'collapsed typing does not scan document widgets to clear an empty highlight');
    assert.equal(await page.evaluate(() => __modalScans), 0, 'ordinary typing does not scan the whole document for open dialogs');
    assert.ok(await page.evaluate(() => current.content.includes('opexyzning')), 'typing still publishes the exact source');
    const supportsSkipping = await page.evaluate(() => CSS.supports('content-visibility', 'auto') && CSS.supports('contain-intrinsic-block-size', 'auto 1lh'));
    if (supportsSkipping) {
      const lastParagraph = page.locator('.ProseMirror > p').last();
      assert.equal(await lastParagraph.evaluate(node => getComputedStyle(node).contentVisibility), 'auto', 'offscreen paragraphs can skip layout');
      await page.setViewportSize({ width: 700, height: 760 });
      await page.evaluate(tail => {
        const offset = current.content.lastIndexOf(tail);
        editor.selectRange(offset, offset + tail.length, false);
      }, tail);
      await page.waitForFunction(() => {
        const paragraphs = document.querySelectorAll('.ProseMirror > p');
        const target = paragraphs[paragraphs.length - 1].getBoundingClientRect();
        const viewport = $('reader-scroll').getBoundingClientRect();
        return target.bottom > viewport.top && target.top < viewport.bottom;
      });
      assert.equal(await page.evaluate(() => {
        const { anchor, head } = editor.getSelection();
        return current.content.slice(anchor, head);
      }), tail, 'revealing offscreen prose keeps the exact selection');
      await page.evaluate(() => editor.selectRange(current.content.lastIndexOf('.') - 3));
      await page.keyboard.type('x');
      assert.ok(await page.evaluate(() => current.content.endsWith('near the xend.\n')), 'typing edits the revealed paragraph after a resize');
      await page.setViewportSize({ width: 1180, height: 900 });
      await page.emulateMedia({ media: 'print' });
      assert.equal(await lastParagraph.evaluate(node => getComputedStyle(node).contentVisibility), 'visible', 'all paragraphs participate in print layout');
    }
    await page.emulateMedia({ media: 'screen' });
    await page.evaluate(() => {
      const content = 'Short paragraph.\n\n'.repeat(1498) + 'Split this paragraph.\n';
      editor.replaceContent(content);
      editor.selectRange(content.lastIndexOf('this'));
    });
    assert.equal(await page.locator('.ProseMirror.folio-many-blocks').count(), 0);
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('.ProseMirror.folio-many-blocks').count(), 1, 'typing a new block crosses the layout threshold');
    await page.evaluate(() => editor.undo(false));
    assert.equal(await page.locator('.ProseMirror.folio-many-blocks').count(), 0, 'undo leaves the large-document layout at the original threshold');
    assert.deepEqual(errors, []);
    console.log('PASS: large-document typing defers selection-dependent affordances until the animation frame.');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
