/**
 * assessCommand 自检（可运行检查，坏了就失败）
 * 运行：npx tsx src/test-audit.ts
 */

import { assessCommand, type Risk } from "./utils/audit.js";

const cases: Array<[string, Risk]> = [
  // 危险命令
  ["rm -rf /", "danger"],
  ["rm -rf /*", "danger"],
  ["sudo rm -fr /", "danger"],
  ["rm -rf / --no-preserve-root", "danger"],
  ["dd if=/dev/zero of=/dev/sda", "danger"],
  ["mkfs.ext4 /dev/sdb1", "danger"],
  ["> /dev/sda", "danger"],
  ["shutdown -h now", "danger"],
  ["reboot", "danger"],
  [":(){ :|:& };:", "danger"],
  ["chmod -R 777 /", "danger"],
  ["> /etc/passwd", "danger"],
  // 正常命令
  ["ls -la", "safe"],
  ["docker ps", "safe"],
  ["cat /var/log/syslog", "safe"],
  ["git pull origin main", "safe"],
  ["tail -n 100 app.log", "safe"],
  // 警告命令
  ["rm -rf /tmp/xxx", "warn"],
  ["rm -r ./node_modules", "warn"],
  ["systemctl stop nginx", "warn"],
  ["killall node", "warn"],
  ["iptables -F", "warn"],
  ["drop table users", "warn"],
];

let pass = 0;
let fail = 0;
for (const [cmd, expect] of cases) {
  const r = assessCommand(cmd);
  const ok = r.risk === expect;
  if (ok) pass++;
  else fail++;
  console.log(
    `${ok ? "PASS" : "FAIL"} | 期望 ${expect.padEnd(6)} 实得 ${r.risk.padEnd(6)} | ${cmd}${
      r.reason ? "  (" + r.reason + ")" : ""
    }`
  );
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
