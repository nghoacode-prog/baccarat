'use strict';
/* BCR-Core v7 - bo may phan tich P/B/T.
 *
 * VANH KHONG DOI so voi v6: danh chung Bayesian co cong tac bang chung (EGBE),
 * 10 nha phan tich P/B + 4 nha phan tich Hoa, z-gate, quen dan, cham diem prequential.
 *
 * VAN MOI cua v7 - 3 LUAU HOA (Tie) theo dung y nguoi choi:
 *
 *  0. HOA LA GI: hai tay (Player va Banker) ket thuc CUNG MOT TONG DIEM cuoi cung (6-6, 7-7...).
 *     Voi 8 bo bai: P(Banker) = 50.68%, P(Player) = 49.32%, P(Hoa) = 9.52% (tinh tren moi van,
 *     khong tinh tren chi so "khong hoa"). Hoa GAN NHU DOC LAP giua cac van khi ta chi thay chuoi
 *     B/P/T => "nhieu van chua ra Hoa" KHONG phai ly do de bao Hoa (cấm gambler's fallacy),
 *     va Hoa HIEM KHI VE LIEN TIEP => khong bao gio lot Hoa ngay sau mot van Hoa.
 *
 *  1. LUAU COMBO (PT / BT): phan tich du doan mot phia (vi du Player) nhung bang chung Hoa cung
 *     co tin hieu (pT vuot nen toi thieu TIE_LIFT lan va co phieu 'T' qua z-gate) => bao ke
 *     Player+Hoa (PT). THANG khi ra Hoa HOAC phia di kem thang; CHI THUA khi phia con lai thang.
 *     Tile hien thi cho ke combo = pT + (1 - pT) * pSide  (xac suat thang thuc cua keo).
 *
 *  2. LUAU T DOC LAP: khi pT LA KHA NANG CAO NHAT trong 3 ket qua (pT > pP VA pT > pB,
 *     theo dung dinh nghia "tie ti le cao hon player + banker") => bao ke T doc lap.
 *     THANG chi khi ra Hoa; ra Banker hay Player deu la THUA. Truong hop nay cuc hiem,
 *       phai co bang chung Hoa rat manh moi xay ra.
 *
 *  3. LUAU PHIA THUAN (P hoac B): khi KHONG co bang chứng Hoa đu manh => bao phia thuan.
 *     Van nay neu ra Hoa thi tinh la HU (push): khong thang khong thua, KHONG cong vao so van
 *     do chinh xac. Day la luat chan that cua bacarat (cuoc phia thuan ra Hoa duoc hoan tien).
 *     Nho vay ty le chinh xac duoc do DUNG NGHIA: nen Banker thuan = 50.68% > 50%,
 *     khong con bi 9.52% van Hoa keo xuong 45-49% nua.
 *
 *  4. TILE HIEN THI LUON >= 50.68%:
 *     - Phia thuan (gate mo, co bang chung): tile = do tin cay da do thuc te, khong hien duoi 50%.
 *     - Phia thuan (gate dong, chua co bang chung): mac dinh Banker, tile = nen that 50.68%,
 *       va bao ro "ngau_nhien: true" - van nay khong co tin hieu, chi theo nen toan hoc.
 *     - Combo PT/BT: tile = pT + (1-pT)*pSide >= 50.68% + mot phan cua 9.52%.
 *     - T doc lap: tile = pT > 50% theo dinh nghia cua luau 2.
 *     Trung thuc: khong bao gio dung Math.random() de "du doan"; dau ra la ham xac dinh cua du lieu.
 *
 * Cac cau truc phu (feature keys, hinh dang model, judge/align/learnTable/gateOf/scoreOf,
 * module.exports) GIU NGUYEN de tuong thich voi phan con lai cua du an va du lieu da luu.
 */
const P0B = 0.5068;   // P(Banker | khong hoa), 8 bo bai
const P0T = 0.0952;   // P(Hoa)
const MIN_N = 20;     // so mau hieu dung toi thieu truoc khi ngu canh duoc noi
const A_DECAY = 0.9985;  // he so quen dan moi van (nua doi ~ 460 van)
const Z_MIN = 1.0;    // ngoai nguong nhieu: |z| <= Z_MIN thi ngu canh im lang
const Z_CAP = 4.0;    // tran dong gop cua mot ngu canh
const C_VOTE = 0.10;  // log-odds moi don vi z vuot nguong (nha phan tich P/B)
const C_VOTE_T = 0.5; // cuong do phieu cua nha phan tich Hoa
const TIE_LIFT = 1.30; // Hoa chi duoc lot khi pT >= 130% nen (~12.4%) VA co phieu bau 'T' qua z-gate
const EMA = 0.02;     // toc do cap nhat do tin cay cua tung nha phan tich
const W0 = 0.5;       // do tin cay khoi tao
const GATE_N = 400, GATE_Z = 2.6;
const T_COVER_GAP = 2;    // Hoa hiem khi ve lien tuc: khong lot khi gan lan Hoa truoc < 2 van
const T_COVER_SEQ = 12;   // can it nhat 12 van du lieu trong shoe truoc khi lot
const T_RING_MIN = 30;    // it nhat 30 mau pT gan day de tinh muc tuong doi cua pT
// PICK_MODE ('free' | 'banker') nen duoc dat tu ben ngoai (globalThis.PICK_MODE); thieu thi mac dinh 'free'
var PICK_MODE = (typeof globalThis !== 'undefined' && typeof globalThis.PICK_MODE === 'string' && globalThis.PICK_MODE) || 'free';
function pickMode() { return (typeof globalThis !== 'undefined' && typeof globalThis.PICK_MODE === 'string' && globalThis.PICK_MODE) || PICK_MODE; }
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const squash = (z) => 1 / (1 + Math.exp(-clamp(z, -12, 12)));
const stretch = (p) => { p = clamp(p, 1e-6, 1 - 1e-6); return Math.log(p / (1 - p)); };

