const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');
(async () => {
  const session = await openEditor('## First\n\nOne.\n\n## Second\n\nTwo.\n');
  const { page } = session;
  try {
    await page.waitForFunction(() => outlineEntries.length === 2);
    // Keep the scroll spy from re-asserting its own active heading while the
    // test drives the highlight by hand (a pending spy frame can otherwise
    // undo setActiveOutline and make the hover check see a non-active row).
    await page.evaluate(() => suppressOutlineFollow(3600000));
    await page.evaluate(() => setActiveOutline(0, { instant: true }));
    const next = page.locator('.outline-link').nth(1);
    await next.hover();
    await page.waitForTimeout(180);
    // Neighbouring active and hovered rows must share full-row geometry, and
    // both washes must live on the dedicated leaf box so the row itself never
    // repaints a background around the label control.
    const TRANSPARENT = 'rgba(0, 0, 0, 0)';
    const neighbor = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('.outline-row')];
      const info = row => {
        const btn = row.querySelector('.outline-link');
        const wash = row.querySelector('.outline-wash');
        const r = row.getBoundingClientRect();
        const b = btn.getBoundingClientRect();
        const w = wash.getBoundingClientRect();
        return {
          rowBg: getComputedStyle(row).backgroundColor,
          btnBg: getComputedStyle(btn).backgroundColor,
          washBg: getComputedStyle(wash).backgroundColor,
          rowLeft: Math.round(r.left),
          rowRight: Math.round(r.right),
          washLeft: Math.round(w.left),
          washRight: Math.round(w.right),
          btnLeft: Math.round(b.left),
        };
      };
      return { active: info(rows[0]), hovered: info(rows[1]) };
    });
    assert.equal(neighbor.active.rowBg, TRANSPARENT, 'the active row itself paints no background');
    assert.notEqual(neighbor.active.washBg, TRANSPARENT, 'active row carries the full-row wash on its leaf box');
    assert.equal(neighbor.active.btnBg, TRANSPARENT, 'active label stays transparent so the row reads as one block');
    assert.equal(neighbor.hovered.rowBg, TRANSPARENT, 'the hovered row itself paints no background');
    assert.notEqual(neighbor.hovered.washBg, TRANSPARENT, 'hovered neighbour must wash the full row, not just its label');
    assert.equal(neighbor.hovered.btnBg, TRANSPARENT, 'hovered label stays transparent because the leaf wash owns the colour');
    assert.equal(neighbor.hovered.rowLeft, neighbor.active.rowLeft, 'hover and active washes must share the same left edge');
    assert.equal(neighbor.hovered.washLeft, neighbor.hovered.rowLeft, 'hover wash starts at the row edge');
    assert.equal(neighbor.hovered.washRight, neighbor.hovered.rowRight, 'hover wash ends at the row edge');
    await page.evaluate(() => setActiveOutline(1, { instant: true }));
    await page.waitForTimeout(35);
    const background = await next.evaluate(el => getComputedStyle(el).backgroundColor);
    assert.equal(background, 'rgba(0, 0, 0, 0)', 'active row must not retain a fading, indented hover background');
    // Hovering the active row itself must keep the accent wash (active precedence).
    // WebKit resolves a fresh :hover state a frame or two after the class swap.
    await page.waitForTimeout(300);
    const activeRow = await next.evaluate(el => {
      const row = el.closest('.outline-row');
      return { washBg: getComputedStyle(row.querySelector('.outline-wash')).backgroundColor,
               rowLeft: Math.round(row.getBoundingClientRect().left) };
    });
    assert.equal(activeRow.washBg, neighbor.active.washBg, 'hovering the active row keeps its accent wash, not the hover grey');
    assert.equal(activeRow.rowLeft, neighbor.active.rowLeft, 'active wash keeps full-row geometry while hovered');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
