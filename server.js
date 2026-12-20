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
const CONTACT = 'vui lòng liên hệ tele @K0ZT1 để sử dụng api';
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
 *  THUAT TOAN v4 - CONTEXT MIXING (moi ban 1 learner rieng, walk-forward, khong dung chung giua cac ban)
 *  Luu y: moi van baccarat doc lap; khong thuat toan nao doan chac duoc (loi the nha cai Banker ~1.06%,
 *  Player ~1.24%, Tie ~14.4%). Neu bai la ngau nhien that thi he thong se tu ket luan "chua co tin hieu".
 *
 *  - 12 ngu canh tu khai pha (1-6 van gan nhat, chuoi do dai cau, cau hien tai/cau truoc, khoang cach Hoa,
 *    giai doan shoe, lech shoe, muc hon loan) hoc tan suat Banker RIENG tung ban qua nhieu shoe.
 *  - 5 tin hieu cau (bet, 1-1, 2-2, rong, road dan xuat Big Eye/Small/Cockroach xem truoc van sau).
 *  - Bo tron logistic online: trong so rieng theo dang cau (7 dang), 3 toc do hoc, tu chon bang Hedge.
 *  - Moi van duoc cham diem TRUOC khi hoc; /api/overview co acc, log-loss, Brier, calibration, kiem dinh z.
 *  - Huong P/B = so sanh xac suat voi ti le nen (50.68%) => luon theo bang chung, khong co dap an co dinh.
 *  - TIE: xac suat hoa = tron ti le shoe / 30 van gan nhat / khoang cach tu lan hoa truoc, bi keo
 *    manh ve 9.52%. Mac dinh khong bao Tie (TIE_PREDICT=1 de bat).
 *  tile = xac suat (%) cua ben duoc chon trong van P/B. KHONG phai ti le thang.
 * ===================================================================== */
const TIE_ON = process.env.TIE_PREDICT !== '0'; // mac dinh BAT: co the lot Hoa (P + T / B + T). Dat TIE_PREDICT=0 de tat
const PI_T = 0.0952;   // ti le hoa co ban (8 bo bai)
const PB_B = 0.5068;   // P(B | khong hoa)
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

/* ---------- ENGINE v4: CONTEXT MIXING (moi ban 1 learner rieng, walk-forward) ---------- */
const NREG = 7, MIXLR = [0.005, 0.02, 0.08], CTX_A = 12;
const REGS = ['Chưa đủ dữ liệu', 'Rồng / bệt dài', 'Cầu 1-1 (ping-pong)', 'Cầu 2-2', 'Cầu nhảy (chop)', 'Cầu bệt', 'Cầu lẫn'];
const squash = (z) => 1 / (1 + Math.exp(-clamp(z, -12, 12)));
const stretch = (p) => { p = clamp(p, 1e-4, 1 - 1e-4); return Math.log(p / (1 - p)); };
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

function markov(s, k, a) {
  const n = s.length;
  if (n <= k) return PB_B;
  const key = s.slice(n - k);
  let cb = 0, tot = 0;
  for (let i = k; i < n; i++) if (s.substr(i - k, k) === key) { tot++; if (s[i] === 'B') cb++; }
  return (cb + a * PB_B) / (tot + a);
}
function runsOf(s) {
  const runs = [];
  for (let i = 0; i < s.length; i++) {
    const r = runs[runs.length - 1];
    if (r && r.ch === s[i]) r.len++; else runs.push({ ch: s[i], len: 1 });
  }
  return runs;
}
function ent2(s, w) {
  const x = s.slice(-w);
  if (x.length < 2) return 1;
  let b = 0;
  for (const c of x) if (c === 'B') b++;
  const p = b / x.length;
  return p === 0 || p === 1 ? 0 : -(p * Math.log2(p) + (1 - p) * Math.log2(1 - p));
}

