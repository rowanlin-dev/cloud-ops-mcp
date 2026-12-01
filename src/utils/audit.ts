/**
 * 命令风险评估 + 审计日志
 *
 * 为 server_exec 提供危险命令拦截与全程审计能力。
 * 纯函数 assessCommand 便于自检；writeAuditLog 失败静默，绝不阻断命令执行。
 *
 * ponytail: 正则启发式，覆盖常见危险写法，不做 shell 语法解析。
 * 已知上限：`rm -r -f /`（分开写）不拦；`grep reboot` 这类含关键词的正常命令会误报 danger，
 * 需 force 放行（安全侧偏保守）。升级路径：接入 shell-quote 解析器。
 */

import { appendFileSync, mkdirSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { logger } from "./logger.js";

export type Risk = "safe" | "warn" | "danger";

export interface RiskResult {
  risk: Risk;
  reason?: string;
}

interface Rule {
  pattern: RegExp;
  reason: string;
}

/** 高危规则：命中即拦截，需 force:true 才放行 */
const DANGER_RULES: Rule[] = [
  {
    pattern: /\brm\b[^\n]*\s-[a-zA-Z]*(rf|fr)[a-zA-Z]*\s+\/\*?(\s|$|[;&|])/i,
    reason: "递归删除根目录 (rm -rf /)",
  },
  { pattern: /\bdd\b[^\n]*\bof=\/dev\//i, reason: "dd 覆写块设备" },
  { pattern: /\bmkfs(\.[a-z0-9]+)?\b/i, reason: "mkfs 格式化文件系统" },
  { pattern: />\s*\/dev\/(sd|hd|nvme|vd|xvd)/i, reason: "重定向覆盖磁盘设备" },
  { pattern: /\b(shutdown|reboot|halt|poweroff)\b/i, reason: "关机 / 重启命令" },
  { pattern: /\binit\s+[06]\b/i, reason: "init 切换运行级(关机/重启)" },
  { pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: "fork 炸弹" },
  { pattern: /\bchmod\s+-R\s+777\s+\/(\s|$)/i, reason: "对根目录放开全部权限" },
  { pattern: />\s*\/etc\/(passwd|shadow|sudoers)/i, reason: "覆写系统认证文件" },
];

/** 警告规则：放行，但审计标记 warn 并在输出提示 */
const WARN_RULES: Rule[] = [
  { pattern: /\brm\s+-[a-zA-Z]*r/i, reason: "递归删除" },
  { pattern: /\bsystemctl\s+(stop|disable|mask)\b/i, reason: "停止/禁用系统服务" },
  { pattern: /\b(killall|pkill)\b/i, reason: "批量杀进程" },
  { pattern: /\bchmod\s+-R\s+777\b/i, reason: "递归放开权限 777" },
  { pattern: /\biptables\s+-F\b/i, reason: "清空防火墙规则" },
  { pattern: /\btruncate\b/i, reason: "截断文件" },
  { pattern: /\bdrop\s+(database|table)\b/i, reason: "删除数据库/表" },
];

/**
 * 评估命令风险等级（纯函数）
 */
export function assessCommand(command: string): RiskResult {
  for (const r of DANGER_RULES) {
    if (r.pattern.test(command)) return { risk: "danger", reason: r.reason };
  }
  for (const r of WARN_RULES) {
    if (r.pattern.test(command)) return { risk: "warn", reason: r.reason };
  }
  return { risk: "safe" };
}

export interface AuditEntry {
  ts: string;
  server: string;
  command: string;
  risk: Risk;
  action: "blocked" | "executed";
  success?: boolean;
  exitCode?: number | null;
  duration?: number;
}

/**
 * 审计日志路径：~/.cloud-ops-mcp/audit.log
 * 放在用户主目录，天然不随仓库提交。
 */
export function getAuditLogPath(): string {
  return join(homedir(), ".cloud-ops-mcp", "audit.log");
}

/**
 * 追加写入审计日志（JSONL）。任何失败静默，绝不影响命令执行。
 */
export function writeAuditLog(entry: AuditEntry): void {
  try {
    const dir = join(homedir(), ".cloud-ops-mcp");
    mkdirSync(dir, { recursive: true });
    appendFileSync(getAuditLogPath(), JSON.stringify(entry) + "\n", "utf-8");
  } catch (err) {
    logger.warn(
      "写审计日志失败（不影响命令执行）",
      err instanceof Error ? err.message : String(err)
    );
  }
}
