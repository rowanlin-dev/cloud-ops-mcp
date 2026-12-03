// CloudOps MCP 全自动配置向导 - 前端逻辑

let currentPlatform = '';
let configStatus = null;      // /api/config-status 的四状态判定
let configLoaded = false;     // get-config 是否已回填进 configData
let lastStatePhase = '';
let lastRestartRequested = false; // v1.4.1：restartRequested 边沿检测，避免循环重启
let autoRestartInFlight = false;  // v1.4.1：自动重启进行中锁
let configData = {
  aliyunServers: [],
  tencentServers: [],
  aliyun: null,
  tencent: null,
  databases: [],
  deploy: { method: 'git-pull', buildCommand: 'npm install && npm run build', restartCommand: 'pm2 restart app' }
};

// ─── D13：页面凭据不落地 ──────────────────────────────────────────────────────
// 自动流程刚获取到的新密钥只放内存，绝不写进输入框 value。
// 保存时从这里取；保存成功后清空。页面只显示脱敏标识。
let pendingCredentials = { aliyun: null, tencent: null };

// ─── D14：局域自动刷新 ───────────────────────────────────────────────────────
let lastConfigRevision = null;
let configWatchTimer = null;
let syncToastTimer = null;

// 与后端 maskId 一致：前 4 + **** + 后 4（短值前 2 + ****）
function maskId(id) {
  if (!id) return '';
  const s = String(id);
  return s.length <= 10 ? s.slice(0, 2) + '****' : s.slice(0, 4) + '****' + s.slice(-4);
}

// 显示/隐藏输入框内容：默认遮蔽，用户主动点才可见，8 秒后自动收回
function toggleSecret(id, btn) {
  const el = document.getElementById(id);
  if (!el) return;
  const show = el.type === 'password';
  el.type = show ? 'text' : 'password';
  if (btn) btn.textContent = show ? '隐藏' : '显示';
  clearTimeout(el._hideTimer);
  if (show) {
    el._hideTimer = setTimeout(() => {
      el.type = 'password';
      if (btn) btn.textContent = '显示';
    }, 8000);
  }
}

// 把「本机已保存哪把钥匙」写进 placeholder —— 只改提示，绝不碰 value。
// 这样页面上不存在可提交的密钥字符串，用户留空即保留。
function applySecretHint(platform, data) {
  const isAli = platform === 'aliyun';
  const idEl = document.getElementById(isAli ? 'aliyun-ak' : 'tencent-id');
  const keyEl = document.getElementById(isAli ? 'aliyun-sk' : 'tencent-key');
  const idLabel = isAli ? 'AccessKeyId' : 'SecretId';
  const keyLabel = isAli ? 'AccessKeySecret' : 'SecretKey';
  const mask = (isAli ? (data && data.accessKeyId) : (data && data.secretId)) || '';
  const configured = !!(data && (data.configured || mask));
  if (idEl) {
    idEl.placeholder = configured
      ? `本机已保存 ${mask}，留空即保留；输入新值即替换`
      : `还没保存；粘贴新的 ${idLabel} 后保存`;
  }
  if (keyEl) {
    keyEl.placeholder = configured
      ? `本机已保存（不显示），留空即保留；输入新值即替换`
      : `还没保存；粘贴新的 ${keyLabel} 后保存`;
  }
}

// ─── 浏览器状态渲染 + 打开浏览器 ──────────────────────────────────────────────
// 状态只有两种：ready（有驱动可用）/ 其他（只能手填）。
// 驱动细节（playwright / cdp / webbridge）只在文案里提示，不上主文案。
function updateBrowserStatus(el, data) {
  if (!el) return;
  const icon = el.querySelector('.status-icon');
  const text = el.querySelector('.status-text');
  const action = el.querySelector('.status-action');

  if (data && data.state === 'ready') {
    el.className = 'status-bar ok';
    icon.textContent = 'OK';
    text.textContent = '浏览器已就绪（' + (data.driver || '内置') + '）· 首次会自动弹出窗口，扫码登录一次即可记住';
    if (action) action.innerHTML = '<button class="btn-start-daemon" onclick="prepareBrowser()">打开浏览器</button>';
  } else {
    el.className = 'status-bar error';
    icon.textContent = '!';
    text.textContent = '自动获取不可用（这台机器上没找到可用的浏览器）· 下方表单可直接手动填写';
    if (action) action.innerHTML = '';
    revealManualConfig();
  }
}

// 自动获取走不通时，必须让「下方表单」真的在下方 ——
// config-preview 默认是隐藏的，只在自动配置流程里才展开。
function revealManualConfig() {
  const preview = document.getElementById('config-preview');
  if (preview && preview.style.display === 'none') preview.style.display = 'block';
}

async function prepareBrowser() {
  const statusEl = document.getElementById('browser-status');
  const btn = statusEl ? statusEl.querySelector('.status-action button') : null;
  if (btn) { btn.disabled = true; btn.textContent = '打开中...'; }
  try {
    await fetch('/api/prepare-browser', { method: 'POST' });
    // 轮询状态：浏览器启动可能要几秒（首次还要创建配置目录）
    for (let i = 0; i < 12; i++) {
      await new Promise(r => setTimeout(r, 500));
      const s = await (await fetch('/api/browser-status')).json();
      if (s.state === 'ready') {
        updateBrowserStatus(statusEl, s);
        return;
      }
    }
    const s2 = await (await fetch('/api/browser-status')).json();
    updateBrowserStatus(statusEl, s2);
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '打开浏览器'; }
    alert('没能打开浏览器（' + e.message + '）。可以直接在下方手动填写配置，填完保存即可。');
  }
}

// ─── 页面加载时检查浏览器 ────────────────────────────────────────────────────
(async function init() {
  const statusEl = document.getElementById('browser-status');
  try {
    const res = await fetch('/api/browser-status');
    const data = await res.json();
    updateBrowserStatus(statusEl, data);
    // 自愈轮询：每 5s 重新检查
    setInterval(async () => {
      try {
        const s = await (await fetch('/api/browser-status')).json();
        updateBrowserStatus(statusEl, s);
      } catch (_) {}
    }, 5000);
  } catch (e) {
    statusEl.className = 'status-bar error';
    statusEl.querySelector('.status-icon').textContent = '!';
    statusEl.querySelector('.status-text').textContent = '配置向导后端未响应 - 请运行: npm run config';
  }

  // 回填已保存配置（get-config），让手动修改模式开箱即用。
  // v1.4.0 关键修复：必须同时把值写回 configData，否则紧接着的
  // showConfigPreview() 会用初始空白对象把输入框覆盖成空，用户一保存就丢密钥。
  // D13：该接口现在只返回脱敏视图，cfg 里不含任何明文密钥。
  try {
    const r2 = await fetch('/api/get-config', { cache: 'no-store' });
    const cfg = await r2.json();
    configData.aliyunServers = cfg.sshServers || [];
    configData.aliyun = cfg.aliyun || null;
    configData.tencent = cfg.tencent || null;
    configData.databases = cfg.databases || [];
    configData.deploy = cfg.deploy || configData.deploy;
    configLoaded = true;

    if (cfg.sshServers && cfg.sshServers.length) {
      cfg.sshServers.forEach((s, i) => addServerRowToList(s, i));
      document.getElementById('server-count').textContent = cfg.sshServers.length;
      document.getElementById('server-empty-hint').style.display = 'none';
    }
    if (cfg.databases && cfg.databases.length) {
      cfg.databases.forEach((d, i) => addDbRowToList(d, i));
    }
    if (cfg.aliyun) {
      document.getElementById('aliyun-config').style.display = 'block';
      document.getElementById('aliyun-region').value = cfg.aliyun.region || 'cn-hangzhou';
      // D13：只写脱敏提示，不写 value —— 页面上看不到密钥明文
      applySecretHint('aliyun', cfg.aliyun);
    }
    if (cfg.tencent) {
      document.getElementById('tencent-config').style.display = 'block';
      document.getElementById('tencent-region').value = cfg.tencent.region || 'ap-guangzhou';
      applySecretHint('tencent', cfg.tencent);
    }
    if (cfg.deploy) {
      document.getElementById('deploy-method').value = cfg.deploy.method || 'git-pull';
      document.getElementById('deploy-build').value = cfg.deploy.buildCommand || '';
      document.getElementById('deploy-restart').value = cfg.deploy.restartCommand || '';
    }
    log('已载入本机保存的配置；密钥不会显示在页面上，留空即保留、输入新值才替换', 'info');
  } catch (e) { /* .env 可能不存在，忽略 */ }

  // 手动填写是配置向导的一等入口，不该只在自动配置跑完之后才出现。
  showConfigPreview();

  // 四状态卡：未配置 / 部分中断 / 配置完 / 再配另一平台
  await refreshConfigState();

  // 介入点轮询常驻：流程也可能由「重新获取密钥」、命令行或页面刷新前就已触发，
  // 只在 startAutoConfig 里启动会漏掉这些情况。
  startWizardPoll();

  // D14：局域自动刷新常驻。别处（命令行 / 另一标签页 / 自动配置 / 清除数据）
  // 改了 .env，这里会自己发现并把展示区更新过来，不需要用户手动刷新页面。
  startConfigWatch();

  // 记录用户改过哪些字段：局域同步时跳过，不覆盖正在编辑的内容
  document.addEventListener('input', (e) => {
    const t = e.target;
    if (t && t.matches && t.matches('input, select, textarea') && t.id !== 'known-servers') {
      t.dataset.dirty = '1';
    }
  }, true);
})();

