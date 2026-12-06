const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

// Regression: save() always wrote status('Saving…') for the active document,
// then the new early `if (automatic) return true` path skipped every later
// status update. Background autosaves therefore left "Saving…" stuck forever.
(async () => {
  const session = await openEditor('# H\n\ntext\n', { width: 1000, height: 700 });
  const { page } = session;
  try {
    await page.evaluate(() => {
      const original = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = async (cmd, args = {}) => cmd === 'save_document'
        ? { path: current.path, name: current.name }
        : original(cmd, args);
      current.content = `${current.content}\nedited`;
    });

    const automatic = await page.evaluate(async () => {
      status('Background probe');
      const result = await save(false, false, current, true);
      return { result, status: $('app-status').textContent };
    });
    assert.equal(automatic.result, true, 'automatic save succeeds');
    assert.notEqual(automatic.status, 'Saving…', 'automatic save does not leave Saving… behind');
    assert.equal(automatic.status, 'Background probe', 'automatic save leaves the current status untouched');

    const manual = await page.evaluate(async () => {
      current.content = `${current.content}\nmanual edit`;
      const result = await save(false, false, current, false);
      return { result, status: $('app-status').textContent };
    });
    assert.equal(manual.result, true, 'manual save succeeds');
    assert.equal(manual.status, 'Saved', 'manual save still reports Saved');
    const overlap = await page.evaluate(async () => {
      const baseline = current.saved;
      if (!current.documentId) { current.documentId = 'save-overlap'; registerDocument(current); }
      const original = window.__TAURI__.core.invoke;
      let finish, started;
      const capturing = new Promise(resolve => { started = resolve; });
      window.__TAURI__.core.invoke = (cmd, args = {}) => cmd === 'save_document'
        ? new Promise(resolve => {
          finish = () => resolve({ path: current.path, name: current.name, lineEnding: 'LF' });
          started();
        })
        : original(cmd, args);
      editor.replaceContent('# Captured for disk\n');
      const saving = requestSave();
      await capturing;
      editor.replaceContent(baseline);
      const cleanRevision = current.revision;
      finish();
      await saving;
      await recoveryWriter.flush(current);
      const journal = calls.filter(call => call.command === 'recovery_write').at(-1)?.args;
      return { baseline, saved: current.saved, cleanRevision, journal, protection: recoveryWriter.protection(current) };
    });
    assert.equal(overlap.saved, '# Captured for disk\n');
    assert.equal(overlap.journal.content, overlap.baseline, 'save completion protects edits against the new disk baseline');
    assert.ok(overlap.journal.revision > overlap.cleanRevision, 'the snapshot exceeds the prior clean revision');
    assert.equal(overlap.protection, 'recoverable');

    await page.clock.install();
    await page.evaluate(() => {
      preferences.set('autoSaveFiles', true);
      const original = window.__TAURI__.core.invoke;
      window.autoAttempts = [];
      window.__TAURI__.core.invoke = (cmd, args) => {
        if (cmd !== 'save_document') return original(cmd, args);
        autoAttempts.push(args);
        if (autoAttempts.length === 1) return Promise.reject(new Error('Temporary storage error'));
        return Promise.resolve({ path: current.path, name: current.name });
      };
      editor.replaceContent('# Retry this draft\n');
    });
    await page.clock.runFor(1100);
    assert.equal(await page.evaluate(() => autoAttempts.length), 1);
    assert.equal(await page.evaluate(() => dirty()), true, 'a failed automatic write stays dirty');
    const warning = page.locator('#autosave-warning');
    assert.match(await warning.innerText(), /test\.md.*Temporary storage error/);
    await page.evaluate(() => { void requestClose(); });
    await page.locator('#confirm-dialog[open]').waitFor();
    await page.clock.runFor(5000);
    assert.equal(await page.evaluate(() => autoAttempts.length), 1, 'autosave waits for window close review');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.waitForFunction(() => !busy);
    await page.clock.runFor(5000);
    assert.deepEqual(await page.evaluate(() => autoAttempts.map(attempt => attempt.content)), [
      '# Retry this draft\n', '# Retry this draft\n'
    ], 'a transient write failure retries without another edit');
    assert.equal(await page.evaluate(() => dirty()), false);
    assert.equal(await warning.isHidden(), true, 'a successful retry clears its warning');

    await page.evaluate(async () => {
      window.failedOwner = current;
      window.copyWrites = [];
      window.conflictWrites = [];
      window.allowConflictSave = false;
      const original = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = (cmd, args) => {
        if (cmd === 'open_document' && args.path === '/tmp/other.md') {
          return Promise.resolve({ documentId: 'other-doc', path: args.path, name: 'other.md', content: '# Other\n' });
        }
        if (cmd === 'duplicate_document') {
          copyWrites.push(args);
          return Promise.resolve('/tmp/copy.md');
        }
        if (cmd !== 'save_document') return original(cmd, args);
        conflictWrites.push(args);
        if (args.saveAs) return Promise.resolve(null);
        if (!allowConflictSave) return Promise.reject({ code: 'file_changed', message: 'Changed on disk' });
        return Promise.resolve({ path: failedOwner.path, name: failedOwner.name });
      };
      editor.replaceContent('# Background draft\n');
      await requestOpen('/tmp/other.md');
    });
    await page.clock.runFor(1100);
    assert.match(await warning.innerText(), /paused.*test\.md.*Changed on disk/);
    await page.clock.runFor(20000);
    assert.equal(await page.evaluate(() => conflictWrites.length), 1, 'a conflict does not retry automatically');
    await warning.getByRole('button', { name: 'Save a copy… for /tmp/test.md' }).click();
    assert.deepEqual(await page.evaluate(() => copyWrites), [
      { documentId: await page.evaluate(() => failedOwner.documentId), content: '# Background draft\n' }
    ]);
    assert.equal(await page.evaluate(() => current.path), '/tmp/other.md', 'copy does not switch away from the active tab');
    assert.equal(await page.evaluate(() => documentIsDirty(failedOwner)), true, 'copy does not mark the original saved');
    assert.equal(await warning.isVisible(), true);

    await warning.getByRole('button', { name: 'Retry for /tmp/test.md' }).click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(await warning.isVisible(), true, 'canceling conflict review leaves the warning actionable');
    await page.evaluate(() => save(true, false, failedOwner));
    assert.equal(await warning.isVisible(), true, 'canceling Save as leaves the original warning');
    await page.evaluate(() => { allowConflictSave = true; });
    await warning.getByRole('button', { name: 'Retry for /tmp/test.md' }).click();
    await warning.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => documentIsDirty(failedOwner)), false);
    assert.deepEqual(session.errors, []);
    console.log('PASS: automatic saves stay silent, retry transient failures, and keep background conflicts actionable');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
