import assert from 'node:assert/strict';
import test from 'node:test';
import { lookupJan, parseBraveResults } from '../src/janLookup.js';

const braveJson = {
  web: {
    results: [
      {
        title: '明治 果汁グミゴールドキウイ 47g | ヨドバシ.com',
        url: 'https://www.yodobashi.com/product/100000001234567890/',
        description: '明治 果汁グミゴールドキウイ 47g 4902777238333 価格 149円（税込）',
        thumbnail: { src: 'https://example.jp/gummy.jpg' }
      },
      {
        title: '関係ないページ',
        url: 'https://example.jp/other',
        description: 'JANの記載なし'
      }
    ]
  }
};

test('parses brave results into a product hit', () => {
  const hits = parseBraveResults(braveJson, '4902777238333');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].name, '明治 果汁グミゴールドキウイ 47g');
  assert.equal(hits[0].price, 149);
  assert.equal(hits[0].imageUrl, 'https://example.jp/gummy.jpg');
});

test('brave is used only after yahoo and rakuten miss', async () => {
  const order = [];
  const result = await lookupJan('4902777238333', {
    yahooAppId: 'y',
    rakutenAppId: 'r',
    braveToken: 'b',
    fetchJsonFn: async (url) => {
      if (url.includes('yahooapis')) { order.push('yahoo'); return { hits: [] }; }
      if (url.includes('rakuten')) { order.push('rakuten'); return { Items: [] }; }
      if (url.includes('brave')) { order.push('brave'); return braveJson; }
      throw new Error('unexpected url ' + url);
    }
  });
  assert.deepEqual(order, ['yahoo', 'rakuten', 'brave']);
  assert.equal(result.source, 'Brave検索');
  assert.match(result.name, /果汁グミ/);
});

test('maker is guessed from the leading token when the source has no brand', async () => {
  const { buildResult, guessMakerFromName } = await import('../src/janLookup.js');
  assert.equal(guessMakerFromName('明治 果汁グミゴールドキウイ 47g'), '明治');
  assert.equal(guessMakerFromName('果汁グミ'), '');
  assert.equal(guessMakerFromName('47g グミ'), '');
  const result = buildResult('4902777238333', [{
    name: '明治 果汁グミゴールドキウイ 47g', price: 158, brand: '', productBrand: '', imageUrl: '', url: ''
  }], 'Brave検索');
  assert.equal(result.maker, '明治');
});
