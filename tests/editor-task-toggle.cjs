const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

function expectedToggle(source, linePrefix, checked) {
  const from = `- [${checked ? ' ' : 'x'}] ${linePrefix}`;
  const to = `- [${checked ? 'x' : ' '}] ${linePrefix}`;
  assert.ok(source.includes(from), `expected source to contain ${JSON.stringify(from)}`);
  return source.replace(from, to);
}

(async () => {
  // 1. Large multi-section document: fast path, DOM reuse, animation attributes,
  //    typing inside a task item, rapid 5x toggle, previously unmapped task
  //    shapes, hitbox corners/edges/drag, and raw-projection in-place toggle.
  const filler = Array.from({ length: 130 }, (_, i) => [
    `## Section ${i + 1}`,
    '',
    `Paragraph ${i + 1} with **bold**, *italic*, \`inline_code\`, and [link](https://example.com/${i}).`,
    '',
    '```js',
    `function item${i}(x) { return x + ${i}; }`,
    '```',
    '',
    '| Col A | Col B |',
    '| --- | ---: |',
    `| A${i} | ${i} |`,
    ''
  ].join('\n')).join('\n');

  const largeDoc = [
    '# Task Fast Path Regression',
    '',
    '- [ ] Fast regular task',
    '- [ ] Editable task item',
    '- [ ] [WIP] Bracket tag task',
    '- [ ] Multi-para first',
    '',
    '  Second paragraph inside task',
    '',
    '- [ ] Hard break spaces  ',
    '  line two',
    '- [ ] Hard break slash\\',
    '  line two',
    '- [ ] Visit www.example.com',
    '- [ ] Parent task',
    '  - [ ] [TAG] Nested child task',
    '',
    'Separator paragraph',
    '',
    '- [ ] Raw ==highlight== one',
    '- [ ] Raw two',
    '- [ ] Raw three',
    '',
    filler
  ].join('\n');

  assert.ok(Buffer.byteLength(largeDoc) > 25000, 'fixture should exceed 25 KB');
  const session = await openEditor(largeDoc);
  try {
    const { page } = session;
    await page.waitForSelector('#preview li.task-item input[type=checkbox]');
    await page.waitForSelector('#preview .extension-block input[type=checkbox][data-task-index]:not([disabled])');

    // Fast path on large doc: 0 full reparses, exact same DOM elements preserved.
    await page.evaluate(() => {
      editor.resetStats();
      const li = document.querySelector('#preview li.task-item');
      window.__fastLi = li;
      window.__fastInput = li.querySelector(':scope > input');
    });
    const firstBox = page.locator('#preview li.task-item input[type=checkbox]').nth(0);
    await firstBox.click();
    const fastAfter = expectedToggle(largeDoc, 'Fast regular task', true);
    await page.waitForFunction(text => current.content === text, fastAfter);
    const fastCheck = await page.evaluate(() => {
      const li = document.querySelector('#preview li.task-item');
      const input = li.querySelector(':scope > input');
      return {
        sameLi: li === window.__fastLi,
        sameInput: input === window.__fastInput,
        checkedAttr: li.hasAttribute('data-task-checked'),
        stats: editor.stats()
      };
    });
    assert.equal(fastCheck.sameLi, true, 'regular task toggle reuses exact <li> DOM element for animation');
    assert.equal(fastCheck.sameInput, true, 'regular task toggle reuses exact <input> DOM element');
    assert.equal(fastCheck.checkedAttr, true, 'data-task-checked attribute reflects checked state');
    assert.equal(fastCheck.stats.sourceParses, 0, 'regular task toggle must not full-reparse large doc');
    assert.ok(fastCheck.stats.edit.sourceFast >= 1, 'regular task toggle uses fast path');
    assert.equal(fastCheck.stats.edit.sourceFallback, 0, 'regular task toggle must not fall back');

    // Typing inside a task item, then toggling it and typing again.
    await page.locator('#preview li.task-item .list-content').nth(1).click();
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await page.waitForFunction(() => current.content.includes('- [ ] Editable task item!'));
    await page.evaluate(() => editor.resetStats());
    await page.locator('#preview li.task-item input[type=checkbox]').nth(1).click();
    await page.waitForFunction(() => current.content.includes('- [x] Editable task item!'));
    const statsAfterEdit = await page.evaluate(() => editor.stats());
    assert.equal(statsAfterEdit.sourceParses, 0, 'task toggle after typing inside item still avoids full reparse');
    await page.keyboard.type('?');
    await page.waitForFunction(() => current.content.includes('- [x] Editable task item!?'));

    // Rapid 5x burst on a regular checkbox: every click must register reliably.
    const box0Rect = await firstBox.boundingBox();
    const beforeBurst = await page.evaluate(() => current.content.includes('- [x] Fast regular task'));
    for (let i = 0; i < 5; i++) {
      await page.mouse.click(box0Rect.x + box0Rect.width / 2, box0Rect.y + box0Rect.height / 2);
      await page.waitForTimeout(10);
    }
    const afterBurstExpected = !beforeBurst;
    await page.waitForFunction(wanted => current.content.includes(wanted ? '- [x] Fast regular task' : '- [ ] Fast regular task'), afterBurstExpected);

    // All previously unmapped regular task shapes toggle reliably and preserve formatting.
    const previouslyUnmapped = [
      ['[WIP] Bracket tag task', 'Bracket tag task'],
      ['Multi-para first', 'Multi-para first'],
      ['Hard break spaces  ', 'Hard break spaces'],
      ['Hard break slash\\', 'Hard break slash'],
      ['Visit www.example.com', 'Visit www.example.com'],
      ['Parent task', 'Parent task'],
      ['[TAG] Nested child task', 'Nested child task']
    ];
    for (const [linePrefix, textMatch] of previouslyUnmapped) {
      const idx = await page.evaluate(lbl => {
        const items = [...document.querySelectorAll('#preview li.task-item')];
        return items.findIndex(li => li.querySelector(':scope > .list-content > p')?.textContent.includes(lbl));
      }, textMatch);
      assert.ok(idx >= 0, `expected task row for ${linePrefix}`);
      const box = page.locator('#preview li.task-item > input[type=checkbox]').nth(idx);
      await box.scrollIntoViewIfNeeded();
      await page.evaluate(() => editor.resetStats());
      await box.click();
      const targetLine = `- [x] ${linePrefix}`;
      await page.waitForFunction(line => current.content.includes(line), targetLine);
      const checkedLine = await page.evaluate(line => ({
        checked: current.content.includes(line),
        parses: editor.stats().sourceParses
      }), targetLine);
      assert.equal(checkedLine.checked, true, `${linePrefix} must tick cleanly in source`);
      assert.equal(checkedLine.parses, 0, `${linePrefix} must toggle incrementally without full reparse`);
    }

    // Undo and redo on one of the multi-para / bracket tasks cleanly restores and re-applies.
    await page.keyboard.press('Control+z');
    await page.waitForFunction(() => current.content.includes('- [ ] [TAG] Nested child task'));
    await page.keyboard.press('Control+Shift+z');
    await page.waitForFunction(() => current.content.includes('- [x] [TAG] Nested child task'));

    // Hitbox geometry & corner/edge/slight-drag click verification at 20x20 visual box.
    const boxGeom = await page.evaluate(() => {
      const li = document.querySelector('#preview li.task-item');
      li.scrollIntoView({ block: 'center' });
      const lr = li.getBoundingClientRect();
      const before = getComputedStyle(li, '::before');
      const bl = parseFloat(before.left);
      const bt = parseFloat(before.top);
      const bw = parseFloat(before.width);
      const bh = parseFloat(before.height);
      const visualLeft = lr.left + bl;
      const visualTop = lr.top + bt;
      return { visualLeft, visualTop, bw, bh };
    });
    const edgeOffsets = [
      ['top-left corner', 1, 1],
      ['top-right corner', boxGeom.bw - 1, 1],
      ['bottom-left corner', 1, boxGeom.bh - 1],
      ['bottom-right corner', boxGeom.bw - 1, boxGeom.bh - 1],
      ['2px left outside', -2, boxGeom.bh / 2],
      ['2px right outside', boxGeom.bw + 2, boxGeom.bh / 2],
      ['2px above outside', boxGeom.bw / 2, -2],
      ['2px below outside', boxGeom.bw / 2, boxGeom.bh + 2]
    ];
    for (const [desc, ox, oy] of edgeOffsets) {
      const before = await page.evaluate(() => current.content.includes('- [x] Fast regular task'));
      const px = boxGeom.visualLeft + ox;
      const py = boxGeom.visualTop + oy;
      const hitIsInput = await page.evaluate(({ px, py }) => {
        const li = document.querySelector('#preview li.task-item');
        const input = li.querySelector(':scope > input');
        return document.elementFromPoint(px, py) === input;
      }, { px, py });
      assert.equal(hitIsInput, true, `hit test at ${desc} should hit checkbox input`);
      await page.mouse.click(px, py);
      await page.waitForFunction(wanted => current.content.includes(wanted ? '- [x] Fast regular task' : '- [ ] Fast regular task'), !before);
    }

    // Slight pointer drag (4px) over the checkbox still ticks reliably.
    {
      const before = await page.evaluate(() => current.content.includes('- [x] Fast regular task'));
      const cx = boxGeom.visualLeft + boxGeom.bw / 2;
      const cy = boxGeom.visualTop + boxGeom.bh / 2;
      await page.mouse.move(cx - 2, cy - 1);
      await page.mouse.down();
      await page.mouse.move(cx + 2, cy + 1, { steps: 3 });
      await page.mouse.up();
      await page.waitForFunction(wanted => current.content.includes(wanted ? '- [x] Fast regular task' : '- [ ] Fast regular task'), !before);
    }

    // Raw-projection rapid multi-checkbox toggle: 0 render_markdown calls, zero disabled wait, all 3 tick.
    const rawBoxes = page.locator('#preview .extension-block input[type=checkbox][data-task-index]');
    await rawBoxes.nth(0).scrollIntoViewIfNeeded();
    await page.evaluate(() => {
      editor.resetStats();
      window.__rawRenderCalls = 0;
      const original = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = async (command, args) => {
        if (command === 'render_markdown') {
          window.__rawRenderCalls++;
          await new Promise(resolve => setTimeout(resolve, 150));
        }
        return original(command, args);
      };
    });
    const rb = [await rawBoxes.nth(0).boundingBox(), await rawBoxes.nth(1).boundingBox(), await rawBoxes.nth(2).boundingBox()];
    for (let i = 0; i < 3; i++) {
      await page.mouse.click(rb[i].x + rb[i].width / 2, rb[i].y + rb[i].height / 2);
      const anyDisabled = await page.evaluate(() =>
        [...document.querySelectorAll('#preview .extension-block input[type=checkbox][data-task-index]')].some(b => b.disabled)
      );
      assert.equal(anyDisabled, false, `raw checkboxes must stay enabled immediately after self-toggle #${i + 1}`);
      await page.waitForTimeout(10);
    }
    const rawResult = await page.evaluate(() => ({
      one: current.content.includes('- [x] Raw ==highlight== one'),
      two: current.content.includes('- [x] Raw two'),
      three: current.content.includes('- [x] Raw three'),
      renderCalls: window.__rawRenderCalls,
      stats: editor.stats()
    }));
    assert.equal(rawResult.one, true, 'raw task 1 must tick');
    assert.equal(rawResult.two, true, 'raw task 2 must tick immediately without waiting for IPC');
    assert.equal(rawResult.three, true, 'raw task 3 must tick immediately without waiting for IPC');
    assert.equal(rawResult.renderCalls, 0, 'raw self-toggle must not call full-document render_markdown');
    assert.equal(rawResult.stats.sourceParses, 0, 'raw self-toggle must not trigger full JS reparse');

    // Undo / redo on raw self-toggle still restores cleanly via fresh render.
    await page.keyboard.press('Control+z');
    await page.waitForFunction(() => current.content.includes('- [ ] Raw three'));
    await page.keyboard.press('Control+Shift+z');
    await page.waitForFunction(() => current.content.includes('- [x] Raw three'));

    assert.deepEqual(session.errors, []);
  } finally {
    await session.close();
  }

  // 2. Empty task without trailing space (- [ ]\n) & CRLF tasks (- [ ] a\r\n).
  const crlfAndEmptySource = '- [ ]\n- [ ] Regular next\n';
  const crlfEmptySession = await openEditor(crlfAndEmptySource);
  try {
    const { page } = crlfEmptySession;
    await page.waitForSelector('#preview li.task-item input[type=checkbox]');
    await page.locator('#preview li.task-item input[type=checkbox]').nth(0).click();
    await page.waitForFunction(() => current.content === '- [x]\n- [ ] Regular next\n');

    await page.evaluate(() => {
      const crlf = '- [ ] crlf one\r\n- [x] crlf two\r\n';
      current.content = crlf;
      editor.replaceContent(crlf);
    });
    await page.waitForFunction(() => document.querySelectorAll('#preview li.task-item').length === 2);
    await page.evaluate(() => editor.resetStats());
    await page.locator('#preview li.task-item input[type=checkbox]').nth(0).click();
    await page.waitForFunction(() => current.content === '- [x] crlf one\r\n- [x] crlf two\r\n');
    await page.locator('#preview li.task-item input[type=checkbox]').nth(1).click();
    await page.waitForFunction(() => current.content === '- [x] crlf one\r\n- [ ] crlf two\r\n');
    assert.equal(await page.evaluate(() => editor.stats().sourceParses), 0, 'CRLF & empty tasks toggle incrementally');
    assert.deepEqual(crlfEmptySession.errors, []);
  } finally {
    await crlfEmptySession.close();
  }

  // 3. Drag-painting consecutive checkboxes (regular, nested, raw-projection, undo/redo, Space).
  const dragSource = [
    '# Drag Task Test',
    '',
    'Anchor paragraph',
    '',
    '- [ ] Drag 1',
    '- [x] Drag 2 already checked',
    '- [ ] Drag 3',
    '  - [ ] Drag 4 nested',
    '- [ ] Drag 5',
    '',
    'Separator',
    '',
    '- [ ] Raw drag ==one==',
    '- [ ] Raw drag two',
    '- [ ] Raw drag three',
    ''
  ].join('\n');
  const dragSession = await openEditor(dragSource);
  try {
    const { page } = dragSession;
    await page.waitForSelector('#preview li.task-item input[type=checkbox]');
    await page.waitForSelector('#preview .extension-block input[type=checkbox][data-task-index]:not([disabled])');

    // Place caret in Anchor paragraph to verify drag preserves caret and leaves no stray DOM selection.
    const anchorSel = await page.evaluate(() => {
      const idx = current.content.indexOf('Anchor paragraph') + 'Anchor'.length;
      editor.selectRange(idx, idx, true);
      return { anchor: idx, head: idx };
    });

    // 3a. Press on Drag 1, drag 60px horizontally off it, release: Drag 1 ticks, others untouched.
    const boxes = page.locator('#preview li.task-item > input[type=checkbox]');
    const r0 = await boxes.nth(0).boundingBox();
    await page.mouse.move(r0.x + r0.width / 2, r0.y + r0.height / 2);
    await page.mouse.down();
    await page.mouse.move(r0.x + r0.width / 2 + 60, r0.y + r0.height / 2, { steps: 4 });
    await page.mouse.up();
    await page.waitForFunction(() => current.content.includes('- [x] Drag 1'));
    const afterHoriz = await page.evaluate(() => ({
      content: current.content,
      sel: editor.getSelection(),
      domCollapsed: window.getSelection()?.isCollapsed ?? true
    }));
    assert.ok(afterHoriz.content.includes('- [ ] Drag 3'), 'horizontal drag off Drag 1 does not tick Drag 3');
    assert.deepEqual(afterHoriz.sel, anchorSel, 'drag-off checkbox preserves editor caret');
    assert.equal(afterHoriz.domCollapsed, true, 'drag-off checkbox creates no stray DOM text selection');

    // Restore Drag 1 back to unchecked for consecutive downward drag test.
    await boxes.nth(0).click();
    await page.waitForFunction(() => current.content.includes('- [ ] Drag 1'));

    // 3b. Drag down rapidly from Drag 1 to Drag 4 nested (jumping intermediate rows + slight X drift).
    const r1 = await boxes.nth(0).boundingBox();
    const r4 = await boxes.nth(3).boundingBox();
    await page.evaluate(() => editor.resetStats());
    await page.mouse.move(r1.x + r1.width / 2, r1.y + r1.height / 2);
    await page.mouse.down();
    await page.mouse.move(r4.x + r4.width / 2 + 12, r4.y + r4.height / 2, { steps: 1 });
    await page.mouse.up();
    const expectedDown = [
      '# Drag Task Test',
      '',
      'Anchor paragraph',
      '',
      '- [x] Drag 1',
      '- [x] Drag 2 already checked',
      '- [x] Drag 3',
      '  - [x] Drag 4 nested',
      '- [ ] Drag 5',
      '',
      'Separator',
      '',
      '- [ ] Raw drag ==one==',
      '- [ ] Raw drag two',
      '- [ ] Raw drag three',
      ''
    ].join('\n');
    await page.waitForFunction(expected => current.content === expected, expectedDown);
    assert.equal(await page.evaluate(() => editor.stats().sourceParses), 0, 'drag across regular+nested checkboxes is O(1) incremental');

    // Single Ctrl+Z undoes the entire drag swipe; Ctrl+Shift+Z redoes it.
    await page.keyboard.press('Control+z');
    await page.waitForFunction(expected => current.content === expected, dragSource);
    await page.keyboard.press('Control+Shift+z');
    await page.waitForFunction(expected => current.content === expected, expectedDown);

    // 3c. Drag up starting on checked Drag 4 nested back to Drag 1: unchecks 4..1.
    await page.mouse.move(r4.x + r4.width / 2, r4.y + r4.height / 2);
    await page.mouse.down();
    await page.mouse.move(r1.x + r1.width / 2, r1.y + r1.height / 2, { steps: 3 });
    await page.mouse.up();
    const expectedUp = dragSource.replace('- [x] Drag 2 already checked', '- [ ] Drag 2 already checked');
    await page.waitForFunction(expected => current.content === expected, expectedUp);

    // Check Drag 2 back for test consistency or verify Drag 1 ticks once on return:
    // 3d. Drag down slightly onto Drag 2 and return to Drag 1 before release: Drag 1 toggles ONCE (no double-toggle).
    const r2 = await boxes.nth(1).boundingBox();
    await page.mouse.move(r1.x + r1.width / 2, r1.y + r1.height / 2);
    await page.mouse.down();
    await page.mouse.move(r2.x + r2.width / 2, r2.y + r2.height / 2, { steps: 2 });
    await page.mouse.move(r1.x + r1.width / 2, r1.y + r1.height / 2, { steps: 2 });
    await page.mouse.up();
    await page.waitForTimeout(40);
    assert.equal(await page.evaluate(() => current.content.includes('- [x] Drag 1')), true, 'returning to starting checkbox must not double-toggle on release');

    // 3e. Drag down across raw-projection checkboxes: all 3 tick with 0 render_markdown calls, and single Ctrl+Z undoes all 3.
    const rawDragBoxes = page.locator('#preview .extension-block input[type=checkbox][data-task-index]');
    const rb0 = await rawDragBoxes.nth(0).boundingBox();
    const rb2 = await rawDragBoxes.nth(2).boundingBox();
    await page.evaluate(() => {
      editor.resetStats();
      window.__rawDragRenderCalls = 0;
      const original = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = async (command, args) => {
        if (command === 'render_markdown') window.__rawDragRenderCalls++;
        return original(command, args);
      };
    });
    await page.mouse.move(rb0.x + rb0.width / 2, rb0.y + rb0.height / 2);
    await page.mouse.down();
    await page.mouse.move(rb2.x + rb2.width / 2, rb2.y + rb2.height / 2, { steps: 2 });
    await page.mouse.up();
    await page.waitForFunction(() =>
      current.content.includes('- [x] Raw drag ==one==') &&
      current.content.includes('- [x] Raw drag two') &&
      current.content.includes('- [x] Raw drag three')
    );
    const rawDragResult = await page.evaluate(() => ({
      calls: window.__rawDragRenderCalls,
      parses: editor.stats().sourceParses
    }));
    assert.equal(rawDragResult.calls, 0, 'raw drag-paint must not trigger render_markdown');
    assert.equal(rawDragResult.parses, 0, 'raw drag-paint must not trigger full JS reparse');

    await page.keyboard.press('Control+z');
    await page.waitForFunction(() =>
      current.content.includes('- [ ] Raw drag ==one==') &&
      current.content.includes('- [ ] Raw drag two') &&
      current.content.includes('- [ ] Raw drag three')
    );

    // 3f. Keyboard Space toggle still works after a drag gesture.
    await boxes.nth(4).focus();
    await page.keyboard.press('Space');
    await page.waitForFunction(() => current.content.includes('- [x] Drag 5'));

    assert.deepEqual(dragSession.errors, []);
  } finally {
    await dragSession.close();
  }

  console.log('PASS: task checkbox toggles are O(1) incremental, keep DOM/animation live, support press-and-drag painting, cover loose/CRLF/empty/bracket tasks, widen hitbox corners, and keep raw projections interactive.');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
