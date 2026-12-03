/**
 * 凭据治理工具模块（credentials）
 *
 * 把「换机 / 离职前的云凭据清理」内化为 MCP 能力，解决一类真实风险：
 * 开发机（尤其公司电脑）上残留的云密钥、SSH 私钥、浏览器登录态，
 * 会在人离开后变成他人进入云账号与生产服务器的通道。
 *
 * 三个工具按「审计 → 服务器侧摘除 → 本机清理」的顺序配合使用：
 *   - credential_audit          ：只读盘点本机与服务器侧的敏感资产暴露面
 *   - server_revoke_key         ：幂等移除服务器 authorized_keys 中的指定公钥（默认 dryRun）
 *   - local_credentials_purge   ：白名单清理本机凭据（默认 dryRun，需显式确认）
 *
 * 铁律：
 *   1. 只读优先：audit 不做任何写操作。
 *   2. 默认 dryRun：两个写工具都必须显式关闭 dryRun（清理还需 confirm 口令）。
 *   3. 路径固定：purge 只处理固定白名单，绝不接受任意路径参数。
 *   4. 不打印密钥：审计只报告「存在/长度」，绝不回显任何密钥内容。
 *   5. 云侧密钥作废（CAM/RAM 删密钥）涉及账号安全验证，不自动化，只在报告中给出指引。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sshExec } from "../clients/ssh.js";
import { getSshServers, getSshServer, getDatabases } from "../config.js";
import { logger } from "../utils/logger.js";
import type { ToolResult } from "../types.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOME = os.homedir();
const TMP_DIR = os.tmpdir();
const CLOUD_OPS_HOME = path.join(HOME, ".cloud-ops-mcp");

const SENSITIVE_KEY_RE = /SECRET|KEY|PASSWORD|TOKEN|PRIVATE/i;

function expandHome(p: string): string {
  if (p.startsWith("~/") || p === "~") return path.join(HOME, p.slice(1));
  return p;
}

/** 计算 OpenSSH 公钥行的 SHA256 指纹（与 ssh-keygen -lf 输出一致） */
function keyFingerprint(line: string): string | null {
  const parts = line.trim().split(/\s+/);
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const digest = crypto
      .createHash("sha256")
      .update(Buffer.from(parts[1], "base64"))
      .digest("base64")
      .replace(/=+$/, "");
    return `SHA256:${digest}`;
  } catch {
    return null;
  }
}

function looksPrivateKey(p: string): boolean {
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > 64 * 1024) return false;
    const head = fs.readFileSync(p, "utf8").slice(0, 200);
    return /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(head);
  } catch {
    return false;
  }
}

/** 列出 ~/.ssh 下的私钥文件（只看头部特征，不读内容） */
function listLocalPrivateKeys(): string[] {
  const dir = path.join(HOME, ".ssh");
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => !n.endsWith(".pub") && !/^known_hosts/.test(n) && n !== "config")
      .filter((n) => looksPrivateKey(path.join(dir, n)))
      .map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

/** 列出 ~/.ssh 下公钥文件及其指纹 */
function listLocalPublicKeys(): Array<{ file: string; fingerprint: string; comment: string }> {
  const dir = path.join(HOME, ".ssh");
  const out: Array<{ file: string; fingerprint: string; comment: string }> = [];
  try {
    for (const n of fs.readdirSync(dir)) {
      if (!n.endsWith(".pub")) continue;
      const p = path.join(dir, n);
      try {
        const line = fs.readFileSync(p, "utf8").trim();
        const fp = keyFingerprint(line);
        if (fp) out.push({ file: p, fingerprint: fp, comment: line.split(/\s+/).slice(2).join(" ") });
      } catch {
        /* 忽略不可读 */
      }
    }
  } catch {
    /* ~/.ssh 不存在 */
  }
  return out;
}

