'use strict';
// Lop bao mat that: trinh duyet chi thay /api/login va /api/data cung domain.
// Env tren Vercel: API_BASE (mac dinh ben duoi), PROXY_SECRET (giong tren Render).
const UP = (process.env.API_BASE || 'https://api-xvh.onrender.com').replace(/\/$/, '');
const ROUTE = { login: 'POST', data: 'GET' };
module.exports = async (req, res) => {
  const p = String(req.query.p || '');
  const out = (code, o) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'no-store'); res.end(JSON.stringify(o)); };
  if (!Object.prototype.hasOwnProperty.call(ROUTE, p)) return out(404, { error: 'Không có' });
  if (req.method !== ROUTE[p]) return out(405, { error: 'Sai phương thức' });
  const origin = req.headers.origin;
  if (origin) { let h = ''; try { h = new URL(origin).host; } catch (e) {} if (h !== req.headers.host) return out(403, { error: 'Sai nguồn gọi' }); }
  const headers = { 'user-agent': String(req.headers['user-agent'] || '') };
  const xd = String(req.headers.cookie || '').match(/(?:^|; )(xd=[a-f0-9]{32})/);
  if (xd) headers.cookie = xd[1];
  if (req.headers.authorization) headers.authorization = String(req.headers.authorization).slice(0, 200);
  if (process.env.PROXY_SECRET) {
    headers['x-proxy-secret'] = process.env.PROXY_SECRET;
    headers['x-client-ip'] = String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  }
  let body;
  if (p === 'login') {
    const b = req.body || {};
    body = JSON.stringify({ key: String(b.key || '').slice(0, 80), dev: String(b.dev || '').slice(0, 32) });
    headers['content-type'] = 'application/json';
  }
  try {
    const r = await fetch(UP + '/api/' + p, { method: ROUTE[p], headers, body, signal: AbortSignal.timeout(9500) });
    const ck = r.headers.get('set-cookie');
    if (ck) res.setHeader('Set-Cookie', /;\s*Secure/i.test(ck) ? ck : ck + '; Secure');
    out(r.status, await r.json());
  } catch (e) { out(502, { error: 'Máy chủ đang khởi động, thử lại sau ít giây' }); }
};
