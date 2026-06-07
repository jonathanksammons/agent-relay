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
 * End-to-end fake-provider orchestration (spec §21):
 *  goal -> plan -> implement (fails) -> repair (after role reversal) -> review
 *  -> final verify -> completes with a deferred visual audit item.
 */

const CHECK_JS = `const fs = require('fs');
const src = fs.existsSync('feature.js') ? fs.readFileSync('feature.js','utf8') : '';
if (/return a \\+ b/.test(src)) { console.log('ok'); process.exit(0); }
console.error('error: feature.js does not add correctly'); process.exit(1);
`;

async function setupRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ar-e2e-"));
  const run = (args: string[]) => spawnSync("git", args, { cwd: dir });
  run(["init"]);
  run(["config", "user.email", "test@example.com"]);
  run(["config", "user.name", "Test"]);
  await writeFile(join(dir, "check.js"), CHECK_JS);
  run(["add", "-A"]);
  run(["commit", "-m", "init"]);
  return dir;
}

function makeHandler(repoPath: string, usage: UsageManager) {
  return async (req: AgentExecutionRequest): Promise<FakeResponse> => {
    switch (req.expectedOutput) {
      case "GoalAnalysis":
        return {
          raw: JSON.stringify({
            goalSummary: "Add an add() function",
            acceptanceCriteria: [
              { id: "ac_auto", description: "add() returns a+b", verificationType: "automated", suggestedChecks: ["tests"] },
              { id: "ac_visual", description: "output looks nice in the UI", verificationType: "visual" },
            ],
          }),
        };
      case "TaskBoard":
        return {
          raw: JSON.stringify({
            tasks: [
              {
                taskId: "task_1",
                title: "Implement add()",
                objective: "Create feature.js with a correct add function",
                acceptanceCriterionIds: ["ac_auto"],
                requiredChecks: ["tests"],
                estimatedComplexity: "small",
                status: "ready",
              },
            ],
          }),
        };
      case "ImplementationResult": {
        const isRepair = req.role === "REPAIRER";
        const content = isRepair
          ? "function add(a, b) { return a + b; }\nmodule.exports = { add };\n"
          : "function add(a, b) { return a - b; }\nmodule.exports = { add };\n";
        return {
          raw: JSON.stringify({
            taskId: req.taskId ?? "task_1",
            outcome: isRepair ? "completed" : "needs_review",
            summary: isRepair ? "fixed addition" : "initial implementation",
            changedFiles: ["feature.js"],
            recommendedNextAction: isRepair ? "verify" : "run tests",
          }),
          sideEffect: async () => {
            await writeFile(join(repoPath, "feature.js"), content);
            // The implementer (codex) runs low after its first attempt -> RESERVE.
            if (!isRepair) {
              usage.ingest("codex", {
                source: "provider",
                confidence: "high",
                estimatedRemainingPercent: 8,
                at: new Date().toISOString(),
                warning: "codex approaching limit",
              });
            }
          },
          ...(isRepair
            ? {}
            : { usageWarning: { provider: "codex" as AgentId, warning: "codex approaching limit", message: "low usage" } }),
        };
      }
      case "ReviewResult": {
        if (req.role === "FAILURE_ANALYST") {
          return {
            raw: JSON.stringify({
              taskId: req.taskId ?? "task_1",
              verdict: "changes_requested",
              findings: [
                {
                  findingId: "f_add",
                  taskId: req.taskId ?? "task_1",
                  severity: "high",
                  category: "correctness",
                  file: "feature.js",
                  problem: "subtracts instead of adds",
                  evidence: "tests fail",
                  requiredChange: "use a + b",
                  verificationMethod: "tests",
                  blocking: true,
                },
              ],
              recommendedNextAction: "repair",
            }),
          };
        }
        // REVIEWER or FINAL_AUDITOR: approve, verify the automated criterion.
        return {
          raw: JSON.stringify({
            taskId: req.taskId ?? "task_1",
            verdict: "approved",
            findings: [],
            verifiedAcceptanceCriterionIds: ["ac_auto"],
            unverifiedAcceptanceCriterionIds: ["ac_visual"],
            deferredChecks: ["ac_visual"],
            recommendedNextAction: "complete",
          }),
        };
      }
      default:
        return { raw: "{}" };
    }
  };
}

