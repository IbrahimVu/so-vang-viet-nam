import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

let version = 0;
async function workerModule() {
  const pieces = await Promise.all(['data-safety.mjs', 'feeds.mjs', 'worker.mjs'].map(name => readFile(new URL('../' + name, import.meta.url), 'utf8')));
  const source = pieces.join('\n') + '\nconst apiOnly = true, page = "", css = "", script = "";\n// instance ' + ++version;
  return import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
}
const row = { name: 'Vàng miếng SJC', buy: 13_200_000, sell: 13_600_000, region: 'Hà Nội', time: null, kind: 'bar', reference: true };
const request = (options = {}) => new Request('https://prices.example/api/prices', options);

test('coalesces simultaneous reads into one provider request and strips internal fields', async () => {
  const { default: worker, sources } = await workerModule();
  let reads = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  sources[0].read = async () => { reads++; await gate; return { rows: [{ ...row, internal: 'private-marker' }], secret: 'private-marker', id: 'pnj' }; };
  const responses = Array.from({ length: 20 }, () => worker.fetch(request(), { sourceIds: ['sjc'] }));
  await Promise.resolve();
  release();
  const data = await Promise.all((await Promise.all(responses)).map(response => response.json()));
  assert.equal(reads, 1);
  assert.ok(data.every(value => value.sources[0].id === 'sjc'));
  assert.ok(!JSON.stringify(data).includes('private-marker'));
});

test('backs off immediate retries after a provider failure', async () => {
  const { default: worker, sources } = await workerModule();
  let reads = 0;
  sources[0].read = async () => { reads++; throw new Error('private-marker'); };
  for (let i = 0; i < 5; i++) {
    const response = await worker.fetch(request(), { sourceIds: ['sjc'] });
    const data = await response.json();
    assert.equal(data.sources[0].status, 'unavailable');
    assert.ok(!JSON.stringify(data).includes('private-marker'));
  }
  assert.equal(reads, 1);
});

test('blocks untrusted browser origins and unsupported methods before provider access', async () => {
  const { default: worker, sources } = await workerModule();
  let reads = 0;
  sources[0].read = async () => { reads++; return { rows: [row] }; };
  assert.equal((await worker.fetch(request({ method: 'POST' }), { sourceIds: ['sjc'] })).status, 405);
  assert.equal((await worker.fetch(request({ headers: { Origin: 'https://attacker.example' } }), { sourceIds: ['sjc'] })).status, 403);
  assert.equal((await worker.fetch(request({ method: 'HEAD' }), { sourceIds: ['sjc'] })).status, 200);
  assert.equal(reads, 0);
  const response = await worker.fetch(request({ headers: { Origin: 'https://sovang.xn--vm-rma.vn' } }), { sourceIds: ['sjc'] });
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://sovang.xn--vm-rma.vn');
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(response.headers.get('X-Frame-Options'), 'DENY');
  assert.match(response.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
  assert.match(response.headers.get('Strict-Transport-Security'), /max-age=/);
});

test('rejects failed cache responses and does not cache or publish malformed financial rows', async t => {
  const previous = globalThis.caches;
  t.after(() => { if (previous === undefined) delete globalThis.caches; else globalThis.caches = previous; });
  globalThis.caches = { default: {
    match: async () => Response.json({ id: 'sjc', status: 'ok', checkedAt: new Date().toISOString(), rows: [row] }, { status: 403 }),
    put: async () => { throw new Error('Invalid data must not be cached'); }
  } };
  const { default: worker, sources } = await workerModule();
  sources[0].read = async () => ({ rows: [{ ...row, buy: -1 }] });
  const data = await (await worker.fetch(request(), { sourceIds: ['sjc'] })).json();
  assert.equal(data.sources[0].status, 'unavailable');
  assert.equal(data.sources[0].rows.length, 0);
});
