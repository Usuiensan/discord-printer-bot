import test from 'node:test';
import assert from 'node:assert/strict';
import iconv from 'iconv-lite';
import { buildPrintJob, renderPreviewReceiptRow } from '../src/discordContent.js';
import { EscPosBuilder } from '../src/escpos.js';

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

function commandsBefore(bytes, marker, endIndex) {
  const found = [];
  for (let i = 0; i + 2 < endIndex; i += 1) {
    if (bytes[i] === 0x1b && bytes[i + 1] === marker) found.push(bytes[i + 2]);
  }
  return found;
}

test('barcode restores the alignment that was active before it', async () => {
  const content = [
    '!noheader',
    '!center',
    '!print-code code128 310302215270',
    '310-3022-15270'
  ].join('\n');
  const job = await buildPrintJob(message(content), config, { printHeader: false });
  const barcodeAt = job.bytes.indexOf(Buffer.from([0x1d, 0x6b, 0x49]));
  const numberAt = job.bytes.indexOf(iconv.encode('310-3022-15270', 'cp932'));
  assert.notEqual(barcodeAt, -1);
  assert.ok(barcodeAt < numberAt);
  const aligns = commandsBefore(job.bytes.subarray(barcodeAt, numberAt), 0x61, numberAt - barcodeAt);
  assert.equal(aligns.at(-1), 1, 'line after a barcode must keep the centered alignment');
});

test('builder restores alignment after barcodes, QR codes, and images', async () => {
  const barcodeBuilder = new EscPosBuilder({ widthDots: 384 });
  barcodeBuilder.align('right');
  barcodeBuilder.barcode('code128', '1234');
  barcodeBuilder.line('x');
  const barcodeBytes = barcodeBuilder.build();
  const barcodeTextAt = barcodeBytes.indexOf(iconv.encode('x', 'cp932'));
  assert.equal(commandsBefore(barcodeBytes, 0x61, barcodeTextAt).at(-1), 2);

  const qrBuilder = new EscPosBuilder({ widthDots: 384 });
  qrBuilder.align('center');
  qrBuilder.qrCode('https://example.com');
  qrBuilder.line('x');
  const qrBytes = qrBuilder.build();
  const qrTextAt = qrBytes.indexOf(iconv.encode('x', 'cp932'));
  assert.equal(commandsBefore(qrBytes, 0x61, qrTextAt).at(-1), 1);
});

test('row style markers bold only the marked cell', async () => {
  const content = '!noheader\n!row **一般** | ¥1,800';
  const job = await buildPrintJob(message(content), config, { printHeader: false });
  const boldOn = job.bytes.indexOf(Buffer.from([0x1b, 0x45, 0x01]));
  const leftAt = job.bytes.indexOf(iconv.encode('一般', 'cp932'));
  const boldOff = job.bytes.indexOf(Buffer.from([0x1b, 0x45, 0x00]));
  const rightAt = job.bytes.indexOf(iconv.encode('¥1,800', 'cp932'));
  assert.ok(boldOn !== -1 && boldOn < leftAt, 'bold must start before the left cell');
  assert.ok(leftAt < boldOff, 'bold must end after the left cell');
  assert.ok(boldOff < rightAt, 'the right cell must print after bold is off');
  assert.equal(
    job.bytes.subarray(rightAt).indexOf(Buffer.from([0x1b, 0x45, 0x01])),
    -1,
    'right cell must not be bolded'
  );
});

test('inline style markers do not cancel an ambient !bold state', async () => {
  const content = [
    '!noheader',
    '!bold on',
    '!row **ラベル** | 値',
    '次の行',
    '!bold off'
  ].join('\n');
  const job = await buildPrintJob(message(content), config, { printHeader: false });
  const nextAt = job.bytes.indexOf(iconv.encode('次の行', 'cp932'));
  assert.notEqual(nextAt, -1);
  assert.deepEqual(
    commandsBefore(job.bytes, 0x45, nextAt),
    [1],
    'ambient bold must stay on (one bold-on, no bold-off) until !bold off'
  );
});

test('preview receipt rows honor style markers in both cells', () => {
  const layoutState = { align: 'left', bold: false, underline: false, small: false, sizeX: 1, sizeY: 1 };
  const rows = renderPreviewReceiptRow('**一般** | **¥1,800**', layoutState);
  const segments = rows.at(-1).segments;
  assert.equal(segments[0].bold, true, 'left cell marker must bold the left segment');
  assert.equal(segments[1].bold, true, 'right cell marker must bold the right segment');

  const plain = renderPreviewReceiptRow('一般 | ¥1,800', layoutState);
  assert.equal(plain.at(-1).segments[0].bold, false);
  assert.equal(plain.at(-1).segments[1].bold, false);
});
