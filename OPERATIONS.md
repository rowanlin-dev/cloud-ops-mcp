# 腾讯云运维操作经验与标准作业手册（cloud-ops-mcp）

> 本文档沉淀真实运维中踩过的坑与标准作业步骤（playbook）。连接器对「有公开 API 的能力」优先自动化；
> 对「没有干净 API 的控制台操作」要么走自带浏览器驱动层（playwright / cdp / legacy webbridge），要么在此给出「目标 + 流程」由人手动执行。

---

## 一、连接器定位与能力边界

根据连接器 owner 定义，cloud-ops-mcp 的职责为四点：

1. **操作阿里云/腾讯云公开 API** —— 凡是有干净 API 的（密钥配置、CDN 刷新、实例查询、DNS 解析等），优先用工具自动化。
2. **通过 SSH 连接云服务器执行命令** —— 使用 `server_add` 注册、`server_exec` 远程执行。
3. **（可选）驱动浏览器完成无 API 的控制台操作** —— 由自带驱动层执行（`playwright` / `cdp` / legacy `webbridge`），用于扫码登录、读取 AK/SK、部分 CDN 高级配置。
4. **用户手动操作时必须给「目标 + 流程」说明** —— 缺 API 能力的，由连接器产出标准步骤，由人去控制台点。

**边界判断**：有 API 的自动（获取密钥、远程执行、缓存刷新）；无 API 的要么走浏览器驱动层，要么降级为人工控制台 playbook。

---

## 二、本次操作经验复盘

将 PersonalSite 后端从阿里云 ECS 迁到腾讯云轻量（Lighthouse，IP `<LIGHTHOUSE_PUBLIC_IP>`，Ubuntu 24.04，登录用户 `<SSH_USER>`，非 root）。踩坑记录：

- **A 密钥**：在「访问管理 → API 密钥管理」创建 SecretId/SecretKey，仅显示一次，**必须立即保存**。COS 有独立 AK/SK，但同账号也填进了 `.env`。
- **B SSH 公钥（最大坑）**：
  - 失败 1：`ssh <SSH_USER>@host "mkdir -p /root/.ssh && cat >> ..."` → `Permission denied`（<SSH_USER> 写不了 `/root`）。应写 `/home/<SSH_USER>/.ssh/`。
  - 失败 2：`sudo -S bash -c 'echo <SSH_USER> ALL=(ALL) NOPASSWD: ...'` 报 `syntax error near unexpected token '('` —— 外层单引号被本地 shell 吃掉后，`(ALL)` 被裸传给 bash 当成子 shell。**正确姿势用 `sudo tee -a`**。
  - 本地是 **Windows cmd**，私钥路径必须写 `/C:/Users/<LOCAL_USER>/.ssh/id_ed25519_nopass`（不是 `~`、不是 `/c/`、不是 Git Bash 的 `/c/`）。
  - 登录用户是 `<SSH_USER>`，不是 `root`。
- **C NOPASSWD sudo**：非交互 SSH 无法「输密码式 sudo」，必须预先授权才能 `sudo bash -c` 装包起服务。
- **D 远程执行**：`sudo cmd > file` 的重定向由非 sudo shell 执行会 Permission denied，必须 `echo x | sudo tee file`。
- **E CDN**：基础版无分路径回源/规则引擎，只能改主源站；且**必须删掉高级回源里那条空地址规则**，否则图片/CSS 全 502。
- **F 浏览器驱动层**：`playwright`（内置，默认）/ `cdp`（接管已开调试端口的 Chrome）/ `webbridge`（legacy）。无 API 操作的首选兜底方案，可用 `CLOUD_OPS_BROWSER` 指定。
- **G 向导进程被打挂（D15）**：向导是长时间常驻的本地进程。曾经 `saveConfig`/`generateConfig` 的 `readBody().then()` 没接 `.catch`，页面一刷新（POST 变成空 body）就让 Node 22 静默退出。现所有请求回包都经 `failRequest()`（写前判 `headersSent`），并加了进程兜底；排查时可开 `CLOUD_OPS_VERBOSE_LOG=1` 看逐次轮询日志，用 `CLOUD_OPS_WIZARD_PORT=3457` 起第二个实例做回归而不影响正在用的 3456。

---

