# Recovery & resume

## What is durable

`.agent-relay/state.sqlite` is authoritative for runtime state: runs, every state transition,
tasks, criteria, executions/events, verification results, findings, role transfers, deferred
audit items, checkpoints, and usage snapshots. The workspace JSON/JSONL files and `reports/`
provide a human- and agent-readable mirror.

## How resume works

1. Each state transition is written **before** the next action (`RunController.transition`).
2. After a crash/restart, the last persisted `RunState` is the truth.
3. `Store.listResumableRuns()` returns all non-terminal runs.
4. Possibly-destructive operations are **not** auto-replayed unless they are explicitly
   idempotent. Git checkpoints taken before risky transitions let a run roll back to a known-good
   point.
5. The daemon records identity, PID/runtime metadata, run leases, run operations, and
   repository locks. After restart it reacquires stale locks safely and records a
   `restart_reconcile` operation before continuing a resumable run.

## Daemon recovery

The long-lived daemon is the runtime owner of active runs. It binds to `127.0.0.1`,
uses a generated local token for mutation requests, writes runtime metadata under
`.agent-relay/daemon/`, and rejects duplicate startup while a live PID/runtime file exists.

`daemon run` is foreground mode for Windows-friendly supervision. `daemon start` launches
a detached local process and writes stdout/stderr to `.agent-relay/daemon/daemon.log`.

Repository locks are one-writer-per-repository. Read-only inspection can proceed while a
run is active, but a second writing run is rejected until the first completes, fails,
cancels, or the lock becomes stale after a crash.

## Git checkpoints

Before a role reversal (and other risky transitions) the orchestrator creates a local checkpoint
commit and records it in `git_checkpoints`. `GitManager.restoreCheckpoint(commit)` returns the
working tree to that point. No partial agent work is silently discarded — it is committed or
stashed first.

## Inspecting a run

```bash
node apps/cli/bin/agent-relay.mjs status --repo <path>            # active runs
node apps/cli/bin/agent-relay.mjs status --repo <path> --run <id> # one run
node apps/cli/bin/agent-relay.mjs audit  --repo <path>            # deferred audit report
node apps/cli/bin/agent-relay.mjs daemon status --repo <path>     # daemon health
```

Covered by `packages/persistence/test/store.test.ts` (transitions persist; resumable runs after
reopen; terminal runs excluded) and `packages/git-manager/test/git-manager.test.ts`
(checkpoint/restore). Daemon IPC/recovery/locking is covered by `apps/daemon/test/daemon.test.ts`.
