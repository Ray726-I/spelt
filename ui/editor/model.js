import { tokenizer } from './tokenizer.js';
export { tokenizer, INLINE_HTML_SPAN_TAGS, HTML_CONTAINER_TAGS } from './tokenizer.js';
import { Schema, Fragment } from 'prosemirror-model';
import { schema as commonSchema, MarkdownParser, MarkdownSerializer, MarkdownSerializerState, defaultMarkdownSerializer } from 'prosemirror-markdown';
import { tableNodes } from 'prosemirror-tables';
import { buildLedger, spliceVerifiedLedger, mapSource as mapLedgerSource, mapRich as mapLedgerRich } from './source-ledger.js';

export function safeDestination(value) {
  const destination = String(value || '');
  if (!destination.trim() || /[\u0000-\u001f\u007f]/.test(destination) || /^ *(?:javascript|data|vbscript|file):/i.test(destination)) return null;
  return destination;
}

// Rich editing and source editing are projections of one Markdown buffer.
// Keep unchanged top-level source slices verbatim instead of round-tripping
// an entire file through a rich-text serializer after every keystroke.
let nodes = commonSchema.spec.nodes
  .update('heading', { ...commonSchema.spec.nodes.get('heading'), content: 'inline*' })
  .update('bullet_list', { ...commonSchema.spec.nodes.get('bullet_list'), attrs: { tight: { default: true }, bullet: { default: '-' } } })
  .update('list_item', { ...commonSchema.spec.nodes.get('list_item'), attrs: { checked: { default: null } } })
  .update('image', { ...commonSchema.spec.nodes.get('image'), parseDOM: [{ tag: 'img[src]', getAttrs(dom) {
    const src = safeDestination(dom.getAttribute('src'));
    return src ? { src, alt: dom.getAttribute('alt'), title: dom.getAttribute('title') } : false;
  } }] })
  .addToEnd('raw_block', { content: 'text*', group: 'block', code: true, marks: '', defining: true, attrs: { kind: { default: 'Markdown extension' } }, toDOM: () => ['pre', { class: 'source-block', 'data-source-fallback': '' }, 0] })
  .addToEnd('raw_inline', { inline: true, group: 'inline', atom: true, attrs: { source: {} }, toDOM: node => ['code', { class: 'source-inline' }, node.attrs.source] })
  .addToEnd('soft_break', { inline: true, group: 'inline', atom: true, selectable: false, attrs: {}, leafText: () => ' ', toDOM: () => ['span', { class: 'soft-break' }, ' '] })
  .addToEnd('math_inline', { inline: true, group: 'inline', atom: true, attrs: { tex: {}, delimiter: { default: '$' } }, toDOM: node => ['span', { class: 'math-source' }, node.attrs.delimiter === '\\(' ? `\\(${node.attrs.tex}\\)` : `$${node.attrs.tex}$`] })
  .addToEnd('math_block', { group: 'block', atom: true, attrs: { tex: {}, delimiter: { default: '$$' } }, toDOM: node => ['div', { class: 'math-source' }, node.attrs.delimiter === '\\[' ? `\\[\n${node.attrs.tex}\n\\]` : `$$\n${node.attrs.tex}\n$$`] });
nodes = nodes.append(tableNodes({ tableGroup: 'block', cellContent: 'block+', cellAttributes: { align: { default: null, getFromDOM: dom => dom.style.textAlign || null, setDOMAttr(value, attrs) { if (value) attrs.style = `text-align:${value}`; } } } }));
const links = commonSchema.spec.marks.get('link');
export const schema = new Schema({ nodes, marks: commonSchema.spec.marks.update('link', {
  ...links,
  parseDOM: [{ tag: 'a[href]', getAttrs(dom) {
    const href = safeDestination(dom.getAttribute('href'));
    return href ? { href, title: dom.getAttribute('title') } : false;
  } }],
  toDOM(node) {
    return ['a', { ...node.attrs, href: safeDestination(node.attrs.href) ?? '#', rel: 'noreferrer' }, 0];
  }
}).addToEnd('strike', { parseDOM: [{ tag: 's' }, { tag: 'del' }], toDOM: () => ['s', 0] }) });

