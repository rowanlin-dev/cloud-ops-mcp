/**
 * SSH 客户端封装
 * 提供远程命令执行、文件传输等能力
 */

import { Client, ConnectConfig, SFTPWrapper } from "ssh2";
import { resolve, join, relative, isAbsolute, posix } from "path";
import { readFileSync, promises as fsPromises } from "fs";
import { homedir } from "os";
import { logger } from "../utils/logger.js";
import { getSshServers } from "../config.js";
import type { SshServerConfig, SshExecResult, FileInfo } from "../types.js";

/** 连接池缓存 (serverName -> Client) */
const connectionPool = new Map<string, Client>();

/** 单次命令输出上限，防止 cat 大文件 / tail -f 撑爆 MCP 响应 */
const MAX_OUTPUT_BYTES = 5 * 1024 * 1024;

/**
 * 用单引号包裹 shell 参数并转义内部单引号
 * 防止路径中的空格、分号、引号造成命令注入
 */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * 展开路径中的 ~ 为用户主目录
 */
function expandHomePath(p: string): string {
  if (p.startsWith("~")) {
    return resolve(homedir(), p.slice(2));
  }
  return p;
}

/**
 * 将 SshServerConfig 转为 ssh2 ConnectConfig
 */
function toConnectConfig(config: SshServerConfig): ConnectConfig {
  const connectConfig: ConnectConfig = {
    host: config.host,
    port: config.port,
    username: config.username,
    readyTimeout: 15000,
    keepaliveInterval: 30000,
  };

  if (config.privateKey) {
    connectConfig.privateKey = readFileSync(
      expandHomePath(config.privateKey),
      "utf-8"
    );
    if (config.passphrase) {
      connectConfig.passphrase = config.passphrase;
    }
  } else if (config.password) {
    connectConfig.password = config.password;
  }

  return connectConfig;
}

/**
 * 获取或创建 SSH 连接
 */
function getConnection(config: SshServerConfig): Promise<Client> {
  const cached = connectionPool.get(config.name);
  if (cached && !(cached as unknown as { _sock?: { destroyed: boolean } })._sock?.destroyed) {
    return Promise.resolve(cached);
  }

  return new Promise((resolvePromise, reject) => {
    const client = new Client();
    const connectConfig = toConnectConfig(config);

    client.on("ready", () => {
      logger.info(`SSH connected: ${config.name} (${config.host}:${config.port})`);
      connectionPool.set(config.name, client);
      resolvePromise(client);
    });

    client.on("error", (err) => {
      logger.error(`SSH connection error [${config.name}]`, err);
      connectionPool.delete(config.name);
      reject(new Error(`SSH connection failed [${config.name}]: ${err.message}`));
    });

    client.on("close", () => {
      logger.info(`SSH connection closed: ${config.name}`);
      connectionPool.delete(config.name);
    });

    client.connect(connectConfig);
  });
}

/**
 * 在远程服务器上执行命令
 */
