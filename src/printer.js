import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { mkdir, open, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConnection } from 'node:net';
import os from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const RAW_PRINT_SCRIPT = join(__dirname, '..', 'tools', 'rawprint.ps1');
const PRINTER_STATUS_SCRIPT = join(__dirname, '..', 'tools', 'printer-status.ps1');
const OPOS_STATUS_SCRIPT = join(__dirname, '..', 'tools', 'opos-status.ps1');
const RETRYABLE_PRINTER_PROBLEMS = new Set([
  // 状態取得そのものが失敗した（応答なし等）場合。プリンターが実際に
  // オフラインと報告した場合（HARD側の「オフライン」）とは区別する。
  // 印刷直後は印字中で状態応答が遅れることがあり、これをオフライン＝
  // 印刷失敗と誤報しないため。
  '状態不明',
  'エラー',
  '印刷中止中',
  '印刷ジョブ処理中',
  'I/O待ち',
  '使用不可'
]);
const HARD_PRINTER_PROBLEMS = new Set([
  'オフライン',
  '一時停止中',
  '用紙不足',
  '用紙切れ',
  'トナー不足',
  'トナー切れ',
  'ドア/カバーオープン',
  'カバーオープン',
  '紙詰まり',
  'サービス要求',
  '排紙トレイ満杯',
  '手動給紙待ち'
]);
const WARNING_ONLY_PRINTER_PROBLEMS = new Set([
  'レシート用紙残量少'
]);
const ESCPOS_STATUS_REQUESTS = [
  ['printer', 1],
  ['offline', 2],
  ['error', 3],
  ['paper', 4]
];

let deviceAccessQueue = Promise.resolve();

let activePrintCount = 0;

export function isPrintInProgress() {
  return activePrintCount > 0;
}

function withDeviceAccess(operation) {
  const run = deviceAccessQueue.then(operation);
  deviceAccessQueue = run.catch(() => {});
  return run;
}

export async function sendRawToPrinter(bytes, printerName, options = {}) {
  return withDeviceAccess(async () => {
    activePrintCount += 1;
    try {
      return await sendRawToPrinterNow(bytes, printerName, options);
    } finally {
      activePrintCount -= 1;
    }
  });
}

async function sendRawToPrinterNow(bytes, printerName, options = {}) {
  const backend = resolvePrinterBackend(options);
  if (backend === 'bridge') {
    await sendRawToPrintBridge(bytes, printerName, options);
    return;
  }
  if (backend === 'linux-usb') {
    await sendRawToLinuxUsbPrinterNow(bytes, options);
    return;
  }
  if (backend === 'network') {
    await sendRawToNetworkPrinterNow(bytes, options);
    return;
  }
  if (backend === 'epos') {
    await sendRawToEposPrinterNow(bytes, options);
    return;
  }

  await sendRawToLocalPrinterNow(bytes, printerName, options);
}

function resolvePrinterBackend(options = {}) {
  if (options.printerBackend) return options.printerBackend;
  if (options.printBridgeUrl) return 'bridge';
  return 'windows';
}

export async function sendRawToLocalPrinter(bytes, printerName, options = {}) {
  return withDeviceAccess(() => sendRawToLocalPrinterNow(bytes, printerName, options));
}

async function sendRawToLocalPrinterNow(bytes, printerName, options = {}) {
  const dir = join(os.tmpdir(), 'discord-printer-bot');
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, `${randomUUID()}.bin`);
  await writeFile(filePath, bytes);

  try {
    await retryPrintOperation(async () => {
      await assertPrinterReadyNow(printerName, options);
      await runPowerShell([
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        RAW_PRINT_SCRIPT,
        '-PrinterName',
        printerName,
        '-Path',
        filePath,
        '-DocumentName',
        'Discord message'
      ]);
    }, options);
    await waitForPrinterSettled(printerName, options);
  } finally {
    await rm(filePath, { force: true });
  }
}

export async function assertPrinterReady(printerName, options = {}) {
  return withDeviceAccess(() => assertPrinterReadyNow(printerName, options));
}

async function assertPrinterReadyNow(printerName, options = {}) {
  const problems = (await checkPrinterProblemsNow(printerName, options))
    .filter((problem) => !WARNING_ONLY_PRINTER_PROBLEMS.has(problem));
  if (problems.length > 0) {
    throw printerStatusError('プリンタエラー', problems);
  }
}

export async function checkPrinterProblems(printerName, options = {}) {
  return withDeviceAccess(() => checkPrinterProblemsNow(printerName, options));
}

