import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

// 車内印刷ゲートウェイ。
// 車内モードONの間、描画済みESC/POSジョブを自宅プリンターへ送らず、
// スマホ常駐アプリ（android-gateway）へロングポーリングで配信する。
// ジョブはACKが返るまでキューに残り、リース期限切れで再配信される。
// スマホ側は印刷済みジョブIDを永続化して重複印刷を防ぐ。
//
// API（全て Authorization: Bearer <token>）:
//   GET  /health            -> { ok, carMode, queued, phoneLastSeen }
//   POST /mode {carMode}    -> 車内モード切替
//   GET  /jobs/next?wait=25 -> 200 {job:{id,label,createdAt,data(base64)}} / 204
//   POST /jobs/:id/ack {status:"printed"|"failed", error?}

const DEFAULT_LEASE_MS = 120_000;
const DEFAULT_ACK_TIMEOUT_MS = 900_000;
const MAX_JOB_BYTES = 8 * 1024 * 1024;

export class CarGateway {
  constructor({ token = '', statePath = '', leaseMs = DEFAULT_LEASE_MS, ackTimeoutMs = DEFAULT_ACK_TIMEOUT_MS } = {}) {
    this.token = token;
    this.statePath = statePath;
    this.leaseMs = leaseMs;
    this.ackTimeoutMs = ackTimeoutMs;
    this.carMode = false;
    this.jobs = []; // {id,label,createdAt,data(base64),leasedUntil,resolve,reject,timer}
    this.waiters = new Set();
    this.phoneLastSeen = null;
    this.server = null;
  }

  async loadState() {
    if (!this.statePath) return;
    try {
      const parsed = JSON.parse(await readFile(this.statePath, 'utf8'));
      this.carMode = parsed.carMode === true;
      // 再起動を跨いだ未ACKジョブは、印刷済みかどうか分からないため再配信しない。
      // （bot側の印刷キューも再起動で消えるので、ここで復活させると二重印刷の元になる）
      if (Array.isArray(parsed.jobs) && parsed.jobs.length > 0) {
        console.warn(`Car gateway: dropping ${parsed.jobs.length} unacked job(s) from previous run`);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('Car gateway: failed to load state:', error.message);
    }
  }

  async saveState() {
    if (!this.statePath) return;
    try {
      await mkdir(dirname(this.statePath), { recursive: true });
      await writeFile(this.statePath, `${JSON.stringify({
        carMode: this.carMode,
        jobs: this.jobs.map(({ id, label, createdAt }) => ({ id, label, createdAt }))
      }, null, 2)}\n`);
    } catch (error) {
      console.warn('Car gateway: failed to save state:', error.message);
    }
  }

  isCarMode() {
    return this.carMode;
  }

  async setCarMode(enabled) {
    this.carMode = enabled === true;
    console.log(`Car gateway: car mode ${this.carMode ? 'ON' : 'OFF'}`);
    await this.saveState();
    return this.carMode;
  }

  // 印刷ジョブをキューへ入れ、スマホのACKまで待つ。
  enqueue(bytes, label = 'print') {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
      return Promise.reject(new Error('印刷データが空です'));
    }
    if (bytes.length > MAX_JOB_BYTES) {
      return Promise.reject(new Error(`印刷データが大きすぎます（最大${MAX_JOB_BYTES}バイト）`));
    }
    const job = {
      id: randomUUID(),
      label,
      createdAt: new Date().toISOString(),
      data: bytes.toString('base64'),
      leasedUntil: 0,
      resolve: null,
      reject: null,
      timer: null
    };
    const promise = new Promise((resolve, reject) => {
      job.resolve = resolve;
      job.reject = reject;
    });
    job.timer = setTimeout(() => {
      this.removeJob(job);
      job.reject(new Error(`車内ゲートウェイの印刷ACKが${Math.round(this.ackTimeoutMs / 1000)}秒以内に返りませんでした（ジョブ ${job.id}）`));
    }, this.ackTimeoutMs);
    job.timer.unref?.();
    this.jobs.push(job);
    void this.saveState();
    this.notifyWaiters();
    console.log(`Car gateway: queued job ${job.id} (${label}, ${bytes.length} bytes), pending=${this.jobs.length}`);
    return promise;
  }

