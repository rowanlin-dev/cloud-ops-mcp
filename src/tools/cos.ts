/**
 * 腾讯云 COS（对象存储）管理工具模块
 *
 * 提供桶 ACL 读取、桶策略读取、桶设为私有、以及匿名可读综合检查能力。
 * 风格与 dnscdn.ts 保持一致：server.tool(name, desc, zodSchema, handler)，
 * handler 内统一 try/catch，失败返回 isError，未配置凭证时返回友好提示。
 *
 * 典型用途：上线前安全自检（确认私有证件照等敏感对象不会因桶「公有读」而泄露）。
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getTencentConfig } from "../config.js";
import { logger } from "../utils/logger.js";
import type { ToolResult } from "../types.js";
import {
  getBucketAcl,
  getBucketPolicy,
  putBucketAclPrivate,
  checkBucketPublicRead,
  aclGrantsAnonymousRead,
  policyGrantsAnonymousRead,
} from "../clients/cos.js";

/** 未配置腾讯云凭证时的统一提示 */
function notConfigured(): ToolResult {
  return {
    content: [
      {
        type: "text",
        text: "未配置腾讯云凭证。请在 .env 中设置 `TENCENT_CLOUD_SECRET_ID` 和 `TENCENT_CLOUD_SECRET_KEY`",
      },
    ],
  };
}

/**
 * 注册 COS 管理工具
 */
