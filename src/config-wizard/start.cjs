#!/usr/bin/env node
/**
 * CloudOps MCP - 配置向导启动器（npm run config 入口）
 *
 * 行为：
 *   1. 自动检测 Kimi WebBridge 守护进程（127.0.0.1:10086）
 *      - 已运行 → 直接用
 *      - 已安装未运行 → 自动 start
 *      - 未安装 → 按官方命令自动安装，再 start
 *   2. 浏览器扩展无法自动安装，需用户手动装（打印提示）
 *   3. 无论 WebBridge 是否就绪，都启动配置向导 Web 服务（WebBridge 仅用于
 *      「云 AK 自动获取」兜底；缺失时向导降级为手动填写，不阻断）
 *
 * 环境变量：
 *   CLOUD_OPS_SKIP_WEBBRIDGE_INSTALL=1  跳过实际安装命令（仅打印会执行什么），用于安全自测
 */

const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const DAEMON_HOST = '127.0.0.1';
const DAEMON_PORT = 10086;
const SERVER_PATH = path.join(__dirname, 'server.cjs');
const HELP_URL = 'https://www.kimi.com/zh-cn/features/webbridge';

function log(msg) { console.log(msg); }

// ─── 路径与平台 ───────────────────────────────────────────────────────────
function webbridgeExePath() {
  if (process.platform === 'win32') {
    const base = process.env.USERPROFILE || os.homedir();
    return path.join(base, '.kimi-webbridge', 'bin', 'kimi-webbridge.exe');
  }
  return path.join(os.homedir(), '.kimi-webbridge', 'bin', 'kimi-webbridge');
}

function isExeInstalled() {
  try { return fs.existsSync(webbridgeExePath()); } catch { return false; }
}

// ─── 守护进程状态检测 ─────────────────────────────────────────────────────
function isDaemonUp() {
  return new Promise((resolve) => {
    const sock = net.connect(DAEMON_PORT, DAEMON_HOST);
    let done = false;
    const finish = (v) => { if (!done) { done = true; try { sock.destroy(); } catch {} resolve(v); } };
    sock.setTimeout(1500, () => finish(false));
    sock.on('connect', () => finish(true));
    sock.on('error', () => finish(false));
  });
}

// ─── 启动守护进程（no-op 若已运行，不自动 stop/restart）───────────────────
function startDaemon() {
  const exe = webbridgeExePath();
  log(`  > 启动 Kimi WebBridge 守护进程: ${exe}`);
  const child = spawn(exe, ['start'], { stdio: 'ignore', windowsHide: true });
  child.on('error', (e) => log(`  ! 启动守护进程失败: ${e.message}`));
  // 不在此 await；由 waitDaemonUp 轮询判断是否真正就绪
}

// 启动后轮询守护进程端口，最多 ~10s
async function waitDaemonUp(retries = 10, interval = 1000) {
  for (let i = 0; i < retries; i++) {
    if (await isDaemonUp()) return true;
    await new Promise((r) => setTimeout(r, interval));
  }
  return false;
}

// ─── 官方安装命令 ─────────────────────────────────────────────────────────
function installCommand() {
  if (process.platform === 'win32') {
    return { cmd: 'powershell.exe', args: ['-NoProfile', '-Command', 'irm https://cdn.kimi.com/webbridge/install.ps1 | iex'] };
  }
  return { cmd: 'bash', args: ['-c', 'curl -fsSL https://cdn.kimi.com/webbridge/install.sh | bash'] };
}

function attemptInstall() {
  if (process.env.CLOUD_OPS_SKIP_WEBBRIDGE_INSTALL) {
    log('  > (CLOUD_OPS_SKIP_WEBBRIDGE_INSTALL 已设置，跳过实际安装，仅打印命令)');
    return Promise.resolve(false);
  }
  const { cmd, args } = installCommand();
  log(`  > 未检测到 Kimi WebBridge，尝试按官方命令自动安装...`);
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: 'inherit' });
    let settled = false;
    const done = (ok) => { if (!settled) { settled = true; resolve(ok); } };
    p.on('error', (e) => { log(`  ! 安装命令启动失败: ${e.message}`); done(false); });
    p.on('close', (code) => done(code === 0));
    // 超时保护：5 分钟，避免网络卡死
    setTimeout(() => {
      if (!settled) { try { p.kill(); } catch {} log('  ! 安装超时，已跳过'); done(false); }
    }, 300000);
  });
}

function printManualInstructions() {
  log('\n============================================================');
  log('  Kimi WebBridge 未安装（自动安装未成功或被跳过）');
  log('  不影响「手动填写 .env」；仅「云 AK 自动获取」需要它。');
  log('');
  log('  手动安装：');
  log('    Windows (PowerShell):');
  log('      irm https://cdn.kimi.com/webbridge/install.ps1 | iex');
  log('    macOS / Linux:');
  log('      curl -fsSL https://cdn.kimi.com/webbridge/install.sh | bash');
  log('');
  log('  浏览器扩展需手动安装：' + HELP_URL);
  log('============================================================\n');
}

// ─── 确保 WebBridge 就绪（best-effort）────────────────────────────────────
async function ensureWebBridge() {
  if (await isDaemonUp()) {
    log('  ✓ Kimi WebBridge 守护进程已在运行');
    return;
  }
  if (isExeInstalled()) {
    log('  > Kimi WebBridge 已安装但未运行，尝试启动...');
    startDaemon();
    if (await waitDaemonUp()) log('  ✓ Kimi WebBridge 守护进程已启动');
    else { log('  ! 守护进程启动后仍无响应，将使用手动配置模式'); printManualInstructions(); }
    return;
  }
  // 未安装 → 尝试自动安装
  const ok = await attemptInstall();
  if (ok && isExeInstalled()) {
    startDaemon();
    if (await waitDaemonUp()) log('  ✓ Kimi WebBridge 已自动安装并启动');
    else printManualInstructions();
  } else {
    printManualInstructions();
  }
}

// ─── 启动配置向导 Web 服务（始终执行）─────────────────────────────────────
function startServer() {
  log('  启动配置向导 Web 服务...');
  const child = spawn(process.execPath, [SERVER_PATH], {
    stdio: 'inherit',
    env: process.env,
    windowsHide: false
  });
  const forward = (sig) => { try { child.kill(sig); } catch {} };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));
  child.on('exit', (code) => process.exit(code === null ? 1 : code));
  return child;
}

async function main() {
  log('='.repeat(60));
  log('  CloudOps MCP - 配置向导启动器');
  log('='.repeat(60));
  log('');
  log('  > 检查 Kimi WebBridge 依赖...');
  await ensureWebBridge();
  log('');
  log('  > 浏览器扩展（如未安装）需手动安装：');
  log('    ' + HELP_URL);
  log('');
  startServer();
}

if (require.main === module) {
  main();
} else {
  module.exports = { isDaemonUp, isExeInstalled, installCommand, webbridgeExePath, ensureWebBridge };
}
