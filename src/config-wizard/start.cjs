#!/usr/bin/env node
/**
 * CloudOps MCP - 配置向导启动器（npm run config 入口）
 *
 * 职责：探测可用浏览器驱动 → 打印本次选中的驱动与降级路径 → 拉起向导 Web 服务
 * 边界：不安装任何东西，不执行任何远程脚本；浏览器由向导内的驱动层自己负责拉起
 * 依赖方：package.json 的 config 脚本
 *
 * 环境变量：
 *   CLOUD_OPS_BROWSER=auto|playwright|cdp|webbridge|none  指定驱动，缺省 auto
 */

const path = require('path');
const { spawn } = require('child_process');
const browser = require('./browser/index.cjs');

const SERVER_PATH = path.join(__dirname, 'server.cjs');

function log(msg) { console.log(msg); }

function startServer() {
  log('  > 启动配置向导 Web 服务...');
  const child = spawn(process.execPath, [SERVER_PATH], {
    stdio: 'inherit',
    env: process.env,
    windowsHide: false,
  });
  const forward = (sig) => { try { child.kill(sig); } catch { /* 已退出 */ } };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));
  child.on('exit', (code) => process.exit(code === null ? 1 : code));
  return child;
}

async function main() {
  log('='.repeat(60));
  log('  CloudOps MCP - 配置向导');
  log('='.repeat(60));
  log('');

  const forced = (process.env.CLOUD_OPS_BROWSER || 'auto').trim();
  log(`  > 探测可用浏览器（CLOUD_OPS_BROWSER=${forced}）...`);

  const picked = await browser.selectDriver();
  for (const t of picked.tried) {
    const mark = t.ok ? 'OK ' : '   ';
    log(`    [${mark}] ${t.name}: ${t.state}${t.detail ? ' — ' + t.detail : ''}`);
  }

  if (picked.driver) {
    log(`  OK 本次使用驱动: ${picked.name}`);
    log('     首次自动获取云配置时会弹出一个浏览器窗口，扫码登录一次，之后会记住。');
  } else {
    log('  ! 没有可用的浏览器驱动，自动获取云配置不可用。');
    log('    这不影响使用：向导里所有字段都能手动填写，填完保存即可。');
    log('    想启用自动获取，装一个 Chrome 或 Edge，然后重跑 npm run config。');
  }

  log('');
  startServer();
}

if (require.main === module) {
  main().catch((e) => {
    console.error('启动失败:', e);
    process.exit(1);
  });
} else {
  module.exports = { main, startServer };
}
