/**
 * 云平台工具模块
 *
 * 提供阿里云(ECS + 轻量应用服务器)和腾讯云(CVM)的实例查询能力
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getAliyunConfig, getTencentConfig } from "../config.js";
import { logger } from "../utils/logger.js";
import type { ToolResult, CloudInstance } from "../types.js";

/**
 * 渲染内存单位
 *
 * ECS DescribeInstances 返回的 memory 单位是 MB；
 * SWAS ListInstances 与腾讯云 CVM/Lighthouse 返回的都是 GiB/GB。
 */
function memoryUnit(ins: CloudInstance): string {
  return ins.product === "ecs" ? "MB" : "GB";
}

/**
 * 将实例列表渲染为 Markdown 表格
 */
function renderInstanceTable(instances: CloudInstance[]): string {
  return (
    "| 实例ID | 名称 | 状态 | 公网IP | 内网IP | 配置 | 系统 | 到期时间 |\n" +
    "|--------|------|------|--------|--------|------|------|----------|\n" +
    instances
      .map((ins) => {
        const expiry = ins.expiredTime
          ? ins.expiredTime.substring(0, 10)
          : "-";
        return `| \`${ins.id}\` | ${ins.name} | ${ins.status} | ${ins.publicIp || "-"} | ${ins.privateIp || "-"} | ${ins.cpu}C/${ins.memory}${memoryUnit(ins)} | ${ins.osName} | ${expiry} |`;
      })
      .join("\n")
  );
}

/**
 * 注册所有云平台工具
 */
