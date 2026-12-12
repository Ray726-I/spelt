const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { openMarkdown } = require('./editor-test-actions.cjs');
const { openEditor } = require('./editor-browser.cjs');

const PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aao8AAAAASUVORK5CYII=';
const LOCAL_IMAGE_PLACEHOLDER = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIzMjAiIGhlaWdodD0iNDgiIHJvbGU9ImltZyIgYXJpYS1sYWJlbD0iSW1hZ2UgdW5hdmFpbGFibGUiPjxyZWN0IHdpZHRoPSIxMDAlIiBoZWlnaHQ9IjEwMCUiIGZpbGw9IiM4ODg4ODgxOCIgc3Ryb2tlPSIjODg4ODg4NjYiLz48dGV4dCB4PSI1MCUiIHk9IjUwJSIgZG9taW5hbnQtYmFzZWxpbmU9Im1pZGRsZSIgdGV4dC1hbmNob3I9Im1pZGRsZSIgZm9udC1mYW1pbHk9InNhbnMtc2VyaWYiIGZvbnQtc2l6ZT0iMTIiIGZpbGw9IiM4ODg4ODgiPkltYWdlIHVuYXZhaWxhYmxlPC90ZXh0Pjwvc3ZnPg==';
const OPEN_MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

(async () => {
  {
    const source = [
      '> [!abstract]- Collapsed',
      '> Outer body.',
      '> > [!success] Nested callout',
      '> > Inner body.',
      '',
      '> [!bug]+ Expanded',
      '> Default open.',
      '',
      ':::note[First fenced callout]',
      '**Bold body**.',
      ':::',
      '',
      '::: warning Second fenced callout',
      'Another body.',
      '',
      '```text',
      ':::',
      '```',
      '',
      'After the literal marker.',
      ':::',
      '',
      '!!! info "Indented callout"',
      '',
      '    - [ ] An indented task',
      '',
      'After the callouts.',
      '',
      '!!! custom Unrecognized type',
      '',
      '    Literal example stays visible.',
      ''
    ].join('\n');
    const session = await openEditor(source);
    try {
      const { page } = session;
      const preview = page.locator('#preview');
      const folds = preview.locator('details.markdown-alert');
      await folds.last().waitFor();
      assert.deepEqual(await folds.evaluateAll(nodes => nodes.map(details => details.open)), [false, true]);
      const nested = folds.first().locator('.markdown-alert-tip');
      assert.equal(await nested.isVisible(), false);
      await folds.first().locator('> summary').click();
      await nested.waitFor({ state: 'visible' });
      assert.equal(await nested.locator('.markdown-alert-title').textContent(), 'Nested callout');
      await folds.last().locator('> summary').focus();
      await page.keyboard.press('Enter');
      assert.equal(await folds.last().evaluate(details => details.open), false);
      const titles = preview.locator('.markdown-alert-title');
      await titles.filter({ hasText: 'Indented callout' }).waitFor();
      assert.deepEqual(await titles.allTextContents(), ['Collapsed', 'Nested callout', 'Expanded', 'First fenced callout', 'Second fenced callout', 'Indented callout']);
      assert.equal(await preview.locator('.markdown-alert strong').textContent(), 'Bold body');
      assert.equal(await preview.locator('.markdown-alert-warning pre code').textContent(), ':::\n');
      await preview.locator('.markdown-alert-warning').getByText('After the literal marker.').waitFor();
      assert.equal(await preview.getByText('After the callouts.').locator('..').evaluate(node => Boolean(node.closest('.markdown-alert'))), false);
      await preview.locator('.code-surface code').filter({ hasText: 'Literal example stays visible.' }).waitFor();
      assert.equal(await page.evaluate(() => current.content), source);
      await preview.getByRole('checkbox', { name: 'Toggle task' }).check();
      await page.waitForFunction(expected => current.content === expected, source.replace('[ ] An indented task', '[x] An indented task'));
      assert.deepEqual(session.errors, []);
    } finally {
      await session.close();
    }
  }

  {
    const source = [
      'Ordinary prose with &lt;kbd&gt;.',
      'Continues here.',
      '',
      '&lt;figure&gt;',
      '  &lt;img src=&quot;https://example.com/a.png&quot;&gt;',
      '    &lt;figcaption&gt;Café &amp;lt;tag&amp;gt; <b>literal</b>&lt;/figcaption&gt;',
      '&lt;/figure&gt;',
      ''
    ].join('\n');
    const expected = '<figure>\n  <img src="https://example.com/a.png">\n    <figcaption>Café &lt;tag&gt; <b>literal</b></figcaption>\n</figure>';
    const { page, browser, errors, requests } = await openEditor(source);
    try {
      const main = page.locator('#preview pre.escaped-html-example code');
      assert.equal(await main.textContent(), expected);
      assert.equal(await main.locator('*').count(), 0, 'all example markup stays literal');
      assert.equal(await page.locator('#preview p').first().innerText(), 'Ordinary prose with <kbd>. Continues here.');
      assert.equal(await page.evaluate(() => calls.filter(call => call.command === 'render_markdown').length), 0);

      await main.click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Edit Markdown', exact: true }).click();
      assert.ok((await page.locator('.folio-source-edit').textContent()).includes('\n  &lt;img'));
      await page.keyboard.press('Escape');
      await page.evaluate(() => setDocumentMode('reading'));
      assert.equal(await main.textContent(), expected);

      await page.evaluate(() => showReadingCompanion(current));
      const companion = page.locator('#companion-preview pre.escaped-html-example code');
      assert.equal(await companion.textContent(), expected);
      assert.equal(await page.evaluate(() => current.content), source);
      assert.deepEqual(errors, []);
      assert.deepEqual(requests, []);
    } finally {
      await browser.close();
    }
  }

  // 1. HTML block context editing & omitted-element notices + Inline HTML parity
  const htmlAndInlineSource = [
    '# Preview Audit',
    '',
    '<figure>',
    '  <svg width="100" height="40"><defs><rect width="100" height="40"/></defs></svg>',
    '  <figcaption>Figure 1</figcaption>',
    '</figure>',
    '',
    '<iframe src="https://example.com/embed"></iframe>',
    '',
    'Text with <abbr title="HyperText Markup Language">HTML</abbr>, <bdo dir="rtl">abc</bdo>, <img src="https://example.com/badge.png" alt="Badge" width="24" height="24">, and <span><img src="https://example.com/nested.png"></span>.',
    '',
    'After.',
    ''
  ].join('\n');

  {
    const session = await openEditor(htmlAndInlineSource);
    const { page, errors, requests } = session;
    try {
      await page.waitForSelector('#preview .extension-block[data-extension-kind="html"]');
      await page.waitForSelector('#preview .extension-notice:not([hidden])');

      const initial = await page.evaluate(() => {
        const blocks = [...document.querySelectorAll('#preview .extension-block[data-extension-kind="html"]')];
        const notices = blocks.map(b => ({
          previewText: b.querySelector('.extension-preview')?.textContent?.trim() || '',
          notice: b.querySelector('.extension-notice')?.textContent?.trim() || '',
          hasControls: Boolean(b.querySelector('.extension-actions,.extension-source'))
        }));
        const abbr = document.querySelector('#preview abbr');
        const bdo = document.querySelector('#preview bdo');
        const inlineImages = [...document.querySelectorAll('#preview .html-inline')];
        return {
          notices,
          abbrTitle: abbr?.getAttribute('title'),
          abbrDecor: abbr ? getComputedStyle(abbr).textDecorationLine : '',
          bdoDir: bdo?.getAttribute('dir'),
          inlineImageImgs: document.querySelectorAll('#preview .html-inline img').length,
          literalNested: inlineImages.map(el => el.textContent).find(t => t.includes('nested.png')) || '',
          hasLoadButton: inlineImages.some(el => el.querySelector('button')?.textContent === 'Load image')
        };
      });

      assert.equal(initial.notices.length, 2, 'both HTML blocks are recognized');
      assert.equal(initial.notices[0].previewText, 'Figure 1', 'figcaption remains rendered');
      assert.match(initial.notices[0].notice, /<svg>/, 'notice reports omitted <svg>');
      assert.doesNotMatch(initial.notices[0].notice, /<defs>|<rect>/, 'nested SVG child tags are not spammed');
      assert.ok(initial.notices.every(item => !item.hasControls && !/click source/i.test(item.notice)));
      assert.equal(initial.notices[1].previewText, '', 'iframe-only block skips generic Markdown block fallback');
      assert.match(initial.notices[1].notice, /<iframe>/, 'iframe block reports omitted <iframe>');

      assert.equal(initial.abbrTitle, 'HyperText Markup Language', 'abbr preserves title attribute');
      assert.match(initial.abbrDecor, /underline/, 'abbr[title] gets dotted underline cue');
      assert.equal(initial.bdoDir, 'rtl', 'bdo preserves dir attribute');
      assert.equal(initial.inlineImageImgs, 0, 'unconsented/nested inline images mount zero <img> tags');
      assert.ok(initial.literalNested.includes('<img src="https://example.com/nested.png">'), 'nested span+img stays literal source chip');
      assert.equal(initial.hasLoadButton, true, 'standalone remote inline img offers explicit Load image');
      assert.deepEqual(requests, [], 'no iframe or remote image network requests before consent');

      const firstBlock = page.locator('#preview .extension-block[data-extension-kind="html"]').first();
      await openMarkdown(firstBlock.locator('figcaption'));
      await page.locator('.folio-source-edit').waitFor({ state: 'visible' });
      assert.match(await page.locator('.folio-source-edit').textContent(), /<figcaption>Figure 1<\/figcaption>/);
      await page.keyboard.press('Escape');
      await page.locator('.folio-source-edit').waitFor({ state: 'hidden' });

      await page.evaluate(() => setDocumentMode('reading'));
      await firstBlock.locator('.extension-preview').waitFor();
      assert.equal(await page.locator('.extension-actions,.extension-source').count(), 0);

      // Explicit Load on standalone inline <img> respects consent and preserves dimensions & source
      await page.evaluate(png => {
        const original = window.__TAURI__.core.invoke;
        window.__TAURI__.core.invoke = (command, args) => {
          if (command === 'resolve_document_image' && args.remoteImages && args.destination === 'https://example.com/badge.png') {
            return Promise.resolve({ src: png });
          }
          return original(command, args);
        };
      }, PNG_1X1);
      await page.locator('#preview .html-inline-image button', { hasText: 'Load image' }).click();
      await page.waitForSelector('#preview .html-inline-image img');
      const inlineImg = await page.evaluate(() => {
        const img = document.querySelector('#preview .html-inline-image img');
        return {
          src: img?.getAttribute('src'),
          width: img?.getAttribute('width'),
          height: img?.getAttribute('height'),
          alt: img?.getAttribute('alt')
        };
      });
      assert.equal(inlineImg.src, PNG_1X1);
      assert.equal(inlineImg.width, '24');
      assert.equal(inlineImg.height, '24');
      assert.equal(inlineImg.alt, 'Badge');
      assert.equal(await page.evaluate(() => current.content), htmlAndInlineSource, 'loading inline image preserves document source');
      assert.deepEqual(errors, []);
    } finally { await session.close(); }
  }

  // 2. Actionable image failure reasons using real Rust editor-fixture (--base)
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'spelt-img-reasons-'));
  const docsDir = path.join(tempRoot, 'docs');
  fs.mkdirSync(docsDir);
  fs.writeFileSync(path.join(tempRoot, 'outside.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  fs.writeFileSync(path.join(docsDir, 'bitmap.bmp'), 'BM');
  const validPngBytes = Buffer.from(PNG_1X1.split(',')[1], 'base64');
  fs.writeFileSync(path.join(docsDir, 'ok.png'), validPngBytes);

  {
    const imageSource = [
      '![Missing Diagram](missing.png)',
      '',
      '![Outside Image](../outside.png)',
      '',
      '![Legacy Bitmap](bitmap.bmp)',
      '',
      '![Loaded Ok](ok.png)',
      ''
    ].join('\n');
    const session = await openEditor('Text.\n');
    const { page, errors } = session;
    const fixture = process.env.FOLIO_FIXTURE || path.resolve('target/debug/examples', process.platform === 'win32' ? 'editor-fixture.exe' : 'editor-fixture');
    await page.exposeFunction('resolveLocalWithBase', (destination, allowRemote, useBase) => {
      const scratchFile = path.join(tempRoot, 'dest.txt');
      fs.writeFileSync(scratchFile, destination);
      const flags = ['--resolve-image'];
      if (allowRemote) flags.push('--allow-remote');
      if (useBase) flags.push('--base', docsDir);
      return JSON.parse(execFileSync(fixture, [scratchFile, ...flags], { encoding: 'utf8' }));
    });
    try {
      await page.evaluate(src => {
        window.useDocBase = true;
        const orig = window.__TAURI__.core.invoke;
        window.__TAURI__.core.invoke = (cmd, args) => {
          if (cmd === 'resolve_document_image') {
            return window.resolveLocalWithBase(args.destination, Boolean(args.remoteImages), Boolean(window.useDocBase));
          }
          return orig(cmd, args);
        };
        editor.replaceContent(src);
      }, imageSource);
      await page.waitForFunction(() => document.querySelectorAll('#preview .image-widget .image-reason').length >= 3);
      await page.waitForSelector('#preview .image-widget img');

      const widgets = await page.evaluate(() =>
        [...document.querySelectorAll('#preview .image-widget')].map(el => ({
          caption: el.querySelector('.image-caption')?.textContent || '',
          reason: el.querySelector('.image-reason')?.textContent || '',
          hasImg: Boolean(el.querySelector('img'))
        }))
      );
      assert.equal(widgets[0].caption, 'Missing Diagram');
      assert.match(widgets[0].reason, /Local image file not found\./);
      assert.equal(widgets[0].hasImg, false, 'no generic SVG placeholder image for missing local image');

      assert.equal(widgets[1].caption, 'Outside Image');
      assert.match(widgets[1].reason, /Image is outside the document folder\./);

      assert.equal(widgets[2].caption, 'Legacy Bitmap');
      assert.match(widgets[2].reason, /Unsupported image format \(\.bmp\)/);

      assert.equal(widgets[3].caption, 'Loaded Ok');
      assert.equal(widgets[3].hasImg, true);

      // Unsaved doc reason check (fresh destination so editor imageCache doesn't hit ok.png)
      await page.evaluate(() => {
        window.useDocBase = false;
        editor.replaceContent('![Unsaved](unsaved.png)\n');
      });
      await page.waitForFunction(() => (document.querySelector('#preview .image-reason')?.textContent || '').includes('Save this document'));
      assert.equal(await page.locator('#preview .image-caption').textContent(), 'Unsaved');

      // 3. Reading Companion image zoom viewer (real image expands, placeholder does not)
      await page.evaluate(({ okPng, placeholder }) => {
        window.realRenderOriginal = window.realRender;
        window.realRender = async args => {
          if (args.companion) {
            return {
              html: `<p><img src="${okPng}" alt="Companion Photo"></p><p><img src="${placeholder}" alt="Unavailable"></p>`,
              blocks: [],
              namespacedIds: true
            };
          }
          return window.realRenderOriginal(args);
        };
        showReadingCompanion();
      }, { okPng: PNG_1X1, placeholder: LOCAL_IMAGE_PLACEHOLDER });
      await page.waitForSelector('#companion-preview .image-viewer-host img');
      const companionExpand = page.locator('#companion-preview .image-viewer-host img[data-zoomable]');
      await companionExpand.waitFor({ timeout: 5000 });
      assert.equal(await companionExpand.count(), 1, 'only the real companion image accepts zoom clicks, never the unavailable placeholder');
      await companionExpand.click();
      const dialog = page.getByRole('dialog', { name: 'Expanded image' });
      await dialog.waitFor({ state: 'visible' });
      assert.equal(await dialog.locator('img').getAttribute('alt'), 'Companion Photo');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      assert.deepEqual(errors, []);
    } finally {
      await session.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }

  // 4. Lazy CSV / TSV table preview
  const delimitedSource = [
    '# Data',
    '',
    '```csv',
    'Name,Role,Note',
    '"Ada, L.","Lead ""Core"" Dev",Active',
    '```',
    '',
    '```tsv',
    'Key\tValue',
    'alpha\t1',
    'beta\t2',
    '```',
    ''
  ].join('\n');

  {
    const session = await openEditor(delimitedSource);
    const { page, errors } = session;
    try {
      await page.waitForFunction(() => document.querySelectorAll('#preview .code-table-toggle').length === 2);
      assert.equal(await page.locator('#preview .code-table-preview table').count(), 0, 'zero table DOM built before clicking Table');

      const csvBlock = page.locator('#preview .code-container').nth(0);
      const tsvBlock = page.locator('#preview .code-container').nth(1);
      await csvBlock.locator('.code-table-toggle').click();
      await csvBlock.locator('.code-table-preview table').waitFor({ state: 'visible' });

      const csvCells = await csvBlock.locator('.code-table-preview th, .code-table-preview td').allTextContents();
      assert.deepEqual(csvCells, ['Name', 'Role', 'Note', 'Ada, L.', 'Lead "Core" Dev', 'Active']);
      assert.equal(await csvBlock.locator('.code-table-toggle').textContent(), 'Code');
      assert.equal(await page.evaluate(() => current.content), delimitedSource, 'opening table view leaves CSV source untouched');

      // Works in Read mode too (TSV block)
      await page.evaluate(() => setDocumentMode('reading'));
      await page.waitForFunction(() => document.documentElement.dataset.documentMode === 'reading');
      await tsvBlock.locator('.code-table-toggle').click();
      await tsvBlock.locator('.code-table-preview table').waitFor({ state: 'visible' });
      const tsvCells = await tsvBlock.locator('.code-table-preview th, .code-table-preview td').allTextContents();
      assert.deepEqual(tsvCells, ['Key', 'Value', 'alpha', '1', 'beta', '2']);

      // Toggle back to Code and test language change out of csv exits table view
      await page.evaluate(() => setDocumentMode('edit'));
      await page.waitForFunction(() => document.documentElement.dataset.documentMode === 'edit');
      await csvBlock.locator('.code-table-toggle').click();
      assert.equal(await csvBlock.locator('.code-table-preview').isVisible(), false);
      assert.equal(await csvBlock.locator('.code-surface').isVisible(), true);

      await csvBlock.locator('.code-table-toggle').click();
      await csvBlock.locator('.code-table-preview table').waitFor({ state: 'visible' });
      const fence = csvBlock.locator('.code-fence-info');
      await fence.fill('txt');
      await fence.press('Enter');
      await page.waitForFunction(() => {
        const block = document.querySelectorAll('#preview .code-container')[0];
        return block && block.dataset.language === 'txt' && !block.hasAttribute('data-table-view');
      });
      assert.equal(await csvBlock.locator('.code-table-toggle').isHidden(), true, 'changing fence off csv hides toggle and exits table view');
      assert.deepEqual(errors, []);
    } finally { await session.close(); }
  }

  // 5. Local attachment link handling (.pdf vs executable .sh vs .md)
  const linkSource = [
    'Paragraph one with [Spec PDF](docs/spec.pdf).',
    '',
    'Spacer line to keep controls clear of adjacent rows.',
    '',
    'Paragraph two with [Run Script](run.sh).',
    '',
    'Spacer line.',
    '',
    'Paragraph three with [Child Note](notes/child.md).',
    ''
  ].join('\n');

  {
    const session = await openEditor(linkSource);
    const { page, errors } = session;
    try {
      await page.evaluate(() => {
        window.attachmentCalls = [];
        window.openDocCalls = [];
        const orig = window.__TAURI__.core.invoke;
        window.__TAURI__.core.invoke = async (cmd, args) => {
          if (cmd === 'resolve_document_link') return `/tmp/workspace/${args.link}`;
          if (cmd === 'open_document_attachment') { window.attachmentCalls.push(args); return null; }
          if (cmd === 'open_document') { window.openDocCalls.push(args); return { path: args.path, name: 'child.md', content: '# Child\n', lineEnding: 'LF' }; }
          return orig(cmd, args);
        };
      });

      await page.locator('#preview a', { hasText: 'Spec PDF' }).click({ modifiers: [OPEN_MOD] });
      const confirmDialog = page.locator('#confirm-dialog');
      await confirmDialog.waitFor({ state: 'visible' });
      const pdfButtons = await confirmDialog.locator('button').allTextContents();
      assert.deepEqual(pdfButtons, ['Cancel', 'Reveal in folder', 'Open externally']);
      await confirmDialog.getByRole('button', { name: 'Open externally' }).click();
      await confirmDialog.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => window.attachmentCalls.length === 1);
      assert.deepEqual(await page.evaluate(() => window.attachmentCalls[0]), { documentId: undefined, link: 'docs/spec.pdf', reveal: false });
      assert.equal(await page.evaluate(() => window.openDocCalls.length), 0, 'non-markdown attachment does not go to open_document');

      await page.evaluate(() => setDocumentMode('reading'));
      await page.waitForFunction(() => document.documentElement.dataset.documentMode === 'reading');

      await page.locator('#preview a', { hasText: 'Run Script' }).click();
      await confirmDialog.waitFor({ state: 'visible' });
      const shButtons = await confirmDialog.locator('button').allTextContents();
      assert.deepEqual(shButtons, ['Cancel', 'Reveal in folder'], 'executable attachment does not offer Open externally');
      await confirmDialog.getByRole('button', { name: 'Reveal in folder' }).click();
      await confirmDialog.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => window.attachmentCalls.length === 2);
      assert.deepEqual(await page.evaluate(() => window.attachmentCalls[1]), { documentId: undefined, link: 'run.sh', reveal: true });

      await page.locator('#preview a', { hasText: 'Child Note' }).click();
      await page.waitForFunction(() => window.openDocCalls.length === 1);
      assert.equal(await page.evaluate(() => window.openDocCalls[0].path), '/tmp/workspace/notes/child.md');
      assert.deepEqual(errors, []);
    } finally { await session.close(); }
  }

  console.log('PASS: preview enhancements (HTML context editing/notices, inline parity, image reasons, companion viewer, CSV/TSV preview, attachments)');
})().catch(error => { console.error(error); process.exitCode = 1; });
