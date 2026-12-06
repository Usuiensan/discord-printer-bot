import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize, buildSlipBytes } from '../tools/izu-ledger/server.mjs';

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