const CN = ['flip3', 'flip5', 'flip7', 'run', 'chop', 'road', 'tgap', 'phase']; // dang "giu hay dao chieu"
const LN = ['imb', 'lvl3'];                                                     // dang "Banker hay Player"
const AN = CN.concat(LN);
const TN = ['gap', 't20', 'pos', 'last2'];
const LABEL = {
  flip3: 'Nhịp đảo 3 ván', flip5: 'Nhịp đảo 5 ván', flip7: 'Nhịp đảo 7 ván', run: 'Độ dài cầu hiện tại / trước',
  chop: 'Mức nhảy 8 ván', road: 'Road dẫn xuất (Big Eye, Small, Cockroach)', tgap: 'Khoảng cách từ lần Hòa', phase: 'Vị trí trong shoe',
  imb: 'Lệch B-P trong shoe', lvl3: '3 ván gần nhất',
  gap: 'Khoảng cách từ lần Hòa trước', t20: 'Số Hòa trong 20 ván', pos: 'Vị trí trong shoe', last2: '2 ván gần nhất',
};

/* ---------- mo hinh ---------- */
function newModel() {
  return {
    ctr: {}, w: AN.map(() => W0), v: TN.map(() => W0),
    an: AN.map(() => ({ n: 0, h: 0 })), tn: TN.map(() => ({ n: 0, h: 0 })),
    // sc.n/hit...: SHADOW free pick - do gate + z, dung nguyen logic v6 (de tuong thich du lieu cu).
    // sc.k*: keo THUC SU phat ra theo 3 luat Hoa: kn/khit (do chinh xac hien cho nguoi choi),
    //        kpush (phia thuan gap Hoa = hu), kcov/kcovHit (ke combo PT/BT), kT/kTHit (ke T doc lap).
    sc: { n: 0, hit: 0, bh: 0, dsum: 0, dB: 0, dP: 0, ll: 0, llB: 0, br: 0, brB: 0, tn: 0, tz: 0, tll: 0, tllB: 0, kn: 0, khit: 0, kpush: 0, kcov: 0, kcovHit: 0, kT: 0, kTHit: 0, cal: Array.from({ length: 11 }, () => ({ n: 0, b: 0 })) },
    tails: {}, first: [0, 0], ring: [], hands: 0, since: Date.now(),
  };
}
const fin = (x, d) => (Number.isFinite(+x) ? +x : d);
// Doc lai mo hinh tu du lieu khong tin cay (file backup / DB): chi nhan dung hinh dang, con lai bo.
function cleanModel(raw) {
  const M = newModel();
  if (!raw || typeof raw !== 'object') return M;
  if (raw.ctr && typeof raw.ctr === 'object') {
    let k = 0;
    for (const key of Object.keys(raw.ctr)) {
      const c = raw.ctr[key];
      if (++k > 20000) break;
      if (!/^[a-z0-9:]{1,8}\|[A-Za-z0-9\/,\-]{1,40}$/.test(key) || !Array.isArray(c)) continue;
      const n = Math.max(0, Math.floor(fin(c[0], 0))), s = Math.max(0, Math.floor(fin(c[1], 0)));
      if (s <= n) M.ctr[key] = [n, s, 0]; // bo trang thai quen dan, hoc lai tu dau tren du lieu moi
    }
  }
  if (Array.isArray(raw.w) && raw.w.length === AN.length) M.w = raw.w.map((x) => clamp(fin(x, W0), 0, 1));
  if (Array.isArray(raw.v) && raw.v.length === TN.length) M.v = raw.v.map((x) => clamp(fin(x, W0), 0, 1));
  const cp = (src, dst) => { if (Array.isArray(src) && src.length === dst.length) src.forEach((a, i) => { dst[i].n = Math.max(0, fin(a && a.n, 0)); dst[i].h = Math.max(0, fin(a && a.h, 0)); }); };
  cp(raw.an, M.an); cp(raw.tn, M.tn);
  if (raw.sc && typeof raw.sc === 'object') {
    for (const k of ['n', 'hit', 'bh', 'dsum', 'dB', 'dP', 'll', 'llB', 'br', 'brB', 'tn', 'tz', 'tll', 'tllB', 'kn', 'khit', 'kpush', 'kcov', 'kcovHit', 'kT', 'kTHit']) M.sc[k] = fin(raw.sc[k], 0);
    if (Array.isArray(raw.sc.cal) && raw.sc.cal.length === 11) raw.sc.cal.forEach((c, i) => { M.sc.cal[i] = { n: Math.max(0, fin(c && c.n, 0)), b: Math.max(0, fin(c && c.b, 0)) }; });
  }
  if (raw.tails && typeof raw.tails === 'object') {
    for (const ban of Object.keys(raw.tails).slice(0, 200)) {
      if (/^[A-Z0-9_-]{1,12}$/.test(ban) && typeof raw.tails[ban] === 'string' && /^[BPT]{0,120}$/.test(raw.tails[ban])) M.tails[ban] = raw.tails[ban];
    }
  }
  if (Array.isArray(raw.ring)) M.ring = raw.ring.slice(-600).map((x) => clamp(fin(x, P0T), 0.01, 0.4));
  if (Array.isArray(raw.first) && raw.first.length === 2) M.first = raw.first.map((x) => Math.max(0, Math.floor(fin(x, 0))));
  M.hands = Math.max(0, Math.floor(fin(raw.hands, 0)));
  M.since = fin(raw.since, Date.now());
  return M;
}

