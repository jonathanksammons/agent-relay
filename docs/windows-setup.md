# Windows setup

Agent Relay is built Windows-first and verified on Windows 11 with Node 24 and pnpm 10.

## Prerequisites

- **Node.js 22+** — provides the built-in `node:sqlite` (no native build, no `better-sqlite3`).
- **pnpm 10+** — `npm i -g pnpm`.
- **Git for Windows**.
- **Claude Code CLI** and/or **Codex CLI** on `PATH` for real runs.

## Install & verify

```powershell
pnpm install
pnpm typecheck
pnpm test
node apps/cli/bin/agent-relay.mjs doctor
```

`doctor` reports Node/pnpm/git/SQLite, provider presence + auth, config, and shell behavior, with
actionable remediation for anything failing.

## PowerShell notes

- The CLI binary runs via `tsx`; no build step is required for local use.
- The verifier and git manager spawn processes safely on Windows: a shell is used so `.cmd` shims
  (`pnpm`, `npm`) resolve, and arguments are explicitly quoted to avoid the `shell:true`
  concatenation pitfall. On POSIX, processes are spawned directly without a shell.
- Use quoted absolute paths for `--repo`, e.g. `--repo "C:\Users\name\project"`.

## Authentication

Set the relevant env vars in your shell/profile (values are never read or logged by Agent Relay):

```powershell
$env:ANTHROPIC_API_KEY = "..."   # or use a logged-in Claude Code CLI
$env:OPENAI_API_KEY    = "..."   # or a logged-in Codex CLI
```
