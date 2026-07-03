/**
 * 阿里云 SDK 客户端封装
 * 提供 ECS、SWAS(轻量应用服务器)、RDS 等服务的查询能力
 *
 * 注意：@alicloud/ecs20140526 和 @alicloud/swas-open20200601 是 optional dependency
 * 未安装时相关工具会返回友好的错误提示
 */

import { logger } from "../utils/logger.js";
import type { CloudInstance } from "../types.js";

let ecsClient: unknown = null;

/** SWAS 客户端按区域缓存: region -> client */
const swasClients: Map<string, unknown> = new Map();

/** 缓存找到 SWAS 实例的区域，加速后续查询 */
let swasFoundRegion: string | null = null;

interface AliyunError extends Error {
  code?: string;
  data?: unknown;
}

/** 阿里云常见区域列表（用于 SWAS 多区域扫描） */
const ALIYUN_REGIONS = [
  "cn-hangzhou", "cn-shanghai", "cn-beijing", "cn-shenzhen",
  "cn-guangzhou", "cn-heyuan", "cn-chengdu", "cn-hongkong",
  "ap-southeast-1", "ap-southeast-2", "ap-northeast-1",
  "us-west-1", "eu-central-1",
];

// ============================================================
// ECS 客户端
// ============================================================

/**
 * 初始化阿里云 ECS 客户端
 */
async function initEcsClient() {
  if (ecsClient) return ecsClient;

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
      regionId: config.region,
      endpoint: `ecs.${config.region}.aliyuncs.com`,
    });

    ecsClient = new Ecs20140526.default(configObj);
    logger.info(`Alibaba Cloud ECS client initialized (region: ${config.region})`);
    return ecsClient;
  } catch (err) {
    const e = err as AliyunError;
    if (e.code === "MODULE_NOT_FOUND" || e.message?.includes("Cannot find module")) {
      throw new Error(
        "Alibaba Cloud ECS SDK not installed. Run: npm install @alicloud/ecs20140526 @alicloud/openapi-client"
      );
    }
    throw new Error(`Alibaba Cloud ECS init failed: ${e.message}`);
  }
}

/**
 * 列出 ECS 实例
 */
export async function listEcsInstances(): Promise<CloudInstance[]> {
  const client = await initEcsClient() as {
    describeInstances(request: unknown): Promise<{
      totalCount?: number;
      instances?: {
        instance?: Array<{
          instanceId: string;
          instanceName: string;
          status: string;
          publicIpAddress?: { ipAddress?: string[] };
          eipAddress?: { ipAddress?: string };
          vpcAttributes?: { privateIpAddress?: { ipAddress?: string[] } };
          innerIpAddress?: { ipAddress?: string[] };
          osName: string;
          cpu: number;
          memory: number;
          regionId: string;
        }>;
      };
    }>;
  };

  try {
    const { DescribeInstancesRequest } = await import("@alicloud/ecs20140526");
    const { getAliyunConfig } = await import("../config.js");
    const regionId = getAliyunConfig()?.region;

    const request = new DescribeInstancesRequest({
      pageSize: "50",
      regionId,
    });

    const response = await client.describeInstances(request);
    const instances = response.instances?.instance || [];
    return instances.map((ins) => ({
      id: ins.instanceId,
      name: ins.instanceName,
      status: ins.status,
      publicIp: ins.publicIpAddress?.ipAddress?.[0] || ins.eipAddress?.ipAddress || "",
      privateIp: ins.vpcAttributes?.privateIpAddress?.ipAddress?.[0] || ins.innerIpAddress?.ipAddress?.[0] || "",
      osName: ins.osName,
      cpu: ins.cpu,
      memory: ins.memory,
      region: ins.regionId,
      provider: "aliyun" as const,
      product: "ecs" as const,
    }));
  } catch (err) {
    const e = err as AliyunError;
    throw new Error(`Failed to list ECS instances: ${e.message}`);
  }
}

/**
 * 获取 ECS 实例详情
 */
