# 更新记录

## [1.6.0] - 2026-12-22

### 新增

- **4 个 SSL 证书 / CDN 证书绑定工具**（工具总数 32 → 36）：
  - `ssl_list_certificates`：列出腾讯云 SSL 证书（ID / 域名 / SAN / 状态 / 有效期 / 剩余天数 / 别名），支持域名、SAN、别名、证书 ID 关键词过滤；已过期标 ❌、30 天内到期标 ⚠️。
  - `cdn_https_status`：查 CDN 域名 HTTPS 配置与证书绑定（开关、证书ID/证书名/过期时间/强制跳转），不传域名查全部；过期证书会标出。
  - `ssl_apply_free_certificate`：申请 TrustAsia C1 DV Free 免费证书（DNS_AUTO 自动验证并自动删验证记录，3 个月）；默认 `dryRun=true` 只预演，`dryRun=false` 才真正申请。
  - `cdn_bind_certificate`：把指定证书绑定到 CDN 域名 HTTPS 配置（`UpdateDomainConfig`，HTTPS 开关置 on）；默认 `dryRun=true` 只预演。
- 客户端：新增 `src/clients/ssl.ts`（`ssl.v20191205`）；`src/clients/cdn.ts` 增补 `describeDomainHttps` / `bindCertificate`。

### 背景

2026-12-22 线上 `www.example.com` 证书过期——该域走 CDN、绑的是 SSL 证书里那张 TrustAsia 免费证书（标了自动续费也未续），裸域走源站 Let's Encrypt 正常。处置靠临时脚本完成，遂将「查证书 → 查 CDN HTTPS → 申请 → 绑定」沉淀为 MCP 工具。

### 验证

- MCP stdio 冒烟：`initialize` → v1.6.0，`tools/list` = 36；`ssl_list_certificates(keyword=example)`、`cdn_https_status(domains=["www.example.com"])` 返回真实数据（证书 `<NEW_CERT_ID>`，有效期至 2027-03-22）；两个写工具默认 dryRun 返回预演、未发写请求。
- 申请与绑定真实写路径由 2026-12-22 当日同 API 实测验证（证书 `<NEW_CERT_ID>` 签发 + www/裸域绑定 + HTTPS 200）。

## [1.5.0] - 2026-12-03

### 新增

- **3 个凭据治理工具，把「换机/离职前的凭据清理」内化为 MCP 能力**（工具总数 29 → 32）：
  - `credential_audit`：只读盘点凭据暴露面——本机 `.env` 明文密钥（只报键名与长度）、`~/.ssh` 私钥、临时目录明文备份/历史测试沙箱、向导浏览器登录态；可选比对每台服务器 `authorized_keys` 与本机公钥指纹。附风险分级与清理顺序。
  - `server_revoke_key`：从服务器 `~/.ssh/authorized_keys` 幂等移除指定公钥（按完整公钥行或 SHA256 指纹），默认 `dryRun` 预演；执行前自动备份、执行后校验目标 0 残留且其它行原样；已不存在则 skipped；摘空时警告可能锁死。
  - `local_credentials_purge`：按固定白名单清理本机凭据（`env`/`ssh_keys`/`tmp_backups`/`wizard_profile`），不接受任意路径；默认 `dryRun`，真实执行需 `confirm:"PURGE"`；覆盖含 `.env` 副本的历史测试沙箱目录。
- 与 `09-用AI·AI增强开发/2-开发SOP/08-分支-云凭据清理与换机下线SOP.md` 配套：明确「作废凭据 > 删文件」的三步顺序（云侧作废 → 服务器摘公钥 → 本机清理）与「旧凭据实测被拒」的验证方法。

### 修复

- **凭据清理漏扫目录型残留**：临时目录中的历史测试沙箱（整仓复制，含真实 `.env`）此前不在任何白名单内。首次审计实测发现一个 176 MB 沙箱含 27 个带真实云密钥的文件。`tmp_backups` 现已覆盖 `cloudops-*` 目录与 `.cjs/.sh/.txt` 等测试脚本。

