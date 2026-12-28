'use strict';
/* BCR-Core v11 "Context-Hedge": tron nhieu chuyen gia chuoi Markov (3 luong x nhieu bac)
 * bang trong so nhan (Hedge + fixed-share). Luon ra P hoac B: khong CHO, khong bo van.
 * tile = xac suat uoc tinh trung thuc (co the < 50), KHONG phai cam ket thang. */
const P0B = 0.5068, P0T = 0.0952, TIE_LIFT = 1.3;
const ETA = 0.6, SHARE = 0.005, LR = 0.02;
const AN = ['base'];
const STREAMS = { bp: [8, 'Mẫu B/P'], fl: [8, 'Nhịp đảo'], rl: [4, 'Hình cầu'], rd: [3, 'Road phụ'] };
const DECAYS = { f: 0.95, s: 0.999 };   // f: bam cau moi, s: nho lau
const TN = [];
const LABEL = { base: 'Nền bộ bài' };
for (const [t, [K, ten]] of Object.entries(STREAMS))
  for (let k = 1; k <= K; k++) for (const m of ['f', 's']) { const id = t + k + m; AN.push(id); LABEL[id] = ten + ' ' + k + (m === 'f' ? ' (ngắn hạn)' : ' (dài hạn)'); }
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const num = (x) => (Number.isFinite(+x) ? +x : 0);
const PICK_MODE = 'free';
const SC = ['n', 'hit', 'bh', 'll', 'llB', 'br', 'brB', 'dB', 'dP', 'dsum', 'kpush', 'tn', 'tz'];

/* ---------- TIE: hoc xem Hoa hay ra trong boi canh nao ----------
 * 3 boi canh: so van tu lan Hoa gan nhat, so Hoa trong 20 van, 3 ket qua cuoi.
 * Moi ti le bi keo ve nen 9.52% khi it mau, de khong bao tin hieu ao. */
const TIE_K = 200, TIE_WARM = 100;
const newTie = () => ({ ctr: {}, q: [], calls: 0, hit: 0, lotQ: 0.88 });
function tieKeys(seq) {
  const g = gapFromTie(seq);
  const gb = g < 3 ? g : g < 5 ? 3 : g < 8 ? 5 : g < 12 ? 8 : g < 18 ? 12 : 18;
  return ['g:' + gb, 'n:' + Math.min(4, (seq.slice(-20).match(/T/g) || []).length), 's:' + seq.slice(-3)];
}
function tieEst(M, seq) {
  const parts = tieKeys(seq).map((k) => { const c = M.tie.ctr[k] || [0, 0]; return { k, n: c[0], p: (c[1] + TIE_K * P0T) / (c[0] + TIE_K) }; });
  return { parts, p: parts.reduce((a, x) => a + x.p, 0) / parts.length };
}
// lot Hoa khi uoc tinh cao hon nen VA thuoc nhom cao nhat trong 500 van gan day
function tieLot(M, p) {
  const q = M.tie.q;
  if (q.length < TIE_WARM || p <= P0T) return false;
  const s = [...q].sort((a, b) => a - b);
  return p > s[Math.floor(clamp(M.tie.lotQ, 0, 0.99) * s.length)];
}
function learnTie(M, prefix, ch) {
  const est = tieEst(M, prefix), T = ch === 'T' ? 1 : 0;
  if (tieLot(M, est.p)) { M.tie.calls++; M.tie.hit += T; }
  M.tie.q.push(+est.p.toFixed(5));
  if (M.tie.q.length > 500) M.tie.q.shift();
  for (const { k } of est.parts) { const c = M.tie.ctr[k] || [0, 0]; M.tie.ctr[k] = [c[0] + 1, c[1] + T]; }
}

