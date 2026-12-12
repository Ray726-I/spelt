const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

// Fenced code is still ordinary editable text. The rich presentation should
// layer the native highlighter's safe token spans behind that text instead of
// showing the block as a single colour. Mermaid remains a diagram host.
const source = [
  '# Code',
  '',
  '````markdown',
  'A shell example:',
  '',
  '```bash',
  'echo "Nested fences must not terminate early!"',
  '```',
  '````',
  '',
  '```js',
  'const answer = 42; // note',
  'console.log("hello");',
  '```',
  '',
  '```mermaid',
  'graph TD;',
  'A-->B;',
  '```',
  '',
  '```html',
  '<img src=x onerror="window.__xss = true">',
  '```',
  '',
  '```diff',
  '-old',
  '+new',
  ' context',
  '```',
  '',
  '```json',
  '{"key": "value", "n": 42, "yes": true}',
  '```',
  ''
].join('\n');

(async () => {
  const session = await openEditor(source);
  const { page, errors } = session;
  const text = () => page.evaluate(() => current.content);
  try {
    const js = page.locator('.code-container[data-language="js"]');
    await js.locator('.code-highlight span').first().waitFor();
    await page.waitForFunction(() => document.querySelector('.code-container[data-language="js"]')?.classList.contains('code-highlighted'));
    assert.ok(await js.locator('.code-highlight .keyword, .code-highlight .storage, .code-highlight .string, .code-highlight .comment, .code-highlight .constant').count() > 0,
      'JavaScript code should expose highlighter token spans');
    assert.equal(await js.locator('.code-surface code').innerText(), 'const answer = 42; // note\nconsole.log("hello");',
      'the editable code text must remain intact');
    assert.equal(await js.locator('.code-highlight code').innerText(), await js.locator('.code-surface code').innerText(),
      'the highlight layer must mirror the editable text exactly');

    const example = page.locator('.code-container[data-language="markdown"]');
    await example.locator('.code-highlight span').first().waitFor();
    const layer = example.locator('.code-highlight code');
    assert.equal(await layer.textContent(), 'A shell example:\n\n```bash\necho "Nested fences must not terminate early!"\n```');
    assert.equal(await layer.textContent(), await example.locator('.code-surface code').textContent());
    assert.equal(await layer.locator('.shell .support').count(), 1, 'Bash inside Markdown has shell tokens');
    assert.equal(await layer.evaluate(code => {
      const command = getComputedStyle(code.querySelector('.shell .support'));
      const string = getComputedStyle(code.querySelector('.shell .string'));
      return command.color !== string.color && command.fontFamily === getComputedStyle(code).fontFamily;
    }), true, 'the nested code uses monospace and distinguishes the command from the string');
    assert.equal(await text(), source);

    // Typing in the block still edits the document and refreshes the overlay.
    await js.locator('.code-surface code').click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('const extra = 1;');
    await page.waitForFunction(() => document.querySelector('.code-container[data-language="js"] .code-highlight')?.textContent.includes('const extra = 1;'));
    assert.ok((await text()).includes('const extra = 1;'), 'typing must round-trip to the Markdown source');

    // Markdown mode removed in the single-editor migration.

    // Mermaid keeps its diagram treatment and has no code highlight layer.
    const mermaid = page.locator('.code-container[data-language="mermaid"]');
    assert.equal(await mermaid.locator('.code-highlight').count(), 0);
    await mermaid.locator('svg').waitFor();

    // The HTML-like code is escaped text in both layers: no element, no handler.
    const html = page.locator('.code-container[data-language="html"]');
    await html.locator('.code-highlight span').first().waitFor();
    assert.equal(await page.locator('#preview img').count(), 0, 'code text must not create elements');
    assert.equal(await page.evaluate(() => window.__xss), undefined, 'code text must never execute');
    assert.ok((await html.locator('.code-highlight code').innerText()).includes('<img src=x onerror="window.__xss = true">'));

    const diff = page.locator('.code-container[data-language="diff"]');
    const json = page.locator('.code-container[data-language="json"]');
    await diff.locator('.code-highlight .markup.deleted').waitFor();
    await json.locator('.code-highlight .dictionary.key .string').first().waitFor();
    for (const theme of ['light', 'graphite']) {
      await page.evaluate(theme => document.documentElement.setAttribute('data-theme', theme), theme);
      const colors = await page.evaluate(() => {
        const color = selector => getComputedStyle(document.querySelector(selector)).color;
        const variable = name => { const el = document.createElement('span'); el.style.color = `var(${name})`; document.body.append(el); const result = getComputedStyle(el).color; el.remove(); return result; };
        return { deleted: color('.code-highlight .markup.deleted'), added: color('.code-highlight .markup.inserted'), key: color('.code-highlight .dictionary.key .string'), value: color('.code-highlight .dictionary.value .string'), number: color('.code-highlight .constant.numeric'), bool: color('.code-highlight .constant.language'), red: variable('--red'), green: variable('--green') };
      });
      assert.equal(colors.deleted, colors.red, `${theme}: deleted lines use the theme red`);
      assert.equal(colors.added, colors.green, `${theme}: added lines use the theme green`);
      assert.notEqual(colors.key, colors.value, `${theme}: JSON keys differ from string values`);
      assert.notEqual(colors.key, colors.number, `${theme}: JSON keys differ from numbers`);
      assert.notEqual(colors.key, colors.bool, `${theme}: JSON keys differ from booleans`);
    }

    const lifecycle = await page.evaluate(async () => {
      const mount = document.createElement('div');
      document.body.append(mount);
      const Observer = window.IntersectionObserver;
      const create = (content, options) => {
        // Make visibility deterministic so the test controls when timers start.
        window.IntersectionObserver = undefined;
        try {
          return window.FolioEditor.create({
            content, richParent: mount, onChange() {}, message() {}, remoteImages: () => false, ...options
          });
        } finally { window.IntersectionObserver = Observer; }
      };
      const fence = (language, text) => ['```' + language, text, '```', ''].join('\n');
      let rawCalls = 0, highlightCalls = 0, diagramText = '';
      const raw = create('<details>\n<summary>Old</summary>\nText\n</details>\n', {
        async renderExtension() { rawCalls++; return '<p>Rendered</p>'; }
      });
      raw.replaceContent('Replacement.');
      await Promise.resolve();
      raw.destroy();

      const fenced = create(fence('js', 'const answer = 42;'), {
        async highlightCode() { highlightCalls++; return '<span>const answer = 42;</span>'; }
      });
      fenced.suspend();
      await new Promise(resolve => setTimeout(resolve, 90));
      const parkedHighlightCalls = highlightCalls;
      fenced.resume();
      await fenced.preparePrint();
      const printedHighlight = mount.querySelector('.code-highlight code')?.textContent;
      fenced.destroy();

      const diagram = create(fence('mermaid', 'graph TD;\nA-->B;'), {
        themeRevision: () => 0,
        async renderDiagram(text) {
          diagramText = text;
          return { ok: true, sanitized: true, svg: '<svg><text>Diagram</text></svg>' };
        }
      });
      await diagram.preparePrint();
      diagram.replaceContent(fence('mermaid', 'graph TD;\nB-->C;'));
      await diagram.preparePrint();
      diagram.destroy();
      mount.remove();
      return { rawCalls, parkedHighlightCalls, printedHighlight, diagramText };
    });
    assert.deepEqual(lifecycle, {
      rawCalls: 0,
      parkedHighlightCalls: 0,
      printedHighlight: 'const answer = 42;',
      diagramText: 'graph TD;\nB-->C;'
    }, 'widget work respects disposal, parking, and print readiness');
    assert.deepEqual(errors, []);
    console.log('PASS: rich fenced code keeps editable source while showing safe native token highlighting; Mermaid is unaffected.');
  } catch (error) {
    console.error('PAGE ERRORS:', errors, 'URL:', page.url());
    console.error(await page.locator('#toast').textContent({ timeout: 1000 }).catch(() => 'App document is unavailable'));
    throw error;
  } finally {
    await session.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
