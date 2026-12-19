import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

async function siteWorker() {
  const pieces = await Promise.all(['data-safety.mjs', 'feeds.mjs', 'history.mjs', 'worker.mjs']
    .map(name => readFile(new URL('../' + name, import.meta.url), 'utf8')));
  pieces[2] = pieces[2].replace(/^import .*\n/m, '');
  const source = pieces.join('\n') + '\nconst apiOnly = false, contentSecurityPolicy = "default-src \'none\'", page = "", css = "", script = "";';
  return (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))).default;
}

test('the Workers site serves the 30-day history archive and reuses it between requests', async t => {
  const previous = globalThis.fetch;
  t.after(() => { globalThis.fetch = previous; });
  let calls = 0;
  globalThis.fetch = async url => {
    calls++;
    assert.match(String(url), /^https:\/\/giavang\.day\/lich-su\/\d{4}-\d{2}-\d{2}$/);
    const date = String(url).split('/').pop();
    return new Response('<link rel="canonical" href="https://giavang.day/lich-su/' + date + '">' +
      '<section class="term-histcard" data-source="sjc">Loại vàng · đ/chỉ<tr data-gold-type="sjc-1l"><td>Vàng SJC 1L</td>' +
      '<td><span class="num-full">15.000.000</span></td><td><span class="num-full">15.300.000</span></td></tr></section>');
  };
  const worker = await siteWorker();
  const response = await worker.fetch(new Request('https://so-vang.example/history.json'));
  assert.equal(response.status, 200);
  const archive = await response.json();
  assert.equal(archive.version, 1);
  assert.equal(Object.keys(archive.days).length, 30);
  const fetched = calls;
  assert.equal((await worker.fetch(new Request('https://so-vang.example/history.json'))).status, 200);
  assert.equal(calls, fetched);
});
