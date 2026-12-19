var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// dist/server/index.js
var dataLimits = Object.freeze({
  pricesBytes: 2 * 1024 * 1024,
  historyBytes: 4 * 1024 * 1024,
  sources: 32,
  rowsPerSource: 1e3,
  historyDays: 30,
  historyRowsPerDay: 1e3
});
var DataSafetyError = class extends Error {
  static {
    __name(this, "DataSafetyError");
  }
  constructor(message = "Invalid public price data") {
    super(message);
    this.name = "DataSafetyError";
  }
};
async function readTextBounded(message, maxBytes) {
  const length = Number(message.headers.get("Content-Length"));
  if (length > maxBytes) {
    await message.body?.cancel();
    throw new DataSafetyError("Response exceeds the size limit");
  }
  if (!message.body) throw new DataSafetyError("Empty response");
  const reader = message.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parts = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new DataSafetyError("Response exceeds the size limit");
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
  } catch (error) {
    await reader.cancel().catch(() => {
    });
    throw error;
  } finally {
    reader.releaseLock();
  }
  return parts.join("");
}
__name(readTextBounded, "readTextBounded");
async function readJsonBounded(message, maxBytes = dataLimits.pricesBytes) {
  if (!/^application\/(?:[a-z0-9.+-]+\+)?json\s*(?:;|$)/i.test(message.headers.get("Content-Type") ?? "")) {
    await message.body?.cancel();
    throw new DataSafetyError("Expected a JSON response");
  }
  const text = await readTextBounded(message, maxBytes);
  try {
    return JSON.parse(text);
  } catch {
    throw new DataSafetyError("Invalid JSON response");
  }
}
__name(readJsonBounded, "readJsonBounded");
function dataRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
__name(dataRecord, "dataRecord");
function dataText(value, maxLength, allowEmpty = false) {
  if (typeof value !== "string" || value.length > maxLength * 2) return null;
  const text = value.replace(/\s+/g, " ").replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  return text.length <= maxLength && (allowEmpty || text.length) ? text : null;
}
__name(dataText, "dataText");
function dataDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < "1970-01-01") return false;
  const time = Date.parse(value + "T00:00:00Z");
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}
__name(dataDate, "dataDate");
function dataTime(value, now) {
  if (typeof value !== "string") return null;
  const match = value.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/);
  if (!match || !dataDate(match[1]) || Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && time <= now + 6e4 ? new Date(time).toISOString() : null;
}
__name(dataTime, "dataTime");
function dataMoney(value) {
  return value === null || Number.isSafeInteger(value) && value >= 5e5 && value <= 4e7;
}
__name(dataMoney, "dataMoney");
function dataPricePair(buy, sell) {
  return dataMoney(buy) && dataMoney(sell) && (buy !== null || sell !== null) && (buy === null || sell === null || buy <= sell);
}
__name(dataPricePair, "dataPricePair");
function dataQuote(row, now) {
  if (!dataRecord(row) || !dataPricePair(row.buy, row.sell)) return null;
  const name = dataText(row.name, 180);
  const region = dataText(row.region, 80);
  const time = row.time == null ? null : dataTime(row.time, now);
  if (!name || !region || row.time != null && !time) return null;
  const kind = ["bar", "ring", "other"].includes(row.kind) ? row.kind : "other";
  const product = name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const reference = row.reference === true && kind === "bar" && /\bsjc\b/.test(product) && !/nhan|nu trang|trang suc|nguyen lieu|phi sjc/.test(product);
  return { name, buy: row.buy, sell: row.sell, region, time, kind, reference };
}
__name(dataQuote, "dataQuote");
function sanitizePriceSnapshot(value, catalog, now = Date.now()) {
  const checkedAt = dataRecord(value) && dataTime(value.checkedAt, now);
  if (!checkedAt || !Array.isArray(value.sources) || value.sources.length > dataLimits.sources) {
    throw new DataSafetyError();
  }
  const known = new Map(catalog.map((source) => [source.id, source]));
  const seen = /* @__PURE__ */ new Set();
  const sources2 = [];
  for (const input of value.sources) {
    if (!dataRecord(input) || !known.has(input.id)) continue;
    if (seen.has(input.id)) throw new DataSafetyError("Duplicate price source");
    seen.add(input.id);
    const metadata = known.get(input.id);
    const sourceTime = dataTime(input.checkedAt, now);
    const rowsValid = Array.isArray(input.rows) && input.rows.length <= dataLimits.rowsPerSource;
    const stateValid = ["ok", "cached", "unavailable"].includes(input.status);
    const rows = rowsValid && sourceTime && stateValid && input.status !== "unavailable" ? input.rows.map((row) => dataQuote(row, now)).filter(Boolean) : [];
    const status = rows.length ? input.status : "unavailable";
    const source = {
      id: metadata.id,
      name: metadata.name,
      url: metadata.url,
      status,
      checkedAt: sourceTime,
      rows
    };
    if (metadata.links?.length) source.links = [...metadata.links];
    if (input.partial === true || !rowsValid || rowsValid && rows.length < input.rows.length) source.partial = true;
    const reason = ["blocked", "timeout", "http_error", "bad_response"].includes(input.reason) ? input.reason : null;
    if (reason) source.reason = reason;
    else if (status === "unavailable" && (input.status !== "unavailable" || !stateValid || !rowsValid)) source.reason = "bad_response";
    sources2.push(source);
  }
  const snapshot = { sources: sources2, checkedAt, refreshSeconds: 60 };
  if (value.scheduledAt != null) {
    const scheduledAt = dataTime(value.scheduledAt, now);
    if (!scheduledAt) throw new DataSafetyError("Invalid scan time");
    snapshot.scheduledAt = scheduledAt;
  }
  return snapshot;
}
__name(sanitizePriceSnapshot, "sanitizePriceSnapshot");
var dataHistoryBrands = /* @__PURE__ */ new Set(["sjc", "doji", "btmh", "btmc", "pnj", "phuquy", "mihong", "ngoctham"]);
function sanitizeHistoryArchive(value, now = Date.now()) {
  const today = new Date(now + 7 * 60 * 6e4).toISOString().slice(0, 10);
  if (!dataRecord(value) || value.version !== 1 || !dataDate(value.end) || value.end > today || !dataRecord(value.days) || Object.keys(value.days).length > dataLimits.historyDays) throw new DataSafetyError("Invalid history archive");
  const end = Date.parse(value.end + "T00:00:00Z");
  const start = end - (dataLimits.historyDays - 1) * 864e5;
  const days = /* @__PURE__ */ Object.create(null);
  for (const [date, input] of Object.entries(value.days)) {
    if (!dataDate(date) || Date.parse(date + "T00:00:00Z") < start || date > value.end || !Array.isArray(input) || input.length > dataLimits.historyRowsPerDay) continue;
    days[date] = input.flatMap((row) => {
      if (!Array.isArray(row) || row.length !== 6 || !dataHistoryBrands.has(row[0]) || !dataPricePair(row[4], row[5])) return [];
      const code = dataText(row[1], 160);
      const name = dataText(row[2], 180);
      const region = dataText(row[3], 80, true);
      return code && name && region !== null ? [[row[0], code, name, region, row[4], row[5]]] : [];
    });
  }
  return { version: 1, end: value.end, days };
}
__name(sanitizeHistoryArchive, "sanitizeHistoryArchive");
var zones = [
  ["00", "TP. H\u1ED3 Ch\xED Minh"],
  ["07", "C\u1EA7n Th\u01A1"],
  ["11", "H\xE0 N\u1ED9i"],
  ["13", "\u0110\xE0 N\u1EB5ng"],
  ["14", "T\xE2y Nguy\xEAn"],
  ["21", "\u0110\xF4ng Nam B\u1ED9"]
];
var maxFeedBytes = 2 * 1024 * 1024;
var sjcUrl = "https://sjc.com.vn/gia-vang-online";
var sjcChartUrl = "https://sjc.com.vn/bieu-do-gia-vang";
var sjcPriceUrl = "https://sjc.com.vn/GoldPrice/Services/PriceService.ashx?method=GetCurrentGoldPricesByBranch&BranchId=1";
var btmcUrl = "https://btmc.vn/gia-vang-theo-ngay.html";
var btmcTableUrl = "https://btmc.vn/Home/BGiaVang";
var btmcChartUrl = "https://btmc.vn/bieu-do-gia-vang.html?t=ngay";
async function fetchFeed(url) {
  const response = await fetch(url, {
    headers: { Accept: "application/json, text/html;q=0.9, application/xml;q=0.8", "Cache-Control": "no-cache" },
    redirect: "manual",
    signal: AbortSignal.timeout(8500)
  });
  if (!response.ok || !response.body || Number(response.headers.get("Content-Length")) > maxFeedBytes) {
    await response.body?.cancel();
    const error = new Error("Source response rejected");
    error.sourceReason = response.status === 403 ? "blocked" : !response.ok ? "http_error" : "bad_response";
    throw error;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxFeedBytes) {
        await reader.cancel();
        throw new Error("Source response exceeds the size limit");
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    reader.releaseLock();
  }
  parts.push(decoder.decode());
  return parts.join("");
}
__name(fetchFeed, "fetchFeed");
function plain(value) {
  return value.replace(/<[^>]+>/g, " ").replace(/&#(x[\da-f]+|\d+);/gi, (_, code) => {
    const number = code[0].toLowerCase() === "x" ? parseInt(code.slice(1), 16) : Number(code);
    return number <= 1114111 ? String.fromCodePoint(number) : "";
  }).replace(/&nbsp;|&#160;/gi, " ").replace(/&amp;/gi, "&").replace(/\s+/g, " ").trim();
}
__name(plain, "plain");
function ascii(value) {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/đ/g, "d");
}
__name(ascii, "ascii");
function quoteTime(value) {
  if (typeof value !== "string") return null;
  if (/T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value) && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  const date = value.match(/(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  const iso = value.match(/(\d{4})-(\d{2})-(\d{2})/);
  const time = value.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i);
  if (!date && !iso || !time) return null;
  const [, year, month, day2] = iso || [null, date[3], date[2].padStart(2, "0"), date[1].padStart(2, "0")];
  const hours = time[4] ? Number(time[1]) % 12 + (time[4].toUpperCase() === "PM" ? 12 : 0) : Number(time[1]);
  const millis = Date.parse(year + "-" + month + "-" + day2 + "T" + String(hours).padStart(2, "0") + ":" + time[2] + ":" + (time[3] ?? "00") + "+07:00");
  return Number.isFinite(millis) ? new Date(millis).toISOString() : null;
}
__name(quoteTime, "quoteTime");
function parsePrice(value, scale) {
  if (value == null || !/^(?:\d+|\d{1,3}(?:[.,]\d{3})+)$/.test(String(value).trim())) return null;
  const result = Number(String(value).replace(/[.,]/g, "")) * scale;
  return result >= 5e5 && result <= 4e7 ? result : null;
}
__name(parsePrice, "parsePrice");
function quote(name, buy, sell, scale, region, time, kind, reference) {
  if (typeof name !== "string") return null;
  name = name.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  if (!name || name.length > 180) return null;
  const product = ascii(name);
  const unitPriceBuy = parsePrice(buy, scale);
  const unitPriceSell = parsePrice(sell, scale);
  if (!unitPriceBuy && !unitPriceSell || unitPriceBuy && unitPriceSell && unitPriceBuy > unitPriceSell) return null;
  return {
    name,
    buy: unitPriceBuy,
    sell: unitPriceSell,
    region,
    time,
    kind: kind ?? (/nhan\b/.test(product) ? "ring" : /mieng|\bsjc\b/.test(product) ? "bar" : "other"),
    reference: reference ?? (/\bsjc\b/.test(product) && !/phi sjc|nhan|nu trang|nguyen lieu/.test(product))
  };
}
__name(quote, "quote");
function tableRows(html) {
  return Array.from(html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi), (match) => Array.from(match[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi), (cell) => plain(cell[1])));
}
__name(tableRows, "tableRows");
function readPublicBoard(html, region) {
  const content = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "").replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  const text = ascii(plain(content));
  const units = [...text.matchAll(/(?:(1[.,]000|nghin|ngan)\s*)?(?:vnd|dong|d|₫)\s*\/\s*(chi|luong)/g)];
  const scales = new Set(units.map(([, thousands, weight]) => (thousands ? 1e3 : 1) / (weight === "luong" ? 10 : 1)));
  if (scales.size !== 1) throw new Error("Price board unit could not be verified");
  const scale = [...scales][0];
  const timing = plain(content).match(/(?:cập nhật|thời điểm)[\s\S]{0,100}?(?:\d{1,2}[/-]\d{1,2}[/-]\d{4}[\s\S]{0,30}?\d{1,2}:\d{2}(?::\d{2})?|\d{1,2}:\d{2}(?::\d{2})?[\s\S]{0,30}?\d{1,2}[/-]\d{1,2}[/-]\d{4})/i);
  const time = quoteTime(timing?.[0]);
  const rows = [];
  for (const [table] of content.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)) {
    let columns;
    for (const [, body] of table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [...body.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(([, cell]) => plain(cell));
      const labels = cells.map(ascii);
      const buy = labels.findIndex((label) => /\bmua(?: vao)?\b/.test(label));
      const sell = labels.findIndex((label) => /\bban(?: ra)?\b/.test(label));
      if (buy >= 0 && sell >= 0) {
        const name2 = labels.findIndex((label) => /(?:loai|san pham|ten vang|ten hang)/.test(label));
        columns = name2 >= 0 ? { name: name2, buy, sell, count: cells.length } : null;
        continue;
      }
      if (!columns || cells.length !== columns.count) continue;
      const name = cells[columns.name];
      if (!/vang|nhan|sjc|kim|999|24k/.test(ascii(name))) continue;
      const row = quote(name, cells[columns.buy], cells[columns.sell], scale, region, time);
      if (row) rows.push(row);
    }
  }
  if (!rows.length) throw new Error("No readable public price board");
  return { rows };
}
__name(readPublicBoard, "readPublicBoard");
async function publicBoard(url, region) {
  return readPublicBoard(await fetchFeed(url), region);
}
__name(publicBoard, "publicBoard");
async function pnj() {
  const results = await Promise.allSettled(zones.map(async ([zone, region]) => {
    const payload = JSON.parse(await fetchFeed("https://edge-api.pnj.io/ecom-frontend/v1/get-gold-price?zone=" + zone));
    const rows = payload.data.map((item) => quote(
      item.tensp,
      item.giamua,
      item.giaban,
      1e3,
      region,
      quoteTime(payload.updateDate),
      void 0,
      item.masp === "SJC"
    )).filter(Boolean);
    if (!rows.length) throw new Error("Empty PNJ region");
    return rows;
  }));
  return {
    rows: results.flatMap((result) => result.status === "fulfilled" ? result.value : []),
    partial: results.some((result) => result.status === "rejected")
  };
}
__name(pnj, "pnj");
async function phuQuyGroup() {
  const html = await fetchFeed("https://phuquygroup.vn/");
  const time = quoteTime(plain(html.match(/<p\b[^>]*class="update-time"[^>]*>(.*?)<\/p>/is)?.[1] ?? ""));
  const rows = Array.from(html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi), ([, row]) => {
    const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((cell) => plain(cell[1]));
    const [name, buy, sell] = cells;
    if (!name || !/^vàng|^nhẫn|^phú quý/i.test(name)) return null;
    return quote(name, buy, sell, 1, "B\u1EA3ng gi\xE1 Ph\xFA Qu\xFD", time);
  }).filter(Boolean);
  return { rows };
}
__name(phuQuyGroup, "phuQuyGroup");
async function phuQuy() {
  try {
    const result = await phuQuyGroup();
    if (result.rows.length) return result;
  } catch {
  }
  return publicBoard("https://phuquy.com.vn/bang-gia/vang", "B\u1EA3ng gi\xE1 Ph\xFA Qu\xFD");
}
__name(phuQuy, "phuQuy");
async function btmcBoard(url) {
  const html = await fetchFeed(url);
  const table = html.match(/<table\b[^>]*class="[^"]*\bbd_price_home\b[^"]*"[^>]*>[\s\S]*?<\/table>/i);
  if (!table || !/ĐVT\s+1\s*=\s*1\.000\s*VNĐ/i.test(plain(html))) {
    throw new Error("BTMC price table or unit could not be verified");
  }
  const timing = plain(html).match(/Cập nhật lúc:?\s*\d{1,2}\/\d{1,2}\/\d{4}\s+\d{1,2}:\d{2}(?::\d{2})?/i);
  const time = quoteTime(timing?.[0]);
  if (!time) {
    const dateControl = html.match(/<input\b[^>]*\bid="datepicker11"[^>]*>/i)?.[0] ?? "";
    const date = dateControl.match(/\bvalue="(\d{2}\/\d{2}\/\d{4})"/i)?.[1];
    const today = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Ho_Chi_Minh" }).format();
    if (url !== btmcUrl || date !== today) throw new Error("BTMC date could not be verified");
  }
  const rows = tableRows(table[0]).map((cells) => {
    const prices2 = ascii(cells.at(-1) ?? "") === "xem chi tiet" ? cells.slice(0, -1) : cells;
    const [name, , buy, sell] = prices2.slice(-4);
    if (!name || !/^(vàng|nhẫn|quà mừng|trang sức vàng)/i.test(name)) return null;
    return quote(name, buy, sell, 1e3, "H\xE0 N\u1ED9i", time);
  }).filter(Boolean);
  if (!rows.length) throw new Error("Empty BTMC price table");
  return { rows };
}
__name(btmcBoard, "btmcBoard");
async function btmc(env) {
  let primaryError;
  try {
    return await btmcBoard(btmcTableUrl);
  } catch (error) {
    primaryError = error;
  }
  const boards = await Promise.allSettled([btmcChartUrl, btmcUrl].map(btmcBoard));
  const available = boards.filter((board) => board.status === "fulfilled").map((board) => board.value);
  available.sort((first, second) => (Date.parse(second.rows[0].time) || 0) - (Date.parse(first.rows[0].time) || 0));
  if (available.length) return available[0];
  let apiKey = env?.BTMC_API_KEY;
  if (!apiKey && env?.readPublishedBtmcKey) {
    try {
      const docs = await fetchFeed("https://btmc.vn/thong-tin/tai-lieu-api/api-gia-vang-17784.html");
      apiKey = docs.match(/getpricebtmc\?key=([a-z0-9]{20,60})/i)?.[1];
    } catch {
    }
  }
  if (apiKey) {
    try {
      const endpoint = new URL("https://api.btmc.vn/api/BTMCAPI/getpricebtmc");
      endpoint.searchParams.set("key", apiKey);
      const payload = JSON.parse(await fetchFeed(endpoint));
      const rows = payload.DataList.Data.map((item) => {
        const id = item["@row"];
        const name = item["@n_" + id];
        if (typeof name !== "string" || !/^(vàng|nhẫn|quà mừng|trang sức vàng|bản vàng)/i.test(name)) return null;
        return quote(name, item["@pb_" + id], item["@ps_" + id], 1, "H\xE0 N\u1ED9i", quoteTime(item["@d_" + id]));
      }).filter(Boolean);
      if (rows.length) return { rows };
    } catch {
    }
  }
  throw primaryError;
}
__name(btmc, "btmc");
async function miHong() {
  const payload = JSON.parse(await fetchFeed("https://api.mihong.com/v1/gold-prices?market=domestic"));
  return { rows: payload.map((item) => quote(
    item.code === "SJC" ? "V\xE0ng mi\u1EBFng SJC" : "V\xE0ng " + item.code,
    item.buyingPrice,
    item.sellingPrice,
    1,
    "TP. H\u1ED3 Ch\xED Minh",
    quoteTime(item.dateTime),
    item.code === "SJC" ? "bar" : "other",
    item.code === "SJC"
  )).filter(Boolean) };
}
__name(miHong, "miHong");
async function btmh() {
  const html = await fetchFeed("https://baotinmanhhai.vn/bang-gia-vang");
  const table = html.split('id="gold_price_table-49"')[1]?.split('id="quick_buy-')[0] ?? "";
  if (!table.includes("\u0110\u01A1n v\u1ECB t\xEDnh (\u0110VT): ch\u1EC9") || !table.includes("\u0110\u01A1n gi\xE1 (ngh\xECn VN\u0110)")) {
    throw new Error("Unknown BTMH unit");
  }
  const time = quoteTime(plain(table.slice(table.lastIndexOf("C\u1EADp nh\u1EADt l\xFAc"), -1)));
  const rows = table.split('role="row">').slice(1).map((body) => {
    const [name, , buy, sell] = [...body.matchAll(/<span\b[^>]*>([\s\S]*?)<\/span>/gi)].map((cell) => plain(cell[1]));
    if (!name || /tiểu kim cát/i.test(name)) return null;
    return quote(name, buy, sell, 1e3, "B\u1EA3ng gi\xE1 BTMH", time);
  }).filter(Boolean);
  return { rows };
}
__name(btmh, "btmh");
async function sjcOnline() {
  const payload = JSON.parse(await fetchFeed(sjcPriceUrl));
  const time = quoteTime(payload.latestDate);
  if (payload.success !== true || !time || !Array.isArray(payload.data)) throw new Error("Invalid SJC price response");
  const value = /* @__PURE__ */ __name((amount2) => Number.isSafeInteger(amount2) ? amount2 : null, "value");
  const rows = payload.data.map((item) => {
    if (typeof item?.BranchName !== "string" || !item.BranchName.trim()) return null;
    const branch = item.BranchName.trim();
    const region = branch === "H\u1ED3 Ch\xED Minh" ? "TP. H\u1ED3 Ch\xED Minh" : branch;
    return quote(item.TypeName, value(item.BuyValue), value(item.SellValue), 0.1, region, time);
  }).filter(Boolean);
  if (!rows.length) throw new Error("Empty SJC price response");
  return { rows };
}
__name(sjcOnline, "sjcOnline");
async function sjcChart() {
  const html = await fetchFeed(sjcChartUrl);
  const time = quoteTime(plain(html).match(/(?:cập nhật|thời điểm)[\s\S]{0,80}/i)?.[0]);
  const table = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)].find(([, value]) => /nghin dong\s*\/\s*luong.*mua.*ban/.test(ascii(plain(value))));
  if (!table) throw new Error("No official SJC table");
  const title = ascii(plain(html));
  const perLuong = /(?:1[.,]000|nghin)\s*(?:vnd|dong|d)\s*\/\s*luong/.test(title);
  const perChi = /(?:1[.,]000|nghin)\s*(?:vnd|dong|d)\s*\/\s*chi/.test(title);
  if (perLuong === perChi) throw new Error("Unknown SJC unit");
  return { rows: tableRows(table[1]).map(([, label, buy, sell]) => {
    if (!label) return null;
    const amount2 = /* @__PURE__ */ __name((value) => value?.match(/^\s*(\d[\d.,]*)(?:\s*[+-]\s*[\d.,]+)?\s*$/)?.[1], "amount");
    const isProduct = /vang|nhan|nu trang/i.test(ascii(label));
    return quote(
      isProduct ? label : "V\xE0ng mi\u1EBFng SJC",
      amount2(buy),
      amount2(sell),
      perLuong ? 100 : 1e3,
      isProduct ? "B\u1EA3ng gi\xE1 SJC" : label,
      time
    );
  }).filter(Boolean) };
}
__name(sjcChart, "sjcChart");
async function sjc() {
  try {
    return await sjcOnline();
  } catch (error) {
    const chart = await sjcChart().catch(() => null);
    if (chart?.rows.length) return chart;
    throw error;
  }
}
__name(sjc, "sjc");
async function doji() {
  const { data } = JSON.parse(await fetchFeed("https://banggia.doji.vn/api/TablePrice/GetTablePrice"));
  const publicKey = "7a4b8c3d1e9f2a5b6c0d4e8f3a7b1c5d9e2f6a0b4c8d3e7f1a5b9c2d6e0f4a8b";
  const keyBytes = Uint8Array.from(publicKey.match(/../g), (hex) => parseInt(hex, 16));
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-CBC", false, ["decrypt"]);
  const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
  const decrypted = await crypto.subtle.decrypt({ name: "AES-CBC", iv: bytes.slice(0, 16) }, key, bytes.slice(16));
  const payload = JSON.parse(new TextDecoder().decode(decrypted));
  return { rows: payload.filter((item) => item.type === "G" && item.isActive).map((item) => quote(
    item.materialName,
    item.priceDojiBuyIn,
    item.priceDojiSellOut,
    1e3,
    "B\u1EA3ng gi\xE1 DOJI",
    null,
    void 0,
    item.materialCode === "01"
  )).filter(Boolean) };
}
__name(doji, "doji");
async function ngocTham() {
  const payload = JSON.parse(await fetchFeed("https://ngoctham.com/ajax/proxy_banggia.php"));
  return { rows: payload.chitiet.map((item) => quote(
    item.loaivang,
    Number(item.chihiengiamua) === 1 ? null : item.giamua,
    Number(item.chihiengiaban) === 1 ? null : item.giaban,
    1,
    "B\u1EA3ng gi\xE1 Ng\u1ECDc Th\u1EA9m",
    quoteTime(payload.date)
  )).filter(Boolean) };
}
__name(ngocTham, "ngocTham");
var sources = [
  { id: "sjc", name: "SJC", url: sjcUrl, read: sjc },
  { id: "doji", name: "DOJI", url: "https://banggia.doji.vn/", links: ["https://banggia.doji.vn/gold-price"], read: doji },
  { id: "pnj", name: "PNJ", url: "https://www.pnj.com.vn/site/gia-vang", links: ["https://giavang.pnj.com.vn/"], read: pnj },
  { id: "btmc", name: "B\u1EA3o T\xEDn Minh Ch\xE2u", url: btmcUrl, links: [btmcTableUrl], read: btmc },
  { id: "phu-quy", name: "Ph\xFA Qu\xFD", url: "https://phuquygroup.vn/", links: ["https://phuquy.com.vn/bang-gia/vang"], read: phuQuy },
  { id: "mi-hong", name: "Mi H\u1ED3ng", url: "https://mihong.vn/gia-vang-trong-nuoc", links: ["https://www.mihong.com/gia-vang-trong-nuoc"], read: miHong },
  { id: "btmh", name: "B\u1EA3o T\xEDn M\u1EA1nh H\u1EA3i", url: "https://baotinmanhhai.vn/bang-gia-vang", read: btmh },
  { id: "ngoc-tham", name: "Ng\u1ECDc Th\u1EA9m", url: "https://ngoctham.com/bang-gia-vang/", read: ngocTham },
  { id: "nhj", name: "NHJ", url: "https://nhj.com.vn/", read: /* @__PURE__ */ __name(() => publicBoard("https://nhj.com.vn/", "B\u1EA3ng gi\xE1 NHJ"), "read") },
  { id: "kim-ngan-phuc", name: "Kim Ng\xE2n Ph\xFAc", url: "https://kimnganphuc.vn/gia-vang", read: /* @__PURE__ */ __name(() => publicBoard("https://kimnganphuc.vn/gia-vang", "B\u1EA3ng gi\xE1 Kim Ng\xE2n Ph\xFAc"), "read") }
];
var archive = "https://giavang.day/lich-su/";
var published = "https://sovang.xn--vm-rma.vn/history.json";
var brands = /* @__PURE__ */ new Set(["sjc", "doji", "btmh", "btmc", "pnj", "phuquy", "mihong", "ngoctham"]);
var day = 864e5;
var vietnamDay = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Ho_Chi_Minh" });
function clean(html) {
  return html.replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&nbsp;/g, " ").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').trim();
}
__name(clean, "clean");
function amount(cell) {
  const text = cell?.match(/<span class="num-full">([\d.]+)<\/span>/)?.[1];
  const price = Number(text?.replaceAll(".", ""));
  return Number.isInteger(price) && price >= 5e5 && price <= 4e7 ? price : null;
}
__name(amount, "amount");
function readArchive(html, date) {
  if (!html.includes('<link rel="canonical" href="' + archive + date + '">')) return [];
  const quotes = /* @__PURE__ */ new Map();
  for (const [, brand, table] of html.matchAll(/<section class="term-histcard" data-source="([a-z]+)"[^>]*>([\s\S]*?)<\/section>/g)) {
    if (!brands.has(brand) || !table.includes("Lo\u1EA1i v\xE0ng \xB7 \u0111/ch\u1EC9")) continue;
    for (const [, code, line] of table.matchAll(/<tr data-gold-type="([^"]+)"[^>]*>([\s\S]*?)<\/tr>/g)) {
      const cells = [...line.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(([, cell]) => cell);
      const area = cells[0]?.match(/<span class="cell-dim">\s*—\s*(.*?)<\/span>/s);
      const region = area ? clean(area[1]) : "";
      const name = clean(area ? cells[0].replace(area[0], "") : cells[0] ?? "");
      const buy = amount(cells[1]);
      const sell = amount(cells[2]);
      if (!name || name.length > 160 || code.length > 160 || region.length > 60 || buy == null && sell == null || buy != null && sell != null && buy > sell) continue;
      quotes.set(JSON.stringify([brand, code, region]), [brand, code, name, region, buy, sell]);
    }
  }
  return [...quotes.values()];
}
__name(readArchive, "readArchive");
async function get(url) {
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(8e3) });
  if (!response.ok) throw new Error("Archive HTTP " + response.status);
  return response;
}
__name(get, "get");
async function buildHistory(now, refresh = true, saved) {
  const end = vietnamDay.format(now - day);
  const dates = Array.from({ length: 30 }, (_, i) => vietnamDay.format(now - (30 - i) * day));
  const previous = saved !== void 0 ? saved : await get(published).then(async (response) => sanitizeHistoryArchive(await readJsonBounded(response, dataLimits.historyBytes), now)).catch(() => null);
  const days = Object.fromEntries(dates.filter((date) => previous?.version === 1 && Array.isArray(previous.days?.[date])).map((date) => [date, previous.days[date]]));
  if (!refresh && Object.keys(days).length) return { version: 1, end, days };
  const pending = dates.filter((date, i) => !days[date]?.length || i >= dates.length - 3);
  for (let i = 0; i < pending.length; i += 4) {
    await Promise.all(pending.slice(i, i + 4).map(async (date) => {
      try {
        const rows = readArchive(await readTextBounded(await get(archive + date), dataLimits.historyBytes), date);
        if (rows.length) {
          const combined = /* @__PURE__ */ new Map();
          for (const row of [...days[date] ?? [], ...rows]) {
            combined.set(JSON.stringify([row[0], row[1], row[3]]), row);
          }
          days[date] = [...combined.values()];
        }
      } catch {
      }
    }));
  }
  return sanitizeHistoryArchive({ version: 1, end, days }, now);
}
__name(buildHistory, "buildHistory");
var intervalMs = 6e4;
var memory = /* @__PURE__ */ new Map();
var inFlight = /* @__PURE__ */ new Map();
var recentFailures = /* @__PURE__ */ new Map();
var liveOrigin = "https://sovang.xn--vm-rma.vn";
function securityHeaders(protocol) {
  const headers = new Headers({
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": (apiOnly ? "default-src 'none'; base-uri 'none'; form-action 'none'" : contentSecurityPolicy) + "; frame-ancestors 'none'",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "X-Robots-Tag": "noindex, nofollow"
  });
  if (protocol === "https:") headers.set("Strict-Transport-Security", "max-age=31536000");
  return headers;
}
__name(securityHeaders, "securityHeaders");
async function readSource(source, cache, base, now, env) {
  const { read, ...metadata } = source;
  const key = new Request(new URL("/.price-cache/" + source.id, base));
  let saved = memory.get(source.id);
  if (!saved && cache) {
    try {
      const response = await cache.match(key);
      if (response?.ok) {
        const input = await readJsonBounded(response);
        saved = sanitizePriceSnapshot({ checkedAt: input.checkedAt, sources: [input] }, [source]).sources[0];
      }
    } catch {
    }
  }
  if (saved?.rows.length && now - Date.parse(saved.checkedAt) < (apiOnly ? 5e3 : intervalMs)) return saved;
  const failure = recentFailures.get(source.id);
  if (failure && now - failure.at < 5e3) return failure.result;
  if (inFlight.has(source.id)) return inFlight.get(source.id);
  const pending = (async () => {
    try {
      const result = await read(env);
      const checkedAt = (/* @__PURE__ */ new Date()).toISOString();
      const updated = sanitizePriceSnapshot({ checkedAt, sources: [{ ...result, ...metadata, status: "ok", checkedAt }] }, [source]).sources[0];
      if (!updated.rows.length) throw new DataSafetyError("Empty price list");
      memory.set(source.id, updated);
      recentFailures.delete(source.id);
      if (cache) {
        try {
          await cache.put(key, Response.json(updated, { headers: { "Cache-Control": "max-age=604800" } }));
        } catch {
        }
      }
      return updated;
    } catch (error) {
      const reason = ["blocked", "timeout", "http_error", "bad_response"].includes(error.sourceReason) ? error.sourceReason : error.name === "TimeoutError" ? "timeout" : "bad_response";
      console.warn("Kh\xF4ng th\u1EC3 \u0111\u1ED3ng b\u1ED9 ngu\u1ED3n gi\xE1", source.id, reason);
      const result = {
        ...metadata,
        status: saved?.rows.length ? "cached" : "unavailable",
        reason,
        checkedAt: saved?.checkedAt ?? null,
        rows: saved?.rows ?? []
      };
      recentFailures.set(source.id, { at: Date.now(), result });
      return result;
    }
  })();
  inFlight.set(source.id, pending);
  try {
    return await pending;
  } finally {
    if (inFlight.get(source.id) === pending) inFlight.delete(source.id);
  }
}
__name(readSource, "readSource");
function prices(base, env) {
  const now = Date.now();
  const cache = globalThis.caches?.default;
  return Promise.all(sources.filter((source) => !env?.sourceIds || env.sourceIds.includes(source.id)).map((source) => readSource(source, cache, base, now, env)));
}
__name(prices, "prices");
var historyMaxAgeMs = 6 * 60 * 6e4;
var historyMemory = null;
var historyPending = null;
async function historyArchive(base) {
  const now = Date.now();
  if (historyMemory && now - historyMemory.builtAt < historyMaxAgeMs) return historyMemory.body;
  if (historyPending) return historyPending;
  historyPending = (async () => {
    const cache = globalThis.caches?.default;
    const key = new Request(new URL("/.history-cache/v1", base));
    let saved = historyMemory;
    if (!saved && cache) {
      try {
        const hit = await cache.match(key);
        const builtAt = Number(hit?.headers.get("X-Built-At"));
        if (hit?.ok && Number.isFinite(builtAt)) {
          const archive2 = sanitizeHistoryArchive(await readJsonBounded(hit, dataLimits.historyBytes), now);
          saved = { builtAt, archive: archive2, body: JSON.stringify(archive2) };
        }
      } catch {
      }
    }
    if (saved && now - saved.builtAt < historyMaxAgeMs) return (historyMemory = saved).body;
    try {
      const archive2 = await buildHistory(now, true, saved?.archive ?? null);
      if (!Object.values(archive2.days).some((rows) => rows.length)) throw new DataSafetyError("Empty history archive");
      const body = JSON.stringify(archive2);
      historyMemory = { builtAt: now, archive: archive2, body };
      if (cache) {
        try {
          await cache.put(key, new Response(body, { headers: {
            "Content-Type": "application/json",
            "Cache-Control": "max-age=604800",
            "X-Built-At": String(now)
          } }));
        } catch {
        }
      }
      return body;
    } catch (error) {
      console.warn("Kh\xF4ng th\u1EC3 c\u1EADp nh\u1EADt l\u1ECBch s\u1EED gi\xE1", error.name);
      if (saved) return saved.body;
      throw error;
    }
  })();
  try {
    return await historyPending;
  } finally {
    historyPending = null;
  }
}
__name(historyArchive, "historyArchive");
var assets = {
  "/": /* @__PURE__ */ __name(() => [page, "text/html; charset=utf-8"], "/"),
  "/style.css": /* @__PURE__ */ __name(() => [css, "text/css; charset=utf-8"], "/style.css"),
  "/app.js": /* @__PURE__ */ __name(() => [script, "text/javascript; charset=utf-8"], "/app.js")
};
var server_default = {
  async fetch(request, env) {
    const { pathname, protocol } = new URL(request.url);
    const headers = securityHeaders(protocol);
    const head = request.method === "HEAD";
    if (request.method !== "GET" && !head) {
      headers.set("Allow", "GET, HEAD");
      return new Response("Ph\u01B0\u01A1ng th\u1EE9c kh\xF4ng \u0111\u01B0\u1EE3c h\u1ED7 tr\u1EE3", { status: 405, headers });
    }
    if (pathname === "/api/prices") {
      if (apiOnly) {
        const origin = request.headers.get("Origin");
        if (origin && origin !== liveOrigin) return new Response(null, { status: 403, headers });
        headers.set("Access-Control-Allow-Origin", liveOrigin);
        headers.set("Vary", "Origin");
        headers.set("Cross-Origin-Resource-Policy", "cross-origin");
      }
      headers.set("Content-Type", "application/json; charset=utf-8");
      if (head) return new Response(null, { headers });
      return Response.json({
        sources: await prices(request.url, env),
        refreshSeconds: intervalMs / 1e3,
        checkedAt: (/* @__PURE__ */ new Date()).toISOString()
      }, { headers });
    }
    if (pathname === "/history.json" && !apiOnly) {
      try {
        const body2 = await historyArchive(request.url);
        headers.set("Content-Type", "application/json; charset=utf-8");
        headers.set("Cache-Control", "public, max-age=900");
        return new Response(head ? null : body2, { headers });
      } catch {
        return new Response(head ? null : "Ch\u01B0a c\xF3 d\u1EEF li\u1EC7u l\u1ECBch s\u1EED", { status: 503, headers });
      }
    }
    if (apiOnly || !Object.hasOwn(assets, pathname)) {
      return new Response(head ? null : "Kh\xF4ng t\xECm th\u1EA5y", { status: 404, headers });
    }
    const [body, type] = assets[pathname]();
    headers.set("Content-Type", type);
    return new Response(head ? null : body, { headers });
  }
};
var apiOnly = false;
var contentSecurityPolicy = "default-src 'none'; script-src 'sha256-hnNOlicpZUzxjiGH2RAyQsOn4azOVGqJq00lOVUN5ys='; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'; upgrade-insecure-requests; require-trusted-types-for 'script'; trusted-types 'none'";
var page = `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8">
  <meta name="referrer" content="no-referrer">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-hnNOlicpZUzxjiGH2RAyQsOn4azOVGqJq00lOVUN5ys='; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'; upgrade-insecure-requests; require-trusted-types-for 'script'; trusted-types 'none'">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#122b23">
  <meta name="description" content="Theo d\xF5i v\xE0 so s\xE1nh gi\xE1 mua v\xE0o, b\xE1n ra c\u1EE7a c\xE1c th\u01B0\u01A1ng hi\u1EC7u v\xE0ng l\u1EDBn t\u1EA1i Vi\u1EC7t Nam.">
  <title>S\u1ED5 V\xE0ng \xB7 Gi\xE1 v\xE0ng Vi\u1EC7t Nam</title>
  <link rel="stylesheet" href="/style.css?v=65a1ab806eb16f1f1b9ea55f5bc1972d" integrity="sha256-ZaGrgG6xbx8bnqVfW8GXLWmMgyXXo6praWUKOyv584o=">
  <script defer src="/app.js?v=86734e962729654cf18e2187d9103242" integrity="sha256-hnNOlicpZUzxjiGH2RAyQsOn4azOVGqJq00lOVUN5ys="><\/script>
</head>
<body>
  <a class="skip-link" href="#bang-gia">\u0110\u1EBFn b\u1EA3ng gi\xE1</a>
  <header class="top"><div class="wrap top-inner">
    <a class="brand" href="/" aria-label="S\u1ED5 V\xE0ng, trang ch\u1EE7"><span class="mark" aria-hidden="true"><i></i></span>S\u1ED5 V\xE0ng<span class="country">VI\u1EC6T NAM</span></a>
    <nav aria-label="\u0110i\u1EC1u h\u01B0\u1EDBng"><a href="#bang-gia" aria-current="location"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/><path d="M4 10h16M10 10v10"/></svg><span>B\u1EA3ng gi\xE1</span></a><a href="#lich-su"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4v16h16M7 15l4-5 4 3 5-7"/></svg><span>Bi\u1EC3u \u0111\u1ED3</span></a><a href="#nguon"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="6" rx="2"/><rect x="4" y="14" width="16" height="6" rx="2"/><path d="M8 7h.01M8 17h.01"/></svg><span>Ngu\u1ED3n d\u1EEF li\u1EC7u</span></a></nav>
    <span class="timezone"><span>Gi\u1EDD Vi\u1EC7t Nam \xB7 </span>GMT+7</span>
  </div></header>
  <main class="wrap">
    <section class="hero" aria-labelledby="title">
      <div class="hero-body">
        <p class="eyebrow"><span></span> TH\u1ECA TR\u01AF\u1EDCNG TRONG N\u01AF\u1EDAC</p>
        <h1 id="title">Gi\xE1 v\xE0ng Vi\u1EC7t Nam<span>.</span></h1>
        <p class="hero-description">So s\xE1nh gi\xE1 mua v\xE0o v\xE0 b\xE1n ra t\u1EEB c\xE1c th\u01B0\u01A1ng hi\u1EC7u v\xE0ng tr\xEAn c\u1EA3 n\u01B0\u1EDBc.</p>
        <div class="hero-status" role="status" id="status" data-endpoint="/api/prices">\u0110ang t\u1EA3i d\u1EEF li\u1EC7u ni\xEAm y\u1EBFt\u2026</div>
      </div>
      <div class="ornament" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
    </section>

    <div class="overview-heading"><h2>So s\xE1nh v\xE0ng mi\u1EBFng SJC</h2><span id="overview-unit" class="unit-badge">\u0111\u1ED3ng / l\u01B0\u1EE3ng</span></div>
    <section class="overview" aria-label="T\xF3m t\u1EAFt gi\xE1 v\xE0ng mi\u1EBFng SJC">
      <article><span class="metric-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M5 17 17 5M6 5h11v11"/></svg></span><div><h2>Mua v\xE0o cao nh\u1EA5t</h2><strong id="high-buy">\u2014</strong><small id="high-brand">Ch\u1EDD gi\xE1 m\u1EDBi</small></div></article>
      <article><span class="metric-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m5 7 12 12M6 19h11V8"/></svg></span><div><h2>B\xE1n ra th\u1EA5p nh\u1EA5t</h2><strong id="low-sell">\u2014</strong><small id="low-brand">Ch\u1EDD gi\xE1 m\u1EDBi</small></div></article>
      <article><span class="metric-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 8h16m-4-4 4 4-4 4M20 16H4m4-4-4 4 4 4"/></svg></span><div><h2>Ch\xEAnh l\u1EC7ch th\u1EA5p nh\u1EA5t</h2><strong id="low-spread">\u2014</strong><small id="spread-brand">Ch\u1EDD gi\xE1 m\u1EDBi</small></div></article>
    </section>

    <section id="bang-gia" class="quotes" aria-labelledby="table-title" tabindex="-1">
      <div class="section-head"><div><h2 id="table-title">B\u1EA3ng gi\xE1 ni\xEAm y\u1EBFt</h2><p id="row-count" role="status">\u0110ang t\u1EA3i b\u1EA3ng gi\xE1\u2026</p></div><button id="refresh" type="button">\u27F3 <span>L\xE0m m\u1EDBi</span></button></div>
      <div class="quote-controls">
      <div class="quick-filters">
        <label class="quote-search" for="quote-search"><span>T\xECm s\u1EA3n ph\u1EA9m ho\u1EB7c th\u01B0\u01A1ng hi\u1EC7u</span><input id="quote-search" type="search" maxlength="100" placeholder="Nh\u1EABn 9999, SJC, H\xE0 N\u1ED9i\u2026" autocomplete="off"></label>
        <div class="tabs" aria-label="Lo\u1EA1i v\xE0ng">
          <button data-kind="all" type="button" aria-pressed="true">T\u1EA5t c\u1EA3</button>
          <button data-kind="bar" type="button" aria-pressed="false">V\xE0ng mi\u1EBFng</button>
          <button data-kind="ring" type="button" aria-pressed="false">V\xE0ng nh\u1EABn</button>
          <button data-kind="other" type="button" aria-pressed="false">Lo\u1EA1i kh\xE1c</button>
        </div>
      </div>
      <details class="advanced-filters" id="advanced-filters" open>
        <summary><span>B\u1ED9 l\u1ECDc v\xE0 s\u1EAFp x\u1EBFp <span id="filter-count" class="filter-count" hidden></span></span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg></summary>
        <div class="filter-content">
        <div class="filter-fields">
        <label for="brand-filter"><span>Th\u01B0\u01A1ng hi\u1EC7u</span><select id="brand-filter"><option value="all">T\u1EA5t c\u1EA3 th\u01B0\u01A1ng hi\u1EC7u</option></select></label>
        <label for="region"><span>Khu v\u1EF1c</span><select id="region"><option value="all">T\u1EA5t c\u1EA3 khu v\u1EF1c</option></select></label>
        <label for="quote-sort"><span>S\u1EAFp x\u1EBFp</span><select id="quote-sort"><option value="priority">\u01AFu ti\xEAn th\u01B0\u01A1ng hi\u1EC7u / khu v\u1EF1c</option><option value="buy-high">Mua v\xE0o cao nh\u1EA5t</option><option value="sell-low">B\xE1n ra th\u1EA5p nh\u1EA5t</option><option value="spread-low">Ch\xEAnh l\u1EC7ch th\u1EA5p nh\u1EA5t</option></select></label>
        <label for="unit"><span>\u0110\u01A1n v\u1ECB hi\u1EC3n th\u1ECB</span><select id="unit"><option value="luong">\u0111 / l\u01B0\u1EE3ng</option><option value="chi">\u0111 / ch\u1EC9</option></select></label>
        </div>
        <div class="filter-actions">
        <label class="fresh-filter" for="fresh-only"><input id="fresh-only" type="checkbox" aria-describedby="fresh-note"><span>Ch\u1EC9 gi\xE1 m\u1EDBi</span></label>
        <button id="reset-filters" type="button" disabled>X\xF3a b\u1ED9 l\u1ECDc</button>
        </div>
        </div>
      </details>
      <div id="active-filters" class="active-filters" aria-label="B\u1ED9 l\u1ECDc \u0111ang d\xF9ng" hidden></div>
      </div>
      <div class="table-scroll" role="region" aria-label="B\u1EA3ng gi\xE1 ni\xEAm y\u1EBFt" tabindex="0">
        <table role="table" aria-labelledby="table-title">
          <thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">Th\u01B0\u01A1ng hi\u1EC7u / S\u1EA3n ph\u1EA9m</th><th scope="col" role="columnheader">Khu v\u1EF1c</th><th scope="col" role="columnheader" class="num">Mua v\xE0o</th><th scope="col" role="columnheader" class="num">B\xE1n ra</th><th scope="col" role="columnheader" class="num">Ch\xEAnh l\u1EC7ch</th><th scope="col" role="columnheader">Gi\u1EDD ni\xEAm y\u1EBFt</th></tr></thead>
          <tbody id="prices" role="rowgroup"><tr role="row"><td colspan="6" role="cell" class="empty">\u0110ang t\u1EA3i gi\xE1 t\u1EEB c\xE1c ngu\u1ED3n ni\xEAm y\u1EBFt\u2026</td></tr></tbody>
        </table>
      </div>
      <div class="pages" id="pagination" hidden>
        <button id="previous" type="button">Trang tr\u01B0\u1EDBc</button>
        <span id="page-number" aria-live="polite"></span>
        <button id="next" type="button">Trang sau</button>
      </div>
      <p class="table-note">Mua v\xE0o v\xE0 b\xE1n ra \u0111\u01B0\u1EE3c t\xEDnh theo g\xF3c nh\xECn c\u1EE7a c\u1EEDa h\xE0ng. 1 l\u01B0\u1EE3ng = 10 ch\u1EC9.</p>
      <p class="table-note" id="fresh-note">\u201CCh\u1EC9 gi\xE1 m\u1EDBi\u201D ch\u1ECDn d\u1EEF li\u1EC7u \u0111\u1ED3ng b\u1ED9 trong 15 ph\xFAt, v\u1EDBi gi\u1EDD ni\xEAm y\u1EBFt trong 24 gi\u1EDD n\u1EBFu ngu\u1ED3n c\xF4ng b\u1ED1.</p>
    </section>

    <section id="lich-su" class="history" aria-labelledby="history-title">
      <div class="section-head"><div><h2 id="history-title">L\u1ECBch s\u1EED gi\xE1 v\xE0ng</h2><p>Gi\xE1 mua v\xE0o v\xE0 b\xE1n ra cu\u1ED1i ng\xE0y theo t\u1EEBng s\u1EA3n ph\u1EA9m.</p></div></div>
      <div class="history-panel">
        <div class="history-controls">
          <label for="history-product">S\u1EA3n ph\u1EA9m<select id="history-product" disabled><option>\u0110ang t\u1EA3i\u2026</option></select></label>
          <div class="tabs" role="group" aria-label="Kho\u1EA3ng th\u1EDDi gian">
            <button data-history-days="7" type="button" aria-pressed="true">1 tu\u1EA7n</button>
            <button data-history-days="30" type="button" aria-pressed="false">1 th\xE1ng</button>
          </div>
        </div>
        <p class="history-status" id="history-status" role="status">\u0110ang t\u1EA3i d\u1EEF li\u1EC7u l\u1ECBch s\u1EED\u2026</p>
        <div id="history-plot" hidden>
          <div class="history-legend"><span class="history-buy">Mua v\xE0o</span><span class="history-sell">B\xE1n ra</span><span>Tri\u1EC7u \u0111\u1ED3ng/l\u01B0\u1EE3ng</span></div>
          <canvas id="history-chart" aria-hidden="true"></canvas>
          <details class="history-details">
            <summary>Xem b\u1EA3ng d\u1EEF li\u1EC7u</summary>
            <table>
              <caption>D\u1EEF li\u1EC7u bi\u1EC3u \u0111\u1ED3 theo ng\xE0y \xB7 \u0111\u1ED3ng/l\u01B0\u1EE3ng</caption>
              <thead><tr><th scope="col">Ng\xE0y</th><th scope="col" class="num">Mua v\xE0o</th><th scope="col" class="num">B\xE1n ra</th></tr></thead>
              <tbody id="history-rows"></tbody>
            </table>
          </details>
        </div>
      </div>
    </section>

    <section id="nguon" class="sources" aria-labelledby="source-title">
      <div class="section-head"><div><h2 id="source-title">Ngu\u1ED3n d\u1EEF li\u1EC7u</h2><p>Trang ki\u1EC3m tra b\u1EA3ng gi\xE1 m\u1ED7i 60 gi\xE2y khi \u0111ang m\u1EDF. Gi\u1EDD ni\xEAm y\u1EBFt do t\u1EEBng ngu\u1ED3n c\xF4ng b\u1ED1.</p></div></div>
      <p class="table-note" id="source-summary" role="status"></p>
      <ul id="source-list"></ul>
    </section>
  </main>
  <footer><div class="wrap"><span class="footer-brand">S\u1ED5 V\xE0ng Vi\u1EC7t Nam<small>\xA9 By DucVM</small></span><a href="#title">V\u1EC1 \u0111\u1EA7u trang</a></div></footer>
</body>
</html>
`;
var css = `:root{color-scheme:light;--ink:#18382e;--dim:#576b62;--green:#1d654b;--gold:#e1b86c;--line:#e0e7e1;--surface:#fff;--back:#f5f7f3;--serif:Georgia,serif;--sans:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
*{box-sizing:border-box}
html{scroll-behavior:smooth;scroll-padding-top:88px}
body{margin:0;background:var(--back);color:var(--ink);font:1rem/1.5 var(--sans)}
a{color:inherit;text-decoration:none}
button,select,input{font:inherit;color:inherit}
button,select,summary{cursor:pointer}
button,input,select{min-height:44px}
button:disabled,select:disabled{cursor:default;opacity:.5}
a:focus-visible,button:focus-visible,select:focus-visible,input:focus-visible,summary:focus-visible,[tabindex]:focus-visible{outline:3px solid #a57122;outline-offset:3px}
svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round;flex:none}
[hidden]{display:none!important}
h1,h2,p{margin:0}
.wrap{width:min(1240px,calc(100% - 64px));margin-inline:auto}
.skip-link{position:fixed;top:10px;left:16px;padding:10px 16px;background:#fff;border:2px solid var(--green);border-radius:8px;z-index:60;transform:translateY(-160%)}
.skip-link:focus{transform:none}
.top{position:sticky;top:0;z-index:20;background:#fff;border-bottom:1px solid var(--line)}
.top-inner{min-height:68px;display:flex;align-items:center;gap:28px}
.brand{display:flex;align-items:center;gap:10px;font:700 1.35rem var(--serif);white-space:nowrap;min-height:44px}
.mark{display:grid;place-items:center;width:34px;height:34px;background:#19382e;border-radius:10px}
.mark i{width:13px;height:13px;border:1px solid #efc77c;transform:rotate(45deg);box-shadow:inset 0 0 0 3px #19382e;background:#efc77c}
.country,.eyebrow{font-family:var(--sans);font-size:.7rem;letter-spacing:.13em;font-weight:700}
.country{color:#61786b;margin-left:3px}
nav{display:flex;gap:6px;margin-left:auto}
nav a{display:flex;align-items:center;justify-content:center;gap:7px;min-height:44px;padding:8px 12px;border-radius:9px;font-size:.86rem;font-weight:600;color:var(--dim)}
nav a:hover,nav a[aria-current=location]{background:#edf4ed;color:var(--green)}
nav svg{width:18px;height:18px}
.timezone{padding-left:20px;border-left:1px solid var(--line);font-size:.78rem;color:var(--dim);white-space:nowrap}
.hero{position:relative;isolation:isolate;overflow:hidden;margin-top:24px;background:radial-gradient(ellipse at 85% 48%,#345342 0%,transparent 60%),linear-gradient(115deg,#122e24,#244534);color:#f7faf6;border-radius:20px}
.hero-body{position:relative;z-index:1;display:grid;grid-template-columns:minmax(0,1fr) auto;column-gap:32px;align-items:center;padding:24px 28px}
.hero-body .eyebrow,.hero-body h1,.hero-description{grid-column:1}
.eyebrow{color:#edc980;display:flex;align-items:center;gap:9px;margin-bottom:9px}
.eyebrow span{width:20px;height:1px;background:#edc980}
h1{font:600 clamp(2rem,3.3vw,2.5rem)/1.12 var(--serif);letter-spacing:-.04em}
h1 span{color:var(--gold)}
.hero-description{margin-top:8px;color:#e1eae2;font-size:.86rem;max-width:620px}
.hero-status{grid-column:2;grid-row:1/4;display:flex;width:fit-content;max-width:330px;gap:8px;align-items:center;border:1px solid #ffffff26;background:#193a2c;border-radius:8px;padding:10px 12px;font-size:.76rem;color:#edf5ec;font-variant-numeric:tabular-nums}
.hero-status::before{content:'';width:7px;height:7px;border-radius:50%;background:#e8bd70;flex:none}
.hero-status[data-live=true]::before{background:#9ce4b8}
.ornament{position:absolute;right:9%;top:50%;width:180px;height:180px;transform:translateY(-50%) rotate(45deg);opacity:.5;pointer-events:none}
.ornament i{position:absolute;inset:0;border:1px solid #d6b66c80;border-radius:20%;background:linear-gradient(135deg,#dbb76512,transparent 65%)}
.ornament i:nth-child(2){inset:20px}.ornament i:nth-child(3){inset:40px}.ornament i:nth-child(4){inset:60px;background:#ddb97114}
.overview-heading{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:16px 0 8px}
.overview-heading h2{font-size:.84rem;font-weight:600;color:var(--dim)}
.unit-badge{border:1px solid var(--line);border-radius:6px;background:#fff;padding:3px 8px;font-size:.73rem;font-weight:600;white-space:nowrap}
.overview{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
.overview article{display:flex;gap:12px;min-width:0;padding:14px 18px;background:var(--surface);border:1px solid var(--line);border-radius:13px}
.metric-icon{display:grid;place-items:center;width:30px;height:30px;flex:none;background:#edf5ee;border-radius:8px;color:var(--green)}
.metric-icon svg{width:17px;height:17px}
.overview article>div{min-width:0}
.overview h2{font-size:.81rem;color:var(--dim);font-weight:600}
.overview strong{display:block;margin:4px 0 5px;font-size:clamp(1.25rem,2.4vw,1.7rem);font-variant-numeric:tabular-nums;line-height:1.15;letter-spacing:-.035em;white-space:nowrap}
.overview small{display:flex;flex-wrap:wrap;gap:2px 7px;font-size:.75rem;color:var(--dim)}
.metric-brand{font-weight:600;color:var(--ink)}
.metric-region{overflow-wrap:anywhere}
.quotes,.history,.sources{margin-top:32px;scroll-margin-top:88px}
.section-head{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-bottom:14px}
.section-head h2{font:600 clamp(1.4rem,3vw,1.85rem)/1.25 var(--serif);letter-spacing:-.025em}
.section-head p{color:var(--dim);font-size:.83rem;margin-top:5px;font-variant-numeric:tabular-nums}
#refresh{display:flex;align-items:center;justify-content:center;gap:6px;flex:none;min-height:44px;padding:8px 14px;background:#214c39;color:#fff;border:1px solid #214c39;border-radius:9px;font-size:.86rem;font-weight:600}
#refresh:hover{background:#2e634b}#refresh:disabled{cursor:wait}
.quote-controls{background:#fff;border:1px solid var(--line);border-radius:14px;padding:16px;margin-bottom:12px}
.quick-filters{display:grid;grid-template-columns:minmax(230px,1fr) auto;align-items:end;gap:20px}
.quote-controls label{display:grid;gap:5px;min-width:0;font-size:.77rem;font-weight:600;color:var(--dim)}
.quote-search input{width:100%;min-width:0;background:#f7f9f6;border:1px solid #d6e0d7;border-radius:8px;padding:9px 12px;font-size:.94rem;font-weight:400}
.quote-search input::placeholder{color:#7a8980;opacity:1}
.tabs{display:flex;gap:4px;min-width:0}
.tabs button{border:0;border-radius:8px;background:#f3f6f1;min-height:44px;padding:8px 13px;font-size:.85rem;font-weight:600;white-space:nowrap}
.tabs button:hover{background:#e8f0e8}.tabs button[aria-pressed=true]{background:#224e3c;color:#fff}
select{appearance:none;background:linear-gradient(45deg,transparent 50%,#5f786a 50%) right 15px center/5px 5px no-repeat,linear-gradient(135deg,#5f786a 50%,transparent 50%) right 10px center/5px 5px no-repeat,#f8faf7;border:1px solid #dce4dc;border-radius:8px;padding:9px 28px 9px 10px;width:100%;min-width:0;max-width:100%;font-size:.85rem;font-weight:400;text-overflow:ellipsis}
.advanced-filters{margin-top:15px}
.advanced-filters summary{display:none;list-style:none;min-height:44px;align-items:center;justify-content:space-between;gap:12px;font-size:.84rem;font-weight:600}
.advanced-filters summary::-webkit-details-marker{display:none}
.advanced-filters summary svg{transition:transform .15s}
.advanced-filters[open] summary svg{transform:rotate(180deg)}
.filter-count{display:inline-block;margin-left:5px;padding:2px 6px;border-radius:5px;background:#e6efe4;color:var(--green);font-size:.7rem}
.filter-fields{display:grid;grid-template-columns:1fr 1fr 1.35fr .7fr;gap:12px}
.filter-content{display:flex;align-items:flex-end;gap:16px}
.filter-fields{flex:1;min-width:0}
.filter-actions{display:flex;align-items:center;justify-content:space-between;gap:12px;flex:none}
.quote-controls .fresh-filter{display:flex;align-items:center;gap:8px;min-height:44px;font-size:.82rem;color:var(--ink);cursor:pointer}
.fresh-filter input{width:18px;height:18px;min-height:18px;margin:0;accent-color:var(--green);cursor:pointer}
#reset-filters{background:#fff;border:1px solid var(--line);border-radius:8px;padding:8px 12px;font-size:.8rem;font-weight:600}
#reset-filters:hover{background:#f0f6ef}
.active-filters{display:flex;gap:6px;flex-wrap:wrap;border-top:1px solid var(--line);padding-top:12px;margin-top:10px}
.filter-chip{display:flex;align-items:center;gap:10px;min-height:36px;background:#edf4e9;border:1px solid #dce8d7;border-radius:7px;padding:6px 10px;font-size:.77rem;color:#31573c}
.filter-chip:hover{background:#e2eedd}.filter-chip svg{width:12px;height:12px}
.table-scroll{max-height:650px;overflow:auto;border:1px solid var(--line);border-radius:13px;background:#fff;scroll-padding-top:48px}
table{width:100%;border-collapse:separate;border-spacing:0;text-align:left;font-variant-numeric:tabular-nums;min-width:980px}
th,td{padding:13px 16px;border-bottom:1px solid #e8ede7;font-size:.85rem;vertical-align:middle}
th{position:sticky;top:0;z-index:3;background:#edf3eb;color:#49614f;font-size:.76rem;font-weight:700;white-space:nowrap;border-bottom-color:#d7e2d5}
th:first-child{left:0;z-index:4;width:29%}th:nth-child(2){width:15%}th:nth-child(3),th:nth-child(4){width:14%}th:nth-child(5){width:12%}th:last-child{width:16%}
tr:last-child td{border-bottom:0}
tbody tr:hover td{background:#f6f9f3}
.quote-product{position:sticky;left:0;z-index:1;background:#fff;min-width:240px;max-width:360px}
.quote-identity{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px;margin-bottom:4px}
.quote-brand{font-size:.71rem;font-weight:700;color:var(--green);letter-spacing:.025em}
.quote-age{display:inline-flex;padding:2px 6px;border-radius:4px;color:#8c5a17;background:#fff1d7;font-size:.66rem;font-weight:600}
.product{display:block;font-size:.87rem;font-weight:650;line-height:1.4;overflow-wrap:anywhere}
.quote-region{color:var(--dim);font-size:.79rem}
.num{text-align:right;white-space:nowrap}
.buy,.sell{font-weight:700}.buy{color:#1b6648}.sell{color:#926221}
.buy .cell-value,.sell .cell-value{font-size:1rem;letter-spacing:-.02em}
.spread{color:#5e7066;font-size:.8rem}
.timing{font-size:.73rem;color:var(--dim);white-space:nowrap}
.cell-label{display:none}
.is-stale .quote-product{background:#fffcf5}
.pages{display:flex;align-items:center;justify-content:flex-end;gap:12px;margin-top:12px;font-size:.8rem;font-variant-numeric:tabular-nums}
.pages button{border:1px solid var(--line);background:#fff;border-radius:8px;min-height:44px;padding:7px 14px;font-weight:600;font-size:.8rem}
.pages button:hover:enabled{background:#edf4e9}
.table-note,.meta{color:var(--dim);font-size:.75rem}
.table-note{margin-top:8px;line-height:1.6}
.stale{color:#925b1a}
.empty{text-align:center;padding:38px 16px;color:var(--dim)}
.empty-source{display:block;width:fit-content;margin:10px auto 0;min-height:44px;align-content:center;color:var(--green);text-decoration:underline;text-underline-offset:3px}
.history-panel{border:1px solid var(--line);border-radius:14px;background:#fff;padding:22px}
.history-controls{display:flex;align-items:flex-end;flex-wrap:wrap;gap:16px}
.history-controls label{display:grid;gap:5px;flex:1 1 300px;min-width:0;font-size:.8rem;font-weight:600;color:var(--dim)}
.history-controls .tabs{display:flex;flex:none}
.history-status{color:var(--dim);font-size:.8rem;margin-top:16px}
.history-legend{display:flex;flex-wrap:wrap;gap:6px 18px;color:var(--dim);font-size:.75rem;margin-top:12px}
.history-legend span:before{display:inline-block;width:16px;vertical-align:middle;margin-right:6px;border-top:2px solid;content:''}
.history-legend span:last-child:before{display:none}
.history-buy{color:#196348}.history-sell{color:#925613}.history-legend .history-sell:before{border-top-style:dashed}
#history-chart{display:block;width:100%;height:clamp(230px,30vw,340px);margin-top:8px}
.history-details{margin-top:10px}.history-details summary{cursor:pointer;color:var(--green);min-height:44px;padding-block:10px;font-size:.82rem}
.history-details table{min-width:0;border-collapse:collapse}.history-details th{position:static;width:auto}
.history-details caption{text-align:left;color:var(--dim);font-size:.75rem}.history-details th,.history-details td{padding:10px 8px}
.history-panel a{text-decoration:underline;text-underline-offset:2px}
.sources{margin-bottom:36px}
.sources ul{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;list-style:none;padding:0;margin:14px 0 0}
.sources li{display:grid;gap:12px;min-width:0;padding:16px;background:#fff;border:1px solid var(--line);border-radius:12px}
.source-links{display:flex;align-items:center;flex-wrap:wrap;gap:6px 12px;min-width:0}
.sources a{display:inline-flex;align-items:center;min-height:32px;font-size:.88rem;font-weight:700;text-decoration:underline;text-underline-offset:3px}
.sources .source-extra{font-size:.72rem;font-weight:400;color:var(--dim)}
.source-info{display:grid;grid-template-columns:1fr auto;gap:6px 10px;min-width:0}
.source-state{font-size:.73rem}.source-state::before{content:'';display:inline-block;vertical-align:middle;width:6px;height:6px;border-radius:50%;background:currentColor;margin-right:6px}
.source-state.ok{color:#276544}.source-state.cached,.source-state.unavailable{color:#97641e}
.source-count,.source-time{color:var(--dim);font-size:.72rem;overflow-wrap:anywhere}.source-time{grid-column:1/-1}
#source-summary{padding:10px 13px;background:#eaf1e5;border:1px solid #dde7d8;border-radius:8px;color:#45613e}
footer{border-top:1px solid var(--line);color:var(--dim);font-size:.78rem}
footer>div{min-height:68px;display:flex;justify-content:space-between;align-items:center;gap:12px}
footer .footer-brand{display:grid;gap:2px;padding-block:10px}footer small{font:inherit;color:var(--ink)}
footer a{display:flex;align-items:center;min-height:44px}footer a:hover{text-decoration:underline}
@media(max-width:1099px){
 .wrap{width:calc(100% - 48px)}.top-inner{gap:16px}.country,.timezone{display:none}
 .hero-body{padding:22px 24px;column-gap:24px}.hero-status{max-width:250px}.ornament{right:5%;opacity:.2}
 .overview article{padding:13px}.metric-icon{display:none}.overview small{display:flex}
 .quick-filters{grid-template-columns:1fr;gap:12px}.quick-filters .tabs{display:grid;grid-template-columns:repeat(4,minmax(0,1fr))}
 .quick-filters .tabs button{white-space:normal}.filter-fields{grid-template-columns:repeat(2,minmax(0,1fr))}
 .advanced-filters{border-top:1px solid var(--line)}.advanced-filters summary{display:flex}.filter-fields{padding-top:8px}
 .filter-content{display:block}.filter-actions{margin-top:10px}
 .table-scroll{max-height:none;overflow:visible;overscroll-behavior:auto;border:0;background:none}
 .table-scroll table,.table-scroll tbody{display:block;min-width:0}
 .table-scroll thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
 .table-scroll tbody{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
 .quote-row{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 12px;padding:14px;background:#fff;border:1px solid var(--line);border-radius:13px;align-content:start}
 .quote-row td{position:static;min-width:0;max-width:none;width:auto;border:0;padding:0;text-align:left;white-space:normal}
 .quote-product{grid-column:1/-1;min-height:49px;background:none!important}
 .product{font-size:.95rem}.quote-brand{font-size:.7rem}
 .quote-region{grid-column:1/-1;font-size:.75rem;margin-top:-3px}
 .quote-region .cell-label{display:none}
 .cell-label{display:block;font-size:.67rem;font-weight:600;color:var(--dim);margin-bottom:3px}
 .quote-row .buy,.quote-row .sell{padding:9px 10px;border-radius:8px}
 .quote-row .buy{background:#edf5ec}.quote-row .sell{background:#fbf3e5}
 .quote-row .buy .cell-value,.quote-row .sell .cell-value{font-size:clamp(1rem,2.3vw,1.25rem);white-space:nowrap}
 .quote-row .spread,.quote-row .timing{font-size:.68rem;align-self:center;margin-top:2px}
 .quote-row .spread .cell-label{display:inline;margin-right:4px;font-size:.65rem;font-weight:400}
 .quote-row .timing{text-align:right}.quote-row .timing .cell-label{display:none}
 .table-scroll .empty{display:block;grid-column:1/-1;background:#fff;border:1px solid var(--line);border-radius:12px;padding:28px 16px}
 .table-scroll tbody>tr:not(.quote-row){grid-column:1/-1}
 .pages{justify-content:space-between}.sources ul{grid-template-columns:repeat(2,minmax(0,1fr))}
}
@media(max-width:600px){
 html{scroll-padding-top:76px}body{padding-bottom:calc(72px + env(safe-area-inset-bottom))}
 .wrap{width:calc(100% - 28px)}.top-inner{min-height:56px}.brand{font-size:1.25rem;gap:8px}.mark{width:30px;height:30px}
 .timezone{display:block;border:0;padding:0;margin-left:auto;font-size:.7rem}.timezone>span{display:none}
 nav{position:fixed;left:0;right:0;bottom:0;z-index:30;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:0;margin:0;padding:5px 10px calc(5px + env(safe-area-inset-bottom));border-top:1px solid var(--line);background:#fff;box-shadow:0 -4px 18px #18382e08}
 nav a{flex-direction:column;gap:3px;min-height:52px;padding:5px 2px;font-size:.66rem;border-radius:8px}nav svg{width:20px;height:20px}
 .hero{margin-top:14px;border-radius:14px}.hero-body{display:block;padding:16px}.eyebrow{display:none}
 h1{font-size:clamp(1.85rem,8vw,2.25rem)}.hero-description{display:none}.hero-status{font-size:.7rem;margin-top:12px;padding:7px 9px;line-height:1.5}
 .ornament{right:-20px;opacity:.16;width:150px;height:150px}
 .overview-heading{margin:14px 0 8px;gap:8px}.overview-heading h2{font-size:.74rem}.unit-badge{font-size:.72rem;padding:3px 6px}
 .overview{gap:7px}.overview article{padding:10px 9px;border-radius:10px;min-width:0}
 .overview h2{font-size:.7rem;line-height:1.35;min-height:28px}.overview strong{font-size:clamp(.82rem,3.6vw,1.03rem);margin:5px 0 7px;letter-spacing:-.04em}
 .overview small{display:grid;font-size:.68rem;line-height:1.45}.metric-region{font-size:.64rem}
 .quotes,.history,.sources{margin-top:20px;scroll-margin-top:76px}.section-head{gap:10px;margin-bottom:12px}
 .section-head h2{font-size:1.4rem}.section-head p{font-size:.73rem;line-height:1.5}.section-head #refresh{font-size:.76rem;padding:8px 11px}
 .quote-controls{padding:10px;border-radius:12px;margin-bottom:8px}.quick-filters{gap:8px}
 .quote-search>span{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
 .quote-search input{font-size:1rem}.quote-controls label{font-size:.73rem}
 .quick-filters .tabs{gap:4px}.quick-filters .tabs button{font-size:.73rem;padding:6px 3px}
 .advanced-filters{margin-top:8px;border-top:1px solid var(--line)}.advanced-filters summary{display:flex}
 .filter-fields{padding-top:8px;gap:11px 8px}.filter-fields select{font-size:1rem}.filter-fields label:nth-child(3){grid-column:1/-1;grid-row:2}
 .filter-fields label:nth-child(4){grid-column:2;grid-row:1}.filter-fields label:nth-child(2){grid-column:1/-1;grid-row:3}
 .filter-actions{margin-top:8px}.quote-controls .fresh-filter{font-size:.75rem}.active-filters{margin-top:2px;padding-top:10px}
 .filter-chip{min-height:38px;font-size:.7rem;padding:6px 8px}
 .table-scroll tbody{grid-template-columns:1fr;gap:10px}.quote-row{gap:7px 10px;padding:12px}
 .quote-product{min-height:0}.product{font-size:.91rem}.quote-row .buy,.quote-row .sell{padding:8px 9px}
 .quote-row .buy .cell-value,.quote-row .sell .cell-value{font-size:clamp(1rem,4.2vw,1.2rem)}
 .table-note{font-size:.69rem;line-height:1.65}.pages{font-size:.72rem;gap:8px}.pages button{padding:7px 12px;font-size:.73rem}
 .history-panel{padding:14px;border-radius:12px}.history-controls{gap:10px}.history-controls label{flex-basis:100%;font-size:.75rem}
 .history-controls select{font-size:1rem}.history-controls .tabs{width:100%}.history-controls .tabs button{flex:1;font-size:.78rem}
 .history-status{font-size:.74rem;margin-top:14px}.history-legend{font-size:.68rem;gap:6px 10px}#history-chart{height:235px}
 .history-details th,.history-details td{font-size:.76rem;padding:8px 4px}
 .sources ul{grid-template-columns:1fr;gap:9px}.sources li{padding:13px;gap:9px}.sources a{min-height:44px;font-size:.86rem}
 .sources .source-extra{font-size:.71rem}.source-info{gap:5px 10px}.source-state,.source-count,.source-time{font-size:.7rem}
 footer{font-size:.7rem}footer>div{min-height:60px}.sources{margin-bottom:24px}
}
@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}.advanced-filters summary svg{transition:none}}
`;
var script = `const dataLimits = Object.freeze({
  pricesBytes: 2 * 1024 * 1024,
  historyBytes: 4 * 1024 * 1024,
  sources: 32,
  rowsPerSource: 1000,
  historyDays: 30,
  historyRowsPerDay: 1000
});

class DataSafetyError extends Error {
  constructor(message = 'Invalid public price data') {
    super(message);
    this.name = 'DataSafetyError';
  }
}

async function readTextBounded(message, maxBytes) {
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

async function readJsonBounded(message, maxBytes = dataLimits.pricesBytes) {
  if (!/^application\\/(?:[a-z0-9.+-]+\\+)?json\\s*(?:;|$)/i.test(message.headers.get('Content-Type') ?? '')) {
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
  const text = value.replace(/\\s+/g, ' ')
    .replace(/[\\u0000-\\u001f\\u007f-\\u009f\\u202a-\\u202e\\u2066-\\u2069]/g, '').trim();
  return text.length <= maxLength && (allowEmpty || text.length) ? text : null;
}

function dataDate(value) {
  if (typeof value !== 'string' || !/^\\d{4}-\\d{2}-\\d{2}$/.test(value) || value < '1970-01-01') return false;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function dataTime(value, now) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^(\\d{4}-\\d{2}-\\d{2})T(\\d{2}):(\\d{2}):(\\d{2})(?:\\.\\d{1,9})?(Z|[+-]\\d{2}:\\d{2})$/);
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
  const product = name.normalize('NFD').replace(/\\p{M}/gu, '').toLowerCase();
  const reference = row.reference === true && kind === 'bar' && /\\bsjc\\b/.test(product) &&
    !/nhan|nu trang|trang suc|nguyen lieu|phi sjc/.test(product);
  return { name, buy: row.buy, sell: row.sell, region, time, kind, reference };
}

// Only application-owned metadata may supply names and links. Unknown fields,
// unknown brands and private scanner metadata never enter the public snapshot.
function sanitizePriceSnapshot(value, catalog, now = Date.now()) {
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

function sanitizeHistoryArchive(value, now = Date.now()) {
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

function normalizeQuoteSearch(value) {
  return String(value).normalize('NFD').replace(/\\p{M}/gu, '').toLowerCase().replace(/\u0111/g, 'd')
    .replace(/(\\d)[.,](?=\\d)/g, '$1').replace(/[^\\p{L}\\p{N}]+/gu, ' ').trim();
}

function matchesQuoteSearch(row, query) {
  const terms = normalizeQuoteSearch(query).split(' ').filter(Boolean);
  const text = normalizeQuoteSearch([row.name, row.brand, row.region].filter(Boolean).join(' '));
  return terms.every(term => text.includes(term));
}

function compareQuotePrices(a, b, order) {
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

function sourceHasFreshPrices(source, now = Date.now()) {
  const checkedAt = Date.parse(source.checkedAt);
  return source.status === 'ok' && Boolean(source.rows?.length) && Number.isFinite(checkedAt) &&
    checkedAt <= now + 60_000 && now - checkedAt <= 15 * 60_000;
}

function quoteIsFresh(row, now = Date.now()) {
  if (row.cached) return false;
  if (!row.time) return true;
  const time = Date.parse(row.time);
  return Number.isFinite(time) && time <= now + 60_000 && now - time <= 86_400_000;
}

const $ = id => document.getElementById(id);
const sourceCatalog = [{"id":"sjc","name":"SJC","url":"https://sjc.com.vn/gia-vang-online"},{"id":"doji","name":"DOJI","url":"https://banggia.doji.vn/","links":["https://banggia.doji.vn/gold-price"]},{"id":"pnj","name":"PNJ","url":"https://www.pnj.com.vn/site/gia-vang","links":["https://giavang.pnj.com.vn/"]},{"id":"btmc","name":"B\u1EA3o T\xEDn Minh Ch\xE2u","url":"https://btmc.vn/gia-vang-theo-ngay.html","links":["https://btmc.vn/Home/BGiaVang"]},{"id":"phu-quy","name":"Ph\xFA Qu\xFD","url":"https://phuquygroup.vn/","links":["https://phuquy.com.vn/bang-gia/vang"]},{"id":"mi-hong","name":"Mi H\u1ED3ng","url":"https://mihong.vn/gia-vang-trong-nuoc","links":["https://www.mihong.com/gia-vang-trong-nuoc"]},{"id":"btmh","name":"B\u1EA3o T\xEDn M\u1EA1nh H\u1EA3i","url":"https://baotinmanhhai.vn/bang-gia-vang"},{"id":"ngoc-tham","name":"Ng\u1ECDc Th\u1EA9m","url":"https://ngoctham.com/bang-gia-vang/"},{"id":"nhj","name":"NHJ","url":"https://nhj.com.vn/"},{"id":"kim-ngan-phuc","name":"Kim Ng\xE2n Ph\xFAc","url":"https://kimnganphuc.vn/gia-vang"}];
const format = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 0 });
const localTime = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', second: '2-digit'
});
const sourceTime = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric'
});
const vietnamClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
let data;
let kind = 'all';
let busy = false;
let disconnected = false;
let snapshotExpired = false;
const status = $('status');
const endpoint = status.dataset.endpoint;
const liveEndpoint = status.dataset.liveEndpoint;
const fallbackEndpoint = status.dataset.fallbackEndpoint;
const refreshEndpoint = status.dataset.refreshEndpoint;
const priceKey = status.dataset.priceKey;
const usesSnapshot = endpoint === './prices.json' || Boolean(fallbackEndpoint);
let currentPage = 1;
const compactQuotes = matchMedia('(max-width: 1099px)');
const mobileQuotes = matchMedia('(max-width: 600px)');
const advancedFilters = $('advanced-filters');
advancedFilters.open = !compactQuotes.matches;
const unit = $('unit');
const region = $('region');
const brand = $('brand-filter');
const search = $('quote-search');
const sort = $('quote-sort');
const freshOnly = $('fresh-only');
const prices = $('prices');
const pills = Array.from(document.querySelectorAll('[data-kind]'));
const brandPriority = new Map([['sjc', 0], ['doji', 1], ['btmh', 2], ['btmc', 3]]);
const northernRegions = new Map([
  ['H\xE0 N\u1ED9i', 0], ['Mi\u1EC1n B\u1EAFc', 1], ['H\u1EA3i Ph\xF2ng', 2], ['H\u1EA1 Long', 2], ['Qu\u1EA3ng Ninh', 2]
]);

function quoteRegionPriority(row) {
  const north = northernRegions.get(row.region);
  if (north != null) return north;
  // Some brands publish one board without a regional label.
  return row.region?.startsWith('B\u1EA3ng gi\xE1 ') ? 3 : 4;
}

function quoteGroup(row) {
  const preferred = brandPriority.has(row.brandId);
  if (preferred) return quoteRegionPriority(row) < 4 ? 0 : 1;
  return northernRegions.has(row.region) ? 2 : 3;
}

function compareQuotes(a, b) {
  const groupDifference = quoteGroup(a) - quoteGroup(b);
  const priority = (brandPriority.get(a.brandId) ?? 4) - (brandPriority.get(b.brandId) ?? 4);
  return groupDifference || priority || quoteRegionPriority(a) - quoteRegionPriority(b) ||
    Number(b.reference) - Number(a.reference) || a.brand.localeCompare(b.brand, 'vi');
}

function visibleQuote(row) {
  const name = row.name.normalize('NFD').replace(/\\p{M}/gu, '').toLowerCase().trim();
  const excluded = /\\b(?:nu trang|trang suc|nguyen lieu|vang he thong|vang thi truong|phi sjc)\\b/.test(name);
  // Generic purity labels are metal quotes without an identified bar, ring, or bullion product.
  const purityOnly = /^vang (?:\\d+(?:[.,]\\d+)?k?(?: \\d{3,4}| ?\\(\\d+(?:[.,]\\d+)?k\\))?|trang au\\d+)$/i.test(name);
  return !excluded && !purityOnly;
}

function make(tag, value, cls) {
  const el = document.createElement(tag);
  if (value != null) el.textContent = value;
  if (cls) el.className = cls;
  return el;
}

function money(value) {
  return value == null ? '\u2014' : format.format(value * (unit.value === 'chi' ? 1 : 10));
}

function displayTime(value) {
  return Number.isFinite(Date.parse(value)) ? sourceTime.format(new Date(value)) : '\u2014';
}

function options(select, values) {
  const current = select.value;
  select.querySelectorAll('option:not(:first-child)').forEach(option => option.remove());
  for (const [key, label] of values) select.add(new Option(label, key));
  if (Array.from(select.options).some(option => option.value === current)) select.value = current;
}

function quoteCell(label, value, className) {
  const cell = make('td', null, className);
  cell.setAttribute('role', 'cell');
  if (label) {
    const heading = make('span', label, 'cell-label');
    heading.setAttribute('aria-hidden', 'true');
    cell.append(heading);
  }
  if (value != null) cell.append(make('span', value, 'cell-value'));
  return cell;
}

function renderRows(rows) {
  const pageSize = mobileQuotes.matches ? 6 : compactQuotes.matches ? 8 : 20;
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  currentPage = Math.min(currentPage, pageCount);
  $('pagination').hidden = pageCount === 1;
  $('previous').disabled = currentPage === 1;
  $('next').disabled = currentPage === pageCount;
  $('page-number').textContent = 'Trang ' + currentPage + ' / ' + pageCount;
  const offset = (currentPage - 1) * pageSize;
  $('row-count').textContent = (rows.length ? offset + 1 + '\u2013' + Math.min(offset + pageSize, rows.length) + ' / ' : '') +
    rows.length + ' ni\xEAm y\u1EBFt \xB7 ' + (unit.value === 'chi' ? '\u0111\u1ED3ng/ch\u1EC9' : '\u0111\u1ED3ng/l\u01B0\u1EE3ng');
  if (!rows.length) {
    const selected = data.sources.find(source => source.id === brand.value);
    const unavailable = selected && !selected.rows.some(visibleQuote);
    const cell = quoteCell('', unavailable ? selected.name + ' ch\u01B0a c\xF3 gi\xE1 \u0111\u1EC3 hi\u1EC3n th\u1ECB.' :
      'Kh\xF4ng c\xF3 gi\xE1 ni\xEAm y\u1EBFt ph\xF9 h\u1EE3p v\u1EDBi b\u1ED9 l\u1ECDc.', 'empty');
    if (unavailable) {
      const url = [selected.url, ...(selected.links ?? [])].find(value => {
        try { const parsed = new URL(value); return parsed.protocol === 'https:' && !parsed.username && !parsed.password; }
        catch { return false; }
      });
      if (url) {
        const link = make('a', 'Xem b\u1EA3ng gi\xE1 t\u1EA1i ngu\u1ED3n', 'empty-source');
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        cell.append(link);
      }
    }
    cell.colSpan = 6;
    const tr = make('tr');
    tr.setAttribute('role', 'row');
    tr.append(cell);
    prices.replaceChildren(tr);
    return;
  }
  prices.replaceChildren(...rows.slice(offset, offset + pageSize).map(row => {
    const tr = make('tr', null, 'quote-row');
    tr.setAttribute('role', 'row');
    const item = quoteCell('', null, 'quote-product');
    const expired = disconnected || snapshotExpired || !quoteIsFresh(row);
    const identity = make('div', null, 'quote-identity');
    identity.append(make('span', row.brand, 'quote-brand'));
    if (expired) {
      tr.classList.add('is-stale');
      identity.append(make('span', row.cached || disconnected || snapshotExpired ? 'Gi\xE1 \u0111\xE3 l\u01B0u' :
        Date.now() - Date.parse(row.time) > 86_400_000 ? 'Qu\xE1 24 gi\u1EDD' : 'Ki\u1EC3m tra gi\u1EDD ni\xEAm y\u1EBFt', 'quote-age'));
    }
    item.append(identity, make('span', row.name, 'product'));
    const timing = quoteCell('Gi\u1EDD ni\xEAm y\u1EBFt', row.time ? displayTime(row.time) : 'Ch\u01B0a c\xF4ng b\u1ED1 gi\u1EDD', 'timing');
    tr.append(item, quoteCell('Khu v\u1EF1c', row.region, 'quote-region'),
      quoteCell('Mua v\xE0o', money(row.buy), 'num buy'), quoteCell('B\xE1n ra', money(row.sell), 'num sell'),
      quoteCell('Ch\xEAnh l\u1EC7ch', money(row.spread), 'num spread'), timing);
    return tr;
  }));
}

function renderSummary(rows) {
  $('overview-unit').textContent = unit.value === 'chi' ? '\u0111\u1ED3ng / ch\u1EC9' : '\u0111\u1ED3ng / l\u01B0\u1EE3ng';
  const eligible = rows.filter(row => row.reference && quoteIsFresh(row) && !disconnected && !snapshotExpired &&
    row.buy != null && row.sell != null);
  const metrics = [
    ['high-buy', 'high-brand', 'buy', -1],
    ['low-sell', 'low-brand', 'sell', 1],
    ['low-spread', 'spread-brand', 'spread', 1]
  ];
  for (const [id, label, field, order] of metrics) {
    const best = eligible.reduce((current, row) => !current || order * (row[field] - current[field]) < 0 ? row : current, null);
    $(id).textContent = best ? money(best[field]) : '\u2014';
    $(label).replaceChildren(...(best ? [make('span', best.brand, 'metric-brand'),
      make('span', best.region, 'metric-region')] : [make('span', 'Ch\u1EDD gi\xE1 m\u1EDBi')]));
  }
}

function render() {
  if (!data) return;
  const allRows = data.sources.flatMap(source => source.rows.filter(visibleQuote).map(row => ({
    ...row, brand: source.name, brandId: source.id,
    cached: source.status !== 'ok' || usesSnapshot && !sourceHasFreshPrices(source),
    spread: row.sell == null || row.buy == null ? null : row.sell - row.buy
  })));
  const matching = allRows.filter(row => (region.value === 'all' || row.region === region.value) &&
    (brand.value === 'all' || row.brandId === brand.value) && matchesQuoteSearch(row, search.value) &&
    (!freshOnly.checked || !disconnected && !snapshotExpired && quoteIsFresh(row)));
  renderSummary(matching);
  renderRows(matching.filter(row => kind === 'all' || row.kind === kind)
    .sort((a, b) => compareQuotePrices(a, b, sort.value) || compareQuotes(a, b)));
  $('reset-filters').disabled = kind === 'all' && brand.value === 'all' && region.value === 'all' &&
    !search.value && sort.value === 'priority' && !freshOnly.checked;
  showActiveFilters();
  scheduleNavigation();
}

let filterSignature;
function showActiveFilters() {
  const signature = JSON.stringify([brand.value, region.value, sort.value, freshOnly.checked]);
  if (signature === filterSignature) return;
  filterSignature = signature;
  const filters = [];
  if (brand.value !== 'all') filters.push([brand.selectedOptions[0].textContent, () => { brand.value = 'all'; }, brand]);
  if (region.value !== 'all') filters.push([region.value, () => { region.value = 'all'; }, region]);
  if (sort.value !== 'priority') filters.push([sort.selectedOptions[0].textContent, () => { sort.value = 'priority'; }, sort]);
  if (freshOnly.checked) filters.push(['Ch\u1EC9 gi\xE1 m\u1EDBi', () => { freshOnly.checked = false; }, freshOnly]);
  const count = $('filter-count');
  count.hidden = !filters.length;
  count.textContent = filters.length + ' \u0111ang d\xF9ng';
  const container = $('active-filters');
  container.hidden = !filters.length;
  container.replaceChildren(...filters.map(([label, clear, control]) => {
    const button = make('button', label + ' \xD7', 'filter-chip');
    button.type = 'button';
    button.setAttribute('aria-label', 'B\u1ECF b\u1ED9 l\u1ECDc: ' + label);
    button.addEventListener('click', () => {
      clear();
      currentPage = 1;
      render();
      (advancedFilters.open ? control : advancedFilters.querySelector('summary')).focus();
    });
    return button;
  }));
}

function showSources() {
  $('source-list').replaceChildren(...data.sources.map(source => {
    const li = make('li');
    const links = make('div', null, 'source-links');
    for (const [index, value] of [...new Set([source.url, ...(source.links ?? [])])].entries()) {
      let url;
      try { url = new URL(value); } catch {}
      const canLink = url?.protocol === 'https:' && !url.username && !url.password;
      if (index && !canLink) continue;
      const label = make(canLink ? 'a' : 'span', index ? 'B\u1EA3ng gi\xE1 b\u1ED5 sung' : source.name,
        index ? 'source-extra' : null);
      if (canLink) {
        label.href = url.href;
        label.target = '_blank';
        label.rel = 'noopener noreferrer';
        label.referrerPolicy = 'no-referrer';
        if (index) label.setAttribute('aria-label', source.name + ' \xB7 b\u1EA3ng gi\xE1 b\u1ED5 sung t\u1EA1i ' + url.hostname);
      }
      links.append(label);
    }
    const labels = { ok: '\u0110\xE3 \u0111\u1ED3ng b\u1ED9', cached: 'D\xF9ng gi\xE1 \u0111\xE3 l\u01B0u', unavailable: 'Ch\u01B0a k\u1EBFt n\u1ED1i' };
    const reasons = { blocked: 'Ngu\u1ED3n ch\u1EB7n truy c\u1EADp t\u1EF1 \u0111\u1ED9ng', timeout: 'Ngu\u1ED3n ph\u1EA3n h\u1ED3i qu\xE1 ch\u1EADm',
      http_error: 'Ngu\u1ED3n kh\xF4ng ph\u1EA3n h\u1ED3i th\xE0nh c\xF4ng', bad_response: 'Ch\u01B0a \u0111\u1ECDc \u0111\u01B0\u1EE3c b\u1EA3ng gi\xE1' };
    const state = source.status === 'ok' && usesSnapshot && !sourceHasFreshPrices(source) ? 'cached' : source.status;
    const detail = state === 'ok' && source.partial ? '\u0110\xE3 \u0111\u1ED3ng b\u1ED9 m\u1ED9t ph\u1EA7n' :
      state === 'unavailable' && reasons[source.reason] || labels[state];
    const info = make('div', null, 'source-info');
    info.append(make('span', detail, 'source-state ' + state));
    const count = source.rows.filter(visibleQuote).length;
    if (count) info.append(make('span', count + ' ni\xEAm y\u1EBFt', 'source-count'));
    info.append(make('span', source.checkedAt ? '\u0110\u1ED3ng b\u1ED9 ' + displayTime(source.checkedAt) :
      'Ch\u01B0a \u0111\u1ED3ng b\u1ED9 \u0111\u01B0\u1EE3c gi\xE1', 'source-time'));
    li.append(links, info);
    return li;
  }));
  const current = data.sources.filter(source => sourceHasFreshPrices(source)).length;
  const saved = data.sources.filter(source => source.rows.length && !sourceHasFreshPrices(source)).length;
  const unavailable = data.sources.filter(source => !source.rows.length).length;
  $('source-summary').textContent = current + ' ngu\u1ED3n c\u1EADp nh\u1EADt g\u1EA7n \u0111\xE2y \xB7 ' + saved + ' ngu\u1ED3n d\xF9ng gi\xE1 \u0111\xE3 l\u01B0u \xB7 ' +
    unavailable + ' ngu\u1ED3n ch\u01B0a c\xF3 gi\xE1';
}

function withSourceCatalog(snapshot) {
  const collected = new Map(snapshot.sources.map(source => [source.id, source]));
  const sources = sourceCatalog.map(source => ({
    status: 'unavailable', rows: [], checkedAt: null, ...collected.get(source.id), ...source
  }));
  sources.push(...snapshot.sources.filter(source => !sourceCatalog.some(item => item.id === source.id)));
  return { ...snapshot, sources: sources.map(source => usesSnapshot && source.status === 'ok' &&
    Date.now() - Date.parse(source.checkedAt) > 15 * 60_000 ? { ...source, status: 'cached' } : source) };
}

function mergePrices(next, previous, manual) {
  if (!previous) return next;
  const sources = next.sources.map(source => {
    const saved = previous.sources.find(item => item.id === source.id);
    if (!saved?.rows.length) return source;
    if (source.status !== 'ok') {
      if (!manual && saved.status === 'ok' && Date.parse(saved.checkedAt) >= Date.parse(next.checkedAt)) return saved;
      if (!source.rows.length || Date.parse(saved.checkedAt) > Date.parse(source.checkedAt)) {
        return { ...source, rows: saved.rows, checkedAt: saved.checkedAt, status: 'cached' };
      }
    }
    if (Date.parse(saved.checkedAt) > Date.parse(source.checkedAt)) return saved;
    return source;
  });
  sources.push(...previous.sources.filter(source => !next.sources.some(item => item.id === source.id)));
  const checkedAt = Date.parse(previous.checkedAt) > Date.parse(next.checkedAt) ? previous.checkedAt : next.checkedAt;
  return { ...next, checkedAt, sources };
}

async function loadPriceData(url, credentials, timeout = 25_000) {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), timeout);
  try {
    const headers = priceKey && url === endpoint ? { apikey: priceKey } : undefined;
    const response = await fetch(url, { signal: controller.signal, cache: 'no-store', credentials, headers, redirect: 'error' });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return sanitizePriceSnapshot(await readJsonBounded(response), sourceCatalog);
  } finally {
    clearTimeout(deadline);
  }
}

async function requestGoldScan() {
  const response = await fetch(refreshEndpoint, {
    method: 'POST', headers: { apikey: priceKey, 'Content-Type': 'application/json' },
    body: '{}', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new Error('Kh\xF4ng g\u1EEDi \u0111\u01B0\u1EE3c y\xEAu c\u1EA7u qu\xE9t');
  const result = await readJsonBounded(response, 8192);
  if (!['queued', 'cooldown', 'daily_limit'].includes(result?.outcome) || result.outcome !== 'daily_limit' &&
    (!Number.isFinite(Date.parse(result.requestedAt)) || Date.parse(result.requestedAt) > Date.now() + 60_000)) {
    throw new Error('Invalid refresh response');
  }
  return { outcome: result.outcome, requestedAt: result.requestedAt };
}

async function waitForGoldScan({ outcome, requestedAt }) {
  if (outcome === 'daily_limit') return null;
  const threshold = Date.parse(requestedAt);
  if (!Number.isFinite(threshold) || (outcome !== 'queued' && outcome !== 'cooldown')) {
    throw new Error('Tr\u1EA1ng th\xE1i qu\xE9t kh\xF4ng h\u1EE3p l\u1EC7');
  }
  const deadline = Date.now() + 35_000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 2500));
    const snapshot = await loadPriceData(endpoint, 'omit', 5000);
    if (Date.parse(snapshot.checkedAt) >= threshold) return snapshot;
  }
  return null;
}

async function refresh(manual = false) {
  if (busy) return;
  busy = true;
  $('refresh').disabled = true;
  const manualLive = manual && !!liveEndpoint;
  const manualScan = manual && !!refreshEndpoint;
  if (manualLive || manualScan) status.textContent = '\u0110ang y\xEAu c\u1EA7u gi\xE1 m\u1EDBi t\u1EEB c\xE1c ngu\u1ED3n\u2026';
  try {
    let usingFallback = false;
    let scanNotice;
    let next;
    if (manualScan) {
      try {
        const result = await requestGoldScan();
        next = await waitForGoldScan(result);
        if (!next) scanNotice = result.outcome === 'daily_limit' ? '\u0110\xE3 \u0111\u1EA1t gi\u1EDBi h\u1EA1n l\xE0m m\u1EDBi trong ng\xE0y' :
          'Ch\u01B0a c\xF3 k\u1EBFt qu\u1EA3 qu\xE9t m\u1EDBi';
      } catch {
        scanNotice = 'Ch\u01B0a l\u1EA5y \u0111\u01B0\u1EE3c gi\xE1 m\u1EDBi theo y\xEAu c\u1EA7u';
      }
    }
    next ??= await loadPriceData(manualLive ? liveEndpoint : endpoint,
      manualLive || fallbackEndpoint ? 'omit' : 'same-origin', fallbackEndpoint && !manualLive ? 10_000 : 25_000)
      .catch(error => {
        if (!fallbackEndpoint || manualLive) throw error;
        usingFallback = true;
        return loadPriceData(fallbackEndpoint, 'same-origin');
      });
    if (fallbackEndpoint && !usingFallback) {
      const supplemental = await loadPriceData(fallbackEndpoint, 'same-origin', 5000).catch(() => null);
      if (supplemental) next = mergePrices(next, supplemental, manual);
    }
    data = withSourceCatalog(mergePrices(next, data, manual));
    disconnected = usingFallback;
    const active = data.sources.filter(source => source.status === 'ok').length;
    snapshotExpired = usesSnapshot && Date.now() - Date.parse(data.checkedAt) > 15 * 60_000;
    status.dataset.live = String(active > 0 && !snapshotExpired && !usingFallback);
    if (usesSnapshot) {
      const online = manual && liveEndpoint ? next.sources.filter(source => source.status === 'ok').length : active;
      const vietnamTime = vietnamClock.format(new Date());
      const waiting = vietnamTime >= '08:30' && vietnamTime <= '20:30' ? 'Ch\u1EDD l\u01B0\u1EE3t qu\xE9t m\u1EDBi' : 'Ngo\xE0i gi\u1EDD qu\xE9t';
      const details = scanNotice ?? (usingFallback ? '\u0110ang d\xF9ng gi\xE1 \u0111\xE3 l\u01B0u' : snapshotExpired ? waiting : online + '/' + data.sources.length + ' ngu\u1ED3n');
      status.textContent = details + ' \xB7 ' +
        'L\u1EA7n l\u1EA5y gi\xE1 ' + sourceTime.format(new Date(data.checkedAt));
    } else {
      status.textContent = active + '/' + data.sources.length + ' ngu\u1ED3n \u0111\xE3 \u0111\u1ED3ng b\u1ED9 \xB7 Ki\u1EC3m tra l\xFAc ' +
        localTime.format(new Date(data.checkedAt));
    }
    options(brand, data.sources.map(source => [source.id, source.name]));
    const regions = Array.from(new Set(data.sources.flatMap(source => source.rows.filter(visibleQuote).map(row => row.region))));
    options(region, regions.sort((a, b) => a.localeCompare(b, 'vi')).map(value => [value, value]));
    showSources();
    render();
  } catch {
    disconnected = true;
    $('status').dataset.live = 'false';
    $('status').textContent = data && (manualLive || manualScan) ? 'Ch\u01B0a l\u1EA5y \u0111\u01B0\u1EE3c gi\xE1 m\u1EDBi \xB7 \u0110ang gi\u1EEF b\u1EA3ng gi\xE1 \u0111\xE3 t\u1EA3i' :
      data ? 'M\u1EA5t k\u1EBFt n\u1ED1i \xB7 \u0110ang hi\u1EC3n th\u1ECB gi\xE1 \u0111\xE3 l\u01B0u' : 'Ch\u01B0a k\u1EBFt n\u1ED1i \u0111\u01B0\u1EE3c b\u1EA3ng gi\xE1';
    if (data) render();
    else prices.querySelector('td').textContent = 'Kh\xF4ng t\u1EA3i \u0111\u01B0\u1EE3c gi\xE1. Ch\u1ECDn L\xE0m m\u1EDBi \u0111\u1EC3 th\u1EED l\u1EA1i.';
  } finally {
    busy = false;
    $('refresh').disabled = false;
  }
}

pills.forEach(button => button.addEventListener('click', () => {
  kind = button.dataset.kind;
  currentPage = 1;
  pills.forEach(pill => pill.setAttribute('aria-pressed', String(pill === button)));
  render();
}));
for (const control of [brand, region]) control.addEventListener('change', () => {
  currentPage = 1;
  render();
});
search.addEventListener('input', () => { currentPage = 1; render(); });
for (const control of [sort, freshOnly]) control.addEventListener('change', () => {
  currentPage = 1;
  render();
});
$('reset-filters').addEventListener('click', () => {
  search.value = '';
  brand.value = region.value = 'all';
  sort.value = 'priority';
  freshOnly.checked = false;
  kind = 'all';
  currentPage = 1;
  pills.forEach(pill => pill.setAttribute('aria-pressed', String(pill.dataset.kind === 'all')));
  render();
});
unit.addEventListener('change', render);
function changePage(step) {
  currentPage += step;
  render();
  if (compactQuotes.matches) $('bang-gia').scrollIntoView({ block: 'start' });
}
$('previous').addEventListener('click', () => changePage(-1));
$('next').addEventListener('click', () => changePage(1));
compactQuotes.addEventListener('change', () => {
  advancedFilters.open = !compactQuotes.matches;
  currentPage = 1;
  render();
});
mobileQuotes.addEventListener('change', () => { currentPage = 1; render(); });
$('refresh').addEventListener('click', () => refresh(true));
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
setInterval(() => { if (!document.hidden) refresh(); }, 60_000);
refresh();

const navigation = [...document.querySelectorAll('nav a')].map(link => ({
  link, section: document.querySelector(link.getAttribute('href'))
}));
let navigationFrame = false;
function updateNavigation() {
  navigationFrame = false;
  const position = window.scrollY + Math.min(window.innerHeight * 0.3, 160);
  let active = navigation[0];
  for (const item of navigation) if (item.section.offsetTop <= position) active = item;
  for (const item of navigation) {
    if (item === active) item.link.setAttribute('aria-current', 'location');
    else item.link.removeAttribute('aria-current');
  }
}
function scheduleNavigation() {
  if (!navigationFrame) { navigationFrame = true; requestAnimationFrame(updateNavigation); }
}
window.addEventListener('scroll', scheduleNavigation, { passive: true });
window.addEventListener('resize', scheduleNavigation);
updateNavigation();

const historyProduct = $('history-product');
const historyChart = $('history-chart');
const historyPlot = $('history-plot');
const historyButtons = Array.from(document.querySelectorAll('[data-history-days]'));
const historyBrands = new Map([
  ['sjc', 'SJC'], ['doji', 'DOJI'], ['btmh', 'B\u1EA3o T\xEDn M\u1EA1nh H\u1EA3i'], ['btmc', 'B\u1EA3o T\xEDn Minh Ch\xE2u'],
  ['pnj', 'PNJ'], ['phuquy', 'Ph\xFA Qu\xFD'], ['mihong', 'Mi H\u1ED3ng'], ['ngoctham', 'Ng\u1ECDc Th\u1EA9m']
]);
const historyProducts = new Map();
const chartAxis = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 1 });
const calendarDay = 86_400_000;
const shortDate = date => date.slice(8, 10) + '/' + date.slice(5, 7);
let historyEnd;
let historyDays = 7;
let chartPoints = [];

function drawHistory() {
  if (historyPlot.hidden) return;
  const width = historyChart.clientWidth;
  const height = historyChart.clientHeight;
  const context = historyChart.getContext('2d');
  if (!context || width < 90 || !height) return;
  const scale = Math.min(window.devicePixelRatio || 1, 2);
  historyChart.width = Math.round(width * scale);
  historyChart.height = Math.round(height * scale);
  context.scale(scale, scale);

  const prices = chartPoints.flatMap(point => point.slice(1).filter(Number.isFinite));
  const floor = Math.floor(Math.min(...prices) * 10 - 1) / 10;
  const ceiling = Math.ceil(Math.max(...prices) * 10 + 1) / 10;
  const left = 42;
  const right = width - 14;
  const top = 13;
  const bottom = height - 29;
  const x = index => left + index * (right - left) / (chartPoints.length - 1);
  const y = value => bottom - (value - floor) * (bottom - top) / (ceiling - floor);
  context.font = '12px system-ui';
  context.textBaseline = 'middle';
  context.fillStyle = '#52645e';
  context.strokeStyle = '#dfe7e1';
  context.textAlign = 'right';
  for (let i = 0; i <= 4; i++) {
    const value = floor + i * (ceiling - floor) / 4;
    const line = y(value);
    context.beginPath();
    context.moveTo(left, line);
    context.lineTo(right, line);
    context.stroke();
    context.fillText(chartAxis.format(value), left - 6, line);
  }
  for (const index of [0, Math.floor(chartPoints.length / 2), chartPoints.length - 1]) {
    context.textAlign = index === 0 ? 'left' : index === chartPoints.length - 1 ? 'right' : 'center';
    context.fillText(shortDate(chartPoints[index][0]), x(index), bottom + 16);
  }
  for (const [column, color, dash] of [[1, '#196348', []], [2, '#925613', [5, 4]]]) {
    context.strokeStyle = color;
    context.fillStyle = color;
    context.lineWidth = 2;
    context.setLineDash(dash);
    let previous = null;
    chartPoints.forEach((point, i) => {
      const value = point[column];
      if (Number.isFinite(previous) && Number.isFinite(value)) {
        context.beginPath();
        context.moveTo(x(i - 1), y(previous));
        context.lineTo(x(i), y(value));
        context.stroke();
      }
      if (Number.isFinite(value)) {
        context.beginPath();
        context.arc(x(i), y(value), 2.6, 0, Math.PI * 2);
        context.fill();
      }
      previous = value;
    });
  }
}

function renderHistory() {
  const product = historyProducts.get(historyProduct.value);
  if (!product) return;
  chartPoints = Array.from({ length: historyDays }, (_, i) => {
    const date = new Date(historyEnd - (historyDays - 1 - i) * calendarDay).toISOString().slice(0, 10);
    const [buy, sell] = product.quotes.get(date) ?? [];
    return [date, buy == null ? null : buy / 100_000, sell == null ? null : sell / 100_000];
  });
  const recorded = chartPoints.filter(point => point[1] != null || point[2] != null);
  historyPlot.hidden = !recorded.length;
  const period = shortDate(chartPoints[0][0]) + '\u2013' + shortDate(chartPoints.at(-1)[0]);
  $('history-status').textContent = recorded.length + '/' + historyDays + ' ng\xE0y c\xF3 d\u1EEF li\u1EC7u \xB7 ' + period;
  $('history-rows').replaceChildren(...recorded.reverse().map(([date]) => {
    const [buy, sell] = product.quotes.get(date);
    const row = make('tr');
    const value = price => price == null ? '\u2014' : format.format(price * 10);
    row.append(make('td', shortDate(date) + '/' + date.slice(0, 4)),
      make('td', value(buy), 'num'), make('td', value(sell), 'num'));
    return row;
  }));
  drawHistory();
}

async function loadHistory() {
  try {
    const response = await fetch('./history.json', { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error('History request failed');
    const archive = sanitizeHistoryArchive(await readJsonBounded(response, dataLimits.historyBytes));
    historyEnd = Date.parse(archive.end + 'T00:00:00Z');
    if (archive.version !== 1 || !Number.isFinite(historyEnd)) throw new Error('Invalid history');
    for (const [date, rows] of Object.entries(archive.days)) {
      for (const [brand, code, name, area, buy, sell] of rows) {
        if (!historyBrands.has(brand) || !visibleQuote({ name }) || /^\\d+$/.test(name)) continue;
        const region = /^gi\xE1 v\xE0ng\\b/i.test(area) ? '' : area;
        const key = JSON.stringify([brand, code, region]);
        if (!historyProducts.has(key)) {
          historyProducts.set(key, { brand, label: name + (region ? ' \xB7 ' + region : ''), quotes: new Map() });
        }
        historyProducts.get(key).quotes.set(date, [buy, sell]);
      }
    }
    if (!historyProducts.size) throw new Error('History archive empty');
    historyProduct.replaceChildren();
    for (const [brand, label] of historyBrands) {
      const items = [...historyProducts].filter(([, product]) => product.brand === brand);
      if (!items.length) continue;
      const group = make('optgroup');
      group.label = label;
      group.append(...items.map(([key, product]) => new Option(product.label, key)));
      historyProduct.append(group);
    }
    historyProduct.disabled = false;
    renderHistory();
  } catch {
    $('history-status').textContent = 'Ch\u01B0a t\u1EA3i \u0111\u01B0\u1EE3c d\u1EEF li\u1EC7u l\u1ECBch s\u1EED. H\xE3y th\u1EED l\u1EA1i sau.';
    historyProduct.replaceChildren(new Option('Ch\u01B0a c\xF3 d\u1EEF li\u1EC7u'));
    historyProduct.disabled = true;
  }
}

if (historyProduct) {
  historyProduct.addEventListener('change', renderHistory);
  historyButtons.forEach(button => button.addEventListener('click', () => {
    historyDays = Number(button.dataset.historyDays);
    historyButtons.forEach(option => option.setAttribute('aria-pressed', String(option === button)));
    renderHistory();
  }));
  new ResizeObserver(drawHistory).observe(historyChart);
  loadHistory();
}
`;

