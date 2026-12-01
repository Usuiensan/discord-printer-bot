import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import iconv from 'iconv-lite';

// Dot-matrix glyphs for the preview, from the Shinonome bitmap font
// (public domain): 16x16 dots for full-width characters (JIS X 0208)
// and 8x16 dots for half-width characters (JIS X 0201). These are
// designed dot fonts, the same kind of fixed dot grid a receipt
// printer's built-in font uses.

export const DOT_FONT_HEIGHT = 16;
export const DOT_FONT_FULL_WIDTH = 16;
export const DOT_FONT_HALF_WIDTH = 8;

const FONT_FILES = {
  full: fileURLToPath(new URL('../assets/fonts/shnmk16.bdf', import.meta.url)),
  half: fileURLToPath(new URL('../assets/fonts/shnm8x16.bdf', import.meta.url))
};

let glyphMapPromise = null;

export function isFullWidthDotChar(char) {
  const codePoint = char.codePointAt(0);
  return (
    codePoint >= 0x1100 &&
    (codePoint <= 0x115f ||
      codePoint === 0x2329 ||
      codePoint === 0x232a ||
      (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      (codePoint >= 0x20000 && codePoint <= 0x2fffd) ||
      (codePoint >= 0x30000 && codePoint <= 0x3fffd))
  );
}

// Parses one BDF file into a Map keyed by the file's own ENCODING
// values, with each glyph normalized into a 16-row cell.
function parseBdf(text) {
  const glyphs = new Map();
  let ascent = 14;
  const ascentMatch = text.match(/FONT_ASCENT\s+(\d+)/);
  if (ascentMatch) ascent = Number(ascentMatch[1]);
  let current = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('STARTCHAR')) {
      current = { encoding: -1, dwidth: 0, bbx: null, rows: [], inBitmap: false };
    } else if (!current) {
      continue;
    } else if (line.startsWith('ENCODING')) {
      current.encoding = Number(line.split(/\s+/)[1]);
    } else if (line.startsWith('DWIDTH')) {
      current.dwidth = Number(line.split(/\s+/)[1]);
    } else if (line.startsWith('BBX')) {
      const [, w, h, x, y] = line.split(/\s+/).map(Number);
      current.bbx = { w, h, x, y };
    } else if (line === 'BITMAP') {
      current.inBitmap = true;
    } else if (line.startsWith('ENDCHAR')) {
      if (current.encoding >= 0 && current.bbx) {
        const { w, h, x, y } = current.bbx;
        const width = current.dwidth || w;
        const cellRows = new Array(DOT_FONT_HEIGHT).fill(0);
        for (let r = 0; r < h; r += 1) {
          const hex = current.rows[r] ?? '';
          if (!hex) continue;
          const value = parseInt(hex, 16);
          const bitCount = hex.length * 4;
          let bits = 0;
          for (let px = 0; px < w; px += 1) {
            if (value & (1 << (bitCount - 1 - px))) {
              const cellX = x + px;
              if (cellX >= 0 && cellX < width) bits |= 1 << (width - 1 - cellX);
            }
          }
          const cellRow = ascent - y - h + r;
          if (cellRow >= 0 && cellRow < DOT_FONT_HEIGHT) cellRows[cellRow] = bits;
        }
        glyphs.set(current.encoding, { width, height: DOT_FONT_HEIGHT, rows: cellRows });
      }
      current = null;
    } else if (current.inBitmap) {
      current.rows.push(line.trim());
    }
  }
  return glyphs;
}

async function loadGlyphMap() {
  const map = new Map();
  const [fullText, halfText] = await Promise.all([
    readFile(FONT_FILES.full, 'utf8'),
    readFile(FONT_FILES.half, 'utf8')
  ]);
  // JIS X 0208 codes convert to Unicode through EUC-JP.
  for (const [jisCode, glyph] of parseBdf(fullText)) {
    const hi = (jisCode >> 8) & 0xff;
    const lo = jisCode & 0xff;
    const uni = iconv.decode(Buffer.from([hi | 0x80, lo | 0x80]), 'euc-jp');
    if (uni && uni.length === 1) {
      const codePoint = uni.codePointAt(0);
      if (codePoint >= 0x20) map.set(codePoint, glyph);
    }
  }
  // JIS X 0201: 0x00-0x7F are ASCII, 0xA1-0xDF are half-width kana.
  for (const [code, glyph] of parseBdf(halfText)) {
    const codePoint = code >= 0xa1 && code <= 0xdf ? 0xff61 + (code - 0xa1) : code;
    if (codePoint >= 0x20 && !map.has(codePoint)) map.set(codePoint, glyph);
  }
  // The printer's Japanese character set renders byte 0x5C as ¥.
  const backslash = map.get(0x5c);
  if (backslash && !map.has(0xa5)) map.set(0xa5, backslash);
  return map;
}

function ensureGlyphMap() {
  if (!glyphMapPromise) glyphMapPromise = loadGlyphMap();
  return glyphMapPromise;
}

function fallbackGlyph(char) {
  // Characters outside JIS X 0208/0201 draw as a hollow box, like a
  // printer font's missing-glyph placeholder.
  const full = isFullWidthDotChar(char);
  const width = full ? DOT_FONT_FULL_WIDTH : DOT_FONT_HALF_WIDTH;
  const rows = new Array(DOT_FONT_HEIGHT).fill(0);
  const edge = (1 << width) - 1;
  rows[1] = edge;
  rows[DOT_FONT_HEIGHT - 2] = edge;
  for (let r = 2; r < DOT_FONT_HEIGHT - 2; r += 1) {
    rows[r] = (1 << (width - 1)) | 1;
  }
  return { width, height: DOT_FONT_HEIGHT, rows };
}

export async function getDotGlyph(char) {
  const map = await ensureGlyphMap();
  const glyph = map.get(char.codePointAt(0));
  if (glyph) return { char, full: glyph.width > DOT_FONT_HALF_WIDTH, ...glyph };
  return { char, full: isFullWidthDotChar(char), ...fallbackGlyph(char) };
}

export async function warmDotGlyphs() {
  await ensureGlyphMap();
}

// Bold is the printer's emphasized mode: the glyph struck twice with a
// one-dot horizontal offset. Apply the same smear to the bitmap.
export function boldDotGlyph(glyph) {
  const mask = (1 << glyph.width) - 1;
  return {
    ...glyph,
    rows: glyph.rows.map((bits) => (bits | (bits >> 1)) & mask)
  };
}
