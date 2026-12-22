/**
 * Fast path for plain text edits on a source-backed rich model.
 *
 * `tryTextEdits` accepts a model produced by `parseSource`/`updateSource`, a
 * sequence of ProseMirror transactions (or bare steps) whose only effective
 * changes are text replacements, and the document the rich editor ended up
 * with.  It translates each replacement through the exact source ledger,
 * patches only the verified source interval, reparses, and requires the
 * reparsed document to be identical to the ProseMirror result.
 *
 * Anything ambiguous returns `null`: the caller then keeps the existing
 * source-preserving serializer path.  This module never searches for text,
 * matches blocks by equality, rebuilds source from serialized blocks, or
 * mutates its inputs.
 */
import { buildLedger, mapSource, mapRich, applySourcePatches, indexLedger, runsOrdered, ownerAtRichStart } from './source-ledger.js';
import { parseSource, ledgerFor, HTML_CONTAINER_TAGS } from './model.js';
import { Fragment, Slice } from 'prosemirror-model';

const TEXTBLOCK_TYPES = new Set(['paragraph', 'heading', 'code_block']);
const htmlContainerTag = new RegExp(`</?(?:${[...HTML_CONTAINER_TAGS].join('|')})(?=[\\s/>]|$)`, 'i');
// Debug counters used by the benchmark/regression tests; harmless in production.
export const editDebug = { reason: '', full: 0, local: 0, incremental: 0, sourceFast: 0, sourceFallback: 0 };
function fail(reason) { editDebug.reason = reason; return null; }

function stepsFrom(transactions) {
  const list = Array.isArray(transactions) ? transactions : (transactions ? [transactions] : null);
  if (!list) return null;
  const steps = [];
  for (const transaction of list) {
    if (!transaction) return null;
    if (typeof transaction.apply === 'function') steps.push(transaction);
    else if (Array.isArray(transaction.steps)) steps.push(...transaction.steps);
    else return null;
  }
  return steps;
}

function textSlice(json) {
  // Deletions omit `slice` entirely.  Only slices made exclusively of text
  // nodes are in scope; nodes, marks commands and structural table edits are
  // left to the existing serializer path.
  if (json.slice === undefined) return '';
  const slice = json.slice;
  if (!slice || slice.openStart || slice.openEnd || !Array.isArray(slice.content)) return null;
  let text = '';
  for (const node of slice.content) {
    if (!node || node.type !== 'text' || typeof node.text !== 'string') return null;
    text += node.text;
  }
  return text;
}

function exactEndpoint(ledger, position, bias, expected) {
  const mapped = mapRich(ledger, position, { bias });
  if (!mapped.exact || mapped.confidence !== 'exact' || !mapped.owner) return null;
  if (mapped.owner.confidence !== 'exact' || mapped.owner.supported === false) return null;
  if (!TEXTBLOCK_TYPES.has(mapped.owner.type)) return null;
  const back = mapSource(ledger, mapped.source, { bias });
  if (!back.exact || back.confidence !== 'exact' || back.pm !== expected) return null;
  return mapped;
}

function insertionEndpoint(ledger, position, bias) {
  const exact = exactEndpoint(ledger, position, bias, position);
  if (exact) return exact;
  // Caret at the very end/start of a textblock is often reported as a "gap":
  // the position is between the text run and the block's syntax or neighbor.
  // Typing there still belongs at the verified text edge, not in the gap.
  const mapped = mapRich(ledger, position, { bias });
  const owner = mapped.owner;
  if (!owner || owner.confidence !== 'exact' || owner.supported === false) return null;
  if (!TEXTBLOCK_TYPES.has(owner.type)) return null;
  if (position === owner.pmTo) return { ...mapped, source: owner.sourceTo, owner };
  if (position === owner.pmFrom) return { ...mapped, source: owner.sourceFrom, owner };
  return null;
}

function sourcePatchFor(ledger, step, insertionBias = 'right') {
  if (!Number.isInteger(step.from) || !Number.isInteger(step.to) || step.from < 0 || step.to < step.from) return null;
  const collapsed = step.from === step.to;
  // Right affinity at an insertion point/start keeps typing after an opening
  // delimiter inside the marked run.  Left affinity at a deletion end stops
  // before the closing delimiter, leaving the syntax intact.
  const start = collapsed
    ? insertionEndpoint(ledger, step.from, insertionBias)
    : exactEndpoint(ledger, step.from, 'right', step.from);
  if (!start) return null;
  const end = collapsed ? start : exactEndpoint(ledger, step.to, 'left', step.to);
  if (!end) return null;
  if (start.owner.id !== end.owner.id) return null;
  const from = start.source;
  const to = collapsed ? from : end.source;
  // A collapsed endpoint is mapped once, so it can never become reversed; a
  // non-collapsed interval that maps backwards is ambiguous, not adjustable.
  if (from > to) return null;
  return { from, to, ownerId: start.owner.id };
}

// The final ledger was built against the freshly parsed document.  The caller
// needs it against the actual intended document so later source-preserving
// updates can use node identity, so rebase verified owners by PM position.
// `ledger` here is always our own fresh parse, never the caller's object.
function nodesByPosition(doc) {
  const nodes = new Map();
  doc.descendants((node, position) => { if (!node.isText) nodes.set(position, node); });
  return nodes;
}

function rebaseLedger(ledger, doc) {
  if (!ledger) return null;
  const nodes = nodesByPosition(doc);
  for (const owner of ledger.owners) {
    const node = nodes.get(owner.pmFrom);
    if (!node || node.type !== owner.node.type || node.nodeSize !== owner.node.nodeSize || !node.eq(owner.node)) return null;
    owner.node = node;
  }
  ledger.doc = doc;
  return ledger;
}

// Compute shifted suffix records only when a consumer reads them. Continued
// typing reuses the same base, and moving between runs can defer a few shifts
// before materializing the document again.
const textShifts = new WeakMap();
const MAX_SHIFT_DEPTH = 3;
function lazyRecords(base, project) {
  const cache = new Map();
  return new Proxy(base, { get(target, key, receiver) {
    if (typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key) && +key < target.length) {
      const index = +key;
      if (!cache.has(index)) cache.set(index, project(target[index], index));
      return cache.get(index);
    }
    return Reflect.get(target, key, receiver);
  } });
}
function firstAtOrAfter(records, field, position) {
  let low = 0, high = records.length;
  while (low < high) { const mid = (low + high) >> 1; if (records[mid][field] < position) low = mid + 1; else high = mid; }
  return low;
}
function editableRunIndex(runs, step, patch) {
  let index = firstAtOrAfter(runs, 'pmFrom', step.from);
  while (index > 0 && runs[index - 1].pmTo >= step.to) index--;
  for (; index < runs.length && runs[index].pmFrom <= step.from; index++) {
    const run = runs[index];
    if (run.ownerId === patch.ownerId && run.linear && run.kind === 'text' && run.text.length && run.pmTo >= step.to
        && run.sourceTo - run.sourceFrom === run.text.length
        && run.sourceFrom + step.from - run.pmFrom === patch.from) return index;
  }
  return -1;
}

