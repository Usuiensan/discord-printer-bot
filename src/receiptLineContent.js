import receiptline from 'receiptline';
import sharp from 'sharp';
import { existsSync } from 'node:fs';
import { renderVerticallyCenteredRaster } from './rasterText.js';
import { isEquivalentPrinterReplacement, normalizePrinterTextDetailed } from './escpos.js';
import { findMalformedRawEscposPatterns } from './rawEscpos.js';

const { commands } = receiptline;
const drawingMethods = [
  'area', 'align', 'absolute', 'relative', 'hr', 'vr', 'vrstart', 'vrstop', 'vrhr',
  'vrlf', 'cut', 'ul', 'em', 'iv', 'wh', 'normal', 'text', 'lf', 'command', 'image', 'qrcode', 'barcode'
];

export function extractReceiptLineMessage(content, prefix = '!') {
  const text = String(content ?? '').trimStart();
  if (!text.startsWith(prefix)) return null;
  const match = text.slice(prefix.length).match(/^(?:receiptline|rl)\b[ \t]*(?:\r\n|[\r\n])?([\s\S]*)$/i);
  if (!match) return null;
  const fenced = match[1].match(/^```(?:receiptline|rl)?[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/i);
  return fenced ? fenced[1] : match[1];
}

// Canonicalize single-column properties before passing them to the reference parser.
function propertyLine(line, cpl) {
  const match = line.match(/^([ \t]*\|?[ \t]*)\{((?:\\.|[^\\{}|])*)\}([ \t]*\|?[ \t]*)$/);
  if (!match) return line;
  const members = new Map();
  const aliases = { i: 'image', o: 'option', c: 'code', x: 'command', w: 'width' };
  for (const member of match[2].match(/(?:\\.|[^;\\])+/g) ?? []) {
    const pair = member.trim().match(/^([A-Za-z_]\w*)[ \t]*:[ \t]*(.+)$/);
    if (!pair) continue;
    const key = Object.hasOwn(aliases, pair[1]) ? aliases[pair[1]] : pair[1];
    let value = pair[2];
    if (key === 'width' || key === 'option') {
      const tokens = value.replace(/\\x([\da-f]{2})|\\./gi, (_, hex) => hex ? String.fromCharCode(parseInt(hex, 16)) : '')
        .toLowerCase().split(/,|[ \t]+/);
      if (key === 'width') {
        // The reference parser reduces overflowing widths one cell at a time.
        value = tokens.map(t => /^\d+$/.test(t) ? Math.min(cpl, Number(t)) : ['*', 'auto'].includes(t) ? t : 0).join(',');
      } else {
        const hri = tokens.find(t => t === 'hri' || t === 'nohri');
        value = tokens.filter(t => /^[a-z0-9]+$/.test(t) && t !== 'hri' && t !== 'nohri')
          .map(t => t === 'qr' ? 'qrcode' : t).concat(hri ?? 'nohri').join(',');
      }
    }
    members.delete(key);
    members.set(key, value);
  }
  if (members.has('image')) members.delete('code');
  if (members.has('image') || members.has('code')) members.delete('command');
  return match[1] + '{' + Array.from(members, ([k, v]) => k + ':' + v).join(';') + '}' + match[3];
}

function layout(document, config, backend = {}) {
  const cpl = Math.max(1, Math.floor((config.printWidthDots ?? 384) / 12));
  const source = String(document).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
    .replace(/(\{[ \t]*(?:image|i)[ \t]*:[ \t]*)([a-zA-Z0-9+/=\s]+)(?=[;}])/g,
      (_, prefix, data) => prefix + data.replace(/\s/g, ''))
    .split('\n').map(line => propertyLine(line, cpl)).join('\n');
  const operations = [];
  const command = { ...commands.base, ...backend };
  for (const name of drawingMethods) {
    command[name] = (...args) => {
      operations.push([name, ...args]);
      return '';
    };
  }
  const settings = { cpl, encoding: 'cp932', cutting: false, spacing: false, margin: 0, marginRight: 0, gradient: true, gamma: 1.8, threshold: 128 };
  receiptline.transform(source, { ...settings, command });
  return { operations, settings };
}

export function compileDiscordReceiptLines(lines) {
  const extensions = [];
  const document = lines.map(line => {
    // Keep device directives, Discord markers and text that ReceiptLine would normalize.
    if (!line || /^\s*!|[\x00-\x1f\x7f]/.test(line) || line !== line.normalize()) {
      return '{command:' + (extensions.push(line) - 1) + '}';
    }
    return line.replace(/[\\{}|~_"`^=\- ]/g, char => '\\x' + char.charCodeAt(0).toString(16));
  }).join('\n');
  const { operations } = layout(document, {}, {
    arrayFrom: text => text ? [text] : [],
    // The Discord backend retains the existing wrapping, measured in printer columns.
    measureText: () => 1
  });
  let line = '';
  const compiled = [];
  for (const [name, value] of operations) {
    if (name === 'text') line += value;
    if (name === 'lf') {
      compiled.push(line);
      line = '';
    }
    if (name === 'command') compiled.push(extensions[Number(value)]);
  }
  return compiled;
}

