'use strict';
// Preview rendering, lazy math/diagram assets, and diagram lifecycle.
let renderGeneration = 0, previewSnapshot = null, diagramThemeRevision = 0;
const assetLoads = new Map();
function loadAsset(url, style = false) {
  if (assetLoads.has(url)) return assetLoads.get(url);
  const promise = new Promise((resolve, reject) => {
    const element = document.createElement(style ? 'link' : 'script');
    if (style) { element.rel = 'stylesheet'; element.href = url; }
    else { element.src = url; element.async = true; }
    element.addEventListener('load', () => resolve(), { once: true });
    element.addEventListener('error', () => { element.remove(); assetLoads.delete(url); reject(new Error(`Unable to load ${url}`)); }, { once: true });
    document.head.append(element);
  });
  assetLoads.set(url, promise);
  return promise;
}
// Only undo disclosure changes that Find still owns. A user's own toggle wins.
function findDisclosures() {
  const opened = new Set();
  function release(event) {
    const fold = event.currentTarget;
    if (fold.open && event.type === 'toggle') return;
    opened.delete(fold);
    fold.removeEventListener('toggle', release);
    fold.removeEventListener('click', manual, true);
  }
  function manual(event) {
    if (event.target.closest('summary')?.parentElement === event.currentTarget) release(event);
  }
  return {
    reveal(node) {
      for (let fold = node.closest('details'); fold; fold = fold.parentElement?.closest('details')) {
        if (fold.open || fold.querySelector(':scope > summary')?.contains(node)) continue;
        opened.add(fold);
        fold.open = true;
        fold.addEventListener('toggle', release);
        fold.addEventListener('click', manual, true);
      }
    },
    reset() {
      for (const fold of opened) {
        fold.removeEventListener('toggle', release);
        fold.removeEventListener('click', manual, true);
        fold.open = false;
      }
      opened.clear();
    }
  };
}
const mainFindFolds = findDisclosures(), companionFindFolds = findDisclosures();

let katexLoading = null, katexStylesLoaded = false;
function loadKatex() {
  if (window.katex && katexStylesLoaded) return Promise.resolve(window.katex);
  if (!katexLoading) {
    const styles = katexStylesLoaded
      ? Promise.resolve()
      : loadAsset('vendor/katex/katex.min.css', true).then(() => { katexStylesLoaded = true; });
    const script = window.katex ? Promise.resolve() : loadAsset('vendor/katex/katex.min.js');
    katexLoading = Promise.all([styles, script])
      .then(() => {
        if (!window.katex) throw new Error('KaTeX did not initialize');
        return window.katex;
      })
      .catch(error => { katexLoading = null; throw error; });
  }
  return katexLoading;
}

// Keep controls outside scrolling code and table content. Mermaid replaces its own pre.
function prepareProjectionBlocks(root) {
  for (const pre of root.querySelectorAll('pre')) {
    if (!pre.querySelector(':scope > code') || pre.querySelector(':scope > code[class~="language-mermaid" i]') ||
        pre.closest('td,th,.projected-code')) continue;
    const wrapper = document.createElement('div');
    wrapper.className = 'projected-code';
    pre.replaceWith(wrapper);
    wrapper.append(pre);
  }
  for (const table of root.querySelectorAll('table')) {
    if (table.closest('td,th,.projected-table')) continue;
    const wrapper = document.createElement('div');
    wrapper.className = 'projected-table';
    table.replaceWith(wrapper);
    wrapper.append(table);
  }
}

async function renderProjectionMath(root, isCurrent) {
  const formulas = root.querySelectorAll('[data-math-style]');
  if (!formulas.length) return;
  let katex;
  try { katex = await loadKatex(); } catch {}
  if (!isCurrent()) return;
  for (const formula of formulas) {
    const source = formula.textContent;
    try {
      if (!katex) { formula.classList.add('math-error'); continue; }
      katex.render(source, formula, {
        displayMode: formula.dataset.mathStyle === 'display', throwOnError: true, trust: false, strict: 'warn'
      });
      if (formula.dataset.mathStyle === 'display' && formula.parentElement.matches('p') &&
          [...formula.parentElement.childNodes].every(node => node === formula || !node.textContent.trim())) {
        formula.classList.add('math-block', 'math-formula');
      }
    } catch {
      formula.textContent = source;
      formula.classList.add('math-error');
    }
  }
}

