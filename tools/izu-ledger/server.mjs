// Izu trip ledger: smartphone registration form + print queue.
// Runs as its own systemd service on CT100 next to discord-printer-bot,
// reusing src/janLookup.js for JAN lookup and src/escpos.js for slips.
// Data (ledger.json + photos) lives outside the repo in IZU_LEDGER_DATA_DIR.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { lookupJan, classifyJanCode, decodeInstoreCode, parseJanCode, priceText } from '../../src/janLookup.js';
import { EscPosBuilder } from '../../src/escpos.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.IZU_LEDGER_DATA_DIR || '/opt/izu-ledger-data';
const PORT = Number(process.env.IZU_LEDGER_PORT || 8790);
const HOST = process.env.IZU_LEDGER_HOST || '0.0.0.0';
const PASSCODE = process.env.IZU_LEDGER_PASSCODE || '';
const POLLER_TOKEN = process.env.IZU_LEDGER_POLLER_TOKEN || '';
const BOT_ENV_PATH = process.env.IZU_LEDGER_BOT_ENV || '/opt/discord-printer-bot/.env';
export const DEFAULT_NAMES = ['よるみゃ','エフギア','てぬて','せい','うすいえんさん','subarunyan','紫曽','りーふ','つみき','ひなた','椅子','nodacchi','IYA','ぴまん！','ふぁぼにゃん'];
const NAMES = (process.env.IZU_LEDGER_NAMES || '').split(',').map(s => s.trim()).filter(Boolean);
const TYPES = ['立替', '入金', '返金', '出金'];
const POOLS = ['食事', '酒', '共通', '交通'];
const LEASE_MS = 60_000;

function readBotEnv() {
  const out = {};
  try {
    for (const line of fs.readFileSync(BOT_ENV_PATH, 'utf8').split('\n')) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m) out[m[1]] = m[2].trim();
    }
  } catch { /* JAN lookup degrades to keyless sources */ }
  return out;
}
const botEnv = readBotEnv();

