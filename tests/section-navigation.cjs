const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

(async () => {
  const source = ['# Report','## Lab','### Decision', ...Array.from({length:80}, (_,i)=>'Details '+i),'## Field','### Decision','Done'].join('\n\n');
  const s = await openEditor(source);
  const {page} = s;
  try {
    await page.keyboard.press('Control+p');
    await page.locator('#command-search').fill('@decision');
    const choices = page.locator('#command-list .command-item');
    assert.equal(await choices.count(),2);
    assert.match(await choices.last().innerText(), /Field/);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    const position = () => page.evaluate(() => $('reader-scroll').scrollTop);
    await page.waitForFunction(() => $('reader-scroll').scrollTop>1000);
    await page.keyboard.press('Alt+ArrowLeft');
    await page.waitForFunction(() => $('reader-scroll').scrollTop<10);
    await page.keyboard.press('Alt+ArrowRight');
    await page.waitForFunction(() => $('reader-scroll').scrollTop>1000);
    await page.evaluate(() => followHeadingLink('#lab'));
    assert.ok(await position()<400);
    await page.keyboard.press('Alt+ArrowLeft');
    await page.waitForFunction(() => $('reader-scroll').scrollTop>1000);
    await page.keyboard.press('Control+g');
    await page.locator('#line-number').fill('7');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => $('source-position').textContent === 'Ln 7, Col 1');
    assert.equal(await page.evaluate(() => sourceCaret($('document-source')).head),source.indexOf('Details 0'));
    assert.ok(await page.evaluate(() => $('source-position').getBoundingClientRect().left < $('line-ending').getBoundingClientRect().left),
      'line and column separate the word-count divider from the line-ending divider');
    assert.equal(await page.evaluate(() => current.content),source);
    await page.evaluate(() => showReadingCompanion(current));
    await page.locator('#companion-preview h3').first().waitFor();
    await page.evaluate(() => { focusPane('companion'); runAppAction('heading'); });
    await page.locator('#command-search').fill('Field');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => $('companion-scroll').scrollTop > 1000, null, {timeout:3000});
    await page.keyboard.press('Alt+ArrowLeft');
    await page.waitForFunction(() => $('companion-scroll').scrollTop < 10, null, {timeout:3000});
    assert.deepEqual(s.errors,[]);
    console.log('PASS: section search, navigation, line jumps and caret position');
  } finally { await s.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
