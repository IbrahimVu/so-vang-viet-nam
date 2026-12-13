import { readJsonBounded, sanitizePriceSnapshot } from '../../../data-safety.mjs';
import { sources } from '../../../feeds.mjs';

const pagesSnapshot = 'https://ibrahimvu.github.io/so-vang-viet-nam/prices.json';

async function callRpc(project, serviceKey, name, input) {
  const headers = { apikey: serviceKey, 'Content-Type': 'application/json' };
  if (serviceKey.startsWith('eyJ')) headers.Authorization = 'Bearer ' + serviceKey;
  const response = await fetch(new URL('rest/v1/rpc/' + name, project), {
    method: 'POST', headers, body: JSON.stringify(input), redirect: 'error', signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) throw new Error('Database request failed');
  return readJsonBounded(response);
}

async function readPagesFallback() {
  try {
    const response = await fetch(pagesSnapshot, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (response.ok) return sanitizePriceSnapshot(await readJsonBounded(response), sources).sources;
  } catch {
    // Collection can still begin if the fallback is unreachable.
  }
  return [];
}

function matchingSecret(header, secret) {
  if (typeof secret !== 'string' || secret.length < 32 || secret.length > 256 || header?.length !== secret.length) return false;
  let difference = 0;
  for (let i = 0; i < secret.length; i++) difference |= header.charCodeAt(i) ^ secret.charCodeAt(i);
  return difference === 0;
}

function scannerReply(status, extraHeaders = {}) {
  return new Response(null, { status, headers: {
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extraHeaders
  } });
}

export function createGoldScanner({ environment, collect, rpc = callRpc, fallback = readPagesFallback }) {
  return async function scan(request) {
    if (request.method !== 'POST') return scannerReply(405, { Allow: 'POST' });
    if (!matchingSecret(request.headers.get('X-Gold-Scan-Secret'), environment.GOLD_SCAN_SECRET)) return scannerReply(401);
    let token;
    try { token = (await readJsonBounded(request, 1024))?.token; }
    catch { return scannerReply(400); }
    if (typeof token !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(token)) return scannerReply(400);
    try {
      const project = new URL('/', environment.SUPABASE_URL);
      if (project.protocol !== 'https:' || !/^[a-z0-9]{20}\.supabase\.co$/.test(project.hostname) ||
        project.username || project.password || project.port) throw new Error('Invalid database origin');
      const serviceKey = JSON.parse(environment.SUPABASE_SECRET_KEYS ?? '{}').default ?? environment.SUPABASE_SERVICE_ROLE_KEY;
      if (typeof serviceKey !== 'string' || !serviceKey) throw new Error('Database identity unavailable');
      const access = await rpc(project, serviceKey, 'gold_scan_context', { scan_token: token });
      if (!access) return scannerReply(409);
      if (typeof access !== 'object' || Array.isArray(access) || !Object.hasOwn(access, 'snapshot')) throw new Error('Invalid scanner context');
      const [collected, prior] = await Promise.all([
        collect(), access.snapshot ? access.snapshot.sources : fallback()
      ]);
      const snapshot = sanitizePriceSnapshot(collected, sources);
      const previous = sanitizePriceSnapshot({ checkedAt: snapshot.checkedAt, sources: prior ?? [] }, sources).sources;
      if (!snapshot.sources.some(source => source.status === 'ok' && source.rows.length)) {
        console.warn('Gold scan returned no current prices', snapshot.sources.map(({ id, reason }) => ({ id, reason })));
        return scannerReply(503);
      }
      snapshot.sources = snapshot.sources.map(source => {
        const saved = previous.find(item => item.id === source.id);
        return source.rows.length || !saved?.rows.length ? source :
          { ...source, status: 'cached', rows: saved.rows, checkedAt: saved.checkedAt };
      });
      const saved = await rpc(project, serviceKey, 'gold_publish', {
        scan_token: token, new_snapshot: sanitizePriceSnapshot(snapshot, sources)
      });
      if (typeof saved !== 'boolean') throw new Error('Invalid publication result');
      console.info('Gold scan finished', snapshot.sources.map(({ id, status, reason }) => ({ id, status, reason })));
      return scannerReply(saved ? 204 : 409);
    } catch {
      console.error('Gold scan could not be completed');
      return scannerReply(503);
    }
  };
}
