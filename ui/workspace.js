'use strict';
const documentSessions = new DocumentSessionRegistry();
const documents = documentSessions.documents, documentSaves = documentSessions.pendingSaves, closedDocuments = [];
let unnamedNumber = 0;
const recoveryWarnings = new Map();
let renderedAutomaticSaveNotice = '';
let availableDrafts = new Map(), renderedRecoveryNotice = '';
// A dismissal acknowledges only the listed revisions. Recovery data stays in
// the native store and is always available through File > Recover documents.
let dismissedDrafts = preferences.get('dismissedRecoveryRevisions', {});
const recoveryWriter = new RecoveryWriter(invoke, (message, documentId, retry = null) => {
  if (message) recoveryWarnings.set(documentId, { message, retry });
  else {
    recoveryWarnings.delete(documentId);
    if (recoveryWriter.states.get(documentId)?.discarded) availableDrafts.delete(documentId);
  }
  renderRecoveryNotice();
  if (documentId && focusedDocument()?.documentId === documentId) updateTitle();
});
function renderRecoveryNotice() {
  const notice = $('recovery-warning');
  const warnings = [...recoveryWarnings];
  const [warningId, warning] = warnings.find(([, entry]) => entry.retry) || warnings[0] || [];
  const message = warning?.message;
  const count = availableDrafts.size;
  const remind = [...availableDrafts].some(([id, revision]) => dismissedDrafts?.[id] !== revision);
  const signature = JSON.stringify([warningId, message, Boolean(warning?.retry), count, remind]);
  if (signature === renderedRecoveryNotice) return;
  renderedRecoveryNotice = signature;
  const hadFocus = notice.contains(document.activeElement);
  notice.replaceChildren();
  notice.hidden = !message && !remind;
  notice.classList.toggle('recovery-reminder', !message);
  notice.setAttribute('role', message ? 'alert' : 'status');
  if (notice.hidden) {
    if (hadFocus) ($('save').hidden ? $('new') : $('save')).focus({ preventScroll: true });
    return;
  }
  const label = document.createElement('span');
  label.textContent = message ? `Recovery protection is unavailable. ${message}` : `${count} unsaved ${count === 1 ? 'draft' : 'drafts'}`;
  notice.append(label);
  const action = (label, run) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button small';
    button.textContent = label;
    button.onclick = async () => {
      button.disabled = true;
      try { await run(); } catch (error) { toast(error); }
      finally { button.disabled = false; }
    };
    notice.append(button);
  };
  if (warning?.retry) action('Retry now', () => recoveryWarnings.get(warningId)?.retry?.());
  if (count) action(message ? 'Recover documents…' : 'Review', reviewRecovery);
  if (!message) {
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'icon-button tiny';
    dismiss.title = 'Dismiss recovery notice';
    dismiss.setAttribute('aria-label', dismiss.title);
    dismiss.append(icon('close'));
    dismiss.onclick = () => {
      dismissedDrafts = Object.fromEntries(availableDrafts);
      preferences.set('dismissedRecoveryRevisions', dismissedDrafts);
      renderRecoveryNotice();
    };
    notice.append(dismiss);
  }
  if (hadFocus) notice.querySelector('button')?.focus({ preventScroll: true });
}
function setDocumentSaveStatus(doc, value) {
  doc.saveStatus = value;
  if (doc.view) doc.view.saveStatus = value;
  if (doc === current) saveStatus = value;
  if (doc === focusedDocument()) updateTitle();
}
function clearDocumentSaveFailure(doc) {
  const previousStatus = saveStatusFor(doc);
  const hadWarning = Boolean(doc.autoSaveFailure);
  const hadError = Boolean(previousStatus?.error || doc.autoSavePaused);
  delete doc.autoSaveFailure;
  doc.autoSavePaused = false;
  if (hadWarning || hadError) setDocumentSaveStatus(doc, previousStatus === 'saving' ? 'saving' : null);
  if (hadWarning) renderAutomaticSaveNotice();
}
function recordAutomaticSaveFailure(doc, failure, automatic) {
  if (!doc.path || !documentIsDirty(doc)) return;
  if (failure.code === 'file_changed') doc.autoSavePaused = true;
  doc.autoSaveFailure = {
    path: doc.path,
    message: failure.message,
    attempts: (doc.autoSaveFailure?.attempts || 0) + (automatic ? 1 : 0)
  };
  renderAutomaticSaveNotice();
}
async function saveDocumentCopy(doc) {
  if (doc === current) finishEditorComposition();
  const path = await invoke('duplicate_document', { documentId: doc.documentId, content: doc.content });
  if (path) { addRecent(path); toast(`Saved a copy to ${path}`); }
  return Boolean(path);
}
function actOnAutomaticSaveFailure(doc, copy) {
  const canAct = () => documentSessions.isLive(doc) && documentIsDirty(doc) &&
    doc.autoSaveFailure?.path === doc.path &&
    !transitionLocked && !busy && !quitCloseState && !windowCloseOwned;
  if (!canAct()) return Promise.resolve(false);
  documentSessions.cancelAutoSave(doc);
  return documentSessions.enqueueSave(doc, () => {
    if (!canAct()) return false;
    return copy ? saveDocumentCopy(doc) : save(false, false, doc);
  }).finally(() => scheduleAutomaticSave(doc));
}
function renderAutomaticSaveNotice() {
  const notice = $('autosave-warning');
  const entries = [...documents.values()].flatMap(doc => {
    const failure = doc.autoSaveFailure;
    return failure && failure.path === doc.path ? [{ doc, failure }] : [];
  });
  const signature = JSON.stringify(entries.map(({ doc, failure }) =>
    [doc.documentId, doc.name, doc.path, doc.autoSavePaused, failure.message]));
  if (signature === renderedAutomaticSaveNotice) return;
  renderedAutomaticSaveNotice = signature;
  const focus = notice.contains(document.activeElement) ? document.activeElement.dataset : null;
  let nextFocus;
  const rows = entries.map(({ doc, failure }) => {
    const row = document.createElement('div');
    row.className = 'workspace-warning';
    const message = document.createElement('span');
    message.setAttribute('role', 'alert');
    const title = doc.autoSavePaused ? 'Automatic saving paused' : 'Automatic save failed';
    message.textContent = `${title} for “${doc.name}” (${doc.path}). ${failure.message}`;
    row.append(message);
    for (const [label, copy] of [['Retry', false], ['Save a copy…', true]]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button small';
      button.textContent = label;
      button.setAttribute('aria-label', `${label} for ${doc.path}`);
      button.dataset.owner = doc.documentId;
      button.dataset.action = label;
      if (focus?.owner === doc.documentId && focus.action === label) nextFocus = button;
      button.onclick = async () => {
        if (button.getAttribute('aria-disabled') === 'true') return;
        button.setAttribute('aria-disabled', 'true');
        try { await actOnAutomaticSaveFailure(doc, copy); }
        catch (error) { toast(error); }
        finally { button.removeAttribute('aria-disabled'); }
      };
      row.append(button);
    }
    return row;
  });
  notice.replaceChildren(...rows);
  notice.hidden = !rows.length;
  if (focus) (nextFocus || notice.querySelector('button') || ($('save').hidden ? $('welcome-open') : $('save')))
    .focus({ preventScroll: true });
}
function documentEdited(doc = current) {
  if (!doc.documentId) return;
  doc.revision = (doc.revision || 0) + 1;
  const dirty = documentIsDirty(doc);
  if (dirty) recoveryWriter.changed(doc, documentBuffer(doc));
  else {
    clearDocumentSaveFailure(doc);
    recoveryWriter.saved(doc, doc.revision);
  }
  // Keep the tab strip mounted when typing changes only the save indicator.
  if (tabDrag?.dragging) tabDrag.needsRender = true;
  else updateTabDirtyState(doc, dirty);
  if (Boolean(doc.path && !dirty) !== restorableDocumentIds.has(doc.documentId)) persistWorkspace();
  // Only the companion's effective document can change its output: following
  // means `current`, pinned means the explicit document.
  if ((companionFollows ? current : companionDocument) === doc) scheduleCompanionRender();
  scheduleAutomaticSave(doc);
}
function rememberDocument() {
  if (!current.documentId) return;
  finishEditorComposition();
  if (typeof paneComposing !== 'undefined') paneComposing = false;
  editor?.checkpoint(); editor?.captureSelection?.();
  current.view = { editor: editor?.captureSession(), mode: documentMode, readOnly: documentReadOnly,
    scroll: $('reader-scroll').scrollTop, sourceScroll: sourceScroller().scrollTop,
    outline: outlineEntries.filter(e => outlineCollapsed.has(e.key || e.id)).map(e => e.offset),
    outlineScroll: $('outline-items').scrollTop,
    find: $('find-input').value, findOpen: !$('find-bar').hidden, replaceOpen: !$('replace-bar').hidden,
    findOptions: ['find-case', 'find-word', 'find-regex'].filter(id => $(id)?.getAttribute('aria-pressed') === 'true'),
    replacement: $('replace-input').value, findIndex, saveStatus };
  rememberWorkspacePosition();
  recoveryWriter.flush(current);
}
function registerDocument(doc, { background = false } = {}) {
  if (!doc.documentId) return;
  const previous = documents.get(doc.documentId);
  doc.revision = doc.revision || 0;
  documentSessions.register(doc);
  // A replacement can have the same label and path but needs new handlers.
  if (previous && previous !== doc) renderedTabs = '';
  renderTabs(background && !previous ? doc : null);
  persistWorkspace();
}
async function activateDocument(doc, capture = true) {
  if (doc === current) return true;
  let activated = false;
  const wasLocked = transitionLocked;
  try {
  if (capture) rememberDocument();
  outlineFollowSuspended = true;
  setTransitionLocked(true);
  const activateTask = invoke('activate_document', { documentId: doc.documentId });
  activateTask.catch(() => {});
  ++renderGeneration; previewSnapshot = null; current = doc;
  const restoredMode = doc.view?.mode;
  resetDocumentPresentation(restoredMode === 'edit' && doc.writable === false ? 'reading' : restoredMode);
  if (doc.view?.editor && doc.view.scroll > 0 && documentMode !== 'source') {
    $('reader-scroll').setAttribute('data-restoring-scroll', '');
  }
  documentReadOnly = Boolean(doc.view?.readOnly);
  setLineEnding(doc.lineEnding || null); showDocument();
  saveStatus = doc.view?.saveStatus || null;
  await Promise.all([activateTask, refreshEditorSurface()]);
  if (outlineStateDocument === doc && doc.view?.outline?.length) {
    const collapsed = new Set(doc.view.outline);
    outlineCollapsed = new Set(outlineEntries.filter(entry => entry.children.length && collapsed.has(entry.offset))
      .map(entry => entry.key || entry.id));
    applyOutlineVisibility();
  }
  const findOpen = Boolean(doc.view?.findOpen || doc.view?.replaceOpen);
  $('find-input').value = doc.view?.find || ''; $('find-bar').hidden = !findOpen; $('replace-bar').hidden = !doc.view?.replaceOpen;
  $('replace-input').value = doc.view?.replacement || '';
  for (const id of ['find-case', 'find-word', 'find-regex']) $(id)?.setAttribute('aria-pressed', String(Boolean(doc.view?.findOptions?.includes(id))));
  if (findOpen) { updateFind(doc.view?.findIndex, { reveal: false }); }
  syncFindMachine(); syncCompanionMachine();
  if (focusedPane !== 'main') focusPane('main');
  updateTitle();
  persistWorkspace(); scheduleCompanionRender();
  activated = true; return true;
  } finally {
    setTransitionLocked(wasLocked);
    syncDocumentChrome(true);
    const restoredAnchor = activated && current === doc && restoreWorkspacePosition(doc);
    // Update the tab strip after editor/mode writes settle so tab geometry
    // reads share the single layout pass instead of forcing an extra one.
    if (activated && current === doc) renderTabs();
    // The rebuild above passes through cleared content at scroll 0; any spy
    // frame queued in between must not paint that transient state. Resume
    // only once the saved offset is back, then sync the highlight to the
    // settled position instead of waiting for the next scroll event.
    outlineFollowSuspended = false;
    syncDockIndicator();
    if (!activated) $('reader-scroll').removeAttribute('data-restoring-scroll');
    if (activated && current === doc) {
      focusReaderAfterOpen();
      outlineSuppressUntil = 0;
      updateActiveOutline({ instant: true });
      $('outline-items').scrollTo({ top: doc.view?.outlineScroll || 0, behavior: 'instant' });
      // Restoring while async media (images, diagrams) still settles can
      // clamp short. Re-assert on the next frame so a tall document still
      // lands on its saved offset.
      const reader = $('reader-scroll'), top = doc.view?.scroll || 0;
      if (!restoredAnchor) requestAnimationFrame(() => { if (current === doc && Math.abs(reader.scrollTop - top) > 1 && top <= reader.scrollHeight - reader.clientHeight) reader.scrollTop = top; });
    }
  }
}
const persistedWorkspaceSignatures = new Map();
let restorableDocumentIds = new Set();
let restoringWorkspace = false, positionTimer = 0;
function focusReaderAfterOpen() {
  if (document.activeElement && document.activeElement !== document.body) return;
  const reader = $('reader-scroll');
  reader.toggleAttribute('data-startup-focus', restoringWorkspace);
  reader.focus({ preventScroll: true });
}
const clearReaderStartupFocus = () => $('reader-scroll').removeAttribute('data-startup-focus');
$('reader-scroll').addEventListener('keydown', clearReaderStartupFocus);
$('reader-scroll').addEventListener('blur', clearReaderStartupFocus);

