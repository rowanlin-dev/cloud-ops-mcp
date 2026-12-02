#!/usr/bin/env node
/**
 * 配置向导 - 浏览器驱动连通性自检
 *
 * 职责：在不碰云控制台的前提下，验证选中驱动能真的导航、执行 JS、取快照
 * 边界：只测驱动本身；不写 .env、不读任何凭证
 * 用法：
 *   node src/config-wizard/browser/selftest.cjs              # 按 auto 策略选驱动
 *   CLOUD_OPS_BROWSER=playwright node .../selftest.cjs       # 指定驱动
 *   node .../selftest.cjs --headless                          # 无头（CI 用）
 */

const browser = require('./index.cjs');
const os = require('os');
const path = require('path');

// 自检用独立 profile：向导服务运行时会一直占用 browser-profile（登录态所在目录），
// 两者共用会让 Chrome 直接报「已在现有浏览器会话中打开」，自检必然失败。
// 自检不需要登录态，单独开一个目录即可与向导并行运行。
const SELFTEST_PROFILE_DIR = path.join(os.homedir(), '.cloud-ops-mcp', 'selftest-profile');

const MARKER = 'CloudOpsDriverSelftest';
const TEST_PAGE =
  'data:text/html;charset=utf-8,' +
  encodeURIComponent(
    `<html><head><title>${MARKER}</title></head><body>
      <h1>${MARKER}</h1>
      <p>这是一段用于验证驱动可用的本地测试文本。</p>
      <button id="btn">测试按钮</button>
    </body></html>`
  );

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  const icon = ok ? 'PASS' : 'FAIL';
  console.log(`  [${icon}] ${name}${detail ? ' — ' + detail : ''}`);
}

async function main() {
  const headless = process.argv.includes('--headless');
  console.log('='.repeat(60));
  console.log('  CloudOps 配置向导 · 浏览器驱动自检');
  console.log('='.repeat(60));

  const picked = await browser.selectDriver({ headless, profileDir: SELFTEST_PROFILE_DIR });
  console.log(`\n  选中驱动: ${picked.name}`);
  for (const t of picked.tried) {
    console.log(`    - ${t.name}: ${t.state}${t.detail ? ' (' + t.detail + ')' : ''}`);
  }

  if (!picked.driver) {
    console.log('\n  结论: 没有可用驱动。向导会降级为手动填写 .env，功能不受影响。');
    process.exit(2);
  }

  const driver = picked.driver;
  try {
    const nav = await driver.execute('navigate', { url: TEST_PAGE, newTab: true });
    record('navigate', !!nav && nav.success !== false, nav && nav.url);

    const snap = await driver.execute('snapshot', {});
    const tree = (snap && snap.tree) || '';
    record('snapshot', tree.includes(MARKER), `tree ${tree.length} 字符`);

    const evalResult = await driver.execute('evaluate', {
      code: '(() => ({ sum: 1 + 1, heading: document.querySelector("h1").innerText }))()',
    });
    const value = evalResult && evalResult.value;
    record('evaluate', !!value && value.sum === 2 && value.heading === MARKER, JSON.stringify(value));

    const tabs = await driver.execute('list_tabs', {});
    record('list_tabs', !!tabs && Array.isArray(tabs.tabs) && tabs.tabs.length > 0, `${tabs.tabs.length} 个标签`);
  } catch (e) {
    record('主链路', false, e.message);
    if (e.code) console.log(`    错误码: ${e.code}`);
  } finally {
    await driver.close().catch(() => {});
  }

  const failed = results.filter((r) => !r.ok);
  console.log('\n' + '-'.repeat(60));
  console.log(`  结果: ${results.length - failed.length}/${results.length} 通过（驱动: ${picked.name}）`);
  console.log('-'.repeat(60) + '\n');
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('自检异常终止:', e);
  process.exit(1);
});