// ../../../tmp/claude-0/s/891033484358/scratchpad/wr/node_modules/wrangler/templates/middleware/middleware-ensure-req-body-drained.ts
var drainBody = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } finally {
    try {
      if (request.body !== null && !request.bodyUsed) {
        const reader = request.body.getReader();
        while (!(await reader.read()).done) {
        }
      }
    } catch (e) {
      console.error("Failed to drain the unused request body.", e);
    }
  }
}, "drainBody");
var middleware_ensure_req_body_drained_default = drainBody;

// ../../../tmp/claude-0/s/891033484358/scratchpad/wr/node_modules/wrangler/templates/middleware/middleware-miniflare3-json-error.ts
function reduceError(e) {
  return {
    name: e?.name,
    message: e?.message ?? String(e),
    stack: e?.stack,
    cause: e?.cause === void 0 ? void 0 : reduceError(e.cause)
  };
}
__name(reduceError, "reduceError");
var jsonError = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } catch (e) {
    const error = reduceError(e);
    const body = JSON.stringify(error);
    const headers = {
      "Content-Type": "application/json",
      "MF-Experimental-Error-Stack": "true"
    };
    const encoded = encodeURIComponent(body);
    if (encoded.length <= 8192) {
      headers["MF-Experimental-Error-Stack-Payload"] = encoded;
    }
    return new Response(body, { status: 500, headers });
  }
}, "jsonError");
var middleware_miniflare3_json_error_default = jsonError;

