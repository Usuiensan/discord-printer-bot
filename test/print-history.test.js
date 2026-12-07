import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  compareSnowflakes,
  hasBotPrintedReaction,
  loadPrintHistory,
  savePrintHistory,
  seedChannelLastMessageId,
  selectCatchupMessages,
  updateLastPrintedMessageId
} from '../src/printHistory.js';

test('updateLastPrintedMessageId only advances monotonically', () => {
  const state = { lastPrintedMessageIds: {} };
  assert.equal(updateLastPrintedMessageId(state, 'ch1', '100'), true);
  assert.equal(state.lastPrintedMessageIds.ch1, '100');
  assert.equal(updateLastPrintedMessageId(state, 'ch1', '99'), false);
  assert.equal(state.lastPrintedMessageIds.ch1, '100');
  assert.equal(updateLastPrintedMessageId(state, 'ch1', '1000'), true);
  assert.equal(state.lastPrintedMessageIds.ch1, '1000');
});

test('seedChannelLastMessageId only sets when absent', () => {
  const state = { lastPrintedMessageIds: {} };
  assert.equal(seedChannelLastMessageId(state, 'ch1', '500'), true);
  assert.equal(seedChannelLastMessageId(state, 'ch1', '900'), false);
  assert.equal(state.lastPrintedMessageIds.ch1, '500');
});

test('selectCatchupMessages filters own bot, old, already-reacted, and sorts oldest-first', () => {
  const now = 1_700_000_000_000;
  const messages = [
    { id: '105', author: { id: 'u1' }, createdTimestamp: now - 1000 },
    { id: '103', author: { id: 'u2', bot: true }, createdTimestamp: now - 3000 }, // other bot (e.g. barcode bot) -> printable!
    { id: '104', author: { id: 'bot-self', bot: true }, createdTimestamp: now - 2000 }, // self -> skip
    { id: '102', author: { id: 'u1' }, createdTimestamp: now - 4000, reactions: { cache: [{ emoji: { toString: () => '✅' }, me: true }] } }, // already printed -> skip
    { id: '101', author: { id: 'u1' }, createdTimestamp: now - 100_000_000 }, // too old -> skip
    { id: '100', author: { id: 'u1' }, createdTimestamp: now - 5000 } // <= lastPrinted -> skip
  ];

  const picked = selectCatchupMessages(messages, {
    lastPrintedMessageId: '100',
    botUserId: 'bot-self',
    printedReactions: ['✅', '🧻'],
    maxAgeMs: 60_000,
    maxMessages: 10,
    now
  });

  assert.deepEqual(picked.map((m) => m.id), ['103', '105']);
});

test('selectCatchupMessages returns empty without baseline and enforces maxMessages', () => {
  const now = Date.now();
  const messages = [
    { id: '201', author: { id: 'u1' }, createdTimestamp: now },
    { id: '202', author: { id: 'u1' }, createdTimestamp: now },
    { id: '203', author: { id: 'u1' }, createdTimestamp: now }
  ];
  assert.deepEqual(selectCatchupMessages(messages, { lastPrintedMessageId: null }), []);
  const picked = selectCatchupMessages(messages, { lastPrintedMessageId: '200', maxMessages: 2, now });
  assert.deepEqual(picked.map((m) => m.id), ['201', '202']);
});

test('loadPrintHistory and savePrintHistory persist JSON cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'print-history-'));
  try {
    const file = join(dir, 'run', 'print-history.json');
    const empty = await loadPrintHistory(file);
    assert.deepEqual(empty.lastPrintedMessageIds, {});
    updateLastPrintedMessageId(empty, 'ch1', '1234567890123456789');
    await savePrintHistory(file, empty);
    const loaded = await loadPrintHistory(file);
    assert.equal(loaded.lastPrintedMessageIds.ch1, '1234567890123456789');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('compareSnowflakes handles large 64-bit Discord IDs accurately', () => {
  assert.equal(compareSnowflakes('1300000000000000001', '1300000000000000002'), -1);
  assert.equal(compareSnowflakes('999999999999999999', '1000000000000000000'), -1);
  assert.equal(hasBotPrintedReaction({ reactions: { cache: [] } }, 'me', ['✅']), false);
});
