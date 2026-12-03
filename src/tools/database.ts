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
  dbConfig: NonNullable<ReturnType<typeof getDatabase>>,
  options?: { headers?: boolean }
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
  // db_query 需要表头才能给出真实列名；其他工具（列库/列表）解析的是纯数据行，
  // 带表头会把 "Database"/"Tables" 当成一条记录，所以只在需要时跳过 -N。
  if (!(options && options.headers)) {
    parts.push(`-N`); // 跳过列名
  }
  // 用 -B（batch）而不是 -s（silent）：-s 会连列名一起吞掉，
  // 导致 db_query 只能拿到数据行、表头永远只能是占位的 COL。
  parts.push(`-B`); // 制表符分隔、非交互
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
  options?: { maxRows?: number; jsonOutput?: boolean; headers?: boolean }
): Promise<string> {
  const dbConfig = getDatabase(dbName);
  if (!dbConfig) {
    throw new Error(
      `Database "${dbName}" not found. Available: ${getDatabases().map((d) => d.name).join(", ") || "none"}`
    );
  }

  const { maxRows = 100, jsonOutput = true, headers = false } = options || {};
  const mysqlArgs = buildMySqlArgs(dbConfig, { headers });

  let fullQuery = query;
  // 只对查询语句追加 LIMIT。给 CREATE / INSERT / UPDATE / DELETE 追加会直接
  // 变成语法错误（ERROR 1064），表现为「写操作全部失败」，很容易被误判成权限问题。
  const isReadQuery = /^\s*(SELECT|WITH|SHOW|DESCRIBE|DESC|EXPLAIN)\b/i.test(query);
  if (maxRows > 0 && isReadQuery && !/;\s*$/.test(query)) {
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

        const rawOutput = await executeMySql(database, query, { maxRows, headers: true });

        // 尝试格式化输出：第一行是列名（headers:true 时不再带 -N）
        const allRows = rawOutput
          .split("\n")
          .filter((l) => l.trim())
          .map((l) => l.split("\t"));
        const colNames = allRows.length > 0 ? allRows[0] : [];
        const rows = allRows.slice(1);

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
        // 列名取不到时仍退回 COL，避免输出畸形
        const headerCount = rows[0]?.length || colNames.length || 1;
        const headerNames = colNames.length === headerCount && colNames.some((c) => c.trim())
          ? colNames.map((c) => c.trim().replace(/\|/g, "\\|"))
          : Array(headerCount).fill("COL");
        const header = `| ${headerNames.join(" | ")} |\n|${Array(headerCount).fill("---").join("|")}|`;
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
        // 统一走 information_schema 取固定的三列。
        // 不能对无 dbName 的情况用 SHOW TABLE STATUS：那个结果集是
        // Name/Engine/Version/Row_format/Rows/...，取 r[1]、r[2] 会把
        // 「引擎」「版本号」当成「行数」「大小」显示出来。
        const cfg = getDatabase(database);
        const targetDb = dbName || cfg?.database || "";
        const schemaCond = targetDb ? `TABLE_SCHEMA='${targetDb}'` : "TABLE_SCHEMA=DATABASE()";
        const query =
          `SELECT TABLE_NAME, TABLE_ROWS, ROUND(DATA_LENGTH/1024/1024,2) AS SIZE_MB ` +
          `FROM information_schema.TABLES WHERE ${schemaCond} ORDER BY TABLE_ROWS DESC`;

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
