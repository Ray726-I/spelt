'use strict';
// Outline presentation is independent of document navigation and source offsets.
// Indentation compresses with depth: full steps for the first three heading
// levels, then smaller steps so deep headings keep horizontal room.
const OUTLINE_LEVEL_INDENT = [0, 0, 14, 28, 36, 44, 52];
let outlineStateDocument = null, outlineCollapsed = new Set(), outlineContextEntry = null, outlineTabEntry = null;

function renderOutlineRows(entries, onToggle, prefix = 'outline-row-') {
  const stack = [], fragment = document.createDocumentFragment();
  entries.forEach((entry, index) => {
    while (stack.length && entries[stack[stack.length - 1]].level >= entry.level) stack.pop();
    entry.parent = stack.length ? stack[stack.length - 1] : -1;
    entry.children = [];
    if (entry.parent >= 0) entries[entry.parent].children.push(index);
    entry.depth = stack.length;
    stack.push(index);
    const row = entry.row || document.createElement('div');
    // Reconciled rows keep their active/context state alongside the reused button.
    row.classList.add('outline-row'); row.id = prefix + index;
    // The hover wash covers the row without repainting the label background.
    if (!entry.wash) {
      const wash = document.createElement('span'); wash.className = 'outline-wash'; wash.setAttribute('aria-hidden', 'true');
      entry.wash = wash;
    }
    // Indentation follows heading level on a compressed scale (14px steps to
    // level 3, then 8px) instead of tree depth, so deep headings keep room.
    // Disclosure chevrons stay in one fixed gutter; the tree spine in CSS
    // uses depth only to decide whether a row hangs off a parent.
    row.style.setProperty('--outline-indent', `${OUTLINE_LEVEL_INDENT[Math.min(Math.max(entry.level || 1, 1), 6)] ?? 0}px`);
    row.dataset.depth = entry.depth;
    if (!entry.row) row.append(entry.wash, entry.button);
    entry.row = row;
    fragment.append(row);
  });
  for (const entry of entries) {
    entry.row.classList.toggle('outline-parent', Boolean(entry.children.length));
    if (!entry.children.length) {
      entry.toggle?.remove(); entry.toggle = null;
      entry.button.removeAttribute('aria-keyshortcuts');
      continue;
    }
    if (!entry.toggle) {
      const toggle = document.createElement('button'); toggle.className = 'outline-disclosure'; toggle.tabIndex = -1;
      toggle.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-chevron"/></svg>';
      toggle.onclick = () => onToggle(entry);
      entry.toggle = toggle; entry.row.prepend(toggle);
    }
    entry.button.setAttribute('aria-keyshortcuts', 'ArrowLeft ArrowRight');
  }
  return fragment;
}

function buildOutlineTree(previousEntries = []) {
  const list = $('outline-items'), focused = previousEntries.find(entry => entry.row?.contains(document.activeElement));
  const focusedIndex = previousEntries.indexOf(focused), focusToggle = focused?.toggle === document.activeElement;
  const switching = outlineStateDocument !== current;
  const scrollTop = switching ? 0 : list.scrollTop;
  if (switching) {
    outlineStateDocument = current;
    outlineCollapsed = new Set();
    outlineContextEntry = null; outlineTabEntry = null;
  }
  const liveKeys = new Set(outlineEntries.map(entry => entry.key || entry.id));
  outlineCollapsed = new Set([...outlineCollapsed].filter(key => liveKeys.has(key)));
  const fragment = renderOutlineRows(outlineEntries, toggleOutlineEntry);
  list.replaceChildren(fragment);
  applyOutlineVisibility();
  if (focused) {
    let target = outlineEntries.includes(focused) ? focused : outlineEntries[Math.min(focusedIndex, outlineEntries.length - 1)];
    while (target?.row.hidden) target = outlineEntries[target.parent];
    if (!target) target = outlineEntries.find(entry => !entry.row.hidden);
    (focusToggle && target?.toggle ? target.toggle : target?.button)?.focus({ preventScroll: true });
  }
  if (!outlineFollowSuspended) list.scrollTop = scrollTop;
}

function toggleOutlineEntry(entry, expand = outlineCollapsed.has(entry.key || entry.id)) {
  if (!entry.children.length) return;
  if (expand) outlineCollapsed.delete(entry.key || entry.id); else outlineCollapsed.add(entry.key || entry.id);
  applyOutlineVisibility(expand);
  if (document.activeElement?.closest('.outline-row')?.hidden) entry.button.focus({ preventScroll: true });
}

function applyOutlineRowVisibility(entries, collapsed, animate = false) {
  const newlyVisible = [];
  entries.forEach(entry => {
    let shown = true;
    for (let parent = entry.parent; parent >= 0; parent = entries[parent].parent) {
      if (collapsed.has(entries[parent].key || entries[parent].id)) { shown = false; break; }
    }
    if (animate && shown && entry.row.hidden && newlyVisible.length < 15) newlyVisible.push(entry.button);
    if (entry.row.hidden === shown) entry.row.hidden = !shown;
    if (entry.toggle) {
      const expanded = !collapsed.has(entry.key || entry.id);
      entry.toggle.setAttribute('aria-expanded', String(expanded));
      entry.toggle.setAttribute('aria-label', (expanded ? 'Collapse ' : 'Expand ') + entry.text);
      entry.toggle.title = expanded ? 'Collapse section' : 'Expand section';
    }
  });
  animateRevealedRows(newlyVisible);
}