export function registerCloudTools(server: McpServer): number {
  // === cloud_list_instances: 列出云实例 ===
  server.tool(
    "cloud_list_instances",
    "列出阿里云实例（ECS + 轻量应用服务器 SWAS）和/或腾讯云实例（CVM 云服务器 + Lighthouse 轻量应用服务器）。SWAS 会自动扫描多个区域查找实例",
    {
      provider: z
        .enum(["aliyun", "tencent", "all"])
        .optional()
        .default("all")
        .describe("云服务商: aliyun(阿里云), tencent(腾讯云), all(全部)"),
    },
    async ({ provider }): Promise<ToolResult> => {
      const results: string[] = [];

      try {
        // === 阿里云 ===
        if (provider === "aliyun" || provider === "all") {
          const aliyunCfg = getAliyunConfig();
          if (aliyunCfg) {
            const aliyunSections: string[] = [];

            // --- ECS ---
            try {
              const { listEcsInstances } = await import("../clients/aliyun.js");
              const instances = await listEcsInstances();

              if (instances.length === 0) {
                aliyunSections.push(`#### ECS\n\n所有区域均未找到实例。`);
              } else {
                const regions = [...new Set(instances.map((i) => i.region))];
                aliyunSections.push(
                  `#### ECS (${instances.length} 台, ${regions.join(", ")})\n\n${renderInstanceTable(instances)}`
                );
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              aliyunSections.push(`#### ECS\n\n查询失败: ${msg}`);
            }

            // --- SWAS (轻量应用服务器) ---
            try {
              const { listSwasInstances } = await import("../clients/aliyun.js");
              const instances = await listSwasInstances();

              if (instances.length === 0) {
                aliyunSections.push(
                  `#### 轻量应用服务器 (SWAS)\n\n所有区域均未找到实例。`
                );
              } else {
                const regions = [...new Set(instances.map((i) => i.region))];
                aliyunSections.push(
                  `#### 轻量应用服务器 (SWAS) (${instances.length} 台, ${regions.join(", ")})\n\n${renderInstanceTable(instances)}`
                );
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              aliyunSections.push(`#### 轻量应用服务器 (SWAS)\n\n查询失败: ${msg}`);
            }

            results.push(`### 阿里云\n\n${aliyunSections.join("\n\n")}`);
          } else {
            results.push(
              "### 阿里云\n\n未配置凭证。请在 .env 中设置 `ALIBABA_CLOUD_ACCESS_KEY_ID` 和 `ALIBABA_CLOUD_ACCESS_KEY_SECRET`"
            );
          }
        }

        // === 腾讯云 ===
        if (provider === "tencent" || provider === "all") {
          const tencentCfg = getTencentConfig();
          if (tencentCfg) {
            const tencentSections: string[] = [];

            // --- CVM (云服务器) ---
            try {
              const { listCvmInstances } = await import("../clients/tencent.js");
              const instances = await listCvmInstances();
              if (instances.length === 0) {
                tencentSections.push(
                  `#### CVM (云服务器)\n\n区域 (${tencentCfg.region}) 没有实例。`
                );
              } else {
                tencentSections.push(
                  `#### CVM (云服务器) (${instances.length} 台, ${tencentCfg.region})\n\n${renderInstanceTable(instances)}`
                );
              }
            } catch (err) {
              tencentSections.push(
                `#### CVM (云服务器)\n\n查询失败: ${err instanceof Error ? err.message : String(err)}`
              );
            }

            // --- Lighthouse (轻量应用服务器) ---
            try {
              const { listLighthouseInstances } = await import("../clients/tencent.js");
              const instances = await listLighthouseInstances();
              if (instances.length === 0) {
                tencentSections.push(
                  `#### 轻量应用服务器 (Lighthouse)\n\n没有实例。`
                );
              } else {
                tencentSections.push(
                  `#### 轻量应用服务器 (Lighthouse) (${instances.length} 台)\n\n${renderInstanceTable(instances)}`
                );
              }
            } catch (err) {
              tencentSections.push(
                `#### 轻量应用服务器 (Lighthouse)\n\n查询失败: ${err instanceof Error ? err.message : String(err)}`
              );
            }

            results.push(`### 腾讯云\n\n${tencentSections.join("\n\n")}`);
          } else {
            results.push(
              "### 腾讯云\n\n未配置凭证。请在 .env 中设置 `TENCENT_CLOUD_SECRET_ID` 和 `TENCENT_CLOUD_SECRET_KEY`"
            );
          }
        }

        return {
          content: [{ type: "text", text: `## 云实例列表\n\n${results.join("\n\n---\n\n")}` }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 查询云实例失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  // === cloud_instance_info: 获取实例详情 ===
  server.tool(
    "cloud_instance_info",
    "获取指定云实例的详细信息。阿里云自动识别 ECS/轻量应用服务器(SWAS)；腾讯云自动识别 CVM/轻量应用服务器(Lighthouse)",
    {
      provider: z
        .enum(["aliyun", "tencent"])
        .describe("云服务商"),
      instanceId: z.string().describe("实例 ID"),
    },
    async ({ provider, instanceId }): Promise<ToolResult> => {
      try {
        logger.info(`cloud_instance_info [${provider}]: ${instanceId}`);

        if (provider === "aliyun") {
          let ins: CloudInstance | null = null;
          let productType = "";

          // 先尝试 ECS
          try {
            const { getEcsInstance } = await import("../clients/aliyun.js");
            ins = await getEcsInstance(instanceId);
            if (ins) productType = "ECS";
          } catch (err) {
            logger.info(`ECS lookup failed, trying SWAS: ${err instanceof Error ? err.message : err}`);
          }

          // ECS 没找到，尝试 SWAS
          if (!ins) {
            try {
              const { getSwasInstance } = await import("../clients/aliyun.js");
              ins = await getSwasInstance(instanceId);
              if (ins) productType = "轻量应用服务器 (SWAS)";
            } catch (err) {
              logger.info(`SWAS lookup also failed: ${err instanceof Error ? err.message : err}`);
            }
          }

          if (!ins) {
            return {
              content: [
                { type: "text", text: `## 实例未找到\n\n阿里云实例 \`${instanceId}\` 不存在（已搜索 ECS 和 SWAS）` },
              ],
              isError: true,
            };
          }

          const memUnit = "MB";
          return {
            content: [
              {
                type: "text",
                text: [
                  `## 阿里云 ${productType} 实例详情`,
                  ``,
                  `| 属性 | 值 |`,
                  `|------|----|`,
                  `| 实例 ID | \`${ins.id}\` |`,
                  `| 名称 | ${ins.name} |`,
                  `| 状态 | ${ins.status} |`,
                  `| 公网 IP | ${ins.publicIp || "-"} |`,
                  `| 内网 IP | ${ins.privateIp || "-"} |`,
                  `| 操作系统 | ${ins.osName} |`,
                  `| CPU | ${ins.cpu} 核 |`,
                  `| 内存 | ${ins.memory} ${memUnit} |`,
                  `| 区域 | ${ins.region} |`,
                  ins.expiredTime ? `| 到期时间 | ${ins.expiredTime.substring(0, 10)} |` : "",
                ].filter(Boolean).join("\n"),
              },
            ],
          };
        } else {
          // 先尝试 CVM
          let ins: CloudInstance | null = null;
          try {
            const { getCvmInstance } = await import("../clients/tencent.js");
            ins = await getCvmInstance(instanceId);
          } catch (err) {
            logger.info(`CVM lookup failed, trying Lighthouse: ${err instanceof Error ? err.message : err}`);
          }

          let productType = "CVM";
          if (!ins) {
            try {
              const { getLighthouseInstance } = await import("../clients/tencent.js");
              ins = await getLighthouseInstance(instanceId);
              if (ins) productType = "轻量应用服务器 (Lighthouse)";
            } catch (err) {
              logger.info(`Lighthouse lookup also failed: ${err instanceof Error ? err.message : err}`);
            }
          }

          if (!ins) {
            return {
              content: [
                {
                  type: "text",
                  text: `## 实例未找到\n\n腾讯云实例 \`${instanceId}\` 不存在（已搜索 CVM 和 Lighthouse）`,
                },
              ],
              isError: true,
            };
          }

          return {
            content: [
              {
                type: "text",
                text: [
                  `## 腾讯云 ${productType} 实例详情`,
                  ``,
                  `| 属性 | 值 |`,
                  `|------|----|`,
                  `| 实例 ID | \`${ins.id}\` |`,
                  `| 名称 | ${ins.name} |`,
                  `| 状态 | ${ins.status} |`,
                  `| 公网 IP | ${ins.publicIp || "-"} |`,
                  `| 内网 IP | ${ins.privateIp || "-"} |`,
                  `| 操作系统 | ${ins.osName} |`,
                  `| CPU | ${ins.cpu} 核 |`,
                  `| 内存 | ${ins.memory} GB |`,
                  `| 区域 | ${ins.region} |`,
                  ins.expiredTime ? `| 到期时间 | ${ins.expiredTime.substring(0, 10)} |` : "",
                ].filter(Boolean).join("\n"),
              },
            ],
          };
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 查询实例详情失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  return 2;
}
