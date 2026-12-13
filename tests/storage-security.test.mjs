import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSnapshotStore } from '../cloud-storage.mjs';

const row = { name: 'Vàng miếng SJC', buy: 13_200_000, sell: 13_600_000, region: 'Hà Nội', time: null, kind: 'bar', reference: true };
const snapshot = () => ({ checkedAt: new Date().toISOString(), secret: 'private-marker', sources: [
  { id: 'sjc', status: 'ok', checkedAt: new Date().toISOString(), rows: [{ ...row, secret: 'private-marker' }] }
] });

test('storage rejects invalid buckets, generations and empty valid price sets before using its identity', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('Unexpected request'); });
  assert.throws(() => createSnapshotStore('https://attacker.example/'));
  const store = createSnapshotStore('unit-test-gold-bucket');
  await assert.rejects(store.write(snapshot(), '0&name=other'), /generation/);
  const invalid = snapshot();
  invalid.sources[0].rows[0].buy = -1;
  await assert.rejects(store.write(invalid, '0'), /No verified/);
  assert.equal(calls, 0);
});

test('storage writes only the fixed public object with validated fields and generation precondition', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (value, options = {}) => {
    const url = new URL(value);
    requests.push({ url, options });
    if (url.hostname === 'metadata.google.internal') {
      assert.equal(options.headers['Metadata-Flavor'], 'Google');
      return Response.json({ access_token: 'unit-test-access-token', expires_in: 3600 });
    }
    assert.equal(url.origin, 'https://storage.googleapis.com');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer unit-test-access-token');
    assert.equal(url.searchParams.get('ifGenerationMatch'), '123');
    assert.ok(options.body.includes('"name":"prices.json"'));
    assert.ok(!options.body.includes('private-marker'));
    return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
  });
  assert.equal(await createSnapshotStore('unit-test-gold-bucket').write(snapshot(), '123'), true);
  assert.equal(requests.length, 2);
});

test('a conflicting storage generation never overwrites the newer snapshot', async t => {
  t.mock.method(globalThis, 'fetch', async value => new URL(value).hostname === 'metadata.google.internal' ?
    Response.json({ access_token: 'unit-test-access-token', expires_in: 3600 }) : new Response(null, { status: 412 }));
  assert.equal(await createSnapshotStore('unit-test-gold-bucket').write(snapshot(), '123'), false);
});

test('storage rejects malformed identity responses without forwarding them', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return Response.json({ access_token: 'token\nInjected: value', expires_in: 3600 });
  });
  await assert.rejects(createSnapshotStore('unit-test-gold-bucket').write(snapshot(), '0'), /identity is invalid/);
  assert.equal(calls, 1);
});
