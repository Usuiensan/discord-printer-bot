import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import iconv from 'iconv-lite';

// Dot-matrix glyphs for the preview, sized to the Epson TM-T70II
// built-in fonts (58mm model, 416-dot printable width):
//   Font A (normal): ANK 12x24, kanji 24x24  -> Efont Biwidth 24
//   Font B (small):  ANK 8x16,  kanji 16x16  -> Shinonome Gothic
// Both are designed bitmap fonts (public domain), the same kind of
// fixed dot grid a receipt printer's built-in font uses.

export const DOT_FONT_SETS = {
  a: { height: 24, halfWidth: 12, fullWidth: 24 },
  b: { height: 16, halfWidth: 8, fullWidth: 16 }
};

const FONT_FILES = {
  a: fileURLToPath(new URL('../assets/fonts/efont-b24.bdf', import.meta.url)),
  bFull: fileURLToPath(new URL('../assets/fonts/shnmk16.bdf', import.meta.url)),
  bHalf: fileURLToPath(new URL('../assets/fonts/shnm8x16.bdf', import.meta.url))
};

let glyphSetsPromise = null;

// Must mirror charWidth in discordContent.js, the predicate the print
// layout itself uses: everything except ASCII, the yen sign, Latin
// Extended (U+00C0-024F) and half-width Katakana occupies the printer's
// full-width (double-byte) cell. Glyph advances and the missing-glyph
// box follow this predicate, so characters the bundled fonts carry at
// a narrower design width (e.g. Efont's Greek and Cyrillic) still
// advance by the full cell the paper uses.
export function isFullWidthDotChar(char) {
  const codePoint = char.codePointAt(0);
  if (codePoint <= 0x7f) return false;
  if (codePoint === 0x00a5) return false;
  if (codePoint >= 0x00c0 && codePoint <= 0x024f) return false;
  if (codePoint >= 0xff61 && codePoint <= 0xff9f) return false;
  return true;
}

// Parses one BDF file into a Map keyed by the file's own ENCODING
// values, with each glyph normalized into a cell of the font's height
// (FONT_ASCENT + FONT_DESCENT rows).
function parseBdf(text) {
  const glyphs = new Map();
  let ascent = 14;
  let descent = 2;
  const ascentMatch = text.match(/FONT_ASCENT\s+(\d+)/);
  if (ascentMatch) ascent = Number(ascentMatch[1]);
  const descentMatch = text.match(/FONT_DESCENT\s+(\d+)/);
  if (descentMatch) descent = Number(descentMatch[1]);
  const cellHeight = ascent + descent;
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
        const cellRows = new Array(cellHeight).fill(0);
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
          if (cellRow >= 0 && cellRow < cellHeight) cellRows[cellRow] = bits;
        }
        glyphs.set(current.encoding, { width, height: cellHeight, rows: cellRows });
      }
      current = null;
    } else if (current.inBitmap) {
      current.rows.push(line.trim());
    }
  }
  return glyphs;
}

async function loadGlyphSets() {
  const [aText, bFullText, bHalfText] = await Promise.all([
    readFile(FONT_FILES.a, 'utf8'),
    readFile(FONT_FILES.bFull, 'utf8'),
    readFile(FONT_FILES.bHalf, 'utf8')
  ]);
  // Font A: the Efont file is keyed by Unicode directly.
  const a = parseBdf(aText);
  // Font B: Shinonome files are keyed by JIS codes. JIS X 0208 converts
  // to Unicode through EUC-JP.
  const b = new Map();
  for (const [jisCode, glyph] of parseBdf(bFullText)) {
    const hi = (jisCode >> 8) & 0xff;
    const lo = jisCode & 0xff;
    const uni = iconv.decode(Buffer.from([hi | 0x80, lo | 0x80]), 'euc-jp');
    if (uni && uni.length === 1) {
      const codePoint = uni.codePointAt(0);
      if (codePoint >= 0x20) b.set(codePoint, glyph);
    }
  }
  // JIS X 0201: 0x00-0x7F are ASCII, 0xA1-0xDF are half-width kana.
  for (const [code, glyph] of parseBdf(bHalfText)) {
    const codePoint = code >= 0xa1 && code <= 0xdf ? 0xff61 + (code - 0xa1) : code;
    if (codePoint >= 0x20 && !b.has(codePoint)) b.set(codePoint, glyph);
  }
  // The printer's Japanese character set renders byte 0x5C as ¥.
  for (const map of [a, b]) {
    const backslash = map.get(0x5c);
    if (backslash && !map.has(0xa5)) map.set(0xa5, backslash);
  }
  return { a, b };
}

function ensureGlyphSets() {
  if (!glyphSetsPromise) glyphSetsPromise = loadGlyphSets();
  return glyphSetsPromise;
}

function fallbackGlyph(char, set) {
  // Characters outside the font draw as a hollow box, like a printer
  // font's missing-glyph placeholder.
  const width = isFullWidthDotChar(char) ? set.fullWidth : set.halfWidth;
  const rows = new Array(set.height).fill(0);
  const edge = (1 << width) - 1;
  rows[1] = edge;
  rows[set.height - 2] = edge;
  for (let r = 2; r < set.height - 2; r += 1) {
    rows[r] = (1 << (width - 1)) | 1;
  }
  return { width, height: set.height, rows };
}

export async function getDotGlyph(char, small = false) {
  const sets = await ensureGlyphSets();
  const set = small ? DOT_FONT_SETS.b : DOT_FONT_SETS.a;
  const codePoint = char.codePointAt(0);
  const glyph = (small ? sets.b : sets.a).get(codePoint);
  if (glyph) {
    // The advance follows the printer's cell for this character class
    // (see isFullWidthDotChar), not the design width stored in the
    // font file; the renderer centers the glyph inside its advance.
    const advance = isFullWidthDotChar(char) ? set.fullWidth : set.halfWidth;
    return { char, width: glyph.width, height: glyph.height, rows: glyph.rows, advance, full: isFullWidthDotChar(char) };
  }
  if (!small) {
    // Font A lacks a few glyphs Font B has (e.g. half-width kana);
    // borrow the Font B glyph at its natural size inside the Font A
    // cell advance.
    const borrowed = sets.b.get(codePoint);
    if (borrowed) {
      return {
        char,
        width: borrowed.width,
        height: borrowed.height,
        rows: borrowed.rows,
        advance: isFullWidthDotChar(char) ? set.fullWidth : set.halfWidth,
        full: isFullWidthDotChar(char)
      };
    }
  }
  const box = fallbackGlyph(char, set);
  return { char, ...box, advance: box.width, full: box.width > set.halfWidth };
}

export async function warmDotGlyphs() {
  await ensureGlyphSets();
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
