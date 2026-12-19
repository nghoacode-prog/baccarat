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
 *  THUAT TOAN v3 (moi ban 1 learner rieng, walk-forward, khong dung chung giua cac ban)
 *  Luu y: moi van baccarat doc lap, khong thuat toan nao doan chac duoc (loi the nha cai
 *  Banker ~1.06%, Player ~1.24%, Tie ~14.4%). Du lieu chi co P/B/T nen khong co tin hieu that.
 *
 *  - Dac trung: bet, tan suat dao cau, entropy 5/10/20, khoang cach Hoa, lech P/B shoe,
 *    6 ket qua gan nhat, Markov 1-2, mat do chop.
 *  - Mo hinh: logistic (L2) + gradient boosting, huan luyen lai dinh ky tren cac van da qua.
 *  - Phan tich cau: dang cau (rong/1-1/2-2/chop/lan), Big Eye - Small - Cockroach (xem truoc van tiep theo
 *    se ra do hay xanh), entropy, khoang cach Hoa, lech shoe. Moi chien luoc (theo bet, be cau, 1-1, 2-2,
 *    road dan xuat, rong) + logistic + gbm cho 1 tin hieu P/B.
 *  - Tu khai pha mau: hoc ngu canh 2-5 van, chuoi do dai cau, khoang cach Hoa -> tan suat Banker (chi bao khi
 *    >=30 mau va lech >=1.5 sigma so voi nen), cho moi ban rieng qua nhieu shoe; moi chien luoc tu chon cua so
 *    thoi gian (decay 0.95/0.985/0.997) tot nhat.
 *  - Router: moi van tu chon ung vien DANG CO tin hieu va co ti le dung gan day (rieng tung ban) cao nhat.
 *    Khong co dap an mac dinh. Moi van duoc cham diem walk-forward TRUOC khi dua vao tap huan luyen.
 *  - TIE (THUAT TOAN RIENG cho Hoa): moi ban co bo hoc Rieng cho Hoa (gap-bucket: tan suat hoa theo
 *    do dai khoang cach tu lan hoa truoc, hoc walk-forward theo tung van), tron 4 uoc luong:
 *    (1) toan bo shoe, (2) 30 van gan nhat, (3) series theo moc van, (4) gap-bucket tu hoc cua ban.
 *    - Bao 'tie' thuan chi khi uoc luong vuot ro nen 9.52% (>=14%) + khoang cach hoa dai + cooldown
 *      (vua bao hoa thi khong bao tiep) + ban da co du lich hoc.
 *    - Bao 'player tie'/'banker tie' khi hoa o muc trung binh cao (>=10.5%): thang neu ra Hoa hoac
 *      dung ben, thua chi khi ra ben kia.
 *    - Du doan player/banker thuan: neu ra Hoa thi 'hoa' (khong thua khong thang).
 *    Moi ban doc lap, hoc rieng. TIE_PREDICT=0 de tat bao Tie (mac dinh BAT).
 *  tile = xac suat da hieu chinh (%) cua ben duoc chon trong van P/B, thuong 50-55. KHONG phai ti le thang.
 * ===================================================================== */
const TIE_ON = process.env.TIE_PREDICT !== '0'; // mac dinh BAT thuat toan Hoa; TIE_PREDICT=0 de tat
const T_MIN_CALL = 0.14;   // pT toi thieu de bao 'tie' thuan (nen 9.52% -> phai vuot ro)
const T_GAP_CALL = 8;      // so van toi thieu chua ra Hoa de bao 'tie' thuan
const T_MIN_LOT = 0.105;   // pT toi thieu de 'lot' hoa (side + T)
const T_GAP_LOT = 4;       // so van toi thieu chua ra Hoa de 'lot'
const PI_T = 0.0952;   // ti le hoa co ban (8 bo bai)
const PB_B = 0.5068;   // P(B | khong hoa)
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

