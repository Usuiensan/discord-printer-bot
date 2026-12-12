import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createTcpServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import {
  buildEposPrintRequest,
  checkPrinterProblems,
  describeEposStatus,
  describeEscposRealtimeStatus,
  linuxPrinterDeviceCandidates,
  parseEposPrintResponse,
  parseEscposRealtimeStatusBytes,
  repairPrinterConnection,
  sendRawToEposPrinter,
  sendRawToNetworkPrinter,
  sendRawToPrinter
} from '../src/printer.js';

test('linux printer candidates keep the configured device first', async () => {
  const candidates = await linuxPrinterDeviceCandidates({ linuxPrinterDevice: '/dev/usb/lp7' });
  assert.equal(candidates[0], '/dev/usb/lp7');
  assert.equal(new Set(candidates).size, candidates.length);
});

const NORMAL_STATUS_BYTES = Buffer.from([0x16, 0x12, 0x12, 0x12]);

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
}

function createFakeNetworkPrinter({ statusBytes = NORMAL_STATUS_BYTES } = {}) {
  const prints = [];
  const server = createTcpServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 3 && buffer[0] === 0x10 && buffer[1] === 0x04) {
        const request = buffer[2];
        buffer = buffer.subarray(3);
        socket.write(Buffer.from([statusBytes[request - 1]]));
      }
      if (buffer.length > 0 && !(buffer[0] === 0x10 && buffer[1] === 0x04)) {
        prints.push(Buffer.from(buffer));
        buffer = Buffer.alloc(0);
      }
    });
  });
  return { server, prints };
}

test('ESC/POS realtime status bytes parse the real UB-R04 fixture', () => {
  const status = parseEscposRealtimeStatusBytes(NORMAL_STATUS_BYTES);
  assert.deepEqual(status, { printer: 0x16, offline: 0x12, error: 0x12, paper: 0x12 });
  assert.deepEqual(describeEscposRealtimeStatus(status), []);
  assert.throws(() => parseEscposRealtimeStatusBytes(Buffer.from([0x16, 0x12])), /too short/);
  assert.throws(
    () => parseEscposRealtimeStatusBytes(Buffer.from([0x00, 0x12, 0x12, 0x12])),
    /Invalid ESC\/POS status byte/
  );
  assert.throws(
    () => parseEscposRealtimeStatusBytes(Buffer.from([0x92, 0x12, 0x12, 0x12])),
    /Invalid ESC\/POS status byte/
  );
});

test('network backend checks status and sends exact bytes', async () => {
  const { server, prints } = createFakeNetworkPrinter();
  const port = await listen(server);
  const options = {
    printerBackend: 'network',
    networkPrinterHost: '127.0.0.1',
    networkPrinterPort: port,
    networkStatusTimeoutMs: 1000,
    networkPrinterTimeoutMs: 1000,
    printRetryAttempts: 1,
    printRetryDelayMs: 100
  };
  try {
    assert.deepEqual(await checkPrinterProblems('', options), []);
    const payload = Buffer.from([0x1b, 0x40, 0x41, 0x0a]);
    await sendRawToNetworkPrinter(payload, options);
    assert.equal(prints.length, 1);
    assert.deepEqual(prints[0], payload);
    const repaired = await repairPrinterConnection('', options);
    assert.equal(repaired.backend, 'network');
    assert.equal(repaired.devicePath, `127.0.0.1:${port}`);
    assert.deepEqual(repaired.problems, []);
  } finally {
    await closeServer(server);
  }
});

test('network backend reports paper end from DLE EOT status', async () => {
  const statusBytes = Buffer.from([0x16, 0x12, 0x12, 0x72]);
  const { server } = createFakeNetworkPrinter({ statusBytes });
  const port = await listen(server);
  try {
    const problems = await checkPrinterProblems('', {
      printerBackend: 'network',
      networkPrinterHost: '127.0.0.1',
      networkPrinterPort: port,
      networkStatusTimeoutMs: 1000
    });
    assert.deepEqual(problems, ['用紙切れ']);
  } finally {
    await closeServer(server);
  }
});