function applyOutlineVisibility(animate = false) {
  applyOutlineRowVisibility(outlineEntries, outlineCollapsed, animate);
  $('outline-count').textContent = outlineEntries.length ? `${outlineEntries.length} ${outlineEntries.length === 1 ? 'section' : 'sections'}` : 'No headings';
  syncOutlineContext({ instant: true });
}

function syncOutlineContext(options) {
  outlineContextEntry?.button.classList.remove('active-ancestor');
  outlineContextEntry?.row?.classList.remove('is-active-ancestor');
  let index = outlineActiveIndex;
  while (index >= 0 && outlineEntries[index]?.row.hidden) index = outlineEntries[index].parent;
  outlineContextEntry = index >= 0 ? outlineEntries[index] : null;
  if (outlineContextEntry && index !== outlineActiveIndex) {
    outlineContextEntry.button.classList.add('active-ancestor');
    outlineContextEntry.row?.classList.add('is-active-ancestor');
  }
  const tabEntry = outlineContextEntry || outlineEntries.find(entry => !entry.row.hidden);
  if (outlineTabEntry !== tabEntry) {
    if (outlineTabEntry) outlineTabEntry.button.tabIndex = -1;
    if (tabEntry) tabEntry.button.tabIndex = 0;
    outlineTabEntry = tabEntry;
  }
  syncOutlineIndicator(options);
  return outlineContextEntry?.button;
}

function syncOutlineIndicator({ instant = false } = {}) {
  const list = $('outline-items');
  if (outlineFollowSuspended) {
    delete list.dataset.outlineIndicator;
    return;
  }
  const companion = typeof focusedPane !== 'undefined' && focusedPane === 'companion';
  const row = companion
    ? list.querySelector('.outline-row.is-active, .outline-row.is-active-ancestor')
    : outlineContextEntry?.row;
  if (row?.parentElement !== list || !list.clientWidth || !list.clientHeight) {
    delete list.dataset.outlineIndicator;
    return;
  }
  // One composited shape moves within the scroll content. The old and new
  // rows never have to repaint independent pieces of the current highlight.
  const bounds = row.getBoundingClientRect(), viewport = list.getBoundingClientRect();
  list.toggleAttribute('data-indicator-instant', instant || !list.hasAttribute('data-outline-indicator'));
  list.style.setProperty('--indicator-x', `${bounds.left - viewport.left - list.clientLeft + list.scrollLeft}px`);
  list.style.setProperty('--indicator-y', `${bounds.top - viewport.top - list.clientTop + list.scrollTop}px`);
  list.style.setProperty('--indicator-width', `${bounds.width}px`);
  list.style.setProperty('--indicator-height', `${bounds.height}px`);
  list.dataset.outlineIndicator = row.classList.contains('is-active-ancestor') ? 'ancestor' : 'active';
}
new ResizeObserver(() => syncOutlineIndicator({ instant: true })).observe($('outline-items'));

function focusOutlineEntry(entry, allEntries) {
  if (!entry || entry.row.hidden) return;
  if (allEntries === outlineEntries) {
    if (outlineTabEntry && outlineTabEntry !== entry) outlineTabEntry.button.tabIndex = -1;
    outlineTabEntry = entry;
  } else if (allEntries) {
    for (const item of allEntries) if (item !== entry && item.button.tabIndex === 0) item.button.tabIndex = -1;
  }
  entry.button.tabIndex = 0;
  entry.button.focus({ preventScroll: true });
  entry.button.scrollIntoView({ block: 'nearest' });
}

function navigateOutline(event, allEntries, collapsed, toggle) {
  if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const entries = allEntries.filter(entry => !entry.row.hidden);
  const index = entries.findIndex(entry => entry.row.contains(document.activeElement));
  const entry = entries[index];
  if (!entry) return;
  event.preventDefault();
  if (event.key === 'ArrowRight') {
    if (collapsed.has(entry.key || entry.id)) toggle(entry, true);
    else focusOutlineEntry(entry.children.map(child => allEntries[child]).find(child => !child.row.hidden), allEntries);
  } else if (event.key === 'ArrowLeft') {
    if (entry.children.length && !collapsed.has(entry.key || entry.id)) toggle(entry, false);
    else focusOutlineEntry(allEntries[entry.parent], allEntries);
  } else {
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? entries.length - 1
      : (index + (event.key === 'ArrowDown' ? 1 : -1) + entries.length) % entries.length;
    focusOutlineEntry(entries[next], allEntries);
  }
}
$('outline-items').addEventListener('keydown', event => {
  if (focusedPane === 'companion') navigateOutline(event, companionOutlineEntries, companionOutlineCollapsed, toggleCompanionOutlineEntry);
  else navigateOutline(event, outlineEntries, outlineCollapsed, toggleOutlineEntry);
});