async function checkPrinterProblemsNow(printerName, options = {}) {
  const backend = resolvePrinterBackend(options);
  if (backend === 'bridge') {
    return checkPrintBridgeProblems(printerName, options);
  }
  if (backend === 'linux-usb') {
    return checkLinuxUsbPrinterProblems(options);
  }
  if (backend === 'network') {
    return checkNetworkPrinterProblems(options);
  }
  if (backend === 'epos') {
    return checkEposPrinterProblems(options);
  }

  return checkLocalPrinterProblemsNow(printerName, options);
}

export async function repairPrinterConnection(printerName, options = {}) {
  return withDeviceAccess(() => repairPrinterConnectionNow(printerName, options));
}

async function repairPrinterConnectionNow(printerName, options = {}) {
  const backend = resolvePrinterBackend(options);
  if (backend === 'network') {
    const target = resolveNetworkPrinterTarget(options);
    try {
      const status = await getNetworkPrinterStatus(options);
      return {
        backend,
        devicePath: `${target.host}:${target.port}`,
        problems: describeEscposRealtimeStatus(status)
      };
    } catch (error) {
      throw new Error(`ネットワークプリンターへ接続できませんでした: ${error.message}`);
    }
  }
  if (backend === 'epos') {
    const target = resolveEposPrinterTarget(options);
    try {
      const result = await postEposPrint(Buffer.alloc(0), options);
      const problems = describeEposResultProblems(result);
      return {
        backend,
        devicePath: `${target.host}:${target.httpPort}/${target.deviceId}`,
        problems
      };
    } catch (error) {
      throw new Error(`ePOSプリンターへ接続できませんでした: ${error.message}`);
    }
  }
  if (backend !== 'linux-usb') {
    const problems = await checkPrinterProblemsNow(printerName, options);
    return { backend, devicePath: null, problems };
  }

  const candidates = await linuxPrinterDeviceCandidates(options);
  let lastError = null;
  for (const devicePath of candidates) {
    try {
      const status = await getLinuxUsbPrinterStatus({ ...options, linuxPrinterDevice: devicePath });
      options.linuxPrinterDevice = devicePath;
      return { backend: 'linux-usb', devicePath, problems: describeEscposRealtimeStatus(status) };
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error(`Linux USBプリンターを検出できませんでした: ${lastError?.message ?? 'デバイスがありません'}`);
}

export async function verifyPrinterCanBeEjected(printerName, options = {}) {
  return withDeviceAccess(async () => {
    const problems = await checkPrinterProblemsNow(printerName, options);
    return { backend: resolvePrinterBackend(options), problems };
  });
}

export async function sendRawToLinuxUsbPrinter(bytes, options = {}) {
  return withDeviceAccess(() => sendRawToLinuxUsbPrinterNow(bytes, options));
}

async function sendRawToLinuxUsbPrinterNow(bytes, options = {}) {
  await retryPrintOperation(async () => {
    await assertPrinterReadyNow('', options);
    await writeLinuxUsbDevice(resolveLinuxPrinterDevice(options), bytes);
  }, options);
  await waitForPrinterSettled('', options);
}

export async function sendRawToNetworkPrinter(bytes, options = {}) {
  return withDeviceAccess(() => sendRawToNetworkPrinterNow(bytes, options));
}

async function sendRawToNetworkPrinterNow(bytes, options = {}) {
  await retryPrintOperation(async () => {
    await assertPrinterReadyNow('', options);
    await writeNetworkPrinter(bytes, options);
  }, options);
  await waitForPrinterSettled('', options);
}

export async function sendRawToEposPrinter(bytes, options = {}) {
  return withDeviceAccess(() => sendRawToEposPrinterNow(bytes, options));
}

async function sendRawToEposPrinterNow(bytes, options = {}) {
  await retryPrintOperation(async () => {
    await assertPrinterReadyNow('', options);
    const result = await postEposPrint(bytes, options);
    if (result.success && result.printJobId && (result.status & 0x00000002) === 0) {
      const error = new Error('ePOS印刷はスプーラー登録のみで完了未確認です。再送せず紙面を確認してください');
      error.retryable = false;
      throw error;
    }
    if (!result.success) {
      const problems = describeEposStatus(result.status);
      const detail = [result.code, ...problems].filter(Boolean).join(' / ');
      const error = new Error(`ePOS印刷に失敗しました${detail ? `: ${detail}` : ''}`);
      error.retryable = false;
      error.printerProblems = problems;
      throw error;
    }
  }, options);
}

async function checkLinuxUsbPrinterProblems(options = {}) {
  if (options.linuxStatusEnabled === false) return [];
  try {
    const status = await getLinuxUsbPrinterStatus(options);
    return describeEscposRealtimeStatus(status);
  } catch (error) {
    console.warn(`Linux USB printer status check failed: ${error.message}`);
    return ['状態不明'];
  }
}

async function checkNetworkPrinterProblems(options = {}) {
  if (options.networkStatusEnabled === false) return [];
  try {
    const status = await getNetworkPrinterStatus(options);
    return describeEscposRealtimeStatus(status);
  } catch (error) {
    console.warn(`Network printer status check failed: ${error.message}`);
    return ['状態不明'];
  }
}

async function checkEposPrinterProblems(options = {}) {
  if (options.eposStatusEnabled === false) return [];
  try {
    const result = await postEposPrint(Buffer.alloc(0), options);
    return describeEposResultProblems(result);
  } catch (error) {
    console.warn(`ePOS printer status check failed: ${error.message}`);
    return ['状態不明'];
  }
}

export async function checkLocalPrinterProblems(printerName, options = {}) {
  return withDeviceAccess(() => checkLocalPrinterProblemsNow(printerName, options));
}

async function checkLocalPrinterProblemsNow(printerName, options = {}) {
  if (options.oposStatusEnabled && options.oposLogicalName) {
    try {
      const oposStatus = await getOposStatus(options.oposLogicalName, options.oposClaimTimeoutMs);
      const oposProblems = describeOposProblems(oposStatus);
      if (oposProblems.length > 0) {
        return oposProblems;
      }
      return [];
    } catch (error) {
      if (!isOposExclusiveAccessError(error)) {
        console.warn(`OPOS printer status check failed: ${error.message}`);
      }
    }
  }

  let status;
  try {
    status = await getPrinterStatus(printerName);
  } catch (error) {
    console.warn(`Printer status check skipped: ${error.message}`);
    return [];
  }

  return describePrinterProblems(status);
}

async function sendRawToPrintBridge(bytes, printerName, options) {
  const response = await fetch(printBridgeUrl(options, '/print'), {
    method: 'POST',
    headers: printBridgeHeaders(options, {
      'content-type': 'application/json'
    }),
    body: JSON.stringify({
      printerName,
      data: Buffer.from(bytes).toString('base64'),
      options: remotePrintOptions(options)
    })
  });

  const body = await readJsonResponse(response);
  if (!response.ok) {
    throw printBridgeError(response, body);
  }
}

async function writeLinuxUsbDevice(devicePath, bytes) {
  const handle = await open(devicePath, 'w');
  try {
    await handle.write(Buffer.from(bytes), 0, bytes.length);
  } finally {
    await handle.close();
  }
}

async function getLinuxUsbPrinterStatus(options = {}) {
  const devicePath = resolveLinuxPrinterDevice(options);
  const timeoutMs = Math.max(100, Number.parseInt(options.linuxStatusTimeoutMs ?? 1000, 10) || 1000);
  const flags = fsConstants.O_RDWR | fsConstants.O_NONBLOCK;
  const handle = await openPrinterDevice(devicePath, flags);
  try {
    const status = {};
    for (const [name, request] of ESCPOS_STATUS_REQUESTS) {
      status[name] = await readEscposRealtimeStatusByte(handle, request, timeoutMs);
    }
    return status;
  } finally {
    await handle.close();
  }
}

async function openPrinterDevice(devicePath, flags) {
  // usblp は同時オープンを1つしか許さないため、監視チェック等との
  // 一瞬の競合 (EBUSY) では即オフライン扱いにせず短くリトライする。
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await open(devicePath, flags);
    } catch (error) {
      if (error?.code !== 'EBUSY' || attempt >= 10) throw error;
      await sleep(150);
    }
  }
}

