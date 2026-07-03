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
async function autoConfigAliyun() {
  const daemonCheck = await ensureDaemon();
  if (!daemonCheck.ok) {
    return { success: false, needDaemon: true, error: 'Kimi WebBridge 守护进程未启动: ' + (daemonCheck.error || '') };
  }

  try {
    // Step 1: 获取 ECS 实例
    console.log('[AutoConfig] Step 1: 获取 ECS 实例');
    const ecsResult = await autoGetAliyunECS();
    if (ecsResult.needLogin) {
      return { step: 'ecs', needLogin: true, platform: 'aliyun', message: ecsResult.message };
    }

    // Step 2: 获取 AK
    console.log('[AutoConfig] Step 2: 获取 AK');
    const akResult = await autoGetAliyunAK();
    if (akResult.needLogin) {
      return { step: 'ak', needLogin: true, platform: 'aliyun', message: akResult.message };
    }

    // 组合结果
    const sshServers = (ecsResult.instances || []).map(inst => ({
      name: inst.name,
      host: inst.publicIP || inst.privateIP,
      port: 22,
      username: 'root',
      authMethod: 'privateKey',
      privateKey: '~/.ssh/id_rsa'
    }));

    // 如果没有从表格提取到，但有 rawIPs
    if (sshServers.length === 0 && ecsResult.rawIPs && ecsResult.rawIPs.length > 0) {
      sshServers.push(...ecsResult.rawIPs.map((ip, i) => ({
        name: `aliyun-server-${i + 1}`,
        host: ip,
        port: 22,
        username: 'root',
        authMethod: 'privateKey',
        privateKey: '~/.ssh/id_rsa'
      })));
    }

    return {
      success: true,
      platform: 'aliyun',
      sshServers,
      aliyun: {
        accessKeyId: akResult.accessKeyId || '',
        accessKeySecret: akResult.accessKeySecret || '',
        region: 'cn-hangzhou'
      },
      akNote: akResult.note || akResult.message || '',
      ecsDebug: {
        instanceCount: (ecsResult.instances || []).length,
        rawIPs: ecsResult.rawIPs || [],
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
      username: 'root',
      authMethod: 'privateKey',
      privateKey: '~/.ssh/id_rsa'
    }));

    if (sshServers.length === 0 && cvmResult.rawIPs && cvmResult.rawIPs.length > 0) {
      sshServers.push(...cvmResult.rawIPs.map((ip, i) => ({
        name: `tencent-server-${i + 1}`,
        host: ip,
        port: 22,
        username: 'root',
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
      return { success: true, aliyun: { accessKeyId: result.accessKeyId, accessKeySecret: result.accessKeySecret || '', region: 'cn-hangzhou' } };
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

// ─── 生成 .env 配置文件 ─────────────────────────────────────────────────────
function generateConfig(req, res) {
  readBody(req).then(config => {
    try {
      let content = `# CloudOps MCP Server 配置文件\n# 自动生成于 ${new Date().toLocaleString('zh-CN')}\n\n`;

      // SSH 服务器
      const allServers = [
        ...(config.aliyunServers || []),
        ...(config.tencentServers || [])
      ];
      if (allServers.length > 0) {
        const sshConfig = allServers.map(s => ({
          name: s.name,
          host: s.host,
          port: s.port || 22,
          username: s.username || 'root',
          privateKey: s.privateKey || '~/.ssh/id_rsa'
        }));
        content += `SSH_SERVERS='${JSON.stringify(sshConfig)}'\n\n`;
      }

      // 阿里云
      if (config.aliyun && config.aliyun.accessKeyId) {
        content += `# 阿里云\nALIBABA_CLOUD_ACCESS_KEY_ID=${config.aliyun.accessKeyId}\n`;
        content += `ALIBABA_CLOUD_ACCESS_KEY_SECRET=${config.aliyun.accessKeySecret || ''}\n`;
        content += `ALIBABA_CLOUD_REGION=${config.aliyun.region || 'cn-hangzhou'}\n\n`;
      }

      // 腾讯云
      if (config.tencent && config.tencent.secretId) {
        content += `# 腾讯云\nTENCENT_CLOUD_SECRET_ID=${config.tencent.secretId}\n`;
        content += `TENCENT_CLOUD_SECRET_KEY=${config.tencent.secretKey || ''}\n`;
        content += `TENCENT_CLOUD_REGION=${config.tencent.region || 'ap-guangzhou'}\n\n`;
      }

      const envPath = path.join(__dirname, '..', '..', '.env');
      fs.writeFileSync(envPath, content, { mode: 0o600 });

      // 更新 WorkBuddy MCP 配置
      updateWorkbuddyConfig();

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, message: '.env 已生成', path: envPath }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: e.message }));
    }
  });
}

// ─── 更新 WorkBuddy MCP 配置 ───────────────────────────────────────────────
function updateWorkbuddyConfig() {
  const mcpPath = path.join(process.env.USERPROFILE || 'C:\\Users\\12629', '.workbuddy', '.mcp.json');
  let mcp = { mcpServers: {} };
  try {
    const raw = fs.readFileSync(mcpPath, 'utf8');
    mcp = JSON.parse(raw);
  } catch {}

  const projectRoot = path.join(__dirname, '..', '..');
  mcp.mcpServers = mcp.mcpServers || {};
  mcp.mcpServers['cloud-ops'] = {
    command: 'npx',
    args: ['tsx', path.join(projectRoot, 'src', 'index.ts')]
  };

  fs.writeFileSync(mcpPath, JSON.stringify(mcp, null, 2));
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
      const result = await autoConfigAliyun();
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

    } else if (req.url === '/api/generate-config' && req.method === 'POST') {
      generateConfig(req, res);

    } else if (req.url === '/api/daemon-status' && req.method === 'GET') {
      const check = await ensureDaemon();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(check));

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