/* ---------- ENGINE v3 (moi ban 1 learner rieng, walk-forward) ---------- */
const NF = 18, MIN_FIT = 600, CAP = 20000, REFIT_EVERY = 800;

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
// dac trung cho van thu i cua shoe (chi dung seq[0..i-1]); off = so van da bi cat dau nguon
function feat(seq, i, off) {
  const h = seq.slice(0, i), nt = h.replace(/T/g, ''), L = nt.length;
  let gap = 0;
  while (gap < i && h[i - 1 - gap] !== 'T') gap++;
  let st = 0;
  if (L) while (st < L && nt[L - 1 - st] === nt[L - 1]) st++;
  const sgn = L && nt[L - 1] === 'B' ? 1 : -1;
  const w = nt.slice(-10);
  let alt = 0, nB = 0;
  for (let k = 1; k < w.length; k++) if (w[k] !== w[k - 1]) alt++;
  for (const c of nt) if (c === 'B') nB++;
  const x = [
    Math.min(off + i, 70) / 70, clamp(sgn * st, -8, 8) / 8, w.length > 1 ? alt / (w.length - 1) : 0.5,
    ent2(nt, 5), ent2(nt, 10), ent2(nt, 20), Math.min(gap, 40) / 40,
    clamp((nB - (L - nB)) / 10, -1, 1), ((nB + 1) / (L + 2) - PB_B) * 4,
  ];
  for (let k = 1; k <= 6; k++) x.push(L >= k ? (nt[L - k] === 'B' ? 1 : -1) : 0);
  x.push((markov(nt, 1, 2) - PB_B) * 4, (markov(nt, 2, 3) - PB_B) * 4, L ? runsOf(nt).length / L : 0.5);
  return x;
}

// logistic regression L2, full-batch GD
function fitLogit(X, y) {
  const n = X.length, w = new Array(NF + 1).fill(0);
  w[NF] = Math.log(PB_B / (1 - PB_B));
  for (let it = 0; it < 120; it++) {
    const g = new Array(NF + 1).fill(0);
    for (let s = 0; s < n; s++) {
      const x = X[s];
      let z = w[NF];
      for (let k = 0; k < NF; k++) z += w[k] * x[k];
      const e = 1 / (1 + Math.exp(-z)) - y[s];
      for (let k = 0; k < NF; k++) g[k] += e * x[k];
      g[NF] += e;
    }
    for (let k = 0; k <= NF; k++) w[k] -= 0.8 * (g[k] / n + (k < NF ? 0.02 * w[k] : 0));
  }
  return w;
}
function predLogit(w, x) {
  let z = w[NF];
  for (let k = 0; k < NF; k++) z += w[k] * x[k];
  return 1 / (1 + Math.exp(-z));
}

// gradient boosting (cay sau 2, histogram 8 moc, Newton leaf, regularized)
function fitGbm(X, y) {
  const n = X.length, B = 8, LAM = 5, MINL = 150, LR = 0.05;
  const th = [];
  for (let k = 0; k < NF; k++) {
    const v = X.map((r) => r[k]).sort((a, b) => a - b), t = [];
    for (let q = 1; q <= B; q++) { const val = v[Math.floor((q * n) / (B + 1))]; if (!t.length || val > t[t.length - 1]) t.push(val); }
    th.push(t);
  }
  const bin = X.map((r) => r.map((v, k) => { let b = 0; const t = th[k]; while (b < t.length && v > t[b]) b++; return b; }));
  const f0 = Math.log(PB_B / (1 - PB_B)), F = new Float64Array(n).fill(f0);
  const g = new Float64Array(n), h = new Float64Array(n), all = Array.from({ length: n }, (_, i) => i), trees = [];
  function build(idx, depth) {
    let G = 0, H = 0;
    for (const i of idx) { G += g[i]; H += h[i]; }
    const leaf = { v: -G / (H + LAM) };
    if (depth === 0 || idx.length < 2 * MINL) return leaf;
    let best = { gain: 1e-4 };
    for (let k = 0; k < NF; k++) {
      const nb = th[k].length + 1, hg = new Float64Array(nb), hh = new Float64Array(nb), hc = new Int32Array(nb);
      for (const i of idx) { const b = bin[i][k]; hg[b] += g[i]; hh[b] += h[i]; hc[b]++; }
      let gl = 0, hl = 0, cl = 0;
      for (let b = 0; b < nb - 1; b++) {
        gl += hg[b]; hl += hh[b]; cl += hc[b];
        const cr = idx.length - cl;
        if (cl < MINL || cr < MINL) continue;
        const gr = G - gl, hr = H - hl;
        const gain = (gl * gl) / (hl + LAM) + (gr * gr) / (hr + LAM) - (G * G) / (H + LAM);
        if (gain > best.gain) best = { gain, k, b, t: th[k][b] };
      }
    }
    if (best.k === undefined) return leaf;
    const Lh = [], Rh = [];
    for (const i of idx) (bin[i][best.k] <= best.b ? Lh : Rh).push(i);
    return { k: best.k, t: best.t, l: build(Lh, depth - 1), r: build(Rh, depth - 1) };
  }
  for (let r = 0; r < 50; r++) {
    for (let i = 0; i < n; i++) { const p = 1 / (1 + Math.exp(-F[i])); g[i] = p - y[i]; h[i] = p * (1 - p); }
    const tr = build(all, 2);
    trees.push(tr);
    for (let i = 0; i < n; i++) F[i] += LR * evalTree(tr, X[i]);
  }
  return { f0, trees, LR };
}
function evalTree(nd, x) {
  while (nd.v === undefined) nd = x[nd.k] <= nd.t ? nd.l : nd.r;
  return nd.v;
}
function predGbm(m, x) {
  let s = m.f0;
  for (const t of m.trees) s += m.LR * evalTree(t, x);
  return 1 / (1 + Math.exp(-s));
}

