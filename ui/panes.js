'use strict';
// A reading companion owns DOM and render jobs, never an editor or document history.
let companionDocument = null, companionFollows = false, focusedPane = 'main', companionTimer = 0, companionGeneration = 0;
let paneComposing = false, workspaceWindowLabel = 'main', companionAbort = null, companionMaxTimer = 0;
let companionRenderTask = null, companionProjectedGeneration = -1;
let companionSyncFrame = 0, companionSyncPositions = [], companionSyncLineStarts = [], companionSyncContent = null;
let sourceLineHeight = 24, sourceLineHeightSize = null;
function focusedDocument() { return focusedPane === 'companion' && companionDocument ? companionDocument : current; }
function focusPane(pane) {
  if (focusedPane !== pane) cancelPrintPreparation();
  focusedPane = pane; $('document-view').dataset.focusedPane = pane;
  $('pane-switch').textContent = pane === 'main' ? 'Companion · F6' : 'Main · F6';
  companionMachine.update({ focused: pane === 'companion' }, 'focus');
  $('reading-companion').setAttribute('aria-label', `Reading companion${pane === 'companion' ? ', focused' : ''}`);
  syncDocumentMode();
  if (typeof syncDocumentChrome === 'function') syncDocumentChrome();
  if (typeof syncFindControl === 'function') syncFindControl();
  renderedTitleKey = null; updateTitle();
  if (pane === 'companion') refreshCompanionOutline(); else scheduleEditorOutline();
}
let companionOutlineEntries = [], companionOutlineDocument = null, companionOutlineCollapsed = new Set();
function toggleCompanionOutlineEntry(entry, expand = companionOutlineCollapsed.has(entry.key)) {
  if (!entry.children.length) return;
  if (expand) companionOutlineCollapsed.delete(entry.key); else companionOutlineCollapsed.add(entry.key);
  applyOutlineRowVisibility(companionOutlineEntries, companionOutlineCollapsed, expand);
  syncOutlineIndicator({ instant: true });
  if (document.activeElement.closest('.outline-row')?.hidden) entry.button.focus({ preventScroll: true });
}
function refreshCompanionOutline() {
  const list = $('outline-items'), top = list.scrollTop;
  const focused = companionOutlineEntries.find(entry => entry.row?.contains(document.activeElement));
  const focusToggle = focused?.toggle === document.activeElement;
  const previous = companionOutlineDocument === companionDocument ? new Map(companionOutlineEntries.map(entry => [entry.key, entry])) : new Map();
  if (companionOutlineDocument !== companionDocument) companionOutlineCollapsed = new Set();
  companionOutlineDocument = companionDocument;
  const headings = [...$('companion-preview').querySelectorAll('h1,h2,h3,h4,h5,h6')];
  const occurrences = new Map();
  companionOutlineEntries = headings.map((heading, index) => {
    // Author HTML can repeat IDs; each occurrence still owns a distinct row.
    const base = heading.id || heading.dataset.sourcepos || String(index);
    const occurrence = occurrences.get(base) || 0; occurrences.set(base, occurrence + 1);
    const key = JSON.stringify([base, occurrence]);
    let entry = previous.get(key);
    if (!entry) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'outline-link';
      entry = { key, button };
      button.onclick = () => { rememberPlace(); entry.element.scrollIntoView({ block: 'start' }); };
    }
    entry.element = heading; entry.text = heading.textContent; entry.level = Number(heading.tagName.slice(1));
    entry.button.textContent = entry.text; entry.button.title = entry.text; entry.button.dataset.level = entry.level;
    entry.button.tabIndex = index === 0 ? 0 : -1;
    return entry;
  });
  const liveKeys = new Set(companionOutlineEntries.map(entry => entry.key));
  companionOutlineCollapsed = new Set([...companionOutlineCollapsed].filter(key => liveKeys.has(key)));
  list.replaceChildren(renderOutlineRows(companionOutlineEntries, toggleCompanionOutlineEntry, 'companion-outline-row-'));
  syncOutlineIndicator();
  applyOutlineRowVisibility(companionOutlineEntries, companionOutlineCollapsed);
  $('outline-count').textContent = `${headings.length} ${headings.length === 1 ? 'heading' : 'headings'}`;
  if (focused) {
    let target = companionOutlineEntries.find(entry => entry.key === focused.key);
    while (target?.row.hidden) target = companionOutlineEntries[target.parent];
    if (!target) target = companionOutlineEntries.find(entry => !entry.row.hidden);
    (focusToggle && target?.toggle ? target.toggle : target?.button)?.focus({ preventScroll: true });
  }
  list.scrollTop = top;
}
function showReadingCompanion(doc = current, follows = doc === current) {
  if (!doc.active) return;
  if (focusedPane === 'companion' && companionDocument !== doc) cancelPrintPreparation();
  if (typeof closeEditorPopups === 'function') closeEditorPopups();
  if ($('document-view').hidden && typeof showDocument === 'function') showDocument();
  companionDocument = doc; companionFollows = follows;
  companionMachine.send(follows ? 'FOLLOW' : 'PIN', { documentId: doc.documentId || null });
  updateCompanionSyncControl();
  $('reading-companion').hidden = false; $('pane-divider').hidden = false;
  $('document-view').classList.add('has-companion'); scheduleCompanionRender(0);
  if ($('document-view').classList.contains('pane-narrow')) { focusPane('companion'); $('companion-scroll').focus(); }
}
function closeReadingCompanion() {
  clearTimeout(companionTimer); clearTimeout(companionMaxTimer); companionMaxTimer = 0; ++companionGeneration; companionAbort?.abort(); cancelMermaidPending('companion');
  companionMachine.send('CLOSE');
  companionDocument = null; companionOutlineEntries = []; companionOutlineDocument = null; companionOutlineCollapsed.clear(); cancelAnimationFrame(companionSyncFrame); companionSyncFrame = 0; updateCompanionSyncControl();
  const find = $('companion-find');
  if (find) { find.hidden = true; find.querySelector('input').value = ''; updateCompanionFind(); }
  if (typeof syncFindControl === 'function') syncFindControl();
  $('reading-companion').hidden = true; $('pane-divider').hidden = true;
  $('document-view').classList.remove('has-companion'); focusPane('main'); $('reader-scroll').focus();
  // The companion borrows the outline list for its own items; rebuild the
  // document rows now rather than leaving them stale until the next debounce.
  if (typeof refreshEditorOutline === 'function') refreshEditorOutline();
  syncCompanionMachine();
}
function scheduleCompanionRender(delay = 180) {
  if (!companionDocument) { syncCompanionMachine(); return; }
  if (companionFollows) companionDocument = current;
  syncCompanionMachine();
  updateCompanionSyncControl();
  ++companionGeneration;
  const run = () => startCompanionRender().catch(toast);
  clearTimeout(companionTimer); companionTimer = setTimeout(run, delay);
  if (!companionMaxTimer) companionMaxTimer = setTimeout(run, 1000);
}
function startCompanionRender() {
  clearTimeout(companionTimer); clearTimeout(companionMaxTimer); companionTimer = companionMaxTimer = 0;
  const ready = renderReadingCompanion();
  companionRenderTask = { generation: companionGeneration, ready };
  ready.catch(() => { if (companionRenderTask?.ready === ready) companionRenderTask = null; });
  return ready;
}
function prepareCompanionPrint() {
  return companionRenderTask?.generation === companionGeneration ? companionRenderTask.ready : startCompanionRender();
}
function prefixCompanionIds(root) {
  const ids = [...root.querySelectorAll('[id]')].map(element => element.id);
  const localIds = new Set(ids);
  for (const element of root.querySelectorAll('[id]')) element.id = 'companion-' + element.id;
  for (const style of root.querySelectorAll('style')) { for (const id of ids.sort((a,b)=>b.length-a.length)) style.textContent = style.textContent.split('#' + id).join('#companion-' + id); }
  for (const anchor of root.querySelectorAll('[href^="#"]')) {
    const fragment = anchor.getAttribute('href').slice(1);
    let id;
    try { id = decodeURIComponent(fragment); } catch { continue; }
    if (localIds.has(id)) anchor.setAttribute('href', '#companion-' + id);
  }
  for (const element of root.querySelectorAll('*')) for (const attribute of [...element.attributes]) {
    if (attribute.value.includes('url(#')) element.setAttribute(attribute.name, attribute.value.replace(/url\(#([^)]+)\)/g, (url, id) => localIds.has(id) ? `url(#companion-${id})` : url));
  }
}
const PLACEHOLDER_IMAGE_SVG_PREFIX = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIzMjAiIGhlaWdodD0iNDgi';
function wrapCompanionImages(root) {
  for (const img of root.querySelectorAll('img')) {
    const src = img.getAttribute('src') || '';
    if (!src || src.startsWith(PLACEHOLDER_IMAGE_SVG_PREFIX) || img.closest('.image-viewer-host, .image-widget')) continue;
    const anchor = img.parentElement?.tagName === 'A' ? img.parentElement : null;
    if (anchor) {
      const hasOtherContent = [...anchor.childNodes].some(node => node !== img && (node.nodeType !== Node.TEXT_NODE || node.nodeValue.trim() !== ''));
      if (hasOtherContent) continue;
    }
    const target = anchor || img;
    const parent = target.parentElement;
    if (!parent) continue;
    const host = document.createElement('span');
    host.className = 'image-viewer-host';
    const soloInBlock = (parent.tagName === 'P' || parent.tagName === 'FIGURE')
      && [...parent.childNodes].every(node => node === target || (node.nodeType === Node.TEXT_NODE && node.nodeValue.trim() === ''));
    if (soloInBlock) host.dataset.block = 'true';
    parent.insertBefore(host, target);
    host.append(target);
  }
}
async function renderReadingCompanion() {
  if (companionFollows) companionDocument = current;
  syncCompanionMachine();
  const doc = companionDocument; if (!doc?.active) return;
  const generation = ++companionGeneration, revision = doc.revision, content = doc.content, theme = diagramThemeRevision;
  const valid = () => generation === companionGeneration && companionDocument === doc && doc.revision === revision && doc.content === content && theme === diagramThemeRevision;
  companionAbort?.abort(); companionAbort = new AbortController(); const signal = companionAbort.signal;
  cancelMermaidPending('companion');
  const result = await invoke('render_markdown', { documentId: doc.documentId, content, remoteImages, companion: true });
  if (!valid()) return;
  const root = $('companion-preview'), scroll = $('companion-scroll');
  const viewportTop = scroll.getBoundingClientRect().top;
  const anchor = [...root.querySelectorAll('[data-sourcepos]')].find(n => n.getBoundingClientRect().bottom > viewportTop);
  const position = anchor?.dataset.sourcepos, top = scroll.scrollTop;
  const offsetInContent = (node, rootTop) => node.getBoundingClientRect().top - rootTop;
  const oldOffset = anchor ? offsetInContent(anchor, root.getBoundingClientRect().top) : 0;
  const oldRootOffset = root.getBoundingClientRect().top - viewportTop + top;
  const reusableDiagrams = new Map();
  for (const host of root.querySelectorAll('.mermaid-host[data-mermaid-source][data-theme-revision]')) {
    if (Number(host.dataset.themeRevision) !== theme || !host.querySelector('svg')) continue;
    const source = host.dataset.mermaidSource;
    if (!reusableDiagrams.has(source)) reusableDiagrams.set(source, []);
    reusableDiagrams.get(source).push(host);
  }
  root.innerHTML = typeof result === 'string' ? result : result.html || '';
  for (const box of root.querySelectorAll('input[type=checkbox][data-task-index]')) {
    const item = box.closest('li');
    if (!item) continue;
    item.classList.add('task-item');
    box.disabled = true;
    if (!box.checked) continue;
    // Keep nested tasks independent of their parent's completion state.
    const label = document.createElement('span');
    label.className = 'task-complete';
    while (box.nextSibling && !box.nextSibling.matches?.('ul,ol')) label.append(box.nextSibling);
    box.after(label);
  }
  companionProjectedGeneration = generation;
  if (!result?.namespacedIds) prefixCompanionIds(root);
  wrapCompanionImages(root);
  prepareProjectionBlocks(root);
  companionSyncPositions = [...root.querySelectorAll('p[data-sourcepos],h1[data-sourcepos],h2[data-sourcepos],h3[data-sourcepos],h4[data-sourcepos],h5[data-sourcepos],h6[data-sourcepos],pre[data-sourcepos],li[data-sourcepos],table[data-sourcepos]')].map(node => ({ node, line: parseInt(node.dataset.sourcepos, 10) })).filter(entry => Number.isFinite(entry.line)).sort((a,b) => a.line - b.line);
  $('companion-name').textContent = doc.name;
  // A pinned/following companion can switch documents while its find bar is
  // open. Re-run the query against the new blocks so the count and jump are
  // not left over from the previous document.
  const companionFind = $('companion-find');
  if (companionFind && !companionFind.hidden) requestAnimationFrame(() => {
    if (companionDocument !== doc || companionFind.hidden) return;
    const sameDocument = companionFindOwner === doc;
    updateCompanionFind({ index: sameDocument ? companionMatchIndex : 0, reveal: !sameDocument });
  });
  const replacement = position && [...root.querySelectorAll('[data-sourcepos]')].find(n => n.dataset.sourcepos === position);
  // Compare unscrolled positions. Replacing the DOM can clamp scrollTop.
  const newRootOffset = root.getBoundingClientRect().top - viewportTop + scroll.scrollTop;
  scroll.scrollTop = replacement
    ? top + newRootOffset - oldRootOffset + offsetInContent(replacement, root.getBoundingClientRect().top) - oldOffset
    : top;
  await renderProjectionMath(root, valid);
  if (!valid()) return;
  await renderProjectionDiagrams(root, { valid, signal, owner: 'companion', reusableDiagrams, theme });
  if (!valid()) return;
  if (focusedPane === 'companion') focusPane('companion');
  scheduleCompanionSync();
}
function scheduleAutomaticSave(doc) {
  if (!doc?.documentId) return;
  const isReadOnly = target => target === current ? documentReadOnly : target.view?.readOnly;
  // Failed writes back off from 2s to 16s; the next successful write or a
  // new destination resets the delay. Conflicts never enter the retry loop.
  const attempts = doc.autoSaveFailure?.attempts || 0;
  const eligible = target => Boolean(
    preferences.get('autoSaveFiles', false) && target.path && documentIsDirty(target) &&
    target.writable !== false && !isReadOnly(target) && !target.autoSavePaused &&
    !quitCloseState && !windowCloseOwned
  );
  documentSessions.scheduleAutoSave(doc, {
    delay: 1000 * 2 ** Math.min(attempts, 4),
    canSchedule: eligible,
    canRun: target => {
      if (!eligible(target)) return false;
      return paneComposing || transitionLocked || busy ? 'defer' : true;
    },
    runSave: target => save(false, false, target, true)
  });
}
async function moveDocumentToNewWindow(doc = focusedDocument()) {
  if (!doc.documentId || transitionLocked) return false;
  if (doc === current) rememberDocument();
  const wasLocked = transitionLocked;
  try {
    doc.transferring = true; setTransitionLocked(true); documentSessions.cancelAutoSave(doc);
    await documentSessions.waitForSave(doc); await recoveryWriter.flush(doc);
    const session = JSON.parse(JSON.stringify(doc)); delete session.transferring; delete session.closing; delete session.superseded;
    await invoke('new_window',{documentId:doc.documentId,session});
    recoveryWriter.transferred(doc); documentSessions.remove(doc);
    if (companionDocument === doc) closeReadingCompanion();
    if (doc === current) {
      const next = [...documents.values()].at(-1);
      if (next) await activateDocument(next,false);
      else {
        current = {path:null,name:'Untitled.md',content:'',saved:'',active:false};
        if (activeFolder) {
          editor?.destroy(); editor = null; editorDocument = null; editorPath = null; ++renderGeneration; previewSnapshot = null; documentLimited = false;
          resetDocumentPresentation(); setLineEnding(null);
          await renderPreview();
          showDocument(); await refreshEditorSurface();
          ($('folder-items').querySelector('.folder-entry') || $('folder-new'))?.focus({ preventScroll: true });
        } else showWelcome();
      }
    }
    renderTabs(); persistWorkspace(); return true;
  } finally { doc.transferring = false; setTransitionLocked(wasLocked); if (documents.has(doc.documentId)) scheduleAutomaticSave(doc); }
}
async function mountTransferredDocument({ token, document: captured }) {
  if (!captured || typeof captured !== 'object' || typeof captured.content !== 'string') throw new Error('The transferred document could not be opened.');
  const wasLocked = transitionLocked;
  setTransitionLocked(true);
  outlineFollowSuspended = true;
  try {
    current = captured; current.active = true; registerDocument(current);
    documentMode = current.view?.mode || (current.writable === false ? 'reading' : 'edit'); documentReadOnly = current.view?.readOnly || false;
    setLineEnding(current.lineEnding || null); showDocument(); await refreshEditorSurface();
    for (const entry of outlineEntries) if (current.view?.outline?.includes(entry.offset)) toggleOutlineEntry(entry, false);
    $('reader-scroll').scrollTop = current.view?.scroll || 0;
    sourceScroller().scrollTop = current.view?.sourceScroll || 0;
    const findOpen = Boolean(current.view?.findOpen || current.view?.replaceOpen);
    $('find-input').value = current.view?.find || ''; $('find-bar').hidden = !findOpen; $('replace-bar').hidden = !current.view?.replaceOpen;
    if (findOpen) { updateFind(current.view?.findIndex, { reveal: false }); }
    syncDocumentChrome(); syncFindMachine(); syncCompanionMachine(); if (typeof syncFindControl === 'function') syncFindControl();
    await invoke('finish_window_transfer', { token, documentId: current.documentId });
    if (documentIsDirty(current)) {
      documentEdited(current);
      void recoveryWriter.flush(current);
    } else if (current.revision) void recoveryWriter.saved(current, current.revision);
  } finally { setTransitionLocked(wasLocked); outlineFollowSuspended = false; syncDocumentChrome(); syncDockIndicator(); updateActiveOutline({ instant: true }); }
  if (!document.activeElement || document.activeElement === document.body) $('reader-scroll').focus({ preventScroll: true });
  scheduleAutomaticSave(current);
}
function switchReadingPane() {
  if (!companionDocument) return;
  const pane = focusedPane === 'main' ? 'companion' : 'main';
  focusPane(pane);
  $(pane === 'main' ? 'reader-scroll' : 'companion-scroll').focus();
}
function initializePanes() {
  $('pane-switch').onclick = switchReadingPane;
  const main = $('reader-scroll'), parent = main.parentElement;
  const split = document.createElement('div'); split.className = 'pane-layout'; main.before(split); split.append(main);
  const divider = document.createElement('div'); divider.id='pane-divider'; divider.role='separator'; divider.tabIndex=0; divider.hidden=true; divider.setAttribute('aria-label','Resize reading panes'); divider.setAttribute('aria-orientation','vertical'); divider.setAttribute('aria-valuemin','25'); divider.setAttribute('aria-valuemax','75');
  const reader = document.createElement('section'); reader.id='reading-companion'; reader.hidden=true;
  reader.innerHTML='<header class="companion-head"><strong id="companion-name"></strong><button id="companion-edit" class="text-button" title="Open this document in the main pane">Edit in main pane</button><label id="companion-sync-control"><input id="companion-sync" type="checkbox"><span>Sync scroll</span></label><button id="companion-close" class="icon-button tiny" aria-label="Close reading companion" title="Close reading companion"><svg class="icon" aria-hidden="true"><use href="#i-close"/></svg></button></header><div id="companion-find" hidden><input type="search" aria-label="Find in reading companion"><span role="status"></span><button id="companion-find-close" class="icon-button tiny" aria-label="Close companion find" title="Close companion find"><svg class="icon" aria-hidden="true"><use href="#i-close"/></svg></button></div><div id="companion-scroll" class="companion-reader-scroll" tabindex="0" aria-label="Reading companion document"><article id="companion-preview" class="markdown"></article></div>';
  split.append(divider,reader);
  new ResizeObserver(entries => $('document-view').classList.toggle('pane-narrow', entries[0].contentRect.width < 720)).observe(split);
  let ratio=50; const resize = value => { ratio=Math.min(75,Math.max(25,value)); split.style.setProperty('--pane-ratio',ratio+'%'); divider.setAttribute('aria-valuenow',ratio); }; resize(50);
  divider.onkeydown=e=>{if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){e.preventDefault();resize(e.key==='Home'?25:e.key==='End'?75:ratio+(e.key==='ArrowLeft'?-5:5));}};
  let dragBounds = null, dragFrame = 0, pendingX = null;
  function applyDrag() {
    dragFrame = 0;
    if (dragBounds && pendingX !== null) resize((pendingX - dragBounds.left) / dragBounds.width * 100);
    pendingX = null;
  }
  function endResize() {
    if (dragFrame) cancelAnimationFrame(dragFrame);
    applyDrag();
    dragBounds = null;
    document.documentElement.classList.remove('pane-resizing');
  }
  divider.onpointerdown = event => {
    if (event.button !== 0) return;
    event.preventDefault();
    dragBounds = split.getBoundingClientRect();
    divider.setPointerCapture(event.pointerId);
    document.documentElement.classList.add('pane-resizing');
  };
  divider.onpointermove = event => {
    if (!dragBounds || !divider.hasPointerCapture(event.pointerId)) return;
    pendingX = event.clientX;
    if (!dragFrame) dragFrame = requestAnimationFrame(applyDrag);
  };
  divider.addEventListener('lostpointercapture',endResize);
  divider.addEventListener('pointercancel',endResize);
  window.addEventListener('blur',endResize);
  main.addEventListener('focusin',()=>{if(focusedPane!=='main')focusPane('main');}); main.addEventListener('pointerdown',()=>{if(focusedPane!=='main')focusPane('main');});
  reader.addEventListener('focusin', event => { if (!event.target.closest('#companion-sync-control') && focusedPane !== 'companion') focusPane('companion'); });
  reader.addEventListener('pointerdown', event => { if (!event.target.closest('#companion-sync-control') && focusedPane !== 'companion') focusPane('companion'); });
  $('companion-close').onclick=closeReadingCompanion;
  $('companion-edit').onclick=()=>enqueue(async()=>{
    const doc=companionDocument, previous=current;
    if (!doc) return;
    if (doc !== previous) {
      await activateDocument(doc);
      companionFollows=false;
      if (!previous.active) closeReadingCompanion();
      else { companionDocument=previous; syncCompanionMachine(); updateCompanionSyncControl(); scheduleCompanionRender(0); }
    }
    focusPane('main'); editor?.focus();
  });
  $('companion-find-close').onclick=()=>closeCompanionFind(true);
  const find = $('companion-find');
  const findInput = find.querySelector('input');
  findInput.placeholder = 'Find in companion…';
  findInput.oninput = updateCompanionFind;
  findInput.onkeydown = event => {
    if (event.key !== 'Enter') return;
    event.preventDefault(); navigateCompanionFind(event.shiftKey ? -1 : 1);
  };
  for (const [direction, label, symbol] of [[-1, 'Previous matching block', 'arrow-up'], [1, 'Next matching block', 'arrow-down']]) {
    const button = document.createElement('button'); button.type = 'button';
    button.className = 'icon-button tiny'; button.dataset.companionFindStep = direction;
    button.setAttribute('aria-label', label); button.title = label; button.disabled = true;
    button.append(icon(symbol)); button.onclick = () => navigateCompanionFind(direction);
    $('companion-find-close').before(button);
  }
  reader.onclick=e=>{const anchor=e.target.closest('a');if(anchor){e.preventDefault();if(anchor.getAttribute('href')?.startsWith('#')){
    const target = document.getElementById(anchor.getAttribute('href').slice(1));
    if (target && reader.contains(target)) { rememberPlace(); target.scrollIntoView(); }
  } else { const href = anchor.getAttribute('href'); if (/^(https?:|mailto:)/i.test(href)) invoke('open_link', {url:href}).catch(toast); else { const doc = companionDocument; enqueue(() => openDocumentLink(doc.documentId, href)); } }}};
  main.addEventListener('scroll', scheduleCompanionSync, { passive: true });
  $('document-source').addEventListener('scroll', scheduleCompanionSync, { passive: true });
  $('companion-sync').addEventListener('change', scheduleCompanionSync);
  const endComposition = () => { if (!paneComposing) return; paneComposing = false; scheduleAutomaticSave(current); };
  document.addEventListener('compositionstart', () => { paneComposing = true; }, true);
  document.addEventListener('compositionend', endComposition, true);
  document.addEventListener('focusout', endComposition, true);
  window.addEventListener('blur', endComposition);
  document.addEventListener('keydown',e=>{
    if (focusedPane !== 'companion') return;
    const escape = e.key === 'Escape' && !$('companion-find').hidden;
    const chord = (e.ctrlKey || e.metaKey) && !e.altKey;
    if (!escape && !chord) return;
    // A modal dialog owns the keyboard, so companion chords must not close the
    // companion, open its find bar, or save the document beneath it.
    if(document.querySelector('dialog[open]'))return;
    if (escape && !document.querySelector('.menu:not([hidden])')) { e.preventDefault(); e.stopPropagation(); closeCompanionFind(true); return; }
    if (!chord) return;
    const key = e.key.toLowerCase();
    const target=e.target, editing=target?.matches?.('input,textarea,select')||target?.isContentEditable;
    if(editing){
      // Text fields keep their native editing chords; only app-level
      // navigation/save shortcuts are claimed while the caret is in them.
      if(!['f','h','w','s'].includes(key))return;
    } else if(!['f','w','s','z','y','i','h','x','v'].includes(key))return;
    e.preventDefault();e.stopImmediatePropagation();
    if(key==='f'||key==='h')openCompanionFind();
    if(key==='w')closeReadingCompanion();
    if(key==='s')requestSave(e.shiftKey);
  },true);
}
let companionMatches = [], companionMatchIndex = -1, companionFindOwner = null;
function updateCompanionFind({ index = 0, reveal = true } = {}) {
  const find = $('companion-find');
  if (!find) return;
  companionFindFolds.reset();
  const query = find.querySelector('input').value.toLowerCase();
  $('companion-preview').querySelector('.companion-find-current')?.classList.remove('companion-find-current');
  const preview = $('companion-preview');
  const matching = query ? [...preview.querySelectorAll('p,h1,h2,h3,h4,h5,h6,li,pre,td')]
    .filter(node => node.textContent.toLowerCase().includes(query)) : [];
  const enclosingBlocks = new Set();
  for (const match of matching) {
    for (let node = match.parentElement; node && node !== preview && !enclosingBlocks.has(node); node = node.parentElement) enclosingBlocks.add(node);
  }
  companionMatches = matching.filter(node => !enclosingBlocks.has(node));
  companionMatchIndex = -1;
  companionFindOwner = companionDocument;
  for (const button of find.querySelectorAll('[data-companion-find-step]')) button.disabled = !companionMatches.length;
  if (companionMatches.length) selectCompanionMatch(Math.max(0, Math.min(index, companionMatches.length - 1)), reveal);
  else find.querySelector('[role=status]').textContent = query ? 'No matching blocks' : '';
}
function navigateCompanionFind(direction) {
  if (!companionMatches.length) return;
  selectCompanionMatch((companionMatchIndex + direction + companionMatches.length) % companionMatches.length, true);
}
function selectCompanionMatch(index, reveal) {
  companionMatches[companionMatchIndex]?.classList.remove('companion-find-current');
  companionMatchIndex = index;
  const node = companionMatches[companionMatchIndex];
  companionFindFolds.reveal(node);
  node.classList.add('companion-find-current');
  if (reveal) node.scrollIntoView({ block: 'center' });
  $('companion-find').querySelector('[role=status]').textContent = `${companionMatchIndex + 1} / ${companionMatches.length} blocks`;
}
function openCompanionFind() {
  const find = $('companion-find');
  if (!find) return;
  const wasHidden = find.hidden;
  find.hidden = false;
  if (wasHidden) updateCompanionFind();
  find.querySelector('input').focus();
  if(typeof syncFindControl==='function')syncFindControl();
}
function closeCompanionFind(focusCompanion = focusedPane === 'companion') {
  companionFindFolds.reset();
  const find = $('companion-find');
  if (!find) return;
  find.hidden = true;
  companionMatches[companionMatchIndex]?.classList.remove('companion-find-current');
  if (focusCompanion) $('companion-scroll').focus();
  if (typeof syncFindControl === 'function') syncFindControl();
}

// The formatted editor uses ProseMirror DOM, not renderer source-position attributes.
// Map its visible position back to Markdown, then align the companion's nearest block.
function updateCompanionSyncControl() {
  const control = $('companion-sync-control');
  if (!control) return;
  const sameDocument = Boolean(companionDocument && companionDocument === current);
  control.hidden = !sameDocument;
  if (!sameDocument) $('companion-sync').checked = false;
}
function scheduleCompanionSync() {
  if (companionSyncFrame || !$('companion-sync')?.checked || !companionDocument || companionDocument !== current) return;
  companionSyncFrame = requestAnimationFrame(() => { companionSyncFrame = 0; syncCompanionScroll(); });
}
function syncCompanionScroll() {
  if (!$('companion-sync').checked || companionDocument !== current) return;
  const main = $('reader-scroll'), preview = $('companion-scroll');
  const source = sourceScroller();
  let line;
  if (documentMode === 'source') {
    if (virtualSource) line = virtualSource.lineAtViewport() + 1;
    else {
      if (sourceLineHeightSize !== fontSize) {
        sourceLineHeight = parseFloat(getComputedStyle(source).lineHeight) || 24;
        sourceLineHeightSize = fontSize;
      }
      line = Math.floor(source.scrollTop / sourceLineHeight) + 1;
    }
  } else {
    const bounds = main.getBoundingClientRect();
    const offset = editor?.sourceAtCoords?.({ left: bounds.left + bounds.width / 2, top: bounds.top + 16 });
    if (offset != null) {
      if (companionSyncContent !== current.content) { companionSyncContent = current.content; companionSyncLineStarts = lineStartsFor(current.content); }
      let low = 0, high = companionSyncLineStarts.length;
      while (low < high) { const mid = (low + high) >>> 1; if (companionSyncLineStarts[mid] <= offset) low = mid + 1; else high = mid; }
      line = Math.max(1, low);
    }
  }
  if (line && companionSyncPositions.length) {
    let low = 0, high = companionSyncPositions.length;
    while (low < high) { const mid = (low + high) >>> 1; if (companionSyncPositions[mid].line <= line) low = mid + 1; else high = mid; }
    const match = companionSyncPositions[Math.max(0, low - 1)]?.node;
    if (match?.isConnected) { preview.scrollTop += match.getBoundingClientRect().top - preview.getBoundingClientRect().top; return; }
  }
  // Fallback for a document without source-mapped blocks or an unmounted editor.
  const scroller = documentMode === 'source' ? source : main;
  const range = scroller.scrollHeight - scroller.clientHeight;
  preview.scrollTop = range > 0 ? scroller.scrollTop / range * (preview.scrollHeight - preview.clientHeight) : 0;
}