### 验证

- `credential_audit` 实跑：准确列出 4 个密钥字段、私钥、登录态、数据库配置；识别 Lighthouse 4 条公钥中 1 条本机匹配。
- `server_revoke_key` 实跑：一次性测试公钥追加 → dryRun 匹配 1 行 → 真实摘除 0 残留 → 其余 4 条完好 → 复跑 skipped；测试密钥与备份已清理。
- `local_credentials_purge` 实跑：dryRun 列出 92 项零删除；对临时残留真实删除（含 176 MB 沙箱目录）后复查为 0；`.env`/私钥/浏览器态未在验证中删除。
- `tools/list` = 32，版本 v1.5.0。

## [1.4.1] - 2026-12-03

### 新增

- **独立通用脚本 `scripts/provision.ts` 与 `scripts/deploy.ts`**（`npm run provision` / `npm run deploy`）：把「环境探测 → 幂等建库建用户」与「比对 HEAD → 拉取 → 构建 → 重启」固化成不依赖 Harness 也能跑的脚本。默认 `--plan` 只出计划不写，`--json` 给编排层读；每个动作有「已存在」判据，符合预期即跳过；「存在但状态不符」标 `needsDecision` 且退出码 2，须显式加 `--rotate-password` 之类开关才动；密码只从环境变量读。已在测试机实跑幂等矩阵（8 场景，见部署运维 SOP §2.4），并修复两个过程中暴露的真实缺陷：建库 SQL 库名反引号被远端 shell 当命令替换、git HEAD 探测正则漏匹配裸 hash。`.gitignore` 白名单放行这两个通用脚本（仍忽略其余私有脚本）。
- **3 个新 MCP 工具，把已验证的幂等判据下沉进 MCP 本身**（v1.4.1，工具总数 26 → 29）：
  - `server_scan`：只读探测服务器环境（OS/内存/磁盘/node/docker/mysql/现有库），部署建库前先看缺什么，纯只读。
  - `db_provision`：幂等建库建用户；库/账号已存在且密码匹配则跳过，用户已存在但密码不匹配则 `isError` 停下并提示显式 `rotatePassword:true`，绝不静默改密码。密码只从 `.env` 配置或 server 进程 `CLOUDOPS_DB_PASSWORD` 读，不进工具参数。
  - `upload_dir`：把本机目录整体上传服务器（SFTP、二进制安全），闭环「本机开发/编译完 → 上传 → `deploy_project` 上线」。默认排除 `.env`/`node_modules`/`.git`/`dist`，`exclude` 只能追加不能覆盖（敏感文件永不上传），拒绝相对路径与 `..` 逃逸。
  - `deploy_project` 增强：新增 `idempotent`（默认 true），git-pull 时本地 HEAD 已等于 `origin/<branch>` 即跳过拉取/构建/重启；远端分支不可读时明确报错，避免误 reset。
- **配置向导数据库计数修复（D25）**：`addDbRowToList()` 渲染数据库行后未更新 `db-count` 徽章，导致「明明有 1 条数据库却显示『数据库（可选） 0』」。改为在加行处统一调 `updateDbFromDOM()`，覆盖首屏回填/局部刷新/手动添加三条路径；浏览器实测已显示正确计数。

真实服务器联调（SSH → MySQL → 数据库工具）时暴露的 4 个缺陷。前 3 个都会让「明明通了却报失败 / 明明有数据却看不见」。

### 修复