const side2s = (c) => (c === 'B' ? 1 : -1);
const colsOf = (nt) => runsOf(nt).map((r) => r.len);
// road dan xuat k (1 Big Eye, 2 Small, 3 Cockroach): 'R' do (cau deu), 'B' xanh (cau loan)
function derivedRoad(cols, k) {
  const out = [];
  for (let c = k; c < cols.length; c++) {
    for (let r = c === k ? 1 : 0; r < cols[c]; r++) {
      if (r === 0) out.push(cols[c - 1] === cols[c - 1 - k] ? 'R' : 'B');
      else out.push(cols[c - k] === r ? 'B' : 'R');
    }
  }
  return out;
}
// xem truoc: van tiep theo ra giong (same) hay doi (opp) thi tung road dan xuat se ra do hay xanh
function roadVote(nt) {
  const last = nt[nt.length - 1], opp = last === 'B' ? 'P' : 'B';
  let vote = 0;
  for (let k = 1; k <= 3; k++) {
    const lb = derivedRoad(colsOf(nt), k).length;
    const a = derivedRoad(colsOf(nt + last), k), b = derivedRoad(colsOf(nt + opp), k);
    const ea = a.length > lb ? a[a.length - 1] : null, eb = b.length > lb ? b[b.length - 1] : null;
    if (ea === 'R' && eb !== 'R') vote++; else if (eb === 'R' && ea !== 'R') vote--;
  }
  return vote;
}
// tin hieu tung chien luoc: +1 = Banker, -1 = Player, 0 = khong co tin hieu
function patternSignals(nt) {
  const g = { bet: 0, chop: 0, pingpong: 0, haihai: 0, road: 0, dragon: 0 };
  if (nt.length < 4) return g;
  const runs = runsOf(nt), n = runs.length, cur = runs[n - 1], same = side2s(cur.ch), opp = -same;
  g.bet = same; g.chop = opp;
  if (n >= 4 && runs.slice(-4).every((r) => r.len === 1)) g.pingpong = opp;
  if (n >= 3 && runs[n - 2].len === 2 && runs[n - 3].len === 2) g.haihai = cur.len === 1 ? same : cur.len === 2 ? opp : 0;
  if (cur.len >= 4) g.dragon = same;
  if (nt.length >= 8) { const v = roadVote(nt); g.road = v > 0 ? same : v < 0 ? opp : 0; }
  return g;
}
function regimeOf(runs) {
  const n = runs.length, cur = runs[n - 1];
  if (!cur) return 'Chưa đủ dữ liệu';
  if (cur.len >= 4) return 'Rồng / bệt dài';
  if (n >= 5 && runs.slice(-5).every((r) => r.len === 1)) return 'Cầu 1-1 (ping-pong)';
  if (n >= 4 && runs.slice(-3).every((r) => r.len === 2)) return 'Cầu 2-2';
  const w = runs.slice(-6), avg = w.reduce((a, r) => a + r.len, 0) / w.length;
  return avg <= 1.4 ? 'Cầu nhảy (chop)' : avg >= 2.4 ? 'Cầu bệt' : 'Cầu lẫn';
}


const CTX_NAMES = ['o1', 'o2', 'o3', 'o4', 'o5', 'o6', 'runsig', 'runrel', 'tiectx', 'phase', 'shoediff', 'ent'];
const EXP_NAMES = ['bet', 'pingpong', 'haihai', 'dragon', 'road'];
const IN_NAMES = [...CTX_NAMES, ...EXP_NAMES, 'bias'];
const NIN = IN_NAMES.length;
const IN_LABEL = {
  o1: 'Mẫu 1 ván', o2: 'Mẫu 2 ván', o3: 'Mẫu 3 ván', o4: 'Mẫu 4 ván', o5: 'Mẫu 5 ván', o6: 'Mẫu 6 ván',
  runsig: 'Mẫu độ dài 3 cầu', runrel: 'Cầu hiện tại / cầu trước', tiectx: 'Mẫu theo Hòa', phase: 'Giai đoạn shoe',
  shoediff: 'Lệch shoe B-P', ent: 'Mức hỗn loạn', bet: 'Theo bệt', pingpong: 'Cầu 1-1', haihai: 'Cầu 2-2',
  dragon: 'Rồng', road: 'Road dẫn xuất', bias: 'Nền',
};
const initW = () => IN_NAMES.map((nm) => (nm === 'bias' ? stretch(PB_B) : CTX_NAMES.includes(nm) ? 0.12 : 0.02));

