const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const directory = 'ui/vendor/source';
const build = esbuild.buildSync({
  entryPoints: ['ui/editor/virtual-source.js'], bundle: true, minify: true, write: false,
  format: 'iife', globalName: 'FolioVirtualSource', target: 'es2022', metafile: true
});
const packages = new Set(Object.keys(build.metafile.inputs).filter(file => file.startsWith('node_modules/'))
  .map(file => file.split('/').slice(0, file.startsWith('node_modules/@') ? 3 : 2).join('/')));
const notices = [...packages].sort().map(base => {
  const pkg = JSON.parse(fs.readFileSync(path.join(base, 'package.json')));
  const license = fs.readdirSync(base).find(file => /^license(?:\.\w+)?$/i.test(file));
  const text = license ? fs.readFileSync(path.join(base, license), 'utf8') : `License information: https://www.npmjs.com/package/${pkg.name}\n`;
  return pkg.name + ' ' + pkg.version + '\n' + text;
}).join('\n');
for (const [name, text] of [['source.js', build.outputFiles[0].text], ['NOTICE.txt', notices]]) {
  const file = path.join(directory, name);
  if (process.argv.includes('--check')) {
    if (fs.readFileSync(file, 'utf8') !== text) throw new Error('Stale ' + file);
  } else {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(file, text);
  }
}
