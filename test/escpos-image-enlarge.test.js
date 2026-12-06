import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { EscPosBuilder } from '../src/escpos.js';

async function smallPng(width = 100, height = 50) {
  return sharp({
    create: { width, height, channels: 3, background: { r: 0, g: 0, b: 0 } }
  }).png().toBuffer();
}

function rasterWidths(buffer) {
  const widths = [];
  for (let i = 0; i + 7 < buffer.length; i += 1) {
    // GS v 0 (normal): 1D 76 30 00 xL xH yL yH
    if (buffer[i] === 0x1d && buffer[i + 1] === 0x76 && buffer[i + 2] === 0x30) {
      const widthBytes = buffer[i + 4] | (buffer[i + 5] << 8);
      widths.push(widthBytes * 8);
    }
  }
  return widths;
}

test('enlarge:true scales a small image up to the target width', async () => {
  const printer = new EscPosBuilder({ widthDots: 576 });
  await printer.image(await smallPng(), { maxWidth: 576, dither: 'threshold', enlarge: true });
  const widths = rasterWidths(printer.build());
  assert.ok(widths.length > 0, 'raster bands present');
  assert.equal(Math.max(...widths), 576);
});

test('default keeps small images at their natural width', async () => {
  const printer = new EscPosBuilder({ widthDots: 576 });
  await printer.image(await smallPng(), { maxWidth: 576, dither: 'threshold' });
  const widths = rasterWidths(printer.build());
  assert.ok(widths.length > 0, 'raster bands present');
  assert.equal(Math.max(...widths), 104); // 100px rounded up to a byte boundary
});
