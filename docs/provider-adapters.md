# Provider adapters

Both Claude Code and Codex implement the same neutral `AgentProvider` interface
(`packages/protocol/src/provider.ts`):

```ts
interface AgentProvider {
  id: string;
  capabilities(): Promise<ProviderCapabilities>;
  healthCheck(): Promise<ProviderHealth>;
  getUsageState(): Promise<UsageState>;
  execute(request: AgentExecutionRequest): AsyncIterable<AgentEvent>;
  cancel(executionId: string): Promise<void>;
}
```

## Shared base (`packages/provider-cli`)

`CliAgentProvider` implements the interface for any CLI-based agent. It takes a
`CliProviderConfig` describing the executable, argv builder, version args, auth env vars, a
usage-warning line parser, and an error classifier. A `SpawnFn` is injectable so adapters are
tested deterministically with `makeFakeChild(...)` — **no paid calls**.

Capabilities supported uniformly:
availability detection, auth-readiness (presence only, never the secret), non-interactive
execution, streamed `AgentEvent`s, cancellation (AbortSignal + `cancel()`), timeout, working
directory, role/system-prompt injection, structured-output capture, usage-warning capture, and
error classification (`provider_rate_limit`, `provider_auth`, `provider_timeout`,
`provider_process`).

Raw provider logs are captured as the `completed` event's `raw` and stored separately from
normalized orchestration events. Secrets are redacted before emit.

## Claude Code (`packages/provider-claude`)

Runs the Claude Code CLI non-interactively (`-p`). Overridable via `CLAUDE_CLI` and
`CLAUDE_CLI_ARGS`. Auth detected via `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN`.

## Codex (`packages/provider-codex`)

Runs the Codex CLI `exec` subcommand reading the prompt from stdin. Overridable via `CODEX_CLI`
and `CODEX_CLI_ARGS`. Auth detected via `OPENAI_API_KEY` / `CODEX_API_KEY`.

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
