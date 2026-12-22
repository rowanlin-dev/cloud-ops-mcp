# cloud-ops-mcp 设计文档索引

> 规则：开发前的「计划」→ `docs/designs/`；开发中的「实际」→ 代码 + `features/`。
> 找不到迭代目录对应哪个功能？看 **[迭代目录索引（中文对照）](./feature-designs/README.md)** —— 每个目录里也有 `README.md` 用中文说明。
> 本文件是「还剩什么没做」的唯一真相源。

## 任务台账

| 编号 | 主题 | 类型 | 状态 | 完成日期 | 迭代目录 |
|------|------|------|------|----------|----------|
| T-01 | server_exec 危险命令拦截 + 审计日志 | feat | ✅ 完成 | 2026-12-01 | [20261201-feat-cmd-audit](./feature-designs/20261201-feat-cmd-audit/) |
| T-02 | GitHub 仓库对外呈现优化（SEO / 可读性 / 社区健康） | feat | ✅ 完成 | 2026-12-01 | [20261201-feat-github-seo](./feature-designs/20261201-feat-github-seo/) |
| T-03 | 动态 OpenAPI 工具（借鉴阿里云官方 alibaba-cloud-ops-mcp-server） | feat | 🔍 评审中 | — | [20261201-feat-dynamic-openapi](./feature-designs/20261201-feat-dynamic-openapi/) |
| T-04 | CloudMonitor / 云监控指标工具（CPU/内存/磁盘，补 server_info 之外的时序数据） | feat | ⏳ 待办 | — | — |
| T-05 | 审计日志查询工具（`audit_list` / `audit_tail`，目前只能上服务器 tail 文件） | feat | ⏳ 待办 | — | — |
| T-06 | GitHub Pages 项目官网（含截图与在线文档） | feat | ⏳ 待办 | — | — |
| T-07 | 配置向导浏览器驱动可插拔化（去除 Kimi WebBridge 强依赖） | feat | ✅ 完成 | 2026-12-01 | [20261201-feat-browser-driver](./feature-designs/20261201-feat-browser-driver/) |
| T-08 | 真实云控制台全链路：新版 RAM 引导流程 + 可视人工介入点 + 安全加固（阿里云、腾讯云均闭环；腾讯云由本人验证建密钥，MCP 工具实测鉴权通过） | feat | ✅ 完成 | 2026-12-02 | [20261201-feat-ram-guided](./feature-designs/20261201-feat-ram-guided/) |
| T-09 | 配置向导生命周期与跨设备可移植性：四状态、超时可复活、防误删、清除本机数据（v1.4.0） | feat | ✅ 完成 | 2026-12-02 | [20261202-feat-wizard-lifecycle](./feature-designs/20261202-feat-wizard-lifecycle/) |
| T-10 | 幂等判据下沉 MCP 工具 + 本机开发→上传→部署上线闭环（v1.4.1） | feat | ✅ 完成 | 2026-12-03 | [20261203-feat-idempotent-deploy](./feature-designs/20261203-feat-idempotent-deploy/) |
| T-11 | 云凭据治理：暴露面审计、服务器公钥摘除、本机白名单清理（v1.5.0） | feat | ✅ 完成 | 2026-12-03 | [20261203-feat-credential-governance](./feature-designs/20261203-feat-credential-governance/) |
| T-12 | SSL 证书管理与 CDN 证书绑定工具（v1.6.0） | feat | ✅ 完成 | 2026-12-22 | [20261222-feat-ssl-cert](./feature-designs/20261222-feat-ssl-cert/) |

状态图例：✅ 完成 / 🔄 进行中 / ⏳ 待办 / 🔍 评审中 / ⛔ 阻塞

## 迭代档案

