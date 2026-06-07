import { CliAgentProvider, type CliProviderConfig, type SpawnFn } from "@agent-relay/provider-cli";
import type { UsageState } from "@agent-relay/protocol";

/**
 * Codex adapter (spec §9). Uses the Codex CLI in non-interactive exec mode.
 * CLI flags are isolated here and overridable via env:
 *
 *   CODEX_CLI         executable (default "codex")
 *   CODEX_CLI_ARGS    extra args, space-separated
 *
 * Non-interactive contract: prompt on stdin, structured JSON expected on stdout.
 * We do not depend on interactive terminal behavior being stable.
 */
export function codexCliConfig(env: NodeJS.ProcessEnv = process.env): CliProviderConfig {
  const executable = env.CODEX_CLI || "codex";
  const extra = (env.CODEX_CLI_ARGS || "").split(" ").filter(Boolean);
  return {
    id: "codex",
    // `exec` is Codex's non-interactive subcommand; `-` reads the prompt from stdin.
    executable,
    buildArgs: () => ({ args: ["exec", "--skip-git-repo-check", "--sandbox", "workspace-write", ...extra, "-"] }),
    versionArgs: ["--version"],
    authEnvVars: ["OPENAI_API_KEY", "CODEX_API_KEY"],
    authProbe: {
      args: ["exec", "--skip-git-repo-check", "-"],
      stdin: "Reply with only: CODEX_AUTH_OK",
      expectedText: "CODEX_AUTH_OK",
      timeoutMs: 45_000,
    },
    parseProbeTokenUsage(text: string): number | null {
      const match =
        /(?:tokens?\s+(?:used|consumed)|token\s+usage|total\s+tokens?)[:=\s]+([\d,]+)/i.exec(text) ??
        /([\d,]+)\s+tokens?\s+used/i.exec(text);
      return match ? Number(match[1]!.replace(/,/g, "")) : null;
    },
    probeCacheMinutes: 30,
    highProbeTokenWarningThreshold: 1000,
    parseUsageWarning(line: string): Partial<UsageState> | null {
      const l = line.toLowerCase();
      if (/rate limit|quota|usage limit|too many requests|429/.test(l)) {
        const reset = /retry after (\d+)/i.exec(line)?.[1];
        const resetClock = /try again at ([^.]+?)(?:\.|$)/i.exec(line)?.[1]?.trim();
        const status = /exceeded|reached|hit/.test(l)
          ? "UNAVAILABLE"
          : /reserve|low remaining|nearly out/.test(l)
            ? "RESERVE"
            : "CONSTRAINED";
        return {
          provider: "codex",
          source: "rate_limit_header",
          confidence: "medium",
          status,
          estimatedRemainingPercent: null,
          warning: line.slice(0, 200),
          resetAt: reset ? new Date(Date.now() + Number(reset) * 1000).toISOString() : (resetClock ?? null),
        };
      }
      return null;
    },
    classifyError(code, stderr) {
      const s = stderr.toLowerCase();
      if (/rate limit|429|quota|too many requests|usage limit/.test(s)) return "provider_rate_limit";
      if (/unauthor|forbidden|401|403|api key|not logged in/.test(s)) return "provider_auth";
      if (/timed out|timeout/.test(s)) return "provider_timeout";
      return "provider_process";
    },
    capabilities: { usageObservability: "rate_limit_header" },
  };
}

export function createCodexProvider(spawn?: SpawnFn, env: NodeJS.ProcessEnv = process.env): CliAgentProvider {
  return new CliAgentProvider(codexCliConfig(env), spawn, env);
}

export { CliAgentProvider } from "@agent-relay/provider-cli";