async function readEscposRealtimeStatusByte(handle, request, timeoutMs) {
  const startedAt = Date.now();
  const readBuffer = Buffer.alloc(1);
  await handle.write(Buffer.from([0x10, 0x04, request]), 0, 3);

  while (Date.now() - startedAt < timeoutMs) {
    try {
      const result = await handle.read(readBuffer, 0, 1, null);
      if (result.bytesRead === 1) return readBuffer[0];
    } catch (error) {
      if (!['EAGAIN', 'EWOULDBLOCK'].includes(error.code)) throw error;
    }
    await sleep(20);
  }

  throw new Error(`ESC/POS status response timed out for DLE EOT ${request}`);
}

export function describeEscposRealtimeStatus(status) {
  const problems = [];
  const printer = Number(status.printer ?? 0);
  const offline = Number(status.offline ?? 0);
  const error = Number(status.error ?? 0);
  const paper = Number(status.paper ?? 0);

  if ((printer & 0x08) !== 0 || (offline & 0x08) !== 0) problems.push('オフライン');
  if ((offline & 0x04) !== 0) problems.push('カバーオープン');
  if ((offline & 0x20) !== 0) problems.push('用紙切れ');
  if ((offline & 0x40) !== 0) problems.push('エラー');
  if ((error & 0x08) !== 0) problems.push('紙詰まり');
  if ((error & 0x20) !== 0) problems.push('サービス要求');
  if ((paper & 0x0c) !== 0) problems.push('レシート用紙残量少');
  if ((paper & 0x60) !== 0) problems.push('用紙切れ');

  return Array.from(new Set(problems));
}

