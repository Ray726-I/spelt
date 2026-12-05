const assert = require('node:assert/strict');
const path = require('node:path');
require('esbuild').buildSync({ entryPoints: ['ui/editor/model.js'], bundle: true, platform: 'node', format: 'cjs', outfile: 'target/editor-parse-budget.cjs', logLevel: 'silent' });
const model = require(path.resolve('target/editor-parse-budget.cjs'));
const originalParse = model.tokenizer.parse;
let parses = 0;
model.tokenizer.parse = function (...args) { parses++; return originalParse.apply(this, args); };
const source = '# Title\n\nPlain __bold__ text.\n';
const parsed = model.parseSource(source);
assert.equal(parsed.source, source);
assert.equal(parsed.doc.child(1).textContent, 'Plain bold text.');
assert.equal(parses, 1, 'one source revision must tokenize once, sharing its exact tokens with the rich parser and ledger');
assert.equal(model.sourceToRich(parsed, source.indexOf('Plain')), 8);
console.log('PASS: parser and ledger share one tokenization of each source revision.');

// A canonical paragraph split in the middle of a document should verify only
// the edited window and preserve mappings on both sides.
const starts = 'First words.\n\n'.repeat(300);
const content = starts + 'Splitthese words.\n\n' + 'Last words.\n\n'.repeat(300);
const before = model.parseSource(content);
const splitAt = model.sourceToRich(before, starts.length + 'Split'.length);
const { Transform } = require('prosemirror-transform');
const split = new Transform(before.doc).split(splitAt);
const after = model.updateSource(split.doc, before);
const expected = model.parseSource(after.source);
const tokenized = [];
model.tokenizer.parse = function (text, ...args) { tokenized.push(text.length); return originalParse.call(this, text, ...args); };
for (const offset of [2, starts.length, starts.length + 10, after.source.length - 6]) {
  assert.equal(model.sourceToRich(after, offset), model.sourceToRich(expected, offset));
}
assert.ok(tokenized.length && tokenized.every(length => length < 512), `structural mapping tokenized ${tokenized} UTF-16 units`);