/* ---------- PHAN TICH CAU + ROUTER ---------- */
const CTXS = ['ctx2', 'ctx3', 'ctx4', 'ctx5', 'runsig', 'tiectx'];
const CANDS = ['bet', 'chop', 'pingpong', 'haihai', 'road', 'dragon', ...CTXS, 'logit', 'gbm'];
const DECAYS = [0.95, 0.985, 0.997];
const CAND_NAME = {
  bet: 'Theo bệt', chop: 'Bẻ cầu', pingpong: 'Cầu 1-1', haihai: 'Cầu 2-2',
  road: 'Road dẫn xuất', dragon: 'Rồng (bệt ≥4)', logit: 'Logistic', gbm: 'Gradient boosting',
  ctx2: 'Mẫu 2 ván (tự học)', ctx3: 'Mẫu 3 ván (tự học)', ctx4: 'Mẫu 4 ván (tự học)', ctx5: 'Mẫu 5 ván (tự học)',
  runsig: 'Mẫu độ dài cầu (tự học)', tiectx: 'Mẫu theo Hòa (tự học)',
};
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

// tu khai pha mau: ngu canh -> tan suat Banker, hoc rieng tung ban qua nhieu shoe (walk-forward)
function ctxKeys(seq, i) {
  const h = seq.slice(0, i), nt = h.replace(/T/g, ''), L = nt.length, o = {};
  for (const k of [2, 3, 4, 5]) if (L >= k) o['ctx' + k] = nt.slice(-k);
  const rs = runsOf(nt);
  if (rs.length >= 3) o.runsig = rs.slice(-3).map((r) => Math.min(r.len, 4)).join('') + nt[L - 1];
  if (L >= 2) { let g = 0; while (g < i && h[i - 1 - g] !== 'T') g++; o.tiectx = Math.min(g, 6) + nt.slice(-2); }
  return o;
}
const newLearner = () => ({
  ctx: {}, X: [], y: [], shoes: 0, shoeKey: null, done: 0, off: 0, models: null, fitN: 0, last: null,
  // bo hoc TIE rieng cua tung ban: n = so van da hoc, t = so lan ra Hoa,
  // gap[b] = { n: so van o khoang cach b (moi o = 5 van), t: so lan ra Hoa }, lastAbs = vi tri tuyet doi lan Hoa gan nhat
  tie: { n: 0, t: 0, lastAbs: -1, gap: Array.from({ length: 9 }, () => ({ n: 0, t: 0 })) },
  hs: Object.fromEntries(CANDS.map((k) => [k, { h: DECAYS.map(() => 0), f: DECAYS.map(() => 0) }])),
  sc: { n: 0, hit: 0, hitB: 0, ll: 0, llB: 0, br: 0, brB: 0, cal: Array.from({ length: 10 }, () => ({ n: 0, b: 0 })) },
});
// xac suat P(B | khong hoa) cua tung ung vien; null = khong co tin hieu
function candProbs(ml, seq, i, off) {
  const nt = seq.slice(0, i).replace(/T/g, ''), sg = patternSignals(nt), p = {};
  for (const k in sg) p[k] = sg[k] ? PB_B + 0.03 * sg[k] : null;
  const ck = ctxKeys(seq, i);
  for (const name of CTXS) {
    p[name] = null;
    const c = ck[name] && ml.ctx[name + '|' + ck[name]];
    if (c && c[1] >= 30 && Math.abs(c[0] / c[1] - PB_B) / Math.sqrt((PB_B * (1 - PB_B)) / c[1]) >= 1.5)
      p[name] = clamp((c[0] + 20 * PB_B) / (c[1] + 20), 0.46, 0.55);
  }
  if (ml.models) {
    const x = feat(seq, i, off);
    p.logit = clamp(predLogit(ml.models.w, x), 0.46, 0.55);
    p.gbm = clamp(predGbm(ml.models.g, x), 0.46, 0.55);
  }
  return p;
}
// tu chon cua so thoi gian tot nhat cho tung chien luoc (3 muc decay)
const hitRate = (ml, k) => Math.max(...DECAYS.map((_, d) => (ml.hs[k].h[d] + 3) / (ml.hs[k].f[d] + 6)));
// router: chon ung vien dang co tin hieu va ti le dung gan day (cua rieng ban nay) cao nhat. Khong co dap an mac dinh.
function route(ml, p) {
  let best = null, bs = -1;
  for (const k of CANDS) {
    if (p[k] == null) continue;
    const s = hitRate(ml, k);
    if (s > bs) { bs = s; best = k; }
  }
  return best;
}
// nap cac van moi cua shoe: cham diem walk-forward truoc, roi moi dua vao tap huan luyen
function mlSync(ml, seq, shoeKey, off) {
  if (ml.shoeKey !== shoeKey) { ml.shoeKey = shoeKey; ml.shoes++; ml.done = off; ml.tie.lastAbs = off - 1; }
  ml.off = off;
  for (let i = clamp(ml.done - off, 0, seq.length); i < seq.length; i++) {
    /* --- cap nhat bo hoc TIE (chay truoc khi biet ket qua, moi ban hoc rieng) --- */
    const abs = off + i, tl = ml.tie;
    const tgap = Math.max(0, tl.lastAbs < 0 ? abs : abs - tl.lastAbs - 1); // so van (khong ke hoa) tu lan hoa truoc
    const tb = Math.min(8, Math.floor(tgap / 5));
    tl.n++;
    if (seq[i] === 'T') { tl.t++; tl.gap[tb].n++; tl.gap[tb].t++; tl.lastAbs = abs; }
    else tl.gap[tb].n++;
    if (seq[i] === 'T') continue;
    const y = seq[i] === 'B' ? 1 : 0, p = candProbs(ml, seq, i, off), r = route(ml, p);
    if (r) {
      const pp = p[r], sc = ml.sc;
      sc.n++; sc.hit += (pp >= 0.5) === !!y ? 1 : 0; sc.hitB += y;
      sc.ll += -Math.log(y ? pp : 1 - pp); sc.llB += -Math.log(y ? PB_B : 1 - PB_B);
      sc.br += (pp - y) ** 2; sc.brB += (PB_B - y) ** 2;
      const cb = sc.cal[Math.min(9, Math.floor(pp * 10))]; cb.n++; cb.b += y;
    }
    for (const k of CANDS) {
      const h = ml.hs[k];
      for (let d = 0; d < DECAYS.length; d++) {
        h.h[d] *= DECAYS[d]; h.f[d] *= DECAYS[d];
        if (p[k] != null) { h.f[d]++; if ((p[k] >= 0.5) === !!y) h.h[d]++; }
      }
    }
    const ck = ctxKeys(seq, i);
    for (const name in ck) { const key = name + '|' + ck[name], c = ml.ctx[key] || (ml.ctx[key] = [0, 0]); c[0] += y; c[1]++; }
    ml.X.push(feat(seq, i, off)); ml.y.push(y);
  }
  ml.done = off + seq.length;
  if (ml.X.length > CAP + 4000) { ml.X.splice(0, ml.X.length - CAP); ml.y.splice(0, ml.y.length - CAP); }
  if (ml.X.length >= MIN_FIT && ml.X.length - ml.fitN >= REFIT_EVERY) {
    const X = ml.X.slice(-8000), y = ml.y.slice(-8000);
    ml.models = { w: fitLogit(X, y), g: fitGbm(X, y) };
    ml.fitN = ml.X.length;
  }
}
function mlScore(ml) {
  const s = ml.sc, f = (v) => (s.n ? +(v / s.n).toFixed(4) : null);
  const z = s.n ? (s.hit - s.hitB) / Math.sqrt(s.n * 0.5) : 0;
  return {
    n: s.n, shoes: ml.shoes, samples: ml.X.length, model: ml.last, acc: f(s.hit), accBanker: f(s.hitB),
    logLoss: f(s.ll), logLossBanker: f(s.llB), brier: f(s.br), brierBanker: f(s.brB), z: +z.toFixed(2),
    strategies: Object.fromEntries(CANDS.map((k) => [k, { hit: +hitRate(ml, k).toFixed(3), n: +Math.max(...ml.hs[k].f).toFixed(1) }])),
    calibration: s.cal.map((c, i) => ({ bin: i / 10, n: c.n, freqB: c.n ? +(c.b / c.n).toFixed(3) : null })).filter((c) => c.n),
    verdict: s.n < 200 ? 'insufficient history' : z > 2.58 ? 'vuot baseline Banker - nghi sample overfitting, can kiem chung out-of-sample' : 'khong vuot baseline Banker',
  };
}
function predictSide(ml, seq) {
  const nt = seq.replace(/T/g, ''), runs = runsOf(nt), cur = runs[runs.length - 1];
  const p = ml ? candProbs(ml, seq, seq.length, ml.off) : {}, r = ml ? route(ml, p) : null;
  const pb = r ? p[r] : PB_B, side = pb >= 0.5 ? 'B' : 'P', tile = Math.round(Math.max(pb, 1 - pb) * 100);
  if (ml) ml.last = r;
  const cols = colsOf(nt), road = (k) => derivedRoad(cols, k).slice(-8).join('').replace(/R/g, 'Đ').replace(/B/g, 'X') || '-';
  let gap = 0;
  while (gap < seq.length && seq[seq.length - 1 - gap] !== 'T') gap++;
  let nB = 0;
  for (const c of nt) if (c === 'B') nB++;
  const rank = ml ? CANDS.filter((k) => p[k] != null).sort((a, b) => hitRate(ml, b) - hitRate(ml, a)).slice(0, 3)
    .map((k) => CAND_NAME[k] + ' ' + Math.round(hitRate(ml, k) * 100) + '%') : [];
  const regime = regimeOf(runs);
  const why = [
    'Dạng cầu: ' + regime + (cur ? ' · chuỗi hiện tại ' + (cur.ch === 'B' ? 'Banker' : 'Player') + ' x' + cur.len : ''),
    'Big Eye ' + road(1) + ' · Small ' + road(2) + ' · Cockroach ' + road(3),
    'Entropy 5/10/20: ' + [5, 10, 20].map((w) => ent2(nt, w).toFixed(2)).join('/') + ' · Hòa cách ' + gap + ' ván · Shoe B-P: ' + (nB - (nt.length - nB)),
    'Chọn: ' + (r ? CAND_NAME[r] + ' (đúng ' + Math.round(hitRate(ml, r) * 100) + '% gần đây trên bàn này)' : 'chưa đủ cầu') + ' → ' + (side === 'B' ? 'Banker ' : 'Player ') + (Math.max(pb, 1 - pb) * 100).toFixed(1) + '%',
  ];
  if (ml && ml.sc.n >= 200) {
    const z = (ml.sc.hit - ml.sc.hitB) / Math.sqrt(ml.sc.n * 0.5);
    why.push('Kiểm định bàn này: ' + (z > 2.58 ? 'vượt Banker nền (z=' + z.toFixed(1) + '), cần kiểm chứng' : 'chưa vượt Banker nền (z=' + z.toFixed(1) + ')'));
  }
  const phantich = {
    dangCau: regime, chuoi: cur ? { ben: cur.ch, dai: cur.len } : null,
    road: { bigEye: road(1), small: road(2), cockroach: road(3) },
    entropy: { e5: +ent2(nt, 5).toFixed(2), e10: +ent2(nt, 10).toFixed(2), e20: +ent2(nt, 20).toFixed(2) },
    khoangCachHoa: gap, shoe: { B: nB, P: nt.length - nB, T: seq.length - nt.length },
    tinHieu: Object.fromEntries(CANDS.filter((k) => p[k] != null).map((k) => [k, p[k] >= 0.5 ? 'B' : 'P'])),
    xepHang: rank, chon: r,
  };
  return { side, p: pb, tile, why, model: r, phantich };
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

/* ---------- THUAT TOAN TIE RIENG (moi ban 1 bo hoc) ---------- */
// Tron 4 uoc luong xac suat Hoa cho van tiep theo, moi ban hoc rieng qua nhieu shoe (walk-forward):
//  f1: ti le hoa toan bo du lieu cua ban (nep truoc 60 van)
//  f2: ti le hoa 30 van gan nhat
//  f3: gap-bucket tu hoc: tan suat hoa theo do dai khoang cach tu lan hoa truoc
//  f4: series theo moc van (tieSeries)
function tieEstimate(ml, seq) {
  const n = seq.length;
  let gap = 0;
  while (gap < n && seq[n - 1 - gap] !== 'T') gap++;
  const win = seq.slice(Math.max(0, n - 30));
  let t30 = 0, nT = 0;
  for (const c of seq) if (c === 'T') nT++;
  for (const c of win) if (c === 'T') t30++;
  const f1 = (nT + 60 * PI_T) / (n + 60);
  const f2 = (t30 + 30 * PI_T) / (win.length + 30);
  let f3 = PI_T;
  const ts = tieSeries(seq);
  const f4 = ts[n];
  if (ml) {
    const tl = ml.tie, a = ml.off + n;
    const g = Math.max(0, tl.lastAbs < 0 ? a : a - tl.lastAbs - 1);
    const b = Math.min(8, Math.floor(g / 5));
    f3 = (tl.gap[b].t + 40 * PI_T) / (tl.gap[b].n + 40);
  }
  return { pT: clamp(0.3 * f1 + 0.2 * f2 + 0.3 * f3 + 0.2 * f4, 0.04, 0.24), gap };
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
  const te = tieEstimate(ml, seq);
  const pT = te.pT;
  const hist = ts.slice(10, n);
  const r = hist.length ? hist.filter((x) => x <= pT).length / hist.length : 0.5;
  let gap = te.gap;
  const lastTie = seq[n - 1] === 'T';
  const pureRecent = recent.slice(-8).indexOf('T') >= 0;
  const tieRecent = recent.slice(-3).some((c) => c.indexOf('T') >= 0);
  const free = !lastTie && !tieRecent;
  const tieN = ml ? ml.tie.n : 0;
  let code = sd.side, tile = sd.tile;
  const why = sd.why.slice();
  const ben = sd.side === 'B' ? 'Banker' : 'Player';
  if (TIE_ON && free && !pureRecent && n >= 24 && tieN >= 80 && gap >= T_GAP_CALL && pT >= T_MIN_CALL && r >= 0.92) {
    // Bao TIE THUAN: chi dung khi uoc luong hoa vuot ro nen 9.52% + khoang cach hoa dai + ban da hoc du
    code = 'T';
    tile = Math.round(50 + 30 * clamp((pT - PI_T) / 0.08, 0, 1));
    why.unshift('Tie: uoc tinh ' + (pT * 100).toFixed(1) + '% (' + gap + ' van chua ra Hoa, ban da hoc ' + tieN + ' van, q=' + Math.round(r * 100) + '%) vuot ro nen 9.52%');
  } else if (TIE_ON && free && n >= 16 && gap >= T_GAP_LOT && pT >= T_MIN_LOT && r >= 0.80) {
    // LOT HOA: player tie / banker tie. Thang neu ra Hoa hoac dung ben, thua chi khi ra ben kia.
    code = sd.side + 'T';
    why.unshift('Lot Hoa: uoc tinh ' + (pT * 100).toFixed(1) + '% (' + gap + ' van chua ra Hoa) -> ' + ben.toLowerCase() + ' tie: thang neu ra Hoa hoac ' + ben + ', thua chi khi ra ben kia');
  }
  return {
    code, name: NAMES[code], tile, gap, why, model: sd.model, phantich: sd.phantich, score: ml ? mlScore(ml) : null,
    pT: +pT.toFixed(4), pP: +((1 - pT) * (1 - sd.p)).toFixed(4), pB: +((1 - pT) * sd.p).toFixed(4),
  };
}

// Luat cham:
//  - bao 'T' (tie): ra Hoa = win, khong thi lose.
//  - bao 'PT'/'BT' (player tie / banker tie): ra Hoa HOAC dung ben = win, thua chi khi ra ben kia.
//  - bao 'P'/'B' (player/banker thuan): ra Hoa = 'hoa' (khong thua khong thang).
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
const pubRow = (t, full) => ({
  ban: t.ban,
  dudoan: t.pred ? t.pred.name : 'cho',
  tile: (t.pred ? t.pred.tile : 0) + '%',
  xacsuat: t.pred && t.pred.code ? { player: pct(t.pred.pP), banker: pct(t.pred.pB), tie: pct(t.pred.pT) } : null,
  trangthai: isLive(t) ? 'chay' : 'nghi',
  phantich: t.pred ? t.pred.phantich || null : null,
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
    'tile = xac suat da hieu chinh cua ben duoc chon trong van P/B (thuong 50-55%), khong phai ti le thang. Khong co loi the thong ke so voi luon dat Banker.',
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