function rememberWorkspacePosition(precise = true) {
  if (restoringWorkspace || !current.path || !current.documentId || transitionLocked || $('document-view').hidden) return;
  const scroll = $('reader-scroll').scrollTop, sourceScroll = sourceScroller().scrollTop;
  const atTop = (documentMode === 'source' ? sourceScroll : scroll) === 0;
  current.workspacePosition = {
    mode: documentMode, scroll, sourceScroll,
    anchor: !atTop && (precise || documentMode !== 'source' || virtualSource) ? documentViewportAnchor() : null
  };
  persistWorkspace();
}
function scheduleWorkspacePosition() {
  if (restoringWorkspace || transitionLocked || !current.path || !current.documentId) return;
  clearTimeout(positionTimer);
  positionTimer = setTimeout(() => rememberWorkspacePosition(false), 220);
}
for (const id of ['reader-scroll', 'document-source']) $(id).addEventListener('scroll', scheduleWorkspacePosition, { passive: true });
// Async projections mount again below and above the restored viewport. Browser
// anchoring would follow whichever block the incomplete layout placed there.
// Resume native anchoring when the user interacts with the settled reader.
for (const event of ['wheel', 'pointerdown', 'keydown']) {
  $('reader-scroll').addEventListener(event, () => $('reader-scroll').removeAttribute('data-restoring-scroll'), { passive: true });
}
window.addEventListener('pagehide', () => rememberWorkspacePosition());
function restoreWorkspacePosition(doc) {
  const source = documentMode === 'source';
  const element = source ? sourceScroller() : $('reader-scroll');
  const top = source ? doc.view?.sourceScroll : doc.view?.scroll;
  element.scrollTo({ top: top || 0, behavior: 'instant' });
  return Number.isFinite(doc.view?.anchor) && typeof restoreDocumentViewportAnchor === 'function' && restoreDocumentViewportAnchor(doc.view.anchor);
}
function persistWorkspace() {
  if (restoringWorkspace) return;
  const restorable = [...documents.values()].filter(doc => doc.path && !documentIsDirty(doc));
  restorableDocumentIds = new Set(restorable.map(doc => doc.documentId));
  const layout = {
    paths: restorable.map(doc => doc.path),
    activePath: current.path,
    folder: activeFolder ? { path: activeFolder.path, expanded: [...expandedFolders] } : null,
    views: restorable.flatMap(doc => {
      const view = doc.workspacePosition || doc.view;
      return view ? [{ path: doc.path, mode: view.mode, scroll: view.scroll, sourceScroll: view.sourceScroll, anchor: view.anchor }] : [];
    })
  };
  // documentEdited runs on every keystroke. Only write when the restorable
  // paths or the debounced view snapshots actually change.
  const signature = JSON.stringify(layout);
  if (persistedWorkspaceSignatures.get(workspaceWindowLabel) === signature) return;
  persistedWorkspaceSignatures.set(workspaceWindowLabel, signature);
  preferences.set(workspaceWindowLabel === 'main' ? 'workspaceLayout' : `workspaceLayout.${workspaceWindowLabel}`, layout);
  const stored = preferences.get('workspaceWindowLayouts', {}), windows = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  windows[workspaceWindowLabel] = layout; preferences.set('workspaceWindowLayouts', windows);
}
function restorableWorkspaceLayout() {
  const storedMain = preferences.get('workspaceLayout', {}), main = storedMain && typeof storedMain === 'object' && !Array.isArray(storedMain) ? storedMain : {};
  const paths = Array.isArray(main.paths) ? main.paths.filter(path => typeof path === 'string' && path) : [];
  const storedWindows = preferences.get('workspaceWindowLayouts', {}), windows = storedWindows && typeof storedWindows === 'object' && !Array.isArray(storedWindows) ? Object.values(storedWindows) : [];
  for (const layout of windows) for (const path of Array.isArray(layout?.paths) ? layout.paths : []) if (typeof path === 'string' && path && !paths.some(existing => samePath(existing, path))) paths.push(path);
  const folder = typeof main.folder?.path === 'string' && main.folder.path
    ? { path: main.folder.path, expanded: Array.isArray(main.folder.expanded) ? main.folder.expanded.filter(key => typeof key === 'string') : [] }
    : null;
  const views = new Map();
  for (const layout of [main, ...windows]) for (const view of Array.isArray(layout?.views) ? layout.views : []) {
    if (typeof view?.path !== 'string' || !view.path || views.has(pathKey(view.path))) continue;
    views.set(pathKey(view.path), {
      mode: ['reading', 'edit', 'source'].includes(view.mode) ? view.mode : undefined,
      scroll: Number.isFinite(view.scroll) ? Math.max(0, view.scroll) : 0,
      sourceScroll: Number.isFinite(view.sourceScroll) ? Math.max(0, view.sourceScroll) : 0,
      anchor: Number.isFinite(view.anchor) ? Math.max(0, view.anchor) : null
    });
  }
  return { paths, activePath: typeof main.activePath === 'string' ? main.activePath : null, folder, views };
}
async function loadBackgroundTab(path, view) {
  if ([...documents.values()].some(doc => samePath(doc.path || doc.originalPath, path))) return;
  const data = await invoke('open_document', { path, reuseExisting: true, background: true });
  if (!data?.documentId || typeof data.content !== 'string' || typeof data.path !== 'string') throw new Error('The document could not be opened.');
  if (documents.has(data.documentId)) return;
  registerDocument({ ...data, name: data.name || basename(data.path), saved: data.content, writable: data.writable !== false, active: true, view },
    { background: true });
}
let renderedTabs = '', selectedTab = null, tabDrag = null, suppressTabClick = false, tabActivationRequest = 0;
function updateTabDirtyState(doc, dirty, tab = $(`tab-${doc.documentId}`)) {
  if (!tab || (tab.hasAttribute('data-dirty') === dirty && tab.hasAttribute('aria-label'))) return;
  tab.toggleAttribute('data-dirty', dirty);
  tab.setAttribute('aria-label', `${doc.name}${dirty ? ', unsaved changes' : ''}, ${doc.path || 'unsaved document'}`);
}
function requestTabActivation(doc, { pointer = false, focusNow = false } = {}) {
  const request = ++tabActivationRequest, tab = $(`tab-${doc.documentId}`);
  if (focusNow) {
    tab?.removeAttribute('data-pointer-focus');
    tab?.focus();
  }
  return enqueue(() => request === tabActivationRequest && documents.get(doc.documentId) === doc && activateDocument(doc))
    .then(opened => {
      if (request !== tabActivationRequest) return opened;
      if (!opened && focusNow && document.activeElement === tab) selectedTab?.focus();
      if (opened && !focusNow && current === doc) {
        const activeTab = $(`tab-${doc.documentId}`);
        activeTab?.toggleAttribute('data-pointer-focus', pointer);
        activeTab?.focus({ preventScroll: true });
      }
      return opened;
    });
}
function renderTabs(appendedDoc = null) {
  const strip = $('document-tabs'); if (!strip) return;
  renderAutomaticSaveNotice();
  pruneParkedEditors();
  if (tabDrag?.dragging) { tabDrag.needsRender = true; return; }
  strip.hidden = !documents.size && !current.active && !activeFolder;
  const docs = [...documents.values()];
  const entries = docs.map(d => [d.documentId, d.path, d.originalPath, d.name]);
  const signature = JSON.stringify(entries);
  if (signature === renderedTabs) {
    for (const doc of docs) updateTabDirtyState(doc, documentIsDirty(doc));
    syncActiveTab();
    return;
  }
  const list = $('tab-list');
  // Only append when all existing rows still represent the same ordered
  // documents and none of their labels needs duplicate-name disambiguation.
  const append = appendedDoc && appendedDoc !== current && docs.at(-1) === appendedDoc && !tabDrag
    && list.childElementCount === docs.length - 1
    && renderedTabs === JSON.stringify(entries.slice(0, -1))
    && !docs.some(doc => doc !== appendedDoc && doc.name === appendedDoc.name)
    && [...list.children].every((item, index) => item.firstElementChild?.dataset.documentId === docs[index].documentId);
  renderedTabs = signature;
  const motion = !reducedMotion.matches && !restoringWorkspace && list.childElementCount !== documents.size;
  const before = motion ? new Map([...list.children].map(item => [item.firstElementChild?.dataset.documentId, item.getBoundingClientRect()])) : null;
  const focusedTab = append ? null : document.activeElement?.closest('.tab-item');
  const focusedId = focusedTab?.querySelector('.document-tab')?.id;
  const closeFocused = document.activeElement?.classList.contains('tab-close');
  if (append) {
    for (const doc of docs) if (doc !== appendedDoc) updateTabDirtyState(doc, documentIsDirty(doc));
    list.append(buildTabItem(appendedDoc, list, false));
  } else {
    list.replaceChildren();
    const labels = fileQualifiers(docs);
    for (const doc of docs) list.append(buildTabItem(doc, list, labels.get(doc)));
    selectedTab = null;
  }
  syncActiveTab(append);
  if (before) {
    animateTabPositions(before, list);
    for (const item of list.children) {
      if (before.has(item.firstElementChild.dataset.documentId)) continue;
      item.animate?.([{ opacity: 0, transform: 'translateY(3px)' }, { opacity: 1, transform: 'translateY(0)' }],
        { duration: 130, easing: motionEase });
    }
  }
  const newFocus = focusedId && $(focusedId);
  if (newFocus) (closeFocused ? newFocus.parentElement.querySelector('.tab-close') : newFocus).focus({ preventScroll: true });
}
// Group once per list. Only walk up another directory for unresolved collisions.
function fileQualifiers(items) {
  const groups = new Map(), labels = new Map();
  for (const item of items) {
    const name = item.name || item.label;
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(item);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const paths = group.map(item => (item.path || item.detail || '').split(/[/\\]/).filter(Boolean).slice(0,-1));
    for (let depth = 1; ; depth++) {
      const counts = new Map();
      const parts = paths.map(path => path.slice(-depth).join('/'));
      for (const part of parts) counts.set(part, (counts.get(part) || 0) + 1);
      let deeper = false;
      group.forEach((item,i) => {
        if (labels.has(item)) return;
        if (counts.get(parts[i]) === 1) labels.set(item, parts[i] || '/');
        else if (depth < paths[i].length) deeper = true;
        else labels.set(item, parts[i] ? '/' + parts[i] : 'Draft ' + (i+1));
      });
      if (!deeper) break;
    }
  }
  return labels;
}

