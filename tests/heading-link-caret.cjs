const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');
(async () => {
  const s = await openEditor('# Intro\n\n[Jump](#section)\n\n' + 'Earlier paragraph.\n\n'.repeat(45) + '## Section\n\nBody.\n');
  try {
    const { page } = s;
    await page.evaluate(() => { const a = document.createElement('a'); a.href = '#section'; followPreviewLink(a); });
    await page.keyboard.type('X');
    assert.match(await page.evaluate(() => current.content), /\n## XSection\n/);
    assert.equal(await page.locator('#preview h2').textContent(), 'XSection');
    await page.evaluate(() => {
      setDocumentMode('source');
      $('document-source').scrollTop = 0;
      const a = document.createElement('a');
      a.href = '#xsection';
      followPreviewLink(a);
    });
    const landing = await page.locator('#document-source').evaluate(input => ({
      focused: document.activeElement === input, top: input.scrollTop,
      caret: input.selectionStart, heading: input.value.indexOf('XSection')
    }));
    assert.equal(landing.focused, true);
    assert.equal(landing.caret, landing.heading, 'the Source link jump places the caret inside the heading');
    assert.ok(landing.top > 0, 'the Source link jump reveals a distant heading');
    assert.deepEqual(s.errors, []);
  } finally { await s.close(); }
  console.log('PASS: heading-link caret preserves heading markers when typing');
})().catch(e => { console.error(e); process.exitCode = 1; });