| 迭代目录 | 一句话结论 |
|---------|-----------|
| 20261201-feat-cmd-audit | `server_exec` 从「裸执行」变为「模式评估 → 拦截/放行 → JSONL 审计」，自检 23 用例全过。已知限制：启发式，非沙箱，可被 `force:true` 绕过（已在 SECURITY.md 威胁模型中声明）。 |
| 20261201-feat-github-seo | 补齐 LICENSE（GitHub 原先识别不到许可证）、20 个 topics 清单、双语 description、README 首屏重构（9 badges + 英文 TL;DR + 对比表 + 9 客户端矩阵 + TOC + 真实会话示例）、`.github/` 4 个社区文件、v1.1.1 tag。收尾：topics 经 REST API 补齐至 20 个、description 对齐定稿版（264 字符），10 项验收全过。 |
| 20261201-feat-browser-driver | 向导对浏览器的调用收敛成 `BrowserDriver` 契约（4 个动作），新增 Playwright / CDP 两个自带驱动，WebBridge 降为 legacy 适配器；**删除 `npm run config` 自动执行远程安装脚本的分支**。自检 playwright 4/4（有头+无头）、cdp 4/4、MCP 26 工具回归通过。已知限制：真实云控制台 DOM 提取未验证，需有账号的维护者手动跑一次。 |
| 20261201-feat-ram-guided | 首次真实账号联调：截图点验查清新版 RAM `/users/create` 结构（旧三步模型作废），补真实 `click`/`fill`、三个可视人工介入点（确认/验证码/保存密钥）、README 安全与隐私承诺；**修掉向导服务监听 `0.0.0.0` + 通配 CORS 的预存漏洞**并加 Host 校验。21 项实测全过，停在 `mfa` 介入点待需求方完成验证。后续 AK/SK 已落本机 `.env`（`LTAI****KMXW`），阿里云链路闭环。 |
| 20261202-feat-wizard-lifecycle | v1.4.0：四状态状态卡、超时默认 30 分钟且可复活、`save-config` 防误删护栏、服务器清单回填、清除本机数据（dry-run/备份/确认/可重复）、驱动自检独立 profile、lock 版本同步。**增量（`06`）**：页面凭据不落地（`/api/get-config` 只回脱敏视图、输入框恒空且 `type=password`、后端拒绝掩码写回、SSH/DB 密码留空即保留）+ 局域自动刷新（`config-status.revision` + 局部重绘 + 不打断输入）。四状态点验 4/4、D1 回归通过、干净目录 `npm ci` + `test:driver` 4/4 + MCP v1.4.0/26 工具通过；D13/D14 实测 6/6 + 11/11 + 四状态 4/4 未退化。**D15**：长跑 7h14m 的实例被一次被打断的 POST 打挂（`readBody().then()` 无 `.catch`，Node 22 下未接管拒绝即退出），已补 `aborted` 收尾 / `failRequest()` / 两条 `.catch` / 进程兜底 / 轮询日志 30s 去重 / `CLOUD_OPS_WIZARD_PORT`，六类坏请求回归 6/6、正常保存 `.env` 逐字节还原。**腾讯云已扫码但自动流程按设计降级手动**（A6 未闭环），需求方明确「待走完流程验证可行以及补充已验证事实后再说提交」，故**本轮未提交、未推送**。 |

| 20261203-feat-idempotent-deploy | v1.4.1：需求方澄清「脚本」= MCP 可用的高准确度工具（非脱离 MCP），纠正上一轮口径偏差。新增 `server_scan`（只读探测）、`db_provision`（幂等建库建用户，密码不符停等、显式 rotate 才改、密码不进参数）、`upload_dir`（本机目录 SFTP 整体上传，.env 默认排除且 exclude 只追加），`deploy_project` 加 `idempotent`（HEAD 已最新整段跳过、远端分支不可读报错而非误 reset）；新增独立脚本 `scripts/provision.ts`/`scripts/deploy.ts`；修配置向导计数徽章恒 0 bug（浏览器实测显示①）。实测：db_provision 四分支、deploy 幂等闭环、server_scan 只读、upload_dir 上传与安全排除全通过；MCP tools/list=29、version=1.4.1。过程中修 5 个真实缺陷（反引号命令替换/HEAD 正则/分支误判/sftpMkdirP 错误码/exclude 覆盖默认）。两次提交推送完毕（006296c/f7e65c6）。测试机 `tencent-test-20261202` 已销毁（三重校验 + 需方确认 + 只读复核），长期轻量服务器保留。 |
| 20261203-feat-credential-governance | v1.5.0：把「换机/离职前的凭据收回」内化为 MCP 能力。新增 `credential_audit`（只读审计本机密钥/私钥/临时备份/浏览器登录态 + 服务器公钥指纹匹配）、`server_revoke_key`（按指纹幂等摘除 authorized_keys 公钥，默认 dryRun、自动备份、执行后校验）、`local_credentials_purge`（固定白名单清理，dryRun + `confirm:"PURGE"` 二次确认）。实测首次审计即发现临时目录 176 MB 历史测试沙箱含 27 个带真实密钥的文件，补齐目录型残留覆盖。实测：审计准确、测试公钥真实摘除并幂等复跑、92 项预演零删除、临时残留真实清理后复查为 0；tools/list=32。配套 SOP `08-分支-云凭据清理与换机下线SOP.md`，接入 00 索引与 01 主线 S7 收尾。 |
| 20261222-feat-ssl-cert | v1.6.0：新增 4 个 SSL/CDN 证书工具（工具数 32→36）：`ssl_list_certificates`（证书列表+过期标记）、`cdn_https_status`（CDN HTTPS 绑定状态）、`ssl_apply_free_certificate`（TrustAsia DV Free，DNS_AUTO，默认 dryRun）、`cdn_bind_certificate`（绑定证书到 CDN 域名，默认 dryRun）。起因：2026-12-22 www.example.com 的 CDN 证书过期（自动续费未生效），裸域走源站 Let's Encrypt 正常；临时脚本沉淀为正式工具。实测 tools/list=36、只读工具返回真实证书、写工具默认 dryRun 无副作用。 |

## 待办优先级建议