function newModel() {
  const sc = {}; SC.forEach((k) => { sc[k] = 0; });
  return { ver: 11, ctr: {}, w: AN.map(() => 1 / AN.length), an: AN.map(() => ({ n: 0, h: 0 })), cal: [0, 1, 0], sc, tails: {}, hands: 0, since: Date.now(), tie: newTie() };
}
function cleanModel(raw) {
  const M = newModel();
  if (!raw || typeof raw !== 'object') return M;
  // du lieu engine cu: chi giu tails de khong hoc trung
  for (const [b, t] of Object.entries(raw.tails || {}).slice(0, 200))
    if (/^[A-Z0-9_-]{1,12}$/.test(b) && /^[BPT]{0,120}$/.test(t)) M.tails[b] = t;
  if (raw.ver !== 11) return M;
  const rt = raw.tie || {};
  for (const [k, c] of Object.entries(rt.ctr || {}).slice(0, 200))
    if (/^[gns]:[BPT0-9]{0,3}$/.test(k) && Array.isArray(c)) M.tie.ctr[k] = [Math.max(0, num(c[0])), Math.max(0, num(c[1]))];
  if (Array.isArray(rt.q)) M.tie.q = rt.q.slice(-500).map(num);
  M.tie.calls = num(rt.calls); M.tie.hit = num(rt.hit); M.tie.lotQ = num(rt.lotQ) || 0.88;
  for (const [k, c] of Object.entries(raw.ctr || {}).slice(0, 20000))
    if (/^(bp|fl|rl|rd)\d[fs]:[BPR0-9\-.]{1,30}$/.test(k) && Array.isArray(c)) M.ctr[k] = [Math.max(0, num(c[0])), Math.max(0, num(c[1]))];
  if (Array.isArray(raw.w) && raw.w.length === AN.length) M.w = raw.w.map((x) => clamp(num(x), 1e-6, 1));
  if (Array.isArray(raw.an) && raw.an.length === AN.length) M.an = raw.an.map((a) => ({ n: num(a && a.n), h: num(a && a.h) }));
  if (Array.isArray(raw.cal) && raw.cal.length === 3) M.cal = raw.cal.map((x) => clamp(num(x), -3, 3));
  SC.forEach((k) => { M.sc[k] = num(raw.sc && raw.sc[k]); });
  M.hands = num(raw.hands); M.since = num(raw.since) || Date.now();
  return M;
}

// mau road phu k neu van sau giong (same) hoac khac van truoc: R do, B xanh, - chua co
function peek(lens, k, same) {
  const C = lens.length - 1, c = same ? C : C + 1, r = same ? lens[C] : 0;
  if (r === 0) return c >= k + 1 ? (lens[c - 1] === lens[c - 1 - k] ? 'R' : 'B') : '-';
  if (c < k) return '-';
  return lens[c - k] === r ? 'B' : 'R';
}
function contexts(nt) {
  const L = nt.length, fl = [], runs = [], roads = [[], [], []];
  for (let i = 0; i < L; i++) {
    const same = i > 0 && nt[i] === nt[i - 1];
    if (i) { fl.push(same ? '0' : '1'); for (let q = 0; q < 3; q++) { const c = peek(runs, q + 1, same); if (c !== '-') roads[q].push(c); } }
    if (same) runs[runs.length - 1]++; else runs.push(1);
  }
  return AN.map((a) => {
    if (a === 'base') return null;
    const type = a.slice(0, 2), k = +a[2];
    let key = null;
    if (type === 'bp') key = L >= k ? nt.slice(-k) : null;
    else if (type === 'fl') key = fl.length >= k ? fl.slice(-k).join('') : null;
    else if (type === 'rl') key = runs.length >= k ? runs.slice(-k).map((r) => Math.min(r, 6)).join('.') : null;
    else if (L && runs.length > k) key = peek(runs, k, true) + peek(runs, k, false) + roads[k - 1].slice(-5).join('');
    return key == null ? null : a + ':' + key;
  });
}

const logit = (p) => Math.log(p / (1 - p));
function analyze(M, seq) {
  const nt = seq.replace(/T/g, ''), last = nt.slice(-1), keys = contexts(nt);
  const rows = AN.map((nm, i) => {
    if (nm === 'base') return { nm, i, p: P0B, n: 0, khoa: '' };
    const key = keys[i], c = key && M.ctr[key];
    if (!key) return null;
    const n = c ? c[0] : 0, s = c ? c[1] : 0;
    // luong bp: dem Banker; fl/rl: dem "dao chieu" roi quy ve Banker
    let p = (s + 0.5) / (n + 1);
    if (nm.slice(0, 2) !== 'bp') p = last === 'B' ? 1 - p : p;
    return { nm, i, key, p: clamp(p, 0.05, 0.95), n, khoa: key.split(':')[1] };
  }).filter(Boolean);
  let sw = 0, sp = 0, lw = 0, lp = 0;
  rows.forEach((r) => {
    const w = M.w[r.i]; sw += w; sp += w * r.p;
    if (r.nm !== 'base') { const q = w * r.n / (r.n + 5); lw += q; lp += q * r.p; } // rieng cac chuyen gia cau
  });
  const lean = lw > 0 ? lp / lw : P0B;
  const x = [1, logit(sp / sw), logit(lean)];
  const pBn = clamp(1 / (1 + Math.exp(-x.reduce((t, v, j) => t + v * M.cal[j], 0))), 0.05, 0.95);
  const side = Math.abs(lean - 0.5) > 1e-9 ? (lean > 0.5 ? 'B' : 'P') : 'B';
  return { nt, last, rows, pBn, lean, side, x };
}

