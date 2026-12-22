/**
 * 腾讯云 SSL 证书管理与 CDN 证书绑定工具模块
 *
 * 工具：
 *   - ssl_list_certificates      ：列出 SSL 证书（只读，可关键词过滤）
 *   - cdn_https_status           ：查 CDN 域名当前 HTTPS / 证书绑定（只读）
 *   - ssl_apply_free_certificate ：申请 TrustAsia DV Free 证书（写，默认 dryRun）
 *   - cdn_bind_certificate       ：把证书绑定到 CDN 域名 HTTPS（写，默认 dryRun）
 *
 * 风格与 dnscdn.ts 保持一致：server.tool(name, desc, zodSchema, handler)，
 * handler 内统一 try/catch，失败返回 isError；写操作默认 dryRun=true 只预演。
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getTencentConfig } from "../config.js";
import { logger } from "../utils/logger.js";
import { notConfigured } from "../utils/msg.js";
import type { ToolResult } from "../types.js";

/** 解析云侧时间（北京时间，无时区标记） */
function parseCertTime(s: string): Date | null {
  if (!s) return null;
  const d = new Date(s.replace(" ", "T") + "+08:00");
  return Number.isNaN(d.getTime()) ? null : d;
}

/** 剩余天数（向上取整；已过期为负） */
function daysLeft(endTime: string): number | null {
  const d = parseCertTime(endTime);
  if (!d) return null;
  return Math.ceil((d.getTime() - Date.now()) / 86400000);
}

/** 过期状态标记 */
function expiryMark(endTime: string): string {
  const n = daysLeft(endTime);
  if (n === null) return "-";
  if (n < 0) return `❌ 已过期 ${-n} 天`;
  if (n === 0) return "⚠️ 今天到期";
  if (n <= 30) return `⚠️ 剩 ${n} 天`;
  return `剩 ${n} 天`;
}

function renderCertTable(
  certs: Array<{
    id: string;
    domain: string;
    san: string[];
    statusName: string;
    status: number;
    endTime: string;
    alias: string;
  }>
): string {
  return (
    "| 证书ID | 域名 | SAN | 状态 | 过期时间 | 剩余 | 别名 |\n" +
    "|--------|------|-----|------|----------|------|------|\n" +
    certs
      .map((c) => {
        const san = c.san.length ? c.san.join(", ") : "-";
        const status = c.statusName || (c.status >= 0 ? String(c.status) : "-");
        return `| \`${c.id}\` | ${c.domain || "-"} | ${san} | ${status} | ${c.endTime || "-"} | ${expiryMark(c.endTime)} | ${c.alias || "-"} |`;
      })
      .join("\n")
  );
}

/**
 * 注册 SSL 证书与 CDN HTTPS 工具
 */
