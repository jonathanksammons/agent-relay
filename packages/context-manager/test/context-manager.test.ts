import { describe, it, expect } from "vitest";
import { buildContextBundle } from "@agent-relay/context-manager";
import type { TaskDefinition, ReviewFinding } from "@agent-relay/protocol";

const task: TaskDefinition = {
  taskId: "task_1",
  title: "Add feature",
  objective: "Implement X",
  dependencies: [],
  allowedPaths: ["src/"],
  forbiddenPaths: ["infra/"],
  acceptanceCriterionIds: ["ac_1"],
  requiredChecks: ["tests"],
  estimatedComplexity: "small",
  status: "ready",
};

const critical: ReviewFinding = {
  findingId: "f1",
  taskId: "task_1",
  severity: "critical",
  category: "correctness",
  file: "src/a.ts",
  problem: "null deref",
  evidence: "line 10",
  requiredChange: "guard null",
  verificationMethod: "tests",
  blocking: true,
};

describe("context manager", () => {
  it("includes protected sections and the current task", () => {
    const b = buildContextBundle({
      goal: "Build the thing",
      acceptanceCriteria: [{ id: "ac_1", description: "must work" }],
      permanentConstraints: ["no deploy"],
      architectureDecisions: [],
      currentTask: task,
      relevantFiles: [],
      latestDiff: "",
      latestErrors: "",
      unresolvedFindings: [critical],
      priorAttempts: [],
    });
    expect(b.text).toContain("== GOAL ==");
    expect(b.text).toContain("ac_1");
    expect(b.text).toContain("no deploy");
    expect(b.text).toContain("task_1");
    expect(b.text).toContain("UNRESOLVED CRITICAL FINDINGS");
    expect(b.text).toContain("f1");
  });

  it("never summarizes away protected sections under tight budget", () => {
    const bigDiff = "x".repeat(100_000);
    const b = buildContextBundle(
      {
        goal: "Critical goal text",
        acceptanceCriteria: [{ id: "ac_1", description: "must work" }],
        permanentConstraints: ["NEVER delete prod"],
        architectureDecisions: ["big".repeat(5000)],
        currentTask: task,
        relevantFiles: [{ path: "src/a.ts", summary: "y".repeat(50_000) }],
        latestDiff: bigDiff,
        latestErrors: "known regression: test foo fails",
        unresolvedFindings: [critical],
        priorAttempts: ["z".repeat(50_000)],
      },
      500, // very tight budget
    );
    expect(b.truncated).toBe(true);
    // Protected content survives:
    expect(b.text).toContain("Critical goal text");
    expect(b.text).toContain("NEVER delete prod");
    expect(b.text).toContain("known regression");
    expect(b.text).toContain("f1");
  });
});
