# 订阅渠道数据后台 · 真实后端

单端口 Node 服务 + SQLite（零外部数据库），按开发文档 v2.1 + 已确认的 v2.x 修正实现。
部署到自有服务器，挂在 `fanhongbao.cn/admin/channel/`（主站零改动），采集、Apple 通知、归因、结算全部跑真实数据。

## 一、本地启动

```bash
cd channel-backend
node scripts/seed.js              # 建表 + 初始渠道账号（幂等）
OP_TOKEN=your_op_token node src/server.js
# 打开 http://localhost:3000
```

演示账号：`hongkong` / `Demo@2026`（还有 dy_kola_202612 等 4 个，见 seed.js）。
运营令牌：`OP_TOKEN` 环境变量，用于渠道管理、锁定结算、改推广参数。

> Node ≥ 22.5（内置 `node:sqlite`）。无 npm 依赖。

## 二、部署到 fanhongbao.cn/admin/channel/（主域名子路径，主站零改动）

后台挂在主站 admin 之下：`https://fanhongbao.cn/admin/channel/`（渠道数据统计），
短链 `https://fanhongbao.cn/go/{渠道代码}`，接口 `https://fanhongbao.cn/api/v1/...`。
只接管这三个子路径，主站页面与 /admin 其余子路径完全不动。

1. **服务器上装 Node 22 + nginx + certbot**，把本项目传到 `/var/www/channel-backend`。
2. **配置环境变量**：`cp .env.example .env`，填 `OP_TOKEN`、`TOKEN_SECRET`、`REPORT_SECRET`、`IP_SALT`（用 `openssl rand -hex 32` 生成）。
3. **装 Apple 根证书**（生产必须，否则通知验签会拒绝）：
   从 https://www.apple.com/certificateauthority/ 下载 `AppleRootCA - G3 Root.cer`，
   转成 PEM 存到 `certs/AppleRootCA-G3.pem`。
4. **初始化**：`cd /var/www/channel-backend && node scripts/seed.js`。
5. **systemd 托管**：`cp deploy/channel-backend.service /etc/systemd/system/`，`systemctl enable --now channel-backend`。
6. **nginx（主域名 server 块内追加三个子路径，替换 sites-available/fanhongbao）**：
   ```bash
   certbot certonly --nginx -d fanhongbao.cn -d www.fanhongbao.cn   # 已有证书则跳过
   cp deploy/nginx.conf /etc/nginx/sites-available/fanhongbao
   nginx -t && systemctl reload nginx
   ```
7. **验证**：
   - `curl https://fanhongbao.cn/health` 应返回 `appleVerify: "ON"`；
   - `https://fanhongbao.cn/admin/channel/` 打开渠道登录页；
   - 主站首页与 `/admin` 原有页面应与部署前完全一致。
8. **挂到主站 admin 页面**（可选）：在 admin 页面加菜单项或 iframe：
   ```html
   <a href="/admin/channel/" target="_blank">渠道数据统计</a>
   <!-- 或内嵌 -->
   <iframe src="/admin/channel/" style="width:100%;height:900px;border:0"></iframe>
   ```

## 三、App / Apple 侧对接

### 推广短链（自建点击采集）
投放链接用 `https://fanhongbao.cn/go/{渠道代码}`（先在管理接口配 `short_domain=https://fanhongbao.cn`）。
用户点短链 → 记点击 → 302 跳 App Store `?pt=129872365&ct={渠道代码}&mt=8`。
`ct` 与渠道代码、Apple 营销活动 Token 三处完全一致。

### App 首启上报安装
App 启动时调用（用服务端下发的 `REPORT_SECRET` 算签）：
```
POST /api/v1/install/report
{ device_id, channel, os, app_version, country, ts(毫秒), sign }
sign = HMAC_SHA256(device_id + '|' + channel + '|' + ts, REPORT_SECRET)
```
`device_id` 存 Keychain（不是 UserDefaults），否则卸载重装会重复计安装。

### 注册用户（两个来源：Apple / H5，免登录 HMAC 签名）
App 和 H5 是面向所有渠道的通用端，**不可能持有某渠道的后台登录令牌**，所以注册接口用签名鉴权，
不接登录态（早期要求 Bearer 渠道 token 的设计是错的，会永远 401，导致归属丢失、算不到钱）。

注册用户表 `user_account` 以唯一键去重，`source` 只有两个值：`apple` / `apple` 用户可用 `h5_ref`
关联一个 H5 身份；H5 来源用户走独立接口。`country`（国家/地区）按"首次写入为准"，
一旦写入，后续任何上报/通知都**不清除、不覆盖**。

**来源一：Apple App**（以 app_account_token 为键）
```
POST /api/v1/user/register
{ app_account_token, device_id, channel, product_id, country, h5_ref, ts(毫秒), sign }
sign = HMAC_SHA256(app_account_token + '|' + device_id + '|' + channel + '|' + ts, REPORT_SECRET)
```
- `channel` 可空（自然量）；优先以 `install/report` 落库的 `device_id → 渠道` 为准，无安装记录时用此字段兜底。
- 归属链：`device_id → install_log.channel_id` → `user_account.channel_id`。
- **务必把 `app_account_token` 传给 StoreKit 购买参数**（`SKPayment.appAccountToken`），Apple 通知会原样带回反查归属算钱。
- 苹果用户关联 H5（可注册时带 `h5_ref`，或事后调 enrich 补）：
  ```
  POST /api/v1/user/enrich
  { app_account_token, device_id, country?, h5_ref, ts, sign }
  sign = HMAC_SHA256(app_account_token + '|' + device_id + '|' + ts, REPORT_SECRET)
  ```
  只填空不覆盖，`source` 始终是 `apple`，关联只写 `h5_ref`。

