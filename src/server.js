'use strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initSchema } from './db.js';
import { ensureDefaults, PORT, ROOT, TOKEN_MODE } from './config.js';
import { Router, send, json, ok, fail, readBody, parseJson } from './http.js';
import * as auth from './routes/auth.js';
import * as collect from './routes/collect.js';
import * as apple from './routes/apple.js';
import * as stats from './routes/stats.js';
import { verifyMode, rootCertLoaded } from './apple-verify.js';

initSchema();
ensureDefaults();

const router = new Router();
const needAuth = (h) => (req, res) => auth.requireAuth(req, res, () => h(req, res));

/* 静态托管前端（public 目录） */
router.get('/', serveIndex);
router.get('/app.js', serveFile('app.js', 'application/javascript; charset=utf-8'));
router.get('/style.css', serveFile('style.css', 'text/css; charset=utf-8'));
router.get('/health', (req, res) => ok(res, { status: 'ok', ts: new Date().toISOString(), appleVerify: verifyMode(), tokenMode: TOKEN_MODE }));

/* 推广链接（无需登录） */
router.get('/go/:channel', collect.go);

/* 鉴权 */
router.post('/api/v1/auth/login', async (req, res) => { req._body = await readBody(req); auth.login(req, res); });
router.get('/api/v1/me', needAuth(auth.me));
router.post('/api/v1/auth/password', async (req, res) => { req._body = await readBody(req); needAuth(auth.changePassword)(req, res); });
router.get('/api/v1/promo', auth.getPromoCfg);
router.post('/api/v1/promo', async (req, res) => { req._body = await readBody(req); auth.savePromoCfg(req, res); });
router.get('/api/v1/channels', auth.listChannels);
router.post('/api/v1/channels', async (req, res) => { req._body = await readBody(req); auth.saveChannel(req, res); });
router.delete('/api/v1/channels/:code', auth.deleteChannel);

/* 子渠道自助管理（推广渠道登录后按需创建） */
router.get('/api/v1/me/subchannels', needAuth(auth.listSubChannels));
router.post('/api/v1/me/subchannels', async (req, res) => { req._body = await readBody(req); needAuth(auth.createSubChannel)(req, res); });
router.post('/api/v1/me/subchannels/:code/password', async (req, res) => { req._body = await readBody(req); needAuth(auth.resetSubPassword)(req, res); });
router.post('/api/v1/me/subchannels/:code/toggle', async (req, res) => { const t = await readBody(req); req._body = t; req._bodyObj = parseJson(t); needAuth(auth.toggleSubChannel)(req, res); });

/* 采集（上报需 HMAC，短链已在上） */
router.post('/api/v1/install/report', async (req, res) => { req._body = await readBody(req); collect.installReport(req, res); });
router.post('/api/v1/user/register', async (req, res) => { req._body = await readBody(req); collect.registerUser(req, res); });
router.post('/api/v1/user/register-h5', async (req, res) => { req._body = await readBody(req); collect.registerH5(req, res); });
router.post('/api/v1/user/enrich', async (req, res) => { req._body = await readBody(req); collect.enrichUser(req, res); });

/* Apple 通知（先回 200，异步处理） */
router.post('/api/v1/apple/notify', async (req, res) => { req._body = await readBody(req); apple.notify(req, res); });

/* 看板与结算 */
router.get('/api/v1/channel/stats', needAuth((req, res) => { req._query = new URL(req.url, 'http://x').searchParams; stats.stats(req, res); }));
router.get('/api/v1/settlement', needAuth((req, res) => { req._query = new URL(req.url, 'http://x').searchParams; stats.settlement(req, res); }));
router.post('/api/v1/settlement/lock', async (req, res) => { const t = await readBody(req); req._body = t; req._bodyObj = parseJson(t); stats.lockSettlement(req, res); });

/* 运营总盘（OP_TOKEN 鉴权在 stats.overview 内部） */
router.get('/api/v1/op/overview', (req, res) => stats.overview(req, res));
/* Apple Analytics 按 campaign 的订阅收入（运营令牌鉴权在内部） */
router.get('/api/v1/op/campaign-revenue', (req, res) => { req._query = new URL(req.url, 'http://x').searchParams; stats.campaignRevenue(req, res); });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    const hit = router.match(req.method, url.pathname);
    if (!hit) return fail(res, 404, 'not found');
    req.params = hit.params;
    await hit.handler(req, res, hit.params);
  } catch (e) {
    console.error('[server]', e);
    if (!res.headersSent) fail(res, 500, e.message || 'internal error');
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`channel-backend listening on 0.0.0.0:${PORT}`);
  console.log(`  Apple JWS verify: ${verifyMode()}${rootCertLoaded() ? '' : ' (放置 certs/AppleRootCA-G3.pem 后启用强验签)'}`);
  if (!process.env.OP_TOKEN) console.log('  OP_TOKEN 未设置：运营接口不可用');
});

function serveIndex(req, res) { serveFile('index.html', 'text/html; charset=utf-8')(req, res); }
function serveFile(name, type) {
  return (req, res) => {
    const file = path.join(ROOT, 'public', name);
    if (!fs.existsSync(file)) return send(res, 404, 'not found');
    send(res, 200, fs.readFileSync(file), { 'Content-Type': type });
  };
}
