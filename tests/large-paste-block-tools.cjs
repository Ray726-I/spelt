const assert = require('node:assert/strict');
const fs = require('node:fs');
const { openEditor } = require('./editor-browser.cjs');

const payload = Array.from({ length: 100 }, (_, i) => [
  '# Section ' + i,
  'An ordinary paragraph with **bold** and *italic* text. '.repeat(9).trim(),
  'Results for this section.',
  '| Item | Score |\n| --- | --- |\n| Sample | ' + i + ' |',
  'The corresponding formula.',
  '\\[\nx^2 + y^2 = ' + i + '\n\\]',
  '```js\nconst result = ' + i + ';\n```'
].join('\n\n')).join('\n\n');

(async () => {
  const css = fs.readFileSync('ui/diagram-viewer.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /:has\(\s*\+(?:[^(){}>]|\([^(){}>]*\))*>/);
  assert.doesNotMatch(css, /:has\(\s*>\s*\.block-tools\s*\)/);

  const session = await openEditor('');
  const { page, errors } = session;
  try {
    const counts = await page.evaluate(text => {
      editor.selectRange(0, 0, true);
      const data = new DataTransfer();
      data.setData('text/plain', text);
      const original = document.createElement;
      // ProseMirror can reuse the empty editor’s initial paragraph.
      const existing = new Set(document.querySelectorAll('.ProseMirror p'));
      let created = 0;
      document.createElement = function (tag, ...args) {
        if (tag.toLowerCase() === 'p') created++;
        return original.call(this, tag, ...args);
      };
      try {
        document.activeElement.dispatchEvent(new ClipboardEvent('paste', {
          clipboardData: data, bubbles: true, cancelable: true
        }));
      } finally { delete document.createElement; }
      return { created, rendered: [...document.querySelectorAll('.ProseMirror p')].filter(p => !existing.has(p)).length };
    }, payload);
    assert.ok(await page.evaluate(text => current.content === text, payload), 'exact Markdown roundtrip');
    assert.equal(counts.created, counts.rendered, 'paste creates only rendered paragraphs');

    for (const selector of ['.tableWrapper', '.math-block', '.code-container']) {
      const hosts = page.locator('.ProseMirror ' + selector);
      await hosts.last().locator(':scope > .block-tools').waitFor({ state: 'attached', timeout: 4000 });
      assert.equal(await hosts.count(), 100, selector);
      assert.ok(await hosts.evaluateAll((nodes, flush) => nodes.every(node =>
        node.hasAttribute('data-block-tools') && node.hasAttribute('data-block-tools-flush') === flush
      ), selector !== '.code-container'), selector + ' tool markers');
    }
    const margin = selector => page.locator('.ProseMirror > p:has(+ ' + selector + ')').first().evaluate(p => {
      const style = getComputedStyle(p);
      return parseFloat(style.marginBottom) / parseFloat(style.fontSize);
    });
    const ordinary = await margin('p');
    for (const selector of ['.tableWrapper', '.math-block']) {
      const reduced = await margin(selector);
      assert.ok(Math.abs(reduced - 0.25) < 0.01 && reduced < ordinary / 2, selector + ' paragraph spacing');
    }
    await page.locator('.ProseMirror .math-block .diagram-expand').first().evaluate(button => button.click());
    const viewer = page.locator('#diagram-viewer[open]');
    await viewer.locator('.diagram-viewer-scaled > *').first().waitFor({ state: 'attached', timeout: 3000 });
    assert.equal(await viewer.locator('[data-block-tools], [data-block-tools-flush]').count(), 0);
    assert.deepEqual(errors, []);
    console.log(`PASS: ${payload.length} bytes of mixed Markdown, ${counts.created} paragraphs created and rendered, block tools, spacing and viewer cleanup.`);
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
