'use strict';

// Keep section visits with the open document. File history continues to own
// cross-document navigation, including its path remapping on rename.
const sectionVisits = new WeakMap();
function paneVisits() {
  const doc = focusedDocument();
  if (!sectionVisits.has(doc)) sectionVisits.set(doc, {
    main: { back: [], forward: [] }, companion: { back: [], forward: [] }
  });
  return sectionVisits.get(doc)[focusedPane];
}
function paneScroller() {
  if (focusedPane === 'companion') return $('companion-scroll');
  return documentMode === 'source' ? sourceScroller() : $('reader-scroll');
}
function currentPlace() {
  const scroll = paneScroller(), doc = focusedDocument();
  const place = { top: scroll.scrollTop, left: scroll.scrollLeft, width: scroll.clientWidth,
    mode: documentMode, revision: doc.revision };
  if (focusedPane === 'main') {
    place.offset = documentViewportAnchor();
    place.caret = documentMode === 'source' ? sourceCaret($('document-source')).head : editor?.getSelection()?.head;
    // A short unique passage lets us relocate the viewport after edits above it.
    const buffer = documentBuffer(doc);
    if (Number.isInteger(place.offset) && typeof buffer === 'string') {
      place.context = buffer.slice(place.offset, place.offset + 64);
    }
  }
  return place;
}
function pushPlace(stack, place) {
  const last = stack.at(-1);
  if (last && last.mode === place.mode && Math.abs(last.top - place.top) < 3 && last.revision === place.revision) return;
  stack.push(place);
  if (stack.length > 100) stack.shift();
}
function syncVisitButtons() {
  const visits = paneVisits();
  for (const action of ['back','forward']) {
    const button = document.querySelector('[data-app-action="' + action + '"]');
    const fileVisit = action === 'back' ? documentNavigationIndex > 0 : documentNavigationIndex < documentNavigation.length - 1;
    if (button) button.disabled = !visits[action].length && !fileVisit;
  }
}
function rememberPlace() {
  if (!current.active || navigatingHistory) return;
  const visits = paneVisits();
  pushPlace(visits.back, currentPlace());
  visits.forward.length = 0;
  syncVisitButtons();
}
function restorePlace(direction) {
  const visits = paneVisits(), back = direction < 0;
  const stack = back ? visits.back : visits.forward;
  if (!stack.length) return false;
  const origin = currentPlace();
  let place = stack.pop();
  while (stack.length && place.mode === origin.mode && Math.abs(place.top - origin.top) < 3) place = stack.pop();
  pushPlace(back ? visits.forward : visits.back, origin);
  const scroll = paneScroller();
  let offset = place.offset, delta = 0;
  if (place.revision !== origin.revision && place.context) {
    const source = focusedDocument().content;
    const at = source.indexOf(place.context);
    if (at >= 0 && source.lastIndexOf(place.context) === at) {
      delta = at - offset;
      offset = at;
    }
  }
  if (Number.isInteger(place.caret)) jumpToSource(Math.max(0, Math.min(documentBuffer(current).length, place.caret + delta)));
  const reflow = place.mode !== origin.mode || place.width !== origin.width || place.revision !== origin.revision;
  if (!reflow || !Number.isInteger(offset) || !restoreDocumentViewportAnchor(offset)) scroll.scrollTop = place.top;
  scroll.scrollLeft = place.left;
  syncVisitButtons();
  return true;
}

function headingCommands() {
  const companion = focusedPane === 'companion';
  if (companion) refreshCompanionOutline();
  else refreshEditorOutline(true);
  const parents = [];
  return (companion ? companionOutlineEntries : outlineEntries).map(entry => {
    while (parents.length && parents.at(-1).level >= entry.level) parents.pop();
    const detail = parents.at(-1)?.text || 'Level ' + entry.level;
    parents.push(entry);
    return { label: entry.text, detail, qualifier: detail, icon: 'outline', action: () => entry.button.click() };
  });
}

// The large-document surface already owns an indexed CodeMirror Text.
// Build line starts lazily only for the plain textarea.
let lineText = null, lineStarts;
function sourceLines() {
  const buffer = documentBuffer(current);
  if (typeof buffer !== 'string') return buffer.doc;
  if (lineText !== buffer) {
    lineText = buffer;
    lineStarts = [0];
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n', i + 1)) lineStarts.push(i + 1);
  }
  return {
    lines: lineStarts.length,
    line(number) { return { number, from: lineStarts[number - 1] }; },
    lineAt(offset) {
      let lo = 0, hi = lineStarts.length;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (lineStarts[mid] <= offset) lo = mid;
        else hi = mid;
      }
      return this.line(lo + 1);
    }
  };
}
function updateSourcePosition() {
  const button = $('source-position');
  button.hidden = !current.active || focusedPane !== 'main' || documentMode !== 'source';
  if (button.hidden) { lineText = lineStarts = null; return; }
  const head = Math.min(documentBuffer(current).length, sourceCaret($('document-source')).head);
  const line = sourceLines().lineAt(head);
  button.textContent = 'Ln ' + line.number + ', Col ' + (head - line.from + 1);
}
function goToLine() {
  if (!current.active) return;
  const dialog = $('line-dialog'), input = $('line-number'), lines = sourceLines();
  const head = documentMode === 'source' ? sourceCaret($('document-source')).head : editor?.getSelection()?.head || 0;
  input.max = lines.lines;
  input.value = lines.lineAt(head).number;
  $('line-range').textContent = '1–' + lines.lines.toLocaleString();
  dialog.showModal();
  input.select();
}
$('source-position').onclick = goToLine;
$('line-dialog').querySelector('form').onsubmit = event => {
  event.preventDefault();
  $('line-dialog').close();
  if (event.submitter?.value === 'cancel') return;
  if (focusedPane !== 'main') focusPane('main');
  rememberPlace();
  const offset = sourceLines().line(Number($('line-number').value)).from;
  if (documentMode !== 'source') setDocumentMode('source');
  jumpToSource(offset);
  updateSourcePosition();
};

let lastEdit;
function noteEdit(offset) {
  if (Number.isInteger(offset)) lastEdit = { id: current.documentId, offset };
}
function goToLastEdit() {
  return enqueue(async () => {
    const place = lastEdit;
    const doc = place && (place.id === current.documentId ? current : documents.get(place.id));
    if (!doc) { toast('No recent edit in the open documents.'); return; }
    if (focusedPane !== 'main') focusPane('main');
    if (doc !== current && !await activateDocument(doc)) return;
    rememberPlace();
    jumpToSource(Math.min(documentBuffer(current).length, place.offset));
  });
}
