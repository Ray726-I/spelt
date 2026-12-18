'use strict';
// Keep history and selection with each open document when its viewport unmounts.
const virtualDocuments = new WeakSet(), virtualSessions = new WeakMap();
const documentBuffers = new WeakMap();
function documentBuffer(doc) {
  const state = documentBuffers.get(doc);
  return state ? state.value : doc.content;
}
function setDocumentBuffer(doc, buffer) {
  if (typeof buffer === 'string') { doc.content = buffer; return; }
  let state = documentBuffers.get(doc);
  if (!state) {
    const field = Object.getOwnPropertyDescriptor(doc, 'content');
    state = { value: doc.content, saved: null };
    documentBuffers.set(doc, state);
    Object.defineProperty(doc, 'content', {
      configurable: true,
      enumerable: true,
      get() { return state.value.toString(); },
      set(text) { state.value = text; field?.set?.call(doc, text); }
    });
  }
  state.value = buffer;
}
function documentIsDirty(doc) {
  const buffer = documentBuffer(doc);
  if (typeof buffer === 'string') return buffer !== doc.saved;
  if (buffer.length !== doc.saved?.length) return true;
  const state = documentBuffers.get(doc);
  if (state.saved?.text !== doc.saved) state.saved = FolioVirtualSource.snapshotOf(doc.saved);
  if (state.compared !== buffer || state.comparedSaved !== state.saved) {
    state.compared = buffer;
    state.comparedSaved = state.saved;
    state.dirty = !buffer.doc.eq(state.saved.doc);
  }
  return state.dirty;
}
const VIRTUAL_SOURCE_LENGTH = 64 * 1024;
let virtualSource = null, virtualOwner = null, virtualFitsBudget = null, virtualOwnHistory = false;
function needsVirtualSource(owner, reason = false) {
  return documentBuffer(owner).length >= VIRTUAL_SOURCE_LENGTH || reason === 'source-bytes' || reason === 'block-count';
}
async function prepareSourceSurface(owner, reason) {
  if (!needsVirtualSource(owner, reason)) return;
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
  if (current.active && documentMode === 'source' && !virtualDocuments.has(current)
      && needsVirtualSource(current, documentLimited) && (editor || documentLimited)) {
    const owner = current;
    if (window.FolioVirtualSource) {
      virtualDocuments.add(owner);
    } else {
      void prepareSourceSurface(owner, documentLimited).then(() => {
        if (current === owner && documentMode === 'source' && virtualDocuments.has(owner)) {
          const input = $('document-source');
          const hadFocus = document.activeElement === input;
          const pendingSelection = !virtualSource && input && !input.hidden ? sourceCaret(input) : null;
          if (pendingSelection) editor?.setSourceSelection?.(pendingSelection);
          syncDocumentMode();
          if (hadFocus) focusSource();
        }
      });
    }
  }
  const active = current.active && documentMode === 'source' && virtualDocuments.has(current) && (editor || documentLimited);
  const refocus = virtualSource && virtualOwner === current && parent.contains(document.activeElement);
  const ownHistory = !editor;
  if (virtualSource && (!active || virtualOwner !== current || virtualOwnHistory !== ownHistory)) {
    virtualSessions.set(virtualOwner, virtualSource.destroy());
    virtualSource = virtualOwner = virtualFitsBudget = null;
  }
  parent.hidden = !active;
  if (!active) return false;
  const buffer = documentBuffer(current);
  if (virtualSource && virtualSource.buffer !== buffer) {
    virtualSource.setContent(buffer, editor?.getSelection?.() || null);
    virtualFitsBudget = FolioDocumentBudget.trackEdits(buffer);
  }
  if (!virtualSource) {
    const owner = current;
    virtualFitsBudget = FolioDocumentBudget.trackEdits(buffer);
    virtualOwner = owner;
    virtualOwnHistory = ownHistory;
    virtualSource = FolioVirtualSource.mount(parent, {
      content: buffer, locked, wrap: !documentLimited, ownHistory,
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
      select: selection => {
        editor?.setSourceSelection?.(selection);
        scheduleSelectionStats();
      }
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