export function renderReceiptLinePreview(document, config = {}) {
  const { operations, settings } = layout(document, config);
  const backend = {
    ...commands.text,
    image: () => '[ReceiptLine画像]\n',
    barcode: s => '[' + s.type.toUpperCase() + ': ' + s.data + ']\n',
    qrcode: s => '[QRCODE: ' + s.data + ']\n',
    cut: () => '[CUT]\n'
  };
  backend.open(settings);
  const text = operations.map(([name, ...args]) => backend[name](...args)).join('');
  const lines = text ? text.slice(0, -1).split('\n') : ['[ReceiptLine: 空の文書]'];
  return lines.map(text => ({ text: /^ *$/.test(text) ? '' : text }));
}

async function prepareLayout(document, config, warnings = []) {
  const result = layout(document, config);
  let width = result.settings.cpl;
  const operations = [];
  for (const op of result.operations) {
    if (op[0] === 'area') width = op[2];
    if (op[0] !== 'image') {
      operations.push(op);
      continue;
    }
    try {
      const data = Buffer.from(op[1], 'base64');
      if (!data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw new Error('PNG を指定してください');
      const png = await sharp(data).resize({ width: Math.max(1, width * 12), withoutEnlargement: true }).png().toBuffer();
      operations.push(['image', png]);
    } catch (error) {
      warnings.push(`ReceiptLine 画像エラー: ${error.message}`);
      operations.push(['text', '[PNG error]', 'cp932'], ['lf']);
    }
  }
  return { ...result, operations };
}

const RECEIPTLINE_FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/morisawa-bizud-gothic/BIZUDGothic-Regular.ttf',
  '/usr/share/fonts/opentype/morisawa-bizud-gothic/BIZUDGothic-Regular.ttf',
  'C:/Windows/Fonts/BIZ-UDGothicR.ttc'
];

async function openSvg(settings, config) {
  const fontfile = [config.textImageFontPath, ...RECEIPTLINE_FONT_CANDIDATES]
    .find(candidate => candidate && existsSync(candidate));
  if (fontfile) {
    // Register the custom face with the font map used by sharp/librsvg.
    await sharp({ text: { text: 'A', fontfile } }).png().toBuffer();
  }
  const backend = { ...commands.svg };
  backend.open(settings);
  return backend;
}

