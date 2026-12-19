'use strict';
/* BCR API - du doan tung ban doc lap, token thue theo ngay, admin /ngcthao */
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/* ---------- CONFIG ---------- */
const PORT = +process.env.PORT || 3000;
const SOURCE_URL = process.env.SOURCE_URL || 'https://bcrsexy.onrender.com/api/baccarat';
const POLL_MS = +process.env.POLL_MS || 1000;
const STALE_MS = +process.env.STALE_MS || 210000; // qua ngan nay khong co van moi => ban nghi
const RATE_LIMIT = +process.env.RATE_LIMIT || 120; // request / phut / token
const ADMIN_PATH = '/ngcthao';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const SEED_FILE = path.join(__dirname, 'seed.json');
const HIST_CAP = 600;
const DAY = 86400000;

let ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  ADMIN_PASSWORD = crypto.randomBytes(6).toString('hex');
  console.log('[!] Chua set ADMIN_PASSWORD. Mat khau tam (doi moi lan restart):', ADMIN_PASSWORD);
}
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

/* =====================================================================
 *  THUAT TOAN v2
 *  Luu y: moi van baccarat doc lap, khong thuat toan nao doan chac duoc.
 *  Ban nay chi bam sat cau va KHONG ep Tie.
 *
 *  - P/B: tron nhieu "chuyen gia" (Markov 1-3, bet, 1-1, nhip cau, da 10 van,
 *    xu huong ca shoe, khop mau) bang trong so tu hoc walk-forward tren chinh
 *    ban do (chuyen gia nao doan dung gan day thi trong so cao).
 *  - TIE: xac suat hoa = tron ti le shoe / 30 van gan nhat / khoang cach tu
 *    lan hoa truoc, bi keo manh ve 9.52%. KHONG dua vao "hoa lien tiep".
 *    Chi bao Tie khi: van truoc KHONG phai Tie, da cach lan Tie truoc du xa,
 *    va chua bao Tie trong may van gan day (cooldown).
 *       Tie rieng  : toi da 1 lan / 8 van, chi khi tin hieu rat manh
 *       P/B + Tie  : toi da 1 lan / 4 van
 *       con lai    : chi P/B
 *  tile = diem tin hieu (50-85), KHONG phai xac suat thang.
 * ===================================================================== */
const TIE_ON = process.env.TIE_PREDICT === '1'; // mac dinh TAT: chi du doan P/B, Tie chi la xac suat tham khao
const PI_T = 0.0952;   // ti le hoa co ban (8 bo bai)
const PB_B = 0.5068;   // P(B | khong hoa)
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

