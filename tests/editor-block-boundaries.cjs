const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

(async () => {
  const deleteWord = process.platform === 'darwin' ? 'Alt+Backspace' : 'Control+Backspace';
  const deleteWordForward = process.platform === 'darwin' ? 'Alt+Delete' : 'Control+Delete';
  const source = '## Development\n\n```sh\nnpm --prefix apps/web run build\n```\n\nBelow paragraph.\n';
  const session = await openEditor(source);
  try {
    const { page } = session;

    // 1. Backspace at offset 0 of a non-empty code block below a heading
    await page.evaluate(() => editor.selectRange(current.content.indexOf('npm --prefix')));
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    assert.equal(
      await page.evaluate(() => current.content),
      source,
      'Backspace at offset 0 of a non-empty code block must not destroy the block or merge into heading'
    );

    // 2. Delete at the end of a heading before a code block
    await page.evaluate(() => editor.selectRange(current.content.indexOf('Development') + 'Development'.length));
    await page.keyboard.press('Delete');
    assert.equal(
      await page.evaluate(() => current.content),
      source,
      'Delete at the end of a heading before a code block must not pull the code block into the heading'
    );

    // 3. Delete at the end of a code block before a paragraph
    await page.evaluate(() => editor.selectRange(current.content.indexOf('run build') + 'run build'.length));
    await page.keyboard.press('Delete');
    assert.equal(
      await page.evaluate(() => current.content),
      source,
      'Delete at the end of a code block must not pull the following paragraph into the code block'
    );

    // 4. Backspace at offset 0 of a paragraph after a code block
    await page.evaluate(() => editor.selectRange(current.content.indexOf('Below paragraph.')));
    await page.keyboard.press('Backspace');
    assert.equal(
      await page.evaluate(() => current.content),
      source,
      'Backspace at offset 0 of a paragraph after a code block must not pull it into the code block'
    );

    // 5. Mod+Backspace at offset 0 of a code block & Mod+Delete at end of a code block
    await page.evaluate(() => editor.selectRange(current.content.indexOf('npm --prefix')));
    await page.keyboard.press(deleteWord);
    assert.equal(
      await page.evaluate(() => current.content),
      source,
      'word-delete backward at offset 0 of a code block must not cross the boundary'
    );
    await page.evaluate(() => editor.selectRange(current.content.indexOf('run build') + 'run build'.length));
    await page.keyboard.press(deleteWordForward);
    assert.equal(
      await page.evaluate(() => current.content),
      source,
      'word-delete forward at end of a code block must not cross the boundary'
    );

    // 6. Backspace at offset 0 of an empty code block demotes to paragraph without touching heading
    const emptyCodeSource = '## Development\n\n```sh\n\n```\n';
    await page.evaluate(s => {
      editor.replaceContent(s);
      editor.selectRange(s.indexOf('```sh\n') + '```sh\n'.length);
    }, emptyCodeSource);
    await page.keyboard.press('Backspace');
    const afterEmptyCode = await page.evaluate(() => current.content);
    assert.match(afterEmptyCode, /^## Development\n/, 'heading above empty code block stays intact');
    assert.doesNotMatch(afterEmptyCode, /```/, 'empty code block demotes to paragraph on Backspace');

    // 7. Backspace at offset 0 of a heading demotes it to a paragraph instead of merging above
    const headingSource = 'Above paragraph.\n\n## Title\n';
    await page.evaluate(s => {
      editor.replaceContent(s);
      editor.selectRange(s.indexOf('Title'));
    }, headingSource);
    await page.keyboard.press('Backspace');
    assert.equal(
      await page.evaluate(() => current.content),
      'Above paragraph.\n\nTitle\n',
      'Backspace at offset 0 of a heading demotes it to a paragraph instead of joining into the block above'
    );

    // 8. Table boundaries: Backspace after and Delete before must not select/delete the table
    const tableSource = 'Before table.\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\nAfter table.\n';
    await page.evaluate(s => {
      editor.replaceContent(s);
      editor.selectRange(s.indexOf('After table.'));
    }, tableSource);
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    assert.equal(await page.evaluate(() => current.content), tableSource, 'Backspace after a table must not select or delete the table');

    await page.evaluate(s => editor.selectRange(s.indexOf('Before table.') + 'Before table.'.length), tableSource);
    await page.keyboard.press('Delete');
    await page.keyboard.press('Delete');
    assert.equal(await page.evaluate(() => current.content), tableSource, 'Delete before a table must not select or delete the table');

    // 9. Math block boundaries: Backspace after and Delete before must not select/delete the math block
    const mathSource = 'Before math.\n\n$$\nx^2\n$$\n\nAfter math.\n';
    await page.evaluate(s => {
      editor.replaceContent(s);
      editor.selectRange(s.indexOf('After math.'));
    }, mathSource);
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    assert.equal(await page.evaluate(() => current.content), mathSource, 'Backspace after a math block must not select or delete the math block');

    await page.evaluate(s => editor.selectRange(s.indexOf('Before math.') + 'Before math.'.length), mathSource);
    await page.keyboard.press('Delete');
    await page.keyboard.press('Delete');
    assert.equal(await page.evaluate(() => current.content), mathSource, 'Delete before a math block must not select or delete the math block');

    assert.deepEqual(session.errors, []);
    console.log('PASS: block-boundary Backspace/Delete guards protect code blocks, headings, and prose.');
  } finally {
    await session.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
