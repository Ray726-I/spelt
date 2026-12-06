const assert = require('node:assert/strict');
const { openEditor } = require('./editor-browser.cjs');

const source = `# Showcase

> A standard blockquote.
>
> > A nested blockquote.
>
> Back to the outer quote.

## 5. Mathematics

$$
(a+b)^2 = a^2 + 2ab + b^2
$$

## 6. Mermaid Diagrams

## 6.1 Flowchart

\`\`\`mermaid
flowchart TD
    A([Start]) --> B[End]
\`\`\`

## 6.2 Sequence diagram

\`\`\`mermaid
sequenceDiagram
    A->>B: Hello
\`\`\`

## 6.3 Class diagram

Text.
`;

(async () => {
  const session = await openEditor(source, { width: 1000, height: 900 });
  try {
    const { page, errors } = session;
    await page.waitForFunction(() => document.querySelectorAll('.mermaid-host svg').length === 2 && document.querySelector('.math-block .katex'));
    const rhythm = await page.evaluate(() => {
      const style = selector => getComputedStyle(document.querySelector(selector));
      const quote = style('#preview blockquote'), math = style('.math-block'), diagram = style('.mermaid-host');
      return {
        quoteRadius: parseFloat(quote.borderTopLeftRadius),
        quoteBorder: parseFloat(quote.borderLeftWidth),
        mathTop: parseFloat(math.paddingTop),
        mathBottom: parseFloat(math.paddingBottom),
        diagramTop: parseFloat(diagram.paddingTop),
        diagramBottom: parseFloat(diagram.paddingBottom)
      };
    });
    assert.equal(rhythm.quoteRadius, 0, 'blockquotes use straight edges without a card radius');
    assert.equal(rhythm.quoteBorder, 3, 'the outer quote has a clear accent edge');
    const quotes = await page.evaluate(() => {
      const read = () => {
        const outer = getComputedStyle(document.querySelector('#preview blockquote'));
        const inner = getComputedStyle(document.querySelector('#preview blockquote blockquote'));
        return {
          outerTint: outer.backgroundColor,
          outerRule: outer.borderInlineStartColor,
          innerTint: inner.backgroundColor,
          innerRule: inner.borderInlineStartColor,
          innerRuleWidth: parseFloat(inner.borderInlineStartWidth)
        };
      };
      const accent = document.documentElement.style.getPropertyValue('--accent');
      document.documentElement.style.setProperty('--accent', '#3c85c0');
      const first = read();
      document.documentElement.style.setProperty('--accent', '#bd7027');
      const second = read();
      if (accent) document.documentElement.style.setProperty('--accent', accent);
      else document.documentElement.style.removeProperty('--accent');
      return { first, second };
    });
    assert.notEqual(quotes.first.outerTint, 'rgba(0, 0, 0, 0)', 'the outer quote has a tint');
    assert.notEqual(quotes.first.outerTint, quotes.second.outerTint, 'the tint follows the theme accent');
    assert.notEqual(quotes.first.outerRule, quotes.second.outerRule, 'the outer rule follows the theme accent');
    assert.equal(quotes.first.innerTint, 'rgba(0, 0, 0, 0)', 'nested quotes do not stack tints');
    assert.equal(quotes.first.innerRule, quotes.second.innerRule, 'nested rules stay neutral');
    assert.equal(quotes.first.innerRuleWidth, 2, 'nested rules are thinner than the outer rule');
    assert.ok(rhythm.mathTop <= 10 && rhythm.mathBottom <= 10, 'math blocks use denser vertical padding');
    assert.ok(rhythm.diagramTop >= 32 && rhythm.diagramBottom >= 10, 'Edit leaves room for the code fence controls');
    await page.evaluate(() => setDocumentMode('reading'));
    assert.ok(await page.locator('.mermaid-host').first().evaluate(node => {
      const style = getComputedStyle(node);
      return parseFloat(style.paddingTop) >= 10 && parseFloat(style.paddingBottom) > parseFloat(style.paddingTop);
    }), 'Read uses the compact diagram spacing');

    // The all-documents control is used to open the palette and receives focus
    // back when it closes. Keyboard focus retains a visible outline as well
    // as its fill so the control is identifiable in light themes.
    await page.click('#document-more-button');
    await page.click('#all-documents');
    await page.waitForSelector('#command-dialog[open]');
    await page.keyboard.press('Escape');
    const focus = await page.evaluate(() => {
      const button = document.getElementById('document-more-button');
      const style = getComputedStyle(button), base = document.createElement('span');
      base.style.background = 'var(--hover)'; document.body.append(base);
      const hover = getComputedStyle(base).backgroundColor; base.remove();
      return { focused: document.activeElement === button, visible: button.matches(':focus-visible'), outline: style.outlineStyle, background: style.backgroundColor, hover };
    });
    assert.equal(focus.focused, true, 'closing the palette returns focus to its trigger');
    assert.ok(focus.visible, 'the trigger receives visible keyboard focus');
    assert.equal(focus.outline, 'solid', 'keyboard focus has a visible outline');
    assert.notEqual(focus.background, 'rgba(0, 0, 0, 0)', 'keyboard focus is still marked with a quiet fill');
    assert.deepEqual(errors, []);
    console.log('PASS: callouts, math density, diagram rhythm, and quiet focus rings are consistent.');
  } finally { await session.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