let outlineEntries = [], outlineActiveFrame = null, outlineActiveIndex = -1;
// While a tab switch rebuilds the editor the reader passes through
// intermediate scroll positions (cleared content, then restored offset). The
// spy must ignore those and only read the settled position afterwards.
let outlineFollowSuspended = false;
// An outline click drives the reader itself. Without a brief suppression the
// scroll it causes re-runs the spy mid-gesture and flips the highlight to
// whichever heading happens to cross the spy line first.
let outlineSuppressUntil = 0;
function suppressOutlineFollow(milliseconds = 400) { outlineSuppressUntil = Date.now() + milliseconds; }
// The spy line sits 88px below the reader top. Outline jumps land the target
// heading on this same line so the manual highlight and the spy agree.
const OUTLINE_SPY_OFFSET = 88;
function setActiveOutline(index, options) {
  if (!outlineEntries.length) return;
  const active = Math.max(0, Math.min(index, outlineEntries.length - 1));
  if (active === outlineActiveIndex) {
    if (options?.instant) syncOutlineIndicator(options);
    return;
  }
  const previous = outlineActiveIndex;
  outlineActiveIndex = active;
  const paint = entryIndex => {
    const entry = outlineEntries[entryIndex];
    if (!entry) return;
    const selected = entryIndex === active;
    entry.button.classList.toggle('active', selected);
    entry.row?.classList.toggle('is-active', selected);
    if (selected) entry.button.setAttribute('aria-current', 'location');
    else entry.button.removeAttribute('aria-current');
  };
  paint(previous);
  paint(active);
  const list = $('outline-items'), selected = syncOutlineContext(options);
  if (!selected) return;
  if (!list.clientHeight || list.scrollHeight <= list.clientHeight) return;
  // A new section supersedes any previous follow animation, including when
  // the new highlight is already comfortably visible after reversing direction.
  list.scrollTo({ top: list.scrollTop, behavior: 'instant' });
  const bounds = list.getBoundingClientRect(), item = selected.getBoundingClientRect();
  // Leave context above and below the current section. Recenter only when it
  // enters an outer quarter, so the outline stays still between adjustments.
  const top = bounds.top + list.clientTop, margin = list.clientHeight * .25;
  if (item.top >= top + margin && item.bottom <= top + list.clientHeight - margin) return;
  const target = list.scrollTop + (item.top + item.bottom) / 2 - top - list.clientHeight / 2;
  const scrollTop = Math.max(0, Math.min(target, list.scrollHeight - list.clientHeight));
  if (Math.abs(list.scrollTop - scrollTop) < 1) return;
  // Scroll-driven follows glide; programmatic jumps (outline click, tab
  // switch) snap so there is nothing to wait for and no mid-animation state
  // for a rapid reversal to land on.
  const instant = options?.instant || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  list.scrollTo({ top: scrollTop, behavior: instant ? 'instant' : 'smooth' });
}
function connectedHeadingPosition(index, low, high) {
  const entry = outlineEntries[index];
  if (entry?.element?.isConnected) return { index, position: entry.element.getBoundingClientRect().top };
  for (let offset = 1; index - offset >= low || index + offset <= high; offset++) {
    if (index - offset >= low && outlineEntries[index - offset]?.element?.isConnected) {
      return { index: index - offset, position: outlineEntries[index - offset].element.getBoundingClientRect().top };
    }
    if (index + offset <= high && outlineEntries[index + offset]?.element?.isConnected) {
      return { index: index + offset, position: outlineEntries[index + offset].element.getBoundingClientRect().top };
    }
  }
  return null;
}
function updateActiveOutline(options) {
  if (!outlineEntries.length) return;
  if (outlineFollowSuspended || Date.now() < outlineSuppressUntil) return;
  if (typeof focusedPane !== 'undefined' && focusedPane === 'companion') return;
  if ($('outline').hidden) return;
  const source = documentMode === 'source';
  if (source && !documentLimited) return;
  const scroller = $('reader-scroll');
  if (!source && scroller.scrollTop > 0 && scroller.scrollHeight > scroller.clientHeight &&
      scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) {
    for (let index = outlineEntries.length - 1; index >= 0; index--) {
      if (outlineEntries[index]?.element?.isConnected) { setActiveOutline(index, options); return; }
    }
  }
  // A heading jump can round scrollTop to a whole pixel. Give the spy the
  // same tolerance so restoring that position still highlights the heading.
  const line = source ? sourceLineAtViewport($('document-source')) : scroller.getBoundingClientRect().top + OUTLINE_SPY_OFFSET + 1;
  let low = 0, high = outlineEntries.length - 1, active = 0;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (source) {
      const position = outlineEntries[middle].lineNumber;
      if ((position ?? Infinity) <= line) {
        active = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    } else {
      const probe = connectedHeadingPosition(middle, low, high);
      if (!probe) break;
      if (probe.position <= line) {
        active = probe.index;
        low = probe.index + 1;
      } else {
        high = probe.index - 1;
      }
    }
  }
  setActiveOutline(active, options);
}
function scheduleOutlineActive() {
  if (outlineActiveFrame !== null) return;
  outlineActiveFrame = requestAnimationFrame(() => { outlineActiveFrame = null; updateActiveOutline(); });
}
$('reader-scroll').addEventListener('scroll', scheduleOutlineActive, { passive: true });
$('document-source').addEventListener('scroll', scheduleOutlineActive, { passive: true });
window.addEventListener('resize', scheduleOutlineActive);

