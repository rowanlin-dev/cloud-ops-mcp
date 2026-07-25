/**
 * 腾讯云 SDK 客户端封装
 * 提供 CVM（云服务器）、Lighthouse（轻量应用服务器）、CVM/CBS 等查询能力。
 *
 * 实现说明：
 * - 使用整包 `tencentcloud-sdk-nodejs`（optionalDependencies 已声明）并按命名空间访问
 *   `cvm.v20170312.Client` 与 `lighthouse.v20200324.Client`。
 * - 注意：不要 `import("tencentcloud-sdk-nodejs-cvm")` 这类产品分包——本机 node_modules
 *   只装了整包，产品分包未安装会导致 "Cannot find module" 报错。
 * - 整包为懒加载（函数内 dynamic import），未安装时相关工具返回友好错误。
 */

import { logger } from "../utils/logger.js";
import type { CloudInstance } from "../types.js";

let tcBundle: {
  config: { secretId: string; secretKey: string; region: string };
  CvmClient: new (cfg: unknown) => unknown;
  LighthouseClient: new (cfg: unknown) => unknown;
} | null = null;

interface TcError extends Error {
  code?: string;
  requestId?: string;
}

interface TcConfig {
  secretId: string;
  secretKey: string;
  region: string;
}

async function initTencentBundle() {
  if (tcBundle) return tcBundle;

  const { getTencentConfig } = await import("../config.js");
  const config = getTencentConfig();
  if (!config) {
    throw new Error(
      "Tencent Cloud credentials not configured. Set TENCENT_CLOUD_SECRET_ID and TENCENT_CLOUD_SECRET_KEY in .env"
    );
  }

  try {
    const tencentcloud: any = await import("tencentcloud-sdk-nodejs");
    tcBundle = {
      config,
      CvmClient: tencentcloud.cvm.v20170312.Client,
      LighthouseClient: tencentcloud.lighthouse.v20200324.Client,
    };
    logger.info("Tencent Cloud SDK bundle initialized (cvm + lighthouse)");
    return tcBundle;
  } catch (err) {
    const e = err as TcError;
    if (e.code === "MODULE_NOT_FOUND" || e.message?.includes("Cannot find module")) {
      throw new Error(
        "Tencent Cloud SDK not installed. Run: npm install tencentcloud-sdk-nodejs"
      );
    }
    throw new Error(`Tencent Cloud init failed: ${e.message}`);
  }
}

function newCvmClient(config: TcConfig): any {
  return new tcBundle!.CvmClient({
    credential: { secretId: config.secretId, secretKey: config.secretKey },
    region: config.region,
    profile: { httpProfile: { endpoint: "cvm.tencentcloudapi.com" } },
  });
}

function newLighthouseClient(config: TcConfig): any {
  return new tcBundle!.LighthouseClient({
    credential: { secretId: config.secretId, secretKey: config.secretKey },
    region: config.region,
    profile: { httpProfile: { endpoint: "lighthouse.tencentcloudapi.com" } },
  });
}

/**
 * 列出 CVM 实例
 */
export async function listCvmInstances(): Promise<CloudInstance[]> {
  const bundle = await initTencentBundle();
  const client = newCvmClient(bundle.config) as {
    DescribeInstances(params: unknown): Promise<{
      InstanceSet: Array<{
        InstanceId: string;
        InstanceName: string;
        InstanceState: string;
        PublicIpAddresses: string[];
        PrivateIpAddresses: string[];
        OsName: string;
        CPU: number;
        Memory: number;
        Placement: { Zone: string };
      }>;
    }>;
  };

  try {
    const response = await client.DescribeInstances({ Limit: 50 });
    const instances = response.InstanceSet || [];
    return instances.map((ins) => ({
      id: ins.InstanceId,
      name: ins.InstanceName,
      status: ins.InstanceState,
      publicIp: ins.PublicIpAddresses?.[0] || "",
      privateIp: ins.PrivateIpAddresses?.[0] || "",
      osName: ins.OsName,
      cpu: ins.CPU,
      memory: ins.Memory,
      region: ins.Placement?.Zone || "",
      provider: "tencent" as const,
      product: "cvm" as const,
    }));
  } catch (err) {
    const e = err as TcError;
    throw new Error(`Failed to list CVM instances: ${e.message}`);
  }
}

