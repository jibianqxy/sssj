'use strict';
import { db } from '../db.js';
import { ok } from '../http.js';

const ZERO = { clicks: 0, installs: 0, trials: 0, subs: 0, cancels: 0 };

/* 渠道树：自身 + 全部子渠道（code = 父_后缀）。LIKE 转义 _ 与 %。 */
const likeEscape = s => s.replace(/[_%\\]/g, c => '\\' + c);
function treeChannels(ch) {
  // 子渠道禁止嵌套，树深固定两层：自身 + 直接子渠道
  return db.prepare(`SELECT code,name,status FROM channel_account
    WHERE code=? OR parent_code=? ORDER BY code`).all(ch, ch);
}
function sumIds(rowsByIds) {
  return rowsByIds.reduce((a, r) => {
    for (const k of Object.keys(ZERO)) a[k] += Number(r[k] || 0);
    return a;
  }, { ...ZERO });
}

function sum(rows) {
  return rows.reduce((a, r) => {
    for (const k of Object.keys(ZERO)) a[k] += Number(r[k] || 0);
    return a;
  }, { ...ZERO });
}

/* GET /api/v1/channel/stats —— 只读 metric_hourly，不扫明细。
   渠道树口径：本渠道 + 全部子渠道（hongkong_1 等）自动汇总，breakdown 给出各渠道独立数。 */
export function stats(req, res) {
  const ch = req.channelId;
  const q = req._query || new URLSearchParams();
  const { from, to } = q.has('from') ? { from: q.get('from'), to: q.get('to') } : { from: new Date().toISOString().slice(0, 10), to: new Date().toISOString().slice(0, 10) };
  const today = new Date().toISOString().slice(0, 10);
  const monthStart = today.slice(0, 8) + '01';

  const tree = treeChannels(ch);
  const ids = tree.map(t => t.code);
  const ph = ids.map(() => '?').join(',');

  const todayRows = db.prepare(`SELECT * FROM metric_hourly WHERE channel_id IN (${ph}) AND dt=?`).all(...ids, today);
  const monthRows = db.prepare(`SELECT * FROM metric_hourly WHERE channel_id IN (${ph}) AND dt>=? AND dt<=?`).all(...ids, monthStart, today);
  const rangeRows = db.prepare(`SELECT * FROM metric_hourly WHERE channel_id IN (${ph}) AND dt>=? AND dt<=?`).all(...ids, from, to);

  const active = db.prepare(`SELECT COUNT(*) n FROM subscription_binding
    WHERE channel_id IN (${ph}) AND status='active' AND paid_start IS NOT NULL`).get(...ids).n;
  // 注册用户数（app_account_token 首启写入 user_account），按渠道树统计
  const regToday = db.prepare(`SELECT COUNT(*) n FROM user_account
    WHERE channel_id IN (${ph}) AND substr(created_at,1,10)>=?`).get(...ids, today).n;
  const regMonth = db.prepare(`SELECT COUNT(*) n FROM user_account
    WHERE channel_id IN (${ph}) AND substr(created_at,1,10)>=?`).get(...ids, monthStart).n;
  const regTotal = db.prepare(`SELECT COUNT(*) n FROM user_account WHERE channel_id IN (${ph})`).get(...ids).n;
  const regDist = regDistribution(ph, ids); // 来源/国家分布（按渠道树）

  // 小时序列：整树按小时合并
  const byHour = new Map();
  for (const r of rangeRows) {
    const ts = `${r.dt}T${String(r.hour).padStart(2, '0')}:00:00Z`;
    const cur = byHour.get(ts) || { ts, ...ZERO };
    for (const k of Object.keys(ZERO)) cur[k] += Number(r[k] || 0);
    byHour.set(ts, cur);
  }
  const series = [...byHour.values()].sort((a, b) => a.ts.localeCompare(b.ts));

  // 明细：每个渠道独立计数（含自身）
  const breakdown = tree.map(t => {
    const id = [t.code];
    const ph1 = '?';
    const bt = db.prepare(`SELECT * FROM metric_hourly WHERE channel_id IN (${ph1}) AND dt=?`).all(...id, today);
    const bm = db.prepare(`SELECT * FROM metric_hourly WHERE channel_id IN (${ph1}) AND dt>=? AND dt<=?`).all(...id, monthStart, today);
    const ba = db.prepare(`SELECT COUNT(*) n FROM subscription_binding WHERE channel_id IN (${ph1}) AND status='active' AND paid_start IS NOT NULL`).get(...id).n;
    const dReg = db.prepare(`SELECT COUNT(*) n FROM user_account WHERE channel_id IN (${ph1})`).get(...id).n;
    return { code: t.code, name: t.name, is_self: t.code === ch, status: t.status,
      today: sum(bt), month: sum(bm), active_subscriptions: ba,
      registered_users: dReg };
  });

  return ok(res, {
    channel_id: ch,
    today: sum(todayRows),
    month: sum(monthRows),
    active_subscriptions: active,
    registered_users: { today: regToday, month: regMonth, total: regTotal },
    reg_sources: regDist.sources, reg_countries: regDist.countries,
    sub_channels: ids.length - 1,
    breakdown,
    series,
    updated_at: new Date().toISOString(),
  });
}