export function registerSslTools(server: McpServer): number {
  // === ssl_list_certificates: 列出 SSL 证书 ===
  server.tool(
    "ssl_list_certificates",
    "列出腾讯云 SSL 证书（证书ID/域名/SAN/状态/过期时间/剩余天数/别名），可按域名、SAN、别名或证书ID 关键词过滤；已过期与 30 天内到期会标出",
    {
      keyword: z
        .string()
        .optional()
        .describe("可选：按域名 / SAN / 别名 / 证书ID 子串过滤（不区分大小写）"),
    },
    async ({ keyword }): Promise<ToolResult> => {
      try {
        const cfg = getTencentConfig();
        if (!cfg) return notConfigured();

        logger.info(`ssl_list_certificates: keyword=${keyword || "(none)"}`);

        const { listCertificates } = await import("../clients/ssl.js");
        const certs = await listCertificates(keyword);

        if (certs.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `## SSL 证书列表\n\n未找到匹配的证书${keyword ? `（关键词: ${keyword}）` : ""}。`,
              },
            ],
          };
        }

        return {
          content: [
            {
              type: "text",
              text: `## SSL 证书列表 (${certs.length})\n\n${renderCertTable(certs)}`,
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 查询 SSL 证书失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  // === cdn_https_status: 查 CDN 域名 HTTPS 证书绑定 ===
  server.tool(
    "cdn_https_status",
    "查询腾讯云 CDN 域名的 HTTPS 配置与证书绑定（HTTPS 开关、证书ID/证书名/过期时间/剩余天数、强制跳转）。不传 domains 则查全部 CDN 域名；过期的证书会标出",
    {
      domains: z
        .array(z.string())
        .optional()
        .describe("可选：CDN 域名列表，例如 [\"www.example.com\"]；不传则查询全部"),
    },
    async ({ domains }): Promise<ToolResult> => {
      try {
        const cfg = getTencentConfig();
        if (!cfg) return notConfigured();

        logger.info(`cdn_https_status: domains=${domains?.join(",") || "(all)"}`);

        const { describeDomainHttps } = await import("../clients/cdn.js");
        const list = await describeDomainHttps(domains);

        if (list.length === 0) {
          return {
            content: [{ type: "text", text: "## CDN HTTPS 状态\n\n未找到匹配的 CDN 域名。" }],
          };
        }

        const table =
          "| 域名 | 状态 | HTTPS | 证书ID | 证书名 | 过期时间 | 剩余 | 强制HTTPS |\n" +
          "|------|------|-------|--------|--------|----------|------|-----------|\n" +
          list
            .map((d) => {
              const httpsOn = d.httpsSwitch === "on";
              const redirect = d.forceRedirectSwitch === "on" ? `on (${d.redirectStatusCode || 301})` : "off";
              return `| \`${d.domain}\` | ${d.status} | ${httpsOn ? "on" : "off"} | ${d.certId ? `\`${d.certId}\`` : "-"} | ${d.certName || "-"} | ${d.expireTime || "-"} | ${expiryMark(d.expireTime)} | ${redirect} |`;
            })
            .join("\n");

        const hasExpired = list.some((d) => {
          const n = daysLeft(d.expireTime);
          return d.httpsSwitch === "on" && n !== null && n < 0;
        });

        return {
          content: [
            {
              type: "text",
              text:
                `## CDN 域名 HTTPS 证书状态 (${list.length})\n\n${table}` +
                (hasExpired
                  ? `\n\n> ⚠️ 存在已过期证书的 CDN 域名。可用 \`ssl_apply_free_certificate\` 申请新证书，再用 \`cdn_bind_certificate\` 绑定。`
                  : ""),
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 查询 CDN HTTPS 状态失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  // === ssl_apply_free_certificate: 申请免费 DV 证书 ===
  server.tool(
    "ssl_apply_free_certificate",
    "申请腾讯云 TrustAsia C1 DV Free 免费证书（有效期 3 个月，DNS_AUTO 自动验证，签发后自动删除验证记录）。写操作：默认 dryRun=true 只预演，需显式 dryRun=false 才真正申请",
    {
      domain: z.string().describe("证书绑定的主域名，例如 example.com（签发后 SAN 自动包含 www）"),
      alias: z.string().optional().describe("证书别名（可选，便于辨认）"),
      dryRun: z
        .boolean()
        .optional()
        .default(true)
        .describe("默认 true 只预演；传 false 才真正调用申请接口"),
    },
    async ({ domain, alias, dryRun }): Promise<ToolResult> => {
      try {
        const cfg = getTencentConfig();
        if (!cfg) return notConfigured();

        const isDry = dryRun !== false;
        logger.info(`ssl_apply_free_certificate [${domain}]: dryRun=${isDry}`);

        if (isDry) {
          return {
            content: [
              {
                type: "text",
                text: [
                  `## 预演（dryRun）— 尚未申请证书`,
                  ``,
                  `| 项 | 值 |`,
                  `|----|----|`,
                  `| 主域名 | \`${domain}\` |`,
                  `| 证书类型 | TrustAsia C1 DV Free（PackageType 83） |`,
                  `| 有效期 | 3 个月 |`,
                  `| 验证方式 | DNS_AUTO（需域名在腾讯云 DNSPod 且同账号） |`,
                  `| 别名 | ${alias || `${domain} 自动申请`} |`,
                  ``,
                  `确认无误后传 \`dryRun=false\` 执行申请。`,
                ].join("\n"),
              },
            ],
          };
        }

        const { applyFreeCertificate } = await import("../clients/ssl.js");
        const res = await applyFreeCertificate({ domain, alias });

        return {
          content: [
            {
              type: "text",
              text: [
                `## 免费证书申请已提交`,
                ``,
                `| 项 | 值 |`,
                `|----|----|`,
                `| 证书ID | \`${res.certificateId}\` |`,
                `| 主域名 | \`${domain}\` |`,
                `| RequestId | ${res.requestId} |`,
                ``,
                `> DNS_AUTO 验证通常数分钟内签发。可用 \`ssl_list_certificates(keyword="${domain}")\` 查看状态；就绪后用 \`cdn_bind_certificate\` 绑定到 CDN 域名。`,
              ].join("\n"),
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 申请免费证书失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  // === cdn_bind_certificate: 绑定证书到 CDN 域名 ===
  server.tool(
    "cdn_bind_certificate",
    "把指定 SSL 证书绑定到腾讯云 CDN 域名的 HTTPS 配置（同时开启 HTTPS 开关）。写操作：默认 dryRun=true 只预演，需显式 dryRun=false 才真正绑定",
    {
      domain: z.string().describe("CDN 加速域名，例如 www.example.com"),
      certId: z.string().describe("SSL 证书 ID（来自 ssl_list_certificates 或 ssl_apply_free_certificate）"),
      dryRun: z
        .boolean()
        .optional()
        .default(true)
        .describe("默认 true 只预演；传 false 才真正调用绑定接口"),
    },
    async ({ domain, certId, dryRun }): Promise<ToolResult> => {
      try {
        const cfg = getTencentConfig();
        if (!cfg) return notConfigured();

        const isDry = dryRun !== false;
        logger.info(`cdn_bind_certificate [${domain}] <- ${certId}: dryRun=${isDry}`);

        if (isDry) {
          return {
            content: [
              {
                type: "text",
                text: [
                  `## 预演（dryRun）— 尚未绑定证书`,
                  ``,
                  `| 项 | 值 |`,
                  `|----|----|`,
                  `| CDN 域名 | \`${domain}\` |`,
                  `| 目标证书ID | \`${certId}\` |`,
                  `| 动作 | UpdateDomainConfig：Https.Switch=on + CertInfo.CertId |`,
                  ``,
                  `确认无误后传 \`dryRun=false\` 执行绑定。`,
                ].join("\n"),
              },
            ],
          };
        }

        const { bindCertificate } = await import("../clients/cdn.js");
        const res = await bindCertificate(domain, certId);

        return {
          content: [
            {
              type: "text",
              text: [
                `## CDN 证书绑定成功`,
                ``,
                `| 项 | 值 |`,
                `|----|----|`,
                `| CDN 域名 | \`${domain}\` |`,
                `| 证书ID | \`${certId}\` |`,
                `| RequestId | ${res.requestId} |`,
                ``,
                `> 边缘节点通常 1~5 分钟内生效，可用 \`cdn_https_status(domains=["${domain}"])\` 复查。`,
              ].join("\n"),
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 绑定 CDN 证书失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  return 4;
}