export async function sshExec(
  serverName: string,
  command: string,
  options?: { timeout?: number; cwd?: string }
): Promise<SshExecResult> {
  const config = await resolveServer(serverName);
  const startTime = Date.now();
  // cwd 用单引号包裹并转义，避免路径中的空格/引号造成命令注入
  const finalCommand = options?.cwd
    ? `cd ${shellQuote(options.cwd)} && ${command}`
    : command;

  return new Promise((resolvePromise, reject) => {
    getConnection(config)
      .then((client) => {
        client.exec(
          finalCommand,
          { timeout: options?.timeout },
          (err, stream) => {
            if (err) {
              reject(new Error(`SSH exec error [${serverName}]: ${err.message}`));
              return;
            }

            let stdout = "";
            let stderr = "";
            let truncated = false;

            const append = (target: "out" | "err", chunk: string) => {
              if (truncated) return;
              if (target === "out") {
                if (stdout.length + chunk.length > MAX_OUTPUT_BYTES) {
                  stdout += chunk.slice(0, MAX_OUTPUT_BYTES - stdout.length);
                  truncated = true;
                } else {
                  stdout += chunk;
                }
              } else {
                if (stderr.length + chunk.length > MAX_OUTPUT_BYTES) {
                  stderr += chunk.slice(0, MAX_OUTPUT_BYTES - stderr.length);
                  truncated = true;
                } else {
                  stderr += chunk;
                }
              }
            };

            stream
              .on("close", (code: number | null, signal: string | null) => {
                const duration = Date.now() - startTime;
                const notice = truncated
                  ? `\n[输出超过 ${MAX_OUTPUT_BYTES / 1024 / 1024}MB 上限，已截断]`
                  : "";
                resolvePromise({
                  success: code === 0,
                  stdout: (stdout + notice).trim(),
                  stderr: (stderr + notice).trim(),
                  exitCode: code,
                  duration,
                });
              })
              .on("data", (data: Buffer) => {
                append("out", data.toString());
              });
            stream.stderr.on("data", (data: Buffer) => {
              append("err", data.toString());
            });
          }
        );
      })
      .catch(reject);
  });
}

/**
 * 列出远程目录内容
 */
export async function sshListFiles(
  serverName: string,
  remotePath: string
): Promise<FileInfo[]> {
  const command = `ls -la --time-style=long-iso '${remotePath}' 2>/dev/null | tail -n +2`;
  // 如果没有 --time-style，用备选方案
  const fallbackCommand = `stat -c '%A|%s|%Y|%F|%n' '${remotePath}'/* '${remotePath}'/.* 2>/dev/null`;

  const result = await sshExec(serverName, command);

  if (!result.success && result.stderr) {
    throw new Error(`Failed to list files at ${remotePath}: ${result.stderr}`);
  }

  const files: FileInfo[] = [];
  const lines = result.stdout.split("\n");

  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    // `ls -la --time-style=long-iso` 每行是 8 个字段：
    // 权限 链接数 属主 属组 大小 日期 时间 名称。
    // 这里原本要求 >= 9，导致「文件名没有空格」的条目全部被丢弃，
    // 目录看起来永远是空的（只有名字带空格的才侥幸留下）。
    if (parts.length < 8) continue;

    const permissions = parts[0];
    const size = parseInt(parts[4], 10) || 0;
    const date = parts[5];
    const time = parts[6];
    const name = parts.slice(7).join(" ");
    // ls -la 固定包含这两项，列进结果里没有意义
    if (name === "." || name === "..") continue;
    const type =
      permissions.startsWith("d")
        ? "directory"
        : permissions.startsWith("l")
          ? "symlink"
          : "file";

    files.push({
      name,
      path: remotePath.endsWith("/")
        ? `${remotePath}${name}`
        : `${remotePath}/${name}`,
      type,
      size,
      modifiedAt: `${date}T${time}`,
      permissions,
    });
  }

  return files;
}

/**
 * 读取远程文件内容
 */
export async function sshReadFile(
  serverName: string,
  remotePath: string
): Promise<string> {
  const result = await sshExec(serverName, `cat '${remotePath}'`);
  if (!result.success) {
    throw new Error(`Failed to read file ${remotePath}: ${result.stderr}`);
  }
  return result.stdout;
}

/**
 * 写入远程文件
 */
export async function sshWriteFile(
  serverName: string,
  remotePath: string,
  content: string
): Promise<void> {
  // 使用 base64 编码避免特殊字符问题
  const encoded = Buffer.from(content, "utf-8").toString("base64");
  await sshExec(
    serverName,
    `echo '${encoded}' | base64 -d > '${remotePath}'`
  );
}

/**
 * 获取远程服务器系统信息
 */