function lazyShiftModel(previous, step, patch, insert, intendedDoc, verifiedInline, editedRun) {
  if (!runsOrdered(previous.ledger, 'pm')) return null;
  const currentRuns = previous.ledger.runs;
  editedRun ??= editableRunIndex(currentRuns, step, patch);
  if (editedRun < 0) return null;
  let base = previous, origin = textShifts.get(previous.ledger);
  let depth = origin?.depth || 1;
  if (origin?.editedRun === editedRun) base = origin.base;
  else if (origin) {
    depth++;
    if (depth > MAX_SHIFT_DEPTH) {
      const ledger = previous.ledger, owners = Array.from(ledger.owners);
      base = { ...previous, segments: Array.from(previous.segments), ledger: { ...ledger,
        owners, runs: Array.from(ledger.runs), gaps: Array.from(ledger.gaps),
        unmapped: Array.from(ledger.unmapped), ownerById: new Map(owners.map(owner => [owner.id, owner])) } };
      indexLedger(base.ledger, ledger);
      depth = 1;
    }
    origin = null;
  }
  const run = currentRuns[editedRun], baseRun = base.ledger.runs[editedRun];
  const sourceDelta = insert.length - (patch.to - patch.from);
  const totalSourceDelta = previous.source.length - base.source.length + sourceDelta;
  const totalPmDelta = intendedDoc.content.size - base.doc.content.size;
  const text = run.text.slice(0, step.from - run.pmFrom) + insert + run.text.slice(step.to - run.pmFrom);
  const nextRun = { ...baseRun, text, pmTo: baseRun.pmTo + totalPmDelta, sourceTo: baseRun.sourceTo + totalSourceDelta };
  const edited = origin?.edited ?? firstAtOrAfter(base.segments, 'to', baseRun.sourceTo);
  const segment = base.segments[edited];
  if (!segment || baseRun.sourceFrom < segment.from || base.segments.length !== intendedDoc.childCount) return null;
  const $run = origin ? null : base.doc.resolve(baseRun.pmFrom);
  const editedPmFrom = origin?.editedPmFrom ?? ($run.depth ? $run.before(1) : $run.pos);
  if ($run && ($run.index(0) !== edited || base.doc.child(edited) !== segment.node)) return null;
  const editedOldEnd = editedPmFrom + segment.node.nodeSize;
  const editedNode = intendedDoc.child(edited);
  const nodes = verifiedInline ? null : new Map([[editedPmFrom, editedNode]]);
  if (nodes) editedNode.descendants((node, pos) => { if (!node.isText) nodes.set(editedPmFrom + 1 + pos, node); });
  const ownerCache = new Map();
  const ownerAt = owner => {
    if (ownerCache.has(owner)) return ownerCache.get(owner);
    const inEdited = owner.pmFrom >= editedPmFrom && owner.pmFrom < editedOldEnd;
    if (!inEdited && owner.pmTo < baseRun.pmTo) return owner;
    const next = { ...owner };
    if (owner.pmFrom >= baseRun.pmTo) {
      next.pmFrom += totalPmDelta; next.pmTo += totalPmDelta;
      next.sourceFrom += totalSourceDelta; next.sourceTo += totalSourceDelta;
      if (Number.isInteger(owner.pmContentFrom)) next.pmContentFrom += totalPmDelta;
      if (Number.isInteger(owner.pmContentTo)) next.pmContentTo += totalPmDelta;
      if (Number.isInteger(owner.contentFrom)) next.contentFrom += totalSourceDelta;
      if (Number.isInteger(owner.contentTo)) next.contentTo += totalSourceDelta;
    } else if (owner.pmTo >= baseRun.pmTo) {
      next.pmTo += totalPmDelta; next.sourceTo += totalSourceDelta;
      if (Number.isInteger(owner.pmContentTo) && owner.pmContentTo >= baseRun.pmTo) next.pmContentTo += totalPmDelta;
      if (Number.isInteger(owner.contentTo) && owner.contentTo >= baseRun.sourceTo) next.contentTo += totalSourceDelta;
    }
    next.node = inEdited ? (nodes ? nodes.get(next.pmFrom) : intendedDoc.nodeAt(next.pmFrom)) : owner.node;
    ownerCache.set(owner, next);
    return next;
  };
  // Validate the affected subtree eagerly; untouched immutable nodes already
  // have proven associations. No lazy consumer can discover a malformed owner.
  if (nodes) {
    const firstOwner = firstAtOrAfter(base.ledger.owners, 'pmFrom', editedPmFrom);
    for (let i = firstOwner; i < base.ledger.owners.length && base.ledger.owners[i].pmFrom < editedOldEnd; i++) {
      const owner = ownerAt(base.ledger.owners[i]);
      if (!owner.node || owner.node.type.name !== owner.type) return null;
    }
  }
  const runs = lazyRecords(base.ledger.runs, (item, i) => i === editedRun ? nextRun : item.pmTo <= baseRun.pmFrom ? item : {
    ...item, pmFrom: item.pmFrom + totalPmDelta, pmTo: item.pmTo + totalPmDelta,
    sourceFrom: item.sourceFrom + totalSourceDelta, sourceTo: item.sourceTo + totalSourceDelta,
    charMap: item.charMap ? item.charMap.map(char => ({ from: char.from + totalSourceDelta, to: char.to + totalSourceDelta })) : item.charMap });
  const owners = lazyRecords(base.ledger.owners, ownerAt);
  const gaps = lazyRecords(base.ledger.gaps, gap => gap.sourceFrom >= baseRun.sourceTo ? { ...gap, sourceFrom: gap.sourceFrom + totalSourceDelta, sourceTo: gap.sourceTo + totalSourceDelta } : gap);
  const unmapped = lazyRecords(base.ledger.unmapped, range => range.sourceFrom >= baseRun.sourceTo && range.pmFrom >= baseRun.pmTo ? {
    ...range, sourceFrom: range.sourceFrom + totalSourceDelta, sourceTo: range.sourceTo + totalSourceDelta,
    pmFrom: range.pmFrom + totalPmDelta, pmTo: range.pmTo + totalPmDelta } : range);
  const { metadata } = base.ledger;
  const covered = origin?.covered ?? Math.round(metadata.coverage * metadata.sourceLength);
  const source = previous.source.slice(0, patch.from) + insert + previous.source.slice(patch.to);
  const ownerById = new Proxy(base.ledger.ownerById, { get(target, key) {
    if (key === 'get') return id => { const owner = target.get(id); return owner ? ownerAt(owner) : undefined; };
    if (key === 'forEach') return (callback, thisArg) => target.forEach((owner, id) => callback.call(thisArg, ownerAt(owner), id, ownerById));
    if (key === 'values') return function* () { for (const owner of target.values()) yield ownerAt(owner); };
    if (key === 'entries' || key === Symbol.iterator) return function* () { for (const [id, owner] of target) yield [id, ownerAt(owner)]; };
    const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
  } });
  const ledger = { ...base.ledger, source, doc: intendedDoc, runs, owners, ownerById, gaps, unmapped,
    metadata: { ...base.ledger.metadata, sourceLength: source.length, docSize: intendedDoc.content.size, coverage: source.length ? (covered + totalSourceDelta) / source.length : 1 } };
  indexLedger(ledger, base.ledger);
  textShifts.set(ledger, { base, editedRun, covered, edited, editedPmFrom, depth });
  const segments = lazyRecords(base.segments, (item, i) => {
    if (i < edited || (i > edited && totalSourceDelta === 0)) return item;
    const to = item.to + totalSourceDelta;
    if (i === edited) return { ...item, node: editedNode, to, raw: source.slice(item.from, to) };
    return { ...item, from: item.from + totalSourceDelta, to };
  });
  return { doc: intendedDoc, source, prefix: previous.prefix, gaps: previous.gaps, segments, ledger, syntaxFacts: previous.syntaxFacts };
}

