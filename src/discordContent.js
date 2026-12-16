import emojiRegex from 'emoji-regex';
import iconv from 'iconv-lite';
import sharp from 'sharp';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { EscPosBuilder, isEquivalentPrinterReplacement, normalizePrinterTextDetailed } from './escpos.js';
import { appendReceiptLine, compileDiscordReceiptLines, extractReceiptLineMessage, renderReceiptLinePreview, renderReceiptLinePreviewPng } from './receiptLineContent.js';
import { appendSymbolItems, extractSymbolMessageCommands, formatSymbolPreviewLines, SYMBOL_MARKER_RE, SYMBOL_MARKERS_RE } from './symbolContent.js';
import { renderVerticallyCenteredRaster } from './rasterText.js';
import { renderDotPreviewPng } from './dotPreview.js';
import { wrapUnicodeText } from './textLayout.js';

const CUSTOM_EMOJI_RE = /<a?:([a-zA-Z0-9_]+):(\d+)>/g;
const IMAGE_EXT_RE = /\.(apng|avif|gif|jpe?g|png|webp)(\?.*)?$/i;
const TEXT_EXT_RE = /\.(txt|text|md|markdown|csv|tsv|json|jsonl|log|ini|conf|cfg|yaml|yml|xml|html?|css|js|mjs|cjs|ts|tsx|jsx|ps1|bat|cmd|sh|py|rb|php|java|c|h|cpp|hpp|cs|rs|go|sql)(\?.*)?$/i;
const URL_RE = /\bhttps?:\/\/[^\s<>()\[\]{}"']+/gi;
const TEXT_FALLBACK_EMOJI = new Set([0x203c, 0x2049]);
const INLINE_IMAGE_MARKER_RE = /^\u0000INLINEIMAGE:([^:\u0000]+):([^\u0000]*)\u0000$/;
const INLINE_IMAGE_MARKERS_RE = /\u0000INLINEIMAGE:[^\u0000]*\u0000/g;
const TEMPLATE_INCREMENT_RE = /\{\{increment:(\d+)\}\}/gi;
const TEMPLATE_COPY_LIMIT = 100;

function receiptBlockBoundary(line, prefix) {
  const command = line.trim().toLowerCase();
  if (command === prefix + 'begin-rl') return 'begin';
  if (command === prefix + 'end-rl') return 'end';
  return null;
}

function extractReceiptLineBlocks(content, prefix = '!') {
  const blocks = new Map();
  const lines = [];
  let document;
  for (const line of content.split('\n')) {
    const boundary = receiptBlockBoundary(line, prefix);
    if (boundary === 'begin' && !document) {
      document = [];
    } else if (boundary === 'end' && document) {
      const marker = 'RECEIPT-BLOCK-' + randomUUID();
      blocks.set(marker, extractReceiptLineMessage(prefix + 'rl\n' + document.join('\n'), prefix));
      lines.push(marker);
      document = undefined;
    } else {
      (document ?? lines).push(line);
    }
  }
  if (document) throw new Error(`ReceiptLineブロックを ${prefix}end-rl で閉じてください`);
  return { blocks, content: lines.join('\n') };
}

export function parsePrintTemplateOptions(content, prefix = '!') {
  const escapedPrefix = escapeRegex(String(prefix || '!'));
  const noHeaderRe = new RegExp(`^\\s*${escapedPrefix}(?:noheader|header\\s+off)\\s*$`, 'i');
  const copiesRe = new RegExp(`^\\s*${escapedPrefix}(?:copies|repeat)\\s+(\\d+)\\s*$`, 'i');
  let omitHeader = false;
  let copies = 1;
  const lines = [];

  const input = String(content ?? '').replace(/\r\n?/g, '\n').split('\n');
  let receiptBody = false;
  let inReceiptBlock = false;
  for (const [index, line] of input.entries()) {
    const boundary = receiptBlockBoundary(line, prefix);
    if (boundary === 'begin' || inReceiptBlock) {
      inReceiptBlock = boundary !== 'end';
      lines.push(line);
      continue;
    }
    if (extractReceiptLineMessage(line, prefix) != null && lines.every(previous => !previous.trim())) {
      receiptBody = true;
      lines.push(...input.slice(index));
      break;
    }
    if (noHeaderRe.test(line)) {
      omitHeader = true;
      continue;
    }
    const copiesMatch = line.match(copiesRe);
    if (copiesMatch) {
      copies = parseTemplateCopies(copiesMatch[1]);
      continue;
    }
    lines.push(line);
  }

  const joined = lines.join('\n');
  const cleaned = receiptBody ? joined.trimStart() : joined.replace(/^\n+|\n+$/g, '');
  validateTemplateIncrementTokens(cleaned, copies);
  return { content: cleaned, copies, omitHeader };
}

export function renderPrintTemplateCopy(content, copyIndex = 0) {
  if (!Number.isInteger(copyIndex) || copyIndex < 0) {
    throw new Error('テンプレートの印刷番号が不正です');
  }
  return String(content ?? '').replace(TEMPLATE_INCREMENT_RE, (_match, seedText) => {
    const value = Number(seedText) + copyIndex;
    if (!Number.isSafeInteger(value) || String(value).length > seedText.length) {
      throw new Error(`{{increment:${seedText}}} は${copyIndex + 1}枚目で桁あふれします`);
    }
    return String(value).padStart(seedText.length, '0');
  });
}

function parseTemplateCopies(value) {
  const copies = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(copies) || copies < 1 || copies > TEMPLATE_COPY_LIMIT) {
    throw new Error(`!copies は1～${TEMPLATE_COPY_LIMIT}枚で指定してください`);
  }
  return copies;
}

function validateTemplateIncrementTokens(content, copies) {
  for (const match of String(content).matchAll(TEMPLATE_INCREMENT_RE)) {
    const seedText = match[1];
    const seed = Number(seedText);
    if (!Number.isSafeInteger(seed)) {
      throw new Error(`{{increment:${seedText}}} の開始番号が大きすぎます`);
    }
    if (String(seed + copies - 1).length > seedText.length) {
      throw new Error(`{{increment:${seedText}}} は${copies}枚の印刷で桁あふれします`);
    }
  }
}

export async function buildPrintJob(message, config, options = {}) {
  const templateOptions = parsePrintTemplateOptions(message.content ?? '', config.messageCommandPrefix);
  const printableMessage = {
    ...message,
    content: renderPrintTemplateCopy(templateOptions.content, options.copyIndex ?? 0)
  };
  const noteCommand = parseNoteMessageCommand(printableMessage.content, config.messageCommandPrefix);
  if (noteCommand) {
    return buildNotePrintJob(noteCommand, config, options);
  }

  const printer = new EscPosBuilder({ widthDots: config.printWidthDots, rotate180: config.printRotate180 });
  const warnings = [];
  const textPrintImages = [];

  if (!templateOptions.omitHeader && options.omitHeader !== true) {
    await appendDiscordHeader(printer, printableMessage, config, {
      printHeader: options.printHeader,
      printNumber: options.printNumber,
      warnings
    });
  }

  const receiptLineDocument = extractReceiptLineMessage(printableMessage.content ?? '', config.messageCommandPrefix);
  const receiptLineOptions = {
    textPrintImages,
    commandBudget: { used: 0 },
    allowCommand: !options.preview && config.rawEscposAdminUserIds?.includes(message.author?.id)
      && config.rawEscposAdminUserIds.includes(options.requesterId ?? message.author?.id)
  };
  if (receiptLineDocument != null) {
    await appendReceiptLine(printer, receiptLineDocument, config, warnings, receiptLineOptions);
    if (options.omitCut !== true) printer.cut(config.cutMode);
    return {
      bytes: printer.build(),
      warnings,
      printImages: await composeTextPrintImages(textPrintImages, config.printWidthDots),
    };
  }

  const { blocks, content } = extractReceiptLineBlocks(printableMessage.content, config.messageCommandPrefix);
  const symbolExtraction = extractSymbolMessageCommands(content, config.messageCommandPrefix, blocks);
  const contentMessage = { ...printableMessage, content: symbolExtraction.commands.length ? symbolExtraction.markedText : content };
  const { text, imageItems, urls } = await extractMessageContent(contentMessage, config);
  const unsupportedChars = await collectJobUnsupportedCharacters(contentMessage, text, imageItems, config);
  const jobConfig = imageModeConfig(config, unsupportedChars);
  if (unsupportedChars.length > 0) warnings.push(imageModeWarning(unsupportedChars));
  else if (imageItems.some((item) => item.source === 'emoji_inline') || valuesOf(message.stickers).length > 0) {
    warnings.push(imageModeWarning([]));
  }
  const imageState = createInlineImageState();

  await printTextBlock(printer, text, warnings, {
    config: jobConfig,
    prefix: config.messageCommandPrefix,
    imageItems,
    imageState,
    textPrintImages,
    receiptLineBlocks: blocks,
    receiptLineConfig: config,
    receiptLineOptions,
    preview: options.preview,
    symbolCommands: symbolExtraction.commands
  });

  if (config.printUrlQr && urls.length > 0) {
    for (const url of urls) {
      printer.qrCode(url, {
        moduleSize: config.qrModuleSize,
        errorCorrection: config.qrErrorCorrection,
      });
    }
  }

  await printImageItems(printer, remainingImageItems(imageItems, imageState), jobConfig, warnings, { textPrintImages });
  await printStickers(printer, message, jobConfig, warnings, textPrintImages);
  await printForwardedSnapshots(printer, message, jobConfig, warnings, textPrintImages);

  if (!(await hasPrintableMessageContent(contentMessage, config)) && symbolExtraction.commands.length === 0) {
    printTextLine(printer, '[印刷できる本文がありません]', warnings);
  }

  if (options.omitCut !== true) printer.cut(config.cutMode);

  return {
    bytes: printer.build(),
    warnings,
    printImages: await composeTextPrintImages(textPrintImages, config.printWidthDots),
  };
}

export function parseNoteMessageCommand(content, prefix = '!') {
  const escapedPrefix = escapeRegex(String(prefix || '!'));
  const pattern = new RegExp(
    `^${escapedPrefix}(note90|note)\\s+(\\d+)(?:[ \\t]*\\r?\\n|[ \\t]+)([\\s\\S]+)$`,
    'i'
  );
  const match = String(content ?? '').trimStart().match(pattern);
  if (!match) return null;

  const widthDots = Number.parseInt(match[2], 10);
  if (!Number.isFinite(widthDots) || widthDots < 1 || widthDots > 4096) {
    throw new Error(`${prefix}${match[1]} の幅は1～4096dotsで指定してください`);
  }

  const text = match[3].replace(/\s+$/g, '');
  if (!text.trim()) {
    throw new Error(`${prefix}${match[1]} の次の行に印刷する文章を書いてください`);
  }

  return {
    rotate90: match[1].toLowerCase() === 'note90',
    widthDots,
    text
  };
}

async function buildNotePrintJob(noteCommand, config, options = {}) {
  const printer = new EscPosBuilder({ widthDots: config.printWidthDots, rotate180: config.printRotate180 });
  const printImages = [];
  const segments = splitNoteCutCommands(noteCommand.text);

  for (const segment of segments) {
    if (segment.text.trim()) {
      const images = await buildNoteRasterImages({ ...noteCommand, text: segment.text }, config);
      printImages.push(...images);
      for (const image of images) {
        await printer.image(image, {
          maxWidth: config.printWidthDots,
          dither: config.textImageDitherMode ?? 'threshold',
          threshold: config.textImageThreshold ?? 170
        });
      }
    }
    if (segment.cutMode) {
      printer.cutWithFeed(segment.cutMode, config.cutFeedLines ?? 3);
    }
  }
  if (options.omitCut !== true) printer.cut(config.cutMode);

  return {
    bytes: printer.build(),
    warnings: [],
    printImages,
    usesPrintNumber: false,
    updatesMergeState: false
  };
}

function splitNoteCutCommands(text) {
  const segments = [];
  let lines = [];
  for (const line of String(text ?? '').replace(/\r/g, '').split('\n')) {
    const match = line.trim().match(/^!cut(?:\s+(partial|partial3|full|none))?$/i);
    if (!match) {
      lines.push(line);
      continue;
    }
    segments.push({ text: lines.join('\n'), cutMode: (match[1] ?? 'partial').toLowerCase() });
    lines = [];
  }
  segments.push({ text: lines.join('\n'), cutMode: null });
  return segments;
}

export async function buildNoteRasterImages(noteCommand, config) {
  const printWidth = config.printWidthDots ?? 384;
  const contentWidth = noteCommand.rotate90
    ? noteCommand.widthDots
    : Math.min(noteCommand.widthDots, printWidth);
  const baseLineHeight = (config.textImageLineHeightDots ?? 24) + (config.textImageLineGapDots ?? 0);
  const printableText = notePrintableText(noteCommand.text, {
    preserveStyles: true,
    headingRuleColumns: Math.floor(printWidth / 12)
  });
  const layoutState = createLayoutState();
  const wrappedLines = [];
  for (const rawLine of printableText.split(/\r?\n/)) {
    const control = applyPreviewControlCommand(rawLine, layoutState);
    if (control.applied) continue;
    const styleTokens = parseDiscordStyleTokens(rawLine);
    const text = styleTokens.map((token) => token.text).join('');
    const charStyles = styleTokens.flatMap((token) => Array.from(token.text, () => ({
      bold: token.bold,
      underline: token.underline
    })));
    const lines = wrapUnicodeText(text, Math.max(1, Math.floor(contentWidth / Math.max(1, layoutState.sizeX ?? 1))), noteTextWidthDots);
    let offset = 0;
    for (const line of lines) {
      const length = Array.from(line).length;
      wrappedLines.push({
        text: line,
        charStyles: charStyles.slice(offset, offset + length),
        bold: layoutState.bold,
        underline: layoutState.underline,
        sizeX: layoutState.sizeX,
        sizeY: layoutState.sizeY,
        small: layoutState.small
      });
      offset += length;
    }
  }
  const lineImages = [];

  for (const item of wrappedLines) {
    const line = {
      ...previewLine(item.text, layoutState, item),
      raster: true,
      rasterFontSize: config.textImageFontSizeDots ?? 24,
      printWidthDots: contentWidth
    };
    lineImages.push(await renderRasterTextLineImage(line, config, contentWidth, baseLineHeight * Math.max(1, item.sizeY ?? 1), {
      verticalSafetyPadding: 2
    }));
  }

  if (!noteCommand.rotate90) {
    return [await combineRasterImages(lineImages, contentWidth)];
  }

  return rotateNoteLineGroups(lineImages, contentWidth, printWidth);
}

