'use strict';
let current = { path: null, name: 'Untitled.md', content: '', saved: '', active: false };
let mode = 'read', busy = false, queue = Promise.resolve();
let activeFolder = null, folderEntries = [], folderVisible = true, expandedFolders = new Set();
let renderedFolder = { path: null, entries: null };
let fontSize = Math.min(40, Math.max(12, Number(preferences.get('fontSize', 19)) || 19));
let windowZoom = Math.min(2, Math.max(.6, Number(preferences.get('windowZoom', 1)) || 1));
let nativePlatform = '';
let remoteImages = preferences.get('remoteImages', false) === true;
let readingFont = ['serif', 'sans', 'mono'].includes(preferences.get('readingFont', 'sans')) ? preferences.get('readingFont', 'sans') : 'sans';
const legacyOutline = preferences.get('outline', null);
if (preferences.get('outlineWidth', null) === null && typeof legacyOutline === 'number') preferences.set('outlineWidth', legacyOutline);
const storedOutlineVisible = preferences.get('outlineVisible', null);
let outlineVisible = typeof storedOutlineVisible === 'boolean' ? storedOutlineVisible : typeof legacyOutline === 'boolean' ? legacyOutline : true, toastTimer;
let wideLayout = preferences.get('wideLayout', false) === true;
function filePicker() { const value = preferences.get('filePicker', 'folio'); return value === 'native' ? 'native' : 'folio'; }
function syncOpenAffordance() {
  const native = filePicker() === 'native';
  const open = $('open-file');
  if (open) {
    const fileLabel = 'Open file…';
    open.title = native ? 'Open a Markdown file (Ctrl+O)' : 'Open a file or folder (Ctrl+O)';
    open.querySelector('.menu-text').textContent = fileLabel;
    open.setAttribute('aria-label', fileLabel.replace('…', '') + ' (Ctrl+O)');
  }
  $('open-folder').hidden = false;
  const pickerOption = $('picker-toggle');
  if (pickerOption) {
    const pickerLabel = native ? 'Use Spelt file picker' : 'Use system file picker';
    pickerOption.querySelector('.menu-text').textContent = pickerLabel;
    pickerOption.setAttribute('aria-label', pickerLabel);
  }
}
function setFilePicker(next) {
  const value = next === 'native' ? 'native' : 'folio';
  preferences.set('filePicker', value);
  syncOpenAffordance();
  status(value === 'native' ? 'System file picker enabled' : 'Spelt file picker enabled');
}
function toggleFilePicker() { setFilePicker(filePicker() === 'native' ? 'folio' : 'native'); }
let nativePickActive = false;
const dirty = () => documentIsDirty(current);
// Persistent save indicator state: null when it should mirror dirty/clean,
// 'saving' while a save is in flight, or { error } after a rejected save
// until the next save attempt. Rendered visibly by updateTitle().
let saveStatus = null, diskBannerDismissedFor = null;
function saveState() {
  const owner = focusedDocument();
  syncSaveMachine(owner);
  if (!owner.active) return { text: '', state: 'idle' };
  if (saveMachine.state === 'saving') return { text: 'Saving…', state: 'saving' };
  if (saveMachine.state === 'error') return { text: 'Save failed', state: 'error' };
  if (saveMachine.state === 'paused') return { text: 'Paused', state: 'paused' };
  if (saveMachine.state === 'clean') return owner.path ? { text: 'Saved', state: 'saved' } : { text: 'Untitled', state: 'untitled' };
  return { text: 'Edited', state: 'dirty' };
}
function commandError(error) {
  if (error && typeof error === 'object') return { code: error.code || 'error', message: error.message || String(error) };
  const message = String(error ?? 'Unknown error');
  return { code: message.startsWith('FILE_CHANGED:') ? 'file_changed' : 'error', message: message.replace(/^FILE_CHANGED:\s*/, '') };
}
function errorMessage(error) { return commandError(error).message; }
function icon(name) { const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); node.classList.add('icon'); node.setAttribute('aria-hidden', 'true'); const use = document.createElementNS('http://www.w3.org/2000/svg', 'use'); use.setAttribute('href', `#i-${name}`); node.append(use); return node; }
function fileIconName(path) { return /\.(?:md|markdown|mdown|mdtxt)$/i.test(path || '') ? 'markdown' : 'file'; }
function fileIcon(path) {
  const kind = fileIconName(path);
  const node = icon(kind); node.classList.add('file-kind', `file-kind-${kind}`);
  return node;
}
function toast(message) { $('toast').textContent = errorMessage(message); $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 4500); }
let statusAnimation;
function status(message) {
  const label = $('app-status');
  if (label.textContent === message) return;
  statusAnimation?.cancel();
  label.textContent = message;
  if (message && !reducedMotion.matches) {
    statusAnimation = label.animate?.([{ opacity: .55 }, { opacity: 1 }], { duration: 140, easing: motionEase });
  }
}
let titleTimer = 0, lastSentTitle = { name: null, dirty: null };
function sendTitle(name, dirty) {
  if (lastSentTitle.name === name && lastSentTitle.dirty === dirty) return;
  lastSentTitle = { name, dirty };
  invoke('set_title', { name, dirty }).catch(() => {});
}
let renderedTitleKey = null, renderedModeKey = null;
function updateTitle() {
  const owner = focusedDocument(), ownerStatus = saveStatusFor(owner);
  const name = owner.active ? owner.name : activeFolder?.name || '';
  const isDirty = documentIsDirty(owner);
  // Typing calls this on every keystroke. Everything below is derived from
  // these values, so when none of them changed there is nothing to write: the
  // name, dirty flag and save state are stable for the whole typing burst.
  const state = saveState();
  const protection = owner.documentId && isDirty ? recoveryWriter.protection(owner) : '';
  const modeKey = [name, owner.documentId || '', owner.path || activeFolder?.path || '', owner.active ? 1 : 0,
    isDirty ? 1 : 0, state.text, state.state, ownerStatus?.error || '', documentMode, documentReadOnly, owner.writable].join('\u0000');
  const key = `${modeKey}\u0000${protection}`;
  if (key === renderedTitleKey) return;
  renderedTitleKey = key;
  if (modeKey !== renderedModeKey) {
    renderedModeKey = modeKey;
    syncDocumentMode();
  }
  $('document-name').textContent = name || 'Spelt';
  const emblem = document.querySelector('.document-emblem');
  const kind = owner.active ? fileIconName(owner.path || owner.name) : 'folder';
  emblem?.querySelector('use')?.setAttribute('href', `#i-${kind}`);
  emblem?.classList.toggle('file-kind-markdown', kind === 'markdown');
  $('document-location').textContent = owner.path ? owner.path : activeFolder?.path || (owner.active ? 'Unsaved document' : 'Markdown files and folders');
  $('document-location').title = owner.path || activeFolder?.path || '';
  $('dirty-dot').hidden = !isDirty;
  const saveButton = $('save');
  saveButton.classList.toggle('is-dirty', isDirty);
  saveButton.dataset.state = state.state;
  const saveStateElement = $('save-state');
  saveStateElement.textContent = state.state === 'dirty' && protection === 'recoverable' ? 'Draft' : state.text;
  saveStateElement.dataset.state = state.state;
  saveStateElement.dataset.protection = protection;
  const protectionText = protection === 'recoverable' ? 'Draft recoverable'
    : protection === 'unavailable' ? 'Recovery unavailable' : 'Draft protection pending';
  const accessibleText = state.state === 'dirty' ? `Unsaved changes. ${protectionText}.`
    : state.state === 'paused' ? 'Automatic saving paused'
    : state.state === 'saved' && owner.path ? 'Saved to file' : state.text;
  const stateTitle = state.state === 'error' && ownerStatus?.error ? ownerStatus.error
    : state.state === 'dirty' ? accessibleText : state.state === 'paused' ? 'Automatic saving paused — save to review.' : '';
  saveStateElement.title = stateTitle;
  const compactSaveLabel = `Save (Ctrl+S) — ${state.state === 'error' ? `Save failed: ${ownerStatus?.error || ''}` : accessibleText}`;
  saveButton.title = compactSaveLabel;
  saveButton.setAttribute('aria-label', compactSaveLabel);
  saveStateElement.setAttribute('aria-label', state.state === 'error' && ownerStatus?.error ? `Save failed: ${ownerStatus.error}` : `Save state: ${accessibleText || 'no document'}`);
  clearTimeout(titleTimer);
  titleTimer = setTimeout(() => sendTitle(name || 'Spelt', isDirty), 120);
}
async function updateStats() {
  const owner = current, source = owner.content;
  const words = source.length < 65536 ? countWords(source) : await wordCountWorker.run(source);
  if (words == null || owner !== current || source !== current.content) return;
  const active = Boolean(current.active);
  $('word-count').textContent = `${words.toLocaleString()} ${words === 1 ? 'word' : 'words'}`;
  $('word-count').hidden = !active;
  $('reading-time').dataset.words = String(words);
  $('reading-time').textContent = words ? `${Math.max(1, Math.ceil(words / 220))} min read` : '';
  $('reading-time').hidden = !active || !words;
  const readingDivider = $('reading-time').previousElementSibling;
  if (readingDivider?.classList.contains('status-divider')) readingDivider.hidden = !active || !words;
}
let statsTimer;
function scheduleStats() { clearTimeout(statsTimer); statsTimer = setTimeout(updateStats, 180); }
function setLineEnding(lineEnding) {
  $('line-ending').hidden = !lineEnding;
  $('line-ending').textContent = lineEnding ? ` · ${lineEnding}` : '';
}
function showDocument() {
  $('welcome').hidden = true; document.querySelector('.headerbar').hidden = false; $('document-tabs').hidden = false; $('document-view').hidden = false; $('statusbar').hidden = false;
  // A folder-only surface has no document to search; never leave a document
  // find/replace row floating over it.
  if (!current.active) { $('find-bar').hidden = true; $('replace-bar').hidden = true; }
  $('home').disabled = false;
  document.querySelectorAll('.document-control').forEach(control => { control.hidden = !current.active; });
  if (!current.active) editorPresentation(false, false, false);
  $('disk-banner').hidden = true; saveStatus = current.saveStatus || null; updateTitle(); updateStats();
  // Opening a file keeps whichever dock mode is open, so picking from the tree
  // does not yank the tree away from under the pointer. For a folder-only view
  // the explorer is the whole point, so open it after any narrow auto-close.
  syncDockForViewport();
  if (!current.active && activeFolder) setFolderVisible(true);
  else renderNavigationDock();
  $('folder-empty').hidden = current.active || !activeFolder;
  syncFolderSelection();
  syncSurfaceMachine();
  syncFindMachine();
  // showDocument's document-control pass unhides the mode/more groups. Run
  // the mode renderer last so companion focus still hides controls that would
  // act on the main pane.
  if (typeof syncDocumentMode === 'function') syncDocumentMode();
}
function showWelcome() {
  documentLimited = false;
  clearDocumentViewportState();
  if (companionDocument && (companionDocument === current || !documents.has(companionDocument.documentId))) closeReadingCompanion();
  editor?.destroy(); editor = null; editorDocument = null; previewSnapshot = null; cancelMermaidPending();
  previewMachine.send('IDLE');
  $('welcome').hidden = false; document.querySelector('.headerbar').hidden = true; $('document-view').hidden = true; $('statusbar').hidden = true;
  $('home').disabled = true;
  $('preview').replaceChildren(); $('folder-empty').hidden = true;
  $('disk-banner').hidden = true; $('find-bar').hidden = true; $('replace-bar').hidden = true;
  $('outline').hidden = true; $('outline-divider').hidden = true;
  $('file-browser').hidden = true; $('folder-divider').hidden = true;
  $('folder-search').hidden = true; $('search-divider').hidden = true; ++grepEpoch;
  document.body.classList.remove('focus-mode');
  document.querySelectorAll('.document-control').forEach(control => { control.hidden = true; });
  editorPresentation(false, false, false);
  modeMachine.sync('reading', { readOnly: false, writable: true, transitioning: Boolean(transitionLocked), companion: false }, 'welcome');
  saveStatus = null; syncFindMachine(); updateTitle(); updateStats();
  syncSurfaceMachine();
  renderTabs();
  // The document surface (and any focused editor inside it) is gone. Put
  // keyboard focus on the primary welcome action instead of leaving it on body.
  $('welcome-open').focus({ preventScroll: true });
}
function goHome() {
  return enqueue(async () => {
    if ($('document-view').hidden) return;
    if (documents.size) { rememberDocument(); current = { path: null, name: 'Untitled.md', content: '', saved: '', active: false }; showWelcome(); renderTabs(); return; }
    if (!(await allowDiscard())) return;
    // Native new_document resets backend state before it resolves, so the
    // outgoing document must be immutable as soon as departure is approved.
    // Keep the guard through teardown and release it on every exit.
    try {
      setTransitionLocked(true);
      await invoke('new_document');
      ++renderGeneration;
      previewSnapshot = null;
      current = { path: null, name: 'Untitled.md', content: '', saved: '', active: false };
      activeFolder = null; folderEntries = []; expandedFolders.clear(); folderVisible = true;
      setLineEnding(null);
      mode = 'read'; root.dataset.mode = mode;
      showWelcome(); persistWorkspace(); status('');
    } finally {
      setTransitionLocked(false);
    }
  });
}
const narrowDrawers = () => window.matchMedia('(max-width:980px)').matches;
let dockAutoClosed = false, dockAutoClosedTab = null;
function syncDocumentChrome(force = false) {
  if (!force && outlineFollowSuspended) return;
  const view = document.getElementById('document-view');
  const reader = document.getElementById('reader-scroll');
  if (!view || view.hidden || !reader || !reader.parentElement) return;
  const height = Math.max(0, reader.getBoundingClientRect().top - view.getBoundingClientRect().top);
  const size = `${Math.ceil(height)}px`;
  if (view.style.getPropertyValue('--document-chrome-height') !== size) view.style.setProperty('--document-chrome-height', size);
}
function syncDockForViewport() {
  const narrow = narrowDrawers();
  if (narrow && !dockAutoClosed) {
    if (dockVisible) { dockAutoClosed = true; dockAutoClosedTab = dockTab; dockVisible = false; renderNavigationDock(); }
  } else if (!narrow && dockAutoClosed) {
    // Restore the panel that was open before the window narrowed, not always
    // the outline: a file browser or folder search should come back too.
    const previousTab = dockAutoClosedTab;
    dockAutoClosed = false; dockAutoClosedTab = null;
    if (previousTab) { dockTab = previousTab; dockVisible = true; }
    else dockVisible = outlineVisible;
    renderNavigationDock();
  }
  syncDocumentChrome();
}
let resizeFrame = 0;
function handleWindowResize() {
  if (resizeFrame) return;
  resizeFrame = requestAnimationFrame(() => {
    resizeFrame = 0;
    syncDockForViewport();
    syncDockIndicator();
  });
}
window.addEventListener('resize', handleWindowResize);
let dockTab = 'outline', dockVisible = outlineVisible;
function renderNavigationDock() {
  const show = dockVisible && !$('document-view').hidden;
  $('folder-search').hidden = !(show && dockTab === 'search' && activeFolder);
  $('search-divider').hidden = $('folder-search').hidden;
  const outlineStateCurrent = typeof outlineStateDocument !== 'undefined' && outlineStateDocument === current;
  const outlineAvailable = Boolean(current.active && (!outlineStateCurrent || outlineEntries.length > 0));
  // Showing the panel must also fill it: resizes and first shows can unhide
  // it without any outline refresh having run (or after one early-returned
  // while hidden), which otherwise leaves a visible "No headings" panel.
  const outlineShouldShow = show && dockTab === 'outline' && outlineAvailable;
  const outlineNewlyShown = outlineShouldShow && $('outline').hidden;
  $('outline').hidden = !outlineShouldShow;
  if (outlineNewlyShown && typeof scheduleEditorOutline === 'function') scheduleEditorOutline();
  $('file-browser').hidden = !(show && dockTab === 'files');
  $('outline-divider').hidden = $('outline').hidden;
  $('folder-divider').hidden = $('file-browser').hidden;
  $('dock-open-folder').hidden = Boolean(activeFolder);
  $('folder-refresh').hidden = !activeFolder;
  $('folder-quick-open').hidden = !activeFolder;
  if (!activeFolder) {
    $('folder-name').textContent = 'Files';
    $('folder-name').removeAttribute('title');
  }
  $('folder-new').hidden = !activeFolder;
  for (const tab of document.querySelectorAll('[data-dock-tab]')) {
    // Contents has nothing to list without a document or headings; keep the
    // rail honest instead of exposing a mode that would open an empty panel.
    // Before the first outline build, stay optimistic so the panel can open
    // and then reconcile itself.
    const available = tab.dataset.dockTab === 'outline'
      ? outlineAvailable
      : tab.dataset.dockTab === 'search'
        ? Boolean(activeFolder)
        : true;
    tab.disabled = !available;
    tab.setAttribute('aria-pressed', String(available && show && tab.dataset.dockTab === dockTab));
    if (tab.dataset.dockTab === 'outline') tab.title = available ? 'Outline — click again to close' : 'Outline — add a heading first';
    if (tab.dataset.dockTab === 'search') tab.title = available ? 'Search in folder (Ctrl+Shift+F) — click again to close' : 'Search in folder — open a folder first';
  }
  syncDockIndicator();
  syncFindControl();
}
function syncDockIndicator() {
  if (outlineFollowSuspended) return;
  const rail = document.querySelector('.rail-dock');
  const active = rail.querySelector('[data-dock-tab][aria-pressed="true"]');
  const height = active?.offsetHeight ?? 0;
  rail.toggleAttribute('data-rail-indicator', height > 0);
  if (height) {
    const y = `${active.offsetTop + height / 2 - 9}px`;
    if (rail.style.getPropertyValue('--rail-indicator-y') !== y) rail.style.setProperty('--rail-indicator-y', y);
  }
}
new ResizeObserver(syncDockIndicator).observe(document.querySelector('.rail-dock'));

