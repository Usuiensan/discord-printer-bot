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
const PATH_SECRET = process.env.IZU_LEDGER_PATH_SECRET || '';
const SHEET_TOKEN = process.env.IZU_LEDGER_SHEET_TOKEN || '';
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
    b.line(`・${item.name || item.jan} ${Number(item.unitPrice ?? item.amount ?? 0).toLocaleString('ja-JP')}円x${item.qty}=${(Number(item.unitPrice ?? item.amount ?? 0) * item.qty).toLocaleString('ja-JP')}円`);
  }
  if (entry.note) b.line(`備考：${entry.note}`);
  b.align('center');
  b.qrCode(`IZU-LEDGER-${entry.id}`, { moduleSize: 5 });
  b.line('小売店レシートにホチキス止めしてください');
  b.feed(2).cut('partial');
  return b.build();
}

// ---- auth: long secret in URL path (no passcode screen) ----
// The form and its API live under /<PATH_SECRET>/...; everything else 404s.
// The spreadsheet endpoint uses a separate token so sharing the sheet does
// not expose the app URL. Secrets live only in the CT100 env file.
function secretEquals(given, expected) {
  if (!expected || !given || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
export function matchSecretPath(pathname, secret) {
  const m = pathname.match(/^\/([^/]+)(\/.*)?$/);
  if (!m) return null;
  let given;
  try { given = decodeURIComponent(m[1]); } catch { return null; }
  if (!secretEquals(given, secret)) return null;
  return m[2] || '/';
}
export function sheetCsvRow(name, price) {
  // One CSV row for Sheets IMPORTDATA; guard against formula injection.
  let n = String(name ?? '');
  if (/^[=+\-@\t\r]/.test(n)) n = "'" + n;
  const cell = `"${n.replaceAll('"', '""')}"`;
  const p = price != null && Number.isFinite(price) ? String(Math.round(price)) : '';
  return `${cell},${p}\n`;
}
// Burst-tolerant global rate limit for the sheet endpoint (upstream APIs).
const sheetHits = [];
function sheetRateOk(now = Date.now()) {
  while (sheetHits.length && sheetHits[0] < now - 60_000) sheetHits.shift();
  if (sheetHits.length >= 120) return false;
  sheetHits.push(now);
  return true;
}
function pollerOk(req) {
  return POLLER_TOKEN && req.headers.authorization === `Bearer ${POLLER_TOKEN}`;
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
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
    let p = url.pathname;
    if (req.method === 'GET' && p === '/health') return sendJson(res, 200, { ok: true });

    // Spreadsheet JAN lookup: /sheet/<SHEET_TOKEN>/jan.csv?code=...
    const sheetMatch = p.match(/^\/sheet\/([^/]+)\/jan\.csv$/);
    if (sheetMatch) {
      let given = '';
      try { given = decodeURIComponent(sheetMatch[1]); } catch { /* 404 below */ }
      if (req.method !== 'GET' || !secretEquals(given, SHEET_TOKEN)) {
        return sendJson(res, 404, { error: 'not found' });
      }
      if (!sheetRateOk()) return sendJson(res, 429, { error: 'too many requests' });
      const code = (url.searchParams.get('code') || '').replace(/\D/g, '');
      let row = sheetCsvRow('', null);
      if (code) {
        const d = await janLookupResponse(code);
        row = sheetCsvRow(d.name || '', d.amount ?? null);
      }
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8',
        'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      res.end(row);
      return;
    }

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

    const rest = matchSecretPath(p, PATH_SECRET);
    if (rest === null) return sendJson(res, 404, { error: 'not found' });
    p = rest;
    if (req.method === 'GET' && p === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      res.end(FORM_HTML);
      return;
    }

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
          qty: Math.max(1, Math.min(999, Math.round(Number(i.qty) || 1))),
          unitPrice: Math.round(Number(i.unitPrice ?? i.amount) || 0),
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
        'content-disposition': 'attachment; filename="izu-ledger.csv"',
        'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      res.end('\ufeff' + csv);
      return;
    }
    if (req.method === 'GET' && p.startsWith('/api/photos/')) {
      const file = path.basename(p);
      const full = path.join(DATA_DIR, 'photos', file);
      if (!fs.existsSync(full)) return sendJson(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': file.endsWith('.png') ? 'image/png' : 'image/jpeg', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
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
  if (!PATH_SECRET || !SHEET_TOKEN || !POLLER_TOKEN) {
    console.error('IZU_LEDGER_PATH_SECRET, IZU_LEDGER_SHEET_TOKEN and IZU_LEDGER_POLLER_TOKEN are required');
    process.exit(1);
  }
  loadLedger();
  server.listen(PORT, HOST, () => console.log(`izu-ledger listening on http://${HOST}:${PORT}`));
}
export { server, loadLedger };
