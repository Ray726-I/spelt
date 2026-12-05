'use strict';
const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');
const { openMarkdown } = require('./editor-test-actions.cjs');

const section13 = `## 13. HTML embedded in Markdown

<details>
  <summary>Click to expand additional information</summary>

  This section uses HTML details and summary elements.

  It contains a paragraph, **bold text**, and a nested list:

  - First item
  - Second item
  - Third item

</details>

<kbd>Ctrl</kbd> + <kbd>S</kbd> is a keyboard shortcut example.

<mark>Highlighted text</mark> can be used to test inline HTML styling.

<blockquote>
  <p>This is an HTML blockquote embedded inside a Markdown document.</p>
  <p>It contains two separate paragraphs.</p>
</blockquote>

<div align="center">
  <strong>Centered HTML content</strong>
  <p>This tests whether embedded HTML alignment is preserved.</p>
</div>

<details open>
  <summary>Initially open disclosure</summary>

  Open body content.

</details>

<details>
  <summary>See <a href="https://example.com/">linked docs</a> for more</summary>

  Link disclosure body.

</details>
`;

(async () => {
  const session = await openEditor(section13);
  try {
    const { page } = session;
    await page.waitForFunction(() => document.querySelectorAll('#preview .extension-preview details').length === 3);
    await page.evaluate(() => document.fonts.ready);

    // 1. No literal "Markdown block" fallback anywhere, and all three <details> keep their bodies.
    const initial = await page.evaluate(() => {
      const preview = document.querySelector('#preview');
      const details = [...preview.querySelectorAll('.extension-preview details')];
      const firstBody = [...details[0].querySelectorAll('p')].find(p => p.textContent.includes('This section uses HTML details'));
      const firstSummary = details[0].querySelector('summary');
      const divCenter = preview.querySelector('div[align="center"]');
      return {
        hasMarkdownBlockText: preview.textContent.includes('Markdown block'),
        detailsCount: details.length,
        openStates: details.map(el => el.open),
        firstExtensionChildCount: details[0].closest('.extension-block')?.querySelectorAll('li').length ?? 0,
        firstBodyVisible: firstBody?.checkVisibility?.() ?? (firstBody?.getBoundingClientRect().height > 0),
        firstDetailsHeight: details[0].getBoundingClientRect().height,
        firstSummaryHeight: firstSummary?.getBoundingClientRect().height ?? 0,
        summaryEditable: firstSummary?.isContentEditable,
        summaryCursor: firstSummary ? getComputedStyle(firstSummary).cursor : '',
        divTextAlign: divCenter ? getComputedStyle(divCenter).textAlign : ''
      };
    });
    assert.equal(initial.hasMarkdownBlockText, false, 'no stray "Markdown block" fallback text');
    assert.equal(initial.detailsCount, 3);
    assert.deepEqual(initial.openStates, [false, true, false], 'first and third start collapsed, second starts open');
    assert.equal(initial.firstExtensionChildCount, 3, 'nested list items live inside the single details block');
    assert.equal(initial.firstBodyVisible, false, 'collapsed details body is hidden');
    assert.ok(initial.firstDetailsHeight < initial.firstSummaryHeight + 40, 'collapsed details matches summary height');
    assert.equal(initial.summaryEditable, false, 'summary must not accept an editable text caret');
    assert.equal(initial.summaryCursor, 'pointer', 'summary uses pointer cursor');
    assert.equal(initial.divTextAlign, 'center', 'div[align="center"] renders centered');

    // 2. Edit mode: click toggles open and closed, double-click leaves no selection, Enter/Space toggle.
    const firstSummary = page.locator('#preview .extension-preview details').first().locator('summary');
    await firstSummary.click();
    await page.waitForFunction(() => document.querySelector('#preview .extension-preview details').open === true);
    const expanded = await page.evaluate(() => {
      const details = document.querySelector('#preview .extension-preview details');
      const body = [...details.querySelectorAll('p')].find(p => p.textContent.includes('This section uses HTML details'));
      return {
        bodyVisible: body?.checkVisibility?.() ?? (body?.getBoundingClientRect().height > 0),
        detailsHeight: details.getBoundingClientRect().height,
        hasBold: details.querySelector('strong')?.textContent === 'bold text',
        listItems: [...details.querySelectorAll('li')].map(li => li.textContent)
      };
    });
    assert.equal(expanded.bodyVisible, true, 'expanded details body becomes visible');
    assert.ok(expanded.detailsHeight > initial.firstDetailsHeight + 80, 'expanded details grows to show body');
    assert.equal(expanded.hasBold, true);
    assert.deepEqual(expanded.listItems, ['First item', 'Second item', 'Third item']);
    assert.equal(await page.evaluate(() => current.content), section13, 'toggling does not mutate Markdown');

    await firstSummary.click();
    await page.waitForFunction(() => document.querySelector('#preview .extension-preview details').open === false);

    // Rapid double-click toggles twice and leaves no text selection on summary.
    const box = await firstSummary.boundingBox();
    await page.mouse.dblclick(box.x + 24, box.y + box.height / 2);
    assert.equal(await page.evaluate(() => window.getSelection().toString()), '', 'double-click on summary does not select text');
    // Collapse again if left open.
    if (await page.evaluate(() => document.querySelector('#preview .extension-preview details').open)) {
      await firstSummary.click();
    }

    // Keyboard Enter & Space on focused summary.
    await firstSummary.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('#preview .extension-preview details').open === true);
    await page.keyboard.press('Space');
    await page.waitForFunction(() => document.querySelector('#preview .extension-preview details').open === false);
    assert.equal(await page.evaluate(() => current.content), section13, 'keyboard toggling leaves Markdown untouched');

    // 3. Link inside <summary> triggers link handling without toggling <details>.
    const thirdDetails = page.locator('#preview .extension-preview details').nth(2);
    const summaryLink = thirdDetails.locator('summary a[href]');
    await summaryLink.click();
    await page.waitForTimeout(250);
    assert.equal(await thirdDetails.evaluate(el => el.open), false, 'clicking link in summary does not toggle details');
    assert.ok(await page.locator('.folio-link-popover').isVisible(), 'link popover opens for link inside summary');
    await page.keyboard.press('Escape');

    // 4. Reading mode: click & keyboard toggle <details> cleanly.
    await page.evaluate(() => setDocumentMode('reading'));
    await page.waitForFunction(() => root.dataset.documentMode === 'reading');
    await firstSummary.click();
    await page.waitForFunction(() => document.querySelector('#preview .extension-preview details').open === true);
    await firstSummary.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('#preview .extension-preview details').open === false);
    await page.evaluate(() => setDocumentMode('edit'));
    await page.waitForFunction(() => root.dataset.documentMode === 'edit');

    // 5. Drag-selection across <details> copies the complete <details>...</details> Markdown source.
    await page.evaluate(() => {
      window.copiedPayloads = [];
      document.addEventListener('copy', event => {
        window.copiedPayloads.push(event.clipboardData ? event.clipboardData.getData('text/plain') : '');
      });
    });
    const dragPoints = await page.evaluate(() => {
      const heading = document.querySelector('#preview h2');
      const kbd = document.querySelector('#preview kbd');
      const start = heading.getBoundingClientRect();
      const end = kbd.getBoundingClientRect();
      return {
        from: [start.left + 4, start.top + start.height / 2],
        to: [end.right + 4, end.top + end.height / 2]
      };
    });
    await page.mouse.move(dragPoints.from[0], dragPoints.from[1]);
    await page.mouse.down();
    await page.mouse.move(dragPoints.to[0], dragPoints.to[1], { steps: 10 });
    await page.mouse.up();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+c' : 'Control+c');
    await page.waitForTimeout(150);
    const copied = await page.evaluate(() => window.copiedPayloads.at(-1) || '');
    assert.ok(copied.includes('<details>') && copied.includes('</details>'), `drag copy across details includes complete block, got: ${JSON.stringify(copied)}`);
    assert.equal(await page.evaluate(() => current.content), section13, 'drag copy never mutates source');
    await page.evaluate(() => window.getSelection().removeAllRanges());

    // 6. Right-click Edit Markdown on <summary> opens one source card with the full <details>...</details> block.
    await openMarkdown(firstSummary);
    const sourceCard = page.locator('.folio-source-edit');
    await sourceCard.waitFor({ state: 'visible' });
    const cardText = await sourceCard.textContent();
    assert.ok(cardText.includes('<details>') && cardText.includes('Third item') && cardText.includes('</details>'), 'source card carries the full details block');
    await sourceCard.evaluate(el => window.getSelection().selectAllChildren(el));
    await page.evaluate(() => editor.captureSelection());
    await page.waitForFunction(() => { const s = editor.getSelection(); return s.anchor !== s.head; });
    await page.keyboard.insertText('<details>\n  <summary>Updated</summary>\n\n  Replaced.\n\n</details>');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => current.content.includes('<summary>Updated</summary>'));
    assert.equal(await page.evaluate(() => current.content.includes('Third item')), false);
    await page.keyboard.press('Control+z');
    await page.waitForFunction(expected => current.content === expected, section13);

    assert.deepEqual(session.errors, []);
    console.log('PASS: Section 13 details disclosures, alignment, Edit/Reading interaction, source reveal, and drag copy work seamlessly.');
  } finally {
    await session.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