function buildTabItem(doc, list, qualifier) {
  const tab = document.createElement('button'); tab.className = 'document-tab'; tab.type = 'button'; tab.role = 'tab';
  tab.dataset.documentId = doc.documentId; tab.id = `tab-${doc.documentId}`; tab.setAttribute('aria-controls', 'document-view'); tab.setAttribute('aria-selected', String(doc === current)); tab.tabIndex = doc === current ? 0 : -1;
  tab.title = doc.path || doc.originalPath || doc.name;
  updateTabDirtyState(doc, documentIsDirty(doc), tab);
  const label = document.createElement('span');
  const name = qualifier ? qualifier + ' / ' + doc.name : doc.name;
  if (name.length <= 15) {
    label.textContent = name;
    label.className = 'tab-short-name';
  } else {
    label.className = 'tree-label';
    renderFileLabel(label, name);
  }
  const dot = document.createElement('i');
  dot.className = 'tab-unsaved';
  dot.setAttribute('aria-hidden', 'true');
  tab.append(label, dot);
  tab.onclick = event => {
    if (suppressTabClick) { suppressTabClick = false; event.preventDefault(); return; }
    requestTabActivation(doc, { pointer: event.detail > 0 });
  };
  const clearPointerFocus = () => tab.removeAttribute('data-pointer-focus');
  tab.addEventListener('keydown', clearPointerFocus);
  tab.addEventListener('blur', clearPointerFocus);
  tab.addEventListener('pointerdown', event => beginTabDrag(event, item, doc));
  tab.oncontextmenu = event => { event.preventDefault(); showTabMenu(doc, tab, {x:event.clientX,y:event.clientY}); };
  tab.onkeydown = event => {
    const { key } = event;
    if (key === 'ContextMenu' || event.shiftKey && key === 'F10') {
      event.preventDefault(); showTabMenu(doc, tab); return;
    }
    if (event.altKey && event.shiftKey && ['ArrowLeft', 'ArrowRight'].includes(key)) {
      event.preventDefault();
      const sibling = key === 'ArrowLeft' ? item.previousElementSibling : item.nextElementSibling;
      if (sibling) {
        const boxes = new Map([...list.children].map(child => [child, child.getBoundingClientRect()]));
        list.insertBefore(item, key === 'ArrowLeft' ? sibling : sibling.nextElementSibling);
        animateTabPositions(boxes, list); commitTabOrder(list); tab.focus({ preventScroll: true });
      }
      return;
    }
    if (key === 'Delete' && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault(); closeAndFocus(); return;
    }
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
    event.preventDefault();
    const tabs = [...documents.values()], index = tabs.indexOf(doc);
    if (index < 0) return;
    const offset = key === 'ArrowLeft' ? -1 : 1;
    const next = key === 'Home' ? tabs[0] : key === 'End' ? tabs.at(-1) : tabs[(index + offset + tabs.length) % tabs.length];
    // Advance focus before IPC so the next key starts at the intended tab.
    requestTabActivation(next, { focusNow: true });
  };
  const close = document.createElement('button'); close.type = 'button'; close.className = 'tab-close icon-button'; close.title = `Close ${doc.name}`; close.setAttribute('aria-label', close.title); close.tabIndex = -1; close.append(icon('close'));
  const closeAndFocus = () => {
    enqueue(async () => {
      if (!(await closeWorkspaceDocument(doc))) return;
      (selectedTab || $('new')).focus({ preventScroll: true });
    });
  };
  close.onclick = closeAndFocus;
  const item = document.createElement('div'); item.className = 'tab-item'; item.append(tab, close); item.onauxclick = event => { if(event.button===1){event.preventDefault();closeAndFocus();} }; item.onmousedown = event => {if(event.button===1)event.preventDefault();};
  return item;
}
function syncActiveTab(refreshGeometry = false) {
  const next = current.documentId && $(`tab-${current.documentId}`) || null;
  const view = $('document-view');
  if (next === selectedTab && (next || !view.hasAttribute('aria-labelledby'))) {
    if (next && refreshGeometry) syncActiveTabGeometry(next);
    return;
  }
  if (selectedTab) {
    selectedTab.setAttribute('aria-selected', 'false');
    selectedTab.tabIndex = -1;
    selectedTab.nextElementSibling.tabIndex = -1;
  }
  selectedTab = next;
  if (next) {
    next.setAttribute('aria-selected', 'true');
    next.tabIndex = 0;
    next.nextElementSibling.tabIndex = 0;
    view.setAttribute('role', 'tabpanel');
    view.setAttribute('aria-labelledby', next.id);
    syncActiveTabGeometry(next);
  } else {
    view.removeAttribute('role');
    view.removeAttribute('aria-labelledby');
    syncTabIndicator();
  }
}
function revealTab(tab) {
  // Layout offsets exclude the temporary transforms used during reordering.
  const list = $('tab-list'), item = tab.parentElement;
  if (!list.clientWidth || item?.parentElement !== list) return;
  const left = item.offsetLeft, right = left + item.offsetWidth;
  if (left < list.scrollLeft) list.scrollLeft = left;
  else if (right > list.scrollLeft + list.clientWidth) list.scrollLeft = right - list.clientWidth;
}
function syncActiveTabGeometry(tab) {
  revealTab(tab);
  syncTabIndicator();
}
let tabIndicatorFrame = 0, observedTabItem = null;
function syncTabIndicator(instant = false) {
  const list = $('tab-list');
  const item = selectedTab?.parentElement ?? null;
  if (item !== observedTabItem) {
    if (observedTabItem) tabIndicatorObserver.unobserve(observedTabItem);
    observedTabItem = item;
    if (item) tabIndicatorObserver.observe(item);
  }
  const width = item?.offsetWidth ?? 0;
  list.toggleAttribute('data-tab-indicator', width > 0);
  if (!width) return;
  if (instant) {
    list.setAttribute('data-tab-indicator-instant', '');
    cancelAnimationFrame(tabIndicatorFrame);
    tabIndicatorFrame = requestAnimationFrame(() => list.removeAttribute('data-tab-indicator-instant'));
  } else {
    list.removeAttribute('data-tab-indicator-instant');
  }
  list.style.setProperty('--tab-indicator-left', `${item.offsetLeft}px`);
  list.style.setProperty('--tab-indicator-width', width);
}
const tabIndicatorObserver = new ResizeObserver(entries => {
  // Observing the newly selected tab also delivers an initial notification.
  // Keep the switch animation if that notification finds the same geometry.
  const list = $('tab-list'), item = selectedTab?.parentElement;
  if (selectedTab && !tabDrag?.dragging) revealTab(selectedTab);
  if (entries.some(entry => entry.target === list) || list.style.getPropertyValue('--tab-indicator-left') !== `${item?.offsetLeft}px`
    || Number(list.style.getPropertyValue('--tab-indicator-width')) !== item?.offsetWidth) syncTabIndicator(true);
});
tabIndicatorObserver.observe($('tab-list'));
const tabPositionAnimations = new WeakMap();
function animateTabPositions(before, list) {
  if (reducedMotion.matches) return;
  for (const child of list.children) {
    const previous = before.get(child) || before.get(child.firstElementChild.dataset.documentId);
    if (!previous || typeof child.animate !== 'function') continue;
    // `before` includes the visible offset of any in-flight movement. Measure
    // the destination without that offset, keeping the entrance fade intact.
    tabPositionAnimations.get(child)?.cancel();
    const offset = previous.left - child.getBoundingClientRect().left;
    if (offset) tabPositionAnimations.set(child, child.animate([
      { transform: `translateX(${offset}px)` }, { transform: 'translateX(0)' }
    ], { duration: 180, easing: motionEase }));
    else tabPositionAnimations.delete(child);
  }
}
function commitTabOrder(list) {
  const ordered = [...list.querySelectorAll('.document-tab')].map(tab => documents.get(tab.dataset.documentId)).filter(Boolean);
  if (ordered.length !== documents.size) return;
  documentSessions.reorder(ordered);
  syncTabIndicator();
  persistWorkspace();
}
function beginTabDrag(event, item, doc) {
  if (event.button !== 0 || tabDrag || event.target.closest('.tab-close')) return;
  event.preventDefault();
  // Cancelling pointerdown suppresses the browser's implicit focus. A clicked
  // tab must still become the keyboard focus so arrow-key tab navigation works.
  item.querySelector('.document-tab')?.focus({ preventScroll: true });
  const list = $('tab-list'), initial = item.getBoundingClientRect();
  const state = { item, doc, list, startX:event.clientX, startY:event.clientY, rect:initial, dragging:false, frame:0, lastX:event.clientX, lastY:event.clientY };
  tabDrag = state;
  const syncDropBeside = () => {
    const pane = document.querySelector('.pane-layout'), paneBounds = pane.getBoundingClientRect();
    state.dropBeside = state.lastX > paneBounds.left + paneBounds.width / 2 && state.lastX < paneBounds.right && state.lastY > paneBounds.top && state.lastY < paneBounds.bottom;
    pane.classList.toggle('pane-drop-target', state.dropBeside);
    return state.dropBeside;
  };
  const move = e => {
    if (e.pointerId !== event.pointerId) return;
    state.lastX=e.clientX; state.lastY=e.clientY;
    if (!state.dragging && Math.hypot(e.clientX-state.startX,e.clientY-state.startY) < 6) return;
    let started = false;
    if (!state.dragging) {
      started = true;
      state.dragging=true; item.classList.add('tab-drag-origin');
      try { item.setPointerCapture?.(event.pointerId); } catch {}
      const ghost=item.cloneNode(true); ghost.className='tab-drag-preview'; ghost.setAttribute('aria-hidden','true'); for (const node of ghost.querySelectorAll('[id]')) node.removeAttribute('id'); for (const button of ghost.querySelectorAll('button')) button.tabIndex=-1;
      Object.assign(ghost.style,{left:`${initial.left}px`,top:`${initial.top}px`,width:`${initial.width}px`,height:`${initial.height}px`});
      document.body.append(ghost); state.ghost=ghost; document.documentElement.classList.add('tab-dragging');
    }
    e.preventDefault();
    syncDropBeside();
    if (started) { updateDrag(); return; }
    if (state.frame) return;
    state.frame=requestAnimationFrame(updateDrag);
  };
  const updateDrag = () => {
      state.frame=0; if (!state.dragging) return;
      state.ghost.style.transform=`translate(${state.lastX-state.startX}px, ${state.lastY-state.startY}px) scale(${reducedMotion.matches ? 1 : 1.015})`;
      if (syncDropBeside()) return;
      const bounds=list.getBoundingClientRect();
      const direction=state.lastY >= bounds.top-12 && state.lastY <= bounds.bottom+12 ? (state.lastX < bounds.left+24 ? -1 : state.lastX > bounds.right-24 ? 1 : 0) : 0;
      const oldScroll=list.scrollLeft;
      if (direction) list.scrollLeft += direction * 10;
      if (direction && list.scrollLeft !== oldScroll && !state.finishing) state.frame=requestAnimationFrame(updateDrag);
      const others=[...list.children].filter(child => child !== item);
      const before=others.find(child => state.lastX < child.getBoundingClientRect().left + child.getBoundingClientRect().width/2) || null;
      if (before !== item.nextElementSibling && !(before===null && item===list.lastElementChild)) {
        const boxes=new Map([...list.children].map(child=>[child,child.getBoundingClientRect()]));
        list.insertBefore(item,before); animateTabPositions(boxes,list); syncTabIndicator();
      }
  };
  const finish = e => {
    if (e.pointerId !== event.pointerId) return;
    window.removeEventListener('pointermove',move); window.removeEventListener('pointerup',finish); window.removeEventListener('pointercancel',cancel); window.removeEventListener('keydown',escape); window.removeEventListener('blur',blur);
    try { item.releasePointerCapture?.(event.pointerId); } catch {}
    state.finishing=true;
    if (state.frame) { cancelAnimationFrame(state.frame); state.frame=0; if (!state.canceled) updateDrag(); }
    if (state.dragging) {
      suppressTabClick=true; setTimeout(()=>{suppressTabClick=false;},0);
      item.classList.remove('tab-drag-origin'); document.documentElement.classList.remove('tab-dragging');
      document.querySelector('.pane-layout').classList.remove('pane-drop-target');
      commitTabOrder(list);
      if(state.dropBeside&&!state.canceled)showReadingCompanion(doc,false);
      const target=item.getBoundingClientRect(), ghost=state.ghost;
      if (!reducedMotion.matches && ghost.animate) {
        const animation=ghost.animate([{transform:ghost.style.transform},{transform:`translate(${target.left-initial.left}px, ${target.top-initial.top}px)`}],{duration:180,easing:motionEase});
        animation.onfinish=()=>ghost.remove(); animation.oncancel=()=>ghost.remove();
      } else ghost.remove();
    }
    tabDrag=null; if (state.needsRender) { renderedTabs=''; renderTabs(); }
  };
  const cancel = e => { if (e.pointerId!==event.pointerId) return; state.canceled=true; if (state.dragging) { const ordered=[...documents.keys()]; const children=[...list.children]; children.sort((a,b)=>ordered.indexOf(a.querySelector('.document-tab').dataset.documentId)-ordered.indexOf(b.querySelector('.document-tab').dataset.documentId)); children.forEach(child=>list.append(child)); } finish(e); };
  const escape = e => { if (e.key === 'Escape') { e.preventDefault(); cancel({pointerId:event.pointerId}); } };
  const blur = () => cancel({pointerId:event.pointerId});
  window.addEventListener('pointermove',move,{passive:false}); window.addEventListener('pointerup',finish); window.addEventListener('pointercancel',cancel); window.addEventListener('keydown',escape); window.addEventListener('blur',blur);
}

