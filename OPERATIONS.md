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
- 【目标】避免把主账号密钥写进 `.env`。向导检测到云厂商「建议使用 RAM/子账号」确认弹窗时，自动建专用子用户 `cloud-ops-mcp`、生成 AccessKey、并尽力附加最小权限策略。
- 【前置】浏览器驱动可用（`npm run test:driver` 全过；缺浏览器时 `npm run config` 会提示）。
- 【流程】运行 `npm run config` → 点「阿里云/腾讯云全自动配置」→ 向导在「创建密钥」弹窗处识别到 RAM 建议 → 自动完成：建子用户 → 建 AK → 取 KeyId/Secret → 写 `.env`；若自动附加策略失败，会生成 `MANUAL_STEPS.md` 给出需手动附加的最小权限策略 JSON。
- 【最小权限】阿里云 `AliyunECSReadOnlyAccess` / `AliyunSWASReadOnlyAccess` / `AliyunCDNFullAccess` / `AliyunDNSFullAccess`；腾讯云 `QcloudCVMReadOnlyAccess` / `QcloudLighthouseReadOnlyAccess` / `QcloudCDNFullAccess` / `QcloudDNSPodFullAccess`。**禁用** `AdministratorAccess` / `QcloudAdministrator` 全管理员。
- 【坑】浏览器控制台 UI 会变，所有弹窗检测信号做成可配置列表；一旦识别失败立即降级为 `MANUAL_STEPS.md` 手动步骤，绝不把「点过弹窗」当成功。

### P8 自定义脚本部署（自动，v1.0.0 新增）
- 【目标】用现成的部署脚本（如「备份 → 停服 → 换包 → 删解压目录 → 启服 → 健康检查」）完成部署，而不是硬套 git-pull/docker 模板。
- 【流程】`deploy_project(server="<SERVER_NAME>", projectPath="/data/www/myapp", method="script", scriptCommand="bash /tmp/deploy_backend.sh")`——在 projectPath 目录下执行该命令，脚本退出码非 0 即判定部署失败（脚本执行超时 5 分钟，默认跳过 build/restart 步骤）。
- 【坑】脚本需**自行具备幂等与回滚**能力（连接器不代管）；若脚本需要 sudo，确保服务器已配置 NOPASSWD（见 P3）。

---

## 四、连接器能力清单（基于本次经验）

### 已具备（2026-07-24 起）
- ✅ 腾讯云 **Lighthouse（轻量应用服务器）** 实例查询：`cloud_list_instances tencent` 与 `cloud_instance_info` 现已覆盖 CVM + Lighthouse（此前只支持 CVM，且因 import 产品分包名错误导致整段腾讯云查询报 "Cannot find module"；已改为复用整包 `tencentcloud-sdk-nodejs` 的 `cvm`/`lighthouse` 命名空间修复）。
- ✅ SSH 服务器运行时注册：`server_add`（写 .env + 热更新缓存，无需重启连接器）。
- ✅ 腾讯云 CDN 缓存刷新：`cdn_refresh`（自动化，免控制台；type=path 须以 `/` 结尾）。
- ✅ 腾讯云 CDN 刷新任务进度查询：`cdn_task_status`（v1.0.0 新增，`done`/`process`/`fail`）。
- ✅ DNSPod 解析增删查。
- ✅ 自定义脚本部署：`deploy_project(method="script", scriptCommand=...)`（v1.0.0 新增）。

### 待补 / 建议
1. **CDN 修改源站 / 缓存规则的 API 工具** —— 解决 P5 必须人工的问题（需确认基础版是否开放对应 API；企业版通常有 `UpdateDomainConfig` 等）。
2. **浏览器驱动层在运维 playbook 中的集成** —— 对无 API 的控制台操作（如 P5 的高级回源、部分安全组变更），提供「playbook 自动执行」而非「仅给步骤」，作为缺 API 场景的默认降级路径。
3. **配置热重载（chokidar）** —— `chokidar` 已在依赖中，可监听 `.env` 变更自动 `clearConfigCache()`，免去 `server_add` 之外的其它手动改 `.env` 后仍需重启的限制（当前 `server_add` 已通过写内存缓存绕过，其它配置项改 `.env` 仍需重启）。
4. **CDN 刷新任务状态（已实现，v1.0.0）** —— `cdn_task_status` 已落地；如后续需要「刷新后自动轮询到 done 再返回」，可考虑给 `cdn_refresh` 增加 `wait=true` 参数（默认保持异步）。

---

## 五、版本记录

### v1.0.0（2026-08-22）
- 新增 `cdn_task_status`：查询 CDN 刷新任务进度（`done`/`process`/`fail`），替代「等 60 秒盲查」。
- `cdn_refresh` 输入校验：URL 须 `http(s)://` 开头；`type=path` 路径必须 `/` 结尾（历史坑：不带尾斜杠行为不符）。
- `server_exec` 默认超时 30s → **60s**（最大 10 分钟），超时错误附加大 timeout 提示。
- `deploy_project` 新增 `method="script"` + `scriptCommand`：支持自定义部署脚本（如 `bash /tmp/deploy_backend.sh`）。
- 工具总数由各模块动态求和（26 个），消除硬编码漂移；抽取共享 `notConfigured` 提示。
- 本手册同步新增 P8（自定义脚本部署）。
