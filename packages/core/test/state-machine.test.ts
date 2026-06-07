import { describe, it, expect } from "vitest";
import { canTransition, assertTransition, allowedTransitions, isTerminal } from "@agent-relay/core";

describe("state machine", () => {
  it("allows the canonical happy-path flow", () => {
    expect(canTransition("CREATED", "ANALYZING")).toBe(true);
    expect(canTransition("ANALYZING", "PLANNING")).toBe(true);
    expect(canTransition("PLANNING", "IMPLEMENTING")).toBe(true);
    expect(canTransition("IMPLEMENTING", "VERIFYING")).toBe(true);
    expect(canTransition("VERIFYING", "REVIEWING")).toBe(true);
    expect(canTransition("REVIEWING", "FINAL_VERIFYING")).toBe(true);
    expect(canTransition("FINAL_VERIFYING", "COMPLETED")).toBe(true);
    expect(canTransition("FINAL_VERIFYING", "COMPLETED_WITH_DEFERRED_AUDIT")).toBe(true);
  });

  it("rejects illegal transitions", () => {
    expect(canTransition("CREATED", "COMPLETED")).toBe(false);
    expect(canTransition("PLANNING", "REVIEWING")).toBe(false);
    expect(canTransition("COMPLETED", "IMPLEMENTING")).toBe(false);
    expect(() => assertTransition("CREATED", "COMPLETED")).toThrow(/Illegal state transition/);
  });

  it("allows operator transitions from any non-terminal state", () => {
    for (const s of ["ANALYZING", "IMPLEMENTING", "REVIEWING", "REPAIRING"] as const) {
      expect(canTransition(s, "PAUSED")).toBe(true);
      expect(canTransition(s, "CANCELLED")).toBe(true);
      expect(canTransition(s, "FAILED")).toBe(true);
    }
  });

  it("resumes from PAUSED back into working states", () => {
    expect(canTransition("PAUSED", "IMPLEMENTING")).toBe(true);
    expect(canTransition("PAUSED", "VERIFYING")).toBe(true);
  });

  it("supports role reversal via SWITCHING_AGENT", () => {
    expect(canTransition("IMPLEMENTING", "SWITCHING_AGENT")).toBe(true);
    expect(canTransition("SWITCHING_AGENT", "IMPLEMENTING")).toBe(true);
    expect(canTransition("SWITCHING_AGENT", "REPAIRING")).toBe(true);
  });

  it("marks terminal states", () => {
    expect(isTerminal("COMPLETED")).toBe(true);
    expect(isTerminal("COMPLETED_WITH_DEFERRED_AUDIT")).toBe(true);
    expect(isTerminal("FAILED")).toBe(true);
    expect(isTerminal("CANCELLED")).toBe(true);
    expect(isTerminal("IMPLEMENTING")).toBe(false);
    expect(allowedTransitions("COMPLETED")).toHaveLength(0);
  });

  it("never allows self-transition", () => {
    expect(canTransition("IMPLEMENTING", "IMPLEMENTING")).toBe(false);
  });
});