function notePrintableText(value, options = {}) {
  return formatDiscordMarkdownForPrint(value, { headingRuleColumns: options.headingRuleColumns })
    .replace(/\u0000HEADING\d+\u0000/g, '')
    .replace(/\u0000SMALL\u0000/g, '')
    .split(/\r?\n/)
    .map((line) => options.preserveStyles ? line : stripDiscordStyleMarkers(line))
    .join('\n');
}

function noteTextWidthDots(value) {
  return displayColumns(stripDiscordStyleMarkers(value)) * 12;
}

async function rotateNoteLineGroups(lineImages, logicalWidth, printWidth) {
  const groups = [];
  let current = [];
  let currentHeight = 0;

  for (const image of lineImages) {
    const metadata = await sharp(image).metadata();
    const height = metadata.height ?? 0;
    if (height > printWidth) {
      throw new Error(`1行の高さ${height}dotsが印字可能幅${printWidth}dotsを超えています`);
    }
    if (current.length > 0 && currentHeight + height > printWidth) {
      groups.push(current);
      current = [];
      currentHeight = 0;
    }
    current.push(image);
    currentHeight += height;
  }
  if (current.length > 0) groups.push(current);

  const rotated = [];
  for (const group of groups) {
    const logicalImage = await combineRasterImages(group, logicalWidth);
    rotated.push(await sharp(logicalImage).rotate(90, { background: '#ffffff' }).png().toBuffer());
  }
  return rotated;
}

function imageModeConfig(config, unsupportedChars) {
  if (unsupportedChars.length === 0 || config.textRenderMode === 'image') return config;
  return { ...config, textRenderMode: 'image' };
}

async function collectJobUnsupportedCharacters(message, primaryText, primaryImageItems, config) {
  const texts = [primaryText, ...primaryImageItems.map((item) => item.label ?? '')];
  for (const snapshot of valuesOf(message.messageSnapshots)) {
    const extracted = await extractMessageContent(snapshot, config);
    texts.push(extracted.text, ...extracted.imageItems.map((item) => item.label ?? ''));
  }
  return unsupportedPrinterCharacters(texts.join('\n'));
}

export function unsupportedPrinterCharacters(text) {
  const withoutInlineImages = String(text ?? '').replace(INLINE_IMAGE_MARKERS_RE, '').replace(SYMBOL_MARKERS_RE, '');
  return [...new Set(normalizePrinterTextDetailed(stripDiscordStyleMarkers(withoutInlineImages)).replacements
    .filter((item) => !isEquivalentPrinterReplacement(item))
    .map((item) => item.from))];
}

export function imageModeWarning(chars) {
  if (!chars?.length) return '画像印字モードで印刷しました';
  return `"${chars[0]}"この文字ほか${Math.max(0, chars.length - 1)}文字は出せないため画像印字モードで印刷しました`;
}

export async function buildMemberJoinPrintJob(member, config, options = {}) {
  const printer = new EscPosBuilder({ widthDots: config.printWidthDots, rotate180: config.printRotate180 });
  const warnings = [];
  const joinedAt = new Date();
  const headerMessage = {
    author: member.user,
    member,
    createdAt: joinedAt,
    createdTimestamp: joinedAt.getTime()
  };

  await appendDiscordHeader(printer, headerMessage, config, {
    printHeader: config.printHeader,
    printNumber: options.printNumber,
    warnings
  });

  printer.align('center');
  printer.bold(true);
  printer.size(2, 1);
  printTextLine(printer, 'WELCOME', warnings);
  printer.size(1, 1);
  printTextLine(printer, '新しいメンバーが参加しました', warnings);
  printer.bold(false);
  printer.align('left');
  printTextLine(printer, '-'.repeat(32), warnings);
  printTextLine(printer, `名前: ${member.displayName ?? member.user.globalName ?? member.user.username}`, warnings);
  printTextLine(printer, `ユーザーID: ${member.user.id}`, warnings);
  if (member.user.tag) printTextLine(printer, `タグ: ${member.user.tag}`, warnings);
  printTextLine(printer, '-'.repeat(32), warnings);
  printer.cut(config.cutMode);

  return {
    bytes: printer.build(),
    warnings
  };
}

export async function appendDiscordHeader(printer, message, config, options = {}) {
  const warnings = options.warnings ?? [];
  const printHeader = options.printHeader ?? config.printHeader;

  if (printHeader) {
    try {
      const headerImage = await buildAuthorHeaderImage(message, config, options.printNumber);
      await printer.image(headerImage, {
        maxWidth: config.printWidthDots,
        dither: config.imageDitherMode,
      });
    } catch (error) {
      console.error(`Failed to print author header for ${message.author.id}:`, error);
      warnings.push(`ヘッダー画像の印刷に失敗: ${error.message}`);
      printTextHeader(printer, message, warnings, options.printNumber);
    }
  } else if (config.printAuthorAvatar) {
    try {
      await printAuthorAvatar(printer, message, config);
    } catch (error) {
      console.error(`Failed to print author avatar for ${message.author.id}:`, error);
      warnings.push(`アイコン画像の印刷に失敗: ${error.message}`);
    }
  }

  return warnings;
}

export async function buildPreviewText(message, config) {
  const rows = await buildPreviewRows(message, config);
  return rows.flatMap(previewRowText).join('\n') || '[印刷できる本文がありません]';
}

function previewRowText(line) {
  if (!line.segments?.length) return [line.text];
  const left = line.segments.find((segment) => segment.align === 'left')?.text ?? '';
  const right = line.segments.find((segment) => segment.align === 'right')?.text ?? '';
  const baseColumns = Math.floor((line.printWidthDots ?? 416) / (line.small ? 8 : 12));
  const columns = Math.max(1, Math.floor(baseColumns / Math.max(1, line.sizeX ?? 1)));
  return formatReceiptRow(left, right, columns);
}

// Preview lines are derived from the exact ESC/POS byte stream the
// production print pipeline produces (see buildPreviewRows), so the
// preview follows production behavior by construction and cannot drift
// from it the way the former parallel preview implementation did.
export function interpretPrintBytes(bytes, config = {}) {
  const widthDots = config.printWidthDots ?? 384;
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? []);
  const freshState = () => ({
    align: 'left',
    bold: false,
    underline: false,
    small: false,
    invert: false,
    sizeX: 1,
    sizeY: 1,
    lineSpacingDots: 30 // ESC/POS default line spacing
  });
  let state = freshState();
  const lines = [];
  let runs = [];
  let run = null;
  let pendingXDots = null;
  let barcodeModuleWidth = 3;
  let barcodeHeightDots = 96;
  let barcodeHri = 'below';
  let qrModuleSize = config.qrModuleSize ?? 6;
  let qrErrorCorrection = config.qrErrorCorrection ?? 'M';
  let pdf417ModuleWidth = 3;
  let pdf417RowHeight = 8;
  let pdf417ErrorCorrection = 3;
  const storedSymbolData = new Map();

  const flushRun = () => {
    if (!run) return;
    if (run.bytes.length > 0) {
      // The printer's Japanese character set renders 0x5C as ¥, so the
      // preview shows the same glyph the paper will show.
      runs.push({ ...run, text: iconv.decode(Buffer.from(run.bytes), 'cp932').replaceAll('\\', '¥') });
    }
    run = null;
  };
  const startRun = () => {
    if (run) return;
    run = {
      bytes: [],
      bold: state.bold,
      underline: state.underline,
      invert: state.invert,
      small: state.small,
      sizeX: state.sizeX,
      sizeY: state.sizeY,
      xDots: pendingXDots
    };
    pendingXDots = null;
  };
  // Column capacity of the TM-T70II from the printable width: Font A
  // 12-dot half cells, Font B 8-dot half cells (416 dots -> 34 / 52).
  const columnsFor = (s) => Math.max(1, Math.floor(Math.floor(widthDots / (s.small ? 8 : 12)) / Math.max(1, s.sizeX)));
  const runColumns = (r) => displayColumns(r.text) * Math.max(1, r.sizeX);

  const endLine = (always) => {
    flushRun();
    if (runs.length === 0) {
      if (always) lines.push(previewLine('', state));
      return;
    }
    const buildPart = (partRuns) => {
      let text = '';
      const charStyles = [];
      let currentColumn = 0;
      for (const r of partRuns) {
        if (r.xDots != null) {
          const columnDots = widthDots / columnsFor(r);
          const startColumn = Math.round(r.xDots / columnDots);
          const pad = Math.max(0, startColumn - currentColumn);
          if (pad > 0) {
            text += ' '.repeat(pad);
            for (let p = 0; p < pad; p += 1) charStyles.push({ bold: false, underline: false, invert: false, small: r.small });
            currentColumn += pad;
          }
        }
        text += r.text;
        for (const _char of Array.from(r.text)) {
          charStyles.push({ bold: r.bold, underline: r.underline, invert: r.invert, small: r.small });
        }
        currentColumn += runColumns(r);
      }
      return { text, charStyles };
    };

    const first = runs[0];
    const lineState = {
      align: state.align,
      bold: false,
      underline: false,
      small: first.small,
      sizeX: first.sizeX,
      sizeY: first.sizeY,
      lineSpacingDots: state.lineSpacingDots
    };

    // A run positioned at the right edge (receipt rows) is kept as a
    // right-anchored segment so the image preview anchors it to the edge
    // instead of overflowing the padded text area.
    const lastRun = runs.at(-1);
    if (lastRun?.xDots != null && runs.length > 1) {
      const totalColumns = columnsFor(lastRun);
      const startColumn = Math.round(lastRun.xDots / (widthDots / totalColumns));
      if (startColumn + runColumns(lastRun) >= totalColumns) {
        const left = buildPart(runs.slice(0, -1));
        const right = buildPart([{ ...lastRun, xDots: null }]);
        lines.push(previewLine('', lineState, {
          segments: [
            { text: left.text, align: 'left', bold: false, underline: false, charStyles: left.charStyles },
            { text: right.text, align: 'right', bold: false, underline: false, charStyles: right.charStyles }
          ]
        }));
        runs = [];
        return;
      }
    }

    const whole = buildPart(runs);
    lines.push(previewLine(whole.text, lineState, { charStyles: whole.charStyles }));
    runs = [];
  };

  let absorbNextLf = false;
  const pushBlockLine = (label, block = null) => {
    endLine(false);
    lines.push(previewLine(label, { ...state, bold: false, underline: false }, block ? { block } : {}));
    // Symbols and images end with their own feed in the byte stream; that
    // feed is the block's line advance, not a blank document line.
    absorbNextLf = true;
  };

  let i = 0;
  while (i < data.length) {
    const b = data[i];
    if (b === 0x0a) {
      if (absorbNextLf && runs.length === 0 && !run) {
        absorbNextLf = false;
        i += 1;
        continue;
      }
      absorbNextLf = false;
      endLine(true);
      i += 1;
      continue;
    }
    if (b === 0x1b) {
      const cmd = data[i + 1];
      if (cmd === 0x40) {
        flushRun();
        state = freshState();
        i += 2;
      } else if (cmd === 0x61) {
        flushRun();
        state.align = ['left', 'center', 'right'][data[i + 2]] ?? 'left';
        i += 3;
      } else if (cmd === 0x45) {
        flushRun();
        state.bold = data[i + 2] !== 0;
        i += 3;
      } else if (cmd === 0x2d) {
        flushRun();
        state.underline = data[i + 2] !== 0;
        i += 3;
      } else if (cmd === 0x4d) {
        flushRun();
        state.small = data[i + 2] === 1;
        i += 3;
      } else if (cmd === 0x21) {
        // ESC !: print mode bitfield (see EscPosBuilder.printMode):
        // Font B 0x01, bold 0x08, double-height 0x10, double-width
        // 0x20, underline 0x80. The command sets all of them at once.
        flushRun();
        const n = data[i + 2] ?? 0;
        state.small = (n & 0x01) !== 0;
        state.bold = (n & 0x08) !== 0;
        state.sizeY = (n & 0x10) !== 0 ? 2 : 1;
        state.sizeX = (n & 0x20) !== 0 ? 2 : 1;
        state.underline = (n & 0x80) !== 0;
        i += 3;
      } else if (cmd === 0x33) {
        // ESC 3: set line spacing in dots. It takes effect at the next
        // line feed, which is exactly when endLine snapshots the state.
        state.lineSpacingDots = data[i + 2] ?? 30;
        i += 3;
      } else if (cmd === 0x32) {
        // ESC 2: default line spacing (2-byte command).
        state.lineSpacingDots = 30;
        i += 2;
      } else if (cmd === 0x24) {
        flushRun();
        pendingXDots = (data[i + 2] ?? 0) + (data[i + 3] ?? 0) * 256;
        i += 4;
      } else if (cmd === 0x44) {
        let j = i + 2;
        while (j < data.length && data[j] !== 0 && j - i <= 34) j += 1;
        i = j + 1;
      } else if (cmd === 0x69 || cmd === 0x6d) {
        // ESC i (partial) / ESC m (partial3): a cut is not the end of
        // the document. !cut cuts mid-document and printing continues
        // with the following lines. Both commands are two bytes.
        endLine(false);
        i += 2;
      } else if (cmd === 0x70) {
        // ESC p: drawer pulse, five bytes.
        i += 5;
      } else if (cmd === 0x5c) {
        // ESC \: relative print position, four bytes.
        i += 4;
      } else if (cmd === 0x28) {
        // ESC (: length-prefixed function commands (e.g. the buzzer).
        // Layout: ESC ( fn pL pH <pL + pH * 256 payload bytes>.
        const payloadLength = (data[i + 3] ?? 0) + (data[i + 4] ?? 0) * 256;
        i += 5 + payloadLength;
      } else if (cmd === undefined) {
        i += 1;
      } else {
        // ESC 3 / ESC R / ESC V / ESC { and any other 3-byte ESC command.
        i += 3;
      }
      continue;
    }
    if (b === 0x1c) {
      if (data[i + 1] === 0x28) {
        // FS ( fn pL pH <payload>: e.g. FS ( A 02 00 30 m (Kanji font selection)
        const payloadLength = (data[i + 3] ?? 0) + (data[i + 4] ?? 0) * 256;
        if (data[i + 2] === 0x41 && payloadLength >= 2 && data[i + 5] === 0x30) {
          flushRun();
          state.small = data[i + 6] === 1;
        }
        i += 5 + payloadLength;
      } else {
        // FS & is 2 bytes; FS C / FS - are 3 bytes.
        i += data[i + 1] === 0x26 ? 2 : 3;
      }
      continue;
    }
    if (b === 0x1d) {
      const cmd = data[i + 1];
      if (cmd === 0x21) {
        flushRun();
        const n = data[i + 2] ?? 0;
        state.sizeX = (n >> 4) + 1;
        state.sizeY = (n & 0x0f) + 1;
        i += 3;
      } else if (cmd === 0x42) {
        // GS B: white/black reverse printing. Only bit 0 matters.
        flushRun();
        state.invert = ((data[i + 2] ?? 0) & 0x01) !== 0;
        i += 3;
      } else if (cmd === 0x48) {
        barcodeHri = ['none', 'above', 'below', 'both'][data[i + 2] ?? 2] ?? 'below';
        i += 3;
      } else if (cmd === 0x77) {
        barcodeModuleWidth = data[i + 2] ?? 3;
        i += 3;
      } else if (cmd === 0x68) {
        barcodeHeightDots = data[i + 2] ?? 96;
        i += 3;
      } else if (cmd === 0x6b) {
        const m = data[i + 2] ?? 0;
        let symbolData;
        if (m >= 65) {
          const length = data[i + 3] ?? 0;
          symbolData = Buffer.from(data.subarray(i + 4, i + 4 + length));
          i += 4 + length;
        } else {
          let j = i + 3;
          while (j < data.length && data[j] !== 0) j += 1;
          symbolData = Buffer.from(data.subarray(i + 3, j));
          i = j + 1;
        }
        pushBlockLine(formatSymbolPreviewLines([{ type: 'barcode' }])[0], {
          kind: 'barcode',
          escposType: m,
          data: symbolData,
          moduleWidthDots: barcodeModuleWidth,
          heightDots: barcodeHeightDots,
          hri: barcodeHri
        });
      } else if (cmd === 0x76 && data[i + 2] === 0x30) {
        const mode = data[i + 3] ?? 0;
        const widthBytes = (data[i + 4] ?? 0) + (data[i + 5] ?? 0) * 256;
        const height = (data[i + 6] ?? 0) + (data[i + 7] ?? 0) * 256;
        const imageData = Buffer.from(data.subarray(i + 8, i + 8 + widthBytes * height));
        i += 8 + widthBytes * height;
        pushBlockLine('[画像]', {
          kind: 'image',
          mode,
          widthDots: widthBytes * 8,
          heightDots: height,
          data: imageData
        });
      } else if (cmd === 0x28) {
        const payloadLength = (data[i + 3] ?? 0) + (data[i + 4] ?? 0) * 256;
        const cn = data[i + 5];
        const fn = data[i + 6];
        const params = data.subarray(i + 7, i + 5 + payloadLength);
        i += 5 + payloadLength;
        if (cn === 0x31 && fn === 0x43) {
          qrModuleSize = params[0] ?? qrModuleSize;
        } else if (cn === 0x31 && fn === 0x45) {
          qrErrorCorrection = ['L', 'M', 'Q', 'H'][params[0] - 48] ?? qrErrorCorrection;
        } else if (cn === 0x30 && fn === 0x43) {
          pdf417ModuleWidth = params[0] ?? pdf417ModuleWidth;
        } else if (cn === 0x30 && fn === 0x44) {
          pdf417RowHeight = params[0] ?? pdf417RowHeight;
        } else if (cn === 0x30 && fn === 0x45) {
          pdf417ErrorCorrection = params[1] ?? pdf417ErrorCorrection;
        } else if (fn === 0x50) {
          storedSymbolData.set(cn, Buffer.from(params.subarray(1)));
        } else if (fn === 0x51) {
          if (cn === 0x31) {
            pushBlockLine(formatSymbolPreviewLines([{ type: 'qr' }])[0], {
              kind: 'qr',
              data: storedSymbolData.get(cn) ?? Buffer.alloc(0),
              moduleSize: qrModuleSize,
              errorCorrection: qrErrorCorrection
            });
          } else if (cn === 0x30) {
            pushBlockLine(formatSymbolPreviewLines([{ type: 'pdf417' }])[0], {
              kind: 'pdf417',
              data: storedSymbolData.get(cn) ?? Buffer.alloc(0),
              moduleWidthDots: pdf417ModuleWidth,
              rowHeightDots: pdf417RowHeight,
              errorCorrection: pdf417ErrorCorrection
            });
          } else {
            const type = cn === 0x32 ? 'maxicode'
              : cn === 0x34 ? 'composite'
              : 'barcode';
            pushBlockLine(formatSymbolPreviewLines([{ type }])[0], { kind: 'symbol', label: type });
          }
        }
      } else if (cmd === 0x56) {
        // GS V: cut. Function A (m only) totals three bytes, function
        // B (m = A-G / a-g, followed by n) totals four. A cut does not
        // end the document.
        endLine(false);
        const m = data[i + 2] ?? 0;
        i += (m >= 65 && m <= 71) || (m >= 97 && m <= 103) ? 4 : 3;
      } else if (cmd === 0x50 || cmd === 0x57 || cmd === 0x4c || cmd === 0x5c) {
        // GS P (motion units), GS W (print area width), GS L (left
        // margin) and GS \ (vertical relative position) each carry two
        // argument bytes: four bytes in total.
        i += 4;
      } else {
        // Any other 3-byte GS command.
        i += 3;
      }
      continue;
    }
    if (b >= 0x20 || b === 0x09) {
      startRun();
      run.bytes.push(b);
      i += 1;
      continue;
    }
    i += 1;
  }
  endLine(false);

  while (lines.length > 0 && lines.at(-1).text === '' && !lines.at(-1).segments) lines.pop();
  // Downstream row formatting (previewRowText) needs the width the
  // bytes were interpreted at, not a hard-coded fallback.
  for (const line of lines) line.printWidthDots = widthDots;
  return lines;
}

