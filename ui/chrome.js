'use strict';
// Application menus and per-document presentation; the editor owns text/history.
let documentMode = 'reading', documentReadOnly = false;
let sourceComposition = null;
let wrappedSourceProbe = null;
let modeViewport = null, modeSwitchVersion = 0;
let documentNavigation = [], documentNavigationIndex = -1, navigatingHistory = false;
function clearWrappedSourceProbe() {
  wrappedSourceProbe?.element.remove();
  wrappedSourceProbe = null;
}
function clearDocumentViewportState() {
  clearWrappedSourceProbe();
  modeViewport = null;
  ++modeSwitchVersion;
}
function documentWritable() { return focusedPane !== 'companion' && current.active && current.writable !== false && !documentReadOnly && !transitionLocked; }
function sourceCaret(input) {
  if (virtualSource) return virtualSource.selection;
  const { selectionStart: start, selectionEnd: end, selectionDirection: direction } = input;
  return direction === 'backward' ? { anchor: end, head: start } : { anchor: start, head: end };
}
function flushSourceComposition() {
  if (sourceComposition?.owner !== current || documentMode !== 'source' || !documentWritable()) return;
  const input = $('document-source');
  applySourceInput(input, true, sourceComposition.before, sourceComposition);
}
function applySourceInput(input, typing, before, composition) {
  const value = input.value;
  if (value === current.content) return;
  if (editor) editor.replaceSource(value, sourceCaret(input), typing, before, composition);
  else if (documentLimited) changeContent(value);
  if (value !== current.content) {
    input.value = current.content;
    if (before) input.setSelectionRange(Math.min(before.anchor, before.head), Math.max(before.anchor, before.head),
      before.anchor > before.head ? 'backward' : 'forward');
  }
}
function sourceInsertionAllowed(content, from, to, insert) {
  // Textarea values normalize clipboard line endings before committing.
  const normalized = insert.includes('\r') ? insert.replace(/\r\n?/g, '\n') : insert;
  const nextLength = content.length - (to - from) + normalized.length;
  const source = typeof content === 'string' || nextLength > FolioDocumentBudget.limit || nextLength * 3 <= FolioDocumentBudget.limit
    ? content
    : content.toString();
  if (FolioDocumentBudget.allowsReplacement(source, from, to, normalized)) return true;
  toast(FolioDocumentBudget.message);
  return false;
}
function restoreSourceCaret() {
  if (documentMode !== 'source' || !editor) return;
  const input = $('document-source'), selection = editor.getSelection?.();
  if (!selection) return;
  const caret = sourceCaret(input);
  if (selection.anchor === caret.anchor && selection.head === caret.head) return;
  revealSourceRange(input, { from: Math.min(selection.anchor, selection.head),
    to: Math.max(selection.anchor, selection.head), backward: selection.anchor > selection.head });
}
function sourceLineAtViewport(input) {
  if (virtualSource) return virtualSource.lineAtViewport();
  const style = getComputedStyle(input);
  return Math.max(0, Math.floor((input.scrollTop + Math.max(0, 36 - parseFloat(style.paddingTop))) / (parseFloat(style.lineHeight) || 20)));
}
function withSourceLayout(input, measure, start = 0, end = null) {
  if (!input.clientWidth) return null;
  const full = end === null;
  const style = getComputedStyle(input);
  if (full && !wrappedSourceProbe) wrappedSourceProbe = { element: document.createElement('div'), value: null };
  const probe = full ? wrappedSourceProbe.element : document.createElement('div');
  const width = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const layoutStyle = {
    position: 'fixed', top: '0', left: '0', contain: 'layout style paint', visibility: 'hidden', pointerEvents: 'none',
    width: `${Math.max(1, width)}px`, fontFamily: style.fontFamily, fontSize: style.fontSize,
    fontWeight: style.fontWeight, fontStyle: style.fontStyle, lineHeight: style.lineHeight,
    letterSpacing: style.letterSpacing, wordSpacing: style.wordSpacing,
    tabSize: style.tabSize, whiteSpace: style.whiteSpace, overflowWrap: style.overflowWrap,
    wordBreak: style.wordBreak, direction: style.direction, textAlign: style.textAlign
  };
  const signature = Object.values(layoutStyle).join('\u0000');
  if (!full || wrappedSourceProbe.signature !== signature) {
    Object.assign(probe.style, layoutStyle);
    if (full) wrappedSourceProbe.signature = signature;
  }
  const value = input.value;
  if (!full || wrappedSourceProbe.value !== value) {
    probe.textContent = (full ? value : value.slice(start, end)) + '\u200b';
    if (full) wrappedSourceProbe.value = value;
  }
  if (!probe.isConnected) {
    probe.setAttribute('aria-hidden', 'true');
    document.body.append(probe);
  }
  const range = document.createRange(), text = probe.firstChild;
  const select = (from, to) => {
    range.setStart(text, from - start); range.setEnd(text, to - start);
  };
  const top = offset => {
    select(offset, offset + 1);
    return range.getBoundingClientRect().top;
  };
  try {
    const first = top(start);
    return measure({
      top: offset => top(offset) - first,
      rects: (from, to) => {
        select(from, to);
        return Array.from(range.getClientRects());
      },
      origin: probe.getBoundingClientRect()
    });
  } finally { if (!full) probe.remove(); }
}
function sourceUsesWrapping(input) { return input.wrap !== 'off' && getComputedStyle(input).whiteSpace !== 'pre'; }
function sourceLineTopAtOffset(input, offset) {
  const value = input.value;
  let line = 0;
  for (let index = value.indexOf('\n'); index >= 0 && index < offset; index = value.indexOf('\n', index + 1)) line++;
  return line * (parseFloat(getComputedStyle(input).lineHeight) || 20);
}
function sourceTopAtOffset(input, offset) {
  return sourceUsesWrapping(input) ? withSourceLayout(input, layout => layout.top(offset)) : sourceLineTopAtOffset(input, offset);
}
function sourceMatchRects(input, { from, to }) {
  // A wrapped row depends on the preceding visual lines. With wrapping off
  // only the selected logical lines are needed for horizontal measurement.
  const wrapped = sourceUsesWrapping(input), value = input.value;
  // The native selection stays exact. A long match only needs enough
  // highlight geometry to show where navigation landed.
  const paintEnd = Math.min(to, from + 2048);
  const previousBreak = from ? value.lastIndexOf('\n', from - 1) : -1;
  const nextBreak = value.indexOf('\n', paintEnd);
  const start = wrapped ? 0 : previousBreak + 1;
  const end = nextBreak < 0 ? value.length : nextBreak;
  const style = getComputedStyle(input);
  const left = parseFloat(style.paddingLeft);
  const top = parseFloat(style.paddingTop) + (wrapped ? 0 : sourceLineTopAtOffset(input, start));
  return withSourceLayout(input, ({ rects, origin }) => rects(from, paintEnd).slice(0, 96).map(rect => ({
    left: rect.left - origin.left + left, right: rect.right - origin.left + left,
    top: rect.top - origin.top + top, bottom: rect.bottom - origin.top + top
  })), start, wrapped ? null : end) || [];
}
function revealSourceRange(input, range, first) {
  if (virtualSource) return virtualSource.setSelection(range.backward ? range.to : range.from, range.backward ? range.from : range.to);
  const head = range.backward ? range.from : range.to;
  if (!first || range.from !== range.to) first = sourceMatchRects(input, { from: head, to: head })[0];
  input.setSelectionRange(range.from, range.to, range.backward ? 'backward' : 'forward');
  editor?.setSourceSelection?.(sourceCaret(input));
  if (!first) return;
  if (first.top < input.scrollTop || first.bottom > input.scrollTop + input.clientHeight) {
    input.scrollTop = Math.max(0, first.top - input.clientHeight / 3);
  }
  if (first.left < input.scrollLeft || first.right > input.scrollLeft + input.clientWidth) {
    input.scrollLeft = Math.max(0, first.left - input.clientWidth / 3);
  }
}
function sourceOffsetAtViewport(input) {
  if (virtualSource) return virtualSource.offsetAtViewport();
  const value = input.value;
  if (sourceUsesWrapping(input)) {
    return withSourceLayout(input, ({ top: topAt }) => {
      const target = input.scrollTop + Math.max(0, 36 - parseFloat(getComputedStyle(input).paddingTop));
      const firstAfter = threshold => {
        let start = 0, end = value.length;
        while (start < end) {
          const middle = (start + end) >>> 1;
          if (topAt(middle) < threshold) start = middle + 1;
          else end = middle;
        }
        return start;
      };
      const possible = firstAfter(target + 1);
      const found = topAt(possible) <= target + 1 ? possible : Math.max(0, possible - 1);
      return firstAfter(topAt(found) - .5);
    });
  }
  let offset = 0;
  for (let line = sourceLineAtViewport(input); line > 0; line--) {
    const end = value.indexOf('\n', offset);
    if (end < 0) break;
    offset = end + 1;
  }
  return offset;
}
function documentViewportAnchor() {
  const source = $('document-source'), reader = $('reader-scroll');
  if (documentMode === 'source') return sourceOffsetAtViewport(source);
  const bounds = reader.getBoundingClientRect();
  const surface = $('preview').querySelector('.ProseMirror');
  if (!surface) return null;
  const contentLeft = surface.getBoundingClientRect().left + parseFloat(getComputedStyle(surface).paddingLeft);
  const left = Math.max(bounds.left, contentLeft) + 12;
  for (const inset of [36, 60, 90]) {
    const offset = editor?.sourceAtCoords?.({ left, top: bounds.top + inset });
    if (offset != null) return offset;
  }
  return null;
}
function restoreDocumentViewportAnchor(offset) {
  if (!Number.isInteger(offset) || offset < 0 || offset > current.content.length) return false;
  if (documentMode === 'source') {
    if (virtualSource) { virtualSource.restoreOffset(offset); return true; }
    const input = $('document-source'), style = getComputedStyle(input);
    const top = sourceTopAtOffset(input, offset);
    if (top === null) return false;
    input.scrollTop = Math.max(0, top + parseFloat(style.paddingTop) - 36);
    return true;
  }
  const rect = editor?.coordsAtSource?.(offset);
  if (!rect) return false;
  const reader = $('reader-scroll'), bounds = reader.getBoundingClientRect();
  reader.scrollTo({ top: reader.scrollTop + rect.top - bounds.top - 36, behavior: 'instant' });
  return true;
}
function syncDocumentMode() {
  // The machine is authoritative for mode, but older restore paths (and tests)
  // still assign the variables directly. Reconcile before rendering so the
  // snapshot, guards and UI always describe the same document.
  if (modeMachine.state !== documentMode) modeMachine.sync(documentMode, { readOnly: documentReadOnly }, 'external');
  else syncModeMachine();
  const protectedFile = current.writable === false;
  const companionFocused = focusedPane === 'companion';
  // The header title and save state follow the focused companion; the main
  // mode and document-action controls do not, so hide them rather than
  // showing controls that silently do nothing.
  $('document-mode-group').hidden = !current.active || companionFocused;
  $('document-more-group').hidden = !current.active || companionFocused;
  const previousDocumentMode = root.dataset.documentMode;
  root.dataset.documentMode = documentMode;
  if (previousDocumentMode !== documentMode && typeof syncDocumentChrome === 'function') syncDocumentChrome();
  const locked = documentMode === 'reading' || !documentWritable();
  if (editor && editorDocument === current) {
    if ((documentMode === 'source') !== editor.isSource()) editor.setSourceOnly(documentMode === 'source');
    if (editor.isLocked() !== locked && !transitionLocked) editor.setLocked(locked);
  }
  const source = $('document-source');
  source.readOnly = locked || (!editor && !documentLimited);
  const virtual = syncVirtualSource(source.readOnly);
  const composingSource = sourceComposition?.owner === current && document.activeElement === source && !source.readOnly;
  if (documentLimited) $('document-source').setAttribute('wrap', 'off');
  else $('document-source').removeAttribute('wrap');
  if (!virtual && documentMode === 'source' && !composingSource && source.value !== current.content) {
    source.value = current.content;
  }
  if (documentMode === 'source' && editor?.isSource?.() && !composingSource) restoreSourceCaret();
  source.hidden = virtual || !current.active || documentMode !== 'source';
  if (virtual && source.value) source.value = '';
  if (wrappedSourceProbe && (source.hidden || !sourceUsesWrapping(source))) clearWrappedSourceProbe();
  $('preview').hidden = current.active && documentMode === 'source';
  const modeButton = $('document-mode-button');
  $('document-mode-label').textContent = { reading: 'Read', edit: 'Edit', source: 'Source' }[documentMode];
  const modeLabel = $('document-mode-label').textContent;
  $('document-mode-group').dataset.mode = documentMode;
  $('document-lock-state').hidden = !documentReadOnly || protectedFile;
  modeButton.disabled = transitionLocked;
  modeButton.setAttribute('aria-label', `Choose document mode — ${modeLabel}${documentReadOnly ? ', Read-only lock enabled' : ''}`);
  modeButton.title = `Choose document mode (${modeLabel})`;
  modeButton.querySelector('use').setAttribute('href', documentMode === 'reading' ? '#i-read' : documentMode === 'source' ? '#i-code' : '#i-edit');
  if (previousDocumentMode && previousDocumentMode !== documentMode && !reducedMotion.matches) {
    modeButton.querySelector('.icon')?.animate?.([
      { opacity: .6, transform: 'scale(.9)' }, { opacity: 1, transform: 'scale(1)' }
    ], { duration: 150, easing: motionEase });
  }
  $('filesystem-permission').hidden = !current.active || !protectedFile;
  for (const button of document.querySelectorAll('button[data-document-mode]')) {
    button.setAttribute('aria-checked', String(button.dataset.documentMode === documentMode));
    button.disabled = transitionLocked || (documentLimited && button.dataset.documentMode !== 'source') || (protectedFile && button.dataset.documentMode === 'edit');
    button.title = documentLimited && button.dataset.documentMode !== 'source' ? 'Formatted views are unavailable for this file.' : protectedFile && button.dataset.documentMode === 'edit' ? 'This file is not writable. Use Save as to create a writable copy.' : '';
  }
  $('lock-document').disabled = protectedFile || transitionLocked;
  $('lock-document').setAttribute('aria-checked', String(documentReadOnly || protectedFile));
  $('lock-document').setAttribute('aria-pressed', String(documentReadOnly || protectedFile));
  $('lock-document').setAttribute('aria-label', 'Open as read-only');
  $('lock-document').title = 'Prevent modifications in every mode';
  $('lock-document').querySelector('use')?.setAttribute('href', locked ? '#i-lock' : '#i-unlock');
  const guideToolbar = $('reading-guide-toolbar');
  const guideHidden = !current.active;
  if (guideToolbar && guideToolbar.hidden !== guideHidden) {
    guideToolbar.hidden = guideHidden;
    if (typeof syncDocumentChrome === 'function') syncDocumentChrome();
  }
  const lockNoteHidden = !current.active || !documentReadOnly || protectedFile;
  if ($('editor-lock-note').hidden !== lockNoteHidden) {
    $('editor-lock-note').hidden = lockNoteHidden;
    if (typeof syncDocumentChrome === 'function') syncDocumentChrome();
  }
  $('editor-lock-note').textContent = 'Read-only · You can select, copy, follow links and inspect the source. Turn off read-only to make changes.';
  syncFindReplaceControls();
  document.querySelectorAll('[data-app-action]').forEach(button => {
    const action = button.dataset.appAction;
    if (['save', 'save-as', 'close', 'copy-path', 'rename', 'reveal', 'duplicate', 'html', 'pdf', 'find', 'replace', 'heading', 'top', 'bottom', 'reading', 'focus', 'outline', 'undo', 'redo', 'cut', 'copy', 'paste', 'select-all'].includes(action)) button.disabled = !current.active;
    if (['rename', 'reveal', 'copy-path'].includes(action)) button.disabled = !current.path;
    if (['undo', 'redo', 'cut', 'paste', 'replace'].includes(action)) {
      const usableSource = documentLimited && documentMode === 'source';
      button.disabled = !documentWritable() || documentMode === 'reading' || (!editor && !usableSource);
    }
    if (action === 'versions') button.disabled = !focusedDocument()?.path;
    if (action === 'find') button.disabled = !current.active && !activeFolder;
    if (['line', 'last-edit', 'check-links'].includes(action)) button.disabled = !current.active;
  });
  syncVisitButtons();
  updateSourcePosition();
  if (typeof scheduleNativeMenuSync === 'function') scheduleNativeMenuSync();
}
function setDocumentMode(next) {
  if (focusedPane === 'companion') focusPane('main');
  if (documentLimited && next !== 'source') { toast('Formatted views are unavailable. You can use Source.'); return; }
  if (!current.active || transitionLocked || !['reading', 'edit', 'source'].includes(next)) return;
  if (typeof closeEditorPopups === 'function') closeEditorPopups();
  if (next === 'edit' && current.writable === false) { toast('Filesystem permissions prevent editing. Use Save as to create a writable copy.'); return; }
  syncModeMachine();
  const event = { reading: 'READING', edit: 'EDIT', source: 'SOURCE' }[next];
  if (!modeMachine.can(event, { mode: next })) return;
  const previousMode = documentMode;
  if (previousMode === 'source') {
    const input = $('document-source');
    editor?.setSourceSelection?.(sourceCaret(input));
    editor?.checkpoint?.();
  } else {
    editor?.checkpoint(); editor?.captureSelection?.();
  }
  const reader = $('reader-scroll'), source = sourceScroller();
  const previous = previousMode === 'source' ? source : reader;
  const previousTop = previous.scrollTop, previousHeight = previous.scrollHeight;
  const range = Math.max(0, previousHeight - previous.clientHeight);
  const fraction = range ? previousTop / range : 0;
  const crossingSource = (previousMode === 'source') !== (next === 'source');
  const anchor = crossingSource ? documentViewportAnchor() : null;
  const owner = current, content = current.content;
  const returning = crossingSource && modeViewport?.owner === owner && modeViewport.content === content
    && modeViewport.to === previous && modeViewport.toTop === previousTop ? modeViewport : null;
  const snapshot = crossingSource ? {
    owner, content, from: previous, fromTop: previousTop, fromHeight: previousHeight,
    fromWidth: previous.clientWidth, fromViewportHeight: previous.clientHeight
  } : null;
  const leavingSource = previousMode === 'source' && next !== 'source';
  const enteringSource = previousMode !== 'source' && next === 'source';
  if (!modeMachine.send(event, { mode: next })) return;
  if (enteringSource) editor?.setSourceOnly?.(true);
  if (leavingSource) editor?.setSourceOnly?.(false);
  syncDocumentMode(); closeAllMenus();
  syncFindSourceHint();
  if (next === 'source') focusSource();
  else if (next === 'edit') editor?.focus();
  else reader.focus({ preventScroll: true });
  const target = next === 'source' ? sourceScroller() : reader;
  const version = ++modeSwitchVersion;
  const restore = () => {
    if (current !== owner || documentMode !== next || version !== modeSwitchVersion) return;
    // Reuse the exact previous position when Source and the formatted view
    // round-trip without scrolling or reflowing. Multiple source rows can map
    // to one rendered position, and either viewport may clamp at the bottom.
    if (returning?.from === target && returning.fromHeight === target.scrollHeight
        && returning.fromWidth === target.clientWidth && returning.fromViewportHeight === target.clientHeight) {
      target.scrollTop = returning.fromTop;
    } else if (!crossingSource || !restoreDocumentViewportAnchor(anchor)) {
      target.scrollTop = crossingSource ? fraction * Math.max(0, target.scrollHeight - target.clientHeight) : previousTop;
    }
    if (snapshot) {
      snapshot.to = target;
      snapshot.toTop = target.scrollTop;
      modeViewport = snapshot;
    }
  };
  restore();
  // Formatted blocks can finish laying out on the next frame. The textarea
  // already has its final dimensions, so a second restore can only race Find.
  if (next !== 'source') requestAnimationFrame(restore);
  syncModeFindHighlight();
  if (typeof scheduleWorkspacePosition === 'function') scheduleWorkspacePosition();
}
function toggleDocumentReadOnly() {
  if (focusedPane === 'companion') focusPane('main');
  if (!current.active || transitionLocked || current.writable === false) return;
  finishEditorComposition();
  syncModeMachine();
  if (!modeMachine.send('TOGGLE_LOCK', { source: 'user' })) return;
  syncDocumentMode();
  scheduleAutomaticSave(current);
}
function resetDocumentPresentation(next) {
  clearDocumentViewportState();
  $('reader-scroll').removeAttribute('data-restoring-scroll');
  const target = next ?? (current.active && current.writable !== false && preferences.get('openInEditMode', true) !== false ? 'edit' : 'reading');
  modeMachine.sync(['reading', 'edit', 'source'].includes(target) ? target : 'reading', {
    readOnly: false, writable: current.writable !== false, transitioning: Boolean(transitionLocked), companion: focusedPane === 'companion'
  }, 'reset');
  documentMode = modeMachine.state; documentReadOnly = false;
}
function recordDocumentNavigation(path) {
  if (!path || navigatingHistory || samePath(documentNavigation[documentNavigationIndex] || '', path)) return;
  documentNavigation.splice(documentNavigationIndex + 1); documentNavigation.push(path);
  if (documentNavigation.length > 100) documentNavigation.shift();
  documentNavigationIndex = documentNavigation.length - 1;
}
function navigateDocumentHistory(direction) {
  return enqueue(async () => {
    if (restorePlace(direction)) return;
    const target = documentNavigationIndex + direction;
    if (target < 0 || target >= documentNavigation.length) return;
    navigatingHistory = true;
    try { if (await openPath(documentNavigation[target])) documentNavigationIndex = target; }
    finally { navigatingHistory = false; syncDocumentMode(); }
  });
}
function renderRecentMenu() {
  const menu = $('open-recent-menu'); menu.replaceChildren();
  const stored = preferences.get('recent', []);
  for (const path of Array.isArray(stored) ? stored : []) {
    if (typeof path !== 'string' || !path) continue;
    const button = document.createElement('button'); button.className = 'menu-item'; button.setAttribute('role', 'menuitem');
    button.textContent = basename(path); button.title = path;
    button.onclick = () => { closeAllMenus(); requestOpen(path); }; menu.append(button);
  }
  if (!menu.children.length) { const text = document.createElement('p'); text.className = 'menu-description'; text.textContent = 'No recent files'; menu.append(text); }
  if (typeof scheduleNativeMenuSync === 'function') scheduleNativeMenuSync();
}
let recentMenuCloseTimer;
function closeRecentMenu() {
  clearTimeout(recentMenuCloseTimer);
  const menu = $('open-recent-menu');
  if (menu.contains(document.activeElement)) $('open-recent-button').focus();
  menu.hidden = true;
  $('open-recent-button').setAttribute('aria-expanded', 'false');
  if (menuMachine.state === 'open') menuMachine.send('SUBMENU', { submenu: null });
}
function positionRecentMenu() {
  const menu = $('open-recent-menu');
  if (menu.hidden) return;
  const parent = $('open-menu').getBoundingClientRect();
  const anchor = $('open-recent-button').getBoundingClientRect();
  if ($('open-menu').hidden || anchor.bottom < parent.top || anchor.top > parent.bottom) { closeRecentMenu(); return; }
  const edge = 8, rightSpace = innerWidth - parent.right - edge + 1, leftSpace = parent.left - edge + 1;
  menu.style.minWidth = '';
  menu.style.maxWidth = '';
  const space = rightSpace >= 160 ? rightSpace : leftSpace >= 160 ? leftSpace : innerWidth - edge * 2;
  menu.style.minWidth = Math.min(240, space) + 'px';
  menu.style.maxWidth = Math.min(320, space) + 'px';
  const bounds = menu.getBoundingClientRect();
  let left = rightSpace >= 160 ? parent.right - 1 : parent.left - bounds.width + 1;
  const top = rightSpace < 160 && leftSpace < 160 ? anchor.bottom : anchor.top - 6;
  menu.style.left = Math.max(edge, Math.min(left, innerWidth - bounds.width - edge)) + 'px';
  menu.style.top = Math.max(edge, Math.min(top, innerHeight - bounds.height - edge)) + 'px';
}
// `focus` is 'item' for a keyboard open, 'menu' for a pointer open (focus the
// flyout itself so no row is pre-highlighted), or false when a hover merely
// reveals it and focus should stay where it is.
function openRecentMenu(focus = 'item') {
  const menu = $('open-recent-menu');
  clearTimeout(recentMenuCloseTimer);
  if (menu.hidden) renderRecentMenu();
  menu.hidden = false;
  $('open-recent-button').setAttribute('aria-expanded', 'true');
  if (menuMachine.state === 'open') menuMachine.send('SUBMENU', { submenu: 'open-recent-menu' });
  positionRecentMenu();
  if (focus === 'item') menu.querySelector('button')?.focus();
  else if (focus === 'menu') { menu.tabIndex = -1; menu.focus({ preventScroll: true }); }
}
// Document preferences: one settings surface for typography, theme, reading
// behaviour and layout. Sliders preview the document live, but the restyle is
// coalesced to one frame because a width or line-height change reflows the
// whole document and a drag can deliver several input events per frame.
// The first detent before 480px restores font-relative sizing.
const automaticWidth = 460;
const preferenceRanges = {
  'preference-font-size': { key: 'fontSize', fallback: 19, min: 12, max: 40, read: value => `${value}px` },
  'preference-line-height': { key: 'lineHeight', fallback: 1.6, min: 1.2, max: 2.4, read: value => `${Math.round(value * 10) / 10}` },
  'preference-width': { key: 'contentWidth', fallback: automaticWidth, min: automaticWidth, max: 1400, read: value => value === automaticWidth ? 'Auto' : `${value}px` },
  'preference-spacing': { key: 'paragraphSpacing', fallback: .85, min: .4, max: 2.4, read: value => `${Math.round(value * 100) / 100}em` }
};
let preferenceFrame = 0, preferenceThemeFrame = 0;
const pendingPreferenceRanges = new Map();
const uncommittedPreferenceRanges = new Set();
let restoreRangePosition = null;