function markov(s, k, a) {
  const n = s.length;
  if (n <= k) return PB_B;
  const key = s.slice(n - k);
  let cb = 0, tot = 0;
  for (let i = k; i < n; i++) {
    if (s.substr(i - k, k) === key) { tot++; if (s[i] === 'B') cb++; }
  }
  return (cb + a * PB_B) / (tot + a);
}
function streakExp(s) {
  const n = s.length;
  if (n < 3) return PB_B;
  const last = s[n - 1];
  let L = 1;
  while (L < n && s[n - 1 - L] === last) L++;
  const runs = [];
  let c = 1;
  for (let i = 1; i < n; i++) { if (s[i] === s[i - 1]) c++; else { runs.push(c); c = 1; } }
  let ge = 0, gt = 0;
  for (const r of runs) { if (r >= L) { ge++; if (r > L) gt++; } }
  const cont = (gt + 1.5) / (ge + 3);
  return last === 'B' ? cont : 1 - cont;
}
function altExp(s) {
  const n = s.length;
  if (n < 4) return PB_B;
  const k = Math.min(8, n - 1);
  let a = 0;
  for (let i = n - k; i < n; i++) if (s[i] !== s[i - 1]) a++;
  const pd = (a + 1) / (k + 2);
  return s[n - 1] === 'B' ? 1 - pd : pd;
}
function momentum(s) {
  const w = s.slice(-10);
  let cb = 0;
  for (const c of w) if (c === 'B') cb++;
  return (cb + 1) / (w.length + 2);
}
function ppm(s) {
  const n = s.length;
  for (let k = Math.min(6, n - 2); k >= 2; k--) {
    const key = s.slice(n - k);
    let cb = 0, m = 0;
    for (let i = k; i < n; i++) {
      if (s.substr(i - k, k) === key) { m++; if (s[i] === 'B') cb++; }
    }
    if (m >= 2) return (cb + 1) / (m + 2);
  }
  return PB_B;
}
function runsOf(s) {
  const runs = [];
  for (let i = 0; i < s.length; i++) {
    const r = runs[runs.length - 1];
    if (r && r.ch === s[i]) r.len++; else runs.push({ ch: s[i], len: 1 });
  }
  return runs;
}
// nhip cau: voi (do dai chuoi truoc, do dai chuoi hien tai) giong hien tai thi chuoi tiep tuc hay lat sang
function runCtx(s) {
  const runs = runsOf(s);
  if (runs.length < 4) return PB_B;
  const cur = runs[runs.length - 1], prev = runs[runs.length - 2];
  const cap = (x) => Math.min(x, 4);
  let cont = 0, tot = 0;
  for (let i = 1; i < runs.length - 1; i++) {
    if (cap(runs[i - 1].len) !== cap(prev.len) || runs[i].len < cur.len) continue;
    tot++;
    if (runs[i].len > cur.len) cont++;
  }
  const pc = (cont + 1.5) / (tot + 3);
  return cur.ch === 'B' ? pc : 1 - pc;
}
function longBias(s) {
  let cb = 0;
  for (const c of s) if (c === 'B') cb++;
  return (cb + 10 * PB_B) / (s.length + 10);
}
const EXPERTS = {
  base: () => PB_B,
  m1: (s) => markov(s, 1, 2),
  m2: (s) => markov(s, 2, 3),
  m3: (s) => markov(s, 3, 4),
  streak: streakExp,
  alt: altExp,
  momentum: momentum,
  reversion: (s) => 1 - momentum(s),
  ppm: ppm,
  runctx: runCtx,
  long: longBias,
};
const LABEL = {
  m1: 'Markov 1', m2: 'Markov 2', m3: 'Markov 3', streak: 'Cầu bệt', alt: 'Cầu 1-1',
  momentum: 'Đà 10 ván', reversion: 'Hồi cân bằng', ppm: 'Khớp mẫu cầu', runctx: 'Nhịp cầu', long: 'Xu hướng shoe',
};

function predictSide(nt) {
  const names = Object.keys(EXPERTS);
  const loss = {};
  names.forEach((k) => (loss[k] = 0));
  for (let i = 6; i < nt.length; i++) {
    const hist = nt.slice(0, i);
    const y = nt[i] === 'B' ? 1 : 0;
    for (const k of names) {
      const p = clamp(EXPERTS[k](hist), 0.02, 0.98);
      loss[k] = loss[k] * 0.93 + (y ? -Math.log(p) : -Math.log(1 - p));
    }
  }
  const mn = Math.min(...names.map((k) => loss[k]));
  const w = {}, ps = {};
  let sw = 0;
  for (const k of names) {
    w[k] = Math.exp(-(loss[k] - mn));
    ps[k] = clamp(EXPERTS[k](nt), 0.02, 0.98);
    sw += w[k];
  }
  let p = 0;
  for (const k of names) p += (w[k] / sw) * ps[k];
  const side = p >= 0.5 ? 'B' : 'P';
  let agree = 0;
  for (const k of names) if ((ps[k] >= 0.5 ? 'B' : 'P') === side) agree += w[k] / sw;
  const pSide = Math.max(p, 1 - p);
  const tile = Math.min(85, Math.round(50 + 50 * clamp((pSide - 0.5) / 0.35, 0, 1) * agree));
  const why = names.filter((k) => k !== 'base')
    .map((k) => ({ k, s: (w[k] / sw) * Math.abs(ps[k] - 0.5) }))
    .sort((a, b) => b.s - a.s).slice(0, 3)
    .map((x) => LABEL[x.k] + ': ' + (ps[x.k] >= 0.5 ? 'Banker' : 'Player') + ' ' + Math.round(Math.max(ps[x.k], 1 - ps[x.k]) * 100) + '%');
  return { side, p, tile, why };
}

