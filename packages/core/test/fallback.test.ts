import { describe, it, expect } from "vitest";
import { tmpdir } from "node:os";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Store } from "@agent-relay/persistence";
import { GitManager } from "@agent-relay/git-manager";
import { UsageManager } from "@agent-relay/usage-manager";
import { FakeProvider, type FakeResponse } from "@agent-relay/provider-fake";
import { Orchestrator, defaultConfig, type AgentRelayConfig } from "@agent-relay/core";
import type { AgentExecutionRequest, AgentId, AgentProvider } from "@agent-relay/protocol";

/**
 * Role-failure fallback (this milestone): when an assigned provider hits a
 * recoverable availability failure (e.g. Codex rate limit during review), the
 * orchestrator marks it unavailable with reset evidence, reassigns the role to a
 * capable provider, and finishes — without restarting completed work and without
 * a paid retry of the limited provider.
 */

const CHECK_JS = `const fs = require('fs');
const src = fs.existsSync('feature.js') ? fs.readFileSync('feature.js','utf8') : '';
if (/return a \\+ b/.test(src)) { console.log('ok'); process.exit(0); }
console.error('error: feature.js does not add correctly'); process.exit(1);
`;

async function setupRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ar-fallback-"));
  const run = (args: string[]) => spawnSync("git", args, { cwd: dir });
  run(["init"]);
  run(["config", "user.email", "test@example.com"]);
  run(["config", "user.name", "Test"]);
  await writeFile(join(dir, "check.js"), CHECK_JS);
  run(["add", "-A"]);
  run(["commit", "-m", "init"]);
  return dir;
}

const GOAL_ANALYSIS: FakeResponse = {
  raw: JSON.stringify({
    goalSummary: "Add add()",
    acceptanceCriteria: [
      { id: "ac_auto", description: "add() returns a+b", verificationType: "automated", suggestedChecks: ["tests"] },
      { id: "ac_visual", description: "looks nice", verificationType: "visual" },
    ],
  }),
};
const TASK_BOARD: FakeResponse = {
  raw: JSON.stringify({
    tasks: [
      { taskId: "task_1", title: "Implement add()", objective: "create feature.js", acceptanceCriterionIds: ["ac_auto"], requiredChecks: ["tests"], estimatedComplexity: "small", status: "ready" },
    ],
  }),
};
const APPROVE_REVIEW: FakeResponse = {
  raw: JSON.stringify({
    taskId: "task_1",
    verdict: "approved",
    findings: [],
    verifiedAcceptanceCriterionIds: ["ac_auto"],
    unverifiedAcceptanceCriterionIds: ["ac_visual"],
    deferredChecks: ["ac_visual"],
    recommendedNextAction: "complete",
  }),
};
function rateLimited(provider: AgentId): FakeResponse {
  return {
    errorCategory: "provider_rate_limit",
    usageWarning: {
      provider,
      status: "UNAVAILABLE",
      source: "rate_limit_header",
      confidence: "high",
      resetAt: new Date(Date.now() + 3_600_000).toISOString(),
      warning: `${provider} rate limited; try again later`,
      message: "rate limit",
    },
  };
}
function implementResult(repoPath: string, counter: { n: number }): FakeResponse {
  return {
    raw: JSON.stringify({ taskId: "task_1", outcome: "completed", summary: "added", changedFiles: ["feature.js"], recommendedNextAction: "review" }),
    sideEffect: async () => {
      counter.n++;
      await writeFile(join(repoPath, "feature.js"), "function add(a, b) { return a + b; }\nmodule.exports = { add };\n");
    },
  };
}

function makeConfig(): AgentRelayConfig {
  return {
    ...defaultConfig(),
    verifiers: [
      { id: "tests", command: process.execPath, args: ["check.js"], cwd: undefined, envAllowlist: [], required: true, timeoutSeconds: 30, expectedExitCode: 0, kind: "unit_test", taskIds: [], platform: "all" },
    ],
  };
}

function decisionsOf(store: Store, runId: string) {
  return store.listDecisions(runId).map((d) => {
    let info: Record<string, unknown> = {};
    try {
      info = d.rationale ? (JSON.parse(d.rationale) as Record<string, unknown>) : {};
    } catch {
      info = { text: d.rationale };
    }
    return { summary: d.summary, info };
  });
}