function preferenceNumber(key, fallback, min, max) {
  const stored = preferences.get(key, null), value = Number(stored);
  return stored !== null && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}
// The readout and the filled part of the track are painted from the range's
// own snapped value, so the number always agrees with the thumb.
function paintPreferenceRange(id) {
  const input = $(id), value = Number(input.value), min = Number(input.min), max = Number(input.max);
  const label = preferenceRanges[id].read(value);
  $(id + '-value').value = label;
  input.setAttribute('aria-valuetext', label);
  input.style.setProperty('--preference-fill', `${max > min ? ((value - min) / (max - min)) * 100 : 0}%`);
}
// Code blocks soft-wrap by default; folio.codeWrap=false opts into horizontal
// scrolling. Wrapping is visual only: source bytes and line breaks are never
// rewritten. One global switch drives the per-block toggles and the
// preferences checkbox so read and edit stay in sync.
function isCodeWrapEnabled() { return preferences.get('codeWrap', true) !== false; }
function applyCodeWrap() {
  const wrap = isCodeWrapEnabled();
  root.toggleAttribute('data-code-nowrap', !wrap);
  const pref = typeof $ === 'function' ? $('preference-code-wrap') : null;
  if (pref) pref.checked = wrap;
}
function setCodeWrapEnabled(on) {
  preferences.set('codeWrap', Boolean(on));
  applyCodeWrap();
  if (!on) clearWrappedSourceProbe();
  scheduleSourceFindLayout();
}
function applyPreferenceRange(id, value) {
  if (id === 'preference-font-size') setTextSize(value, { persist: false, anchor: false, announce: false });
  else if (id === 'preference-line-height') root.style.setProperty('--document-line-height', value);
  else if (id === 'preference-spacing') root.style.setProperty('--document-paragraph-spacing', `${value}em`);
  else if (id === 'preference-width') {
    if (value === automaticWidth) root.style.removeProperty('--preferred-reading-width');
    else root.style.setProperty('--preferred-reading-width', `${value}px`);
  }
}
function schedulePreferenceRange(id, value) {
  pendingPreferenceRanges.set(id, value);
  if (preferenceFrame) return;
  preferenceFrame = requestAnimationFrame(() => {
    preferenceFrame = 0;
    for (const [id, value] of pendingPreferenceRanges) applyPreferenceRange(id, value);
    pendingPreferenceRanges.clear();
  });
}
function applyDocumentPreferences() {
  if (preferenceFrame) { cancelAnimationFrame(preferenceFrame); preferenceFrame = 0; }
  pendingPreferenceRanges.clear();
  $('preference-versions').value = String(versionLimit());
  $('preference-auto-save').checked = preferences.get('autoSaveFiles', false) === true;
  $('preference-restore-session').checked = preferences.get('restoreSession', true) !== false;
  $('preference-open-edit').checked = preferences.get('openInEditMode', true) !== false;
  $('preference-file-picker').value = filePicker();
  const autoUpdates = $('preference-auto-updates');
  if (autoUpdates) autoUpdates.checked = preferences.get('autoCheckUpdates', true) !== false;
  applyCodeWrap();
  const remoteImagesToggle = $('preference-remote-images');
  if (remoteImagesToggle) remoteImagesToggle.checked = remoteImages;
  const wrapOutline = preferences.get('wrapOutline', false) === true;
  $('preference-wrap-outline').checked = wrapOutline;
  root.toggleAttribute('data-wrap-outline', wrapOutline);
  for (const [id, spec] of Object.entries(preferenceRanges)) {
    const input = $(id);
    input.value = String(id === 'preference-font-size' ? fontSize : preferenceNumber(spec.key, spec.fallback, spec.min, spec.max));
    paintPreferenceRange(id);
    if (id !== 'preference-font-size') applyPreferenceRange(id, Number(input.value));
  }
  $('preference-font').value = readingFont;
  $('preference-theme').value = availableThemes().some(theme => theme.id === selectedTheme) ? selectedTheme : root.dataset.theme;
  for (const name of ['tasks', 'tables', 'code']) {
    const on = preferences.get('render-' + name, true) !== false;
    $('preference-' + name).checked = on; root.toggleAttribute('data-plain-' + name, !on);
  }
}
function preferencesFocusables() {
  return [...$('view-menu').querySelectorAll('button,select,input,summary')]
    .filter(element => !element.disabled && element.offsetParent !== null && (element.tagName === 'SUMMARY' || !element.closest('.preference-disclosure:not([open])')));
}
let preferencesOrigin = null, preferencesReturnFocus = null;
function showSettingsSection(section) {
  $('view-menu').querySelector('.settings-sections').dataset.section = section;
  for (const button of $('view-menu').querySelectorAll('[data-settings-section]')) {
    const active = button.dataset.settingsSection === section;
    button.setAttribute('aria-pressed', String(active));
    $(button.getAttribute('aria-controls')).hidden = !active;
  }
  const appearance = section === 'appearance';
  $('preferences-reset').hidden = !appearance;
  $('preferences-workspace-reset').hidden = appearance;
  $('source-snapshot').hidden = !appearance || !current.active;
  $('view-menu').querySelector('.preferences-body').scrollTop = 0;
}
// The panel is fixed, not positioned by CSS: it is taller than a menu and must
// stay inside the window on narrow or short screens, so its place is computed
// from the trigger and re-clamped when the panel or the window changes size.
function positionPreferencesPanel() {
  const menu = $('view-menu');
  if (menu.hidden) return;
  const width = menu.offsetWidth, height = menu.offsetHeight, edge = 8;
  const fromStatusbar = preferencesOrigin?.id === 'theme-label';
  const anchor = (fromStatusbar ? preferencesOrigin : $('view-menu-button'))?.getClientRects()[0];
  const left = Math.max(edge, Math.min(anchor ? anchor.right - width : (innerWidth - width) / 2, innerWidth - width - edge));
  let top = anchor
    ? (fromStatusbar ? anchor.top - height - 8 : anchor.bottom + 8)
    : Math.max(edge, (innerHeight - height) / 2);
  if (top + height + edge > innerHeight) top = Math.max(edge, innerHeight - height - edge);
  if (top < edge) top = edge;
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}
function openPreferencesPanel(origin = document.activeElement) {
  const menu = $('view-menu');
  if (!menu.hidden) return;
  closeEditorPopups();
  closeAllMenus();
  preferencesOrigin = origin?.matches?.('[aria-controls="view-menu"]') ? origin :
    [$('view-menu-button'), $('welcome-settings')].find(button => button.getClientRects().length);
  preferencesReturnFocus = origin !== document.body && origin?.getClientRects?.().length ? origin : preferencesOrigin;
  applyDocumentPreferences();
  showSettingsSection('appearance');
  menu.hidden = false;
  positionPreferencesPanel();
  preferencesOrigin?.setAttribute('aria-expanded', 'true');
  menuMachine.send('OPEN', { id: 'view-menu' });
  $('preference-font').focus();
}
function closePreferencesPanel(returnFocus = false) {
  const menu = $('view-menu');
  if (menu.hidden) return;
  const restore = returnFocus && menu.contains(document.activeElement);
  menu.hidden = true;
  if (uncommittedPreferenceRanges.size) {
    if (uncommittedPreferenceRanges.has('preference-font-size')) {
      const { key, fallback, min, max } = preferenceRanges['preference-font-size'];
      applyPreferenceRange('preference-font-size', preferenceNumber(key, fallback, min, max));
    }
    applyDocumentPreferences();
    uncommittedPreferenceRanges.clear();
    restoreRangePosition?.();
    restoreRangePosition = null;
  }
  preferencesOrigin?.setAttribute('aria-expanded', 'false');
  syncMenuMachine();
  if (restore) {
    const target = preferencesReturnFocus?.getClientRects().length ? preferencesReturnFocus : preferencesOrigin;
    target?.focus({ preventScroll: true });
  }
}
function initializePreferencesPanel() {
  const menu = $('view-menu'), trigger = $('view-menu-button');
  trigger.addEventListener('click', event => {
    event.stopPropagation();
    if (menu.hidden) openPreferencesPanel(trigger);
    else closePreferencesPanel();
  });
  trigger.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' && menu.hidden) { event.preventDefault(); openPreferencesPanel(trigger); }
    else if (event.key === 'Escape' && !menu.hidden) { event.preventDefault(); closePreferencesPanel(true); }
  });
  $('welcome-settings').onclick = () => {
    if (menu.hidden) openPreferencesPanel($('welcome-settings'));
    else closePreferencesPanel();
  };
  $('theme-label').onclick = event => {
    event.stopPropagation();
    if (menu.hidden) {
      openPreferencesPanel($('theme-label'));
      $('preference-theme').focus();
    } else closePreferencesPanel();
  };
  for (const button of menu.querySelectorAll('[data-settings-section]')) {
    button.onclick = () => showSettingsSection(button.dataset.settingsSection);
  }
  $('preferences-close').onclick = () => closePreferencesPanel(true);
  window.addEventListener('resize', positionPreferencesPanel);
  // Opening the rendering disclosure grows the panel; keep it on screen.
  new ResizeObserver(positionPreferencesPanel).observe(menu);
  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePreferencesPanel(true); return; }
    if (event.key !== 'Tab') return;
    const controls = preferencesFocusables(), index = controls.indexOf(document.activeElement);
    if (index !== (event.shiftKey ? 0 : controls.length - 1)) return;
    event.preventDefault();
    closePreferencesPanel(true);
  });
  for (const [id, spec] of Object.entries(preferenceRanges)) {
    const input = $(id);
    input.addEventListener('input', () => {
      if (!uncommittedPreferenceRanges.size) restoreRangePosition = captureReadingPosition();
      uncommittedPreferenceRanges.add(id);
      paintPreferenceRange(id);
      schedulePreferenceRange(id, Number(input.value));
    });
    input.addEventListener('change', () => {
      const value = Number(input.value);
      if (!uncommittedPreferenceRanges.size) restoreRangePosition = captureReadingPosition();
      uncommittedPreferenceRanges.delete(id);
      pendingPreferenceRanges.delete(id);
      paintPreferenceRange(id);
      applyPreferenceRange(id, value);
      restoreRangePosition?.();
      restoreRangePosition = null;
      preferences.set(spec.key, id === 'preference-width' && value === automaticWidth ? null : value);
      if (id === 'preference-font-size') status(`Document text: ${fontSize} px`);
    });
  }
  $('preference-versions').onchange = event => preferences.set('versionLimit', Number(event.target.value));
  $('clear-versions').onclick = () => { closePreferencesPanel(); clearVersions(null).catch(toast); };
  $('preference-auto-save').onchange = event => { preferences.set('autoSaveFiles', event.target.checked); for (const doc of documents.values()) scheduleAutomaticSave(doc); };
  $('preference-restore-session').onchange = event => preferences.set('restoreSession', event.target.checked);
  $('preference-open-edit').onchange = event => preferences.set('openInEditMode', event.target.checked);
  $('preference-file-picker').onchange = event => setFilePicker(event.target.value);
  if ($('preference-auto-updates')) $('preference-auto-updates').onchange = event => {
    const enabled = event.target.checked;
    preferences.set('autoCheckUpdates', enabled);
    if (!enabled) {
      updateState.manualCheck = false;
      updateState.autoInstallAfterDownload = false;
      renderUpdateBanner();
    } else if (updateState.available) {
      updateState.dismissedVersion = null;
      renderUpdateBanner();
    } else if (window.__TAURI__ && appInstallKind !== 'dev') {
      void checkForUpdates({ quiet: true });
    }
  };
  if ($('settings-check-updates')) $('settings-check-updates').onclick = () => {
    closePreferencesPanel();
    void checkForUpdates({ quiet: false });
  };
  if ($('preference-remote-images')) $('preference-remote-images').onchange = toggleRemoteImages;
  $('preference-wrap-outline').onchange = event => {
    preferences.set('wrapOutline', event.target.checked);
    root.toggleAttribute('data-wrap-outline', event.target.checked);
    requestAnimationFrame(() => syncOutlineIndicator({ instant: true }));
  };
  $('preference-code-wrap').onchange = event => setCodeWrapEnabled(event.target.checked);
  for (const name of ['tasks', 'tables', 'code']) $('preference-' + name).onchange = event => { preferences.set('render-' + name, event.target.checked); applyDocumentPreferences(); };
  $('preference-font').onchange = event => applyReadingFont(event.target.value);
  // A theme switch recolours every node in the window. Let the select paint
  // its new value first, then apply the palette.
  $('preference-theme').onchange = event => {
    const id = event.target.value;
    if (preferenceThemeFrame) cancelAnimationFrame(preferenceThemeFrame);
    preferenceThemeFrame = requestAnimationFrame(() => {
      preferenceThemeFrame = 0;
      if (id !== selectedTheme) applyTheme(id);
    });
  };
  $('preferences-reset').onclick = () => {
    const restore = captureReadingPosition();
    for (const key of ['codeWrap', 'wrapOutline', 'lineHeight', 'paragraphSpacing', 'contentWidth', 'render-tasks', 'render-tables', 'render-code']) preferences.set(key, null);
    zoomText(0, true); applyReadingFont('sans'); applyTheme('system');
    setDocumentWidth(false); applyDocumentPreferences();
    restore?.();
  };
  $('preferences-workspace-reset').onclick = () => {
    preferences.set('versionLimit', 0);
    preferences.set('autoSaveFiles', false);
    preferences.set('restoreSession', true);
    preferences.set('openInEditMode', true);
    preferences.set('autoCheckUpdates', true);
    setFilePicker('folio');
    for (const doc of documents.values()) scheduleAutomaticSave(doc);
    applyDocumentPreferences();
    renderUpdateBanner();
  };
}