async function buildPreviewRows(message, config, format = 'text') {
  const previewContent = stripPreviewCommand(message.content ?? '', config.messageCommandPrefix);
  const templateOptions = parsePrintTemplateOptions(previewContent, config.messageCommandPrefix);
  const content = renderPrintTemplateCopy(templateOptions.content, 0);
  const receiptLineDocument = extractReceiptLineMessage(content, config.messageCommandPrefix);
  if (receiptLineDocument != null) {
    return renderReceiptLinePreview(receiptLineDocument, config);
  }

  // Run the production print pipeline itself and interpret the bytes it
  // produces. Rotation and the author header/avatar are presentation
  // transforms of the physical printout, so they are disabled here; the
  // document processing is identical to production.
  const job = await buildPrintJob(
    { ...message, content: previewContent },
    { ...config, printRotate180: false, printAuthorAvatar: false },
    { printHeader: false, omitCut: true, preview: format }
  );
  const lines = interpretPrintBytes(job.bytes, config);
  return lines.length > 0 ? lines : [previewLine('[印刷できる本文がありません]')];
}

export async function buildPreviewImage(message, config) {
  const previewContent = stripPreviewCommand(message.content ?? '', config.messageCommandPrefix);
  const noteCommand = parseNoteMessageCommand(previewContent, config.messageCommandPrefix);
  if (noteCommand) {
    const images = await buildNoteRasterImages(noteCommand, config);
    return stackImagesCentered(images, config.printWidthDots ?? 384);
  }

  const template = parsePrintTemplateOptions(previewContent, config.messageCommandPrefix);
  const receipt = extractReceiptLineMessage(renderPrintTemplateCopy(template.content, 0), config.messageCommandPrefix);
  if (receipt != null) return renderReceiptLinePreviewPng(receipt, config);

  const lines = await buildPreviewRows(message, config, 'image');
  try {
    // Dot-accurate preview: 1 pixel = 1 print dot.
    return await renderDotPreviewPng(lines, config);
  } catch {
    return buildSvgPreviewImage(lines, config);
  }
}

function buildSvgPreviewImage(lines, config) {
  const padding = 16;
  const baseLineHeight = 24;
  const width = config.printWidthDots ?? 384;
  const measuredLines = lines.map((line) => {
    return {
      ...line,
      fontSize: previewFontSize(line),
      lineHeight: Math.ceil(baseLineHeight * Math.max(1, line.sizeY ?? 1))
    };
  });
  const height = Math.max(80, padding * 2 + measuredLines.reduce((sum, line) => sum + line.lineHeight, 0));
  const font = resolveSvgFont(config);
  let y = padding;
  const tspans = measuredLines.flatMap((line) => {
    y += line.lineHeight;
    const baselineY = y - Math.max(4, Math.round(line.lineHeight * 0.25));
    return layoutPreviewTextElements(line, {
      width,
      padding,
      y: baselineY,
      fontFamily: font.family
    });
  }).join('\n');

  const svg = Buffer.from(`
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <style>
    ${font.css}
    text { font-family: ${font.cssFamily}; fill: #000; }
  </style>
  <rect width="100%" height="100%" fill="white"/>
  ${tspans}
</svg>`);

  return sharp(svg).png().toBuffer();
}

async function printTextBlock(printer, text, warnings, options = {}) {
  const printableText = formatDiscordMarkdownForPrint(text, {
    headingRuleColumns: Math.floor((printer.widthDots ?? 384) / 12)
  });
  if (!printableText.trim()) return;

  const rasterBatch = { images: [], artifacts: options.textPrintImages ?? [] };
  const blockOptions = { ...options, rasterBatch };
  const layoutState = createLayoutState(options.config ?? {});
  let previousLineWasSymbol = false;
  const rawLines = compileDiscordReceiptLines(printableText.trim().split(/\r?\n/));
  for (const rawLine of rawLines) {
    // Lines inside a >>> quote carry a '> ' prefix added by the markdown
    // formatter; position markers must still be recognized there, or the
    // raw marker leaks into the text and the symbol is never printed.
    const markerLine = rawLine.replace(/^> /, '');
    const receiptDocument = options.receiptLineBlocks?.get(markerLine.trim());
    if (receiptDocument != null) {
      previousLineWasSymbol = false;
      await flushRasterBatch(printer, rasterBatch, options.config);
      await printer.withPrintSettings(async () => {
        if (options.preview === 'image') {
          const png = await renderReceiptLinePreviewPng(receiptDocument, options.config);
          await printer.image(png, { dither: 'threshold', threshold: options.config.textImageThreshold ?? 170 });
        } else if (options.preview === 'text') {
          printer.align('left');
          for (const row of renderReceiptLinePreview(receiptDocument, options.config)) printer.line(row.text);
        } else {
          await appendReceiptLine(printer, receiptDocument, options.receiptLineConfig ?? options.config, warnings, options.receiptLineOptions);
        }
      });
      continue;
    }
    const symbolMatch = markerLine.trim().match(SYMBOL_MARKER_RE);
    if (symbolMatch) {
      await flushRasterBatch(printer, rasterBatch, options.config);
      const symbolCommand = options.symbolCommands?.[Number.parseInt(symbolMatch[1], 10)];
      if (symbolCommand) {
        // appendSymbolItems used to add a separating feed between
        // consecutive symbols; keep that spacing when printing in
        // place. The separator belongs only between two symbol lines
        // that are actually adjacent: any other line in between (text,
        // images, commands) already separates them on the paper.
        if (previousLineWasSymbol) printer.feed(1);
        previousLineWasSymbol = true;
        await appendSymbolItems(printer, [symbolCommand], options.config ?? {});
      }
      continue;
    }
    previousLineWasSymbol = false;
    if (INLINE_IMAGE_MARKER_RE.test(markerLine) || isInlineImageCommandLine(rawLine, options.prefix)) {
      await flushRasterBatch(printer, rasterBatch, options.config);
    }
    const inlineImageResult = await applyInlineImageMarker(printer, markerLine, warnings, {
      ...blockOptions,
      layoutState
    });
    if (inlineImageResult.applied) continue;

    const imageResult = await applyInlineImageCommand(printer, rawLine, warnings, blockOptions);
    if (imageResult.applied) continue;
    if (imageResult.error) {
      printTextLine(printer, `[画像コマンドエラー: ${imageResult.error}]`, warnings);
      warnings.push(`画像コマンドエラー: ${imageResult.error}`);
      continue;
    }

    const receiptResult = await applyReceiptLayoutCommand(printer, rawLine, warnings, layoutState, blockOptions);
    if (receiptResult.applied) continue;
    if (receiptResult.error) {
      printTextLine(printer, `[レシートコマンドエラー: ${receiptResult.error}]`, warnings);
      warnings.push(`レシートコマンドエラー: ${receiptResult.error}`);
      continue;
    }

    if (controlCommandRequiresRasterFlush(rawLine)) {
      await flushRasterBatch(printer, rasterBatch, options.config);
    }
    const controlResult = applyEscPosTextCommand(printer, rawLine, layoutState, options.config);
    if (controlResult.applied) continue;
    if (controlResult.error) {
      printTextLine(printer, `[ESC/POSコマンドエラー: ${controlResult.error}]`, warnings);
      warnings.push(`ESC/POSコマンドエラー: ${controlResult.error}`);
      continue;
    }

    let size = 1;
    let isSmall = false;
    let textToPrint = rawLine;

    const matchHeading = rawLine.match(/^\u0000HEADING(\d+)\u0000(.*)$/);
    const matchSmall = rawLine.match(/^\u0000SMALL\u0000(.*)$/);

    if (matchHeading) {
      const level = parseInt(matchHeading[1], 10);
      size = level === 1 ? 4 : 2;
      textToPrint = matchHeading[2];
    } else if (matchSmall) {
      isSmall = true;
      textToPrint = matchSmall[1];
    }

    const baseCols = Math.floor((printer.widthDots ?? 416) / (isSmall ? 8 : 12));
    // The wrap width must reflect the !size multiplier too: a line the bot
    // leaves unwrapped is wrapped by the printer hardware instead, and a
    // hardware-wrapped continuation inside one segment reads in reverse
    // order under rotate180.
    const maxCols = Math.floor(baseCols / (size * Math.max(1, layoutState.sizeX ?? 1)));

    if (size > 1) {
      printer.size(size, size);
    }
    if (isSmall) {
      printer.smallText(true);
    }
    for (const line of wrapText(textToPrint, maxCols)) {
      await printStyledTextLineWithFallback(printer, line, warnings, {
        ...blockOptions,
        layoutState: {
          ...layoutState,
          small: layoutState.small || isSmall,
          sizeX: Math.max(1, (layoutState.sizeX ?? 1) * size),
          sizeY: Math.max(1, (layoutState.sizeY ?? 1) * size)
        }
      });
    }
    if (size > 1) {
      printer.size(1, 1);
    }
    if (isSmall) {
      printer.smallText(false);
    }
  }
  await flushRasterBatch(printer, rasterBatch, options.config);
  printer.feed(1);
}

