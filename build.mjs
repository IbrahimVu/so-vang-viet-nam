import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { sources } from './feeds.mjs';

await mkdir('dist/server', { recursive: true });
const apiOnly = process.argv.includes('--prices-api');
const [worker, feeds, html = '', css = '', script = ''] = await Promise.all(
  (apiOnly ? ['worker.mjs', 'feeds.mjs'] : ['worker.mjs', 'feeds.mjs', 'index.html', 'style.css', 'app.js'])
    .map(path => readFile(path, 'utf8'))
);
const safety = await readFile('data-safety.mjs', 'utf8');
// The full site also serves the 30-day archive; strip the module import because the bundle is one file.
const historySource = apiOnly ? '' : (await readFile('history.mjs', 'utf8')).replace(/^import .*\n/m, '');
export const browserScript = apiOnly ? '' :
  safety.replace(/^export /gm, '') + '\n' +
  (await readFile('quote-tools.mjs', 'utf8')).replace(/^export /gm, '') + '\n' +
  script.replace('const sourceCatalog = [];',
    'const sourceCatalog = ' + JSON.stringify(sources.map(({ read, ...source }) => source)) + ';');
const digest = value => createHash('sha256').update(value).digest('base64');
export const scriptIntegrity = 'sha256-' + digest(browserScript);
export const styleIntegrity = 'sha256-' + digest(css);
const fingerprint = value => createHash('sha256').update(value).digest('hex').slice(0, 32);

export function pageSecurityPolicy(origins = []) {
  const allowed = [...new Set(origins)].map(origin => {
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.origin !== origin || !/^[a-z\d.-]+$/i.test(url.hostname)) {
      throw new Error('Invalid public API origin');
    }
    return origin;
  });
  return "default-src 'none'; script-src '" + scriptIntegrity + "'; style-src 'self'; img-src 'self'; connect-src 'self'" +
    allowed.map(origin => ' ' + origin).join('') +
    "; base-uri 'none'; form-action 'none'; object-src 'none'; upgrade-insecure-requests; require-trusted-types-for 'script'; trusted-types 'none'";
}

export function securePageHtml(value, origins = []) {
  return value.replace('<meta charset="utf-8">', '<meta charset="utf-8">\n  <meta name="referrer" content="no-referrer">\n  <meta http-equiv="Content-Security-Policy" content="' + pageSecurityPolicy(origins) + '">')
    .replace('href="/style.css"', 'href="/style.css?v=' + fingerprint(css) + '" integrity="' + styleIntegrity + '"')
    .replace('src="/app.js"', 'src="/app.js?v=' + fingerprint(browserScript) + '" integrity="' + scriptIntegrity + '"');
}

await writeFile('dist/server/index.js', safety + '\n' + feeds + '\n' + historySource + '\n' + worker + '\n' +
  'const apiOnly = ' + JSON.stringify(apiOnly) + ';\n' +
  'const contentSecurityPolicy = ' + JSON.stringify(pageSecurityPolicy()) + ';\n' +
  'const page = ' + JSON.stringify(apiOnly ? '' : securePageHtml(html)) + ';\n' +
  'const css = ' + JSON.stringify(css) + ';\n' +
  'const script = ' + JSON.stringify(browserScript) + ';\n');
