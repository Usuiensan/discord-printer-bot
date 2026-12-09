import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { buildPrintJob, buildPreviewImage, buildPreviewText, interpretPrintBytes } from '../src/discordContent.js';

const config = { messageCommandPrefix: '!', printWidthDots: 384, cutMode: 'none', textRenderMode: 'text' };
const message = content => ({ content, author: { id: 'author' } });
const job = (content, settings = {}, options = {}) => buildPrintJob(
  message(content), { ...config, ...settings }, { omitCut: true, printHeader: false, ...options }
);

test('a legacy message can print a ReceiptLine table and a configured QR between legacy commands', async () => {
  const content = [
    '!center', 'BEFORE', '!begin-rl', '{border:line; width:4 5 6}',
    '|AB|CD|EF|', '-', '|ab|cd|ef|', '{border:none; width:auto}',
    '|{c:example; o:qrcode 4 q}', '!end-rl', '!row LEFT | RIGHT', 'AFTER'
  ].join('\n');
  const { bytes } = await job(content);
  let position = -1;
  for (const text of ['BEFORE', 'AB', 'CD', 'EF', 'LEFT', 'AFTER']) {
    position = bytes.indexOf(text, position + 1);
    assert.ok(position >= 0, text);
  }
  assert.ok(bytes.includes(Buffer.from([29, 40, 107, 3, 0, 49, 67, 4])));
  assert.ok(bytes.includes(Buffer.from([29, 40, 107, 3, 0, 49, 69, 50])));
  assert.match(await buildPreviewText(message(content), config), /BEFORE[\s\S]*\| AB[\s\S]*LEFT[\s\S]*AFTER/);
  assert.equal(interpretPrintBytes(bytes, config).find(row => row.text === 'AFTER').align, 'center');
  assert.deepEqual((await buildPreviewImage(message(content), config)).subarray(0, 8), Buffer.from('89504e470d0a1a0a', 'hex'));
});

test('plain legacy lines keep ReceiptLine special characters literal', async () => {
  const content = ['A | B {x:EXAMPLE} ~', '---', '====', 'A ^B _C "D', 'A \\n B \\x42'].join('\n');
  const preview = await buildPreviewText(message(content), config);
  for (const line of content.split('\n')) assert.ok(preview.includes(line.replaceAll('\\', '¥')), line);
});

test('an inline attachment keeps its position after a ReceiptLine block and is printed once', async () => {
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'black' } }).png().toBuffer();
  const content = '!qr https://example.com/?param=\nVALUE\n!begin-rl\n|TABLE\n!end-rl\n!img-notext 1\nAFTER';
  const input = {
    ...message(content),
    attachments: [{ name: 'logo.png', contentType: 'image/png', url: 'data:image/png;base64,' + png.toString('base64') }]
  };
  const { bytes, warnings } = await buildPrintJob(input, { ...config, imageMaxBytes: 4096 }, { printHeader: false, omitCut: true });
  assert.equal(warnings.length, 0);
  assert.ok(bytes.includes(Buffer.from('https://example.com/?param=\nVALUE')));
  const imageOffset = bytes.indexOf(Buffer.from([29, 118, 48]));
  assert.ok(bytes.indexOf('TABLE') < imageOffset && imageOffset < bytes.indexOf('AFTER'));
  assert.equal(bytes.indexOf(Buffer.from([29, 118, 48]), imageOffset + 1), -1);
});

test('raw commands in mixed blocks require both permissions and share the byte limit', async () => {
  const content = 'BEFORE\n!begin-rl\n{x:DEVICE-ONLY}\n!end-rl\nAFTER';
  const settings = { rawEscposAdminUserIds: ['author'], rawEscposMaxBytes: 16 };
  assert.ok((await job(content, settings)).bytes.includes(Buffer.from('DEVICE-ONLY')));
  assert.ok(!(await job(content, settings, { requesterId: 'other' })).bytes.includes(Buffer.from('DEVICE-ONLY')));
  assert.ok(!(await buildPreviewText(message(content), { ...config, ...settings })).includes('DEVICE-ONLY'));
  await assert.rejects(job(content + '\n' + content, settings), /16/);
  await assert.rejects(job('BEFORE\n!begin-rl\nunfinished'), /!end-rl/);
  await assert.rejects(job(content.replace('DEVICE-ONLY', '\\x1b'), settings), /不正なReceiptLine command/);
});

test('the legacy composite command accepts the linear symbol type and both data fields', async () => {
  const { bytes } = await job('!print-code composite ean13 "4901234567894" "(10)ABC"');
  assert.ok(bytes.includes(Buffer.from([52, 80, 48, 48, 66])));
  assert.ok(bytes.includes(Buffer.from('4901234567894')));
  assert.ok(bytes.includes(Buffer.from([52, 80, 48, 49, 65])));
  assert.ok(bytes.includes(Buffer.from('(10)ABC')));
});

test('native symbol options apply per code without replacing the old defaults', async () => {
  const content = [
    '!print-code-with code128 width=4 height=48 hri=above -- ABC',
    '!print-code-with qr align=left moduleSize=4 errorCorrection=Q -- example',
    '!qr default'
  ].join('\n');
  const { bytes } = await job(content, { qrModuleSize: 6, qrErrorCorrection: 'M' });
  assert.ok(bytes.includes(Buffer.from([29, 72, 1, 29, 119, 4, 29, 104, 48])));
  assert.ok(bytes.includes(Buffer.from([29, 40, 107, 3, 0, 49, 67, 4])));
  assert.ok(bytes.includes(Buffer.from([29, 40, 107, 3, 0, 49, 69, 50])));
  assert.ok(bytes.includes(Buffer.from([29, 40, 107, 3, 0, 49, 67, 6])));
  const qr = interpretPrintBytes(bytes, config).filter(row => row.block?.kind === 'qr');
  assert.deepEqual(qr.map(row => [row.align, row.block.moduleSize, row.block.errorCorrection]), [['left', 4, 'Q'], ['center', 6, 'M']]);
  await assert.rejects(job('!print-code-with qr moduleSize=99 -- example'), /moduleSize/);
});
