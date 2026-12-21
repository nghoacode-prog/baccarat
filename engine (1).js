'use strict';
/* BCR-Core v5 - bo may phan tich P/B/T.
 *
 * Y tuong (khac hoan toan v3/v4):
 *  1. HOC GOP: moi ban la mot "mau" cua cung mot tro choi, nen tat ca ban dung CHUNG mot bo thong ke.
 *     30 ban hoc cung luc => du lieu gap 30 lan, it bi nhieu hon moi ban hoc rieng.
 *  2. CO VE TI LE NEN: moi nhan dinh la ti le dem duoc, bi keo manh (SHRINK=600 van ao) ve ti le chuan
 *     cua 8 bo bai (B 45.86%, P 44.62%, T 9.52%). Chua co bang chung that thi khong lech khoi ti le nen.
 *  3. TU CHAM DIEM TRUOC KHI HOC (prequential): moi van duoc du doan bang mo hinh o thoi diem do,
 *     cham diem, roi moi cap nhat. Khong bao gio nhin truoc tuong lai.
 *  4. KHONG TU KHEN: scoreOf() so voi cuoc Banker lien tuc va ti le nen bang kiem dinh thong ke.
 *
 * 10 nha phan tich cho cua P/B (moi nha cho mot lech log-odds nghieng ve Banker):
 *   flip3 flip5 flip7  nhip dao chieu cua 3/5/7 van gan nhat (khong phan biet P hay B)
 *   run     do dai chuoi hien tai / chuoi truoc
 *   chop    muc "nhay" trong 8 van gan nhat
 *   road    mau Big Eye / Small / Cockroach neu van sau ra giong hoac khac van truoc
 *   tgap    so van tu lan Hoa gan nhat
 *   phase   vi tri trong shoe
 *   imb     lech B-P trong shoe
 *   lvl3    3 van gan nhat (tuyet doi)
 * 4 nha phan tich cho cua Tie: khoang cach tu lan Hoa truoc, so Hoa trong 20 van, vi tri shoe, 2 van gan nhat.
 * Bo tron: hoi quy logistic online (NLMS) co keo ve trong so goc => khong co tin hieu thi gan nhu khong dich chuyen.
 */
const P0B = 0.5068;   // P(Banker | khong hoa), 8 bo bai
const P0T = 0.0952;   // P(Hoa)
const SHRINK = 600, MIN_N = 20;
const LR_PB = 0.005, LR_T = 0.005, DECAY = 0.002, NORM0 = 0.02, W0 = 0.25;
// CHẾ ĐỘ CHỌN PHÍA (đã đo trên ~320.000 ván baccarat mô phỏng chuẩn, 8 bộ bài):
//   luôn Banker 50.72% · chọn theo cầu (engine tự do) 50.03% · độ tự tin của engine KHÔNG dự báo được ván nào đúng.
//   'free' (mặc định): engine TỰ PHÂN TÍCH từng ván và chọn theo cầu — mỗi bàn mỗi lúc một khác.
//   'best': chọn Banker cố định, chỉ đọc cầu khi cửa kiểm định mở (đo ra cao hơn 'free' khoảng 0.7%).
const PICK_MODE = process.env.PICK_MODE === 'best' ? 'best' : 'free';
const GATE_N = 400, GATE_Z = 2.6;
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const squash = (z) => 1 / (1 + Math.exp(-clamp(z, -12, 12)));
const stretch = (p) => { p = clamp(p, 1e-6, 1 - 1e-6); return Math.log(p / (1 - p)); };
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