function isInlineImageCommandLine(line, prefix = '!') {
  return String(line).trimStart().toLowerCase().startsWith(`${prefix}img`);
}

function controlCommandRequiresRasterFlush(line) {
  const match = String(line).trim().match(/^!(?:escpos\s+)?([a-zA-Z][a-zA-Z0-9_-]*)/);
  if (!match) return false;
  return new Set([
    'feed', 'cr', 'tab', 'ht', 'feeddots', 'feed_dots', 'position', 'pos',
    'relative', 'rel', 'cut', 'drawer', 'pulse', 'buzzer', 'beep', 'page',
    'pagemode', 'page_mode'
  ]).has(normalizeCommandName(match[1]));
}

function applyEscPosTextCommand(printer, line, layoutState = createLayoutState(), config = {}) {
  const trimmed = line.trim();
  const match = trimmed.match(/^!(?:escpos\s+)?([a-zA-Z][a-zA-Z0-9_-]*)(?:\s+(.*))?$/);
  if (!match) return { applied: false };

  const command = normalizeCommandName(match[1]);
  const args = splitCommandArgs(match[2] ?? '');

  try {
    switch (command) {
      case 'left':
        layoutState.align = 'left';
        printer.align('left');
        return { applied: true };
      case 'center':
      case 'centre':
        layoutState.align = 'center';
        printer.align('center');
        return { applied: true };
      case 'right':
        layoutState.align = 'right';
        printer.align('right');
        return { applied: true };
      case 'align':
        requireArgs(command, args, 1);
        layoutState.align = normalizeAlignValue(args[0]);
        printer.align(layoutState.align);
        return { applied: true };
      case 'bold':
        layoutState.bold = parseOnOff(args[0], true);
        printer.bold(layoutState.bold);
        return { applied: true };
      case 'doublestrike':
      case 'double_strike':
        printer.doubleStrike(parseOnOff(args[0], true));
        return { applied: true };
      case 'underline':
        layoutState.underline = args[0] === '2' || normalizeCommandName(args[0]) === 'thick' ? true : parseOnOff(args[0], true);
        printer.underline(args[0] === '2' || normalizeCommandName(args[0]) === 'thick' ? 2 : parseOnOff(args[0], true));
        return { applied: true };
      case 'invert':
      case 'reverse':
        printer.invert(parseOnOff(args[0], true));
        return { applied: true };
      case 'upsidedown':
      case 'upside_down':
        printer.upsideDown(parseOnOff(args[0], true));
        return { applied: true };
      case 'rotate':
      case 'rotate90':
        printer.rotate90(parseOnOff(args[0], true));
        return { applied: true };
      case 'font':
        requireArgs(command, args, 1);
        printer.font(args[0]);
        return { applied: true };
      case 'smoothing':
      case 'smooth':
        printer.smoothing(parseOnOff(args[0], true));
        return { applied: true };
      case 'printmode':
      case 'print_mode':
        {
          const mode = parsePrintModeArgs(args);
          if (Object.hasOwn(mode, 'doubleWidth')) layoutState.sizeX = mode.doubleWidth ? 2 : 1;
          printer.printMode(mode);
        }
        return { applied: true };
      case 'small':
        layoutState.small = parseOnOff(args[0], true);
        printer.smallText(layoutState.small);
        return { applied: true };
      case 'size':
        requireArgs(command, args, 2);
        layoutState.sizeX = clampMultiplier(args[0]);
        layoutState.sizeY = clampMultiplier(args[1]);
        printer.size(layoutState.sizeX, layoutState.sizeY);
        return { applied: true };
      case 'normal':
        layoutState.align = 'left';
        layoutState.bold = false;
        layoutState.underline = false;
        layoutState.small = false;
        layoutState.sizeX = 1;
        layoutState.sizeY = 1;
        printer.bold(false).underline(false).invert(false).rotate90(false).upsideDown(false).smallText(false).size(1, 1).align('left');
        return { applied: true };
      case 'reset':
        layoutState.align = 'left';
        layoutState.bold = false;
        layoutState.underline = false;
        layoutState.small = false;
        layoutState.sizeX = 1;
        layoutState.sizeY = 1;
        printer.initialize();
        return { applied: true };
      case 'linespacing':
      case 'line_spacing':
        requireArgs(command, args, 1);
        printer.lineSpacing(normalizeCommandName(args[0]) === 'default' ? 'default' : args[0]);
        return { applied: true };
      case 'charspacing':
      case 'char_spacing':
        requireArgs(command, args, 1);
        printer.charSpacing(args[0]);
        return { applied: true };
      case 'feed':
        printer.feed(args[0] ? nonNegativeInt(args[0], 'feed') : 1);
        return { applied: true };
      case 'cr':
        printer.carriageReturn();
        return { applied: true };
      case 'tab':
      case 'ht':
        printer.tab();
        return { applied: true };
      case 'tabs':
      case 'tabstops':
      case 'tab_stops':
        requireArgs(command, args, 1);
        printer.tabStops(args);
        return { applied: true };
      case 'feeddots':
      case 'feed_dots':
        requireArgs(command, args, 1);
        printer.feedDots(args[0]);
        return { applied: true };
      case 'position':
      case 'pos':
        requireArgs(command, args, 1);
        printer.absolutePosition(args[0]);
        return { applied: true };
      case 'relative':
      case 'rel':
        requireArgs(command, args, 1);
        printer.relativePosition(args[0]);
        return { applied: true };
      case 'margin':
      case 'leftmargin':
      case 'left_margin':
        requireArgs(command, args, 1);
        printer.leftMargin(args[0]);
        return { applied: true };
      case 'width':
      case 'areawidth':
      case 'area_width':
        requireArgs(command, args, 1);
        printer.printAreaWidth(args[0]);
        return { applied: true };
      case 'motion':
      case 'motionunits':
      case 'motion_units':
        requireArgs(command, args, 2);
        printer.motionUnits(args[0], args[1]);
        return { applied: true };
      case 'cut':
        printer.cutWithFeed(normalizeCommandName(args[0] ?? 'partial'), config.cutFeedLines ?? 3);
        return { applied: true };
      case 'drawer':
      case 'pulse':
        printer.drawerPulse(args[0] ?? 0, args[1] ?? 80, args[2] ?? 240);
        return { applied: true };
      case 'buzzer':
      case 'beep':
        printer.buzzer(args[0] ?? 1, args[1] ?? 1, args[2] ?? 3);
        return { applied: true };
      case 'page':
      case 'pagemode':
      case 'page_mode':
        applyPageCommand(printer, command, args);
        return { applied: true };
      default:
        return { applied: false };
    }
  } catch (error) {
    return { applied: false, error: error.message };
  }
}

function applyPageCommand(printer, command, args) {
  requireArgs(command, args, 1);
  const subCommand = normalizeCommandName(args[0]);
  if (subCommand === 'begin' || subCommand === 'on') {
    printer.pageMode(true);
    return;
  }
  if (subCommand === 'end' || subCommand === 'off' || subCommand === 'standard') {
    printer.pageMode(false);
    return;
  }
  if (subCommand === 'print') {
    printer.pagePrint();
    return;
  }
  if (subCommand === 'cancel') {
    printer.pageCancel();
    return;
  }
  if (subCommand === 'direction' || subCommand === 'dir') {
    requireArgs('page direction', args, 2);
    printer.pageDirection(args[1]);
    return;
  }
  if (subCommand === 'area') {
    requireArgs('page area', args, 5);
    printer.pageArea(args[1], args[2], args[3], args[4]);
    return;
  }
  if (subCommand === 'position' || subCommand === 'pos') {
    requireArgs('page position', args, 3);
    printer.pagePosition(args[1], args[2]);
    return;
  }
  if (subCommand === 'relative' || subCommand === 'rel') {
    requireArgs('page relative', args, 2);
    printer.pageRelativeVertical(args[1]);
    return;
  }

  throw new Error(`unknown page subcommand: ${args[0]}`);
}

function splitCommandArgs(value) {
  return value.trim() ? value.trim().split(/\s+/) : [];
}

function parseOnOff(value, fallback) {
  if (value === undefined) return fallback;
  const normalized = normalizeCommandName(value);
  if (['on', 'true', 'yes', '1'].includes(normalized)) return true;
  if (['off', 'false', 'no', '0'].includes(normalized)) return false;
  throw new Error(`expected on/off, got: ${value}`);
}

function parsePrintModeArgs(args) {
  const mode = {};
  for (const arg of args) {
    const [key, rawValue = 'on'] = arg.split('=');
    const name = normalizeCommandName(key);
    if (name === 'font') mode.font = rawValue;
    if (name === 'bold') mode.bold = parseOnOff(rawValue, true);
    if (name === 'doubleheight' || name === 'double_height') mode.doubleHeight = parseOnOff(rawValue, true);
    if (name === 'doublewidth' || name === 'double_width') mode.doubleWidth = parseOnOff(rawValue, true);
    if (name === 'underline') mode.underline = parseOnOff(rawValue, true);
  }
  return mode;
}

function requireArgs(command, args, count) {
  if (args.length < count) {
    throw new Error(`${command} needs ${count} argument(s)`);
  }
}

function clampMultiplier(value) {
  const number = positiveInt(value, 'size');
  return Math.min(Math.max(number, 1), 8);
}

function positiveInt(value, label) {
  const number = Number.parseInt(value, 10);
  if (!Number.isFinite(number) || number < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return number;
}

function nonNegativeInt(value, label) {
  const number = Number.parseInt(value, 10);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return number;
}

function normalizeAlignValue(value) {
  const normalized = normalizeCommandName(value);
  return normalized === 'centre' ? 'center' : normalized;
}

function normalizeCommandName(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/g, '_');
}

function createLayoutState(config = {}) {
  return {
    align: 'left',
    bold: false,
    underline: false,
    small: false,
    sizeX: 1,
    sizeY: 1,
    printWidthDots: config.printWidthDots ?? 384,
  };
}

function previewLine(text, layoutState = createLayoutState(), overrides = {}) {
  return {
    text: String(text ?? ''),
    align: overrides.align ?? layoutState.align ?? 'left',
    bold: overrides.bold ?? layoutState.bold ?? false,
    underline: overrides.underline ?? layoutState.underline ?? false,
    small: overrides.small ?? layoutState.small ?? false,
    sizeX: overrides.sizeX ?? layoutState.sizeX ?? 1,
    sizeY: overrides.sizeY ?? layoutState.sizeY ?? 1,
    lineSpacingDots: overrides.lineSpacingDots ?? layoutState.lineSpacingDots,
    segments: overrides.segments,
    charStyles: overrides.charStyles,
    block: overrides.block,
  };
}

function previewFontSize(line) {
  // Native TM-T70II Font A is 24 dots high. Raster fallback must use the
  // same physical size as native Japanese text, not the smaller preview font.
  const baseFontSize = line.raster ? (line.rasterFontSize ?? 24) : (line.small ? 14 : 18);
  return Math.max(8, Math.round(baseFontSize * Math.max(1, line.sizeY ?? 1)));
}

export function layoutPreviewTextRuns(line, { width = 384, padding = 16, y = 0 } = {}) {
  if (Array.isArray(line.segments)) {
    return line.segments.flatMap((segment) => layoutPreviewTextRuns({
      ...line,
      ...segment,
      align: segment.align ?? line.align,
      text: segment.text,
      segments: undefined
    }, { width, padding, y }));
  }

  const text = String(line.text ?? '');
  const sizeX = Math.max(1, line.sizeX ?? 1);
  const advance = previewTextAdvance(text, line, sizeX);
  const contentWidth = Math.max(0, width - padding * 2);
  let x = padding;
  if (line.align === 'right') {
    x = padding + Math.max(0, contentWidth - advance);
  } else if (line.align === 'center') {
    x = padding + Math.max(0, Math.round((contentWidth - advance) / 2));
  }

  const runs = [];
  for (const char of Array.from(text)) {
    const charAdvance = previewCharAdvance(char, line) * sizeX;
    const charStyle = line.charStyles?.[runs.length] ?? {};
    runs.push({
      text: char,
      x,
      y,
      width: charAdvance,
      fontSize: previewFontSize(line),
      bold: Boolean(line.bold || charStyle.bold),
      underline: Boolean(line.underline || charStyle.underline)
    });
    x += charAdvance;
  }
  return runs;
}

