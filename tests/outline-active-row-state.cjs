const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

// The outline wash must be painted by one opaque leaf element per row, never
// by the row's own background. The row background is painted around the label
// control in separate chunks by WebKitGTK's damage-aware compositor, which let
// the previous and current active washes stay visible side by side (the torn
// highlight report). This test pins the structural contract: exactly one wash
// per row, a leaf box spanning the row, opaque colours, single active row,
// atomic moves, collapse/expand lifecycle, and untouched hover, focus,
// keyboard, transition and scroll behavior.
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
    const rows = () => page.evaluate(() => {
      const alpha = value => {
        const rgba = /rgba?\([^)]*,\s*([\d.]+)\s*\)$/.exec(value);
        if (rgba) return Number(rgba[1]);
        const slash = /\/\s*([\d.]+)\s*\)$/.exec(value);
        return slash ? Number(slash[1]) : 1;
      };
      return [...document.querySelectorAll('.outline-row')].map(row => {
        const btn = row.querySelector('.outline-link');
        const washes = row.querySelectorAll(':scope > .outline-wash');
        const wash = washes[0];
        const rr = row.getBoundingClientRect(), wr = wash?.getBoundingClientRect();
        return {
          text: btn.textContent.trim(),
          btn: btn.classList.contains('active'),
          row: row.classList.contains('is-active'),
          washActive: wash?.classList.contains('is-active') ?? false,
          ancestorBtn: btn.classList.contains('active-ancestor'),
          ancestorRow: row.classList.contains('is-active-ancestor'),
          washAncestor: wash?.classList.contains('is-active-ancestor') ?? false,
          current: btn.getAttribute('aria-current'),
          hidden: row.hidden,
          rowBg: getComputedStyle(row).backgroundColor,
          btnBg: getComputedStyle(btn).backgroundColor,
          washes: washes.length,
          washChildren: wash?.childElementCount ?? -1,
          washBg: wash ? getComputedStyle(wash).backgroundColor : null,
          washAlpha: wash ? alpha(getComputedStyle(wash).backgroundColor) : -1,
          washCoversRow: wr ? Math.abs(wr.left - rr.left) < .5 && Math.abs(wr.right - rr.right) < .5
            && Math.abs(wr.top - rr.top) < .5 && Math.abs(wr.bottom - rr.bottom) < .5 : false,
        };
      });
    });

    // Active state lands on button AND row synchronously; exactly one wash.
    await page.evaluate(() => setActiveOutline(2, { instant: true }));
    await page.waitForTimeout(60);
    let state = await rows();
    assert.equal(state[2].btn, true, 'active button marked');
    assert.equal(state[2].current, 'location', 'aria-current preserved');
    assert.equal(state[2].row, true, 'active row carries explicit state');
    assert.deepEqual(state.map(r => r.row), [false, false, true, false, false], 'exactly one active row');
    const TRANSPARENT = 'rgba(0, 0, 0, 0)';
    state.forEach(row => {
      assert.equal(row.rowBg, TRANSPARENT, 'rows never paint the wash themselves');
      assert.equal(row.washes, 1, 'every row owns exactly one wash box');
      assert.equal(row.washChildren, 0, 'the wash is a leaf so it damages as one rectangle');
      assert.equal(row.washCoversRow, true, 'the wash spans the full row, never just the label');
      assert.equal(row.washActive, row.row, 'the wash mirrors the active row state directly');
      assert.equal(row.washAncestor, row.ancestorRow, 'the wash mirrors the ancestor row state directly');
    });
    assert.notEqual(state[2].washBg, TRANSPARENT, 'active row carries the full-row wash');
    assert.equal(state[2].washAlpha, 1, 'active wash is opaque: no semi-transparent layer repaint path');
    assert.equal(state[2].btnBg, TRANSPARENT, 'active label stays transparent: one unified wash, never doubled');

    // Moving active clears the previous row in the same paint (no double wash).
    await page.evaluate(() => setActiveOutline(4, { instant: true }));
    await page.waitForTimeout(60);
    state = await rows();
    assert.deepEqual(state.map(r => r.row), [false, false, false, false, true], 'previous row state clears atomically');
    assert.equal(state[2].btn, false, 'previous button clears too');
    assert.equal(state[2].washBg, TRANSPARENT, 'previous wash clears');

    // Collapse lifecycle: hidden true position marks the visible parent row.
    await page.evaluate(() => { toggleOutlineEntry(outlineEntries[2]); });
    await page.evaluate(() => setActiveOutline(3, { instant: true }));
    await page.waitForTimeout(60);
    state = await rows();
    assert.equal(state[3].hidden, true, 'child hides inside the collapsed parent');
    assert.equal(state[2].ancestorRow, true, 'collapsed parent row carries explicit ancestor state');
    assert.equal(state[2].ancestorBtn, true, 'ancestor button class preserved');
    assert.equal(state[2].washAncestor, true, 'ancestor wash leaf carries the state directly');
    assert.notEqual(state[2].washBg, TRANSPARENT, 'ancestor row keeps its faint wash');
    assert.equal(state[2].washAlpha, 1, 'ancestor wash is opaque too');
    await page.evaluate(() => { toggleOutlineEntry(outlineEntries[2], true); });
    await page.waitForTimeout(60);
    state = await rows();
    assert.equal(state[2].ancestorRow, false, 'expanding clears ancestor row state');
    assert.equal(state[2].washAncestor, false, 'expanding clears the wash leaf state');
    assert.equal(state[3].hidden, false, 'child visible again');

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
    console.log('PASS: outline washes are single opaque leaf boxes; state stays unified through moves, collapse and keyboard use.');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