async function closeWorkspaceDocument(doc = current) {
  if (!doc || doc.closing || (doc !== current && !documents.has(doc.documentId))) return false;
  if (doc === current) rememberDocument();
  documentSessions.cancelAutoSave(doc);
  await documentSessions.waitForSave(doc);
  if (documentIsDirty(doc)) {
    const choice = await ask('Save your changes?', `“${doc.name}” has changes that haven't been saved.`, [{ label: 'Cancel', value: 'cancel' }, { label: 'Discard', value: 'discard', style: 'destructive' }, { label: 'Save', value: 'save', style: 'suggested' }]);
    if (choice === 'cancel') { scheduleAutomaticSave(doc); return false; }
    if (choice === 'save') {
      if (!(await save(false, false, doc))) { scheduleAutomaticSave(doc); return false; }
      // A save conflict can reload the document into a fresh object. Close the
      // live session rather than the stale snapshot, or the reloaded tab would
      // remain active but be removed from the document map.
      doc = documents.get(doc.documentId) || doc;
      if (documentIsDirty(doc)) { scheduleAutomaticSave(doc); return false; }
    }
  }
  doc.closing = true; const lockActive = doc === current;
  try {
  if (lockActive) setTransitionLocked(true);
  await invoke('close_document', { documentId: doc.documentId });
  void recoveryWriter.discard(doc).catch(() => {});
  if (companionDocument === doc) closeReadingCompanion();
  // Do not carry the in-flight close flags into the reopen snapshot: save()
  // refuses a document that still looks like it is closing.
  const closed = { ...doc, view: doc.view };
  delete closed.closing; delete closed.transferring; delete closed.superseded;
  closedDocuments.push(closed);
  if (closedDocuments.length > 50) closedDocuments.shift();
  const ordered = [...documents.values()], position = ordered.indexOf(doc);
  documentSessions.remove(doc);
  if (doc === current) {
    const next = ordered[position + 1] || ordered[position - 1];
    if (next) await activateDocument(next, false);
    else {
      current = { path: null, name: 'Untitled.md', content: '', saved: '', active: false };
      if (activeFolder) {
        // The old editor is still mounted with the closed document. Clear it
        // before showing the folder-only surface so no stale preview remains.
        editor?.destroy(); editor = null; editorDocument = null; editorPath = null; ++renderGeneration; previewSnapshot = null; documentLimited = false;
        resetDocumentPresentation(); setLineEnding(null);
        await renderPreview();
        showDocument(); await refreshEditorSurface();
        ($('folder-items').querySelector('.folder-entry') || $('folder-new'))?.focus({ preventScroll: true });
      } else showWelcome();
    }
    // Ctrl+W tears down the focused editor. Move focus into the surviving
    // document instead of leaving keyboard users on <body>.
    requestAnimationFrame(() => {
      if (documents.size && (!document.activeElement || document.activeElement === document.body)) $('reader-scroll').focus({ preventScroll: true });
    });
  }
  renderTabs(); persistWorkspace(); return true;
  } catch (error) { if (documents.has(doc.documentId) && documentIsDirty(doc)) { doc.revision = (doc.revision || 0) + 1; recoveryWriter.changed(doc); await recoveryWriter.flush(doc); } throw error; }
  finally {
    doc.closing = false;
    if (lockActive) setTransitionLocked(false);
    scheduleAutomaticSave(doc);
  }
}
async function reopenDocument() {
  const previous = closedDocuments.pop(); if (!previous) return;
  try {
    const existing = previous.path && [...documents.values()].find(doc => samePath(doc.path, previous.path));
    if (existing) return activateDocument(existing);
    const native = previous.path ? await invoke('open_document', { path: previous.path, reuseExisting: true }) : await invoke('new_document');
    if (!native?.documentId) { closedDocuments.push(previous); return; }
    if (documents.has(native.documentId)) return activateDocument(documents.get(native.documentId));
    if (previous.path && typeof native.content !== 'string') { closedDocuments.push(previous); return; }
    const discarded = documentIsDirty(previous);
    const content = previous.path ? native.content : discarded ? '' : previous.content;
    const doc = { ...previous, ...native, content, saved: content, view: !discarded && content === previous.content ? previous.view : null, revision: native.revision || 0, active: true };
    delete doc.autoSaveFailure;
    doc.autoSavePaused = false;
    doc.saveStatus = null;
    if (doc.view) doc.view.saveStatus = null;
    registerDocument(doc); await activateDocument(doc);
  } catch (error) {
    // The closed entry is the only copy of an unsaved unnamed buffer. Do not
    // lose it when the native reopen fails; let the user retry.
    closedDocuments.push(previous);
    throw error;
  }
}
async function reviewWindowClose(registerCancel = null, isCancelled = () => false) {
  rememberDocument(); documentSessions.cancelAllAutoSaves(); await documentSessions.waitForAllSaves(); const edited = [...documents.values()].filter(d => documentIsDirty(d));
  if (current.active && !documents.has(current.documentId) && documentIsDirty(current)) edited.push(current);
  const cleanDrafts = () => [...documents.values()].filter(doc =>
    !documentIsDirty(doc) && recoveryWriter.states.get(doc.documentId)?.savedRevision != null)
    .map(doc => ({ documentId: doc.documentId }));
  if (!edited.length) return { approved: !isCancelled(), discards: cleanDrafts() };
  const names = edited.map(doc => doc.name);
  const many = names.length > 1;
  const listed = names.slice(0, 3).join(', ') + (names.length > 3 ? ` and ${names.length - 3} more` : '');
  const choice = await ask('Save changes before closing?',
    many ? `${names.length} documents have unsaved changes: ${listed}.` : `“${names[0]}” has changes that haven't been saved.`,
    [{ label: 'Cancel', value: 'cancel' }, { label: many ? 'Discard all' : 'Discard', value: 'discard', style: 'destructive' }, { label: many ? 'Save all' : 'Save', value: 'save', style: 'suggested' }], registerCancel);
  if (choice === 'cancel' || isCancelled()) return { approved: false, discards: [] };
  if (choice === 'discard') {
    // Native destruction retires recovery for the discarded documents. A
    // failed close leaves drafts and the live buffers intact for retry.
    return {
      approved: true,
      discards: [...cleanDrafts(), ...edited.filter(doc => doc.documentId).map(doc => ({ documentId: doc.documentId }))]
    };
  }
  for (const doc of edited) {
    if (isCancelled()) return { approved: false, discards: [] };
    if (!(await save(false, false, doc))) return { approved: false, discards: [] };
    const live = documents.get(doc.documentId) || doc;
    if (documentIsDirty(live)) return { approved: false, discards: [] };
  }
  return { approved: !isCancelled(), discards: cleanDrafts() };
}

