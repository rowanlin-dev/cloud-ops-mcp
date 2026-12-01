/**
 * 配置向导 - 浏览器驱动层（唯一对外出口）
 *
 * 职责：定义 BrowserDriver 契约、按策略挑选驱动、汇总各驱动可用性
 * 边界：不含任何业务逻辑；不注入页面 JS（那是 server.cjs 的事）
 * 依赖方：server.cjs / start.cjs / selftest.cjs
 *
 * 设计取舍见 docs/designs/feature-designs/20261201-feat-browser-driver/02-系统设计.md
 */

const os = require('os');
const path = require('path');

/** 本工具的本地数据目录，与 audit.log 同级，不污染仓库 */
const CLOUD_OPS_HOME = path.join(os.homedir(), '.cloud-ops-mcp');
const DEFAULT_PROFILE_DIR = path.join(CLOUD_OPS_HOME, 'browser-profile');

/** auto 模式的探测顺序：先兼容老用户，再走内置，最后接管现成调试端口 */
const AUTO_ORDER = ['webbridge', 'playwright', 'cdp'];
const ALL_DRIVERS = ['webbridge', 'playwright', 'cdp'];

let cachedDriver = null;
let cachedProbe = null;

function resolveOptions(overrides = {}) {
  return {
    profileDir: overrides.profileDir || process.env.CLOUD_OPS_PROFILE_DIR || DEFAULT_PROFILE_DIR,
    daemonHost: overrides.daemonHost || '127.0.0.1',
    daemonPort: overrides.daemonPort || 10086,
    session: overrides.session || 'cloud-ops-auto-config',
    cdpPort: overrides.cdpPort || 9222,
    headless: overrides.headless === true,
    log: overrides.log || (() => {}),
  };
}

/**
 * 按名称创建驱动实例。
 * 具体驱动模块按需 require —— playwright-core 缺失时不应影响 webbridge 路径。
 * @throws {Error} 名称未知，或该驱动的依赖不可加载（错误信息面向开发者）
 */
function createDriver(name, options) {
  const opts = resolveOptions(options);
  switch (name) {
    case 'webbridge':
      return require('./webbridge.cjs').create(opts);
    case 'playwright':
      return require('./playwright.cjs').create(opts);
    case 'cdp':
      return require('./cdp.cjs').create(opts);
    default:
      throw new Error(`未知的浏览器驱动: ${name}（可选: ${ALL_DRIVERS.join(' / ')}）`);
  }
}

/**
 * 依次探测候选驱动，返回第一个可用的。
 * probe() 契约：不得抛异常，失败以 {ok:false, state, detail} 表达。
 * @returns {Promise<{driver: object|null, name: string, probe: object, tried: object[]}>}
 */
async function selectDriver(options) {
  const forced = (process.env.CLOUD_OPS_BROWSER || '').trim().toLowerCase();
  const opts = resolveOptions(options);

  if (forced === 'none') {
    return { driver: null, name: 'none', probe: { ok: false, state: 'disabled' }, tried: [] };
  }

  const candidates = forced && forced !== 'auto'
    ? [forced]
    : AUTO_ORDER;

  const tried = [];
  for (const name of candidates) {
    let probe;
    try {
      const driver = createDriver(name, opts);
      probe = await driver.probe();
      tried.push({ name, ...probe });
      if (probe.ok) {
        cachedDriver = driver;
        cachedProbe = probe;
        return { driver, name, probe, tried };
      }
    } catch (e) {
      // 依赖缺失属于预期分支，不是异常：记下来继续试下一个
      probe = { ok: false, state: 'unavailable', detail: e.message };
      tried.push({ name, ...probe });
    }
  }

  return { driver: null, name: 'none', probe: { ok: false, state: 'none_available' }, tried };
}

/**
 * 取当前驱动（懒加载并缓存）。每次进程生命周期内只选一次，
 * 因为切换驱动意味着切换登录态，中途换驱动会让用户困惑。
 * @returns {Promise<object|null>} 无可用驱动时返回 null，调用方负责降级
 */
async function getDriver(options) {
  if (cachedDriver) return cachedDriver;
  const picked = await selectDriver(options);
  return picked.driver;
}

/** 探测结果缓存，供状态接口复用，避免每次刷新页面都重启浏览器 */
function getCachedProbe() {
  return cachedProbe;
}

async function closeDriver() {
  if (!cachedDriver) return;
  try { await cachedDriver.close(); } catch { /* 关闭失败不影响退出 */ }
  cachedDriver = null;
  cachedProbe = null;
}

/** 仅供自检与测试使用 */
function resetDriverForTest() {
  cachedDriver = null;
  cachedProbe = null;
}

/**
 * 给界面看的一句话状态（三要素：现状 + 原因 + 下一步由调用方补）。
 * 技术细节只进 detail，供控制台排查。
 */
function describeState(probe) {
  switch (probe && probe.state) {
    case 'ready': return '浏览器已就绪';
    case 'module_missing': return '内置浏览器组件未安装';
    case 'no_browser': return '这台机器上没找到 Chrome 或 Edge';
    case 'profile_locked': return '上次打开的浏览器还开着';
    case 'daemon_down': return '没有检测到浏览器自动化服务';
    case 'cdp_down': return '没有检测到已开启调试端口的浏览器';
    case 'disabled': return '已按配置关闭自动获取';
    case 'none_available': return '没有可用的浏览器';
    default: return '浏览器状态未知';
  }
}

module.exports = {
  ALL_DRIVERS,
  AUTO_ORDER,
  DEFAULT_PROFILE_DIR,
  CLOUD_OPS_HOME,
  createDriver,
  selectDriver,
  getDriver,
  getCachedProbe,
  closeDriver,
  resetDriverForTest,
  describeState,
};
