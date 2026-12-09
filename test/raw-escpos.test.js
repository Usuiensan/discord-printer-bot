import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRawEscposHexPayload, parseRawEscposMessageCommand } from '../src/rawEscpos.js';

const baseConfig = {
  messageCommandPrefix: '!',
  rawEscposUserIds: [],
  rawEscposAdminUserIds: ['admin-1'],
  rawEscposMaxBytes: 4096
};

test('any user can run !raw-escpos without being in rawEscposUserIds', () => {
  const result = parseRawEscposMessageCommand(
    { author: { id: 'random-user' }, content: '!raw-escpos 1B 40 48 65 6C 6C 6F 0A' },
    baseConfig
  );
  assert.deepEqual(result.bytes, Buffer.from('1B4048656C6C6F0A', 'hex'));
});

test('accepts hex without spaces and with arbitrary newlines or blank lines', () => {
  const compact = parseRawEscposMessageCommand(
    { author: { id: 'u1' }, content: '!raw-escpos 1B4048656C6C6F0A' },
    baseConfig
  );
  assert.deepEqual(compact.bytes, Buffer.from('1B4048656C6C6F0A', 'hex'));

  const multiline = parseRawEscposMessageCommand(
    {
      author: { id: 'u1' },
      content: '!raw-escpos\n\n1B40\n\n4865\n6C\n6C6F\n\n\n0A\n'
    },
    baseConfig
  );
  assert.deepEqual(multiline.bytes, Buffer.from('1B4048656C6C6F0A', 'hex'));

  const splitMidByte = parseRawEscposHexPayload('1\nB\r\n4\n\n0');
  assert.deepEqual(splitMidByte, Buffer.from([0x1b, 0x40]));
});

test('accepts whole message wrapped in a code block', () => {
  const fenced = parseRawEscposMessageCommand(
    {
      author: { id: 'u2' },
      content: '```text\n!raw-escpos\n1B40\n0A\n```'
    },
    baseConfig
  );
  assert.deepEqual(fenced.bytes, Buffer.from([0x1b, 0x40, 0x0a]));
});

test('dangerous commands require admin AND explicit !sudo prefix', () => {
  // Non-admin without !sudo -> rejected
  assert.throws(
    () => parseRawEscposMessageCommand(
      { author: { id: 'u1' }, content: '!raw-escpos 1D2845030001494E' },
      baseConfig
    ),
    /制限付きコマンド/
  );
  // Non-admin with !sudo -> rejected
  assert.throws(
    () => parseRawEscposMessageCommand(
      { author: { id: 'u1' }, content: '!sudo !raw-escpos 1D2845030001494E' },
      baseConfig
    ),
    /管理者のみ/
  );
  // Admin without !sudo -> rejected
  assert.throws(
    () => parseRawEscposMessageCommand(
      { author: { id: 'admin-1' }, content: '!raw-escpos 1D2845030001494E' },
      baseConfig
    ),
    /!sudo/
  );
  // Admin with !sudo !raw-escpos -> allowed
  const adminOk1 = parseRawEscposMessageCommand(
    { author: { id: 'admin-1' }, content: '!sudo !raw-escpos 1D2845030001494E' },
    baseConfig
  );
  assert.deepEqual(adminOk1.bytes, Buffer.from('1D2845030001494E', 'hex'));

  // Admin with !sudo\n!raw-escpos (multiline) or !sudo raw-escpos -> allowed
  const adminOk2 = parseRawEscposMessageCommand(
    { author: { id: 'admin-1' }, content: '!sudo\n!raw-escpos\n1D2845030001494E' },
    baseConfig
  );
  assert.deepEqual(adminOk2.bytes, Buffer.from('1D2845030001494E', 'hex'));

  const adminOk3 = parseRawEscposMessageCommand(
    { author: { id: 'admin-1' }, content: '!sudo raw-escpos 1D2845030001494E' },
    baseConfig
  );
  assert.deepEqual(adminOk3.bytes, Buffer.from('1D2845030001494E', 'hex'));
});

