# CloudOps MCP Server

**让 AI Agent 真正能运维你的云服务器 —— 阿里云 + 腾讯云，一个连接器。**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node](https://img.shields.io/badge/Node-%E2%89%A5%2018-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![MCP](https://img.shields.io/badge/MCP-Model%20Context%20Protocol-6f42c1)](https://modelcontextprotocol.io/)
![Tools](https://img.shields.io/badge/tools-36-ff6b35)
[![Alibaba Cloud](https://img.shields.io/badge/Alibaba%20Cloud-ECS%20%2B%20SWAS-ff6a00)](https://www.aliyun.com/)
[![Tencent Cloud](https://img.shields.io/badge/Tencent%20Cloud-CVM%20%2B%20Lighthouse-0052d9)](https://cloud.tencent.com/)
[![GitHub stars](https://img.shields.io/github/stars/rowanlin-dev/cloud-ops-mcp?style=social)](https://github.com/rowanlin-dev/cloud-ops-mcp/stargazers)
[![Last commit](https://img.shields.io/github/last-commit/rowanlin-dev/cloud-ops-mcp)](https://github.com/rowanlin-dev/cloud-ops-mcp/commits/main)

> **一个 MCP Server，同时管理阿里云 + 腾讯云**：SSH 远程执行、项目部署、MySQL 查询、远程文件、ECS/SWAS/CVM/Lighthouse 实例、DNSPod 解析、CDN 刷新 —— **36 个工具**，注册一次，Claude Code / Cursor / Cline / WorkBuddy 等任意 MCP 客户端通用。
>
> **One MCP server for both Alibaba Cloud and Tencent Cloud.** 36 tools covering SSH execution, project deployment, MySQL provisioning, remote files, instance inventory (ECS / SWAS / CVM / Lighthouse), DNSPod and CDN — register once, works with any MCP-compatible client.

---

## <a id="english"></a>English TL;DR

CloudOps MCP Server is a [Model Context Protocol](https://modelcontextprotocol.io/) server that gives AI agents **real operational control** over cloud infrastructure — Alibaba Cloud and Tencent Cloud, in one connector.

Instead of you copying console instructions back and forth, you say *"check disk usage on my Guangzhou server"* or *"deploy the latest commit to prod and purge the CDN"*, and the agent executes it over **SSH** and the **cloud APIs**.

**36 tools across ten domains:**

| Domain | What the agent can do |
|--------|----------------------|
| **Server** | run shell commands, read system info (CPU / memory / disk), register hosts at runtime |
| **Deploy** | `git pull` → build → restart, Docker, or your own shell script; upload a whole local directory to the server |
| **Provision** | read-only environment scan, idempotent MySQL database & user provisioning (stops on password mismatch) |
| **Database** | query MySQL (optionally through an SSH tunnel), list databases and tables |
| **Files** | list / read / write / grep remote files |
| **Cloud** | inventory Alibaba Cloud **ECS + SWAS** and Tencent Cloud **CVM + Lighthouse**, multi-region |
| **COS** | Tencent Cloud COS bucket ACL / policy inspection and public-read check |
| **DNS & CDN** | DNSPod record CRUD, CDN domain list, cache purge, purge task polling |
| **SSL & HTTPS** | list SSL certificates, check CDN HTTPS certificate binding, apply a free DV certificate, bind a certificate to a CDN domain (writes dry-run by default) |
| **Credentials** | audit credential exposure, revoke SSH public keys on servers, whitelist-purge local secrets (dry-run by default) |

**Quick start (English):**

```bash
git clone https://github.com/rowanlin-dev/cloud-ops-mcp.git
cd cloud-ops-mcp
npm install
cp .env.example .env     # fill in at least one SSH server + your cloud keys
```

Then register the server — client snippets for Claude Code / Cursor / Cline / Windsurf / Continue / Codex CLI / WorkBuddy are in [Supported clients](#clients). A full Chinese walkthrough follows below.

**Built-in safety:** `server_exec` blocks destructive patterns (`rm -rf /`, `dd of=/dev/*`, `mkfs`, `shutdown`, fork bombs) unless explicitly forced, and appends **every** command — including blocked ones — to `~/.cloud-ops-mcp/audit.log`. Read the [threat model](./.github/SECURITY.md) before giving it production credentials.

---

## <a id="why"></a>为什么需要它 / Why another MCP server

AI 已经会写代码、会查文档，但一到「把东西真正跑到服务器上」就断了 —— 它只能**告诉你**该敲什么命令，然后你自己复制粘贴进终端。

| 你的痛点 | 通常的解法 | 这里的结果 |
|---------|-----------|-----------|
| 「AI 让我执行 5 条命令，我得挨个复制粘贴、再回贴输出」 | 手动来回 | AI 直接 `server_exec` 执行并把输出回读进上下文 |
| 「改完代码要在阿里云和腾讯云两台机器上分别部署」 | 开两个控制台 + 两个终端 | 一个连接器，`deploy_project` 对任意已注册主机 |
| 「刷个 CDN 缓存要登控制台点 4 层菜单」 | 手动 | `cdn_refresh` 一句话完成，`cdn_task_status` 查进度 |
| 「只有轻量应用服务器（SWAS / Lighthouse），官方 MCP 覆盖不到」 | 忍着 | ECS、CVM **和**轻量服务器一起扫描 |
| 「让 AI 执行任意命令，心里没底」 | 不敢用 | 危险命令默认拦截 + 全量审计日志 |

## <a id="compare"></a>对比：为什么不直接用 SSH / 云控制台 / 官方 MCP

| 能力 | 手动 SSH | 云控制台 | 各家官方 MCP | **CloudOps MCP** |
|------|:--------:|:--------:|:------------:|:----------------:|
| AI 能直接执行并回读结果 | ❌ 需人工搬运 | ❌ | ✅ | ✅ |
| 跨云（阿里云 + 腾讯云）统一 | ⚠️ 心智切换 | ❌ 两套控制台 | ❌ 各管自家 | ✅ 一个连接器 |
| SSH / 部署 / MySQL / 远程文件 | ✅ 手写命令 | ⚠️ 部分 | ❌ 多为只读运维 API | ✅ 36 个工具覆盖 |
| DNS 解析 + CDN 刷新 | ❌ 得进控制台 | ✅ 手动 | ⚠️ 覆盖不一 | ✅ 工具化，不开控制台 |
| 轻量应用服务器（SWAS / Lighthouse） | ✅ | ✅ | ⚠️ 覆盖不一 | ✅ 与 ECS / CVM 一并支持 |
| 危险命令拦截 + 审计日志 | ❌ | — | 视实现 | ✅ 内置 |
| 零代码接入（无需写 SDK 调用） | — | — | ✅ | ✅ |

> 定位差异：官方 MCP 追求**云 API 覆盖面**，本项目追求**个人站长 / 小团队的真实运维闭环** —— 从「跑一条命令」到「部署 + 刷 CDN + 查库」都在一个连接器里完成。

### <a id="demo"></a>一次真实会话长什么样

不列功能清单，直接看 AI 拿到这 36 个工具后**实际会做什么**：

```text
你：把 dev 分支最新代码部署到广州那台轻量服务器，然后刷新 CDN

AI：先确认服务器和项目路径。
  → server_info(server="lighthouse-gz")
  → server_exec(server="lighthouse-gz", command="ls -la /data/www/myapp")

AI：开始部署。
  → deploy_project(server="lighthouse-gz", projectPath="/data/www/myapp",
                   method="git-pull", branch="dev",
                   buildCommand="npm ci && npm run build",
                   restartCommand="pm2 restart myapp")
  ✓ 拉取 3 个 commit · 构建 42s · 重启成功（pid 28471）

AI：部署完成，刷新 CDN。
  → cdn_refresh(urls=["https://example.com/", "https://example.com/index.html"], type="url")
  → cdn_task_status(taskId="...")
  ✓ 任务状态 done（耗时 23s）

AI：已上线。本次包含 3 个 commit，其中 1 个改了首页 HTML，缓存已刷新。
```

整个过程中**没有一次「请把这段命令复制到终端执行」** —— 这是它和「AI 帮你写命令」的本质区别。


## <a id="clients"></a>支持的 AI 客户端

任何支持 **stdio 传输的第三方 MCP** 的客户端都能接入。以下是已实测 / 已支持的：

| 客户端 | 接入方式 | 配置位置 |
|--------|---------|---------|
| **Claude Code** | 一条命令 | `claude mcp add --transport stdio cloud-ops -- npx tsx <路径>/src/index.ts` |
| **Cursor** | 编辑 JSON | `~/.cursor/mcp.json`（全局）或 `<项目>/.cursor/mcp.json` |
| **Cline**（VS Code 扩展） | 编辑 JSON | VS Code 侧栏 Cline → MCP Servers → Configure |
| **Windsurf** | 编辑 JSON | `~/.codeium/windsurf/mcp_config.json` |
| **Continue** | 编辑 JSON | `~/.continue/config.json` → `mcpServers` |
| **Codex CLI** | 编辑 TOML | `~/.codex/config.toml` |
| **WorkBuddy** | 编辑 JSON | `~/.workbuddy/mcp.json` |
| **Hermes Agent** | 编辑 YAML | `~/.hermes/config.yaml` |
| **Cherry Studio** | 图形界面 | 设置 → MCP 服务器 → 添加（类型 STDIO，命令 `npx`） |

> 具体配置片段见下方 [各客户端注册方式](#各客户端注册方式)。

> Windows 路径示例：`<项目根>/src/index.ts`；Linux / macOS：`/home/user/cloud-ops-mcp/src/index.ts`。`.env` 按**源码路径**自动加载，与启动目录无关。

---

## 目录

- [English TL;DR](#english) · [为什么需要它](#why) · [对比替代方案](#compare) · [真实会话示例](#demo) · [支持的客户端](#clients)
- [版本](#版本) · [文档导航](#文档导航)
- [工具总览（36 个）](#tools)
- [一键安装（复制粘贴给 AI）](#quick-install)
- [手动安装](#manual-install) · [配置向导](#wizard)
- [四种配置状态](#wizard-states) · [在其他设备上使用](#portability) · [离开设备前清除本机数据](#cleanup)
- [架构](#架构) · [项目结构](#项目结构) · [工具详解](#工具详解)
- [常见使用场景](#常见使用场景) · [支持的云平台](#支持的云平台)
- [操作理念](#philosophy) · [安全与隐私承诺](#privacy) · [安全特性](#安全特性)
- [扩展指南](#扩展指南) · [贡献](#contributing) · [许可证](#许可证)

---

## 版本

- 当前版本：**v1.5.0**（详见 [CHANGELOG.md](CHANGELOG.md)）。
- 维护状态：个人维护（single maintainer），以真实生产运维场景驱动迭代；issue / PR 欢迎，安全披露流程见 [SECURITY.md](./.github/SECURITY.md)。

## 文档导航

- **README.md（本文件）**：连接器总文档 —— 工具清单、**一键安装（复制粘贴给 AI）**、手动安装、配置向导、架构、工具详解、扩展指南。
- **OPERATIONS.md**：真实运维 Playbook（P1–P9），沉淀「获取密钥 / 上传 SSH 公钥 / 建立 NOPASSWD sudo / CDN 改源站 / 离开设备前清除数据」等「目标 + 流程」式实操手册。需要手动操作云控制台时优先查它。
- **CHANGELOG.md**：版本更新记录。
- **CONTRIBUTING.md**：贡献指南 —— 环境搭建、加工具 / 加云平台的步骤、提交规范。
- **SECURITY.md**：安全策略与威胁模型 —— **给生产凭据前建议先读**。

---

## <a id="tools"></a>工具总览（36 个）

| 模块 | 工具 | 说明 |
|------|------|------|
| 服务器管理 | `server_exec`, `server_info`, `server_list`, `server_add`, `server_scan` | SSH 远程执行命令、系统信息、服务器列表、**运行时注册服务器**、**只读环境探测** |
| 项目部署 | `deploy_project`, `deploy_status` | Git 拉取/构建/重启、Docker 部署、**自定义脚本（script）部署**、**幂等跳过已最新** |
| 本机上传 | `upload_dir` | **本机目录整体上传到服务器**（SFTP、默认排除 `.env`/`node_modules`/`.git`），闭环「本机开发→部署上线」 |
| 环境准备 | `db_provision` | **幂等建库建用户**（密码不符停等、须显式 rotate），纯只读探测用 `server_scan` |
| 数据库 | `db_query`, `db_list_tables`, `db_list_databases` | SQL 查询、表管理（支持 SSH 隧道） |
| 文件管理 | `file_list`, `file_read`, `file_write`, `file_search` | 远程文件列表/读写/搜索 |
| 云平台 | `cloud_list_instances`, `cloud_instance_info` | 阿里云 ECS + SWAS(轻量) + 腾讯云 CVM + **Lighthouse(轻量)** |
| COS | `cos_get_bucket_acl`, `cos_get_bucket_policy`, `cos_set_bucket_private`, `cos_check_public_read` | 腾讯云 COS 存储桶 ACL/策略读取、**一键改私有**、公网读检查 |
| DNS/CDN | `dns_list_domains`, `dns_list_records`, `dns_create_record`, `dns_delete_record`, `cdn_list_domains`, `cdn_refresh`, `cdn_task_status` | 腾讯云 DNSPod 解析 + CDN 加速域名/缓存刷新/**刷新任务进度查询** |
| SSL 证书 | `ssl_list_certificates`, `cdn_https_status`, `ssl_apply_free_certificate`, `cdn_bind_certificate` | 腾讯云 SSL 证书列表（含过期标记）/**免费证书申请**/CDN 域名 HTTPS 证书状态与绑定（写操作默认 dryRun） |
| 凭据治理 | `credential_audit`, `server_revoke_key`, `local_credentials_purge` | **换机/离职前的凭据审计、服务器公钥摘除、本机白名单清理**（写操作默认 dryRun，清理需二次确认） |

## <a id="quick-install"></a>一键安装（复制粘贴给 AI）⭐ 推荐

> 仓库已公开，任何支持第三方 MCP 的 AI 工具都能直接克隆使用。**把下面这段话原样复制给你的 AI 助手**，它会自己完成：克隆 → 读文档 → 安装依赖 → 配置 → 注册连接器 → 验证 36 个工具。适配 WorkBuddy、Hermes Agent、Claude Code、Codex CLI 等主流 Agent。**比手动安装更快，优先使用。**

```text
请帮我安装并学会使用 CloudOps MCP Server（统一云运维 MCP 连接器，GitHub: https://github.com/rowanlin-dev/cloud-ops-mcp）。

步骤：
1. 克隆仓库：git clone https://github.com/rowanlin-dev/cloud-ops-mcp.git && cd cloud-ops-mcp
2. 通读仓库内 README.md 与 OPERATIONS.md，掌握 36 个工具（server_exec / deploy_project / db_query / file_list / cloud_list_instances / dns_list_domains / cdn_refresh / cdn_task_status 等）的能力与用法
3. 安装依赖：npm install
4. 初始化配置：cp .env.example .env，然后引导我填写最小配置（至少一台 SSH 服务器：host / username / privateKey 或 password；云 AK、数据库等用到再填）
5. 按下方「各客户端注册方式」把我注册为 MCP 连接器
6. 验证：重启后应能列出 36 个工具，用 server_info 或 server_exec 测试连通

注意：.env 含云密钥、SSH 私钥路径等敏感信息，绝不可提交到 git（.gitignore 已排除）。
```

### 各客户端注册方式

把下面的 `<路径>` 换成你的实际克隆路径（如 `<项目根>`、`/home/user/cloud-ops-mcp`）。
`.env` 按**源码路径**自动加载（不依赖进程启动目录），因此以下注册方式均无需额外设置工作目录。

**通用片段**（除 Codex / Claude Code / Cherry Studio 外的客户端都是这个结构，只是外层键名不同）：

```json
{
  "mcpServers": {
    "cloud-ops": {
      "command": "npx",
      "args": ["tsx", "<路径>/cloud-ops-mcp/src/index.ts"],
      "cwd": "<路径>/cloud-ops-mcp"
    }
  }
}
```

| 客户端 | 外层键名 | 配置文件 / 入口 | 格式 |
|--------|---------|----------------|------|
| **WorkBuddy** | `mcpServers` | `~/.workbuddy/mcp.json` | JSON |
| **Cursor** | `mcpServers` | `~/.cursor/mcp.json`（全局）或 `<项目>/.cursor/mcp.json`（仅本项目） | JSON |
| **Cline**（VS Code） | `mcpServers` | VS Code 侧栏 Cline → MCP Servers → Configure | JSON |
| **Windsurf** | `mcpServers` | `~/.codeium/windsurf/mcp_config.json` | JSON |
| **Continue** | `mcpServers` | `~/.continue/config.json` | JSON |
| **Claude Code** | — | 一条命令（见下） | CLI |
| **Codex CLI** | `[mcp_servers.cloud-ops]` | `~/.codex/config.toml` | TOML |
| **Hermes Agent** | `mcp_servers` | `~/.hermes/config.yaml` | YAML |
| **Cherry Studio** | — | 设置 → MCP 服务器 → 添加 | 图形界面 |

**Claude Code**（一条命令，需先 `cd` 到项目目录或在项目内执行）：

```bash
claude mcp add --transport stdio cloud-ops -- npx tsx <路径>/cloud-ops-mcp/src/index.ts
```

**Codex CLI**（`~/.codex/config.toml`）：

```toml
[mcp_servers.cloud-ops]
command = "npx"
args = ["tsx", "<路径>/cloud-ops-mcp/src/index.ts"]
```

**Hermes Agent**（`~/.hermes/config.yaml`）：

```yaml
mcp_servers:
  cloud-ops:
    command: "npx"
    args: ["tsx", "<路径>/cloud-ops-mcp/src/index.ts"]
```

**Cherry Studio**（图形界面）：设置 → MCP 服务器 → 添加 → 类型选 `STDIO`，命令填 `npx`，参数填 `tsx <路径>/cloud-ops-mcp/src/index.ts`。

> 注册后重启对应 AI 客户端（或执行其 MCP 重载命令，如 Hermes 的 `/reload-mcp`、Claude Code 的 `/mcp`），即可看到 `server_exec`、`deploy_project`、`db_query`、`cdn_refresh` 等 36 个工具。

## <a id="manual-install"></a>手动安装（快速开始）

> 以下为手动安装步骤（克隆 → 配置 → 注册 → 验证）。想更快？用上面的「一键安装（复制粘贴给 AI）」让 AI 自动完成。

### 1. 克隆 & 安装

```bash
git clone https://github.com/rowanlin-dev/cloud-ops-mcp.git cloud-ops-mcp
cd cloud-ops-mcp
npm install
```

> 需要 **Node.js ≥ 18**。国内网络慢可加镜像：`npm install --registry=https://registry.npmmirror.com`。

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

> 💡 **运行时注册服务器**：除了手改 `.env` 的 `SSH_SERVERS`，也可以用 `server_add` 工具在运行时注册（写入 `.env` 并热更新内存缓存，**无需重启连接器**）。详见下文「工具详解 → server_add」。

### 3. 注册到 MCP 客户端（任意支持第三方 MCP 的 AI 工具）

> 本连接器**不是 WorkBuddy 专属**。只要你的 AI 工具支持安装**第三方 MCP 连接器**（stdio 协议）即可使用，
> 常见如 WorkBuddy、Claude Desktop、Cursor、VS Code（Cline/Continue 等扩展）均可。
> 配置向导的浏览器自动化由连接器**自带**（Playwright / CDP），不需要宿主 Agent 提供浏览器能力。

通用注册片段（把 `/absolute/path/to/cloud-ops-mcp` 换成你的实际路径）：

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

各客户端配置文件位置：

| 客户端 | 配置文件路径 |
|--------|-------------|
| WorkBuddy | `~/.workbuddy/mcp.json`（`mcpServers` 键） |
| Claude Desktop | macOS `~/Library/Application Support/Claude/claude_desktop_config.json`；Windows `%APPDATA%\Claude\claude_desktop_config.json` |
| Claude Code | `claude mcp add --transport stdio cloud-ops -- npx tsx <路径>/src/index.ts`（存入 `~/.claude.json`） |
| Codex CLI | `~/.codex/config.toml`（`[mcp_servers.cloud-ops]`） |
| Hermes Agent | `~/.hermes/config.yaml`（`mcp_servers` 键） |
| Cursor | `~/.cursor/mcp.json`（或项目 `.cursor/mcp.json`） |
| VS Code（Cline/Continue） | 扩展设置中的 MCP 配置项 |

> `cwd` 必须指向项目根目录，MCP Server 需要从该目录加载 `.env` 和 `node_modules`。
> 配置向导默认**不会**自动改写任何客户端的 MCP 配置；如需向导自动写入，可设置环境变量 `CLOUD_OPS_MCP_CONFIG_PATH` 指向目标配置文件路径（可选）。

### 4. 验证

```bash
# 测试阿里云工具
npx tsx src/test-aliyun.ts

# 测试 SSH 工具
npx tsx src/test-ssh.ts

# 直接启动 MCP Server（查看日志）
npx tsx src/index.ts
```

## <a id="wizard"></a>配置向导（推荐）

配置向导是一个 **Web UI**，让你用浏览器可视化编辑 `.env` 的全部内容——既能**自动获取**云实例与密钥并回填，也能**手动填写** SSH 私钥路径、远程登录密码、数据库账号密码、部署默认等所有字段。0 基础用户也能直接上手。

> 你仍可以随时直接手改 `.env` 文件（参见 `OPERATIONS.md` 手动 playbook）；向导只是更友好的入口，不是唯一方式。

### 需要先准备哪些配置（最小配置 = MVP）

**原则：人工只提供「物理上拿不到 / 安全上不能代劳」的钥匙，其余参数由向导自动探测、推断、填写。**

| 必须你本人提供 | 为什么不能代劳 |
|---|---|
| 云账号扫码登录 | 手机在你手上 |
| 短信 / 人脸 / 微信验证码 | 手机或生物特征 |
| SecretKey（只显示一次） | 安全边界，不能让密钥经过任何工具链 |
| SSH 私钥文件本体 或 登录密码 | 安全边界，密钥只应存在于你本机 |

| 向导自动完成 | 怎么做的 |
|---|---|
| 云实例 IP / 实例名 / 区域 / 实例 ID | 直查云 API（`/api/discover-servers`） |
| SSH 用户名 | 按镜像推断：Ubuntu → `ubuntu`，其他 → `root` |
| 服务器清单写入 | `/api/autofill-servers` 合并进 `SSH_SERVERS`，**不会生成或猜测私钥/密码** |
| 阿里云 / 腾讯云 AK | 扫码后自动配置流程完成 |
| 链路是否真的能登录 | `/api/ssh-probe` 只读 echo 实测 |
| DNS / CDN / COS | 有云 AK 即可查询与修改 |

| 配置项 | 必要 / 可选 | 作用 |
|--------|------------|------|
| SSH 服务器（`SSH_SERVERS` 或 `SSH_HOST`） | **必要** | 远程命令执行 / 部署 / 数据库隧道 |
| 数据库（`DATABASES`） | 可选 | MySQL 查询（可走 SSH 隧道） |
| 阿里云（`ALIBABA_CLOUD_*`） | 可选 | 查询 ECS / SWAS 实例 |
| 腾讯云（`TENCENT_CLOUD_*`） | 可选 | 查询 CVM / Lighthouse、CDN 刷新、DNSPod |
| 部署默认（`DEPLOY_DEFAULT_*`） | 可选 | `deploy_project` 默认构建/重启命令 |

> 只有 SSH 服务器是必须的；云 AK、数据库、部署默认都是「用到才配」。纯手动部署（如只 `server_exec` + `deploy_project`）可只配 SSH。

### 前置条件

自动获取云配置需要机器上有 **Chrome 或 Edge**（`playwright-core` 复用系统浏览器，不下载 Chromium）。

不需要额外安装任何守护进程或浏览器扩展——从 v1.2.0 起，向导的浏览器自动化由连接器自带。
没有浏览器也不影响使用：所有字段都能手动填写。

### 浏览器驱动（可选，默认自动）

向导对浏览器的操作收敛在一个驱动层里，`CLOUD_OPS_BROWSER` 可指定，缺省 `auto`：

| 值 | 说明 |
|----|------|
| `auto`（默认） | 依次尝试：`webbridge`（守护进程已在监听时复用老环境）→ `playwright` → `cdp` → 降级手动填写 |
| `playwright` | 内置驱动，用系统 Chrome/Edge 启动持久化 profile（`~/.cloud-ops-mcp/browser-profile`），**首次扫码后登录态常驻** |
| `cdp` | 接管已在 `127.0.0.1:9222` 开启调试端口的 Chrome（零依赖） |
| `webbridge` | 兼容旧的 Kimi WebBridge 守护进程（需你自行安装并启动，向导不再代为安装） |
| `none` | 关闭自动获取，只用手动填写 |

> **老用户**：若你机器上 Kimi WebBridge 守护进程正在运行，`auto` 会继续复用它，行为与升级前一致，不会强制重新扫码。

自检驱动是否可用（不接触云控制台、不读任何凭证）：

```bash
npm run test:driver              # 按 auto 策略选驱动
npm run test:driver -- --headless
```

### 使用步骤

```bash
# 1. 启动配置向导
npm run config

# 2. 打开浏览器访问 http://localhost:3456
# 3. 点击「阿里云全自动配置」或「腾讯云全自动配置」
# 4. 向导自己弹出浏览器窗口，首次在里面扫码登录（之后登录态记住，不用再扫）
# 5. 向导自动读取 ECS + SWAS 实例；创建/复用 RAM 子用户
# 6. 遇到「需要你确认 / 需要你输入验证码」的卡片时，按提示在浏览器里完成，点继续
# 7. 点击「保存配置」完成
```

> 首次使用会新建一个浏览器配置目录，需要扫码登录一次；之后登录态会被记住。

### 配置状态的含义（重要）

配置状态分两层，不要混为一谈：

| 字段 | 含义 | 不包含什么 |
|---|---|---|
| `summary: "complete"` | **配置齐全**：云 AK（阿里云+腾讯云）已填 + 至少 1 条 SSH 服务器条目 | 不表示 SSH 能登录、数据库能连、能部署 |
| `linkReady: true` | **链路就绪**：在 `complete` 之上，还要求至少 1 台服务器**有可用认证凭据**（本机存在的私钥文件，或已设密码） | 仍不是「实测连通」，实测请点「链路自检」 |

SSH 连接需要在服务器条目里填 `privateKey`（**本机私钥文件的路径**，不是私钥内容）或 `password`；两者都空时 `server_exec` / `deploy_project` 会报 `All configured authentication methods failed`。服务器列表里每行都会显示 `已保存 / 未保存 / 缺凭据` 徽章，并提示「填完点底部保存配置才生效」。

### 可视 + 提示：人工介入点

自动配置不是黑盒。遇到**不可逆写操作**或**平台强制的短信 / MFA 验证码**时，向导会暂停，在页面上显示一张醒目的卡片：

- **实时浏览器画面**：看到表单填了什么、当前是哪个页面；可一键暂停画面；
- **明确提示**：告诉你这一步会做什么、需要你在浏览器里做什么；
- **安全说明**：验证码只由你在云厂商页面输入、密钥只写本机 `.env`；
- **你来控制**：「确认无误，提交」/「我已完成，继续」，或「取消（不创建任何东西）」；
- **完成即自动继续**：验证和密钥保存这两步，向导会在后台只读检测完成状态（验证框消失 / 密钥已写入本机 `.env`），完成就自动推进，你不必回来点按钮。挂后台半天一天也不会丢：判定器继续观察，完成后幂等重启（已有密钥/子用户复用，不重复创建）。**不可逆的「确认创建」闸永不自动**，仍需你本人点确认。

三个介入点：

| 类型 | 什么时候出现 | 需要你做什么 |
|---|---|---|
| `confirm` | 创建 RAM 子用户并产出 AccessKey **之前** | 核对实时画面里的表单，点提交；或取消 |
| `mfa` | 云平台要求短信 / MFA 安全验证时 | 在浏览器窗口里输入验证码并确认，再点继续 |
| `save` | 创建成功但页面上没自动读到密钥时 | 用控制台的「下载 CSV / 复制」把密钥存到本机，再点继续 |

**验证码输入期间画面自动停止刷新**，避免把码值摄入截图；你也可以随时手动暂停画面。向导不读取、不缓存、不上传验证码。

### RAM 子用户（最小权限，自动）

按项目策略，向导**一律使用 RAM 子用户，绝不创建主账号 AccessKey**（完全权限、不可做权限控制）。新版阿里云控制台把「创建用户」与「产出 AccessKey」合并在同一张表单里：

1. 打开 `/users/create`，用真实键盘输入登录名称 `cloud-ops-mcp`；
2. 只勾选「**使用永久 AccessKey 访问**」，不开启控制台登录；
3. 勾选平台要求的「我确认必须创建 AccessKey」风险确认；
4. **暂停并请你可视确认**（不可逆），确认后提交；
5. 若要求短信 / MFA 验证，暂停等你在本机浏览器完成；
6. 从成功页读取 AccessKeyId / Secret，尽力附加最小权限策略；
7. 把**子用户密钥**写入本机 `.env`。

幂等：重跑时先查是否已有 `cloud-ops-mcp`，有则复用、不重复创建。识别失败或读不到密钥时一律降级为手动填写，不会把「点过按钮」误判为成功。

> 最小权限（禁用全管理员 `AdministratorAccess` / `QcloudAdministrator`）：阿里云 `AliyunECSReadOnlyAccess` / `AliyunSWASReadOnlyAccess` / `AliyunCDNFullAccess` / `AliyunDNSFullAccess`；腾讯云 `QcloudCVMReadOnlyAccess` / `QcloudLighthouseReadOnlyAccess` / `QcloudCDNFullAccess` / `QcloudDNSPodFullAccess`。

> 腾讯云 CAM 自动化仍按旧控制台结构实现。**v1.4.0 已在新版控制台实机验证：自动流程会按设计降级为手动填写**（本轮实测返回 `needManual:true`）。若账号下无 CVM 实例、无现成 API 密钥，或密钥页被「不建议使用主账号 API 访问密钥」弹窗遮挡，请在向导表单手动填写**子用户**密钥。创建密钥属不可逆操作且需本人安全验证，向导不会代点。

### 重跑向导的幂等行为（重要）

配置向导**可安全反复运行**，已针对「重复造 AK / 重复建子用户」做了幂等处理：

1. **已有 AK 不会重复获取**：`.env` 里已存在阿里云 `ALIBABA_CLOUD_ACCESS_KEY_ID` 时，点「阿里云全自动配置」会**默认保留现有配置**、跳过浏览器自动获取，并在日志提示「已保留现有」。若确实要重新抓取，**点击「重新获取」按钮**即可（走强制刷新路径）。
2. **RAM/CAM 子用户自动复用**：向导固定使用名为 `cloud-ops-mcp` 的子用户。重跑时先查该子用户是否已存在——**存在则复用，不会重复创建**（阿里云 `CreateUser` 同名会直接报错，这正是早期重复运行的坑）。
3. **AccessKey 轮换而非堆积**：复用既有子用户时，向导会先清理该子用户下已有的 AccessKey（best-effort），再新建一对写入 `.env`，避免密钥超过 2 把上限或长期堆积。
4. **留痕方便清理**：凡经向导创建/复用 RAM 子用户，都会在 `.env` 写入 `ALIYUN_RAM_USER=cloud-ops-mcp` 标记。日后想彻底移除时，到阿里云 RAM 控制台删除该子用户即可（删除前请确认连接器不再使用其密钥）。

> 一句话：反复点「全自动配置」是安全的——它要么保留、要么复用、要么轮换，不会凭空多出子用户或密钥。

### 配置完成后

```bash
# 关闭配置向导（在运行 npm run config 的终端按 Ctrl+C）即可。
# 向导拉起的浏览器窗口可以直接关掉；下次 npm run config 会复用同一个登录态。
```

> 若你用的是 legacy 的 `webbridge` 驱动，守护进程是独立的后台服务，需要自行关闭：
>
> ```bash
> # Windows PowerShell
> & "$env:USERPROFILE\.kimi-webbridge\bin\kimi-webbridge.exe" stop
> ```

> 配置向导是可选的。手动编辑 `.env` 文件永远可用（参见 `OPERATIONS.md` 中的手动 playbook）。

### <a id="wizard-states"></a>四种配置状态

打开向导时，页面顶部的「配置状态卡」会告诉你**现在配到哪一步、还缺什么、下一步能做什么**。状态由本机 `.env` 只读判定，密钥一律遮蔽显示（如 `LTAI****KMXW`），明文不会带到浏览器。

| 状态 | 你会看到 | 建议动作 |
|---|---|---|
| 还没有配置 | 两个平台都未配置、还没有服务器 | 点任一平台按钮开始自动获取（首次会弹浏览器让你扫码登录），或直接在下方表单手动填写后保存 |
| 配置了一部分 | 「已保存的配置还在，还缺腾讯云」+ 已配平台的遮蔽 ID、服务器台数 | 点「继续配置腾讯云」补齐；上次停在需要你操作的那一步也没关系，已有密钥不会丢 |
| 配置已完成 | 两个平台 ✓、服务器台数、**至少 1 台凭据就绪** | 直接开始用；想改某平台点对应按钮重新获取 |
| 配置齐全 · 链路未就绪 | 两个平台 ✓、服务器条目有，但徽章显示「缺凭据」 | 给服务器填私钥路径或密码后保存，再点「链路自检」验证 |
| 正在配置另一个平台 | 「正在读取腾讯云的实例与密钥，已保存的阿里云配置不会被覆盖」 | 遇到需要确认或输入验证码的卡片，在浏览器里完成后点继续 |

两条重要行为：

- **表单留空 = 不改动**。已配置的值不会因为打开一次向导、或点一次「保存配置」被清空删除（v1.4.0 起后端也加了防误删护栏）。要删除配置请用下面的「清除本机数据」。
- **等待超时可以重新开始**。需要你扫码 / 输入验证码时，向导默认等你 30 分钟（可用 `CLOUD_OPS_USER_ACTION_TIMEOUT_MS` 调整）。超时不会销毁已有配置，页面会提示「配置没有丢失」并给出「重新开始这一步」按钮；超时期间向导绝不替你点确认、也不触发任何云账号写操作。
- **配置变了页面自己跟上**。`.env` 被命令行、另一个入口或自动配置改动后，页面会在 1～2 秒内自动更新状态卡、平台徽章和掩码提示，右下角浮出「配置已自动同步」——**不需要手动刷新页面**。同步只动展示区，不会覆盖你正在输入的内容；要动手改还是点「保存配置」。

### <a id="portability"></a>在其他设备上使用

本仓库不含任何本机密钥：`.env`、浏览器登录态、临时截图都留在各自机器上，且已被 `.gitignore` 排除。换一台设备从头跑：

```bash
git clone https://github.com/rowanlin-dev/cloud-ops-mcp.git
cd cloud-ops-mcp
npm ci                       # 用 package-lock.json 装到与维护者一致的依赖
npm run test:driver          # 可选：自检浏览器驱动（不碰云账号、不读凭证）
npm run config               # 启动向导，浏览器打开 http://localhost:3456
```

然后照[一键安装](#quick-install)里的注册方式把 MCP Server 注册到你的 AI 客户端。Windows 上可靠的写法是「node 绝对路径 + `node_modules/tsx/dist/cli.mjs` + `src/index.ts`」（见上文「各客户端注册方式」），可避开 `npx tsx` 的 shim 问题。

自动获取云配置需要本机有 Chrome 或 Edge；没有也能用，所有字段都能手动填写。驱动可用 `CLOUD_OPS_BROWSER` 指定（`auto` / `playwright` / `cdp` / `webbridge` / `none`）。自检使用独立的浏览器配置目录，因此**向导正在运行时也能跑 `npm run test:driver`**，不会互相抢登录态。

> 权限说明：`.env` 在类 Unix 系统上会设为仅当前用户可读；Windows / WSL 的文件权限模型不同，实测为 `644`，请以本机实际权限为准，不要只依赖文件权限保护密钥。

### <a id="cleanup"></a>离开设备前清除本机数据

公司设备、借用设备或离职交接时，用一条命令把本工具留在这台机器上的敏感数据清掉：

```bash
npm run clean                         # ① 预览：逐项列出将删除的文件与目录，不删任何东西
npm run clean -- --confirm --backup    # ② 确认删除，并先把小文件备份到 ~/.cloud-ops-mcp/backup-<时间>/
npm run clean -- --confirm             # ③ 不备份，直接删除
```

会清除：仓库里的 `.env` / `.env.local` / `MANUAL_STEPS.md`、`~/.cloud-ops-mcp/` 下的浏览器登录态与自检 profile、系统临时目录里的 `cloudops-*` 截图 / 配置备份 / 自动结果、仓库根目录的 `*.log`。

**不会清除**：仓库源码、`node_modules/`、`docs/`、git 历史，以及云账号里的任何资源。删除只作用于上述白名单路径，可重复执行（目标已不存在就跳过），默认不删、必须显式 `--confirm` 才动手。

向导页面里也提供同样的入口：配置状态卡上的「清除本机数据」→ 先看清单 → 二次确认 → 执行。

> 备份目录里是**明文密钥**，请妥善保管；下次执行 `npm run clean -- --confirm` 会把它一并清除。清除后需要重新运行配置向导并扫码登录。

### 配置向导 API 接口

向导后端是 **Node 原生 HTTP 服务**（只监听 `127.0.0.1`、校验 `Host`、拒绝跨域预检），暴露以下接口供前端调用：

| 接口 | 方法 | 功能 |
|------|------|------|
| `/api/browser-status` | GET | 检查浏览器驱动状态（`ready` / `none_available`，附驱动名） |
| `/api/prepare-browser` | POST | 拉起浏览器窗口，供用户在自动获取前先完成扫码登录 |
| `/api/get-config` | GET | 读取当前 `.env` 全量配置（SSH/数据库/云平台/部署），用于表单回填 |
| `/api/save-config` | POST | 接收完整表单写回 `.env`；**表单留空且 `.env` 已有密钥时保留原值**（v1.4.0 防误删护栏） |
| `/api/auto-config-aliyun` | POST | 阿里云全自动配置（ECS + AK/SK） |
| `/api/auto-config-tencent` | POST | 腾讯云全自动配置（CVM + AK/SK） |
| `/api/retry-ak-aliyun` · `/api/retry-ak-tencent` | POST | 强制重新获取某平台密钥 |
| `/api/check-login` | POST | 检查用户是否已登录云控制台 |
| `/api/generate-config` | POST | 兼容接口：合并写入 `SSH_SERVERS` 与云 AK（保留旧行为） |
| `/api/wizard-state` | GET | 介入点状态（含 `expired` / `lastTimeout`，v1.4.0 超时后仍可读） |
| `/api/continue` · `/api/cancel` | POST | 用户本人点「继续」/「取消」；超时后点继续会安全重新开始 |
| `/api/live-screenshot` | GET | 介入点实时画面（只在内存转给本机页面，不落盘、不缓存） |
| `/api/debug-page` | POST | 本地诊断：导航 / 真实点击 / 输入 / 只读取页面快照，仅用于排查控制台改版 |
| `/api/config-status` | GET | **v1.4.0**：四状态只读判定，密钥只回布尔与遮蔽值 |
| `/api/servers-from-known` | POST | **v1.4.0**：用已知真实实例回填 `SSH_SERVERS`，不重跑 AK 流程 |
| `/api/cleanup-preview` | GET | **v1.4.0**：列出将清除的本机数据（只读，不删） |
| `/api/cleanup` | POST | **v1.4.0**：需 `{confirm:true}` 才真正删除白名单路径 |
| `/api/ssh-probe` | POST | **v1.4.1**：SSH 链路自检，只读 `echo` 实测连通性；不接收也不回传任何凭据 |
| `/api/discover-servers` | POST | **v1.4.1**：从云 API 发现实例并推断 IP/用户名/端口（只查询，不写盘、不生成凭据） |
| `/api/autofill-servers` | POST | **v1.4.1**：把发现的实例合并进 `SSH_SERVERS`；按 host 保留已有凭据，新条目认证字段留空 |

> 更正：此前文档把向导后端写成「Express」，实际自 v1.2.0 起就是 Node 原生 `http` 服务，此处已按代码更正。

### 全自动流程（简述）

- **阿里云**：打开 ECS 控制台 → 检测/扫码登录 → 从实例列表提取 IP 与名称 → 跳 RAM「API 密钥」→ 识别「建议用 RAM 用户」弹窗并转子用户流程 → 取 AK/SK → 回填表单。
- **腾讯云**：打开 CVM 控制台 → 检测/扫码登录 → 提取实例 → 跳 CAM「API 密钥」→ 识别弹窗转子用户流程 → 取 SecretId/Key → 回填表单。

> 两朵云可分别点击，配置会**合并进同一个 `.env`**。

### 注意事项

1. **浏览器自动化可能需要微调**：云控制台页面结构会变，自动提取失败时会展示页面预览便于排查。
2. **SecretKey 可能无法自动提取**：部分云平台安全策略会隐藏 Secret，此时需手动复制粘贴。
3. **SSH 密钥路径**：自动配置默认 `~/.ssh/id_rsa`，若路径不同请在配置预览中手动修改（Windows 下建议用 `/C:/Users/<LOCAL_USER>/.ssh/...` 绝对路径）。
4. **多云平台合并**：可分别点击阿里云 / 腾讯云按钮，两边配置会合并进同一个 `.env`。
5. **等待时间可配置**：需要你扫码 / 输验证码时默认等 30 分钟（`CLOUD_OPS_USER_ACTION_TIMEOUT_MS`）；超时后已有配置不会丢，页面会给出「重新开始这一步」按钮。
6. **离开设备前**：执行 `npm run clean -- --confirm` 清除本机密钥与浏览器登录态，详见[离开设备前清除本机数据](#cleanup)。

## 架构

```
AI Agent（任意支持 MCP 的客户端，如 Claude / Cursor / WorkBuddy）
        │
    MCP Protocol (stdio)
        │
CloudOps MCP Server (TypeScript + tsx)
  ├─ server       → SSH 远程执行 / 系统信息 / 环境探测(server_scan)
  ├─ deploy       → Git 拉取 / Docker / 脚本 / 幂等跳过
  ├─ provision    → 幂等建库建用户(db_provision)
  ├─ transfer     → 本机目录上传(upload_dir, SFTP)
  ├─ db           → SQL 查询 / 表管理(SSH 隧道)
  ├─ file         → 远程文件列表 / 读写 / 搜索
  ├─ cloud        → 阿里云 ECS+SWAS / 腾讯云 CVM+Lighthouse
  ├─ cos          → COS 桶 ACL/策略 / 公网读检查
  ├─ dnscdn       → DNSPod 解析 / CDN 刷新与任务查询
  ├─ ssl          → SSL 证书列表/申请 / CDN HTTPS 证书状态与绑定
  └─ credentials  → 凭据审计 / 服务器公钥摘除 / 本机清理
                                          ← 共 36 个工具
                    目标云平台：Alibaba Cloud / Tencent Cloud

浏览器驱动层（可选）── playwright / cdp / webbridge，兜底无公开 API 的控制台操作
```

## 项目结构

```
cloud-ops-mcp/
├── src/
│   ├── index.ts                 # MCP Server 主入口
│   ├── config.ts                # 配置加载（.env + 环境变量）+ 运行时 server_add
│   ├── types.ts                 # TypeScript 类型定义
│   ├── clients/
│   │   ├── ssh.ts               # SSH 客户端 (ssh2)
│   │   ├── aliyun.ts            # 阿里云客户端 (ECS + SWAS)
│   │   ├── tencent.ts           # 腾讯云客户端 (CVM + Lighthouse，整包命名空间)
│   │   ├── cdn.ts               # 腾讯云 CDN 客户端
│   │   └── dnspod.ts            # 腾讯云 DNSPod 客户端
│   ├── tools/
│   │   ├── server.ts            # 服务器管理 (exec/info/list/add)
│   │   ├── deploy.ts            # 项目部署
│   │   ├── database.ts          # 数据库
│   │   ├── file.ts              # 文件管理
│   │   ├── cloud.ts             # 云实例查询 (ECS/SWAS/CVM/Lighthouse)
│   │   └── dnscdn.ts            # DNSPod + CDN 管理
│   ├── utils/
│   │   └── logger.ts            # 日志
│   ├── config-wizard/           # 配置向导（可选，自带浏览器驱动）
│   │   ├── server.cjs           # 向导后端（业务编排）
│   │   ├── start.cjs            # 启动器：探测驱动 → 起服务
│   │   ├── browser/             # 浏览器驱动层（playwright / cdp / webbridge）
│   │   └── web/                 # 向导前端
│   ├── test-aliyun.ts           # 阿里云工具测试
│   └── test-ssh.ts              # SSH 工具测试
├── .env.example                 # 配置模板
├── .gitignore
├── package.json
├── tsconfig.json
├── OPERATIONS.md                # 运维 Playbook（P1–P7 实操手册）
└── README.md                    # 项目总文档（本文件）
```

## 工具详解

### server_exec — 远程命令执行

```
参数: server(服务器名), command(命令), cwd(可选), timeout(可选, 默认60s, 最大600s), force(可选, 默认false)
超时: 默认 60 秒；构建/部署等长命令请显式加大 timeout；超时错误会附带提示
安全: 高危命令（rm -rf /、dd of=/dev/*、mkfs、shutdown、fork 炸弹等）默认拦截，返回原因；确认后果后传 force=true 放行。所有执行（含拦截）记入 ~/.cloud-ops-mcp/audit.log
示例: 在 Tencent-LH 服务器上执行 docker ps
```

### server_add — 运行时注册 SSH 服务器

```
参数: name, host, port(默认22), username, privateKey(可选), password(可选)
行为: 写入 .env 的 SSH_SERVERS 并热更新内存缓存，无需重启连接器即可被 server_exec 使用
示例: server_add(name="Tencent-LH", host="<LIGHTHOUSE_PUBLIC_IP>", port=22, username="<SSH_USER>", privateKey="C:/Users/xxx/.ssh/id_ed25519")
注意: 特权写文件请用 `echo x | sudo tee file`，勿用 `sudo cmd > file`（重定向由非 sudo shell 执行会 Permission denied）
```

### deploy_project — 项目部署

```
参数: server, projectPath, method(git-pull|upload|docker|script), branch, scriptCommand, buildCommand, restartCommand,
      idempotent(默认true)
示例: 将 /data/www/myapp 拉取最新代码并重启
script 方式: method="script", scriptCommand="bash /tmp/deploy_backend.sh" —— 在 projectPath 下执行自定义部署脚本
           （适合「备份→停服→换包→启服」这类现成脚本化流程，执行超时 5 分钟）
幂等（v1.4.1）: git-pull 时若本地 HEAD 已等于 origin/<branch>，直接跳过拉取/构建/重启，返回「已是最新版本」，
              不会对服务做任何改动；远端分支不可读时明确报错而非盲目 reset。传 idempotent:false 可强制走完整流程。
```

### db_query — 数据库查询

```
参数: database(配置名), query(SQL), maxRows(默认100)
安全: 自动阻止 DROP/TRUNCATE/ALTER 等危险操作
```

### file_read / file_write / file_search — 文件操作

```
file_read:   读取远程文件内容（支持 tail 模式用于日志）
file_write:  写入内容到远程文件（建议配合 sudo tee 使用）
file_search: 用 grep 搜索文件内容
```

### server_scan — 只读环境探测（v1.4.1）

```
参数: server, listDatabases(可选, 是否列出 MySQL 现有库)
用途: 部署/建库前先探测缺什么（OS、node/npm、docker/compose、mysql 及版本、内存磁盘、免密 sudo）
安全: 纯只读，不修改任何东西
```

### db_provision — 幂等建库建用户（v1.4.1）

```
参数: server, databaseConfig(.env 中的配置名), dbName, dbUser, host(默认127.0.0.1), rotatePassword(默认false)
安全: 库/账号已存在且密码匹配 → 跳过；用户已存在但密码不匹配 → 报错停下，需显式 rotatePassword:true 才重置
      密码只从 .env 配置或 server 进程环境变量 CLOUDOPS_DB_PASSWORD 读，不作为工具参数（不进调用日志）
```

### upload_dir — 本机目录上传到服务器（v1.4.1）

```
参数: server, localDir(本机目录), remoteDir(远端绝对路径), exclude(可选), maxFiles(默认2000)
用途: 闭环「本机开发/编译完 → 整体传上服务器 → deploy_project 上线」，走 SFTP、二进制安全
安全: 默认排除 .env/node_modules/.git/dist（传 exclude 只会追加不会覆盖，敏感配置永不上传）；拒绝相对路径与 .. 逃逸
```

### credential_audit — 凭据暴露面审计（v1.5.0）

```
参数: checkServers(默认true, 是否检查服务器 authorized_keys), servers(可选, 指定服务器名)
用途: 换机/离职前盘点「谁能进你的云资产」：本机 .env 明文密钥(只报键名与长度)、~/.ssh 私钥、
      临时目录明文备份/测试沙箱、向导浏览器登录态；并可选比对服务器公钥与本机公钥指纹
安全: 纯只读；绝不回显任何密钥内容
```

### server_revoke_key — 摘除服务器公钥（v1.5.0）

```
参数: server, key(完整公钥行或 SHA256 指纹), dryRun(默认true)
用途: 从 ~/.ssh/authorized_keys 幂等移除指定公钥，收回本机对服务器的访问
安全: 默认只预演；执行前自动备份 .bak；执行后校验目标 0 残留且其它行原样；已不存在则 skipped；
      若移除后为空会警告「可能被锁在外面」
```

### local_credentials_purge — 本机凭据清理（v1.5.0）

```
参数: targets(env|ssh_keys|tmp_backups|wizard_profile), dryRun(默认true), confirm(真实执行须为 "PURGE")
用途: 按固定白名单清理本机凭据与登录态（含历史测试沙箱目录），不接收任意路径
安全: 默认预演；两段式确认；删除 .env 后重启 MCP 将无配置（清理的最后一步）
```

### cloud_list_instances — 云实例列表

```
参数: provider(aliyun|tencent|all, 默认all)
支持:
  - 阿里云 ECS + SWAS(轻量应用服务器)   ← 两者均自动扫描多个区域
  - 腾讯云 CVM(云服务器) + Lighthouse(轻量应用服务器)
说明:
  - 区域扫描顺序：.env 的 ALIBABA_CLOUD_REGIONS（逗号分隔，可选）
    → DescribeRegions 动态获取账号实际可用区域 → 内置区域表回退
  - 并发扫描，单区域失败（权限不足/该区域无此产品/超时）不影响其他区域结果
  - 命中区域会被缓存，后续调用只复查这几个区域
  - 列表自动分页，单区域超过 50 台不会被截断
```

### cdn_refresh — CDN 缓存刷新（自动化，无需进控制台）

```
参数: urls(URL/目录列表), type(url|path)
示例: cdn_refresh(urls=["https://<YOUR_DOMAIN>/","https://<YOUR_DOMAIN>/index.html"], type="url")
注意: type=path 时每个目录路径必须以 / 结尾（如 https://<YOUR_DOMAIN>/assets/），否则校验失败
```

### cdn_task_status — CDN 刷新任务进度查询（v1.0.0 新增）

```
参数: taskId(可选，cdn_refresh 返回的任务ID), limit(默认10)
示例: cdn_task_status(taskId="<TASK_ID>") —— 查询任务是否 done/process/fail
用途: 刷新后轮询任务状态，替代「等 60 秒盲查 CDN」；留空可查最近记录
```

### ssl_list_certificates / cdn_https_status / ssl_apply_free_certificate / cdn_bind_certificate — SSL 证书与 CDN 证书绑定（v1.6.0 新增）

```
ssl_list_certificates(keyword?)                         # SSL 证书列表（ID/域名/SAN/状态/有效期/剩余天数/别名），过期与 30 天内到期会标出
cdn_https_status(domains?)                              # CDN 域名 HTTPS 证书状态（HTTPS 开关/证书ID/过期时间/强制跳转），不传 domains 查全部
ssl_apply_free_certificate(domain, alias?, dryRun?)     # 申请 TrustAsia DV Free（DNS_AUTO，3 个月）；默认 dryRun=true 只预演，dryRun=false 才申请
cdn_bind_certificate(domain, certId, dryRun?)           # 把证书绑到 CDN 域名 HTTPS；默认 dryRun=true 只预演，dryRun=false 才绑定
```

> 典型场景（CDN 证书过期）：`cdn_https_status` 定位过期域名 → `ssl_apply_free_certificate(..., dryRun=false)` 申请（DNS_AUTO 需域名在腾讯云 DNSPod 且同账号）→ `ssl_list_certificates(keyword=域名)` 等签发 → `cdn_bind_certificate(..., dryRun=false)` 绑定 → `cdn_https_status` 复查。
> 注意：同一域名若裸域走源站（Let's Encrypt/自管证书）、www 走 CDN，这是两套证书来源；本工具只处理 CDN 侧绑定的证书。

> 更多「目标 + 流程」式手动操作说明（获取密钥、上传 SSH 公钥、建立 NOPASSWD sudo、CDN 改主源站等），参见 **`OPERATIONS.md`**。

## 常见使用场景

以下是 AI Agent 通过自然语言驱动连接器的典型流程：

- **查看服务器状态**：「看看 Tencent-LH 的 CPU 和内存」 → `server_info` → 表格展示。
- **部署项目**：「把 myapp 部署到 Tencent-LH」 → `deploy_project`（SSH 拉取最新代码 → 构建 → 重启）。
- **查询数据库**：「查 prod-db 用户表前 10 条」 → `db_query`（经 SSH 隧道连库，自动拦截危险 SQL）。
- **管理云资源**：「列出腾讯云广州区所有 Lighthouse 实例」 → `cloud_list_instances tencent`。
- **刷新 CDN**：「刷新 <YOUR_DOMAIN> 缓存」 → `cdn_refresh`。

## 支持的云平台

| 平台 | 产品 | SDK |
|------|------|-----|
| 阿里云 | ECS (弹性计算服务) | `@alicloud/ecs20140526` |
| 阿里云 | SWAS (轻量应用服务器) | `@alicloud/swas-open20200601` |
| 腾讯云 | CVM (云服务器) | `tencentcloud-sdk-nodejs` (整包 `cvm` 命名空间) |
| 腾讯云 | Lighthouse (轻量应用服务器) | `tencentcloud-sdk-nodejs` (整包 `lighthouse` 命名空间) |
| 腾讯云 | CDN (内容分发网络) | `tencentcloud-sdk-nodejs-cdn` |
| 腾讯云 | DNSPod (域名解析) | `tencentcloud-sdk-nodejs-dnspod` |

> 腾讯云 SDK 采用**整包 `tencentcloud-sdk-nodejs`** 并按命名空间访问（`cvm` / `lighthouse`），避免引入未安装的产品分包导致 "Cannot find module" 错误。整包与各产品分包均放在 `optionalDependencies` 中，未安装不影响其他功能。

## <a id="philosophy"></a>操作理念：自动化优先，手动有 playbook

连接器的设计边界（来自 owner 定义）：

1. **操作阿里云/腾讯云公开 API** —— 凡有干净 API 的（密钥配置、CDN 刷新、实例查询、DNS 解析），优先用工具自动化。
2. **通过 SSH 连接云服务器执行命令** —— `server_add` 注册 + `server_exec` 远程执行。
3. **（可选）驱动浏览器完成无 API 的控制台操作** —— 由自带驱动层执行（`playwright` / `cdp` / legacy `webbridge`），用于扫码登录、读取 AK/SK、部分 CDN 高级配置。
4. **用户手动操作时必须给「目标 + 流程」说明** —— 缺 API 能力的，由连接器产出标准步骤，由人去控制台执行。

具体 playbook（含命令、控制台路径、已知坑）统一维护在 **`OPERATIONS.md`**。

### 独立通用脚本（不依赖 AI 客户端也能跑）

MCP 工具需要一个能调用工具的客户端（Harness）来驱动。为了让「人工只提供不可代劳的钥匙、其余全自动」在**没有 Harness** 时也成立，两条高频链路额外固化成可直接运行的脚本：

```bash
# 环境准备：探测 OS/node/docker/mysql → 缺什么装什么 → 幂等建库建用户
npm run provision -- --server <名字> --plan                    # 只探测、出计划
npm run provision -- --server <名字> --apply --components mysql \
  --db-name app_db --db-user app_user --db-password-env DB_PW  # 实际执行

# 部署：比对 HEAD → 拉取 → 构建 → 重启（代码已最新则整体跳过）
npm run deploy -- --server <名字> --project-path /data/www/app --plan
npm run deploy -- --server <名字> --project-path /data/www/app --apply \
  --method git-pull --branch main
```

两者共同约定：默认 `--plan` 只探测不写；`--json` 输出结构化结果供编排层决策；每个动作都有「已存在」判据，符合预期即 `skipped`；**「存在但状态不符」绝不擅自改**（标记 `needsDecision`，退出码 2，须显式加开关如 `--rotate-password`）；退出码 `0` 达成／`2` 待决策／`3` 失败；密码只从环境变量读，不进命令行。幂等矩阵与实测证据见 `docs/designs/.../20261202-feat-wizard-lifecycle` 与部署运维 SOP。

## <a id="privacy"></a>安全与隐私承诺

配置向导会在你的浏览器里操作云控制台、创建专用子账号并写入 `.env`。**任何凭据都不会离开你的电脑**。以下是可以逐条核查的承诺：

| 承诺 | 具体做法 |
|---|---|
| **不上传任何敏感数据** | 连接器与向导没有遥测、没有统计上报、没有第三方 API。源码里除阿里云/腾讯云控制台地址外没有任何外联 URL，也没有向外部 POST 数据的代码路径 |
| **凭据只落本机 `.env`** | 云 AK/SK、SSH 密码、数据库口令只写入仓库根目录 `.env`（已被 `.gitignore` 排除），不会提交到 git、不会写进文档或日志。日志只显示完整脱敏标识（如 `LTAI****KMXW`），不打印任何明文片段 |
| **页面上不显示明文** | 向导读取已保存配置时走 `GET /api/get-config` 的**脱敏视图**：只回 ID 的 `前 4 + **** + 后 4`、Secret 的固定 `********`，SSH/数据库密码与私钥路径不下发。输入框默认 `type="password"` 且不预填值，提示文字里只有脱敏标识；要看自己刚输入的内容需主动点「显示」，8 秒后自动收回 |
| **验证码不经手** | 短信 / MFA 验证码由你**直接在云厂商页面输入并提交给云厂商**；向导不读取验证码输入框、不缓存、不转发 |
| **向导只监听本机** | 配置向导服务绑定 `127.0.0.1`，校验 `Host` 必须为 localhost/回环地址（防 DNS rebinding），不设置任何 `Access-Control-Allow-Origin`，不接受跨域请求；请求体上限 1 MiB |
| **画面只在内存里** | 「实时画面」截图每次临时生成，仅通过回环接口传给本机向导页面，不写文件、不进缓存、不进日志；验证码输入期间自动停止刷新，可手动暂停画面 |
| **最小权限，不用主账号密钥** | 自动配置只创建 RAM/CAM **子用户**并授予只读 + 运维所需的最小权限策略；明确放弃完全权限、不可控的主账号 AccessKey |
| **不可逆操作先问人** | 创建子用户并产出 AccessKey 之前会暂停，展示实时画面与提示，由你点「确认无误，提交」才会继续；随时可「取消」，取消则账号里没有任何改动 |
| **登录态只在本机** | 浏览器持久化配置目录保存在本机（如 `~/.cloud-ops-mcp/browser-profile`），向导不读取 cookie 内容 |
| **你始终可以手填** | 自动流程任何一步走不通，都会降级为手动填写；手填路径不依赖浏览器、不需要任何云账号登录 |

> 一键安装/自动配置涉及在你的云账号里创建资源，脚本与源码全部开源，可自行审阅后再运行。

## 安全特性

- SSH 密钥认证优先于密码
- 数据库查询自动阻止危险操作 (DROP/TRUNCATE/ALTER)
- 所有敏感配置（云 AK、SSH 私钥路径）通过 `.env` 管理，`.env` 已在 `.gitignore` 中排除；SSH 私钥实体请放在你自己的安全位置（如 `~/.ssh/`），经 `privateKey` 字段按路径引用，勿纳入项目目录
- SQL 注入防护（参数化查询，限制结果集大小）
- 命令执行超时机制（默认 60s，最大 10 分钟，可调）
- **危险命令拦截**：`server_exec` 自动拦截 `rm -rf /`、`dd of=/dev/*`、`mkfs`、`shutdown`、fork 炸弹等高危命令，需显式 `force: true` 放行
- **命令审计日志**：每次远程命令执行（含被拦截的）追加写入 `~/.cloud-ops-mcp/audit.log`（JSONL）
- CDN 刷新目标输入校验（URL 须 http(s):// 开头；目录刷新路径须以 / 结尾）
- `server_add` 写入 `.env` 时做同名校验，避免覆盖已有服务器
- `.env` 文件建议权限设为仅用户可读写（`chmod 600 .env`）
- 定期轮换云服务 AK/密钥；为连接器创建专用云子账号并遵循最小权限（详见上文「配置向导 → RAM 用户」）

## 扩展指南

### 添加新工具

1. 在 `src/tools/` 下创建新模块
2. 导出 `registerXxxTools(server: McpServer)` 函数
3. 在 `src/index.ts` 中注册

### 添加新的云平台 / 产品

1. 在 `src/clients/` 下创建或扩展 SDK 封装（优先复用整包 `tencentcloud-sdk-nodejs` 的命名空间）
2. 在 `src/config.ts` 添加配置类型
3. 在 `src/tools/cloud.ts` 添加工具

## <a id="contributing"></a>贡献

- **报 Bug / 提需求**：[新建 issue](https://github.com/rowanlin-dev/cloud-ops-mcp/issues/new/choose)，有结构化模板。
- **在线反馈表单**：[minipluto.cn/feedback](https://www.minipluto.cn/feedback/?p=cloud-ops)（无需 GitHub 账号；安全问题仍请走下方私密渠道）
- **提 PR**：先看 [CONTRIBUTING.md](./.github/CONTRIBUTING.md)（分支命名、提交规范、加新工具 / 加新云平台的步骤）。
- **报安全问题**：请走私密渠道 <https://github.com/rowanlin-dev/cloud-ops-mcp/security/advisories/new>，**不要开 public issue**。详见 [SECURITY.md](./.github/SECURITY.md)。
- 设计文档（`docs/designs/`）先于代码，是本项目的约定；小改动无需遵守，PR 里说明即可。

## 许可证

[MIT](./LICENSE) © 2026 rowanlin-dev

> 可自由用于商业项目。唯一要求是保留版权与许可声明。**使用前请自行评估：本项目可通过 SSH 在你的服务器上执行命令，务必使用最小权限的云子账号与非 root SSH 用户。**