- **链路自检把「通的」判成「超时」**：`probeSshServers()` 在 `ready` 之后执行 `echo`，但没有消费输出流。ssh2 的通道流在无读取方时保持 paused，`end`/`close` 永不触发 —— 表现就是「握手成功但 `exec` 一直不回调」，被外层 9s 定时器误判成「连接超时」。实测同一台机器系统 `ssh` 590ms 通、MCP `server_exec` 590ms 通，只有页面自检报失败。现改为消费 `data`/`stderr` 并用标记串校验命令**真的执行过**，同时把失败原因细分为「超时 / exec 失败 / stream 错误 / 已登录但无预期输出」。
- **`db_query` 的表头永远是 `COL`**：`buildMySqlArgs()` 用 `-s`（silent）想只去掉表头，但 `-s` 会连列名一起吞掉，即使去掉 `-N` 也拿不到列名。改为 `-B`（batch）按需配 `-N`，`db_query` 走 `-B` 不带 `-N`，结果表头显示真实列名；其他工具仍用 `-N` 保持纯数据行，解析逻辑不变。
- **写操作全部报语法错误（ERROR 1064）**：`maxRows` 的 `LIMIT` 被无条件追加到任何 SQL 上，`CREATE TABLE` / `INSERT` / `UPDATE` / `DELETE` 全变成非法语句，容易误判成「没有写权限」。现改为只对 `SELECT`/`WITH`/`SHOW`/`DESCRIBE`/`EXPLAIN` 追加。
- **`db_list_tables` 列错位**：无 `dbName` 时用的是 `SHOW TABLE STATUS`，其结果集是 `Name/Engine/Version/Row_format/Rows/...`，取 `r[1]`、`r[2]` 就把「引擎」「版本」显示成了「行数」「大小」。统一改走 `information_schema.TABLES` 取固定三列，默认库由 `DATABASES` 配置补上。
- **`file_list` 永远说「目录为空」**：`sshListFiles()` 解析 `ls -la --time-style=long-iso` 时要求字段数 `>= 9`，但该格式每行固定 8 个字段（权限/链接数/属主/属组/大小/日期/时间/名称），结果**所有不含空格的文件名都被丢弃**，只有名字带空格的才侥幸留下。改为 `>= 8`，并过滤掉 `ls -la` 固定输出的 `.` 与 `..`。
- **`server_info` 磁盘表重复列同一块盘**：采集命令固定查 `/` 和 `/data`，当 `/data` 只是根分区上的普通目录时，`df` 会返回两行、挂载点都是 `/`。渲染前按「文件系统 + 挂载点」去重。

### 验证

- 链路自检：测试机 `OK`（`config-status.linkReady` 由 `false` 变 `true`）；无凭据的两台仍准确报「缺少认证凭据」。
- 数据库：MySQL 8.0.46（仅监听 `127.0.0.1:3306`）；`db_query` 建表 / 插入 / 读回 / 空结果、`db_list_databases`、`db_list_tables` 六项全通过，表头为真实列名。
- MCP stdio 回归：`initialize` → v1.4.0、`tools/list` → 26 工具。

## [1.4.0] - 2026-12-02

配置向导在真实账号联调后补完「生命周期」：状态可见、超时可复活、数据不会被误删、离开设备能清干净，并做了跨设备可移植性回归。

### 新增

