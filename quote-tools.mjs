export function normalizeQuoteSearch(value) {
  return String(value).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/đ/g, 'd')
    .replace(/(\d)[.,](?=\d)/g, '$1').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function matchesQuoteSearch(row, query) {
  const terms = normalizeQuoteSearch(query).split(' ').filter(Boolean);
  const text = normalizeQuoteSearch([row.name, row.brand, row.region].filter(Boolean).join(' '));
  return terms.every(term => text.includes(term));
}

export function compareQuotePrices(a, b, order) {
  const settings = { 'buy-high': ['buy', -1], 'sell-low': ['sell', 1], 'spread-low': ['spread', 1] };
  const setting = settings[order];
  if (!setting) return 0;
  const [field, direction] = setting;
  const first = a[field];
  const second = b[field];
  // Missing prices always follow published prices, including descending sorts.
  if (!Number.isFinite(first)) return Number.isFinite(second) ? 1 : 0;
  if (!Number.isFinite(second)) return -1;
  return direction * (first - second);
}

export function sourceHasFreshPrices(source, now = Date.now()) {
  const checkedAt = Date.parse(source.checkedAt);
  return source.status === 'ok' && Boolean(source.rows?.length) && Number.isFinite(checkedAt) &&
    checkedAt <= now + 60_000 && now - checkedAt <= 15 * 60_000;
}

export function quoteIsFresh(row, now = Date.now()) {
  if (row.cached) return false;
  if (!row.time) return true;
  const time = Date.parse(row.time);
  return Number.isFinite(time) && time <= now + 60_000 && now - time <= 86_400_000;
}
