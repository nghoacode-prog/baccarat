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
 *  THUAT TOAN v5 - PAW EXPERT FUSION (moi ban 1 learner rieng, walk-forward, khong dung chung giua cac ban)
 *  Luu y: moi van baccarat doc lap; khong thuat toan nao doan chac duoc (loi the nha cai Banker ~1.06%,
 *  Player ~1.24%, Tie ~14.4%). He thong KHONG co dap an mac dinh: moi van deu duoc phan tich lai tu dau.
 *  - 18 chuyen gia: mau phan cap 1-6 van (PPM), cau truc do dai cau, da/hoi quy 16-32 van, Markov trong shoe,
 *    can bang shoe, 7 chien luoc cau (bet, chop, 1-1, 2-2, rong, road dan xuat, 3-1) + chuyen gia nen.
 *  - Do tin cay tung chien luoc tu hoc theo tung ban (giam dan theo thoi gian), khong co he so cung.
 *  - Hedge + Fixed-Share: trong so chuyen gia tu doi theo log-loss, nhay sang chuyen gia khac khi cau doi che do.
 *  - Hieu chuan online (temperature): neu cac chuyen gia khong co loi the thuc su, muc tu tin tu co ve ti le nen.
 *  - Moi van duoc cham diem TRUOC khi hoc; /api/overview co acc, log-loss, Brier, calibration, kiem dinh z.
 *  - TIE: xac suat hoa = tron ti le shoe / 30 van gan nhat / khoang cach tu lan hoa truoc.
 *  tile = xac suat (%) cua ben duoc chon trong van P/B. KHONG phai ti le thang.
 * ===================================================================== */
const TIE_ON = process.env.TIE_PREDICT !== '0'; // mac dinh BAT: co the lot Hoa (P + T / B + T). Dat TIE_PREDICT=0 de tat
const PI_T = 0.0952;   // ti le hoa co ban (8 bo bai)
const PB_B = 0.5068;   // P(B | khong hoa)
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const squash = (z) => 1 / (1 + Math.exp(-clamp(z, -12, 12)));
const stretch = (p) => { p = clamp(p, 1e-4, 1 - 1e-4); return Math.log(p / (1 - p)); };

/* ---------- ENGINE v4: CONTEXT MIXING (moi ban 1 learner rieng, walk-forward) ---------- */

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


/* ---------- ENGINE v5: PAW EXPERT FUSION ---------- */
const REGS = ['Chưa đủ dữ liệu', 'Rồng / bệt dài', 'Cầu 1-1 (ping-pong)', 'Cầu 2-2', 'Cầu nhảy (chop)', 'Cầu bệt', 'Cầu lẫn'];
const S0 = stretch(PB_B);
const PAT = ['bet', 'chop', 'pingpong', 'haihai', 'dragon', 'road', 'threeone'];
const EX = ['base', 'ppm6', 'ppm3', 'runctx', 'win16', 'win32', 'rev16', 'mk2', 'mk3', 'balance', ...PAT];
const NEX = EX.length, IDX = {};
EX.forEach((id, i) => { IDX[id] = i; });
const EX_LABEL = {
  base: 'Nền thống kê', ppm6: 'Mẫu phân cấp 1-6 ván', ppm3: 'Mẫu phân cấp 1-3 ván', runctx: 'Cấu trúc độ dài cầu',
  win16: 'Đà 16 ván', win32: 'Đà 32 ván', rev16: 'Hồi quy 16 ván', mk2: 'Markov 2 trong shoe', mk3: 'Markov 3 trong shoe', balance: 'Cân bằng shoe',
  bet: 'Theo bệt', chop: 'Đảo cầu', pingpong: 'Cầu 1-1', haihai: 'Cầu 2-2', dragon: 'Rồng', road: 'Road dẫn xuất', threeone: 'Cầu 3-1',
};
const EX_FMT = { ppm6: 'ppm', ppm3: 'ppm', runctx: 'run' };
const initW = () => EX.map((id) => (id === 'base' ? 0.2 : 0.8 / (NEX - 1)));
const newLearner = () => ({
  cnt: {}, pr: {}, w: initW(), a: 0.6, shoes: 0, shoeKey: null, done: 0, off: 0, n: 0,
  sc: { n: 0, hit: 0, hitB: 0, ll: 0, llB: 0, br: 0, brB: 0, cal: Array.from({ length: 10 }, () => ({ n: 0, b: 0 })) },
});
const sideOf = (p) => (p >= PB_B ? 'B' : 'P');

