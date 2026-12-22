'use strict';
const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

const PNG = [...Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000049454e44ae426082', 'hex')];

const source = [
  '# First heading',
  '',
  'Old paragraph text here.',
  '',
  '> [!NOTE]',
  '> This is a note callout body.',
  '',
  '<details>',
  '  <summary>Toggle summary label</summary>',
  '',
  '  Hidden details body.',
  '</details>',
  '',
  '```mermaid',
  'graph LR',
  '  A --> B',
  '```',
  '',
  '```math',
  'E = mc^2',
  '```',
  '',
  '```csv',
  'Name,Score',
  'Alice,10',
  'Bob,20',
  '```',
  '',
  '| Item | Val |',
  '| --- | --- |',
  '| Same | 1 |',
  '| Same | 1 |',
  '',
  'After paragraph.',
  ''
].join('\n');

async function settle(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function selectSourceWord(page, word) {
  await page.evaluate(target => {
    const start = current.content.indexOf(target);
    editor.selectRange(start, start + target.length);
    editor.focus();
  }, word);
  await settle(page);
}

async function clickEndOfElement(page, locator) {
  await locator.scrollIntoViewIfNeeded();
  const [x, y] = await locator.evaluate(node => {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let last = null;
    while (walker.nextNode()) if (walker.currentNode.textContent.trim()) last = walker.currentNode;
    const range = document.createRange();
    if (last) range.selectNodeContents(last);
    else range.selectNodeContents(node);
    const rect = range.getBoundingClientRect();
    return [rect.right - 2, rect.top + rect.height / 2];
  });
  await page.mouse.click(x, y);
  await settle(page);
  return { x, y };
}

(async () => {
  const session = await openEditor(source, { width: 1280, height: 900 });
  const { page, errors } = session;
  try {
    await page.locator('#preview .markdown-alert-title').first().waitFor();
    await page.locator('#preview .extension-preview summary').first().waitFor();
    await page.locator('#preview .mermaid-host').first().scrollIntoViewIfNeeded();
    await page.locator('#preview .mermaid-host[data-diagram-state="rendered"]').first().waitFor({ timeout: 10000 });
    await page.locator('#preview .code-container[data-language="math"]').first().scrollIntoViewIfNeeded();
    await page.locator('#preview .code-container[data-language="math"] .katex').first().waitFor({ timeout: 10000 });
    await page.evaluate(() => document.fonts.ready);

    const noteTitle = page.locator('#preview .markdown-alert-title').first();
    const noteBody = page.locator('#preview .markdown-alert p').last();

    // 1. Shift+Left inside callout title then Backspace must not touch heading or jump.
    await page.evaluate(() => { editor.selectRange(2, 2); editor.focus(); });
    await clickEndOfElement(page, noteTitle);
    await page.keyboard.press('Shift+ArrowLeft');
    await page.keyboard.press('Backspace');
    await settle(page);
    assert.equal(await page.evaluate(() => current.content), source, 'Shift+Left then Backspace inside callout preserves source');

    // 2. Partial selection in callout body + Delete must not delete the callout.
    await clickEndOfElement(page, noteBody);
    await page.keyboard.press('Shift+ArrowLeft');
    await page.keyboard.press('Shift+ArrowLeft');
    await page.keyboard.press('Delete');
    await settle(page);
    assert.equal(await page.evaluate(() => current.content), source, 'Partial selection + Delete inside callout preserves source');

    // Floating format toolbar must stay hidden for non-editable preview selections.
    assert.equal(await page.locator('#format-toolbar').isVisible(), false, 'format toolbar stays hidden on preview selection');

    // 3. Select prose, click Note, Ctrl+X and Edit -> Cut must not delete prose.
    await selectSourceWord(page, 'Old');
    await clickEndOfElement(page, noteTitle);
    await page.keyboard.press('Control+x');
    await settle(page);
    assert.equal(await page.evaluate(() => current.content), source, 'Ctrl+X inside callout does not cut prior selection');
    await page.evaluate(() => editClipboard('cut'));
    await settle(page);
    assert.equal(await page.evaluate(() => current.content), source, 'Menu Cut inside callout does not cut prior selection');

    // 4. Plain paste and Edit -> Paste inside callout must not replace prior selection.
    await selectSourceWord(page, 'Old');
    await clickEndOfElement(page, noteTitle);
    await page.keyboard.press('Shift+ArrowLeft');
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.setData('text/plain', 'MARK');
      document.querySelector('#preview .ProseMirror').dispatchEvent(new ClipboardEvent('paste', {
        clipboardData: dt, bubbles: true, cancelable: true
      }));
    });
    await settle(page);
    assert.equal(await page.evaluate(() => current.content), source, 'Plain paste inside callout does not overwrite prior selection');
    await page.evaluate(() => {
      navigator.clipboard.readText = async () => 'MARK';
      return editClipboard('paste');
    });
    await settle(page);
    assert.equal(await page.evaluate(() => current.content), source, 'Edit -> Paste inside callout does not overwrite prior selection');

    // 5. Formatting shortcuts, editor.command, openBlockMenu, insertMarkdown inside callout.
    await selectSourceWord(page, 'Old');
    await clickEndOfElement(page, noteTitle);
    await page.keyboard.press('Control+b');
    await page.keyboard.press('Control+i');
    await page.evaluate(() => {
      editor.command('bold');
      editor.insertMarkdown('SHOULD_NOT_INSERT');
      editor.openBlockMenu();
    });
    await settle(page);
    assert.equal(await page.evaluate(() => current.content), source, 'Formatting/insert commands inside callout do not modify prior selection');

    // 6. Tab inside callout must not silently insert spaces into hidden Markdown.
    await clickEndOfElement(page, noteTitle);
    await page.keyboard.press('Tab');
    await settle(page);
    assert.equal(await page.evaluate(() => current.content), source, 'Tab inside callout does not mutate Markdown');

    // 7. F2 inside callout opens its own source card rather than redirecting to a heading.
    await clickEndOfElement(page, noteTitle);
    await page.keyboard.press('F2');
    await settle(page);
    const hasSourceCard = await page.locator('#preview .folio-source-edit').count();
    assert.equal(hasSourceCard, 1, 'F2 inside callout reveals the callout source card');
    assert.ok((await page.locator('#preview .folio-source-edit').textContent()).includes('[!NOTE]'), 'F2 reveals the callout source, not a heading');
    await page.keyboard.press('Escape');
    await settle(page);
    assert.equal(await page.evaluate(() => current.content), source, 'Escaping F2 source card keeps source intact');

    // 8. Collapsible <details> / <summary>: select prose, click summary, press Backspace.
    await selectSourceWord(page, 'Old');
    const summary = page.locator('#preview .extension-preview summary').first();
    await summary.click();
    await page.waitForFunction(() => document.querySelector('#preview .extension-preview details').open === true);
    await page.keyboard.press('Backspace');
    await settle(page);
    assert.equal(await page.evaluate(() => current.content), source, 'Backspace on disclosure summary does not delete prior selection');
    // Collapse back via keyboard Enter.
    await summary.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('#preview .extension-preview details').open === false);

    // 9. Rendered Mermaid diagram: focus/select then Backspace + Delete must not erase diagram.
    const mermaidDrawing = page.locator('#preview .mermaid-host[data-diagram-state="rendered"] [data-rendered-fence]').first();
    await mermaidDrawing.scrollIntoViewIfNeeded();
    await mermaidDrawing.focus();
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Delete');
    await settle(page);
    assert.equal(await page.evaluate(() => current.content), source, 'Backspace/Delete on Mermaid diagram preserves source');

    // 10. Diagram error message: click then Enter must not insert newlines.
    await page.evaluate(() => {
      const original = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = (command, args) => {
        if (command === 'mermaid_render_request' && args.request.source.includes('INVALID')) {
          queueMicrotask(() => {
            for (const callback of window.listeners['mermaid-render-result'] || []) {
              callback({ payload: { id: args.request.id, ok: false, error: { code: 'parse_error' } } });
            }
          });
          return Promise.resolve(null);
        }
        return original(command, args);
      };
    });
    const errorSource = source.replace('  A --> B', '  INVALID {{{');
    await page.evaluate(next => editor.replaceContent(next), errorSource);
    await page.locator('#preview .mermaid-host[data-diagram-state="error"]').first().scrollIntoViewIfNeeded();
    await page.locator('#preview .mermaid-host[data-diagram-state="error"]').first().waitFor({ timeout: 10000 });
    const mermaidError = page.locator('#preview .mermaid-host[data-diagram-state="error"] .mermaid-error').first();
    await mermaidError.click();
    await page.keyboard.press('Enter');
    await settle(page);
    assert.equal(await page.evaluate(() => current.content), errorSource, 'Enter on Mermaid error message preserves source');
    await page.evaluate(next => editor.replaceContent(next), source);
    await page.locator('#preview .mermaid-host[data-diagram-state="rendered"]').first().waitFor({ timeout: 10000 });

    // 11. Fenced math: select prose, place selection in rendered math, paste must not modify prose.
    await selectSourceWord(page, 'Old');
    const mathBlock = page.locator('#preview .code-container[data-language="math"] [data-rendered-fence]').first();
    await mathBlock.scrollIntoViewIfNeeded();
    await mathBlock.evaluate(node => {
      const range = document.createRange();
      range.selectNodeContents(node.querySelector('.katex') || node);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    });
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.setData('text/plain', 'MATH_PASTE');
      document.querySelector('#preview .ProseMirror').dispatchEvent(new ClipboardEvent('paste', {
        clipboardData: dt, bubbles: true, cancelable: true
      }));
    });
    await settle(page);
    assert.equal(await page.evaluate(() => current.content), source, 'Paste on fenced math does not overwrite prior selection');

    // 12. CSV table preview: toggle to Table, click cell, Enter must not mutate hidden CSV.
    const csvBlock = page.locator('#preview .code-container[data-language="csv"]').first();
    await csvBlock.scrollIntoViewIfNeeded();
    await csvBlock.locator('.code-table-toggle').click();
    const csvCell = csvBlock.locator('.code-table-preview td').first();
    await csvCell.waitFor();
    await csvCell.click();
    await page.keyboard.press('Enter');
    await settle(page);
    assert.equal(await page.evaluate(() => current.content), source, 'Enter on CSV table preview preserves hidden CSV source');

    // 13. Pasting an image inside a callout must not replace prior selection.
    await selectSourceWord(page, 'Old');
    await clickEndOfElement(page, noteTitle);
    const callsBefore = await page.evaluate(() => window.imageCommandCalls.length);
    await page.evaluate(data => {
      const clipboard = new DataTransfer();
      clipboard.items.add(new File([new Uint8Array(data)], 'shot.png', { type: 'image/png' }));
      document.querySelector('#preview .ProseMirror').dispatchEvent(new ClipboardEvent('paste', {
        clipboardData: clipboard, bubbles: true, cancelable: true
      }));
    }, PNG);
    await settle(page);
    assert.equal(await page.evaluate(() => current.content), source, 'Image paste inside callout does not replace prior selection');
    assert.equal(await page.evaluate(() => window.imageCommandCalls.length), callsBefore, 'Image paste inside callout does not invoke native save');

    // 13b. Async save_pasted_image after moving caret without editing must not insert at stale offset.
    await page.evaluate(data => {
      const original = window.__TAURI__.core.invoke;
      window.__restoreInvoke = () => { window.__TAURI__.core.invoke = original; };
      window.__TAURI__.core.invoke = (command, args) => command === 'save_pasted_image'
        ? new Promise(resolve => { window.__finishPaste = () => resolve({ name: 'async-paste.png' }); })
        : original(command, args);
      const pos = current.content.indexOf('Old');
      editor.selectRange(pos, pos);
      editor.focus();
      const clipboard = new DataTransfer();
      clipboard.items.add(new File([new Uint8Array(data)], 'async.png', { type: 'image/png' }));
      document.querySelector('#preview .ProseMirror').dispatchEvent(new ClipboardEvent('paste', {
        clipboardData: clipboard, bubbles: true, cancelable: true
      }));
    }, PNG);
    await page.waitForFunction(() => typeof window.__finishPaste === 'function');
    await page.evaluate(() => {
      const after = current.content.indexOf('After paragraph.');
      editor.selectRange(after, after);
      window.__finishPaste();
    });
    await page.getByRole('heading', { name: 'Image saved' }).waitFor({ timeout: 5000 });
    assert.equal(await page.evaluate(() => current.content), source, 'Delayed paste after caret move does not silently insert at old offset');
    await page.getByRole('button', { name: 'Dismiss' }).click();
    await page.evaluate(() => window.__restoreInvoke());

    // 14. Dropping an image onto a callout is refused; dropping onto editable text inserts at drop point.
    await page.waitForFunction(() => typeof window.dragDropHandler === 'function');
    const noteBox = await noteTitle.boundingBox();
    await page.evaluate(({ x, y }) => window.dragDropHandler({
      payload: { type: 'drop', paths: ['/tmp/drop-callout.png'], position: { x: x * devicePixelRatio, y: y * devicePixelRatio } }
    }), { x: noteBox.x + 10, y: noteBox.y + noteBox.height / 2 });
    await settle(page);
    assert.equal(await page.evaluate(() => current.content), source, 'Dropping image onto callout does not insert');

    const afterPara = page.locator('#preview .ProseMirror > p').last();
    await afterPara.scrollIntoViewIfNeeded();
    const afterBox = await afterPara.boundingBox();
    await page.evaluate(({ x, y }) => window.dragDropHandler({
      payload: { type: 'drop', paths: ['/tmp/drop-after.png'], position: { x: x * devicePixelRatio, y: y * devicePixelRatio } }
    }), { x: afterBox.x + 10, y: afterBox.y + afterBox.height / 2 });
    await page.waitForFunction(() => current.content.includes('![](image.png)'), undefined, { timeout: 5000 });
    const afterDrop = await page.evaluate(() => current.content);
    assert.ok(afterDrop.includes('Old paragraph text here.'), 'Dropping image onto After paragraph leaves Old paragraph untouched');
    assert.ok(afterDrop.indexOf('![](image.png)') > afterDrop.indexOf('| Same | 1 |'), 'Dropped image lands near the drop target');

    // Undo the drop so we test expanded table undo cleanly.
    await page.keyboard.press('Control+z');
    await page.waitForFunction(expected => current.content === expected, source, { timeout: 5000 });

    // 15. Expanded table no-op identical-row move + Ctrl+Z must not undo prior paragraph edit.
    const edited = await page.evaluate(() => {
      const pos = current.content.indexOf('After paragraph.');
      editor.selectRange(pos, pos);
      editor.insertMarkdown('EDITED ');
      return current.content;
    });
    assert.ok(edited.includes('EDITED After paragraph.'));
    const tableHost = page.locator('#preview .tableWrapper').first();
    await tableHost.scrollIntoViewIfNeeded();
    await tableHost.locator('.diagram-expand').click();
    const dialog = page.getByRole('dialog', { name: 'Expanded table' });
    await dialog.waitFor({ state: 'visible' });
    const rows = dialog.locator('table tr');
    const row1 = await rows.nth(1).boundingBox();
    const row2 = await rows.nth(2).boundingBox();
    await page.mouse.move(Math.max(60, row1.x + 3), row1.y + row1.height / 2);
    const handle = page.locator('[data-handle-row="1"]:visible');
    await handle.waitFor({ timeout: 2000 });
    const grip = await handle.boundingBox();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2, row2.y + row2.height * 0.8, { steps: 5 });
    await page.locator('.folio-table-drop-line:visible').waitFor({ timeout: 2000 });
    await page.mouse.up();
    await settle(page);
    await page.keyboard.press('Control+z');
    await settle(page);
    assert.equal(await page.evaluate(() => current.content), edited, 'Ctrl+Z after no-op identical-row move in expanded table must not undo prior paragraph edit');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });

    assert.deepEqual(errors, []);
    console.log('PASS: all rendered preview safety, clipboard, image drop, and expanded table undo checks passed.');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
