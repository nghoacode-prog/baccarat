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
 *  THUAT TOAN v5 - HOI DONG TU KIEM DINH (COUNCIL)  [viet lai hoan toan, khong con context-mixing v4]
 *
 *  Y tuong: thay vi tin vao 1 mo hinh "hoc" ra cau, he thong chay 16 CHUYEN GIA (bet, 1-1, 2-2, rong, road dan xuat,
 *  Markov 1-4 hoc chung, xac suat gay theo do dai bet, da, hoi quy, can shoe, Banker nen...) va TU KIEM DINH tung nguoi:
 *   1) Moi chuyen gia doan TRUOC khi biet ket qua (walk-forward), diem duoc GOM CHUNG tat ca cac ban (cung 1 tro choi, cung 1 luat)
 *      => mau lon gap nhieu lan hoc rieng tung ban.
 *   2) Moi chuyen gia co z-score so voi "doan mo" ( Banker thang 50.68% ván P/B ). Chi khi z >= Z_ON (mac dinh 3.5, da bu nhieu
 *      lan kiem dinh) chuyen gia moi duoc BAU (co tre: tut duoi z < 2 thi bi loai). z <= -Z_ON => chuyen gia "ngu ngược": dao nguoc.
 *   3) Co chuyen gia dat chuan => tile = xac suat uoc luong tu LOI THE DA DO DUOC (co thu hep ve 50%), khong tu ve.
 *      Khong co ai dat chuan => he thong NOI THANG "chua co tin hieu": AUTO_MODE=explore (mac dinh) cho ra y kien tham khao
 *      voi tile ~50%, AUTO_MODE=strict thi ve Banker nen (lua chon hang so tot nhat khi bai ngau nhien).
 *   4) HOA (T) chi duoc goi khi gioi han duoi (Wilson 99.9%) cua ti le Hoa trong nhom khoang-cach-Hoa VUOT diem hoa von 1/9
 *      (cuoc Hoa tra 8:1). Bai chuan thi khong bao gio qua => he thong tu khong goi Hoa.
 *  Luu y trung thuc: neu bai ngau nhien that thi ket qua se la ~50.7% o van P/B, khong thuat toan nao hon duoc. He thong nay
 *  khong tao ra loi the, no CHI phat hien loi the neu co that va noi that khi khong co. tile != ti le thang.
 * ===================================================================== */
const MODE = process.env.AUTO_MODE === 'strict' ? 'strict' : 'explore';
const Z_ON = +process.env.Z_ON || 3.5, Z_OFF = 2.0, DECAY = 0.999, DECAY2 = DECAY * DECAY, MIN_N_ON = 200;
const PI_T = 0.0952;   // ti le hoa co ban (8 bo bai)
const PB_B = 0.5068;   // P(B | khong hoa)
const TIE_BE = 1 / 9;  // hoa von cuoc Hoa 8:1
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const squash = (z) => 1 / (1 + Math.exp(-clamp(z, -12, 12)));
const stretch = (p) => { p = clamp(p, 1e-4, 1 - 1e-4); return Math.log(p / (1 - p)); };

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
// tin hieu mau cau: +1 = Banker, -1 = Player, 0 = khong co tin hieu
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
const REGS = ['Chưa đủ dữ liệu', 'Rồng / bệt dài', 'Cầu 1-1 (ping-pong)', 'Cầu 2-2', 'Cầu nhảy (chop)', 'Cầu bệt', 'Cầu lẫn'];
function regimeOf(runs) {
  const n = runs.length, cur = runs[n - 1];
  if (!cur) return 'Chưa đủ dữ liệu';
  if (cur.len >= 4) return 'Rồng / bệt dài';
  if (n >= 5 && runs.slice(-5).every((r) => r.len === 1)) return 'Cầu 1-1 (ping-pong)';
  if (n >= 4 && runs.slice(-3).every((r) => r.len === 2)) return 'Cầu 2-2';
  const w = runs.slice(-6), avg = w.reduce((a, r) => a + r.len, 0) / w.length;
  return avg <= 1.4 ? 'Cầu nhảy (chop)' : avg >= 2.4 ? 'Cầu bệt' : 'Cầu lẫn';
}

