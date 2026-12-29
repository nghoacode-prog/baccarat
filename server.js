'use strict';
/* BCR API v5 - du doan tung ban doc lap (Player / Banker + lot Tie), token thue theo ngay,
 * admin /ngcthao. Khong phu thuoc express (chi dung module co san cua Node >= 18).
 * Luu tru: Postgres (DATABASE_URL, tuy chon) + file + backup/restore trong admin. */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/* ---------- CONFIG ---------- */
const PORT = +process.env.PORT || 3000;
const SOURCE_URL = process.env.SOURCE_URL || 'http://185.181.63.89:26347/data';
const POLL_MS = +process.env.POLL_MS || 1000;
const STALE_MS = +process.env.STALE_MS || 210000; // qua ngan nay khong co van moi => ban nghi
const RATE_LIMIT = +process.env.RATE_LIMIT || 120; // request / phut / token
const DEVICE_LOCK = process.env.DEVICE_LOCK !== '0'; // 1 key chi dung duoc tren MAX_DEV thiet bi (dat 0 de cho phep goi API bang link ?token=)
const MAX_DEV = +process.env.MAX_DEV || 2;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*'; // vi du https://ten-app.vercel.app
const badTry = new Map(); // IP -> {n,t}: chong do key
const ADMIN_PATH = process.env.ADMIN_PATH || '/ngcthao';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const SEED_FILE = path.join(__dirname, 'seed.json');
const DATABASE_URL = process.env.DATABASE_URL || '';
const HIST_CAP = 400;
const DAY = 86400000;
const HOUR = 3600000;
const dur = (t) => t.days * DAY + (t.hours || 0) * HOUR;
const hanText = (t) => [t.days && t.days + ' ngày', t.hours && t.hours + ' giờ'].filter(Boolean).join(' ');
const TIE_ON = process.env.TIE_PREDICT !== '0'; // Lot Hoa: mac dinh BAT, dat TIE_PREDICT=0 de tat (cua Hoa co loi the nha cai ~14%)
const LOT_Q = +process.env.TIE_PERCENTILE || 0.88; // lot Tie khi tin hieu Hoa cao hon 88% cac van da gap (~12% so van)

let ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  ADMIN_PASSWORD = crypto.randomBytes(6).toString('hex');
  console.log('[!] Chua set ADMIN_PASSWORD. Mat khau tam (doi moi lan restart):', ADMIN_PASSWORD);
}
if (!process.env.SECRET) console.log('[!] Chua set SECRET: phien admin se het hieu luc moi lan restart, token cu hien thi "khong giai ma duoc" (van dung binh thuong).');
const SECRET = process.env.SECRET || ADMIN_PASSWORD;
const KEY = crypto.createHash('sha256').update('bcr-key|' + SECRET).digest();