// Rebuild the derived structures for a single in-run text edit without
// re-parsing. Returns null whenever any invariant cannot be re-established,
// which sends the caller down the full-parse path.
function shiftModel(previous, step, patch, insert, intendedDoc, verifiedInline = false, editedRunIndex) {
  const lazy = lazyShiftModel(previous, step, patch, insert, intendedDoc, verifiedInline, editedRunIndex);
  if (lazy) return lazy;
  const { ledger, segments, gaps, prefix } = previous;
  const sourceDelta = insert.length - (patch.to - patch.from);
  const pmDelta = insert.length - (step.to - step.from);
  // Pick the edited run by the *verified* source offset, not by position alone:
  // an insertion at a run boundary belongs to whichever run maps to the patch,
  // and adjacent runs both contain the position.
  let editedRun = -1, covered = 0;
  const runs = [];
  for (let index = 0; index < ledger.runs.length; index++) {
    const run = ledger.runs[index];
    let next;
    const matches = editedRun < 0 && run.linear && run.kind === 'text'
      && run.pmFrom <= step.from && run.pmTo >= step.to
      && run.sourceTo - run.sourceFrom === run.text.length
      && run.sourceFrom + (step.from - run.pmFrom) === patch.from;
    if (matches) {
      // Preserve first-match affinity at touching run endpoints. An empty
      // block still needs its separators rebuilt by the conservative path.
      if (run.text.length === 0) return fail('empty-run');
      editedRun = index;
      const localStart = step.from - run.pmFrom;
      const localEnd = step.to - run.pmFrom;
      next = { ...run,
        text: run.text.slice(0, localStart) + insert + run.text.slice(localEnd),
        pmTo: run.pmTo + pmDelta, sourceTo: run.sourceTo + sourceDelta };
    } else if (run.pmTo <= step.from) next = run;
    else if (run.pmFrom >= step.to) {
      next = { ...run,
        pmFrom: run.pmFrom + pmDelta, pmTo: run.pmTo + pmDelta,
        sourceFrom: run.sourceFrom + sourceDelta, sourceTo: run.sourceTo + sourceDelta,
        charMap: run.charMap ? run.charMap.map(char => ({ from: char.from + sourceDelta, to: char.to + sourceDelta })) : run.charMap };
    } else return fail('run-overlap');
    runs.push(next);
    covered += Math.max(0, next.sourceTo - next.sourceFrom);
  }
  if (editedRun < 0) return fail('run-not-found');
  // Only nodes in the edited top-level block can have new identity. Owners in
  // every other block keep the same immutable node, so rebuilding a document-
  // wide position map on every keystroke is wasted work.
  let edited = -1;
  let segmentPmFrom = 0;
  for (let index = 0; index < segments.length; index++) {
    const segmentPmTo = segmentPmFrom + segments[index].node.nodeSize;
    if (ledger.runs[editedRun].pmFrom >= segmentPmFrom && ledger.runs[editedRun].pmFrom < segmentPmTo &&
        segments[index].from <= patch.from && segments[index].to >= patch.to) { edited = index; break; }
    segmentPmFrom = segmentPmTo;
  }
  if (edited < 0 || segments.length !== intendedDoc.childCount) return fail('edited-segment');
  const editedPmFrom = segmentPmFrom;
  const editedNode = intendedDoc.child(edited);
  const editedOldEnd = editedPmFrom + previous.doc.child(edited).nodeSize;
  const nodes = new Map();
  editedNode.descendants((node, position) => { if (!node.isText) nodes.set(editedPmFrom + 1 + position, node); });
  nodes.set(editedPmFrom, editedNode);
  const owners = [], ownerById = new Map();
  for (const owner of ledger.owners) {
    const inEdited = owner.pmFrom >= editedPmFrom && owner.pmFrom < editedOldEnd;
    if (!inEdited && owner.pmTo < step.to) {
      owners.push(owner);
      ownerById.set(owner.id, owner);
      continue;
    }
    const shifted = { ...owner };
    if (owner.pmFrom >= step.to) {
      shifted.pmFrom = owner.pmFrom + pmDelta;
      shifted.pmTo = owner.pmTo + pmDelta;
      shifted.sourceFrom = owner.sourceFrom + sourceDelta;
      shifted.sourceTo = owner.sourceTo + sourceDelta;
      if (Number.isInteger(owner.pmContentFrom)) shifted.pmContentFrom = owner.pmContentFrom + pmDelta;
      if (Number.isInteger(owner.pmContentTo)) shifted.pmContentTo = owner.pmContentTo + pmDelta;
      if (Number.isInteger(owner.contentFrom)) shifted.contentFrom = owner.contentFrom + sourceDelta;
      if (Number.isInteger(owner.contentTo)) shifted.contentTo = owner.contentTo + sourceDelta;
    } else if (owner.pmTo >= step.to) {
      // A node that ends exactly at a collapsed insertion point sits before
      // the new text, not around it. Shifting its end would make an atom
      // (raw inline, soft break) claim the inserted byte.
      if (!(step.from === step.to && owner.pmTo === step.to && owner.pmFrom < step.from)) {
        shifted.pmTo = owner.pmTo + pmDelta;
        shifted.sourceTo = owner.sourceTo + sourceDelta;
        if (Number.isInteger(owner.pmContentTo) && owner.pmContentTo >= step.to) shifted.pmContentTo = owner.pmContentTo + pmDelta;
        if (Number.isInteger(owner.contentTo) && owner.contentTo >= patch.to) shifted.contentTo = owner.contentTo + sourceDelta;
      }
    }
    shifted.node = inEdited ? nodes.get(shifted.pmFrom) : owner.node;
    if (!shifted.node || shifted.node.type.name !== owner.type) return fail(`owner-node:${owner.type}:${shifted.pmFrom}:${editedPmFrom}:${editedNode.nodeSize}`);
    owners.push(shifted);
    ownerById.set(shifted.id, shifted);
  }
  const ledgerGaps = ledger.gaps.map(gap => gap.sourceFrom >= patch.to
    ? { ...gap, sourceFrom: gap.sourceFrom + sourceDelta, sourceTo: gap.sourceTo + sourceDelta }
    : gap);
  const ledgerNext = {
    ...ledger,
    source: previous.source.slice(0, patch.from) + insert + previous.source.slice(patch.to),
    doc: intendedDoc,
    owners,
    ownerById,
    runs,
    gaps: ledgerGaps,
    unmapped: ledger.unmapped.map(range => range.sourceFrom >= patch.to && range.pmFrom >= step.to
      ? { ...range, sourceFrom: range.sourceFrom + sourceDelta, sourceTo: range.sourceTo + sourceDelta,
          pmFrom: range.pmFrom + pmDelta, pmTo: range.pmTo + pmDelta }
      : range),
    metadata: (() => {
      const { exactOwners, partialOwners, unmappedOwners } = ledger.metadata;
      const sourceLength = ledger.metadata.sourceLength + sourceDelta;
      return {
        ...ledger.metadata,
        sourceLength,
        docSize: intendedDoc.content.size,
        owners: owners.length,
        runs: runs.length,
        gaps: ledgerGaps.length,
        exactOwners,
        partialOwners,
        unmappedOwners,
        coverage: sourceLength ? covered / sourceLength : 1,
        complete: unmappedOwners === 0 && partialOwners === 0 && ledger.errors.length === 0,
        unsupported: unmappedOwners > 0,
        partial: partialOwners > 0,
      };
    })(),
  };
  indexLedger(ledgerNext);
  // Segments: exactly one block changes, the rest shift.
  const nextSegments = segments.map((segment, index) => {
    const node = intendedDoc.child(index);
    if (index === edited) {
      const to = segment.to + sourceDelta;
      return { node, from: segment.from, to, raw: ledgerNext.source.slice(segment.from, to) };
    }
    if (segment.from >= patch.to) {
      const from = segment.from + sourceDelta, to = segment.to + sourceDelta;
      return { node, from, to, raw: segment.raw };
    }
    return { ...segment, node };
  });
  return { doc: intendedDoc, source: ledgerNext.source, prefix, gaps, segments: nextSegments, ledger: ledgerNext, syntaxFacts: previous.syntaxFacts };
}

