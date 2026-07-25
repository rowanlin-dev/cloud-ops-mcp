#!/usr/bin/env node

/**
 * CloudOps MCP Server — 主入口
 *
 * 统一云运维 MCP 服务器，同时支持阿里云和腾讯云。
 * 通过 MCP 协议为 AI Agent 提供：
 *   - 服务器管理 (SSH 远程执行)
 *   - 项目部署 (Git/Docker/PM2)
 *   - 数据库查询 (MySQL)
 *   - 文件管理 (列表/读写/搜索)
 *   - 云平台管理 (ECS/CVM 实例)
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerServerTools } from "./tools/server.js";
import { registerDeployTools } from "./tools/deploy.js";
import { registerDatabaseTools } from "./tools/database.js";
import { registerFileTools } from "./tools/file.js";
import { registerCloudTools } from "./tools/cloud.js";
import { registerDnsCdnTools } from "./tools/dnscdn.js";
import { registerCosTools } from "./tools/cos.js";
import { getSshServers, getDatabases, getAliyunConfig, getTencentConfig } from "./config.js";
import { closeAllConnections } from "./clients/ssh.js";
import { logger } from "./utils/logger.js";

// === 创建 MCP Server 实例 ===
const server = new McpServer({
  name: "cloud-ops-mcp",
  version: "1.0.0",
});

// === 启动信息 ===
const aliCfg = getAliyunConfig();
const tcCfg = getTencentConfig();
const sshList = getSshServers();
const dbList = getDatabases();

logger.info("=== CloudOps MCP Server Starting ===");
logger.info(`SSH Servers: ${sshList.map((s) => s.name).join(", ") || "none"}`);
logger.info(`Databases: ${dbList.map((d) => d.name).join(", ") || "none"}`);
logger.info(`Alibaba Cloud: ${aliCfg ? `configured (${aliCfg.region})` : "not configured"}`);
logger.info(`Tencent Cloud: ${tcCfg ? `configured (${tcCfg.region})` : "not configured"}`);

// === 注册所有工具模块 ===
registerServerTools(server);
registerFileTools(server);
registerDeployTools(server);
registerDatabaseTools(server);
registerCloudTools(server);
registerDnsCdnTools(server);
registerCosTools(server);

// === 工具统计 ===
const toolCount =
  4 + // server tools (exec, info, list, add)
  2 + // deploy tools (project, status)
  3 + // db tools (query, list_databases, list_tables)
  4 + // file tools (list, read, write, search)
  2 +  // cloud tools (list_instances, instance_info)
  6 +  // dnscdn tools (dns_list_domains, dns_list_records, dns_create_record, dns_delete_record, cdn_list_domains, cdn_refresh)
  4;    // cos tools (cos_get_bucket_acl, cos_get_bucket_policy, cos_set_bucket_private, cos_check_public_read)

logger.info(`Total tools registered: ${toolCount}`);

// === 启动 MCP Transport ===
async function main() {
  const transport = new StdioServerTransport();

  // 优雅关闭
  process.on("SIGINT", async () => {
    logger.info("Received SIGINT, shutting down...");
    closeAllConnections();
    await server.close();
    process.exit(0);
  });

  process.on("SIGTERM", async () => {
    logger.info("Received SIGTERM, shutting down...");
    closeAllConnections();
    await server.close();
    process.exit(0);
  });

  await server.connect(transport);
  logger.info("CloudOps MCP Server is ready (stdio transport)");
}

main().catch((err) => {
  logger.error("Fatal error during startup", err);
  process.exit(1);
});