// .wrangler/tmp/bundle-FUspOs/middleware-insertion-facade.js
var __INTERNAL_WRANGLER_MIDDLEWARE__ = [
  middleware_ensure_req_body_drained_default,
  middleware_miniflare3_json_error_default
];
var middleware_insertion_facade_default = server_default;

// ../../../tmp/claude-0/s/891033484358/scratchpad/wr/node_modules/wrangler/templates/middleware/common.ts
var __facade_middleware__ = [];
function __facade_register__(...args) {
  __facade_middleware__.push(...args.flat());
}
__name(__facade_register__, "__facade_register__");
function __facade_invokeChain__(request, env, ctx, dispatch, middlewareChain) {
  const [head, ...tail] = middlewareChain;
  const middlewareCtx = {
    dispatch,
    next(newRequest, newEnv) {
      return __facade_invokeChain__(newRequest, newEnv, ctx, dispatch, tail);
    }
  };
  return head(request, env, ctx, middlewareCtx);
}
__name(__facade_invokeChain__, "__facade_invokeChain__");
function __facade_invoke__(request, env, ctx, dispatch, finalMiddleware) {
  return __facade_invokeChain__(request, env, ctx, dispatch, [
    ...__facade_middleware__,
    finalMiddleware
  ]);
}
__name(__facade_invoke__, "__facade_invoke__");

