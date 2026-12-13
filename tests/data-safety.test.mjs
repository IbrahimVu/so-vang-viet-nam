import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DataSafetyError, dataLimits, readJsonBounded, readTextBounded, sanitizePriceSnapshot, sanitizeHistoryArchive } from '../data-safety.mjs';

const now = Date.parse('2026-12-13T03:00:00Z');
const stamp = new Date(now).toISOString();
const catalog = [{ id: 'sjc', name: 'SJC', url: 'https://sjc.com.vn/gia-vang-online', links: ['https://sjc.com.vn/bieu-do-gia-vang'] }];
const quote = { name: 'Vàng miếng SJC', buy: 13_200_000, sell: 13_600_000, region: 'Hà Nội', time: stamp, kind: 'bar', reference: true };
const snapshot = overrides => ({ checkedAt: stamp, sources: [{ ...catalog[0], status: 'ok', checkedAt: stamp, rows: [quote], ...overrides }] });

test('publishes only price fields and application-owned source metadata', () => {
  const input = snapshot({ name: 'Forged', url: 'https://attacker.example/', links: ['https://attacker.example/'],
    serviceKey: 'private-marker', rows: [{ ...quote, apiKey: 'private-marker' }] });
  input.token = 'private-marker';
  input.scan = { secret: 'private-marker' };
  const result = sanitizePriceSnapshot(input, catalog, now);
  assert.equal(result.sources[0].name, 'SJC');
  assert.equal(result.sources[0].url, catalog[0].url);
  assert.deepEqual(result.sources[0].links, catalog[0].links);
  assert.ok(!JSON.stringify(result).includes('private-marker'));
  assert.deepEqual(result.sources[0].rows[0], quote);
});

test('ignores unknown brands and rejects duplicate known source IDs', () => {
  const value = snapshot();
  value.sources.push({ id: '__proto__', rows: [quote], url: 'https://attacker.example/' });
  assert.equal(sanitizePriceSnapshot(value, catalog, now).sources.length, 1);
  value.sources.push(value.sources[0]);
  assert.throws(() => sanitizePriceSnapshot(value, catalog, now), /Duplicate/);
  assert.equal({}.polluted, undefined);
});

test('rejects negative, fractional, nonnumeric, reversed and implausible prices', () => {
  const invalid = [-1, 0, 100_000, 40_000_001, 13_200_000.5, '13200000', Infinity, NaN, undefined];
  for (const buy of invalid) {
    const result = sanitizePriceSnapshot(snapshot({ rows: [{ ...quote, buy }] }), catalog, now);
    assert.equal(result.sources[0].status, 'unavailable');
    assert.deepEqual(result.sources[0].rows, []);
  }
  assert.equal(sanitizePriceSnapshot(snapshot({ rows: [{ ...quote, buy: 14_000_000 }] }), catalog, now).sources[0].rows.length, 0);
  assert.equal(sanitizePriceSnapshot(snapshot({ rows: [{ ...quote, buy: null, sell: null }] }), catalog, now).sources[0].rows.length, 0);
  assert.equal(sanitizePriceSnapshot(snapshot({ rows: [{ ...quote, sell: null }] }), catalog, now).sources[0].rows[0].sell, null);
});

test('keeps valid rows from a partially invalid response and marks the source partial', () => {
  const result = sanitizePriceSnapshot(snapshot({ rows: [quote, { ...quote, buy: -1 }] }), catalog, now);
  assert.equal(result.sources[0].status, 'ok');
  assert.equal(result.sources[0].partial, true);
  assert.equal(result.sources[0].rows.length, 1);
});

