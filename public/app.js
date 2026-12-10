'use strict';
const $ = s => document.querySelector(s);
const TOKEN_KEY = 'channel_token_v1';
const OP_KEY = 'channel_op_token_v1';
let TOKEN = localStorage.getItem(TOKEN_KEY) || '';
let OP_TOKEN_LOCAL = localStorage.getItem(OP_KEY) || '';
let CH = null, IS_OP = false, VIEW = 'dashboard', MONTH = new Date().toISOString().slice(0, 7);

function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), 2200); }
async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (TOKEN) headers['X-Channel-Token'] = TOKEN;
  const sc = new URLSearchParams(location.search).get('sharecode');
  const url = sc ? path + (path.includes('?') ? '&' : '?') + 'sharecode=' + encodeURIComponent(sc) : path;
  const r = await fetch(url, { ...opts, headers });
  let j; try { j = await r.json(); } catch { j = {}; }
  if (!r.ok || j.code && j.code !== 0) throw new Error(j.msg || ('HTTP ' + r.status));
  return j.data ?? j;
}
const fmt = n => Number(n || 0).toLocaleString('zh-CN');

/* 登录 */
$('#loginBtn').onclick = doLogin;
$('#pwdInput').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
async function doLogin() {
  $('#loginErr').textContent = '';
  try {
    const d = await api('/api/v1/auth/login', { method: 'POST', body: JSON.stringify({ code: $('#codeInput').value.trim(), password: $('#pwdInput').value }) });
    TOKEN = d.token; localStorage.setItem(TOKEN_KEY, TOKEN);
    CH = d.channel;
    $('#loginView').classList.add('hidden'); $('#appView').classList.remove('hidden');
    $('#chMeta').textContent = `${CH.name} · ${CH.region} · ${CH.currency}`;
    enter();
  } catch (e) { $('#loginErr').textContent = e.message; }
}
$('#logoutBtn').onclick = () => { TOKEN = ''; OP_TOKEN_LOCAL = ''; localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(OP_KEY); CH = null; IS_OP = false; $('#navChannels').classList.add('hidden'); $('#appView').classList.add('hidden'); $('#loginView').classList.remove('hidden'); };

/* 运营登录入口 */
$('#opToggleBtn').onclick = () => $('#opLoginBox').classList.toggle('hidden');
$('#opLoginBtn').onclick = doOpLogin;
$('#opTokenInput').addEventListener('keydown', e => { if (e.key === 'Enter') doOpLogin(); });
async function doOpLogin() {
  $('#opErr').textContent = '';
  const op = $('#opTokenInput').value.trim();
  if (!op) { $('#opErr').textContent = '请输入运营令牌'; return; }
  TOKEN = op; // 渠道管理接口用 OP_TOKEN 鉴权
  try {
    await api('/api/v1/channels'); // 验证令牌有效
    OP_TOKEN_LOCAL = op; localStorage.setItem(OP_KEY, op); IS_OP = true; CH = null;
    $('#loginView').classList.add('hidden'); $('#appView').classList.remove('hidden');
    $('#chMeta').textContent = '运营管理';
    $('#navChannels').classList.remove('hidden');
    enterAsOp();
  } catch (e) { TOKEN = localStorage.getItem(TOKEN_KEY) || ''; $('#opErr').textContent = '运营令牌无效：' + e.message; }
}

document.querySelectorAll('.nav-item').forEach(b => b.onclick = () => {
  document.querySelectorAll('.nav-item').forEach(x => x.classList.remove('active'));
  b.classList.add('active'); VIEW = b.dataset.view;
  ['dashboard', 'settlement', 'promo', 'account', 'channels'].forEach(v => { const el = $('#view-' + v); if (el) el.classList.toggle('hidden', v !== VIEW); });
  loadView();
});