/* ---------- dac trung (giu nguyen khai bao, tuong thich key cu) ---------- */
function runLens(nt) {
  const a = [];
  for (let i = 0; i < nt.length; i++) { if (i && nt[i] === nt[i - 1]) a[a.length - 1]++; else a.push(1); }
  return a;
}
// mau (R do / B xanh / - chua co) ma road dan xuat k se ve neu van tiep theo giong (same) hoac khac van truoc
function peek(lens, k, same) {
  const C = lens.length - 1;
  let c, r;
  if (same) { c = C; r = lens[C]; } else { c = C + 1; r = 0; }
  if (r === 0) return c >= k + 1 ? (lens[c - 1] === lens[c - 1 - k] ? 'R' : 'B') : '-';
  if (c >= k) { const lk = lens[c - k]; return lk >= r + 1 ? 'R' : lk === r ? 'B' : 'R'; }
  return '-';
}
function pbKeys(prefix, pos) {
  const nt = prefix.replace(/T/g, ''), L = nt.length, k = {};
  AN.forEach((nm) => { k[nm] = null; });
  if (L < 3) return { L, last: L ? nt[L - 1] : '', k, lens: [] };
  const last = nt[L - 1], fl = [];
  for (let i = 1; i < L; i++) fl.push(nt[i] !== nt[i - 1] ? 1 : 0);
  if (fl.length >= 3) k.flip3 = fl.slice(-3).join('');
  if (fl.length >= 5) k.flip5 = fl.slice(-5).join('');
  if (fl.length >= 7) k.flip7 = fl.slice(-7).join('');
  const lens = runLens(nt), R = lens.length, cur = lens[R - 1], prev = R > 1 ? lens[R - 2] : 0;
  k.run = Math.min(cur, 7) + '/' + Math.min(prev, 5);
  const w8 = fl.slice(-8);
  k.chop = w8.reduce((a, b) => a + b, 0) + '/' + w8.length + (cur >= 2 ? 's' : 'c');
  if (R >= 2) { const pr = []; for (let q = 1; q <= 3; q++) pr.push(peek(lens, q, true) + peek(lens, q, false)); k.road = pr.join(','); }
  let g = 0;
  while (g < prefix.length && prefix[prefix.length - 1 - g] !== 'T') g++;
  k.tgap = Math.min(g, 10) + '/' + Math.min(cur, 4);
  k.phase = Math.min(9, Math.floor(pos / 8)) + (cur >= 3 ? 'l' : 's');
  let nB = 0;
  for (const c of nt) if (c === 'B') nB++;
  k.imb = String(clamp(nB - (L - nB), -8, 8));
  k.lvl3 = nt.slice(-3);
  return { L, last, k, lens };
}
function tieKeys(prefix, pos) {
  const n = prefix.length;
  let g = 0;
  while (g < n && prefix[n - 1 - g] !== 'T') g++;
  let t20 = 0;
  for (const c of prefix.slice(-20)) if (c === 'T') t20++;
  return { gap: String(Math.min(g, 14)), t20: String(Math.min(t20, 5)), pos: String(Math.min(9, Math.floor(pos / 8))), last2: n >= 2 ? prefix.slice(-2) : null };
}