function resolveLinuxPrinterDevice(options = {}) {
  return options.linuxPrinterDevice || '/dev/usb/lp0';
}

export async function linuxPrinterDeviceCandidates(options = {}) {
  const configured = resolveLinuxPrinterDevice(options);
  const candidates = [configured];
  try {
    const names = await readdir('/dev/usb');
    for (const name of names.sort()) {
      if (/^lp\d+$/.test(name)) candidates.push(`/dev/usb/${name}`);
    }
  } catch {
    // The configured path is still useful when /dev/usb is unavailable.
  }
  return Array.from(new Set(candidates));
}

function positiveIntOption(value, fallback) {
  const parsed = Number.parseInt(value ?? fallback, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizePrinterHost(value) {
  return String(value ?? '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '');
}

function resolveNetworkPrinterTarget(options = {}) {
  const host = normalizePrinterHost(options.networkPrinterHost);
  if (!host) {
    const error = new Error('NETWORK_PRINTER_HOST is required for network printer backend');
    error.retryable = false;
    throw error;
  }
  const port = positiveIntOption(options.networkPrinterPort, 9100);
  if (port > 65535) {
    const error = new Error('NETWORK_PRINTER_PORT must be between 1 and 65535');
    error.retryable = false;
    throw error;
  }
  return { host, port };
}

function resolveEposPrinterTarget(options = {}) {
  const host = normalizePrinterHost(options.eposPrinterHost || options.networkPrinterHost);
  if (!host) {
    const error = new Error('EPOS_PRINTER_HOST or NETWORK_PRINTER_HOST is required for epos printer backend');
    error.retryable = false;
    throw error;
  }
  const httpPort = positiveIntOption(options.eposHttpPort, 80);
  if (httpPort > 65535) {
    const error = new Error('EPOS_HTTP_PORT must be between 1 and 65535');
    error.retryable = false;
    throw error;
  }
  return {
    host,
    httpPort,
    deviceId: String(options.eposDeviceId || 'local_printer').trim() || 'local_printer',
    timeoutMs: positiveIntOption(options.eposTimeoutMs, 10000),
    httpTimeoutMs: positiveIntOption(options.eposHttpTimeoutMs, 15000)
  };
}

function connectTcpPrinter(target, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: target.host, port: target.port });
    const timer = setTimeout(() => {
      const error = new Error(`connection timed out after ${timeoutMs}ms`);
      error.code = 'ETIMEDOUT';
      socket.destroy(error);
    }, timeoutMs);
    const onError = (error) => {
      clearTimeout(timer);
      reject(error);
    };
    socket.once('error', onError);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.removeListener('error', onError);
      resolve(socket);
    });
  });
}

export function parseEscposRealtimeStatusBytes(bytes) {
  const buffer = Buffer.from(bytes);
  if (buffer.length < ESCPOS_STATUS_REQUESTS.length) {
    throw new Error(`ESC/POS status response too short: ${buffer.length} byte(s)`);
  }
  const status = {};
  ESCPOS_STATUS_REQUESTS.forEach(([name], index) => {
    const byte = buffer[index];
    if ((byte & 0x93) !== 0x12) {
      throw new Error(`Invalid ESC/POS status byte for ${name}: 0x${byte.toString(16).padStart(2, '0')}`);
    }
    status[name] = byte;
  });
  return status;
}

async function getNetworkPrinterStatus(options = {}) {
  const target = resolveNetworkPrinterTarget(options);
  const timeoutMs = positiveIntOption(options.networkStatusTimeoutMs, 1000);
  const socket = await connectTcpPrinter(target, timeoutMs);
  try {
    const received = [];
    let notify = null;
    let socketError = null;
    socket.on('data', (chunk) => {
      received.push(...chunk);
      notify?.();
    });
    socket.on('error', (error) => {
      socketError = error;
      notify?.();
    });
    socket.on('close', () => notify?.());

    for (const [, request] of ESCPOS_STATUS_REQUESTS) {
      const expected = received.length + 1;
      socket.write(Buffer.from([0x10, 0x04, request]));
      const deadline = Date.now() + timeoutMs;
      while (received.length < expected) {
        if (socketError) throw socketError;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`ESC/POS status response timed out for DLE EOT ${request}`);
        }
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, remaining);
          notify = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        notify = null;
      }
    }
    return parseEscposRealtimeStatusBytes(received.slice(0, ESCPOS_STATUS_REQUESTS.length));
  } finally {
    socket.destroy();
  }
}

