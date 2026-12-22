# SSL 证书管理与 CDN 证书绑定（v1.6.0）

> **目录名**：`20261222-feat-ssl-cert`（英文 slug，跨平台安全）
> **台账编号**：T-12 ｜ **状态**：✅ 完成 ｜ **日期**：2026-12-22

---

## 这个迭代在解决什么

2026-12-22 线上 `www.example.com` 证书过期：该域走腾讯云 CDN，绑定的是 TrustAsia 免费证书（虽标「自动续费」仍过期到 2026-10-26）；裸域走源站 Let's Encrypt，一直正常。

处理过程用了几段**一次性脚本**（存在 `scripts/ssl-*.mjs`，被 `.gitignore` 忽略、不进库）：
查证书列表 → 查 CDN 域名 HTTPS 绑定 → `ApplyCertificate`（DNS_AUTO）申请新证书 → `UpdateDomainConfig` 绑定到 CDN。

这暴露一个缺口：cloud-ops-mcp 的 CDN 客户端只有 `listDomains` / `refresh` / `taskStatus`，**没有证书能力**。下次再遇过期仍要手写脚本。

本迭代把这条链路沉淀成 4 个 MCP 工具，写操作默认 `dryRun=true` 只预演。

## 文档清单

| 文件 | 内容 |
|---|---|
| [01-需求与范围.md](./01-需求与范围.md) | 需求清单、范围、验收标准 |
| [02-系统设计.md](./02-系统设计.md) | 客户端与工具设计、参数、边界 |
| [04-开发规划与验收.md](./04-开发规划与验收.md) | 任务拆解、验收对照 |
| [05-测试报告.md](./05-测试报告.md) | 实测证据与未验证项 |

> 无 `03`：不涉及界面。

## 结论

工具数 32 → 36，版本 1.5.0 → 1.6.0。新增 `ssl_list_certificates` / `ssl_apply_free_certificate` / `cdn_https_status` / `cdn_bind_certificate`；客户端新增 `src/clients/ssl.ts`，`src/clients/cdn.ts` 加 HTTPS 查询与绑定。