function decideCode(M, A) { return { code: A.side, side: A.side, lot: false, tOnly: false, sideLot: A.side }; }

function learnHand(M, prefix, ch) {
  const A = analyze(M, prefix), sc = M.sc;
  M.hands++; sc.tn++;
  learnTie(M, prefix, ch);
  if (ch === 'T') { sc.tz++; sc.kpush++; return; }
  const y = ch === 'B' ? 1 : 0, p = clamp(A.pBn, 0.02, 0.98);
  sc.n++; sc.hit += A.side === ch ? 1 : 0; sc.bh += y;
  if (A.side === 'B') sc.dB++; else { sc.dP++; sc.dsum += y ? -1 : 1; }
  sc.ll -= Math.log(y ? p : 1 - p); sc.llB -= Math.log(y ? P0B : 1 - P0B);
  sc.br += (p - y) ** 2; sc.brB += (P0B - y) ** 2;
  M.cal = M.cal.map((w, j) => clamp(w + LR * (y - p) * A.x[j] - LR * 0.01 * (w - (j === 1 ? 1 : 0)), -3, 3));
  A.rows.forEach((r) => {
    M.w[r.i] *= Math.pow(y ? r.p : 1 - r.p, ETA);
    M.an[r.i].n++; if ((r.p >= 0.5 ? 1 : 0) === y) M.an[r.i].h++;
  });
  const sum = M.w.reduce((a, b) => a + b, 0);
  M.w = M.w.map((w) => (1 - SHARE) * w / sum + SHARE / AN.length);
  A.rows.forEach((r) => {
    if (!r.key) return;
    const c = M.ctr[r.key] || [0, 0];
    const t = r.nm.slice(0, 2) === 'bp' ? y : (ch !== A.last ? 1 : 0);
    M.ctr[r.key] = [c[0] * DECAYS[r.nm[3]] + 1, c[1] * DECAYS[r.nm[3]] + t];
  });
}

function align(old, cur) {
  const mo = Math.min(12, old.length);
  for (let j = 0; j <= old.length - mo; j++) if (cur.startsWith(old.slice(j))) return old.length - j;
  if (old.length >= 10) { const i = cur.lastIndexOf(old.slice(-10)); if (i >= 0) return i + 10; }
  return -1;
}
function learnTable(M, ban, seq) {
  const tail = M.tails[ban] || '', start = tail ? Math.max(0, align(tail, seq)) : 0;
  for (let i = start; i < seq.length; i++) learnHand(M, seq.slice(0, i), seq[i]);
  M.tails[ban] = seq.slice(-120);
  return seq.length - start;
}

function gateOf(M) {
  const s = M.sc, z = s.dP ? s.dsum / Math.sqrt(s.dP) : 0;
  return { z: +z.toFixed(2), open: s.dP >= 400 && z >= 2.6 };
}
function gapFromTie(s) { let g = 0; while (g < s.length && s[s.length - 1 - g] !== 'T') g++; return g; }

