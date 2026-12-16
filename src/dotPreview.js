import sharp from 'sharp';
import bwipjs from 'bwip-js';
import {
  DOT_FONT_SETS,
  boldDotGlyph,
  getDotGlyph,
  warmDotGlyphs
} from './dotFont.js';
import { gs1AiRule } from './symbolContent.js';

// Dot-accurate preview: the canvas is exactly the printer's dot grid
// (width = printWidthDots, 1 pixel = 1 print dot). Text is drawn with
// bitmap fonts matching the TM-T70II built-in fonts (Font A 24x24 /
// 12x24, Font B 16x16 / 8x16), the line pitch follows the ESC 3 line
// spacing from the print stream, barcodes and QR codes are generated
// at the module sizes the printer was told to use, and raster images
// are the actual bitmap bytes from the print stream.
const MAX_HEIGHT_DOTS = 30000;

// Mirrors bwipBarcodeType in symbolContent.js (the rotated-barcode
// path). bwip-js has no plain 'codabar' encoder; NW-7 is
// 'rationalizedCodabar'.
const BARCODE_BCID = {
  65: 'upca',
  66: 'upce',
  67: 'ean13',
  68: 'ean8',
  69: 'code39',
  70: 'interleaved2of5',
  71: 'rationalizedCodabar',
  72: 'code93',
  73: 'code128',
  74: 'gs1-128',
  75: 'databaromni',
  76: 'databartruncated',
  77: 'databarlimited',
  78: 'databarexpanded'
};

const FNC1 = '\u0001';

