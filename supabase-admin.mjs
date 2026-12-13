import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { readJsonBounded } from './data-safety.mjs';
import { buildSupabaseBundle } from './build-supabase.mjs';

// Management credentials stay in this Node-only module, outside the web bundle.
class AdminError extends Error {}
const functionNames = ['gold_prices()', 'gold_refresh()', 'gold_scan_context(uuid)', 'gold_publish(uuid,jsonb)'];

export function createSupabaseAdmin({ environment = process.env, fetchImpl = fetch, bundle = buildSupabaseBundle } = {}) {
  const token = environment.SUPABASE_ACCESS_TOKEN?.trim();
  const ref = environment.SUPABASE_PROJECT_REF || environment.GOLD_SUPABASE_REF;
  if (!token) throw new AdminError('Thiếu secret SUPABASE_ACCESS_TOKEN. Không cần chạy supabase login.');
  if (!/^sbp_(?:oauth_|v0_)?[a-f0-9]{40}$/.test(token)) throw new AdminError('SUPABASE_ACCESS_TOKEN không đúng định dạng Personal Access Token.');
  if (!/^[a-z]{20}$/.test(ref || '')) throw new AdminError('Thiếu hoặc sai SUPABASE_PROJECT_REF / GOLD_SUPABASE_REF.');

  async function request(operation, body) {
    const routes = {
      metadata: ['GET', '/functions/gold-scan'],
      query: ['POST', '/database/query/read-only'],
      deploy: ['POST', '/functions/deploy?slug=gold-scan']
    };
    const [method, path] = routes[operation];
    let response;
    try {
      response = await fetchImpl(`https://api.supabase.com/v1/projects/${ref}${path}`, {
        method, redirect: 'error', signal: AbortSignal.timeout(operation === 'deploy' ? 90_000 : 30_000),
        headers: {
          Authorization: `Bearer ${token}`, Accept: 'application/json',
          ...(operation === 'query' ? { 'Content-Type': 'application/json' } : {})
        },
        ...(body === undefined ? {} : { body: operation === 'query' ? JSON.stringify(body) : body })
      });
    } catch {
      throw new AdminError('Không kết nối được Management API Supabase. Kiểm tra quyền mạng và thử lại.');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const hint = response.status === 401 ? 'Token hết hạn, bị thu hồi hoặc không hợp lệ.'
        : response.status === 403 ? 'Token hoặc tài khoản thiếu quyền cho dự án / thao tác này.'
        : response.status === 404 ? 'Không tìm thấy dự án hoặc hàm gold-scan hiện có.'
        : response.status === 429 ? 'Đã chạm hạn mức API; thử lại sau.' : 'Kiểm tra trạng thái Supabase rồi thử lại.';
      throw new AdminError(`Supabase ${operation}: HTTP ${response.status}. ${hint}`);
    }
    try { return await readJsonBounded(response, 256 * 1024); }
    catch { throw new AdminError('Management API trả dữ liệu sai định dạng hoặc vượt giới hạn.'); }
  }

  async function metadata() {
    const result = await request('metadata');
    if (result?.slug !== 'gold-scan' || result.status !== 'ACTIVE' || typeof result.verify_jwt !== 'boolean') {
      throw new AdminError('Không xác nhận được hàm gold-scan đang hoạt động và cấu hình JWT. Dừng để tránh thay đổi cấu hình ngoài ý muốn.');
    }
    return { verifyJwt: result.verify_jwt };
  }

  async function check() {
    const current = await metadata();
    const sql = await readFile(new URL('supabase/security-check.sql', import.meta.url), 'utf8');
    // Use the first three metadata queries. Cron/Vault visibility depends on the
    // database role and must not be mistaken for missing configuration under RLS.
    const queries = sql.replace(/^\s*--.*$/gm, '').split(';').map(value => value.trim()).filter(Boolean);
    if (queries.length !== 5 || queries.some(query => !/^select\b/i.test(query))) throw new AdminError('Tệp kiểm tra bảo mật không đúng cấu trúc.');
    const results = [];
    for (const query of queries.slice(0, 3)) {
      const result = await request('query', { query, disable_statement_timeout: false });
      if (!Array.isArray(result)) throw new AdminError('Kết quả kiểm tra quyền không đúng cấu trúc.');
      results.push(result);
    }
    const [roles, tables, functions] = results;
    const checks = [
      { name: 'Quyền API và schema riêng', passed: roles.length === 3 && ['anon', 'authenticated', 'service_role'].every(role => {
        const matches = roles.filter(row => row.role_name === role);
        const row = matches[0];
        return matches.length === 1 && typeof row.private_schema_usage === 'boolean' &&
          (role === 'service_role' || row.private_schema_usage === false) &&
          (role === 'service_role' ? typeof row.read_prices === 'boolean' && typeof row.request_refresh === 'boolean'
            : row.read_prices === (role === 'anon') && row.request_refresh === (role === 'anon')) &&
          row.read_scan_context === (role === 'service_role') && row.publish_prices === (role === 'service_role');
      }) },
      { name: 'RLS bảng lưu giá', passed: tables.length === 1 && tables[0].row_level_security_enabled === true },
      { name: 'SECURITY DEFINER và search_path', passed: functions.length === 4 && functionNames.every(name => {
        const matches = functions.filter(row => row.function_name === name || row.function_name === `public.${name}`);
        return matches.length === 1 && matches[0].security_definer === true &&
          Array.isArray(matches[0].function_settings) && matches[0].function_settings.some(value => /^search_path=(?:"")?$/.test(value));
      }) }
    ];
    // Return only locally defined labels and booleans; never raw API or SQL output.
    return { passed: checks.every(item => item.passed), verifyJwt: current.verifyJwt, checks };
  }

  async function deploy() {
    const before = await check();
    if (!before.passed) throw new AdminError('Dừng triển khai: kiểm tra cấu hình backend chưa đạt. Chạy lệnh check để xem mục cần sửa.');
    const source = await bundle();
    if (typeof source !== 'string' || !source.includes('Deno.serve(createGoldScanner(') || Buffer.byteLength(source) > 2 * 1024 * 1024 || source.includes(token)) {
      throw new AdminError('Bundle gold-scan không hợp lệ hoặc chứa Access Token.');
    }
    const body = new FormData();
    body.set('metadata', JSON.stringify({ name: 'gold-scan', entrypoint_path: 'index.ts', verify_jwt: before.verifyJwt }));
    body.set('file', new Blob([source], { type: 'application/typescript' }), 'index.ts');
    await request('deploy', body);
    const after = await metadata();
    if (after.verifyJwt !== before.verifyJwt) throw new AdminError('Cấu hình JWT sau triển khai khác trước; cần kiểm tra ngay.');
    return { deployed: true, verifyJwt: after.verifyJwt };
  }
  return { check, deploy };
}

export async function runSupabaseAdmin(args = process.argv.slice(2), options) {
  if (args.length !== 1 || !['check', 'deploy'].includes(args[0])) {
    throw new AdminError('Cách dùng: node supabase-admin.mjs check|deploy. Đặt SUPABASE_ACCESS_TOKEN và SUPABASE_PROJECT_REF qua môi trường bảo mật.');
  }
  return createSupabaseAdmin(options)[args[0]]();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await runSupabaseAdmin();
    if (result.checks) {
      for (const item of result.checks) console.log(`${item.passed ? 'PASS' : 'FAIL'}: ${item.name}`);
      process.exitCode = result.passed ? 0 : 1;
    } else console.log('Đã triển khai gold-scan và xác nhận giữ nguyên cấu hình JWT.');
  } catch (error) {
    console.error(error instanceof AdminError ? error.message : 'Thao tác Supabase thất bại; không hiển thị chi tiết có thể chứa thông tin nhạy cảm.');
    process.exitCode = 1;
  }
}
