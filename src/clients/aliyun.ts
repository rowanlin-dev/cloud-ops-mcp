/**
 * 阿里云 SDK 客户端封装
 * 提供 ECS、SWAS(轻量应用服务器)、RDS 等服务的查询能力
 *
 * 注意：@alicloud/ecs20140526 和 @alicloud/swas-open20200601 是 optional dependency
 * 未安装时相关工具会返回友好的错误提示
 */

import { logger } from "../utils/logger.js";
import type { CloudInstance } from "../types.js";

/** ECS 客户端按区域缓存: region -> client */
const ecsClients: Map<string, unknown> = new Map();

/** SWAS 客户端按区域缓存: region -> client */
const swasClients: Map<string, unknown> = new Map();

/** 缓存找到实例的区域，加速后续查询 */
let swasFoundRegions: Set<string> = new Set();
let ecsFoundRegions: Set<string> = new Set();

interface AliyunError extends Error {
  code?: string;
  data?: unknown;
}

/**
 * 阿里云区域列表（用于 ECS / SWAS 多区域扫描）
 *
 * 优先使用 DescribeRegions 动态获取账号实际可用区域；
 * 拉取失败时回退到此常量列表。
 */
let aliyunRegionsCache: string[] | null = null;
const ALIYUN_REGIONS_FALLBACK = [
  "cn-hangzhou", "cn-shanghai", "cn-beijing", "cn-shenzhen",
  "cn-guangzhou", "cn-heyuan", "cn-chengdu", "cn-hongkong",
  "ap-southeast-1", "ap-southeast-2", "ap-northeast-1",
  "us-west-1", "eu-central-1",
];

/**
 * 获取需要扫描的区域列表
 *
 * 顺序：.env 的 ALIBABA_CLOUD_REGIONS（逗号分隔，优先）
 *→ 动态 DescribeRegions
 *      → 内置回退常量
 */