- **H 等待人工操作可以挂后台**：验证/密钥保存介入点带自动判定——验证框消失或密钥写入 `.env` 后流程自动继续，不必回来点按钮（间隔 `CLOUD_OPS_AUTO_CHECK_INTERVAL_MS`，默认 3s）。超过 `CLOUD_OPS_USER_ACTION_TIMEOUT_MS` 也不会丢状态：判定器继续观察，完成后自动幂等重启（不重复建子用户/密钥）。不可逆的「确认创建」闸永不自动，仍需本人点。

---

- **I MVP 边界（谁填什么）**：人工只给 4 把钥匙——云账号扫码、短信/人脸/微信验证码、SecretKey（只显示一次）、SSH 私钥文件本体或登录密码。其余全自动：`/api/discover-servers` 从云 API 查 IP/实例名，`/api/autofill-servers` 推断用户名（Ubuntu→ubuntu）/端口写清单，`/api/ssh-probe` 只读 echo 验证能否登录。`config-status.complete` 只说「配置齐全」，`linkReady:true` 才说明「至少一台有可用凭据」；`linkReady:false` 时 `server_exec` 会报 `All configured authentication methods failed`。

---

## 三、标准作业手册（Playbooks）

每条含【目标】【前置条件】【流程】【坑/注意】。命令路径均为 Windows cmd 真实格式。

### P1 获取腾讯云 API 密钥并配置到连接器
- 【目标】拿到 SecretId/SecretKey 并写入连接器 `.env`。
- 【前置】有腾讯云账号与控制台权限。
- 【流程】控制台「访问管理 → API 密钥管理」创建 → 立即复制保存 → 填入 `.env` 的 `TENCENT_CLOUD_SECRET_ID` / `TENCENT_CLOUD_SECRET_KEY`（COS 另填 `COS_*`）。
- 【坑】密钥仅显示一次；COS 与通用 AK/SK 独立但可同账号。

### P2 上传 SSH 公钥到轻量(<SSH_USER>)并验证
- 【目标】实现无口令公钥登录。
- 【前置】本地已有 `C:/Users/<LOCAL_USER>/.ssh/id_ed25519_nopass(.pub)`。
- 【流程】
  ```cmd
  type C:/Users/<LOCAL_USER>/.ssh/id_ed25519_nopass.pub | ssh <SSH_USER>@<LIGHTHOUSE_PUBLIC_IP> "mkdir -p /home/<SSH_USER>/.ssh && sudo tee -a /home/<SSH_USER>/.ssh/authorized_keys"
  ssh -i /C:/Users/<LOCAL_USER>/.ssh/id_ed25519_nopass <SSH_USER>@<LIGHTHOUSE_PUBLIC_IP> "echo NOPASS-OK"
  ```
- 【坑】路径用 `/C:/...`；写 `/home/<SSH_USER>/.ssh` 非 `/root`；嵌套引号用 `sudo tee` 避免语法错。
- 【备选】腾讯云 OrcaTerm 控制台网页终端可直接密钥登录后粘贴公钥（见 P2b）。

### P2b OrcaTerm 密钥登录后粘贴公钥（当密码推送不通时）
- 【流程】OrcaTerm 选「终端连接(SSH) / 密钥验证 / 上传 `id_ed25519_nopass` / 密钥口令留空 / 用户 `<SSH_USER>`」→ 登录后在终端执行：
  ```bash
  mkdir -p ~/.ssh && chmod 700 ~/.ssh
  echo "ssh-ed25519 AAAA... 你的公钥整行 ..." > ~/.ssh/authorized_keys
  chmod 600 ~/.ssh/authorized_keys
  cat ~/.ssh/authorized_keys
  ```
- 【坑】`~` 对 <SSH_USER> 用户展开为 `/home/<SSH_USER>`，无需手动写绝对路径。

### P3 建立 NOPASSWD sudo
- 【目标】让非交互 SSH 能跑特权命令（连接器 server_exec 需要）。
- 【流程】
  ```bash
  sudo bash -c "printf '<SSH_USER> ALL=(ALL) NOPASSWD: ALL\n' > /etc/sudoers.d/90-cloudops-nopass && chmod 440 /etc/sudoers.d/90-cloudops-nopass"
  sudo -n true && echo NOPASSWD-OK
  ```
- 【坑】整条用双引号包住，避免本地 shell 拆解 `(ALL)`；看到 `NOPASSWD-OK` 即成功。

