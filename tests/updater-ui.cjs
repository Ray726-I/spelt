const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function launchUpdaterPage(options = {}) {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH,
    headless: true,
    args: ['--no-sandbox']
  });
  const context = await browser.newContext({ viewport: { width: 1120, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));

  await page.addInitScript(cfg => {
    window.__SPELT_UPDATE_DELAY_MS = 20;
    window.nativeCalls = [];
    window.nativeEvents = {};
    window.__updateConfig = cfg;
    window.__releaseDownload = null;

    window.__TAURI__ = {
      core: {
        invoke: async (command, args = {}) => {
          window.nativeCalls.push({ command, args });
          switch (command) {
            case 'bootstrap':
              return {
                paths: [],
                platform: cfg.platform,
                windowLabel: 'main',
                version: cfg.currentVersion,
                installKind: cfg.installKind,
                canSelfUpdate: cfg.canSelfUpdate,
                theme: null
              };
            case 'check_for_update':
              return {
                available: cfg.available,
                currentVersion: cfg.currentVersion,
                version: cfg.available ? cfg.nextVersion : null,
                notes: cfg.available ? 'New release notes' : null,
                canSelfUpdate: cfg.canSelfUpdate,
                installKind: cfg.installKind,
                releaseUrl: 'https://github.com/Ray726-I/spelt/releases',
                downloaded: false
              };
            case 'download_update':
              if (cfg.holdDownload) {
                await new Promise(resolve => { window.__releaseDownload = resolve; });
              }
              return cfg.nextVersion;
            case 'install_update':
              return cfg.installResult;
            case 'render_markdown':
              return { html: '<h1 id="heading-1">Sample</h1><p>Body text.</p>', blocks: [] };
            case 'document_changed':
              return false;
            case 'open_link':
              return null;
            default:
              return null;
          }
        }
      },
      event: {
        listen: async (name, callback) => {
          window.nativeEvents[name] = callback;
          return () => {};
        }
      },
      webview: {
        getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} })
      }
    };
  }, {
    platform: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux',
    currentVersion: '0.1.0',
    nextVersion: '0.2.0',
    installKind: options.installKind ?? 'appimage',
    canSelfUpdate: options.canSelfUpdate ?? true,
    available: options.available ?? true,
    holdDownload: options.holdDownload ?? false,
    installResult: options.installResult ?? false
  });

  await page.goto(pathToFileURL(path.resolve('ui/index.html')).href, { waitUntil: 'domcontentloaded' });
  return { browser, page, errors };
}