function predictNext(M, seq, _len, opt = {}) {
  const A = analyze(M, seq), side = A.side, gate = gateOf(M), gap = gapFromTie(seq);
  if (opt.lotQ) M.tie.lotQ = opt.lotQ;
  const est = tieEst(M, seq), pT = est.p, lot = !!opt.tieOn && tieLot(M, pT);
  const pSide = side === 'B' ? A.pBn : 1 - A.pBn, name = side === 'B' ? 'banker' : 'player';
  const tile = Math.round(pSide * 1000) / 10;
  const top = A.rows.filter((r) => r.nm !== 'base' && r.n > 0)
    .sort((a, b) => M.w[b.i] * Math.abs(b.p - 0.5) - M.w[a.i] * Math.abs(a.p - 0.5)).slice(0, 6);
  const agree = top.filter((r) => (r.p > 0.5 ? 'B' : 'P') === side).length;
  const why = top.slice(0, 3).map((r) => LABEL[r.nm] + ' [' + r.khoa + ']: nghiêng ' + (r.p > 0.5 ? 'Banker' : 'Player') + ' (' + Math.round(r.n) + ' mẫu)');
  if (!gate.open) why.push('Chưa có lợi thế thống kê: đây là gợi ý theo cầu, kết quả ván vẫn ngẫu nhiên.');
  if (lot) why.unshift('Lót Hòa: ước tính ' + (pT * 100).toFixed(1) + '% (nền 9.5%), đã ' + gap + ' ván chưa Hòa');
  const pB = (1 - pT) * A.pBn, pP = (1 - pT) * (1 - A.pBn);
  return {
    code: lot ? side + 'T' : side, name: lot ? name + ' tie' : name, tile, tile_ghi: 'xac suat uoc tinh phia chon thang (Hoa = hu)', dongthuan: top.length ? Math.round(agree / top.length * 100) : 50,
    chonXs: pSide, che_do: PICK_MODE, gate, gap, why, lot, tOnly: false, phia: side, nguon: 'context_hedge',
    muc: 'thap', tieR: 0.5, ngau_nhien: !gate.open, tinHieuHoa: lot, pT: +pT.toFixed(4), pP: +pP.toFixed(4), pB: +pB.toFixed(4),
    hoa: { du_kien: +pT.toFixed(4), nen: P0T, vuot_nen: +(pT / P0T).toFixed(3), nguong_lot: +(TIE_LIFT * P0T).toFixed(4), gap, t20: (seq.slice(-20).match(/T/g) || []).length, tin_hieu: lot, lot, t_only: false, phia_di_kem: null, ly_do_phia: null },
    analysts: top.map((r) => ({ nm: r.nm, ten: LABEL[r.nm], khoa: r.khoa, n: Math.round(r.n), huong: r.p > 0.5 ? 'B' : 'P', luc: +((r.p - 0.5) * M.w[r.i]).toFixed(4) })),
    tie_analysts: [],
  };
}
function judge(code, r) {
  if (code === 'CHO') return 'hoa';
  if (code === 'T') return r === 'T' ? 'win' : 'lose';
  if (code.length === 2) return r === 'T' || r === code[0] ? 'win' : 'lose';
  return r === 'T' ? 'hoa' : r === code ? 'win' : 'lose';
}
function scoreOf(M) {
  const s = M.sc, f = (v) => (s.n ? +(v / s.n).toFixed(4) : null);
  const z = s.n ? (s.hit - (s.dB * P0B + s.dP * (1 - P0B))) / Math.sqrt(s.n * 0.25) : 0;
  const edge = s.n ? (s.llB - s.ll) / s.n : 0;
  const none = { n: 0, hit: 0, acc: null };
  return {
    n: s.n, hands: M.hands, contexts: Object.keys(M.ctr).length, since: M.since,
    vsBanker: { gate: gateOf(M), gain: s.dsum, dP: s.dP, accBanker: f(s.bh), mode: PICK_MODE },
    acc: f(s.hit), accFree: f(s.hit), picksB: s.dB, picksP: s.dP, accBaseline: f(s.dB * P0B + s.dP * (1 - P0B)),
    push: s.kpush, cover: none, tieOnly: none, z: +z.toFixed(2), logLoss: f(s.ll), logLossBase: f(s.llB), edgeLL: +edge.toFixed(5), brier: f(s.br), brierBase: f(s.brB),
    analysts: AN.map((a, i) => ({ ten: LABEL[a], w: +M.w[i].toFixed(3), n: M.an[i].n, acc: M.an[i].n ? +(M.an[i].h / M.an[i].n).toFixed(4) : null, z: M.an[i].n ? +((M.an[i].h - M.an[i].n / 2) / Math.sqrt(M.an[i].n / 4)).toFixed(2) : 0 })),
    tie: { n: s.tn, rate: s.tn ? +(s.tz / s.tn).toFixed(4) : null, z: 0, logLoss: null, logLossBase: null, analysts: [], calls: M.tie.calls, hit: M.tie.hit }, calibration: [],
    verdict: s.n < 500 ? 'Đang thu thập dữ liệu (' + s.n + '/500 ván)' : (z > 2.58 && edge > 0 ? 'Có tín hiệu thống kê, cần kiểm chứng thêm.' : 'Chưa phát hiện lợi thế so với nền. Kết quả mỗi ván vẫn ngẫu nhiên.'),
  };
}
module.exports = { PICK_MODE, gateOf, newModel, cleanModel, learnTable, learnHand, predictNext, scoreOf, judge, align, analyze, decideCode, P0B, P0T, AN, TN, LABEL, TIE_LIFT };

