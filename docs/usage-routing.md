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

## Role-failure fallback (reactive)

Role reversal above is *pre-emptive* (driven by usage status before a turn). **Role-failure
fallback** is *reactive*: when an assigned provider fails mid-turn with a recoverable
availability error — `provider_rate_limit`, `provider_usage_exhausted`, `provider_capacity`,
`provider_unavailable`, `provider_timeout`, or a lost auth session (`provider_auth`) — the
orchestrator (`invokeWithFallback`):

1. records the failure and puts the provider on **cooldown** (its reported reset is
   authoritative; otherwise exponential backoff) so it is not retried before reset;
2. persists the cooldown (usage snapshot + a shared `provider-cooldowns.json`) so it survives a
   restart and is visible to the dashboard and the validator;
3. recalculates routing and reassigns the role to the best remaining capable provider, recording
   a structured `RoleTransfer`;
4. continues without human intervention — completed implementation work is **not** restarted and
   verified acceptance criteria are preserved.

A protocol/defect failure (not an availability problem) is **not** treated as fallback — it is
handled by the normal one-shot repair path. If **no** capable provider remains, the run pauses
durably (`PAUSED`) with a checkpoint rather than looping.

## Self-review policy (cross-provider review)

Review prefers an **independent** provider (one that did not implement the work). Config
`review.{preferIndependentProvider, allowSameProviderFallback, requireIndependentProvider}`.

- If the independent reviewer hits a recoverable failure (e.g. Codex rate limit), it is put on
  cooldown and the role is reassigned.
- When no independent provider remains and `allowSameProviderFallback` is true, the **implementer
  reviews its own work** as a clearly-labelled fallback: a new REVIEWER execution is created (the
  implementation response is *not* reused as review evidence), the provider is instructed to hunt
  for defects rather than defend its work, the event is recorded as
  `reviewIndependence: same_provider_fallback` with review confidence lowered to **medium**, and
  the final report states it plainly. **Same-provider review is never described as independent
  review.** The deterministic verifier remains authoritative.
- Production runs do not block completion solely because independent review was unavailable
  (`requireIndependentProvider` defaults to false).

## Cooldown & reset

A provider-reported reset time is normalized, persisted, and blocks routing until it elapses.
With no reset time, an exponential backoff (`usage.cooldown.{baseSeconds, maxSeconds, multiplier}`)
is used. Cooldowns are not re-probed continuously; a manual `agent-relay providers check --force`
clears the cooldown and permits an immediate recheck.

Covered by `packages/core/test/fallback.test.ts`, `packages/usage-manager/test/cooldown.test.ts`,
and the strict/resilient validator tests in `apps/cli/test/validate-providers.test.ts`.