function listIsTight(tokens, i) {
  while (++i < tokens.length) if (tokens[i].type !== 'list_item_open') return tokens[i].hidden;
  return false;
}
const tableAttrs = token => ({ align: /text-align:(left|right|center)/.exec(token.attrGet('style') || '')?.[1] || null });
export const parser = new MarkdownParser(schema, tokenizer, {
  blockquote: { block: 'blockquote' },
  paragraph: { block: 'paragraph' },
  ordered_list: { block: 'ordered_list', getAttrs: (tok, tokens, i) => ({ order: +tok.attrGet('start') || 1, tight: listIsTight(tokens, i) }) },
  heading: { block: 'heading', getAttrs: tok => ({ level: +tok.tag.slice(1) }) },
  code_block: { block: 'code_block', noCloseToken: true },
  fence: { block: 'code_block', getAttrs: tok => ({ params: tok.info || '' }), noCloseToken: true },
  hr: { node: 'horizontal_rule' },
  image: { node: 'image', getAttrs: tok => ({ src: tok.attrGet('src'), title: tok.attrGet('title') || null, alt: tok.children[0] && tok.children[0].content || null }) },
  hardbreak: { node: 'hard_break' },
  em: { mark: 'em' },
  strong: { mark: 'strong' },
  link: { mark: 'link', getAttrs: tok => ({ href: tok.attrGet('href'), title: tok.attrGet('title') || null }) },
  code_inline: { mark: 'code', noCloseToken: true },
  bullet_list: { block: 'bullet_list', getAttrs: token => ({ tight: true, bullet: token.markup || '-' }) },
  list_item: { block: 'list_item', getAttrs: token => ({ checked: token.meta?.checked ?? null }) },
  table: { block: 'table' }, thead: { ignore: true }, tbody: { ignore: true }, tr: { block: 'table_row' },
  th: { block: 'table_header', getAttrs: tableAttrs }, td: { block: 'table_cell', getAttrs: tableAttrs },
  s: { mark: 'strike' },
  raw_block: { block: 'raw_block', noCloseToken: true, getAttrs: token => token.meta?.kind ? { kind: token.meta.kind } : null },
  html_block: { block: 'raw_block', noCloseToken: true, getAttrs: () => ({ kind: 'html' }) },
  html_inline: { node: 'raw_inline', getAttrs: token => ({ source: token.content }) },
  math_inline: { node: 'math_inline', getAttrs: token => ({ tex: token.content, delimiter: token.meta?.delimiter || '$' }) },
  softbreak: { node: 'soft_break' },
  math_block: { node: 'math_block', getAttrs: token => ({ tex: token.content, delimiter: token.meta?.delimiter || '$$' }) }
});

const serializerNodes = {
  ...defaultMarkdownSerializer.nodes,
  list_item(state, node) { if (node.attrs.checked !== null) state.write(node.attrs.checked ? '[x] ' : '[ ] '); state.renderContent(node); },
  raw_block(state, node) { state.write(node.textContent); state.closeBlock(node); },
  raw_inline(state, node) { state.write(node.attrs.source); },
  soft_break(state) { state.write('\n'); },
  math_inline(state, node) { state.write(node.attrs.delimiter === '\\(' ? `\\(${node.attrs.tex}\\)` : `$${node.attrs.tex}$`); },
  math_block(state, node) { state.write(node.attrs.delimiter === '\\[' ? `\\[\n${node.attrs.tex}\n\\]` : `$$\n${node.attrs.tex}\n$$`); state.closeBlock(node); },
  table(state, node) {
    const rows = [];
    node.forEach(row => {
      const cells = [];
      row.forEach(cell => cells.push(serializeTableCell(cell)));
      rows.push(cells);
    });
    if (!rows.length) return;
    state.write('| ' + rows[0].join(' | ') + ' |\n');
    const alignment = []; node.firstChild.forEach(cell => alignment.push(cell.attrs.align === 'right' ? '---:' : cell.attrs.align === 'center' ? ':---:' : cell.attrs.align === 'left' ? ':---' : '---'));
    state.write('| ' + alignment.join(' | ') + ' |');
    for (const row of rows.slice(1)) state.write('\n| ' + row.join(' | ') + ' |');
    state.closeBlock(node);
  }
};
const serializerMarks = { ...defaultMarkdownSerializer.marks, strike: { open: '~~', close: '~~', mixable: true, expelEnclosingWhitespace: true } };
// Keep ProseMirror's delimiter and mark handling. Its state reads the end of
// the output frequently, so bound the string it reads and join once at the end.
class BufferedSerializerState extends MarkdownSerializerState {
  parts = [];