function layoutPreviewTextElements(line, options) {
  return layoutPreviewTextRuns(line, options).map((run) => {
    const weight = run.bold ? '700' : '400';
    const decoration = run.underline ? ' text-decoration="underline"' : '';
    const fit = options.fitGlyphs && run.text.trim()
      ? ` textLength="${run.width}" lengthAdjust="spacingAndGlyphs"`
      : '';
    return `<text x="${run.x}" y="${run.y}" font-size="${run.fontSize}" font-weight="${weight}"${decoration}${fit} xml:space="preserve">${escapeXml(run.text)}</text>`;
  });
}

function previewTextAdvance(text, line, sizeX) {
  return Array.from(String(text ?? '')).reduce((sum, char) => sum + previewCharAdvance(char, line) * sizeX, 0);
}

function previewCharAdvance(char, line) {
  const halfWidth = line.small ? 8 : 12;
  return charWidth(char) === 2 ? halfWidth * 2 : halfWidth;
}

function isFullWidthPreviewChar(char) {
  const codePoint = char.codePointAt(0);
  return (
    codePoint >= 0x1100 &&
    (
      codePoint <= 0x115f ||
      codePoint === 0x2329 ||
      codePoint === 0x232a ||
      (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6)
    )
  );
}

async function applyReceiptLayoutCommand(printer, line, warnings, layoutState, options = {}) {
  try {
    const command = parseReceiptLayoutCommand(line);
    if (!command) return { applied: false };

    if (command.name === 'row') {
      await printReceiptRowCommand(printer, command.body, warnings, layoutState, options);
      return { applied: true };
    }

    for (const outputLine of renderReceiptLayoutCommand(command, layoutState)) {
      await printStyledTextLineWithFallback(printer, outputLine, warnings, {
        ...options,
        layoutState
      });
    }
    return { applied: true };
  } catch (error) {
    return { applied: false, error: error.message };
  }
}

async function printReceiptRowCommand(printer, body, warnings, layoutState, options = {}) {
  const separator = body.indexOf('|');
  if (separator < 0) throw new Error('row needs "|" separator');

  const left = body.slice(0, separator).trim();
  const right = body.slice(separator + 1).trim();
  const rightColumns = displayColumns(stripDiscordStyleMarkers(right));
  const columns = currentLayoutColumns(layoutState);

  if (shouldRenderTextAsImage(`${left}${right}`, options.config)) {
    for (const row of renderPreviewReceiptRow(body, layoutState)) {
      await printRasterTextLine(printer, row, warnings, options.config, `${left}${right}`, options.rasterBatch);
    }
    return;
  }

  if (!right || rightColumns >= columns - 1) {
    for (const outputLine of formatReceiptRow(left, right, columns)) {
      printStyledTextLine(printer, outputLine, warnings, layoutState);
    }
    return;
  }

  const leftColumns = Math.max(1, columns - rightColumns - 1);
  const leftLines = wrapText(left, leftColumns);
  for (let index = 0; index < leftLines.length - 1; index += 1) {
    printStyledTextLine(printer, leftLines[index], warnings, layoutState);
  }

  const lastLeft = leftLines.at(-1) ?? '';
  printStyledTextInline(printer, lastLeft, warnings, layoutState);
  printer.absolutePosition(rowRightStartDots(right, layoutState, printer.widthDots));
  printStyledTextInline(printer, right, warnings, layoutState);
  printer.feed(1);
}

function parseReceiptLayoutCommand(line) {
  const match = line.trim().match(/^!(row|rule|blank|box)(?:\s+([\s\S]*))?$/i);
  if (!match) return null;
  return {
    name: normalizeCommandName(match[1]),
    body: match[2] ?? '',
  };
}

function renderReceiptLayoutCommand(command, layoutState) {
  const columns = currentLayoutColumns(layoutState);

  if (command.name === 'row') {
    const separator = command.body.indexOf('|');
    if (separator < 0) throw new Error('row needs "|" separator');
    const left = command.body.slice(0, separator).trim();
    const right = command.body.slice(separator + 1).trim();
    return formatReceiptRow(left, right, columns);
  }

  if (command.name === 'rule') {
    const mark = Array.from(command.body.trim())[0] ?? '-';
    return [mark.repeat(columns)];
  }

  if (command.name === 'blank') {
    const count = command.body.trim() ? nonNegativeInt(command.body.trim(), 'blank') : 1;
    return Array.from({ length: count }, () => '');
  }

  if (command.name === 'box') {
    const text = command.body.trim();
    if (!text) return ['*'.repeat(columns)];
    const innerColumns = Math.max(1, columns - 4);
    return wrapText(text, innerColumns).map((line) => {
      const padding = Math.max(0, innerColumns - displayColumns(line));
      return `* ${line}${' '.repeat(padding)} *`;
    });
  }

  return [];
}

export function formatReceiptRow(left, right, columns) {
  const rightWidth = displayColumns(stripDiscordStyleMarkers(right));
  if (!right) return wrapText(left, columns);
  if (rightWidth >= columns - 1) {
    return [...wrapText(left, columns), right];
  }

  const leftColumns = Math.max(1, columns - rightWidth - 1);
  const leftLines = wrapText(left, leftColumns);
  const lastLeft = leftLines.pop() ?? '';
  const spaces = Math.max(1, columns - displayColumns(lastLeft) - rightWidth);
  return [...leftLines, `${lastLeft}${' '.repeat(spaces)}${right}`];
}

export function renderPreviewReceiptRow(body, layoutState) {
  const separator = body.indexOf('|');
  if (separator < 0) throw new Error('row needs "|" separator');

  const left = body.slice(0, separator).trim();
  const right = body.slice(separator + 1).trim();
  const columns = currentLayoutColumns(layoutState);
  const rightWidth = displayColumns(stripDiscordStyleMarkers(right));
  if (!right || rightWidth >= columns - 1) {
    return formatReceiptRow(left, right, columns).map((line) => previewLine(previewPrintableText(line), layoutState));
  }

  const leftColumns = Math.max(1, columns - rightWidth - 1);
  const leftLines = wrapText(left, leftColumns);
  const rows = leftLines.slice(0, -1).map((line) => previewLine(previewPrintableText(line), layoutState, {
    bold: layoutState.bold || hasWholeBoldMarker(line),
    underline: layoutState.underline || hasWholeUnderlineMarker(line)
  }));
  const lastLeft = leftLines.at(-1) ?? '';
  rows.push(previewLine('', layoutState, {
    segments: [
      {
        text: previewPrintableText(lastLeft),
        align: 'left',
        bold: layoutState.bold || hasWholeBoldMarker(lastLeft),
        underline: layoutState.underline || hasWholeUnderlineMarker(lastLeft)
      },
      {
        text: previewPrintableText(right),
        align: 'right',
        bold: layoutState.bold || hasWholeBoldMarker(right),
        underline: layoutState.underline || hasWholeUnderlineMarker(right)
      }
    ]
  }));
  return rows;
}

function currentLayoutColumns(layoutState) {
  // TM-T70II column capacity from the configured printable width:
  // Font A half cells are 12 dots, Font B half cells are 8 dots
  // (416 dots -> 34 / 52 columns, 384 dots -> 32 / 48 columns).
  const baseColumns = Math.floor((layoutState.printWidthDots ?? 384) / (layoutState.small ? 8 : 12));
  return Math.max(1, Math.floor(baseColumns / Math.max(1, layoutState.sizeX)));
}

function rowRightStartDots(right, layoutState, widthDots) {
  const tokens = parseDiscordStyleTokens(right);
  if (tokens.some((token) => token.small)) {
    const sizeX = Math.max(1, layoutState.sizeX ?? 1);
    let totalDots = 0;
    for (const token of tokens) {
      const printable = normalizePrinterTextDetailed(token.text).text;
      const cellDots = (layoutState.small || token.small) ? 8 : 12;
      totalDots += displayColumns(printable) * cellDots * sizeX;
    }
    return Math.max(0, Math.round(widthDots - totalDots));
  }
  const columns = currentLayoutColumns(layoutState);
  const columnWidthDots = widthDots / columns;
  const printableRight = normalizePrinterTextDetailed(stripDiscordStyleMarkers(right)).text;
  const rightColumns = displayColumns(printableRight);
  return Math.max(0, Math.round((columns - rightColumns) * columnWidthDots));
}

function applyPreviewControlCommand(line, layoutState) {
  const trimmed = line.trim();
  const match = trimmed.match(/^!(?:escpos\s+)?([a-zA-Z][a-zA-Z0-9_-]*)(?:\s+(.*))?$/);
  if (!match) return { applied: false };

  const command = normalizeCommandName(match[1]);
  const args = splitCommandArgs(match[2] ?? '');

  try {
    switch (command) {
      case 'left':
        layoutState.align = 'left';
        return { applied: true };
      case 'center':
      case 'centre':
        layoutState.align = 'center';
        return { applied: true };
      case 'right':
        layoutState.align = 'right';
        return { applied: true };
      case 'align':
        requireArgs(command, args, 1);
        layoutState.align = normalizeAlignValue(args[0]);
        return { applied: true };
      case 'bold':
        layoutState.bold = parseOnOff(args[0], true);
        return { applied: true };
      case 'underline':
        layoutState.underline = args[0] === '2' || normalizeCommandName(args[0]) === 'thick' ? true : parseOnOff(args[0], true);
        return { applied: true };
      case 'small':
        layoutState.small = parseOnOff(args[0], true);
        return { applied: true };
      case 'size':
        requireArgs(command, args, 2);
        layoutState.sizeX = clampMultiplier(args[0]);
        layoutState.sizeY = clampMultiplier(args[1]);
        return { applied: true };
      case 'printmode':
      case 'print_mode':
        {
          const mode = parsePrintModeArgs(args);
          if (Object.hasOwn(mode, 'doubleWidth')) layoutState.sizeX = mode.doubleWidth ? 2 : 1;
          if (Object.hasOwn(mode, 'doubleHeight')) layoutState.sizeY = mode.doubleHeight ? 2 : 1;
          if (Object.hasOwn(mode, 'bold')) layoutState.bold = mode.bold;
          if (Object.hasOwn(mode, 'underline')) layoutState.underline = Boolean(mode.underline);
        }
        return { applied: true };
      case 'normal':
      case 'reset':
        layoutState.small = false;
        layoutState.sizeX = 1;
        layoutState.sizeY = 1;
        layoutState.bold = false;
        layoutState.underline = false;
        layoutState.align = 'left';
        return { applied: true };
      case 'doublestrike':
      case 'double_strike':
      case 'invert':
      case 'reverse':
      case 'upsidedown':
      case 'upside_down':
      case 'rotate':
      case 'rotate90':
      case 'font':
      case 'smoothing':
      case 'smooth':
      case 'linespacing':
      case 'line_spacing':
      case 'charspacing':
      case 'char_spacing':
      case 'position':
      case 'pos':
      case 'relative':
      case 'rel':
      case 'margin':
      case 'leftmargin':
      case 'left_margin':
      case 'width':
      case 'areawidth':
      case 'area_width':
      case 'motion':
      case 'motionunits':
      case 'motion_units':
      case 'page':
      case 'pagemode':
      case 'page_mode':
        return { applied: true };
      case 'feed':
        return { applied: true };
      case 'blank':
      case 'rule':
      case 'row':
      case 'box':
        return { applied: false };
      default:
        return { applied: false };
    }
  } catch (error) {
    return { applied: false, error: error.message };
  }
}

function stripDiscordStyleMarkers(text) {
  return String(text)
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/<<((?:(?!<<|>>).)+)>>/g, '$1');
}

function hasWholeBoldMarker(text) {
  return /^\*\*[\s\S]+\*\*$/.test(String(text));
}

function hasWholeUnderlineMarker(text) {
  return /^__[\s\S]+__$/.test(String(text));
}

function previewPrintableText(text) {
  return stripDiscordStyleMarkers(text);
}

function stripPreviewCommand(content, prefix) {
  const trimmed = String(content ?? '').trimStart();
  const command = `${prefix}preview`;
  if (!trimmed.toLowerCase().startsWith(command.toLowerCase())) return content;
  return trimmed.slice(command.length).replace(/^\s*\r?\n?/, '');
}

function printTextLine(printer, line, warnings) {
  recordUnsupportedChars(line, warnings);
  printer.line(line);
}

function printStyledTextLine(printer, line, warnings, baseStyle = {}) {
  // A feed advances by the ESC 3 line spacing (fixed at 24 dots), so a
  // double-height line printed with the default spacing overlaps the next
  // line. Widen the spacing for the tall line and restore it afterwards.
  const sizeY = Math.max(1, baseStyle.sizeY ?? 1);
  if (sizeY > 1) printer.lineSpacing(24 * sizeY);
  printStyledTextInline(printer, line, warnings, baseStyle);
  printer.feed(1);
  if (sizeY > 1) printer.lineSpacing(24);
}

