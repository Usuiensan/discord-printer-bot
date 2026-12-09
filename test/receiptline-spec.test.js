import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPrintJob, buildPreviewText, buildPreviewImage } from '../src/discordContent.js';
import sharp from 'sharp';

const config = { messageCommandPrefix: '!', printWidthDots: 384, cutMode: 'none', textRenderMode: 'text' };
const msg = doc => ({ content: '!rl\n' + doc, author: { id: '1' } });
const job = (doc, options = {}) => buildPrintJob(msg(doc), { ...config, ...options }, { omitCut: true, printHeader: false });
const preview = doc => buildPreviewText(msg(doc), config);

test('specified widths, outer pipes, hidden columns, borders and manual breaks', async () => {
  assert.equal(await preview('{a:left; w:2 0 3; b:line}\n|AB|hidden|XYZ|\n-\n|CD|skip|123|'),
    '+--+---+\n|AB|XYZ|\n+--+---+\n|CD|123|\n+--+---+');
  assert.equal(await preview('{a:left; w:3; t:nowrap}\n|ab\\nc'), 'ab');
  assert.equal(await preview('|¥42~\\_\\^\\~\\|'), '¥42 _^~|');
});

test('all size markers, emphasis, underline and reverse reach the Epson output', async () => {
  for (const [index, size] of [0x10, 1, 0x11, 0x22, 0x33, 0x44, 0x55, 0x55].entries()) {
    const { bytes } = await job('^'.repeat(index + 1) + 'A');
    assert.ok(bytes.includes(Buffer.from([29, 33, size])), 'size ' + (index + 1));
  }
  for (const [marker, opcode] of [['_', [27,45,50]], ['"', [27,69,49]], ['`', [29,66,49]]]) {
    const { bytes } = await job(marker + 'A');
    assert.ok(bytes.includes(Buffer.from(opcode)), marker);
  }
});

test('device command is restricted to raw administrators with a cumulative byte limit', async () => {
  const doc = '{x:DEVICE-ONLY}';
  assert.ok(!(await job(doc)).bytes.includes(Buffer.from('DEVICE-ONLY')));
  const admin = { rawEscposAdminUserIds: ['1'], rawEscposMaxBytes: 16 };
  assert.ok((await job(doc, admin)).bytes.includes(Buffer.from('DEVICE-ONLY')));
  await assert.rejects(job(doc + '\n' + doc, admin), /16/);
  assert.ok(!(await job('{c:ABC; x:DEVICE-ONLY}', admin)).bytes.includes(Buffer.from('DEVICE-ONLY')));
});

test('PNG preview contains the supplied pixels at their column alignment', async () => {
  const png = await sharp({ create: { width: 5, height: 4, channels: 3, background: 'black' } }).png().toBuffer();
  const { data, info } = await sharp(await buildPreviewImage(msg('|{i:' + png.toString('base64') + '}'), config)).greyscale().raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.height, 4);
  assert.equal(data[0], 0);
  assert.equal(data[5], 255);
});

test('all specified code types select the Epson symbology and produce visible PNG bars', async () => {
  for (const [type, data, id] of [
    ['upc', '0123456', 66], ['upc', '12345678901', 65],
    ['ean', '1234567', 68], ['jan', '123456789012', 67],
    ['code39', 'ABC', 69], ['itf', '1234', 70], ['codabar', 'A123B', 71],
    ['nw7', 'A123B', 71], ['code93', 'ABC', 72], ['code128', 'ABC', 73]
  ]) {
    const doc = '{option:' + type + ' 3 48 nohri hri}\n{code:' + data + '}';
    const { bytes } = await job(doc);
    assert.ok(bytes.includes(Buffer.from([29,119,3,29,104,48,29,72,0,29,107,id])), type);
    const { data: pixels, info } = await sharp(await buildPreviewImage(msg(doc), config)).greyscale().raw().toBuffer({ resolveWithObject: true });
    assert.equal(info.height, 48, type);
    assert.ok(pixels.includes(0), type);
  }
});

test('QR cell size, correction and escaped data are used in native output', async () => {
  const doc = '{o:qr,4,q; c:A\\;B\\|C}';
  const { bytes } = await job(doc);
  assert.ok(bytes.includes(Buffer.from('A;B|C')));
  assert.ok(bytes.includes(Buffer.from([29,40,107,3,0,49,67,4])));
  assert.ok(bytes.includes(Buffer.from([29,40,107,3,0,49,69,50])));
  const png = await buildPreviewImage(msg(doc), config);
  assert.equal((await sharp(png).metadata()).height, 84);
});

test('preserves fenced and unfenced blank lines and Unicode yen through the Discord entry point', async () => {
  for (const content of ['!rl\r\r|¥42\r', '!receiptline\n```rl\n\n|¥42\n\n```']) {
    assert.equal(await buildPreviewText({ content }, config), '\n¥42\n');
  }
});

test('an explicit cut stays between printed sections when the final cut is omitted', async () => {
  const { bytes } = await job('|BEFORE\n=\n|AFTER', { cutMode: 'partial', cutFeedLines: 2 });
  const cut = bytes.indexOf(Buffer.from([27,105]));
  assert.ok(bytes.indexOf('BEFORE') < cut && cut < bytes.indexOf('AFTER'));
  assert.equal(bytes.lastIndexOf(Buffer.from([27,105])), cut);
});

test('a reprint requester cannot send another author’s device command', async () => {
  const { bytes } = await buildPrintJob(msg('{x:DEVICE-ONLY}'), { ...config, rawEscposAdminUserIds: ['1'] }, { requesterId: '2' });
  assert.ok(!bytes.includes(Buffer.from('DEVICE-ONLY')));
});

