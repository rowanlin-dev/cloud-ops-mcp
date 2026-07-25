#!/usr/bin/env node
/**
 * CloudOps MCP 配置向导 - 后端服务器
 * 全自动模式：通过 Kimi WebBridge 控制浏览器，自动从云控制台读取所有配置信息
 * 用户只需扫码登录，其余全自动
 *
 * v2: 更长等待时间 + 更健壮的 SPA 提取 + 重试 API + 手动回退
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const PORT = 3456;
const WEB_DIR = path.join(__dirname, 'web');
const SESSION = 'cloud-ops-auto-config';

// ─── Kimi WebBridge 守护进程调用 ───────────────────────────────────────────
const DAEMON_HOST = '127.0.0.1';
const DAEMON_PORT = 10086;

function webbridgeRequest(action, args = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ action, args, session: SESSION });
    const options = {
      hostname: DAEMON_HOST,
      port: DAEMON_PORT,
      path: '/command',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    };
    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          // 守护进程返回 {ok:true, data:{...}}，解包 data 给调用方
          if (parsed.ok && parsed.data !== undefined) {
            resolve(parsed.data);
          } else if (parsed.ok) {
            resolve(parsed);
          } else {
            reject(new Error('守护进程错误: ' + JSON.stringify(parsed).substring(0, 300)));
          }
        } catch { reject(new Error('守护进程返回非 JSON: ' + data.substring(0, 200))); }
      });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => { req.destroy(); reject(new Error('守护进程请求超时')); });
    req.write(payload);
    req.end();
  });
}

async function ensureDaemon() {
  try {
    await webbridgeRequest('list_tabs', {});
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ─── Kimi WebBridge 守护进程：向导内一键启动（0 基础用户免手敲命令）──────────
// TCP 探测 daemon 是否在监听 10086（不要求扩展已连）
function tcpProbe(port = DAEMON_PORT, host = DAEMON_HOST, timeout = 1500) {
  return new Promise((resolve) => {
    const s = net.connect(port, host);
    let done = false;
    const finish = (v) => { if (!done) { done = true; s.destroy(); resolve(v); } };
    s.setTimeout(timeout, () => finish(false));
    s.on('connect', () => finish(true));
    s.on('error', () => finish(false));
  });
}

// 平台相关 exe 路径（与 start.cjs 保持一致）
function getWebbridgeExePath() {
  if (process.platform === 'win32') {
    const base = process.env.USERPROFILE || process.env.HOME || 'C:\\Users\\12629';
    return path.join(base, '.kimi-webbridge', 'bin', 'kimi-webbridge.exe');
  }
  const home = process.env.HOME || '/root';
  return path.join(home, '.kimi-webbridge', 'bin', 'kimi-webbridge');
}

// 启动守护进程并轮询等待就绪（最多 ~10s），供向导“立即启动”按钮调用
async function startWebbridgeDaemon() {
  const exe = getWebbridgeExePath();
  if (!fs.existsSync(exe)) {
    const cmd = process.platform === 'win32'
      ? 'irm https://cdn.kimi.com/webbridge/install.ps1 | iex'
      : 'curl -fsSL https://cdn.kimi.com/webbridge/install.sh | bash';
    return { ok: false, started: false, reason: 'not_installed', exe,
      message: 'Kimi WebBridge 未安装，无法自动启动。请先安装：' + cmd };
  }
  // 已在运行直接返回
  if (await tcpProbe()) {
    return { ok: true, started: false, alreadyRunning: true, message: '守护进程已在运行' };
  }
  try {
    const child = spawn(exe, ['start'], { stdio: 'ignore', windowsHide: true, detached: true });
    child.on('error', (e) => console.error('[WebBridge] 启动失败:', e.message));
    // 轮询等待（不阻塞事件循环）
    for (let i = 0; i < 20; i++) {
      await sleep(500);
      if (await tcpProbe()) {
        return { ok: true, started: true, message: '守护进程已启动' };
      }
    }
    return { ok: false, started: false, reason: 'timeout', message: '守护进程启动超时，请检查日志' };
  } catch (e) {
    return { ok: false, started: false, reason: 'spawn_error', message: e.message };
  }
}

// 守护进程状态（区分：未运行 / 已运行但扩展未连 / 就绪）
async function getDaemonStatus() {
  const running = await tcpProbe();
  if (!running) return { ok: false, running: false, extensionConnected: false, state: 'daemon_down' };
  try {
    await webbridgeRequest('list_tabs', {});
    return { ok: true, running: true, extensionConnected: true, state: 'ready' };
  } catch {
    return { ok: false, running: true, extensionConnected: false, state: 'ext_off' };
  }
}

// ─── 等待页面加载完成（轮询检查）────────────────────────────────────────────
async function waitForPageLoad(maxWait = 15000, interval = 2000) {
  const startTime = Date.now();
  while (Date.now() - startTime < maxWait) {
    try {
      const snap = await webbridgeRequest('snapshot', {});
      const tree = snap.tree || '';
      const url = snap.url || '';

      // 如果页面有实质内容（超过 200 字符的 tree），认为加载了
      if (tree.length > 200) {
        return { loaded: true, url, tree, snap };
      }
    } catch (e) {
      // 忽略临时错误
    }
    await sleep(interval);
  }
  // 超时也返回，让调用方决定
  try {
    const snap = await webbridgeRequest('snapshot', {});
    return { loaded: false, url: snap.url || '', tree: snap.tree || '', snap };
  } catch {
    return { loaded: false, url: '', tree: '' };
  }
}

// ─── 通用：检测是否需要登录 ─────────────────────────────────────────────────
async function checkLoginNeeded() {
  const r = await webbridgeRequest('snapshot', {});
  const tree = r.tree || '';
  const url = r.url || '';

  // 多种登录检测信号
  const loginSignals = [
    'passport.aliyun.com',
    'cloud.tencent.com/login',
    '请登录',
    '请扫码',
    'Sign in',
    'Login',
    '登录阿里云',
    '登录腾讯云',
    '扫码登录',
    'login.aliyun.com'
  ];

  for (const sig of loginSignals) {
    if (url.includes(sig) || tree.includes(sig)) {
      return { needLogin: true, url, partialTree: tree.substring(0, 500) };
    }
  }
  return { needLogin: false, url, tree };
}

// ─── 阿里云：自动读取 ECS 实例列表 ──────────────────────────────────────────
async function autoGetAliyunECS() {
  // 1. 导航到 ECS 控制台
  const r1 = await webbridgeRequest('navigate', {
    url: 'https://ecs.console.aliyun.com/',
    newTab: true,
    group_title: 'CloudOps Auto Config - Aliyun'
  });
  if (!r1.success) throw new Error('打开阿里云 ECS 控制台失败: ' + JSON.stringify(r1).substring(0, 300));

  // 2. 等待页面加载（最多 15 秒）
  console.log('[ECS] 等待页面加载...');
  const pageState = await waitForPageLoad(15000, 2000);

  // 3. 检测登录状态
  const loginCheck = await checkLoginNeeded();
  if (loginCheck.needLogin) {
    return { needLogin: true, platform: 'aliyun', message: '请在浏览器中扫码登录阿里云' };
  }

  // 4. 额外等待 SPA 渲染
  await sleep(3000);

  // 5. 尝试多种提取策略
  // 策略 A: 用 evaluate 从 DOM 提取
  let instances = [];
  let rawIPs = [];
  let bodyPreview = '';

  try {
    const r2 = await webbridgeRequest('evaluate', {
      code: `(() => {
        const instances = [];

        // 策略1：阿里云 ECS 表格 - 查找所有行
        // 阿里云新版控制台用 next-table 组件
        const tableSelectors = [
          'table tbody tr',
          '.next-table-row',
          '[class*="table"] [class*="row"]',
          '.ant-table-tbody tr',
          'tr[class*="row"]'
        ];

        let rows = [];
        for (const sel of tableSelectors) {
          const found = document.querySelectorAll(sel);
          if (found.length > 0) { rows = Array.from(found); break; }
        }

        rows.forEach(row => {
          const cells = row.querySelectorAll('td, [class*="cell"], [class*="Cell"]');
          const texts = Array.from(cells).map(c => c.innerText.trim()).filter(t => t);

          const fullText = texts.join(' ');
          // 寻找公网IP和私网IP
          const ipPattern = /\\b(\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3})\\b/g;
          const ips = fullText.match(ipPattern);

          let publicIP = '';
          let privateIP = '';
          let name = '';

          if (ips) {
            // 通常公网IP在前，私网IP在后
            if (ips.length >= 2) { publicIP = ips[0]; privateIP = ips[1]; }
            else if (ips.length === 1) { privateIP = ips[0]; }
          }

          // 实例名称通常在第一列或第二列
          if (texts.length > 0) {
            name = texts[0].substring(0, 50);
          }

          // 过滤：只保留包含 IP 的行
          if (publicIP || privateIP) {
            instances.push({
              name: name || 'unnamed',
              publicIP: publicIP || '',
              privateIP: privateIP || '',
              raw: fullText.substring(0, 200)
            });
          }
        });

        // 策略2：从整个页面文本提取 IP
        const bodyText = document.body ? document.body.innerText : '';
        if (instances.length === 0 && bodyText) {
          const allIPs = bodyText.match(/\\b(\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3})\\b/g);
          if (allIPs) {
            // 过滤掉明显不是服务器IP的（如版本号 1.0.0、127.0.0.1 等）
            const serverIPs = allIPs.filter(ip =>
              !ip.startsWith('0.') &&
              !ip.startsWith('127.') &&
              !ip.startsWith('255.') &&
              ip !== '0.0.0.0'
            );
            const uniqueIPs = [...new Set(serverIPs)].slice(0, 20);
            return { instances: [], rawIPs: uniqueIPs, bodyPreview: bodyText.substring(0, 1000) };
          }
          return { instances: [], rawIPs: [], bodyPreview: bodyText.substring(0, 1000) };
        }

        return { instances: instances.slice(0, 20), rawIPs: [], bodyPreview: bodyText.substring(0, 500) };
      })()`
    });

    const result = r2.value || {};
    instances = result.instances || [];
    rawIPs = result.rawIPs || [];
    bodyPreview = result.bodyPreview || '';
  } catch (e) {
    console.error('[ECS] evaluate 失败:', e.message);
  }

  // 策略 B: 如果 evaluate 没找到，尝试从 snapshot tree 提取 IP
  if (instances.length === 0 && rawIPs.length === 0) {
    try {
      const snap = await webbridgeRequest('snapshot', {});
      const tree = snap.tree || '';
      const treeIPs = tree.match(/\b(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/g);
      if (treeIPs) {
        const filtered = treeIPs.filter(ip =>
          !ip.startsWith('0.') && !ip.startsWith('127.') && !ip.startsWith('255.')
        );
        rawIPs = [...new Set(filtered)].slice(0, 20);
        if (!bodyPreview) bodyPreview = tree.substring(0, 500);
      }
    } catch (e) {
      console.error('[ECS] snapshot 提取失败:', e.message);
    }
  }

  return {
    needLogin: false,
    instances,
    rawIPs,
    bodyPreview
  };
}

// ─── 阿里云：自动读取 SWAS 轻量应用服务器列表 ───────────────────────────────
async function autoGetAliyunSWAS() {
  // SWAS 控制台 - 实例列表页
  const r1 = await webbridgeRequest('navigate', {
    url: 'https://swas.console.aliyun.com/',
    newTab: false
  });
  if (!r1.success) throw new Error('打开阿里云 SWAS 控制台失败: ' + JSON.stringify(r1).substring(0, 300));

  console.log('[SWAS] 等待页面加载...');
  const pageState = await waitForPageLoad(15000, 2000);

  // 检测登录
  const loginCheck = await checkLoginNeeded();
  if (loginCheck.needLogin) {
    return { needLogin: true, platform: 'aliyun', message: '请在浏览器中扫码登录阿里云' };
  }

  // 额外等待 SPA 渲染
  await sleep(3000);

  let instances = [];
  let rawIPs = [];
  let detectedRegion = '';

  try {
    const r2 = await webbridgeRequest('evaluate', {
      code: `(() => {
        const instances = [];

        // SWAS 表格选择器（和 ECS 类似，但 SWAS 控制台结构略有不同）
        const tableSelectors = [
          'table tbody tr',
          '.next-table-row',
          '[class*="table"] [class*="row"]',
          '.ant-table-tbody tr',
          'tr[class*="row"]'
        ];

        let rows = [];
        for (const sel of tableSelectors) {
          const found = document.querySelectorAll(sel);
          if (found.length > 0) { rows = Array.from(found); break; }
        }

        rows.forEach(row => {
          const cells = row.querySelectorAll('td, [class*="cell"], [class*="Cell"]');
          const texts = Array.from(cells).map(c => c.innerText.trim()).filter(t => t);
          const fullText = texts.join(' ');
          const ipPattern = /\\b(\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3})\\b/g;
          const ips = fullText.match(ipPattern);

          let publicIP = '';
          let privateIP = '';
          let name = '';

          if (ips) {
            if (ips.length >= 2) { publicIP = ips[0]; privateIP = ips[1]; }
            else if (ips.length === 1) { publicIP = ips[0]; }
          }

          if (texts.length > 0) name = texts[0].substring(0, 50);

          // SWAS 实例通常都有公网 IP
          if (publicIP || privateIP) {
            instances.push({
              name: name || 'swas-instance',
              publicIP: publicIP || '',
              privateIP: privateIP || '',
              type: 'swas',
              raw: fullText.substring(0, 200)
            });
          }
        });

        // 策略2：从页面文本提取 IP
        const bodyText = document.body ? document.body.innerText : '';
        if (instances.length === 0 && bodyText) {
          const allIPs = bodyText.match(/\\b(\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3})\\b/g);
          if (allIPs) {
            const serverIPs = allIPs.filter(ip =>
              !ip.startsWith('0.') && !ip.startsWith('127.') && !ip.startsWith('255.') && ip !== '0.0.0.0'
            );
            return { instances: [], rawIPs: [...new Set(serverIPs)].slice(0, 20), bodyPreview: bodyText.substring(0, 1000), region: '' };
          }
        }

        // 尝试从 URL 或页面文本中提取区域
        const url = window.location.href;
        const regionMatch = url.match(/region=([a-z]+-[a-z]+)/i) || bodyText.match(/(cn-[a-z]+|ap-[a-z]+)/i);
        const region = regionMatch ? regionMatch[1] : '';

        return { instances: instances.slice(0, 20), rawIPs: [], bodyPreview: bodyText.substring(0, 500), region };
      })()`
    });

    const result = r2.value || {};
    instances = result.instances || [];
    rawIPs = result.rawIPs || [];
    detectedRegion = result.region || '';
  } catch (e) {
    console.error('[SWAS] evaluate 失败:', e.message);
  }

  // 策略 B: snapshot 提取
  if (instances.length === 0 && rawIPs.length === 0) {
    try {
      const snap = await webbridgeRequest('snapshot', {});
      const tree = snap.tree || '';
      const treeIPs = tree.match(/\b(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/g);
      if (treeIPs) {
        const filtered = treeIPs.filter(ip =>
          !ip.startsWith('0.') && !ip.startsWith('127.') && !ip.startsWith('255.')
        );
        rawIPs = [...new Set(filtered)].slice(0, 20);
      }
    } catch (e) {
      console.error('[SWAS] snapshot 提取失败:', e.message);
    }
  }

  return {
    needLogin: false,
    instances,
    rawIPs,
    detectedRegion
  };
}

// ─── 通用：检测「建议使用 RAM/子账号」确认弹窗 ───────────────────────────────
async function detectConfirmDialog(signals) {
  try {
    const snap = await webbridgeRequest('snapshot', {});
    const tree = (snap.tree || '') + ' ' + (snap.url || '');
    const r = await webbridgeRequest('evaluate', {
      code: `(() => {
        const sel = '[role="dialog"], .next-dialog, .ant-modal, [class*="modal"], [class*="Modal"], [class*="dialog"], [class*="Dialog"]';
        const dlg = document.querySelector(sel);
        const t = dlg ? dlg.innerText : (document.body ? document.body.innerText : '');
        return { text: t };
      })()`
    });
    const text = ((r.value && r.value.text) || '') + ' ' + tree;
    const hit = (signals || []).some(s => text.includes(s));
    return { detected: hit, text: text.substring(0, 600) };
  } catch { return { detected: false, text: '' }; }
}

// ─── 通用：把手动步骤写入 MANUAL_STEPS.md（自动创建失败时的兜底）──────────────
function writeManualSteps(platform, user, policyJson) {
  try {
    const dir = path.join(__dirname, '..', '..');
    const file = path.join(dir, 'MANUAL_STEPS.md');
    const content = `# 配置向导手动兜底步骤（${platform}）

> 自动创建 RAM/CAM 子用户失败，请按以下步骤手动完成后回填 .env。

## 目标
取得子用户 \`${user}\` 的**最小权限**密钥并写入 .env，避免在主账号下长期使用主账号密钥。

## 步骤
1. 登录云控制台，进入 RAM/CAM 用户管理，创建子用户 \`${user}\`，勾选「编程访问 / OpenAPI 调用」。
2. 为该子用户创建 AccessKey，复制 KeyId 与 Secret。
3. 附加以下最小权限策略（**不要**用 AdministratorAccess / QcloudAdministrator 全管理员）：

\`\`\`json
${policyJson}
\`\`\`

4. 将密钥填入 .env：
   - 阿里云：ALIBABA_CLOUD_ACCESS_KEY_ID / ALIBABA_CLOUD_ACCESS_KEY_SECRET
   - 腾讯云：TENCENT_CLOUD_SECRET_ID / TENCENT_CLOUD_SECRET_KEY

> 详见 README「配置向导」与 OPERATIONS.md。
`;
    fs.writeFileSync(file, content);
    return file;
  } catch { return ''; }
}

// ─── 阿里云：最小权限策略（贴合连接器所需能力）───────────────────────────────
const ALIYUN_RAM_POLICY = JSON.stringify({
  Version: '1',
  Statement: [{
    Effect: 'Allow',
    Action: [
      'ecs:DescribeInstances',
      'swas:ListInstances', 'swas:GetInstance',
      'cdn:PushObjectCache', 'cdn:RefreshObject', 'cdn:DescribeRefreshTasks',
      'alidns:DescribeDomains', 'alidns:DescribeDomainRecords',
      'alidns:AddDomainRecord', 'alidns:UpdateDomainRecord', 'alidns:DeleteDomainRecord'
    ],
    Resource: '*'
  }]
}, null, 2);

// ─── 腾讯云：最小权限策略 ──────────────────────────────────────────────────
const TENCENT_CAM_POLICY = JSON.stringify({
  version: '2.0',
  statement: [{
    effect: 'allow',
    action: [
      'cvm:DescribeInstances', 'lighthouse:DescribeInstances',
      'cdn:PurgeUrlsCache', 'cdn:PurgePathCache', 'cdn:PushUrlsCache',
      'cns:DescribeRecordList', 'cns:CreateRecord', 'cns:ModifyRecord', 'cns:DeleteRecord'
    ],
    resource: '*'
  }]
}, null, 2);

// ─── 阿里云：经确认弹窗后创建/复用 RAM 子用户并取密钥（幂等）─────────────────
async function autoCreateAliyunRAMUser() {
  const USER = 'cloud-ops-mcp';
  console.log('[RAM] 检测到「建议使用 RAM 用户」，转入创建/复用子用户流程');
  let r = await webbridgeRequest('navigate', { url: 'https://ram.console.aliyun.com/users', newTab: false });
  if (!r.success) return { needManual: true, message: '无法打开 RAM 用户页', ramUser: USER };
  await waitForPageLoad(12000, 2000);
  if ((await checkLoginNeeded()).needLogin) return { needManual: true, platform: 'aliyun', message: '请先扫码登录阿里云' };
  await sleep(2000);

  // ── 幂等：检查子用户是否已存在，存在则复用，避免重复创建（CreateUser 同名会报错）──
  const existCheck = await webbridgeRequest('evaluate', {
    code: `(() => {
      const rows = Array.from(document.querySelectorAll('tr, [class*="row"], li, [class*="item"]'));
      const hit = rows.find(x => (x.innerText || '').includes('${USER}'));
      if (hit) {
        const link = hit.querySelector('a') || hit;
        if (link && link.click) link.click();
        return { exists: true };
      }
      return { exists: false };
    })()`
  });
  const userExists = !!(existCheck.value && existCheck.value.exists);
  console.log('[RAM] 子用户 ' + USER + (userExists ? ' 已存在 → 复用' : ' 不存在 → 创建'));

  if (!userExists) {
    let clicked = await webbridgeRequest('evaluate', {
      code: `(() => {
        const btns = Array.from(document.querySelectorAll('button, a[role="button"], [class*="btn"]'));
        const t = btns.find(b => b.innerText && (b.innerText.includes('创建用户') || b.innerText.includes('Create User')));
        if (t) { t.click(); return { clicked: true }; }
        return { clicked: false, btns: btns.map(b => b.innerText.trim()).filter(Boolean).slice(0, 30) };
      })()`
    });
    if (!clicked.value || !clicked.value.clicked) {
      writeManualSteps('阿里云', USER, ALIYUN_RAM_POLICY);
      return { needManual: true, message: '未在 RAM 用户页找到「创建用户」按钮，已生成 MANUAL_STEPS.md', ramUser: USER };
    }
    await sleep(2500);
    await webbridgeRequest('evaluate', {
      code: `(() => {
        const inputs = Array.from(document.querySelectorAll('input'));
        const nameInput = inputs.find(i => /user|用户名|名称|name/i.test(i.placeholder || i.name || '')) || inputs[0];
        if (nameInput) { nameInput.value = '${USER}'; nameInput.dispatchEvent(new Event('input', { bubbles: true })); }
        const checks = Array.from(document.querySelectorAll('input[type="checkbox"], label'));
        const openApi = checks.find(c => /OpenAPI|编程|API 访问|访问密钥/i.test(c.innerText || c.title || ''));
        if (openApi && openApi.click) openApi.click();
      })()`
    });
    await sleep(1000);
    await webbridgeRequest('evaluate', {
      code: `(() => { const b = Array.from(document.querySelectorAll('button')).find(x => /确定|确认|OK|Confirm/.test(x.innerText || '')); if (b) b.click(); })()`
    });
    await sleep(2000);
  } else {
    // 已存在 → 点击行已进详情页；保险起见确保停留在子用户详情页
    await sleep(2000);
    try {
      const cur = await webbridgeRequest('evaluate', { code: `(() => ({ url: location.href }))()` });
      if (!cur.value || !/cloud-ops-mcp/.test(cur.value.url || '')) {
        await webbridgeRequest('navigate', { url: 'https://ram.console.aliyun.com/users/' + encodeURIComponent(USER), newTab: false });
        await waitForPageLoad(10000, 2000);
        await sleep(1500);
      }
    } catch {}
  }

  // ── 复用场景下先清理既有 AccessKey，避免超过 2 把上限 / 密钥堆积（best-effort）──
  if (userExists) {
    try { await cleanupAliyunAccessKeys(USER); } catch (e) { console.log('[RAM] 清理旧 AK 失败（非致命）: ' + e.message); }
  }

  // ── 创建 AccessKey ──
  let akClicked = await webbridgeRequest('evaluate', {
    code: `(() => { const b = Array.from(document.querySelectorAll('button, a')).find(x => /创建 AccessKey|Create AccessKey/.test(x.innerText || '')); if (b) { b.click(); return { clicked: true }; } return { clicked: false }; })()`
  });
  await sleep(2500);
  if (!akClicked.value || !akClicked.value.clicked) {
    writeManualSteps('阿里云', USER, ALIYUN_RAM_POLICY);
    return { needManual: true, message: '未能在子用户详情自动创建 AccessKey，已生成 MANUAL_STEPS.md', ramUser: USER };
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const r4 = await webbridgeRequest('evaluate', {
      code: `(() => {
        const sel = '[role="dialog"], .next-dialog, .ant-modal, [class*="modal"]';
        const src = document.querySelector(sel) || document.body;
        const txt = src.innerText || '';
        const ak = (txt.match(/(LTAI[A-Za-z0-9]{12,})/) || [])[1] || '';
        const inputs = src.querySelectorAll('input, textarea');
        let inputAK = '', inputSK = '';
        inputs.forEach(inp => { const v = inp.value || ''; if (v.match(/LTAI[A-Za-z0-9]{12,}/)) inputAK = v; else if (v.length > 20) inputSK = v; });
        return { found: !!(ak || inputAK), ak: ak || inputAK, sk: inputSK, preview: txt.substring(0, 400) };
      })()`
    });
    const akResult = r4.value || {};
    if (akResult.found) {
      // 留痕：在 .env 写 ALIYUN_RAM_USER 标记，方便日后清理
      try {
        const envPath = path.join(__dirname, '..', '..', '.env');
        mergeEnvFile(envPath, { ALIYUN_RAM_USER: USER });
      } catch {}
      const attached = await attachAliyunPolicies(USER);
      return {
        success: true,
        accessKeyId: akResult.ak,
        accessKeySecret: akResult.sk || '',
        note: '已使用 RAM 子用户 ' + USER + ' 的密钥（推荐）' + (userExists ? '（已复用既有子用户，并轮换 AK）' : '（新建子用户）') + (attached ? '' : '；策略可能需手动附加，见 MANUAL_STEPS.md'),
        ramUser: USER,
        ramReused: userExists,
        policyAttached: attached
      };
    }
    if (attempt < 2) await sleep(2000);
  }
  writeManualSteps('阿里云', USER, ALIYUN_RAM_POLICY);
  return { needManual: true, message: '子用户 AccessKey 创建可能已触发，但未能自动提取，已生成 MANUAL_STEPS.md', ramUser: USER };
}

// 清理子用户既有 AccessKey（best-effort，失败不影响主流程）—— 复用场景下避免密钥堆积 / 超过 2 把上限
async function cleanupAliyunAccessKeys(user) {
  await webbridgeRequest('navigate', { url: 'https://ram.console.aliyun.com/users/' + encodeURIComponent(user) + '/accesskeys', newTab: false });
  await waitForPageLoad(10000, 2000);
  await sleep(1500);
  for (let pass = 0; pass < 4; pass++) {
    const del = await webbridgeRequest('evaluate', {
      code: `(() => {
        const rows = Array.from(document.querySelectorAll('tr, [class*="row"]'));
        for (const row of rows) {
          const t = row.innerText || '';
          if (/LTAI[A-Za-z0-9]{12,}/.test(t) && /删除|Delete/.test(t)) {
            const btn = Array.from(row.querySelectorAll('button, a')).find(b => /删除|Delete/.test(b.innerText || ''));
            if (btn) { btn.click(); return { deleted: true }; }
          }
        }
        return { deleted: false };
      })()`
    });
    if (!del.value || !del.value.deleted) break;
    await sleep(1200);
    // 确认删除弹窗
    await webbridgeRequest('evaluate', {
      code: `(() => { const b = Array.from(document.querySelectorAll('button')).find(x => /确定|确认|OK|Confirm/.test(x.innerText||'')); if (b) b.click(); })()`
    });
    await sleep(1500);
  }
}

// 尽力在 RAM 控制台附加最小权限策略；失败不影响返回密钥，仅标记未附加
async function attachAliyunPolicies(user) {
  try {
    await webbridgeRequest('navigate', { url: 'https://ram.console.aliyun.com/users/' + encodeURIComponent(user) + '/permissions', newTab: false });
    await waitForPageLoad(10000, 2000);
    await sleep(1500);
    const add = await webbridgeRequest('evaluate', {
      code: `(() => { const b = Array.from(document.querySelectorAll('button, a')).find(x => /新增授权|添加权限|授权/.test(x.innerText || '')); if (b) { b.click(); return { clicked: true }; } return { clicked: false }; })()`
    });
    if (!add.value || !add.value.clicked) return false;
    await sleep(2000);
    const policyNames = ['AliyunECSReadOnlyAccess', 'AliyunSWASReadOnlyAccess', 'AliyunCDNFullAccess', 'AliyunDNSFullAccess'];
    await webbridgeRequest('evaluate', {
      code: `(() => {
        const names = ${JSON.stringify(policyNames)};
        const rows = Array.from(document.querySelectorAll('tr, [class*="row"], label'));
        rows.forEach(row => {
          const t = row.innerText || '';
          if (names.some(n => t.includes(n))) {
            const cb = row.querySelector('input[type="checkbox"]');
            if (cb && !cb.checked) cb.click();
          }
        });
      })()`
    });
    await sleep(800);
    await webbridgeRequest('evaluate', {
      code: `(() => { const b = Array.from(document.querySelectorAll('button')).find(x => /确定|确认|OK|Confirm/.test(x.innerText || '')); if (b) b.click(); })()`
    });
    await sleep(2000);
    return true;
  } catch { return false; }
}

// ─── 腾讯云：经确认弹窗后创建 CAM 子用户并取密钥 ─────────────────────────────
async function autoCreateTencentCAMUser() {
  const USER = 'cloud-ops-mcp';
  console.log('[CAM] 检测到「建议使用子账号」，转入创建子用户流程');
  let r = await webbridgeRequest('navigate', { url: 'https://console.cloud.tencent.com/cam/user', newTab: false });
  if (!r.success) return { needManual: true, message: '无法打开 CAM 用户页', camUser: USER };
  await waitForPageLoad(12000, 2000);
  if ((await checkLoginNeeded()).needLogin) return { needManual: true, platform: 'tencent', message: '请先扫码登录腾讯云' };
  await sleep(2000);

  let clicked = await webbridgeRequest('evaluate', {
    code: `(() => {
      const btns = Array.from(document.querySelectorAll('button, a[role="button"], [class*="btn"]'));
      const t = btns.find(b => b.innerText && (b.innerText.includes('新建用户') || b.innerText.includes('创建用户') || b.innerText.includes('子用户')));
      if (t) { t.click(); return { clicked: true }; }
      return { clicked: false, btns: btns.map(b => b.innerText.trim()).filter(Boolean).slice(0, 30) };
    })()`
  });
  if (!clicked.value || !clicked.value.clicked) {
    writeManualSteps('腾讯云', USER, TENCENT_CAM_POLICY);
    return { needManual: true, message: '未在 CAM 用户页找到「新建用户」按钮，已生成 MANUAL_STEPS.md', camUser: USER };
  }
  await sleep(2500);

  await webbridgeRequest('evaluate', {
    code: `(() => {
      const subs = Array.from(document.querySelectorAll('button, [role="tab"], label, [class*="tab"]'));
      const sub = subs.find(s => /子用户/.test(s.innerText || ''));
      if (sub && sub.click) sub.click();
      const inputs = Array.from(document.querySelectorAll('input'));
      const nameInput = inputs.find(i => /用户名称|名称|name|username/i.test(i.placeholder || i.name || '')) || inputs[0];
      if (nameInput) { nameInput.value = '${USER}'; nameInput.dispatchEvent(new Event('input', { bubbles: true })); }
      const checks = Array.from(document.querySelectorAll('input[type="checkbox"], label'));
      const prog = checks.find(c => /编程访问|访问密钥|API/.test(c.innerText || c.title || ''));
      if (prog && prog.click) prog.click();
    })()`
  });
  await sleep(1000);
  await webbridgeRequest('evaluate', {
    code: `(() => { const b = Array.from(document.querySelectorAll('button')).find(x => /确定|下一步|OK|Confirm/.test(x.innerText || '')); if (b) b.click(); })()`
  });
  await sleep(2000);

  let akClicked = await webbridgeRequest('evaluate', {
    code: `(() => { const b = Array.from(document.querySelectorAll('button, a')).find(x => /创建密钥|新建密钥|API密钥/.test(x.innerText || '')); if (b) { b.click(); return { clicked: true }; } return { clicked: false }; })()`
  });
  await sleep(2500);
  if (!akClicked.value || !akClicked.value.clicked) {
    writeManualSteps('腾讯云', USER, TENCENT_CAM_POLICY);
    return { needManual: true, message: '未能在子用户详情自动创建密钥，已生成 MANUAL_STEPS.md', camUser: USER };
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const r4 = await webbridgeRequest('evaluate', {
      code: `(() => {
        const sel = '[role="dialog"], .el-dialog, [class*="modal"], [class*="Modal"]';
        const src = document.querySelector(sel) || document.body;
        const txt = src.innerText || '';
        const id = (txt.match(/(AKID[A-Za-z0-9]{13,})/) || [])[1] || '';
        const inputs = src.querySelectorAll('input, textarea');
        let inputId = '', inputKey = '';
        inputs.forEach(inp => { const v = inp.value || ''; if (v.match(/AKID[A-Za-z0-9]{13,}/)) inputId = v; else if (v.length > 20) inputKey = v; });
        return { found: !!(id || inputId), id: id || inputId, key: inputKey, preview: txt.substring(0, 400) };
      })()`
    });
    const akResult = r4.value || {};
    if (akResult.found) {
      const attached = await attachTencentPolicies(USER);
      return {
        success: true,
        secretId: akResult.id,
        secretKey: akResult.key || '',
        note: '已使用 CAM 子用户 ' + USER + ' 的密钥（推荐）' + (attached ? '' : '；策略可能需手动附加，见 MANUAL_STEPS.md'),
        camUser: USER,
        policyAttached: attached
      };
    }
    if (attempt < 2) await sleep(2000);
  }
  writeManualSteps('腾讯云', USER, TENCENT_CAM_POLICY);
  return { needManual: true, message: '子用户密钥创建可能已触发，但未能自动提取，已生成 MANUAL_STEPS.md', camUser: USER };
}

async function attachTencentPolicies(user) {
  try {
    await webbridgeRequest('navigate', { url: 'https://console.cloud.tencent.com/cam/user', newTab: false });
    await waitForPageLoad(10000, 2000);
    await sleep(1500);
    const add = await webbridgeRequest('evaluate', {
      code: `(() => { const b = Array.from(document.querySelectorAll('button, a')).find(x => /授权|关联策略|添加策略/.test(x.innerText || '')); if (b) { b.click(); return { clicked: true }; } return { clicked: false }; })()`
    });
    if (!add.value || !add.value.clicked) return false;
    await sleep(2000);
    const policyNames = ['QcloudCVMReadOnlyAccess', 'QcloudLighthouseReadOnlyAccess', 'QcloudCDNFullAccess', 'QcloudDNSPodFullAccess'];
    await webbridgeRequest('evaluate', {
      code: `(() => {
        const names = ${JSON.stringify(policyNames)};
        const rows = Array.from(document.querySelectorAll('tr, [class*="row"], label'));
        rows.forEach(row => {
          const t = row.innerText || '';
          if (names.some(n => t.includes(n))) {
            const cb = row.querySelector('input[type="checkbox"]');
            if (cb && !cb.checked) cb.click();
          }
        });
      })()`
    });
    await sleep(800);
    await webbridgeRequest('evaluate', {
      code: `(() => { const b = Array.from(document.querySelectorAll('button')).find(x => /确定|确认|OK|Confirm/.test(x.innerText || '')); if (b) b.click(); })()`
    });
    await sleep(2000);
    return true;
  } catch { return false; }
}

// ─── 阿里云：自动获取 AccessKey ─────────────────────────────────────────────
async function autoGetAliyunAK() {
  // 导航到 RAM AK 管理页
  const r1 = await webbridgeRequest('navigate', {
    url: 'https://ram.console.aliyun.com/manage/ak',
    newTab: false
  });
  if (!r1.success) throw new Error('打开阿里云 RAM 控制台失败: ' + JSON.stringify(r1).substring(0, 300));

  // 等待页面加载
  await waitForPageLoad(10000, 2000);

  // 检测登录
  const loginCheck = await checkLoginNeeded();
  if (loginCheck.needLogin) {
    return { needLogin: true, message: '请在浏览器中扫码登录阿里云' };
  }

  // 额外等待
  await sleep(2000);

  // 检测「不建议使用云账号 AccessKey」风险弹窗 → 按用户策略自动转 RAM 子用户流程
  const cloudAccountDlg = await webbridgeRequest('evaluate', {
    code: `(() => {
      const sels = ['[role="dialog"]', '.next-dialog', '.ant-modal', '[class*="modal"]', '[class*="Modal"]'];
      for (const s of sels) {
        const d = document.querySelector(s);
        const txt = d && (d.innerText || '');
        if (txt && /不建议使用云账号|继续使用云账号|云账号\\s*AccessKey|确认知晓云账号/.test(txt)) {
          return { detected: true, preview: txt.substring(0, 200) };
        }
      }
      return { detected: false };
    })()`
  });
  if (cloudAccountDlg.value && cloudAccountDlg.value.detected) {
    console.log('[AK] 检测到「不建议使用云账号 AccessKey」弹窗 → 按用户偏好自动转 RAM 子用户流程（将创建 cloud-ops-mcp 子用户）');
    const ramResult = await autoCreateAliyunRAMUser();
    // 在结果里明确告知原因，方便前端展示
    if (ramResult && (ramResult.success || ramResult.needManual)) {
      ramResult.ramReason = '检测到云账号 AccessKey 风险弹窗，按用户策略自动放弃主账号 AK 并创建 RAM 子用户';
    }
    return ramResult;
  }

  // 先检查页面上是否已有 AccessKey 显示
  const r2 = await webbridgeRequest('evaluate', {
    code: `(() => {
      const bodyText = document.body.innerText;
      // 查找已有的 AccessKeyId (LTAI 开头，通常 24-30 字符)
      const akMatch = bodyText.match(/(LTAI[A-Za-z0-9]{12,})/);
      // 也尝试从表格中提取
      const rows = document.querySelectorAll('tr, [class*="row"]');
      let tableAK = '';
      rows.forEach(row => {
        const text = row.innerText;
        const match = text.match(/(LTAI[A-Za-z0-9]{12,})/);
        if (match && !tableAK) tableAK = match[1];
      });
      return {
        existingAK: akMatch ? akMatch[1] : tableAK,
        bodyPreview: bodyText.substring(0, 1500),
        tableAK: tableAK
      };
    })()`
  });

  const akInfo = r2.value || {};

  // 如果已有 AK 显示在页面上，直接返回
  if (akInfo.existingAK) {
    return { success: true, accessKeyId: akInfo.existingAK, accessKeySecret: '', note: '已找到已有 AK，Secret 需手动查看' };
  }

  // 尝试点击"创建 AccessKey" 按钮
  const r3 = await webbridgeRequest('evaluate', {
    code: `(() => {
      const btns = Array.from(document.querySelectorAll('button, a[role="button"], [class*="btn"], [class*="Btn"], span[class*="button"]'));
      // 更广泛的匹配
      const target = btns.find(b =>
        b.innerText && (
          b.innerText.includes('创建') ||
          b.innerText.includes('Create') ||
          b.innerText.includes('AccessKey') ||
          b.innerText.includes('新建')
        )
      );
      if (target) {
        target.click();
        return { clicked: true, text: target.innerText.trim() };
      }
      // 返回所有按钮文字以供调试
      return {
        clicked: false,
        btnTexts: btns.map(b => b.innerText.trim()).filter(t => t && t.length < 50).slice(0, 30)
      };
    })()`
  });

  const clickResult = r3.value || {};

  if (!clickResult.clicked) {
    // 返回页面信息，让用户手动操作
    return {
      needManual: true,
      message: '未能自动找到创建按钮，请在浏览器中手动创建 AccessKey',
      bodyPreview: akInfo.bodyPreview || '',
      btnTexts: clickResult.btnTexts || []
    };
  }

  // 检测「建议使用 RAM 用户」确认弹窗 → 转入子用户流程（避免落主账号密钥）
  const ramDlg = await detectConfirmDialog(['RAM用户', '子账号', '不建议使用主账号', '更安全', '子用户', 'RAM']);
  if (ramDlg.detected) {
    return await autoCreateAliyunRAMUser();
  }

  // 等待弹窗出现（阿里云通常有确认弹窗）
  await sleep(2000);

  // 尝试点击确认按钮（有些版本需要确认）
  await webbridgeRequest('evaluate', {
    code: `(() => {
      const btns = Array.from(document.querySelectorAll('button, [class*="btn"]'));
      const confirmBtn = btns.find(b =>
        b.innerText && (b.innerText.includes('确定') || b.innerText.includes('确认') || b.innerText.includes('OK') || b.innerText.includes('Confirm'))
      );
      if (confirmBtn) confirmBtn.click();
      return { confirmed: !!confirmBtn };
    })()`
  });

  // 等待 AK 创建完成
  await sleep(3000);

  // 提取弹窗中的 AK/Secret - 多次尝试
  for (let attempt = 0; attempt < 3; attempt++) {
    const r4 = await webbridgeRequest('evaluate', {
      code: `(() => {
        // 查找弹窗
        const dialogSelectors = [
          '[role="dialog"]',
          '.next-dialog',
          '.next-overlay',
          '.ant-modal',
          '[class*="modal"]',
          '[class*="Modal"]',
          '[class*="dialog"]',
          '[class*="Dialog"]',
          '.next-dialog-body'
        ];

        let dialog = null;
        for (const sel of dialogSelectors) {
          dialog = document.querySelector(sel);
          if (dialog) break;
        }

        // 先从弹窗找
        if (dialog) {
          const dialogText = dialog.innerText;
          const akMatch = dialogText.match(/(LTAI[A-Za-z0-9]{12,})/);
          // Secret 可能被遮挡，尝试多种模式
          const skPatterns = [
            /(?:AccessKeySecret|Secret)[\s:：]*([A-Za-z0-9/+=]{20,})/i,
            /([A-Za-z0-9/+=]{30,})/
          ];
          let sk = '';
          for (const p of skPatterns) {
            const m = dialogText.match(p);
            if (m && m[1] && !m[1].startsWith('LTAI')) { sk = m[1]; break; }
          }
          // 也尝试从 input 字段提取
          const inputs = dialog.querySelectorAll('input, textarea');
          let inputAK = '';
          let inputSK = '';
          inputs.forEach(inp => {
            const val = inp.value || '';
            if (val.match(/LTAI[A-Za-z0-9]{12,}/)) inputAK = val;
            else if (val.length > 20 && !val.startsWith('LTAI')) inputSK = val;
          });

          return {
            found: !!(akMatch || inputAK),
            ak: akMatch ? akMatch[1] : inputAK,
            sk: sk || inputSK,
            source: 'dialog',
            preview: dialogText.substring(0, 500)
          };
        }

        // 从整个页面找
        const bodyText = document.body.innerText;
        const akMatch = bodyText.match(/(LTAI[A-Za-z0-9]{12,})/);
        const skMatch = bodyText.match(/(?:AccessKeySecret|Secret)[\s:：]*([A-Za-z0-9/+=]{20,})/i);
        return {
          found: !!akMatch,
          ak: akMatch ? akMatch[1] : '',
          sk: skMatch ? skMatch[1] : '',
          source: 'body',
          preview: bodyText.substring(0, 500)
        };
      })()`
    });

    const akResult = r4.value || {};

    if (akResult.found) {
      return { success: true, accessKeyId: akResult.ak, accessKeySecret: akResult.sk || '' };
    }

    // 等一下再试
    if (attempt < 2) await sleep(2000);
  }

  return {
    needManual: true,
    message: 'AK 创建可能已触发，但未能自动提取。请在浏览器中查看并手动复制',
    preview: ''
  };
}

// ─── 腾讯云：自动读取 CVM 实例列表 ──────────────────────────────────────────
async function autoGetTencentCVM() {
  const r1 = await webbridgeRequest('navigate', {
    url: 'https://console.cloud.tencent.com/cvm/instance',
    newTab: true,
    group_title: 'CloudOps Auto Config - Tencent'
  });
  if (!r1.success) throw new Error('打开腾讯云 CVM 控制台失败: ' + JSON.stringify(r1).substring(0, 300));

  // 等待页面加载
  await waitForPageLoad(15000, 2000);

  const loginCheck = await checkLoginNeeded();
  if (loginCheck.needLogin) {
    return { needLogin: true, platform: 'tencent', message: '请在浏览器中扫码登录腾讯云' };
  }

  await sleep(3000);

  // 提取实例
  const r2 = await webbridgeRequest('evaluate', {
    code: `(() => {
      const instances = [];
      // 腾讯云表格选择器
      const tableSelectors = [
        'table tbody tr',
        '.el-table__row',
        '[class*="table"] [class*="row"]',
        '.ant-table-tbody tr',
        'tr[class*="row"]'
      ];

      let rows = [];
      for (const sel of tableSelectors) {
        const found = document.querySelectorAll(sel);
        if (found.length > 0) { rows = Array.from(found); break; }
      }

      rows.forEach(row => {
        const cells = row.querySelectorAll('td, [class*="cell"], [class*="Cell"]');
        const texts = Array.from(cells).map(c => c.innerText.trim()).filter(t => t);
        const fullText = texts.join(' ');
        const ipPattern = /\\b(\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3})\\b/g;
        let publicIP = '';
        let privateIP = '';
        const ips = fullText.match(ipPattern);
        if (ips) {
          if (ips.length >= 2) { publicIP = ips[0]; privateIP = ips[1]; }
          else if (ips.length === 1) { privateIP = ips[0]; }
        }
        let name = texts.length > 0 ? texts[0].substring(0, 50) : '';
        if (publicIP || privateIP) {
          instances.push({ name: name || 'unnamed', publicIP, privateIP, raw: fullText.substring(0, 200) });
        }
      });

      if (instances.length === 0) {
        const bodyText = document.body.innerText;
        const allIPs = bodyText.match(/\\b(\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3})\\b/g);
        if (allIPs) {
          const serverIPs = allIPs.filter(ip =>
            !ip.startsWith('0.') && !ip.startsWith('127.') && !ip.startsWith('255.')
          );
          return { instances: [], rawIPs: [...new Set(serverIPs)].slice(0, 20), bodyPreview: bodyText.substring(0, 1000) };
        }
        return { instances: [], rawIPs: [], bodyPreview: bodyText.substring(0, 1000) };
      }
      return { instances: instances.slice(0, 20), rawIPs: [], bodyPreview: '' };
    })()`
  });

  const result = r2.value || {};

  // 策略 B: snapshot 提取
  let rawIPs = result.rawIPs || [];
  if (result.instances.length === 0 && rawIPs.length === 0) {
    try {
      const snap = await webbridgeRequest('snapshot', {});
      const tree = snap.tree || '';
      const treeIPs = tree.match(/\b(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/g);
      if (treeIPs) {
        const filtered = treeIPs.filter(ip =>
          !ip.startsWith('0.') && !ip.startsWith('127.') && !ip.startsWith('255.')
        );
        rawIPs = [...new Set(filtered)].slice(0, 20);
      }
    } catch (e) {
      console.error('[CVM] snapshot 提取失败:', e.message);
    }
  }

  return {
    needLogin: false,
    instances: result.instances || [],
    rawIPs,
    bodyPreview: result.bodyPreview || ''
  };
}

// ─── 腾讯云：自动获取 API 密钥 ──────────────────────────────────────────────
async function autoGetTencentAK() {
  const r1 = await webbridgeRequest('navigate', {
    url: 'https://console.cloud.tencent.com/cam/capi',
    newTab: false
  });
  if (!r1.success) throw new Error('打开腾讯云 CAM 控制台失败: ' + JSON.stringify(r1).substring(0, 300));

  await waitForPageLoad(10000, 2000);

  const loginCheck = await checkLoginNeeded();
  if (loginCheck.needLogin) {
    return { needLogin: true, message: '请在浏览器中扫码登录腾讯云' };
  }

  await sleep(2000);

  // 检查页面上是否已有密钥
  const r2 = await webbridgeRequest('evaluate', {
    code: `(() => {
      const bodyText = document.body.innerText;
      const idMatch = bodyText.match(/(AKID[A-Za-z0-9]{13,})/);
      return {
        existingId: idMatch ? idMatch[1] : '',
        bodyPreview: bodyText.substring(0, 1500)
      };
    })()`
  });

  const akInfo = r2.value || {};
  if (akInfo.existingId) {
    return { success: true, secretId: akInfo.existingId, secretKey: '', note: '已找到已有 SecretId，SecretKey 需要手动查看' };
  }

  // 尝试点击"新建密钥"
  const r3 = await webbridgeRequest('evaluate', {
    code: `(() => {
      const btns = Array.from(document.querySelectorAll('button, a[role="button"], [class*="btn"], [class*="Btn"]'));
      const target = btns.find(b =>
        b.innerText && (
          b.innerText.includes('新建') ||
          b.innerText.includes('创建') ||
          b.innerText.includes('密钥')
        )
      );
      if (target) { target.click(); return { clicked: true, text: target.innerText.trim() }; }
      return { clicked: false, btnTexts: btns.map(b => b.innerText.trim()).filter(t => t && t.length < 50).slice(0, 30) };
    })()`
  });

  const clickResult = r3.value || {};
  if (!clickResult.clicked) {
    return {
      needManual: true,
      message: '未能自动找到创建按钮，请在浏览器中手动创建 API 密钥',
      bodyPreview: akInfo.bodyPreview || ''
    };
  }

  // 检测「建议使用子账号/CAM用户」确认弹窗 → 转入子用户流程（避免落主账号密钥）
  const camDlg = await detectConfirmDialog(['子账号', 'CAM用户', '不建议使用主账号密钥', '更安全', '子用户', 'CAM']);
  if (camDlg.detected) {
    return await autoCreateTencentCAMUser();
  }

  // 等待密钥创建
  await sleep(3000);

  // 多次尝试提取
  for (let attempt = 0; attempt < 3; attempt++) {
    const r4 = await webbridgeRequest('evaluate', {
      code: `(() => {
        const bodyText = document.body.innerText;
        const idMatch = bodyText.match(/(AKID[A-Za-z0-9]{13,})/);
        const keyMatch = bodyText.match(/(?:SecretKey|密钥)[\\s:：]*([A-Za-z0-9/+=]{20,})/i);
        // 也从 input 中提取
        const inputs = document.querySelectorAll('input, textarea');
        let inputId = '';
        let inputKey = '';
        inputs.forEach(inp => {
          const val = inp.value || '';
          if (val.match(/AKID[A-Za-z0-9]{13,}/)) inputId = val;
          else if (val.length > 20) inputKey = val;
        });
        return {
          id: idMatch ? idMatch[1] : inputId,
          key: keyMatch ? keyMatch[1] : inputKey,
          preview: bodyText.substring(0, 500)
        };
      })()`
    });

    const akResult = r4.value || {};
    if (akResult.id) {
      return { success: true, secretId: akResult.id, secretKey: akResult.key || '' };
    }

    if (attempt < 2) await sleep(2000);
  }

  return {
    needManual: true,
    message: '密钥创建可能已触发，但未能自动提取。请在浏览器中查看并手动复制',
    preview: ''
  };
}

// ─── 组合：阿里云全自动配置 ─────────────────────────────────────────────────
async function autoConfigAliyun(req) {
  // ── 幂等预检（放在 ensureDaemon 之前）：.env 已配置 AK 则默认保留，不重复获取，
  //     也不要求 WebBridge 守护进程必须运行（除非 force=1 强制刷新）──
  let force = false;
  try { const body = req ? await readBody(req) : {}; force = !!(body && body.force); } catch {}
  if (!force) {
    try {
      const cfg = readConfig();
      if (cfg.aliyun && cfg.aliyun.accessKeyId) {
        const id = cfg.aliyun.accessKeyId;
        const masked = id.substring(0, 8) + '****' + id.substring(Math.max(0, id.length - 4));
        console.log('[AutoConfig] 检测到 .env 已有阿里云 AK（' + masked + '），默认保留，跳过自动获取');
        return {
          success: true,
          alreadyConfigured: true,
          maskedId: masked,
          platform: 'aliyun',
          aliyun: { accessKeyId: id, accessKeySecret: '', region: cfg.aliyun.region || 'cn-hangzhou' },
          akNote: '检测到 .env 已有阿里云 AccessKey（' + masked + '），已保留现有配置，未重复获取；如需重新获取请点「重新获取」。'
        };
      }
    } catch {}
  }

  const daemonCheck = await ensureDaemon();
  if (!daemonCheck.ok) {
    return { success: false, needDaemon: true, error: 'Kimi WebBridge 守护进程未启动: ' + (daemonCheck.error || '') };
  }

  try {
    // Step 1: 获取 ECS 实例
    console.log('[AutoConfig] Step 1a: 获取 ECS 实例');
    const ecsResult = await autoGetAliyunECS();
    if (ecsResult.needLogin) {
      return { step: 'ecs', needLogin: true, platform: 'aliyun', message: ecsResult.message };
    }

    // Step 1b: 获取 SWAS 轻量应用服务器实例
    console.log('[AutoConfig] Step 1b: 获取 SWAS 轻量应用服务器');
    let swasResult = { instances: [], rawIPs: [], detectedRegion: '' };
    try {
      swasResult = await autoGetAliyunSWAS();
      if (swasResult.needLogin) {
        return { step: 'swas', needLogin: true, platform: 'aliyun', message: swasResult.message };
      }
    } catch (e) {
      console.log('[AutoConfig] SWAS 扫描失败（非致命）:', e.message);
    }

    // Step 2: 获取 AK
    console.log('[AutoConfig] Step 2: 获取 AK');
    const akResult = await autoGetAliyunAK();
    if (akResult.needLogin) {
      return { step: 'ak', needLogin: true, platform: 'aliyun', message: akResult.message };
    }

    // 合并 ECS + SWAS 服务器列表
    const ecsServers = (ecsResult.instances || []).map(inst => ({
      name: inst.name,
      host: inst.publicIP || inst.privateIP,
      port: 22,
      username: 'root',
      authMethod: 'privateKey',
      privateKey: '~/.ssh/id_rsa',
      type: 'ecs'
    }));

    const swasServers = (swasResult.instances || []).map(inst => ({
      name: inst.name,
      host: inst.publicIP || inst.privateIP,
      port: 22,
      username: 'root',
      authMethod: 'privateKey',
      privateKey: '~/.ssh/id_rsa',
      type: 'swas'
    }));

    let sshServers = [...ecsServers, ...swasServers];

    // 如果表格没提取到，用 rawIPs 兜底
    if (sshServers.length === 0) {
      const allRawIPs = [...(ecsResult.rawIPs || []), ...(swasResult.rawIPs || [])];
      const uniqueIPs = [...new Set(allRawIPs)];
      sshServers.push(...uniqueIPs.map((ip, i) => ({
        name: `aliyun-server-${i + 1}`,
        host: ip,
        port: 22,
        username: 'root',
        authMethod: 'privateKey',
        privateKey: '~/.ssh/id_rsa',
        type: 'unknown'
      })));
    }

    // 区域：优先用 SWAS 检测到的区域，其次默认 cn-hangzhou
    const region = swasResult.detectedRegion || 'cn-hangzhou';

    return {
      success: true,
      platform: 'aliyun',
      sshServers,
      aliyun: {
        accessKeyId: akResult.accessKeyId || '',
        accessKeySecret: akResult.accessKeySecret || '',
        region
      },
      akNote: akResult.note || akResult.message || '',
      ecsDebug: {
        ecsCount: ecsServers.length,
        swasCount: swasServers.length,
        ecsRawIPs: ecsResult.rawIPs || [],
        swasRawIPs: swasResult.rawIPs || [],
        bodyPreview: (ecsResult.bodyPreview || '').substring(0, 300)
      }
    };
  } catch (e) {
    return { success: false, error: e.message, stack: e.stack ? e.stack.substring(0, 500) : '' };
  }
}

// ─── 组合：腾讯云全自动配置 ─────────────────────────────────────────────────
async function autoConfigTencent() {
  const daemonCheck = await ensureDaemon();
  if (!daemonCheck.ok) {
    return { success: false, needDaemon: true, error: 'Kimi WebBridge 守护进程未启动: ' + (daemonCheck.error || '') };
  }

  try {
    console.log('[AutoConfig] Step 1: 获取 CVM 实例');
    const cvmResult = await autoGetTencentCVM();
    if (cvmResult.needLogin) {
      return { step: 'cvm', needLogin: true, platform: 'tencent', message: cvmResult.message };
    }

    console.log('[AutoConfig] Step 2: 获取 AK');
    const akResult = await autoGetTencentAK();
    if (akResult.needLogin) {
      return { step: 'ak', needLogin: true, platform: 'tencent', message: akResult.message };
    }

    const sshServers = (cvmResult.instances || []).map(inst => ({
      name: inst.name,
      host: inst.publicIP || inst.privateIP,
      port: 22,
      username: 'ubuntu',
      authMethod: 'privateKey',
      privateKey: '~/.ssh/id_rsa'
    }));

    if (sshServers.length === 0 && cvmResult.rawIPs && cvmResult.rawIPs.length > 0) {
      sshServers.push(...cvmResult.rawIPs.map((ip, i) => ({
        name: `tencent-server-${i + 1}`,
        host: ip,
        port: 22,
        username: 'ubuntu',
        authMethod: 'privateKey',
        privateKey: '~/.ssh/id_rsa'
      })));
    }

    return {
      success: true,
      platform: 'tencent',
      sshServers,
      tencent: {
        secretId: akResult.secretId || '',
        secretKey: akResult.secretKey || '',
        region: 'ap-guangzhou'
      },
      akNote: akResult.note || akResult.message || '',
      cvmDebug: {
        instanceCount: (cvmResult.instances || []).length,
        rawIPs: cvmResult.rawIPs || [],
        bodyPreview: (cvmResult.bodyPreview || '').substring(0, 300)
      }
    };
  } catch (e) {
    return { success: false, error: e.message, stack: e.stack ? e.stack.substring(0, 500) : '' };
  }
}

// ─── 重试：仅重新获取阿里云 AK ───────────────────────────────────────────────
async function retryAliyunAK() {
  try {
    const result = await autoGetAliyunAK();
    if (result.success) {
      return { success: true, aliyun: { accessKeyId: result.accessKeyId, accessKeySecret: result.accessKeySecret || '', region: 'cn-hangzhou', note: 'Region 默认 cn-hangzhou，如有 SWAS 请在预览页修改' } };
    }
    return { success: false, error: result.message || result.note || '获取失败', bodyPreview: result.preview || result.bodyPreview || '' };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

// ─── 重试：仅重新获取腾讯云 AK ───────────────────────────────────────────────
async function retryTencentAK() {
  try {
    const result = await autoGetTencentAK();
    if (result.success) {
      return { success: true, tencent: { secretId: result.secretId, secretKey: result.secretKey || '', region: 'ap-guangzhou' } };
    }
    return { success: false, error: result.message || result.note || '获取失败', bodyPreview: result.preview || result.bodyPreview || '' };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

// ─── 检查登录状态（用户扫码后调用）──────────────────────────────────────────
async function checkLoginStatus(platform) {
  const loginCheck = await checkLoginNeeded();
  return { logged: !loginCheck.needLogin, url: loginCheck.url };
}

// ─── 合并写入 .env（保留既有键，仅更新本次涉及的键）──────────────────────────
// opts.replaceSshServers=true 时 SSH_SERVERS 整段替换（向导全量保存）；
// newEntries 中值为 null 的键表示「删除该键」（清空可选配置块）。
function mergeEnvFile(envPath, newEntries, opts = {}) {
  let lines = [];
  try {
    const raw = fs.readFileSync(envPath, 'utf8');
    lines = raw.split(/\r?\n/);
  } catch {
    // 文件不存在则从空开始
  }

  // 建立 KEY -> 行号 映射（仅匹配 KEY=VALUE，跳过注释/空行）
  const keyLine = {};
  lines.forEach((line, idx) => {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (m) keyLine[m[1]] = idx;
  });

  // SSH_SERVERS 是 JSON 数组：默认按 name 合并（自动获取追加）；
  // 当 opts.replaceSshServers=true 时整段替换（向导全量保存）
  if ('SSH_SERVERS' in newEntries && !opts.replaceSshServers) {
    let existingArr = [];
    if (keyLine['SSH_SERVERS'] !== undefined) {
      const v = (lines[keyLine['SSH_SERVERS']].split('=', 2)[1] || '').trim();
      try { existingArr = JSON.parse(v.replace(/^'|'$/g, '')); } catch { existingArr = []; }
    }
    let newArr = [];
    try { newArr = JSON.parse(newEntries['SSH_SERVERS'].replace(/^'|'$/g, '')); } catch { newArr = []; }
    const byName = {};
    existingArr.forEach(s => { if (s && s.name) byName[s.name] = s; });
    newArr.forEach(s => { if (s && s.name) byName[s.name] = s; });
    newEntries['SSH_SERVERS'] = JSON.stringify(Object.values(byName));
  }

  for (const [k, v] of Object.entries(newEntries)) {
    // null 表示删除该键（清空可选配置块，如用户清空了云 AK）
    if (v === null) {
      if (keyLine[k] !== undefined) lines[keyLine[k]] = '';
      continue;
    }
    if (keyLine[k] !== undefined) {
      lines[keyLine[k]] = k + '=' + v;
    } else {
      lines.push(k + '=' + v);
    }
  }

  // 清理被置空（删除）的行
  lines = lines.filter(l => l !== '');
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  lines.push('');
  fs.writeFileSync(envPath, lines.join('\n'), { mode: 0o600 });
  // 关键修复：writeFileSync 的 mode 仅对新建文件生效；已存在的 .env 需显式 chmod
  // 才能收紧权限。.env 含 SSH 密码 / 云 AK 等敏感信息，必须强制 0o600。
  try { fs.chmodSync(envPath, 0o600); } catch {}
}

// ─── 读取当前 .env 全量配置（向导表单回填用）────────────────────────────────
function parseEnvFile(envPath) {
  let out = {};
  try {
    const raw = fs.readFileSync(envPath, 'utf8');
    raw.split(/\r?\n/).forEach(line => {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
      if (m) out[m[1]] = m[2].trim();
    });
  } catch {}
  return out;
}

function readConfig() {
  const envPath = path.join(__dirname, '..', '..', '.env');
  const env = parseEnvFile(envPath);

  // SSH 服务器：单模式 SSH_HOST 归一化为单条 SSH_SERVERS
  let sshServers = [];
  if (env.SSH_SERVERS) {
    try { sshServers = JSON.parse(env.SSH_SERVERS.replace(/^'|'$/g, '')); } catch { sshServers = []; }
  } else if (env.SSH_HOST) {
    sshServers = [{
      name: 'default',
      host: env.SSH_HOST,
      port: env.SSH_PORT ? parseInt(env.SSH_PORT, 10) : 22,
      username: env.SSH_USER || 'root',
      password: env.SSH_PASSWORD || '',
      privateKey: env.SSH_PRIVATE_KEY || '~/.ssh/id_rsa'
    }];
  }

  let databases = [];
  if (env.DATABASES) {
    try { databases = JSON.parse(env.DATABASES.replace(/^'|'$/g, '')); } catch { databases = []; }
  }

  const aliyun = (env.ALIBABA_CLOUD_ACCESS_KEY_ID || env.ALIBABA_CLOUD_ACCESS_KEY_SECRET)
    ? {
        accessKeyId: env.ALIBABA_CLOUD_ACCESS_KEY_ID || '',
        accessKeySecret: env.ALIBABA_CLOUD_ACCESS_KEY_SECRET || '',
        region: env.ALIBABA_CLOUD_REGION || 'cn-hangzhou'
      }
    : null;

  const tencent = (env.TENCENT_CLOUD_SECRET_ID || env.TENCENT_CLOUD_SECRET_KEY)
    ? {
        secretId: env.TENCENT_CLOUD_SECRET_ID || '',
        secretKey: env.TENCENT_CLOUD_SECRET_KEY || '',
        region: env.TENCENT_CLOUD_REGION || 'ap-guangzhou'
      }
    : null;

  const deploy = {
    method: env.DEPLOY_DEFAULT_METHOD || 'git-pull',
    buildCommand: env.DEPLOY_BUILD_COMMAND || 'npm install && npm run build',
    restartCommand: env.DEPLOY_RESTART_COMMAND || 'pm2 restart app'
  };

  return { sshServers, databases, aliyun, tencent, deploy };
}


// ─── 生成 .env 配置文件（合并模式，不再整文件覆盖）────────────────────────────
function generateConfig(req, res) {
  readBody(req).then(config => {
    try {
      const newEntries = {};

      // SSH 服务器
      const allServers = [
        ...(config.aliyunServers || []),
        ...(config.tencentServers || [])
      ];
      if (allServers.length > 0) {
        newEntries['SSH_SERVERS'] = JSON.stringify(allServers.map(s => ({
          name: s.name,
          host: s.host,
          port: s.port || 22,
          username: s.username || 'root',
          privateKey: s.privateKey || '~/.ssh/id_rsa'
        })));
      }

      // 阿里云
      if (config.aliyun && config.aliyun.accessKeyId) {
        newEntries['ALIBABA_CLOUD_ACCESS_KEY_ID'] = config.aliyun.accessKeyId;
        newEntries['ALIBABA_CLOUD_ACCESS_KEY_SECRET'] = config.aliyun.accessKeySecret || '';
        newEntries['ALIBABA_CLOUD_REGION'] = config.aliyun.region || 'cn-hangzhou';
      }

      // 腾讯云
      if (config.tencent && config.tencent.secretId) {
        newEntries['TENCENT_CLOUD_SECRET_ID'] = config.tencent.secretId;
        newEntries['TENCENT_CLOUD_SECRET_KEY'] = config.tencent.secretKey || '';
        newEntries['TENCENT_CLOUD_REGION'] = config.tencent.region || 'ap-guangzhou';
      }

      if (Object.keys(newEntries).length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: '没有需要写入的配置' }));
        return;
      }

      const envPath = path.join(__dirname, '..', '..', '.env');
      mergeEnvFile(envPath, newEntries);

      // 可选：若设置了 CLOUD_OPS_MCP_CONFIG_PATH，则写入通用 MCP 注册片段
      // （不再硬编码 WorkBuddy 路径；不设置则该步骤跳过）
      writeOptionalMcpConfig();

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, message: '.env 已合并更新（保留既有配置）', path: envPath, updated: Object.keys(newEntries) }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: e.message }));
    }
  });
}

// ─── 保存配置（向导全量保存：所有字段可手填，整段替换）──────────────────────
function saveConfig(req, res) {
  readBody(req).then(body => {
    try {
      const newEntries = {};

      // SSH 服务器（必要，整段替换；保留密码/私钥/passphrase）
      const sshServers = Array.isArray(body.sshServers) ? body.sshServers : [];
      newEntries['SSH_SERVERS'] = JSON.stringify(sshServers.map(s => ({
        name: s.name,
        host: s.host,
        port: s.port || 22,
        username: s.username || 'root',
        password: s.password || '',
        privateKey: s.privateKey || '~/.ssh/id_rsa',
        authMethod: s.authMethod || (s.password ? 'password' : 'privateKey'),
        ...(s.passphrase ? { passphrase: s.passphrase } : {})
      })));

      // 数据库（可选，空数组则清空）
      const databases = Array.isArray(body.databases) ? body.databases : [];
      newEntries['DATABASES'] = JSON.stringify(databases.map(d => ({
        name: d.name, host: d.host, port: d.port || 3306,
        user: d.user, password: d.password || '',
        database: d.database || '',
        sshServer: d.sshServer || ''
      })));

      // 阿里云（可选，清空则删除旧键）
      if (body.aliyun && body.aliyun.accessKeyId) {
        newEntries['ALIBABA_CLOUD_ACCESS_KEY_ID'] = body.aliyun.accessKeyId;
        newEntries['ALIBABA_CLOUD_ACCESS_KEY_SECRET'] = body.aliyun.accessKeySecret || '';
        newEntries['ALIBABA_CLOUD_REGION'] = body.aliyun.region || 'cn-hangzhou';
      } else {
        newEntries['ALIBABA_CLOUD_ACCESS_KEY_ID'] = null;
        newEntries['ALIBABA_CLOUD_ACCESS_KEY_SECRET'] = null;
        newEntries['ALIBABA_CLOUD_REGION'] = null;
      }

      // 腾讯云（可选，清空则删除旧键）
      if (body.tencent && body.tencent.secretId) {
        newEntries['TENCENT_CLOUD_SECRET_ID'] = body.tencent.secretId;
        newEntries['TENCENT_CLOUD_SECRET_KEY'] = body.tencent.secretKey || '';
        newEntries['TENCENT_CLOUD_REGION'] = body.tencent.region || 'ap-guangzhou';
      } else {
        newEntries['TENCENT_CLOUD_SECRET_ID'] = null;
        newEntries['TENCENT_CLOUD_SECRET_KEY'] = null;
        newEntries['TENCENT_CLOUD_REGION'] = null;
      }

      // 部署默认（始终写）
      const deploy = body.deploy || {};
      newEntries['DEPLOY_DEFAULT_METHOD'] = deploy.method || 'git-pull';
      newEntries['DEPLOY_BUILD_COMMAND'] = deploy.buildCommand || 'npm install && npm run build';
      newEntries['DEPLOY_RESTART_COMMAND'] = deploy.restartCommand || 'pm2 restart app';

      // 清理单模式 SSH 旧键，避免与 SSH_SERVERS 并存
      ['SSH_HOST', 'SSH_PORT', 'SSH_USER', 'SSH_PRIVATE_KEY', 'SSH_PASSWORD'].forEach(k => {
        newEntries[k] = null;
      });

      if (sshServers.length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: '至少需要一台 SSH 服务器' }));
        return;
      }

      const envPath = path.join(__dirname, '..', '..', '.env');
      mergeEnvFile(envPath, newEntries, { replaceSshServers: true });
      writeOptionalMcpConfig();

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, message: '.env 已全量更新（保留既有配置）', path: envPath, updated: Object.keys(newEntries).filter(k => newEntries[k] !== null) }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: e.message }));
    }
  });
}

// ─── 可选：写入通用 MCP 注册片段（不再硬编码 WorkBuddy 路径）────────────────
function writeOptionalMcpConfig() {
  const cfgPath = process.env.CLOUD_OPS_MCP_CONFIG_PATH;
  if (!cfgPath) return false; // 未设置则跳过，由用户手动注册
  try {
    const projectRoot = path.join(__dirname, '..', '..');
    let mcp = { mcpServers: {} };
    try { mcp = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch {}
    mcp.mcpServers = mcp.mcpServers || {};
    mcp.mcpServers['cloud-ops'] = {
      command: 'npx',
      args: ['tsx', path.join(projectRoot, 'src', 'index.ts')],
      cwd: projectRoot
    };
    fs.writeFileSync(cfgPath, JSON.stringify(mcp, null, 2));
    return true;
  } catch { return false; }
}

// ─── HTTP 工具 ──────────────────────────────────────────────────────────────
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => { try { resolve(JSON.parse(body)); } catch { reject(new Error('JSON 解析失败')); } });
  });
}

const mimeTypes = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml'
};

function serveStatic(req, res) {
  let filePath = path.join(WEB_DIR, req.url === '/' ? 'index.html' : req.url);
  const ext = path.extname(filePath);
  const contentType = mimeTypes[ext] || 'application/octet-stream';
  fs.readFile(filePath, (err, content) => {
    if (err) { res.writeHead(404); res.end('404 Not Found'); }
    else { res.writeHead(200, { 'Content-Type': contentType }); res.end(content); }
  });
}

// ─── 创建 HTTP 服务器 ───────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  console.log(`${new Date().toISOString()} - ${req.method} ${req.url}`);

  try {
    if (req.url === '/api/auto-config-aliyun' && req.method === 'POST') {
      const result = await autoConfigAliyun(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));

    } else if (req.url === '/api/auto-config-tencent' && req.method === 'POST') {
      const result = await autoConfigTencent();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));

    } else if (req.url === '/api/retry-ak-aliyun' && req.method === 'POST') {
      const result = await retryAliyunAK();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));

    } else if (req.url === '/api/retry-ak-tencent' && req.method === 'POST') {
      const result = await retryTencentAK();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));

    } else if (req.url === '/api/check-login' && req.method === 'POST') {
      const data = await readBody(req);
      const result = await checkLoginStatus(data.platform);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));

    } else if (req.url === '/api/get-config' && req.method === 'GET') {
      try {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(readConfig()));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: e.message }));
      }

    } else if (req.url === '/api/save-config' && req.method === 'POST') {
      saveConfig(req, res);

    } else if (req.url === '/api/generate-config' && req.method === 'POST') {
      generateConfig(req, res);

    } else if (req.url === '/api/daemon-status' && req.method === 'GET') {
      const status = await getDaemonStatus();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(status));

    } else if (req.url === '/api/start-webbridge' && req.method === 'POST') {
      const result = await startWebbridgeDaemon();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));

    } else {
      serveStatic(req, res);
    }
  } catch (e) {
    console.error('API Error:', e);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: e.message }));
  }
});

server.listen(PORT, () => {
  console.log(`\n${'='.repeat(60)}`);
  console.log(`  CloudOps MCP - 全自动配置向导 v2`);
  console.log(`${'='.repeat(60)}`);
  console.log(`\n  > 浏览器打开:  http://localhost:${PORT}`);
  console.log(`  > 依赖 Kimi WebBridge 守护进程 (localhost:10086)`);
  console.log(`  > 启动守护进程: kimi-webbridge.exe start\n`);
});