(async () => {
  // 1-7: Self-updating install flow, cross dismissal, reopen persistence, one-click update & restart, Settings toggle & manual check.
  {
    const { browser, page, errors } = await launchUpdaterPage({
      installKind: 'appimage',
      canSelfUpdate: true,
      holdDownload: true,
      installResult: false
    });
    try {
      const banner = page.locator('#update-banner');
      await banner.waitFor({ state: 'visible' });

      const initial = await page.evaluate(() => {
        const workspace = document.getElementById('workspace');
        const bannerEl = document.getElementById('update-banner');
        const welcomeEl = document.getElementById('welcome');
        return {
          isFirstChild: workspace.firstElementChild === bannerEl,
          bannerTop: Math.round(bannerEl.getBoundingClientRect().top),
          welcomeTop: Math.round(welcomeEl.getBoundingClientRect().top),
          text: bannerEl.textContent
        };
      });
      assert.equal(initial.isFirstChild, true, '#update-banner is the first child of #workspace');
      assert.ok(initial.bannerTop < initial.welcomeTop, '#update-banner renders above #welcome');
      assert.match(initial.text, /Spelt 0\.2\.0 is available\./);
      assert.equal(await banner.getByRole('button', { name: 'Update & restart' }).isVisible(), true);
      assert.equal(await banner.getByRole('button', { name: 'Dismiss update notice' }).isVisible(), true);

      // Opening a document keeps the update banner above #document-tabs.
      await page.evaluate(() => newDocument());
      await page.waitForFunction(() => !document.getElementById('document-tabs').hidden);
      const docOrder = await page.evaluate(() => {
        const bannerEl = document.getElementById('update-banner');
        const tabsEl = document.getElementById('document-tabs');
        return {
          visible: !bannerEl.hidden,
          bannerTop: Math.round(bannerEl.getBoundingClientRect().top),
          tabsTop: Math.round(tabsEl.getBoundingClientRect().top)
        };
      });
      assert.equal(docOrder.visible, true, '#update-banner stays visible with an open document');
      assert.ok(docOrder.bannerTop < docOrder.tabsTop, '#update-banner renders above #document-tabs');

      // 2. Clicking the cross dismisses for this session without disabling future update notices.
      await banner.getByRole('button', { name: 'Dismiss update notice' }).click();
      assert.equal(await banner.isHidden(), true, 'cross dismiss hides #update-banner');
      assert.equal(await page.evaluate(() => localStorage.getItem('folio.autoCheckUpdates')), null, 'cross dismiss does not persist opt-out');

      // 3. Reopening the app (reload) checks again and shows the banner again.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await banner.waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => window.nativeCalls.filter(c => c.command === 'check_for_update').length), 1);
      assert.match(await banner.textContent(), /Spelt 0\.2\.0 is available\./);

      // 4. One-click Update & restart downloads with progress and invokes install_update.
      await banner.getByRole('button', { name: 'Update & restart' }).click();
      await page.waitForFunction(() => window.nativeCalls.some(c => c.command === 'download_update'));
      await page.evaluate(() => window.nativeEvents['update-download-progress']({ payload: { downloaded: 50, total: 100 } }));
      await page.waitForFunction(() => document.getElementById('update-banner').textContent.includes('(50%)'));
      assert.equal(await banner.getByRole('button', { name: 'Downloading…' }).isDisabled(), true);

      await page.evaluate(() => window.__releaseDownload());
      await page.waitForFunction(() => window.nativeCalls.some(c => c.command === 'install_update'));
      // install_update returned false -> ready state stays visible with Restart to update.
      await page.waitForFunction(() => document.getElementById('update-banner').textContent.includes('ready to install'));
      assert.equal(await banner.getByRole('button', { name: 'Restart to update' }).isVisible(), true);

      // 5. Settings -> Workspace -> unchecking Show update notifications hides banner permanently.
      await page.locator('#welcome-settings').click().catch(async () => {
        await page.locator('#view-menu-button').click();
      });
      await page.waitForFunction(() => !document.getElementById('view-menu').hidden);
      await page.getByRole('button', { name: 'Workspace', exact: true }).click();
      const autoUpdates = page.locator('#preference-auto-updates');
      assert.equal(await autoUpdates.isChecked(), true, 'Show update notifications defaults on');
      await autoUpdates.uncheck();
      assert.equal(await page.evaluate(() => localStorage.getItem('folio.autoCheckUpdates')), 'false');
      assert.equal(await banner.isHidden(), true, 'turning off update notifications hides #update-banner immediately');

      // 6. Reloading with autoCheckUpdates=false does not call check_for_update and keeps banner hidden.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(120);
      assert.equal(await page.evaluate(() => window.nativeCalls.filter(c => c.command === 'check_for_update').length), 0, 'startup check is skipped when permanently disabled');
      assert.equal(await banner.isHidden(), true, 'banner remains hidden on reopen when disabled');

      // 7. Manual "Check for updates…" in Settings -> Workspace still works and shows the banner.
      await page.locator('#welcome-settings').click();
      await page.waitForFunction(() => !document.getElementById('view-menu').hidden);
      await page.getByRole('button', { name: 'Workspace', exact: true }).click();
      await page.locator('#settings-check-updates').click();
      await banner.waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => window.nativeCalls.filter(c => c.command === 'check_for_update').length), 1, 'manual check invokes check_for_update');
      assert.match(await banner.textContent(), /Spelt 0\.2\.0 is available\./);

      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  }

  // 8. Non-self-updating install (e.g. .deb) shows Open GitHub Releases + dismiss cross.
  {
    const { browser, page, errors } = await launchUpdaterPage({
      installKind: 'deb',
      canSelfUpdate: false
    });
    try {
      const banner = page.locator('#update-banner');
      await banner.waitFor({ state: 'visible' });
      assert.match(await banner.textContent(), /Spelt 0\.2\.0 is available on GitHub Releases\./);
      assert.equal(await banner.getByRole('button', { name: 'Open GitHub Releases' }).isVisible(), true);
      assert.equal(await banner.getByRole('button', { name: 'Dismiss update notice' }).isVisible(), true);
      await banner.getByRole('button', { name: 'Open GitHub Releases' }).click();
      await page.waitForFunction(() => window.nativeCalls.some(c => c.command === 'open_link'));
      await banner.getByRole('button', { name: 'Dismiss update notice' }).click();
      assert.equal(await banner.isHidden(), true);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  }

  console.log('PASS: updater top bar, per-session cross dismiss, reopen persistence, one-click update & restart, Settings opt-out, manual check, and non-self-updating fallback');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
