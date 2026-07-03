/**
 * 腾讯云 SDK 客户端封装
 * 提供 CVM、CDB、COS 等服务的查询能力
 *
 * 注意：tencentcloud-sdk-nodejs 是 optional dependency
 * 未安装时相关工具会返回友好的错误提示
 */

import { logger } from "../utils/logger.js";
import type { CloudInstance } from "../types.js";

let cvmClient: unknown = null;

interface TcError extends Error {
  code?: string;
  requestId?: string;
}

/**
 * 初始化腾讯云客户端
 */
async function initCvmClient() {
  if (cvmClient) return cvmClient;

  const { getTencentConfig } = await import("../config.js");
  const config = getTencentConfig();
  if (!config) {
    throw new Error(
      "Tencent Cloud credentials not configured. Set TENCENT_CLOUD_SECRET_ID and TENCENT_CLOUD_SECRET_KEY in .env"
    );
  }

  try {
    const { cvm } = await import("tencentcloud-sdk-nodejs-cvm");
    const CvmClient = cvm.v20170312.Client;

    const clientConfig = {
      credential: {
        secretId: config.secretId,
        secretKey: config.secretKey,
      },
      region: config.region,
      profile: {
        httpProfile: {
          endpoint: "cvm.tencentcloudapi.com",
        },
      },
    };

    cvmClient = new CvmClient(clientConfig);
    logger.info("Tencent Cloud CVM client initialized");
    return cvmClient;
  } catch (err) {
    const e = err as TcError;
    if (e.code === "MODULE_NOT_FOUND" || e.message?.includes("Cannot find module")) {
      throw new Error(
        "Tencent Cloud SDK not installed. Run: npm install tencentcloud-sdk-nodejs-cvm"
      );
    }
    throw new Error(`Tencent Cloud init failed: ${e.message}`);
  }
}

/**
 * 列出 CVM 实例
 */
export async function listCvmInstances(): Promise<CloudInstance[]> {
  const client = await initCvmClient() as {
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
    const response = await client.DescribeInstances({
      Limit: 50,
    });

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
  const client = await initCvmClient() as {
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
    const response = await client.DescribeInstances({
      InstanceIds: [instanceId],
      Limit: 1,
    });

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
    };
  } catch (err) {
    const e = err as TcError;
    throw new Error(`Failed to get CVM instance ${instanceId}: ${e.message}`);
  }
}