// Application quit is sequential: the backend targets one window at a time
// through the ordinary request-close review. A window remains locked from that
// review through its actual destruction; only cancel/error/timeout unlocks it.
let quitCloseState = null;
// A normal accepted close keeps ownership/lock until native destruction too;
// unlike quit there is no sequence token, but it must block further lifecycle
// actions and autosave while the asynchronous destroy is pending.
let windowCloseOwned = false;

function abortQuitClose(state = quitCloseState) {
  if (!state || quitCloseState !== state) return false;
  quitCloseState = null;
  if (state.locked) setTransitionLocked(false);
  for (const doc of documents.values()) scheduleAutomaticSave(doc);
  return true;
}

async function closeForQuit(token) {
  if (quitCloseState) return false; // the backend serializes one window per token
  if (busy || transitionLocked) {
    // A normal close/open/new transition already owns this window. Do not
    // layer a quit review over it; the backend must stop the sequence.
    await invoke('quit_window_cancel', { token }).catch(() => {});
    return false;
  }
  const state = { token, locked: false, cancelled: false };
  quitCloseState = state;
  const protectWorkspace = documents.size > 0;
  let review = { approved: false, discards: [] };
  try {
    if (protectWorkspace) { setTransitionLocked(true); state.locked = true; }
    review = protectWorkspace ? await reviewWindowClose(cancel => { state.cancelDialog = cancel; }, () => state.cancelled) : { approved: await allowDiscard(), discards: [] };
  } catch (error) {
    await ensureDirtyRecovery();
    abortQuitClose(state);
    await invoke('quit_window_cancel', { token }).catch(() => {});
    toast(error);
    return false;
  }
  if (state.cancelled) return false; // cancelQuitClose owns recovery rewrite + unlock
  if (!review.approved) {
    await ensureDirtyRecovery();
    abortQuitClose(state);
    await invoke('quit_window_cancel', { token }).catch(() => {});
    return false;
  }
  const args = { quitToken: token };
  if (review.discards.length) args.discardRecovery = review.discards;
  try {
    await invoke('close_window', args);
    // The backend advances only after this window's native Destroyed event.
    // Keep the lock/token until then; the process is about to remove this view.
    return true;
  } catch (error) {
    await ensureDirtyRecovery();
    abortQuitClose(state);
    await invoke('quit_window_cancel', { token }).catch(() => {});
    toast(error);
    return false;
  }
}