// ─── 配置状态卡：四状态（v1.4.0）────────────────────────────────────────────
// 文案遵守 07 篇三要素：发生了什么 + 为什么 + 我该怎么做（给得出动作）。
// 不出现字段名 / 状态码 / 内部状态名。
async function refreshConfigState() {
  try {
    const s = await (await fetch('/api/config-status', { cache: 'no-store' })).json();
    configStatus = s;
    // 首次拿到版本号时记为基线，避免开局被自己的首次请求误判为「配置变了」
    if (lastConfigRevision === null) lastConfigRevision = s.revision;
    renderConfigState(s);
  } catch (e) {
    const el = document.getElementById('config-state');
    if (el) {
      el.className = 'config-state cs-checking';
      document.getElementById('cs-badge').textContent = '暂时读不到配置状态';
      document.getElementById('cs-summary').textContent = '向导没能读取本机保存的配置，页面仍可手动填写。';
      document.getElementById('cs-hint').textContent = '请确认配置向导后端正在运行，然后刷新页面重试。';
    }
  }
}

// v1.4.1 MVP：从云 API 自动发现主机，推断 IP/用户名/端口（不生成私钥/密码）。
async function discoverServers() {
  const btn = document.querySelector('#cs-actions button[onclick="discoverServers()"]');
  if (btn) { btn.disabled = true; btn.textContent = '正在发现…'; }
  try {
    const r = await (await fetch('/api/discover-servers', { method: 'POST' })).json();
    if (!r.ok || !r.servers || r.servers.length === 0) {
      log('自动发现没找到主机：' + ((r.errors || []).join('；') || '云账号下没有带公网 IP 的实例'), 'warn');
      return;
    }
    log('自动发现 ' + r.count + ' 台云主机（已推断 IP/用户名/端口）：', 'info');
    r.servers.forEach(s => log(
      `${s.provider}/${s.product} ${s.name} — ${s.host}:${s.port} 用户 ${s.username}` +
      (s.keyIds && s.keyIds.length ? '（已绑密钥，可在控制台下载）' : '（未绑密钥，需密码或自行绑定密钥）'),
      'info'));
    // 自动补全：只写非敏感字段（IP/用户名/端口），已有条目的凭据原样保留
    const fill = await (await fetch('/api/autofill-servers', { method: 'POST' })).json();
    if (fill.success) {
      log(fill.message + '（服务器清单现有 ' + fill.total + ' 台）', 'info');
      await refreshConfigState();
    } else {
      log('自动补全未写入：' + (fill.message || '未知原因'), 'warn');
    }
  } catch (e) {
    log('自动发现失败：' + (e.message || e), 'warn');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '自动发现云主机'; }
  }
}

// v1.4.1：SSH 链路自检。只发空 body，后端用 .env 里的凭据跑只读 echo，
// 不把任何凭据交给浏览器，也不回传私钥内容/路径。
async function probeSshLinks() {
  const btn = document.querySelector('#cs-actions button[onclick="probeSshLinks()"]');
  if (btn) { btn.disabled = true; btn.textContent = '正在自检…'; }
  try {
    const r = await (await fetch('/api/ssh-probe', { method: 'POST' })).json();
    const lines = (r.servers || []).map(s =>
      `${s.ok ? '✅' : '❌'} ${s.name} (${s.host}) — ${s.reason || ''}`);
    log('链路自检：' + (r.ok ? '全部可登录' : '存在不可登录的服务器'), r.ok ? 'info' : 'warn');
    lines.forEach(l => log(l, r.ok ? 'info' : 'warn'));
    if (r.error) log('自检失败：' + r.error, 'warn');
  } catch (e) {
    log('链路自检请求失败：' + (e.message || e), 'warn');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '链路自检（SSH 实测）'; }
  }
}

// ─── D14：局域自动刷新 ──────────────────────────────────────────────────────
// 为什么不全量重读表单：定时把配置灌回输入框会覆盖用户正在输入的内容，
// 那比「要手动刷新」更糟。所以自动同步只更新「展示区 + placeholder」，
// 只有确认用户没在编辑时，才把表单里的只读性字段（区域、服务器行）对齐。
function startConfigWatch() {
  if (configWatchTimer) return;
  configWatchTimer = setInterval(async () => {
    try {
      const s = await (await fetch('/api/config-status', { cache: 'no-store' })).json();
      if (lastConfigRevision === null) { lastConfigRevision = s.revision; return; }
      if (s.revision === lastConfigRevision) return;
      lastConfigRevision = s.revision;
      await applyConfigSync(s);
    } catch (_) {}
  }, 1500);
}

async function applyConfigSync(s) {
  configStatus = s;
  renderConfigState(s);

  // 掩码提示永远可以更新：只改 placeholder，不碰 value
  if (s.aliyun) applySecretHint('aliyun', { accessKeyId: s.aliyun.idMasked, configured: s.aliyun.configured });
  if (s.tencent) applySecretHint('tencent', { secretId: s.tencent.idMasked, configured: s.tencent.configured });
  if (s.aliyun && s.aliyun.configured) document.getElementById('aliyun-config').style.display = 'block';
  if (s.tencent && s.tencent.configured) document.getElementById('tencent-config').style.display = 'block';

  // 用户没在编辑时，才把表单里的服务器/数据库行对齐过来
  if (!isUserEditing()) {
    try {
      const cfg = await (await fetch('/api/get-config', { cache: 'no-store' })).json();
      syncFormSilently(cfg);
    } catch (_) {}
  }

  showSyncToast();
}

// 用户是否正在动表单：焦点在配置区，或任何字段被改过
function isUserEditing() {
  const active = document.activeElement;
  if (active && active.closest && active.closest('#config-preview')) return true;
  return !!document.querySelector('#config-preview [data-dirty="1"]');
}

// 静默对齐：只改区域、以及 host 集合变化时的服务器/数据库行，不动密钥输入框
function syncFormSilently(cfg) {
  if (cfg.aliyun) {
    const r = document.getElementById('aliyun-region');
    if (r && cfg.aliyun.region) r.value = cfg.aliyun.region;
  }
  if (cfg.tencent) {
    const r = document.getElementById('tencent-region');
    if (r && cfg.tencent.region) r.value = cfg.tencent.region;
  }

  const servers = (cfg.sshServers || []).filter(x => x && x.host);
  if (!sameHosts(servers, '.server-item .s-host')) {
    const listEl = document.getElementById('server-list');
    listEl.innerHTML = '';
    servers.forEach((x, i) => addServerRowToList(x, i));
    document.getElementById('server-count').textContent = servers.length;
    document.getElementById('server-empty-hint').style.display = servers.length ? 'none' : 'block';
  }

  const dbs = (cfg.databases || []).filter(x => x && x.host);
  if (!sameHosts(dbs, '.db-item .d-host')) {
    const listEl = document.getElementById('db-list');
    listEl.innerHTML = '';
    dbs.forEach((x, i) => addDbRowToList(x, i));
    document.getElementById('db-empty-hint').style.display = dbs.length ? 'none' : 'block';
  }
}

function sameHosts(list, sel) {
  const cur = Array.from(document.querySelectorAll(sel)).map(e => (e.value || '').trim()).filter(Boolean);
  const next = list.map(x => String(x.host || '').trim()).filter(Boolean);
  if (cur.length !== next.length) return false;
  return cur.every((h, i) => h === next[i]);
}

