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
```

Covered by `packages/persistence/test/store.test.ts` (transitions persist; resumable runs after
reopen; terminal runs excluded) and `packages/git-manager/test/git-manager.test.ts`
(checkpoint/restore).
