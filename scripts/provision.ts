#!/usr/bin/env tsx
/**
 * 服务器环境准备（provision）
 *
 * 定位
 *   把「检测服务器环境 → 缺什么装什么 → 建库建用户 → 至少一次幂等」这条路径
 *   固化成**可独立运行**的脚本：不依赖 Harness 也能跑完；同时输出结构化 JSON，
 *   让 Harness 能先看计划再决定做不做、或在中途插入人工确认。
 *
 * 设计取舍（为什么这么写）
 *   1. 默认 --plan：只探测、只出计划、不写任何东西。Harness 可以先读结果再决策。
 *   2. 每个动作都有「已存在」判据：存在且符合预期 → skipped，不重复执行。
 *   3. 「存在但不符合预期」不擅自修改，标记 needsDecision 并以退出码 2 结束，
 *      由人或 Harness 显式加 --rotate-password 才动。典型例子：
 *      MySQL 的 CREATE USER IF NOT EXISTS 在用户已存在时**不会更新密码**，
 *      静默重跑会得到「脚本说成功、应用却连不上」。
 *   4. 不接收命令行密码（会进 ps 与 shell 历史），只从环境变量读。
 *   5. --stop-before <stage> 给人/编排层留断点，可与 --apply 组合做分步执行。
 *
 * 用法
 *   npm run provision -- --server <名字> --plan
 *   npm run provision -- --server <名字> --apply --components node,docker,mysql
 *   npm run provision -- --server <名字> --apply --components mysql \
 *     --db-name app_db --db-user app_user --db-password-env DB_PW
 *   npm run provision -- --server <名字> --apply --components mysql --rotate-password
 *
 * 退出码
 *   0 全部达成（含「已存在，跳过」）
 *   2 需要人决策（存在但状态不符、缺少必要参数）
 *   3 执行失败
 */

import { sshExec } from "../src/clients/ssh.js";
import { listServerNames } from "../src/clients/ssh.js";

type Stage = "detect" | "node" | "docker" | "mysql";
type Status = "created" | "updated" | "skipped" | "failed" | "planned" | "needsDecision";

interface Action {
  id: string;
  stage: Stage;
  desc: string;
  status: Status;
  detail?: string;
}

interface DetectResult {
  os: string;
  kernel: string;
  sudo: boolean;
  memMB: number;
  diskFree: string;
  node: string;
  npm: string;
  docker: string;
  compose: string;
  mysql: string;
  mysqld: string;
  dockerInGroup: boolean;
}

const IDENT_RE = /^[A-Za-z0-9_]{1,64}$/;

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
const MODE = flag("apply") ? "apply" : "plan";
const COMPONENTS = (arg("components") || "node,docker,mysql")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean) as Stage[];
const STOP_BEFORE = arg("stop-before") || "";
const JSON_OUT = flag("json");
const ROTATE = flag("rotate-password");
const DB_NAME = arg("db-name") || "";
const DB_USER = arg("db-user") || "";
const DB_PWD_ENV = arg("db-password-env") || "";
const DB_HOST = arg("db-host") || "127.0.0.1";

const actions: Action[] = [];

function record(a: Action): Action {
  actions.push(a);
  if (!JSON_OUT) {
    const icon =
      a.status === "created" ? "+" : a.status === "updated" ? "~" : a.status === "skipped" ? "=" :
      a.status === "failed" ? "!" : a.status === "needsDecision" ? "?" : ".";
    console.error(`  [${icon}] ${a.desc}${a.detail ? ` — ${a.detail}` : ""}`);
  }
  return a;
}

