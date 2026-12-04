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

test('all sources are queried in parallel and brave wins when yahoo and rakuten miss', async () => {
  const called = [];
  const result = await lookupJan('4902777238333', {
    yahooAppId: 'y',
    rakutenAppId: 'r',
    braveToken: 'b',
    fetchJsonFn: async (url) => {
      if (url.includes('yahooapis')) { called.push('yahoo'); return { hits: [] }; }
      if (url.includes('rakuten')) { called.push('rakuten'); return { Items: [] }; }
      if (url.includes('brave')) { called.push('brave'); return braveJson; }
      if (url.includes('openfoodfacts') || url.includes('openproductsfacts') || url.includes('openbeautyfacts')) { called.push('off'); return { status: 0 }; }
      throw new Error('unexpected url ' + url);
    }
  });
  assert.deepEqual(new Set(called), new Set(['yahoo', 'rakuten', 'brave', 'off']));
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

test('open food facts is the final fallback and fills the maker', async () => {
  const { lookupJan } = await import('../src/janLookup.js');
  const result = await lookupJan('4902777238333', {
    fetchJsonFn: async (url) => {
      if (url.includes('openfoodfacts')) {
        return { status: 1, product: { product_name_ja: '果汁グミ ゴールドキウイ', brands: 'Meiji', image_front_url: 'https://example.jp/x.jpg' } };
      }
      throw new Error('no key configured sources must not be called: ' + url);
    }
  });
  assert.equal(result.source, 'Open Food Facts');
  assert.equal(result.maker, 'Meiji');
});

test('source lookups overlap in time instead of running sequentially', async () => {
  const { lookupJan } = await import('../src/janLookup.js');
  const started = Date.now();
  const result = await lookupJan('4902777238333', {
    braveToken: 'b',
    fetchJsonFn: async (url) => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      if (url.includes('brave')) return { web: { results: [] } };
      if (url.includes('openfoodfacts')) {
        return { status: 1, product: { product_name_ja: '果汁グミ ゴールドキウイ', brands: 'Meiji' } };
      }
      throw new Error('unexpected url ' + url);
    }
  });
  const elapsed = Date.now() - started;
  assert.equal(result.source, 'Open Food Facts');
  assert.ok(elapsed < 200, 'expected parallel execution, took ' + elapsed + 'ms');
});

test('a brave quota failure trips the breaker and never sinks other sources', async () => {
  const { lookupJan, braveCooldownRemainingMs } = await import('../src/janLookup.js');
  let braveCalls = 0;
  const fetchJsonFn = async (url) => {
    if (url.includes('brave')) { braveCalls += 1; throw new Error('HTTP 429 for api.search.brave.com'); }
    if (url.includes('yahooapis')) {
      const jan = new URL(url).searchParams.get('jan_code');
      return { hits: [{ name: 'ポカリスエット 500ml', price: 158, janCode: jan, brand: { name: '大塚製薬' } }] };
    }
    return { status: 0 };
  };
  const first = await lookupJan('4987035348702', { yahooAppId: 'y', braveToken: 'b', fetchJsonFn });
  assert.equal(first.source, 'Yahoo!ショッピング');
  assert.equal(braveCalls, 1);
  assert.ok(braveCooldownRemainingMs() > 0);
  const second = await lookupJan('4901234567890', { yahooAppId: 'y', braveToken: 'b', fetchJsonFn });
  assert.equal(second.source, 'Yahoo!ショッピング');
  assert.equal(braveCalls, 1, 'brave must stay silent while cooling down');
});
