import assert from 'node:assert/strict';
import test from 'node:test';

const ISDN_XML = '<?xml version="1.0"?><isdn><item key="2784702901978">'
  + '<product-name>みほん同人誌</product-name><publisher-name>見本サークル</publisher-name>'
  + '<price>100</price><sample-image-uri>https://isdn.jp/images/thumbs/2784702901978.png</sample-image-uri>'
  + '</item></isdn>';

test('ISDN codes resolve through the official isdn.jp XML', async () => {
  const { lookupJan, classifyJanCode } = await import('../src/janLookup.js');
  assert.equal(classifyJanCode('2784702901978').kind, 'ISDN（国際標準同人誌番号）');
  const result = await lookupJan('2784702901978', {
    fetchTextFn: async (url) => { assert.ok(url.includes('isdn.jp/xml/')); return ISDN_XML; },
    fetchJsonFn: async () => { throw new Error('shopping sources must not be called for ISDN'); }
  });
  assert.equal(result.name, 'みほん同人誌');
  assert.equal(result.maker, '見本サークル');
  assert.equal(result.source, '同人誌DB（ISDN）');
});

test('ISBN codes resolve through openBD before shopping sources', async () => {
  const { lookupJan } = await import('../src/janLookup.js');
  const result = await lookupJan('9784072966969', {
    yahooAppId: 'unused',
    fetchJsonFn: async (url) => {
      if (url.includes('api.openbd.jp')) {
        return [{ summary: { title: 'テストの本', publisher: 'テスト出版', author: '山田太郎', cover: '' }, onix: { ProductSupply: { SupplyDetail: { Price: [{ PriceAmount: '1200' }] } } } }];
      }
      throw new Error('shopping sources must not be called when openBD hits: ' + url);
    }
  });
  assert.equal(result.name, 'テストの本');
  assert.equal(result.maker, 'テスト出版');
  assert.equal(result.source, 'openBD（書誌情報）');
});

test('magazine codes show their magazine code in the classification', async () => {
  const { classifyJanCode } = await import('../src/janLookup.js');
  assert.ok(classifyJanCode('4910299310550').detail.includes('02993'));
});

test('ISBN falls back to the National Diet Library when openBD misses', async () => {
  const { lookupJan } = await import('../src/janLookup.js');
  const result = await lookupJan('9784000000000', {
    fetchJsonFn: async (url) => {
      if (url.includes('api.openbd.jp')) return [null];
      throw new Error('unexpected json source: ' + url);
    },
    fetchTextFn: async (url) => {
      assert.ok(url.includes('ndlsearch.ndl.go.jp'));
      return '<rss><channel><title>9784000000000 - 国立国会図書館サーチ OpenSearch</title>'
        + '<item><title>NDLの本</title><dc:publisher>NDL出版</dc:publisher><dcndl:price>1500円</dcndl:price></item></channel></rss>';
    }
  });
  assert.equal(result.name, 'NDLの本');
  assert.equal(result.maker, 'NDL出版');
  assert.equal(result.source, '国立国会図書館');
});

test('in-store codes decode the embedded price from digits 9-12', async () => {
  const { decodeInstoreCode, classifyJanCode, parseJanCode } = await import('../src/janLookup.js');
  assert.deepEqual(decodeInstoreCode('0283125701780'), { price: 178 });
  assert.deepEqual(decodeInstoreCode('0240099307998'), { price: 799 });
  assert.equal(decodeInstoreCode('4901234567890'), null);
  assert.equal(classifyJanCode('0283125701780').kind, 'インストアコード');
  assert.deepEqual(parseJanCode('0283125701780'), { jan: '0283125701780', checkDigitOk: true });
});

test('20-digit discount label codes decode base price and rate', async () => {
  const { decodeInstoreCode, classifyJanCode, parseJanCode } = await import('../src/janLookup.js');
  assert.equal(classifyJanCode('02321284036581000409').kind, '値引きコード（上貼りシール）');
  assert.deepEqual(parseJanCode('02321284036581000409'), { jan: '02321284036581000409', checkDigitOk: true });
  assert.deepEqual(decodeInstoreCode('02321284036581000409'), {
    isDiscountLabel: true, basePrice: 365, discountRate: 40, finalPrice: 219
  });
});

test('in-store and discount codes never hit shopping sources', async () => {
  const { lookupJan } = await import('../src/janLookup.js');
  const fail = async () => { throw new Error('sources must not be called'); };
  assert.equal(await lookupJan('0283125701780', { yahooAppId: 'x', braveToken: 'x', fetchJsonFn: fail, fetchTextFn: fail }), null);
  assert.equal(await lookupJan('02321284036581000409', { yahooAppId: 'x', braveToken: 'x', fetchJsonFn: fail, fetchTextFn: fail }), null);
});

test('UPC in-store codes (12 digits) decode the embedded price', async () => {
  const { parseJanCode, classifyJanCode, decodeInstoreCode, lookupJan } = await import('../src/janLookup.js');
  assert.deepEqual(parseJanCode('220885602131'), { jan: '220885602131', checkDigitOk: true });
  assert.equal(classifyJanCode('220885602131').kind, 'インストアコード（UPC）');
  assert.deepEqual(decodeInstoreCode('220885602131'), { price: 213 });
  const fail = async () => { throw new Error('sources must not be called'); };
  assert.equal(await lookupJan('220885602131', { yahooAppId: 'x', braveToken: 'x', fetchJsonFn: fail, fetchTextFn: fail }), null);
});

test('book second codes (192) decode classification and price', async () => {
  const { classifyJanCode, decodeBookCode, lookupJan } = await import('../src/janLookup.js');
  assert.equal(classifyJanCode('1920282012807').kind, '書籍コード（2段目）');
  assert.deepEqual(decodeBookCode('1920282012807'), { classification: 'C0282', price: 1280 });
  assert.equal(decodeBookCode('9784072966969'), null);
  const fail = async () => { throw new Error('sources must not be called'); };
  assert.equal(await lookupJan('1920282012807', { yahooAppId: 'x', braveToken: 'x', fetchJsonFn: fail, fetchTextFn: fail }), null);
});
