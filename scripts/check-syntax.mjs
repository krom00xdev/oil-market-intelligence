// Fails if the page's script or any pipeline script has a syntax error.
import { readFileSync, writeFileSync } from 'fs';
import { execSync } from 'child_process';
const html = readFileSync('index.html', 'utf8');
const m = html.match(/<script type="module">([\s\S]*?)<\/script>/);
if (!m) { console.error('No module script found in index.html'); process.exit(1); }
writeFileSync('/tmp/page-script.mjs', m[1].replace("from './shared/model.js'", `from '${process.cwd()}/shared/model.js'`));
for (const f of ['/tmp/page-script.mjs', 'index.js', 'predict.js', 'prices.js', 'evaluate.js', 'lib/node.js', 'shared/model.js']) {
  execSync(`node --check ${f}`, { stdio: 'inherit' });
  console.log('OK', f === '/tmp/page-script.mjs' ? 'index.html script' : f);
}
