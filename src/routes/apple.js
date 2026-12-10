'use strict';
import { db, bumpHour } from '../db.js';
import { ok, fail, readBody, parseJson, json } from '../http.js';
import { verifySignedPayload, decodeSignedData } from '../apple-verify.js';

/* Apple 通知：先回 200，业务异步处理（文档 4.3 第 1 步）。 */
export async function notify(req, res) {
  const text = req._body || await readBody(req);
  const b = parseJson(text) || {};
  const jws = b.signedPayload;
  // 立即回 200，随后异步处理
  ok(res, { received: true });
  setImmediate(() => processNotification(jws, text).catch(e => console.error('[apple] process error:', e.message)));
}

/* 判定产品形态：productId 中含 year/annual/12m 等 → revenue_share，否则 per_month */
function planOf(productId) {
  const p = String(productId || '').toLowerCase();
  if (/year|annual|12m|yearly/.test(p)) return 'revenue_share';
  if (/month|monthly|1m/.test(p)) return 'per_month';
  return 'unknown';
}

/* 核心状态机。所有计数变化都围绕 cancels 净额与 subs 首次付费。 */
export function processNotification(jws, rawText) {
  let payload;
  try {
    payload = verifySignedPayload(jws);
  } catch (e) {
    db.prepare('INSERT INTO security_log(ts,kind,detail) VALUES(?,?,?)').run(new Date().toISOString(), 'bad_jws', String(e.message));
    return;
  }

  const ntype = payload.notificationType;
  const subtype = payload.subtype || null;
  const data = payload.data || {};
  let tx, renewal;
  try {
    tx = decodeSignedData(data.signedTransactionInfo);
    if (data.signedRenewalInfo) renewal = decodeSignedData(data.signedRenewalInfo);
  } catch (e) {
    db.prepare('INSERT INTO security_log(ts,kind,detail) VALUES(?,?,?)').run(new Date().toISOString(), 'bad_jws', 'inner: ' + e.message);
    return;
  }

  const txId = tx.transactionId;
  const otx = tx.originalTransactionId;
  if (!txId || !otx) return;

  // 幂等：同一 transaction_id + notification_type 只处理一次
  const ins = db.prepare(`INSERT OR IGNORE INTO sub_event
    (transaction_id,original_transaction_id,notification_type,subtype,event_ts,price,currency,offer_type,product_id,plan_type,channel_id,cancel_kind,raw_jws)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const eventTs = new Date(Number(tx.purchaseDate || tx.signedDate || Date.now())).toISOString();
  const price = Number(tx.price || 0);
  const productId = tx.productId || null;
  const plan = planOf(productId);
  // appAccountToken 在 signedTransactionInfo 里
  const aat = tx.appAccountToken || null;

  // 反查用户与归属：只有 trial/active 的绑定才参与归因
  const user = aat ? db.prepare('SELECT user_id,channel_id FROM user_account WHERE app_account_token=?').get(aat) : null;
  let bind = db.prepare('SELECT * FROM subscription_binding WHERE original_transaction_id=?').get(otx);
  let channelId = bind ? bind.channel_id : (user ? user.channel_id : null);

  // cancel_kind 与计数方向
  let cancelKind = null, cancelDelta = 0, subDelta = 0, trialDelta = 0, newStatus = null;
  const isTrial = ntype === 'SUBSCRIBED' && (price === 0 || subtype === 'FREE_TRIAL');
  const isFirstPaid = (ntype === 'SUBSCRIBED' || ntype === 'DID_RENEW' || ntype === 'OFFER_REDEEMED') && price > 0;
  const isResubscribe = subtype === 'RESUBSCRIBE';

  switch (ntype) {
    case 'SUBSCRIBED':
    case 'OFFER_REDEEMED':
      if (isTrial) { trialDelta = 1; newStatus = 'trial'; }
      else if (price > 0) {
        // 审核修正 P0-2：首次付费计订阅数；RESUBSCRIBE 同 otx 不再 +1
        if (!bind || !bind.paid_start) subDelta = isResubscribe && bind ? 0 : 1;
        newStatus = 'active';
      }
      break;
    case 'DID_RENEW':
      // 审核修正 P0-2：Apple 试用结束首次扣款发 DID_RENEW；若 paid_start 空则计 1 期订阅
      if (price > 0 && (!bind || !bind.paid_start)) subDelta = 1;
      newStatus = 'active';
      break;
    case 'DID_CHANGE_RENEWAL_STATUS': {
      const auto = renewal && renewal.autoRenewStatus !== undefined ? Number(renewal.autoRenewStatus) : (tx.autoRenewStatus !== undefined ? Number(tx.autoRenewStatus) : 0);
      if (auto === 0) { cancelKind = 'autorenew_off'; cancelDelta = 1; }
      else { cancelKind = 'reopen'; cancelDelta = -1; } // 重开撤销
      newStatus = 'active';
      break;
    }
    case 'EXPIRED':
    case 'GRACE_PERIOD_EXPIRED':
      cancelKind = 'expired'; cancelDelta = 1; newStatus = 'churned';
      break;
    case 'REFUND':
      cancelKind = 'refund'; cancelDelta = 1; newStatus = 'refunded';
      break;
    case 'REFUND_REVERSED':
      cancelKind = 'refund_reversed'; cancelDelta = -1; newStatus = 'active';
      break;
    case 'REFUND_DECLINED':
      break;
    default:
      break;
  }

  // 落 sub_event（唯一键挡重推）
  const r = ins.run(txId, otx, ntype, subtype, eventTs, price, tx.currency || null, tx.offerType != null ? Number(tx.offerType) : null,
    productId, plan, channelId, cancelKind, rawText || jws);
  if (r.changes === 0) return; // 重推：丢弃，不重复计数

  // 建绑 / 更新绑定
  if (!bind) {
    db.prepare(`INSERT INTO subscription_binding
      (original_transaction_id,user_id,channel_id,product_id,plan_type,status,trial_start,paid_start,end_at,last_event_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(otx, user ? user.user_id : (aat ? insertStubUser(aat) : insertStubUser('stub-' + otx)), channelId, productId, plan,
        newStatus || 'trial', isTrial ? eventTs : null, isFirstPaid ? eventTs : null, null, eventTs);
    bind = db.prepare('SELECT * FROM subscription_binding WHERE original_transaction_id=?').get(otx);
  } else {
    const sets = ['last_event_at=?'];
    const args = [eventTs];
    if (newStatus) { sets.push('status=?'); args.push(newStatus); }
    if (isTrial && !bind.trial_start) { sets.push('trial_start=?'); args.push(eventTs); }
    // 审核修正 P0-2：DID_RENEW 首次付费写 paid_start
    if (price > 0 && !bind.paid_start) { sets.push('paid_start=?'); args.push(eventTs); }
    if (productId && !bind.product_id) { sets.push('product_id=?', 'plan_type=?'); args.push(productId, plan); }
    if (newStatus === 'churned' || newStatus === 'refunded') { sets.push('end_at=?'); args.push(eventTs); }
    if (newStatus === 'active' && (bind.status === 'churned' || bind.status === 'refunded')) { sets.push('end_at=NULL'); }
    args.push(otx);
    db.prepare(`UPDATE subscription_binding SET ${sets.join(',')} WHERE original_transaction_id=?`).run(...args);
  }

  // 计数口径（用户确认）：扣款成功那一刻建立归属；退订即无归属。
  // 订阅/试用计数只认事件后的有效状态 trial/active（撤销恢复 active 后重新归属）。
  const effectiveStatus = newStatus || bind.status;
  const countCh = (bind.channel_id && effectiveStatus !== 'churned' && effectiveStatus !== 'refunded') ? bind.channel_id : null;
  const now = new Date(eventTs);
  if (subDelta && countCh) bumpHour(countCh, 'subs', now, subDelta);
  if (trialDelta && countCh) bumpHour(countCh, 'trials', now, trialDelta);
  if (cancelDelta) {
    // 取消按绑定渠道记（重开/退款撤销为 -1）；退订后该渠道不再计入"当前有效订阅"存量
    if (bind.channel_id) bumpHour(bind.channel_id, 'cancels', now, cancelDelta);
  }
  return { ntype, otx, channelId, subDelta, trialDelta, cancelDelta, newStatus, plan };
}

function insertStubUser(aat) {
  db.prepare('INSERT OR IGNORE INTO user_account(app_account_token,channel_id) VALUES(?,NULL)').run(aat);
  return db.prepare('SELECT user_id FROM user_account WHERE app_account_token=?').get(aat).user_id;
}
