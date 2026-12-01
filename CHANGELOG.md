# 更新记录

## [1.2.0] - 2026-12-01

配置向导去掉对 Kimi WebBridge 的强依赖。核心变化：`npm run config` **不再下载并执行任何远程安装脚本**，改由自带的浏览器驱动完成自动获取。

### 新增

- **`BrowserDriver` 驱动契约**（`src/config-wizard/browser/`）：把向导对浏览器的调用收敛成 4 个动作 —— `list_tabs` / `navigate` / `evaluate` / `snapshot`，业务层只认 action 字符串，换驱动零改动。
- **内置 Playwright 驱动**：用 `playwright-core` + 系统已装 Chrome/Edge 启动**持久化 profile**（`~/.cloud-ops-mcp/browser-profile`），首次扫码后登录态常驻。不下载浏览器二进制。
- **CDP 直连驱动**（零依赖）：接管已在 `127.0.0.1:9222` 开启调试端口的 Chrome，用 Node 内置 `WebSocket` 直接发 CDP 指令。
- **驱动自检** `npm run test:driver`：在不接触云控制台的前提下验证导航 / 执行 JS / 快照 / 标签页枚举，支持 `--headless` 与 `CLOUD_OPS_BROWSER=playwright|cdp|webbridge|none`。

### 变更

- **`npm run config` 不再自动安装 Kimi WebBridge**。此前检测不到守护进程时会执行 `irm https://cdn.kimi.com/webbridge/install.ps1 | iex`（Windows）/ `curl -fsSL ... | bash`（macOS/Linux）。**这是一个开源连接器不应有的信任成本，已彻底移除。**
- 驱动选择策略 `auto`：`webbridge`（守护进程已在监听，老用户零迁移）→ `playwright` → `cdp` → 降级手动填写。可用 `CLOUD_OPS_BROWSER` 强制指定。
- 向导接口改名：`/api/daemon-status` → `/api/browser-status`，`/api/start-webbridge` → `/api/prepare-browser`。
- 向导界面状态条文案不再提 Kimi WebBridge；自动获取不可用时**自动展开手动填写表单**（此前该表单只在自动配置流程结束后才出现，界面上实际是空的）。
- WebBridge 驱动保留为 legacy 适配器，仅在守护进程已在运行时启用，行为与升级前一致。
- `playwright-core` 加入 `optionalDependencies`：安装失败不影响连接器本体，只是自动获取功能降级。

### 修复

- 状态条说「下方可直接手动填写」但表单默认隐藏、下方为空白的问题。
- **`package-lock.json` 不完整**：原 lock 仅记录 262 个包，连 `dependencies` 里的 `cos-nodejs-sdk-v5`（`^2.14.0`）都未收录，导致新克隆的机器 `npm ci` 后 `cos_*` 四个工具不可用。现已补齐至 324 个包。

### 已知限制

- 真实云控制台的全链路（扫码 → 读实例 → 建 RAM/CAM 子用户 → 取 AK）**未在本次验证**，需要云账号。现有 40+ 段 DOM 提取脚本的选择器在 Playwright 下理论上等价，但 `waitForPageLoad` 依赖的快照文本长度量级与 WebBridge 的无障碍树不同，可能导致加载判定偏保守。
- 仅 Windows 验证通过；macOS/Linux 的浏览器路径探测已写好但未实测。
- 自动获取仍可能被云控制台的自动化特征检测拦截。挂真实浏览器的两条路（`webbridge` / `cdp`）是缓解手段。

---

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
