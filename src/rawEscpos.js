export function parseRawEscposHexPayload(value) {
  const withoutCodeFence = String(value ?? '')
    .trim()
    .replace(/^```[^\r\n]*\r?\n?/i, '')
    .replace(/\r?\n?```\s*$/i, '');
  const normalizedInput = withoutCodeFence.replace(/0x/gi, '');
  if (/[^0-9a-fA-F\s,;:_-]/.test(normalizedInput)) {
    throw new Error('raw ESC/POS は16進数と区切り文字だけで指定してください。コメントや通常文字は入れられません。');
  }
  const normalized = normalizedInput.replace(/[^0-9a-fA-F]/g, '');

  if (normalized.length === 0) return Buffer.alloc(0);
  if (normalized.length % 2 !== 0) {
    throw new Error('16進数の桁数が奇数です。1 byte は2桁で指定してください。');
  }
  return Buffer.from(normalized, 'hex');
}

export function findDangerousRawEscposPatterns(bytes) {
  const findings = new Set();
  for (let index = 0; index < bytes.length - 1; index += 1) {
    const a = bytes[index];
    const b = bytes[index + 1];
    const c = bytes[index + 2];
    const d = bytes[index + 3];
    if (a === 0x10 && (b === 0x04 || b === 0x05)) findings.add('DLE realtime/status');
    if (a === 0x1b && b === 0x3d) findings.add('ESC = peripheral select');
    if (a === 0x1b && b === 0x63 && [0x33, 0x34, 0x35].includes(c)) findings.add('ESC c device setting');
    if (a === 0x1d && b === 0x49) findings.add('GS I printer ID/status');
    if (a === 0x1d && b === 0x28 && c === 0x45) findings.add('GS ( E user setting/NV');
    if (a === 0x1c && b === 0x28 && c === 0x45) findings.add('FS ( E user setting/NV');
    if (a === 0x1d && b === 0x28 && c === 0x4c && isNvGraphicsFunction(d)) findings.add('GS ( L NV graphics');
  }
  return Array.from(findings);
}

function isNvGraphicsFunction(value) {
  return [0x30, 0x31, 0x32, 0x33, 0x40, 0x41, 0x42].includes(value);
}

export function parseRawEscposMessageCommand(message, config) {
  const rawContent = String(message.content ?? '').trim();
  const unwrapped = rawContent
    .replace(/^```[^\r\n]*\r?\n?/i, '')
    .replace(/\r?\n?```\s*$/i, '')
    .trimStart();
  const prefix = config.messageCommandPrefix ?? '!';
  if (!unwrapped.startsWith(prefix)) return null;

  const body = unwrapped.slice(prefix.length).trim();
  const match = body.match(/^(?:raw-escpos|escpos-raw|raw)\b\s*([\s\S]*)$/i);
  if (!match) return null;

  const bytes = parseRawEscposHexPayload(match[1]);
  if (bytes.length === 0) {
    throw new Error(`使い方: ${prefix}raw-escpos 1B4048656C6C6F0A`);
  }
  const maxBytes = config.rawEscposMaxBytes ?? 4096;
  if (bytes.length > maxBytes) {
    throw new Error(`raw ESC/POS は最大 ${maxBytes} bytes までです。`);
  }

  const userId = message.author?.id;
  const dangerous = findDangerousRawEscposPatterns(bytes);
  const isAdmin = Array.isArray(config.rawEscposAdminUserIds) && config.rawEscposAdminUserIds.includes(userId);
  if (dangerous.length > 0 && !isAdmin) {
    throw new Error(`このraw ESC/POSには制限付きコマンドが含まれます: ${dangerous.join(', ')}`);
  }

  return { bytes };
}
