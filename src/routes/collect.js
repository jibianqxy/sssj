'use strict';
import { db, bumpHour, rebuildHour } from '../db.js';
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
  return ok(res, { channel: ch, is_new: isNew });
}

/* POST /api/v1/user/register：免登录 HMAC 验签 + device_id 反查首装渠道，写入归属。
   App 是面向所有渠道的通用 App，不可能持有某渠道的后台登录态，故不能用 needAuth。
   归属权威来源是 install_log（首装时短链/Universal Link 带入的 channel），
   device_id → channel_id 已由 install 上报落库；请求里也可带 channel 作兜底（纳入签名）。
   app_account_token UNIQUE，一个 Apple 用户无论登录多少次都只归属一次。 */
export function registerUser(req, res) {
  const b = parseJson(req._body || '{}') || {};
  const aat = String(b.app_account_token || '').trim();
  const device = String(b.device_id || '').trim();
  const channel = String(b.channel || '').trim();
  const ts = b.ts;
  const sign = String(b.sign || '');
  if (!aat || !device || !ts || !sign) return fail(res, 400, '缺字段: app_account_token/device_id/ts/sign');
  if (Math.abs(Date.now() - Number(ts)) > 10 * 60 * 1000) return fail(res, 403, '时间戳超窗');
  const expect = hmacSha256(REPORT_SECRET, `${aat}|${device}|${channel}|${ts}`);
  if (expect !== sign) {
    secLog('bad_sign', `register|${aat.slice(0, 8)}`);
    return fail(res, 403, '签名无效');
  }
  // 归属：优先 install_log 首装渠道（权威），否则用请求上报的 channel（须为有效渠道）
  const inst = db.prepare('SELECT channel_id,country FROM install_log WHERE device_id=?').get(device);
  let ch = inst && inst.channel_id ? inst.channel_id : null;
  if (!ch && channel && db.prepare('SELECT code FROM channel_account WHERE code=?').get(channel)) ch = channel;
  // 来源固定 apple（此接口以 app_account_token 为键）；h5 用户走 /user/register-h5。
  // 国家按"首次写入为准、不清除"：已有记录的国家 > 安装记录 > 本次上报。
  // apple 用户可用 h5_ref 关联一个 H5 身份。
  const source = 'apple';
  const existing = db.prepare('SELECT country FROM user_account WHERE app_account_token=?').get(aat);
  const country = (existing && existing.country) || (inst && inst.country) || String(b.country || '').trim() || '';
  const h5ref = String(b.h5_ref || '').trim();
  const now = new Date().toISOString();
  const r = db.prepare(`INSERT OR IGNORE INTO user_account
    (app_account_token,channel_id,bound_at,device_id,product_id,source,country,h5_ref)
    VALUES(?,?,?,?,?,?,?,?)`).run(aat, ch, ch ? now : null, device, b.product_id || null, source, country, h5ref);
  // 填空（不清除）：无论新旧记录，只补空字段，已有非空值一律保留，不被后续注册/通知覆盖。
  const cur = db.prepare('SELECT channel_id,bound_at FROM user_account WHERE app_account_token=?').get(aat);
  const wasUnbound = !cur.channel_id; // 记录 UPDATE 前的归属状态，供下方时序兜底判断
  const fillBoundAt = (!cur.bound_at && ch) ? now : cur.bound_at;
  db.prepare(`UPDATE user_account SET
      channel_id=COALESCE(channel_id,?),
      bound_at=?,
      device_id=COALESCE(NULLIF(device_id,''),?),
      product_id=COALESCE(NULLIF(product_id,''),?),
      country=COALESCE(NULLIF(country,''),?),
      h5_ref=COALESCE(NULLIF(h5_ref,''),?)
    WHERE app_account_token=?`)
    .run(ch, fillBoundAt, device, b.product_id || null, country, h5ref, aat);
  // 时序兜底：Apple 通知可能先于注册到达并建了 channel_id=NULL 的占位用户/绑定，
  // 此处一并补齐归属，并重建受影响小时的聚合，避免这笔订阅因无归属而漏算钱。
  if (ch && wasUnbound) {
    const uid = db.prepare('SELECT user_id FROM user_account WHERE app_account_token=?').get(aat)?.user_id;
    if (uid) {
      const otxs = db.prepare('SELECT original_transaction_id FROM subscription_binding WHERE user_id=? AND channel_id IS NULL').all(uid);
      db.prepare('UPDATE subscription_binding SET channel_id=? WHERE user_id=? AND channel_id IS NULL').run(ch, uid);
      for (const o of otxs) {
        db.prepare('UPDATE sub_event SET channel_id=? WHERE original_transaction_id=? AND channel_id IS NULL').run(ch, o.original_transaction_id);
        const evs = db.prepare('SELECT DISTINCT substr(event_ts,1,10) dt, CAST(substr(event_ts,12,2) AS INTEGER) hr FROM sub_event WHERE original_transaction_id=?').all(o.original_transaction_id);
        for (const e of evs) if (e.dt && e.hr != null) rebuildHour(e.dt, e.hr);
      }
    }
  }
  return ok(res, { app_account_token: aat, is_new: r.changes > 0, channel_id: ch });
}