function cancelQuitClose(token) {
  const state = quitCloseState;
  if (!state || state.token !== token) return;
  state.cancelled = true;
  const cancel = state.cancelDialog;
  state.cancelDialog = null;
  // Resolve an open native dialog as Cancel so its caller cannot fall through
  // to close_window after the token was invalidated.
  if (cancel) cancel();
  // Keep the window locked until a fresh recovery revision is durable; the
  // cancelled review must not leave visible dirty work unprotected.
  return (async () => {
    try { await ensureDirtyRecovery(); }
    finally { abortQuitClose(state); }
  })();
}

async function ensureDirtyRecovery() {
  const dirty = [...documents.values()].filter(doc => documentIsDirty(doc));
  if (current.active && !documents.has(current.documentId) && documentIsDirty(current)) dirty.push(current);
  for (const doc of dirty) {
    doc.revision = (doc.revision || 0) + 1;
    recoveryWriter.changed(doc);
    await recoveryWriter.flush(doc);
  }
}

async function reviewRecovery({ quiet = false, defer = false } = {}) {
  const dialog = $('recovery-dialog');
  if (dialog.open) return;
  let drafts;
  try {
    const [listed, warnings] = await Promise.all([invoke('recovery_list'), invoke('recovery_warnings')]);
    drafts = listed;
    recoveryWriter.warning(Array.isArray(warnings) && warnings.length ? warnings.map(w => w.message).join(' ') : null, 'recovery-list');
  } catch (error) {
    recoveryWriter.warning(`Could not check recovery drafts. ${errorMessage(error)}`, 'recovery-list', reviewRecovery);
    if (!quiet) toast('Could not check recovery drafts. Try Recover documents again.');
    return;
  }
  drafts = Array.isArray(drafts) ? drafts.filter(draft => draft && !documents.has(draft.documentId)) : [];
  availableDrafts = new Map(drafts.map(draft => [draft.documentId, draft.revision]));
  renderRecoveryNotice();
  if (!availableDrafts.size) {
    if (!quiet) toast('No unfinished drafts to recover.');
    return;
  }
  if (defer) return;
  const rows = $('recovery-rows'); rows.replaceChildren();
  for (const draft of drafts) {
    const card = document.createElement('div');
    card.className = 'recovery-draft';
    const row = document.createElement('label');
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = true;
    check.value = draft.documentId;
    const text = document.createElement('span');
    text.textContent = `${draft.name}\n${draft.originalPath || 'Unsaved document'}\n${new Date(draft.snapshotTime).toLocaleString()}`;
    row.append(check, text);
    const previewButton = document.createElement('button');
    previewButton.type = 'button';
    previewButton.className = 'button small recovery-preview-button';
    previewButton.textContent = 'Preview draft';
    previewButton.setAttribute('aria-label', `Preview draft ${draft.name}`);
    previewButton.setAttribute('aria-expanded', 'false');
    const preview = document.createElement('div');
    preview.className = 'recovery-preview';
    preview.hidden = true;
    let loading = false;
    previewButton.onclick = async () => {
      preview.hidden = !preview.hidden;
      previewButton.setAttribute('aria-expanded', String(!preview.hidden));
      if (preview.hidden || loading || preview.querySelector('textarea')) return;
      loading = true;
      preview.setAttribute('aria-busy', 'true');
      preview.textContent = 'Loading draft…';
      try {
        const restored = await invoke('recovery_restore', { documentId: draft.documentId, preview: true });
        if (!restored || typeof restored.content !== 'string') throw new Error('Draft preview unavailable.');
        const destination = document.createElement('p');
        destination.textContent = restored.path ? `Restores to ${restored.path}` : 'Recovers as an unsaved document.';
        const input = document.createElement('textarea');
        input.setAttribute('aria-label', `Draft contents for ${draft.name}`);
        input.readOnly = true;
        input.value = restored.content;
        preview.replaceChildren(destination, input);
      } catch (error) { preview.textContent = errorMessage(error); }
      finally {
        loading = false;
        preview.removeAttribute('aria-busy');
        previewButton.textContent = 'Preview draft';
      }
    };
    card.append(row, previewButton, preview);
    rows.append(card);
  }
  const selectedIds = () => [...rows.querySelectorAll('input:checked')].map(check => check.value);
  const forgetDraft = id => { availableDrafts.delete(id); renderRecoveryNotice(); };
  return new Promise(resolve => {
    let settled = false;
    const onClose = () => { if (!dialog.open) finish(); };
    const finish = promise => {
      if (settled) return;
      settled = true;
      dialog.removeEventListener('close', onClose);
      Promise.resolve(promise).finally(resolve);
    };
    $('recovery-not-now').onclick = () => { dialog.close(); finish(); };
    $('recovery-restore').onclick = () => {
      const ids = selectedIds();
      dialog.close();
      finish(enqueue(async () => {
        for (const documentId of ids) {
          try {
            if (documents.has(documentId)) {
              await activateDocument(documents.get(documentId));
            } else {
              const restored = await invoke('recovery_restore', { documentId });
              if (!restored?.documentId || typeof restored.content !== 'string') continue;
              const doc = { ...restored, saved: typeof restored.saved === 'string' ? restored.saved : null, active: true };
              recoveryWriter.restored(doc);
              registerDocument(doc);
              await activateDocument(doc);
            }
            forgetDraft(documentId);
          } catch (error) { toast(error); }
        }
      }));
    };
    $('recovery-discard').onclick = () => {
      const ids = selectedIds();
      dialog.close();
      if (!ids.length) { finish(); return; }
      finish((async () => {
        const choice = await ask('Discard unfinished work?', 'The selected recovery copies will be permanently removed.', [
          { label: 'Cancel', value: 'cancel' }, { label: 'Discard', value: 'discard', style: 'destructive' }
        ]);
        if (choice !== 'discard') { await reviewRecovery(); return; }
        for (const documentId of ids) {
          try {
            await recoveryWriter.discard({ documentId });
            forgetDraft(documentId);
          } catch (error) { toast(error); }
        }
      })());
    };
    dialog.addEventListener('close', onClose);
    dialog.showModal();
    $('recovery-not-now').focus();
  });
}

