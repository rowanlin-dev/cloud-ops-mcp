# CloudOps MCP Server

统一云运维 MCP (Model Context Protocol) 服务器，让 AI Agent 具备**全栈云运维能力**。

一个 MCP Server 同时管理阿里云 + 腾讯云，覆盖服务器管理、项目部署、数据库查询、文件操作、云实例查询 5 大场景，14 个工具。

## 工具总览

| 模块 | 工具 | 说明 |
|------|------|------|
| 服务器管理 | `server_exec`, `server_info`, `server_list` | SSH 远程执行命令、系统信息、服务器列表 |
| 项目部署 | `deploy_project`, `deploy_status` | Git 拉取/构建/重启、Docker 部署 |
| 数据库 | `db_query`, `db_list_tables`, `db_list_databases` | SQL 查询、表管理（支持 SSH 隧道） |
| 文件管理 | `file_list`, `file_read`, `file_write`, `file_search` | 远程文件列表/读写/搜索 |
| 云平台 | `cloud_list_instances`, `cloud_instance_info` | 阿里云 ECS + SWAS(轻量应用服务器) + 腾讯云 CVM |

## 快速开始

### 1. 克隆 & 安装

```bash
git clone <your-repo-url> cloud-ops-mcp
cd cloud-ops-mcp
npm install
```