async function writeNetworkPrinter(bytes, options = {}) {
  const target = resolveNetworkPrinterTarget(options);
  const timeoutMs = positiveIntOption(options.networkPrinterTimeoutMs, 5000);
  let socket;
  try {
    socket = await connectTcpPrinter(target, timeoutMs);
  } catch (cause) {
    const error = new Error(
      `ネットワークプリンターへ接続できませんでした (${target.host}:${target.port}): ${cause.message}`
    );
    error.retryable = true;
    error.cause = cause;
    throw error;
  }

  const payload = Buffer.from(bytes);
  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const error = new Error(`送信が${timeoutMs}ms以内に完了しませんでした`);
        error.code = 'ETIMEDOUT';
        socket.destroy(error);
        reject(error);
      }, timeoutMs);
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      };
      socket.once('error', fail);
      // ここから先は印刷データが届いている可能性があるため、失敗しても再送しない。
      socket.write(payload, (writeError) => {
        if (writeError) {
          fail(writeError);
          return;
        }
        socket.end(() => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        });
      });
    });
  } catch (cause) {
    const error = new Error(
      `ネットワーク印刷の結果が不明です。再送せず紙面を確認してください (${target.host}:${target.port}): ${cause.message}`
    );
    error.retryable = false;
    error.cause = cause;
    throw error;
  } finally {
    socket.destroy();
  }
}

export function buildEposPrintRequest(bytes) {
  const payload = Buffer.from(bytes);
  const print = payload.length === 0
    ? '<epos-print xmlns="http://www.epson-pos.com/schemas/2011/03/epos-print"/>'
    : '<epos-print xmlns="http://www.epson-pos.com/schemas/2011/03/epos-print">'
      + `<command>${payload.toString('hex')}</command></epos-print>`;
  return '<?xml version="1.0" encoding="utf-8"?>'
    + '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">'
    + `<s:Body>${print}</s:Body></s:Envelope>`;
}

function decodeXmlAttribute(value) {
  return String(value ?? '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function parseEposPrintResponse(xml) {
  const text = String(xml ?? '').replace(/<!--[\s\S]*?-->/g, '');
  const body = text.match(/<(?:[A-Za-z_][\w.-]*:)?Body\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?Body\s*>/i);
  const scope = body ? body[1] : '';
  const responseTag = scope.match(/<(?:[A-Za-z_][\w.-]*:)?response\b([^>]*)\/?\s*>/i);
  if (!responseTag) {
    throw new Error('ePOS response element was not found');
  }
  const attributes = {};
  for (const match of responseTag[1].matchAll(/([A-Za-z_][\w.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attributes[match[1].toLowerCase()] = decodeXmlAttribute(match[2] ?? match[3] ?? '');
  }
  const successRaw = String(attributes.success ?? '').trim().toLowerCase();
  if (!['true', '1', 'false', '0'].includes(successRaw)) {
    throw new Error(`Invalid ePOS success value: ${attributes.success ?? '(missing)'}`);
  }
  const statusRaw = String(attributes.status ?? '0').trim();
  const status = /^0x[0-9a-f]+$/i.test(statusRaw)
    ? Number.parseInt(statusRaw, 16)
    : Number(statusRaw);
  if (!Number.isFinite(status)) {
    throw new Error(`Invalid ePOS status value: ${attributes.status}`);
  }
  return {
    success: successRaw === 'true' || successRaw === '1',
    code: attributes.code ?? '',
    status: status >>> 0,
    battery: attributes.battery ?? '',
    printJobId: attributes.printjobid ?? ''
  };
}

export function describeEposStatus(status) {
  const value = Number(status ?? 0) >>> 0;
  const problems = [];
  if ((value & 0x00000001) !== 0) problems.push('オフライン');
  if ((value & 0x00000008) !== 0) problems.push('オフライン');
  if ((value & 0x00000020) !== 0) problems.push('カバーオープン');
  if ((value & 0x00000100) !== 0) problems.push('使用不可');
  if ((value & 0x00000400) !== 0) problems.push('サービス要求');
  if ((value & 0x00000800) !== 0) problems.push('サービス要求');
  if ((value & 0x00002000) !== 0) problems.push('サービス要求');
  if ((value & 0x00004000) !== 0) problems.push('エラー');
  if ((value & 0x00020000) !== 0) problems.push('レシート用紙残量少');
  if ((value & 0x00080000) !== 0) problems.push('用紙切れ');
  if ((value & 0x80000000) !== 0) problems.push('使用不可');
  return Array.from(new Set(problems));
}

function describeEposResultProblems(result) {
  const problems = describeEposStatus(result.status);
  if (!result.success) {
    problems.push(result.code ? `ePOSエラー: ${result.code}` : 'ePOSエラー');
  }
  return Array.from(new Set(problems));
}

async function postEposPrint(bytes, options = {}) {
  const target = resolveEposPrinterTarget(options);
  const url = new URL(`http://${target.host}/cgi-bin/epos/service.cgi`);
  url.port = String(target.httpPort);
  url.searchParams.set('devid', target.deviceId);
  url.searchParams.set('timeout', String(target.timeoutMs));
  const httpTimeoutMs = Math.max(target.httpTimeoutMs, target.timeoutMs + 1000);
  const isPrintData = Buffer.from(bytes).length > 0;

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'text/xml; charset=utf-8',
        soapaction: '""'
      },
      body: buildEposPrintRequest(bytes),
      redirect: 'manual',
      signal: AbortSignal.timeout(httpTimeoutMs)
    });
  } catch (cause) {
    const causeCode = cause?.cause?.code ?? cause?.code;
    const notSent = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(causeCode);
    const error = new Error(
      isPrintData && !notSent
        ? `ePOS印刷の結果が不明です。再送せず紙面を確認してください: ${cause.message}`
        : `ePOSプリンターへ接続できませんでした: ${cause.message}`
    );
    error.retryable = notSent;
    error.cause = cause;
    throw error;
  }

  const body = await response.text();
  if (!response.ok) {
    const error = new Error(`ePOS HTTP ${response.status} ${response.statusText}`.trim());
    error.retryable = false;
    throw error;
  }
  try {
    return parseEposPrintResponse(body);
  } catch (cause) {
    const error = new Error(
      isPrintData
        ? `ePOS印刷の結果が不明です。再送せず紙面を確認してください: ${cause.message}`
        : `ePOS応答を解析できませんでした: ${cause.message}`
    );
    error.retryable = false;
    error.cause = cause;
    throw error;
  }
}

