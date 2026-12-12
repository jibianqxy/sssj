'use strict';
/* 数据层：node:sqlite 零依赖。所有表按开发文档 3.x，含 v2.x 审核修正。 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'channel.db');
export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');

/* 建表。SQLite 无 ENUM/AutoIncrement 语法差异已适配；金额毫秒整数 BIGINT→INTEGER。 */
export function initSchema() {
  db.exec(`
  -- 渠道账号（审核修正：文档引用但缺失的表）
  CREATE TABLE IF NOT EXISTS channel_account (
    code           TEXT PRIMARY KEY,          -- = Apple Campaign Token = channel_id
    name           TEXT NOT NULL,
    pwd_salt       TEXT NOT NULL,
    pwd_hash       TEXT NOT NULL,             -- HMAC-SHA256(salt, password)
    region         TEXT NOT NULL DEFAULT '',
    currency       TEXT NOT NULL DEFAULT 'CNY', -- CNY / USD，单渠道单币种
    pt             TEXT NOT NULL DEFAULT '',  -- App 级 pt（展示用）
    scale          REAL NOT NULL DEFAULT 1,   -- 演示/权重，生产可忽略
    unit_price     INTEGER NOT NULL DEFAULT 0,-- 月付单期佣金，单位毫
    rate           REAL NOT NULL DEFAULT 0,   -- 年付分账比例
    stock          INTEGER NOT NULL DEFAULT 0,
    status         TEXT NOT NULL DEFAULT 'active',
    parent_code    TEXT,                      -- 父渠道代码（NULL=推广主渠道；子渠道不能再开子渠道）
    created_at     TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- 点击明细
  CREATE TABLE IF NOT EXISTS click_log (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    ts           TEXT NOT NULL,               -- ISO8601 ms
    channel_id   TEXT NOT NULL,
    ip_hash      TEXT NOT NULL,
    ua_hash      TEXT NOT NULL,
    dedup_key    TEXT NOT NULL UNIQUE,
    landing      TEXT,
    referer      TEXT,
    country      TEXT,
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_click_ch_ts ON click_log(channel_id, ts);

  -- 安装明细
  CREATE TABLE IF NOT EXISTS install_log (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id     TEXT NOT NULL UNIQUE,
    channel_id    TEXT,                        -- NULL = 自然量
    first_open_at TEXT NOT NULL,
    os            TEXT,
    app_version   TEXT,
    country       TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_install_ch_time ON install_log(channel_id, first_open_at);

  -- 用户与首装渠道（以 app_account_token 为键的 Apple 用户；H5 用户不单独建行）
  CREATE TABLE IF NOT EXISTS user_account (
    user_id            INTEGER PRIMARY KEY AUTOINCREMENT,
    app_account_token  TEXT NOT NULL UNIQUE,
    channel_id         TEXT,
    bound_at           TEXT,
    device_id          TEXT,
    product_id         TEXT,                   -- 审核修正：保留产品维度
    source             TEXT NOT NULL DEFAULT 'apple', -- 用户来源：apple / h5
    country            TEXT,                   -- 国家/地区（apple 用户由 install 上报带入）
    h5_ref             TEXT,                   -- 绑定的 H5 身份标识（apple 用户补充关联）
    created_at         TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_user_ch ON user_account(channel_id);

  -- 订阅绑定（归因核心）
  CREATE TABLE IF NOT EXISTS subscription_binding (
    original_transaction_id TEXT PRIMARY KEY,
    user_id                 INTEGER NOT NULL,
    channel_id              TEXT,              -- 归属渠道，NULL=自然量
    product_id              TEXT,              -- 审核修正 P0-1：Apple productId
    plan_type               TEXT,              -- 'per_month' / 'revenue_share' / 'unknown'
    status                  TEXT NOT NULL DEFAULT 'trial', -- trial/active/churned/refunded
    trial_start             TEXT,
    paid_start              TEXT,              -- 首次付费成功时间，月期次起算点
    end_at                  TEXT,
    last_event_at           TEXT,
    created_at              TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_bind_ch_status ON subscription_binding(channel_id, status);
  CREATE INDEX IF NOT EXISTS idx_bind_paid ON subscription_binding(paid_start);

  -- 通知落库（幂等）
  CREATE TABLE IF NOT EXISTS sub_event (
    id                      INTEGER PRIMARY KEY AUTOINCREMENT,
    transaction_id          TEXT NOT NULL,
    original_transaction_id TEXT NOT NULL,
    notification_type       TEXT NOT NULL,
    subtype                 TEXT,
    event_ts                TEXT NOT NULL,
    price                   INTEGER NOT NULL DEFAULT 0,
    currency                TEXT,
    offer_type              INTEGER,
    product_id              TEXT,              -- 审核修正 P0-1
    plan_type               TEXT,
    channel_id              TEXT,
    cancel_kind             TEXT,              -- refund/autorenew_off/expired 或撤销标记
    raw_jws                 TEXT,
    created_at              TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(transaction_id, notification_type)
  );
  CREATE INDEX IF NOT EXISTS idx_event_otx_ts ON sub_event(original_transaction_id, event_ts);
  CREATE INDEX IF NOT EXISTS idx_event_ch_ts ON sub_event(channel_id, event_ts);

  -- 费率配置（带版本，改价=新增行+回填旧行）
  CREATE TABLE IF NOT EXISTS commission_config (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id     TEXT NOT NULL,
    model          TEXT NOT NULL,              -- per_month / revenue_share
    unit_price     INTEGER,
    rate           REAL,
    currency       TEXT NOT NULL DEFAULT 'CNY',
    cap_months     INTEGER NOT NULL DEFAULT 12,
    effective_from TEXT NOT NULL,
    effective_to   TEXT,
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(channel_id, model, effective_from)
  );

  -- 月度结算快照
  CREATE TABLE IF NOT EXISTS settlement_monthly (
    settle_month      TEXT NOT NULL,
    channel_id        TEXT NOT NULL,
    model             TEXT NOT NULL,
    period_count      INTEGER NOT NULL DEFAULT 0,
    unit_price        INTEGER,
    gross_net_revenue INTEGER,
    rate              REAL,
    amount            INTEGER NOT NULL DEFAULT 0,
    currency          TEXT NOT NULL,
    status            TEXT NOT NULL DEFAULT 'draft',
    locked_at         TEXT,
    remark            TEXT,
    PRIMARY KEY (settle_month, channel_id, model)
  );
  -- 审核修正：locked 后禁止 UPDATE/DELETE（除 status 解锁由运营显式执行）
  CREATE TRIGGER IF NOT EXISTS trg_settlement_locked_update
    BEFORE UPDATE ON settlement_monthly
    WHEN OLD.status = 'locked' AND NEW.status = 'locked'
    BEGIN
      SELECT RAISE(ABORT, 'locked settlement is immutable');
    END;
  CREATE TRIGGER IF NOT EXISTS trg_settlement_locked_delete
    BEFORE DELETE ON settlement_monthly
    WHEN OLD.status = 'locked'
    BEGIN
      SELECT RAISE(ABORT, 'locked settlement cannot be deleted');
    END;

  -- 财务报告净收入（年付分账唯一基数）
  CREATE TABLE IF NOT EXISTS financial_revenue (
    original_transaction_id TEXT NOT NULL,
    settle_period           TEXT NOT NULL,
    net_revenue             INTEGER NOT NULL,
    currency                TEXT NOT NULL,
    product_id              TEXT,
    imported_at             TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (original_transaction_id, settle_period)
  );
  CREATE INDEX IF NOT EXISTS idx_fin_period ON financial_revenue(settle_period);

  -- Apple Analytics 报表：按 campaign(ct) 聚合的订阅收入（sync-analytics.py 每日拉取，按天粒度）
  -- 口径：按天聚合、USD 估算、T+1~2 延迟；幂等 UPSERT，重复同步不重复计数。
  CREATE TABLE IF NOT EXISTS campaign_revenue (
    dt           TEXT NOT NULL,
    campaign     TEXT NOT NULL,
    territory    TEXT NOT NULL DEFAULT '',
    product      TEXT NOT NULL DEFAULT '',
    purchases    REAL NOT NULL DEFAULT 0,
    paying_users REAL NOT NULL DEFAULT 0,
    sales_usd    REAL NOT NULL DEFAULT 0,
    proceeds_usd REAL NOT NULL DEFAULT 0,
    source_type  TEXT NOT NULL DEFAULT '',
    updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (dt, campaign, territory, product)
  );
  CREATE INDEX IF NOT EXISTS idx_campaign_revenue_campaign ON campaign_revenue(campaign, dt);

  -- 实时小时聚合
  CREATE TABLE IF NOT EXISTS metric_hourly (
    dt         TEXT NOT NULL,
    hour       INTEGER NOT NULL,
    channel_id TEXT NOT NULL,
    clicks     INTEGER NOT NULL DEFAULT 0,
    installs   INTEGER NOT NULL DEFAULT 0,
    trials     INTEGER NOT NULL DEFAULT 0,
    subs       INTEGER NOT NULL DEFAULT 0,
    cancels    INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (dt, hour, channel_id)
  );

  -- 安全日志（审核修正：4.3 与第 10 节引用但缺失）
  CREATE TABLE IF NOT EXISTS security_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    ts         TEXT NOT NULL,
    kind       TEXT NOT NULL,       -- bad_jws / bad_sign / bad_token / rate_limit / invalid_channel
    detail     TEXT,
    ip_hash    TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_sec_kind_ts ON security_log(kind, ts);

  -- 全局配置（App ID / pt / 短链域名 / 加盐密钥等）
  CREATE TABLE IF NOT EXISTS app_config (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `);
  migrate();
}