const CN = ['flip3', 'flip5', 'flip7', 'run', 'chop', 'road', 'tgap', 'phase']; // dang "giu hay dao chieu"
const LN = ['imb', 'lvl3'];                                                    // dang "Banker hay Player"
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
    sc: { n: 0, hit: 0, bh: 0, dsum: 0, dB: 0, dP: 0, ll: 0, llB: 0, br: 0, brB: 0, tn: 0, tz: 0, tll: 0, tllB: 0, cal: Array.from({ length: 11 }, () => ({ n: 0, b: 0 })) },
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
      if (s <= n) M.ctr[key] = [n, s];
    }
  }
  if (Array.isArray(raw.w) && raw.w.length === AN.length) M.w = raw.w.map((x) => clamp(fin(x, W0), -1, 2));
  if (Array.isArray(raw.v) && raw.v.length === TN.length) M.v = raw.v.map((x) => clamp(fin(x, W0), -1, 2));
  const cp = (src, dst) => { if (Array.isArray(src) && src.length === dst.length) src.forEach((a, i) => { dst[i].n = Math.max(0, fin(a && a.n, 0)); dst[i].h = Math.max(0, fin(a && a.h, 0)); }); };
  cp(raw.an, M.an); cp(raw.tn, M.tn);
  if (raw.sc && typeof raw.sc === 'object') {
    for (const k of ['n', 'hit', 'bh', 'dsum', 'dB', 'dP', 'll', 'llB', 'br', 'brB', 'tn', 'tz', 'tll', 'tllB']) M.sc[k] = fin(raw.sc[k], 0);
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

/* ---------- dac trung ---------- */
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
const cget = (M, nm, key) => M.ctr[nm + '|' + key];
function cadd(M, nm, key, succ) {
  const k = nm + '|' + key, c = M.ctr[k] || (M.ctr[k] = [0, 0]);
  c[0]++; c[1] += succ;
}
function pbFeat(M, F, minN) {
  minN = minN || MIN_N;
  const x = new Array(AN.length).fill(0), info = new Array(AN.length).fill(null);
  AN.forEach((nm, j) => {
    const key = F.k[nm];
    if (key == null) return;
    const c = cget(M, nm, key), n = c ? c[0] : 0, s = c ? c[1] : 0;
    if (n < minN) { info[j] = { key, n, f: null }; return; } // chua du mau thi khong dua y kien
    if (j < CN.length) { x[j] = (F.last === 'B' ? 1 : -1) * stretch((s + SHRINK * 0.5) / (n + SHRINK)); }
    else x[j] = stretch((s + SHRINK * P0B) / (n + SHRINK)) - stretch(P0B);
    info[j] = { key, n, f: n ? s / n : null };
  });
  return { x, info };
}
function tieFeat(M, K) {
  const x = new Array(TN.length).fill(0);
  TN.forEach((nm, j) => {
    const key = K[nm];
    if (key == null) return;
    const c = cget(M, 't:' + nm, key), n = c ? c[0] : 0, s = c ? c[1] : 0;
    if (n < MIN_N) return;
    x[j] = stretch((s + SHRINK * P0T) / (n + SHRINK)) - stretch(P0T);
  });
  return x;
}
function nlms(w, x, e, lr) {
  let nr = 0;
  for (let i = 0; i < x.length; i++) nr += x[i] * x[i];
  if (nr === 0) return;
  const d = NORM0 + nr;
  for (let j = 0; j < w.length; j++) w[j] = clamp(w[j] + (lr * e * x[j]) / d - DECAY * (w[j] - W0), -1, 2);
}

/* ---------- hoc tung van (cham diem truoc, hoc sau) ---------- */
function learnHand(M, prefix, ch, pos) {
  const sc = M.sc;
  // Tie
  const KT = tieKeys(prefix, pos), xt = tieFeat(M, KT);
  const pt = clamp(squash(stretch(P0T) + dot(M.v, xt)), 0.01, 0.4), z = ch === 'T' ? 1 : 0;
  sc.tn++; sc.tz += z; sc.tll += -Math.log(z ? pt : 1 - pt); sc.tllB += -Math.log(z ? P0T : 1 - P0T);
  M.ring.push(pt); if (M.ring.length > 600) M.ring.shift();
  TN.forEach((nm, j) => { if (xt[j] !== 0) { M.tn[j].n++; if ((xt[j] > 0) === (z === 1)) M.tn[j].h++; } });
  nlms(M.v, xt, z - pt, LR_T);
  TN.forEach((nm) => { if (KT[nm] != null) cadd(M, 't:' + nm, KT[nm], z); });
  M.hands++;
  if (ch === 'T') return;
  if (prefix.length === 0) M.first[ch === 'B' ? 0 : 1]++;   // thống kê ván đầu của shoe
  // Player / Banker
  const F = pbKeys(prefix, pos);
  if (F.L >= 5) {
    const { x } = pbFeat(M, F), S = dot(M.w, x), p = clamp(squash(stretch(P0B) + S), 0.001, 0.999), y = ch === 'B' ? 1 : 0, pickB = S >= 0;
    sc.n++; sc.hit += (pickB ? 1 : 0) === y ? 1 : 0; if (pickB) sc.dB++; else sc.dP++;
    sc.bh += y; if (!pickB) sc.dsum += y === 0 ? 1 : -1; // dsum = (số ván đoán Player mà đúng) - (sai): lãi/lỗ so với cứ cược Banker
    sc.ll += -Math.log(y ? p : 1 - p); sc.llB += -Math.log(y ? P0B : 1 - P0B);
    sc.br += (p - y) ** 2; sc.brB += (P0B - y) ** 2;
    const cb = sc.cal[clamp(Math.floor((p - 0.45) / 0.01), 0, 10)]; cb.n++; cb.b += y;
    AN.forEach((nm, j) => { if (x[j] !== 0) { M.an[j].n++; if ((x[j] > 0) === (y === 1)) M.an[j].h++; } });
    nlms(M.w, x, y - p, LR_PB);
  }
  AN.forEach((nm, j) => {
    const key = F.k[nm];
    if (key == null) return;
    cadd(M, nm, key, j < CN.length ? (ch === F.last ? 1 : 0) : (ch === 'B' ? 1 : 0));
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
const NAMES = { P: 'player', B: 'banker', PT: 'player tie', BT: 'banker tie' };
// recent: cac ma da bao o nhung van truoc cua ban nay (de khong lot Hoa lien tiep)
function predictNext(M, seq, pos, opt) {
  opt = opt || {};
  const tieOn = opt.tieOn !== false, lotQ = opt.lotQ || 0.8, recent = opt.recent || [];
  const n = seq.length, nt = seq.replace(/T/g, '');
  const base = { pT: P0T, pP: (1 - P0T) * (1 - P0B), pB: (1 - P0T) * P0B, gap: 0, why: [], lot: false, muc: 'thap', tieR: 0, analysts: [] };
  const F = pbKeys(seq, pos);
  let { x, info } = pbFeat(M, F), S = dot(M.w, x), bac = 'đầy đủ mẫu';
  if (!x.some((v) => v !== 0)) {                      // chưa chỉ báo nào đủ mẫu: hạ ngưỡng mẫu, vẫn phân tích bằng dữ liệu đang có
    const f2 = pbFeat(M, F, 3);
    if (f2.x.some((v) => v !== 0)) { x = f2.x; info = f2.info; S = dot(M.w, x); bac = 'ít mẫu'; }
    else if (nt.length) { S = (nt[nt.length - 1] === 'B' ? 1 : -1) * 1e-9; bac = 'rất ít dữ liệu: theo ván gần nhất'; }
    else { S = (M.first[0] >= M.first[1] ? 1 : -1) * 1e-9; bac = 'ván đầu shoe: theo thống kê ván đầu'; }
  }
  const gate = gateOf(M), free = S >= 0 ? 'B' : 'P';
  const side = (PICK_MODE === 'free' || gate.open) ? free : 'B';
  const pBraw = clamp(squash(stretch(P0B) + S), 0.02, 0.98);
  const pBn = gate.open ? pBraw : P0B;                  // chưa có bằng chứng → xác suất trung thực = tỉ lệ nền của bộ bài
  const sg = side === 'B' ? 1 : -1;
  let num = 0, den = 0;
  const rows = [];
  AN.forEach((nm, j) => {
    if (x[j] === 0) return;
    const om = Math.abs(M.w[j]) + 0.05, agree = x[j] * sg > 0;
    den += om; if (agree) num += om;
    rows.push({ nm, ten: LABEL[nm], khoa: info[j].key, n: info[j].n, huong: x[j] > 0 ? 'B' : 'P', luc: +(M.w[j] * x[j]).toFixed(4), acc: M.an[j].n ? +(M.an[j].h / M.an[j].n).toFixed(3) : null });
  });
  const dongthuan = den ? clamp(Math.round((num / den) * 100), 0, 100) : 50;   // CHỈ là mức đồng thuận giữa các nhà phân tích, không phải xác suất
  const accM = M.sc.n ? M.sc.hit / M.sc.n : 0.5;
  const pSide0 = side === 'B' ? pBn : 1 - pBn;
  const pSide = gate.open ? Math.min(pSide0, Math.max(0.5, accM)) : pSide0;   // cửa mở: không hiển thị cao hơn độ chính xác đã đo thật
  const tile = Math.round(pSide * 1000) / 10;           // tile = xác suất ước tính phía được chọn thắng (không tính Hòa)
  rows.sort((a, b) => Math.abs(b.luc) - Math.abs(a.luc));
  // Tie
  const KT = tieKeys(seq, pos), xt = tieFeat(M, KT), pT = clamp(squash(stretch(P0T) + dot(M.v, xt)), 0.03, 0.25);
  const ring = M.ring, r = ring.length ? ring.filter((v) => v <= pT).length / ring.length : 0.5;
  let gap = 0;
  while (gap < n && seq[n - 1 - gap] !== 'T') gap++;
  const lastTie = seq[n - 1] === 'T', recentLot = recent.slice(-1).some((c) => c && c.indexOf('T') >= 0);
  const lot = tieOn && ring.length >= 100 && !lastTie && !recentLot && n >= 12 && gap >= 3 && r >= lotQ;
  const code = lot ? side + 'T' : side;
  const sname = side === 'B' ? 'Banker' : 'Player';
  const why = (PICK_MODE === 'free' && !gate.open ? ['Phân tích ' + rows.length + ' chỉ báo (' + bac + '); đã đo thật: chưa vượt cược Banker liên tục (z=' + gate.z + '), nên xác suất hiển thị là tỉ lệ nền ' + (side === 'B' ? (P0B * 100).toFixed(1) : ((1 - P0B) * 100).toFixed(1)) + '%'] : PICK_MODE === 'best' && !gate.open ? ['Chưa có bằng chứng thống kê rằng đọc cầu thắng được cược Banker liên tục (z=' + gate.z + ', cần ≥ ' + GATE_Z + ') → chọn Banker, xác suất nền ' + (P0B * 100).toFixed(1) + '%'] : []).concat(rows.filter((q) => q.huong === side).slice(0, 3).map((q) => q.ten + ' ' + q.khoa + ': ' + sname + (q.n ? ' (' + q.n + ' mẫu)' : '')));
  if (lot) why.unshift('Lót Hòa: ước tính ' + (pT * 100).toFixed(1) + '%, ' + gap + ' ván chưa ra Hòa, cao hơn ' + Math.round(r * 100) + '% các ván đã gặp');
  return {
    code, name: NAMES[code], tile, dongthuan, chonXs: pSide, che_do: PICK_MODE, gate, gap, why, lot, muc: lot ? (r >= 0.93 ? 'cao' : 'vua') : 'thap', tieR: +r.toFixed(3),
    pT: +pT.toFixed(4), pP: +((1 - pT) * (1 - pBn)).toFixed(4), pB: +((1 - pT) * pBn).toFixed(4),
    analysts: rows.slice(0, 6),
  };
}

function judge(code, r) {
  if (code.length === 2) return r === 'T' || r === code[0] ? 'win' : 'lose';
  if (r === 'T') return 'hoa';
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
  if (s.n < 500) verdict = 'Đang thu thập dữ liệu (' + s.n + '/500 ván)';
  else if (z > 2.58 && edge > 0) verdict = 'Có tín hiệu thống kê (z=' + z.toFixed(1) + '). Cần kiểm chứng thêm trên dữ liệu mới trước khi tin.';
  else verdict = 'Chưa phát hiện lợi thế thống kê so với cược Banker liên tục (z=' + z.toFixed(1) + ').';
  return {
    n: s.n, hands: M.hands, contexts: Object.keys(M.ctr).length, since: M.since,
    vsBanker: { gate: gateOf(M), gain: s.dsum, dP: s.dP, accBanker: s.n ? +(s.bh / s.n).toFixed(4) : null, mode: PICK_MODE },
    acc: f(s.hit), picksB: s.dB, picksP: s.dP, accBaseline: s.n ? +((s.dB * P0B + s.dP * (1 - P0B)) / s.n).toFixed(4) : null,
    z: +z.toFixed(2), logLoss: f(s.ll), logLossBase: f(s.llB), edgeLL: +edge.toFixed(5), brier: f(s.br), brierBase: f(s.brB),
    analysts: AN.map((nm, j) => ({ ten: LABEL[nm], w: +M.w[j].toFixed(3), n: M.an[j].n, acc: M.an[j].n ? +(M.an[j].h / M.an[j].n).toFixed(4) : null, z: M.an[j].n ? +((M.an[j].h - M.an[j].n / 2) / Math.sqrt(M.an[j].n / 4)).toFixed(2) : 0 })),
    tie: { n: s.tn, rate: s.tn ? +(s.tz / s.tn).toFixed(4) : null, z: +tz.toFixed(2), logLoss: s.tn ? +(s.tll / s.tn).toFixed(5) : null, logLossBase: s.tn ? +(s.tllB / s.tn).toFixed(5) : null,
      analysts: TN.map((nm, j) => ({ ten: LABEL[nm], w: +M.v[j].toFixed(3), n: M.tn[j].n })) },
    calibration: s.cal.map((c, i) => ({ p: +(0.45 + i * 0.01).toFixed(2), n: c.n, freqB: c.n ? +(c.b / c.n).toFixed(3) : null })).filter((c) => c.n),
    verdict,
  };
}

module.exports = { PICK_MODE, gateOf, newModel, cleanModel, learnTable, learnHand, predictNext, scoreOf, judge, align, P0B, P0T, AN, TN, LABEL };
