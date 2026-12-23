import { Fragment } from 'prosemirror-model';
import { EditorState, Plugin, TextSelection, NodeSelection, Selection, AllSelection } from 'prosemirror-state';
import { EditorView, Decoration, DecorationSet, __endComposition } from 'prosemirror-view';
import { keymap } from 'prosemirror-keymap';
import { baseKeymap, macBaseKeymap, toggleMark, setBlockType, wrapIn, lift, chainCommands, exitCode } from 'prosemirror-commands';
import { splitListItem, sinkListItem, liftListItem, wrapInList } from 'prosemirror-schema-list';
import { fixTables, goToNextCell, addRowAfter, addRowBefore, addColumnAfter, addColumnBefore, deleteRow, deleteColumn, deleteTable, TableView, TableMap, findCell, CellSelection, selectedRect, moveTableColumn, isInTable, cellAround, nextCell } from 'prosemirror-tables';
import { attachTableGrips } from './expanded-table.js';
import { tableOperation, moveTableRowTo, pasteTableCells } from './table-operations.js';
import { inputRules, wrappingInputRule, textblockTypeInputRule, InputRule } from 'prosemirror-inputrules';
import MarkdownIt from 'markdown-it';
import { decodeHTML, decodeHTMLAttribute } from 'entities';
import { schema, parseSource, trySourceCardProjection, updateSource, ledgerFor, sourceToRich, richToSource, sourceMapping, richMapping, attachModel, safeDestination, INLINE_HTML_SPAN_TAGS } from './model.js';
import { applySourcePatches, ownerAtRichStart } from './source-ledger.js';
import { editDebug, tryTextEdits, trySourceEdit, trySourceCardEdit, tryTaskToggle, tryRawTaskToggle } from './source-edits.js';
import { createHeadingMetadata } from './headings.js';

import budget from '../document-budget.js';
const OFFSCREEN_PARAGRAPH_THRESHOLD = 300;
const MAX_DEFERRED_PARAGRAPH_LENGTH = 400;
const NAVIGATION_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);
const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'AltGraph', 'Meta', 'CapsLock', 'OS', 'Super', 'Hyper']);
// Rendered formulas are single rich atoms. Their TeX source has no visible
// text of its own, so Find must offer the exact-source presentation for a hit
// inside one.
const SOURCE_ONLY_ATOMS = new Set(['math_inline', 'math_block']);

function clipboardTable(data, text) {
  const tsv = data.getData('text/tab-separated-values') || (text.includes('\t') ? text : '');
  if (tsv) {
    const normalized = tsv.replace(/\r\n?/g, '\n');
    const field = /"((?:[^"]|"")*)"(?=[\t\n]|$)|([^\t\n]*)/gy;
    const rows = [];
    let row = [];
    for (;;) {
      const match = field.exec(normalized);
      row.push(match[1] === undefined ? match[2] : match[1].replace(/""/g, '"'));
      const separator = normalized[field.lastIndex++];
      if (separator !== '\t') { rows.push(row); row = []; }
      if (!separator || separator === '\n' && field.lastIndex === normalized.length) return rows;
    }
  }
  const html = data.getData('text/html');
  if (!/<table[\s>]/i.test(html)) return null;
  const template = document.createElement('template');
  template.innerHTML = html;
  const tables = template.content.querySelectorAll('table');
  if (tables.length !== 1) return [];
  const rows = Array.from(tables[0].rows);
  if (rows.some(row => Array.from(row.cells).some(cell => cell.rowSpan !== 1 || cell.colSpan !== 1))) return [];
  return rows.map(row => Array.from(row.cells, cell => {
    for (const hidden of cell.querySelectorAll('script,style,template')) hidden.remove();
    for (const br of cell.querySelectorAll('br')) br.replaceWith('\n');
    return cell.textContent;
  }));
}

// Slash-menu catalogue. Each leaf carries the exact Markdown a block needs and
// the source offsets to select after insertion, so the picker never has to
// guess at schema commands and the inserted bytes stay predictable.
const SLASH_ICON_SVG = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"';
const SLASH_ICON_BODY = {
  paragraph: '<path d="M13 4v16M17 4v16M13 4H9.5a4.5 4.5 0 0 0 0 9H13"/>',
  heading: '<path d="M6 5v14M18 5v14M6 12h12"/>',
  list: '<path d="M9 7h11M9 12h11M9 17h11"/><circle cx="4.5" cy="7" r="1.1"/><circle cx="4.5" cy="12" r="1.1"/><circle cx="4.5" cy="17" r="1.1"/>',
  bullet: '<path d="M9 7h11M9 12h11M9 17h11"/><circle cx="4.5" cy="7" r="1.1"/><circle cx="4.5" cy="12" r="1.1"/><circle cx="4.5" cy="17" r="1.1"/>',
  task: '<rect x="3.2" y="5.2" width="6.4" height="6.4" rx="1.6"/><path d="m4.7 8.4 1.2 1.2 2.3-2.6M12.5 8h8.5M3.2 16h4.5M12.5 16h8.5"/>',
  quote: '<path d="M5 6v12M9 8h10M9 12h7M9 16h10"/>',
  code: '<path d="m9 8-4 4 4 4M15 8l4 4-4 4"/>',
  table: '<rect x="3.5" y="5" width="17" height="14" rx="1.7"/><path d="M3.5 10h17M10 10v9M15 10v9"/>',
  divider: '<path d="M4 12h16"/><path d="M7.5 7.5h9M7.5 16.5h9" opacity=".38"/>',
  image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m4.8 17.2 4.5-4.5 3.3 3.3 2.3-2.3 4.3 4.3"/>',
  math: '<path d="M17.5 5.5h-9l4.6 6.5-4.6 6.5h9"/>',
  mermaid: '<circle cx="6.2" cy="6.8" r="2.5"/><circle cx="17.8" cy="17.2" r="2.5"/><path d="m8.4 8.2 7.2 7.2"/>',
  more: '<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>'
};
const SLASH_MERMAID_BODY = 'graph TD\n  A[Start] --> B[End]';
const SLASH_BLOCKS = [
  { id: 'paragraph', label: 'Paragraph', icon: 'paragraph', keywords: 'text body plain normal', snippet: '' },
  { id: 'heading', label: 'Heading', icon: 'heading', title: 'Heading', keywords: 'title head', children: Array.from({ length: 6 }, (_, index) => ({
    id: `heading${index + 1}`, label: `Heading ${index + 1}`, badge: `H${index + 1}`, keywords: `h${index + 1} title head`,
    meta: '#'.repeat(index + 1), snippet: `${'#'.repeat(index + 1)} `
  })) },
  { id: 'list', label: 'List', icon: 'list', title: 'List', keywords: 'bullets items', children: [
    { id: 'bullet', label: 'Bullet list', icon: 'bullet', keywords: 'unordered ul dash', meta: '-', snippet: '- ' },
    { id: 'numbered', label: 'Numbered list', badge: '1.', keywords: 'ordered ol numbered digits', snippet: '1. ' },
    { id: 'task', label: 'Task list', icon: 'task', keywords: 'todo checklist checkbox tasks', meta: '[ ]', snippet: '- [ ] ' }
  ] },
  { id: 'quote', label: 'Quote', icon: 'quote', keywords: 'blockquote citation', meta: '>', snippet: '> ' },
  { id: 'code', label: 'Code block', icon: 'code', keywords: 'fence snippet code', standalone: true, snippet: '```\n\n```', select: [4, 4] },
  { id: 'table', label: 'Table', icon: 'table', keywords: 'grid rows columns cells', meta: '2×2', standalone: true, snippet: '| Column 1 | Column 2 |\n| --- | --- |\n|  |  |', select: [2, 10] },
  { id: 'more', label: 'More', icon: 'more', title: 'More blocks', children: [
    { id: 'divider', label: 'Divider', icon: 'divider', keywords: 'horizontal rule line hr separator', meta: '---', standalone: true, snippet: '---' },
    { id: 'image', label: 'Image', icon: 'image', keywords: 'picture photo media', meta: '![]()', standalone: true, snippet: '![alt](image.png)', select: [7, 16] },
    { id: 'math', label: 'Math block', icon: 'math', keywords: 'formula latex equation tex katex', meta: '$$', standalone: true, snippet: '$$\nx\n$$', select: [3, 4] },
    { id: 'mermaid', label: 'Mermaid diagram', icon: 'mermaid', keywords: 'chart graph flow diagram mermaid', meta: 'mermaid', standalone: true, snippet: `\`\`\`mermaid\n${SLASH_MERMAID_BODY}\n\`\`\`` }
  ] }
];
const SLASH_LEAVES = SLASH_BLOCKS.flatMap(item => item.children
  ? item.children.map(child => ({ ...child, keywords: `${child.keywords || ''} ${item.label} ${item.keywords || ''}` }))
  : [{ ...item }]);

// Extension projections are sanitized HTML, not the document. To toggle a task
// inside one we map the rendered checkbox back to the single marker character
// in the exact raw source slice. This tokenizer deliberately does NOT use the
// rich model's extension fallback (that is what put the task list in a raw
// block in the first place); it only lists the source's own list items so
// fences, escaped markers and prose cannot contribute phantom positions.
let rawTaskTokenizer = null;
function getRawTaskTokenizer() {
  return rawTaskTokenizer ??= new MarkdownIt({ html: true, linkify: false, typographer: false });
}
const RAW_TASK_LINE = /^(?:[ \t]*>[ \t]?)*[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+\[([ xX])\](?=[ \t]|$)/;
const RAW_TASK_MARKER = /^[ xX]$/;

// Return the source offset of each GFM task marker in `source`, in document
// order. A null result means the source could not be inspected safely; callers
// must then leave every checkbox disabled rather than guessing a position.
export function rawTaskMarkers(source) {
  if (typeof source !== 'string' || !source) return [];
  let tokens;
  const projected = source.startsWith('!!! ') ? source.replace(/^ {4}/gm, '') : source;
  try { tokens = getRawTaskTokenizer().parse(projected, {}); } catch { return null; }
  const starts = [0];
  for (let index = 0; index < source.length; index++) if (source[index] === '\n') starts.push(index + 1);
  const markers = [];
  for (const token of tokens) {
    if (token.type !== 'list_item_open' || !Array.isArray(token.map)) continue;
    const start = starts[token.map[0]];
    if (!Number.isInteger(start) || start < 0 || start > source.length) return null;
    let end = source.indexOf('\n', start);
    if (end < 0) end = source.length;
    const line = source.slice(start, end).replace(/\r$/, '');
    const match = RAW_TASK_LINE.exec(line);
    if (!match) continue;
    const bracket = match[0].lastIndexOf('[');
    if (bracket < 0) return null;
    const offset = start + bracket + 1;
    if (!RAW_TASK_MARKER.test(source.slice(offset, offset + 1))) return null;
    markers.push({ offset, checked: match[1] !== ' ' });
  }
  return markers;
}

// Explicit source-grapheme policy for collapsed Delete/Backspace. A bookmark
// may be non-collapsed in source even when its projected ProseMirror selection
// collapsed at a non-injective syntax boundary; in that case the caller uses
// the logical interval instead of this helper.
const graphemes = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;
function graphemeUnit(text, position, backward) {
  if (backward) {
    if (position <= 0) return null;
    const floor = Math.max(0, position - 64);
    // Printable ASCII resets contextual rules such as regional-indicator
    // pairing. If the final cluster touches that boundary, verify it from
    // the full prefix so combining marks and arbitrarily long clusters work.
    const ascii = text.slice(floor, position).search(/[ -~]/);
    const origin = ascii < 0 ? 0 : floor + ascii;
    let start = graphemes?.segment(text.slice(origin, position)).containing(position - origin - 1)?.index;
    if (start !== undefined) {
      if (start || !origin) start += origin;
      else start = graphemes.segment(text.slice(0, position)).containing(position - 1)?.index;
    }
    const fallback = /[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(text.slice(Math.max(0, position - 2), position)) ? 2 : 1;
    return { from: start ?? position - fallback, to: position };
  }
  if (position >= text.length) return null;
  const boundary = position + 64, splitPair = text.charCodeAt(boundary) >= 0xdc00 && text.charCodeAt(boundary) <= 0xdfff;
  const slice = text.slice(position, boundary + Number(splitPair));
  let length = graphemes?.segment(slice).containing(0)?.segment.length;
  if (length === slice.length && position + length < text.length) {
    length = graphemes.segment(text.slice(position)).containing(0)?.segment.length;
  }
  length ??= text.codePointAt(position) > 0xffff ? 2 : 1;
  return { from: position, to: position + length };
}

function button(label, action) {
  const button = document.createElement('button'); button.type = 'button'; button.className = 'button small'; button.textContent = label;
  button.addEventListener('mousedown', event => event.preventDefault());
  button.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); action(); }); return button;
}
// Raw author HTML must never be handed to DOMParser: an inert document can
// still start image/iframe/style resource loads in some webviews. This small
// scanner only reads tag structure from the string and never constructs a
// browsing context. It deliberately keeps raw-text element bodies opaque and
// drops comments/declarations, so hidden markup cannot masquerade as images.
const HTML_RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext']);
const HTML_VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
function scanHtmlTokens(source) {
  const text = String(source || ''), lower = text.toLowerCase(), tokens = [];
  const isSpace = character => character === ' ' || character === '\t' || character === '\n' || character === '\r' || character === '\f';
  let index = 0;
  while (index < text.length) {
    const open = text.indexOf('<', index);
    if (open < 0) { tokens.push({ type: 'text', value: text.slice(index) }); break; }
    if (open > index) tokens.push({ type: 'text', value: text.slice(index, open) });
    index = open;
    if (text.startsWith('<!--', index)) {
      const end = text.indexOf('-->', index + 4);
      index = end < 0 ? text.length : end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', index)) {
      const end = text.indexOf(']]>', index + 9);
      index = end < 0 ? text.length : end + 3;
      continue;
    }
    if (text.startsWith('<!', index) || text.startsWith('<?', index)) {
      const end = text.indexOf('>', index + 2);
      index = end < 0 ? text.length : end + 1;
      continue;
    }
    if (text[index + 1] === '/') {
      let cursor = index + 2;
      while (cursor < text.length && isSpace(text[cursor])) cursor++;
      const start = cursor;
      while (cursor < text.length && /[A-Za-z0-9:_-]/.test(text[cursor])) cursor++;
      const name = lower.slice(start, cursor);
      const end = text.indexOf('>', cursor);
      index = end < 0 ? text.length : end + 1;
      if (name) tokens.push({ type: 'end', name });
      continue;
    }
    if (!/[A-Za-z]/.test(text[index + 1] || '')) { index++; continue; }
    let cursor = index + 1;
    const nameStart = cursor;
    while (cursor < text.length && /[A-Za-z0-9:_-]/.test(text[cursor])) cursor++;
    const name = lower.slice(nameStart, cursor);
    const attrs = new Map();
    let selfClosing = false;
    while (cursor < text.length) {
      while (cursor < text.length && isSpace(text[cursor])) cursor++;
      if (cursor >= text.length) break;
      if (text[cursor] === '>') { cursor++; break; }
      if (text[cursor] === '/') { selfClosing = true; cursor++; continue; }
      const attributeStart = cursor;
      while (cursor < text.length && !isSpace(text[cursor]) && !/[=>/]/.test(text[cursor])) cursor++;
      if (cursor === attributeStart) { cursor++; continue; }
      const attribute = lower.slice(attributeStart, cursor);
      while (cursor < text.length && isSpace(text[cursor])) cursor++;
      let value = '';
      if (text[cursor] === '=') {
        cursor++;
        while (cursor < text.length && isSpace(text[cursor])) cursor++;
        const quote = text[cursor];
        if (quote === '"' || quote === "'") {
          cursor++;
          const valueStart = cursor;
          while (cursor < text.length && text[cursor] !== quote) cursor++;
          value = text.slice(valueStart, cursor);
          if (cursor < text.length) cursor++;
        } else {
          const valueStart = cursor;
          while (cursor < text.length && !isSpace(text[cursor]) && text[cursor] !== '>') cursor++;
          value = text.slice(valueStart, cursor);
        }
      } else if (cursor < text.length && text[cursor] !== '>') {
        // HTML boolean attribute. Leave the cursor on the next delimiter.
      }
      if (!attrs.has(attribute)) attrs.set(attribute, decodeHTMLAttribute(value));
    }
    const tag = { type: 'start', name, attrs, selfClosing: selfClosing || HTML_VOID_TAGS.has(name) };
    tokens.push(tag);
    index = cursor;
    if (HTML_RAW_TEXT_TAGS.has(name) && !tag.selfClosing) {
      if (name === 'plaintext') {
        if (index < text.length) tokens.push({ type: 'text', value: text.slice(index) });
        index = text.length;
        break;
      }
      const close = lower.indexOf(`</${name}`, index);
      if (close < 0) {
        if (index < text.length) tokens.push({ type: 'text', value: text.slice(index) });
        index = text.length;
        break;
      }
      if (close > index) tokens.push({ type: 'text', value: text.slice(index, close) });
      index = close;
    }
  }
  return tokens;
}
const IMAGE_IDENTITY_ATTRIBUTES = ['alt', 'title', 'width', 'height', 'class'];
function imageFingerprint(attrs) {
  const value = name => attrs instanceof Map ? (attrs.get(name) ?? '') : (attrs.getAttribute?.(name) ?? '');
  return IMAGE_IDENTITY_ATTRIBUTES.map(name => `${name}=${value(name)}`).join('\u0000');
}
function selectionAt(doc, anchor, head = anchor) {
  const a = Math.max(0, Math.min(anchor, doc.content.size)), h = Math.max(0, Math.min(head, doc.content.size));
  return TextSelection.between(doc.resolve(a), doc.resolve(h));
}