export async function sshGetSystemInfo(serverName: string): Promise<Record<string, unknown>> {
  const script = `
echo "HOSTNAME=$(hostname)"
echo "OS=$(cat /etc/os-release 2>/dev/null | grep PRETTY_NAME | cut -d= -f2 | tr -d '"')"
echo "KERNEL=$(uname -r)"
echo "UPTIME=$(uptime -p)"
echo "CPU_MODEL=$(grep 'model name' /proc/cpuinfo 2>/dev/null | head -1 | cut -d: -f2 | xargs)"
echo "CPU_CORES=$(nproc)"
echo "MEM_TOTAL=$(free -h | awk '/^Mem:/{print $2}')"
echo "MEM_USED=$(free -h | awk '/^Mem:/{print $3}')"
echo "MEM_FREE=$(free -h | awk '/^Mem:/{print $4}')"
echo "DISK_JSON=$(df -h / /data 2>/dev/null | tail -n +2 | awk '{printf "{\\\"fs\\\":\\\"%s\\\",\\\"size\\\":\\\"%s\\\",\\\"used\\\":\\\"%s\\\",\\\"avail\\\":\\\"%s\\\",\\\"mount\\\":\\\"%s\\\",\\\"pct\\\":\\\"%s\\\"},",$1,$2,$3,$4,$6,$5}' | sed 's/,$//')"
`;

  const result = await sshExec(serverName, script);

  const info: Record<string, string> = {};
  for (const line of result.stdout.split("\n")) {
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    info[line.slice(0, eqIdx)] = line.slice(eqIdx + 1).replace(/^["']|["']$/g, "");
  }

  return {
    hostname: info["HOSTNAME"] || "unknown",
    os: info["OS"] || "unknown",
    kernel: info["KERNEL"] || "unknown",
    uptime: info["UPTIME"] || "unknown",
    cpuModel: info["CPU_MODEL"] || "unknown",
    cpuCores: parseInt(info["CPU_CORES"] || "0", 10),
    memoryTotal: info["MEM_TOTAL"] || "unknown",
    memoryUsed: info["MEM_USED"] || "unknown",
    memoryFree: info["MEM_FREE"] || "unknown",
    disks: tryParseJson(info["DISK_JSON"] || "[]", []),
  };
}

function tryParseJson<T>(str: string, fallback: T): T {
  try {
    return JSON.parse(`[${str}]`);
  } catch {
    return fallback;
  }
}

/**
 * 解析服务器名称 -> 找到配置
 */
async function resolveServer(serverName: string): Promise<SshServerConfig> {
  // 延迟导入避免循环依赖
  const { getSshServer } = await import("../config.js");
  const config = getSshServer(serverName);
  if (!config) {
    throw new Error(
      `SSH server "${serverName}" not found in config. Available: ${
        (await import("../config.js")).getSshServers().map((s) => s.name).join(", ") || "none"
      }`
    );
  }
  return config;
}

/**
 * 列出所有已配置的服务器名称
 */
export function listServerNames(): string[] {
  return getSshServers().map((s: SshServerConfig) => s.name);
}

/**
 * 在指定 sftp 连接上递归创建远端目录（等价 mkdir -p）。
 * 逐段创建并忽略 EEXIST，兼容路径已存在的情况。
 */
function sftpMkdirP(sftp: SFTPWrapper, remoteDir: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const segments = remoteDir.split("/").filter(Boolean);
    let cur = "";
    const step = () => {
      if (segments.length === 0) return resolvePromise();
      cur += "/" + segments.shift();
      // 先用 stat 判断是否存在：ssh2 对已存在目录 mkdir 的 error.code 不总是 EEXIST
      // （可能是 "Failure"），直接依赖 code 会误判失败。存在就跳过，不存在才建。
      sftp.stat(cur, (statErr, stats) => {
        if (!statErr && stats && stats.isDirectory()) return step();
        sftp.mkdir(cur, (mkdirErr) => {
          // mkdir 后再 stat 复核：即使 mkdir 报通用错误，只要目录已存在就当作成功
          sftp.stat(cur, (reErr, reStats) => {
            if (!reErr && reStats && reStats.isDirectory()) return step();
            if (mkdirErr) return reject(mkdirErr);
            if (reErr) return reject(reErr);
            step();
          });
        });
      });
    };
    step();
  });
}

