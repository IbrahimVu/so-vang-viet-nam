export const dataLimits = Object.freeze({
  pricesBytes: 2 * 1024 * 1024,
  historyBytes: 4 * 1024 * 1024,
  sources: 32,
  rowsPerSource: 1000,
  historyDays: 30,
  historyRowsPerDay: 1000
});

export class DataSafetyError extends Error {
  constructor(message = 'Invalid public price data') {
    super(message);
    this.name = 'DataSafetyError';
  }
}

export async function readTextBounded(message, maxBytes) {
  const length = Number(message.headers.get('Content-Length'));
  if (length > maxBytes) {
    await message.body?.cancel();
    throw new DataSafetyError('Response exceeds the size limit');
  }
  if (!message.body) throw new DataSafetyError('Empty response');
  const reader = message.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const parts = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new DataSafetyError('Response exceeds the size limit');
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  return parts.join('');
}

export async function readJsonBounded(message, maxBytes = dataLimits.pricesBytes) {
  if (!/^application\/(?:[a-z0-9.+-]+\+)?json\s*(?:;|$)/i.test(message.headers.get('Content-Type') ?? '')) {
    await message.body?.cancel();
    throw new DataSafetyError('Expected a JSON response');
  }
  const text = await readTextBounded(message, maxBytes);
  try { return JSON.parse(text); }
  catch { throw new DataSafetyError('Invalid JSON response'); }
}

function dataRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function dataText(value, maxLength, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > maxLength * 2) return null;
  const text = value.replace(/\s+/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  return text.length <= maxLength && (allowEmpty || text.length) ? text : null;
}

function dataDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < '1970-01-01') return false;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function dataTime(value, now) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/);
  if (!match || !dataDate(match[1]) || Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && time <= now + 60_000 ? new Date(time).toISOString() : null;
}

function dataMoney(value) {
  return value === null || Number.isSafeInteger(value) && value >= 500_000 && value <= 40_000_000;
}

function dataPricePair(buy, sell) {
  return dataMoney(buy) && dataMoney(sell) && (buy !== null || sell !== null) &&
    (buy === null || sell === null || buy <= sell);
}

function dataQuote(row, now) {
  if (!dataRecord(row) || !dataPricePair(row.buy, row.sell)) return null;
  const name = dataText(row.name, 180);
  const region = dataText(row.region, 80);
  const time = row.time == null ? null : dataTime(row.time, now);
  if (!name || !region || row.time != null && !time) return null;
  const kind = ['bar', 'ring', 'other'].includes(row.kind) ? row.kind : 'other';
  const product = name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const reference = row.reference === true && kind === 'bar' && /\bsjc\b/.test(product) &&
    !/nhan|nu trang|trang suc|nguyen lieu|phi sjc/.test(product);
  return { name, buy: row.buy, sell: row.sell, region, time, kind, reference };
}

// Only application-owned metadata may supply names and links. Unknown fields,
// unknown brands and private scanner metadata never enter the public snapshot.
export function sanitizePriceSnapshot(value, catalog, now = Date.now()) {
  const checkedAt = dataRecord(value) && dataTime(value.checkedAt, now);
  if (!checkedAt || !Array.isArray(value.sources) || value.sources.length > dataLimits.sources) {
    throw new DataSafetyError();
  }
  const known = new Map(catalog.map(source => [source.id, source]));
  const seen = new Set();
  const sources = [];
  for (const input of value.sources) {
    if (!dataRecord(input) || !known.has(input.id)) continue;
    if (seen.has(input.id)) throw new DataSafetyError('Duplicate price source');
    seen.add(input.id);
    const metadata = known.get(input.id);
    const sourceTime = dataTime(input.checkedAt, now);
    const rowsValid = Array.isArray(input.rows) && input.rows.length <= dataLimits.rowsPerSource;
    const stateValid = ['ok', 'cached', 'unavailable'].includes(input.status);
    const rows = rowsValid && sourceTime && stateValid && input.status !== 'unavailable' ?
      input.rows.map(row => dataQuote(row, now)).filter(Boolean) : [];
    const status = rows.length ? input.status : 'unavailable';
    const source = { id: metadata.id, name: metadata.name, url: metadata.url,
      status, checkedAt: sourceTime, rows };
    if (metadata.links?.length) source.links = [...metadata.links];
    if (input.partial === true || !rowsValid || rowsValid && rows.length < input.rows.length) source.partial = true;
    const reason = ['blocked', 'timeout', 'http_error', 'bad_response'].includes(input.reason) ? input.reason : null;
    if (reason) source.reason = reason;
    else if (status === 'unavailable' && (input.status !== 'unavailable' || !stateValid || !rowsValid)) source.reason = 'bad_response';
    sources.push(source);
  }
  const snapshot = { sources, checkedAt, refreshSeconds: 60 };
  if (value.scheduledAt != null) {
    const scheduledAt = dataTime(value.scheduledAt, now);
    if (!scheduledAt) throw new DataSafetyError('Invalid scan time');
    snapshot.scheduledAt = scheduledAt;
  }
  return snapshot;
}

const dataHistoryBrands = new Set(['sjc', 'doji', 'btmh', 'btmc', 'pnj', 'phuquy', 'mihong', 'ngoctham']);

export function sanitizeHistoryArchive(value, now = Date.now()) {
  const today = new Date(now + 7 * 60 * 60_000).toISOString().slice(0, 10);
  if (!dataRecord(value) || value.version !== 1 || !dataDate(value.end) || value.end > today || !dataRecord(value.days) ||
    Object.keys(value.days).length > dataLimits.historyDays) throw new DataSafetyError('Invalid history archive');
  const end = Date.parse(value.end + 'T00:00:00Z');
  const start = end - (dataLimits.historyDays - 1) * 86_400_000;
  const days = Object.create(null);
  for (const [date, input] of Object.entries(value.days)) {
    if (!dataDate(date) || Date.parse(date + 'T00:00:00Z') < start || date > value.end ||
      !Array.isArray(input) || input.length > dataLimits.historyRowsPerDay) continue;
    days[date] = input.flatMap(row => {
      if (!Array.isArray(row) || row.length !== 6 || !dataHistoryBrands.has(row[0]) || !dataPricePair(row[4], row[5])) return [];
      const code = dataText(row[1], 160);
      const name = dataText(row[2], 180);
      const region = dataText(row[3], 80, true);
      return code && name && region !== null ? [[row[0], code, name, region, row[4], row[5]]] : [];
    });
  }
  return { version: 1, end: value.end, days };
}