/* ---------- DEM BAI (sanh co la bai): tinh chinh xac xac suat tu cac la CHUA ra cua hop 8 bo ---------- */
const NEN = { b: 0.458597, p: 0.446247, t: 0.095156 }; // hop day du
function xacSuat(c) { // c[v] = so la con lai co diem v (0..9)
  const n = c.reduce((a, v) => a + v, 0), out = { b: 0, p: 0, t: 0, s6: 0, lbc: 0, lbp: 0, tn: 0 };
  const rut = (w, f) => { const left = c.reduce((a, v) => a + v, 0); for (let v = 0; v < 10; v++) if (c[v] > 0) { const q = w * c[v] / left; c[v]--; f(v, q); c[v]++; } };
  const xong = (p, b, w, tn) => { // tn = co bai tu nhien 8/9
    out[b > p ? 'b' : p > b ? 'p' : 't'] += w;
    if (tn) out.tn += w;
    if (b === 6 && b > p) out.s6 += w; // diem 6 may man
    if (b !== p && (tn || Math.abs(b - p) >= 4)) out[b > p ? 'lbc' : 'lbp'] += w; // Long Bao
  };
  if (n < 20) return NEN;
  rut(1, (a, w1) => rut(w1, (x, w2) => rut(w2, (d, w3) => rut(w3, (e, w4) => {
    const p = (a + d) % 10, b = (x + e) % 10;
    if (p >= 8 || b >= 8) return xong(p, b, w4, true);
    if (p >= 6) return b <= 5 ? rut(w4, (k, w) => xong(p, (b + k) % 10, w)) : xong(p, b, w4);
    rut(w4, (k, w5) => {
      const p2 = (p + k) % 10;
      const rutCai = b <= 2 || (b === 3 && k !== 8) || (b === 4 && k >= 2 && k <= 7) || (b === 5 && k >= 4 && k <= 7) || (b === 6 && (k === 6 || k === 7));
      if (rutCai) rut(w5, (m, w) => xong(p2, (b + m) % 10, w)); else xong(p2, b, w5);
    });
  }))));
  return out;
}
const hopMoi = () => ({ c: [128, 32, 32, 32, 32, 32, 32, 32, 32, 32], van: 0, r: Array(13).fill(32), key: '', len: 0, kq: null, dung: 0, tong: 0 });
const HANG = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const hangLa = (s) => String(s).split('-').map((x) => HANG.indexOf((x.match(/^(10|[A2-9JQK])/) || [])[1])).filter((i) => i >= 0);
const phanTram = (x) => +(x * 100).toFixed(2);
let gocBai = null; // xac suat cua hop day du
const diemLa = (s) => String(s).split('-').map((x) => x.match(/^(10|[A2-9JQK])/)).filter(Boolean).map((m) => (m[1] === 'A' ? 1 : +m[1] >= 2 && +m[1] <= 9 ? +m[1] : 0));
// goi moi khi co bai da chia xong; len = so van trong chuoi ket qua, xao = co xao bai
function demBai(h, con, cai, len, xao) {
  if (!h || xao || len < h.len) h = Object.assign(hopMoi(), h && { dung: h.dung, tong: h.tong });
  h.len = len;
  const key = con + '|' + cai, P = diemLa(con), B = diemLa(cai);
  if (key === h.key || P.length < 2 || B.length < 2) return h;
  h.key = key;
  const tg = (a) => a.reduce((x, v) => x + v, 0) % 10, thang = tg(B) > tg(P) ? 'B' : tg(P) > tg(B) ? 'P' : 'T';
  if (h.kq && thang !== 'T') { h.tong++; h.dung += h.kq.nghieng === thang ? 1 : 0; } // cham diem du doan van nay
  for (const v of [...P, ...B]) if (h.c[v] > 0) h.c[v]--;
  h.van++;
  for (const i of [...hangLa(con), ...hangLa(cai)]) if (h.r[i] > 0) h.r[i]--;
  const x = xacSuat([...h.c]);
  // du doan chinh: Hoa khi xac suat Hoa tang ro (>= 4% so voi hop moi), con lai theo cua tang len nhieu hon
  const chinh = x.t / NEN.t >= 1.04 ? 'T' : x.b - NEN.b >= x.p - NEN.p ? 'B' : 'P';
  const tile = chinh === 'T' ? x.t : (chinh === 'B' ? x.b : x.p) / (x.b + x.p);
  const N = h.r.reduce((a, v) => a + v, 0), doi = N > 1 ? h.r.reduce((a, v) => a + v * (v - 1), 0) / (N * (N - 1)) : 0;
  if (!gocBai) gocBai = xacSuat([128, 32, 32, 32, 32, 32, 32, 32, 32, 32]);
  const muc = (ten, tra, v, goc) => ({ ten, tra, pt: phanTram(v), doi: phanTram(v / goc - 1) });
  h.kq = { chinh, tile: Math.round(tile * 100), cai: phanTram(x.b), con: phanTram(x.p), hoa: phanTram(x.t), la: 416 - N, van: h.van,
    phu: [muc('Con đôi', '1:11', doi, 13 * 32 * 31 / (416 * 415)), muc('Cái đôi', '1:11', doi, 13 * 32 * 31 / (416 * 415)),
      muc('Điểm 6 may mắn', '1:12/20', x.s6, gocBai.s6), muc('Con Long Bảo', '', x.lbp, gocBai.lbp), muc('Cái Long Bảo', '', x.lbc, gocBai.lbc), muc('Bài 8/9', '', x.tn, gocBai.tn)] };
  return h;
}
module.exports.demBai = demBai;
module.exports.xacSuat = xacSuat;

