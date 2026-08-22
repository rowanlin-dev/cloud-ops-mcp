/**
 * 工具返回的共享消息构造器
 *
 * 集中管理「未配置凭证」等重复提示，避免各工具模块各自实现一份。
 */

import type { ToolResult } from "../types.js";

/** 未配置云平台凭证时的统一提示 */
export function notConfigured(provider: "tencent" | "aliyun" = "tencent"): ToolResult {
  const key =
    provider === "tencent"
      ? "`TENCENT_CLOUD_SECRET_ID` 和 `TENCENT_CLOUD_SECRET_KEY`"
      : "`ALIBABA_CLOUD_ACCESS_KEY_ID` 和 `ALIBABA_CLOUD_ACCESS_KEY_SECRET`";
  return {
    content: [
      {
        type: "text",
        text: `未配置${provider === "tencent" ? "腾讯云" : "阿里云"}凭证。请在 .env 中设置 ${key}`,
      },
    ],
  };
}