### P4 用 server_add 注册并用 server_exec 远程执行
- 【目标】把服务器注册进连接器并远程执行命令，免去手动 SSH。
- 【流程】`server_add(name=Tencent-LH, host=<LIGHTHOUSE_PUBLIC_IP>, port=22, username=<SSH_USER>, privateKey=C:/Users/<LOCAL_USER>/.ssh/id_ed25519_nopass)`（写 .env + 热更新缓存，无需重启）→ `server_exec(server="Tencent-LH", command=...)`。
- 【坑】特权写文件用 `echo x | sudo tee file`，勿用 `sudo cmd > file`；Windows cmd 下路径用 `/C:/Users/...`。

### P5 CDN 修改主源站（手动，无 API）
- 【目标】把 `<YOUR_DOMAIN>` 源站指向新 IP，恢复静态资源回源。
- 【流程】CDN 控制台「域名管理 → <YOUR_DOMAIN> → 基础配置 → 主源站 → 修改」：源站 IP `<LIGHTHOUSE_PUBLIC_IP>`、端口 `80`、协议 `HTTP`、回源 HOST `<YOUR_DOMAIN>`；**删除**「高级回源配置」中的 `jpg,png,css` 空地址规则；保存后等 2–5 分钟生效。
- 【坑】不删空规则会整站 502；基础版无规则引擎 API，只能人工。改完建议用 `cdn_refresh` 刷一次缓存。

### P6 CDN 缓存刷新（自动）
- 【目标】清掉边缘节点旧缓存，让新内容立即生效。
- 【流程】`cdn_refresh(urls=["https://<YOUR_DOMAIN>/","https://<YOUR_DOMAIN>/index.html"], type="url")` 或 `type="path"` 刷整站目录。
- 【坑】纯工具化，无需进控制台；每日有免费配额，勿滥用。**type=path 时每个路径必须以 `/` 结尾**（如 `https://<YOUR_DOMAIN>/assets/`），否则校验失败。
- 【进度查询（v1.0.0+）】刷新是异步任务：`cdn_task_status(taskId="<任务ID>")` 查状态（`done` 成功 / `process` 进行中 / `fail` 失败），留空 `taskId` 返回最近记录。刷新后建议轮询到 `done` 再验证，替代「等 60 秒盲查 CDN」。

### P7 配置向导创建 RAM/CAM 子用户（自动，推荐）
- 【目标】避免把主账号密钥写进 `.env`。按策略**一律走 RAM 子用户**，不再访问主账号 AK 页（那里有模态弹窗会遮挡一切，且主账号 AK 完全权限不可控）。
- 【前置】浏览器驱动可用（`npm run test:driver` 全过；缺浏览器时 `npm run config` 会提示）。
- 【流程】`npm run config` → 点「阿里云全自动配置」→ 向导打开新版 `/users/create`，用**真实键盘输入**登录名称、真实点击勾选「使用永久 AccessKey 访问」与「我确认必须创建 AccessKey」→ **暂停请你可视确认**（不可逆写操作）→ 提交 → 若平台要求短信 / MFA 验证，**暂停等你在本机浏览器完成** → 读 KeyId/Secret → 写本机 `.env`。
- 【人工介入点】`confirm`（提交前）/ `mfa`（验证码）/ `save`（密钥保存）。向导显示实时浏览器画面 + 明确提示 + 安全说明 + 继续/取消按钮；验证码输入期间画面自动停止刷新。详见 README「安全与隐私承诺」。
- 【最小权限】阿里云 `AliyunECSReadOnlyAccess` / `AliyunSWASReadOnlyAccess` / `AliyunCDNFullAccess` / `AliyunDNSFullAccess`；腾讯云 `QcloudCVMReadOnlyAccess` / `QcloudLighthouseReadOnlyAccess` / `QcloudCDNFullAccess` / `QcloudDNSPodFullAccess`。**禁用** `AdministratorAccess` / `QcloudAdministrator` 全管理员。
- 【坑 1】新版阿里云把「创建用户」与「产出 AccessKey」合并在同一表单；旧版「先建用户 → 进详情页 → 再建 AK」三步模型整体失效。
- 【坑 2】控制台多为 React 受控组件，`evaluate` 里直接改 `input.value` 不会触发校验；必须用驱动的真实 `fill` / `click`（`isTrusted` 事件）。
- 【坑 3】「创建用户」「确定」等按钮有的是 `<button>`、有的是 `<a class="next-btn-primary">`；不要写死标签。
- 【坑 4】顶部全局产品导航菜单有数千字，别用 `body.innerText.length > 200` 判断页面加载完成，会误判为已加载。
- 【坑 5】识别失败或读不到密钥一律降级为手动填写，绝不把「点过按钮」当成功。腾讯云 CAM 自动化尚未在新版控制台实机验证。