// A top-level paragraph/heading is independent when it has no reference or
// extension syntax, no embedded line boundaries and the edit changes neither
// source newlines nor surrounding blocks. Parse that exact slice (including its
// heading markers), so linkification and delimiter flanking are checked by the
// real parser, rather than guessed from an allowed-character regex.
function tryIncremental(previousModel, step, intendedDoc, appliedTransaction) {
  editDebug.reason = '';
  if (!Array.isArray(previousModel?.segments)) return fail('no-ledger');
  if (!appliedTransaction) {
    const applied = step.apply(previousModel.doc);
    if (applied.failed || !applied.doc.eq(intendedDoc)) return fail('transaction-mismatch');
  }
  const json = typeof step.toJSON === 'function' ? step.toJSON() : null;
  if (!json || json.stepType !== 'replace' || json.structure) return fail('structural-step');
  const insert = textSlice(json);
  if (insert === null) return fail('non-text-insert');
  let ledger = previousModel.ledger;
  if (!ledger) {
    try { ledger = ledgerFor(previousModel); } catch { return fail('no-ledger'); }
  }
  if (!ledger || ledger.errors.length) return fail('no-ledger');
  let tried = null;
  for (const bias of step.from === step.to ? ['right', 'left'] : ['right']) {
    const patch = sourcePatchFor(ledger, step, bias);
    if (!patch) { editDebug.reason = 'no-patch'; continue; }
    if (tried && patch.from === tried.from && patch.to === tried.to && patch.ownerId === tried.ownerId) continue;
    tried = patch;
    const next = localTextEdit(previousModel, step, patch, insert, intendedDoc);
    if (next) { editDebug.incremental++; return next; }
  }
  return null;
}

// Sentence-ending periods preserve literal text. A dot inside a word may
// create a link. Boundary whitespace can change block or cell syntax.
const plainLine = /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N} \t.,;!?()'’–—-]*[\p{L}\p{M}\p{N}.,;!?()'’–—-])?$/u;
const linkDot = /\.[^ \t]/;
const listMarker = /^\d{1,9}[.)](?:[ \t]|$)/;
const ordinaryText = /^[\p{L}\p{M}\p{N} ]*$/u;
const fenceLine = /^ {0,3}(?:`{3,}|~{3,})/m;

function verifiedTextReplacement(model, owner, segment, step, patch, insert, intendedDoc, run) {
  const { node, contentFrom, contentTo, pmContentFrom } = owner;
  if (!Number.isInteger(contentFrom) || !Number.isInteger(contentTo) || !Number.isInteger(pmContentFrom) ||
      patch.from < contentFrom || patch.to > contentTo) return null;
  if (!run || run.pmTo - run.pmFrom <= step.to - step.from - insert.length) return null;
  const { text: body } = run;
  const localFrom = step.from - pmContentFrom, localTo = step.to - pmContentFrom;
  const $from = node.resolve(localFrom);
  const text = node.maybeChild($from.index());
  const leaf = text?.isText ? text : node.maybeChild($from.index() - 1);
  if (!leaf?.isText) return null;
  if (owner.type === 'code_block') {
    // An unindented top-level fence preserves literal body text. An edit
    // still needs the parser if the touched line could open or close one.
    if (node !== segment.node || node.childCount !== 1 || !/^(?:`{3,}|~{3,})/.test(segment.raw) || /[\u0000\r]/.test(insert)) return null;
    const start = Math.max(contentFrom, patch.from ? model.source.lastIndexOf('\n', patch.from - 1) + 1 : 0);
    const newline = model.source.indexOf('\n', patch.to);
    const end = newline < 0 ? contentTo : Math.min(contentTo, newline);
    const before = model.source.slice(start, end);
    const after = model.source.slice(start, patch.from) + insert + model.source.slice(patch.to, end);
    if (fenceLine.test(before) || fenceLine.test(after)) return null;
  } else {
    const from = patch.from - run.sourceFrom, to = patch.to - run.sourceFrom;
    if (node.childCount === 1 && !leaf.marks.length) {
      if (run.sourceFrom !== contentFrom || run.sourceTo !== contentTo) return null;
      const nextBody = body.slice(0, from) + insert + body.slice(to);
      if (!plainLine.test(body) || !plainLine.test(nextBody) || linkDot.test(body) || linkDot.test(nextBody) ||
          listMarker.test(body) || listMarker.test(nextBody)) return null;
    } else {
      // Stay strictly within this literal run so Markdown delimiter flanking,
      // URL recognition and surrounding syntax cannot change.
      if (from <= 0 || to >= body.length || !ordinaryText.test(body) || !ordinaryText.test(insert)) return null;
      if (body.startsWith(' ') && body.endsWith(' ') && leaf.marks.some(mark => mark.type.name === 'code')) return null;
    }
  }
  if (model.source.slice(run.sourceFrom, run.sourceTo) !== body) return null;
  try {
    const slice = insert ? new Slice(Fragment.from(node.type.schema.text(insert, leaf.marks)), 0, 0) : Slice.empty;
    if (!intendedDoc) return model.doc.replace(step.from, step.to, slice);
    const candidate = node.replace(localFrom, localTo, slice);
    return candidate.eq(intendedDoc.resolve(step.from).parent) ? intendedDoc : null;
  } catch { return null; }

}

