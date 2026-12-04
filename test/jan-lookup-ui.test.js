import assert from 'node:assert/strict';
import test from 'node:test';
import { buildJanEmbedData, buildJanLabelBytes, buildResult, parseYahooHits } from '../src/janLookup.js';

const sampleJson = {
  hits: [{
    name: '大塚製薬 ポカリスエット 300ml ペットボトル 24本 1ケース',
    price: 3126,
    janCode: '4987035348702',
    url: 'https://store.shopping.yahoo.co.jp/example/1.html',
    image: { small: 'https://example.jp/s.jpg', medium: 'https://example.jp/m.jpg' },
    brand: { name: 'ポカリスエット' },
    parentBrands: [{ name: 'ブランド' }, { name: '大塚製薬' }]
  }, {
    name: '大塚製薬 ポカリスエット 300ml×24本',
    price: 3360,
    janCode: '4987035348702',
    brand: { name: 'ポカリスエット' },
    parentBrands: [{ name: 'ブランド' }, { name: '大塚製薬' }]
  }, {
    name: '大塚製薬 ポカリスエット 300ml 24本',
    price: 2680,
    janCode: '4987035348702',
    brand: { name: 'ポカリスエット' },
    parentBrands: [{ name: 'ブランド' }, { name: '大塚製薬' }]
  }]
};

test('yahoo hits carry image and product urls', () => {
  const hits = parseYahooHits(sampleJson, '4987035348702');
  assert.equal(hits[0].imageUrl, 'https://example.jp/m.jpg');
  assert.equal(hits[0].url, 'https://store.shopping.yahoo.co.jp/example/1.html');
});

test('embed data is a table of jan, maker and price with the product image', () => {
  const result = buildResult('4987035348702', parseYahooHits(sampleJson, '4987035348702'), 'Yahoo!ショッピング');
  const data = buildJanEmbedData(result);
  assert.equal(data.title, result.shortName);
  assert.equal(data.imageUrl, 'https://example.jp/m.jpg');
  const byName = Object.fromEntries(data.fields.map((field) => [field.name, field.value]));
  assert.equal(byName.JAN, '4987035348702');
  assert.equal(byName['販売・製造'], '大塚製薬');
  assert.match(byName['小売価格'], /約3,126円/);
  assert.match(byName['小売価格'], /1本あたり約130円/);
});

test('label bytes contain a JAN-13 barcode command for the jan', async () => {
  const result = buildResult('4987035348702', parseYahooHits(sampleJson, '4987035348702'), 'Yahoo!ショッピング');
  const bytes = await buildJanLabelBytes(result, null);
  assert.ok(Buffer.isBuffer(bytes) && bytes.length > 50);
  const marker = Buffer.from([0x1d, 0x6b, 0x43, 0x0d]);
  assert.ok(bytes.includes(marker), 'GS k 67 (JAN13) header present');
  assert.ok(bytes.includes(Buffer.from('4987035348702', 'ascii')), 'JAN digits present');
});

test('label bytes for an 8-digit jan use the JAN-8 symbology', async () => {
  const result = {
    jan: '49010020',
    shortName: 'テスト',
    name: 'テスト',
    maker: 'テスト社',
    price: null,
    source: 'Yahoo!ショッピング',
    imageUrl: '',
    url: ''
  };
  const bytes = await buildJanLabelBytes(result, null);
  const marker = Buffer.from([0x1d, 0x6b, 0x44, 0x08]);
  assert.ok(bytes.includes(marker), 'GS k 68 (JAN8) header present');
});