  flushOutput() {
    if (this.out.length <= 4096) return;
    // text() may inspect the final two characters and rewrite a trailing !.
    this.parts.push(this.out.slice(0, -2));
    this.out = this.out.slice(-2);
  }

  atBlank() {
    this.flushOutput();
    return super.atBlank();
  }

  write(content) {
    this.flushOutput();
    super.write(content);
  }
}

class BufferedMarkdownSerializer extends MarkdownSerializer {
  serialize(content, options) {
    const state = new BufferedSerializerState(this.nodes, this.marks, { ...this.options, ...options });
    state.renderContent(content);
    state.parts.push(state.out);
    return state.parts.join('');
  }
}

export const serializer = new BufferedMarkdownSerializer(serializerNodes, serializerMarks);

// Table cells are GFM inline content.  A hard break must be written as a real
// <br>, not the normal block serializer's backslash+newline (which a blind
// newline replacement would leave as "\<br>" and reopen as literal text).
const tableCellNodes = {
  ...serializerNodes,
  hard_break(state) { state.write('<br>'); }
};

class TableCellSerializerState extends MarkdownSerializerState {
  text(text, escape = true) {
    // GFM strips one backslash before every cell pipe, including in code.
    // Code text bypasses normal Markdown escaping, so add its table escape
    // even when the literal code already ends in a backslash. In prose,
    // super.text escapes `\` to `\\` but leaves `|` raw, so escape `|` on the
    // emitted slice rather than guessing backslash parity across code spans.
    if (!escape) {
      super.text(text.replace(/\|/g, '\\|'), false);
      return;
    }
    const before = this.out.length;
    super.text(text, true);
    if (this.out.indexOf('|', before) >= 0) {
      this.out = this.out.slice(0, before) + this.out.slice(before).replace(/\|/g, '\\|');
    }
  }
}

function serializeTableCell(cell) {
  const state = new TableCellSerializerState(tableCellNodes, serializerMarks, {
    escapeExtraCharacters: /[<&$]/g
  });
  state.renderContent(schema.nodes.doc.create(null, cell.content));
  return state.out
    .trim()
    .replace(/\n+/g, '<br>')
    .replace(/(?<!\\)\|/g, '\\|');
}

function blockText(node) { return serializer.serialize(schema.nodes.doc.create(null, Fragment.from(node))); }

function serializedBlock(node, oldRaw = '', hasFollowing = false) {
  let text = blockText(node);
  // An empty paragraph can own a whitespace-only raw slice (a blank separator
  // between blocks). Once it gains text it is a real block and must keep a
  // blank line before the following block; otherwise the next paragraph joins
  // it as a soft break. At EOF no extra trailing blank line is needed.
  if (hasFollowing && oldRaw && !/\S/.test(oldRaw) && !text.endsWith('\n\n') && !text.endsWith('\r\n\r\n')) {
    const newline = oldRaw.includes('\r\n') ? '\r\n' : '\n';
    return text.replace(/[\r\n]+$/, '') + newline + newline;
  }
  if (text.endsWith('\n')) return text;
  if (oldRaw) {
    const ending = /[\r\n]+$/.exec(oldRaw)?.[0];
    if (ending) text += ending;
    return text;
  }
  return text + '\n';
}

function sourceGaps(previous) {
  const segments = previous.segments || [];
  const source = previous.source || '';
  if (Array.isArray(previous.gaps) && previous.gaps.length === segments.length + 1) return previous.gaps;
  const gaps = new Array(segments.length + 1).fill('');
  if (!segments.length) { gaps[0] = source; return gaps; }
  gaps[0] = source.slice(0, segments[0].from ?? 0);
  for (let i = 0; i < segments.length; i++) {
    const to = i + 1 < segments.length ? (segments[i + 1].from ?? segments[i].to ?? source.length) : source.length;
    gaps[i + 1] = source.slice(segments[i].to ?? 0, to);
  }
  return gaps;
}