/** 远端执行，失败直接抛出可读错误（后续动作不应在坏状态下继续） */
async function exec(cmd: string, timeout = 600000): Promise<{ ok: boolean; out: string; err: string }> {
  const r = await sshExec(SERVER, cmd, { timeout });
  return { ok: r.success, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
}

async function must(cmd: string, what: string, timeout?: number): Promise<string> {
  const r = await exec(cmd, timeout);
  if (!r.ok) throw new Error(`${what} 失败：${r.err || r.out || "无输出"}`);
  return r.out;
}

function q(s: string): string {
  // 只用于已通过 IDENT_RE 校验的标识符
  return `'${s}'`;
}

// ─── 探测 ───────────────────────────────────────────────────────────────────

async function detect(): Promise<DetectResult> {
  const script = [
    '. /etc/os-release 2>/dev/null; echo "OS=$PRETTY_NAME"',
    'echo "KERNEL=$(uname -r)"',
    'echo "SUDO=$(sudo -n true 2>/dev/null && echo yes || echo no)"',
    'echo "MEM=$(free -m 2>/dev/null | awk \'/Mem:/{print $2}\')"',
    'echo "DISK=$(df -h / 2>/dev/null | awk \'NR==2{print $4}\')"',
    'echo "NODE=$(command -v node >/dev/null 2>&1 && node -v || echo none)"',
    'echo "NPM=$(command -v npm >/dev/null 2>&1 && npm -v || echo none)"',
    'echo "DOCKER=$(command -v docker >/dev/null 2>&1 && docker --version | cut -d, -f1 || echo none)"',
    'echo "COMPOSE=$(docker compose version --short 2>/dev/null || echo none)"',
    'echo "MYSQL=$(command -v mysql >/dev/null 2>&1 && mysql --version | sed \'s/.*Distrib //;s/,.*//\' || echo none)"',
    'echo "MYSQLD=$(systemctl is-active mysql 2>/dev/null || echo none)"',
    'echo "DOCKERGRP=$(id -nG 2>/dev/null | tr " " "\\n" | grep -c "^docker$")"',
  ].join("; ");

  const out = await must(script, "环境探测");
  const kv: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) kv[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return {
    os: kv.OS || "unknown",
    kernel: kv.KERNEL || "unknown",
    sudo: kv.SUDO === "yes",
    memMB: Number(kv.MEM || 0),
    diskFree: kv.DISK || "unknown",
    node: kv.NODE || "none",
    npm: kv.NPM || "none",
    docker: kv.DOCKER || "none",
    compose: kv.COMPOSE || "none",
    mysql: kv.MYSQL || "none",
    mysqld: kv.MYSQLD || "none",
    dockerInGroup: Number(kv.DOCKERGRP || 0) > 0,
  };
}

// ─── node ───────────────────────────────────────────────────────────────────

async function planNode(s: DetectResult): Promise<void> {
  if (s.node !== "none" && s.npm !== "none") {
    record({ id: "node.install", stage: "node", desc: `Node.js 已安装 ${s.node} / npm ${s.npm}`, status: "skipped" });
    return;
  }
  record({ id: "node.install", stage: "node", desc: `安装 Node.js 与 npm（当前 node=${s.node}, npm=${s.npm}）`, status: MODE === "plan" ? "planned" : "created" });
  if (MODE === "plan") return;
  await must("sudo DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs npm", "安装 Node.js");
}

// ─── docker ─────────────────────────────────────────────────────────────────

async function planDocker(s: DetectResult): Promise<void> {
  if (s.docker === "none") {
    record({ id: "docker.install", stage: "docker", desc: "安装 docker.io 与 compose 插件", status: MODE === "plan" ? "planned" : "created" });
    if (MODE === "apply") {
      await must("sudo DEBIAN_FRONTEND=noninteractive apt-get install -y docker.io docker-compose-v2", "安装 Docker");
    }
  } else if (s.compose === "none") {
    record({ id: "docker.compose", stage: "docker", desc: "补装 compose 插件（docker 已有，compose 缺失）", status: MODE === "plan" ? "planned" : "created" });
    if (MODE === "apply") {
      await must("sudo DEBIAN_FRONTEND=noninteractive apt-get install -y docker-compose-v2", "安装 compose 插件");
    }
  } else {
    record({ id: "docker.install", stage: "docker", desc: `Docker 已安装 ${s.docker} / compose ${s.compose}`, status: "skipped" });
  }

  // 让当前登录用户免 sudo 使用 docker。已生效则跳过。
  if (s.dockerInGroup) {
    record({ id: "docker.group", stage: "docker", desc: "当前用户已在 docker 组", status: "skipped" });
  } else {
    record({ id: "docker.group", stage: "docker", desc: "把当前用户加入 docker 组（下次连接生效）", status: MODE === "plan" ? "planned" : "updated" });
    if (MODE === "apply") await must('sudo usermod -aG docker "$USER"', "加入 docker 组");
  }
}

// ─── mysql ──────────────────────────────────────────────────────────────────

async function mysqlQuery(sql: string): Promise<string> {
  // 用 root 的 socket 认证（sudo mysql），不涉及任何应用密码
  const r = await exec(`sudo mysql -N -B -e ${JSON.stringify(sql)}`);
  if (!r.ok) throw new Error(`执行 SQL 失败：${r.err || r.out}`);
  return r.out;
}

/** 用给定密码尝试登录，用来判断「用户存在但密码是否匹配」 */
async function canLoginAs(user: string, password: string): Promise<boolean> {
  // 密码通过环境变量传入远端进程，不出现在 SQL 文本里
  const cmd = `MYSQL_PWD=${JSON.stringify(password)} mysql -h ${DB_HOST} -u ${JSON.stringify(user)} -e 'SELECT 1' >/dev/null 2>&1 && echo OK || echo FAIL`;
  const r = await exec(cmd);
  return r.out.includes("OK");
}

async function planMysql(s: DetectResult): Promise<void> {
  // 1) 安装与启动
  if (s.mysql === "none") {
    record({ id: "mysql.install", stage: "mysql", desc: "安装 MySQL Server", status: MODE === "plan" ? "planned" : "created" });
    if (MODE === "plan") return;
    await must("sudo DEBIAN_FRONTEND=noninteractive apt-get install -y mysql-server", "安装 MySQL");
  } else {
    record({ id: "mysql.install", stage: "mysql", desc: `MySQL 已安装 ${s.mysql}`, status: "skipped" });
  }
  if (MODE === "apply" && s.mysqld !== "active") {
    await must("sudo systemctl enable --now mysql", "启动 MySQL");
    record({ id: "mysql.service", stage: "mysql", desc: "启动并设为开机自启", status: "updated" });
  } else {
    record({ id: "mysql.service", stage: "mysql", desc: `服务状态 ${s.mysqld}`, status: s.mysqld === "active" ? "skipped" : "planned" });
  }

  // 2) 库与用户（需要显式参数才做；否则明确回报「跳过 + 原因」）
  if (!DB_NAME || !DB_USER) {
    record({
      id: "mysql.schema", stage: "mysql",
      desc: "未提供 --db-name / --db-user，只做环境准备，不创建库与用户",
      status: "skipped",
      detail: "需要建库时补参数即可，脚本不会猜库名",
    });
    return;
  }
  if (!IDENT_RE.test(DB_NAME) || !IDENT_RE.test(DB_USER)) {
    record({ id: "mysql.schema", stage: "mysql", desc: "库名/用户名含非法字符", status: "needsDecision", detail: "只允许字母、数字、下划线" });
    return;
  }

  const password = DB_PWD_ENV ? process.env[DB_PWD_ENV] || "" : "";
  if (!password) {
    record({
      id: "mysql.password", stage: "mysql",
      desc: `未提供密码（--db-password-env ${DB_PWD_ENV || "<未指定>"} 为空）`,
      status: "needsDecision",
      detail: "密码只从环境变量读，避免进 ps / shell 历史",
    });
    return;
  }

  // 3) 数据库：存在即跳过
  const dbExists = (await mysqlQuery(`SHOW DATABASES LIKE ${q(DB_NAME)}`)).length > 0;
  if (dbExists) {
    record({ id: "mysql.database", stage: "mysql", desc: `数据库 ${DB_NAME} 已存在`, status: "skipped" });
  } else {
    record({ id: "mysql.database", stage: "mysql", desc: `创建数据库 ${DB_NAME}（utf8mb4）`, status: MODE === "plan" ? "planned" : "created" });
    if (MODE === "apply") {
      // 标识符已过 IDENT_RE 校验，用裸名；反引号会被远端 shell 当命令替换，且 0900 排序规则为 MySQL8 专有
      await mysqlQuery(`CREATE DATABASE IF NOT EXISTS ${DB_NAME} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    }
  }

  // 4) 账号：分「不存在 / 存在且密码匹配 / 存在但密码不匹配」三种
  const existsLocalhost = (await mysqlQuery(`SELECT COUNT(*) FROM mysql.user WHERE user=${q(DB_USER)} AND host='localhost'`)) !== "0";
  const existsTcp = (await mysqlQuery(`SELECT COUNT(*) FROM mysql.user WHERE user=${q(DB_USER)} AND host=${q(DB_HOST)}`)) !== "0";
  const exists = existsLocalhost && existsTcp;

  if (!exists) {
    record({ id: "mysql.user", stage: "mysql", desc: `创建账号 ${DB_USER}（localhost 与 ${DB_HOST} 两个主机）`, status: MODE === "plan" ? "planned" : "created" });
    if (MODE === "apply") {
      const pwd = JSON.stringify(password);
      await mysqlQuery(
        `CREATE USER IF NOT EXISTS ${q(DB_USER)}@'localhost' IDENTIFIED BY ${pwd};` +
        `CREATE USER IF NOT EXISTS ${q(DB_USER)}@${q(DB_HOST)} IDENTIFIED BY ${pwd};`
      );
    }
  } else {
    // 已存在：必须验证密码是否真的匹配。CREATE USER IF NOT EXISTS 不会改密码，
    // 直接跳过会造成「脚本报成功、应用连不上」。
    const matches = MODE === "plan" ? false : await canLoginAs(DB_USER, password);
    if (MODE === "plan") {
      record({ id: "mysql.user", stage: "mysql", desc: `账号 ${DB_USER} 已存在（密码匹配性需 apply 阶段验证）`, status: "skipped" });
    } else if (matches) {
      record({ id: "mysql.user", stage: "mysql", desc: `账号 ${DB_USER} 已存在且密码匹配`, status: "skipped" });
    } else if (ROTATE) {
      const pwd = JSON.stringify(password);
      await mysqlQuery(
        `ALTER USER ${q(DB_USER)}@'localhost' IDENTIFIED BY ${pwd};` +
        `ALTER USER ${q(DB_USER)}@${q(DB_HOST)} IDENTIFIED BY ${pwd};`
      );
      record({ id: "mysql.user", stage: "mysql", desc: `账号 ${DB_USER} 已存在但密码不匹配，已按 --rotate-password 重置`, status: "updated" });
    } else {
      record({
        id: "mysql.user", stage: "mysql", desc: `账号 ${DB_USER} 已存在，但给定密码无法登录`,
        status: "needsDecision",
        detail: "不会擅自改密码。确认要重置请加 --rotate-password",
      });
    }
  }

  // 5) 授权：重复执行无副作用，始终对齐
  if (MODE === "plan") {
    record({ id: "mysql.grant", stage: "mysql", desc: `授权 ${DB_USER} 仅有 ${DB_NAME} 权限`, status: "planned" });
  } else {
    await mysqlQuery(
      `GRANT ALL PRIVILEGES ON ${DB_NAME}.* TO ${q(DB_USER)}@'localhost';` +
      `GRANT ALL PRIVILEGES ON ${DB_NAME}.* TO ${q(DB_USER)}@${q(DB_HOST)};FLUSH PRIVILEGES;`
    );
    record({ id: "mysql.grant", stage: "mysql", desc: `已授权 ${DB_USER} 仅访问 ${DB_NAME}`, status: "updated" });
  }
}

// ─── 主流程 ─────────────────────────────────────────────────────────────────

async function main(): Promise<number> {
  if (!SERVER) {
    console.error("缺少 --server。可用服务器：" + (listServerNames().join(", ") || "（无）"));
    return 2;
  }

  if (!JSON_OUT) {
    console.error(`\n目标服务器: ${SERVER}`);
    console.error(`模式: ${MODE === "plan" ? "只探测（不写任何东西）" : "实际执行"}`);
    console.error(`组件: ${COMPONENTS.join(", ")}\n`);
  }

  const state = await detect();
  if (!JSON_OUT) {
    console.error("环境探测:");
    console.error(`  OS=${state.os} 内核=${state.kernel} 内存=${state.memMB}MB 可用磁盘=${state.diskFree}`);
    console.error(`  node=${state.node} npm=${state.npm} docker=${state.docker} compose=${state.compose}`);
    console.error(`  mysql=${state.mysql} 服务=${state.mysqld} sudo=${state.sudo ? "免密可用" : "需要密码"}\n`);
  }

  if (!state.sudo) {
    record({ id: "env.sudo", stage: "detect", desc: "当前用户没有免密 sudo，无法自动安装/建库", status: "needsDecision", detail: "请先配置 NOPASSWD 或改用手工" });
    return finish(state, 2);
  }

  for (const c of COMPONENTS) {
    if (STOP_BEFORE === c) {
      record({ id: `stop.${c}`, stage: c, desc: `按 --stop-before 停在 ${c} 之前`, status: "planned" });
      break;
    }
    if (c === "node") await planNode(state);
    else if (c === "docker") await planDocker(state);
    else if (c === "mysql") await planMysql(state);
  }

  const failed = actions.some((a) => a.status === "failed");
  const decision = actions.some((a) => a.status === "needsDecision");
  return finish(state, failed ? 3 : decision ? 2 : 0);
}

function finish(state: DetectResult, code: number): number {
  const summary = {
    created: actions.filter((a) => a.status === "created").length,
    updated: actions.filter((a) => a.status === "updated").length,
    skipped: actions.filter((a) => a.status === "skipped").length,
    planned: actions.filter((a) => a.status === "planned").length,
    needsDecision: actions.filter((a) => a.status === "needsDecision").length,
    failed: actions.filter((a) => a.status === "failed").length,
  };

  if (JSON_OUT) {
    process.stdout.write(JSON.stringify({ server: SERVER, mode: MODE, detected: state, actions, summary, exitCode: code }, null, 2) + "\n");
  } else {
    console.error(
      `\n汇总: 新建 ${summary.created} / 更新 ${summary.updated} / 跳过 ${summary.skipped} / ` +
      `计划 ${summary.planned} / 待决策 ${summary.needsDecision} / 失败 ${summary.failed}`
    );
    if (code === 0) console.error("结论: 已达成目标状态。\n");
    else if (code === 2) console.error("结论: 需要人工确认后才能继续（见上面 [ ? ] 项）。\n");
    else console.error("结论: 有步骤失败，未继续后续动作。\n");
  }
  return code;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error("\n执行中断: " + (e instanceof Error ? e.message : String(e)));
    process.exit(3);
  });
