'use strict';
/* BCR-Core v12 "Consensus": tron nhieu chuyen gia chuoi Markov (3 luong x nhieu bac)
 * bang trong so nhan (Hedge + fixed-share). Luon ra P hoac B: khong CHO, khong bo van.
 * tile = TY LE DONG THUAN co trong so cua cac chuyen gia (50-100), KHONG phai xac suat thang. */
const P0B = 0.5068, P0T = 0.0952, TIE_LIFT = 1.3;
const ETA = 0.6, SHARE = 0.005, LR = 0.02;
const AN = [];
const STREAMS = { bp: [8, 'Mẫu B/P'], fl: [8, 'Nhịp đảo'], rl: [4, 'Hình cầu'], rd: [3, 'Road phụ'], hz: [2, 'Độ dài bệt'], fq: [3, 'Tần suất gần'], lc: [4, 'Cầu riêng bàn'] };
const DECAYS = { f: 0.95, s: 0.999 };   // f: bam cau moi, s: nho lau
const TN = [];
const LABEL = {};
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
const newTie = () => ({ ctr: {}, q: [], calls: 0, hit: 0, lotQ: 0.88, br: {}, wn: 0, wh: 0 });
function tieKeys(seq) {
  const g = gapFromTie(seq);
  const gb = g < 3 ? g : g < 5 ? 3 : g < 8 ? 5 : g < 12 ? 8 : g < 18 ? 12 : 18;
  return ['a:' + seq.slice(-1), 'b:' + seq.replace(/T/g, '').slice(-4), 'g:' + gb, 'n:' + Math.min(4, (seq.slice(-20).match(/T/g) || []).length), 's:' + seq.slice(-3)];
}
// nen Hoa tu hoc tu du lieu; moi boi canh duoc tin theo diem Brier gan day cua chinh no
function tieEst(M, seq) {
  const base = (M.sc.tz + 100 * P0T) / (M.sc.tn + 100);
  const parts = tieKeys(seq).map((k) => { const c = M.tie.ctr[k] || [0, 0]; return { k, n: c[0], p: (c[1] + TIE_K * base) / (c[0] + TIE_K) }; });
  let w = 0, p = 0;
  parts.forEach((x) => { const v = Math.exp(-40 * ((M.tie.br[x.k[0]] || 0.086) - 0.086)) * (0.2 + x.n / (x.n + TIE_K)); w += v; p += v * x.p; });
  return { parts, p: p / w, base };
}
// lot Hoa khi uoc tinh cao hon nen VA thuoc nhom cao nhat trong 500 van gan day
function tieLot(M, p) {
  const q = M.tie.q;
  if (q.length < TIE_WARM || p <= (M.sc.tz + 100 * P0T) / (M.sc.tn + 100)) return false;
  const s = [...q].sort((a, b) => a - b);
  return p > s[Math.floor(clamp(M.tie.lotQ, 0, 0.99) * s.length)];
}
function learnTie(M, prefix, ch) {
  const est = tieEst(M, prefix), T = ch === 'T' ? 1 : 0;
  if (tieLot(M, est.p)) {
    M.tie.calls++; M.tie.hit += T; M.tie.wn++; M.tie.wh += T;
    // tu chinh nguong: cu 50 lan lot, trung kem nen thi siet, tot hon thi noi
    if (M.tie.wn >= 50) { M.tie.lotQ = clamp(M.tie.lotQ + (M.tie.wh / M.tie.wn <= est.base ? 0.02 : -0.01), 0.8, 0.96); M.tie.wn = 0; M.tie.wh = 0; }
  }
  for (const x of est.parts) M.tie.br[x.k[0]] = 0.995 * (M.tie.br[x.k[0]] || 0.086) + 0.005 * (x.p - T) ** 2;
  M.tie.q.push(+est.p.toFixed(5));
  if (M.tie.q.length > 500) M.tie.q.shift();
  for (const { k } of est.parts) { const c = M.tie.ctr[k] || [0, 0]; M.tie.ctr[k] = [c[0] + 1, c[1] + T]; }
}

