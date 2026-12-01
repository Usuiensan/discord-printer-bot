import sharp from 'sharp';
import bwipjs from 'bwip-js';
import {
  DOT_FONT_HEIGHT,
  boldDotGlyph,
  getDotGlyph,
  isFullWidthDotChar,
  warmDotGlyphs
} from './dotFont.js';

// Dot-accurate preview: the canvas is exactly the printer's dot grid
// (width = printWidthDots, 1 pixel = 1 print dot). Text is drawn with
// the 16x16 / 8x16 dot font, barcodes and QR codes are generated at the
// module sizes the printer was told to use, and raster images are the
// actual bitmap bytes from the print stream.

const LINE_PITCH_DOTS = 20; // 16-dot glyph + 4-dot gap, scaled by sizeY
const MAX_HEIGHT_DOTS = 30000;

const BARCODE_BCID = {
  65: 'upca',
  66: 'upce',
  67: 'ean13',
  68: 'ean8',
  69: 'code39',
  70: 'interleaved2of5',
  71: 'codabar',
  72: 'code93',
  73: 'code128'
};

export function decodeBarcodeText(block) {
  const data = block.data ?? Buffer.alloc(0);
  if (block.escposType !== 73) return data.toString('latin1');
  // CODE128 data in the byte stream is a control stream: {A/{B/{C switch
  // code sets, and set C carries binary digit-pair codewords.
  let out = '';
  let set = 'B';
  let i = 0;
  while (i < data.length) {
    const b = data[i];
    if (b === 0x7b && i + 1 < data.length) {
      const c = String.fromCharCode(data[i + 1]);
      if (c === '{') {
        out += '{';
        i += 2;
        continue;
      }
      if (c === 'A' || c === 'B' || c === 'C') {
        set = c;
        i += 2;
        continue;
      }
      if (c === 'S' || (c >= '1' && c <= '4')) {
        i += 2;
        continue;
      }
    }
    if (set === 'C' && b < 100) {
      out += String(b).padStart(2, '0');
    } else {
      out += String.fromCharCode(b);
    }
    i += 1;
  }
  return out;
}

