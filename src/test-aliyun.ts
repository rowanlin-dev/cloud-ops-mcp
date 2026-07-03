/**
 * 测试脚本：验证阿里云 ECS + SWAS(轻量应用服务器) 工具链路
 * 直接调用 aliyun.ts 中的函数，不经过 MCP 协议
 *
 * 运行: npx tsx src/test-aliyun.ts
 * 依赖 .env 中的配置: ALIBABA_CLOUD_ACCESS_KEY_ID / SECRET / REGION
 */

import { config as loadEnv } from "dotenv";
import { resolve } from "path";

loadEnv({ path: resolve(process.cwd(), ".env") });

console.log("=== CloudOps MCP 工具测试 (ECS + SWAS) ===\n");

// 显示配置（脱敏）
const akId = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID || "";
const akSecret = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET || "";
const region = process.env.ALIBABA_CLOUD_REGION || "cn-hangzhou";

console.log("[配置检查]");
console.log(`  AK ID: ${akId.substring(0, 8)}...${akId.substring(akId.length - 4)}`);
console.log(`  AK Secret: ${akSecret.substring(0, 4)}****`);
console.log(`  Region: ${region}`);
console.log();

if (!akId || !akSecret) {
  console.error("[FAIL] 阿里云 AK/SK 未配置，请检查 .env 文件");
  process.exit(1);
}

// === 测试 1: 列出 ECS 实例 ===
console.log("[测试 1] listEcsInstances() ...\n");

try {
  const { listEcsInstances } = await import("./clients/aliyun.js");
  const instances = await listEcsInstances();

  if (instances.length === 0) {
    console.log("  结果: 当前区域没有 ECS 实例");
  } else {
    console.log(`  成功! 找到 ${instances.length} 台 ECS 实例:\n`);
    for (const ins of instances) {
      console.log(`  | ${ins.id} | ${ins.name} | ${ins.status} | ${ins.publicIp || "-"} | ${ins.cpu}C/${ins.memory}M | ${ins.osName} |`);
    }
  }
  console.log("\n[PASS] listEcsInstances 调用成功");
} catch (err) {
  console.error("\n[FAIL] listEcsInstances:", err.message);
}

// === 测试 2: 列出 SWAS 实例 ===
console.log("\n[测试 2] listSwasInstances() ...\n");

try {
  const { listSwasInstances } = await import("./clients/aliyun.js");
  const instances = await listSwasInstances();

  if (instances.length === 0) {
    console.log("  结果: 所有区域均未找到 SWAS 实例");
  } else {
    console.log(`  成功! 找到 ${instances.length} 台轻量应用服务器:\n`);
    console.log("  | 实例ID | 名称 | 状态 | 公网IP | 内网IP | 配置 | 系统 | 到期 |");
    console.log("  |--------|------|------|--------|--------|------|------|------|");
    for (const ins of instances) {
      const expiry = ins.expiredTime ? ins.expiredTime.substring(0, 10) : "-";
      console.log(`  | ${ins.id} | ${ins.name} | ${ins.status} | ${ins.publicIp || "-"} | ${ins.privateIp || "-"} | ${ins.cpu}C/${ins.memory}G | ${ins.osName} | ${expiry} |`);
    }
  }
  console.log("\n[PASS] listSwasInstances 调用成功");
} catch (err) {
  console.error("\n[FAIL] listSwasInstances:", err.message);
  if (err.code) console.error("  错误码:", err.code);
}

// === 测试 3: 获取 SWAS 实例详情 ===
// 可通过 TEST_INSTANCE_ID 环境变量指定要查询的实例
console.log("\n[测试 3] getSwasInstance() ...\n");

try {
  const { listSwasInstances, getSwasInstance } = await import("./clients/aliyun.js");

  // 优先使用环境变量指定的实例 ID，否则取列表第一个
  const testInstanceId = process.env.TEST_INSTANCE_ID;
  let targetId = testInstanceId;

  if (!targetId) {
    const instances = await listSwasInstances();
    if (instances.length > 0) {
      targetId = instances[0].id;
      console.log(`  (未设置 TEST_INSTANCE_ID，使用列表第一个: ${targetId})`);
    }
  }

  if (targetId) {
    console.log(`  查询实例 ${targetId} 的详情...`);
    const detail = await getSwasInstance(targetId);
    if (detail) {
      console.log(`  成功! 实例详情:`);
      console.log(`    名称: ${detail.name}`);
      console.log(`    状态: ${detail.status}`);
      console.log(`    公网IP: ${detail.publicIp || "无"}`);
      console.log(`    内网IP: ${detail.privateIp || "无"}`);
      console.log(`    系统: ${detail.osName}`);
      console.log(`    CPU: ${detail.cpu} 核`);
      console.log(`    内存: ${detail.memory} GB`);
      console.log(`    区域: ${detail.region}`);
      console.log(`    到期: ${detail.expiredTime?.substring(0, 10) || "未知"}`);
      console.log("\n[PASS] getSwasInstance 调用成功");
    } else {
      console.log("  [WARN] 实例详情返回 null");
    }
  } else {
    console.log("  跳过（没有 SWAS 实例可查，可设置 TEST_INSTANCE_ID 环境变量指定）");
  }
} catch (err) {
  console.error("  [FAIL]", err.message);
}

// === 测试 4: SSH 服务器配置检查 ===
console.log("\n[测试 4] SSH 服务器配置 ...");
const sshServers = process.env.SSH_SERVERS;
const sshHost = process.env.SSH_HOST;
if (sshServers) {
  try {
    const parsed = JSON.parse(sshServers);
    console.log(`  配置了 ${parsed.length} 台 SSH 服务器`);
    console.log("\n[PASS] SSH 配置解析成功");
  } catch (e) {
    console.log("  [WARN] SSH_SERVERS JSON 解析失败:", e.message);
  }
} else if (sshHost) {
  console.log(`  配置了单台 SSH 服务器: ${sshHost}`);
  console.log("\n[PASS] SSH 配置检测成功");
} else {
  console.log("  未配置 SSH（SSH 工具暂时不可用，需在 .env 中配置 SSH_HOST 或 SSH_SERVERS）");
}

console.log("\n=== 测试完成 ===");