// ---- ledger storage (single JSON, atomic replace, serialized writes) ----
const LEDGER_PATH = path.join(DATA_DIR, 'ledger.json');
let ledger = { seq: 0, entries: [], jobs: [] };
let writeChain = Promise.resolve();
function loadLedger() {
  fs.mkdirSync(path.join(DATA_DIR, 'photos'), { recursive: true });
  try { ledger = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8')); } catch { /* fresh */ }
  if (!Array.isArray(ledger.entries)) ledger = { seq: 0, entries: [], jobs: [] };
}
function saveLedger() {
  const snapshot = JSON.stringify(ledger, null, 1);
  writeChain = writeChain.then(async () => {
    const tmp = LEDGER_PATH + '.tmp';
    await fs.promises.writeFile(tmp, snapshot);
    await fs.promises.rename(tmp, LEDGER_PATH);
  });
  return writeChain;
}

export function summarize(entries) {
  const people = {};
  const pools = {};
  for (const p of POOLS) pools[p] = { 入金: 0, 出金: 0, 返金: 0, 立替: 0, 残高: 0 };
  for (const e of entries) {
    const person = people[e.name] ??= { 立替: 0, 入金: 0, 返金: 0, 出金: 0, 未精算: 0 };
    person[e.type] += e.amount;
    if (pools[e.pool]) pools[e.pool][e.type] += e.amount;
  }
  for (const person of Object.values(people)) person.未精算 = person.立替 - person.返金;
  for (const pool of Object.values(pools)) pool.残高 = pool.入金 - pool.出金 - pool.返金;
  return { people, pools };
}

export function buildSlipBytes(entry) {
  const b = new EscPosBuilder({ widthDots: 416, rotate180: true });
  const when = new Date(entry.createdAt).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
  b.align('center').bold(true).size(2, 2).line(`${entry.type}登録済み`).size(1, 1).bold(false);
  b.align('left');
  b.line(`No.${String(entry.id).padStart(3, '0')}  ${when}`);
  b.line(`${entry.type}者：${entry.name}`);
  b.bold(true).size(1, 2).line(`金額：${entry.amount.toLocaleString('ja-JP')}円`).size(1, 1).bold(false);
  b.line(`プール：${entry.pool}`);
  if (entry.content) b.line(`内容：${entry.content}`);
  for (const item of entry.items || []) {
    b.line(`・${item.name || item.jan} x${item.qty} ${Number(item.amount).toLocaleString('ja-JP')}円`);
  }
  if (entry.note) b.line(`備考：${entry.note}`);
  b.align('center');
  b.qrCode(`IZU-LEDGER-${entry.id}`, { moduleSize: 5 });
  b.line('小売店レシートにホチキス止めしてください');
  b.feed(2).cut('partial');
  return b.build();
}

// ---- auth ----
const attempts = new Map();
function passcodeOk(req) {
  if (!PASSCODE) return false;
  const ip = req.socket.remoteAddress || '?';
  const now = Date.now();
  const rec = attempts.get(ip) || { count: 0, until: 0 };
  if (rec.until > now) return false;
  const given = req.headers['x-passcode'] || '';
  const ok = given.length === PASSCODE.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(PASSCODE));
  if (!ok) {
    rec.count += 1;
    if (rec.count >= 10) { rec.until = now + 5 * 60_000; rec.count = 0; }
    attempts.set(ip, rec);
  } else attempts.delete(ip);
  return ok;
}
function pollerOk(req) {
  return POLLER_TOKEN && req.headers.authorization === `Bearer ${POLLER_TOKEN}`;
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}
function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > limit) { req.destroy(); reject(new Error('too large')); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function janLookupResponse(code) {
  const parsed = parseJanCode(code);
  if (!parsed) return { error: 'コードの形式が分かりません' };
  const jan = parsed.jan;
  const kind = classifyJanCode(jan).kind;
  const instore = decodeInstoreCode(jan);
  if (instore?.price) {
    // NON-PLU embedded prices are tax-excluded at most chains; offer the
    // tax-included conversion as the editable default.
    return { jan, kind, name: 'インストアコード（NON-PLU）', embeddedPrice: instore.price,
      amount: Math.round(instore.price * 1.08), priceNote: `埋め込み価格${instore.price}円（税抜き前提で税込換算）` };
  }
  if (instore?.isDiscountLabel && instore.finalPrice) {
    return { jan, kind, name: '値引きラベル', amount: instore.finalPrice,
      priceNote: `元価格${instore.basePrice}円の${instore.discountRate}%引き` };
  }
  const result = await lookupJan(jan, {
    yahooAppId: botEnv.YAHOO_APP_ID || '', rakutenAppId: botEnv.RAKUTEN_APP_ID || '',
    braveToken: botEnv.BRAVE_SEARCH_API_KEY || '',
  }).catch(() => null);
  if (!result) return { jan, kind, name: '', amount: null, priceNote: '商品が見つかりませんでした' };
  return { jan, kind, name: result.shortName || result.name || '', brand: result.maker || '',
    amount: result.price?.median ?? null, priceNote: priceText(result), source: result.source };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const p = url.pathname;
    if (req.method === 'GET' && p === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(FORM_HTML);
      return;
    }
    if (req.method === 'GET' && p === '/health') return sendJson(res, 200, { ok: true });

    // print queue (poller token)
    if (p.startsWith('/api/print/')) {
      if (!pollerOk(req)) return sendJson(res, 401, { error: 'unauthorized' });
      if (req.method === 'POST' && p === '/api/print/claim') {
        const now = Date.now();
        // A claimed job whose lease expired is "unknown", never re-dispatched.
        for (const job of ledger.jobs) {
          if (job.status === 'claimed' && job.leaseUntil < now) job.status = 'unknown';
        }
        const job = ledger.jobs.find(j => j.status === 'pending');
        if (!job) { await saveLedger(); return sendJson(res, 200, { job: null }); }
        job.status = 'claimed';
        job.claimToken = crypto.randomUUID();
        job.leaseUntil = now + LEASE_MS;
        await saveLedger();
        return sendJson(res, 200, { job: { id: job.id, entryId: job.entryId, claimToken: job.claimToken, data: job.data } });
      }
      if (req.method === 'POST' && p === '/api/print/ack') {
        const body = JSON.parse((await readBody(req)).toString('utf8'));
        const job = ledger.jobs.find(j => j.id === body.jobId && j.claimToken === body.claimToken);
        if (!job) return sendJson(res, 404, { error: 'job not found' });
        job.status = body.ok ? 'done' : 'unknown';
        job.finishedAt = new Date().toISOString();
        await saveLedger();
        return sendJson(res, 200, { ok: true, status: job.status });
      }
      return sendJson(res, 404, { error: 'not found' });
    }

    if (!passcodeOk(req)) return sendJson(res, 401, { error: 'パスコードが違います' });

    if (req.method === 'GET' && p === '/api/meta') {
      return sendJson(res, 200, { names: NAMES.length ? NAMES : DEFAULT_NAMES, types: TYPES, pools: POOLS });
    }
    if (req.method === 'GET' && p === '/api/jan') {
      return sendJson(res, 200, await janLookupResponse(url.searchParams.get('code') || ''));
    }
    if (req.method === 'POST' && p === '/api/entries') {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      const existing = body.idempotencyKey && ledger.entries.find(e => e.idempotencyKey === body.idempotencyKey);
      if (existing) return sendJson(res, 200, { entry: existing, duplicate: true });
      const name = String(body.name || '').trim().slice(0, 40);
      const amount = Math.round(Number(body.amount));
      if (!name || !TYPES.includes(body.type) || !POOLS.includes(body.pool) || !Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) {
        return sendJson(res, 400, { error: '入力を確認してください' });
      }
      const entry = {
        id: ++ledger.seq, createdAt: new Date().toISOString(), name, type: body.type,
        pool: body.pool, amount, content: String(body.content || '').slice(0, 200),
        note: String(body.note || '').slice(0, 200),
        items: Array.isArray(body.items) ? body.items.slice(0, 50).map(i => ({
          jan: String(i.jan || '').slice(0, 20), name: String(i.name || '').slice(0, 100),
          qty: Math.max(1, Math.min(99, Number(i.qty) || 1)), amount: Math.round(Number(i.amount) || 0),
        })) : [],
        idempotencyKey: String(body.idempotencyKey || '').slice(0, 64),
        photo: null,
      };
      if (typeof body.photo === 'string' && body.photo.startsWith('data:image/')) {
        const m = body.photo.match(/^data:image\/(jpeg|png);base64,(.+)$/);
        if (m && m[2].length < 6_000_000) {
          entry.photo = `entry-${entry.id}.${m[1] === 'png' ? 'png' : 'jpg'}`;
          await fs.promises.writeFile(path.join(DATA_DIR, 'photos', entry.photo), Buffer.from(m[2], 'base64'));
        }
      }
      ledger.entries.push(entry);
      const job = { id: crypto.randomUUID(), entryId: entry.id, status: 'pending',
        data: buildSlipBytes(entry).toString('base64'), createdAt: entry.createdAt };
      ledger.jobs.push(job);
      await saveLedger();
      return sendJson(res, 201, { entry, printJobId: job.id });
    }
    if (req.method === 'GET' && p === '/api/entries') {
      return sendJson(res, 200, { entries: [...ledger.entries].reverse().slice(0, 200),
        summary: summarize(ledger.entries),
        jobs: ledger.jobs.map(j => ({ id: j.id, entryId: j.entryId, status: j.status })) });
    }
    if (req.method === 'POST' && p === '/api/reprint') {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      const entry = ledger.entries.find(e => e.id === Number(body.entryId));
      if (!entry) return sendJson(res, 404, { error: 'entry not found' });
      const job = { id: crypto.randomUUID(), entryId: entry.id, status: 'pending',
        data: buildSlipBytes(entry).toString('base64'), createdAt: new Date().toISOString(), reprint: true };
      ledger.jobs.push(job);
      await saveLedger();
      return sendJson(res, 201, { printJobId: job.id });
    }
    if (req.method === 'GET' && p === '/api/export.csv') {
      const rows = [['No', '日時', '名前', '種別', 'プール', '金額', '内容', '備考']];
      for (const e of ledger.entries) rows.push([e.id, e.createdAt, e.name, e.type, e.pool, e.amount, e.content, e.note]);
      const csv = rows.map(r => r.map(v => `"${String(v ?? '').replaceAll('"', '""')}"`).join(',')).join('\n');
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="izu-ledger.csv"' });
      res.end('\ufeff' + csv);
      return;
    }
    if (req.method === 'GET' && p.startsWith('/api/photos/')) {
      const file = path.basename(p);
      const full = path.join(DATA_DIR, 'photos', file);
      if (!fs.existsSync(full)) return sendJson(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': file.endsWith('.png') ? 'image/png' : 'image/jpeg', 'cache-control': 'no-store' });
      fs.createReadStream(full).pipe(res);
      return;
    }
    return sendJson(res, 404, { error: 'not found' });
  } catch (error) {
    console.error(error);
    return sendJson(res, 500, { error: 'サーバーエラー' });
  }
});

const FORM_HTML = fs.readFileSync(path.join(HERE, 'form.html'), 'utf8');

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!PASSCODE || !POLLER_TOKEN) {
    console.error('IZU_LEDGER_PASSCODE and IZU_LEDGER_POLLER_TOKEN are required');
    process.exit(1);
  }
  loadLedger();
  server.listen(PORT, HOST, () => console.log(`izu-ledger listening on http://${HOST}:${PORT}`));
}
export { server, loadLedger };
