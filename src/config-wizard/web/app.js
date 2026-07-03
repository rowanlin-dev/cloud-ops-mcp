// CloudOps MCP 全自动配置向导 - 前端逻辑

let currentPlatform = '';
let configData = {
  aliyunServers: [],
  tencentServers: [],
  aliyun: null,
  tencent: null
};

// ─── 页面加载时检查守护进程 ──────────────────────────────────────────────────
(async function init() {
  try {
    const res = await fetch('/api/daemon-status');
    const data = await res.json();
    const statusEl = document.getElementById('daemon-status');
    if (data.ok) {
      statusEl.className = 'status-bar ok';
      statusEl.querySelector('.status-icon').textContent = 'OK';
      statusEl.querySelector('.status-text').textContent = 'Kimi WebBridge 守护进程已就绪';
    } else {
      statusEl.className = 'status-bar error';
      statusEl.querySelector('.status-icon').textContent = '!';
      statusEl.querySelector('.status-text').textContent = 'Kimi WebBridge 守护进程未启动 - 请运行: kimi-webbridge.exe start';
    }
  } catch (e) {
    const statusEl = document.getElementById('daemon-status');
    statusEl.className = 'status-bar error';
    statusEl.querySelector('.status-icon').textContent = '!';
    statusEl.querySelector('.status-text').textContent = '配置向导后端未响应 - 请运行: npm run config';
  }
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
  configData = { aliyunServers: [], tencentServers: [], aliyun: null, tencent: null };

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

    // 需要守护进程
    if (data.needDaemon) {
      log('Kimi WebBridge 守护进程未启动！请运行: kimi-webbridge.exe start', 'error');
      setStep(1, 'error', '守护进程未启动');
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
  if (data.success) {
    log('自动配置流程完成！', 'success');

    // SSH 服务器
    if (data.sshServers && data.sshServers.length > 0) {
      setStep(3, 'done', `${data.sshServers.length} 台服务器`);
      log(`发现 ${data.sshServers.length} 台服务器实例`, 'success');
      data.sshServers.forEach(s => log(`  - ${s.name}: ${s.host}`));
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
      if (data.akNote) log(data.akNote, 'warn');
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
      log('请先启动 Kimi WebBridge: kimi-webbridge.exe start', 'warn');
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

  const allServers = [...configData.aliyunServers, ...configData.tencentServers];
  document.getElementById('server-count').textContent = allServers.length;

  // 服务器列表
  const listEl = document.getElementById('server-list');
  listEl.innerHTML = '';
  allServers.forEach((s, i) => {
    addServerRowToList(s, i);
  });

  // 如果没有服务器，显示空提示
  document.getElementById('server-empty-hint').style.display = allServers.length === 0 ? 'block' : 'none';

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
  div.innerHTML = `
    <input type="text" value="${server.name || ''}" placeholder="服务器名称" oninput="updateServerFromDOM()">
    <input type="text" value="${server.host || ''}" placeholder="IP地址" oninput="updateServerFromDOM()">
    <input type="text" value="${server.username || 'root'}" placeholder="用户名" style="width:80px;" oninput="updateServerFromDOM()">
    <input type="text" value="${server.privateKey || '~/.ssh/id_rsa'}" placeholder="密钥路径" style="width:180px;" oninput="updateServerFromDOM()">
    <button class="btn-sm btn-remove" onclick="removeServerRow(this)">删除</button>
  `;
  listEl.appendChild(div);
}

// ─── 手动添加服务器行 ────────────────────────────────────────────────────────
function addServerRow() {
  const listEl = document.getElementById('server-list');
  const newIndex = listEl.children.length;
  addServerRowToList({ name: '', host: '', username: 'root', privateKey: '~/.ssh/id_rsa' }, newIndex);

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
function updateServerFromDOM() {
  const items = document.querySelectorAll('.server-item');
  const allServers = [];
  items.forEach(item => {
    const inputs = item.querySelectorAll('input');
    allServers.push({
      name: inputs[0] ? inputs[0].value : '',
      host: inputs[1] ? inputs[1].value : '',
      username: inputs[2] ? inputs[2].value : 'root',
      privateKey: inputs[3] ? inputs[3].value : '~/.ssh/id_rsa',
      port: 22
    });
  });

  // 更新计数
  document.getElementById('server-count').textContent = allServers.length;
  document.getElementById('server-empty-hint').style.display = allServers.length === 0 ? 'block' : 'none';

  // 检查是否有缺失项
  let hasMissing = allServers.length === 0;
  if (configData.aliyun && !document.getElementById('aliyun-ak').value) hasMissing = true;
  if (configData.aliyun && !document.getElementById('aliyun-sk').value) hasMissing = true;
  document.getElementById('manual-hint').style.display = hasMissing ? 'block' : 'none';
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

// ─── 生成配置文件 ────────────────────────────────────────────────────────────
async function generateConfig() {
  log('正在生成配置文件...');

  // 从输入框读取最新值
  if (configData.aliyun) {
    configData.aliyun.accessKeyId = document.getElementById('aliyun-ak').value.trim();
    configData.aliyun.accessKeySecret = document.getElementById('aliyun-sk').value.trim();
    configData.aliyun.region = document.getElementById('aliyun-region').value;
  }
  if (configData.tencent) {
    configData.tencent.secretId = document.getElementById('tencent-id').value.trim();
    configData.tencent.secretKey = document.getElementById('tencent-key').value.trim();
    configData.tencent.region = document.getElementById('tencent-region').value;
  }

  // 从 DOM 读取服务器列表
  const items = document.querySelectorAll('.server-item');
  const allServers = [];
  items.forEach(item => {
    const inputs = item.querySelectorAll('input');
    if (inputs[1] && inputs[1].value.trim()) {
      allServers.push({
        name: (inputs[0] ? inputs[0].value : '') || 'server',
        host: inputs[1].value.trim(),
        username: (inputs[2] ? inputs[2].value : 'root') || 'root',
        privateKey: (inputs[3] ? inputs[3].value : '~/.ssh/id_rsa') || '~/.ssh/id_rsa',
        port: 22
      });
    }
  });

  // 简单分配：如果当前是阿里云，归 aliyunServers；腾讯云归 tencentServers
  if (currentPlatform === 'aliyun') {
    configData.aliyunServers = allServers;
  } else {
    configData.tencentServers = allServers;
  }

  // 校验
  if (allServers.length === 0 && !configData.aliyun && !configData.tencent) {
    log('没有任何配置信息，请至少添加一个服务器或填写密钥', 'error');
    return;
  }

  try {
    const res = await fetch('/api/generate-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(configData)
    });
    const data = await res.json();

    if (data.success) {
      log('配置文件生成成功！', 'success');
      document.getElementById('config-preview').style.display = 'none';
      document.getElementById('done-panel').style.display = 'block';
      document.getElementById('env-path').textContent = data.path;
    } else {
      log('生成失败: ' + data.error, 'error');
    }
  } catch (e) {
    log('请求失败: ' + e.message, 'error');
  }
}
