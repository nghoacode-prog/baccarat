'use strict';
// Khong trang thai, khong random: moi lan tinh lai tu lich su. Trong so bat dau = 0, tin hieu phai tu dung moi duoc bau.
function signals(s) {
  const L = s.length, o = {};
  const vote = (t, n) => (n ? (t + 0.5) / (n + 1) * 2 - 1 : 0);
  for (let k = 1; k <= 4 && k < L; k++) {
    const p = s.slice(-k); let t = 0, n = 0;
    for (let i = 0; i + k < L; i++) if (s.substr(i, k) === p) { n++; if (s[i + k] === 'T') t++; }
    o['sau ' + k + ' phiên'] = vote(t, n);
  }
  const runs = s.match(/T+|X+/g) || [], len = (runs[runs.length - 1] || '').length;
  let n = 0, di = 0;
  runs.slice(0, -1).forEach((r) => { if (r.length >= len) { n++; if (r.length > len) di++; } });
  o['bệt'] = vote(di, n) * (s[L - 1] === 'T' ? 1 : -1);
  for (let p = 2; p <= 6; p += 2) o['cầu ' + p / 2 + '-' + p / 2] = L > p ? (s[L - p] === 'T' ? 1 : -1) * match(s, p) : 0;
  return o;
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
  if (s.length < 5) return null;
  // chay song song 3 kieu nho (ngan/vua/dai), kieu nao dang doan dung hon tren ban nay thi duoc dung
  const kieu = [[0.75, 'cầu mới đổi nhanh'], [0.92, 'nhịp vừa'], [0.99, 'xu hướng dài']].map(([g, ten]) => ({ g, ten, w: {}, diem: 0, lich: [] }));
  const cham = (m, sig) => Object.entries(sig).map(([k, v]) => ({ k, s: (m.w[k] || 0) * v }));
  const lichTron = [];
  for (let i = 3; i < s.length; i++) {
    const y = s[i] === 'T' ? 1 : -1, sig = signals(s.slice(0, i));
    const u = kieu.map((m) => Math.exp(4 * m.diem));
    const tron = kieu.reduce((a, m, j) => a + u[j] * Object.entries(sig).reduce((b, [k, v]) => b + ((m.w[k] || 0) / (Math.abs(m.w[k] || 0) + 2)) * v, 0), 0);
    if (Math.abs(tron) > 1e-9) lichTron.push(tron > 0 === y > 0 ? 1 : 0);
    for (const m of kieu) {
      const sc = cham(m, sig).reduce((a, x) => a + x.s, 0);
      if (sc) { const ok = sc > 0 === y > 0 ? 1 : 0; m.diem = 0.95 * m.diem + (ok ? 0.05 : -0.05); m.lich.push(ok); }
      for (const [k, v] of Object.entries(sig)) m.w[k] = m.g * (m.w[k] || 0) + y * v;
    }
  }
  const sigNow = signals(s);
  kieu.forEach((m) => { m.uy = Math.exp(4 * m.diem); });
  const tong_uy = kieu.reduce((a, m) => a + m.uy, 0);
  const tot = kieu.reduce((a, m) => (m.uy > a.uy ? m : a), kieu[1]);
  const now = Object.keys(sigNow).map((k) => ({ k, s: kieu.reduce((a, m) => a + (m.uy / tong_uy) * ((m.w[k] || 0) / (Math.abs(m.w[k] || 0) + 2)) * sigNow[k], 0) }));
  const score = now.reduce((a, x) => a + x.s, 0), total = now.reduce((a, x) => a + Math.abs(x.s), 0);
  const can = Math.abs(score) < 1e-9;           // du lieu can bang tuyet doi
  const T = can ? s[s.length - 1] === 'X' : score > 0;
  const theo = now.filter((x) => (T ? x.s > 0 : x.s < 0)).sort((a, b) => Math.abs(b.s) - Math.abs(a.s));
  const tk = thongKe(s, totals, faces), g = tot.lich.slice(-30);
  const phan_tich = 'Đang ' + tk.cau + '. Trộn 3 cách đọc, mạnh nhất "' + tot.ten + '" (thử lại đúng ' + g.filter(Boolean).length + '/' + g.length + '). Nghiêng ' + (T ? 'Tài' : 'Xỉu') + (can ? ' vì dữ liệu cân bằng.' : ' theo: ' + theo.slice(0, 3).map((x) => x.k).join(', ') + '.');
  return { phan_tich, du_doan: T ? 'Tài' : 'Xỉu', dong_thuan: theo.length + '/' + now.filter((x) => x.s !== 0).length,
    ly_do: can ? 'dữ liệu cân bằng, không tín hiệu nào hơn' : theo.slice(0, 3).map((x) => x.k).join(', '), so_phien: s.length, ...thongKe(s, totals, faces), manh: thongKe(s, totals, faces).mau >= 10 && total && Math.abs(score) / total >= 0.6 ? 'mạnh' : 'đúng ' + lichTron.slice(-30).filter(Boolean).length + '/' + lichTron.slice(-30).length };
}
// vi sicbo: 100% tu du lieu that, KHONG uu tien so giua, KHONG mac dinh, KHONG random.
// Moi tong duoc so voi muc binh thuong CUA CHINH NO (4 va 17 hiem tu nhien, 10 va 11 hay ra),
// nen ca 4..10 / 11..17 deu co co hoi: tong nao dang ra nhieu hon muc cua no thi duoc chon.
// Chua du 10 phien thi tra ve [] (khong co vi), khong bia so.
function vi(totals, side) {
  const list = side === 'Tài' ? [11,12,13,14,15,16,17] : [4,5,6,7,8,9,10];
  const h = totals.slice(-400), L = h.length;
  if (L < 10) return [];
  const cach = [0,0,0,1,3,6,10,15,21,25,27,27,25,21,15,10,6,3,1];
  const last = h[L - 1], prev = h[L - 2], gan = {}, sau = {}, cap = {}, moi = {};
  let ng = 0, ns = 0, nc = 0;
  h.forEach((t, i) => {
    const g = Math.pow(0.93, L - 1 - i); gan[t] = (gan[t] || 0) + g; ng += g; moi[t] = i;
    if (i && h[i - 1] === last) { sau[t] = (sau[t] || 0) + 1; ns++; }
    if (i >= 2 && (h[i - 1] >= 11) === (last >= 11) && (h[i - 2] >= 11) === (prev >= 11)) { cap[t] = (cap[t] || 0) + 1; nc++; }
  });
  const lech = (dem, n, e) => ((dem || 0) + 30 * e) / (n + 30) / e; // 1 = dung muc binh thuong
  return list
    .map((t) => { const e = cach[t] / 216; return { t, moi: moi[t] === undefined ? -1 : moi[t], p: lech(gan[t], ng, e) + lech(sau[t], ns, e) + lech(cap[t], nc, e) }; })
    .sort((a, b) => b.p - a.p || b.moi - a.moi)
    .slice(0, 3).map((x) => x.t).sort((a, b) => a - b);
}
module.exports = { analyze, vi };
