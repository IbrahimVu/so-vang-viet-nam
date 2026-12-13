import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSupabaseAdmin, runSupabaseAdmin } from '../supabase-admin.mjs';
import { buildSupabaseBundle } from '../build-supabase.mjs';

// Deliberately synthetic credentials, never accepted by a live service.
const environment = { SUPABASE_ACCESS_TOKEN: 'sbp_v0_' + '0'.repeat(40), SUPABASE_PROJECT_REF: 'a'.repeat(20) };
const source = 'Deno.serve(createGoldScanner({}));';
const json = (value, status = 200) => Response.json(value, { status });
function fixture(verifyJwt = true, transform = value => value) {
  const calls = [];
  const roles = ['anon', 'authenticated', 'service_role'].map(role => ({ role_name: role,
    private_schema_usage: false, read_prices: role !== 'authenticated', request_refresh: role !== 'authenticated',
    read_scan_context: role === 'service_role', publish_prices: role === 'service_role' }));
  const functions = ['gold_prices()', 'gold_refresh()', 'gold_scan_context(uuid)', 'gold_publish(uuid,jsonb)']
    .map(name => ({ function_name: name, security_definer: true, function_settings: ['search_path=""'] }));
  const results = transform([roles, [{ row_level_security_enabled: true }], functions]);
  let query = 0;
  const fetchImpl = async (url, options) => {
    calls.push({ url: new URL(url), ...options });
    if (url.endsWith('/database/query/read-only')) return json(results[query++]);
    return json({ slug: 'gold-scan', status: 'ACTIVE', verify_jwt: verifyJwt, private_marker: 'do-not-print' });
  };
  return { calls, fetchImpl };
}

test('admin refuses missing/invalid credentials, project paths and token command arguments before networking', async () => {
  let calls = 0;
  const options = { fetchImpl: async () => { calls++; } };
  for (const invalid of [{}, { ...environment, SUPABASE_ACCESS_TOKEN: 'sb_publishable_test' },
    { ...environment, SUPABASE_PROJECT_REF: '../another-project' }]) {
    assert.throws(() => createSupabaseAdmin({ ...options, environment: invalid }));
  }
  await assert.rejects(runSupabaseAdmin(['check', environment.SUPABASE_ACCESS_TOKEN], { ...options, environment }));
  await assert.rejects(runSupabaseAdmin(['delete'], { ...options, environment }));
  assert.equal(calls, 0);
});

test('audit uses fixed HTTPS management host, read-only endpoint and returns only safe check labels', async () => {
  const mock = fixture();
  const result = await createSupabaseAdmin({ environment, fetchImpl: mock.fetchImpl }).check();
  assert.equal(result.passed, true);
  assert.equal(result.checks.length, 3);
  assert.equal(mock.calls.length, 4);
  for (const call of mock.calls) {
    assert.equal(call.url.origin, 'https://api.supabase.com');
    assert.equal(call.headers.Authorization, `Bearer ${environment.SUPABASE_ACCESS_TOKEN}`);
    assert.equal(call.redirect, 'error');
    assert.ok(call.signal instanceof AbortSignal);
    if (call.body) {
      assert.equal(call.url.pathname, `/v1/projects/${environment.SUPABASE_PROJECT_REF}/database/query/read-only`);
      const body = JSON.parse(call.body);
      assert.match(body.query, /^select\b/i);
      assert.equal(body.disable_statement_timeout, false);
      assert.doesNotMatch(body.query, /vault\.|cron\.|snapshot|decrypted_secret/);
    }
  }
  assert.ok(!JSON.stringify(result).includes('do-not-print'));
  assert.ok(!JSON.stringify(result).includes(environment.SUPABASE_ACCESS_TOKEN));
});

test('audit fails closed for public writes, private schema access, missing roles, disabled RLS and unsafe definer settings', async () => {
  const changes = [
    data => { data[0][0].publish_prices = true; },
    data => { data[0][1].read_scan_context = true; },
    data => { data[0][0].private_schema_usage = true; },
    data => { data[0].pop(); },
    data => { data[1][0].row_level_security_enabled = false; },
    data => { data[2][0].function_settings = ['search_path=public']; },
    data => { data[2][0].security_definer = false; },
    data => { data[2].pop(); }
  ];
  for (const change of changes) {
    const mock = fixture(true, data => { change(data); return data; });
    const result = await createSupabaseAdmin({ environment, fetchImpl: mock.fetchImpl }).check();
    assert.equal(result.passed, false);
  }
});