/* ---------- HOI DONG: trang thai CHUNG cho moi ban ---------- */
const EXPERTS = ['base_b', 'follow', 'flip', 'pingpong', 'haihai', 'ba_mot', 'dragon', 'road', 'mk1', 'mk2', 'mk3', 'mk4', 'runhaz', 'momentum', 'reversion', 'balance'];
const LABEL = {
  base_b: 'Banker nền', follow: 'Theo bệt', flip: 'Đảo cầu', pingpong: 'Cầu 1-1', haihai: 'Cầu 2-2', ba_mot: 'Cầu 3-1', dragon: 'Rồng',
  road: 'Road dẫn xuất', mk1: 'Markov 1 (học chung)', mk2: 'Markov 2 (học chung)', mk3: 'Markov 3 (học chung)', mk4: 'Markov 4 (học chung)',
  runhaz: 'Xác suất gãy theo độ dài bệt', momentum: 'Đà 12 ván', reversion: 'Hồi quy 12 ván', balance: 'Cân shoe',
};
const G = { exp: {}, mk: { 1: {}, 2: {}, 3: {}, 4: {} }, haz: {}, tie: [[0, 0], [0, 0], [0, 0], [0, 0], [0, 0]], hands: 0, marks: {}, since: Date.now() };
for (const e of EXPERTS) G.exp[e] = { n: 0, h: 0, E: 0, V: 0, on: 0 };
function loadCouncil(o) {
  if (!o || typeof o !== 'object') return;
  try {
    for (const e of EXPERTS) if (o.exp && o.exp[e]) Object.assign(G.exp[e], o.exp[e]);
    for (const k of [1, 2, 3, 4]) if (o.mk && o.mk[k]) G.mk[k] = o.mk[k];
    if (o.haz) G.haz = o.haz;
    if (Array.isArray(o.tie) && o.tie.length === 5) G.tie = o.tie;
    G.hands = +o.hands || 0; if (o.marks) G.marks = o.marks; if (o.since) G.since = o.since;
  } catch (e) { /* bo qua file hong */ }
}
const zOf = (s) => (s.n >= 60 && s.V > 1e-9 ? (s.h - s.E) / Math.sqrt(s.V) : 0);
const wilsonLo = (h, n, z) => {
  if (!n) return 0;
  const p = h / n, d = 1 + z * z / n, c = p + z * z / (2 * n), a = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return (c - a) / d;
};