/* ---------- bo dem quen dan cua tung ngu canh ---------- */
const cget = (M, nm, key) => M.ctr[nm + '|' + key];
// dem hieu dung: bo dem da trieu tieu tu lan cap nhat gan nhat den hien tai
function ceff(M, nm, key) {
  const c = cget(M, nm, key);
  if (!c) return [0, 0];
  const d = Math.pow(A_DECAY, Math.max(0, M.hands - (c[2] || 0)));
  return [c[0] * d, c[1] * d];
}
function cadd(M, nm, key, succ, hands) {
  const k = nm + '|' + key, c = M.ctr[k];
  let n = 0, s = 0;
  if (c) { const d = Math.pow(A_DECAY, Math.max(0, hands - (c[2] || 0))); n = c[0] * d; s = c[1] * d; }
  M.ctr[k] = [n + 1, s + (succ ? 1 : 0), hands];
}
// do tin cay cua nha phan tich j: duoc lam tron ve baseline (0.5 cho dang giu/dao, P0B cho dang B/P, P0T cho dang Hoa)
function relW(a, base) {
  const acc = (a.h + 30 * base) / (a.n + 30);
  return clamp((acc - base) / (1 - base), 0.05, 1);
}

/* ---------- danh chung: moi ngu canh mot phieu bau co trong so ---------- */
function pbVotes(M, F) {
  const rows = [];
  AN.forEach((nm, j) => {
    const key = F.k[nm];
    if (key == null) return;
    const [n, s] = ceff(M, nm, key), du = n >= MIN_N;
    let z = 0, huong = null, luc = 0;
    if (du) {
      const isC = CN.indexOf(nm) >= 0, p0 = isC ? 0.5 : P0B, r = s / n;
      z = (s - n * p0) / Math.sqrt(n * p0 * (1 - p0));
      const excess = Math.min(Math.abs(z) - Z_MIN, Z_CAP);
      if (excess > 0) {
        huong = isC ? (r > p0 ? F.last : (F.last === 'B' ? 'P' : 'B')) : (r > p0 ? 'B' : 'P');
        luc = +(excess * C_VOTE * relW(M.an[j], isC ? 0.5 : P0B)).toFixed(4) * (huong === 'B' ? 1 : -1);
      }
    }
    rows.push({ nm, ten: LABEL[nm], khoa: key, n: Math.round(n), z: +z.toFixed(2), huong, luc, acc: M.an[j].n ? +(M.an[j].h / M.an[j].n).toFixed(3) : null });
  });
  return rows;
}
function tieVotes(M, K) {
  const rows = [];
  TN.forEach((nm, j) => {
    const key = K[nm];
    if (key == null) return;
    const [n, s] = ceff(M, 't:' + nm, key), du = n >= MIN_N;
    let z = 0, huong = null, luc = 0;
    if (du) {
      const r = s / n;
      z = (s - n * P0T) / Math.sqrt(n * P0T * (1 - P0T));
      const excess = Math.min(Math.abs(z) - Z_MIN, Z_CAP);
      if (excess > 0) {
        huong = r > P0T ? 'T' : 'noT';
        // do tin cay cua nha phan tich Hoa so voi nen P0T (9.52%), khong phai 50%.
        luc = +(excess * C_VOTE_T * relW(M.tn[j], P0T)).toFixed(4) * (huong === 'T' ? 1 : -1);
      }
    }
    rows.push({ nm, ten: LABEL[nm], khoa: key, n: Math.round(n), z: +z.toFixed(2), huong, luc });
  });
  return rows;
}

