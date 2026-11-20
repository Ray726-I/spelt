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
    assert.deepEqual(session.errors, []);
    console.log('PASS: automatic saves stay silent; manual saves still report Saved');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
