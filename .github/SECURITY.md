# Security Policy

## Supported versions

| Version | Supported |
|---------|-----------|
| 1.1.x   | ✅ |
| 1.0.x   | ⚠️ critical fixes only |
| < 1.0   | ❌ |

## Reporting a vulnerability

**Do not open a public issue for security problems.**

Preferred channel — GitHub private advisory:

1. Go to <https://github.com/rowanlin-dev/cloud-ops-mcp/security/advisories/new>
2. Describe the issue, the affected tool / file, and a minimal reproduction.

Alternative: open a **minimal** public issue that only says "I'd like to report a security issue, please contact me" — never include exploit details, credentials, or hostnames.

### What to include

- Affected version / commit hash
- The tool or module involved (`server_exec`, `db_query`, `cdn_refresh`, config wizard, …)
- Impact: what an attacker gains (arbitrary command execution, credential disclosure, SSRF, …)
- Steps to reproduce, with **all secrets replaced by placeholders**

### Response expectations

This is a single-maintainer project. Realistic targets:

| Stage | Target |
|-------|--------|
| Acknowledge | within 7 days |
| Triage + severity assessment | within 14 days |
| Fix released | depends on severity — critical issues are prioritised ahead of any feature work |

You will be credited in the advisory and CHANGELOG unless you ask otherwise.

## Threat model — what this project *is*

CloudOps MCP Server is a **local stdio MCP server** that runs on your own machine, with **your own credentials**, acting **on your own servers**. It is not a hosted service and has no multi-tenant boundary.

Consequences worth understanding before you deploy it:

- **The AI client is fully trusted.** Anything the connected agent can be convinced to do (prompt injection from a log file, a README, a web page it read) is something this server may then execute over SSH. Run it with a least-privilege cloud sub-account and a non-root SSH user where possible.
- **`server_exec` executes real shell commands.** It ships with a dangerous-command guard (`src/utils/audit.ts`) that blocks patterns such as `rm -rf /`, `dd of=/dev/*`, `mkfs*`, `shutdown`/`reboot`, and fork bombs, and appends every invocation (including blocked ones) to `~/.cloud-ops-mcp/audit.log`. The guard is **pattern-based, not a sandbox** — it can be bypassed by an authorised agent passing `force: true`, and it will not catch every destructive command. Treat it as a seatbelt, not a jail.
- **Credentials live in `.env` on disk.** Prefer a dedicated RAM/CAM sub-user with narrow policies. Set `chmod 600 .env`. Rotate keys periodically.

## If you accidentally committed a secret

1. **Rotate the credential immediately** in the cloud console (Alibaba Cloud RAM / Tencent Cloud CAM). This is the only step that actually fixes the exposure.
2. Remove it from the working tree and add the path to `.gitignore`.
3. If it was pushed: rewrite history (`git filter-repo` or BFG) and force-push, then tell anyone who may have pulled. Assume the value is already compromised — rotation in step 1 is what protects you.
4. Open a private advisory so the maintainer can help audit whether other files are affected.

## Scope notes

In scope: remote code execution via tool inputs, credential leakage in logs / error messages, auth bypass in the config wizard's local HTTP endpoints, dependency vulnerabilities reachable from the MCP surface, injection into CDN / DNS / database operations.

Out of scope: issues that require an already-compromised local machine or an already-leaked `.env`; vulnerabilities in third-party cloud SDKs (report upstream, but do tell us); missing hardening that is already documented above as a known design trade-off.