/* ---------- CRYPTO ---------- */
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
function enc(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
function dec(b64) {
  try {
    const b = Buffer.from(b64, 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch (e) { return null; }
}
function safeEq(a, b) {
  return crypto.timingSafeEqual(Buffer.from(sha(String(a)), 'hex'), Buffer.from(sha(String(b)), 'hex'));
}

/* Bo may phan tich P/B/T nam o engine.js (BCR-Core v5): hoc gop tat ca ban, co ve ti le nen, tu cham diem. */
const E = require('./engine');
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const judge = E.judge;

/* ---------- DATA ---------- */
let db = { tokens: {}, history: {}, model: E.newModel(), tx: {} };
const dealers = new Map();
let sample = null;
/* ---------- TAI XIU (lay du doan co san) ---------- */
const TX_KEY = process.env.CUTOOLS_TOKEN || 'f781ec418b382e8decb8852f8711f5f4'; // token nguon cutools (chi dung o server)
const GAMES = [];
const live = {};
const TX = null; // da bo tai xiu
// Them API khac: bien TX_EXTRA = "ten-game=https://link;ten2=https://link2" (moi game hoc rieng)
const EXTRA = {};
for (const item of ''.split(';')) {
  const m = item.trim().match(/^([a-z0-9]+(?:-[a-z0-9]+)*)=(https?:\/\/\S+)$/i);
  if (m) { EXTRA[m[1].toLowerCase()] = m[2]; if (!GAMES.includes(m[1].toLowerCase())) GAMES.push(m[1].toLowerCase()); }
}
const pickKey = (o, keys) => { for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k]; };
function chuanHoa(j) { // nhan nhieu kieu ten truong khac nhau
  if (j && typeof j.data === 'object' && !Array.isArray(j.data)) j = j.data;
  const xx = j.dices || j.xuc_xac || [];
  const o = Object.assign({}, j, {
    phien: pickKey(j, ['phien', 'session', 'sessionId', 'id']), tong: pickKey(j, ['tong', 'total', 'point']),
    xuc_xac_1: pickKey(j, ['xuc_xac_1', 'dice1', 'd1']) ?? xx[0], xuc_xac_2: pickKey(j, ['xuc_xac_2', 'dice2', 'd2']) ?? xx[1], xuc_xac_3: pickKey(j, ['xuc_xac_3', 'dice3', 'd3']) ?? xx[2],
  });
  const kq = String(pickKey(j, ['ket_qua', 'result']) ?? (Number(o.tong) >= 11 ? 'Tài' : 'Xỉu'));
  o.ket_qua = /^(tai|tài|big|t)$/i.test(kq) ? 'Tài' : /^(xiu|xỉu|small|x)$/i.test(kq) ? 'Xỉu' : kq;
  if (o.phien_hien_tai === undefined && o.phien !== undefined) o.phien_hien_tai = /^\d+$/.test(String(o.phien)) ? String(Number(o.phien) + 1).padStart(String(o.phien).length, '0') : o.phien + '+1';
  return o;
}
// ti le dung that cua 1 nguon du doan tren 50 van gan nhat cua game
function doDung(list, f) { const a = list.filter((x) => x[f]).slice(-50); return { n: a.length, r: a.length ? a.filter((x) => x[f] === x.kq).length / a.length : 0.5 }; }
function duDoan(g, S, j) {
  const h = S.list.filter((x) => x.kq === 'Tài' || x.kq === 'Xỉu');
  const tong = S.list.map((x) => x.tong).filter(Number.isFinite);
  const own = TX.analyze(h.map((x) => (x.kq === 'Tài' ? 'T' : 'X')).join(''), tong);
  const src = /^(Tài|Xỉu)$/.test(j.du_doan) ? j.du_doan : null;
  const a = doDung(S.list, 'own'), b = doDung(S.list, 'src');
  const dung = own.du_doan && (!src || a.r >= b.r);
  const dd = dung ? own.du_doan : src, st = dung ? a : b;
  return {
    dd, own: own.du_doan, src, nguon: dung ? 'engine' : 'api', cd: own.che_do || null,
    tc: st.n >= 20 ? Math.round(st.r * 100) + '%' : String((dung ? own.xac_suat : j.do_tin_cay) || '').slice(0, 8),
    vi: /sicbo/.test(g) && dd ? TX.vi(tong, dd).join(', ') : null,
  };
}
async function pollTx(g) {
  const [game, type] = g.split('-');
  try {
    const r = await fetch(EXTRA[g] || 'https://cutools.top/api_game_proxy.php?' + new URLSearchParams({ game, type, token: TX_KEY }), { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
    const j = chuanHoa((await r.json()) || {});
    if (j.phien === undefined) throw new Error('nguon tra ve sai dinh dang');
    const S = db.tx[g] || (db.tx[g] = { pend: {}, list: [] });
    const phien = String(j.phien).slice(0, 20);
    if (!S.list.some((x) => x.phien === phien)) {
      const p = S.pend[phien] || {};
      S.list.push({ phien, xx: [j.xuc_xac_1, j.xuc_xac_2, j.xuc_xac_3].map(Number), tong: Number(j.tong), kq: String(j.ket_qua).slice(0, 8), dd: p.dd || null, tc: p.tc || null, vi: p.vi || null, own: p.own || null, src: p.src || null, t: Date.now() });
      S.list = S.list.slice(-HIST_CAP);
      delete S.pend[phien];
      markDirty(false, true);
    }
    const nx = String(j.phien_hien_tai).slice(0, 20);
    if (!S.pend[nx]) S.pend = { [nx]: duDoan(g, S, j) };
    const out = {};
    for (const k of ['phien', 'xuc_xac_1', 'xuc_xac_2', 'xuc_xac_3', 'tong', 'ket_qua', 'phien_hien_tai']) if (j[k] !== undefined) out[k] = j[k];
    const P = S.pend[nx];
    if (P.dd) Object.assign(out, { du_doan: P.dd, do_tin_cay: P.tc, che_do: P.cd, nguon_du_doan: P.nguon }, P.vi ? { dudoan_vi: P.vi } : {});
    live[g] = { at: Date.now(), data: out, err: null };
  } catch (e) {
    live[g] = Object.assign({}, live[g], { err: e.name === 'TimeoutError' ? 'qua thoi gian' : 'loi nguon' });
  } finally {
    setTimeout(() => pollTx(g), 3000);
  }
}
let byHash = new Map();
const tables = new Map();
let lastPoll = { ok: false, at: 0, err: 'chua poll' };
const startedAt = Date.now();
let storage = 'file';

function reindex() {
  byHash = new Map();
  for (const t of Object.values(db.tokens)) byHash.set(t.hash, t.id);
}
const newId = () => crypto.randomBytes(5).toString('hex');
function mkToken() { return 'bcr_' + crypto.randomBytes(16).toString('hex'); }
function newRecord(name, days, unlimited, master, hours) {
  const d = unlimited ? 0 : Math.max(0, Math.floor(+days || 0));
  const gio = unlimited ? 0 : Math.max(0, Math.floor(+hours || 0));
  const token = mkToken();
  const rec = {
    id: newId(),
    name: String(name || 'Khach').slice(0, 60),
    tokenEnc: enc(token), hash: sha(token),
    days: unlimited || d || gio ? d : 1, hours: gio,
    unlimited: !!unlimited, master: !!master,
    createdAt: Date.now(), activatedAt: 0, expiresAt: 0,
    disabled: false, rate: 0, requests: 0, lastUsed: 0, lastIp: '',
  };
  db.tokens[rec.id] = rec;
  byHash.set(rec.hash, rec.id);
  markDirty(true, false);
  return { rec, token };
}
function status(t, now) {
  if (t.disabled) return 'locked';
  if (t.unlimited) return 'active';
  if (!t.activatedAt) return 'pending';
  return now >= t.expiresAt ? 'expired' : 'active';
}
function serializeTokens(plain) {
  return Object.values(db.tokens).map((t) => {
    const o = Object.assign({}, t);
    if (plain) { const tk = dec(t.tokenEnc); if (tk) o.token = tk; }
    return o;
  });
}
const OUT = new Set(['win', 'lose', 'hoa']);
const CODES = new Set(['P', 'B', 'PT', 'BT']);
const num = (x, d) => (Number.isFinite(+x) ? +x : d);
function importData(obj, mode) {
  if (!obj || typeof obj !== 'object') throw new Error('file khong hop le');
  if (mode === 'replace') db = { tokens: {}, history: {}, model: db.model, tx: {} };
  const have = new Set(Object.values(db.tokens).map((x) => x.hash));
  for (const t of Array.isArray(obj.tokens) ? obj.tokens : []) {
    if (!t || typeof t !== 'object') continue;
    let hash, tokenEnc;
    if (typeof t.token === 'string' && t.token) { hash = sha(t.token); tokenEnc = enc(t.token); }
    else if (typeof t.hash === 'string' && typeof t.tokenEnc === 'string') { hash = t.hash; tokenEnc = t.tokenEnc; }
    else continue;
    if (have.has(hash)) continue;
    have.add(hash);
    const id = /^[a-f0-9]{10}$/.test(t.id || '') && !db.tokens[t.id] ? t.id : newId();
    db.tokens[id] = {
      id, name: String(t.name || 'Khach').slice(0, 60), tokenEnc, hash,
      days: Math.max(0, Math.floor(num(t.days, 0))), hours: Math.max(0, Math.floor(num(t.hours, 0))), unlimited: !!t.unlimited, master: !!t.master,
      createdAt: num(t.createdAt, Date.now()), activatedAt: num(t.activatedAt, 0), expiresAt: num(t.expiresAt, 0),
      disabled: !!t.disabled, rate: Math.max(0, Math.floor(num(t.rate, 0))),
      devs: Array.isArray(t.devs) ? t.devs.slice(0, 20).map(String) : [], maxDev: clamp(Math.floor(num(t.maxDev, 0)), 0, 20),
      requests: Math.max(0, Math.floor(num(t.requests, 0))), lastUsed: num(t.lastUsed, 0), lastIp: String(t.lastIp || '').slice(0, 64),
    };
  }
  const hist = obj.history && typeof obj.history === 'object' ? obj.history : {};
  for (const ban of Object.keys(hist)) {
    if (!/^[A-Z0-9_-]{1,12}$/.test(ban) || !Array.isArray(hist[ban])) continue;
    const cur = db.history[ban] || [];
    const seen = new Set(cur.map((x) => x.t + '-' + x.n));
    for (const x of hist[ban]) {
      if (!x || !CODES.has(x.p) || !OUT.has(x.o) || !/^[BPT]$/.test(x.r)) continue;
      const it = { n: num(x.n, 0), sh: num(x.sh, 1), p: x.p, k: num(x.k, 0), r: x.r, o: x.o, t: num(x.t, 0), d: String(x.d || '').slice(0, 60), img: String(x.img || '').slice(0, 300) };
      if (!seen.has(it.t + '-' + it.n)) { cur.push(it); seen.add(it.t + '-' + it.n); }
    }
    cur.sort((a, b) => a.t - b.t);
    db.history[ban] = cur.slice(-HIST_CAP);
  }
  for (const g of GAMES) if (obj.tx && obj.tx[g] && Array.isArray(obj.tx[g].list)) db.tx[g] = { pend: obj.tx[g].pend || {}, list: obj.tx[g].list.slice(-HIST_CAP) };
  const m = obj.tx && obj.tx._meta;
  if (m) db.tx._meta = { sales: (Array.isArray(m.sales) ? m.sales : []).slice(-2000), notice: String(m.notice || '').slice(0, 200), maint: !!m.maint, dh: m.dh && typeof m.dh === 'object' ? m.dh : {}, seen: m.seen && typeof m.seen === 'object' ? m.seen : {}, notes: m.notes && typeof m.notes === 'object' ? m.notes : {} };
  if (obj.model && typeof obj.model === 'object' && (mode === 'replace' || !db.model.hands)) db.model = E.cleanModel(obj.model);
  reindex();
}

/* --- Postgres tuy chon (bang key-value, khong can tao tay) --- */
let pool = null;
async function pgInit() {
  if (!DATABASE_URL) return;
  try {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: DATABASE_URL, max: 2, connectionTimeoutMillis: 10000 });
    pool.on('error', (e) => console.log('[db] pg idle error', e.message));
    await pool.query('CREATE TABLE IF NOT EXISTS bcr_kv (k text PRIMARY KEY, v jsonb NOT NULL, updated_at timestamptz DEFAULT now())');
    storage = 'postgres';
    console.log('[db] da ket noi Postgres');
  } catch (e) {
    // co DATABASE_URL ma khong ket noi duoc: dung lai de Render chay lai, khong chay voi du lieu trong
    console.log('[db] Postgres loi, khoi dong lai:', e.message);
    process.exit(1);
  }
}
async function pgGet(k) {
  const r = await pool.query('SELECT v FROM bcr_kv WHERE k=$1', [k]);
  return r.rows[0] ? r.rows[0].v : null;
}
async function pgSet(k, v) {
  await pool.query(
    'INSERT INTO bcr_kv(k, v, updated_at) VALUES($1, $2::jsonb, now()) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, updated_at = now()',
    [k, JSON.stringify(v)]);
}

async function loadDB() {
  if (pool) {
    try {
      const tokens = await pgGet('tokens');
      const history = await pgGet('history');
      const model = await pgGet('model');
      const tx = await pgGet('tx');
      if (tokens || history) {
        importData({ tokens: tokens || [], history: history || {}, model, tx }, 'replace');
        console.log('[db] da nap tu Postgres -', Object.keys(db.tokens).length, 'token');
        return;
      }
    } catch (e) { console.log('[db] loi doc Postgres, khoi dong lai:', e.message); process.exit(1); } // tranh ghi de du lieu that
  }
  for (const f of [DATA_FILE, SEED_FILE]) {
    try {
      if (fs.existsSync(f)) {
        importData(JSON.parse(fs.readFileSync(f, 'utf8')), 'replace');
        console.log('[db] da nap', f, '-', Object.keys(db.tokens).length, 'token');
        if (pool) { dirtyTok = dirtyHist = dirtyModel = true; }
        return;
      }
    } catch (e) { console.log('[db] loi nap', f, e.message); }
  }
  console.log('[db] khoi tao moi');
}
let dirtyTok = false, dirtyHist = false, dirtyModel = false, saveTimer = null, saveDue = 0;
// urgent: token tao/sua/kich hoat -> luu sau ~1s. Con lai (dem request, lich su, mo hinh) gom 30s mot lan.
// kind: true = lich su, 'model' = mo hinh phan tich, con lai = token.
function markDirty(urgent, kind) {
  if (kind === true) dirtyHist = true; else if (kind === 'model') dirtyModel = true; else dirtyTok = true;
  const delay = urgent ? 800 : 30000;
  if (saveTimer && saveDue <= Date.now() + delay) return;
  clearTimeout(saveTimer);
  saveDue = Date.now() + delay;
  saveTimer = setTimeout(saveNow, delay);
}
async function saveNow() {
  clearTimeout(saveTimer); saveTimer = null; saveDue = 0;
  if (!dirtyTok && !dirtyHist && !dirtyModel) return;
  const wTok = dirtyTok, wHist = dirtyHist, wModel = dirtyModel;
  dirtyTok = dirtyHist = dirtyModel = false;
  const tokens = serializeTokens(false);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ tokens, history: db.history, model: db.model, tx: db.tx }));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) { console.log('[db] loi luu file', e.message); }
  if (pool) {
    try {
      if (wTok) await pgSet('tokens', tokens);
      if (wHist) { await pgSet('history', db.history); await pgSet('tx', db.tx); }
      if (wModel) await pgSet('model', db.model);
    } catch (e) {
      console.log('[db] loi luu Postgres', e.message);
      dirtyTok = dirtyTok || wTok; dirtyHist = dirtyHist || wHist; dirtyModel = dirtyModel || wModel;
      markDirty(false, false);
    }
  }
}
function ensureMaster() {
  if (Object.values(db.tokens).some((t) => t.master)) return;
  const { token } = newRecord('ADMIN-MASTER', 0, true, true);
  console.log('[+] Da tao token master (luu ma hoa). Chi in 1 lan:', token);
}