> 项目使用 [tsx](https://github.com/privatenumber/tsx) 作为 TypeScript 运行时，无需编译步骤。

### 2. 配置

```bash
cp .env.example .env
# 编辑 .env 填入你的配置
```

**最小配置（只需 SSH）**：

```bash
SSH_HOST=your-server-ip
SSH_PORT=22
SSH_USER=root
SSH_PRIVATE_KEY=~/.ssh/id_rsa
```

完整配置项参见 `.env.example`，支持多服务器、数据库、阿里云/腾讯云 AK。

### 3. 注册到 MCP 客户端

#### WorkBuddy

编辑 `~/.workbuddy/.mcp.json`：

```json
{
  "mcpServers": {
    "cloud-ops": {
      "command": "npx",
      "args": ["tsx", "/absolute/path/to/cloud-ops-mcp/src/index.ts"],
      "cwd": "/absolute/path/to/cloud-ops-mcp"
    }
  }
}
```

#### Claude Desktop

编辑 `claude_desktop_config.json`（macOS: `~/Library/Application Support/Claude/`，Windows: `%APPDATA%\Claude\`）：

```json
{
  "mcpServers": {
    "cloud-ops": {
      "command": "npx",
      "args": ["tsx", "/absolute/path/to/cloud-ops-mcp/src/index.ts"],
      "cwd": "/absolute/path/to/cloud-ops-mcp"
    }
  }
}
```

> `cwd` 必须指向项目根目录，MCP Server 需要从该目录加载 `.env` 和 `node_modules`。

### 4. 验证

```bash
# 测试阿里云工具
npx tsx src/test-aliyun.ts

# 测试 SSH 工具
npx tsx src/test-ssh.ts

# 直接启动 MCP Server（查看日志）
npx tsx src/index.ts
```

## 配置向导（可选，WorkBuddy 用户增强）

如果你使用 WorkBuddy，可以通过配置向导**全自动获取**所有配置信息（除扫码登录外无需手动填写）：

### 前置条件

- 安装 [Kimi WebBridge](https://github.com/nicepkg/kimi-webbridge) 浏览器自动化守护进程

### 使用步骤

```bash
# 1. 启动 Kimi WebBridge 守护进程
# Windows PowerShell:
& "$env:USERPROFILE\.kimi-webbridge\bin\kimi-webbridge.exe" start

# 2. 启动配置向导
npm run config

# 3. 打开浏览器访问 http://localhost:3456
# 4. 点击「阿里云全自动配置」或「腾讯云全自动配置」
# 5. 扫码登录云控制台（唯一手动步骤）
# 6. 向导自动读取实例信息和 AK/SK
# 7. 点击「生成 .env 配置文件」完成
```

> 配置向导是可选的。手动编辑 `.env` 文件永远可用。

## 架构

```
AI Agent (Claude / GPT / WorkBuddy)
        │
    MCP Protocol (stdio)
        │
CloudOps MCP Server (TypeScript + tsx)
   │     │     │     │     │
 server deploy  db    file  cloud    ← 工具模块 (14 tools)
   │     │     │     │     │
   SSH  MySQL Git  AliSDK TcSDK     ← 适配器层
   │     │     │     │     │
   Alibaba Cloud / Tencent Cloud    ← 目标云平台
```

## 项目结构

```
cloud-ops-mcp/
├── src/
│   ├── index.ts                 # MCP Server 主入口
│   ├── config.ts                # 配置加载（.env + 环境变量）
│   ├── types.ts                 # TypeScript 类型定义
│   ├── clients/
│   │   ├── ssh.ts               # SSH 客户端 (ssh2)
│   │   ├── aliyun.ts            # 阿里云客户端 (ECS + SWAS)
│   │   └── tencent.ts           # 腾讯云客户端 (CVM)
│   ├── tools/
│   │   ├── server.ts            # 服务器管理工具
│   │   ├── deploy.ts            # 项目部署工具
│   │   ├── database.ts          # 数据库工具
│   │   ├── file.ts              # 文件管理工具
│   │   └── cloud.ts             # 云平台工具
│   ├── utils/
│   │   └── logger.ts            # 日志
│   ├── config-wizard/           # 配置向导（可选）
│   │   ├── server.cjs           # 向导后端
│   │   └── web/                 # 向导前端
│   ├── test-aliyun.ts           # 阿里云工具测试
│   └── test-ssh.ts              # SSH 工具测试
├── .env.example                 # 配置模板
├── .gitignore
├── package.json
├── tsconfig.json
└── README.md
```

## 工具详解

### server_exec — 远程命令执行

```
参数: server(服务器名), command(命令), cwd(可选), timeout(可选, 默认30s)
示例: 在 default 服务器上执行 docker ps
```

### deploy_project — 项目部署

```
参数: server, projectPath, method(git-pull|upload|docker), branch, buildCommand, restartCommand
示例: 将 /data/www/myapp 拉取最新代码并重启
```

### db_query — 数据库查询

```
参数: database(配置名), query(SQL), maxRows(默认100)
安全: 自动阻止 DROP/TRUNCATE/ALTER 等危险操作
```

### file_read / file_write — 文件操作

```
file_read:  读取远程文件内容（支持 tail 模式用于日志）
file_write: 写入内容到远程文件
file_search: 用 grep 搜索文件内容
```

### cloud_list_instances — 云实例列表

```
参数: provider(aliyun|tencent|all, 默认all)
支持: 阿里云 ECS + SWAS(轻量应用服务器) + 腾讯云 CVM
```

## 支持的云平台

| 平台 | 产品 | SDK |
|------|------|-----|
| 阿里云 | ECS (弹性计算服务) | `@alicloud/ecs20140526` |
| 阿里云 | SWAS (轻量应用服务器) | `@alicloud/swas-open20200601` |
| 腾讯云 | CVM (云服务器) | `tencentcloud-sdk-nodejs` |

> 云 SDK 放在 `optionalDependencies` 中，未安装不影响其他功能。

## 安全特性

- SSH 密钥认证优先于密码
- 数据库查询自动阻止危险操作 (DROP/TRUNCATE/ALTER)
- 所有敏感配置通过 `.env` 管理，`.env` 和 `keys/` 已在 `.gitignore` 中排除
- SQL 注入防护（参数化查询，限制结果集大小）
- 命令执行超时机制（默认 30s）

## 扩展指南

### 添加新工具

1. 在 `src/tools/` 下创建新模块
2. 导出 `registerXxxTools(server: McpServer)` 函数
3. 在 `src/index.ts` 中注册

### 添加新的云平台

1. 在 `src/clients/` 下创建新的 SDK 封装
2. 在 `src/config.ts` 添加配置类型
3. 在 `src/tools/cloud.ts` 添加工具

## 许可证

MIT
