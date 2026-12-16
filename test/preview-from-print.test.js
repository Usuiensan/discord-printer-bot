import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPrintJob, buildPreviewText, interpretPrintBytes } from '../src/discordContent.js';

const config = {
  printWidthDots: 384,
  printHeader: true,
  printAuthorAvatar: false,
  messageCommandPrefix: '!',
  cutMode: 'none',
  cutFeedLines: 3,
  printUrlQr: false,
  textRenderMode: 'auto',
  emojiRenderMode: 'text',
  barcodeHri: 'below'
};

const message = (content) => ({
  content,
  attachments: [],
  stickers: [],
  messageSnapshots: [],
  embeds: []
});

test('preview lines are interpreted from the production byte stream', async () => {
  const content = [
    '!noheader',
    '!center',
    '!print-code code128 310302215270',
    '310-3022-15270',
    '!left',
    '!row **一般** | ¥1,800'
  ].join('\n');
  const job = await buildPrintJob(message(content), config, { printHeader: false });
  const lines = interpretPrintBytes(job.bytes, config);

  assert.equal(lines[0].text, '[バーコード]');
  assert.equal(lines[0].align, 'center');
  assert.equal(lines[1].text, '310-3022-15270');
  assert.equal(lines[1].align, 'center', 'preview must keep the alignment the printer restores after a barcode');

  const row = lines[2];
  assert.equal(row.segments?.length, 2, 'receipt rows stay left/right segments in preview');
  assert.equal(row.segments[0].text, '一般');
  assert.equal(row.segments[1].text, '¥1,800');
  assert.ok(row.segments[0].charStyles.every((style) => style.bold), 'left cell must be bold in preview');
  assert.ok(row.segments[1].charStyles.every((style) => !style.bold), 'right cell must not be bold in preview');
});

test('text preview matches print layout for rows, rules, and blanks', async () => {
  const content = [
    '!noheader',
    '!row 一般 | ¥1,800',
    '!rule -',
    '!blank 1',
    '終わり'
  ].join('\n');
  const preview = await buildPreviewText(message(`!preview\n${content}`), config);
  const lines = preview.split('\n');
  assert.match(lines[0], /^一般\s+¥1,800$/);
  // This config is 384 dots wide: 32 Font A columns, so the rule is
  // 32 dashes (it used to be a hard-coded 34 regardless of width).
  assert.equal(lines[1], '-'.repeat(32));
  assert.equal(lines[2], '');
  assert.equal(lines[3], '終わり');
});

test('symbols inside a multiline quote still print', async () => {
  const content = '>>> 引用です\n!qr https://example.com';
  const job = await buildPrintJob(message(content), config, { printHeader: false });
  assert.ok(
    job.bytes.includes(Buffer.from([0x1d, 0x28, 0x6b])),
    'QR byte sequence must be present even inside a >>> quote'
  );
  const preview = await buildPreviewText(message(`!preview\n${content}`), config);
  assert.match(preview, /\[QRコード\]/);
});

test('consecutive symbols keep a separating feed, symbol before text does not gain one', async () => {
  const two = await buildPrintJob(
    message('!noheader\n!print-code code128 1111\n!print-code code128 2222'),
    config,
    { printHeader: false }
  );
  const firstGsK = two.bytes.indexOf(Buffer.from([0x1d, 0x6b, 0x49]));
  const firstDataEnd = firstGsK + 4 + two.bytes[firstGsK + 3];
  const secondGsK = two.bytes.indexOf(Buffer.from([0x1d, 0x6b, 0x49]), firstDataEnd);
  const between = two.bytes.subarray(firstDataEnd, secondGsK);
  assert.equal(
    [...between].filter((b) => b === 0x0a).length,
    2,
    'own feed plus one separator feed between consecutive barcodes'
  );

  const one = await buildPrintJob(
    message('!noheader\n!print-code code128 1111\nabc'),
    config,
    { printHeader: false }
  );
  const gsK = one.bytes.indexOf(Buffer.from([0x1d, 0x6b, 0x49]));
  const dataEnd = gsK + 4 + one.bytes[gsK + 3];
  const textAt = one.bytes.indexOf(Buffer.from('abc', 'ascii'));
  const beforeText = one.bytes.subarray(dataEnd, textAt);
  assert.equal(
    [...beforeText].filter((b) => b === 0x0a).length,
    1,
    'only the barcode own feed before following text'
  );
});

test('preview follows production for symbol-only and empty documents', async () => {
  const symbolOnly = await buildPreviewText(message('!preview\n!print-code code128 1234'), config);
  assert.equal(symbolOnly, '[バーコード]');

  const qr = await buildPreviewText(message('!preview\n!qr https://example.com'), config);
  assert.equal(qr, '[QRコード]');
});

test('preview interprets GS B reverse printing into char styles', () => {
  const bytes = Buffer.concat([
    Buffer.from('AB', 'ascii'),
    Buffer.from([0x1d, 0x42, 0x01]),
    Buffer.from('CD', 'ascii'),
    Buffer.from([0x1d, 0x42, 0x00]),
    Buffer.from('E\n', 'ascii')
  ]);
  const lines = interpretPrintBytes(bytes, config);
  assert.equal(lines[0].text, 'ABCDE');
  assert.deepEqual(lines[0].charStyles.map((style) => style.invert), [false, false, true, true, false]);
});
