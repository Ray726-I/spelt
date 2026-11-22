const assert = require('node:assert/strict');
const { RecoveryWriter } = require('../ui/recovery.js');
const settle = () => new Promise(resolve => setImmediate(resolve));
const idleTimers = { setTimeout: () => 0, clearTimeout() {} };
(async () => {
  let release; const calls = [];
  const writer = new RecoveryWriter(async (cmd, args) => { calls.push([cmd, args]); if (calls.length === 1) await new Promise(r => release = r); return args.revision; }, () => {});
  const doc = { documentId: 'a', revision: 1, content: 'first', saved: '', name: 'A.md' };
  writer.changed(doc); const first = writer.flush(doc); await Promise.resolve();
  doc.revision = 2; doc.content = 'newest'; writer.changed(doc);
  const maximum = writer.state(doc.documentId).maximum;
  const waiting = writer.flush(doc);
  assert.equal(writer.state(doc.documentId).maximum, maximum, 'waiting for an in-flight write preserves the next deadline');
  assert.equal(calls.length, 1, 'one snapshot is in flight'); release(); await first; await waiting;
  assert.deepEqual(calls.map(c => c[1].content), ['first', 'newest']);
  assert.equal(calls[0][1].documentId, 'a');
  await writer.saved(doc, 1); assert.equal(calls.at(-1)[0], 'recovery_saved'); assert.equal(calls.at(-1)[1].revision, 1);
  await writer.discard(doc); doc.revision++; writer.changed(doc); await writer.flush(doc);
  assert.equal(calls.at(-1)[0], 'recovery_discard', 'retired writer cannot resurrect a discarded draft');
  // Quiet and maximum deadlines are independent: continuous edits cannot postpone protection forever.
  let now = 0, serial = 0; const jobs = new Map(), snapshots = [];
  const timers = { setTimeout(fn, ms) { const id = ++serial; jobs.set(id, { fn, at: now + ms }); return id; }, clearTimeout(id) { jobs.delete(id); } };
  async function advance(ms) { now += ms; for (const [id, job] of [...jobs]) if (job.at <= now && jobs.has(id)) { jobs.delete(id); job.fn(); } await Promise.resolve(); await Promise.resolve(); }
  const notices = [], attempts = [];
  let unavailable = true, releaseFailure;
  const retry = new RecoveryWriter(async (command, snapshot) => {
    attempts.push(snapshot.revision);
    if (attempts.length === 1) await new Promise(resolve => { releaseFailure = resolve; });
    if (unavailable) throw Error('disk full');
    return snapshot.revision;
  }, (message, id) => notices.push([message, id]), timers);
  const draft = { documentId: 'retry', revision: 1, content: 'older', name: 'Draft' };
  retry.changed(draft);
  const failure = retry.flush(draft);
  await Promise.resolve();
  draft.revision = 2; draft.content = 'newer'; retry.changed(draft);
  releaseFailure(); await failure;
  assert.deepEqual(attempts, [1], 'a failed write does not spin through queued snapshots');
  assert.deepEqual(notices.at(-1), ['disk full', 'retry']);
  unavailable = false;
  await retry.flush(draft, true);
  assert.deepEqual(attempts, [1, 2], 'the newest draft is retained for retry');
  assert.deepEqual(notices.at(-1), [null, 'retry'], 'successful retry clears the warning');
  assert.equal(retry.protection(draft), 'recoverable');
  unavailable = true;
  draft.revision = 3; draft.content = 'newest'; retry.changed(draft);
  await retry.flush(draft);
  assert.equal(retry.protection(draft), 'unavailable');
  for (let step = 0; step < 3; step++) {
    await advance(8000);
    await retry.state(draft.documentId).running;
  }
  assert.deepEqual(attempts, [1, 2, 3, 3, 3, 3]);
  unavailable = false;
  await advance(30000);
  await retry.state(draft.documentId).running;
  assert.deepEqual(attempts, [1, 2, 3, 3, 3, 3, 3], 'idle drafts are still retried after a prolonged failure');
  assert.equal(retry.protection(draft), 'recoverable');

  const cleanupNotices = [];
  const cleanup = new RecoveryWriter(async command => {
    if (unavailable) throw Error(`${command} failed`);
  }, (message, id, retry) => cleanupNotices.push([message, id, retry]), timers);
  const cleanupDraft = { documentId: 'cleanup', revision: 2, content: 'more edits', name: 'Cleanup' };
  unavailable = true;
  await cleanup.saved(cleanupDraft, 1);
  assert.equal(cleanup.protection(cleanupDraft), 'unavailable');
  assert.deepEqual(cleanupNotices.at(-1).slice(0, 2), ['recovery_saved failed', 'cleanup']);
  unavailable = false;
  await cleanupNotices.at(-1)[2]();
  assert.equal(cleanup.protection(cleanupDraft), 'pending');
  assert.deepEqual(cleanupNotices.at(-1).slice(0, 2), [null, 'cleanup']);
  unavailable = true;
  await assert.rejects(cleanup.discard(cleanupDraft), /recovery_discard failed/);
  assert.deepEqual(cleanupNotices.at(-1).slice(0, 2), ['recovery_discard failed', 'cleanup']);
  unavailable = false;
  await cleanupNotices.at(-1)[2]();
  assert.deepEqual(cleanupNotices.at(-1).slice(0, 2), [null, 'cleanup']);
  const timed = new RecoveryWriter(async (cmd, args) => snapshots.push(args), () => {}, timers);
  const continuous = { documentId: 'timed', revision: 1, content: '1', name: 'Timed' };
  timed.changed(continuous); await advance(999); assert.equal(snapshots.length, 0);
  await advance(1); assert.equal(snapshots.length, 1, 'quiet snapshot at one second');
  await timed.flush(continuous);
  for (let i = 0; i < 7; i++) { continuous.revision++; continuous.content += 'x'; timed.changed(continuous); await advance(800); }
  assert.ok(snapshots.length >= 2, 'maximum wait snapshots continuous typing');
  await timed.flush(continuous);

  // A clean save must not retire the previous journal while a queued newer
  // draft is still only in the frontend. The next snapshot is journaled first,
  // then the saved floor advances.
  {
    const events = [];
    let releaseNewer;
    const writer = new RecoveryWriter(async (command, args) => {
      events.push([command, args.revision, args.content]);
      if (command === 'recovery_write' && args.revision === 2) await new Promise(resolve => { releaseNewer = resolve; });
      return args.revision;
    }, () => {}, idleTimers);
    const doc = { documentId: 'ordering', revision: 1, content: 'first', saved: '', name: 'Ordering' };
    writer.changed(doc);
    doc.revision = 2; doc.content = 'newer'; writer.changed(doc);
    const saved = writer.saved(doc, 1);
    await settle();
    assert.deepEqual(events.map(([command, revision]) => `${command}:${revision}`),
      ['recovery_write:2'],
      'the queued newer draft is journaled before the saved floor is retired');
    releaseNewer(); await saved;
    assert.deepEqual(events.map(([command, revision]) => `${command}:${revision}`),
      ['recovery_write:2', 'recovery_saved:1']);
  }

  // The same ordering holds when the save lands while an older recovery write
  // is still in flight and newer edits arrive behind it.
  {
    const events = [];
    let releaseFirst, releaseNewer;
    const writer = new RecoveryWriter(async (command, args) => {
      events.push([command, args.revision]);
      if (command === 'recovery_write' && args.revision === 1) await new Promise(resolve => { releaseFirst = resolve; });
      if (command === 'recovery_write' && args.revision === 2) await new Promise(resolve => { releaseNewer = resolve; });
      return args.revision;
    }, () => {}, idleTimers);
    const doc = { documentId: 'in-flight', revision: 1, content: 'first', saved: '', name: 'In flight' };
    writer.changed(doc);
    const first = writer.flush(doc);
    await settle();
    doc.revision = 2; doc.content = 'newer'; writer.changed(doc);
    const saved = writer.saved(doc, 1);
    releaseFirst(); await settle();
    assert.equal(events.some(([command]) => command === 'recovery_saved'), false,
      'the in-flight first write cannot retire the floor while a newer draft is queued');
    releaseNewer(); await Promise.all([first, saved]);
    assert.deepEqual(events.map(([command, revision]) => `${command}:${revision}`),
      ['recovery_write:1', 'recovery_write:2', 'recovery_saved:1']);
  }

  // If journaling the newer draft fails, the saved floor stays put until a
  // later retry succeeds.
  {
    const events = [], notices = [];
    let releaseFirst, failNewer = true;
    const writer = new RecoveryWriter(async (command, args) => {
      events.push([command, args.revision]);
      if (command === 'recovery_write' && args.revision === 1) await new Promise(resolve => { releaseFirst = resolve; });
      if (command === 'recovery_write' && args.revision === 2 && failNewer) throw Error('disk full');
      return args.revision;
    }, (message, id, retry) => notices.push([message, id, retry]), idleTimers);
    const doc = { documentId: 'retry-order', revision: 1, content: 'first', saved: '', name: 'Retry' };
    writer.changed(doc);
    const first = writer.flush(doc);
    await settle();
    doc.revision = 2; doc.content = 'newer'; writer.changed(doc);
    const saved = writer.saved(doc, 1);
    releaseFirst(); await first; await saved;
    assert.deepEqual(events.map(([command, revision]) => `${command}:${revision}`),
      ['recovery_write:1', 'recovery_write:2'],
      'a failed newer write leaves the saved floor untouched');
    assert.deepEqual(notices.at(-1).slice(0, 2), ['disk full', 'retry-order']);
    failNewer = false;
    await notices.at(-1)[2]();
    for (let tick = 0; tick < 5 && !events.some(([command]) => command === 'recovery_saved'); tick++) await settle();
    assert.deepEqual(events.map(([command, revision]) => `${command}:${revision}`),
      ['recovery_write:1', 'recovery_write:2', 'recovery_write:2', 'recovery_saved:1'],
      'the saved floor advances only after the retried newer draft is durable');
    assert.equal(writer.protection(doc), 'recoverable');
  }

  // Concurrent clean saves share one cleanup loop. The live revision advances
  // to the later save, but its floor still waits for the newest queued draft.
  {
    const events = [];
    let releaseSaved;
    const writer = new RecoveryWriter(async (command, args) => {
      events.push([command, args.revision]);
      if (command === 'recovery_saved' && args.revision === 1) await new Promise(resolve => { releaseSaved = resolve; });
      return args.revision;
    }, () => {}, idleTimers);
    const doc = { documentId: 'concurrent', revision: 1, content: 'one', saved: 'one', name: 'Concurrent' };
    const firstSave = writer.saved(doc, 1);
    await settle();
    doc.revision = 2; doc.content = 'two'; writer.changed(doc);
    doc.revision = 3; doc.content = 'newest'; writer.changed(doc);
    const secondSave = writer.saved(doc, 2);
    releaseSaved(); await Promise.all([firstSave, secondSave]);
    const order = events.map(([command, revision]) => `${command}:${revision}`);
    assert.deepEqual(order, ['recovery_saved:1', 'recovery_write:3', 'recovery_saved:2'],
      'the later saved floor waits for the newest live draft');
  }

  // Discard retires the journal without trying to journal a pending edit that
  // arrived while the first snapshot was still in flight.
  {
    const events = [];
    let release;
    const writer = new RecoveryWriter(async (command, args) => {
      events.push([command, args.revision]);
      if (command === 'recovery_write' && args.revision === 1) await new Promise(resolve => { release = resolve; });
      if (command === 'recovery_write' && args.revision > 1) throw Error('retired writer wrote a pending draft');
      return args.revision;
    }, () => {}, idleTimers);
    const doc = { documentId: 'discard-pending', revision: 1, content: 'first', saved: '', name: 'Discard' };
    writer.changed(doc);
    const first = writer.flush(doc);
    await settle();
    doc.revision = 2; doc.content = 'newer'; writer.changed(doc);
    const discarded = writer.discard(doc);
    release(); await first; await discarded;
    assert.deepEqual(events.map(([command, revision]) => `${command}:${revision}`),
      ['recovery_write:1', 'recovery_discard:undefined']);
    doc.revision = 3; writer.changed(doc); await writer.flush(doc);
    assert.deepEqual(events.map(([command, revision]) => `${command}:${revision}`),
      ['recovery_write:1', 'recovery_discard:undefined'],
      'a retired writer cannot resurrect a pending draft');
  }
  console.log('workspace recovery ordering and deadlines passed');
})().catch(e => { console.error(e); process.exitCode = 1; });