function localTextEdit(previousModel, step, patch, insert, intendedDoc = null) {
  const ledger = previousModel.ledger;
  const owner = ledger.ownerById.get(patch.ownerId);
  if (!owner) return fail('no-owner');
  const segments = previousModel.segments || [];
  // The owner may be a paragraph nested in a list item, table cell or quote.
  // Find the enclosing top-level block and validate only its source slice.
  const $from = previousModel.doc.resolve(step.from);
  const index = $from.index(0);
  const segment = segments[index];
  if (!segment || owner.sourceFrom < segment.from || owner.sourceTo > segment.to ||
      segments.length !== (intendedDoc || previousModel.doc).childCount) return fail('no-segment');
  const segmentPmFrom = $from.depth ? $from.before(1) : $from.pos;
  // Partial mappings in other top-level blocks are safe to rebase, but an
  // uncertain range touching the edited block must retain full validation.
  if (ledger.unmapped.length > 0 && ledger.unmapped.some(range => range.sourceFrom < owner.sourceTo && range.sourceTo > owner.sourceFrom ||
      range.pmFrom < owner.pmTo && range.pmTo > owner.pmFrom)) return fail('unmapped-overlap');
  if (owner.type !== 'code_block') {
    if (/[\r\n]/.test(insert)) return fail('insert-newline');
    if (/[\r\n]/.test(previousModel.source.slice(patch.from, patch.to))) return fail('patch-newline');
  }
  const runIndex = runsOrdered(ledger, 'pm') ? editableRunIndex(ledger.runs, step, patch) : -1;
  const textCandidate = verifiedTextReplacement(previousModel, owner, segment, step, patch, insert, intendedDoc, ledger.runs[runIndex]);
  if (textCandidate) {
    const next = shiftModel(previousModel, step, patch, insert, textCandidate, true, runIndex);
    if (next) return next;
  }
  const ownerRaw = previousModel.source.slice(owner.sourceFrom, owner.sourceTo);
  // Brackets can depend on definitions anywhere in the document. HTML and
  // backslash escapes can depend on surrounding parser context. Code blocks
  // are literal text and skip the lexical probe; their slice parse decides.
  if (owner.type !== 'code_block' && previousModel.syntaxFacts?.hasReferences !== false && /[\[\]]/.test(ownerRaw + insert)) return fail('references');
  const raw = segment.raw.slice(0, patch.from - segment.from) + insert + segment.raw.slice(patch.to - segment.from);
  if (owner.type !== 'code_block' && (htmlContainerTag.test(ownerRaw) || htmlContainerTag.test(insert) || htmlContainerTag.test(raw))) return fail('html-container');
  let local;
  try { local = parseSource(raw); } catch { return fail('local-parse-throw'); }
  if (local.doc.childCount !== 1) return fail('local-block-count');
  if (intendedDoc && !local.doc.firstChild.eq(intendedDoc.child(index))) return fail('local-doc-mismatch');
  if (!intendedDoc) intendedDoc = previousModel.doc.copy(previousModel.doc.content.replaceChild(index, local.doc.firstChild));
  const next = shiftModel(previousModel, step, patch, insert, intendedDoc, false, runIndex);
  if (!next) { if (!editDebug.reason) editDebug.reason = 'shift-model'; return null; }
  // A splice may preserve the rich document yet change the number/boundaries
  // of ledger runs (entities, merged marked runs, soft breaks, etc.). Keep the
  // cheap shift only if the freshly parsed owner proves those exact
  // associations too. Offsets are compared against the containing segment
  // because the local parse starts at zero.
  const localOwner = local.ledger.owners.find(item => item.type === owner.type && item.pmFrom === owner.pmFrom - segmentPmFrom);
  if (!localOwner) return fail('no-local-owner');
  const shiftedRuns = [];
  const nextOwner = next.ledger.ownerById.get(owner.id);
  for (let i = firstAtOrAfter(next.ledger.runs, 'pmFrom', nextOwner.pmFrom); i < next.ledger.runs.length && next.ledger.runs[i].pmFrom <= nextOwner.pmTo; i++) {
    const run = next.ledger.runs[i]; if (run.ownerId === owner.id) shiftedRuns.push(run);
  }
  const localRuns = local.ledger.runs.filter(run => run.ownerId === localOwner.id);
  if (shiftedRuns.length !== localRuns.length) return fail('run-count');
  for (let i = 0; i < shiftedRuns.length; i++) {
    const actual = shiftedRuns[i], expected = localRuns[i];
    if (actual.kind !== expected.kind || actual.text !== expected.text ||
        actual.pmFrom - segmentPmFrom !== expected.pmFrom || actual.pmTo - segmentPmFrom !== expected.pmTo ||
        actual.sourceFrom - segment.from !== expected.sourceFrom || actual.sourceTo - segment.from !== expected.sourceTo) return fail('run-mismatch');
  }
  editDebug.local++;
  return next;
}

export function tryTextEdits(previousModel, transactions, intendedDoc) {
  editDebug.reason = '';
  if (!previousModel || typeof previousModel.source !== 'string' || !previousModel.doc) return null;
  if (!intendedDoc || typeof intendedDoc.eq !== 'function') return null;
  const steps = stepsFrom(transactions);
  if (!steps) return null;
  // Ordinary word typing in an unambiguous text run avoids reparsing and
  // rebuilding the whole document ledger. Every other edit continues through
  // the validated parse-and-compare path below.
  if (steps.length === 1) {
    const transaction = Array.isArray(transactions) ? transactions[0] : transactions;
    const alreadyApplied = transaction?.before === previousModel.doc && transaction.doc === intendedDoc;
    const incremental = tryIncremental(previousModel, steps[0], intendedDoc, alreadyApplied);
    if (incremental) return incremental;
  } else editDebug.reason = 'multiple-steps';

  editDebug.full++;
  let doc = previousModel.doc;
  let source = previousModel.source;
  let ledger;
  try { ledger = ledgerFor(previousModel); } catch { return null; }
  let lastParsed = null;

  for (const step of steps) {
    const applied = step.apply(doc);
    if (applied.failed) return null;
    // Selection/bookkeeping steps and replacements that leave the document
    // unchanged carry no source edit.
    if (applied.doc.eq(doc)) continue;

    const json = typeof step.toJSON === 'function' ? step.toJSON() : null;
    if (!json || json.stepType !== 'replace' || json.structure) return null;
    const insert = textSlice(json);
    if (insert === null) return null;
    const patch = sourcePatchFor(ledger, step);
    if (!patch) return null;

    let patched;
    try {
      patched = applySourcePatches(ledger, [{
        from: patch.from,
        to: patch.to,
        insert,
        expected: source.slice(patch.from, patch.to),
        ownerId: patch.ownerId
      }]);
    } catch {
      return null;
    }

    let parsed;
    try { parsed = parseSource(patched.source); } catch { return null; }
    if (!parsed.doc.eq(applied.doc)) return null;

    doc = applied.doc;
    source = patched.source;
    ledger = parsed.ledger || buildLedger(source, doc);
    lastParsed = parsed;
  }

  if (!doc.eq(intendedDoc)) return null;
  let final = lastParsed;
  if (!final || final.source !== source || !final.doc.eq(intendedDoc)) {
    try { final = parseSource(source); } catch { return null; }
  }
  if (!final.doc.eq(intendedDoc) || final.segments.length !== intendedDoc.childCount) return null;

  const segments = [];
  for (let index = 0; index < final.segments.length; index++) {
    const segment = final.segments[index];
    const node = intendedDoc.child(index);
    if (!segment.node || !node.eq(segment.node)) return null;
    segments.push({ ...segment, node });
  }

  let finalLedger = rebaseLedger(final.ledger, intendedDoc);
  if (!finalLedger) {
    try { finalLedger = buildLedger(source, intendedDoc); } catch { return null; }
  }
  if (!finalLedger) return null;

  return {
    doc: intendedDoc,
    source,
    prefix: final.prefix,
    segments,
    gaps: final.gaps,
    ledger: finalLedger,
    syntaxFacts: final.syntaxFacts
  };
}