async function checkPrintBridgeProblems(printerName, options) {
  const url = printBridgeUrl(options, '/status');
  url.searchParams.set('printerName', printerName);
  const response = await fetch(url, {
    headers: printBridgeHeaders(options),
    signal: AbortSignal.timeout(positiveIntOption(options.printBridgeStatusTimeoutMs, 5000))
  });
  const body = await readJsonResponse(response);

  if (!response.ok) {
    throw printBridgeError(response, body);
  }

  return Array.isArray(body.problems) ? body.problems : [];
}

function printBridgeUrl(options, path) {
  return new URL(path, ensureTrailingSlash(options.printBridgeUrl));
}

function ensureTrailingSlash(value) {
  return String(value).endsWith('/') ? String(value) : `${value}/`;
}

function printBridgeHeaders(options, headers = {}) {
  const token = options.printBridgeToken;
  return token ? { ...headers, authorization: `Bearer ${token}` } : headers;
}

function remotePrintOptions(options) {
  return {
    printRetryAttempts: options.printRetryAttempts,
    printRetryDelayMs: options.printRetryDelayMs,
    oposStatusEnabled: options.oposStatusEnabled,
    oposLogicalName: options.oposLogicalName,
    oposClaimTimeoutMs: options.oposClaimTimeoutMs
  };
}

async function readJsonResponse(response) {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { error: text };
  }
}

function printBridgeError(response, body) {
  const message = body?.error || body?.message || `print bridge returned HTTP ${response.status}`;
  const error = new Error(message);
  if (Array.isArray(body?.printerProblems)) error.printerProblems = body.printerProblems;
  if (typeof body?.retryable === 'boolean') error.retryable = body.retryable;
  return error;
}

async function retryPrintOperation(operation, options) {
  const attempts = Math.max(1, Number.parseInt(options.printRetryAttempts ?? 8, 10) || 8);
  const delayMs = Math.max(100, Number.parseInt(options.printRetryDelayMs ?? 1500, 10) || 1500);
  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!isRetryablePrintError(error) || attempt >= attempts) {
        throw error;
      }

      const waitMs = delayMs * attempt;
      console.warn(`Printer busy or not ready; retrying ${attempt}/${attempts - 1} in ${waitMs}ms: ${error.message}`);
      if (typeof options.onRetry === 'function') {
        await options.onRetry({
          attempt,
          attempts,
          waitMs,
          reason: error.message
        });
      }
      await sleep(waitMs);
    }
  }

  throw lastError;
}

function printerStatusError(prefix, problems) {
  const error = new Error(`${prefix}: ${problems.join(' / ')}`);
  error.printerProblems = problems;
  error.retryable = problems.some((problem) => RETRYABLE_PRINTER_PROBLEMS.has(problem))
    && !problems.some((problem) => HARD_PRINTER_PROBLEMS.has(problem));
  return error;
}

