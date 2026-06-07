import { CliAgentProvider, type CliProviderConfig, type SpawnFn } from "@agent-relay/provider-cli";
import type { UsageState } from "@agent-relay/protocol";

/**
 * Claude Code adapter (spec §8). Uses the Claude Code CLI in non-interactive
 * print mode. Flags are isolated here and overridable via env so we make no
 * undocumented hard assumptions about the CLI surface.
 *
 *   CLAUDE_CLI         executable (default "claude")
 *   CLAUDE_CLI_ARGS    extra args, space-separated (e.g. "--model claude-opus-4-8")
 *
 * Non-interactive contract: prompt on stdin, structured JSON expected on stdout.
 */
export function claudeCliConfig(env: NodeJS.ProcessEnv = process.env): CliProviderConfig {
  const executable = env.CLAUDE_CLI || "claude";
  const extra = (env.CLAUDE_CLI_ARGS || "").split(" ").filter(Boolean);
  return {
    id: "claude",
    executable,
    // `-p`/`--print` runs non-interactively and prints the result; we request the
    // model to emit a single JSON object (enforced downstream by schema validation).
    buildArgs: () => ({ args: ["-p", "--permission-mode", "acceptEdits", "--tools", "Read,Edit", ...extra] }),
    versionArgs: ["--version"],
    authEnvVars: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
    authProbe: {
      args: ["-p"],
      stdin: "Reply with only: CLAUDE_AUTH_OK",
      expectedText: "CLAUDE_AUTH_OK",
      timeoutMs: 45_000,
    },
    probeCacheMinutes: 30,
    parseUsageWarning(line: string): Partial<UsageState> | null {
      const l = line.toLowerCase();
      if (/rate limit|usage limit|quota|approaching .* limit/.test(l)) {
        const reset = /resets? at ([^\s.,]+)/i.exec(line)?.[1] ?? null;
        const status = /exceeded|reached|no longer/.test(l)
          ? "UNAVAILABLE"
          : /reserve|low remaining|nearly out/.test(l)
            ? "RESERVE"
            : "CONSTRAINED";
        return {
          provider: "claude",
          source: "cli_warning",
          confidence: "medium",
          status,
          estimatedRemainingPercent: null,
          warning: line.slice(0, 200),
          resetAt: reset,
        };
      }
      return null;
    },
    classifyError(code, stderr) {
      const s = stderr.toLowerCase();
      if (/rate limit|429|quota|usage limit/.test(s)) return "provider_rate_limit";
      if (/unauthor|forbidden|401|403|api key|login/.test(s)) return "provider_auth";
      if (/timed out|timeout/.test(s)) return "provider_timeout";
      return "provider_process";
    },
    capabilities: { usageObservability: "cli_warning" },
  };
}

export function createClaudeProvider(spawn?: SpawnFn, env: NodeJS.ProcessEnv = process.env): CliAgentProvider {
  return new CliAgentProvider(claudeCliConfig(env), spawn, env);
}

export { CliAgentProvider } from "@agent-relay/provider-cli";