// The rail's search button is an action, not a pane: it opens the in-document
// find bar and keeps its pressed state in step with that bar.
function syncFindControl() {
  const button = document.querySelector('[data-rail-action="find"]');
  if (!button) return;
  const companionFind = Boolean($('companion-find') && !$('companion-find').hidden);
  const companionTarget = companionFind || (typeof focusedPane !== 'undefined' && focusedPane === 'companion');
  const folderFallback = !companionTarget && !current.active && Boolean(activeFolder);
  button.disabled = !companionTarget && !current.active && !activeFolder;
  button.setAttribute('aria-pressed', String(companionTarget ? companionFind : folderFallback ? dockVisible && dockTab === 'search' : !$('find-bar').hidden));
  button.setAttribute('aria-controls', companionTarget ? 'companion-find' : folderFallback ? 'folder-search' : 'find-bar');
  button.setAttribute('aria-label', companionTarget ? 'Search reading companion' : folderFallback ? 'Search folder contents' : 'Search document');
  button.title = companionTarget ? 'Search reading companion (Ctrl+F)' : folderFallback ? 'Search folder contents (Ctrl+Shift+F)' : 'Search document (Ctrl+F)';
}
// The rail is the only sidebar control: pressing the active mode closes the
// dock, pressing the other mode switches to it.
function toggleDock(tab) {
  if (typeof closeEditorPopups === 'function') closeEditorPopups();
  if (tab === 'search') {
    if (dockVisible && dockTab === 'search') { dockVisible = false; renderNavigationDock(); }
    else openFolderSearch();
    return;
  }
  if (dockVisible && dockTab === tab) {
    if (tab === 'outline') setOutline(false);
    else setFolderVisible(false);
  } else if (tab === 'outline') setOutline(true);
  else setFolderVisible(true);
}
function setOutline(visible, persist = true) {
  if (visible && (!current.active || (typeof outlineStateDocument !== 'undefined' && outlineStateDocument === current && !outlineEntries.length))) return;
  outlineVisible = visible;
  if (visible) { dockTab = 'outline'; dockVisible = true; dockAutoClosed = false; dockAutoClosedTab = null; folderVisible = false; }
  else if (dockTab === 'outline') dockVisible = false;
  renderNavigationDock();
  if (persist) preferences.set('outlineVisible', visible);
  if (visible && !$('outline').hidden && typeof refreshEditorOutline === 'function') refreshEditorOutline();
}
function setupSidebarResize(sidebarId, dividerId, key, defaultWidth, styleName = key, initWidth = true) {
  const sidebar = $(sidebarId), divider = $(dividerId);
  const property = `--${styleName}-sidebar-width`;
  let otherWidth = 0, dragLeft = 0, pendingX = null, frame = 0, appliedWidth = 0;
  const otherSidebar = () => (sidebarId === 'file-browser' ? $('outline') : $('file-browser'));
  // Layout only: clamps against the last measured sibling width and writes the
  // CSS variable. Callers own measurement and persistence.
  function applyWidth(value, automatic = false) {
    const other = otherSidebar();
    const available = window.innerWidth - (other.hidden ? 0 : otherWidth) - 320;
    const width = automatic ? defaultWidth : Math.max(200, Math.min(520, available, value));
    // Scope the variable to the dock sidebars themselves. Writing an inherited
    // custom property on <body> invalidates every descendant — including the
    // preview — on each drag frame. Per-element writes keep recalculation
    // inside the sidebars while preserving the shared dock width.
    if (property === '--dock-sidebar-width') {
      for (const id of ['file-browser', 'outline', 'folder-search']) {
        $(id).toggleAttribute('data-auto-width', automatic);
        $(id).style.setProperty(property, `${width}px`);
      }
    } else {
      sidebar.style.setProperty(property, `${width}px`);
    }
    appliedWidth = width;
  }
  function measureOther() { const other = otherSidebar(); otherWidth = other.hidden ? 0 : other.getBoundingClientRect().width; }
  function applyPending() {
    if (pendingX === null) return;
    const x = pendingX;
    pendingX = null;
    applyWidth(x - dragLeft);
  }
  measureOther();
  if (initWidth) {
    document.body.style.removeProperty(property);
    const saved = Number(preferences.get(key, defaultWidth)) || defaultWidth;
    applyWidth(saved, saved === defaultWidth);
    // Keep the resolved startup width on record so the default survives the
    // first launch; drags persist once per gesture instead of per move.
    preferences.set(key, appliedWidth);
  }
  divider.addEventListener('pointerdown', event => {
    event.preventDefault(); divider.setPointerCapture(event.pointerId); divider.classList.add('dragging'); document.documentElement.classList.add('pane-resizing');
    // Layout is read once per gesture; pointermove then only reads the pointer.
    measureOther(); dragLeft = sidebar.getBoundingClientRect().left;
  });
  divider.addEventListener('pointermove', event => {
    if (!divider.hasPointerCapture(event.pointerId)) return;
    pendingX = event.clientX;
    if (frame) return;
    frame = requestAnimationFrame(() => { frame = 0; applyPending(); });
  });
  divider.addEventListener('pointerup', event => {
    if (divider.hasPointerCapture(event.pointerId)) divider.releasePointerCapture(event.pointerId);
    divider.classList.remove('dragging'); document.documentElement.classList.remove('pane-resizing');
    // A pointer gesture must not leave the divider focused: the focus hint on
    // its hairline would otherwise read as a stuck highlight after resizing.
    divider.blur({ preventScroll: true });
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
    applyPending();
    preferences.set(key, appliedWidth);
  });
  divider.addEventListener('lostpointercapture', () => { divider.classList.remove('dragging'); document.documentElement.classList.remove('pane-resizing'); });
  divider.addEventListener('keydown', event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    measureOther();
    applyWidth(sidebar.getBoundingClientRect().width + (event.key === 'ArrowRight' ? 20 : -20));
    preferences.set(key, appliedWidth);
  });
}
setupSidebarResize('file-browser', 'folder-divider', 'dockWidth', 300, 'dock', true);
setupSidebarResize('outline', 'outline-divider', 'dockWidth', 300, 'dock', false);
setupSidebarResize('folder-search', 'search-divider', 'dockWidth', 300, 'dock', false);
// The shell always shows the formatted editor; opening a document only needs
// the editor mounted and the find matches refreshed.
async function refreshEditorSurface() {
  if (!current.active) return;
  editor?.captureSelection?.();
  await renderPreview();
  // Opening a file leaves keyboard focus with the surrounding UI. Editing
  // starts when the user clicks the document or invokes an editing action.
  if (!$('find-bar').hidden) updateFind();
}
// Use the flow of the document, independent of the column gutters or a
// settings panel covering the pointer. Only measure at the ends of a drag.
function captureReadingPosition() {
  const scroller = $('reader-scroll');
  if (!current.active || documentMode === 'source' || !scroller.scrollTop) return null;
  const surface = $('preview').querySelector('.ProseMirror');
  if (!surface || !scroller.clientHeight) return null;
  const target = scroller.getBoundingClientRect().top + 24;
  const blocks = surface.children;
  let low = 0, high = blocks.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (blocks[mid].getBoundingClientRect().bottom < target) low = mid + 1;
    else high = mid;
  }
  const block = blocks[low];
  if (!block) return null;
  const offset = block.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  return () => {
    if (!block.isConnected || !surface.closest('#preview') || documentMode === 'source') return;
    const next = block.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    scroller.scrollTop += next - offset;
  };
}
function setTextSize(size, { persist = true, anchor = true, announce = true } = {}) {
  const restore = anchor ? captureReadingPosition() : null;
  fontSize = Math.min(40, Math.max(12, Math.round(size)));
  root.style.setProperty('--text-size', `${fontSize}px`);
  scheduleSourceFindLayout();
  if (persist) preferences.set('fontSize', fontSize);
  if (announce) status(`Document text: ${fontSize} px`);
  restore?.();
}
function zoomText(delta, reset = false) { setTextSize(reset ? 19 : fontSize + delta); }
function zoomWindow(delta, reset = false) { windowZoom = reset ? 1 : Math.min(2, Math.max(.6, Math.round((windowZoom + delta) * 10) / 10)); $('zoom-reset').textContent = `${Math.round(windowZoom * 100)}%`; preferences.set('windowZoom', windowZoom); invoke('set_window_zoom', { scale: windowZoom }).catch(toast); }
function applyReadingFont(font = readingFont, persist = true) {
  const restore = captureReadingPosition();
  readingFont = ['sans', 'mono'].includes(font) ? font : 'serif';
  root.dataset.readingFont = readingFont;
  if (restore) {
    restore();
    // A newly requested face can replace fallback glyphs one frame later.
    const top = $('reader-scroll').scrollTop;
    document.fonts.ready.then(() => {
      if (readingFont === font && $('reader-scroll').scrollTop === top) restore();
    });
  }
  if (persist) preferences.set('readingFont', readingFont);
  if ($('command-dialog').open) renderCommands();
}
function toggleReadingFont() { applyReadingFont(readingFont === 'serif' ? 'sans' : 'serif'); }
function toggleRemoteImages() {
  remoteImages = !remoteImages;
  const toggle = $('preference-remote-images');
  if (toggle) toggle.checked = remoteImages;
  editorMediaRevision++;
  preferences.set('remoteImages', remoteImages);
  previewSnapshot = null; scheduleCompanionRender(0);
  status(remoteImages ? 'Remote images will load from the network' : 'Remote images are blocked');
  if (current.active) editor?.refreshMedia(!remoteImages);
}
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (selectedTheme === 'system' && updatePreviewPalette()) scheduleDiagramRefresh();
});
// The outline steps aside for the file tree on narrow screens; give it back when there is room.
window.matchMedia('(max-width:640px)').addEventListener('change', event => {
  renderNavigationDock();
});
let confirmQueue = Promise.resolve();
function ask(title, message, choices, registerCancel = null, comparison = null) {
  const show = () => new Promise(resolve => {
    closeAllMenus(true);
    const returnFocus = document.activeElement;
    const dialog = $('confirm-dialog'); $('confirm-title').textContent = title; $('confirm-message').textContent = message; $('confirm-actions').replaceChildren();
    let comparisonPane = null;
    if (comparison) {
      comparisonPane = document.createElement('div');
      comparisonPane.className = 'conflict-comparison';
      for (const [name, text] of comparison) {
        const label = document.createElement('label');
        const heading = document.createElement('span');
        heading.textContent = name;
        const input = document.createElement('textarea');
        input.readOnly = true;
        input.spellcheck = false;
        input.value = text;
        label.append(heading, input);
        comparisonPane.append(label);
      }
      dialog.classList.add('has-conflict-comparison');
      $('confirm-actions').before(comparisonPane);
    }
    const finish = value => {
      dialog.close(); dialog.removeEventListener('cancel', cancel);
      if (document.activeElement === document.body && returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
      comparisonPane?.remove(); dialog.classList.remove('has-conflict-comparison');
      if (registerCancel) registerCancel(null);
      resolve(value);
    };
    const cancel = event => { event.preventDefault(); finish('cancel'); };
    dialog.addEventListener('cancel', cancel);
    if (registerCancel) registerCancel(() => finish('cancel'));
    for (const choice of choices) {
      const button = document.createElement('button'); button.className = `button ${choice.style || ''}`; button.textContent = choice.label; button.onclick = () => finish(choice.value); $('confirm-actions').append(button);
    }
    dialog.showModal(); $('confirm-actions').firstElementChild?.focus();
  });
  // The command palette can open over a pending prompt, and a command it runs
  // may ask again. Queue that prompt instead of replacing the actions of the
  // one the user is already answering.
  const result = confirmQueue.then(show, show);
  confirmQueue = result.then(() => {}, () => {});
  return result;
}
async function allowDiscard() {
  
  if (!dirty()) return true;
  const result = await ask('Save your changes?', `“${current.name}” has changes that haven't been saved.`, [
    { label: 'Cancel', value: 'cancel' }, { label: 'Discard', value: 'discard', style: 'destructive' }, { label: 'Save', value: 'save', style: 'suggested' }
  ]);
  if (result === 'save') return await save() && !dirty();
  return result === 'discard';
}
function enqueue(action) {
  // A quit-owned or close-owned window must not run any other
  // lifecycle/autosave-adjacent action that could replace or unlock it.
  if (quitCloseState || windowCloseOwned) return Promise.resolve(false);
  queue = queue.then(async () => {
    if (quitCloseState || windowCloseOwned) return false;
    busy = true; $('open-file').disabled = true; $('save').disabled = true;
    try { return await action(); } catch (error) { status(''); toast(error); return false; }
    finally { busy = false; $('open-file').disabled = false; $('save').disabled = false; }
  });
  return queue;
}
async function openPath(path, confirmed = false, view = null) {
  const existing = !confirmed && [...documents.values()].find(doc => samePath(doc.path, path));
  if (existing) return activateDocument(existing);
  if (!current.documentId && !confirmed && !(await allowDiscard())) return false;
  status('Opening…');
  // Native open switches backend active-document state before it resolves, so
  // the outgoing document must become immutable before the call starts. Keep
  // the guard through replacement and new-editor mounting, and restore the
  // previous lock state so a nested reload during Save cannot release an outer
  // transition (for example while moving a file to Trash).
  const wasLocked = transitionLocked;
  const reloading = confirmed && [...documents.values()].find(doc => samePath(doc.path, path));
  let opened = false;
  try {
    rememberDocument();
    if (reloading) documentSessions.cancelAutoSave(reloading);
    setTransitionLocked(true);
    const document = await invoke('open_document', { path, reuseExisting: !confirmed });
    if (!document || typeof document !== 'object' || typeof document.content !== 'string' || typeof document.path !== 'string') throw new Error('The document could not be opened.');
    if (!confirmed && document.documentId && documents.has(document.documentId)) return await activateDocument(documents.get(document.documentId), false);
    ++renderGeneration;
    previewSnapshot = null;
    current = { ...document, name: document.name || basename(document.path), saved: document.content, writable: document.writable !== false, active: true, view };
    const previousVersion = current.documentId && documents.get(current.documentId);
    if (confirmed && previousVersion) { current.revision = Math.max(current.revision || 0, previousVersion.revision || 0); await recoveryWriter.saved(previousVersion, previousVersion.revision || 0); }
    registerDocument(current);
    if (companionDocument && companionDocument !== current && current.documentId && companionDocument.documentId === current.documentId) companionDocument = current;
    resetDocumentPresentation(view?.mode === 'edit' && !current.writable ? 'reading' : view?.mode);
    recordDocumentNavigation(current.path);
    if (!document.documentId && activeFolder && !samePath(document.path, activeFolder.path) && !isWithin(document.path, activeFolder.path)) { activeFolder = null; folderEntries = []; expandedFolders.clear(); }
    if (activeFolder) expandParentsOf(document.path);
    setLineEnding(document.lineEnding || null);
    showDocument(); focusPane('main'); $('reader-scroll').scrollTop = 0; await refreshEditorSurface();
    restoreWorkspacePosition(current);
    scheduleCompanionRender(0); addRecent(current.path);
    // A picker/menu opener is hidden after opening; do not strand keyboard
    // focus on <body>. Leave focus alone when the user opened from the tree.
    focusReaderAfterOpen();
    opened = true;
    return true;
  } finally {
    setTransitionLocked(wasLocked);
    if (reloading && !opened) scheduleAutomaticSave(reloading);
  }
}
function requestOpen(path) { return enqueue(() => openPath(path)); }
let pickerListing = null, pickerSelection = null;
function pickerHint(base) {
  const suffix = pickerListing?.truncated ? ' · Folder listing was limited; some entries are not shown' : '';
  $('open-selection-hint').textContent = base + suffix;
}
async function browseTo(path) {
  const restoreFocus = $('open-items').contains(document.activeElement);
  pickerListing = await invoke('browse_directory', { path });
  if (!pickerListing || typeof pickerListing !== 'object' || !Array.isArray(pickerListing.entries)) throw new Error('The folder could not be opened.');
  pickerSelection = null;
  $('open-path').value = typeof pickerListing.path === 'string' ? pickerListing.path : path || '';
  $('open-parent').disabled = !pickerListing.parent;
  pickerHint('Select a Markdown file or folder');
  $('open-items').replaceChildren();
  for (const entry of pickerListing.entries) {
    const row = document.createElement('button'); row.className = 'file-dialog-item'; row.setAttribute('role', 'option'); row.setAttribute('aria-selected', 'false');
    row.__folioPickerEntry = entry;
    row.append(entry.directory ? icon('folder') : fileIcon(entry.name || entry.path));
    const label = document.createElement('span'); label.textContent = entry.name; row.append(label);
    row.onclick = () => selectPickerRow(row);
    row.ondblclick = () => entry.directory ? browseTo(entry.path).catch(toast) : confirmOpenPicker();
    $('open-items').append(row);
  }
  if (!pickerListing.entries.length) { const empty = document.createElement('p'); empty.className = 'empty-results'; empty.textContent = 'No Markdown files or folders here'; $('open-items').append(empty); }
  if (restoreFocus) ($('open-items').querySelector('.file-dialog-item') || $('open-path'))?.focus();
}
function selectPickerRow(row) {
  const entry = row?.__folioPickerEntry;
  if (!entry) return;
  pickerSelection = entry;
  $('open-items').querySelectorAll('.file-dialog-item').forEach(item => item.setAttribute('aria-selected', String(item === row)));
  pickerHint(entry.directory ? 'Open selected folder' : 'Open selected Markdown file');
}
$('open-items').addEventListener('keydown', event => {
  const rows = [...$('open-items').querySelectorAll('.file-dialog-item')];
  if (!rows.length) return;
  const currentRow = document.activeElement?.closest?.('.file-dialog-item');
  const index = rows.indexOf(currentRow);
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
    event.preventDefault();
    const next = event.key === 'Home' ? rows[0]
      : event.key === 'End' ? rows[rows.length - 1]
      : index < 0 ? (event.key === 'ArrowUp' ? rows[rows.length - 1] : rows[0])
      : rows[(index + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length];
    selectPickerRow(next); next.focus(); next.scrollIntoView({ block: 'nearest' });
  } else if (event.key === 'Enter' && currentRow) {
    event.preventDefault();
    selectPickerRow(currentRow);
    if (currentRow.__folioPickerEntry?.directory) browseTo(currentRow.__folioPickerEntry.path).catch(toast);
    else confirmOpenPicker();
  }
});
async function openChooser() {
  try {
    const initial = activeFolder?.path || (current.path ? dirname(current.path) : null);
    await browseTo(initial);
    if (!$('open-dialog').open) $('open-dialog').showModal();
    ($('open-items').querySelector('button') || $('open-dialog-close'))?.focus();
  } catch (error) { toast(error); }
}
function confirmOpenPicker() {
  const typed = $('open-path').value.trim();
  const path = pickerSelection?.path || typed || pickerListing?.path;
  $('open-dialog').close();
  if (path) requestOpenLocation(path);
}
function openEntry() {
  closeAllMenus();
  if (typeof closeEditorPopups === 'function') closeEditorPopups();
  if (filePicker() === 'native') return openNative('file');
  return openChooser();
}
function openFolderEntry() {
  closeAllMenus();
  if (typeof closeEditorPopups === 'function') closeEditorPopups();
  if (filePicker() === 'native') return openNative('folder');
  return openChooser();
}
async function openNative(kind) {
  if (nativePickActive) return false;
  nativePickActive = true;
  return enqueue(async () => {
    try {
      const start = activeFolder?.path || (current.path ? dirname(current.path) : null);
      let picked = null;
      try {
        picked = await invoke('pick_open_target', { kind, start });
      } catch (error) { status(''); toast(error); return false; }
      if (picked === null || picked === undefined) { status(''); return false; }
      if (typeof picked !== 'object' || Array.isArray(picked) || typeof picked.path !== 'string' || !picked.path || (picked.kind !== 'file' && picked.kind !== 'folder')) {
        status('');
        toast('The system picker returned an unexpected result.');
        return false;
      }
      if (picked.kind === 'folder') return openFolderPath(picked.path);
      return openPath(picked.path);
    } finally { nativePickActive = false; }
  });
}
function setFolderVisible(visible) {
  folderVisible = visible;
  if (visible) { dockTab = 'files'; dockVisible = true; dockAutoClosed = false; dockAutoClosedTab = null; outlineVisible = false; }
  else if (dockTab === 'files') dockVisible = false;
  renderNavigationDock();
}
function expandParentsOf(path) {
  let expanded = false;
  for (const entry of folderEntries) {
    if (entry.directory && isWithin(path, entry.path)) {
      const key = pathKey(entry.path);
      if (!expandedFolders.has(key)) { expandedFolders.add(key); expanded = true; }
    }
  }
  // Revealing a document inside a collapsed directory is a tree change, so the
  // selection sync must rebuild instead of only moving the highlight.
  if (expanded) renderedFolder = { path: null, entries: null };
}
let folderRows = new Map();
const folderRowEntries = new WeakMap();
function createFolderRow(entry) {
  const button = document.createElement('button');
  button.type = 'button'; button.setAttribute('role', 'treeitem'); button.tabIndex = -1;
  button.className = `folder-entry${entry.directory ? ' directory' : ''}`;
  if (entry.directory) {
    const chevron = icon('chevron'); chevron.classList.add('tree-chevron');
    const folder = icon('folder'); folder.classList.add('tree-folder');
    button.append(chevron, folder);
  } else {
    const glyph = fileIcon(entry.name || entry.path); glyph.classList.add('tree-file');
    button.append(glyph);
  }
  const label = document.createElement('span');
  label.className = 'tree-label';
  button.append(label);
  return button;
}
// Split once, then let flex sizing elide the stem as the dock is resized.
// Keeping the ending helps distinguish dated versions and similar IDs.
function setTreeLabel(button, entry) {
  const label = button.lastElementChild;
  const name = entry.name || basename(entry.path);
  if (button.getAttribute('aria-label') === name) return;
  button.setAttribute('aria-label', name);
  renderFileLabel(label, name, entry.directory);
}
function renderFileLabel(label, name, directory = false) {
  const dot = directory ? -1 : name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : '';
  const base = name.slice(0, name.length - ext.length);
  // Prefer a complete last word (README, test-1) when it fits. For
  // longer strings such as UUIDs keep the last five characters.
  let tail = '';
  if (base.length > 12 && ext.length <= 5) {
    tail = base.match(/[-_. ]([a-z0-9]{4,9}|[a-z]{2,4}-[0-9]{1,2})$/i)?.[1]
      || base.match(/[a-z0-9_-]{5}$/i)?.[0] || '';
  }
  label.replaceChildren();
  const stem = document.createElement('span');
  stem.className = 'tree-stem';
  stem.textContent = base.slice(0, base.length - tail.length);
  label.append(stem);
  if (tail || ext) {
    const ending = document.createElement('span');
    ending.className = 'tree-tail';
    ending.textContent = tail;
    if (ext) {
      const suffix = document.createElement('span');
      suffix.className = 'tree-extension';
      suffix.textContent = ext;
      ending.append(suffix);
    }
    label.append(ending);
  }
}
function renderFolderEntries({ animate = false } = {}) {
  renderNavigationDock();
  const list = $('folder-items'), scrollTop = list.scrollTop;
  const previousFocus = document.activeElement?.closest?.('.folder-entry')?.dataset.path || null;
  if (!activeFolder) {
    list.replaceChildren(); folderRows.clear();
    $('folder-scan-status').hidden = true;
    renderedFolder = { path: null, entries: folderEntries };
    return;
  }
  $('folder-name').textContent = activeFolder.name || activeFolder.path;
  $('folder-name').title = activeFolder.path;
  const next = new Map(), revealed = [];
  let collapsedDepth = Infinity;
  for (const entry of folderEntries) {
    const depth = Number(entry.depth) || 0;
    if (depth > collapsedDepth) continue;
    const key = pathKey(entry.path), expanded = expandedFolders.has(key);
    collapsedDepth = entry.directory && !expanded ? depth : Infinity;
    let button = folderRows.get(key);
    if (!button || folderRowEntries.get(button)?.directory !== entry.directory) {
      button = createFolderRow(entry);
      if (animate && revealed.length < 15) revealed.push(button);
    }
    if (folderRowEntries.get(button) !== entry) {
      button.dataset.depth = String(depth);
      button.style.setProperty('--depth', depth);
      button.setAttribute('aria-level', String(depth + 1));
      button.dataset.path = button.title = entry.path;
      setTreeLabel(button, entry);
      folderRowEntries.set(button, entry);
    }
    if (entry.directory) {
      if (button.getAttribute('aria-expanded') !== String(expanded)) {
        button.setAttribute('aria-expanded', String(expanded));
        button.querySelector('.tree-folder use').setAttribute('href', expanded ? '#i-folder-open' : '#i-folder');
      }
    } else {
      const selected = samePath(current.path, entry.path);
      button.classList.toggle('selected', selected);
      if (selected) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    next.set(key, button);
  }
  for (const [key, button] of folderRows) if (next.get(key) !== button) button.remove();
  folderRows = next;
  list.querySelector('.sidebar-empty')?.remove();
  // Leave mounted rows in place on disclosure changes. Insert new runs as
  // fragments so the focused directory and its chevron keep their identity.
  const pending = document.createDocumentFragment();
  let reference = list.firstElementChild;
  for (const row of next.values()) {
    if (reference === treeNameForm) reference = reference?.nextElementSibling;
    if (row === reference) {
      if (pending.firstChild) list.insertBefore(pending, row);
      reference = row.nextElementSibling;
    } else pending.append(row);
  }
  if (pending.firstChild) list.append(pending);
  animateRevealedRows(revealed);
  const tabStop = treeRow(previousFocus || treeFocusPath) || treeRow(current.path) || list.querySelector('.folder-entry');
  for (const row of list.querySelectorAll('.folder-entry[tabindex="0"]')) {
    if (row !== tabStop) row.tabIndex = -1;
  }
  if (tabStop) tabStop.tabIndex = 0;
  if (!folderEntries.length) {
    const empty = document.createElement('div'); empty.className = 'sidebar-empty';
    const title = document.createElement('strong'); title.textContent = 'No Markdown files';
    const hint = document.createElement('span'); hint.textContent = 'Open another folder to browse it.';
    empty.append(title, hint); list.append(empty);
  }
  list.scrollTop = scrollTop;
  const target = treeRow(previousFocus);
  if (target && document.activeElement !== target) {
    target.focus({ preventScroll: true }); target.scrollIntoView({ block: 'nearest' });
  }
  const hasFiles = folderEntries.some(entry => !entry.directory);
  $('folder-empty').querySelector('h1').textContent = hasFiles ? 'Folder opened' : 'No Markdown files';
  $('folder-empty').querySelector('p').textContent = hasFiles ? 'Open file explorer (Ctrl+B) or use Quick open (Ctrl+P) to choose a Markdown file.' : 'This folder has no Markdown files. Open another folder to browse it.';
  renderedFolder = { path: activeFolder?.path || null, entries: folderEntries };
}
let selectedFolderButton = null;
function syncFolderSelection() {
  const path = activeFolder?.path || null;
  if (!renderedFolder || renderedFolder.path !== path || renderedFolder.entries !== folderEntries) { renderFolderEntries(); return; }
  const next = current.path && typeof folderRows !== 'undefined' ? folderRows.get(pathKey(current.path)) || null : null;
  if (next && !next.classList.contains('directory') && next.isConnected) {
    if (selectedFolderButton && selectedFolderButton !== next) {
      selectedFolderButton.classList.remove('selected');
      selectedFolderButton.removeAttribute('aria-current');
    }
    next.classList.add('selected');
    next.setAttribute('aria-current', 'page');
    selectedFolderButton = next;
    return;
  }
  if (selectedFolderButton) {
    selectedFolderButton.classList.remove('selected');
    selectedFolderButton.removeAttribute('aria-current');
    selectedFolderButton = null;
  }
  for (const button of $('folder-items').querySelectorAll('.folder-entry.selected')) {
    button.classList.remove('selected');
    button.removeAttribute('aria-current');
  }
}
function updateFolderListing(listing) {
  if (!listing || !Array.isArray(listing.entries)) throw new Error('The folder could not be read.');
  activeFolder = { path: listing.path, name: listing.name || basename(listing.path) };
  folderEntries = listing.entries;
  const limits = [];
  if (listing.skipped) limits.push(`${listing.skipped} unreadable ${listing.skipped === 1 ? 'entry' : 'entries'}`);
  if (listing.truncated) limits.push('scan limit reached');
  const notice = $('folder-scan-status');
  notice.textContent = limits.length ? `Folder listing is partial (${limits.join(', ')}).` : '';
  notice.hidden = limits.length === 0;
}
function adoptFolderListing(listing, expanded) {
  updateFolderListing(listing);
  expandedFolders = new Set(expanded);
  folderVisible = true;
  outlineVisible = false;
  clearFolderSearch();
  if (current.path) expandParentsOf(current.path);
  persistWorkspace();
}
async function openFolderPath(path, confirmed = false, { focus = true, expanded = [] } = {}) {
  if (documents.size) {
    adoptFolderListing(await invoke('open_folder', { path }), expanded);
    if ($('document-view').hidden) { showDocument(); await refreshEditorSurface(); }
    renderFolderEntries();
    dockTab = 'files'; dockVisible = true; dockAutoClosed = false; dockAutoClosedTab = null;
    renderNavigationDock();
    if (focus && !current.active) ($('folder-items').querySelector('.folder-entry') || $('folder-new'))?.focus({ preventScroll: true });
    return true;
  }
  if (!confirmed && !(await allowDiscard())) return false;
  // The scan and the backend document reset are asynchronous, so protect the
  // outgoing document as soon as departure is approved. Otherwise typing during
  // a slow scan is accepted into a document that is about to be replaced.
  // Keep the guard through folder adoption and rendering, and release it on
  // every exit; a failed scan leaves the current document intact.
  try {
    setTransitionLocked(true);
    // Scan first: if the folder cannot be read, keep the current document intact
    // instead of leaving the backend and UI out of sync.
    const listing = await invoke('open_folder', { path });
    if (!listing || !Array.isArray(listing.entries)) throw new Error('The folder could not be read.');
    await invoke('new_document');
    if (companionDocument === current) closeReadingCompanion();
    ++renderGeneration;
    current = { path: null, name: 'Untitled.md', content: '', saved: '', active: false };
    adoptFolderListing(listing, expanded);
    previewSnapshot = null; $('find-bar').hidden = true; $('replace-bar').hidden = true; syncFindMachine();
    setLineEnding(null);
    mode = 'read'; root.dataset.mode = mode;
    $('reader-scroll').hidden = false;
    // Tear down the previous document's editor before showDocument() builds the
    // outline and folder view, so no stale content or headings survive.
    await renderPreview();
    showDocument(); $('reader-scroll').scrollTop = 0; status('');
    $('folder-empty').querySelector('h1').textContent = folderEntries.some(entry => !entry.directory) ? 'Folder opened' : 'No Markdown files';
    $('folder-empty').querySelector('p').textContent = folderEntries.some(entry => !entry.directory) ? 'Open file explorer (Ctrl+B) or use Quick open (Ctrl+P) to choose a Markdown file.' : 'This folder has no Markdown files. Open another folder to browse it.';
    // The picker/menu opener is gone; put keyboard focus on the first file so
    // the tree can be browsed without tabbing through the whole chrome.
    if (focus) ($('folder-items').querySelector('.folder-entry') || $('folder-new'))?.focus({ preventScroll: true });
    return true;
  } finally {
    setTransitionLocked(false);
  }
}
function requestOpenLocation(path) {
  return enqueue(async () => {
    if (await invoke('path_is_directory', { path })) return openFolderPath(path);
    return openPath(path);
  });
}
async function restoreStartupWorkspace(layout, launchPaths) {
  const unavailable = new Map();
  const recordFailure = path => { unavailable.set(pathKey(path), path); status(''); };
  restoringWorkspace = true;
  try {
    for (const path of launchPaths) await requestOpenLocation(path);
    if (!current.active && !activeFolder) {
      const paths = layout.paths || [];
      const remembered = [...new Set([paths.find(path => samePath(path, layout.activePath)), ...paths].filter(Boolean))];
      await enqueue(async () => {
        if (current.active || activeFolder) return;
        for (const path of remembered) {
          try {
            if (await openPath(path, false, layout.views?.get(pathKey(path)))) break;
          } catch { recordFailure(path); }
        }
      });
    }
    if (layout.folder && !activeFolder) {
      await enqueue(async () => {
        try { await openFolderPath(layout.folder.path, false, { focus: !current.active, expanded: layout.folder.expanded }); }
        catch { recordFailure(layout.folder.path); }
      });
    }
    for (const path of layout.paths || []) {
      if (unavailable.has(pathKey(path))) continue;
      await enqueue(async () => {
        if (unavailable.has(pathKey(path))) return;
        try { await loadBackgroundTab(path, layout.views?.get(pathKey(path))); }
        catch { recordFailure(path); }
      });
    }
  } finally {
    restoringWorkspace = false;
    persistWorkspace();
    if (unavailable.size) {
      const names = [...unavailable.values()].slice(0, 3).map(basename).join(', ');
      const remaining = unavailable.size > 3 ? ` and ${unavailable.size - 3} more` : '';
      toast(`Could not restore ${unavailable.size} workspace ${unavailable.size === 1 ? 'item' : 'items'} (${names}${remaining}).`);
    }
  }
}
async function save(saveAs = false, force = false, owner = current, automatic = false) {
  if (!documentSessions.isLive(owner)) return false;
  const sessionGeneration = documentSessions.generationOf(owner);
  if (!saveAs && ((owner === current ? documentReadOnly : owner.view?.readOnly) || owner.writable === false)) { toast('This document is read-only. Use Save as to create a writable copy.'); return false; }
  if (owner === current) {
    finishEditorComposition();
    editor?.checkpoint();
  }
  const snapshot = owner.content, savedRevision = owner.revision || 0, previousPath = owner.path;
  if (owner === current && !automatic) status('Saving…');
  setDocumentSaveStatus(owner, 'saving');
  try {
    const saved = await invoke('save_document', { documentId: owner.documentId, content: snapshot, saveAs, force, versionLimit: versionLimit() });
    if (!documentSessions.isLive(owner, sessionGeneration)) return false;
    if (!saved || typeof saved !== 'object' || typeof saved.path !== 'string') {
      if (automatic) throw new Error('The file could not be saved.');
      setDocumentSaveStatus(owner, null);
      if (owner === current) status('');
      return false;
    }
    if (saved.versionWarning && owner.versionWarning !== saved.versionWarning) toast('Saved, but no local version. ' + saved.versionWarning);
    owner.versionWarning = saved.versionWarning;
    const pathChanged = saved.path !== previousPath;
    if (saved.lineEnding) {
      owner.lineEnding = saved.lineEnding;
      if (owner === current) setLineEnding(owner.lineEnding);
    }
    owner.path = saved.path;
    owner.name = saved.name || basename(saved.path);
    owner.saved = snapshot;
    clearDocumentSaveFailure(owner);
    if (saveAs) {
      owner.writable = true;
      if (owner === current) documentReadOnly = false;
    }
    // Edits can arrive while the captured revision is writing. Journal the
    // live buffer against the new disk baseline, above any previous clean floor.
    if (owner.documentId && owner.content !== snapshot) documentEdited(owner);
    void recoveryWriter.saved(owner, savedRevision);
    renderTabs(); persistWorkspace(); setDocumentSaveStatus(owner, null);
    if (automatic) {
      // Background autosave must stay invisible: no status flash, recent-list
      // churn or preview rebuild while the user is typing.
      if (owner === current && !$('disk-banner').hidden) { $('disk-banner').hidden = true; syncDocumentChrome(); }
      return true;
    }
    if (pathChanged && activeFolder) { if (typeof expandParentsOf === 'function') expandParentsOf(owner.path); if (typeof refreshTreeEntries === 'function') refreshTreeEntries().catch(toast); }
    if (pathChanged && typeof scheduleCompanionRender === 'function' && companionDocument === owner) scheduleCompanionRender(0);
    if (owner !== current) {
      if (pathChanged) addRecent(owner.path);
      return true;
    }
    if (!$('disk-banner').hidden) { $('disk-banner').hidden = true; syncDocumentChrome(); }
    addRecent(owner.path); status('Saved');
    if (pathChanged) await renderPreview();
    return true;
  } catch (error) {
    if (!documentSessions.isLive(owner, sessionGeneration)) return false;
    if (owner === current && !automatic) status('');
    const failure = commandError(error);
    const needsConflictReview = failure.code === 'file_changed' && preferences.get('autoSaveFiles', false);
    if (automatic || owner.autoSaveFailure || needsConflictReview) recordAutomaticSaveFailure(owner, failure, automatic);
    if (automatic) { setDocumentSaveStatus(owner, null); return false; }
    if (failure.code !== 'file_changed') { setDocumentSaveStatus(owner, { error: failure.message }); throw new Error(failure.message); }
    // The conflict is unresolved while the dialog is open: report unsaved
    // changes, never Saving… or Saved, until the user picks an outcome.
    setDocumentSaveStatus(owner, null);
    const title = 'This file changed on disk';
    const message = 'Reload discards your current edits. Overwrite replaces the disk version. Save a copy keeps your edits in a separate file.';
    const choices = [
      { label: 'Cancel', value: 'cancel' },
      { label: 'Save a copy…', value: 'copy' },
      { label: 'Reload', value: 'reload' },
      { label: 'Overwrite', value: 'overwrite', style: 'destructive' }
    ];
    let choice = await ask(title, message, [choices[0], { label: 'Compare versions…', value: 'compare' }, ...choices.slice(1)]);
    if (!documentSessions.isLive(owner, sessionGeneration)) return false;
    if (choice === 'compare') {
      let onDisk;
      try { onDisk = await invoke('document_disk_version', { documentId: owner.documentId }); }
      catch (error) {
        if (!documentSessions.isLive(owner, sessionGeneration)) return false;
        choice = await ask(title, `${message} The disk version could not be read. ${errorMessage(error)}`, choices);
      }
      if (!documentSessions.isLive(owner, sessionGeneration)) return false;
      if (typeof onDisk === 'string') {
        choice = await ask('Compare versions', message, choices, null, [
          ['Your edits', owner.content], ['On disk', onDisk]
        ]);
      }
      if (!documentSessions.isLive(owner, sessionGeneration)) return false;
    }
    if (choice === 'copy') {
      await saveDocumentCopy(owner);
      return false;
    }
    if (choice === 'overwrite') return await save(saveAs, true, owner);
    if (choice === 'reload') {
      const reload = () => documentSessions.isLive(owner, sessionGeneration) ? openPath(owner.path, true) : false;
      return Boolean(await (busy || quitCloseState || windowCloseOwned ? reload() : enqueue(reload)));
    }
    return false;
  } finally {
    if (documentSessions.isLive(owner, sessionGeneration)) scheduleAutomaticSave(owner);
  }
}
function requestSave(saveAs = false) {
  if (transitionLocked) return Promise.resolve(false);
  const owner = focusedDocument();
  if (!owner.documentId) return enqueue(() => save(saveAs, false, owner));
  return documentSessions.enqueueSave(owner, () => save(saveAs, false, owner), { onError: toast });
}
function newDocument(sample = false, restored = null) {
  return enqueue(async () => {
    if (!current.documentId && !(await allowDiscard())) return;
    // Same protection as Home: the backend document is replaced before the
    // native reset resolves, so reject edits to the outgoing document now and
    // release the temporary guard after the new editor is in place or fails.
    const wasLocked = transitionLocked;
    try {
      rememberDocument();
      setTransitionLocked(true);
      const nativeDocument = await invoke('new_document'); ++renderGeneration;
      previewSnapshot = null;
      const content = restored ?? (sample ? SAMPLE : '');
      current = { ...nativeDocument, path: null, name: sample ? 'Welcome.md' : nativeDocument?.documentId ? `Untitled ${++unnamedNumber}.md` : 'Untitled.md', content, saved: restored === null ? content : '', writable: true, active: true };
      registerDocument(current);
      if (restored !== null) documentEdited();
      resetDocumentPresentation(sample ? undefined : 'edit');
      setLineEnding(null);
      showDocument(); focusPane('main'); $('reader-scroll').scrollTop = 0; await refreshEditorSurface(); scheduleCompanionRender(0); if (!sample) editor?.focus();
    } finally {
      // Restore the outer lock instead of unconditionally releasing a quit
      // sequence (or another nested transition) that owns this window.
      setTransitionLocked(wasLocked);
    }
  });
}
function addRecent(path) { if (typeof path !== 'string' || !path) return; const stored = preferences.get('recent', []), recent = (Array.isArray(stored) ? stored : []).filter(item => typeof item === 'string' && item); preferences.set('recent', [path, ...recent.filter(item => !samePath(item, path))].slice(0, 6)); renderRecent(); }
function renderRecent() {
  renderRecentMenu();
  const stored = preferences.get('recent', []), recent = (Array.isArray(stored) ? stored : []).filter(path => typeof path === 'string' && path); $('recent-section').hidden = !recent.length; $('recent-files').replaceChildren();
  for (const path of recent.slice(0, 4)) {
    const button = document.createElement('button'); button.className = 'recent-file'; button.append(fileIcon(path));
    const text = document.createElement('div'), name = document.createElement('strong'), location = document.createElement('small');
    name.textContent = basename(path); location.textContent = dirname(path); text.append(name, location); button.append(text); button.title = path; button.onclick = () => requestOpen(path); $('recent-files').append(button);
  }
}

let commandScope = 'commands', commandRows = [], filteredRows = [], selectedCommand = 0;
function allCommands() {
  const commands = [
    { label: 'Quick open…', icon: 'search', shortcut: 'Ctrl+P', scope: 'files' },
    { label: 'New document', icon: 'plus', shortcut: 'Ctrl+N', action: () => newDocument() },
    { label: 'Open file…', icon: 'file', shortcut: 'Ctrl+O', action: openEntry },
    { label: 'Open folder…', icon: 'folder-open', shortcut: 'Ctrl+Shift+O', detail: 'Open a folder with the selected picker', action: openFolderEntry },
    { label: 'New window', icon: 'file', action: () => invoke('new_window') },
    { label: 'Move tab to new window', icon: 'arrow-right', action: () => enqueue(moveDocumentToNewWindow) },
    { label: 'Recover documents…', icon: 'refresh', action: reviewRecovery },
    { label: 'Reopen closed tab', icon: 'refresh', action: () => enqueue(reopenDocument) },
    { label: 'Welcome screen', icon: 'home', action: goHome },
    { label: 'Settings…', icon: 'view', shortcut: 'Ctrl+,', action: () => openPreferencesPanel() },
    { label: 'All documents…', icon: 'tab-search', shortcut: 'Ctrl+Shift+A', detail: 'Search open tabs', scope: 'documents' },
    { label: 'Quit', icon: 'close', shortcut: 'Ctrl+Q', action: requestQuit }
  ];
  if (current.active) {
    const context = documentMode === 'edit' && documentWritable() ? editor?.context?.() : null;
    const editBlockMarkdown = context && editor?.renderedBlockEditAction?.();
    if (editBlockMarkdown) {
      const owner = current;
      commands.push({ label: 'Edit block Markdown', icon: 'edit', action: () => {
        if (current === owner && documentMode === 'edit' && documentWritable()) editBlockMarkdown();
      } });
    }
    if (context && !context.table && !context.code) commands.push({
      label: 'Insert block…', icon: 'plus', detail: 'Headings, lists, code blocks and tables',
      action: () => { if (documentMode === 'edit' && documentWritable()) editor?.openBlockMenu(); }
    });
    commands.push(
      { label: 'Save', icon: 'save', shortcut: 'Ctrl+S', action: () => requestSave() },
      { label: 'Save as…', icon: 'save', shortcut: 'Ctrl+Shift+S', action: () => requestSave(true) },
      { label: 'Export as HTML…', icon: 'save', action: () => runAppAction('html') },
      { label: 'Export as PDF…', icon: 'file', action: () => runAppAction('pdf') },
      { label: 'Duplicate…', icon: 'file', action: () => runAppAction('duplicate') },
      { label: 'Close file', icon: 'close', shortcut: 'Ctrl+W', action: () => runAppAction('close') }
    );
    if (current.path) commands.push(
      { label: 'Rename…', icon: 'edit', action: () => runAppAction('rename') },
      { label: 'Copy document path', icon: 'file', action: () => runAppAction('copy-path') },
      { label: 'Reveal in file manager', icon: 'folder-open', action: () => runAppAction('reveal') }
    );
  }
  commands.push(
    { label: 'Spelt Lab…', icon: 'theme', detail: 'Explore optional extras', action: openLab },
    { label: 'Check for updates…', icon: 'refresh', detail: 'Check GitHub Releases for a newer version', action: () => checkForUpdates({ quiet: false }) },
    { label: 'Inspect app state…', icon: 'view', detail: 'State machines, transitions and violations', action: () => FolioState.openInspector() },
    { label: 'Change theme…', icon: 'theme', detail: 'Choose a color theme', scope: 'themes' },
    { label: filePicker() === 'native' ? 'Use Spelt file picker' : 'Use system file picker', icon: 'open', detail: filePicker() === 'native' ? 'Spelt dialog with folders and typed paths' : 'System dialog for files and folders', action: toggleFilePicker },
    { label: 'Try a sample document', icon: 'file', action: () => newDocument(true) },
    { label: 'Clear recent files', icon: 'close', action: () => { preferences.set('recent', []); renderRecent(); toast('Recent files cleared'); } }
  );
  if (current.active) commands.push(
    { label: 'Reading mode', icon: 'read', action: () => setDocumentMode('reading') },
    { label: 'Edit mode', icon: 'edit', action: () => setDocumentMode('edit') },
    { label: 'Source mode', icon: 'code', action: () => setDocumentMode('source') },
    { label: 'Inspect Markdown…', icon: 'code', action: openSourceSnapshot },
    { label: 'Undo', icon: 'undo', shortcut: 'Ctrl+Z', action: () => enqueue(() => undoRedo()) },
    { label: 'Redo', icon: 'redo', shortcut: 'Ctrl+Shift+Z / Ctrl+Y', action: () => enqueue(() => undoRedo(true)) },
    { label: 'Cut', icon: 'edit', shortcut: 'Ctrl+X', action: () => runAppAction('cut') },
    { label: 'Copy', icon: 'file', shortcut: 'Ctrl+C', action: () => runAppAction('copy') },
    { label: 'Paste', icon: 'plus', shortcut: 'Ctrl+V', action: () => runAppAction('paste') },
    { label: 'Select all', icon: 'check', shortcut: 'Ctrl+A', action: () => runAppAction('select-all') },
    { label: 'Find in document', icon: 'search', shortcut: 'Ctrl+F', action: openFind },
    { label: 'Find and replace', icon: 'search', shortcut: 'Ctrl+H', action: openReplace },
    { label: documentReadOnly ? 'Unlock document' : 'Lock document', icon: documentReadOnly ? 'unlock' : 'lock', action: toggleDocumentReadOnly },
    { label: 'Show reading companion', icon: 'read', action: () => showReadingCompanion() },
    { label: 'Toggle outline', icon: 'outline', action: () => runAppAction('outline') },
    { label: 'Go back', icon: 'arrow-left', action: () => runAppAction('back') },
    { label: 'Go forward', icon: 'arrow-right', action: () => runAppAction('forward') },
    { label: 'Local versions…', icon: 'refresh', detail: 'Compare and restore a saved copy', action: showVersions },
    { label: 'Check local links…', icon: 'check', detail: 'Find missing files, images and headings', action: checkLinks },
    { label: 'Go to last edit', icon: 'edit', action: goToLastEdit },
    { label: 'Go to line…', shortcut: 'Ctrl+G', icon: 'code', action: goToLine },
    { label: 'Go to heading', icon: 'outline', action: () => runAppAction('heading') },
    { label: 'Go to top', icon: 'arrow-up', action: () => runAppAction('top') },
    { label: 'Go to bottom', icon: 'arrow-down', action: () => runAppAction('bottom') }
  );
  commands.push(
    { label: 'Toggle file explorer', icon: 'folder', shortcut: 'Ctrl+B', action: () => runAppAction('files') },
    { label: 'Search folder contents', icon: 'search', shortcut: 'Ctrl+Shift+F', action: openFolderSearch },
    { label: 'Toggle focus mode', icon: 'focus', action: toggleFocus },
    { label: 'Toggle fullscreen', icon: 'focus', shortcut: 'F11', action: () => runAppAction('fullscreen') },
    { label: remoteImages ? 'Block remote images' : 'Load remote images', icon: 'read', action: toggleRemoteImages },
    { label: readingFont === 'serif' ? 'Use sans-serif reading text' : 'Use serif reading text', icon: 'read', action: toggleReadingFont },
    { label: wideLayout ? 'Use centered document width' : 'Use full document width', icon: wideLayout ? 'width-contract' : 'width-expand', action: toggleDocumentWidth },
    { label: 'Zoom in', icon: 'plus', shortcut: 'Ctrl+=', action: () => zoomWindow(.1) },
    { label: 'Zoom out', icon: 'minus', shortcut: 'Ctrl+-', action: () => zoomWindow(-.1) },
    { label: 'Reset window zoom', icon: 'refresh', shortcut: 'Ctrl+0', action: () => zoomWindow(0, true) },
    { label: 'Increase document text size', icon: 'plus', shortcut: 'Ctrl+Shift+=', action: () => zoomText(1) },
    { label: 'Decrease document text size', icon: 'minus', shortcut: 'Ctrl+Shift+-', action: () => zoomText(-1) },
    { label: 'Reset document text size', icon: 'refresh', shortcut: 'Ctrl+Shift+0', action: () => zoomText(0, true) },
    { label: 'Keyboard shortcuts', icon: 'view', action: () => showHelp(true) },
    { label: 'Documentation', icon: 'file', action: () => runAppAction('documentation') },
    { label: 'Report an issue', icon: 'open', action: () => runAppAction('issue') },
    { label: 'About Spelt', icon: 'read', action: () => showHelp() }
  );
  return commands;
}
function themeCommands() {
  return availableThemes().map(theme => ({
    ...theme,
    label: `Theme: ${theme.label}`,
    selected: theme.id === selectedTheme,
    // Theme changes restyle the whole document; keep them out of the same
    // task as the dismissal so the palette clears the screen first.
    defer: true,
    action: () => applyTheme(theme.id)
  }));
}
// Rows are built once per scope change and reused while typing: each keystroke
// only moves the already-built buttons, instead of recreating every label,
// icon and swatch (which made search feel laggy under WebKit).
function commandRow(command, index) {
  const button = document.createElement('button');
  button.id = `command-${index}`;
  button.type = 'button';
  button.className = 'command-item';
  button.tabIndex = -1;
  button.setAttribute('role', 'option');
  button.setAttribute('aria-selected', 'false');
  if (command.swatch) {
    const swatch = document.createElement('span');
    swatch.className = 'theme-swatch';
    swatch.style.setProperty('--swatch', command.swatch);
    button.append(swatch);
  } else button.append(icon(command.icon));
  const label = document.createElement('span');
  label.className = 'command-label';
  label.textContent = command.label;
  button.append(label);
  if (command.detail) {
    const detail = document.createElement('span');
    detail.className = 'command-detail';
    detail.textContent = command.qualifier || command.detail;
    if (command.qualifier) {
      detail.classList.add('file-qualifier');
      button.title = command.detail;
      button.setAttribute('aria-label', command.label + ', ' + command.detail);
    }
    button.append(detail);
  }
  if (command.selected !== undefined) {
    // Theme rows keep a fixed check slot so their descriptions line up
    // whether or not the row is the active theme.
    const check = document.createElement('span');
    check.className = 'command-check';
    if (command.selected) check.append(icon('check'));
    button.append(check);
  }
  if (command.shortcut) {
    const shortcut = document.createElement('span');
    shortcut.className = 'shortcut';
    shortcut.textContent = command.shortcut;
    button.append(shortcut);
  }
  button.onclick = () => executeCommand(filteredRows.findIndex(row => row.element === button));
  return { command, element: button };
}
let showingHeadings = false;
function buildCommandRows() {
  showingHeadings = isHeadingScope();
  const list = showingHeadings ? headingCommands()
    : commandScope === 'themes' ? themeCommands()
    : commandScope === 'files' ? quickOpenCommands()
    : commandScope === 'documents' ? [...documents.values()].map(doc => ({ label: doc.name, detail: doc.path || 'Unsaved document', icon: 'file', action: () => enqueue(() => activateDocument(doc)) }))
    : allCommands();
  if (!isHeadingScope() && (commandScope === 'files' || commandScope === 'documents')) {
    for (const [command, qualifier] of fileQualifiers(list)) command.qualifier = qualifier;
  }
  commandRows = list.map((command, index) => commandScope === 'files' ? { command, index, element: null, searchText: `${command.label} ${command.detail || ''}`.toLocaleLowerCase() } : { ...commandRow(command, index), index });
}
const COMMAND_WINDOW_SIZE = 60;
let visibleCommandRows = [], cachedCommandRowHeight = 0;
function renderCommandRows(reveal) {
  const list = $('command-list'), scroll = $('command-results');
  const virtual = commandScope === 'files' && filteredRows.length > COMMAND_WINDOW_SIZE;
  list.classList.toggle('command-window', virtual);
  const height = cachedCommandRowHeight || (cachedCommandRowHeight = parseFloat(getComputedStyle(scroll).getPropertyValue('--command-row-height')) || 38);
  const viewport = scroll.clientHeight || 9 * height;
  if (virtual && reveal) {
    const top = selectedCommand * height, bottom = top + height;
    if (top < scroll.scrollTop) scroll.scrollTop = top;
    else if (bottom > scroll.scrollTop + viewport) scroll.scrollTop = bottom - viewport;
  }
  const first = Math.floor(scroll.scrollTop / height);
  let start = virtual ? Math.max(0, Math.min(first - 10, filteredRows.length - COMMAND_WINDOW_SIZE)) : 0;
  const end = virtual ? Math.min(filteredRows.length, start + COMMAND_WINDOW_SIZE) : filteredRows.length;
  if (virtual && !reveal && (selectedCommand < start || selectedCommand >= end)) selectedCommand = Math.min(first, filteredRows.length - 1);
  const nextRows = filteredRows.slice(start, end);
  for (const row of visibleCommandRows) {
    if (commandScope === 'files' && !nextRows.includes(row)) row.element = null;
  }
  list.style.paddingTop = virtual ? `${start * height}px` : '';
  list.style.paddingBottom = virtual ? `${(filteredRows.length - end) * height}px` : '';
  for (const row of nextRows) {
    if (!row.element) row.element = commandRow(row.command, row.index).element;
    row.element.setAttribute('aria-posinset', String(row.position + 1));
    row.element.setAttribute('aria-setsize', String(filteredRows.length));
  }
  if (nextRows.length !== visibleCommandRows.length || nextRows.some((row, i) => row !== visibleCommandRows[i])) list.replaceChildren(...nextRows.map(row => row.element));
  visibleCommandRows = nextRows;
}
function updateActiveCommand(reveal = true) {
  renderCommandRows(reveal);
  for (const row of visibleCommandRows) {
    const active = row.position === selectedCommand;
    row.element.classList.toggle('active', active);
    row.element.setAttribute('aria-selected', String(active));
  }
  $('command-search').setAttribute('aria-activedescendant', filteredRows.length ? filteredRows[selectedCommand].element.id : '');
}
let commandScrollFrame = 0;
$('command-results').addEventListener('scroll', () => {
  if (commandScope !== 'files' || commandScrollFrame) return;
  commandScrollFrame = requestAnimationFrame(() => {
    commandScrollFrame = 0;
    if (commandScope === 'files' && $('command-dialog').open) updateActiveCommand(false);
  });
}, { passive: true });
function isHeadingScope() {
  return commandScope === 'headings' || (commandScope === 'files' && $('command-search').value.startsWith('@'));
}
function filterCommands() {
  const headings = isHeadingScope();
  const query = $('command-search').value.slice(headings && commandScope === 'files' ? 1 : 0).trim().toLocaleLowerCase();
  if (!query) filteredRows = commandRows.slice();
  else if (commandScope === 'files' && !headings) {
    filteredRows = commandRows.map(row => ({row, score: row.command.label.toLocaleLowerCase().includes(query)
      ? 10000 + fuzzyFileScore(query, row.command.label.toLocaleLowerCase()) : fuzzyFileScore(query, row.searchText)}))
      .filter(item => item.score >= 0).sort((a,b)=>b.score-a.score).map(item=>item.row);
  } else {
    const scoreField = (value, priority) => {
      if (!value) return -1;
      const text = value.toLocaleLowerCase(), score = fuzzyFileScore(query, text);
      return score < 0 ? -1 : score + priority + (text.includes(query) ? 10000 : 0);
    };
    let candidates = commandRows;
    if (commandScope === 'commands' && query.length >= 2 && query !== 'theme') {
      const matches = themeCommands().filter(theme => theme.label.slice(7).toLocaleLowerCase().includes(query.replace(/^theme: /, '')));
      candidates = commandRows.concat(matches.map((theme, i) => commandRow(theme, commandRows.length + i)));
    }
    filteredRows = candidates.map(row => ({row, score: Math.max(
      scoreField(row.command.label, 1000), scoreField(row.command.shortcut, 800), scoreField(row.command.detail, 0)
    )})).filter(item => item.score >= 0).sort((a,b)=>b.score-a.score).map(item=>item.row);
  }
  selectedCommand = Math.max(0, Math.min(selectedCommand, filteredRows.length - 1));
  filteredRows.forEach((row, index) => { row.position = index; });
  $('command-empty').hidden = filteredRows.length > 0;
  $('command-empty').textContent = headings ? 'No matching headings' : commandScope === 'files' ? 'No matching files in the open folder or tabs' : commandScope === 'documents' ? 'No open documents' : 'No matching commands';
  $('command-scope').textContent = headings ? 'Headings' : commandScope === 'files' ? 'Quick open' : commandScope === 'themes' ? 'Appearance' : commandScope === 'documents' ? 'Open documents' : query ? 'Search results' : 'Commands';
  $('palette-hint').hidden = commandScope !== 'themes';
  $('command-results').scrollTop = 0;
  updateActiveCommand();
}
function openCommands(scope = 'commands') {
  closeAllMenus();
  // The dialog's toggle event is asynchronous, so dismiss editor popups here:
  // the palette must not appear above a still-mounted block picker or reader popup.
  if (typeof closeEditorPopups === 'function') closeEditorPopups();
  commandScope = scope;
  selectedCommand = 0;
  $('command-search').value = '';
  $('command-search').placeholder = scope === 'headings' ? 'Search headings…' : scope === 'files' ? 'Search files or type @ for headings…' : scope === 'themes' ? 'Search themes…' : scope === 'documents' ? 'Search open documents…' : 'Search commands…';
  buildCommandRows();
  // Opening Appearance lands on the theme that is already applied, so the
  // checked row and the highlighted row agree.
  if (scope === 'themes') selectedCommand = Math.max(0, commandRows.findIndex(row => row.command.id === selectedTheme));
  filterCommands();
  if (!$('command-dialog').open) $('command-dialog').showModal();
  if (scope === 'themes') filteredRows[selectedCommand]?.element.scrollIntoView({ block: 'nearest' });
  $('command-search').focus({ preventScroll: true });
}
function renderCommands() {
  buildCommandRows();
  filterCommands();
}
function executeCommand(index) {
  const row = filteredRows[index];
  if (!row) return;
  // Scope entries (Change theme…) swap the list in place. Closing and
  // reopening the dialog for a submenu flashed the modal and re-entered the
  // top layer on every step.
  if (row.command.scope) { openCommands(row.command.scope); return; }
  const dialog = $('command-dialog');
  const wasOpen = dialog.open, ownerPane = focusedPane;
  if (wasOpen) dialog.close();
  // Native dialog dismissal can restore focus to a different pane.
  // Run the command in the pane that owned it at activation.
  if (ownerPane !== focusedPane && (ownerPane === 'main' || companionDocument)) {
    $(ownerPane === 'companion' ? 'companion-scroll' : 'reader-scroll').focus({ preventScroll: true });
  }
  const action = () => {
    try { return Promise.resolve(row.command.action()).catch(toast); }
    catch (error) { toast(error); return Promise.resolve(false); }
  };
  if (!wasOpen || !row.command.defer) { action(); return; }
  // Paint the dismissal before running expensive commands. A theme change
  // restyles the whole document, and doing that in the same task held the
  // closing palette on screen for the entire restyle.
  let ran = false;
  const run = () => { if (ran) return; ran = true; action(); };
  requestAnimationFrame(() => setTimeout(run, 0));
  setTimeout(run, 120);
}
$('command-search').addEventListener('input', () => {
  if (commandScope === 'files' && isHeadingScope() !== showingHeadings) buildCommandRows();
  selectedCommand = 0;
  filterCommands();
});
$('command-dialog').addEventListener('keydown', event => {
  if (event.isComposing) return;
  const focusedOption = event.target.closest?.('.command-item');
  const focusedIndex = focusedOption ? filteredRows.findIndex(row => row.element === focusedOption) : selectedCommand;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault(); event.stopPropagation();
    if (!filteredRows.length) return;
    const step = event.key === 'ArrowDown' ? 1 : -1;
    selectedCommand = ((focusedIndex < 0 ? selectedCommand : focusedIndex) + step + filteredRows.length) % filteredRows.length;
    updateActiveCommand();
    $('command-search').focus({ preventScroll: true });
    filteredRows[selectedCommand].element.scrollIntoView({ block: 'nearest' });
  } else if (event.key === 'Enter') {
    // Let the Back hint activate itself; Enter on any other target selects
    // the highlighted command.
    if (event.target === $('palette-hint')) return;
    event.preventDefault(); executeCommand(focusedIndex);
  } else if (event.key === 'Backspace' && event.target === $('command-search') && !$('command-search').value && commandScope === 'themes') openCommands();
});
$('command-dialog').addEventListener('click', event => { if (event.target === $('command-dialog')) $('command-dialog').close(); });
$('palette-hint').addEventListener('click', () => openCommands());

let matches = [], findIndex = -1, findResultsFor = null;
function openFind() {
  if (focusedPane === 'companion') return openCompanionFind();
  if (!current.active) return;
  if (typeof closeEditorPopups === 'function') closeEditorPopups();
  const wasOpen = !$('find-bar').hidden;
  $('find-bar').hidden = false;
  findMachine.send('FIND');
  syncDocumentChrome(); $('find-input').focus(); $('find-input').select();
  // Ctrl+F is also the way back to the search field after clicking in the
  // document. Keep the current match in that case instead of restarting at
  // the first hit.
  if (!wasOpen) updateFind();
  else syncFindMachine();
  syncFindControl();
}
function clearHighlights() {
  mainFindFolds.reset();
  virtualSource?.match(null, false);
  $('source-find-overlay').hidden = true;
  editor?.clearHighlight?.();
}
function findRequest(query = $('find-input').value) {
  const enabled = id => $(id)?.getAttribute('aria-pressed') === 'true';
  return { owner: current, buffer: documentBuffer(current), query,
    regex: enabled('find-regex'), word: enabled('find-word'), matchCase: enabled('find-case') };
}
function findRequestIsCurrent(request, { ignoreBuffer = false } = {}) {
  if (!request || $('find-bar').hidden) return false;
  const live = findRequest();
  return request.owner === live.owner && (ignoreBuffer || request.buffer === live.buffer) &&
    request.query === live.query && request.regex === live.regex &&
    request.word === live.word && request.matchCase === live.matchCase;
}
function documentSearchPattern({ query, regex, word, matchCase }) {
  let pattern = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (word) pattern = `(?<![\\p{L}\\p{N}_])(?:${pattern})(?![\\p{L}\\p{N}_])`;
  return new RegExp(pattern, matchCase ? 'gmu' : 'gimu');
}
const regexSearch = new RegexSearch();
const WORKER_FIND_THRESHOLD = 128 * 1024;
let findVersion = 0, findPending = null, findQueryTimer = 0, findRefreshTimer = 0;
function cancelFindSearch() {
  clearTimeout(findQueryTimer); findQueryTimer = 0;
  clearTimeout(findRefreshTimer); findRefreshTimer = 0;
  ++findVersion; regexSearch.cancel(); findPending = null;
  findResultsFor = null;
}
function findMatches(request) {
  cancelFindSearch();
  const { query, regex, buffer } = request;
  const input = $('find-input'), result = [];
  input.removeAttribute('aria-invalid');
  if (!query) return result;
  let search;
  try { search = documentSearchPattern(request); }
  catch {
    matches = []; findIndex = -1;
    input.setAttribute('aria-invalid', 'true');
    $('find-result').textContent = 'Invalid regular expression';
    clearHighlights(); syncFindMachine();
    return null;
  }
  const source = buffer.toString();
  if (regex || source.length >= WORKER_FIND_THRESHOLD) {
    const version = findVersion;
    matches = []; findIndex = -1; clearHighlights();
    $('find-result').textContent = 'Searching…';
    const promise = regexSearch.run({ source, pattern: search.source, flags: search.flags, literal: !regex }).then(result => {
      if (version !== findVersion) return null;
      findPending = null;
      if (!findRequestIsCurrent(request)) return null;
      if (!result) return null;
      if (result.error) { $('find-result').textContent = result.error; syncFindMachine(); return null; }
      return result.matches;
    });
    findPending = { request, promise };
    syncFindMachine();
    return promise;
  }
  let match;
  while (result.length < 2000 && (match = search.exec(source))) {
    result.push({ from: match.index, to: match.index + match[0].length });
    if (!match[0].length) search.lastIndex += source.codePointAt(search.lastIndex) > 0xffff ? 2 : 1;
  }
  return result;
}
function receiveFind(request, apply) {
  const result = findMatches(request), version = findVersion;
  const receive = found => {
    if (!found || version !== findVersion || !findRequestIsCurrent(request)) return;
    matches = found;
    findResultsFor = request;
    apply();
  };
  if (result instanceof Promise) return result.then(receive);
  receive(result);
}
function findCountLabel(count) { return count >= 2000 ? '2,000+' : String(count); }
function updateFind(restoredIndex = 0, { reveal = true, last = false } = {}) {
  const request = findRequest(), { query } = request;
  return receiveFind(request, () => {
    findIndex = -1;
    if (!query) { $('find-result').textContent = ''; clearHighlights(); syncFindMachine(); return; }
    if (matches.length) {
      findIndex = last ? matches.length - 1
        : Number.isInteger(restoredIndex) ? Math.max(0, Math.min(restoredIndex, matches.length - 1)) : 0;
      showFindMatch(reveal);
    } else { $('find-result').textContent = 'No matches'; clearHighlights(); syncFindMachine(); }
  });
}
function refreshFindOffsets(direction) {
  // Edits can shift every match. Recompute from the live content before the
  // next jump instead of selecting through stale byte offsets, then resume
  // from the caret so a prefix edit lands on the nearest real hit.
  const anchor = documentMode === 'source' ? sourceCaret($('document-source')).head : Math.max(0, editor?.getSelection()?.head ?? 0);
  return receiveFind(findRequest(), () => {
    if (direction > 0) {
      const first = matches.findIndex(match => match.from >= anchor);
      findIndex = first < 0 ? -1 : first - 1;
    } else {
      let last = -1;
      matches.forEach((match, index) => { if (match.to <= anchor) last = index; });
      findIndex = last < 0 ? 0 : last + 1;
    }
    syncFindMachine();
  });
}
function positionSourceFindOverlay() {
  const overlay = $('source-find-overlay'), input = $('document-source');
  if (!overlay.hidden) overlay.firstElementChild.style.transform = `translate(${-input.scrollLeft}px,${-input.scrollTop}px)`;
}
function paintSourceFindMatch(match, reveal = false) {
  if (virtualSource) { virtualSource.match(match, reveal); return; }
  const input = $('document-source');
  const rects = sourceMatchRects(input, match);
  const first = rects[0], overlay = $('source-find-overlay');
  if (reveal) revealSourceRange(input, match, first || null);
  overlay.hidden = !first;
  if (!first) return;
  const marks = document.createDocumentFragment();
  for (const rect of rects) {
    const mark = document.createElement('span');
    Object.assign(mark.style, {
      left: `${rect.left}px`, top: `${rect.top}px`,
      width: `${Math.max(2, rect.right - rect.left)}px`, height: `${rect.bottom - rect.top}px`
    });
    marks.append(mark);
  }
  overlay.firstElementChild.replaceChildren(marks);
  positionSourceFindOverlay();
}
function activeFindMatch() {
  return findRequestIsCurrent(findResultsFor) ? matches[findIndex] : null;
}
function activeSourceFindMatch() {
  return documentMode === 'source' ? activeFindMatch() : null;
}
function syncModeFindHighlight() {
  const match = activeFindMatch();
  if (!match) return;
  if (documentMode === 'source') scheduleSourceFindLayout();
  else editor?.highlightRange?.(match.from, match.to);
}
let sourceFindLayoutFrame = 0;
function scheduleSourceFindLayout() {
  if (sourceFindLayoutFrame || !activeSourceFindMatch()) return;
  sourceFindLayoutFrame = requestAnimationFrame(() => {
    sourceFindLayoutFrame = 0;
    const match = activeSourceFindMatch();
    if (match) paintSourceFindMatch(match);
  });
}
$('document-source').addEventListener('scroll', positionSourceFindOverlay, { passive: true });
new ResizeObserver(scheduleSourceFindLayout).observe($('document-source'));
function syncFindSourceHint() {
  const button = $('find-show-source'), match = activeFindMatch();
  button.hidden = !match || documentMode === 'source' || editor?.sourceRangeVisible?.(match.from, match.to) !== false;
  if (!activeSourceFindMatch()) $('source-find-overlay').hidden = true;
}
$('find-show-source').onclick = () => {
  const match = activeFindMatch(), request = findResultsFor;
  if (!match) return;
  setDocumentMode('source');
  requestAnimationFrame(() => {
    if (findResultsFor !== request || activeFindMatch() !== match || documentMode !== 'source') return;
    paintSourceFindMatch(match, true);
    focusSource();
  });
};
function nextFind(direction) {
  if (findQueryTimer) return updateFind(0, { last: direction < 0 });
  const query = $('find-input').value;
  if (!query) { cancelFindSearch(); matches = []; findIndex = -1; $('find-result').textContent = ''; clearHighlights(); syncFindMachine(); return; }
  if (findRequestIsCurrent(findPending?.request)) {
    const { request, promise } = findPending;
    const version = findVersion;
    return promise.then(found => { if (found && version === findVersion && findResultsFor === request && findRequestIsCurrent(request)) nextFind(direction); });
  }
  clearTimeout(findRefreshTimer);
  if (!findRequestIsCurrent(findResultsFor)) {
    const refreshed = refreshFindOffsets(direction);
    if (refreshed instanceof Promise) {
      const version = findVersion, request = findPending.request;
      return refreshed.then(() => { if (findVersion === version && findResultsFor === request && findRequestIsCurrent(request)) nextFind(direction); });
    }
  }
  if (!findRequestIsCurrent(findResultsFor)) return;
  if (!matches.length) { findIndex = -1; $('find-result').textContent = 'No matches'; clearHighlights(); syncFindMachine(); return; }
  findIndex = (findIndex + direction + matches.length) % matches.length;
  showFindMatch(true);
}
function showFindMatch(reveal) {
  const match = activeFindMatch();
  if (!match) return;
  // Focus stays in the find field: the editor selection is revealed without
  // stealing the caret, and a mirrored highlight keeps the hit visible while
  // the input owns focus.
  if (documentMode === 'source') paintSourceFindMatch(match, reveal);
  else {
    if (reveal) editor?.selectRange(match.from, match.to, false);
    editor?.highlightRange?.(match.from, match.to);
  }
  $('find-result').textContent = `${findIndex + 1} / ${findCountLabel(matches.length)}`;
  syncFindMachine();
}
function refreshFindAfterEdit() {
  if ($('find-bar').hidden) return;
  const query = $('find-input').value;
  if (!query) return;
  const previous = findRequestIsCurrent(findResultsFor, { ignoreBuffer: true }) ? matches[findIndex] : null;
  const anchor = previous ? previous.from : documentMode === 'source' ? sourceCaret($('document-source')).head : Math.max(0, editor?.getSelection()?.head ?? 0);
  return receiveFind(findRequest(query), () => {
    if (!matches.length) { findIndex = -1; $('find-result').textContent = 'No matches'; clearHighlights(); syncFindMachine(); return; }
    let index = matches.findIndex(match => match.from >= anchor);
    if (index < 0) index = matches.length - 1;
    findIndex = index;
    if (documentMode === 'source') paintSourceFindMatch(matches[findIndex]);
    else editor?.highlightRange?.(matches[findIndex].from, matches[findIndex].to);
    $('find-result').textContent = `${findIndex + 1} / ${findCountLabel(matches.length)}`;
    syncFindMachine();
  });
}
function scheduleFindRefresh() {
  if ($('find-bar').hidden) return;
  clearHighlights();
  if (findQueryTimer) return;
  clearTimeout(findRefreshTimer);
  findRefreshTimer = setTimeout(() => { findRefreshTimer = 0; refreshFindAfterEdit(); }, 140);
  if ($('find-input').value && $('find-input').getAttribute('aria-invalid') !== 'true') $('find-result').textContent = 'Searching…';
  syncFindMachine();
}
function closeFind() {
  cancelFindSearch();
  findMachine.send('CLOSE');
  $('find-bar').hidden = true; $('replace-bar').hidden = true; syncDocumentChrome(); clearHighlights();
  if (documentMode === 'source') focusSource();
  else editor?.focus();
  syncFindControl(); syncFindMachine();
}
function toggleFocus() { document.body.classList.toggle('focus-mode'); }
function setDocumentWidth(full, persist = true) {
  const restore = captureReadingPosition();
  wideLayout = Boolean(full);
  root.dataset.documentWidth = wideLayout ? 'full' : 'centered';
  $('preference-width').disabled = wideLayout;
  $('preference-width').title = wideLayout ? 'Switch to centered width to adjust the text column' : 'Auto sizes the column to the reading font';
  const button = $('width-toggle');
  const label = wideLayout ? 'Use centered document width' : 'Use full document width';
  button.setAttribute('aria-pressed', String(wideLayout));
  button.setAttribute('aria-label', label);
  button.title = label;
  button.querySelector('use').setAttribute('href', wideLayout ? '#i-width-contract' : '#i-width-expand');
  const menuText = button.querySelector('.menu-text');
  if (menuText) menuText.textContent = wideLayout ? 'Centered document width' : 'Full document width';
  restore?.();
  if (persist) preferences.set('wideLayout', wideLayout);
}
function toggleDocumentWidth() { setDocumentWidth(!wideLayout); }
function closeAllMenus(returnFocus = false) {
  closePreferencesPanel(returnFocus);
  for (const id of ['open-menu', 'edit-menu', 'application-view-menu', 'go-menu', 'help-menu', 'document-mode-menu', 'document-more-menu', 'open-recent-menu', 'tree-menu', 'tab-context-menu']) {
    const menu = $(id);
    if (menu && !menu.hidden) {
      // Read focus before hiding: hiding a menu whose container itself holds
      // focus moves focus to the body, and the trigger would never get it back.
      const hadFocus = returnFocus && menu.contains(document.activeElement);
      const trigger = document.querySelector(`[aria-controls="${id}"]`);
      menu.hidden = true;
      trigger?.setAttribute('aria-expanded', 'false');
      if (hadFocus) trigger?.focus();
    }
  }
  if ([...document.querySelectorAll('.menu')].some(menu => !menu.hidden)) syncMenuMachine();
  else menuMachine.send('CLOSE');
}
function setupMenu(triggerId, menuId) {
  const trigger = $(triggerId), menu = $(menuId);
  if (!trigger || !menu) return;
  const items = () => [...menu.querySelectorAll('.menu-item:not([hidden]):not(:disabled)')].filter(item => item.closest('[role=menu]') === menu);
  function openMenu(pointerOpen = false) {
    const wasHidden = menu.hidden;
    closeAllMenus();
    if (!wasHidden) return;
    menu.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    menuMachine.send('OPEN', { id: menuId, pointer: pointerOpen });
    // A pointer-opened menu takes focus itself. Focusing the first row would
    // paint a focus ring on an item the pointer is nowhere near; hover is the
    // only state a pointer user should see until they move. Keyboard opens
    // still land on the first item so arrows, Home and End start from it.
    if (pointerOpen) { menu.tabIndex = -1; menu.focus({ preventScroll: true }); }
    else (menu.querySelector('input,select') || items()[0])?.focus();
  }
  // A keyboard activation (Enter/Space) also fires click, but with detail 0.
  trigger.addEventListener('click', event => { event.stopPropagation(); menu.hidden ? openMenu(event.detail > 0) : closeAllMenus(true); });
  trigger.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' && menu.hidden) { event.preventDefault(); openMenu(); }
    else if (event.key === 'Escape' && !menu.hidden) { event.preventDefault(); closeAllMenus(true); }
  });
  menu.addEventListener('keydown', event => {
    if (event.target.matches('input,select,summary') && event.key !== 'Escape') return;
    const list = items();
    const current = list.indexOf(document.activeElement);
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeAllMenus(true); }
    else if (event.key === 'ArrowDown') { event.preventDefault(); const start = current < 0 ? -1 : current; list[(start + 1 + list.length) % list.length]?.focus(); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); const start = current < 0 ? 0 : current; list[(start - 1 + list.length) % list.length]?.focus(); }
    else if (event.key === 'Home') { event.preventDefault(); list[0]?.focus(); }
    else if (event.key === 'End') { event.preventDefault(); list[list.length - 1]?.focus(); }
    else if (event.key === 'Tab') { const trigger = document.querySelector(`[aria-controls="${menuId}"]`); closeAllMenus(); trigger?.focus({ preventScroll: true }); }
  });
  menu.addEventListener('click', event => {
    if (!event.target.closest('.menu-item') || event.target.closest('#open-recent-button')) return;
    setTimeout(() => {
      const dialogOpen = Boolean(document.querySelector('dialog[open]'));
      const triggerForMenu = document.querySelector(`[aria-controls="${menuId}"]`);
      menu.hidden = true;
      triggerForMenu?.setAttribute('aria-expanded', 'false');
      if (!dialogOpen && menu.contains(document.activeElement)) triggerForMenu?.focus();
    }, 0);
  });
}
document.addEventListener('pointerdown', event => {
  if (!event.target.closest('.menu') && !event.target.closest('[aria-haspopup]')) closeAllMenus();
});
// A hover-opened menu leaves focus in the document. Typing or navigating then
// dismisses it instead of leaving it floating over the editor.
document.addEventListener('keydown', event => {
  if (menuMachine.state !== 'open') return;
  if (event.target.closest?.('.menu')) return;
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
  // Enter/Space on a menu trigger must reach its own click handler so an
  // already-open hover menu toggles closed instead of closing and reopening.
  if ((event.key === 'Enter' || event.key === ' ') && event.target.closest?.('[aria-haspopup]')) return;
  if (event.key === 'Escape' || event.key.length === 1 || ['Backspace', 'Delete', 'Enter', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) closeAllMenus();
}, true);

// The document preferences panel owns its own open/close behaviour; every
// other popup is still a menu.

$('home').onclick = goHome;
$('open-file').onclick = $('welcome-open').onclick = openEntry;
$('open-folder').onclick = $('welcome-open-folder').onclick = openFolderEntry;
$('picker-toggle').onclick = () => { toggleFilePicker(); };
$('open-file').addEventListener('keydown', event => {
  if (event.altKey && event.key === 'ArrowDown') { event.preventDefault(); $('menu-file-button').click(); }
});
$('open-parent').onclick = () => pickerListing?.parent && browseTo(pickerListing.parent).catch(toast);
$('open-go').onclick = () => browseTo($('open-path').value.trim()).catch(toast);
$('open-path').onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); browseTo($('open-path').value.trim()).catch(toast); } };
$('open-path').addEventListener('input', () => {
  pickerSelection = null;
  $('open-items').querySelectorAll('.file-dialog-item').forEach(item => item.setAttribute('aria-selected', 'false'));
  pickerHint('Select a Markdown file or folder');
});
$('open-dialog').addEventListener('keydown', event => { if (event.altKey && event.key === 'ArrowLeft' && pickerListing?.parent) { event.preventDefault(); browseTo(pickerListing.parent).catch(toast); } });
$('open-confirm').onclick = confirmOpenPicker;
$('open-cancel').onclick = $('open-dialog-close').onclick = () => $('open-dialog').close();
initializeFileTree();
$('folder-close').onclick = () => { setFolderVisible(false); document.querySelector('[data-dock-tab="files"]')?.focus(); };
for (const tab of document.querySelectorAll('[data-dock-tab]')) {
  tab.addEventListener('click', () => toggleDock(tab.dataset.dockTab));
}
document.querySelector('[data-rail-action="find"]').addEventListener('click', () => {
  const companionFind = $('companion-find');
  if (focusedPane === 'companion' && companionFind) { companionFind.hidden ? openCompanionFind() : closeCompanionFind(true); return; }
  if (companionFind && !companionFind.hidden) { closeCompanionFind(false); return; }
  if (!current.active && activeFolder) { toggleDock('search'); return; }
  if ($('find-bar').hidden) openFind();
  else closeFind();
});
$('dock-open-folder').onclick = openFolderEntry;
$('folder-refresh').onclick = () => {
  if (!activeFolder) return;
  if (!reducedMotion.matches) $('folder-refresh').querySelector('.icon')?.animate?.([
    { transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }
  ], { duration: 180, easing: motionEase });
  return enqueue(() => refreshTreeEntries());
};
$('new').onclick = () => newDocument(); $('new-tab').onclick = () => newDocument(); $('sample').onclick = () => newDocument(true);
$('save').onclick = () => requestSave();
$('outline-find-heading').onclick = () => openCommands('headings');
$('outline-close').onclick = () => { setOutline(false); document.querySelector('[data-dock-tab="outline"]')?.focus(); };
$('width-toggle').onclick = toggleDocumentWidth;
$('zoom-in').onclick = () => zoomWindow(.1); $('zoom-out').onclick = () => zoomWindow(-.1); $('zoom-reset').onclick = () => zoomWindow(0, true);
$('reload').onclick = () => {
  const owner = current;
  return enqueue(async () => {
    if (owner !== current || !owner.path) return false;
    documentSessions.cancelAutoSave(owner);
    await documentSessions.waitForSave(owner);
    if (owner !== current || !owner.path) return false;
    let confirmed = false;
    try {
      confirmed = await allowDiscard();
    } finally {
      if (!confirmed) scheduleAutomaticSave(owner);
    }
    return confirmed && openPath(owner.path, true);
  });
}; $('dismiss-disk').onclick = () => { diskBannerDismissedFor = current.documentId || current.path || null; $('disk-banner').hidden = true; syncDocumentChrome(); if (documentMode === 'source') focusSource(); else $('reader-scroll').focus({ preventScroll: true }); };
$('find-input').oninput = () => {
  clearTimeout(findQueryTimer);
  if (documentBuffer(current).length < 64 * 1024 || !$('find-input').value) {
    findQueryTimer = 0;
    updateFind();
    return;
  }
  cancelFindSearch();
  $('find-input').removeAttribute('aria-invalid');
  clearHighlights();
  $('find-result').textContent = 'Searching…';
  const owner = current;
  findQueryTimer = setTimeout(() => {
    findQueryTimer = 0;
    if (current === owner && !$('find-bar').hidden) updateFind();
  }, 85);
  syncFindMachine();
};
$('find-next').onclick = () => nextFind(1); $('find-previous').onclick = () => nextFind(-1); $('find-close').onclick = closeFind;
$('find-input').onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); nextFind(event.shiftKey ? -1 : 1); } };
function followHeadingLink(fragment) {
  // Explicit navigation needs current heading IDs even while the outline is
  // closed and its normal background refresh is deferred.
  refreshEditorOutline(true);
  let id; try { id = decodeURIComponent(fragment.replace(/^#/, '')); } catch { return; }
  const heading = outlineEntries.find(entry => entry.id === id) ||
    outlineEntries.find(entry => entry.id === `doc-${id}`);
  if (heading) { rememberPlace(); jumpToSource(headingCaretOffset(heading.offset)); heading.element?.scrollIntoView({ block: 'start' }); }
  else {
    const target = $('preview').querySelector('#' + CSS.escape(id));
    if (target) { rememberPlace(); target.scrollIntoView({ block:'start' }); }
  }
}
const MARKDOWN_LINK_PATH = /\.(?:md|markdown|mdown|mdtxt)$/i;
const EXECUTABLE_ATTACHMENT_PATH = /\.(?:app|appimage|bat|cmd|com|command|csh|desktop|dll|dmg|exe|hta|jar|jnlp|js|jse|ksh|lnk|mjs|msi|msp|pkg|ps1|run|scr|sh|url|vb|vbe|vbs|wsf|wsh|zsh)$/i;
async function openDocumentLink(documentId, href) {
  const path = await invoke('resolve_document_link', { documentId, link: href });
  if (MARKDOWN_LINK_PATH.test(path)) {
    if (!await openPath(path)) return;
    const fragment = href.indexOf('#');
    if (fragment >= 0) {
      const target = current;
      // Existing tabs restore their saved scroll on the next frame. Let that
      // finish before the explicit fragment navigation takes precedence.
      await new Promise(resolve => requestAnimationFrame(resolve));
      if (current === target) followHeadingLink(href.slice(fragment));
    }
    return;
  }
  const name = path.split(/[\\/]/).pop() || href;
  const executable = EXECUTABLE_ATTACHMENT_PATH.test(path);
  const choices = executable
    ? [{ label: 'Cancel', value: 'cancel' }, { label: 'Reveal in folder', value: 'reveal' }]
    : [{ label: 'Cancel', value: 'cancel' }, { label: 'Reveal in folder', value: 'reveal' }, { label: 'Open externally', value: 'open' }];
  const message = executable
    ? `“${name}” is an executable or script file and will not be launched directly. You can reveal it in your file manager instead.`
    : `“${name}” is not a Markdown document. Open it with the system default application or reveal it in your file manager?`;
  const choice = await ask('Open local attachment?', message, choices);
  if (choice === 'open') await invoke('open_document_attachment', { documentId, link: href, reveal: false });
  else if (choice === 'reveal') await invoke('open_document_attachment', { documentId, link: href, reveal: true });
}
function followPreviewLink(anchor) {
  const href = anchor.getAttribute('href'); if (!href) return;
  if (href.startsWith('#')) followHeadingLink(href);
  else if (/^(https?:|mailto:)/i.test(href)) invoke('open_link', { url: href }).catch(toast);
  else { const documentId = current.documentId; enqueue(() => openDocumentLink(documentId, href)); }
}
// Images pasted or dropped into a document are saved beside its Markdown file
// and inserted as a Markdown image link. Clipboard screenshots arrive either
// as a File item or, in some webviews, as an HTML data URL; both are accepted.
const MAX_PASTED_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp|svg)$/i;
const CLIPBOARD_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp']);
function isImagePath(path) { return IMAGE_PATH.test(String(path || '')); }
function imageCanBeAdded() {
  return Boolean(current.active && current.path && current.writable !== false && !documentReadOnly && !transitionLocked && editor && focusedPane !== 'companion');
}
function imageReadonlyMessage() {
  if (transitionLocked) return 'Wait for the current change to finish before adding images.';
  if (focusedPane === 'companion') return 'Focus the main document before adding images.';
  if (!current.path) return 'Save the document before adding images.';
  if (!editor) return 'This document cannot be edited here; images cannot be inserted.';
  if (documentReadOnly) return 'Turn off read-only before adding images.';
  return 'Filesystem permissions prevent adding images beside this document.';
}
function imageDropInsertion() {
  if (documentMode === 'source') return sourceCaret($('document-source'));
  return editor?.getSelection?.() || { anchor: current.content.length, head: current.content.length };
}
function readFileBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const value = String(reader.result || ''), comma = value.indexOf(',');
      if (comma < 0) reject(new Error('The pasted image could not be read.'));
      else resolve(value.slice(comma + 1));
    };
    reader.onerror = () => reject(reader.error || new Error('The pasted image could not be read.'));
    reader.readAsDataURL(file);
  });
}
function clipboardImagePayload(event) {
  const data = event.clipboardData;
  if (!data) return null;
  let text = '';
  try { text = data.getData('text/plain'); } catch {}
  if (text) return null;
  const items = Array.from(data.items || []);
  for (const item of items) {
    if (item.kind === 'file' && CLIPBOARD_IMAGE_TYPES.has(String(item.type).toLowerCase())) {
      const file = item.getAsFile();
      if (file) return { file, mime: String(file.type || 'image/png').toLowerCase() };
    }
  }
  for (const file of Array.from(data.files || [])) {
    if (CLIPBOARD_IMAGE_TYPES.has(String(file.type).toLowerCase())) return { file, mime: String(file.type || 'image/png').toLowerCase() };
  }
  // Some native webviews expose an image copied from another app only as an
  // HTML data URL. Keep that path narrow: the first raster image only.
  let html = '';
  try { html = data.getData('text/html'); } catch {}
  const match = /<img\b[^>]*\bsrc\s*=\s*["'](data:image\/(png|jpe?g|gif|webp);base64,([^"']+))["']/i.exec(html || '');
  if (!match) return null;
  const mime = `image/${match[2].toLowerCase()}`;
  return { data: match[3], mime, size: Math.floor(match[3].length * 3 / 4) };
}
function insertSourceImageMarkdown(markdown, selection) {
  if (virtualSource) return replaceSourceText(Math.min(selection.anchor, selection.head), Math.max(selection.anchor, selection.head), markdown);
  const input = $('document-source');
  const length = input.value.length;
  const anchor = Math.max(0, Math.min(Number(selection?.anchor ?? length), length));
  const head = Math.max(0, Math.min(Number(selection?.head ?? length), length));
  const from = Math.min(anchor, head), to = Math.max(anchor, head);
  editor.setSourceSelection?.({ anchor: from, head: to });
  editor.checkpoint?.();
  input.focus();
  input.setSelectionRange(from, to);
  input.setRangeText(markdown, from, to, 'end');
  input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: markdown }));
  return true;
}
function insertImageMarkdown(markdown, selection) {
  if (documentMode === 'source' && editor) return insertSourceImageMarkdown(markdown, selection);
  if (documentMode === 'reading') setDocumentMode('edit');
  if (!editor) return false;
  const length = current.content.length;
  const anchor = Math.max(0, Math.min(Number(selection?.anchor ?? length), length));
  const head = Math.max(0, Math.min(Number(selection?.head ?? length), length));
  return Boolean(editor.insertMarkdown?.(markdown, { anchor, head }));
}
function imageTargetCheckpoint() {
  const mode = documentMode, mounted = editor, { anchor, head } = imageDropInsertion();
  return () => {
    if (mode !== documentMode || editor !== mounted || editor?.previewTarget?.()) return false;
    const live = imageDropInsertion();
    return live.anchor === anchor && live.head === head;
  };
}
async function finishImageInsertion(saved, owner, documentPath, content, selection, targetCurrent) {
  if (!saved || typeof saved.name !== 'string' || !saved.name) throw new Error('The image could not be saved beside the document.');
  const markdown = `![](${saved.name})`;
  if (current === owner && current.active && current.path === documentPath && current.content === content && targetCurrent() && imageCanBeAdded() && insertImageMarkdown(markdown, selection)) {
    status('Image added beside the document');
    return true;
  }
  const canInsert = () => current === owner && current.active && current.path === documentPath && imageCanBeAdded();
  const actions = [
    { label: 'Dismiss', value: 'cancel' },
    { label: 'Copy Markdown link', value: 'copy', style: 'suggested' }
  ];
  if (canInsert()) actions.push({ label: 'Insert at current cursor', value: 'insert' });
  const choice = await ask('Image saved', `“${saved.name}” was saved beside the original document. Its Markdown link is ready to insert.`, actions);
  if (choice === 'insert') {
    if (canInsert() && insertImageMarkdown(markdown, imageDropInsertion())) {
      status('Image added beside the document');
      return true;
    }
    toast('The document became unavailable. The image file is still saved.');
  }
  if (choice === 'copy') { await navigator.clipboard.writeText(markdown); toast('Markdown image link copied.'); }
  return false;
}
async function saveClipboardImage(payload, selection) {
  const targetCurrent = imageTargetCheckpoint();
  const owner = current;
  const documentPath = owner.path, content = owner.content;
  const data = payload.file ? await readFileBase64(payload.file) : payload.data;
  const size = payload.file ? payload.file.size : payload.size;
  if (size > MAX_PASTED_IMAGE_BYTES) throw new Error("The pasted image exceeds Spelt's 10 MB image limit.");
  const saved = await invoke('save_pasted_image', { documentId: owner.documentId, data, mime: payload.mime });
  return finishImageInsertion(saved, owner, documentPath, content, selection, targetCurrent);
}
async function importDroppedImage(path, selection) {
  const targetCurrent = imageTargetCheckpoint();
  const owner = current, documentPath = owner.path, content = owner.content;
  const saved = await invoke('import_document_image', { documentId: owner.documentId, path });
  return finishImageInsertion(saved, owner, documentPath, content, selection, targetCurrent);
}
async function addDroppedPaths(paths, position) {
  const images = [], others = [];
  for (const path of Array.isArray(paths) ? paths : []) if (typeof path === 'string' && path) (isImagePath(path) ? images : others).push(path);
  if (images.length) {
    if (!current.active) toast('Open a Markdown document before dropping an image.');
    else if (!imageCanBeAdded()) toast(imageReadonlyMessage());
    else {
      let insertion;
      if (documentMode === 'reading') {
        // Dropping while reading is an explicit insertion request. Edit mode
        // restores its last caret, which may be anywhere; append the image
        // rather than silently splicing it into an old selection.
        setDocumentMode('edit');
        insertion = { anchor: current.content.length, head: current.content.length };
      } else if (documentMode === 'edit' && position) {
        // Native file-drop coordinates are physical pixels.
        const left = position.x / devicePixelRatio, top = position.y / devicePixelRatio;
        const hit = document.elementFromPoint(left, top);
        const offset = hit?.closest('#preview .ProseMirror') && editor?.sourceAtCoords?.({ left, top });
        if (!Number.isInteger(offset)) {
          toast('Drop the image in editable text.');
        } else {
          editor.selectRange?.(offset);
          insertion = { anchor: offset, head: offset };
        }
      } else if (documentMode === 'edit' && editor?.previewTarget?.()) {
        toast('Choose an editable position for the image.');
      } else {
        insertion = imageDropInsertion();
      }
      for (const path of insertion ? images : []) {
        try { if (!await importDroppedImage(path, insertion)) break; }
        catch (error) { toast(error); break; }
        insertion = imageDropInsertion();
      }
    }
  }
  for (const path of others) requestOpenLocation(path);
}
function updateDropOverlay(paths) {
  const list = Array.isArray(paths) ? paths.filter(path => typeof path === 'string' && path) : [];
  const imageOnly = list.length > 0 && list.every(isImagePath);
  const add = imageOnly && current.active && imageCanBeAdded();
  $('drop-overlay').querySelector('h2').textContent = add ? 'Drop to add image' : 'Drop to open';
  $('drop-overlay').querySelector('p').textContent = add ? 'Saves beside the document and inserts a Markdown image link.' : 'One Markdown file. No setup.';
}
document.addEventListener('paste', event => {
  if (event.defaultPrevented || !current.active) return;
  const target = event.target;
  const inSource = target === $('document-source') || target?.closest?.('#document-source,#virtual-source');
  const inPreview = target?.closest?.('#preview');
  const readingSurface = documentMode === 'reading' && (target === document.body || target === document.documentElement || target?.closest?.('#reader-scroll'));
  if (!inSource && !inPreview && !readingSurface) return;
  const payload = clipboardImagePayload(event);
  if (!payload) return;
  event.preventDefault();
  event.stopPropagation();
  if (inPreview && documentMode === 'edit' && editor?.previewTarget?.()) return;
  if (!imageCanBeAdded()) { toast(imageReadonlyMessage()); return; }
  if (!CLIPBOARD_IMAGE_TYPES.has(payload.mime)) { toast('Paste a PNG, JPEG, GIF, or WebP image.'); return; }
  const selection = inSource ? sourceCaret($('document-source'))
    : documentMode === 'reading' ? { anchor: current.content.length, head: current.content.length }
    : editor?.getSelection?.() || { anchor: current.content.length, head: current.content.length };
  if (documentMode === 'reading') setDocumentMode('edit');
  void saveClipboardImage(payload, selection).catch(toast);
}, true);