function svgBuffer(backend, config) {
  const family = String(config.textImageFontFamily || 'BIZ UDGothic').replace(/[&"<>'\\]/g, '');
  const fallback = [family, 'BIZ UDGothic', 'Noto Sans Mono CJK JP', 'Noto Sans CJK JP', 'Microsoft YaHei', 'monospace']
    .filter((name, index, list) => name && list.indexOf(name) === index)
    .join(', ');
  const svg = backend.close().replace(/<style[^>]*>[\s\S]*?<\/style>/, '')
    .replace(/font-family="[^"]*"/, () => 'font-family="' + fallback + '"')
    .replace('xmlns="', 'xmlns:xlink="http://www.w3.org/1999/xlink" xmlns="')
    .replaceAll('<image href=', '<image xlink:href=');
  return Buffer.from(svg);
}

function embedPng(backend, png, left) {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  backend.svgContent += `<image href="data:image/png;base64,${png.toString('base64')}" x="${left}" y="${backend.svgHeight}" width="${width}" height="${height}"/>`;
  backend.svgHeight += height;
}

async function drawSvg(backend, name, args, config) {
  if (name === 'image') {
    const png = args[0];
    const left = backend.lineMargin * 12 + Math.floor((backend.lineWidth * 12 - png.readUInt32BE(16)) * backend.lineAlign / 2);
    embedPng(backend, png, left);
  } else if (name === 'text' && backend.textAttributes['text-decoration'] === 'underline') {
    // librsvg omits SVG text-decoration on individually positioned tspans.
    const x = backend.textPosition * 12;
    backend.text(...args);
    const width = backend.textPosition * 12 - x;
    backend.textElement += `<rect x="${x}" y="-1" width="${width}" height="1"/>`;
  } else if (name === 'lf' && backend.textElement && !backend.hasRules) {
    const scale = backend.lineHeight;
    const fontSize = (config.textImageFontSizeDots ?? 24) * scale;
    const lineHeight = ((config.textImageLineHeightDots ?? 24) + (config.textImageLineGapDots ?? 0)) * scale;
    const png = await renderVerticallyCenteredRaster({
      width: backend.svgWidth, lineHeight, fontSize, threshold: config.textImageThreshold ?? 170,
      buildSvg(height, baseline) {
        const row = { ...backend, svgHeight: height, svgContent:
          `<rect width="100%" height="100%" fill="white"/><g transform="translate(${backend.lineMargin * 12},${baseline})">${backend.textElement}</g>` };
        return Buffer.from(svgBuffer(row, config).toString().replace('dominant-baseline="text-after-edge"', 'dominant-baseline="alphabetic"')
          .replace('font-size="24"', `font-size="${fontSize / scale}"`));
      }
    });
    embedPng(backend, png, 0);
    backend.lineHeight = 1;
    backend.textElement = '';
    backend.textPosition = 0;
  } else {
    backend[name](...args);
  }
  if (name === 'vr') backend.hasRules = true;
  if (name === 'lf') backend.hasRules = false;
}

async function svgPng(backend, config) {
  const extra = Math.max(0, (config.printWidthDots ?? 384) - backend.svgWidth);
  const image = sharp(svgBuffer(backend, config)).flatten({ background: 'white' });
  if (extra) image.extend({ top: 0, bottom: 0, left: 0, right: extra, background: 'white' });
  return image.png().toBuffer();
}

export async function renderReceiptLinePreviewPng(document, config = {}) {
  const { operations, settings } = await prepareLayout(document, config);
  const backend = await openSvg(settings, config);
  for (const [name, ...args] of operations) {
    await drawSvg(backend, name, args, config);
  }
  backend.svgHeight = Math.max(1, backend.svgHeight);
  return svgPng(backend, config);
}

const ROW_TERMINATORS = new Set(['lf', 'vrlf', 'cut', 'command', 'image', 'qrcode', 'barcode']);
const BLOCK_TERMINATORS = new Set(['cut', 'command', 'image', 'qrcode', 'barcode']);

function splitOperationRows(operations) {
  const rows = [];
  let current = [];
  for (const op of operations) {
    current.push(op);
    if (ROW_TERMINATORS.has(op[0])) {
      rows.push(current);
      current = [];
    }
  }
  if (current.length > 0) rows.push(current);
  return rows;
}

function hasUnsupportedPrinterChars(text) {
  return normalizePrinterTextDetailed(text).replacements
    .some(item => !isEquivalentPrinterReplacement(item));
}

export async function appendReceiptLine(printer, document, config = {}, warnings = [], options = {}) {
  const { operations, settings } = await prepareLayout(document, config, warnings);
  const mode = config.textRenderMode || 'auto';
  const epsonBackend = { ...commands.epson };
  let nativeOpened = false;
  let svgBackend = null;
  let warnedRaster = false;
  const currentArea = { left: 0, width: settings.cpl, right: 0 };
  let currentAlign = 0;

  function ensureNativeOpen() {
    if (nativeOpened) return;
    nativeOpened = true;
    const openBytes = epsonBackend.open(settings);
    if (printer.rotate180) {
      printer.font('a').charSpacing(0).lineSpacing(settings.spacing ? 'default' : 0);
    } else if (openBytes) {
      printer.raw(Buffer.from(openBytes, 'latin1'));
    }
  }

  async function ensureSvg() {
    if (!svgBackend) svgBackend = await openSvg(settings, config);
    return svgBackend;
  }

  async function flushRaster() {
    if (!svgBackend || !svgBackend.svgHeight) return;
    const png = await svgPng(svgBackend, config);
    printer.leftMargin(0).printAreaWidth(printer.widthDots);
    await printer.image(png, { dither: 'threshold', threshold: config.textImageThreshold ?? 170, align: 'left' });
    options.textPrintImages?.push(png);
    svgBackend.svgContent = '';
    svgBackend.svgHeight = 0;
  }

  const commandBudget = options.commandBudget ?? { used: 0 };
  for (const row of splitOperationRows(operations)) {
    const terminator = row.at(-1)?.[0];

    if (BLOCK_TERMINATORS.has(terminator)) {
      for (const [name, ...args] of row) {
        if (name === 'area') {
          currentArea.left = args[0];
          currentArea.width = args[1];
          currentArea.right = args[2];
          epsonBackend.area(...args);
        } else if (name === 'align') {
          currentAlign = args[0];
          epsonBackend.align(...args);
        } else if (name === 'cut') {
          await flushRaster();
          printer.cutWithFeed(config.cutMode ?? 'partial', config.cutFeedLines ?? 3);
        } else if (name === 'command') {
          if (!options.allowCommand) continue;
          const bytes = Buffer.from(args[0], 'latin1');
          commandBudget.used += bytes.length;
          if (commandBudget.used > (config.rawEscposMaxBytes ?? 4096)) {
            throw new Error('ReceiptLine command の上限は ' + (config.rawEscposMaxBytes ?? 4096) + ' bytes です');
          }
          const malformed = findMalformedRawEscposPatterns(bytes);
          if (malformed.length > 0) throw new Error(`不正なReceiptLine commandを拒否しました: ${malformed.join(', ')}`);
          await flushRaster();
          printer.leftMargin(currentArea.left * 12).printAreaWidth(currentArea.width * 12);
          printer.align(['left', 'center', 'right'][currentAlign]);
          printer.raw(bytes);
          printer.leftMargin(0).printAreaWidth(printer.widthDots).align('left');
        } else if (name === 'qrcode') {
          await flushRaster();
          const symbol = args[0];
          const marginCols = printer.rotate180 ? currentArea.right : currentArea.left;
          const alignIndex = printer.rotate180 ? 2 - currentAlign : currentAlign;
          printer.leftMargin(marginCols * 12).printAreaWidth(currentArea.width * 12);
          printer.qrCode(symbol.data, {
            moduleSize: symbol.cell,
            errorCorrection: symbol.level,
            align: ['left', 'center', 'right'][alignIndex]
          });
          printer.leftMargin(0).printAreaWidth(printer.widthDots);
        } else if (name === 'image') {
          await flushRaster();
          const marginCols = printer.rotate180 ? currentArea.right : currentArea.left;
          const alignIndex = printer.rotate180 ? 2 - currentAlign : currentAlign;
          printer.leftMargin(marginCols * 12).printAreaWidth(currentArea.width * 12);
          await printer.image(args[0], {
            maxWidth: Math.max(1, currentArea.width * 12),
            dither: config.imageDitherMode,
            align: ['left', 'center', 'right'][alignIndex]
          });
          printer.leftMargin(0).printAreaWidth(printer.widthDots);
        } else if (name === 'barcode') {
          await flushRaster();
          ensureNativeOpen();
          printer.leftMargin(currentArea.left * 12).printAreaWidth(currentArea.width * 12);
          printer.align(['left', 'center', 'right'][currentAlign]);
          const bytes = epsonBackend.barcode(...args);
          if (bytes) printer.raw(Buffer.from(bytes, 'latin1'));
          if (printer.rotate180) printer.feed(1);
          printer.leftMargin(0).printAreaWidth(printer.widthDots);
        }
      }
      continue;
    }

    const rowText = row.filter(([name]) => name === 'text').map(([, value]) => value).join('');
    const rowRaster = mode === 'image' || (mode !== 'text' && hasUnsupportedPrinterChars(rowText));

    if (rowRaster) {
      if (mode !== 'image' && !warnedRaster) {
        warnings.push('プリンタ文字コード外の文字を画像として印刷しました');
        warnedRaster = true;
      }
      const svg = await ensureSvg();
      for (const [name, ...args] of row) {
        if (name === 'area') {
          currentArea.left = args[0];
          currentArea.width = args[1];
          currentArea.right = args[2];
        } else if (name === 'align') {
          currentAlign = args[0];
        }
        await drawSvg(svg, name, args, config);
      }
      continue;
    }

    await flushRaster();
    ensureNativeOpen();
    for (const [name, ...args] of row) {
      if (name === 'area') {
        currentArea.left = args[0];
        currentArea.width = args[1];
        currentArea.right = args[2];
        const bytes = epsonBackend.area(...args);
        if (printer.rotate180) {
          printer.leftMargin((settings.margin + args[0]) * 12).printAreaWidth(args[1] * 12);
        } else if (bytes) {
          printer.raw(Buffer.from(bytes, 'latin1'));
        }
      } else if (name === 'align') {
        currentAlign = args[0];
        const bytes = epsonBackend.align(...args);
        if (printer.rotate180) {
          printer.align(['left', 'center', 'right'][args[0]]);
        } else if (bytes) {
          printer.raw(Buffer.from(bytes, 'latin1'));
        }
      } else if (name === 'text') {
        const value = mode === 'text' ? normalizePrinterTextDetailed(args[0]).text : args[0];
        const bytes = epsonBackend.text(value, args[1]);
        if (bytes) printer.raw(Buffer.from(bytes, 'latin1'));
      } else if (name === 'lf') {
        if (printer.rotate180) {
          printer.feed(1);
        } else {
          printer.raw(Buffer.from(epsonBackend.lf(), 'latin1'));
        }
      } else if (name === 'vrlf') {
        if (printer.rotate180) {
          printer.lineSpacing(args[0] === false && settings.spacing ? 'default' : 0);
          printer.feed(1);
        } else {
          printer.raw(Buffer.from(epsonBackend.vrlf(...args), 'latin1'));
        }
      } else {
        const bytes = epsonBackend[name](...args);
        if (bytes) printer.raw(Buffer.from(bytes, 'latin1'));
      }
    }
  }
  await flushRaster();
}