/* POST /api/v1/user/register-h5：H5 来源用户注册（免登录 HMAC 签名，填空不清除）。
   H5 用户没有 app_account_token，用 H5 侧用户 ID 加 'h5:' 前缀作为唯一键，
   与 Apple UUID 隔离，不干扰 Apple 通知反查。来源固定 h5。 */
export function registerH5(req, res) {
  const b = parseJson(req._body || '{}') || {};
  const uid = String(b.h5_user_id || '').trim();
  const channel = String(b.channel || '').trim();
  const country = String(b.country || '').trim();
  const ts = b.ts;
  const sign = String(b.sign || '');
  if (!uid || !ts || !sign) return fail(res, 400, '缺字段: h5_user_id/ts/sign');
  if (Math.abs(Date.now() - Number(ts)) > 10 * 60 * 1000) return fail(res, 403, '时间戳超窗');
  const expect = hmacSha256(REPORT_SECRET, `${uid}|${channel}|${ts}`);
  if (expect !== sign) {
    secLog('bad_sign', `register-h5|${uid.slice(0, 8)}`);
    return fail(res, 403, '签名无效');
  }
  const aat = 'h5:' + uid; // 隔离命名空间，避免与 Apple UUID 冲突
  let ch = channel && db.prepare('SELECT code FROM channel_account WHERE code=?').get(channel) ? channel : null;
  const r = db.prepare(`INSERT OR IGNORE INTO user_account
    (app_account_token,channel_id,bound_at,source,country,device_id)
    VALUES(?,?,?,'h5',?,?)`).run(aat, ch, ch ? new Date().toISOString() : null, country, String(b.device_id || '').trim() || null);
  // 填空不清除：已有记录只补空字段
  const cur = db.prepare('SELECT channel_id,bound_at FROM user_account WHERE app_account_token=?').get(aat);
  const fillBoundAt = (!cur.bound_at && ch) ? new Date().toISOString() : cur.bound_at;
  db.prepare(`UPDATE user_account SET
      channel_id=COALESCE(channel_id,?), bound_at=?,
      country=COALESCE(NULLIF(country,''),?),
      device_id=COALESCE(NULLIF(device_id,''),?)
    WHERE app_account_token=?`)
    .run(ch, fillBoundAt, country, String(b.device_id || '').trim() || null, aat);
  return ok(res, { h5_user_id: uid, is_new: r.changes > 0, channel_id: ch, source: 'h5' });
}

/* POST /api/v1/user/enrich：apple 用户补充信息并绑定关联 H5 身份（填空，不清除）。
   App 端用 app_account_token + device_id 签名；只补 country / h5_ref，
   已有非空值保留。source 始终是 apple，关联 H5 只写 h5_ref（不新增来源类型）。 */
export function enrichUser(req, res) {
  const b = parseJson(req._body || '{}') || {};
  const aat = String(b.app_account_token || '').trim();
  const device = String(b.device_id || '').trim();
  const ts = b.ts;
  const sign = String(b.sign || '');
  if (!aat || !ts || !sign) return fail(res, 400, '缺字段: app_account_token/ts/sign');
  if (Math.abs(Date.now() - Number(ts)) > 10 * 60 * 1000) return fail(res, 403, '时间戳超窗');
  const expect = hmacSha256(REPORT_SECRET, `${aat}|${device}|${ts}`);
  if (expect !== sign) {
    secLog('bad_sign', `enrich|${aat.slice(0, 8)}`);
    return fail(res, 403, '签名无效');
  }
  const user = db.prepare('SELECT user_id,country,h5_ref,source FROM user_account WHERE app_account_token=?').get(aat);
  if (!user) return fail(res, 404, '用户不存在');
  const country = String(b.country || '').trim();
  const h5ref = String(b.h5_ref || '').trim();
  db.prepare(`UPDATE user_account SET
      country=COALESCE(NULLIF(country,''),?),
      h5_ref=COALESCE(NULLIF(h5_ref,''),?)
    WHERE app_account_token=?`).run(country, h5ref, aat);
  const after = db.prepare('SELECT source,country,h5_ref FROM user_account WHERE app_account_token=?').get(aat);
  return ok(res, after);
}