  removeJob(job) {
    const index = this.jobs.indexOf(job);
    if (index >= 0) this.jobs.splice(index, 1);
    if (job.timer) clearTimeout(job.timer);
    void this.saveState();
  }

  nextJob() {
    const now = Date.now();
    const job = this.jobs.find((candidate) => candidate.leasedUntil <= now);
    if (!job) return null;
    job.leasedUntil = now + this.leaseMs;
    return job;
  }

  ackJob(id, status, errorMessage) {
    const job = this.jobs.find((candidate) => candidate.id === id);
    if (!job) return false;
    this.removeJob(job);
    if (status === 'printed') {
      console.log(`Car gateway: job ${id} printed`);
      job.resolve();
    } else {
      console.warn(`Car gateway: job ${id} failed: ${errorMessage || 'unknown'}`);
      job.reject(new Error(`車内プリンター印刷失敗: ${errorMessage || '不明なエラー'}`));
    }
    return true;
  }

  notifyWaiters() {
    for (const waiter of [...this.waiters]) waiter();
  }

  waitForJob(waitMs) {
    const job = this.nextJob();
    if (job || waitMs <= 0) return Promise.resolve(job);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(onNotify);
        resolve(this.nextJob());
      }, waitMs);
      timer.unref?.();
      const onNotify = () => {
        const available = this.nextJob();
        if (!available) return;
        clearTimeout(timer);
        this.waiters.delete(onNotify);
        resolve(available);
      };
      this.waiters.add(onNotify);
    });
  }

  createServer() {
    return http.createServer(async (request, response) => {
      try {
        if (!this.isAuthorized(request)) {
          sendJson(response, 401, { error: 'Unauthorized' });
          return;
        }
        this.phoneLastSeen = new Date().toISOString();
        const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);

        if (request.method === 'GET' && url.pathname === '/health') {
          sendJson(response, 200, {
            ok: true,
            carMode: this.carMode,
            queued: this.jobs.length,
            phoneLastSeen: this.phoneLastSeen
          });
          return;
        }

        if (request.method === 'POST' && url.pathname === '/mode') {
          const body = await readJson(request);
          await this.setCarMode(body.carMode === true);
          sendJson(response, 200, { ok: true, carMode: this.carMode });
          return;
        }

        if (request.method === 'GET' && url.pathname === '/jobs/next') {
          const waitSeconds = Math.min(30, Math.max(0, Number(url.searchParams.get('wait')) || 0));
          const job = await this.waitForJob(waitSeconds * 1000);
          if (!job) {
            response.writeHead(204);
            response.end();
            return;
          }
          sendJson(response, 200, {
            job: { id: job.id, label: job.label, createdAt: job.createdAt, data: job.data }
          });
          return;
        }

        const ackMatch = url.pathname.match(/^\/jobs\/([^/]+)\/ack$/);
        if (request.method === 'POST' && ackMatch) {
          const body = await readJson(request);
          const status = body.status === 'printed' ? 'printed' : 'failed';
          const found = this.ackJob(decodeURIComponent(ackMatch[1]), status, body.error);
          sendJson(response, found ? 200 : 404, { ok: found });
          return;
        }

        sendJson(response, 404, { error: 'Not found' });
      } catch (error) {
        sendJson(response, error.statusCode ?? 500, { error: error.message });
      }
    });
  }

  isAuthorized(request) {
    return Boolean(this.token) && request.headers.authorization === `Bearer ${this.token}`;
  }

  async start({ host = '0.0.0.0', port = 8788 } = {}) {
    await this.loadState();
    this.server = this.createServer();
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, resolve);
    });
    console.log(`Car gateway listening on http://${host}:${port} (car mode ${this.carMode ? 'ON' : 'OFF'})`);
    return this.server;
  }
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        request.resume();
        const error = new Error('リクエストボディが大きすぎます');
        error.statusCode = 400;
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        const error = new Error('JSONが不正です');
        error.statusCode = 400;
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}
