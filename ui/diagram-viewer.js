(() => {
  const primary = document.getElementById('reader-scroll') || document.getElementById('preview');
  if (!primary) return;
  let dialog, viewport, canvas, zoomStatus, zoomIn, zoomOut, title, fitButton, wrapButton, closeButton;
  let origin = null, returnFocus = null, savedScroll = null, drawing = null, size = null, originalImage = null, originalImageSrc = null;
  let scale = 1, fitting = true, sequence = 0, viewerKind = 'diagram', mathFontSize = 16, nativePinch = null;
  const MIN_SCALE = .05, MAX_SCALE = 4, GUTTER = 48;

  function renderedSvg(host) {
    if (!host?.matches('.mermaid-host') || !host.isConnected) return null;
    if (host.dataset.diagramState && host.dataset.diagramState !== 'rendered') return null;
    return host.querySelector('svg');
  }
  const PLACEHOLDER_IMAGE_SVG_PREFIX = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIzMjAiIGhlaWdodD0iNDgi';
  const imageHosts = '.image-widget, .image-viewer-host, .extension-preview img, .html-inline-image img';
  function renderedImage(host) {
    if (!host?.matches(imageHosts) || !host.isConnected) return null;
    const image = host instanceof HTMLImageElement ? host : host.querySelector('img');
    const src = image?.getAttribute('src') || '';
    if (!src || src.startsWith(PLACEHOLDER_IMAGE_SVG_PREFIX)) return null;
    return image?.complete && image.naturalWidth > 0 ? image : null;
  }
  const tables = '.tableWrapper, .projected-table, .code-container[data-table-view]';
  const codeBlocks = '.projected-code, .code-container:not(.mermaid-host,[data-table-view],[data-language="math"])';
  const hostSelector = `.mermaid-host, .math-block, ${imageHosts}, ${tables}, ${codeBlocks}`;
  const flushToolsHost = '.tableWrapper, .projected-table, .math-block, .mermaid-host';
  const controls = '.diagram-expand, .block-width, .block-wrap, .block-copy';
  const wideBlocks = new Map();

  function kindFor(host) {
    if (host.matches(tables)) return 'table';
    if (host.matches(codeBlocks)) return 'code';
    if (host.matches('.math-block')) return 'math';
    return host.matches(imageHosts) ? 'image' : 'diagram';
  }

  function setWrap(host, button, enabled) {
    host.dataset.wrapLines = String(enabled);
    button.setAttribute('aria-pressed', String(enabled));
    button.title = enabled ? 'Turn off line wrapping' : 'Wrap lines';
  }

  // A block override lasts until the next explicit change to the global default.
  const defaultWrap = () => !document.documentElement.hasAttribute('data-code-nowrap');
  new MutationObserver(() => {
    for (const button of document.querySelectorAll('.block-tools > .block-wrap')) {
      setWrap(button.parentElement.parentElement, button, defaultWrap());
    }
  }).observe(document.documentElement, { attributes:true, attributeFilter:['data-code-nowrap'] });

  function setWide(host, wide) {
    wideBlocks.get(host)?.disconnect();
    wideBlocks.delete(host);
    host.classList.toggle('viewer-wide', wide);
    const button = host.querySelector(':scope > .block-tools > .block-width');
    if (button) {
      button.setAttribute('aria-pressed', String(wide));
      button.title = host.matches('.math-block')
        ? (wide ? 'Restore formula size' : 'Enlarge formula in place')
        : (wide ? 'Restore column width' : 'Use full width');
    }
    if (!wide) {
      host.style.removeProperty('--wide-left');
      host.style.removeProperty('--wide-right');
      return;
    }
    // Measure both sides independently for nested blocks and split panes.
    // Only widened blocks observe layout changes.
    const pane = host.closest('.reader-scroll, .companion-reader-scroll');
    if (!pane) return setWide(host, false);
    const fitWidth = () => {
      if (!host.getClientRects().length || !pane.clientWidth) return;
      const edge = pane.getBoundingClientRect().left + pane.clientLeft;
      const gutter = host.matches('.tableWrapper') ? 30 : 16;
      const box = host.getBoundingClientRect(), style = getComputedStyle(host);
      const left = box.left - parseFloat(style.marginLeft);
      const right = box.right + parseFloat(style.marginRight);
      host.style.setProperty('--wide-left', Math.min(0, edge + gutter - left) + 'px');
      host.style.setProperty('--wide-right', Math.min(0, right - (edge + pane.clientWidth - gutter)) + 'px');
    };
    const resize = new ResizeObserver(fitWidth);
    wideBlocks.set(host, resize);
    resize.observe(pane);
    resize.observe(host.parentElement);
    fitWidth();
  }

  function renderedContent(host) {
    if (!host?.isConnected) return null;
    if (host.matches('.math-block')) return host.matches('.math-formula') ? host : host.querySelector('.math-formula');
    if (host.matches(tables)) return host.querySelector('table');
    if (host.matches(codeBlocks)) return host.querySelector(':scope > pre:not(.code-highlight) > code');
    return null;
  }

  // The artwork is its own keyboard and pointer target. Preserve the
  // renderer's original attributes for cloned artwork and stale projections.
  const zoomTargets = new WeakMap();
  function restoreArtwork(host, copy) {
    const state = zoomTargets.get(host);
    if (!state) return;
    const node = copy || state.node;
    node.removeAttribute('data-zoomable');
    for (const [key, value] of state.attributes) {
      if (value === null) node.removeAttribute(key);
      else node.setAttribute(key, value);
    }
    if (!copy) zoomTargets.delete(host);
  }

  function syncToolAttributes(host, kind) {
    host.setAttribute('data-block-tools', kind);
    if (host.matches(flushToolsHost)) host.setAttribute('data-block-tools-flush', '');
    else host.removeAttribute('data-block-tools-flush');
  }

  function removeControls(host) {
    host.removeAttribute('data-block-tools');
    host.removeAttribute('data-block-tools-flush');
    restoreArtwork(host);
    delete host.dataset.wrapLines;
    if (wideBlocks.has(host)) setWide(host, false);
    host.querySelector(':scope > .block-tools')?.remove();
  }

  function enhance(host) {
    if (!host?.matches(hostSelector)) return;
    const kind = kindFor(host);
    const existing = host.querySelector(':scope > .block-tools');
    if (existing && existing.dataset.kind !== kind) removeControls(host);
    if (kind === 'code' && existing?.dataset.kind === kind) {
      syncToolAttributes(host, kind);
      return;
    }
    const media = renderedImage(host) || renderedSvg(host);
    if (!media && !renderedContent(host)) {
      removeControls(host);
      return;
    }
    if (media) {
      if (zoomTargets.get(host)?.node !== media) {
        restoreArtwork(host);
        // An authored link around an image still owns the click.
        if (!media.closest('a[href]')) {
          const attributes = ['role','tabindex','aria-label','aria-haspopup'].map(key => [key, media.getAttribute(key)]);
          zoomTargets.set(host, { node: media, attributes });
          media.setAttribute('data-zoomable', '');
          media.setAttribute('role', 'button');
          media.setAttribute('tabindex', '0');
          media.setAttribute('aria-haspopup', 'dialog');
          const description = media.alt || media.getAttribute('aria-label');
          const label = kind === 'diagram' ? 'Zoom diagram' : 'Expand image';
          media.setAttribute('aria-label', label + (description ? `, ${description}` : ''));
        }
      }
    }
    if (host.querySelector(':scope > .block-tools')) {
      syncToolAttributes(host, kind);
      return;
    }
    const canWiden = !(host instanceof HTMLImageElement) && host.closest('.reader-scroll, .companion-reader-scroll') &&
      !host.closest('td,th') && !host.matches('.image-viewer-host:not([data-block="true"])');
    if (!canWiden && kind === 'image') return;

    const group = document.createElement('span');
    group.className = 'block-tools';
    group.dataset.kind = kind;
    group.contentEditable = 'false';
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', `${kind} view`);
    function action(className, title) {
      const button = document.createElement('button');
      button.type = 'button'; button.className = className; button.title = title;
      button.setAttribute('aria-label', title);
      group.append(button);
      return button;
    }
    if (kind === 'code') action('block-copy', 'Copy code');
    if (kind === 'code') setWrap(host, action('block-wrap', 'Wrap lines'), defaultWrap());
    if (canWiden) {
      const width = action('block-width', kind === 'math' ? 'Enlarge formula in place' : `Full width for ${kind}`);
      if (kind !== 'math') width.title = 'Use full width';
      width.setAttribute('aria-pressed', 'false');
    }
    if (kind !== 'image') {
      action('diagram-expand', `Expand ${kind}`).setAttribute('aria-haspopup', 'dialog');
    }
    host.append(group);
    syncToolAttributes(host, kind);
    if (wideBlocks.has(host)) setWide(host, true);
  }

  function close() { if (dialog?.open) dialog.close(); }

  function viewportAnchor(anchor) {
    if (!viewport) return { x: 0, y: 0 };
    const width = viewport.clientWidth, height = viewport.clientHeight;
    if (!anchor) return { x: width / 2, y: height / 2 };
    return {
      x: Math.max(0, Math.min(Math.max(0, width - 1), anchor.x)),
      y: Math.max(0, Math.min(Math.max(0, height - 1), anchor.y)),
    };
  }

  function pointerAnchor(event) {
    if (!viewport) return { x: 0, y: 0 };
    const bounds = viewport.getBoundingClientRect();
    const x = (typeof event?.clientX === 'number' ? event.clientX : bounds.left + bounds.width / 2) - bounds.left;
    const y = (typeof event?.clientY === 'number' ? event.clientY : bounds.top + bounds.height / 2) - bounds.top;
    return viewportAnchor({ x, y });
  }

  // WebKitGTK reports pinch coordinates as fractions of the webview, not CSS
  // client coordinates. Map them through the CSS viewport so page zoom and
  // device scale do not move the anchor.
  function fractionAnchor(detail) {
    if (!viewport || typeof detail?.xFraction !== 'number' || typeof detail?.yFraction !== 'number') return null;
    const width = window.innerWidth || document.documentElement.clientWidth || 0;
    const height = window.innerHeight || document.documentElement.clientHeight || 0;
    if (!width || !height) return null;
    return pointerAnchor({ clientX: detail.xFraction * width, clientY: detail.yFraction * height });
  }

  function applyScale(nextScale, fit = false, anchor = null) {
    if (!drawing) return;
    // Capture the content point under the anchor before layout changes so
    // zooming keeps the viewport center (buttons) or the pointer (wheel,
    // pinch) over the same diagram content instead of jumping to the origin.
    let anchorClientX = 0, anchorClientY = 0, offsetX = 0, offsetY = 0;
    let viewportRect = null;
    if (!fit && viewport && drawing.isConnected) {
      const centered = viewportAnchor(anchor);
      viewportRect = viewport.getBoundingClientRect();
      anchorClientX = viewportRect.left + centered.x;
      anchorClientY = viewportRect.top + centered.y;
      const drawingRect = drawing.getBoundingClientRect();
      offsetX = anchorClientX - drawingRect.left;
      offsetY = anchorClientY - drawingRect.top;
    }
    const oldScale = scale;
    fitting = fit;
    scale = fit ? nextScale : Math.min(MAX_SCALE, Math.max(MIN_SCALE, nextScale));
    if (viewerKind === 'code') {
      drawing.style.fontSize = `${size.font * scale}px`;
    } else {
      drawing.style.width = `${size.width * scale}px`;
      drawing.style.height = `${size.height * scale}px`;
      canvas.style.width = `${size.width * scale + GUTTER}px`;
      canvas.style.height = `${size.height * scale + GUTTER}px`;
    }
    const scaledContent = drawing.querySelector(':scope > .diagram-viewer-scaled');
    if (scaledContent && viewerKind === 'math') {
      scaledContent.style.transform = '';
      scaledContent.style.width = `${size.width * scale}px`;
      scaledContent.style.fontSize = `${mathFontSize * scale}px`;
    } else if (scaledContent) scaledContent.style.transform = `scale(${scale})`;
    zoomStatus.textContent = `${Math.round(scale * 100)}%`;
    zoomIn.disabled = scale >= MAX_SCALE;
    zoomOut.disabled = scale <= MIN_SCALE;
    if (fit) {
      viewport.scrollTo(0, 0);
      return;
    }
    if (viewportRect && oldScale) {
      const factor = scale / oldScale;
      if (factor !== 1) {
        // The drawing origin can shift when small content is flex-centered,
        // so measure after layout and move scroll to keep the same content
        // point under the anchor.
        const updated = drawing.getBoundingClientRect();
        const desiredLeft = anchorClientX - offsetX * factor;
        const desiredTop = anchorClientY - offsetY * factor;
        viewport.scrollLeft += updated.left - desiredLeft;
        viewport.scrollTop += updated.top - desiredTop;
      }
    }
  }

  function fitScale() {
    if (viewerKind === 'code') return 1;
    const maxFit = viewerKind === 'math' || viewerKind === 'diagram' ? 2 : 1;
    const widthFit = Math.max(1, viewport.clientWidth - GUTTER) / size.width;
    const heightFit = Math.max(1, viewport.clientHeight - GUTTER) / size.height;
    return Math.min(maxFit, widthFit, viewerKind === 'table' ? Infinity : heightFit);
  }
  function fit() {
    if (!drawing) return;
    applyScale(fitScale(), true);
  }
  function openAtReadableSize() {
    if (!drawing) return;
    const fitted = fitScale();
    const minimum = viewerKind === 'math' ? 1.5 : viewerKind === 'diagram' ? 1 : 0;
    if (fitted < minimum) {
      applyScale(minimum, false);
      viewport.scrollTo(0, 0);
    } else {
      applyScale(fitted, true);
    }
  }

  function createViewer() {
    dialog = document.createElement('dialog');
    dialog.className = 'diagram-viewer'; dialog.id = 'diagram-viewer';
    dialog.setAttribute('aria-label', 'Expanded diagram');
    dialog.setAttribute('aria-modal', 'true');
    const toolbar = document.createElement('div'); toolbar.className = 'diagram-viewer-toolbar';
    title = document.createElement('h2'); title.textContent = 'Diagram';
    const controls = document.createElement('div'); controls.className = 'diagram-viewer-controls';
    const button = (label, text, action) => {
      const control = document.createElement('button'); control.type = 'button';
      control.className = 'button'; control.textContent = text;
      control.setAttribute('aria-label', label); control.title = label;
      control.addEventListener('click', action); return control;
    };
    zoomStatus = document.createElement('output'); zoomStatus.className = 'diagram-viewer-zoom';
    zoomStatus.setAttribute('aria-label', 'Diagram zoom'); zoomStatus.setAttribute('aria-live', 'polite');
    zoomOut = button('Zoom out', '−', () => applyScale(scale / 1.25));
    zoomIn = button('Zoom in', '+', () => applyScale(scale * 1.25));
    closeButton = button('Close diagram', 'Close', close); closeButton.autofocus = true;
    fitButton = button('Fit diagram', 'Fit', fit);
    wrapButton = button('Wrap lines', 'Wrap', () => setWrap(drawing, wrapButton, drawing.dataset.wrapLines !== 'true'));
    controls.append(fitButton, wrapButton, button('Actual size', '100%', () => applyScale(1)),
      zoomOut, zoomStatus, zoomIn, closeButton);
    toolbar.append(title, controls);
    viewport = document.createElement('div'); viewport.className = 'diagram-viewer-viewport'; viewport.tabIndex = 0;
    viewport.setAttribute('role', 'region'); viewport.setAttribute('aria-label', 'Diagram. Use arrow keys to scroll.');
    canvas = document.createElement('div'); canvas.className = 'diagram-viewer-canvas';
    viewport.append(canvas); dialog.append(toolbar, viewport); document.body.append(dialog);
    // Trackpad pinch and Ctrl+scroll zoom the expanded diagram. Ordinary
    // scrolling is untouched, buttons keep the viewport center under the
    // same content, and wheel/pinch keep the pointer over the same content.
    // Safari/WKWebView pinch fires gesture events that can arrive alongside
    // a synthesized Ctrl+wheel; the gesture flag suppresses the duplicate.
    let gestureActive = false, gestureBase = 1, gestureAnchor = null;
    const endGesture = () => { gestureActive = false; gestureAnchor = null; };
    viewport.addEventListener('wheel', event => {
      if (!dialog.open || !drawing) return;
      if (gestureActive) { event.preventDefault(); return; }
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      let delta = event.deltaY;
      if (event.deltaMode === 1) delta *= 16;
      else if (event.deltaMode === 2) delta *= viewport.clientHeight || 400;
      if (!delta && event.deltaX) {
        delta = event.deltaX;
        if (event.deltaMode === 1) delta *= 16;
        else if (event.deltaMode === 2) delta *= viewport.clientHeight || 400;
      }
      if (!delta) return;
      applyScale(scale * Math.exp(-delta / 300), false, pointerAnchor(event));
    }, { passive: false });
    const startGesture = event => {
      if (!dialog.open || !drawing) return;
      event.preventDefault();
      gestureActive = true;
      gestureBase = scale;
      gestureAnchor = pointerAnchor(event);
    };
    const updateGesture = event => {
      if (!dialog.open || !drawing) return;
      event.preventDefault();
      if (!gestureActive) {
        gestureActive = true;
        gestureBase = scale;
        gestureAnchor = pointerAnchor(event);
      }
      const pinch = typeof event.scale === 'number' && event.scale > 0 ? event.scale : 1;
      const anchor = typeof event.clientX === 'number' && typeof event.clientY === 'number'
        ? pointerAnchor(event)
        : gestureAnchor;
      applyScale(gestureBase * pinch, false, anchor);
    };
    viewport.addEventListener('gesturestart', startGesture, { passive: false });
    viewport.addEventListener('gesturechange', updateGesture, { passive: false });
    viewport.addEventListener('gestureend', endGesture);
    viewport.addEventListener('gesturecancel', endGesture);
    // Linux pinch arrives from the native GTK event router. It is ignored
    // unless this modal is open, so pinching the document never zooms the page.
    nativePinch = detail => {
      if (!dialog.open || !drawing || !detail) return;
      const phase = detail.phase;
      if (phase === 'end' || phase === 'cancel') { endGesture(); return; }
      if (phase !== 'start' && phase !== 'change') return;
      const pinch = typeof detail.scale === 'number' && detail.scale > 0 ? detail.scale : 1;
      const anchor = fractionAnchor(detail);
      if (phase === 'start') {
        gestureActive = true;
        gestureBase = scale;
        gestureAnchor = anchor || pointerAnchor(null);
        return;
      }
      if (!gestureActive) {
        // A change can arrive without a begin when the viewer opened mid-gesture.
        gestureActive = true;
        gestureBase = scale / pinch;
      }
      gestureAnchor = anchor || gestureAnchor || pointerAnchor(null);
      applyScale(gestureBase * pinch, false, gestureAnchor);
    };
    window.addEventListener('folio:diagram-pinch', event => { if (nativePinch) nativePinch(event.detail); });
    let lastViewportWidth = 0, lastViewportHeight = 0;
    dialog.addEventListener('close', () => {
      endGesture();
      // Native close events are queued. A newer open already owns this state.
      if (dialog.open) return;
      canvas.replaceChildren(); drawing = null; size = null; origin = null; originalImage = null; originalImageSrc = null;
      const previous = returnFocus; returnFocus = null;
      const scroll = savedScroll; savedScroll = null;
      lastViewportWidth = 0; lastViewportHeight = 0;
      if (previous?.isConnected) previous.focus({ preventScroll: true });
      if (scroll?.element?.isConnected) {
        if (scroll.element.scrollTop !== scroll.top) scroll.element.scrollTop = scroll.top;
        if (scroll.element.scrollLeft !== scroll.left) scroll.element.scrollLeft = scroll.left;
      }
    });
    // A press must start and end on empty space. Dragging off the artwork,
    // using the toolbar, or moving a scrollbar must never close the viewer.
    const emptySpace = event => {
      if (event.target === dialog || event.target === canvas) return true;
      if (event.target !== viewport) return false;
      const rect = viewport.getBoundingClientRect();
      return event.clientX < rect.left + viewport.clientWidth && event.clientY < rect.top + viewport.clientHeight;
    };
    let blankPress = null;
    dialog.addEventListener('pointerdown', event => {
      blankPress = event.button === 0 && emptySpace(event) ? { x: event.clientX, y: event.clientY } : null;
    });
    dialog.addEventListener('pointercancel', () => { blankPress = null; });
    dialog.addEventListener('click', event => {
      const dismiss = blankPress && emptySpace(event) &&
        Math.hypot(event.clientX - blankPress.x, event.clientY - blankPress.y) < 6;
      blankPress = null;
      if (dismiss) { event.preventDefault(); event.stopPropagation(); close(); return; }
      // A diagram is a static projection here; SVG links must not navigate.
      if (event.target.closest('a')) event.preventDefault();
      event.stopPropagation();
    });
    // Keep application-wide shortcuts from acting behind the native modal.
    dialog.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.key !== 'Tab') return;
      const controls = [...dialog.querySelectorAll('button:not(:disabled):not([hidden]), [tabindex="0"]')];
      const first = controls[0], last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    });
    new ResizeObserver(() => {
      if (!dialog.open || !fitting) return;
      // Track border-box size so internal scrollbars appearing/disappearing
      // cannot trigger a ResizeObserver -> fit() oscillation loop.
      const width = viewport.offsetWidth, height = viewport.offsetHeight;
      if (width === lastViewportWidth && height === lastViewportHeight) return;
      lastViewportWidth = width; lastViewportHeight = height;
      fit();
    }).observe(viewport);
  }

  function viewerCopy(source) {
    const copy = source.cloneNode(true);
    copy.classList.remove('viewer-wide');
    for (const element of [copy, ...copy.querySelectorAll('*')]) {
      element.removeAttribute('id'); element.removeAttribute('contenteditable'); element.removeAttribute('tabindex');
      element.removeAttribute('data-block-tools');
      element.removeAttribute('data-block-tools-flush');
      element.classList.remove('selectedCell');
      if (element.matches('input, button, select, textarea')) element.disabled = true;
    }
    copy.querySelectorAll('.block-tools').forEach(element => element.remove());
    return copy;
  }

  function showDialog(host, button) {
    origin = host;
    returnFocus = button;
    const scroller = host.closest('#reader-scroll, #companion-preview') || primary;
    savedScroll = scroller ? { element: scroller, top: scroller.scrollTop, left: scroller.scrollLeft } : null;
    // Move focus off any editable surface (e.g. .ProseMirror) before
    // showModal() so native dialog.close() focus restoration cannot
    // synchronously refocus the editor and scroll to a distant caret
    // before the queued close listener runs.
    if (button?.isConnected && typeof button.focus === 'function') {
      button.focus({ preventScroll: true });
    }
    if (document.activeElement && document.activeElement !== button && typeof document.activeElement.blur === 'function') {
      document.activeElement.blur();
    }
    dialog.showModal();
  }

  function open(host, button) {
    const svg = renderedSvg(host), image = renderedImage(host), content = renderedContent(host), source = svg || image || content;
    if (!source) return;
    if (!dialog) createViewer();
    const kind = kindFor(host);
    viewerKind = kind;
    wrapButton.hidden = kind !== 'code';
    fitButton.hidden = kind === 'code';
    canvas.classList.toggle('code-viewer', kind === 'code');
    const label = kind[0].toUpperCase() + kind.slice(1);
    dialog.setAttribute('aria-label', `Expanded ${kind}`); title.textContent = label;
    fitButton.setAttribute('aria-label', `Fit ${kind}`); fitButton.title = `Fit ${kind}`;
    closeButton.setAttribute('aria-label', `Close ${kind}`); closeButton.title = `Close ${kind}`;
    zoomStatus.setAttribute('aria-label', `${label} zoom`);
    viewport.setAttribute('aria-label', `${label}. Use arrow keys to scroll.`);
    if (image) {
      size = { width: image.naturalWidth, height: image.naturalHeight };
      drawing = image.cloneNode(false); restoreArtwork(host, drawing); drawing.style.maxWidth = 'none'; drawing.style.maxHeight = 'none';
      originalImage = image; originalImageSrc = image.currentSrc || image.src;
      canvas.replaceChildren(drawing);
      showDialog(host, button); openAtReadableSize(); return;
    }
    originalImage = null; originalImageSrc = null;
    if (kind === 'code') {
      // Reflow selectable text at the viewer width. Never interpret an HTML
      // example as markup or copy editor controls into the dialog.
      drawing = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = content.textContent;
      drawing.append(code);
      size = { font: parseFloat(getComputedStyle(content).fontSize) || 16 };
      setWrap(drawing, wrapButton, host.dataset.wrapLines === 'true');
      canvas.style.width = canvas.style.height = '';
      canvas.replaceChildren(drawing);
      showDialog(host, button); fit(); return;
    }
    if (content) {
      if (kind === 'math') mathFontSize = parseFloat(getComputedStyle(content).fontSize) || 16;
      const rect = content.getBoundingClientRect();
      const math = kind === 'math' ? content.querySelector('.katex-html') : null;
      const mathRect = math?.getBoundingClientRect();
      const parts = math ? [...math.querySelectorAll(':scope > .katex-base')].map(node => node.getBoundingClientRect()).filter(box => box.width > 0) : [];
      const bounds = parts.reduce((acc, box) => ({ left: Math.min(acc.left, box.left), right: Math.max(acc.right, box.right) }), { left: Infinity, right: -Infinity });
      const formulaWidth = parts.length ? bounds.right - bounds.left : 0;
      size = mathRect && mathRect.width > 0
        ? { width: Math.max(1, formulaWidth || math.scrollWidth), height: Math.max(math.scrollHeight, mathRect.height) }
        : { width: Math.max(1, content.scrollWidth, rect.width), height: Math.max(1, content.scrollHeight, rect.height) };
      const copy = viewerCopy(content);
      drawing = document.createElement('div'); drawing.className = 'markdown diagram-viewer-content';
      const inner = document.createElement('div'); inner.className = 'diagram-viewer-scaled';
      inner.style.width = `${size.width}px`; inner.append(copy); drawing.append(inner);
      canvas.replaceChildren(drawing);
      showDialog(host, button);
      if (kind === 'table') {
        size.width = Math.max(size.width, viewport.clientWidth - GUTTER);
        inner.style.width = `${size.width}px`;
        drawing.style.width = `${size.width}px`;
        size.width = Math.max(size.width, copy.scrollWidth);
        inner.style.width = `${size.width}px`;
        size.height = Math.max(1, copy.getBoundingClientRect().height);
      }
      openAtReadableSize();
      if (host.matches('.tableWrapper')) {
        const frame = drawing;
        host.dispatchEvent(new CustomEvent('folio:expand-table', { detail: {
          dialog, viewport, table: () => inner.firstElementChild,
          redraw() {
            if (!dialog.open || drawing !== frame || origin !== host) return;
            const grid = renderedContent(host);
            if (!grid) { close(); return; }
            inner.replaceChildren(viewerCopy(grid));
            size.height = Math.max(1, inner.offsetHeight);
            frame.style.height = size.height * scale + 'px';
            canvas.style.height = size.height * scale + GUTTER + 'px';
          }
        } }));
      }
      return;
    }
    const viewBox = svg.viewBox?.baseVal, rect = svg.getBoundingClientRect();
    size = { width: viewBox?.width || svg.width?.baseVal?.value || rect.width || 300,
      height: viewBox?.height || svg.height?.baseVal?.value || rect.height || 150 };
    drawing = svg.cloneNode(true);
    restoreArtwork(host, drawing);
    // Isolate fragment references and Mermaid's scoped style selectors from
    // the still-visible source SVG. No source text or renderer is involved.
    const prefix = `folio-expanded-${++sequence}-`, ids = new Map();
    for (const node of [drawing, ...drawing.querySelectorAll('[id]')]) {
      if (node.id) { ids.set(node.id, prefix + node.id); node.id = prefix + node.id; }
    }
    // Tokenize references once, then use map lookups. Iterating all IDs for
    // every attribute is quadratic on large diagrams and also confuses hex
    // colors with fragment references when a node ID happens to be "fff".
    const fragmentUrl = /url\(\s*(["']?)#([^"'()\s]+)\1\s*\)/gi;
    const selectorId = /#((?:\\[0-9a-fA-F]{1,6}\s?|\\[^\r\n\f]|[\w\u0080-\uFFFF-])+)/g;
    const rewriteUrls = value => value.replace(fragmentUrl, (original, quote, id) =>
      ids.has(id) ? `url(${quote}#${ids.get(id)}${quote})` : original);
    const rewriteSelectors = value => value.replace(selectorId, (original, token) => {
      const id = token.replace(/\\([0-9a-fA-F]{1,6})\s?|\\([^\r\n\f])/g, (_, hex, character) =>
        hex ? String.fromCodePoint(Math.min(parseInt(hex, 16) || 0xfffd, 0x10ffff)) : character);
      return ids.has(id) ? `#${CSS.escape(ids.get(id))}` : original;
    });
    const rewriteCss = value => rewriteUrls(value).replace(/(^|[{}])([^{}]*)(?=\{)/g,
      (_, boundary, selector) => boundary + (/^\s*@/.test(selector) ? selector : rewriteSelectors(selector)));
    for (const node of [drawing, ...drawing.querySelectorAll('*')]) {
      for (const attr of [...node.attributes]) {
        let value = attr.value;
        if (attr.name === 'aria-labelledby' || attr.name === 'aria-describedby') {
          value = value.split(/\s+/).map(id => ids.get(id) || id).join(' ');
        } else if (attr.localName === 'href' && value.startsWith('#') && ids.has(value.slice(1))) {
          value = `#${ids.get(value.slice(1))}`;
        } else if (value.includes('url(')) value = rewriteUrls(value);
        if (value !== attr.value) node.setAttributeNS(attr.namespaceURI, attr.name, value);
      }
      if (node.tagName.toLowerCase() === 'style') node.textContent = rewriteCss(node.textContent);
    }
    if (!drawing.getAttribute('viewBox')) drawing.setAttribute('viewBox', `0 0 ${size.width} ${size.height}`);
    drawing.style.maxWidth = 'none'; drawing.style.maxHeight = 'none';
    drawing.removeAttribute('tabindex');
    for (const node of drawing.querySelectorAll('a, [tabindex]')) node.setAttribute('tabindex', '-1');
    canvas.replaceChildren(drawing);
    showDialog(host, button); openAtReadableSize();
  }

  // The native layer owns GTK touchpad pinch so WebKitGTK cannot page-zoom.
  // Re-dispatch it as a DOM event; the viewer decides whether it is relevant.
  if (window.__TAURI__ && typeof listen === 'function') {
    listen('diagram-pinch', event => {
      window.dispatchEvent(new CustomEvent('folio:diagram-pinch', { detail: event?.payload }));
    }).catch(() => {});
  }

  const IGNORED_CLASS_TOGGLES = new Set([
    'code-editing',
    'code-selection-painted',
    'folio-rendered-selected',
    'folio-paint',
  ]);
  const RELEVANT_DESCENDANT_CLASSES = new Set([
    'math-formula',
    'code-highlight',
    'extension-preview',
    'html-inline-image',
  ]);
  function classMutationToggles(mutation, target) {
    const prev = mutation.oldValue || '';
    const next = target.getAttribute('class') || '';
    if (prev === next) return [];
    const previous = new Set(prev.split(/\s+/).filter(Boolean));
    const current = new Set(next.split(/\s+/).filter(Boolean));
    const toggled = [];
    for (const name of previous) if (!current.has(name)) toggled.push(name);
    for (const name of current) if (!previous.has(name)) toggled.push(name);
    return toggled;
  }

  // Capture the action before ProseMirror can turn the click into a document
  // selection. The node view already ignores mutations outside its source.
  const observer = new MutationObserver(mutations => {
    if (origin && (!origin.isConnected || origin.closest('.parked-preview') || (originalImage && (!originalImage.isConnected || (originalImage.currentSrc || originalImage.src) !== originalImageSrc)))) close();
    for (const host of wideBlocks.keys()) {
      if (!host.isConnected) setWide(host, false);
    }
    const changed = new Set();
    for (const mutation of mutations) {
      const target = mutation.target.nodeType === Node.ELEMENT_NODE ? mutation.target : mutation.target.parentElement;
      if (mutation.type === 'attributes') {
        if (!target) continue;
        if (mutation.attributeName === 'class') {
          const toggled = classMutationToggles(mutation, target);
          if (toggled.every(name => IGNORED_CLASS_TOGGLES.has(name))) continue;
          if (target.matches(hostSelector)) changed.add(target);
          else if (zoomTargets.has(target) || target.querySelector(':scope > .block-tools')) removeControls(target);
          else if (toggled.some(name => RELEVANT_DESCENDANT_CLASSES.has(name))) {
            const host = target.closest(hostSelector);
            if (host) changed.add(host);
            for (const child of target.querySelectorAll(imageHosts)) changed.add(child);
          }
          continue;
        }
        const host = target.closest(hostSelector);
        if (host && (target === host || mutation.attributeName === 'src')) changed.add(host);
        // A code node can change its language and cease being a diagram.
        if (target !== host && (zoomTargets.has(target) || target.querySelector(':scope > .block-tools'))) {
          removeControls(target);
        }
        continue;
      }
      const host = target?.closest(hostSelector);
      if (host) changed.add(host);
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        if (node.matches(hostSelector)) changed.add(node);
        for (const child of node.querySelectorAll(hostSelector)) changed.add(child);
      }
    }
    for (const host of changed) enhance(host);
  });
  const attached = new WeakSet();
  function attachSurface(surface) {
    if (!surface || attached.has(surface)) return;
    attached.add(surface);
    let press = null;
    const plain = event => !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
    surface.addEventListener('pointerdown', event => {
      press = event.button === 0 && plain(event) ? { x: event.clientX, y: event.clientY } : null;
      if (event.target.closest(controls)) event.stopPropagation();
    }, true);
    surface.addEventListener('pointercancel', () => { press = null; }, true);
    surface.addEventListener('keydown', event => {
      // After closing a table the launcher regains focus. Keep document undo available.
      if ((event.ctrlKey || event.metaKey) && /^[zy]$/i.test(event.key)) return;
      if (event.target.closest(controls)) event.stopPropagation();
      if (!event.target.matches('[data-zoomable]') || !plain(event) || !['Enter',' '].includes(event.key)) return;
      event.preventDefault(); event.stopPropagation();
      const host = event.target.closest(hostSelector);
      if (!event.repeat && zoomTargets.get(host)?.node === event.target) open(host, event.target);
    }, true);
    surface.addEventListener('click', event => {
      const start = press;
      press = null;
      const button = event.target.closest(controls + ', [data-zoomable]');
      if (!button) return;
      const host = button.closest(hostSelector);
      if (!host) return;
      if (button.hasAttribute('data-zoomable')) {
        if (zoomTargets.get(host)?.node !== button || event.button !== 0 || !plain(event) || event.target.closest('a[href]')) return;
        // Keyboard and assistive technology can emit clicks without a press.
        if (event.detail && (!start || Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 6)) return;
      }
      event.preventDefault(); event.stopPropagation();
      if (button.matches('.block-copy')) {
        const code = renderedContent(host);
        if (!code) return;
        navigator.clipboard.writeText(code.textContent).then(() => {
          clearTimeout(button.resetCopy);
          button.title = 'Copied';
          button.setAttribute('aria-label', button.title);
          button.resetCopy = setTimeout(() => {
            button.title = 'Copy code';
            button.setAttribute('aria-label', button.title);
          }, 1400);
        }).catch(toast);
      }
      else if (button.matches('.block-wrap')) setWrap(host, button, host.dataset.wrapLines !== 'true');
      else if (button.matches('.block-width')) setWide(host, !wideBlocks.has(host));
      else open(host, button);
    }, true);
    for (const eventName of ['load', 'error']) surface.addEventListener(eventName, event => {
      if (event.target instanceof HTMLImageElement) enhance(event.target.closest(imageHosts));
    }, true);
    // Inspect only changed diagram hosts and newly inserted subtrees. Typing in
    // an unrelated paragraph never scans or rebuilds the document's diagrams.
    observer.observe(surface, { subtree: true, childList: true, attributes: true, attributeOldValue: true, attributeFilter: ['data-diagram-state', 'data-table-view', 'data-language', 'class', 'src'] });
    for (const host of surface.querySelectorAll(hostSelector)) enhance(host);
  }
  attachSurface(primary);
  const companion = document.getElementById('companion-preview');
  if (companion) attachSurface(companion);
  else {
    // initializePanes() wraps #reader-scroll inside .pane-layout within
    // .document-body and appends #reading-companion (containing #companion-preview)
    // to .pane-layout. Observe only direct childList changes on those containers
    // so ordinary editor mutations never wake this observer.
    const container = document.getElementById('document-view') || document.body;
    const observed = new Set();
    const watch = node => {
      if (!node || observed.has(node)) return;
      observed.add(node);
      waitForCompanion.observe(node, { childList: true });
    };
    const waitForCompanion = new MutationObserver(mutations => {
      const found = document.getElementById('companion-preview');
      if (found) {
        waitForCompanion.disconnect();
        attachSurface(found);
        return;
      }
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (node.matches('.document-body, .pane-layout, #reading-companion')) watch(node);
        }
      }
    });
    watch(container);
    if (container.contains(primary)) watch(primary.parentElement);
    watch(document.getElementById('reading-companion'));
  }
})();