/* ---------- phan tich chung: dung cho ca hoc va du doan ---------- */
function analyze(M, seq, pos) {
  const nt = seq.replace(/T/g, '');
  const F = pbKeys(seq, pos), rows = pbVotes(M, F);
  let S = rows.reduce((a, r) => a + r.luc, 0);
  const coChung = rows.some((r) => r.huong != null || r.n >= MIN_N);
  if (!coChung) {   // chua co ngu canh nao du mau: khong suy dien, chi xep phia hien theo van gan nhat / van dau shoe
    S = nt.length ? (nt[nt.length - 1] === 'B' ? 1 : -1) * 1e-9 : (M.first[0] >= M.first[1] ? 1 : -1) * 1e-9;
  }
  const gate = gateOf(M);
  const pBraw = clamp(squash(stretch(P0B) + S), 0.02, 0.98);
  const pBn = gate.open ? pBraw : P0B;   // chua co bang chung -> xac suat trung thuc = ti le nen cua bo bai
  const act = rows.filter((r) => r.huong != null);
  // --- Hoa: bang chung TUAN TU ---
  const KT = tieKeys(seq, pos), rowsT = tieVotes(M, KT), St = rowsT.reduce((a, x) => a + x.luc, 0);
  const pT = clamp(squash(stretch(P0T) + St), 0.02, 0.55);
  const coChungT = rowsT.some((q) => q.huong != null);
  const vuotNen = pT / P0T;
  const tinHieuT = coChungT && St > 0 && vuotNen >= TIE_LIFT;   // bat buoc co bang chung Hoa thuc su
  const pB = (1 - pT) * pBn, pP = (1 - pT) * (1 - pBn);
  const coChungPB = act.length > 0;
  return { nt, F, rows, S, coChung, gate, pBn, pBraw, act, KT, rowsT, St, pT, coChungT, vuotNen, tinHieuT, pB, pP, coChungPB };
}
// muc pT tuong doi: ti le mau pT gan day (M.ring) nam duoi muc hien tai
function ringRatio(M, pT) {
  const ring = M.ring;
  return ring.length ? ring.filter((v) => v < pT).length / ring.length : 0.5;
}
function gapFromTie(seq) {
  let g = 0;
  while (g < seq.length && seq[seq.length - 1 - g] !== 'T') g++;
  return g;
}
// Chon keo theo 3 luat Hoa cua v7. Tra ve { code, side, lot, tOnly, sideLot }
function decideCode(M, A, seq, opt) {
  opt = opt || {};
  const tieOn = opt.tieOn !== false, lotQ = opt.lotQ || 0.8;
  const recent = opt.recent || [];
  const n = seq.length;
  // 1) Lua T doc lap: pT la kha nang cao nhat trong 3 ket qua ("tie cao hon player + banker")
  const tOnly = A.pT > A.pP && A.pT > A.pB;
  if (tOnly) return { code: 'T', side: null, lot: false, tOnly: true, sideLot: null };
  // 2) Lua combo PT/BT: co bang chung Hoa + cac dieu kien an toan
  const lastTie = n > 0 && seq[n - 1] === 'T';
  const recentLot = recent.slice(-1).some((c) => c && c.indexOf('T') >= 0);
  const gap = gapFromTie(seq);
  const r = ringRatio(M, A.pT);
  const lot = tieOn && A.tinHieuT && M.ring.length >= T_RING_MIN && !lastTie && !recentLot
    && n >= T_COVER_SEQ && gap >= T_COVER_GAP && r >= lotQ;
  // Phia di kem khi lot: theo bang chung P/B; khong co bang chung -> mac dinh Banker (nen 50.68% > Player 49.32%)
  const sideLot = (A.coChungPB && A.S < 0) ? 'P' : 'B';
  if (lot) return { code: sideLot + 'T', side: sideLot, lot: true, tOnly: false, sideLot };
  // 3) Lua phia thuan: P/B theo bang chung; gate dong -> mac dinh Banker (nen 50.68% > 50%)
  const free = A.S >= 0 ? 'B' : 'P';
  const side = (pickMode() === 'free' && A.gate.open) ? free : 'B';
  return { code: side, side, lot: false, tOnly: false, sideLot };
}

/* ---------- hoc tung van (cham diem truoc, hoc sau) ---------- */
function learnHand(M, prefix, ch, pos) {
  const sc = M.sc;
  const A = analyze(M, prefix, pos);
  // --- Hoa: du doan bang cac nha chung hien tai, cham diem, roi moi hoc ---
  const z = ch === 'T' ? 1 : 0;
  sc.tn++; sc.tz += z; sc.tll += -Math.log(z ? A.pT : 1 - A.pT); sc.tllB += -Math.log(z ? P0T : 1 - P0T);
  M.ring.push(A.pT); if (M.ring.length > 600) M.ring.shift();
  TN.forEach((nm, j) => {
    const r = A.rowsT.find((q) => q.nm === nm);
    if (!r || r.huong == null) return;
    const ok = (r.huong === 'T') === (z === 1) ? 1 : 0;
    M.tn[j].n++; if (ok) M.tn[j].h++;
    M.v[j] = clamp(M.v[j] + EMA * (ok - M.v[j]), 0, 1);
  });
  TN.forEach((nm) => { if (A.KT[nm] != null) cadd(M, 't:' + nm, A.KT[nm], z, M.hands); });
  M.hands++;
  // --- Cham diem keo THUC SU phat ra theo 3 luat Hoa (prequential: quyet dinh TRUOC khi biet ket qua) ---
  const D = decideCode(M, A, prefix);
  const code = D.code;
  if (code === 'T') {               // ke T doc lap: thang chi khi ra Hoa
    const win = ch === 'T';
    sc.kn++; sc.khit += win ? 1 : 0; sc.kT++; sc.kTHit += win ? 1 : 0;
  } else if (code.length === 2) {   // ke combo PT/BT: thang khi Hoa hoac phia di kem thang
    const win = ch === 'T' || ch === code[0];
    sc.kn++; sc.khit += win ? 1 : 0; sc.kcov++; sc.kcovHit += win ? 1 : 0;
  } else if (ch === 'T') {          // ke phia thuan gap Hoa: HU (push) - khong thang khong thua, KHONG tinh vao acc
    sc.kpush++;
  } else {
    const win = code === ch;
    sc.kn++; sc.khit += win ? 1 : 0;
  }
  if (ch === 'T') return;           // van Hoa: khong hoc P/B (khong co ket qua B/P)
  if (prefix.replace(/T/g, '').length === 0) M.first[ch === 'B' ? 0 : 1]++;
  // --- Shadow free pick (do gate + z, giu nguyen logic v6) + hoc P/B ---
  if (A.F.L >= 5) {
    const y = ch === 'B' ? 1 : 0, pickB = A.S >= 0, p = A.pBraw;
    sc.n++; sc.hit += (pickB ? 1 : 0) === y ? 1 : 0; if (pickB) sc.dB++; else sc.dP++;
    sc.bh += y; if (!pickB) sc.dsum += y === 0 ? 1 : -1; // dsum = (so van free-pick Player dung) - (sai): lai/lo so voi cu cuoc Banker
    sc.ll += -Math.log(y ? p : 1 - p); sc.llB += -Math.log(y ? P0B : 1 - P0B);
    sc.br += (p - y) ** 2; sc.brB += (P0B - y) ** 2;
    const cb = sc.cal[clamp(Math.floor((p - 0.45) / 0.01), 0, 10)]; cb.n++; cb.b += y;
    AN.forEach((nm, j) => {
      const r = A.rows.find((q) => q.nm === nm);
      if (!r || r.huong == null) return;
      const ok = (r.huong === 'B') === (y === 1) ? 1 : 0;
      M.an[j].n++; if (ok) M.an[j].h++;
      M.w[j] = clamp(M.w[j] + EMA * (ok - M.w[j]), 0, 1);
    });
  }
  AN.forEach((nm) => {
    const key = A.F.k[nm];
    if (key == null) return;
    cadd(M, nm, key, CN.indexOf(nm) >= 0 ? (ch === A.F.last ? 1 : 0) : (ch === 'B' ? 1 : 0), M.hands);
  });
}

