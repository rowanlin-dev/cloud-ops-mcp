/**
 * 环境准备工具模块（provision）
 *
 * 把 scripts/provision.ts 已实测的幂等判据下沉为 MCP 工具，让 Harness 能直接调用：
 *   - server_scan   ：只读探测服务器环境（OS/node/docker/mysql/现有库）
 *   - db_provision  ：幂等建库建用户；「已存在但状态不符」停下交人，不擅自改
 *
 * 高准确度原则（与脚本一致）：
 *   1. 只读优先：server_scan 不含任何写操作。
 *   2. 幂等：每个动作先判「是否已达成」，达成即 skipped。
 *   3. 高危停等：用户已存在但密码不匹配时返回 isError + 需显式 rotatePassword=true，
 *      绝不静默重写密码（CREATE USER IF NOT EXISTS 不改密码的陷阱已实测）。
 *   4. 凭据不出参数：密码从 .env 的 DatabaseConfig 读，工具参数不接收明文口令。
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sshExec } from "../clients/ssh.js";
import { getDatabase, getDatabases } from "../config.js";
import { logger } from "../utils/logger.js";
import type { ToolResult } from "../types.js";

const IDENT_RE = /^[A-Za-z0-9_]{1,64}$/;
function q(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** 只读环境探测脚本（与 scripts/provision.ts 同源） */
const DETECT_SCRIPT = [
  '. /etc/os-release 2>/dev/null; echo "OS=$PRETTY_NAME"',
  'echo "KERNEL=$(uname -r)"',
  'echo "SUDO=$(sudo -n true 2>/dev/null && echo yes || echo no)"',
  'echo "MEM=$(free -m 2>/dev/null | awk \'/Mem:/{print $2}\')"',
  'echo "DISK=$(df -h / 2>/dev/null | awk \'NR==2{print $4}\')"',
  'echo "NODE=$(command -v node >/dev/null 2>&1 && node -v || echo none)"',
  'echo "NPM=$(command -v npm >/dev/null 2>&1 && npm -v || echo none)"',
  'echo "DOCKER=$(command -v docker >/dev/null 2>&1 && docker --version | cut -d, -f1 || echo none)"',
  'echo "COMPOSE=$(docker compose version --short 2>/dev/null || echo none)"',
  'echo "MYSQL=$(command -v mysql >/dev/null 2>&1 && mysql --version | sed \'s/.*Distrib //;s/,.*//\' || echo none)"',
  'echo "MYSQLD=$(systemctl is-active mysql 2>/dev/null || echo none)"',
].join("; ");

function parseKV(out: string): Record<string, string> {
  const kv: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) kv[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return kv;
}

