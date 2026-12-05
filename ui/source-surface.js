'use strict';
// Keep history and selection with each open document when its viewport unmounts.
const virtualDocuments = new WeakSet(), virtualSessions = new WeakMap();
let virtualSource = null, virtualOwner = null, virtualFitsBudget = null, virtualOwnHistory = false;
async function prepareSourceSurface(owner, reason) {
  if (owner.content.length < 1024 * 1024 && reason !== 'source-bytes' && reason !== 'block-count') return;
  try {
    await loadAsset('vendor/source/source.js');
    virtualDocuments.add(owner);
  } catch (error) { console.error('Could not load the large Source editor', error); }
}
function sourceScroller() { return virtualSource?.scroller || $('document-source'); }
function focusSource() {
  if (virtualSource) virtualSource.focus();
  else $('document-source').focus({ preventScroll: true });
}
function syncVirtualSource(locked) {
  const parent = $('virtual-source');
  const active = current.active && documentMode === 'source' && virtualDocuments.has(current) && (editor || documentLimited);
  const refocus = virtualSource && virtualOwner === current && parent.contains(document.activeElement);
  const ownHistory = !editor;
  if (virtualSource && (!active || virtualOwner !== current || virtualOwnHistory !== ownHistory)) {
    virtualSessions.set(virtualOwner, virtualSource.destroy());
    virtualSource = virtualOwner = virtualFitsBudget = null;
  }
  parent.hidden = !active;
  if (!active) return false;
  if (virtualSource && virtualSource.content !== current.content) {
    virtualSource.setContent(current.content, editor?.getSelection?.() || null);
    virtualFitsBudget = FolioDocumentBudget.trackEdits(current.content);
  }
  if (!virtualSource) {
    const owner = current;
    virtualFitsBudget = FolioDocumentBudget.trackEdits(owner.content);
    virtualOwner = owner;
    virtualOwnHistory = ownHistory;
    virtualSource = FolioVirtualSource.mount(parent, {
      content: owner.content, locked, wrap: !documentLimited, ownHistory,
      writable: () => current === owner && documentMode === 'source' && documentWritable(),
      accept(next, insertedUnits, splices) {
        if (virtualFitsBudget(next, insertedUnits, splices)) return true;
        toast(FolioDocumentBudget.message); return false;
      },
      change(next, after, before, typing, composition) {
        if (editor) {
          // Shared document history stores serializable endpoints. CodeMirror
          // exposes anchor and head as getters on its range prototype.
          editor.replaceSource(next, { anchor: after.anchor, head: after.head }, typing,
            { anchor: before.anchor, head: before.head }, composition);
        } else publishFallbackContent(next);
      },
      select: selection => editor?.setSourceSelection?.(selection)
    }, virtualSessions.get(owner));
    if (refocus) virtualSource.focus();
    virtualSource.scroller.addEventListener('scroll', () => {
      scheduleWorkspacePosition(); scheduleOutlineActive(); scheduleCompanionSync();
    }, { passive: true });
  }
  virtualSource.setLocked(locked);
  return true;
}
function replaceSourceText(from, to, insert) {
  if (!documentWritable() || documentMode !== 'source') return false;
  if (virtualSource) return virtualSource.replace(from, to, insert.replace(/\r\n?/g, '\n'));
  const input = $('document-source');
  if (!sourceInsertionAllowed(current.content, from, to, insert)) return false;
  input.focus({ preventScroll: true });
  input.setSelectionRange(from, to);
  // The native editing command records one undoable textarea transaction.
  return insert ? document.execCommand('insertText', false, insert) :
    from !== to && document.execCommand('delete');
}
function replaceFindContent(next) {
  if (next === current.content) return;
  if (editor && !virtualSource) editor.replaceContent(next);
  else replaceSourceText(0, current.content.length, next);
}
