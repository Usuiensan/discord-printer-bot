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
