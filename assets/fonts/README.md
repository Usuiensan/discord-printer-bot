# Dot fonts

Bitmap fonts used by the dot-accurate preview (`src/dotFont.js`), sized
to match the Epson TM-T70II built-in fonts:

- Font A (normal): ANK 12x24, kanji 24x24
- Font B (small): ANK 8x16, kanji 16x16

## Font A: `efont-b24.bdf`

Efont Biwidth 24 (full-width 24x24, half-width 12x24, ISO10646),
subsetted to the printer's repertoire (JIS X 0208 + Latin-1 + general
punctuation). From the /efont/ project (public domain).
Source: Debian package `xfonts-efont-unicode`.

## Font B: Shinonome

- `shnmk16.bdf` — Shinonome Gothic 16 (full-width, JIS X 0208)
- `shnm8x16.bdf` — Shinonome Gothic 8x16 (half-width, JIS X 0201)

Shinonome Font (東雲フォント), originally by Yasuyuki Furukawa and
maintained by /efont/. License: public domain.
Source: http://openlab.ring.gr.jp/efont/shinonome/
