/** SSH 服务器配置 */
export interface SshServerConfig {
  name: string;
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

/** 数据库连接配置 */
export interface DatabaseConfig {
  name: string;
  host: string;
  port: number;
  user: string;
  password: string;
  database?: string;
  /** 通过SSH服务器名称建立隧道连接 */
  sshServer?: string;
}

/** 阿里云配置 */
export interface AliyunConfig {
  accessKeyId: string;
  accessKeySecret: string;
  region: string;
}

/** 腾讯云配置 */
export interface TencentConfig {
  secretId: string;
  secretKey: string;
  region: string;
}

/** 部署配置 */
export interface DeployConfig {
  method: "git-pull" | "upload" | "docker" | "script";
  buildCommand: string;
  restartCommand: string;
}

/** MCP 工具调用的统一返回结果 */
export interface ToolResult {
  content: Array<{
    type: "text";
    text: string;
  }>;
  isError?: boolean;
}

/** SSH 命令执行结果 */
export interface SshExecResult {
  success: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  duration: number;
}

/** 文件信息 */
export interface FileInfo {
  name: string;
  path: string;
  type: "file" | "directory" | "symlink";
  size: number;
  modifiedAt: string;
  permissions: string;
}

/** 云实例信息 */
export interface CloudInstance {
  id: string;
  name: string;
  status: string;
  publicIp: string;
  privateIp: string;
  osName: string;
  cpu: number;
  memory: number;
  region: string;
  provider: "aliyun" | "tencent";
  /** 产品类型: ecs(阿里云ECS), swas(阿里云轻量应用服务器), cvm(腾讯云CVM), lighthouse(腾讯云轻量应用服务器) */
  product?: "ecs" | "swas" | "cvm" | "lighthouse";
  /** 到期时间 (ISO 字符串) */
  expiredTime?: string;
}

/** 系统信息 */
export interface SystemInfo {
  hostname: string;
  os: string;
  kernel: string;
  uptime: string;
  cpu: {
    model: string;
    cores: number;
    usage: number;
  };
  memory: {
    total: string;
    used: string;
    free: string;
    usagePercent: number;
  };
  disk: Array<{
    filesystem: string;
    size: string;
    used: string;
    available: string;
    mountPoint: string;
    usagePercent: number;
  }>;
}