test('oversized fixed widths fit the page and escaped width digits follow the same layout', async () => {
  for (const width of ['999999999999999999999', '\\x3999999999999999999999']) {
    assert.equal(await preview('{w:' + width + '; a:left}\n|AB'), 'AB');
  }
});

test('malformed PNG reports a warning and the next receipt line still prints', async () => {
  const { bytes, warnings } = await job('{i:AAAA}\n|NEXT');
  assert.match(warnings.join(' '), /ReceiptLine 画像エラー/);
  assert.ok(bytes.includes(Buffer.from('NEXT')));
});

test('underlined text changes the PNG and a partial character cell retains the configured paper width', async () => {
  const opts = { ...config, printWidthDots: 416 };
  const plain = await buildPreviewImage(msg('|AB'), opts);
  const underlined = await buildPreviewImage(msg('|_AB'), opts);
  assert.equal((await sharp(underlined).metadata()).width, 416);
  assert.notDeepEqual(await sharp(plain).raw().toBuffer(), await sharp(underlined).raw().toBuffer());
});

const RASTER_HEADER = Buffer.from([0x1d, 0x76, 0x30, 0x00]);

test('auto mode keeps yen sign, Japanese text and rules on native built-in fonts without rasterizing', async () => {
  const doc = '{border:line; width:* 3 8}\n|品名|個数|金額|\n-\nビール | 2| ¥1,300\n{border:space; width:* 10}\n^合計 | ^¥1,300';
  const { bytes, warnings, printImages } = await job(doc, { textRenderMode: 'auto' });
  assert.equal(bytes.includes(RASTER_HEADER), false);
  assert.equal(printImages.length, 0);
  assert.equal(warnings.length, 0);
  assert.ok(bytes.includes(Buffer.from('\\1,300', 'ascii')));
});

test('auto mode rasterizes only the unsupported row and keeps other rows, barcode and QR native', async () => {
  const doc = [
    '|日本語テスト | ¥1,300',
    '|简体中文：这个 yǒu',
    '{option:code128 2 48 nohri}\n{code:ABC123}',
    '{option:qrcode 4 m}\n{code:https://example.com}',
    '|末尾の行'
  ].join('\n');
  const { bytes, warnings, printImages } = await job(doc, { textRenderMode: 'auto' });
  assert.equal(bytes.includes(RASTER_HEADER), true);
  assert.equal(printImages.length, 1);
  assert.ok(warnings.some(w => w.includes('画像として印刷しました')));
  assert.ok(bytes.includes(Buffer.from('\\1,300', 'ascii')));
  assert.ok(bytes.includes(Buffer.from([0x1d, 0x6b, 73])));
  assert.ok(bytes.includes(Buffer.from([0x1d, 0x28, 0x6b, 3, 0, 49, 67, 4])));
});

test('text mode never rasterizes ReceiptLine even when unsupported characters are present', async () => {
  const { bytes, printImages } = await job('|简体中文：yǒu\n|¥500', { textRenderMode: 'text' });
  assert.equal(bytes.includes(RASTER_HEADER), false);
  assert.equal(printImages.length, 0);
  assert.ok(bytes.includes(Buffer.from('\\500', 'ascii')));
});

test('rotate180 prints ReceiptLine with native fonts, rules, barcode and QR without rasterizing', async () => {
  const doc = [
    '|FIRST ¥100',
    '-',
    '{option:code128 2 48 nohri}\n{code:ABC}',
    '{option:qrcode 4 m}\n{code:https://example.com}',
    '|LAST ¥200'
  ].join('\n');
  const { bytes, printImages } = await job(doc, { textRenderMode: 'auto', printRotate180: true });
  assert.equal(bytes.includes(RASTER_HEADER), false);
  assert.equal(printImages.length, 0);
  assert.ok(bytes.includes(Buffer.from([0x1b, 0x7b, 1])));
  assert.equal(bytes.includes(Buffer.from([0x1b, 0x7b, 0])), false);
  assert.ok(bytes.includes(Buffer.from([0x1d, 0x6b, 73])));
  assert.ok(bytes.includes(Buffer.from([0x1d, 0x28, 0x6b, 3, 0, 49, 67, 4])));
  assert.ok(bytes.indexOf('LAST') < bytes.indexOf('FIRST'));
});

test('embedded !begin-rl block stays on native fonts even when surrounding Discord text triggers image mode', async () => {
  const content = '简体中文\n!begin-rl\n|品名|¥1,000\n!end-rl';
  const { bytes } = await buildPrintJob(
    { content, author: { id: '1' } },
    { ...config, textRenderMode: 'auto' },
    { omitCut: true, printHeader: false }
  );
  assert.ok(bytes.includes(RASTER_HEADER));
  assert.ok(bytes.includes(Buffer.from('\\1,000', 'ascii')));
});

test('raster text rows match built-in Font A height and line spacing (24 dots, 48 dots for 2x)', async () => {
  const single = await job('|日本語テスト', { textRenderMode: 'image' });
  assert.equal(single.printImages.length, 1);
  assert.equal((await sharp(single.printImages[0]).metadata()).height, 24);

  const doubleHeight = await job('|^^日本語テスト', { textRenderMode: 'image' });
  assert.equal(doubleHeight.printImages.length, 1);
  assert.equal((await sharp(doubleHeight.printImages[0]).metadata()).height, 48);

  const discordTwoLines = await buildPrintJob(
    { content: '1行目\n2行目', author: { id: '1' } },
    { ...config, textRenderMode: 'image' },
    { omitCut: true, printHeader: false }
  );
  assert.equal(discordTwoLines.printImages.length, 1);
  assert.equal((await sharp(discordTwoLines.printImages[0]).metadata()).height, 48);
});