/* ---------- TABLES ---------- */
// Ghep chuoi moi (cur) voi chuoi cu (old): cur = old.slice(j) + ket qua moi.
// Tra ve e = vi tri trong cur noi old ket thuc (cur[e] la ket qua moi dau tien),
// hoac -1 neu la shoe moi. Chiu duoc nguon cat dau chuoi bat ky so luong nao.
function align(old, cur) {
  const mo = Math.min(12, old.length);
  for (let j = 0; j <= old.length - mo; j++) {
    if (cur.startsWith(old.slice(j))) return old.length - j;
  }
  if (old.length >= 10) {
    const pos = cur.lastIndexOf(old.slice(-10));
    if (pos >= 0) return pos + 10;
  }
  return -1;
}
// sanh co la bai (DG): du doan chinh lay tu bai con lai trong hop
function theoBai(t) {
  if (!t.pred) return;
  const h = (dealers.get(t.ban) || {}).hop, k = h && h.kq;
  const goc = t.pred.goc || t.pred;
  const a = (t.ss || []).slice(-30);
  const bai = k && k.chinh !== 'T' ? { phia: k.chinh, dung: a.filter((x) => x.bai).length, n: a.length } : null;
  const so = ((db.tx._meta || {}).dh || {})[t.ban];
  const th = E.tongHop(t.seq, bai, E.dungChinh(so) ? E.trongSoDai(so) : null);
  if (!th) return;
  // ban co la bai: lot Hoa chi theo bai con lai, va chi khi da dem gan du hop
  const lot = k ? !!k.lotHoa && k.van >= t.seq.length - 2 : !!goc.lot;
  const code = th.phia + (lot ? 'T' : '');
  const name = { B: 'banker', P: 'player' }[th.phia] + (lot ? ' tie' : '');
  t.pred = { ...goc, code, name, tile: th.tile, lot, goc };
  t.nguon = { nguon: th.cung + '/' + th.tong + ' cách cùng ý', n: 0 };
  if (t.pending) Object.assign(t.pending, { code, tile: th.tile, soBai: k ? k.chinh : null });
}
function updateTable(ban, seq, order) {
  const now = Date.now();
  let t = tables.get(ban);
  if (!t) {
    t = { ban, seq: '', shoe: 1, pending: null, pred: null, order, off: 0, recent: [], changedAt: now };
    tables.set(ban, t);
  }
  t.order = order;
  if (t.pred && seq === t.seq) return;
  // nguon chap chon tra ve chuoi cu hon vai ky tu: bo qua, dung coi la shoe moi
  const lost = t.seq.length - seq.length;
  if (t.pred && seq && lost > 0 && lost < 5 && t.seq.startsWith(seq)) return;
  const e = align(t.seq, seq);
  if (e >= 0) {
    const p = t.pending;
    if (p && e < seq.length) {
      const r = seq[e];
      { const kho = db.tx._meta || meta(), dh = kho.dh || (kho.dh = {}); // hoc dai han tu moi van that
        const so = E.hocDaiHan(dh[ban], seq.slice(0, e), r); if (so) { dh[ban] = so; markDirty(false, true); } }
      if (p.soBai && r !== 'T') t.ss = (t.ss || []).concat({ bai: p.soBai === r, cau: false }).slice(-60);
      const arr = db.history[ban] || (db.history[ban] = []);
      arr.push({ n: p.abs + 1, sh: t.shoe, p: p.code, k: p.tile, r, o: judge(p.code, r), t: now, d: (dealers.get(ban) || {}).name || '', img: imgUrl(ban) || '' });
      if (arr.length > HIST_CAP) arr.splice(0, arr.length - HIST_CAP);
      markDirty(false, true);
    }
    t.off += t.seq.length - e;
  } else {
    t.shoe++; t.off = 0; t.pending = null; t.recent = [];
  }
  t.seq = seq;
  t.changedAt = now;
  E.learnTable(db.model, ban, seq, t.off);
  markDirty(false, 'model');
  t.pred = E.predictNext(db.model, seq, t.off + seq.length, { tieOn: TIE_ON, lotQ: LOT_Q, recent: t.recent });
  t.recent.push(t.pred.code || '-');
  if (t.recent.length > 12) t.recent.shift();
  t.pending = t.pred.code ? { abs: t.off + seq.length, code: t.pred.code, tile: t.pred.tile } : null;
}
const r1 = (x) => Math.round(x * 1000) / 10;
function stats(ban) {
  const arr = db.history[ban] || [];
  let win = 0, lose = 0, hoa = 0, sideN = 0, sideOk = 0, tieCalls = 0, tieHit = 0, tileSum = 0;
  for (const x of arr) {
    if (x.o === 'win') win++; else if (x.o === 'lose') lose++; else hoa++;
    if (x.r !== 'T') { sideN++; if (x.p[0] === x.r) sideOk++; }
    if (x.p.length === 2) { tieCalls++; if (x.r === 'T') tieHit++; }
    tileSum += x.k;
  }
  const d = win + lose;
  return {
    win, lose, hoa, total: arr.length, rate: d ? r1(win / d) : 0,
    side: { n: sideN, ok: sideOk, rate: sideN ? r1(sideOk / sideN) : 0, bankerRate: sideN ? r1(arr.filter((x) => x.r === 'B').length / sideN) : 0 },
    tie: { calls: tieCalls, hit: tieHit },
    avgTile: arr.length ? Math.round(tileSum / arr.length) : 0,
  };
}
function overall() {
  let win = 0, lose = 0, hoa = 0, tieCalls = 0, tieHit = 0;
  const b = { '50-59': [0, 0], '60-69': [0, 0], '70+': [0, 0] };
  for (const arr of Object.values(db.history)) {
    for (const x of arr) {
      if (x.o === 'win') win++; else if (x.o === 'lose') lose++; else hoa++;
      if (x.p.length === 2) { tieCalls++; if (x.r === 'T') tieHit++; }
      if (x.o !== 'hoa') { const k = x.k >= 70 ? '70+' : x.k >= 60 ? '60-69' : '50-59'; b[k][x.o === 'win' ? 0 : 1]++; }
    }
  }
  const d = win + lose;
  return {
    win, lose, hoa, rate: d ? r1(win / d) : 0, tie: { calls: tieCalls, hit: tieHit },
    calib: Object.keys(b).map((k) => ({ k, win: b[k][0], lose: b[k][1], rate: b[k][0] + b[k][1] ? r1(b[k][0] / (b[k][0] + b[k][1])) : 0 })),
  };
}
const SOURCES = {
  SEXY: process.env.SOURCE_SEXY || 'https://apisexy.vpnsieutoc.site/data',
  DG: process.env.SOURCE_DG || 'https://apidg.vpnsieutoc.site/data',
};
// chat luong tung nguon: so lan goi, loi, dong hong, ket qua bi sua khac lich su
const nguonCL = {};
const cl = (k) => nguonCL[k] || (nguonCL[k] = { goi: 0, loi: 0, dong: 0, hong: 0, lech: 0, ms: 0, cuoi: 0, loiCuoi: '' });
async function poll(sanh = 'SEXY') {
  const q = cl(sanh), t0 = Date.now(); q.goi++;
  try {
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), 8000);
    const r = await fetch(SOURCES[sanh], { signal: ac.signal, headers: { 'user-agent': 'Mozilla/5.0' } });
    clearTimeout(to);
    const j = await r.json();
    q.ms = Date.now() - t0; q.cuoi = Date.now();
    const raw = j && (j.data || j.tables || j);
    const rows = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? Object.entries(raw).map(([k, v]) => Object.assign({ table: k }, v)) : [];
    if (!rows.length) throw new Error('data nguon khong hop le');
    sample = JSON.stringify(rows[0]).slice(0, 3000);
    const pick = (o, ...k) => { for (const x of k) if (o[x] !== undefined && o[x] !== null && o[x] !== '') return o[x]; return ''; };
    rows.forEach((row, i) => {
      const ban = String(pick(row, 'table', 'table_name', 'tableName', 'ban', 'name', 'id')).toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 12);
      if (!ban) return;
      const cu = dealers.get(ban) || {};
      dealers.set(ban, {
        seenAt: Date.now(), sanh, base: SOURCES[sanh], bai: cu.bai || null, hop: cu.hop || null, ls: cu.ls, sk: cu.sk, khoaBai: cu.khoaBai,
        name: String(pick(row, 'dealer', 'dealer_name', 'dealerName', 'nguoi_chia_bai')).slice(0, 60),
        img: String(pick(row, 'image_dealer', 'dealer_image', 'dealerImage', 'dealer_img', 'avatar', 'image', 'img', 'photo')),
      });
      // dong co ky tu la thi BO, khong cat ghep thanh du lieu "hop le"
      const tho = String(pick(row, 'result', 'results', 'ketqua', 'history', 'cau')).toUpperCase().replace(/[\s,;|-]/g, '');
      q.dong++;
      if (/[^BPT]/.test(tho)) { q.hong++; return; }
      const seq = tho, truoc = tables.get(ban);
      if (truoc && truoc.seq && !row.shuffle && seq.length >= truoc.seq.length && !seq.startsWith(truoc.seq)) q.lech++;
      Object.assign(dealers.get(ban), {
        goodRoad: String(row.goodRoad || '').slice(0, 60), round: +row.round || +row.play_id || null,
        shuffle: row.shuffle === true, time: String(row.time || '').slice(0, 20),
        prediction: String(row.prediction || '').slice(0, 4),
      });
      const bai = row.poker_readable, diem = row.points;
      // DG: chi lay bai khi da chia xong (dang cuoc = bai van truoc, co ket qua = van nay)
      if (bai && diem && (row.state === 1 || row.state === 5) && bai.player && bai.banker)
        dealers.get(ban).bai = { con: String(bai.player).slice(0, 20), cai: String(bai.banker).slice(0, 20), dcon: +diem.player || 0, dcai: +diem.banker || 0 };
      const d = dealers.get(ban);
      if (d.bai && (row.state === 1 || row.state === 5)) {
        d.hop = E.demBai(d.hop, d.bai.con, d.bai.cai, String(row.result || '').length, !!row.shuffle);
        const khoa = d.bai.con + '|' + d.bai.cai, x = khoa !== d.khoaBai && E.suKien(d.bai.con, d.bai.cai);
        if (x) { // moi bo bai chi tinh 1 lan
          d.khoaBai = khoa; const q = cl(sanh); q.baiKiem = (q.baiKiem || 0) + 1;
          if (x.p !== d.bai.dcon || x.b !== d.bai.dcai) q.lechDiem = (q.lechDiem || 0) + 1;
          else { d.ls = (d.ls || []).concat({ t: Date.now(), con: d.bai.con, cai: d.bai.cai, ...x }).slice(-40);
            const sk = d.sk || (d.sk = { n: 0 }); sk.n++;
            for (const k of ['doiCon', 'doiCai', 'diem6', 'longBaoCon', 'longBaoCai', 'tuNhien']) sk[k] = (sk[k] || 0) + (x[k] ? 1 : 0); }
        } else if (!x && khoa !== d.khoaBai) { d.khoaBai = khoa; cl(sanh).thieuBai = (cl(sanh).thieuBai || 0) + 1; }
      }
      const old = tables.get(ban);
      if (seq) updateTable(ban, seq, sanh === 'DG' ? 1000 + i : i);
      else if (row.shuffle === true && old && old.seq) Object.assign(old, { seq: '', pred: null, pending: null, recent: [], off: 0, shoe: old.shoe + 1, changedAt: Date.now() });
      if (tables.has(ban)) theoBai(tables.get(ban));
    });
    lastPoll = { ok: true, at: Date.now(), err: null };
  } catch (e) {
    q.loi++; q.loiCuoi = String(e && e.message).slice(0, 80);
    lastPoll = { ok: false, at: Date.now(), err: e.message };
  } finally {
    setTimeout(poll, POLL_MS, sanh);
  }
}
const sortedTables = () => [...tables.values()].sort((a, b) => a.order - b.order);
const isLive = (t) => Date.now() - t.changedAt < STALE_MS;
const pct = (x) => (x * 100).toFixed(1) + '%';
function imgUrl(ban) {
  const d = dealers.get(ban);
  if (!d || !d.img) return null;
  try { const u = new URL(d.img, d.base || SOURCE_URL); return /^https?:$/.test(u.protocol) ? u.href : null; } catch (e) { return null; }
}
const pubRow = (t, full, base = '') => {
  const p = t.pred;
  const row = {
    ban: t.ban,
    sanh: (dealers.get(t.ban) || {}).sanh || 'SEXY',
    bai: (dealers.get(t.ban) || {}).bai || null,
    dembai: (({ hop: h }) => (h && h.kq ? { ...h.kq, theo: (tables.get(t.ban) || {}).nguon || null } : null))(dealers.get(t.ban) || {}),
    dealer: (dealers.get(t.ban) || {}).name || null,
    anh: imgUrl(t.ban),
    anh_proxy: imgUrl(t.ban) ? base + '/dealer/' + t.ban : null,
    cau_dep: (dealers.get(t.ban) || {}).goodRoad || null,
    van_nguon: (dealers.get(t.ban) || {}).round || null,
    xao_bai: !!(dealers.get(t.ban) || {}).shuffle,
    gio: (dealers.get(t.ban) || {}).time || null,
    dudoan_nguon: (dealers.get(t.ban) || {}).prediction || null,
    dudoan: p ? p.name : 'cho',
    tile: (p ? p.tile : 0) + '%',
    dongthuan: p && p.code ? p.dongthuan + '%' : null,
    che_do: p ? p.che_do : null,
    hoa: p && p.code ? pct(p.pT) : null,
    lot_hoa: !!(p && p.lot),
    van: t.seq.length + 1,
    trangthai: isLive(t) ? 'chay' : 'nghi',
    cau: full ? t.seq : t.seq.slice(-30),
  };
  if (full) {   // lich su thang/thua gan nhat de khach xem ngay tren the ban
    const arr = db.history[t.ban] || [];
    let w = 0, l = 0, h = 0; for (const x of arr) { if (x.o === 'win') w++; else if (x.o === 'lose') l++; else h++; }
    row.kq = arr.slice(-24).map((x) => (x.o === 'win' ? 'W' : x.o === 'lose' ? 'L' : 'H')).join('');
    row.tk = { w, l, h };
  }
  if (full && p && p.code) row.xacsuat = { player: pct(p.pP), banker: pct(p.pB), tie: pct(p.pT) };
  return row;
};