1. **T-08 已闭环**（✅ 2026-12-02 11:02）：阿里云 AK/SK 已落 `.env`；腾讯云用现成 `MCPUser` 子用户，**由需求方本人扫码验证 + 本人复制密钥**写入，`config-status:complete`，MCP `cloud_list_instances{provider:tencent}` 只读调用鉴权通过。**更正（11:35）**：账号 CVM 无实例，但有 1 台 Lighthouse（`lhins-example`），此前验证脚本误判为「无实例」，已在 `05` §7.5 更正。见 `20261202-feat-wizard-lifecycle/05-测试报告.md` §7.1b。剩余动作仅「按铁律 4 确认后提交推送」。
2. **T-09 已完成**（✅ 2026-12-02）：四状态点验 4/4、D1 防误删回归通过、干净目录 `npm ci` / `test:driver` / MCP v1.4.0 回归通过、清除脚本隔离验证 3/3；文档 `01~05` 与 README / OPERATIONS / CHANGELOG 已同步。
3. **T-09 增量：页面安全与局域刷新**（✅ 2026-12-02 10:2x）：D13 页面明文显示、D14 不自动刷新，均已修并实测（接口零泄露、掩码/留空/写入/恢复 6/6、真实 Chrome 11/11、四状态 4/4 未退化）。文档补 `06-页面凭据安全与局域刷新.md`，`01`/`04`/`05`/CHANGELOG/README 同步。**按需求方指令「待走完流程验证可行以及补充已验证事实后再说提交」，本轮未提交、未推送。**
4. **T-09 增量：坏请求不杀进程**（✅ 2026-12-02 10:3x）：D15。长跑实例退出后翻 stderr 发现 `readBody().then()` 缺 `.catch`、`catch` 内无条件 `writeHead` 两条会静默杀进程的路径；已修并回归 6/6（4xx/413 正确、进程存活、正常保存不回归、`.env` 逐字节还原），日志轮询 30s 去重。**说明**：长跑实例那次退出是否由该路径触发无法确证（同时有重启动作），故只把「代码路径确实会杀进程」写成结论（隔离复现已复现 exit 1），不把推测写成事实。
5. **T-09 增量：介入点自动判定与长时间挂起**（✅ 2026-12-02 11:2x）：R10~R13。`pauseForUser()` 新增 `autoCheck`（浏览器只读断言 + 服务端 `.env` 只读判定），验证/保存完成自动推进；超时不销毁判定器，挂后台一天回来一做完就置 `restartRequested` 自动幂等重启；`confirm` 闸永不自动。状态机 12/12、真机 `complete` 未变、幂等预检不重建。**未实机触发真实扫码验证、未真等一天**（见 `07` §4）。文档补 `07-介入点自动判定与长时间挂起.md`。
6. **T-09 增量：MVP 边界与链路自检**（✅ 2026-12-02 11:43）：R14。`config-status` 加 `linkReady`/`servers.ready` 区分配置齐全与链路可用；`POST /api/ssh-probe` 只读 echo 实测；`POST /api/discover-servers`（直查腾讯云 SDK，修掉浏览器抓取漏 Lighthouse）+ `/api/autofill-servers`（自动推断 IP/用户名/端口，不生成凭据）。实测查到 1 台 Lighthouse `203.0.113.20`、两台服务器 `hasCredential:false`、`linkReady:false`、autofill 幂等。文档 `08-MVP边界与全自动接手.md`。**唯一硬缺口是私钥/密码（安全边界，须用户本机提供）**。
7. **T-09 增量：页面交互缺陷 D17/D18**（✅ 2026-12-02 14:1x）：需求方贴图指出「SSH 行没提示怎么保存」「已配置还能点、点完没反应」。已修：字段按认证方式显隐、每行加「未保存/缺凭据/已保存」徽章+保存提示、grid 布局修错位；已配置卡片降级为次要样式+点击确认框讲清后果。真实 Chrome 实测：六字段同行、私钥框 494px、密码模式 660px、缺凭据徽章正确、确认框内容正确、取消无副作用。见 `05` §15。
3. **T-03 动态 OpenAPI**（🔍 评审中）：设计已出（`01`/`02`），等待拍板两件事 —— ① v1 是否只做阿里云（腾讯云无公开元数据接口，实测确认）；② 写操作闸的口径（默认要 `confirm`，是否再加白名单）。评审通过后按 `02` §8 的五步实施。
4. **T-05 审计查询**：成本最低、闭环最完整 —— T-01 只写入不读回，AI 无法自查历史命令。
8. **T-10 已完成**（✅ 2026-12-03）：判据下沉 MCP 工具（26→29，v1.4.1）+ 本机上线闭环 + 独立脚本 + 计数 bug。实测 db_provision 四分支、deploy 幂等闭环、server_scan、upload_dir 全通过；MCP tools/list=29。两次提交推送（006296c/f7e65c6）+ 本轮设计台账归档。测试机已销毁，长期轻量服务器保留。
9. **T-11 已完成**（✅ 2026-12-03）：凭据治理三工具（29→32，v1.5.0）：审计、服务器公钥摘除、本机白名单清理。实测首次审计发现 176 MB 含密钥沙箱并清除；测试公钥真实摘除后幂等复跑 skipped；92 项预演零删除；tools/list=32。配套 SOP `08-分支-云凭据清理与换机下线SOP.md`。**提交推送待需方确认**（按铁律 4）。
