import { describe, it, expect } from "vitest";
import { validateMessage, validateRawMessage, extractJsonCandidate } from "@agent-relay/protocol";

const validImpl = {
  taskId: "task_1",
  outcome: "completed",
  summary: "done",
  changedFiles: ["a.ts"],
  recommendedNextAction: "review",
};

describe("protocol validation", () => {
  it("accepts a valid message and applies defaults", () => {
    const r = validateMessage("ImplementationResult", validImpl);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.commandsRun).toEqual([]);
      expect(r.value.testsRun).toEqual([]);
    }
  });

  it("rejects a schema violation with a repair hint", () => {
    const r = validateMessage("ImplementationResult", { taskId: 5, outcome: "weird" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.length).toBeGreaterThan(0);
      expect(r.repairHint).toContain("ImplementationResult");
    }
  });

  it("extracts JSON from fenced code blocks", () => {
    const raw = "Here is the result:\n```json\n" + JSON.stringify(validImpl) + "\n```\nThanks!";
    const r = validateRawMessage("ImplementationResult", raw);
    expect(r.ok).toBe(true);
  });

  it("extracts a balanced JSON object embedded in prose", () => {
    const raw = `blah blah ${JSON.stringify(validImpl)} trailing text`;
    const candidate = extractJsonCandidate(raw);
    expect(candidate).toMatchObject({ taskId: "task_1" });
  });

  it("fails cleanly on malformed JSON", () => {
    const r = validateRawMessage("ImplementationResult", "not json at all {{{");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toBe("no_json_found");
  });

  it("validates a GoalAnalysis requiring at least one criterion", () => {
    const r = validateMessage("GoalAnalysis", { goalSummary: "x", acceptanceCriteria: [] });
    expect(r.ok).toBe(false);
  });
});
