/**
 * 腾讯云 CDN SDK 客户端封装
 *
 * 注意：tencentcloud-sdk-nodejs-cdn 是 optional dependency
 * 未安装时相关工具会返回友好的错误提示。
 * CDN 为全局加速服务，region 仅占位，不影响调用。
 */

import { logger } from "../utils/logger.js";

let cdnClient: unknown = null;

interface TcError extends Error {
  code?: string;
  requestId?: string;
}

/**
 * 初始化 CDN 客户端（懒加载）
 */
async function initCdnClient() {
  if (cdnClient) return cdnClient;

  const { getTencentConfig } = await import("../config.js");
  const config = getTencentConfig();
  if (!config) {
    throw new Error(
      "Tencent Cloud credentials not configured. Set TENCENT_CLOUD_SECRET_ID and TENCENT_CLOUD_SECRET_KEY in .env"
    );
  }

  try {
    const { cdn } = await import("tencentcloud-sdk-nodejs-cdn");
    const CdnClient = cdn.v20180606.Client;

    const clientConfig = {
      credential: {
        secretId: config.secretId,
        secretKey: config.secretKey,
      },
      region: config.region,
      profile: {
        httpProfile: {
          endpoint: "cdn.tencentcloudapi.com",
        },
      },
    };

    cdnClient = new CdnClient(clientConfig);
    logger.info("Tencent Cloud CDN client initialized");
    return cdnClient;
  } catch (err) {
    const e = err as TcError;
    if (e.code === "MODULE_NOT_FOUND" || e.message?.includes("Cannot find module")) {
      throw new Error(
        "Tencent Cloud CDN SDK not installed. Run: npm install tencentcloud-sdk-nodejs-cdn"
      );
    }
    throw new Error(`Tencent Cloud CDN init failed: ${e.message}`);
  }
}

/** CDN 加速域名信息 */
export interface CdnDomain {
  domain: string;
  status: string;
  cname: string;
  serviceType: string;
}

/**
 * 列出 CDN 加速域名
 */
export async function listDomains(): Promise<CdnDomain[]> {
  const client = (await initCdnClient()) as {
    DescribeDomains(params: unknown): Promise<{
      Domains?: Array<{
        Domain?: string;
        Status?: string;
        Cname?: string;
        ServiceType?: string;
      }>;
    }>;
  };

  try {
    const response = await client.DescribeDomains({ Offset: 0, Limit: 100 });
    return (response.Domains || []).map((d) => ({
      domain: d.Domain,
      status: d.Status,
      cname: d.Cname,
      serviceType: d.ServiceType,
    }));
  } catch (err) {
    const e = err as TcError;
    throw new Error(`Failed to list CDN domains: ${e.message}`);
  }
}

/** CDN 刷新/预热结果 */
export interface CdnRefreshResult {
  taskId: string;
}

/**
 * 刷新 CDN 缓存
 * type=url 使用 PurgeUrlsCache 刷新指定 URL
 * type=path 使用 PurgePathCache 刷新指定目录
 */
export async function refresh(
  urls: string[],
  type: "url" | "path"
): Promise<CdnRefreshResult> {
  const client = (await initCdnClient()) as {
    PurgeUrlsCache(params: unknown): Promise<{ TaskId: string }>;
    PurgePathCache(params: unknown): Promise<{ TaskId: string }>;
  };

  try {
    if (type === "url") {
      const response = await client.PurgeUrlsCache({ Urls: urls });
      return { taskId: response.TaskId };
    } else {
      const response = await client.PurgePathCache({ Paths: urls });
      return { taskId: response.TaskId };
    }
  } catch (err) {
    const e = err as TcError;
    throw new Error(`Failed to refresh CDN (${type}): ${e.message}`);
  }
}
