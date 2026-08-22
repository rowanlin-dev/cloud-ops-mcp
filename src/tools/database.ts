/**
 * 数据库工具模块
 *
 * 提供 MySQL 数据库查询、管理能力
 * 支持直连和 SSH 隧道两种连接方式
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sshExec } from "../clients/ssh.js";
import { getDatabases, getDatabase } from "../config.js";
import { logger } from "../utils/logger.js";
import type { ToolResult } from "../types.js";

/**
 * 构建 MySQL 命令行连接参数
 */
function buildMySqlArgs(
  dbConfig: NonNullable<ReturnType<typeof getDatabase>>
): string {
  const parts: string[] = [];
  parts.push(`-h ${dbConfig.host}`);
  parts.push(`-P ${dbConfig.port}`);
  parts.push(`-u ${dbConfig.user}`);
  if (dbConfig.password) {
    parts.push(`-p'${dbConfig.password}'`);
  }
  if (dbConfig.database) {
    parts.push(`-D ${dbConfig.database}`);
  }
  parts.push(`-N`); // 跳过列名
  parts.push(`-s`); // 静默模式
  parts.push(`-e`);
  return parts.join(" ");
}

/**
 * 在目标服务器上执行 MySQL 查询
 * 如果配置了 sshServer，通过 SSH 隧道执行
 */
async function executeMySql(
  dbName: string,
  query: string,
  options?: { maxRows?: number; jsonOutput?: boolean }
): Promise<string> {
  const dbConfig = getDatabase(dbName);
  if (!dbConfig) {
    throw new Error(
      `Database "${dbName}" not found. Available: ${getDatabases().map((d) => d.name).join(", ") || "none"}`
    );
  }

  const { maxRows = 100, jsonOutput = true } = options || {};
  const mysqlArgs = buildMySqlArgs(dbConfig);

  let fullQuery = query;
  if (maxRows > 0 && !/[;]\s*$/.test(query)) {
    fullQuery += ` LIMIT ${maxRows}`;
  }

  // 通过 SSH 连接执行 MySQL 命令
  if (dbConfig.sshServer) {
    const result = await sshExec(
      dbConfig.sshServer,
      `mysql ${mysqlArgs} "${fullQuery.replace(/"/g, '\\"')}"`
    );
    if (!result.success) {
      throw new Error(`MySQL query failed: ${result.stderr || result.stdout}`);
    }
    return result.stdout;
  }

  // 本地直连
  const { execSync } = await import("child_process");
  try {
    return execSync(
      `mysql ${mysqlArgs} "${fullQuery.replace(/"/g, '\\"')}"`,
      { encoding: "utf-8", maxBuffer: 10 * 1024 * 1024 }
    ).trim();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`MySQL local query failed: ${message}`);
  }
}

/**
 * 注册所有数据库工具
 */
export function registerDatabaseTools(server: McpServer): number {
  // === db_query: 执行 SQL 查询 ===
  server.tool(
    "db_query",
    "在指定数据库上执行 SQL 查询（SELECT/INSERT/UPDATE/DELETE）。只读查询建议添加 LIMIT",
    {
      database: z
        .string()
        .describe("数据库名称，对应 .env 中 DATABASES 配置的 name 字段"),
      query: z.string().describe("要执行的 SQL 语句。只读查询建议添加 LIMIT 子句"),
      maxRows: z
        .number()
        .optional()
        .default(100)
        .describe("最大返回行数，默认 100"),
    },
    async ({ database, query, maxRows }): Promise<ToolResult> => {
      try {
        logger.info(`db_query [${database}]: ${query.slice(0, 200)}`);

        // 安全检查：阻止危险操作
        const upperQuery = query.trim().toUpperCase();
        const dangerousOps = ["DROP ", "TRUNCATE ", "ALTER ", "GRANT ", "REVOKE "];
        for (const op of dangerousOps) {
          if (upperQuery.includes(op)) {
            return {
              content: [
                {
                  type: "text",
                  text: `## 操作被拒绝\n\nSQL 包含危险操作 \`${op}\`。请手动在服务器上执行此类操作。\n\n如需执行，请使用 \`server_exec\` 工具。`,
                },
              ],
              isError: true,
            };
          }
        }

        const rawOutput = await executeMySql(database, query, { maxRows });

        // 尝试格式化输出
        const rows = rawOutput
          .split("\n")
          .filter((l) => l.trim())
          .map((l) => l.split("\t"));

        if (rows.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `## 查询结果\n\n**数据库**: \`${database}\`\n\n_(查询返回 0 行)_\n\n\`\`\`sql\n${query}\n\`\`\``,
              },
            ],
          };
        }

        // 构建 Markdown 表格
        const tableRows = rows.map((row) => `| ${row.join(" | ")} |`);
        const headerCount = rows[0]?.length || 1;
        const header = `| ${Array(headerCount).fill("COL").join(" | ")} |\n|${Array(headerCount).fill("---").join("|")}|`;
        const table = [header, ...tableRows].join("\n");

        const text = [
          `## 查询结果 (${rows.length} 行)`,
          ``,
          `**数据库**: \`${database}\``,
          ``,
          table,
          ``,
          `\`\`\`sql`,
          query,
          `\`\`\``,
        ].join("\n");

        return { content: [{ type: "text", text }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 数据库查询失败\n\n**错误**: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // === db_list_databases: 列出所有数据库 ===
  server.tool(
    "db_list_databases",
    "列出 MySQL 服务器上所有数据库",
    {
      database: z.string().describe("通过哪个数据库配置的连接来查询（用于获取连接信息）"),
    },
    async ({ database }): Promise<ToolResult> => {
      try {
        const output = await executeMySql(database, "SHOW DATABASES", {
          maxRows: 0,
        });

        const dbList = output
          .split("\n")
          .filter((l) => l.trim())
          .map((name) => `- \`${name}\``)
          .join("\n");

        return {
          content: [
            {
              type: "text",
              text: `## 数据库列表\n\n${dbList}`,
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 查询数据库列表失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  // === db_list_tables: 列出数据库中的表 ===
  server.tool(
    "db_list_tables",
    "列出指定数据库中的所有表及其行数估算",
    {
      database: z.string().describe("数据库配置名称"),
      dbName: z.string().optional().describe("要查询的数据库名（可选，默认使用 DATABASES 配置中的 database）"),
    },
    async ({ database, dbName }): Promise<ToolResult> => {
      try {
        const targetDb = dbName;
        const query = targetDb
          ? `SELECT TABLE_NAME, TABLE_ROWS, ROUND(DATA_LENGTH/1024/1024,2) AS SIZE_MB FROM information_schema.TABLES WHERE TABLE_SCHEMA='${targetDb}' ORDER BY TABLE_ROWS DESC`
          : `SHOW TABLE STATUS`;

        const output = await executeMySql(database, query, { maxRows: 0 });

        const rows = output.split("\n").filter((l) => l.trim()).map((l) => l.split("\t"));

        const header = "| 表名 | 行数 | 大小(MB) |\n|------|------|----------|";
        const tableRows = rows
          .map((r) => `| ${r[0] || "-"} | ${r[1] || "-"} | ${r[2] || "-"} |`)
          .join("\n");

        return {
          content: [
            {
              type: "text",
              text: `## 表列表\n\n${header}\n${tableRows}`,
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 查询表列表失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  return 3;
}