// 迁移：子渠道父子关系（子渠道不能再开子渠道 + 精确树查询）
// 只在 initSchema() 建表之后调用；不可在模块顶层调用（新库建表前会报 no such table）
function migrate() {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('channel_account') WHERE name='parent_code'").get()) {
    db.exec("ALTER TABLE channel_account ADD COLUMN parent_code TEXT");
  }
  // 注册用户来源/国家/H5关联（幂等加列，已有生产库直接升级）
  const cols = [
    ['user_account', 'source', "TEXT NOT NULL DEFAULT 'apple'"],
    ['user_account', 'country', 'TEXT'],
    ['user_account', 'h5_ref', 'TEXT'],
  ];
  for (const [table, col, decl] of cols) {
    if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name='${col}'`).get()) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
    }
  }
}

/* 小时桶递增。所有事件写明细后调用，保证 stats 只读聚合表。 */
export function bumpHour(channelId, field, when = new Date(), delta = 1) {
  const dt = when.toISOString().slice(0, 10);
  const hour = when.getUTCHours();
  const key = channelId || '__organic__';
  db.prepare(`
    INSERT INTO metric_hourly(dt,hour,channel_id,${field}) VALUES(?,?,?,?)
    ON CONFLICT(dt,hour,channel_id) DO UPDATE SET ${field}=${field}+excluded.${field}, updated_at=datetime('now')
  `).run(dt, hour, key, delta);
}

/* 从 click/install/event 明细重建某小时桶（聚合任务用）。 */
export function rebuildHour(dt, hour) {
  const pad = n => String(n).padStart(2, '0');
  const start = `${dt}T${pad(hour)}:00:00.000Z`;
  const end = `${dt}T${pad((hour + 1) % 24)}:00:00.000Z`;
  const realEnd = hour === 23 ? `${new Date(new Date(dt).getTime() + 86400000).toISOString().slice(0, 10)}T00:00:00.000Z` : end;
  const rows = db.prepare('SELECT code AS channel_id FROM channel_account UNION SELECT DISTINCT channel_id FROM click_log WHERE channel_id IS NOT NULL UNION SELECT DISTINCT channel_id FROM metric_hourly').all();
  const chIds = rows.map(r => r.channel_id).filter(Boolean);
  const range = [start, realEnd];
  db.prepare('DELETE FROM metric_hourly WHERE dt=? AND hour=?').run(dt, hour);
  const countBy = (table, timeCol, chCol, extra = '') => {
    const sql = `SELECT ${chCol} AS ch, COUNT(*) AS n FROM ${table} WHERE ${timeCol}>=? AND ${timeCol}<? ${extra} GROUP BY ${chCol}`;
    return new Map(db.prepare(sql).all(...range).map(r => [r.ch || '__organic__', r.n]));
  };
  const clicks = countBy('click_log', 'ts', 'channel_id');
  const installs = countBy('install_log', 'first_open_at', 'channel_id');
  const trials = countBy('sub_event', 'event_ts', 'channel_id', " AND notification_type='SUBSCRIBED' AND price=0");
  // subs 口径：每个 original_transaction_id 首次付费计 1 次（含 DID_RENEW 试用转付费）
  const subsMap = new Map(db.prepare(`
    SELECT channel_id AS ch, COUNT(*) AS n FROM (
      SELECT original_transaction_id, channel_id, MIN(event_ts) AS first_paid
      FROM sub_event WHERE price>0 AND notification_type IN ('SUBSCRIBED','DID_RENEW','OFFER_REDEEMED') AND channel_id IS NOT NULL
      GROUP BY original_transaction_id
    ) WHERE first_paid>=? AND first_paid<? GROUP BY channel_id
  `).all(...range).map(r => [r.ch, r.n]));
  const cancels = new Map(db.prepare(`
    SELECT channel_id AS ch, SUM(delta) AS n FROM (
      SELECT channel_id, CASE WHEN cancel_kind IN ('reopen','refund_reversed') THEN -1 ELSE 1 END AS delta, event_ts
      FROM sub_event WHERE cancel_kind IS NOT NULL AND channel_id IS NOT NULL
    ) WHERE event_ts>=? AND event_ts<? GROUP BY channel_id
  `).all(...range).map(r => [r.ch, r.n]));
  const all = new Set([...chIds, ...clicks.keys(), ...installs.keys(), ...trials.keys(), ...subsMap.keys(), ...cancels.keys()]);
  const ins = db.prepare(`INSERT INTO metric_hourly(dt,hour,channel_id,clicks,installs,trials,subs,cancels)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(dt,hour,channel_id) DO UPDATE SET
    clicks=excluded.clicks,installs=excluded.installs,trials=excluded.trials,subs=excluded.subs,cancels=excluded.cancels,updated_at=datetime('now')`);
  for (const ch of all) ins.run(dt, hour, ch, clicks.get(ch)||0, installs.get(ch)||0, trials.get(ch)||0, subsMap.get(ch)||0, cancels.get(ch)||0);
}

export function getConfig(key, fallback = '') {
  const row = db.prepare('SELECT value FROM app_config WHERE key=?').get(key);
  return row ? row.value : fallback;
}
export function setConfig(key, value) {
  db.prepare(`INSERT INTO app_config(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, String(value));
}