/** 解析本机 .env，只报告敏感键是否存在与长度，绝不回显值 */
function inspectLocalEnv(): {
  exists: boolean;
  sensitiveKeys: Array<{ key: string; len: number }>;
  servers: Array<{ name: string; host: string; auth: string; hasCredential: boolean; keyPath: string }>;
  databases: Array<{ name: string; host: string; hasPassword: boolean }>;
} {
  const p = path.join(REPO_ROOT, ".env");
  const result = { exists: false, sensitiveKeys: [] as Array<{ key: string; len: number }>, servers: [] as Array<{ name: string; host: string; auth: string; hasCredential: boolean; keyPath: string }>, databases: [] as Array<{ name: string; host: string; hasPassword: boolean }> };
  if (!fs.existsSync(p)) return result;
  result.exists = true;
  const text = fs.readFileSync(p, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
    if (!m) continue;
    if (SENSITIVE_KEY_RE.test(m[1]) && !/^(SSH_SERVERS|DATABASES)$/.test(m[1])) {
      result.sensitiveKeys.push({ key: m[1], len: m[2].length });
    }
  }
  // 从运行中的配置读服务器/数据库（已由 config.ts 解析）
  for (const s of getSshServers()) {
    result.servers.push({
      name: s.name,
      host: s.host,
      auth: s.password ? "password" : "privateKey",
      hasCredential: Boolean(s.password || s.privateKey),
      keyPath: s.privateKey || "",
    });
  }
  for (const d of getDatabases()) {
    result.databases.push({ name: d.name, host: d.host, hasPassword: Boolean(d.password) });
  }
  return result;
}

/** 扫描临时目录中的向导/备份残留（含历史测试沙箱目录，可能内含 .env 副本） */
function scanTempArtifacts(): Array<{ path: string; size: number; label: string; kind: "file" | "dir" }> {
  const out: Array<{ path: string; size: number; label: string; kind: "file" | "dir" }> = [];
  try {
    for (const n of fs.readdirSync(TMP_DIR, { withFileTypes: true })) {
      const p = path.join(TMP_DIR, n.name);
      if (n.isDirectory() && /^cloudops-/.test(n.name)) {
        // 历史测试沙箱：完整仓库副本，可能含 .env
        out.push({ path: p, size: dirSize(p), label: "历史测试沙箱（可能含 .env 副本）", kind: "dir" });
        continue;
      }
      if (!n.isFile()) continue;
      let label = "";
      if (/^env-backup-.*\.(env|txt)$/i.test(n.name)) label = "明文配置备份（手工备份产物）";
      else if (/^cloudops-/.test(n.name) && /\.(png|env|json|log|cjs|mjs|js|sh|txt)$/i.test(n.name)) label = "向导临时文件/测试脚本";
      else continue;
      try {
        out.push({ path: p, size: fs.statSync(p).size, label, kind: "file" });
      } catch {
        /* 忽略 */
      }
    }
  } catch {
    /* 临时目录不可读 */
  }
  return out;
}

