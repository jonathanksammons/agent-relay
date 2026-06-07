# Provider adapters

Both Claude Code and Codex implement the same neutral `AgentProvider` interface
(`packages/protocol/src/provider.ts`):

```ts
interface AgentProvider {
  id: string;
  capabilities(): Promise<ProviderCapabilities>;
  healthCheck(): Promise<ProviderHealth>;
  checkReadiness?(options?: ProviderReadinessOptions): Promise<ProviderHealth>;
  getUsageState(): Promise<UsageState>;
  execute(request: AgentExecutionRequest): AsyncIterable<AgentEvent>;
  cancel(executionId: string): Promise<void>;
}
```

## Shared base (`packages/provider-cli`)

`CliAgentProvider` implements the interface for any CLI-based agent. It takes a
`CliProviderConfig` describing the executable, argv builder, version args, auth env vars,
optional minimal readiness probe, a usage-warning line parser, and an error classifier.
A `SpawnFn` is injectable so adapters are
tested deterministically with `makeFakeChild(...)` — **no paid calls**.

Capabilities supported uniformly:
executable readiness, authentication readiness, provider availability, usage/rate-limit status,
non-interactive execution, streamed `AgentEvent`s, cancellation (AbortSignal + `cancel()`),
timeout, working directory, role/system-prompt injection, structured-output capture,
usage-warning capture, and error classification (`provider_rate_limit`, `provider_auth`,
`provider_timeout`, `provider_process`).

Authentication readiness is layered:

- executable exists and version command succeeds;
- cached successful readiness probe, if present and unexpired;
- environment-variable presence, when configured;
- explicit minimal live probe only when requested by `providers check` or live validation.

Ordinary `healthCheck()`, daemon polling, dashboard refreshes, scheduler decisions, and usage
refreshes do **not** spend provider calls. A successful live probe is cached for
`usage.providerProbeCacheMinutes` (default 30). The cache stores evidence, last verified time,
confidence, expiry, and reported token usage when available. It is invalidated by a forced check,
authentication rejection, version/config key change, or expiry.

Raw provider logs are captured as the `completed` event's `raw` and stored separately from
normalized orchestration events. Secrets are redacted before emit.

## Claude Code (`packages/provider-claude`)

Runs the Claude Code CLI non-interactively (`-p`) with controlled read/edit tool access for
implementation turns. Overridable via `CLAUDE_CLI` and `CLAUDE_CLI_ARGS`. Auth can be proven by
environment-variable presence or a cached persisted CLI session probe.

## Codex (`packages/provider-codex`)

Runs the Codex CLI `exec` subcommand reading the prompt from stdin with workspace-write
sandboxing. Overridable via `CODEX_CLI` and `CODEX_CLI_ARGS`. Auth can be proven by
environment-variable presence or a cached persisted CLI session probe. Reported token usage from
readiness probes is recorded when Codex prints it; high usage is surfaced as a warning.

## Notes

- CLI flags and provider-specific behavior are isolated inside each adapter — nothing leaks into
  core. We avoid undocumented assumptions; flags are overridable.
- Interactive terminal behavior is **not** treated as a stable API.
- Claude credentials are never exposed to Codex prompts or vice versa.
- Tested in `packages/provider-claude/test/adapter.test.ts` (mocked processes).

## Opt-in validation

`agent-relay validate-providers` validates the real adapter path without making provider
calls by default. `--dry-run` prints the normalized task, executable, safe arguments, and
disposable repository plan. `--live` creates a temporary Git repository, invokes the chosen
provider(s) once through the production adapter, requires structured protocol output, verifies
an actual repository edit, runs deterministic tests, and writes a redacted report under
`validation-reports/`.

With `--provider both`, live mode uses one provider as implementer and the other as reviewer
with a structured `RoleTransfer` handoff. Live failures are reported honestly as missing
executable, unauthenticated, rate limited, timeout, malformed structured output, process
failure, permission denial, or verification failure.

Two `--provider both` modes (they are never silently interchanged):

- `--require-both` (**strict**): both real providers must complete their assigned stages. A
  rate-limited reviewer yields `overall: partial` with
  `reviewIndependence: independent_attempted_failed` — it proves genuine cross-provider handoff.
- `--allow-fallback` (**resilient**): if the reviewer becomes unavailable, the implementer
  performs a labelled same-provider review (`reviewIndependence: same_provider_fallback`,
  `overall: completed_with_fallback`) — it proves the production run finishes despite exhaustion.

A live reviewer call is **skipped** when that provider is on a persisted cooldown (until its
reported reset) unless `--force` is given; the report records `pending_provider_availability`
rather than spending a paid call. Fixture-backed strict/resilient runs (tests) are never labelled
as live.
