import { describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { Store } from "@agent-relay/persistence";
import { defaultConfig } from "@agent-relay/core";
import { nowIso } from "@agent-relay/shared";
import { createDaemonServer } from "@agent-relay/daemon";
import { createDashboardSnapshot } from "../src/server.js";

describe("dashboard snapshot", () => {
  it("returns real persisted run data for the selected repository", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ar-dashboard-"));
    await mkdir(join(dir, ".agent-relay"), { recursive: true });
    const store = Store.open(join(dir, ".agent-relay", "state.sqlite"));
    try {
      const projectId = store.upsertProject(dir, "sample");
      const run = store.createRun({ projectId, goal: "ship dashboard", config: defaultConfig() });
      store.insertCriteria(run.id, [
        {
          id: "ac-1",
          description: "Dashboard shows run state",
          verificationType: "automated",
          suggestedChecks: ["open dashboard"],
        },
      ]);
      store.insertTasks(run.id, [
        {
          taskId: "task-1",
          title: "Add dashboard",
          objective: "Expose run state over HTTP",
          dependencies: [],
          allowedPaths: ["apps/dashboard/**"],
          forbiddenPaths: [],
          acceptanceCriterionIds: ["ac-1"],
          requiredChecks: [],
          estimatedComplexity: "small",
          status: "pending",
        },
      ]);
      store.recordUsage({
        provider: "claude",
        status: "CONSTRAINED",
        estimatedRemainingPercent: null,
        source: "cli_warning",
        confidence: "high",
        resetAt: null,
        warning: "usage warning",
        updatedAt: nowIso(),
      });
      store.applyTransition({
        runId: run.id,
        priorState: "CREATED",
        nextState: "PAUSED",
        reason: "dashboard read-only fixture",
      });
    } finally {
      store.close();
    }

    const daemon = await createDaemonServer({ repoPath: dir, port: 0 });
    try {
      const snapshot = await createDashboardSnapshot({ repoPath: dir });
      expect(snapshot.daemon.connected).toBe(true);
      expect(snapshot.hasDatabase).toBe(true);
      expect(snapshot.selectedRun?.goal).toBe("ship dashboard");
      expect(snapshot.criteria).toHaveLength(1);
      expect(snapshot.tasks[0]?.taskId).toBe("task-1");
      expect(snapshot.usage[0]?.provider).toBe("claude");
    } finally {
      await daemon.shutdown();
    }
  });
});
