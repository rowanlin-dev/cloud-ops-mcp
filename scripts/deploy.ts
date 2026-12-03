#!/usr/bin/env tsx
/**
 * 项目部署（deploy）— 可独立运行的通用部署脚本
 *
 * 定位
 *   把 deploy_project 工具的能力固化成**不依赖 Harness 也能跑**的脚本：
 *   默认 --plan 只探测与出计划；--apply 才真正拉取/构建/重启；结构化 JSON 输出，
 *   让编排层先看计划再决定，或在中途插入人工确认。
 *
 * 设计取舍
 *   1. 默认 --plan。git-pull 会先比对「本地 HEAD」与「远端目标分支」，无更新即
 *      整段跳过（skipped），不重复 build/restart —— 这正是 deploy_project 工具
 *      缺少的幂等判据。
 *   2. script / docker 方式用可选的 --check <命令> 做幂等判据：退出码 0 表示
 *      「已是目标状态」，跳过执行；不提供 --check 时默认每次执行（并明确标注）。
 *   3. 任何敏感值（token、密码）不从命令行读，只从环境变量或远端已有凭据取。
 *   4. --stop-before <stage> 留断点：detect / pull / build / restart。
 *
 * 用法
 *   npm run deploy -- --server srv --project-path /data/www/app --plan
 *   npm run deploy -- --server srv --project-path /data/www/app --apply \
 *     --method git-pull --branch main
 *   npm run deploy -- --server srv --project-path /data/www/app --apply \
 *     --method script --script-command 'bash deploy.sh' --check 'grep -q MARKER stamp'
 *   npm run deploy -- --server srv --project-path /data/www/app --apply \
 *     --method docker --check 'docker compose ps | grep -q Up'
 *
 * 退出码
 *   0 成功或幂等跳过   2 需人工决策（缺参数/目标不可达）   3 执行失败
 */

import { sshExec, listServerNames } from "../src/clients/ssh.js";

type Stage = "detect" | "pull" | "build" | "restart";
type Status = "done" | "skipped" | "failed" | "planned" | "needsDecision";

interface Action {
  id: string;
  stage: Stage;
  desc: string;
  status: Status;
  detail?: string;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && i + 1 < process.argv.length && !process.argv[i + 1].startsWith("--")) {
    return process.argv[i + 1];
  }
  return undefined;
}
function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

const SERVER = arg("server") || "";
const PROJECT = (arg("project-path") || "").replace(/\/+$/, "");
const MODE = flag("apply") ? "apply" : "plan";
const METHOD = arg("method") || "git-pull";
const BRANCH = arg("branch") || "main";
const SCRIPT_CMD = arg("script-command") || "";
const CHECK_CMD = arg("check") || "";
const BUILD_CMD = arg("build") || "npm install && npm run build";
const RESTART_CMD = arg("restart") || "pm2 restart app";
const SKIP_BUILD = flag("skip-build");
const SKIP_RESTART = flag("skip-restart");
const STOP_BEFORE = arg("stop-before") || "";
const JSON_OUT = flag("json");

const actions: Action[] = [];

function record(a: Action): Action {
  actions.push(a);
  if (!JSON_OUT) {
    const icon = a.status === "done" ? "+" : a.status === "skipped" ? "=" :
      a.status === "failed" ? "!" : a.status === "needsDecision" ? "?" : ".";
    console.error(`  [${icon}] ${a.desc}${a.detail ? ` — ${a.detail}` : ""}`);
  }
  return a;
}

