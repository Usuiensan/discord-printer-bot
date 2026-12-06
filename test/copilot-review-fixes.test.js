import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  buildPrintJob,
  buildPreviewText,
  displayColumns,
  interpretPrintBytes
} from '../src/discordContent.js';
import { decodeBarcodeText, renderDotPreviewPng } from '../src/dotPreview.js';
import { getDotGlyph } from '../src/dotFont.js';
import { renderReceiptLinePreview } from '../src/receiptLineContent.js';

const ESC = 0x1b;
const GS = 0x1d;

const baseConfig = {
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
const config416 = { ...baseConfig, printWidthDots: 416 };
const config384 = { ...baseConfig, printWidthDots: 384 };

const message = (content) => ({
  content,
  attachments: [],
  stickers: [],
  messageSnapshots: [],
  embeds: []
});

const initStream = () => Buffer.concat([
  Buffer.from([ESC, 0x40]),
  Buffer.from([ESC, 0x33, 24])
]);

test('interpreter continues past a mid-document cut (ESC i / ESC m / GS V)', () => {
  for (const cutBytes of [
    Buffer.from([ESC, 0x69]),
    Buffer.from([ESC, 0x6d]),
    Buffer.from([GS, 0x56, 0x41, 0x00])
  ]) {
    const bytes = Buffer.concat([
      initStream(),
      Buffer.from('AB\n', 'latin1'),
      cutBytes,
      Buffer.from('CD\n', 'latin1')
    ]);
    const lines = interpretPrintBytes(bytes, { printWidthDots: 416 });
    assert.deepEqual(lines.map((line) => line.text), ['AB', 'CD']);
  }
});

test('content after an explicit !cut still reaches the preview', async () => {
  const job = await buildPrintJob(
    message('!noheader\n前\n!cut partial\n後'),
    config416,
    { printHeader: false }
  );
  const lines = interpretPrintBytes(job.bytes, config416);
  const texts = lines.map((line) => line.text).filter(Boolean);
  assert.deepEqual(texts, ['前', '後']);
});

test('interpreter decodes ESC ! print mode into preview state', () => {
  const boldBytes = Buffer.concat([
    initStream(),
    Buffer.from([ESC, 0x21, 0x08]),
    Buffer.from('AB\n', 'latin1'),
    Buffer.from([ESC, 0x21, 0x00]),
    Buffer.from('CD\n', 'latin1')
  ]);
  const boldLines = interpretPrintBytes(boldBytes, { printWidthDots: 416 });
  assert.ok(boldLines[0].charStyles.every((style) => style.bold), 'ESC ! 0x08 sets bold');
  assert.ok(boldLines[1].charStyles.every((style) => !style.bold), 'ESC ! 0x00 clears bold');

  const sizeBytes = Buffer.concat([
    initStream(),
    Buffer.from([ESC, 0x21, 0x30]),
    Buffer.from('AB\n', 'latin1')
  ]);
  const sizeLines = interpretPrintBytes(sizeBytes, { printWidthDots: 416 });
  assert.equal(sizeLines[0].sizeX, 2, 'ESC ! 0x20 is double width');
  assert.equal(sizeLines[0].sizeY, 2, 'ESC ! 0x10 is double height');

  const smallBytes = Buffer.concat([
    initStream(),
    Buffer.from([ESC, 0x21, 0x81]),
    Buffer.from('AB\n', 'latin1')
  ]);
  const smallLines = interpretPrintBytes(smallBytes, { printWidthDots: 416 });
  assert.equal(smallLines[0].small, true, 'ESC ! 0x01 selects Font B');
  assert.ok(smallLines[0].charStyles.every((style) => style.underline), 'ESC ! 0x80 sets underline');
});

test('interpreter consumes full command lengths (GS P, ESC p, ESC ( A)', () => {
  const motion = Buffer.concat([
    initStream(),
    Buffer.from([GS, 0x50, 203, 203]),
    Buffer.from('AB\n', 'latin1')
  ]);
  assert.deepEqual(
    interpretPrintBytes(motion, { printWidthDots: 416 }).map((line) => line.text),
    ['AB'],
    'GS P x y is four bytes; the y byte must not leak as text'
  );

  const pulse = Buffer.concat([
    initStream(),
    Buffer.from([ESC, 0x70, 0, 40, 120]),
    Buffer.from('AB\n', 'latin1')
  ]);
  assert.deepEqual(
    interpretPrintBytes(pulse, { printWidthDots: 416 }).map((line) => line.text),
    ['AB'],
    'ESC p drawer pulse is five bytes; its timing bytes must not leak as text'
  );

  const buzzer = Buffer.concat([
    initStream(),
    Buffer.from([ESC, 0x28, 0x41, 0x04, 0x00, 48, 1, 1, 3]),
    Buffer.from('AB\n', 'latin1')
  ]);
  assert.deepEqual(
    interpretPrintBytes(buzzer, { printWidthDots: 416 }).map((line) => line.text),
    ['AB'],
    'ESC ( A buzzer carries a length-prefixed payload'
  );
});

test('separator feed appears only between consecutive symbols, not across text', async () => {
  const job = await buildPrintJob(
    message('!noheader\n!print-code code128 1111\n本文\n!print-code code128 2222'),
    config416,
    { printHeader: false }
  );
  const firstGsK = job.bytes.indexOf(Buffer.from([GS, 0x6b, 0x49]));
  const firstDataEnd = firstGsK + 4 + job.bytes[firstGsK + 3];
  const secondGsK = job.bytes.indexOf(Buffer.from([GS, 0x6b, 0x49]), firstDataEnd);
  const between = job.bytes.subarray(firstDataEnd, secondGsK);
  assert.equal(
    [...between].filter((b) => b === 0x0a).length,
    2,
    'barcode own feed + text line feed only; no separator feed across a text line'
  );
});

test('GS1-128 and DataBar symbols decode and render in the dot preview', async () => {
  // A variable-length AI in the middle is stored with an FNC1 ({1)
  // separator; the decoder must rebuild the parenthesized form that
  // bwip-js requires from the segments around it.
  const gs1Job = await buildPrintJob(
    message('!noheader\n!print-code gs1_128 (10)ABC(21)X1'),
    config416,
    { printHeader: false }
  );
  const gs1Lines = interpretPrintBytes(gs1Job.bytes, config416);
  const gs1Block = gs1Lines.find((line) => line.block)?.block;
  assert.equal(gs1Block?.escposType, 74);
  assert.equal(decodeBarcodeText(gs1Block), '(10)ABC(21)X1');
  const gs1Png = await renderDotPreviewPng(gs1Lines, config416);
  const gs1Meta = await sharp(gs1Png).metadata();
  assert.ok(gs1Meta.height >= 100, `GS1-128 must render as a barcode, got height ${gs1Meta.height}`);

  const fixedAiJob = await buildPrintJob(
    message('!noheader\n!print-code gs1_128 (01)09521101530001'),
    config416,
    { printHeader: false }
  );
  const fixedAiBlock = interpretPrintBytes(fixedAiJob.bytes, config416).find((line) => line.block)?.block;
  assert.equal(decodeBarcodeText(fixedAiBlock), '(01)09521101530001');

  const codabarJob = await buildPrintJob(
    message('!noheader\n!print-code codabar A12345A'),
    config416,
    { printHeader: false }
  );
  const codabarLines = interpretPrintBytes(codabarJob.bytes, config416);
  const codabarBlock = codabarLines.find((line) => line.block)?.block;
  assert.equal(codabarBlock?.escposType, 71);
  const codabarPng = await renderDotPreviewPng(codabarLines, config416);
  const codabarMeta = await sharp(codabarPng).metadata();
  assert.ok(codabarMeta.height >= 100, `codabar must render as a barcode, got height ${codabarMeta.height}`);

  const databarJob = await buildPrintJob(
    message('!noheader\n!print-code gs1_databar_omni 09521101530001'),
    config416,
    { printHeader: false }
  );
  const databarLines = interpretPrintBytes(databarJob.bytes, config416);
  const databarBlock = databarLines.find((line) => line.block)?.block;
  assert.equal(databarBlock?.escposType, 75);
  const databarPng = await renderDotPreviewPng(databarLines, config416);
  const databarMeta = await sharp(databarPng).metadata();
  assert.ok(databarMeta.height >= 100, `DataBar must render as a barcode, got height ${databarMeta.height}`);
});

test('PDF417 preview carries the configured module geometry', async () => {
  const job = await buildPrintJob(
    message('!noheader\n!print-code pdf417 HELLO'),
    config416,
    { printHeader: false }
  );
  const lines = interpretPrintBytes(job.bytes, config416);
  const block = lines.find((line) => line.block)?.block;
  assert.equal(block?.kind, 'pdf417');
  assert.equal(block.moduleWidthDots, 3);
  assert.equal(block.rowHeightDots, 8);
  assert.equal(block.errorCorrection, 3);

  const png = await renderDotPreviewPng(lines, config416);
  const meta = await sharp(png).metadata();
  assert.ok(
    meta.height > 120,
    `PDF417 must render at the stream row height (8 dots), not a fixed scale; got height ${meta.height}`
  );
});

test('dot preview advances past a block by its trailing feed', async () => {
  const job = await buildPrintJob(
    message('!noheader\n!print-code code128 310302215270\n次の行'),
    config416,
    { printHeader: false }
  );
  const lines = interpretPrintBytes(job.bytes, config416);
  const png = await renderDotPreviewPng(lines, config416);
  const { data, info } = await sharp(png).grayscale().raw().toBuffer({ resolveWithObject: true });
  // 96 bars + 24 HRI + 24 trailing feed + 24 text pitch.
  assert.equal(info.height, 168);
  const gapInk = [...data.subarray(416 * 120, 416 * 144)].some((v) => v < 128);
  assert.equal(gapInk, false, 'the feed band after the barcode stays blank');
  const textInk = [...data.subarray(416 * 144, 416 * 168)].some((v) => v < 128);
  assert.equal(textInk, true, 'the following text line renders in its own band');
});

test('dot glyph advance follows the print layout width predicate', async () => {
  assert.equal((await getDotGlyph('П')).advance, 24, 'Cyrillic prints in the full-width cell');
  assert.equal((await getDotGlyph('①')).advance, 24, 'JIS symbols print in the full-width cell');
  assert.equal((await getDotGlyph('①')).width, 24, 'the missing-glyph box spans the full-width cell');
  assert.equal((await getDotGlyph('A')).advance, 12);
  assert.equal((await getDotGlyph('П', true)).advance, 16);
  assert.equal((await getDotGlyph('ｱ', true)).advance, 8);
});

test('layout capacities derive from the configured print width', async () => {
  const rule384 = await buildPreviewText(message('!preview\n!noheader\n!rule -'), config384);
  assert.equal(rule384, '-'.repeat(32), 'a 384-dot printer fits 32 Font A columns');
  const rule416 = await buildPreviewText(message('!preview\n!noheader\n!rule -'), config416);
  assert.equal(rule416, '-'.repeat(34), 'a 416-dot printer fits 34 Font A columns');

  const row384 = await buildPreviewText(message('!preview\n!noheader\n!row 一般 | ¥1,800'), config384);
  assert.equal(displayColumns(row384), 32, 'receipt rows are laid out at the configured width');
  const row416 = await buildPreviewText(message('!preview\n!noheader\n!row 一般 | ¥1,800'), config416);
  assert.equal(displayColumns(row416), 34);

  const heading384 = await buildPreviewText(
    message('!preview\n!noheader\n### ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'),
    config384
  );
  const ruleOf = (preview) => preview.split('\n').find((line) => /^-+$/.test(line));
  assert.equal(ruleOf(heading384), '-'.repeat(32), 'heading rule is capped at the configured width');
  const heading416 = await buildPreviewText(
    message('!preview\n!noheader\n### ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'),
    config416
  );
  assert.equal(ruleOf(heading416), '-'.repeat(34));

  const job = await buildPrintJob(message('!noheader\nテスト'), config384, { printHeader: false });
  const lines = interpretPrintBytes(job.bytes, config384);
  assert.equal(lines[0].printWidthDots, 384, 'interpreted lines carry the configured width');
});

test('ReceiptLine columns derive from the configured print width', async () => {
  const rows384 = await renderReceiptLinePreview('---', { printWidthDots: 384 });
  assert.equal(rows384[0].text.length, 32);
  const rows416 = await renderReceiptLinePreview('---', { printWidthDots: 416 });
  assert.equal(rows416[0].text.length, 34);
});
