# 更新记录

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
