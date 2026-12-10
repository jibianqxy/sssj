'use strict';
/* 清空业务测试数据，保留：渠道账号、费率配置、推广参数（app_id/pt/短链域名）。
 * 用法：node scripts/reset-data.js
 * 可选 --keep-demo-channel 保留 hongkong_1 演示子渠道（默认删除测试期创建的子渠道以外全部保留）。
 */
import { db } from '../src/db.js';

const CLEAR = [
  'click_log', 'install_log', 'user_account', 'subscription_binding',
  'sub_event', 'settlement_monthly', 'financial_revenue', 'metric_hourly', 'security_log',
];

for (const t of CLEAR) {
  try { db.prepare(`DELETE FROM ${t}`).run(); } catch (e) { /* 表不存在则跳过 */ }
}
try { db.prepare("DELETE FROM sqlite_sequence WHERE name NOT IN ('channel_account','commission_config')").run(); } catch (e) {}
// 测试期创建的演示子渠道（如 hongkong_1）一并清掉，正式子渠道由运营在后台新增
db.prepare("DELETE FROM channel_account WHERE code LIKE 'hongkong_%' AND code != 'hongkong'").run();
// 短链域名默认绑定主域名
db.prepare("INSERT INTO app_config(key,value) VALUES('short_domain','https://shuju.fanhongbao.cn') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();

const kept = db.prepare('SELECT code,name,region,currency FROM channel_account ORDER BY region,code').all();
console.log('已清空业务数据表：', CLEAR.join(', '));
console.log('保留渠道账号：');
kept.forEach(c => console.log(`  ${c.code}  ${c.name}  ${c.region}  ${c.currency}`));
console.log('推广参数：', JSON.stringify(Object.fromEntries(db.prepare('SELECT key,value FROM app_config').all().map(r => [r.key, r.value]))));
