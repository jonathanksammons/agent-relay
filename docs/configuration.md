# Configuration

Config lives at `.agent-relay/config.yaml` (created by `agent-relay init`). It is parsed and
validated by `AgentRelayConfig` (Zod) in `packages/core/src/config.ts`; unknown/missing fields
fall back to safe defaults.

```yaml
version: 1

autonomy:
  humanVerificationMode: deferred      # required | deferred | disabled
  finalHumanApproval: false
  continueAfterVisualUncertainty: true
  continueAfterManualTestRequirement: true

routing:
  dynamicRoles: true
  allowRoleReversal: true
  checkpointBeforeSwitch: true
  preserveCurrentImplementation: true

usage:
  thresholds:
    constrainedPercent: 30
    reservePercent: 15
    unavailablePercent: 5
  providerProbeCacheMinutes: 30
  cooldown:                             # applied after a recoverable failure with no reset time
    baseSeconds: 60
    maxSeconds: 3600
    multiplier: 2
  claude:
    mode: auto                          # auto | healthy | constrained | reserve | unavailable
    preserveReserveFor: [architecture_deadlock, critical_review, final_audit]
  codex:
    mode: auto
    preserveReserveFor: [difficult_code_repair, final_build_repair]

review:                                 # cross-provider review / role-failure fallback
  preferIndependentProvider: true       # review by a provider that did not implement
  allowSameProviderFallback: true       # permit same-provider review when none independent
  requireIndependentProvider: false     # do not block completion if independent review unavailable

completion:
  allowDeferredAuditItems: true
  requireBuildSuccess: true
  requireTestsSuccess: true
  requireLintSuccess: true
  requireZeroCriticalFindings: true

limits:
  maximumTotalIterations: 30
  maximumAttemptsPerTask: 5
  maximumConsecutiveNoProgressTurns: 2
  maximumRunMinutes: 180
  stopOnRepeatedFailureSignature: true
  stopOnNoProgress: true

permissions:
  editRepository: allow
  createLocalBranch: allow
  createLocalCommits: allow
  installProjectDependencies: allow
  destructiveFileChanges: require_approval
  remotePush: require_approval
  mergeBranch: require_approval
  deploy: deny
  modifySecrets: deny
  infrastructureApply: deny
  packagePublish: require_approval

verifiers:
  - id: typecheck
    command: pnpm
    args: ["typecheck"]
    kind: typecheck            # build | unit_test | integration_test | lint | format | typecheck | custom
    required: true
    timeoutSeconds: 300
  - id: tests
    command: pnpm
    args: ["test"]
    kind: unit_test
    required: true
    timeoutSeconds: 600
```

## Verifier fields

`id, command, args, cwd, envAllowlist, required, timeoutSeconds, expectedExitCode, kind, taskIds,
platform` (`all | win32 | darwin | linux`). Only allow-listed env vars (plus shell essentials) are
passed to verifier processes. `kind` feeds the completion policy (build/tests/lint gates).

## Provider readiness cache

`usage.providerProbeCacheMinutes` controls how long Agent Relay trusts a successful explicit
provider readiness probe. The default is 30 minutes. Cached readiness records the evidence
(`persisted_cli_session`, `env_var`, etc.), confidence, last verified timestamp, expiry, and
reported token usage when available. Dashboard polling, daemon heartbeats, scheduler decisions,
usage refreshes, and `doctor` do not trigger live probes automatically.
