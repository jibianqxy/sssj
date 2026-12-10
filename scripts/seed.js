'use strict';
/* 初始化：建表 + 写入初始渠道账号与费率配置。可重复执行（幂等）。 */
import { initSchema, db } from '../src/db.js';
import { newSalt, hashPassword, ensureDefaults } from '../src/config.js';

const DEFAULT_PWD = process.env.SEED_PASSWORD || 'Demo@2026';

const CHANNELS = [
  { code: 'dy_kola_202612', name: '抖音 · KOL-A', region: '中国大陆', currency: 'CNY', pt: '129872365', scale: 1.00, unit_price: 30000, rate: 0.20, stock: 1208 },
  { code: 'ks_kolb_202612', name: '快手 · KOL-B', region: '中国大陆', currency: 'CNY', pt: '129872365', scale: 0.66, unit_price: 28000, rate: 0.18, stock: 742 },
  { code: 'us_kole_202612', name: 'TikTok · KOL-E', region: '北美', currency: 'USD', pt: '129872365', scale: 0.72, unit_price: 6000, rate: 0.22, stock: 655 },
  { code: 'xhs_kold_202612', name: '小红书 · KOL-D', region: '中国大陆', currency: 'CNY', pt: '129872365', scale: 0.35, unit_price: 30000, rate: 0.20, stock: 388 },
  { code: 'hongkong', name: '香港 · KOL', region: '香港', currency: 'USD', pt: '129872365', scale: 0.50, unit_price: 6000, rate: 0.20, stock: 120 },
];

initSchema();
ensureDefaults();

const insCh = db.prepare(`INSERT INTO channel_account(code,name,pwd_salt,pwd_hash,region,currency,pt,scale,unit_price,rate,stock)
  VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(code) DO NOTHING`);
const insCfg = db.prepare(`INSERT INTO commission_config(channel_id,model,unit_price,rate,currency,cap_months,effective_from)
  VALUES(?,?,?,?,?,?,?) ON CONFLICT(channel_id,model,effective_from) DO NOTHING`);
const today = new Date().toISOString().slice(0, 10);

const tx = db.prepare('BEGIN'); tx.run();
try {
  for (const c of CHANNELS) {
    const salt = newSalt();
    insCh.run(c.code, c.name, salt, hashPassword(DEFAULT_PWD, salt), c.region, c.currency, c.pt, c.scale, c.unit_price, c.rate, c.stock);
    insCfg.run(c.code, 'per_month', c.unit_price, null, c.currency, 12, today);
    insCfg.run(c.code, 'revenue_share', null, c.rate, c.currency, 12, today);
  }
  db.prepare('COMMIT').run();
  console.log(`seed ok: ${CHANNELS.length} channels, default password = ${DEFAULT_PWD}`);
} catch (e) {
  db.prepare('ROLLBACK').run();
  console.error('seed failed:', e);
  process.exit(1);
}
