'use strict';
/* BCR ENGINE v13 — viet moi hoan toan.
 * Cach lam: moi "goc nhin" doc cau theo mot kieu, du doan bang backoff phan cap (ngu canh dai muon suc ngu canh ngan),
 * so dem phai dan theo thoi gian; goc nhin nao gan day doan dung thi duoc tang trong so (mixture co fixed-share).
 * Khong random, khong bo van, khong giu cua cu, khong hoc gop ban khac. % la uoc tinh, khong phai cam ket thang. */

const P0B = 0.5068, P0T = 0.0952, TIE_LIFT = 1.3, PICK_MODE = 'free';
// Hoa tra 1:8, can > 11.11% moi hoa von; chi bao khi vuot nguong nay
const NGUONG_HOA = 0.1125;
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const num = (x) => (Number.isFinite(+x) ? +x : 0);
const logit = (p) => Math.log(p / (1 - p));

/* ================= 9 GOC NHIN ================= */
const VIEWS = [
  ['mau', 'Mẫu Cái/Con'], ['dao', 'Nhịp đảo / bệt'], ['tho', 'Tuổi thọ cầu'], ['hinh', 'Hình cầu (độ dài các cột)'],
  ['r1', 'Road Mắt Lớn'], ['r2', 'Road Nhỏ'], ['r3', 'Road Con Gián'], ['hoa', 'Bối cảnh Hòa'], ['chuky', 'Cầu nhanh (chu kỳ, đảo, số đông)'],
];
const AN = VIEWS.map((v) => v[0]), TN = [], LABEL = Object.fromEntries(VIEWS);
const DECAY = 0.97, PRIOR = 1.2, ETA = 0.9, SHARE = 0.03, FORGET = 0.93;

// mau road phu k cua o tiep theo (R do / B xanh / '' chua du cot), neu o do cung cot (same) hay sang cot moi
function road(cols, k, same) {
  const last = cols.length - 1;
  if (last < 0) return '';
  if (same) {
    const r = cols[last];
    if (last < k) return '';
    return cols[last - k] === r ? 'X' : 'D';
  }
  if (last < k) return '';
  return cols[last] === cols[last - k] ? 'D' : 'X';
}

// ngu canh cua tung goc nhin TRUOC van ke tiep: { keys: [ngan -> dai], same: du doan "lap lai" thay vi "Cai" }
function contexts(st) {
  const { bp, cols, flips, tie } = st, n = bp.length;
  if (!n) return AN.map(() => null);
  const L = cols.length, age = cols[L - 1], p1 = L > 1 ? cols[L - 2] : 0, p2 = L > 2 ? cols[L - 3] : 0;
  const c = (x) => Math.min(x, 5);
  const tail = (a, k) => a.slice(-k).join('');
  const roadKeys = (k) => { const a = road(cols, k, true), b = road(cols, k, false); return a || b ? { keys: [a + b, a + b + '|' + c(age)], same: true } : null; };
  let sinceTie = st.sinceTie; sinceTie = sinceTie > 6 ? 6 : sinceTie;
  return [
    { keys: [1, 2, 3, 4].filter((k) => n >= k).map((k) => tail(bp, k)), same: false },
    { keys: [''].concat([1, 2, 3, 4, 5].filter((k) => flips.length >= k).map((k) => tail(flips, k))), same: true },
    { keys: ['', String(c(age)), bp[n - 1] + '.' + c(age)], same: true },
    { keys: [c(age) + '', c(age) + '.' + c(p1), c(age) + '.' + c(p1) + '.' + c(p2)], same: true },
    roadKeys(1), roadKeys(2), roadKeys(3),
    { keys: [tie ? 't' : 'k', (tie ? 't' : 'k') + sinceTie, (tie ? 't' : 'k') + sinceTie + '.' + c(age)], same: true },
    null, // chu ky tinh rieng
  ];
}

/* CAU NHANH: 10 chien thuat ngan (lap k van truoc, dao, theo/nguoc so dong) cham diem bang 2 tam tri nho (nhanh ~7 van, cham ~25 van).
 * Moi van chon chien thuat dang trung nhieu nhat TRONG CHINH BAN NAY => bat cau sau 3-4 van, khong cho cay hoc day. */
