'use strict';
import { db, getConfig, setConfig } from '../db.js';
import { ok, fail, json, readBody, parseJson, authChannel } from '../http.js';
import { hashPassword, safeEqual, signToken, verifyToken, newSalt, appStoreUrl, shortUrl } from '../config.js';

const CODE_RE = /^[a-z0-9_]{1,30}$/;

/* 登录：渠道代码 + 密码。channel_id 从此刻起绑定到 token。 */
export function login(req, res) {
  const body = parseJson(req._body || '{}') || {};
  const code = String(body.code || '').trim();
  const pwd = String(body.password || body.pwd || '');
  const row = db.prepare('SELECT * FROM channel_account WHERE code=?').get(code);
  if (!row || row.status !== 'active' || !safeEqual(row.pwd_hash, hashPassword(pwd, row.pwd_salt))) {
    return fail(res, 401, '渠道代码或密码错误');
  }
  const token = signToken(code);
  return ok(res, {
    token,
    channel: {
      code: row.code, name: row.name, region: row.region, currency: row.currency,
      pt: row.pt, appStoreUrl: appStoreUrl(row.code), shortUrl: shortUrl(row.code),
    },
  });
}

/* 中间件：解析 token -> req.channelId。接口禁止外部传 channel_id。 */
export function requireAuth(req, res, next) {
  const raw = authChannel(req);
  const ch = verifyToken(raw);
  if (!ch) return fail(res, 401, '登录态无效或已过期', 401);
  const row = db.prepare('SELECT code,status FROM channel_account WHERE code=?').get(ch);
  if (!row || row.status !== 'active') return fail(res, 403, '渠道不可用', 403);
  req.channelId = ch;
  return next();
}

export function me(req, res) {
  const row = db.prepare('SELECT code,name,region,currency,pt,parent_code FROM channel_account WHERE code=?').get(req.channelId);
  return ok(res, { ...row, appStoreUrl: appStoreUrl(row.code), shortUrl: shortUrl(row.code) });
}

/* 渠道自助修改密码：验证旧密码 -> 更新盐与哈希 -> 立即生效（旧 token 不失效，登录态由 token 本身控制） */
export async function changePassword(req, res) {
  const b = parseJson(req._body || '{}') || {};
  const oldPwd = String(b.old_password || '');
  const newPwd = String(b.new_password || '');
  if (newPwd.length < 8) return fail(res, 400, '新密码至少 8 位');
  if (newPwd === oldPwd) return fail(res, 400, '新密码不能与旧密码相同');
  const row = db.prepare('SELECT * FROM channel_account WHERE code=?').get(req.channelId);
  if (!row || !safeEqual(row.pwd_hash, hashPassword(oldPwd, row.pwd_salt))) {
    db.prepare('INSERT INTO security_log(ts,kind,detail) VALUES(?,?,?)')
      .run(new Date().toISOString(), 'bad_password', 'change_password wrong old pwd: ' + req.channelId);
    return fail(res, 401, '旧密码错误');
  }
  const salt = newSalt();
  db.prepare('UPDATE channel_account SET pwd_salt=?, pwd_hash=? WHERE code=?')
    .run(salt, hashPassword(newPwd, salt), req.channelId);
  db.prepare('INSERT INTO security_log(ts,kind,detail) VALUES(?,?,?)')
    .run(new Date().toISOString(), 'password_changed', 'channel ' + req.channelId + ' changed own password');
  return ok(res, { code: req.channelId, password_changed: true });
}

/* 渠道列表：仅运营（用 OP_TOKEN），渠道端不可见他人。 */
export function listChannels(req, res) {
  if (!checkOp(req)) return fail(res, 403, '需要运营令牌');
  const rows = db.prepare(`SELECT code,name,region,currency,pt,scale,unit_price,rate,stock,status,created_at FROM channel_account ORDER BY region,code`).all();
  return ok(res, rows);
}