let sourceParseCount = 0, sourceParseBytes = 0, rebaseFast = 0, rebaseWalk = 0;
export function resetEditorStats() { sourceParseCount = 0; sourceParseBytes = 0; rebaseFast = 0; rebaseWalk = 0; }
export function editorStats() { return { sourceParses: sourceParseCount, sourceParseBytes, rebaseFast, rebaseWalk }; }

function sharesTopLevelNodes(first, second) {
  if (first.content === second.content) return true;
  if (first.childCount !== second.childCount) return false;
  for (let index = 0; index < first.childCount; index++) {
    if (first.child(index) !== second.child(index)) return false;
  }
  return true;
}

// A local replacement gives the transaction a new root fragment. If its
// immutable children are all the candidate's own nodes, every descendant
// and ledger owner is already attached.
export function attachModel(parsed, doc) {
  const ledger = parsed.ledger;
  if (ledger && ledger.doc === parsed.doc && parsed.segments.length === doc.childCount && sharesTopLevelNodes(parsed.doc, doc)) {
    ledger.doc = doc;
    rebaseFast++;
    return { ...parsed, doc, segments: parsed.segments, ledger };
  }
  rebaseWalk++;
  const segments = parsed.segments.length === doc.childCount
    ? parsed.segments.map((segment, index) => ({ ...segment, node: doc.child(index) }))
    : [];
  let nextLedger = ledger;
  if (nextLedger) {
    nextLedger.doc = doc;
    const nodes = new Map();
    doc.descendants((node, position) => { nodes.set(position, node); });
    for (const owner of nextLedger.owners) {
      const node = nodes.get(owner.pmFrom);
      if (!node || !node.eq(owner.node)) { nextLedger = null; break; }
      owner.node = node;
    }
  }
  if (!nextLedger) {
    try { nextLedger = buildLedger(parsed.source, doc, { segments }); } catch { nextLedger = null; }
  }
  return { ...parsed, doc, segments, ledger: nextLedger };
}

export function parseSource(source, sourceEdit = null) {
  sourceParseCount++; sourceParseBytes += source.length;
  const environment = {};
  let doc = parser.parse(source, environment);
  const tokens = environment.folioSourceTokens;
  const offsets = [0]; for (let i = 0; i < source.length; i++) if (source[i] === '\n') offsets.push(i + 1);
  const blocks = [];
  for (const token of tokens) {
    if (token.level !== 0 || !token.map || token.nesting === -1) continue;
    blocks.push({ from: offsets[token.map[0]] ?? 0, to: offsets[token.map[1]] ?? source.length });
  }

  const segments = [], gaps = [];
  let cursor = 0;
  if (!blocks.length) {
    // An empty/whitespace-only file is represented by one empty paragraph.
    const node = doc.firstChild;
    if (doc.childCount === 1 && node && node.type.name === 'paragraph' && !node.content.size) {
      gaps.push('', source);
      segments.push({ node, from: 0, to: 0, raw: '' });
    } else {
      gaps.push(source);
    }
  } else {
    for (let index = 0; index < blocks.length; index++) {
      const block = blocks[index];
      gaps.push(source.slice(cursor, block.from));
      const node = index < doc.childCount ? doc.child(index) : null;
      if (!node) continue;
      const raw = source.slice(block.from, block.to);
      segments.push({ node, from: block.from, to: block.to, raw });
      cursor = block.to;
    }
    gaps.push(source.slice(cursor));
  }
  if (sourceEdit) {
    const first = segments.findIndex(segment => segment.to > sourceEdit.from || segment.from === sourceEdit.from);
    let last = first;
    while (last + 1 < segments.length && segments[last + 1].from < sourceEdit.to) last++;
    if (first >= 0) {
      const from = segments[first].from, to = segments[last].to;
      const raw = source.slice(from, to);
      const text = raw.replace(/\r?\n$/, '');
      const node = schema.nodes.raw_block.create({ kind: 'source-edit' }, text ? schema.text(text) : null);
      segments.splice(first, last - first + 1, { node, from, to, raw });
      doc = schema.nodes.doc.create(null, segments.map(segment => segment.node));
      sourceEdit = { from, to };
      // Projection can merge several parsed blocks; its gap ledger must
      // describe those displayed segments too (composition uses this path).
      gaps.length = 0; cursor = 0;
      for (const segment of segments) { gaps.push(source.slice(cursor, segment.from)); cursor = segment.to; }
      gaps.push(source.slice(cursor));
    }
  }
  return { doc, source, sourceEdit, prefix: gaps[0] ?? '', segments, gaps,
    syntaxFacts: { hasReferences: Object.keys(environment.references || {}).length > 0 },
    ledger: buildLedger(source, doc, { tokens, segments, starts: offsets }) };
}