function newModel() {
  const sc = {}; SC.forEach((k) => { sc[k] = 0; });
  return { ver: 12, ctr: {}, w: AN.map(() => 1 / AN.length), an: AN.map(() => ({ n: 0, h: 0, e: 0.5 })), cal: [0, 1, 0], sc, tails: {}, hands: 0, since: Date.now(), tie: newTie() };
}
function cleanModel(raw) {
  const M = newModel();
  if (!raw || typeof raw !== 'object') return M;
  // du lieu engine cu: chi giu tails de khong hoc trung
  for (const [b, t] of Object.entries(raw.tails || {}).slice(0, 200))
    if (/^[A-Z0-9_-]{1,12}$/.test(b) && /^[BPT]{0,120}$/.test(t)) M.tails[b] = t;
  if (raw.ver !== 11 && raw.ver !== 12) return M;
  const rt = raw.tie || {};
  for (const [k, c] of Object.entries(rt.ctr || {}).slice(0, 200))
    if (/^[gnsab]:[BPT0-9]{0,4}$/.test(k) && Array.isArray(c)) M.tie.ctr[k] = [Math.max(0, num(c[0])), Math.max(0, num(c[1]))];
  if (Array.isArray(rt.q)) M.tie.q = rt.q.slice(-500).map(num);
  M.tie.calls = num(rt.calls); M.tie.hit = num(rt.hit); M.tie.lotQ = clamp(num(rt.lotQ) || 0.88, 0.8, 0.96);
  M.tie.wn = num(rt.wn); M.tie.wh = num(rt.wh);
  for (const k of ['a', 'b', 'g', 'n', 's']) if (rt.br && Number.isFinite(rt.br[k])) M.tie.br[k] = clamp(rt.br[k], 0, 1);
  for (const [k, c] of Object.entries(raw.ctr || {}).slice(0, 20000))
    if (/^(bp|fl|rl|rd|hz|fq)\d[fs]:[BPR0-9\-.]{1,30}$/.test(k) && Array.isArray(c)) M.ctr[k] = [Math.max(0, num(c[0])), Math.max(0, num(c[1]))];
  if (Array.isArray(raw.w) && raw.w.length === AN.length) M.w = raw.w.map((x) => clamp(num(x), 1e-6, 1));
  if (Array.isArray(raw.an) && raw.an.length === AN.length) M.an = raw.an.map((a) => ({ n: num(a && a.n), h: num(a && a.h), e: a && Number.isFinite(+a.e) ? clamp(+a.e, 0, 1) : 0.5 }));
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
    const type = a.slice(0, 2), k = +a[2];
    let key = null;
    if (type === 'bp') key = L >= k ? nt.slice(-k) : null;
    else if (type === 'fl') key = fl.length >= k ? fl.slice(-k).join('') : null;
    else if (type === 'rl') key = runs.length >= k ? runs.slice(-k).map((r) => Math.min(r, 6)).join('.') : null;
    else if (type === 'hz') key = runs.length >= k ? runs.slice(-k).map((r) => Math.min(r, 9)).join('.') : null;
    else if (type === 'fq') { const w = [8, 16, 32][k - 1]; key = L >= w ? String(Math.round((nt.slice(-w).split('B').length - 1) / w * 8)) : null; }
    else if (type === 'lc') key = null;
    else if (L && runs.length > k) key = peek(runs, k, true) + peek(runs, k, false) + roads[k - 1].slice(-5).join('');
    return key == null ? null : a + ':' + key;
  });
}

