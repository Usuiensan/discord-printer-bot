import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { summarize, buildSlipBytes } from '../tools/izu-ledger/server.mjs';

test('form is image-reading only, with photo decode fallback for iOS Chrome', () => {
  const html = readFileSync(new URL('../tools/izu-ledger/form.html', import.meta.url), 'utf8');
  for (const id of ['name', 'type', 'pool', 'amount', 'store', 'content', 'note']) {
    assert.ok(!html.includes(`id="${id}"`), `input #${id} must be removed`);
  }
  // No dead-end "unsupported browser" gate: ZXing loads with CDN fallback,
  // and a still-photo decode path exists when camera video is unavailable.
  assert.ok(!html.includes('このブラウザはバーコード読み取り未対応です'));
  assert.ok(html.includes('decodeFromImageUrl'));
  assert.ok(html.includes('cdn.jsdelivr.net/npm/@zxing/browser@0.1.5/umd/zxing-browser.min.js'));
  assert.ok(html.includes('バーコード写真から読み取る'));
});

test('summarize computes unsettled advances and pool balance', () => {
  const s = summarize([
    { name: 'A', type: '入金', pool: '食事', amount: 5500 },
    { name: 'B', type: '入金', pool: '食事', amount: 5500 },
    { name: 'A', type: '立替', pool: '食事', amount: 3000 },
    { name: 'A', type: '返金', pool: '食事', amount: 3000 },
    { name: 'B', type: '出金', pool: '食事', amount: 2000 },
  ]);
  assert.equal(s.people.A.未精算, 0);
  assert.equal(s.pools.食事.残高, 5500 * 2 - 2000 - 3000);
});

test('slip bytes contain entry id QR payload and cut', () => {
  const bytes = buildSlipBytes({ id: 12, createdAt: '2027-01-09T06:00:00Z', name: 'うすいえんさん',
    type: '立替', pool: '食事', amount: 1234, content: 'BBQ食材', items: [], note: '' });
  assert.ok(bytes.length > 100);
  assert.ok(bytes.includes(Buffer.from('IZU-LEDGER-12')));
});