function showSyncToast() {
  const el = document.getElementById('sync-toast');
  if (!el) return;
  const now = Date.now();
  if (now - (showSyncToast._last || 0) < 2500) return; // 防刷屏
  showSyncToast._last = now;
  el.classList.add('show');
  clearTimeout(syncToastTimer);
  syncToastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

function renderConfigState(s, runningPlatform = '') {
  const el = document.getElementById('config-state');
  if (!el || !s) return;

  const a = s.aliyun || {}, t = s.tencent || {}, sv = s.servers || {};
  const items = [];
  items.push(a.configured
    ? `<span class="cs-item ok">阿里云已配置 ${escapeHtml(a.idMasked || '')}</span>`
    : `<span class="cs-item miss">阿里云未配置</span>`);
  items.push(t.configured
    ? `<span class="cs-item ok">腾讯云已配置 ${escapeHtml(t.idMasked || '')}</span>`
    : `<span class="cs-item miss">腾讯云未配置</span>`);
  // v1.4.1：服务器要区分「有条目」和「带可用凭据」——配置齐全 ≠ SSH 能登录
  if (sv.count > 0) {
    const ready = typeof sv.ready === 'number' ? sv.ready : 0;
    items.push(ready > 0
      ? `<span class="cs-item ok">${sv.count} 台服务器 · ${ready} 台凭据就绪</span>`
      : `<span class="cs-item miss">${sv.count} 台服务器 · 均无认证凭据（无法 SSH 登录）</span>`);
  } else {
    items.push(`<span class="cs-item miss">还没有服务器</span>`);
  }
  if (s.ramUser) items.push(`<span class="cs-item">子用户 ${escapeHtml(s.ramUser)}</span>`);

  let cls, badge, summary, hint, actions;
  const missingNames = [];
  if (s.missing.includes('aliyun')) missingNames.push('阿里云');
  if (s.missing.includes('tencent')) missingNames.push('腾讯云');
  if (s.missing.includes('servers')) missingNames.push('服务器清单');

  if (runningPlatform) {
    // 状态四：再配置另一个平台
    cls = 'cs-running';
    const name = runningPlatform === 'aliyun' ? '阿里云' : '腾讯云';
    const other = runningPlatform === 'aliyun' ? '腾讯云' : '阿里云';
    badge = `正在配置${name}`;
    summary = `正在读取${name}的实例与密钥，已保存的${other}配置不会被覆盖。`;
    hint = '遇到需要确认或输入验证码的卡片时，请在浏览器里完成后点继续。';
    actions = '';
  } else if (s.summary === 'complete') {
    const linkOk = s.linkReady === true;
    cls = linkOk ? 'cs-complete' : 'cs-partial';
    badge = linkOk ? '配置已完成' : '配置齐全 · 链路未就绪';
    summary = linkOk
      ? `本机已保存云密钥和 ${sv.count} 台服务器，且至少有 1 台带可用认证凭据。`
      : `云密钥和 ${sv.count} 台服务器条目都齐了，但这些服务器还没有可用的 SSH 认证凭据 —— 能查云资源，但还不能 SSH 登录 / 部署。`;
    hint = linkOk
      ? '想改动某个平台，点下方对应按钮重新获取；表单里留空的项会保持原值。'
      : '在下方「SSH 服务器」行里给目标服务器填私钥路径（本机文件）或登录密码，保存后即可用。私钥/密码只写本机 .env。';
    actions = `<button class="btn-sm" onclick="discoverServers()">自动发现云主机</button>` +
      `<button class="btn-sm" onclick="probeSshLinks()">链路自检（SSH 实测）</button>` +
      `<button class="btn-sm" onclick="openCleanup()">清除本机数据</button>`;
  } else if (s.summary === 'partial') {
    cls = 'cs-partial'; badge = '配置了一部分';
    summary = `已保存的配置还在，还缺${missingNames.join('、')}。`;
    hint = s.interrupted
      ? '上次自动配置停在了需要你操作的那一步，已有的密钥没有丢失。补齐缺的部分，或点对应平台按钮重新走一遍（已有的会被复用，不会重复创建）。'
      : '可以点对应平台按钮继续配置，也可以直接在下方表单里补齐后保存。';
    actions = '';
    if (s.missing.includes('servers')) {
      actions += `<button class="btn-primary btn-sm" onclick="openFillServers()">补齐服务器清单</button>`;
    }
    if (s.missing.includes('tencent')) {
      actions += `<button class="btn-sm" onclick="startAutoConfig('tencent')">继续配置腾讯云</button>`;
    }
    if (s.missing.includes('aliyun')) {
      actions += `<button class="btn-sm" onclick="startAutoConfig('aliyun')">继续配置阿里云</button>`;
    }
    actions += `<button class="btn-sm" onclick="openCleanup()">清除本机数据</button>`;
  } else {
    cls = 'cs-empty'; badge = '还没有配置';
    summary = '这台设备上还没有保存云密钥或服务器信息。';
    hint = '点下方任一云平台按钮开始自动获取（首次会弹出浏览器让你扫码登录），也可以直接在下方表单里手动填写后保存。';
    actions = '';
  }

  el.className = 'config-state ' + cls;
  document.getElementById('cs-badge').textContent = badge;
  document.getElementById('cs-phase').textContent = runningPlatform ? '配置进行中' : (s.interrupted ? '上次的流程停住了' : '');
  document.getElementById('cs-summary').textContent = summary;
  document.getElementById('cs-items').innerHTML = items.join('');
  document.getElementById('cs-hint').textContent = hint;
  document.getElementById('cs-actions').innerHTML = actions;

  // 服务器行状态：把「有记录但缺凭据」标出来，别让空凭据显示成「已保存」
  syncServerRowStates(s);

  // 平台按钮徽章：让「哪个已配、哪个没配」一眼可见
  const ba = document.getElementById('badge-aliyun');
  const bt = document.getElementById('badge-tencent');
  if (ba) ba.textContent = a.configured ? '已配置' : '';
  if (bt) bt.textContent = t.configured ? '已配置' : '';
  // v1.4.1：已配置的卡片要「看起来不是主行动」——降级为次要样式，
  // 描述文案改成「重新获取」，避免用户以为再点一下才是完成配置。
  applyPlatformCardState(document.getElementById('btn-aliyun'), a.configured, '自动获取 ECS + SWAS 轻量服务器 + AccessKey');
  applyPlatformCardState(document.getElementById('btn-tencent'), t.configured, '自动获取 CVM + Lighthouse 实例 + API 密钥');
}

function applyPlatformCardState(btn, configured, idleDesc) {
  if (!btn) return;
  btn.classList.toggle('is-configured', !!configured);
  const desc = btn.querySelector('.platform-desc');
  if (!desc) return;
  desc.textContent = configured ? '已配置 · 点击可重新获取（会先确认，默认复用现有密钥）' : idleDesc;
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ─── 补齐服务器清单 ────────────────────────────────────────────────────────
function openFillServers() {
  const panel = document.getElementById('fill-servers-panel');
  const ta = document.getElementById('known-servers');
  // 预填此前真机链路已读到的实例，用户可改；不猜测任何新数据
  if (ta && !ta.value.trim() && configStatus && configStatus.servers && configStatus.servers.hosts.length) {
    ta.value = configStatus.servers.hosts.map((h, i) => `server-${i + 1},${h},ecs`).join('\n');
  }
  panel.style.display = 'block';
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  document.getElementById('known-servers-result').textContent = '';
}

async function saveKnownServers() {
  const raw = document.getElementById('known-servers').value || '';
  const servers = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
    const parts = line.split(/[,，\t]+/).map(p => p.trim());
    return { name: parts[0] || parts[1], host: parts[1] || parts[0], type: parts[2] || 'ecs', username: parts[3] || 'root', authMethod: 'privateKey', privateKey: '' };
  });
  const out = document.getElementById('known-servers-result');
  if (servers.length === 0) { out.textContent = '请至少填写一行服务器信息。'; return; }
  try {
    const r = await (await fetch('/api/servers-from-known', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ servers })
    })).json();
    if (r.success) {
      out.textContent = `已写入 ${r.count} 台服务器，云密钥保持不变。`;
      log(`已补齐服务器清单：${r.count} 台（${r.hosts.join('、')}）`, 'success');
      document.getElementById('fill-servers-panel').style.display = 'none';
      // 把新服务器追加到表单，避免用户一保存又把它删掉
      servers.forEach(s => {
        const exists = Array.from(document.querySelectorAll('.server-item .s-host')).some(i => i.value === s.host);
        if (!exists) addServerRowToList({ ...s, port: 22 }, document.querySelectorAll('.server-item').length);
      });
      updateServerFromDOM();
      await refreshConfigState();
    } else {
      out.textContent = r.message || '没能写入，请检查每行是否包含正确的 IP 地址。';
    }
  } catch (e) {
    out.textContent = '没能连上配置向导，请确认它还在运行后重试。';
  }
}

// ─── 清除本机数据（离职 / 换设备）───────────────────────────────────────────
async function openCleanup() {
  const panel = document.getElementById('cleanup-panel');
  const list = document.getElementById('cleanup-list');
  list.innerHTML = '正在读取本机保存的数据…';
  document.getElementById('cleanup-result').textContent = '';
  panel.style.display = 'block';
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  try {
    const p = await (await fetch('/api/cleanup-preview')).json();
    const present = (p.items || []).filter(i => i.exists);
    if (present.length === 0) {
      list.innerHTML = '<div class="cl-item"><span>本机没有需要清除的数据。</span></div>';
      document.getElementById('btn-cleanup-confirm').disabled = true;
      return;
    }
    document.getElementById('btn-cleanup-confirm').disabled = false;
    list.innerHTML = present.map(i => `<div class="cl-item"><span>${escapeHtml(i.label)}<br><small>${escapeHtml(i.path)}</small></span><span class="cl-size">${i.kind === 'dir' ? '目录' : i.size + ' B'}</span></div>`).join('')
      + `<p class="block-desc" style="margin-top:8px;">共 ${present.length} 项。${escapeHtml(p.note)}</p>`;
  } catch (e) {
    list.innerHTML = '没能读取清除清单，请确认配置向导还在运行后重试。';
  }
}

async function doCleanup() {
  if (!window.confirm('确定清除本机保存的密钥、浏览器登录态和临时截图吗？\n\n仓库代码、git 历史和云账号里的资源不会改动。清除后需要重新运行配置向导并扫码登录。')) return;
  const out = document.getElementById('cleanup-result');
  try {
    const r = await (await fetch('/api/cleanup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true })
    })).json();
    out.textContent = r.success
      ? `已清除 ${r.removed.length} 项本机数据。${r.note}`
      : `${r.note}`;
    if (r.success) {
      document.getElementById('cleanup-panel').style.display = 'none';
      await refreshConfigState();
    }
  } catch (e) {
    out.textContent = '没能完成清除，请确认配置向导还在运行后重试。';
  }
}