export function createRichEditor(parent, options) {
  let model = parseSource(options.content), view;
  let fullReplacementUndoModel = null;
  let revision = 0, bookmark = null, tabSelection = null, commitOutcome = null, pendingTail = false;
  let linkClickTimer = 0;
  const headingMetadata = createHeadingMetadata();
  headingMetadata.read(model);
  const refreshers = new Set(), mediaRefreshers = new Set(), mediaOnResume = new Set(), mediaOnSuspend = new Set();
  let suspended = false;
  const widgets = new Map();
  const fenceInfoSync = new WeakMap();
  const pendingFenceInfo = new Set();
  let fenceInfoFrame = 0;
  function queueFenceInfo(fn) {
    pendingFenceInfo.add(fn);
    if (!fenceInfoFrame) {
      fenceInfoFrame = requestAnimationFrame(() => {
        fenceInfoFrame = 0;
        const batch = Array.from(pendingFenceInfo);
        pendingFenceInfo.clear();
        for (const callback of batch) callback();
      });
    }
  }
  const widgetObserver = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver(entries => {
      for (const entry of entries) widgets.get(entry.target)?.setVisible(entry.isIntersecting);
    }, { root: options.scroller || null, rootMargin: '400px' })
    : null;
  function viewportWork(dom) {
    let visible = !widgetObserver, pending = null, running, timer = 0;
    const visibilityCallbacks = new Set();
    function pause() {
      if (timer) clearTimeout(timer);
      timer = 0;
    }
    function run(printing = false) {
      pause();
      if (suspended || !pending) return running;
      const { work } = pending;
      pending = null;
      running = work(printing);
      return running;
    }
    function flush(printing = false) {
      if (suspended || !pending) return running;
      if (printing || !pending.delay) return run(printing);
      if (!timer) timer = setTimeout(run, pending.delay);
      return running;
    }
    const widget = {
      schedule(work, { force = false, delay = 0 } = {}) {
        pause();
        pending = { work, delay };
        if (visible || force) return flush();
      },
      isVisible: () => visible,
      onVisible(fn) {
        visibilityCallbacks.add(fn);
        if (visible && dom.isConnected) fn();
        return () => visibilityCallbacks.delete(fn);
      },
      setVisible(next) {
        visible = next;
        if (visible) {
          for (const fn of visibilityCallbacks) fn();
          flush();
        } else pause();
      },
      pause,
      resume() {
        if (visible) {
          for (const fn of visibilityCallbacks) fn();
          flush();
        }
      },
      flush,
      dispose() {
        pause();
        widgetObserver?.unobserve(dom);
        widgets.delete(dom);
        visibilityCallbacks.clear();
        pending = null;
      }
    };
    widgets.set(dom, widget);
    widgetObserver?.observe(dom);
    return widget;
  }
  // The observer narrows gutter discovery to mounted, visible tables. A point
  // probe below covers the first frame before observer delivery after layout.
  const nearbyTables = new Set(), awaitingTableObservation = new Set();
  let mountedTables = 0, tableGeometryUntil = 0;
  function updateTableEdges(wrapper) {
    const remaining = wrapper.scrollWidth - wrapper.clientWidth - wrapper.scrollLeft;
    wrapper.classList.toggle('clipped-left', wrapper.scrollLeft > 1);
    wrapper.classList.toggle('clipped-right', remaining > 1);
  }
  const tableSize = new ResizeObserver(entries => {
    const wrappers = new Set();
    for (const entry of entries) {
      const wrapper = entry.target.closest('.tableWrapper');
      if (wrapper?.isConnected) wrappers.add(wrapper);
    }
    if (!wrappers.size) return;
    // Batch all layout reads before classList writes to avoid N interleaved reflows.
    const states = [];
    for (const wrapper of wrappers) {
      const scrollLeft = wrapper.scrollLeft;
      const remaining = wrapper.scrollWidth - wrapper.clientWidth - scrollLeft;
      states.push([wrapper, scrollLeft > 1, remaining > 1]);
    }
    for (const [wrapper, left, right] of states) {
      wrapper.classList.toggle('clipped-left', left);
      wrapper.classList.toggle('clipped-right', right);
    }
  });
  const tableObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
    for (const entry of entries) {
      awaitingTableObservation.delete(entry.target);
      if (entry.isIntersecting && entry.target.isConnected) nearbyTables.add(entry.target);
      else nearbyTables.delete(entry.target);
    }
  }, { root: parent.closest('.reader-scroll'), rootMargin: '60px' }) : null;
  function tableView(node, editorView, getPos) {
    const table = new TableView(node, 80);
    table.dom.addEventListener('folio:expand-table', event => {
      if (!options.isLocked()) attachExpandedTable(table.dom, getPos, event.detail);
    });
    const updateDeferredLayout = node => {
      const simple = node.childCount <= 8 && node.content.content.every(row =>
        row.childCount <= 6 && row.content.content.every(cell => {
          const paragraph = cell.firstChild;
          return cell.childCount === 1 && paragraph.type === schema.nodes.paragraph && paragraph.content.size <= 60 &&
            paragraph.content.content.every(child => child.isText);
        }));
      table.dom.classList.toggle('folio-deferred-table', simple);
      if (simple) table.dom.style.setProperty('--estimated-table-rows', node.childCount);
      else table.dom.style.removeProperty('--estimated-table-rows');
    };
    updateDeferredLayout(node);
    const update = table.update.bind(table);
    table.update = next => {
      if (!update(next)) return false;
      updateDeferredLayout(next);
      return true;
    };
    const ignoreMutation = table.ignoreMutation.bind(table);
    table.ignoreMutation = mutation => {
      if (mutation.target === table.dom && mutation.type === 'childList' && [...mutation.addedNodes, ...mutation.removedNodes].every(node => node.nodeType === 1 && node.classList.contains('block-tools'))) return true;
      if (mutation.target === table.dom && mutation.type === 'attributes' && ['class', 'style', 'data-block-tools', 'data-block-tools-flush'].includes(mutation.attributeName)) return true;
      if (mutation.target instanceof Element && mutation.target.closest('.block-tools')) return true;
      return ignoreMutation(mutation);
    };
    const grid = table.dom.querySelector('table');
    tableSize.observe(table.dom);
    tableSize.observe(grid);
    table.dom.addEventListener('scroll', () => updateTableEdges(table.dom), {passive:true});
    mountedTables++;
    if (tableObserver) {
      awaitingTableObservation.add(table.dom);
      tableObserver.observe(table.dom);
    }
    table.destroy = () => {
      tableSize.unobserve(table.dom);
      tableSize.unobserve(grid);
      mountedTables--;
      tableObserver?.unobserve(table.dom);
      awaitingTableObservation.delete(table.dom);
      nearbyTables.delete(table.dom);
    };
    return table;
  }

  // A logical bookmark keeps the exact source endpoints selected in the source
  // presentation, the source revision they belong to, and the actual
  // ProseMirror selection after projection normalization. Source and rich
  // positions are not bijective, so re-deriving endpoints from the DOM would
  // silently lose delimiters/entity spellings.
  function bookmarkRange(state = view?.state) {
    if (!bookmark || bookmark.revision !== revision || bookmark.source !== model.source) return null;
    if (!state) return { from: Math.min(bookmark.anchor, bookmark.head), to: Math.max(bookmark.anchor, bookmark.head), all: bookmark.all };
    if (bookmark.all) return state.selection instanceof AllSelection ? { from: 0, to: model.source.length, all: true } : null;
    const selection = state.selection;
    if (!(selection instanceof TextSelection) || selection.anchor !== bookmark.pmAnchor || selection.head !== bookmark.pmHead) return null;
    return { from: Math.min(bookmark.anchor, bookmark.head), to: Math.max(bookmark.anchor, bookmark.head), all: false };
  }
  function setBookmark(anchor, head, state, all = false) {
    bookmark = { revision, source: model.source, anchor, head, pmAnchor: state.selection.anchor, pmHead: state.selection.head, all };
  }
  function releaseBookmark() { bookmark = null; }

  // Verified ordinary rich selection endpoints. Cross-owner ranges (cells,
  // prose blocks, atoms) are accepted only when both endpoints round-trip
  // exactly; ambiguous endpoints stay with the native ProseMirror path.
  function verifiedSourceRange(from, to) {
    if (!Number.isInteger(from) || !Number.isInteger(to) || to < from) return null;
    const start = richMapping(model, from, { bias: 'right' });
    const end = richMapping(model, to, { bias: 'left' });
    if (!start.exact || start.confidence !== 'exact' || !start.owner || start.owner.confidence !== 'exact' || start.owner.supported === false) return null;
    if (!end.exact || end.confidence !== 'exact' || !end.owner || end.owner.confidence !== 'exact' || end.owner.supported === false) return null;
    if (start.source > end.source) return null;
    const backStart = sourceMapping(model, start.source, { bias: 'right' });
    const backEnd = sourceMapping(model, end.source, { bias: 'left' });
    if (!backStart.exact || backStart.confidence !== 'exact' || backStart.pm !== from) return null;
    if (!backEnd.exact || backEnd.confidence !== 'exact' || backEnd.pm !== to) return null;
    return { from: start.source, to: end.source, startOwner: start.owner.id, endOwner: end.owner.id };
  }
  function logicalRange(state = view?.state) {
    const bookmarked = bookmarkRange(state);
    if (bookmarked) return { ...bookmarked, collapsed: bookmarked.from === bookmarked.to };
    if (state.selection instanceof AllSelection) return { from: 0, to: model.source.length, all: true, collapsed: false };
    if (state.selection instanceof TextSelection && !state.selection.empty) {
      const verified = verifiedSourceRange(state.selection.from, state.selection.to);
      if (verified) return { ...verified, all: false, collapsed: false };
    }
    return null;
  }

  function isTabCellSelection(selection) {
    return Boolean(tabSelection) && selection.from === tabSelection.from && selection.to === tabSelection.to &&
      selection.anchor === tabSelection.anchor && selection.head === tabSelection.head;
  }

  // A source splice is only safe inside a cell. Replacing a range that spans
  // two cells (or leaves the table) deletes delimiters and changes the column
  // count, so those gestures are refused rather than corrupting the table.
  function crossesTableCells(state = view?.state) {
    if (!state) return false;
    const selection = state.selection;
    if (selection.empty || selection instanceof AllSelection) return false;
    if (selection instanceof CellSelection) return true;
    if (selection instanceof NodeSelection && selection.node.type === schema.nodes.table) return false;
    if (!(selection instanceof TextSelection)) return false;
    return crossesTableRange(selection.$from, selection.$to);
  }
  function crossesTableRange($from, $to) {
    const start = cellAround($from), end = cellAround($to);
    if (start || end) return start?.pos !== end?.pos;
    // A prose -> prose selection may still enclose a whole table.
    let enclosure = false;
    $from.doc.nodesBetween($from.pos, $to.pos, node => { if (node.type === schema.nodes.table) enclosure = true; });
    return enclosure;
  }

  // The incremental candidate shares the original nodes outside the edited
  // block. Dispatch its one replacement so the view can keep the rest of
  // the document and its position maps.
  function localSourceTransaction(candidate) {
    const { doc } = view.state;
    if (doc.childCount !== candidate.doc.childCount) return null;
    const start = doc.content.findDiffStart(candidate.doc.content);
    if (start === null) return view.state.tr;
    const pos = doc.resolve(start), index = pos.index(0);
    if (index >= doc.childCount) return null;
    const from = pos.depth ? pos.before(1) : pos.pos;
    const tr = view.state.tr.replaceWith(from, from + doc.child(index).nodeSize, candidate.doc.child(index));
    return tr.doc.eq(candidate.doc) ? tr : null;
  }

  function preserveSelectionForTransaction(tr, previousSelection, candidate, fallbackSelection) {
    try {
      if (previousSelection instanceof AllSelection) return new AllSelection(tr.doc);
      const unchangedSize = tr.doc.content.size === view.state.doc.content.size;
      if (previousSelection instanceof CellSelection) {
        const anchorResult = tr.mapping.mapResult(previousSelection.$anchorCell.pos, 1);
        const headResult = tr.mapping.mapResult(previousSelection.$headCell.pos, 1);
        const anchorPos = !anchorResult.deleted ? anchorResult.pos : (unchangedSize ? previousSelection.$anchorCell.pos : -1);
        const headPos = !headResult.deleted ? headResult.pos : (unchangedSize ? previousSelection.$headCell.pos : -1);
        const anchorRole = anchorPos >= 0 ? tr.doc.nodeAt(anchorPos)?.type.spec.tableRole : null;
        const headRole = headPos >= 0 ? tr.doc.nodeAt(headPos)?.type.spec.tableRole : null;
        if ((anchorRole === 'cell' || anchorRole === 'header_cell') && (headRole === 'cell' || headRole === 'header_cell')) {
          return CellSelection.create(tr.doc, anchorPos, headPos);
        }
      } else if (previousSelection instanceof NodeSelection) {
        const result = tr.mapping.mapResult(previousSelection.from, 1);
        const pos = !result.deleted ? result.pos : (unchangedSize ? previousSelection.from : -1);
        if (pos >= 0 && tr.doc.nodeAt(pos)?.type === previousSelection.node.type) {
          return NodeSelection.create(tr.doc, pos);
        }
      } else if (previousSelection instanceof TextSelection) {
        if (unchangedSize && previousSelection.anchor <= tr.doc.content.size && previousSelection.head <= tr.doc.content.size) {
          const $anchor = tr.doc.resolve(previousSelection.anchor);
          const $head = tr.doc.resolve(previousSelection.head);
          if ($anchor.parent.type === previousSelection.$anchor.parent.type && $head.parent.type === previousSelection.$head.parent.type) {
            return TextSelection.create(tr.doc, previousSelection.anchor, previousSelection.head);
          }
        }
      }
    } catch {}
    const pmAnchor = sourceToRich(candidate, fallbackSelection.anchor);
    const pmHead = sourceToRich(candidate, fallbackSelection.head);
    return TextSelection.between(tr.doc.resolve(pmAnchor), tr.doc.resolve(pmHead));
  }

  function commitCandidate(candidate, nextSelection, typing, sourceEdit, incremental, preserveSelection = false, directTr = null) {
    const previousSelection = preserveSelection ? view.state.selection : null;
    const previousBookmark = preserveSelection && bookmarkRange(view.state) ? { ...bookmark } : null;
    const previousStoredMarks = preserveSelection ? view.state.storedMarks : null;
    const previousTabSelection = preserveSelection && tabSelection ? { ...tabSelection } : null;
    const scroller = preserveSelection ? (options.scroller || null) : null;
    const scrollTop = scroller ? scroller.scrollTop : null;
    const scrollLeft = scroller ? scroller.scrollLeft : null;
    let tr;
    try {
      tr = directTr
        || (incremental && localSourceTransaction(candidate))
        || view.state.tr.replaceWith(0, view.state.doc.content.size, candidate.doc.content);
      if (preserveSelection) {
        tr = tr.setSelection(preserveSelectionForTransaction(tr, previousSelection, candidate, nextSelection));
        if (previousStoredMarks) tr = tr.setStoredMarks(previousStoredMarks);
      } else {
        const pmAnchor = sourceToRich(candidate, nextSelection.anchor);
        const pmHead = sourceToRich(candidate, nextSelection.head);
        tr = tr.setSelection(TextSelection.between(tr.doc.resolve(pmAnchor), tr.doc.resolve(pmHead)));
      }
      tr.setMeta('folio-source-commit', {
        model: candidate,
        selection: nextSelection,
        typing,
        sourceEdit,
        preserveSelection,
        undoGroup: preserveSelection ? (taskDrag?.undoGroup || null) : null,
        previousBookmark,
        previousTabSelection
      });
    } catch {
      options.message('This edit could not be applied as an exact source change. The previous document is preserved.');
      return false;
    }
    // dispatchTransaction applies appendTransaction and verifies the result
    // before adopting the canonical model. A divergent repair fails closed
    // there and reports the explicit outcome through commitOutcome.
    commitOutcome = null;
    try { view.dispatch(tr); }
    catch {
      options.message('This edit could not be applied as an exact source change. The previous document is preserved.');
      return false;
    }
    if (preserveSelection && scroller && (scroller.scrollTop !== scrollTop || scroller.scrollLeft !== scrollLeft)) {
      const behavior = scroller.style.scrollBehavior;
      scroller.style.scrollBehavior = 'auto';
      scroller.scrollTop = scrollTop;
      scroller.scrollLeft = scrollLeft;
      scroller.style.scrollBehavior = behavior;
    }
    return commitOutcome === true;
  }

  // One source-first replacement path used by typed input, Delete/Backspace,
  // Enter over a selection, paste and cut. It checks Lock/size before parsing
  // or committing, splices only the exact source interval, reparses the
  // candidate, and commits the canonical parse through the existing view.
  function replaceLogicalSelection(insert, origin = 'typing', explicitRange = null, nextSelection = null, taskTarget = null) {
    if (options.isLocked()) return { handled: true, committed: false };
    const range = explicitRange || logicalRange(view.state);
    if (!range || range.all && explicitRange && explicitRange.all === false) return { handled: false, committed: false };
    const from = range.from, to = range.to;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to > model.source.length || from > to) {
      options.message('This edit could not be applied as an exact source change. The previous document is preserved.');
      return { handled: true, committed: false };
    }
    if (!budget.allowsReplacement(model.source, from, to, insert)) {
      options.message(budget.message);
      return { handled: true, committed: false };
    }
    let patched;
    try {
      patched = applySourcePatches(model.source, [{ from, to, insert, expected: model.source.slice(from, to) }]);
    } catch {
      options.message('This edit could not be applied as an exact source change. The previous document is preserved.');
      return { handled: true, committed: false };
    }
    let parsed, incremental = false, directTr = null;
    try {
      let sourceEdit = model.sourceEdit;
      if (sourceEdit) {
        const delta = insert.length - (to - from);
        sourceEdit = { from: from < sourceEdit.from ? Math.min(from, sourceEdit.from + delta) : sourceEdit.from,
          to: to <= sourceEdit.to ? sourceEdit.to + delta : Math.max(from + insert.length, sourceEdit.to) };
      }
      if (!sourceEdit && origin === 'task' && taskTarget) {
        if (taskTarget.kind === 'list_item') {
          const itemNode = view.state.doc.nodeAt(taskTarget.pos);
          if (itemNode && itemNode.type === schema.nodes.list_item && itemNode.attrs.checked !== null) {
            directTr = view.state.tr.setNodeMarkup(taskTarget.pos, null, { ...itemNode.attrs, checked: insert !== ' ' });
            parsed = tryTaskToggle(model, { pos: taskTarget.pos, from, to, insert, doc: directTr.doc });
            if (!parsed) directTr = null;
          }
        } else if (taskTarget.kind === 'raw_block' && Number.isInteger(taskTarget.pmOffset)) {
          directTr = view.state.tr.insertText(insert, taskTarget.pmOffset, taskTarget.pmOffset + 1);
          parsed = tryRawTaskToggle(model, { pos: taskTarget.pos, from, to, insert, doc: directTr.doc });
          if (!parsed) directTr = null;
        }
      }
      if (!parsed) {
        if (sourceEdit) {
          editDebug.reason = '';
          parsed = trySourceCardEdit(model, { from, to, insert });
        } else parsed = trySourceEdit(model, { from, to, insert });
      }
      if (parsed) { incremental = true; editDebug.sourceFast++; }
      else {
        if (!editDebug.reason && sourceEdit) editDebug.reason = 'source-card';
        editDebug.sourceFallback++;
        parsed = parseSource(patched.source, sourceEdit);
      }
    }
    catch {
      options.message('This edit could not be applied as an exact source change. The previous document is preserved.');
      return { handled: true, committed: false };
    }
    // Command insertions may want the caret inside the syntax they just added
    // (for example the URL of a new link). Offsets are relative to `insert` so
    // the caller never has to reason about the surrounding source bytes.
    const preserveSelection = origin === 'task' && !nextSelection;
    let anchor, head;
    if (preserveSelection) {
      const current = sourceSelection(view.state);
      const delta = insert.length - (to - from);
      const shiftPos = pos => Math.max(0, Math.min(patched.source.length,
        pos <= from ? pos : pos >= to ? pos + delta : from + insert.length));
      anchor = shiftPos(current.anchor);
      head = shiftPos(current.head);
    } else {
      const relativeAnchor = nextSelection ? nextSelection.anchor : insert.length;
      const relativeHead = nextSelection ? nextSelection.head : insert.length;
      anchor = Math.max(0, Math.min(patched.source.length, from + relativeAnchor));
      head = Math.max(0, Math.min(patched.source.length, from + relativeHead));
    }
    const committed = commitCandidate(parsed, { anchor, head }, origin === 'typing' || origin === 'paste', { from, to, insert }, incremental, preserveSelection, directTr);
    return { handled: true, committed };
  }

  const sourceSelection = state => {
    if (bookmarkRange(state)) return { anchor: bookmark.anchor, head: bookmark.head };
    const anchor = richToSource(model, state.selection.anchor);
    return { anchor, head: state.selection.empty ? anchor : richToSource(model, state.selection.head) };
  };
  // In-buffer source access for links, math and images. The Markdown buffer
  // stays the truth; these helpers only select the exact syntax range in the
  // shared source projection for direct typing. No modal, no separate edit
  // session. Lock and undo are preserved by the shell entry.
  // Open a destination for editing in place. The exact Markdown range is
  // replaced through the source-preserving commit; there is no mode switch.
  async function editDestination({ title, current, from, to, fallbackFrom, fallbackTo }) {
    if (options.isLocked()) return;
    if (!options.editValue) { options.revealSource?.(fallbackFrom, fallbackTo); return; }
    const source = model.source;
    const next = await options.editValue({ title, value: current });
    if (view.isDestroyed || options.isLocked() || model.source !== source) return;
    if (next === null || next === undefined || next === current) return;
    const outcome = replaceLogicalSelection(next, 'command', { from, to, all: false, collapsed: false });
    if (!outcome.committed) options.message?.('That change could not be applied to the Markdown source.');
  }
  // Locate an inline Markdown destination by syntax, not by searching for its
  // decoded value (which may occur in the label or contain escaped characters).
  function inlineDestination(open, limit) {
    const source = model.source;
    if (source.slice(open, open + 2) !== '](') return null;
    let start = open + 2;
    while (start < limit && /[ \t\n]/.test(source[start])) start++;
    const angle = source[start] === '<';
    if (angle) start++;
    let depth = 0;
    for (let i = start; i < limit; i++) {
      const ch = source[i];
      if (ch === '\\') { i++; continue; }
      if (angle && ch === '>') return { from: start, to: i, current: source.slice(start, i) };
      if (!angle && ch === '(') { depth++; continue; }
      if (!angle && ch === ')' && depth > 0) { depth--; continue; }
      if (!angle && (ch === ')' || /\s/.test(ch))) return { from: start, to: i, current: source.slice(start, i) };
    }
    return null;
  }
  function destinationRange(from, to) {
    let verified = verifiedSourceRange(from, to);
    if (!verified) {
      const start = richMapping(model, from, { bias: 'right' });
      const end = richMapping(model, to, { bias: 'left' });
      if (!start.exact || !end.exact || !start.owner || start.owner.id !== end.owner?.id ||
          start.source > end.source || model.source.slice(start.source, end.source) !== model.doc.textBetween(from, to)) return null;
      verified = { from: start.source, to: end.source };
    }
    const close = model.source.indexOf('](', Math.max(verified.from, verified.to - 1));
    if (close < 0 || close > verified.to + 1) return null;
    return inlineDestination(close, model.source.length);
  }
  function linkDestinationAt(pos, href) {
    const $pos = view.state.doc.resolve(pos), ranges = [];
    $pos.parent.forEach((child, offset) => {
      if (schema.marks.link.isInSet(child.marks)?.attrs.href === href) ranges.push({ from: $pos.start() + offset, to: $pos.start() + offset + child.nodeSize });
    });
    const index = ranges.findIndex(range => range.from <= pos && range.to >= pos);
    if (index < 0) return null;
    let from = ranges[index].from, to = ranges[index].to;
    for (let i = index - 1; i >= 0 && ranges[i].to === from; i--) from = ranges[i].from;
    for (let i = index + 1; i < ranges.length && ranges[i].from === to; i++) to = ranges[i].to;
    return destinationRange(from, to);
  }
  function revealCurrentSelection() {
    if (options.isLocked() || !options.revealSource) return;
    try {
      const selection = sourceSelection(view.state);
      options.revealSource(selection.anchor, selection.head);
    } catch {}
  }
  // Formatting commands that author Markdown syntax (Link, Image, Math) write
  // through the same exact-source path as typing, so the bytes stay predictable
  // and the shell's undo history remains authoritative. The returned range is
  // verified against the ledger; an ambiguous projection falls back to the
  // existing "reveal source" affordance rather than guessing an offset.
  function commandSourceRange() {
    const bookmarked = bookmarkRange(view.state);
    if (bookmarked) return bookmarked.all
      ? { from: 0, to: model.source.length }
      : { from: bookmarked.from, to: bookmarked.to };
    const selection = view.state.selection;
    if (!(selection instanceof TextSelection)) return null;
    if (!selection.empty) {
      const verified = verifiedSourceRange(selection.from, selection.to);
      return verified ? { from: verified.from, to: verified.to } : null;
    }
    const mapped = richMapping(model, selection.head, { bias: 'right' });
    if (!mapped || !mapped.exact || mapped.confidence !== 'exact' || !mapped.owner) return null;
    if (mapped.owner.confidence !== 'exact' || mapped.owner.supported === false) return null;
    if (!Number.isInteger(mapped.source)) return null;
    return { from: mapped.source, to: mapped.source };
  }
  function looksLikeDestination(text) {
    if (!text || /\s/.test(text) || !safeDestination(text)) return false;
    return /^(?:[a-z][a-z\d+.-]*:\S+|\/\/\S+|\/{1,2}\S*|\.{1,2}\/\S+|[\w.-]+\/[\w./-]*)$/i.test(text);
  }
  function markdownLinkDestination(url) {
    return url.replace(/[\\\s<>|]/g, encodeURIComponent).replace(/&/g, '&amp;');
  }
  async function editLink() {
    if (previewTarget()) return false;
    if (options.isLocked() || !options.editValue || model.sourceEdit) return;
    captureDOMSelection();
    const { $from, $to } = view.state.selection;
    if (!$from.sameParent($to) || !$from.parent.inlineContent || $from.parent.type.spec.code) return;
    const activeLink = schema.marks.link.isInSet($from.marks());
    const destination = activeLink && linkDestinationAt($from.pos, activeLink.attrs.href);
    if (activeLink && !destination) {
      options.message?.('Use Edit Markdown to change this link.');
      return;
    }
    const atTail = pendingTail && $from.parent.content.size === 0 && view.state.selection.empty;
    const range = destination || (atTail || !model.source
      ? { from: model.source.length, to: model.source.length }
      : commandSourceRange());
    if (!range) { options.message?.('Place the caret or select text within a single paragraph.'); return; }
    const source = model.source, atRevision = revision;
    const selected = source.slice(range.from, range.to);
    const value = await options.editValue({
      title: destination ? 'Edit link' : 'Insert link',
      value: destination ? activeLink.attrs.href : looksLikeDestination(selected) ? selected : '',
      placeholder: 'https://example.org', validateUrl: safeDestination
    });
    if (suspended || view.isDestroyed || options.isLocked() || revision !== atRevision || model.source !== source) return;
    if (!value || destination && value === activeLink.attrs.href) { view.focus(); return; }
    const url = markdownLinkDestination(value);
    const address = /[()]/.test(url) ? '<' + url + '>' : url;
    let insert = address;
    if (destination) {
      // The existing angle brackets, when present, are outside the edit range.
      if (source[range.from - 1] === '<') insert = url;
    } else {
      const plainLabel = text => text.replace(/[\\\[\]\x60*_~|<>]/g, '\\$&');
      const wrap = label => '[' + label + '](' + address + ')';
      insert = wrap(selected || plainLabel(value));
      const tokens = getRawTaskTokenizer().parseInline(insert, {})[0].children;
      if (tokens[0]?.type !== 'link_open' || tokens.at(-1)?.type !== 'link_close' || tokens.filter(token => token.type === 'link_open').length !== 1) {
        insert = wrap(plainLabel($from.parent.textBetween($from.parentOffset, $to.parentOffset) || value));
      }
    }
    if (atTail && source && !source.endsWith('\n\n')) insert = (source.endsWith('\n') ? '\n' : '\n\n') + insert;
    if (replaceLogicalSelection(insert, 'command', range).committed) pendingTail = false;
    view.focus();
  }
  function insertCommandSyntax(name) {
    const range = commandSourceRange();
    if (!range) return false;
    const selected = model.source.slice(range.from, range.to);
    let insert, anchor, head;
    if (name === 'image') {
      if (selected && looksLikeDestination(selected)) {
        insert = `![image](${selected})`;
        anchor = 2; head = 2 + 'image'.length;
      } else if (selected) {
        insert = `![${selected}](image.png)`;
        const start = insert.lastIndexOf('image.png');
        anchor = start; head = start + 'image.png'.length;
      } else {
        insert = '![alt](image.png)';
        anchor = 2; head = 2 + 'alt'.length;
      }
    } else if (name === 'math') {
      if (selected) {
        insert = `$${selected}$`;
        anchor = 1; head = 1 + selected.length;
      } else {
        insert = '$x$';
        anchor = 1; head = 2;
      }
    } else return false;
    const outcome = replaceLogicalSelection(insert, 'command', { from: range.from, to: range.to, all: false, collapsed: range.from === range.to }, { anchor, head });
    return outcome.committed;
  }
  const taskCheckboxes = new WeakMap();
  let taskDrag = null;
  let suppressTaskClick = null;

  function clearSuppressedTaskClick() {
    if (suppressTaskClick?.timer) clearTimeout(suppressTaskClick.timer);
    suppressTaskClick = null;
  }

  function consumeSuppressedTaskClick(checkbox) {
    if (suppressTaskClick?.checkbox !== checkbox) return false;
    clearSuppressedTaskClick();
    return true;
  }

  function taskListContainer(checkbox) {
    const rawPreview = checkbox.closest('.extension-preview');
    if (rawPreview) return rawPreview;
    let outer = checkbox.closest('ul, ol');
    let parentList = outer?.parentElement?.closest('ul, ol');
    while (parentList && view.dom.contains(parentList)) {
      outer = parentList;
      parentList = outer.parentElement?.closest('ul, ol');
    }
    return outer || view.dom;
  }

  function paintTaskCheckbox(checkbox, targetChecked) {
    if (!(checkbox instanceof HTMLInputElement) || !checkbox.isConnected || checkbox.disabled || options.isLocked()) return false;
    const control = taskCheckboxes.get(checkbox);
    if (!control) return false;
    return control.setChecked(targetChecked);
  }

  function startTaskDrag(checkbox, event) {
    if (options.isLocked() || checkbox.disabled || event.button !== 0 || event.pointerType === 'touch' ||
        event.ctrlKey || event.metaKey || event.altKey) return;
    const control = taskCheckboxes.get(checkbox);
    if (!control) return;
    clearSuppressedTaskClick();
    const targetChecked = !control.isChecked();
    taskDrag = {
      pointerId: event.pointerId,
      targetChecked,
      container: taskListContainer(checkbox),
      lastY: event.clientY,
      startX: event.clientX,
      visited: new Set([checkbox]),
      undoGroup: Symbol('task-drag')
    };
    const ok = control.setChecked(targetChecked);
    if (!ok) {
      taskDrag = null;
      return;
    }
    suppressTaskClick = { checkbox, timer: 0 };
  }

  function onTaskDragMove(event) {
    if (!taskDrag || event.pointerId !== taskDrag.pointerId) return;
    if (options.isLocked() || (event.buttons & 1) === 0) {
      endTaskDrag();
      return;
    }
    const hit = document.elementFromPoint(event.clientX, event.clientY);
    if (hit instanceof HTMLInputElement && !hit.disabled && taskCheckboxes.has(hit)) {
      taskDrag.container = taskListContainer(hit);
      if (!taskDrag.visited.has(hit)) {
        taskDrag.visited.add(hit);
        paintTaskCheckbox(hit, taskDrag.targetChecked);
      }
    }
    const boxes = [...taskDrag.container.querySelectorAll('li.task-item > input[type="checkbox"], input[type="checkbox"][data-task-index]')]
      .filter(box => box.isConnected && !box.disabled && taskCheckboxes.has(box));
    const entries = boxes.map(box => ({ box, rect: box.getBoundingClientRect() }))
      .filter(entry => entry.rect.width > 0 && entry.rect.height > 0);
    if (entries.length) {
      const minLeft = Math.min(...entries.map(entry => entry.rect.left));
      const maxRight = Math.max(...entries.map(entry => entry.rect.right));
      if (event.clientX >= minLeft - 48 && event.clientX <= Math.max(maxRight + 64, taskDrag.startX + 80)) {
        const minY = Math.min(taskDrag.lastY, event.clientY);
        const maxY = Math.max(taskDrag.lastY, event.clientY);
        const matched = entries.filter(entry => !taskDrag.visited.has(entry.box) &&
          entry.rect.bottom >= minY && entry.rect.top <= maxY);
        if (event.clientY < taskDrag.lastY) matched.reverse();
        for (const entry of matched) {
          taskDrag.visited.add(entry.box);
          paintTaskCheckbox(entry.box, taskDrag.targetChecked);
        }
      }
    }
    taskDrag.lastY = event.clientY;
  }

  function endTaskDrag(event) {
    if (!taskDrag) return;
    if (event && Number.isInteger(event.pointerId) && event.pointerId !== taskDrag.pointerId) return;
    taskDrag = null;
    options.checkpoint();
    if (suppressTaskClick && !suppressTaskClick.timer) {
      const pending = suppressTaskClick;
      pending.timer = setTimeout(() => {
        if (suppressTaskClick === pending) suppressTaskClick = null;
      }, 0);
    }
  }

  function onTaskDragSelectStart(event) {
    if (taskDrag) event.preventDefault();
  }

  // The checkbox lives in a list_item node view, but only one source byte is
  // allowed to change. Locate the verified `[ ]`/`[x]` marker through the
  // ledger so toggling never serializes the whole list (which used to drop
  // blank lines and turn a loose list tight).
  function listItemTaskMarker(pos) {
    let ledger;
    try { ledger = ledgerFor(model); }
    catch { return null; }
    const node = Number.isInteger(pos) ? view.state.doc.nodeAt(pos) : null;
    if (!node || node.type !== schema.nodes.list_item || node.attrs.checked === null) return null;
    const owner = ledger && ownerAtRichStart(ledger, pos, 'list_item');
    if (!owner) return null;
    let from = null;
    if (Number.isInteger(owner.taskMarkerOffset)) {
      from = owner.sourceFrom + owner.taskMarkerOffset;
    } else if (owner.confidence === 'exact') {
      const raw = model.source.slice(owner.sourceFrom, owner.sourceTo);
      const match = /^((?:[ \t]*>[ \t]?)*[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+)\[([ xX])\]/.exec(raw);
      if (match) from = owner.sourceFrom + match[1].length + 1;
    }
    if (!Number.isInteger(from) || from < 1 || from + 1 >= model.source.length) return null;
    if (model.source[from - 1] !== '[' || model.source[from + 1] !== ']' || !RAW_TASK_MARKER.test(model.source[from])) return null;
    const checked = model.source[from] !== ' ';
    if (checked !== Boolean(node.attrs.checked)) return null;
    return { pos, from, to: from + 1, checked };
  }
  function listItem(node, editor, getPos) {
    const dom = document.createElement('li'), contentDOM = document.createElement('div'); contentDOM.className = 'list-content';
    let checkbox;
    function setChecked(wanted) {
      if (options.isLocked()) { if (checkbox) checkbox.checked = Boolean(node.attrs.checked); return false; }
      const target = Boolean(wanted);
      if (target === Boolean(node.attrs.checked)) { if (checkbox) checkbox.checked = target; return true; }
      const marker = listItemTaskMarker(getPos());
      if (!marker) { if (checkbox) checkbox.checked = Boolean(node.attrs.checked); return false; }
      const outcome = replaceLogicalSelection(target ? 'x' : ' ', 'task', { from: marker.from, to: marker.to, all: false, collapsed: false }, null, { kind: 'list_item', pos: marker.pos });
      if (!outcome.committed) { if (checkbox) checkbox.checked = Boolean(node.attrs.checked); return false; }
      return true;
    }
    function update(next) {
      if (next.type !== node.type) return false;
      const completed = !node.attrs.checked && next.attrs.checked === true;
      node = next; dom.classList.toggle('task-item', node.attrs.checked !== null);
      dom.toggleAttribute('data-task-checked', node.attrs.checked === true);
      if (node.attrs.checked !== null) {
        if (!checkbox) {
          checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.contentEditable = 'false'; checkbox.setAttribute('aria-label', 'Toggle task'); dom.prepend(checkbox);
          taskCheckboxes.set(checkbox, { isChecked: () => Boolean(node.attrs.checked), setChecked });
          checkbox.addEventListener('pointerdown', event => startTaskDrag(checkbox, event));
          checkbox.addEventListener('mousedown', event => event.preventDefault());
          checkbox.addEventListener('click', event => {
            if (consumeSuppressedTaskClick(checkbox)) {
              event.preventDefault();
              event.stopPropagation();
            }
          });
          checkbox.addEventListener('change', () => setChecked(Boolean(checkbox.checked)));
        }
        checkbox.checked = node.attrs.checked; checkbox.disabled = options.isLocked();
      } else if (checkbox) { taskCheckboxes.delete(checkbox); checkbox.remove(); checkbox = null; }
      if (completed && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        for (const child of contentDOM.children) {
          if (!child.matches('ul,ol')) child.animate?.([{ opacity: .72 }, { opacity: 1 }],
            { duration: 140, easing: 'cubic-bezier(.2,.7,.3,1)' });
        }
      }
      return true;
    }
    dom.append(contentDOM); update(node);
    const refresh = () => { if (checkbox) checkbox.disabled = options.isLocked(); }; refreshers.add(refresh);
    return { dom, contentDOM, update, stopEvent: event => event.target === checkbox, ignoreMutation: mutation => mutation.type === 'attributes' && mutation.target === checkbox, destroy() { refreshers.delete(refresh); } };
  }
  function mathView(node, editor, getPos) {
    const dom = document.createElement(node.isInline ? 'span' : 'div'); dom.className = node.isInline ? 'math-inline' : 'math-block'; dom.contentEditable = 'false';
    const formula = document.createElement('span'); formula.className = 'math-formula'; formula.title = 'Right-click to edit Markdown';
    formula.setAttribute('role', 'button'); formula.setAttribute('aria-label', 'Edit formula'); formula.tabIndex = 0;
    // Shift-click on a formula extends the selection *through* it. Letting the
    // editor resolve the click on its own lands the head on the atom boundary,
    // which excludes the formula the pointer is actually over.
    formula.addEventListener('mousedown', event => {
      if (event.button !== 0 || !event.shiftKey) return;
      let pos; try { pos = getPos(); } catch { return; }
      if (pos == null) return;
      event.preventDefault(); event.stopPropagation();
      const { state } = editor;
      const from = Math.min(state.selection.from, pos), to = Math.max(state.selection.to, pos + node.nodeSize);
      editor.dispatch(state.tr.setSelection(TextSelection.create(state.doc, from, to)));
    });
    dom.append(formula); dom.dataset.tex = node.attrs.tex ?? ''; let generation = 0;
    const widget = viewportWork(dom);
    const render = () => {
      const tex = node.attrs.tex;
      const current = ++generation; formula.textContent = tex; formula.classList.remove('math-error');
      formula.setAttribute('aria-disabled', String(options.isLocked()));
      return widget.schedule(async () => {
        try {
          const katex = options.katexReady?.() || await options.loadKatex();
          if (current !== generation) return;
          if (suspended) { mediaOnResume.add(render); return; }
          katex.render(tex, formula, { displayMode: !node.isInline, throwOnError: true, trust: false, strict: 'warn' });
        } catch {
          if (current === generation) { formula.textContent = tex; formula.classList.add('math-error'); formula.title = 'Formula could not be rendered. Its source is preserved.'; }
        }
      });
    };
    const refresh = () => formula.setAttribute('aria-disabled', String(options.isLocked()));
    render(); refreshers.add(refresh);
    return { dom, update(next) { if (next.type !== node.type) return false; if (next.sameMarkup(node) && next.textContent === node.textContent) { node = next; return true; } node = next; dom.dataset.tex = node.attrs.tex ?? ''; render(); return true; }, stopEvent: event => {
      if (event.type === 'keydown') {
        // The formula is focusable so keyboard users can open it with Enter.
        // That must not make document-wide selection and deletion only work
        // after clicking elsewhere: Ctrl/Cmd+A reaches the editor always, and
        // Delete/Backspace reach it once a selection exists.
        const key = event.key.toLowerCase();
        if ((event.ctrlKey || event.metaKey) && !event.altKey && key === 'a') return false;
        if ((event.key === 'Backspace' || event.key === 'Delete') && !editor.state.selection.empty) return false;
      }
      return !['mousedown', 'mouseup', 'click', 'dblclick'].includes(event.type);
    }, ignoreMutation: () => true, destroy() { generation++; widget.dispose(); refreshers.delete(refresh); mediaOnResume.delete(render); } };
  }
  function imageView(node, editorView, getPos) {
    const dom = document.createElement('span'); dom.className = 'image-widget'; dom.contentEditable = 'false'; let generation = 0;
    dom.addEventListener('click', event => {
      if (event.button !== 0 || options.isLocked() || event.target.closest('button,textarea')) return;
      let pos;
      try { pos = getPos(); } catch { return; }
      const selection = Selection.near(editorView.state.doc.resolve(pos + node.nodeSize), -1);
      if (!selection) return;
      editorView.dispatch(editorView.state.tr.setSelection(selection).scrollIntoView());
      editorView.focus();
    });
    const lease = options.reserveImage(), widget = viewportWork(dom);
    const render = (consent = false) => {
      const current = ++generation; dom.replaceChildren();
      lease.assign('');
      const caption = document.createElement('span'); caption.className = 'image-caption'; caption.textContent = node.attrs.alt || 'Image'; dom.append(caption);
      if (!lease.allowed) { caption.textContent = 'Image limit reached. Source is preserved.'; return; }
      const destination = node.attrs.src;
      return widget.schedule(async printing => {
        try {
          const image = await options.resolveImage(destination, consent);
          if (current !== generation) return;
          if (suspended) { mediaOnResume.add(refresh); return; }
          if (image.blocked) {
            const reason = document.createElement('span'); reason.className = 'image-reason';
            reason.textContent = `Remote image blocked · ${image.domain}. Loading may reveal your IP address.`;
            dom.append(reason, button('Load image', () => render(true)));
          } else if (image.src && lease.assign(image.src)) {
            const img = document.createElement('img'); img.alt = node.attrs.alt || ''; img.title = node.attrs.title || ''; img.referrerPolicy = 'no-referrer';
            img.addEventListener('error', () => {
              const reason = dom.querySelector(':scope > .image-reason') || document.createElement('span');
              reason.className = 'image-reason';
              reason.textContent = 'Image could not be loaded. Source is preserved.';
              if (!reason.parentNode) dom.append(reason);
            });
            img.src = image.src; dom.prepend(img);
            if (printing && img.decode) await img.decode().catch(() => {});
          } else {
            const reason = document.createElement('span'); reason.className = 'image-reason';
            const message = String(image.error || 'Image unavailable or image memory limit reached.').trim();
            reason.textContent = /source is preserved\.?$/i.test(message) ? message : `${message} Source is preserved.`;
            dom.append(reason);
          }
        } catch {
          if (current === generation) {
            const reason = document.createElement('span'); reason.className = 'image-reason';
            reason.textContent = 'Image unavailable. Source is preserved.';
            dom.append(reason);
          }
        }
      }, { force: consent });
    };
    const refresh = () => render(); render(); mediaRefreshers.add(refresh);
    return { dom, update(next) { if (next.type !== node.type) return false; if (next.eq(node)) return true; node = next; render(); return true; }, stopEvent: () => true, ignoreMutation: () => true, destroy() { generation++; widget.dispose(); lease.release(); mediaRefreshers.delete(refresh); mediaOnResume.delete(refresh); } };
  }
  // The context menu and preferences set the default for all code blocks.
  function isCodeWrapOn() {
    return !document.documentElement.hasAttribute('data-code-nowrap');
  }
  function setCodeWrapEnabledGlobal(on) {
    try {
      if (typeof window !== 'undefined' && typeof window.setCodeWrapEnabled === 'function') {
        window.setCodeWrapEnabled(Boolean(on));
        return;
      }
    } catch {}
    try { localStorage.setItem('folio.codeWrap', JSON.stringify(Boolean(on))); } catch {}
    document.documentElement.toggleAttribute('data-code-nowrap', !on);
    const pref = document.getElementById('preference-code-wrap');
    if (pref) pref.checked = Boolean(on);
  }
  function parseDelimitedTable(text, delimiter, maxRows = 500, maxCols = 64) {
    const input = String(text || '');
    if (!input.trim()) return { error: 'This code block is empty.' };
    if (input.length > 200000) return { error: 'Table preview is limited to 200 KB.' };
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;
    let totalRows = 0;
    let truncated = false;
    let colTruncated = false;
    const pushField = () => {
      if (row.length < maxCols) row.push(field);
      else colTruncated = true;
      field = '';
    };
    const pushRow = () => {
      totalRows++;
      if (rows.length <= maxRows) rows.push(row);
      else truncated = true;
      row = [];
    };
    for (let i = 0; i < input.length; i++) {
      const ch = input[i];
      if (quoted) {
        if (ch === '"') {
          if (input[i + 1] === '"') { field += '"'; i++; }
          else quoted = false;
        } else field += ch;
        continue;
      }
      if (ch === '"' && field === '') { quoted = true; continue; }
      if (ch === delimiter) { pushField(); continue; }
      if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && input[i + 1] === '\n') i++;
        pushField();
        pushRow();
        continue;
      }
      field += ch;
    }
    if (quoted || field !== '' || row.length > 0) {
      pushField();
      pushRow();
    }
    if (!rows.length) return { error: 'This code block is empty.' };
    const headers = rows[0];
    const body = rows.slice(1);
    if (!body.length && headers.length < 2) {
      return { error: 'Add at least two columns or a data row to preview as a table.' };
    }
    const colCount = Math.min(maxCols, Math.max(headers.length, ...body.map(r => r.length)));
    return { headers, rows: body, totalRows, truncated, colTruncated, colCount };
  }
  function codeView(node, editor, getPos) {
    const dom = document.createElement('div'); dom.className = 'code-container';
    const fenceInfo = document.createElement('input');
    fenceInfo.className = 'code-fence-info'; fenceInfo.type = 'text';
    fenceInfo.hidden = true;
    fenceInfo.setAttribute('aria-label', 'Code fence info');
    fenceInfo.title = 'Edit code fence info (Enter to apply, Escape to cancel)'; fenceInfo.placeholder = 'Language';
    fenceInfo.spellcheck = false; fenceInfo.contentEditable = 'false';
    const tablePreview = document.createElement('div');
    tablePreview.className = 'code-table-preview table-scroll';
    tablePreview.contentEditable = 'false';
    tablePreview.hidden = true;
    let tableViewActive = false;
    const tableToggle = document.createElement('button');
    tableToggle.type = 'button';
    tableToggle.className = 'code-table-toggle';
    tableToggle.contentEditable = 'false';
    tableToggle.hidden = true;
    tableToggle.textContent = 'Table';
    tableToggle.setAttribute('aria-pressed', 'false');
    tableToggle.title = 'Toggle table preview';
    function fenceRange() {
      let pos;
      try { pos = getPos(); } catch { return null; }
      if (!Number.isInteger(pos)) return null;
      let ledger;
      try { ledger = ledgerFor(model); } catch { return null; }
      const owner = ledger && ownerAtRichStart(ledger, pos, 'code_block');
      let sourceFrom, sourceTo;
      if (owner?.confidence === 'exact' && owner.supported !== false) ({ sourceFrom, sourceTo } = owner);
      else {
        // Empty fenced blocks may not yet have a ledger owner. Their parsed
        // top-level segment still supplies exact source boundaries.
        let offset = 0;
        const segment = model.segments.find(entry => { const match = offset === pos && entry.node.type === schema.nodes.code_block; offset += entry.node.nodeSize; return match; });
        if (!segment || model.source.slice(segment.from, segment.to) !== segment.raw) return null;
        sourceFrom = segment.from; sourceTo = segment.to;
      }
      const lineEnd = model.source.indexOf('\n', sourceFrom);
      const end = lineEnd < 0 ? sourceTo : Math.min(lineEnd, sourceTo);
      const line = model.source.slice(sourceFrom, end).replace(/\r$/, '');
      const match = /^( {0,3})(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
      if (!match) return null;
      const from = sourceFrom + match[1].length + match[2].length;
      return { from, to: sourceFrom + line.length, value: match[3], fence: match[2] };
    }
    function syncFenceInfo() {
      const range = fenceRange();
      fenceInfo.hidden = !range; fenceInfo.disabled = options.isLocked();
      if (range && document.activeElement !== fenceInfo) fenceInfo.value = range.value;
    }
    function commitFenceInfo(focusEditor = true) {
      const range = fenceRange();
      if (!range || options.isLocked()) return;
      const value = fenceInfo.value;
      if (range.fence[0] === '`' && value.includes('`')) { options.message('Backticks are not allowed in a backtick fence info string.'); fenceInfo.value = range.value; return; }
      if (value !== range.value) replaceLogicalSelection(value, 'command', { from: range.from, to: range.to, all: false, collapsed: false }, { anchor: value.length + 1, head: value.length + 1 });
      if (focusEditor) {
        // Source offsets at an empty fence boundary can map to the following
        // paragraph. Place the visible caret inside the code node explicitly.
        let position = 0;
        const segment = model.segments.find(entry => {
          const match = entry.from <= range.from && range.from < entry.to && entry.node.type === schema.nodes.code_block;
          if (!match) position += entry.node.nodeSize;
          return match;
        });
        if (segment) {
          const body = model.source.indexOf('\n', range.from) + 1;
          view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, position + 1)));
          if (body > 0) setBookmark(body, body, view.state);
        }
        try { view.focus(); } catch {}
      }
    }
    fenceInfo.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.key === 'Enter') { event.preventDefault(); commitFenceInfo(); }
      else if (event.key === 'Escape') { event.preventDefault(); const range = fenceRange(); if (range) fenceInfo.value = range.value; try { view.focus(); } catch {} }
    });
    fenceInfo.addEventListener('blur', () => commitFenceInfo(false));
    const drawing = document.createElement('div');
    drawing.dataset.renderedFence = '';
    drawing.contentEditable = 'false';
    // The native renderer already owns a safe, sanitized syntax highlighter.
    // Keep its tokens in a non-editable backing layer and leave the real
    // editable text above it. When the code block is focused the backing layer
    // is covered by the normal editable surface, so selection and IME behave
    // exactly as before; the tokens never enter the ProseMirror document.
    const highlight = document.createElement('pre'); highlight.className = 'code-highlight'; highlight.setAttribute('aria-hidden', 'true');
    const highlightCode = document.createElement('code'); highlight.append(highlightCode);
    const pre = document.createElement('pre'); pre.className = 'code-surface';
    // The highlighted projection sits behind the editable scroller. Keep its
    // horizontal offset in sync so hidden source glyphs and visible tokens
    // continue to represent the same part of a long line.
    pre.addEventListener('scroll', () => { highlight.scrollLeft = pre.scrollLeft; }, { passive: true });
    const code = document.createElement('code'); pre.append(code);
    let generation = 0, source = null, theme = null, abortController = null;
    let highlightGeneration = 0, highlightedSource = null, highlightedLanguage = null;
    const widget = viewportWork(dom);
    dom.addEventListener('focusin', event => dom.classList.toggle('code-editing', !event.target.closest('.block-tools, [data-rendered-fence]')));
    dom.addEventListener('focusout', () => requestAnimationFrame(() => { if (!dom.contains(document.activeElement)) dom.classList.remove('code-editing'); }));
    const clearHighlight = () => {
      highlightGeneration++;
      highlightCode.replaceChildren(); dom.classList.remove('code-highlighted');
      highlightedSource = null; highlightedLanguage = null;
    };
    const highlightFence = async language => {
      const sourceText = node.textContent;
      if (sourceText === highlightedSource && language === highlightedLanguage) return;
      highlightedSource = sourceText; highlightedLanguage = language;
      const current = ++highlightGeneration;
      // Keep the real text visible until fresh tokens for this exact source
      // arrive; never show a stale highlight over changed code.
      dom.classList.remove('code-highlighted');
      if (!options.highlightCode || !language || !sourceText || sourceText.length > 200000) { highlightCode.replaceChildren(); return; }
      try {
        const html = await options.highlightCode(sourceText, language);
        if (current !== highlightGeneration) return;
        if (suspended) { highlightedSource = null; mediaOnResume.add(render); return; }
        const template = document.createElement('template');
        template.innerHTML = String(html || '');
        const source = template.content.querySelector('pre code') || template.content;
        const copy = document.createDocumentFragment();
        // Copy text and token spans only; never inject arbitrary markup.
        const copyTokens = (from, to) => {
          for (const child of from.childNodes) {
            if (child.nodeType === Node.TEXT_NODE) to.append(document.createTextNode(child.nodeValue));
            else if (child.nodeType === Node.ELEMENT_NODE && child.tagName === 'SPAN') {
              const span = document.createElement('span');
              for (const name of child.classList) if (/^[a-z0-9_-]+$/i.test(name)) span.classList.add(name);
              copyTokens(child, span); to.append(span);
            } else copyTokens(child, to);
          }
        };
        copyTokens(source, copy);
        if (copy.textContent === sourceText + '\n') {
          const walker = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT);
          let last, current;
          while ((current = walker.nextNode())) last = current;
          last.nodeValue = last.nodeValue.slice(0, -1);
        }
        highlightCode.replaceChildren(copy);
        highlight.scrollLeft = pre.scrollLeft;
        dom.classList.toggle('code-highlighted', highlightCode.textContent === sourceText && highlightCode.childNodes.length > 0);
      } catch { if (current === highlightGeneration) { highlightCode.replaceChildren(); dom.classList.remove('code-highlighted'); } }
    };
    const renderDelimitedTable = language => {
      const delimiter = language.toLowerCase() === 'tsv' ? '\t' : ',';
      const parsed = parseDelimitedTable(node.textContent, delimiter);
      tablePreview.replaceChildren();
      if (parsed.error) {
        const note = document.createElement('div');
        note.className = 'code-table-note';
        note.textContent = parsed.error;
        tablePreview.append(note);
        return;
      }
      const table = document.createElement('table');
      const thead = document.createElement('thead');
      const headRow = document.createElement('tr');
      for (let c = 0; c < parsed.colCount; c++) {
        const th = document.createElement('th');
        th.textContent = parsed.headers[c] ?? '';
        headRow.append(th);
      }
      thead.append(headRow);
      table.append(thead);
      const tbody = document.createElement('tbody');
      for (const record of parsed.rows) {
        const tr = document.createElement('tr');
        for (let c = 0; c < parsed.colCount; c++) {
          const td = document.createElement('td');
          td.textContent = record[c] ?? '';
          tr.append(td);
        }
        tbody.append(tr);
      }
      table.append(tbody);
      tablePreview.append(table);
      if (parsed.truncated || parsed.colTruncated) {
        const note = document.createElement('div');
        note.className = 'code-table-note';
        const parts = [];
        if (parsed.truncated) parts.push(`Showing first ${parsed.rows.length} of ${parsed.totalRows - 1} rows.`);
        if (parsed.colTruncated) parts.push(`Showing first ${parsed.colCount} columns.`);
        note.textContent = parts.join(' ');
        tablePreview.append(note);
      }
    };
    const syncTableToggle = () => {
      tableToggle.textContent = tableViewActive ? 'Code' : 'Table';
      tableToggle.setAttribute('aria-pressed', String(tableViewActive));
      tableToggle.title = tableViewActive ? 'Show delimited code' : 'Preview as table';
      dom.toggleAttribute('data-table-view', tableViewActive);
    };
    const exitTableView = () => {
      tableViewActive = false;
      tablePreview.hidden = true;
      tablePreview.replaceChildren();
      syncTableToggle();
    };
    tableToggle.addEventListener('click', () => {
      tableViewActive = !tableViewActive;
      syncTableToggle();
      render();
    });
    let fenceInfoDirty = true;
    const syncVisibleFenceInfo = () => {
      if (suspended || !dom.isConnected || !fenceInfoDirty) return;
      fenceInfoDirty = false;
      syncFenceInfo();
    };
    const render = () => {
      if (suspended) { mediaOnResume.add(render); return; }
      fenceInfoDirty = true;
      if (dom.isConnected && widget.isVisible()) syncVisibleFenceInfo();
      else if (dom.isConnected && !widgetObserver) queueFenceInfo(syncVisibleFenceInfo);
      const language = node.attrs.params.trim().split(/\s/)[0]; dom.dataset.language = language;
      const isDelimited = /^(?:csv|tsv)$/i.test(language);
      if (!isDelimited && tableViewActive) exitTableView();
      tableToggle.hidden = !isDelimited;
      if (language === 'math') {
        clearHighlight(); abortController?.abort(); abortController = null; source = null; theme = null;
        dom.classList.remove('mermaid-host'); delete dom.dataset.mermaidSource; delete dom.dataset.diagramState;
        pre.hidden = true;
        if (pre.parentNode !== dom || drawing.parentNode !== dom) dom.replaceChildren(fenceInfo, drawing, pre);
        const current = ++generation, tex = node.textContent;
        drawing.className = 'math-block math-formula'; drawing.textContent = tex;
        return widget.schedule(async () => {
          try {
            const katex = options.katexReady?.() || await options.loadKatex();
            if (current !== generation) return;
            if (suspended) { mediaOnResume.add(render); return; }
            katex.render(tex, drawing, { displayMode: true, throwOnError: true, trust: false, strict: 'warn' });
          } catch {
            if (current !== generation) return;
            drawing.textContent = 'Formula could not be rendered. Its source is preserved.';
            drawing.classList.add('math-error');
          }
        });
      }
      if (language.toLowerCase() !== 'mermaid') {
        generation++; abortController?.abort(); abortController = null; source = null; theme = null;
        dom.classList.remove('mermaid-host'); delete dom.dataset.mermaidSource; delete dom.dataset.diagramState;
        code.className = /^[a-z0-9_+#.-]+$/i.test(language) ? `language-${language}` : '';
        if (isDelimited && tableViewActive) {
          clearHighlight();
          renderDelimitedTable(language);
          tablePreview.hidden = false;
          pre.hidden = true;
          if (tablePreview.parentNode !== dom || tableToggle.parentNode !== dom || pre.parentNode !== dom) {
            dom.replaceChildren(fenceInfo, tableToggle, highlight, pre, tablePreview);
          }
          return;
        }
        tablePreview.hidden = true;
        pre.hidden = false;
        if (isDelimited) {
          if (pre.parentNode !== dom || highlight.nextSibling !== pre || tableToggle.parentNode !== dom || tablePreview.parentNode !== dom) {
            dom.replaceChildren(fenceInfo, tableToggle, highlight, pre, tablePreview);
          }
        } else if (pre.parentNode !== dom || highlight.nextSibling !== pre) {
          dom.replaceChildren(fenceInfo, highlight, pre);
        }
        if (highlightedSource !== null && (highlightedSource !== node.textContent || highlightedLanguage !== language)) clearHighlight();
        return widget.schedule(() => highlightFence(language), { delay: dom.classList.contains('code-editing') ? 250 : 60 });
      }
      clearHighlight();
      dom.classList.add('mermaid-host'); dom.dataset.mermaidSource = node.textContent;
      pre.hidden = true;
      if (pre.parentNode !== dom || drawing.parentNode !== dom) dom.replaceChildren(fenceInfo, drawing, pre);
      const text = node.textContent, nextTheme = options.themeRevision();
      if (source === text && theme === nextTheme) return;
      // A keystroke changes the exact source, so any render still in flight is
      // stale. Invalidate it immediately, but debounce the next render and keep
      // the previous SVG visible: the diagram should update after typing
      // settles, not flash through a placeholder on every character.
      generation++; abortController?.abort(); abortController = null;
      source = text; theme = nextTheme; dom.dataset.themeRevision = String(theme);
      dom.dataset.diagramState = 'rendering';
      const current = generation, hadDiagram = Boolean(drawing.querySelector('svg'));
      drawing.classList.remove('mermaid-error');
      code.className = '';
      if (!hadDiagram) drawing.textContent = 'Rendering diagram…';
      const draw = async () => {
        if (current !== generation) return;
        const pending = new AbortController();
        abortController = pending;
        try {
          const outcome = await options.renderDiagram(text, pending.signal);
          if (current !== generation) return;
          if (outcome?.ok && outcome.sanitized && outcome.svg) {
            drawing.className = ''; drawing.innerHTML = outcome.svg; code.className = '';
            dom.dataset.diagramState = 'rendered';
          } else {
            drawing.textContent = outcome?.error?.code === 'unsupported_external_images' ? 'This diagram needs external images, which are blocked while rendering offline.' : 'Mermaid diagram could not be rendered.';
            drawing.className = 'mermaid-error'; code.className = 'mermaid-source';
            dom.dataset.diagramState = 'error';
          }
        } catch {
          if (current !== generation) return;
          drawing.textContent = 'Mermaid diagram could not be rendered.';
          drawing.className = 'mermaid-error'; code.className = 'mermaid-source';
          dom.dataset.diagramState = 'error';
        } finally { if (abortController === pending) abortController = null; }
      };
      return widget.schedule(draw, { delay: hadDiagram ? 120 : 0 });
    };
    const pause = () => {
      if (!abortController) return;
      generation++;
      abortController?.abort(); abortController = null;
      source = null;
      mediaOnResume.add(render);
    };
    const refreshLock = () => { fenceInfo.disabled = options.isLocked(); };
    render(); refreshers.add(refreshLock); mediaRefreshers.add(render); mediaOnSuspend.add(pause);
    widget.onVisible(syncVisibleFenceInfo);
    fenceInfoSync.set(dom, syncVisibleFenceInfo);
    if (!widgetObserver) queueFenceInfo(syncVisibleFenceInfo);
    return { dom, contentDOM: code, update(next) { if (next.type !== node.type) return false; if (next.sameMarkup(node) && next.textContent === node.textContent) { node = next; return true; } node = next; render(); return true; }, stopEvent: event => event.target === fenceInfo || event.target.classList?.contains('code-markdown-source') || ((tableToggle.contains(event.target) || tablePreview.contains(event.target)) && event.type !== 'contextmenu'), ignoreMutation: mutation => mutation.type === 'attributes' || !pre.contains(mutation.target), destroy() { generation++; highlightGeneration++; abortController?.abort(); pendingFenceInfo.delete(syncVisibleFenceInfo); widget.dispose(); refreshers.delete(refreshLock); mediaRefreshers.delete(render); mediaOnSuspend.delete(pause); mediaOnResume.delete(render); } };
  }
  // Reading selections may start, cross and end inside a rendered projection
  // or inline element. ProseMirror maps any DOM position inside an atom to
  // the atom boundary and rewrites the DOM range, which truncates cross-block
  // drags to the editable side. While a drag is active the editor's selection
  // observer is paused so the native range is left alone; it is re-synced on
  // release (or on the next edit/pointer gesture if a reading range is still
  // standing). The guarded range always covers rendered text, never the
  // literal source.
  let selectionGuarded = false;
  // Rendered text can be selected for reading but has no exact source
  // offsets. Never promote a partial selection to the entire Markdown block.
  // A selection spanning a complete widget from prose to prose stays editable.
  const previewSelector = '.extension-preview,.html-inline,[data-rendered-fence],.code-table-preview';
  function previewAt(node) {
    const element = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
    return element && view?.dom.contains(element) && element.closest(previewSelector);
  }
  function previewTarget(event) {
    const selection = window.getSelection();
    return previewAt(event?.target) || previewAt(document.activeElement) ||
      previewAt(selection?.anchorNode) || previewAt(selection?.focusNode);
  }
  function blockPreviewInput(event) {
    if (!previewTarget(event)) return false;
    event.preventDefault();
    return true;
  }
  function renderedRangeActive() {
    try {
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed || !view?.dom) return false;
      const selector = '.extension-preview, .html-inline, .mermaid-host, .math-block, .math-inline, .image-widget';
      for (let i = 0; i < selection.rangeCount; i++) {
        const range = selection.getRangeAt(i);
        const ancestor = range.commonAncestorContainer;
        const scope = ancestor.nodeType === Node.ELEMENT_NODE ? ancestor : ancestor.parentElement;
        if (scope && view.dom.contains(scope) && scope.closest?.(selector)) return true;
        const container = scope && view.dom.contains(scope) ? scope : view.dom;
        const rendered = container.querySelectorAll(selector);
        for (const node of rendered) if (range.intersectsNode(node)) return true;
      }
    } catch {}
    return false;
  }
  // ProseMirror escalates rapid presses by elapsed time and pointer distance,
  // not by the browser's own click count. Mirror that rule so a rendered block
  // opts out of the triple-click default in exactly the presses ProseMirror
  // would escalate, while an ordinary third click still reaches it.
  function tripleClickPress(editor, event) {
    if (event.detail >= 3) return true;
    const last = editor.input?.lastClick;
    if (!last || last.button !== event.button || last.type !== 'doubleClick') return false;
    if (Date.now() - last.time >= 500) return false;
    const dx = last.x - event.clientX, dy = last.y - event.clientY;
    return dx * dx + dy * dy < 100;
  }
  // The paragraph unit of a rendered projection: the nearest block element
  // around the pressed text. Returns null outside a projection so every other
  // triple click keeps ProseMirror's own paragraph selection.
  function renderedParagraphAt(target) {
    if (!(target instanceof Element)) return null;
    const projection = target.closest('.extension-preview');
    if (!projection) return null;
    for (let node = target; node && node !== projection; node = node.parentElement) {
      if (node.matches?.('p,li,dt,dd,summary,h1,h2,h3,h4,h5,h6,pre,blockquote,figcaption,td,th')) return node;
    }
    return null;
  }
  function setSelectionGuarded(on) {
    if (Boolean(on) === selectionGuarded) return;
    selectionGuarded = Boolean(on);
    try {
      if (!view) return;
      // Pausing disconnects both mutation and selection observation; the
      // projection blocks input (see rawView), so no document change can slip
      // through while the observer is paused.
      if (selectionGuarded) view.domObserver.stop();
      else view.domObserver.start();
    } catch {}
  }
  function releaseSelectionGuard() {
    if (!selectionGuarded) {
      // Reconcile on a plain pointer-up/blur too. WebKitGTK does not always
      // deliver a selectionchange when a range is cleared by clicking chrome,
      // and a stale mirror would keep painting an old block.
      try { syncFolioHighlight(); } catch {}
      return;
    }
    // A standing reading range keeps its guard; anything else hands selection
    // back to the editor so typing and caret movement stay predictable.
    if (renderedRangeActive()) {
      // The native projection range cannot be represented in editor state.
      // Cancel ProseMirror's deferred mouseup write of that truncated range.
      const mouseDown = view.input.mouseDown;
      if (mouseDown) mouseDown.delayedSelectionSync = false;
      return;
    }
    setSelectionGuarded(false);
    try { view?.domObserver.flush(); } catch {}
    try { syncFolioHighlight(); } catch {}
  }
  function resyncGuardedSelection() {
    if (!selectionGuarded) return;
    // Stopping the DOM observer is what lets a native drag cross a rendered
    // atom without ProseMirror truncating it to that atom's boundary. But a
    // stopped observer also means editor state never learned the new range.
    // Before an edit or caret command runs, map the live range through the
    // same source-aware endpoint logic used for copy, then adopt that exact
    // source interval as the bookmark and the editor selection. A plain
    // observer flush is not enough: it has no moved-selection records to read.
    let range = null;
    try {
      const dom = window.getSelection();
      if (dom && dom.rangeCount === 1 && !dom.isCollapsed) range = markdownClipboardRange();
    } catch {}
    setSelectionGuarded(false);
    if (range && range.from < range.to) {
      try {
        const limit = view.state.doc.content.size;
        const anchor = Math.max(0, Math.min(limit, sourceToRich(model, range.from)));
        const head = Math.max(0, Math.min(limit, sourceToRich(model, range.to)));
        const next = TextSelection.between(view.state.doc.resolve(anchor), view.state.doc.resolve(head));
        if (!view.state.selection.eq(next)) view.dispatch(view.state.tr.setSelection(next));
        setBookmark(range.from, range.to, view.state);
        return;
      } catch {}
    }
    try { view?.domObserver.flush(); } catch {}
  }
  // A native drag over the visible glyphs of `**bold**` or `[label](url)` can
  // map its end to the closing syntax and return an unbalanced fragment. For
  // visual selections, copy the visible text (or a balanced fragment) rather
  // than half a delimiter pair. Explicit source selections use the bookmark
  // path above and remain byte-exact.
  function balancedClipboardRange(from, to) {
    const runs = model.ledger?.runs;
    if (!runs || from >= to) return { from, to };
    const containing = runs.filter(run => (run.kind === 'text' || run.kind === 'atom') &&
      run.sourceFrom <= from && run.sourceTo >= from);
    if (!containing.length) return { from, to };
    const run = containing.sort((a, b) => b.sourceFrom - a.sourceFrom)[0];
    const marked = Boolean(run.marksKey);
    const tail = model.source.slice(run.sourceTo, to);
    if (to > run.sourceTo && (/^[*_~`]+$/.test(tail) || /^\]\([^)\n]*\)$/.test(tail))) to = run.sourceTo;
    if (marked && from > run.sourceFrom && to > run.sourceTo) from = run.sourceFrom;
    return { from, to };
  }
  // Deleting the visible text of a marked run should take its delimiters with
  // it, otherwise a cut leaves an empty `****`/`~~~~`/`` pair behind.
  function cutExpandedRange(range) {
    const runs = model.ledger?.runs;
    if (!runs || range.from >= range.to) return range;
    const run = runs.find(item => item.kind === 'text' && item.sourceFrom === range.from && item.sourceTo === range.to);
    if (!run) return range;
    const delim = view.state.doc.rangeHasMark(run.pmFrom, run.pmTo, schema.marks.strong) ? '**'
      : view.state.doc.rangeHasMark(run.pmFrom, run.pmTo, schema.marks.em) ? '*'
      : view.state.doc.rangeHasMark(run.pmFrom, run.pmTo, schema.marks.strike) ? '~~'
      : view.state.doc.rangeHasMark(run.pmFrom, run.pmTo, schema.marks.code) ? '`' : null;
    if (!delim) return range;
    const from = range.from - delim.length, to = range.to + delim.length;
    if (from < 0 || model.source.slice(from, range.from) !== delim || model.source.slice(range.to, to) !== delim) return range;
    return { ...range, from, to };
  }
  function topLevelSegmentForTarget(target) {
    if (!target || !view?.dom) return null;
    let blockEl = target.nodeType === Node.ELEMENT_NODE ? target : target.parentElement;
    if (!blockEl || blockEl === view.dom || !view.dom.contains(blockEl)) return null;
    while (blockEl.parentNode && blockEl.parentNode !== view.dom) {
      blockEl = blockEl.parentNode;
    }
    if (blockEl.parentNode !== view.dom) return null;
    for (const bias of [undefined, 1]) {
      try {
        const pos = view.posAtDOM(blockEl, 0, bias);
        if (!Number.isInteger(pos) || pos < 0 || pos > view.state.doc.content.size) continue;
        const $pos = view.state.doc.resolve(pos);
        const index = $pos.index(0);
        const segment = model.segments[index];
        if (!segment) continue;
        const pmFrom = $pos.depth ? $pos.before(1) : $pos.pos;
        const dom = view.nodeDOM(pmFrom);
        if (dom && (dom === blockEl || dom === target || dom.contains(target))) {
          return { index, segment, dom, pmFrom };
        }
      } catch {}
    }
    let offset = 0;
    for (let i = 0; i < model.segments.length; i++) {
      const segment = model.segments[i];
      const dom = view.nodeDOM(offset);
      if (dom && (dom === blockEl || dom === target || dom.contains(target))) {
        return { index: i, segment, dom, pmFrom: offset };
      }
      offset += segment.node.nodeSize;
    }
    return null;
  }
  function markdownClipboardRange() {
    const logical = bookmarkRange(view.state);
    if (logical && logical.from < logical.to) return logical;
    const domSelection = window.getSelection();
    if (domSelection && domSelection.rangeCount && !domSelection.isCollapsed && view.dom.contains(domSelection.anchorNode) && view.dom.contains(domSelection.focusNode)) {
      const range = domSelection.getRangeAt(0);
      const endpoint = (container, offset, end) => {
        let pos = view.posAtDOM(container, offset, end ? -1 : 1);
        let mapped = richToSource(model, pos);
        const match = topLevelSegmentForTarget(container);
        if (match) {
          const { segment, dom } = match;
          // Rendered atoms have no text-to-source bijection. Include their
          // complete source rather than copying labels or omitting fences.
          const projected = segment.node.type.name === 'raw_block' && segment.node.attrs.kind !== 'source-edit'
            || dom.matches?.('.mermaid-host,.math-block,.image-widget');
          if (projected) return end ? segment.to : segment.from;
          const walker = document.createTreeWalker(dom, NodeFilter.SHOW_TEXT);
          const texts = []; let text;
          while ((text = walker.nextNode())) {
            if (!text.parentElement.closest('button,input,textarea,.code-highlight,.katex-mathml,[hidden]')) texts.push(text);
          }
          if (!end && container === texts[0] && offset === 0) mapped = segment.from;
          const last = texts.at(-1);
          if (end && container === last && offset === last?.length) mapped = segment.to;
        }
        return mapped;
      };
      try {
        const from = endpoint(range.startContainer, range.startOffset, false);
        const to = endpoint(range.endContainer, range.endOffset, true);
        if (Number.isInteger(from) && Number.isInteger(to) && from < to) return balancedClipboardRange(from, to);
      } catch {}
    }
    if (view.state.selection instanceof AllSelection) return { from: 0, to: model.source.length };
    if (!view.state.selection.empty) {
      const selection = sourceSelection(view.state);
      return { from: Math.min(selection.anchor, selection.head), to: Math.max(selection.anchor, selection.head) };
    }
    return null;
  }
  function copyMarkdownSelection(event) {
    if (!event.clipboardData) return false;
    const range = markdownClipboardRange();
    if (!range) return false;
    try {
      event.clipboardData.setData('text/plain', model.source.slice(range.from, range.to));
      // Do not attach rendered HTML: paste destinations should receive the
      // same Markdown payload as plain-text clipboard consumers.
      event.preventDefault();
      return true;
    } catch {
      event.preventDefault();
      options.message('The clipboard could not be written. Your document is preserved.');
      return true;
    }
  }
  // Text-shaped reading paint via the CSS Custom Highlights API. The real DOM
  // range stays authoritative (selection, copy and editing all behave
  // natively); a mirrored Highlight repaints it per text fragment so engines
  // that fill whole blocks for multi-block selections show the same calm
  // per-line wash as everywhere else. Unsupported engines never engage, which
  // keeps ordinary native painting as the fallback.
  const folioHighlightName = 'folio-selection';
  const customHighlightSupported = (() => {
    try {
      return typeof Highlight === 'function'
        && !!(window.CSS && window.CSS.highlights)
        && CSS.supports('selector(::highlight(folio-selection))');
    } catch { return false; }
  })();
  let folioPaintActive = false;
  const paintedCodeNodes = new Set(), paintedRenderedNodes = new Set();
  function clearPaintedCodeNodes() {
    for (const node of paintedCodeNodes) node.classList.remove('code-selection-painted');
    paintedCodeNodes.clear();
  }
  // A text node may contain several explicit lines (every fenced code block
  // does). Some engines fill the whole bounding box of a highlight range, so a
  // range spanning those newlines paints a solid rectangle over the block
  // instead of a per-line wash. Split a same-node fragment at line breaks so
  // every registered range stays on one line.
  function lineFragments(range) {
    if (range.startContainer !== range.endContainer || range.startContainer.nodeType !== Node.TEXT_NODE) return [range];
    const node = range.startContainer, value = node.nodeValue || '';
    const parts = [];
    let lineStart = range.startOffset;
    for (let index = lineStart; index < range.endOffset; index++) {
      if (value.charCodeAt(index) !== 10) continue;
      if (index > lineStart) {
        const part = document.createRange();
        part.setStart(node, lineStart); part.setEnd(node, index);
        parts.push(part);
      }
      lineStart = index + 1;
    }
    if (range.endOffset > lineStart) {
      const part = document.createRange();
      part.setStart(node, lineStart); part.setEnd(node, range.endOffset);
      parts.push(part);
    }
    return parts;
  }
  function folioHighlightRanges(range) {
    const result = [];
    const root = range.commonAncestorContainer;
    const scope = root.nodeType === Node.ELEMENT_NODE ? root : root.parentElement;
    if (!scope || !view.dom.contains(scope)) return result;
    const skipText = text => {
      const parent = text.parentElement;
      if (!parent) return false;
      if (parent.closest('.code-highlight,button,input,textarea,.katex-mathml,.extension-notice,.code-table-note,.image-reason')) return true;
      // KaTeX's visible glyph tree is aria-hidden because MathML supplies
      // accessibility. It is still the tree that selection must paint.
      return Boolean(parent.closest('[aria-hidden="true"]') && !parent.closest('.katex-html'));
    };
    const pushFragments = part => {
      // A range made only of a line break paints a full-width bar in WebKit,
      // and whitespace alone has nothing to wash. Keep text-bearing fragments
      // only; line splitting has already removed every interior newline.
      for (const line of lineFragments(part)) {
        const value = line.toString().replace(/[\u200B-\u200D\uFEFF]/g, '');
        if (value.trim() && !/[\r\n]/.test(value)) result.push(line);
      }
    };
    // Fast-path single text node selections without allocating a TreeWalker or probe Range.
    if (range.startContainer === range.endContainer && range.startContainer.nodeType === Node.TEXT_NODE) {
      const node = range.startContainer;
      if (!skipText(node) && range.endOffset > range.startOffset) {
        const out = document.createRange();
        out.setStart(node, range.startOffset);
        out.setEnd(node, range.endOffset);
        pushFragments(out);
      }
      return result;
    }
    // One range per real text node avoids the block-sized rectangles some
    // engines paint for a range crossing element boundaries. Syntax overlays
    // are duplicate, non-selectable glyphs and must never enter the mirror.
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    const probe = document.createRange();
    let text = null;
    // Seek directly to the start of the range so cross-block selections in large
    // documents visit O(selected) nodes instead of walking from the document top.
    const startNode = range.startContainer;
    if (startNode.nodeType === Node.TEXT_NODE && scope.contains(startNode)) {
      walker.currentNode = startNode;
      text = startNode;
    } else if (startNode.nodeType === Node.ELEMENT_NODE && scope.contains(startNode)) {
      const child = startNode.childNodes[range.startOffset];
      if (child && scope.contains(child)) {
        walker.currentNode = child;
        if (child.nodeType === Node.TEXT_NODE) text = child;
      } else if (startNode !== scope) {
        walker.currentNode = startNode;
      }
    }
    for (; text !== null || (text = walker.nextNode()); text = null) {
      probe.selectNodeContents(text);
      if (probe.compareBoundaryPoints(Range.END_TO_START, range) >= 0) break;
      if (probe.compareBoundaryPoints(Range.START_TO_END, range) <= 0) continue;
      if (skipText(text)) continue;
      const out = document.createRange();
      if (range.compareBoundaryPoints(Range.START_TO_START, probe) <= 0) out.setStart(text, 0);
      else if (range.startContainer === text) out.setStart(text, range.startOffset);
      else out.setStart(text, 0);
      if (range.compareBoundaryPoints(Range.END_TO_END, probe) >= 0) out.setEnd(text, text.nodeValue.length);
      else if (range.endContainer === text) out.setEnd(text, range.endOffset);
      else out.setEnd(text, text.nodeValue.length);
      if (!out.collapsed) pushFragments(out);
    }
    return result;
  }
  function applyFolioRanges(ranges, hasSelection = false) {
    if (!customHighlightSupported || !view) return;
    clearPaintedCodeNodes();
    for (const range of ranges) {
      const code = range.startContainer.parentElement?.closest('.code-surface');
      const container = code?.closest('.code-container');
      if (container) { container.classList.add('code-selection-painted'); paintedCodeNodes.add(container); }
    }
    if (!ranges.length) {
      // A selection made only of line breaks or spaces has no text to wash.
      // Keep suppression on anyway: falling back to native paint here is what
      // turned that selection into a full-width engine rectangle.
      if (hasSelection) {
        try { window.CSS.highlights.delete(folioHighlightName); } catch {}
        folioPaintActive = true;
        view.dom.classList.add('folio-paint');
        return;
      }
      if (folioPaintActive) {
        folioPaintActive = false;
        try { window.CSS.highlights.delete(folioHighlightName); } catch {}
        view.dom.classList.remove('folio-paint');
      }
      return;
    }
    try {
      window.CSS.highlights.set(folioHighlightName, new Highlight(...ranges));
      folioPaintActive = true;
      view.dom.classList.add('folio-paint');
    } catch {
      // Registry hiccup (detached nodes?): fall back to native painting.
      folioPaintActive = false;
      clearPaintedCodeNodes();
      try { window.CSS.highlights.delete(folioHighlightName); } catch {}
      view.dom.classList.remove('folio-paint');
    }
  }
  // Find jumps select the match in editor state, but focus stays in the find
  // field. ProseMirror only paints its native selection while the editor has
  // focus, so mirror the match through the same custom-highlight registry the
  // reading selection uses. Keyboard focus and the scroll position stay
  // untouched while the hit remains visibly marked.
  let searchHighlight = null;
  // Rendered HTML and Mermaid do not share text offsets with Markdown.
  // Resolve an unambiguous literal hit within its own block, never a nearby block.
  function projectedHit(from, to) {
    const owner = sourceMapping(model, from).owner;
    if (!owner || to > owner.sourceTo || !['raw_block', 'code_block'].includes(owner.type)) return;
    const block = view.nodeDOM(owner.pmFrom);
    const projection = block?.matches?.('.mermaid-host') ? block : block?.querySelector?.('.extension-preview');
    if (!projection) return;
    const needle = model.source.slice(from, to);
    const source = model.source.slice(owner.sourceFrom, owner.sourceTo);
    if (!needle || source.indexOf(needle) !== source.lastIndexOf(needle)) return null;
    const walker = document.createTreeWalker(projection, NodeFilter.SHOW_TEXT);
    for (let text; (text = walker.nextNode());) {
      const index = text.data.indexOf(needle);
      if (index < 0 || text.parentElement.closest('style,script,title,button,[hidden],.katex-mathml')) continue;
      const range = document.createRange();
      range.setStart(text, index);
      range.setEnd(text, index + needle.length);
      return range;
    }
    return null;
  }
  function searchDomRange(from, to) {
    if (searchHighlight?.range) return searchHighlight.range;
    if (searchHighlight?.range === null) return null;
    if (!Number.isInteger(from) || !Number.isInteger(to) || to <= from) return null;
    let start, end;
    try {
      start = sourceMapping(model, from, { bias: 'right' }).pm;
      end = sourceMapping(model, to, { bias: 'left' }).pm;
    } catch { return null; }
    if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) return null;
    try {
      const a = view.domAtPos(start), b = view.domAtPos(end);
      const range = document.createRange();
      range.setStart(a.node, a.offset); range.setEnd(b.node, b.offset);
      return range.collapsed ? null : range;
    } catch { return null; }
  }
  function paintSearchHighlight() {
    if (!searchHighlight) return false;
    try {
      const range = searchDomRange(searchHighlight.from, searchHighlight.to);
      if (!range) return false;
      applyFolioRanges(folioHighlightRanges(range));
      return true;
    } catch { return false; }
  }
  let lastContextState = null;
  function notifyContext(state = view?.state) {
    if (!state || state === lastContextState) return;
    lastContextState = state;
    options.onContext?.(currentContext(state));
  }
  function syncFolioHighlight() {
    if (!view?.dom.isConnected) return;
    notifyContext(view.state);
    const native = window.getSelection();
    const nativeRange = native && native.rangeCount && !native.isCollapsed ? native.getRangeAt(0) : null;
    const { from, to } = view.state.selection;
    // Mirroring an entire large document creates thousands of DOM ranges.
    // Keep native paint for those selections, including selection restored
    // by undo. Ordinary ranges keep Folio's per-line painting.
    const useNativePaint = Boolean(nativeRange && to - from > 25000);
    // Collapsed typing is the common path. Clear only nodes that we painted
    // previously instead of walking every widget in a large document.
    const renderedSelection = new Set();
    if (nativeRange && !useNativePaint) {
      const ancestor = nativeRange.commonAncestorContainer;
      const ancestorEl = ancestor.nodeType === Node.ELEMENT_NODE ? ancestor : ancestor.parentElement;
      const enclosing = ancestorEl?.closest?.('.mermaid-host, .math-block, .math-inline, .image-widget');
      if (enclosing && view.dom.contains(enclosing)) {
        renderedSelection.add(enclosing);
      } else if (ancestorEl && view.dom.contains(ancestorEl)) {
        ancestorEl.querySelectorAll('.mermaid-host, .math-block, .math-inline, .image-widget').forEach(node => {
          if (nativeRange.intersectsNode(node)) renderedSelection.add(node);
        });
      }
    }
    for (const node of paintedRenderedNodes) if (!renderedSelection.has(node)) node.classList.remove('folio-rendered-selected');
    for (const node of renderedSelection) if (!paintedRenderedNodes.has(node)) node.classList.add('folio-rendered-selected');
    paintedRenderedNodes.clear();
    for (const node of renderedSelection) paintedRenderedNodes.add(node);
    if (!customHighlightSupported || useNativePaint) {
      if (useNativePaint && customHighlightSupported) applyFolioRanges([]);
      clearPaintedCodeNodes();
      if (nativeRange) view.dom.querySelectorAll('.code-container').forEach(node => {
        const surface = node.querySelector('.code-surface code');
        if (surface && nativeRange.intersectsNode(surface)) { node.classList.add('code-selection-painted'); paintedCodeNodes.add(node); }
      });
      return;
    }
    const selection = window.getSelection();
    const hasSelection = Boolean(selection && selection.rangeCount > 0 && !selection.isCollapsed
      && view.dom.contains(selection.anchorNode) && view.dom.contains(selection.focusNode));
    let ranges = [];
    if (hasSelection) {
      try { ranges = folioHighlightRanges(selection.getRangeAt(0)); }
      catch { ranges = []; }
    }
    // A standing find highlight survives selectionchange events that belong
    // to the find field (the native document selection is empty there).
    if (!ranges.length && paintSearchHighlight()) return;
    applyFolioRanges(ranges, hasSelection);
  }
  function setSearchHighlight(from, to) {
    searchHighlight = Number.isInteger(from) && Number.isInteger(to) && to > from ? { from, to } : null;
    if (searchHighlight) {
      const range = searchHighlight.range = projectedHit(from, to);
      if (range) {
        const element = range.startContainer.parentElement;
        options.revealFindNode?.(element);
        if (range.getClientRects().length) element.scrollIntoView({block:'nearest', inline:'nearest'});
        else searchHighlight.range = null;
      }
    }
    if (!searchHighlight) applyFolioRanges([]);
    else if (!paintSearchHighlight()) applyFolioRanges([]);
  }
  function clearSearchHighlight() {
    searchHighlight = null;
    syncFolioHighlight();
  }
  // Inline author HTML (keyboard keys, variables, sample output...) renders as
  // real sanitized elements instead of literal code text. The atom keeps the
  // exact source for round-tripping and reveals it in the source presentation
  // on demand, exactly like math and image atoms. Only allowlisted tags
  // render; anything else (or a malformed fragment) falls back to the
  // previous code-chip rendering, which is always safe to display.
  const INLINE_HTML_ELEMENTS = new Set(INLINE_HTML_SPAN_TAGS);
  const SAFE_LANG_ATTR = /^[A-Za-z0-9-]{1,35}$/;
  const SAFE_DIR_ATTRS = new Set(['ltr', 'rtl', 'auto']);
  const PROGRESS_BAR_ATTRIBUTES = new Set(['value', 'max']);
  const METER_BAR_ATTRIBUTES = new Set(['value', 'min', 'max', 'low', 'high', 'optimum']);
  function barNumber(value) {
    if (typeof value !== 'string' || value.trim() === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }
  function positiveHtmlDimension(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!/^\d{1,5}$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return parsed >= 1 && parsed <= 10000 ? String(parsed) : null;
  }
  function parseStandaloneInlineImage(source) {
    const tokens = scanHtmlTokens(source);
    let img = null;
    for (const token of tokens) {
      if (token.type === 'text') {
        if (token.value.trim() !== '') return null;
        continue;
      }
      if (token.type === 'start' && token.name === 'img' && !img) {
        img = token;
        continue;
      }
      return null;
    }
    if (!img) return null;
    const src = img.attrs.get('src');
    if (!src || !safeDestination(src)) return null;
    return {
      src,
      alt: img.attrs.get('alt') || '',
      title: img.attrs.get('title') || '',
      width: positiveHtmlDimension(img.attrs.get('width')),
      height: positiveHtmlDimension(img.attrs.get('height'))
    };
  }
  function renderInlineHtml(source) {
    // Build directly from the token stream, never from a parsed document. Only
    // allowlisted elements get created, so an inner <img>/<iframe>/<style> is
    // rejected before any resource-bearing node can exist.
    const fragment = document.createDocumentFragment();
    const stack = [];
    let root = null;
    for (const token of scanHtmlTokens(source)) {
      if (token.type === 'text') {
        const value = decodeHTML(token.value);
        const parent = stack[stack.length - 1];
        if (parent) parent.append(document.createTextNode(value));
        else {
          // The merged pair must be exactly one element; surrounding prose
          // means the tokenizer and this renderer disagree, so refuse.
          if (value.trim() !== '') return null;
          if (value) fragment.append(document.createTextNode(value));
        }
        continue;
      }
      if (token.type === 'start') {
        if (!INLINE_HTML_ELEMENTS.has(token.name)) return null;
        const element = document.createElement(token.name);
        if (token.name === 'a') {
          const href = token.attrs.get('href');
          // Same destination policy as Markdown links: relative document links
          // keep working, script/data/file targets never do.
          if (href && safeDestination(href)) element.setAttribute('href', href);
        }
        if (token.attrs.has('title')) {
          const title = token.attrs.get('title');
          if (title) element.setAttribute('title', title);
        }
        const lang = token.attrs.get('lang')?.trim();
        if (lang && SAFE_LANG_ATTR.test(lang)) element.setAttribute('lang', lang);
        const dir = token.attrs.get('dir')?.trim().toLowerCase();
        if (dir && SAFE_DIR_ATTRS.has(dir)) element.setAttribute('dir', dir);
        // A progress/meter bar keeps only its own numeric attributes. Every
        // other attribute (handlers, style, class, arbitrary names) is dropped,
        // and a value that is not a finite number is dropped rather than
        // guessed, so the bar can never describe something the source does not.
        const numeric = token.name === 'progress' ? PROGRESS_BAR_ATTRIBUTES : token.name === 'meter' ? METER_BAR_ATTRIBUTES : null;
        if (numeric) {
          for (const [name, value] of token.attrs) {
            if (!numeric.has(name)) continue;
            const number = barNumber(value);
            if (number === null) continue;
            element.setAttribute(name, String(number));
          }
        }
        // Every other attribute is dropped: no handlers, no styles, and no
        // forged editor markers can ride along.
        if (!stack.length) {
          if (root) return null;
          root = element;
          fragment.append(element);
        } else stack[stack.length - 1].append(element);
        if (!token.selfClosing) stack.push(element);
        continue;
      }
      if (!stack.length) return null;
      const open = stack.pop();
      if (open.tagName.toLowerCase() !== token.name) return null;
    }
    if (stack.length || !root) return null;
    return fragment;
  }
  function rawInlineView(node, editor, getPos) {
    const dom = document.createElement('span');
    dom.className = 'html-inline';
    // Join the editable surface like projections do: ProseMirror leaves an
    // explicitly set contenteditable alone, and a non-editable island would
    // punch holes in selection painting. Input is blocked below because the
    // DOM is a sanitized rendering, not the document. Under Lock the whole
    // editor (including this span) is uniformly non-editable, so selections
    // span the same way in both modes.
    const syncEditability = () => {
      try { dom.contentEditable = String(!options.isUserLocked()); } catch {}
    };
    syncEditability();
    const guardMutation = event => { if (!event.target.closest?.('.inline-markdown-source')) event.preventDefault(); };
    dom.addEventListener('beforeinput', guardMutation);
    dom.addEventListener('drop', guardMutation);
    dom.addEventListener('dragstart', guardMutation);
    // Modifier clicks open the link destination.
    dom.addEventListener('click', event => {
      if (event.target instanceof Element && event.target.closest('button')) return;
      const anchor = event.target.closest('a');
      if (!anchor || !anchor.hasAttribute('href') || event.button !== 0) return;
      event.preventDefault(); event.stopPropagation();
      if (event.ctrlKey || event.metaKey || options.isLocked()) { options.openLink(anchor.getAttribute('href') || ''); return; }
      let pos; try { pos = getPos(); } catch { return; }
      const owner = richMapping(model, pos, { bias: 'right' })?.owner;
      let edit = null;
      if (owner?.confidence === 'exact' && owner.supported !== false && options.editValue) {
        const from = owner.sourceFrom, to = owner.sourceTo, original = model.source.slice(from, to);
        if (original === node.attrs.source) {
          const link = node.marks.find(mark => mark.type.name === 'link');
          const destination = link && (linkDestinationAt(pos, link.attrs.href) || inlineDestination(to, model.source.length));
          edit = destination ? () => editDestination({ title: 'Edit link destination', ...destination, fallbackFrom: destination.from, fallbackTo: destination.to }) : link ? null : async () => {
            const source = model.source;
            const next = await options.editValue({ title: 'Edit inline HTML', value: original });
            if (next === null || next === undefined || next === original) return;
            if (view.isDestroyed || options.isLocked() || model.source !== source ||
                !replaceLogicalSelection(next, 'command', { from, to, all: false, collapsed: false }).committed) {
              options.message?.('This inline HTML could not be updated safely.');
            }
          };
        }
      }
      scheduleLinkPopover(anchor, edit, event);
    });
    const wrapLink = content => {
      const link = node.marks.find(mark => mark.type.name === 'link');
      if (!link) return content;
      const anchor = document.createElement('a');
      const href = link.attrs.href;
      if (href && safeDestination(href)) anchor.setAttribute('href', href);
      anchor.setAttribute('rel', 'noreferrer');
      anchor.append(content);
      return anchor;
    };
    let imageState = null;
    const disposeImageState = () => {
      if (!imageState) return;
      imageState.generation++;
      imageState.widget.dispose();
      imageState.lease.release();
      mediaRefreshers.delete(imageState.refresh);
      mediaOnResume.delete(imageState.resume);
      imageState = null;
      dom.classList.remove('html-inline-image');
    };
    const renderInlineImage = (spec, consent = false) => {
      if (!imageState) {
        const state = {
          generation: 0,
          lease: options.reserveImage(),
          widget: viewportWork(dom),
          refresh: () => {
            const currentSpec = parseStandaloneInlineImage(node.attrs.source);
            if (currentSpec) renderInlineImage(currentSpec, false);
          },
          resume: null
        };
        state.resume = state.refresh;
        imageState = state;
        mediaRefreshers.add(state.refresh);
      }
      const state = imageState;
      const current = ++state.generation;
      dom.classList.add('html-inline-image');
      dom.replaceChildren();
      state.lease.assign('');
      const fallbackChip = (label, reasonText = '') => {
        const chip = document.createElement('span');
        chip.className = 'inline-image-fallback';
        chip.textContent = reasonText ? `${label}: ${reasonText}` : label;
        if (reasonText) chip.title = reasonText;
        return chip;
      };
      if (!state.lease.allowed) {
        dom.append(wrapLink(fallbackChip(spec.alt || 'Image', 'Image limit reached.')));
        return;
      }
      state.widget.schedule(async printing => {
        try {
          const image = await options.resolveImage(spec.src, consent);
          if (!imageState || imageState !== state || current !== state.generation) return;
          if (suspended) { mediaOnResume.add(state.resume); return; }
          dom.replaceChildren();
          if (image.blocked) {
            const box = document.createElement('span');
            box.className = 'inline-image-fallback';
            const label = document.createElement('span');
            label.textContent = spec.alt || `Blocked remote image · ${image.domain}`;
            box.title = `Remote image blocked · ${image.domain}`;
            box.append(wrapLink(label), ' ', button('Load image', () => renderInlineImage(spec, true)));
            dom.append(box);
          } else if (image.src && state.lease.assign(image.src)) {
            const img = document.createElement('img');
            img.alt = spec.alt;
            if (spec.title) img.title = spec.title;
            if (spec.width) img.setAttribute('width', spec.width);
            if (spec.height) img.setAttribute('height', spec.height);
            img.referrerPolicy = 'no-referrer';
            img.addEventListener('error', () => {
              if (!imageState || imageState !== state || current !== state.generation) return;
              dom.replaceChildren(wrapLink(fallbackChip(spec.alt || 'Image', 'Image could not be loaded.')));
            });
            img.src = image.src;
            dom.append(wrapLink(img));
            if (printing && img.decode) await img.decode().catch(() => {});
          } else {
            dom.append(wrapLink(fallbackChip(spec.alt || 'Image', image.error || 'Image unavailable.')));
          }
        } catch {
          if (imageState === state && current === state.generation) {
            dom.replaceChildren(wrapLink(fallbackChip(spec.alt || 'Image', 'Image unavailable.')));
          }
        }
      }, { force: consent });
    };
    const render = () => {
      const imageSpec = parseStandaloneInlineImage(node.attrs.source);
      if (imageSpec) {
        renderInlineImage(imageSpec, false);
        return;
      }
      disposeImageState();
      dom.replaceChildren();
      const rendered = renderInlineHtml(node.attrs.source);
      let content = null;
      if (rendered) content = rendered;
      else {
        // Fallback preserves the previous literal rendering for tags outside
        // the allowlist and malformed fragments; the source stays exact.
        const code = document.createElement('code');
        code.className = 'source-inline';
        code.textContent = node.attrs.source;
        const fallback = document.createDocumentFragment();
        fallback.append(code);
        content = fallback;
      }
      // Preserve an outer Markdown link mark exactly like the schema
      // serializer does: wrap the rendering in an anchor so the link stays
      // clickable and reveals its URL instead of going silently dead.
      dom.append(wrapLink(content));
    };
    render();
    const refresh = () => syncEditability();
    refreshers.add(refresh);
    return {
      dom,
      update(next) { if (next.type !== node.type) return false; node = next; render(); return true; },
      stopEvent: event => Boolean(event.target instanceof Element && event.target.closest('button')),
      ignoreMutation: () => true,
      destroy() { disposeImageState(); refreshers.delete(refresh); }
    };
  }
  // The native sanitizer replaces a blocked remote author-HTML image source
  // with an opaque local placeholder, so the projection carries no destination
  // that could drive per-image consent. Recover the exact destinations from the
  // raw block itself and pair them positionally with the sanitized images. The
  // URL is never written to the projection before the user asks to load it; a
  // count mismatch means the mapping is not provable, so every image stays
  // inert rather than guessing.
  function remoteImageDestination(value) {
    const normalized = String(value || '')
      .replace(/[\t\n\r]/g, '')
      .replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');
    const slashed = normalized.replace(/\\/g, '/').toLowerCase();
    return slashed.startsWith('//') || slashed.startsWith('http:') || slashed.startsWith('https:') || normalized.startsWith('\\');
  }
  function authorImageSources(source, projection) {
    const rendered = [...projection.querySelectorAll('img')];
    if (!rendered.length) return [];
    const sourceImages = [];
    for (const token of scanHtmlTokens(source)) {
      if (token.type !== 'start' || token.name !== 'img') continue;
      const destination = token.attrs.get('src') || '';
      sourceImages.push({
        destination,
        remote: remoteImageDestination(destination),
        fingerprint: imageFingerprint(token.attrs)
      });
    }
    if (!sourceImages.length) return [];
    // Pair by surviving identity (alt/title/dimensions/class), never by count.
    // A sanitizer that removes or reorders an image then leaves either side
    // without a unique match; only unique-on-both-sides identities may be
    // trusted, otherwise the control fails closed instead of guessing a URL.
    const sourceCounts = new Map();
    for (const image of sourceImages) sourceCounts.set(image.fingerprint, (sourceCounts.get(image.fingerprint) || 0) + 1);
    const renderedByIdentity = new Map();
    for (const image of rendered) {
      const fingerprint = imageFingerprint(image);
      const matches = renderedByIdentity.get(fingerprint) || [];
      matches.push(image);
      renderedByIdentity.set(fingerprint, matches);
    }
    return sourceImages.flatMap(image => {
      if (!image.remote || sourceCounts.get(image.fingerprint) !== 1) return [];
      const matches = renderedByIdentity.get(image.fingerprint);
      return matches?.length === 1 ? [{ image: matches[0], destination: image.destination }] : [];
    });
  }
  function offerExtensionImageLoad(image, destination, stale) {
    if (stale() || !image.isConnected) return;
    if (image.nextElementSibling?.classList?.contains('extension-image-load')) return;
    const controls = document.createElement('span');
    controls.className = 'extension-image-load';
    const load = button('Load image', async () => {
      load.disabled = true;
      try {
        const result = await options.resolveImage(destination, true);
        if (stale() || !image.isConnected) return;
        if (!result.src) { load.disabled = false; return; }
        image.referrerPolicy = 'no-referrer';
        image.src = result.src;
        controls.remove();
      } catch { load.disabled = false; }
    });
    load.setAttribute('aria-label', 'Load image');
    load.title = 'Load remote image';
    controls.append(load);
    image.after(controls);
  }
  async function mountAuthorImages(source, projection, stale, resume) {
    for (const entry of authorImageSources(source, projection)) {
      // A permitted projection already carries the exact destination. Do not
      // ask the native renderer again; only blocked placeholders need consent.
      if (entry.image.getAttribute('src') === entry.destination) continue;
      try {
        const result = await options.resolveImage(entry.destination, false);
        if (stale()) return;
        if (suspended || !entry.image.isConnected) { mediaOnResume.add(resume); return; }
        if (result.src === entry.destination) {
          entry.image.referrerPolicy = 'no-referrer';
          entry.image.src = result.src;
        } else if (result.blocked || (result.src && /^data:image\/svg\+xml;base64,/.test(result.src))) {
          offerExtensionImageLoad(entry.image, entry.destination, stale);
        } else if (result.src) {
          entry.image.referrerPolicy = 'no-referrer';
          entry.image.src = result.src;
        }
      } catch {}
    }
  }
  const OMITTED_HTML_CONTAINERS = new Set(['svg', 'math', 'script', 'style', 'iframe', 'video', 'audio', 'object', 'canvas', 'form', 'template', 'noscript']);
  const OMITTED_HTML_SINGLETONS = new Set(['embed', 'source', 'track', 'param', 'textarea', 'select', 'button']);
  function omittedHtmlTags(source, projection) {
    const seen = [], recorded = new Set(), stack = [];
    for (const token of scanHtmlTokens(source)) {
      if (token.type === 'end') {
        const index = stack.lastIndexOf(token.name);
        if (index >= 0) stack.length = index;
        continue;
      }
      if (token.type !== 'start') continue;
      const tag = token.name;
      if (stack.length) {
        if (OMITTED_HTML_CONTAINERS.has(tag) && !token.selfClosing) stack.push(tag);
        continue;
      }
      if (OMITTED_HTML_CONTAINERS.has(tag)) {
        if (!recorded.has(tag)) { recorded.add(tag); seen.push(tag); }
        if (!token.selfClosing) stack.push(tag);
      } else if (OMITTED_HTML_SINGLETONS.has(tag) && !recorded.has(tag)) {
        recorded.add(tag); seen.push(tag);
      }
    }
    return seen.filter(tag => {
      try { return !projection.querySelector(tag); } catch { return true; }
    });
  }
  function rawView(node, editor, getPos) {
    if (node.attrs.kind === 'source-edit') {
      const dom = document.createElement('pre'); dom.className = 'folio-source-edit';
      // The card stands in for the block it replaced, so it inherits that
      // block's vertical margins. Re-applied on every mount/update because
      // ProseMirror may rebuild the node view.
      const applyMargins = () => {
        if (!sourceCardMargins) return;
        dom.style.marginTop = sourceCardMargins.top;
        dom.style.marginBottom = sourceCardMargins.bottom;
      };
      applyMargins();
      const contentDOM = document.createElement('code'); dom.append(contentDOM);
      return { dom, contentDOM, update(next) { if (next.type !== node.type || next.attrs.kind !== 'source-edit') return false; applyMargins(); return true; } };
    }
    const dom = document.createElement('section'); dom.className = 'extension-block';
    // Assert editability up front: ProseMirror marks atom DOM non-editable when
    // the attribute is absent, which would make the projection an atomic
    // island that reading selections cannot cross. The projection stays part
    // of the editable surface so selections can natively span rendered text
    // across block boundaries; input is blocked below because the DOM is a
    // sanitized rendering, not the document. Under Lock the whole editor
    // (including this block) is uniformly non-editable, so selections span
    // the same way; the guard below keeps working in both modes.
    const syncEditability = () => {
      try { dom.contentEditable = String(!options.isUserLocked()); } catch {}
    };
    syncEditability();
    const projection = document.createElement('div'); projection.className = 'extension-preview';
    dom.append(projection);
    if (node.attrs.kind === 'front-matter') {
      dom.classList.add('front-matter');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'front-matter-toggle';
      button.contentEditable = 'false';
      button.setAttribute('aria-expanded', 'false');
      const lines = node.textContent.replace(/\n$/, '').split('\n').length - 2;
      button.textContent = `Front matter · ${lines} ${lines === 1 ? 'line' : 'lines'}`;
      button.addEventListener('click', () => revealSourceBlock(dom));
      projection.append(button);
      const refresh = () => {
        syncEditability();
        button.disabled = options.isLocked();
      };
      refreshers.add(refresh);
      refresh();
      return {
        dom,
        ignoreMutation: () => true,
        stopEvent: event => button.contains(event.target) && event.type !== 'contextmenu',
        destroy() { refreshers.delete(refresh); }
      };
    }
    // The projection is part of the editable surface so reading selections
    // can natively span rendered text across block boundaries. Input is
    // blocked here: the DOM is a sanitized rendering, not the document, and
    // the literal Markdown lives solely in the explicit source presentation.
    const guardMutation = event => { event.preventDefault(); };
    projection.addEventListener('beforeinput', guardMutation);
    projection.addEventListener('drop', guardMutation);
    projection.addEventListener('dragstart', guardMutation);
    // A drag entering from outside the editor never saw a mousedown, so arm
    // the guard here as a backstop; in-editor drags are guarded centrally.
    projection.addEventListener('mousemove', event => { if ((event.buttons & 1) && !taskDrag) setSelectionGuarded(true); });
    projection.tabIndex = options.isLocked() ? -1 : 0;
    projection.title = 'Right-click to edit Markdown';
    projection.addEventListener('keydown', event => {
      if (event.target !== projection || !['Enter', 'F2'].includes(event.key) || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (revealSourceBlock(dom)) { event.preventDefault(); event.stopPropagation(); }
    });
    projection.addEventListener('mousedown', event => {
      if (event.button === 0 && event.detail > 1 && event.target instanceof Element && event.target.closest('summary') && !event.target.closest('a[href]')) {
        event.preventDefault();
      }
    });
    let generation = 0;
    let mountedSource = null;
    let disclosureSource = null;
    let verifiedTaskControls = [];
    let expectedSelfToggle = null;
    function invalidateTasks() {
      mountedSource = null;
      verifiedTaskControls = [];
      projection.querySelectorAll('input[type="checkbox"]').forEach(box => {
        box.disabled = true;
        taskCheckboxes.delete(box);
      });
    }
    // The raw node's ledger owner is the only accepted anchor. Both the node
    // text and the live model source must agree on the exact byte slice before
    // any checkbox is enabled; a stale projection or a remapped ledger fails
    // closed and leaves the native disabled state in place.
    function sourceFrame() {
      let pos = null;
      try { pos = getPos(); } catch { return null; }
      if (pos == null) return null;
      let ledger;
      try { ledger = ledgerFor(model); }
      catch { return null; }
      const owner = ledger && ownerAtRichStart(ledger, pos, 'raw_block');
      if (!owner || owner.confidence !== 'exact' || owner.supported === false) return null;
      if (!Number.isInteger(owner.sourceFrom) || !Number.isInteger(owner.sourceTo)) return null;
      if (owner.sourceFrom < 0 || owner.sourceTo > model.source.length || owner.sourceFrom > owner.sourceTo) return null;
      // The ledger ends a raw owner at the next block boundary, so it may
      // include the blank separator after the literal node text. Compare the
      // node's own length and keep that as the mapping boundary.
      const to = owner.sourceFrom + node.textContent.length;
      if (to > owner.sourceTo) return null;
      if (model.source.slice(owner.sourceFrom, to) !== node.textContent) return null;
      return { from: owner.sourceFrom, to, pos, pmContentFrom: owner.pmContentFrom };
    }
    function taskFrame() {
      const frame = sourceFrame();
      if (!frame) return null;
      // renderExtension selects the projection by the first occurrence of this
      // literal. If an identical raw slice appears earlier, the rendered
      // controls do not provably belong to this node, so disable them.
      if (model.source.indexOf(node.textContent) !== frame.from) return null;
      return frame;
    }
    function taskMarkerAt(index) {
      if (mountedSource !== node.textContent) return null;
      const frame = taskFrame();
      if (!frame) return null;
      const markers = rawTaskMarkers(model.source.slice(frame.from, frame.to));
      if (!markers || !Number.isInteger(index) || index < 0 || index >= markers.length) return null;
      const marker = markers[index];
      const offset = frame.from + marker.offset;
      if (offset <= frame.from || offset + 1 >= frame.to) return null;
      if (model.source[offset - 1] !== '[' || model.source[offset + 1] !== ']') return null;
      if (!RAW_TASK_MARKER.test(model.source[offset])) return null;
      if ((model.source[offset] !== ' ') !== marker.checked) return null;
      return {
        offset,
        checked: marker.checked,
        localOffset: marker.offset,
        rawPos: frame.pos,
        pmOffset: Number.isInteger(frame.pmContentFrom) ? frame.pmContentFrom + marker.offset : null
      };
    }
    const boundTaskControls = new WeakSet();
    function toggleRawTask(checkbox, index, explicitWanted = null) {
      const fromChange = explicitWanted === null;
      if (options.isLocked()) {
        if (fromChange) checkbox.checked = !checkbox.checked;
        return false;
      }
      const marker = taskMarkerAt(index);
      if (!marker) {
        if (fromChange) checkbox.checked = !checkbox.checked;
        return false;
      }
      const wanted = fromChange ? Boolean(checkbox.checked) : Boolean(explicitWanted);
      if (wanted === marker.checked) {
        checkbox.checked = marker.checked;
        return true;
      }
      // Only the marker character changes. Keep verified controls live when our
      // own 1-byte commit updates `raw_block` in place, and still fail closed on
      // external replacements or unverified parses.
      const nextChar = wanted ? 'x' : ' ';
      const expectedText = mountedSource.slice(0, marker.localOffset) + nextChar + mountedSource.slice(marker.localOffset + 1);
      expectedSelfToggle = { text: expectedText, checkbox, index, wanted };
      let outcome;
      try {
        const taskTarget = Number.isInteger(marker.pmOffset)
          ? { kind: 'raw_block', pos: marker.rawPos, pmOffset: marker.pmOffset }
          : null;
        outcome = replaceLogicalSelection(nextChar, 'task', { from: marker.offset, to: marker.offset + 1, all: false, collapsed: false }, null, taskTarget);
      } finally {
        expectedSelfToggle = null;
      }
      if (!outcome?.committed) {
        checkbox.checked = marker.checked;
        return false;
      }
      return true;
    }
    function syncTaskControls() {
      const boxes = [...projection.querySelectorAll('input[type="checkbox"][data-task-index]')];
      if (!boxes.length) return;
      const frame = taskFrame();
      const markers = frame ? rawTaskMarkers(model.source.slice(frame.from, frame.to)) : null;
      // Rendered tasks and source task items must agree one-for-one. Anything
      // else (an extension the local tokenizer and Comrak disagree on, a
      // malformed projection, duplicate fragments) disables every box here.
      const safe = mountedSource === node.textContent && markers && markers.length === boxes.length ? markers : null;
      verifiedTaskControls = safe ? boxes : [];
      boxes.forEach((checkbox, index) => {
        checkbox.contentEditable = 'false';
        checkbox.__folioTaskIndex = index;
        checkbox.disabled = options.isLocked() || !safe;
        if (!safe) {
          taskCheckboxes.delete(checkbox);
          return;
        }
        taskCheckboxes.set(checkbox, {
          isChecked: () => Boolean(checkbox.checked),
          setChecked: wanted => toggleRawTask(checkbox, checkbox.__folioTaskIndex, wanted)
        });
        checkbox.setAttribute('aria-label', 'Toggle task');
        if (boundTaskControls.has(checkbox)) return;
        boundTaskControls.add(checkbox);
        checkbox.addEventListener('pointerdown', event => startTaskDrag(checkbox, event));
        checkbox.addEventListener('mousedown', event => event.preventDefault());
        checkbox.addEventListener('click', event => {
          if (consumeSuppressedTaskClick(checkbox)) {
            event.preventDefault();
            event.stopPropagation();
          }
        });
        checkbox.addEventListener('change', event => {
          event.stopPropagation();
          toggleRawTask(checkbox, checkbox.__folioTaskIndex);
        });
      });
    }
    function syncDisclosures() {
      projection.querySelectorAll('summary').forEach(summary => {
        summary.contentEditable = 'false';
      });
    }
    const isHtmlBlock = node.attrs.kind === 'html';
    let notice;
    if (isHtmlBlock) {
      dom.dataset.extensionKind = 'html';
      notice = document.createElement('div');
      notice.className = 'extension-notice';
      notice.contentEditable = 'false';
      notice.setAttribute('role', 'note');
      notice.hidden = true;
      dom.append(notice);
    }
    const widget = viewportWork(dom);
    const isEscapedHtml = node.attrs.kind === 'escaped-html';
    let diagramAbort = null;
    let destroyed = false;
    const render = () => {
      if (destroyed) return;
      if (isEscapedHtml) {
        const pre = document.createElement('pre');
        pre.className = 'escaped-html-example';
        const code = document.createElement('code');
        code.textContent = decodeHTML(node.textContent.replace(/\n$/, ''));
        pre.append(code);
        projection.classList.add('projected-code');
        projection.replaceChildren(pre);
        projection.title = 'Right-click to edit Markdown';
        return;
      }
      if (suspended) { mediaOnResume.add(render); return; }
      diagramAbort?.abort();
      diagramAbort = null;
      const current = ++generation;
      const source = node.textContent;
      const isCurrent = () => generation === current && source === node.textContent;
      const isMounted = () => !suspended && dom.isConnected;
      projection.title = 'Right-click to edit Markdown';
      invalidateTasks();
      return widget.schedule(async () => {
        try {
          const html = await options.renderExtension(source, sourceFrame());
          if (!isCurrent()) return;
          if (!isMounted()) { mediaOnResume.add(render); return; }
          const openStates = disclosureSource === source
            ? [...projection.querySelectorAll('details')].map(details => details.open)
            : null;
          projection.innerHTML = html;
          options.prepareProjectionBlocks?.(projection);
          if (openStates) {
            const nextDetails = [...projection.querySelectorAll('details')];
            if (nextDetails.length === openStates.length) {
              nextDetails.forEach((details, index) => { details.open = openStates[index]; });
            }
          }
          let omitted = [];
          if (isHtmlBlock) {
            omitted = omittedHtmlTags(source, projection);
            if (omitted.length) {
              const tags = omitted.map(tag => `<${tag}>`).join(', ');
              notice.textContent = omitted.length === 1 && omitted[0] === 'svg'
                ? 'Preview omits <svg> for safety. Use a Markdown image to display an SVG file.'
                : `Preview omits ${tags} for safety.`;
            } else {
              notice.textContent = '';
            }
            notice.hidden = !notice.textContent;
          }
          if (!projection.hasChildNodes() && !omitted.length) {
            projection.textContent = /^---\r?\n/.test(source) ? 'Front matter' : 'Markdown block';
          }
          mountedSource = source; disclosureSource = source; syncDisclosures(); syncTaskControls();
          const valid = () => isCurrent() && isMounted();
          if (searchHighlight && valid() && dom === view.nodeDOM(sourceMapping(model, searchHighlight.from).owner?.pmFrom ?? 0)) {
            setSearchHighlight(searchHighlight.from, searchHighlight.to);
            options.refreshFindHint?.();
          }
          if (projection.querySelector('pre > code[class~="language-mermaid" i]')) diagramAbort = new AbortController();
          await Promise.all([
            options.renderProjectionMath?.(projection, valid),
            diagramAbort && options.renderProjectionDiagrams?.(projection, { valid, signal: diagramAbort.signal }),
            mountAuthorImages(source, projection, () => !isCurrent(), render)
          ]);
          if (isCurrent() && !isMounted()) mediaOnResume.add(render);
        } catch {
          if (current === generation) {
            projection.textContent = 'Rendered view unavailable. Right-click to edit Markdown.';
            if (isHtmlBlock) {
              notice.textContent = '';
              notice.hidden = true;
            }
          }
        }
      });
    };
    let lastRemote = options.remoteImages();
    const refreshMedia = () => {
      const remote = options.remoteImages();
      if (remote !== lastRemote) {
        lastRemote = remote; generation++; invalidateTasks();
        if (!remote) projection.querySelectorAll('img').forEach(img => { img.removeAttribute('srcset'); img.removeAttribute('src'); });
      }
      Promise.resolve().then(render);
    };
    const refresh = () => {
      projection.tabIndex = options.isLocked() ? -1 : 0;
      syncEditability();
      for (const checkbox of verifiedTaskControls) checkbox.disabled = options.isLocked();
    };
    refreshers.add(refresh);
    if (isHtmlBlock || isEscapedHtml) refresh();
    if (isEscapedHtml) render();
    else {
      mediaRefreshers.add(refreshMedia);
      refreshMedia();
    }
    const removeListeners = () => { widget.dispose(); refreshers.delete(refresh); mediaRefreshers.delete(refreshMedia); mediaOnResume.delete(render); };
    // The context menu reveals literal Markdown in the shared editor. Task
    // checkboxes commit only their verified source marker.
    return {
      dom,
      update(next) {
        if (next.type !== node.type || next.attrs.kind !== node.attrs.kind) return false;
        const same = next.sameMarkup(node) && next.textContent === node.textContent;
        if (!same) {
          const self = expectedSelfToggle;
          if (self && next.sameMarkup(node) && next.textContent === self.text &&
              mountedSource === node.textContent &&
              verifiedTaskControls[self.index] === self.checkbox &&
              self.checkbox.isConnected) {
            node = next;
            mountedSource = next.textContent;
            disclosureSource = next.textContent;
            self.checkbox.checked = self.wanted;
            self.checkbox.toggleAttribute('checked', self.wanted);
            syncTaskControls();
            return true;
          }
          generation++; disclosureSource = null; invalidateTasks();
        }
        node = next;
        if (!same) Promise.resolve().then(render);
        return true;
      },
      ignoreMutation: () => true,
      stopEvent: event => {
        const target = event.target instanceof Element ? event.target : null;
        if (!target) return false;
        if (target.closest('button, input[type="checkbox"]')) return true;
        if (notice?.contains(target) && event.type !== 'contextmenu') return true;
        const summary = target.closest('summary');
        if (summary && projection.contains(summary) && !target.closest('a[href]')) {
          if (['mousedown', 'mouseup', 'click', 'pointerdown', 'pointerup', 'dblclick'].includes(event.type)) {
            return event.button === 0;
          }
          if (['keydown', 'keyup', 'keypress'].includes(event.type)) {
            return !event.ctrlKey && !event.metaKey && !event.altKey && (event.key === 'Enter' || event.key === ' ');
          }
        }
        return false;
      },
      destroy() { destroyed = true; generation++; diagramAbort?.abort(); removeListeners(); }
    };
  }
  function dividerTransaction(state, start, end) {
    const $from = state.doc.resolve(start);
    if ($from.parent.type !== schema.nodes.paragraph || $from.parentOffset !== 0 || $from.parent.content.size !== end - start) return null;
    const before = start - 1;
    const tr = state.tr.replaceWith(before, end, Fragment.fromArray([schema.nodes.horizontal_rule.create(), schema.nodes.paragraph.create()]));
    return tr.setSelection(TextSelection.create(tr.doc, before + 2));
  }
  function completeDivider(state, dispatch) {
    const { $from, empty } = state.selection;
    if (!empty || $from.parent.type !== schema.nodes.paragraph || $from.parentOffset !== $from.parent.content.size) return false;
    if ($from.marks().some(mark => mark.type.spec.code)) return false;
    if (!/^(?:---|___|\*\*\*)$/.test($from.parent.textContent)) return false;
    if (dispatch) dispatch(dividerTransaction(state, $from.start(), $from.pos));
    return true;
  }
  // Bounded table Enter: never delete a Tab-selected cell value, never trap
  // keyboard users, and never split a second paragraph inside a cell.
  // - CellSelection, cross-cell ranges, and full-cell Tab selections collapse
  //   into the focused cell for editing without deleting existing content.
  // - Collapsed Enter at the end of the last cell adds a row and moves into
  //   its first cell (the agreed tentative semantics).
  // - Any other collapsed Enter inserts an editable hard break, which the
  //   Markdown table serializer keeps as `<br>` (not a second `<p>` block).
  function tableEnter(state, dispatch, view) {
    if (!isInTable(state)) return false;
    const selection = state.selection;
    if (selection instanceof CellSelection) {
      if (dispatch) dispatch(state.tr.setSelection(TextSelection.create(state.doc, selection.head)).scrollIntoView());
      return true;
    }
    if (!(selection instanceof TextSelection)) return false;
    const $from = selection.$from;
    const $cellPos = cellAround($from);
    if (!$cellPos) return false;
    const $cellTo = cellAround(selection.$to);
    if (!$cellTo || $cellTo.pos !== $cellPos.pos) {
      // Only a Tab-generated cell selection collapses into its target. An
      // ordinary cross-cell text selection is left to the source-first
      // selection handler or ProseMirror's normal deletion.
      if (!isTabCellSelection(selection)) return false;
      if (dispatch) dispatch(state.tr.setSelection(TextSelection.create(state.doc, selection.head)).scrollIntoView());
      return true;
    }
    const locked = options.isLocked();
    if (!selection.empty) {
      const cell = $cellPos.nodeAfter;
      // Tab provenance, not range extent alone, identifies the special
      // full-cell selection created by goToNextCell.
      if (isTabCellSelection(selection) && cell && cell.childCount === 1 && selection.$from.parent === selection.$to.parent
        && selection.$from.parentOffset === 0
        && selection.$to.parentOffset === selection.$to.parent.content.size) {
        if (dispatch) dispatch(state.tr.setSelection(TextSelection.create(state.doc, selection.head)).scrollIntoView());
        return true;
      }
      if (locked) return true;
      if (dispatch) dispatch(state.tr.replaceSelectionWith(schema.nodes.hard_break.create()).scrollIntoView());
      return true;
    }
    if (locked) return true;
    const cell = $cellPos.nodeAfter;
    if (cell && $from.pos >= $cellPos.pos + cell.nodeSize - 2
      && nextCell($cellPos, 'horiz', 1) == null && nextCell($cellPos, 'vert', 1) == null) {
      if (dispatch) {
        let combined = null;
        const added = addRowAfter(state, tr => { combined = tr; }, view);
        if (added && combined) {
          const nextState = state.apply(combined);
          goToNextCell(1)(nextState, moveTr => {
            combined.setSelection(moveTr.selection).scrollIntoView();
          }, view);
          dispatch(combined);
        }
      }
      return true;
    }
    if (dispatch) dispatch(state.tr.replaceSelectionWith(schema.nodes.hard_break.create()).scrollIntoView());
    return true;
  }
  // Keyboard exit for tables so Tab/Enter can never trap focus inside the
  // grid. Mod-Enter continues into the following paragraph (creating one
  // when the table ends the document); Shift-Mod-Enter continues into the
  // preceding paragraph. Pure navigation never mutates content under Lock.
  function exitTableForward(state, dispatch) {
    const $from = state.selection.$from;
    let tableDepth = -1;
    for (let depth = $from.depth; depth > 0; depth--) if ($from.node(depth).type.spec.tableRole === 'table') { tableDepth = depth; break; }
    if (tableDepth < 0) return false;
    if (!dispatch) return true;
    const tableEnd = $from.after(tableDepth);
    if (tableEnd >= state.doc.content.size) {
      if (options.isLocked()) return true;
      const tr = state.tr.insert(tableEnd, schema.nodes.paragraph.create());
      dispatch(tr.setSelection(TextSelection.create(tr.doc, tableEnd + 1)).scrollIntoView());
    } else {
      dispatch(state.tr.setSelection(Selection.near(state.doc.resolve(tableEnd), 1)).scrollIntoView());
    }
    return true;
  }
  function exitTableBackward(state, dispatch) {
    const $from = state.selection.$from;
    let tableDepth = -1;
    for (let depth = $from.depth; depth > 0; depth--) if ($from.node(depth).type.spec.tableRole === 'table') { tableDepth = depth; break; }
    if (tableDepth < 0) return false;
    if (!dispatch) return true;
    const tableStart = $from.before(tableDepth);
    if (tableStart <= 0) {
      if (options.isLocked()) return true;
      const tr = state.tr.insert(0, schema.nodes.paragraph.create());
      dispatch(tr.setSelection(TextSelection.create(tr.doc, 1)).scrollIntoView());
    } else {
      dispatch(state.tr.setSelection(Selection.near(state.doc.resolve(tableStart), -1)).scrollIntoView());
    }
    return true;
  }
  // Explicit Tab provenance for the full-cell selection created by
  // goToNextCell. Downstream Enter handling must not infer this from range
  // extent: an ordinary user selection can cover the same extent.
  function tabCell(direction) {
    return (state, dispatch, view) => goToNextCell(direction)(state, dispatch
      ? transaction => { transaction.setMeta('folio-tab-cell', true); dispatch(transaction); }
      : undefined, view);
  }
  function indentSelection(editor, backward) {
    if (options.isLocked()) return false;
    const { $from, $to } = editor.state.selection;
    const source = $from.parent.attrs.kind === 'source-edit' || $to.parent.attrs.kind === 'source-edit';
    if (!source) {
      // Tables navigate cells and rendered lists use structural nesting.
      if (isInTable(editor.state)) return false;
      for (let depth = $from.depth; depth > 0; depth--) if ($from.node(depth).type === schema.nodes.list_item) return false;
      if (!$from.parent.inlineContent) return false;
    }
    const selection = sourceSelection(editor.state);
    const from = Math.min(selection.anchor, selection.head), to = Math.max(selection.anchor, selection.head);
    if (!backward && from === to) {
      // Tab stops every four columns, including existing literal tabs.
      const lineStart = model.source.lastIndexOf('\n', from - 1) + 1;
      let column = 0;
      for (const character of model.source.slice(lineStart, from)) column += character === '\t' ? 4 - column % 4 : 1;
      return replaceLogicalSelection(' '.repeat(4 - column % 4), 'command', { from, to, all: false }).handled;
    }
    const start = model.source.lastIndexOf('\n', from - 1) + 1;
    // A selection ending at the next line's start excludes that line.
    const last = to > from && model.source[to - 1] === '\n' ? to - 1 : to;
    const newline = model.source.indexOf('\n', last);
    const end = newline < 0 ? model.source.length : newline;
    const lines = model.source.slice(start, end).split('\n');
    const patches = []; let offset = start;
    const insert = lines.map(line => {
      const remove = backward ? (line.startsWith('\t') ? 1 : (/^ {1,4}/.exec(line)?.[0].length || 0)) : 0;
      const prefix = backward ? '' : '    ';
      if (remove || prefix) patches.push({ from: offset, to: offset + remove, length: prefix.length });
      offset += line.length + 1;
      return prefix + line.slice(remove);
    }).join('\n');
    if (!patches.length) return true;
    const map = position => position - start + patches.reduce((delta, patch) => {
      if (position < patch.from) return delta;
      return delta + patch.length - Math.min(position - patch.from, patch.to - patch.from);
    }, 0);
    return replaceLogicalSelection(insert, 'command', { from: start, to: end, all: false }, { anchor: map(selection.anchor), head: map(selection.head) }).handled;
  }
  function deleteLogical(backward) {
    return (state, dispatch) => {
      if (bookmarkRange(state) && !bookmark.all && bookmark.anchor === bookmark.head) {
        if (!dispatch) return true;
        if (options.isLocked()) return true;
        const unit = graphemeUnit(model.source, bookmark.anchor, backward);
        if (!unit) return true;
        return replaceLogicalSelection('', 'delete', unit).handled;
      }
      const range = logicalRange(state);
      if (!range || range.collapsed) return false;
      if (!dispatch) return true;
      if (options.isLocked()) return true;
      if (crossesTableCells(state)) {
        options.message?.('Deleting across table cells is not supported. Edit within one cell.');
        return true;
      }
      return replaceLogicalSelection('', 'delete', range).handled;
    };
  }
  function findNodeBefore($pos) {
    for (let depth = $pos.depth; depth > 0; depth--) {
      if ($pos.index(depth - 1) > 0) return $pos.doc.resolve($pos.before(depth)).nodeBefore;
      if ($pos.node(depth - 1).type.spec.isolating) return null;
    }
    return null;
  }
  function findNodeAfter($pos) {
    for (let depth = $pos.depth; depth > 0; depth--) {
      if ($pos.index(depth - 1) < $pos.node(depth - 1).childCount - 1) return $pos.doc.resolve($pos.after(depth)).nodeAfter;
      if ($pos.node(depth - 1).type.spec.isolating) return null;
    }
    return null;
  }
  // Prevent Backspace/Delete (and Mod-Backspace/Mod-Delete) from silently
  // merging fenced code/raw blocks into headings or prose, or pulling prose
  // into code blocks. Also demote a heading to a paragraph on Backspace at
  // offset 0 instead of mashing it into the block above.
  function guardBlockBoundary(backward, word = false) {
    const isStructuredBlock = node => Boolean(node && (node.type.spec.code || node.type.spec.tableRole === 'table' || node.type === schema.nodes.math_block));
    return (state, dispatch) => {
      if (!(state.selection instanceof TextSelection) || !state.selection.empty) return false;
      const $from = state.selection.$from;
      const parent = $from.parent;
      if (backward) {
        if ($from.parentOffset !== 0) return false;
        if (parent.type.spec.code) {
          if (!word && parent.type === schema.nodes.code_block && parent.content.size === 0) {
            if (!dispatch) return true;
            if (options.isLocked()) return true;
            return setBlockType(schema.nodes.paragraph)(state, dispatch);
          }
          return true;
        }
        if (parent.type === schema.nodes.heading) {
          if (word) return true;
          if (!dispatch) return true;
          if (options.isLocked()) return true;
          return setBlockType(schema.nodes.paragraph)(state, dispatch);
        }
        const before = findNodeBefore($from);
        if (isStructuredBlock(before)) {
          if (before.type.spec.tableRole === 'table' || before.type === schema.nodes.math_block) return true;
          if (word || parent.content.size > 0 || before.type === schema.nodes.raw_block || $from.depth > 1) return true;
        }
        return false;
      }
      if ($from.parentOffset !== parent.content.size) return false;
      if (parent.type.spec.code) return true;
      const after = findNodeAfter($from);
      if (isStructuredBlock(after)) {
        if (word || after.type !== schema.nodes.code_block || after.content.size > 0) return true;
      }
      return false;
    };
  }
  // A fence typed as a complete paragraph (` ```js `) becomes a code block on
  // Enter. Without this, the paragraph serializer escaped the backticks and a
  // natural "fence, language, Enter, code" flow produced a literal paragraph.
  function enterFence(state, dispatch) {
    if (!(state.selection instanceof TextSelection) || !state.selection.empty) return false;
    const $from = state.selection.$from;
    if ($from.parent.type !== schema.nodes.paragraph || $from.depth !== 1) return false;
    const match = /^(```+|~~~+)([^\r\n]*)$/.exec($from.parent.textContent);
    if (!match || (match[1][0] === '`' && match[2].includes('`'))) return false;
    if (!dispatch) return true;
    if (options.isLocked()) return true;
    const from = $from.before(1), to = $from.after(1);
    const block = schema.nodes.code_block.create({ params: match[2].trim() });
    const paragraph = schema.nodes.paragraph.create();
    let tr;
    try {
      tr = state.tr.replaceWith(from, to, Fragment.fromArray([block, paragraph]));
      tr = tr.setSelection(TextSelection.near(tr.doc.resolve(from + 1), 1));
    } catch { return false; }
    dispatch(tr.scrollIntoView());
    return true;
  }
  function enterLogical(state, dispatch) {
    const range = logicalRange(state);
    if (!range || range.collapsed) return false;
    if (crossesTableCells(state)) {
      if (dispatch && !options.isLocked()) options.message?.('Editing across table cells is not supported. Edit within one cell.');
      return true;
    }
    // Use the cell's editable hard break for a selection within the table.
    // A literal Markdown newline would split the row.
    if (isInTable(state)) return false;
    if (!dispatch) return true;
    if (options.isLocked()) return true;
    return replaceLogicalSelection('\n', 'enter', range).handled;
  }
  // Shift+Enter is a soft line break, not a block split. ProseMirror's base
  // keymap has no binding for it, so without this it silently does nothing.
  // Code blocks keep their native newline behavior; all other textblocks get a
  // schema hard_break, which serializes as backslash-newline (or <br> in cells).
  function insertSoftBreak(state, dispatch) {
    if (!(state.selection instanceof TextSelection)) return false;
    const $from = state.selection.$from;
    if ($from.parent.type.spec.code) return baseKeymap.Enter(state, dispatch);
    if (!dispatch) return true;
    if (options.isLocked()) return true;
    dispatch(state.tr.replaceSelectionWith(schema.nodes.hard_break.create()).scrollIntoView());
    return true;
  }
  function selectAllLogical(state, dispatch, view) {
    if (!dispatch) return true;
    setSelectionGuarded(false);
    const tr = state.tr.setSelection(new AllSelection(state.doc)).setMeta('folio-projection', true);
    dispatch(tr);
    setBookmark(0, model.source.length, view?.state || state, true);
    return true;
  }
  const rules = [
    new InputRule(/(?<!\\)!\[([^\]\n]*)\]\(([^()\s\n]+)\)$/, (state, match, start, end) => {
      const src = safeDestination(match[2]); if (!src) return null;
      const tr = state.tr.replaceWith(start, end, schema.nodes.image.create({ src, alt: match[1], title: '' }));
      return tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(tr.doc.content.size, start + 1)), 1));
    }, { inCodeMark: false }),
    new InputRule(/(?<!\\)(?<!!)\[([^\[\]\n]+)\]\(([^()\s\n]+)\)$/, (state, match, start, end) => {
      const href = safeDestination(match[2]); if (!href) return null;
      return state.tr.insertText(match[1], start, end).addMark(start, start + match[1].length, schema.marks.link.create({ href })).removeStoredMark(schema.marks.link);
    }, { inCodeMark: false }),
    new InputRule(/^(?:---|___|\*\*\*)\s$/, (state, match, start, end) => dividerTransaction(state, start, end), { inCodeMark: false }),
    ...[
      [/\*\*([^*\n]+)\*\*$/, 'strong'], [/__([^_\n]+)__$/, 'strong'],
      // Do not let the second opening star of `**hello` start an em run when
      // only the first closing star has been typed.
      [/(?:(?<=\*\*)|(?<!\*))\*([^*\n]+)\*$/, 'em'],
      [/`([^`\n]+)`$/, 'code'], [/~~([^~\n]+)~~$/, 'strike']
    ].map(([pattern, mark]) => new InputRule(pattern, (state, match, start, end) => {
      // CommonMark does not treat space-flanked delimiters as emphasis. The
      // regex alone turned `2 * 3 * 4` into `2  *3*  4`; require the value to
      // touch its delimiters before converting. Inline code keeps spaces.
      if (mark !== 'code' && (!match[1] || /^\s|\s$/.test(match[1]))) return null;
      return state.tr.insertText(match[1], start, end).addMark(start, start + match[1].length, schema.marks[mark].create()).removeStoredMark(schema.marks[mark]);
    })),
    new InputRule(/(?<![\\$])\$([^$\n]+)\$$/, (state, match, start, end) => {
      const tex = match[1];
      if (!tex || /^\s|\s$/.test(tex) || (/^\d/.test(tex) && /[-.,]$/.test(tex))) return null;
      return state.tr.replaceWith(start, end, schema.nodes.math_inline.create({ tex }));
    }, { inCodeMark: false }),
    // List and quote markers only wrap plain paragraphs. Inside a heading (or
    // any other block) they are literal text: wrapping a heading in a list
    // serializes the markers out of order (`## 1. Title` became `1. ## Title`)
    // instead of keeping what was typed.
    ...[
      [(/^\s*>\s$/), schema.nodes.blockquote, undefined],
      [(/^\s*([-+*])\s$/), schema.nodes.bullet_list, match => ({ bullet: match[1], tight: true })],
      [(/^(\d+)\.\s$/), schema.nodes.ordered_list, match => ({ order: +match[1], tight: true })],
    ].map(([pattern, type, attrs]) => {
      const rule = wrappingInputRule(pattern, type, attrs);
      const apply = rule.handler;
      return new InputRule(pattern, (state, match, start, end) => {
        if (state.selection.$from.parent.type !== schema.nodes.paragraph) return null;
        return apply(state, match, start, end);
      }, { inCodeMark: rule.inCodeMark });
    }),
    textblockTypeInputRule(/^(#{1,6})\s$/, schema.nodes.heading, match => ({ level: match[1].length })),
    textblockTypeInputRule(/^```([\w+#.-]*)\s$/, schema.nodes.code_block, match => ({ params: match[1] })),
    new InputRule(/^\[([ xX])\]\s$/, (state, match, start, end) => {
      const $from = state.doc.resolve(start);
      if ($from.parent.type !== schema.nodes.paragraph || $from.depth < 2) return null;
      const item = $from.node($from.depth - 1);
      if (item.type !== schema.nodes.list_item || $from.index($from.depth - 1) !== 0 || item.attrs.checked !== null) return null;
      return state.tr.delete(start, end).setNodeMarkup($from.before($from.depth - 1), null, { ...item.attrs, checked: match[1] !== ' ' });
    }, { inCodeMark: false })
  ];
  function splitTaskListItem(state, dispatch, view) {
    const { $from } = state.selection;
    let wasCheckedTask = false;
    for (let depth = $from.depth; depth > 0; depth--) {
      if ($from.node(depth).type === schema.nodes.list_item) {
        wasCheckedTask = $from.node(depth).attrs.checked === true;
        break;
      }
    }
    if (!wasCheckedTask) return splitListItem(schema.nodes.list_item)(state, dispatch, view);
    const atStart = $from.parentOffset === 0 && $from.depth >= 2 && $from.index($from.depth - 1) === 0;
    return splitListItem(schema.nodes.list_item)(state, dispatch ? tr => {
      const $next = tr.selection.$from;
      for (let depth = $next.depth; depth > 0; depth--) {
        const node = $next.node(depth);
        if (node.type === schema.nodes.list_item) {
          let targetPos = $next.before(depth), targetNode = node;
          if (atStart && $next.index(depth - 1) > 0) {
            const prev = $next.node(depth - 1).child($next.index(depth - 1) - 1);
            if (prev.type === schema.nodes.list_item) { targetPos -= prev.nodeSize; targetNode = prev; }
          }
          if (targetNode.attrs.checked === true) tr.setNodeMarkup(targetPos, null, { ...targetNode.attrs, checked: false });
          break;
        }
      }
      dispatch(tr);
    } : undefined, view);
  }
  let cachedDeco = null;
  function createTrailingInputWidget() {
    const input = document.createElement('button');
    input.type = 'button'; input.className = 'editor-trailing-input';
    input.tabIndex = -1;
    input.setAttribute('aria-label', 'Write a new paragraph at the end of the document');
    const refresh = () => { input.disabled = options.isLocked(); };
    input.folioRefresh = refresh; refreshers.add(refresh); refresh();
    input.addEventListener('click', () => {
      if (options.isLocked()) return;
      pendingTail = true;
      const paragraph = schema.nodes.paragraph.create();
      const pos = model.doc.content.size;
      const doc = model.doc.copy(model.doc.content.append(schema.nodes.doc.create(null, paragraph).content));
      model = { ...model, doc, ledger: null, segments: [...model.segments, { node: paragraph, from: model.source.length, to: model.source.length, raw: '' }] };
      view.updateState(stateFor(doc));
      view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, pos + 1)));
      view.focus();
    });
    return input;
  }
  function createEmptyHintWidget() {
    const hint = document.createElement('span');
    hint.className = 'folio-empty-hint'; hint.contentEditable = 'false';
    hint.setAttribute('aria-hidden', 'true');
    const key = document.createElement('span'); key.className = 'folio-empty-hint-key'; key.textContent = '/';
    const label = document.createElement('span'); label.textContent = 'Type for blocks…';
    hint.append(key, label);
    return hint;
  }
  function stateFor(doc, selection) {
    cachedDeco = null;
    return EditorState.create({ doc, selection: selection ? selectionAt(doc, sourceToRich(model, selection.anchor), sourceToRich(model, selection.head)) : undefined, plugins: [
      // A projection-only input gives the document a writable tail without
      // inserting an empty paragraph (and changing the file) on open or focus.
      new Plugin({ props: { decorations(state) {
        const { selection } = state;
        const emptyDocument = state.doc.childCount === 1 && state.doc.firstChild?.type === schema.nodes.paragraph && state.doc.firstChild.content.size === 0;
        const showHint = !options.isLocked() && !emptyDocument && selection.empty && selection.$from.depth === 1
            && selection.$from.parent.type === schema.nodes.paragraph
            && selection.$from.parent.content.size === 0
            && selection.$from.index(0) === state.doc.childCount - 1;
        const hintPos = showHint ? selection.$from.before(1) + 1 : -1;
        const docSize = state.doc.content.size;
        if (cachedDeco && cachedDeco.doc === state.doc && cachedDeco.docSize === docSize && cachedDeco.hintPos === hintPos) {
          return cachedDeco.set;
        }
        const widgets = [
          Decoration.widget(docSize, createTrailingInputWidget, { key: 'folio-trailing-input', side: 1, stopEvent: () => true, destroy: node => refreshers.delete(node.folioRefresh) })
        ];
        if (showHint) {
          widgets.push(Decoration.widget(hintPos, createEmptyHintWidget, { key: 'folio-empty-hint', side: 1 }));
        }
        const set = DecorationSet.create(state.doc, widgets);
        cachedDeco = { doc: state.doc, docSize, hintPos, set };
        return set;
      } } }),
      // A locked transition must also reject transactions that only set
      // stored marks (for example Ctrl+B at an empty selection). Otherwise the
      // mark survives the rejected open and bolds the user's next typing.
      new Plugin({ filterTransaction: tr => !options.isLocked() || (!tr.docChanged && !tr.storedMarksSet) }),
      new Plugin({
        // Public table repair policy replaces stock tableEditing's drag and
        // normalization behavior while keeping TableView/schema/commands.
        appendTransaction(transactions, oldState, newState) {
          if (!transactions.some(transaction => transaction.docChanged)) return null;
          return fixTables(newState, oldState);
        }
      }),
      inputRules({ rules: rules.map(rule => new InputRule(rule.match, (state, match, start, end) => state.selection.$from.parent.attrs.kind === 'source-edit' ? null : rule.handler(state, match, start, end))) }),
      keymap({
        'Mod-b': toggleMark(schema.marks.strong), 'Mod-i': toggleMark(schema.marks.em), 'Mod-`': toggleMark(schema.marks.code),
        'Mod-a': selectAllLogical, 'F2': () => focusHeadingMarker(),
        Backspace: chainCommands(guardBlockBoundary(true), deleteLogical(true)),
        Delete: chainCommands(guardBlockBoundary(false), deleteLogical(false)),
        'Mod-Backspace': guardBlockBoundary(true, true),
        'Mod-Delete': guardBlockBoundary(false, true),
        // Guard the word-delete shortcuts provided by ProseMirror's macOS base keymap as well.
        ...(baseKeymap === macBaseKeymap ? {
          'Alt-Backspace': guardBlockBoundary(true, true),
          'Alt-Delete': guardBlockBoundary(false, true),
          'Ctrl-Alt-Backspace': guardBlockBoundary(false, true),
          'Alt-d': guardBlockBoundary(false, true)
        } : {}),
        'Shift-Enter': insertSoftBreak,
        Enter: chainCommands(enterFence, enterLogical, tableEnter, completeDivider, splitTaskListItem, baseKeymap.Enter),
        Tab: chainCommands(tabCell(1), sinkListItem(schema.nodes.list_item)), 'Shift-Tab': chainCommands(tabCell(-1), liftListItem(schema.nodes.list_item)),
        'Mod-Enter': chainCommands(exitTableForward, exitCode),
        'Shift-Mod-Enter': exitTableBackward
      }), keymap(baseKeymap)
    ] });
  }
  // Force-sync a just-clicked native caret/range into ProseMirror state via
  // the same public posAtDOM behavior as the shell's pre-toggle capture.
  // Keyboard commands (Enter/Tab/Mod-Enter) must see the click target, not a
  // stale selection left over from an async selectionchange read. Pure
  // selection sync: NodeSelection/CellSelection projections are preserved,
  // only a plain inline text range that differs replaces the selection.
  function captureDOMSelection() {
    if (!view) return;
    if (isTabCellSelection(view.state.selection)) return;
    const dom = window.getSelection();
    if (!dom || dom.rangeCount !== 1 || !dom.anchorNode || !dom.focusNode) return;
    if (!view.dom.contains(dom.anchorNode) || !view.dom.contains(dom.focusNode)) return;
    let anchor, head;
    try {
      anchor = view.posAtDOM(dom.anchorNode, dom.anchorOffset, 1);
      head = view.posAtDOM(dom.focusNode, dom.focusOffset, dom.isCollapsed ? 1 : -1);
    } catch { return; }
    const doc = view.state.doc, current = view.state.selection;
    const $anchor = doc.resolve(anchor), $head = doc.resolve(head);
    if (!$anchor.parent.inlineContent || !$head.parent.inlineContent) return;
    // A native caret/range can be the DOM projection of a cell or node
    // selection. Only replace that selection when the DOM range is a plain
    // inline text range that differs from the selection it represents.
    if (!(current instanceof TextSelection) && current.anchor === anchor && current.head === head) return;
    const next = TextSelection.between($anchor, $head);
    // Preserve exact source endpoints while their normalized DOM projection
    // still matches. A secondary click can move the native caret without the
    // primary-mousedown bookmark reset, so a differing DOM range must replace
    // the old bookmark before opening a source card or running a command.
    if (current.eq(next)) return;
    view.dispatch(view.state.tr.setSelection(next));
  }
  function inBlockquote(selection) {
    return selection.$from.blockRange(selection.$to)?.parent.type === schema.nodes.blockquote;
  }
  function toggleBlockquote(state, dispatch, editor) {
    const command = inBlockquote(state.selection) ? lift : wrapIn(schema.nodes.blockquote);
    return command(state, dispatch, editor);
  }
  function currentContext(state) {
    const $from = state.selection.$from;
    let heading = null;
    for (let depth = $from.depth; depth > 0; depth--) {
      if ($from.node(depth).type === schema.nodes.heading) {
        heading = { pos: $from.before(depth), level: $from.node(depth).attrs.level };
        break;
      }
    }
    // Formatting state is reported per mark: `marks` is fully applied across
    // the selection, `mixed` is partially applied so the toolbar can show an
    // indeterminate state instead of claiming the whole range is formatted.
    const MARK_NAMES = ['strong', 'em', 'code', 'strike'];
    const selection = state.selection;
    const activeMarks = state.storedMarks || $from.marks();
    const marks = [], mixed = [];
    if (selection.empty) {
      for (const name of MARK_NAMES) if (activeMarks.some(mark => mark.type === schema.marks[name])) marks.push(name);
    } else {
      for (const name of MARK_NAMES) {
        const mark = schema.marks[name];
        if (!mark || !state.doc.rangeHasMark(selection.from, selection.to, mark)) continue;
        let everywhere = true;
        state.doc.nodesBetween(selection.from, selection.to, node => {
          if (!everywhere) return false;
          if (node.isText && !mark.isInSet(node.marks)) everywhere = false;
          return true;
        });
        (everywhere ? marks : mixed).push(name);
      }
    }
    let listKind = null;
    for (let depth = $from.depth; depth > 0; depth--) {
      const type = $from.node(depth).type;
      if (!listKind && type === schema.nodes.bullet_list) listKind = 'bullet';
      if (!listKind && type === schema.nodes.ordered_list) listKind = 'numbered';
    }
    return { table: isInTable(state), heading, code: $from.parent.type.spec.code === true, marks, mixed, list: listKind, quote: inBlockquote(selection) };
  }
  let activePopup = null;
  function closePopup(restore = false) {
    clearTimeout(linkClickTimer); linkClickTimer = 0;
    if (!activePopup) return;
    const { menu, trigger, cleanup } = activePopup; activePopup = null;
    cleanup?.();
    trigger?.setAttribute('aria-expanded', 'false'); menu.remove();
    if (restore) trigger?.focus();
  }
  function positionPopup(menu, rect) {
    document.body.append(menu);
    const width = menu.offsetWidth, height = menu.offsetHeight;
    menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - height - 8))}px`;
  }
  function openLinkPopover(anchor, edit) {
    finishComposition();
    closePopup();
    if (options.isLocked() || !anchor.isConnected || view.isDestroyed) return;
    const href = anchor.getAttribute('href') || '', openedRevision = revision;
    const menu = document.createElement('div'); menu.className = 'folio-link-popover';
    menu.setAttribute('role', 'dialog'); menu.setAttribute('aria-label', 'Link actions');
    menu.setAttribute('aria-describedby', 'folio-link-destination');
    const destination = document.createElement('div'); destination.id = 'folio-link-destination';
    destination.className = 'folio-link-destination'; destination.textContent = href; destination.title = href;
    const actions = document.createElement('div'); actions.className = 'folio-link-actions';
    const current = () => !view.isDestroyed && anchor.isConnected && revision === openedRevision && !options.isLocked();
    const focusEditor = () => { if (!view.isDestroyed) view.focus(); };
    function action(label, accessibleLabel, run) {
      const item = document.createElement('button'); item.type = 'button'; item.textContent = label;
      item.setAttribute('aria-label', accessibleLabel);
      item.onclick = () => {
        if (!current()) { closePopup(); return; }
        closePopup(); focusEditor();
        try { Promise.resolve(run()).catch(error => options.message?.(String(error?.message || error))); }
        catch (error) { options.message?.(String(error?.message || error)); }
      };
      actions.append(item); return item;
    }
    const open = action('Open link', 'Open link', () => options.openLink(href));
    const arrow = document.createElement('span'); arrow.setAttribute('aria-hidden', 'true'); arrow.textContent = ' ↗'; if (/^(https?:|mailto:)/i.test(href)) open.append(arrow);
    const editButton = action('Edit', 'Edit link', async () => { try { await edit(); } finally { focusEditor(); } });
    editButton.disabled = !edit;
    if (!edit) editButton.title = 'This destination is not directly editable.';
    action('Copy', 'Copy link', async () => {
      try { await navigator.clipboard.writeText(href); options.message?.('Link copied.'); }
      catch { options.message?.('The link could not be copied.'); }
    });
    menu.append(destination, actions);
    menu.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePopup(); focusEditor(); }
      else if (['ArrowLeft', 'ArrowRight'].includes(event.key)) {
        event.preventDefault();
        const buttons = [...actions.querySelectorAll('button:not(:disabled)')], index = buttons.indexOf(document.activeElement);
        buttons[(index + (event.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length]?.focus();
      }
    });
    menu.addEventListener('focusout', event => { if (!menu.contains(event.relatedTarget)) closePopup(); });
    const dismiss = () => closePopup();
    const update = () => { if (!current()) { const focused = menu.contains(document.activeElement); closePopup(); if (focused) focusEditor(); } };
    activePopup = { menu, trigger: null, update, cleanup() {
      window.removeEventListener('scroll', dismiss, true); window.removeEventListener('resize', dismiss); refreshers.delete(update);
    } };
    positionPopup(menu, anchor.getBoundingClientRect());
    window.addEventListener('scroll', dismiss, true); window.addEventListener('resize', dismiss); refreshers.add(update);
    open.focus({ preventScroll: true });
  }
  function scheduleLinkPopover(anchor, edit, event) {
    clearTimeout(linkClickTimer); linkClickTimer = 0;
    const dragged = event.detail > 0 && sourcePress && Math.hypot(event.clientX - sourcePress.x, event.clientY - sourcePress.y) >= 6;
    if (event.detail > 1 || dragged) { closePopup(); return; }
    const clickedRevision = revision, selection = window.getSelection();
    const endpoints = selection && [selection.anchorNode, selection.anchorOffset, selection.focusNode, selection.focusOffset];
    if (!event.detail) { openLinkPopover(anchor, edit); return; }
    linkClickTimer = setTimeout(() => {
      linkClickTimer = 0;
      const selected = window.getSelection();
      const extended = selected && !selected.isCollapsed && endpoints &&
        [selected.anchorNode, selected.anchorOffset, selected.focusNode, selected.focusOffset].some((value, index) => value !== endpoints[index]);
      if (!extended && revision === clickedRevision && !view.isDestroyed && anchor.isConnected) openLinkPopover(anchor, edit);
    }, 240);
  }
  function focusHeadingMarker() {
    const dom = view.domAtPos(view.state.selection.head).node;
    return revealSourceBlock(dom instanceof Element ? dom : dom.parentElement);
  }
  function openSlashMenu(trigger, options2 = {}) {
    if (options.isLocked()) return;
    if (options2.focusMenu !== false) finishComposition();
    closePopup();
    // Attached mode opens the same picker from the selection toolbar's More
    // button: no leading slash, anchored to the button, inserting at the
    // current selection. It reuses this picker rather than adding a second
    // popup system.
    const attached = options2.attached === true;
    const focusMenu = options2.focusMenu !== false;
    const anchorRect = attached && options2.anchor ? options2.anchor : null;
    const initial = sourceSelection(view.state);
    const start = attached ? initial.head : initial.head - 1;
    if (!attached) {
      if (initial.anchor !== initial.head || model.source.slice(start, initial.head) !== '/') return;
    }
    const menu = document.createElement('div'); menu.className = 'folio-slash-menu';
    menu.id = 'folio-block-suggestions';
    menu.setAttribute('role', 'listbox'); menu.setAttribute('aria-label', 'Insert block');
    const head = document.createElement('div'); head.className = 'folio-slash-head';
    const title = document.createElement('span'); title.className = 'folio-slash-title'; title.textContent = 'Insert block';
    const key = document.createElement('span'); key.className = 'folio-slash-key'; key.textContent = 'esc';
    head.append(title, key); head.setAttribute('aria-hidden', 'true');
    const list = document.createElement('div'); list.className = 'folio-slash-list';
    const submenu = document.createElement('div'); submenu.className = 'folio-slash-submenu';
    submenu.id = 'folio-block-submenu'; submenu.setAttribute('role', 'listbox'); submenu.hidden = true;
    const subhead = document.createElement('div'); subhead.className = 'folio-slash-subhead';
    const back = document.createElement('button');
    back.type = 'button'; back.className = 'folio-slash-back'; back.hidden = true;
    back.setAttribute('aria-label', 'Back to blocks');
    back.innerHTML = `<svg ${SLASH_ICON_SVG}><path d="m15 6-6 6 6 6"/></svg>`;
    const subtitle = document.createElement('span'); subtitle.className = 'folio-slash-subtitle';
    subtitle.setAttribute('aria-hidden', 'true');
    subhead.append(back, subtitle);
    const sublist = document.createElement('div'); sublist.className = 'folio-slash-sublist';
    submenu.append(subhead, sublist);
    menu.append(head, list, submenu);
    let active = 0, activeSub = 0, openIndex = -1, focusArea = 'root', attachedKeydown = null;
    let displayed = SLASH_BLOCKS, filtered = false, lastQuery = '';
    let hoverTimer = 0, closeTimer = 0;
    const mode = { menu, trigger, update: renderRoot, keydown, cleanup };

    function slashContext() {
      const selection = sourceSelection(view.state);
      if (!selection) return null;
      // Attached mode inserts at whatever is selected; the slash picker only
      // exists for a collapsed caret after a typed "/".
      if (attached) {
        // A block prefix at a cell's source line would remove the row from
        // its table. Refuse the picker while either selection edge is inside.
        for (const edge of [view.state.selection.$from, view.state.selection.$to]) {
          for (let depth = edge.depth; depth > 0; depth--) {
            if (edge.node(depth).type === schema.nodes.table) return null;
          }
        }
        return { head: selection.head, query: '' };
      }
      if (selection.anchor !== selection.head) return null;
      const position = selection.head;
      if (position < start + 1 || model.source[start] !== '/') return null;
      if (model.source.lastIndexOf('\n', start - 1) + 1 !== start) return null;
      const text = model.source.slice(start, position);
      if (/[\r\n]/.test(text)) return null;
      const { $from } = view.state.selection;
      // The picker inserts top-level block Markdown, so it only belongs on a
      // top-level empty paragraph; a list item or quote line has its own block
      // context where the same snippet would be wrong.
      if ($from.depth !== 1 || $from.parent.type !== schema.nodes.paragraph) return null;
      return { head: position, query: text.slice(1) };
    }
    function matchesQuery(item, query) {
      return `${item.label} ${item.keywords || ''} ${item.meta || ''}`.toLowerCase().includes(query);
    }
    function iconFor(item) {
      const icon = document.createElement('span'); icon.className = 'folio-slash-icon'; icon.setAttribute('aria-hidden', 'true');
      if (item.badge) { icon.classList.add('folio-slash-badge'); icon.textContent = item.badge; }
      else icon.innerHTML = `<svg ${SLASH_ICON_SVG}>${SLASH_ICON_BODY[item.icon] || SLASH_ICON_BODY.more}</svg>`;
      return icon;
    }
    function chevron() {
      const mark = document.createElement('span'); mark.className = 'folio-slash-chevron'; mark.setAttribute('aria-hidden', 'true');
      mark.innerHTML = `<svg ${SLASH_ICON_SVG}><path d="m9 6 6 6-6 6"/></svg>`;
      return mark;
    }
    async function choose(item) {
      const context = slashContext();
      if (!context) { closePopup(); return; }
      let snippet = item.snippet || '';
      let select = item.select;
      if (['image', 'math', 'mermaid'].includes(item.id) && options.editValue) {
        const original = model.source;
        closePopup();
        const value = await options.editValue(item.id === 'image'
          ? { title: 'Insert image', value: '', placeholder: 'Paste an image link or enter a file path' }
          : item.id === 'math'
            ? { title: 'Insert math block', value: '', placeholder: 'Enter a LaTeX formula, for example a^2 + b^2' }
            : { title: 'Insert Mermaid diagram', value: SLASH_MERMAID_BODY, placeholder: 'Enter a Mermaid diagram' });
        if (value === null || options.isLocked() || model.source !== original || view.isDestroyed) { if (!view.isDestroyed) view.focus(); return; }
        if (item.id === 'image') {
          const destination = value.trim().replace(/\\/g, '\\\\');
          const escaped = /\s/.test(destination) ? `<${destination.replace(/>/g, '\\>')}>` : destination.replace(/[()]/g, '\\$&');
          snippet = `![image](${escaped})`;
        } else if (item.id === 'math') snippet = `$$\n${value.trim()}\n$$`;
        else snippet = `\`\`\`mermaid\n${value.trim()}\n\`\`\``;
        select = null;
      }
      const next = select
        ? { anchor: select[0], head: select[1] }
        : { anchor: snippet.length, head: snippet.length };
      const selection = sourceSelection(view.state);
      const lineStart = model.source.lastIndexOf('\n', Math.min(selection.anchor, selection.head) - 1) + 1;
      let insertFrom = attached ? lineStart : start;
      let insertTo = attached ? lineStart : context.head;
      if (attached && item.standalone) {
        // A fence, table, or other complete block needs its own lines. Use
        // the containing top-level block so a multiline paragraph or list is
        // kept together and the insertion cannot consume its existing text.
        const segment = model.segments[view.state.selection.$from.index(0)];
        if (!segment) { closePopup(); return; }
        insertFrom = insertTo = segment.from;
        const preceding = model.source.slice(Math.max(0, insertFrom - 2), insertFrom);
        const leading = !insertFrom || preceding.endsWith('\n\n') ? '' : preceding.endsWith('\n') ? '\n' : '\n\n';
        next.anchor += leading.length;
        next.head += leading.length;
        snippet = leading + snippet + (insertTo < model.source.length ? '\n\n' : '');
      }
      closePopup();
      const outcome = replaceLogicalSelection(snippet, 'command',
        { from: insertFrom, to: insertTo, all: false, collapsed: insertTo === insertFrom }, next);
      if (!outcome.committed) options.message?.('This block could not be inserted into the Markdown source.');
      try { view.focus(); } catch {}
      if (outcome.committed && item.id === 'code') {
        const dom = view.domAtPos(view.state.selection.head).node;
        const container = (dom instanceof Element ? dom : dom.parentElement)?.closest('.code-container');
        requestAnimationFrame(() => {
          if (container) fenceInfoSync.get(container)?.();
          container?.querySelector('.code-fence-info:not([hidden])')?.focus();
        });
      }
    }
    function rowFor(item, index, isSub) {
      const row = document.createElement('button');
      row.type = 'button'; row.className = 'folio-slash-row';
      row.dataset.slashIndex = String(index);
      row.id = isSub ? `folio-block-sub-option-${index}` : `folio-block-option-${index}`;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', 'false');
      row.append(iconFor(item));
      const label = document.createElement('span'); label.className = 'folio-slash-label'; label.textContent = item.label;
      row.append(label);
      if (item.meta) {
        const meta = document.createElement('span'); meta.className = 'folio-slash-meta'; meta.textContent = item.meta;
        meta.setAttribute('aria-hidden', 'true');
        row.append(meta);
      }
      if (item.children) {
        row.setAttribute('aria-haspopup', 'listbox');
        row.setAttribute('aria-expanded', 'false');
        row.append(chevron());
      }
      row.addEventListener('mousedown', event => event.preventDefault());
      if (isSub) {
        row.addEventListener('pointerenter', () => {
          cancelClose(); focusArea = 'sub'; activeSub = index; paint();
        });
        row.addEventListener('click', () => choose(item));
      } else {
        row.addEventListener('pointerenter', () => {
          cancelClose();
          focusArea = 'root'; active = index;
          if (openIndex >= 0 && openIndex !== index) closeSub();
          if (item.children && openIndex !== index) scheduleOpen(index);
          paint();
        });
        row.addEventListener('click', () => {
          if (item.children) {
            if (openIndex === index && focusArea === 'sub') closeSub();
            else openSub(index, true);
            paint();
          } else choose(item);
        });
      }
      return row;
    }
    function activeRow() {
      return focusArea === 'sub' && openIndex >= 0 ? sublist.children[activeSub] : list.children[active];
    }
    function paint() {
      for (const row of list.querySelectorAll(':scope > button')) {
        const index = Number(row.dataset.slashIndex);
        row.setAttribute('aria-selected', String(index === active));
        if (row.hasAttribute('aria-haspopup')) row.setAttribute('aria-expanded', String(!filtered && index === openIndex));
      }
      for (const row of sublist.querySelectorAll(':scope > button')) {
        const index = Number(row.dataset.slashIndex);
        row.setAttribute('aria-selected', String(focusArea === 'sub' && index === activeSub));
      }
      const current = focusArea === 'sub' && openIndex >= 0
        ? `folio-block-sub-option-${activeSub}` : `folio-block-option-${active}`;
      trigger.setAttribute('aria-activedescendant', current);
    }
    function cancelClose() { clearTimeout(closeTimer); closeTimer = 0; }
    function scheduleClose() {
      cancelClose();
      closeTimer = setTimeout(() => {
        closeTimer = 0;
        if (!activePopup) return;
        exitSub();
      }, 160);
    }
    function closeSub() {
      clearTimeout(hoverTimer); hoverTimer = 0;
      if (openIndex >= 0) {
        const row = list.querySelector(`:scope > button[data-slash-index="${openIndex}"]`);
        row?.setAttribute('aria-expanded', 'false');
      }
      openIndex = -1;
      submenu.hidden = true;
      sublist.replaceChildren();
      submenu.classList.remove('open-left');
      submenu.style.top = '';
      menu.classList.remove('compact');
      back.hidden = true;
      focusArea = 'root';
    }
    function exitSub() {
      const parent = openIndex;
      closeSub(); active = Math.max(0, parent); paint();
      if (activePopup) place();
    }
    function positionSubmenu() {
      if (menu.classList.contains('compact')) return;
      const parentRow = list.querySelector(`:scope > button[data-slash-index="${openIndex}"]`);
      if (!parentRow) return;
      submenu.classList.remove('open-left');
      submenu.style.top = '0px';
      const menuRect = menu.getBoundingClientRect(), rowRect = parentRow.getBoundingClientRect();
      const subHeight = submenu.offsetHeight;
      const top = Math.max(6 - menuRect.top,
        Math.min(rowRect.top - menuRect.top - 5, window.innerHeight - 8 - menuRect.top - subHeight));
      submenu.style.top = `${Math.round(top)}px`;
      if (menuRect.left + menuRect.width - 4 + submenu.offsetWidth > window.innerWidth - 8) submenu.classList.add('open-left');
    }
    function renderSub() {
      const parent = displayed[openIndex];
      if (!parent?.children) { closeSub(); return; }
      subtitle.textContent = parent.title || parent.label;
      submenu.setAttribute('aria-label', `${parent.title || parent.label} blocks`);
      sublist.replaceChildren();
      parent.children.forEach((child, index) => sublist.append(rowFor(child, index, true)));
      submenu.hidden = false;
      positionSubmenu();
      const parentRow = list.querySelector(`:scope > button[data-slash-index="${openIndex}"]`);
      parentRow?.setAttribute('aria-expanded', 'true');
    }
    function openSub(index, focus) {
      if (!displayed[index]?.children) return;
      clearTimeout(hoverTimer); hoverTimer = 0;
      cancelClose();
      if (openIndex !== index) activeSub = 0;
      openIndex = index; active = index;
      if (focus) focusArea = 'sub';
      // A flyout needs room to the right of the picker. When it does not fit
      // (narrow windows, the app's 600px minimum), the submenu becomes an
      // in-place drill-down with a back row instead of leaving the viewport.
      const fits = menu.getBoundingClientRect().left + menu.offsetWidth + 236 <= window.innerWidth - 8;
      menu.classList.toggle('compact', !fits);
      back.hidden = fits;
      renderSub();
      if (!fits) place();
      paint();
      if (focus) activeRow()?.scrollIntoView({ block: 'nearest' });
    }
    function scheduleOpen(index) {
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => {
        hoverTimer = 0;
        if (!activePopup) return;
        if (!slashContext()) { closePopup(); return; }
        if (active !== index || openIndex === index) return;
        openSub(index, false);
      }, 90);
    }
    function place() {
      if (attached) {
        // Anchored to the More button, flipping above when the viewport below
        // is short, and clamped to the window like every other popup here.
        let rect = anchorRect;
        if (!rect) { try { const at = view.coordsAtPos(view.state.selection.from); rect = { left: at.left, right: at.right, top: at.top, bottom: at.bottom, width: at.right - at.left }; } catch { rect = null; } }
        const gap = 8, margin = 10;
        const width = menu.offsetWidth, height = menu.offsetHeight;
        const box = rect || { left: window.innerWidth / 2, right: window.innerWidth / 2, top: 80, bottom: 80, width: 0 };
        const below = box.bottom + gap, above = box.top - gap - height;
        const useAbove = below + height > window.innerHeight - margin && above >= margin;
        const top = Math.max(margin, Math.min(useAbove ? above : below, window.innerHeight - margin - height));
        const left = Math.max(margin, Math.min(box.left + (box.width || 0) / 2 - width / 2, window.innerWidth - width - margin));
        menu.style.left = `${Math.round(left)}px`;
        menu.style.top = `${Math.round(top)}px`;
        menu.dataset.side = useAbove ? 'above' : 'below';
        return;
      }
      // Anchor to the slash itself, not the moving caret: filtering must not
      // drag the picker sideways with every typed character.
      let anchor;
      try { anchor = view.coordsAtPos(sourceToRich(model, start)); } catch { anchor = null; }
      if (!anchor) anchor = view.coordsAtPos(view.state.selection.from);
      const gap = 9, margin = 10;
      const width = menu.offsetWidth, height = menu.offsetHeight;
      const below = anchor.bottom + gap, above = anchor.top - gap - height;
      const useAbove = below + height > window.innerHeight - margin && above >= margin;
      const top = Math.max(margin, Math.min(useAbove ? above : below, window.innerHeight - margin - height));
      const left = Math.max(margin, Math.min(anchor.left, window.innerWidth - width - margin));
      menu.style.left = `${Math.round(left)}px`;
      menu.style.top = `${Math.round(top)}px`;
      menu.dataset.side = useAbove ? 'above' : 'below';
    }
    function renderRoot() {
      // Image insertion carries its own file/path consent workflow; it stays in
      // the slash picker proper, never in the selection toolbar's overflow.
      const blocks = attached
        ? SLASH_BLOCKS.map(item => item.children ? { ...item, children: item.children.filter(child => child.id !== 'image') } : item)
        : SLASH_BLOCKS;
      const context = slashContext();
      if (!context) { closePopup(); return; }
      const query = context.query.trim().toLowerCase();
      filtered = Boolean(query);
      displayed = filtered ? SLASH_LEAVES.filter(item => matchesQuery(item, query)) : blocks;
      if (filtered) closeSub();
      else if (openIndex >= 0 && !displayed[openIndex]?.children) closeSub();
      if (filtered && query !== lastQuery) { active = 0; activeSub = 0; }
      lastQuery = query;
      active = displayed.length ? Math.min(Math.max(0, active), displayed.length - 1) : 0;
      list.replaceChildren();
      if (!displayed.length) {
        // Keep the picker alive with an explicit empty state. Closing it here
        // meant a mistyped query silently removed the picker, and backspacing
        // could not bring it back.
        const empty = document.createElement('div');
        empty.className = 'folio-slash-empty';
        empty.setAttribute('role', 'status');
        empty.textContent = 'No blocks match';
        list.append(empty);
        title.textContent = 'Blocks';
        submenu.hidden = true;
        trigger.removeAttribute('aria-activedescendant');
        place();
        return;
      }
      displayed.forEach((item, index) => list.append(rowFor(item, index, false)));
      title.textContent = filtered ? 'Blocks' : 'Insert block';
      if (!filtered && openIndex >= 0) renderSub();
      else { submenu.hidden = true; }
      place();
      paint();
    }
    function onViewportChange(event) {
      if (event?.type === 'scroll' && menu.contains(event.target)) return;
      // An attached menu hangs off a static button; scrolling the document
      // must not dismiss it.
      if (attached && event?.type === 'scroll') { place(); return; }
      closePopup();
    }
    function cleanup() {
      clearTimeout(hoverTimer); clearTimeout(closeTimer); hoverTimer = 0; closeTimer = 0;
      if (attachedKeydown) document.removeEventListener('keydown', attachedKeydown, true);
      attachedKeydown = null;
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('blur', onViewportChange);
      document.removeEventListener('scroll', onViewportChange, true);
      trigger.removeAttribute('aria-controls');
      trigger.removeAttribute('aria-activedescendant');
      trigger.removeAttribute('aria-expanded');
    }
    function keydown(event) {
      if (event.isComposing) return false;
      if (event.key === 'Escape') {
        if (openIndex >= 0) exitSub();
        else {
          closePopup();
          if (attached) { try { view.focus(); } catch {} }
        }
        return true;
      }
      if (event.key === 'Tab') {
        const returnTo = attached && trigger !== view.dom ? trigger : null;
        closePopup();
        returnTo?.focus({ preventScroll: true });
        return false;
      }
      if (event.key === 'Home' || event.key === 'End' || event.key === 'PageUp' || event.key === 'PageDown') { closePopup(); return false; }
      if ((event.shiftKey || event.ctrlKey || event.metaKey || event.altKey)
          && ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(event.key)) {
        // Modified chords belong to editing/navigation, not the picker.
        closePopup(); return false;
      }
      if (event.key === 'ArrowRight') {
        if (focusArea === 'root' && displayed[active]?.children) { openSub(active, true); return true; }
        return false;
      }
      if (event.key === 'ArrowLeft') {
        if (focusArea === 'sub') { exitSub(); return true; }
        return false;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        if (focusArea === 'sub' && openIndex >= 0) {
          const children = displayed[openIndex]?.children || [];
          if (!children.length) return true;
          activeSub = (activeSub + delta + children.length) % children.length;
        } else {
          if (!displayed.length) return true;
          active = (active + delta + displayed.length) % displayed.length;
          if (openIndex >= 0 && openIndex !== active) closeSub();
        }
        paint(); activeRow()?.scrollIntoView({ block: 'nearest' });
        return true;
      }
      if (event.key === 'Enter') {
        if (focusArea === 'sub' && openIndex >= 0) {
          const child = displayed[openIndex]?.children?.[activeSub];
          if (child) choose(child);
          return true;
        }
        const item = displayed[active];
        if (!item) { closePopup(); return false; }
        if (item.children) openSub(active, true);
        else choose(item);
        return true;
      }
      return false;
    }
    back.addEventListener('mousedown', event => event.preventDefault());
    back.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); exitSub(); });
    submenu.addEventListener('pointerenter', cancelClose);
    submenu.addEventListener('pointerleave', scheduleClose);
    menu.addEventListener('pointerleave', scheduleClose);
    list.addEventListener('scroll', () => { if (openIndex >= 0 && !submenu.hidden) positionSubmenu(); }, { passive: true });
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('blur', onViewportChange);
    document.addEventListener('scroll', onViewportChange, true);
    trigger.setAttribute('aria-controls', menu.id);
    trigger.setAttribute('aria-expanded', 'true');
    document.body.append(menu);
    activePopup = mode;
    renderRoot();
    if (activePopup !== mode) return;
    if (attached) {
      menu.tabIndex = -1;
      menu.addEventListener('keydown', event => {
        if (event.isComposing) return;
        if (keydown(event)) { event.preventDefault(); event.stopPropagation(); }
      });
      // Escape must close the picker even if focus is still on the trigger
      // during the frame before the menu takes focus. Hover-open keeps the
      // caret in the document, so a keystroke also dismisses it instead of
      // leaving it floating over the text being typed.
      attachedKeydown = event => {
        if (activePopup !== mode || menu.contains(event.target) || document.querySelector('dialog[open]')) return;
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePopup(); return; }
        if (focusMenu || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.key.length === 1 || ['Backspace', 'Delete', 'Enter', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) closePopup();
      };
      document.addEventListener('keydown', attachedKeydown, true);
      if (focusMenu) requestAnimationFrame(() => { try { menu.focus({ preventScroll: true }); } catch {} });
    }
  }
  // Task list: an ordinary list item toggles into an unchecked task, a task
  // toggles back to plain. A paragraph first becomes a bullet list.
  function taskListCommand(state, dispatch) {
    const { $from } = state.selection;
    for (let depth = $from.depth; depth > 0; depth--) {
      const node = $from.node(depth);
      if (node.type !== schema.nodes.list_item) continue;
      if (dispatch) {
        const checked = node.attrs.checked;
        const next = checked === true ? null : checked === false ? null : false;
        dispatch(state.tr.setNodeMarkup($from.before(depth), null, { ...node.attrs, checked: next }));
      }
      return true;
    }
    const wrap = wrapInList(schema.nodes.bullet_list);
    if (!wrap(state)) return false;
    if (!dispatch) return true;
    wrap(state, tr => {
      let target = null;
      const end = Math.max(0, Math.min(tr.selection.to, tr.doc.content.size));
      tr.doc.nodesBetween(Math.min(tr.selection.from, end), end, (node, pos) => {
        if (target === null && node.type === schema.nodes.list_item) target = pos;
        return target === null;
      });
      if (target !== null) {
        const item = tr.doc.nodeAt(target);
        if (item) tr.setNodeMarkup(target, null, { ...item.attrs, checked: false });
      }
      dispatch(tr);
    });
    return true;
  }

  function clearFormulaNodeSelection() {
    const selection = view.state.selection;
    if (!(selection instanceof NodeSelection) || !['math_block', 'math_inline'].includes(selection.node.type.name)) return false;
    const next = Selection.findFrom(view.state.doc.resolve(selection.to), 1, true)
      || Selection.findFrom(view.state.doc.resolve(selection.from), -1, true);
    if (next) view.dispatch(view.state.tr.setSelection(next));
    return true;
  }
  function paragraphView(node) {
    const dom = document.createElement('p');
    const update = next => {
      if (next.type !== schema.nodes.paragraph) return false;
      const length = next.content.size;
      const defer = length <= MAX_DEFERRED_PARAGRAPH_LENGTH &&
        next.content.content.every(child => child.isText);
      if (defer) {
        const lines = String(Math.max(1, Math.ceil(length / 80)));
        if (dom.dataset.folioLines !== lines) dom.dataset.folioLines = lines;
      } else dom.removeAttribute('data-folio-lines');
      return true;
    };
    update(node);
    return { dom, contentDOM: dom, update };
  }
  function finishComposition() {
    // The DOM observer can still hold the final IME mutation in this task,
    // including when a compositionend event has already reached the editor.
    // Use ProseMirror's own flush before the browser hides or replaces the DOM.
    if (!view.composing && !view.input.compositionPendingChanges) return;
    view.domObserver.flush();
    __endComposition(view);
  }
  const savedContentVisibility = new WeakMap();
  function coordsAtPosition(pos) {
    if (!view.dom.classList.contains('folio-many-blocks')) return view.coordsAtPos(pos);
    const $pos = view.state.doc.resolve(pos);
    const block = $pos.depth ? view.nodeDOM($pos.before(1)) : view.nodeDOM(pos);
    if (!(block instanceof HTMLElement) || !(block.hasAttribute('data-folio-lines') || block.classList.contains('folio-deferred-table'))
        || getComputedStyle(block).contentVisibility !== 'auto') return view.coordsAtPos(pos);

    const scroller = view.dom.closest('#reader-scroll');
    const viewport = scroller?.getBoundingClientRect(), bounds = block.getBoundingClientRect();
    const offscreen = viewport && (bounds.bottom <= viewport.top || bounds.top >= viewport.bottom);
    if (!offscreen && block.checkVisibility?.({ contentVisibilityAuto: true }) !== false) {
      const coords = view.coordsAtPos(pos);
      if (coords.top || coords.bottom || coords.left || coords.right) return coords;
    }

    // A skipped block has an intrinsic box, while the text rect may be zero
    // or estimated. Activate this block through the scroll that follows.
    let saved = savedContentVisibility.get(block);
    if (!saved) {
      saved = { previous: block.style.contentVisibility, frame: 0 };
      savedContentVisibility.set(block, saved);
    } else if (saved.frame) {
      cancelAnimationFrame(saved.frame);
    }
    block.style.contentVisibility = 'visible';
    try { return view.coordsAtPos(pos); }
    finally {
      saved.frame = requestAnimationFrame(() => {
        savedContentVisibility.delete(block);
        block.style.contentVisibility = saved.previous;
      });
    }
  }
  function handlePlainPaste(editor, event) {
    const data = event.clipboardData;
    if (!data) return false;
    // Markdown is canonical, so the plain-text payload wins even when the
    // clipboard also carries HTML. Round-tripping HTML through the rich
    // schema dropped fenced-code info strings, rewrote list spacing and
    // mangled TeX. HTML remains the fallback only when no text is offered.
    let text = data.getData('text/plain');
    if (isInTable(editor.state) && (editor.state.selection instanceof CellSelection || !crossesTableCells(editor.state))) {
      const values = clipboardTable(data, text);
      if (values) {
        event.preventDefault();
        if (options.isLocked()) return true;
        let overBudget = false;
        const applied = pasteTableCells(editor.state, tr => {
          if (!budget.allows(updateSource(tr.doc, model).source)) { overBudget = true; return; }
          editor.dispatch(tr.setMeta('folio-action', true).scrollIntoView());
        }, values);
        if (overBudget) options.message?.(budget.message);
        else if (!applied) options.message?.('Paste a smaller rectangular range into a Markdown table.');
        return true;
      }
    }
    if (!text) return false;
    if (crossesTableCells(editor.state)) {
      event.preventDefault();
      options.message?.('Pasting across table cells is not supported. Paste inside one cell.');
      return true;
    }
    // A cell is GFM inline content: a raw newline would split the row. Use
    // the cell's existing hard-break spelling instead.
    if (isInTable(editor.state) && editor.state.selection instanceof TextSelection) {
      text = text.replace(/\\*\|/g, match => {
        const slashes = match.length - 1;
        return '\\'.repeat(slashes + (slashes % 2 === 0 ? 1 : 0)) + '|';
      }).replace(/\r\n|\r|\n/g, '<br>');
    }
    if (pendingTail && editor.state.selection.empty && editor.state.selection.$from.parent.content.size === 0 && editor.state.selection.from === editor.state.doc.content.size - 1) {
      pendingTail = false;
      const prefix = model.source.length ? (model.source.endsWith('\n') ? '\n' : '\n\n') : '';
      return replaceLogicalSelection(prefix + text, 'paste', { from: model.source.length, to: model.source.length, all: false }).handled;
    }
    const logical = logicalRange(editor.state);
    const caret = sourceSelection(editor.state);
    const range = logical || { from: Math.min(caret.anchor, caret.head), to: Math.max(caret.anchor, caret.head), all: false };
    return replaceLogicalSelection(text, 'paste', range).handled;
  }

  view = new EditorView(parent, {
    // Keep the view focusable during temporary transition protection; the
    // transaction filter below enforces the effective lock for document edits.
    state: stateFor(model.doc), editable: () => !options.isUserLocked(),
    attributes: state => ({
      'aria-label': 'Formatted Markdown editor',
      spellcheck: 'true',
      class: [folioPaintActive && 'folio-paint', state.doc.childCount >= OFFSCREEN_PARAGRAPH_THRESHOLD && 'folio-many-blocks'].filter(Boolean).join(' ')
    }),
    nodeViews: { paragraph: paragraphView, list_item: listItem, image: imageView, math_inline: mathView, math_block: mathView, code_block: codeView, raw_block: rawView, raw_inline: rawInlineView, table: tableView },
    dispatchTransaction(tr) {
      const beforeSelection = sourceSelection(view.state);
      const tabMeta = tr.getMeta('folio-tab-cell');
      const commit = tr.getMeta('folio-source-commit');
      const result = view.state.applyTransaction(tr), changed = !result.state.doc.eq(view.state.doc);
      if (changed || !result.state.selection.eq(view.state.selection)) tabSelection = null;
      if (pendingTail && (changed || result.state.selection.from !== result.state.doc.content.size - 1)) pendingTail = false;
      const composition = tr.getMeta('composition') || (view.composing ? view.input?.compositionID : null) || null;
      if (commit) {
        // Fail closed: an appendTransaction repair that changes the canonical
        // parse means the exact source splice cannot be represented. Keep the
        // previous model/view/source/bookmark/history and report the rejection
        // instead of re-serializing canonical source back through the schema.
        if (!result.state.doc.eq(commit.model.doc)) {
          commitOutcome = false;
          options.message('This edit could not be applied as an exact source change. The previous document is preserved.');
          return;
        }
        revision++;
        if (!model.sourceEdit && commit.sourceEdit?.from === 0 && commit.sourceEdit.to === model.source.length) {
          // Keep one parsed snapshot for undo of a whole-document replacement.
          fullReplacementUndoModel = model;
        }
        if (commit.sourceEdit) headingMetadata.splice(model, commit.model, commit.sourceEdit);
        else headingMetadata.reset();
        model = attachModel(commit.model, result.state.doc);
        view.updateState(result.state);
        notifyContext(result.state);
        try { syncTableChrome(); } catch {}
        if (commit.preserveSelection) {
          if (commit.previousBookmark) {
            setBookmark(commit.previousBookmark.anchor, commit.previousBookmark.head, result.state, commit.previousBookmark.all);
          } else {
            bookmark = null;
          }
          if (commit.previousTabSelection
              && commit.previousTabSelection.from === result.state.selection.from
              && commit.previousTabSelection.to === result.state.selection.to
              && commit.previousTabSelection.anchor === result.state.selection.anchor
              && commit.previousTabSelection.head === result.state.selection.head) {
            tabSelection = commit.previousTabSelection;
          }
        } else {
          setBookmark(commit.selection.anchor, commit.selection.head, result.state);
        }
        commitOutcome = true;
        options.onChange(model.source, sourceSelection(result.state), beforeSelection, commit.typing, commit.undoGroup || composition);
        activePopup?.update?.();
        return;
      }
      let nextModel = changed ? tryTextEdits(model, result.transactions, result.state.doc) || updateSource(result.state.doc, model) : model;
      if (changed && model.sourceEdit) nextModel.sourceEdit = { from: model.sourceEdit.from, to: model.sourceEdit.to + nextModel.source.length - model.source.length };
      if (changed && nextModel.source !== model.source) { revision++; bookmark = null; }
      if (changed) headingMetadata.map(result.transactions);
      model = nextModel;
      view.updateState(result.state);
      notifyContext(result.state);
      try { syncTableChrome(); } catch {}
      if (tabMeta) tabSelection = { from: result.state.selection.from, to: result.state.selection.to, anchor: result.state.selection.anchor, head: result.state.selection.head };
      if (changed) {
        const typing = !tr.getMeta('folio-action') && tr.steps.every(step => { const json = step.toJSON(); return json.stepType === 'replace' && (!json.slice || json.slice.content?.every(node => node.type === 'text')); });
        options.onChange(model.source, sourceSelection(result.state), beforeSelection, typing, composition);
      }
      activePopup?.update?.();
    },
    handleClickOn(editor, pos, node, nodePos, event, direct) {
      if (!direct || !['math_block', 'math_inline'].includes(node.type.name) || event.button !== 0
          || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
      clearFormulaNodeSelection();
      window.getSelection()?.removeAllRanges();
      syncFolioHighlight();
      return true;
    },
    handleKeyDown(editor, event) {
      if (event.isComposing) return false;
      // A guarded reading range is not in editor state. Adopt it before the
      // keymap runs so Delete/Backspace/typing replace the visible interval.
      // Modifier-only presses and copy/cut shortcuts keep the native range so
      // clipboard behavior is unchanged.
      const pressed = event.key.toLowerCase();
      const clipboardShortcut = (event.ctrlKey || event.metaKey) && !event.altKey && (pressed === 'c' || pressed === 'x');
      if (selectionGuarded && !MODIFIER_KEYS.has(event.key) && !clipboardShortcut) resyncGuardedSelection();
      // A click can update the browser caret before ProseMirror observes its
      // selectionchange. Adopt it before source-edit keyboard commands run.
      if (model.sourceEdit) captureDOMSelection();
      if (event.key === 'Escape' && !model.sourceEdit && !activePopup && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        captureDOMSelection();
        const selection = editor.state.selection;
        if (!selection.empty || selection instanceof NodeSelection) {
          const head = editor.state.doc.resolve(selection.head);
          const caret = Selection.findFrom(head, 1, true) || Selection.findFrom(head, -1, true);
          if (caret) {
            releaseBookmark(); tabSelection = null;
            editor.dispatch(editor.state.tr.setSelection(caret));
            syncFolioHighlight();
            event.preventDefault(); return true;
          }
        }
      }
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && pressed === 'a') {
        return selectAllLogical(editor.state, editor.dispatch, editor);
      }
      if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey && document.activeElement === editor.dom) {
        captureDOMSelection();
        if (indentSelection(editor, event.shiftKey)) { event.preventDefault(); return true; }
      }
      if (model.sourceEdit && (event.ctrlKey || event.metaKey) && event.shiftKey && ['Home', 'End'].includes(event.key)) {
        const edge = event.key === 'Home' ? 0 : editor.state.doc.content.size;
        editor.dispatch(editor.state.tr.setSelection(TextSelection.between(editor.state.selection.$anchor, editor.state.doc.resolve(edge))).scrollIntoView());
        event.preventDefault(); return true;
      }
      if (model.sourceEdit && !options.isLocked() && !event.ctrlKey && !event.metaKey && !event.altKey) {
        // A source card is an explicit block-editing surface. Repeated plain
        // horizontal arrows should stop at its edges rather than silently
        // moving the caret into the surrounding rendered document. Modified
        // selection/navigation and Escape still provide document-wide access.
        const caret = editor.state.selection;
        if (!event.shiftKey && caret.empty && caret.$head.parent.type === schema.nodes.raw_block
            && caret.$head.parent.attrs.kind === 'source-edit'
            && ((event.key === 'ArrowLeft' && caret.$head.parentOffset === 0)
              || (event.key === 'ArrowRight' && caret.$head.parentOffset === caret.$head.parent.content.size))) {
          event.preventDefault(); return true;
        }
        const selection = sourceSelection(editor.state);
        let from = Math.min(selection.anchor, selection.head), to = Math.max(selection.anchor, selection.head);
        if (event.key === 'Escape') {
          const openingBlock = model.sourceEdit.from === 0;
          collapseSourceCard();
          headingMetadata.reset();
          editor.updateState(stateFor(model.doc, selection));
          const disclosure = openingBlock && editor.dom.querySelector('.front-matter-toggle:not(:disabled)');
          if (disclosure) disclosure.focus({ preventScroll: true });
          else editor.focus();
          event.preventDefault(); return true;
        }
        if (['Enter', 'Backspace', 'Delete'].includes(event.key)) {
          if (from === to && event.key !== 'Enter') {
            const unit = graphemeUnit(model.source, from, event.key === 'Backspace');
            if (unit) { from = unit.from; to = unit.to; }
          }
          event.preventDefault();
          return replaceLogicalSelection(event.key === 'Enter' ? '\n' : '', 'typing', { from, to, all: false }).handled;
        }
      }
      if (activePopup?.keydown?.(event)) return true;
      // Navigate in the editable document, excluding the trailing click target.
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key === 'End') {
        releaseBookmark();
        tabSelection = null;
        const end = editor.state.doc.resolve(editor.state.doc.content.size);
        const selection = Selection.findFrom(end, -1, true) || Selection.atEnd(editor.state.doc);
        editor.dispatch(editor.state.tr.setSelection(selection).scrollIntoView());
        return true;
      }
      if (NAVIGATION_KEYS.has(event.key)) { options.checkpoint(); releaseBookmark(); tabSelection = null; }
      if (event.key === 'Enter' || event.key === 'Tab') captureDOMSelection();
      const key = event.key.toLowerCase();
      if ((event.ctrlKey || event.metaKey) && !event.altKey && (key === 'z' || key === 'y')) { options.undo(key === 'y' || event.shiftKey); return true; }
      return false;
    },
    handleTextInput(editor, from, to, text) {
      if (editor.composing) return false;
      if (crossesTableCells(editor.state)) {
        options.message?.('Typing across table cells is not supported. Edit within one cell.');
        return true;
      }
      if (pendingTail && editor.state.selection.$from.parent.content.size === 0 && from === editor.state.doc.content.size - 1) {
        pendingTail = false;
        const prefix = model.source.length ? (model.source.endsWith('\n') ? '\n' : '\n\n') : '';
        const result = replaceLogicalSelection(prefix + text, 'typing', { from: model.source.length, to: model.source.length, all: false });
        if (result.committed && text === '/') openSlashMenu(editor.dom);
        return result.handled;
      }
      if (model.sourceEdit) {
        return replaceLogicalSelection(text, 'typing', { from: richToSource(model, from), to: richToSource(model, to), all: false }).handled;
      }
      if (text === ']' && from === to && !options.isLocked()) {
        const caret = editor.state.doc.resolve(from);
        const paragraph = caret.parent;
        if (caret.depth === 1 && paragraph.type === schema.nodes.paragraph &&
            paragraph.childCount === 1 && paragraph.firstChild.isText &&
            !paragraph.firstChild.marks.length && !editor.state.storedMarks?.length) {
          const before = paragraph.textContent.slice(0, caret.parentOffset);
          const syntax = (before + text).match(/(?:\[\[[^\[\]\n]+\]\]|\[\^[^\[\]\n]+\])$/)?.[0];
          if (syntax) {
            const segment = model.segments[caret.index(0)];
            const raw = segment?.raw.replace(/\r?\n$/, '');
            // The incomplete spelling may contain escaped brackets. Require
            // the entire plain paragraph to agree before splicing its suffix.
            if (segment?.node === paragraph && caret.parentOffset === paragraph.content.size &&
                raw?.replace(/\\([\[\]\^])/g, '$1') === before) {
              const suffix = raw.match(/(?:\\?\[\\?\[[^\[\]\n]+\\?\]|\\?\[\\?\^[^\[\]\n]+)$/)?.[0];
              if (suffix && suffix.replace(/\\([\[\]\^])/g, '$1') === syntax.slice(0, -1)) {
                const end = segment.from + raw.length;
                return replaceLogicalSelection(syntax, 'typing', { from: end - suffix.length, to: end, all: false }).handled;
              }
            }
          }
        }
      }
      if (text === '/' && from === to && editor.state.selection.$from.depth === 1
          && editor.state.selection.$from.parent.type === schema.nodes.paragraph
          && editor.state.selection.$from.parent.content.size === 0 && !options.isLocked()) {
        editor.dispatch(editor.state.tr.insertText(text, from, to));
        openSlashMenu(editor.dom);
        return true;
      }
      // A formatting command (Ctrl+B/Ctrl+I or a toolbar mark) sets stored
      // marks on the ProseMirror state. The logical source splice below would
      // reparse the document and silently discard them, so an explicit mark
      // intent must take the native rich-text path and let the serializer emit
      // the Markdown delimiters.
      if (editor.state.storedMarks !== null) return false;
      const range = bookmarkRange(editor.state);
      if (range) {
        if (bookmark.all) {
          if (!(editor.state.selection instanceof AllSelection)) return false;
          return replaceLogicalSelection(text, 'typing', { from: 0, to: model.source.length, all: true, collapsed: false }).handled;
        }
        const pmFrom = Math.min(bookmark.pmAnchor, bookmark.pmHead), pmTo = Math.max(bookmark.pmAnchor, bookmark.pmHead);
        if (from !== pmFrom || to !== pmTo) return false;
        // A source offset inside an empty paragraph is the blank separator
        // itself, not a text position. Let ProseMirror insert into the visible
        // empty paragraph and serialize the block instead of splicing into the
        // separator (which would join the following paragraph).
        const $from = editor.state.selection.$from;
        if ($from.parent.isTextblock && $from.parent.content.size === 0) return false;
        return replaceLogicalSelection(text, 'typing', range).handled;
      }
      const selection = editor.state.selection;
      if (!(selection instanceof TextSelection) || selection.empty) return false;
      if (from !== selection.from || to !== selection.to) return false;
      const verified = verifiedSourceRange(from, to);
      if (!verified || verified.startOwner === verified.endOwner) return false;
      return replaceLogicalSelection(text, 'typing', { ...verified, all: false, collapsed: false }).handled;
    },
    handleDOMEvents: {
      // Handle Markdown before ProseMirror parses a clipboard slice.
      paste(editor, event) {
        if (blockPreviewInput(event)) return true;
        if (!editor.editable || editor.composing) return false;
        if (!handlePlainPaste(editor, event)) return false;
        event.preventDefault();
        return true;
      },
      mousedown(editor, event) {
        // Every left-button gesture starts guarded: while the pointer is down
        // the native range is left alone so reading selections can cross
        // rendered projections, and the guard settles on pointer-up. A plain
        // new caret still syncs on release via the pointer-up flush below.
        if (event.button === 0) { options.checkpoint(); setSelectionGuarded(true); releaseBookmark(); tabSelection = null; }
        // A rendered block is one atom in the document, so ProseMirror's
        // triple-click default selects the whole block (alert title included,
        // or a footnote, Mermaid diagram or raw HTML island) instead of the
        // paragraph under the pointer. Select the rendered paragraph directly
        // and skip ProseMirror's handler; the guard armed above keeps the
        // range as a reading selection, exactly like a drag inside the
        // projection.
        if (event.button === 0 && !event.ctrlKey && !event.metaKey && tripleClickPress(editor, event)) {
          const paragraph = renderedParagraphAt(event.target);
          if (paragraph) {
            event.preventDefault();
            const range = document.createRange();
            range.selectNodeContents(paragraph);
            const dom = window.getSelection();
            dom.removeAllRanges();
            dom.addRange(range);
            return true;
          }
        }
        // A press inside a table hands anchoring back to the selection: the
        // click lands the caret, the selection-anchored controls appear, and
        // later pointer movement re-evaluates the hover zone from there.
        if (event.target instanceof Element && event.target.closest
            && event.target.closest('.tableWrapper') && editor.dom.contains(event.target)) {
          hoverAnchor = null;
          hoverPending = null;
        }
        return false;
      },
      keydown(editor, event) {
        if (previewTarget(event)) {
          const key = event.key.toLowerCase();
          const modified = event.ctrlKey || event.metaKey;
          // Keep Tab as native focus navigation. Let disclosure controls
          // handle activation and leave copy and document shortcuts intact.
          if (key === 'tab') return true;
          if (key === 'f2') {
            event.preventDefault();
            revealSourceBlock(previewTarget(event));
            return true;
          }
          if (['backspace', 'delete', 'enter'].includes(key) ||
              (key.length === 1 && (!modified || ['b', 'i', '`', 'x', 'v', 'k'].includes(key)))) {
            event.preventDefault();
            return true;
          }
        }
        if (selectionGuarded) {
          // A standing reading range must survive the chord long enough for
          // the native clipboard event to serve its rendered text. Returning
          // true skips ProseMirror's selection normalization without
          // preventDefault, so browser copy/cut still runs and our copy/cut
          // handlers can serve the rendered range. Modifier-only presses must
          // not truncate the range either.
          const key = event.key.toLowerCase();
          const clipboardShortcut = (event.ctrlKey || event.metaKey) && !event.altKey && (key === 'c' || key === 'x');
          if (MODIFIER_KEYS.has(event.key) || clipboardShortcut) return true;
        }
        // Typing or moving from a guarded reading range first adopts it into
        // editor state so the gesture lands predictably; the rewrite covers
        // the mapped block range, never hidden source.
        if (selectionGuarded) resyncGuardedSelection();
        return false;
      },
      compositionstart(editor, event) {
        if (!previewTarget(event)) return false;
        // IME updates can be non-cancelable. End the native editing session
        // before it can mutate either the preview or a neighbouring paragraph.
        window.getSelection()?.removeAllRanges();
        editor.dom.blur();
        return true;
      },
      beforeinput(editor, event) {
        if (/^(insert|delete|format)/.test(event.inputType) && blockPreviewInput(event)) return true;
        if (selectionGuarded) resyncGuardedSelection();
        const wordOrLineDelete = /^delete(?:Word|SoftLine|HardLine)/.test(event.inputType || '');
        // Word/line deletion is native (unlike plain Backspace/Delete above).
        // Commit its pre-mutation target directly: ProseMirror can otherwise
        // retry a native deletion as synthetic Backspace, after the browser
        // caret has already moved, and delete a different source character.
        if (!model.sourceEdit && !event.isComposing && wordOrLineDelete) {
          if (crossesTableCells(editor.state)) {
            event.preventDefault();
            options.message?.('Deleting across table cells is not supported. Edit within one cell.');
            return true;
          }
          const ranges = event.getTargetRanges?.();
          const range = ranges?.length === 1 ? ranges[0] : null;
          if (range && editor.dom.contains(range.startContainer) && editor.dom.contains(range.endContainer)) {
            const from = editor.posAtDOM(range.startContainer, range.startOffset, 1);
            const to = editor.posAtDOM(range.endContainer, range.endOffset, -1);
            if (from < to) {
              // Apply the browser's pre-mutation word range once. Native DOM
              // reconciliation can otherwise retry it as plain Backspace.
              event.preventDefault();
              const $from = editor.state.doc.resolve(from), $to = editor.state.doc.resolve(to);
              if (crossesTableRange($from, $to)) return true;
              if ($from.parent !== $to.parent && ($from.parent.type.spec.code || $to.parent.type.spec.code || ($to.parent.type === schema.nodes.heading && $to.parentOffset === 0))) return true;
              if (!options.isLocked()) editor.dispatch(editor.state.tr.delete(from, to).setMeta('folio-action', true).scrollIntoView());
              return true;
            }
          }
        }
        if (model.sourceEdit && !event.isComposing && event.inputType?.startsWith('delete')) {
          const ranges = event.getTargetRanges?.();
          const range = ranges?.length === 1 ? ranges[0] : null;
          const card = node => (node instanceof Element ? node : node?.parentElement)?.closest('.folio-source-edit');
          const owner = range && card(range.startContainer);
          if (owner && owner === card(range.endContainer) && editor.dom.contains(owner)) {
            const from = richToSource(model, editor.posAtDOM(range.startContainer, range.startOffset, 1));
            const to = richToSource(model, editor.posAtDOM(range.endContainer, range.endOffset, -1));
            if (from < to && from >= model.sourceEdit.from && to <= model.sourceEdit.to) {
              event.preventDefault();
              if (!options.isLocked()) replaceLogicalSelection('', wordOrLineDelete ? 'delete' : 'typing', { from, to, all: false });
              return true;
            }
          }
        }
        return false;
      },
      copy(editor, event) {
        // Clipboard text is the exact canonical Markdown, including rendered
        // objects between the native range endpoints.
        return copyMarkdownSelection(event);
      },
      cut(editor, event) {
        if (blockPreviewInput(event)) return true;
        if (!event.clipboardData) return false;
        const crossed = crossesTableCells(editor.state);
        const range = logicalRange(editor.state) || markdownClipboardRange();
        // A reading/locked range is copy-only. This is no longer used as a
        // blanket escape hatch in Edit mode: crossing a rendered atom used to
        // make Ctrl+X a silent no-op there.
        if (options.isLocked()) {
          if (renderedRangeActive()) return copyMarkdownSelection(event);
          if (!range || range.collapsed) return false;
          try { event.clipboardData.setData('text/plain', model.source.slice(range.from, range.to)); }
          catch {}
          event.preventDefault();
          return true;
        }
        if (crossed) {
          if (range && !range.collapsed) {
            try { event.clipboardData.setData('text/plain', model.source.slice(range.from, range.to)); } catch {}
          }
          event.preventDefault();
          options.message?.('Cutting across table cells is not supported. Copy, then clear the cells individually.');
          return true;
        }
        if (!range || range.collapsed) return false;
        const text = model.source.slice(range.from, range.to);
        try { event.clipboardData.setData('text/plain', text); }
        catch {
          event.preventDefault();
          options.message('The clipboard could not be written. Your document is preserved.');
          return true;
        }
        const outcome = replaceLogicalSelection('', 'cut', cutExpandedRange(range));
        if (!outcome.committed) {
          // Rejection is a handled path: stop the browser's default cut so it
          // cannot mutate the DOM after the source splice was refused.
          event.preventDefault();
          return true;
        }
        event.preventDefault();
        return true;
      },
      click(editor, event) {
      const anchor = event.target.closest('a'); if (!anchor || !anchor.hasAttribute('href')) return false;
      event.preventDefault(); const href = anchor.getAttribute('href') || '';
      if (event.ctrlKey || event.metaKey || options.isLocked()) { closePopup(); options.openLink(href); }
      else {
        let edit = null;
        if (!anchor.closest('.extension-preview,.html-inline')) {
          const destination = linkDestinationAt(editor.posAtDOM(anchor, 0), href);
          if (destination) edit = () => editDestination({ title: 'Edit link destination', ...destination, fallbackFrom: destination.from, fallbackTo: destination.to });
        }
        scheduleLinkPopover(anchor, edit, event);
      }
      return true;
    }, auxclick(editor, event) { const anchor = event.target.closest('a'); if (!anchor || event.button !== 1) return false; event.preventDefault(); options.openLink(anchor.getAttribute('href') || ''); return true; } }
  });
  // Folio-original contextual table system (Obsidian-style, Folio-built): an
  // unobtrusive + control below/right appends a row/column, hover-revealed
  // grips on the top/left arrange rows/columns by dragging, and a cell context
  // menu carries Row/Column insert/move/duplicate/delete, sorting and
  // alignment. All chrome lives in document.body overlays — never inside the
  // ProseMirror document — so hovering, focusing, dragging or copying never
  // adds control text to the clipboard and never dispatches a transaction.
  // Structural edits reuse the stock TableView/PM table commands plus the
  // shared table-operations module, so cell editing, native selection, lock,
  // undo and Markdown integrity stay authoritative. No tableEditing plugin is
  // added; visibility is selection-driven and hover only fades chrome in.
  const TABLE_OP_NAMES = ['move-row-up', 'move-row-down', 'move-column-left', 'move-column-right',
    'duplicate-row', 'duplicate-column', 'sort-ascending', 'sort-descending',
    'align-left', 'align-center', 'align-right'];
  // The shared table-operations module is the only authority for structural
  // rewrites (move/duplicate/sort/align). It refuses merged cells and keeps
  // valid header cell roles when rows cross the first position. There is deliberately no local fallback: running a
  // weaker local rewrite after it returns false (or throws) would bypass the
  // header and unsafe-table safeguards. Unknown names fail closed.
  function resolveTableOp(name) {
    let command = null;
    try { command = tableOperation(name); } catch { command = null; }
    if (typeof command !== 'function') return () => false;
    return (state, dispatch, v) => {
      if (options.isLocked()) return false;
      try {
        return command(state, dispatch, v);
      } catch { return false; }
    };
  }
  // Pointer drags share the structural commands' rectangular-table safeguards.
  function rectangularTableGuard(info) {
    try {
      const { table, map } = info;
      if (!table || table.type.spec.tableRole !== 'table') return null;
      if (!map || map.width < 1 || map.height < 1) return null;
      if (map.height !== table.childCount) return null;
      for (let r = 0; r < table.childCount; r++) {
        const row = table.child(r);
        if (row.type.spec.tableRole !== 'row' || row.childCount !== map.width) return null;
        for (let c = 0; c < row.childCount; c++) {
          const cell = row.child(c);
          const role = cell.type.spec.tableRole;
          if (role !== 'cell' && role !== 'header_cell') return null;
          if ((cell.attrs.colspan ?? 1) !== 1 || (cell.attrs.rowspan ?? 1) !== 1) return null;
        }
      }
      return true;
    } catch { return null; }
  }
  function runTableCommand(command) {
    if (options.isLocked() || !view) return false;
    let ok = false;
    try { ok = command(view.state, view.dispatch, view); } catch { ok = false; }
    try { syncTableChrome(); } catch {}
    return ok;
  }
  function chromeAppendButton(action, label) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `folio-table-add folio-table-add-${action}`;
    btn.dataset.tableAppend = action;
    btn.textContent = '+';
    btn.setAttribute('aria-label', label);
    btn.title = label;
    btn.addEventListener('mousedown', event => event.preventDefault());
    btn.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      if (action === 'row') appendTableRow();
      else appendTableColumn();
    });
    btn.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); try { view?.focus(); } catch {} }
    });
    return btn;
  }
  const addRowBtn = chromeAppendButton('row', 'Add row');
  const addColBtn = chromeAppendButton('column', 'Add column');
  document.body.append(addRowBtn, addColBtn);
  pinChromeOnHover(addRowBtn);
  pinChromeOnHover(addColBtn);
  const handlesLayer = document.createElement('div');
  handlesLayer.className = 'folio-table-handles';
  handlesLayer.hidden = true;
  document.body.append(handlesLayer);
  const dropLine = document.createElement('div');
  dropLine.className = 'folio-table-drop-line';
  dropLine.hidden = true;
  dropLine.setAttribute('aria-hidden', 'true');
  document.body.append(dropLine);
  // Chrome lives in a fixed viewport layer outside the reader's scroll DOM.
  // A wheel gesture over a handle therefore has no scroll chain to the reader
  // (and can never reach a horizontally scrolled table wrapper): the moment a
  // handle lands under a stationary cursor, scrolling appears to stop. Forward
  // the gesture explicitly: vertical motion scrolls the reading pane, while
  // horizontal motion pans the hovered table. Menus keep their own scrolling.
  let handleDrag = null;
  function wheelScrollPixels(event, vertical, scroller) {
    const raw = vertical ? event.deltaY : event.deltaX;
    if (event.deltaMode === 1) return raw * 16;
    if (event.deltaMode === 2) return raw * (vertical ? scroller.clientHeight : scroller.clientWidth);
    return raw;
  }
  function forwardTableChromeWheel(event) {
    if (handleDrag || event.ctrlKey || event.metaKey) return;
    const reader = view?.dom.closest('.reader-scroll');
    if (!reader) return;
    const vertical = wheelScrollPixels(event, true, reader);
    const horizontal = wheelScrollPixels(event, false, reader);
    if (!vertical && !horizontal) return;
    const wrapper = actionInfo()?.wrapper;
    let handled = false;
    if (horizontal && wrapper?.isConnected && wrapper.scrollWidth > wrapper.clientWidth) {
      const before = wrapper.scrollLeft;
      wrapper.scrollLeft = before + horizontal;
      handled = wrapper.scrollLeft !== before;
    }
    if (vertical) {
      const before = reader.scrollTop;
      reader.scrollTop = before + vertical;
      handled = handled || reader.scrollTop !== before;
    } else if (horizontal && !handled && reader.scrollWidth > reader.clientWidth) {
      reader.scrollLeft += horizontal;
      handled = true;
    }
    if (handled) event.preventDefault();
  }
  for (const control of [handlesLayer, addRowBtn, addColBtn]) {
    control.addEventListener('wheel', forwardTableChromeWheel, { passive: false });
  }
  // Hover anchor: the table (and row/column/edge zone) under the pointer.
  // Hovering positions chrome but never dispatches — no selection change, no
  // source mutation — so merely pointing at a table is always free. Actions
  // move the caret into the hovered cell first (a pure navigation step).
  let hoverAnchor = null;
  let hoverClearTimer = 0;
  function cancelHoverClear() {
    try { clearTimeout(hoverClearTimer); } catch {}
    hoverClearTimer = 0;
  }
  function scheduleHoverClear() {
    cancelHoverClear();
    hoverClearTimer = setTimeout(() => {
      hoverClearTimer = 0;
      // A focused control pins its chrome: hiding under keyboard focus would
      // drop focus to the body mid-operation.
      if (handlesLayer.contains(document.activeElement)
          || document.activeElement === addRowBtn || document.activeElement === addColBtn) return;
      hoverAnchor = null;
      try { syncTableChrome(); } catch {}
    }, 120);
  }
  // Geometry for the table under a pointer position, resolved without
  // touching the selection. Row/column come from the table map so merged
  // cells still anchor to their covering row/column. Coordinates (not
  // element mapping) are used because custom table DOM does not always
  // resolve through posAtDOM.
  function infoFromPoint(clientX, clientY, wrapper) {
    try {
      if (!wrapper || !wrapper.isConnected) return null;
      const hit = view.posAtCoords({ left: clientX, top: clientY });
      if (!hit) return null;
      const pos = Math.max(0, Math.min(view.state.doc.content.size, hit.pos));
      const $pos = view.state.doc.resolve(pos);
      let depth = -1;
      for (let d = $pos.depth; d > 0; d--) {
        if ($pos.node(d).type.spec.tableRole === 'table') { depth = d; break; }
      }
      if (depth < 0) return null;
      const tablePos = $pos.before(depth);
      const table = view.state.doc.nodeAt(tablePos);
      if (!table) return null;
      let dom = null;
      try { dom = view.nodeDOM(tablePos); } catch {}
      const own = dom instanceof HTMLElement ? (dom.closest?.('.tableWrapper') || dom) : null;
      if (own !== wrapper) return null;
      const map = TableMap.get(table);
      const tableStart = $pos.start(depth);
      // findCell needs an exact cell start; coords can land anywhere inside
      // a cell (or its gap), so settle onto the covering cell first.
      let found = null;
      try { found = findCell($pos); }
      catch {
        try { found = findCell(cellAround($pos)); }
        catch { return null; }
      }
      return {
        table, map, tableStart,
        row: Math.max(0, Math.min(map.height - 1, found.top)),
        col: Math.max(0, Math.min(map.width - 1, found.left)),
        height: map.height, width: map.width, wrapper, zone: 'cell'
      };
    } catch { return null; }
  }
  function sameHover(a, b) {
    if (!a || !b) return false;
    return a.table === b.table && a.wrapper === b.wrapper && a.row === b.row && a.col === b.col && a.zone === b.zone;
  }
  // Edge zones are 30px strips; controls sit flush on the table edge so the
  // pointer crosses straight from the table onto the control with no gap.
  // Zones are re-evaluated on every pointermove (rAF-throttled): resting the
  // pointer inside one cell must still notice the edge strip, which
  // enter-only tracking would miss.
  const HOVER_EDGE = 30;
  let hoverRaf = 0, hoverPending = null;
  function queueHover(clientX, clientY, target) {
    hoverPending = { clientX, clientY, target };
    if (hoverRaf) return;
    hoverRaf = requestAnimationFrame(() => {
      hoverRaf = 0;
      const pending = hoverPending;
      hoverPending = null;
      if (pending) updateHoverAnchor(pending.clientX, pending.clientY, pending.target);
    });
  }
  function onTablePointerOver(event) {
    if (!mountedTables || handleDrag) return;
    queueHover(event.clientX, event.clientY, event.target instanceof Element ? event.target : null);
  }
  function tableControlBounds(wrapper) {
    const viewport = wrapper.getBoundingClientRect();
    const table = wrapper.querySelector('table')?.getBoundingClientRect();
    // The expand button reserves space above the grid inside the wrapper.
    // Keep horizontal handles within its scroll viewport and vertical handles on the grid.
    return table ? { left: viewport.left, right: viewport.right, width: viewport.width,
      top: table.top, bottom: table.bottom, height: table.height } : viewport;
  }
  function updateHoverAnchor(clientX, clientY, rawTarget) {
    if (handleDrag) return;
    const target = rawTarget instanceof Element ? rawTarget : null;
    if (target && (handlesLayer.contains(target) || target === addRowBtn || target === addColBtn)) { cancelHoverClear(); return; }
    const reader = view.dom.closest('.reader-scroll');
    if (!target || !reader?.contains(target)) { scheduleHoverClear(); return; }
    let wrapper = target.closest('.tableWrapper');
    const rectangles = new Map();
    const boundsFor = candidate => {
      if (!rectangles.has(candidate)) rectangles.set(candidate, tableControlBounds(candidate));
      return rectangles.get(candidate);
    };
    if (!wrapper || !view.dom.contains(wrapper)) {
      // A narrow, non-intercepting gutter makes controls discoverable even
      // when the pointer approaches from outside the table.
      wrapper = null;
      const candidates = new Set(nearbyTables);
      // Hit testing finds the table just beyond a gutter without requiring a
      // document-wide scan, including before the observer's first callback.
      if (!tableObserver || awaitingTableObservation.size || performance.now() < tableGeometryUntil) {
        for (const [dx, dy] of [[0, 0], [-HOVER_EDGE, 0], [HOVER_EDGE, 0], [0, -HOVER_EDGE], [0, HOVER_EDGE]]) {
          for (const hit of document.elementsFromPoint(clientX + dx, clientY + dy)) {
            const table = hit.closest('.tableWrapper');
            if (table && view.dom.contains(table)) candidates.add(table);
          }
        }
      }
      for (const candidate of candidates) {
        if (!candidate.isConnected) { nearbyTables.delete(candidate); continue; }
        const bounds = boundsFor(candidate);
        const insideX = clientX >= bounds.left && clientX <= bounds.right;
        const insideY = clientY >= bounds.top && clientY <= bounds.bottom;
        if ((insideY && clientX >= bounds.left - HOVER_EDGE && clientX <= bounds.right + HOVER_EDGE) ||
            (insideX && clientY >= bounds.top - HOVER_EDGE && clientY <= bounds.bottom + HOVER_EDGE)) {
          wrapper = candidate; break;
        }
      }
    }
    if (!wrapper) { scheduleHoverClear(); return; }
    cancelHoverClear();
    const rect = boundsFor(wrapper);
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = clientX, y = clientY;
    let zone = 'cell';
    if (x < rect.left) zone = 'left';
    else if (x > rect.right) zone = 'right';
    else if (y <= rect.top + HOVER_EDGE) zone = 'top';
    else if (y >= rect.bottom - HOVER_EDGE) zone = 'bottom';
    else if (x <= rect.left + HOVER_EDGE) zone = 'left';
    else if (x >= rect.right - HOVER_EDGE) zone = 'right';
    const cell = target.closest('th,td');
    let anchor = cell && hoverAnchor?.cell === cell && hoverAnchor.doc === view.state.doc && hoverAnchor.wrapper === wrapper
      ? { ...hoverAnchor }
      : infoFromPoint(x, y, wrapper);
    if (anchor && cell) { anchor.cell = cell; anchor.doc = view.state.doc; }
    if (anchor) anchor.zone = zone;
    if (!anchor) {
      // Coordinates missed the table (wrapper padding, scrollbar, or a snap
      // outside it): reuse the table under the pointer when provable, else
      // keep the previous state instead of flickering.
      const probe = infoFromPoint(
        Math.max(rect.left + 1, Math.min(rect.right - 1, x)),
        Math.max(rect.top + 1, Math.min(rect.bottom - 1, y)),
        wrapper
      );
      if (probe) anchor = { ...probe, zone };
      else if (hoverAnchor && hoverAnchor.wrapper === wrapper) anchor = { ...hoverAnchor, zone };
      else return;
    }
    if (!anchor || (hoverAnchor?.doc === view.state.doc && sameHover(hoverAnchor, anchor))) return;
    anchor.doc = view.state.doc;
    hoverAnchor = anchor;
    try { syncTableChrome(rectangles); } catch {}
  }
  function pinChromeOnHover(element) {
    element.addEventListener('pointerenter', cancelHoverClear);
    element.addEventListener('pointerleave', scheduleHoverClear);
    element.addEventListener('focusin', cancelHoverClear);
  }
  // Anchor info for the table holding the selection: node/map geometry for
  // commands plus the rendered wrapper for overlay positioning.
  function tableInfo() {
    try {
      if (!isInTable(view.state)) return null;
      const rect = selectedRect(view.state);
      const $from = view.state.selection.$from;
      let depth = -1;
      for (let d = $from.depth; d > 0; d--) {
        if ($from.node(d).type.spec.tableRole === 'table') { depth = d; break; }
      }
      if (depth < 0) return null;
      let wrapper = null;
      try {
        const dom = view.nodeDOM($from.before(depth));
        if (dom instanceof HTMLElement) wrapper = dom.closest?.('.tableWrapper') || dom;
      } catch {}
      return {
        table: rect.table, map: rect.map, tableStart: rect.tableStart,
        row: rect.top, col: rect.left, height: rect.map.height, width: rect.map.width,
        wrapper
      };
    } catch { return null; }
  }
  // Move the caret into one cell without touching content. Selection-only
  // transactions pass the lock filter and create no history entry, so this
  // stays a pure navigation step even under Lock.
  function selectTableCell(row, col, base) {
    const info = base || tableInfo();
    if (!info || !view || view.state.doc.nodeAt(info.tableStart - 1) !== info.table) return false;
    try {
      const r = Math.max(0, Math.min(info.height - 1, row));
      const c = Math.max(0, Math.min(info.width - 1, col));
      const pos = info.tableStart + info.map.map[r * info.width + c];
      const selection = Selection.near(view.state.doc.resolve(Math.max(0, pos + 1)));
      if (!view.state.selection.eq(selection)) view.dispatch(view.state.tr.setSelection(selection));
      return true;
    } catch { return false; }
  }
  // The table actions act on: the hovered table when the pointer is over
  // one (no prior cell click needed), otherwise the selected table. Hover
  // never dispatches by itself; the selection move happens only when an
  // action runs, exactly like focusing a cell first.
  function actionInfo() {
    if (hoverAnchor?.doc === view.state.doc && hoverAnchor.wrapper?.isConnected && hoverAnchor.table) return hoverAnchor;
    return tableInfo();
  }
  function appendTableRow() {
    const info = actionInfo();
    if (!info || !selectTableCell(info.height - 1, info.col, info)) return false;
    return runTableCommand(addRowAfter);
  }
  function appendTableColumn() {
    const info = actionInfo();
    if (!info || !selectTableCell(info.row, info.width - 1, info)) return false;
    return runTableCommand(addColumnAfter);
  }
  function cellDomAt(info, row, col) {
    try {
      const dom = view.nodeDOM(info.tableStart + info.map.map[row * info.width + col]);
      return dom instanceof HTMLElement ? dom : null;
    } catch { return null; }
  }
  function refocusHandle(kind, index) {
    try {
      const next = handlesLayer.querySelector(kind === 'row'
        ? `[data-handle-row="${index}"]`
        : `[data-handle-col="${index}"]`);
      if (next) next.focus();
    } catch {}
  }
  // Suppress only the click the browser synthesizes on the dragged handle
  // itself after a drag (identified by element + recency, so a later click
  // on any handle — including the same one — still opens its menu).
  let suppressHandleClick = null;
  function consumeDragClick(btn) {
    if (suppressHandleClick && suppressHandleClick.el === btn &&
        performance.now() - suppressHandleClick.t < 750) {
      suppressHandleClick = null;
      return true;
    }
    if (suppressHandleClick && suppressHandleClick.el === btn) suppressHandleClick = null;
    return false;
  }
  function makeHandle(kind, index) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `folio-table-handle folio-table-handle-${kind}`;
    if (kind === 'row') btn.dataset.handleRow = String(index);
    else btn.dataset.handleCol = String(index);
    const label = kind === 'row' ? `Row ${index + 1} handle` : `Column ${index + 1} handle`;
    btn.setAttribute('aria-label', label);
    btn.title = kind === 'row'
      ? `Row ${index + 1}: drag to move, arrow keys move, Enter for menu`
      : `Column ${index + 1}: drag to move, arrow keys move, Enter for menu`;
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'false');
    const grip = document.createElement('span');
    grip.className = 'folio-table-grip';
    grip.setAttribute('aria-hidden', 'true');
    btn.append(grip);
    btn.addEventListener('mousedown', event => event.preventDefault());
    btn.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      if (consumeDragClick(event.currentTarget)) return;
      if (options.isLocked()) return;
      openTableMenuFor(kind, index, btn);
    });
    btn.addEventListener('keydown', event => handleKeyFor(kind, index, event));
    btn.addEventListener('pointerdown', event => startHandleDrag(kind, index, event));
    pinChromeOnHover(btn);
    btn.addEventListener('contextmenu', event => {
      event.preventDefault();
      event.stopPropagation();
      openTableMenuFor(kind, index, btn, { left: event.clientX, bottom: event.clientY });
    });
    return btn;
  }
  // Keyboard equivalents for every drag: arrows move the row/column by one
  // through the same table operations, Enter opens the menu, Escape refocuses.
  function handleKeyFor(kind, index, event) {
    const key = event.key;
    if (key === 'Escape') { event.preventDefault(); try { view?.focus(); } catch {} return; }
    if (key === 'Enter' || key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      if (!options.isLocked()) openTableMenuFor(kind, index, event.target.closest?.('button'));
      return;
    }
    if (options.isLocked()) return;
    const step = key === 'ArrowUp' || key === 'ArrowLeft' ? -1 : key === 'ArrowDown' || key === 'ArrowRight' ? 1 : 0;
    if (!step) return;
    if (kind === 'row' && (key === 'ArrowLeft' || key === 'ArrowRight')) return;
    if (kind === 'col' && (key === 'ArrowUp' || key === 'ArrowDown')) return;
    event.preventDefault();
    event.stopPropagation();
    const info = actionInfo();
    if (!info) return;
    if (kind === 'row') {
      if (!selectTableCell(index, info.col, info)) return;
      if (!runTableCommand(resolveTableOp(step < 0 ? 'move-row-up' : 'move-row-down'))) return;
      refocusHandle(kind, Math.max(0, Math.min(info.height - 1, index + step)));
    } else {
      if (!selectTableCell(info.row, index, info)) return;
      if (!runTableCommand(resolveTableOp(step < 0 ? 'move-column-left' : 'move-column-right'))) return;
      refocusHandle(kind, Math.max(0, Math.min(info.width - 1, index + step)));
    }
  }
  function attachExpandedTable(wrapper, getPos, viewer) {
    function info() {
      if (suspended || options.isLocked() || !wrapper.isConnected || !view.dom.contains(wrapper)) return null;
      const pos = getPos();
      if (pos == null || view.nodeDOM(pos) !== wrapper) return null;
      const table = view.state.doc.nodeAt(pos);
      const map = TableMap.get(table);
      return { table, map, wrapper, tableStart: pos + 1, height: map.height, width: map.width, row: 0, col: 0 };
    }
    const source = info();
    if (!source || !rectangularTableGuard(source)) return;
    hoverAnchor = null;
    handlesLayer.hidden = addRowBtn.hidden = addColBtn.hidden = true;
    attachTableGrips(viewer, {
      info, start: startHandleDrag, move: moveTableItem, undo: options.undo,
      dragging: () => Boolean(handleDrag), cancel: () => endHandleDrag(false)
    });
  }
  // Snapshot only the moving axis. The grid stays still until drop, so each
  // pointer frame needs just a transform and a binary search of cell centers.
  function startHandleDrag(kind, index, event, expanded = null) {
    if (handleDrag || options.isLocked() || !view || event.button !== 0) return;
    const info = expanded ? expanded.info() : actionInfo();
    if (!info || !rectangularTableGuard(info)) return;
    const grid = expanded ? expanded.table() : info.wrapper.querySelector('table');
    const row = kind === 'row';
    const items = row ? grid.rows : grid.rows[0].cells;
    if (items.length < 2 || items.length !== (row ? info.height : info.width)) return;
    const bounds = grid.getBoundingClientRect();
    const reader = expanded?.viewport || view.dom.closest('.reader-scroll');
    const pane = reader.getBoundingClientRect();
    const scroller = row ? reader : expanded?.viewport || info.wrapper;
    const scrollAxis = row ? 'scrollTop' : 'scrollLeft';
    const clip = expanded ? pane : info.wrapper.getBoundingClientRect();
    const begin = row ? Math.max(bounds.left, clip.left) : Math.max(bounds.top, pane.top);
    const end = row ? Math.min(bounds.right, clip.right) : Math.min(bounds.bottom, pane.bottom);
    const stops = [row ? bounds.top : bounds.left];
    for (const item of items) {
      const box = item.getBoundingClientRect();
      stops.push(row ? box.bottom : box.right);
    }
    event.preventDefault();
    const button = event.currentTarget;
    try { button.setPointerCapture(event.pointerId); } catch {}
    handleDrag = { kind, from: index, live: false, info, grid, stops, begin, end, button, expanded,
      scroller, scrollAxis, initialScroll: scroller[scrollAxis], pointerId: event.pointerId, startX: event.clientX, startY: event.clientY };
  }
  function createDragPreview(drag) {
    const { begin, end, stops, from, kind } = drag;
    const row = kind === 'row';
    const length = stops[from + 1] - stops[from];
    const layer = drag.expanded?.dialog || document.body;
    function outline(className) {
      const el = document.createElement('div');
      el.className = className;
      el.setAttribute('aria-hidden', 'true');
      Object.assign(el.style, {
        left: (row ? begin : stops[from]) + 'px', top: (row ? stops[from] : begin) + 'px',
        width: (row ? end - begin : length) + 'px', height: (row ? length : end - begin) + 'px'
      });
      layer.append(el);
      return el;
    }
    drag.outline = outline('folio-table-drag-source');
    drag.preview = outline('folio-table-drag-preview');
    if (drag.expanded) layer.append(dropLine);
  }
  function moveTableItem(info, kind, from, target) {
    if (!info || !view || options.isLocked() || !info.wrapper.isConnected ||
        view.state.doc.nodeAt(info.tableStart - 1) !== info.table || !rectangularTableGuard(info)) return false;
    const row = kind === 'row';
    if (target < 0 || target >= (row ? info.height : info.width) || target === from) return false;
    hoverAnchor = null;
    if (!selectTableCell(row ? from : info.row, row ? info.col : from, info)) return false;
    const before = model.source;
    const moved = runTableCommand(row ? moveTableRowTo(from, target) : moveTableColumn({ from, to: target }));
    if (!moved || model.source === before) return false;
    const next = tableInfo();
    if (next) selectTableCell(row ? target : next.row, row ? next.col : target, next);
    releaseBookmark(); tabSelection = null;
    window.getSelection()?.removeAllRanges();
    syncFolioHighlight();
    return true;
  }
  function onHandlePointerMove(event) {
    if (!handleDrag || event.pointerId !== handleDrag.pointerId) return;
    handleDrag.pending = handleDrag.point = { clientX: event.clientX, clientY: event.clientY, pointerId: event.pointerId };
    if (handleDrag.frame) return;
    const drag = handleDrag;
    drag.frame = requestAnimationFrame(() => {
      drag.frame = 0;
      if (handleDrag === drag && drag.pending) {
        const point = drag.pending; drag.pending = null;
        paintHandleDrag(point);
      }
    });
  }
  function paintHandleDrag(event) {
    const drag = handleDrag;
    const { kind, stops, begin, end, from } = drag;
    const row = kind === 'row';
    const point = row ? event.clientY : event.clientX;
    const delta = point - (row ? drag.startY : drag.startX);
    const scroll = drag.scroller[drag.scrollAxis] - drag.initialScroll;
    if (!drag.live && Math.abs(delta) < 4) return;
    if (!drag.live) createDragPreview(drag);
    drag.live = true;
    drag.preview.style.transform = row ? `translateY(${delta}px)` : `translateX(${delta}px)`;
    if (drag.scroll !== scroll) {
      drag.outline.style.transform = row ? `translateY(${-scroll}px)` : `translateX(${-scroll}px)`;
    }
    let low = 0, high = stops.length - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (point + scroll < (stops[mid] + stops[mid + 1]) / 2) high = mid;
      else low = mid + 1;
    }
    if (drag.slot === low && drag.scroll === scroll) return;
    drag.scroll = scroll;
    drag.slot = low;
    drag.target = low > from ? low - 1 : low;
    dropLine.hidden = drag.target === from;
    const edge = stops[low] - scroll - 1;
    Object.assign(dropLine.style, {
      left: (row ? begin : edge) + 'px', top: (row ? edge : begin) + 'px',
      width: (row ? end - begin : 2) + 'px', height: (row ? 2 : end - begin) + 'px'
    });
  }
  function endHandleDrag(commit) {
    const drag = handleDrag;
    if (!drag) return;
    if (drag.frame) cancelAnimationFrame(drag.frame);
    if (commit && drag.pending) paintHandleDrag(drag.pending);
    handleDrag = null;
    dropLine.hidden = true;
    if (drag.expanded) document.body.append(dropLine);
    drag.preview?.remove();
    drag.outline?.remove();
    if (!drag.live) return;
    suppressHandleClick = { el: drag.button, t: performance.now() };
    if (!commit || !drag.grid.isConnected) return;
    if (moveTableItem(drag.info, drag.kind, drag.from, drag.target)) {
      if (drag.expanded) drag.expanded.refresh(drag.kind, drag.target);
      else refocusHandle(drag.kind, drag.target);
    }
  }
  function onHandlePointerUp(event) {
    if (!handleDrag || event.pointerId !== handleDrag.pointerId) return;
    event.preventDefault();
    handleDrag.pending = event;
    endHandleDrag(true);
  }
  function onHandlePointerCancel() {
    endHandleDrag(false);
  }
  function onHandleDragKey(event) {
    if (handleDrag && event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation(); endHandleDrag(false);
    }
  }
  // Compact contextual menu: Row and Column fly out as submenus (insertion,
  // move, duplicate, deletion, plus alignment for columns); sort and table
  // deletion stay top-level. Leaf items keep the same
  // `data-table-menu-action` hooks. Full keyboard model: arrows move within
  // the open level, Right/Enter opens a submenu, Left/Escape steps back out,
  // Home/End jump, focus auto-expands submenus, and focus leaving the menu
  // dismisses it. Submenus flip to the left and clamp vertically so they
  // never leave the viewport.
  const TABLE_MENU_TREE = [
    { label: 'Row', submenu: 'row', items: [
      ['insert-row-above', 'Insert row above'], ['insert-row-below', 'Insert row below'],
      ['move-row-up', 'Move row up'], ['move-row-down', 'Move row down'],
      ['duplicate-row', 'Duplicate row'], ['delete-row', 'Delete row']
    ] },
    { label: 'Column', submenu: 'column', items: [
      ['insert-column-left', 'Insert column left'], ['insert-column-right', 'Insert column right'],
      ['move-column-left', 'Move column left'], ['move-column-right', 'Move column right'],
      ['duplicate-column', 'Duplicate column'],
      ['align-left', 'Align left'], ['align-center', 'Align center'], ['align-right', 'Align right'],
      ['delete-column', 'Delete column']
    ] },
    { action: 'sort-ascending', label: 'Sort ascending' },
    { action: 'sort-descending', label: 'Sort descending' },
    { action: 'delete-table', label: 'Delete table', danger: true }
  ];
  function tableMenuCommand(action) {
    switch (action) {
      case 'insert-row-above': return addRowBefore;
      case 'insert-row-below': return addRowAfter;
      case 'insert-column-left': return addColumnBefore;
      case 'insert-column-right': return addColumnAfter;
      case 'delete-row': return deleteRow;
      case 'delete-column': return deleteColumn;
      case 'delete-table': return deleteTable;
      default: return TABLE_OP_NAMES.includes(action) ? resolveTableOp(action) : null;
    }
  }
  function closeTableMenu() {
    if (activePopup && activePopup.menu.classList.contains('folio-table-menu') && !activePopup.menu.classList.contains('folio-document-menu')) closePopup();
  }
  function markdownMenuItem(target) {
    // Rendered projection descendants can be replaced while the menu is
    // open. Keep the owning editor node as the stable source target.
    const match = topLevelSegmentForTarget(target);
    if (match) target = match.dom;
    const item = document.createElement('button');
    item.type = 'button'; item.textContent = 'Edit Markdown';
    item.setAttribute('role', 'menuitem');
    item.disabled = options.isLocked() || !target || !!target.closest('.folio-source-edit');
    item.addEventListener('click', () => {
      closePopup();
      if (target?.isConnected) revealSourceBlock(target);
    });
    return item;
  }
  function exactSourceForTarget(target) {
    // Top-level node DOM back to the exact Markdown bytes that produced it.
    const match = topLevelSegmentForTarget(target);
    if (!match) return null;
    const text = model.source.slice(match.segment.from, match.segment.to);
    return text.trim() ? text : null;
  }
  function blockCopyItem(target) {
    // One menu entry copies the right-clicked block in the form that pastes
    // back cleanly: inner code for fences, TeX for formulas, exact Markdown
    // source for every other block kind.
    const resolve = () => {
      const math = target.closest?.('.math-block,.math-inline');
      if (math && !math.closest('.code-container')) {
        const tex = math.dataset?.tex;
        return tex ? { label: 'Copy formula', text: tex } : null;
      }
      const fence = target.closest?.('.code-container,pre');
      if (fence && !fence.closest('.folio-source-edit')) {
        const code = fence.querySelector('.code-surface code,pre code,code')?.textContent;
        if (code) {
          const language = (fence.dataset?.language || '').toLowerCase();
          const kind = language === 'math' ? 'formula' : language === 'mermaid' ? 'mermaid code' : 'code';
          return { label: `Copy ${kind}`, text: code };
        }
      }
      const text = exactSourceForTarget(target);
      return text ? { label: 'Copy block', text } : null;
    };
    const copy = resolve();
    if (!copy) return null;
    const item = document.createElement('button');
    item.type = 'button'; item.textContent = copy.label;
    item.setAttribute('role', 'menuitem');
    item.setAttribute('aria-label', copy.label);
    item.addEventListener('click', async () => {
      closePopup();
      try { await navigator.clipboard.writeText(copy.text); options.message?.('Copied'); }
      catch (error) { options.message?.(String(error?.message || error)); }
      try { view.focus({ preventScroll: true }); } catch {}
    });
    return item;
  }
  function codeWrapMenuItem(target) {
    // Wrapping is visual only and global; the entry stays enabled while
    // locked (reading) because it changes presentation, not content. Only
    // regular fences offer it — math/mermaid render a drawing, not a surface.
    const container = target.closest?.('.code-container');
    if (!container || target.closest?.('.folio-source-edit')) return null;
    const surface = container.querySelector?.('.code-surface');
    if (!surface || surface.hidden) return null;
    const item = document.createElement('button');
    item.type = 'button'; item.textContent = 'Wrap lines by default';
    item.setAttribute('role', 'menuitemcheckbox');
    item.setAttribute('aria-checked', String(isCodeWrapOn()));
    item.title = 'Set wrapping for all blocks and the source editor';
    item.disabled = false;
    item.addEventListener('click', () => {
      closePopup();
      const next = document.documentElement.hasAttribute('data-code-nowrap');
      setCodeWrapEnabledGlobal(next);
      try { view.focus({ preventScroll: true }); } catch {}
    });
    return item;
  }
  function openDocumentMenu(target, event) {
    finishComposition();
    closePopup();
    captureDOMSelection();
    if (target === view.dom) {
      const dom = view.domAtPos(view.state.selection.head).node;
      target = dom instanceof Element ? dom : dom.parentElement;
    }
    const menu = document.createElement('div');
    menu.className = 'folio-table-menu folio-document-menu';
    menu.setAttribute('role', 'menu'); menu.setAttribute('aria-label', 'Document menu');
    menu.tabIndex = -1;
    // Inside an in-place source editor the block is already revealed; the
    // Edit entry would be a disabled dead end, so Copy leads instead.
    if (!target.closest?.('.folio-source-edit')) menu.append(markdownMenuItem(target));
    const copyItem = blockCopyItem(target);
    if (copyItem) menu.append(copyItem);
    const wrapItem = codeWrapMenuItem(target);
    if (wrapItem) menu.append(wrapItem);
    const separator = document.createElement('hr'); separator.setAttribute('role', 'separator');
    menu.append(separator);
    for (const [label, action] of [['Undo', 'undo'], ['Redo', 'redo'], ['Cut', 'cut'], ['Copy', 'copy'], ['Paste', 'paste'], ['Select all', 'select-all']]) {
      const item = document.createElement('button'); item.type = 'button'; item.textContent = label;
      item.setAttribute('role', 'menuitem');
      const historyAction = action === 'undo' || action === 'redo';
      item.disabled = !(historyAction ? options.undo : options.editClipboard) || (options.isLocked() && ['undo', 'redo', 'cut', 'paste'].includes(action));
      item.addEventListener('click', () => {
        closePopup();
        if (historyAction) { options.undo?.(action === 'redo'); view.focus(); return; }
        Promise.resolve(options.editClipboard?.(action)).catch(error => options.message?.(String(error)));
      });
      menu.append(item);
    }
    menu.addEventListener('keydown', event => {
      const items = [...menu.querySelectorAll('button:not(:disabled)')];
      const index = items.indexOf(document.activeElement);
      if (event.key === 'Escape') { event.preventDefault(); closePopup(); view.focus(); }
      else if (event.key === 'ArrowDown') { event.preventDefault(); (items[index + 1] || items[0])?.focus(); }
      else if (event.key === 'ArrowUp') { event.preventDefault(); (items[index - 1] || items.at(-1))?.focus(); }
      else if (event.key === 'Home') { event.preventDefault(); items[0]?.focus(); }
      else if (event.key === 'End') { event.preventDefault(); items.at(-1)?.focus(); }
    });
    menu.addEventListener('focusout', event => { if (!menu.contains(event.relatedTarget)) closePopup(); });
    activePopup = { menu, trigger: null };
    const hasPoint = !!(event.clientX || event.clientY);
    const point = hasPoint ? { left: event.clientX, bottom: event.clientY } : view.coordsAtPos(view.state.selection.head);
    positionPopup(menu, point);
    if (hasPoint) menu.focus();
    else menu.querySelector('button:not(:disabled)')?.focus();
  }
  function menuLeafButton(action, label, locked, danger) {
    const { doc, selection } = view.state;
    const item = document.createElement('button');
    item.type = 'button';
    item.setAttribute('role', 'menuitem');
    item.dataset.tableMenuAction = action;
    item.textContent = label;
    item.setAttribute('aria-label', label);
    if (danger) item.dataset.tableMenuDanger = 'true';
    item.disabled = locked;
    item.addEventListener('click', () => {
      closePopup();
      if (options.isLocked() || doc !== view.state.doc || !selection.eq(view.state.selection)) return;
      const cmd = tableMenuCommand(action);
      if (cmd && runTableCommand(cmd)) { try { view.focus(); } catch {} }
    });
    return item;
  }
  function openTableMenu(trigger, anchor, focusContainer = false) {
    if (!view) return;
    closePopup();
    if (!actionInfo()) return;
    const locked = options.isLocked();
    const menu = document.createElement('div');
    menu.className = 'folio-table-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'Table menu');
    menu.tabIndex = -1;
    let openSub = null;
    const topButtons = [];
    const sourceItem = markdownMenuItem(tableInfo()?.wrapper);
    sourceItem.addEventListener('pointerenter', () => closeSubmenu(false));
    sourceItem.addEventListener('focus', () => closeSubmenu(false));
    menu.append(sourceItem);
    topButtons.push(sourceItem);
    const tableSource = exactSourceForTarget(tableInfo()?.wrapper);
    if (tableSource) {
      const copyItem = document.createElement('button');
      copyItem.type = 'button'; copyItem.textContent = 'Copy table';
      copyItem.setAttribute('role', 'menuitem');
      copyItem.setAttribute('aria-label', 'Copy table');
      copyItem.addEventListener('pointerenter', () => closeSubmenu(false));
      copyItem.addEventListener('focus', () => closeSubmenu(false));
      copyItem.addEventListener('click', async () => {
        closeTableMenu();
        try { await navigator.clipboard.writeText(tableSource); options.message?.('Copied'); }
        catch (error) { options.message?.(String(error?.message || error)); }
        try { view.focus({ preventScroll: true }); } catch {}
      });
      menu.append(copyItem);
      topButtons.push(copyItem);
    }
    function closeSubmenu(restoreFocus) {
      if (!openSub) return;
      const { wrap, btn, sub } = openSub;
      openSub = null;
      sub.hidden = true;
      try { btn.setAttribute('aria-expanded', 'false'); } catch {}
      wrap.classList.remove('sub-open');
      if (restoreFocus) { try { btn.focus(); } catch {} }
    }
    function openSubmenu(wrap, focusFirst) {
      const btn = wrap.querySelector(':scope > button');
      const sub = wrap.querySelector(':scope > .folio-table-submenu');
      if (!btn || !sub || btn.disabled) return;
      if (openSub && openSub.wrap === wrap) {
        if (focusFirst) {
          const first = sub.querySelector('button:not(:disabled)');
          if (first) first.focus();
        }
        return;
      }
      closeSubmenu(false);
      sub.hidden = false;
      // Clamp before measuring the flip: estimate below the parent, then
      // shift up if the real box would leave the viewport.
      const wrapRect = wrap.getBoundingClientRect();
      sub.classList.remove('open-left');
      sub.style.top = '';
      const estimate = Math.min(360, sub.children.length * 38 + 12);
      const top = Math.max(8, Math.min(wrapRect.top - 7, window.innerHeight - 8 - estimate));
      sub.style.top = `${Math.round(top - wrapRect.top)}px`;
      const box = sub.getBoundingClientRect();
      if (box.right > window.innerWidth - 8) sub.classList.add('open-left');
      if (box.bottom > window.innerHeight - 8) {
        const excess = box.bottom - (window.innerHeight - 8);
        sub.style.top = `${Math.round(top - wrapRect.top - excess)}px`;
      }
      openSub = { wrap, btn, sub };
      try { btn.setAttribute('aria-expanded', 'true'); } catch {}
      wrap.classList.add('sub-open');
      if (focusFirst) {
        const first = sub.querySelector('button:not(:disabled)');
        if (first) first.focus();
      }
    }
    menu.addEventListener('pointerleave', () => {
      // Letting the pointer leave the whole menu dismisses any open branch
      // (the menu itself stays until outside-dismissal).
      closeSubmenu(false);
    });
    for (const node of TABLE_MENU_TREE) {
      if (node.submenu) {
        const wrap = document.createElement('div');
        wrap.className = 'folio-table-subwrap';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.dataset.tableSubmenu = node.submenu;
        btn.setAttribute('aria-haspopup', 'true');
        btn.setAttribute('aria-expanded', 'false');
        const label = document.createElement('span');
        label.textContent = node.label;
        const arrow = document.createElement('span');
        arrow.className = 'folio-table-arrow';
        arrow.textContent = '›';
        arrow.setAttribute('aria-hidden', 'true');
        btn.append(label, arrow);
        btn.setAttribute('aria-label', `${node.label} submenu`);
        btn.title = `${node.label} submenu`;
        btn.disabled = locked;
        const sub = document.createElement('div');
        sub.className = 'folio-table-submenu';
        sub.setAttribute('role', 'menu');
        sub.setAttribute('aria-label', `${node.label} actions`);
        sub.hidden = true;
        for (const [action, labelText] of node.items) {
          sub.append(menuLeafButton(action, labelText, locked, /^delete-/.test(action)));
        }
        wrap.append(btn, sub);
        btn.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          if (btn.disabled) return;
          if (openSub && openSub.wrap === wrap) closeSubmenu(false);
          else openSubmenu(wrap, true);
        });
        btn.addEventListener('pointerenter', () => { if (!btn.disabled) openSubmenu(wrap, false); });
        wrap.addEventListener('pointerleave', () => closeSubmenu(false));
        sub.addEventListener('pointerenter', () => cancelHoverClear());
        menu.append(wrap);
        topButtons.push(btn);
      } else {
        const item = menuLeafButton(node.action, node.label, locked, node.danger);
        item.addEventListener('pointerenter', () => closeSubmenu(false));
        item.addEventListener('focus', () => closeSubmenu(false));
        menu.append(item);
        topButtons.push(item);
      }
    }
    menu.addEventListener('keydown', event => {
      const inSub = openSub && openSub.sub.contains(document.activeElement);
      const scope = inSub
        ? Array.from(openSub.sub.querySelectorAll('button:not(:disabled)'))
        : topButtons.filter(btn => !btn.disabled);
      const current = scope.indexOf(document.activeElement);
      if (event.key === 'Escape') {
        event.preventDefault();
        if (inSub) closeSubmenu(true);
        else closePopup(true);
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        (scope[current + 1] || scope[0])?.focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        (scope[current - 1] || scope[scope.length - 1])?.focus();
      } else if (event.key === 'Home') { event.preventDefault(); scope[0]?.focus(); }
      else if (event.key === 'End') { event.preventDefault(); scope[scope.length - 1]?.focus(); }
      else if (event.key === 'ArrowRight' || (event.key === 'Enter' && !inSub && document.activeElement?.hasAttribute('aria-haspopup'))) {
        const parent = document.activeElement?.closest?.('.folio-table-subwrap');
        if (parent && !inSub) { event.preventDefault(); openSubmenu(parent, true); }
      } else if (event.key === 'ArrowLeft') {
        if (inSub) { event.preventDefault(); closeSubmenu(true); }
      }
    });
    menu.addEventListener('focusout', event => {
      if (!menu.contains(event.relatedTarget)) closeTableMenu();
    });
    activePopup = { menu, trigger: trigger || null };
    try { trigger?.setAttribute?.('aria-expanded', 'true'); } catch {}
    positionPopup(menu, anchor || { left: window.innerWidth / 2, bottom: 88 });
    const first = menu.querySelector(':scope > button:not(:disabled), :scope > .folio-table-subwrap > button:not(:disabled)');
    if (focusContainer) menu.focus();
    else if (first) first.focus();
  }
  function openTableMenuFor(kind, index, trigger, coords) {
    finishComposition();
    const info = actionInfo();
    if (!info) return;
    let anchor = null;
    if (coords && Number.isFinite(coords.left) && Number.isFinite(coords.bottom)) anchor = coords;
    else if (trigger) {
      try {
        const rect = trigger.getBoundingClientRect();
        anchor = { left: rect.left, bottom: rect.bottom };
      } catch {}
    }
    // Selecting a different cell rebuilds the handle layer. Measure the
    // original button first, then use its replacement for focus restoration.
    if (!options.isLocked()) {
      if (kind === 'row') selectTableCell(index, info.col, info);
      else selectTableCell(info.row, index, info);
    }
    if (trigger && !trigger.isConnected) {
      trigger = handlesLayer.querySelector(kind === 'row' ? `[data-handle-row="${index}"]` : `[data-handle-col="${index}"]`);
    }
    openTableMenu(trigger || null, anchor);
  }
  view.dom.addEventListener('contextmenu', event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target || !view.dom.contains(target) || target.closest('input,textarea,button,select')) return;
    const cellEl = target.closest ? target.closest('td, th') : null;
    if (!cellEl || !view.dom.contains(cellEl) || cellEl.closest('.extension-preview')) {
      event.preventDefault(); event.stopPropagation();
      openDocumentMenu(target, event);
      return;
    }
    let cell = null;
    try {
      cell = cellAround(view.state.doc.resolve(view.posAtDOM(cellEl, 0)));
    } catch { cell = null; }
    if (!cell) {
      event.preventDefault(); event.stopPropagation();
      openDocumentMenu(target, event);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (!options.isLocked()) {
      try {
        const selection = Selection.near(cell);
        if (!view.state.selection.eq(selection)) view.dispatch(view.state.tr.setSelection(selection));
      } catch {}
    }
    const hasPoint = Number.isFinite(event.clientX) && Number.isFinite(event.clientY) && (event.clientX !== 0 || event.clientY !== 0);
    let anchor = null;
    if (hasPoint) anchor = { left: event.clientX, bottom: event.clientY };
    else {
      try {
        const at = view.coordsAtPos(view.state.selection.from);
        if (at) anchor = { left: at.left, bottom: at.bottom };
      } catch {}
    }
    openTableMenu(null, anchor, hasPoint);
  });
  // Visibility follows one anchor: the hovered table/zone when the pointer
  // is over a table or its chrome, otherwise the selected table (keyboard /
  // touch path). Exactly one kind of control shows at a time: the hovered
  // edge's control, or — for a caret without hover — the caret row/column
  // handles plus both append buttons. Repositioning only moves overlays;
  // hovering never dispatches, so the source is never touched by pointing.
  let handleWrapper = null;
  function stableHandle(kind, index, wrapper) {
    if (handleWrapper !== wrapper) handlesLayer.replaceChildren();
    const existing = handlesLayer.querySelector('[data-handle-' + kind + ']');
    const key = kind === 'row' ? 'handleRow' : 'handleCol';
    if (handleWrapper === wrapper && existing?.dataset[key] === String(index)) return existing;
    const button = makeHandle(kind, index);
    if (existing) existing.replaceWith(button);
    else handlesLayer.append(button);
    handleWrapper = wrapper;
    return button;
  }
  function syncTableChrome(rectangles) {
    if (!view || handleDrag) return;
    const locked = options.isLocked();
    const focusedControl = handlesLayer.contains(document.activeElement)
      || document.activeElement === addRowBtn || document.activeElement === addColBtn;
    const cellFocus = mountedTables && view.hasFocus() && isInTable(view.state);
    if (!cellFocus && !hoverAnchor && !focusedControl && !handleDrag && handlesLayer.hidden
        && addRowBtn.hidden && addColBtn.hidden) return;
    let anchor = null;
    if (hoverAnchor?.doc === view.state.doc && hoverAnchor.wrapper?.isConnected && hoverAnchor.table) {
      anchor = hoverAnchor;
    } else {
      if (hoverAnchor) hoverAnchor = null;
      const info = tableInfo();
      if (info && info.wrapper && info.wrapper.isConnected) anchor = { ...info, zone: 'selection' };
    }
    // A focused control pins its chrome open for keyboard users even when
    // the pointer is elsewhere.
    if (anchor && (handlesLayer.contains(document.activeElement)
        || document.activeElement === addRowBtn || document.activeElement === addColBtn)) {
      const info = tableInfo();
      if (info && info.wrapper && info.wrapper.isConnected) anchor = { ...info, zone: 'selection' };
    }
    addRowBtn.disabled = addColBtn.disabled = locked;
    if (locked || !anchor || !anchor.wrapper || !anchor.wrapper.isConnected) {
      addRowBtn.hidden = true;
      addColBtn.hidden = true;
      handlesLayer.hidden = true;
      dropLine.hidden = true;
      closeTableMenu();
      return;
    }

    const zone = anchor.zone || 'selection';
    const both = zone === 'cell' || (zone === 'selection' && (cellFocus || focusedControl));
    const showRowHandle = both || zone === 'left';
    const showColHandle = both || zone === 'top';
    if (!showRowHandle) handlesLayer.querySelector('[data-handle-row]')?.remove();
    if (!showColHandle) handlesLayer.querySelector('[data-handle-col]')?.remove();
    const showAddRow = zone === 'bottom' || (zone === 'selection' && document.activeElement === addRowBtn);
    const showAddCol = zone === 'right' || (zone === 'selection' && document.activeElement === addColBtn);
    if (!showRowHandle && !showColHandle && !showAddRow && !showAddCol) {
      addRowBtn.hidden = addColBtn.hidden = handlesLayer.hidden = dropLine.hidden = true;
      return;
    }
    const wrapRect = rectangles?.get(anchor.wrapper) || tableControlBounds(anchor.wrapper);
    if (wrapRect.bottom < 0 || wrapRect.top > window.innerHeight || wrapRect.width <= 0 || wrapRect.height <= 0) {
      addRowBtn.hidden = true;
      addColBtn.hidden = true;
      handlesLayer.hidden = true;
      dropLine.hidden = true;
      closeTableMenu();
      return;
    }
    const r = showRowHandle ? Math.max(0, Math.min(anchor.height - 1, anchor.row)) : null;
    const c = showColHandle ? Math.max(0, Math.min(anchor.width - 1, anchor.col)) : null;
    const rowCell = r === null ? null : cellDomAt(anchor, r, 0)?.getBoundingClientRect();
    const colCell = c === null ? null : cellDomAt(anchor, 0, c)?.getBoundingClientRect();
    const addSize = window.matchMedia('(pointer: coarse)').matches ? 44 : 28;
    addRowBtn.hidden = !showAddRow;
    addColBtn.hidden = !showAddCol;
    if (showAddRow) {
      const rowW = addSize, rowH = addSize;
      const rowLeft = Math.max(8, Math.min(window.innerWidth - rowW - 8, wrapRect.left + wrapRect.width / 2 - rowW / 2));
      let rowTop = wrapRect.bottom + 6;
      if (rowTop + rowH > window.innerHeight - 8) rowTop = Math.max(8, wrapRect.bottom - rowH - 6);
      addRowBtn.style.left = `${Math.round(rowLeft)}px`;
      addRowBtn.style.top = `${Math.round(rowTop)}px`;
    }
    if (showAddCol) {
      const colW = addSize, colH = addSize;
      let colLeft = wrapRect.right + 6;
      if (colLeft + colW > window.innerWidth - 8) colLeft = Math.max(8, wrapRect.right - colW - 6);
      const colTop = Math.max(8, Math.min(window.innerHeight - colH - 8, wrapRect.top + wrapRect.height / 2 - colH / 2));
      addColBtn.style.left = `${Math.round(colLeft)}px`;
      addColBtn.style.top = `${Math.round(colTop)}px`;
    }
    handlesLayer.hidden = !(showRowHandle || showColHandle);
    if (!showRowHandle && !showColHandle && handlesLayer.childElementCount) handlesLayer.replaceChildren();
    if (showRowHandle) {
      const btn = stableHandle('row', r, anchor.wrapper);
      btn.disabled = locked;
      const y = rowCell ? rowCell.top + rowCell.height / 2 : wrapRect.top + wrapRect.height * ((r + 0.5) / anchor.height);
      btn.style.left = `${Math.round(Math.max(8, wrapRect.left - 30))}px`;
      btn.style.top = `${Math.round(y - 12)}px`;
    }
    if (showColHandle) {
      const btn = stableHandle('col', c, anchor.wrapper);
      btn.disabled = locked;
      const x = colCell
        ? (Math.max(colCell.left, wrapRect.left) + Math.min(colCell.right, wrapRect.right)) / 2
        : wrapRect.left + wrapRect.width * ((c + 0.5) / anchor.width);
      // Keep the last visible column's drag handle clear of the view controls.
      const tools = anchor.wrapper.querySelector(':scope > .block-tools')?.getBoundingClientRect();
      const left = Math.max(wrapRect.left, Math.min(x - 12, tools ? tools.left - 28 : wrapRect.right - 24));
      btn.style.left = `${Math.round(left)}px`;
      btn.style.top = `${Math.round(Math.max(8, wrapRect.top - 30))}px`;
    }
  }
  let tableChromeFrame = 0;
  const syncTableChromeOnScroll = () => {
    if (!mountedTables) return;
    if (handleDrag?.point) { onHandlePointerMove(handleDrag.point); return; }
    tableGeometryUntil = performance.now() + 100;
    const focused = handlesLayer.contains(document.activeElement) ||
      document.activeElement === addRowBtn || document.activeElement === addColBtn;
    if (tableChromeFrame || (!hoverAnchor && !focused && handlesLayer.hidden && addRowBtn.hidden && addColBtn.hidden && !handleDrag)) return;
    tableChromeFrame = requestAnimationFrame(() => {
      tableChromeFrame = 0;
      try { syncTableChrome(); } catch {}
    });
  };
  const refreshTableChrome = () => { try { syncTableChrome(); } catch {} };
  function collapseSourceCard() {
    const index = model.segments.findIndex(segment => segment.from === model.sourceEdit?.from &&
      segment.node.attrs.kind === 'source-edit');
    model = trySourceCardProjection(model, index, false) || parseSource(model.source);
    bookmark = null;
  }
  function revealSourceBlock(target) {
    if (options.isLocked() || !target || target.closest('.folio-source-edit')) return false;
    const match = topLevelSegmentForTarget(target);
    if (!match) return false;
    const { index, segment } = match;
    // The source presentation is shorter than the rendered block it replaces
    // and sits on its own margins, so the swap would shift the block and can
    // scroll the reader out from under the user. Pin the block to the viewport
    // position it already had; a reveal must never move the text being read.
    const scroller = options.scroller || null;
    const anchored = scroller && target instanceof Element ? target.getBoundingClientRect() : null;
    // A rendered projection sits on the block rhythm (no top margin), while
    // the source card is a UA <pre> with its own larger margins. Carry the
    // projection's vertical margins onto the card so the swap is
    // position-neutral instead of nudging the block and the reader.
    const projection = target instanceof Element ? target.closest('.extension-block') : null;
    const projectionStyle = projection ? getComputedStyle(projection) : null;
    sourceCardMargins = projectionStyle ? { top: projectionStyle.marginTop, bottom: projectionStyle.marginBottom } : null;
    const oldCaret = richToSource(model, view.state.selection.head);
    const caret = oldCaret >= segment.from && oldCaret < segment.to ? Math.min(oldCaret, segment.to - (segment.raw.endsWith('\n') ? 1 : 0)) : segment.from;
    const candidate = trySourceCardProjection(model, index, true) || parseSource(model.source, { from: segment.from, to: segment.to });
    setSelectionGuarded(false);
    pendingTail = false;
    model = candidate; bookmark = null;
    view.updateState(stateFor(candidate.doc, { anchor: caret, head: caret }));
    view.focus();
    if (anchored) {
      let start = 0;
      for (let i = 0; i < index && i < model.segments.length; i++) start += model.segments[i].node.nodeSize;
      const revealed = view.nodeDOM(start);
      const rect = revealed instanceof Element ? revealed.getBoundingClientRect() : null;
      const delta = rect ? rect.top - anchored.top : 0;
      if (delta) {
        const behavior = scroller.style.scrollBehavior;
        scroller.style.scrollBehavior = 'auto';
        scroller.scrollTop += delta;
        scroller.style.scrollBehavior = behavior;
      }
    }
    return true;
  }
  // Vertical margins for the in-place source card, taken from the block it
  // replaced (see revealSourceBlock).
  let sourceCardMargins = null;
  let sourcePress = null;
  let pressedRenderedBlock = null;
  function renderedBlockAt(element) {
    const block = element?.closest?.('.extension-block,.math-block,.mermaid-host,.code-container');
    if (!block || !view.dom.contains(block)) return null;
    const fence = block.closest('.code-container');
    if (!fence) return block;
    return fence.classList.contains('mermaid-host') || fence.querySelector(':scope > .math-formula') ? fence : null;
  }
  function renderedBlockEditAction() {
    if (suspended || options.isLocked() || model.sourceEdit) return null;
    const focus = document.activeElement;
    const selection = view.state.selection;
    const target = renderedBlockAt(focus) || (view.dom === focus || focus === document.body
      ? renderedBlockAt(pressedRenderedBlock) || (selection instanceof NodeSelection ? renderedBlockAt(view.nodeDOM(selection.from)) : null)
      : null);
    if (!target) return null;
    const atRevision = revision;
    return () => {
      if (!view.isDestroyed && !suspended && revision === atRevision && view.dom.contains(target)) {
        return revealSourceBlock(target);
      }
      return false;
    };
  }
  view.dom.addEventListener('mousedown', event => {
    // Rendered projections must not arm a secondary-button selection: its
    // later mouseup would steal focus from the context menu.
    if (event.button === 2 && event.target instanceof Element && event.target.closest('.math-inline,.math-block,.html-inline,.extension-preview,.extension-notice')) {
      event.preventDefault(); event.stopPropagation();
      return;
    }
    sourcePress = event.button === 0 ? { x:event.clientX, y:event.clientY } : null;
    if (event.button === 0) pressedRenderedBlock = renderedBlockAt(event.target);
  }, true);
  const sourceGesture = event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button > 0) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest('.folio-source-edit')) return;
    const selection = window.getSelection();
    if (event.type === 'click' && selection && !selection.isCollapsed) {
      // Atom clicks can leave a node selection (or the previous text range)
      // standing. A stationary primary click still reveals source; a drag
      // must keep its native reading range.
      const plainClick = event.detail === 1 && sourcePress && Math.hypot(event.clientX-sourcePress.x, event.clientY-sourcePress.y) < 6;
      if (!plainClick) return;
    }
    const control = target.closest('button,input,textarea,select,summary');
    if (control) return;
    const sourceTarget = event.type === 'keydown' ? target.closest('.math-formula') : null;
    if (sourceTarget && revealSourceBlock(sourceTarget)) { event.preventDefault(); event.stopImmediatePropagation(); }
    else if (model.sourceEdit && event.type === 'click' && !target.closest('button,input,textarea,a[href]')) {
      const selection = sourceSelection(view.state);
      collapseSourceCard();
      headingMetadata.reset();
      view.updateState(stateFor(model.doc, selection)); view.focus();
    }
  };
  view.dom.addEventListener('focusout', event => {
    if (!view.dom.contains(event.relatedTarget)) finishComposition();
    requestAnimationFrame(() => {
      if (view.isDestroyed || suspended || !model.sourceEdit || view.dom.contains(document.activeElement)) return;
      // A context menu opened from the card owns focus now; collapsing would
      // destroy what the user is about to copy. The menu closes on its own
      // terms and hands focus back to the editor.
      if (activePopup?.menu?.contains(document.activeElement)) return;
      const selection = sourceSelection(view.state);
      collapseSourceCard();
      headingMetadata.reset();
      view.updateState(stateFor(model.doc, selection));
    });
  });
  view.dom.addEventListener('click', sourceGesture, true);
  view.dom.addEventListener('dblclick', event => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const divider = event.target instanceof Element ? event.target.closest('hr') : null;
    if (divider && view.dom.contains(divider) && revealSourceBlock(divider)) {
      event.preventDefault(); event.stopPropagation();
    }
  }, true);
  view.dom.addEventListener('keydown', event => {
    if (!event.ctrlKey && !event.metaKey && (NAVIGATION_KEYS.has(event.key) || event.key.length === 1 || event.key === 'Backspace' || event.key === 'Delete')) {
      pressedRenderedBlock = null;
    }
    const anchor = event.target.closest?.('a[href]');
    if (event.isComposing || view.composing || event.keyCode === 229) return;
    if (event.key === 'Enter' && anchor) {
      event.preventDefault(); event.stopImmediatePropagation();
      anchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail: 0, ctrlKey: event.ctrlKey, metaKey: event.metaKey }));
      return;
    }
    if (['Enter', ' '].includes(event.key) && event.target.closest?.('.math-formula')) sourceGesture(event);
  }, true);
  refreshers.add(refreshTableChrome);
  notifyContext(view.state);
  try { syncTableChrome(); } catch {}
  // A drag ending outside the editor (or cancelled) still settles the guard.
  // Mirror the live DOM range into the folio-selection custom highlight (see
  // above). Document-level so ranges leaving the reader clear the mirror.
  const dismissPopup = event => {
    clearTimeout(linkClickTimer); linkClickTimer = 0;
    if (!event.target.closest?.('.math-block,.math-inline') && clearFormulaNodeSelection()) {
      window.getSelection()?.removeAllRanges();
      syncFolioHighlight();
    }
    // The editor root is an anchor for the slash picker, not a trigger button.
    // Treating it as a trigger kept the menu open for every click in the
    // document; only a real trigger element may hold the popup open.
    const holdsTrigger = activePopup?.trigger && activePopup.trigger !== view.dom && activePopup.trigger.contains(event.target);
    if (activePopup && !activePopup.menu.contains(event.target) && !holdsTrigger) closePopup();
  };
  let surfaceEvents;
  function connectSurfaceEvents() {
    surfaceEvents = new AbortController();
    const { signal } = surfaceEvents;
    document.addEventListener('pointermove', onTablePointerOver, { signal });
    document.addEventListener('pointermove', onHandlePointerMove, { signal });
    document.addEventListener('pointerup', onHandlePointerUp, { signal });
    document.addEventListener('pointercancel', onHandlePointerCancel, { signal });
    document.addEventListener('pointermove', onTaskDragMove, { signal });
    document.addEventListener('pointerup', endTaskDrag, { signal });
    document.addEventListener('pointercancel', endTaskDrag, { signal });
    document.addEventListener('selectstart', onTaskDragSelectStart, { capture: true, signal });
    document.addEventListener('keydown', onHandleDragKey, { capture: true, signal });
    window.addEventListener('scroll', syncTableChromeOnScroll, { capture: true, signal });
    window.addEventListener('resize', syncTableChromeOnScroll, { signal });
    window.addEventListener('pointerup', releaseSelectionGuard, { signal });
    window.addEventListener('pointercancel', releaseSelectionGuard, { signal });
    window.addEventListener('blur', releaseSelectionGuard, { signal });
    window.addEventListener('blur', endTaskDrag, { signal });
    window.addEventListener('blur', onHandlePointerCancel, { signal });
    document.addEventListener('selectionchange', syncFolioHighlight, { signal });
    document.addEventListener('pointerdown', dismissPopup, { capture: true, signal });
  }
  const tableControls = [addRowBtn, addColBtn, handlesLayer, dropLine];
  function suspend() {
    if (!surfaceEvents) return;
    finishComposition();
    suspended = true;
    surfaceEvents.abort(); surfaceEvents = null;
    closePopup();
    endHandleDrag(false);
    endTaskDrag();
    clearSuppressedTaskClick();
    cancelHoverClear();
    clearTimeout(linkClickTimer); linkClickTimer = 0;
    if (hoverRaf) cancelAnimationFrame(hoverRaf);
    if (tableChromeFrame) cancelAnimationFrame(tableChromeFrame);
    hoverRaf = tableChromeFrame = 0;
    hoverPending = hoverAnchor = null;
    pressedRenderedBlock = null;
    selectionGuarded = false;
    view.domObserver.stop();
    applyFolioRanges([]);
    for (const node of paintedRenderedNodes) node.classList.remove('folio-rendered-selected');
    paintedRenderedNodes.clear();
    for (const widget of widgets.values()) widget.pause();
    for (const pause of mediaOnSuspend) pause();
    for (const control of tableControls) { control.hidden = true; control.remove(); }
  }
  connectSurfaceEvents();
  return {
    view,
    suspend,
    resume() {
      if (surfaceEvents) return;
      suspended = false;
      view.domObserver.start();
      document.body.append(...tableControls);
      connectSurfaceEvents();
      for (const render of mediaOnResume) render();
      mediaOnResume.clear();
      for (const widget of widgets.values()) widget.resume();
      if (mountedTables) {
        tableGeometryUntil = performance.now() + 100;
        tableChromeFrame = requestAnimationFrame(() => {
          tableChromeFrame = 0;
          refreshTableChrome();
        });
      }
    },
    preparePrint() {
      return Promise.allSettled([...widgets.values()].map(widget => widget.flush(true)));
    },
    headings: () => headingMetadata.read(model),
    context: () => currentContext(view.state),
    previewTarget: () => Boolean(previewTarget()),
    openBlockMenu(anchor, trigger, focusMenu = true) { if (!previewTarget()) openSlashMenu(trigger || view.dom, { attached: true, anchor, focusMenu }); },
    renderedBlockEditAction,
    closePopups() { closePopup(); },
    finishComposition,
    captureSelection() {
      if (!previewTarget()) captureDOMSelection();
    },
    selection: () => sourceSelection(view.state),
    selectAll: () => selectAllLogical(view.state, view.dispatch, view),
    sourceAtCoords(coords) {
      if (previewAt(document.elementFromPoint(coords.left, coords.top))) return null;
      const hit = view.posAtCoords(coords);
      return hit ? richToSource(model, hit.pos) : null;
    },
    coordsAtSource(offset) {
      return coordsAtPosition(sourceToRich(model, offset));
    },
    coordsAtPosition,
    sourceRangeVisible(from, to) {
      if (searchHighlight?.from === from && searchHighlight.to === to && searchHighlight.range !== undefined) {
        return Boolean(searchHighlight.range?.getClientRects().length);
      }
      if (from === to) return sourceMapping(model, from).exact;
      const start = sourceMapping(model, from, { bias: 'right' });
      const end = sourceMapping(model, to, { bias: 'left' });
      if (start.pm === end.pm) return false;
      // A formula renders as one atom, so endpoints of a source hit strictly
      // inside it straddle that atom even though none of the matched TeX is
      // visible. Treat it as source-only instead of hiding the Find hit.
      return !(start.owner && start.owner === end.owner && SOURCE_ONLY_ATOMS.has(start.owner.type)
        && from >= start.owner.sourceFrom && to <= start.owner.sourceTo);
    },
    setDocument(content, selection, meta = {}) {
      tabSelection = null;
      pendingTail = false;
      if (content !== model.source) {
        closePopup();
        revision++; bookmark = null;
        if (!model.sourceEdit && fullReplacementUndoModel?.source === content) {
          model = fullReplacementUndoModel;
          fullReplacementUndoModel = null;
        } else {
          let nextSourceEdit = null;
          if (model.sourceEdit) {
            const oldSource = model.source;
            const delta = content.length - oldSource.length;
            let prefix = 0;
            const minLen = Math.min(oldSource.length, content.length);
            while (prefix < minLen && oldSource.charCodeAt(prefix) === content.charCodeAt(prefix)) prefix++;
            let suffix = 0;
            while (suffix < minLen - prefix && oldSource.charCodeAt(oldSource.length - 1 - suffix) === content.charCodeAt(content.length - 1 - suffix)) suffix++;
            const editFrom = prefix, editTo = oldSource.length - suffix, se = model.sourceEdit;
            if (editTo <= se.from) nextSourceEdit = { from: se.from + delta, to: se.to + delta };
            else if (editFrom >= se.to) nextSourceEdit = { from: se.from, to: se.to };
            else {
              const from = Math.min(se.from, editFrom);
              const to = Math.min(content.length, Math.max(from, Math.max(se.to, editTo) + delta));
              nextSourceEdit = { from, to };
            }
          }
          model = parseSource(content, nextSourceEdit);
        }
        headingMetadata.reset();
        headingMetadata.read(model);
        const state = stateFor(model.doc, selection);
        view.updateState(state);
        if (meta.logical && selection) setBookmark(selection.anchor, selection.head, state);
      } else if (selection) {
        // A source offset that falls inside inter-block whitespace cannot be
        // represented by the parsed rich document. If the current rich caret
        // is a transient empty paragraph (for example after Enter at the start
        // of a paragraph), keep that paragraph instead of snapping to the next
        // block's first character; otherwise toggling presentations makes the
        // next character join the following paragraph as a soft break.
        const mapped = selection.anchor === selection.head
          ? sourceMapping(model, selection.anchor, { bias: 'right' }) : null;
        const current = view.state.selection;
        const transientEmpty = current instanceof TextSelection && current.empty
          && current.$from.parent.type === schema.nodes.paragraph
          && current.$from.parent.content.size === 0;
        if (mapped && (!mapped.exact || mapped.confidence !== 'exact') && transientEmpty) {
          bookmark = null;
          return;
        }
        // A zero-write presentation of the same logical selection must not
        // invalidate its bookmark (toggle/media/focus round trip).
        const unchanged = !meta.logical && bookmarkRange(view.state) &&
          bookmark.anchor === selection.anchor && bookmark.head === selection.head;
        if (unchanged) return;
        bookmark = null;
        const next = selectionAt(model.doc, sourceToRich(model, selection.anchor), sourceToRich(model, selection.head));
        view.dispatch(view.state.tr.setSelection(next).setMeta('folio-projection', true));
        if (meta.logical) setBookmark(selection.anchor, selection.head, view.state);
      }
      try { syncTableChrome(); } catch {}
    },
    setLocked() { view.setProps({ editable: () => !options.isUserLocked() }); for (const refresh of refreshers) refresh(); },
    setTransitionLocked() { for (const refresh of refreshers) refresh(); },
    refreshMedia() { for (const refresh of mediaRefreshers) refresh(); },
    setSearchHighlight,
    clearSearchHighlight,
    focus: () => view.focus(),
    // Insert Markdown offered by the shell (for example an image saved from
    // the clipboard or a drop) through the same exact-source path as typed
    // input and the slash commands. The caller may pass a source selection
    // captured before an asynchronous native save; stale offsets are refused
    // instead of being mapped to the wrong block.
    insertMarkdown(markdown, selection = null) {
      if (options.isLocked() || previewTarget()) return false;
      let range;
      if (selection) {
        const anchor = Number(selection.anchor), head = Number(selection.head);
        if (!Number.isInteger(anchor) || !Number.isInteger(head) || anchor < 0 || head < 0 || anchor > model.source.length || head > model.source.length) return false;
        const from = Math.min(anchor, head), to = Math.max(anchor, head);
        range = { from, to, all: false, collapsed: from === to };
      } else {
        range = commandSourceRange();
      }
      if (!range) return false;
      const outcome = replaceLogicalSelection(markdown, 'command', range);
      if (outcome.committed) { try { view.focus(); } catch {} return true; }
      return false;
    },
    command(name, arg) {
      if (options.isLocked() || previewTarget()) return false;
      const commands = {
        bold: toggleMark(schema.marks.strong), italic: toggleMark(schema.marks.em), code: toggleMark(schema.marks.code), strike: toggleMark(schema.marks.strike),
        paragraph: setBlockType(schema.nodes.paragraph),
        heading: setBlockType(schema.nodes.heading, { level: Math.min(6, Math.max(1, Number(arg?.level) || 2)) }),
        bullet: wrapInList(schema.nodes.bullet_list), numbered: wrapInList(schema.nodes.ordered_list), quote: toggleBlockquote,
        task: taskListCommand,
        row: addRowAfter, column: addColumnAfter, 'delete-row': deleteRow, 'delete-column': deleteColumn, 'delete-table': deleteTable,
        'insert-row-above': addRowBefore, 'insert-row-below': addRowAfter,
        'insert-column-left': addColumnBefore, 'insert-column-right': addColumnAfter
      };
      for (const op of TABLE_OP_NAMES) commands[op] = resolveTableOp(op);
      // Block-level commands write Markdown block syntax. Inside a table cell
      // that syntax cannot render (a cell is GFM inline content), and inside a
      // code block `setBlockType` would replace the fence with prose. Reject
      // both rather than silently corrupting the source.
      const blockCommands = new Set(['paragraph', 'heading', 'bullet', 'numbered', 'quote', 'table']);
      let inTable = isInTable(view.state);
      const { $from, from, to } = view.state.selection;
      let inCode = $from.parent.type.spec.code === true;
      if (blockCommands.has(name) && from < to) {
        view.state.doc.nodesBetween(from, to, node => {
          if (node.type.spec.tableRole === 'table') inTable = true;
          if (node.type.spec.code) inCode = true;
          return !inTable && !inCode;
        });
      }
      if (blockCommands.has(name) && (inTable || inCode)) {
        options.message?.(inTable
          ? 'Block formatting is not available inside a table cell.'
          : 'Block formatting is not available inside a code block.');
        return false;
      }
      if (name === 'table') {
        const cell = header => schema.nodes[header ? 'table_header' : 'table_cell'].createAndFill();
        const table = schema.nodes.table.create(null, [schema.nodes.table_row.create(null, [cell(true), cell(true)]), schema.nodes.table_row.create(null, [cell(false), cell(false)])]);
        let tr = view.state.tr.replaceSelectionWith(table);
        // Drop the caret into the first cell so Insert > Table is immediately
        // usable. Find the inserted node by identity; mapping the old caret
        // across a block insertion is ambiguous when the paragraph is split.
        let tableFrom = -1;
        tr.doc.descendants((node, position) => { if (node === table) tableFrom = position; });
        try {
          if (tableFrom >= 0) tr = tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(tableFrom + 3, tr.doc.content.size)), 1));
        } catch {}
        view.dispatch(tr.scrollIntoView());
      } else if (name === 'link') {
        void editLink();
        return true;
      } else if (name === 'math' || name === 'image') {
        // Author real Markdown syntax at the exact source selection. This is
        // what makes the toolbar buttons usable rather than only exposing an
        // empty source range: the selected text becomes the label/TeX/src when
        // it fits, and a placeholder stays selected for direct typing.
        if (!insertCommandSyntax(name)) revealCurrentSelection();
        view.focus();
        return true;
      } else {
        const applied = Boolean(commands[name]?.(view.state, view.dispatch, view));
        view.focus();
        return applied;
      }
      view.focus();
      return true;
    },
    destroy() {
      suspend();
      tableSize.disconnect();
      tableObserver?.disconnect();
      widgetObserver?.disconnect();
      nearbyTables.clear(); awaitingTableObservation.clear();
      view.destroy();
    }
  };
}
