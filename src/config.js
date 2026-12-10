'use strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfig, setConfig } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');

/* 密钥：生产必须设置环境变量。多实例部署下若走"随机生成落盘"，各实例密钥不一致
 * 会导致 A 实例签的 token 在 B 实例校验失败，因此缺省改为稳定派生值（仅开发/沙箱用）。 */
function loadSecret(name, envName) {
  if (process.env[envName]) return process.env[envName];
  const file = path.join(ROOT, 'data', `.${name}.secret`);
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  return crypto.createHash('sha256').update('channel-backend-dev-fallback:' + name).digest('hex');
}
export const TOKEN_SECRET = loadSecret('token', 'TOKEN_SECRET');       // 登录 token 签名
export const TOKEN_MODE = process.env.TOKEN_SECRET ? 'env' : 'derived';
export const REPORT_SECRET = loadSecret('report', 'REPORT_SECRET');    // install 上报 HMAC
export const IP_SALT = loadSecret('ipsalt', 'IP_SALT');                // ip_hash 盐，季度轮换

export const APP_ID = process.env.APP_ID || '6839434890';
export const PROVIDER_TOKEN = process.env.PROVIDER_TOKEN || '129872365';
export const PORT = Number(process.env.PORT || 3000);
export const TRUST_PROXY = process.env.TRUST_PROXY !== 'false';

/* 推广参数默认写入 app_config（可被管理接口覆盖） */
export function ensureDefaults() {
  if (!getConfig('app_id')) setConfig('app_id', APP_ID);
  if (!getConfig('pt')) setConfig('pt', PROVIDER_TOKEN);
  if (!getConfig('short_domain')) setConfig('short_domain', '');
}

export function appStoreUrl(code) {
  const appId = getConfig('app_id', APP_ID), pt = getConfig('pt', PROVIDER_TOKEN);
  return `https://apps.apple.com/app/apple-store/id${appId}?pt=${pt}&ct=${code}&mt=8`;
}
export function shortUrl(code) {
  const domain = getConfig('short_domain', '').replace(/\/+$/, '');
  return domain ? `${domain}/go/${code}` : '';
}

/* 密码加盐哈希：HMAC-SHA256(salt, password) */
export function hashPassword(password, salt) {
  return crypto.createHmac('sha256', salt).update(password).digest('hex');
}
export function newSalt() { return crypto.randomBytes(16).toString('hex'); }
export function safeEqual(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/* 登录 token：base64url(payload).hmac，含 channel + exp，无状态。 */
export function signToken(channel) {
  const payload = Buffer.from(JSON.stringify({ ch: channel, exp: Date.now() + 12 * 3600 * 1000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
export function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const expect = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  if (!safeEqual(sig, expect)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!data.ch || !data.exp || Date.now() > data.exp) return null;
    return data.ch;
  } catch { return null; }
}

export function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
export function sha1(s) { return crypto.createHash('sha1').update(s).digest('hex'); }
export function hmacSha256(secret, s) { return crypto.createHmac('sha256', secret).update(s).digest('hex'); }
export function clientIp(req) {
  if (TRUST_PROXY) {
    const xf = req.headers['x-forwarded-for'];
    if (xf) return String(xf).split(',')[0].trim();
  }
  return req.socket?.remoteAddress || '';
}