const STRAT = ['lặp 1 (bệt)', 'lặp 2 (1-1)', 'lặp 3', 'lặp 4 (2-2)', 'lặp 5', 'lặp 6 (3-3)', 'đảo ván trước', 'theo số đông 6', 'theo số đông 12', 'ngược số đông 6'];
function stratPreds(bp) {
  const n = bp.length, o = [];
  for (let k = 1; k <= 6; k++) o.push(n >= k ? bp[n - k] : null);
  o.push(n ? (bp[n - 1] === 'B' ? 'P' : 'B') : null);
  const mj = (w) => { if (n < w) return null; let b = 0; for (let i = n - w; i < n; i++) if (bp[i] === 'B') b++; return b * 2 === w ? null : (b * 2 > w ? 'B' : 'P'); };
  const m6 = mj(6), m12 = mj(12);
  o.push(m6, m12, m6 ? (m6 === 'B' ? 'P' : 'B') : null);
  return o;
}
const cache = new Map();
/* Phan tich 1 chuoi B/P/T. Tat dinh: cung chuoi -> cung ket qua. */
function phanTich(chuoi, ban0) {
  const raw = String(chuoi || '').replace(/[^BPT]/g, '').slice(-160);
  const ck = raw + (ban0 ? '#' + ban0.join(',') : '');
  const got = cache.get(ck); if (got) return got;
  const st = { bp: [], cols: [], flips: [], tie: false, sinceTie: 6 };
  const tree = AN.map(() => new Map());
  const prior = AN.map((_, i) => (ban0 && ban0[i] > 0 ? ban0[i] : 1) / AN.length * 0.75);
  let w = [0.25].concat(prior);                       // w[0] = "tung xu" (khong co cau)
  const perf = AN.map(() => ({ n: 0, h: 0 }));
  const strat = STRAT.map(() => ({ f: [0, 0], s: [0, 0] }));

  const duDoan = () => {
    const ctx = contexts(st), n = st.bp.length, last = n ? st.bp[n - 1] : 'B', sp = stratPreds(st.bp);
    const q = AN.map((nm, i) => {
      if (nm === 'chuky') {
        let best = null;
        strat.forEach((x, j) => {
          const pr = sp[j]; if (!pr || x.f[0] < 3) return;
          const pf = (x.f[1] + 1) / (x.f[0] + 2), ps = (x.s[1] + 1) / (x.s[0] + 2), p = 0.6 * pf + 0.4 * ps;
          const z = (p - 0.5) * Math.sqrt(x.f[0] + 0.3 * x.s[0]);
          if (!best || z > best.z) best = { z, p, j, pr, t: x.f[0] };
        });
        if (!best || best.z < 0.3) return null;
        const ph = 0.5 + (best.p - 0.5) * 0.8;        // chon 1 trong 10 chien thuat => co ve de khong qua tu tin
        return { pB: best.pr === 'B' ? ph : 1 - ph, n: best.t, khoa: STRAT[best.j], same: false };
      }
      const c = ctx[i]; if (!c || !c.keys.length) return null;
      let p = 0.5, mau = 0, khoa = '';
      for (const k of c.keys) {                        // backoff: ngu canh sau keo tu uoc tinh cua ngu canh truoc
        const v = tree[i].get(k);
        if (!v) continue;
        p = (v[1] + PRIOR * p) / (v[0] + PRIOR); mau = v[0]; khoa = k;
      }
      const pB = c.same ? (last === 'B' ? p : 1 - p) : p;
      return { pB, n: mau, khoa, same: c.same };
    });
    return { ctx, q, sp };
  };

  for (const ch of raw) {
    if (ch === 'T') { st.tie = true; st.sinceTie = 0; continue; }
    const { ctx, q, sp } = duDoan(), y = ch === 'B' ? 1 : 0, last = st.bp[st.bp.length - 1];
    // cham diem & cap nhat trong so (chi dung thong tin truoc van nay)
    const like = [0.5].concat(q.map((x) => (x ? clamp(y ? x.pB : 1 - x.pB, 0.03, 0.97) : 0.5)));
    let z = 0;
    w = w.map((v, i) => { const x = Math.pow(v, FORGET) * Math.pow(like[i] * 2, ETA); z += x; return x; });
    w = w.map((v, i) => (1 - SHARE) * v / z + SHARE * (i ? prior[i - 1] : 0.25));
    q.forEach((x, i) => { if (x && Math.abs(x.pB - 0.5) > 1e-9) { perf[i].n++; perf[i].h += (x.pB > 0.5 ? 1 : 0) === y ? 1 : 0; } });
    sp.forEach((pr, j) => { if (!pr) return; const hit = pr === ch ? 1 : 0, x = strat[j]; x.f = [x.f[0] * 0.87 + 1, x.f[1] * 0.87 + hit]; x.s = [x.s[0] * 0.96 + 1, x.s[1] * 0.96 + hit]; });
    // hoc vao cay ngu canh
    const same = last === ch ? 1 : 0;
    ctx.forEach((c, i) => {
      if (!c) return;
      const t = c.same ? same : y;
      for (const k of c.keys) { const v = tree[i].get(k) || [0, 0]; tree[i].set(k, [v[0] * DECAY + 1, v[1] * DECAY + t]); }
    });
    if (last !== undefined) st.flips.push(same ? 'b' : 'd');
    if (same) st.cols[st.cols.length - 1]++; else st.cols.push(1);
    st.bp.push(ch); st.tie = false; st.sinceTie++;
  }

  const { q } = duDoan(), n = st.bp.length;
  let tu = w[0] * 0.5, tong = w[0];
  q.forEach((x, i) => { if (x) { tu += w[i + 1] * x.pB; tong += w[i + 1]; } });
  const pm = tu / tong;
  const pNhin = 0.5 + (pm - 0.5) * Math.min(1, n / 12);  // it van -> co ve 50%
  const ds = q.map((x, i) => (x ? { nm: AN[i], ten: LABEL[AN[i]], p: x.pB, w: w[i + 1] / tong, n: Math.round(x.n), khoa: x.khoa } : null))
    .filter(Boolean).sort((a, b) => b.w * Math.abs(b.p - 0.5) - a.w * Math.abs(a.p - 0.5));
  let phia = null, tie_break = null, tie_break_n = null;
  // cac goc nhin cung dat muc lon nhat cua f: chi tra ve cua khi tat ca dong y (khong dua vao thu tu mang)
  const dauNhau = (arr, f) => { const m = Math.max(...arr.map(f)); return arr.filter((c) => m - f(c) < 1e-9); };
  const chung = (arr) => (arr.every((c) => c.p > 0.5) ? 'B' : arr.every((c) => c.p < 0.5) ? 'P' : null);
  if (Math.abs(pm - 0.5) >= 0.004) phia = pm > 0.5 ? 'B' : 'P';
  else {
    const lech = ds.filter((c) => Math.abs(c.p - 0.5) > 1e-9);
    if (lech.length) {
      const top = dauNhau(lech, (c) => Math.abs(c.p - 0.5));
      phia = chung(top) || chung(dauNhau(top, (c) => c.n)); // manh ngang nhau ma nguoc chieu: xet so mau
      if (phia) tie_break = 'max_signal';
    } else if (ds.length) { // moi p = 0.5: khong co chieu de theo, chi ghi nhan so mau; cua lay theo prior
      tie_break = 'max_n'; tie_break_n = Math.max(...ds.map((c) => c.n)); phia = P0B > 0.5 ? 'B' : 'P';
    }
    if (!phia) { tie_break = 'prior_banker'; phia = P0B > 0.5 ? 'B' : 'P'; }
  }
  const pB = clamp(pNhin + (P0B - 0.5), 0.36, 0.66), prob = phia === 'B' ? pB : 1 - pB;
  const cung = ds.filter((c) => (c.p > 0.5 ? 'B' : 'P') === phia).length;
  const out = { phia, pB, prob, n, cung, tong: ds.length, top: ds.slice(0, 6), perf, w, tie_break, tie_break_n };
  cache.set(ck, out); if (cache.size > 1000) cache.delete(cache.keys().next().value);
  return out;
}

