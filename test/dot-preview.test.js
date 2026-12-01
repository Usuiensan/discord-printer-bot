import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { buildPrintJob, buildPreviewImage, interpretPrintBytes } from '../src/discordContent.js';
import { decodeBarcodeText } from '../src/dotPreview.js';

const config = {
  printWidthDots: 416,
  printHeader: true,
  printAuthorAvatar: false,
  messageCommandPrefix: '!',
  cutMode: 'none',
  cutFeedLines: 3,
  printUrlQr: false,
  textRenderMode: 'auto',
  emojiRenderMode: 'text',
  barcodeHri: 'below',
  qrModuleSize: 6,
  qrErrorCorrection: 'M',
  textImageFontFamily: 'Noto Sans Mono CJK JP'
};

const message = (content) => ({
  content,
  attachments: [],
  stickers: [],
  messageSnapshots: [],
  embeds: []
});

test('interpreter captures barcode payload from the byte stream', async () => {
  const job = await buildPrintJob(
    message('!noheader\n!print-code code128 310302215270'),
    config,
    { printHeader: false }
  );
  const lines = interpretPrintBytes(job.bytes, config);
  const block = lines[0].block;
  assert.equal(block?.kind, 'barcode');
  assert.equal(block.escposType, 73);
  assert.equal(block.moduleWidthDots, 3);
  assert.equal(block.heightDots, 96);
  assert.equal(decodeBarcodeText(block), '310302215270');
});

test('code128 plain-text payloads decode through the B set', () => {
  const data = Buffer.concat([Buffer.from('{B', 'ascii'), Buffer.from('ABC-123', 'ascii')]);
  assert.equal(decodeBarcodeText({ escposType: 73, data }), 'ABC-123');
  assert.equal(decodeBarcodeText({ escposType: 69, data: Buffer.from('XYZ', 'ascii') }), 'XYZ');
});

test('dot preview canvas is exactly the print width in dots', async () => {
  const png = await buildPreviewImage(message('!preview\nテスト印刷\n!print-code code128 310302215270'), config);
  const meta = await sharp(png).metadata();
  assert.equal(meta.width, 416);
  assert.ok(meta.height > 96, 'height must include the 96-dot barcode');
  const { data, info } = await sharp(png).grayscale().raw().toBuffer({ resolveWithObject: true });
  const blackPixels = [...data].filter((v) => v < 128).length;
  assert.ok(blackPixels > 2000, `expected real barcode/text dots, got ${blackPixels}`);
  assert.equal(info.width, 416);
});

test('dot glyphs come from the bundled Shinonome bitmap font', async () => {
  const { getDotGlyph } = await import('../src/dotFont.js');
  const kanji = await getDotGlyph('あ');
  assert.equal(kanji.width, 16);
  assert.equal(kanji.height, 16);
  assert.ok(kanji.rows.some((row) => row !== 0), 'kanji glyph must have ink');
  const ascii = await getDotGlyph('A');
  assert.equal(ascii.width, 8);
  assert.ok(ascii.rows.some((row) => row !== 0));
  const kana = await getDotGlyph('ｱ');
  assert.equal(kana.width, 8);
  const yen = await getDotGlyph('¥');
  assert.equal(yen.width, 8);
  assert.ok(yen.rows.some((row) => row !== 0), 'yen sign resolves to the 0x5C glyph');
});
