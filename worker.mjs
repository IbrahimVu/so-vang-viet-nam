const intervalMs = 60_000;
const memory = new Map();
const inFlight = new Map();
const recentFailures = new Map();
const liveOrigin = 'https://sovang.xn--vm-rma.vn';

function securityHeaders(protocol) {
  const headers = new Headers({
    'Cache-Control': 'private, no-store',
    'Content-Security-Policy': (apiOnly ? "default-src 'none'; base-uri 'none'; form-action 'none'" : contentSecurityPolicy) + "; frame-ancestors 'none'",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'X-Robots-Tag': 'noindex, nofollow'
  });
  if (protocol === 'https:') headers.set('Strict-Transport-Security', 'max-age=31536000');
  return headers;
}

async function readSource(source, cache, base, now, env) {
  const { read, ...metadata } = source;
  const key = new Request(new URL('/.price-cache/' + source.id, base));
  let saved = memory.get(source.id);
  if (!saved && cache) {
    try {
      const response = await cache.match(key);
      if (response?.ok) {
        const input = await readJsonBounded(response);
        saved = sanitizePriceSnapshot({ checkedAt: input.checkedAt, sources: [input] }, [source]).sources[0];
      }
    } catch {}
  }
  // Reuse results only for overlapping refresh clicks and immediate retries.
  if (saved?.rows.length && now - Date.parse(saved.checkedAt) < (apiOnly ? 5000 : intervalMs)) return saved;
  const failure = recentFailures.get(source.id);
  if (failure && now - failure.at < 5000) return failure.result;

  if (inFlight.has(source.id)) return inFlight.get(source.id);
  const pending = (async () => {
    try {
      const result = await read(env);
      const checkedAt = new Date().toISOString();
      const updated = sanitizePriceSnapshot({ checkedAt, sources: [{ ...result, ...metadata, status: 'ok', checkedAt }] }, [source]).sources[0];
      if (!updated.rows.length) throw new DataSafetyError('Empty price list');
      memory.set(source.id, updated);
      recentFailures.delete(source.id);
      if (cache) {
        try {
          await cache.put(key, Response.json(updated, { headers: { 'Cache-Control': 'max-age=604800' } }));
        } catch {}
      }
      return updated;
    } catch (error) {
      const reason = ['blocked', 'timeout', 'http_error', 'bad_response'].includes(error.sourceReason) ? error.sourceReason :
        error.name === 'TimeoutError' ? 'timeout' : 'bad_response';
      console.warn('Không thể đồng bộ nguồn giá', source.id, reason);
      const result = { ...metadata,
        status: saved?.rows.length ? 'cached' : 'unavailable', reason, checkedAt: saved?.checkedAt ?? null,
        rows: saved?.rows ?? [] };
      recentFailures.set(source.id, { at: Date.now(), result });
      return result;
    }
  })();
  inFlight.set(source.id, pending);
  try { return await pending; }
  finally {
    if (inFlight.get(source.id) === pending) inFlight.delete(source.id);
  }
}

function prices(base, env) {
  const now = Date.now();
  const cache = globalThis.caches?.default;
  return Promise.all(sources.filter(source => !env?.sourceIds || env.sourceIds.includes(source.id))
    .map(source => readSource(source, cache, base, now, env)));
}

const assets = {
  '/': () => [page, 'text/html; charset=utf-8'],
  '/style.css': () => [css, 'text/css; charset=utf-8'],
  '/app.js': () => [script, 'text/javascript; charset=utf-8']
};

export default {
  async fetch(request, env) {
    const { pathname, protocol } = new URL(request.url);
    const headers = securityHeaders(protocol);
    const head = request.method === 'HEAD';
    if (request.method !== 'GET' && !head) {
      headers.set('Allow', 'GET, HEAD');
      return new Response('Phương thức không được hỗ trợ', { status: 405, headers });
    }
    if (pathname === '/api/prices') {
      if (apiOnly) {
        const origin = request.headers.get('Origin');
        if (origin && origin !== liveOrigin) return new Response(null, { status: 403, headers });
        headers.set('Access-Control-Allow-Origin', liveOrigin);
        headers.set('Vary', 'Origin');
        headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
      }
      headers.set('Content-Type', 'application/json; charset=utf-8');
      if (head) return new Response(null, { headers });
      return Response.json({ sources: await prices(request.url, env), refreshSeconds: intervalMs / 1000,
        checkedAt: new Date().toISOString() }, { headers });
    }
    if (apiOnly || !Object.hasOwn(assets, pathname)) {
      return new Response(head ? null : 'Không tìm thấy', { status: 404, headers });
    }
    const [body, type] = assets[pathname]();
    headers.set('Content-Type', type);
    return new Response(head ? null : body, { headers });
  }
};