/* ================= HOA ================= */
const newTie = () => ({ ctr: {}, q: [], calls: 0, hit: 0, lotQ: 0.88 });
function gapFromTie(s) { let g = 0; while (g < s.length && s[s.length - 1 - g] !== 'T') g++; return g; }
const tieKeys = (seq) => { const g = gapFromTie(seq); return ['g:' + (g < 3 ? g : g < 8 ? 3 : g < 16 ? 8 : 16), 'n:' + Math.min(4, seq.slice(-20).split('T').length - 1)]; };
function tieEst(M, seq) {
  const ps = tieKeys(seq).map((k) => { const c = M.tie.ctr[k] || [0, 0]; return (c[1] + 200 * P0T) / (c[0] + 200); });
  return (ps[0] + ps[1]) / 2;
}
function tieLot(M, p) {
  if (M.tie.q.length < 100 || p < NGUONG_HOA) return false;
  const s = [...M.tie.q].sort((a, b) => a - b);
  return p > s[Math.floor(clamp(M.tie.lotQ, 0, 0.99) * s.length)];
}

/* ================= MO HINH LUU TRU ================= */
const SC = ['n', 'hit', 'bh', 'll', 'llB', 'br', 'brB', 'dB', 'dP', 'dsum', 'kpush', 'tn', 'tz'];
function newModel() {
  return { ver: 13, sc: Object.fromEntries(SC.map((k) => [k, 0])), an: AN.map(() => ({ n: 0, h: 0 })), tails: {}, hands: 0, since: Date.now(), tie: newTie() };
}
function cleanModel(raw) {
  const M = newModel();
  if (!raw || typeof raw !== 'object') return M;
  for (const [b, t] of Object.entries(raw.tails || {}).slice(0, 200))
    if (/^[A-Z0-9_-]{1,12}$/.test(b) && /^[BPT]{0,120}$/.test(t)) M.tails[b] = t;   // giu de khong hoc trung
  if (raw.ver !== 13) return M;
  SC.forEach((k) => { M.sc[k] = num(raw.sc && raw.sc[k]); });
  if (Array.isArray(raw.an) && raw.an.length === AN.length) M.an = raw.an.map((a) => ({ n: num(a && a.n), h: num(a && a.h) }));
  const t = raw.tie || {};
  for (const [k, c] of Object.entries(t.ctr || {}).slice(0, 100)) if (/^[gn]:\d{1,2}$/.test(k) && Array.isArray(c)) M.tie.ctr[k] = [Math.max(0, num(c[0])), Math.max(0, num(c[1]))];
  M.tie.q = Array.isArray(t.q) ? t.q.slice(-500).map(num) : [];
  M.tie.calls = num(t.calls); M.tie.hit = num(t.hit); M.tie.lotQ = num(t.lotQ) || 0.88;
  M.hands = num(raw.hands); M.since = num(raw.since) || Date.now();
  return M;
}

