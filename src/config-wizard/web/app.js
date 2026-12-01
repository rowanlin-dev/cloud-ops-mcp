// CloudOps MCP 全自动配置向导 - 前端逻辑

let currentPlatform = '';
let configData = {
  aliyunServers: [],
  tencentServers: [],
  aliyun: null,
  tencent: null,
  databases: [],
  deploy: { method: 'git-pull', buildCommand: 'npm install && npm run build', restartCommand: 'pm2 restart app' }
};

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

  // 回填已保存配置（get-config），让手动修改模式开箱即用
  try {
    const r2 = await fetch('/api/get-config');
    const cfg = await r2.json();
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
      document.getElementById('aliyun-ak').value = cfg.aliyun.accessKeyId || '';
      document.getElementById('aliyun-sk').value = cfg.aliyun.accessKeySecret || '';
      document.getElementById('aliyun-region').value = cfg.aliyun.region || 'cn-hangzhou';
    }
    if (cfg.tencent) {
      document.getElementById('tencent-config').style.display = 'block';
      document.getElementById('tencent-id').value = cfg.tencent.secretId || '';
      document.getElementById('tencent-key').value = cfg.tencent.secretKey || '';
      document.getElementById('tencent-region').value = cfg.tencent.region || 'ap-guangzhou';
    }
    if (cfg.deploy) {
      document.getElementById('deploy-method').value = cfg.deploy.method || 'git-pull';
      document.getElementById('deploy-build').value = cfg.deploy.buildCommand || '';
      document.getElementById('deploy-restart').value = cfg.deploy.restartCommand || '';
    }
    log('已载入已保存的配置，可直接修改后点击「保存配置」', 'info');
  } catch (e) { /* .env 可能不存在，忽略 */ }
})();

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

