import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { buildPrintJob, interpretPrintBytes } from '../src/discordContent.js';

const config = {
  printWidthDots: 416,
  printHeader: false,
  printAuthorAvatar: false,
  messageCommandPrefix: '!',
  cutMode: 'partial',
  cutFeedLines: 3,
  printUrlQr: false,
  textRenderMode: 'text',
  emojiRenderMode: 'text',
  imageMaxBytes: 10 * 1024 * 1024
};

const pngBytes = await sharp({
  create: { width: 16, height: 16, channels: 3, background: { r: 255, g: 255, b: 255 } }
}).png().toBuffer();

function messageWithImage(content) {
  return {
    content,
    attachments: [{
      name: 'hogehoge.png',
      contentType: 'image/png',
      url: 'https://example.invalid/hogehoge.png',
      size: pngBytes.length
    }],
    embeds: [],
    stickers: [],
    messageSnapshots: []
  };
}

async function buildWithStubbedFetch(message) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(pngBytes, {
    status: 200,
    headers: { 'content-type': 'image/png' }
  });
  try {
    return await buildPrintJob(message, config, { printHeader: false });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function textLines(job) {
  return interpretPrintBytes(job.bytes, config)
    .map((line) => line.text ?? '')
    .filter(Boolean);
}

const GS_V_0 = Buffer.from([0x1d, 0x76, 0x30]);

test('attachment images print without the [画像N: name] label by default', async () => {
  const job = await buildWithStubbedFetch(messageWithImage('テスト'));
  assert.ok(job.bytes.includes(GS_V_0), 'raster image bytes are present');
  assert.equal(
    textLines(job).some((text) => text.startsWith('[画像1')),
    false,
    `label must not be printed: ${JSON.stringify(textLines(job))}`
  );
});

test('!img keeps the label when the image is placed explicitly', async () => {
  const job = await buildWithStubbedFetch(messageWithImage('!img 1'));
  assert.ok(job.bytes.includes(GS_V_0), 'raster image bytes are present');
  assert.equal(
    textLines(job).some((text) => text.startsWith('[画像1: hogehoge.png]')),
    true,
    `label must be printed: ${JSON.stringify(textLines(job))}`
  );
});

test('!img-notext prints the image without the label', async () => {
  const job = await buildWithStubbedFetch(messageWithImage('!img-notext 1'));
  assert.ok(job.bytes.includes(GS_V_0), 'raster image bytes are present');
  assert.equal(
    textLines(job).some((text) => text.startsWith('[画像1')),
    false,
    `label must not be printed: ${JSON.stringify(textLines(job))}`
  );
});