function printStyledTextInline(printer, line, warnings, baseStyle = {}) {
  const base = {
    bold: Boolean(baseStyle.bold),
    underline: Boolean(baseStyle.underline),
    small: Boolean(baseStyle.small)
  };
  const current = { ...base };
  const tokens = parseDiscordStyleTokens(line);
  for (const token of tokens) {
    const desired = {
      bold: base.bold || token.bold,
      underline: base.underline || token.underline,
      small: base.small || Boolean(token.small)
    };
    if (desired.bold !== current.bold) {
      printer.bold(desired.bold);
      current.bold = desired.bold;
    }
    if (desired.underline !== current.underline) {
      printer.underline(desired.underline);
      current.underline = desired.underline;
    }
    if (desired.small !== current.small) {
      printer.smallText(desired.small);
      current.small = desired.small;
    }
    printTextInline(printer, token.text, warnings);
  }
  if (current.bold !== base.bold) printer.bold(base.bold);
  if (current.underline !== base.underline) printer.underline(base.underline);
  if (current.small !== base.small) printer.smallText(base.small);
}

function printTextInline(printer, text, warnings) {
  recordUnsupportedChars(text, warnings);
  printer.text(text);
}

function createInlineImageState() {
  return {
    printedAttachmentIndexes: new Set(),
    printedInlineImageKeys: new Set()
  };
}

async function applyInlineImageMarker(printer, line, warnings, options) {
  const match = String(line).match(INLINE_IMAGE_MARKER_RE);
  if (!match) return { applied: false };

  const [, key] = match;
  const item = findInlineImageItem(options.imageItems, key);
  if (!item) {
    printTextLine(printer, '[画像取得失敗: 絵文字画像]', warnings);
    warnings.push('絵文字画像マーカーに対応する画像がありません');
    return { applied: true };
  }

  await printImageItems(printer, [item], options.config, warnings, {
    maxWidthDots: options.config.emojiImageWidthDots,
    printLabel: false
  });
  // Raster image output centers the image and then returns the printer to left
  // alignment. Restore the active text alignment so !center/!right persists.
  printer.align(options.layoutState?.align ?? 'left');
  options.imageState?.printedInlineImageKeys.add(key);
  return { applied: true };
}

async function applyInlineImageCommand(printer, line, warnings, options) {
  const command = parseInlineImageCommandSafe(line, options.prefix);
  if (command?.error) return { applied: false, error: command.error };
  if (!command) return { applied: false };

  const item = findAttachmentImageItem(options.imageItems, command.index);
  if (!item) {
    return { applied: false, error: `添付画像${command.index}がありません` };
  }

  await printImageItems(printer, [item], options.config, warnings, {
    maxWidthDots: command.widthPercent
      ? Math.max(1, Math.round(options.config.printWidthDots * command.widthPercent / 100))
      : undefined,
    printLabel: !command.noText
  });
  options.imageState?.printedAttachmentIndexes.add(command.index);
  return { applied: true };
}

function parseInlineImageCommand(line, prefix = '!') {
  const escapedPrefix = escapeRegex(String(prefix || '!'));
  const match = String(line).trim().match(new RegExp(`^${escapedPrefix}(img-notext|image-notext|img|image)\\s+(\\d+)(?:\\s+(\\d{1,3})%?)?$`, 'i'));
  if (!match) return null;

  const commandName = match[1].toLowerCase();
  const index = Number.parseInt(match[2], 10);
  if (!Number.isFinite(index) || index < 1) return null;
  const widthPercent = match[3] === undefined ? null : Number.parseInt(match[3], 10);
  if (widthPercent !== null && (!Number.isFinite(widthPercent) || widthPercent < 1 || widthPercent > 100)) {
    throw new Error('画像サイズは1%から100%で指定してください');
  }
  return { index, widthPercent, noText: commandName.endsWith('-notext') };
}

function parseInlineImageCommandSafe(line, prefix = '!') {
  try {
    return parseInlineImageCommand(line, prefix);
  } catch (error) {
    return { error: error.message };
  }
}

function findAttachmentImageItem(imageItems = [], index) {
  return imageItems.find((item) => item.source === 'attachment' && item.attachmentIndex === index) ?? null;
}

function findInlineImageItem(imageItems = [], key) {
  return imageItems.find((item) => item.inlineKey === key) ?? null;
}

function remainingImageItems(imageItems = [], imageState = createInlineImageState()) {
  return imageItems.filter((item) => {
    if (item.source === 'emoji_inline') return !imageState.printedInlineImageKeys.has(item.inlineKey);
    if (item.source !== 'attachment') return true;
    return !imageState.printedAttachmentIndexes.has(item.attachmentIndex);
  });
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function parseDiscordStyleTokens(line) {
  if (/^\*+$/.test(line)) {
    return [{ text: line, bold: false, underline: false }];
  }

  const tokens = [];
  let index = 0;
  let plain = '';
  const state = { bold: false, underline: false, small: false };

  const flush = () => {
    if (!plain) return;
    const token = { text: plain, bold: state.bold, underline: state.underline };
    if (state.small) token.small = true;
    tokens.push(token);
    plain = '';
  };

  while (index < line.length) {
    if (line.startsWith('**', index)) {
      if (state.bold || hasClosingStyleMarker(line, '**', index + 2)) {
        flush();
        state.bold = !state.bold;
        index += 2;
        continue;
      }
    }
    if (line.startsWith('__', index)) {
      if (state.underline || hasClosingStyleMarker(line, '__', index + 2)) {
        flush();
        state.underline = !state.underline;
        index += 2;
        continue;
      }
    }
    if (!state.small && line.startsWith('<<', index)) {
      const closeIndex = line.indexOf('>>', index + 2);
      if (closeIndex > index + 2) {
        flush();
        state.small = true;
        index += 2;
        continue;
      }
    }
    if (state.small && line.startsWith('>>', index)) {
      flush();
      state.small = false;
      index += 2;
      continue;
    }
    plain += line[index];
    index += 1;
  }

  flush();
  return tokens.length > 0 ? tokens : [{ text: line, bold: false, underline: false }];
}

async function printStyledTextLineWithFallback(printer, line, warnings, options = {}) {
  if (!shouldRenderTextAsImage(line, options.config)) {
    printStyledTextLine(printer, line, warnings, options.layoutState ?? {});
    return;
  }

  const tokens = parseDiscordStyleTokens(line);
  const text = tokens.map((token) => token.text).join('');
  const charStyles = tokens.flatMap((token) => Array.from(token.text, () => ({
    bold: token.bold,
    underline: token.underline
  })));
  await printRasterTextLine(printer, previewLine(text, options.layoutState, { charStyles }), warnings, options.config, line, options.rasterBatch);
}

export function shouldRenderTextAsImage(text, config = {}) {
  const mode = config.textRenderMode || process.env.TEXT_RENDER_MODE || 'auto';
  if (mode === 'image') return Boolean(stripDiscordStyleMarkers(text));
  if (mode === 'text') return false;
  return normalizePrinterTextDetailed(stripDiscordStyleMarkers(text)).replacements
    .some((replacement) => !isEquivalentPrinterReplacement(replacement));
}

async function printRasterTextLine(printer, line, warnings, config = {}, sourceText = line.text, rasterBatch = null) {
  const width = config.printWidthDots ?? printer.widthDots ?? 384;
  const lineHeight = Math.ceil(
    ((config.textImageLineHeightDots ?? 24) + (config.textImageLineGapDots ?? 0))
    * Math.max(1, line.sizeY ?? 1)
  );
  const baseFontSize = config.textImageFontSizeDots ?? 24;
  const rasterLine = {
    ...line,
    raster: true,
    rasterFontSize: line.small
      ? Math.round(baseFontSize * 16 / 24)
      : baseFontSize
  };
  const png = await renderRasterTextLineImage(rasterLine, config, width, lineHeight);
  if (rasterBatch) {
    rasterBatch.images.push(png);
    if (config.textRenderMode !== 'image') recordImageRenderedChars(sourceText, warnings);
    return;
  }
  await printer.image(png, {
    maxWidth: width,
    dither: config.textImageDitherMode ?? 'threshold',
    threshold: config.textImageThreshold ?? 170
  });
  printer.align(line.align ?? 'left');
  recordImageRenderedChars(sourceText, warnings);
}

async function renderRasterTextLineImage(rasterLine, config, width, lineHeight, options = {}) {
  const font = resolveTextImageFont(config);
  const threshold = config.textImageThreshold ?? 170;
  const fontSize = previewFontSize(rasterLine);
  const png = await renderVerticallyCenteredRaster({
    width,
    lineHeight,
    fontSize,
    threshold,
    verticalSafetyPadding: options.verticalSafetyPadding ?? 0,
    buildSvg: (sourceHeight, baselineY) => {
      const elements = layoutPreviewTextElements(rasterLine, {
        width,
        padding: 0,
        y: baselineY,
        fontFamily: font.family,
        fitGlyphs: true
      });
      return Buffer.from(`
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${sourceHeight}" viewBox="0 0 ${width} ${sourceHeight}">
  <style>${font.css} text { font-family: ${font.cssFamily}; fill: #000; }</style>
  <rect width="100%" height="100%" fill="white"/>
  ${elements}
</svg>`);
    }
  });
  return png;
}

async function flushRasterBatch(printer, rasterBatch, config = {}) {
  if (!rasterBatch || rasterBatch.images.length === 0) return;
  const image = await combineRasterImages(rasterBatch.images, config.printWidthDots ?? printer.widthDots ?? 384);
  rasterBatch.images.length = 0;
  await printer.image(image, {
    maxWidth: config.printWidthDots ?? printer.widthDots ?? 384,
    dither: 'threshold',
    threshold: config.textImageThreshold ?? 170
  });
  rasterBatch.artifacts.push(image);
}

async function combineRasterImages(images, width) {
  const metadata = await Promise.all(images.map((image) => sharp(image).metadata()));
  const height = metadata.reduce((sum, item) => sum + (item.height ?? 0), 0);
  let top = 0;
  const composites = images.map((input, index) => {
    const item = { input, left: 0, top };
    top += metadata[index].height ?? 0;
    return item;
  });
  return sharp({
    create: { width, height: Math.max(1, height), channels: 3, background: '#ffffff' }
  }).composite(composites).png().toBuffer();
}

async function stackImagesCentered(images, width) {
  const metadata = await Promise.all(images.map((image) => sharp(image).metadata()));
  const height = metadata.reduce((sum, item) => sum + (item.height ?? 0), 0);
  let top = 0;
  const composites = images.map((input, index) => {
    const imageWidth = metadata[index].width ?? width;
    const item = {
      input,
      left: Math.max(0, Math.floor((width - imageWidth) / 2)),
      top
    };
    top += metadata[index].height ?? 0;
    return item;
  });
  return sharp({
    create: { width, height: Math.max(1, height), channels: 3, background: '#ffffff' }
  }).composite(composites).png().toBuffer();
}

async function composeTextPrintImages(images, width = 384) {
  if (images.length === 0) return [];
  return [await combineRasterImages(images, width)];
}

function recordImageRenderedChars(text, warnings) {
  const chars = [...new Set(normalizePrinterTextDetailed(stripDiscordStyleMarkers(text)).replacements
    .filter((item) => !isEquivalentPrinterReplacement(item))
    .map((item) => item.from))];
  if (chars.length === 0) return;
  const message = `プリンタ文字コード外の文字を画像として印刷しました: ${chars.join(' ')}`;
  if (!warnings.includes(message)) warnings.push(message);
}

function hasClosingStyleMarker(line, marker, startIndex) {
  return line.indexOf(marker, startIndex) !== -1;
}

async function printImageItems(printer, imageItems, config, warnings, options = {}) {
  const maxWidth = Math.min(config.printWidthDots, options.maxWidthDots ?? config.printWidthDots);
  // ラベル（[画像N: ファイル名]）は自動印刷では出さない。!img コマンドが
  // 明示的に printLabel: true を渡した場合だけ印刷する（!img-notext で抑止）。
  const printLabel = options.printLabel ?? false;
  for (const item of imageItems) {
    try {
      if (printLabel && item.label) {
        await printTextBlock(printer, item.label, warnings, {
          config,
          prefix: config.messageCommandPrefix,
          imageItems: [],
          imageState: createInlineImageState(),
          textPrintImages: options.textPrintImages ?? []
        });
      }
      const bytes = await fetchFirstImage(item.urls ?? [item.url], config);
      await printer.image(bytes, {
        maxWidth,
        dither: config.imageDitherMode,
        enlarge: true,
      });
    } catch (error) {
      printTextLine(printer, `[画像取得失敗: ${item.label || item.url}]`, warnings);
      warnings.push(`${item.label || '画像'} を印刷できませんでした: ${error.message}`);
      console.error(`Failed to print image ${item.url || item.urls?.[0]}:`, error);
    }
  }
}

async function printStickers(printer, message, config, warnings, textPrintImages = []) {
  const stickers = valuesOf(message.stickers);
  if (stickers.length === 0) return;

  for (const sticker of stickers) {
    const url = sticker.url;
    if (!url) continue;
    try {
      const bytes = await fetchImage(url, config);
      await printer.image(bytes, {
        maxWidth: config.printWidthDots,
        dither: config.imageDitherMode,
        enlarge: true,
      });
    } catch (error) {
      printTextLine(printer, `[スタンプ取得失敗: ${sticker.name}]`, warnings);
      warnings.push(`スタンプ ${sticker.name} を印刷できませんでした: ${error.message}`);
      console.error(`Failed to print sticker ${sticker.id}:`, error);
    }
  }
}

async function printForwardedSnapshots(printer, message, config, warnings, textPrintImages = []) {
  const snapshots = valuesOf(message.messageSnapshots);
  if (snapshots.length === 0) return;

  for (const snapshot of snapshots) {
    const { text, imageItems, urls } = await extractMessageContent(snapshot, config);
    const imageState = createInlineImageState();

    await printTextBlock(printer, '[転送メッセージ]', warnings, {
      config,
      prefix: config.messageCommandPrefix,
      imageItems: [],
      imageState: createInlineImageState(),
      textPrintImages
    });
    await printTextBlock(printer, text, warnings, {
      config,
      prefix: config.messageCommandPrefix,
      imageItems,
      imageState,
      textPrintImages
    });

    if (config.printUrlQr && urls.length > 0) {
      for (const url of urls) {
        printer.qrCode(url, {
          moduleSize: config.qrModuleSize,
          errorCorrection: config.qrErrorCorrection,
        });
      }
    }

    await printImageItems(printer, remainingImageItems(imageItems, imageState), config, warnings, { textPrintImages });
    await printStickers(printer, snapshot, config, warnings, textPrintImages);
    printer.feed(1);
  }
}

async function hasPrintableMessageContent(message, config) {
  const own = await extractMessageContent(message, config);
  if (own.text.trim() || own.imageItems.length > 0 || valuesOf(message.stickers).length > 0) {
    return true;
  }

  for (const snapshot of valuesOf(message.messageSnapshots)) {
    const forwarded = await extractMessageContent(snapshot, config);
    if (forwarded.text.trim() || forwarded.imageItems.length > 0 || valuesOf(snapshot.stickers).length > 0) {
      return true;
    }
  }

  return false;
}

function recordUnsupportedChars(text, warnings) {
  const { replacements } = normalizePrinterTextDetailed(text);
  for (const item of replacements) {
    if (isEquivalentPrinterReplacement(item)) continue;
    const message = formatReplacementWarning(item.from, item.to);
    if (!warnings.includes(message)) {
      warnings.push(message);
      console.warn(`${message} count=${item.count}`);
    }
  }
}

function formatReplacementWarning(from, to) {
  if (to === '') {
    return `「${from}」(${formatCodePointDetails(from)})を削除しました`;
  }
  return `「${from}」(${formatCodePointDetails(from)})を「${to}」(${formatCodePointDetailsList(to)})に置換しました`;
}

function formatCodePoint(char) {
  const codePoint = char.codePointAt(0);
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;
}

function formatCodePointDetails(char) {
  const codePoint = formatCodePoint(char);
  const name = UNICODE_NAME_LABELS.get(codePoint) ?? algorithmicUnicodeNameLabel(char);
  if (!name) return `${codePoint} 名称未登録`;
  return `${codePoint} ${name.en} / ${name.ja}`;
}

function algorithmicUnicodeNameLabel(char) {
  const codePoint = char.codePointAt(0);
  if (isCjkUnifiedIdeograph(codePoint)) {
    return {
      en: `CJK UNIFIED IDEOGRAPH-${codePoint.toString(16).toUpperCase()}`,
      ja: `CJK統合漢字-${codePoint.toString(16).toUpperCase()}`
    };
  }
  return null;
}

function isCjkUnifiedIdeograph(codePoint) {
  return (
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0x20000 && codePoint <= 0x2a6df) ||
    (codePoint >= 0x2a700 && codePoint <= 0x2b73f) ||
    (codePoint >= 0x2b740 && codePoint <= 0x2b81f) ||
    (codePoint >= 0x2b820 && codePoint <= 0x2ceaf) ||
    (codePoint >= 0x2ceb0 && codePoint <= 0x2ebef) ||
    (codePoint >= 0x30000 && codePoint <= 0x3134f) ||
    (codePoint >= 0x31350 && codePoint <= 0x323af)
  );
}

