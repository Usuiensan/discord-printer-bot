import { readFile, writeFile, mkdir} from 'node:fs/promises';
import { dirname} from 'node:path';

// JAN (EAN) lookup: Yahoo! Shopping API v3 (jan_code direct search) as the
// primary source, Rakuten Ichiba API (keyword=JAN, caption-verified) as a
// fallback. Results are cached to a JSON file so repeat lookups are instant
// and the free API quotas are not burned.

const CASE_SALE_PATTERN =
/(?:[×xXｘ]\s*\d+|\d+\s*(?:本|個|袋|缶|箱|枚|パック)\s*(?:入り?|セット)|\d+本セット|ケース|まとめ買い|業務用)/;

const PROMO_PHRASES = [
'送料無料', '送料込み', '期間限定', '数量限定', 'お買い得', 'ポイント消化',
'あす楽', '即日発送', '新品', '未開封', '正規品', '国内正規品'
];

const CAPACITY_SUFFIX_PATTERN =
/(\d+(?:[.,]\d+)?\s*(?:ml|mL|ML|L|リットル|g|kg|mg|枚|個|本|袋|錠|粒|包|缶|食|回分|日分|人分|m|cm|mm|組|巻|足|色|種))\s*$/i;

export function normalizeJanInput(text) {
const digits = String(text?? '')
.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
.replace(/[\s\-‐ー]/g, '');
if (!/^\d+$/.test(digits)) return null;
if (digits.length!== 8 && digits.length!== 13) return null;
return digits;
}

export function isValidJanCheckDigit(jan) {
if (!/^\d{8}$|^\d{13}$/.test(jan?? '')) return false;
const digits = [...jan].map(Number);
const check = digits.pop();
// EAN-13: weights 1,3,1,3... from the left. EAN-8: weights 3,1,3,1...
const startWeight = jan.length === 13? 1: 3;
const sum = digits.reduce((total, digit, index) => {
const weight = index % 2 === 0? startWeight: startWeight === 1? 3: 1;
return total + digit * weight;
}, 0);
return (10 - (sum % 10)) % 10 === check;
}

export function parseJanCode(text) {
const jan = normalizeJanInput(text);
if (!jan) return null;
return { jan, checkDigitOk: isValidJanCheckDigit(jan)};
}

export function toFullWidth(text) {
return String(text?? '')
.replace(/[!-~]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0xfee0))
.replace(/ /g, '　');
}

export function fullWidthLength(text) {
return [...String(text?? '')].length;
}

export function shortenProductName(name, brand = '') {
let cleaned = String(name?? '').normalize('NFKC');
if (brand) {
for (const variant of [String(brand), String(brand).normalize('NFKC')]) {
if (variant) cleaned = cleaned.split(variant).join(' ');
}
}
cleaned = cleaned
.replace(/]*】/g, ' ')
.replace(/\[[^\]]*\]/g, ' ')
.replace(/（[^）]*×[^）]*）/g, ' ')
.replace(/\([^)]*×[^)]*\)/g, ' ');
for (const phrase of PROMO_PHRASES) {
cleaned = cleaned.split(phrase).join(' ');
}
// Drop a trailing case-sale segment such as " 500ml×24本" or "(24本入)".
cleaned = cleaned.replace(/\s*\d+(?:\.\d+)?\s*(?:ml|L|g|kg)?\s*[×xX]\s*\d+\s*(?:本|個|袋|缶|箱|枚|パック)?(?:入り?|セット)?\s*$/i, (match) => {
const capacity = match.match(/\d+(?:\.\d+)?\s*(?:ml|L|g|kg)/i);
return capacity? ` ${capacity[0]}`: ' ';
});
cleaned = cleaned.replace(/\s+/g, ' ').trim();

const full = toFullWidth(cleaned.replace(/ /g, ' '));
if (fullWidthLength(full) <= 16) return full;

const capacityMatch = cleaned.match(CAPACITY_SUFFIX_PATTERN);
const suffix = capacityMatch? toFullWidth(capacityMatch[1].replace(/ /g, '')): '';
const suffixLen = fullWidthLength(suffix);
const mainPart = suffix
? cleaned.slice(0, cleaned.length - capacityMatch[1].length).trim()
: cleaned;
const mainFull = toFullWidth(mainPart.replace(/ /g, ' '));
const budget = Math.max(0, 16 - suffixLen);
const truncated = [...mainFull].slice(0, budget).join('').replace(/[　・、,，]$/u, '');
return [...`${truncated}${suffix}`].slice(0, 16).join('');
}

export function isCaseSaleName(name) {
return CASE_SALE_PATTERN.test(String(name?? ''));
}