export interface UploadResult {
  files: number;
  bytes: number;
  skipped: string[];
  dest: string;
}

/**
 * 把本机目录整体上传到远程服务器（走 SFTP，二进制安全）。
 *
 * 安全约束：
 *   - localDir 必须是存在的目录；remoteDir 必须是绝对路径（防止写到意外位置）。
 *   - 每个文件的相对路径都做 `..` 逃逸校验。
 *   - 默认跳过 node_modules/.git/.env 等（可用 exclude 覆盖）；.env 属于敏感配置，
 *     绝不随代码一起上传。
 *
 * 用途：开发者本机写完/编译完代码后，把整个项目目录传到服务器，再配合 deploy_project 完成上线。
 */
export async function sshUploadDir(
  serverName: string,
  localDir: string,
  remoteDir: string,
  options?: { exclude?: string[]; maxFiles?: number }
): Promise<UploadResult> {
  if (!isAbsolute(remoteDir)) {
    throw new Error("remoteDir 必须是绝对路径（以 / 开头）");
  }
  const stat = await fsPromises.stat(localDir);
  if (!stat.isDirectory()) throw new Error(`localDir 不是目录: ${localDir}`);

  const config = await resolveServer(serverName);
  const client = await getConnection(config);
  const sftp: SFTPWrapper = await new Promise((resolveSFTP, rejectSFTP) => {
    client.sftp((err, sftpObj) => (err ? rejectSFTP(err) : resolveSFTP(sftpObj)));
  });

  // 默认排除 AlwaysOn：.env 等敏感配置绝不随代码上传。用户 exclude 只能「追加」，不能覆盖默认集。
  const DEFAULT_EXCLUDE = ["node_modules", ".git", ".env", ".env.local", ".env.*", "dist", ".DS_Store"];
  const exclude = [...DEFAULT_EXCLUDE, ...(options?.exclude ?? [])];
  const maxFiles = options?.maxFiles ?? 2000;
  const result: UploadResult = { files: 0, bytes: 0, skipped: [], dest: remoteDir };

  const walk = async (dir: string): Promise<void> => {
    const entries = await fsPromises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (result.files >= maxFiles) {
        result.skipped.push(`(达到 maxFiles=${maxFiles}，其余未上传)`);
        return;
      }
      if (exclude.includes(entry.name)) {
        result.skipped.push(entry.name);
        continue;
      }
      const localPath = join(dir, entry.name);
      const rel = relative(localDir, localPath).split(/[\\/]/).join("/");
      if (rel.split("/").includes("..")) throw new Error(`路径逃逸校验失败: ${rel}`);
      const remotePath = posix.join(remoteDir, rel);
      if (entry.isDirectory()) {
        await sftpMkdirP(sftp, remotePath);
        await walk(localPath);
      } else if (entry.isFile()) {
        await sftpMkdirP(sftp, remoteDir); // 确保根存在
        const buf = await fsPromises.readFile(localPath);
        await new Promise<void>((resolvePut, rejectPut) => {
          sftp.fastPut(localPath, remotePath, (err) => (err ? rejectPut(err) : resolvePut()));
        });
        result.files += 1;
        result.bytes += buf.length;
      }
    }
  };

  try {
    await sftpMkdirP(sftp, remoteDir);
    await walk(localDir);
  } finally {
    sftp.end();
  }
  return result;
}

/**
 * 关闭所有 SSH 连接
 */
export function closeAllConnections(): void {
  for (const [name, client] of connectionPool) {
    try {
      client.end();
    } catch {
      // ignore
    }
    connectionPool.delete(name);
  }
  logger.info("All SSH connections closed");
}