async function pngToGray(pngBuffer) {
  // bwip-js PNGs use a transparent background; flatten onto white first
  // or every pixel reads as black.
  const { data, info } = await sharp(pngBuffer)
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

async function prepareBlockImage(block, config) {
  if (block.kind === 'barcode') {
    const bcid = BARCODE_BCID[block.escposType];
    const text = decodeBarcodeText(block);
    if (!bcid || !text) return null;
    try {
      const png = await bwipjs.toBuffer({
        bcid,
        text,
        scale: block.moduleWidthDots ?? 3,
        includetext: false
      });
      const image = await pngToGray(png);
      const targetHeight = block.heightDots ?? image.height;
      if (image.height !== targetHeight) {
        const resized = await sharp(png)
          .flatten({ background: { r: 255, g: 255, b: 255 } })
          .resize(image.width, targetHeight, { kernel: 'nearest' })
          .grayscale()
          .raw()
          .toBuffer({ resolveWithObject: true });
        return { data: resized.data, width: image.width, height: targetHeight, hriText: text };
      }
      return { ...image, hriText: text };
    } catch {
      return null;
    }
  }
  if (block.kind === 'qr') {
    const text = (block.data ?? Buffer.alloc(0)).toString('utf8');
    if (!text) return null;
    try {
      const png = await bwipjs.toBuffer({
        bcid: 'qrcode',
        text,
        scale: block.moduleSize ?? 6,
        eclevel: config.qrErrorCorrection ?? 'M'
      });
      return await pngToGray(png);
    } catch {
      return null;
    }
  }
  if (block.kind === 'pdf417') {
    const text = (block.data ?? Buffer.alloc(0)).toString('latin1');
    if (!text) return null;
    try {
      const png = await bwipjs.toBuffer({ bcid: 'pdf417', text, scale: 2, includetext: false });
      return await pngToGray(png);
    } catch {
      return null;
    }
  }
  if (block.kind === 'image') {
    return {
      bitmap: block.data,
      width: block.widthDots,
      height: block.heightDots,
      scaleX: block.mode === 1 || block.mode === 3 ? 2 : 1,
      scaleY: block.mode === 2 || block.mode === 3 ? 2 : 1
    };
  }
  return null;
}

export async function renderDotPreviewPng(lines, config = {}) {
  const width = config.printWidthDots ?? 384;
  const fontFamily = config.textImageFontFamily ?? 'Noto Sans Mono CJK JP';
  const normalColumns = width >= 512 ? 48 : 32;
  const smallColumns = width >= 512 ? 56 : 42;

  // Warm the glyph cache for every character that will be drawn.
  const chars = [];
  const collectText = (text) => {
    for (const char of text ?? '') chars.push(char);
  };
  for (const line of lines) {
    collectText(line.text);
    for (const segment of line.segments ?? []) collectText(segment.text);
    if (line.block?.kind === 'barcode' && line.block.hri !== 'none') {
      collectText(decodeBarcodeText(line.block));
    }
    if (line.block?.kind === 'symbol') collectText(line.text);
  }
  await warmDotGlyphs(chars, fontFamily);

  // Prepare block images up front so the total height is known.
  const prepared = new Map();
  for (const [index, line] of lines.entries()) {
    if (line.block) prepared.set(index, await prepareBlockImage(line.block, config));
  }

  const pitchFor = (line) => Math.round(LINE_PITCH_DOTS * Math.max(1, line.sizeY ?? 1));
  const blockHeightFor = (line, index) => {
    const block = line.block;
    const image = prepared.get(index);
    if (block.kind === 'image') {
      return (image ? image.height * image.scaleY : block.heightDots) + 4;
    }
    if (!image) return pitchFor(line);
    let height = image.height + 4;
    if (block.kind === 'barcode' && block.hri !== 'none') {
      const hriLines = (block.hri === 'both' ? 2 : 1);
      height += hriLines * (DOT_FONT_HEIGHT + 2);
    }
    return height;
  };

  let totalHeight = 8;
  for (const [index, line] of lines.entries()) {
    totalHeight += line.block ? blockHeightFor(line, index) : pitchFor(line);
  }
  totalHeight = Math.min(MAX_HEIGHT_DOTS, Math.max(40, totalHeight));

  const pixels = new Uint8Array(width * totalHeight).fill(255);
  const setDot = (x, y) => {
    if (x >= 0 && x < width && y >= 0 && y < totalHeight) pixels[y * width + x] = 0;
  };

  const drawGlyphAt = async (char, style, dx, dy, sizeX, sizeY) => {
    let glyph = await getDotGlyph(char, fontFamily);
    if (style?.bold) glyph = boldDotGlyph(glyph);
    for (let gy = 0; gy < glyph.height; gy += 1) {
      const bits = glyph.rows[gy];
      if (!bits) continue;
      for (let gx = 0; gx < glyph.width; gx += 1) {
        if (bits & (1 << (glyph.width - 1 - gx))) {
          for (let sx = 0; sx < sizeX; sx += 1) {
            for (let sy = 0; sy < sizeY; sy += 1) {
              setDot(dx + gx * sizeX + sx, dy + gy * sizeY + sy);
            }
          }
        }
      }
    }
    return glyph;
  };

  // Draws one run of text starting at a column position; returns the
  // number of columns consumed.
  const drawTextRun = async (text, charStyles, startColumn, bandY, line) => {
    const columns = line.small ? smallColumns : normalColumns;
    const cellDots = width / columns;
    const sizeX = Math.max(1, line.sizeX ?? 1);
    const sizeY = Math.max(1, line.sizeY ?? 1);
    const pitch = pitchFor(line);
    const glyphTop = bandY + Math.floor((pitch - DOT_FONT_HEIGHT * sizeY) / 2);
    let columnCursor = startColumn;
    for (const [index, char] of [...text].entries()) {
      const style = charStyles?.[index] ?? {};
      const charColumns = (isFullWidthDotChar(char) ? 2 : 1) * sizeX;
      if (char !== ' ' && char !== '　') {
        const glyph = await getDotGlyph(char, fontFamily);
        const cellWidthDots = charColumns * cellDots;
        const dx = Math.round(columnCursor * cellDots + (cellWidthDots - glyph.width * sizeX) / 2);
        await drawGlyphAt(char, style, dx, glyphTop, sizeX, sizeY);
      }
      if (style.underline) {
        const underlineY = glyphTop + DOT_FONT_HEIGHT * sizeY - 1;
        const from = Math.round(columnCursor * cellDots);
        const to = Math.round((columnCursor + charColumns) * cellDots);
        for (let x = from; x < to; x += 1) setDot(x, underlineY);
      }
      columnCursor += charColumns;
    }
    return columnCursor - startColumn;
  };

  const textColumnsOf = (text, line) => {
    const sizeX = Math.max(1, line.sizeX ?? 1);
    let total = 0;
    for (const char of text) total += (isFullWidthDotChar(char) ? 2 : 1) * sizeX;
    return total;
  };

  const alignedStart = (line, textWidthColumns) => {
    const columns = line.small ? smallColumns : normalColumns;
    if (line.align === 'center') return Math.max(0, (columns - textWidthColumns) / 2);
    if (line.align === 'right') return Math.max(0, columns - textWidthColumns);
    return 0;
  };

  const drawHriText = async (text, bandY, sizeX = 1) => {
    // HRI characters print centered under (or over) the barcode.
    let totalDots = 0;
    const glyphs = [];
    for (const char of text) {
      const glyph = await getDotGlyph(char, fontFamily);
      glyphs.push(glyph);
      totalDots += glyph.width * sizeX + sizeX;
    }
    let x = Math.max(0, Math.round((width - totalDots) / 2));
    for (const glyph of glyphs) {
      await drawGlyphAt(glyph.char, null, x, bandY, sizeX, 1);
      x += glyph.width * sizeX + sizeX;
    }
  };

  const blitGray = (image, dx, dy) => {
    for (let y = 0; y < image.height; y += 1) {
      for (let x = 0; x < image.width; x += 1) {
        if (image.data[y * image.width + x] < 128) setDot(dx + x, dy + y);
      }
    }
  };

  const blitBitmap = (image, dx, dy) => {
    const bytesPerRow = Math.ceil(image.width / 8);
    for (let y = 0; y < image.height; y += 1) {
      for (let x = 0; x < image.width; x += 1) {
        const byte = image.bitmap[y * bytesPerRow + Math.floor(x / 8)] ?? 0;
        if (byte & (1 << (7 - (x % 8)))) {
          for (let sx = 0; sx < image.scaleX; sx += 1) {
            for (let sy = 0; sy < image.scaleY; sy += 1) {
              setDot(dx + x * image.scaleX + sx, dy + y * image.scaleY + sy);
            }
          }
        }
      }
    }
  };

  const alignedX = (align, imageWidth) => {
    if (align === 'center') return Math.max(0, Math.round((width - imageWidth) / 2));
    if (align === 'right') return Math.max(0, width - imageWidth);
    return 0;
  };

  let y = 4;
  for (const [index, line] of lines.entries()) {
    if (line.block) {
      const block = line.block;
      const image = prepared.get(index);
      if (block.kind === 'image') {
        if (image) {
          blitBitmap(image, alignedX(line.align, image.width * image.scaleX), y);
          y += image.height * image.scaleY + 4;
        } else {
          y += pitchFor(line);
        }
        continue;
      }
      if (!image) {
        // Unrenderable symbol: fall back to its label in dot text.
        const labelColumns = textColumnsOf(line.text, line);
        await drawTextRun(line.text, null, alignedStart(line, labelColumns), y, line);
        y += pitchFor(line);
        continue;
      }
      if (block.kind === 'barcode' && (block.hri === 'above' || block.hri === 'both')) {
        await drawHriText(image.hriText ?? '', y);
        y += DOT_FONT_HEIGHT + 2;
      }
      blitGray(image, alignedX(line.align, image.width), y);
      y += image.height;
      if (block.kind === 'barcode' && (block.hri === 'below' || block.hri === 'both')) {
        await drawHriText(image.hriText ?? '', y + 2);
        y += DOT_FONT_HEIGHT + 2;
      }
      y += 4;
      continue;
    }

    if (line.segments?.length) {
      for (const segment of line.segments) {
        const segmentColumns = textColumnsOf(segment.text, line);
        const start = segment.align === 'right'
          ? Math.max(0, (line.small ? smallColumns : normalColumns) - segmentColumns)
          : 0;
        await drawTextRun(segment.text, segment.charStyles, start, y, line);
      }
      y += pitchFor(line);
      continue;
    }

    const lineColumns = textColumnsOf(line.text ?? '', line);
    await drawTextRun(line.text ?? '', line.charStyles, alignedStart(line, lineColumns), y, line);
    y += pitchFor(line);
  }

  return sharp(Buffer.from(pixels), {
    raw: { width, height: totalHeight, channels: 1 }
  })
    .png()
    .toBuffer();
}
