/**
 * 配置向导 - CDP 直连驱动（零依赖）
 *
 * 职责：接管一个已开启远程调试端口的 Chrome/Edge 实例
 * 边界：不负责启动浏览器；端口由用户自行开放（见 02-系统设计 §5 坑 1）
 * 依赖方：browser/index.cjs
 *
 * 为什么走浏览器级 WebSocket + Target.attachToTarget：
 * 页面级端点换标签页就得重连，浏览器级端点一次连接可驱动所有标签页。
 */

const http = require('http');

const PROBE_TIMEOUT_MS = 1200;
const COMMAND_TIMEOUT_MS = 30000;
const NAV_TIMEOUT_MS = 60000;
const READY_POLL_MS = 300;

function httpGetJson(port, pathname, timeout = PROBE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: pathname, method: 'GET', timeout },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try { resolve(JSON.parse(data)); } catch { reject(new Error('返回非 JSON')); }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')); });
    req.end();
  });
}

function create(options) {
  const { cdpPort, log } = options;

  let socket = null;
  let nextId = 1;
  let sessionId = null;
  let currentTargetId = null;
  const pending = new Map();

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  async function connect() {
    if (socket && socket.readyState === 1) return;

    const version = await httpGetJson(cdpPort, '/json/version');
    const wsUrl = version.webSocketDebuggerUrl;
    if (!wsUrl) throw new Error('调试端口未提供 webSocketDebuggerUrl');

    socket = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const onOpen = () => { cleanup(); resolve(); };
      const onError = (e) => { cleanup(); reject(new Error('连接调试端口失败: ' + (e.message || ''))); };
      const cleanup = () => {
        socket.removeEventListener('open', onOpen);
        socket.removeEventListener('error', onError);
      };
      socket.addEventListener('open', onOpen);
      socket.addEventListener('error', onError);
    });

    socket.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || 'CDP 调用失败'));
        else resolve(msg.result);
      }
    });

    socket.addEventListener('close', () => {
      socket = null;
      sessionId = null;
      currentTargetId = null;
      for (const { reject } of pending.values()) reject(new Error('调试连接已断开'));
      pending.clear();
    });
  }

  /** 发一条 CDP 指令；带 sessionId 时作用于该页面 */
  function send(method, params = {}, useSession = true) {
    return new Promise((resolve, reject) => {
      if (!socket || socket.readyState !== 1) {
        reject(new Error('调试连接未建立'));
        return;
      }
      const id = nextId++;
      const payload = { id, method, params };
      if (useSession && sessionId) payload.sessionId = sessionId;

      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP 指令超时: ${method}`));
      }, COMMAND_TIMEOUT_MS);

      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      socket.send(JSON.stringify(payload));
    });
  }

  /** 选一个普通页面标签并 attach，返回其 sessionId */
  async function ensureSession(preferTargetId) {
    await connect();
    if (sessionId && (!preferTargetId || preferTargetId === currentTargetId)) return sessionId;

    const { targetInfos = [] } = await send('Target.getTargets', {}, false);
    const pages = targetInfos.filter((t) => t.type === 'page');
    if (pages.length === 0) throw new Error('调试实例里没有可用的页面标签');

    const target = preferTargetId
      ? pages.find((p) => p.targetId === preferTargetId) || pages[0]
      : pages[pages.length - 1];

    const attached = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, false);
    sessionId = attached.sessionId;
    currentTargetId = target.targetId;
    return sessionId;
  }

  async function waitForReady(timeout = NAV_TIMEOUT_MS) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      try {
        const r = await send('Runtime.evaluate', {
          expression: 'document.readyState',
          returnByValue: true,
        });
        if (r.result && r.result.value === 'complete') return true;
      } catch { /* 导航中取得上下文会短暂失败，继续轮询 */ }
      await sleep(READY_POLL_MS);
    }
    return false;
  }

  async function navigate(args = {}) {
    const url = args.url;
    if (!url) throw new Error('navigate 缺少 url');

    await ensureSession();

    if (args.newTab) {
      const created = await send('Target.createTarget', { url }, false);
      await sleep(600);
      currentTargetId = created.targetId;
      sessionId = null;
      await ensureSession(created.targetId);
    } else {
      await send('Page.navigate', { url });
    }
    await waitForReady();
    return { success: true, url };
  }

  async function evaluate(args = {}) {
    const code = args.code;
    if (!code) throw new Error('evaluate 缺少 code');
    await ensureSession();
    const r = await send('Runtime.evaluate', {
      expression: code,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) {
      const desc = r.exceptionDetails.exception && r.exceptionDetails.exception.description;
      throw new Error('页面脚本执行出错: ' + (desc || r.exceptionDetails.text));
    }
    return { value: r.result ? r.result.value : undefined };
  }

  async function snapshot() {
    await ensureSession();
    const r = await send('Runtime.evaluate', {
      expression: `({ url: location.href, text: document.body ? document.body.innerText : '' })`,
      returnByValue: true,
    });
    const data = (r.result && r.result.value) || {};
    return { url: data.url || '', tree: data.text || '' };
  }

  async function listTabs() {
    await connect();
    const { targetInfos = [] } = await send('Target.getTargets', {}, false);
    const tabs = targetInfos
      .filter((t) => t.type === 'page')
      .map((t, i) => ({ id: t.targetId || i, url: t.url, title: t.title }));
    return { success: true, tabs };
  }

  return {
    name: 'cdp',

    async probe() {
      try {
        const version = await httpGetJson(cdpPort, '/json/version');
        return { ok: true, state: 'ready', detail: version.Browser || `127.0.0.1:${cdpPort}` };
      } catch (e) {
        return { ok: false, state: 'cdp_down', detail: `127.0.0.1:${cdpPort} ${e.message}` };
      }
    },

    async execute(action, args = {}) {
      switch (action) {
        case 'list_tabs': return listTabs();
        case 'navigate': return navigate(args);
        case 'evaluate': return evaluate(args);
        case 'snapshot': return snapshot();
        case 'close': await close(); return { success: true };
        default: throw new Error(`cdp 驱动不支持的动作: ${action}`);
      }
    },

    async close() {
      if (!socket) return;
      try { socket.close(); } catch { /* 已断开 */ }
      socket = null;
      sessionId = null;
      currentTargetId = null;
      log('[cdp] 已断开调试连接（浏览器保持运行）');
    },
  };
}

module.exports = { create, httpGetJson };