// ─── 启动全自动配置 ──────────────────────────────────────────────────────────
async function startAutoConfig(platform) {
  currentPlatform = platform;
  // 仅重置当前平台的数据，保留另一平台已配置的内容（修复：先配阿里云再配腾讯云会互相覆盖）
  configData[platform + 'Servers'] = [];
  configData[platform] = null;

  // 显示进度面板
  document.getElementById('progress-panel').style.display = 'block';
  document.getElementById('config-preview').style.display = 'none';
  document.getElementById('done-panel').style.display = 'none';
  document.getElementById('login-wait').style.display = 'none';

  // 禁用按钮
  document.getElementById('btn-aliyun').disabled = true;
  document.getElementById('btn-tencent').disabled = true;

  // 重置步骤
  for (let i = 1; i <= 5; i++) setStep(i, 'pending');

  const platformName = platform === 'aliyun' ? '阿里云' : '腾讯云';
  log(`开始 ${platformName} 全自动配置...`);

  setStep(1, 'active');
  log('正在打开云控制台...');

  try {
    const api = platform === 'aliyun' ? '/api/auto-config-aliyun' : '/api/auto-config-tencent';
    const res = await fetch(api, { method: 'POST' });
    const data = await res.json();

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

      const res2 = await fetch(api, { method: 'POST' });
      const data2 = await res2.json();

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

    // AK
    if (data.platform === 'aliyun' && data.aliyun) {
      setStep(4, data.aliyun.accessKeyId ? 'done' : 'error');
      if (data.aliyun.accessKeyId) {
        log(`获取阿里云 AK: ${data.aliyun.accessKeyId.substring(0, 8)}...`, 'success');
      } else {
        log('未能自动获取阿里云 AK，请手动填写或重新获取', 'warn');
      }
      const note = (data.ramReason ? data.ramReason + '；' : '') + (data.akNote || '');
      if (note) log(note, 'warn');
    } else if (data.platform === 'tencent' && data.tencent) {
      setStep(4, data.tencent.secretId ? 'done' : 'error');
      if (data.tencent.secretId) {
        log(`获取腾讯云 SecretId: ${data.tencent.secretId.substring(0, 8)}...`, 'success');
      } else {
        log('未能自动获取腾讯云密钥，请手动填写或重新获取', 'warn');
      }
      if (data.akNote) log(data.akNote, 'warn');
    }

    setStep(5, 'done');
    log('配置已自动填写，所有字段均可手动修改', 'success');

    // 保存数据
    if (data.platform === 'aliyun') {
      configData.aliyunServers = data.sshServers || [];
      configData.aliyun = data.aliyun;
    } else {
      configData.tencentServers = data.sshServers || [];
      configData.tencent = data.tencent;
    }

    // 显示配置预览
    showConfigPreview();

  } else if (data.needManual) {
    log('部分信息需要手动获取: ' + (data.message || ''), 'warn');
    if (data.bodyPreview) log('页面内容预览: ' + data.bodyPreview.substring(0, 200), 'info');
    setStep(4, 'error', '需手动操作');

    // 仍然显示配置预览，让用户手动补充
    if (data.platform === 'aliyun') {
      configData.aliyunServers = data.sshServers || [];
      configData.aliyun = data.aliyun || { accessKeyId: '', accessKeySecret: '', region: 'cn-hangzhou' };
    } else {
      configData.tencentServers = data.sshServers || [];
      configData.tencent = data.tencent || { secretId: '', secretKey: '', region: 'ap-guangzhou' };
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

  // 阿里云
  if (configData.aliyun) {
    document.getElementById('aliyun-config').style.display = 'block';
    document.getElementById('aliyun-ak').value = configData.aliyun.accessKeyId || '';
    document.getElementById('aliyun-sk').value = configData.aliyun.accessKeySecret || '';
    document.getElementById('aliyun-region').value = configData.aliyun.region || 'cn-hangzhou';
  }

  // 腾讯云
  if (configData.tencent) {
    document.getElementById('tencent-config').style.display = 'block';
    document.getElementById('tencent-id').value = configData.tencent.secretId || '';
    document.getElementById('tencent-key').value = configData.tencent.secretKey || '';
    document.getElementById('tencent-region').value = configData.tencent.region || 'ap-guangzhou';
  }

  // 检查是否有缺失项
  let hasMissing = false;
  if (configData.aliyun && !configData.aliyun.accessKeyId) hasMissing = true;
  if (configData.aliyun && !configData.aliyun.accessKeySecret) hasMissing = true;
  if (configData.tencent && !configData.tencent.secretId) hasMissing = true;
  if (configData.tencent && !configData.tencent.secretKey) hasMissing = true;
  if (allServers.length === 0) hasMissing = true;
  document.getElementById('manual-hint').style.display = hasMissing ? 'block' : 'none';
}

// ─── 添加服务器行到列表 ──────────────────────────────────────────────────────
function addServerRowToList(server, index) {
  const listEl = document.getElementById('server-list');
  const div = document.createElement('div');
  div.className = 'server-item';
  div.dataset.index = index;
  const auth = server.authMethod || (server.password ? 'password' : 'privateKey');
  div.innerHTML = `
    <input type="text" value="${server.name || ''}" placeholder="名称" class="s-name" oninput="updateServerFromDOM()">
    <input type="text" value="${server.host || ''}" placeholder="IP/主机" class="s-host" oninput="updateServerFromDOM()">
    <input type="text" value="${server.username || 'root'}" placeholder="用户" class="s-user" style="width:64px" oninput="updateServerFromDOM()">
    <input type="text" value="${server.port || 22}" placeholder="端口" class="s-port" style="width:48px" oninput="updateServerFromDOM()">
    <select class="s-auth" onchange="onAuthChange(this);updateServerFromDOM()">
      <option value="privateKey" ${auth === 'privateKey' ? 'selected' : ''}>密钥</option>
      <option value="password" ${auth === 'password' ? 'selected' : ''}>密码</option>
    </select>
    <input type="text" value="${server.privateKey || '~/.ssh/id_rsa'}" placeholder="私钥路径" class="s-key" style="width:150px" oninput="updateServerFromDOM()">
    <input type="password" value="${server.password || ''}" placeholder="登录密码" class="s-pwd" style="width:104px" oninput="updateServerFromDOM()">
    <input type="password" value="${server.passphrase || ''}" placeholder="密钥口令" class="s-pp" style="width:84px" oninput="updateServerFromDOM()">
    <button class="btn-sm btn-remove" onclick="removeServerRow(this)">删除</button>
  `;
  listEl.appendChild(div);
}

// 切换认证方式时的视觉提示（保存时按 s-auth 实际值取）
function onAuthChange(sel) {
  const item = sel.closest('.server-item');
  if (!item) return;
  if (sel.value === 'password') {
    item.querySelector('.s-pwd').style.borderColor = '#e0a800';
  } else {
    item.querySelector('.s-pwd').style.borderColor = '';
  }
}

// ─── 手动添加服务器行 ────────────────────────────────────────────────────────
function addServerRow() {
  const listEl = document.getElementById('server-list');
  const newIndex = listEl.children.length;
  addServerRowToList({ name: '', host: '', username: 'root', port: 22, privateKey: '~/.ssh/id_rsa', password: '', passphrase: '' }, newIndex);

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
    allServers.push({
      name: item.querySelector('.s-name').value,
      host: item.querySelector('.s-host').value,
      username: item.querySelector('.s-user').value || 'root',
      port: parseInt(item.querySelector('.s-port').value, 10) || 22,
      authMethod: item.querySelector('.s-auth').value,
      privateKey: item.querySelector('.s-key').value || '~/.ssh/id_rsa',
      password: item.querySelector('.s-pwd').value || '',
      passphrase: item.querySelector('.s-pp').value || ''
    });
  });
  return allServers;
}