// xac suat hoa cho tung moc: out[j] = uoc luong cho van thu j (chi dung du lieu truoc j)
function tieSeries(seq) {
  const out = [];
  const n = seq.length;
  let nT = 0, lastT = -1;
  const bh = [0, 0, 0, 0, 0], bt = [0, 0, 0, 0, 0];
  for (let j = 0; j <= n; j++) {
    const gap = lastT < 0 ? j : j - 1 - lastT;
    const b = Math.min(4, Math.floor(gap / 5));
    const win = seq.slice(Math.max(0, j - 30), j);
    let t30 = 0;
    for (const c of win) if (c === 'T') t30++;
    const f1 = (nT + 60 * PI_T) / (j + 60);
    const f2 = (t30 + 30 * PI_T) / (win.length + 30);
    const f3 = (bh[b] + 40 * PI_T) / (bt[b] + 40);
    out.push(0.4 * f1 + 0.3 * f2 + 0.3 * f3);
    if (j < n) {
      const isT = seq[j] === 'T' ? 1 : 0;
      bt[b]++; bh[b] += isT;
      if (isT) { nT++; lastT = j; }
    }
  }
  return out;
}

const NAMES = { P: 'player', B: 'banker', T: 'tie', PT: 'player tie', BT: 'banker tie' };
// recent = cac ma da bao o nhung van truoc cua ban nay (de cooldown Tie)
function analyze(seq, recent) {
  recent = recent || [];
  const n = seq.length;
  const nt = seq.replace(/T/g, '');
  const base = { pT: PI_T, pP: (1 - PI_T) * (1 - PB_B), pB: (1 - PI_T) * PB_B, gap: 0, why: [] };
  if (n < 8 || nt.length < 6) return Object.assign({ code: null, name: 'cho', tile: 0 }, base);
  const sd = predictSide(nt);
  const ts = tieSeries(seq);
  const pT = clamp(ts[n], 0.04, 0.2);
  const hist = ts.slice(10, n);
  const r = hist.length ? hist.filter((x) => x <= pT).length / hist.length : 0.5;
  let gap = 0;
  while (gap < n && seq[n - 1 - gap] !== 'T') gap++;
  const lastTie = seq[n - 1] === 'T';
  const pureRecent = recent.slice(-8).indexOf('T') >= 0;
  const tieRecent = recent.slice(-3).some((c) => c.indexOf('T') >= 0);
  const free = !lastTie && !tieRecent;
  let code = sd.side, tile = sd.tile;
  const why = sd.why.slice();
  if (TIE_ON && free && !pureRecent && n >= 24 && gap >= 8 && pT >= 0.135 && r >= 0.95) {
    code = 'T';
    tile = Math.round(50 + 35 * clamp((pT - PI_T) / 0.08, 0, 1));
    why.unshift('Hòa ước tính ' + (pT * 100).toFixed(1) + '%, ' + gap + ' ván chưa ra Hòa');
  } else if (TIE_ON && free && n >= 16 && gap >= 5 && pT >= 0.11 && r >= 0.85) {
    code = sd.side + 'T';
    why.unshift('Lót Hòa ' + (pT * 100).toFixed(1) + '%, ' + gap + ' ván chưa ra Hòa');
  }
  return {
    code, name: NAMES[code], tile, gap, why,
    pT: +pT.toFixed(4), pP: +((1 - pT) * (1 - sd.p)).toFixed(4), pB: +((1 - pT) * sd.p).toFixed(4),
  };
}

function judge(code, r) {
  if (code === 'T') return r === 'T' ? 'win' : 'lose';
  if (code.length === 2) return r === 'T' || r === code[0] ? 'win' : 'lose';
  if (r === 'T') return 'hoa';
  return r === code ? 'win' : 'lose';
}

/* ---------- DATA ---------- */
let db = { tokens: {}, history: {} };
let byHash = new Map();
const tables = new Map();
let lastPoll = { ok: false, at: 0, err: 'chua poll' };
const startedAt = Date.now();