test('accepts valid length-prefixed commands like FS ( A and GS v 0', () => {
  const kanjiFontB = parseRawEscposMessageCommand(
    { author: { id: 'u1' }, content: '!raw-escpos 1C284102003001 1B40' },
    baseConfig
  );
  assert.equal(kanjiFontB.bytes.length, 9);

  // GS v 0: 1 byte wide x 2 dots tall => 2 data bytes
  const raster = parseRawEscposMessageCommand(
    { author: { id: 'u1' }, content: '!raw-escpos 1D76300001000200FFFF' },
    baseConfig
  );
  assert.equal(raster.bytes.length, 10);
});

test('rejects pL/pH mismatch, oversized payload, and truncated commands to prevent printer freeze', () => {
  // FS ( A declares pL=5, pH=0 but only provides 2 bytes
  assert.throws(
    () => parseRawEscposMessageCommand(
      { author: { id: 'u1' }, content: '!raw-escpos 1C284105003001' },
      baseConfig
    ),
    /フリーズ防止/
  );

  // GS ( k declares payloadLen=4095 (> 2048 limit)
  assert.throws(
    () => parseRawEscposMessageCommand(
      { author: { id: 'u1' }, content: '!raw-escpos 1D286BFF0F315030' },
      baseConfig
    ),
    /規格外/
  );

  // GS v 0 raster width exceeds 72 bytes (100 bytes wide)
  assert.throws(
    () => parseRawEscposMessageCommand(
      { author: { id: 'u1' }, content: '!raw-escpos 1D7630006400010000' },
      baseConfig
    ),
    /規格外/
  );

  // Truncated ESC M (missing parameter byte)
  assert.throws(
    () => parseRawEscposMessageCommand(
      { author: { id: 'u1' }, content: '!raw-escpos 1B4D' },
      baseConfig
    ),
    /データ長不足/
  );

  // GS k barcode (Code128, m=73) declares n=5 but only provides 2 bytes
  assert.throws(
    () => parseRawEscposMessageCommand(
      { author: { id: 'u1' }, content: '!raw-escpos 1D6B49054142' },
      baseConfig
    ),
    /データ長不足/
  );
});

test('hybrid guard blocks DLE DC4, macro, test print, NV/ASB/maintenance, and unknown extended commands', () => {
  const blockedSamples = [
    ['DLE DC4 power-off', '1014020108'],
    ['GS : macro define', '1D3A'],
    ['GS ^ macro execute', '1D5E010001'],
    ['GS ( A test print', '1D284102000102'],
    ['GS ( C user NV', '1D284302003000'],
    ['GS ( M customize', '1D284D02003001'],
    ['GS a ASB', '1D61FF'],
    ['GS r status', '1D7201'],
    ['GS g maintenance', '1D6730001400'],
    ['FS g NV memory', '1C67310000000000010000'],
    ['FS q NV bit image', '1C710101000100FF'],
    ['GS 8 L large graphics', '1D384C020000003000'],
    ['unknown GS ( F', '1D284602003000'],
    ['ESC u status', '1B7500'],
    ['ESC v status', '1B76'],
    ['ESC & user char', '1B2603202000']
  ];

  for (const [label, hex] of blockedSamples) {
    assert.throws(
      () => parseRawEscposMessageCommand({ author: { id: 'u1' }, content: `!raw-escpos ${hex}` }, baseConfig),
      /制限付きコマンド/,
      `${label} must be blocked for non-admin`
    );
  }
});

test('hybrid guard allows safe extended commands (FS ( A, GS ( k, ESC ( A) and ignores payload bytes inside images', () => {
  // GS ( k QR model select (valid 4-byte payload)
  const qr = parseRawEscposMessageCommand(
    { author: { id: 'u1' }, content: '!raw-escpos 1D286B040031413200' },
    baseConfig
  );
  assert.equal(qr.bytes.length, 9);

  // ESC ( A buzzer (valid 3-byte payload)
  const buzzer = parseRawEscposMessageCommand(
    { author: { id: 'u1' }, content: '!raw-escpos 1B28410300010103' },
    baseConfig
  );
  assert.equal(buzzer.bytes.length, 8);

  // GS v 0 raster image whose pixel bytes happen to contain 10 14 (DLE DC4)
  const rasterWith1014 = parseRawEscposMessageCommand(
    { author: { id: 'u1' }, content: '!raw-escpos 1D763000010002001014' },
    baseConfig
  );
  assert.equal(rasterWith1014.bytes.length, 10);
});