function checkOp(req) {
  const op = process.env.OP_TOKEN;
  if (!op) return false;
  return authChannel(req) === op;
}

/* 新增/编辑渠道（运营） */
export async function saveChannel(req, res) {
  if (!checkOp(req)) return fail(res, 403, '需要运营令牌');
  const b = parseJson(req._body || '{}') || {};
  const code = String(b.code || '').trim();
  if (!CODE_RE.test(code)) return fail(res, 400, '渠道代码须为 [a-z0-9_]，最长 30 字符');
  const exist = db.prepare('SELECT code FROM channel_account WHERE code=?').get(code);
  const region = String(b.region || '').trim();
  const currency = b.currency === 'USD' ? 'USD' : 'CNY';
  const pt = String(b.pt || getConfig('pt', '')).trim();
  const pwd = String(b.password || '');
  if (exist) {
    const sets = ['name=?', 'region=?', 'currency=?', 'pt=?', 'scale=?', 'unit_price=?', 'rate=?', 'stock=?', 'status=?'];
    const args = [b.name || code, region, currency, pt, Number(b.scale) || 1, Number(b.unit_price) || 0, Number(b.rate) || 0, Number(b.stock) || 0, b.status || 'active', code];
    if (pwd) {
      const salt = newSalt();
      sets.push('pwd_salt=?', 'pwd_hash=?');
      args.splice(args.length - 1, 0, salt, hashPassword(pwd, salt));
    }
    db.prepare(`UPDATE channel_account SET ${sets.join(',')} WHERE code=?`).run(...args);
    // 费率配置：改价=新增版本行，不 update 原行
    if (b.unit_price || b.rate) {
      const today = new Date().toISOString().slice(0, 10);
      db.prepare(`UPDATE commission_config SET effective_to=? WHERE channel_id=? AND model=? AND effective_to IS NULL`).run(today, code, 'per_month');
      db.prepare(`UPDATE commission_config SET effective_to=? WHERE channel_id=? AND model=? AND effective_to IS NULL`).run(today, code, 'revenue_share');
      db.prepare(`INSERT OR REPLACE INTO commission_config(channel_id,model,unit_price,rate,currency,cap_months,effective_from) VALUES(?,?,?,?,?,?,?)`)
        .run(code, 'per_month', Number(b.unit_price) || 0, null, currency, 12, today);
      db.prepare(`INSERT OR REPLACE INTO commission_config(channel_id,model,unit_price,rate,currency,cap_months,effective_from) VALUES(?,?,?,?,?,?,?)`)
        .run(code, 'revenue_share', null, Number(b.rate) || 0, currency, 12, today);
    }
    return ok(res, { code, updated: true });
  }
  if (!pwd) return fail(res, 400, '新增渠道必须设置密码');
  const salt = newSalt();
  db.prepare(`INSERT INTO channel_account(code,name,pwd_salt,pwd_hash,region,currency,pt,scale,unit_price,rate,stock)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(code, b.name || code, salt, hashPassword(pwd, salt), region, currency, pt,
      Number(b.scale) || 1, Number(b.unit_price) || 0, Number(b.rate) || 0, Number(b.stock) || 0);
  const today = new Date().toISOString().slice(0, 10);
  db.prepare('INSERT INTO commission_config(channel_id,model,unit_price,rate,currency,cap_months,effective_from) VALUES(?,?,?,?,?,?,?)')
    .run(code, 'per_month', Number(b.unit_price) || 0, null, currency, 12, today);
  db.prepare('INSERT INTO commission_config(channel_id,model,unit_price,rate,currency,cap_months,effective_from) VALUES(?,?,?,?,?,?,?)')
    .run(code, 'revenue_share', null, Number(b.rate) || 0, currency, 12, today);
  return ok(res, { code, created: true, appStoreUrl: appStoreUrl(code) });
}

export function deleteChannel(req, res) {
  if (!checkOp(req)) return fail(res, 403, '需要运营令牌');
  const code = req.params.code;
  if (req.channelId === code) return fail(res, 400, '不能删除当前登录渠道');
  db.prepare('DELETE FROM channel_account WHERE code=?').run(code);
  return ok(res, { code, deleted: true });
}

/* 全局推广参数（运营） */
export function getPromoCfg(req, res) {
  return ok(res, { app_id: getConfig('app_id'), pt: getConfig('pt'), short_domain: getConfig('short_domain') });
}
export async function savePromoCfg(req, res) {
  if (!checkOp(req)) return fail(res, 403, '需要运营令牌');
  const b = parseJson(req._body || '{}') || {};
  const appId = String(b.app_id || '').trim(), pt = String(b.pt || '').trim(), domain = String(b.short_domain || '').trim().replace(/\/+$/, '');
  if (appId && !/^\d+$/.test(appId)) return fail(res, 400, 'App ID 仅数字');
  if (domain && !/^https?:\/\//.test(domain)) return fail(res, 400, '短链域名须 http(s):// 开头');
  if (appId) setConfig('app_id', appId);
  if (pt) setConfig('pt', pt);
  setConfig('short_domain', domain);
  return ok(res, { app_id: getConfig('app_id'), pt: getConfig('pt'), short_domain: getConfig('short_domain') });
}

/* ==================== 子渠道（推广渠道自助，按需创建） ====================
   规则：
   - 子渠道代码 = 父渠道代码 + '_' + 后缀（如 hongkong_1），全小写 [a-z0-9_]，总长 ≤30
   - 区域 / 币种 / pt 自动继承父渠道；费率继承父渠道当前生效档
   - 子渠道是独立 channel_id：独立 ct、独立短链、独立计数；父渠道看板自动汇总
   - 已产生业务数据的子渠道不可删除，只能停用（防止单方面抹账） */
const likeEscape = s => s.replace(/[_%\\]/g, c => '\\' + c);

export function listSubChannels(req, res) {
  const p = req.channelId;
  const rows = db.prepare(`SELECT code,name,region,currency,status,created_at FROM channel_account
    WHERE code=? OR parent_code=? ORDER BY code`).all(p, p);
  return ok(res, {
    parent: p,
    items: rows.map(r => ({
      ...r,
      is_self: r.code === p,
      appStoreUrl: appStoreUrl(r.code),
      shortUrl: shortUrl(r.code),
    })),
  });
}

export async function createSubChannel(req, res) {
  const p = req.channelId;
  const parent = db.prepare('SELECT * FROM channel_account WHERE code=?').get(p);
  if (!parent) return fail(res, 403, '父渠道不存在', 403);
  if (parent.parent_code) return fail(res, 403, '子渠道不能再创建子渠道');
  const b = parseJson(req._body || '{}') || {};
  const suffix = String(b.suffix || '').trim().toLowerCase();
  if (!/^[a-z0-9_]{1,20}$/.test(suffix)) return fail(res, 400, '子渠道后缀须为 [a-z0-9_]，最长 20 字符');
  const code = p + '_' + suffix;
  if (code.length > 30) return fail(res, 400, '完整代码超长：' + code + '（≤30 字符）');
  if (db.prepare('SELECT code FROM channel_account WHERE code=?').get(code)) return fail(res, 409, '渠道代码已存在：' + code);
  const pwd = String(b.password || '');
  if (pwd.length < 8) return fail(res, 400, '子渠道登录密码至少 8 位');
  const name = String(b.name || '').trim() || code;
  const salt = newSalt();
  db.prepare(`INSERT INTO channel_account(code,name,pwd_salt,pwd_hash,region,currency,pt,scale,unit_price,rate,stock,parent_code)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(code, name, salt, hashPassword(pwd, salt), parent.region, parent.currency, parent.pt, 1, 0, 0, 0, p);
  // 费率继承：复制父渠道当前生效档（幂等：先清孤儿配置行再插入）
  const today = new Date().toISOString().slice(0, 10);
  db.prepare('DELETE FROM commission_config WHERE channel_id=?').run(code);
  const rates = db.prepare(`SELECT model,unit_price,rate,currency,cap_months FROM commission_config
    WHERE channel_id=? AND effective_to IS NULL`).all(p);
  for (const r of rates) {
    db.prepare(`INSERT OR REPLACE INTO commission_config(channel_id,model,unit_price,rate,currency,cap_months,effective_from)
      VALUES(?,?,?,?,?,?,?)`).run(code, r.model, r.unit_price, r.rate, parent.currency, r.cap_months || 12, today);
  }
  db.prepare('INSERT INTO security_log(ts,kind,detail) VALUES(?,?,?)')
    .run(new Date().toISOString(), 'subchannel_created', p + ' -> ' + code + ' by channel self-service');
  return ok(res, { code, name, region: parent.region, currency: parent.currency, password: pwd,
    appStoreUrl: appStoreUrl(code), shortUrl: shortUrl(code), rates_inherited: rates.length });
}

export async function resetSubPassword(req, res) {
  const p = req.channelId;
  const code = String(req.params.code || '');
  if (code === p || !code.startsWith(p + '_')) return fail(res, 403, '只能管理自己的子渠道');
  if (!db.prepare('SELECT code FROM channel_account WHERE code=?').get(code)) return fail(res, 404, '子渠道不存在');
  const b = parseJson(req._body || '{}') || {};
  const pwd = String(b.password || '');
  if (pwd.length < 8) return fail(res, 400, '密码至少 8 位');
  const salt = newSalt();
  db.prepare('UPDATE channel_account SET pwd_salt=?, pwd_hash=? WHERE code=?').run(salt, hashPassword(pwd, salt), code);
  db.prepare('INSERT INTO security_log(ts,kind,detail) VALUES(?,?,?)')
    .run(new Date().toISOString(), 'subchannel_pwd_reset', p + ' reset password of ' + code);
  return ok(res, { code, password_reset: true });
}

export function toggleSubChannel(req, res) {
  const p = req.channelId;
  const code = String(req.params.code || '');
  const action = String((req._bodyObj || {}).action || '');
  if (code === p || !code.startsWith(p + '_')) return fail(res, 403, '只能管理自己的子渠道');
  const row = db.prepare('SELECT code,status FROM channel_account WHERE code=?').get(code);
  if (!row) return fail(res, 404, '子渠道不存在');
  if (action === 'disable') {
    db.prepare(`UPDATE channel_account SET status='paused' WHERE code=?`).run(code);
  } else if (action === 'enable') {
    db.prepare(`UPDATE channel_account SET status='active' WHERE code=?`).run(code);
  } else if (action === 'delete') {
    const hasData =
      db.prepare('SELECT 1 FROM metric_hourly WHERE channel_id=? LIMIT 1').get(code) ||
      db.prepare('SELECT 1 FROM subscription_binding WHERE channel_id=? LIMIT 1').get(code) ||
      db.prepare('SELECT 1 FROM install_log WHERE channel_id=? LIMIT 1').get(code) ||
      db.prepare('SELECT 1 FROM settlement_monthly WHERE channel_id=? LIMIT 1').get(code);
    if (hasData) return fail(res, 409, '该子渠道已产生业务数据，只能停用，不能删除');
    db.prepare('DELETE FROM channel_account WHERE code=?').run(code);
    db.prepare('DELETE FROM commission_config WHERE channel_id=?').run(code);
    db.prepare('INSERT INTO security_log(ts,kind,detail) VALUES(?,?,?)')
      .run(new Date().toISOString(), 'subchannel_deleted', p + ' -> ' + code);
    return ok(res, { code, deleted: true });
  } else {
    return fail(res, 400, 'action 须为 disable / enable / delete');
  }
  db.prepare('INSERT INTO security_log(ts,kind,detail) VALUES(?,?,?)')
    .run(new Date().toISOString(), 'subchannel_' + action, p + ' -> ' + code);
  return ok(res, { code, action });
}