function reindex() {
  byHash = new Map();
  for (const t of Object.values(db.tokens)) byHash.set(t.hash, t.id);
}
function mkToken() { return 'bcr_' + crypto.randomBytes(16).toString('hex'); }
function newRecord(name, days, unlimited, master) {
  const token = mkToken();
  const rec = {
    id: crypto.randomBytes(5).toString('hex'),
    name: String(name || 'Khach').slice(0, 60),
    tokenEnc: enc(token), hash: sha(token),
    days: unlimited ? 0 : Math.max(1, Math.floor(+days || 1)),
    unlimited: !!unlimited, master: !!master,
    createdAt: Date.now(), activatedAt: 0, expiresAt: 0,
    disabled: false, requests: 0, lastUsed: 0, lastIp: '',
  };
  db.tokens[rec.id] = rec;
  byHash.set(rec.hash, rec.id);
  markDirty();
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
    if (plain) { o.token = dec(t.tokenEnc); delete o.tokenEnc; }
    return o;
  });
}
function importData(obj, mode) {
  if (!obj || typeof obj !== 'object') throw new Error('file khong hop le');
  if (mode === 'replace') { db = { tokens: {}, history: {} }; }
  for (const t of obj.tokens || []) {
    let token = t.token || (t.tokenEnc ? dec(t.tokenEnc) : null);
    if (!token) { console.log('[db] bo qua token', t.name, '(khong giai ma duoc - SECRET da doi?)'); continue; }
    const hash = sha(token);
    if (mode !== 'replace' && Object.values(db.tokens).some((x) => x.hash === hash)) continue;
    const rec = Object.assign({}, t, { hash, tokenEnc: enc(token) });
    delete rec.token;
    if (!rec.id) rec.id = crypto.randomBytes(5).toString('hex');
    db.tokens[rec.id] = rec;
  }
  for (const [ban, arr] of Object.entries(obj.history || {})) {
    const cur = db.history[ban] || [];
    const seen = new Set(cur.map((x) => x.t + '-' + x.n));
    for (const x of arr) if (!seen.has(x.t + '-' + x.n)) cur.push(x);
    cur.sort((a, b) => a.t - b.t);
    db.history[ban] = cur.slice(-HIST_CAP);
  }
  reindex();
}
function loadDB() {
  for (const f of [DATA_FILE, SEED_FILE]) {
    try {
      if (fs.existsSync(f)) {
        importData(JSON.parse(fs.readFileSync(f, 'utf8')), 'replace');
        console.log('[db] da nap', f, '-', Object.keys(db.tokens).length, 'token');
        return;
      }
    } catch (e) { console.log('[db] loi nap', f, e.message); }
  }
  console.log('[db] khoi tao moi');
}
let dirty = false, saveTimer = null;
function markDirty() {
  dirty = true;
  if (!saveTimer) saveTimer = setTimeout(saveNow, 8000);
}
function saveNow() {
  clearTimeout(saveTimer); saveTimer = null;
  if (!dirty) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ tokens: serializeTokens(false), history: db.history }));
    fs.renameSync(tmp, DATA_FILE);
    dirty = false;
  } catch (e) { console.log('[db] loi luu', e.message); }
}
function ensureMaster() {
  const m = Object.values(db.tokens).find((t) => t.master);
  if (m && dec(m.tokenEnc)) return;
  if (m) delete db.tokens[m.id];
  const { token } = newRecord('ADMIN-MASTER', 0, true, true);
  console.log('[+] Da tao token master (ma hoa luu tru):', token);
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
      const arr = db.history[ban] || (db.history[ban] = []);
      arr.push({ n: p.abs + 1, sh: t.shoe, p: p.code, k: p.tile, r, o: judge(p.code, r), t: now });
      if (arr.length > HIST_CAP) arr.splice(0, arr.length - HIST_CAP);
      markDirty();
    }
    t.off += t.seq.length - e;
  } else {
    t.shoe++; t.off = 0; t.pending = null; t.recent = [];
  }
  t.seq = seq;
  t.changedAt = now;
  t.pred = analyze(seq, t.recent);
  t.recent.push(t.pred.code || '-');
  if (t.recent.length > 12) t.recent.shift();
  t.pending = t.pred.code ? { abs: t.off + seq.length, code: t.pred.code, tile: t.pred.tile } : null;
}
function stats(ban) {
  const arr = db.history[ban] || [];
  let win = 0, lose = 0, hoa = 0, sideN = 0, sideOk = 0, tieCalls = 0, tieHit = 0;
  for (const x of arr) {
    if (x.o === 'win') win++; else if (x.o === 'lose') lose++; else hoa++;
    if (x.p !== 'T' && x.r !== 'T') { sideN++; if (x.p[0] === x.r) sideOk++; }
    if (String(x.p).indexOf('T') >= 0) { tieCalls++; if (x.r === 'T') tieHit++; }
  }
  const dec_ = win + lose;
  return {
    win, lose, hoa, total: arr.length, rate: dec_ ? Math.round((win / dec_) * 1000) / 10 : 0,
    side: { n: sideN, ok: sideOk, rate: sideN ? Math.round((sideOk / sideN) * 1000) / 10 : 0 },
    tie: { calls: tieCalls, hit: tieHit },
  };
}
async function poll() {
  try {
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), 8000);
    const r = await fetch(SOURCE_URL, { signal: ac.signal, headers: { 'user-agent': 'Mozilla/5.0' } });
    clearTimeout(to);
    const j = await r.json();
    if (!j || !Array.isArray(j.data)) throw new Error('data nguon khong hop le');
    j.data.forEach((row, i) => {
      const ban = String(row.table).toUpperCase();
      const seq = String(row.result || '').toUpperCase().replace(/[^BPT]/g, '');
      updateTable(ban, seq, i);
    });
    lastPoll = { ok: true, at: Date.now(), err: null };
  } catch (e) {
    lastPoll = { ok: false, at: Date.now(), err: e.message };
  } finally {
    setTimeout(poll, POLL_MS);
  }
}
const sortedTables = () => [...tables.values()].sort((a, b) => a.order - b.order);
const isLive = (t) => Date.now() - t.changedAt < STALE_MS;
const pct = (x) => (x * 100).toFixed(1) + '%';
const pubRow = (t, full) => ({
  ban: t.ban,
  dudoan: t.pred ? t.pred.name : 'cho',
  tile: (t.pred ? t.pred.tile : 0) + '%',
  xacsuat: t.pred && t.pred.code ? { player: pct(t.pred.pP), banker: pct(t.pred.pB), tie: pct(t.pred.pT) } : null,
  trangthai: isLive(t) ? 'chay' : 'nghi',
  cau: full ? t.seq : t.seq.slice(-30),
});

