import { Annotation, Compartment, EditorSelection, EditorState, StateEffect, StateField, Text } from '@codemirror/state';
import { Decoration, EditorView, keymap } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, isolateHistory, redo, undo } from '@codemirror/commands';

const lock = new Compartment();
const externalSync = Annotation.define();
const matchEffect = StateEffect.define();
const matchField = StateField.define({
  create: () => Decoration.none,
  update(value, transaction) {
    if (transaction.docChanged) value = Decoration.none;
    for (const effect of transaction.effects) if (effect.is(matchEffect)) {
      const range = effect.value;
      value = range && range.from < range.to
        ? Decoration.set([Decoration.mark({ class: 'source-active-match' }).range(range.from, range.to)])
        : Decoration.none;
    }
    return value;
  },
  provide: field => EditorView.decorations.from(field)
});
function locked(value) {
  return [EditorState.readOnly.of(value), EditorView.editable.of(!value)];
}

// CodeMirror Text snapshots share unchanged lines. Keep their string form
// lazy for consumers that require a native payload or a full-text scan.
export class SourceSnapshot {
  constructor(doc) { this.doc = doc; }
  get length() { return this.doc.length; }
  toString() { return this.text ??= this.doc.toString(); }
  toJSON() { return this.toString(); }
}
export function snapshotOf(text) {
  const snapshot = new SourceSnapshot(Text.of(text.split('\n')));
  snapshot.text = text;
  return snapshot;
}

export function mount(parent, options, previous) {
  let buffer = options.content, composition = null;
  const extensions = [
    EditorState.lineSeparator.of('\n'),
    EditorState.tabSize.of(4), lock.of(locked(options.locked)), matchField,
    EditorView.clipboardInputFilter.of(text => text.replace(/\r\n?/g, '\n')),
    EditorView.contentAttributes.of({ 'aria-label': 'Markdown source', 'aria-multiline': 'true', spellcheck: 'false' }),
    ...(options.wrap ? [EditorView.lineWrapping] : []),
    ...(options.ownHistory ? [history(), keymap.of(historyKeymap)] : []),
    keymap.of(defaultKeymap)
  ];
  let state = previous?.buffer === buffer && previous.ownHistory === options.ownHistory
    ? previous.state : EditorState.create({ doc: buffer instanceof SourceSnapshot ? buffer.doc : buffer, extensions });
  state = state.update({ effects: [lock.reconfigure(locked(options.locked)), matchEffect.of(null)] }).state;
  const view = new EditorView({
    state, parent,
    dispatchTransactions(transactions, view) {
      const external = transactions.length > 0 && transactions.every(tr => tr.annotation(externalSync));
      let insertedUnits = 0, splices = 0, next = buffer;
      for (const transaction of transactions) {
        if (!transaction.docChanged) continue;
        if (!external && !options.writable()) return;
        transaction.changes.iterChanges((_from, _to, _fromB, _toB, insert) => {
          insertedUnits += insert.length;
          splices++;
        });
        next = new SourceSnapshot(transaction.newDoc);
      }
      if (!external && next !== buffer && !options.accept(next, insertedUnits, splices)) return;
      const before = view.state.selection.main;
      view.update(transactions);
      const after = view.state.selection.main;
      const changed = next !== buffer;
      buffer = next;
      if (external) {
        composition = null;
        return;
      }
      if (changed) {
        const composing = transactions.some(tr => tr.isUserEvent('input.type.compose'));
        if (!composing) composition = null;
        else if (!composition || transactions.some(tr => tr.isUserEvent('input.type.compose.start'))) composition = {};
        const typing = transactions.some(tr => tr.isUserEvent('input.type') || tr.isUserEvent('delete'));
        options.change(next, after, before, typing, composition);
      } else if (!before.eq(after)) options.select(after);
    }
  });
  return {
    get content() { return buffer.toString(); },
    get buffer() { return buffer; },
    get selection() { const { anchor, head } = view.state.selection.main; return { anchor, head }; },
    get scroller() { return view.scrollDOM; },
    focus() { view.focus(); },
    setContent(next, selection = null) {
      if (next === buffer) return;
      const spec = { annotations: [externalSync.of(true), isolateHistory.of('full')] };
      if (next instanceof SourceSnapshot) {
        spec.changes = { from: 0, to: view.state.doc.length, insert: next.doc };
      } else {
        const content = buffer.toString();
        if (next !== content) {
          let prefix = 0, suffix = 0;
          const minLen = Math.min(content.length, next.length);
          while (prefix < minLen && content.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++;
          while (suffix < minLen - prefix && content.charCodeAt(content.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)) suffix++;
          spec.changes = { from: prefix, to: content.length - suffix, insert: next.slice(prefix, next.length - suffix) };
        }
      }
      if (selection && Number.isInteger(selection.anchor) && Number.isInteger(selection.head)) {
        const a = Math.max(0, Math.min(next.length, selection.anchor));
        const h = Math.max(0, Math.min(next.length, selection.head));
        spec.selection = EditorSelection.single(a, h);
      }
      view.dispatch(spec);
      buffer = next;
    },
    setLocked(value) { if (view.state.readOnly !== value) view.dispatch({ effects: lock.reconfigure(locked(value)) }); },
    setSelection(anchor, head, reveal = true) {
      const selection = EditorSelection.single(anchor, head);
      if (!reveal && view.state.selection.eq(selection)) return;
      view.dispatch({ selection, scrollIntoView: reveal });
    },
    match(range, reveal) {
      view.dispatch({ effects: matchEffect.of(range), ...(range && reveal ? {
        selection: EditorSelection.single(range.from, range.to), scrollIntoView: true
      } : {}) });
    },
    offsetAtViewport() { return view.lineBlockAtHeight(view.scrollDOM.scrollTop + 30).from; },
    lineAtViewport() { return view.state.doc.lineAt(this.offsetAtViewport()).number - 1; },
    restoreOffset(offset) { view.dispatch({ effects: EditorView.scrollIntoView(offset, { y: 'start', yMargin: 32 }) }); },
    replace(from, to, insert) {
      const before = view.state;
      view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length },
        annotations: isolateHistory.of('full'), userEvent: 'input.replace' });
      return before !== view.state;
    },
    history(forward) { view.focus(); return forward ? redo(view) : undo(view); },
    destroy() {
      const session = { state: view.state, buffer, ownHistory: options.ownHistory };
      view.destroy();
      return session;
    }
  };
}
