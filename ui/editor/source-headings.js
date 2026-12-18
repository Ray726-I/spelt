import { tokenizer } from './tokenizer.js';

export function headingFromRawBlock(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  const prefix = /^(?:[ \t]*>[ \t]?)*[ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?/;
  const first = lines[0].replace(prefix, '');
  if (first.trimStart().startsWith('<')) return null;
  const atx = /^(#{1,6})[ \t]+(.*?)(?:[ \t]+#+[ \t]*)?$/.exec(first);
  if (atx) return { level: atx[1].length, text: atx[2].trim() };
  const underline = lines[1] && /^[ \t]*(=+|-+)[ \t]*$/.exec(lines[1]);
  if (underline && first.trim()) return { level: underline[1][0] === '=' ? 1 : 2, text: first.trim() };
  return null;
}

function headingText(tokens) {
  let text = '';
  for (const token of tokens) {
    if (['text', 'code_inline', 'math_inline'].includes(token.type)) text += token.content;
    else if (token.type === 'image') text += headingText(token.children || []);
    else if (token.type === 'softbreak' || token.type === 'hardbreak') text += ' ';
  }
  return text;
}
function headingInlineText(content) {
  return headingText(tokenizer.parseInline(content, { folioHeadingText: true })[0]?.children || []);
}
export function headings(content) {
  const lines = [0]; for (let i = 0; i < content.length; i++) if (content[i] === '\n') lines.push(i + 1);
  const tokens = tokenizer.parse(content, {}), result = [];
  tokens.forEach((token, index) => {
    if (token.type !== 'heading_open') return;
    const inline = tokens[index + 1];
    const children = inline?.children || [];
    const semantic = children.some(child => child.type === 'html_inline' || child.type === 'hardbreak' && child.content)
      ? headingInlineText(inline.content) : headingText(children);
    result.push({ level: +token.tag.slice(1), text: inline?.content || '', semantic, offset: lines[token.map?.[0]] || 0 });
  });
  // Extension syntax (shortcodes, wikilinks, footnotes...) falls back to a raw
  // block, but a heading that starts that block is still a real rendered
  // heading. Keep it in the outline so headings after it are not misdirected
  // to the wrong preview element.
  tokens.forEach(token => {
    if (token.type !== 'raw_block' || !token.map) return;
    const offset = lines[token.map[0]] || 0;
    const end = lines[token.map[1]] ?? content.length;
    const heading = headingFromRawBlock(content.slice(offset, end));
    if (heading) result.push({ ...heading, semantic: headingInlineText(heading.text), offset, raw: true });
  });
  result.sort((a, b) => a.offset - b.offset);
  return result;
}