/* ---------- APP ---------- */
loadDB();
ensureMaster();
reindex();
const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Token',
    'Access-Control-Max-Age': '86400',
    'Access-Control-Allow-Private-Network': 'true',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Cache-Control': 'no-store',
  });
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
const baseUrl = (req) =>
  (process.env.PUBLIC_URL || (String(req.headers['x-forwarded-proto'] || req.protocol).split(',')[0] + '://' + req.headers.host)).replace(/\/$/, '');

app.get('/', (req, res) => res.type('text').send('BCR API online'));
app.get('/health', (req, res) => res.json({ ok: true, tables: tables.size, source: lastPoll.ok }));

/* --- API khach --- */
const hits = new Map();
function needToken(req, res, next) {
  const h = String(req.headers.authorization || '');
  const tok = String(req.query.token || req.headers['x-token'] || (h.startsWith('Bearer ') ? h.slice(7) : '')).trim();
  const id = tok && byHash.get(sha(tok));
  const t = id && db.tokens[id];
  if (!t) return res.status(401).json({ success: false, error: 'token khong hop le' });
  const now = Date.now();
  if (t.disabled) return res.status(403).json({ success: false, error: 'token da bi khoa' });
  if (!t.unlimited) {
    if (!t.activatedAt) { t.activatedAt = now; t.expiresAt = now + t.days * DAY; }
    if (now >= t.expiresAt) return res.status(403).json({ success: false, error: 'token het han' });
  }
  const arr = (hits.get(t.id) || []).filter((x) => now - x < 60000);
  if (arr.length >= RATE_LIMIT) {
    res.set('Retry-After', '10');
    return res.status(429).json({ success: false, error: 'qua gioi han ' + RATE_LIMIT + ' request/phut' });
  }
  arr.push(now);
  hits.set(t.id, arr);
  t.requests++; t.lastUsed = now; t.lastIp = clientIp(req);
  markDirty();
  next();
}
app.get('/bcr', needToken, (req, res) => res.json({ success: true, ban: sortedTables().map((t) => t.ban) }));
app.get('/bcr/all', needToken, (req, res) => {
  const full = req.query.full === '1';
  const rows = sortedTables().map((t) => JSON.stringify(pubRow(t, full)));
  res.type('application/json').send('{"success":true,"data":[\n' + rows.join(',\n') + '\n]}');
});
app.get('/bcr/:ban', needToken, (req, res) => {
  const t = tables.get(String(req.params.ban).toUpperCase());
  if (!t) return res.status(404).json({ success: false, error: 'khong co ban nay' });
  res.json(pubRow(t, req.query.full === '1'));
});

