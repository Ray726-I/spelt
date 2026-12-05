import { Annotation, Compartment, EditorSelection, EditorState, StateEffect, StateField } from '@codemirror/state';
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

export function mount(parent, options, previous) {
  let content = options.content, composition = null;
  const extensions = [
    EditorState.lineSeparator.of('\n'),
    EditorState.tabSize.of(4), lock.of(locked(options.locked)), matchField,
    EditorView.clipboardInputFilter.of(text => text.replace(/\r\n?/g, '\n')),
    EditorView.contentAttributes.of({ 'aria-label': 'Markdown source', 'aria-multiline': 'true', spellcheck: 'false' }),
    ...(options.wrap ? [EditorView.lineWrapping] : []),
    ...(options.ownHistory ? [history(), keymap.of(historyKeymap)] : []),
    keymap.of(defaultKeymap)
  ];
  let state = previous?.content === content && previous.ownHistory === options.ownHistory
    ? previous.state : EditorState.create({ doc: content, extensions });
  state = state.update({ effects: [lock.reconfigure(locked(options.locked)), matchEffect.of(null)] }).state;
  const view = new EditorView({
    state, parent,
    dispatchTransactions(transactions, view) {
      const external = transactions.length > 0 && transactions.every(tr => tr.annotation(externalSync));
      let next = content, insertedUnits = 0, splices = 0;
      for (const transaction of transactions) {
        if (!transaction.docChanged) continue;
        if (!external && !options.writable()) return;
        const fragments = [];
        let end = 0;
        transaction.changes.iterChanges((from, to, _fromB, _toB, insert) => {
          insertedUnits += insert.length;
          splices++;
          fragments.push(next.slice(end, from), insert.toString());
          end = to;
        });
        next = fragments.join('') + next.slice(end);
      }
      if (!external && next !== content && !options.accept(next, insertedUnits, splices)) return;
      const before = view.state.selection.main;
      view.update(transactions);
      const after = view.state.selection.main;
      const changed = content !== next;
      content = next;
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
    get content() { return content; },
    get selection() { const { anchor, head } = view.state.selection.main; return { anchor, head }; },
    get scroller() { return view.scrollDOM; },
    focus() { view.focus(); },
    setContent(next, selection = null) {
      if (next === content) return;
      let prefix = 0;
      const minLen = Math.min(content.length, next.length);
      while (prefix < minLen && content.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++;
      let suffix = 0;
      while (suffix < minLen - prefix && content.charCodeAt(content.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)) suffix++;
      const spec = {
        changes: { from: prefix, to: content.length - suffix, insert: next.slice(prefix, next.length - suffix) },
        annotations: [externalSync.of(true), isolateHistory.of('full')]
      };
      if (selection && Number.isInteger(selection.anchor) && Number.isInteger(selection.head)) {
        const a = Math.max(0, Math.min(next.length, selection.anchor));
        const h = Math.max(0, Math.min(next.length, selection.head));
        spec.selection = EditorSelection.single(a, h);
      }
      view.dispatch(spec);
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
      const session = { state: view.state, content, ownHistory: options.ownHistory };
      view.destroy();
      return session;
    }
  };
}
