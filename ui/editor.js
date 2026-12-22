'use strict';
// Shell adapter. The engines live in the locally bundled editor/ modules.
let editor = null, editorDocument = null, editorPath = null, outlineTimer, documentLimited = false;
let outlineRevision = 0, outlineRenderedRevision = -1, outlineRenderedSourceMode = null;
// Larger files stay in Source to skip the rich editor's full parse.
const MAX_AUTOMATIC_RICH_BLOCKS = 5000;
const MAX_RICH_LENGTH = 2 * 1024 * 1024;
let previewLimitSource = null;
const richByteEncoder = new TextEncoder();
function overRichByteLimit(content) {
  const length = content.length;
  if (length > MAX_RICH_LENGTH) return true;
  if (length * 3 <= MAX_RICH_LENGTH) return false;
  const text = typeof content === 'string' ? content : content.toString();
  return richByteEncoder.encode(text).length > MAX_RICH_LENGTH;
}
function syncPreviewRetry(content) {
  if (typeof content !== 'string') {
    const tooLarge = content.length > MAX_RICH_LENGTH ||
      (content.length * 3 > MAX_RICH_LENGTH && overRichByteLimit(content));
    const sameAsLimit = previewLimitSource !== null && content.length === previewLimitSource.length && content.toString() === previewLimitSource;
    $('retry-preview').disabled = sameAsLimit || tooLarge;
    return;
  }
  $('retry-preview').disabled = content === previewLimitSource || overRichByteLimit(content);
}
// Temporary protection while a queued open replaces the active document. This
// is separate from the user's persistent Lock; it starts before native
// open_document and ends after the replacement editor has mounted (or failed).
let transitionLocked = false;
function setTransitionLocked(next) {
  if (transitionLocked === Boolean(next)) return;
  if (next && !transitionLocked) finishEditorComposition();
  transitionLocked = Boolean(next);
  if (transitionLocked) cancelPrintPreparation();
  editor?.setTransitionLocked(transitionLocked);
  if (typeof current !== 'undefined') syncDocumentMode();
}
function finishEditorComposition() {
  if (typeof flushSourceComposition === 'function') flushSourceComposition();
  editor?.finishComposition?.();
}
function closeEditorPopups() {
  finishEditorComposition();
  editor?.closePopups?.();
}
function changeContent(content) {
  if (editor) { editor.replaceContent(content); return; }
  if (content === current.content) return;
  if (!FolioDocumentBudget.allows(content)) { toast(FolioDocumentBudget.message); return; }
  publishFallbackContent(content);
}
function publishFallbackContent(content) {
  noteEdit(sourceCaret($('document-source')).head);
  setDocumentBuffer(current, content);
  documentEdited(); previewSnapshot = null; updateTitle(); scheduleStats();
  if (documentLimited) {
    if (typeof content === 'string' || content.length <= MAX_RICH_LENGTH) syncPreviewRetry(content);
    else $('retry-preview').disabled = true;
    scheduleEditorOutline(); scheduleFindRefresh();
  }
}
function undoRedo(redo = false) {
  if (editor) {
    const changed = editor.undo(redo);
    if (changed && virtualSource) syncDocumentMode();
    return changed;
  }
  if (!documentLimited || documentMode !== 'source' || !documentWritable()) return false;
  if (virtualSource) return virtualSource.history(redo);
  focusSource();
  return document.execCommand(redo ? 'redo' : 'undo');
}
function editorPresentation(_show, _locked, fallback) {
  // One editing surface: the document is always the formatted editor.
  mode = 'read'; root.dataset.mode = mode;
  if (!documentLimited) $('editor-notice').hidden = !fallback;

}
// Kept for blocks whose exact byte range the ledger cannot prove. Atoms with a
// provable range open their own in-place editor instead of reaching this.
function revealSourceForEdit(from) {
  setDocumentMode('source');
  if (documentMode !== 'source') return;
  if (Number.isInteger(from)) jumpToSource(from);
  toast('Edit this block directly in Markdown source.');
}
function openSourceSnapshot() {
  if (!current.active || $('source-dialog').open) return;
  // Without a mounted editor (over-limit documents) the snapshot still shows
  // the canonical buffer, so the exact bytes stay copyable.
  closeAllMenus();
  editor?.captureSelection?.();
  $('source-snapshot-text').value = editor ? editor.getText() : current.content;
  $('source-snapshot-status').textContent = 'Exact Markdown at the time this snapshot was opened. Unsaved changes are included.';
  $('source-dialog').showModal(); $('source-snapshot-text').focus();
  $('source-snapshot-text').setSelectionRange(0, 0); $('source-snapshot-text').scrollTop = 0;
}
function scheduleEditorOutline() { clearTimeout(outlineTimer); outlineTimer = setTimeout(refreshEditorOutline, 500); }
// Outline entries point at the heading's line start. Placing the caret there
// inserts text before the `#` markers and silently demotes the heading to a
// paragraph. Land on the first visible character through any list/quote prefix
// instead; Setext headings already start at their text.
function headingCaretOffset(offset) {
  const end = current.content.indexOf('\n', offset);
  const line = current.content.slice(offset, end < 0 ? current.content.length : end);
  const match = /^(?:[ \t]*>[ \t]?)*[ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(#{1,6})(?:[ \t]+|$)/.exec(line);
  return match ? offset + match[0].length : offset;
}
function headingSlug(text) {
  // Comrak keeps letters, marks, numbers, connector punctuation, ASCII spaces,
  // and hyphens. Only ASCII space becomes a hyphen.
  return String(text).toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replace(/ /g, '-');
}
function lineStartsFor(text) {
  const starts = [0];
  for (let index = 0; index < text.length; index++) if (text[index] === '\n') starts.push(index + 1);
  return starts;
}
function refreshEditorOutline(force = false, background = !force) {
  if (!force && focusedPane === 'companion') { refreshCompanionOutline(); return; }
  if ((!editor && !documentLimited) || !current.active) return;
  if (!force && $('outline').hidden && !(dockVisible && dockTab === 'outline')) return;
  const sourceMode = documentLimited || editor.isSource?.();
  const source = current.content, owner = current;
  if (sourceMode && background) {
    const limited = documentLimited, mounted = editor;
    return (limited ? limitedOutlineWorker : sourceHeadingWorker).run(source).then(headings => {
      if (headings && owner === current && source === current.content && editor === mounted &&
          (limited ? documentLimited : editor?.isSource?.()) && focusedPane !== 'companion') {
        applyEditorOutline(headings, true);
      }
    });
  }
  const headings = documentLimited ? sourceOutline(source) : (!sourceMode && editor.getHeadings?.()) || window.FolioEditor.headings(source);
  applyEditorOutline(headings, sourceMode);
}
function createEditorOutlineEntry(key) {
  const button = document.createElement('button'); button.className = 'outline-link'; button.tabIndex = -1;
  const entry = { button, key };
  button.onclick = () => {
    rememberPlace();
    const caret = headingCaretOffset(entry.offset);
    if (documentMode === 'source') { jumpToSource(caret); setActiveOutline(outlineEntries.indexOf(entry), { instant: true }); return; }
    // Claim the highlight first so rapid scroll events from this jump do
    // not repaint it, then place the heading on the spy line the follower
    // reads. Same offset both sides means the follower converges on the
    // clicked heading instead of the one above it. Instant: a jump must
    // land, never animate past intermediate headings.
    suppressOutlineFollow(600);
    editor.selectRange(caret);
    const index = outlineEntries.indexOf(entry);
    setActiveOutline(index, { instant: true });
    const target = entry.element;
    if (target?.isConnected) {
      const reader = $('reader-scroll');
      const behavior = reader.style.scrollBehavior; reader.style.scrollBehavior = 'auto';
      reader.scrollTop += target.getBoundingClientRect().top - reader.getBoundingClientRect().top - OUTLINE_SPY_OFFSET;
      reader.style.scrollBehavior = behavior;
    }
  };
  return entry;
}
function outlineDomStale() {
  const first = $('outline-items').firstElementChild;
  return outlineEntries.length ? first !== outlineEntries[0].row : Boolean(first && !first.classList.contains('sidebar-empty'));
}
function applyEditorOutline(headings, sourceMode) {
  $('outline').hidden = !headings.length || !dockVisible || dockTab !== 'outline'; $('outline-divider').hidden = $('outline').hidden;
  const previousEntries = outlineEntries;
  const previousByKey = new Map((outlineStateDocument === current ? previousEntries : []).filter(entry => entry.key).map(entry => [entry.key, entry]));
  const previousActive = previousEntries[outlineActiveIndex];
  const nextEntries = [];
  let treeChanged = headings.length !== previousEntries.length;
  let lineStarts;
  const reuseTargets = !sourceMode && outlineStateDocument === current && headings.length === previousEntries.length &&
    headings.every((heading, index) => !heading.raw && heading.key === previousEntries[index].key &&
      heading.level === previousEntries[index].level && previousEntries[index].element?.isConnected);
  const elements = sourceMode || reuseTargets ? [] : $('preview').querySelectorAll('h1,h2,h3,h4,h5,h6');
  const seenIds = new Set(), nextSuffix = new Map();
  let cursor = 0;
  for (const heading of headings) {
    let element = reuseTargets ? previousEntries[nextEntries.length].element : null;
    while (cursor < elements.length) {
      const candidate = elements[cursor];
      const extension = candidate.closest('.extension-preview');
      if (heading.raw && !extension) break;
      cursor++;
      if (!heading.raw && extension) continue;
      if (extension) {
        const pos = candidate.dataset?.sourcepos;
        if (!lineStarts) lineStarts = lineStartsFor(current.content);
        const offset = pos ? lineStarts[Math.max(0, Number.parseInt(pos, 10) - 1)] : undefined;
        if (candidate.dataset.folioOutlineRevision !== String(outlineRevision) || offset !== heading.offset) continue;
      }
      if (Number(candidate.tagName.slice(1)) === heading.level) { element = candidate; break; }
    }
    const semantic = heading.semantic ?? heading.text.replace(/\$([^$\n]+)\$/g, '$1').replace(/[*_`~]/g, '');
    const text = element && element.closest('.extension-preview') ? (element.textContent.trim() || semantic) : semantic;
    let id = element?.closest('.extension-preview') ? element.id : '';
    if (!id) {
      const base = `doc-${headingSlug(text)}`;
      let suffix = nextSuffix.get(base) || 0;
      id = suffix ? `${base}-${suffix}` : base;
      while (seenIds.has(id)) id = `${base}-${++suffix}`;
      nextSuffix.set(base, suffix + 1);
    }
    seenIds.add(id);
    const key = heading.key || 'source:' + id;
    let entry = previousByKey.get(key);
    if (!entry) {
      entry = createEditorOutlineEntry(key);
      treeChanged = true;
    }
    if (entry !== previousEntries[nextEntries.length] || entry.level !== heading.level) treeChanged = true;
    if (entry.text !== text) {
      entry.button.textContent = text; entry.button.title = text;
      if (entry.toggle) entry.toggle.setAttribute('aria-label', (outlineCollapsed.has(entry.key || id) ? 'Expand ' : 'Collapse ') + text);
    }
    if (entry.level !== heading.level) {
      entry.button.dataset.level = heading.level;
    }
    Object.assign(entry, { id, element, offset: heading.offset, level: heading.level, text, lineNumber: heading.lineNumber });
    nextEntries.push(entry);
  }
  outlineEntries = nextEntries;
  outlineActiveIndex = previousActive ? outlineEntries.indexOf(previousActive) : -1;
  $('outline-count').textContent = outlineEntries.length ? `${outlineEntries.length} ${outlineEntries.length === 1 ? 'section' : 'sections'}` : 'No headings';
  // The companion reuses this list for its own buttons, and the dock can show
  // the panel without rebuilding it: if the live DOM is not our rows, rebuild
  // even when the heading data itself did not change.
  const domStale = outlineDomStale();
  if (treeChanged || outlineStateDocument !== current || domStale) buildOutlineTree(previousEntries);
  if (outlineStateDocument === current) {
    outlineRenderedRevision = outlineRevision;
    outlineRenderedSourceMode = Boolean(sourceMode);
  }
  if (!outlineEntries.length && !$('outline-items').querySelector('.sidebar-empty')) { const empty = document.createElement('p'); empty.className = 'sidebar-empty'; empty.textContent = 'Add a heading to build the outline.'; $('outline-items').append(empty); }
  // A document without headings keeps the panel collapsed by design. Keep the
  // rail's pressed/disabled state honest so it never looks open while hidden.
  const outlineTab = document.querySelector('[data-dock-tab="outline"]');
  if (outlineTab) {
    const available = Boolean(current.active && outlineEntries.length);
    outlineTab.disabled = !available;
    outlineTab.setAttribute('aria-pressed', String(available && dockVisible && dockTab === 'outline' && !$('outline').hidden));
    outlineTab.title = available ? 'Outline — click again to close' : 'Outline — add a heading first';
    syncDockIndicator();
  }
  const activeAtRefresh = outlineActiveIndex;
  requestAnimationFrame(() => { if (outlineActiveIndex === activeAtRefresh) updateActiveOutline(); });
}

// A single in-place value editor backed by the existing action dialog. Used
// for link and image destinations so they no longer require switching the
// document to a Markdown presentation.
function editValue({ title, value, placeholder = '', validateUrl }) {
  const dialog = $('editor-action-dialog'), form = $('editor-action-form');
  const textarea = $('editor-action-value'), url = $('editor-action-url'), openButton = $('editor-action-open');
  if (dialog.open) { (url.hidden ? textarea : url).focus(); return Promise.resolve(null); }
  const input = validateUrl ? url : textarea;
  textarea.disabled = textarea.hidden = input !== textarea;
  url.disabled = url.hidden = input !== url;
  $('editor-action-title').textContent = title || 'Edit';
  input.value = value || '';
  input.placeholder = placeholder;
  input.setCustomValidity('');
  openButton.hidden = true;
  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return; settled = true;
      form.removeEventListener('submit', onSubmit); dialog.removeEventListener('cancel', onCancel);
      dialog.removeEventListener('close', onClose); $('editor-action-cancel').removeEventListener('click', onCancelClick);
      input.removeEventListener('input', onInput);
      if (dialog.open) dialog.close();
      resolve(result);
    };
    const onInput = () => input.setCustomValidity('');
    const onSubmit = event => {
      event.preventDefault();
      const result = validateUrl ? input.value.trim() : input.value;
      if (validateUrl && !validateUrl(result)) {
        input.setCustomValidity('Enter a valid link URL or document path.');
        input.reportValidity();
        return;
      }
      finish(result);
    };
    const onCancel = event => { event.preventDefault(); finish(null); };
    const onCancelClick = () => finish(null);
    const onClose = () => { if (!dialog.open) finish(null); };
    form.addEventListener('submit', onSubmit); dialog.addEventListener('cancel', onCancel);
    input.addEventListener('input', onInput);
    $('editor-action-cancel').addEventListener('click', onCancelClick); dialog.addEventListener('close', onClose);
    dialog.showModal();
    input.focus(); input.select();
  });
}

function showSourceFallback(reason, failed = false) {
  documentLimited = true;
  const dense = reason === 'block-count';
  previewLimitSource = failed || dense ? null : current.content;
  $('retry-preview').textContent = dense ? 'Open formatted view' : 'Retry formatted view';
  editor?.destroy(); editor = null; editorDocument = current; editorPath = current.path;
  documentMode = 'source';
  if (current.view) delete current.view.editor;
  // Printed documents still have a selectable text projection. The textarea
  // is the sole on-screen projection and owns its native undo history.
  const printed = document.createElement('pre');
  printed.className = 'document-over-limit';
  $('preview').replaceChildren(printed);
  $('editor-notice').hidden = false;
  $('editor-notice-message').textContent = failed
    ? 'The formatted view could not load. You can still work in Source.'
    : dense ? 'This document has many blocks. Source mode keeps typing responsive.'
    : 'This file is too large or complex for the formatted view. You can still work in Source.';
  $('retry-preview').hidden = false;
  syncPreviewRetry(current.content);
  $('folder-empty').hidden = true;
  syncDocumentMode();
  const outlined = refreshEditorOutline(true, true);
  syncDocumentChrome();
  if (typeof renderNavigationDock === 'function') renderNavigationDock();
  previewMachine.send(failed ? 'FAIL' : 'FALLBACK', { reason });
  status('');
  return outlined;
}
function syncPrintSource() {
  const printed = $('preview').querySelector('pre.document-over-limit');
  if (printed) printed.textContent = current.content;
}
window.addEventListener('beforeprint', () => {
  if (document.body.dataset.printPane) return;
  // Source can start without a formatted view. Print CSS displays the
  // formatted projection, so prepare it from the current buffer on demand.
  if (editorDocument === current) void editor?.preparePrint();
  syncPrintSource();
});
function clearPrintProjection() {
  delete document.body.dataset.printPane;
  $('print-source-fallback')?.remove();
  if ($('app-status').textContent === 'Choose a PDF destination in the print dialog') status('');
}
window.addEventListener('afterprint', clearPrintProjection);

const PRINT_PREPARATION_TIMEOUT = 8000;
let printPreparation = null;
function cancelPrintPreparation() { printPreparation?.abort(); }
window.addEventListener('pagehide', cancelPrintPreparation);

async function printDocument() {
  if (printPreparation || document.body.dataset.printPane || transitionLocked || quitCloseState || windowCloseOwned) return;
  const pane = focusedPane, owner = focusedDocument();
  if (!owner.active) return;
  if (pane === 'main') finishEditorComposition();
  const { name, revision, path } = owner;
  const buffer = documentBuffer(owner);
  const theme = diagramThemeRevision, media = editorMediaRevision;
  const controller = new AbortController(), { signal } = controller;
  printPreparation = controller;
  const valid = () => !signal.aborted && !quitCloseState && !windowCloseOwned &&
    focusedPane === pane && (pane === 'companion' ? companionDocument : current) === owner &&
    owner.revision === revision && owner.path === path && documentBuffer(owner) === buffer &&
    diagramThemeRevision === theme && editorMediaRevision === media;
  const projection = $(pane === 'companion' ? 'companion-preview' : 'preview');
  const hasProjection = () => pane === 'companion'
    ? companionProjectedGeneration === companionGeneration && !projection.querySelector('[data-preview-limit]')
    : editorDocument === owner;
  const preparing = `Preparing PDF for ${name}…`;
  let timeout;
  status(preparing);
  try {
    const prepare = async () => {
      let widgets;
      if (pane === 'companion') await prepareCompanionPrint();
      else {
        syncPrintSource();
        if (editorDocument === owner && editor) {
          const activeEditor = editor;
          activeEditor.syncRich();
          // A Source projection registers raw widgets in a microtask.
          await Promise.resolve();
          if (!valid() || editor !== activeEditor) return false;
          widgets = await activeEditor.preparePrint();
        }
      }
      if (!valid() || !hasProjection()) return false;
      const images = await Promise.allSettled([...projection.querySelectorAll('img[src]')].map(image => image.decode?.()));
      return ![...(widgets || []), ...images].some(result => result.status === 'rejected') &&
        !projection.querySelector('.mermaid-error, .math-error, .katex-error, .image-widget:not(:has(img, button))');
    };
    const bounded = new Promise(resolve => {
      timeout = setTimeout(() => resolve(false), PRINT_PREPARATION_TIMEOUT);
      signal.addEventListener('abort', () => resolve(false), { once: true });
    });
    const ready = await Promise.race([prepare().catch(() => false), bounded]);
    clearTimeout(timeout);
    if (!valid()) return;
    if (!ready) {
      let dismiss;
      const result = await ask('PDF preparation incomplete',
        `Some content in “${name}” is still loading or could not be rendered. Print with available content and source fallbacks?`, [
          { label: 'Cancel', value: 'cancel' },
          { label: 'Print with fallbacks', value: 'print' }
        ], cancel => {
          if (dismiss) signal.removeEventListener('abort', dismiss);
          dismiss = cancel;
          if (cancel && !valid()) queueMicrotask(() => dismiss?.());
          else if (cancel) signal.addEventListener('abort', cancel, { once: true });
        });
      if (result !== 'print' || !valid()) return;
    }
    if (!hasProjection()) {
      const source = document.createElement('pre');
      source.id = 'print-source-fallback';
      source.className = 'document-over-limit';
      source.textContent = buffer.toString();
      $('document-view').querySelector('.document-body').append(source);
      document.body.dataset.printPane = 'source';
    } else document.body.dataset.printPane = pane;
    status('Choose a PDF destination in the print dialog');
    try { window.print(); }
    catch (error) { clearPrintProjection(); throw error; }
  } finally {
    clearTimeout(timeout);
    printPreparation = null;
    if ($('app-status').textContent === preparing) status('');
  }
}
$('retry-preview').onclick = () => enqueue(async () => {
  const owner = current;
  const anchor = documentViewportAnchor();
  const wasLocked = transitionLocked;
  setTransitionLocked(true);
  try {
    editorDocument = null;
    await mountUnifiedEditor({ allowDense: true });
  } finally { setTransitionLocked(wasLocked); }
  if (current !== owner || documentLimited) return;
  setDocumentMode(current.writable === false ? 'reading' : 'edit');
  restoreDocumentViewportAnchor(anchor);
});
const parkedEditors = new Map(), previewChecks = new WeakMap(), codeHighlightCache = new Map();
const MAX_PARKED_EDITORS = 8, MAX_PARKED_SOURCE_UNITS = 6 * 1024 * 1024;
let highlightQueue = [], highlightQueueUnits = 0, highlightBatchTimer = 0;
function flushCodeHighlights() {
  clearTimeout(highlightBatchTimer); highlightBatchTimer = 0;
  const batch = highlightQueue;
  highlightQueue = []; highlightQueueUnits = 0;
  if (!batch.length) return;
  const jobs = batch.map(item => item.job);
  const results = jobs.length === 1
    ? invoke('highlight_code', jobs[0]).then(result => [result])
    : invoke('highlight_code_batch', { jobs });
  results.then(items => {
    for (let index = 0; index < batch.length; index++) {
      const item = items?.[index];
      batch[index].resolve(typeof item === 'string' ? item : item?.html || '');
    }
  }, error => { for (const item of batch) item.reject(error); });
}
function queueCodeHighlight(job) {
  // UTF-8 may use up to three bytes per UTF-16 code unit. Stay within
  // the native byte budget without encoding a second copy of every job.
  if (highlightQueue.length >= 16 || highlightQueueUnits + job.code.length > 340 * 1024) flushCodeHighlights();
  return new Promise((resolve, reject) => {
    highlightQueue.push({ job, resolve, reject });
    highlightQueueUnits += job.code.length;
    if (!highlightBatchTimer) highlightBatchTimer = setTimeout(flushCodeHighlights, 0);
  });
}
let editorMediaRevision = 0;
function discardParkedEditor(owner, item) {
  item.editor.destroy();
  item.host.remove();
  parkedEditors.delete(owner);
}
function pruneParkedEditors() {
  let size = 0;
  for (const [owner, item] of parkedEditors) {
    if (documents.get(owner.documentId) !== owner) discardParkedEditor(owner, item);
    else size += item.editor.getBuffer().length;
  }
  for (const [owner, item] of parkedEditors) {
    if (parkedEditors.size <= MAX_PARKED_EDITORS && size <= MAX_PARKED_SOURCE_UNITS) break;
    size -= item.editor.getBuffer().length;
    discardParkedEditor(owner, item);
  }
}
function parkEditor() {
  if (!editor) return;
  const owner = editorDocument;
  if (!owner?.documentId || documents.get(owner.documentId) !== owner || documentLimited) {
    editor.destroy();
  } else {
    editor.suspend();
    const host = $('preview'), next = document.createElement('article');
    host.removeAttribute('id');
    host.inert = true;
    host.classList.add('parked-preview');
    host.hidden = false;
    next.id = 'preview';
    next.className = 'markdown document-preview';
    host.after(next);
    parkedEditors.set(owner, { editor, host, path: editorPath, theme: diagramThemeRevision, mediaRevision: editorMediaRevision });
    pruneParkedEditors();
  }
  editor = null;
}
function takeParkedEditor(owner) {
  const item = parkedEditors.get(owner);
  if (!item) return false;
  if (item.editor.getBuffer() !== documentBuffer(owner)) {
    discardParkedEditor(owner, item);
    return false;
  }
  parkedEditors.delete(owner);
  editor = item.editor; editorDocument = owner; editorPath = owner.path;
  documentLimited = false;
  $('editor-notice').hidden = true;
  $('preview').remove();
  item.host.id = 'preview';
  item.host.hidden = documentMode === 'source';
  item.host.inert = false;
  item.host.classList.remove('parked-preview');
  editor.resume();
  editor.setTransitionLocked(transitionLocked);
  if (item.path !== owner.path || item.theme !== diagramThemeRevision || item.mediaRevision !== editorMediaRevision) {
    editor.refreshMedia(item.mediaRevision !== editorMediaRevision && !remoteImages);
  }
  return true;
}
async function checkPreview(owner, content) {
  const cached = previewChecks.get(owner);
  if (cached?.content === content) return cached.result;
  const result = await invoke('preview_check', { content });
  if (owner.content === content) previewChecks.set(owner, { content, result });
  return result;
}

async function mountUnifiedEditor({ allowDense = false } = {}) {
  if (!current.active) {
    editor?.destroy(); editor = null; editorDocument = null; documentLimited = false;
    $('editor-notice').hidden = true;
    $('preview').replaceChildren();
    previewMachine.send('IDLE');
    return;
  }
  if (editorDocument === current && editor) {
    if (editor.getBuffer() !== documentBuffer(current)) editor.replaceContent(documentBuffer(current));
    if (editorPath !== current.path) { editorPath = current.path; editor.refreshMedia(); }
    previewMachine.sync('ready', { documentId: current.documentId || null, reason: null }, 'editor');
    return;
  }
  if (editorDocument === current && documentLimited) {
    syncDocumentMode();
    return;
  }
  const documentAtOpen = current, generation = ++renderGeneration;
  previewMachine.send('MOUNT', { documentId: documentAtOpen.documentId || null });
  parkEditor();
  outlineRevision = documentAtOpen.outlineRevision || 0;
  if (takeParkedEditor(documentAtOpen)) {
    syncDocumentMode();
    previewMachine.send('READY');
    $('folder-empty').hidden = true;
    const sourceMode = Boolean(documentLimited || editor.isSource?.());
    const expectedCount = outlineEntries.length ? `${outlineEntries.length} ${outlineEntries.length === 1 ? 'section' : 'sections'}` : 'No headings';
    const outlineCurrent = focusedPane !== 'companion' &&
      outlineStateDocument === documentAtOpen &&
      outlineRenderedRevision === outlineRevision &&
      outlineRenderedSourceMode === sourceMode &&
      !outlineDomStale() &&
      $('outline-count').textContent === expectedCount;
    if (!outlineCurrent) await refreshEditorOutline();
    return;
  }
  $('preview').replaceChildren();
  $('preview').classList.add('is-mounting');
  const finishMounting = () => $('preview').classList.remove('is-mounting');
  // The native budgets are not the only ceiling: ProseMirror has to parse the
  // document again in JS, and the two-engine build refused anything over this
  // size. Oversized files skip both the native probe and rich assets here.
  let limited = overRichByteLimit(current.content) ? 'source-bytes' : false, failed = false;
  let assetsReady;
  if (!limited) {
    try {
      const check = checkPreview(documentAtOpen, documentAtOpen.content);
      // Warm the shared assets during validation. Observe load failures even
      // if validation sends this document to Source without awaiting them.
      assetsReady = Promise.all([
        loadAsset('vendor/editor/editor.js'),
        loadAsset('vendor/editor/editor.css', true)
      ]).then(() => true, () => false);
      const result = await check;
      limited = result?.limited ? String(result.limited) : false;
      if (!limited && result?.blocks > MAX_AUTOMATIC_RICH_BLOCKS && !documentAtOpen.allowDenseRich) {
        if (allowDense) documentAtOpen.allowDenseRich = true;
        else limited = 'block-count';
      }
    } catch { limited = 'check'; failed = true; }
  }
  if (limited || documentMode === 'source') {
    await prepareSourceSurface(documentAtOpen, limited);
  }
  if (current !== documentAtOpen || generation !== renderGeneration) { finishMounting(); return; }
  if (limited) {
    await showSourceFallback(String(limited), failed);
    finishMounting();
    return;
  }
  const loaded = await assetsReady;
  if (current !== documentAtOpen || generation !== renderGeneration) { finishMounting(); return; }
  if (!loaded) {
    await showSourceFallback('assets', true);
    finishMounting();
    return;
  }
  documentLimited = false;
  $('editor-notice').hidden = true;
  let extensionCache = null;
  editorDocument = current; editorPath = current.path;
  const editorOptions = {
    content: documentBuffer(current), transitionLocked, sourceOnly: documentMode === 'source', richParent: $('preview'), scroller: $('reader-scroll'),
    onChange(content, head) { if (current !== documentAtOpen) return; noteEdit(head); current.outlineRevision = ++outlineRevision; setDocumentBuffer(current, content); documentEdited(); previewSnapshot = null; updateTitle(); scheduleStats(); scheduleEditorOutline(); if (!$('find-bar').hidden) scheduleFindRefresh(); },
    onPresentation: editorPresentation, message: toast, loadKatex, katexReady: () => katexStylesLoaded && window.katex,
    prepareProjectionBlocks, renderProjectionMath, renderProjectionDiagrams,
    revealFindNode: node => mainFindFolds.reveal(node),
    refreshFindHint: () => syncFindSourceHint(),
    remoteImages: () => remoteImages, themeRevision: () => diagramThemeRevision,
    revealSource: (from, to) => revealSourceForEdit(from, to), editValue, editClipboard,
    openLink(href) { const anchor = document.createElement('a'); anchor.setAttribute('href', href); followPreviewLink(anchor); },
    async renderExtension(source, frame = null) {
      const snapshot = documentAtOpen.content;
      const revision = documentAtOpen.outlineRevision || 0;
      const allowedRemote = remoteImages === true;
      const path = documentAtOpen.path;
      const outdated = () => documentAtOpen.content !== snapshot || documentAtOpen.path !== path;
      if (extensionCache?.content !== snapshot || extensionCache?.remote !== allowedRemote || extensionCache?.path !== path) {
        const entry = { content: snapshot, remote: allowedRemote, path };
        entry.pending = invoke('render_markdown', { documentId: documentAtOpen.documentId, content: snapshot, remoteImages: allowedRemote }).then(result => {
          const parsed = new DOMParser().parseFromString(typeof result === 'string' ? result : result.html || '', 'text/html');
          const byLine = new Map();
          for (const element of parsed.body.querySelectorAll('[data-sourcepos]')) {
            const line = Number.parseInt(element.dataset.sourcepos, 10);
            if (!byLine.has(line)) byLine.set(line, element);
          }
          return byLine;
        }).catch(error => {
          if (extensionCache === entry) extensionCache = null;
          throw error;
        });
        extensionCache = entry;
      }
      const byLine = await extensionCache.pending;
      if ((remoteImages === true) !== allowedRemote) throw new Error('Extension render expired');
      if (outdated()) return editorOptions.renderExtension(source, frame);
      const offset = Number.isInteger(frame?.from) && snapshot.slice(frame.from, frame.from + source.length) === source
        ? frame.from
        : snapshot.indexOf(source);
      let line = -1;
      if (offset >= 0) {
        line = 1;
        for (let at = snapshot.indexOf('\n'); at >= 0 && at < offset; at = snapshot.indexOf('\n', at + 1)) line++;
      }
      const match = byLine.get(line);
      if (match?.matches('h1,h2,h3,h4,h5,h6')) match.dataset.folioOutlineRevision = String(revision);
      let html = match?.outerHTML;
      if (html === undefined && /^\s*</.test(source) && !/^---\n/.test(source)) {
        // Raw author HTML blocks are emitted without a data-sourcepos wrapper.
        // Render exactly this block through the native sanitizer instead of
        // trusting any author-provided marker; remote images follow the user's
        // explicit preference and stay blocked otherwise.
        try {
          const fallback = await invoke('render_markdown', { documentId: documentAtOpen.documentId, content: source, remoteImages: allowedRemote });
          if ((remoteImages === true) !== allowedRemote) throw new Error('Extension render expired');
          if (outdated()) return editorOptions.renderExtension(source, frame);
          const fallbackParsed = new DOMParser().parseFromString(typeof fallback === 'string' ? fallback : fallback.html || '', 'text/html');
          html = fallbackParsed.body.innerHTML;
        } catch { html = undefined; }
      }
      const output = html ?? (/^---\n/.test(source) ? '' : null);
      if (output === null) throw new Error('No safe projection for this extension');
      // Raw projections mount asynchronously; refresh once the caller has
      // inserted the returned HTML so extension headings take their place in
      // the outline with the same source identity as the preview.
      if (current === documentAtOpen) setTimeout(scheduleEditorOutline, 0);
      return output;
    },
    async renderDiagram(source, signal) {
      if (mermaidSourceTooLarge(source)) return { ok: false };
      const { result } = await requestMermaidRender(source, signal); return result;
    },
    // Reuse the native, sanitized syntax highlighter for fenced code. The
    // result is only the inner HTML of its escaped code element; the rich
    // editor copies text nodes and token spans out of it, never markup.
    async highlightCode(code, language) {
      const key = `${language}\u0000${code}`;
      if (codeHighlightCache.has(key)) return codeHighlightCache.get(key);
      const lang = /^[a-z0-9_+#.-]*$/i.test(language) ? language : null;
      const pending = queueCodeHighlight({ code, language: lang });
      if (key.length < 100000) {
        codeHighlightCache.set(key, pending);
        if (codeHighlightCache.size > 100) codeHighlightCache.delete(codeHighlightCache.keys().next().value);
        pending.catch(() => { if (codeHighlightCache.get(key) === pending) codeHighlightCache.delete(key); });
      }
      return pending;
    },
    async renderImage(destination, allowRemote) {
      const result = await invoke('resolve_document_image', {
        documentId: documentAtOpen.documentId, destination, remoteImages: allowRemote
      });
      const src = result?.src;
      if (!src || !/^(?:data:image\/(?:png|jpeg|gif|webp|svg\+xml|avif|bmp|x-icon);base64,|https:\/\/)/i.test(src)) {
        return { error: result?.error || 'Image unavailable or blocked.' };
      }
      return { src };
    }
  };
  try {
    editor = window.FolioEditor.create(editorOptions);
    const session = current.view?.editor;
    const buffer = documentBuffer(current);
    if (session && (session.content === buffer || session.content.toString() === buffer.toString())) {
      editor.restoreSession({ ...session, content: buffer, sourceOnly: documentMode === 'source' });
    }
  } catch {
    await showSourceFallback('editor', true);
    finishMounting();
    return;
  }
  syncDocumentMode();
  previewMachine.send('READY');
  finishMounting();
  $('folder-empty').hidden = true; await refreshEditorOutline();
  if (typeof renderNavigationDock === 'function') renderNavigationDock();
  status('');
}

$('source-snapshot').onclick = openSourceSnapshot;
function closeSourceSnapshot() {
  $('source-dialog').close();
  if (documentMode === 'source') focusSource();
  else editor?.focus();
}
$('source-snapshot-close').onclick = closeSourceSnapshot;
$('source-snapshot-copy').onclick = async () => {
  try { await navigator.clipboard.writeText($('source-snapshot-text').value); $('source-snapshot-status').textContent = 'Snapshot copied.'; }
  catch { $('source-snapshot-text').focus(); $('source-snapshot-text').select(); document.execCommand('copy'); $('source-snapshot-status').textContent = 'Snapshot selected for copying.'; }
};
$('source-dialog').addEventListener('cancel', event => {
  event.preventDefault(); closeSourceSnapshot();
});