function formatCodePointDetailsList(text) {
  return Array.from(text)
    .map((char) => formatCodePointDetails(char))
    .join(' ');
}

const UNICODE_NAME_LABELS = new Map([
  ['U+0021', { en: 'EXCLAMATION MARK', ja: '感嘆符' }],
  ['U+002B', { en: 'PLUS SIGN', ja: 'プラス記号' }],
  ['U+002D', { en: 'HYPHEN-MINUS', ja: 'ハイフンマイナス' }],
  ['U+003F', { en: 'QUESTION MARK', ja: '疑問符' }],
  ['U+005C', { en: 'REVERSE SOLIDUS', ja: '逆斜線 日本ロケールでは円記号' }],
  ['U+007C', { en: 'VERTICAL LINE', ja: '縦線' }],
  ['U+007E', { en: 'TILDE', ja: 'チルダ' }],
  ['U+00A5', { en: 'YEN SIGN', ja: '円記号' }],
  ['U+2010', { en: 'HYPHEN', ja: 'ハイフン' }],
  ['U+2011', { en: 'NON-BREAKING HYPHEN', ja: '改行禁止ハイフン' }],
  ['U+2012', { en: 'FIGURE DASH', ja: '数字幅ダッシュ' }],
  ['U+2013', { en: 'EN DASH', ja: 'エンダッシュ' }],
  ['U+2014', { en: 'EM DASH', ja: 'エムダッシュ' }],
  ['U+2015', { en: 'HORIZONTAL BAR', ja: 'ホリゾンタルバー' }],
  ['U+203C', { en: 'DOUBLE EXCLAMATION MARK', ja: '二重感嘆符' }],
  ['U+2049', { en: 'EXCLAMATION QUESTION MARK', ja: '感嘆疑問符' }],
  ['U+2212', { en: 'MINUS SIGN', ja: 'マイナス記号' }],
  ['U+2500', { en: 'BOX DRAWINGS LIGHT HORIZONTAL', ja: '罫線 細い横線' }],
  ['U+2501', { en: 'BOX DRAWINGS HEAVY HORIZONTAL', ja: '罫線 太い横線' }],
  ['U+2502', { en: 'BOX DRAWINGS LIGHT VERTICAL', ja: '罫線 細い縦線' }],
  ['U+2503', { en: 'BOX DRAWINGS HEAVY VERTICAL', ja: '罫線 太い縦線' }],
  ['U+2514', { en: 'BOX DRAWINGS LIGHT UP AND RIGHT', ja: '罫線 左下角' }],
  ['U+2518', { en: 'BOX DRAWINGS LIGHT UP AND LEFT', ja: '罫線 右下角' }],
  ['U+251C', { en: 'BOX DRAWINGS LIGHT VERTICAL AND RIGHT', ja: '罫線 縦線と右分岐' }],
  ['U+2524', { en: 'BOX DRAWINGS LIGHT VERTICAL AND LEFT', ja: '罫線 縦線と左分岐' }],
  ['U+252C', { en: 'BOX DRAWINGS LIGHT DOWN AND HORIZONTAL', ja: '罫線 上T字' }],
  ['U+2534', { en: 'BOX DRAWINGS LIGHT UP AND HORIZONTAL', ja: '罫線 下T字' }],
  ['U+253C', { en: 'BOX DRAWINGS LIGHT VERTICAL AND HORIZONTAL', ja: '罫線 交差' }],
  ['U+301C', { en: 'WAVE DASH', ja: '波ダッシュ' }],
  ['U+FE0E', { en: 'VARIATION SELECTOR-15', ja: '異体字セレクタ15 テキスト表示指定' }],
  ['U+FE0F', { en: 'VARIATION SELECTOR-16', ja: '異体字セレクタ16 絵文字表示指定' }],
  ['U+FE58', { en: 'SMALL EM DASH', ja: '小さいエムダッシュ' }],
  ['U+FE63', { en: 'SMALL HYPHEN-MINUS', ja: '小さいハイフンマイナス' }],
  ['U+FF0D', { en: 'FULLWIDTH HYPHEN-MINUS', ja: '全角ハイフンマイナス' }],
  ['U+FF5E', { en: 'FULLWIDTH TILDE', ja: '全角チルダ' }]
]);

async function printAuthorAvatar(printer, message, config) {
  const avatarUrl = message.author.displayAvatarURL({
    extension: 'png',
    size: 128,
  });
  const avatarBytes = await fetchImage(avatarUrl, config);
  await printer.image(avatarBytes, {
    maxWidth: Math.min(config.authorAvatarWidthDots, config.printWidthDots),
    dither: config.imageDitherMode,
  });
}

function printTextHeader(printer, message, warnings, printNumber) {
  const time = formatMessageTimeParts(message.createdAt);
  printer.bold(true);
  printTextLine(printer, displayName(message), warnings);
  printer.bold(false);
  printTextLine(printer, time.date, warnings);
  printTextLine(printer, time.time, warnings);
  const numberText = formatPrintNumber(printNumber);
  if (numberText) printTextLine(printer, numberText, warnings);
}

export async function buildAuthorHeaderImage(message, config, printNumber) {
  const avatarSize = Math.min(config.authorAvatarWidthDots ?? 96, 128);
  const padding = 8;
  const gap = 10;
  const width = config.printWidthDots;
  const textX = padding + avatarSize + gap;
  const textWidth = width - textX - padding;
  const nameLines = wrapHeaderDisplayName(displayName(message), textWidth);
  const nameLineHeight = 34;
  const nameElements = nameLines.map((line, index) => (
    `<text class="name" x="${textX}" y="${padding + 30 + index * nameLineHeight}">${escapeXml(line)}</text>`
  )).join('\n');
  const metaStartY = padding + nameLines.length * nameLineHeight;
  const dateY = metaStartY + 24;
  const timeY = dateY + 26;
  const numberY = timeY + 36;
  const height = Math.max(avatarSize + padding * 2, numberY + padding);
  const numberText = escapeXml(formatPrintNumber(printNumber));
  const time = formatMessageTimeParts(message.createdAt);
  const dateText = escapeXml(time.date);
  const timeText = escapeXml(time.time);
  const font = resolveSvgFont(config);

  let avatar = null;
  if (config.printAuthorAvatar) {
    const avatarUrl = message.author.displayAvatarURL({
      extension: 'png',
      size: 128,
    });
    const avatarBytes = await fetchImage(avatarUrl, config);
    avatar = await sharp(avatarBytes).rotate().resize(avatarSize, avatarSize, { fit: 'cover' }).png().toBuffer();
  }

  const svg = Buffer.from(`
<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
  <style>
    ${font.css}
    .name { font-family: ${font.cssFamily}; font-size: 32px; font-weight: 700; fill: #000; }
    .meta { font-family: ${font.cssFamily}; font-size: 24px; fill: #000; }
    .number { font-family: ${font.cssFamily}; font-size: 36px; font-weight: 700; fill: #000; }
  </style>
  <rect width="100%" height="100%" fill="white"/>
  ${nameElements}
  <text class="meta" x="${textX}" y="${dateY}">${dateText}</text>
  <text class="meta" x="${textX}" y="${timeY}">${timeText}</text>
  <text class="number" x="${textX}" y="${numberY}">${numberText}</text>
</svg>`);

  const composites = [{ input: svg, left: 0, top: 0 }];
  if (avatar) {
    composites.push({ input: avatar, left: padding, top: padding });
  }

  return sharp({
    create: {
      width,
      height,
      channels: 4,
      background: '#ffffff',
    },
  })
    .composite(composites)
    .png()
    .toBuffer();
}

export function wrapHeaderDisplayName(value, widthDots) {
  return wrapUnicodeText(
    String(value ?? ''),
    Math.max(1, widthDots),
    (text) => displayColumns(text) * 16
  );
}

function resolveSvgFont(config = {}) {
  const configuredFamily = config.printFontFamily || process.env.PRINT_FONT_FAMILY || 'HeaderFont';
  const requestedPath = config.printFontPath || process.env.PRINT_FONT_PATH || '';
  const candidates = [
    { path: requestedPath, family: configuredFamily },
    { path: '/usr/share/fonts/truetype/morisawa-bizud-gothic/BIZUDGothic-Regular.ttf', family: 'BIZ UDGothic' },
    { path: '/usr/share/fonts/opentype/morisawa-bizud-gothic/BIZUDGothic-Regular.ttf', family: 'BIZ UDGothic' },
    { path: 'C:/Windows/Fonts/BIZ-UDGothicR.ttc', family: 'BIZ UDGothic' },
    { path: '/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf', family: 'IPA Gothic' },
    { path: '/usr/share/fonts/truetype/fonts-japanese-gothic.ttf', family: 'IPA Gothic' },
    { path: '/usr/share/fonts/truetype/unifont/unifont.ttf', family: 'Unifont' },
    { path: 'C:/Windows/Fonts/msgothic.ttc', family: 'IPA Gothic' }
  ].filter((candidate) => candidate.path);

  const selected = candidates.find((candidate) => existsSync(candidate.path));
  const family = selected?.family || configuredFamily || 'HeaderFont';
  const fallbackFamily = selected
    ? `${quoteCssFontFamily(family)}, "BIZ UDGothic", "IPA Gothic", "Unifont", sans-serif`
    : `"BIZ UDGothic", "IPA Gothic", "Unifont", sans-serif`;

  if (!selected) {
    return { css: '', family, cssFamily: fallbackFamily };
  }

  const extension = selected.path.toLowerCase().endsWith('.otf') ? 'opentype' : 'truetype';
  const data = readFileSync(selected.path).toString('base64');
  return {
    css: `@font-face { font-family: ${quoteCssFontFamily(family)}; src: url("data:font/${extension};base64,${data}") format("${extension}"); }`,
    family,
    cssFamily: fallbackFamily
  };
}

export function systemFontFaceCss(config = {}) {
  return resolveSvgFont(config).css;
}

