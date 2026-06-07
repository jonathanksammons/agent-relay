# Agent Relay — Implementation Plan

This plan tracks the phased build. Live status is mirrored in
`.agent-relay-build-state.json` at the repo root.

## Architecture at a glance

A pnpm monorepo with a provider-neutral orchestration core and pluggable adapters.

```
packages/
  shared            ids, time, structured logging, secret redaction, typed errors
  protocol          Zod schemas (the agent protocol A–I), enums, AgentProvider interface, validation+repair
  persistence       node:sqlite wrapper, migrations, repositories (authoritative runtime state)
  core              state machine, run controller, scheduler, role prompts, completion policy,
                    permission engine, context-free agent runner, Orchestrator (the §16 loop)
  verifier          deterministic command runner, log reduction, failure-signature detection
  git-manager       repo checks, run branches, checkpoints, diffs, restore, stash
  usage-manager     multi-source usage state, thresholds, manual overrides
  context-manager   compact, budgeted task-context bundle with protected sections
  provider-cli      shared CLI-adapter base + injectable spawner (for mocked-process tests)
  provider-claude   Claude Code adapter
  provider-codex    Codex adapter
  provider-fake     deterministic scriptable adapter for tests
apps/
  cli               command surface (init/doctor/start/status/pause/resume/cancel/providers/usage/config/audit/dashboard)
  daemon            long-lived localhost HTTP IPC runtime owner for active runs
  dashboard         local HTTP dashboard backed by daemon API state and controls
```

## Phases

- **Phase 1 — Foundation (DONE):** monorepo, protocol schemas, SQLite persistence + migrations,
  durable state machine, fake provider, verifier, git manager, and tests.
- **Phase 2 — Adapters (DONE for logic):** Claude + Codex CLI adapters on a shared base with
  executable readiness, cached authentication readiness for persisted CLI sessions, provider
  availability, usage-warning capture, error classification, streaming events, cancellation,
  timeout. Exercised with mocked processes. `doctor` command.
- **Phase 3 — Routing (DONE):** usage manager (multi-source, labeled), usage-aware scheduler,
  role reversal with checkpoint + RoleTransfer, context compaction, failure-signature detection.
- **Phase 4 — UI (DONE for MVP):** CLI run control + audit implemented. Local web dashboard
  implemented with repository/goal entry, run state, task board, acceptance criteria, usage
  labels and overrides, role-switch history, verification/finding/deferred-audit views, final
  report display, and pause/resume/cancel controls. Long-lived local daemon implemented with
  localhost IPC, token auth, PID/runtime files, repository locks, leases, and restart recovery.
- **Phase 5 — Validation/docs (DONE for core):** end-to-end fake-provider run, documentation,
  Windows verification.

## Known gaps / honest status

- The web **dashboard** is intentionally lightweight local HTTP/HTML, not a large front-end
  application or packaged desktop shell.
- The **daemon** is a local per-repository process, not an installed Windows Service or tray app.
  `daemon run` is the reliable foreground mode; `daemon start` launches a detached local process.
- Real Claude/Codex adapters are implemented against a documented non-interactive contract,
  tested with mocked processes, and have an opt-in `validate-providers` dry-run/live command.
  Live validation is never part of `pnpm test`; it has been proven for Claude and Codex
  individually on this machine, and may still fail honestly when provider quota is unavailable.
  CLI flags are isolated in each adapter and overridable via env.
