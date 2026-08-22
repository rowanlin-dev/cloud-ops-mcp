/**
 * 文件管理工具模块
 *
 * 提供远程文件列表、读取、写入能力
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sshListFiles, sshReadFile, sshWriteFile } from "../clients/ssh.js";
import { logger } from "../utils/logger.js";
import type { ToolResult } from "../types.js";

/**
 * 注册所有文件管理工具
 */
export function registerFileTools(server: McpServer): number {
  // === file_list: 列出远程目录 ===
  server.tool(
    "file_list",
    "列出远程服务器上指定目录的文件和子目录",
    {
      server: z.string().describe("目标服务器名称"),
      path: z.string().describe("远程目录路径，如 /data/www 或 /var/log"),
    },
    async ({ server: serverName, path }): Promise<ToolResult> => {
      try {
        logger.info(`file_list [${serverName}]: ${path}`);
        const files = await sshListFiles(serverName, path);

        if (files.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `## 目录内容: \`${path}\`\n\n_(目录为空或无法访问)_`,
              },
            ],
          };
        }

        const tableHeader =
          "| 类型 | 名称 | 大小 | 修改时间 | 权限 |\n|------|------|------|----------|------|";

        const tableRows = files
          .sort((a, b) => {
            // 目录优先
            if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
            return a.name.localeCompare(b.name);
          })
          .map((f) => {
            const typeIcon =
              f.type === "directory" ? "[DIR]" : f.type === "symlink" ? "[LNK]" : "";
            const size =
              f.type === "directory"
                ? "-"
                : f.size > 1024 * 1024
                  ? `${(f.size / (1024 * 1024)).toFixed(2)} MB`
                  : f.size > 1024
                    ? `${(f.size / 1024).toFixed(1)} KB`
                    : `${f.size} B`;
            return `| ${typeIcon} | \`${f.name}\` | ${size} | ${f.modifiedAt.slice(0, 16)} | ${f.permissions} |`;
          })
          .join("\n");

        return {
          content: [
            {
              type: "text",
              text: `## 目录: \`${path}\`  (${files.length} 项)\n\n${tableHeader}\n${tableRows}`,
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 列出文件失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  // === file_read: 读取远程文件 ===
  server.tool(
    "file_read",
    "读取远程服务器上的文件内容。支持文本文件（代码、日志、配置等）",
    {
      server: z.string().describe("目标服务器名称"),
      path: z.string().describe("远程文件的绝对路径"),
      tail: z
        .number()
        .optional()
        .describe("仅读取最后 N 行（类似 tail -n），适用于日志文件"),
    },
    async ({ server: serverName, path, tail }): Promise<ToolResult> => {
      try {
        logger.info(`file_read [${serverName}]: ${path}`);

        let content: string;
        if (tail && tail > 0) {
          // 用 tail 命令读取最后 N 行，避免大文件传输
          const { sshExec } = await import("../clients/ssh.js");
          const result = await sshExec(serverName, `tail -n ${tail} '${path}'`);
          if (!result.success)
            throw new Error(result.stderr || "Failed to read file");
          content = result.stdout;
        } else {
          content = await sshReadFile(serverName, path);
        }

        const ext = path.split(".").pop()?.toLowerCase() || "";
        const languageMap: Record<string, string> = {
          js: "javascript",
          ts: "typescript",
          py: "python",
          go: "go",
          rs: "rust",
          java: "java",
          json: "json",
          yaml: "yaml",
          yml: "yaml",
          html: "html",
          css: "css",
          sql: "sql",
          sh: "bash",
          md: "markdown",
          xml: "xml",
          toml: "toml",
          ini: "ini",
          cfg: "ini",
          conf: "nginx",
          env: "bash",
          txt: "",
          log: "",
        };
        const lang = languageMap[ext] || "";

        const text = [
          `## 文件: \`${path}\`  (${serverName})`,
          ``,
          `\`\`\`${lang}`,
          content.length > 50000
            ? content.slice(0, 50000) +
              `\n\n... (文件过大，已截断至前 50000 字符)`
            : content,
          `\`\`\``,
        ].join("\n");

        return { content: [{ type: "text", text }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 读取文件失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  // === file_write: 写入远程文件 ===
  server.tool(
    "file_write",
    "将内容写入远程服务器上的文件（会覆盖已有文件）",
    {
      server: z.string().describe("目标服务器名称"),
      path: z.string().describe("远程文件的绝对路径"),
      content: z.string().describe("要写入的文件内容"),
    },
    async ({ server: serverName, path, content }): Promise<ToolResult> => {
      try {
        logger.info(`file_write [${serverName}]: ${path} (${content.length} chars)`);

        await sshWriteFile(serverName, path, content);

        const size = Buffer.byteLength(content, "utf-8");
        const sizeStr =
          size > 1024 ? `${(size / 1024).toFixed(1)} KB` : `${size} B`;

        return {
          content: [
            {
              type: "text",
              text: `## 文件写入成功\n\n**服务器**: \`${serverName}\`\n**路径**: \`${path}\`\n**大小**: ${sizeStr}`,
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 写入文件失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  // === file_search: 搜索文件内容 ===
  server.tool(
    "file_search",
    "在远程服务器上搜索文件内容（grep），适合查找日志中的错误、配置项等",
    {
      server: z.string().describe("目标服务器名称"),
      path: z.string().describe("搜索的目标目录或文件路径"),
      pattern: z.string().describe("搜索模式（支持正则表达式）"),
      caseSensitive: z.boolean().optional().default(false).describe("是否区分大小写"),
      context: z.number().optional().default(2).describe("上下文行数"),
      maxResults: z.number().optional().default(50).describe("最大结果数"),
    },
    async ({
      server: serverName,
      path,
      pattern,
      caseSensitive,
      context,
      maxResults,
    }): Promise<ToolResult> => {
      try {
        const ciFlag = caseSensitive ? "" : "-i";
        const cmd = `grep -rn ${ciFlag} -C ${context} -m ${maxResults} '${pattern.replace(/'/g, "'\\''")}' '${path}' 2>/dev/null`;
        const { sshExec } = await import("../clients/ssh.js");
        const result = await sshExec(serverName, cmd);

        if (!result.stdout.trim()) {
          return {
            content: [
              {
                type: "text",
                text: `## 搜索结果\n\n在 \`${path}\` 中没有找到匹配 \`${pattern}\` 的内容`,
              },
            ],
          };
        }

        return {
          content: [
            {
              type: "text",
              text: `## 搜索结果: \`${pattern}\`\n\n**路径**: \`${path}\`  (${serverName})\n\n\`\`\`\n${result.stdout.slice(0, 10000)}\n\`\`\``,
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 搜索失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  return 4;
}