export function decodeBarcodeText(block) {
  const data = block.data ?? Buffer.alloc(0);
  if (block.escposType === 75 || block.escposType === 76 || block.escposType === 77) {
    // GS1 DataBar (omnidirectional / truncated / limited) carries a
    // bare GTIN in the byte stream, but the bwip-js encoders only
    // accept the parenthesized AI form.
    const digits = data.toString('latin1');
    if (/^\d{14}$/.test(digits)) return `(01)${digits}`;
    if (/^\d{13}$/.test(digits)) return `(01)0${digits}`;
    return digits;
  }
  if (block.escposType !== 73 && block.escposType !== 74 && block.escposType !== 78) {
    return data.toString('latin1');
  }
  // CODE128 data in the byte stream is a control stream: {A/{B/{C switch
  // code sets, and set C carries binary digit-pair codewords. GS1-128
  // uses the same stream plus {1 (FNC1) as the variable-field separator.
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
      if (block.escposType !== 73 && c === '1') {
        out += FNC1;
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
  // GS1-128 (74) and GS1 DataBar Expanded (78) share the GS1 element
  // string format; CODE128 (73) stays a plain payload.
  return block.escposType === 73 ? out : toGs1ParenthesizedForm(out);
}

// bwip-js only accepts GS1-128 data in the parenthesized AI form, so
// rebuild it from the decoded payload: each FNC1-separated segment
// starts with an application identifier. If a segment's AI cannot be
// identified, return the plain payload (bwip-js then rejects it and
// the preview falls back to the symbol label).
function toGs1ParenthesizedForm(payload) {
  const segments = payload.split(FNC1).filter((segment) => segment.length > 0);
  if (segments.length === 0) return payload;
  const parts = [];
  for (const segment of segments) {
    let ai = null;
    for (const length of [4, 3, 2]) {
      const candidate = segment.slice(0, length);
      if (candidate.length < length || !/^\d+$/.test(candidate)) continue;
      try {
        gs1AiRule(candidate);
        ai = candidate;
        break;
      } catch {
        // Not a registered AI at this length; try a shorter one.
      }
    }
    if (ai == null) return payload;
    parts.push(`(${ai})${segment.slice(ai.length)}`);
  }
  return parts.join('');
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
        eclevel: block.errorCorrection ?? config.qrErrorCorrection ?? 'M'
      });
      return await pngToGray(png);
    } catch {
      return null;
    }
  }
  if (block.kind === 'pdf417') {
    // bwip-js encodes the text string's char codes as the symbol's
    // bytes, so decoding the stored payload as latin1 preserves the
    // exact UTF-8 bytes EscPosBuilder.pdf417 sent to the printer.
    const text = (block.data ?? Buffer.alloc(0)).toString('latin1');
    if (!text) return null;
    try {
      const png = await bwipjs.toBuffer({
        bcid: 'pdf417',
        text,
        scaleX: block.moduleWidthDots ?? 3,
        scaleY: block.rowHeightDots ?? 8,
        eclevel: block.errorCorrection ?? 3,
        includetext: false
      });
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
  await warmDotGlyphs();

  // Prepare block images up front so the total height is known.
  const prepared = new Map();
  for (const [index, line] of lines.entries()) {
    if (line.block) prepared.set(index, await prepareBlockImage(line.block, config));
  }

  // The line pitch is the ESC 3 line spacing carried on each line
  // (the bot sets 24 dots, exactly Font A's height), scaled by the
  // line's vertical size multiplier.
  const pitchFor = (line) => (line.lineSpacingDots ?? 24) * Math.max(1, line.sizeY ?? 1);
  const blockHeightFor = (line, index) => {
    const block = line.block;
    const image = prepared.get(index);
    if (block.kind === 'image') {
      if (!image) return pitchFor(line);
      return image.height * image.scaleY + pitchFor(line);
    }
    if (!image) return pitchFor(line);
    let height = image.height;
    if (block.kind === 'barcode' && block.hri !== 'none') {
      const hriLines = (block.hri === 'both' ? 2 : 1);
      height += hriLines * DOT_FONT_SETS.a.height;
    }
    // Every block command ends with a feed in the byte stream, which
    // the interpreter absorbs as the block's own line advance; on
    // paper that feed still moves the paper by the line spacing.
    return height + pitchFor(line);
  };

  let totalHeight = 0;
  for (const [index, line] of lines.entries()) {
    totalHeight += line.block ? blockHeightFor(line, index) : pitchFor(line);
  }
  totalHeight = Math.min(MAX_HEIGHT_DOTS, Math.max(40, totalHeight));

  const pixels = new Uint8Array(width * totalHeight).fill(255);
  const setDot = (x, y, value = 0) => {
    if (x >= 0 && x < width && y >= 0 && y < totalHeight) pixels[y * width + x] = value;
  };

  const drawGlyph = (glyph, dx, dy, sizeX, sizeY, value = 0) => {
    for (let gy = 0; gy < glyph.height; gy += 1) {
      const bits = glyph.rows[gy];
      if (!bits) continue;
      for (let gx = 0; gx < glyph.width; gx += 1) {
        if (bits & (1 << (glyph.width - 1 - gx))) {
          for (let sx = 0; sx < sizeX; sx += 1) {
            for (let sy = 0; sy < sizeY; sy += 1) {
              setDot(dx + gx * sizeX + sx, dy + gy * sizeY + sy, value);
            }
          }
        }
      }
    }
  };

  // Lays out one run of text: resolves every character's glyph in the
  // line's font (Font B when small, Font A otherwise) and measures the
  // total advance in dots.
  const layoutText = async (text, charStyles, line) => {
    const sizeX = Math.max(1, line.sizeX ?? 1);
    const items = [];
    let widthDots = 0;
    for (const [index, char] of [...(text ?? '')].entries()) {
      const style = charStyles?.[index] ?? {};
      let glyph = await getDotGlyph(char, style.small ?? (line.small ?? false));
      if (style.bold || (line.bold && charStyles == null)) glyph = boldDotGlyph(glyph);
      items.push({ char, glyph, style });
      widthDots += glyph.advance * sizeX;
    }
    return { items, widthDots };
  };

  // Draws a laid-out run with its left edge at startDots. Glyphs are
  // bottom-aligned in the pitch band, which matches the shared
  // baseline of the printer fonts (both have a 2-dot descent).
  const drawLayout = ({ items }, startDots, bandY, line) => {
    const sizeX = Math.max(1, line.sizeX ?? 1);
    const sizeY = Math.max(1, line.sizeY ?? 1);
    const pitch = pitchFor(line);
    let cursor = startDots;
    for (const { char, glyph, style } of items) {
      const advanceDots = glyph.advance * sizeX;
      if (style.invert) {
        // GS B reverse printing: black cell, white glyph. The cell
        // spans the full pitch band so consecutive inverted characters
        // (including spaces) form a continuous strip like on paper.
        for (let y = bandY; y < bandY + pitch; y += 1) {
          for (let x = cursor; x < cursor + advanceDots; x += 1) setDot(x, y);
        }
      }
      if (char !== ' ' && char !== '　') {
        const dx = cursor + Math.round((advanceDots - glyph.width * sizeX) / 2);
        const dy = bandY + pitch - glyph.height * sizeY;
        drawGlyph(glyph, dx, dy, sizeX, sizeY, style.invert ? 255 : 0);
      }
      if (style.underline) {
        const underlineY = bandY + pitch - 2;
        for (let x = cursor; x < cursor + advanceDots; x += 1) setDot(x, underlineY, style.invert ? 255 : 0);
      }
      cursor += advanceDots;
    }
    return cursor;
  };

  const alignedStart = (line, widthDots) => {
    if (line.align === 'center') return Math.max(0, Math.round((width - widthDots) / 2));
    if (line.align === 'right') return Math.max(0, width - widthDots);
    return 0;
  };

  const drawHriText = async (text, bandY) => {
    // HRI characters print in Font A, centered under (or over) the
    // barcode.
    const layout = await layoutText(text, null, { small: false, sizeX: 1, sizeY: 1 });
    drawLayout(layout, alignedStart({ align: 'center' }, layout.widthDots), bandY, {
      small: false,
      sizeX: 1,
      sizeY: 1,
      lineSpacingDots: DOT_FONT_SETS.a.height
    });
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

  let y = 0;
  for (const [index, line] of lines.entries()) {
    if (line.block) {
      const block = line.block;
      const image = prepared.get(index);
      // The band is the symbol itself plus the trailing feed the byte
      // stream carries after it (see blockHeightFor); the feed portion
      // stays blank at the bottom of the band.
      const advance = blockHeightFor(line, index);
      if (block.kind === 'image') {
        if (image) {
          blitBitmap(image, alignedX(line.align, image.width * image.scaleX), y);
        }
        y += advance;
        continue;
      }
      if (!image) {
        // Unrenderable symbol: fall back to its label in dot text.
        const layout = await layoutText(line.text, null, line);
        drawLayout(layout, alignedStart(line, layout.widthDots), y, line);
        y += advance;
        continue;
      }
      let cursor = y;
      if (block.kind === 'barcode' && (block.hri === 'above' || block.hri === 'both')) {
        await drawHriText(image.hriText ?? '', cursor);
        cursor += DOT_FONT_SETS.a.height;
      }
      blitGray(image, alignedX(line.align, image.width), cursor);
      cursor += image.height;
      if (block.kind === 'barcode' && (block.hri === 'below' || block.hri === 'both')) {
        await drawHriText(image.hriText ?? '', cursor);
        cursor += DOT_FONT_SETS.a.height;
      }
      y += advance;
      continue;
    }

    if (line.segments?.length) {
      let flowCursor = 0;
      for (const [segmentIndex, segment] of line.segments.entries()) {
        const layout = await layoutText(segment.text, segment.charStyles, line);
        let start;
        if (segment.align === 'right') {
          start = Math.max(0, width - layout.widthDots);
        } else if (segmentIndex === 0) {
          start = alignedStart(line, layout.widthDots);
        } else {
          start = flowCursor;
        }
        flowCursor = drawLayout(layout, start, y, line);
      }
      y += pitchFor(line);
      continue;
    }

    const layout = await layoutText(line.text ?? '', line.charStyles, line);
    drawLayout(layout, alignedStart(line, layout.widthDots), y, line);
    y += pitchFor(line);
  }

  return sharp(Buffer.from(pixels), {
    raw: { width, height: totalHeight, channels: 1 }
  })
    .png()
    .toBuffer();
}