async function renderPreview(restoreScroll) {
  await mountUnifiedEditor();
  if (restoreScroll !== undefined) $('reader-scroll').scrollTop = restoreScroll;
}
// Mermaid diagrams render in the offline renderer webview over a native
// bridge; the main page never loads or executes Mermaid itself. Results are
// routed by request id. Only payloads that are ok AND backend-sanitized are
// inserted; everything else becomes text plus the diagram source.
let mermaidBridgeId = 0;
const mermaidPending = new Map();
let mermaidBridgeListener = null;
function onMermaidRenderResult(event) {
  const payload = event && typeof event === 'object' && 'payload' in event ? event.payload : event;
  const pending = payload && typeof payload.id === 'string' ? mermaidPending.get(payload.id) : undefined;
  if (!pending) return;
  mermaidPending.delete(payload.id);
  pending.resolve(payload ?? null);
}
function ensureMermaidBridge() {
  if (!mermaidBridgeListener) {
    const registration = { ready: false, promise: null };
    mermaidBridgeListener = registration;
    registration.promise = listen('mermaid-render-result', onMermaidRenderResult)
      .then(unlisten => {
        if (mermaidBridgeListener !== registration) {
          unlisten?.();
          throw new Error('The diagram renderer listener was replaced.');
        }
        registration.ready = true;
      }).catch(error => {
        if (mermaidBridgeListener === registration) mermaidBridgeListener = null;
        throw error;
      });
  }
  return mermaidBridgeListener;
}
function cancelMermaidPending(owner = 'primary') {
  if (!mermaidPending.size) return;
  for (const [id, pending] of mermaidPending) {
    if (pending.owner !== owner) continue;
    mermaidPending.delete(id);
    pending.resolve(null);
    pending.cancel();
  }
}
const MAX_MERMAID_SOURCE_BYTES = 256 * 1024;
function mermaidSourceTooLarge(source) {
  try {
    return new TextEncoder().encode(source).length > MAX_MERMAID_SOURCE_BYTES;
  } catch {
    return (source || '').length > MAX_MERMAID_SOURCE_BYTES;
  }
}
// Same request budget as the native transport and isolated renderer.
const MERMAID_REQUEST_TIMEOUT = 60_000;
async function requestMermaidRender(source, signal, owner = 'primary', frozenTheme = null) {
  const id = `m${++mermaidBridgeId}`;
  let resolveResult, rejectResult;
  const result = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  let submission = null;
  const cancel = () => {
    submission?.then(() => invoke('mermaid_render_cancel', { id })).catch(() => {});
  };
  mermaidPending.set(id, { resolve: resolveResult, owner, cancel });
  const abort = () => {
    if (!mermaidPending.delete(id)) return;
    resolveResult(null);
    cancel();
  };
  let registration;
  const timer = setTimeout(() => {
    if (!mermaidPending.delete(id)) return;
    if (mermaidBridgeListener === registration && !registration?.ready) mermaidBridgeListener = null;
    resolveResult({ ok: false, error: { code: 'timeout', message: 'The diagram renderer did not answer in time.' } });
    cancel();
  }, MERMAID_REQUEST_TIMEOUT);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  if (mermaidPending.has(id)) {
    registration = ensureMermaidBridge();
    void registration.promise.then(() => {
      if (!mermaidPending.has(id)) return;
      const theme = frozenTheme || { variables: mermaidThemeVariables(), css: mermaidThemeCSS() };
      submission = invoke('mermaid_render_request', { request: { id, source, theme } });
      return submission;
    }).catch(error => {
      if (mermaidPending.delete(id)) rejectResult(error);
    });
  }
  try {
    return { id, result: await result };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
function showMermaidFallback(host, source, offline) {
  const message = document.createElement('p');
  message.className = 'mermaid-error';
  message.textContent = offline
    ? 'This diagram needs external images, which are blocked while rendering offline.'
    : 'Mermaid diagram could not be rendered.';
  const fallback = document.createElement('pre');
  fallback.className = 'mermaid-source';
  fallback.textContent = source;
  host.append(message, fallback);
}
async function refreshMermaid() {
  if (editor) { editor.refreshMedia(); return; }
  if (!current.active || !$('preview').querySelector('.mermaid-host')) return;
  const generation = renderGeneration, themeRevision = diagramThemeRevision;
  for (const host of $('preview').querySelectorAll('.mermaid-host[data-mermaid-source]')) {
    if (generation !== renderGeneration || themeRevision !== diagramThemeRevision) return;
    if (Number(host.dataset.themeRevision) === themeRevision) continue;
    const source = host.dataset.mermaidSource;
    if (mermaidSourceTooLarge(source)) continue;
    let outcome;
    try {
      ({ result: outcome } = await requestMermaidRender(source));
    } catch { continue; }
    if (outcome === null || outcome === undefined) return;
    if (!host.isConnected || generation !== renderGeneration || themeRevision !== diagramThemeRevision) return;
    if (outcome.ok === true && outcome.sanitized === true && typeof outcome.svg === 'string' && outcome.svg) {
      showDiagramSvg(host, outcome.svg);
      host.dataset.themeRevision = String(themeRevision);
    }
  }
  if (previewSnapshot) previewSnapshot.themeRevision = themeRevision;
}
function showDiagramSvg(host, markup) {
  host.innerHTML = markup;
  const drawing = host.querySelector('svg');
  const width = drawing?.viewBox?.baseVal?.width;
  if (width > 0) {
    drawing.style.width = `clamp(clamp(${Math.ceil(width * .5)}px, calc(${Math.ceil(width)}px - 100%), ${Math.ceil(width * .75)}px), 100%, ${Math.ceil(width)}px)`;
    drawing.style.maxWidth = 'none';
  }
}

async function renderProjectionDiagrams(root, { valid, signal, owner = 'primary', reusableDiagrams, theme = diagramThemeRevision }) {
  for (const code of root.querySelectorAll('pre > code[class~="language-mermaid" i]')) {
    if (!valid()) return;
    const source = code.textContent;
    const reused = reusableDiagrams?.get(source)?.shift();
    if (reused) { code.parentElement.replaceWith(reused); continue; }
    const host = document.createElement('div');
    host.className = 'mermaid-host';
    let outcome;
    try {
      if (!mermaidSourceTooLarge(source)) ({ result: outcome } = await requestMermaidRender(source, signal, owner));
    } catch {}
    if (!valid() || !code.isConnected) return;
    if (outcome?.ok && outcome.sanitized && outcome.svg) {
      showDiagramSvg(host, outcome.svg);
      if (owner === 'companion') prefixCompanionIds(host);
      host.dataset.mermaidSource = source;
      host.dataset.themeRevision = String(theme);
    } else showMermaidFallback(host, source, outcome?.error?.code === 'unsupported_external_images');
    code.parentElement.replaceWith(host);
  }
}
