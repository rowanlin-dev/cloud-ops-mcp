/**
 * 腾讯云 DNSPod（域名解析）SDK 客户端封装
 *
 * 注意：tencentcloud-sdk-nodejs-dnspod 是 optional dependency
 * 未安装时相关工具会返回友好的错误提示。
 * DNSPod 无区域概念，region 字段会被 API 忽略。
 */

import { logger } from "../utils/logger.js";

let dnspodClient: unknown = null;

interface TcError extends Error {
  code?: string;
  requestId?: string;
}

/**
 * 初始化 DNSPod 客户端（懒加载）
 */
async function initDnspodClient() {
  if (dnspodClient) return dnspodClient;

  const { getTencentConfig } = await import("../config.js");
  const config = getTencentConfig();
  if (!config) {
    throw new Error(
      "Tencent Cloud credentials not configured. Set TENCENT_CLOUD_SECRET_ID and TENCENT_CLOUD_SECRET_KEY in .env"
    );
  }

  try {
    const { dnspod } = await import("tencentcloud-sdk-nodejs-dnspod");
    const DnspodClient = dnspod.v20210323.Client;

    const clientConfig = {
      credential: {
        secretId: config.secretId,
        secretKey: config.secretKey,
      },
      // DNSPod 为全局服务，忽略 region，仅占位
      region: config.region,
      profile: {
        httpProfile: {
          endpoint: "dnspod.tencentcloudapi.com",
        },
      },
    };

    dnspodClient = new DnspodClient(clientConfig);
    logger.info("Tencent Cloud DNSPod client initialized");
    return dnspodClient;
  } catch (err) {
    const e = err as TcError;
    if (e.code === "MODULE_NOT_FOUND" || e.message?.includes("Cannot find module")) {
      throw new Error(
        "Tencent Cloud DNSPod SDK not installed. Run: npm install tencentcloud-sdk-nodejs-dnspod"
      );
    }
    throw new Error(`Tencent Cloud DNSPod init failed: ${e.message}`);
  }
}

/** 域名信息 */
export interface DnsDomain {
  name: string;
  status: string;
  /** 域名默认解析 TTL（秒） */
  ttl: number;
}

/** 解析记录信息 */
export interface DnsRecord {
  recordId: number;
  name: string;
  type: string;
  value: string;
  ttl: number;
  status: string;
  line: string;
}

/**
 * 列出托管域名
 */
export async function listDomains(): Promise<DnsDomain[]> {
  const client = (await initDnspodClient()) as {
    DescribeDomainList(params: unknown): Promise<{
      DomainList?: Array<{
        Name?: string;
        Status?: string;
        TTL?: number;
      }>;
    }>;
  };

  try {
    const response = await client.DescribeDomainList({ Offset: 0, Limit: 100 });
    return (response.DomainList || []).map((d) => ({
      name: d.Name || "",
      status: d.Status || "",
      ttl: d.TTL ?? 0,
    }));
  } catch (err) {
    const e = err as TcError;
    throw new Error(`Failed to list DNSPod domains: ${e.message}`);
  }
}

/**
 * 列出指定域名的解析记录
 */
export async function listRecords(domain: string): Promise<DnsRecord[]> {
  const client = (await initDnspodClient()) as {
    DescribeRecordList(params: unknown): Promise<{
      RecordList?: Array<{
        RecordId?: number;
        Name?: string;
        Type?: string;
        Value?: string;
        TTL?: number;
        Status?: string;
        Line?: string;
      }>;
    }>;
  };

  try {
    const response = await client.DescribeRecordList({
      Domain: domain,
      Offset: 0,
      Limit: 100,
    });

    return (response.RecordList || []).map((r) => ({
      recordId: r.RecordId ?? 0,
      name: r.Name || "",
      type: r.Type || "",
      value: r.Value || "",
      ttl: r.TTL ?? 0,
      status: r.Status || "",
      line: r.Line || "",
    }));
  } catch (err) {
    const e = err as TcError;
    throw new Error(`Failed to list DNS records for ${domain}: ${e.message}`);
  }
}

/**
 * 创建解析记录
 */
export async function createRecord(
  domain: string,
  subDomain: string,
  recordType: string,
  value: string,
  ttl?: number
): Promise<{ recordId: number }> {
  const client = (await initDnspodClient()) as {
    CreateRecord(params: unknown): Promise<{ RecordId: number }>;
  };

  try {
    const params: Record<string, unknown> = {
      Domain: domain,
      SubDomain: subDomain,
      RecordType: recordType,
      // 解析线路：默认线路（中文"默认"）
      RecordLine: "默认",
      Value: value,
    };
    if (ttl !== undefined) {
      params.TTL = ttl;
    }

    const response = await client.CreateRecord(params);
    return { recordId: response.RecordId };
  } catch (err) {
    const e = err as TcError;
    throw new Error(`Failed to create DNS record for ${domain}: ${e.message}`);
  }
}

/**
 * 删除解析记录
 */
export async function deleteRecord(domain: string, recordId: number): Promise<void> {
  const client = (await initDnspodClient()) as {
    DeleteRecord(params: unknown): Promise<Record<string, unknown>>;
  };

  try {
    await client.DeleteRecord({ Domain: domain, RecordId: recordId });
  } catch (err) {
    const e = err as TcError;
    throw new Error(`Failed to delete DNS record ${recordId} for ${domain}: ${e.message}`);
  }
}