export async function getEcsInstance(instanceId: string): Promise<CloudInstance | null> {
  const client = await initEcsClient() as {
    describeInstances(request: unknown): Promise<{
      instances?: {
        instance?: Array<{
          instanceId: string;
          instanceName: string;
          status: string;
          publicIpAddress?: { ipAddress?: string[] };
          eipAddress?: { ipAddress?: string };
          vpcAttributes?: { privateIpAddress?: { ipAddress?: string[] } };
          innerIpAddress?: { ipAddress?: string[] };
          osName: string;
          cpu: number;
          memory: number;
          regionId: string;
        }>;
      };
    }>;
  };

  try {
    const { DescribeInstancesRequest } = await import("@alicloud/ecs20140526");
    const { getAliyunConfig } = await import("../config.js");
    const regionId = getAliyunConfig()?.region;

    const request = new DescribeInstancesRequest({
      instanceIds: JSON.stringify([instanceId]),
      regionId,
    });

    const response = await client.describeInstances(request);
    const ins = response.instances?.instance?.[0];
    if (!ins) return null;

    return {
      id: ins.instanceId,
      name: ins.instanceName,
      status: ins.status,
      publicIp: ins.publicIpAddress?.ipAddress?.[0] || ins.eipAddress?.ipAddress || "",
      privateIp: ins.vpcAttributes?.privateIpAddress?.ipAddress?.[0] || ins.innerIpAddress?.ipAddress?.[0] || "",
      osName: ins.osName,
      cpu: ins.cpu,
      memory: ins.memory,
      region: ins.regionId,
      provider: "aliyun",
      product: "ecs",
    };
  } catch (err) {
    const e = err as AliyunError;
    throw new Error(`Failed to get ECS instance ${instanceId}: ${e.message}`);
  }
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
  });

  const client = new Swas.default(cfg);
  swasClients.set(region, client);
  return client;
}

/**
 * 查询指定区域的 SWAS 实例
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
  const request = new Swas.ListInstancesRequest({
    pageSize: "50",
    regionId: region,
  });

  const response = await client.listInstances(request);
  return response.body?.instances || [];
}

/**
 * 将 SWAS 实例对象转换为 CloudInstance
 */
function mapSwasInstance(ins: SwasInstance): CloudInstance {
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
    region: ins.regionId,
    provider: "aliyun" as const,
    product: "swas" as const,
    expiredTime: ins.expiredTime,
  };
}

/**
 * 列出轻量应用服务器实例
 *
 * 策略：先查已缓存的区域，再查 .env 配置的区域，
 * 如果都没实例则扫描所有常见区域
 */
export async function listSwasInstances(): Promise<CloudInstance[]> {
  try {
    // 1. 优先查缓存的区域
    if (swasFoundRegion) {
      const instances = await querySwasInRegion(swasFoundRegion);
      if (instances.length > 0) {
        return instances.map(mapSwasInstance);
      }
      swasFoundRegion = null;
    }

    // 2. 查 .env 配置的区域
    const { getAliyunConfig } = await import("../config.js");
    const configuredRegion = getAliyunConfig()?.region;
    if (configuredRegion) {
      try {
        const instances = await querySwasInRegion(configuredRegion);
        if (instances.length > 0) {
          swasFoundRegion = configuredRegion;
          logger.info(`SWAS instances found in ${configuredRegion}`);
          return instances.map(mapSwasInstance);
        }
      } catch {
        // 配置区域可能不支持 SWAS，继续扫描
      }
    }

    // 3. 扫描所有常见区域
    logger.info("SWAS: scanning all regions for instances...");
    for (const region of ALIYUN_REGIONS) {
      if (region === configuredRegion) continue; // 已查过
      try {
        const instances = await querySwasInRegion(region);
        if (instances.length > 0) {
          swasFoundRegion = region;
          logger.info(`SWAS instances found in ${region}`);
          return instances.map(mapSwasInstance);
        }
      } catch {
        // 某些区域不支持 SWAS，跳过
      }
    }

    // 4. 全部区域都没找到
    return [];
  } catch (err) {
    const e = err as AliyunError;
    if (e.code === "MODULE_NOT_FOUND" || e.message?.includes("Cannot find module")) {
      throw new Error(
        "Alibaba Cloud SWAS SDK not installed. Run: npm install @alicloud/swas-open20200601 @alicloud/openapi-client"
      );
    }
    throw new Error(`Failed to list SWAS instances: ${e.message}`);
  }
}

/**
 * 获取轻量应用服务器实例详情
 *
 * 由于 SWAS API 需要按区域查询，会先尝试缓存区域，
 * 再扫描所有区域直到找到匹配的实例
 */
export async function getSwasInstance(instanceId: string): Promise<CloudInstance | null> {
  try {
    // 1. 优先查缓存区域
    if (swasFoundRegion) {
      const instances = await querySwasInRegion(swasFoundRegion);
      const found = instances.find((i) => i.instanceId === instanceId);
      if (found) return mapSwasInstance(found);
    }

    // 2. 扫描所有区域
    const { getAliyunConfig } = await import("../config.js");
    const configuredRegion = getAliyunConfig()?.region;
    const regionsToScan = [configuredRegion, ...ALIYUN_REGIONS.filter((r) => r !== configuredRegion)];

    for (const region of regionsToScan) {
      if (!region) continue;
      try {
        const instances = await querySwasInRegion(region);
        const found = instances.find((i) => i.instanceId === instanceId);
        if (found) {
          swasFoundRegion = region;
          return mapSwasInstance(found);
        }
      } catch {
        // 跳过不支持的区域
      }
    }

    return null;
  } catch (err) {
    const e = err as AliyunError;
    throw new Error(`Failed to get SWAS instance ${instanceId}: ${e.message}`);
  }
}