// ─── 日志输出 ────────────────────────────────────────────────────────────────
function log(msg, type = 'info') {
  const area = document.getElementById('log-area');
  const div = document.createElement('div');
  div.className = 'log-line log-' + type;
  const time = new Date().toLocaleTimeString('zh-CN');
  div.textContent = `[${time}] ${msg}`;
  area.appendChild(div);
  area.scrollTop = area.scrollHeight;
}

// ─── 更新步骤状态 ────────────────────────────────────────────────────────────
function setStep(stepNum, status, detail) {
  const step = document.getElementById('step-' + stepNum);
  if (!step) return;
  step.className = 'progress-step ' + status;
  const statusEl = step.querySelector('.step-status');
  const labels = { pending: '等待中', active: '执行中...', done: '完成', error: '失败' };
  statusEl.textContent = detail || labels[status] || status;
}

// ─── 人工介入点：可视 + 提示 + 继续/取消 ──────────────────────────────────────
// 后端在不可逆写操作 / 验证码环节会 pauseForUser()，HTTP 请求保持长连接，
// 前端并行轮询 /api/wizard-state 把提示与浏览器画面显示出来。
let wizardPollTimer = null;
let liveViewPaused = false;
let currentActionType = '';
let lastActionPhase = '';

function toggleSafetyDetail(btn) {
  const d = document.getElementById('safety-detail');
  const show = d.style.display === 'none';
  d.style.display = show ? 'block' : 'none';
  btn.textContent = show ? '收起' : '详细说明';
}

function startWizardPoll() {
  // v1.4.0：轮询必须常驻且幂等。过去每次进入流程都先 stop 再 start，
  // 长连接结束（含等待超时）后 stopWizardPoll() 会把轮询彻底停掉，
  // 于是超时态的提示卡片永远显示不出来。现在只在没有计时器时创建。
  if (wizardPollTimer) return;
  wizardPollTimer = setInterval(async () => {
    try {
      const s = await (await fetch('/api/wizard-state')).json();
      const wasRestartRequested = lastRestartRequested;
      lastRestartRequested = !!s.restartRequested;
      renderUserAction(s.needUserAction, s);
      // 后端重新发起完成（restartRequested 被下一次 auto-config 清掉）时刷新状态卡
      if (s.phase === 'done' && lastStatePhase !== 'done') refreshConfigState();
      lastStatePhase = s.phase;
      // v1.4.1：挂后台超时后，自动判定器检测到用户已完成 → 后端置 restartRequested。
      // 前端自动重新发起（幂等：已有密钥/子用户会被复用，不重复创建），用户无需回来点按钮。
      // 只在「从未置位 → 置位」的边沿触发一次，避免循环重启。
      if (s.restartRequested && !wasRestartRequested && !autoRestartInFlight) {
        const p = currentPlatform || window._pendingPlatform;
        if (p) {
          autoRestartInFlight = true;
          log('检测到你已完成操作，正在自动继续（已有配置会被复用，不重复创建）', 'info');
          renderUserAction(null);
          try { await startAutoConfig(p); }
          finally { autoRestartInFlight = false; }
        }
      }
    } catch (_) {}
  }, 900);
}

function stopWizardPoll() {
  if (wizardPollTimer) { clearInterval(wizardPollTimer); wizardPollTimer = null; }
}

const UA_BADGES = {
  confirm: '需要你确认（不可逆操作）',
  mfa: '需要你输入验证码',
  save: '需要你保存密钥',
  manual: '需要你在浏览器中操作',
  login: '需要扫码登录',
};

function renderUserAction(a, state) {
  const panel = document.getElementById('user-action');
  if (!panel) return;
  const expired = !!(state && state.expired);
  const timeout = state && state.lastTimeout;

  if (!a) {
    if (panel.style.display !== 'none') {
      panel.style.display = 'none';
      lastActionPhase = '';
      if (!expired) log('已继续自动配置流程', 'info');
    }
    // 介入点已消失但流程曾超时：状态卡会解释，这里不谎报「已继续」
    return;
  }

  const isNew = a.phase !== lastActionPhase;
  lastActionPhase = a.phase || '';
  currentActionType = a.type || 'confirm';
  panel.style.display = 'block';
  panel.className = 'user-action ua-' + currentActionType;
  const badge = document.getElementById('ua-badge');
  badge.textContent = expired
    ? '上次等待已超时'
    : (UA_BADGES[currentActionType] || '需要你确认');
  document.getElementById('ua-phase').textContent = a.phase ? ('阶段：' + a.phase) : '';
  document.getElementById('ua-message').textContent = a.message || '';
  document.getElementById('ua-hint').textContent = a.hint || '';
  document.getElementById('ua-safety').textContent = a.safety || '';

  const continueBtn = document.getElementById('ua-continue');
  continueBtn.textContent = expired
    ? '我已完成，重新开始'
    : (currentActionType === 'confirm' ? '确认无误，提交' : '我已完成，继续');

  // v1.4.1：自动判定状态提示。告诉用户「完成即自动继续，不用回来点按钮」，
  // 以及判定器是否还在观察（挂后台一天后仍有效）。不展示任何判定内容明文。
  let autoEl = document.getElementById('ua-auto-check');
  if (!autoEl) {
    autoEl = document.createElement('p');
    autoEl.id = 'ua-auto-check';
    autoEl.className = 'ua-auto-check';
    const hintEl = document.getElementById('ua-hint');
    if (hintEl && hintEl.parentNode) hintEl.parentNode.insertBefore(autoEl, hintEl.nextSibling);
  }
  const ac = a.autoCheck;
  if (ac && ac.watching) {
    autoEl.style.display = 'block';
    autoEl.textContent = ac.lastError
      ? '自动检测暂时连不上页面，稍后会重试；你也可以直接点下方按钮继续。'
      : ((ac.lastCheckAt ? '自动检测中' : '自动检测准备中') + '：' + (ac.label || '完成即自动继续') + '。无需回来点按钮。');
  } else if (ac) {
    autoEl.style.display = 'block';
    autoEl.textContent = '自动检测已停止；请点下方按钮继续。';
  } else {
    autoEl.style.display = 'none';
    autoEl.textContent = '';
  }

  // 超时后明确告知「为什么停住 + 我该怎么做」，并给可点的重新开始按钮
  let noteEl = document.getElementById('ua-expired-note');
  if (!noteEl) {
    noteEl = document.createElement('p');
    noteEl.id = 'ua-expired-note';
    noteEl.className = 'ua-expired-note';
    const safety = document.getElementById('ua-safety');
    safety.parentNode.insertBefore(noteEl, safety);
  }
  noteEl.style.display = expired ? 'block' : 'none';
  noteEl.textContent = expired
    ? '你离开的时间超过了等待上限，这一步已经停住，但已经保存的配置没有丢失。点「我已完成，重新开始」再走一次即可，已有的密钥和子用户会被复用，不会重复创建。'
    : '';
  const restartBtn = document.getElementById('ua-restart');
  if (restartBtn) restartBtn.style.display = expired ? 'inline-block' : 'none';

  // 只有 confirm 阶段「取消」才真的什么都没创建；mfa/save 阶段子用户已提交，
  // 不能承诺撤销，必须如实说明，避免误导用户以为取消能回滚云账号改动。
  const cancelBtn = document.querySelector('.ua-buttons .btn-secondary');
  if (cancelBtn) {
    cancelBtn.textContent = currentActionType === 'confirm'
      ? '取消（不创建任何东西）'
      : '停止向导（云账号里的改动需你自行检查）';
  }

  // mfa 阶段默认用静态首帧且不自动刷新，避免把验证码摄入画面
  if (isNew) {
    liveViewPaused = !a.liveView;
    document.getElementById('ua-pause-btn').textContent = liveViewPaused ? '恢复画面' : '暂停画面';
  }
  const note = document.getElementById('ua-view-note');
  note.textContent = !a.liveView
    ? '验证码输入期间画面不自动刷新，请直接看浏览器窗口'
    : (liveViewPaused ? '画面已暂停' : '每 2 秒自动刷新');
  refreshLiveView();
  if (isNew) {
    log(expired ? '流程等待超时，配置已保留，可重新开始这一步' : ('需要你操作：' + (a.message || '')), 'warn');
  }
}

function refreshLiveView() {
  const img = document.getElementById('ua-screenshot');
  if (!img || document.getElementById('user-action').style.display === 'none') return;
  const still = currentActionType === 'mfa' && liveViewPaused;
  img.src = '/api/live-screenshot' + (still ? '?still=1&' : '?') + 't=' + Date.now();
}

function toggleLiveView() {
  liveViewPaused = !liveViewPaused;
  document.getElementById('ua-pause-btn').textContent = liveViewPaused ? '恢复画面' : '暂停画面';
  refreshLiveView();
}

// 实时画面 2s 刷新（仅非 mfa 且未暂停时）
setInterval(() => {
  if (currentActionType && currentActionType !== 'mfa' && !liveViewPaused) refreshLiveView();
}, 2000);

