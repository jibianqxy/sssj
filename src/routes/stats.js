'use strict';
import { db } from '../db.js';
import { ok } from '../http.js';

const ZERO = { clicks: 0, installs: 0, trials: 0, subs: 0, cancels: 0 };
function sum(rows) {
  return rows.reduce((a, r) => {
    for (const k of Object.keys(ZERO)) a[k] += Number(r[k] || 0);
    return a;
  }, { ...ZERO });
}

/* GET /api/v1/channel/stats —— 只读 metric_hourly，不扫明细。channel_id 从 token 取。 */
export function stats(req, res) {
  const ch = req.channelId;
  const q = req._query || new URLSearchParams();
  const { from, to } = q.has('from') ? { from: q.get('from'), to: q.get('to') } : { from: new Date().toISOString().slice(0, 10), to: new Date().toISOString().slice(0, 10) };
  const today = new Date().toISOString().slice(0, 10);
  const monthStart = today.slice(0, 8) + '01';

  const todayRows = db.prepare('SELECT * FROM metric_hourly WHERE channel_id=? AND dt=?').all(ch, today);
  const monthRows = db.prepare('SELECT * FROM metric_hourly WHERE channel_id=? AND dt>=? AND dt<=?').all(ch, monthStart, today);
  const rangeRows = db.prepare('SELECT * FROM metric_hourly WHERE channel_id=? AND dt>=? AND dt<=?').all(ch, from, to);

  // 有效订阅存量：扣款成功且有归属、未退订；退订即无归属
  const active = db.prepare(`SELECT COUNT(*) n FROM subscription_binding
    WHERE channel_id=? AND status='active' AND paid_start IS NOT NULL`).get(ch).n;

  const series = rangeRows.map(r => ({
    ts: `${r.dt}T${String(r.hour).padStart(2, '0')}:00:00Z`,
    clicks: r.clicks, installs: r.installs, trials: r.trials, subs: r.subs, cancels: r.cancels,
  })).sort((a, b) => a.ts.localeCompare(b.ts));

  return ok(res, {
    channel_id: ch,
    today: sum(todayRows),
    month: sum(monthRows),
    active_subscriptions: active,
    series,
    updated_at: new Date().toISOString(),
  });
}

/* 结算单接口：某月某渠道，含可自核明细 */
export function settlement(req, res) {
  const ch = req.channelId;
  const month = (req._query.get('month') || new Date().toISOString().slice(0, 7)) + '-01';
  const rows = db.prepare('SELECT * FROM settlement_monthly WHERE settle_month=? AND channel_id=? ORDER BY model').all(month, ch);
  // 明细：该渠道绑定，含订阅开始日、产品名、交易号末6位、退订原因
  const details = db.prepare(`SELECT b.original_transaction_id, b.product_id, b.plan_type, b.status,
      b.paid_start, b.trial_start, b.end_at, e.notification_type AS cancel_reason, e.cancel_kind
    FROM subscription_binding b
    LEFT JOIN sub_event e ON e.original_transaction_id=b.original_transaction_id AND e.cancel_kind IS NOT NULL
    WHERE b.channel_id=? AND b.paid_start IS NOT NULL
    ORDER BY b.paid_start DESC LIMIT 500`).all(ch);
  return ok(res, {
    settle_month: month, channel_id: ch,
    items: rows.map(r => ({ ...r })),
    details: details.map(d => ({
      ...d,
      txn_tail: d.original_transaction_id.slice(-6),
      product_name: d.product_id || '—',
    })),
  });
}

/* 运营：锁定结算单（locked 后数据库触发器禁止改） */
export function lockSettlement(req, res) {
  if (authOp(req) === false) return res.writeHead(403).end(JSON.stringify({ code: 403, msg: '需要运营令牌' }));
  const b = req._bodyObj || {};
  const month = String(b.month || '').slice(0, 7) + '-01';
  const ch = String(b.channel || '');
  const r = db.prepare(`UPDATE settlement_monthly SET status='locked', locked_at=datetime('now')
    WHERE settle_month=? AND channel_id=? AND status='draft'`).run(month, ch);
  return ok(res, { locked: r.changes });
}
function authOp(req) {
  const op = process.env.OP_TOKEN;
  if (!op) return false;
  return (req.headers['authorization'] || '') === 'Bearer ' + op;
}
