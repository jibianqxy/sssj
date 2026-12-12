'use strict';
/* 端到端验收：安装上报 → 注册上报(HMAC免登录) → Apple通知带token → 订阅绑定落渠道 → 结算出金额。
   用独立临时 DB（DB_PATH 环境变量），不碰开发/生产数据。
   用法：APPLE_VERIFY=off REPORT_SECRET=testsecret node scripts/test-money-flow.js */
import { db, initSchema } from '../src/db.js';
import { newSalt, hashPassword } from '../src/config.js';
import { hmacSha256 } from '../src/config.js';
import { processNotification } from '../src/routes/apple.js';
import { installReport, registerUser } from '../src/routes/collect.js';

initSchema();
// 隔离：清空所有业务表，只留干净的渠道账号用于测试
db.exec(`DELETE FROM sub_event; DELETE FROM subscription_binding; DELETE FROM metric_hourly;
  DELETE FROM user_account; DELETE FROM install_log; DELETE FROM click_log;
  DELETE FROM settlement_monthly; DELETE FROM commission_config; DELETE FROM channel_account;`);
const salt = newSalt();
db.prepare(`INSERT INTO channel_account(code,name,pwd_salt,pwd_hash,region,currency,unit_price,rate)
  VALUES(?,?,?,?,?,?,?,?)`).run('hongkong', '香港', salt, hashPassword('Demo@2026', salt), '香港', 'USD', 6000, 0.2);
const today = new Date().toISOString().slice(0, 10);
const monthStart = today.slice(0, 8) + '01';
db.prepare(`INSERT INTO commission_config(channel_id,model,unit_price,rate,currency,cap_months,effective_from)
  VALUES('hongkong','per_month',6000,NULL,'USD',12,?)`).run(monthStart);

const cases = [];
function check(name, cond, got) { cases.push({ name, pass: !!cond }); console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}  ${JSON.stringify(got)}`); }
// 模拟 HTTP 响应对象
function mockRes() { return { code: 0, body: null, writeHead(c) { this.code = c; }, end(s) { try { this.body = JSON.parse(s); } catch { this.body = s; } } }; }
const SECRET = process.env.REPORT_SECRET || 'testsecret';

console.log('=== 1. 安装上报：device_id → 渠道 ===');
{
  const device = 'DEV-E2E-1', channel = 'hongkong', ts = Date.now();
  const sign = hmacSha256(SECRET, `${device}|${channel}|${ts}`);
  const res = mockRes();
  installReport({ _body: JSON.stringify({ device_id: device, channel, os: 'iOS', ts, sign }) }, res);
  check('安装上报成功且 is_new', res.body?.data?.is_new === true, res.body);
  const row = db.prepare('SELECT channel_id FROM install_log WHERE device_id=?').get(device);
  check('install_log 记录归属渠道', row?.channel_id === 'hongkong', row);
}

console.log('=== 2. 注册上报：免登录 HMAC，device_id 反查渠道 ===');
{
  const aat = 'AAT-E2E-UUID-1', device = 'DEV-E2E-1', ts = Date.now();
  const sign = hmacSha256(SECRET, `${aat}|${device}|hongkong|${ts}`);
  const res = mockRes();
  // 注意：req 不带任何 channelId / 登录态，模拟 App 真实处境
  registerUser({ _body: JSON.stringify({ app_account_token: aat, device_id: device, channel: 'hongkong', product_id: 'sub_month', ts, sign }) }, res);
  check('免登录注册上报成功(不再401)', res.code === 200 && res.body?.code === 0, res.body);
  const row = db.prepare('SELECT channel_id FROM user_account WHERE app_account_token=?').get(aat);
  check('user_account 归属渠道正确', row?.channel_id === 'hongkong', row);
}

console.log('=== 3. Apple 通知带 appAccountToken 反查归属 ===');
function jws(payload) {
  const h = Buffer.from(JSON.stringify({ alg: 'ES256', x5c: ['test'] })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.sig`;
}
function notify(type, { price = 0, productId = 'sub_month', otx = 'OTX-E2E-1', aat = 'AAT-E2E-UUID-1' } = {}) {
  const payload = { notificationType: type, subtype: null, data: {
    signedTransactionInfo: jws({ transactionId: type + '_' + Date.now(), originalTransactionId: otx, price, currency: 'USD', productId, appAccountToken: aat, purchaseDate: Date.now() }),
    signedRenewalInfo: jws({ autoRenewStatus: 1, productId }),
  } };
  return processNotification(jws(payload), 'rawtest');
}
{
  notify('SUBSCRIBED', { price: 0 });
  notify('DID_RENEW', { price: 19900 }); // 试用转付费
  const b = db.prepare('SELECT channel_id,status,paid_start FROM subscription_binding WHERE original_transaction_id=?').get('OTX-E2E-1');
  check('订阅绑定落在 hongkong 渠道', b?.channel_id === 'hongkong', b);
  check('订阅状态 active 且已付费', b?.status === 'active' && !!b?.paid_start, b);
}