// ProseMirror's macOS keymap handles Ctrl+H as deletion before the
// document-level Replace shortcut can run. Keep Folio's shortcut consistent
// while the formatted editor has focus.
document.addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey &&
      event.key.toLowerCase() === 'h' && event.target.closest?.('#preview .ProseMirror') &&
      !event.target.closest('input,textarea') && !$('editor-action-dialog').open) {
    event.preventDefault();
    event.stopPropagation();
    openReplace();
  }
}, true);
// Capture application-wide shortcuts before inputs and editor widgets can stop
// key events. A native window must still be focused to receive these events.
window.addEventListener('keydown', event => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing || event.keyCode === 229) return;
  const key = event.key.toLowerCase();
  let action;
  if (event.shiftKey && key === 'p') action = () => $('command-dialog').open ? $('command-dialog').close() : openCommands();
  else if (!event.shiftKey && key === 'k' && documentMode === 'edit' && documentWritable() &&
      event.target.matches?.('#preview .ProseMirror') && !document.querySelector('dialog[open]')) {
    action = () => editor?.command('link');
  }
  else if (event.code === 'Equal' || event.code === 'NumpadAdd' || key === '+' || key === '=') action = () => event.shiftKey ? zoomText(1) : zoomWindow(.1);
  else if (event.code === 'Minus' || event.code === 'NumpadSubtract' || key === '-' || key === '_') action = () => event.shiftKey ? zoomText(-1) : zoomWindow(-.1);
  else if (event.code === 'Digit0' || event.code === 'Numpad0' || key === '0') action = () => event.shiftKey ? zoomText(0, true) : zoomWindow(0, true);
  if (!action) return;
  event.preventDefault(); event.stopPropagation(); action();
}, true);
document.addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229) return;
  const control = event.ctrlKey || event.metaKey;
  if (control && !event.altKey && event.shiftKey && event.key.toLowerCase() === 'a') { event.preventDefault(); openCommands('documents'); return; }
  if (event.defaultPrevented) return;
  if (!control && event.altKey && !event.shiftKey && ['ArrowLeft','ArrowRight'].includes(event.key) && !document.querySelector('dialog[open]')) {
    event.preventDefault();
    navigateDocumentHistory(event.key === 'ArrowLeft' ? -1 : 1);
    return;
  }
  if (!control && !['Escape', 'F11', 'F6'].includes(event.key)) return;
  // Any modal dialog owns the keyboard. Keeping a hard-coded list here let
  // shortcuts fire behind Folio Lab, the tree-move dialog and the diagram
  // viewer.
  if (document.querySelector('dialog[open]')) return;
  if (event.key === 'Escape') {
    if ($('companion-find') && !$('companion-find').hidden && $('find-bar').hidden) { closeCompanionFind(false); return; }
    if (!$('find-bar').hidden) closeFind();
    else if (document.body.classList.contains('focus-mode')) document.body.classList.remove('focus-mode');
    else if (narrowDrawers() && dockVisible && document.activeElement?.closest?.('.navigation-rail,#outline,#file-browser,#folder-search')) {
      dockVisible = false; renderNavigationDock();
      document.querySelector(`[data-dock-tab="${dockTab}"]`)?.focus();
    }
    return;
  }
  if (event.key === 'F11') { event.preventDefault(); invoke('toggle_fullscreen').catch(toast); return; }
  if (event.key === 'F6' && companionDocument) { event.preventDefault(); switchReadingPane(); return; }
  if (!control) return;
  const key = event.key.toLowerCase();
  if (key === ',' && !event.altKey && !event.shiftKey) {
    event.preventDefault();
    if ($('view-menu').hidden) openPreferencesPanel();
    else closePreferencesPanel(true);
    return;
  }
  if (!event.altKey && !event.shiftKey && key === 'g' && current.active) { event.preventDefault(); goToLine(); return; }
  if (!event.altKey && !event.shiftKey && key === 'p') { event.preventDefault(); openCommands('files'); return; }
  if (!event.altKey && !event.shiftKey && ['1','2','3'].includes(key) && current.active) { event.preventDefault(); setDocumentMode({1:'reading',2:'edit',3:'source'}[key]); return; }
  if (!event.altKey && key === '\\' && current.active) { event.preventDefault(); companionDocument ? closeReadingCompanion() : showReadingCompanion(); return; }
  if (key === 't') { event.preventDefault(); event.shiftKey ? enqueue(reopenDocument) : newDocument(); return; }
  if (event.ctrlKey && !event.metaKey && !event.altKey && key === 'tab' && documents.size) {
    event.preventDefault();
    const tabs = [...documents.values()], index = tabs.indexOf(current);
    const target = tabs[(index + (event.shiftKey ? -1 : 1) + tabs.length) % tabs.length];
    // The editor is rebuilt during activation, so focus would otherwise fall
    // to <body> and swallow the next keystroke. Return it to the new document
    // when the shortcut was pressed from the document surface.
    const wasEditing = Boolean(document.activeElement?.closest?.('#preview .ProseMirror')) || document.activeElement?.id === 'reader-scroll' || document.activeElement?.closest?.('#document-source,#virtual-source');
    enqueue(async () => {
      if (!(await activateDocument(target))) return;
      if (!wasEditing) return;
      if (documentMode === 'source') focusSource();
      else editor?.focus();
    });
    return;
  }
  if (key === 'a' && !event.altKey && !event.shiftKey && !event.isComposing &&
      current.active && (editor || documentMode === 'source') &&
      !event.target.matches('input,textarea,select') && !event.target.isContentEditable) {
    event.preventDefault();
    void editClipboard('select-all');
    return;
  }
  if (key === 'z' || key === 'y') {
    if (event.target.matches('input,textarea,select') || event.target.closest?.('#view-menu')) return;
    event.preventDefault(); enqueue(() => undoRedo(key === 'y' || event.shiftKey));
  }
  else if (key === 'o') { event.preventDefault(); event.shiftKey ? openFolderEntry() : openEntry(); }
  else if (key === 'b' && editor && (event.target.closest?.('#preview .ProseMirror') || event.target.closest?.('#preview'))) { event.preventDefault(); editor.command('bold'); }
  else if (key === 'b' && !event.target.closest?.('#preview .ProseMirror')) { event.preventDefault(); toggleDock('files'); }
  else if (key === 'n') { event.preventDefault(); newDocument(); }
  else if (key === 's') { event.preventDefault(); requestSave(event.shiftKey); }
  else if (key === 'f') { event.preventDefault(); event.shiftKey ? openFolderSearch() : openFind(); }
  else if (key === 'h') { event.preventDefault(); openReplace(); }
  else if (key === 'w') { event.preventDefault(); closeDocument(); }
  else if (key === 'q') { event.preventDefault(); requestQuit(); }
});
let quitRequestInFlight = false;
// Ask the backend to run its sequential per-window close/quit sequence. This
// must not close the focused window or bypass the remaining workspaces.
async function requestQuit() {
  if (quitRequestInFlight) return false;
  quitRequestInFlight = true;
  try { await invoke('request_quit'); return true; }
  catch (error) { toast(error); return false; }
  finally { quitRequestInFlight = false; }
}
async function requestClose(event) {
  const token = event?.payload?.quitToken;
  if (Number.isFinite(token)) return closeForQuit(token);
  return enqueue(async () => {
    // A queued close must re-check at execution time: a transfer/open/new
    // transition may have acquired the window after this close was queued.
    if (transitionLocked) return false;
    const protectWorkspace = documents.size > 0;
    let accepted = false;
    try {
      if (protectWorkspace) setTransitionLocked(true);
      const review = protectWorkspace ? await reviewWindowClose() : { approved: await allowDiscard(), discards: [] };
      if (!review.approved) { await ensureDirtyRecovery(); return false; }
      // Recovery is retired by the backend only after native Destroyed.
      await invoke('close_window', review.discards.length ? { discardRecovery: review.discards } : {});
      accepted = true;
      windowCloseOwned = true;
      return true;
    }
    catch (error) { await ensureDirtyRecovery(); throw error; }
    finally {
      if (protectWorkspace && !accepted) {
        setTransitionLocked(false);
        for (const doc of documents.values()) scheduleAutomaticSave(doc);
      }
    }
  });
}

