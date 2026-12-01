# 更新记录

## [1.1.1] - 2026-12-01

安全增强 + 仓库工程化。核心是给 `server_exec` 补上「危险命令拦截 + 全量审计」，让 AI 拿到远程执行权后有一道可追溯的护栏。

### 新增

- **危险命令拦截**（`src/utils/audit.ts`）：`server_exec` 在真正执行前先做模式评估，命中高危命令（`rm -rf /`、`dd of=/dev/*`、`mkfs*`、`shutdown` / `reboot`、fork 炸弹、`chmod -R 777 /` 等）时**直接拒绝**并返回原因与建议，需显式传 `force: true` 才放行。
- **命令审计日志**：每次远程命令执行 —— **包括被拦截的** —— 追加写入 `~/.cloud-ops-mcp/audit.log`（JSONL），记录时间戳、服务器名、命令、判定等级、是否强制放行、退出码、耗时。可追溯「AI 到底在我机器上干了什么」。
- **自检脚本** `src/test-audit.ts`：23 个用例覆盖危险/安全/边界命令，`npx tsx src/test-audit.ts` 一键校验拦截规则未被改坏。
- **`docs/designs/` 设计文档体系**：建立迭代目录规范（`YYYYMMDD-<feat|fix|refactor|audit>-<topic>/`），本次命令审计迭代为首个落地案例。
- **工程化文件**：补齐 `LICENSE`（MIT，此前 README 声明但仓库无文件，GitHub 识别不到许可证）、`CONTRIBUTING.md`、`SECURITY.md`（含威胁模型）、issue 模板（bug / feature，强制提醒脱敏）。
- **README 重写首屏**：badges、中英双语价值主张、英文 TL;DR、与「手动 SSH / 云控制台 / 官方 MCP」的对比表、9 个客户端的接入矩阵、目录导航；修正 `git clone <your-repo-url>` 占位符。

### 变更

- `server_exec` 新增可选参数 `force`（默认 `false`）。**注意：这是行为变更** —— 此前任意命令直接执行，现在高危命令需显式放行。
- `.gitignore` 增加 `scripts/`（私有一次性脚本，含个人域名，不入库）。

### 修复

- README「一键安装」段落的克隆地址为占位符 `<your-repo-url>`，照抄会失败。

### 已知限制

- 命令拦截是**基于模式的启发式**，不是沙箱：能被 `force: true` 绕过，也无法覆盖所有破坏性命令的变形。它是安全带，不是监狱。详见 [`SECURITY.md`](./.github/SECURITY.md) 的威胁模型。

---

## [1.1.0] - 2026-10-13

修复 ECS 单区域缺陷 + 5 个连带问题。起因是新增一台 cn-shenzhen 的 ECS 后 `cloud_list_instances` 完全列不出来。

### 修复
- **ECS 多区域支持（核心）**：ECS 客户端原是「单区域单例 + endpoint 绑死 `.env` 单区域」，SWAS 却是「按区域 Map + 遍历区域」。两者实现不对称，导致非 `.env` 区域的 ECS **请求从未发出**。现已改为与 SWAS 同构：按区域缓存 client + 并发遍历（`Promise.allSettled`，单区域失败不影响整体），命中区域会被缓存，后续调用只复查这几个区域。
- **区域来源改为「查询时已知的 region」**：`DescribeInstances` / SWAS `ListInstances` 的响应里**都没有 `regionId` 字段**，原先直接读导致渲染成 `undefined`。现在由查询函数把已知 region 传给映射函数。
- **SWAS 内存单位错**：原先按 `provider === "tencent"` 判断单位，把 SWAS 也算成 MB，4GB 机器一直显示为 `4MB`。改按 `product` 判断（`ecs` = MB，其余 = GB）。
- **`listServerNames()` 在 ESM 里用 `require()`**：`package.json` 是 `"type": "module"`，一旦调用必抛 `require is not defined`。此前是死代码侥幸未炸，改为静态 import。
- **`cwd` 参数命令注入面**：`ssh.ts` 把 `options.cwd` 直接拼进 shell 字符串且未转义，改用 `shellQuote()` 包裹。
- **SSH 输出无上限**：`stdout`/`stderr` 无限累加，`cat` 大文件或 `tail -f` 会撑爆 MCP 响应。改为 5MB 上限截断并附提示。
- **列表静默截断**：ECS/SWAS 均为 `pageSize=50` 且无 `pageNumber` 循环，超过 50 台会被静默截断。已补自动分页（上限 20 页 / 2000 台）。
- **请求无超时**：ECS/SWAS client 补 `connectTimeout: 10s` / `readTimeout: 15s`，避免某区域端点不可达时调用长时间挂起。
- **ECS 空结果文案误导**：原先固定拼 `区域 (.env 的 region) 没有实例。`，即使是多区域扫描也会这么说。改用实际命中区域集合，无命中时统一显示「所有区域均未找到实例」。

### 新增
- **`ALIBABA_CLOUD_REGIONS`**（可选，逗号分隔）：显式指定要扫描的阿里云区域，减少 API 调用、缩短耗时。不填时自动调 `DescribeRegions` 获取账号实际可用区域，再回退内置区域表。
- **动态区域发现**：替代此前硬编码的 14 区域常量（已过时，缺 `cn-zhangjiakou` 等），新区域可自动覆盖。

### 实测
`cn-shenzhen` 的 ECS `i-wz94i71b0qwww6bprg2jc`（2C/2048MB）现已能正常列出，区域与内存单位显示正确。

---

## [1.0.0] - 2026-08-22

首个正式版本（打 tag `1.0.0` + GitHub Release）。在既有「CloudOps MCP Server v1.0」基础上完成一轮体验优化：

### 新增
- **`cdn_task_status` 工具**：查询腾讯云 CDN 刷新任务进度（`done` 成功 / `process` 进行中 / `fail` 失败）。可按任务 ID 查询，也可返回最近记录；替代「刷新后盲等 60 秒再查 CDN」。
- **`deploy_project` 新增 `method="script"`**：`scriptCommand` 在 `projectPath` 下执行自定义部署脚本（如 `bash /tmp/deploy_backend.sh`），退出码非 0 判定失败，脚本执行超时 5 分钟。适配「备份→停服→换包→启服」这类现成脚本化流程。

### 优化
- **`server_exec` 超时体验**：默认 30s → **60s**（最大 10 分钟），zod 限幅校验；超时错误附带「可加大 timeout 重试」提示。
- **`cdn_refresh` 输入校验**：URL 须 `http(s)://` 开头；`type=path` 每个路径必须 `/` 结尾（历史坑：不带尾斜杠行为不符），校验失败返回明确错误。
- **工具计数动态化**：各 `register*Tools` 返回本模块工具数，`index.ts` 求和（当前 26 个），消除硬编码数字漂移。
- **共享提示抽取**：`notConfigured` 收敛到 `src/utils/msg.ts`，dnscdn/cos 复用。

### 文档
- README：工具清单更新（21→26）、新增 `cdn_task_status`/script 部署/server_exec 60s 说明、架构图、版本与文档导航。
- OPERATIONS：P6 补任务查询与 path 尾斜杠坑；新增 P8 自定义脚本部署；能力清单与待补清单同步。
- 新增本 CHANGELOG。
