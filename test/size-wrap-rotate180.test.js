import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPrintJob, interpretPrintBytes } from '../src/discordContent.js';

const config = {
  printWidthDots: 416,
  printRotate180: true,
  printHeader: false,
  printAuthorAvatar: false,
  messageCommandPrefix: '!',
  cutMode: 'none',
  printUrlQr: false,
  textRenderMode: 'text',
  emojiRenderMode: 'text'
};

function message(content) {
  return { content, attachments: [], embeds: [], stickers: [], messageSnapshots: [] };
}

function textLines(job) {
  return interpretPrintBytes(job.bytes, config)
    .map((line) => (line.runs ?? []).map((run) => run.text).join('') || line.text || '')
    .filter((text) => text.trim().length > 0);
}

test('!size lines wrap in the bot at the scaled width so rotate180 keeps their order', async () => {
  const job = await buildPrintJob(message('!size 2 2\n見本用　ｱｸｷｰ　４種各１個'), config);
  // Byte order is segment-reversed: the physical reading order is the
  // reverse of this list, so the wrapped continuation must come first here.
  assert.deepEqual(textLines(job), ['種各１個', '見本用　ｱｸｷｰ　４']);
});

test('double-height lines widen the line spacing so wrapped lines do not overlap', async () => {
  const job = await buildPrintJob(message('!size 2 2\n見本用　ｱｸｷｰ　４種各１個'), config);
  assert.ok(job.bytes.includes(Buffer.from([0x1b, 0x33, 48])), 'ESC 3 48 must be emitted for the tall line');
});

test('markdown headings widen the line spacing the same way', async () => {
  const job = await buildPrintJob(message('## 見本用 アクキー 4種各1個'), config);
  assert.ok(job.bytes.includes(Buffer.from([0x1b, 0x33, 48])), 'ESC 3 48 must be emitted for the heading');
  assert.deepEqual(textLines(job), ['種各1個', '見本用 アクキー 4']);
});

test('plain single-height text keeps the default 24-dot spacing', async () => {
  const job = await buildPrintJob(message('通常の行です'), config);
  assert.equal(job.bytes.includes(Buffer.from([0x1b, 0x33, 48])), false);
});
