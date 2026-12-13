import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGoldScanner } from '../supabase/functions/gold-scan/scan.mjs';

const secret = 'unit-test-scan-secret-'.repeat(3);
const token = '12345678-1234-4234-8234-123456789abc';
const environment = { GOLD_SCAN_SECRET: secret, SUPABASE_URL: 'https://' + 'a'.repeat(20) + '.supabase.co/', SUPABASE_SERVICE_ROLE_KEY: 'unit-test-private-service-identity' };
const row = { name: 'Vàng miếng SJC', buy: 13_200_000, sell: 13_600_000, region: 'Hà Nội', time: null, kind: 'bar', reference: true };
const snapshot = () => ({ checkedAt: new Date().toISOString(), secret: 'private-marker', sources: [
  { id: 'sjc', name: 'Forged name', url: 'https://attacker.example/', status: 'ok', checkedAt: new Date().toISOString(), rows: [{ ...row, secret: 'private-marker' }] }
] });
const request = (body = { token }, headers = {}) => new Request('https://scanner.example/', {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Gold-Scan-Secret': secret, ...headers }, body: JSON.stringify(body)
});

test('scanner checks method and secret before accessing the database or providers', async () => {
  let calls = 0;
  const scan = createGoldScanner({ environment, collect: async () => { calls++; }, rpc: async () => { calls++; } });
  assert.equal((await scan(new Request('https://scanner.example/'))).status, 405);
  assert.equal((await scan(request({ token }, { 'X-Gold-Scan-Secret': '' }))).status, 401);
  assert.equal((await scan(request({ token }, { 'X-Gold-Scan-Secret': 'invalid'.repeat(10) }))).status, 401);
  assert.equal(calls, 0);
});

test('scanner rejects missing, malformed and oversized tokens before database access', async () => {
  let calls = 0;
  const scan = createGoldScanner({ environment, collect: async () => { calls++; }, rpc: async () => { calls++; } });
  for (const body of [null, {}, { token: '-'.repeat(36) }, { token: 'x'.repeat(2000) }]) {
    assert.equal((await scan(request(body))).status, 400);
  }
  assert.equal((await scan(request({ token }, { 'Content-Type': 'text/plain' }))).status, 400);
  assert.equal(calls, 0);
});

test('scanner refuses an unexpected database host before forwarding credentials', async () => {
  let calls = 0;
  const scan = createGoldScanner({ environment: { ...environment, SUPABASE_URL: 'https://attacker.example/' },
    collect: async () => { calls++; }, rpc: async () => { calls++; } });
  assert.equal((await scan(request())).status, 503);
  assert.equal(calls, 0);
});

test('expired or replayed scan tokens never initiate collection or publication', async () => {
  let collects = 0;
  const scan = createGoldScanner({ environment, collect: async () => { collects++; }, rpc: async () => null });
  assert.equal((await scan(request())).status, 409);
  assert.equal(collects, 0);
});

test('scanner publishes only validated public fields after a valid one-time context', async () => {
  const calls = [];
  const scan = createGoldScanner({ environment, collect: async () => snapshot(), fallback: async () => [],
    rpc: async (project, identity, name, input) => {
      calls.push({ name, input });
      assert.equal(project.hostname, 'a'.repeat(20) + '.supabase.co');
      assert.equal(identity, environment.SUPABASE_SERVICE_ROLE_KEY);
      return name === 'gold_scan_context' ? { snapshot: null } : true;
    } });
  const response = await scan(request());
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(calls.map(call => call.name), ['gold_scan_context', 'gold_publish']);
  assert.ok(!JSON.stringify(calls[1].input).includes('private-marker'));
  assert.equal(calls[1].input.new_snapshot.sources[0].url, 'https://sjc.com.vn/gia-vang-online');
});

test('scanner preserves last good rows when an individual source becomes unavailable', async () => {
  const saved = snapshot();
  saved.sources.push({ ...saved.sources[0], id: 'pnj' });
  let published;
  const scan = createGoldScanner({ environment, fallback: async () => [], collect: async () => {
    const current = snapshot();
    current.sources.push({ id: 'pnj', status: 'unavailable', checkedAt: null, rows: [] });
    return current;
  }, rpc: async (project, identity, name, input) => {
    if (name === 'gold_scan_context') return { snapshot: saved };
    published = input.new_snapshot;
    return true;
  } });
  assert.equal((await scan(request())).status, 204);
  assert.equal(published.sources.find(source => source.id === 'pnj').status, 'cached');
  assert.equal(published.sources.find(source => source.id === 'pnj').rows[0].buy, row.buy);
});

test('scanner never replaces saved data when all new quotes are invalid', async () => {
  let publishes = 0;
  const scan = createGoldScanner({ environment, collect: async () => {
    const bad = snapshot();
    bad.sources[0].rows[0].buy = -1;
    return bad;
  }, fallback: async () => [], rpc: async (project, identity, name) => {
    if (name === 'gold_scan_context') return { snapshot: null };
    publishes++;
  } });
  assert.equal((await scan(request())).status, 503);
  assert.equal(publishes, 0);
});
