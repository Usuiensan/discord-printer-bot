# Dot fonts

Bitmap fonts used by the dot-accurate preview (`src/dotFont.js`), sized
to match the Epson TM-T70II built-in fonts:

- Font A (normal): ANK 12x24, kanji 24x24 — `gothic-dot24.bdf`
- Font B (small): ANK 8x16, kanji 16x16 — `gothic-dot16.bdf`

Both are BIZ UDGothic — the same gothic face the raster print path
uses — rasterized into the printer's dot cells ahead of time, so the
preview is gothic like the printed output instead of the mincho
bitmap fonts bundled before. The repertoire matches those former
fonts: JIS X 0208 plus ASCII and Latin-1 (Font A) / half-width
katakana (Font B), keyed by Unicode code point.

Regenerate with `tools/generate-dot-fonts.py` (needs Pillow and
fontTools):

```
python3 tools/generate-dot-fonts.py /path/to/BIZUDGothic-Regular.ttf /path/to/DejaVuSans.ttf
```

The second font covers the few punctuation code points BIZ UDGothic
lacks or maps to an empty glyph (e.g. U+2017, U+203E).

BIZ UDGothic is Copyright 2022 The BIZ UDGothic Project Authors and
licensed under the SIL Open Font License 1.1; see `OFL.txt`. These
derived bitmap fonts are distributed under the same license.