function analyze(M, seq) {
  const a = phanTich(seq), nt = String(seq).replace(/T/g, '');
  return { nt, last: nt.slice(-1), rows: a.top, pBn: a.pB, lean: a.pB, side: a.phia, x: [1, logit(a.pB), 0] };
}
function decideCode(M, A) { return { code: A.side, side: A.side, lot: false, tOnly: false, sideLot: A.side }; }

function learnHand(M, prefix, ch) {
  const sc = M.sc, A = phanTich(prefix);
  M.hands++; sc.tn++;
  const pt = tieEst(M, prefix), T = ch === 'T' ? 1 : 0;
  if (tieLot(M, pt)) { M.tie.calls++; M.tie.hit += T; }
  M.tie.q.push(+pt.toFixed(5)); if (M.tie.q.length > 500) M.tie.q.shift();
  for (const k of tieKeys(prefix)) { const c = M.tie.ctr[k] || [0, 0]; M.tie.ctr[k] = [c[0] + 1, c[1] + T]; }
  if (ch === 'T') { sc.tz++; sc.kpush++; return; }
  const y = ch === 'B' ? 1 : 0, p = clamp(A.pB, 0.02, 0.98);
  sc.n++; sc.hit += A.phia === ch ? 1 : 0; sc.bh += y;
  if (A.phia === 'B') sc.dB++; else { sc.dP++; sc.dsum += y ? -1 : 1; }
  sc.ll -= Math.log(y ? p : 1 - p); sc.llB -= Math.log(y ? P0B : 1 - P0B);
  sc.br += (p - y) ** 2; sc.brB += (P0B - y) ** 2;
  A.top.forEach((c) => { const i = AN.indexOf(c.nm); M.an[i].n++; if ((c.p >= 0.5 ? 1 : 0) === y) M.an[i].h++; });
}

// tim phan moi cua chuoi so voi lan truoc (nguon co the cat dau). -1 = hop bai moi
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

// "suy nghi": chi ke lai so lieu co that, khong doi cua da chon
function suyNghi(seq, A) {
  const s = String(seq || '').replace(/[^BPT]/g, '').slice(-160);
  const b = A.top.filter((c) => c.p > 0.5), p = A.top.filter((c) => c.p < 0.5);
  let n = 0, d = 0; // cham lai tung van trong chuoi nay, moi lan chi nhin cac van truoc do
  for (let i = 0; i < s.length; i++) if (s[i] !== 'T') { n++; d += phanTich(s.slice(0, i)).phia === s[i] ? 1 : 0; }
  const ke = (c) => c.ten + ' (' + Math.round(Math.max(c.p, 1 - c.p) * 100) + '%, ' + c.n + ' mẫu)';
  const out = ['Quan sát: ' + A.n + ' ván không tính Hòa.'];
  if (b.length) out.push('Ủng hộ Banker: ' + b.map(ke).join('; '));
  if (p.length) out.push('Ủng hộ Player: ' + p.map(ke).join('; '));
  if (b.length && p.length) out.push('Các góc nhìn đang mâu thuẫn nhau.');
  out.push('Chọn ' + (A.phia === 'B' ? 'Banker' : 'Player') + (A.tie_break ? ' (cân bằng, phân xử: ' + A.tie_break + ')' : ' theo tổng hợp có trọng số') + '.');
  out.push(n ? 'Tự chấm trên chuỗi này: đúng ' + d + '/' + n + ' ván.' : 'Chưa có ván nào để tự chấm.');
  return out;
}

// goi ten cac dang cau dang co (chi mo ta, khong du doan)
function nhanDangCau(seq) {
  const s = String(seq || '').replace(/[^BP]/g, '').slice(-160), n = s.length, ra = [];
  if (n < 4) return ['Chưa đủ ván để nhận dạng'];
  const c = s.match(/B+|P+/g).map((x) => x.length), m = c.length, cuoi = c[m - 1], ben = s[n - 1] === 'B' ? 'Banker' : 'Player';
  if (cuoi >= 4) ra.push('Bệt ' + ben + ' ' + cuoi + ' tay');
  if (m >= 2 && cuoi < 3 && c[m - 2] >= 4) ra.push('Vừa gãy bệt ' + c[m - 2] + ' tay');
  let k = 1; while (k < m && c[m - 1 - k] === 1) k++;
  if (cuoi === 1 && k >= 4) ra.push('Cầu 1-1, ' + k + ' cột');
  // cot xen ke a-b (2-2, 3-3, 1-2, 1-3...), cot cuoi co the con dang chay
  const xong = c.slice(0, -1).slice(-4);
  if (xong.length === 4 && xong[0] === xong[2] && xong[1] === xong[3] && xong[0] + xong[1] > 2 && cuoi <= xong[0]) ra.push('Cầu ' + xong[0] + '-' + xong[1]);
  const t = c.slice(-4);
  if (m >= 4 && t.every((v, i) => !i || v > t[i - 1])) ra.push('Cột dài dần ' + t.join('-'));
  if (m >= 4 && t.every((v, i) => !i || v < t[i - 1])) ra.push('Cột ngắn dần ' + t.join('-'));
  for (let p = 3; cuoi < 4 && k < 4 && p <= 8 && n >= p * 2; p++) if (s.slice(-p) === s.slice(-2 * p, -p)) { ra.push('Lặp chu kỳ ' + p + ' tay: ' + s.slice(-p)); break; }
  const w = s.slice(-20), nb = w.split('B').length - 1, ty = Math.max(nb, w.length - nb) / w.length;
  if (w.length >= 10 && ty >= 0.65) ra.push('Nghiêng ' + (nb * 2 > w.length ? 'Banker ' : 'Player ') + Math.round(ty * 100) + '% trong ' + w.length + ' tay');
  return ra.length ? ra : ['Cầu loạn, không theo dạng nào'];
}

