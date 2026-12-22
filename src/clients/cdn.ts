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
 * 校验刷新目标输入，返回错误信息；合法返回 null。
 * - type=url：每个目标必须 http(s):// 开头（腾讯云要求完整 URL）
 * - type=path：每个路径必须以 `/` 结尾（目录刷新格式，如 https://example.com/path/）；
 *   不带尾斜杠腾讯云会按 URL 校验失败或行为不符，这是历史踩坑点
 */
export function validateRefreshTargets(urls: string[], type: "url" | "path"): string | null {
  if (!Array.isArray(urls) || urls.length === 0) {
    return "urls 不能为空";
  }
  for (const u of urls) {
    if (typeof u !== "string" || u.trim() === "") {
      return "urls 中存在空值";
    }
    const trimmed = u.trim();
    if (type === "url") {
      if (!/^https?:\/\//i.test(trimmed)) {
        return `URL 必须以 http(s):// 开头: ${trimmed}`;
      }
    } else {
      if (!/^https?:\/\//i.test(trimmed) || !trimmed.endsWith("/")) {
        return `目录刷新路径必须以 http(s):// 开头并以 / 结尾: ${trimmed}`;
      }
    }
  }
  return null;
}

/**
 * 刷新 CDN 缓存
 * type=url 使用 PurgeUrlsCache 刷新指定 URL
 * type=path 使用 PurgePathCache 刷新指定目录（每个路径须以 / 结尾）
 */
export async function refresh(
  urls: string[],
  type: "url" | "path"
): Promise<CdnRefreshResult> {
  const client = (await initCdnClient()) as {
    PurgeUrlsCache(params: unknown): Promise<{ TaskId: string }>;
    PurgePathCache(params: unknown): Promise<{ TaskId: string }>;
  };

  const invalid = validateRefreshTargets(urls, type);
  if (invalid) {
    throw new Error(`刷新目标校验失败: ${invalid}`);
  }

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

/** CDN 刷新任务条目 */
export interface CdnPurgeTask {
  taskId: string;
  url: string;
  status: string;
  purgeType: string;
  flushType: string;
  createTime: string;
}

/**
 * 查询 CDN 刷新任务状态（DescribePurgeTasks）
 * @param taskId 刷新任务 ID（由 cdn_refresh 返回），为空则返回最近记录
 * @param limit 最多返回条数，默认 10
 */
export async function taskStatus(
  taskId?: string,
  limit = 10
): Promise<CdnPurgeTask[]> {
  const client = (await initCdnClient()) as {
    DescribePurgeTasks(params: unknown): Promise<{
      PurgeLogs?: Array<{
        TaskId?: string;
        Url?: string;
        Status?: string;
        PurgeType?: string;
        FlushType?: string;
        CreateTime?: string;
      }>;
    }>;
  };

  try {
    const params: Record<string, unknown> = { Offset: 0, Limit: limit };
    if (taskId) params.TaskId = taskId;
    const response = await client.DescribePurgeTasks(params);
    return (response.PurgeLogs || []).map((t) => ({
      taskId: t.TaskId || "",
      url: t.Url || "",
      status: t.Status || "",
      purgeType: t.PurgeType || "",
      flushType: t.FlushType || "",
      createTime: t.CreateTime || "",
    }));
  } catch (err) {
    const e = err as TcError;
    throw new Error(`Failed to query CDN purge tasks: ${e.message}`);
  }
}

/** CDN 域名 HTTPS 配置 */
export interface CdnHttpsInfo {
  domain: string;
  status: string;
  httpsSwitch: string;
  certId: string;
  certName: string;
  expireTime: string;
  deployTime: string;
  forceRedirectSwitch: string;
  redirectStatusCode: number;
}

/**
 * 查询 CDN 域名的 HTTPS / 证书绑定配置（DescribeDomainsConfig）
 * @param domains 可选，限定查询的域名；不传则查询全部加速域名
 */
export async function describeDomainHttps(domains?: string[]): Promise<CdnHttpsInfo[]> {
  const client = (await initCdnClient()) as {
    DescribeDomainsConfig(params: unknown): Promise<{
      Domains?: Array<{
        Domain?: string;
        Status?: string;
        Https?: {
          Switch?: string;
          CertInfo?: {
            CertId?: string;
            CertName?: string;
            ExpireTime?: string;
            DeployTime?: string;
          };
        };
        ForceRedirect?: { Switch?: string; RedirectStatusCode?: number };
      }>;
    }>;
  };

  try {
    const params: Record<string, unknown> = { Offset: 0, Limit: 100 };
    if (domains && domains.length > 0) {
      params.Filters = [{ Name: "domain", Value: domains }];
    }
    const response = await client.DescribeDomainsConfig(params);
    return (response.Domains || []).map((d) => ({
      domain: d.Domain || "",
      status: d.Status || "",
      httpsSwitch: d.Https?.Switch || "off",
      certId: d.Https?.CertInfo?.CertId || "",
      certName: d.Https?.CertInfo?.CertName || "",
      expireTime: d.Https?.CertInfo?.ExpireTime || "",
      deployTime: d.Https?.CertInfo?.DeployTime || "",
      forceRedirectSwitch: d.ForceRedirect?.Switch || "off",
      redirectStatusCode: d.ForceRedirect?.RedirectStatusCode || 0,
    }));
  } catch (err) {
    const e = err as TcError;
    throw new Error(`Failed to describe CDN domain HTTPS: ${e.message}`);
  }
}

/**
 * 把指定证书绑定到 CDN 域名的 HTTPS 配置（UpdateDomainConfig）
 * 会同时把 HTTPS 开关置为 on；不改变其它配置项。
 */
export async function bindCertificate(domain: string, certId: string): Promise<{ requestId: string }> {
  const client = (await initCdnClient()) as {
    UpdateDomainConfig(params: unknown): Promise<{ RequestId?: string }>;
  };

  try {
    const response = await client.UpdateDomainConfig({
      Domain: domain,
      Https: {
        Switch: "on",
        CertInfo: { CertId: certId },
      },
    });
    return { requestId: response.RequestId || "" };
  } catch (err) {
    const e = err as TcError;
    throw new Error(`Failed to bind certificate to CDN domain: ${e.message}`);
  }
}

