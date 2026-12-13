import { appendFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { browserScript, securePageHtml } from './build.mjs';
import { readJsonBounded, sanitizePriceSnapshot } from './data-safety.mjs';
import { buildHistory } from './history.mjs';
import { scanIntervalMs, scanSlot, scanWindowIsOpen } from './scan-window.mjs';
import { sources } from './feeds.mjs';

const { default: worker } = await import('./dist/server/index.js');
const liveOriginSetting = process.env.LIVE_PRICE_API_ORIGIN?.trim();
const liveOrigin = liveOriginSetting && URL.canParse(liveOriginSetting) ? new URL(liveOriginSetting) : null;
if (liveOriginSetting && (liveOrigin?.protocol !== 'https:' || liveOrigin.username || liveOrigin.password ||
    liveOrigin.pathname !== '/' || liveOrigin.search || liveOrigin.hash)) {
  throw new Error('LIVE_PRICE_API_ORIGIN phải là địa chỉ gốc HTTPS.');
}
const liveEndpoint = liveOrigin && new URL('/api/prices', liveOrigin).href;
const cloudSnapshot = process.env.PRICE_SNAPSHOT_URL?.trim();
if (cloudSnapshot && !/^https:\/\/storage\.googleapis\.com\/[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\/prices\.json$/.test(cloudSnapshot)) {
  throw new Error('PRICE_SNAPSHOT_URL must point to a public Cloud Storage prices.json object.');
}
const supabaseRef = process.env.GOLD_SUPABASE_REF?.trim();
const supabaseKey = process.env.GOLD_SUPABASE_PUBLISHABLE_KEY?.trim();
if ((supabaseRef || supabaseKey) && (!/^[a-z0-9]{20}$/.test(supabaseRef ?? '') ||
    !/^sb_publishable_[A-Za-z0-9_-]{20,100}$/.test(supabaseKey ?? '') || cloudSnapshot || liveEndpoint)) {
  throw new Error('Use a Supabase project reference and publishable key with no other live source configured.');
}
const supabaseRpc = supabaseRef && 'https://' + supabaseRef + '.supabase.co/rest/v1/rpc/';
const snapshotEndpoint = supabaseRpc ? supabaseRpc + 'gold_prices' : cloudSnapshot;
const onGitHub = process.env.GITHUB_ACTIONS === 'true';
const isScheduled = process.env.GITHUB_EVENT_NAME === 'schedule';
const isManual = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch';
const historyRun = process.env.GOLD_HISTORY_RUN === 'true';
const now = Date.now();

async function workflowOutput(publish) {
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, 'publish=' + publish + '\n');
  }
}

const duringScanWindow = scanWindowIsOpen(now);
if (isScheduled && !historyRun && !duringScanWindow) {
  console.log('Ngoài khung giờ quét 08:30–20:30');
  await workflowOutput(false);
  process.exit(0);
}

async function fetchSnapshot(sourceIds, requirePrices = true) {
  const response = await worker.fetch(new Request('https://localhost/api/prices'), {
    BTMC_API_KEY: process.env.BTMC_API_KEY, readPublishedBtmcKey: true, sourceIds
  });
  const snapshot = sanitizePriceSnapshot(await readJsonBounded(response), sources);
  if (liveEndpoint && snapshot.sources.some(source => source.status !== 'ok')) {
    try {
      const response = await fetch(liveEndpoint, { signal: AbortSignal.timeout(12_000) });
      if (response.ok) {
        const supplemental = sanitizePriceSnapshot(await readJsonBounded(response), sources);
        snapshot.sources = snapshot.sources.map(source => source.status === 'ok' ? source :
          supplemental.sources.find(item => item.id === source.id && item.status === 'ok' && item.rows.length) ?? source);
      }
    } catch {
      // The scheduled build can still publish quotes fetched directly.
    }
  }
  if (requirePrices && !snapshot.sources.some(source => source.status === 'ok' && source.rows.length > 0)) {
    throw new Error('Không lấy được giá từ nguồn nào. Giữ bản Pages đã xuất bản trước đó.');
  }
  return snapshot;
}

const pagesSnapshotUrl = 'https://ibrahimvu.github.io/so-vang-viet-nam/prices.json';
async function publishedSnapshot(endpoint = snapshotEndpoint || pagesSnapshotUrl) {
  const rpc = endpoint === snapshotEndpoint && supabaseRpc;
  const url = rpc ? endpoint : endpoint + '?check=' + now;
  const response = await fetch(url, {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: rpc ? { apikey: supabaseKey } : undefined
  });
  if (!response.ok) throw new Error('Không đọc được bản giá đã xuất bản để dùng cho lần triển khai này.');
  return sanitizePriceSnapshot(await readJsonBounded(response), sources);
}

const previousPages = snapshotEndpoint || onGitHub ? await publishedSnapshot(pagesSnapshotUrl).catch(() => null) : null;
const previous = snapshotEndpoint ? await publishedSnapshot().catch(error => {
  if (!previousPages) throw error;
  console.warn('Nguồn chính chưa có bản giá hợp lệ. Dùng bản công khai đã kiểm tra.');
  return previousPages;
}) : previousPages;
const lastScan = Date.parse(previousPages?.checkedAt);
const currentSlot = scanSlot(now);
if (isScheduled && !historyRun && lastScan >= currentSlot) {
  console.log('Đã có dữ liệu cho phiên quét 5 phút hiện tại.');
  await workflowOutput(false);
  process.exit(0);
}