test('rejects calendar overflows and future timestamps without converting them into missing times', () => {
  for (const time of ['2026-02-30T03:00:00Z', '2026-12-13T24:00:00Z', 'not-a-date', new Date(now + 61_000).toISOString()]) {
    assert.equal(sanitizePriceSnapshot(snapshot({ rows: [{ ...quote, time }] }), catalog, now).sources[0].rows.length, 0);
  }
  assert.throws(() => sanitizePriceSnapshot({ ...snapshot(), checkedAt: '2026-02-30T03:00:00Z' }, catalog, now), DataSafetyError);
  assert.throws(() => sanitizePriceSnapshot({ ...snapshot(), checkedAt: new Date(now + 61_000).toISOString() }, catalog, now), DataSafetyError);
  assert.equal(sanitizePriceSnapshot(snapshot({ checkedAt: null }), catalog, now).sources[0].rows.length, 0);
  assert.equal(sanitizePriceSnapshot(snapshot({ rows: [{ ...quote, time: null }] }), catalog, now).sources[0].rows[0].time, null);
});

test('caps source and row counts and removes control characters from display strings', () => {
  assert.throws(() => sanitizePriceSnapshot({ checkedAt: stamp, sources: Array(dataLimits.sources + 1).fill({}) }, catalog, now), DataSafetyError);
  assert.equal(sanitizePriceSnapshot(snapshot({ rows: Array(dataLimits.rowsPerSource + 1).fill(quote) }), catalog, now).sources[0].rows.length, 0);
  const clean = sanitizePriceSnapshot(snapshot({ rows: [{ ...quote, name: 'Vàng\u202e SJC\u0000' }] }), catalog, now);
  assert.equal(clean.sources[0].rows[0].name, 'Vàng SJC');
});

test('does not allow a generic ring or a non-SJC bar to become an SJC reference quote', () => {
  for (const [name, kind] of [['Nhẫn SJC', 'ring'], ['Vàng PNJ', 'bar'], ['Vàng phi SJC', 'bar']]) {
    assert.equal(sanitizePriceSnapshot(snapshot({ rows: [{ ...quote, name, kind, reference: true }] }), catalog, now).sources[0].rows[0].reference, false);
  }
});

test('history preserves only the last 30 valid calendar days and six public fields', () => {
  const row = ['sjc', 'bar', 'Vàng SJC', 'Hà Nội', 13_200_000, 13_600_000];
  const input = { version: 1, end: '2026-12-12', token: 'private-marker', days: {
    '2026-12-12': [row, [...row, 'private-marker'], ['unknown', ...row.slice(1)], [...row.slice(0, 4), -1, 13_600_000]],
    '2026-12-13': [row], '2026-10-01': [row], '__proto__': [row]
  } };
  const result = sanitizeHistoryArchive(input, now);
  assert.deepEqual(result.days['2026-12-12'], [row]);
  assert.deepEqual(Object.keys(result.days), ['2026-12-12']);
  assert.ok(!JSON.stringify(result).includes('private-marker'));
  assert.throws(() => sanitizeHistoryArchive({ ...input, end: '2026-12-14' }, now), DataSafetyError);
});

test('bounded JSON reader accepts JSON media types and never returns parser excerpts', async () => {
  assert.deepEqual(await readJsonBounded(Response.json({ ok: true }), 100), { ok: true });
  assert.deepEqual(await readJsonBounded(new Response('{"ok":true}', { headers: { 'Content-Type': 'application/vendor+json; charset=utf-8' } }), 100), { ok: true });
  await assert.rejects(readJsonBounded(new Response('{"ok":true}'), 100), /Expected a JSON/);
  await assert.rejects(readJsonBounded(new Response('private-marker', { headers: { 'Content-Type': 'application/json' } }), 100), error =>
    error instanceof DataSafetyError && !error.message.includes('private-marker'));
});

test('limits actual streamed bytes even without Content-Length and cancels the stream', async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(101)); },
    cancel() { cancelled = true; }
  });
  await assert.rejects(readJsonBounded(new Response(stream, { headers: { 'Content-Type': 'application/json' } }), 100), /size limit/);
  assert.equal(cancelled, true);
});

test('rejects oversized declared responses and invalid UTF-8', async () => {
  await assert.rejects(readJsonBounded(new Response('{}', { headers: { 'Content-Type': 'application/json', 'Content-Length': '1000' } }), 100), /size limit/);
  await assert.rejects(readTextBounded(new Response(Uint8Array.of(0xff)), 100), TypeError);
});
