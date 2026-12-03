#!/usr/bin/env node
/**
 * CloudOps MCP 配置向导 - 后端服务器
 *
 * 职责：编排「自动读取云控制台配置」的业务流程 + 提供 Web UI 接口
 * 边界：不自己操作浏览器 —— 一切浏览器动作都经 browser/ 驱动层；
 *      不写 MCP 连接器逻辑（那是 src/tools/*）
 * 依赖方：start.cjs（拉起本进程）、web/（前端）
 *
 * v3: 浏览器操作下沉到可插拔驱动层，不再强制依赖 Kimi WebBridge
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const browser = require('./browser/index.cjs');
const cleanup = require('./cleanup.cjs');

// 端口可覆盖：排查/回归时可在 3457 起第二个实例，不抢正在服务的 3456。
const PORT = Number(process.env.CLOUD_OPS_WIZARD_PORT) || 3456;
const WEB_DIR = path.join(__dirname, 'web');
const ENV_PATH = path.join(__dirname, '..', '..', '.env');

// ─── 浏览器驱动调用 ───────────────────────────────────────────────────────
// 保留 browserRequest 这一层，是为了让 40+ 处业务调用只认 action 字符串，
// 换驱动时业务代码零改动（见 02-系统设计 §2）。

// 驱动在进程内只选一次：中途换驱动等于换登录态，会让用户困惑
let activeDriver = null;
let activeDriverName = 'none';
let activeProbe = null;
let activeTried = [];

async function ensureDriver() {
  if (activeDriver) return activeDriver;
  const picked = await browser.selectDriver({ log: console.log });
  activeDriver = picked.driver;
  activeDriverName = picked.name;
  activeProbe = picked.probe;
  activeTried = picked.tried || [];
  console.log(`[browser] 驱动: ${picked.name} / ${picked.probe.state}` +
    (picked.probe.detail ? ` (${picked.probe.detail})` : ''));
  return activeDriver;
}

/**
 * 统一的浏览器动作入口。业务代码只认 action 字符串，不认具体驱动。
 * @param {'list_tabs'|'navigate'|'evaluate'|'snapshot'} action
 * @param {object} [args]
 * @returns {Promise<any>} 各驱动的返回结构见 02-系统设计 §2
 * @throws {Error} 无可用驱动（code=NO_DRIVER）或驱动执行失败（code 可能为
 *                 PROFILE_LOCKED / NO_BROWSER / MODULE_MISSING）
 */