export function registerCosTools(server: McpServer): void {
  // === cos_get_bucket_acl: 获取桶 ACL ===
  server.tool(
    "cos_get_bucket_acl",
    "获取腾讯云 COS 存储桶的访问权限（ACL），包含 ACL 级别与各项授权（读/写/ACP/完全控制）。用于确认桶是否对匿名开放读。",
    {
      bucket: z
        .string()
        .describe("存储桶名称，例如 campusbuzz-images-1312192644"),
      region: z
        .string()
        .optional()
        .describe("存储桶地域，例如 ap-guangzhou（不填则用全局配置 region）"),
    },
    async ({ bucket, region }): Promise<ToolResult> => {
      try {
        const cfg = getTencentConfig();
        if (!cfg) return notConfigured();
        const rgn = region || cfg.region;

        const acl = await getBucketAcl(bucket, rgn);
        const anon = aclGrantsAnonymousRead(acl);

        return {
          content: [
            {
              type: "text",
              text: [
                `## COS 桶 ACL: \`${bucket}\` (${rgn})`,
                ``,
                `| 属性 | 值 |`,
                `|------|----|`,
                `| ACL 级别 | \`${acl.ACL || "未设置"}\` |`,
                `| GrantRead | ${acl.GrantRead || "—"} |`,
                `| GrantWrite | ${acl.GrantWrite || "—"} |`,
                `| GrantReadAcp | ${acl.GrantReadAcp || "—"} |`,
                `| GrantFullControl | ${acl.GrantFullControl || "—"} |`,
                ``,
                anon
                  ? `⚠️ **该桶对匿名开放读（公有读）**，敏感对象存在泄露风险，建议设为私有。`
                  : `✅ 该桶 ACL 未向匿名开放读。`,
              ].join("\n"),
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 获取 COS 桶 ACL 失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  // === cos_get_bucket_policy: 获取桶策略 ===
  server.tool(
    "cos_get_bucket_policy",
    "获取腾讯云 COS 存储桶的桶策略（Bucket Policy）。用于检查是否存在向匿名主体授予读权限的策略。",
    {
      bucket: z.string().describe("存储桶名称"),
      region: z.string().optional().describe("存储桶地域，不填则用全局配置 region"),
    },
    async ({ bucket, region }): Promise<ToolResult> => {
      try {
        const cfg = getTencentConfig();
        if (!cfg) return notConfigured();
        const rgn = region || cfg.region;

        const { getBucketPolicy } = await import("../clients/cos.js");
        const policy = await getBucketPolicy(bucket, rgn);

        if (!policy) {
          return {
            content: [
              { type: "text", text: `## COS 桶策略: \`${bucket}\`\n\n该桶无自定义桶策略（继承桶 ACL）。` },
            ],
          };
        }

        const anon = policyGrantsAnonymousRead(policy);
        const policyText =
          typeof policy === "string" ? policy : JSON.stringify(policy.Policy || policy, null, 2);

        return {
          content: [
            {
              type: "text",
              text: [
                `## COS 桶策略: \`${bucket}\``,
                ``,
                anon
                  ? `⚠️ **桶策略包含匿名读授权**，直链可绕过应用鉴权，建议移除。`
                  : `✅ 桶策略未向匿名开放读。`,
                ``,
                `### 策略内容`,
                `\`\`\`json`,
                policyText,
                `\`\`\``,
              ].join("\n"),
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 获取 COS 桶策略失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  // === cos_set_bucket_private: 将桶设为私有 ===
  server.tool(
    "cos_set_bucket_private",
    "将腾讯云 COS 存储桶 ACL 设为「私有读写」（覆盖式 PUT，ACL='private'）。用于修复因「公有读」导致敏感对象可被匿名访问的安全风险。",
    {
      bucket: z.string().describe("存储桶名称"),
      region: z.string().optional().describe("存储桶地域，不填则用全局配置 region"),
    },
    async ({ bucket, region }): Promise<ToolResult> => {
      try {
        const cfg = getTencentConfig();
        if (!cfg) return notConfigured();
        const rgn = region || cfg.region;

        logger.info(`cos_set_bucket_private [${bucket}] region=${rgn}`);

        const { putBucketAclPrivate } = await import("../clients/cos.js");
        await putBucketAclPrivate(bucket, rgn);

        return {
          content: [
            {
              type: "text",
              text: [
                `## 已将 COS 桶设为私有`,
                ``,
                `| 属性 | 值 |`,
                `|------|----|`,
                `| 桶 | \`${bucket}\` |`,
                `| 地域 | ${rgn} |`,
                `| 新 ACL | \`private\` |`,
                ``,
                `✅ 桶已设为私有读写，匿名请求将返回 403。`,
                `> 注意：若使用了 CDN / 自定义域名加速，还需确认 CDN 侧未开启公有访问或已配置回源/URL 鉴权。`,
              ].join("\n"),
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 设置 COS 桶私有失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  // === cos_check_public_read: 综合检查匿名可读 ===
  server.tool(
    "cos_check_public_read",
    "综合检查腾讯云 COS 存储桶是否对匿名（未授权）开放读：同时校验桶 ACL 与桶策略是否包含匿名读授权。用于上线前安全自检，确认私有证件照等敏感对象不会泄露。",
    {
      bucket: z.string().describe("存储桶名称"),
      region: z.string().optional().describe("存储桶地域，不填则用全局配置 region"),
    },
    async ({ bucket, region }): Promise<ToolResult> => {
      try {
        const cfg = getTencentConfig();
        if (!cfg) return notConfigured();
        const rgn = region || cfg.region;

        const { checkBucketPublicRead } = await import("../clients/cos.js");
        const res = await checkBucketPublicRead(bucket, rgn);

        return {
          content: [
            {
              type: "text",
              text: [
                `## COS 桶匿名可读检查: \`${bucket}\` (${rgn})`,
                ``,
                `| 检查项 | 结果 |`,
                `|--------|------|`,
                `| 桶 ACL 匿名读 | ${res.acl && aclGrantsAnonymousRead(res.acl) ? "⚠️ 是" : "✅ 否"} |`,
                `| 桶策略匿名读 | ${res.policyAnon ? "⚠️ 是" : "✅ 否"}${res.policy ? "" : "（无桶策略）"} |`,
                ``,
                res.publicRead
                  ? `🔴 **结论：该桶对匿名开放读，存在敏感对象泄露风险。建议调用 cos_set_bucket_private 修复。**`
                  : `🟢 **结论：该桶未对匿名开放读，存储层安全。**`,
              ].join("\n"),
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## COS 桶匿名可读检查失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );
}