function showTabMenu(doc, origin, point) {
  closeAllMenus();
  const menu=$('tab-context-menu') || document.body.appendChild(Object.assign(document.createElement('div'),{id:'tab-context-menu',className:'menu'}));
  menu.replaceChildren(); menu.role='menu'; menu.setAttribute('aria-label',`Actions for ${doc.name}`);
  const close=()=>{menu.hidden=true;origin.focus({preventScroll:true});};
  for(const [label, action] of [['Open beside',()=>showReadingCompanion(doc,false)],['Move tab to new window',()=>enqueue(()=>moveDocumentToNewWindow(doc))]]) {
    const button=document.createElement('button'); button.className='menu-item'; button.role='menuitem'; button.textContent=label;
    button.onclick=()=>{close();Promise.resolve(action()).catch(toast);};menu.append(button);
  }
  menu.hidden=false; const box=origin.getBoundingClientRect();
  menu.style.left=`${Math.max(8,Math.min(point?.x??box.left,innerWidth-248))}px`;
  menu.style.top=`${Math.max(8,Math.min(point?.y??box.bottom,innerHeight-menu.offsetHeight-8))}px`;
  menu.onkeydown=event=>{const buttons=[...menu.querySelectorAll('button')],i=buttons.indexOf(document.activeElement);if(event.key==='Escape'){event.preventDefault();event.stopPropagation();close();}else if(['ArrowDown','ArrowUp','Home','End'].includes(event.key)){event.preventDefault();buttons[event.key==='Home'?0:event.key==='End'?buttons.length-1:(i+(event.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length].focus();}else if(event.key==='Tab'){menu.hidden=true;origin.focus({preventScroll:true});}};
  menu.firstChild.focus();
}
document.addEventListener('pointerdown',event=>{const menu=$('tab-context-menu');if(menu&&!menu.contains(event.target))menu.hidden=true;});
