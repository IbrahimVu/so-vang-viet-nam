import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

test('Pages supplements the existing scanner and preserves prices when a supplemental source fails', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gold-pages-'));
  try {
    for (const name of ['package.json', 'feeds.mjs', 'worker.mjs', 'build.mjs', 'build-pages.mjs',
      'scan-window.mjs', 'history.mjs', 'index.html', 'style.css', 'app.js', 'quote-tools.mjs', 'data-safety.mjs']) {
      await cp(new URL('../' + name, import.meta.url), join(directory, name));
    }
    const driver = `
      import { writeFile } from 'node:fs/promises';
      const now = Date.parse('2026-12-09T02:30:00Z');
      const RealDate = Date;
      globalThis.Date = class extends RealDate {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
      };
      const current = new Date(now - 120000).toISOString();
      const old = new Date(now - 3600000).toISOString();
      const row = { name: 'Vàng miếng SJC', buy: 13200000, sell: 13600000, secret: 'private-artifact-marker',
        region: 'Hà Nội', time: null, kind: 'bar', reference: true };
      const source = (id, status = 'ok', checkedAt = current) =>
        ({ id, name: id, status, checkedAt, url: 'https://example.com/', rows: [row] });
      const primary = { secret: 'private-artifact-marker', checkedAt: current, sources: [source('sjc'), source('pnj', 'ok', old),
        source('btmc', 'cached', old)] };
      const previousPages = { checkedAt: old, sources: [source('kim-ngan-phuc', 'ok', old)] };
      const calls = [];
      globalThis.fetch = async value => {
        const url = new URL(value);
        calls.push(url.href);
        if (url.hostname.endsWith('.supabase.co')) return Response.json(primary);
        if (url.pathname.endsWith('/prices.json')) return Response.json(previousPages);
        if (url.pathname.endsWith('/history.json')) return Response.json({ version: 1,
          end: '2026-12-08', days: { '2026-12-08': [] } });
        if (url.hostname === 'edge-api.pnj.io') return Response.json({ updateDate: '09/12/2026 09:30',
          data: [{ tensp: 'Vàng miếng SJC', masp: 'SJC', giamua: 13200, giaban: 13600 }] });
        if (url.hostname === 'nhj.com.vn') return new Response('<p>Đồng/chỉ</p><table>' +
          '<tr><th>Loại vàng</th><th>Mua vào</th><th>Bán ra</th></tr>' +
          '<tr><td>Nhẫn trơn 9999</td><td>13.200.000</td><td>13.600.000</td></tr></table>');
        return new Response('Unavailable', { status: 503 });
      };
      await import('./build-pages.mjs');
      await writeFile('calls.json', JSON.stringify(calls));
      await writeFile('dist/pages/private.env', 'private-artifact-marker');
      try {
        await import('./build-pages.mjs?unexpected-output=1');
        throw new Error('Unexpected output file was accepted');
      } catch (error) {
        if (!error.message.includes('Unexpected files in public output')) throw error;
      }
    `;
    await writeFile(join(directory, 'check.mjs'), driver);
    await promisify(execFile)(process.execPath, ['check.mjs'], { cwd: directory,
      env: { ...process.env, GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GOLD_HISTORY_RUN: 'false',
        GITHUB_OUTPUT: '', BTMC_API_KEY: '', LIVE_PRICE_API_ORIGIN: '', PRICE_SNAPSHOT_URL: '',
        GOLD_SUPABASE_REF: 'a'.repeat(20), GOLD_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_' + 'a'.repeat(30) } });
    const snapshot = JSON.parse(await readFile(join(directory, 'dist/pages/prices.json'), 'utf8'));
    const get = id => snapshot.sources.find(source => source.id === id);
    assert.equal(snapshot.sources.length, 10);
    assert.equal(get('sjc').status, 'ok');
    assert.equal(get('sjc').rows[0].buy, 13_200_000);
    assert.equal(get('pnj').status, 'ok');
    assert.equal(get('pnj').rows.length, 6);
    assert.equal(get('nhj').status, 'ok');
    assert.equal(get('nhj').rows[0].kind, 'ring');
    assert.equal(get('btmc').status, 'cached');
    assert.equal(get('btmc').rows[0].buy, 13_200_000);
    assert.equal(get('kim-ngan-phuc').status, 'cached');
    assert.equal(get('kim-ngan-phuc').rows[0].sell, 13_600_000);
    assert.ok(get('pnj').links.includes('https://giavang.pnj.com.vn/'));
    const calls = JSON.parse(await readFile(join(directory, 'calls.json'), 'utf8'));
    assert.ok(calls.some(url => url.startsWith('https://edge-api.pnj.io/')));
    assert.ok(!calls.some(url => url.startsWith('https://sjc.com.vn/')));
    const html = await readFile(join(directory, 'dist/pages/index.html'), 'utf8');
    assert.ok(html.includes('.supabase.co/rest/v1/rpc/gold_prices'));
    assert.ok(html.includes('data-fallback-endpoint="./prices.json"'));
    assert.ok(html.includes("require-trusted-types-for 'script'"));
    const script = await readFile(join(directory, 'dist/pages/app.js'), 'utf8');
    assert.ok(script.includes('https://kimnganphuc.vn/gia-vang'));
    const scriptHash = 'sha256-' + createHash('sha256').update(script).digest('base64');
    const css = await readFile(join(directory, 'dist/pages/style.css'));
    const cssHash = 'sha256-' + createHash('sha256').update(css).digest('base64');
    assert.ok(html.includes("script-src '" + scriptHash + "'"));
    assert.ok(html.includes('integrity="' + scriptHash + '"'));
    assert.ok(html.includes('integrity="' + cssHash + '"'));
    assert.match(html, /src="\.\/app\.js\?v=[a-f0-9]{32}"/);
    assert.match(html, /href="\.\/style\.css\?v=[a-f0-9]{32}"/);
    assert.ok(!JSON.stringify(snapshot).includes('private-artifact-marker'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
