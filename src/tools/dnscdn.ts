/**
 * 腾讯云 DNSPod（域名解析）与 CDN 管理工具模块
 *
 * 提供域名解析记录的增删查，以及 CDN 加速域名列表与缓存刷新能力。
 * 风格与 cloud.ts 保持一致：使用 server.tool(name, desc, zodSchema, handler)，
 * handler 内统一 try/catch，失败返回 isError，未配置凭证时返回友好提示。
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getTencentConfig } from "../config.js";
import { logger } from "../utils/logger.js";
import { notConfigured } from "../utils/msg.js";
import type { ToolResult } from "../types.js";

/** 将解析记录列表渲染为 Markdown 表格 */
function renderRecordTable(records: Array<{
  recordId: number;
  name: string;
  type: string;
  value: string;
  ttl: number;
  status: string;
}>): string {
  return (
    "| 记录ID | 子域名 | 类型 | 值 | TTL | 状态 |\n" +
    "|--------|--------|------|-----|-----|------|\n" +
    records
      .map(
        (r) =>
          `| \`${r.recordId}\` | ${r.name || "@"} | ${r.type} | ${r.value} | ${r.ttl} | ${r.status} |`
      )
      .join("\n")
  );
}

/** 将 CDN 域名列表渲染为 Markdown 表格 */
function renderCdnTable(domains: Array<{
  domain: string;
  status: string;
  cname: string;
  serviceType: string;
}>): string {
  return (
    "| 域名 | 状态 | CNAME | 业务类型 |\n" +
    "|------|------|-------|----------|\n" +
    domains
      .map((d) => `| \`${d.domain}\` | ${d.status} | ${d.cname} | ${d.serviceType} |`)
      .join("\n")
  );
}

/**
 * 注册 DNSPod 与 CDN 管理工具
 */