export function trySourceCardProjection(model, index, reveal) {
  const { source, segments, doc, ledger, syntaxFacts } = model;
  const card = segments[index];
  if (!card || !ledger?.complete || syntaxFacts?.hasReferences !== false || segments.length !== doc.childCount ||
      (reveal && model.sourceEdit)) return null;
  const first = Math.max(0, index - 1), last = Math.min(index + 1, segments.length - 1);
  const from = first ? segments[first].from : 0;
  const to = segments[last + 1]?.from ?? source.length;
  if (to - from > 64 * 1024) return null;
  const localFrom = card.from - from, localTo = card.to - from;
  const local = parseSource(source.slice(from, to), reveal ? { from: localFrom, to: localTo } : null);
  if (!local.ledger.complete || local.syntaxFacts.hasReferences) return null;
  const left = index > first ? 1 : 0, right = index < last ? 1 : 0;
  const stop = local.segments.length - right;
  if (stop <= left || local.segments[left].from !== localFrom || local.segments[stop - 1].to !== localTo) return null;
  if (reveal && (local.sourceEdit?.from !== localFrom || local.sourceEdit?.to !== localTo)) return null;
  for (const [previous, next] of [[left ? segments[first] : null, local.segments[0]],
    [right ? segments[last] : null, local.segments.at(-1)]]) {
    if (previous && (previous.from !== next.from + from || previous.to !== next.to + from || !previous.node.eq(next.node))) return null;
  }
  const nodes = local.segments.map(segment => segment.node);
  if (left) nodes[0] = segments[first].node;
  if (right) nodes[nodes.length - 1] = segments[last].node;
  const attached = attachModel(local, doc.copy(Fragment.fromArray(nodes)));
  if (!attached.ledger?.complete) return null;
  let pmFrom = 0, oldPmTo = 0;
  for (let i = 0; i <= last; i++) {
    const size = segments[i].node.nodeSize;
    if (i < first) pmFrom += size;
    oldPmTo += size;
  }
  const nextDoc = doc.copy(doc.content.cut(0, pmFrom).append(attached.doc.content).append(doc.content.cut(oldPmTo)));
  const nextSegments = segments.slice(0, index).concat(
    attached.segments.slice(left, stop).map(segment => ({ ...segment, from: segment.from + from, to: segment.to + from })),
    segments.slice(index + 1)
  );
  let cursor = 0;
  const gaps = nextSegments.map(segment => {
    const gap = source.slice(cursor, segment.from);
    cursor = segment.to;
    return gap;
  });
  gaps.push(source.slice(cursor));
  const nextLedger = spliceVerifiedLedger(ledger, attached.ledger, nextDoc, source,
    { sourceFrom: from, oldSourceTo: to, newSourceTo: to, pmFrom, oldPmTo });
  return { ...model, doc: nextDoc, segments: nextSegments, gaps, ledger: nextLedger,
    sourceEdit: reveal ? { from: card.from, to: card.to } : null };
}