// Source-first keyboard edits enter here before building a full candidate.
// Syntax-changing/ambiguous patches return null for the canonical full parser.
export function trySourceEdit(previousModel, edit) {
  editDebug.reason = '';
  if (!previousModel?.ledger || previousModel.ledger.errors.length || !Array.isArray(previousModel.segments) ||
      !edit || !Number.isInteger(edit.from) || !Number.isInteger(edit.to) ||
      edit.from < 0 || edit.to < edit.from || edit.to > previousModel.source.length ||
      typeof edit.insert !== 'string') return fail('invalid-source-edit');
  const { ledger } = previousModel;
  const start = mapSource(ledger, edit.from, { bias: 'right' });
  const end = edit.from === edit.to ? start : mapSource(ledger, edit.to, { bias: 'left' });
  if (!start.exact || !end.exact || start.pm > end.pm) return fail('inexact-source-endpoint');
  const step = { from: start.pm, to: end.pm };
  const patch = sourcePatchFor(ledger, step);
  if (!patch || patch.from !== edit.from || patch.to !== edit.to) return fail('no-patch');
  return localTextEdit(previousModel, step, patch, edit.insert);
}

// A source card is one literal raw_block, even when it projects several parsed
// Markdown blocks. Parse it with both neighboring blocks and their separators:
// unchanged neighbors and exact projected boundaries prove syntax stays inside
// the card. Definitions have document-wide scope and retain the full parser.
export function trySourceCardEdit(previousModel, edit) {
  const { sourceEdit, ledger, segments, source } = previousModel || {};
  if (!sourceEdit || !ledger || ledger.errors.length || !Array.isArray(segments) ||
      previousModel.syntaxFacts?.hasReferences !== false || !edit ||
      !Number.isInteger(edit.from) || !Number.isInteger(edit.to) || typeof edit.insert !== 'string' ||
      edit.from < sourceEdit.from || edit.to > sourceEdit.to || edit.from > edit.to) return null;
  const index = segments.findIndex(segment => segment.from === sourceEdit.from && segment.to === sourceEdit.to &&
    segment.node.type.name === 'raw_block' && segment.node.attrs.kind === 'source-edit');
  if (index < 0 || segments.length !== previousModel.doc.childCount) return null;
  const segment = segments[index];
  const owner = ledger.owners.find(item => item.node === segment.node && item.type === 'raw_block');
  if (!owner || owner.confidence !== 'exact' || edit.from < owner.contentFrom || edit.to > owner.contentTo) return null;
  // Display-math rules scan ahead across otherwise independent blocks. A new
  // closer can activate a distant unmatched opener, or an opener can consume a
  // distant closer. Probe entire affected lines, so deletions/joins that expose
  // a delimiter are caught too; ordinary edits inside math bodies stay local.
  const lineFrom = edit.from === 0 ? 0 : source.lastIndexOf('\n', edit.from - 1) + 1;
  const newline = source.indexOf('\n', edit.to);
  const lineTo = newline < 0 ? source.length : newline;
  const affected = source.slice(lineFrom, edit.from) + edit.insert + source.slice(edit.to, lineTo);
  const before = source.slice(lineFrom, lineTo);
  const displayMath = /\$\$|\\\[|\\\]/;
  if (displayMath.test(before) || displayMath.test(affected)) return null;
  if (htmlContainerTag.test(before) || htmlContainerTag.test(affected)) return null;
  // Frontmatter uses the same unbounded lookahead from the first line. This
  // also catches a delimiter exposed by deleting text or joining lines.
  if ([before, affected].some(text => text.split('\n').some(line => line.trim() === '---'))) return null;
  const first = Math.max(0, index - 1), last = Math.min(segments.length - 1, index + 1);
  const windowFrom = first === 0 ? 0 : segments[first].from;
  const windowTo = last === segments.length - 1 ? source.length : segments[last + 1].from;
  // An unmatched opening frontmatter delimiter at the document start can be
  // closed by an edit arbitrarily far away, before our preceding neighbor.
  if (windowFrom && source.slice(0, source.indexOf('\n') < 0 ? source.length : source.indexOf('\n')).trim() === '---') return null;
  const delta = edit.insert.length - (edit.to - edit.from);
  const raw = source.slice(windowFrom, edit.from) + edit.insert + source.slice(edit.to, windowTo);
  const projected = { from: sourceEdit.from - windowFrom, to: sourceEdit.to - windowFrom + delta };
  let local;
  try { local = parseSource(raw, projected); } catch { return null; }
  if (local.syntaxFacts.hasReferences || local.sourceEdit?.from !== projected.from || local.sourceEdit?.to !== projected.to ||
      local.segments.length !== last - first + 1) return null;
  for (let i = first; i <= last; i++) {
    const actual = local.segments[i - first], expected = segments[i];
    if (actual.from !== expected.from - windowFrom + (i > index ? delta : 0) ||
        actual.to !== expected.to - windowFrom + (i >= index ? delta : 0) ||
        (i !== index && !actual.node.eq(expected.node))) return null;
  }
  const node = local.doc.child(index - first);
  const expectedText = segment.node.textContent.slice(0, edit.from - segment.from) + edit.insert +
    segment.node.textContent.slice(edit.to - segment.from);
  if (node.type !== segment.node.type || node.attrs.kind !== 'source-edit' || node.textContent !== expectedText) return null;
  const doc = previousModel.doc.copy(previousModel.doc.content.replaceChild(index, node));
  const step = { from: owner.pmContentFrom + edit.from - owner.contentFrom, to: owner.pmContentFrom + edit.to - owner.contentFrom };
  const next = shiftModel(previousModel, step, edit, edit.insert, doc);
  if (!next) return null;
  editDebug.local++;
  editDebug.incremental++;
  return { ...next, sourceEdit: { from: sourceEdit.from, to: sourceEdit.to + delta } };
}