// ngu canh (chi dung nt = cac van P/B da qua, bo Hoa)
function ctxKeys(nt) {
  const L = nt.length, o = {};
  for (let k = 1; k <= 6; k++) o['o' + k] = L >= k ? nt.slice(-k) : null;
  const rs = runsOf(nt), R = rs.length;
  o.r1 = o.r2 = o.r3 = null;
  if (R >= 1) {
    o.r1 = nt[L - 1] + Math.min(rs[R - 1].len, 6);
    if (R >= 2) o.r2 = o.r1 + '/' + Math.min(rs[R - 2].len, 6);
    if (R >= 3) o.r3 = o.r2 + '/' + Math.min(rs[R - 3].len, 6);
  }
  return o;
}
// lam muot phan cap: moi bac sau duoc keo ve uoc luong cua bac truoc no (PPM / hierarchical Dirichlet)
function chain(ml, keys, names, a) {
  let p = PB_B, top = null;
  for (const nm of names) {
    const key = keys[nm];
    if (key == null) break;
    const c = ml.cnt[nm + '|' + key];
    if (!c) break;
    p = (c[0] + a * p) / (c[1] + a);
    top = { nm, key, b: c[0], n: c[1] };
  }
  return { p, top };
}
function predictCore(ml, nt) {
  const L = nt.length, keys = ctxKeys(nt), runs = runsOf(nt), R = runs.length, pe = new Array(NEX).fill(PB_B), info = {};
  const set = (id, v) => { pe[IDX[id]] = clamp(v, 0.02, 0.98); };
  const c6 = chain(ml, keys, ['o1', 'o2', 'o3', 'o4', 'o5', 'o6'], 5), c3 = chain(ml, keys, ['o1', 'o2', 'o3'], 5), cr = chain(ml, keys, ['r1', 'r2', 'r3'], 5);
  set('ppm6', c6.p); set('ppm3', c3.p); set('runctx', cr.p);
  info.ppm6 = c6.top; info.ppm3 = c3.top; info.runctx = cr.top;
  const win = (w, a) => {
    const x = nt.slice(-w);
    if (x.length < 4) return PB_B;
    let b = 0;
    for (const c of x) if (c === 'B') b++;
    return (b + a * PB_B) / (x.length + a);
  };
  const w16 = win(16, 10);
  set('win16', w16); set('win32', win(32, 16)); set('rev16', 2 * PB_B - w16);
  if (L >= 10) set('mk2', markov(nt, 2, 6));
  if (L >= 12) set('mk3', markov(nt, 3, 6));
  let nB = 0;
  for (const c of nt) if (c === 'B') nB++;
  set('balance', squash(S0 - 0.035 * clamp(nB - (L - nB), -10, 10)));
  const sg = patternSignals(nt);
  sg.threeone = R >= 3 && runs[R - 1].len === 1 && runs[R - 2].len >= 3 ? side2s(runs[R - 2].ch) : 0;
  for (const id of PAT) {
    const q = ml.pr[id], rel = q ? (q.h + 8) / (q.n + 16) : 0.5, sig = sg[id];
    set(id, sig > 0 ? rel : sig < 0 ? 1 - rel : PB_B);
  }
  let pm = 0;
  for (let i = 0; i < NEX; i++) pm += ml.w[i] * pe[i];
  const z = stretch(pm), pu = squash(S0 + ml.a * (z - S0));
  return { p: clamp(pu, 0.4, 0.6), pu, z, pe, sg, keys, info, runs, reg: Math.max(0, REGS.indexOf(regimeOf(runs))) };
}
function learn(ml, core, y) {
  // Hedge + Fixed-Share: trong so chuyen gia theo log-loss, co chia se de nhay chuyen gia khi cau doi che do
  let sum = 0;
  for (let i = 0; i < NEX; i++) {
    const q = core.pe[i];
    ml.w[i] *= Math.exp(2 * Math.log(clamp(y ? q : 1 - q, 1e-6, 1)));
    sum += ml.w[i];
  }
  for (let i = 0; i < NEX; i++) ml.w[i] = (0.97 * ml.w[i]) / sum + 0.03 / NEX;
  // hieu chuan: do tu tin tu hoc (co ve ti le nen neu chuyen gia khong co loi the that)
  ml.a = clamp(ml.a + 0.8 * (y - core.pu) * (core.z - S0), 0.2, 1.4);
  for (const id of PAT) {
    const sg = core.sg[id];
    if (!sg) continue;
    const q = ml.pr[id] || (ml.pr[id] = { h: 0, n: 0 });
    q.n = q.n * 0.98 + 1; q.h = q.h * 0.98 + ((sg > 0) === (y === 1) ? 1 : 0);
  }
  for (const nm in core.keys) {
    const key = core.keys[nm];
    if (key == null) continue;
    const c = ml.cnt[nm + '|' + key] || (ml.cnt[nm + '|' + key] = [0, 0]);
    c[0] += y; c[1]++;
  }
}
function mlSync(ml, seq, shoeKey, off) {
  if (ml.shoeKey !== shoeKey) { ml.shoeKey = shoeKey; ml.shoes++; ml.done = off; }
  ml.off = off;
  for (let i = clamp(ml.done - off, 0, seq.length); i < seq.length; i++) {
    if (seq[i] === 'T') continue;
    const y = seq[i] === 'B' ? 1 : 0, nt = seq.slice(0, i).replace(/T/g, ''), core = predictCore(ml, nt);
    if (nt.length >= 6) {
      const p = clamp(core.p, 0.001, 0.999), sc = ml.sc;
      sc.n++; sc.hit += sideOf(p) === seq[i] ? 1 : 0; sc.hitB += y;
      sc.ll += -Math.log(y ? p : 1 - p); sc.llB += -Math.log(y ? PB_B : 1 - PB_B);
      sc.br += (p - y) ** 2; sc.brB += (PB_B - y) ** 2;
      const cb = sc.cal[Math.min(9, Math.floor(p * 10))]; cb.n++; cb.b += y;
    }
    learn(ml, core, y);
    ml.n++;
  }
  ml.done = off + seq.length;
}
function mlScore(ml) {
  const s = ml.sc, f = (v) => (s.n ? +(v / s.n).toFixed(4) : null);
  const z = s.n ? (s.hit - s.hitB) / Math.sqrt(s.n * 0.5) : 0;
  return {
    n: s.n, shoes: ml.shoes, samples: ml.n, contexts: Object.keys(ml.cnt).length, model: 'paw-fusion',
    acc: f(s.hit), accBanker: f(s.hitB), logLoss: f(s.ll), logLossBanker: f(s.llB), brier: f(s.br), brierBanker: f(s.brB), z: +z.toFixed(2),
    hieuChuan: +ml.a.toFixed(3),
    tocDoHoc: EX.map((id, i) => ({ ten: EX_LABEL[id], w: +ml.w[i].toFixed(3) })).sort((a, b) => b.w - a.w).slice(0, 5),
    calibration: s.cal.map((c, i) => ({ bin: i / 10, n: c.n, freqB: c.n ? +(c.b / c.n).toFixed(3) : null })).filter((c) => c.n),
    verdict: s.n < 200 ? 'insufficient history' : z > 2.58 ? 'vuot baseline Banker - nghi sample overfitting, can kiem chung out-of-sample' : 'khong vuot baseline Banker',
  };
}
function predictSide(ml, seq) {
  const nt = seq.replace(/T/g, ''), runs = runsOf(nt), cur = runs[runs.length - 1];
  if (!ml) { ml = newLearner(); mlSync(ml, seq, 0, 0); } // khong bao gio tra dap an mac dinh: luon phan tich tu dau
  const core = predictCore(ml, nt), p = core.p;
  const side = sideOf(p), ps = side === 'B' ? p : 1 - p, tile = Math.round(ps * 100);
  const d = Math.abs(p - PB_B), doManh = d < 0.008 ? 'khong' : d < 0.018 ? 'yeu' : d < 0.03 ? 'vua' : 'manh';
  const MANH = { khong: 'chưa có tín hiệu rõ', yeu: 'tín hiệu yếu', vua: 'tín hiệu vừa', manh: 'tín hiệu mạnh' };
  const cols = colsOf(nt), road = (k) => derivedRoad(cols, k).slice(-8).join('').replace(/R/g, 'Đ').replace(/B/g, 'X') || '-';
  let gap = 0;
  while (gap < seq.length && seq[seq.length - 1 - gap] !== 'T') gap++;
  let nB = 0;
  for (const c of nt) if (c === 'B') nB++;
  const contrib = EX.map((id, i) => ({ id, i, c: ml.w[i] * (stretch(core.pe[i]) - S0) * ml.a })).filter((x) => x.id !== 'base' && Math.abs(x.c) > 1e-4);
  contrib.sort((a, b) => Math.abs(b.c) - Math.abs(a.c));
  const dongLuc = contrib.slice(0, 4).map((x) => {
    const inf = core.info[x.id];
    return { ten: EX_LABEL[x.id], khoa: inf ? inf.key : null, n: inf ? inf.n : null, freqB: inf && inf.n ? +(inf.b / inf.n).toFixed(3) : null, huong: x.c > 0 ? 'B' : 'P', diem: +x.c.toFixed(3) };
  });
  const mauTuHoc = [];
  for (let k = 1; k <= 6; k++) {
    const key = core.keys['o' + k], c = key == null ? null : ml.cnt['o' + k + '|' + key];
    if (!c || c[1] < 20) continue;
    mauTuHoc.push({ ten: 'Mẫu ' + k + ' ván', khoa: key, n: c[1], freqB: +(c[0] / c[1]).toFixed(3), z: +(((c[0] / c[1]) - PB_B) / Math.sqrt((PB_B * (1 - PB_B)) / c[1])).toFixed(2) });
  }
  mauTuHoc.sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
  mauTuHoc.length = Math.min(mauTuHoc.length, 4);
  const chienLuoc = PAT.map((id) => {
    const q = ml.pr[id], sg = core.sg[id], i = IDX[id];
    return { ten: EX_LABEL[id], tinHieu: sg > 0 ? 'B' : sg < 0 ? 'P' : '-', acc: +(q ? (q.h + 8) / (q.n + 16) : 0.5).toFixed(3), n: q ? Math.round(q.n) : 0, diem: +(ml.w[i] * (stretch(core.pe[i]) - S0) * ml.a).toFixed(3) };
  }).sort((a, b) => Math.abs(b.diem) - Math.abs(a.diem));
  const chuyenGia = EX.map((id, i) => ({ ten: EX_LABEL[id], w: +ml.w[i].toFixed(3), p: +core.pe[i].toFixed(3) })).sort((a, b) => b.w - a.w).slice(0, 6);
  const regime = REGS[core.reg];
  const why = [
    'Dạng cầu: ' + regime + (cur ? ' · chuỗi hiện tại ' + (cur.ch === 'B' ? 'Banker' : 'Player') + ' x' + cur.len : ''),
    'Big Eye ' + road(1) + ' · Small ' + road(2) + ' · Cockroach ' + road(3),
    'Entropy 5/10/20: ' + [5, 10, 20].map((w) => ent2(nt, w).toFixed(2)).join('/') + ' · Hòa cách ' + gap + ' ván · Shoe B-P: ' + (nB - (nt.length - nB)),
    'Phân tích: ' + MANH[doManh] + ' → ' + (side === 'B' ? 'Banker ' : 'Player ') + (ps * 100).toFixed(1) + '%',
  ];
  if (dongLuc.length) why.push('Động lực: ' + dongLuc.slice(0, 2).map((x) => x.ten + ' → ' + (x.huong === 'B' ? 'Banker' : 'Player')).join(' · '));
  if (ml.sc.n >= 200) {
    const z = (ml.sc.hit - ml.sc.hitB) / Math.sqrt(ml.sc.n * 0.5);
    why.push('Kiểm định bàn này: ' + (z > 2.58 ? 'vượt Banker nền (z=' + z.toFixed(1) + '), cần kiểm chứng' : 'chưa vượt Banker nền (z=' + z.toFixed(1) + ')'));
  }
  const phantich = {
    dangCau: regime, doManh, chuoi: cur ? { ben: cur.ch, dai: cur.len } : null,
    road: { bigEye: road(1), small: road(2), cockroach: road(3) },
    entropy: { e5: +ent2(nt, 5).toFixed(2), e10: +ent2(nt, 10).toFixed(2), e20: +ent2(nt, 20).toFixed(2) },
    khoangCachHoa: gap, shoe: { B: nB, P: nt.length - nB, T: seq.length - nt.length },
    dongLuc, mauTuHoc, chienLuoc, chuyenGia, hieuChuan: +ml.a.toFixed(3),
  };
  return { side, p, tile, why, model: 'paw-fusion', phantich };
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
  if (process.env.PAW_ABSTAIN === '1' && sd.phantich.doManh === 'khong') return Object.assign({ code: null, name: 'cho', tile: 0, phantich: sd.phantich, score: ml ? mlScore(ml) : null }, base);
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

app.get('/', (req, res) => res.type('text').send('PAW API online'));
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
const pawFile = [path.join(__dirname, 'public', 'paw.html'), path.join(__dirname, 'paw.html')].find((f) => fs.existsSync(f));
if (pawFile) app.get('/app', (req, res) => res.sendFile(pawFile)); // trang kich hoat cho khach: /app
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
    'API PAW - ' + rec.name,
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
    'Liên hệ admin PAW: tele @K0ZT1',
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
module.exports = { analyze, judge, newLearner, mlSync };
