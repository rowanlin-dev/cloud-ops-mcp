#!/usr/bin/env node
/**
 * CloudOps MCP - 清除本机数据（离职 / 换设备场景）
 *
 * 职责：列出并（在显式确认后）删除本工具留在**本机**的敏感数据。
 * 边界：
 *   - 只删白名单路径，绝不递归删仓库、home 或系统目录；
 *   - 不联网、不上传、不调用任何云 API、不改动云账号资源；
 *   - 默认 dry-run；--confirm 才真删；--backup 先备份；
 *   - 可重复执行：目标不存在则跳过，不报错。
 *
 * CLI:
 *   node src/config-wizard/cleanup.cjs                 # 预览（默认，不删）
 *   node src/config-wizard/cleanup.cjs --backup        # 先备份小文件，再预览
 *   node src/config-wizard/cleanup.cjs --confirm       # 真正删除
 *   node src/config-wizard/cleanup.cjs --confirm --backup
 *
 * 被 server.cjs 以 require 方式复用（preview() / remove()），避免两处逻辑漂移。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const REPO_ROOT = path.join(__dirname, '..', '..');
const CLOUD_OPS_HOME = path.join(os.homedir(), '.cloud-ops-mcp');
const TMP_DIR = os.tmpdir();

/** 只允许这些精确路径 / 精确前缀，绝不传目录通配符 */
function buildTargets() {
  const targets = [];

  const addFile = (p, label, sensitive = true) => {
    targets.push({ path: p, kind: 'file', label, sensitive });
  };
  const addDir = (p, label, sensitive = true) => {
    targets.push({ path: p, kind: 'dir', label, sensitive });
  };

  // 1. 仓库内的密钥与兜底步骤
  ['.env', '.env.local', '.env.production.local', '.env.development.local'].forEach(f => {
    addFile(path.join(REPO_ROOT, f), '本机配置（含云密钥 / SSH 凭据）');
  });
  addFile(path.join(REPO_ROOT, 'MANUAL_STEPS.md'), '手动步骤留痕（含子用户名与权限策略）');

  // 2. 浏览器登录态（持久化 profile，体积大，含 cookie）
  addDir(path.join(CLOUD_OPS_HOME, 'browser-profile'), '浏览器登录态（配置向导持久 profile）');
  addDir(path.join(CLOUD_OPS_HOME, 'cdp-test-profile'), 'CDP 测试 profile');
  addDir(path.join(CLOUD_OPS_HOME, 'selftest-profile'), '驱动自检专用 profile');

  // 2b. --backup 会把 .env 明文复制到 backup-<时间>/ 下。若这个目录不在白名单里，
  //     「离职前清除数据」就会在 home 目录留下一份完整密钥 —— 与目标直接矛盾。
  //     本次运行刚创建的备份要保留（用户主动要的），下一次清除会把它一并带走。
  try {
    fs.readdirSync(CLOUD_OPS_HOME, { withFileTypes: true }).forEach(d => {
      if (d.isDirectory() && /^backup-/.test(d.name)) {
        addDir(path.join(CLOUD_OPS_HOME, d.name), '清除前的明文配置备份（含云密钥）');
      }
    });
  } catch { /* 本机数据目录不存在则跳过 */ }

  // 3. 向导生成的临时文件（系统临时目录，精确前缀）
  try {
    const names = fs.readdirSync(TMP_DIR);
    names.forEach(n => {
      if (!/^cloudops-/.test(n)) return;
      if (!/\.(png|env|json|log)$/i.test(n)) return;
      addFile(path.join(TMP_DIR, n), '向导临时文件（截图 / 配置备份 / 自动结果）');
    });
  } catch { /* 临时目录不可读则跳过 */ }

  // 4. 仓库根目录的日志
  try {
    fs.readdirSync(REPO_ROOT).forEach(n => {
      if (/\.log$/i.test(n)) addFile(path.join(REPO_ROOT, n), '运行日志', false);
    });
  } catch { /* 忽略 */ }

  return targets;
}

function describe(t) {
  let exists = false;
  let size = 0;
  try {
    const st = fs.statSync(t.path);
    exists = true;
    if (st.isDirectory()) {
      // 目录大小只做一层估算，避免递归遍历 194M profile 拖慢预览
      try {
        fs.readdirSync(t.path, { withFileTypes: true }).forEach(d => {
          try { size += fs.statSync(path.join(t.path, d.name)).size; } catch {}
        });
      } catch {}
      size = -1; // 标记为目录，前端用「目录」而非字节数展示
    } else {
      size = st.size;
    }
  } catch {}
  return { ...t, exists, size };
}

