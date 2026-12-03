/**
 * 服务器管理工具模块
 *
 * 提供远程命令执行、系统信息查询、服务管理等能力
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sshExec, sshGetSystemInfo } from "../clients/ssh.js";
import { getSshServers, addSshServer } from "../config.js";
import { logger } from "../utils/logger.js";
import { assessCommand, writeAuditLog } from "../utils/audit.js";
import type { ToolResult } from "../types.js";

/**
 * 注册所有服务器管理工具
 */
export function registerServerTools(server: McpServer): number {
  // === server_exec: 在远程服务器上执行命令 ===
  server.tool(
    "server_exec",
    "在指定的远程服务器上执行 Shell 命令。返回 stdout、stderr 和退出码",
    {
      server: z
        .string()
        .describe("目标服务器名称，对应 .env 中 SSH_SERVERS 配置的 name 字段"),
      command: z.string().describe("要在远程服务器上执行的 Shell 命令"),
      cwd: z
        .string()
        .optional()
        .describe("命令执行的工作目录（可选）"),
      timeout: z
        .number()
        .int()
        .min(1000, "timeout 最小 1000ms")
        .max(600000, "timeout 最大 600000ms（10 分钟）")
        .optional()
        .default(60000)
        .describe("命令超时时间（毫秒），默认 60 秒，最大 10 分钟"),
      force: z
        .boolean()
        .optional()
        .default(false)
        .describe("强制执行：命令被安全规则判为高危而拦截时，传 true 才放行（确认后果无误后使用）"),
    },
    async ({ server: serverName, command, cwd, timeout, force }): Promise<ToolResult> => {
      // 危险命令评估（纯函数，无副作用）
      const assessment = assessCommand(command);

      // 高危命令默认拦截，需 force 放行
      if (assessment.risk === "danger" && !force) {
        writeAuditLog({
          ts: new Date().toISOString(),
          server: serverName,
          command,
          risk: "danger",
          action: "blocked",
        });
        logger.warn(
          `server_exec BLOCKED [${serverName}]: ${command} — ${assessment.reason}`
        );
        return {
          content: [
            {
              type: "text",
              text: [
                `## ⛔ 命令已被安全拦截`,
                "",
                `**服务器**: \`${serverName}\``,
                `**命令**: \`${command}\``,
                `**判定**: 高危 — ${assessment.reason || "危险操作"}`,
                "",
                `该命令可能造成不可逆破坏，已被默认拦截并记录审计日志。`,
                `如已完全确认安全、清楚后果，请在调用时附加参数 \`force: true\` 强制执行。`,
              ].join("\n"),
            },
          ],
          isError: true,
        };
      }

      try {
        logger.info(`server_exec [${serverName}]: ${command}${force ? " (force)" : ""}`);
        const result = await sshExec(serverName, command, { cwd, timeout });

        // 审计：记录正常执行（含 warn 级）
        writeAuditLog({
          ts: new Date().toISOString(),
          server: serverName,
          command,
          risk: assessment.risk,
          action: "executed",
          success: result.success,
          exitCode: result.exitCode,
          duration: result.duration,
        });

        const statusIcon = result.success ? "OK" : "FAIL";
        const warnNote =
          assessment.risk === "warn"
            ? `\n> ⚠️ 命令被标记为「${assessment.reason}」，已执行并记录审计日志。`
            : "";
        const output = [
          `## 命令执行结果 [${statusIcon}]  (${result.duration}ms)`,
          `**服务器**: \`${serverName}\``,
          `**命令**: \`${command}\``,
          `**退出码**: ${result.exitCode}${warnNote}`,
          "",
          result.stdout
            ? `### stdout\n\`\`\`\n${result.stdout}\n\`\`\``
            : "_(无标准输出)_",
          result.stderr
            ? `### stderr\n\`\`\`\n${result.stderr}\n\`\`\``
            : "",
        ].join("\n");

        return { content: [{ type: "text", text: output }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const hint = /timed? ?out|ETIMEDOUT/i.test(message)
          ? "\n\n> 💡 命令超时。若该命令本身耗时较长（如构建/部署），请加大 `timeout` 参数重试（最大 600000ms）。"
          : "";
        return {
          content: [
            {
              type: "text",
              text: `## 命令执行失败\n\n**错误**: ${message}${hint}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // === server_info: 获取服务器系统信息 ===
  server.tool(
    "server_info",
    "获取远程服务器的系统信息：操作系统、CPU、内存、磁盘使用情况",
    {
      server: z.string().describe("目标服务器名称"),
    },
    async ({ server: serverName }): Promise<ToolResult> => {
      try {
        logger.info(`server_info [${serverName}]`);
        const info = await sshGetSystemInfo(serverName);

        const text = [
          `## 服务器信息: ${info.hostname}`,
          "",
          `| 项目 | 值 |`,
          `|------|-----|`,
          `| 操作系统 | ${info.os} |`,
          `| 内核版本 | ${info.kernel} |`,
          `| 运行时间 | ${info.uptime} |`,
          `| CPU 型号 | ${info.cpuModel} |`,
          `| CPU 核心 | ${info.cpuCores} |`,
          `| 内存总量 | ${info.memoryTotal} |`,
          `| 内存已用 | ${info.memoryUsed} |`,
          `| 内存空闲 | ${info.memoryFree} |`,
          "",
          `### 磁盘使用`,
          "",
        ].join("\n");

        let diskTable = "| 文件系统 | 总大小 | 已用 | 可用 | 挂载点 | 使用率 |\n|---------|--------|------|------|--------|--------|\n";
        const rawDisks = Array.isArray(info.disks) ? info.disks : [];
        // 采集命令固定查 `/` 和 `/data`。当 /data 只是根分区上的一个目录时，
        // df 会返回两行、挂载点都是 `/`，直接渲染会出现两条一模一样的记录。
        // 按「文件系统 + 挂载点」去重，保留首次出现。
        const seen = new Set<string>();
        const disks = rawDisks.filter((d) => {
          const key = `${d.fs || ""}|${d.mount || ""}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        for (const disk of disks) {
          diskTable += `| ${disk.fs || "-"} | ${disk.size || "-"} | ${disk.used || "-"} | ${disk.avail || "-"} | ${disk.mount || "-"} | ${disk.pct || "-"} |\n`;
        }

        return {
          content: [{ type: "text", text: text + (disks.length > 0 ? diskTable : "_(无法获取磁盘信息)_") }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 获取服务器信息失败\n\n**错误**: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // === server_list: 列出所有已配置的服务器 ===
  server.tool(
    "server_list",
    "列出当前 MCP 配置中所有可连接的服务器",
    {},
    async (): Promise<ToolResult> => {
      try {
        const servers = getSshServers();
        if (servers.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: "## 服务器列表\n\n当前没有配置任何服务器。请在 `.env` 文件中配置 `SSH_SERVERS` 环境变量。\n\n示例：\n```json\nSSH_SERVERS='[{\"name\":\"my-server\",\"host\":\"1.2.3.4\",\"port\":22,\"username\":\"root\",\"privateKey\":\"~/.ssh/id_rsa\"}]'\n```",
              },
            ],
          };
        }

        const table = servers
          .map(
            (s) =>
              `| \`${s.name}\` | ${s.host}:${s.port} | ${s.username} | ${s.privateKey ? "密钥" : s.password ? "密码" : "未配置"} |`
          )
          .join("\n");

        return {
          content: [
            {
              type: "text",
              text: `## 服务器列表 (${servers.length} 台)\n\n| 名称 | 地址 | 用户 | 认证方式 |\n|------|------|------|----------|\n${table}`,
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 获取服务器列表失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  // === server_add: 运行时注册 SSH 服务器（写入 .env + 更新缓存，无需重启）===
  server.tool(
    "server_add",
    "运行时注册一个新的 SSH 服务器：写入 .env 并更新内存缓存，无需重启连接器即可被 server_exec 使用",
    {
      name: z.string().describe("服务器名称（唯一标识），如 Tencent-LH"),
      host: z.string().describe("服务器公网 IP 或域名"),
      port: z.number().optional().default(22).describe("SSH 端口，默认 22"),
      username: z.string().describe("登录用户名，如 root 或 ubuntu"),
      privateKey: z.string().optional().describe("私钥本地绝对路径，如 C:/Users/xxx/.ssh/id_ed25519"),
      password: z.string().optional().describe("密码（与 privateKey 二选一）"),
    },
    async ({ name, host, port, username, privateKey, password }): Promise<ToolResult> => {
      try {
        const result = addSshServer({
          name,
          host,
          port: port ?? 22,
          username,
          privateKey,
          password,
        });
        if (!result.success) {
          return {
            content: [{ type: "text", text: `## 添加服务器失败\n\n${result.message}` }],
            isError: true,
          };
        }
        const table = result.servers
          .map(
            (s) =>
              `| \`${s.name}\` | ${s.host}:${s.port} | ${s.username} | ${s.privateKey ? "密钥" : s.password ? "密码" : "未配置"} |`
          )
          .join("\n");
        return {
          content: [
            {
              type: "text",
              text: `## 服务器已添加 ✅\n\n${result.message}\n\n| 名称 | 地址 | 用户 | 认证 |\n|------|------|------|------|\n${table}`,
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 添加服务器失败\n\n**错误**: ${message}` }],
          isError: true,
        };
      }
    }
  );

  return 4;
}