// tin hieu cua 16 chuyen gia cho van tiep theo (nt = chuoi P/B da bo Hoa). +1 B, -1 P, 0 khong y kien
function signalsOf(nt) {
  const L = nt.length, o = {};
  for (const e of EXPERTS) o[e] = 0;
  o.base_b = 1;
  if (L < 4) return o;
  const g = patternSignals(nt), rs = runsOf(nt), n = rs.length, cur = rs[n - 1], same = side2s(cur.ch);
  o.follow = g.bet; o.flip = g.chop; o.pingpong = g.pingpong; o.haihai = g.haihai; o.dragon = g.dragon; o.road = g.road;
  o.ba_mot = n >= 3 && cur.len === 1 && rs[n - 2].len >= 3 ? side2s(rs[n - 2].ch) : 0;
  for (let k = 1; k <= 4; k++) {
    if (L < k) continue;
    const c = G.mk[k][nt.slice(-k)];
    if (!c || c[1] < 40) continue;
    const p = (c[0] + 10 * PB_B) / (c[1] + 10);
    o['mk' + k] = p > PB_B + 0.004 ? 1 : p < PB_B - 0.004 ? -1 : 0;
  }
  const hz = G.haz[Math.min(cur.len, 8)];
  if (hz && hz[1] >= 40) { const pc = (hz[0] + 5) / (hz[1] + 10); o.runhaz = pc > 0.504 ? same : pc < 0.496 ? -same : 0; }
  if (L >= 8) {
    let b = 0;
    for (const c of nt.slice(-12)) if (c === 'B') b++;
    o.momentum = b >= 8 ? 1 : b <= 4 ? -1 : 0;
    o.reversion = b >= 9 ? -1 : b <= 3 ? 1 : 0;
  }
  if (L >= 20) {
    let nB = 0;
    for (const c of nt) if (c === 'B') nB++;
    const d = nB - (L - nB);
    o.balance = Math.abs(d) >= 5 ? (d > 0 ? -1 : 1) : 0;
  }
  return o;
}
// QUYET DINH: chi nghe chuyen gia da duoc kiem dinh. p = P(Banker | khong hoa)
function decide(sig) {
  let lg = stretch(PB_B), nAct = 0, zMax = 0, lead = null, shift = 0;
  for (const e of EXPERTS) {
    const st = G.exp[e], z = zOf(st);
    if (Math.abs(z) > Math.abs(zMax)) { zMax = z; lead = e; }
    if (st.on && sig[e]) {
      const delta = Math.abs((st.h - st.E) / Math.max(st.n, 1)) * (st.n / (st.n + 300)); // loi the do duoc, co thu hep
      shift += st.on * sig[e] * 4 * delta; nAct++;
    }
  }
  let mode;
  // TRUNG BINH (khong cong don): cac chuyen gia cung 1 loi the thuong tuong quan, cong don se dem trung va tile phong dai
  if (nAct) { lg = clamp(lg + shift / nAct, stretch(0.40), stretch(0.60)); mode = 'tin-hieu'; }
  else if (MODE === 'explore') {
    let sv = 0;
    for (const e of EXPERTS) if (e !== 'base_b' && sig[e]) sv += sig[e] * Math.tanh(zOf(G.exp[e]) / 2);
    lg = clamp(lg + 0.12 * sv, stretch(0.47), stretch(0.55)); mode = 'tham-khao';
  } else mode = 'nen';
  const p = squash(lg);
  return { p, pc: nAct ? p : PB_B, nAct, lead, zMax, mode };   // pc = xac suat Banker DA HIEU CHUAN: chua co bang chung thi chi bao ti le nen
}
const sideOf = (p) => (p >= 0.5 ? 'B' : 'P');   // chon ben co xac suat thang cao hon
const gapAt = (seq, i) => { let g = 0; while (g < i && seq[i - 1 - g] !== 'T') g++; return g; };
const tieBucket = (g) => Math.min(4, Math.floor(g / 5));