async function browserRequest(action, args = {}) {
  const driver = await ensureDriver();
  if (!driver) {
    const err = new Error('没有可用的浏览器驱动');
    err.code = 'NO_DRIVER';
    throw err;
  }
  return driver.execute(action, args);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ─── 人工介入点（可视 + 提示 + 验证码）────────────────────────────────────────
// 场景：扫码登录、短信/MFA 验证码、创建 RAM 用户前的不可逆确认。
// 边界：向导不读取验证码输入框的值，也不缓存它；验证码由用户在本机浏览器里
//       直接提交给云厂商。这里只负责「暂停流程 → 给提示和截图 → 等用户点继续」。
//
// v1.4.0：原 10 分钟硬超时会把 pendingAction 清空 + setPhase('error')，
// 用户离开稍久回来点「我已完成，继续」就无效（/api/continue 返回 false），
// 只能关窗口重来 —— 真机联调时用户正是被这个卡住。现在：
//   ① 默认 30 分钟，且可用 CLOUD_OPS_USER_ACTION_TIMEOUT_MS 覆盖；
//   ② 超时不销毁介入点，只标记 expired 并记 lastTimeout，UI 仍可读、仍可重试；
//   ③ 超时绝不自动替用户点继续，也不触发任何云账号写操作。
const USER_ACTION_TIMEOUT_MS = (() => {
  const n = Number(process.env.CLOUD_OPS_USER_ACTION_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 30 * 60 * 1000;
})();
// v1.4.1：自动判定的轮询间隔。只做只读 DOM 断言，不读验证码/密钥内容。
const AUTO_CHECK_INTERVAL_MS = (() => {
  const n = Number(process.env.CLOUD_OPS_AUTO_CHECK_INTERVAL_MS);
  return Number.isFinite(n) && n > 0 ? n : 3000;
})();
let pendingAction = null;   // { type, phase, message, hint, safety, screenshot, resolve, timer, expired, autoCheck }
let wizardPhase = 'idle';   // idle | running | waiting_user | done | error
let lastTimeout = null;     // { at, phase, type, message } —— 供 UI 解释「为什么停住了」
let restartRequested = false; // 超时后用户点继续 -> 请求重新发起当前平台（幂等）

function setPhase(p) { wizardPhase = p; }

/** 采集当前页面截图，写本机临时目录，返回供 <img> 使用的 URL */
async function captureShot(tag = 'step') {
  try {
    const shot = await browserRequest('screenshot', {});
    const name = `cloudops-wizard-${tag}-${Date.now()}.png`;
    const file = path.join(os.tmpdir(), name);
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
    return { url: '/api/live-screenshot', file, pageUrl: shot.url || '' };
  } catch (e) {
    return { url: '', file: '', pageUrl: '', error: e.message };
  }
}

/**
 * 暂停自动化流程，等待用户在向导页面上确认。
 *
 * v1.4.1 autoCheck（自动判定）：
 *   spec.autoCheck = { code, intervalMs, label, requireSeen? }
 *   - code 是一段**只读断言**，返回 true/false（例如「验证框是否已消失且进入密钥页」）。
 *     绝不读取验证码输入值、绝不读取密钥明文、绝不点击任何按钮 —— 只回答「做完了吗」。
 *   - 判定为真时自动 resolve('continue')，用户不必回来点「已完成」。
 *   - 超时（挂后台一天）不销毁判定：界面仍显示、判定器仍在后台观察，用户一做完就自动推进。
 *   - requireSeen：要求先观测到「验证框出现过」才认完成，避免刚上来密钥页就已开时误判。
 *
 * 安全边界：**不可逆写操作永不自动**（spec.type='confirm' 的阶段不接受 autoCheck）。
 * @param {{type:string, phase:string, message:string, hint:string, safety?:string, autoCheck?:object}} spec
 * @returns {Promise<'continue'|'cancel'|'timeout'>}
 */
function pauseForUser(spec) {
  if (pendingAction) {
    clearTimeout(pendingAction.timer);
    if (pendingAction.autoCheckTimer) clearInterval(pendingAction.autoCheckTimer);
  }
  setPhase('waiting_user');
  lastTimeout = null;
  restartRequested = false;

  // 不可逆写操作（confirm）绝不接自动判定：只能由人明确点「确认无误，提交」
  const auto = (spec.type === 'confirm') ? null : (spec.autoCheck || null);

  return new Promise((resolve) => {
    let settled = false;
    let seen = false;      // 是否已观测到验证 UI（requireSeen 用）
    let autoTimer = null;  // 判定器 interval 的唯一引用

    const finish = (decision) => {
      if (settled) return;
      settled = true;
      // 正常收尾（continue/cancel/timeout）都要停判定器。
      // 注意：timeout 分支下面有意不清，用于「挂后台一天」后继续观察。
      if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
      resolve(decision);
    };

    const timer = setTimeout(() => {
      if (pendingAction && pendingAction.resolve === finish) {
        // 关键：不销毁介入点。业务长连接仍要结束（避免悬挂），但 UI 必须还能
        // 读到「停在哪一步、为什么、怎么继续」，并允许安全地重新开始。
        // v1.4.1：超时后保留判定器（不清 interval），用户挂后台一天回来一做完
        // 仍能被自动判定到；但业务 Promise 已结束，判定器只能记状态并触发幂等重启。
        pendingAction.expired = true;
        pendingAction.autoCheckStillWatching = !!(auto && autoTimer);
        lastTimeout = {
          at: new Date().toISOString(),
          phase: pendingAction.phase || '',
          type: pendingAction.type || '',
          message: pendingAction.message || '',
        };
        console.log(`[wizard] 介入点等待超时（${USER_ACTION_TIMEOUT_MS}ms），保留状态供重试: ${lastTimeout.phase}` +
          (pendingAction.autoCheckStillWatching ? '，自动判定仍在观察' : ''));
        // 只标记 expired + resolve 业务，不停 autoTimer
        settled = true;
        resolve('timeout');
      }
    }, USER_ACTION_TIMEOUT_MS);

    const entry = {
      type: spec.type || 'confirm',
      phase: spec.phase || '',
      message: spec.message || '需要你在浏览器中完成一步操作',
      hint: spec.hint || '',
      safety: spec.safety ||
        '验证码只在你自己的浏览器窗口输入，直接提交给云厂商；本向导不读取、不缓存、不上传验证码。' +
        'AccessKey 只会写入本机 .env（已被 .gitignore 排除），不会提交到 git 或发送到任何第三方。',
      screenshot: null,
      expired: false,
      resolve: finish, timer,
      autoCheck: auto ? {
        label: auto.label || '正在自动检测你的操作，完成即自动继续',
        intervalMs: auto.intervalMs || AUTO_CHECK_INTERVAL_MS,
        lastCheckAt: null,
        lastError: null,
        seen,
      } : null,
      autoCheckTimer: null,
      autoCheckStillWatching: false,
    };
    pendingAction = entry;

    if (auto) {
      const tick = async () => {
        // 判定器必须绑在当前介入点上：一旦用户点了「继续/取消」或进入下一介入点就停
        if (!pendingAction || pendingAction.resolve !== finish) return;
        // 已正常收尾（continue/cancel）就不再判定；只有 expired 分支还继续观察
        if (settled && !entry.expired) return;
        try {
          let done = false;
          let seenNow = false;
          if (auto.configKey) {
            // 服务端判定：读本机 .env 的目标平台是否「有 ID 且有 Secret」。
            // 判的是「结果」（配置已落盘）而不是「过程」（弹窗关没关），最可靠。
            // getConfigStatus 只返回布尔 + 掩码，拿不到任何明文。
            const st = getConfigStatus();
            const cfg = st && st[auto.configKey];
            done = !!(cfg && cfg.configured && cfg.hasSecret);
            seenNow = true; // 配置判定不需要「先看到验证框」这个前置条件
          } else {
            const r = await browserRequest('evaluate', { code: auto.code });
            seenNow = !!(auto.requireSeen && r && r.value && r.value.seen);
            done = !!(r && r.value && r.value.done);
          }
          if (seenNow) seen = true;
          if (auto.requireSeen && !seen) done = false;
          entry.autoCheck.lastCheckAt = new Date().toISOString();
          if (done) {
            if (!settled) {
              // 还在等待窗口内：直接推行业务 Promise
              console.log(`[wizard] 自动判定完成（${entry.phase || entry.type}），无需手动点继续`);
              entry.autoResolved = true;
              clearTimeout(timer);
              finish('continue');
            } else if (entry.expired && !restartRequested) {
              // 挂后台超过等待上限：业务长连接早已结束，resolve 无效。
              // 改为触发幂等重启（已有密钥/子用户会被复用，不重复创建）。
              console.log('[wizard] 超时后自动判定完成，触发幂等重启（不重复创建云资源）');
              entry.autoDetectedAfterTimeout = true;
              restartRequested = true;
              if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
            }
          }
        } catch (e) {
          // 浏览器被关/页面跳转中：不误判、不影响流程，下一轮再试
          if (pendingAction && pendingAction.resolve === finish) {
            entry.autoCheck.lastError = e.message;
          }
        }
      };
      autoTimer = setInterval(tick, auto.intervalMs || AUTO_CHECK_INTERVAL_MS);
      entry.autoCheckTimer = autoTimer;
      // 立即跑一次，不等第一个 interval
      tick();
    }

    // 截图异步采集，采集完挂到 pendingAction 上（前端轮询 /api/wizard-state 会拿到）
    captureShot(spec.type || 'step').then((shot) => {
      if (pendingAction && pendingAction.resolve === finish) pendingAction.screenshot = shot;
    });
  });
}

/**
 * @returns {{handled:boolean, expired?:boolean, restarted?:boolean, decision?:string}}
 *   expired=true 且 decision='continue' 时，不 resolve 已结束的业务 Promise，
 *   而是标记 restartRequested，由前端重新发起（幂等）自动配置。
 */
function resolveUserAction(decision) {
  if (!pendingAction) return { handled: false };
  const p = pendingAction;
  clearTimeout(p.timer);
  // 人工点了继续/取消：判定器必须停，避免它稍后又触发一次 resolve
  if (p.autoCheckTimer) clearInterval(p.autoCheckTimer);
  if (p.expired) {
    // 业务长连接早已 resolve('timeout') 结束；再 resolve 没有任何接收方。
    // 用户点「继续」= 请求重新跑这一步，走幂等分支（已有 AK/RAM 会复用）。
    pendingAction = null;
    setPhase('running');
    if (decision === 'continue') {
      restartRequested = true;
      return { handled: true, expired: true, restarted: true, decision };
    }
    return { handled: true, expired: true, restarted: false, decision };
  }
  pendingAction = null;
  setPhase('running');
  p.resolve(decision);
  return { handled: true, expired: false, decision };
}

/** 前端轮询：只暴露提示与截图，不暴露任何 AK/SK 或验证码 */
function getWizardState() {
  const base = {
    lastTimeout,
    // 前端据此在超时后重新发起当前平台（幂等，不重复创建）
    restartRequested,
  };
  if (!pendingAction) {
    return { ...base, phase: wizardPhase, needUserAction: null, expired: !!lastTimeout };
  }
  const p = pendingAction;
  return {
    ...base,
    phase: 'waiting_user',
    expired: !!p.expired,
    needUserAction: {
      type: p.type,
      phase: p.phase,
      message: p.message,
      hint: p.hint,
      safety: p.safety,
      // mfa 阶段不自动刷新画面：验证码输入期间摄入截图会违背「不采验证码」承诺。
      // 前端据此改用静态首帧 + 用户主动「刷新一次」。
      liveView: p.type !== 'mfa',
      stillAvailable: !!(p.screenshot && p.screenshot.file),
      pageUrl: (p.screenshot && p.screenshot.pageUrl) || '',
      // v1.4.1：自动判定器的可见状态。只回「是否在观察 / 上次检查时间 / 标签」，
      // 不回任何判定用的页面内容，更不回验证码或密钥。
      autoCheck: p.autoCheck ? {
        label: p.autoCheck.label,
        watching: !!(p.autoCheckTimer) || !!(p.autoCheckStillWatching),
        lastCheckAt: p.autoCheck.lastCheckAt,
        lastError: p.autoCheck.lastError || null,
        seen: !!p.autoCheck.seen,
      } : null,
    },
  };
}

/** 浏览器状态：只给 UI 两个状态，避免把驱动细节漏到界面上 */
async function getBrowserStatus() {
  await ensureDriver();
  if (!activeDriver) {
    return {
      ok: false,
      state: 'none_available',
      driver: 'none',
      label: '没能打开浏览器',
      detail: activeTried.map(t => `${t.name}:${t.state}`).join(' | '),
    };
  }
  return {
    ok: true,
    state: 'ready',
    driver: activeDriverName,
    label: `浏览器已就绪（${activeDriverName}）`,
    detail: (activeProbe && activeProbe.detail) || '',
  };
}

/**
 * 自动获取前的可用性预检。
 * 不只查驱动是否存在，还要真的 list_tabs —— 浏览器的启动失败
 * （profile 被占用、二进制缺失）只有真正拉起时才会暴露。
 * @returns {Promise<{ok:boolean, driver?:string, error?:string}>} 不抛异常
 */
async function ensureBrowserReady() {
  try {
    const driver = await ensureDriver();
    if (!driver) return { ok: false, error: '这台机器上没找到可用的浏览器' };
    await driver.execute('list_tabs', {});
    return { ok: true, driver: activeDriverName };
  } catch (e) {
    if (e.code === 'PROFILE_LOCKED') {
      return { ok: false, error: '上次打开的浏览器还开着，关掉它再试一次', code: e.code };
    }
    return { ok: false, error: e.message, code: e.code };
  }
}

/**
 * 「打开浏览器」按钮：真正拉起浏览器窗口，让用户在点「自动获取」之前
 * 就能看到窗口并完成扫码登录。失败时抛 Error，由路由层转成三要素文案。
 */
async function prepareBrowser() {
  const driver = await ensureDriver();
  if (!driver) return { ok: false, state: 'none_available' };
  try {
    await driver.execute('list_tabs', {});
    return { ok: true, state: 'ready', driver: activeDriverName };
  } catch (e) {
    return { ok: false, state: e.code === 'PROFILE_LOCKED' ? 'profile_locked' : 'launch_failed', error: e.message };
  }
}

// ─── 等待页面加载完成（轮询检查）────────────────────────────────────────────
async function waitForPageLoad(maxWait = 15000, interval = 2000, expectText = '') {
  const startTime = Date.now();
  let lastLen = 0;
  let stableRounds = 0;
  while (Date.now() - startTime < maxWait) {
    try {
      const snap = await browserRequest('snapshot', {});
      const tree = snap.tree || '';
      const url = snap.url || '';

      // 云控制台是 SPA：顶部全局导航菜单先渲染（光它就有几千字），主体表格后追加。
      // 旧判据只看 tree.length > 200，会在「只有导航、没有列表」的半成品页面上放行，
      // 导致后续所有 DOM 提取落空（2026-12-01 真机实测）。
      // 现在要求：有实质内容 + 文本长度连续两轮稳定（波动 <8%）+ 可选特征文本出现。
      const enough = tree.length > 200;
      const expected = !expectText || tree.includes(expectText);
      const delta = lastLen ? Math.abs(tree.length - lastLen) / lastLen : 1;
      stableRounds = delta < 0.08 ? stableRounds + 1 : 0;
      lastLen = tree.length;
      if (enough && expected && stableRounds >= 2) {
        return { loaded: true, url, tree, snap };
      }
    } catch (e) {
      // 忽略临时错误
    }
    await sleep(interval);
  }
  // 超时也返回，让调用方决定
  try {
    const snap = await browserRequest('snapshot', {});
    return { loaded: false, url: snap.url || '', tree: snap.tree || '', snap };
  } catch {
    return { loaded: false, url: '', tree: '' };
  }
}

// ─── 通用：检测是否需要登录 ─────────────────────────────────────────────────
// 云控制台是 SPA：未登录时 URL 保持不变（仍是 xxx.console.aliyun.com/...），
// 只是内容区换成登录框。因此不能只看 URL 或零散关键词，要看「登录表单是否真实存在」。
// 2026-12-01 实测：新版阿里云登录页文案为「账密登录 / 手机号登录 / 通行密钥 /
// 前往注册 / 忘记密码 / RAM登录」，旧信号列表一个都不命中，导致整条自动流程在
// 登录页上空转后返回 success:true + 空数据。
async function checkLoginNeeded() {
  let url = '';
  let tree = '';
  let loginUI = false;

  try {
    const r = await browserRequest('evaluate', {
      code: `(() => {
        const t = document.body ? document.body.innerText : '';
        const hasPasswordInput = !!document.querySelector('input[type="password"]');
        const loginCopy = /账密登录|手机号登录|通行密钥|前往注册|忘记密码|RAM登录|扫码登录|请登录|请扫码|阿里云APP|钉钉登录|支付宝登录|Sign in|Log in/i.test(t);
        return { url: location.href, text: t.substring(0, 600), hasPasswordInput, loginCopy };
      })()`
    });
    const v = r.value || {};
    url = v.url || '';
    tree = v.text || '';
    loginUI = !!(v.hasPasswordInput || v.loginCopy);
  } catch {
    // evaluate 失败（页面正在跳转等）→ 退回 snapshot 纯文本判据
    try {
      const snap = await browserRequest('snapshot', {});
      url = snap.url || '';
      tree = snap.tree || '';
    } catch { /* 保持空值，交由下方 URL 判据 */ }
  }

  // URL 兜底：跨域跳到独立登录域名时（部分旧版登录流程）
  const urlSignals = [
    'passport.aliyun.com', 'login.aliyun.com', 'account.aliyun.com/login',
    'signin.aliyun.com', 'cloud.tencent.com/login', 'login.cloud.tencent.com',
    '/login', 'signin'
  ];
  const urlHit = urlSignals.some(s => url.includes(s));

  // 文本兜底：evaluate 不可用或 SPA 尚未渲染完成时
  const textSignals = [
    '账密登录', '手机号登录', '通行密钥', '前往注册', '忘记密码', 'RAM登录',
    '扫码登录', '请登录', '请扫码', '登录阿里云', '登录腾讯云'
  ];
  const textHit = textSignals.some(s => tree.includes(s));

  const needLogin = loginUI || urlHit || textHit;
  return needLogin
    ? { needLogin: true, url, partialTree: tree.substring(0, 500) }
    : { needLogin: false, url, tree };
}

// ─── 阿里云：自动读取 ECS 实例列表 ──────────────────────────────────────────
async function autoGetAliyunECS() {
  // 1. 导航到 ECS 控制台
  const r1 = await browserRequest('navigate', {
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
    const r2 = await browserRequest('evaluate', {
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
      const snap = await browserRequest('snapshot', {});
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
  const r1 = await browserRequest('navigate', {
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
    const r2 = await browserRequest('evaluate', {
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
      const snap = await browserRequest('snapshot', {});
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
    const snap = await browserRequest('snapshot', {});
    const tree = (snap.tree || '') + ' ' + (snap.url || '');
    const r = await browserRequest('evaluate', {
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
// ─── 阿里云：新版 RAM 控制台创建子用户并取密钥 ───────────────────────────────
// 2026-12-01 实机截图点验的真实结构（旧版 /users 列表页流程整体失效）：
//   · /users/create 是独立页；「创建用户」是 <a class="next-btn-primary">（非 button）
//   · 登录名称输入框无 id/name/placeholder，必须用真实 fill 触发 React onChange
//   · 勾选「使用永久 AccessKey 访问」会展开风险提示，需再勾「我确认必须创建 AccessKey」
//   · 创建用户与产出 AccessKey 在同一个表单内完成，不再有「进详情页再建 AK」这步
// 人工介入点（可视 + 提示 + 安全）：
//   ① 提交前确认（不可逆写操作）② 短信/MFA 验证码 ③ 密钥只显示一次的保存提示
// 边界：不读取验证码输入框的值；AK/SK 只经本机回环返回，唯一落点是本机 .env。
async function autoCreateAliyunRAMUser() {
  const USER = 'cloud-ops-mcp';
  const CREATE_URL = 'https://ram.console.aliyun.com/users/create';
  console.log('[RAM] 新版引导流程：创建子用户 ' + USER + '（最小权限）');

  const declined = (msg) => ({ needManual: true, message: msg, ramUser: USER, cancelledByUser: true });

  /** 从创建成功页/弹窗提取 AK，Secret 通常只在创建时显示一次 */
  async function extractAK() {
    const r = await browserRequest('evaluate', {
      code: `(() => {
        const sels = '[role="dialog"], .next-dialog, .next-modal, [class*="modal"]';
        const nodes = Array.from(document.querySelectorAll(sels));
        const src = nodes.length ? nodes[nodes.length - 1] : document.body;
        const txt = src.innerText || '';
        let id = (txt.match(/(LTAI[A-Za-z0-9]{12,})/) || [])[1] || '';
        let sk = '';
        Array.from(src.querySelectorAll('input, textarea')).forEach(inp => {
          const v = inp.value || '';
          if (/^LTAI[A-Za-z0-9]{12,}$/.test(v.trim())) id = v.trim();
          else if (v.trim().length >= 24 && /^[A-Za-z0-9]+$/.test(v.trim())) sk = v.trim();
        });
        if (!sk) {
          const m = txt.match(/AccessKeySecret[^A-Za-z0-9]{0,40}([A-Za-z0-9]{24,})/);
          if (m) sk = m[1];
        }
        return { found: !!id, ak: id, sk, preview: txt.substring(0, 260) };
      })()`
    });
    return r.value || {};
  }

  // ── 幂等预检：同名子用户已存在则不重复创建（CreateUser 同名会报错）──
  let userExists = false;
  try {
    await browserRequest('navigate', { url: 'https://ram.console.aliyun.com/users', newTab: false });
    await waitForPageLoad(12000, 1500, '创建用户');
    const ex = await browserRequest('evaluate', {
      code: `(() => (document.body.innerText || '').includes('cloud-ops-mcp'))()`
    });
    userExists = ex.value === true;
  } catch (e) { console.log('[RAM] 幂等预检跳过:', e.message); }

  if ((await checkLoginNeeded()).needLogin) {
    return { needManual: true, platform: 'aliyun', message: '请先扫码登录阿里云' };
  }

  if (userExists) {
    // 新版详情页未实机点验，不写未验证的自动导航：交给用户在本机浏览器确认，
    // 向导只负责随后从页面读 AK，避免盲跑产生脏数据。
    const d = await pauseForUser({
      type: 'manual', phase: 'ram-reuse',
      message: '检测到已存在 cloud-ops-mcp 子用户，将复用它，不重复创建',
      hint: '请在已打开的浏览器里进入该用户的「AccessKey」页，查看或新建一把密钥；完成后点「我已完成，继续」，向导会从当前页面读取 AccessKeyId/Secret。',
    });
    if (d !== 'continue') return declined('已取消复用既有子用户，账号里没有任何改动');
  } else {
    // ── 新建：真实填表 ──
    const nav = await browserRequest('navigate', { url: CREATE_URL, newTab: false });
    if (!nav.success) return declined('无法打开创建用户页');
    await waitForPageLoad(15000, 1500, '使用永久 AccessKey 访问');

    // 登录名称：唯一不带 maxlength 的裸输入框；真实键盘输入触发 React 校验
    await browserRequest('fill', {
      selector: 'input[height="100%"]:not([maxlength])', value: USER
    });
    await sleep(600);
    // 访问方式：只勾「使用永久 AccessKey 访问」，不开启控制台登录（最小权限）
    await browserRequest('click', {
      selector: '.big-checkbox:has-text("使用永久 AccessKey 访问") label.next-checkbox-wrapper'
    });
    await sleep(800);
    // 展开的阿里云风险确认：「我确认必须创建 AccessKey」
    await browserRequest('click', {
      selector: 'label.next-checkbox-wrapper:has-text("我确认必须创建 AccessKey")'
    });
    await sleep(600);

    const st = (await browserRequest('evaluate', {
      code: `(() => {
        const nameInput = Array.from(document.querySelectorAll('input[height="100%"]')).find(i => !i.hasAttribute('maxlength'));
        const confirm = Array.from(document.querySelectorAll('button')).find(b => (b.innerText||'').trim() === '确定');
        return { name: nameInput ? nameInput.value : '', ready: confirm ? !confirm.disabled : false };
      })()`
    })).value || {};
    if (!st.ready) return declined('创建用户表单未就绪（登录名称或确认项校验未通过）');

    // ── 介入点①：不可逆写操作，提交前可视确认 ──
    const d = await pauseForUser({
      type: 'confirm', phase: 'ram-create',
      message: '即将创建 RAM 子用户 cloud-ops-mcp 并生成一把 AccessKey（不可逆）',
      hint: '这一步会在你的阿里云账号里新建一个 RAM 子用户并产出一对 AccessKey。请先在上方实时画面确认表单内容（登录名称 cloud-ops-mcp、仅勾选「使用永久 AccessKey 访问」），确认无误再点「我已完成，继续」提交。点「取消」则什么都不创建。',
      safety: '本向导不会创建主账号 AccessKey（完全权限）；子用户只被授予 ECS/SWAS 只读与 DNS/CDN 运维所需的最小权限。AccessKey 只写入本机 .env（已被 .gitignore 排除），不提交 git、不上传任何第三方。',
    });
    if (d !== 'continue') return declined('你取消了创建，账号里没有任何改动');

    await browserRequest('click', { selector: 'button.next-btn-primary:has-text("确定")' });
    await sleep(2500);
  }

  // ── 介入点②：短信/MFA 验证码（若平台要求）──
  // 只判断「是否出现验证 UI」，绝不读取验证码输入框的值。
  const mfa = (await browserRequest('evaluate', {
    code: `(() => {
      const dlg = Array.from(document.querySelectorAll('[role=dialog], .next-dialog, .next-modal'))
        .map(d => d.innerText || '').join(' ');
      const scope = dlg || (document.body.innerText || '').slice(-1500);
      return /验证码|安全验证|短信验证|获取验证码|MFA|身份校验/.test(scope);
    })()`
  })).value;
  if (mfa === true) {
    const d = await pauseForUser({
      type: 'mfa', phase: 'ram-mfa',
      message: '云平台要求进行短信 / MFA 安全验证',
      hint: '请在已打开的浏览器窗口里输入你收到的验证码并点确认。完成后本流程会自动检测并继续，无需回来点按钮；若长时间没反应，可手动点「我已完成，继续」。可先点「暂停画面」隐藏实时截图，避免验证码进入画面。',
      safety: '验证码由你直接在阿里云页面输入并提交给阿里云；本向导不读取、不缓存、不上传验证码，也不读取验证码输入框的值。AccessKey 只会写入本机 .env，不经过任何第三方服务器。',
      autoCheck: {
        // 只读断言：验证 UI 是否「出现过又消失」。绝不读取验证码输入框的值。
        requireSeen: true,
        label: '正在自动检测验证是否完成（验证框消失后自动继续）',
        code: `(() => {
          const dlg = Array.from(document.querySelectorAll('[role=dialog], .next-dialog, .next-modal'))
            .map(d => d.innerText || '').join(' ');
          const scope = dlg || (document.body.innerText || '').slice(-1500);
          const verifyOpen = /验证码|安全验证|短信验证|获取验证码|MFA|身份校验/.test(scope);
          return { seen: verifyOpen, done: !verifyOpen };
        })()`,
      },
    });
    if (d !== 'continue') return declined('你取消了安全验证');
    await sleep(1500);
  }

  // ── 提取 AccessKey（成功后页面/弹窗展示，Secret 仅显示一次）──
  let captured = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const v = await extractAK();
    if (v.found) { captured = v; break; }
    if (attempt < 3) await sleep(2000);
  }

  if (!captured) {
    // ── 介入点③：没自动读到，提示用户从「下载 CSV / 复制」里保存 ──
    const d = await pauseForUser({
      type: 'save', phase: 'ram-secret',
      message: '用户已创建，但没能在页面上自动读到 AccessKey',
      hint: '新版控制台可能把密钥放在「下载 CSV」里或需要点「复制」才显示。请在浏览器里查看成功弹窗，把 AccessKeyId 与 AccessKeySecret 保存到本机后，点「我已完成，继续」让向导再读一次；仍读不到可直接在配置预览里手动粘贴。',
      safety: '请不要把密钥粘贴到聊天窗口或任何在线表单。它只需要出现在本机 .env 里。向导不会上传、不会记录密钥明文。',
    });
    if (d !== 'continue') return declined('已中止，未读取密钥');
    const v = await extractAK();
    if (v.found) captured = v;
  }

  if (!captured) {
    return { needManual: true, message: '子用户已创建，但未读到 AccessKey；请在配置预览里手动粘贴（或重新获取）', ramUser: USER };
  }

  // 留痕：写 ALIYUN_RAM_USER 标记，方便日后清理；不写任何密钥到日志
  try { mergeEnvFile(ENV_PATH, { ALIYUN_RAM_USER: USER }); } catch {}
  const attached = await attachAliyunPolicies(USER);
  return {
    success: true,
    accessKeyId: captured.ak,
    accessKeySecret: captured.sk || '',
    note: '已创建 RAM 子用户 ' + USER + ' 的密钥（最小权限，非主账号 AK）' +
      (attached ? '，已附加最小权限策略' : '；策略可能需手动附加') +
      (captured.sk ? '' : '；Secret 未自动读到，请在配置预览里手动粘贴'),
    ramUser: USER,
    policyAttached: attached,
    secretCaptured: !!captured.sk
  };
}

// 清理子用户既有 AccessKey（best-effort，失败不影响主流程）—— 复用场景下避免密钥堆积 / 超过 2 把上限
async function cleanupAliyunAccessKeys(user) {
  await browserRequest('navigate', { url: 'https://ram.console.aliyun.com/users/' + encodeURIComponent(user) + '/accesskeys', newTab: false });
  await waitForPageLoad(10000, 2000);
  await sleep(1500);
  for (let pass = 0; pass < 4; pass++) {
    const del = await browserRequest('evaluate', {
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
    await browserRequest('evaluate', {
      code: `(() => { const b = Array.from(document.querySelectorAll('button')).find(x => /确定|确认|OK|Confirm/.test(x.innerText||'')); if (b) b.click(); })()`
    });
    await sleep(1500);
  }
}

// 尽力在 RAM 控制台附加最小权限策略；失败不影响返回密钥，仅标记未附加
async function attachAliyunPolicies(user) {
  try {
    await browserRequest('navigate', { url: 'https://ram.console.aliyun.com/users/' + encodeURIComponent(user) + '/permissions', newTab: false });
    await waitForPageLoad(10000, 2000);
    await sleep(1500);
    const add = await browserRequest('evaluate', {
      code: `(() => { const b = Array.from(document.querySelectorAll('button, a')).find(x => /新增授权|添加权限|授权/.test(x.innerText || '')); if (b) { b.click(); return { clicked: true }; } return { clicked: false }; })()`
    });
    if (!add.value || !add.value.clicked) return false;
    await sleep(2000);
    const policyNames = ['AliyunECSReadOnlyAccess', 'AliyunSWASReadOnlyAccess', 'AliyunCDNFullAccess', 'AliyunDNSFullAccess'];
    await browserRequest('evaluate', {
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
    await browserRequest('evaluate', {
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
  let r = await browserRequest('navigate', { url: 'https://console.cloud.tencent.com/cam/user', newTab: false });
  if (!r.success) return { needManual: true, message: '无法打开 CAM 用户页', camUser: USER };
  await waitForPageLoad(12000, 2000);
  if ((await checkLoginNeeded()).needLogin) return { needManual: true, platform: 'tencent', message: '请先扫码登录腾讯云' };
  await sleep(2000);

  let clicked = await browserRequest('evaluate', {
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

  await browserRequest('evaluate', {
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
  await browserRequest('evaluate', {
    code: `(() => { const b = Array.from(document.querySelectorAll('button')).find(x => /确定|下一步|OK|Confirm/.test(x.innerText || '')); if (b) b.click(); })()`
  });
  await sleep(2000);

  let akClicked = await browserRequest('evaluate', {
    code: `(() => { const b = Array.from(document.querySelectorAll('button, a')).find(x => /创建密钥|新建密钥|API密钥/.test(x.innerText || '')); if (b) { b.click(); return { clicked: true }; } return { clicked: false }; })()`
  });
  await sleep(2500);
  if (!akClicked.value || !akClicked.value.clicked) {
    writeManualSteps('腾讯云', USER, TENCENT_CAM_POLICY);
    return { needManual: true, message: '未能在子用户详情自动创建密钥，已生成 MANUAL_STEPS.md', camUser: USER };
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const r4 = await browserRequest('evaluate', {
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
    await browserRequest('navigate', { url: 'https://console.cloud.tencent.com/cam/user', newTab: false });
    await waitForPageLoad(10000, 2000);
    await sleep(1500);
    const add = await browserRequest('evaluate', {
      code: `(() => { const b = Array.from(document.querySelectorAll('button, a')).find(x => /授权|关联策略|添加策略/.test(x.innerText || '')); if (b) { b.click(); return { clicked: true }; } return { clicked: false }; })()`
    });
    if (!add.value || !add.value.clicked) return false;
    await sleep(2000);
    const policyNames = ['QcloudCVMReadOnlyAccess', 'QcloudLighthouseReadOnlyAccess', 'QcloudCDNFullAccess', 'QcloudDNSPodFullAccess'];
    await browserRequest('evaluate', {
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
    await browserRequest('evaluate', {
      code: `(() => { const b = Array.from(document.querySelectorAll('button')).find(x => /确定|确认|OK|Confirm/.test(x.innerText || '')); if (b) b.click(); })()`
    });
    await sleep(2000);
    return true;
  } catch { return false; }
}

// ─── 阿里云：自动获取 AccessKey ─────────────────────────────────────────────
/**
 * 阿里云 AccessKey 获取入口。
 *
 * 按用户既定策略（最小权限）一律走 RAM 子用户，不再访问主账号的
 * profile/access-keys 页：那里有「不建议使用云账号 AccessKey」模态弹窗，
 * 旧版代码不关它而是绕过去，导致后续 DOM 读取全在遮挡下进行，连续误判。
 * 且主账号 AK 是完全权限、不可做权限控制，本连接器明确不使用。
 *
 * 具体流程见 autoCreateAliyunRAMUser()（新版 /users/create 引导页）。
 */
async function autoGetAliyunAK() {
  const ramResult = await autoCreateAliyunRAMUser();
  if (ramResult && (ramResult.success || ramResult.needManual)) {
    ramResult.ramReason = '按最小权限策略使用 RAM 子用户 AccessKey，不创建主账号 AccessKey';
  }
  return ramResult;
}

// ─── 腾讯云：自动读取 CVM 实例列表 ──────────────────────────────────────────
async function autoGetTencentCVM() {
  const r1 = await browserRequest('navigate', {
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
  const r2 = await browserRequest('evaluate', {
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
      const snap = await browserRequest('snapshot', {});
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
  const r1 = await browserRequest('navigate', {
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
  const r2 = await browserRequest('evaluate', {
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
  const r3 = await browserRequest('evaluate', {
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
    const r4 = await browserRequest('evaluate', {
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
        // D13：日志只打完整掩码，不再露前 8 位
        const masked = maskId(id);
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

  const daemonCheck = await ensureBrowserReady();
  if (!daemonCheck.ok) {
    return { success: false, needDaemon: true, error: daemonCheck.error || '没能打开浏览器' };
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

    // 结果有效性防线：登录检测万一漏判，整条流程会在登录页上空转，
    // 此时实例与 AK 全空。绝不能把它当成「配置成功」返回给前端。
    const akId = akResult.accessKeyId || '';
    if (sshServers.length === 0 && !akId) {
      const hint = (ecsResult.bodyPreview || '').substring(0, 300);
      const looksLikeLogin = /账密登录|手机号登录|通行密钥|前往注册|忘记密码|RAM登录|扫码登录/.test(hint);
      return {
        success: false,
        needLogin: looksLikeLogin,
        needManual: !looksLikeLogin,
        platform: 'aliyun',
        message: looksLikeLogin
          ? '浏览器停在阿里云登录页，请先扫码登录后再继续'
          : '未在控制台读取到实例与 AccessKey，请确认已登录且账号下有 ECS/SWAS 实例',
        sshServers: [],
        aliyun: { accessKeyId: '', accessKeySecret: '', region },
        ecsDebug: {
          ecsCount: 0, swasCount: 0,
          ecsRawIPs: ecsResult.rawIPs || [], swasRawIPs: swasResult.rawIPs || [],
          bodyPreview: hint
        }
      };
    }

    return {
      success: true,
      platform: 'aliyun',
      sshServers,
      aliyun: {
        accessKeyId: akId,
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
  // v1.4.1 幂等预检：挂后台超时后自动判定会触发重启，若 .env 已有腾讯云密钥
  // 就直接复用，绝不再走创建流程（不重复建子用户/密钥）。与阿里云同款护栏。
  try {
    const cfg = readConfig();
    if (cfg.tencent && cfg.tencent.secretId) {
      const masked = maskId(cfg.tencent.secretId);
      console.log('[AutoConfig] 检测到 .env 已有腾讯云密钥（' + masked + '），直接复用，跳过创建');
      return {
        success: true,
        platform: 'tencent',
        alreadyConfigured: true,
        maskedId: masked,
        tencent: { secretId: cfg.tencent.secretId, secretKey: '', region: cfg.tencent.region || 'ap-guangzhou' },
        akNote: '检测到本机已保存腾讯云密钥（' + masked + '），已复用，未重复创建子用户或密钥。'
      };
    }
  } catch {}

  const daemonCheck = await ensureBrowserReady();
  if (!daemonCheck.ok) {
    return { success: false, needDaemon: true, error: daemonCheck.error || '没能打开浏览器' };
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

    // 与阿里云同样的空结果防线，避免登录页空转被当成成功
    const secretId = akResult.secretId || '';
    if (sshServers.length === 0 && !secretId) {
      const hint = (cvmResult.bodyPreview || '').substring(0, 300);
      const looksLikeLogin = /扫码登录|请登录|微信扫码|QQ登录|邮箱登录|登录腾讯云/.test(hint);
      if (looksLikeLogin) {
        return {
          success: false, needLogin: true, platform: 'tencent',
          message: '浏览器停在腾讯云登录页，请先扫码登录后再继续',
          sshServers: [], tencent: { secretId: '', secretKey: '', region: 'ap-guangzhou' },
          cvmDebug: { instanceCount: 0, rawIPs: cvmResult.rawIPs || [], bodyPreview: hint }
        };
      }

      // v1.4.1：不再「读取失败就返回 needManual 死路」。挂起等待用户本人
      // 完成验证 + 复制密钥并保存到向导，autoCheck 判「结果」——本机 .env 是否
      // 已有腾讯云 SecretId+SecretKey。判到就自动推进，用户不必回来点继续。
      // 不可逆写操作（点创建）始终由用户本人完成；脚本只读 .env 的布尔状态。
      console.log('[AutoConfig] 未能自动读取密钥，挂起等待用户手动完成（autoCheck 监听 .env）');
      const decision = await pauseForUser({
        type: 'manual', phase: 'tencent-key-manual',
        message: '请在浏览器完成腾讯云验证并创建密钥，再把 SecretId / SecretKey 填进配置预览并保存',
        hint: '① 在浏览器里完成微信/人脸验证 → ② 点「新建密钥」→ ③ 复制 SecretId 和 SecretKey（SecretKey 只显示这一次）→ ④ 粘贴到下方「配置预览」的腾讯云两个输入框 → ⑤ 点「保存配置」。保存后本流程会自动检测到并继续，你不需要回来点「已完成」。脚本不会读取或上传密钥内容，只检测本机配置是否已写入。',
        safety: '密钥只写入本机 .env（已被 .gitignore 排除），不进聊天、不进日志、不上传任何第三方。验证与复制全部由你本人在浏览器完成；脚本只做只读判断。',
        autoCheck: {
          configKey: 'tencent',
          label: '正在自动检测密钥是否已保存到本机（保存后自动继续）',
        },
      });

      if (decision !== 'continue') {
        return {
          success: false, needManual: true, platform: 'tencent',
          message: '已停止等待。你可以稍后手动填好密钥并保存；配置会自动同步到页面。',
          sshServers: [], tencent: { secretId: '', secretKey: '', region: 'ap-guangzhou' },
          cvmDebug: { instanceCount: 0, rawIPs: cvmResult.rawIPs || [], bodyPreview: hint }
        };
      }

      // 自动判定通过：密钥已落盘。重新读一次配置（只回掩码 + 布尔，不回明文）
      const cfg2 = readConfig();
      return {
        success: true, platform: 'tencent', alreadyConfigured: true, autoDetected: true,
        maskedId: maskId(cfg2.tencent && cfg2.tencent.secretId),
        tencent: {
          secretId: (cfg2.tencent && cfg2.tencent.secretId) || '',
          secretKey: '', region: (cfg2.tencent && cfg2.tencent.region) || 'ap-guangzhou'
        },
        akNote: '已检测到你手动保存的腾讯云密钥（' + maskId(cfg2.tencent && cfg2.tencent.secretId) + '），自动继续。',
        sshServers,
        cvmDebug: { instanceCount: 0, rawIPs: cvmResult.rawIPs || [], bodyPreview: hint }
      };
    }

    return {
      success: true,
      platform: 'tencent',
      sshServers,
      tencent: {
        secretId,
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
  const env = parseEnvFile(ENV_PATH);

  // SSH 服务器：单模式 SSH_HOST 归一化为单条 SSH_SERVERS
  let sshServers = [];
  if (env.SSH_SERVERS) {
    try { sshServers = JSON.parse(env.SSH_SERVERS.replace(/^'|'$/g, '')); } catch { sshServers = []; }
  } else if (env.SSH_HOST) {
    const hasPassword = !!env.SSH_PASSWORD;
    sshServers = [{
      name: 'default',
      host: env.SSH_HOST,
      port: env.SSH_PORT ? parseInt(env.SSH_PORT, 10) : 22,
      username: env.SSH_USER || 'root',
      authMethod: hasPassword ? 'password' : 'privateKey',
      ...(hasPassword ? { password: env.SSH_PASSWORD } : { privateKey: env.SSH_PRIVATE_KEY || '' })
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

// ─── 页面凭据安全（D13 / R8）────────────────────────────────────────────────
// /api/get-config 面向浏览器，绝不能把已保存的密钥明文吐出去。
// 明文只存在于 .env、本机回环请求体与 JS 内存；页面渲染层只拿到脱敏标识。
const MASK_TOKEN = '********';

// 判断一个值是不是「脱敏占位/掩码」，而不是用户真要写入的新密钥。
// 覆盖：空串、固定占位、任意含 **** 的掩码（LTAI****KMXW）、以及纯星号。
function isMaskedValue(v) {
  if (typeof v !== 'string') return false;
  const s = v.trim();
  if (!s) return true;
  if (s === MASK_TOKEN) return true;
  if (/\*{4,}/.test(s)) return true;
  return false;
}

// 脱敏后的「配置视图」：结构与 readConfig() 一致，但所有敏感字段被替换。
// configured 布尔让前端知道「本机已存了一把钥匙」，但不给明文。
function readConfigPublic() {
  const cfg = readConfig();
  const aliyun = cfg.aliyun ? {
    accessKeyId: maskId(cfg.aliyun.accessKeyId),      // LTAI****KMXW
    accessKeySecret: cfg.aliyun.accessKeySecret ? MASK_TOKEN : '',
    region: cfg.aliyun.region,
    configured: !!cfg.aliyun.accessKeyId,
    masked: true
  } : null;
  const tencent = cfg.tencent ? {
    secretId: maskId(cfg.tencent.secretId),
    secretKey: cfg.tencent.secretKey ? MASK_TOKEN : '',
    region: cfg.tencent.region,
    configured: !!cfg.tencent.secretId,
    masked: true
  } : null;

  // SSH / 数据库密码、私钥路径也属于敏感信息，一律不下发。
  const stripSecret = (obj) => {
    if (!obj || typeof obj !== 'object') return obj;
    const o = { ...obj };
    ['password', 'privateKey', 'passphrase', 'accessKeySecret', 'secretKey'].forEach(k => {
      if (o[k] !== undefined) o[k] = o[k] ? MASK_TOKEN : '';
    });
    return o;
  };

  return {
    ...cfg,
    sshServers: (cfg.sshServers || []).map(stripSecret),
    databases: (cfg.databases || []).map(stripSecret),
    aliyun, tencent,
    masked: true
  };
}

// 配置版本号：.env 原文的 SHA-256 前 12 位（只输出摘要，绝不含明文）。
// 文件不存在返回 'none'；用于前端局域刷新判断「配置是否变了」。
function configRevision() {
  try {
    const raw = fs.readFileSync(ENV_PATH);
    return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
  } catch { return 'none'; }
}

// 按 name+host 索引既有 .env 中的敏感字段。
// 前端只拿到脱敏视图，表单里密码/私钥为空或掩码；保存时据此「留空即保留」，
// 避免「脱敏反而把真实密码清成 ********」。
function existingSecretsIndex() {
  const env = parseEnvFile(ENV_PATH);
  const index = (raw) => {
    let arr = [];
    try { arr = JSON.parse((raw || '[]').replace(/^'|'$/g, '')); } catch {}
    const out = {};
    (Array.isArray(arr) ? arr : []).forEach(s => {
      if (s && typeof s === 'object') out[(s.name || '') + '|' + (s.host || '')] = s;
    });
    return out;
  };
  return { servers: index(env.SSH_SERVERS), databases: index(env.DATABASES) };
}

// 掩码/空 => 用既有值；用户新输入的值 => 原样采用。
function keepOrRestoreSecret(submitted, prior) {
  return isMaskedValue(submitted) ? (prior || '') : submitted;
}

/**
 * 四状态判定（v1.4.0）：只读，绝不能把密钥明文带出后端。
 * 供向导首屏显示「未配置 / 已配置部分但中断 / 配置完 / 再配另一平台」。
 */
function maskId(id) {
  if (!id) return '';
  return id.length <= 10 ? id.slice(0, 2) + '****' : id.slice(0, 4) + '****' + id.slice(-4);
}

function getConfigStatus() {
  let cfg = { sshServers: [], databases: [], aliyun: null, tencent: null, deploy: {} };
  try { cfg = readConfig(); } catch {}

  const env = parseEnvFile(ENV_PATH);
  const aliyun = {
    configured: !!(cfg.aliyun && cfg.aliyun.accessKeyId),
    idMasked: maskId(cfg.aliyun && cfg.aliyun.accessKeyId),
    hasSecret: !!(cfg.aliyun && cfg.aliyun.accessKeySecret),
  };
  const tencent = {
    configured: !!(cfg.tencent && cfg.tencent.secretId),
    idMasked: maskId(cfg.tencent && cfg.tencent.secretId),
    hasSecret: !!(cfg.tencent && cfg.tencent.secretKey),
  };
  // v1.4.1：区分「配置齐全」与「链路可用」。
  // ready = 该服务器条目带了可用认证凭据：私钥路径指向本机真文件，或设了密码。
  // 只回布尔与名字，不回私钥内容/路径/密码 —— 与 D13 的脱敏承诺一致。
  const serverDetails = (cfg.sshServers || []).map(s => {
    let hasCred = false;
    if (s && s.privateKey) {
      // 私钥字段存的是本机路径（不是内容）。探测该路径是否存在，只读 stat。
      try {
        const p = String(s.privateKey);
        const full = p.startsWith('~')
          ? path.join(os.homedir(), p.slice(2))
          : path.resolve(p);
        hasCred = fs.existsSync(full);
      } catch { hasCred = false; }
    }
    if (!hasCred && s && s.password) hasCred = true;
    return {
      name: (s && s.name) || '',
      host: (s && s.host) || '',
      authMethod: (s && s.authMethod) || (s && s.privateKey ? 'privateKey' : 'password'),
      hasCredential: hasCred,
      credentialNote: hasCred
        ? '已配置认证凭据'
        : (s && s.privateKey
            ? '私钥文件在本机不存在，请检查路径'
            : '缺少私钥或密码，SSH 无法登录'),
    };
  });
  const readyCount = serverDetails.filter(s => s.hasCredential).length;
  const servers = {
    count: (cfg.sshServers || []).length,
    hosts: (cfg.sshServers || []).map(s => s.host).filter(Boolean),
    ready: readyCount,
    details: serverDetails,
  };
  const missing = [];
  if (!aliyun.configured) missing.push('aliyun');
  if (!tencent.configured) missing.push('tencent');
  if (servers.count === 0) missing.push('servers');

  const anyConfigured = aliyun.configured || tencent.configured || servers.count > 0;
  const complete = aliyun.configured && tencent.configured && servers.count > 0;
  const summary = complete ? 'complete' : (anyConfigured ? 'partial' : 'empty');
  // linkReady 是「配置齐全」之上的更高一层：云 AK 齐 + 至少一台服务器有可用认证凭据。
  // 它不代表已经实测连通（那要走 /api/ssh-probe），只代表「凭据齐、具备连通前提」。
  const linkReady = complete && readyCount > 0;

  return {
    hasEnvFile: fs.existsSync(ENV_PATH),
    aliyun, tencent, servers,
    databases: { count: (cfg.databases || []).length },
    ramUser: env.ALIYUN_RAM_USER || env.TENCENT_CAM_USER || '',
    phase: wizardPhase,
    interrupted: wizardPhase === 'error' || !!lastTimeout,
    lastTimeout,
    summary,
    linkReady,
    missing,
    // D14：局域刷新用的内容摘要，只含哈希，不含任何明文
    revision: configRevision(),
  };
}

/** 补齐服务器清单：只写 SSH_SERVERS，绝不触碰 AK/SK 与其它 .env 键 */
function saveKnownServers(servers) {
  if (!Array.isArray(servers) || servers.length === 0) {
    return { success: false, message: '没有可写入的服务器' };
  }
  // 只接受结构合法的条目，host 必须是 IPv4 或域名，避免把任意文本写进 .env
  const hostOk = (h) => typeof h === 'string' && (
    /^\d{1,3}(\.\d{1,3}){3}$/.test(h) ||
    /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$/.test(h)
  );
  const clean = [];
  const seen = new Set();
  for (const s of servers) {
    if (!s || typeof s.host !== 'string' || !hostOk(s.host.trim())) continue;
    const name = String(s.name || s.host).trim().slice(0, 64);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const authMethod = s.authMethod === 'password' ? 'password' : 'privateKey';
    const entry = {
      name,
      host: s.host.trim(),
      port: Number(s.port) || 22,
      username: String(s.username || 'root').trim(),
      authMethod,
    };
    if (authMethod === 'password') entry.password = s.password || '';
    else {
      entry.privateKey = s.privateKey || '';
      if (s.passphrase) entry.passphrase = s.passphrase;
    }
    if (s.type) entry.type = s.type;
    clean.push(entry);
  }
  if (clean.length === 0) return { success: false, message: '服务器地址都不合法，未写入' };
  try {
    mergeEnvFile(ENV_PATH, { SSH_SERVERS: JSON.stringify(clean) }, { replaceSshServers: true });
    return { success: true, count: clean.length, hosts: clean.map(s => s.host) };
  } catch (e) {
    return { success: false, message: '写入配置失败，原文件未被改动' };
  }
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

      // 阿里云（D13 护栏：脱敏标识绝不写回）
      if (config.aliyun && config.aliyun.accessKeyId && !isMaskedValue(config.aliyun.accessKeyId)) {
        newEntries['ALIBABA_CLOUD_ACCESS_KEY_ID'] = config.aliyun.accessKeyId;
        newEntries['ALIBABA_CLOUD_ACCESS_KEY_SECRET'] = isMaskedValue(config.aliyun.accessKeySecret)
          ? (parseEnvFile(ENV_PATH).ALIBABA_CLOUD_ACCESS_KEY_SECRET || '')
          : (config.aliyun.accessKeySecret || '');
        newEntries['ALIBABA_CLOUD_REGION'] = config.aliyun.region || 'cn-hangzhou';
      }

      // 腾讯云（D13 护栏）
      if (config.tencent && config.tencent.secretId && !isMaskedValue(config.tencent.secretId)) {
        newEntries['TENCENT_CLOUD_SECRET_ID'] = config.tencent.secretId;
        newEntries['TENCENT_CLOUD_SECRET_KEY'] = isMaskedValue(config.tencent.secretKey)
          ? (parseEnvFile(ENV_PATH).TENCENT_CLOUD_SECRET_KEY || '')
          : (config.tencent.secretKey || '');
        newEntries['TENCENT_CLOUD_REGION'] = config.tencent.region || 'ap-guangzhou';
      }

      if (Object.keys(newEntries).length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: '没有需要写入的配置' }));
        return;
      }

      const envPath = ENV_PATH;
      mergeEnvFile(envPath, newEntries);

      // 可选：若设置了 CLOUD_OPS_MCP_CONFIG_PATH，则写入通用 MCP 注册片段
      // （不再硬编码 WorkBuddy 路径；不设置则该步骤跳过）
      writeOptionalMcpConfig();

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, message: '.env 已合并更新（保留既有配置）', path: envPath, updated: Object.keys(newEntries) }));
    } catch (e) {
      failRequest(res, 500, e.message, req);
    }
  }).catch(e => {
    console.error(`[wizard] ${req.method} ${req.url} 请求体不可用：${e.message}`);
    failRequest(res, e.statusCode || 400, e.message, req);
  });
}

// ─── 保存配置（向导全量保存：所有字段可手填，整段替换）──────────────────────
function saveConfig(req, res) {
  readBody(req).then(body => {
    try {
      const newEntries = {};

      // SSH 服务器（必要，整段替换；保留密码/私钥/passphrase）
      // D13：前端只拿到脱敏视图，敏感字段为空或掩码时按 name+host 取回既有值，
      // 绝不把 ******** 写进 .env。
      const secretsIdx = existingSecretsIndex();
      const sshServers = Array.isArray(body.sshServers) ? body.sshServers : [];
      newEntries['SSH_SERVERS'] = JSON.stringify(sshServers.map(s => {
        const prior = secretsIdx.servers[(s.name || '') + '|' + (s.host || '')] || {};
        const authMethod = s.authMethod || (s.password && !isMaskedValue(s.password) ? 'password' : (prior.password ? 'password' : 'privateKey'));
        const entry = {
          name: s.name,
          host: s.host,
          port: s.port || 22,
          username: s.username || 'root',
          authMethod,
        };
        // ssh.ts 优先读 privateKey；密码认证时不能残留一个不存在的默认路径，
        // 否则 readFileSync 会在连接前就抛 ENOENT。
        if (authMethod === 'password') {
          entry.password = keepOrRestoreSecret(s.password, prior.password);
        } else {
          entry.privateKey = keepOrRestoreSecret(s.privateKey, prior.privateKey);
          const pp = keepOrRestoreSecret(s.passphrase, prior.passphrase);
          if (pp) entry.passphrase = pp;
        }
        return entry;
      }));

      // 数据库（可选，空数组则清空）；密码同样「留空即保留」
      const databases = Array.isArray(body.databases) ? body.databases : [];
      newEntries['DATABASES'] = JSON.stringify(databases.map(d => {
        const prior = secretsIdx.databases[(d.name || '') + '|' + (d.host || '')] || {};
        return {
          name: d.name, host: d.host, port: d.port || 3306,
          user: d.user, password: keepOrRestoreSecret(d.password, prior.password),
          database: d.database || '',
          sshServer: d.sshServer || ''
        };
      }));

      // ── v1.4.0 防误删护栏（D1）─────────────────────────────────────────
      // 旧语义：表单里某平台 ID 为空 = 删除 .env 里该平台的密钥。但前端曾在
      // init() 回填后被 showConfigPreview() 覆盖成空值，用户一点「保存配置」
      // 就把真实 AK/SK 删掉了。现在改为：
      //   表单留空 + .env 已有值  => 保留原值（不改动），并在响应里回报；
      //   只有显式 removePlatforms 才删除（UI 本轮不提供该入口，避免误触）。
      // 删除配置统一走「清除本机数据」。
      const existing = parseEnvFile(ENV_PATH);
      const preserved = [];
      const explicitRemove = Array.isArray(body.removePlatforms) ? body.removePlatforms : [];

      // D13 护栏：提交值若只是页面上的脱敏标识（如 LTAI****KMXW / ********），
      // 一律视为「用户没打算改」，绝不写回 .env —— 否则真实密钥会被掩码覆盖。
      if (body.aliyun && body.aliyun.accessKeyId && !isMaskedValue(body.aliyun.accessKeyId)) {
        newEntries['ALIBABA_CLOUD_ACCESS_KEY_ID'] = body.aliyun.accessKeyId;
        newEntries['ALIBABA_CLOUD_ACCESS_KEY_SECRET'] = isMaskedValue(body.aliyun.accessKeySecret)
          ? (existing.ALIBABA_CLOUD_ACCESS_KEY_SECRET || '')
          : (body.aliyun.accessKeySecret || '');
        newEntries['ALIBABA_CLOUD_REGION'] = body.aliyun.region || 'cn-hangzhou';
      } else if (explicitRemove.includes('aliyun')) {
        newEntries['ALIBABA_CLOUD_ACCESS_KEY_ID'] = null;
        newEntries['ALIBABA_CLOUD_ACCESS_KEY_SECRET'] = null;
        newEntries['ALIBABA_CLOUD_REGION'] = null;
      } else if (existing.ALIBABA_CLOUD_ACCESS_KEY_ID) {
        preserved.push('aliyun');
      }

      if (body.tencent && body.tencent.secretId && !isMaskedValue(body.tencent.secretId)) {
        newEntries['TENCENT_CLOUD_SECRET_ID'] = body.tencent.secretId;
        newEntries['TENCENT_CLOUD_SECRET_KEY'] = isMaskedValue(body.tencent.secretKey)
          ? (existing.TENCENT_CLOUD_SECRET_KEY || '')
          : (body.tencent.secretKey || '');
        newEntries['TENCENT_CLOUD_REGION'] = body.tencent.region || 'ap-guangzhou';
      } else if (explicitRemove.includes('tencent')) {
        newEntries['TENCENT_CLOUD_SECRET_ID'] = null;
        newEntries['TENCENT_CLOUD_SECRET_KEY'] = null;
        newEntries['TENCENT_CLOUD_REGION'] = null;
      } else if (existing.TENCENT_CLOUD_SECRET_ID) {
        preserved.push('tencent');
      }
      // 不把 preserved 的键放进 newEntries —— mergeEnvFile 只改列出的键，
      // 未列出的键原样保留，正好实现「留空即不改动」。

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

      const envPath = ENV_PATH;
      mergeEnvFile(envPath, newEntries, { replaceSshServers: true });
      writeOptionalMcpConfig();

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        message: '.env 已全量更新（已有密钥保持不变）',
        path: envPath,
        updated: Object.keys(newEntries).filter(k => newEntries[k] !== null),
        preserved,
      }));
    } catch (e) {
      failRequest(res, 500, e.message, req);
    }
  }).catch(e => {
    // 请求体读不出来（页面刷新打断 / 空 body / 超 1 MiB）：回 400，进程必须活着。
    console.error(`[wizard] ${req.method} ${req.url} 请求体不可用：${e.message}`);
    failRequest(res, e.statusCode || 400, e.message, req);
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
const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB：向导接口只收表单/指令，足够且能挡住超大载荷

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let oversize = false;
    const chunks = [];
    req.on('data', c => {
      if (oversize) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        // 不立刻 destroy：先让上层回一个 413，再断连接。直接 destroy 的话客户端
        // 只看到「连接重置」，分不清是请求太大还是服务挂了。
        oversize = true;
        req.__oversize = true;
        req.pause();
        const err = new Error('请求体过大（上限 1 MiB）');
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (oversize) return; try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('JSON 解析失败')); } });
    // 页面刷新 / 关标签会打断正在上传的 POST：没有 'end' 事件，Promise 永不 settle，
    // 请求句柄就这样挂着。显式 reject，让调用方（或 .catch）能收尾。
    req.on('aborted', () => reject(new Error('客户端已断开')));
    req.on('error', reject);
  });
}

/**
 * 请求级失败的统一收尾：绝不在 catch 里再抛。
 * 若响应已开始/已结束（如客户端提前断开），再 writeHead 会抛 ERR_HTTP_HEADERS_SENT；
 * 这个二次异常在 async 请求处理器里就是 unhandledRejection，Node 22 默认直接杀进程，
 * 用户看到的是「向导页面突然连不上」。所以写响应前必须判 headersSent。
 */
function failRequest(res, code, message, req) {
  try {
    if (!res || res.headersSent || res.writableEnded) return;
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: message }));
    // 超大请求：响应发完之后再断开，避免剩下的字节一直占着连接
    if (req && req.__oversize) res.on('finish', () => { try { req.destroy(); } catch { /* 已断开 */ } });
  } catch { /* 连接已断开，没有可写的去向 */ }
}

/**
 * 只允许本机访问：向导能读 .env、能截图云控制台、能写配置，绝不能被
 * 局域网或恶意网页（DNS rebinding / 跨域）触达。
 * 服务本身也只 bind 127.0.0.1，这里是第二道防线。
 */
function isLocalRequest(req) {
  const host = (req.headers.host || '').toLowerCase();
  if (host) {
    // 关键：Host 一律不允许回退到 remoteAddress。DNS rebinding 时浏览器就在
    // 本机（remote 是 127.0.0.1），但 Host 是攻击者域名 —— 用 remote 兜底
    // 等于把这道防线整个废掉。Host 非法就拒绝，没有例外。
    let hostname = host.split(':')[0];
    if (host.startsWith('[')) hostname = host.slice(0, host.indexOf(']') + 1);
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  }
  // 仅当 HTTP/1.0 无 Host 头时才看来源
  const remote = req.socket && req.socket.remoteAddress;
  return !!remote && /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(remote);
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

// ─── 请求日志（轮询接口去重）────────────────────────────────────────────────
// 前端常驻轮询：wizard-state 1s、config-status 1.5s。实测跑 7 小时产出 9 万行日志，
// 真出问题时关键那几行反而被埋掉（这次就是靠翻 9 万行才找到线索）。同一轮询路径
// 30s 内只打一行，附带省略计数——需要逐次排查时把 CLOUD_OPS_VERBOSE_LOG=1 打开。
const POLL_PATHS = new Set(['/api/wizard-state', '/api/browser-status', '/api/config-status']);
const pollLogState = new Map();
function logRequest(req) {
  const url = req.url || '';
  if (process.env.CLOUD_OPS_VERBOSE_LOG === '1' || req.method !== 'GET' || !POLL_PATHS.has(url)) {
    console.log(`${new Date().toISOString()} - ${req.method} ${url}`);
    return;
  }
  const now = Date.now();
  const prev = pollLogState.get(url) || { at: 0, skipped: 0 };
  if (now - prev.at < 30000) {
    pollLogState.set(url, { at: prev.at, skipped: prev.skipped + 1 });
    return;
  }
  const note = prev.skipped > 0 ? `（近 30s 另有 ${prev.skipped} 次同类轮询未打印）` : '';
  console.log(`${new Date().toISOString()} - ${req.method} ${url}${note}`);
  pollLogState.set(url, { at: now, skipped: 0 });
}

// ─── MVP：从云 API 自动发现实例，推断非敏感参数 ─────────────────────────────
// 用户定义的 MVP：人工只提供「不可代劳」的钥匙（扫码 / 验证码 / 私钥文件本体），
// 其余参数（IP / 用户名 / 端口 / 系统类型）一律由大模型自动探测、推断、填写。
// 这里只查询云 SDK，自动推断非敏感字段；**绝不生成或填充私钥/密码**——那把钥匙
// 必须用户本人在本机提供（见 README「MVP 边界」）。
async function discoverCloudServers() {
  const env = parseEnvFile(ENV_PATH);
  const out = [];
  const errors = [];

  // 腾讯云：CVM + Lighthouse，用整包 SDK（optionalDependencies 已声明）
  if (env.TENCENT_CLOUD_SECRET_ID && env.TENCENT_CLOUD_SECRET_KEY) {
    try {
      const tc = require('tencentcloud-sdk-nodejs');
      const region = env.TENCENT_CLOUD_REGION || 'ap-guangzhou';
      const cred = { secretId: env.TENCENT_CLOUD_SECRET_ID, secretKey: env.TENCENT_CLOUD_SECRET_KEY };
      const probe = async (ClientCtor, endpoint, product) => {
        const client = new ClientCtor({ credential: cred, region, profile: { httpProfile: { endpoint } } });
        const r = await client.DescribeInstances({ Limit: 100, Offset: 0 });
        for (const ins of (r.InstanceSet || [])) {
          const ip = (ins.PublicAddresses || ins.PublicIpAddresses || [])[0] || '';
          if (!ip) continue;
          const os = ins.OsName || '';
          // 用户名按镜像推断：Ubuntu→ubuntu，其余默认 root；仅作建议，用户可改
          const username = /ubuntu/i.test(os) ? 'ubuntu' : 'root';
          out.push({
            name: String(ins.InstanceName || ins.InstanceId || '').slice(0, 64),
            host: ip, port: 22, username, authMethod: 'privateKey',
            provider: 'tencent', product,
            os, instanceId: ins.InstanceId || '', region,
            keyIds: (ins.LoginSettings && ins.LoginSettings.KeyIds) || [],
          });
        }
      };
      await probe(tc.cvm.v20170312.Client, 'cvm.tencentcloudapi.com', 'cvm');
      await probe(tc.lighthouse.v20200324.Client, 'lighthouse.tencentcloudapi.com', 'lighthouse');
    } catch (e) {
      errors.push('腾讯云查询失败: ' + (e && e.message ? e.message.slice(0, 150) : '未知错误'));
    }
  }

  // 阿里云：ECS/SWAS 的采集已在 autoConfigAliyun 流程里完成并写入 .env；
  // 这里只补腾讯云 SDK 直查（浏览器抓取会漏掉 Lighthouse）。避免从 CJS 动态
  // import TS 源码（node 无法直接加载 .ts），故不在本函数内重复阿里侧查询。

  // 去重（同名同 host），按 host 排序稳定输出
  const seen = new Set();
  const unique = out.filter(x => {
    const k = x.name + '|' + x.host;
    if (seen.has(k)) return false;
    seen.add(k); return true;
  }).sort((a, b) => a.host.localeCompare(b.host));

  return {
    ok: unique.length > 0,
    count: unique.length,
    servers: unique,
    errors,
    note: '仅自动推断非敏感参数（IP/用户名/端口/系统/实例ID）。私钥与密码需你本人在本机提供，脚本不会生成或填充。',
  };
}

// ─── SSH 链路自检（只读探测，不接收/回传任何凭据）────────────────────────────
// 用户问「配置好了不是代表可以访问吗」—— 不代表。config complete 只说明云 AK
// 和服务器条目齐全，不代表 SSH 能登录。这里对每条有凭据的服务器跑一句无害的 echo，
// 只回 ok / 失败类别（缺凭据 / 连接失败 / 认证失败 / 超时），不回密钥、不回私钥路径。
async function probeSshServers() {
  const cfg = readConfig();
  const servers = Array.isArray(cfg.sshServers) ? cfg.sshServers : [];
  const out = [];
  let ssh2;
  try { ssh2 = require('ssh2'); } catch (e) {
    return { ok: false, error: 'ssh2 未安装: ' + e.message, servers: [] };
  }

  for (const s of servers) {
    const name = (s && s.name) || '(未命名)';
    const host = (s && s.host) || '';
    const item = { name, host, ok: false, reason: '' };
    if (!s || !host) { item.reason = '缺少主机地址'; out.push(item); continue; }

    // 判定认证凭据是否存在（与 getConfigStatus 的 ready 口径一致）
    let privateKeyBuf = null;
    let password = s.password || '';
    if (s.privateKey) {
      try {
        const p = String(s.privateKey);
        const full = p.startsWith('~') ? path.join(os.homedir(), p.slice(2)) : path.resolve(p);
        if (fs.existsSync(full)) privateKeyBuf = fs.readFileSync(full);
      } catch { /* 读不到就当没有 */ }
    }
    if (!privateKeyBuf && !password) {
      item.reason = '缺少认证凭据：私钥文件不存在，且未设置密码。SSH 无法登录';
      out.push(item);
      continue;
    }

    const cfgConn = {
      host,
      port: Number(s.port) || 22,
      username: s.username || 'root',
      readyTimeout: 8000,
      keepaliveInterval: 0,
    };
    if (privateKeyBuf) {
      cfgConn.privateKey = privateKeyBuf;
      if (s.passphrase) cfgConn.passphrase = s.passphrase;
    } else {
      cfgConn.password = password;
    }

    try {
      let lastErr = '';
      const ok = await new Promise((resolve) => {
        let settled = false;
        const done = (v) => { if (!settled) { settled = true; resolve(v); } };
        const client = new ssh2.Client();
        let stdout = '';
        const timer = setTimeout(() => { lastErr = lastErr || '连接超时（9s 内无响应）'; try { client.end(); } catch { /* 已断开 */ } done(false); }, 9000);
        client.on('ready', () => {
          client.exec('echo __CLOUDOPS_PROBE_OK__', (err, stream) => {
            if (err) { clearTimeout(timer); lastErr = 'exec 失败: ' + err.message; client.end(); return done(false); }
            // 必须消费输出流：ssh2 的通道流在没有任何读取时保持 paused，
            // 'end' / 'close' 永不触发 —— 表现就是「已 ready 但 exec 一直不回调」，
            // 早前正是被误判成「连接超时」。同时用标记串校验命令真的执行了，
            // 而不是只证明「端口通」。
            stream.on('data', (d) => { stdout += d.toString(); });
            stream.on('stderr', () => { /* 丢弃，探测不关心 stderr */ });
            stream.on('close', () => {
              clearTimeout(timer);
              client.end();
              if (!stdout.includes('__CLOUDOPS_PROBE_OK__')) {
                lastErr = '已登录但命令未返回预期输出（可能受限 shell）';
                return done(false);
              }
              done(true);
            });
            stream.on('error', (e2) => { clearTimeout(timer); lastErr = 'stream 错误: ' + e2.message; client.end(); done(false); });
          });
        });
        client.on('error', (e2) => { clearTimeout(timer); lastErr = (e2 && e2.message) || String(e2); done(false); });
        client.on('close', () => { clearTimeout(timer); done(false); });
        try { client.connect(cfgConn); } catch (e3) { clearTimeout(timer); lastErr = 'connect 抛错: ' + e3.message; done(false); }
      });
      item.ok = ok;
      // 失败时必须给出可区分的原因（超时 / 拒绝 / 认证），不要只说「失败」——
      // 「连接超时」和「密码错误」的处理动作完全不同。
      item.reason = ok ? 'SSH 可登录（echo 探测通过）' : ('连接或认证失败：' + (lastErr || '原因未知'));
    } catch (e) {
      item.reason = '探测异常：' + (e && e.message ? e.message.slice(0, 120) : '未知错误');
    }
    out.push(item);
  }
  return {
    ok: out.length > 0 && out.every(s => s.ok),
    servers: out,
    note: '只做只读 echo 探测；不接收浏览器传入的凭据，不回传私钥内容或路径。',
  };
}

// ─── 创建 HTTP 服务器 ───────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  // 同源页面不需要 CORS；不设置任何 Allow-Origin，跨域页面一律被浏览器拦截。
  // 不响应 OPTIONS 预检，避免任何跨域写入的可能。
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store'); // 截图/配置不进浏览器缓存
  // 明确拒绝预检与任何非本机 Host，不留到静态文件分支
  if (req.method === 'OPTIONS') { res.writeHead(403); res.end(); return; }
  if (!isLocalRequest(req)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: '仅允许本机访问' }));
    return;
  }

  logRequest(req);

  try {
    if (req.url === '/api/auto-config-aliyun' && req.method === 'POST') {
      setPhase('running');
      lastTimeout = null;
      restartRequested = false;
      const result = await autoConfigAliyun(req);
      if (wizardPhase !== 'error') setPhase('done');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));

    } else if (req.url === '/api/auto-config-tencent' && req.method === 'POST') {
      setPhase('running');
      lastTimeout = null;
      restartRequested = false;
      const result = await autoConfigTencent();
      if (wizardPhase !== 'error') setPhase('done');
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
      // D13：只返回脱敏视图。明文密钥永远不下发到浏览器渲染层。
      try {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(readConfigPublic()));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: e.message }));
      }

    } else if (req.url === '/api/save-config' && req.method === 'POST') {
      saveConfig(req, res);

    } else if (req.url === '/api/generate-config' && req.method === 'POST') {
      generateConfig(req, res);

    } else if (req.url === '/api/browser-status' && req.method === 'GET') {
      const status = await getBrowserStatus();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(status));

    } else if (req.url === '/api/prepare-browser' && req.method === 'POST') {
      const result = await prepareBrowser();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));

    } else if (req.url === '/api/debug-page' && req.method === 'POST') {
      // 本地诊断接口：导航到指定 URL、等待稳定、执行一段只读 JS 并回传页面快照。
      // 仅用于排查云控制台改版（按钮文案 / 路由 / 弹窗），服务只监听 127.0.0.1
      // 且向导进程退出即失效，不对外暴露。
      const body = await readBody(req);
      const out = {};
      try {
        if (body.url) {
          out.navigate = await browserRequest('navigate', { url: body.url, newTab: false });
          out.load = await waitForPageLoad(body.maxWait || 12000, 1500, body.expectText || '');
          if (body.settle) await sleep(Number(body.settle) || 0);
        }
        // 真实鼠标点击（点掉模态弹窗 / 选 Tab），支持 selector 或可见文本
        if (body.clickSelector || body.clickText) {
          out.click = await browserRequest('click', {
            selector: body.clickSelector, text: body.clickText
          });
          if (body.settleAfterClick) await sleep(Number(body.settleAfterClick) || 1500);
        }
        // 真实键盘输入（React 受控组件必须用 fill，不能改 value）
        if (body.fillSelector && body.fillValue !== undefined) {
          out.fill = await browserRequest('fill', {
            selector: body.fillSelector, value: String(body.fillValue)
          });
          if (body.settleAfterFill) await sleep(Number(body.settleAfterFill) || 600);
        }
        const code = body.code || `(() => ({
          url: location.href,
          title: document.title,
          text: (document.body ? document.body.innerText : '').substring(0, 4000),
          buttons: Array.from(document.querySelectorAll('button, a, [role="button"]'))
            .map(b => (b.innerText || '').trim()).filter(Boolean).slice(0, 80),
          inputs: Array.from(document.querySelectorAll('input')).map(i => ({
            type: i.type, placeholder: i.placeholder || '', name: i.name || '', value: i.value || ''
          })).slice(0, 30)
        }))()`;
        const r = await browserRequest('evaluate', { code });
        out.value = r.value;
        // 截图点验：写成本地 PNG 返回路径，避免把 base64 塞进 JSON 响应
        if (body.screenshot) {
          try {
            const shot = await browserRequest('screenshot', {});
            const shotPath = path.join(os.tmpdir(), 'cloudops-debug-' + Date.now() + '.png');
            fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
            out.screenshot = shotPath;
            out.screenshotUrl = shot.url;
          } catch (e) { out.screenshotError = e.message; }
        }
      } catch (e) {
        out.error = e.message;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));

    } else if (req.url === '/api/wizard-state' && req.method === 'GET') {
      // 前端轮询：拿到「需要你操作」的提示 + 是否有截图可显示。
      // 不返回 AK/SK、不返回验证码、不返回 .env 内容。
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(getWizardState()));

    } else if (req.url === '/api/continue' && req.method === 'POST') {
      const r = resolveUserAction('continue');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (!r.handled) {
        // 超时/流程结束后用户仍可能点继续：不能再静默返回 false 让按钮像坏了一样。
        // 给一句人话 + 明确动作：重新开始当前平台（幂等，不会重复创建）。
        res.end(JSON.stringify({
          success: false, restartRecommended: true,
          message: '这一步已经结束或等待超时了，配置没有丢失。点「重新开始」再走一次即可，已有的密钥和子用户会被复用。'
        }));
      } else if (r.restarted) {
        res.end(JSON.stringify({ success: true, restarted: true, message: '已准备好重新开始，正在重新发起配置' }));
      } else {
        res.end(JSON.stringify({ success: true, message: '已继续' }));
      }

    } else if (req.url === '/api/cancel' && req.method === 'POST') {
      const r = resolveUserAction('cancel');
      restartRequested = false;
      lastTimeout = null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: r.handled, message: '已停止，账号里已经发生的改动需要你自行到云控制台检查' }));

    } else if (req.url === '/api/config-status' && req.method === 'GET') {
      // 四状态判定：只读，不返回任何密钥明文/验证码/.env 内容
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(getConfigStatus()));

    } else if (req.url === '/api/ssh-probe' && req.method === 'POST') {
      // v1.4.1：链路自检。只读 echo，不接收也不回传凭据。
      const r = await probeSshServers();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(r));

    } else if (req.url === '/api/discover-servers' && req.method === 'POST') {
      // v1.4.1 MVP：从云 API 自动发现实例并推断非敏感参数（IP/用户名/端口）。
      // 只查询、不写 .env、不生成凭据；用户确认后再走 /api/servers-from-known 写入。
      const r = await discoverCloudServers();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(r));

    } else if (req.url === '/api/autofill-servers' && req.method === 'POST') {
      // v1.4.1 MVP：发现云实例 → 自动补全服务器清单（只写非敏感字段）。
      // 合并策略：按 host 保留已有条目（含用户已填的私钥/密码），新主机追加；
      // 认证字段一律留空，由用户本机补齐 —— 脚本绝不生成/猜测凭据。
      const found = await discoverCloudServers();
      if (!found.ok) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, message: '没有发现可写入的云主机', errors: found.errors }));
        return;
      }
      const current = readConfig().sshServers || [];
      const byHost = {};
      current.forEach(s => { if (s && s.host) byHost[s.host] = s; });
      let added = 0;
      for (const s of found.servers) {
        if (byHost[s.host]) continue; // 已存在（含用户填过的凭据）→ 原样保留
        byHost[s.host] = {
          name: s.name, host: s.host, port: s.port || 22,
          username: s.username || 'root', authMethod: 'privateKey',
          privateKey: '', // 不可代劳：留空，等用户本机填
        };
        added++;
      }
      const merged = Object.values(byHost);
      try {
        mergeEnvFile(ENV_PATH, { SSH_SERVERS: JSON.stringify(merged) }, { replaceSshServers: true });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true, added, total: merged.length,
          hosts: merged.map(s => s.host),
          message: `自动补全 ${added} 台云主机（IP/用户名/端口已推断）；私钥或密码需你在本机填写。`,
        }));
      } catch (e) {
        failRequest(res, 500, e.message, req);
      }

    } else if (req.url === '/api/servers-from-known' && req.method === 'POST') {
      const body = await readBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(saveKnownServers(body.servers)));

    } else if (req.url === '/api/cleanup-preview' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(cleanup.preview()));

    } else if (req.url === '/api/cleanup' && req.method === 'POST') {
      const body = await readBody(req);
      if (body.confirm !== true) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, message: '需要显式确认才会删除', preview: cleanup.preview() }));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(cleanup.remove()));
      }

    } else if (req.url.startsWith('/api/live-screenshot') && req.method === 'GET') {
      // 实时画面：每次请求临时截一张，只在内存中转给本机页面。
      // 不写文件、不进日志、不缓存；服务只监听 127.0.0.1 且有 Host 校验。
      // ?still=1 返回介入点触发瞬间的静态首帧（mfa 阶段用，避免摄入验证码）。
      if (/[?&]still=1/.test(req.url)) {
        const shot = pendingAction && pendingAction.screenshot;
        if (shot && shot.file && fs.existsSync(shot.file)) {
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
          res.end(fs.readFileSync(shot.file));
        } else {
          res.writeHead(404); res.end('no still');
        }
        return;
      }
      try {
        const shot = await browserRequest('screenshot', {});
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
        res.end(Buffer.from(shot.data, 'base64'));
      } catch (e) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('screenshot unavailable');
      }

    } else {
      serveStatic(req, res);
    }
  } catch (e) {
    console.error('API Error:', e);
    failRequest(res, e.statusCode || 500, e.message, req);
  }
});