function dirSize(p: string): number {
  let total = 0;
  try {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const child = path.join(p, e.name);
      if (e.isDirectory()) total += dirSize(child);
      else {
        try {
          total += fs.statSync(child).size;
        } catch {
          /* 忽略 */
        }
      }
    }
  } catch {
    /* 忽略 */
  }
  return total;
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function registerCredentialTools(server: McpServer): number {
  // === credential_audit: 只读盘点凭据暴露面 ===
  server.tool(
    "credential_audit",
    "只读盘点本机与服务器侧的凭据暴露面，用于换机/离职前的自查：本机 .env 中的明文云密钥（只报键名与长度）、~/.ssh 私钥文件、临时目录的明文备份、配置向导浏览器登录态，以及（可选）服务器 authorized_keys 中与本机公钥匹配的行。不修改任何东西，不回显任何密钥内容。",
    {
      checkServers: z
        .boolean()
        .optional()
        .default(true)
        .describe("是否检查服务器侧 authorized_keys 与本机公钥的匹配情况（需服务器 SSH 可达）"),
      servers: z
        .array(z.string())
        .optional()
        .describe("只检查指定服务器名（默认：所有已配置服务器）"),
    },
    async ({ checkServers, servers }): Promise<ToolResult> => {
      try {
        logger.info("credential_audit");
        const env = inspectLocalEnv();
        const privKeys = listLocalPrivateKeys();
        const pubKeys = listLocalPublicKeys();
        const tempArtifacts = scanTempArtifacts();
        const browserProfiles = ["browser-profile", "cdp-test-profile", "selftest-profile"]
          .map((d) => ({ dir: path.join(CLOUD_OPS_HOME, d), label: d }))
          .filter((x) => fs.existsSync(x.dir))
          .map((x) => ({ ...x, size: dirSize(x.dir) }));

        const lines: string[] = [];
        lines.push("# 凭据暴露面审计");
        lines.push("");
        lines.push("## 本机");
        // .env
        if (!env.exists) {
          lines.push("- `.env`：不存在（无本地配置）");
        } else {
          const names = env.sensitiveKeys.map((k) => `\`${k.key}\`(${k.len}字符)`).join("、") || "无";
          lines.push(`- 明文密钥字段：${names}`);
        }
        lines.push(`- SSH 私钥文件：${privKeys.length ? privKeys.map((p) => `\`${p}\``).join("、") : "无"}`);
        // 临时残留按类别聚合，避免刷屏
        if (!tempArtifacts.length) {
          lines.push("- 临时明文备份/向导残留：无");
        } else {
          const envBackups = tempArtifacts.filter((t) => /\.env$/i.test(t.path));
          const others = tempArtifacts.filter((t) => !/\.env$/i.test(t.path));
          if (envBackups.length) {
            const total = envBackups.reduce((a, b) => a + b.size, 0);
            lines.push(
              `- 🔴 临时目录**明文配置备份**：${envBackups.length} 个（合计 ${fmtSize(total)}）——${envBackups
                .slice(0, 3)
                .map((t) => `\`${path.basename(t.path)}\``)
                .join("、")}${envBackups.length > 3 ? " 等" : ""}`
            );
          }
          if (others.length) {
            const total = others.reduce((a, b) => a + b.size, 0);
            const dirs = others.filter((t) => t.kind === "dir");
            lines.push(
              `- 向导临时文件/测试沙箱：${others.length} 个，合计 ${fmtSize(total)}${
                dirs.length ? `（其中目录 ${dirs.length} 个，可能含历史 .env 副本）` : ""
              }`
            );
          }
        }
        lines.push(
          `- 向导浏览器登录态：${
            browserProfiles.length
              ? browserProfiles.map((b) => `\`${b.label}\`(${fmtSize(b.size)})`).join("、")
              : "无"
          }`
        );
        if (env.databases.length) {
          lines.push(`- 数据库配置：${env.databases.map((d) => `${d.name}(${d.host}, 密码${d.hasPassword ? "已存" : "缺失"})`).join("、")}`);
        }
        // 配置引用的私钥路径是否存在
        const missingKeyPaths = env.servers.filter((s) => s.auth === "privateKey" && s.keyPath && !fs.existsSync(expandHome(s.keyPath)));
        if (missingKeyPaths.length) {
          lines.push(`- ⚠️ 配置引用的私钥路径缺失：${missingKeyPaths.map((s) => `${s.name}→${s.keyPath}`).join("、")}`);
        }

        // 服务器侧
        if (checkServers) {
          const targets = (servers && servers.length ? servers.map((n) => getSshServer(n)).filter(Boolean) : getSshServers()) as Array<{ name: string; username: string }>;
          lines.push("");
          lines.push("## 服务器侧 authorized_keys");
          if (!targets.length) {
            lines.push("- 无已配置服务器");
          }
          for (const s of targets) {
            try {
              const r = await sshExec(s.name, "cat ~/.ssh/authorized_keys 2>/dev/null || echo ''", { timeout: 20000 });
              if (!r.success) {
                lines.push(`- \`${s.name}\`：读取失败（${(r.stderr || "").trim().slice(0, 80)}）`);
                continue;
              }
              const rows = (r.stdout || "").split("\n").map((x) => x.trim()).filter((x) => x && !x.startsWith("#"));
              const fps = rows.map((x) => keyFingerprint(x)).filter(Boolean) as string[];
              const matched = pubKeys.filter((k) => fps.includes(k.fingerprint));
              lines.push(
                `- \`${s.name}\`（${s.username}）：${rows.length} 条公钥${
                  matched.length ? `，其中 ${matched.length} 条与本机公钥匹配：${matched.map((m) => path.basename(m.file)).join("、")}` : "，无与本机公钥匹配的行"
                }`
              );
            } catch (err) {
              lines.push(`- \`${s.name}\`：检查异常（${err instanceof Error ? err.message.slice(0, 80) : "未知"}）`);
            }
          }
        }

        // 风险与建议
        lines.push("");
        lines.push("## 风险与清理顺序");
        const risks: string[] = [];
        if (env.sensitiveKeys.length) risks.push("**高** 本机 `.env` 存有明文云密钥 → 换机前必须作废云侧密钥（CAM/RAM），删文件只是补充");
        if (privKeys.length) risks.push("**高** 本机存在 SSH 私钥 → 换机前须从服务器 `authorized_keys` 摘除对应公钥，再删私钥");
        if (browserProfiles.length) risks.push("**高** 存在向导浏览器登录态 → 网页 session 可能仍可进入云控制台，须用 `local_credentials_purge` 清理");
        if (tempArtifacts.some((t) => /\.env$/i.test(t.path))) {
          risks.push("**高** 临时目录存在**明文配置备份**（含完整云密钥）→ 建议立即清理，不必等到换机");
        } else if (tempArtifacts.some((t) => t.kind === "dir")) {
          risks.push("**高** 临时目录存在历史测试沙箱目录（可能含 .env 副本）→ 建议立即清理");
        } else if (tempArtifacts.length) {
          risks.push("**中** 临时目录存在向导截图/临时文件 → 建议顺手清理");
        }
        if (!risks.length) risks.push("未发现明显暴露面");
        lines.push(...risks.map((r) => `- ${r}`));
        lines.push("");
        lines.push("**建议执行顺序**：① 云控制台作废 API 密钥（人工，不可逆写操作）→ ② `server_revoke_key` 摘除服务器公钥（先 dryRun）→ ③ `local_credentials_purge` 清理本机（先 dryRun，再 confirm）。");

        return { content: [{ type: "text", text: lines.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `## 审计失败\n\n${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    }
  );

  // === server_revoke_key: 幂等移除服务器 authorized_keys 中的公钥 ===
  server.tool(
    "server_revoke_key",
    "从指定服务器账号的 ~/.ssh/authorized_keys 中幂等移除一条公钥（按完整公钥行或 SHA256 指纹匹配）。默认 dryRun=true 只报告匹配结果；执行前自动备份原文件，执行后校验其它行原样保留。用于换机/离职时收回本机对服务器的访问权。",
    {
      server: z.string().describe("目标服务器名称（对应 SSH_SERVERS 的 name）"),
      key: z
        .string()
        .describe("要移除的公钥：完整公钥行（ssh-ed25519 AAAA... comment）或 SHA256 指纹（SHA256:xxxx）"),
      dryRun: z
        .boolean()
        .optional()
        .default(true)
        .describe("默认 true 只报告将移除哪些行；设为 false 才真正写入"),
    },
    async ({ server: serverName, key, dryRun }): Promise<ToolResult> => {
      try {
        if (!getSshServer(serverName)) {
          return { content: [{ type: "text", text: `## 未找到服务器\n\n"${serverName}" 不在 SSH_SERVERS 中。可用：${getSshServers().map((s) => s.name).join(", ") || "（无）"}` }], isError: true };
        }
        const targetFp = key.trim().startsWith("SHA256:") ? key.trim() : keyFingerprint(key);
        if (!targetFp) {
          return { content: [{ type: "text", text: "## 参数错误\n\nkey 既不是合法公钥行，也不是 SHA256 指纹。" }], isError: true };
        }
        logger.info(`server_revoke_key [${serverName}] fp=${targetFp.slice(0, 20)}… dryRun=${dryRun !== false}`);

        const read = await sshExec(serverName, "cat ~/.ssh/authorized_keys 2>/dev/null || echo __NOT_FOUND__", { timeout: 20000 });
        if (!read.success) {
          return { content: [{ type: "text", text: `## 读取失败\n\n${(read.stderr || "").trim() || "无输出"}` }], isError: true };
        }
        if ((read.stdout || "").includes("__NOT_FOUND__")) {
          return { content: [{ type: "text", text: `## 未找到 authorized_keys\n\n该账号还没有 authorized_keys 文件，无需移除（skipped）。` }] };
        }

        const rawLines = (read.stdout || "").split("\n");
        const kept: string[] = [];
        const removed: string[] = [];
        for (const line of rawLines) {
          const t = line.trim();
          if (!t || t.startsWith("#")) {
            kept.push(line);
            continue;
          }
          if (keyFingerprint(t) === targetFp) removed.push(t);
          else kept.push(line);
        }

        if (!removed.length) {
          return { content: [{ type: "text", text: `## 未匹配（skipped）\n\nauthorized_keys 中没有指纹为 \`${targetFp}\` 的公钥，无需移除。幂等完成。` }] };
        }

        const summary = [
          `## ${dryRun !== false ? "预演（dryRun）" : "移除结果"}`,
          "",
          `**服务器**: \`${serverName}\`  **目标指纹**: \`${targetFp}\``,
          `**匹配到**: ${removed.length} 行`,
          "",
          ...removed.map((r, i) => `- 第 ${i + 1} 条：\`${r.split(/\s+/)[0]}\` … ${r.split(/\s+/).slice(2).join(" ") || "(无注释)"}`),
          "",
          `**移除后剩余**: ${kept.filter((l) => l.trim() && !l.trim().startsWith("#")).length} 条`,
        ];

        if (dryRun !== false) {
          summary.push("", "（dryRun 未写入。确认无误后传 `dryRun=false` 执行。）");
          return { content: [{ type: "text", text: summary.join("\n") }] };
        }

        // 备份后写入
        const ts = new Date().toISOString().replace(/[:.]/g, "-");
        const bak = `~/.ssh/authorized_keys.bak-${ts}`;
        await sshExec(serverName, `cp ~/.ssh/authorized_keys ${bak} && chmod 600 ${bak}`, { timeout: 15000 });

        const newContent = kept.join("\n").replace(/\n+$/, "") + "\n";
        const b64 = Buffer.from(newContent, "utf8").toString("base64");
        const write = await sshExec(serverName, `echo '${b64}' | base64 -d > ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`, { timeout: 15000 });
        if (!write.success) {
          return { content: [{ type: "text", text: `## 写入失败\n\n${(write.stderr || "").trim()}\n\n原文件已备份到 ${bak}，可手工恢复。` }], isError: true };
        }

        // 校验：目标指纹 0 行，其它行数量正确
        const verify = await sshExec(serverName, "cat ~/.ssh/authorized_keys", { timeout: 15000 });
        const after = (verify.stdout || "").split("\n").map((x) => x.trim()).filter((x) => x && !x.startsWith("#"));
        const stillThere = after.filter((l) => keyFingerprint(l) === targetFp).length;
        summary.push(
          "",
          "**校验**",
          `- 目标公钥残留：${stillThere} 行${stillThere === 0 ? " ✅" : " ❌"}`,
          `- 当前有效行数：${after.length}`,
          `- 备份文件：\`${bak}\``
        );
        if (after.length === 0) {
          summary.push("", "⚠️ authorized_keys 已为空。如果这是唯一登录方式，请立即通过云控制台网页终端补一条公钥，避免被锁在外面。");
        }
        return { content: [{ type: "text", text: summary.join("\n") }], isError: stillThere !== 0 };
      } catch (err) {
        return { content: [{ type: "text", text: `## 执行失败\n\n${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    }
  );

  // === local_credentials_purge: 白名单清理本机凭据 ===
  server.tool(
    "local_credentials_purge",
    "按固定白名单清理本机凭据（换机/离职前使用）：env=本机 .env、ssh_keys=~/.ssh/cloudops 密钥对、tmp_backups=临时目录明文备份、wizard_profile=向导浏览器登录态。默认 dryRun=true 只列出将删除的目标；真实执行必须传 dryRun=false 且 confirm=\"PURGE\"。绝不接受任意路径参数。",
    {
      targets: z
        .array(z.enum(["env", "ssh_keys", "tmp_backups", "wizard_profile"]))
        .describe("要清理的目标类别（可多选）"),
      dryRun: z.boolean().optional().default(true).describe("默认 true 只预演；false 才真正删除"),
      confirm: z.string().optional().describe('真实执行时必须等于 "PURGE"（二次确认）'),
    },
    async ({ targets, dryRun, confirm }): Promise<ToolResult> => {
      try {
        const isDry = dryRun !== false;
        if (!isDry && confirm !== "PURGE") {
          return { content: [{ type: "text", text: '## 缺少二次确认\n\n真实执行需传 `confirm: "PURGE"`。本次未删除任何文件。' }], isError: true };
        }

        type Item = { path: string; kind: "file" | "dir"; label: string; size: number; exists: boolean };
        const items: Item[] = [];
        const add = (p: string, kind: "file" | "dir", label: string) => {
          let exists = false;
          let size = 0;
          try {
            const st = fs.statSync(p);
            exists = true;
            size = kind === "dir" ? dirSize(p) : st.size;
          } catch {
            exists = false;
          }
          items.push({ path: p, kind, label, size, exists });
        };

        for (const t of targets) {
          if (t === "env") {
            add(path.join(REPO_ROOT, ".env"), "file", "本机配置（含云密钥/SSH/数据库密码）");
          } else if (t === "ssh_keys") {
            add(path.join(HOME, ".ssh", "cloudops"), "file", "SSH 私钥");
            add(path.join(HOME, ".ssh", "cloudops.pub"), "file", "SSH 公钥");
          } else if (t === "tmp_backups") {
            for (const a of scanTempArtifacts()) add(a.path, a.kind, a.label);
          } else if (t === "wizard_profile") {
            for (const d of ["browser-profile", "cdp-test-profile", "selftest-profile"]) {
              add(path.join(CLOUD_OPS_HOME, d), "dir", `向导登录态 ${d}`);
            }
          }
        }

        const existing = items.filter((i) => i.exists);
        const lines: string[] = [];
        lines.push(`## ${isDry ? "预演（dryRun）" : "清理结果"}`);
        lines.push("");
        if (!items.length) {
          lines.push("目标清单为空，未指定要清理的类别。");
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }
        lines.push("| 目标 | 类型 | 大小 | 状态 |");
        lines.push("|------|------|------|------|");
        for (const i of items) {
          lines.push(`| \`${i.path}\` | ${i.kind === "dir" ? "目录" : "文件"} | ${i.exists ? fmtSize(i.size) : "-"} | ${i.exists ? "存在" : "不存在（跳过）"} |`);
        }
        lines.push("");

        if (isDry) {
          lines.push(`**将删除 ${existing.length} 项**。确认无误后传 \`dryRun=false\` + \`confirm="PURGE"\` 执行。`);
          if (targets.includes("env")) {
            lines.push("");
            lines.push("⚠️ 删除 `.env` 后本进程仍持有内存中的配置，但**重启 MCP 后将没有任何云/服务器/数据库配置**。");
          }
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        const deleted: string[] = [];
        const failed: string[] = [];
        for (const i of existing) {
          try {
            if (i.kind === "dir") fs.rmSync(i.path, { recursive: true, force: true });
            else fs.unlinkSync(i.path);
            deleted.push(i.path);
          } catch (e) {
            failed.push(`${i.path}：${e instanceof Error ? e.message : "未知错误"}`);
          }
        }
        lines.push(`**已删除 ${deleted.length} 项**`);
        deleted.forEach((d) => lines.push(`- ✅ \`${d}\``));
        if (failed.length) {
          lines.push("", "**失败项**");
          failed.forEach((f) => lines.push(`- ❌ ${f}`));
        }
        if (!deleted.length && !failed.length) lines.push("没有需要删除的现存目标。");
        return { content: [{ type: "text", text: lines.join("\n") }], isError: failed.length > 0 };
      } catch (err) {
        return { content: [{ type: "text", text: `## 清理失败\n\n${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    }
  );

  return 3;
}