async function getScanRegions(): Promise<string[]> {
  // 1. 显式配置优先（逗号分隔）
  const explicit = process.env.ALIBABA_CLOUD_REGIONS
    ?.split(",")
    .map((r) => r.trim())
    .filter(Boolean);
  if (explicit && explicit.length > 0) {
    return explicit;
  }

  // 2. 动态获取账号实际可用区域
  if (aliyunRegionsCache) return aliyunRegionsCache;
  try {
    const client = await createEcsClient(
      process.env.ALIBABA_CLOUD_REGION || "cn-hangzhou"
    ) as {
      describeRegions(request: unknown): Promise<{
        regions?: { region?: Array<{ regionId?: string }> };
      }>;
    };
    const Ecs = await import("@alicloud/ecs20140526");
    const request = new Ecs.DescribeRegionsRequest({ acceptLanguage: "zh-CN" });
    const response = await client.describeRegions(request);
    const regions = (response.regions?.region || [])
      .map((r) => r.regionId)
      .filter((id): id is string => Boolean(id));
    if (regions.length > 0) {
      aliyunRegionsCache = regions;
      logger.info(
        `Alibaba Cloud: discovered ${regions.length} available regions via DescribeRegions`
      );
      return regions;
    }
  } catch (err) {
    logger.warn(
      `DescribeRegions failed, falling back to builtin region list: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  // 3. 回退常量
  return ALIYUN_REGIONS_FALLBACK;
}

// ============================================================
// ECS 客户端
// ============================================================

/**
 * 创建指定区域的ECS 客户端（按区域缓存）
 */
async function createEcsClient(region: string): Promise<unknown> {
  if (ecsClients.has(region)) return ecsClients.get(region);

  const { getAliyunConfig } = await import("../config.js");
  const config = getAliyunConfig();
  if (!config) {
    throw new Error(
      "Alibaba Cloud credentials not configured. Set ALIBABA_CLOUD_ACCESS_KEY_ID and ALIBABA_CLOUD_ACCESS_KEY_SECRET in .env"
    );
  }

  try {
    const Ecs20140526 = await import("@alicloud/ecs20140526");
    const { Config: OpenApiConfig } = await import("@alicloud/openapi-client");

    const configObj = new OpenApiConfig({
      accessKeyId: config.accessKeyId,
      accessKeySecret: config.accessKeySecret,
      regionId: region,
      endpoint: `ecs.${region}.aliyuncs.com`,
      // 避免某个区域端点不可达时 MCP 调用长时间挂起
      connectTimeout: 10000,
      readTimeout: 15000,
    });

    const client = new Ecs20140526.default(configObj);
    ecsClients.set(region, client);
    logger.info(`Alibaba Cloud ECS client initialized (region: ${region})`);
    return client;
  } catch (err) {
    const e = err as AliyunError;
    if (e.code === "MODULE_NOT_FOUND" || e.message?.includes("Cannot find module")) {
      throw new Error(
        "Alibaba Cloud ECS SDK not installed. Run: npm install @alicloud/ecs20140526 @alicloud/openapi-client"
      );
    }
    throw new Error(`Alibaba Cloud ECS init failed (${region}): ${e.message}`);
  }
}

/** ECS 实例原始结构 */
interface EcsRawInstance {
  instanceId: string;
  instanceName: string;
  status: string;
  publicIpAddress?: { ipAddress?: string[] };
  eipAddress?: { ipAddress?: string };
  vpcAttributes?: { privateIpAddress?: { ipAddress?: string[] } };
  innerIpAddress?: { ipAddress?: string[] };
  osName?: string;
  cpu: number;
  memory: number;
  expiredTime?: string;
}

/**
 * 查询指定区域的 ECS 实例（自动分页，避免超过 50 台被静默截断）
 */
async function queryEcsInRegion(region: string): Promise<EcsRawInstance[]> {
  const client = await createEcsClient(region) as {
    describeInstances(request: unknown): Promise<{
      totalCount?: number;
      instances?: { instance?: EcsRawInstance[] };
    }>;
  };

  const Ecs = await import("@alicloud/ecs20140526");
  const collected: EcsRawInstance[] = [];
  const pageSize = 100;
  let pageNumber = 1;

  // 最多翻 20 页（2000 台），防御性上限
  while (pageNumber <= 20) {
    const request = new Ecs.DescribeInstancesRequest({
      pageSize,
      pageNumber,
      regionId: region,
    });

    const response = await client.describeInstances(request);
    const instances = response.instances?.instance || [];
    collected.push(...instances);

    if (instances.length < pageSize) break;
    const total = response.totalCount ?? collected.length;
    if (collected.length >= total) break;
    pageNumber++;
  }

  return collected;
}

/**
 * 将 ECS 原始对象转换为 CloudInstance
 *
 * 注意：DescribeInstances 的响应里没有 regionId 字段，
 * 区域必须由调用方（查询时已知的 region）传入，否则渲染出来是 undefined。
 * memory 单位是 MB。
 */
function mapEcsInstance(ins: EcsRawInstance, region: string): CloudInstance {
  return {
    id: ins.instanceId,
    name: ins.instanceName,
    status: ins.status,
    publicIp: ins.publicIpAddress?.ipAddress?.[0] || ins.eipAddress?.ipAddress || "",
    privateIp:
      ins.vpcAttributes?.privateIpAddress?.ipAddress?.[0] ||
      ins.innerIpAddress?.ipAddress?.[0] ||
      "",
    osName: ins.osName || "Unknown",
    cpu: ins.cpu,
    memory: ins.memory,
    region,
    provider: "aliyun" as const,
    product: "ecs" as const,
    expiredTime: ins.expiredTime,
  };
}

/**
 * 列出 ECS 实例（多区域）
 *
 * 策略：并发扫描所有区域，某区域失败不影响整体；
 * 命中区域会被缓存，下次只复查这几个区域。
 */
export async function listEcsInstances(): Promise<CloudInstance[]> {
  const allRegions = await getScanRegions();

  // 优先复查上次命中的区域，再扫全量
  const cachedHits = [...ecsFoundRegions].filter((r) => allRegions.includes(r));
  const regionsToScan = [
    ...cachedHits,
    ...allRegions.filter((r) => !ecsFoundRegions.has(r)),
  ];

  logger.info(
    `ECS: scanning ${regionsToScan.length} region(s)${cachedHits.length ? ` (cached: ${cachedHits.join(", ")})` : ""}`
  );

  const settled = await Promise.allSettled(
    regionsToScan.map((region) => queryEcsInRegion(region))
  );

  const results: CloudInstance[] = [];
  const hitRegions = new Set<string>();

  settled.forEach((outcome, idx) => {
    const region = regionsToScan[idx];
    if (outcome.status === "fulfilled") {
      if (outcome.value.length > 0) {
        hitRegions.add(region);
        results.push(...outcome.value.map((ins) => mapEcsInstance(ins, region)));
      }
    } else {
      // 单区域失败（权限不足/该区域无此产品/网络超时）不应中断整体查询
      logger.warn(
        `ECS: region ${region} query failed: ${
          outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
        }`
      );
    }
  });

  ecsFoundRegions = hitRegions;

  if (results.length === 0) {
    throw new Error(
      `No ECS instances found in any of ${regionsToScan.length} region(s): ${regionsToScan.join(", ")}`
    );
  }

  logger.info(
    `ECS: found ${results.length} instance(s) in ${[...hitRegions].join(", ")}`
  );
  return results;
}

/**
 * 获取 ECS 实例详情（跨区域查找）
 */
export async function getEcsInstance(instanceId: string): Promise<CloudInstance | null> {
  const allRegions = await getScanRegions();

  // 优先复查缓存区域
  const ordered = [
    ...[...ecsFoundRegions],
    ...allRegions.filter((r) => !ecsFoundRegions.has(r)),
  ];

  const settled = await Promise.allSettled(
    ordered.map((region) => queryEcsInRegion(region))
  );

  for (let i = 0; i < settled.length; i++) {
    const outcome = settled[i];
    if (outcome.status !== "fulfilled") continue;
    const ins = outcome.value.find((item) => item.instanceId === instanceId);
    if (ins) return mapEcsInstance(ins, ordered[i]);
  }

  return null;
}

// ============================================================
// SWAS (轻量应用服务器) 客户端
// ============================================================

interface SwasInstance {
  instanceId: string;
  instanceName: string;
  status: string;
  publicIpAddress?: string;
  innerIpAddress?: string;
  image?: {
    imageName?: string;
    imageVersion?: string;
    osType?: string;
  };
  resourceSpec?: {
    cpu?: number;
    memory?: number;
    diskSize?: number;
    bandwidth?: number;
  };
  regionId: string;
  creationTime?: string;
  expiredTime?: string;
  chargeType?: string;
  planId?: string;
  tags?: Array<{ key: string; value: string }>;
}

/**
 * 创建指定区域的 SWAS 客户端
 */
async function createSwasClient(region: string): Promise<unknown> {
  if (swasClients.has(region)) return swasClients.get(region);

  const { getAliyunConfig } = await import("../config.js");
  const config = getAliyunConfig();
  if (!config) {
    throw new Error(
      "Alibaba Cloud credentials not configured. Set ALIBABA_CLOUD_ACCESS_KEY_ID and ALIBABA_CLOUD_ACCESS_KEY_SECRET in .env"
    );
  }

  const Swas = await import("@alicloud/swas-open20200601");
  const { Config: OpenApiConfig } = await import("@alicloud/openapi-client");

  const cfg = new OpenApiConfig({
    accessKeyId: config.accessKeyId,
    accessKeySecret: config.accessKeySecret,
    regionId: region,
    endpoint: `swas.${region}.aliyuncs.com`,
    connectTimeout: 10000,
    readTimeout: 15000,
  });

  const client = new Swas.default(cfg);
  swasClients.set(region, client);
  return client;
}

/**
 * 查询指定区域的 SWAS 实例（自动分页）
 */
async function querySwasInRegion(region: string): Promise<SwasInstance[]> {
  const client = await createSwasClient(region) as {
    listInstances(request: unknown): Promise<{
      body?: {
        instances?: SwasInstance[];
        totalCount?: number;
      };
    }>;
  };

  const Swas = await import("@alicloud/swas-open20200601");
  const collected: SwasInstance[] = [];
  const pageSize = 50;
  let pageNumber = 1;

  while (pageNumber <= 20) {
    const request = new Swas.ListInstancesRequest({
      pageSize,
      pageNumber,
      regionId: region,
    });

    const response = await client.listInstances(request);
    const instances = response.body?.instances || [];
    collected.push(...instances);

    if (instances.length < pageSize) break;
    const total = response.body?.totalCount ?? collected.length;
    if (collected.length >= total) break;
    pageNumber++;
  }

  return collected;
}

/**
 * 将 SWAS 实例对象转换为 CloudInstance
 *
 * memory 单位是 GiB（见 SDK ResourceSpec.memory 文档）。
 * region 以调用方传入的为准，响应里的 regionId 可能缺失。
 */
function mapSwasInstance(ins: SwasInstance, region: string): CloudInstance {
  const osParts: string[] = [];
  if (ins.image?.imageName) osParts.push(ins.image.imageName);
  if (ins.image?.imageVersion) osParts.push(ins.image.imageVersion);

  return {
    id: ins.instanceId,
    name: ins.instanceName,
    status: ins.status,
    publicIp: ins.publicIpAddress || "",
    privateIp: ins.innerIpAddress || "",
    osName: osParts.join(" ") || "Unknown",
    cpu: ins.resourceSpec?.cpu || 0,
    memory: ins.resourceSpec?.memory || 0,
    region: ins.regionId || region,
    provider: "aliyun" as const,
    product: "swas" as const,
    expiredTime: ins.expiredTime,
  };
}

/**
 * 列出轻量应用服务器实例（多区域）
 *
 * 与 ECS 同一套策略：并发扫描所有区域，单区域失败不影响整体；
 * 命中区域会被缓存，下次只复查这几个区域。
 */
export async function listSwasInstances(): Promise<CloudInstance[]> {
  const allRegions = await getScanRegions();
  const cachedHits = [...swasFoundRegions].filter((r) => allRegions.includes(r));
  const regionsToScan = [
    ...cachedHits,
    ...allRegions.filter((r) => !swasFoundRegions.has(r)),
  ];

  logger.info(`SWAS: scanning ${regionsToScan.length} region(s)`);

  const settled = await Promise.allSettled(
    regionsToScan.map((region) => querySwasInRegion(region))
  );

  const results: CloudInstance[] = [];
  const hitRegions = new Set<string>();

  settled.forEach((outcome, idx) => {
    const region = regionsToScan[idx];
    if (outcome.status === "fulfilled") {
      if (outcome.value.length > 0) {
        hitRegions.add(region);
        results.push(...outcome.value.map((ins) => mapSwasInstance(ins, region)));
      }
    } else {
      logger.warn(
        `SWAS: region ${region} query failed: ${
          outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
        }`
      );
    }
  });

  swasFoundRegions = hitRegions;

  if (results.length > 0) {
    logger.info(`SWAS: found ${results.length} instance(s) in ${[...hitRegions].join(", ")}`);
  } else {
    logger.info(`SWAS: no instances found in ${regionsToScan.length} region(s)`);
  }

  return results;
}

/**
 * 获取轻量应用服务器实例详情（跨区域查找）
 */
export async function getSwasInstance(instanceId: string): Promise<CloudInstance | null> {
  const allRegions = await getScanRegions();
  const ordered = [
    ...[...swasFoundRegions],
    ...allRegions.filter((r) => !swasFoundRegions.has(r)),
  ];

  const settled = await Promise.allSettled(
    ordered.map((region) => querySwasInRegion(region))
  );

  for (let i = 0; i < settled.length; i++) {
    const outcome = settled[i];
    if (outcome.status !== "fulfilled") continue;
    const found = outcome.value.find((item) => item.instanceId === instanceId);
    if (found) {
      swasFoundRegions.add(ordered[i]);
      logger.info(`SWAS instance ${instanceId} found in ${ordered[i]}`);
      return mapSwasInstance(found, ordered[i]);
    }
  }

  return null;
}
