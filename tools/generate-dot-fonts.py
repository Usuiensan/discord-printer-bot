#!/usr/bin/env python3
"""Generate the preview dot fonts (BDF) from BIZ UDGothic.

The dot-accurate preview draws text on the printer's dot grid:
Font A cells are 24x24 (full) / 12x24 (half), Font B cells are
16x16 / 8x16. These BDFs rasterize BIZ UDGothic (the same gothic
face the raster print path uses) into those cells at build time so
the preview is gothic without a runtime font dependency.

Usage: generate-dot-fonts.py /path/to/BIZUDGothic-Regular.ttf [fallback.ttf]
The optional fallback font covers the few punctuation code points
BIZ UDGothic lacks (e.g. U+2017); DejaVu Sans works.
Requires Pillow and fontTools.
"""
import sys
from pathlib import Path

from fontTools.ttLib import TTFont
from PIL import Image, ImageDraw, ImageFont

THRESHOLD = 170

# Repertoire: JIS X 0208 (the printer's character set) plus ASCII and
# Latin-1, matching the former bundled bitmap fonts. The extras are
# code points the former Font A carried that EUC-JP decoding maps to
# different Unicode values (fullwidth forms) or general punctuation.
EXTRA_A = {
    0x2013, 0x2014, 0x2017, 0x201A, 0x201B, 0x201E, 0x2022, 0x2023,
    0x2028, 0x2029, 0x2035, 0x2039, 0x203A, 0x203C, 0x203E, 0x2043,
    0x2044, 0x2225, 0xFF0D, 0xFF5E, 0xFF64, 0xFFE0, 0xFFE1, 0xFFE2,
}
# EUC-JP decodes JIS 0x215D/0x2141 to these; the former font (and the
# printer repertoire) carries the fullwidth forms above instead.
EXCLUDE = {0x2212, 0x301C}


def jis_x0208():
    chars = set()
    for ku in range(1, 95):
        for ten in range(1, 95):
            try:
                s = bytes([ku + 0xA0, ten + 0xA0]).decode("euc_jp")
            except UnicodeDecodeError:
                continue
            if len(s) == 1:
                chars.add(ord(s))
    return chars


def is_full_width(cp):
    # Mirrors isFullWidthDotChar in src/dotFont.js.
    if cp <= 0x7F or cp == 0x00A5:
        return False
    if 0x00C0 <= cp <= 0x024F:
        return False
    if 0xFF61 <= cp <= 0xFF9F:
        return False
    return True


def render_glyph(char, font, cell_w, cell_h, baseline):
    # Render on a taller canvas first: a few glyphs (overlines) sit
    # above the ascent and would clip off the top of the cell, and
    # descenders can reach below it. Shift the crop the minimum
    # amount that keeps all ink inside the cell when it fits.
    pad = 8
    img = Image.new("L", (cell_w, cell_h + pad * 2), 255)
    draw = ImageDraw.Draw(img)
    advance = font.getlength(char)
    draw.text(((cell_w - advance) / 2, baseline + pad), char,
              font=font, fill=0, anchor="ls")
    px = img.load()
    ink_rows = [y for y in range(cell_h + pad * 2)
                if any(px[x, y] < THRESHOLD for x in range(cell_w))]
    top = pad
    if ink_rows:
        if ink_rows[0] < top:
            top = max(ink_rows[0], ink_rows[-1] - cell_h + 1)
        elif ink_rows[-1] >= top + cell_h:
            top = min(ink_rows[-1] - cell_h + 1, ink_rows[0])
    rows = []
    for y in range(top, top + cell_h):
        bits = 0
        for x in range(cell_w):
            if px[x, y] < THRESHOLD:
                bits |= 1 << (cell_w - 1 - x)
        rows.append(bits)
    return rows