**来源二：H5**（以 H5 用户 ID 为键，加 `h5:` 前缀与 Apple UUID 隔离）
```
POST /api/v1/user/register-h5
{ h5_user_id, channel, country, ts(毫秒), sign }
sign = HMAC_SHA256(h5_user_id + '|' + channel + '|' + ts, REPORT_SECRET)
```
- 唯一键 = `h5:` + h5_user_id，不干扰 Apple 通知反查（Apple 的 token 无此前缀）。

> 幂等 + 不清除：一个用户只归属一次；Apple 通知先于注册到达时会自动补齐用户/绑定/聚合归属，不漏算。
> **真实性保障**：所有上报 HMAC 签名 + 10 分钟时间窗（防伪造/重放）；device_id 存 Keychain；
> 唯一键去重（一人算一次）；Apple 订阅走官方 JWS 验签、transaction_id 幂等。这是分账可信赖的基础。

### Apple 服务器通知 V2
App Store Connect → App 信息 → App Store 服务器通知，生产+沙盒 URL 都填：
```
https://fanhongbao.cn/api/v1/apple/notify
```
必须 HTTPS 有效证书（certbot 已配）。接口先回 200 再异步处理，避免 Apple 停推。

### 年付财务报告
App Store Connect → 付款和财务报告，按下表导入（年付分账唯一基数）：
```bash
node scripts/import-revenue.js revenue.csv
# CSV: original_transaction_id,settle_period,net_revenue_minor,currency[,product_id]
# net_revenue_minor = 开发者收入(毫)，如 $84.00 → 84000
```

## 四、结算

```bash
node scripts/settle.js 2026-12     # 结算 2026-12（月付期次×单价 + 年付 M+2 净收入×比例）
```
- 月付：首次付费月起算，12 期封顶，按 `plan_type='per_month'` 过滤（年付不重复计佣）。
- 年付：成交月 M 的财务净收入 × 比例，落在 M+2 结算单。
- 幂等：重跑只覆盖 `draft` 行；`locked` 行由数据库触发器禁止修改。
- 运营审核后在接口锁定：`POST /api/v1/settlement/lock`（Bearer OP_TOKEN）。

## 五、安全与口径

- 渠道代码 = Apple Campaign Token = `[a-z0-9_]` ≤30，全站复用到短链/登录/ct/结算。
- 登录密码加盐哈希存 `channel_account`，token 无状态签发；所有统计接口 `channel_id` 只从 token 取，禁止外部传参。
- 归属口径：**扣款成功建立归属；退订即无归属**；只认 `trial/active` 参与归因，不做跨渠道去重/分流。
- 取消净额可回退：关续订+1、重开−1、退款+1、退款撤销−1。
- 退款不建表、不冲减、已结不动；`REFUND` 事件仍在 `sub_event` 可查。

## 六、验收自测

```bash
APPLE_VERIFY=off node scripts/test-apple.js   # 9 条状态机用例（试用转付费/重推/重开/退款/年付分离）
curl http://localhost:3000/health
```

## 七、已知限制（写进产品说明）
1. 取消数据（退款）可能滞后数天。
2. 自建安装数与 Apple 营销下载数必然有差（24h 窗口、<5 不显示、搜索量归 App Store）。
3. 退款损失 100% 我方承担，比例须预留退款率（建议 20%–25%）。
4. 解绑即清零归因，渠道只关心拉新；如需留存约束只能加续订奖金。
5. 12 期封顶后不再分佣，需提前准备渠道话术。

## 八、Apple Analytics 渠道订阅收入（2026-12-12 新增）

不动 App，直接拉苹果后台按 campaign(ct) 的订阅收入。用户决策：只看订阅付费结果，渠道代码就是 ct（如 hongkong）。

- **接口**：`POST /v1/analyticsReportRequests`（ONGOING）→ `App Store Purchases Detailed` 报表（含 `Campaign` 列，2024-11-19 起）→ instances → segments → gz TSV。
- **同步脚本**：`scripts/sync-analytics.py`，服务器 `/opt/yg-auth/sync-analytics.py`，每天 6:00 cron 拉取，写入 `campaign_revenue` 表（按 dt+campaign+territory+product 幂等 UPSERT）。
- **凭证**：`/opt/yg-auth/AuthKey_MZG5PXT5GS.p8`，Issuer `2707fadd-de0d-43f6-9db3-dbb2fff840e9`，Key ID `MZG5PXT5GS`，App `6839434890`。
- **运营接口**：`GET /api/v1/op/campaign-revenue?from=&to=`（运营令牌鉴权），admin「渠道数据」tab 有展示卡片。
- **口径**：按天聚合、USD 估算、T+1~2 延迟、无逐笔交易号、<5 用户隐藏；**仅作渠道效果参考，结算仍以 Apple 通知逐笔口径为准**。
- **首次生成**：新 report request 的 instances 需 1-2 天才出现，期间脚本正常退出、不报错；Report ID 缓存在 `/opt/yg-auth/.asc_report_request_id`。
- **与逐笔归属的关系**：两套口径并存。逐笔分账仍走 `appAccountToken`（App 购买时传）；本报告是零成本的渠道收入观测，不替代逐笔结算。
