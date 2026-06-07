import { describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { FakeProvider, type FakeResponse } from "@agent-relay/provider-fake";
import type { AgentExecutionRequest, AgentId, AgentProvider } from "@agent-relay/protocol";
import { Store } from "@agent-relay/persistence";
import { defaultConfig } from "@agent-relay/core";
import { createDaemonServer } from "../src/server.js";
import { DaemonClient } from "../src/client.js";

const CHECK_JS = `const { add } = require('./feature.js');
if (add(2, 3) === 5) process.exit(0);
console.error('add failed'); process.exit(1);
`;

async function setupRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ar-daemon-"));
  const run = (args: string[]) => spawnSync("git", args, { cwd: dir });
  run(["init"]);
  run(["config", "user.email", "test@example.com"]);
  run(["config", "user.name", "Test"]);
  await writeFile(join(dir, "check.js"), CHECK_JS);
  await writeFile(
    join(dir, ".agent-relay-goal.txt"),
    "Implement an add function.",
  );
  run(["add", "-A"]);
  run(["commit", "-m", "init"]);
  return dir;
}

function providers(repoPath: string, delayMs = 0, calls?: { count: number }): Map<AgentId, AgentProvider> {
  const handler = async (req: AgentExecutionRequest): Promise<FakeResponse> => {
    if (calls) calls.count++;
    switch (req.expectedOutput) {
      case "GoalAnalysis":
        return {
          raw: JSON.stringify({
            goalSummary: "Add add()",
            acceptanceCriteria: [{ id: "ac_add", description: "add returns a+b", verificationType: "automated", suggestedChecks: ["tests"] }],
          }),
          delayMs,
        };
      case "TaskBoard":
        return {
          raw: JSON.stringify({
            tasks: [{
              taskId: "task_add",
              title: "Implement add",
              objective: "Create feature.js",
              dependencies: [],
              allowedPaths: ["feature.js"],
              forbiddenPaths: [],
              acceptanceCriterionIds: ["ac_add"],
              requiredChecks: ["tests"],
              estimatedComplexity: "small",
              status: "ready",
            }],
          }),
          delayMs,
        };
      case "ImplementationResult":
        return {
          raw: JSON.stringify({
            taskId: req.taskId ?? "task_add",
            outcome: "completed",
            summary: "implemented add",
            changedFiles: ["feature.js"],
            commandsRun: [],
            testsAdded: [],
            testsRun: [],
            knownIssues: [],
            deferredChecks: [],
            recommendedNextAction: "verify",
          }),
          delayMs,
          sideEffect: () => writeFile(join(repoPath, "feature.js"), "function add(a,b){ return a + b; }\nmodule.exports = { add };\n"),
        };
      case "ReviewResult":
        return {
          raw: JSON.stringify({
            taskId: req.taskId ?? "task_add",
            verdict: "approved",
            findings: [],
            verifiedAcceptanceCriterionIds: ["ac_add"],
            unverifiedAcceptanceCriterionIds: [],
            deferredChecks: [],
            recommendedNextAction: "complete",
          }),
          delayMs,
        };
      default:
        return { raw: "{}" };
    }
  };
  return new Map<AgentId, AgentProvider>([
    ["claude", new FakeProvider({ id: "claude", handler })],
    ["codex", new FakeProvider({ id: "codex", handler })],
  ]);
}