async function continueUserAction() {
  const btn = document.getElementById('ua-continue');
  const label = btn ? btn.textContent : '我已完成，继续';
  if (btn) { btn.disabled = true; btn.textContent = '处理中...'; }
  try {
    const r = await (await fetch('/api/continue', { method: 'POST' })).json();
    if (r.restarted) {
      log('正在重新开始这一步，已有的密钥和子用户会被复用', 'info');
      renderUserAction(null);
      const p = currentPlatform || window._pendingPlatform;
      if (p) startAutoConfig(p);
      else { await refreshConfigState(); log('请点下方对应的云平台按钮重新开始', 'warn'); }
    } else if (r.success) {
      renderUserAction(null);
    } else {
      // 后端已经把话说清楚了（发生了什么 + 为什么 + 怎么做），直接展示
      log(r.message || '这一步没能继续，请点「重新开始这一步」再试一次', 'warn');
      const rb = document.getElementById('ua-restart');
      if (rb) rb.style.display = 'inline-block';
      await refreshConfigState();
    }
  } catch (e) {
    log('没能连上配置向导，请确认它还在运行，然后点「重新开始这一步」', 'error');
    const rb = document.getElementById('ua-restart');
    if (rb) rb.style.display = 'inline-block';
  }
  if (btn) { btn.disabled = false; btn.textContent = label; }
}

async function cancelUserAction() {
  log('你停止了这一步；云账号里已经发生的改动需要你自行到控制台检查', 'warn');
  try { await fetch('/api/cancel', { method: 'POST' }); } catch (e) { log('没能通知向导停止，请直接关闭向导窗口', 'error'); }
  renderUserAction(null);
  await refreshConfigState();
}

/** 超时 / 流程结束后，用户主动重新开始当前平台（幂等，不重复创建） */
async function restartInterrupted() {
  log('重新开始配置，已保存的配置会保留', 'info');
  renderUserAction(null);
  const p = currentPlatform || window._pendingPlatform;
  if (p) startAutoConfig(p);
  else { await refreshConfigState(); log('请点下方对应的云平台按钮开始', 'info'); }
}

// ─── 启动全自动配置 ──────────────────────────────────────────────────────────
async function startAutoConfig(platform) {
  // v1.4.1：已配置的平台再点一次，不能「看起来能点、点完什么也没发生」。
  // 后端是幂等的（已有密钥默认保留、不重复创建），所以这里先讲清后果再询问：
  //   - 取消：什么都不做，现有配置完全不动
  //   - 继续：走一遍「复用/刷新」，已有密钥默认保留；确实要重新获取时才覆盖
  const already = configStatus && configStatus[platform] && configStatus[platform].configured;
  if (already) {
    const name = platform === 'aliyun' ? '阿里云' : '腾讯云';
    const masked = (configStatus[platform] && configStatus[platform].idMasked) || '';
    const ok = window.confirm(
      `${name}已经配置好了（${masked}）。\n\n` +
      `再点会重新走一遍自动配置：\n` +
      `· 默认「复用已保存的密钥」，不会重复创建子用户或新密钥；\n` +
      `· 只有在你手动确认要换新密钥时才会覆盖旧配置；\n` +
      `· 中途取消也不影响现有配置。\n\n` +
      `要继续吗？（想改某个参数，也可以直接在下方表单改完点「保存配置」，不必重跑）`
    );
    if (!ok) {
      log(`${name}已配置，保持现状未改动。想改参数可直接在下方表单修改后点「保存配置」。`, 'info');
      return;
    }
  }
  currentPlatform = platform;
  window._pendingPlatform = platform;
  // v1.4.0（D5）：配置另一个平台时，只重置「当前平台」的临时结果；
  // 已保存的另一平台配置绝不清空。configData 里的 aliyun/tencent 由
  // init() 从 .env 回填，这里不动它们，表单里已填的值就会一直保持。
  configData[platform + 'Servers'] = [];

  // 进度面板与配置预览并存：过去把预览整个隐藏，用户手填的内容看起来像被清掉了。
  document.getElementById('progress-panel').style.display = 'block';
  document.getElementById('done-panel').style.display = 'none';
  document.getElementById('login-wait').style.display = 'none';
  document.getElementById('fill-servers-panel').style.display = 'none';
  document.getElementById('cleanup-panel').style.display = 'none';

  // 禁用按钮
  document.getElementById('btn-aliyun').disabled = true;
  document.getElementById('btn-tencent').disabled = true;

  // 重置步骤
  for (let i = 1; i <= 5; i++) setStep(i, 'pending');

  // 状态四：再配置另一个平台
  if (configStatus) renderConfigState(configStatus, platform);

  const platformName = platform === 'aliyun' ? '阿里云' : '腾讯云';
  log(`开始 ${platformName} 全自动配置...`);

  setStep(1, 'active');
  log('正在打开云控制台...');

  // 并行轮询：后端在验证码/不可逆写操作前会暂停，前端需要显示提示与实时画面
  startWizardPoll();

  try {
    const api = platform === 'aliyun' ? '/api/auto-config-aliyun' : '/api/auto-config-tencent';
    const res = await fetch(api, { method: 'POST' });
    const data = await res.json();
    // 轮询常驻，由 /api/wizard-state 统一决定卡片显隐（含超时态）

    setStep(1, 'done');

    // 需要登录
    if (data.needLogin) {
      setStep(2, 'active', '等待扫码登录');
      log('浏览器已打开云控制台，需要扫码登录', 'warn');
      document.getElementById('login-wait').style.display = 'block';

      // 保存待处理的平台，等用户登录后继续
      window._pendingPlatform = platform;
      return;
    }

    // 浏览器没打开：顶部状态条会给出原因与下一步
    if (data.needDaemon) {
      log(data.error || '没能打开浏览器', 'error');
      log('可以点右上角「打开浏览器」重试；如果一直打不开，直接在下方手动填写配置也可以。', 'warn');
      setStep(1, 'error', '浏览器未就绪');
      try {
        const s = await (await fetch('/api/browser-status')).json();
        updateBrowserStatus(document.getElementById('browser-status'), s);
      } catch (_) {}
      document.getElementById('btn-aliyun').disabled = false;
      document.getElementById('btn-tencent').disabled = false;
      return;
    }

    // 成功
    processResult(data);

  } catch (e) {
    // 轮询常驻，由 /api/wizard-state 统一决定卡片显隐（含超时态）
    log('请求失败: ' + e.message, 'error');
    setStep(1, 'error');
    document.getElementById('btn-aliyun').disabled = false;
    document.getElementById('btn-tencent').disabled = false;
  }
}

// ─── 用户登录后继续 ──────────────────────────────────────────────────────────
async function checkLoginAndContinue() {
  const platform = window._pendingPlatform;
  if (!platform) return;

  document.getElementById('login-wait').style.display = 'none';
  log('检查登录状态...');

  try {
    const res = await fetch('/api/check-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform })
    });
    const data = await res.json();

    if (data.logged) {
      setStep(2, 'done');
      log('登录成功！继续自动配置...');

      // 重新调用全自动配置
      const api = platform === 'aliyun' ? '/api/auto-config-aliyun' : '/api/auto-config-tencent';
      log('正在读取服务器实例和 AccessKey...');
      setStep(3, 'active');
      startWizardPoll();

      const res2 = await fetch(api, { method: 'POST' });
      const data2 = await res2.json();
      // 轮询常驻，由 /api/wizard-state 统一决定卡片显隐（含超时态）

      if (data2.needLogin) {
        log('仍然需要登录，请确认已登录', 'warn');
        document.getElementById('login-wait').style.display = 'block';
        return;
      }

      processResult(data2);
    } else {
      log('仍未登录，请先在浏览器中完成登录', 'warn');
      document.getElementById('login-wait').style.display = 'block';
    }
  } catch (e) {
    log('检查登录失败: ' + e.message, 'error');
  }
}

