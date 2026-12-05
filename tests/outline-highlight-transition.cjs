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
    // The shared active indicator and per-row hover wash keep the same
    // geometry without painting either label control.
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
      const indicator = getComputedStyle(document.getElementById('outline-items'), '::before');
      return { active: info(rows[0]), hovered: info(rows[1]), indicatorBg: indicator.backgroundColor };
    });
    assert.equal(neighbor.active.rowBg, TRANSPARENT, 'the active row itself paints no background');
    assert.notEqual(neighbor.indicatorBg, TRANSPARENT, 'the shared indicator paints the active wash');
    assert.equal(neighbor.active.washBg, TRANSPARENT, 'the active row paints no independent wash');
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
               indicatorBg: getComputedStyle(document.getElementById('outline-items'), '::before').backgroundColor,
               rowLeft: Math.round(row.getBoundingClientRect().left) };
    });
    assert.equal(activeRow.washBg, TRANSPARENT, 'hovering the active row does not paint over its indicator');
    assert.equal(activeRow.indicatorBg, neighbor.indicatorBg, 'hovering the active row keeps its accent wash');
    assert.equal(activeRow.rowLeft, neighbor.active.rowLeft, 'active wash keeps full-row geometry while hovered');
    const duration = () => page.evaluate(() => getComputedStyle($('outline-items'), '::before').transitionDuration);
    await page.evaluate(() => setActiveOutline(0));
    assert.ok((await duration()).split(',').every(value => parseFloat(value) > 0), 'scroll-driven changes glide');
    await page.evaluate(() => setActiveOutline(1, { instant: true }));
    assert.ok((await duration()).split(',').every(value => parseFloat(value) === 0), 'explicit jumps snap');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(() => setActiveOutline(0));
    assert.ok((await duration()).split(',').every(value => parseFloat(value) === 0), 'reduced motion snaps');

  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