// Depth-1 sparse overlays keep consecutive 1-byte task toggles O(1) without
// mutating previous models or stacking Proxy chains.
const sparseBases = new WeakMap();
function sparseArray(base, updates) {
  const existing = sparseBases.get(base);
  const target = existing ? existing.target : base;
  const map = new Map(existing ? existing.map : undefined);
  for (const [index, value] of updates) map.set(index, value);
  const proxy = new Proxy(target, {
    get(t, key, receiver) {
      if (typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key)) {
        const index = +key;
        if (map.has(index)) return map.get(index);
      }
      if (key === Symbol.iterator) {
        return function* () {
          for (let i = 0; i < t.length; i++) yield map.has(i) ? map.get(i) : t[i];
        };
      }
      if (key === 'map') {
        return (fn, thisArg) => {
          const out = new Array(t.length);
          for (let i = 0; i < t.length; i++) out[i] = fn.call(thisArg, map.has(i) ? map.get(i) : t[i], i, proxy);
          return out;
        };
      }
      if (key === 'slice') {
        return (start, end) => {
          const len = t.length;
          const s = start === undefined ? 0 : (start < 0 ? Math.max(len + start, 0) : Math.min(start, len));
          const e = end === undefined ? len : (end < 0 ? Math.max(len + end, 0) : Math.min(end, len));
          const out = [];
          for (let i = s; i < e; i++) out.push(map.has(i) ? map.get(i) : t[i]);
          return out;
        };
      }
      if (key === 'forEach') {
        return (fn, thisArg) => {
          for (let i = 0; i < t.length; i++) fn.call(thisArg, map.has(i) ? map.get(i) : t[i], i, proxy);
        };
      }
      if (key === 'find') {
        return (fn, thisArg) => {
          for (let i = 0; i < t.length; i++) {
            const v = map.has(i) ? map.get(i) : t[i];
            if (fn.call(thisArg, v, i, proxy)) return v;
          }
          return undefined;
        };
      }
      if (key === 'filter') {
        return (fn, thisArg) => {
          const out = [];
          for (let i = 0; i < t.length; i++) {
            const v = map.has(i) ? map.get(i) : t[i];
            if (fn.call(thisArg, v, i, proxy)) out.push(v);
          }
          return out;
        };
      }
      return Reflect.get(t, key, receiver);
    }
  });
  sparseBases.set(proxy, { target, map });
  return proxy;
}

function sparseMap(base, updates) {
  const existing = sparseBases.get(base);
  const target = existing ? existing.target : base;
  const map = new Map(existing ? existing.map : undefined);
  for (const [key, value] of updates) map.set(key, value);
  const proxy = new Proxy(target, {
    get(t, key) {
      if (key === 'get') return id => (map.has(id) ? map.get(id) : t.get(id));
      if (key === 'has') return id => map.has(id) || t.has(id);
      if (key === 'forEach') return (callback, thisArg) => t.forEach((value, id) => callback.call(thisArg, map.has(id) ? map.get(id) : value, id, proxy));
      if (key === 'values') return function* () { for (const [id, value] of t) yield map.has(id) ? map.get(id) : value; };
      if (key === 'entries' || key === Symbol.iterator) return function* () { for (const [id, value] of t) yield [id, map.has(id) ? map.get(id) : value]; };
      const value = Reflect.get(t, key, t);
      return typeof value === 'function' ? value.bind(t) : value;
    }
  });
  sparseBases.set(proxy, { target, map });
  return proxy;
}

function replaceNodeAt(doc, pos, replacement) {
  const $pos = doc.resolve(pos);
  let node = replacement;
  for (let depth = $pos.depth; depth >= 0; depth--) {
    const parent = $pos.node(depth);
    node = parent.copy(parent.content.replaceChild($pos.index(depth), node));
  }
  return node;
}

function sameSiblingsAlongPath(oldDoc, newDoc, pos) {
  if (oldDoc.childCount !== newDoc.childCount || oldDoc.content.size !== newDoc.content.size) return false;
  const $old = oldDoc.resolve(pos);
  const $new = newDoc.resolve(pos);
  if ($old.depth !== $new.depth) return false;
  for (let depth = $old.depth; depth >= 0; depth--) {
    const oldParent = $old.node(depth);
    const newParent = $new.node(depth);
    const idx = $old.index(depth);
    if (idx !== $new.index(depth) || !oldParent.sameMarkup(newParent) || oldParent.childCount !== newParent.childCount) return false;
    for (let j = 0; j < oldParent.childCount; j++) {
      if (j !== idx && oldParent.child(j) !== newParent.child(j)) return false;
    }
  }
  return true;
}

// Fast 1-byte `' '` <-> `'x'` toggle inside a verified `list_item`. All source
// offsets and ProseMirror node sizes stay identical, so untouched segments,
// runs, and owners keep their original identities.
export function tryTaskToggle(previousModel, edit) {
  editDebug.reason = '';
  const ledger = previousModel?.ledger;
  if (!ledger || previousModel.sourceEdit || ledger.errors.length || !Array.isArray(previousModel.segments) ||
      previousModel.segments.length !== previousModel.doc.childCount || !edit ||
      !Number.isInteger(edit.pos) || !Number.isInteger(edit.from) || !Number.isInteger(edit.to) ||
      (edit.insert !== 'x' && edit.insert !== ' ') || edit.pos < 0 || edit.from < 1 ||
      edit.to !== edit.from + 1 || edit.to >= previousModel.source.length) return null;
  const { pos, from, to, insert } = edit;
  const prevChar = previousModel.source[from];
  if (previousModel.source[from - 1] !== '[' || previousModel.source[to] !== ']' ||
      !/^[ xX]$/.test(prevChar) || prevChar === insert) return null;
  const oldNode = previousModel.doc.nodeAt(pos);
  if (!oldNode || oldNode.type.name !== 'list_item' || oldNode.attrs.checked === null) return null;
  if (oldNode.attrs.checked !== (prevChar !== ' ')) return null;
  const wanted = insert !== ' ';
  if (wanted === oldNode.attrs.checked) return null;
  const owner = ownerAtRichStart(ledger, pos, 'list_item');
  if (!owner || owner.node !== oldNode || !Number.isInteger(owner.taskMarkerOffset) ||
      owner.sourceFrom + owner.taskMarkerOffset !== from) return null;
  if (mapSource(ledger, from, { bias: 'right' }).exact) return null;

  const $pos = previousModel.doc.resolve(pos);
  if ($pos.depth < 1) return null;
  const segIndex = $pos.index(0);
  const segment = previousModel.segments[segIndex];
  if (!segment || segment.node !== previousModel.doc.child(segIndex) || from < segment.from || to > segment.to) return null;

  let nextDoc;
  if (edit.doc) {
    if (!sameSiblingsAlongPath(previousModel.doc, edit.doc, pos)) return null;
    const nextItem = edit.doc.nodeAt(pos);
    const expected = oldNode.type.create({ ...oldNode.attrs, checked: wanted }, oldNode.content, oldNode.marks);
    if (!nextItem || !nextItem.sameMarkup(expected) || nextItem.content !== oldNode.content) return null;
    nextDoc = edit.doc;
  } else {
    const nextItem = oldNode.type.create({ ...oldNode.attrs, checked: wanted }, oldNode.content, oldNode.marks);
    nextDoc = replaceNodeAt(previousModel.doc, pos, nextItem);
  }

  const nextSource = previousModel.source.slice(0, from) + insert + previousModel.source.slice(to);
  const pathPositions = [pos];
  for (let d = $pos.depth; d >= 1; d--) {
    const ancestorPos = $pos.before(d);
    if (ancestorPos !== pathPositions[pathPositions.length - 1]) pathPositions.push(ancestorPos);
  }
  const ownerUpdates = [], ownerIdUpdates = [];
  for (const pmPos of pathPositions) {
    const nextNode = nextDoc.nodeAt(pmPos);
    let idx = firstAtOrAfter(ledger.owners, 'pmFrom', pmPos);
    while (idx < ledger.owners.length && ledger.owners[idx].pmFrom === pmPos) {
      const o = ledger.owners[idx];
      if (!nextNode || nextNode.type.name !== o.type) return null;
      const updated = { ...o, node: nextNode };
      ownerUpdates.push([idx, updated]);
      ownerIdUpdates.push([o.id, updated]);
      idx++;
    }
  }
  if (!ownerUpdates.length) return null;

  const gapUpdates = [];
  const gapIndex = firstAtOrAfter(ledger.gaps, 'sourceTo', to);
  if (gapIndex < ledger.gaps.length) {
    const gap = ledger.gaps[gapIndex];
    if (gap.sourceFrom <= from && gap.sourceTo >= to) {
      const local = from - gap.sourceFrom;
      gapUpdates.push([gapIndex, { ...gap, text: gap.text.slice(0, local) + insert + gap.text.slice(local + 1) }]);
    }
  }

  const nextSeg = { ...segment, node: nextDoc.child(segIndex), raw: nextSource.slice(segment.from, segment.to) };
  const nextSegments = sparseArray(previousModel.segments, [[segIndex, nextSeg]]);
  const nextLedger = {
    ...ledger,
    source: nextSource,
    doc: nextDoc,
    owners: sparseArray(ledger.owners, ownerUpdates),
    ownerById: sparseMap(ledger.ownerById, ownerIdUpdates),
    gaps: gapUpdates.length ? sparseArray(ledger.gaps, gapUpdates) : ledger.gaps
  };
  indexLedger(nextLedger, ledger);
  editDebug.incremental++;
  return {
    doc: nextDoc,
    source: nextSource,
    sourceEdit: null,
    prefix: previousModel.prefix,
    gaps: previousModel.gaps,
    segments: nextSegments,
    ledger: nextLedger,
    syntaxFacts: previousModel.syntaxFacts
  };
}

