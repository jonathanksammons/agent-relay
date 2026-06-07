import { describe, it, expect } from "vitest";
import { selectProvider, shouldHandOff, type ProviderRoutingInfo } from "@agent-relay/core";
import type { UsageState, UsageStatus, AgentId } from "@agent-relay/protocol";

function usage(provider: AgentId, status: UsageStatus, pct: number | null = null): UsageState {
  return {
    provider,
    status,
    estimatedRemainingPercent: pct,
    source: "local_estimate",
    confidence: "medium",
    resetAt: null,
    warning: null,
    updatedAt: new Date().toISOString(),
  };
}

function info(id: AgentId, status: UsageStatus, pct: number | null = null, over: Partial<ProviderRoutingInfo> = {}): ProviderRoutingInfo {
  return {
    id,
    usage: usage(id, status, pct),
    recentSuccess: 0.7,
    repeatedFailures: 0,
    protocolFailures: 0,
    preserveReserveFor: [],
    ...over,
  };
}

describe("scheduler routing", () => {
  it("prefers Claude for planning and Codex for implementation when healthy", () => {
    const providers = [info("claude", "HEALTHY", 90), info("codex", "HEALTHY", 90)];
    expect(selectProvider("PLANNER", providers).agent).toBe("claude");
    expect(selectProvider("IMPLEMENTER", providers).agent).toBe("codex");
    expect(selectProvider("REVIEWER", providers).agent).toBe("claude");
    expect(selectProvider("REPAIRER", providers).agent).toBe("codex");
  });

  it("reverses to Claude as implementer when Codex is unavailable", () => {
    const providers = [info("claude", "HEALTHY", 90), info("codex", "UNAVAILABLE", 2)];
    const d = selectProvider("IMPLEMENTER", providers);
    expect(d.agent).toBe("claude");
    expect(d.scores.find((s) => s.agent === "codex")?.excluded).toBe(true);
  });

  it("reverses to Codex as planner when Claude is unavailable", () => {
    const providers = [info("claude", "UNAVAILABLE", 1), info("codex", "HEALTHY", 80)];
    expect(selectProvider("PLANNER", providers).agent).toBe("codex");
  });

  it("penalizes a RESERVE provider for routine roles", () => {
    const providers = [info("claude", "RESERVE", 10), info("codex", "HEALTHY", 80)];
    expect(selectProvider("IMPLEMENTER", providers).agent).toBe("codex");
  });

  it("allows a RESERVE provider for its protected purpose", () => {
    const providers = [
      info("claude", "RESERVE", 10, { preserveReserveFor: ["final_audit"] }),
      info("codex", "CONSTRAINED", 25),
    ];
    // For final audit, the reserve penalty should not apply to claude.
    const d = selectProvider("FINAL_AUDITOR", providers, "medium", "final_audit");
    expect(d.agent).toBe("claude");
  });

  it("applies repeated-failure and protocol penalties", () => {
    const providers = [
      info("claude", "HEALTHY", 90, { repeatedFailures: 5, protocolFailures: 3 }),
      info("codex", "HEALTHY", 90),
    ];
    // Despite Claude being preferred for PLANNER, heavy penalties flip it to codex.
    expect(selectProvider("PLANNER", providers).agent).toBe("codex");
  });

  it("returns null when both providers are unavailable", () => {
    const providers = [info("claude", "UNAVAILABLE", 1), info("codex", "UNAVAILABLE", 1)];
    expect(selectProvider("IMPLEMENTER", providers).agent).toBeNull();
  });

  it("flags handoff when active provider hits reserve/unavailable", () => {
    expect(shouldHandOff(usage("codex", "RESERVE", 10))).toBe(true);
    expect(shouldHandOff(usage("codex", "UNAVAILABLE", 1))).toBe(true);
    expect(shouldHandOff(usage("codex", "HEALTHY", 80))).toBe(false);
  });

  it("lets task cost influence selection at the margin", () => {
    const providers = [info("claude", "CONSTRAINED", 22), info("codex", "CONSTRAINED", 24)];
    const trivial = selectProvider("IMPLEMENTER", providers, "trivial");
    const xl = selectProvider("IMPLEMENTER", providers, "xl");
    expect(trivial.score).toBeGreaterThan(xl.score);
  });
});
