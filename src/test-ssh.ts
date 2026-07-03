/**
 * 测试脚本：验证 SSH 工具链路
 * 测试命令执行、系统信息、文件操作
 *
 * 运行: npx tsx src/test-ssh.ts
 * 依赖 .env 中的配置: SSH_HOST / SSH_PORT / SSH_USER / SSH_PRIVATE_KEY
 *                      或 SSH_SERVERS (JSON 格式)
 * 可选环境变量:
 *   TEST_SSH_SERVER   - 服务器名称（默认 "default"，SSH_SERVERS 模式时使用）
 *   TEST_FILE_PATH    - 测试读写文件路径（默认 /tmp/mcp-test.txt）
 *   TEST_LIST_DIR     - 测试列目录路径（默认 /root）
 */

import { config as loadEnv } from "dotenv";
import { resolve } from "path";

loadEnv({ path: resolve(process.cwd(), ".env") });

// 测试参数（支持环境变量覆盖，方便不同环境使用）
const SERVER_NAME = process.env.TEST_SSH_SERVER || "default";
const TEST_FILE = process.env.TEST_FILE_PATH || "/tmp/mcp-test.txt";
const TEST_DIR = process.env.TEST_LIST_DIR || "/root";

console.log("=== CloudOps MCP SSH 工具测试 ===\n");

// === 配置检查 ===
console.log("[配置检查]");
console.log(`  SSH_HOST: ${process.env.SSH_HOST || "未配置"}`);
console.log(`  SSH_PORT: ${process.env.SSH_PORT || "22"}`);
console.log(`  SSH_USER: ${process.env.SSH_USER || "root"}`);
console.log(`  SSH_PRIVATE_KEY: ${process.env.SSH_PRIVATE_KEY ? process.env.SSH_PRIVATE_KEY.substring(0, 40) + "..." : "未配置"}`);
console.log();

if (!process.env.SSH_HOST && !process.env.SSH_SERVERS) {
  console.error("[FAIL] SSH 配置不完整，请在 .env 中配置 SSH_HOST 或 SSH_SERVERS");
  process.exit(1);
}

// === 测试 1: 执行简单命令 ===
console.log(`[测试 1] sshExec('${SERVER_NAME}', 'echo HELLO && whoami && hostname') ...\n`);
try {
  const { sshExec } = await import("./clients/ssh.js");
  const result = await sshExec(SERVER_NAME, "echo HELLO && whoami && hostname");
  console.log(`  success: ${result.success}`);
  console.log(`  exitCode: ${result.exitCode}`);
  console.log(`  stdout: ${result.stdout}`);
  console.log(`  stderr: ${result.stderr || "(空)"}`);
  console.log(`  duration: ${result.duration}ms`);
  console.log("\n[PASS] sshExec 基本命令执行成功");
} catch (err) {
  console.error("\n[FAIL] sshExec:", err.message);
  process.exit(1);
}

// === 测试 2: 获取系统信息 ===
console.log(`\n[测试 2] sshGetSystemInfo('${SERVER_NAME}') ...\n`);
try {
  const { sshGetSystemInfo } = await import("./clients/ssh.js");
  const info = await sshGetSystemInfo(SERVER_NAME);
  console.log(`  主机名: ${info.hostname}`);
  console.log(`  系统: ${info.os}`);
  console.log(`  内核: ${info.kernel}`);
  console.log(`  运行时间: ${info.uptime}`);
  console.log(`  CPU: ${info.cpuModel} (${info.cpuCores} 核)`);
  console.log(`  内存: ${info.memoryUsed} / ${info.memoryTotal} (可用 ${info.memoryFree})`);
  const disks = info.disks as Array<Record<string, string>>;
  if (Array.isArray(disks)) {
    console.log(`  磁盘:`);
    for (const d of disks) {
      console.log(`    ${d.mount}: ${d.used}/${d.size} (可用 ${d.avail}, 使用率 ${d.pct})`);
    }
  }
  console.log("\n[PASS] sshGetSystemInfo 调用成功");
} catch (err) {
  console.error("\n[FAIL] sshGetSystemInfo:", err.message);
}

// === 测试 3: 列出目录文件 ===
console.log(`\n[测试 3] sshListFiles('${SERVER_NAME}', '${TEST_DIR}') ...\n`);
try {
  const { sshListFiles } = await import("./clients/ssh.js");
  const files = await sshListFiles(SERVER_NAME, TEST_DIR);
  console.log(`  找到 ${files.length} 个文件/目录:`);
  for (const f of files.slice(0, 15)) {
    const sizeStr = f.type === "directory" ? "<DIR>" : `${f.size}B`;
    console.log(`    [${f.type}] ${f.name} (${sizeStr}) ${f.modifiedAt}`);
  }
  if (files.length > 15) console.log(`    ... 还有 ${files.length - 15} 个`);
  console.log("\n[PASS] sshListFiles 调用成功");
} catch (err) {
  console.error("\n[FAIL] sshListFiles:", err.message);
}

// === 测试 4: 读取文件内容 ===
console.log(`\n[测试 4] sshReadFile('${SERVER_NAME}', '/etc/hostname') ...\n`);
try {
  const { sshReadFile } = await import("./clients/ssh.js");
  const content = await sshReadFile(SERVER_NAME, "/etc/hostname");
  console.log(`  文件内容: "${content.trim()}"`);
  console.log("\n[PASS] sshReadFile 调用成功");
} catch (err) {
  console.error("\n[FAIL] sshReadFile:", err.message);
}

// === 测试 5: 写入文件 ===
console.log(`\n[测试 5] sshWriteFile('${SERVER_NAME}', '${TEST_FILE}', 'Hello from MCP!') ...\n`);
try {
  const { sshWriteFile, sshReadFile } = await import("./clients/ssh.js");
  await sshWriteFile(SERVER_NAME, TEST_FILE, "Hello from MCP Server!");
  const readBack = await sshReadFile(SERVER_NAME, TEST_FILE);
  console.log(`  写入: "Hello from MCP Server!"`);
  console.log(`  读回: "${readBack}"`);
  if (readBack.trim() === "Hello from MCP Server!") {
    console.log("\n[PASS] sshWriteFile + sshReadFile 往返成功");
  } else {
    console.log("\n[WARN] 内容不匹配");
  }
} catch (err) {
  console.error("\n[FAIL] sshWriteFile:", err.message);
}

// 关闭连接
try {
  const { closeAllConnections } = await import("./clients/ssh.js");
  closeAllConnections();
} catch {}

console.log("\n=== 全部测试完成 ===");
