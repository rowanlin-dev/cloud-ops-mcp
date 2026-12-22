# 迭代目录索引（中文对照）

> 目录名统一用 `日期-类型-英文slug` 是为了跨平台/git 安全，但**每个目录里都有 `README.md` 用中文说明它是做什么的**。本表让你不用点进去也能对上号。

| 目录 | 中文名 | 台账 | 状态 | 一句话 |
|---|---|---|---|---|
| [20261201-feat-cmd-audit](./20261201-feat-cmd-audit/) | **命令拦截与审计** | T-01 | ✅ 完成 | `server_exec` 从裸执行改成「风险判定 → 拦截/放行 → 审计留痕」，挡住 `rm -rf /` 这类 AI 误操作 |
| [20261201-feat-github-seo](./20261201-feat-github-seo/) | **GitHub 仓库对外呈现优化** | T-02 | ✅ 完成 | 补 LICENSE、20 个 topics、中英双语简介、README 首屏重构，解决「做完了没人看得见」 |
| [20261201-feat-dynamic-openapi](./20261201-feat-dynamic-openapi/) | **动态 OpenAPI 工具** | T-03 | 🔍 评审中 | 想用元数据驱动的方式补齐阿里云 359 个产品的 API 覆盖（当前只有 2 个工具、覆盖不足千分之一） |
| [20261201-feat-browser-driver](./20261201-feat-browser-driver/) | **浏览器驱动可插拔化** | T-07 | ✅ 完成 | 去掉对 Kimi WebBridge 的强依赖，内置 Playwright / CDP 两个驱动，WebBridge 降为可选 |
| [20261201-feat-ram-guided](./20261201-feat-ram-guided/) | **阿里云 RAM 子用户引导全链路** | T-08 | ✅ 完成 | 首次用真实账号跑通：新版 RAM 创建流程、三个可视人工介入点、修掉向导监听 `0.0.0.0` 的漏洞 |
| [20261202-feat-wizard-lifecycle](./20261202-feat-wizard-lifecycle/) | **配置向导生命周期与安全加固** | T-09 | ✅ 完成 | v1.4.0 主体：四状态、超时可复活、防误删、凭据不下发页面、清除本机数据、介入点自动判定、链路自检 |
| [20261203-feat-idempotent-deploy](./20261203-feat-idempotent-deploy/) | **幂等判据下沉与本机上线闭环** | T-10 | ✅ 完成 | v1.4.1：判据下沉 MCP 工具（server_scan/db_provision/upload_dir）、deploy 幂等、本机→服务器上传闭环、独立脚本、计数 bug |
| [20261203-feat-credential-governance](./20261203-feat-credential-governance/) | **云凭据治理：审计/摘除/清理** | T-11 | ✅ 完成 | v1.5.0：credential_audit / server_revoke_key / local_credentials_purge，换机离职前的凭据收回，实测清出 176 MB 含密钥沙箱 |
| [20261222-feat-ssl-cert](./20261222-feat-ssl-cert/) | **SSL 证书管理与 CDN 证书绑定** | T-12 | ✅ 完成 | v1.6.0：ssl_list_certificates / cdn_https_status / ssl_apply_free_certificate / cdn_bind_certificate，4 工具 32→36，解决 www CDN 证书过期处置无工具 |

## 目录内文件编号约定

| 文件名 | 内容 |
|---|---|
| `01-需求与范围.md` | 背景、需求清单（编号）、现状缺陷、验收标准 |
| `02-系统设计.md` | 方案、数据结构、接口、边界与取舍 |
| `03-UI设计.md` | 页面结构、交互、文案（只有涉及界面的迭代才有） |
| `04-开发规划与验收.md` | 任务拆解、实施顺序、验收对照表、提交拆分建议 |
| `05-测试报告.md` | 实测记录、证据、未验证项（**不谎报通过**） |
| `06`/`07`/`08…` | 同一迭代内的增量专题，编号续排 |

> 缺 `03` / `05` 的目录不是漏写：该迭代不涉及界面（无 `03`），或尚未到实测阶段（无 `05`）。

## 命名规则

```
YYYYMMDD-feat-<english-slug>
   │        │      └─ 英文短标识，跨平台安全（避免中文路径在 CI/终端里的编码问题）
   │        └─ 类型：feat（功能）/ fix（修复）/ refactor（重构）
   └─ 立项日期
```

中文名不写进目录名，写进这里的对照表和每个目录的 `README.md`——这样既不影响工具链，也能一眼看懂。
