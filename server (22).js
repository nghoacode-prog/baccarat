'use strict';
const http = require('http'), fs = require('fs'), crypto = require('crypto');
const { analyze, vi } = require('./engine');
const PASS = process.env.ADMIN_PASSWORD || '';
if (PASS.length < 12) { console.error('Dat ADMIN_PASSWORD tu 12 ky tu'); process.exit(1); }
const SRC = process.env.SOURCE_BASE || 'https://lich-su-a74l7b.celestialoak6.chatgpt.site/lich-su';
const GAMES = { '68GB Hũ': '68tx/api/tx', '68GB MD5': '68md5/api/md5', 'Sunwin TX': 'sunwin/api/tx', 'Sunwin Live': 'sunwin/api/txlive', 'Sunwin Sicbo': 'sicbo/sunwin/api',
  'HitClub Hũ': 'hitclub/api/tx', 'HitClub MD5': 'hitclub/api/md5', 'HitClub Sicbo': 'sicbo/hitclub/api', 'BetVIP Hũ': 'betvip/api/tx', 'BetVIP MD5': 'betvip/api/md5',
  'E368 Hũ': 'e368/api/tx', 'E368 MD5': 'e368/api/md5', 'E368 Sicbo': 'e368/api/sicbo', 'WinAZ Hũ': 'winaz/api/tx', 'WinAZ MD5': 'winaz/api/md5', 'WinAZ Sicbo': 'winaz/api/sicbo' };