### P8 自定义脚本部署（自动，v1.0.0 新增）
- 【目标】用现成的部署脚本（如「备份 → 停服 → 换包 → 删解压目录 → 启服 → 健康检查」）完成部署，而不是硬套 git-pull/docker 模板。
- 【流程】`deploy_project(server="<SERVER_NAME>", projectPath="/data/www/myapp", method="script", scriptCommand="bash /tmp/deploy_backend.sh")`——在 projectPath 目录下执行该命令，脚本退出码非 0 即判定部署失败（脚本执行超时 5 分钟，默认跳过 build/restart 步骤）。
- 【坑】脚本需**自行具备幂等与回滚**能力（连接器不代管）；若脚本需要 sudo，确保服务器已配置 NOPASSWD（见 P3）。

### P9 离开设备前清除本机数据（v1.4.0 新增）
- 【目标】公司设备 / 借用设备 / 离职交接时，把本工具留在本机的密钥、登录态、临时截图一次清干净，且不碰仓库代码与云账号资源。
- 【前置】无需云账号；建议先关闭 `npm run config` 与向导拉起的浏览器窗口（被占用的文件可能删不掉，脚本会如实报告失败，重跑即可）。
- 【流程】`npm run clean` 预览 → `npm run clean -- --confirm --backup`（先备份小文件）→ 或 `npm run clean -- --confirm` 直接删 → 需要时再跑一次（可重复执行，目标不存在会跳过）。向导页面里也有同款入口：状态卡「清除本机数据」→ 看清单 → 二次确认。
- 【清除范围】仓库 `.env` / `.env.local` / `MANUAL_STEPS.md`、`~/.cloud-ops-mcp/` 下的 `browser-profile` / `cdp-test-profile` / `selftest-profile` / `backup-*`（含明文密钥的备份）、系统临时目录里的 `cloudops-*` 截图与配置备份、仓库根目录 `*.log`。
- 【不清除】`node_modules/`、`src/`、`docs/`、`package*.json`、`.git/` 与 git 历史；不调用任何云 API，不改动云账号里的子用户 / AK / 实例。
- 【坑 1】默认 dry-run 只列清单不删；不加 `--confirm` 一律不会动手，别把「预览了」当成「清完了」。
- 【坑 2】`--backup` 生成的是**明文密钥副本**，请妥善保管；下次 `npm run clean -- --confirm` 会连同备份目录一起删除（v1.4.0 修掉了「备份目录不在白名单、清除后仍留一份密钥」的问题）。
- 【坑 3】清除后 `npm run config` 需要重新扫码登录；`.env` 被 `.gitignore` 排除，不会进 git，也不会同步到其它设备。

### P10 幂等建库 / 环境探测 / 本机上传部署（v1.4.1 新增）
- 【目标】把「探测服务器环境 → 幂等建库建用户 → 本机代码上传 → 构建重启」做成高准确度 MCP 工具：正常路径全自动，遇高危或不确定（如账号已存在但密码不符）就停下交给人，不静默冒险。
- 【环境探测】`server_scan(server="...", listDatabases=true)`——纯只读，列出 OS/Node/Docker/compose 版本与现有库，部署建库前先判断缺什么。
- 【幂等建库】`db_provision(server, databaseConfig, dbName, dbUser, host)`——库/账号已存在且密码匹配→跳过；账号已存在但密码不符→`isError` 停下并提示显式 `rotatePassword:true` 才改，**绝不静默改密**。密码取自 `.env` 指定 database 配置的 `password` 字段或 server 进程环境变量 `CLOUDOPS_DB_PASSWORD`，**不进工具参数**；库名/用户名仅允许字母数字下划线。
- 【本机上传】`upload_dir(server, localDir=本机绝对路径, remoteDir=服务器绝对路径, exclude=[])`——走 SFTP 递归上传，二进制安全；默认排除 `.env`/`node_modules`/`.git`/`dist`/`.DS_Store`，自定义 `exclude` 只追加不覆盖（敏感文件永不上传）；拒绝相对路径与 `..` 逃逸。
- 【部署】`deploy_project(..., method="git-pull")` 新增 `idempotent`（默认 true）：本地 HEAD 与远端分支相同则整段跳过 fetch/reset/build/restart；远端分支读不到时报错而非误 reset。设 `idempotent:false` 可强制走旧流程。
- 【闭环】`本机写代码 → upload_dir 整体上传 → deploy_project 构建重启 → server_scan/deploy_status 自检`。上传后若项目需要 `.env`，须在服务器上单独配置，不从本机带过去。
- 【独立脚本】同样的判据也固化为不依赖 Harness 的脚本：`npm run provision` / `npm run deploy`，默认 `--plan` 只探测不写、`--json` 出结构化结果，退出码 0 达成 / 2 待决策 / 3 失败。可与 MCP 工具二选一使用。