function predictNext(M, seq, _len, opt = {}) {
  const A = phanTich(seq), side = A.phia, gate = gateOf(M), gap = gapFromTie(seq);
  if (opt.lotQ) M.tie.lotQ = opt.lotQ;
  const pT = tieEst(M, seq), lot = false; // luat cung: lot luon false
  const name = side === 'B' ? 'banker' : 'player', tile = Math.round(A.prob * 1000) / 10;
  const huong = (c) => (c.p > 0.5 ? 'B' : 'P');
  const why = A.top.slice(0, 3).map((c) => c.ten + ': nghiêng ' + (huong(c) === 'B' ? 'Banker' : 'Player') + ' ' + Math.round(Math.max(c.p, 1 - c.p) * 100) + '%');
  why.push(A.n < 6 ? 'Mới có ' + A.n + ' ván, độ chắc thấp.' : '% là ước tính; kết quả mỗi ván vẫn ngẫu nhiên.');
  if (lot) why.unshift('Lót Hòa: ước tính ' + (pT * 100).toFixed(1) + '% (nền 9.5%)');
  const pB = (1 - pT) * A.pB, pP = (1 - pT) * (1 - A.pB);
  return {
    code: lot ? side + 'T' : side, name: lot ? name + ' tie' : name, tile, tile_ghi: 'xac suat uoc tinh phia chon thang (Hoa = hu)',
    dongthuan: A.tong ? Math.round(A.cung / A.tong * 100) : 50, chonXs: A.prob, che_do: PICK_MODE, gate, gap, why, lot, tOnly: false, phia: side, nguon: 'bcr_v13', suyNghi: suyNghi(seq, A), cau: nhanDangCau(seq), tie_break: A.tie_break, tie_break_n: A.tie_break_n,
    muc: 'thap', tieR: 0.5, ngau_nhien: !gate.open, tinHieuHoa: lot, pT: +pT.toFixed(4), pP: +pP.toFixed(4), pB: +pB.toFixed(4),
    hoa: { du_kien: +pT.toFixed(4), nen: P0T, vuot_nen: +(pT / P0T).toFixed(3), nguong_lot: +(TIE_LIFT * P0T).toFixed(4), gap, t20: seq.slice(-20).split('T').length - 1, tin_hieu: lot, lot, t_only: false, phia_di_kem: null, ly_do_phia: null },
    analysts: A.top.map((c) => ({ nm: c.nm, ten: c.ten, khoa: c.khoa, n: c.n, huong: huong(c), luc: +((c.p - 0.5) * c.w).toFixed(4) })),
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
  const base = s.dB * P0B + s.dP * (1 - P0B), z = s.n ? (s.hit - base) / Math.sqrt(s.n * 0.25) : 0, edge = s.n ? (s.llB - s.ll) / s.n : 0;
  const none = { n: 0, hit: 0, acc: null };
  return {
    n: s.n, hands: M.hands, contexts: AN.length, since: M.since,
    vsBanker: { gate: gateOf(M), gain: s.dsum, dP: s.dP, accBanker: f(s.bh), mode: PICK_MODE },
    acc: f(s.hit), accFree: f(s.hit), picksB: s.dB, picksP: s.dP, accBaseline: f(base), push: s.kpush, cover: none, tieOnly: none,
    z: +z.toFixed(2), logLoss: f(s.ll), logLossBase: f(s.llB), edgeLL: +edge.toFixed(5), brier: f(s.br), brierBase: f(s.brB),
    analysts: AN.map((a, i) => { const x = M.an[i]; return { ten: LABEL[a], w: +(1 / AN.length).toFixed(3), n: x.n, acc: x.n ? +(x.h / x.n).toFixed(4) : null, z: x.n ? +((x.h - x.n / 2) / Math.sqrt(x.n / 4)).toFixed(2) : 0 }; }),
    tie: { n: s.tn, rate: s.tn ? +(s.tz / s.tn).toFixed(4) : null, z: 0, logLoss: null, logLossBase: null, analysts: [], calls: M.tie.calls, hit: M.tie.hit }, calibration: [],
    verdict: s.n < 500 ? 'Đang thu thập dữ liệu (' + s.n + '/500 ván)' : (z > 2.58 && edge > 0 ? 'Có tín hiệu thống kê, cần kiểm chứng thêm.' : 'Chưa phát hiện lợi thế so với nền. Kết quả mỗi ván vẫn ngẫu nhiên.'),
  };
}

module.exports = { PICK_MODE, gateOf, newModel, cleanModel, learnTable, learnHand, predictNext, scoreOf, judge, align, analyze, decideCode, P0B, P0T, AN, TN, LABEL, TIE_LIFT, phanTich };

/* ================= DEM BAI (8 bo, luat rut bai chuan) ================= */
const NEN = { b: 0.458597, p: 0.446247, t: 0.095156 };
const DAY_BAI = () => [128, 32, 32, 32, 32, 32, 32, 32, 32, 32];
const caiRut = (b, k) => b <= 2 || (b === 3 && k !== 8) || (b === 4 && k >= 2 && k <= 7) || (b === 5 && k >= 4 && k <= 7) || (b === 6 && (k === 6 || k === 7));
function xacSuat(c) { // c[v] = so la con lai co diem v
  const dem0 = c.slice();
  if (dem0.reduce((a, v) => a + v, 0) < 20) return NEN;
  const out = { b: 0, p: 0, t: 0, s6: 0, lbc: 0, lbp: 0, tn: 0, ev6: 0, evLbc: 0, evLbp: 0 };
  let con = dem0.reduce((a, v) => a + v, 0);
  const rut = (w, f) => {
    for (let v = 0; v < 10; v++) {
      if (dem0[v] <= 0) continue;
      const q = w * dem0[v] / con; dem0[v]--; con--; f(v, q); dem0[v]++; con++;
    }
  };
  // Long Bao: tu nhien thang 1:1, tu nhien hoa tra tien; thang thuong cach 9/8/7/6/5/4 diem tra 30/10/6/4/2/1
  const TRA_LB = { 9: 30, 8: 10, 7: 6, 6: 4, 5: 2, 4: 1 };
  const evLb = (thang, thua, tn) => tn ? (thang > thua ? 1 : thang === thua ? 0 : -1) : (TRA_LB[thang - thua] || -1);
  const chot = (p, b, w, tn, bRut) => {
    out.ev6 += w * (b === 6 && b > p ? (bRut ? 20 : 12) : -1);
    out.evLbc += w * evLb(b, p, tn); out.evLbp += w * evLb(p, b, tn);
    out[b > p ? 'b' : p > b ? 'p' : 't'] += w;
    if (tn) out.tn += w;
    if (b === 6 && b > p) out.s6 += w;
    if (b !== p && (tn || Math.abs(b - p) >= 4)) out[b > p ? 'lbc' : 'lbp'] += w;
  };
  rut(1, (a, w1) => rut(w1, (x, w2) => rut(w2, (d, w3) => rut(w3, (e, w4) => {
    const p = (a + d) % 10, b = (x + e) % 10;
    if (p >= 8 || b >= 8) return chot(p, b, w4, true);
    if (p >= 6) return b <= 5 ? rut(w4, (k, w) => chot(p, (b + k) % 10, w, false, true)) : chot(p, b, w4);
    rut(w4, (k, w5) => (caiRut(b, k) ? rut(w5, (m, w) => chot((p + k) % 10, (b + m) % 10, w, false, true)) : chot((p + k) % 10, b, w5)));
  }))));
  return out;
}
const HANG = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const hangLa = (s) => String(s).split('-').map((x) => HANG.indexOf((x.match(/^(10|[A2-9JQK])/) || [])[1])).filter((i) => i >= 0);
const diemHang = (i) => (i < 9 ? i + 1 : 0);
const tongDiem = (a) => a.reduce((x, i) => x + diemHang(i), 0) % 10;
const phanTram = (x) => +(x * 100).toFixed(2);
let gocBai = null;
function demBai(h, con, cai, len, xao) {
  if (!h || xao || len < h.len) h = { c: DAY_BAI(), van: 0, r: Array(13).fill(32), key: '', len: 0, kq: null, dung: (h && h.dung) || 0, tong: (h && h.tong) || 0 };
  h.len = len;
  const key = con + '|' + cai, P = hangLa(con), B = hangLa(cai);
  if (key === h.key || P.length < 2 || B.length < 2) return h;
  h.key = key;
  const thang = tongDiem(B) > tongDiem(P) ? 'B' : tongDiem(P) > tongDiem(B) ? 'P' : 'T';
  if (h.kq && h.kq.nghieng && thang !== 'T') { h.tong++; h.dung += h.kq.nghieng === thang ? 1 : 0; }
  for (const i of P.concat(B)) { const v = diemHang(i); if (h.c[v] > 0) h.c[v]--; if (h.r[i] > 0) h.r[i]--; }
  h.van++;
  const x = xacSuat(h.c);
  const nghieng = x.b - NEN.b >= x.p - NEN.p ? 'B' : 'P';
  const chinh = nghieng; // du doan chinh chi B/P, Hoa chi la lot
  const tile = (chinh === 'B' ? x.b : x.p) / (x.b + x.p);
  const N = h.r.reduce((a, v) => a + v, 0), doiP = N > 1 ? h.r.reduce((a, v) => a + v * (v - 1), 0) / (N * (N - 1)) : 0;
  if (!gocBai) gocBai = xacSuat(DAY_BAI());
  // ev: lai/lo trung binh tren 1 don vi cuoc (null = khong tinh). bao: xac suat tang >= 5% so voi bo bai moi
  const muc = (ten, tra, v, goc, ev) => ({ ten, tra, pt: phanTram(v), doi: phanTram(v / goc - 1),
    ev: ev === undefined ? null : phanTram(ev), bao: v / goc >= 1.05, coLoi: ev > 0 });
  const doiGoc = 13 * 32 * 31 / (416 * 415);
  h.kq = { chinh, nghieng, lotHoa: x.t >= NGUONG_HOA, tile: Math.round(tile * 100), cai: phanTram(x.b), con: phanTram(x.p), hoa: phanTram(x.t), la: 416 - N, van: h.van,
    phu: [muc('Con đôi', '1:11', doiP, doiGoc, 12 * doiP - 1), muc('Cái đôi', '1:11', doiP, doiGoc, 12 * doiP - 1), muc('Điểm 6 may mắn', '1:12/20', x.s6, gocBai.s6, x.ev6),
      muc('Con Long Bảo', '1:1-30', x.lbp, gocBai.lbp, x.evLbp), muc('Cái Long Bảo', '1:1-30', x.lbc, gocBai.lbc, x.evLbc), muc('Bài 8/9', '', x.tn, gocBai.tn)] };
  // keo phu dang chu y, xep keo co loi len truoc
  h.kq.duDoanPhu = h.kq.phu.filter((m) => m.bao || m.coLoi).sort((a, b) => b.coLoi - a.coLoi || b.doi - a.doi);
  return h;
}
function suKien(con, cai) {
  const hp = hangLa(con), hb = hangLa(cai);
  if (hp.length < 2 || hb.length < 2) return null;
  const p = tongDiem(hp), b = tongDiem(hb), tn = (a) => a.length === 2 && tongDiem(a) >= 8;
  const lb = (thang, thua, a) => thang > thua && (tn(a) || (!tn(hp) && !tn(hb) && thang - thua >= 4));
  return { p, b, kq: p > b ? 'P' : b > p ? 'B' : 'T', doiCon: hp[0] === hp[1], doiCai: hb[0] === hb[1],
    diem6: b === 6 && b > p, longBaoCon: lb(p, b, hp), longBaoCai: lb(b, p, hb), tuNhien: tn(hp) || tn(hb) };
}

/* ================= TONG HOP ================= */
function tongHop(chuoi, bai, dai) { // bai: { phia, dung, n } · dai: trong so dai han cho 9 goc nhin
  const s = String(chuoi).replace(/[^BPT]/g, '');
  if (!/[BP]/.test(s)) return null;
  const A = phanTich(s, dai);
  let pB = A.pB, phia = A.phia;
  if (bai && (bai.phia === 'B' || bai.phia === 'P')) { // la bai con lai: anh huong that rat nho
    const tin = clamp(((bai.dung || 0) + 5) / ((bai.n || 0) + 10) - 0.5, 0, 0.1);
    pB = clamp(pB + (bai.phia === 'B' ? 1 : -1) * (0.005 + tin * 0.3), 0.36, 0.66);
    if (Math.abs(A.pB - P0B) < 0.01) phia = bai.phia;
  }
  return { phia, tile: Math.round((phia === 'B' ? pB : 1 - pB) * 100), cung: A.cung + (bai && bai.phia === phia ? 1 : 0), tong: A.tong + (bai ? 1 : 0) };
}

/* ================= THONG KE + KIEM DINH ================= */
const LY_THUYET = { B: NEN.b, P: NEN.p, T: NEN.t };
const tl = (a, n) => (n ? +(a / n * 100).toFixed(1) : null);
const dem = (s) => ({ n: s.length, B: s.split('B').length - 1, P: s.split('P').length - 1, T: s.split('T').length - 1 });
function khoangTin(dung, n) {
  if (!n) return null;
  const p = dung / n, z = 1.96, d = 1 + z * z / n, m = (p + z * z / (2 * n)) / d, r = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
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
  const cuoi = bet[bet.length - 1] || '', mau = [];
  if (/(BP){3}$|(PB){3}$/.test(nt)) mau.push('cầu 1-1');
  if (/(BBPP){2}$|(PPBB){2}$/.test(nt)) mau.push('cầu 2-2');
  if (cuoi.length >= 4) mau.push('bệt ' + cuoi.length + ' ' + (cuoi[0] === 'B' ? 'Cái' : 'Con'));
  const chi = Object.keys(LY_THUYET).reduce((a, k) => a + (d[k] - d.n * LY_THUYET[k]) ** 2 / (d.n * LY_THUYET[k]), 0);
  const nua = Math.floor(s.length / 2), a = dem(s.slice(0, nua)), b = dem(s.slice(nua));
  const dai = Math.max(0, ...bet.map((r) => r.length)), batThuong = [];
  if (d.n >= 30 && chi > 5.99) batThuong.push('tỉ lệ B/P/T lệch đáng kể so với lý thuyết');
  if (dai >= 9) batThuong.push('có chuỗi bệt ' + dai + ' tay');
  return { hopLe: true, tong: d, tile: { B: tl(d.B, d.n), P: tl(d.P, d.n), T: tl(d.T, d.n) }, betDaiNhat: dai, phanBoBet: doDai, chuyenDoi: chuyen, cuaSo, mau,
    onDinh: d.n < 30 ? { danhGia: 'chưa đủ mẫu' } : { chiBinhPhuong: +chi.toFixed(2), lechNuaDauCuoiB: +((b.B / b.n - a.B / a.n) * 100).toFixed(1), danhGia: chi > 5.99 ? 'lệch so với lý thuyết' : 'trong mức dao động bình thường' }, batThuong };
}
function kiemDinh(chuoi) {
  const s = String(chuoi).replace(/[^BPT]/g, ''); let e = 0, c = 0, n = 0, truoc = '';
  for (let t = 0; t < s.length; t++) {
    if (s[t] === 'T') continue;
    if (t >= 6 && truoc) { const k = tongHop(s.slice(0, t)); if (k) { n++; e += k.phia === s[t] ? 1 : 0; c += truoc === s[t] ? 1 : 0; } }
    truoc = s[t];
  }
  return { thuatToan: ketLuan(e, n), theoVanTruoc: ketLuan(c, n) };
}
const GIOI_HAN = ['Mỗi ván baccarat gần như độc lập: lịch sử không cho biết chắc ván sau.', 'Một hộp bài là mẫu nhỏ, khoảng tin cậy rộng.', '% trên dự đoán là ước tính thống kê, không phải cam kết thắng.', 'Dữ liệu chỉ đúng bằng nguồn API cung cấp.'];

/* ================= TRI NHO DAI HAN (moi ban) ================= */
const MIN_MAU = 200;
const soMoi = () => ({ v: 13, n: 0, d: Array(9).fill(0), m: Array(9).fill(0), moi: 0, goc: 0, tu: Date.now() });
function trongSoDai(so) {
  if (!so || so.v !== 13 || !Array.isArray(so.m)) return null;
  return so.m.map((m, i) => (m < MIN_MAU ? 1 : clamp(1 + ((so.d[i] + 100) / (m + 200) - 0.5) * 4, 0.6, 1.4)));
}
const dungChinh = (so) => !!so && so.v === 13 && so.n >= MIN_MAU && so.moi >= so.goc;
function hocDaiHan(so, truoc, kq) {
  const s = String(truoc).replace(/[^BPT]/g, '');
  if ((kq !== 'B' && kq !== 'P') || s.replace(/T/g, '').length < 6) return so;
  so = so && so.v === 13 && Array.isArray(so.m) && so.m.length === 9 ? so : soMoi();
  const A = phanTich(s), goc = A.phia, moi = phanTich(s, trongSoDai(so)).phia, giu = 0.999; // cham TRUOC khi cap nhat
  so.n++; so.goc = so.goc * giu + (goc === kq ? 1 : 0); so.moi = so.moi * giu + (moi === kq ? 1 : 0);
  for (const c of A.top) { const i = AN.indexOf(c.nm); if (Math.abs(c.p - 0.5) < 1e-9) continue; so.m[i] = so.m[i] * giu + 1; so.d[i] = so.d[i] * giu + ((c.p > 0.5 ? 'B' : 'P') === kq ? 1 : 0); }
  return so;
}
function baoCaoDai(so) {
  if (!so) return { van: 0, dangApDung: false, cach: [] };
  const w = trongSoDai(so) || Array(9).fill(1), tong = (1 - Math.pow(0.999, so.n || 0)) / 0.001;
  return { van: so.n || 0, tu: so.tu, can: MIN_MAU, dangApDung: dungChinh(so), banGoc: tl(so.goc, tong), banChinh: tl(so.moi, tong),
    cach: VIEWS.map(([, ten], i) => ({ ten, tile: tl((so.d || [])[i], (so.m || [])[i]), trongSo: +w[i].toFixed(2) })) };
}
Object.assign(module.exports, { demBai, xacSuat, suKien, tongHop, thongKeLichSu, kiemDinh, ketLuan, GIOI_HAN, hocDaiHan, trongSoDai, dungChinh, baoCaoDai });
