# Architecture

Agent Relay is a provider-neutral orchestration core surrounded by thin, swappable
adapters. The core never branches on which model is in use.

## Layers

1. **Protocol (`packages/protocol`)** — the contract. Zod schemas for every agent message
   (GoalAnalysis, TaskDefinition, ImplementationResult, ReviewFinding, ReviewResult,
   UsageState, RoleTransfer, VerificationResult, DeferredAuditItem), the `RunState`/`AgentRole`
   enums, and the `AgentProvider` interface. All agent output is validated here; invalid output
   is never trusted as a command.

2. **Persistence (`packages/persistence`)** — SQLite is authoritative for runtime state. A small
   `node:sqlite` wrapper, a forward-only migration runner, and explicit repositories (no ORM, for
   auditability). Provider raw payloads are stored separately and size-capped; secrets are
   redacted before any write.

3. **Core (`packages/core`)** — the brain:
   - **state machine** — the only authority for legal `RunState` transitions.
   - **run controller** — persists each transition *before* the next action.
   - **scheduler** — usage-aware role scoring and reversal decisions.
   - **permission engine** — classifies every command; denies/holds dangerous ones, even when
     wrapped in a shell.
   - **completion policy** — decides `COMPLETED` vs `COMPLETED_WITH_DEFERRED_AUDIT` vs blocked.
   - **agent runner** — runs one execution and validates output, with exactly one repair retry.
   - **Orchestrator** — the §16 loop: analyze → plan → implement → verify → repair → review →
     final-verify → report.

4. **Deterministic tooling** — `verifier` (runs commands, reduces logs, hashes failure
   signatures), `git-manager` (checkpoints/branches/diffs/restore), `usage-manager`,
   `context-manager`.

5. **Adapters** — `provider-cli` (shared base + injectable spawner), `provider-claude`,
   `provider-codex`, `provider-fake`.

6. **Apps** — `daemon` (long-lived localhost HTTP IPC owner for active runs,
   repository locks, leases, recovery, provider health/usage, and shutdown),
   `cli` (daemon client plus doctor/config/audit/provider commands), and
   `dashboard` (local HTTP UI that proxies runtime operations through the daemon).

## Data flow for a task

```
context-manager → compact bundle → AgentProvider.execute (adapter) → AgentEvents
   → agent-runner validates structured output (1 repair retry)
   → git diff → verifier runs required checks → log reduction + failure signature
   → on fail: failure analyst + repairer (with handoff if usage low) → re-verify
   → on pass: reviewer → close task
```

Only one agent is ever the active writer. Agents never edit the working tree concurrently.

## Why the workspace files exist

SQLite is authoritative, but `.agent-relay/*.json(l)` and `reports/*` give transparency,
portability, agent-readable context, recovery support, and user auditability. JSONL history is
append-only.