async function enter() {
  try { CH = await api('/api/v1/me'); $('#chMeta').textContent = `${CH.name} · ${CH.region} · ${CH.currency}`; } catch (e) { return logoutOnError(e); }
  $('#navAccount').classList.remove('hidden');
  loadView();
  setInterval(() => { if (VIEW === 'dashboard') loadDashboard(); }, 30000);
}
function enterAsOp() {
  $('#navChannels').classList.remove('hidden');
  $('#navAccount').classList.add('hidden');
  VIEW = 'channels';
  document.querySelectorAll('.nav-item').forEach(x => x.classList.toggle('active', x.dataset.view === 'channels'));
  ['dashboard', 'settlement', 'promo', 'channels'].forEach(v => { const el = $('#view-' + v); if (el) el.classList.toggle('hidden', v !== 'channels'); });
  loadChannels();
}
function logoutOnError(e) { TOKEN = ''; OP_TOKEN_LOCAL = ''; localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(OP_KEY); IS_OP = false; $('#appView').classList.add('hidden'); $('#loginView').classList.remove('hidden'); $('#loginErr').textContent = e.message; }

function loadView() {
  if (VIEW === 'dashboard') loadDashboard();
  else if (VIEW === 'settlement') { $('#monthInput').value = MONTH; loadSettlement(); }
  else if (VIEW === 'channels') loadChannels();
  else loadPromo();
}

async function loadDashboard() {
  try {
    const d = await api('/api/v1/channel/stats');
    const card = (lab, val, foot) => `<div class="metric"><div class="lab">${lab}</div><div class="val">${fmt(val)}</div><div class="foot">${foot || ''}</div></div>`;
    $('#metrics').innerHTML =
      card('点击链接用户数', d.today.clicks, '今日') + card('下载数（首启设备）', d.today.installs, '今日') +
      card('免费试用数', d.today.trials, '今日') + card('订阅数', d.today.subs, '今日') + card('取消订阅数', d.today.cancels, '今日（净额）');
    $('#monthMetrics').innerHTML =
      card('点击', d.month.clicks) + card('下载', d.month.installs) + card('试用', d.month.trials) +
      card('订阅', d.month.subs) + card('当前有效订阅', d.active_subscriptions, '扣款成功归属 · 退订无归属');
    $('#updTime').textContent = new Date(d.updated_at).toLocaleTimeString('zh-CN');
    drawChart(d.series);
  } catch (e) { logoutOnError(e); }
}
function drawChart(series) {
  const cv = $('#chart'), ctx = cv.getContext('2d'), W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);
  if (!series.length) { ctx.fillStyle = '#94a3b8'; ctx.font = '13px sans-serif'; ctx.fillText('暂无小时数据', 20, 30); return; }
  const colors = { clicks: '#6366f1', installs: '#0ea5e9', trials: '#f59e0b', subs: '#10b981', cancels: '#ef4444' };
  const max = Math.max(1, ...series.flatMap(p => Object.values(colors).map(k => p[k] || 0)));
  const pad = 30, gw = W - pad * 2, gh = H - pad * 2;
  Object.entries(colors).forEach(([key, col]) => {
    ctx.beginPath(); ctx.strokeStyle = col; ctx.lineWidth = 2;
    series.forEach((p, i) => {
      const x = pad + (i / Math.max(1, series.length - 1)) * gw;
      const y = pad + gh - (p[key] / max) * gh;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    });
    ctx.stroke();
  });
  ctx.fillStyle = '#94a3b8'; ctx.font = '11px sans-serif';
  ctx.fillText('0', 8, H - 8); ctx.fillText(String(max), 8, 20);
  let lx = pad;
  Object.entries(colors).forEach(([k, c]) => { ctx.fillStyle = c; ctx.fillRect(lx, H - 14, 8, 8); ctx.fillStyle = '#475569'; ctx.fillText(k, lx + 11, H - 6); lx += 70; });
}
$('#refreshBtn').onclick = loadDashboard;