- **四种配置状态卡**：页面顶部按「未配置 / 已配置部分但中断 / 配置完 / 再配置另一个平台」显示徽章、已配平台遮蔽 ID、服务器台数、还缺什么、下一步能做什么。判定走新增的 `GET /api/config-status`（只读，密钥只回布尔与遮蔽值）。
- **介入点超时可复活**：等待上限由硬编码 10 分钟改为**默认 30 分钟且可配置**（`CLOUD_OPS_USER_ACTION_TIMEOUT_MS`）；超时**保留** `pendingAction` 并记 `lastTimeout`，`/api/continue` 触发幂等重新开始，前端常驻显示「重新开始这一步」。超时不自动代点、不触发云账号写操作。
- **清除本机数据**（公司设备 / 离职场景）：`npm run clean` 默认 dry-run 列清单，`--confirm` 才删、`--backup` 先备份、可重复执行；向导页面提供同款入口（`GET /api/cleanup-preview` / `POST /api/cleanup`，需 `confirm:true`）。只删白名单：`.env`、`MANUAL_STEPS.md`、`~/.cloud-ops-mcp/` 下的浏览器登录态与备份、系统临时目录 `cloudops-*` 文件、仓库 `*.log`。
- **服务器清单回填** `POST /api/servers-from-known`：用已获取的真实 ECS/SWAS 实例写 `SSH_SERVERS`，不重跑 RAM / AK 流程、不动已有密钥。
- **页面不显示密钥明文**（D13）：`GET /api/get-config` 改为只返回脱敏视图（ID 前 4 + `****` + 后 4、Secret 固定 `********`，SSH/数据库密码与私钥路径不下发）；四个密钥输入框改 `type="password"`，默认不预填任何值，只把「本机已保存 LTAI****KMXW，留空即保留」写进 placeholder，另配「显示」按钮供主动核对（8 秒自动收回）。自动配置刚拿到的新密钥只存在页面内存，保存时提交，渲染层始终没有明文。
- **页面局域自动刷新**（D14）：`GET /api/config-status` 新增 `revision`（`.env` 内容的 SHA-256 前 12 位，不含明文）；前端每 1.5s 比对，变化时**只局部更新**状态卡、平台徽章、掩码提示与「配置已自动同步」浮层 —— 不整页刷新，也不覆盖用户正在输入的字段。后台、命令行、另一入口改了 `.env`，页面自己就跟上了。
- **驱动自检独立 profile**：`npm run test:driver` 改用 `selftest-profile`，向导正在运行时也能自检，不再互相抢同一个 Chrome 登录态目录。
- **文档**：README 增「四种配置状态」「在其他设备上使用」「离开设备前清除本机数据」；OPERATIONS 增 P9；设计台账补 T-09 与本轮 `01~05` 迭代文档。

### 修复

- **D1（丢数据，高）**：已配置用户打开向导时，配置预览曾用空白对象把 AK 输入框覆盖成空，点保存就把 `.env` 里真实密钥删掉。现改为 `fill-if-empty` 回填 + 后端 `saveConfig()` 防误删护栏（表单留空且 `.env` 已有密钥时保留原值，响应回报 `preserved[]`）。语义变更：**表单留空 = 不改动**，删除配置统一走「清除本机数据」。
- **D5 / D6**：配置另一个平台不再清空已配平台的表单数据，进度面板与配置预览并存；自动结果不再覆盖用户手改过的值。
- **D2 / D3 / D4**：超时不再把流程打成不可恢复的 `error`；`startWizardPoll()` 改为常驻，超时卡片能正常显示。
- **D10（清除不彻底）**：`--backup` 生成的 `~/.cloud-ops-mcp/backup-*` 含**明文密钥副本**，原先不在清除白名单里 —— 执行完「离职前清除」仍留一份完整密钥。现已纳入白名单，并在命令行明确提示备份含明文、下次清除会一并带走。
- **D11（干净目录自检失败）**：自检与运行中的向导共用 `browser-profile`，Chrome 报「已在现有浏览器会话中打开」导致 `test:driver` 0/1 失败；已用独立 profile 修复，干净目录与原仓库均回归 4/4 通过。
- **D12（lock 不一致）**：`package-lock.json` 根版本仍为 `1.1.0`（`package.json` 已 1.4.0），且 root `dependencies` 残留 `"playwright-core": "*"`（实际已移到 `optionalDependencies`），会让不同设备装到不同版本。已用 `npm install --package-lock-only` 同步（diff 25 行）。
- **文档更正**：README 曾把向导后端写成「Express」，实际自 v1.2.0 起就是 Node 原生 `http` 服务（只监听 127.0.0.1）；已按代码更正。`.env` 权限说明不再写死 `chmod 600` —— Windows / WSL 实测为 `644`，按平台权限模型如实描述。
- **D13 配套护栏**：只改接口不改前端会引发更严重的问题 —— 掩码被回填进输入框，用户一点保存就把 `LTAI****KMXW` 当真密钥写回 `.env`。因此同时加了「输入框永不预填」+「后端 `isMaskedValue()` 拒绝掩码写回」+「SSH/数据库密码留空按 name+host 取回原值」三道闸；`/api/generate-config` 同样加护栏。日志也不再打印密钥前 8 位。
- **D15（长跑被打挂，中）**：`saveConfig()` / `generateConfig()` 用 `readBody(req).then(...)` 却**没有 `.catch`**，`catch` 里又无条件 `res.writeHead(500)`。页面刷新/关标签会把正在上传的 POST 变成空 body → `JSON 解析失败` 的拒绝无人接管 → Node 22 默认直接退出，用户看到的是「向导页面突然连不上」，且没有任何提示（实测长跑 7h14m 的实例就是这样退出的）。现改为：`readBody()` 补 `aborted` 收尾、超大 body 先回 413 再断连；新增 `failRequest()` 统一收尾（写响应前判 `headersSent`，`catch` 内绝不再抛）；两条 `.then` 链补 `.catch`；另加进程兜底（`unhandledRejection` / `uncaughtException` 只记录、不退出 —— 状态都在 `.env` 与磁盘，进程活着比静默死掉安全）。
- **D15b（日志淹没线索，低）**：`wizard-state` 1s + `config-status` 1.5s 的常驻轮询让 7 小时产出约 9 万行日志，D15 的关键线索差点被埋。轮询接口改为 30s 内只打一行并附省略计数；需要逐次排查时开 `CLOUD_OPS_VERBOSE_LOG=1`。向导端口也支持 `CLOUD_OPS_WIZARD_PORT` 覆盖（默认 3456），可起第二个实例做回归而不抢正在服务的页面。

