import * as dotenv from "dotenv";
import { readFileSync, writeFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

import type {
  SshServerConfig,
  DatabaseConfig,
  AliyunConfig,
  TencentConfig,
  DeployConfig,
} from "./types.js";

// === 环境变量加载 ===
const __dirname = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(__dirname, "..", ".env");
// 静默加载，文件不存在时不报错（允许通过环境变量直接注入）
dotenv.config({ path: envPath, quiet: true });

// === 辅助函数 ===
function parseJsonEnv<T>(key: string, fallback: T): T {
  const raw = process.env[key];
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    console.error(`[Config] Failed to parse ${key} as JSON, using fallback`);
    return fallback;
  }
}

let _cachedSshServers: SshServerConfig[] | null = null;
let _cachedDatabases: DatabaseConfig[] | null = null;
let _cachedAliyun: AliyunConfig | null = null;
let _cachedTencent: TencentConfig | null = null;

// === 配置访问器（带缓存，支持运行时热更新） ===

/** 获取 SSH 服务器配置列表 */
export function getSshServers(): SshServerConfig[] {
  if (_cachedSshServers) return _cachedSshServers;
  // 兼容单一服务器配置字段
  const list = process.env.SSH_SERVERS
    ? parseJsonEnv<SshServerConfig[]>("SSH_SERVERS", [])
    : process.env.SSH_HOST
      ? [
          {
            name: "default",
            host: process.env.SSH_HOST,
            port: parseInt(process.env.SSH_PORT || "22", 10),
            username: process.env.SSH_USER || "root",
            password: process.env.SSH_PASSWORD,
            privateKey: process.env.SSH_PRIVATE_KEY,
          },
        ]
      : [];
  _cachedSshServers = list;
  return list;
}

/** 按名称查找 SSH 服务器 */
export function getSshServer(name: string): SshServerConfig | undefined {
  return getSshServers().find((s) => s.name === name);
}

/** 获取数据库配置列表 */
export function getDatabases(): DatabaseConfig[] {
  if (_cachedDatabases) return _cachedDatabases;
  _cachedDatabases = parseJsonEnv<DatabaseConfig[]>("DATABASES", []);
  return _cachedDatabases;
}

/** 按名称查找数据库 */
export function getDatabase(name: string): DatabaseConfig | undefined {
  return getDatabases().find((d) => d.name === name);
}

/** 获取阿里云配置 */
export function getAliyunConfig(): AliyunConfig | null {
  if (_cachedAliyun) return _cachedAliyun;
  const config: AliyunConfig = {
    accessKeyId: process.env.ALIBABA_CLOUD_ACCESS_KEY_ID || "",
    accessKeySecret: process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET || "",
    region: process.env.ALIBABA_CLOUD_REGION || "cn-hangzhou",
  };
  if (!config.accessKeyId || !config.accessKeySecret) {
    return null;
  }
  _cachedAliyun = config;
  return config;
}

/** 获取腾讯云配置 */
export function getTencentConfig(): TencentConfig | null {
  if (_cachedTencent) return _cachedTencent;
  const config: TencentConfig = {
    secretId: process.env.TENCENT_CLOUD_SECRET_ID || "",
    secretKey: process.env.TENCENT_CLOUD_SECRET_KEY || "",
    region: process.env.TENCENT_CLOUD_REGION || "ap-guangzhou",
  };
  if (!config.secretId || !config.secretKey) {
    return null;
  }
  _cachedTencent = config;
  return config;
}

/** 获取部署配置 */
export function getDeployConfig(): DeployConfig {
  return {
    method:
      (process.env.DEPLOY_DEFAULT_METHOD as DeployConfig["method"]) ||
      "git-pull",
    buildCommand:
      process.env.DEPLOY_BUILD_COMMAND || "npm install && npm run build",
    restartCommand:
      process.env.DEPLOY_RESTART_COMMAND || "pm2 restart app",
  };
}

/** 清除缓存（用于热重载配置） */
export function clearConfigCache(): void {
  _cachedSshServers = null;
  _cachedDatabases = null;
  _cachedAliyun = null;
  _cachedTencent = null;
}

/**
 * 运行时注册 SSH 服务器：
 * 写入 .env（持久化）并更新内存缓存（_cachedSshServers），
 * 无需重启连接器即可被 server_exec 等工具立即使用。
 */
export function addSshServer(server: SshServerConfig): {
  success: boolean;
  message: string;
  servers: SshServerConfig[];
} {
  const current = getSshServers();
  if (current.some((s) => s.name === server.name)) {
    return { success: false, message: `服务器名称 "${server.name}" 已存在`, servers: current };
  }
  const updated = [...current, server];
  try {
    const envPath = resolve(__dirname, "..", ".env");
    const content = readFileSync(envPath, "utf-8");
    const newLine = `SSH_SERVERS=${JSON.stringify(updated)}`;
    const newContent = /^SSH_SERVERS=.*$/m.test(content)
      ? content.replace(/^SSH_SERVERS=.*$/m, newLine)
      : content.trimEnd() + `\nSSH_SERVERS=${JSON.stringify(updated)}\n`;
    writeFileSync(envPath, newContent, "utf-8");
    _cachedSshServers = updated; // 更新内存缓存，立即可用
    return { success: true, message: `已添加服务器 "${server.name}" 并写入 .env`, servers: updated };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { success: false, message: `写入 .env 失败: ${message}`, servers: current };
  }
}
