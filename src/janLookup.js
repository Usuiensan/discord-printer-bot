import { readFile, writeFile, mkdir} from 'node:fs/promises';
import { dirname } from 'node:path';
import { EscPosBuilder } from './escpos.js';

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
const brands = Array.isArray(brand)? brand: [brand];
for (const entry of brands) {
if (!entry) continue;
for (const variant of [String(entry), String(entry).normalize('NFKC')]) {
if (variant) cleaned = cleaned.split(variant).join(' ');
}
}
cleaned = cleaned
.replace(/]*】/g, ' ')
.replace(/\[[^\]]*\]/g, ' ')
.replace(/（[^）]*×[^）]*）/g, ' ')
.replace(/\([^)]*×[^)]*\)/g, ' ')
.replace(/(公式ショップ|公式|オフィシャル)\s*$/g, ' ');
for (const phrase of PROMO_PHRASES) {
cleaned = cleaned.split(phrase).join(' ');
}
cleaned = cleaned.replace(/\s*\d+(?:\.\d+)?\s*(?:ml|L|g|kg)?\s*[×xX]\s*\d+\s*(?:本|個|袋|缶|箱|枚|パック)?(?:入り?|セット)?\s*$/i, (match) => {
const capacity = match.match(/\d+(?:\.\d+)?\s*(?:ml|L|g|kg)/i);
return capacity? ' ' + capacity[0]: ' ';
});
cleaned = cleaned.replace(/\s+/g, ' ').trim();
const compact = cleaned.replace(/ /g, '');
const full = toFullWidth(compact);
if (fullWidthLength(full) <= 16) return full;
const capacityMatch = compact.match(CAPACITY_SUFFIX_PATTERN);
const suffix = capacityMatch? toFullWidth(capacityMatch[1].replace(/ /g, '')): '';
const suffixLen = fullWidthLength(suffix);
const mainPart = suffix? compact.slice(0, compact.length - capacityMatch[1].length): compact;
const mainFull = toFullWidth(mainPart);
const budget = Math.max(0, 16 - suffixLen);
const truncated = [...mainFull].slice(0, budget).join('').replace(/[・、,，]$/u, '');
return [...(truncated + suffix)].slice(0, 16).join('');
}

export function extractPackCount(name) {
const normalized = String(name?? '').normalize('NFKC');
let max = 1;
for (const match of normalized.matchAll(/(\d+)\s*(?:本|個|袋|缶|枚|パック|箱|食|錠|粒|包|組)/g)) {
const count = Number(match[1]);
if (Number.isFinite(count) && count > max) max = count;
}
return max;
}

export function isCaseSaleName(name) {
return CASE_SALE_PATTERN.test(String(name?? '')) || extractPackCount(name) >= 6;
}

function medianOf(values) {
const sorted = [...values].sort((a, b) => a - b);
const mid = Math.floor(sorted.length / 2);
return sorted.length % 2 === 1? sorted[mid]: Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

export function summarizePrices(hits) {
const all = hits.filter((hit) => Number.isFinite(hit.price) && hit.price > 0);
if (all.length === 0) return null;
const singles = all.filter((hit) =>!isCaseSaleName(hit.name));
if (singles.length >= 2) {
const prices = singles.map((hit) => hit.price);
return {
median: medianOf(prices),
min: Math.min(...prices),
max: Math.max(...prices),
count: singles.length,
singleOnly: true,
packCount: 1,
unitPrice: null
};
}
const prices = all.map((hit) => hit.price);
const packCounts = all.map((hit) => extractPackCount(hit.name)).sort((a, b) => a - b);
const packCount = packCounts[Math.floor(packCounts.length / 2)];
const median = medianOf(prices);
return {
median,
min: Math.min(...prices),
max: Math.max(...prices),
count: all.length,
singleOnly: false,
packCount,
unitPrice: packCount >= 24? Math.round(median / packCount): null
};
}

export function parseYahooHits(json, jan) {
const hits = Array.isArray(json?.hits)? json.hits: [];
return hits
.filter((hit) =>!hit.janCode || String(hit.janCode) === jan)
.map((hit) => {
const parents = (Array.isArray(hit.parentBrands)? hit.parentBrands: [])
.map((entry) => String(entry?.name?? ''))
.filter((name) => name && name!== 'ブランド');
const maker = parents.length > 0? parents[parents.length - 1]: String(hit.brand?.name?? '');
return {
name: String(hit.name?? ''),
price: Number(hit.price),
brand: maker,
productBrand: String(hit.brand?.name ?? ''),
imageUrl: String(hit.image?.medium ?? hit.image?.small ?? ''),
url: String(hit.url ?? '')
};
})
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
brand: '',
productBrand: '',
imageUrl: String(item.mediumImageUrls?.[0]?.imageUrl ?? item.smallImageUrls?.[0]?.imageUrl ?? '').replace('_ex=128x128', '_ex=300x300'),
url: String(item.itemUrl ?? '')
}))
.filter((hit) => hit.name);
}

export function createThrottle(minIntervalMs) {
let queue = Promise.resolve();
let lastStartedAt = 0;
return function waitSlot() {
const run = queue.then(async () => {
const wait = Math.max(0, lastStartedAt + minIntervalMs - Date.now());
if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
lastStartedAt = Date.now();
});
queue = run.catch(() => {});
return run;
};
}

