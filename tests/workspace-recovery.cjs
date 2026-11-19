const assert = require('node:assert/strict');
const { RecoveryWriter } = require('../ui/recovery.js');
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
  console.log('workspace recovery ordering and deadlines passed');
})().catch(e => { console.error(e); process.exitCode = 1; });
