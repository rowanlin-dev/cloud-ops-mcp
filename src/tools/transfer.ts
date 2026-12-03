/**
 * 本机→服务器传输工具模块（transfer）
 *
 * 补齐「开发者本机开发完 → 传代码到服务器 → 部署上线」闭环中缺失的一环。
 * 走 SFTP（二进制安全、无命令长度限制），复用 SSH 连接池，不新增依赖。
 *
 * 安全：
 *   - 远端路径必须绝对路径；相对路径逃逸（..）被拒绝。
 *   - 默认排除 .env / node_modules / .git 等，敏感配置不随代码上传。
 *   - 工具不接收任何凭据参数，认证走 .env 中已配置的 SSH 服务器。
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { existsSync, statSync } from "fs";
import { resolve } from "path";
import { sshUploadDir, listServerNames } from "../clients/ssh.js";
import { logger } from "../utils/logger.js";
import type { ToolResult } from "../types.js";

export function registerTransferTools(server: McpServer): number {
  // === upload_dir: 本机目录整体上传到服务器 ===
  server.tool(
    "upload_dir",
    "把开发者本机的一个目录整体上传到远程服务器（走 SFTP，二进制安全）。用于「本机写完/编译完代码 → 传上服务器 → 再用 deploy_project 上线」。默认排除 .env/node_modules/.git/dist 等，敏感配置不会上传；远端路径必须是绝对路径。",
    {
      server: z.string().describe("目标服务器名称（对应 SSH_SERVERS 的 name）"),
      localDir: z
        .string()
        .describe("本机要上传的目录路径（绝对路径或相对当前工作目录）"),
      remoteDir: z
        .string()
        .describe("远程目标绝对路径（如 /data/www/myapp），必须是绝对路径"),
      exclude: z
        .array(z.string())
        .optional()
        .describe("额外要排除的文件/目录名，默认已排除 .env/node_modules/.git/dist/.DS_Store"),
      maxFiles: z
        .number()
        .int()
        .min(1)
        .max(10000)
        .optional()
        .default(2000)
        .describe("最多上传文件数，防止误传整个磁盘，默认 2000"),
    },
    async ({ server: serverName, localDir, remoteDir, exclude, maxFiles }): Promise<ToolResult> => {
      const absLocal = resolve(localDir);
      if (!existsSync(absLocal) || !statSync(absLocal).isDirectory()) {
        return {
          content: [{ type: "text", text: `## 上传失败\n\n本机目录不存在或不是目录: ${absLocal}` }],
          isError: true,
        };
      }
      if (!remoteDir.startsWith("/")) {
        return {
          content: [{ type: "text", text: "## 上传失败\n\nremoteDir 必须是绝对路径（以 / 开头），避免写到意外位置。" }],
          isError: true,
        };
      }
      try {
        logger.info(`upload_dir [${serverName}]: ${absLocal} -> ${remoteDir}`);
        const r = await sshUploadDir(serverName, absLocal, remoteDir, { exclude, maxFiles });
        const kb = (r.bytes / 1024).toFixed(1);
        const text = [
          `## 上传完成`,
          "",
          `- 目标: ${serverName}:${r.dest}`,
          `- 上传文件: ${r.files} 个，共 ${kb} KB`,
          r.skipped.length ? `- 已跳过: ${r.skipped.slice(0, 20).join(", ")}${r.skipped.length > 20 ? " …" : ""}` : "",
          "",
          "下一步可用 `deploy_project`（method=script 或 git-pull）在服务器上完成构建与重启。",
        ].filter(Boolean).join("\n");
        return { content: [{ type: "text", text }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: "text", text: `## 上传失败\n\n${message}` }], isError: true };
      }
    }
  );

  return 1;
}
