const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

// The current-section indicator moves as a full-width shape, independent of
// row and label backgrounds. Hover and keyboard focus remain separate.
const source = [
  '# Handbook',
  '',
  '## 8.1 Overview',
  '',
  'Text.',
  '',
  '## 8.2 Details',
  '',
  'Text.',
  '',
  '### 8.2.1 Sub detail',
  '',
  'Text.',
  '',
  '## 8.3 Next steps',
  '',
  'Text.',
  '',
].join('\n');

(async () => {
  const session = await openEditor(source, { width: 1180, height: 900 });
  const { page } = session;
  try {
    await page.waitForFunction(() => outlineEntries.length === 5, null, { timeout: 10000 });
    await page.evaluate(() => suppressOutlineFollow(3600000));
    const indicator = () => page.evaluate(() => {
      const list = document.getElementById('outline-items');
      const style = getComputedStyle(list, '::before');
      const matrix = new DOMMatrixReadOnly(style.transform === 'none' ? undefined : style.transform);
      const row = list.querySelector('.outline-row.is-active:not([hidden]), .outline-row.is-active-ancestor');
      const bounds = row?.getBoundingClientRect(), viewport = list.getBoundingClientRect();
      return {
        background: style.backgroundColor,
        coversRow: !!bounds && Math.abs(parseFloat(style.width) - bounds.width) < 1
          && Math.abs(parseFloat(style.height) - bounds.height) < 1
          && Math.abs(matrix.m41 + viewport.left + list.clientLeft - bounds.left) < 1
          && Math.abs(matrix.m42 + viewport.top + list.clientTop - list.scrollTop - bounds.top) < 1,
      };
    });
    const rows = () => page.evaluate(() => {
      return [...document.querySelectorAll('.outline-row')].map(row => {
        const btn = row.querySelector('.outline-link');
        const washes = row.querySelectorAll(':scope > .outline-wash');
        const wash = washes[0];
        return {
          text: btn.textContent.trim(),
          btn: btn.classList.contains('active'),
          row: row.classList.contains('is-active'),
          ancestorBtn: btn.classList.contains('active-ancestor'),
          ancestorRow: row.classList.contains('is-active-ancestor'),
          current: btn.getAttribute('aria-current'),
          hidden: row.hidden,
          rowBg: getComputedStyle(row).backgroundColor,
          btnBg: getComputedStyle(btn).backgroundColor,
          washBg: wash ? getComputedStyle(wash).backgroundColor : null,
        };
      });
    });

    // Active state lands on button and row synchronously.
    await page.evaluate(() => setActiveOutline(2, { instant: true }));
    await page.waitForTimeout(60);
    const active = await indicator();
    assert.equal(active.coversRow, true, 'one movable indicator covers the whole active row');
    let state = await rows();
    assert.equal(state[2].btn, true, 'active button marked');
    assert.equal(state[2].current, 'location', 'aria-current preserved');
    assert.equal(state[2].row, true, 'active row carries explicit state');
    assert.deepEqual(state.map(r => r.row), [false, false, true, false, false], 'exactly one active row');
    const TRANSPARENT = 'rgba(0, 0, 0, 0)';
    state.forEach(row => {
      assert.equal(row.rowBg, TRANSPARENT, 'rows never paint the wash themselves');
      assert.equal(row.washBg, TRANSPARENT, 'an unhovered row paints no independent wash');
    });
    assert.notEqual(active.background, TRANSPARENT, 'the shared indicator paints the active highlight');
    assert.equal(state[2].btnBg, TRANSPARENT, 'active label stays transparent: one unified wash, never doubled');

    // Moving active clears the previous row in the same paint (no double wash).
    await page.evaluate(() => setActiveOutline(4, { instant: true }));
    await page.waitForTimeout(60);
    state = await rows();
    assert.deepEqual(state.map(r => r.row), [false, false, false, false, true], 'previous row state clears atomically');
    assert.equal(state[2].btn, false, 'previous button clears too');
    assert.equal(state[2].washBg, TRANSPARENT, 'previous wash clears');
    assert.equal((await indicator()).coversRow, true, 'the same indicator moves to the new row');

    // Collapse lifecycle: hidden true position marks the visible parent row.
    await page.evaluate(() => { toggleOutlineEntry(outlineEntries[2]); });
    await page.evaluate(() => setActiveOutline(3, { instant: true }));
    await page.waitForTimeout(60);
    state = await rows();
    assert.equal(state[3].hidden, true, 'child hides inside the collapsed parent');
    assert.equal(state[2].ancestorRow, true, 'collapsed parent row carries explicit ancestor state');
    assert.equal(state[2].ancestorBtn, true, 'ancestor button class preserved');
    const ancestor = await indicator();
    assert.equal(ancestor.coversRow, true, 'the indicator moves to the visible ancestor');
    assert.notEqual(ancestor.background, TRANSPARENT, 'the ancestor has a visible indicator');
    assert.notEqual(ancestor.background, active.background, 'the ancestor uses the fainter wash');
    await page.evaluate(() => { toggleOutlineEntry(outlineEntries[2], true); });
    await page.waitForTimeout(60);
    state = await rows();
    assert.equal(state[2].ancestorRow, false, 'expanding clears ancestor row state');
    assert.equal(state[3].hidden, false, 'child visible again');
    assert.equal((await indicator()).coversRow, true, 'the indicator returns to the expanded child');

    // Keyboard, focus, transitions and hover behavior are untouched.
    await page.evaluate(() => setActiveOutline(1, { instant: true }));
    await page.waitForTimeout(60);
    await page.locator('.outline-link').filter({ hasText: '8.1 Overview' }).focus();
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(120);
    const kb = await page.evaluate(() => ({
      focused: document.activeElement?.textContent?.trim(),
      actives: [...document.querySelectorAll('.outline-link.active')].map(b => b.textContent.trim()),
      transition: getComputedStyle(document.querySelector('.outline-link')).transition,
      disclosure: getComputedStyle(document.querySelector('.outline-disclosure > .icon')).transition,
    }));
    assert.equal(kb.focused, '8.2 Details', 'ArrowDown moves outline focus');
    assert.deepEqual(kb.actives, ['8.1 Overview'], 'keyboard focus never moves the reading highlight');
    assert.match(kb.transition, /color/, 'link keeps its color-only transition (washes still swap instantly)');
    assert.ok(!/background/.test(kb.transition), 'no background transition added');
    assert.match(kb.disclosure, /transform/, 'disclosure chevron animation preserved');
    const next = page.locator('.outline-link').nth(2);
    await next.hover();
    await page.waitForTimeout(180);
    const hover = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('.outline-row')];
      const info = row => {
        const btn = row.querySelector('.outline-link');
        const wash = row.querySelector('.outline-wash');
        const r = row.getBoundingClientRect();
        const w = wash.getBoundingClientRect();
        return { rowBg: getComputedStyle(row).backgroundColor, btnBg: getComputedStyle(btn).backgroundColor,
                 washBg: getComputedStyle(wash).backgroundColor, left: Math.round(r.left),
                 washLeft: Math.round(w.left), washRight: Math.round(w.right), rowRight: Math.round(r.right) };
      };
      return { active: info(rows[1]), hovered: info(rows[2]) };
    });
    assert.equal(hover.active.rowBg, TRANSPARENT, 'the active row itself stays transparent');
    assert.notEqual(hover.hovered.washBg, TRANSPARENT, 'hovered neighbour keeps its full-row wash');
    assert.equal(hover.hovered.btnBg, TRANSPARENT, 'hovered label stays transparent');
    assert.equal(hover.hovered.left, hover.active.left, 'hover and active washes share the same left edge');
    assert.equal(hover.hovered.washLeft, hover.hovered.left, 'the hover wash starts at the row edge');
    assert.equal(hover.hovered.washRight, hover.hovered.rowRight, 'the hover wash ends at the row edge');

    assert.deepEqual(session.errors, []);
    console.log('PASS: one full-row outline indicator follows the current row through moves and collapse; hover and focus stay separate.');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
