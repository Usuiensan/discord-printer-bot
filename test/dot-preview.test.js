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

test('dot glyphs match the TM-T70II built-in font sizes', async () => {
  const { getDotGlyph } = await import('../src/dotFont.js');
  // Font A: kanji 24x24, ANK 12x24.
  const kanji = await getDotGlyph('あ');
  assert.equal(kanji.width, 24);
  assert.equal(kanji.height, 24);
  assert.ok(kanji.rows.some((row) => row !== 0), 'kanji glyph must have ink');
  const ascii = await getDotGlyph('A');
  assert.equal(ascii.width, 12);
  assert.equal(ascii.height, 24);
  assert.ok(ascii.rows.some((row) => row !== 0));
  const yen = await getDotGlyph('¥');
  assert.equal(yen.width, 12);
  assert.ok(yen.rows.some((row) => row !== 0), 'yen sign resolves to the 0x5C glyph');
  // Font B: kanji 16x16, ANK 8x16 (Shinonome).
  const kanjiB = await getDotGlyph('あ', true);
  assert.equal(kanjiB.width, 16);
  assert.equal(kanjiB.height, 16);
  const asciiB = await getDotGlyph('A', true);
  assert.equal(asciiB.width, 8);
  const kanaB = await getDotGlyph('ｱ', true);
  assert.equal(kanaB.width, 8);
});

test('interpreter tracks ESC 3 line spacing onto preview lines', async () => {
  const { interpretPrintBytes } = await import('../src/discordContent.js');
  const ESC = 0x1b;
  const bytes = Buffer.concat([
    Buffer.from([ESC, 0x40]),
    Buffer.from([ESC, 0x33, 24]),
    Buffer.from('AB\n', 'latin1'),
    Buffer.from([ESC, 0x33, 30]),
    Buffer.from('CD\n', 'latin1'),
    Buffer.from([ESC, 0x32]),
    Buffer.from('EF\n', 'latin1')
  ]);
  const lines = interpretPrintBytes(bytes, { printWidthDots: 416 });
  const texts = lines.filter((line) => line.text).map((line) => [line.text, line.lineSpacingDots]);
  assert.deepEqual(texts, [['AB', 24], ['CD', 30], ['EF', 30]]);
});