function quoteCssFontFamily(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function displayName(message) {
  return message.member?.displayName ?? message.author.globalName ?? message.author.username;
}

function formatPrintNumber(printNumber) {
  const value = Number.parseInt(printNumber, 10);
  return Number.isFinite(value) && value > 0 ? `No.${value}` : '';
}

function formatMessageTime(date) {
  const time = formatMessageTimeParts(date);
  return `${time.date}${time.time}`;
}

function formatMessageTimeParts(date) {
  const parts = new Intl.DateTimeFormat('ja-JP', {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZone: 'Asia/Tokyo',
  }).formatToParts(date);
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return {
    date: `${value.year}年${value.month}月${value.day}日（${value.weekday}）`,
    time: `${value.hour}:${value.minute}:${value.second}`,
  };
}

function escapeXml(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

async function extractMessageContent(message, config = {}) {
  const imageItems = [];
  const seenEmojiImages = new Set();
  let inlineEmojiIndex = 0;
  let text = stripCodeMarkers(message.content ?? '');
  const emojiRenderMode = normalizeEmojiRenderMode(config.emojiRenderMode);
  const textAttachmentBlocks = [];

  for (const attachment of valuesOf(message.attachments)) {
    if (isTextAttachment(attachment) && !isImageAttachment(attachment)) {
      textAttachmentBlocks.push(await fetchTextAttachmentBlock(attachment, config));
    }
  }

  if (textAttachmentBlocks.length > 0) {
    text = [text, ...textAttachmentBlocks].filter((part) => part.trim()).join('\n');
  }

  const urls = extractUrls(text);

  text = text.replace(CUSTOM_EMOJI_RE, (_match, name, id) => {
    const item = {
      key: `custom:${id}`,
      label: `[絵文字: :${name}:]`,
      previewLabel: `[絵文字画像: :${name}:]`,
      url: `https://cdn.discordapp.com/emojis/${id}.png?size=128&quality=lossless`,
    };
    if (emojiRenderMode === 'inline_image') {
      inlineEmojiIndex += 1;
      return pushInlineEmojiImage(imageItems, item, inlineEmojiIndex, `:${name}:`);
    }
    if (emojiRenderMode === 'alias_append') {
      pushUniqueEmojiImage(imageItems, seenEmojiImages, item);
    }
    return `:${name}:`;
  });

  const unicodeEmoji = emojiRegex();
  text = text.replace(unicodeEmoji, (emoji) => {
    if (shouldKeepEmojiAsText(emoji)) {
      return emoji;
    }

    const codepointName = emojiCodepointName(emoji);
    const item = {
      key: `unicode:${codepointName}`,
      label: `[絵文字: :emoji_${codepointName}:]`,
      previewLabel: `[絵文字画像: :emoji_${codepointName}:]`,
      urls: twemojiUrls(emoji),
    };
    if (emojiRenderMode === 'inline_image') {
      inlineEmojiIndex += 1;
      return pushInlineEmojiImage(imageItems, item, inlineEmojiIndex, `:emoji_${codepointName}:`);
    }
    if (emojiRenderMode === 'alias_append') {
      pushUniqueEmojiImage(imageItems, seenEmojiImages, item);
    }
    return `:emoji_${codepointName}:`;
  });

  let attachmentImageIndex = 0;
  for (const attachment of valuesOf(message.attachments)) {
    if (isImageAttachment(attachment)) {
      attachmentImageIndex += 1;
      imageItems.push({
        source: 'attachment',
        attachmentIndex: attachmentImageIndex,
        label: `[画像${attachmentImageIndex}: ${attachment.name || attachment.id}]`,
        url: attachment.url,
      });
    }
  }

  for (const embed of valuesOf(message.embeds)) {
    const imageUrl = embed.image?.url ?? embed.thumbnail?.url;
    if (imageUrl) {
      imageItems.push({
        label: '[埋め込み画像]',
        url: imageUrl,
      });
    }
  }

  return { text: text.replace(/[ \t]+\n/g, '\n'), imageItems, urls };
}

function normalizeEmojiRenderMode(value) {
  return ['inline_image', 'alias_append', 'text'].includes(value) ? value : 'inline_image';
}

function shouldKeepEmojiAsText(emoji) {
  return Array.from(emoji).some((char) => TEXT_FALLBACK_EMOJI.has(char.codePointAt(0)));
}

function pushUniqueEmojiImage(imageItems, seenEmojiImages, item) {
  if (seenEmojiImages.has(item.key)) return;
  seenEmojiImages.add(item.key);
  imageItems.push(item);
}

function pushInlineEmojiImage(imageItems, item, index, label) {
  const inlineKey = `emoji${index}`;
  imageItems.push({
    ...item,
    source: 'emoji_inline',
    inlineKey,
  });
  return `\n${inlineImageMarker(inlineKey, label)}\n`;
}

function inlineImageMarker(key, label) {
  return `\u0000INLINEIMAGE:${key}:${label}\u0000`;
}

function formatDiscordMarkdownForPrint(text, options = {}) {
  // The ### heading underline is capped at the Font A column capacity
  // of the configured print width (416 dots -> 34, 384 dots -> 32), so
  // it never wraps on narrower configurations.
  const headingRuleColumns = options.headingRuleColumns ?? 34;
  const codeBlocks = [];
  let formatted = text.replace(/```([a-zA-Z0-9_-]+)?\n?([\s\S]*?)```/g, (_match, language, code) => {
    const index = codeBlocks.length;
    codeBlocks.push(formatCodeBlockLiteral(code));
    return `\u0000CODEBLOCK${index}\u0000`;
  });

  const inlineCodes = [];
  formatted = formatted.replace(/`([^`\n]+)`/g, (_match, code) => {
    const index = inlineCodes.length;
    inlineCodes.push(code);
    return `\u0000INLINECODE${index}\u0000`;
  });

  formatted = formatted
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1 ($2)')
    .replace(/\u0000INLINECODE(\d+)\u0000/g, (_match, index) => inlineCodes[Number(index)] ?? '');

  const lines = formatted.split(/\r?\n/);
  const result = [];
  let multiQuote = false;

  for (const rawLine of lines) {
    let line = rawLine;

    if (line.trim().startsWith('```')) {
      continue;
    }

    if (line.startsWith('>>> ')) {
      multiQuote = true;
      result.push(`> ${line.slice(4)}`);
      continue;
    }

    if (multiQuote) {
      result.push(`> ${line}`);
      continue;
    }

    const heading = line.match(/^(#{1,2})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      const title = heading[2].trim();
      result.push(`\u0000HEADING${level}\u0000${title}`);
      continue;
    }

    const heading3 = line.match(/^###\s+(.+)$/);
    if (heading3) {
      const title = heading3[1].trim();
      result.push(`### ${title}`);
      result.push('-'.repeat(Math.min(displayColumns(title), headingRuleColumns)));
      continue;
    }

    const subtext = line.match(/^-#\s+(.+)$/);
    if (subtext) {
      // Subtext (-#) lines print small (Font B), scoped to those lines only.
      // The rotate180 builder keeps modal state inside each segment, so the
      // small setting no longer leaks to other lines (PR #18, 2026-11-06).
      result.push(`\u0000SMALL\u0000${subtext[1]}`);
      continue;
    }

    const quote = line.match(/^>\s?(.+)$/);
    if (quote) {
      result.push(`> ${quote[1]}`);
      continue;
    }

    const bullet = line.match(/^(\s*)([-*])\s+(.+)$/);
    if (bullet) {
      const indent = ' '.repeat(Math.floor(bullet[1].length / 2) * 2);
      result.push(`${indent}- ${bullet[3]}`);
      continue;
    }

    const numbered = line.match(/^(\s*)(\d+)\.\s+(.+)$/);
    if (numbered) {
      result.push(`${numbered[1]}${numbered[2]}. ${numbered[3]}`);
      continue;
    }

    result.push(line);
  }

  formatted = result.join('\n');
  formatted = formatted.replace(/\u0000CODEBLOCK(\d+)\u0000/g, (_match, index) => codeBlocks[Number(index)] ?? '');
  return formatted;
}

function formatCodeBlockLiteral(code) {
  return code.replace(/\s+$/g, '');
}

function valuesOf(collection) {
  if (!collection) return [];
  if (typeof collection.values === 'function') return Array.from(collection.values());
  if (Array.isArray(collection)) return collection;
  return Object.values(collection);
}

function extractUrls(text) {
  const seen = new Set();
  const urls = [];

  for (const match of text.matchAll(URL_RE)) {
    const url = trimUrl(match[0]);
    if (!seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  }

  return urls;
}

function stripCodeMarkers(text) {
  return String(text ?? '')
    .replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, (_match, code) => code.replace(/\s+$/g, ''))
    .replace(/`([^`\n]+)`/g, '$1');
}

function trimUrl(url) {
  return url.replace(/[.,!?;:、。！？；：]+$/u, '');
}

function isImageAttachment(attachment) {
  if (attachment.contentType?.startsWith('image/')) return true;
  return IMAGE_EXT_RE.test(attachment.name ?? attachment.url ?? '');
}

function isTextAttachment(attachment) {
  if (attachment.contentType?.startsWith('text/')) return true;
  if (['application/json', 'application/xml', 'application/yaml', 'application/x-yaml'].includes(attachment.contentType)) return true;
  return TEXT_EXT_RE.test(attachment.name ?? attachment.url ?? '');
}

async function fetchTextAttachmentBlock(attachment, config) {
  const label = attachment.name || attachment.id || 'text';
  try {
    const bytes = await fetchAttachmentBytes(attachment.url, config.textAttachmentMaxBytes, 'Text attachment');
    return decodeTextAttachment(bytes).replace(/\s+$/g, '');
  } catch (error) {
    console.error(`Failed to print text attachment ${attachment.url}:`, error);
    return `[テキスト取得失敗: ${label} ${error.message}]`;
  }
}

async function fetchImage(url, config) {
  return fetchAttachmentBytes(url, config.imageMaxBytes, 'Image');
}

async function fetchAttachmentBytes(url, maxBytes, label) {
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'discord-printer-bot/0.1',
    },
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`);
  }

  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`${label} is too large: ${contentLength} bytes`);
  }

  const arrayBuffer = await response.arrayBuffer();
  if (arrayBuffer.byteLength > maxBytes) {
    throw new Error(`${label} is too large: ${arrayBuffer.byteLength} bytes`);
  }

  return Buffer.from(arrayBuffer);
}

function decodeTextAttachment(bytes) {
  const withoutBom = stripUtf8Bom(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(withoutBom);
  } catch {
    return new TextDecoder('shift_jis').decode(bytes);
  }
}

function stripUtf8Bom(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return bytes.subarray(3);
  }
  return bytes;
}

async function fetchFirstImage(urls, config) {
  let lastError = null;

  for (const url of urls.filter(Boolean)) {
    try {
      return await fetchImage(url, config);
    } catch (error) {
      lastError = error;
      if (!String(error.message).includes('HTTP 404')) {
        throw error;
      }
    }
  }

  throw lastError ?? new Error('No image URL candidates');
}

function twemojiUrls(emoji) {
  const candidates = [emojiCodepoints(emoji, { keepVariationSelector: true }), emojiCodepoints(emoji, { keepVariationSelector: false })]
    .filter((codepoints) => codepoints.length > 0)
    .map((codepoints) => twemojiAssetUrl(codepoints));

  return Array.from(new Set(candidates));
}

function emojiCodepointName(emoji) {
  return emojiCodepoints(emoji, { keepVariationSelector: false }).join('_');
}

function emojiCodepoints(emoji, { keepVariationSelector }) {
  const codepoints = [];
  for (const symbol of Array.from(emoji)) {
    const codepoint = symbol.codePointAt(0);
    if (!keepVariationSelector && codepoint === 0xfe0f) continue;
    codepoints.push(codepoint.toString(16));
  }
  return codepoints;
}

function twemojiAssetUrl(codepoints) {
  return `https://cdn.jsdelivr.net/gh/twitter/twemoji@14.0.2/assets/72x72/${codepoints.join('-')}.png`;
}

function wrapText(text, maxColumns) {
  return wrapUnicodeText(text, maxColumns, displayColumns);
}

export function displayColumns(text) {
  return Array.from(text).reduce((columns, char) => columns + charWidth(char), 0);
}

function resolveTextImageFont(config = {}) {
  const configuredFamily = config.textImageFontFamily || process.env.TEXT_IMAGE_FONT_FAMILY || 'BIZ UDGothic';
  const requestedPath = config.textImageFontPath || process.env.TEXT_IMAGE_FONT_PATH || '';
  return resolveEmbeddedFont([
    { path: requestedPath, family: configuredFamily },
    { path: '/usr/share/fonts/truetype/morisawa-bizud-gothic/BIZUDGothic-Regular.ttf', family: 'BIZ UDGothic' },
    { path: '/usr/share/fonts/opentype/morisawa-bizud-gothic/BIZUDGothic-Regular.ttf', family: 'BIZ UDGothic' },
    { path: 'C:/Windows/Fonts/BIZ-UDGothicR.ttc', family: 'BIZ UDGothic' },
    { path: '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', family: 'Noto Sans Mono CJK JP' },
    { path: '/usr/share/fonts/opentype/noto/NotoSansCJKjp-Regular.otf', family: 'Noto Sans CJK JP' },
    { path: 'C:/Windows/Fonts/msyh.ttc', family: 'Microsoft YaHei' },
    { path: 'C:/Windows/Fonts/YuGothR.ttc', family: 'Yu Gothic' }
  ], configuredFamily, '"BIZ UDGothic", "Noto Sans Mono CJK JP", "Noto Sans CJK JP", "Microsoft YaHei", "Yu Gothic", "IPA Gothic", "Unifont", monospace');
}

function resolveEmbeddedFont(candidates, configuredFamily, fallbackCssFamily) {
  const selected = candidates.filter((candidate) => candidate.path).find((candidate) => existsSync(candidate.path));
  if (!selected) return { css: '', family: configuredFamily, cssFamily: fallbackCssFamily };
  const extension = selected.path.toLowerCase().endsWith('.otf') ? 'opentype' : 'truetype';
  const data = readFileSync(selected.path).toString('base64');
  return {
    css: `@font-face { font-family: ${quoteCssFontFamily(selected.family)}; src: url("data:font/${extension};base64,${data}") format("${extension}"); }`,
    family: selected.family,
    cssFamily: `${quoteCssFontFamily(selected.family)}, ${fallbackCssFamily}`
  };
}

export function charWidth(char) {
  const codePoint = char.codePointAt(0);
  if (codePoint <= 0x7f) return 1;
  if (codePoint === 0x00a5) return 1;
  if (codePoint >= 0x00c0 && codePoint <= 0x024f) return 1;
  if (codePoint >= 0xff61 && codePoint <= 0xff9f) return 1;
  return 2;
}
