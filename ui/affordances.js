'use strict';
// Shell affordances stay outside the editor's source ledger and copied content.
function fuzzyFileScore(query, text) {
  if (!query) return 0;
  let cursor=0, score=0, previous=-2;
  for(const character of query) {
    const at=text.indexOf(character,cursor); if(at<0)return -1;
    score+=at===previous+1?8:1; if(at===0||/[\s/\\._-]/.test(text[at-1]))score+=5;
    previous=at;cursor=at+1;
  }
  return score-text.length/1000;
}
function quickOpenCommands() {
  const rows=new Map();
  for(const doc of documents.values())rows.set(pathKey(doc.path||doc.documentId),{label:doc.name,detail:doc.path||'Unsaved document',icon:'file',action:()=>enqueue(()=>activateDocument(doc))});
  for(const entry of folderEntries)if(!entry.directory&&!rows.has(pathKey(entry.path)))rows.set(pathKey(entry.path),{label:entry.name,detail:entry.path,icon:'file',action:()=>requestOpen(entry.path)});
  return [...rows.values()];
}
function initializeTabScrolling() {
  const list = $('tab-list');
  const buttons = [];
  function tabEnd() {
    // The underline and reorder animations can extend scrollWidth past the
    // tabs. Layout offsets give the endpoint without those transforms.
    const last = list.lastElementChild;
    return last ? last.offsetLeft + last.offsetWidth : 0;
  }
  for (const [id, label, direction] of [['tab-scroll-previous', 'Scroll tabs left', -1], ['tab-scroll-next', 'Scroll tabs right', 1]]) {
    const button = document.createElement('button');
    button.id = id;
    button.className = 'icon-button tab-scroll';
    button.type = 'button';
    button.innerHTML = `<svg class="icon" aria-hidden="true" style="transform:rotate(${direction < 0 ? 180 : 0}deg)"><use href="#i-chevron"/></svg>`;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.hidden = true;
    button.onclick = () => {
      const width = list.clientWidth;
      const end = Math.max(0, tabEnd() - width);
      const left = Math.max(0, Math.min(end, list.scrollLeft + direction * Math.max(120, width * .7)));
      list.scrollTo({ left, behavior: reducedMotion.matches ? 'instant' : 'smooth' });
    };
    if (direction < 0) list.before(button);
    else list.after(button);
    buttons.push(button);
  }
  const [previous, next] = buttons;
  const update = () => {
    if ($('document-tabs')?.hidden) return;
    // Count the space reclaimed when the controls are hidden so they can't
    // keep themselves visible after resizing or closing a tab.
    const widthWithoutControls = list.clientWidth + previous.offsetWidth + next.offsetWidth;
    const overflow = tabEnd() > widthWithoutControls + 1;
    previous.hidden = next.hidden = !overflow;
    if (!overflow && list.scrollLeft) list.scrollLeft = 0;
    previous.disabled = list.scrollLeft <= 1;
    next.disabled = list.scrollLeft + list.clientWidth >= tabEnd() - 1;
  };
  list.addEventListener('scroll', update, { passive: true });
  new ResizeObserver(update).observe(list);
  new MutationObserver(() => requestAnimationFrame(update)).observe(list, { childList: true });
}
function initializeDocumentAffordances() {
  // Contextual selection toolbar: inline marks first, then links, then block
  // formatting, then the block-insertion overflow. It exists only while text
  // is selected in Edit mode; Folio keeps no persistent formatting chrome.
  const bubble=document.createElement('div');
  bubble.className='selection-format';bubble.setAttribute('role','toolbar');bubble.setAttribute('aria-label','Format selection');bubble.hidden=true;
  const FORMAT_ACTIONS=[
    { id:'bold',command:'bold',icon:'i-bold',label:'Bold',shortcut:'Ctrl+B',mark:'strong',group:1 },
    { id:'italic',command:'italic',icon:'i-italic',label:'Italic',shortcut:'Ctrl+I',mark:'em',group:1 },
    { id:'strike',command:'strike',icon:'i-strike',label:'Strikethrough',mark:'strike',group:1 },
    { id:'code',command:'code',icon:'i-code',label:'Inline code',mark:'code',group:1 },
    { id:'link',command:'link',icon:'i-link',label:'Link',shortcut:'Ctrl+K',group:2 },
    { id:'quote',command:'quote',icon:'i-quote',label:'Blockquote',group:3,block:true },
    { id:'bullet',command:'bullet',icon:'i-list-bullet',label:'Bulleted list',group:3,block:true },
    { id:'numbered',command:'numbered',icon:'i-list-ordered',label:'Numbered list',group:3,block:true },
    { id:'more',icon:'i-more',label:'More formatting',group:4,overflow:true },
  ];
  const formatButtons=new Map();
  let lastGroup=0, hoverTimer=0;
  for(const action of FORMAT_ACTIONS) {
    if(action.group!==lastGroup&&lastGroup) {
      const rule=document.createElement('span');rule.className='selection-format-separator';rule.setAttribute('aria-hidden','true');bubble.append(rule);
    }
    lastGroup=action.group;
    const button=document.createElement('button');
    button.type='button';button.className='selection-format-button';button.dataset.action=action.id;
    button.setAttribute('aria-label',action.label);
    button.title=action.shortcut?`${action.label} (${action.shortcut})`:action.label;
    button.innerHTML=`<svg class="icon" aria-hidden="true"><use href="#${action.icon}"/></svg>`;
    if(action.mark||action.id==='quote') button.setAttribute('aria-pressed','false');
    if(action.overflow) button.setAttribute('aria-haspopup','menu');

    const run=()=>{
      if(!documentWritable())return;
      if(action.overflow) {
        // A click supersedes the pending hover timer; otherwise a fast
        // Escape could close the picker and the stale timer would reopen it.
        clearTimeout(hoverTimer); hoverTimer=0;
        // Hover may already have opened the picker; a click must not close and
        // reopen it under the pointer.
        if(!document.querySelector('.folio-slash-menu'))editor?.openBlockMenu?.(button.getBoundingClientRect(), button);
        return;
      }
      editor?.command(action.command);
      if(action.id==='link')return;
      // A command can move the logical range while the native selection stays
      // collapsed. Re-assert the
      // range so the bubble stays anchored to visible text.
      const logical=editor?.getSelection?.();
      if(logical&&logical.anchor!==logical.head&&(!getSelection()||getSelection().isCollapsed))editor?.selectRange?.(logical.anchor,logical.head,true);
      // Keep the bubble mounted after formatting and refresh its state right
      // away; the source-ledger round trip may settle asynchronously, so the
      // next frame re-reads it and re-measures the anchor as well.
      refreshFormatState();
      requestAnimationFrame(()=>{refreshFormatState();schedule();});
    };
    // Run pointer activation on pointerdown: preventDefault keeps the document
    // selection alive, and WebKit may not deliver a click after that default is
    // cancelled. Keyboard activation still arrives as a detail-0 click.
    button.addEventListener('pointerdown',event=>{
      if(event.button!==0)return;
      event.preventDefault();
      editor?.captureSelection?.();
      run();
    });
    button.addEventListener('click',event=>{ if(event.detail===0)run(); });
    if(action.overflow) {
      const openOnHover=()=>{
        hoverTimer=0;
        if(bubble.hidden||!documentWritable()||document.querySelector('.folio-slash-menu'))return;
        editor?.captureSelection?.();
        editor?.openBlockMenu?.(button.getBoundingClientRect(), button, false);
      };
      button.addEventListener('pointerenter',event=>{
        if(event.pointerType==='touch')return;
        clearTimeout(hoverTimer);
        hoverTimer=setTimeout(openOnHover,110);
      });
      button.addEventListener('pointerleave',()=>{clearTimeout(hoverTimer);hoverTimer=0;});
    }
    formatButtons.set(action.id,button);
    bubble.append(button);
  }
  document.body.append(bubble);
  let selectionMayReturn = false;
  function hideFormatToolbar(keepSelection = false) {
    clearTimeout(hoverTimer); hoverTimer = 0;
    if (!keepSelection) selectionMayReturn = false;
    if (!bubble.hidden) bubble.hidden = true;
  }
  function refreshFormatState(){
    if(bubble.hidden)return;
    const writable=documentWritable();
    const context=writable?editor?.context?.():null;
    const locked=!writable||Boolean(context?.code);
    for(const action of FORMAT_ACTIONS) {
      const button=formatButtons.get(action.id);
      if(!button)continue;
      if(action.mark) {
        const active=Boolean(context?.marks?.includes(action.mark));
        const mixed=Boolean(context?.mixed?.includes(action.mark));
        button.setAttribute('aria-pressed',String(active||mixed));
        if(mixed)button.dataset.mixed='true';else delete button.dataset.mixed;
        button.setAttribute('aria-label',mixed?`${action.label} (partially applied)`:action.label);
        button.disabled=locked;
      } else if(action.block) {
        // Block syntax cannot render inside a code block or a table cell.
        button.disabled=locked||Boolean(context?.table);
        if(action.id==='quote') button.setAttribute('aria-pressed',String(Boolean(context?.quote)));
      } else {
        button.disabled=!writable||Boolean(context?.code)||(action.overflow&&Boolean(context?.table));
      }
    }
  }
  let fromSearch = false;
  $('find-input').addEventListener('focus', () => { fromSearch = true; hideFormatToolbar(); });
  // The active preview is replaced when a parked tab resumes.
  for (const type of ['pointerdown','keydown']) document.addEventListener(type, event => {
    if (fromSearch && event.key !== 'Escape' && $('preview')?.contains(event.target)) fromSearch = false;
  }, true);
  let bubbleFrame=0;
  const updateBubble=()=>{
    bubbleFrame=0;const selection=getSelection();
    if (fromSearch || !$('view-menu').hidden || document.querySelector('dialog[open]')) {
      hideFormatToolbar();
      return;
    }
    if(documentMode!=='edit'||!documentWritable()||editor?.previewTarget?.()||!selection||selection.isCollapsed||!$('preview').contains(selection.anchorNode)||!$('preview').contains(selection.focusNode)||selection.anchorNode.parentElement?.closest('pre,.code-container,.folio-source-edit')){hideFormatToolbar();return;}
    if(!selection.rangeCount) { hideFormatToolbar(); return; }
    const range=selection.getRangeAt(0);
    // Anchor to the first line of the selection, not the union rectangle of a
    // tall multiline range, so the toolbar tracks what the eye reads first.
    // A block-level selection also reports a full-column line box before the
    // real text rect; probing the first selected text node avoids centring the
    // toolbar over empty space when the selected line is short.
    let first=null;
    try {
      const start=range.startContainer;
      const walker=document.createTreeWalker(start,NodeFilter.SHOW_TEXT);
      for(let node=start.nodeType===Node.TEXT_NODE?start:walker.nextNode();node;node=walker.nextNode()) {
        if(!range.intersectsNode(node)) continue;
        const probe=document.createRange();
        const offset=node===start?range.startOffset:0;
        probe.setStart(node,Math.min(offset,node.textContent.length));
        probe.setEnd(node,node.textContent.length);
        const probeRects=[...probe.getClientRects()].filter(rect=>rect.width>0&&rect.height>0);
        if(probeRects.length){first=probeRects[0];break;}
        if(offset>=node.textContent.length) {
          const caret=probe.getBoundingClientRect();
          if(caret.height){first={left:caret.left,right:caret.left,top:caret.top,bottom:caret.bottom,width:0,height:caret.height};break;}
        }
      }
    } catch {}
    if(!first) {
      const rects=[...range.getClientRects()].filter(rect=>rect.width>0&&rect.height>0);
      first=rects[0]||range.getBoundingClientRect();
    }
    selectionMayReturn = true;
    const pane=$('reader-scroll').getBoundingClientRect();
    if(first.width===undefined||!first.height||first.bottom<=pane.top||first.top>=pane.bottom){hideFormatToolbar(true);return;}
    bubble.hidden=false;
    const width=bubble.offsetWidth,height=bubble.offsetHeight,gap=9,margin=8;
    // Pane-aware: the reader pane's box already excludes the companion pane,
    // so the toolbar can never overlap the adjacent preview. When the pane is
    // narrower than the toolbar itself, fall back to the window so the
    // controls are never clipped.
    const fitsPane=pane.width-margin*2>=width;
    const minLeft=fitsPane?pane.left+margin:Math.max(8,Math.min(pane.left,innerWidth-width-8));
    const maxLeft=fitsPane?pane.right-margin-width:Math.min(pane.right-margin-width,innerWidth-width-8);
    const center=first.left+first.width/2;
    const left=Math.max(minLeft,Math.min(maxLeft,center-width/2));
    const above=first.top-gap-height;
    // If the first line is too close to the pane top, prefer below the whole
    // selection rather than covering the next selected line with the toolbar.
    const belowFirst=first.bottom+gap;
    let below=belowFirst;
    if (above<pane.top+margin) {
      const allRects=Array.from(range.getClientRects()).filter(rect=>rect.width>0&&rect.height>0);
      if (allRects.some(rect=>rect.top>first.top+2&&rect.top<belowFirst+height&&rect.bottom>belowFirst)) {
        for (const rect of allRects) below=Math.max(below,rect.bottom+gap);
      }
    }
    const useBelow=above<pane.top+margin&&below+height<=pane.bottom-margin;
    const top=Math.max(pane.top+margin,Math.min(pane.bottom-margin-height,useBelow?below:above));
    bubble.style.left=`${Math.round(left)}px`;
    bubble.style.top=`${Math.round(top)}px`;
    bubble.dataset.side=useBelow?'below':'above';
    const pointer=Math.max(14,Math.min(width-14,center-left));
    bubble.style.setProperty('--pointer-left',`${Math.round(pointer)}px`);
    refreshFormatState();
  };
  const schedule=()=>{
    if(documentMode!=='edit'){
      if(bubbleFrame){cancelAnimationFrame(bubbleFrame);bubbleFrame=0;}
      hideFormatToolbar();
      return;
    }
    if(!bubbleFrame)bubbleFrame=requestAnimationFrame(updateBubble);
  };
  document.addEventListener('selectionchange',schedule);
  document.addEventListener('focusin', event => {
    if (event.target.closest('#view-menu, dialog')) hideFormatToolbar();
  });
  $('reader-scroll').addEventListener('scroll',()=>{if(selectionMayReturn)schedule();},{passive:true,capture:true});
  window.addEventListener('resize',schedule);
  // Clicking chrome, a menu or the companion must not leave the formatting
  // toolbar floating over unrelated UI; a new text selection re-shows it.
  document.addEventListener('pointerdown',event=>{ if(!bubble.contains(event.target)&&!event.target.closest?.('#preview'))hideFormatToolbar(); },true);
  new MutationObserver(schedule).observe(root,{attributes:true,attributeFilter:['data-document-mode']});
  // Formatting can rebuild the paragraph DOM and leave the toolbar hidden
  // without a second selectionchange; reschedule after editor mutations too.
  new MutationObserver(() => {
    // Reading Selection here can force layout while the browser is still
    // delivering an edit's DOM mutations. Coalesce the toolbar check into
    // its frame, alongside its geometry reads, even for collapsed typing.
    schedule();
  }).observe($('reader-scroll'),{childList:true,subtree:true});
  bubble.onkeydown=event=>{if(event.key==='Escape'){event.preventDefault();hideFormatToolbar();editor?.focus();}};
  document.addEventListener('keydown',event=>{
    if(event.key!=='Escape'||bubble.hidden)return;
    if(document.querySelector('dialog[open]'))return;
    // An open picker or table menu owns Escape; it closes itself and restores
    // focus.
    if(document.querySelector('.folio-slash-menu, .folio-table-menu'))return;
    event.preventDefault();hideFormatToolbar();editor?.focus();
  },true);
  const progress=document.createElement('span');progress.id='reading-progress';progress.setAttribute('aria-label','Reading progress');$('statusbar').querySelector('.status-start').append(progress);
  const time = $('reading-time'), section = $('reading-section');
  const meter = document.createElement('span');
  meter.id = 'reading-meter';
  meter.setAttribute('aria-hidden', 'true');
  $('statusbar').append(meter);
  section.onclick = () => openCommands('headings');

  // Read mode is locked. Index its rendered headings once, including when
  // the outline is closed, without mounting a hidden tree of buttons.
  let surface, headings;
  function sectionAtViewport(scroller, fraction) {
    const view = $('preview').querySelector('.ProseMirror');
    if (!view) return '';
    if (surface !== view) {
      surface = view;
      headings = view.querySelectorAll(':scope > :is(h1,h2,h3,h4,h5,h6)');
    }
    const line = scroller.getBoundingClientRect().top + OUTLINE_SPY_OFFSET + 1;
    let low = 0, high = headings.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (headings[mid].getBoundingClientRect().top <= line) low = mid + 1;
      else high = mid;
    }
    return headings[fraction === 1 ? headings.length - 1 : low - 1]?.textContent.trim() || '';
  }
  const updateProgress = () => {
    const companion = focusedPane === 'companion';
    const reading = current.active && documentMode === 'reading' && !companion;
    const scroller = $(companion ? 'companion-scroll' : 'reader-scroll');
    const range = scroller.scrollHeight - scroller.clientHeight;
    const words = Number(time.dataset.words) || 0;
    const fraction = range > 0 ? Math.max(0, Math.min(1, scroller.scrollTop / range)) : 0;
    const show = current.active && range > 0 && (companion || (documentMode !== 'source' && words > 0));
    const showMeter = show && reading;
    const title = showMeter && innerWidth > 900 ? sectionAtViewport(scroller, fraction) : '';
    if (!reading) surface = headings = null;
    section.hidden = !title;
    if (section.textContent !== title) {
      section.textContent = title;
      section.title = title + ' — Search headings';
    }
    progress.hidden = !show;
    const label = Math.round(100 * fraction) + '%';
    if (progress.textContent !== label) progress.textContent = label;
    meter.hidden = !showMeter;
    if (showMeter) meter.style.transform = `scaleX(${fraction})`;
    const total = words ? Math.ceil(words / 220) + ' min read' : '';
    const remaining = Math.ceil(words * (1 - fraction) / 220);
    const estimate = showMeter ? remaining + ' min left' : total;
    if (time.textContent !== estimate) time.textContent = estimate;
    const hint = showMeter ? total + ' · Estimated from scroll position' : '';
    if (time.title !== hint) time.title = hint;
  };

  // Scroll events can arrive several times per frame. Read layout and paint
  // the percentage at most once per frame instead of on every event.
  let progressFrame=0;
  const scheduleProgress=()=>{if(!progressFrame)progressFrame=requestAnimationFrame(()=>{progressFrame=0;updateProgress();});};
  for(const id of ['reader-scroll','companion-scroll'])$(id).addEventListener('scroll',scheduleProgress,{passive:true});
  const progressState = new MutationObserver(scheduleProgress);
  progressState.observe(root, { attributes:true, attributeFilter:['data-document-mode'] });
  progressState.observe(time, { attributes:true, attributeFilter:['data-words'] });
  progressState.observe($('document-view'), { attributes:true, attributeFilter:['data-focused-pane'] });
  const progressObserver = new ResizeObserver(scheduleProgress);
  for (const id of ['companion-preview', 'reader-scroll', 'companion-scroll']) progressObserver.observe($(id));
  let observedPreview = $('preview');
  progressObserver.observe(observedPreview);
  new MutationObserver(() => {
    const preview = $('preview');
    if (preview === observedPreview) return;
    progressObserver.unobserve(observedPreview);
    observedPreview = preview;
    if (preview) progressObserver.observe(preview);
    scheduleProgress();
  }).observe($('reader-scroll'), { childList: true });
  $('document-view').addEventListener('focusin', scheduleProgress);
  updateProgress();
  // Chrome is never part of document selection. During cross-pane drags the
  // other reading surface is excluded as well, then restored at gesture end.
  let selectionOwner=null, selectionPoint=null;
  const constrainSelection=()=>{
    const selection=getSelection(),owner=selectionOwner;
    if(!owner?.isConnected||!selection?.anchorNode||!owner.contains(selection.anchorNode)||owner.contains(selection.focusNode))return;
    const scroll=owner.closest('#reader-scroll,#companion-scroll'),box=scroll.getBoundingClientRect();
    const x=Math.max(box.left+2,Math.min(box.right-18,selectionPoint?.x??box.right-18));
    const y=Math.max(box.top+2,Math.min(box.bottom-2,selectionPoint?.y??box.bottom-2));
    let caret=document.caretRangeFromPoint?.(x,y);
    if(!caret&&document.caretPositionFromPoint){const position=document.caretPositionFromPoint(x,y);if(position){caret=document.createRange();caret.setStart(position.offsetNode,position.offset);}}
    if(!caret||!owner.contains(caret.startContainer)){caret=document.createRange();caret.selectNodeContents(owner);caret.collapse((selectionPoint?.y??0)<box.top);}
    selection.setBaseAndExtent(selection.anchorNode,selection.anchorOffset,caret.startContainer,caret.startOffset);
  };
  document.addEventListener('pointerdown',event=>{
    if(event.button!==0||event.target.closest?.('input,textarea,button,select'))return;
    const owner=event.target.closest?.('#preview,#companion-preview');
    if(owner){selectionOwner=owner;selectionPoint={x:event.clientX,y:event.clientY};if (!$('reading-companion').hidden) document.body.dataset.selectionPane=owner.closest('#reader-scroll,#companion-scroll').id;}
  },true);
  document.addEventListener('pointermove',event=>{if(selectionOwner){selectionPoint={x:event.clientX,y:event.clientY};constrainSelection();}},{passive:true});
  document.addEventListener('selectionchange',constrainSelection);
  const endSelection=()=>{constrainSelection();selectionOwner=null;selectionPoint=null;delete document.body.dataset.selectionPane;};
  window.addEventListener('pointerup',endSelection);window.addEventListener('pointercancel',endSelection);window.addEventListener('blur',endSelection);
}
function initializeSearchOptions() {
  const options=document.createElement('div');options.className='find-options';options.setAttribute('role','group');options.setAttribute('aria-label','Find options');
  for(const [id,label,text] of [['find-case','Match case','Aa'],['find-word','Match whole word','W'],['find-regex','Use regular expression','.*']]) {
    const button=document.createElement('button');button.id=id;button.type='button';button.className='find-option';button.textContent=text;button.title=label;button.setAttribute('aria-label',label);button.setAttribute('aria-pressed','false');
    button.onclick=()=>{button.setAttribute('aria-pressed',String(button.getAttribute('aria-pressed')!=='true'));updateFind();};options.append(button);
  }
  $('find-input').after(options);
}
function parseFolderSearch(input) {
  const include=[], exclude=[]; let hasFilters=false;
  const text=input.replace(/(^|\s)(-?in:)(?:"([^"]*)"|(\S+))/gi, (match,space,operator,quoted,bare)=>{
    const value=quoted ?? bare;
    if(!value)return match;
    (operator[0]==='-'?exclude:include).push(value); hasFilters=true;
    return '';
  });
  return {query:hasFilters?text.trim():text,include:include.join(','),exclude:exclude.join(',')};
}
function folderPathFilter(folder, options) {
  const patterns = text => text.split(',').map(pattern => pattern.trim()).filter(Boolean).map(pattern =>
    new RegExp(pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*'), 'i'));
  const includes = patterns(options.include), excludes = patterns(options.exclude);
  return path => {
    const relative = path.slice(folder.length).replace(/^[/\\]/, '').replaceAll('\\', '/');
    return (!includes.length || includes.some(pattern => pattern.test(relative))) &&
      !excludes.some(pattern => pattern.test(relative));
  };
}

// Read only the selected text, after keyboard repeats and pointer drags settle.
let selectionTimer, selectionGeneration = 0, selectionWorker;
function scheduleSelectionStats() {
  clearTimeout(selectionTimer);
  const generation = ++selectionGeneration;
  selectionTimer = setTimeout(async () => {
    updateSourcePosition();
    const label = $('selection-count');
    let text = '';
    if (focusedPane === 'main' && documentMode === 'source') {
      const { anchor, head } = sourceCaret($('document-source'));
      const from = Math.min(anchor, head), to = Math.max(anchor, head);
      if (from !== to) {
        const buffer = documentBuffer(current);
        text = typeof buffer === 'string' ? buffer.slice(from, to) : buffer.doc.sliceString(from, to);
      }
    } else {
      const selection = getSelection();
      const pane = $(focusedPane === 'main' ? 'preview' : 'companion-preview');
      if (selection && !selection.isCollapsed && pane.contains(selection.anchorNode) && pane.contains(selection.focusNode)) {
        text = selection.toString();
      }
    }
    const words = text.length < 65536 ? countWords(text) : await (selectionWorker ??= scanWorker(countWords)).run(text);
    if (generation !== selectionGeneration) return;
    label.hidden = !words;
    if (words) label.textContent = words.toLocaleString() + (words === 1 ? ' word selected' : ' words selected');
  }, 110);
}
for (const event of ['selectionchange','focusin','select','input']) {
  document.addEventListener(event, scheduleSelectionStats, true);
}

initializeSearchOptions();
initializeTabScrolling();
initializeDocumentAffordances();

// Keep table guides visual only: never touch the Markdown or selection.
function initializeTableColumnGuides() {
  let paintedTable = null;
  const syncCaret = () => {
    const focus = document.activeElement, anchor = getSelection()?.anchorNode;
    const element = anchor instanceof Element ? anchor : anchor?.parentElement;
    const table = focus?.closest?.('#preview .ProseMirror[contenteditable="true"]') ? element?.closest('table') : null;
    const next = table?.closest('#preview') && table.isConnected ? table : null;
    if (paintedTable === next) return;
    paintedTable?.classList.remove('folio-column-guides');
    paintedTable = next;
    paintedTable?.classList.add('folio-column-guides');
  };
  document.addEventListener('selectionchange', syncCaret);
  document.addEventListener('focusin', syncCaret);
  document.addEventListener('focusout', () => requestAnimationFrame(syncCaret));
}
initializeTableColumnGuides();