/* ---------- TONG HOP: nhieu cach phan tich cung bo phieu, cach nao gan day dung thi tu tang tieng noi.
 * % = muc DONG THUAN (theo trong so), khong phai xac suat thang. Tinh lai tu chuoi nen khong can sua tay. */
const doi = (c) => (c === 'B' ? 'P' : 'B');
function phieu(s) { // s: chuoi B/P (bo Hoa); moi cach tra 'B' | 'P' | null
  const n = s.length, last = s[n - 1];
  if (!n) return [];
  const ngucanh = (k) => { let b = 0, p = 0; const key = s.slice(-k);
    for (let i = s.indexOf(key); i >= 0 && i + k < n; i = s.indexOf(key, i + 1)) s[i + k] === 'B' ? b++ : p++;
    return b === p ? null : b > p ? 'B' : 'P'; };
  const nhieu = (k) => { const a = s.slice(-k), d = a.split('B').length - 1 - (a.length / 2); return d > 0 ? 'B' : d < 0 ? 'P' : null; };
  const bet = s.match(/(B+|P+)$/)[0].length, truoc = (s.slice(0, -bet).match(/(B+|P+)$/) || [''])[0].length;
  return [last, doi(last), n > 3 ? (bet >= 2 ? doi(last) : last) : null, truoc ? (bet < truoc ? last : doi(last)) : null,
    ngucanh(2), ngucanh(3), ngucanh(4), nhieu(8), nhieu(24)];
}
function tongHop(chuoi, bai, dai) { // dai: trong so hoc dai han cho 9 cach // bai: { phia: 'B'|'P', dung, n } (sanh co la bai)
  const s = String(chuoi).replace(/[^BP]/g, '').slice(-120);
  const w = dai ? dai.slice() : Array(9).fill(1);
  let truoc = null, kq = null;
  for (let t = 1; t <= s.length; t++) { // chay lai tu dau hop nen ket qua nhat quan qua tung van
    const v = phieu(s.slice(0, t));
    let b = 0, p = 0;
    v.forEach((x, i) => { if (x === 'B') b += w[i]; else if (x === 'P') p += w[i]; });
    if (t === s.length && bai) { const wb = Math.exp((2 * bai.dung - bai.n) * 0.12); if (bai.phia === 'B') b += wb; else p += wb; }
    const tl = b + p ? b / (b + p) : 0.5;
    // on dinh: chi doi cua khi phe ben kia hon ro (chenh qua 6%)
    let phia = truoc && Math.abs(tl - 0.5) < 0.03 ? truoc : tl !== 0.5 ? (tl > 0.5 ? 'B' : 'P') : s[t - 1];
    truoc = phia;
    if (t === s.length) {
      const y = v.filter(Boolean).concat(bai ? [bai.phia] : []);
      kq = { phia, tile: Math.round((phia === 'B' ? tl : 1 - tl) * 100), cung: y.filter((x) => x === phia).length, tong: y.length };
    } else v.forEach((x, i) => { if (x) w[i] = Math.max(0.2, Math.min(5, w[i] ** 0.97 * (x === s[t] ? 1.18 : 0.85))); });
  }
  return kq;
}
module.exports.tongHop = tongHop;

/* ========== THONG KE + KIEM DINH LICH SU (khong random, khong bia so) ==========
 * Chi tinh tu ket qua B/P/T that. Thieu du lieu thi tra null kem ly do, khong dien so mac dinh. */