### P11 凭据清理：换机/离职前收回访问权（v1.5.0 新增）
- 【目标】人离开这台设备前，把「能进入云账号与生产服务器」的三条通道收回：云 API 密钥、SSH 公钥、浏览器登录态。工具只负责能量化的部分，云侧作废仍需本人在控制台完成。
- 【原则】**作废凭据 > 删文件**。删文件对抗不了磁盘恢复与未知副本；云侧作废让所有副本立即失效。顺序：云侧作废 → 服务器摘公钥 → 本机清理 → 实测验证。
- 【盘点】`credential_audit(checkServers=true)`——本机明文密钥（只报键名与长度）、`~/.ssh` 私钥、临时明文备份/测试沙箱、向导浏览器登录态；并比对服务器 `authorized_keys` 与本机公钥指纹，直接指出「哪台服务器上有你的公钥」。
- 【摘公钥】`server_revoke_key(server, key=完整公钥行或 SHA256 指纹, dryRun=false)`——默认 `dryRun` 只预演；执行前自动备份 `.bak`，执行后校验目标 0 残留且其它行原样；已不存在则 skipped；摘空时警告可能锁死（保留云控制台网页终端兜底）。
- 【清本机】`local_credentials_purge(targets=[env|ssh_keys|tmp_backups|wizard_profile], dryRun=false, confirm="PURGE")`——固定白名单，不接受任意路径；默认预演；覆盖含 `.env` 副本的 `cloudops-*` 历史测试沙箱目录。
- 【云侧作废（人工）】腾讯云 CAM / 阿里云 RAM 删除或禁用 `cloud-ops-mcp` 子用户密钥——需账号安全验证，不可代做。若项目另有独立密钥（如 COS 专用子用户），确认是否同源；不同源则单独轮换。
- 【验证】旧私钥 SSH 应 `Permission denied (publickey)`；旧 AK 调云 API 应鉴权失败；`credential_audit` 复跑应无明文密钥/私钥/登录态/临时备份。**删文件成功不等于通道关闭，必须用旧凭据实测被拒。**
- 【坑 1】`linkReady=true` 可能被已销毁机器的残留条目撑出来，先清残留再看状态。
- 【坑 2】临时目录里的历史测试沙箱是整仓副本，可能含真实 `.env`；v1.5.0 起纳入 `tmp_backups` 清理范围。
- 【坑 3】删 `.env` 后本进程仍持内存配置，但重启 MCP 即无任何配置——这是清理的最后一步。

---

## 四、连接器能力清单（基于本次经验）

### 已具备（2026-07-24 起）
- ✅ 腾讯云 **Lighthouse（轻量应用服务器）** 实例查询：`cloud_list_instances tencent` 与 `cloud_instance_info` 现已覆盖 CVM + Lighthouse（此前只支持 CVM，且因 import 产品分包名错误导致整段腾讯云查询报 "Cannot find module"；已改为复用整包 `tencentcloud-sdk-nodejs` 的 `cvm`/`lighthouse` 命名空间修复）。
- ✅ SSH 服务器运行时注册：`server_add`（写 .env + 热更新缓存，无需重启连接器）。
- ✅ 腾讯云 CDN 缓存刷新：`cdn_refresh`（自动化，免控制台；type=path 须以 `/` 结尾）。
- ✅ 腾讯云 CDN 刷新任务进度查询：`cdn_task_status`（v1.0.0 新增，`done`/`process`/`fail`）。
- ✅ DNSPod 解析增删查。
- ✅ 自定义脚本部署：`deploy_project(method="script", scriptCommand=...)`（v1.0.0 新增）。
- ✅ 幂等建库 `db_provision` + 只读环境探测 `server_scan`（v1.4.1 新增，见 P10）：密码不符停等、绝不静默改密。
- ✅ 本机目录整体上传 `upload_dir`（v1.4.1 新增，见 P10）：SFTP 二进制安全，默认排除 `.env` 等敏感文件；补齐「本机开发→上传→部署上线」闭环。
- ✅ `deploy_project` git-pull 幂等判据（v1.4.1 增强）：已最新跳过、远端分支不可读报错而非误 reset。
- ✅ 凭据治理三件套（v1.5.0 新增，见 P11）：`credential_audit` 只读盘点暴露面、`server_revoke_key` 幂等摘除服务器公钥、`local_credentials_purge` 白名单清理本机（写操作默认 dryRun，清理需二次确认）。

