const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

(async () => {
  const session = await openEditor('Saved document.\n');
  const { page } = session;
  try {
    const notice = page.locator('#recovery-warning');
    const top = () => page.locator('#document-tabs').evaluate(el => el.getBoundingClientRect().top);
    const before = await top();
    await page.evaluate(async () => {
      const original = window.__TAURI__.core.invoke;
      window.draft = { documentId: 'draft', revision: 7, name: 'Test.md', snapshotTime: Date.now() };
      window.__TAURI__.core.invoke = (cmd, args) => cmd === 'recovery_list' ? [draft] : original(cmd, args);
      await reviewRecovery({ quiet: true, defer: true });
    });
    assert.equal(await top(), before, 'a draft must not push the tabs down');
    assert.match(await notice.innerText(), /1 unsaved draft/);
    await notice.getByRole('button', { name: 'Dismiss recovery notice' }).click();
    await page.evaluate(() => reviewRecovery({ quiet: true, defer: true }));
    assert.ok(await notice.isHidden());
    assert.equal(await page.evaluate(() => calls.some(c => c.command === 'recovery_discard')), false);
    await page.click('#menu-file-button');
    await page.click('#open-menu [data-app-action="recovery"]');
    await page.locator('#recovery-dialog[open]').waitFor();
    assert.equal(await page.locator('#recovery-rows label').count(), 1);
    await page.click('#recovery-not-now');
    assert.ok(await notice.isHidden());
    await page.evaluate(() => { draft.revision++; return reviewRecovery({ quiet: true, defer: true }); });
    await notice.getByRole('button', { name: 'Review' }).click();
    await page.click('#recovery-not-now');
    await page.evaluate(() => recoveryWriter.warning('Disk full', 'test'));
    assert.match(await notice.innerText(), /Disk full/);
    assert.equal(await notice.getByRole('button', { name: 'Dismiss recovery notice' }).count(), 0);
    assert.deepEqual(session.errors, []);
    console.log('PASS: recovery reminders dismiss by revision and leave drafts and errors available.');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