### 验证

- 四种状态真实浏览器截图 + DOM 断言 **4/4 通过**；D1 端到端回归：AK 24 / SK 30 前后不变，响应 `preserved:["aliyun"]`。
- 干净目录 `npm ci` 两次均 exit 0（295 包）、关键依赖 7/7 存在；`npm run test:driver` 干净目录与原仓库均 4/4；MCP stdio `initialize` 返回 **v1.4.0**、`tools/list` **26 工具**（原仓库与干净目录各一次）。
- `npm run clean` 在隔离假仓库完成 dry-run / 真删 / 可重复执行 / 备份回收 **3/3**；真机只跑 dry-run（36 项），**未执行 `--confirm`**。
- 页面凭据安全（D13）：`/api/get-config` 返回值与 `.env` 明文逐字段比对 **零命中**；掩码写回 / 留空保留 / 真实新值写入 / 备份恢复 **6/6**；真实 Chrome 点验 **11/11**（密钥框 value 全空、全部 `password`、DOM 无真实 AK/SK、同步后不整页刷新、正在输入的框未被覆盖）。四状态 UI 回归 **4/4**，未退化。
- 真实密钥全程未受影响：测试用的临时假值已从备份恢复并复核 AK 24 / SK 30。
- 坏请求不杀进程（D15）：空 body / 坏 JSON（3 个接口）/ 1.2 MB body / 中途断开 **6 类请求 6 项通过**（400·400·400·500·413·不崩），事后 `GET /api/config-status` 仍 200；正常保存路径不回归，`.env` 测试后按备份还原、SHA256 逐字节一致。

### 验证（续：11:02 腾讯云闭环）

- **A6 腾讯云已闭环**：账号里现成的 `MCPUser` 子用户（编程访问、备注「给MCP连接器操作云的」、关联只读 + 资源全权限策略），助手只导航 + 点掉告知弹窗 + 点「新建密钥」到验证框；**用户本人微信扫码验证、本人点创建、本人复制密钥**并粘进向导保存。助手全程未读密钥、未截图密钥弹窗。`/api/config-status` → `complete / missing:[]`，腾讯云 ID 36 位、Key 32 位、无掩码残留，阿里云 24/30 未受影响。
- MCP stdio `initialize` → v1.4.0、`tools/list` → 26 工具；只读调用 `cloud_list_instances {provider:"tencent"}` → `isError:false`、鉴权通过。**更正（11:35）**：当时验证脚本只匹配关键词就误记「没有实例」，实际工具返回了账号里 1 台 Lighthouse（`lhins-example` / `203.0.113.20`）。CVM 确实没有实例，Lighthouse 有。