// ─── 处理自动配置结果 ────────────────────────────────────────────────────────
function processResult(data) {
  if (data.success && data.alreadyConfigured) {
    // 幂等：.env 已有 AK，向导默认保留，不重复获取；不触碰表单（init 已回填现有值，避免误清空 Secret）
    log('检测到现有阿里云 AccessKey（' + (data.maskedId || '') + '），已保留现有配置，未重复获取', 'success');
    setStep(4, 'done', '已保留现有');
    if (data.akNote) log(data.akNote, 'warn');
    setStep(5, 'done');
    document.getElementById('btn-aliyun').disabled = false;
    document.getElementById('btn-tencent').disabled = false;
    refreshConfigState();
    return;
  }

  if (data.success) {
    log('自动配置流程完成！', 'success');

    // SSH 服务器
    if (data.sshServers && data.sshServers.length > 0) {
      setStep(3, 'done', `${data.sshServers.length} 台服务器`);
      // 分类统计 ECS / SWAS
      const ecsCount = data.sshServers.filter(s => s.type === 'ecs').length;
      const swasCount = data.sshServers.filter(s => s.type === 'swas').length;
      const otherCount = data.sshServers.length - ecsCount - swasCount;
      let summary = `发现 ${data.sshServers.length} 台服务器实例`;
      if (ecsCount > 0) summary += ` (ECS: ${ecsCount}`;
      if (swasCount > 0) summary += `${ecsCount > 0 ? ', ' : '('}SWAS: ${swasCount}`;
      if (ecsCount > 0 || swasCount > 0) summary += ')';
      log(summary, 'success');
      data.sshServers.forEach(s => {
        const tag = s.type === 'swas' ? '[SWAS]' : s.type === 'ecs' ? '[ECS]' : '';
        log(`  - ${tag} ${s.name}: ${s.host}`);
      });
    } else {
      setStep(3, 'error', '未找到实例');
      log('未能自动读取服务器实例，可手动添加或重新获取', 'warn');
      if (data.ecsDebug && data.ecsDebug.bodyPreview) {
        log('页面内容预览: ' + data.ecsDebug.bodyPreview.substring(0, 200), 'info');
      }
    }

    // AK：D13 —— 新密钥只进内存 pendingCredentials，页面只显示完整掩码。
    // 绝不写进 input.value，日志也不再打印前 8 位。
    if (data.platform === 'aliyun' && data.aliyun) {
      setStep(4, data.aliyun.accessKeyId ? 'done' : 'error');
      if (data.aliyun.accessKeyId) {
        pendingCredentials.aliyun = {
          accessKeyId: data.aliyun.accessKeyId,
          accessKeySecret: data.aliyun.accessKeySecret || '',
          region: data.aliyun.region || 'cn-hangzhou'
        };
        applySecretHint('aliyun', { accessKeyId: maskId(data.aliyun.accessKeyId), configured: true });
        log(`已获取阿里云 AccessKey ${maskId(data.aliyun.accessKeyId)}；不在页面上显示，保存后写入本机`, 'success');
      } else {
        log('未能自动获取阿里云 AK，请手动填写或重新获取', 'warn');
      }
      const note = (data.ramReason ? data.ramReason + '；' : '') + (data.akNote || '');
      if (note) log(note, 'warn');
    } else if (data.platform === 'tencent' && data.tencent) {
      setStep(4, data.tencent.secretId ? 'done' : 'error');
      if (data.tencent.secretId) {
        pendingCredentials.tencent = {
          secretId: data.tencent.secretId,
          secretKey: data.tencent.secretKey || '',
          region: data.tencent.region || 'ap-guangzhou'
        };
        applySecretHint('tencent', { secretId: maskId(data.tencent.secretId), configured: true });
        log(`已获取腾讯云 SecretId ${maskId(data.tencent.secretId)}；不在页面上显示，保存后写入本机`, 'success');
      } else {
        log('未能自动获取腾讯云密钥，请手动填写或重新获取', 'warn');
      }
      if (data.akNote) log(data.akNote, 'warn');
    }

    setStep(5, 'done');
    log('配置已自动填写，所有字段均可手动修改', 'success');

    // 保存数据，并把「本次自动获取到的值」显式写进输入框。
    // fill-if-empty 只保护 init() 回填的既有值；这里必须覆盖，否则
    // 「重新获取密钥」拿到新 AK 后界面仍显示旧值。
    if (data.platform === 'aliyun') {
      configData.aliyunServers = data.sshServers || [];
      if (data.aliyun && data.aliyun.accessKeyId) {
        // 只把脱敏形态写进 configData 供提示用；真实值已在 pendingCredentials
        configData.aliyun = {
          accessKeyId: maskId(data.aliyun.accessKeyId),
          accessKeySecret: data.aliyun.accessKeySecret ? '********' : '',
          region: data.aliyun.region || 'cn-hangzhou',
          configured: true, masked: true
        };
        if (data.aliyun.region) document.getElementById('aliyun-region').value = data.aliyun.region;
      }
    } else {
      configData.tencentServers = data.sshServers || [];
      if (data.tencent && data.tencent.secretId) {
        configData.tencent = {
          secretId: maskId(data.tencent.secretId),
          secretKey: data.tencent.secretKey ? '********' : '',
          region: data.tencent.region || 'ap-guangzhou',
          configured: true, masked: true
        };
        if (data.tencent.region) document.getElementById('tencent-region').value = data.tencent.region;
      }
    }

    // 显示配置预览（服务器行追加去重，不清空用户手填的行）
    showConfigPreview();

  } else if (data.needManual) {
    log('部分信息需要手动获取: ' + (data.message || ''), 'warn');
    if (data.bodyPreview) log('页面内容预览: ' + data.bodyPreview.substring(0, 200), 'info');
    setStep(4, 'error', '需手动操作');

    // 仍然显示配置预览，让用户手动补充
    if (data.platform === 'aliyun') {
      configData.aliyunServers = data.sshServers || [];
      if (data.aliyun && data.aliyun.accessKeyId) {
        configData.aliyun = {
          accessKeyId: maskId(data.aliyun.accessKeyId),
          accessKeySecret: data.aliyun.accessKeySecret ? '********' : '',
          region: data.aliyun.region || 'cn-hangzhou',
          configured: true, masked: true
        };
        pendingCredentials.aliyun = data.aliyun;
      }
    } else {
      configData.tencentServers = data.sshServers || [];
      if (data.tencent && data.tencent.secretId) {
        configData.tencent = {
          secretId: maskId(data.tencent.secretId),
          secretKey: data.tencent.secretKey ? '********' : '',
          region: data.tencent.region || 'ap-guangzhou',
          configured: true, masked: true
        };
        pendingCredentials.tencent = data.tencent;
      }
    }
    showConfigPreview();
  } else {
    log('配置失败: ' + (data.error || '未知错误'), 'error');
    if (data.stack) log('调用栈: ' + data.stack.substring(0, 300), 'error');
    if (data.needDaemon) {
      log('浏览器没打开，自动获取用不了；手动填写同样有效。', 'warn');
    }
    setStep(1, 'error', '失败');
  }

  // 重新启用按钮
  document.getElementById('btn-aliyun').disabled = false;
  document.getElementById('btn-tencent').disabled = false;
  refreshConfigState();
}

// ─── 显示配置预览 ────────────────────────────────────────────────────────────
function showConfigPreview() {
  document.getElementById('config-preview').style.display = 'block';
  // 服务器列表：追加去重（不清空，保留 init 回填的手动行）
  const allServers = [...configData.aliyunServers, ...configData.tencentServers];
  const existingNames = new Set(Array.from(document.querySelectorAll('.server-item .s-name')).map(i => i.value));
  allServers.forEach(s => {
    if (s.name && !existingNames.has(s.name)) {
      addServerRowToList(s, document.querySelectorAll('.server-item').length);
      existingNames.add(s.name);
    }
  });
  const items = document.querySelectorAll('.server-item');
  document.getElementById('server-count').textContent = items.length;
  document.getElementById('server-empty-hint').style.display = items.length === 0 ? 'block' : 'none';

  // 云 AK 块始终可见：用户可能完全不走自动获取，只想手填。
  // D13：绝不把密钥（明文或掩码）写进 value —— 页面只显示 placeholder 提示。
  // 历史 D1 的「已配置用户一保存就丢密钥」也因此彻底消失：
  // 输入框恒空 → 后端按「留空即保留」处理，不会覆盖 .env。
  document.getElementById('aliyun-config').style.display = 'block';
  if (configData.aliyun) {
    if (configData.aliyun.region) document.getElementById('aliyun-region').value = configData.aliyun.region;
    applySecretHint('aliyun', configData.aliyun);
  }

  document.getElementById('tencent-config').style.display = 'block';
  if (configData.tencent) {
    if (configData.tencent.region) document.getElementById('tencent-region').value = configData.tencent.region;
    applySecretHint('tencent', configData.tencent);
  }

  // 检查是否有缺失项：以「输入框现在实际的值」为准，不再看初始 configData
  let hasMissing = allServers.length === 0;
  const akVal = document.getElementById('aliyun-ak').value.trim();
  const skVal = document.getElementById('aliyun-sk').value.trim();
  const tidVal = document.getElementById('tencent-id').value.trim();
  const tkeyVal = document.getElementById('tencent-key').value.trim();
  if (akVal && !skVal) hasMissing = true;
  if (tidVal && !tkeyVal) hasMissing = true;
  document.getElementById('manual-hint').style.display = hasMissing ? 'block' : 'none';
}