function showHelp(shortcuts = false) {
  if ($('help-dialog').open) return;
  $('help-title').textContent = shortcuts ? 'Keyboard shortcuts' : 'About Spelt';
  $('help-dialog').classList.toggle('shortcuts', shortcuts);
  const content = $('help-content'); content.replaceChildren();
  if (shortcuts) {
    const mac = ['macos', 'darwin'].includes(String(nativePlatform || '').toLowerCase());
    const nativeMacMenu = mac && $('app-menubar').hidden;
    const mod = mac ? 'Command' : 'Ctrl';
    let table;
    for (const [label, key] of [['Open file', `${mod}+O`], ['Settings', `${mod}+,`], ['Open folder', `${mod}+Shift+O`], ['Quick open folder file', `${mod}+P`], ['New document', `${mod}+N / ${mod}+T`], ['Reopen closed tab', `${mod}+Shift+T`], ['Save / Save as', `${mod}+S / ${mod}+Shift+S`], ['Undo / Redo', `${mod}+Z / ${mod}+Shift+Z / ${mod}+Y`], ['Cut / Copy / Paste', `${mod}+X / ${mod}+C / ${mod}+V`], ['Select all', `${mod}+A`], ['Find / replace', mac ? 'Ctrl+F / Edit menu for replace' : 'Ctrl+F / Ctrl+H'], ['Search folder contents', `${mod}+Shift+F`], ['File explorer', `${mod}+B`], ['Search headings', `${mod}+P, then @`], ['Go to line in Source', `${mod}+G`], ['Back / Forward', 'Alt+Left / Alt+Right'], ['Bold / italic in Edit mode', `${mod}+B / ${mod}+I (in document)`], ['Insert or edit link in Edit mode', `${mod}+K`], ['Read / Edit / Source', `${mod}+1 / ${mod}+2 / ${mod}+3`], ['Next / previous tab', mac ? 'Control+Tab / Control+Shift+Tab' : 'Ctrl+Tab / Ctrl+Shift+Tab'], ['Toggle reading companion', `${mod}+\\`], ['Switch reading panes', 'F6'], ['Table navigation / next row', 'Tab / Shift+Tab / Enter'], ['Command window', `${mod}+Shift+P`], ['All documents (search open tabs)', `${mod}+Shift+A`], ['Fullscreen', 'F11'], ['Zoom in / out / reset', `${mod}++ / ${mod}+- / ${mod}+0`], ['Document text size', `${mod}+Shift++ / ${mod}+Shift+- / ${mod}+Shift+0`], ['Close file / Quit', mac ? (nativeMacMenu ? 'File menu / Command+Q' : 'File menu (Close file / Quit)') : 'Ctrl+W / Ctrl+Q']]) {
      const group = label === 'Open file' ? 'Files' : label === 'Undo / Redo' ? 'Editing' : label === 'File explorer' ? 'Navigation and view' : null;
      if(group){const heading=document.createElement('h3');heading.textContent=group;table=document.createElement('table');content.append(heading,table);}
      const row = table.insertRow(); row.insertCell().textContent = label; row.insertCell().textContent = key;
    }
    const note = document.createElement('p');
    note.textContent = mac
      ? (nativeMacMenu
        ? 'On macOS, use Command in place of Ctrl for most shortcuts. Tab switching uses Control+Tab / Control+Shift+Tab because Command+Tab switches apps. Command+H is macOS Hide, Command+W closes the window, and Command+Q quits the app. Find more actions in the Edit and File menus. Escape exits focus mode.'
        : 'On macOS, use Command in place of Ctrl for most shortcuts. Tab switching uses Control+Tab / Control+Shift+Tab because Command+Tab switches apps. Command+H is macOS Hide, Command+W closes the window, and Command+Q quits the app. Use the in-window Edit and File menus for Find and replace, Close file and Quit. Escape exits focus mode.')
      : 'On macOS, use Command in place of Ctrl. Escape exits focus mode.';
    content.append(note);
  } else {
    const p = document.createElement('p');
    p.textContent = `Spelt ${appVersion} · A quiet place for Markdown. Read, edit and keep your files on your own disk. Built with Rust and Tauri. MIT licensed.`;
    const actions = document.createElement('p');
    const check = document.createElement('button');
    check.type = 'button'; check.className = 'button small';
    check.textContent = 'Check for updates…';
    check.onclick = () => { $('help-dialog').close(); void checkForUpdates({ quiet: false }); };
    actions.append(check);
    content.append(p, actions);
  }
  $('help-dialog').showModal(); $('help-close').focus();
}