const LY_THUYET = { B: 0.458597, P: 0.446247, T: 0.095156 };
const tl = (a, n) => (n ? +(a / n * 100).toFixed(1) : null);
const dem = (s) => ({ n: s.length, B: s.split('B').length - 1, P: s.split('P').length - 1, T: s.split('T').length - 1 });
function khoangTin(dung, n) { // khoang tin cay Wilson 95%
  if (!n) return null;
  const p = dung / n, z = 1.96, m = (p + z * z / (2 * n)) / (1 + z * z / n), r = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / (1 + z * z / n);
  return [+((m - r) * 100).toFixed(1), +((m + r) * 100).toFixed(1)];
}
const ketLuan = (dung, n) => { const k = khoangTin(dung, n); return { dung, n, tile: tl(dung, n), khoang95: k,
  ketluan: n < 30 ? 'chưa đủ mẫu để kết luận' : k[0] > 50 ? 'cao hơn 50% trên mẫu này' : k[1] < 50 ? 'thấp hơn 50% trên mẫu này' : 'không khác 50% một cách đáng kể' }; };
function thongKeLichSu(chuoi) {
  const s = String(chuoi), loi = s.replace(/[BPT]/g, '').length;
  if (!s || loi) return { hopLe: false, lyDo: !s ? 'chưa có dữ liệu' : loi + ' ký tự không hợp lệ' };
  const d = dem(s), nt = s.replace(/T/g, ''), bet = nt.match(/B+|P+/g) || [];
  const chuyen = {}; for (const a of 'BPT') { const x = { B: 0, P: 0, T: 0 }; for (let i = 1; i < s.length; i++) if (s[i - 1] === a) x[s[i]]++; chuyen[a] = x; }
  const doDai = {}; for (const r of bet) { const k = r[0] + (r.length >= 6 ? '6+' : r.length); doDai[k] = (doDai[k] || 0) + 1; }
  const cuaSo = [10, 20, 50, s.length].filter((k, i, a) => k <= s.length && a.indexOf(k) === i).map((k) => { const c = dem(s.slice(-k)); return { van: k, B: tl(c.B, k), P: tl(c.P, k), T: tl(c.T, k) }; });
  const mau = [];
  if (/(BP){3}$|(PB){3}$/.test(nt)) mau.push('cầu 1-1');
  if (/(BBPP){2}$|(PPBB){2}$/.test(nt)) mau.push('cầu 2-2');
  if (bet.length && bet[bet.length - 1].length >= 4) mau.push('bệt ' + bet[bet.length - 1].length + ' ' + (bet[bet.length - 1][0] === 'B' ? 'Cái' : 'Con'));
  // do lech so voi ly thuyet (chi-binh phuong, 2 bac tu do; 5.99 = nguong 5%)
  const chi = Object.keys(LY_THUYET).reduce((a, k) => a + (d[k] - d.n * LY_THUYET[k]) ** 2 / (d.n * LY_THUYET[k]), 0);
  const nua = Math.floor(s.length / 2), a = dem(s.slice(0, nua)), b = dem(s.slice(nua));
  const batThuong = [];
  if (d.n >= 30 && chi > 5.99) batThuong.push('tỉ lệ B/P/T lệch đáng kể so với lý thuyết');
  const dai = Math.max(0, ...bet.map((r) => r.length)); if (dai >= 9) batThuong.push('có chuỗi bệt ' + dai + ' tay');
  return { hopLe: true, tong: d, tile: { B: tl(d.B, d.n), P: tl(d.P, d.n), T: tl(d.T, d.n) }, betDaiNhat: dai, phanBoBet: doDai, chuyenDoi: chuyen, cuaSo, mau,
    onDinh: d.n < 30 ? { danhGia: 'chưa đủ mẫu' } : { chiBinhPhuong: +chi.toFixed(2), lechNuaDauCuoiB: +((b.B / b.n - a.B / a.n) * 100).toFixed(1), danhGia: chi > 5.99 ? 'lệch so với lý thuyết' : 'trong mức dao động bình thường' }, batThuong };
}
// chay lai tung van CHI bang du lieu truoc do, doi chieu voi 2 cach ngay tho
function kiemDinh(chuoi) {
  const s = String(chuoi).replace(/[^BP]/g, ''); let e = 0, c = 0, n = 0;
  for (let t = 6; t < s.length; t++) { const k = tongHop(s.slice(0, t)); if (!k) continue; n++; e += k.phia === s[t] ? 1 : 0; c += s[t - 1] === s[t] ? 1 : 0; }
  return { thuatToan: ketLuan(e, n), theoVanTruoc: ketLuan(c, n) };
}
const GIOI_HAN = ['Mỗi ván baccarat gần như độc lập: lịch sử không cho biết chắc ván sau.', 'Một hộp bài là mẫu nhỏ, khoảng tin cậy rộng.', '% trên dự đoán là mức đồng thuận, không phải xác suất thắng.', 'Dữ liệu chỉ đúng bằng nguồn API cung cấp.'];
Object.assign(module.exports, { thongKeLichSu, kiemDinh, ketLuan, GIOI_HAN });

