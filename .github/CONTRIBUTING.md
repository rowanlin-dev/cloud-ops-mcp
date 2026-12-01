# Contributing to CloudOps MCP Server

Thanks for your interest. This project is a **single-maintainer MCP server** for Alibaba Cloud + Tencent Cloud operations, and contributions of any size are welcome — bug reports, docs fixes, new tools, new cloud providers.

> 中文说明：本仓库由个人维护，欢迎任何规模的贡献。提 PR 前请先开 issue 对齐方向，避免白做。

## Ways to contribute

| Type | How |
|------|-----|
| Bug report | Open an issue using the **Bug report** template. Include your MCP client + version, Node version, OS, and the tool name involved. |
| Feature request | Open an issue using the **Feature request** template. Describe the **scenario** first, the proposed tool signature second. |
| Code | Fork → branch → PR. See workflow below. |
| Docs | Typos, unclear steps, missing examples — PRs are welcome and merged fast. |
| Cloud provider support | See [Adding a new cloud provider](#adding-a-new-cloud-provider). |

## Development setup

```bash
git clone https://github.com/rowanlin-dev/cloud-ops-mcp.git
cd cloud-ops-mcp
npm install
cp .env.example .env      # then fill in your own credentials — never commit .env
npm run dev               # run the MCP server and watch logs
```

Requirements: **Node.js ≥ 18**. Runtime is [`tsx`](https://github.com/privatenumber/tsx) — there is **no build step**, `src/index.ts` runs directly.

### Useful scripts

| Command | Purpose |
|---------|---------|
| `npm run dev` | Start the MCP server (stdio) with logs |
| `npm run config` | Launch the optional browser-based config wizard |
| `npx tsx src/test-ssh.ts` | Smoke-test SSH connectivity |
| `npx tsx src/test-aliyun.ts` | Smoke-test Alibaba Cloud credentials |
| `npx tsx src/test-audit.ts` | Run the dangerous-command assessment self-test (23 cases) |

## Workflow

1. **Open an issue first** for anything non-trivial, so we agree on scope before you write code.
2. Branch from `main`: `feat/<topic>`, `fix/<topic>`, `docs/<topic>`, `refactor/<topic>`.
3. Keep commits small and conventional: `feat(server): ...`, `fix(cdn): ...`, `docs: ...`, `chore: ...`.
4. Make sure `npx tsx src/test-audit.ts` still passes if you touched the audit / command-execution path.
5. Open the PR against `main`. Fill in **what changed / why / how you tested it**.

## Design-first rule (project convention)

New features or non-trivial optimizations are documented **before** the code lands, under:

```
docs/designs/feature-designs/YYYYMMDD-<feat|fix|refactor|audit>-<topic>/
├── 01-需求与范围.md
├── 02-系统设计.md
├── 03-UI设计.md          # only when a UI is involved
├── 04-开发规划与验收.md
└── 05-测试报告.md        # after implementation
```

For a one-line typo fix this is obviously not required — use judgement, but say so in the PR description.

## Adding a new tool

1. Create or extend a module under `src/tools/` (`server.ts`, `deploy.ts`, `database.ts`, `file.ts`, `cloud.ts`, `dnscdn.ts`).
2. Export a `registerXxxTools(server: McpServer)` function; each tool must declare `description` and a Zod `inputSchema` with per-parameter `.describe()`.
3. Register it in `src/index.ts`.
4. Return the `ToolResult` shape (`{ content: [{ type: "text", text }] }`) — errors go through the existing `catch` pattern so the AI gets a readable message rather than a stack trace.
5. If the tool can execute or destroy something, **wire it through `src/utils/audit.ts`** (`assessCommand` + audit log) rather than calling SSH directly.
6. Add the tool to the README tool table and to `README.md → 工具详解` if it needs usage notes.

## Adding a new cloud provider

1. Add a client under `src/clients/` (follow `aliyun.ts` / `tencent.ts` for structure, including lazy `import()` and graceful degradation when the SDK is not installed).
2. Add the config type and parsing in `src/config.ts`.
3. Expose it in `src/tools/cloud.ts` (`list_instances` / `instance_info`).
4. Put new SDKs in `optionalDependencies` so the server still boots without them.

## Security rules (non-negotiable)

- **Never commit** `.env`, `keys/`, private key files, real AccessKey/SecretId, or production IPs. `.gitignore` covers the common cases; do not weaken it.
- Test files must read credentials from `process.env` with a placeholder fallback — see `src/test-aliyun.ts` for the pattern (方案 B).
- Do not add a tool that executes arbitrary shell as a side effect of a "read" operation.
- If you find a leaked secret, follow [SECURITY.md](./SECURITY.md).

## Code style

- TypeScript, ESM (`"type": "module"`), `.js` suffix in relative imports.
- Chinese is fine for user-facing messages and log text; keep identifiers and type names in English.
- No new heavyweight dependencies without discussion — this project is meant to stay `git clone && npm install` simple.
