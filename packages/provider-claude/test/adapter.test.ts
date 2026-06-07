import { describe, it, expect } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCliConfig, createClaudeProvider } from "@agent-relay/provider-claude";
import { codexCliConfig, createCodexProvider } from "@agent-relay/provider-codex";
import { makeFakeChild, type SpawnFn } from "@agent-relay/provider-cli";
import type { AgentExecutionRequest, AgentEvent } from "@agent-relay/protocol";

function request(over: Partial<AgentExecutionRequest> = {}): AgentExecutionRequest {
  return {
    executionId: "exec_1",
    runId: "run_1",
    taskId: "task_1",
    role: "IMPLEMENTER",
    prompt: "do the thing",
    systemPrompt: "you are an implementer",
    workingDirectory: process.cwd(),
    allowedCommands: [],
    expectedOutput: "ImplementationResult",
    timeoutMs: 5000,
    ...over,
  };
}

async function collect(it: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

describe("CLI adapters (mocked process)", () => {
  it("streams started -> completed and captures the raw JSON payload", async () => {
    const payload = JSON.stringify({ taskId: "task_1", outcome: "completed", summary: "ok", recommendedNextAction: "review" });
    const spawn: SpawnFn = () => makeFakeChild({ stdout: [payload], exitCode: 0 });
    const provider = createClaudeProvider(spawn, { ANTHROPIC_API_KEY: "x" });
    const events = await collect(provider.execute(request()));
    expect(events[0]!.type).toBe("started");
    const completed = events.find((e) => e.type === "completed");
    expect(completed?.raw).toContain('"outcome":"completed"');
  });

  it("captures usage warnings from stderr without exposing secrets", async () => {
    const spawn: SpawnFn = () =>
      makeFakeChild({ stderr: ["WARNING: approaching your usage limit, resets at 2026-06-08"], stdout: ["{}"], exitCode: 0 });
    const provider = createClaudeProvider(spawn, { ANTHROPIC_API_KEY: "x" });
    const events = await collect(provider.execute(request()));
    const usage = events.find((e) => e.type === "usage_warning");
    expect(usage?.usage?.status).toBe("CONSTRAINED");
    expect(usage?.usage?.source).toBe("cli_warning");
  });

  it("classifies rate-limit failures from Codex", async () => {
    const spawn: SpawnFn = () => makeFakeChild({ stderr: ["Error: 429 too many requests"], exitCode: 1 });
    const provider = createCodexProvider(spawn, { OPENAI_API_KEY: "x" });
    const events = await collect(provider.execute(request()));
    const err = events.find((e) => e.type === "error");
    expect(err?.errorCategory).toBe("provider_rate_limit");
  });

  it("does not classify missing auth env as unauthenticated without a probe", async () => {
    const spawn: SpawnFn = () => makeFakeChild({ stdout: ["1.2.3"], exitCode: 0 });
    const provider = createCodexProvider(spawn, {}); // no OPENAI_API_KEY
    const health = await provider.healthCheck();
    expect(health.status).toBe("degraded");
    expect(health.authenticated).toBe(false);
    expect(health.authenticationEvidence).toBe("unknown");
    expect(health.version).toBe("1.2.3");
  });

  it("uses a forced live probe to verify persisted CLI login and caches the result", async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), "ar-provider-cache-"));
    let probeCalls = 0;
    const spawn: SpawnFn = (_command, args) => {
      if (args.includes("--version")) return makeFakeChild({ stdout: ["codex-cli 1.2.3"], exitCode: 0 });
      probeCalls += 1;
      return makeFakeChild({ stdout: ["CODEX_AUTH_OK\n7,688 tokens used"], exitCode: 0 });
    };
    const env = { AGENT_RELAY_PROVIDER_CACHE_PATH: join(cacheDir, "cache.json") };
    const provider = createCodexProvider(spawn, env);
    const forced = await provider.checkReadiness({ allowLiveProbe: true, force: true });
    expect(forced.status).toBe("ready");
    expect(forced.authenticated).toBe(true);
    expect(forced.authenticationEvidence).toBe("persisted_cli_session");
    expect(forced.probeTokenUsage).toBe(7688);
    expect(forced.probeWarning).toContain("high token usage");
    const cached = await provider.healthCheck();
    expect(cached.status).toBe("ready");
    expect(cached.lastAuthenticatedAt).toBe(forced.lastAuthenticatedAt);
    expect(probeCalls).toBe(1);
  });

  it("invalidates cached readiness on authentication rejection", async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), "ar-provider-cache-"));
    let fail = false;
    const spawn: SpawnFn = (_command, args) => {
      if (args.includes("--version")) return makeFakeChild({ stdout: ["2.1.168 (Claude Code)"], exitCode: 0 });
      return fail
        ? makeFakeChild({ stderr: ["401 not logged in"], exitCode: 1 })
        : makeFakeChild({ stdout: ["CLAUDE_AUTH_OK"], exitCode: 0 });
    };
    const env = { AGENT_RELAY_PROVIDER_CACHE_PATH: join(cacheDir, "cache.json") };
    const provider = createClaudeProvider(spawn, env);
    expect((await provider.checkReadiness({ allowLiveProbe: true, force: true })).status).toBe("ready");
    fail = true;
    const rejected = await provider.checkReadiness({ allowLiveProbe: true, force: true });
    expect(rejected.status).toBe("unauthenticated");
    expect((await provider.healthCheck()).status).toBe("degraded");
  });

  it("reports missing when the executable cannot be found", async () => {
    const spawn: SpawnFn = () => makeFakeChild({ error: new Error("ENOENT"), exitCode: null });
    const provider = createClaudeProvider(spawn, { ANTHROPIC_API_KEY: "x" });
    const health = await provider.healthCheck();
    expect(health.status).toBe("missing");
  });

  it("honors cancellation via AbortSignal", async () => {
    const ac = new AbortController();
    const spawn: SpawnFn = () => makeFakeChild({ stdout: ["{}"], exitCode: 0, delayMs: 50 });
    const provider = createClaudeProvider(spawn, { ANTHROPIC_API_KEY: "x" });
    const p = collect(provider.execute(request({ signal: ac.signal })));
    ac.abort();
    const events = await p;
    expect(events.some((e) => e.type === "cancelled")).toBe(true);
  });

  it("parses qualitative provider warning fixtures without inventing percentages", () => {
    const claude = claudeCliConfig().parseUsageWarning!;
    const codex = codexCliConfig().parseUsageWarning!;

    expect(claude("usage limit reached, resets at 2026-06-08T00:00:00Z")).toMatchObject({
      status: "UNAVAILABLE",
      source: "cli_warning",
      estimatedRemainingPercent: null,
    });
    expect(claude("approaching usage limit")).toMatchObject({
      status: "CONSTRAINED",
      confidence: "medium",
      estimatedRemainingPercent: null,
    });
    expect(claude("usage limit low remaining, reserve your requests")).toMatchObject({
      status: "RESERVE",
      estimatedRemainingPercent: null,
    });
    expect(codex("429 too many requests retry after 60")).toMatchObject({
      status: "CONSTRAINED",
      source: "rate_limit_header",
      estimatedRemainingPercent: null,
    });
    expect(codex("quota reached")).toMatchObject({ status: "UNAVAILABLE" });
    expect(codex("usage limit low remaining")).toMatchObject({ status: "RESERVE" });
    expect(codex("ERROR: You've hit your usage limit. try again at 5:02 PM.")).toMatchObject({
      status: "UNAVAILABLE",
      resetAt: "5:02 PM",
    });
    expect(claude("temporary capacity issue, try again later")).toBeNull();
    expect(codex("authentication failed: not logged in")).toBeNull();
    expect(codex("some new warning wording")).toBeNull();
  });
});