/* ---------- KEO PHU THUC TE: chi tinh tu la bai that cua tung ben ---------- */
function suKien(con, cai) {
  const hp = hangLa(con), hb = hangLa(cai);
  if (hp.length < 2 || hb.length < 2) return null; // thieu la: khong tinh
  const diem = (a) => a.reduce((x, i) => x + (i < 9 ? i + 1 : 0), 0) % 10;
  const p = diem(hp), b = diem(hb), tn = (a) => a.length === 2 && diem(a) >= 8;
  const lb = (thang, thua, a) => thang > thua && (tn(a) || (!tn(hp) && !tn(hb) && thang - thua >= 4));
  return { p, b, kq: p > b ? 'P' : b > p ? 'B' : 'T', doiCon: hp[0] === hp[1], doiCai: hb[0] === hb[1],
    diem6: b === 6 && b > p, longBaoCon: lb(p, b, hp), longBaoCai: lb(b, p, hb), tuNhien: tn(hp) || tn(hb) };
}
module.exports.suKien = suKien;

/* ---------- TRI NHO DAI HAN (moi ban 1 so diem, server luu vao database) ----------
 * Chi doi khi du mau, moi lan rat it, va chi AP DUNG khi ban da chinh khong kem ban goc tren du lieu that. */
const TEN_CACH = ['theo ván trước', 'bẻ ván trước', 'bẻ bệt', 'nhịp bệt trước', 'mẫu 2 tay', 'mẫu 3 tay', 'mẫu 4 tay', 'nghiêng 8 tay', 'nghiêng 24 tay'];
const MIN_MAU = 200; // so van toi thieu truoc khi dam chinh
const soMoi = () => ({ n: 0, d: Array(9).fill(0), m: Array(9).fill(0), moi: 0, goc: 0, tu: Date.now() });
function trongSoDai(so) { // ti le bi keo manh ve 50%, trong so gioi han 0.6..1.4
  if (!so || !Array.isArray(so.m)) return null;
  return so.m.map((m, i) => (m < MIN_MAU ? 1 : Math.max(0.6, Math.min(1.4, 1 + ((so.d[i] + 100) / (m + 200) - 0.5) * 4))));
}
const dungChinh = (so) => !!so && so.n >= MIN_MAU && so.moi >= so.goc;
function hocDaiHan(so, truoc, kq) { // truoc: chuoi truoc van do; kq: 'B' | 'P' (Hoa bo qua)
  const s = String(truoc).replace(/[^BP]/g, '');
  if ((kq !== 'B' && kq !== 'P') || s.length < 6) return so;
  so = so && Array.isArray(so.m) && so.m.length === 9 ? so : soMoi();
  // cham 2 ban TRUOC khi cap nhat so, de khong nhin truoc ket qua
  const goc = tongHop(s).phia, moi = tongHop(s, null, trongSoDai(so)).phia, giu = 0.999; // nho chung ~1000 van
  so.n = so.n + 1; so.goc = so.goc * giu + (goc === kq ? 1 : 0); so.moi = so.moi * giu + (moi === kq ? 1 : 0);
  phieu(s).forEach((x, i) => { if (x) { so.m[i] = so.m[i] * giu + 1; so.d[i] = so.d[i] * giu + (x === kq ? 1 : 0); } });
  return so;
}
function baoCaoDai(so) {
  if (!so) return { van: 0, dangApDung: false, cach: [] };
  const w = trongSoDai(so), tong = (1 - Math.pow(0.999, so.n)) / 0.001;
  return { van: so.n, tu: so.tu, can: MIN_MAU, dangApDung: dungChinh(so), banGoc: tl(so.goc, tong), banChinh: tl(so.moi, tong),
    cach: TEN_CACH.map((ten, i) => ({ ten, tile: tl(so.d[i], so.m[i]), trongSo: +w[i].toFixed(2) })) };
}
Object.assign(module.exports, { hocDaiHan, trongSoDai, dungChinh, baoCaoDai });