// ─── 添加服务器行到列表 ──────────────────────────────────────────────────────
function addServerRowToList(server, index) {
  const listEl = document.getElementById('server-list');
  const div = document.createElement('div');
  div.className = 'server-item';
  div.dataset.index = index;
  const auth = server.authMethod || (server.password ? 'password' : 'privateKey');
  // D13：私钥/密码/口令若拿到的是脱敏占位，绝不写进 value（否则 DOM 里又是明文），
  // 只给 placeholder 提示「已保存，留空即保留」。后端会按 name+host 取回真实值。
  const secretField = (v, label) => {
    const s = String(v == null ? '' : v);
    if (!s) return { value: '', ph: label };
    if (/\*{4,}/.test(s)) return { value: '', ph: label + '（已保存，留空即保留）' };
    return { value: escapeHtml(s), ph: label };
  };
  const keyF = secretField(server.privateKey, '私钥路径（如 C:/Users/me/.ssh/id_rsa）');
  const pwdF = secretField(server.password, '登录密码');
  const ppF = secretField(server.passphrase, '密钥口令');
  // 三行结构，避免字段挤在一起换行错位：
  //   ① 名称/地址/用户/端口/认证方式 + 删除
  //   ② 凭据（私钥路径 + 口令  或  登录密码）—— 按认证方式只显示其中一组
  //   ③ 状态徽章 + 保存提示
  div.innerHTML = `
    <div class="s-row-main">
      <input type="text" value="${escapeHtml(server.name || '')}" placeholder="名称" class="s-name" oninput="touchServerRow(this)">
      <input type="text" value="${escapeHtml(server.host || '')}" placeholder="IP/主机" class="s-host" oninput="touchServerRow(this)">
      <input type="text" value="${escapeHtml(server.username || 'root')}" placeholder="用户" class="s-user" oninput="touchServerRow(this)">
      <input type="text" value="${server.port || 22}" placeholder="端口" class="s-port" oninput="touchServerRow(this)">
      <select class="s-auth" onchange="onAuthChange(this);touchServerRow(this)">
        <option value="privateKey" ${auth === 'privateKey' ? 'selected' : ''}>密钥</option>
        <option value="password" ${auth === 'password' ? 'selected' : ''}>密码</option>
      </select>
      <button class="btn-sm btn-remove" onclick="removeServerRow(this)">删除</button>
    </div>
    <div class="s-row-cred">
      <input type="text" value="${keyF.value}" placeholder="${keyF.ph}" class="s-key" oninput="touchServerRow(this)">
      <input type="password" value="${ppF.value}" placeholder="${ppF.ph}" class="s-pp" oninput="touchServerRow(this)">
      <input type="password" value="${pwdF.value}" placeholder="${pwdF.ph}" class="s-pwd" oninput="touchServerRow(this)">
    </div>
    <div class="s-row-hint">
      <span class="s-row-state"></span>
      <span class="s-row-tip"></span>
    </div>
  `;
  listEl.appendChild(div);
  applyServerAuthVisibility(div, auth);
  // 先按「已保存」渲染；真正的凭据状态由 renderConfigState() 在拿到 config-status 后
  // 统一刷新（init 里行渲染早于 refreshConfigState，此处读不到状态）。
  markServerRowState(div, 'saved');
}

/**
 * 用 config-status 的 servers.details 校准每一行的状态徽章。
 * 「有记录」≠「有可用凭据」：私钥文件不存在又没密码时必须是「缺凭据」，
 * 否则用户会以为配好了、实际 server_exec 直接失败。
 */
function syncServerRowStates(status) {
  const details = status && status.servers && Array.isArray(status.servers.details)
    ? status.servers.details : null;
  if (!details) return;
  document.querySelectorAll('.server-item').forEach(item => {
    const host = (item.querySelector('.s-host') || {}).value || '';
    const d = details.find(x => x && x.host === host);
    if (!d) return;
    const tip = item.querySelector('.s-row-tip');
    const base = (tip && tip.dataset.base) || '';
    if (d.hasCredential === false) {
      markServerRowState(item, 'nokeys');
      // 只在干净 base 上追加一次，避免反复同步时叠加成「缺凭据…（当前缺凭据…）」两遍
      if (tip && base) tip.textContent = base + '（当前缺凭据：填好私钥路径或密码后保存）';
    } else {
      markServerRowState(item, 'saved');
      if (tip && base) tip.textContent = base;
    }
  });
}

/**
 * 按认证方式显隐字段：选「密钥」时用不到登录密码，选「密码」时用不到私钥/口令。
 * 之前三个字段全常显，用户不知道该填哪个；密码还会被误当私钥提交。
 */
function applyServerAuthVisibility(item, auth) {
  if (!item) return;
  const isPwd = auth === 'password';
  const key = item.querySelector('.s-key');
  const pwd = item.querySelector('.s-pwd');
  const pp = item.querySelector('.s-pp');
  if (key) key.style.display = isPwd ? 'none' : '';
  if (pp) pp.style.display = isPwd ? 'none' : '';
  if (pwd) pwd.style.display = isPwd ? '' : 'none';
  const cred = item.querySelector('.s-row-cred');
  if (cred) {
    cred.style.display = '';
    // 密码模式只有「登录密码」一个字段，让它占满整行；密钥模式是「私钥路径 + 口令」两列
    cred.style.gridTemplateColumns = isPwd ? '1fr' : '1fr 160px';
  }
  const tip = item.querySelector('.s-row-tip');
  if (tip) {
    // base 只存「这一行为什么这么填」的干净说明；缺凭据后缀由 syncServerRowStates 追加，二者互不污染
    tip.dataset.base = isPwd
      ? '密码登录：填「登录密码」后点底部「保存配置」才会写入本机 .env'
      : '密钥登录：私钥路径指本机文件（如 C:/Users/你/.ssh/id_rsa），填完点底部「保存配置」生效';
    tip.textContent = tip.dataset.base;
  }
}

/** 行状态：saved=与 .env 一致；dirty=有未保存修改 */
function markServerRowState(item, state) {
  if (!item) return;
  const el = item.querySelector('.s-row-state');
  if (!el) return;
  if (state === 'dirty') {
    el.textContent = '未保存';
    el.className = 's-row-state s-dirty';
  } else if (state === 'nokeys') {
    el.textContent = '缺凭据';
    el.className = 's-row-state s-warn';
  } else {
    el.textContent = '已保存';
    el.className = 's-row-state s-saved';
  }
}

/** 任何输入变化都把该行标记为未保存，提醒用户点底部按钮 */
function touchServerRow(el) {
  const item = el && el.closest ? el.closest('.server-item') : null;
  if (item) markServerRowState(item, 'dirty');
  updateServerFromDOM();
}

// 切换认证方式：直接显隐无关字段，而不是只改边框色（只改颜色照样会填错）
function onAuthChange(sel) {
  const item = sel.closest('.server-item');
  if (!item) return;
  applyServerAuthVisibility(item, sel.value);
}

// ─── 手动添加服务器行 ────────────────────────────────────────────────────────
function addServerRow() {
  const listEl = document.getElementById('server-list');
  const newIndex = listEl.children.length;
  addServerRowToList({ name: '', host: '', username: 'root', port: 22, privateKey: '', password: '', passphrase: '' }, newIndex);

  // 更新计数
  document.getElementById('server-count').textContent = listEl.children.length;
  document.getElementById('server-empty-hint').style.display = 'none';

  // 聚焦到新行的名称输入框
  const newInputs = listEl.children[newIndex].querySelectorAll('input');
  if (newInputs[0]) newInputs[0].focus();
}

// ─── 删除服务器行 ────────────────────────────────────────────────────────────
function removeServerRow(btn) {
  const row = btn.parentElement;
  row.remove();

  // 重新索引
  const listEl = document.getElementById('server-list');
  const count = listEl.children.length;
  document.getElementById('server-count').textContent = count;
  document.getElementById('server-empty-hint').style.display = count === 0 ? 'block' : 'none';

  updateServerFromDOM();
}

// ─── 从 DOM 更新服务器数据 ───────────────────────────────────────────────────
function collectServersFromDOM() {
  const items = document.querySelectorAll('.server-item');
  const allServers = [];
  items.forEach(item => {
    const authMethod = item.querySelector('.s-auth').value;
    const server = {
      name: item.querySelector('.s-name').value,
      host: item.querySelector('.s-host').value,
      username: item.querySelector('.s-user').value || 'root',
      port: parseInt(item.querySelector('.s-port').value, 10) || 22,
      authMethod,
    };
    // ssh.ts 是「有 privateKey 就优先读私钥」，所以密码认证时绝不能带上
    // 一个指向不存在文件的默认私钥路径，否则 readFileSync 直接抛错。
    if (authMethod === 'password') {
      server.password = item.querySelector('.s-pwd').value || '';
    } else {
      server.privateKey = item.querySelector('.s-key').value || '';
      const passphrase = item.querySelector('.s-pp').value || '';
      if (passphrase) server.passphrase = passphrase;
    }
    allServers.push(server);
  });
  return allServers;
}

function updateServerFromDOM() {
  const allServers = collectServersFromDOM();

  // 更新计数
  document.getElementById('server-count').textContent = allServers.length;
  document.getElementById('server-empty-hint').style.display = allServers.length === 0 ? 'block' : 'none';

  // 检查是否有缺失项。D13 后输入框恒空，不能再看 value 判断「是否已配置」，
  // 改看本机是否已保存（configStatus）+ 本次内存里是否刚拿到新密钥。
  let hasMissing = allServers.length === 0;
  const aliReady = !!pendingCredentials.aliyun || !!(configStatus && configStatus.aliyun && configStatus.aliyun.configured);
  const tenReady = !!pendingCredentials.tencent || !!(configStatus && configStatus.tencent && configStatus.tencent.configured);
  if (document.getElementById('aliyun-config').style.display !== 'none' && !aliReady) hasMissing = true;
  if (document.getElementById('tencent-config').style.display !== 'none' && !tenReady) hasMissing = true;
  document.getElementById('manual-hint').style.display = hasMissing ? 'block' : 'none';
}