/* ---------- MINI SERVER (khong can express) ---------- */
const routes = [];
function add(method, pattern, ...h) {
  const keys = [];
  const src = pattern.replace(/\/+$/, '').replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; });
  routes.push({ method, re: new RegExp('^' + src + '/?$'), keys, h });
}
const get = (p, ...h) => add('GET', p, ...h);
const post = (p, ...h) => add('POST', p, ...h);
const patch = (p, ...h) => add('PATCH', p, ...h);
const del = (p, ...h) => add('DELETE', p, ...h);

function decorate(res) {
  res.status = (c) => { res.statusCode = c; return res; };
  res.set = (o) => { for (const k of Object.keys(o)) res.setHeader(k, o[k]); return res; };
  res.json = (o) => { res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify(o, null, 2)); };
  res.send = (s, type) => { res.setHeader('Content-Type', type || 'text/plain; charset=utf-8'); res.end(s); };
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('qua lon'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!size) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(Object.assign(new Error('json khong hop le'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
// header do proxy cua Render gan; KHONG lay phan tu dau cua x-forwarded-for vi khach tu gia duoc
const clientIp = (req) => String(req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',').pop() || req.socket.remoteAddress || '').trim().slice(0, 64);
const baseUrl = (req) =>
  (process.env.PUBLIC_URL || (String(req.headers['x-forwarded-proto'] || 'http').split(',')[0] + '://' + req.headers.host)).replace(/\/$/, '');

/* ---------- TUONG LUA: gioi han tan suat + khoa IP do quet ---------- */
const flood = new Map(); // IP -> {n,t}
const banned = new Map(); // IP -> thoi diem het khoa
const PROBE = /wp-admin|wp-login|phpmyadmin|\.(env|git|php|aspx?|jsp|sql|bak)(\/|$)/i;
const RATE_IP = Number(process.env.RATE_IP) || 600; // request/phut cho 1 IP
setInterval(() => { const now = Date.now(); for (const [k, v] of flood) if (now - v.t > 60000) flood.delete(k); for (const [k, v] of banned) if (now > v) banned.delete(k); }, 60000).unref();
function firewall(req) {
  const ip = clientIp(req), now = Date.now();
  if ((banned.get(ip) || 0) > now) return 403;
  if (req.url.length > 2048) return 414;
  if (PROBE.test(req.url.split('?')[0])) {
    banned.set(ip, now + 3600000);
    denied.unshift({ t: now, ip, path: req.url.split('?')[0].slice(0, 80), error: 'do quet lo hong, khoa IP 1 gio' });
    if (denied.length > 100) denied.pop();
    return 403;
  }
  let f = flood.get(ip);
  if (!f || now - f.t > 60000) flood.set(ip, (f = { n: 0, t: now }));
  return ++f.n > RATE_IP ? 429 : 0;
}

// admin: chan yeu cau ghi tu trang khac, ghi nhat ky thao tac
function chanCheo(req) {
  if (!req.url.startsWith(ADMIN_PATH + '/api/') || req.method === 'GET' || req.method === 'OPTIONS') return false;
  const o = req.headers.origin;
  try { if (o && new URL(o).host !== req.headers.host) return true; } catch (e) { return true; }
  nhatKy.unshift({ t: Date.now(), ip: clientIp(req), viec: req.method + ' ' + req.url.split('?')[0].slice(ADMIN_PATH.length + 5).slice(0, 60) });
  if (nhatKy.length > 200) nhatKy.pop();
  return false;
}
const server = http.createServer(async (req, res) => {
  decorate(res);
  try {
    const block = firewall(req) || (chanCheo(req) ? 403 : 0);
    if (block) { res.statusCode = block; return res.end(); }
    const u = new URL(req.url, 'http://x');
    req.path = u.pathname;
    req.query = Object.fromEntries(u.searchParams);
    res.set({
      'Access-Control-Allow-Origin': ALLOWED_ORIGIN, 'Vary': 'Origin', 'Referrer-Policy': 'no-referrer',
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Token, X-Device',
      'Access-Control-Max-Age': '86400',
      'Access-Control-Allow-Private-Network': 'true',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Strict-Transport-Security': 'max-age=31536000', 'Cache-Control': 'no-store',
    });
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
    let route = null;
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(req.path);
      if (m) { route = r; req.params = {}; r.keys.forEach((k, i) => (req.params[k] = decodeURIComponent(m[i + 1]))); break; }
    }
    if (!route) return res.status(404).json({ success: false, error: 'khong tim thay' });
    req.body = {};
    if (req.method === 'POST' || req.method === 'PATCH') {
      req.body = await readBody(req, req.path === ADMIN_PATH + '/api/restore' ? 25e6 : 1e5);
    }
    let i = 0;
    const next = () => { const f = route.h[i++]; if (f) f(req, res, next); };
    next();
  } catch (e) {
    if (e.status) return res.status(e.status).json({ success: false, error: e.message });
    console.log('[x] loi xu ly', e && e.stack);
    if (!res.headersSent) res.status(500).json({ success: false, error: 'loi may chu' });
  }
});

get('/', (req, res) => res.send('BCR API online'));
get('/health', (req, res) => res.json({ ok: true, tables: tables.size, source: lastPoll.ok }));

/* --- API khach --- */
const hits = new Map();
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) { if (!v.length || now - v[v.length - 1] > 60000) hits.delete(k); } }, 60000).unref();
const PREVIEW_BOT = /bot|spider|crawler|facebookexternalhit|preview|embedly|slurp|whatsapp/i;
const CONTACT = 'vui long lien he telegram @K0ZT1 để hỗ trợ';
const denied = []; // nhat ky truy cap bi chan (RAM, mat khi restart)
function deny(req, res, code, error) {
  denied.unshift({ t: Date.now(), ip: clientIp(req), path: req.path.replace(/\/api\/[^/]+$/, '/api/***'), error });
  if (denied.length > 100) denied.pop();
  return res.status(code).json({ success: false, message: CONTACT, error });
}
// ten may doan tu trinh duyet (web gui them ?dn= neu may cho biet ten)
function tenMay(ua, dn) {
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android ([\d.]+)/.test(ua) ? 'Android ' + ua.match(/Android ([\d.]+)/)[1] : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : 'Khác';
  const br = /Edg/.test(ua) ? 'Edge' : /CriOS|Chrome/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'Công cụ/API';
  return [String(dn || '').replace(/[^\w .()+-]/g, '').slice(0, 40), os, br].filter(Boolean).join(' · ');
}
function ghiMay(id, req, now) {
  const all = meta().seen || (meta().seen = {}), c = all[id] || (all[id] = { may: {}, ips: {} });
  const ip = clientIp(req), dev = String(req.headers['x-device'] || 'ip:' + ip).slice(0, 40);
  const moi = !c.may[dev] || !c.ips[ip];
  const d = c.may[dev] || (c.may[dev] = { dau: now }), p = c.ips[ip] || (c.ips[ip] = { dau: now, n: 0 });
  Object.assign(d, { ten: tenMay(String(req.headers['user-agent'] || ''), req.query.dn || (d.ten || '').split(' · ').length > 2 && d.ten.split(' · ')[0]), ip, cuoi: now });
  p.cuoi = now; p.n++;
  for (const o of [c.may, c.ips]) { const k = Object.keys(o); if (k.length > 15) delete o[k.sort((a, b) => o[a].cuoi - o[b].cuoi)[0]]; }
  markDirty(false, true);
}
function needToken(req, res, next) {
  const h = String(req.headers.authorization || '');
  const tok = String(req.query.token || req.headers['x-token'] || (h.startsWith('Bearer ') ? h.slice(7) : '')).trim();
  if (!tok) return deny(req, res, 401, 'thieu token');
  // bot xem truoc link (Telegram, Facebook...) khong duoc kich hoat/dem gio cua khach
  if (PREVIEW_BOT.test(String(req.headers['user-agent'] || ''))) return res.json({ success: true, preview: true });
  const id = tok && byHash.get(sha(tok));
  const t = id && db.tokens[id];
  if (!t) {
    const ip = clientIp(req), now0 = Date.now(), f = badTry.get(ip) || { n: 0, t: now0 };
    if (now0 - f.t > 600000) { f.n = 0; f.t = now0; }
    f.n++; badTry.set(ip, f);
    if (f.n > 20) { res.set({ 'Retry-After': '600' }); return res.status(429).json({ success: false, error: 'qua nhieu lan sai, thu lai sau 10 phut' }); }
    return deny(req, res, 401, 'token khong hop le');
  }
  if ((badTry.get(clientIp(req)) || { n: 0 }).n > 20) return res.status(429).json({ success: false, error: 'qua nhieu lan sai, thu lai sau 10 phut' });
  const now = Date.now();
  (t.ips || (t.ips = new Map())).set(clientIp(req), now); // theo doi chia se key
  ghiMay(id, req, now);
  if (t.kickUntil > now) return deny(req, res, 403, 'token da bi khoa');
  if (t.disabled) return deny(req, res, 403, 'token da bi khoa');
  if (DEVICE_LOCK && !t.master) {
    const x = String(req.headers['x-device'] || '');
    const dev = /^[a-f0-9]{32}$/.test(x) ? x : 'ip:' + clientIp(req);
    t.devs = t.devs || [];
    if (!t.devs.includes(dev)) {
      if (t.devs.length >= (t.maxDev || MAX_DEV)) return deny(req, res, 403, 'key da dung tren thiet bi/mang khac');
      t.devs.push(dev); markDirty(true, false);
    }
  }
  if (!t.unlimited) {
    if (!t.activatedAt) { t.activatedAt = now; t.expiresAt = now + dur(t); markDirty(true, false); }
    if (now >= t.expiresAt) return deny(req, res, 403, 'token het han');
  }
  const lim = t.rate || RATE_LIMIT;
  const arr = (hits.get(t.id) || []).filter((x) => now - x < 60000);
  if (arr.length >= lim) {
    res.set({ 'Retry-After': '10' });
    return res.status(429).json({ success: false, error: 'qua gioi han ' + lim + ' request/phut' });
  }
  arr.push(now);
  hits.set(t.id, arr);
  t.requests++; t.lastUsed = now; t.lastIp = clientIp(req);
  markDirty(false, false);
  req.tok = t;
  next();
}
get('/bcr', needToken, (req, res) => res.json({ success: true, ban: sortedTables().map((t) => t.ban) }));
const rowVer = new Map(); let dem = 0;
// nen gzip + "khong doi thi khong gui lai" de tiet kiem bang thong
get('/bcr/all', needToken, (req, res) => {
  if (meta().maint && !req.tok.unlimited) return res.json({ success: true, v: 'baotri', data: [], notice: '🛠️ Đang bảo trì, vui lòng quay lại sau ít phút' });
  const full = req.query.full === '1', sanh = String(req.query.sanh || '').toUpperCase();
  const data = sortedTables().map((t) => pubRow(t, full, baseUrl(req))).filter((r) => !sanh || r.sanh === sanh);
  // moi ban co so phien ban rieng: chi gui ban da doi ke tu lan truoc
  for (const r of data) {
    const h = crypto.createHash('sha1').update(JSON.stringify({ ...r, gio: 0 })).digest('base64'), k = r.ban + (full ? '+' : '');
    let x = rowVer.get(r.ban); if (!x) rowVer.set(r.ban, (x = {}));
    if (!x[k] || x[k].h !== h) x[k] = { h, n: ++dem };
  }
  const so = (r) => rowVer.get(r.ban)[r.ban + (full ? '+' : '')].n;
  const ids = data.map((r) => r.ban), max = Math.max(0, ...data.map(so));
  const v = BOOT.toString(36) + '.' + max + '.' + crypto.createHash('sha1').update(ids.join()).digest('hex').slice(0, 6);
  const body = { success: true, v, exp: req.tok.unlimited ? 0 : req.tok.expiresAt || 0, unl: !!req.tok.unlimited, notice: meta().notice, bu: req.tok.buAt ? { h: req.tok.buH || 0, at: req.tok.buAt } : null };
  if (req.query.v === v) return res.json({ ...body, same: true });
  const [boot, tu] = String(req.query.v || '').split('.');
  const gui = boot === BOOT.toString(36) && +tu ? data.filter((r) => so(r) > +tu) : data;
  if (gui !== data) body.ids = ids;
  if (!/gzip/.test(req.headers['accept-encoding'] || '')) return res.json({ ...body, data: gui });
  res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.setHeader('Content-Encoding', 'gzip');
  res.end(require('zlib').gzipSync(JSON.stringify({ ...body, data: gui })));
});
function histView(ban, limit) {
  const items = (db.history[ban] || []).slice(-clamp(+limit || 150, 1, HIST_CAP)).reverse().map((x) => ({
    van: x.n, shoe: x.sh, dudoan: x.p, tile: x.k, ketqua: x.r, trangthai: x.o, thoigian: x.t,
    dealer: x.d || null, anh: x.img || null, n: x.n, p: x.p, r: x.r, o: x.o,
  }));
  return { ban, dealer: (dealers.get(ban) || {}).name || null, anh: imgUrl(ban), stats: stats(ban), items };
}
get('/bcr/history/:ban', needToken, (req, res) => {
  const ban = String(req.params.ban).toUpperCase();
  if (!tables.has(ban) && !db.history[ban]) return res.status(404).json({ success: false, error: 'khong co ban nay' });
  res.json(Object.assign({ success: true }, histView(ban, req.query.limit)));
});
// thong ke + kiem dinh 1 ban; luu san theo chuoi ket qua, co van moi moi tinh lai
const ptLuu = new Map();
function phanTichBan(ban) {
  const t = tables.get(ban);
  if (!t) return null;
  const k = ban + ':' + t.seq;
  if (!ptLuu.has(k)) {
    ptLuu.set(k, { ban, thongKe: E.thongKeLichSu(t.seq), kiemDinhHopNay: E.kiemDinh(t.seq), gioiHan: E.GIOI_HAN });
    if (ptLuu.size > 200) ptLuu.delete(ptLuu.keys().next().value);
  }
  const h = db.history[ban] || [], w = h.filter((x) => x.o === 'win').length, l = h.filter((x) => x.o === 'lose').length;
  return { ...ptLuu.get(k), duDoanDaGhi: E.ketLuan(w, w + l), daiHan: E.baoCaoDai(((db.tx._meta || {}).dh || {})[ban]) };
}
get('/bcr/phantich/:ban', needToken, (req, res) => {
  const r = phanTichBan(String(req.params.ban).toUpperCase());
  if (!r) return res.status(404).json({ success: false, error: 'khong co ban nay' });
  res.json({ success: true, ...r });
});
get('/bcr/:ban', needToken, (req, res) => {
  const t = tables.get(String(req.params.ban).toUpperCase());
  if (!t) return res.status(404).json({ success: false, error: 'khong co ban nay' });
  res.json(pubRow(t, req.query.full === '1', baseUrl(req)));
});