// seq: chuoi ket qua hien tai cua ban; off: so van da bi nguon cat o dau chuoi
function align(old, cur) {
  const mo = Math.min(12, old.length);
  for (let j = 0; j <= old.length - mo; j++) if (cur.startsWith(old.slice(j))) return old.length - j;
  if (old.length >= 10) { const pos = cur.lastIndexOf(old.slice(-10)); if (pos >= 0) return pos + 10; }
  return -1;
}
// hoc cac van moi cua ban (ghep voi phan da hoc truoc do, ke ca sau khi khoi dong lai)
function learnTable(M, ban, seq, off) {
  const tail = M.tails[ban] || '';
  let start = 0;
  if (tail) { const e = align(tail, seq); start = e >= 0 ? e : 0; }
  for (let i = start; i < seq.length; i++) learnHand(M, seq.slice(0, i), seq[i], off + i);
  M.tails[ban] = seq.slice(-120);
  return seq.length - start;
}

/* ---------- du doan van tiep theo ---------- */
const NAMES = { P: 'player', B: 'banker', T: 'tie', PT: 'player tie', BT: 'banker tie' };
// recent: cac ma da bao o nhung van truoc cua ban nay (de khong lot Hoa lien tiep)
function predictNext(M, seq, pos, opt) {
  opt = opt || {};
  const tieOn = opt.tieOn !== false, lotQ = opt.lotQ || 0.8, recent = opt.recent || [];
  const A = analyze(M, seq, pos);
  const gate = A.gate, n = seq.length;
  const D = decideCode(M, A, seq, opt);
  const side = D.side, sideLot = D.sideLot;
  const accM = M.sc.kn ? M.sc.khit / M.sc.kn : 0.5;   // do chinh xac thuc te cua keo da phat ra (khong tinh van hu)
  // tile phia thuan: gate mo -> do tin cay da do thuc te (khong hien duoi 50%); gate dong -> nen that 50.68%
  const pSide0 = side === 'B' ? A.pBn : 1 - A.pBn;
  const pSide = gate.open ? Math.min(pSide0, Math.max(0.5, accM)) : P0B;
  // tile cua keo chon = xac suat THANG thuc cua keo do
  let tile, tileGhi;
  if (D.code === 'T') { tile = A.pT; tileGhi = 'xac suat ra Hoa'; }
  else if (D.lot) { tile = A.pT + (1 - A.pT) * pSide; tileGhi = 'xac suat thang ke combo (Hoa hoac ' + (sideLot === 'B' ? 'Banker' : 'Player') + ' thang)'; }
  else { tile = pSide; tileGhi = 'xac suat phia thuan thang (Hoa = hu, khong tinh thua)'; }
  tile = Math.round(clamp(tile, 0, 1) * 1000) / 10;
  const dongthuan = (() => {
    const sg = (D.code === 'T') ? 0 : (sideLot === 'B' ? 1 : -1);
    if (D.code === 'T') return 100;
    let num = 0, den = 0;
    A.act.forEach((r) => { const om = Math.abs(r.luc) + 0.02; den += om; if (Math.sign(r.luc) === sg) num += om; });
    return den ? clamp(Math.round((num / den) * 100), 0, 100) : 50;   // chi la muc dong thuan giua cac nha chung, khong phai xac suat
  })();
  const sname = (D.lot || !D.tOnly) ? ((sideLot || side) === 'B' ? 'Banker' : 'Player') : 'Hoa';
  const why = [];
  if (!gate.open) why.push('Chưa có bằng chứng thống kê (z=' + gate.z + ', cần ≥ ' + GATE_Z + '): ván này về bản chất là NGẪU NHIÊN, mặc định Banker vì thắng nền 50.68% > Player 49.32%; xác suất hiển thị là tỉ lệ nền thật của 8 bộ bài');
  A.act.filter((q) => side && Math.sign(q.luc) === (side === 'B' ? 1 : -1)).sort((a, b) => Math.abs(b.luc) - Math.abs(a.luc)).slice(0, 3)
    .forEach((q) => why.push(LABEL[q.nm] + ' [' + q.khoa + ']: nghiêng ' + sname + ' (z=' + q.z + ', ' + q.n + ' mẫu)'));
  const r = ringRatio(M, A.pT), gap = gapFromTie(seq);
  const lastTie = n > 0 && seq[n - 1] === 'T';
  const recentLot = recent.slice(-1).some((c) => c && c.indexOf('T') >= 0);
  if (D.tOnly) {
    const ev = A.rowsT.filter((q) => q.huong === 'T');
    why.unshift('Kèo T ĐỘC LẬP (luật 2): xác suất Hòa ' + (A.pT * 100).toFixed(1) + '% CAO HƠN cả Player (' + (A.pP * 100).toFixed(1) + '%) lẫn Banker (' + (A.pB * 100).toFixed(1) + '%). THẮNG chỉ khi ra Hòa, ra Player/Banker đều là THUA. Bằng chứng: ' + ev.map((q) => LABEL[q.nm] + ' [' + q.khoa + '] z=' + q.z + ', ' + q.n + ' mẫu').join('; '));
  } else if (D.lot) {
    const ev = A.rowsT.filter((q) => q.huong === 'T');
    const doiThu = sideLot === 'B' ? 'Player' : 'Banker';
    why.unshift('Lót Hòa - kèo ' + D.code + ' (luật 1, CÓ bằng chứng): ước tính ' + (A.pT * 100).toFixed(1) + '%, cao hơn ' + Math.round((A.vuotNen - 1) * 100) + '% so với nền ' + (P0T * 100).toFixed(1) + '%; ' + ev.map((q) => LABEL[q.nm] + ' [' + q.khoa + '] z=' + q.z + ', ' + q.n + ' mẫu').join('; ') + '; ' + gap + ' ván chưa ra Hòa');
    why.push('Kèo ' + D.code + ' (' + NAMES[D.code] + '): THẮNG khi ra Hòa HOẶC ' + (sideLot === 'B' ? 'Banker' : 'Player') + ' thắng; CHỈ THUA khi ' + doiThu + ' thắng. Phía đi kèm chọn vì ' + ((A.coChungPB && sideLot === 'P') ? 'bằng chứng P/B đang nghiêng Player' : 'không có bằng chứng P/B rõ → mặc định Banker (thắng nền 50.68% > Player 49.32%)'));
  } else {
    const lyDoChan = !A.tinHieuT
      ? (A.coChungT ? (A.St > 0 ? 'có tín hiệu nhưng chưa đủ mạnh (pT=' + (A.pT * 100).toFixed(1) + '%, cần ≥ ' + (Math.round(TIE_LIFT * P0T * 1000) / 10) + '%)' : 'bằng chứng đang nghiêng về KHÔNG Hòa (pT=' + (A.pT * 100).toFixed(1) + '%)') : 'chưa đủ ' + MIN_N + ' mẫu ở ngữ cảnh Hòa hiện tại')
      : (lastTie ? 'ván trước vừa ra Hòa (Hoa hiếm khi về liên tục)' : recentLot ? 'vừa lót Hòa ở ván trước, tránh lót liên tục' : 'chưa qua điều kiện phụ (gap/ring)');
    why.push('Hòa: ' + lyDoChan + ' → không lót, giữ kèo phia thuan ' + sname + '. Nếu ván này ra Hòa thì tính là HÒA (push), KHÔNG tính thua. Xác suất Hòa = ' + (A.pT * 100).toFixed(1) + '%' + (A.tinHieuT ? ' (CÓ tín hiệu, theo dõi ván kế tiếp)' : ' (nền, KHÔNG có tin hiệu)'));
  }
  return {
    code: D.code, name: NAMES[D.code], tile, tile_ghi: tileGhi, dongthuan, chonXs: pSide, che_do: pickMode(), gate, gap, why,
    lot: D.lot, tOnly: D.tOnly, phia: side || sideLot,
    muc: D.tOnly ? 'doc_lap' : D.lot ? (r >= 0.93 ? 'cao' : 'vua') : 'thap', tieR: +r.toFixed(3), ngau_nhien: !gate.open,
    tinHieuHoa: A.tinHieuT, pT: +A.pT.toFixed(4), pP: +A.pP.toFixed(4), pB: +A.pB.toFixed(4),
    hoa: { du_kien: +A.pT.toFixed(4), nen: P0T, vuot_nen: +A.vuotNen.toFixed(3), nguong_lot: +(TIE_LIFT * P0T).toFixed(4), gap, t20: (seq.slice(-20).match(/T/g) || []).length, tin_hieu: A.tinHieuT, lot: D.lot, t_only: D.tOnly, phia_di_kem: D.lot ? sideLot : null, ly_do_phia: D.lot ? ((A.coChungPB && sideLot === 'P') ? 'bang_chung_PB' : 'mac_dinh_banker') : null },
    analysts: A.rows.slice().sort((a, b) => Math.abs(b.luc) - Math.abs(a.luc)).slice(0, 6),
    tie_analysts: A.rowsT,
  };
}
// Ket qua cua mot van so voi keo da bao:
//   'T'  -> thang chi khi ra Hoa; 'PT'/'BT' -> thang khi ra Hoa hoac phia di kem; 'P'/'B' -> Hoa la HU (push)
function judge(code, r) {
  if (code === 'T') return r === 'T' ? 'win' : 'lose';
  if (code.length === 2) return r === 'T' || r === code[0] ? 'win' : 'lose';
  if (r === 'T') return 'hoa'; // push: khong thang khong thua
  return r === code ? 'win' : 'lose';
}