// .wrangler/tmp/bundle-FUspOs/middleware-loader.entry.ts
var __Facade_ScheduledController__ = class ___Facade_ScheduledController__ {
  constructor(scheduledTime, cron, noRetry) {
    this.scheduledTime = scheduledTime;
    this.cron = cron;
    this.#noRetry = noRetry;
  }
  scheduledTime;
  cron;
  static {
    __name(this, "__Facade_ScheduledController__");
  }
  #noRetry;
  noRetry() {
    if (!(this instanceof ___Facade_ScheduledController__)) {
      throw new TypeError("Illegal invocation");
    }
    this.#noRetry();
  }
};
function wrapExportedHandler(worker) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return worker;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  const fetchDispatcher = /* @__PURE__ */ __name(function(request, env, ctx) {
    if (worker.fetch === void 0) {
      throw new Error("Handler does not export a fetch() function.");
    }
    return worker.fetch(request, env, ctx);
  }, "fetchDispatcher");
  return {
    ...worker,
    fetch(request, env, ctx) {
      const dispatcher = /* @__PURE__ */ __name(function(type, init) {
        if (type === "scheduled" && worker.scheduled !== void 0) {
          const controller = new __Facade_ScheduledController__(
            Date.now(),
            init.cron ?? "",
            () => {
            }
          );
          return worker.scheduled(controller, env, ctx);
        }
      }, "dispatcher");
      return __facade_invoke__(request, env, ctx, dispatcher, fetchDispatcher);
    }
  };
}
__name(wrapExportedHandler, "wrapExportedHandler");
function wrapWorkerEntrypoint(klass) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return klass;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  return class extends klass {
    #fetchDispatcher = /* @__PURE__ */ __name((request, env, ctx) => {
      this.env = env;
      this.ctx = ctx;
      if (super.fetch === void 0) {
        throw new Error("Entrypoint class does not define a fetch() function.");
      }
      return super.fetch(request);
    }, "#fetchDispatcher");
    #dispatcher = /* @__PURE__ */ __name((type, init) => {
      if (type === "scheduled" && super.scheduled !== void 0) {
        const controller = new __Facade_ScheduledController__(
          Date.now(),
          init.cron ?? "",
          () => {
          }
        );
        return super.scheduled(controller);
      }
    }, "#dispatcher");
    fetch(request) {
      return __facade_invoke__(
        request,
        this.env,
        this.ctx,
        this.#dispatcher,
        this.#fetchDispatcher
      );
    }
  };
}
__name(wrapWorkerEntrypoint, "wrapWorkerEntrypoint");
var WRAPPED_ENTRY;
if (typeof middleware_insertion_facade_default === "object") {
  WRAPPED_ENTRY = wrapExportedHandler(middleware_insertion_facade_default);
} else if (typeof middleware_insertion_facade_default === "function") {
  WRAPPED_ENTRY = wrapWorkerEntrypoint(middleware_insertion_facade_default);
}
var middleware_loader_entry_default = WRAPPED_ENTRY;
export {
  DataSafetyError,
  __INTERNAL_WRANGLER_MIDDLEWARE__,
  buildHistory,
  dataLimits,
  middleware_loader_entry_default as default,
  readArchive,
  readJsonBounded,
  readPublicBoard,
  readTextBounded,
  sanitizeHistoryArchive,
  sanitizePriceSnapshot,
  sources
};
//# sourceMappingURL=index.js.map
