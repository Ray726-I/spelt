'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const esbuild = require('esbuild');

const outfile = path.resolve('target/editor-html-containers.cjs');
esbuild.buildSync({
  stdin: {
    contents: `
      export { parseSource, updateSource } from './ui/editor/model.js';
      export { trySourceEdit, trySourceCardEdit } from './ui/editor/source-edits.js';
    `,
    resolveDir: process.cwd(),
    sourcefile: 'html-containers-test.js'
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile,
  logLevel: 'silent'
});

const { parseSource, updateSource, trySourceEdit, trySourceCardEdit } = require(outfile);

// 1. Multi-block <details> with blank lines, paragraph, bold, and list merges into one exact raw_block.
{
  const source = [
    '## 13. HTML embedded in Markdown',
    '',
    '<details>',
    '  <summary>Click to expand additional information</summary>',
    '',
    '  This section uses HTML details and summary elements.',
    '',
    '  It contains a paragraph, **bold text**, and a nested list:',
    '',
    '  - First item',
    '  - Second item',
    '  - Third item',
    '',
    '</details>',
    '',
    'After.',
    ''
  ].join('\n');
  const model = parseSource(source);
  assert.deepEqual(
    model.doc.content.content.map(node => node.type.name),
    ['heading', 'raw_block', 'paragraph'],
    'details block with blank lines parses as one raw_block'
  );
  assert.equal(model.segments[1].raw, source.slice(source.indexOf('<details>'), source.indexOf('</details>') + '</details>\n'.length));
  assert.equal(model.ledger.errors.length, 0);
  assert.equal(model.ledger.unmapped.length, 0);
  assert.equal(model.ledger.owners[1].confidence, 'exact');
  assert.equal(updateSource(model.doc, model).source, source);
}

// 2. Nested <details>, <div align="center">, and <blockquote> with blank lines stay single raw_blocks.
for (const source of [
  '<details>\n  <summary>Outer</summary>\n\n  <details>\n    <summary>Inner</summary>\n\n    Inner body\n\n  </details>\n\n</details>\n',
  '<div align="center">\n\n  Paragraph inside div\n\n</div>\n',
  '<blockquote>\n\n  Paragraph inside quote\n\n</blockquote>\n'
]) {
  const model = parseSource(source);
  assert.deepEqual(model.doc.content.content.map(node => node.type.name), ['raw_block'], `single merged raw_block for: ${source}`);
  assert.equal(model.ledger.errors.length, 0);
  assert.equal(model.ledger.unmapped.length, 0);
  assert.equal(updateSource(model.doc, model).source, source);
}

// 3. Adjacent </details>\n<details> coalesce, while blank-separated <details> remain distinct blocks.
{
  const adjacent = '<details>\n<summary>A</summary>\n\nBody A\n\n</details>\n<details>\n<summary>B</summary>\n\nBody B\n\n</details>\n';
  const adjacentModel = parseSource(adjacent);
  assert.deepEqual(adjacentModel.doc.content.content.map(node => node.type.name), ['raw_block']);
  assert.equal(updateSource(adjacentModel.doc, adjacentModel).source, adjacent);

  const separated = '<details>\n<summary>A</summary>\n\nBody A\n\n</details>\n\n<details>\n<summary>B</summary>\n\nBody B\n\n</details>\n';
  const separatedModel = parseSource(separated);
  assert.deepEqual(separatedModel.doc.content.content.map(node => node.type.name), ['raw_block', 'raw_block']);
  assert.equal(updateSource(separatedModel.doc, separatedModel).source, separated);
}

// 4. Fake </details> inside fenced code, inline code, or HTML comment must not close early.
{
  const source = [
    '<details>',
    '<summary>Real</summary>',
    '',
    '```html',
    '</details>',
    '```',
    '',
    'Inline `</details>` and comment <!-- </details> --> stay inside.',
    '',
    '</details>',
    '',
    'Outside.',
    ''
  ].join('\n');
  const model = parseSource(source);
  assert.deepEqual(model.doc.content.content.map(node => node.type.name), ['raw_block', 'paragraph']);
  assert.ok(model.segments[1].node.textContent === 'Outside.');
  assert.equal(updateSource(model.doc, model).source, source);
}

// 5. An unclosed <details> must not swallow following blocks.
{
  const source = '<details>\n<summary>Unclosed</summary>\n\nFollowing paragraph.\n';
  const model = parseSource(source);
  assert.deepEqual(model.doc.content.content.map(node => node.type.name), ['raw_block', 'paragraph']);
  assert.equal(model.doc.child(1).textContent, 'Following paragraph.');
  assert.equal(updateSource(model.doc, model).source, source);
}

// 6. <details> split across blank lines inside a Markdown blockquote stays one exact raw_block.
{
  const source = '> <details>\n> <summary>More</summary>\n>\n> Inside\n>\n> </details>\n';
  const model = parseSource(source);
  assert.deepEqual(model.doc.content.content.map(node => node.type.name), ['raw_block']);
  assert.equal(model.ledger.errors.length, 0);
  assert.equal(model.ledger.unmapped.length, 0);
  assert.equal(updateSource(model.doc, model).source, source);
}

// 7. Incremental source edits and source-card edits fall back safely when adding/removing container tags.
{
  const plain = 'Hello world\n\nAfter.\n';
  const plainModel = parseSource(plain);
  assert.equal(trySourceEdit(plainModel, { from: 0, to: 5, insert: '<details>' }), null, 'introducing container tag skips fast path');

  const details = 'Before.\n\n<details>\n<summary>S</summary>\n\nBody\n\n</details>\n\nAfter.\n';
  const from = details.indexOf('<details>');
  const to = details.indexOf('</details>') + '</details>'.length;
  const cardModel = parseSource(details, { from, to });
  const closeAt = details.indexOf('</details>');
  assert.equal(
    trySourceCardEdit(cardModel, { from: closeAt, to: closeAt + '</details>'.length, insert: '' }),
    null,
    'removing </details> inside source card falls back to full parser'
  );
  const openAt = details.indexOf('<details>');
  assert.equal(
    trySourceCardEdit(cardModel, { from: openAt, to: openAt + '<details>'.length, insert: '' }),
    null,
    'removing <details> inside source card falls back to full parser'
  );
}

console.log('PASS: multi-block HTML containers merge cleanly, ignore fences/code/comments, keep unclosed containers bounded, and guard incremental edits.');