const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');
const rand = (n) => crypto.randomBytes(n).toString('hex');
let db = { keys: {}, games: {} }, pg = null, dirty = false;
const live = {};
async function load() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    pg = new Pool({ connectionString: process.env.DATABASE_URL, ssl: /sslmode=|render\.com|neon\.tech/.test(process.env.DATABASE_URL) ? true : false });
    await pg.query('create table if not exists xvh(id int primary key, v jsonb)');
    const r = await pg.query('select v from xvh where id=1'); if (r.rows[0]) db = r.rows[0].v;
  } else { console.warn('Khong co DATABASE_URL: restart la mat key'); try { db = JSON.parse(fs.readFileSync('data.json')); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
}
async function save() {
  if (!dirty) return; dirty = false;
  try {
    if (pg) await pg.query('insert into xvh values(1,$1) on conflict(id) do update set v=$1', [JSON.stringify(db)]);
    else fs.writeFileSync('data.json', JSON.stringify(db));
  } catch (e) { dirty = true; console.error('luu loi', e.message); }
}
async function poll(name) {
  try {
    const j = await (await fetch(SRC + '/' + GAMES[name], { signal: AbortSignal.timeout(8000) })).json();
    const G = db.games[name] || (db.games[name] = { last: '', hist: '', tong: [], log: [], pend: null });
    G.xx = G.xx || [];
    const phien = String(j.phien), bo3 = /Sicbo/.test(name) && j.xuc_xac1 === j.xuc_xac2 && j.xuc_xac2 === j.xuc_xac3, c = bo3 ? '' : j.ket_qua === 'Tài' ? 'T' : j.ket_qua === 'Xỉu' ? 'X' : '';
    const ok = j.connected !== false && j.status !== 'cached';
    live[name] = { ok, tong_ra: Number(j.tong), phien, xx: [j.xuc_xac1, j.xuc_xac2, j.xuc_xac3].map(Number), tong: Number(j.tong), kq: String(j.ket_qua), at: Date.now() };
    if (ok && phien !== G.last && /^\d+$/.test(phien)) {
      const gap = Number(phien) - Number(G.last);
      if (G.pend && G.pend.phien === phien && c) {
        G.log = G.log.concat(G.pend.side === j.ket_qua ? 1 : 0).slice(-50);
        G.ls = [{ phien, doan: G.pend.side, ra: j.ket_qua, tong: Number(j.tong), ok: G.pend.side === j.ket_qua ? 1 : 0, vi: G.pend.vi || null, trung: G.pend.vi ? (G.pend.vi.includes(Number(j.tong)) ? 1 : 0) : null, t: Date.now() }].concat(G.ls || []).slice(0, 200);
      }
      // cau: ky tu moi nhat o cuoi. Lan dau hoac mat phien thi lay lai tu cau
      const cau = String(j.cau || '').replace(/[^TX]/g, '');
      G.hist = (!G.last ? cau || c : gap === 1 ? G.hist + c : gap > 1 && gap <= cau.length ? G.hist + cau.slice(-gap) : G.hist + cau).slice(-400);
      G.at = Date.now();
      G.xx = G.xx.concat([[j.xuc_xac1, j.xuc_xac2, j.xuc_xac3].map(Number)]).slice(-400);
      G.tong = G.tong.concat(Number(j.tong)).slice(-400); G.last = phien; G.pend = null; dirty = true;
    }
    if (Date.now() - (G.at || 0) > 300000) live[name].ok = false;
    const a = live[name].ok ? analyze(G.hist, G.tong, G.xx) : null;
    if (a) {
      if (/Sicbo/.test(name)) a.vi = vi(G.tong, a.du_doan);
      a.phien = String(Number(G.last) + 1).padStart(G.last.length, '0');
      if (!G.chuoi || G.chuoi.phien !== a.phien) G.chuoi = { phien: a.phien, side: a.du_doan, n: G.chuoi && G.chuoi.side === a.du_doan ? G.chuoi.n + 1 : 1 };
      if (G.chuoi.n >= 5) a.ghi_chu = 'Chọn ' + a.du_doan + ' ' + G.chuoi.n + ' phiên liền: Tài ' + a.t10.tai + '/' + a.t10.n + ' gần nhất, ' + a.t30.tai + '/' + a.t30.n + ' trong 30';
      G.pend = { phien: a.phien, side: a.du_doan, vi: a.vi || null };
    }
    live[name].dd = a; live[name].log = G.log; live[name].ls = (G.ls || []).slice(0, 30); live[name].cau = G.hist.slice(-20);
  } catch (e) { if (live[name]) { live[name].ok = false; live[name].dd = null; } }
  setTimeout(poll, 4000, name);
}
/* ---------- KEY: 1 key 1 phien, may moi vao thi may cu vang ---------- */
const hits = new Map(); setInterval(() => hits.clear(), 60000);
const limited = (k, max) => { hits.set(k, (hits.get(k) || 0) + 1); return hits.get(k) > max; };
// ma may = cookie HttpOnly (khong mat khi xoa localStorage) + ban sao trong localStorage
const cookieDev = (req) => (String(req.headers.cookie || '').match(/(?:^|; )xd=([a-f0-9]{32})/) || [])[1] || '';
const sidOf = (kh, dev) => crypto.createHmac('sha256', db.secret || (db.secret = rand(32))).update(kh + dev).digest('hex');
const tenMay = (ua) => (/iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac/.test(ua) ? 'Mac' : 'Máy khác') + (/CriOS|Chrome/.test(ua) ? ' · Chrome' : /Safari/.test(ua) ? ' · Safari' : '');
const ghi = (viec, ten, ip) => { db.nhatky = [{ t: Date.now(), viec, ten, ip }].concat(db.nhatky || []).slice(0, 300); dirty = true; };
// qua proxy Vercel (dung PROXY_SECRET) thi lay IP that cua khach, neu khong moi khach chung 1 gioi han
const PROXY = process.env.PROXY_SECRET || '';
const ipOf = (req) => String((PROXY && req.headers['x-proxy-secret'] === PROXY && req.headers['x-client-ip']) || req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',').pop() || req.socket.remoteAddress).trim().slice(0, 64);
function login(key, req, body) {
  const kh = sha(key), k = db.keys[kh], now = Date.now(), ua = String(req.headers['user-agent'] || '');
  if (!k || k.off) return { code: 401, error: 'Key không đúng hoặc đã khóa' };
  if (k.exp && now > k.exp) return { code: 403, error: 'Key đã hết hạn' };
  const co = cookieDev(req), ls = /^[a-f0-9]{32}$/.test(body.dev) ? body.dev : '';
  const dev = [co, ls].find((d) => d && sha(d) === k.dev) || (k.dev ? '' : co || ls || rand(16));
  if (!dev) { k.chan = (k.chan || 0) + 1; ghi('Chặn máy khác', k.name, ipOf(req)); }
  if (!dev) return { code: 403, error: 'Key đã gắn với ' + (k.may || 'máy khác') + '. Mở đúng máy và trình duyệt đã kích hoạt, hoặc nhắn admin đặt lại.' };
  if (!k.dev) {
    if (/Zalo|FBAN|FBAV|Instagram|Telegram|TikTok/i.test(ua)) return { code: 400, error: 'Bấm ⋯ rồi chọn mở bằng Safari/Chrome trước khi kích hoạt' };
    k.dev = sha(dev); k.may = tenMay(ua); ghi('Kích hoạt ' + k.may, k.name, ipOf(req));
  }
  if (!k.exp) k.exp = now + k.days * 864e5;
  k.seen = now; k.ip = ipOf(req); dirty = true;
  return { sid: sha(kh).slice(0, 8) + sidOf(kh, k.dev), dev, exp: k.exp };
}
const admins = new Map();
const PAGES = {};
for (const [url, f] of [['/', 'index.html'], ['/admin', 'admin.html']]) {
  if (!fs.existsSync(__dirname + '/' + f)) continue; // tool khach de o ngoai thi khong can index.html
  const html = fs.readFileSync(__dirname + '/' + f, 'utf8'), h = (tag) => "'sha256-" + crypto.createHash('sha256').update(html.split('<' + tag + '>')[1].split('</' + tag + '>')[0]).digest('base64') + "'";
  PAGES[url] = { html, csp: `default-src 'none'; script-src ${h('script')}; style-src ${h('style')}; connect-src 'self'; media-src blob: mediastream:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` };
}
load().then(() => http.createServer(async (req, res) => {
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(obj)); };
  try {
    const url = req.url.split('?')[0], ip = ipOf(req);
    if (url === '/health') return send(200, { ok: true });
    res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (limited(ip, 300)) return send(429, { error: 'Gọi quá nhiều' });
    // tool HTML ben ngoai: chi domain khai trong ALLOW_ORIGIN, chi 2 API cua khach (khong mo admin)
    const goc = req.headers.origin;
    if (goc && (url === '/api/login' || url === '/api/data') && (process.env.ALLOW_ORIGIN || '').split(',').map((x) => x.trim().replace(/\/$/, '')).includes(goc)) {
      res.setHeader('Access-Control-Allow-Origin', goc); res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type'); res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    }
    if (PAGES[url]) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': PAGES[url].csp, 'Strict-Transport-Security': 'max-age=31536000', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' }); return res.end(PAGES[url].html); }
    let raw = ''; for await (const c of req) { raw += c; if (raw.length > (url === '/api/admin/keys' && admins.get(sha(String(req.headers.authorization || '').slice(7))) > Date.now() ? 1e6 : 4096)) return send(413, { error: 'Quá lớn' }); }
    const b = raw ? JSON.parse(raw) : {}, auth = String(req.headers.authorization || '').slice(7);
    if (url === '/api/login' && req.method === 'POST') { if ((hits.get('l' + ip) || 0) >= 15) return send(429, { error: 'Thử quá nhiều, chờ 1 phút' }); const r = login(String(b.key || ''), req, b); if (r.code) limited('l' + ip, 15); if (!r.code) { await save(); res.setHeader('Set-Cookie', 'xd=' + r.dev + '; Max-Age=31536000; Path=/; HttpOnly; SameSite=Strict' + (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '')); } return send(r.code || 200, r); }
    if (url === '/api/data') {
      const found = auth && Object.entries(db.keys).find(([kh, x]) => x.dev && auth.startsWith(sha(kh).slice(0, 8)) && auth.slice(8) === sidOf(kh, x.dev));
      const k = found && found[1];
      if (!k || k.off) return send(401, { error: 'Phiên đã hết, bấm Vào lại' });
      if (Date.now() > k.exp) return send(403, { error: 'Key đã hết hạn' });
      k.seen = Date.now(); return send(200, { exp: k.exp, games: live });
    }
    if (url === '/api/admin/login' && req.method === 'POST') {
      if (limited('a' + ip, 5) || limited('a*', 30)) return send(429, { error: 'Thử quá nhiều' });
      if (!crypto.timingSafeEqual(Buffer.from(sha(String(b.password || ''))), Buffer.from(sha(PASS)))) return send(401, { error: 'Sai mật khẩu' });
      const s = rand(32); admins.set(sha(s), Date.now() + 4 * 36e5); return send(200, { s });
    }
    if (url === '/api/admin/logout') { admins.delete(sha(auth)); return send(200, {}); }
    if (url === '/api/admin/keys') {
      if (!(admins.get(sha(auth)) > Date.now())) return send(401, { error: 'Hết phiên' });
      let made;
      if (req.method === 'POST') {
        const k = db.keys[b.id], txt = (v, n) => String(v || '').slice(0, n), so = (v) => Math.min(3650, Math.max(1, Math.floor(+v) || 1));
        if (b.act === 'new') {
          made = [];
          const n = Math.min(50, so(b.count));
          for (let i = 1; i <= n; i++) { const key = 'XVH-' + rand(12).toUpperCase(), name = (txt(b.name, 36) || 'Khách') + (n > 1 ? ' ' + i : ''); db.keys[sha(key)] = { name, nhom: txt(b.nhom, 30), days: so(b.days), exp: 0, created: Date.now(), note: txt(b.note, 200) }; made.push({ name, key }); }
          ghi('Tạo ' + n + ' key', txt(b.name, 36), ip);
        } else if (b.act === 'folder') {
          const ten = txt(b.name, 30).trim();
          if (ten && !(db.nhom || []).includes(ten) && (db.nhom || []).length < 30) db.nhom = (db.nhom || []).concat(ten);
          ghi('Tạo thư mục', ten, ip);
        } else if (b.act === 'folderdel') {
          db.nhom = (db.nhom || []).filter((x) => x !== b.name);
          for (const x of Object.values(db.keys)) if (x.nhom === b.name) x.nhom = '';
          ghi('Xóa thư mục', txt(b.name, 30), ip);
        } else if (b.act === 'restore') {
          let n = 0;
          for (const [id, v] of Object.entries(b.keys || {})) if (/^[a-f0-9]{64}$/.test(id) && v && !db.keys[id]) { if (v.nhom && !(db.nhom || []).includes(txt(v.nhom, 30))) db.nhom = (db.nhom || []).concat(txt(v.nhom, 30));
            db.keys[id] = { name: txt(v.name, 40), nhom: txt(v.nhom, 30), note: txt(v.note, 200), days: so(v.days), exp: +v.exp || 0, created: +v.created || 0, off: !!v.off, dev: /^[a-f0-9]{64}$/.test(v.dev) ? v.dev : '', may: txt(v.may, 40) }; n++; }
          ghi('Khôi phục ' + n + ' key', '', ip);
        } else {
          if (!k) return send(404, { error: 'Không thấy key' });
          const d = Math.min(3650, Math.max(-3650, Math.floor(+b.days) || 0));
          if (b.act === 'kick') Object.assign(k, { dev: '', may: '', chan: 0 });
          if (b.act === 'lock') k.off = !k.off;
          if (b.act === 'time' && d) { if (k.exp) k.exp = Math.max(Date.now(), k.exp) + d * 864e5; else k.days = so(k.days + d); }
          if (b.act === 'edit') { k.name = txt(b.name, 40) || k.name; k.note = txt(b.note, 200); k.nhom = (db.nhom || []).includes(b.nhom) ? b.nhom : ''; }
          if (b.act === 'del') delete db.keys[b.id];
          ghi({ kick: 'Đặt lại máy', lock: k.off ? 'Khóa' : 'Mở khóa', time: (d > 0 ? '+' : '') + d + ' ngày', edit: 'Sửa', del: 'Xóa' }[b.act] || 'Khác', k.name, ip);
        }
        dirty = true; await save();
      }
      return send(200, { made, nhom: db.nhom || [], now: Date.now(), luu: pg ? 'Postgres' : 'file (restart là mất)', log: (db.nhatky || []).slice(0, 100),
        games: Object.keys(GAMES).map((n) => { const g = live[n] || {}; return { n, ok: !!g.ok, phien: g.phien || '', dung: (g.log || []).filter(Boolean).length, tong: (g.log || []).length, ls: (db.games[n] || {}).ls || [], dd: g.ok ? g.dd || null : null, xx: g.xx || [], kq: g.kq || '', t: g.tong_ra, at: (db.games[n] || {}).at || 0 }; }),
        keys: Object.entries(db.keys).map(([id, k]) => ({ id, name: k.name, nhom: k.nhom || '', note: k.note || '', days: k.days, exp: k.exp, created: k.created || 0, off: !!k.off, seen: k.seen || 0, ip: k.ip || '', chan: k.chan || 0, may: k.may || '', dev: k.dev || '' })) });
    }
    if (url === '/api/admin/backup') {
      if (!(admins.get(sha(auth)) > Date.now())) return send(401, { error: 'Hết phiên' });
      return send(200, { keys: db.keys });
    }
    send(404, { error: 'Không có' });
  } catch (e) { send(400, { error: 'Yêu cầu lỗi' }); }
}).on('connection', (c) => c.setTimeout(30000)).listen(process.env.PORT || 3000, () => { Object.keys(GAMES).forEach(poll); }));
setInterval(save, 15000);
process.on('SIGTERM', async () => { dirty = true; await save(); process.exit(0); });