/* ---------- kiem dinh ---------- */
function gateOf(M) {
  const s = M.sc, z = s.dP > 0 ? s.dsum / Math.sqrt(s.dP) : 0;
  return { z: +z.toFixed(2), open: s.dP >= GATE_N && z >= GATE_Z };
}
function scoreOf(M) {
  const s = M.sc, f = (v, d) => (s.n ? +(v / s.n).toFixed(d || 4) : null);
  const exp = s.dB * P0B + s.dP * (1 - P0B), sd = Math.sqrt(Math.max(1, s.dB + s.dP) * 0.25);
  const z = s.n ? (s.hit - exp) / sd : 0;
  const edge = s.n ? (s.llB - s.ll) / s.n : 0;
  const tz = s.tn ? (s.tz - s.tn * P0T) / Math.sqrt(s.tn * P0T * (1 - P0T)) : 0;
  let verdict;
  if (s.n < 500) verdict = 'Đang thu thập dữ liệu (' + s.n + '/500 van)';
  else if (z > 2.58 && edge > 0) verdict = 'Có tín hiệu thống kê (z=' + z.toFixed(1) + '). Cần kiểm chứng thêm trên dữ liệu mới trước khi tin.';
  else verdict = 'Chưa phát hiện lợi thế thống kê so với cược Banker liên tục (z=' + z.toFixed(1) + '). Kết quả mỗi ván vẫn là ngẫu nhiên.';
  return {
    n: s.n, hands: M.hands, contexts: Object.keys(M.ctr).length, since: M.since,
    vsBanker: { gate: gateOf(M), gain: s.dsum, dP: s.dP, accBanker: s.n ? +(s.bh / s.n).toFixed(4) : null, mode: pickMode() },
    acc: s.kn ? +(s.khit / s.kn).toFixed(4) : null,   // do chinh xac keo phat ra (van hu khong tinh thua)
    accFree: f(s.hit),                                 // shadow free pick (do gate)
    picksB: s.dB, picksP: s.dP, accBaseline: s.n ? +((s.dB * P0B + s.dP * (1 - P0B)) / s.n).toFixed(4) : null,
    push: s.kpush,   // so van keo phia thuan gap Hoa: hu, khong tinh thang/thua
    cover: { n: s.kcov, hit: s.kcovHit, acc: s.kcov ? +(s.kcovHit / s.kcov).toFixed(4) : null },   // ke combo PT/BT
    tieOnly: { n: s.kT, hit: s.kTHit, acc: s.kT ? +(s.kTHit / s.kT).toFixed(4) : null }, // ke T doc lap
    z: +z.toFixed(2), logLoss: f(s.ll), logLossBase: f(s.llB), edgeLL: +edge.toFixed(5), brier: f(s.br), brierBase: f(s.brB),
    analysts: AN.map((nm, j) => ({ ten: LABEL[nm], w: +M.w[j].toFixed(3), n: M.an[j].n, acc: M.an[j].n ? +(M.an[j].h / M.an[j].n).toFixed(4) : null, z: M.an[j].n ? +((M.an[j].h - M.an[j].n / 2) / Math.sqrt(M.an[j].n / 4)).toFixed(2) : 0 })),
    tie: { n: s.tn, rate: s.tn ? +(s.tz / s.tn).toFixed(4) : null, z: +tz.toFixed(2), logLoss: s.tn ? +(s.tll / s.tn).toFixed(5) : null, logLossBase: s.tn ? +(s.tllB / s.tn).toFixed(5) : null,
      analysts: TN.map((nm, j) => ({ ten: LABEL[nm], w: +M.v[j].toFixed(3), n: M.tn[j].n })) },
    calibration: s.cal.map((c, i) => ({ p: +(0.45 + i * 0.01).toFixed(2), n: c.n, freqB: c.n ? +(c.b / c.n).toFixed(3) : null })).filter((c) => c.n),
    verdict,
  };
}

module.exports = { PICK_MODE, gateOf, newModel, cleanModel, learnTable, learnHand, predictNext, scoreOf, judge, align, analyze, decideCode, P0B, P0T, AN, TN, LABEL, TIE_LIFT };
