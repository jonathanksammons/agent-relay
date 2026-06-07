import { describe, it, expect } from "vitest";
import { tmpdir } from "node:os";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { Store, migrationStatus, openDatabase, runMigrations } from "@agent-relay/persistence";

async function tmpDb(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ar-db-"));
  return join(dir, "state.sqlite");
}

describe("migrations", () => {
  it("applies migrations and reports status", async () => {
    const path = await tmpDb();
    const db = openDatabase(path);
    const before = migrationStatus(db);
    expect(before.current).toBe(0);
    expect(before.pending.length).toBeGreaterThan(0);
    const r = runMigrations(db);
    expect(r.applied).toContain(1);
    const after = migrationStatus(db);
    expect(after.pending).toHaveLength(0);
    expect(after.current).toBe(after.latest);
    db.close();
  });

  it("is idempotent on re-run", async () => {
    const path = await tmpDb();
    const db = openDatabase(path);
    runMigrations(db);
    const second = runMigrations(db);
    expect(second.applied).toHaveLength(0);
    db.close();
  });
});

describe("store + crash recovery", () => {
  it("persists transitions and recovers resumable runs after reopen", async () => {
    const path = await tmpDb();
    let store = Store.open(path);
    const projectId = store.upsertProject("C:/repo", "repo");
    const run = store.createRun({ projectId, goal: "do a thing", config: { version: 1 } });
    store.applyTransition({ runId: run.id, priorState: "CREATED", nextState: "ANALYZING", reason: "start" });
    store.applyTransition({ runId: run.id, priorState: "ANALYZING", nextState: "PLANNING", reason: "plan" });
    store.applyTransition({ runId: run.id, priorState: "PLANNING", nextState: "IMPLEMENTING", reason: "impl", activeAgent: "codex", activeRole: "IMPLEMENTER" });
    store.close();

    // Simulate daemon restart.
    store = Store.open(path);
    const resumable = store.listResumableRuns();
    expect(resumable.map((r) => r.id)).toContain(run.id);
    const reopened = store.getRun(run.id)!;
    expect(reopened.state).toBe("IMPLEMENTING");
    expect(reopened.activeAgent).toBe("codex");

    const transitions = store.listTransitions(run.id);
    expect(transitions).toHaveLength(3);
    expect(transitions.at(-1)?.nextState).toBe("IMPLEMENTING");
    store.close();
  });

  it("excludes terminal runs from resume", async () => {
    const path = await tmpDb();
    const store = Store.open(path);
    const projectId = store.upsertProject("C:/repo2", "repo2");
    const run = store.createRun({ projectId, goal: "g", config: {} });
    store.applyTransition({ runId: run.id, priorState: "CREATED", nextState: "CANCELLED", reason: "user" });
    expect(store.listResumableRuns().map((r) => r.id)).not.toContain(run.id);
    store.close();
  });

  it("tracks task attempts and usage snapshots", async () => {
    const path = await tmpDb();
    const store = Store.open(path);
    const projectId = store.upsertProject("C:/repo3", "repo3");
    const run = store.createRun({ projectId, goal: "g", config: {} });
    store.insertTasks(run.id, [
      {
        taskId: "task_1",
        title: "t",
        objective: "o",
        dependencies: [],
        allowedPaths: [],
        forbiddenPaths: [],
        acceptanceCriterionIds: [],
        requiredChecks: [],
        estimatedComplexity: "small",
        status: "ready",
      },
    ]);
    expect(store.incrementTaskAttempts("task_1")).toBe(1);
    expect(store.incrementTaskAttempts("task_1")).toBe(2);

    store.recordUsage({
      provider: "codex",
      status: "RESERVE",
      estimatedRemainingPercent: 10,
      source: "provider",
      confidence: "high",
      resetAt: null,
      warning: null,
      updatedAt: new Date().toISOString(),
    });
    expect(store.latestUsage("codex")?.status).toBe("RESERVE");
    store.close();
  });
});
