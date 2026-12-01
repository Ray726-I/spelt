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
  if (!silent) { const token = state.push('raw_block', '', 0); token.content = state.getLines(start, next + 1, 0, false); token.map = [start, next + 1]; state.line = next + 1; }
  return true;
});
tokenizer.block.ruler.before('fence', 'folio_math', (state, start, end, silent) => {
  const line = state.src.slice(state.bMarks[start] + state.tShift[start], state.eMarks[start]);
  const bracket = line.startsWith('\\[');
  if (!bracket && (!line.startsWith('$$') || line.startsWith('$$$'))) return false;
  const close = bracket ? '\\]' : '$$';
  let next = start, tex = '';
  if (line.length > 3 && line.endsWith(close)) tex = line.slice(2, -2);
  else {
    next++;
    while (next < end && state.src.slice(state.bMarks[next] + state.tShift[next], state.eMarks[next]).trim() !== close) next++;
    if (next === end) return false;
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
tokenizer.inline.ruler.before('html_inline', 'folio_html_span', (state, silent) => {
  if (state.env.folioHeadingText) return false;
  if (state.src.charCodeAt(state.pos) !== 0x3C /* < */) return false;
  const rest = state.src.slice(state.pos, state.posMax);
  const open = /^<([A-Za-z][A-Za-z0-9]*)((?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*))?)*)\s*(\/?)>/.exec(rest);
  if (!open || open[3]) return false;
  const name = open[1].toLowerCase();
  if (!INLINE_HTML_SPAN_TAGS.includes(name)) return false;
  // Balanced close: the first `</name>` at nesting depth zero. Inner markup
  // of any kind is preserved verbatim as part of the pair's exact source.
  let depth = 1, cursor = open[0].length;
  while (depth > 0) {
    const next = rest.indexOf('<', cursor);
    if (next < 0) return false;
    const tag = /^<(\/?)([A-Za-z][A-Za-z0-9]*)((?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*))?)*)\s*(\/?)>/.exec(rest.slice(next));
    if (!tag || tag[1] !== '/') {
      if (tag && !tag[1] && !tag[4] && tag[2].toLowerCase() === name) depth++;
      cursor = next + 1;
      continue;
    }
    if (tag[2].toLowerCase() !== name) { cursor = next + 1; continue; }
    depth--;
    cursor = next + tag[0].length;
    if (depth === 0) {
      if (!silent) {
        const token = state.push('html_inline', '', 0);
        token.content = rest.slice(0, cursor);
      }
      state.pos += cursor;
      return true;
    }
  }
  return false;
});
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
  const result = [];
  for (let i = 0; i < expanded.length; i++) {
    const token = expanded[i];
    if (token.level === 0 && token.map && token.nesting !== -1 && !['fence', 'code_block', 'math_block', 'raw_block', 'html_block'].includes(token.type)) {
      const raw = state.src.slice(offsets[token.map[0]], offsets[token.map[1]] ?? state.src.length);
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
      const extensionCandidate = raw.replace(/(?<![\\$])\$(?![$\s])(?:[^$\\\n]|\\.)*?(?<!\s)\$(?!\d)/g, match => {
        if (/^\$\d/.test(match) && /[-.,]\$$/.test(match)) return match;
        return ' '.repeat(match.length);
      });
      if (/\[\^[^\]]+\]|\[\[[^\]]*\]\]|==(?=\S)(?:(?!==)[^\n])+?(?<=\S)==|(?<![+\p{L}\p{N}_])\+\+(?=\S)(?:(?!\+\+)[^\n])+?(?<=\S)\+\+(?![+\p{L}\p{N}_])|(?:^|\n)\s*:\s|(?:^|\n)>\s*\[!|\^[^\s^]+\^|(?<!~)~[^~\n]+~(?!~)|(?<!\\):[a-z_][a-z0-9_+-]*:/iu.test(extensionCandidate)) {
        const fallback = new state.Token('raw_block', '', 0); fallback.content = raw; fallback.map = token.map;
        result.push(fallback);
        // Skip the whole original block by nesting depth.  Synthetic level-0
        // paragraph tokens inside table cells are balanced, so they cannot
        // terminate this scan early (their level is not their real depth).
        if (token.nesting === 1) {
          let depth = 1;
          while (i + 1 < expanded.length && depth > 0) {
            const next = expanded[++i];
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
