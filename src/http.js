'use strict';
/* 极简 HTTP 路由，零依赖。 */
export class Router {
  constructor() { this.routes = []; }
  add(method, pattern, handler) {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:([a-zA-Z_]\w*)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
    this.routes.push({ method, re, keys, handler });
  }
  get(p, h) { this.add('GET', p, h); }
  post(p, h) { this.add('POST', p, h); }
  put(p, h) { this.add('PUT', p, h); }
  delete(p, h) { this.add('DELETE', p, h); }
  match(method, pathname) {
    for (const r of this.routes) {
      if (r.method !== method) continue;
      const m = pathname.match(r.re);
      if (m) {
        const params = {};
        r.keys.forEach((k, i) => params[k] = decodeURIComponent(m[i + 1]));
        return { handler: r.handler, params };
      }
    }
    return null;
  }
}

export function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const data = isBuf ? body : (typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': isBuf ? 'application/octet-stream' : (typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8'),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(data);
}
export const json = (res, status, obj, headers) => send(res, status, obj, headers);
export const ok = (res, data) => json(res, 200, { code: 0, data });
export const fail = (res, status, msg, code) => json(res, status, { code: code ?? status, msg });

export async function readBody(req, max = 2 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new Error('body too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}
export function parseJson(text) {
  try { return JSON.parse(text || '{}'); } catch { return null; }
}
export function authChannel(req) {
  /* 优先自定义头：部分反向代理/网关会重写 Authorization，导致后端收不到原始 token */
  const xt = req.headers['x-channel-token'];
  if (xt) return String(xt).trim();
  const h = req.headers['authorization'] || '';
  if (!h.startsWith('Bearer ')) return null;
  return h.slice(7).trim();
}
