import sharp from 'sharp';

// Dot-matrix glyphs for the preview, generated from the configured mono
// font at printer-like cell sizes: 16x16 dots for full-width characters
// and 8x16 dots for half-width characters, thresholded to 1 bit. This
// mirrors how a receipt printer's built-in fonts are fixed dot grids.
// Glyphs are generated lazily and cached for the life of the process.

export const DOT_FONT_HEIGHT = 16;
export const DOT_FONT_FULL_WIDTH = 16;
export const DOT_FONT_HALF_WIDTH = 8;

const glyphCache = new Map();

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

function escapeXmlText(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

async function generateGlyph(char, fontFamily) {
  const full = isFullWidthDotChar(char);
  const width = full ? DOT_FONT_FULL_WIDTH : DOT_FONT_HALF_WIDTH;
  const height = DOT_FONT_HEIGHT;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="white"/><text x="${width / 2}" y="13.5" font-family="${escapeXmlText(fontFamily)}" font-size="16" text-anchor="middle" fill="black">${escapeXmlText(char)}</text></svg>`;
  const { data, info } = await sharp(Buffer.from(svg))
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const rows = [];
  for (let y = 0; y < height; y += 1) {
    let bits = 0;
    for (let x = 0; x < width; x += 1) {
      const gray = data[y * info.width + x];
      if (gray < 150) bits |= 1 << (width - 1 - x);
    }
    rows.push(bits);
  }
  return { char, full, width, height, rows };
}

export async function getDotGlyph(char, fontFamily = 'Noto Sans Mono CJK JP') {
  const key = `${fontFamily}::${char}`;
  let glyph = glyphCache.get(key);
  if (!glyph) {
    glyph = await generateGlyph(char, fontFamily);
    glyphCache.set(key, glyph);
  }
  return glyph;
}

export async function warmDotGlyphs(chars, fontFamily = 'Noto Sans Mono CJK JP') {
  const unique = [...new Set(chars)];
  const pending = unique.filter((char) => !glyphCache.has(`${fontFamily}::${char}`));
  for (let i = 0; i < pending.length; i += 24) {
    await Promise.all(pending.slice(i, i + 24).map((char) => getDotGlyph(char, fontFamily)));
  }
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