const shouldScan = !historyRun && !snapshotEndpoint && (!onGitHub || duringScanWindow &&
  (isScheduled || isManual || !(now - lastScan < 2 * scanIntervalMs)));
let snapshot = previous;
if (shouldScan) {
  try {
    snapshot = await fetchSnapshot();
    if (previous) {
      snapshot.sources = snapshot.sources.map(source => {
        const saved = previous.sources.find(item => item.id === source.id);
        return source.rows.length || !saved?.rows.length ? source :
          { ...source, status: 'cached', rows: saved.rows, checkedAt: saved.checkedAt };
      });
    }
  } catch (error) {
    if (isScheduled || !previous) throw error;
    console.warn('Chưa lấy được giá mới. Tiếp tục dùng bản giá đã xuất bản.');
  }
}
if (!snapshot) throw new Error('Không có bản giá để xuất bản.');
if (snapshotEndpoint) {
  // Keep the external scanner and supplement brands it has not collected yet.
  const missing = sources.filter(source => !snapshot.sources.some(item => item.id === source.id &&
    item.status === 'ok' && item.rows.length && Date.parse(item.checkedAt) >= now - 15 * 60_000));
  const supplemental = missing.length && !historyRun && (!onGitHub || duringScanWindow) ?
    await fetchSnapshot(missing.map(source => source.id), false) : null;
  const combined = new Map(snapshot.sources.map(source => [source.id, source]));
  for (const source of supplemental?.sources ?? []) {
    const saved = combined.get(source.id);
    combined.set(source.id, source.rows.length || !saved?.rows.length ? source :
      { ...source, status: 'cached', rows: saved.rows, checkedAt: saved.checkedAt });
  }
  for (const saved of previousPages?.sources ?? []) {
    const source = combined.get(saved.id);
    if (saved.rows.length && (!source?.rows.length || Date.parse(saved.checkedAt) > Date.parse(source.checkedAt))) {
      combined.set(saved.id, { ...saved, status: 'cached' });
    }
  }
  snapshot = { ...snapshot, sources: [...combined.values()] };
  if (supplemental) snapshot.checkedAt = supplemental.checkedAt;
}
const collected = new Map(snapshot.sources.map(source => [source.id, source]));
snapshot.sources = sources.map(({ read, ...source }) => ({
  status: 'unavailable', checkedAt: null, rows: [], ...collected.get(source.id), ...source
}));
snapshot = sanitizePriceSnapshot(snapshot, sources);

const connectOrigins = [...new Set([liveEndpoint, snapshotEndpoint].filter(Boolean).map(url => new URL(url).origin))];
const endpointAttributes = (snapshotEndpoint ?
  'data-endpoint="' + snapshotEndpoint + '" data-fallback-endpoint="./prices.json"' :
  'data-endpoint="./prices.json"') +
  (liveEndpoint ? ' data-live-endpoint="' + liveEndpoint + '"' : '') +
  (supabaseRpc ? ' data-refresh-endpoint="' + supabaseRpc + 'gold_refresh" data-price-key="' + supabaseKey + '"' : '');
const syncDescription = liveEndpoint || supabaseRpc ?
  'Quét mỗi 5 phút từ 08:30 đến 20:30 giờ Việt Nam. Chọn Làm mới để lấy giá theo yêu cầu.' :
  'Quét mỗi 5 phút từ 08:30 đến 20:30 giờ Việt Nam.';
const html = securePageHtml(await readFile('index.html', 'utf8'), connectOrigins)
  .replace('href="/style.css?', 'href="./style.css?')
  .replace('src="/app.js?', 'src="./app.js?')
  .replace('href="/"', 'href="./"')
  .replace('data-endpoint="/api/prices"', endpointAttributes)
  .replace('Trang kiểm tra bảng giá mỗi 60 giây khi đang mở.', syncDescription);

await mkdir('dist/pages', { recursive: true });
const publicFiles = new Set(['index.html', 'style.css', 'app.js', 'history.json', 'prices.json']);
if (!(await lstat('dist/pages')).isDirectory() ||
    (await readdir('dist/pages', { withFileTypes: true })).some(entry => !entry.isFile() || !publicFiles.has(entry.name))) {
  throw new Error('Unexpected files in public output; publication refused.');
}
const history = await buildHistory(now, !isScheduled || historyRun);
await Promise.all([
  writeFile('dist/pages/index.html', html),
  writeFile('dist/pages/style.css', await readFile('style.css')),
  writeFile('dist/pages/app.js', browserScript),
  writeFile('dist/pages/history.json', JSON.stringify(history)),
  writeFile('dist/pages/prices.json', JSON.stringify(snapshot))
]);
console.log('Nguồn đã đồng bộ:', snapshot.sources.filter(source => source.status === 'ok').length);
await workflowOutput(true);
