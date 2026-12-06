import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { EscPosBuilder } from '../src/escpos.js';

const GS_V0 = [0x1d, 0x76, 0x30];

function parseRasterBands(bytes) {
  const bands = [];
  let cursor = 0;
  while (true) {
    let headerAt = -1;
    for (let i = cursor; i + 8 <= bytes.length; i += 1) {
      if (bytes[i] === GS_V0[0] && bytes[i + 1] === GS_V0[1] && bytes[i + 2] === GS_V0[2]) {
        headerAt = i;
        break;
      }
    }
    if (headerAt === -1) break;
    const xL = bytes[headerAt + 4];
    const xH = bytes[headerAt + 5];
    const yL = bytes[headerAt + 6];
    const yH = bytes[headerAt + 7];
    const widthBytes = xL + xH * 256;
    const height = yL + yH * 256;
    const payloadStart = headerAt + 8;
    const payloadEnd = payloadStart + widthBytes * height;
    bands.push({ widthBytes, height, payload: bytes.subarray(payloadStart, payloadEnd) });
    cursor = payloadEnd;
  }
  return bands;
}

async function stripedPng(width, height, stripeRows = 100) {
  const raw = Buffer.alloc(width * height);
  for (let y = 0; y < height; y += 1) {
    const black = Math.floor(y / stripeRows) % 2 === 0;
    raw.fill(black ? 0 : 255, y * width, (y + 1) * width);
  }
  return sharp(raw, { raw: { width, height, channels: 1 } }).png().toBuffer();
}

test('tall image is split into GS v 0 bands within the printer limit', async () => {
  const width = 416;
  const height = 5000;
  const png = await stripedPng(width, height);
  const printer = new EscPosBuilder({ widthDots: width });
  await printer.image(png, { dither: 'threshold' });
  const bands = parseRasterBands(printer.build());

  assert.equal(bands.length, Math.ceil(height / 1024));
  assert.ok(bands.every((band) => band.height <= 1024));
  assert.equal(bands.reduce((sum, band) => sum + band.height, 0), height);
  assert.ok(bands.every((band) => band.widthBytes === Math.ceil(width / 8)));

  // Reassembled payload must reproduce the source stripes row for row.
  const widthBytes = Math.ceil(width / 8);
  const payload = Buffer.concat(bands.map((band) => band.payload));
  assert.equal(payload.length, widthBytes * height);
  for (let y = 0; y < height; y += 1) {
    const black = Math.floor(y / 100) % 2 === 0;
    const row = payload.subarray(y * widthBytes, (y + 1) * widthBytes);
    assert.ok(row.every((byte) => byte === (black ? 0xff : 0x00)), `row ${y}`);
  }
});

test('short image stays a single GS v 0 command', async () => {
  const png = await stripedPng(416, 300);
  const printer = new EscPosBuilder({ widthDots: 416 });
  await printer.image(png, { dither: 'threshold' });
  const bands = parseRasterBands(printer.build());
  assert.equal(bands.length, 1);
  assert.equal(bands[0].height, 300);
});

test('tall image is also banded with rotate180', async () => {
  const height = 2500;
  const png = await stripedPng(416, height);
  const printer = new EscPosBuilder({ widthDots: 416, rotate180: true });
  await printer.image(png, { dither: 'threshold' });
  const bands = parseRasterBands(printer.build());
  assert.equal(bands.length, Math.ceil(height / 1024));
  assert.ok(bands.every((band) => band.height <= 1024));
  assert.equal(bands.reduce((sum, band) => sum + band.height, 0), height);
});