/* ---------- LEARNER (moi ban 1 so cham diem rieng de hien thi; kien thuc nam o G dung chung) ---------- */
const newLearner = (ban) => ({
  ban: ban || '?', shoeKey: null, shoes: 0, done: 0, off: 0, n: 0, fresh: true,
  sc: { n: 0, hit: 0, hitB: 0, ll: 0, llB: 0, br: 0, brB: 0, cal: Array.from({ length: 10 }, () => ({ n: 0, b: 0 })) },
});
// nap cac van moi: cham diem walk-forward TRUOC, hoc SAU (khong ro ri tuong lai)
function mlSync(ml, seq, shoeKey, off) {
  if (ml.shoeKey !== shoeKey) { ml.shoeKey = shoeKey; ml.shoes++; ml.done = off; }
  ml.off = off;
  let skipTo = 0;
  if (ml.fresh) {                      // vua khoi dong lai: bo qua cac van da nam trong tri nho luu tru, tranh dem 2 lan
    ml.fresh = false;
    const mk = G.marks[ml.ban];
    if (mk && mk.key && mk.key.length >= 16) { const pos = seq.lastIndexOf(mk.key); if (pos >= 0) skipTo = pos + mk.key.length; }
  }
  for (let i = clamp(ml.done - off, 0, seq.length); i < seq.length; i++) {
    const y = seq[i];
    if (i >= skipTo && i >= 10) {      // hoa: dem ti le Hoa theo khoang cach tu lan Hoa truoc
      const c = G.tie[tieBucket(gapAt(seq, i))]; c[1]++; if (y === 'T') c[0]++;
    }
    if (y === 'T') continue;
    const yb = y === 'B' ? 1 : 0, nt = seq.slice(0, i).replace(/T/g, '');
    if (i >= skipTo) {
      if (nt.length >= 6) {
        const sig = signalsOf(nt), d = decide(sig), p = clamp(d.pc, 0.001, 0.999), sc = ml.sc;
        sc.n++; sc.hit += sideOf(d.p) === y ? 1 : 0; sc.hitB += yb;
        sc.ll += -Math.log(yb ? p : 1 - p); sc.llB += -Math.log(yb ? PB_B : 1 - PB_B);
        sc.br += (p - yb) ** 2; sc.brB += (PB_B - yb) ** 2;
        const cb = sc.cal[Math.min(9, Math.floor(p * 10))]; cb.n++; cb.b += yb;
        for (const e of EXPERTS) {     // cham diem tung chuyen gia (gom chung) roi cap nhat co bau
          const s = sig[e]; if (!s) continue;
          const st = G.exp[e], q0 = s > 0 ? PB_B : 1 - PB_B, hit = (s > 0) === (yb === 1) ? 1 : 0;
          st.n = st.n * DECAY + 1; st.h = st.h * DECAY + hit; st.E = st.E * DECAY + q0; st.V = st.V * DECAY2 + q0 * (1 - q0);
          const z = zOf(st);
          if (!st.on) { if (st.n >= MIN_N_ON && Math.abs(z) >= Z_ON) st.on = z > 0 ? 1 : -1; }
          else if (Math.abs(z) < Z_OFF || Math.sign(z) !== st.on) st.on = 0;
        }
      }
      for (let k = 1; k <= 4; k++) {   // hoc Markov chung
        if (nt.length < k) continue;
        const key = nt.slice(-k), c = G.mk[k][key] || (G.mk[k][key] = [0, 0]);
        c[0] += yb; c[1]++;
      }
      if (nt.length >= 1) {            // hoc xac suat gay theo do dai bet
        const rs = runsOf(nt), cur = rs[rs.length - 1], hz = G.haz[Math.min(cur.len, 8)] || (G.haz[Math.min(cur.len, 8)] = [0, 0]);
        hz[0] += y === cur.ch ? 1 : 0; hz[1]++;
      }
      G.hands++;
    }
    ml.n++;
  }
  ml.done = off + seq.length;
  if (seq.length >= 16) G.marks[ml.ban] = { key: seq.slice(-16) };
}
function mlScore(ml) {
  const s = ml.sc, f = (v) => (s.n ? +(v / s.n).toFixed(4) : null);
  const z = s.n ? (s.hit - s.hitB) / Math.sqrt(s.n * 0.5) : 0;
  const nOn = EXPERTS.filter((e) => G.exp[e].on).length;
  return {
    n: s.n, shoes: ml.shoes, samples: ml.n, model: 'council',
    acc: f(s.hit), accBanker: f(s.hitB), logLoss: f(s.ll), logLossBanker: f(s.llB), brier: f(s.br), brierBanker: f(s.brB), z: +z.toFixed(2),
    calibration: s.cal.map((c, i) => ({ bin: i / 10, n: c.n, freqB: c.n ? +(c.b / c.n).toFixed(3) : null })).filter((c) => c.n),
    hoiDong: { che_do: MODE, ngan_z: Z_ON, van_da_cham: G.hands, chuyen_gia_dat_chuan: nOn, tong_chuyen_gia: EXPERTS.length },
    verdict: s.n < 200 ? 'insufficient history' : nOn ? nOn + ' chuyên gia đã vượt kiểm định chung (xem /api/council)' : 'chưa chuyên gia nào vượt kiểm định → chưa có tín hiệu',
  };
}
function councilSummary() {
  return {
    mode: MODE, zOn: Z_ON, zOff: Z_OFF, decay: DECAY, hands: G.hands, since: G.since,
    experts: EXPERTS.map((e) => {
      const st = G.exp[e], z = zOf(st);
      return { id: e, ten: LABEL[e], n: Math.round(st.n), hit: st.n ? +(st.h / st.n).toFixed(4) : null, expected: st.n ? +(st.E / st.n).toFixed(4) : null,
        z: +z.toFixed(2), duocBau: st.on, huong: st.on > 0 ? 'theo' : st.on < 0 ? 'đảo ngược' : '-' };
    }).sort((a, b) => Math.abs(b.z) - Math.abs(a.z)),
    hoa: G.tie.map((c, i) => ({ nhom: i === 4 ? '20+' : i * 5 + '-' + (i * 5 + 4), n: c[1], tyLe: c[1] ? +(c[0] / c[1]).toFixed(4) : null,
      canDuoi999: c[1] ? +wilsonLo(c[0], c[1], 3.3).toFixed(4) : null, homVon: +TIE_BE.toFixed(4) })),
  };
}
function predictSide(ml, seq) {
  const nt = seq.replace(/T/g, ''), runs = runsOf(nt), cur = runs[runs.length - 1];
  const sig = signalsOf(nt), d = decide(sig), p = d.p, side = sideOf(p), ps = side === 'B' ? d.pc : 1 - d.pc, tile = Math.round(ps * 100);
  const dd = Math.abs(d.pc - PB_B), doManh = d.nAct ? (dd < 0.012 ? 'yeu' : dd < 0.03 ? 'vua' : 'manh') : 'khong';
  const MANH = { khong: 'chưa có tín hiệu được kiểm định', yeu: 'tín hiệu yếu', vua: 'tín hiệu vừa', manh: 'tín hiệu mạnh' };
  const cols = colsOf(nt), road = (k) => derivedRoad(cols, k).slice(-8).join('').replace(/R/g, 'Đ').replace(/B/g, 'X') || '-';
  let gap = 0;
  while (gap < seq.length && seq[seq.length - 1 - gap] !== 'T') gap++;
  let nB = 0;
  for (const c of nt) if (c === 'B') nB++;
  const chienLuoc = EXPERTS.map((e) => {
    const st = G.exp[e], z = zOf(st);
    return { ten: LABEL[e], tinHieu: sig[e] > 0 ? 'B' : sig[e] < 0 ? 'P' : '-', acc: st.n ? +(st.h / st.n).toFixed(3) : null, n: Math.round(st.n), z: +z.toFixed(2),
      duocBau: st.on, diem: +(st.on * sig[e] * Math.min(Math.abs(z), 9) / 9).toFixed(3) };
  }).sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
  const dongLuc = chienLuoc.filter((x) => x.duocBau && x.tinHieu !== '-').slice(0, 4)
    .map((x) => ({ ten: x.ten, khoa: null, n: x.n, freqB: null, huong: (x.duocBau > 0) === (x.tinHieu === 'B') ? 'B' : 'P', diem: x.diem }));
  const mauTuHoc = [];
  for (let k = 1; k <= 4; k++) {
    const c = nt.length >= k ? G.mk[k][nt.slice(-k)] : null;
    if (!c || c[1] < 20) continue;
    mauTuHoc.push({ ten: 'Mẫu ' + k + ' ván', khoa: nt.slice(-k), n: c[1], freqB: +(c[0] / c[1]).toFixed(3), z: +(((c[0] / c[1]) - PB_B) / Math.sqrt(PB_B * (1 - PB_B) / c[1])).toFixed(2) });
  }
  const regime = REGS[Math.max(0, REGS.indexOf(regimeOf(runs)))];
  const lead = d.lead ? LABEL[d.lead] + ' z=' + d.zMax.toFixed(2) : '-';
  const why = [
    'Dạng cầu: ' + regime + (cur ? ' · chuỗi hiện tại ' + (cur.ch === 'B' ? 'Banker' : 'Player') + ' x' + cur.len : ''),
    'Big Eye ' + road(1) + ' · Small ' + road(2) + ' · Cockroach ' + road(3),
    'Hội đồng ' + EXPERTS.length + ' chuyên gia, kiểm định chung ' + G.hands + ' ván: ' + (d.nAct ? d.nAct + ' chuyên gia đạt chuẩn z≥' + Z_ON + ' đang bỏ phiếu'
      : 'chưa ai đạt chuẩn z≥' + Z_ON + (MODE === 'strict' ? ' → về Banker nền' : ' → ý kiến tham khảo, tin cậy thấp')) + ' · dẫn đầu: ' + lead,
    'Phân tích: ' + MANH[doManh] + ' → ' + (side === 'B' ? 'Banker ' : 'Player ') + (ps * 100).toFixed(1) + '%',
  ];
  return { side, p: d.pc, tile, why, model: 'council', phantich: {
    dangCau: regime, doManh, chuoi: cur ? { ben: cur.ch, dai: cur.len } : null, road: { bigEye: road(1), small: road(2), cockroach: road(3) },
    entropy: { e5: +ent2(nt, 5).toFixed(2), e10: +ent2(nt, 10).toFixed(2), e20: +ent2(nt, 20).toFixed(2) },
    khoangCachHoa: gap, shoe: { B: nB, P: nt.length - nB, T: seq.length - nt.length }, dongLuc, mauTuHoc, chienLuoc,
    hoiDong: { mode: d.mode, nAct: d.nAct, zMax: +d.zMax.toFixed(2), dauBang: d.lead },
  } };
}