const previousLedgers = new WeakMap();
const independentBlock = segment => ['paragraph', 'heading'].includes(segment.node.type.name) &&
  !/[<>`$\[\]]|\\[\[\]]/.test(segment.raw);
const blankLine = /\r?\n[ \t]*\r?\n$/;

function updateLedger(model, previous) {
  const { segments, source, doc } = model;
  const old = previous.segments;
  if (doc === previous.doc && source === previous.source) return previous.ledger;
  const same = (a, b) => a.node === b.node && a.raw === b.raw;
  let first = 0, pmFrom = 0;
  let oldEnd = old.length, newEnd = segments.length;
  while (first < oldEnd && first < newEnd && same(old[first], segments[first])) {
    pmFrom += old[first++].node.nodeSize;
  }
  while (oldEnd > first && newEnd > first && same(old[oldEnd - 1], segments[newEnd - 1]) &&
      previous.gaps[oldEnd] === model.gaps[newEnd]) { oldEnd--; newEnd--; }
  if (oldEnd <= first || newEnd <= first || oldEnd - first > 8 || newEnd - first > 8) return null;
  const from = segments[first].from;
  const oldTo = old[oldEnd]?.from ?? previous.source.length;
  const newTo = segments[newEnd]?.from ?? source.length;
  if (from !== old[first].from || newTo - from > 8192 || oldTo - from > 8192 ||
      model.gaps[first] !== previous.gaps[first]) return null;
  // Markdown's block grammar and references can cross a hunk boundary.
  // Reuse the rest only for isolated paragraphs/headings with blank edges.
  const earlier = first ? segments[first - 1].raw.slice(-2) + model.gaps[first] : '';
  if (first && !blankLine.test(earlier)) return null;
  const oldChunks = old.slice(first, oldEnd), chunks = segments.slice(first, newEnd);
  if (!oldChunks.every(independentBlock) || !chunks.every(independentBlock)) return null;
  const window = source.slice(from, newTo), oldWindow = previous.source.slice(from, oldTo);
  if (newEnd < segments.length && !blankLine.test(window)) return null;
  if (oldEnd < old.length && !blankLine.test(oldWindow)) return null;
  const localDoc = doc.copy(Fragment.fromArray(chunks.map(segment => segment.node)));
  const localSegments = chunks.map(segment => ({ ...segment, from: segment.from - from, to: segment.to - from }));
  const local = buildLedger(window, localDoc, { segments: localSegments });
  if (!local.complete) return null;
  const oldPmTo = pmFrom + oldChunks.reduce((size, segment) => size + segment.node.nodeSize, 0);
  return spliceVerifiedLedger(previous.ledger, local, doc, source, { sourceFrom: from, oldSourceTo: oldTo, newSourceTo: newTo, pmFrom, oldPmTo });
}

export function updateSource(doc, previous) {
  const oldSegments = previous.segments || [];
  const oldGaps = sourceGaps(previous);
  const oldCount = oldSegments.length;
  const newCount = doc.childCount;
  const segments = [], gaps = [];
  let pendingGap = oldCount ? (oldGaps[0] ?? '') : '';
  const parts = [pendingGap];
  let sourceLength = pendingGap.length, tail = pendingGap.slice(-4);
  const newline = /\r\n/.test(previous.source || pendingGap) ? '\r\n' : '\n';
  const append = text => {
    parts.push(text);
    sourceLength += text.length;
    tail = (tail + text.slice(-4)).slice(-4);
  };

  const addGapText = text => {
    if (!text) return;
    append(text);
    pendingGap += text;
  };
  const appendGapText = text => {
    if (!text) return;
    if (pendingGap) {
      const units = newline === '\r\n' ? ['\r\n\r\n', '\r\n'] : ['\n\n', '\n'];
      if (pendingGap.endsWith(units[0]) && text.startsWith(units[1])) text = text.slice(units[1].length);
    }
    addGapText(text);
  };
  const addSegment = (node, raw) => {
    const from = sourceLength;
    append(raw);
    segments.push({ node, from, to: sourceLength, raw });
    gaps.push(pendingGap);
    pendingGap = '';
  };
  const addSeparator = () => {
    if (!sourceLength) return;
    if (tail.endsWith(newline + newline)) return;
    addGapText(tail.endsWith(newline) ? newline : newline + newline);
  };
  let deletedAtStart = false;
  let changedBefore = false;
  const emitHunk = (newStart, newEnd, oldStart, oldEnd) => {
    const replacing = oldEnd > oldStart;
    const deleting = replacing && newEnd === newStart;
    if (replacing && oldStart > 0) {
      const gap = oldGaps[oldStart] ?? '';
      // A whitespace-only separator belongs to the removed block.  Keep a
      // non-whitespace leading gap so reference definitions/comments are not
      // silently dropped.
      if (!deleting || /\S/.test(gap)) appendGapText(gap);
    }
    if (deleting && oldStart === 0) deletedAtStart = true;
    for (let index = newStart; index < newEnd; index++) {
      if (index === newStart) {
        // A genuinely inserted block needs a separating boundary.  A
        // replacement already sits where its old leading gap was emitted.
        if (!replacing) addSeparator();
      } else addSeparator();
      const node = doc.child(index);
      const template = replacing ? (oldSegments[oldStart]?.raw ?? '') : '';
      addSegment(node, serializedBlock(node, template, index < newEnd - 1 || newEnd < newCount));
    }
    if (oldEnd > oldStart || newEnd > newStart) changedBefore = true;
  };

  // Unchanged node identity is the only allowed anchor.  Rich nodes are
  // immutable, so unchanged blocks remain the same object across transactions;
  // edited/split/joined nodes do not.  We never compare rendered text or use
  // node equality to relocate a later block (and its attached gaps).
  const oldIndices = new Map();
  oldSegments.forEach((segment, index) => {
    if (!oldIndices.has(segment.node)) oldIndices.set(segment.node, []);
    oldIndices.get(segment.node).push(index);
  });
  const anchors = [], indexCursors = new Map();
  let lastOld = -1;
  for (let index = 0; index < newCount; index++) {
    const node = doc.child(index), indices = oldIndices.get(node);
    if (!indices) continue;
    let cursor = indexCursors.get(node) || 0;
    while (indices[cursor] <= lastOld) cursor++;
    const oldIndex = indices[cursor];
    indexCursors.set(node, cursor + 1);
    if (oldIndex === undefined) continue;
    anchors.push({ newIndex: index, oldIndex });
    lastOld = oldIndex;
  }

  let newCursor = 0, oldCursor = 0;
  for (const anchor of anchors) {
    emitHunk(newCursor, anchor.newIndex, oldCursor, anchor.oldIndex);
    // gap[0] is the prefix and was emitted before any content.  If blocks
    // were inserted at the very start, the old first block still needs a real
    // separator from the new block (the prefix is not a separator).
    if (anchor.oldIndex === 0 && segments.length > 0) addSeparator();
    if (anchor.oldIndex > 0) {
      let gap = oldGaps[anchor.oldIndex] ?? '';
      // Deleting the first block must not leave its trailing blank separator
      // as a new leading blank line.  Reference-bearing gaps are retained.
      if (deletedAtStart && segments.length === 0 && !/\S/.test(gap)) gap = '';
      // A changed/inserted/deleted hunk may have consumed the separator that
      // used to sit between blocks.  Restore a blank-line boundary before the
      // next unchanged block rather than letting paragraphs merge on reparse.
      const boundaryBlank = tail.endsWith(newline + newline) ||
        (tail.endsWith(newline) && gap.startsWith(newline));
      if (changedBefore && !boundaryBlank) addSeparator();
      appendGapText(gap);
    }
    deletedAtStart = false;
    changedBefore = false;
    const old = oldSegments[anchor.oldIndex];
    addSegment(old.node, old.raw);
    newCursor = anchor.newIndex + 1;
    oldCursor = anchor.oldIndex + 1;
  }
  emitHunk(newCursor, newCount, oldCursor, oldCount);
  appendGapText(oldGaps[oldCount] ?? '');
  gaps.push(pendingGap);

  const model = {
    doc, source: parts.join(''),
    prefix: gaps[0] ?? previous.prefix ?? '',
    segments, gaps, ledger: null
  };
  if (previous.ledger?.complete && previous.syntaxFacts?.hasReferences === false && !previous.sourceEdit) {
    previousLedgers.set(model, previous);
  }
  return model;
}

export function ledgerFor(model) {
  if (!model.ledger) {
    const previous = previousLedgers.get(model);
    previousLedgers.delete(model);
    if (previous) {
      model.ledger = updateLedger(model, previous);
      if (model.ledger) model.syntaxFacts = previous.syntaxFacts;
    }
    model.ledger ??= buildLedger(model.source, model.doc, { segments: model.segments });
  }
  return model.ledger;
}

// The legacy APIs keep returning a number.  Callers that must not commit an
// edit through an unsupported/fuzzy translation should use these full mapping
// objects and inspect `exact`/`confidence` first.
export function sourceMapping(model, position, options = {}) {
  return mapLedgerSource(ledgerFor(model), position, { bias: 'right', ...options });
}
export function richMapping(model, position, options = {}) {
  return mapLedgerRich(ledgerFor(model), position, { bias: 'right', ...options });
}
export function sourceToRich(model, position) { return sourceMapping(model, position).pm; }
export function richToSource(model, position) { return richMapping(model, position).source; }