/* --- ADMIN --- */
const A = ADMIN_PATH;
const adminFile = [path.join(__dirname, 'public', 'admin.html'), path.join(__dirname, 'admin.html')].find((f) => fs.existsSync(f));
if (!adminFile) { console.log('[x] Khong thay admin.html (public/admin.html hoac cung thu muc server.js)'); process.exit(1); }
const adminHtml = fs.readFileSync(adminFile, 'utf8');
app.get([A, A + '/'], (req, res) =>
  res.set({ 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex' }).send(adminHtml));
app.use(A + '/api', express.json({ limit: '25mb' }));

function signSession() {
  const p = String(Date.now() + 12 * 3600e3);
  return p + '.' + crypto.createHmac('sha256', SECRET).update('adm.' + p).digest('hex');
}
function verifySession(s) {
  const [p, sig] = String(s || '').split('.');
  if (!p || !sig || +p < Date.now()) return false;
  const good = crypto.createHmac('sha256', SECRET).update('adm.' + p).digest('hex');
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}
const fails = new Map();
app.post(A + '/api/login', (req, res) => {
  const ip = clientIp(req);
  const f = fails.get(ip) || { n: 0, t: 0 };
  if (Date.now() - f.t > 300000) f.n = 0;
  if (f.n >= 6) return res.status(429).json({ ok: false, error: 'Thu lai sau 5 phut' });
  if (!safeEq((req.body && req.body.password) || '', ADMIN_PASSWORD)) {
    f.n++; f.t = Date.now(); fails.set(ip, f);
    return res.status(401).json({ ok: false, error: 'Sai mat khau' });
  }
  fails.delete(ip);
  res.json({ ok: true, session: signSession() });
});
function adminAuth(req, res, next) {
  const h = String(req.headers.authorization || '');
  if (!verifySession(h.startsWith('Bearer ') ? h.slice(7) : '')) return res.status(401).json({ ok: false, error: 'het phien' });
  next();
}
app.use(A + '/api', adminAuth);

app.get(A + '/api/overview', (req, res) => {
  const now = Date.now();
  const toks = Object.values(db.tokens);
  res.json({
    ok: true, now,
    source: lastPoll, uptime: now - startedAt, rateLimit: RATE_LIMIT, staleMs: STALE_MS,
    tokens: { total: toks.length, active: toks.filter((t) => status(t, now) === 'active').length },
    tables: sortedTables().map((t) => ({
      ban: t.ban, code: t.pred && t.pred.code, name: t.pred ? t.pred.name : 'cho',
      tile: t.pred ? t.pred.tile : 0, pT: t.pred ? t.pred.pT : 0,
      pP: t.pred ? t.pred.pP : 0, pB: t.pred ? t.pred.pB : 0, gap: t.pred ? t.pred.gap : 0,
      why: t.pred ? t.pred.why : [], live: isLive(t), idle: now - t.changedAt,
      cau: t.seq, n: t.seq.length, shoe: t.shoe, stats: stats(t.ban),
    })),
  });
});
app.get(A + '/api/history/:ban', (req, res) => {
  const ban = String(req.params.ban).toUpperCase();
  const lim = clamp(+req.query.limit || 150, 1, HIST_CAP);
  const arr = (db.history[ban] || []).slice(-lim).reverse();
  res.json({ ok: true, ban, stats: stats(ban), items: arr });
});
function msgFor(base, token, rec) {
  const han = rec.unlimited ? 'khong gioi han' : rec.days + ' ngay (tinh tu luc goi API lan dau)';
  return [
    'API BCR - ' + rec.name,
    'Token: ' + token,
    'Han dung: ' + han,
    '',
    'Link API:',
    '- 1 ban: ' + base + '/bcr/c01?token=' + token,
    '- Tat ca ban: ' + base + '/bcr/all?token=' + token,
    '',
    'Vi du JS:',
    "fetch('" + base + '/bcr/all?token=' + token + "').then(r=>r.json()).then(console.log)",
    '',
    'Ket qua 1 ban: {"ban":"C01","dudoan":"player tie","tile":"68%","xacsuat":{"player":"45.8%","banker":"44.6%","tie":"9.6%"},"trangthai":"chay","cau":"PTPPPBBPT..."}',
    'dudoan: player | banker | tie | player tie | banker tie | cho (chua du du lieu)',
    'xacsuat: uoc luong P/B/T van tiep theo. trangthai: chay (ban dang ra van) | nghi (ban tam dung, du doan chi mang tinh tham khao).',
    'tile = diem tin hieu cua thuat toan (50-85), khong phai xac suat thang.',
    'Them ?full=1 de lay toan bo cau. Gioi han ' + RATE_LIMIT + ' request/phut. Cap nhat moi 1 giay.',
    'Du lieu chi de tham khao, khong dam bao thang.',
  ].join('\n');
}
const tokView = (t, now) => ({
  id: t.id, name: t.name, token: dec(t.tokenEnc), days: t.days, unlimited: t.unlimited, master: !!t.master,
  status: status(t, now), createdAt: t.createdAt, activatedAt: t.activatedAt, expiresAt: t.expiresAt,
  requests: t.requests, lastUsed: t.lastUsed, lastIp: t.lastIp,
});
app.get(A + '/api/tokens', (req, res) => {
  const now = Date.now();
  const list = Object.values(db.tokens).sort((a, b) => b.createdAt - a.createdAt).map((t) => tokView(t, now));
  res.json({ ok: true, now, base: baseUrl(req), items: list });
});
app.post(A + '/api/tokens', (req, res) => {
  const b = req.body || {};
  const days = Math.floor(+b.days);
  if (!b.unlimited && !(days >= 1 && days <= 3650)) return res.status(400).json({ ok: false, error: 'so ngay 1-3650' });
  const { rec, token } = newRecord(b.name, days, !!b.unlimited, false);
  const base = baseUrl(req);
  res.json({
    ok: true, token, record: tokView(rec, Date.now()),
    link: base + '/bcr/all?token=' + token, message: msgFor(base, token, rec),
  });
});
app.patch(A + '/api/tokens/:id', (req, res) => {
  const t = db.tokens[req.params.id];
  if (!t) return res.status(404).json({ ok: false, error: 'khong thay token' });
  const b = req.body || {};
  if (typeof b.name === 'string' && b.name.trim()) t.name = b.name.trim().slice(0, 60);
  if (typeof b.disabled === 'boolean' && !t.master) t.disabled = b.disabled;
  const add = Math.floor(+b.addDays);
  if (add) {
    if (t.activatedAt) {
      const from = Math.max(t.expiresAt, Date.now());
      t.expiresAt = Math.max(Date.now(), from + add * DAY);
    } else t.days = Math.max(1, t.days + add);
  }
  markDirty();
  res.json({ ok: true, record: tokView(t, Date.now()), message: msgFor(baseUrl(req), dec(t.tokenEnc), t) });
});
app.delete(A + '/api/tokens/:id', (req, res) => {
  const t = db.tokens[req.params.id];
  if (!t) return res.status(404).json({ ok: false, error: 'khong thay token' });
  if (t.master) return res.status(400).json({ ok: false, error: 'khong xoa duoc token master' });
  byHash.delete(t.hash); hits.delete(t.id); delete db.tokens[t.id];
  markDirty();
  res.json({ ok: true });
});
app.get(A + '/api/backup', (req, res) => {
  res.set('Content-Disposition', 'attachment; filename="bcr-backup-' + new Date().toISOString().slice(0, 10) + '.json"');
  res.json({ version: 1, exportedAt: Date.now(), tokens: serializeTokens(true), history: db.history });
});
app.post(A + '/api/restore', (req, res) => {
  try {
    const mode = req.body && req.body.mode === 'merge' ? 'merge' : 'replace';
    importData(req.body && req.body.data, mode);
    ensureMaster();
    dirty = true; saveNow();
    res.json({ ok: true, tokens: Object.keys(db.tokens).length });
  } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});

process.on('SIGTERM', () => { dirty = true; saveNow(); process.exit(0); });
process.on('SIGINT', () => { dirty = true; saveNow(); process.exit(0); });
app.listen(PORT, () => {
  console.log('[ok] BCR API chay cong', PORT, '| admin:', A);
  poll();
});
module.exports = { analyze, judge };
