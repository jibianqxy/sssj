'use strict';
/* 导入 Apple 付款和财务报告的"开发者收入"到 financial_revenue。
   用法：node scripts/import-revenue.js revenue.csv
   CSV 列：original_transaction_id,settle_period,net_revenue_minor,currency[,product_id]
   net_revenue_minor 为"开发者收入"金额×1000（毫）。纯数字，不带货币符号。 */
import fs from 'node:fs';
import { db, initSchema } from '../src/db.js';

const file = process.argv[2];
if (!file || !fs.existsSync(file)) { console.error('usage: node scripts/import-revenue.js <csv>'); process.exit(1); }
initSchema();
const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
if (lines.length < 2) { console.error('empty csv'); process.exit(1); }
const header = lines[0].split(',').map(s => s.trim().toLowerCase());
const col = name => header.indexOf(name);
const iOtx = col('original_transaction_id'), iPeriod = col('settle_period'), iNet = col('net_revenue_minor'), iCur = col('currency'), iProd = col('product_id');
if ([iOtx, iPeriod, iNet, iCur].some(i => i < 0)) { console.error('missing required columns'); process.exit(1); }
const ins = db.prepare(`INSERT INTO financial_revenue(original_transaction_id,settle_period,net_revenue,currency,product_id)
  VALUES(?,?,?,?,?) ON CONFLICT(original_transaction_id,settle_period) DO UPDATE SET
  net_revenue=excluded.net_revenue, currency=excluded.currency, product_id=excluded.product_id`);
const tx = db.prepare('BEGIN'); tx.run();
let n = 0;
try {
  for (const line of lines.slice(1)) {
    const c = line.split(',');
    const otx = c[iOtx]?.trim(), period = c[iPeriod]?.trim(), net = Number(c[iNet]?.trim()), currency = c[iCur]?.trim().toUpperCase();
    if (!otx || !period || !Number.isFinite(net) || !currency) continue;
    ins.run(otx, period.slice(0, 7) + '-01', Math.round(net), currency, iProd >= 0 ? c[iProd]?.trim() : null);
    n++;
  }
  db.prepare('COMMIT').run();
  console.log(`imported ${n} rows into financial_revenue`);
} catch (e) { db.prepare('ROLLBACK').run(); console.error('import failed:', e); process.exit(1); }
