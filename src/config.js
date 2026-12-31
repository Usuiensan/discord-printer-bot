import 'dotenv/config';
import { resolveDiscordChannelIds } from './channelConfig.js';

if (process.platform === 'win32') {
  throw new Error('WindowsではDiscord Printer Botを起動できません。Proxmox Debian CT上のsystemdサービスを使用してください。');
}

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function boolEnv(name, fallback) {
  const value = process.env[name]?.trim().toLowerCase();
  if (!value) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value);
}

function intEnv(name, fallback) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
}

function nonNegativeIntEnv(name, fallback) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer.`);
  }
  return value;
}

function optionalEnv(name, fallback) {
  const value = process.env[name]?.trim();
  return value || fallback;
}

function portEnv(name, fallback) {
  const value = intEnv(name, fallback);
  if (value > 65535) {
    throw new Error(`${name} must be between 1 and 65535.`);
  }
  return value;
}

function enumEnv(name, fallback, allowed) {
  const value = optionalEnv(name, fallback).toLowerCase();
  if (!allowed.includes(value)) {
    throw new Error(`${name} must be one of: ${allowed.join(', ')}`);
  }
  return value;
}

function listEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) return [];
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function discordChannelIdsEnv() {
  const uniqueIds = resolveDiscordChannelIds(
    process.env.DISCORD_CHANNEL_IDS,
    process.env.DISCORD_CHANNEL_ID
  );
  if (uniqueIds.length === 0) {
    throw new Error('Missing required environment variable: DISCORD_CHANNEL_IDS or DISCORD_CHANNEL_ID');
  }
  return uniqueIds;
}

const urlQrMode = process.env.URL_QR_MODE?.trim()
  ? enumEnv('URL_QR_MODE', 'manual', ['manual', 'auto'])
  : (boolEnv('PRINT_URL_QR', false) ? 'auto' : 'manual');

const printerBackend = process.env.PRINTER_BACKEND?.trim()
  ? enumEnv('PRINTER_BACKEND', 'windows', ['windows', 'bridge', 'linux-usb', 'network', 'epos'])
  : (optionalEnv('PRINT_BRIDGE_URL', '') ? 'bridge' : 'windows');
const networkPrinterHost = optionalEnv('NETWORK_PRINTER_HOST', '');
const eposPrinterHost = optionalEnv('EPOS_PRINTER_HOST', networkPrinterHost);
if (printerBackend === 'network' && !networkPrinterHost) {
  throw new Error('Missing required environment variable: NETWORK_PRINTER_HOST');
}
if (printerBackend === 'epos' && !eposPrinterHost) {
  throw new Error('Missing required environment variable: EPOS_PRINTER_HOST or NETWORK_PRINTER_HOST');
}
const discordChannelIds = discordChannelIdsEnv();
if (boolEnv('CAR_GATEWAY_ENABLED', false) && !optionalEnv('CAR_GATEWAY_TOKEN', '')) {
  throw new Error('Missing required environment variable: CAR_GATEWAY_TOKEN (required when CAR_GATEWAY_ENABLED=1)');
}

export const config = {
  discordToken: requireEnv('DISCORD_TOKEN'),
  guildId: optionalEnv('DISCORD_GUILD_ID', ''),
  channelId: discordChannelIds[0],
  channelIds: discordChannelIds,
  printerMonitorChannelId: optionalEnv('PRINTER_MONITOR_CHANNEL_ID', discordChannelIds[0]),
  printerName: ['linux-usb', 'network', 'epos'].includes(printerBackend)
    ? optionalEnv('PRINTER_NAME', '')
    : requireEnv('PRINTER_NAME'),
  printerBackend,
  printBridgeUrl: optionalEnv('PRINT_BRIDGE_URL', ''),
  printBridgeToken: optionalEnv('PRINT_BRIDGE_TOKEN', ''),
  printBridgeStatusTimeoutMs: intEnv('PRINT_BRIDGE_STATUS_TIMEOUT_MS', 5000),
  printServerEnabled: boolEnv('PRINT_SERVER_ENABLED', false),
  printServerHost: optionalEnv('PRINT_SERVER_HOST', '127.0.0.1'),
  printServerPort: intEnv('PRINT_SERVER_PORT', 8787),
  printServerToken: optionalEnv('PRINT_SERVER_TOKEN', ''),
  carGatewayEnabled: boolEnv('CAR_GATEWAY_ENABLED', false),
  carGatewayHost: optionalEnv('CAR_GATEWAY_HOST', '0.0.0.0'),
  carGatewayPort: portEnv('CAR_GATEWAY_PORT', 8788),
  carGatewayToken: optionalEnv('CAR_GATEWAY_TOKEN', ''),
  carGatewayStatePath: optionalEnv('CAR_GATEWAY_STATE_PATH', 'run/car-gateway.json'),
  carGatewayAckTimeoutMs: intEnv('CAR_GATEWAY_ACK_TIMEOUT_MS', 900000),
  linuxPrinterDevice: optionalEnv('LINUX_PRINTER_DEVICE', '/dev/usb/lp0'),
  linuxStatusEnabled: boolEnv('LINUX_STATUS_ENABLED', true),
  linuxStatusTimeoutMs: intEnv('LINUX_STATUS_TIMEOUT_MS', 1000),
  networkPrinterHost,
  networkPrinterPort: portEnv('NETWORK_PRINTER_PORT', 9100),
  networkPrinterTimeoutMs: intEnv('NETWORK_PRINTER_TIMEOUT_MS', 5000),
  networkStatusEnabled: boolEnv('NETWORK_STATUS_ENABLED', true),
  networkStatusTimeoutMs: intEnv('NETWORK_STATUS_TIMEOUT_MS', 1000),
  eposPrinterHost,
  eposHttpPort: portEnv('EPOS_HTTP_PORT', 80),
  eposDeviceId: optionalEnv('EPOS_DEVICE_ID', 'local_printer'),
  eposTimeoutMs: intEnv('EPOS_TIMEOUT_MS', 10000),
  eposHttpTimeoutMs: intEnv('EPOS_HTTP_TIMEOUT_MS', 15000),
  eposStatusEnabled: boolEnv('EPOS_STATUS_ENABLED', true),
  printRetryAttempts: intEnv('PRINT_RETRY_ATTEMPTS', 8),
  printRetryDelayMs: intEnv('PRINT_RETRY_DELAY_MS', 1500),
  printerMonitorEnabled: boolEnv('PRINTER_MONITOR_ENABLED', true),
  printerMonitorIntervalMs: intEnv('PRINTER_MONITOR_INTERVAL_MS', 5000),
  printerMonitorFailureThreshold: intEnv('PRINTER_MONITOR_FAILURE_THRESHOLD', 3),
  printerMonitorOfflineGraceMs: nonNegativeIntEnv('PRINTER_MONITOR_OFFLINE_GRACE_MS', 600000),
  printerMonitorPostPrintPauseMs: intEnv('PRINTER_MONITOR_POST_PRINT_PAUSE_MS', 5000),
  memberJoinPrintEnabled: boolEnv('MEMBER_JOIN_PRINT_ENABLED', true),
  oposStatusEnabled: boolEnv('OPOS_STATUS_ENABLED', false),
  oposLogicalName: optionalEnv('OPOS_LOGICAL_NAME', ''),
  oposClaimTimeoutMs: intEnv('OPOS_CLAIM_TIMEOUT_MS', 1000),
  printWidthDots: intEnv('PRINT_WIDTH_DOTS', 384),
  cutAfterPrint: boolEnv('CUT_AFTER_PRINT', true),
  printRotate180: boolEnv('PRINT_ROTATE_180', false),
  cutMode: optionalEnv('CUT_MODE', boolEnv('CUT_AFTER_PRINT', true) ? 'partial' : 'none'),
  printHeader: boolEnv('PRINT_HEADER', true),
  mergeSameUserWindowMs: intEnv('MERGE_SAME_USER_WINDOW_MS', 3000),
  printMergeQuietMs: nonNegativeIntEnv('PRINT_MERGE_QUIET_MS', 5000),
  printMergeMaxMs: intEnv('PRINT_MERGE_MAX_MS', 30000),
  printMergeMaxMessages: intEnv('PRINT_MERGE_MAX_MESSAGES', 10),
  printAuthorAvatar: boolEnv('PRINT_AUTHOR_AVATAR', true),
  authorAvatarWidthDots: intEnv('AUTHOR_AVATAR_WIDTH_DOTS', 96),
  printFontPath: optionalEnv('PRINT_FONT_PATH', ''),
  printFontFamily: optionalEnv('PRINT_FONT_FAMILY', 'HeaderFont'),
  textRenderMode: enumEnv('TEXT_RENDER_MODE', 'auto', ['auto', 'text', 'image']),
  textImageFontPath: optionalEnv('TEXT_IMAGE_FONT_PATH', ''),
  textImageFontFamily: optionalEnv('TEXT_IMAGE_FONT_FAMILY', 'BIZ UDGothic'),
  textImageFontSizeDots: intEnv('TEXT_IMAGE_FONT_SIZE_DOTS', 24),
  textImageLineHeightDots: intEnv('TEXT_IMAGE_LINE_HEIGHT_DOTS', 24),
  textImageLineGapDots: nonNegativeIntEnv('TEXT_IMAGE_LINE_GAP_DOTS', 0),
  textImageDitherMode: enumEnv('TEXT_IMAGE_DITHER_MODE', 'threshold', ['ordered', 'threshold']),
  textImageThreshold: intEnv('TEXT_IMAGE_THRESHOLD', 170),
  cutFeedLines: intEnv('CUT_FEED_LINES', 3),
  imageDitherMode: optionalEnv('IMAGE_DITHER_MODE', 'ordered'),
  imageMaxBytes: intEnv('IMAGE_MAX_BYTES', 32 * 1024 * 1024),
  textAttachmentMaxBytes: intEnv('TEXT_ATTACHMENT_MAX_BYTES', 256 * 1024),
  urlQrMode,
  printUrlQr: urlQrMode === 'auto',
  emojiRenderMode: enumEnv('EMOJI_RENDER_MODE', 'inline_image', ['inline_image', 'alias_append', 'text']),
  emojiImageWidthDots: intEnv('EMOJI_IMAGE_WIDTH_DOTS', 96),
  qrModuleSize: intEnv('QR_MODULE_SIZE', 6),
  qrErrorCorrection: optionalEnv('QR_ERROR_CORRECTION', 'M'),
  barcodeHri: optionalEnv('BARCODE_HRI', 'below'),
  messageCommandPrefix: optionalEnv('MESSAGE_COMMAND_PREFIX', '!'),
  rawEscposUserIds: listEnv('RAW_ESCPOS_USER_IDS'),
  rawEscposAdminUserIds: listEnv('RAW_ESCPOS_ADMIN_USER_IDS'),
  rawEscposMaxBytes: intEnv('RAW_ESCPOS_MAX_BYTES', 4096),
  printedReaction: optionalEnv('PRINTED_REACTION', '✅'),
  printNearEndReaction: optionalEnv('PRINT_NEAR_END_REACTION', '🧻'),
  printErrorReaction: optionalEnv('PRINT_ERROR_REACTION', '⚠️'),
  aiChatEnabled: boolEnv('AI_CHAT_ENABLED', false),
  aiThinkingReaction: optionalEnv('AI_THINKING_REACTION', '🤔'),
  aiErrorReaction: optionalEnv('AI_ERROR_REACTION', '⚠️'),
  aiChatTimeoutMs: intEnv('AI_CHAT_TIMEOUT_MS', 300000),
  aiFastTimeoutMs: intEnv('AI_FAST_TIMEOUT_MS', intEnv('AI_CHAT_TIMEOUT_MS', 300000)),
  aiThinkTimeoutMs: intEnv('AI_THINK_TIMEOUT_MS', 1200000),
  aiThinkProgressIntervalMs: intEnv('AI_THINK_PROGRESS_INTERVAL_MS', 2500),
  aiThinkProgressMaxChars: intEnv('AI_THINK_PROGRESS_MAX_CHARS', 800),
  aiChatHistoryMessages: intEnv('AI_CHAT_HISTORY_MESSAGES', 12),
  aiSystemPromptFile: optionalEnv('AI_SYSTEM_PROMPT_FILE', ''),
  ollamaUrl: optionalEnv('OLLAMA_URL', 'http://127.0.0.1:11434'),
  ollamaModel: optionalEnv('OLLAMA_MODEL', 'qwen3:8b'),
  ollamaThink: boolEnv('OLLAMA_THINK', true),
  ollamaKeepAlive: optionalEnv('OLLAMA_KEEP_ALIVE', '10m'),
  printCatchupEnabled: boolEnv('PRINT_CATCHUP_ENABLED', true),
  printCatchupMaxMessages: intEnv('PRINT_CATCHUP_MAX_MESSAGES', 30),
  printCatchupMaxAgeMs: intEnv('PRINT_CATCHUP_MAX_AGE_MS', 24 * 60 * 60 * 1000),
  printHistoryPath: optionalEnv('PRINT_HISTORY_PATH', 'run/print-history.json')
};