/** cwd 用单引号包裹 + 内部单引号转义，避免路径空格/引号注入 */
function cq(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

async function exec(cmd: string, opts?: { cwd?: string; timeout?: number }) {
  const r = await sshExec(SERVER, cmd, { cwd: opts?.cwd, timeout: opts?.timeout });
  return { ok: r.success, out: (r.stdout || "").trim(), err: (r.stderr || "").trim(), exitCode: r.exitCode, duration: r.duration };
}

/** --check 判据：退出码 0 → 已在目标状态（跳过）；非 0 → 需要执行 */
async function checkSatisfied(): Promise<boolean | null> {
  if (!CHECK_CMD) return null;
  const r = await exec(CHECK_CMD, { cwd: PROJECT });
  return r.exitCode === 0;
}

async function detect(): Promise<{ reachable: boolean; isGit: boolean; head: string; os: string }> {
  const r = await exec("uname -s 2>/dev/null; cd " + cq(PROJECT) + " 2>/dev/null && { echo GIT=yes; echo HEAD=$(git rev-parse --short HEAD 2>/dev/null || echo NA); } || echo GIT=no");
  const os = (r.out.split("\n")[0] || "").trim();
  const isGit = r.out.includes("GIT=yes");
  const m = r.out.match(/HEAD=([^\s]+)/);
  return { reachable: r.ok, isGit, head: m ? m[1] : "N/A", os };
}

async function run(): Promise<number> {
  if (!SERVER || !PROJECT) {
    console.error("缺少 --server 或 --project-path。可用服务器：" + (listServerNames().join(", ") || "（无）"));
    return 2;
  }
  if (METHOD === "script" && !SCRIPT_CMD) {
    console.error("method=script 时必须提供 --script-command");
    return 2;
  }

  if (!JSON_OUT) {
    console.error(`\n目标: ${SERVER}:${PROJECT}`);
    console.error(`方式: ${METHOD}  模式: ${MODE === "plan" ? "只探测（不写）" : "实际执行"}\n`);
  }

  const st = await detect();
  if (!st.reachable) {
    record({ id: "detect", stage: "detect", desc: "无法访问服务器或项目路径不存在", status: "needsDecision", detail: "检查 --server / --project-path 与 SSH 凭据" });
    return finish(2);
  }
  if (!JSON_OUT) console.error(`探测: OS=${st.os} git=${st.isGit ? "是" : "否"} HEAD=${st.head}\n`);

  // ── pull ────────────────────────────────────────────────────────────────
  if (STOP_BEFORE === "pull") {
    record({ id: "stop.pull", stage: "pull", desc: "按 --stop-before 停在 pull 之前", status: "planned" });
    return finish(0);
  }
  let changed = false; // 是否有代码变化，决定是否 build/restart
  if (METHOD === "git-pull") {
    if (!st.isGit) {
      record({ id: "pull", stage: "pull", desc: "项目目录不是 git 仓库，无法 git-pull", status: "needsDecision", detail: "换 method=script/docker 或初始化仓库" });
      return finish(2);
    }
    const local = st.head;
    const remote = await exec(`git ls-remote origin refs/heads/${BRANCH} 2>/dev/null | awk '{print substr($1,1,7)}'`, { cwd: PROJECT });
    const remoteHead = remote.out.split("\n")[0] || "";
    if (!remoteHead) {
      record({ id: "pull", stage: "pull", desc: `远端 origin/${BRANCH} 不存在或不可达`, status: "needsDecision", detail: "检查 --branch 与 origin 配置" });
      return finish(2);
    }
    if (local === remoteHead) {
      record({ id: "pull", stage: "pull", desc: `代码已是最新 ${local}（=origin/${BRANCH}），跳过`, status: "skipped" });
      changed = false;
    } else {
      record({ id: "pull", stage: "pull", desc: `拉取并重置到 origin/${BRANCH}（${local} → ${remoteHead || "?"}）`, status: MODE === "plan" ? "planned" : "done" });
      if (MODE === "apply") {
        const r = await exec(`git fetch origin ${BRANCH} && git reset --hard origin/${BRANCH}`, { cwd: PROJECT, timeout: 300000 });
        if (!r.ok) {
          record({ id: "pull", stage: "pull", desc: "git 拉取失败", status: "failed", detail: r.err });
          return finish(3);
        }
      }
      changed = true;
    }
  } else {
    // script / docker：用 --check 判据；无判据则记录为每次执行
    const sat = await checkSatisfied();
    if (sat === true) {
      record({ id: "pull", stage: "pull", desc: `--check 命中：已是目标状态，跳过 ${METHOD} 执行`, status: "skipped" });
      changed = false;
    } else {
      record({ id: "pull", stage: "pull", desc: CHECK_CMD ? `--check 未命中，执行 ${METHOD}` : `执行 ${METHOD}（未提供 --check，无法判断是否幂等）`, status: MODE === "plan" ? "planned" : "done", detail: CHECK_CMD ? undefined : "建议提供 --check 以实现幂等跳过" });
      changed = true;
    }
  }

  // ── build ───────────────────────────────────────────────────────────────
  if (STOP_BEFORE === "build") {
    record({ id: "stop.build", stage: "build", desc: "按 --stop-before 停在 build 之前", status: "planned" });
    return finish(0);
  }
  if (SKIP_BUILD || (METHOD === "script") || (METHOD === "docker")) {
    record({ id: "build", stage: "build", desc: `${METHOD} 方式或 --skip-build，跳过独立构建`, status: "skipped" });
  } else if (!changed && MODE === "apply") {
    record({ id: "build", stage: "build", desc: "代码无变化，跳过构建", status: "skipped" });
  } else {
    record({ id: "build", stage: "build", desc: `构建: ${BUILD_CMD}`, status: MODE === "plan" ? "planned" : "done" });
    if (MODE === "apply") {
      const r = await exec(BUILD_CMD, { cwd: PROJECT, timeout: 600000 });
      if (!r.ok) {
        record({ id: "build", stage: "build", desc: "构建失败", status: "failed", detail: r.err || r.out.slice(-300) });
        return finish(3);
      }
    }
  }

  // ── restart ─────────────────────────────────────────────────────────────
  if (STOP_BEFORE === "restart") {
    record({ id: "stop.restart", stage: "restart", desc: "按 --stop-before 停在 restart 之前", status: "planned" });
    return finish(0);
  }
  if (SKIP_RESTART || (METHOD === "script") || (METHOD === "docker")) {
    record({ id: "restart", stage: "restart", desc: `${METHOD} 方式自带服务管理或 --skip-restart，跳过`, status: "skipped" });
  } else if (!changed && MODE === "apply") {
    record({ id: "restart", stage: "restart", desc: "代码无变化，跳过重启", status: "skipped" });
  } else {
    record({ id: "restart", stage: "restart", desc: `重启: ${RESTART_CMD}`, status: MODE === "plan" ? "planned" : "done" });
    if (MODE === "apply") {
      const r = await exec(RESTART_CMD, { cwd: PROJECT, timeout: 120000 });
      record({ id: "restart", stage: "restart", desc: `重启命令已执行（退出码 ${r.exitCode}）`, status: r.ok ? "done" : "needsDecision", detail: r.ok ? undefined : r.err });
      if (!r.ok) return finish(2);
    }
  }

  return finish(0);
}

function finish(code: number): number {
  const n = (s: Status) => actions.filter((a) => a.status === s).length;
  const summary = { done: n("done"), skipped: n("skipped"), planned: n("planned"), needsDecision: n("needsDecision"), failed: n("failed") };
  if (JSON_OUT) {
    process.stdout.write(JSON.stringify({ server: SERVER, project: PROJECT, method: METHOD, mode: MODE, actions, summary, exitCode: code }, null, 2) + "\n");
  } else {
    console.error(`\n汇总: 执行 ${summary.done} / 跳过 ${summary.skipped} / 计划 ${summary.planned} / 待决策 ${summary.needsDecision} / 失败 ${summary.failed}`);
    console.error(code === 0 ? "结论: 已达成目标状态。\n" : code === 2 ? "结论: 需人工确认（见 [?]）。\n" : "结论: 失败，未继续。\n");
  }
  return code;
}

run().then((code) => process.exit(code)).catch((e) => {
  console.error("\n执行中断: " + (e instanceof Error ? e.message : String(e)));
  process.exit(3);
});
