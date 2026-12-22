/**
 * 腾讯云 SSL 证书管理客户端封装
 *
 * 能力：证书列表查询（DescribeCertificates）、免费 DV 证书申请（ApplyCertificate）。
 * 说明：
 * - 使用整包 `tencentcloud-sdk-nodejs`（optionalDependencies 已声明）的 `ssl.v20191205` 命名空间，
 *   懒加载，未安装时返回友好错误。
 * - 证书有效期以云侧返回的 `CertEndTime` 为准；过期判定由调用方按时间比较，不依赖 Status 枚举。
 */

import { logger } from "../utils/logger.js";

let sslClient: unknown = null;

interface TcError extends Error {
  code?: string;
  requestId?: string;
}

async function initSslClient() {
  if (sslClient) return sslClient;

  const { getTencentConfig } = await import("../config.js");
  const config = getTencentConfig();
  if (!config) {
    throw new Error(
      "Tencent Cloud credentials not configured. Set TENCENT_CLOUD_SECRET_ID and TENCENT_CLOUD_SECRET_KEY in .env"
    );
  }

  try {
    const tencentcloud: any = await import("tencentcloud-sdk-nodejs");
    const SslClient = tencentcloud.ssl.v20191205.Client;
    sslClient = new SslClient({
      credential: {
        secretId: config.secretId,
        secretKey: config.secretKey,
      },
      region: config.region,
      profile: {
        httpProfile: {
          endpoint: "ssl.tencentcloudapi.com",
        },
      },
    });
    logger.info("Tencent Cloud SSL client initialized");
    return sslClient;
  } catch (err) {
    const e = err as TcError;
    if (e.code === "MODULE_NOT_FOUND" || e.message?.includes("Cannot find module")) {
      throw new Error(
        "Tencent Cloud SDK not installed. Run: npm install tencentcloud-sdk-nodejs"
      );
    }
    throw new Error(`Tencent Cloud SSL init failed: ${e.message}`);
  }
}

/** SSL 证书条目 */
export interface SslCertificate {
  id: string;
  domain: string;
  san: string[];
  status: number;
  statusName: string;
  beginTime: string;
  endTime: string;
  alias: string;
  autoRenew: boolean;
}

interface RawCertificate {
  CertificateId?: string;
  Domain?: string;
  SubjectAltName?: string[] | null;
  Status?: number;
  StatusName?: string;
  CertBeginTime?: string;
  CertEndTime?: string;
  Alias?: string;
  AutoRenewFlag?: number;
}

/**
 * 列出 SSL 证书（自动分页，最多 1000 张）
 * @param keyword 可选：按域名 / SAN / 别名 / 证书 ID 子串过滤（不区分大小写）
 */
export async function listCertificates(keyword?: string): Promise<SslCertificate[]> {
  const client = (await initSslClient()) as {
    DescribeCertificates(params: unknown): Promise<{
      Certificates?: RawCertificate[];
      TotalCount?: number;
    }>;
  };

  const all: RawCertificate[] = [];
  const limit = 100;
  let offset = 0;
  try {
    // 分页拉取，最多 10 页（1000 张），避免异常时死循环
    for (let page = 0; page < 10; page++) {
      const res = await client.DescribeCertificates({ Limit: limit, Offset: offset });
      const list = res.Certificates || [];
      all.push(...list);
      if (list.length < limit) break;
      offset += limit;
    }
  } catch (err) {
    const e = err as TcError;
    throw new Error(`Failed to list SSL certificates: ${e.code || description(e)}`);
  }

  const kw = keyword?.trim().toLowerCase();
  const mapped: SslCertificate[] = all.map((c) => ({
    id: c.CertificateId || "",
    domain: c.Domain || "",
    san: Array.isArray(c.SubjectAltName) ? c.SubjectAltName : [],
    status: typeof c.Status === "number" ? c.Status : -1,
    statusName: c.StatusName || "",
    beginTime: c.CertBeginTime || "",
    endTime: c.CertEndTime || "",
    alias: c.Alias || "",
    autoRenew: c.AutoRenewFlag === 1,
  }));

  if (!kw) return mapped;
  return mapped.filter((c) => {
    const haystack = [c.id, c.domain, c.alias, ...c.san].join(" ").toLowerCase();
    return haystack.includes(kw);
  });
}

/** 申请免费 DV 证书的入参 */
export interface ApplyFreeCertInput {
  domain: string;
  alias?: string;
  dnsAuthMethod?: "DNS_AUTO" | "DNS" | "FILE";
}

/** 申请结果 */
export interface ApplyCertResult {
  certificateId: string;
  requestId: string;
}

/**
 * 申请 TrustAsia C1 DV Free 免费证书（有效期 3 个月）
 * 默认 DNS_AUTO 自动验证并自动删除验证记录（要求域名托管在腾讯云 DNSPod 且同账号）
 */
export async function applyFreeCertificate(input: ApplyFreeCertInput): Promise<ApplyCertResult> {
  const client = (await initSslClient()) as {
    ApplyCertificate(params: unknown): Promise<{ CertificateId?: string; RequestId?: string }>;
  };

  const dnsAuthMethod = input.dnsAuthMethod || "DNS_AUTO";
  try {
    const res = await client.ApplyCertificate({
      DvAuthMethod: dnsAuthMethod,
      DomainName: input.domain,
      PackageType: "83", // TrustAsia C1 DV Free
      ValidityPeriod: "3",
      CsrEncryptAlgo: "RSA",
      CsrKeyParameter: "2048",
      Alias: input.alias || `${input.domain} 自动申请`,
      DeleteDnsAutoRecord: dnsAuthMethod === "DNS_AUTO",
    });
    return { certificateId: res.CertificateId || "", requestId: res.RequestId || "" };
  } catch (err) {
    const e = err as TcError;
    throw new Error(`Failed to apply certificate: ${e.code || description(e)}`);
  }
}

function description(e: TcError): string {
  return e.message || "unknown error";
}