### 验证（续：11:2x 介入点自动判定）

- 自动判定状态机 **12/12**（临时 `.env` 假值 + stub 浏览器，不碰真实密钥）：配置源自动推进、浏览器断言 `requireSeen` 不误判、confirm 闸不自动、断言异常不崩、超时后判定器仍观察且完成后置 `restartRequested`。
- 真实实例回归：`config-status` 仍 `complete`、`revision` 未变；MCP v1.4.0 / 26 工具；`auto-config-tencent` 幂等预检返回 `alreadyConfigured` 且 `secretKey:""`，**未重复创建云资源**。

### 新增（续：介入点自动判定，R10~R13）

- **验证/保存完成自动推进**：`pauseForUser()` 新增 `autoCheck` —— 验证这一步用浏览器只读断言判「验证框出现又消失」，密钥保存这一步用服务端只读判定判「本机 `.env` 目标平台已有 ID+Secret」。判的是**结果**不是过程；两条路径都只回布尔，绝不读验证码值、绝不读密钥明文、绝不点按钮。用户不必回来点「已完成」。
- **挂后台半天一天仍能自动接上**：超时后判定器**不销毁**、继续在后台观察；用户一做完就置 `restartRequested`，前端轮询检测到边沿自动幂等重启（已有密钥/子用户复用，不重复创建）。判定失败/超时仍保留手动「我已完成，继续」兜底。
- **不可逆写操作永不自动**：`type:'confirm'` 的介入点明确不接受 `autoCheck`，只能由人点确认。
- **可测试性修复**：`server.cjs` 中 `.env` 路径原本写死在 5 处、判定器读的 `readConfig()` 走的是另一份 —— 现统一到 `ENV_PATH` 常量。
- **附带修复**：判定器 interval 曾因 timer 引用写错而泄漏（resolve 后仍反复触发），已修。

### 验证（续：11:43 MVP 边界与链路自检）

- 自动发现 `POST /api/discover-servers` 实测查到 1 台 Lighthouse（`lhins-example` / `203.0.113.20` / ubuntu 推断），CVM 无实例；`POST /api/autofill-servers` 幂等（added=0，未重复写盘，revision 未变）；`POST /api/ssh-probe` 对两台均准确报「缺少认证凭据」。
- `config-status` 新增 `linkReady:false` 与 `servers.ready/details`（两台 `hasCredential:false`）；MCP v1.4.0 / 26 工具回归通过。

### 新增（续：MVP 边界，R14）

- **链路自检**：`config-status` 分层为「配置齐全（complete）」与「链路就绪（linkReady）」——后者要求至少一台服务器有本机存在的私钥文件或密码。新增 `POST /api/ssh-probe`（只读 echo，不接收/回传凭据），状态卡提供「链路自检」按钮。不再把 `complete` 误读成「SSH 能访问」。
- **云主机自动发现 + 参数自动补全**：`POST /api/discover-servers` 直查腾讯云 SDK（CVM + Lighthouse），修掉浏览器抓取漏掉 Lighthouse 的缺陷；`POST /api/autofill-servers` 按 host 合并进 `SSH_SERVERS`，保留已有条目的凭据，自动推断 IP/用户名（Ubuntu→ubuntu）/端口，**绝不生成或填充私钥/密码**。
- **MVP 边界文档**：`08-MVP边界与全自动接手.md` —— 人工只给不可代劳的钥匙（扫码/验证码/私钥本体/SecretKey），其余参数由大模型探测推断，之后开发→部署→上线→运维全自动。

### 修复（续：11:43 页面交互缺陷 D17/D18）

