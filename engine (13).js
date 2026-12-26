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
  for (let i = 3; i < s.length; i++) {
    const y = s[i] === 'T' ? 1 : -1, sig = signals(s.slice(0, i));
    for (const m of kieu) {
      const sc = cham(m, sig).reduce((a, x) => a + x.s, 0);
      if (sc) { const ok = sc > 0 === y > 0 ? 1 : 0; m.diem = 0.95 * m.diem + (ok ? 0.05 : -0.05); m.lich.push(ok); }
      for (const [k, v] of Object.entries(sig)) m.w[k] = m.g * (m.w[k] || 0) + y * v;
    }
  }
  const tot = kieu.reduce((a, m) => (m.diem > a.diem ? m : a), kieu[1]);
  const now = cham(tot, signals(s));
  const score = now.reduce((a, x) => a + x.s, 0), total = now.reduce((a, x) => a + Math.abs(x.s), 0);
  const can = Math.abs(score) < 1e-9;           // du lieu can bang tuyet doi
  const T = can ? s[s.length - 1] === 'X' : score > 0;
  const theo = now.filter((x) => (T ? x.s > 0 : x.s < 0)).sort((a, b) => Math.abs(b.s) - Math.abs(a.s));
  const tk = thongKe(s, totals, faces), g = tot.lich.slice(-30);
  const phan_tich = 'Đang ' + tk.cau + '. Tự chọn cách đọc "' + tot.ten + '" (thử lại đúng ' + g.filter(Boolean).length + '/' + g.length + '). Nghiêng ' + (T ? 'Tài' : 'Xỉu') + (can ? ' vì dữ liệu cân bằng.' : ' theo: ' + theo.slice(0, 3).map((x) => x.k).join(', ') + '.');
  return { phan_tich, du_doan: T ? 'Tài' : 'Xỉu', dong_thuan: theo.length + '/' + now.filter((x) => x.s !== 0).length,
    ly_do: can ? 'dữ liệu cân bằng, không tín hiệu nào hơn' : theo.slice(0, 3).map((x) => x.k).join(', '), so_phien: s.length, ...thongKe(s, totals, faces), manh: thongKe(s, totals, faces).mau >= 10 && total && Math.abs(score) / total >= 0.6 ? 'mạnh' : 'yếu' };
}
// vi sicbo: tan suat tong thuc te, khi it mau thi dua theo so cach ra
function vi(totals, side) {
  const ways = [0,0,0,1,3,6,10,15,21,25,27,27,25,21,15,10,6,3,1];
  const list = side === 'Tài' ? [11,12,13,14,15,16,17] : [4,5,6,7,8,9,10];
  return list.map((t) => ({ t, p: (totals.filter((x) => x === t).length + 60 * ways[t] / 216) / (totals.length + 60) }))
    .sort((a, b) => b.p - a.p || a.t - b.t).slice(0, 3).map((x) => x.t);
}
module.exports = { analyze, vi };