function isRetryablePrintError(error) {
  if (typeof error?.retryable === 'boolean') return error.retryable;
  const message = String(error?.message ?? error);
  return [
    '印刷中止中',
    '印刷ジョブ処理中',
    'I/O待ち',
    '使用不可',
    'エラー',
    'The printer is busy',
    'プリンターはビジー',
    '別のプロセス'
  ].some((pattern) => message.includes(pattern));
}

function isOposExclusiveAccessError(error) {
  const message = String(error?.message ?? error);
  if (message.includes('The port is already open')) return true;

  return [
    'Another application has exclusive access to the device',
    'exclusive access',
    'did not relinquish control before timeout',
    'Claim'
  ].some((pattern) => message.includes(pattern));
}

async function waitForPrinterSettled(printerName, options = {}) {
  const attempts = Math.max(1, Number.parseInt(options.printRetryAttempts ?? 8, 10) || 8);
  const delayMs = Math.max(100, Number.parseInt(options.printRetryDelayMs ?? 1500, 10) || 1500);

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const problems = (await checkPrinterProblemsNow(printerName, options))
      .filter((problem) => !WARNING_ONLY_PRINTER_PROBLEMS.has(problem));
    const transientProblems = problems.filter((problem) => RETRYABLE_PRINTER_PROBLEMS.has(problem));
    const hardProblems = problems.filter((problem) => HARD_PRINTER_PROBLEMS.has(problem));

    if (hardProblems.length > 0) {
      throw printerStatusError('プリンタエラー', hardProblems);
    }
    if (transientProblems.length === 0) {
      return;
    }

    if (attempt < attempts) {
      await sleep(delayMs);
    } else if (transientProblems.every((problem) => problem === '状態不明')) {
      // 印刷データは送信済みで、状態が確認できないだけ。失敗と誤報せず
      // 成功として扱う（本当に止まっていれば監視側が継続検出で通知する）。
      console.warn('Printer status could not be confirmed after print; treating as printed');
      return;
    } else if (transientProblems.length > 0) {
      const error = printerStatusError('プリンタエラー', transientProblems);
      error.retryable = false;
      throw error;
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function getOposStatus(logicalName, claimTimeoutMs = 1000) {
  const stdout = await runWindowsPowerShell([
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    OPOS_STATUS_SCRIPT,
    '-LogicalName',
    logicalName,
    '-ClaimTimeoutMs',
    String(claimTimeoutMs)
  ]);

  return JSON.parse(stdout);
}

function describeOposProblems(status) {
  const problems = [];

  if (status.CoverOpen === true) problems.push('カバーオープン');
  if (status.RecEmpty === true) problems.push('レシート用紙切れ');
  if (status.RecNearEnd === true) problems.push('レシート用紙残量少');

  const state = String(status.State ?? '');
  if (state && !['Idle', 'OK', 'Normal'].includes(state)) {
    problems.push(`状態=${state}`);
  }

  const health = String(status.CheckHealthText ?? '');
  if (/cover\s*open|カバー.*(開|オープン)/i.test(health)) problems.push('カバーオープン');
  if (/paper\s*(empty|end)|用紙.*(切|なし|ありません)/i.test(health)) problems.push('用紙切れ');
  if (/offline|オフライン/i.test(health)) problems.push('オフライン');

  return Array.from(new Set(problems));
}

async function getPrinterStatus(printerName) {
  const stdout = await runPowerShell([
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    PRINTER_STATUS_SCRIPT,
    '-PrinterName',
    printerName
  ]);

  return JSON.parse(stdout);
}

function describePrinterProblems(status) {
  const problems = [];
  const printerStatus = String(status.PrinterStatus ?? '');
  const jobCount = Number(status.JobCount ?? 0);
  const detectedErrorState = Number(status.DetectedErrorState ?? 0);
  const extendedPrinterStatus = Number(status.ExtendedPrinterStatus ?? 0);
  const printerState = Number(status.PrinterState ?? 0);

  if (status.WorkOffline) problems.push('オフライン');
  if (status.Paused) problems.push('一時停止中');
  if (jobCount > 0) problems.push('印刷ジョブ処理中');

  const okPrinterStatuses = new Set(['Normal', 'Idle', 'Printing', 'Processing', 'WarmingUp', '3', '4', '5']);
  if (printerStatus && !okPrinterStatuses.has(printerStatus)) {
    problems.push(printerStatus === 'Error' ? 'エラー' : `状態=${printerStatus}`);
  }

  const detectedErrorMap = {
    3: '用紙不足',
    4: '用紙切れ',
    5: 'トナー不足',
    6: 'トナー切れ',
    7: 'ドア/カバーオープン',
    8: '紙詰まり',
    9: 'オフライン',
    10: 'サービス要求',
    11: '排紙トレイ満杯'
  };
  if (detectedErrorMap[detectedErrorState]) {
    problems.push(detectedErrorMap[detectedErrorState]);
  }

  const extendedStatusMap = {
    7: 'オフライン',
    8: '一時停止中',
    9: 'エラー',
    11: '使用不可',
    16: 'I/O待ち',
    18: '手動給紙待ち'
  };
  if (extendedStatusMap[extendedPrinterStatus]) {
    problems.push(extendedStatusMap[extendedPrinterStatus]);
  }

  const stateFlags = [
    [0x00000002, 'エラー'],
    [0x00000008, '紙詰まり'],
    [0x00000010, '用紙切れ'],
    [0x00000020, '手動給紙待ち'],
    [0x00000080, 'オフライン'],
    [0x00000400, '印刷中止中'],
    [0x00000800, '排紙トレイ満杯'],
    [0x00400000, 'ドア/カバーオープン'],
    [0x01000000, '用紙不足']
  ];
  for (const [flag, label] of stateFlags) {
    if ((printerState & flag) !== 0) problems.push(label);
  }

  return Array.from(new Set(problems));
}

function runPowerShell(args) {
  const candidates = process.env.POWERSHELL_EXE?.trim()
    ? [process.env.POWERSHELL_EXE.trim()]
    : ['pwsh.exe', 'powershell.exe'];

  return runPowerShellCandidate(candidates, args);
}

function runWindowsPowerShell(args) {
  return runPowerShellCandidate(['powershell.exe'], args);
}

function runPowerShellCandidate(candidates, args) {
  return new Promise((resolve, reject) => {
    const executable = candidates[0];
    const child = spawn(executable, wrapPowerShellArgs(args), {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      if (error.code === 'ENOENT' && candidates.length > 1) {
        runPowerShellCandidate(candidates.slice(1), args).then(resolve, reject);
        return;
      }
      reject(error);
    });
    child.on('close', (code) => {
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(`${executable} exited with ${code}: ${cleanPowerShellError(stderr || stdout)}`));
      }
    });
  });
}