/* --- Tai xiu + anh dealer --- */
function txSend(req, res) {
  const g = String(req.params.game).toLowerCase();
  if (!GAMES.includes(g)) return res.status(404).json({ success: false, error: 'khong co game', games: GAMES });
  const L = live[g];
  if (!L || !L.data || Date.now() - L.at > 120000) return res.status(503).json({ success: false, error: 'nguon tam thoi chua co du lieu' });
  res.json(L.data);
}
get('/tx/:game', needToken, txSend);
get('/tx/:game/api/:token', (req, res, next) => { req.query.token = req.params.token; next(); }, needToken, txSend);
// chi tai URL do nguon cung cap (khach khong truyen URL), chan dia chi noi bo
get('/dealer/:ban', async (req, res) => {
  try {
    const d = dealers.get(String(req.params.ban).toUpperCase());
    const goc = d.base || SOURCE_URL;
    let u = new URL(d.img, goc), r;
    for (let hop = 0; ; hop++) { // theo toi da 3 lan chuyen huong, lan nao cung kiem tra dia chi
      const same = u.hostname === new URL(goc).hostname;
      if (!/^https?:$/.test(u.protocol) || (!same && (/^[\d.]+$|^\[|localhost$|\.internal$|\.local$/.test(u.hostname) || !u.hostname.includes('.')))) throw new Error('chan');
      r = await fetch(u, { redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(6000) });
      if (r.status < 300 || r.status > 399 || hop >= 3) break;
      u = new URL(r.headers.get('location'), u);
    }
    if (!r.ok || +r.headers.get('content-length') > 5e6) throw new Error('khong tai duoc');
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 5e6) throw new Error('qua lon');
    // nhan dang anh theo noi dung, vi nhieu CDN tra sai content-type
    const hex = buf.subarray(0, 4).toString('hex');
    const type = hex.startsWith('ffd8ff') ? 'image/jpeg' : hex === '89504e47' ? 'image/png' : hex === '47494638' ? 'image/gif' : buf.subarray(8, 12).toString() === 'WEBP' ? 'image/webp' : '';
    if (!type) throw new Error('khong phai anh');
    res.set({ 'Cache-Control': 'public, max-age=300' }).send(buf, type);
  } catch (e) { res.status(404).json({ success: false }); }
});

