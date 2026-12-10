'use strict';
/* 月度结算跑批。用法：node scripts/settle.js 2026-11
   口径：月付期次×单价（12期封顶，plan_type=per_month）；年付取 financial_revenue 净收入×比例（落 M+2）。
   幂等：重跑先删该月 draft 行，locked 行不碰（触发器禁止）。 */
import { db, initSchema } from '../src/db.js';

const monthArg = process.argv[2] || new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 7);
const settleMonth = monthArg + '-01';
const nextMonth = new Date(new Date(settleMonth).getTime() + 32 * 86400000).toISOString().slice(0, 7) + '-01';
const periodStart = settleMonth, periodEnd = nextMonth;

initSchema();
const tx = db.prepare('BEGIN'); tx.run();
try {
  // 幂等：只删该月 draft
  db.prepare(`DELETE FROM settlement_monthly WHERE settle_month=? AND status='draft'`).run(settleMonth);

  const channels = db.prepare('SELECT code,currency FROM channel_account ORDER BY code').all();
  const cfgOf = (code, model) => db.prepare(`SELECT * FROM commission_config
      WHERE channel_id=? AND model=? AND effective_from<=? AND (effective_to IS NULL OR effective_to>?)
      ORDER BY effective_from DESC LIMIT 1`).get(code, model, settleMonth, settleMonth);

  // ---- 月付：三条件统计期次（审核修正 P0-1：plan_type 过滤，消除年付重复计佣）----
  const monthlySql = `
    SELECT b.channel_id AS ch, COUNT(*) AS periods, c.unit_price AS unit, c.currency AS cur
    FROM subscription_binding b
    JOIN commission_config c ON c.channel_id=b.channel_id AND c.model='per_month'
      AND c.effective_from<=? AND (c.effective_to IS NULL OR c.effective_to>?)
    WHERE b.channel_id IS NOT NULL AND b.paid_start IS NOT NULL
      AND b.plan_type='per_month'
      AND (CAST(strftime('%Y',?) AS INTEGER)-CAST(strftime('%Y',b.paid_start) AS INTEGER))*12
          + (CAST(strftime('%m',?) AS INTEGER)-CAST(strftime('%m',b.paid_start) AS INTEGER)) + 1
          BETWEEN 1 AND c.cap_months
      AND EXISTS (SELECT 1 FROM sub_event e WHERE e.original_transaction_id=b.original_transaction_id
          AND e.price>0 AND e.plan_type='per_month' AND e.event_ts>=? AND e.event_ts<?)
    GROUP BY b.channel_id, c.unit_price, c.currency`;
  const mrows = db.prepare(monthlySql).all(settleMonth, settleMonth, settleMonth, settleMonth, periodStart, periodEnd);
  const ins = db.prepare(`INSERT INTO settlement_monthly
    (settle_month,channel_id,model,period_count,unit_price,amount,currency,status)
    VALUES(?,?,?,?,?,?,?,'draft')`);
  for (const r of mrows) ins.run(settleMonth, r.ch, 'per_month', r.periods, r.unit, r.periods * r.unit, r.cur);

  // ---- 年付：M 月成交落 M+2 月结算单，取财务报告净收入×比例 ----
  // 成交月 = settle_month 往前推 2 个自然月（不能用固定天数，否则月份边界会错）
  const dealDate = new Date(settleMonth + 'T00:00:00Z');
  dealDate.setUTCMonth(dealDate.getUTCMonth() - 2);
  const dealStart = dealDate.toISOString().slice(0, 7) + '-01';
  const dealEndDate = new Date(dealStart + 'T00:00:00Z');
  dealEndDate.setUTCMonth(dealEndDate.getUTCMonth() + 1);
  const dealEnd = dealEndDate.toISOString().slice(0, 7) + '-01';
  const yrows = db.prepare(`
    SELECT b.channel_id AS ch, SUM(f.net_revenue) AS net, c.rate AS rate, c.currency AS cur
    FROM financial_revenue f
    JOIN subscription_binding b ON b.original_transaction_id=f.original_transaction_id AND b.plan_type='revenue_share'
    JOIN commission_config c ON c.channel_id=b.channel_id AND c.model='revenue_share'
      AND c.effective_from<=? AND (c.effective_to IS NULL OR c.effective_to>?)
    WHERE f.settle_period>=? AND f.settle_period<?
    GROUP BY b.channel_id, c.rate, c.currency`).all(settleMonth, settleMonth, dealStart, dealEnd);
  for (const r of yrows) {
    ins.run(settleMonth, r.ch, 'revenue_share', 0, null, Math.round(r.net * r.rate), r.cur);
    db.prepare(`UPDATE settlement_monthly SET gross_net_revenue=?, rate=? WHERE settle_month=? AND channel_id=? AND model='revenue_share'`)
      .run(r.net, r.rate, settleMonth, r.ch);
  }

  db.prepare('COMMIT').run();
  const out = db.prepare('SELECT settle_month,channel_id,model,period_count,gross_net_revenue,rate,amount,currency,status FROM settlement_monthly WHERE settle_month=? ORDER BY channel_id,model').all(settleMonth);
  console.log(`settle ${settleMonth}: ${out.length} rows`);
  for (const r of out) console.log(`  ${r.channel_id.padEnd(18)} ${r.model.padEnd(14)} 期数=${r.period_count} 净收入=${r.gross_net_revenue||0} 比例=${r.rate||0} 应结=${r.amount} ${r.currency} [${r.status}]`);
} catch (e) {
  db.prepare('ROLLBACK').run();
  console.error('settle failed:', e);
  process.exit(1);
}