function wrapPowerShellArgs(args) {
  const commandArgs = stripPowerShellHostArgs(args);
  const command = [
    '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new()',
    'if ([Console].GetProperty("ErrorEncoding")) { [Console]::ErrorEncoding=[System.Text.UTF8Encoding]::new() }',
    '$OutputEncoding=[System.Text.UTF8Encoding]::new()',
    `& ${commandArgs.map(quotePowerShellArg).join(' ')}`
  ].join('; ');

  return [
      '-NoLogo',
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      Buffer.from(command, 'utf16le').toString('base64')
    ];
}

function stripPowerShellHostArgs(args) {
  const stripped = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '-ExecutionPolicy') {
      index += 1;
      continue;
    }
    if (arg === '-File') {
      continue;
    }
    stripped.push(arg);
  }
  return stripped;
}

function quotePowerShellArg(value) {
  if (/^-[A-Za-z][A-Za-z0-9]*$/.test(String(value))) {
    return String(value);
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

function cleanPowerShellError(value) {
  const cleaned = String(value)
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\r/g, '')
    .trim();

  if (cleaned.includes('#< CLIXML')) {
    return cleanPowerShellCliXml(cleaned);
  }

  return cleaned;
}

function cleanPowerShellCliXml(value) {
  const entries = [];
  const textNodePattern = /<(S|AV)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g;

  for (const match of value.matchAll(textNodePattern)) {
    const text = decodePowerShellXmlText(match[2])
      .replace(/\x1b\[[0-9;]*m/g, '')
      .replace(/\r/g, '')
      .trim();
    if (text) entries.push(text);
  }

  const usefulEntries = entries.filter((entry) => (
    !entry.includes('モジュールを初めて使用するための準備') &&
    !entry.startsWith('発生場所 ') &&
    !entry.startsWith('At ') &&
    !entry.startsWith('+ ') &&
    !/^~+$/.test(entry) &&
    !entry.includes('CategoryInfo') &&
    !entry.includes('FullyQualifiedErrorId')
  ));

  const uniqueEntries = [];
  for (const entry of usefulEntries.length > 0 ? usefulEntries : entries) {
    if (uniqueEntries.includes(entry)) continue;
    if (uniqueEntries.some((existing) => existing.endsWith(entry))) continue;
    uniqueEntries.push(entry);
  }

  return uniqueEntries.slice(0, 6).join('\n') || value;
}

function decodePowerShellXmlText(value) {
  return value
    .replace(/_x000D__x000A_/g, '\n')
    .replace(/_x000D_/g, '\r')
    .replace(/_x000A_/g, '\n')
    .replace(/_x001B_/g, '\x1b')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}