const SAMPLE = `# A quiet place for your words

Spelt opens **individual Markdown files**. Read comfortably, edit directly, and save right back to disk. Use the document dropdown to choose **Read**, **Edit**, or **Source**. Turn on **Open as read-only** to protect the file in every mode.

## Make yourself at home

Use the dock to search, browse headings and open files. Press **Ctrl+Shift+P** for the command window. Search for a theme and press Enter to apply it.

> [!NOTE]
> When Omarchy is detected, choose the **Omarchy** theme to follow your current desktop palette automatically.

## A few useful shortcuts

| Action | Shortcut |
| :--- | :--- |
| Open a file or folder | Ctrl+O |
| Save | Ctrl+S |
| Zoom the whole app | Ctrl+= / Ctrl+- |
| Change document text size | Ctrl+Shift+= / Ctrl+Shift+- |
| Reset app zoom | Ctrl+0 |

## Plain text, beautifully rendered

- [x] Tables, task lists, and footnotes
- [x] Code with syntax highlighting
- [x] Links and local images
- [ ] Your next idea

\`\`\`rust
fn main() {
    let message = "Hello, Spelt!";
    println!("{message}");
}
\`\`\`

Your files stay yours. This sample is just a starting point.[^1]

[^1]: Editing this sample and pressing Ctrl+S lets you save your own copy.
`;