function preview() {
  const items = buildTargets().map(describe);
  return {
    dryRun: true,
    repoRoot: REPO_ROOT,
    homeDir: CLOUD_OPS_HOME,
    tmpDir: TMP_DIR,
    items,
    presentCount: items.filter(i => i.exists).length,
    note: '仅列出将清理的本机数据；仓库源码、依赖、git 历史与云账号资源均不受影响。清除前的明文备份目录（若存在）会一并删除。',
  };
}

/** 备份小文件（profile 目录太大，只记录路径不复制） */
function backupTargets(items) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(CLOUD_OPS_HOME, 'backup-' + stamp);
  fs.mkdirSync(dest, { recursive: true });
  const saved = [];
  const skipped = [];
  items.forEach(i => {
    if (!i.exists) return;
    if (i.kind === 'dir') { skipped.push(i.path); return; }
    try {
      fs.copyFileSync(i.path, path.join(dest, path.basename(i.path)));
      saved.push(i.path);
    } catch { skipped.push(i.path); }
  });
  return { dest, saved, skipped };
}

function remove(opts = {}) {
  const p = preview();
  const backup = opts.backup ? backupTargets(p.items) : null;
  const removed = [];
  const failed = [];
  p.items.forEach(i => {
    if (!i.exists) return;
    try {
      fs.rmSync(i.path, { recursive: i.kind === 'dir', force: true });
      removed.push(i.path);
    } catch (e) {
      failed.push({ path: i.path, reason: e.code || 'unknown' });
    }
  });
  return {
    success: failed.length === 0,
    dryRun: false,
    removed,
    failed,
    skippedMissing: p.items.filter(i => !i.exists).length,
    backup,
    note: failed.length
      ? '部分文件可能仍被浏览器或编辑器占用，关闭相关程序后重跑即可（可重复执行）。'
      : '本机保存的密钥与浏览器登录态已清除；仓库代码未改动，云账号资源未改动。',
  };
}

module.exports = { preview, remove, buildTargets };

// ─── CLI ────────────────────────────────────────────────────────────────────
if (require.main === module) {
  const argv = process.argv.slice(2);
  const confirm = argv.includes('--confirm');
  const backup = argv.includes('--backup');

  if (!confirm) {
    const p = preview();
    console.log('=== 清除本机数据 · 预览（未删除任何内容）===\n');
    console.log(`仓库: ${p.repoRoot}`);
    console.log(`本机数据目录: ${p.homeDir}`);
    console.log(`临时目录: ${p.tmpDir}\n`);
    p.items.forEach(i => {
      if (!i.exists) return;
      const size = i.kind === 'dir' ? '目录' : `${i.size} B`;
      console.log(`  [将删除] ${i.label}  (${size})`);
      console.log(`           ${i.path}`);
    });
    console.log(`\n共 ${p.presentCount} 项。${p.note}`);
    if (backup) {
      const b = backupTargets(p.items);
      console.log(`\n已备份 ${b.saved.length} 个小文件到: ${b.dest}`);
      console.log('注意：备份目录里是明文密钥，请妥善保管；下次执行 npm run clean -- --confirm 会把它一并清除。');
      if (b.skipped.length) console.log(`目录未复制（体积大），仅记录路径: ${b.skipped.join(', ')}`);
    }
    console.log('\n确认无误后执行： npm run clean -- --confirm');
    console.log('建议先备份：     npm run clean -- --confirm --backup');
    process.exit(0);
  }

  const r = remove({ backup });
  console.log('=== 清除本机数据 · 执行结果 ===\n');
  if (r.backup) {
    console.log(`备份目录: ${r.backup.dest}（已备份 ${r.backup.saved.length} 个文件）`);
  }
  console.log(`已删除 ${r.removed.length} 项，跳过不存在 ${r.skippedMissing} 项，失败 ${r.failed.length} 项。`);
  r.removed.forEach(p => console.log(`  [已删除] ${p}`));
  r.failed.forEach(f => console.log(`  [失败] ${f.path} (${f.reason})`));
  console.log(`\n${r.note}`);
  process.exit(r.success ? 0 : 1);
}
