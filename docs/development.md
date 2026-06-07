# Development

## Layout

pnpm workspace. Packages export `src/index.ts` directly; cross-package imports use
`@agent-relay/*` names resolved by tsconfig paths (typecheck) and pnpm symlinks (runtime via
`tsx`). No per-package build step is required for local use or tests.

## Commands

```bash
pnpm install
pnpm typecheck     # tsc --noEmit across all packages + tests
pnpm test          # vitest run (unit + integration + E2E)
pnpm test:watch
```

## Testing approach

- **Deterministic, no paid calls.** The fake provider (`packages/provider-fake`) scripts agent
  behavior; the CLI adapters are tested with a mocked spawner (`makeFakeChild`).
- Integration tests use temporary Git repos and temporary SQLite databases.
- Coverage spans: state machine (valid/invalid/recovery), routing (preferred, constrained,
  unavailable, reversal, penalties, task cost), protocol (valid/malformed/repair), verifier
  (pass/fail/timeout/log-reduction/signatures), usage manager, permissions (allow/deny/indirect),
  git (dirty tree/branch/checkpoint/restore/stash), context manager (protected sections), CLI
  adapters (stream/usage/error-class/health/cancel), and a full fake-provider **end-to-end** run
  (plan → fail → reverse roles → repair → review → complete with deferred audit).
- Dashboard tests verify that the local web UI snapshot reads real persisted run,
  task, criterion, usage, verification, finding, transfer, and audit state from SQLite.

## Adding a verifier kind or provider

- **Verifier:** add a `VerifierConfig` to `.agent-relay/config.yaml`. The runner is generic.
- **Provider:** implement `AgentProvider` (or supply a `CliProviderConfig` to `CliAgentProvider`)
  and register it in the providers map. The core requires no changes.

## Coding conventions

- TypeScript strict, ESM, NodeNext resolution, `.js` import specifiers.
- Zod validates anything crossing a trust boundary (agent output, config).
- Redact before you log or persist. Never read secret values.