// Fast 1-byte `' '` <-> `'x'` toggle inside a verified `raw_block`.
export function tryRawTaskToggle(previousModel, edit) {
  editDebug.reason = '';
  const ledger = previousModel?.ledger;
  if (!ledger || previousModel.sourceEdit || ledger.errors.length || !Array.isArray(previousModel.segments) ||
      previousModel.segments.length !== previousModel.doc.childCount || !runsOrdered(ledger, 'pm') || !edit ||
      !Number.isInteger(edit.pos) || !Number.isInteger(edit.from) || !Number.isInteger(edit.to) ||
      (edit.insert !== 'x' && edit.insert !== ' ') || edit.pos < 0 || edit.from < 1 ||
      edit.to !== edit.from + 1 || edit.to >= previousModel.source.length) return null;
  const { pos, from, to, insert } = edit;
  const prevChar = previousModel.source[from];
  if (previousModel.source[from - 1] !== '[' || previousModel.source[to] !== ']' ||
      !/^[ xX]$/.test(prevChar) || prevChar === insert) return null;
  const oldNode = previousModel.doc.nodeAt(pos);
  if (!oldNode || oldNode.type.name !== 'raw_block' || oldNode.attrs.kind === 'source-edit') return null;
  const owner = ownerAtRichStart(ledger, pos, 'raw_block');
  if (!owner || owner.confidence !== 'exact' || owner.supported === false || owner.node !== oldNode ||
      !Number.isInteger(owner.contentFrom) || !Number.isInteger(owner.contentTo) ||
      !Number.isInteger(owner.pmContentFrom) || from < owner.contentFrom || to > owner.contentTo) return null;
  const $pos = previousModel.doc.resolve(pos);
  if ($pos.depth !== 0) return null;
  const segIndex = $pos.index(0);
  const segment = previousModel.segments[segIndex];
  if (!segment || segment.node !== oldNode || from < segment.from || to > segment.to) return null;
  if (oldNode.textContent !== previousModel.source.slice(owner.contentFrom, owner.contentTo)) return null;

  let ownerIndex = -1;
  for (let i = firstAtOrAfter(ledger.owners, 'pmFrom', pos); i < ledger.owners.length && ledger.owners[i].pmFrom === pos; i++) {
    if (ledger.owners[i].id === owner.id) { ownerIndex = i; break; }
  }
  if (ownerIndex < 0) return null;

  let runIndex = firstAtOrAfter(ledger.runs, 'pmFrom', owner.pmContentFrom);
  while (runIndex > 0 && ledger.runs[runIndex - 1].pmFrom === owner.pmContentFrom) runIndex--;
  let matchedRunIndex = -1;
  for (let i = runIndex; i < ledger.runs.length && ledger.runs[i].pmFrom === owner.pmContentFrom; i++) {
    const run = ledger.runs[i];
    if (run.ownerId === owner.id && run.linear && run.kind === 'text' &&
        run.sourceFrom === owner.contentFrom && run.sourceTo === owner.contentTo) {
      matchedRunIndex = i;
      break;
    }
  }
  if (matchedRunIndex < 0) return null;

  const localOffset = from - owner.contentFrom;
  const nextText = oldNode.textContent.slice(0, localOffset) + insert + oldNode.textContent.slice(localOffset + 1);
  let nextDoc;
  if (edit.doc) {
    if (edit.doc.childCount !== previousModel.doc.childCount || edit.doc.content.size !== previousModel.doc.content.size) return null;
    for (let i = 0; i < edit.doc.childCount; i++) {
      if (i !== segIndex && edit.doc.child(i) !== previousModel.doc.child(i)) return null;
    }
    const nextRaw = edit.doc.child(segIndex);
    if (!nextRaw || !nextRaw.sameMarkup(oldNode) || nextRaw.textContent !== nextText ||
        nextRaw.childCount !== 1 || !nextRaw.firstChild.isText || nextRaw.firstChild.marks.length) return null;
    nextDoc = edit.doc;
  } else {
    const nextRaw = oldNode.type.create(oldNode.attrs, nextText ? oldNode.type.schema.text(nextText) : null, oldNode.marks);
    nextDoc = previousModel.doc.copy(previousModel.doc.content.replaceChild(segIndex, nextRaw));
  }

  const nextSource = previousModel.source.slice(0, from) + insert + previousModel.source.slice(to);
  const nextRawNode = nextDoc.child(segIndex);
  const nextOwner = { ...owner, node: nextRawNode };
  const nextRun = { ...ledger.runs[matchedRunIndex], text: nextText };
  const nextSeg = { ...segment, node: nextRawNode, raw: nextSource.slice(segment.from, segment.to) };
  const nextSegments = sparseArray(previousModel.segments, [[segIndex, nextSeg]]);
  const nextLedger = {
    ...ledger,
    source: nextSource,
    doc: nextDoc,
    owners: sparseArray(ledger.owners, [[ownerIndex, nextOwner]]),
    ownerById: sparseMap(ledger.ownerById, [[owner.id, nextOwner]]),
    runs: sparseArray(ledger.runs, [[matchedRunIndex, nextRun]])
  };
  indexLedger(nextLedger, ledger);
  editDebug.incremental++;
  return {
    doc: nextDoc,
    source: nextSource,
    sourceEdit: null,
    prefix: previousModel.prefix,
    gaps: previousModel.gaps,
    segments: nextSegments,
    ledger: nextLedger,
    syntaxFacts: previousModel.syntaxFacts
  };
}
