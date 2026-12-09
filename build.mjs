import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { sources } from './feeds.mjs';

await mkdir('dist/server', { recursive: true });
const apiOnly = process.argv.includes('--prices-api');
const [worker, feeds, html = '', css = '', script = ''] = await Promise.all(
  (apiOnly ? ['worker.mjs', 'feeds.mjs'] : ['worker.mjs', 'feeds.mjs', 'index.html', 'style.css', 'app.js'])
    .map(path => readFile(path, 'utf8'))
);
export const browserScript = apiOnly ? '' :
  (await readFile('quote-tools.mjs', 'utf8')).replace(/^export /gm, '') + '\n' +
  script.replace('const sourceCatalog = [];',
    'const sourceCatalog = ' + JSON.stringify(sources.map(({ read, ...source }) => source)) + ';');
await writeFile('dist/server/index.js', feeds + '\n' + worker + '\n' +
  'const apiOnly = ' + JSON.stringify(apiOnly) + ';\n' +
  'const page = ' + JSON.stringify(html) + ';\n' +
  'const css = ' + JSON.stringify(css) + ';\n' +
  'const script = ' + JSON.stringify(browserScript) + ';\n');