async function checkDiskChange() {
  if (!current.path || busy || transitionLocked || saveStatus === 'saving' || document.hidden) return;
  const path = current.path, documentId = current.documentId;
  try {
    const changed = await invoke('document_changed', { documentId });
    if (path !== current.path || documentId !== current.documentId || busy || transitionLocked || saveStatus === 'saving') return;
    if (!changed) diskBannerDismissedFor = null;
    const dismissed = diskBannerDismissedFor && diskBannerDismissedFor === (current.documentId || current.path);
    const hidden = !changed || Boolean(dismissed);
    if ($('disk-banner').hidden !== hidden) { $('disk-banner').hidden = hidden; syncDocumentChrome(); }
  } catch {}
}
async function start() {
  initializePanes(); initializeChrome(); initializeFolderSearch();
  $('all-documents').onclick = () => { closeAllMenus(); $('document-more-button').focus(); openCommands('documents'); };
  setTextSize(fontSize, { persist: false, anchor: false, announce: false });
  $('zoom-reset').textContent = `${Math.round(windowZoom * 100)}%`;
  if (windowZoom !== 1) invoke('set_window_zoom', { scale: windowZoom }).catch(toast);
  renderRecent(); setDocumentWidth(wideLayout, false);
  syncOpenAffordance();
  applyReadingFont(readingFont, false);
  if (!window.__TAURI__) { if (selectedTheme === 'omarchy') selectedTheme = 'system'; applyTheme(selectedTheme, false); toast('Open Spelt from your app menu to enable file access.'); return; }
  const [, , , , , bootstrapState] = await Promise.all([
    listen('request-close', requestClose),
    listen('quit-sequence-cancelled', event => cancelQuitClose(event.payload?.quitToken)),
    listen('open-files', event => { for (const path of Array.isArray(event.payload) ? event.payload : []) if (typeof path === 'string' && path) requestOpenLocation(path); }),
    listen('system-theme', event => { omarchy = event.payload; if (selectedTheme === 'omarchy') applyTheme('omarchy', false); else if ($('command-dialog').open) renderCommands(); }),
    listen('update-download-progress', event => { updateState.progress = event.payload || null; if (updateState.downloading) renderUpdateBanner(); }),
    invoke('bootstrap')
  ]);
  const state = bootstrapState || {}; setPlatform(state.platform); nativePlatform = state.platform; omarchy = state.theme;
  if (typeof state.version === 'string' && state.version) appVersion = state.version;
  if (typeof state.installKind === 'string' && state.installKind) appInstallKind = state.installKind;
  appCanSelfUpdate = Boolean(state.canSelfUpdate);
  if (['macos', 'darwin'].includes(nativePlatform)) $('folder-quick-open').querySelector('.tree-shortcut').textContent = '⌘ P';
  $('welcome-open-modifier').textContent = ['macos', 'darwin'].includes(state.platform) ? '⌘' : 'Ctrl';
  const nativeMenuReady = initializeNativeMenu();
  if (preferences.get('theme', null) === null && omarchy?.colors) selectedTheme = 'omarchy';
  if (selectedTheme === 'omarchy' && !omarchy?.colors) selectedTheme = 'system';
  applyTheme(selectedTheme, false);
  syncDockForViewport();
  if (omarchy?.colors && !$('preference-theme').querySelector('[value=omarchy]')) { const option = document.createElement('option'); option.value = 'omarchy'; option.textContent = 'Omarchy'; $('preference-theme').append(option); }
  $('preference-theme').value = selectedTheme;
  await invoke('ready').catch(() => {});
  void nativeMenuReady;
  workspaceWindowLabel = state.windowLabel || 'main';
  const startupLayout = workspaceWindowLabel === 'main' && preferences.get('restoreSession', true) ? restorableWorkspaceLayout() : {};
  const launchPaths = Array.isArray(state.paths) ? state.paths.filter(path => typeof path === 'string' && path) : [];
  if (state.pendingTransfer) {
    await enqueue(() => mountTransferredDocument(state.pendingTransfer));
    for (const path of launchPaths) requestOpenLocation(path);
  }
  else {
    const mainWindow = workspaceWindowLabel === 'main';
    void restoreStartupWorkspace(startupLayout, launchPaths)
      .then(() => mainWindow && reviewRecovery({ quiet: true, defer: true }))
      .catch(toast);
  }
  await window.__TAURI__.webview?.getCurrentWebview?.()?.onDragDropEvent?.(event => {
    const type = event.payload?.type, paths = Array.isArray(event.payload?.paths) ? event.payload.paths : [];
    if (type === 'enter') updateDropOverlay(paths);
    $('drop-overlay').hidden = type !== 'over' && type !== 'enter';
    if (type === 'drop') { $('drop-overlay').hidden = true; void addDroppedPaths(paths, event.payload.position).catch(toast); }
  });
  const idle = window.requestIdleCallback || (callback => setTimeout(callback, 200));
  idle(() => {
    loadAsset('vendor/editor/editor.js').catch(() => {});
    loadAsset('vendor/editor/editor.css', true).catch(() => {});
  });
  setInterval(checkDiskChange, 3000);
  if (workspaceWindowLabel === 'main' && appInstallKind !== 'dev' && updateNotificationsEnabled()) {
    const delay = typeof window.__SPELT_UPDATE_DELAY_MS === 'number' && window.__SPELT_UPDATE_DELAY_MS >= 0
      ? window.__SPELT_UPDATE_DELAY_MS
      : 3000;
    setTimeout(() => { void checkForUpdates({ quiet: true }); }, delay);
  }
}
start().catch(error => { toast(error); console.error(error); });
