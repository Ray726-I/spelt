import MarkdownIt from 'markdown-it';

export const tokenizer = new MarkdownIt({ html: true, linkify: true, typographer: false });
// markdown-it has no footnote extension, so it parses `[^1]: Definition.` as a
// link reference definition and consumes it without emitting a token. The
// definition then only survives in source gaps and never appears in the rich
// view. Comrak (the native renderer) does support footnotes, so leave these
// lines in the block stream for the extension fallback instead.
const referenceRule = tokenizer.block.ruler.__rules__.find(rule => rule.name === 'reference');
const parseReference = referenceRule.fn;
tokenizer.block.ruler.at('reference', (state, start, end, silent) => {
  const line = state.src.slice(state.bMarks[start] + state.tShift[start], state.eMarks[start]);
  if (/^\[\^[^\]\n]+\]:/.test(line)) return false;
  return parseReference(state, start, end, silent);
}, { alt: referenceRule.alt });
tokenizer.block.ruler.before('fence', 'folio_frontmatter', (state, start, end, silent) => {
  if (start !== 0 || state.src.slice(state.bMarks[0], state.eMarks[0]).trim() !== '---') return false;
  let next = start + 1;
  while (next < end && state.src.slice(state.bMarks[next], state.eMarks[next]).trim() !== '---') next++;
  if (next === end) return false;
  if (!silent) {
    const token = state.push('raw_block', '', 0);
    token.content = state.getLines(start, next + 1, 0, false);
    token.map = [start, next + 1];
    // Only use the disclosure for delimiters that the native renderer hides.
    const opening = state.src.slice(state.bMarks[start], state.eMarks[start]).replace(/^\uFEFF/, '');
    const closing = state.src.slice(state.bMarks[next], state.eMarks[next]);
    if (next > start + 1 && opening === '---' && closing === '---') token.meta = { kind: 'front-matter' };
    state.line = next + 1;
  }
  return true;
});
// Keep the types recognized as fenced and indented callouts in sync with
// alert_type in the native renderer. Other directive names remain ordinary text.
const ADMONITION_TYPES = new Set([
  'note', 'info', 'abstract', 'summary', 'tldr', 'example', 'quote', 'cite',
  'tip', 'hint', 'success', 'check', 'done', 'important', 'todo', 'question', 'help', 'faq',
  'warning', 'attention', 'caution', 'danger', 'error', 'bug', 'failure', 'fail', 'missing'
]);
const isAdmonition = info => ADMONITION_TYPES.has(info.trimStart().split(/[\s\[]/, 1)[0].toLowerCase());
tokenizer.block.ruler.before('fence', 'folio_admonition', (state, start, end, silent) => {
  if (state.level !== 0) return false;
  const header = state.src.slice(state.bMarks[start], state.eMarks[start]);
  const fence = /^ {0,3}(:{3,})(.*)$/.exec(header);
  let last = start + 1;
  if (fence && isAdmonition(fence[2])) {
    const width = fence[1].length;
    const unclosed = state.env.folioUnclosedAdmonition ??= new Map();
    let known = unclosed.get(end);
    if (known) {
      for (const [w, s] of known) {
        if (w <= width && start >= s) return false;
      }
    }
    let codeFence = null;
    for (; last < end; last++) {
      const line = state.src.slice(state.bMarks[last], state.eMarks[last]);
      const code = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (codeFence) {
        if (code?.[1][0] === codeFence[0] && code[1].length >= codeFence.length && !code[2].trim()) codeFence = null;
        continue;
      }
      if (code && (code[1][0] === '~' || !code[2].includes('`'))) {
        codeFence = code[1];
        continue;
      }
      const marker = /^ {0,3}(:{3,})(.*)$/.exec(line);
      if (!marker || marker[1].length < width) continue;
      if (marker[2].trim()) {
        if (isAdmonition(marker[2])) return false;
        continue;
      }
      break;
    }
    if (last === end) {
      if (!codeFence) {
        if (!known) { known = new Map(); unclosed.set(end, known); }
        known.set(width, Math.min(known.get(width) ?? Infinity, start));
      }
      return false;
    }
    last++;
  } else if (header.startsWith('!!! ') && isAdmonition(header.slice(4))) {
    let contentEnd = last;
    for (; last < end; last++) {
      const line = state.src.slice(state.bMarks[last], state.eMarks[last]);
      if (!line.trim()) continue;
      if (!line.startsWith('    ')) break;
      contentEnd = last + 1;
    }
    last = contentEnd;
    if (last === start + 1) return false;
  } else return false;
  if (!silent) {
    const token = state.push('raw_block', '', 0);
    token.content = state.src.slice(state.bMarks[start], state.bMarks[last] ?? state.src.length);
    token.map = [start, last];
    token.meta = { kind: 'admonition' };
    state.line = last;
  }
  return true;
}, { alt: ['paragraph'] });
tokenizer.block.ruler.before('fence', 'folio_math', (state, start, end, silent) => {
  const line = state.src.slice(state.bMarks[start] + state.tShift[start], state.eMarks[start]);
  const bracket = line.startsWith('\\[');
  if (!bracket && (!line.startsWith('$$') || line.startsWith('$$$'))) return false;
  const close = bracket ? '\\]' : '$$';
  let next = start, tex = '';
  if (line.length > 3 && line.endsWith(close)) tex = line.slice(2, -2);
  else {
    const unclosed = state.env.folioUnclosedMath ??= new Map();
    const failKey = `${close}:${state.level}:${state.blkIndent}:${end}`;
    if (start >= (unclosed.get(failKey) ?? Infinity)) return false;
    next++;
    while (next < end && state.src.slice(state.bMarks[next] + state.tShift[next], state.eMarks[next]).trim() !== close) next++;
    if (next === end) {
      unclosed.set(failKey, Math.min(unclosed.get(failKey) ?? Infinity, start));
      return false;
    }
    tex = (line.slice(2) + '\n' + state.getLines(start + 1, next, state.blkIndent, false)).trim();
  }
  if (!silent) { const token = state.push('math_block', '', 0); token.content = tex; token.meta = { delimiter: bracket ? '\\[' : '$$' }; token.map = [start, next + 1]; state.line = next + 1; }
  return true;
});
tokenizer.inline.ruler.before('escape', 'folio_tex_math', (state, silent) => {
  const from = state.pos;
  if (state.src.slice(from, from + 2) !== '\\(') return false;
  let to = from + 2;
  for (; to < state.posMax; to++) {
    if (state.src[to] === '\n') return false;
    if (state.src[to] === '\\') {
      if (state.src[to + 1] === ')') break;
      to++;
    }
  }
  if (to >= state.posMax || to === from + 2) return false;
  if (!silent) { const token = state.push('math_inline', '', 0); token.content = state.src.slice(from + 2, to); token.meta = { delimiter: '\\(' }; }
  state.pos = to + 2; return true;
});
tokenizer.inline.ruler.after('escape', 'folio_math', (state, silent) => {
  const from = state.pos;
  if (state.src[from] !== '$' || state.src[from + 1] === '$' || /\s/.test(state.src[from + 1] || ' ')) return false;
  let to = from + 1;
  for (; to < state.posMax; to++) {
    if (state.src[to] === '\\') { to++; continue; }
    if (state.src[to] === '\n') return false;
    if (state.src[to] === '$') break;
  }
  // A digit-leading span that closes on a price separator (`$5-`) is currency,
  // not TeX. Without this, `I paid $5-$x for it` yields a bogus math node.
  const currency = /\d/.test(state.src[from + 1] || '') && /[-.,]/.test(state.src[to - 1] || '');
  if (to >= state.posMax || /\s/.test(state.src[to - 1]) || /\d/.test(state.src[to + 1] || '') || currency) return false;
  if (!silent) { const token = state.push('math_inline', '', 0); token.content = state.src.slice(from + 1, to); }
  state.pos = to + 1; return true;
});
// Author span-level HTML that the rich view renders as real sanitized elements
// (keyboard keys, variables, sample output...). A balanced open..close pair
// for an allowlisted tag becomes ONE html_inline token carrying the exact
// source, so the document keeps a single raw_inline atom with a verbatim
// round-trip. Anything else falls through to the default single-tag
// tokenization below, which keeps the previous code-chip rendering.
export const INLINE_HTML_SPAN_TAGS = ['a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'del', 'dfn', 'em', 'i', 'ins', 'kbd', 'mark', 'meter', 'progress', 'q', 'ruby', 'rp', 'rt', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'u', 'var', 'wbr'];
export const HTML_CONTAINER_TAGS = new Set([
  'details', 'div', 'blockquote', 'section', 'article', 'aside',
  'figure', 'figcaption', 'header', 'footer', 'main', 'nav',
  'address', 'center', 'dialog', 'fieldset', 'form', 'hgroup',
  'search', 'table', 'ul', 'ol', 'dl'
]);
const HTML_RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext']);
const HTML_VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function scanHtmlContainerTags(source) {
  const text = String(source || ''), lower = text.toLowerCase(), tags = [];
  const isSpace = ch => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
  let index = 0;
  while (index < text.length) {
    const open = text.indexOf('<', index);
    if (open < 0) break;
    index = open;
    if (text.startsWith('<!--', index)) {
      const end = text.indexOf('-->', index + 4);
      if (end < 0) break;
      index = end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', index)) {
      const end = text.indexOf(']]>', index + 9);
      if (end < 0) break;
      index = end + 3;
      continue;
    }
    if (text.startsWith('<!', index) || text.startsWith('<?', index)) {
      const end = text.indexOf('>', index + 2);
      if (end < 0) break;
      index = end + 1;
      continue;
    }
    if (text[index + 1] === '/') {
      let cursor = index + 2;
      while (cursor < text.length && isSpace(text[cursor])) cursor++;
      const start = cursor;
      while (cursor < text.length && /[A-Za-z0-9:_-]/.test(text[cursor])) cursor++;
      const name = lower.slice(start, cursor);
      const end = text.indexOf('>', cursor);
      if (end < 0) break;
      index = end + 1;
      if (name && HTML_CONTAINER_TAGS.has(name)) tags.push({ type: 'close', name });
      continue;
    }
    if (!/[A-Za-z]/.test(text[index + 1] || '')) { index++; continue; }
    let cursor = index + 1;
    const nameStart = cursor;
    while (cursor < text.length && /[A-Za-z0-9:_-]/.test(text[cursor])) cursor++;
    const name = lower.slice(nameStart, cursor);
    let selfClosing = false, closed = false;
    while (cursor < text.length) {
      while (cursor < text.length && isSpace(text[cursor])) cursor++;
      if (cursor >= text.length) break;
      if (text[cursor] === '>') { closed = true; cursor++; break; }
      if (text[cursor] === '/') { selfClosing = true; cursor++; continue; }
      selfClosing = false;
      const attrStart = cursor;
      while (cursor < text.length && !isSpace(text[cursor]) && !/[=>/]/.test(text[cursor])) cursor++;
      if (cursor === attrStart) { cursor++; continue; }
      while (cursor < text.length && isSpace(text[cursor])) cursor++;
      if (text[cursor] === '=') {
        cursor++;
        while (cursor < text.length && isSpace(text[cursor])) cursor++;
        const quote = text[cursor];
        if (quote === '"' || quote === "'") {
          cursor++;
          while (cursor < text.length && text[cursor] !== quote) cursor++;
          if (cursor < text.length) cursor++;
        } else {
          while (cursor < text.length && !isSpace(text[cursor]) && text[cursor] !== '>') cursor++;
        }
      }
    }
    if (!closed) break;
    index = cursor;
    if (HTML_CONTAINER_TAGS.has(name) && !selfClosing && !HTML_VOID_TAGS.has(name)) {
      tags.push({ type: 'open', name });
    }
    if (HTML_RAW_TEXT_TAGS.has(name) && !selfClosing) {
      if (name === 'plaintext') break;
      let search = index, close = -1;
      while ((search = lower.indexOf(`</${name}`, search)) >= 0) {
        const after = text[search + 2 + name.length];
        if (!after || isSpace(after) || after === '>' || after === '/') { close = search; break; }
        search += 2 + name.length;
      }
      if (close < 0) break;
      index = close;
    }
  }
  return tags;
}

function hasUnclosedHtmlContainer(html) {
  const stack = [];
  for (const tag of scanHtmlContainerTags(html)) {
    if (tag.type === 'open') stack.push(tag.name);
    else {
      const idx = stack.lastIndexOf(tag.name);
      if (idx >= 0) stack.length = idx;
    }
  }
  return stack.length > 0;
}

function mergeHtmlContainers(expanded, offsets, state) {
  if (!expanded.some(token => token.type === 'html_block')) return expanded;
  const topBlocks = [];
  for (let i = 0; i < expanded.length; i++) {
    const token = expanded[i];
    let endIdx = i;
    if (token.nesting === 1) {
      let depth = 1;
      while (endIdx + 1 < expanded.length && depth > 0) {
        const next = expanded[++endIdx];
        if (next.nesting === 1) depth++;
        else if (next.nesting === -1) depth--;
      }
    }
    topBlocks.push({ startIdx: i, endIdx, token, map: token.map });
    i = endIdx;
  }
  const openFrames = [];
  const merges = [];
  const applyTags = (html, blockIndex, allowStart) => {
    for (const tag of scanHtmlContainerTags(html)) {
      if (tag.type === 'open') {
        if (allowStart || openFrames.length > 0) openFrames.push({ tag: tag.name, blockIndex });
      } else {
        let idx = -1;
        for (let k = openFrames.length - 1; k >= 0; k--) {
          if (openFrames[k].tag === tag.name) { idx = k; break; }
        }
        if (idx >= 0) {
          const startBlock = openFrames[idx].blockIndex;
          if (blockIndex > startBlock) merges.push({ start: startBlock, end: blockIndex });
          openFrames.length = idx;
        }
      }
    }
  };
  for (let b = 0; b < topBlocks.length; b++) {
    const { startIdx, endIdx, token } = topBlocks[b];
    if (token.type === 'html_block') {
      applyTags(token.content, b, true);
    } else if (openFrames.length > 0 && !['fence', 'code_block', 'math_block', 'raw_block'].includes(token.type)) {
      for (let j = startIdx; j <= endIdx; j++) {
        const inner = expanded[j];
        if (inner.type === 'html_block') applyTags(inner.content, b, false);
        else if (inner.type === 'inline') {
          for (const child of inner.children || []) {
            if (child.type === 'html_inline') applyTags(child.content, b, false);
          }
        }
      }
    } else if (openFrames.length === 0 && startIdx < endIdx) {
      let splitInnerHtml = false;
      for (let j = startIdx + 1; j <= endIdx; j++) {
        if (expanded[j].type === 'html_block' && hasUnclosedHtmlContainer(expanded[j].content)) {
          splitInnerHtml = true;
          break;
        }
      }
      if (splitInnerHtml) merges.push({ start: b, end: b });
    }
  }
  if (!merges.length) return expanded;
  merges.sort((a, b) => a.start - b.start || b.end - a.end);
  const coalesced = [merges[0]];
  for (let i = 1; i < merges.length; i++) {
    const prev = coalesced[coalesced.length - 1];
    const next = merges[i];
    if (next.start <= prev.end) prev.end = Math.max(prev.end, next.end);
    else coalesced.push({ ...next });
  }
  const mergedExpanded = [];
  let m = 0;
  for (let b = 0; b < topBlocks.length; b++) {
    if (m < coalesced.length && b === coalesced[m].start) {
      const range = coalesced[m++];
      const startMap = topBlocks[range.start].map;
      const endMap = topBlocks[range.end].map;
      if (startMap && endMap) {
        const merged = new state.Token('raw_block', '', 0);
        merged.meta = { kind: 'html' };
        merged.map = [startMap[0], endMap[1]];
        merged.content = state.src.slice(offsets[startMap[0]], offsets[endMap[1]] ?? state.src.length);
        mergedExpanded.push(merged);
        b = range.end;
        continue;
      }
    }
    const { startIdx, endIdx } = topBlocks[b];
    for (let j = startIdx; j <= endIdx; j++) mergedExpanded.push(expanded[j]);
  }
  return mergedExpanded;
}
const HTML_SPAN_OPEN_RE = /<([A-Za-z][A-Za-z0-9]*)((?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*))?)*)\s*(\/?)>/y;
const HTML_SPAN_TAG_RE = /<(\/?)([A-Za-z][A-Za-z0-9]*)((?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*))?)*)\s*(\/?)>/y;
const INLINE_HTML_SPAN_TAG_SET = new Set(INLINE_HTML_SPAN_TAGS);
tokenizer.inline.ruler.before('html_inline', 'folio_html_span', (state, silent) => {
  if (state.env.folioHeadingText) return false;
  const src = state.src, start = state.pos, posMax = state.posMax;
  if (src.charCodeAt(start) !== 0x3C /* < */) return false;
  HTML_SPAN_OPEN_RE.lastIndex = start;
  const open = HTML_SPAN_OPEN_RE.exec(src);
  if (!open || open[3] || HTML_SPAN_OPEN_RE.lastIndex > posMax) return false;
  const name = open[1].toLowerCase();
  if (!INLINE_HTML_SPAN_TAG_SET.has(name)) return false;
  // Balanced close: the first `</name>` at nesting depth zero. Inner markup
  // of any kind is preserved verbatim as part of the pair's exact source.
  let depth = 1, cursor = HTML_SPAN_OPEN_RE.lastIndex;
  while (depth > 0) {
    const next = src.indexOf('<', cursor);
    if (next < 0 || next >= posMax) return false;
    HTML_SPAN_TAG_RE.lastIndex = next;
    const tag = HTML_SPAN_TAG_RE.exec(src);
    if (!tag || HTML_SPAN_TAG_RE.lastIndex > posMax || tag[1] !== '/') {
      if (tag && HTML_SPAN_TAG_RE.lastIndex <= posMax && !tag[1] && !tag[4] && tag[2].toLowerCase() === name) depth++;
      cursor = next + 1;
      continue;
    }
    if (tag[2].toLowerCase() !== name) { cursor = next + 1; continue; }
    depth--;
    cursor = HTML_SPAN_TAG_RE.lastIndex;
    if (depth === 0) {
      if (!silent) {
        const token = state.push('html_inline', '', 0);
        token.content = src.slice(start, cursor);
      }
      state.pos = cursor;
      return true;
    }
  }
  return false;
});

