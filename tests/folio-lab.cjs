const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');
(async () => {
  const session = await openEditor('# Test\n\nA paragraph for reading.\n\nAnother paragraph for reading.\n');
  const { page } = session;
  try {
    await page.locator('#document-more-button').click();
    await page.locator('#document-more-menu').getByRole('menuitem', { name: 'Spelt Lab' }).click({ timeout: 3000 });
    assert.equal(await page.locator('#lab-dialog').evaluate(el => el.open), true);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+Shift+p');
    await page.locator('#command-search').fill('Spelt Lab');
    await page.locator('#command-dialog').getByText('Spelt Lab…', { exact: true }).click();
    await page.waitForFunction(() => document.getElementById('lab-dialog').open);
    await page.keyboard.press('Escape');
    await page.locator('#menu-view-button').click();
    await page.getByRole('menuitem', { name: 'Spelt Lab' }).click();
    assert.equal(await page.getByRole('dialog', { name: 'Spelt Lab' }).count(), 1);
    const beforeShortcut = await page.evaluate(() => ({ name: current.name, active: current.active, tabs: document.querySelectorAll('[role=tab]').length }));
    await page.keyboard.press('Control+n');
    await page.waitForTimeout(200);
    assert.deepEqual(await page.evaluate(() => ({ name: current.name, active: current.active, tabs: document.querySelectorAll('[role=tab]').length })), beforeShortcut, 'global shortcuts do not run behind Spelt Lab');
    const search = page.getByRole('searchbox', { name: 'Search Spelt Lab' });
    await search.fill('reading');
    assert.equal(await page.getByRole('heading', { name: 'Retro Terminal' }).isVisible(), false);
    assert.equal(await page.getByRole('heading', { name: 'Reading Guide' }).isVisible(), true);
    await search.fill('no matching extra');
    assert.equal(await page.getByText('No extras found').isVisible(), true);
    await search.fill('');
    await page.setViewportSize({ width: 420, height: 650 });
    assert.equal(await page.locator('#lab-dialog').evaluate(el => el.scrollWidth <= el.clientWidth), true, 'gallery fits a narrow window');
    assert.equal(await page.getByRole('button', { name: 'Use Retro Terminal' }).isVisible(), true);
    await page.setViewportSize({ width: 1180, height: 900 });
    if (process.env.LAB_SCREENSHOT) await page.screenshot({ path: process.env.LAB_SCREENSHOT });
    await page.getByRole('button', { name: 'Use Retro Terminal' }).click();
    assert.equal(await page.locator('html').evaluate(el => el.hasAttribute('data-retro-terminal')), true);
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'system');
    assert.match(await page.locator('#preview').evaluate(el => getComputedStyle(el).fontFamily), /JetBrains Mono/);
    assert.match(await page.locator('#menu-view-button').evaluate(el => getComputedStyle(el).fontFamily), /JetBrains Mono/);
    await page.getByRole('button', { name: 'Enable Reading Guide' }).click();
    assert.equal(await page.locator('body').evaluate(el => el.classList.contains('lab-reading-guide')), true);
    await page.keyboard.press('Escape');
    await page.evaluate(() => setDocumentMode('reading'));
    if (process.env.LAB_THEME_SCREENSHOT) await page.screenshot({ path: process.env.LAB_THEME_SCREENSHOT });
    const guide = page.getByRole('toolbar', { name: 'Reading Guide' });
    await guide.waitFor({ state: 'visible', timeout: 3000 });
    await page.waitForFunction(() => document.getElementById('reading-guide-position').textContent.includes('1 of 2'));
    await page.getByRole('button', { name: 'Next paragraph' }).click();
    await page.waitForFunction(() => document.getElementById('reading-guide-position').textContent.includes('2 of 2'));
    assert.equal(await page.getByRole('button', { name: 'Next paragraph' }).isDisabled(), true);
    await page.getByRole('button', { name: 'Previous paragraph' }).click();
    await page.waitForFunction(() => document.getElementById('reading-guide-position').textContent.includes('1 of 2'));
    assert.equal(await page.locator('#reading-guide-marker').isVisible(), true);
    await page.locator('#reader-scroll').focus();
    await page.keyboard.press('ArrowDown');
    await page.waitForFunction(() => document.getElementById('reading-guide-position').textContent.includes('2 of 2'), null, { timeout: 3000 });
    await page.keyboard.press('ArrowUp');
    await page.waitForFunction(() => document.getElementById('reading-guide-position').textContent.includes('1 of 2'), null, { timeout: 3000 });
    await page.evaluate(() => setDocumentMode('edit'));
    assert.equal(await guide.isVisible(), false);
    await page.evaluate(() => setDocumentMode('reading'));
    await page.reload();
    await page.waitForFunction(() => document.body.classList.contains('lab-reading-guide'));
    assert.equal(await page.locator('html').evaluate(el => el.hasAttribute('data-retro-terminal')), true);
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'system');
    await page.locator('#menu-view-button').click();
    await page.getByRole('menuitem', { name: 'Spelt Lab' }).click();
    await page.getByRole('button', { name: 'Disable Reading Guide' }).click();
    assert.equal(await page.locator('body').evaluate(el => el.classList.contains('lab-reading-guide')), false);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#lab-dialog').evaluate(el => el.open), false);
    await page.evaluate(() => applyTheme('paper'));
    const retroPaper = await page.evaluate(() => ({
      theme: document.documentElement.getAttribute('data-theme'),
      retro: document.documentElement.hasAttribute('data-retro-terminal'),
      bg: getComputedStyle(document.documentElement).backgroundColor,
      scanlines: getComputedStyle(document.documentElement, '::after').content,
      font: getComputedStyle(document.getElementById('menu-view-button')).fontFamily,
      buttonRadius: getComputedStyle(document.querySelector('.button')).borderRadius
    }));
    assert.equal(retroPaper.theme, 'paper');
    assert.equal(retroPaper.retro, true);
    assert.equal(retroPaper.bg, 'rgb(250, 250, 250)', 'switching to Paper applies Paper palette even while Retro Terminal is active');
    assert.equal(retroPaper.scanlines, 'none', 'non-System themes omit CRT scanlines');
    assert.match(retroPaper.font, /JetBrains Mono/, 'Retro Terminal keeps monospaced TUI typography on other themes');
    assert.equal(retroPaper.buttonRadius, '0px', 'Retro Terminal keeps sharp TUI geometry on other themes');
    await page.evaluate(() => setLabExtension('retro-terminal', false));
    assert.equal(await page.locator('html').evaluate(el => el.hasAttribute('data-retro-terminal')), false);
    assert.doesNotMatch(await page.locator('#menu-view-button').evaluate(el => getComputedStyle(el).fontFamily), /JetBrains Mono/, 'disabling Retro Terminal restores normal interface typography');
  } finally { await session.close(); }
  const longSession = await openEditor('# Long document\n\n' + Array.from({ length: 45 }, (_, i) => `Paragraph ${i + 1} with enough text to read.`).join('\n\n'));
  try {
    const page = longSession.page;
    await page.evaluate(() => { setLabExtension('reading-guide', true); setDocumentMode('reading'); });
    await page.waitForFunction(() => document.getElementById('reading-guide-position').textContent.includes('of 45'));
    await page.locator('#reader-scroll').evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.waitForFunction(() => parseInt(document.getElementById('reading-guide-position').textContent, 10) > 20);
    assert.equal(await page.locator('#reading-guide-marker').isVisible(), true);
  } finally { await longSession.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