$('#monthInput').addEventListener('change', e => { MONTH = e.target.value; loadSettlement(); });
async function loadSettlement() {
  try {
    const d = await api('/api/v1/settlement?month=' + encodeURIComponent(MONTH));
    const cur = CH.currency, sym = cur === 'USD' ? '$' : '¥';
    const m = d.items.find(i => i.model === 'per_month'), y = d.items.find(i => i.model === 'revenue_share');
    const money = v => sym + ((Number(v || 0) / 1000).toLocaleString('zh-CN', { maximumFractionDigits: 2 }));
    $('#settleBody').innerHTML = `
      <div style="padding:16px">
        <div style="display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #e2e8f0"><span>月付订阅 <small style="color:#94a3b8">${m?.period_count||0} 单 × ${money(m?.unit_price)} · 12期封顶</small></span><b>${money(m?.amount)}</b></div>
        <div style="display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #e2e8f0"><span>年付订阅 <small style="color:#94a3b8">净收入 ${money(y?.gross_net_revenue)} × ${((y?.rate||0)*100).toFixed(1)}%</small></span><b>${money(y?.amount)}</b></div>
        <div style="display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #e2e8f0"><span>退款冲减 <small style="color:#94a3b8">政策不冲减</small></span><span>—</span></div>
        <div style="display:flex;justify-content:space-between;padding:12px 0;font-size:16px"><b>合计应结</b><b style="color:#4f46e5">${money(d.items.reduce((s,i)=>s+i.amount,0))}</b></div>
        <div style="font-size:11px;color:#94a3b8;margin-top:8px">状态：${m?.status||y?.status||'未出账'} · 年付成交落 M+2 月结算单 · 币种 ${cur}</div>
      </div>`;
    $('#detailTable').innerHTML = '<thead><tr><th>产品</th><th>形态</th><th>订阅开始</th><th>交易号末6位</th><th>状态</th><th>退订原因</th></tr></thead><tbody>' +
      d.details.map(x => `<tr><td>${x.product_name}</td><td>${x.plan_type||'—'}</td><td>${(x.paid_start||'').slice(0,10)}</td><td>···${x.txn_tail}</td><td>${x.status}</td><td>${x.cancel_reason||'—'}</td></tr>`).join('') + '</tbody>';
  } catch (e) { toast(e.message); }
}

async function loadPromo() {
  try {
    const d = await api('/api/v1/me');
    const url = d.appStoreUrl;
    $('#promoUrl').textContent = url;
    $('#openPromo').href = url;
    $('#promoMeta').textContent = `App ID / pt 由服务端配置 · ct=${d.code}（与 Apple 营销活动一致）· ${d.shortUrl ? '短链：' + d.shortUrl : '短链域名未配置（仅投放上方链接即可）'}`;
  } catch (e) { toast(e.message); }
}
$('#copyPromo').onclick = async () => {
  const txt = $('#promoUrl').textContent;
  try { await navigator.clipboard.writeText(txt); toast('已复制推广链接'); }
  catch { const ta = document.createElement('textarea'); ta.value = txt; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); toast('已复制推广链接'); }
};

