'use strict';
// ENGINE TX v3 - tron thich nghi: moi "cach doc" dua ra xac suat Tai, bo tron TU HOC trong so
// (ke ca trong so am = doc nguoc) sau moi phien. Khong random, khong phia mac dinh,
// khong giu phia cu, khong ep doi cua. Tinh lai tu lich su cua chinh ban do.
// Xuc xac cong bang thi khong thuat toan nao thang lau dai qua ~50%.
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const logit = (p) => Math.log(p / (1 - p));
const NAMES = ['sau 1 phiên', 'sau 2 phiên', 'sau 3 phiên', 'sau 4 phiên', 'sau 5 phiên', 'độ dài bệt', 'nhịp bệt trước',
  'cầu 1-1', 'cầu 2-2', 'cầu 3-3', 'tần suất 10', 'tần suất 30', 'tần suất 100', 'sau tổng điểm', 'sau 2 tổng điểm', 'chẵn lẻ tổng', 'mặt xúc xắc ván trước', 'độ đảo cầu'];

const CHE_DO = [ { ten: 'nhanh', lr: 0.09, dec: 0.88 }, { ten: 'vừa', lr: 0.04, dec: 0.95 }, { ten: 'ổn định', lr: 0.02, dec: 0.99 } ];
function core(s, totals, cfg, faces = []) {
  const L = s.length, y = [...s].map((c) => (c === 'T' ? 1 : 0));
  const off = L - totals.length, tong = (i) => (i >= off && i >= 0 ? totals[i - off] : undefined);
  const tab = new Map(), w = NAMES.map(() => 0), hits = [], recent = NAMES.map(() => []);
  let run = 0, prevRun = 0;
  const dec = [];
  // chan bam 1 cua: 6 lenh lien cung phia ma ket qua that gan day khong nghieng ro ve phia do -> sang cua kia
  const chan = (t, d) => {
    if (dec.length < 6 || !dec.slice(-6).every((v) => v === d)) return d;
    const a = y.slice(Math.max(0, t - 16), t), share = a.filter((v) => (v === 1) === d).length / a.length;
    return share >= 0.69 ? d : !d;
  };
  const keys = (t) => {                       // chi dung du lieu truoc t
    const k = [];
    for (let n = 1; n <= 5; n++) k.push(t >= n ? 'c' + s.slice(t - n, t) : null);
    const last = t ? s[t - 1] : '';
    k.push(t ? 'r' + Math.min(run, 8) : null, t ? 'm' + Math.min(run, 4) + ',' + Math.min(prevRun, 4) : null);
    for (const p of [2, 4, 6]) { let n = 0; while (t > p && n + p < t && s[t - 1 - n] === s[t - 1 - n - p]) n++; k.push(n ? 'p' + p + ':' + Math.min(n, 6) + (y[t - p] === y[t - 1] ? 'f' : 'd') : null); }
    for (const n of [10, 30, 100]) { const a = s.slice(Math.max(0, t - n), t); k.push(a ? 'f' + n + ':' + Math.round((a.split('T').length - 1) / a.length * 6) : null); }
    const a = tong(t - 1), b = tong(t - 2);
    k.push(a === undefined ? null : 'a' + a + last, a === undefined || b === undefined ? null : 'b' + Math.round((a + b) / 4));
    const f = faces[t - 1 - (L - faces.length)], q = s.slice(Math.max(0, t - 8), t);
    let dao = 0; for (let i = 1; i < q.length; i++) if (q[i] !== q[i - 1]) dao++;
    k.push(a === undefined ? null : 'e' + (a % 2) + last, f ? 'x' + [...f].sort().join('') .slice(1) : null, t > 1 ? 'd' + dao + last : null);
    return k;
  };
  // bang dem co quen dan -> cau doi thi doi theo
  const prob = (k) => { const c = k && tab.get(k); return c ? (c[0] + 0.6) / (c[1] + 1.2) : 0.5; };
  const mix = (k) => { const x = k.map((key) => logit(clamp(prob(key), 0.08, 0.92))); const z = x.reduce((a, v, j) => a + v * w[j], 0); return { x, z, p: 1 / (1 + Math.exp(-z)) }; };
  for (let t = 0; t < L; t++) {
    const k = keys(t), m = mix(k);
    if (t) { const d = chan(t, m.z !== 0 ? m.z > 0 : y[t - 1] === 1); dec.push(d); hits.push(d === (y[t] === 1) ? 1 : 0); }
    const err = y[t] - m.p;
    for (let j = 0; j < w.length; j++) {
      w[j] = clamp(w[j] * 0.995 + cfg.lr * err * m.x[j], -1.5, 1.5);
      if (m.x[j]) recent[j].push((m.x[j] > 0) === (y[t] === 1) ? 1 : 0);
      if (k[j]) { const c = tab.get(k[j]) || [0, 0]; tab.set(k[j], [c[0] * cfg.dec + y[t], c[1] * cfg.dec + 1]); }
    }
    if (t && y[t] === y[t - 1]) run++; else { prevRun = run; run = 1; }
  }
  const m = mix(keys(L));
  // hoa tuyet doi (chua co bang chung nao): di theo phien vua ra, khong co phia co dinh
  const T = chan(L, m.z !== 0 ? m.z > 0 : y[L - 1] === 1);
  return { T, p: m.p, x: m.x, w, hits, recent };
}

