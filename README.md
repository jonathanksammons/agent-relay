# Agent Relay

**Agent Relay** is a local, multi-agent software-development orchestrator. You give it
one high-level goal and a Git repository; it coordinates **Claude Code** and **OpenAI
Codex** to plan, implement, test, review, repair, and verify the work — without you
relaying messages between the two agents by hand.

The orchestrator owns the **roles**. Models do not. Claude and Codex each have a
preferred set of roles, but either can perform any role, and Agent Relay reverses
roles automatically when one provider runs low on usage or becomes unavailable.

## What it does

- Turns a goal into structured **acceptance criteria** and a dependency-aware **task board**.
- Invokes Claude Code and Codex programmatically (non-interactive CLI).
- Assigns one agent to implementation and another to review/planning — and swaps them
  dynamically based on usage.
- Runs deterministic **builds, tests, linters, formatters, type checks** independently
  of either AI provider.
- Sends failures back to an available agent for repair, with repeated-failure detection.
- **Defers** visual/manual/human checks instead of blocking, and records exact audit steps.
- Persists all state in SQLite so interrupted runs resume safely.
- Produces a final audit package (`.agent-relay/reports/`).

## What it does NOT do

- It does not push to remotes, merge, deploy, publish packages, mutate secrets, or change
  infrastructure. Those are denied or require approval by policy (see
  [docs/security-and-permissions.md](docs/security-and-permissions.md)).
- It does not claim a visual/manual criterion "passed" when it was never observed.
- It does not show an invented exact usage percentage. Provider subscription usage often
  does **not** expose a precise number; every usage value is labeled with its **source**
  and **confidence** (see [docs/usage-routing.md](docs/usage-routing.md)).
- It is not a Claude-only or Codex-only plugin. The core is provider-neutral.

## Requirements

- **Node.js 22+** (uses the built-in `node:sqlite`; no native compilation).
- **pnpm 10+**, **git**.
- **Claude Code CLI** and/or **Codex CLI** installed and authenticated for real runs.
  (Fake provider is used for tests; no paid calls are needed for development.)

## Setup

```bash
pnpm install
pnpm typecheck
pnpm test
```

## Starting a run

```bash
# 1. Scaffold config in your project
node apps/cli/bin/agent-relay.mjs init --repo "C:\Users\name\Documents\project"

# 2. Check your environment & providers
node apps/cli/bin/agent-relay.mjs doctor --repo "C:\Users\name\Documents\project"

# 3. Start the long-lived local daemon
node apps/cli/bin/agent-relay.mjs daemon start --repo "C:\Users\name\Documents\project"

# 4. Start a run through the daemon
node apps/cli/bin/agent-relay.mjs start \
  --repo "C:\Users\name\Documents\project" \
  --goal-file goal.md
```

Other commands: `status`, `providers status`, `providers check`, `usage`, `config`, `audit`, `pause`, `resume`,
`cancel`, `daemon start|run|stop|status|logs`, and `validate-providers`. Run with no args for help.

> Tip: after `pnpm install` you can also use the linked `agent-relay` bin directly.

## Local dashboard

```bash
node apps/cli/bin/agent-relay.mjs dashboard \
  --repo "C:\Users\name\Documents\project" \
  --port 4317
```

The dashboard provides repository and goal entry, run state, task board, acceptance
criteria, provider usage labels, usage override controls, role-switch history,
verification results, findings, deferred audit counts, pause/resume/cancel controls,
and final report display. Runtime operations are proxied through the daemon API;
the dashboard does not own orchestration runs.

Run control commands are also available from the CLI: `pause`, `resume`, and `cancel`.

For foreground daemon mode on Windows:

```bash
node apps/cli/bin/agent-relay.mjs daemon run --repo "C:\Users\name\Documents\project"
```

## Authentication expectations

Agent Relay never reads or logs secret values. Authentication readiness is separated from
executable readiness and usage status. Environment-variable presence is accepted when configured,
but persisted CLI login sessions are also supported through explicit readiness probes.
`doctor`, dashboard polling, daemon heartbeats, scheduler decisions, and usage refreshes use
cached readiness and do not silently spend provider calls.

```bash
node apps/cli/bin/agent-relay.mjs providers status --provider both
node apps/cli/bin/agent-relay.mjs providers check --provider claude --force
node apps/cli/bin/agent-relay.mjs providers check --provider codex --force
```

Successful live checks are cached for `usage.providerProbeCacheMinutes` (default 30). Reports show
evidence, confidence, last verified time, and token usage when the CLI reports it.

Provider adapter validation is opt-in:

```bash
node apps/cli/bin/agent-relay.mjs validate-providers --dry-run --provider both
node apps/cli/bin/agent-relay.mjs validate-providers --live --provider claude
```

Dry-run prints the executable/arguments and disposable repository plan without invoking
providers. Live mode creates a temporary Git repo, requires structured protocol output,
runs deterministic tests, writes a redacted report under `validation-reports/`, and deletes
the repo unless `--keep-temp` is supplied.

## Role reversal

The normal arrangement is Claude = planner/reviewer/analyst/auditor, Codex =
implementer/repairer. When the active agent enters **RESERVE** or **UNAVAILABLE**, Agent
Relay finishes the current atomic step, creates a Git checkpoint, generates a structured
**RoleTransfer**, compacts context, and assigns the alternate agent — continuing without
asking you. The incoming agent is explicitly instructed to **continue, not restart**.
See [docs/usage-routing.md](docs/usage-routing.md).

## Usage-estimation limitations

Exact subscription balances are frequently unavailable from providers. Agent Relay
combines multiple signals (provider data, rate-limit responses, CLI warnings, local
estimates, manual overrides) and always labels each value with source + confidence. A
local estimate is never presented as an exact provider balance.

## Deferred human verification

By default `humanVerificationMode: deferred`. Visual/manual criteria (e.g. "the camera
feels smooth", "the layout looks right") are recorded as **DeferredAuditItem**s with exact
manual steps and continue without blocking. A run can finish in
`COMPLETED_WITH_DEFERRED_AUDIT`. See [docs/deferred-audits.md](docs/deferred-audits.md).

## Resuming an interrupted run

State is durable in `.agent-relay/state.sqlite`. The last persisted state is authoritative;
non-idempotent operations are not auto-replayed after a crash. See
[docs/recovery.md](docs/recovery.md).

## Documentation

- [docs/architecture.md](docs/architecture.md)
- [docs/state-machine.md](docs/state-machine.md)
- [docs/provider-adapters.md](docs/provider-adapters.md)
- [docs/usage-routing.md](docs/usage-routing.md)
- [docs/security-and-permissions.md](docs/security-and-permissions.md)
- [docs/recovery.md](docs/recovery.md)
- [docs/windows-setup.md](docs/windows-setup.md)
- [docs/configuration.md](docs/configuration.md)
- [docs/deferred-audits.md](docs/deferred-audits.md)
- [docs/development.md](docs/development.md)
- [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md)

## License

Internal project scaffold. No license granted yet.
