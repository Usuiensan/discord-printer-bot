const MAX_FUNCTION_PAYLOAD_BYTES = 2048;
const MAX_RASTER_WIDTH_BYTES = 72; // 576 dots (80mm paper max)
const MAX_RASTER_HEIGHT_DOTS = 2048;
const MAX_BIT_IMAGE_COLUMNS = 576;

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

/**
 * ESC/POS コマンドの長さ指定（pL pH 等）や終端・規格上限を検証し、
 * プリンタフリーズの原因となる不正・規格外バイト列を検出する。
 */
export function findMalformedRawEscposPatterns(bytes) {
  const errors = [];
  const len = bytes.length;
  let i = 0;

  const need = (count, label) => {
    if (i + count > len) {
      errors.push(`${label} のデータ長不足（必要 ${count} bytes / 残り ${len - i} bytes）`);
      return false;
    }
    return true;
  };

  while (i < len) {
    const b = bytes[i];

    // ESC (0x1B)
    if (b === 0x1b) {
      if (!need(2, 'ESC')) break;
      const cmd = bytes[i + 1];

      if (cmd === 0x28) {
        // ESC ( fn pL pH <payload>
        if (!need(5, 'ESC (')) break;
        const payloadLen = bytes[i + 3] + bytes[i + 4] * 256;
        if (payloadLen > MAX_FUNCTION_PAYLOAD_BYTES) {
          errors.push(`ESC ( のデータ長が規格外です（${payloadLen} bytes > 上限 ${MAX_FUNCTION_PAYLOAD_BYTES} bytes）`);
          break;
        }
        if (!need(5 + payloadLen, `ESC ( (pL/pH=${payloadLen})`)) break;
        i += 5 + payloadLen;
        continue;
      }

      if (cmd === 0x2a) {
        // ESC * m nL nH <data>
        if (!need(5, 'ESC *')) break;
        const m = bytes[i + 2];
        const cols = bytes[i + 3] + bytes[i + 4] * 256;
        const vBytes = (m === 0 || m === 1) ? 1 : ((m === 32 || m === 33) ? 3 : 0);
        if (vBytes === 0) {
          errors.push(`ESC * のモード指定が不正です（m=${m}）`);
          break;
        }
        if (cols === 0 || cols > MAX_BIT_IMAGE_COLUMNS) {
          errors.push(`ESC * の幅が規格外です（${cols} dots > 上限 ${MAX_BIT_IMAGE_COLUMNS}）`);
          break;
        }
        const dataLen = cols * vBytes;
        if (!need(5 + dataLen, `ESC * (data=${dataLen})`)) break;
        i += 5 + dataLen;
        continue;
      }

      if (cmd === 0x44) {
        // ESC D [n1..nk] NUL (max 32 stops)
        let j = i + 2;
        while (j < len && bytes[j] !== 0x00 && j - (i + 2) <= 32) j += 1;
        if (j >= len || bytes[j] !== 0x00) {
          errors.push('ESC D（タブ設定）の終端 00 が見つからないか個数超過です');
          break;
        }
        i = j + 1;
        continue;
      }

      if (cmd === 0x24 || cmd === 0x5c) {
        if (!need(4, `ESC 0x${cmd.toString(16).toUpperCase()}`)) break;
        i += 4;
        continue;
      }

      if (cmd === 0x70) {
        if (!need(5, 'ESC p')) break;
        i += 5;
        continue;
      }

      if (cmd === 0x57) {
        // ESC W xL xH yL yH dxL dxH dyL dyH (10 bytes)
        if (!need(10, 'ESC W')) break;
        i += 10;
        continue;
      }

      if ([0x40, 0x32, 0x4c, 0x53, 0x69, 0x6d].includes(cmd)) {
        i += 2;
        continue;
      }

      if ([0x20, 0x21, 0x2d, 0x33, 0x3d, 0x45, 0x47, 0x4a, 0x4d, 0x52, 0x54, 0x56, 0x61, 0x64, 0x74, 0x7b].includes(cmd)) {
        if (!need(3, `ESC 0x${cmd.toString(16).toUpperCase()}`)) break;
        i += 3;
        continue;
      }

      if (cmd === 0x63) {
        if (!need(4, 'ESC c')) break;
        i += 4;
        continue;
      }

      i += 2;
      continue;
    }

    // FS (0x1C)
    if (b === 0x1c) {
      if (!need(2, 'FS')) break;
      const cmd = bytes[i + 1];

      if (cmd === 0x28) {
        // FS ( fn pL pH <payload>
        if (!need(5, 'FS (')) break;
        const payloadLen = bytes[i + 3] + bytes[i + 4] * 256;
        if (payloadLen > MAX_FUNCTION_PAYLOAD_BYTES) {
          errors.push(`FS ( のデータ長が規格外です（${payloadLen} bytes > 上限 ${MAX_FUNCTION_PAYLOAD_BYTES} bytes）`);
          break;
        }
        if (!need(5 + payloadLen, `FS ( (pL/pH=${payloadLen})`)) break;
        i += 5 + payloadLen;
        continue;
      }

      if (cmd === 0x26 || cmd === 0x2e) {
        i += 2;
        continue;
      }

      if ([0x21, 0x2d, 0x43, 0x53, 0x57].includes(cmd)) {
        const size = cmd === 0x53 ? 4 : 3;
        if (!need(size, `FS 0x${cmd.toString(16).toUpperCase()}`)) break;
        i += size;
        continue;
      }

      i += 2;
      continue;
    }

    // GS (0x1D)
    if (b === 0x1d) {
      if (!need(2, 'GS')) break;
      const cmd = bytes[i + 1];

      if (cmd === 0x28) {
        // GS ( fn pL pH <payload>
        if (!need(5, 'GS (')) break;
        const payloadLen = bytes[i + 3] + bytes[i + 4] * 256;
        if (payloadLen > MAX_FUNCTION_PAYLOAD_BYTES) {
          errors.push(`GS ( のデータ長が規格外です（${payloadLen} bytes > 上限 ${MAX_FUNCTION_PAYLOAD_BYTES} bytes）`);
          break;
        }
        if (!need(5 + payloadLen, `GS ( (pL/pH=${payloadLen})`)) break;
        i += 5 + payloadLen;
        continue;
      }

      if (cmd === 0x76) {
        // GS v 0 m xL xH yL yH <data>
        if (!need(8, 'GS v 0')) break;
        const xBytes = bytes[i + 4] + bytes[i + 5] * 256;
        const yDots = bytes[i + 6] + bytes[i + 7] * 256;
        if (xBytes === 0 || yDots === 0 || xBytes > MAX_RASTER_WIDTH_BYTES || yDots > MAX_RASTER_HEIGHT_DOTS) {
          errors.push(`GS v 0 の画像サイズが規格外です（${xBytes}x${yDots}）`);
          break;
        }
        const dataLen = xBytes * yDots;
        if (!need(8 + dataLen, `GS v 0 (data=${dataLen})`)) break;
        i += 8 + dataLen;
        continue;
      }

      if (cmd === 0x6b) {
        // GS k m ...
        if (!need(3, 'GS k')) break;
        const m = bytes[i + 2];
        if (m <= 6) {
          let j = i + 3;
          while (j < len && bytes[j] !== 0x00 && j - (i + 3) <= 255) j += 1;
          if (j >= len || bytes[j] !== 0x00) {
            errors.push('GS k（バーコード）の終端 00 が見つからないかデータ長超過です');
            break;
          }
          i = j + 1;
          continue;
        }
        if (m >= 65 && m <= 78) {
          if (!need(4, 'GS k')) break;
          const n = bytes[i + 3];
          if (!need(4 + n, `GS k (n=${n})`)) break;
          i += 4 + n;
          continue;
        }
        errors.push(`GS k のバーコード種別が不正です（m=${m}）`);
        break;
      }

      if (cmd === 0x56) {
        // GS V m [n]
        if (!need(3, 'GS V')) break;
        const m = bytes[i + 2];
        if (m === 65 || m === 66) {
          if (!need(4, 'GS V')) break;
          i += 4;
          continue;
        }
        i += 3;
        continue;
      }

      if ([0x4c, 0x50, 0x57, 0x24, 0x5c].includes(cmd)) {
        if (!need(4, `GS 0x${cmd.toString(16).toUpperCase()}`)) break;
        i += 4;
        continue;
      }

      if ([0x21, 0x42, 0x48, 0x49, 0x62, 0x66, 0x68, 0x77].includes(cmd)) {
        if (!need(3, `GS 0x${cmd.toString(16).toUpperCase()}`)) break;
        i += 3;
        continue;
      }

      i += 2;
      continue;
    }

    i += 1;
  }

  return errors;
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

  const malformed = findMalformedRawEscposPatterns(bytes);
  if (malformed.length > 0) {
    throw new Error(`フリーズ防止のため不正なraw ESC/POSを拒否しました: ${malformed.join(', ')}`);
  }

  const userId = message.author?.id;
  const dangerous = findDangerousRawEscposPatterns(bytes);
  const isAdmin = Array.isArray(config.rawEscposAdminUserIds) && config.rawEscposAdminUserIds.includes(userId);
  if (dangerous.length > 0 && !isAdmin) {
    throw new Error(`このraw ESC/POSには制限付きコマンドが含まれます: ${dangerous.join(', ')}`);
  }

  return { bytes };
}