// ─── 数据库组（可选，纯手填）────────────────────────────────────────────────
function addDbRow() {
  const listEl = document.getElementById('db-list');
  addDbRowToList({ name: '', host: '127.0.0.1', port: 3306, user: 'root', password: '', database: '', sshServer: '' }, listEl.children.length);
  // 计数与空态交给 updateDbFromDOM 统一维护（addDbRowToList 末尾已调用）
}

function addDbRowToList(db, index) {
  const listEl = document.getElementById('db-list');
  const div = document.createElement('div');
  div.className = 'db-item';
  div.dataset.index = index;
  const serverOpts = collectServerNames();
  const optsHtml = ['<option value="">（无/直连）</option>']
    .concat(serverOpts.map(n => `<option value="${n}" ${db.sshServer === n ? 'selected' : ''}>${n}</option>`))
    .join('');
  div.innerHTML = `
    <input type="text" value="${db.name || ''}" placeholder="库名" class="d-name" oninput="updateDbFromDOM()">
    <input type="text" value="${db.host || ''}" placeholder="主机" class="d-host" oninput="updateDbFromDOM()">
    <input type="text" value="${db.port || 3306}" placeholder="端口" class="d-port" style="width:48px" oninput="updateDbFromDOM()">
    <input type="text" value="${db.user || ''}" placeholder="用户" class="d-user" style="width:64px" oninput="updateDbFromDOM()">
    <input type="password" value="${/\*{4,}/.test(String(db.password || '')) ? '' : escapeHtml(db.password || '')}" placeholder="${db.password && /\*{4,}/.test(String(db.password)) ? '密码（已保存，留空即保留）' : '密码'}" class="d-pwd" style="width:96px" oninput="updateDbFromDOM()">
    <input type="text" value="${db.database || ''}" placeholder="库(可选)" class="d-db" style="width:80px" oninput="updateDbFromDOM()">
    <select class="d-ssh" onchange="updateDbFromDOM()">${optsHtml}</select>
    <button class="btn-sm btn-remove" onclick="removeDbRow(this)">删除</button>
  `;
  listEl.appendChild(div);
  // D25：统一在这里刷新计数徽章与空态，覆盖「首屏回填」「revision 局部刷新」「手动添加」三条路径。
  // 之前只 add 行不刷新，导致明明有数据库却显示「数据库（可选） 0」。
  updateDbFromDOM();
}

function collectServerNames() {
  return Array.from(document.querySelectorAll('.server-item .s-name')).map(i => i.value).filter(Boolean);
}

function removeDbRow(btn) {
  btn.parentElement.remove();
  updateDbFromDOM();
}

function updateDbFromDOM() {
  const items = document.querySelectorAll('.db-item');
  document.getElementById('db-count').textContent = items.length;
  document.getElementById('db-empty-hint').style.display = items.length > 0 ? 'none' : 'block';
}

function collectDatabases() {
  const items = document.querySelectorAll('.db-item');
  const arr = [];
  items.forEach(it => {
    const name = it.querySelector('.d-name').value.trim();
    const host = it.querySelector('.d-host').value.trim();
    if (!name && !host) return;
    arr.push({
      name: name || 'db',
      host: host || '127.0.0.1',
      port: parseInt(it.querySelector('.d-port').value, 10) || 3306,
      user: it.querySelector('.d-user').value || 'root',
      password: it.querySelector('.d-pwd').value || '',
      database: it.querySelector('.d-db').value || '',
      sshServer: it.querySelector('.d-ssh').value || ''
    });
  });
  return arr;
}

// ─── 重新获取 AK ─────────────────────────────────────────────────────────────
async function retryGetAK(platform) {
  log(`正在重新获取 ${platform === 'aliyun' ? '阿里云' : '腾讯云'} 密钥...`, 'warn');

  const api = platform === 'aliyun' ? '/api/retry-ak-aliyun' : '/api/retry-ak-tencent';
  startWizardPoll();
  try {
    const res = await fetch(api, { method: 'POST' });
    const data = await res.json();
    // 轮询常驻，由 /api/wizard-state 统一决定卡片显隐（含超时态）

    if (data.success) {
      log('重新获取成功！', 'success');
      // D13：同样只进内存 + 掩码提示，不写 value
      if (platform === 'aliyun' && data.aliyun && data.aliyun.accessKeyId) {
        pendingCredentials.aliyun = data.aliyun;
        configData.aliyun = {
          accessKeyId: maskId(data.aliyun.accessKeyId),
          accessKeySecret: data.aliyun.accessKeySecret ? '********' : '',
          region: data.aliyun.region || 'cn-hangzhou',
          configured: true, masked: true
        };
        applySecretHint('aliyun', configData.aliyun);
        setStep(4, 'done');
      } else if (platform === 'tencent' && data.tencent && data.tencent.secretId) {
        pendingCredentials.tencent = data.tencent;
        configData.tencent = {
          secretId: maskId(data.tencent.secretId),
          secretKey: data.tencent.secretKey ? '********' : '',
          region: data.tencent.region || 'ap-guangzhou',
          configured: true, masked: true
        };
        applySecretHint('tencent', configData.tencent);
        setStep(4, 'done');
      } else {
        setStep(4, 'error');
      }
    } else {
      log('重新获取失败: ' + (data.error || data.message || ''), 'error');
      if (data.bodyPreview) log('页面内容: ' + data.bodyPreview.substring(0, 200), 'info');
    }
  } catch (e) {
    // 轮询常驻，由 /api/wizard-state 统一决定卡片显隐（含超时态）
    log('请求失败: ' + e.message, 'error');
  }
}

// ─── 保存配置（全字段：SSH/数据库/云平台/部署）──────────────────────────────
async function generateConfig() {
  log('正在保存配置...');

  const allServers = collectServersFromDOM().filter(s => s.host.trim());
  const databases = collectDatabases();

  // D13：优先级 = 用户手输 > 自动获取的新密钥（内存）> 什么都不传（后端保留原值）。
  // 页面上的输入框永远是空的，所以不存在「把掩码提交回去」的可能；
  // 后端还有第二道 isMaskedValue 护栏兜底。
  const aliyunAK = document.getElementById('aliyun-ak').value.trim();
  const aliyunSK = document.getElementById('aliyun-sk').value.trim();
  let aliyun = null;
  if (aliyunAK) {
    aliyun = {
      accessKeyId: aliyunAK,
      accessKeySecret: aliyunSK,
      region: document.getElementById('aliyun-region').value
    };
  } else if (pendingCredentials.aliyun) {
    aliyun = { ...pendingCredentials.aliyun };
  }

  const tencentId = document.getElementById('tencent-id').value.trim();
  const tencentKey = document.getElementById('tencent-key').value.trim();
  let tencent = null;
  if (tencentId) {
    tencent = {
      secretId: tencentId,
      secretKey: tencentKey,
      region: document.getElementById('tencent-region').value
    };
  } else if (pendingCredentials.tencent) {
    tencent = { ...pendingCredentials.tencent };
  }

  const deploy = {
    method: document.getElementById('deploy-method').value || 'git-pull',
    buildCommand: document.getElementById('deploy-build').value || 'npm install && npm run build',
    restartCommand: document.getElementById('deploy-restart').value || 'pm2 restart app'
  };

  if (allServers.length === 0) {
    log('请至少添加一台 SSH 服务器（名称与 IP 必填）', 'error');
    return;
  }

  const payload = { sshServers: allServers, databases, aliyun, tencent, deploy };

  try {
    const res = await fetch('/api/save-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();

    if (data.success) {
      log('配置已保存！', 'success');
      if (data.preserved && data.preserved.length) {
        const names = data.preserved.map(p => p === 'aliyun' ? '阿里云' : '腾讯云').join('、');
        log(`${names} 的输入框是空的，已按「保留现有密钥」处理，本机保存的密钥没有被删除`, 'info');
      }
      // 已落盘：清掉内存里的新密钥与输入框残留，页面回到「只显示脱敏提示」
      pendingCredentials.aliyun = null;
      pendingCredentials.tencent = null;
      ['aliyun-ak', 'aliyun-sk', 'tencent-id', 'tencent-key'].forEach(id => {
        const el = document.getElementById(id);
        if (el) { el.value = ''; delete el.dataset.dirty; }
      });

      document.getElementById('config-preview').style.display = 'none';
      document.getElementById('done-panel').style.display = 'block';
      document.getElementById('env-path').textContent = data.path;
      await refreshConfigState();
      // 保存刚写过 .env，把版本基线对齐，避免局域刷新把自己的保存再当成外部变更
      if (configStatus && configStatus.revision) lastConfigRevision = configStatus.revision;
      if (configStatus && configStatus.aliyun) {
        applySecretHint('aliyun', { accessKeyId: configStatus.aliyun.idMasked, configured: configStatus.aliyun.configured });
      }
      if (configStatus && configStatus.tencent) {
        applySecretHint('tencent', { secretId: configStatus.tencent.idMasked, configured: configStatus.tencent.configured });
      }
    } else {
      log('没能保存配置：' + (data.error || '请检查填写内容后重试'), 'error');
    }
  } catch (e) {
    log('请求失败: ' + e.message, 'error');
  }
}