/**
 * 获取 CVM 实例详情
 */
export async function getCvmInstance(instanceId: string): Promise<CloudInstance | null> {
  const bundle = await initTencentBundle();
  const client = newCvmClient(bundle.config) as {
    DescribeInstances(params: unknown): Promise<{
      InstanceSet: Array<{
        InstanceId: string;
        InstanceName: string;
        InstanceState: string;
        PublicIpAddresses: string[];
        PrivateIpAddresses: string[];
        OsName: string;
        CPU: number;
        Memory: number;
        Placement: { Zone: string };
      }>;
    }>;
  };

  try {
    const response = await client.DescribeInstances({ InstanceIds: [instanceId], Limit: 1 });
    const ins = response.InstanceSet?.[0];
    if (!ins) return null;
    return {
      id: ins.InstanceId,
      name: ins.InstanceName,
      status: ins.InstanceState,
      publicIp: ins.PublicIpAddresses?.[0] || "",
      privateIp: ins.PrivateIpAddresses?.[0] || "",
      osName: ins.OsName,
      cpu: ins.CPU,
      memory: ins.Memory,
      region: ins.Placement?.Zone || "",
      provider: "tencent",
      product: "cvm",
    };
  } catch (err) {
    const e = err as TcError;
    throw new Error(`Failed to get CVM instance ${instanceId}: ${e.message}`);
  }
}

/**
 * 列出 Lighthouse（轻量应用服务器）实例
 */
export async function listLighthouseInstances(): Promise<CloudInstance[]> {
  const bundle = await initTencentBundle();
  const client = newLighthouseClient(bundle.config) as {
    DescribeInstances(params: unknown): Promise<{
      InstanceSet: Array<{
        InstanceId: string;
        InstanceName: string;
        InstanceState: string;
        PublicAddresses: string[];
        PrivateAddresses: string[];
        OsName: string;
        CPU: number;
        Memory: number;
        CreatedTime: string;
        ExpiredTime: string;
      }>;
    }>;
  };

  try {
    const response = await client.DescribeInstances({ Offset: 0, Limit: 100 });
    const instances = response.InstanceSet || [];
    return instances.map((ins) => ({
      id: ins.InstanceId,
      name: ins.InstanceName,
      status: ins.InstanceState,
      publicIp: ins.PublicAddresses?.[0] || "",
      privateIp: ins.PrivateAddresses?.[0] || "",
      osName: ins.OsName,
      cpu: ins.CPU,
      memory: ins.Memory,
      region: bundle.config.region,
      provider: "tencent" as const,
      product: "lighthouse" as const,
      expiredTime: ins.ExpiredTime,
    }));
  } catch (err) {
    const e = err as TcError;
    throw new Error(`Failed to list Lighthouse instances: ${e.message}`);
  }
}

/**
 * 获取 Lighthouse（轻量应用服务器）实例详情
 */
export async function getLighthouseInstance(instanceId: string): Promise<CloudInstance | null> {
  const bundle = await initTencentBundle();
  const client = newLighthouseClient(bundle.config) as {
    DescribeInstances(params: unknown): Promise<{
      InstanceSet: Array<{
        InstanceId: string;
        InstanceName: string;
        InstanceState: string;
        PublicAddresses: string[];
        PrivateAddresses: string[];
        OsName: string;
        CPU: number;
        Memory: number;
        CreatedTime: string;
        ExpiredTime: string;
      }>;
    }>;
  };

  try {
    const response = await client.DescribeInstances({ InstanceIds: [instanceId], Limit: 1 });
    const ins = response.InstanceSet?.[0];
    if (!ins) return null;
    return {
      id: ins.InstanceId,
      name: ins.InstanceName,
      status: ins.InstanceState,
      publicIp: ins.PublicAddresses?.[0] || "",
      privateIp: ins.PrivateAddresses?.[0] || "",
      osName: ins.OsName,
      cpu: ins.CPU,
      memory: ins.Memory,
      region: bundle.config.region,
      provider: "tencent",
      product: "lighthouse",
      expiredTime: ins.ExpiredTime,
    };
  } catch (err) {
    const e = err as TcError;
    throw new Error(`Failed to get Lighthouse instance ${instanceId}: ${e.message}`);
  }
}