### 待补 / 建议
1. **CDN 修改源站 / 缓存规则的 API 工具** —— 解决 P5 必须人工的问题（需确认基础版是否开放对应 API；企业版通常有 `UpdateDomainConfig` 等）。
2. **浏览器驱动层在运维 playbook 中的集成** —— 对无 API 的控制台操作（如 P5 的高级回源、部分安全组变更），提供「playbook 自动执行」而非「仅给步骤」，作为缺 API 场景的默认降级路径。
3. **配置热重载（chokidar）** —— `chokidar` 已在依赖中，可监听 `.env` 变更自动 `clearConfigCache()`，免去 `server_add` 之外的其它手动改 `.env` 后仍需重启的限制（当前 `server_add` 已通过写内存缓存绕过，其它配置项改 `.env` 仍需重启）。
4. **CDN 刷新任务状态（已实现，v1.0.0）** —— `cdn_task_status` 已落地；如后续需要「刷新后自动轮询到 done 再返回」，可考虑给 `cdn_refresh` 增加 `wait=true` 参数（默认保持异步）。

---

## 五、版本记录

### v1.5.0（2026-12-03）
- 新增 3 个凭据治理工具（29→32）：`credential_audit`（只读审计）、`server_revoke_key`（幂等摘公钥）、`local_credentials_purge`（白名单清理，dryRun + 二次确认）。
- 修复临时目录历史测试沙箱漏扫（实测一个 176 MB 沙箱含 27 个带真实密钥的文件）；`tmp_backups` 现覆盖 `cloudops-*` 目录与测试脚本。
- 本手册同步新增 P11；三个工具均实跑（审计、测试公钥真实摘除并幂等复跑、临时残留真实清理后复查为 0），详见 [CHANGELOG.md](CHANGELOG.md) `[1.5.0]`。

### v1.4.1（2026-12-03）
- 新增 3 个 MCP 工具（26→29）：`server_scan`（只读环境探测）、`db_provision`（幂等建库建用户）、`upload_dir`（本机目录 SFTP 整体上传）；`deploy_project` git-pull 增加 `idempotent` 幂等判据。
- 新增独立通用脚本 `scripts/provision.ts` / `scripts/deploy.ts`（`npm run provision` / `npm run deploy`，`--plan`/`--apply`/`--json`）；修复配置向导数据库计数徽章 bug、`sftpMkdirP` 报错码不可靠、`upload_dir` 排除项覆盖默认值的敏感文件风险。
- 本手册同步新增 P10；三个新工具均已在测试机实测（db_provision 四分支、deploy 幂等闭环、server_scan 只读、upload_dir 上传与安全排除），详见 [CHANGELOG.md](CHANGELOG.md) `[未发布]`。

### v1.4.0（2026-12-02）
- 配置向导补「四种配置状态」状态卡、超时可复活（默认 30 分钟）、`save-config` 防误删护栏；新增 `npm run clean`（P9）与 `npm run test:driver` 独立 profile。
- 本手册同步新增 P9（离开设备前清除本机数据）；README 增「在其他设备上使用 / 离开设备前清除本机数据 / 四种配置状态」。
- 详见 [CHANGELOG.md](CHANGELOG.md) `[1.4.0]`。

### v1.0.0（2026-08-22）
- 新增 `cdn_task_status`：查询 CDN 刷新任务进度（`done`/`process`/`fail`），替代「等 60 秒盲查」。
- `cdn_refresh` 输入校验：URL 须 `http(s)://` 开头；`type=path` 路径必须 `/` 结尾（历史坑：不带尾斜杠行为不符）。
- `server_exec` 默认超时 30s → **60s**（最大 10 分钟），超时错误附加大 timeout 提示。
- `deploy_project` 新增 `method="script"` + `scriptCommand`：支持自定义部署脚本（如 `bash /tmp/deploy_backend.sh`）。
- 工具总数由各模块动态求和（26 个），消除硬编码漂移；抽取共享 `notConfigured` 提示。
- 本手册同步新增 P8（自定义脚本部署）。