/* --- ADMIN --- */
const A = ADMIN_PATH;
const adminFile = [path.join(__dirname, 'public', 'admin.html'), path.join(__dirname, 'admin.html')].find((f) => fs.existsSync(f));
if (!adminFile) { console.log('[x] Khong thay admin.html (public/admin.html hoac cung thu muc server.js)'); process.exit(1); }
const adminHtml = fs.readFileSync(adminFile, 'utf8');
get(A, (req, res) =>
  res.set({
    'X-Robots-Tag': 'noindex', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data: https:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  }).send(adminHtml, 'text/html; charset=utf-8'));

function signSession(ip) {
  const p = String(Date.now() + 6 * 3600e3);
  return p + '.' + crypto.createHmac('sha256', SECRET).update('adm.' + p + ip).digest('hex');
}
function verifySession(s, ip) {
  const [p, sig] = String(s || '').split('.');
  if (!p || !sig || +p < Date.now()) return false;
  const good = crypto.createHmac('sha256', SECRET).update('adm.' + p + ip).digest('hex');
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}
const fails = new Map();
// 2FA cho admin (TOTP, Google Authenticator). Bat bang bien ADMIN_TOTP_SECRET (chuoi base32)
const TOTP = String(process.env.ADMIN_TOTP_SECRET || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
let lastStep = 0;
function totpStep(code, now = Date.now()) {
  const bits = [...TOTP].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from((bits.match(/.{8}/g) || []).map((b) => parseInt(b, 2)));
  for (const d of [-1, 0, 1]) {
    const step = Math.floor(now / 30000) + d, msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
    const h = crypto.createHmac('sha1', key).update(msg).digest(), o = h[19] & 15;
    if (step > lastStep && String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0') === String(code)) return step;
  }
  return 0;
}
post(A + '/api/login', (req, res) => {
  const ip = clientIp(req);
  const f = fails.get(ip) || { n: 0, t: 0 };
  if (Date.now() - f.t > 300000) f.n = 0;
  if (f.n >= 6) return res.status(429).json({ ok: false, error: 'Thử lại sau 5 phút' });
  if (!safeEq((req.body && req.body.password) || '', ADMIN_PASSWORD)) {
    f.n++; f.t = Date.now(); fails.set(ip, f);
    return res.status(401).json({ ok: false, error: 'Sai mật khẩu' });
  }
  if (TOTP) {
    const step = totpStep((req.body || {}).otp);
    if (!step) { f.n++; f.t = Date.now(); fails.set(ip, f); return res.status(401).json({ ok: false, error: 'Sai mã 2FA' }); }
    lastStep = step;
  }
  fails.delete(ip);
  res.json({ ok: true, session: signSession(ip) });
});
function adminAuth(req, res, next) {
  const h = String(req.headers.authorization || '');
  if (!verifySession(h.startsWith('Bearer ') ? h.slice(7) : '', clientIp(req))) return res.status(401).json({ ok: false, error: 'hết phiên' });
  next();
}

get(A + '/api/overview', adminAuth, (req, res) => {
  const now = Date.now();
  const toks = Object.values(db.tokens);
  res.json({
    ok: true, now,
    source: lastPoll, uptime: now - startedAt, rateLimit: RATE_LIMIT, staleMs: STALE_MS, storage, tieOn: TIE_ON,
    tokens: { total: toks.length, active: toks.filter((t) => status(t, now) === 'active').length },
    overall: overall(), score: E.scoreOf(db.model),
    tables: sortedTables().map((t) => ({
      ban: t.ban, code: t.pred && t.pred.code, name: t.pred ? t.pred.name : 'cho',
      tile: t.pred ? t.pred.tile : 0, pT: t.pred ? t.pred.pT : 0, lot: !!(t.pred && t.pred.lot), muc: t.pred ? t.pred.muc : 'thap',
      pP: t.pred ? t.pred.pP : 0, pB: t.pred ? t.pred.pB : 0, gap: t.pred ? t.pred.gap : 0, why: t.pred ? t.pred.why : [], analysts: t.pred ? t.pred.analysts : [], live: isLive(t), idle: now - t.changedAt,
      cau: t.seq, n: t.seq.length, shoe: t.shoe, stats: stats(t.ban),
    })),
  });
});
get(A + '/api/security', adminAuth, (req, res) => res.json({
  ok: true, denied,
  blocked: [...[...banned].map(([ip]) => ({ ip, n: 'dò quét' })), ...[...badTry].filter(([, f]) => f.n > 20 && Date.now() - f.t <= 600000).map(([ip, f]) => ({ ip, n: f.n }))],
}));
del(A + '/api/security/:ip', adminAuth, (req, res) => { badTry.delete(req.params.ip); banned.delete(req.params.ip); res.json({ ok: true }); });
get(A + '/api/tx', adminAuth, (req, res) => res.json({
  ok: true, hasKey: !!TX_KEY, sample,
  games: GAMES.map((g) => ({ id: g, live: live[g] || null, list: ((db.tx[g] || {}).list || []).slice(-60).reverse() })),
  bcr: sortedTables().map((t) => Object.assign(pubRow(t, false, baseUrl(req)), { live: isLive(t), cau: t.seq })),
}));
get(A + '/api/history/:ban', adminAuth, (req, res) => {
  const ban = String(req.params.ban).toUpperCase();
  res.json(Object.assign({ ok: true }, histView(ban, req.query.limit)));
});
function msgFor(base, token, rec) {
  const han = rec.unlimited ? 'không giới hạn' : hanText(rec) + ' (tính từ lúc bấm link / gọi API lần đầu)';
  return [
    'API BCR - ' + rec.name,
    'Token: ' + token,
    'Hạn dùng: ' + han,
    '',
    'Link API:',
    '- Tất cả bàn: ' + base + '/bcr/all?token=' + token,
    '- Lịch sử + dealer: ' + base + '/bcr/history/c01?token=' + token,
    '- 1 bàn (ví dụ C01): ' + base + '/bcr/c01?token=' + token,
    '',
    '',
    'Ví dụ JS:',
    "fetch('" + base + '/bcr/all?token=' + token + "').then(r=>r.json()).then(console.log)",
    '',
    'Kết quả 1 bàn: {"ban":"C01","dudoan":"player tie","tile":"61%","hoa":"11.8%","lot_hoa":true,"van":35,"trangthai":"chay","cau":"PTPPPBBPT..."}',
    'dudoan: player | banker | player tie | banker tie (luôn có dự đoán, ván nào cũng phân tích)',
    '"X tie" = lót Hòa: thắng nếu ra X hoặc Hòa, thua nếu ra cửa còn lại. Cược X không lót mà ra Hòa thì HÒA (hoàn tiền).',
    'tile = xác suất ước tính phía được chọn thắng (không tính Hòa) — gần 50% là bình thường, baccarat không có phía nào chắc. dongthuan = mức đồng thuận giữa các thuật toán (KHÔNG phải xác suất). hoa = xác suất ra Hòa ước tính.',
    'van = số ván đang dự đoán (ván tiếp theo). trangthai: chay (bàn đang ra ván) | nghi (bàn tạm dừng).',
    'Thêm ?full=1 để lấy toàn bộ cầu. Giới hạn ' + (rec.rate || RATE_LIMIT) + ' request/phút. Dự đoán cập nhật mỗi 1 giây.',
    'Dữ liệu chỉ để tham khảo, không đảm bảo thắng.',
  ].join('\n');
}
const tokView = (t, now) => ({
  id: t.id, name: t.name, token: dec(t.tokenEnc), days: t.days, hours: t.hours || 0, unlimited: t.unlimited, master: !!t.master,
  status: status(t, now), createdAt: t.createdAt, activatedAt: t.activatedAt, expiresAt: t.expiresAt,
  devs: (t.devs || []).length, maxDev: t.maxDev || MAX_DEV, rate: t.rate || 0, requests: t.requests, lastUsed: t.lastUsed, lastIp: t.lastIp,
});
get(A + '/api/tokens', adminAuth, (req, res) => {
  const now = Date.now();
  const list = Object.values(db.tokens).sort((a, b) => b.createdAt - a.createdAt).map((t) => tokView(t, now));
  res.json({ ok: true, now, base: baseUrl(req), rateLimit: RATE_LIMIT, items: list });
});
get(A + '/api/tokens/:id/message', adminAuth, (req, res) => {
  const t = db.tokens[req.params.id];
  if (!t) return res.status(404).json({ ok: false, error: 'không thấy token' });
  res.json({ ok: true, message: msgFor(baseUrl(req), dec(t.tokenEnc) || '(không giải mã được)', t) });
});
const GIA = { 2: 50, 7: 100, 15: 150, 30: 200 }; // ngay: gia (nghin dong)
const meta = () => db.tx._meta || (db.tx._meta = { sales: [], notice: '' });
function ghiBan(t, days, loai) {
  if (!GIA[days]) return;
  meta().sales = meta().sales.concat({ t: Date.now(), id: t.id, name: t.name, days, price: GIA[days], loai }).slice(-2000);
  markDirty(true, true);
}
get(A + '/api/insight', adminAuth, (req, res) => {
  const ips = {};
  for (const [id, t] of Object.entries(db.tokens)) if (t.ips) { for (const [ip, at] of t.ips) if (Date.now() - at > 3600000) t.ips.delete(ip); ips[id] = t.ips.size; }
  res.json({ ok: true, xoa: Object.fromEntries(Object.entries(db.tokens).map(([id, t]) => [id, hanXoa(t)]).filter((x) => x[1])), ips, maint: !!meta().maint, notes: meta().notes || {} });
});
post(A + '/api/maint', adminAuth, (req, res) => { meta().maint = !!(req.body || {}).on; markDirty(true, true); res.json({ ok: true }); });
post(A + '/api/note/:id', adminAuth, (req, res) => {
  if (!db.tokens[req.params.id]) return res.status(404).json({ ok: false, error: 'khong thay' });
  const b = req.body || {};
  (meta().notes || (meta().notes = {}))[req.params.id] = { tg: String(b.tg || '').slice(0, 60), note: String(b.note || '').slice(0, 200) };
  markDirty(true, true); res.json({ ok: true });
});
get(A + '/api/customer/:id', adminAuth, (req, res) => {
  const id = req.params.id, t = db.tokens[id];
  if (!t) return res.status(404).json({ ok: false, error: 'khong thay' });
  const c = (meta().seen || {})[id] || { may: {}, ips: {} };
  const sales = meta().sales.filter((s) => s.id === id);
  res.json({ ok: true, sales, total: sales.reduce((a, s) => a + s.price, 0),
    may: Object.entries(c.may).map(([dev, d]) => ({ dev, ...d, gan: (t.devs || []).includes(dev) })).sort((a, b) => b.cuoi - a.cuoi),
    ips: Object.entries(c.ips).map(([ip, p]) => ({ ip, ...p, chan: (banned.get(ip) || 0) > Date.now() })).sort((a, b) => b.cuoi - a.cuoi) });
});
post(A + '/api/device/:id', adminAuth, (req, res) => {
  const t = db.tokens[req.params.id];
  if (!t) return res.status(404).json({ ok: false, error: 'khong thay' });
  t.devs = (t.devs || []).filter((d) => d !== String((req.body || {}).dev)); markDirty(true, false); res.json({ ok: true });
});
post(A + '/api/banip', adminAuth, (req, res) => {
  const ip = String((req.body || {}).ip || '').trim().slice(0, 60);
  if (!ip || ip === clientIp(req)) return res.status(400).json({ ok: false, error: 'Không chặn được IP này' });
  banned.set(ip, Date.now() + 86400000); res.json({ ok: true });
});
get(A + '/api/phantich/:ban', adminAuth, (req, res) => res.json({ ok: true, ...(phanTichBan(String(req.params.ban).toUpperCase()) || {}) }));
get(A + '/api/quality', adminAuth, (req, res) => res.json({ ok: true, nguon: nguonCL }));
get(A + '/api/rev', adminAuth, (req, res) => {
  const x = [[...tables.values()].map((t) => t.ban + t.seq), Object.values(db.tokens).map((t) => [t.name, t.disabled, t.expiresAt, (t.devs || []).length, Date.now() - (t.lastUsed || 0) < 20000]),
    meta().sales.length, meta().notice, meta().maint, meta().donMin, Object.values(db.history).reduce((a, h) => a + h.length, 0), denied.length && denied[0].t, Object.values(nguonCL).map((q) => [q.loi, q.hong, q.lech, q.lechDiem, Date.now() - q.cuoi > 15000])];
  res.json({ ok: true, v: crypto.createHash('sha1').update(JSON.stringify(x)).digest('hex').slice(0, 12) });
});
get(A + '/api/dg', adminAuth, (req, res) => res.json({ ok: true, ban: [...dealers.entries()].filter(([, d]) => d.sanh === 'DG')
  .map(([ban, d]) => ({ ban, dealer: d.name, bai: d.bai, sk: d.sk || { n: 0 }, ls: (d.ls || []).slice(-10).reverse() })) }));
get(A + '/api/risk', adminAuth, (req, res) => {
  const sanh = {};
  for (const k of ['SEXY', 'DG']) {
    const ds = [...tables.values()].filter((t) => ((dealers.get(t.ban) || {}).sanh || 'SEXY') === k);
    const h = ds.flatMap((t) => db.history[t.ban] || []), w = h.filter((x) => x.o === 'win').length, l = h.filter((x) => x.o === 'lose').length;
    const seq = ds.map((t) => t.seq).join(''), c = (ch) => seq.split(ch).length - 1;
    const gd = [0, 1, 2].map((i) => h.slice().sort((a, b) => a.t - b.t).slice(Math.floor(h.length * i / 3), Math.floor(h.length * (i + 1) / 3)));
    sanh[k] = { ban: ds.length, van: seq.length, B: c('B'), P: c('P'), T: c('T'), backtest: E.ketLuan(w, w + l),
      giaiDoan: gd.map((a) => E.ketLuan(a.filter((x) => x.o === 'win').length, a.filter((x) => x.o !== 'hoa').length)), nguon: nguonCL[k] || null };
  }
  res.json({ ok: true, sanh, gioiHan: E.GIOI_HAN });
});
const nhatKy = [];
get(A + '/api/audit', adminAuth, (req, res) => res.json({ ok: true, items: nhatKy }));
// ---- DON DATA HET GIA TRI: key het han tu xoa sau X phut (chinh trong admin, mac dinh CLEAN_MINUTES hoac 30) ----
const DON_MS = (Number(process.env.CLEAN_MINUTES) || 30) * 60000, BOOT = Date.now();
// thoi gian cho truoc khi xoa key het han: meta().donMin (phut; 0 = xoa ngay; -1 = tat) hoac mac dinh
const donMs = () => { const m = meta().donMin; return typeof m !== 'number' ? DON_MS : m < 0 ? Infinity : m * 60000; };
const hanXoa = (t) => { const g = donMs(); return !t.master && !t.unlimited && g !== Infinity && status(t, Date.now()) === 'expired' ? Math.max(t.expiresAt, BOOT) + g : 0; };
function donKhach(all) { // all=true: xoa het key da het han ngay, khong cho
  const now = Date.now(); let xoa = 0;
  for (const [id, t] of Object.entries(db.tokens)) {
    if (t.master || t.unlimited || status(t, now) !== 'expired') continue;
    const han = hanXoa(t);
    if (!all && (!han || now < han)) continue;
    for (const [h, v] of byHash) if (v === id) byHash.delete(h);
    delete db.tokens[id]; if (meta().seen) delete meta().seen[id]; if (meta().notes) delete meta().notes[id];
    xoa++; // doanh thu (sales) van giu
  }
  if (xoa) { markDirty(true, false); markDirty(true, true); console.log('[don] da xoa ' + xoa + ' key het han'); }
  return xoa;
}
setInterval(() => {
  const now = Date.now();
  donKhach(false);
  for (const [ban, d] of dealers) { // ban nguon da go: chi xoa khi nguon van dang song
    const q = nguonCL[d.sanh] || {};
    if (now - d.seenAt > DON_MS && now - q.cuoi < 60000) { dealers.delete(ban); tables.delete(ban); rowVer.delete(ban); }
  }
  while (denied.length && now - denied[denied.length - 1].t > DON_MS) denied.pop();
}, 30000).unref();
get(A + '/api/clean', adminAuth, (req, res) => {
  const now = Date.now(), het = Object.values(db.tokens).filter((t) => !t.master && !t.unlimited && status(t, now) === 'expired');
  const m = meta().donMin;
  res.json({ ok: true, min: typeof m === 'number' ? m : null, macDinh: Math.round(DON_MS / 60000), choXoa: het.length, items: het.map((t) => ({ id: t.id, name: t.name, expiresAt: t.expiresAt, xoaLuc: hanXoa(t) })) });
});
post(A + '/api/clean', adminAuth, (req, res) => {
  const b = req.body || {};
  if (b.min !== undefined) { const m = Math.floor(+b.min); meta().donMin = m < 0 ? -1 : clamp(m, 0, 60 * 24 * 365); markDirty(true, true); }
  const xoa = b.now === true ? donKhach(true) : 0;
  res.json({ ok: true, xoa, min: meta().donMin });
});
// bang tong hop cho tab Ban cua admin: dealer, anh, cau day du, du doan, 14 van gan nhat da cham
get(A + '/api/ban', adminAuth, (req, res) => {
  const now = Date.now();
  res.json({
    ok: true, now, source: lastPoll, nguon: nguonCL,
    tables: sortedTables().map((t) => Object.assign(pubRow(t, true, ''), {
      live: isLive(t), idle: now - t.changedAt, shoe: t.shoe, stats: stats(t.ban),
      gan: (db.history[t.ban] || []).slice(-14).map((x) => x.o),
    })),
  });
});
// dong lich su du doan moi nhat cua moi ban (win/lose/hoa), loc theo sanh
get(A + '/api/feed', adminAuth, (req, res) => {
  const lim = clamp(+req.query.limit || 80, 1, 300), sanh = String(req.query.sanh || '').toUpperCase(), out = [];
  for (const [ban, arr] of Object.entries(db.history)) {
    const d = dealers.get(ban) || {}, s = d.sanh || 'SEXY';
    if (sanh && s !== sanh) continue;
    for (const x of arr.slice(-lim)) out.push({ ban, sanh: s, van: x.n, p: x.p, r: x.r, o: x.o, k: x.k, t: x.t, d: x.d || d.name || null });
  }
  out.sort((a, b) => b.t - a.t);
  res.json({ ok: true, items: out.slice(0, lim) });
});
get(A + '/api/sales', adminAuth, (req, res) => res.json({ ok: true, ...meta() }));
post(A + '/api/notice', adminAuth, (req, res) => { meta().notice = String((req.body || {}).text || '').slice(0, 200); markDirty(true, true); res.json({ ok: true }); });
post(A + '/api/kick/:id', adminAuth, (req, res) => {
  const t = db.tokens[req.params.id];
  if (!t || t.master) return res.status(404).json({ ok: false, error: 'khong da duoc' });
  t.kickUntil = Date.now() + 600000; t.devs = []; markDirty(true, false); res.json({ ok: true });
});
post(A + '/api/compensate', adminAuth, (req, res) => { // bu gio cho moi khach dang dung (khi server loi)
  const h = clamp(Math.floor(+(req.body || {}).hours) || 0, 1, 72);
  const a = Object.values(db.tokens).filter((t) => !t.unlimited && status(t, Date.now()) === 'active');
  a.forEach((t) => { t.expiresAt += h * HOUR; t.buAt = Date.now(); t.buH = h; }); markDirty(true, false); res.json({ ok: true, n: a.length });
});
get(A + '/api/history/:ban', adminAuth, (req, res) => res.json({ ok: true, ...histView(String(req.params.ban).toUpperCase(), 60) }));
post(A + '/api/tokens', adminAuth, (req, res) => {
  const b = req.body || {};
  const days = Math.floor(+b.days);
  const d = days || 0, gio = Math.floor(+b.hours || 0), tong = d * 24 + gio;
  if (!b.unlimited && !(d >= 0 && gio >= 0 && tong >= 1 && tong <= 87600)) return res.status(400).json({ ok: false, error: 'thời hạn từ 1 giờ đến 3650 ngày' });
  const { rec, token } = newRecord(b.name, d, !!b.unlimited, false, gio);
  ghiBan(rec, d, 'mua moi');
  const base = baseUrl(req);
  res.json({
    ok: true, token, record: tokView(rec, Date.now()),
    link: base + '/bcr/all?token=' + token, message: msgFor(base, token, rec),
  });
});
patch(A + '/api/tokens/:id', adminAuth, (req, res) => {
  const t = db.tokens[req.params.id];
  if (!t) return res.status(404).json({ ok: false, error: 'không thấy token' });
  const b = req.body || {};
  if (typeof b.name === 'string' && b.name.trim()) t.name = b.name.trim().slice(0, 60);
  if (typeof b.disabled === 'boolean' && !t.master) t.disabled = b.disabled;
  if (b.resetDevices === true) t.devs = [];
  if (b.maxDev !== undefined) t.maxDev = clamp(Math.floor(+b.maxDev) || 0, 0, 20);
  if (b.rate !== undefined) t.rate = clamp(Math.floor(+b.rate) || 0, 0, 10000);
  const addH = (Math.floor(+b.addDays) || 0) * 24 + (Math.floor(+b.addHours) || 0);
  if (addH && !t.unlimited) {
    if (t.activatedAt) t.expiresAt = Math.max(Date.now(), Math.max(t.expiresAt, Date.now()) + addH * HOUR);
    else {
      const h = Math.max(1, t.days * 24 + (t.hours || 0) + addH);
      t.days = Math.floor(h / 24); t.hours = h % 24;
    }
  }
  if (+b.addDays > 0) ghiBan(t, Math.floor(+b.addDays), 'gia han');
  markDirty(true, false);
  res.json({ ok: true, record: tokView(t, Date.now()), message: msgFor(baseUrl(req), dec(t.tokenEnc) || '(không giải mã được)', t) });
});
del(A + '/api/tokens/:id', adminAuth, (req, res) => {
  const t = db.tokens[req.params.id];
  if (!t) return res.status(404).json({ ok: false, error: 'không thấy token' });
  if (t.master) return res.status(400).json({ ok: false, error: 'không xóa được token master' });
  byHash.delete(t.hash); hits.delete(t.id); delete db.tokens[t.id];
  markDirty(true, false);
  res.json({ ok: true });
});
get(A + '/api/backup', adminAuth, (req, res) => {
  res.set({ 'Content-Disposition': 'attachment; filename="bcr-backup-' + new Date().toISOString().slice(0, 10) + '.json"' });
  res.json({ version: 5, exportedAt: Date.now(), tokens: serializeTokens(true), history: db.history, model: db.model, tx: db.tx });
});
post(A + '/api/restore', adminAuth, async (req, res) => {
  try {
    const mode = req.body && req.body.mode === 'merge' ? 'merge' : 'replace';
    importData(req.body && req.body.data, mode);
    ensureMaster();
    dirtyTok = dirtyHist = dirtyModel = true;
    await saveNow();
    res.json({ ok: true, tokens: Object.keys(db.tokens).length });
  } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});

async function shutdown() {
  dirtyTok = dirtyHist = dirtyModel = true;
  try { await saveNow(); } catch (e) { /* bo qua */ }
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

if (require.main === module) {
  (async () => {
    await pgInit();
    await loadDB();
    ensureMaster();
    reindex();
    server.headersTimeout = 15000; server.requestTimeout = 30000; server.maxHeadersCount = 60; // chong ket noi cham (slowloris)
    if (ADMIN_PASSWORD.length < 12) console.log('[!] ADMIN_PASSWORD ngan qua, nen dat tu 16 ky tu');
    server.listen(PORT, () => {
      console.log('[ok] BCR API chay cong', PORT, '| admin:', A, '| luu tru:', storage, '| lot Tie:', TIE_ON ? 'bat' : 'tat');
      Object.keys(SOURCES).forEach(poll);
    });
  })();
}
module.exports = { judge, align: E.align };