test('network print is not resent after a post-send timeout', async () => {
  let printConnections = 0;
  const sockets = new Set();
  const server = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    let isPrint = false;
    socket.on('data', (chunk) => {
      if (isPrint) return;
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 3 && buffer[0] === 0x10 && buffer[1] === 0x04) {
        const request = buffer[2];
        buffer = buffer.subarray(3);
        socket.write(Buffer.from([NORMAL_STATUS_BYTES[request - 1]]));
      }
      if (buffer.length > 0) {
        isPrint = true;
        printConnections += 1;
        socket.pause();
      }
    });
  });
  const port = await listen(server);
  try {
    await assert.rejects(
      sendRawToPrinter(Buffer.alloc(8 * 1024 * 1024, 0x41), '', {
        printerBackend: 'network',
        networkPrinterHost: '127.0.0.1',
        networkPrinterPort: port,
        networkStatusTimeoutMs: 1000,
        networkPrinterTimeoutMs: 100,
        printRetryAttempts: 3,
        printRetryDelayMs: 100
      }),
      /結果が不明/
    );
    assert.equal(printConnections, 1);
  } finally {
    for (const socket of sockets) socket.destroy();
    await closeServer(server);
  }
});

test('ePOS request embeds ESC/POS bytes as command hex', () => {
  const xml = buildEposPrintRequest(Buffer.from([0x1b, 0x40, 0x41, 0x0a]));
  assert.match(xml, /<epos-print xmlns="http:\/\/www\.epson-pos\.com\/schemas\/2011\/03\/epos-print">/);
  assert.match(xml, /<command>1b40410a<\/command>/);
  assert.match(buildEposPrintRequest(Buffer.alloc(0)), /<epos-print [^>]+\/>/);
});

test('ePOS response parser handles success, failure, and status bits', () => {
  assert.deepEqual(
    parseEposPrintResponse(
      '<s:Envelope><s:Body><response success="true" code="" status="251658262"/></s:Body></s:Envelope>'
    ),
    { success: true, code: '', status: 251658262, battery: '', printJobId: '' }
  );
  const failed = parseEposPrintResponse('<s:Body><response success="0" code="EX_TIMEOUT" status="8"/></s:Body>');
  assert.equal(failed.success, false);
  assert.equal(failed.code, 'EX_TIMEOUT');
  assert.deepEqual(describeEposStatus(failed.status), ['オフライン']);
  assert.deepEqual(describeEposStatus(0x20 | 0x80000), ['カバーオープン', '用紙切れ']);
  assert.throws(() => parseEposPrintResponse('<html/>'), /not found/);
  assert.throws(
    () => parseEposPrintResponse('<!-- <response success="true"/> -->'),
    /not found/
  );
  assert.throws(() => parseEposPrintResponse('<s:Body><response success="maybe"/></s:Body>'), /Invalid ePOS success/);
});

function createFakeEposPrinter({ printResponse }) {
  const requests = [];
  const server = createHttpServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ url: req.url, headers: req.headers, body });
      const isStatus = body.includes('<epos-print xmlns="http://www.epson-pos.com/schemas/2011/03/epos-print"/>');
      res.writeHead(200, { 'content-type': 'text/xml; charset=utf-8' });
      res.end(
        '<?xml version="1.0" encoding="utf-8"?>'
        + '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>'
        + (isStatus
          ? '<response success="true" code="" status="251658262"/>'
          : printResponse)
        + '</s:Body></s:Envelope>'
      );
    });
  });
  return { server, requests };
}

test('ePOS backend sends command hex and accepts success response', async () => {
  const { server, requests } = createFakeEposPrinter({
    printResponse: '<response success="true" code="" status="251658262"/>'
  });
  const port = await listen(server);
  const options = {
    printerBackend: 'epos',
    eposPrinterHost: '127.0.0.1',
    eposHttpPort: port,
    eposDeviceId: 'local_printer',
    eposTimeoutMs: 1000,
    eposHttpTimeoutMs: 2000,
    printRetryAttempts: 1,
    printRetryDelayMs: 100
  };
  try {
    assert.deepEqual(await checkPrinterProblems('', options), []);
    await sendRawToEposPrinter(Buffer.from([0x1b, 0x40, 0x42, 0x0a]), options);
    const printRequests = requests.filter((request) => request.body.includes('<command>'));
    assert.equal(printRequests.length, 1);
    assert.match(printRequests[0].url, /devid=local_printer/);
    assert.match(printRequests[0].url, /timeout=1000/);
    assert.match(printRequests[0].body, /<command>1b40420a<\/command>/);
    assert.match(printRequests[0].headers['content-type'], /text\/xml/);
    const repaired = await repairPrinterConnection('', options);
    assert.equal(repaired.devicePath, `127.0.0.1:${port}/local_printer`);
    assert.deepEqual(repaired.problems, []);
  } finally {
    await closeServer(server);
  }
});