export function summarizePrices(hits) {
const all = hits.filter((hit) => Number.isFinite(hit.price) && hit.price > 0);
if (all.length === 0) return null;
const singles = all.filter((hit) =>!isCaseSaleName(hit.name));
const pool = singles.length > 0? singles: all;
const prices = pool.map((hit) => hit.price).sort((a, b) => a - b);
const mid = Math.floor(prices.length / 2);
const median = prices.length % 2 === 1? prices[mid]: Math.round((prices[mid - 1] + prices[mid]) / 2);
return {
median,
min: prices[0],
max: prices[prices.length - 1],
count: pool.length,
singleOnly: singles.length > 0
};
}

export function parseYahooHits(json, jan) {
const hits = Array.isArray(json?.hits)? json.hits: [];
return hits
.filter((hit) =>!hit.janCode || String(hit.janCode) === jan)
.map((hit) => ({
name: String(hit.name?? ''),
price: Number(hit.price),
brand: String(hit.brand?.name?? hit.parentBrands?.[0]?.name?? '')
}))
.filter((hit) => hit.name);
}

export function parseRakutenHits(json, jan) {
const items = Array.isArray(json?.Items)? json.Items: [];
return items
.map((entry) => entry.Item?? entry)
.filter((item) => String(item.itemCaption?? '').includes(jan) || String(item.itemName?? '').includes(jan))
.map((item) => ({
name: String(item.itemName?? ''),
price: Number(item.itemPrice),
brand: ''
}))
.filter((hit) => hit.name);
}

async function fetchJson(url, timeoutMs = 8000) {
const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs)});
if (!response.ok) throw new Error(`HTTP ${response.status} for ${new URL(url).hostname}`);
return response.json();
}

export async function fetchYahooJan(jan, appId, fetchJsonFn = fetchJson) {
const url = new URL('https://shopping.yahooapis.jp/ShoppingWebService/V3/itemSearch');
url.searchParams.set('appid', appId);
url.searchParams.set('jan_code', jan);
url.searchParams.set('results', '30');
const json = await fetchJsonFn(url.toString());
return parseYahooHits(json, jan);
}

export async function fetchRakutenJan(jan, appId, fetchJsonFn = fetchJson) {
const url = new URL('https://app.rakuten.co.jp/services/api/IchibaItem/Search/20220601');
url.searchParams.set('applicationId', appId);
url.searchParams.set('keyword', jan);
url.searchParams.set('hits', '30');
const json = await fetchJsonFn(url.toString());
return parseRakutenHits(json, jan);
}

export function buildResult(jan, hits, source) {
if (!hits || hits.length === 0) return null;
const price = summarizePrices(hits);
const brand = hits.find((hit) => hit.brand)?.brand?? '';
const representative = [...hits].sort((a, b) => {
const aCase = isCaseSaleName(a.name)? 1: 0;
const bCase = isCaseSaleName(b.name)? 1: 0;
if (aCase!== bCase) return aCase - bCase;
return a.name.length - b.name.length;
})[0];
return {
jan,
name: representative.name,
shortName: shortenProductName(representative.name, brand),
maker: brand || '不明',
price,
source,
foundAt: new Date().toISOString()
};
}

export async function loadJanCache(cachePath) {
if (!cachePath) return {};
try {
return JSON.parse(await readFile(cachePath, 'utf8'));
} catch {
return {};
}
}

export async function saveJanCache(cachePath, cache) {
if (!cachePath) return;
await mkdir(dirname(cachePath), { recursive: true});
await writeFile(cachePath, `${JSON.stringify(cache, null, 2)}\n`, 'utf8');
}

export async function lookupJan(jan, options = {}) {
const { yahooAppId = '', rakutenAppId = '', cache = null, fetchJsonFn} = options;
if (cache && cache[jan]) return {...cache[jan], fromCache: true};

let result = null;
if (yahooAppId) {
const hits = await fetchYahooJan(jan, yahooAppId, fetchJsonFn).catch(() => []);
result = buildResult(jan, hits, 'Yahoo!ショッピング');
}
if (!result && rakutenAppId) {
const hits = await fetchRakutenJan(jan, rakutenAppId, fetchJsonFn).catch(() => []);
result = buildResult(jan, hits, '楽天市場');
}
if (result && cache) cache[jan] = result;
return result;
}

export function formatJanReply(result) {
if (!result) return null;
const lines = [
`JAN ${result.jan}`,
`商品名：${result.shortName}`,
`販売・製造：${result.maker}`
];
if (result.price) {
lines.push(
`小売価格：約${result.price.median.toLocaleString('ja-JP')}円（税込・参考）` +
` ${result.source} 単品${result.price.count}件の中央値（${result.price.min.toLocaleString('ja-JP')}〜${result.price.max.toLocaleString('ja-JP')}円）`
);
} else {
lines.push('小売価格：不明（価格情報なし）');
}
if (result.name && result.name!== result.shortName) {
lines.push(`正式名称：${result.name}`);
}
return lines.join('\n');
}
