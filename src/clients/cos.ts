/**
 * 腾讯云 COS（对象存储）SDK 客户端封装
 *
 * 说明：
 * - COS 桶 ACL / 桶策略管理走 XML API，使用 `cos-nodejs-sdk-v5`（与 CampusBuzz 项目同源）。
 * - 该 SDK 为懒加载（函数内 dynamic import），未安装时相关工具返回友好错误。
 * - 匿名主体标识用于判断 ACL / 桶策略是否向「任何人」开放读。
 */

import { logger } from "../utils/logger.js";

let cosClient: any = null;

/** COS 匿名主体标识（CAM 全局匿名） */
export const COS_ANONYMOUS = "http://cam.qcloud.com/global/anonymous";

interface CosError extends Error {
  statusCode?: number;
  code?: string;
}

/** 初始化 COS 客户端（懒加载） */
async function initCosClient() {
  if (cosClient) return cosClient;

  const { getTencentConfig } = await import("../config.js");
  const config = getTencentConfig();
  if (!config) {
    throw new Error(
      "Tencent Cloud credentials not configured. Set TENCENT_CLOUD_SECRET_ID and TENCENT_CLOUD_SECRET_KEY in .env"
    );
  }

  try {
    const COS = (await import("cos-nodejs-sdk-v5")).default;
    cosClient = new COS({
      SecretId: config.secretId,
      SecretKey: config.secretKey,
    });
    logger.info("Tencent Cloud COS client initialized");
    return cosClient;
  } catch (err) {
    const e = err as CosError;
    if (e.code === "MODULE_NOT_FOUND" || e.message?.includes("Cannot find module")) {
      throw new Error(
        "COS SDK not installed. Run: npm install cos-nodejs-sdk-v5"
      );
    }
    throw new Error(`COS init failed: ${e.message}`);
  }
}

/** 统一封装 COS SDK 回调风格为 Promise */
function call(method: string, params: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    cosClient[method](params, (err: any, data: any) =>
      err ? reject(err) : resolve(data)
    );
  });
}

/** 判断 ACL 数据是否向匿名开放读 */
export function aclGrantsAnonymousRead(acl: any): boolean {
  if (!acl) return false;
  const checks = [acl.GrantRead, acl.GrantReadAcp, acl.GrantFullControl, acl.GrantWrite];
  return checks.some((g) => g && String(g).includes(COS_ANONYMOUS));
}

/** 判断桶策略 JSON 是否包含匿名读授权 */
export function policyGrantsAnonymousRead(policy: any): boolean {
  if (!policy) return false;
  const txt =
    typeof policy === "string" ? policy : JSON.stringify(policy.Policy || policy);
  return txt.includes(COS_ANONYMOUS) || /"qcs::\S*?:anonymous"/.test(txt);
}

/**
 * 获取桶 ACL
 */
export async function getBucketAcl(bucket: string, region: string): Promise<any> {
  return call("getBucketAcl", { Bucket: bucket, Region: region });
}

/**
 * 获取桶策略（无策略时返回 null）
 */
export async function getBucketPolicy(bucket: string, region: string): Promise<any | null> {
  try {
    return await call("getBucketPolicy", { Bucket: bucket, Region: region });
  } catch (e) {
    const err = e as CosError;
    if (err.statusCode === 404 || /NoSuchBucketPolicy/i.test(err.message || "")) {
      return null;
    }
    throw e;
  }
}

/**
 * 将桶 ACL 设为私有（覆盖式 PUT，ACL='private'）
 */
export async function putBucketAclPrivate(bucket: string, region: string): Promise<any> {
  return call("putBucketAcl", { Bucket: bucket, Region: region, ACL: "private" });
}

/**
 * 综合检查桶是否对匿名开放读（ACL + 桶策略）
 * 返回 { publicRead, acl, policy, policyAnon }
 */
export async function checkBucketPublicRead(
  bucket: string,
  region: string
): Promise<{
  publicRead: boolean;
  acl: any;
  policy: any | null;
  policyAnon: boolean;
}> {
  const acl = await getBucketAcl(bucket, region);
  const aclAnon = aclGrantsAnonymousRead(acl);

  let policy: any | null = null;
  let policyAnon = false;
  try {
    policy = await getBucketPolicy(bucket, region);
    policyAnon = policyGrantsAnonymousRead(policy);
  } catch (e) {
    const err = e as CosError;
    if (err.statusCode === 404 || /NoSuchBucketPolicy/i.test(err.message || "")) {
      policy = null;
    } else {
      throw e;
    }
  }

  return {
    publicRead: aclAnon || policyAnon,
    acl,
    policy,
    policyAnon,
  };
}
