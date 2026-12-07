const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');
(async () => {
  const session = await openEditor('# Test\n\nFirst paragraph.\n\nSecond paragraph.\n\n```js\nconst crt = true;\n```\n', undefined, { reading: true });
  const { page } = session;
  try {
    assert.equal(await page.locator('#reading-guide-toolbar').count(), 0, 'disabled guide mounts no controls');
    assert.equal(await page.evaluate(() => availableThemes().some(theme => theme.id === 'retro-terminal')), false);
    assert.equal(await page.locator('#preference-theme option[value="retro-terminal"]').count(), 0);

    await page.evaluate(() => applyTheme('nord'));
    await page.locator('#menu-view-button').click();
    await page.locator('#application-view-menu').getByRole('menuitem', { name: 'Spelt Lab' }).click();
    await page.getByRole('button', { name: 'Use Retro Terminal' }).click();

    // Retro Terminal is never added as a theme option; it shapes the active Nord theme.
    assert.equal(await page.evaluate(() => availableThemes().some(theme => theme.id === 'retro-terminal')), false);
    assert.equal(await page.locator('#preference-theme option[value="retro-terminal"]').count(), 0);
    await page.waitForFunction(() => getComputedStyle(document.getElementById('menu-view-button')).fontFamily.includes('JetBrains Mono'));
    const retroNord = await page.evaluate(() => ({
      retro: document.documentElement.hasAttribute('data-retro-terminal'),
      theme: document.documentElement.getAttribute('data-theme'),
      snapshot: exportThemeSnapshot(),
      vignette: getComputedStyle(document.documentElement, '::before').content,
      scanlines: getComputedStyle(document.documentElement, '::after').content,
      bodyShadow: getComputedStyle(document.body).textShadow,
      preRadius: getComputedStyle(document.querySelector('.markdown pre')).borderRadius,
      buttonRadius: getComputedStyle(document.querySelector('.button')).borderRadius,
      font: getComputedStyle(document.getElementById('menu-view-button')).fontFamily
    }));
    assert.equal(retroNord.retro, true, 'enabling Retro Terminal sets data-retro-terminal');
    assert.equal(retroNord.theme, 'nord', 'enabling Retro Terminal preserves selected Nord theme');
    assert.equal(retroNord.snapshot.palette.background, '#2e3440', 'Nord background stays active under Retro Terminal');
    assert.equal(retroNord.vignette, 'none', 'non-System themes omit CRT vignette');
    assert.equal(retroNord.scanlines, 'none', 'non-System themes omit CRT scanlines');
    assert.equal(retroNord.bodyShadow, 'none', 'non-System themes omit phosphor text-shadow');
    assert.equal(retroNord.preRadius, '0px', 'Retro Terminal gives code blocks sharp 0px geometry on Nord');
    assert.equal(retroNord.buttonRadius, '0px', 'Retro Terminal gives buttons sharp 0px geometry on Nord');
    assert.match(retroNord.font, /JetBrains Mono/);

    await page.evaluate(() => {
      window.labObserverCounts = { created: 0, disconnected: 0 };
      for (const name of ['MutationObserver', 'ResizeObserver']) {
        const Original = window[name];
        window[name] = class extends Original {
          constructor(callback) { super(callback); window.labObserverCounts.created++; }
          disconnect() { window.labObserverCounts.disconnected++; return super.disconnect(); }
        };
      }
    });
    await page.getByRole('button', { name: 'Enable Reading Guide' }).click();
    await page.keyboard.press('Escape');
    await page.evaluate(() => setDocumentMode('reading'));
    await page.waitForFunction(() => document.getElementById('reading-guide-position')?.textContent.includes('1 of 2'));
    const guideLayout = await page.locator('#reading-guide-toolbar').evaluate(el => {
      const toolbar = el.getBoundingClientRect(), body = el.closest('.document-body').getBoundingClientRect();
      return { parent: el.parentElement?.className, width: Math.round(toolbar.width), bodyWidth: Math.round(body.width) };
    });
    assert.equal(guideLayout.parent, 'document-body', 'guide toolbar sits above the pane layout, not inside it');
    assert.ok(Math.abs(guideLayout.width - guideLayout.bodyWidth) < 2, 'guide toolbar spans the document body');
    await page.locator('#menu-view-button').click();
    await page.locator('#application-view-menu').getByRole('menuitem', { name: 'Spelt Lab' }).click();
    await page.getByRole('button', { name: 'Disable Reading Guide' }).click();
    assert.equal(await page.locator('#reading-guide-toolbar').count(), 0, 'disabling removes guide controls');
    assert.equal(await page.locator('#reading-guide-marker').count(), 0, 'disabling removes marker');
    assert.deepEqual(await page.evaluate(() => window.labObserverCounts), { created: 5, disconnected: 5 }, 'disabling disconnects extension observers');
    assert.equal(await page.evaluate(() => {
      const event = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
      return $('reader-scroll').dispatchEvent(event);
    }), true, 'disabled guide no longer handles arrow keys');

    await page.getByRole('button', { name: 'Disable Retro Terminal' }).click();
    assert.equal(await page.locator('html').evaluate(el => el.hasAttribute('data-retro-terminal')), false);
    assert.equal(await page.locator('#lab-retro-style').count(), 0, 'disabling removes retro-terminal.css');
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'nord', 'disabling keeps the active theme');
    assert.equal(await page.evaluate(() => availableThemes().some(theme => theme.id === 'retro-terminal')), false);
    assert.equal(await page.locator('#preference-theme option[value="retro-terminal"]').count(), 0);
    const revertedNord = await page.evaluate(() => ({
      preRadius: getComputedStyle(document.querySelector('.markdown pre')).borderRadius,
      buttonRadius: getComputedStyle(document.querySelector('.button')).borderRadius,
      font: getComputedStyle(document.getElementById('menu-view-button')).fontFamily
    }));
    assert.notEqual(revertedNord.preRadius, '0px', 'disabling Retro Terminal restores normal code block radius');
    assert.notEqual(revertedNord.buttonRadius, '0px', 'disabling Retro Terminal restores normal button radius');
    assert.doesNotMatch(revertedNord.font, /JetBrains Mono/, 'disabling Retro Terminal restores normal UI font');

    await page.reload();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'nord');
    assert.equal(await page.locator('html').evaluate(el => el.hasAttribute('data-retro-terminal')), false);
    assert.equal(await page.locator('#reading-guide-toolbar').count(), 0);
    assert.equal(await page.evaluate(() => availableThemes().some(theme => theme.id === 'retro-terminal')), false);

    await page.locator('#menu-view-button').click();
    await page.locator('#application-view-menu').getByRole('menuitem', { name: 'Spelt Lab' }).click();
    await page.getByRole('button', { name: 'Enable Reading Guide' }).click();
    await page.keyboard.press('Escape');
    await page.evaluate(() => setDocumentMode('reading'));
    await page.waitForFunction(() => document.getElementById('reading-guide-position')?.textContent.includes('1 of 2'));
    await page.locator('#reader-scroll').focus();
    await page.keyboard.press('ArrowDown');
    await page.waitForFunction(() => document.getElementById('reading-guide-position').textContent.includes('2 of 2'));

    // Legacy upgrade migration: folio.theme === 'retro-terminal' maps to Retro Terminal ON + System theme.
    await page.evaluate(() => { localStorage.setItem('folio.theme', JSON.stringify('retro-terminal')); localStorage.removeItem('folio.labRetroEnabled'); });
    await page.reload();
    await page.waitForFunction(() => document.documentElement.hasAttribute('data-retro-terminal') && document.documentElement.dataset.theme === 'system');
    assert.equal(await page.evaluate(() => availableThemes().some(theme => theme.id === 'retro-terminal')), false, 'Retro Terminal stays a Lab mode rather than a theme option');
    assert.equal(await page.locator('#preference-theme option[value="retro-terminal"]').count(), 0);
    await page.waitForFunction(() => getComputedStyle(document.getElementById('menu-view-button')).fontFamily.includes('JetBrains Mono'));
    const cascadeOrder = await page.evaluate(() => {
      const links = [...document.head.querySelectorAll('link[rel="stylesheet"]')];
      const baseIndex = links.findIndex(link => link.getAttribute('href') === 'styles.css');
      const retroIndex = links.findIndex(link => link.id === 'lab-retro-style');
      return { baseIndex, retroIndex };
    });
    assert.ok(cascadeOrder.baseIndex >= 0 && cascadeOrder.retroIndex > cascadeOrder.baseIndex, 'retro-terminal.css stays ordered after styles.css on reload');

    const retroSystem = await page.evaluate(() => {
      const snapshot = exportThemeSnapshot();
      return {
        palette: snapshot.palette,
        fgContrast: colorContrast(snapshot.palette.foreground, snapshot.palette.background),
        mutedContrast: colorContrast(snapshot.palette.muted, snapshot.palette.background),
        vignette: getComputedStyle(document.documentElement, '::before').content,
        scanlines: getComputedStyle(document.documentElement, '::after').content,
        bodyShadow: getComputedStyle(document.body).textShadow,
        preRadius: getComputedStyle(document.querySelector('.markdown pre')).borderRadius,
        buttonRadius: getComputedStyle(document.querySelector('.button')).borderRadius
      };
    });
    assert.equal(retroSystem.palette.background, '#060e08', 'Retro Terminal + System keeps deep CRT phosphor background');
    assert.equal(retroSystem.palette.foreground, '#82f49b', 'Retro Terminal + System keeps P31 phosphor green foreground');
    assert.equal(Object.keys(retroSystem.palette).length, 14, 'every theme snapshot palette token resolves cleanly');
    for (const [key, value] of Object.entries(retroSystem.palette)) {
      assert.match(value, /^#[0-9a-f]{6}$/i, `exported ${key} color is a solid hex value`);
    }
    assert.ok(retroSystem.fgContrast >= 7, `foreground contrast (${retroSystem.fgContrast}) meets 7:1`);
    assert.ok(retroSystem.mutedContrast >= 4.5, `muted contrast (${retroSystem.mutedContrast}) meets 4.5:1`);
    assert.notEqual(retroSystem.vignette, 'none', 'Retro Terminal + System renders CRT vignette');
    assert.notEqual(retroSystem.scanlines, 'none', 'Retro Terminal + System renders CRT scanlines');
    assert.notEqual(retroSystem.bodyShadow, 'none', 'Retro Terminal + System renders phosphor text bloom');
    assert.equal(retroSystem.preRadius, '0px', 'Retro Terminal gives code blocks sharp 0px geometry');
    assert.equal(retroSystem.buttonRadius, '0px', 'Retro Terminal gives buttons sharp 0px geometry');

    // Switching to Paper keeps sharp geometry & monospace without CRT green/scanlines/glow.
    await page.evaluate(() => applyTheme('paper'));
    const retroPaper = await page.evaluate(() => ({
      theme: document.documentElement.getAttribute('data-theme'),
      retro: document.documentElement.hasAttribute('data-retro-terminal'),
      palette: exportThemeSnapshot().palette,
      vignette: getComputedStyle(document.documentElement, '::before').content,
      scanlines: getComputedStyle(document.documentElement, '::after').content,
      bodyShadow: getComputedStyle(document.body).textShadow,
      preRadius: getComputedStyle(document.querySelector('.markdown pre')).borderRadius,
      buttonRadius: getComputedStyle(document.querySelector('.button')).borderRadius
    }));
    assert.equal(retroPaper.theme, 'paper');
    assert.equal(retroPaper.retro, true);
    assert.equal(retroPaper.palette.background, '#fafafa', 'Paper palette applies cleanly while Retro Terminal is active');
    assert.equal(retroPaper.vignette, 'none', 'Paper under Retro Terminal has no CRT vignette');
    assert.equal(retroPaper.scanlines, 'none', 'Paper under Retro Terminal has no CRT scanlines');
    assert.equal(retroPaper.bodyShadow, 'none', 'Paper under Retro Terminal has no phosphor text-shadow');
    assert.equal(retroPaper.preRadius, '0px', 'Paper under Retro Terminal keeps 0px code block radius');
    assert.equal(retroPaper.buttonRadius, '0px', 'Paper under Retro Terminal keeps 0px button radius');

    // Disabling Retro Terminal on Paper restores normal rounded geometry.
    await page.evaluate(() => setLabExtension('retro-terminal', false));
    const plainPaper = await page.evaluate(() => ({
      preRadius: getComputedStyle(document.querySelector('.markdown pre')).borderRadius,
      buttonRadius: getComputedStyle(document.querySelector('.button')).borderRadius
    }));
    assert.notEqual(plainPaper.preRadius, '0px', 'disabling restores normal code block radius');
    assert.notEqual(plainPaper.buttonRadius, '0px', 'disabling restores normal button radius');

    // data-theme-pending="omarchy" prevents CRT System flash while awaiting native palette.
    await page.evaluate(() => {
      applyTheme('system');
      setLabExtension('retro-terminal', true);
      document.documentElement.setAttribute('data-theme-pending', 'omarchy');
    });
    const pendingOmarchy = await page.evaluate(() => ({
      bg: cssVarColor('--bg'),
      scanlines: getComputedStyle(document.documentElement, '::after').content
    }));
    assert.notEqual(pendingOmarchy.bg, '#060e08', 'pending Omarchy theme does not flash CRT green palette');
    assert.equal(pendingOmarchy.scanlines, 'none', 'pending Omarchy theme does not flash CRT scanlines');
    await page.evaluate(() => document.documentElement.removeAttribute('data-theme-pending'));

    assert.deepEqual(session.errors, []);
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
