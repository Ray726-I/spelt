const assert = require('node:assert/strict');
const path = require('node:path');
const { openEditor } = require('./editor-browser.cjs');

(async () => {
  const source = '# Diagram\n\n```mermaid\ngraph TD;\nA-->B;\n```\n';
  const session = await openEditor(source);
  const { page } = session;
  try {
    const host = page.locator('#preview .mermaid-host');
    const expand = host.locator('svg[data-zoomable]');
    await host.locator('svg').waitFor();
    assert.equal(await host.locator('.diagram-expand').count(), 1, 'graph syntax gets a flowchart expand action');
    await expand.waitFor({ timeout: 2000 });
    assert.equal(await expand.evaluate(node => getComputedStyle(node).cursor), 'zoom-in');
    assert.equal(await expand.getAttribute('role'), 'button');
    await expand.focus();
    assert.equal(await expand.evaluate(node => getComputedStyle(node).outlineStyle), 'solid');
    await expand.click({ modifiers: ['Shift'] });
    assert.equal(await page.locator('dialog.diagram-viewer[open]').count(), 0, 'modified clicks stay with the editor');

    // The editor deliberately retains an old SVG during a pending re-render.
    // Only the successful current projection may be expanded.
    await host.evaluate(node => { node.dataset.diagramState = 'rendering'; });
    await expand.waitFor({ state: 'detached' });
    await host.evaluate(node => { node.dataset.diagramState = 'error'; });
    assert.equal(await expand.count(), 0, 'failed diagrams have no zoom target');
    assert.equal(await host.locator('.diagram-expand').count(), 0, 'failed diagrams have no expand action');
    await host.evaluate(node => { node.dataset.diagramState = 'rendered'; });
    await expand.waitFor();
    await host.locator('svg').evaluate(svg => {
      svg.setAttribute('viewBox', '0 0 2400 1000');
      svg.setAttribute('id', 'test-diagram');
      svg.setAttribute('aria-labelledby', 'diagram-title');
      svg.innerHTML = '<title id="diagram-title">Example flow</title><style>#test-diagram text { fill:currentColor; }</style><defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor"/></marker></defs><rect x="100" y="300" width="700" height="300" rx="30" fill="none" stroke="currentColor" stroke-width="8"/><rect x="1600" y="300" width="700" height="300" rx="30" fill="none" stroke="currentColor" stroke-width="8"/><path d="M 800 450 H 1580" stroke="currentColor" stroke-width="8" marker-end="url(#arrow)"/><text x="260" y="480" font-size="96">diagram</text>';
    });

    // Create an undo entry before opening: viewer actions must not consume or
    // create editor history, even while the editor DOM observer is running.
    await page.evaluate(() => { editor.selectRange(0); editor.focus(); });
    await page.keyboard.type('X');
    const before = await page.evaluate(() => current.content);
    const renders = await page.evaluate(() => calls.filter(call => call.command === 'mermaid_render_request').length);
    await expand.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Expanded diagram', exact: true });
    await dialog.waitFor();
    assert.equal(await dialog.getAttribute('aria-modal'), 'true');
    assert.equal(await dialog.locator('svg text').textContent(), 'diagram', 'viewer reuses the rendered projection');
    assert.notEqual(await dialog.locator('svg').getAttribute('id'), 'test-diagram', 'cloned SVG ids do not collide');
    assert.equal(await dialog.locator('svg').evaluate(svg => svg.getAttribute('aria-labelledby') === svg.querySelector('title').id), true, 'accessible name references follow the cloned IDs');
    assert.equal(await dialog.locator('path[marker-end]').evaluate(node => node.getAttribute('marker-end') === `url(#${node.closest('svg').querySelector('marker').id})`), true, 'SVG fragment references follow cloned IDs');
    assert.equal(await dialog.getByRole('button', { name: 'Close diagram' }).evaluate(node => node === document.activeElement), true);
    assert.equal(await dialog.getByRole('button', { name: 'Close diagram' }).evaluate(node => getComputedStyle(node).outlineStyle), 'solid', 'the viewer close button draws a visible focus ring');
    assert.notEqual(await dialog.getByRole('button', { name: 'Close diagram' }).evaluate(node => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)', 'the focused viewer button keeps a quiet fill');
    assert.equal(await page.evaluate(() => calls.filter(call => call.command === 'mermaid_render_request').length), renders, 'opening does not render again');
    const viewport = dialog.getByRole('region', { name: 'Diagram. Use arrow keys to scroll.' });
    assert.equal(await dialog.locator('.diagram-viewer-zoom').textContent(), '100%', 'large diagrams open at a readable size');
    await dialog.getByRole('button', { name: 'Fit diagram' }).click();
    assert.ok(await viewport.evaluate(node => node.scrollWidth <= node.clientWidth + 1 && node.scrollHeight <= node.clientHeight + 1), 'Fit keeps the diagram within the viewport');
    if (process.env.FOLIO_DIAGRAM_SCREENSHOT) await page.screenshot({ path: `${process.env.FOLIO_DIAGRAM_SCREENSHOT}.light.png` });
    await dialog.getByRole('button', { name: 'Actual size' }).click();
    assert.ok(await viewport.evaluate(node => node.scrollWidth > node.clientWidth), 'actual size allows scrolling a large diagram');
    await viewport.focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => document.querySelector('.diagram-viewer-viewport').scrollLeft > 0);
    const actualWidth = await dialog.locator('svg').evaluate(node => node.getBoundingClientRect().width);
    await dialog.getByRole('button', { name: 'Zoom in' }).click();
    assert.ok(await dialog.locator('svg').evaluate(node => node.getBoundingClientRect().width) > actualWidth, 'zoom changes the diagram scale');
    await dialog.getByRole('button', { name: 'Fit diagram' }).click();
    assert.ok(await viewport.evaluate(node => node.scrollWidth <= node.clientWidth + 1), 'Fit restores the overview');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await expand.evaluate(node => node === document.activeElement), true, 'Escape restores focus to the invoking action');
    assert.equal(await page.evaluate(() => current.content), before, 'viewer interactions leave Markdown unchanged');
    await expand.click();
    await dialog.waitFor();
    await dialog.getByRole('button', { name: 'Fit diagram' }).click();
    await dialog.locator('svg').click();
    assert.ok(await dialog.isVisible(), 'clicking the artwork keeps the viewer open');
    const box = await viewport.boundingBox();
    const art = await dialog.locator('svg').boundingBox();
    await page.mouse.move(art.x + 55, art.y + 55); await page.mouse.down();
    await page.mouse.move(box.x + 5, box.y + 5, { steps: 8 }); await page.mouse.up();
    assert.ok(await dialog.isVisible(), 'a drag off the artwork does not dismiss it');
    await page.mouse.click(box.x + 5, box.y + 5);
    await dialog.waitFor({ state: 'hidden', timeout: 2000 });
    await expand.click();
    await dialog.waitFor();
    await page.mouse.click(1, 1);
    await dialog.waitFor({ state: 'hidden' });
    // Native dialog.close() hides the panel before its queued close handler
    // clears the clone and restores focus to the originating artwork.
    await page.waitForFunction(() => !document.querySelector('.diagram-viewer svg'));
    assert.equal(await expand.evaluate(node => node === document.activeElement), true, 'backdrop dismissal restores opener focus');
    assert.equal(await page.evaluate(() => current.content), before, 'backdrop dismissal preserves the document');

    await page.evaluate(() => runAppAction('undo'));
    await page.waitForFunction(expected => current.content === expected, source);
    assert.equal(await page.evaluate(() => current.content), source, 'viewer interactions preserve the prior undo entry');

    // Native dialog focus containment, narrow themes, and file replacement.
    await expand.click();
    await dialog.waitFor();
    await page.setViewportSize({ width: 500, height: 700 });
    await page.evaluate(() => document.documentElement.dataset.theme = 'graphite');
    await viewport.focus();
    await page.keyboard.press('Tab');
    assert.equal(await dialog.getByRole('button', { name: 'Fit diagram' }).evaluate(node => node === document.activeElement), true, 'keyboard traversal wraps inside the native modal');
    assert.ok(await dialog.evaluate(node => node.getBoundingClientRect().width <= innerWidth), 'dialog fits a narrow window');
    if (process.env.FOLIO_DIAGRAM_SCREENSHOT) await page.screenshot({ path: process.env.FOLIO_DIAGRAM_SCREENSHOT });
    await page.evaluate(() => { window.documentSource = '# Another file\n'; return requestOpenLocation('/tmp/other.md'); });
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await dialog.locator('svg').count(), 0, 'switching files clears the cloned diagram');
    assert.deepEqual(session.errors, []);
    assert.deepEqual(session.requests, [], 'viewer makes no network requests');

    // The non-editor preview path has no diagram-state attribute. It uses
    // the same sanitized SVG host, and touch still exposes a usable action.
    const touchPage = await session.browser.newPage({ hasTouch: true, viewport: { width: 375, height: 700 } });
    await touchPage.setContent('<article id="preview" class="markdown" style="width:100%;box-sizing:border-box"><div class="mermaid-host"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><text x="10" y="50">Preview diagram</text></svg></div></article>');
    await touchPage.addStyleTag({ path: path.resolve('ui/styles.css') });
    await touchPage.addStyleTag({ path: path.resolve('ui/diagram-viewer.css') });
    await touchPage.addScriptTag({ path: path.resolve('ui/diagram-viewer.js') });
    assert.equal(await touchPage.evaluate(() => matchMedia('(pointer:coarse)').matches), true);
    const touchExpand = touchPage.getByRole('button', { name: 'Expand diagram' });
    assert.equal(await touchExpand.evaluate(node => getComputedStyle(node).opacity), '1', 'touch exposes the action without hover');
    assert.ok(await touchExpand.evaluate(node => node.getBoundingClientRect().width >= 44 && node.getBoundingClientRect().height >= 44), 'Expand has a 44px touch target');
    await touchExpand.tap();
    const touchDialog = touchPage.getByRole('dialog', { name: 'Expanded diagram' });
    await touchDialog.waitFor();
    assert.equal(await touchDialog.locator('svg text').textContent(), 'Preview diagram');
    assert.ok(await touchDialog.getByRole('button').evaluateAll(nodes => nodes.every(node => node.offsetWidth >= 44 && node.offsetHeight >= 44)), 'all viewer controls have 44px touch targets');
    await touchDialog.getByRole('button', { name: 'Close diagram' }).tap();
    await touchDialog.waitFor({ state: 'hidden' });
    await touchExpand.tap();
    await touchDialog.waitFor();
    await touchPage.touchscreen.tap(1, 1);
    await touchDialog.waitFor({ state: 'hidden' });
    await touchPage.waitForFunction(() => !document.querySelector('.diagram-viewer svg'));
    assert.equal(await touchExpand.evaluate(node => node === document.activeElement), true, 'touch backdrop dismissal restores focus');
    const cloneCost = await touchPage.evaluate(async () => {
      const svg = document.querySelector('.mermaid-host svg');
      // A legitimate ID can equal a hex color; only references to the ID may
      // change. Thousands of IDs should still open without blocking the UI.
      svg.innerHTML = '<defs><linearGradient id="fff"><stop stop-color="#fff"/></linearGradient></defs><style>#fff { color:#fff; } @media screen { #fff { stroke:#fff; } }</style><rect id="colored" fill="#fff" style="stroke:#fff;fill:url(#fff)"/>';
      const nodes = document.createDocumentFragment();
      for (let index = 0; index < 2000; index++) {
        const node = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        node.id = `many-${index}`; node.setAttribute('fill', '#fff');
        nodes.append(node);
      }
      svg.append(nodes);
      const viewer = document.querySelector('.diagram-viewer');
      const activate = () => svg.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      const start = performance.now();
      activate();
      const closed = new Promise(resolve => viewer.addEventListener('close', resolve, { once: true }));
      viewer.close(); activate();
      await closed; // Flush the old native close event after the new open.
      return performance.now() - start;
    });
    const clonedColor = touchDialog.locator('rect[id$="-colored"]');
    assert.equal(await clonedColor.getAttribute('fill'), '#fff', 'hex color values are not fragment references');
    assert.match(await clonedColor.getAttribute('style'), /stroke:\s*#fff/, 'inline color values are preserved');
    const css = await touchDialog.locator('svg style').textContent();
    assert.match(css, /#folio-expanded-\d+-fff\s*\{\s*color:#fff/, 'CSS selectors change while declaration colors stay intact');
    assert.match(css, /@media screen\s*\{\s*#folio-expanded-\d+-fff\s*\{\s*stroke:#fff/, 'nested selectors keep their colors');
    assert.ok(cloneCost < 2000, `opening a 2000-ID diagram should remain responsive (took ${Math.round(cloneCost)}ms)`);
    await touchDialog.getByRole('button', { name: 'Close diagram' }).tap();
    await touchPage.waitForFunction(() => !document.querySelector('.diagram-viewer svg') && document.activeElement.matches('[data-zoomable]'));
    await touchPage.close();

    // Regression: clicking a scrolled-down Mermaid SVG while the editor caret
    // sits higher up must not jump #reader-scroll, add .code-editing to
    // .mermaid-host, or redundantly rewrite data-block-tools attributes, and
    // must restore focus to the invoking SVG on both Escape and backdrop close.
    const filler = Array.from({ length: 45 }, (_, i) => `Filler paragraph ${i + 1}: ` + 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(4)).join('\n\n');
    const scrollSource = `# Top Section\n\n| Col A | Col B |\n| --- | --- |\n| Caret Anchor | Value |\n\n${filler}\n\n## Diagram Section\n\n\`\`\`mermaid\ngraph TD;\nA-->B;\n\`\`\`\n\n${filler.slice(0, 1200)}\n`;
    const scrollSession = await openEditor(scrollSource);
    try {
      const sp = scrollSession.page;
      const scrollHost = sp.locator('#preview .mermaid-host');
      await scrollHost.evaluate(node => node.scrollIntoView({ block: 'center' }));
      await scrollHost.locator('svg[data-zoomable]').waitFor({ timeout: 3000 });
      const scrollSvg = scrollHost.locator('svg[data-zoomable]');
      await sp.evaluate(() => document.fonts.ready);
      await sp.evaluate(() => {
        window.__zoomRegLog = { codeEditing: 0, blockTools: 0 };
        const scroller = document.getElementById('reader-scroll');
        window.__zoomRegObs = new MutationObserver(mutations => {
          for (const m of mutations) {
            if (m.type !== 'attributes') continue;
            if (m.attributeName === 'class' && m.target.matches?.('.mermaid-host')) {
              const prev = new Set((m.oldValue || '').split(/\s+/).filter(Boolean));
              const next = new Set((m.target.getAttribute('class') || '').split(/\s+/).filter(Boolean));
              if (!prev.has('code-editing') && next.has('code-editing')) window.__zoomRegLog.codeEditing++;
            }
            if (m.attributeName === 'data-block-tools' || m.attributeName === 'data-block-tools-flush') {
              window.__zoomRegLog.blockTools++;
            }
          }
        });
        window.__zoomRegObs.observe(scroller, {
          subtree: true, attributes: true, attributeOldValue: true,
          attributeFilter: ['class', 'data-block-tools', 'data-block-tools-flush'],
        });
      });
      for (const dismiss of ['escape', 'backdrop']) {
        const caretScroll = await sp.evaluate(() => {
          const cell = document.querySelector('#preview td');
          cell.scrollIntoView({ block: 'center' });
          const range = document.createRange();
          range.setStart(cell.firstChild, 0); range.collapse(true);
          const sel = window.getSelection();
          sel.removeAllRanges(); sel.addRange(range);
          document.querySelector('#preview .ProseMirror').focus({ preventScroll: true });
          return document.getElementById('reader-scroll').scrollTop;
        });
        const baseline = await scrollHost.evaluate(node => {
          node.scrollIntoView({ block: 'center' });
          return document.getElementById('reader-scroll').scrollTop;
        });
        assert.ok(baseline > caretScroll + 500, `expected scrolled distance (${baseline} vs ${caretScroll})`);
        await sp.evaluate(() => { window.__zoomRegLog = { codeEditing: 0, blockTools: 0 }; });
        await scrollSvg.click();
        const scrollDialog = sp.getByRole('dialog', { name: 'Expanded diagram', exact: true });
        await scrollDialog.waitFor();
        assert.equal(await sp.evaluate(() => document.getElementById('reader-scroll').scrollTop), baseline, `${dismiss}: scrollTop unchanged on open`);
        assert.equal(await scrollHost.evaluate(node => node.classList.contains('code-editing')), false, `${dismiss}: .mermaid-host never gets .code-editing on open`);
        if (dismiss === 'escape') await sp.keyboard.press('Escape');
        else await sp.mouse.click(1, 1);
        await scrollDialog.waitFor({ state: 'hidden' });
        await sp.waitForFunction(() => !document.querySelector('.diagram-viewer svg'));
        assert.equal(await sp.evaluate(() => document.getElementById('reader-scroll').scrollTop), baseline, `${dismiss}: scrollTop unchanged on close`);
        await sp.waitForTimeout(150);
        const after = await sp.evaluate(() => ({
          scrollTop: document.getElementById('reader-scroll').scrollTop,
          codeEditingClass: Boolean(document.querySelector('#preview .mermaid-host.code-editing')),
          log: window.__zoomRegLog,
        }));
        assert.equal(after.scrollTop, baseline, `${dismiss}: scrollTop unchanged 150ms after close`);
        assert.equal(after.codeEditingClass, false, `${dismiss}: .mermaid-host does not have .code-editing after close`);
        assert.equal(after.log.codeEditing, 0, `${dismiss}: .mermaid-host never gained .code-editing`);
        assert.equal(after.log.blockTools, 0, `${dismiss}: data-block-tools attributes not redundantly rewritten`);
        assert.equal(await scrollSvg.evaluate(node => node === document.activeElement), true, `${dismiss}: focus returns to invoking SVG`);
      }
      assert.deepEqual(scrollSession.errors, []);
    } finally { await scrollSession.close(); }
    console.log('PASS: rendered diagram expansion, fit/zoom/scroll, keyboard focus, undo preservation, and file-switch cleanup.');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
