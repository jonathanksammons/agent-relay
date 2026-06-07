# Usage estimation & dynamic routing

## Usage is multi-source and labeled (never faked)

Exact subscription usage is frequently unavailable. `packages/usage-manager` combines, in
priority order: manual override → provider data → rate-limit headers → CLI warnings → local
estimates → unknown. Every `UsageState` carries `source`, `confidence`, and `updatedAt`. A local
estimate is **never** shown as an exact provider balance.

Status bands (configurable thresholds):

| status | default band |
|---|---|
| HEALTHY | > 40% (default config uses 30% constrained boundary) |
| CONSTRAINED | ≤ constrainedPercent |
| RESERVE | ≤ reservePercent |
| UNAVAILABLE | ≤ unavailablePercent or hard failure |
| UNKNOWN | no usable signal |

Manual controls per provider: `auto | healthy | constrained | reserve | unavailable`
(config `usage.claude.mode` / `usage.codex.mode`).

## Scoring (`packages/core/src/scheduler.ts`)

```
score = availability + roleSuitability + remainingUsage + recentSuccess
        − taskCost − repeatedFailurePenalty − protocolFailurePenalty ± reserveAdjust
```

- Preferred roles: Claude = planner/reviewer/failure-analyst/final-auditor;
  Codex = implementer/repairer. These are **preferences**, not restrictions.
- UNAVAILABLE providers are hard-excluded.
- A RESERVE provider is penalized for routine roles, but **preferred** for the purpose it is
  reserved for (`preserveReserveFor`, e.g. `final_audit`).

## Role reversal

When the active writer hits RESERVE/UNAVAILABLE (`shouldHandOff`), the Orchestrator:

1. stops assigning it new large work,
2. lets the current atomic step finish,
3. creates a Git checkpoint commit (`checkpointBeforeSwitch`),
4. generates a structured **RoleTransfer** (completed/remaining work, modified files, known
   failures, unresolved findings, checkpoint ref),
5. compacts context,
6. assigns the alternate agent and continues **without asking the user**.

Every role-transfer prompt injects, verbatim:

> "Continue the existing implementation. Do not restart the task. Do not replace working code
> solely because you prefer a different design. Preserve completed acceptance criteria. Address
> the documented remaining work and failures."

Tested in `packages/core/test/scheduler.test.ts` and the end-to-end run in
`packages/core/test/e2e.test.ts` (Codex → Claude reversal).