describe("role-failure fallback", () => {
  it("#1 Claude implements; Codex rate-limited during review; Claude completes fallback review", async () => {
    const repoPath = await setupRepo();
    const store = Store.open(join(repoPath, "state.sqlite"));
    const git = new GitManager(repoPath);
    const usage = new UsageManager();
    usage.ingest("claude", { source: "provider", confidence: "high", estimatedRemainingPercent: 95, at: new Date().toISOString() });
    usage.ingest("codex", { source: "provider", confidence: "high", estimatedRemainingPercent: 10, at: new Date().toISOString() }); // RESERVE -> claude implements

    const implements_ = { n: 0 };
    const claudeHandler = async (req: AgentExecutionRequest): Promise<FakeResponse> => {
      if (req.expectedOutput === "GoalAnalysis") return GOAL_ANALYSIS;
      if (req.expectedOutput === "TaskBoard") return TASK_BOARD;
      if (req.expectedOutput === "ImplementationResult") return implementResult(repoPath, implements_);
      return APPROVE_REVIEW; // REVIEWER fallback
    };
    const codexHandler = async (): Promise<FakeResponse> => rateLimited("codex");

    const providers = new Map<AgentId, AgentProvider>();
    providers.set("claude", new FakeProvider({ id: "claude", handler: claudeHandler }));
    providers.set("codex", new FakeProvider({ id: "codex", handler: codexHandler }));

    const config = makeConfig();
    const projectId = store.upsertProject(repoPath, "fb1");
    const run = store.createRun({ projectId, goal: "Add add()", config });
    await new Orchestrator({ store, providers, usage, git, config, repoPath }).run(run.id);

    expect(store.getRun(run.id)!.state).toBe("COMPLETED_WITH_DEFERRED_AUDIT");
    expect(await readFile(join(repoPath, "feature.js"), "utf8")).toMatch(/return a \+ b/);

    // #3 completed implementation not restarted (implemented exactly once).
    expect(implements_.n).toBe(1);

    // Provider failure recorded + marked unavailable with reset evidence.
    const decisions = decisionsOf(store, run.id);
    const providerDown = decisions.find((d) => d.summary === "provider_unavailable:codex");
    expect(providerDown).toBeTruthy();
    expect(providerDown!.info.resetAt).toBeTruthy();
    expect(usage.resolve("codex").status).toBe("UNAVAILABLE"); // #5 not re-selected

    // #8 same-provider review labeled accurately; #9 confidence lowered to medium.
    const indep = decisions.find((d) => d.summary === "review_independence:same_provider_fallback");
    expect(indep).toBeTruthy();
    expect(indep!.info.reviewerProvider).toBe("claude");
    expect(indep!.info.implementerProvider).toBe("claude");
    expect(indep!.info.confidence).toBe("medium");

    // A structured RoleTransfer codex -> claude was recorded for the review fallback.
    const transfers = store.listRoleTransfers(run.id);
    expect(transfers.some((t) => t.fromAgent === "codex" && t.toAgent === "claude")).toBe(true);

    // #4 verified criteria remain verified.
    const criteria = store.listCriteria(run.id);
    expect(criteria.find((c) => c.id === "ac_auto")!.verified).toBe(true);
    expect(criteria.find((c) => c.id === "ac_visual")!.verified).toBe(false);

    // The final report is honest about same-provider fallback.
    const report = await readFile(join(repoPath, ".agent-relay", "reports", "final-report.md"), "utf8");
    expect(report).toMatch(/same-provider fallback/i);
    expect(report).toContain("same_provider_fallback");
    store.close();
  });

  it("#2 Codex implements; Claude rate-limited during review; Codex completes fallback review", async () => {
    const repoPath = await setupRepo();
    const store = Store.open(join(repoPath, "state.sqlite"));
    const git = new GitManager(repoPath);
    const usage = new UsageManager();
    usage.ingest("claude", { source: "provider", confidence: "high", estimatedRemainingPercent: 95, at: new Date().toISOString() });
    usage.ingest("codex", { source: "provider", confidence: "high", estimatedRemainingPercent: 95, at: new Date().toISOString() });

    const implements_ = { n: 0 };
    // Claude plans, then fails as the independent reviewer.
    const claudeHandler = async (req: AgentExecutionRequest): Promise<FakeResponse> => {
      if (req.expectedOutput === "GoalAnalysis") return GOAL_ANALYSIS;
      if (req.expectedOutput === "TaskBoard") return TASK_BOARD;
      if (req.role === "REVIEWER") return rateLimited("claude");
      return APPROVE_REVIEW;
    };
    // Codex implements and performs the same-provider fallback review.
    const codexHandler = async (req: AgentExecutionRequest): Promise<FakeResponse> => {
      if (req.expectedOutput === "ImplementationResult") return implementResult(repoPath, implements_);
      return APPROVE_REVIEW;
    };

    const providers = new Map<AgentId, AgentProvider>();
    providers.set("claude", new FakeProvider({ id: "claude", handler: claudeHandler }));
    providers.set("codex", new FakeProvider({ id: "codex", handler: codexHandler }));

    const config = makeConfig();
    const projectId = store.upsertProject(repoPath, "fb2");
    const run = store.createRun({ projectId, goal: "Add add()", config });
    await new Orchestrator({ store, providers, usage, git, config, repoPath }).run(run.id);

    expect(store.getRun(run.id)!.state).toBe("COMPLETED_WITH_DEFERRED_AUDIT");
    expect(implements_.n).toBe(1);
    expect(usage.resolve("claude").status).toBe("UNAVAILABLE");

    const decisions = decisionsOf(store, run.id);
    const indep = decisions.find((d) => d.summary === "review_independence:same_provider_fallback");
    expect(indep).toBeTruthy();
    expect(indep!.info.reviewerProvider).toBe("codex");
    expect(indep!.info.implementerProvider).toBe("codex");

    const transfers = store.listRoleTransfers(run.id);
    expect(transfers.some((t) => t.fromAgent === "claude" && t.toAgent === "codex")).toBe(true);
    store.close();
  });

  it("#12 when both providers are unavailable, the run pauses with a durable checkpoint rather than looping", async () => {
    const repoPath = await setupRepo();
    const store = Store.open(join(repoPath, "state.sqlite"));
    const git = new GitManager(repoPath);
    const usage = new UsageManager();
    usage.setManualMode("claude", "unavailable");
    usage.setManualMode("codex", "unavailable");

    const handler = async (): Promise<FakeResponse> => ({ raw: "{}" });
    const providers = new Map<AgentId, AgentProvider>();
    providers.set("claude", new FakeProvider({ id: "claude", handler }));
    providers.set("codex", new FakeProvider({ id: "codex", handler }));

    const config = makeConfig();
    const projectId = store.upsertProject(repoPath, "fb12");
    const run = store.createRun({ projectId, goal: "Add add()", config });
    await new Orchestrator({ store, providers, usage, git, config, repoPath }).run(run.id);

    expect(store.getRun(run.id)!.state).toBe("PAUSED");
    const decisions = decisionsOf(store, run.id);
    expect(decisions.some((d) => d.summary === "run_paused:no_provider_available")).toBe(true);
    store.close();
  });

  it("persisted cooldown survives a new Orchestrator instance (no immediate reselection)", async () => {
    const repoPath = await setupRepo();
    const store = Store.open(join(repoPath, "state.sqlite"));
    const git = new GitManager(repoPath);
    const cooldownPath = join(repoPath, ".agent-relay", "provider-cooldowns.json");

    // First run: Codex rate-limited during review -> cooldown persisted to file.
    const usage1 = new UsageManager();
    usage1.ingest("claude", { source: "provider", confidence: "high", estimatedRemainingPercent: 95, at: new Date().toISOString() });
    usage1.ingest("codex", { source: "provider", confidence: "high", estimatedRemainingPercent: 10, at: new Date().toISOString() });
    const impl = { n: 0 };
    const claudeHandler = async (req: AgentExecutionRequest): Promise<FakeResponse> =>
      req.expectedOutput === "GoalAnalysis" ? GOAL_ANALYSIS : req.expectedOutput === "TaskBoard" ? TASK_BOARD : req.expectedOutput === "ImplementationResult" ? implementResult(repoPath, impl) : APPROVE_REVIEW;
    const providers = new Map<AgentId, AgentProvider>();
    providers.set("claude", new FakeProvider({ id: "claude", handler: claudeHandler }));
    providers.set("codex", new FakeProvider({ id: "codex", handler: async () => rateLimited("codex") }));
    const config = makeConfig();
    const projectId = store.upsertProject(repoPath, "fbcd");
    const run = store.createRun({ projectId, goal: "Add add()", config });
    await new Orchestrator({ store, providers, usage: usage1, git, config, repoPath, cooldownPath }).run(run.id);

    // A fresh UsageManager + Orchestrator loads the persisted cooldown.
    const usage2 = new UsageManager();
    new Orchestrator({ store, providers, usage: usage2, git, config, repoPath, cooldownPath });
    expect(usage2.resolve("codex").status).toBe("UNAVAILABLE");
    store.close();
  });
});