function updateServerFromDOM() {
  const allServers = collectServersFromDOM();

  // 更新计数
  document.getElementById('server-count').textContent = allServers.length;
  document.getElementById('server-empty-hint').style.display = allServers.length === 0 ? 'block' : 'none';

  // 检查是否有缺失项
  let hasMissing = allServers.length === 0;
  if (document.getElementById('aliyun-config').style.display !== 'none' && !document.getElementById('aliyun-ak').value) hasMissing = true;
  if (document.getElementById('tencent-config').style.display !== 'none' && !document.getElementById('tencent-id').value) hasMissing = true;
  document.getElementById('manual-hint').style.display = hasMissing ? 'block' : 'none';
}

// ─── 数据库组（可选，纯手填）────────────────────────────────────────────────
function addDbRow() {
  const listEl = document.getElementById('db-list');
  addDbRowToList({ name: '', host: '127.0.0.1', port: 3306, user: 'root', password: '', database: '', sshServer: '' }, listEl.children.length);
  document.getElementById('db-empty-hint').style.display = 'none';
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
    <input type="password" value="${db.password || ''}" placeholder="密码" class="d-pwd" style="width:96px" oninput="updateDbFromDOM()">
    <input type="text" value="${db.database || ''}" placeholder="库(可选)" class="d-db" style="width:80px" oninput="updateDbFromDOM()">
    <select class="d-ssh" onchange="updateDbFromDOM()">${optsHtml}</select>
    <button class="btn-sm btn-remove" onclick="removeDbRow(this)">删除</button>
  `;
  listEl.appendChild(div);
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
  try {
    const res = await fetch(api, { method: 'POST' });
    const data = await res.json();

    if (data.success) {
      log('重新获取成功！', 'success');
      if (platform === 'aliyun' && data.aliyun) {
        configData.aliyun = data.aliyun;
        document.getElementById('aliyun-ak').value = data.aliyun.accessKeyId || '';
        document.getElementById('aliyun-sk').value = data.aliyun.accessKeySecret || '';
        setStep(4, data.aliyun.accessKeyId ? 'done' : 'error');
      } else if (platform === 'tencent' && data.tencent) {
        configData.tencent = data.tencent;
        document.getElementById('tencent-id').value = data.tencent.secretId || '';
        document.getElementById('tencent-key').value = data.tencent.secretKey || '';
        setStep(4, data.tencent.secretId ? 'done' : 'error');
      }
    } else {
      log('重新获取失败: ' + (data.error || data.message || ''), 'error');
      if (data.bodyPreview) log('页面内容: ' + data.bodyPreview.substring(0, 200), 'info');
    }
  } catch (e) {
    log('请求失败: ' + e.message, 'error');
  }
}

// ─── 保存配置（全字段：SSH/数据库/云平台/部署）──────────────────────────────
async function generateConfig() {
  log('正在保存配置...');

  const allServers = collectServersFromDOM().filter(s => s.host.trim());
  const databases = collectDatabases();

  const aliyunAK = document.getElementById('aliyun-ak').value.trim();
  const aliyun = aliyunAK ? {
    accessKeyId: aliyunAK,
    accessKeySecret: document.getElementById('aliyun-sk').value.trim(),
    region: document.getElementById('aliyun-region').value
  } : null;

  const tencentId = document.getElementById('tencent-id').value.trim();
  const tencent = tencentId ? {
    secretId: tencentId,
    secretKey: document.getElementById('tencent-key').value.trim(),
    region: document.getElementById('tencent-region').value
  } : null;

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
      document.getElementById('config-preview').style.display = 'none';
      document.getElementById('done-panel').style.display = 'block';
      document.getElementById('env-path').textContent = data.path;
    } else {
      log('保存失败: ' + data.error, 'error');
    }
  } catch (e) {
    log('请求失败: ' + e.message, 'error');
  }
}