const NAMES = { P: 'player', B: 'banker', T: 'tie' };
// recent giu lai cho tuong thich (v5 khong con cooldown Hoa: Hoa chi goi khi duoc kiem dinh)
function analyze(seq, recent, ml) {
  const n = seq.length, nt = seq.replace(/T/g, '');
  const base = { pT: PI_T, pP: (1 - PI_T) * (1 - PB_B), pB: (1 - PI_T) * PB_B, gap: 0, why: [] };
  if (n < 8 || nt.length < 6) return Object.assign({ code: null, name: 'cho', tile: 0 }, base);
  const sd = predictSide(ml, seq);
  let gap = 0;
  while (gap < n && seq[n - 1 - gap] !== 'T') gap++;
  const c = G.tie[tieBucket(gap)], pT = clamp((c[0] + 200 * PI_T) / (c[1] + 200), 0.04, 0.2);
  let code = sd.side, tile = sd.tile;
  const why = sd.why.slice();
  if (n >= 20 && seq[n - 1] !== 'T' && c[1] >= 300 && wilsonLo(c[0], c[1], 3.3) > TIE_BE) {
    code = 'T'; tile = Math.round(pT * 100);
    why.unshift('Hòa được kiểm định: nhóm cách ' + gap + ' ván ra Hòa ' + (100 * c[0] / c[1]).toFixed(1) + '% (n=' + c[1] + ') vượt hòa vốn 11.1%');
  }
  return {
    code, name: NAMES[code], tile, gap, why, model: 'council', phantich: sd.phantich, score: ml ? mlScore(ml) : null,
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
        const saved = JSON.parse(fs.readFileSync(f, 'utf8'));
        importData(saved, 'replace');
        loadCouncil(saved.council);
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
    fs.writeFileSync(tmp, JSON.stringify({ tokens: serializeTokens(false), history: db.history, council: G }));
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
let lastCouncilMark = 0;
function updateTable(ban, seq, order) {
  const now = Date.now();
  let t = tables.get(ban);
  if (!t) {
    t = { ban, seq: '', shoe: 1, pending: null, pred: null, order, off: 0, recent: [], changedAt: now, ml: newLearner(ban) };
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
  if (now - lastCouncilMark > 60000) { lastCouncilMark = now; markDirty(); }   // luu tri nho hoi dong toi da 1 lan/phut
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
    council: { mode: MODE, hands: G.hands, dat_chuan: EXPERTS.filter((e) => G.exp[e].on).length, tong: EXPERTS.length },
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
app.get(A + '/api/council', (req, res) => res.json({ ok: true, council: councilSummary() }));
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