export function registerProvisionTools(server: McpServer): number {
  // === server_scan: 只读环境探测 ===
  server.tool(
    "server_scan",
    "只读探测服务器环境：OS/内核/内存/磁盘、node/npm/docker/compose/mysql 是否已装及版本、MySQL 服务状态、现有数据库列表。纯只读，不修改任何东西。建议在做部署/建库前先调用它判断缺什么。",
    {
      server: z.string().describe("目标服务器名称（对应 SSH_SERVERS 的 name）"),
      listDatabases: z
        .boolean()
        .optional()
        .default(false)
        .describe("是否列出 MySQL 现有数据库（需该服务器可用 sudo mysql）"),
    },
    async ({ server: serverName, listDatabases }): Promise<ToolResult> => {
      try {
        logger.info(`server_scan [${serverName}]`);
        const r = await sshExec(serverName, DETECT_SCRIPT, { timeout: 60000 });
        if (!r.success) {
          return { content: [{ type: "text", text: `## 探测失败\n\n${r.stderr || r.out || "无输出"}` }], isError: true };
        }
        const kv = parseKV(r.stdout || "");
        const env = {
          os: kv.OS || "unknown",
          kernel: kv.KERNEL || "unknown",
          sudo: kv.SUDO === "yes",
          memMB: Number(kv.MEM || 0),
          diskFree: kv.DISK || "unknown",
          node: kv.NODE || "none",
          npm: kv.NPM || "none",
          docker: kv.DOCKER || "none",
          compose: kv.COMPOSE || "none",
          mysql: kv.MYSQL || "none",
          mysqld: kv.MYSQLD || "none",
        };
        const lines = [
          `## 服务器环境: ${serverName}`,
          "",
          `- 系统: ${env.os}（内核 ${env.kernel}）`,
          `- 资源: 内存 ${env.memMB}MB，根分区可用 ${env.diskFree}，免密 sudo ${env.sudo ? "可用" : "不可用"}`,
          `- Node: ${env.node} / npm ${env.npm}`,
          `- Docker: ${env.docker} / compose ${env.compose}`,
          `- MySQL 客户端: ${env.mysql}，服务: ${env.mysqld}`,
          "",
          "### 建议",
        ];
        const todo: string[] = [];
        if (env.node === "none") todo.push("装 Node.js（当前未安装）");
        if (env.docker === "none") todo.push("装 Docker（当前未安装）");
        else if (env.compose === "none") todo.push("补装 compose 插件");
        if (env.mysql === "none") todo.push("装 MySQL Server（当前未安装）");
        if (!env.sudo) todo.push("先配置免密 sudo，否则无法自动安装/建库");
        lines.push(todo.length ? todo.map((t) => `- ${t}`).join("\n") : "- 环境齐备，可直接部署/建库");

        if (listDatabases && env.mysql !== "none") {
          const dbs = await sshExec(serverName, "sudo mysql -N -B -e 'SHOW DATABASES'");
          const names = (dbs.stdout || "")
            .split("\n")
            .map((s) => s.trim())
            .filter((s) => s && !/^(information_schema|mysql|performance_schema|sys)$/.test(s));
          lines.push("", "### 现有数据库（已排除系统库）", names.length ? names.join(", ") : "_（无用户数据库）_");
        }

        return { content: [{ type: "text", text: lines.join("\n") }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: "text", text: `## 探测失败\n\n${message}` }], isError: true };
      }
    }
  );

  // === db_provision: 幂等建库建用户 ===
  server.tool(
    "db_provision",
    "幂等创建 MySQL 数据库与专用账号：库/账号已存在且密码匹配则跳过；用户已存在但密码不匹配会停下并报错（需显式 rotatePassword=true 才重置，绝不静默改密码）。库名/用户名仅允许字母数字下划线。账号密码从 .env 指定的 database 配置或 server 进程环境变量 CLOUDOPS_DB_PASSWORD 读取，不接收明文口令参数。",
    {
      server: z.string().describe("目标服务器名称（SSH 隧道所在服务器）"),
      databaseConfig: z
        .string()
        .describe(".env 中 DATABASES 条目的 name——从中读取 user/password/database，工具不接收明文密码"),
      dbName: z.string().describe("要创建的数据库名（字母、数字、下划线）"),
      dbUser: z.string().describe("要创建的数据库账号（字母、数字、下划线）"),
      host: z
        .string()
        .optional()
        .default("127.0.0.1")
        .describe("账号授权主机，默认 127.0.0.1（同时在 localhost 建同名账号）"),
      rotatePassword: z
        .boolean()
        .optional()
        .default(false)
        .describe("用户已存在但密码不匹配时，是否重置为新密码。默认 false → 停下报错交人确认"),
    },
    async ({ server: serverName, databaseConfig, dbName, dbUser, host, rotatePassword }): Promise<ToolResult> => {
      const errors: string[] = [];
      if (!IDENT_RE.test(dbName)) errors.push(`数据库名 "${dbName}" 非法（只允许字母、数字、下划线，1-64 位）`);
      if (!IDENT_RE.test(dbUser)) errors.push(`账号名 "${dbUser}" 非法（只允许字母、数字、下划线，1-64 位）`);
      if (errors.length) {
        return { content: [{ type: "text", text: `## 参数错误\n\n${errors.join("\n")}` }], isError: true };
      }

      const cfg = getDatabase(databaseConfig);
      if (!cfg) {
        return {
          content: [{ type: "text", text: `## 未找到数据库配置\n\n.env 的 DATABASES 中无名为 "${databaseConfig}" 的条目。可用：${getDatabases().map((d) => d.name).join(", ") || "（无）"}` }],
          isError: true,
        };
      }
      // 密码只从「.env 配置」或「server 进程环境变量」读，绝不作为工具参数传入（避免进调用日志）
      const password = cfg.password || process.env.CLOUDOPS_DB_PASSWORD || "";
      if (!password) {
        return {
          content: [{ type: "text", text: "## 缺少密码\n\n该 database 配置没有 password 字段，且 server 进程未设置 CLOUDOPS_DB_PASSWORD。无法建库建用户。请在配置向导/.env 填好密码，或在启动 MCP 时注入 CLOUDOPS_DB_PASSWORD（密码不会出现在工具参数里）。" }],
          isError: true,
        };
      }

      try {
        logger.info(`db_provision [${serverName}]: db=${dbName} user=${dbUser}`);
        const mysqlQuery = async (sql: string): Promise<string> => {
          const r = await sshExec(serverName, `sudo mysql -N -B -e ${JSON.stringify(sql)}`);
          if (!r.success) throw new Error(`执行 SQL 失败：${r.stderr || r.stdout}`);
          return (r.stdout || "").trim();
        };
        const canLogin = async (): Promise<boolean> => {
          // 密码经环境变量传入远端进程，不进 SQL 文本、不进命令行
          const cmd = `MYSQL_PWD=${JSON.stringify(password)} mysql -h ${host} -u ${JSON.stringify(dbUser)} -e 'SELECT 1' >/dev/null 2>&1 && echo OK || echo FAIL`;
          const r = await sshExec(serverName, cmd);
          return (r.stdout || "").includes("OK");
        };

        const steps: string[] = [];
        // 1) 服务可用
        const svc = await sshExec(serverName, "systemctl is-active mysql 2>/dev/null || echo none");
        if ((svc.stdout || "").trim() !== "active") {
          return { content: [{ type: "text", text: `## MySQL 服务未运行\n\n状态=${(svc.stdout || "").trim()}。请先启动 MySQL（server_scan 可查看现状），或用 provision 脚本安装。` }], isError: true };
        }

        // 2) 数据库：存在即跳过
        const dbExists = (await mysqlQuery(`SHOW DATABASES LIKE ${q(dbName)}`)).length > 0;
        if (dbExists) {
          steps.push(`= 数据库 ${dbName} 已存在，跳过`);
        } else {
          // 裸标识符（已过 IDENT_RE）；通用排序规则兼容 MySQL 5.7/8 与 MariaDB
          await mysqlQuery(`CREATE DATABASE IF NOT EXISTS ${dbName} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
          steps.push(`+ 创建数据库 ${dbName}（utf8mb4_unicode_ci）`);
        }

        // 3) 账号：不存在 / 已存在且密码匹配 / 已存在但密码不符
        const existsLocalhost = (await mysqlQuery(`SELECT COUNT(*) FROM mysql.user WHERE user=${q(dbUser)} AND host='localhost'`)) !== "0";
        const existsHost = (await mysqlQuery(`SELECT COUNT(*) FROM mysql.user WHERE user=${q(dbUser)} AND host=${q(host)}`)) !== "0";
        if (!existsLocalhost || !existsHost) {
          const pwd = JSON.stringify(password);
          await mysqlQuery(
            `CREATE USER IF NOT EXISTS ${q(dbUser)}@'localhost' IDENTIFIED BY ${pwd};` +
            `CREATE USER IF NOT EXISTS ${q(dbUser)}@${q(host)} IDENTIFIED BY ${pwd};`
          );
          steps.push(`+ 创建账号 ${dbUser}（localhost 与 ${host}）`);
        } else {
          const matches = await canLogin();
          if (matches) {
            steps.push(`= 账号 ${dbUser} 已存在且密码匹配，跳过`);
          } else if (rotatePassword) {
            const pwd = JSON.stringify(password);
            await mysqlQuery(
              `ALTER USER ${q(dbUser)}@'localhost' IDENTIFIED BY ${pwd};` +
              `ALTER USER ${q(dbUser)}@${q(host)} IDENTIFIED BY ${pwd};`
            );
            steps.push(`~ 账号 ${dbUser} 已存在但密码不匹配，已按 rotatePassword=true 重置`);
          } else {
            // 高危停等：绝不静默改密码
            return {
              content: [{
                type: "text",
                text: [
                  `## 需要人工确认`,
                  "",
                  `账号 ${dbUser} 已存在，但给定密码**无法登录**。`,
                  "`CREATE USER IF NOT EXISTS` 在用户已存在时不会改密码——若在此静默跳过，会出现「脚本报成功、应用连不上」。",
                  "",
                  "确认要重置为该密码，请显式传 `rotatePassword: true` 重试。",
                  "",
                  "### 已完成步骤",
                  ...steps.map((s) => `- ${s}`),
                ].join("\n"),
              }],
              isError: true,
            };
          }
        }

        // 4) 授权：幂等，始终对齐为「仅该库权限」
        await mysqlQuery(
          `GRANT ALL PRIVILEGES ON ${dbName}.* TO ${q(dbUser)}@'localhost';` +
          `GRANT ALL PRIVILEGES ON ${dbName}.* TO ${q(dbUser)}@${q(host)};FLUSH PRIVILEGES;`
        );
        steps.push(`~ 授权 ${dbUser} 仅访问 ${dbName}`);

        return {
          content: [{
            type: "text",
            text: `## 建库建用户完成\n\n**服务器**: ${serverName}  **数据库**: ${dbName}  **账号**: ${dbUser}\n\n### 步骤\n${steps.map((s) => `- ${s}`).join("\n")}`,
          }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: "text", text: `## 建库建用户失败\n\n${message}` }], isError: true };
      }
    }
  );

  return 2;
}
