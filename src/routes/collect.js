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

/* GET /go/{channel}：点击去重 → 落 click_log → 302 到 App Store */
export function go(req, res) {
  const code = req.params.channel;
  const row = db.prepare('SELECT code FROM channel_account WHERE code=? AND status=?').get(code, 'active');
  if (!row) {
    secLog('invalid_channel', code);
    res.writeHead(302, { Location: `https://apps.apple.com/app/apple-store/id${APP_ID}` });
    return res.end();
  }
  const ip = clientIp(req);
  const ipHash = sha256(ip + IP_SALT);
  if (!allowRate(ip)) { secLog('rate_limit', code, ipHash); return send(res, 429, 'too many requests'); }
  const ua = String(req.headers['user-agent'] || '');
  const uaHash = sha256(ua);
  const bucket = Math.floor(Date.now() / 1000 / 1800);
  const dedupKey = sha1([code, ipHash, uaHash, bucket].join('|'));
  const now = new Date().toISOString();
  const ref = db.prepare(`INSERT OR IGNORE INTO click_log(ts,channel_id,ip_hash,ua_hash,dedup_key,landing,referer,country)
    VALUES(?,?,?,?,?,?,?,?)`).run(now, code, ipHash, uaHash, dedupKey, req.url, String(req.headers['referer'] || ''), String(req.headers['cloudfront-viewer-country'] || ''));
  if (ref.changes > 0) bumpHour(code, 'clicks');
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