function updateNotificationsEnabled() {
  return preferences.get('autoCheckUpdates', true) !== false;
}
let appVersion = '0.2.0', appInstallKind = 'dev', appCanSelfUpdate = false;
const updateState = {
  available: false, version: null, downloaded: false, downloading: false,
  progress: null, canSelfUpdate: false, releaseUrl: 'https://github.com/Ray726-I/spelt/releases',
  dismissedVersion: null, checking: false, manualCheck: false, autoInstallAfterDownload: false
};
function renderUpdateBanner() {
  const banner = $('update-banner');
  if (!banner) return;
  if (
    !updateState.available ||
    !updateState.version ||
    updateState.dismissedVersion === updateState.version ||
    (!updateNotificationsEnabled() && !updateState.manualCheck)
  ) {
    banner.hidden = true; banner.replaceChildren(); return;
  }
  banner.replaceChildren();
  const text = document.createElement('span');
  text.className = 'update-banner-text';
  if (updateState.downloading) {
    const pct = updateState.progress?.total ? ` (${Math.min(100, Math.round(updateState.progress.downloaded / updateState.progress.total * 100))}%)` : '';
    text.textContent = `Downloading Spelt ${updateState.version}${pct}…`;
  } else if (updateState.downloaded) {
    text.textContent = `Spelt ${updateState.version} is ready to install.`;
  } else if (updateState.canSelfUpdate) {
    text.textContent = `Spelt ${updateState.version} is available.`;
  } else {
    text.textContent = `Spelt ${updateState.version} is available on GitHub Releases.`;
  }
  const actions = document.createElement('span');
  actions.className = 'update-banner-actions';
  if (updateState.downloaded) {
    const restart = document.createElement('button');
    restart.type = 'button'; restart.className = 'button small suggested';
    restart.textContent = 'Restart to update';
    restart.onclick = () => { void restartToUpdate(); };
    actions.append(restart);
  } else if (updateState.canSelfUpdate) {
    const action = document.createElement('button');
    action.type = 'button'; action.className = 'button small suggested';
    action.textContent = updateState.downloading ? 'Downloading…' : 'Update & restart';
    action.disabled = updateState.downloading;
    action.onclick = () => { void updateAndRestart(); };
    actions.append(action);
  } else {
    const open = document.createElement('button');
    open.type = 'button'; open.className = 'button small';
    open.textContent = 'Open GitHub Releases';
    open.onclick = () => { invoke('open_link', { url: updateState.releaseUrl }).catch(toast); };
    actions.append(open);
  }
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'icon-button tiny update-banner-close';
  dismiss.setAttribute('aria-label', 'Dismiss update notice');
  dismiss.title = 'Ignore for now (shows again next time you open Spelt)';
  dismiss.append(icon('close'));
  dismiss.onclick = () => {
    updateState.autoInstallAfterDownload = false;
    updateState.dismissedVersion = updateState.version;
    renderUpdateBanner();
  };
  banner.append(text, actions, dismiss);
  banner.hidden = false;
}
async function checkForUpdates({ quiet = false } = {}) {
  if (!window.__TAURI__ || updateState.checking) return;
  if (quiet && !updateNotificationsEnabled()) return;
  updateState.checking = true;
  if (!quiet) {
    updateState.manualCheck = true;
    updateState.dismissedVersion = null;
    status('Checking for updates…');
  }
  try {
    const result = await invoke('check_for_update');
    if (result?.currentVersion) appVersion = result.currentVersion;
    if (result?.available && result.version) {
      updateState.available = true;
      updateState.version = result.version;
      updateState.downloaded = Boolean(result.downloaded);
      updateState.canSelfUpdate = Boolean(result.canSelfUpdate);
      updateState.releaseUrl = result.releaseUrl || updateState.releaseUrl;
      renderUpdateBanner();
      if (!quiet) status(`Spelt ${result.version} is available.`);
    } else {
      updateState.available = false;
      updateState.version = null;
      updateState.downloaded = false;
      updateState.manualCheck = false;
      updateState.autoInstallAfterDownload = false;
      renderUpdateBanner();
      if (!quiet) toast(`Spelt ${appVersion} is up to date.`);
    }
  } catch (error) {
    if (!quiet) toast(errorMessage(error) || 'Could not check for updates.');
  } finally {
    updateState.checking = false;
    if (!quiet && $('app-status')?.textContent === 'Checking for updates…') status('');
  }
}
async function downloadAvailableUpdate() {
  if (updateState.downloading || updateState.downloaded) return;
  updateState.downloading = true;
  updateState.progress = null;
  renderUpdateBanner();
  try {
    await invoke('download_update');
    updateState.downloaded = true;
  } catch (error) {
    toast(errorMessage(error) || 'Could not download update.');
  } finally {
    updateState.downloading = false;
    renderUpdateBanner();
  }
}
async function updateAndRestart() {
  if (updateState.downloaded) {
    await restartToUpdate();
    return;
  }
  updateState.autoInstallAfterDownload = true;
  await downloadAvailableUpdate();
  const shouldInstall = updateState.downloaded
    && updateState.autoInstallAfterDownload
    && updateState.dismissedVersion !== updateState.version;
  updateState.autoInstallAfterDownload = false;
  if (shouldInstall) {
    await restartToUpdate();
  }
}
async function restartToUpdate() {
  try {
    const started = await invoke('install_update');
    if (!started) toast('Close open dialogs or finish saving before restarting.');
  } catch (error) {
    toast(errorMessage(error) || 'Could not start update.');
  }
}
async function editClipboard(action) {
  if (focusedPane === 'companion') { if (action === 'copy') return navigator.clipboard.writeText(window.getSelection()?.toString() || ''); if (action === 'select-all') { const range=document.createRange(); range.selectNodeContents($('companion-preview')); window.getSelection().removeAllRanges(); window.getSelection().addRange(range); } return; }
  if (!current.active) return;
  if (documentMode === 'source') {
    if (virtualSource) {
      const owner = current, snapshot = current.content, { anchor, head } = virtualSource.selection;
      const from = Math.min(anchor, head), to = Math.max(anchor, head);
      focusSource();
      if (action === 'select-all') { virtualSource.setSelection(0, snapshot.length); return; }
      if (action === 'copy' || action === 'cut') await navigator.clipboard.writeText(snapshot.slice(from, to));
      const insert = action === 'paste' ? await navigator.clipboard.readText() : '';
      if ((action === 'cut' || action === 'paste') && owner === current && snapshot === current.content)
        replaceSourceText(from, to, insert);
      return;
    }
    const input = $('document-source'); input.focus();
    if (action === 'select-all') { input.select(); return; }
    const { selectionStart: from, selectionEnd: to } = input;
    editor?.setSourceSelection?.(sourceCaret(input));
    const owner = current, snapshot = input.value;
    if (action === 'copy' || action === 'cut') {
      await navigator.clipboard.writeText(snapshot.slice(from, to));
      if (action === 'cut' && owner === current && snapshot === input.value && documentMode === 'source' && documentWritable() && !input.readOnly) { input.setRangeText('', from, to, 'end'); input.dispatchEvent(new InputEvent('input', { inputType: 'deleteByCut' })); }
    } else if (action === 'paste' && !input.readOnly) {
      const text = await navigator.clipboard.readText();
      if (owner !== current || snapshot !== input.value || !documentWritable() || documentMode !== 'source') return;
      if (!sourceInsertionAllowed(snapshot, from, to, text)) return;
      input.setRangeText(text, from, to, 'end'); input.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste' }));
    }
    return;
  }
  if ((action === 'cut' || action === 'paste') && editor?.previewTarget?.()) return;
  editor?.focus();
  if (action === 'select-all') { editor?.selectAll(); return; }
  if (action === 'paste') {
    if (!editor || !documentWritable() || documentMode !== 'edit') return;
    const owner = current, mounted = editor, buffer = documentBuffer(owner);
    mounted.captureSelection();
    const selection = mounted.getSelection(), clipboard = navigator.clipboard;
    const clipboardData = new DataTransfer();
    let text;
    if (mounted.context()?.table && typeof clipboard.read === 'function') {
      try {
        const [item] = await clipboard.read();
        if (item) {
          const read = async type => item.types.includes(type) ? (await item.getType(type)).text() : '';
          text = await read('text/plain');
          const tsv = await read('text/tab-separated-values');
          const html = await read('text/html');
          if (tsv) clipboardData.setData('text/tab-separated-values', tsv);
          if (/<table[\s>]/i.test(html)) clipboardData.setData('text/html', html);
        }
      } catch {}
    }
    if (text === undefined) text = await clipboard.readText();
    if (owner !== current || mounted !== editor || buffer !== documentBuffer(owner) || !documentWritable() || documentMode !== 'edit') return;
    if (mounted.previewTarget?.()) return;
    const live = mounted.getSelection();
    if (live.anchor !== selection.anchor || live.head !== selection.head) return;
    const surface = $('preview').querySelector('.ProseMirror');
    if (!surface || !text && !clipboardData.types.length) return;
    mounted.focus();
    if (text) clipboardData.setData('text/plain', text);
    surface.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  } else document.execCommand(action);
}
function openReplace() { if (focusedPane === 'companion') return openCompanionFind(); if (!current.active) return; openFind(); findMachine.send('REPLACE'); $('replace-bar').hidden = false; syncDocumentChrome(); syncDocumentMode(); syncFindMachine(); }
function findReplaceAllowed() {
  return !$('replace-bar').hidden && documentWritable() && documentMode !== 'reading' && Boolean(editor || documentLimited);
}
function syncFindReplaceControls() {
  const disabled = !findReplaceAllowed() || !activeFindMatch();
  $('replace-one').disabled = $('replace-all').disabled = disabled;
}
function replaceMatches(all) {
  if (!findReplaceAllowed() || findQueryTimer) return;
  const request = findRequest(), { owner, query, regex } = request;
  const replacement = $('replace-input').value;
  if (!query) return;
  clearTimeout(findRefreshTimer);
  const stillReplacing = version => version === findVersion && findRequestIsCurrent(request) && findReplaceAllowed();
  let next;
  if (all && regex) {
    let pattern; try { pattern = documentSearchPattern(request); } catch { updateFind(); return; }
    cancelFindSearch();
    const source = owner.content, version = findVersion;
    clearHighlights();
    $('find-result').textContent = 'Replacing…';
    syncFindMachine();
    return regexSearch.run({ source, pattern: pattern.source, flags: pattern.flags, replacement }).then(result => {
      if (!result || version !== findVersion || !findRequestIsCurrent(request)) return;
      if (!findReplaceAllowed()) return updateFind(findIndex, { reveal: false });
      if (result.error) { $('find-result').textContent = result.error; syncFindMachine(); return; }
      replaceFindContent(result.content); syncDocumentMode(); updateFind();
    });
  }
  if (findRequestIsCurrent(findPending?.request)) {
    const version = findVersion;
    return findPending.promise.then(found => {
      if (found && stillReplacing(version) && $('replace-input').value === replacement) replaceMatches(all);
    });
  }
  if (all) { try { next = owner.content.replace(documentSearchPattern(request), () => replacement); } catch { updateFind(); return; } }
  else {
    if (!findRequestIsCurrent(findResultsFor)) {
      const refreshed = updateFind();
      if (refreshed instanceof Promise) {
        const version = findVersion;
        return refreshed.then(() => {
          if (stillReplacing(version) && activeFindMatch() && $('replace-input').value === replacement) replaceMatches(false);
        });
      }
    }
    const match = activeFindMatch(); if (!match) return;
    if (documentMode === 'source' && (!editor || virtualSource)) {
      replaceSourceText(match.from, match.to, replacement); syncDocumentMode(); updateFind(); return;
    }
    next = current.content.slice(0, match.from) + replacement + current.content.slice(match.to);
  }
  replaceFindContent(next); syncDocumentMode(); updateFind();
}
function jumpToSource(offset, end = offset) {
  if (documentMode === 'source') {
    const input = $('document-source');
    focusSource();
    revealSourceRange(input, { from: offset, to: end });
  }
  else editor?.selectRange(offset, end);
}
// Standalone exports render math and diagrams with the same local assets as
// the preview, but never by scraping preview DOM. Native returns the exact job
// list; each asset is validated again before it is written into the file.
async function exportDocumentHtml(documentId, content) {
  // Freeze both representations before any await. The native document and
  // Mermaid requests can take time; a theme switch in between must not mix
  // palettes inside one exported file.
  const theme = exportThemeSnapshot();
  const mermaidTheme = { variables: mermaidThemeVariables(), css: mermaidThemeCSS() };
  const plan = await invoke('prepare_html_export', { documentId, content });
  const jobs = Array.isArray(plan?.jobs) ? plan.jobs : [];
  const limit = Number.isInteger(plan?.maxAssets) ? Math.max(0, plan.maxAssets) : jobs.length;
  const assets = [];
  let katex = null;
  if (jobs.slice(0, limit).some(job => job.kind === 'math')) {
    try { katex = await loadKatex(); } catch { katex = null; }
  }
  for (const job of jobs.slice(0, limit)) {
    if (job.kind === 'math') {
      let html = null;
      if (katex) {
        try {
          if (job.block) {
            const host = document.createElement('div');
            host.className = 'katex-block math-block';
            katex.render(job.source, host, { displayMode: true, throwOnError: false });
            html = host.outerHTML;
          } else {
            html = katex.renderToString(job.source, { displayMode: job.display === true, throwOnError: false });
          }
        } catch { html = null; }
      }
      assets.push(html ? { id: job.id, kind: 'math', html } : { id: job.id, kind: 'math' });
    } else if (job.kind === 'diagram') {
      let svg = null;
      try {
        const { result } = await requestMermaidRender(job.source, undefined, 'export', mermaidTheme);
        if (result?.ok === true && result.sanitized === true && typeof result.svg === 'string' && result.svg) svg = result.svg;
      } catch { svg = null; }
      assets.push(svg ? { id: job.id, kind: 'diagram', svg } : { id: job.id, kind: 'diagram' });
    }
  }
  const path = await invoke('export_html', {
    documentId,
    content,
    assets,
    theme
  });
  if (path) status(`Exported to ${path}`);
}

