import assert from 'node:assert/strict';
import test from 'node:test';
import { buildResult, extractPackCount, formatJanReply, parseYahooHits, summarizePrices } from '../src/janLookup.js';

test('extracts pack counts from case-sale names', () => {
  assert.equal(extractPackCount('大塚製薬 ポカリスエット 300ml ペットボトル 24本 1ケース'), 24);
  assert.equal(extractPackCount('ポカリスエット 300ml×24本'), 24);
  assert.equal(extractPackCount('ポカリスエット 500ml'), 1);
  assert.equal(extractPackCount('スティックコーヒー 10本入'), 10);
});

test('case-only results give a per-unit estimate for 24+ packs', () => {
  const summary = summarizePrices([
    { name: 'ポカリスエット 300ml 24本', price: 3126 },
    { name: 'ポカリスエット 300ml×24本', price: 3360 },
    { name: 'ポカリスエット 300ml (24本入)', price: 2680 }
  ]);
  assert.equal(summary.singleOnly, false);
  assert.equal(summary.packCount, 24);
  assert.equal(summary.median, 3126);
  assert.equal(summary.unitPrice, 130);
});

test('small pack products keep their pack price without unit conversion', () => {
  const summary = summarizePrices([
    { name: 'スティックコーヒー 10本入', price: 800 },
    { name: 'スティックコーヒー 10本入', price: 900 }
  ]);
  assert.equal(summary.median, 850);
  assert.equal(summary.unitPrice, null);
});

test('maker comes from parentBrands, product brand is kept separate', () => {
  const hits = parseYahooHits({
    hits: [{
      name: '大塚製薬 ポカリスエット 300ml',
      price: 150,
      janCode: '4987035348702',
      brand: { name: 'ポカリスエット' },
      parentBrands: [{ name: 'ブランド' }, { name: '大塚製薬' }]
    }]
  }, '4987035348702');
  assert.equal(hits[0].brand, '大塚製薬');
  assert.equal(hits[0].productBrand, 'ポカリスエット');
});

test('reply for case-only JAN shows the case price first, then the unit price', () => {
  const result = buildResult('4987035348702', [
    { name: '大塚製薬 ポカリスエット 300ml ペットボトル 24本 1ケース', price: 3126, brand: '大塚製薬', productBrand: 'ポカリスエット' },
    { name: '大塚製薬 ポカリスエット 300ml×24本', price: 3360, brand: '大塚製薬', productBrand: 'ポカリスエット' },
    { name: '大塚製薬 ポカリスエット 300ml 24本', price: 2680, brand: '大塚製薬', productBrand: 'ポカリスエット' }
  ], 'Yahoo!ショッピング');
  const reply = formatJanReply(result);
  assert.match(reply, /ブランド：大塚製薬/);
  assert.ok(reply.indexOf('約3,126円') >= 0 && reply.indexOf('約3,126円') < reply.indexOf('1本あたり約130円'));
});

test('content quantities like tablets are not pack counts', () => {
  assert.equal(extractPackCount('バファリンA 40錠 指定2類医薬品'), 1);
  assert.equal(extractPackCount('正露丸 100粒'), 1);
  assert.equal(extractPackCount('胃薬 30包'), 1);
  const summary = summarizePrices([
    { name: 'バファリンA 40錠', price: 943 },
    { name: 'バファリンA 40錠 指定2類医薬品', price: 980 },
    { name: '【指定第2類医薬品】バファリンA 40錠', price: 900 }
  ]);
  assert.equal(summary.singleOnly, true);
  assert.equal(summary.median, 943);
});