console.log('=== 4. 结算脚本算出金额 ===');
{
  const { execFileSync } = await import('node:child_process');
  const month = new Date().toISOString().slice(0, 7);
  const out = execFileSync(process.execPath, ['scripts/settle.js', month], { encoding: 'utf8' });
  console.log(out.trim());
  const row = db.prepare("SELECT channel_id,period_count,amount,currency FROM settlement_monthly WHERE settle_month=? AND channel_id='hongkong'").get(month + '-01');
  check('结算单已生成且金额>0（钱算得出来）', row && row.amount > 0, row);
  check('结算金额=期次×单价(6000毫)', row && row.amount === row.period_count * 6000, row);
}

console.log('=== 5. 去重口径：一人一次 ===');
{
  const aat = 'AAT-E2E-UUID-1', device = 'DEV-E2E-2', ts = Date.now();
  const sign = hmacSha256(SECRET, `${aat}|${device}|hongkong|${ts}`);
  const res = mockRes();
  registerUser({ _body: JSON.stringify({ app_account_token: aat, device_id: device, channel: 'hongkong', ts, sign }) }, res);
  const n = db.prepare('SELECT COUNT(*) n FROM user_account WHERE app_account_token=?').get(aat).n;
  check('同用户重复注册仍只有1条', n === 1, { n });
}

console.log('=== 6. 时序兜底：Apple 通知先于注册到达，注册补归属不漏算 ===');
{
  db.exec(`DELETE FROM sub_event; DELETE FROM subscription_binding; DELETE FROM metric_hourly;
    DELETE FROM user_account; DELETE FROM install_log;`);
  const lateAat = 'AAT-LATE-1';
  const p = { notificationType: 'SUBSCRIBED', subtype: null, data: {
    signedTransactionInfo: jws({ transactionId: 'late_tx1', originalTransactionId: 'OTX-LATE', price: 19900, productId: 'sub_month', appAccountToken: lateAat, purchaseDate: Date.now() }),
    signedRenewalInfo: jws({ autoRenewStatus: 1 }),
  } };
  processNotification(jws(p), 'raw'); // 通知先到 → 占位用户/绑定 channel_id=NULL
  const ts = Date.now(), device = 'DEV-LATE';
  const sign = hmacSha256(SECRET, `${lateAat}|${device}|hongkong|${ts}`);
  const res = mockRes();
  registerUser({ _body: JSON.stringify({ app_account_token: lateAat, device_id: device, channel: 'hongkong', ts, sign }) }, res);
  const u = db.prepare('SELECT channel_id FROM user_account WHERE app_account_token=?').get(lateAat);
  const bind = db.prepare('SELECT channel_id FROM subscription_binding WHERE original_transaction_id=?').get('OTX-LATE');
  const agg = db.prepare("SELECT subs FROM metric_hourly WHERE channel_id='hongkong'").get();
  check('占位用户归属补齐', u?.channel_id === 'hongkong', u);
  check('占位订阅绑定归属补齐（否则结算漏算）', bind?.channel_id === 'hongkong', bind);
  check('聚合计数重算后归入渠道', (agg?.subs || 0) >= 1, agg);
}

const failed = cases.filter(c => !c.pass);
console.log(`\n${cases.length - failed.length}/${cases.length} passed`);
process.exit(failed.length ? 1 : 0);
