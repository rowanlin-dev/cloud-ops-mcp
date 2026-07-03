/**
 * 轻量级日志工具
 * MCP Server 通过 stderr 输出日志（stdout 用于 MCP 协议通信）
 */

const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
type LogLevel = (typeof LOG_LEVELS)[number];

const currentLevel: LogLevel =
  (process.env.LOG_LEVEL as LogLevel) || "info";

function shouldLog(level: LogLevel): boolean {
  return LOG_LEVELS.indexOf(level) >= LOG_LEVELS.indexOf(currentLevel);
}

function timestamp(): string {
  return new Date().toISOString();
}

function format(level: LogLevel, message: string, data?: unknown): string {
  const ts = timestamp();
  const header = `[${ts}] [${level.toUpperCase()}]`;
  if (data !== undefined) {
    const dataStr =
      data instanceof Error
        ? `${data.message}\n${data.stack || ""}`
        : typeof data === "object"
          ? JSON.stringify(data, null, 2)
          : String(data);
    return `${header} ${message} | ${dataStr}`;
  }
  return `${header} ${message}`;
}

export const logger = {
  debug(message: string, data?: unknown) {
    if (shouldLog("debug")) console.error(format("debug", message, data));
  },
  info(message: string, data?: unknown) {
    if (shouldLog("info")) console.error(format("info", message, data));
  },
  warn(message: string, data?: unknown) {
    if (shouldLog("warn")) console.error(format("warn", message, data));
  },
  error(message: string, data?: unknown) {
    if (shouldLog("error")) console.error(format("error", message, data));
  },
};