async function waitForState(client: DaemonClient, runId: string, state: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const snap = await client.request<{ selectedRun?: { state: string } }>("GET", `/v1/runs?run=${runId}`, undefined, false);
    if (snap.selectedRun?.state === state) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${state}`);
}

describe("daemon IPC", () => {
  it("starts, rejects duplicate startup, enforces auth, runs through IPC, and exposes inspection", async () => {
    const repoPath = await setupRepo();
    const daemon = await createDaemonServer({ repoPath, port: 0, providers: providers(repoPath) });
    try {
      await expect(createDaemonServer({ repoPath, port: 0, providers: providers(repoPath) })).rejects.toThrow(/already running/);
      const { client, info } = await DaemonClient.fromRepo(repoPath);
      await expect(client.health()).resolves.toMatchObject({ ok: true, status: "healthy" });

      const unauth = await fetch(`http://${info.host}:${info.port}/v1/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repoPath, goal: "Add add" }),
      });
      expect(unauth.status).toBe(401);

      const started = await client.request<{ runId: string }>("POST", "/v1/runs", { repoPath, goal: "Add add" });
      await waitForState(client, started.runId, "COMPLETED");
      const snap = await client.request<{ selectedRun?: { id: string; state: string }; tasks: unknown[] }>("GET", `/v1/runs?run=${started.runId}`, undefined, false);
      expect(snap.selectedRun).toMatchObject({ id: started.runId, state: "COMPLETED" });
      expect(snap.tasks.length).toBe(1);
    } finally {
      await daemon.shutdown();
    }
  });

  it("prevents simultaneous writers for one repository", async () => {
    const repoPath = await setupRepo();
    const daemon = await createDaemonServer({ repoPath, port: 0, providers: providers(repoPath, 300) });
    try {
      const { client } = await DaemonClient.fromRepo(repoPath);
      await client.request("POST", "/v1/runs", { repoPath, goal: "first" });
      await expect(client.request("POST", "/v1/runs", { repoPath, goal: "second" })).rejects.toThrow(/locked/);
    } finally {
      await daemon.shutdown();
    }
  });

  it("rejects malformed mutation input and binds locally by default", async () => {
    const repoPath = await setupRepo();
    const daemon = await createDaemonServer({ repoPath, port: 0, providers: providers(repoPath) });
    try {
      expect(daemon.info.host).toBe("127.0.0.1");
      const { client } = await DaemonClient.fromRepo(repoPath);
      await expect(client.request("POST", "/v1/runs", { repoPath, goal: "" })).rejects.toThrow(/goal/);
    } finally {
      await daemon.shutdown();
    }
  });

  it("pauses, resumes, cancels, and recovers stale repository locks", async () => {
    const repoPath = await setupRepo();
    const daemon = await createDaemonServer({ repoPath, port: 0, providers: providers(repoPath, 200) });
    try {
      const { client } = await DaemonClient.fromRepo(repoPath);
      const started = await client.request<{ runId: string }>("POST", "/v1/runs", { repoPath, goal: "pause me" });
      await client.request("POST", `/v1/runs/${started.runId}/pause`, {});
      await waitForState(client, started.runId, "PAUSED");
      await client.request("POST", `/v1/runs/${started.runId}/resume`, {});
      await waitForState(client, started.runId, "COMPLETED", 8000);

      const cancelRun = await client.request<{ runId: string }>("POST", "/v1/runs", { repoPath, goal: "cancel me" });
      await client.request("POST", `/v1/runs/${cancelRun.runId}/cancel`, {});
      await waitForState(client, cancelRun.runId, "CANCELLED");

      const store = Store.open(join(repoPath, ".agent-relay", "state.sqlite"));
      try {
        store.acquireRepositoryLock({
          repoPath,
          runId: "run_old_stale",
          daemonId: "daemon_old",
          pid: 1,
          staleAfterMs: -1,
        });
        const recovered = store.acquireRepositoryLock({
          repoPath,
          runId: "run_stale_recovery",
          daemonId: "daemon_test",
          pid: 1,
          staleAfterMs: -1,
        });
        expect(recovered.acquired).toBe(true);
        expect(recovered.staleRecovered).toBe(true);
      } finally {
        store.close();
      }
    } finally {
      await daemon.shutdown();
    }
  });

  it("recovers durable resumable runs and does not replay completed runs", async () => {
    const repoPath = await setupRepo();
    const calls = { count: 0 };
    await mkdir(join(repoPath, ".agent-relay"), { recursive: true });
    let store = Store.open(join(repoPath, ".agent-relay", "state.sqlite"));
    const projectId = store.upsertProject(repoPath, "recover");
    const resumable = store.createRun({
      projectId,
      goal: "recover me",
      config: {
        ...defaultConfig(),
        verifiers: [{ id: "tests", command: process.execPath, args: ["check.js"], required: true, timeoutSeconds: 30, kind: "unit_test" }],
      },
    });
    const completed = store.createRun({ projectId, goal: "already done", config: defaultConfig() });
    store.applyTransition({ runId: completed.id, priorState: "CREATED", nextState: "CANCELLED", reason: "terminal fixture" });
    store.close();

    const daemon = await createDaemonServer({ repoPath, port: 0, providers: providers(repoPath, 0, calls) });
    try {
      const { client } = await DaemonClient.fromRepo(repoPath);
      await waitForState(client, resumable.id, "COMPLETED", 5000);
      const afterCalls = calls.count;
      await new Promise((r) => setTimeout(r, 200));
      expect(calls.count).toBe(afterCalls);
      store = Store.open(join(repoPath, ".agent-relay", "state.sqlite"));
      try {
        expect(store.listRunOperations(resumable.id).some((op) => op.operationType === "restart_reconcile")).toBe(true);
        expect(store.getRun(completed.id)?.state).toBe("CANCELLED");
      } finally {
        store.close();
      }
    } finally {
      await daemon.shutdown();
    }
  });
});