- **D17 SSH 服务器行说不清「怎么保存」**：三个字段（私钥路径/登录密码/密钥口令）原本全部常显，选「密钥」也显示登录密码；行内没有任何「改完要保存」的提示；空凭据还显示成「已保存」。现改为按认证方式只显示相关字段（密码模式密码框占满整行），每行加状态徽章（已保存/未保存/缺凭据）+「填完点底部「保存配置」生效」的说明，并用 `config-status.hasCredential` 判定是否缺凭据。布局改 grid 固定列宽，修掉首版 flex 导致端口/认证换行、私钥路径被截断的问题。
- **D18 已配置的平台卡片「点了没反应」**：卡片显示「已配置」但样式与未配置时一致，点击后后端幂等预检直接返回 `alreadyConfigured`，前端只写一行日志，用户以为按钮坏了。现在已配置卡片降级为虚线次要样式、描述改为「点击可重新获取（会先确认，默认复用现有密钥）」，点击先弹确认框讲清三条后果（默认复用不重建 / 只有手动确认才覆盖 / 中途取消不影响），取消后明确提示「保持现状未改动」。

### 已知限制

- **腾讯云 CAM 新版控制台自动化仍未实现**：自动流程仍按设计 best-effort 降级手动；本次闭环走的是「现成子用户 + 本人验证建密钥」的手动路径，不声称自动化已修好。
- **30 分钟超时未实机等待**：超时逻辑经代码走查 + 状态接口验证，未真等 30 分钟。
- **真机 `--confirm` 未执行**：本机 `.env` 与登录态仍需保留；删除验证在隔离假仓库完成。
- **macOS / Linux 未实机**：浏览器路径探测已覆盖三平台，但只在 Windows 验证。

## [1.3.0] - 2026-12-01

配置向导在真实阿里云账号上完成首次全链路联调，按新版 RAM 控制台重写自动配置，并加入「可视 + 提示 + 安全承诺」的人工介入点。

### 新增

- **人工介入点协议**：不可逆写操作（创建子用户）与平台强制的短信 / MFA 验证码会暂停流程，向导页面显示实时浏览器画面、醒目提示、安全说明与「继续 / 取消」按钮。验证码由用户直接在本机浏览器输入，向导不读取、不缓存、不上传；验证码输入期间画面自动停止刷新。
- **实时画面** `/api/live-screenshot`：截图只在内存中转给本机页面，不落盘、不缓存、不进日志。
- **真实鼠标点击与键盘输入**：驱动新增 `click` / `fill`（`isTrusted` 事件），替代此前「注入 JS 改 value」的盲操作。
- **安全与隐私承诺**（README 新增章节 + 向导常驻说明条）：不上传敏感数据、凭据只落本机 `.env`、不创建主账号 AK、不可逆操作先问人。

### 修复

- **安全加固**：向导服务从 `0.0.0.0` 改为**只监听 127.0.0.1**；删除 `Access-Control-Allow-Origin: *`；新增 `Host` 校验（防 DNS rebinding）、请求体 1 MiB 上限、明确拒绝 OPTIONS 预检。此前局域网内任何机器都能访问这个能读 `.env` 的接口。
- **按新版阿里云 RAM 控制台重写自动配置**：`/users/create` 独立页、`<a class="next-btn-primary">创建用户`、真实 `fill` 登录名称、勾选「使用永久 AccessKey 访问」+「我确认必须创建 AccessKey」；删掉针对旧 `/users` 列表页已失效的三步模型。
- **不再访问主账号 AK 页**：旧逻辑检测到「不建议使用云账号 AccessKey」弹窗后绕开它去建子用户，弹窗是模态的、每次都重新弹，导致后续 DOM 读取全在遮挡下进行，连续误判并生成 `MANUAL_STEPS.md`。
- **加载判据**：不再用 `body.innerText.length > 200` 判断页面就绪（顶部全局导航菜单光它就有数千字）。
- **前端轮询常驻**：`init()` 也启动介入点轮询，页面刷新或从「重新获取密钥」入口触发流程时不会漏掉提示。

### 已知限制

- 腾讯云 CAM 自动化仍按旧控制台结构实现，尚未在新版控制台实机验证；改版时自动降级为手动填写。
- 新版控制台可能把密钥放在「下载 CSV」里而非页面上；若自动读不到，向导会给出 `save` 介入点提示用户保存到本机。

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