test('ePOS failure response is not resent even when it contains an error word', async () => {
  const { server, requests } = createFakeEposPrinter({
    printResponse: '<response success="false" code="EX_TIMEOUT" status="16384"/>'
  });
  const port = await listen(server);
  try {
    await assert.rejects(
      sendRawToPrinter(Buffer.from('hello\n'), '', {
        printerBackend: 'epos',
        eposPrinterHost: '127.0.0.1',
        eposHttpPort: port,
        eposDeviceId: 'local_printer',
        eposTimeoutMs: 1000,
        eposHttpTimeoutMs: 2000,
        printRetryAttempts: 3,
        printRetryDelayMs: 100
      }),
      /EX_TIMEOUT/
    );
    const printRequests = requests.filter((request) => request.body.includes('<command>'));
    assert.equal(printRequests.length, 1);
  } finally {
    await closeServer(server);
  }
});


test('ePOS status failure is not hidden by paper near-end warning', async () => {
  const server = createHttpServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/xml; charset=utf-8' });
      res.end('<s:Envelope><s:Body><response success="false" code="EX_TIMEOUT" status="131072"/></s:Body></s:Envelope>');
    });
  });
  const port = await listen(server);
  try {
    const problems = await checkPrinterProblems('', {
      printerBackend: 'epos',
      eposPrinterHost: '127.0.0.1',
      eposHttpPort: port,
      eposTimeoutMs: 1000,
      eposHttpTimeoutMs: 2000
    });
    assert.deepEqual(problems, ['レシート用紙残量少', 'ePOSエラー: EX_TIMEOUT']);
  } finally {
    await closeServer(server);
  }
});

test('ePOS spooler registration without print-complete bit is not success', async () => {
  const { server, requests } = createFakeEposPrinter({
    printResponse: '<response success="true" code="" status="251658260" printjobid="job-1"/>'
  });
  const port = await listen(server);
  try {
    await assert.rejects(
      sendRawToPrinter(Buffer.from('hello\n'), '', {
        printerBackend: 'epos',
        eposPrinterHost: '127.0.0.1',
        eposHttpPort: port,
        eposTimeoutMs: 1000,
        eposHttpTimeoutMs: 2000,
        printRetryAttempts: 3,
        printRetryDelayMs: 100
      }),
      /スプーラー登録のみ/
    );
    assert.equal(requests.filter((request) => request.body.includes('<command>')).length, 1);
  } finally {
    await closeServer(server);
  }
});

test('post-print status timeout is not reported as a print failure', async () => {
  // 実例 (2026-12-12): 印字は成功していたのに、印刷直後の状態確認
  // (DLE EOT) がタイムアウトして「プリンタエラー: オフライン」と誤報した。
  const prints = [];
  let statusConnections = 0;
  const server = createTcpServer((socket) => {
    let buffer = Buffer.alloc(0);
    let isStatus = null;
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (isStatus === null) {
        isStatus = buffer[0] === 0x10 && buffer[1] === 0x04;
        if (isStatus) statusConnections += 1;
      }
      if (!isStatus) {
        prints.push(Buffer.from(buffer));
        buffer = Buffer.alloc(0);
        return;
      }
      // 印刷前の状態確認 (1回目) だけ応答し、印刷後は無応答にする
      if (statusConnections > 1) return;
      while (buffer.length >= 3 && buffer[0] === 0x10 && buffer[1] === 0x04) {
        const request = buffer[2];
        buffer = buffer.subarray(3);
        socket.write(Buffer.from([NORMAL_STATUS_BYTES[request - 1]]));
      }
    });
  });
  const port = await listen(server);
  try {
    const payload = Buffer.from([0x1b, 0x40, 0x43, 0x0a]);
    await sendRawToNetworkPrinter(payload, {
      printerBackend: 'network',
      networkPrinterHost: '127.0.0.1',
      networkPrinterPort: port,
      networkStatusTimeoutMs: 100,
      networkPrinterTimeoutMs: 1000,
      printRetryAttempts: 2,
      printRetryDelayMs: 100
    });
    assert.equal(prints.length, 1);
    assert.deepEqual(prints[0], payload);
  } finally {
    await closeServer(server);
  }
});

test('unanswered status check is unknown, not offline', async () => {
  const server = createTcpServer((socket) => {
    socket.on('data', () => {});
  });
  const port = await listen(server);
  try {
    const problems = await checkPrinterProblems('', {
      printerBackend: 'network',
      networkPrinterHost: '127.0.0.1',
      networkPrinterPort: port,
      networkStatusTimeoutMs: 100
    });
    assert.deepEqual(problems, ['状態不明']);
  } finally {
    await closeServer(server);
  }
});
