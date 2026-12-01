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
  assert.equal(lines[1], '-'.repeat(32));
  assert.equal(lines[2], '');
  assert.equal(lines[3], '終わり');
});

test('preview follows production for symbol-only and empty documents', async () => {
  const symbolOnly = await buildPreviewText(message('!preview\n!print-code code128 1234'), config);
  assert.equal(symbolOnly, '[バーコード]');

  const qr = await buildPreviewText(message('!preview\n!qr https://example.com'), config);
  assert.equal(qr, '[QRコード]');
});
