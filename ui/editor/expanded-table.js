// The viewer is in the dialog's top layer. Its grips must be in that same
// layer, but the editor remains the sole owner of document mutations.
export function attachTableGrips({ dialog, viewport, table, redraw }, actions) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let row = 0, col = 0, moves = 0, undone = 0;
  const expanded = { dialog, viewport, table, info: actions.info, refresh };

  function refresh(kind, index) {
    moves++;
    undone = 0;
    if (kind === 'row') row = index;
    else col = index;
    redraw();
    position();
  }

  function grip(kind) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'folio-table-handle folio-table-handle-' + kind;
    const dots = document.createElement('span');
    dots.className = 'folio-table-grip';
    button.append(dots);
    const index = () => kind === 'row' ? row : col;
    button.addEventListener('pointerdown', event => actions.start(kind, index(), event, expanded));
    button.addEventListener('click', () => button.focus({ preventScroll:true }));
    button.addEventListener('keydown', event => {
      const keys = kind === 'row' ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
      if (!keys.includes(event.key) || actions.dragging()) return;
      event.preventDefault();
      const to = index() + (event.key === keys[0] ? -1 : 1);
      if (actions.move(actions.info(), kind, index(), to)) refresh(kind, to);
    });
    dialog.append(button);
    return button;
  }
  const rows = grip('row'), columns = grip('col');
  function position() {
    if (actions.dragging() || !dialog.open) return;
    const grid = table();
    const cell = grid?.rows[row]?.cells[col];
    if (!cell || !actions.info()) { rows.hidden = columns.hidden = true; return; }
    const bounds = grid.getBoundingClientRect();
    const pane = viewport.getBoundingClientRect();
    const right = pane.left + viewport.clientWidth, bottom = pane.top + viewport.clientHeight;
    const box = cell.getBoundingClientRect();
    const x = (Math.max(pane.left, box.left) + Math.min(right, box.right)) / 2;
    const y = (Math.max(pane.top, box.top) + Math.min(bottom, box.bottom)) / 2;
    rows.hidden = grid.rows.length < 2 || box.bottom <= pane.top || box.top >= bottom;
    columns.hidden = grid.rows[0].cells.length < 2 || box.right <= pane.left || box.left >= right;
    rows.dataset.handleRow = row;
    columns.dataset.handleCol = col;
    rows.title = 'Drag row ' + (row + 1) + ' or use the up and down arrows';
    columns.title = 'Drag column ' + (col + 1) + ' or use the left and right arrows';
    rows.setAttribute('aria-label', 'Row ' + (row + 1) + ' handle');
    columns.setAttribute('aria-label', 'Column ' + (col + 1) + ' handle');
    const length = rows.offsetWidth || columns.offsetWidth || 24;
    rows.style.left = Math.max(pane.left, bounds.left - length) + 'px';
    rows.style.top = Math.max(pane.top, Math.min(bottom - length, y - length / 2)) + 'px';
    columns.style.left = Math.max(pane.left, Math.min(right - length, x - length / 2)) + 'px';
    columns.style.top = Math.max(pane.top, bounds.top - length) + 'px';
  }

  viewport.addEventListener('pointermove', event => {
    if (actions.dragging()) return;
    const cell = event.target.closest('td,th');
    if (!cell || cell.closest('table') !== table()) return;
    if (cell.parentElement.rowIndex === row && cell.cellIndex === col) return;
    row = cell.parentElement.rowIndex;
    col = cell.cellIndex;
    position();
  }, { signal });
  // Keep a dialog-local boundary around the document's normal undo history.
  dialog.addEventListener('keydown', event => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || actions.dragging()) return;
    const key = event.key.toLowerCase();
    if (key !== 'z' && key !== 'y') return;
    event.preventDefault();
    const redo = key === 'y' || event.shiftKey;
    if (!(redo ? undone : moves) || !actions.info() || !actions.undo(redo)) return;
    moves += redo ? 1 : -1;
    undone += redo ? -1 : 1;
    redraw();
    position();
  }, { signal });
  const resize = new ResizeObserver(position);
  resize.observe(viewport);
  resize.observe(table().parentElement.parentElement);
  viewport.addEventListener('scroll', position, { signal });
  dialog.addEventListener('close', () => {
    actions.cancel();
    lifetime.abort();
    resize.disconnect();
    rows.remove();
    columns.remove();
  }, { once:true });
  position();
}