describe("end-to-end orchestration (fake providers)", () => {
  it("plans, fails verification, reverses roles, repairs, reviews, completes with deferred audit", async () => {
    const repoPath = await setupRepo();
    const dbPath = join(repoPath, "state.sqlite");
    const store = Store.open(dbPath);
    const git = new GitManager(repoPath);
    const usage = new UsageManager();
    usage.ingest("claude", { source: "provider", confidence: "high", estimatedRemainingPercent: 95, at: new Date().toISOString() });
    usage.ingest("codex", { source: "provider", confidence: "high", estimatedRemainingPercent: 90, at: new Date().toISOString() });

    const handler = makeHandler(repoPath, usage);
    const providers = new Map<AgentId, AgentProvider>();
    // Insertion order matters for "alternate" selection; claude first.
    providers.set("claude", new FakeProvider({ id: "claude", handler }));
    providers.set("codex", new FakeProvider({ id: "codex", handler }));

    const config: AgentRelayConfig = {
      ...defaultConfig(),
      verifiers: [
        {
          id: "tests",
          command: process.execPath,
          args: ["check.js"],
          cwd: undefined,
          envAllowlist: [],
          required: true,
          timeoutSeconds: 30,
          expectedExitCode: 0,
          kind: "unit_test",
          taskIds: [],
          platform: "all",
        },
      ],
    };

    const projectId = store.upsertProject(repoPath, "e2e");
    const run = store.createRun({ projectId, goal: "Add an add() function to feature.js", config });

    const orch = new Orchestrator({ store, providers, usage, git, config, repoPath });
    await orch.run(run.id);

    const finalRun = store.getRun(run.id)!;
    expect(finalRun.state).toBe("COMPLETED_WITH_DEFERRED_AUDIT");

    // Implementer's bug was repaired.
    const feature = await readFile(join(repoPath, "feature.js"), "utf8");
    expect(feature).toMatch(/return a \+ b/);

    // A role transfer occurred (codex -> claude) because codex hit reserve.
    const transfers = store.listRoleTransfers(run.id);
    expect(transfers.length).toBeGreaterThanOrEqual(1);
    expect(transfers[0]!.fromAgent).toBe("codex");
    expect(transfers[0]!.toAgent).toBe("claude");

    // The visual criterion is deferred, never claimed as passed.
    const deferred = store.listDeferredAudit(run.id);
    expect(deferred.map((d) => d.criterionId)).toContain("ac_visual");
    const criteria = store.listCriteria(run.id);
    expect(criteria.find((c) => c.id === "ac_visual")!.verified).toBe(false);
    expect(criteria.find((c) => c.id === "ac_auto")!.verified).toBe(true);

    // Final report exists.
    const report = await readFile(join(repoPath, ".agent-relay", "reports", "final-report.md"), "utf8");
    expect(report).toContain("COMPLETED_WITH_DEFERRED_AUDIT");

    // A SWITCHING_AGENT transition is recorded.
    const states = store.listTransitions(run.id).map((t) => t.nextState);
    expect(states).toContain("SWITCHING_AGENT");
    expect(states).toContain("COMPLETED_WITH_DEFERRED_AUDIT");

    store.close();
  });

  it("defers (does not fail) when a provider is forced unavailable but the other can finish", async () => {
    const repoPath = await setupRepo();
    const store = Store.open(join(repoPath, "state.sqlite"));
    const git = new GitManager(repoPath);
    const usage = new UsageManager();
    usage.ingest("claude", { source: "provider", confidence: "high", estimatedRemainingPercent: 95, at: new Date().toISOString() });
    usage.setManualMode("codex", "unavailable"); // codex hard-off from the start

    const handler = makeHandler(repoPath, usage);
    const providers = new Map<AgentId, AgentProvider>();
    providers.set("claude", new FakeProvider({ id: "claude", handler }));
    providers.set("codex", new FakeProvider({ id: "codex", handler }));

    const config: AgentRelayConfig = {
      ...defaultConfig(),
      verifiers: [
        { id: "tests", command: process.execPath, args: ["check.js"], cwd: undefined, envAllowlist: [], required: true, timeoutSeconds: 30, expectedExitCode: 0, kind: "unit_test", taskIds: [], platform: "all" },
      ],
    };
    const projectId = store.upsertProject(repoPath, "e2e2");
    const run = store.createRun({ projectId, goal: "Add add()", config });
    const orch = new Orchestrator({ store, providers, usage, git, config, repoPath });
    await orch.run(run.id);

    // Claude alone carries every role to completion.
    expect(store.getRun(run.id)!.state).toBe("COMPLETED_WITH_DEFERRED_AUDIT");
    store.close();
  });
});