// ngu canh cua van thu i (chi dung seq[0..i-1]); null = chua du du lieu cho ngu canh do
function ctxKeysOf(seq, i, off) {
  const h = seq.slice(0, i), nt = h.replace(/T/g, ''), L = nt.length, o = {}, last = L ? nt[L - 1] : '-';
  for (let k = 1; k <= 6; k++) o['o' + k] = L >= k ? nt.slice(-k) : null;
  const rs = runsOf(nt), R = rs.length;
  o.runsig = R >= 3 ? rs.slice(-3).map((r) => Math.min(r.len, 4)).join('') + last : null;
  o.runrel = R >= 2 ? Math.min(rs[R - 1].len, 6) + '/' + Math.min(rs[R - 2].len, 6) + last : null;
  let g = 0;
  while (g < i && h[i - 1 - g] !== 'T') g++;
  o.tiectx = L >= 2 ? Math.min(g, 6) + nt.slice(-2) : null;
  o.phase = Math.min(6, Math.floor((off + i) / 10)) + last;
  let nB = 0;
  for (const c of nt) if (c === 'B') nB++;
  o.shoediff = clamp(nB - (L - nB), -6, 6) + last;
  o.ent = Math.round(ent2(nt, 10) * 4) + last;
  return o;
}
function buildInput(ml, seq, i, off) {
  const nt = seq.slice(0, i).replace(/T/g, ''), keys = ctxKeysOf(seq, i, off), x = new Array(NIN).fill(0), stat = {};
  CTX_NAMES.forEach((nm, j) => {
    const key = keys[nm];
    if (key == null) return;
    const c = ml.ctx[nm + '|' + key] || [0, 0];
    x[j] = stretch((c[0] + CTX_A * PB_B) / (c[1] + CTX_A)) - stretch(PB_B);
    stat[nm] = { key, b: c[0], n: c[1] };
  });
  const sg = patternSignals(nt), runs = runsOf(nt);
  EXP_NAMES.forEach((nm, j) => { x[CTX_NAMES.length + j] = sg[nm]; });
  x[NIN - 1] = 1;
  return { x, keys, stat, nt, runs, reg: Math.max(0, REGS.indexOf(regimeOf(runs))) };
}
const newLearner = () => ({
  ctx: {}, st: {}, shoes: 0, shoeKey: null, done: 0, off: 0, n: 0,
  mix: MIXLR.map(() => Array.from({ length: NREG }, () => initW())), hl: MIXLR.map(() => 0),
  sc: { n: 0, hit: 0, hitB: 0, ll: 0, llB: 0, br: 0, brB: 0, cal: Array.from({ length: 10 }, () => ({ n: 0, b: 0 })) },
});
// 3 bo tron (toc do hoc khac nhau) duoc trong so hoa theo log-loss gan day: tu chon toc do hoc
function mixPredict(ml, inp) {
  const pm = ml.mix.map((M) => squash(dot(M[inp.reg], inp.x)));
  const mn = Math.min(...ml.hl), v = ml.hl.map((l) => Math.exp(-(l - mn))), sv = v.reduce((a, c) => a + c, 0);
  let p = 0;
  for (let m = 0; m < pm.length; m++) p += (v[m] / sv) * pm[m];
  return { p, pm, v: v.map((a) => a / sv) };
}
function mixLearn(ml, inp, y) {
  ml.mix.forEach((M, m) => {
    const W = M[inp.reg], p = squash(dot(W, inp.x)), e = y - p;
    for (let j = 0; j < NIN; j++) W[j] = clamp(W[j] + MIXLR[m] * e * inp.x[j], -6, 6);
    ml.hl[m] = ml.hl[m] * 0.99 - Math.log(clamp(y ? p : 1 - p, 1e-6, 1));
  });
  for (const nm of CTX_NAMES) {
    const key = inp.keys[nm];
    if (key == null) continue;
    const k = nm + '|' + key, c = ml.ctx[k] || (ml.ctx[k] = [0, 0]);
    c[0] += y; c[1]++;
  }
}
const sideOf = (p) => (p >= PB_B ? 'B' : 'P');
// DAN CHIEN LUOC: +1 = Banker, -1 = Player, 0 = khong co tin hieu. Moi ban tu cham diem tung chien luoc (giam dan theo thoi gian)
function stratSignals(nt) {
  const g = patternSignals(nt), L = nt.length;
  const o = { bet: g.bet, chop: g.chop, pingpong: g.pingpong, haihai: g.haihai, road: g.road, dragon: g.dragon };
  const mk = (k) => { if (L < k + 8) return 0; const p = markov(nt, k, 6); return Math.abs(p - PB_B) < 0.04 ? 0 : p > PB_B ? 1 : -1; };
  o.markov2 = mk(2); o.markov3 = mk(3);
  let b = 0; const w = nt.slice(-12);
  for (const c of w) if (c === 'B') b++;
  o.momentum = L >= 8 ? (b >= 8 ? 1 : b <= 4 ? -1 : 0) : 0;
  o.reversion = L >= 8 ? (b >= 9 ? -1 : b <= 3 ? 1 : 0) : 0;
  let nB = 0; for (const c of nt) if (c === 'B') nB++;
  const d = nB - (L - nB);
  o.balance = L >= 20 && Math.abs(d) >= 5 ? (d > 0 ? -1 : 1) : 0;
  const rs = runsOf(nt), n = rs.length;
  o.ba_mot = n >= 3 && rs[n - 1].len === 1 && rs[n - 2].len >= 3 ? side2s(rs[n - 2].ch) : 0;
  return o;
}
const ST_LABEL = { bet: 'Theo bệt', chop: 'Đảo cầu', pingpong: 'Cầu 1-1', haihai: 'Cầu 2-2', road: 'Road dẫn xuất', dragon: 'Rồng', markov2: 'Markov 2', markov3: 'Markov 3', momentum: 'Đà (12 ván)', reversion: 'Hồi quy (12 ván)', balance: 'Cân shoe', ba_mot: 'Cầu 3-1' };
function blend(ml, inp) {
  const pr = mixPredict(ml, inp), ss = stratSignals(inp.nt), list = [];
  let off = 0;
  for (const k in ss) {
    const s0 = ml.st[k] || { h: 0, n: 0 }, acc = (s0.h + 12) / (s0.n + 24), lo = Math.max(0, stretch(acc)), c = ss[k] * lo;
    off += c;
    list.push({ ten: ST_LABEL[k] || k, tinHieu: ss[k] > 0 ? 'B' : ss[k] < 0 ? 'P' : '-', acc: +acc.toFixed(3), n: Math.round(s0.n), diem: +c.toFixed(3) });
  }
  list.sort((a, b) => Math.abs(b.diem) - Math.abs(a.diem));
  return { pr, list, p: clamp(squash(stretch(clamp(pr.p, 0.02, 0.98)) + 0.8 * off), 0.42, 0.58) };
}
// nap cac van moi cua shoe: cham diem walk-forward truoc, roi moi hoc (khong ro ri tuong lai)
function mlSync(ml, seq, shoeKey, off) {
  if (ml.shoeKey !== shoeKey) { ml.shoeKey = shoeKey; ml.shoes++; ml.done = off; }
  ml.off = off;
  for (let i = clamp(ml.done - off, 0, seq.length); i < seq.length; i++) {
    if (seq[i] === 'T') continue;
    const y = seq[i] === 'B' ? 1 : 0, inp = buildInput(ml, seq, i, off);
    if (inp.nt.length >= 6) {
      const p = clamp(blend(ml, inp).p, 0.001, 0.999), sc = ml.sc;
      sc.n++; sc.hit += sideOf(p) === seq[i] ? 1 : 0; sc.hitB += y;
      sc.ll += -Math.log(y ? p : 1 - p); sc.llB += -Math.log(y ? PB_B : 1 - PB_B);
      sc.br += (p - y) ** 2; sc.brB += (PB_B - y) ** 2;
      const cb = sc.cal[Math.min(9, Math.floor(p * 10))]; cb.n++; cb.b += y;
    }
    const ss = stratSignals(inp.nt);
    for (const k in ss) if (ss[k]) { const s0 = ml.st[k] || (ml.st[k] = { h: 0, n: 0 }); s0.n = s0.n * 0.97 + 1; s0.h = s0.h * 0.97 + ((ss[k] > 0) === (y === 1) ? 1 : 0); }
    mixLearn(ml, inp, y);
    ml.n++;
  }
  ml.done = off + seq.length;
}
function mlScore(ml) {
  const s = ml.sc, f = (v) => (s.n ? +(v / s.n).toFixed(4) : null);
  const z = s.n ? (s.hit - s.hitB) / Math.sqrt(s.n * 0.5) : 0;
  const mn = Math.min(...ml.hl), v = ml.hl.map((l) => Math.exp(-(l - mn))), sv = v.reduce((a, c) => a + c, 0);
  return {
    n: s.n, shoes: ml.shoes, samples: ml.n, contexts: Object.keys(ml.ctx).length, model: 'mix',
    acc: f(s.hit), accBanker: f(s.hitB), logLoss: f(s.ll), logLossBanker: f(s.llB), brier: f(s.br), brierBanker: f(s.brB), z: +z.toFixed(2),
    tocDoHoc: MIXLR.map((lr, m) => ({ lr, w: +(v[m] / sv).toFixed(3) })),
    calibration: s.cal.map((c, i) => ({ bin: i / 10, n: c.n, freqB: c.n ? +(c.b / c.n).toFixed(3) : null })).filter((c) => c.n),
    verdict: s.n < 200 ? 'insufficient history' : z > 2.58 ? 'vuot baseline Banker - nghi sample overfitting, can kiem chung out-of-sample' : 'khong vuot baseline Banker',
  };
}
function predictSide(ml, seq) {
  const nt = seq.replace(/T/g, ''), runs = runsOf(nt), cur = runs[runs.length - 1];
  let p = PB_B, inp = null, pr = null, bl = null;
  if (ml) { inp = buildInput(ml, seq, seq.length, ml.off); bl = blend(ml, inp); pr = bl.pr; p = bl.p; }
  const side = sideOf(p), ps = side === 'B' ? p : 1 - p, tile = Math.round(ps * 100);
  const d = Math.abs(p - PB_B), doManh = d < 0.012 ? 'khong' : d < 0.03 ? 'yeu' : d < 0.06 ? 'vua' : 'manh';
  const MANH = { khong: 'chưa có tín hiệu rõ', yeu: 'tín hiệu yếu', vua: 'tín hiệu vừa', manh: 'tín hiệu mạnh' };
  const cols = colsOf(nt), road = (k) => derivedRoad(cols, k).slice(-8).join('').replace(/R/g, 'Đ').replace(/B/g, 'X') || '-';
  let gap = 0;
  while (gap < seq.length && seq[seq.length - 1 - gap] !== 'T') gap++;
  let nB = 0;
  for (const c of nt) if (c === 'B') nB++;
  const dongLuc = [], mauTuHoc = [];
  if (inp) {
    const bi = pr.v.indexOf(Math.max(...pr.v)), W = ml.mix[bi][inp.reg];
    IN_NAMES.forEach((nm, j) => {
      if (nm === 'bias') return;
      const diem = W[j] * inp.x[j], st = inp.stat[nm];
      if (Math.abs(diem) < 1e-4) return;
      dongLuc.push({ ten: IN_LABEL[nm], khoa: st ? st.key : null, n: st ? st.n : null, freqB: st && st.n ? +(st.b / st.n).toFixed(3) : null, huong: diem > 0 ? 'B' : 'P', diem: +diem.toFixed(3) });
    });
    dongLuc.sort((a, b) => Math.abs(b.diem) - Math.abs(a.diem));
    dongLuc.length = Math.min(dongLuc.length, 4);
    for (const nm of CTX_NAMES) {
      const st = inp.stat[nm];
      if (!st || st.n < 20) continue;
      const z = (st.b / st.n - PB_B) / Math.sqrt((PB_B * (1 - PB_B)) / st.n);
      mauTuHoc.push({ ten: IN_LABEL[nm], khoa: st.key, n: st.n, freqB: +(st.b / st.n).toFixed(3), z: +z.toFixed(2) });
    }
    mauTuHoc.sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
    mauTuHoc.length = Math.min(mauTuHoc.length, 4);
  }
  const regime = REGS[inp ? inp.reg : Math.max(0, REGS.indexOf(regimeOf(runs)))];
  const why = [
    'Dạng cầu: ' + regime + (cur ? ' · chuỗi hiện tại ' + (cur.ch === 'B' ? 'Banker' : 'Player') + ' x' + cur.len : ''),
    'Big Eye ' + road(1) + ' · Small ' + road(2) + ' · Cockroach ' + road(3),
    'Entropy 5/10/20: ' + [5, 10, 20].map((w) => ent2(nt, w).toFixed(2)).join('/') + ' · Hòa cách ' + gap + ' ván · Shoe B-P: ' + (nB - (nt.length - nB)),
    'Phân tích: ' + MANH[doManh] + ' → ' + (side === 'B' ? 'Banker ' : 'Player ') + (ps * 100).toFixed(1) + '%',
  ];
  if (dongLuc.length) why.push('Động lực: ' + dongLuc.slice(0, 2).map((x) => x.ten + (x.khoa ? ' ' + x.khoa : '') + ' → ' + (x.huong === 'B' ? 'Banker' : 'Player')).join(' · '));
  if (ml && ml.sc.n >= 200) {
    const z = (ml.sc.hit - ml.sc.hitB) / Math.sqrt(ml.sc.n * 0.5);
    why.push('Kiểm định bàn này: ' + (z > 2.58 ? 'vượt Banker nền (z=' + z.toFixed(1) + '), cần kiểm chứng' : 'chưa vượt Banker nền (z=' + z.toFixed(1) + ')'));
  }
  const phantich = {
    dangCau: regime, doManh, chuoi: cur ? { ben: cur.ch, dai: cur.len } : null,
    road: { bigEye: road(1), small: road(2), cockroach: road(3) },
    entropy: { e5: +ent2(nt, 5).toFixed(2), e10: +ent2(nt, 10).toFixed(2), e20: +ent2(nt, 20).toFixed(2) },
    khoangCachHoa: gap, shoe: { B: nB, P: nt.length - nB, T: seq.length - nt.length },
    dongLuc, mauTuHoc, chienLuoc: bl ? bl.list : [],
  };
  return { side, p, tile, why, model: 'mix', phantich };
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
function analyze(seq, recent, ml) {
  recent = recent || [];
  const n = seq.length;
  const nt = seq.replace(/T/g, '');
  const base = { pT: PI_T, pP: (1 - PI_T) * (1 - PB_B), pB: (1 - PI_T) * PB_B, gap: 0, why: [] };
  if (n < 8 || nt.length < 6) return Object.assign({ code: null, name: 'cho', tile: 0 }, base);
  const sd = predictSide(ml, seq);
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
  if (TIE_ON && free && !pureRecent && n >= 20 && gap >= 10 && pT >= 0.10 && r >= 0.5) {
    code = 'T';
    tile = Math.round(50 + 35 * clamp((pT - PI_T) / 0.08, 0, 1));
    why.unshift('Hòa ước tính ' + (pT * 100).toFixed(1) + '%, ' + gap + ' ván chưa ra Hòa');
  } else if (TIE_ON && free && n >= 12 && gap >= 3 && pT >= 0.095 && r >= 0.45) {
    code = sd.side + 'T';
    why.unshift('Lót Hòa ' + (pT * 100).toFixed(1) + '%, ' + gap + ' ván chưa ra Hòa');
  }
  return {
    code, name: NAMES[code], tile, gap, why, model: sd.model, phantich: sd.phantich, score: ml ? mlScore(ml) : null,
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
const KEY_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // bo 0/O/1/I de de doc
function mkToken() {
  let s = '';
  for (let i = 0; i < 12; i++) s += KEY_ABC[crypto.randomInt(KEY_ABC.length)];
  return 'BCR-' + s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8);
}
// chap nhan nhap thuong/hoa, co hoac khong dau gach; van nhan token dai cu (bcr_...) da cap truoc do
function findKey(raw) {
  raw = String(raw || '').trim();
  if (!raw) return null;
  const n = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const m = /^BCR([A-Z2-9]{12})$/.exec(n);
  const canon = m ? 'BCR-' + m[1].slice(0, 4) + '-' + m[1].slice(4, 8) + '-' + m[1].slice(8) : raw;
  const id = byHash.get(sha(canon));
  return id ? db.tokens[id] || null : null;
}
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
    t = { ban, seq: '', shoe: 1, pending: null, pred: null, order, off: 0, recent: [], changedAt: now, ml: newLearner() };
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
  mlSync(t.ml, seq, t.shoe, t.off);
  t.pred = analyze(seq, t.recent, t.ml);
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
// JSON public: chi 4 truong, khong lo thuat toan. dudoan: P | B | T | "P + T" | "B + T" | cho | nghi
const pubRow = (t, full) => {
  const p = t.pred, has = !!(p && p.code), run = has && isLive(t);
  return {
    ten: t.ban.toLowerCase(),
    dudoan: run ? p.code.split('').join(' + ') : has ? 'nghi' : 'cho',
    tile: (run ? p.tile : 0) + '%',
    cau: full ? t.seq : t.seq.slice(-30),
  };
};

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
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Token, X-Key',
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
const deny = (res, code, why) => res.status(code).json({ success: false, message: (why ? why + ' - ' : '') + CONTACT });
function needToken(req, res, next) {
  const h = String(req.headers.authorization || '');
  const raw = req.query.key || req.query.token || req.headers['x-key'] || req.headers['x-token'] || (h.startsWith('Bearer ') ? h.slice(7) : '');
  const t = findKey(raw);
  if (!t) return deny(res, 401);
  const now = Date.now();
  if (t.disabled) return deny(res, 403, 'key đã bị khóa');
  if (!t.unlimited) {
    if (!t.activatedAt) { t.activatedAt = now; t.expiresAt = now + t.days * DAY; }
    if (now >= t.expiresAt) return deny(res, 403, 'key đã hết hạn');
  }
  const arr = (hits.get(t.id) || []).filter((x) => now - x < 60000);
  if (arr.length >= RATE_LIMIT) {
    res.set('Retry-After', '10');
    return res.status(429).json({ success: false, message: 'quá giới hạn ' + RATE_LIMIT + ' request/phút' });
  }
  arr.push(now);
  hits.set(t.id, arr);
  t.requests++; t.lastUsed = now; t.lastIp = clientIp(req);
  markDirty();
  next();
}
app.get(['/bcr', '/api'], needToken, (req, res) => res.json({ success: true, ban: sortedTables().map((t) => t.ban.toLowerCase()) }));
app.get(['/bcr/all', '/api/all'], needToken, (req, res) => {
  const full = req.query.full === '1';
  const rows = sortedTables().map((t) => JSON.stringify(pubRow(t, full)));
  res.type('application/json').send('{"success":true,"data":[\n' + rows.join(',\n') + '\n]}');
});
app.get(['/bcr/:ban', '/api/:ban'], needToken, (req, res) => {
  const t = tables.get(String(req.params.ban).toUpperCase());
  if (!t) return res.status(404).json({ success: false, message: 'không có bàn này' });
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
      why: t.pred ? t.pred.why : [], model: t.pred ? t.pred.model : null, phantich: t.pred ? t.pred.phantich : null, score: t.pred ? t.pred.score : null, live: isLive(t), idle: now - t.changedAt,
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
  const han = rec.unlimited ? 'không giới hạn' : rec.days + ' ngày (tính từ lúc gọi API lần đầu)';
  return [
    'API BCR - ' + rec.name,
    'Key: ' + token,
    'Hạn dùng: ' + han,
    '',
    '- 1 bàn: ' + base + '/api/c01?key=' + token,
    '- Tất cả bàn: ' + base + '/api/all?key=' + token,
    '(hoặc gửi key qua header X-Key)',
    '',
    'Kết quả: {"ten":"c01","dudoan":"P","tile":"57%","cau":"PBPPBBPBBBBPTB"}',
    'dudoan: P | B | T | "P + T" / "B + T" (lót hòa) | cho (chưa đủ dữ liệu) | nghi (bàn tạm dừng)',
    'tile = xác suất ước lượng của bên được chọn, không phải tỉ lệ thắng. Thêm ?full=1 để lấy toàn bộ cầu. Giới hạn ' + RATE_LIMIT + ' request/phút.',
    'Dữ liệu chỉ để tham khảo, không đảm bảo thắng.',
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
    link: base + '/api/all?key=' + token, message: msgFor(base, token, rec),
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