function runAppAction(action) {
  closeAllMenus(true);
  if (focusedPane === 'companion') { if (action === 'find') return openCompanionFind(); if (action === 'close') return closeReadingCompanion(); if (['undo','redo','cut','paste','replace','rename','duplicate','save','save-as'].includes(action)) return; }
  const actions = {
    open: openEntry, folder: openFolderEntry, new: () => newDocument(), home: goHome,
    'new-window': () => invoke('new_window'), 'move-window': () => enqueue(moveDocumentToNewWindow), companion: () => showReadingCompanion(), recovery: reviewRecovery, commands: openCommands, save: () => requestSave(), 'save-as': () => requestSave(true), close: closeDocument, quit: requestQuit,
    undo: () => { undoRedo(); syncDocumentMode(); }, redo: () => { undoRedo(true); syncDocumentMode(); },
    cut: () => editClipboard('cut'), copy: () => editClipboard('copy'), paste: () => editClipboard('paste'), 'select-all': () => editClipboard('select-all'),
    find: openFind, 'folder-search': openFolderSearch, replace: openReplace, files: () => toggleDock('files'), outline: () => toggleDock('outline'),
    lab: () => openLab(),
    reading: () => setDocumentMode(documentMode === 'reading' ? 'edit' : 'reading'), focus: toggleFocus, fullscreen: () => invoke('toggle_fullscreen'),
    'zoom-in': () => zoomWindow(.1), 'zoom-out': () => zoomWindow(-.1), 'zoom-reset': () => zoomWindow(0, true),
    back: () => navigateDocumentHistory(-1), forward: () => navigateDocumentHistory(1),
    versions: showVersions, 'last-edit': goToLastEdit, 'check-links': checkLinks,
    heading: () => openCommands('headings'), line: goToLine,
    top: () => { const scroller = (focusedPane === 'companion' ? $('companion-scroll') : documentMode === 'source' ? sourceScroller() : $('reader-scroll')); scroller.scrollTop = 0; }, bottom: () => { const scroller = (focusedPane === 'companion' ? $('companion-scroll') : documentMode === 'source' ? sourceScroller() : $('reader-scroll')); scroller.scrollTop = scroller.scrollHeight; },
    shortcuts: () => showHelp(true), about: () => showHelp(),
    'check-updates': () => checkForUpdates({ quiet: false }),
    documentation: () => invoke('open_link', { url: 'https://github.com/Ray726-I/spelt#readme' }),
    issue: () => invoke('open_link', { url: 'https://github.com/Ray726-I/spelt/issues' }),
    'copy-path': () => navigator.clipboard.writeText(current.path).then(() => status('Document path copied')),
    reveal: () => invoke('reveal_document', { documentId: current.documentId }), rename: renameDocument,
    duplicate: () => { const entry = workspaceEntry(current.path); if (entry) return enqueue(() => performTreeOperation('duplicate', entry)); return enqueue(async () => { const path = await invoke('duplicate_document', { documentId: current.documentId, content: current.content }); if (path) status(`Duplicated to ${path}`); }); },
    html: () => {
      const owner = focusedDocument();
      if (!owner.active || !owner.documentId) return;
      const { documentId, content } = owner;
      return enqueue(() => exportDocumentHtml(documentId, content));
    },
    'source-snapshot': () => openSourceSnapshot(),
    pdf: printDocument
  };
  try { Promise.resolve(actions[action]?.()).catch(toast); } catch (error) { toast(error); }
}
function closeDocument() {
  if (focusedPane === 'companion') return closeReadingCompanion();
  if (current.documentId) return enqueue(() => closeWorkspaceDocument());
  return enqueue(async () => {
    if (!current.active || !(await allowDiscard())) return false;
    try {
      setTransitionLocked(true); await invoke('new_document'); ++renderGeneration; previewSnapshot = null;
      if (companionDocument === current) closeReadingCompanion();
      current = { path: null, name: 'Untitled.md', content: '', saved: '', active: false };
      documentLimited = false; previewSnapshot = null;
      $('find-bar').hidden = true; $('replace-bar').hidden = true; syncFindMachine();
      editor?.destroy(); editor = null; editorDocument = null; editorPath = null; resetDocumentPresentation(); setLineEnding(null);
      if (activeFolder) {
        await renderPreview();
        showDocument(); await refreshEditorSurface();
        ($('folder-items').querySelector('.folder-entry') || $('folder-new'))?.focus({ preventScroll: true });
      } else showWelcome();
      syncDocumentMode(); status(''); return true;
    } finally { setTransitionLocked(false); }
  });
}
async function renameDocument() {
  if (!current.path) return;
  const entry = workspaceEntry(current.path);
  if (entry) { dockTab = 'files'; dockVisible = true; expandParentsOf(entry.path); renderFolderEntries(); return editTreeName('rename', entry); }
  const owner = current, name = await editValue({ title: 'Rename document', value: current.name });
  if (name === null || name === current.name || owner !== current) return;
  return enqueue(async () => {
    if (owner !== current) return;
    const oldPath = current.path;
    const saved = await invoke('rename_document', { documentId: current.documentId, name });
    if (!saved?.path) return;
    await applyTreeResult({
      oldPath, path: saved.path, directory: false,
      documents: [{ documentId: current.documentId, path: saved.path, name: saved.name || basename(saved.path) }]
    });
    editorPath = current.path; editor?.refreshMedia();
    if (activeFolder) { const listing = await invoke('open_folder', { path: activeFolder.path }); if (!listing || !Array.isArray(listing.entries)) throw new Error('The folder could not be read.'); folderEntries = listing.entries; renderFolderEntries(); syncFolderSelection(); }
    status('Document renamed');
  });
}
function initializeChrome() {
  for (const id of ['file', 'edit', 'view', 'go', 'help']) setupMenu('menu-' + id + '-button', id === 'file' ? 'open-menu' : id === 'view' ? 'application-view-menu' : id + '-menu');
  setupMenu('document-mode-button', 'document-mode-menu'); setupMenu('document-more-button', 'document-more-menu');
  $('lock-document').onclick = toggleDocumentReadOnly;
  document.querySelectorAll('button[data-document-mode]').forEach(button => button.onclick = () => setDocumentMode(button.dataset.documentMode));
  document.querySelectorAll('[data-app-action]').forEach(button => button.onclick = () => runAppAction(button.dataset.appAction));
  $('open-recent-button').onclick = event => { event.stopPropagation(); openRecentMenu('menu'); };
  const recentGroup = $('open-recent-button').parentElement;
  recentGroup.addEventListener('pointerenter', event => { if (event.pointerType !== 'touch') openRecentMenu(false); });
  recentGroup.addEventListener('pointerleave', () => { recentMenuCloseTimer = setTimeout(closeRecentMenu, 160); });
  $('open-menu').addEventListener('pointerover', event => { if (event.target.closest('.menu-item') && !recentGroup.contains(event.target)) closeRecentMenu(); });
  $('open-menu').addEventListener('focusin', event => { if (!recentGroup.contains(event.target)) closeRecentMenu(); });
  $('open-menu').addEventListener('scroll', positionRecentMenu);
  window.addEventListener('resize', positionRecentMenu);
  $('open-recent-button').onkeydown = event => { if (event.key === 'ArrowRight') { event.stopPropagation(); event.preventDefault(); openRecentMenu(); } };
  $('open-recent-menu').onkeydown = event => {
    event.stopPropagation();
    const buttons = [...$('open-recent-menu').querySelectorAll('button')], index = buttons.indexOf(document.activeElement);
    if (event.key === 'ArrowLeft' || event.key === 'Escape') { event.preventDefault(); closeRecentMenu(); $('open-recent-button').focus(); }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); const step = event.key === 'ArrowDown' ? 1 : -1; const start = index < 0 ? (step > 0 ? -1 : 0) : index; buttons[(start + step + buttons.length) % buttons.length]?.focus(); }
    else if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); buttons[event.key === 'Home' ? 0 : buttons.length - 1]?.focus(); }
    else if (event.key === 'Tab') { closeAllMenus(); $('menu-file-button').focus({ preventScroll: true }); }
  };
  const triggers = [...document.querySelectorAll('.menubar-button')];
  $('app-menubar').addEventListener('keydown', event => {
    if (!['ArrowRight', 'ArrowLeft'].includes(event.key) || event.defaultPrevented || event.target.closest('#open-recent-menu')) return;
    event.preventDefault(); const currentGroup = event.target.closest('.app-menu-group'), index = triggers.indexOf(currentGroup?.querySelector('.menubar-button'));
    const next = triggers[(index + (event.key === 'ArrowRight' ? 1 : -1) + triggers.length) % triggers.length];
    const open = currentGroup && !currentGroup.querySelector('.menu').hidden;
    closeAllMenus(); next.focus(); if (open) next.click();
  });
  $('app-menubar').addEventListener('pointerover', event => { const next = event.target.closest('.menubar-button'); if (next && next.getAttribute('aria-expanded') !== 'true' && triggers.some(button => button.getAttribute('aria-expanded') === 'true')) next.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })); });
  let sourceBeforeInput = null, sourceInputType = 'insertText';
  const syncSourceSelection = () => {
    if (documentMode !== 'source' || !editor) return null;
    const input = $('document-source');
    const selection = sourceCaret(input);
    editor.setSourceSelection?.(selection);
    return selection;
  };
  const sourceInput = $('document-source');
  sourceInput.addEventListener('compositionstart', () => {
    sourceComposition = { owner: current, before: sourceCaret(sourceInput) };
  });
  sourceInput.addEventListener('compositionend', () => {
    const ended = sourceComposition;
    flushSourceComposition();
    queueMicrotask(() => { if (sourceComposition === ended) sourceComposition = null; });
  });
  sourceInput.addEventListener('focusout', () => {
    flushSourceComposition();
    sourceComposition = null;
  });
  sourceInput.addEventListener('paste', event => {
    const text = event.clipboardData?.getData('text/plain');
    if (event.cancelable && text && !sourceInsertionAllowed(documentBuffer(current), sourceInput.selectionStart, sourceInput.selectionEnd, text)) {
      event.preventDefault();
    }
  });
  sourceInput.addEventListener('beforeinput', event => {
    sourceInputType = event.inputType || 'insertText';
    const insert = event.data ?? event.dataTransfer?.getData('text/plain') ??
      (sourceInputType === 'insertLineBreak' || sourceInputType === 'insertParagraph' ? '\n' : null);
    const buffer = documentBuffer(current);
    // A bounded edit far below the byte ceiling needs no fallback selection snapshot.
    if (!editor && insert != null && (buffer.length + insert.length) * 3 <= FolioDocumentBudget.limit) {
      sourceBeforeInput = null;
      return;
    }
    sourceBeforeInput = sourceCaret(sourceInput);
    if (event.cancelable && insert != null && !sourceInsertionAllowed(buffer,
      Math.min(sourceBeforeInput.anchor, sourceBeforeInput.head), Math.max(sourceBeforeInput.anchor, sourceBeforeInput.head), insert)) {
      event.preventDefault();
      sourceBeforeInput = null;
      return;
    }
    editor?.setSourceSelection?.(sourceBeforeInput);
  });
  sourceInput.addEventListener('input', event => {
    const before = sourceBeforeInput;
    const typing = ['insertText', 'insertCompositionText', 'deleteContentBackward', 'deleteContentForward'].includes(event.inputType || sourceInputType);
    sourceBeforeInput = null;
    sourceInputType = 'insertText';
    if (!documentWritable() || documentMode !== 'source') { sourceInput.value = current.content; return; }
    const composition = sourceComposition?.owner === current ? sourceComposition : null;
    applySourceInput(sourceInput, typing, before || composition?.before, composition);
  });
  // Native selection changes cover keyboard navigation, pointer drags and
  // programmatic selection. beforeinput records the exact pre-edit selection.
  sourceInput.addEventListener('select', syncSourceSelection);
  sourceInput.addEventListener('selectionchange', syncSourceSelection);
  sourceInput.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (editor && (event.ctrlKey || event.metaKey) && ['z', 'y'].includes(event.key.toLowerCase())) { event.preventDefault(); undoRedo(event.key.toLowerCase() === 'y' || event.shiftKey); syncDocumentMode(); }
  });
  $('replace-one').onclick = () => replaceMatches(false); $('replace-all').onclick = () => replaceMatches(true);
  $('help-close').onclick = () => $('help-dialog').close();
  const themeSelect = $('preference-theme');
  for (const theme of availableThemes()) { const option = document.createElement('option'); option.value = theme.id; option.textContent = theme.label; themeSelect.append(option); }
  initializePreferencesPanel();
  applyDocumentPreferences(); syncDocumentMode();
}