// chuyen gia rieng cua ban: trong chinh chuoi nay, sau mau k cuoi thuong ra gi
function local(nt, k) {
  if (nt.length <= k) return null;
  const pat = nt.slice(-k);
  let n = 0, b = 0;
  for (let i = 0; i + k < nt.length; i++) if (nt.substr(i, k) === pat) { const w = Math.pow(0.97, nt.length - k - 1 - i); n += w; if (nt[i + k] === 'B') b += w; }
  return n ? { p: (b + 0.5) / (n + 1), n, khoa: pat } : null;
}
function analyze(M, seq) {
  const nt = seq.replace(/T/g, ''), last = nt.slice(-1), keys = contexts(nt);
  const rows = AN.map((nm, i) => {
    const type = nm.slice(0, 2);
    let r;
    if (type === 'lc') r = local(nt, +nm[2]);
    else {
      const key = keys[i], c = key && M.ctr[key];
      if (!c || !c[0]) return null;
      let p = (c[1] + 0.5) / (c[0] + 1);
      if (type === 'fl' || type === 'rl' || type === 'rd' || type === 'hz') p = last === 'B' ? 1 - p : p;
      r = { p, n: c[0], khoa: key.split(':')[1], key };
    }
    if (!r) return type === 'lc' ? null : null;
    // trong so = hedge x do tin theo so mau x phong do gan day
    const v = M.w[i] * (r.n / (r.n + 6)) * Math.exp(8 * (M.an[i].e - 0.5));
    return Object.assign(r, { nm, i, p: clamp(r.p, 0.05, 0.95), v });
  }).filter(Boolean);
  let vb = 0, vp = 0, sw = 0, sp = 0;
  rows.forEach((r) => {
    sw += r.v; sp += r.v * r.p;
    const phieu = r.v * Math.min(1, Math.abs(r.p - 0.5) * 8);  // chuyen gia luong lu gop it phieu
    if (r.p > 0.5) vb += phieu; else if (r.p < 0.5) vp += phieu;
  });
  const lean = sw > 0 ? sp / sw : 0.5;
  let side;
  if (vb !== vp) side = vb > vp ? 'B' : 'P';
  else if (lean !== 0.5) side = lean > 0.5 ? 'B' : 'P';
  else {  // hoa phieu: xet tan suat cua chinh ban, roi den van cuoi
    const d = nt.split('B').length - nt.split('P').length;
    side = d ? (d > 0 ? 'B' : 'P') : (last || 'PB'[seq.length & 1]);
  }
  const agree = vb + vp > 0 ? (side === 'B' ? vb : vp) / (vb + vp) : 0.5;
  // phan tao khoa cho chuyen gia chua co mau
  const moi = AN.map((nm, i) => ({ nm, i, key: keys[i] })).filter((r) => r.key && !M.ctr[r.key]);
  return { nt, last, rows, moi, pBn: clamp(lean, 0.05, 0.95), lean, side, agree: Math.max(0.5, agree) };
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
  A.rows.forEach((r) => {
    M.w[r.i] *= Math.pow(y ? r.p : 1 - r.p, ETA);
    const a = M.an[r.i], ok = (r.p >= 0.5 ? 1 : 0) === y ? 1 : 0;
    a.n++; a.h += ok; a.e = 0.97 * a.e + 0.03 * ok;
  });
  const sum = M.w.reduce((a, b) => a + b, 0);
  M.w = M.w.map((w) => (1 - SHARE) * w / sum + SHARE / AN.length);
  A.rows.concat(A.moi).forEach((r) => {
    if (!r.key) return;
    const c = M.ctr[r.key] || [0, 0], type = r.nm.slice(0, 2);
    const t = type === 'bp' || type === 'fq' ? y : (ch !== A.last ? 1 : 0);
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
  const est = tieEst(M, seq), pT = est.p, lot = !!opt.tieOn && tieLot(M, pT);
  const pSide = A.agree, name = side === 'B' ? 'banker' : 'player';
  const tile = Math.round(pSide * 1000) / 10;
  const top = A.rows.slice().sort((a, b) => b.v * Math.abs(b.p - 0.5) - a.v * Math.abs(a.p - 0.5)).slice(0, 6);
  const why = top.slice(0, 3).map((r) => LABEL[r.nm] + ' [' + r.khoa + ']: nghiêng ' + (r.p > 0.5 ? 'Banker' : 'Player') + ' (' + Math.round(r.n) + ' mẫu)');
  if (!gate.open) why.push('Chưa có lợi thế thống kê: đây là gợi ý theo cầu, kết quả ván vẫn ngẫu nhiên.');
  if (lot) why.unshift('Lót Hòa: ước tính ' + (pT * 100).toFixed(1) + '% (nền 9.5%), đã ' + gap + ' ván chưa Hòa');
  const pB = (1 - pT) * A.pBn, pP = (1 - pT) * (1 - A.pBn);
  return {
    code: lot ? side + 'T' : side, name: lot ? name + ' tie' : name, tile, tile_ghi: 'ty le dong thuan giua cac chuyen gia, khong phai xac suat thang', dongthuan: Math.round(A.agree * 100),
    chonXs: pSide, che_do: PICK_MODE, gate, gap, why, lot, tOnly: false, phia: side, nguon: 'consensus_v12',
    muc: 'thap', tieR: 0.5, ngau_nhien: !gate.open, tinHieuHoa: lot, pT: +pT.toFixed(4), pP: +pP.toFixed(4), pB: +pB.toFixed(4),
    hoa: { du_kien: +pT.toFixed(4), nen: P0T, vuot_nen: +(pT / P0T).toFixed(3), nguong_lot: +(TIE_LIFT * P0T).toFixed(4), gap, t20: (seq.slice(-20).match(/T/g) || []).length, tin_hieu: lot, lot, t_only: false, phia_di_kem: null, ly_do_phia: null },
    analysts: top.map((r) => ({ nm: r.nm, ten: LABEL[r.nm], khoa: r.khoa, n: Math.round(r.n), huong: r.p > 0.5 ? 'B' : 'P', luc: +((r.p - 0.5) * r.v).toFixed(4) })),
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
