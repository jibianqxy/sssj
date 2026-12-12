#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
从 Apple Analytics Reports API 拉取「App Store Purchases Detailed」报表，
按 campaign(ct) 聚合订阅收入，写入 channel-backend 的 campaign_revenue 表。

口径（用户确认 2026-12-12）：
  - 只看订阅付费结果，不看下载
  - campaign = 推广链接的 ct（如 hongkong）
  - 按天聚合、T+1~2 延迟、金额 USD 估算（非实际到账）
  - 幂等：PRIMARY KEY(dt,campaign,territory,product) + UPSERT，重复跑不重复计数

运行：python3 sync-analytics.py [--key PATH] [--db PATH] [--verbose]
首次报表生成需 1-2 天，instances 为空时脚本正常退出、不报错。
"""
import os, sys, time, json, gzip, io, csv, sqlite3, urllib.request, urllib.error, argparse

KEY_ID = 'MZG5PXT5GS'
ISSUER = '2707fadd-de0d-43f6-9db3-dbb2fff840e9'
APP_ID = '6839434890'
API = 'https://api.appstoreconnect.apple.com/v1'
DEFAULT_KEY = '/opt/yg-auth/AuthKey_MZG5PXT5GS.p8'
DEFAULT_DB = '/var/www/channel-backend/data/channel.db'
REQ_CACHE = '/opt/yg-auth/.asc_report_request_id'
TARGET_REPORT = 'App Store Purchases Detailed'


def log(*a):
    print(time.strftime('[%Y-%m-%d %H:%M:%S]'), *a, flush=True)


def make_token(key_path):
    import jwt
    key = open(key_path).read()
    now = int(time.time())
    return jwt.encode(
        {'iss': ISSUER, 'iat': now, 'exp': now + 1200, 'aud': 'appstoreconnect-v1'},
        key, algorithm='ES256', headers={'kid': KEY_ID})


class ASC:
    def __init__(self, token):
        self.token = token

    def get(self, url, raw=False):
        req = urllib.request.Request(url, headers={
            'Authorization': 'Bearer ' + self.token, 'Accept': 'application/json'})
        with urllib.request.urlopen(req, timeout=60) as r:
            data = r.read()
        return data if raw else json.loads(data)

    def paged(self, url, limit=200):
        out = []
        while url:
            d = self.get(url + ('&' if '?' in url else '?') + 'limit=%d' % limit)
            out.extend(d.get('data', []))
            nxt = d.get('links', {}).get('next')
            url = nxt if nxt else None
        return out


def get_request_id(api):
    # 优先用缓存，失效则重新查找
    if os.path.exists(REQ_CACHE):
        rid = open(REQ_CACHE).read().strip()
        if rid:
            try:
                api.get('%s/analyticsReportRequests/%s' % (API, rid))
                return rid
            except Exception:
                pass
    reqs = api.paged('%s/apps/%s/analyticsReportRequests' % (API, APP_ID))
    active = [r for r in reqs if r['attributes'].get('status') in (None, 'ACTIVE', 'COMPLETE')]
    rid = (active or reqs)[0]['id'] if reqs else None
    if rid:
        os.makedirs(os.path.dirname(REQ_CACHE), exist_ok=True)
        open(REQ_CACHE, 'w').write(rid)
    return rid


def find_report_id(api, rid, name):
    reps = api.paged('%s/analyticsReportRequests/%s/reports' % (API, rid))
    for r in reps:
        if r['attributes'].get('name') == name:
            return r['id']
    return None


def download_segment(api, url):
    raw = api.get(url, raw=True)
    if raw[:2] == b'\x1f\x8b':  # gzip magic
        raw = gzip.decompress(raw)
    text = raw.decode('utf-8-sig', 'ignore')
    # Apple TSV：tab 分隔，首行为表头
    return list(csv.DictReader(io.StringIO(text), delimiter='\t'))


def num(s):
    try:
        return float(str(s).replace('"', '').replace(',', '').strip() or 0)
    except Exception:
        return 0.0


def ensure_table(db):
    c = sqlite3.connect(db)
    c.execute('''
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
      )''')
    c.execute('CREATE INDEX IF NOT EXISTS idx_campaign_revenue_campaign ON campaign_revenue(campaign,dt)')
    c.execute('''
      CREATE TABLE IF NOT EXISTS analytics_sync_log (
        report_id TEXT NOT NULL, instance_id TEXT NOT NULL, segment_id TEXT NOT NULL,
        rows INTEGER NOT NULL DEFAULT 0, synced_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (report_id, instance_id, segment_id)
      )''')
    c.commit()
    c.close()


def upsert(db, rows):
    c = sqlite3.connect(db)
    n = 0
    for r in rows:
        c.execute('''
          INSERT INTO campaign_revenue(dt,campaign,territory,product,purchases,paying_users,sales_usd,proceeds_usd,source_type)
          VALUES(?,?,?,?,?,?,?,?,?)
          ON CONFLICT(dt,campaign,territory,product) DO UPDATE SET
            purchases=excluded.purchases, paying_users=excluded.paying_users,
            sales_usd=excluded.sales_usd, proceeds_usd=excluded.proceeds_usd,
            source_type=excluded.source_type, updated_at=datetime('now')
        ''', (r['dt'], r['campaign'], r['territory'], r['product'],
              r['purchases'], r['paying_users'], r['sales_usd'], r['proceeds_usd'], r['source_type']))
        n += 1
    c.commit()
    c.close()
    return n


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--key', default=DEFAULT_KEY)
    ap.add_argument('--db', default=DEFAULT_DB)
    ap.add_argument('--verbose', action='store_true')
    args = ap.parse_args()

    if not os.path.exists(args.key):
        log('ERR: AuthKey 不存在:', args.key)
        return 2
    ensure_table(args.db)

    api = ASC(make_token(args.key))
    rid = get_request_id(api)
    if not rid:
        log('ERR: 没有 analyticsReportRequest，请先在 ASC 创建')
        return 3
    log('report request:', rid)

    repid = find_report_id(api, rid, TARGET_REPORT)
    if not repid:
        log('ERR: 未找到报表', TARGET_REPORT)
        return 4
    log('report:', TARGET_REPORT, repid)

    instances = api.paged('%s/analyticsReports/%s/instances?filter[granularity]=DAILY' % (API, repid))
    log('daily instances:', len(instances))
    if not instances:
        log('实例为空——苹果首次生成报表需 1-2 天，本次无数据（属正常）')
        return 0

    c = sqlite3.connect(args.db)
    total_rows = 0
    campaigns = set()
    for inst in instances:
        iid = inst['id']
        segs = api.paged('%s/analyticsReportInstances/%s/segments' % (API, iid))
        for seg in segs:
            sid = seg['id']
            done = c.execute('SELECT 1 FROM analytics_sync_log WHERE report_id=? AND instance_id=? AND segment_id=?',
                             (repid, iid, sid)).fetchone()
            if done:
                continue
            url = seg.get('attributes', {}).get('url') or seg.get('links', {}).get('self')
            if not url:
                continue
            try:
                data = download_segment(api, url)
            except Exception as e:
                log('WARN segment 下载失败', sid, str(e)[:120])
                continue
            agg = {}
            for row in data:
                camp = (row.get('Campaign') or '').strip().strip('"')
                if not camp:
                    continue  # 无 campaign 归因的行跳过
                key = ((row.get('Date') or '').strip().strip('"'), camp,
                       (row.get('Territory') or '').strip().strip('"'),
                       (row.get('Content Apple Identifier') or row.get('Content Name') or '').strip().strip('"'))
                a = agg.setdefault(key, dict(dt=key[0], campaign=key[1], territory=key[2], product=key[3],
                                             purchases=0, paying_users=0, sales_usd=0, proceeds_usd=0,
                                             source_type=(row.get('Source Type') or '').strip().strip('"')))
                a['purchases'] += num(row.get('Purchases'))
                a['paying_users'] += num(row.get('Paying Users'))
                a['sales_usd'] += num(row.get('Sales in USD'))
                a['proceeds_usd'] += num(row.get('Proceeds in USD'))
                campaigns.add(camp)
            n = upsert(args.db, list(agg.values()))
            c.execute('INSERT OR REPLACE INTO analytics_sync_log(report_id,instance_id,segment_id,rows) VALUES(?,?,?,?)',
                      (repid, iid, sid, n))
            c.commit()
            total_rows += n
            if args.verbose:
                log('  segment', sid, 'rows', n)
    c.close()
    log('同步完成: 行数', total_rows, '| campaigns:', ', '.join(sorted(campaigns)) or '(无)')
    return 0


if __name__ == '__main__':
    sys.exit(main())