function match(s, p) { let m = 0; while (m + p < s.length && s[s.length - 1 - m] === s[s.length - 1 - m - p]) m++; return Math.min(1, m / 6); }
// thong ke theo form: ti le 10/30/tat ca, cau dang chay, so mau, do lech tong va xuc xac
function thongKe(s, totals, faces) {
  const tl = (k) => { const a = s.slice(-k); return { tai: a.split('T').length - 1, n: a.length }; };
  const bet = s.match(/(T+|X+)$/)[0].length;
  let cau = bet >= 3 ? 'bệt ' + bet : 'chưa rõ cầu';
  if (bet < 4) for (const [p, ten] of [[2, '1-1'], [4, '2-2'], [6, '3-3']]) if (match(s, p) >= (p === 2 ? 0.66 : 1)) { cau = 'cầu ' + ten; break; }
  const k = s.slice(-3); let mau = 0;
  for (let i = 0; i + 3 < s.length; i++) if (s.substr(i, 3) === k) mau++;
  const f = faces.flat();
  return { t10: tl(10), t30: tl(30), all: tl(s.length), cau, mau,
    tb: totals.length ? +(totals.reduce((a, b) => a + b, 0) / totals.length).toFixed(2) : null, so_tong: totals.length,
    mat: [1,2,3,4,5,6].map((m) => (f.length ? Math.round(f.filter((x) => x === m).length / f.length * 100) : 0)) };
}



function analyze(hist, totals = [], faces = []) {
  const s = String(hist).replace(/[^TX]/g, '').slice(-400);
  if (!s) return null;
  const tg = totals.map(Number).filter(Number.isFinite), diem = (a) => a.slice(-60).reduce((x, v) => x + v, 0);
  const all = CHE_DO.map((c) => Object.assign(core(s, tg, c, faces), { ten: c.ten }));
  // chon che do dung nhat; bang diem nhau thi lay theo da so, khong che do nao duoc uu tien
  const best = Math.max(...all.map((x) => diem(x.hits))), top = all.filter((x) => diem(x.hits) === best);
  const da_so = top.filter((x) => x.T).length * 2 === top.length ? s[s.length - 1] === 'T' : top.filter((x) => x.T).length * 2 > top.length;
  const R = top.find((x) => x.T === da_so), T = R.T;
  const theo = NAMES.map((n, j) => ({ n: (R.w[j] < 0 ? 'ngược ' : '') + n, j, c: R.w[j] * R.x[j] }))
    .filter((v) => (T ? v.c > 0 : v.c < 0)).sort((a, b) => Math.abs(b.c) - Math.abs(a.c)).slice(0, 3);
  const g = R.hits.slice(-30), g50 = R.hits.slice(-50), sum = (a) => a.reduce((x, v) => x + v, 0);
  const ly_do = theo.map((v) => { const r = R.recent[v.j].slice(-30); return v.n + ' (' + (R.w[v.j] < 0 ? r.length - sum(r) : sum(r)) + '/' + r.length + ')'; }).join(', ') || 'theo phiên vừa ra';
  return {
    ...thongKe(s, totals, faces), do_nhay: R.ten, che_do: (() => { const a = s.slice(-12); let d = 0; for (let i = 1; i < a.length; i++) if (a[i] !== a[i - 1]) d++; const r = a.length > 1 ? d / (a.length - 1) : 0.5; return r >= 0.62 ? 'ĐẢO' : r <= 0.38 ? 'BỆT' : 'LẪN'; })(),
    dong_thuan: NAMES.filter((n, j) => (T ? R.w[j] * R.x[j] > 0 : R.w[j] * R.x[j] < 0)).length + '/' + R.x.filter((v) => v).length,
    manh: 'đúng ' + sum(g) + '/' + g.length, chuyen_gia: NAMES.map((n, j) => ({ ten: n, w: +R.w[j].toFixed(2), ngược: R.w[j] < 0 })).filter((x) => x.w !== 0), ghi_chu: null,
    du_doan: T ? 'Tài' : 'Xỉu', xac_suat: Math.round((T ? R.p : 1 - R.p) * 100) + '%',
    phan_tich: 'Nghiêng ' + (T ? 'Tài' : 'Xỉu') + ' theo: ' + ly_do, ly_do, so_phien: s.length,
    ty_le_do: { n30: g.length, dung30: sum(g), n50: g50.length, dung50: sum(g50) },
  };
}

