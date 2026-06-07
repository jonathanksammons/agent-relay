# State machine

Implemented in `packages/core/src/state-machine.ts`. The transition table is the single
authority for legal moves; `RunController` persists every transition before the next action.

## States

`CREATED, ANALYZING, PLANNING, IMPLEMENTING, VERIFYING, REVIEWING, REPAIRING,
SWITCHING_AGENT, FINAL_VERIFYING, COMPLETED, COMPLETED_WITH_DEFERRED_AUDIT, BLOCKED,
PAUSED, FAILED, CANCELLED`

## Typical flow

```
CREATED → ANALYZING → PLANNING → IMPLEMENTING → VERIFYING → REVIEWING
REVIEWING → REPAIRING → VERIFYING            (actionable findings)
REVIEWING → IMPLEMENTING                     (next task)
REVIEWING → FINAL_VERIFYING                  (all tasks passed)
* → SWITCHING_AGENT → (IMPLEMENTING|REPAIRING|…)   (provider low/unavailable)
FINAL_VERIFYING → COMPLETED | COMPLETED_WITH_DEFERRED_AUDIT
any non-terminal → PAUSED | CANCELLED | FAILED     (operator/abnormal)
PAUSED → (resume into the prior working state)
```

## Rules

- Terminal states (`COMPLETED`, `COMPLETED_WITH_DEFERRED_AUDIT`, `FAILED`, `CANCELLED`) have no
  outgoing transitions.
- `PAUSED`/`CANCELLED`/`FAILED` are reachable from any non-terminal state.
- Self-transitions are illegal.
- Each persisted transition records: run id, prior/next state, timestamp, reason, active agent,
  active role, task id (when applicable), checkpoint ref (when applicable), and related event ids.

## Crash recovery

Because the transition is written **before** the action, the last durable state is authoritative
after a restart. `Store.listResumableRuns()` returns non-terminal runs for the daemon to resume.
Possibly-destructive operations are not auto-replayed unless explicitly idempotent.
Covered by `packages/persistence/test/store.test.ts` and `packages/core/test/state-machine.test.ts`.
