# cloud-ops-mcp 设计文档索引

> 规则：开发前的「计划」→ `docs/designs/`；开发中的「实际」→ 代码 + `features/`。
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

状态图例：✅ 完成 / 🔄 进行中 / ⏳ 待办 / 🔍 评审中 / ⛔ 阻塞

## 迭代档案

| 迭代目录 | 一句话结论 |
|---------|-----------|
| 20261201-feat-cmd-audit | `server_exec` 从「裸执行」变为「模式评估 → 拦截/放行 → JSONL 审计」，自检 23 用例全过。已知限制：启发式，非沙箱，可被 `force:true` 绕过（已在 SECURITY.md 威胁模型中声明）。 |
| 20261201-feat-github-seo | 补齐 LICENSE（GitHub 原先识别不到许可证）、20 个 topics 清单、双语 description、README 首屏重构（9 badges + 英文 TL;DR + 对比表 + 9 客户端矩阵 + TOC + 真实会话示例）、`.github/` 4 个社区文件、v1.1.1 tag。收尾：topics 经 REST API 补齐至 20 个、description 对齐定稿版（264 字符），10 项验收全过。 |
| 20261201-feat-browser-driver | 向导对浏览器的调用收敛成 `BrowserDriver` 契约（4 个动作），新增 Playwright / CDP 两个自带驱动，WebBridge 降为 legacy 适配器；**删除 `npm run config` 自动执行远程安装脚本的分支**。自检 playwright 4/4（有头+无头）、cdp 4/4、MCP 26 工具回归通过。已知限制：真实云控制台 DOM 提取未验证，需有账号的维护者手动跑一次。 |

## 待办优先级建议

1. **T-07 收尾**：真实云控制台全链路需有账号的人手动验一次（见 T-07 `05-测试报告` §3 的 5 条未验证项，第 1 条为高风险）。
2. **T-03 动态 OpenAPI**（🔍 评审中）：设计已出（`01`/`02`），等待拍板两件事 —— ① v1 是否只做阿里云（腾讯云无公开元数据接口，实测确认）；② 写操作闸的口径（默认要 `confirm`，是否再加白名单）。评审通过后按 `02` §8 的五步实施。
3. **T-05 审计查询**：成本最低、闭环最完整 —— T-01 只写入不读回，AI 无法自查历史命令。