// Yahoo! and Rakuten both cap usage at 1 query/second per application ID.
const waitYahooSlot = createThrottle(1000);
const waitRakutenSlot = createThrottle(1000);

async function fetchJson(url, timeoutMs = 8000) {
const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs)});
if (!response.ok) throw new Error(`HTTP ${response.status} for ${new URL(url).hostname}`);
return response.json();
}

export async function fetchYahooJan(jan, appId, fetchJsonFn = fetchJson) {
await waitYahooSlot();
const url = new URL('https://shopping.yahooapis.jp/ShoppingWebService/V3/itemSearch');
url.searchParams.set('appid', appId);
url.searchParams.set('jan_code', jan);
url.searchParams.set('results', '30');
const json = await fetchJsonFn(url.toString());
return parseYahooHits(json, jan);
}

export async function fetchRakutenJan(jan, appId, fetchJsonFn = fetchJson) {
await waitRakutenSlot();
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
const productBrand = hits.find((hit) => hit.productBrand)?.productBrand?? '';
const representative = [...hits].sort((a, b) => {
const aCase = isCaseSaleName(a.name)? 1: 0;
const bCase = isCaseSaleName(b.name)? 1: 0;
if (aCase!== bCase) return aCase - bCase;
return a.name.length - b.name.length;
})[0];
return {
jan,
name: representative.name,
shortName: shortenProductName(representative.name, [brand]),
maker: brand || '不明',
price,
source,
imageUrl: representative.imageUrl || hits.find((hit) => hit.imageUrl)?.imageUrl || '',
url: representative.url || '',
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

export function priceText(result) {
if (!result?.price) return '不明（価格情報なし）';
const price = result.price;
const range = price.min.toLocaleString('ja-JP') + '〜' + price.max.toLocaleString('ja-JP') + '円';
if (price.singleOnly) {
return '約' + price.median.toLocaleString('ja-JP') + '円（税込・参考） ' + result.source + ' 単品' + price.count + '件の中央値（' + range + '）';
}
if (price.unitPrice) {
return '約' + price.median.toLocaleString('ja-JP') + '円（税込・参考） ' + result.source + ' ' + price.packCount + '本ケース' + price.count + '件の中央値（1本あたり約' + price.unitPrice.toLocaleString('ja-JP') + '円）';
}
return '約' + price.median.toLocaleString('ja-JP') + '円（税込・参考） ' + result.source + ' ' + price.count + '件の中央値（' + range + '）';
}

export function buildJanEmbedData(result) {
if (!result) return null;
return {
title: result.shortName,
description: result.name && result.name !== result.shortName ? result.name : null,
fields: [
{ name: 'JAN', value: result.jan, inline: true },
{ name: '販売・製造', value: result.maker, inline: true },
{ name: '小売価格', value: priceText(result), inline: false }
],
imageUrl: result.imageUrl || '',
url: result.url || '',
footer: result.source + ' / ボタンで商品ラベル（情報＋写真＋バーコード）を印刷できます'
};
}

export async function buildJanLabelBytes(result, imageBuffer = null, widthDots = 576) {
const printer = new EscPosBuilder({ widthDots });
printer.initialize();
printer.align('center');
if (imageBuffer) {
await printer.image(imageBuffer, { maxWidth: 360, dither: 'ordered' });
printer.feed(1);
}
printer.align('left');
printer.bold(true);
printer.size(2, 2);
printer.line(result.shortName);
printer.size(1, 1);
printer.bold(false);
printer.line('販売・製造：' + result.maker);
printer.line('小売価格：' + priceText(result));
printer.line('JAN ' + result.jan);
printer.feed(1);
printer.barcode(result.jan.length === 13 ? 'jan13' : 'jan8', result.jan, { height: 80, hri: 'below' });
printer.feed(2);
printer.cut('partial');
return printer.build();
}

export function formatJanReply(result) {
if (!result) return null;
const lines = [
`JAN ${result.jan}`,
`商品名：${result.shortName}`,
`販売・製造：${result.maker}`
];
if (result.price) {

const price = result.price;
const range = price.min.toLocaleString('ja-JP') + '〜' + price.max.toLocaleString('ja-JP') + '円';
if (price.singleOnly) {
lines.push('小売価格：約' + price.median.toLocaleString('ja-JP') + '円（税込・参考） ' + result.source + ' 単品' + price.count + '件の中央値（' + range + '）');
} else if (price.unitPrice) {
lines.push('小売価格：約' + price.median.toLocaleString('ja-JP') + '円（税込・参考） ' + result.source + ' ' + price.packCount + '本ケース' + price.count + '件の中央値（1本あたり約' + price.unitPrice.toLocaleString('ja-JP') + '円）');
} else {
lines.push('小売価格：約' + price.median.toLocaleString('ja-JP') + '円（税込・参考） ' + result.source + ' ' + price.count + '件の中央値（' + range + '）');
}
} else {
lines.push('小売価格：不明（価格情報なし）');
}
if (result.name && result.name!== result.shortName) {
lines.push(`正式名称：${result.name}`);
}
return lines.join('\n');
}