/* 结算单接口：某月某渠道，含可自核明细 */
export function settlement(req, res) {
  const ch = req.channelId;
  const month = (req._query.get('month') || new Date().toISOString().slice(0, 7)) + '-01';
  const ids = treeChannels(ch).map(t => t.code);
  const ph = ids.map(() => '?').join(',');
  const rows = db.prepare(`SELECT * FROM settlement_monthly WHERE settle_month=? AND channel_id IN (${ph}) ORDER BY channel_id, model`).all(month, ...ids);
  const items = rows.map(r => ({ ...r }));
  const selfItems = items.filter(i => i.channel_id === ch);
  const subsItems = items.filter(i => i.channel_id !== ch);
  // 明细：整树绑定，含订阅开始日、产品名、交易号末6位、退订原因、归属渠道
  const details = db.prepare(`SELECT b.channel_id, b.original_transaction_id, b.product_id, b.plan_type, b.status,
      b.paid_start, b.trial_start, b.end_at, e.notification_type AS cancel_reason, e.cancel_kind
    FROM subscription_binding b
    LEFT JOIN sub_event e ON e.original_transaction_id=b.original_transaction_id AND e.cancel_kind IS NOT NULL
    WHERE b.channel_id IN (${ph}) AND b.paid_start IS NOT NULL
    ORDER BY b.paid_start DESC LIMIT 500`).all(...ids);
  return ok(res, {
    settle_month: month, channel_id: ch,
    sub_channels: ids.length - 1,
    items: selfItems,
    subs_items: subsItems,
    total: items.reduce((s, i) => s + i.amount, 0),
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
  /* 前端统一发 X-Channel-Token；兼容 Authorization: Bearer（curl/脚本调试用） */
  const t = req.headers['x-channel-token'] ||
    String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
  return t === op;
}

/* GET /api/v1/op/overview —— 运营总盘（总包商视角）：
   全渠道实时汇总指标 + 分渠道明细（整树口径，含子渠道），替代去 App Store Connect 看数。 */
export function overview(req, res) {
  if (!authOp(req)) return res.writeHead(403).end(JSON.stringify({ code: 403, msg: '需要运营令牌' }));
  const today = new Date().toISOString().slice(0, 10);
  const monthStart = today.slice(0, 8) + '01';
  const settleMonth = today.slice(0, 7) + '-01';

  const parents = db.prepare(`SELECT code,name,status,currency FROM channel_account
    WHERE parent_code IS NULL ORDER BY code`).all();
  const subCounts = Object.fromEntries(db.prepare(
    `SELECT parent_code p, COUNT(*) n FROM channel_account WHERE parent_code IS NOT NULL GROUP BY parent_code`
  ).all().map(r => [r.p, r.n]));

  const channels = [];
  let grandActive = 0;
  for (const p of parents) {
    const ids = [p.code, ...db.prepare(`SELECT code FROM channel_account WHERE parent_code=?`).all(p.code).map(r => r.code)];
    const ph = ids.map(() => '?').join(',');
    const td = sum(db.prepare(`SELECT * FROM metric_hourly WHERE channel_id IN (${ph}) AND dt=?`).all(...ids, today));
    const mo = sum(db.prepare(`SELECT * FROM metric_hourly WHERE channel_id IN (${ph}) AND dt>=? AND dt<=?`).all(...ids, monthStart, today));
    const act = db.prepare(`SELECT COUNT(*) n FROM subscription_binding
      WHERE channel_id IN (${ph}) AND status='active' AND paid_start IS NOT NULL`).get(...ids).n;
    const settle = db.prepare(`SELECT COALESCE(SUM(amount),0) s FROM settlement_monthly
      WHERE settle_month=? AND channel_id IN (${ph})`).get(settleMonth, ...ids).s;
    const reg = db.prepare(`SELECT COUNT(*) n FROM user_account WHERE channel_id IN (${ph})`).get(...ids).n;
    const regToday = db.prepare(`SELECT COUNT(*) n FROM user_account
      WHERE channel_id IN (${ph}) AND substr(created_at,1,10)>=?`).get(...ids, today).n;
    channels.push({
      code: p.code, name: p.name, status: p.status, currency: p.currency,
      sub_channels: subCounts[p.code] || 0,
      today: td, month: mo, active_subscriptions: act,
      registered_users: reg, registered_today: regToday,
      month_settlement: settle,
    });
    grandActive += act;
  }
  // 全盘今日/本月：直接对全表汇总（含停用渠道），与明细各自独立计算
  const gToday = sum(db.prepare(`SELECT * FROM metric_hourly WHERE dt=?`).all(today));
  const gMonth = sum(db.prepare(`SELECT * FROM metric_hourly WHERE dt>=? AND dt<=?`).all(monthStart, today));
  const gReg = db.prepare(`SELECT COUNT(*) n FROM user_account`).get().n;
  const gRegToday = db.prepare(`SELECT COUNT(*) n FROM user_account WHERE substr(created_at,1,10)>=?`).get(today).n;
  const gDist = regDistribution('', []); // 全盘分布

  return ok(res, {
    today: gToday, month: gMonth, active_subscriptions: grandActive,
    registered_users: gReg, registered_today: gRegToday,
    reg_sources: gDist.sources, reg_countries: gDist.countries,
    channels, settle_month: settleMonth,
    updated_at: new Date().toISOString(),
  });
}

/* 注册用户来源/国家分布。ph/ids 为空表示全表。 */
function regDistribution(ph, ids) {
  const where = ph ? ` WHERE channel_id IN (${ph})` : '';
  const arg = ph ? ids : [];
  const sourceRows = db.prepare(`SELECT COALESCE(NULLIF(source,''),'apple') k, COUNT(*) n FROM user_account${where} GROUP BY k ORDER BY n DESC`).all(...arg);
  const countryRows = db.prepare(`SELECT COALESCE(NULLIF(country,''),'未知') k, COUNT(*) n FROM user_account${where} GROUP BY k ORDER BY n DESC`).all(...arg);
  const sources = {}, countries = {};
  for (const r of sourceRows) sources[r.k] = r.n;
  for (const r of countryRows) countries[r.k] = r.n;
  return { sources, countries };
}

/* Apple Analytics 按 campaign(ct) 的订阅收入汇总。
   口径：按天聚合、USD 估算、T+1~2 延迟，收入来自 App Store Purchases Detailed 报表。
   与逐笔结算 (settlement_monthly) 是两套口径，展示须标注"苹果报表估算"。 */
export function campaignRevenue(req, res) {
  if (!authOp(req)) return res.writeHead(403).end(JSON.stringify({ code: 403, msg: '需要运营令牌' }));
  const from = String(req._query.get('from') || '').slice(0, 10);
  const to = String(req._query.get('to') || '').slice(0, 10);
  const cond = [], arg = [];
  if (from) { cond.push('dt>=?'); arg.push(from); }
  if (to) { cond.push('dt<=?'); arg.push(to); }
  const where = cond.length ? ' WHERE ' + cond.join(' AND ') : '';
  const byCampaign = db.prepare(`SELECT campaign,
      SUM(purchases) purchases, SUM(paying_users) paying_users,
      SUM(sales_usd) sales_usd, SUM(proceeds_usd) proceeds_usd,
      MIN(dt) first_dt, MAX(dt) last_dt
    FROM campaign_revenue${where}
    GROUP BY campaign ORDER BY proceeds_usd DESC`).all(...arg);
  const latest = db.prepare(`SELECT MAX(dt) dt FROM campaign_revenue${where}`).get(...arg).dt || null;
  const total = byCampaign.reduce((s, r) => ({
    purchases: s.purchases + r.purchases,
    paying_users: s.paying_users + r.paying_users,
    sales_usd: s.sales_usd + r.sales_usd,
    proceeds_usd: s.proceeds_usd + r.proceeds_usd,
  }), { purchases: 0, paying_users: 0, sales_usd: 0, proceeds_usd: 0 });
  return ok(res, {
    source: 'apple_analytics_reports',
    caliber: '按天聚合 / USD 估算 / T+1~2 延迟 / 非实际到账',
    latest_dt: latest,
    channels: byCampaign,
    total,
  });
}