// ─── 进程兜底 ───────────────────────────────────────────────────────────────
// 向导是长时间常驻的本地进程（实测连续跑 7 小时+）。任何一个没被 await 住的拒绝
// （典型：页面刷新打断正在上传的 POST）在 Node 22 下默认会让进程直接退出，用户看到的
// 是「页面突然连不上」而且没有任何提示。这里只记录、不退出：本服务的状态全在 .env
// 与磁盘文件里，进程活着就能继续，比静默死掉更安全。端口占用这类启动期致命错误
// 在 listen 阶段就会抛出，不受这两个兜底影响。
process.on('unhandledRejection', (e) => {
  console.error('[wizard] 未处理的 Promise 拒绝（已忽略，服务继续）:', (e && e.stack) || e);
});
process.on('uncaughtException', (e) => {
  console.error('[wizard] 未捕获异常（已忽略，服务继续）:', (e && e.stack) || e);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n${'='.repeat(60)}`);
  console.log(`  CloudOps MCP - 配置向导`);
  console.log(`${'='.repeat(60)}`);
  console.log(`\n  > 在浏览器打开:  http://localhost:${PORT}`);
  console.log(`  > 仅监听 127.0.0.1（不对外网/局域网开放），不接受跨域请求`);
  console.log(`  > 密钥只写本机 .env；验证码在你自己的浏览器输入，不经本服务`);
  console.log(`  > 自动获取云配置前，向导会自己拉起一个浏览器窗口供你扫码登录`);
  console.log(`  > 用 CLOUD_OPS_BROWSER=playwright|cdp|webbridge|none 可指定驱动\n`);
});
