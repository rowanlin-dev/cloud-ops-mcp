/**
 * 配置向导 - 内置 Playwright 驱动
 *
 * 职责：用系统已装的 Chrome/Edge 启动持久化 profile，提供 navigate/evaluate/snapshot
 * 边界：只负责"把浏览器借出来"；登录态由 profile 目录自己保活，不碰 cookie 内容
 * 依赖方：browser/index.cjs
 *
 * 为什么用 playwright-core：不含浏览器二进制，安装体积从数百 MB 降到数 MB。
 * 代价是要求机器上装有 Chrome 或 Edge —— 对"要登阿里云控制台"的用户不构成额外要求。
 */

const fs = require('fs');
const path = require('path');

const NAV_TIMEOUT_MS = 60000;
const SNAPSHOT_MAX_CHARS = 200000;

/** 系统浏览器候选：channel 用于 Playwright 解析，linux 无 channel 时退回可执行文件路径 */
function browserCandidates() {
  if (process.platform === 'win32') {
    return [
      { kind: 'channel', value: 'chrome', probePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' },
      { kind: 'channel', value: 'chrome', probePath: 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe' },
      { kind: 'channel', value: 'msedge', probePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' },
      { kind: 'channel', value: 'msedge', probePath: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe' },
    ];
  }
  if (process.platform === 'darwin') {
    return [
      { kind: 'channel', value: 'chrome', probePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      { kind: 'channel', value: 'msedge', probePath: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
    ];
  }
  return [
    { kind: 'channel', value: 'chrome', probePath: '/usr/bin/google-chrome' },
    { kind: 'path', value: '/usr/bin/google-chrome', probePath: '/usr/bin/google-chrome' },
    { kind: 'path', value: '/usr/bin/chromium', probePath: '/usr/bin/chromium' },
    { kind: 'path', value: '/usr/bin/chromium-browser', probePath: '/usr/bin/chromium-browser' },
    { kind: 'path', value: '/usr/bin/microsoft-edge', probePath: '/usr/bin/microsoft-edge' },
  ];
}

function findBrowser() {
  return browserCandidates().find((c) => {
    try { return fs.existsSync(c.probePath); } catch { return false; }
  }) || null;
}

function loadPlaywright() {
  try {
    return require('playwright-core');
  } catch {
    return null;
  }
}

function isProfileLocked(message) {
  return /SingletonLock|ProcessSingleton|already in use|User data directory is already in use/i.test(message || '');
}

function create(options) {
  const { profileDir, headless, log } = options;

  let context = null;
  let activePage = null;
  let launchedWith = null;

  /**
   * 懒启动：第一次真正要用浏览器时才拉起，避免只填 SSH 的用户被迫等浏览器启动。
   * @throws {Error} 浏览器缺失 / profile 被占用 / 启动失败
   */
  async function ensureContext() {
    if (context) return context;

    const playwright = loadPlaywright();
    if (!playwright) {
      const err = new Error('内置浏览器组件未安装（缺少 playwright-core）');
      err.code = 'MODULE_MISSING';
      throw err;
    }
    const candidate = findBrowser();
    if (!candidate) {
      const err = new Error('这台机器上没找到 Chrome 或 Edge');
      err.code = 'NO_BROWSER';
      throw err;
    }

    fs.mkdirSync(profileDir, { recursive: true });

    const launchOptions = {
      headless: headless === true,
      viewport: null,
      args: [
        // 部分云控制台按 navigator.webdriver 判定自动化；这个开关能减轻误判
        '--disable-blink-features=AutomationControlled',
        '--no-first-run',
        '--no-default-browser-check',
      ],
    };
    if (candidate.kind === 'channel') launchOptions.channel = candidate.value;
    else launchOptions.executablePath = candidate.value;

    try {
      context = await playwright.chromium.launchPersistentContext(profileDir, launchOptions);
    } catch (e) {
      if (isProfileLocked(e.message)) {
        const err = new Error('上次打开的浏览器还开着，同一个浏览器配置不能被两个窗口共用');
        err.code = 'PROFILE_LOCKED';
        err.cause = e;
        throw err;
      }
      throw e;
    }

    launchedWith = candidate.value;
    log(`[playwright] 已启动 ${candidate.value}，配置目录 ${profileDir}`);

    // 用户手动关掉窗口后，context 失效，下次调用需要重新拉起
    context.on('close', () => {
      context = null;
      activePage = null;
    });

    const pages = context.pages();
    activePage = pages.length > 0 ? pages[pages.length - 1] : await context.newPage();
    return context;
  }

  async function currentPage() {
    const ctx = await ensureContext();
    if (activePage && !activePage.isClosed()) return activePage;
    const pages = ctx.pages().filter((p) => !p.isClosed());
    activePage = pages.length > 0 ? pages[pages.length - 1] : await ctx.newPage();
    return activePage;
  }

  async function navigate(args = {}) {
    const ctx = await ensureContext();
    const url = args.url;
    if (!url) throw new Error('navigate 缺少 url');

    let page;
    if (args.newTab) {
      page = await ctx.newPage();
    } else {
      page = await currentPage();
    }
    activePage = page;

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    // 控制台多为 SPA，domcontentloaded 后数据还没到，给一点缓冲但不阻塞太久
    try { await page.waitForLoadState('networkidle', { timeout: 5000 }); } catch { /* 长连接页面不会 idle，忽略 */ }

    return { success: true, url: page.url() };
  }

  async function evaluate(args = {}) {
    const code = args.code;
    if (!code) throw new Error('evaluate 缺少 code');
    const page = await currentPage();
    const value = await page.evaluate(code);
    return { value };
  }

  /**
   * 真实鼠标点击（isTrusted=true 的输入事件），区别于在 evaluate 里调 element.click()。
   * 云控制台部分按钮会校验事件可信度，且模态弹窗必须先真实点掉才能继续读 DOM。
   */
  async function click(args = {}) {
    if (!args.selector && !args.text) throw new Error('click 需要 selector 或 text');
    const page = await currentPage();
    const pages = () => page.context().pages().filter(p => !p.isClosed());
    const before = pages().length;

    if (args.selector) {
      // 用 locator.first()：云控制台的 :has-text 常匹配到父容器等多个节点，
      // page.click 的 strict 模式会直接报错，取第一个可见命中更稳。
      await page.locator(args.selector).first().click({ timeout: 10000 });
    } else {
      await page.getByText(args.text, { exact: false }).first().click({ timeout: 10000 });
    }

    // 云控制台的「使用 RAM 用户 AccessKey」等按钮会开新标签页；
    // 不切过去的话后续 evaluate 仍停在旧标签（弹窗还在的那个）。
    await new Promise(r => setTimeout(r, 1200));
    const after = pages();
    if (after.length > before) activePage = after[after.length - 1];
    return { success: true, url: activePage ? activePage.url() : page.url(), newTab: after.length > before };
  }

  /**
   * 真实键盘输入（page.fill / press），区别于 evaluate 里直接改 input.value。
   * 云控制台多为 React 受控组件，必须用真实输入事件才能触发 onChange 校验。
   */
  async function fill(args = {}) {
    if (!args.selector) throw new Error('fill 需要 selector');
    const page = await currentPage();
    const loc = page.locator(args.selector).first();
    if (args.value !== undefined) {
      await loc.fill(String(args.value), { timeout: 10000 });
    }
    if (args.press) await loc.press(args.press, { timeout: 10000 });
    return { success: true, url: page.url() };
  }

  async function screenshot() {
    const page = await currentPage();
    const buf = await page.screenshot({ type: 'png', fullPage: false });
    return { data: buf.toString('base64'), mime: 'image/png', url: page.url() };
  }

  async function snapshot() {
    const page = await currentPage();
    const data = await page.evaluate(`(() => ({
      url: location.href,
      text: document.body ? document.body.innerText : ''
    }))()`);
    const tree = (data.text || '').slice(0, SNAPSHOT_MAX_CHARS);
    return { url: data.url || '', tree };
  }

  async function listTabs() {
    const ctx = await ensureContext();
    const tabs = ctx.pages().filter((p) => !p.isClosed()).map((p, i) => {
      let url = '';
      try { url = p.url(); } catch { /* 页面正在销毁 */ }
      return { id: i, url, title: url };
    });
    return { success: true, tabs };
  }

  return {
    name: 'playwright',

    async probe() {
      if (!loadPlaywright()) {
        return { ok: false, state: 'module_missing', detail: 'npm i playwright-core' };
      }
      const candidate = findBrowser();
      if (!candidate) {
        return { ok: false, state: 'no_browser', detail: '未找到 Chrome/Edge' };
      }
      return { ok: true, state: 'ready', detail: `将使用 ${candidate.value}` };
    },

    async execute(action, args = {}) {
      switch (action) {
        case 'list_tabs': return listTabs();
        case 'navigate': return navigate(args);
        case 'evaluate': return evaluate(args);
        case 'snapshot': return snapshot();
        case 'click': return click(args);
        case 'fill': return fill(args);
        case 'screenshot': return screenshot();
        case 'close': await close(); return { success: true };
        default: throw new Error(`playwright 驱动不支持的动作: ${action}`);
      }
    },

    async close() {
      if (!context) return;
      const closing = context;
      context = null;
      activePage = null;
      try { await closing.close(); } catch { /* 已关闭 */ }
    },

    /** 自检与排错用：当前实际启动的浏览器标识 */
    info() {
      return { launchedWith, profileDir };
    },
  };
}

module.exports = { create, findBrowser, browserCandidates };
