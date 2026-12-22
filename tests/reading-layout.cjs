const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

const source = [
  'Last paragraph of the introduction.',
  '# How packets travel between networks and reach their final destination',
  'The first chapter starts with **physical addressing**.',
  '## Network models',
  'The next section starts here.',
  '### Comparing protocols',
  '| Name | Transport | Port | Connection | Example |\n|---|---|---|---|---|\n| DNS | UDP | 53 | None | Lookup |',
  ...Array.from({ length: 80 }, (_, i) => '## Topic ' + i + '\n\n' + 'Ordinary body text. '.repeat(20))
].join('\n\n');

(async () => {
  const session = await openEditor(source, { width: 1720, height: 850 });
  const { page } = session;
  try {
    const resize = async width => {
      await page.setViewportSize({ width, height: 850 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
    await page.evaluate(() => document.fonts.ready);
    for (const mode of ['edit', 'reading']) {
      await page.evaluate(mode => setDocumentMode(mode), mode);
      const metrics = await page.evaluate(() => {
        const get = selector => document.querySelector('#preview .ProseMirror > ' + selector);
        const heading = get('h1'), table = get('.tableWrapper').querySelector('table');
        const rect = node => node.getBoundingClientRect();
        return {
          before: rect(heading).top - rect(heading.previousElementSibling).bottom,
          after: rect(heading.nextElementSibling).top - rect(heading).bottom,
          weights: ['h1','h2','h3'].map(tag => Number(getComputedStyle(get(tag)).fontWeight)),
          tableGap: rect(table).top - rect(get('h3')).bottom,
          width: rect(get('p')).width, tableWidth: rect(table).width
        };
      });
      assert.ok(metrics.before > metrics.after && metrics.after < 22);
      const [h1, h2, h3] = metrics.weights;
      assert.ok(h1 > h2 && h2 > h3);
      assert.ok(metrics.tableGap > 0 && metrics.tableGap <= 32);
      assert.ok(metrics.tableWidth > metrics.width + 100, 'wide tables borrow spare pane width');
    }

    const width = selector => page.locator('#preview ' + selector).first().evaluate(el => el.offsetWidth);
    await page.evaluate(() => showReadingCompanion());
    await page.locator('#companion-preview table').first().waitFor();
    assert.equal(await width('.tableWrapper'), await width('p'), 'the table fits the narrower split pane');
    assert.equal(await page.evaluate(() => $('reader-scroll').scrollWidth <= $('reader-scroll').clientWidth), true);
    await page.evaluate(() => closeReadingCompanion());

    await page.evaluate(() => applyPreferenceRange('preference-width', 900));
    assert.equal(await width('p'), 900);
    await page.evaluate(() => setDocumentWidth(true, false));
    assert.ok(await width('p') < 1000 && await width('table') > 1200);
    assert.equal(await width('p'), await width('h1'), 'full-width headings align with prose');
    await page.evaluate(() => setDocumentWidth(false, false));
    await resize(1024);
    assert.ok(await width('p') > 640);
    assert.equal(await page.evaluate(() => $('reader-scroll').scrollWidth <= $('reader-scroll').clientWidth), true);
    await resize(1440);
    assert.equal(await page.locator('#outline').evaluate(el => el.offsetWidth), 300);

    await page.evaluate(() => $('preference-wrap-outline').click());
    const title = page.locator('#outline .outline-link').first();
    assert.ok(await title.evaluate(el => el.offsetHeight > 32 && el.offsetHeight <= 50));
    await page.locator('#outline-find-heading').click();
    assert.equal(await page.evaluate(() => commandScope), 'headings');
    await page.keyboard.press('Escape');
    await page.evaluate(() => {
      setOutline(false);
      const reader = $('reader-scroll');
      reader.scrollTop = (reader.scrollHeight - reader.clientHeight) / 2;
    });
    await page.waitForFunction(() => $('reading-progress').textContent === '50%' && $('reading-section').textContent.startsWith('Topic '));
    assert.match(await page.locator('#reading-time').textContent(), /min left$/);
    assert.equal(await page.locator('#reading-meter').isVisible(), true);
    await page.locator('#reading-section').click();
    assert.equal(await page.evaluate(() => commandScope), 'headings');
    await page.keyboard.press('Escape');
    // A probe near the left edge of a wide pane lands in the gutter.
    // Keep the visible section anchored across both discrete and live changes.
    const offsets = await page.evaluate(async () => {
      const target = $('preview').querySelectorAll('h2')[40];
      target.scrollIntoView({ block: 'start', behavior: 'instant' });
      const top = () => target.getBoundingClientRect().top;
      const results = [top()];
      applyReadingFont('serif', false);
      await document.fonts.ready;
      results.push(top());
      setTextSize(24, { persist: false });
      results.push(top());
      const slider = $('preference-width');
      slider.value = '580';
      slider.dispatchEvent(new Event('input'));
      await new Promise(requestAnimationFrame);
      slider.dispatchEvent(new Event('change'));
      results.push(top());
      setDocumentWidth(true, false);
      results.push(top());
      return results;
    });
    assert.ok(offsets.every(top => Math.abs(top - offsets[0]) < 3), 'section drift: ' + offsets);

    await page.evaluate(() => setDocumentMode('edit'));
    await page.waitForFunction(() => $('reading-meter').hidden && $('reading-time').textContent.endsWith('min read'));
    assert.equal(await page.evaluate(() => current.content), source);
    assert.deepEqual(session.errors, []);
    console.log('PASS: heading rhythm, content widths, responsive outline and reading status');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
