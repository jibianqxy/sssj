'use strict';
import { db, bumpHour } from '../db.js';
import { ok, fail, json, parseJson, send } from '../http.js';
import { sha1, sha256, hmacSha256, REPORT_SECRET, IP_SALT, clientIp, appStoreUrl, APP_ID } from '../config.js';

/* 同 IP 每秒 >10 次限流（内存计数，单实例足够；多实例需换 Redis） */
const rate = new Map();
function allowRate(ip) {
  const sec = Math.floor(Date.now() / 1000);
  const key = ip + '|' + sec;
  const n = (rate.get(key) || 0) + 1;
  rate.set(key, n);
  if (rate.size > 10000) for (const k of rate.keys()) if (!k.endsWith('|' + sec)) rate.delete(k);
  return n <= 10;
}
function secLog(kind, detail, ipHash = '') {
  db.prepare('INSERT INTO security_log(ts,kind,detail,ip_hash) VALUES(?,?,?,?)').run(new Date().toISOString(), kind, detail, ipHash);
}

/* 微信内置浏览器引导页：微信屏蔽 App Store 直跳与 Universal Link，
   海外 IM（WhatsApp/Telegram/LINE 等）不受影响仍走 302。storeUrl 带 ct 渠道归因，
   按钮直连商店不再经过 /go/，点击只计一次（进入 /go/ 时已落 click_log）。 */
function sendWeChatLanding(res, storeUrl, isAndroid) {
  const androidBlock = `<p class="sub">「纪念页」App 仅支持 iPhone。<br>请在 iPhone 上打开本链接完成下载。</p>`;
  const iosBlock = `<a class="btn" href="${storeUrl}">打开 App Store 下载</a>
    <div class="tip"><b>若按钮无反应：</b><br>1. 点击右上角「···」<br>2. 选择「在 Safari 中打开」<br>3. 在 Safari 中重新打开本链接即可安装</div>`;
  const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>打开"纪念页" App</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,'PingFang SC',sans-serif;background:#f4f6fb;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}
.card{background:#fff;border-radius:18px;padding:36px 24px;max-width:380px;width:100%;text-align:center;box-shadow:0 8px 30px rgba(30,40,90,.08)}
.icon{width:84px;height:84px;border-radius:19px;background:linear-gradient(135deg,#5b6cf5,#8a5cf5);margin:0 auto 18px;display:flex;align-items:center;justify-content:center;font-size:40px}
h1{font-size:20px;color:#1a2233;margin-bottom:8px}
p.sub{font-size:14px;color:#64708a;margin-bottom:24px;line-height:1.7}
.btn{display:block;background:#5b6cf5;color:#fff;text-decoration:none;font-size:16px;font-weight:600;padding:14px;border-radius:12px;margin-bottom:16px}
.tip{font-size:12px;color:#8a94ab;line-height:1.9;text-align:left;background:#f6f7fb;border-radius:10px;padding:12px 14px}
.tip b{color:#4a5570}
</style></head><body>
<div class="card">
  <div class="icon">🕊️</div>
  <h1>打开"纪念页" App</h1>
  ${isAndroid ? androidBlock : iosBlock}
</div>
</body></html>`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

/* GET /go/{channel}：点击去重 → 落 click_log → 302 到 App Store（微信 UA 走引导页） */
export function go(req, res) {
  const code = req.params.channel;
  const ua = String(req.headers['user-agent'] || '');
  const isWeChat = /MicroMessenger/i.test(ua);
  const isAndroid = /Android/i.test(ua);
  const row = db.prepare('SELECT code FROM channel_account WHERE code=? AND status=?').get(code, 'active');
  if (!row) {
    secLog('invalid_channel', code);
    if (isWeChat) return sendWeChatLanding(res, `https://apps.apple.com/app/apple-store/id${APP_ID}`, isAndroid);
    res.writeHead(302, { Location: `https://apps.apple.com/app/apple-store/id${APP_ID}` });
    return res.end();
  }
  const ip = clientIp(req);
  const ipHash = sha256(ip + IP_SALT);
  if (!allowRate(ip)) { secLog('rate_limit', code, ipHash); return send(res, 429, 'too many requests'); }
  const uaHash = sha256(ua);
  const bucket = Math.floor(Date.now() / 1000 / 1800);
  const dedupKey = sha1([code, ipHash, uaHash, bucket].join('|'));
  const now = new Date().toISOString();
  const ref = db.prepare(`INSERT OR IGNORE INTO click_log(ts,channel_id,ip_hash,ua_hash,dedup_key,landing,referer,country)
    VALUES(?,?,?,?,?,?,?,?)`).run(now, code, ipHash, uaHash, dedupKey, req.url, String(req.headers['referer'] || ''), String(req.headers['cloudfront-viewer-country'] || ''));
  if (ref.changes > 0) bumpHour(code, 'clicks');
  if (isWeChat) return sendWeChatLanding(res, appStoreUrl(code), isAndroid);
  res.writeHead(302, {
    Location: appStoreUrl(code),
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
  res.end();
}

/* POST /api/v1/install/report：HMAC 验签 + 10 分钟时间窗 + device_id 去重 */
export function installReport(req, res) {
  const b = parseJson(req._body || '{}') || {};
  const { device_id, channel, os, app_version, country, ts, sign } = b;
  if (!device_id || !ts || !sign) return fail(res, 400, '缺字段');
  if (Math.abs(Date.now() - Number(ts)) > 10 * 60 * 1000) return fail(res, 403, '时间戳超窗');
  const expect = hmacSha256(REPORT_SECRET, `${device_id}|${channel || ''}|${ts}`);
  if (expect !== String(sign)) {
    secLog('bad_sign', `${device_id}|${channel}`);
    return fail(res, 403, '签名无效');
  }
  const ch = channel && db.prepare('SELECT code FROM channel_account WHERE code=?').get(channel) ? channel : null;
  const now = new Date().toISOString();
  const r = db.prepare(`INSERT OR IGNORE INTO install_log(device_id,channel_id,first_open_at,os,app_version,country)
    VALUES(?,?,?,?,?,?)`).run(device_id, ch, now, os || '', app_version || '', country || '');
  const isNew = r.changes > 0;
  if (isNew) bumpHour(ch, 'installs');
  // 若带登录态且 user_account.channel_id 为空，写入首装渠道（文档 4.2）
  if (ch && req.channelId) {
    db.prepare('UPDATE user_account SET channel_id=?, bound_at=? WHERE channel_id IS NULL AND app_account_token=?')
      .run(ch, now, req.channelId); // 注：app_account_token 由 app 内注册写入，此处仅示意
  }
  return ok(res, { channel: ch, is_new: isNew });
}

/* 注册/绑定 appAccountToken（App 首启调用，写入 user_account）；幂等 */
export function registerUser(req, res) {
  const b = parseJson(req._body || '{}') || {};
  const aat = String(b.app_account_token || '').trim();
  if (!aat) return fail(res, 400, '缺 app_account_token');
  const ch = req.channelId || null;
  const device = String(b.device_id || '').trim() || null;
  const r = db.prepare(`INSERT OR IGNORE INTO user_account(app_account_token,channel_id,bound_at,device_id,product_id)
    VALUES(?,?,?,?,?)`).run(aat, ch, ch ? new Date().toISOString() : null, device, b.product_id || null);
  return ok(res, { app_account_token: aat, is_new: r.changes > 0, channel_id: ch });
}