test('deploy sends only the freshly built scanner and preserves both existing JWT modes', async () => {
  for (const verifyJwt of [true, false]) {
    const mock = fixture(verifyJwt);
    const result = await createSupabaseAdmin({ environment, fetchImpl: mock.fetchImpl, bundle: async () => source }).deploy();
    assert.equal(result.deployed, true);
    assert.equal(result.verifyJwt, verifyJwt);
    const deployments = mock.calls.filter(call => call.url.pathname.endsWith('/functions/deploy'));
    assert.equal(deployments.length, 1);
    const call = deployments[0];
    assert.equal(call.url.search, '?slug=gold-scan');
    assert.equal(call.method, 'POST');
    assert.deepEqual([...call.body.keys()], ['metadata', 'file']);
    assert.deepEqual(JSON.parse(call.body.get('metadata')), { name: 'gold-scan', entrypoint_path: 'index.ts', verify_jwt: verifyJwt });
    const file = call.body.get('file');
    assert.equal(file.name, 'index.ts');
    assert.equal(await file.text(), source);
    assert.ok(!(await file.text()).includes(environment.SUPABASE_ACCESS_TOKEN));
  }
});

test('deploy stops before upload when the audit fails or a bundle contains the access token', async () => {
  for (const unsafeBundle of [false, true]) {
    const mock = fixture(true, data => { if (!unsafeBundle) data[0][0].publish_prices = true; return data; });
    const admin = createSupabaseAdmin({ environment, fetchImpl: mock.fetchImpl,
      bundle: async () => source + environment.SUPABASE_ACCESS_TOKEN });
    await assert.rejects(admin.deploy());
    assert.equal(mock.calls.filter(call => call.url.pathname.endsWith('/functions/deploy')).length, 0);
  }
});

test('admin refuses missing JWT metadata and changed JWT after deployment', async () => {
  const missing = createSupabaseAdmin({ environment, fetchImpl: async () => json({ slug: 'gold-scan', status: 'ACTIVE' }) });
  await assert.rejects(missing.deploy(), /JWT/);
  const mock = fixture();
  let reads = 0;
  const admin = createSupabaseAdmin({ environment, bundle: async () => source, fetchImpl: (url, options) => {
    if (url.endsWith('/functions/gold-scan') && ++reads === 2) return json({ slug: 'gold-scan', status: 'ACTIVE', verify_jwt: false });
    return mock.fetchImpl(url, options);
  } });
  await assert.rejects(admin.deploy(), /JWT sau triển khai/);
});

test('management failures and malformed responses never echo upstream content or credentials', async () => {
  const marker = 'private-marker-' + environment.SUPABASE_ACCESS_TOKEN;
  const responses = [() => json({ error: marker }, 401), () => json({ error: marker }, 403),
    () => new Response(marker, { headers: { 'Content-Type': 'text/plain' } }),
    () => new Response(JSON.stringify({ error: marker + 'x'.repeat(300_000) }), { headers: { 'Content-Type': 'application/json' } })];
  for (const response of responses) {
    await assert.rejects(createSupabaseAdmin({ environment, fetchImpl: async () => response() }).check(), error => {
      assert.ok(!error.message.includes(marker));
      return true;
    });
  }
  await assert.rejects(createSupabaseAdmin({ environment, fetchImpl: async () => { throw new Error(marker); } }).check(), error => {
    assert.ok(!error.message.includes(marker));
    return true;
  });
});

test('scanner bundle generation is available in memory without management credentials', async () => {
  const bundle = await buildSupabaseBundle();
  assert.ok(bundle.includes('Deno.serve(createGoldScanner('));
  assert.ok(!bundle.includes(environment.SUPABASE_ACCESS_TOKEN));
  assert.ok(!bundle.includes('https://api.supabase.com'));
});