export function registerDnsCdnTools(server: McpServer): number {
  // === dns_list_domains: 列出托管域名 ===
  server.tool(
    "dns_list_domains",
    "列出腾讯云 DNSPod 中托管的所有域名，以及每个域名的解析记录数",
    {},
    async (): Promise<ToolResult> => {
      try {
        const cfg = getTencentConfig();
        if (!cfg) return notConfigured();

        const { listDomains } = await import("../clients/dnspod.js");
        const domains = await listDomains();

        if (domains.length === 0) {
          return {
            content: [{ type: "text", text: "## DNSPod 域名列表\n\n未找到任何域名。" }],
          };
        }

        const table =
          "| 域名 | 状态 | 默认TTL(秒) |\n" +
          "|------|------|-------------|\n" +
          domains
            .map((d) => `| \`${d.name}\` | ${d.status} | ${d.ttl} |`)
            .join("\n");

        return {
          content: [
            { type: "text", text: `## DNSPod 域名列表 (${domains.length})\n\n${table}` },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 查询 DNSPod 域名失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  // === dns_list_records: 列出解析记录 ===
  server.tool(
    "dns_list_records",
    "列出指定域名下的所有解析记录，包含记录ID、子域名、类型、值、TTL 与状态",
    {
      domain: z.string().describe("要查询的域名，例如 example.com"),
    },
    async ({ domain }): Promise<ToolResult> => {
      try {
        const cfg = getTencentConfig();
        if (!cfg) return notConfigured();

        const { listRecords } = await import("../clients/dnspod.js");
        const records = await listRecords(domain);

        if (records.length === 0) {
          return {
            content: [
              { type: "text", text: `## 解析记录: ${domain}\n\n该域名下没有解析记录。` },
            ],
          };
        }

        return {
          content: [
            {
              type: "text",
              text: `## 解析记录: ${domain} (${records.length})\n\n${renderRecordTable(records)}`,
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 查询解析记录失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  // === dns_create_record: 创建解析记录 ===
  server.tool(
    "dns_create_record",
    "为指定域名创建一条解析记录（如 A/CNAME/TXT/MX 等）",
    {
      domain: z.string().describe("域名，例如 example.com"),
      subDomain: z
        .string()
        .describe("子域名前缀，例如 www（或用 @ 表示根域名）"),
      type: z
        .string()
        .describe("记录类型，例如 A / CNAME / TXT / MX / AAAA"),
      value: z
        .string()
        .describe("记录值，例如 1.2.3.4 或 target.example.com"),
      ttl: z
        .number()
        .optional()
        .describe("TTL（秒），不填则跟随域名默认设置"),
    },
    async ({ domain, subDomain, type, value, ttl }): Promise<ToolResult> => {
      try {
        const cfg = getTencentConfig();
        if (!cfg) return notConfigured();

        logger.info(`dns_create_record [${domain}]: ${subDomain} ${type} ${value}`);

        const { createRecord } = await import("../clients/dnspod.js");
        const res = await createRecord(domain, subDomain, type, value, ttl);

        return {
          content: [
            {
              type: "text",
              text: [
                `## 创建解析记录成功`,
                ``,
                `| 属性 | 值 |`,
                `|------|----|`,
                `| 域名 | \`${domain}\` |`,
                `| 子域名 | \`${subDomain}\` |`,
                `| 类型 | ${type} |`,
                `| 值 | ${value} |`,
                ttl !== undefined ? `| TTL | ${ttl} |` : "",
                `| 新记录ID | \`${res.recordId}\` |`,
              ].filter(Boolean).join("\n"),
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 创建解析记录失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  // === dns_delete_record: 删除解析记录 ===
  server.tool(
    "dns_delete_record",
    "删除指定域名下的一条解析记录（按记录ID，可用 dns_list_records 查询 ID）",
    {
      domain: z.string().describe("域名，例如 example.com"),
      recordId: z
        .number()
        .describe("要删除的解析记录 ID（通过 dns_list_records 获取）"),
    },
    async ({ domain, recordId }): Promise<ToolResult> => {
      try {
        const cfg = getTencentConfig();
        if (!cfg) return notConfigured();

        logger.info(`dns_delete_record [${domain}]: ${recordId}`);

        const { deleteRecord } = await import("../clients/dnspod.js");
        await deleteRecord(domain, recordId);

        return {
          content: [
            {
              type: "text",
              text: `## 删除解析记录成功\n\n域名: \`${domain}\`\n记录ID: \`${recordId}\``,
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 删除解析记录失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  // === cdn_list_domains: 列出 CDN 加速域名 ===
  server.tool(
    "cdn_list_domains",
    "列出腾讯云 CDN 加速域名，包含状态、CNAME 与业务类型",
    {},
    async (): Promise<ToolResult> => {
      try {
        const cfg = getTencentConfig();
        if (!cfg) return notConfigured();

        const { listDomains } = await import("../clients/cdn.js");
        const domains = await listDomains();

        if (domains.length === 0) {
          return {
            content: [{ type: "text", text: "## CDN 加速域名列表\n\n未找到任何加速域名。" }],
          };
        }

        return {
          content: [
            {
              type: "text",
              text: `## CDN 加速域名列表 (${domains.length})\n\n${renderCdnTable(domains)}`,
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 查询 CDN 域名失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  // === cdn_refresh: 刷新/预热 CDN 缓存 ===
  server.tool(
    "cdn_refresh",
    "刷新或预热腾讯云 CDN 缓存。type=url 刷新指定 URL；type=path 刷新指定目录（每个路径必须以 / 结尾，否则校验失败）",
    {
      urls: z
        .array(z.string())
        .describe("要刷新的 URL 或目录路径列表，例如 [\"https://example.com/a.css\"] 或 [\"https://example.com/path/\"]"),
      type: z
        .enum(["url", "path"])
        .describe("刷新类型: url(刷新指定 URL) 或 path(刷新指定目录，路径须以 / 结尾)"),
    },
    async ({ urls, type }): Promise<ToolResult> => {
      try {
        const cfg = getTencentConfig();
        if (!cfg) return notConfigured();

        logger.info(`cdn_refresh [${type}]: ${urls.length} 条`);

        const { refresh } = await import("../clients/cdn.js");
        const res = await refresh(urls, type);

        return {
          content: [
            {
              type: "text",
              text: [
                `## CDN 刷新任务已提交`,
                ``,
                `| 属性 | 值 |`,
                `|------|----|`,
                `| 类型 | ${type} |`,
                `| 数量 | ${urls.length} |`,
                `| 任务ID | \`${res.taskId}\` |`,
                ``,
                `> 刷新任务在边缘节点异步执行（通常 1~2 分钟内生效）。可用 \`cdn_task_status\` 查询任务进度。`,
              ].join("\n"),
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## CDN 刷新失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  // === cdn_task_status: 查询 CDN 刷新任务状态 ===
  server.tool(
    "cdn_task_status",
    "查询腾讯云 CDN 刷新任务的状态（fail 失败 / done 成功 / process 进行中）。可按任务ID查询，也可查询最近记录",
    {
      taskId: z
        .string()
        .optional()
        .describe("刷新任务 ID（cdn_refresh 返回）。留空则返回最近的刷新记录"),
      limit: z
        .number()
        .optional()
        .default(10)
        .describe("最多返回条数，默认 10"),
    },
    async ({ taskId, limit }): Promise<ToolResult> => {
      try {
        const cfg = getTencentConfig();
        if (!cfg) return notConfigured();

        logger.info(`cdn_task_status: taskId=${taskId || "(最近记录)"} limit=${limit}`);

        const { taskStatus } = await import("../clients/cdn.js");
        const tasks = await taskStatus(taskId, limit);

        if (tasks.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `## CDN 刷新任务状态\n\n${taskId ? `任务 \`${taskId}\` 无记录` : "最近无刷新记录"}。`,
              },
            ],
          };
        }

        const statusIcon: Record<string, string> = {
          done: "✅ done",
          process: "⏳ process",
          fail: "❌ fail",
        };
        const table =
          "| 任务ID | 目标 | 状态 | 类型 | 方式 | 提交时间 |\n" +
          "|--------|------|------|------|------|----------|\n" +
          tasks
            .map((t) => {
              const target = t.url.length > 60 ? t.url.slice(0, 57) + "..." : t.url;
              return `| \`${t.taskId}\` | ${target} | ${statusIcon[t.status] || t.status} | ${t.purgeType} | ${t.flushType || "-"} | ${t.createTime} |`;
            })
            .join("\n");

        return {
          content: [{ type: "text", text: `## CDN 刷新任务状态 (${tasks.length})\n\n${table}` }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 查询 CDN 刷新任务失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  return 7;
}