def write_bdf(path, name, codepoints, cell_h, font_size, baseline,
              ascent, main, fallback):
    main_font = ImageFont.truetype(main["path"], font_size)
    fallback_font = (ImageFont.truetype(fallback["path"], font_size)
                     if fallback else None)
    lines = [
        "STARTFONT 2.1",
        f"FONT -GothicDot-{name}-Medium-R-Normal--{cell_h}-{cell_h * 10}-75-75-P-{(cell_h // 2) * 10}-ISO10646-1",
        f"SIZE {cell_h} 75 75",
        f"FONTBOUNDINGBOX {cell_h} {cell_h} 0 {ascent - cell_h}",
        "STARTPROPERTIES 6",
        'COPYRIGHT "Derived from BIZ UDGothic, Copyright 2022 The BIZ UDGothic Project Authors. Licensed under the SIL Open Font License 1.1 (see OFL.txt)."',
        'FOUNDRY "GothicDot"',
        f'FAMILY_NAME "Gothic Dot {name}"',
        f"PIXEL_SIZE {cell_h}",
        f"FONT_ASCENT {ascent}",
        f"FONT_DESCENT {cell_h - ascent}",
        "ENDPROPERTIES",
        f"CHARS {len(codepoints)}",
    ]
    missing = []
    for cp in sorted(codepoints):
        char = chr(cp)
        if cp in main["cmap"]:
            font = main_font
        elif fallback and cp in fallback["cmap"]:
            font = fallback_font
        else:
            missing.append(cp)
            continue
        cell_w = cell_h if is_full_width(cp) else cell_h // 2
        rows = render_glyph(char, font, cell_w, cell_h, baseline)
        if (not any(rows) and fallback_font is not None
                and font is main_font and cp in fallback["cmap"]
                and cp not in (0x20, 0xA0, 0xAD, 0x2028, 0x2029, 0x3000)):
            # BIZ UDGothic maps a few code points (U+203E) to an
            # empty glyph; draw those from the fallback face.
            rows = render_glyph(char, fallback_font, cell_w, cell_h,
                                baseline)
        hex_digits = (cell_w + 7) // 8 * 2
        lines += [
            f"STARTCHAR U+{cp:04X}",
            f"ENCODING {cp}",
            f"DWIDTH {cell_w} 0",
            f"BBX {cell_w} {cell_h} 0 {ascent - cell_h}",
            "BITMAP",
        ]
        lines += [f"{bits << (hex_digits * 4 - cell_w):0{hex_digits}X}"
                  for bits in rows]
        lines.append("ENDCHAR")
    lines.append("ENDFONT")
    # CHARS must count what was actually written.
    written = len(codepoints) - len(missing)
    lines = [f"CHARS {written}" if line.startswith("CHARS ") else line
             for line in lines]
    Path(path).write_text("\n".join(lines) + "\n")
    print(f"{path}: {written} glyphs, missing {[hex(c) for c in missing]}")


def load(path):
    return {"path": path, "cmap": TTFont(path).getBestCmap()}


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    main_font = load(sys.argv[1])
    fallback = load(sys.argv[2]) if len(sys.argv) > 2 else None
    out = Path(__file__).resolve().parent.parent / "assets" / "fonts"
    if not out.is_dir():
        out = Path.cwd()

    jis = jis_x0208()
    repertoire_a = (jis | set(range(0x20, 0x7F))
                    | set(range(0xA0, 0x100)) | EXTRA_A) - EXCLUDE
    # The former Font B was keyed by JIS codes converted through
    # EUC-JP, so it carries U+2212/U+301C where Font A has the
    # fullwidth forms; keep that repertoire as-is.
    repertoire_b = (jis | set(range(0x20, 0x7F))
                    | set(range(0xE0, 0x100))
                    | set(range(0xFF61, 0xFFA0)))

    # Font A: 24px in a 24-dot cell, baseline raised 1 dot so
    # descenders (g, y, p) stay inside the cell.
    write_bdf(out / "gothic-dot24.bdf", "24", repertoire_a,
              cell_h=24, font_size=24, baseline=21, ascent=22,
              main=main_font, fallback=fallback)
    # Font B: 15px in a 16-dot cell; 16px ink is 17 dots tall and
    # would clip at the top and bottom of the cell.
    write_bdf(out / "gothic-dot16.bdf", "16", repertoire_b,
              cell_h=16, font_size=15, baseline=13, ascent=14,
              main=main_font, fallback=fallback)


if __name__ == "__main__":
    main()
