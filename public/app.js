'use strict';
const $ = s => document.querySelector(s);
const TOKEN_KEY = 'channel_token_v1';
let TOKEN = localStorage.getItem(TOKEN_KEY) || '';
let CH = null, VIEW = 'dashboard', MONTH = new Date().toISOString().slice(0, 7);

function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), 2200); }
async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (TOKEN) headers.Authorization = 'Bearer ' + TOKEN;
  const r = await fetch(path, { ...opts, headers });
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
$('#logoutBtn').onclick = () => { TOKEN = ''; localStorage.removeItem(TOKEN_KEY); CH = null; $('#appView').classList.add('hidden'); $('#loginView').classList.remove('hidden'); };

document.querySelectorAll('.nav-item').forEach(b => b.onclick = () => {
  document.querySelectorAll('.nav-item').forEach(x => x.classList.remove('active'));
  b.classList.add('active'); VIEW = b.dataset.view;
  ['dashboard', 'settlement', 'promo'].forEach(v => $('#view-' + v).classList.toggle('hidden', v !== VIEW));
  loadView();
});

async function enter() {
  try { CH = await api('/api/v1/me'); $('#chMeta').textContent = `${CH.name} · ${CH.region} · ${CH.currency}`; } catch (e) { return logoutOnError(e); }
  loadView();
  setInterval(() => { if (VIEW === 'dashboard') loadDashboard(); }, 30000);
}
function logoutOnError(e) { TOKEN = ''; localStorage.removeItem(TOKEN_KEY); $('#appView').classList.add('hidden'); $('#loginView').classList.remove('hidden'); $('#loginErr').textContent = e.message; }

function loadView() {
  if (VIEW === 'dashboard') loadDashboard();
  else if (VIEW === 'settlement') { $('#monthInput').value = MONTH; loadSettlement(); }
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

/* 启动时若有 token 直接进后台 */
if (TOKEN) enter();