// VI SICBO: 9 cach phan tich, moi cach tu cham diem tren lich su cua chinh ban; cach nao dung hon thi co tieng noi lon hon.
// nho bo vi cua phien truoc (theo dung lich su cua tung ban) de phien sau trung toi da 1 con
const nho = new Map();
const khoa = (a, side) => a.slice(-30).join() + side;
function vi(totals, side) {
  const h = totals.map(Number).filter((t) => t >= 3 && t <= 18).slice(-300);
  if (!h.length || !side) return [];
  for (const s of ['Tài', 'Xỉu']) {
    if (nho.has(khoa(h, s))) continue;
    nho.set(khoa(h, s), chonVi(h, s, nho.get(khoa(h.slice(0, -1), s)) || []));
    if (nho.size > 3000) nho.delete(nho.keys().next().value);
  }
  return [...nho.get(khoa(h, side))];
}
function chonVi(totals, side, truoc, lui = 2) {
  const h = totals.map(Number).filter((t) => t >= 3 && t <= 18).slice(-300), L = h.length;
  if (!L || !side) return [];
  const cach = [0,0,0,1,3,6,10,15,21,25,27,27,25,21,15,10,6,3,1], e = (t) => cach[t] / 216;
  const list = side === 'Tài' ? [11,12,13,14,15,16,17] : [4,5,6,7,8,9,10], all = [3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18];
  const big = (t) => t >= 11;
  // do "vuot muc binh thuong" cua tung tong trong mot nhom van
  const lift = (ids, w = () => 1) => { const d = {}; let n = 0; for (const i of ids) { const k = w(i); d[h[i]] = (d[h[i]] || 0) + k; n += k; } return (t) => ((d[t] || 0) + 12 * e(t)) / (n + 12) / e(t); };
  const methods = (m) => {                 // chi dung h[0..m-1]
    const ids = Array.from({ length: m }, (_, i) => i), last = h[m - 1], prev = h[m - 2];
    const loc = (f) => lift(ids.filter((i) => i > 1 && f(i)));
    const seen = {}; ids.forEach((i) => { seen[h[i]] = i; });
    return [
      lift(ids.slice(-20)),                                            // nong 20 van
      lift(ids, (i) => Math.pow(0.97, m - 1 - i)),                     // xu huong
      loc((i) => h[i - 1] === last),                                   // sau tong vua ra
      loc((i) => big(h[i - 1]) === big(last) && big(h[i - 2]) === big(prev)), // sau cau 2 van
      loc((i) => h[i - 1] % 2 === last % 2),                           // sau chan / le
      loc((i) => Math.sign(h[i - 1] - h[i - 2]) === Math.sign(last - prev)), // dang len / xuong
      (t) => Math.min(2, (m - (seen[t] ?? -1)) * e(t)),                // lau chua ra
      (t) => 1 + 0.5 * (lift(ids.slice(-60))(21 - t) - 1),             // doi xung
      (t) => { const a = lift(ids.slice(-12)); return (a(t - 1) + a(t + 1)) / 2; }, // vung lan can
    ];
  };
  const top3 = (f) => [...list].sort((a, b) => f(b) - f(a)).slice(0, 3);
  const score = new Array(9).fill(0);
  for (let m = Math.max(2, L - 60); m < L; m++) {
    if (!list.includes(h[m])) continue;
    const base = 3 / 7;                    // muc trung neu chon bua 3 trong 7
    methods(m).forEach((f, j) => { score[j] = score[j] * 0.95 + (top3(f).includes(h[m]) ? 1 : 0) - base; });
  }
  const M = methods(L), w = score.map((s) => Math.exp(Math.max(-4, Math.min(4, s)) / 2)), sum = w.reduce((a, b) => a + b, 0);
  // chia deu: moi tong chi so voi muc binh thuong CUA CHINH NO, so giua khong duoc cong them
  // vua len bang o 2 phien truoc thi bi tru diem de bo so khong lap mai
  const cu = lui ? [1, 2].flatMap((k) => (L > k ? chonVi(h.slice(0, -k), side, [], 0) : [])) : [];
  const diem = (t) => M.reduce((a, f, j) => a + w[j] * f(t), 0) / sum * Math.sqrt(e(t)) * Math.pow(0.9, cu.filter((x) => x === t).length);
  const xep = [...list].sort((a, b) => diem(b) - diem(a));
  // giu dung 1 con manh nhat cua phien truoc, 2 con con lai phai moi
  const chon = truoc.length ? [xep.find((t) => truoc.includes(t))] : [];
  const lien3 = (t) => { const a = [...chon, t]; return a.some((x) => a.includes(x + 1) && a.includes(x + 2)); };
  const moi = xep.filter((t) => !truoc.includes(t));
  for (const t of moi) if (chon.length < 3 && !lien3(t)) chon.push(t);
  for (const t of moi) if (chon.length < 3 && !chon.includes(t)) chon.push(t);
  return chon.sort((a, b) => a - b);
}
module.exports = { analyze, vi };
