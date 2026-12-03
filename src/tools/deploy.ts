/**
 * 部署工具模块
 *
 * 提供项目部署能力：Git 拉取、构建、重启服务等
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sshExec } from "../clients/ssh.js";
import { getDeployConfig } from "../config.js";
import { logger } from "../utils/logger.js";
import type { ToolResult } from "../types.js";

/**
 * 注册所有部署工具
 */
export function registerDeployTools(server: McpServer): number {
  // === deploy_project: 部署项目到远程服务器 ===
  server.tool(
    "deploy_project",
    "将项目部署到远程服务器。支持 git pull、npm install、构建、PM2/Docker 重启，以及自定义脚本（script）部署",
    {
      server: z.string().describe("目标服务器名称"),
      projectPath: z
        .string()
        .describe("项目在服务器上的绝对路径，如 /data/www/myapp"),
      method: z
        .enum(["git-pull", "upload", "docker", "script"])
        .optional()
        .default("git-pull")
        .describe("部署方式: git-pull(拉取代码), upload(上传文件), docker(镜像更新), script(执行自定义脚本)"),
      scriptCommand: z
        .string()
        .optional()
        .describe("method=script 时的远程命令/脚本（在 projectPath 目录下执行），如 bash /tmp/deploy_backend.sh"),
      branch: z
        .string()
        .optional()
        .default("main")
        .describe("Git 分支名称（仅 git-pull 方式生效）"),
      buildCommand: z
        .string()
        .optional()
        .describe("构建命令，默认使用 .env 中 DEPLOY_BUILD_COMMAND 或 'npm install && npm run build'"),
      restartCommand: z
        .string()
        .optional()
        .describe("重启命令，默认使用 .env 中 DEPLOY_RESTART_COMMAND 或 'pm2 restart app'"),
      skipBuild: z
        .boolean()
        .optional()
        .default(false)
        .describe("跳过构建步骤"),
      skipRestart: z
        .boolean()
        .optional()
        .default(false)
        .describe("跳过重启步骤"),
      idempotent: z
        .boolean()
        .optional()
        .default(true)
        .describe("幂等部署（默认 true）：git-pull 时若本地 HEAD 已等于 origin/<branch>，跳过拉取/构建/重启，避免无变化也重启服务。传 false 可强制走完整流程"),
    },
    async ({
      server: serverName,
      projectPath,
      method,
      scriptCommand,
      branch,
      buildCommand,
      restartCommand,
      skipBuild,
      skipRestart,
      idempotent,
    }): Promise<ToolResult> => {
      try {
        const deployConfig = getDeployConfig();
        const build = buildCommand || deployConfig.buildCommand;
        const restart = restartCommand || deployConfig.restartCommand;

        if (method === "script" && (!scriptCommand || scriptCommand.trim() === "")) {
          return {
            content: [
              {
                type: "text",
                text: `## 部署失败\n\nmethod=script 时必填 \`scriptCommand\`（远程命令/脚本）。`,
              },
            ],
            isError: true,
          };
        }

        logger.info(`deploy_project [${serverName}]: ${method} -> ${projectPath}`);

        const steps: string[] = [];
        let stepResults: string[] = [];

        // Step 1: Get current version
        steps.push("获取当前版本");
        const currentHash = await sshExec(serverName, `cd ${projectPath} && git rev-parse --short HEAD 2>/dev/null || echo "N/A"`);
        const localHead = (currentHash.stdout || "N/A").trim();
        stepResults.push(`当前版本: \`${localHead}\``);

        // Step 2: Deploy by method
        if (method === "git-pull") {
          // 幂等判据：先比对本地 HEAD 与远端目标分支，无更新则整段跳过
          if (idempotent) {
            const remote = await sshExec(
              serverName,
              `cd ${projectPath} && git ls-remote origin refs/heads/${branch} 2>/dev/null | awk '{print substr($1,1,7)}'`
            );
            const remoteHead = (remote.stdout || "").trim().split("\n")[0] || "";
            if (!remoteHead) {
              return {
                content: [{ type: "text", text: `## 部署失败\n\n无法读取远端分支 \`origin/${branch}\`，请检查分支名与 origin 配置（避免误 reset）。` }],
                isError: true,
              };
            }
            if (localHead === remoteHead) {
              // 已是目标版本：不 fetch、不 reset、不 build、不 restart
              const text = [
                `## 已是最新版本（幂等跳过）`,
                "",
                `**服务器**: ${serverName}  **项目**: ${projectPath}`,
                `**版本**: \`${localHead}\` = \`origin/${branch}\``,
                "",
                "代码无更新，已跳过拉取、构建与重启（本次未对服务做任何改动）。",
                "如需强制走完整流程，传 `idempotent: false`。",
              ].join("\n");
              logger.info(`deploy_project [${serverName}]: up-to-date ${localHead}, skipped`);
              return { content: [{ type: "text", text }] };
            }
          }
          steps.push(`Git 拉取 (${branch})`);
          const fetch = await sshExec(serverName, `cd ${projectPath} && git fetch origin ${branch}`);
          const pull = await sshExec(serverName, `cd ${projectPath} && git reset --hard origin/${branch}`);

          if (!pull.success) {
            return {
              content: [{ type: "text", text: `## 部署失败\n\nGit 拉取失败：\n\`\`\`\n${pull.stderr}\n\`\`\`` }],
              isError: true,
            };
          }
          stepResults.push(`Git 拉取成功`);
        } else if (method === "script") {
          steps.push("执行自定义脚本");
          const scriptResult = await sshExec(
            serverName,
            `cd ${projectPath} && ${scriptCommand}`,
            { timeout: 300000 }
          );
          if (!scriptResult.success) {
            return {
              content: [
                {
                  type: "text",
                  text: `## 脚本部署失败\n\n**命令**: \`${scriptCommand}\`\n\n\`\`\`\n${scriptResult.stderr || scriptResult.stdout}\n\`\`\``,
                },
              ],
              isError: true,
            };
          }
          stepResults.push(
            `脚本执行成功 (${scriptResult.duration}ms):\n\`\`\`\n${scriptResult.stdout.slice(-500)}\n\`\`\``
          );
          skipBuild = true;
          skipRestart = true;
        } else if (method === "docker") {
          steps.push("Docker 容器更新");
          const compose = await sshExec(
            serverName,
            `cd ${projectPath} && docker compose pull && docker compose up -d --build`
          );
          if (!compose.success) {
            return {
              content: [{ type: "text", text: `## Docker 部署失败\n\n\`\`\`\n${compose.stderr || compose.stdout}\n\`\`\`` }],
              isError: true,
            };
          }
          stepResults.push(`Docker 更新成功: \n\`\`\`\n${compose.stdout.slice(0, 500)}\n\`\`\``);
          skipBuild = true;
          skipRestart = true;
        } else if (method === "upload") {
          steps.push("上传模式（需先通过 file_write 上传文件）");
          stepResults.push("请使用 file_write 工具先上传更新后的文件");
        }

        // Step 3: Build
        if (!skipBuild) {
          steps.push("构建项目");
          const buildResult = await sshExec(serverName, build, {
            cwd: projectPath,
            timeout: 120000,
          });

          if (!buildResult.success) {
            return {
              content: [
                {
                  type: "text",
                  text: `## 构建失败\n\n**命令**: \`${build}\`\n\n\`\`\`\n${buildResult.stderr || buildResult.stdout}\n\`\`\``,
                },
              ],
              isError: true,
            };
          }
          stepResults.push(
            `构建成功 (${buildResult.duration}ms):\n\`\`\`\n${buildResult.stdout.slice(-300)}\n\`\`\``
          );
        }

        // Step 4: Restart
        if (!skipRestart) {
          steps.push("重启服务");
          const restartResult = await sshExec(serverName, restart, {
            cwd: projectPath,
          });
          stepResults.push(
            restartResult.success
              ? `重启成功: \`${restart}\``
              : `重启命令已执行: \`${restart}\` (退出码: ${restartResult.exitCode})`
          );
        }

        // Step 5: Get new version
        const newHash = await sshExec(serverName, `cd ${projectPath} && git rev-parse --short HEAD 2>/dev/null || echo "N/A"`);

        const summary = [
          `## 部署完成`,
          ``,
          `**服务器**: \`${serverName}\``,
          `**项目路径**: \`${projectPath}\``,
          `**部署方式**: ${method}`,
          `**版本变更**: \`${currentHash.stdout}\` → \`${newHash.stdout}\``,
          ``,
          `### 步骤日志`,
          ...steps.map((s, i) => `**${i + 1}. ${s}**\n${stepResults[i] || ""}\n`),
        ].join("\n");

        return { content: [{ type: "text", text: summary }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 部署失败\n\n**错误**: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // === deploy_status: 查看部署状态 ===
  server.tool(
    "deploy_status",
    "查看远程服务器上的项目部署状态：Git 状态、PM2/Docker 进程、端口监听等",
    {
      server: z.string().describe("目标服务器名称"),
      projectPath: z.string().describe("项目在服务器上的路径"),
    },
    async ({ server: serverName, projectPath }): Promise<ToolResult> => {
      try {
        logger.info(`deploy_status [${serverName}]: ${projectPath}`);

        // 并行获取各项状态
        const [gitLog, gitStatus, pm2List, portListen] = await Promise.allSettled([
          sshExec(serverName, `cd ${projectPath} && git log --oneline -5`),
          sshExec(serverName, `cd ${projectPath} && git status --short`),
          sshExec(serverName, `pm2 list 2>/dev/null || echo "PM2 not installed"`),
          sshExec(serverName, `ss -tlnp 2>/dev/null | head -20 || netstat -tlnp 2>/dev/null | head -20`),
        ]);

        const getText = (r: PromiseSettledResult<unknown>) =>
          r.status === "fulfilled"
            ? (r.value as { stdout: string }).stdout || "_(无输出)_"
            : "_(查询失败)_";

        const text = [
          `## 部署状态: ${projectPath}  (${serverName})`,
          ``,
          `### Git 最近 5 次提交`,
          `\`\`\``,
          getText(gitLog),
          `\`\`\``,
          ``,
          `### Git 工作区变更`,
          `\`\`\``,
          getText(gitStatus) || "_(工作区干净)_",
          `\`\`\``,
          ``,
          `### PM2 进程列表`,
          `\`\`\``,
          getText(pm2List),
          `\`\`\``,
          ``,
          `### 端口监听`,
          `\`\`\``,
          getText(portListen),
          `\`\`\``,
        ].join("\n");

        return { content: [{ type: "text", text }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `## 查询部署状态失败\n\n${message}` }],
          isError: true,
        };
      }
    }
  );

  return 2;
}
