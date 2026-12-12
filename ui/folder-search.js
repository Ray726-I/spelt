'use strict';
// Folder contents search owns its sidebar; Ctrl+F keeps its document-only scope.
let grepEpoch = 0, grepTimer, grepResultsFolder = null, grepPending = null;
// Native request ordering lasts for the window, including webview reloads.
const grepRequestKey = 'folio.folderSearchRequest';
let grepRequestId = Math.floor(performance.timeOrigin * 1000);
try {
  const previous = Number(sessionStorage.getItem(grepRequestKey));
  if (Number.isSafeInteger(previous) && previous < Number.MAX_SAFE_INTEGER) grepRequestId = Math.max(grepRequestId, previous);
} catch {}
function nextFolderSearchRequest() {
  const id = ++grepRequestId;
  try { sessionStorage.setItem(grepRequestKey, String(id)); } catch {}
  return id;
}
function cancelPendingFolderSearch() {
  if (grepPending === null) return;
  grepPending = null;
  invoke('search_folder', { query: '', requestId: nextFolderSearchRequest() }).catch(() => {});
}
function focusFolderMatch(matches, index) {
  const match = matches[index];
  if (!match) return;
  matches.forEach(button => { button.tabIndex = button === match ? 0 : -1; });
  match.focus();
}
function clearFolderSearch() {
  ++grepEpoch; clearTimeout(grepTimer); grepResultsFolder = null;
  cancelPendingFolderSearch();
  $('folder-search-input').value = ''; $('folder-search-results').replaceChildren();
  $('folder-search-status').textContent = 'Type to search folder contents.';
  $('folder-search-root').textContent = activeFolder?.name || '';
}
function openFolderSearch() {
  if (!activeFolder) { openFind(); return; }
  if (typeof closeEditorPopups === 'function') closeEditorPopups();
  // Home can leave the welcome screen visible while a folder is still open.
  // Show the document/folder surface before focusing the search field.
  if ($('document-view').hidden) showDocument();
  if (grepResultsFolder && !samePath(grepResultsFolder, activeFolder.path)) clearFolderSearch();
  dockTab = 'search'; dockVisible = true; dockAutoClosed = false; dockAutoClosedTab = null; outlineVisible = false; folderVisible = false;
  $('folder-search-root').textContent = activeFolder.name;
  $('folder-search-root').title = activeFolder.path;
  renderNavigationDock(); $('folder-search-input').focus();
}
function folderBufferHits(query, document) {
  const results = [], needle = query.toLowerCase(); let offset = 0;
  for (const [index, line] of document.content.split('\n').entries()) {
    if (line.toLowerCase().includes(needle)) {
      const span = foldedSearchSpan(line, query);
      const start = Math.max(0, (span?.from || 0) - 40);
      results.push({ path: document.path, name: document.name, line: index + 1, offset, length: line.length, snippet: line.slice(start, start + 180), buffer: document.content });
      if (results.length > 100) break;
    }
    offset += line.length + 1;
  }
  return results;
}
function foldedSearchSpan(text, query) {
  const needle = query.toLowerCase(), lowered = text.toLowerCase(), at = lowered.indexOf(needle);
  if (at < 0 || !needle) return null;
  // Most text lowercases one-to-one; map offsets directly instead of building
  // a per-character table for every search result and click.
  if (lowered.length === text.length) return { from: at, to: at + needle.length };
  const ranges = []; let offset = 0;
  for (const character of text) {
    for (let i = 0; i < character.toLowerCase().length; i++) ranges.push([offset, offset + character.length]);
    offset += character.length;
  }
  return { from: ranges[at][0], to: ranges[at + needle.length - 1][1] };
}
function folderSearchBuffers(folder) {
  const buffers = new Map();
  for (const doc of [...documents.values(), current]) {
    if (doc.active && isWithin(doc.path || '', folder)) buffers.set(pathKey(doc.path), doc);
  }
  return buffers;
}
async function searchFolderContents(restoreMatch = null) {
  const epoch = ++grepEpoch, folder = activeFolder?.path, options = parseFolderSearch($('folder-search-input').value), {query, include, exclude} = options;
  const results = $('folder-search-results'), status = $('folder-search-status');
  results.replaceChildren();
  if (!folder || !query) { status.textContent = 'Type to search folder contents.'; return; }
  grepResultsFolder = folder; status.textContent = 'Searching…';
  const openBeforeSearch = folderSearchBuffers(folder);
  try {
    grepPending = epoch;
    const openPaths = [...openBeforeSearch.values()].map(doc => doc.path);
    const response = await invoke('search_folder', { query, include, exclude, openPaths, requestId: nextFolderSearchRequest() }).finally(() => {
      if (grepPending === epoch) grepPending = null;
    });
    if (epoch !== grepEpoch || activeFolder?.path !== folder) return;
    if (response?.cancelled) {
      status.textContent = 'Search interrupted. Press Enter to retry.';
      return;
    }
    let hits = Array.isArray(response?.results) ? response.results : [], limited = Boolean(response?.truncated);
    hits = hits.filter(hit => hit && typeof hit === 'object' && typeof hit.path === 'string' && hit.path);
    // Tabs can open or close while the scan is running. Reconcile the disk
    // exclusions before merging matches from the latest in-memory text.
    const buffers = folderSearchBuffers(folder);
    if (buffers.size !== openBeforeSearch.size || [...buffers.keys()].some(path => !openBeforeSearch.has(path))) {
      return searchFolderContents(restoreMatch);
    }
    const pathAllowed = folderPathFilter(folder, options);
    hits = hits.filter(hit => !buffers.has(pathKey(hit.path)) && pathAllowed(hit.path));
    const liveHits = [];
    for (const doc of buffers.values()) {
      if (!pathAllowed(doc.path)) continue;
      liveHits.push(...folderBufferHits(query, doc).slice(0, 101 - liveHits.length));
      if (liveHits.length > 100) break;
    }
    if (hits.length + liveHits.length > 100) limited = true;
    // Preserve native result order while reserving room for live buffers.
    hits = hits.slice(0, Math.max(0, 100 - liveHits.length)).concat(liveHits).slice(0, 100);
    const groups = new Map();
    for (const hit of hits) {
      if (!groups.has(hit.path)) {
        const group = document.createElement('section'), title = document.createElement('h3');
        group.className = 'grep-file';
        const label = document.createElement('span');
        label.className = 'tree-label';
        title.append(label);
        const name = hit.path.slice(folder.length).replace(/^[/\\]/, '') || hit.name || basename(hit.path);
        setTreeLabel(title, { name });
        title.title = hit.path; group.append(title); results.append(group); groups.set(hit.path, group);
      }
      const button = document.createElement('button'); button.className = 'grep-match'; button.type = 'button';
      button.tabIndex = -1;
      button.dataset.match = JSON.stringify([hit.path, hit.line]);
      const line = document.createElement('span'), snippet = document.createElement('span');
      line.className = 'grep-line'; line.textContent = String(hit.line || 1);
      snippet.className = 'grep-snippet';
      const text = typeof hit.snippet === 'string' ? hit.snippet : '', span = foldedSearchSpan(text, query);
      if (span) {
        const mark = document.createElement('mark'); mark.textContent = text.slice(span.from, span.to);
        snippet.append(document.createTextNode(text.slice(0, span.from)), mark, document.createTextNode(text.slice(span.to)));
      } else snippet.textContent = text;
      button.append(line, snippet); button.title = `${hit.name || hit.path}:${hit.line || 1} · ${text}`;
      button.onclick = async () => {
        if (activeFolder?.path !== folder) return;
        const opened = samePath(current.path || '', hit.path) ? true : await enqueue(() => activeFolder?.path === folder && openPath(hit.path));
        if (!opened || !samePath(current.path || '', hit.path)) return;
        const owner = current, snapshot = current.content;
        let stale = (hit.buffer !== undefined && hit.buffer !== snapshot) || (hit.buffer === undefined && dirty());
        if (hit.buffer === undefined && hit.fingerprint) {
          try {
            const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(snapshot));
            const fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
            stale ||= fingerprint !== hit.fingerprint;
          } catch { stale = true; }
        }
        if (current !== owner || current.content !== snapshot) return;
        if (stale) {
          await searchFolderContents(button.dataset.match);
          if (activeFolder?.path === folder) status.textContent = 'Results refreshed after edits. Select a matching line.';
          return;
        }
        // Folder search is always a literal, case-insensitive line search.
        // Do not reuse the document find bar's case/word/regex options here:
        // they can make a perfectly valid folder hit impossible to locate.
        const offset = Math.min(current.content.length, Math.max(0, Number(hit.offset) || 0));
        const lineEnd = Math.min(current.content.length, offset + (Number(hit.length) || 0));
        const span = foldedSearchSpan(current.content.slice(offset, lineEnd), query);
        const from = span ? offset + span.from : offset;
        const to = span ? offset + span.to : offset;
        jumpToSource(from, to);
        if (span && documentMode !== 'source') editor?.highlightRange?.(from, to);
      };
      groups.get(hit.path).append(button);
    }
    const buttons = [...results.querySelectorAll('button.grep-match')];
    if (buttons.length) buttons[0].tabIndex = 0;
    if (restoreMatch !== null && document.activeElement === document.body) {
      if (buttons.length) focusFolderMatch(buttons, Math.max(0, buttons.findIndex(button => button.dataset.match === restoreMatch)));
      else $('folder-search-input').focus();
    }
    status.textContent = `${hits.length} matching ${hits.length === 1 ? 'line' : 'lines'} in ${groups.size} ${groups.size === 1 ? 'file' : 'files'}`
      + (limited ? ' · Search limited; narrow your query. Some files or results were skipped.' : '');
  } catch (error) { if (epoch === grepEpoch && activeFolder?.path === folder) status.textContent = errorMessage(error); }
}
function initializeFolderSearch() {
  const input = $('folder-search-input'), results = $('folder-search-results');
  const resultButtons = () => [...results.querySelectorAll('button.grep-match')];
  $('folder-search-input').addEventListener('input', () => {
    ++grepEpoch; clearTimeout(grepTimer); cancelPendingFolderSearch();
    // Remove stale clickable results immediately while the next query is pending.
    $('folder-search-results').replaceChildren();
    $('folder-search-status').textContent = $('folder-search-input').value ? 'Searching…' : 'Type to search folder contents.';
    grepTimer = setTimeout(searchFolderContents, 180);
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const buttons = resultButtons();
      if (!buttons.length) return;
      event.preventDefault();
      focusFolderMatch(buttons, event.key === 'ArrowDown' ? 0 : buttons.length - 1);
    }
    else if (event.key === 'Enter') {
      event.preventDefault();
      const match = results.querySelector('.grep-match[tabindex="0"]');
      if (match) { match.focus(); match.click(); }
      else { clearTimeout(grepTimer); void searchFolderContents(); }
    }
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dockVisible = false; renderNavigationDock(); document.querySelector('[data-rail-action="find"]').focus(); }
  });
  results.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation(); input.focus(); return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const buttons = resultButtons(), index = buttons.indexOf(event.target);
    if (index < 0) return;
    event.preventDefault();
    if (event.key === 'ArrowUp' && index === 0) { input.focus(); return; }
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : Math.min(buttons.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1));
    focusFolderMatch(buttons, next);
  });
  $('folder-search-close').onclick = () => { dockVisible = false; renderNavigationDock(); document.querySelector('[data-dock-tab="search"]')?.focus(); };
}
