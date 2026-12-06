const assert=require('node:assert/strict');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {openEditor}=require('./editor-browser.cjs');
(async()=>{
 const s=await openEditor('# Theme\n');
 try {
  const app=s.page, renderer=await s.browser.newPage();
  const startup = await app.evaluate(() => {
   const computedStyle = window.getComputedStyle;
   let missingThemeTokens = false;
   window.getComputedStyle = (element, ...args) => {
    const style = computedStyle.call(window, element, ...args);
    if (element === cssProbe) return { backgroundColor: 'transparent' };
    if (element !== root || !missingThemeTokens) return style;
    return new Proxy(style, {
     get(target, key) {
      if (key === 'getPropertyValue') return name => name.startsWith('--') ? '' : target.getPropertyValue(name);
      return Reflect.get(target, key, target);
     }
    });
   };
   try {
    applyTheme('paper', false);
    const fallback = root.style.getPropertyValue('--read-body');
    const foreground = computedStyle(root).getPropertyValue('--fg').trim();
    missingThemeTokens = true;
    applyTheme('graphite', false);
    return { fallback, foreground, pending: root.style.getPropertyValue('--read-body') };
   } finally {
    window.getComputedStyle = computedStyle;
   }
  });
  assert.equal(startup.fallback, startup.foreground, 'a transparent startup probe uses the root foreground');
  assert.doesNotMatch(startup.pending, /NaN/, 'unresolved startup colors never produce an invalid palette');
  await app.waitForFunction(() => root.style.getPropertyValue('--read-body') === getComputedStyle(root).getPropertyValue('--fg').trim()
   && /^#[0-9a-f]{6}$/i.test(root.style.getPropertyValue('--read-body')));
  await renderer.goto(pathToFileURL(path.resolve('ui/mermaid-renderer.html')).href);
  await renderer.waitForFunction(()=>window.FolioMermaidRenderer&&window.mermaid);
  const diagrams={flow:'flowchart TD\n A[Start] --> B[Finish]',sequence:'sequenceDiagram\n Alice->>Bob: Hello',class:'classDiagram\n class Animal\n Animal : +String name',er:'erDiagram\n CUSTOMER ||--o{ ORDER : places',state:'stateDiagram-v2\n [*] --> Idle\n Idle --> Done',git:'gitGraph\n commit\n branch feature\n checkout feature\n commit\n checkout main\n merge feature',gantt:'gantt\n dateFormat YYYY-MM-DD\n section Work\n Build :2026-01-01, 3d',pie:'pie\n "Work" : 3\n "Rest" : 2',mindmap:'mindmap\n root((Root))\n   One\n   Two'};
  for(const theme of ['paper','graphite']) {
   const vars=await app.evaluate(theme=>{applyTheme(theme,false);return mermaidThemeVariables();},theme);
   assert.notEqual(vars.primaryColor,await app.evaluate(()=>cssVarColor('--diagram-node')),`${theme}: ordinary nodes have a colored fill`);
   assert.ok(vars.git0&&vars.git1&&vars.git0!==vars.git1,`${theme}: git branches have distinct colors`);
   assert.ok(await app.evaluate(v=>colorContrast(v.primaryTextColor,v.primaryColor)>=4.5,vars),`${theme}: node text has readable contrast`);
   for(const [name,source] of Object.entries(diagrams)) {
    const result=await renderer.evaluate(async({source,vars})=>window.FolioMermaidRenderer.renderRequest({source,theme:{variables:vars}}),{source,vars});
    assert.ok(result.svg?.startsWith('<svg'),`${theme} ${name} renders`);
    const colors=name==='git'?[vars.git0,vars.git1]:name==='gantt'?[vars.taskBkgColor,vars.doneTaskBkgColor]:name==='pie'?[vars.pie1,vars.pie2]:name==='mindmap'?[vars.cScale0,vars.cScale1]:[vars.primaryColor,vars.mainBkg,vars.actorBkg];
    assert.ok(colors.some(color=>result.svg.toLowerCase().includes(color.toLowerCase())),`${theme} ${name} carries theme colors`);
   }
   const custom=await renderer.evaluate(async vars=>window.FolioMermaidRenderer.renderRequest({source:'flowchart TD\n A[Custom] --> B\n style A fill:#ff0000,stroke:#aa0000',theme:{variables:vars}}),vars);
   assert.ok(custom.svg.includes('#ff0000'),'authored styles remain intact');
   const css=await app.evaluate(()=>mermaidThemeCSS());
   const erPatch=await renderer.evaluate(async({vars,css})=>window.FolioMermaidRenderer.renderRequest({source:'erDiagram\n CUSTOMER {\n int id PK\n string name\n }',theme:{variables:vars,css}}),{vars,css});
   assert.ok(erPatch.svg.includes('path[fill^="hsl("]')&&erPatch.svg.includes('!important'),`${theme}: ER attribute rows keep the theme surface`);
   const erCoverage=await renderer.evaluate(({svg,css})=>{
    const document=new DOMParser().parseFromString(svg,'image/svg+xml');
    const selector=css.match(/^([^{}]+)\s*\{/)[1];
    return {matched:document.querySelectorAll(selector).length,rows:document.querySelectorAll('.row-rect-odd path[fill^="hsl("], .row-rect-even path[fill^="hsl("]').length};
   },{svg:erPatch.svg,css});
   assert.ok(erCoverage.rows>0,`${theme}: Mermaid ER entities expose attribute row paths`);
   assert.equal(erCoverage.matched,erCoverage.rows,`${theme}: ER theme patch matches every attribute row`);
  }
  const unresolved = await app.evaluate(() => {
   cssVarColor = () => 'transparent';
   return { vars: mermaidThemeVariables(), css: mermaidThemeCSS() };
  });
  assert.doesNotMatch(JSON.stringify(unresolved), /NaN/, 'unresolved theme tokens use finite fallbacks');
  for (const key of ['background', 'primaryColor', 'primaryBorderColor', 'primaryTextColor', 'todayLineColor']) {
   assert.match(unresolved.vars[key], /^#[0-9a-f]{6}$/i, `${key} uses a solid fallback`);
  }
  const highest = await app.evaluate(() => readableColor('#aaaaaa', '#777777', 7));
  assert.equal(highest, '#000000', 'when 7:1 is impossible, use the color with maximum contrast');
  await renderer.close();assert.deepEqual(s.errors,[]);console.log('PASS: Mermaid diagrams receive readable theme colors and preserve authored styles');
 }finally{await s.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
