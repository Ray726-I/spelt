const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');
const { DocumentSessionRegistry } = require('../ui/document-sessions.js');

// Unit tests for DocumentSessionRegistry session-generation and timer ownership.
{
  let nextTimer = 0;
  const scheduled = new Map();
  const timers = {
    setTimeout(fn) { const id = ++nextTimer; scheduled.set(id, fn); return id; },
    clearTimeout(id) { scheduled.delete(id); }
  };
  const registry = new DocumentSessionRegistry(timers);
  const first = { documentId: 'doc-1', path: '/a.md', content: 'draft', saved: 'disk', active: true };
  registry.register(first);
  assert.equal(registry.generationOf(first), 1);
  assert.equal(registry.isLive(first, 1), true);

  let saveCalls = 0;
  registry.scheduleAutoSave(first, {
    delay: 1000,
    canSchedule: () => true,
    canRun: () => true,
    runSave: () => { saveCalls++; return true; }
  });
  assert.equal(scheduled.size, 1);

  // Reloading replaces the JS object for the same documentId and advances generation.
  const reloaded = { documentId: 'doc-1', path: '/a.md', content: 'external', saved: 'external', active: true };
  registry.register(reloaded);
  assert.equal(scheduled.size, 0, 'reload cancels the armed autosave timer');
  assert.equal(registry.isLive(first), false);
  assert.equal(registry.isLive(first, 1), false);
  assert.equal(registry.isLive(reloaded, 2), true);

  // Even a stale queued save bound to the old generation is dropped before running.
  const staleResult = registry.enqueueSave(first, () => { saveCalls++; return true; }, { expectedGeneration: 1 });
  assert.equal(saveCalls, 0);
  void staleResult.then(value => assert.equal(value, false));
}

(async () => {
  // End-to-end Finding 1 reproduction:
  // Enable autosave -> edit file -> simulate external disk change -> Reload -> Discard
  // before the 1s autosave timer fires -> verify zero save_document calls occur.
  const session = await openEditor('# Initial\n\nOriginal body\n', { width: 1000, height: 700 });
  const { page } = session;
  try {
    await page.clock.install();
    await page.evaluate(() => {
      preferences.set('autoSaveFiles', true);
      if (!current.documentId) {
        current.documentId = 'reload-race-doc';
        registerDocument(current);
      }
      window.externalContent = '# External\n\nUpdated on disk\n';
      const original = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = async (cmd, args = {}) => {
        if (cmd === 'open_document' && !window.openGates.has(args.path)) {
          calls.push({ command: cmd, args });
          return {
            documentId: current.documentId,
            path: args.path,
            name: 'test.md',
            content: window.externalContent,
            lineEnding: 'LF',
            writable: true,
            revision: 0
          };
        }
        if (cmd === 'save_document') {
          calls.push({ command: cmd, args });
          return { path: current.path, name: current.name, lineEnding: 'LF' };
        }
        if (cmd === 'document_changed') return true;
        return original(cmd, args);
      };
    });

    // Edit the document (arms the 1000ms autosave timer) and immediately raise disk banner.
    await page.evaluate(() => {
      editor.replaceContent('# Discarded draft\n\nShould never overwrite disk\n');
      $('disk-banner').hidden = false;
      syncDocumentChrome();
      calls.length = 0;
    });

    // Click Reload -> Discard before the 1s autosave timer fires.
    await page.click('#reload');
    await page.waitForSelector('#confirm-dialog[open]');
    await page.getByRole('button', { name: 'Discard', exact: true }).click();
    await page.waitForFunction(() => current.content === window.externalContent && !$('confirm-dialog').open);

    // Wait past the 1000ms autosave window to ensure no stale timer fires or reschedules.
    await page.clock.runFor(1300);

    const outcome = await page.evaluate(() => ({
      content: current.content,
      saved: current.saved,
      saveCalls: calls.filter(c => c.command === 'save_document').length
    }));
    assert.equal(outcome.saveCalls, 0, 'autosave must not write back a draft discarded by Reload');
    assert.equal(outcome.content, '# External\n\nUpdated on disk\n');
    assert.equal(outcome.saved, '# External\n\nUpdated on disk\n');

    // Second scenario: an autosave timer fires while transitionLocked is true during
    // a held Reload, then Reload finishes. The deferred timer must not reschedule or write.
    await page.evaluate(() => {
      calls.length = 0;
      holdOpen('/tmp/test.md', '# Second external\n');
      editor.replaceContent('# Second discarded draft\n');
      $('disk-banner').hidden = false;
      syncDocumentChrome();
    });
    await page.click('#reload');
    await page.waitForSelector('#confirm-dialog[open]');
    await page.getByRole('button', { name: 'Discard', exact: true }).click();
    await page.waitForFunction(() => Boolean(openGateState('/tmp/test.md')?.pending));
    // Hold open long enough for the 1000ms window to pass if anything were still armed.
    await page.clock.runFor(1150);
    await page.evaluate(() => releaseOpen('/tmp/test.md'));
    await page.waitForFunction(() => current.content === '# Second external\n');
    await page.clock.runFor(1150);

    const lockedOutcome = await page.evaluate(() => ({
      content: current.content,
      saveCalls: calls.filter(c => c.command === 'save_document').length
    }));
    assert.equal(lockedOutcome.saveCalls, 0, 'deferred autosave must not survive a held Reload');
    assert.equal(lockedOutcome.content, '# Second external\n');

    assert.deepEqual(session.errors, []);
    console.log('PASS: Reload -> Discard cancels and invalidates stale autosave timers');
  } finally {
    await session.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
