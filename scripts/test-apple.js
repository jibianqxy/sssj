'use strict';
/* Apple 通知状态机验收测试（APPLE_VERIFY=off 下直接构造 payload）。
   用法：APPLE_VERIFY=off node scripts/test-apple.js */
import { db } from '../src/db.js';
import { processNotification } from '../src/routes/apple.js';

// 清空业务数据，保留渠道账号
db.exec('DELETE FROM sub_event; DELETE FROM subscription_binding; DELETE FROM metric_hourly; DELETE FROM user_account;');
db.prepare(`INSERT INTO user_account(app_account_token,channel_id) VALUES(?,?)`).run('AAT-TEST-1', 'hongkong');

function jws(payload) {
  const h = Buffer.from(JSON.stringify({ alg: 'ES256', x5c: ['test'] })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.sig`;
}
function notify(type, { price = 0, subtype = null, productId = 'sub_month', autoRenew = 1, otx = 'OTX-1', txn = null, aat = 'AAT-TEST-1' } = {}) {
  const payload = {
    notificationType: type, subtype,
    data: {
      signedTransactionInfo: jws({ transactionId: txn || (type + '_' + Date.now() + '_' + Math.random()), originalTransactionId: otx, price, currency: 'USD', productId, appAccountToken: aat, purchaseDate: Date.now() }),
      signedRenewalInfo: jws({ autoRenewStatus: autoRenew, productId }),
    },
  };
  return processNotification(jws(payload), 'rawtest');
}
function stats() {
  const m = db.prepare("SELECT clicks,installs,trials,subs,cancels FROM metric_hourly WHERE channel_id='hongkong'").get() || {};
  const b = db.prepare("SELECT status,paid_start FROM subscription_binding WHERE original_transaction_id='OTX-1'").get() || {};
  return { trials: m.trials || 0, subs: m.subs || 0, cancels: m.cancels || 0, status: b.status, paid_start: !!b.paid_start };
}
const cases = [];
function check(name, cond, got) { cases.push({ name, pass: !!cond, got }); console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}  ${JSON.stringify(got)}`); }

console.log('=== 用例4：试用转付费 ===');
notify('SUBSCRIBED', { price: 0, productId: 'sub_month' });
check('试用开通 trials+1', stats().trials === 1, stats());
notify('DID_RENEW', { price: 19900, productId: 'sub_month' }); // 试用结束首次扣款发 DID_RENEW
check('试用转付费 subs+1（P0-2）', stats().subs === 1 && stats().paid_start, stats());

console.log('=== 重推幂等（用例12）===');
notify('DID_RENEW', { price: 19900, productId: 'sub_month', txn: 'DID_RENEW_same' });
check('重推不重复计 subs', stats().subs === 1, stats());

console.log('=== 用例10/11：关自动续订 + 重开 ===');
notify('DID_CHANGE_RENEWAL_STATUS', { autoRenew: 0 });
check('关续订 cancels+1', stats().cancels === 1, stats());
notify('DID_CHANGE_RENEWAL_STATUS', { autoRenew: 1 });
check('重开 cancels-1', stats().cancels === 0, stats());

console.log('=== 用例8：退款 ===');
notify('REFUND', { price: 19900 });
check('退款 cancels+1 且 refunded', stats().cancels === 1 && stats().status === 'refunded', stats());
notify('REFUND_REVERSED', { price: 19900 });
check('退款撤销 cancels-1 且恢复 active', stats().cancels === 0 && stats().status === 'active', stats());

console.log('=== 年付双重计费防护（P0-1）===');
const before = stats().subs;
notify('SUBSCRIBED', { price: 99900, productId: 'sub_year', otx: 'OTX-YEAR' });
const yearBind = db.prepare("SELECT plan_type FROM subscription_binding WHERE original_transaction_id='OTX-YEAR'").get();
check('年付标记 revenue_share', yearBind && yearBind.plan_type === 'revenue_share', yearBind);
check('年付首订计 subs（属首次付费）', stats().subs === before + 1, stats());

const failed = cases.filter(c => !c.pass);
console.log(`\n${cases.length - failed.length}/${cases.length} passed`);
process.exit(failed.length ? 1 : 0);