// Only top-level paragraphs made entirely of escaped tag lines are examples.
// Keep this in step with preserve_escaped_html in the native renderer.
function isEscapedHtmlExample(raw) {
  const lines = raw.replace(/\n$/, '').split('\n');
  return lines.length > 1 && lines.every(line => {
    const text = line.trim();
    return /^&lt;\/?[a-z][a-z0-9:_-]*(?=[ \t/]|&gt;)/i.test(text) && text.endsWith('&gt;');
  });
}

tokenizer.core.ruler.after('inline', 'folio_structure', state => {
  const expanded = [];
  for (let i = 0; i < state.tokens.length; i++) {
    const token = state.tokens[i];
    if (!state.env.folioHeadingText && token.type === 'inline') for (const child of token.children || []) if (child.type === 'html_inline' && /^<br\s*\/?>$/i.test(child.content)) child.type = 'hardbreak';
    if (token.type === 'list_item_open') {
      const inline = state.tokens[i + 2];
      const match = inline?.type === 'inline' && /^\[([ xX])\](?: |$)/.exec(inline.content);
      if (match && inline.children?.[0]?.type === 'text') {
        token.meta = { checked: match[1] !== ' ' };
        inline.content = inline.content.slice(match[0].length); inline.children[0].content = inline.children[0].content.slice(match[0].length);
      }
    }
    if (token.type === 'td_close' || token.type === 'th_close') expanded.push(new state.Token('paragraph_close', 'p', -1));
    expanded.push(token);
    if (token.type === 'td_open' || token.type === 'th_open') expanded.push(new state.Token('paragraph_open', 'p', 1));
  }
  // Comrak extensions that are not represented by the rich schema retain a
  // native-sanitized projection plus their exact, editable source. Never
  // serialize unknown syntax as escaped ordinary prose after a nearby edit.
  const offsets = [0]; for (let i = 0; i < state.src.length; i++) if (state.src[i] === '\n') offsets.push(i + 1);
  const containerMerged = mergeHtmlContainers(expanded, offsets, state);
  const result = [];
  for (let i = 0; i < containerMerged.length; i++) {
    const token = containerMerged[i];
    if (token.level === 0 && token.map && token.nesting !== -1 && !['fence', 'code_block', 'math_block', 'raw_block', 'html_block'].includes(token.type)) {
      const raw = state.src.slice(offsets[token.map[0]], offsets[token.map[1]] ?? state.src.length);
      if (token.type === 'paragraph_open' && token.map[1] > token.map[0] + 1 &&
          raw.trimStart().startsWith('&lt;') && isEscapedHtmlExample(raw)) {
        const example = new state.Token('raw_block', '', 0);
        example.content = raw;
        example.map = token.map;
        example.meta = { kind: 'escaped-html' };
        result.push(example);
        i += 2; // Paragraph open, inline content, paragraph close.
        continue;
      }
      // A shortcode needs at least one non-hyphen character.  Otherwise the
      // delimiter row of a center-aligned GFM table (`|:---:|`) is mistaken
      // for `:emoji:` syntax and the table is replaced by a raw block.
      // Only balanced extension delimiters qualify. A plain comparison
      // (`x == y`), a clock time (`12:30:`) or a setext underline (`=====`)
      // must stay ordinary Markdown, not become a raw read-only block.
      // Inline math already has a rich node. Do not mistake its TeX exponent
      // or tilde characters for unsupported superscript/subscript syntax.
      // Mask only the same bounded, single-line dollar spans accepted by the
      // inline rule above; retain line breaks and never mutate the source.
      const extensionCandidate = raw.includes('$') ? raw.replace(/(?<![\\$])\$(?![$\s])(?:[^$\\\n]|\\.)*?(?<!\s)\$(?!\d)/g, match => {
        if (/^\$\d/.test(match) && /[-.,]\$$/.test(match)) return match;
        return ' '.repeat(match.length);
      }) : raw;
      const extension = /\[\^[^\]]+\]|\[\[[^\]]*\]\]|==(?=\S)(?:(?!==)[^\n])+?(?<=\S)==|(?<![+\p{L}\p{N}_])\+\+(?=\S)(?:(?!\+\+)[^\n])+?(?<=\S)\+\+(?![+\p{L}\p{N}_])|(?:^|\n)\s*:\s|(?:^|\n)>\s*\[!|\^[^\s^]+\^|(?<!~)~[^~\n]+~(?!~)|(?<!\\):[a-z_][a-z0-9_+-]*:/iu;
      let unsupported = extension.test(extensionCandidate);
      if (unsupported && token.type === 'table_open') {
        // Each cell is an independent inline context. Literal code such as
        // `~15` | `~25` must not form a subscript across the cell boundary.
        unsupported = false;
        for (let j = i + 1; j < containerMerged.length && containerMerged[j].type !== 'table_close'; j++) {
          const cell = containerMerged[j];
          if (cell.type !== 'inline') continue;
          const text = cell.children.map(child =>
            child.type === 'code_inline' || child.type === 'math_inline' ? 'x' : child.content || child.markup
          ).join('');
          if (extension.test(text)) { unsupported = true; break; }
        }
      }
      if (unsupported) {
        const fallback = new state.Token('raw_block', '', 0); fallback.content = raw; fallback.map = token.map;
        result.push(fallback);
        // Skip the whole original block by nesting depth.  Synthetic level-0
        // paragraph tokens inside table cells are balanced, so they cannot
        // terminate this scan early (their level is not their real depth).
        if (token.nesting === 1) {
          let depth = 1;
          while (i + 1 < containerMerged.length && depth > 0) {
            const next = containerMerged[++i];
            if (next.nesting === 1) depth++;
            else if (next.nesting === -1) depth--;
          }
        }
        continue;
      }
    }
    result.push(token);
  }
  state.tokens = result;
});

tokenizer.core.ruler.push('folio_source_tokens', state => { state.env.folioSourceTokens = state.tokens; });
