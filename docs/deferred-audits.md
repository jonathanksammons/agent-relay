# Deferred human verification & audits

Agent Relay never claims a visual/manual/human criterion "passed" when it was not observed.
Instead it **defers** them and records exactly how a human can verify each one.

## Modes (`autonomy.humanVerificationMode`)

- **required** — pause before a human-only/visual gate.
- **deferred** (default) — record a `DeferredAuditItem`, continue, allow completion, include exact
  audit instructions in the final report.
- **disabled** — omit from blocking logic, but still do not claim it passed.

A run can finish in `COMPLETED_WITH_DEFERRED_AUDIT`.

## Default completion policy

A run completes when: all implementation tasks closed; required build/tests/lint pass; no
unresolved critical or high-severity blocking findings; all automatically verifiable acceptance
criteria pass. Visual/manual checks may remain deferred; final human approval is not required.
Implemented in `packages/core/src/completion.ts`.

## What each deferred item captures (`DeferredAuditItem`)

- `criterionId`, `description`, `verificationType` (visual/manual/human)
- `reasonDeferred` — why it could not be automated
- `implementationEvidence` — what was built that should satisfy it
- `confidence` — how confident the system is it was implemented correctly
- `auditInstructions` — exact manual steps
- `relatedFiles` — files/scenes to inspect

## Examples

- **Unity:** gameplay feel, visible jitter, camera feel, scene appearance.
- **Blender:** visual quality, deformation/shading, animation aesthetics.
- **Web:** subjective layout quality, cross-device confirmation unavailable locally.

## Output

Written to `.agent-relay/reports/deferred-audit.md` and summarized in `final-report.md`; view via
`agent-relay audit --repo <path>`. Exercised end-to-end in `packages/core/test/e2e.test.ts`
(a `visual` criterion is deferred and never marked verified, while the `automated` one is).