/* ==================== 渠道管理（运营） ==================== */
let CHANNELS = [], EDIT_CODE = null;
async function loadChannels() {
  try {
    CHANNELS = await api('/api/v1/channels');
    renderRegionGrid(); renderChannelTable();
  } catch (e) { toast(e.message); }
}
function renderRegionGrid() {
  const groups = {};
  CHANNELS.forEach(c => { const r = c.region || '未分区'; (groups[r] = groups[r] || []).push(c); });
  $('#regionGrid').innerHTML = Object.entries(groups).map(([region, list]) => `
    <div class="region-card">
      <h4>${esc(region)} <span class="rcount">${list.length} 个子渠道</span></h4>
      <div>${list.map(c => `<span class="chip-sm">${esc(c.code)}</span>`).join('')}</div>
    </div>`).join('') || '<div class="hint" style="padding:16px">暂无渠道，点右上角新增。</div>';
}
function renderChannelTable() {
  $('#chTable').innerHTML = '<thead><tr><th>渠道代码(ct)</th><th>名称</th><th>区域</th><th>币种</th><th>状态</th><th>月付单价</th><th>年付比例</th><th>操作</th></tr></thead><tbody>' +
    CHANNELS.map(c => `<tr>
      <td><span class="chip-sm">${esc(c.code)}</span></td>
      <td>${esc(c.name)}</td><td>${esc(c.region||'—')}</td><td>${c.currency}</td>
      <td><span class="tag ${c.status==='active'?'g':'r'}">${c.status==='active'?'启用':'停用'}</span></td>
      <td class="num">${c.currency==='USD'?'$':'¥'}${((c.unit_price||0)/1000).toFixed(0)}</td>
      <td class="num">${((c.rate||0)*100).toFixed(1)}%</td>
      <td><div class="rowacts"><button class="btn ghost small" data-edit="${esc(c.code)}">编辑</button><button class="btn ghost small" data-del="${esc(c.code)}">删除</button></div></td>
    </tr>`).join('') + '</tbody>';
  $('#chTable').querySelectorAll('[data-edit]').forEach(b => b.onclick = () => openChForm(b.dataset.edit));
  $('#chTable').querySelectorAll('[data-del]').forEach(b => b.onclick = () => delChannel(b.dataset.del));
}
function esc(s) { return String(s ?? '').replace(/[&<>"]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m])); }
$('#addChBtn').onclick = () => openChForm(null);
$('#cancelChBtn').onclick = () => $('#chFormBox').classList.add('hidden');
function openChForm(code) {
  $('#chErr').textContent = ''; $('#chFormBox').classList.remove('hidden');
  if (code) {
    const c = CHANNELS.find(x => x.code === code); EDIT_CODE = code;
    $('#chFormTitle').textContent = '编辑渠道 · ' + code;
    $('#fCode').value = c.code; $('#fCode').disabled = true;
    $('#fName').value = c.name; $('#fPwd').value = ''; $('#fRegion').value = c.region || '';
    $('#fCurrency').value = c.currency; $('#fStatus').value = c.status;
    $('#fUnit').value = c.unit_price || 0; $('#fRate').value = c.rate || 0;
  } else {
    EDIT_CODE = null; $('#chFormTitle').textContent = '新增渠道';
    $('#fCode').value = ''; $('#fCode').disabled = false;
    $('#fName').value = ''; $('#fPwd').value = ''; $('#fRegion').value = '';
    $('#fCurrency').value = 'CNY'; $('#fStatus').value = 'active';
    $('#fUnit').value = 0; $('#fRate').value = 0;
  }
}
$('#saveChBtn').onclick = async () => {
  $('#chErr').textContent = '';
  const b = {
    code: $('#fCode').value.trim(), name: $('#fName').value.trim(), password: $('#fPwd').value,
    region: $('#fRegion').value.trim(), currency: $('#fCurrency').value, status: $('#fStatus').value,
    unit_price: Number($('#fUnit').value) || 0, rate: Number($('#fRate').value) || 0,
  };
  if (!/^[a-z0-9_]{1,30}$/.test(b.code)) { $('#chErr').textContent = '渠道代码须为 [a-z0-9_]、≤30 字符'; return; }
  if (!EDIT_CODE && !b.password) { $('#chErr').textContent = '新增渠道必须设置密码'; return; }
  try {
    await api('/api/v1/channels', { method: 'POST', body: JSON.stringify(b) });
    $('#chFormBox').classList.add('hidden'); toast(EDIT_CODE ? '渠道已更新' : '渠道已新增'); loadChannels();
  } catch (e) { $('#chErr').textContent = e.message; }
};
async function delChannel(code) {
  if (!confirm('确认删除渠道 ' + code + '？')) return;
  try { await api('/api/v1/channels/' + encodeURIComponent(code), { method: 'DELETE' }); toast('已删除'); loadChannels(); }
  catch (e) { toast(e.message); }
}

/* ==================== 账号设置（渠道自助改密码） ==================== */
$('#savePwdBtn').onclick = async () => {
  $('#pwdErr').textContent = '';
  const o = $('#oldPwd').value, n = $('#newPwd').value, n2 = $('#newPwd2').value;
  if (n.length < 8) { $('#pwdErr').textContent = '新密码至少 8 位'; return; }
  if (n !== n2) { $('#pwdErr').textContent = '两次输入的新密码不一致'; return; }
  try {
    await api('/api/v1/auth/password', { method: 'POST', body: JSON.stringify({ old_password: o, new_password: n }) });
    $('#oldPwd').value = ''; $('#newPwd').value = ''; $('#newPwd2').value = '';
    toast('密码已修改，立即生效');
  } catch (e) { $('#pwdErr').textContent = e.message; }
};

/* 启动时若有 token 直接进后台 */
if (OP_TOKEN_LOCAL) { TOKEN = OP_TOKEN_LOCAL; IS_OP = true; }
if (TOKEN) { if (IS_OP) enterAsOp(); else enter(); }
