import { describe, it, expect } from "vitest";
import { UsageManager, statusFromPercent, DEFAULT_THRESHOLDS } from "@agent-relay/usage-manager";

describe("usage manager", () => {
  it("maps percentages to status bands", () => {
    expect(statusFromPercent(90, DEFAULT_THRESHOLDS)).toBe("HEALTHY");
    expect(statusFromPercent(25, DEFAULT_THRESHOLDS)).toBe("CONSTRAINED");
    expect(statusFromPercent(10, DEFAULT_THRESHOLDS)).toBe("RESERVE");
    expect(statusFromPercent(2, DEFAULT_THRESHOLDS)).toBe("UNAVAILABLE");
  });

  it("returns UNKNOWN with no signals", () => {
    const m = new UsageManager();
    const s = m.resolve("claude");
    expect(s.status).toBe("UNKNOWN");
    expect(s.source).toBe("unknown");
  });

  it("prefers provider source over local estimate", () => {
    const m = new UsageManager();
    m.recordLocalEstimate("codex", 80);
    m.ingest("codex", {
      source: "provider",
      confidence: "high",
      estimatedRemainingPercent: 12,
      at: new Date().toISOString(),
    });
    const s = m.resolve("codex");
    expect(s.source).toBe("provider");
    expect(s.status).toBe("RESERVE");
    expect(s.estimatedRemainingPercent).toBe(12);
  });

  it("never presents a local estimate as exact provider balance (labels source/confidence)", () => {
    const m = new UsageManager();
    m.recordLocalEstimate("codex", 28);
    const s = m.resolve("codex");
    expect(s.source).toBe("local_estimate");
    expect(s.confidence).toBe("low");
    expect(s.estimatedRemainingPercent).toBe(28);
  });

  it("honors manual override above all signals", () => {
    const m = new UsageManager();
    m.ingest("claude", {
      source: "provider",
      confidence: "high",
      estimatedRemainingPercent: 95,
      at: new Date().toISOString(),
    });
    m.setManualMode("claude", "reserve");
    const s = m.resolve("claude");
    expect(s.status).toBe("RESERVE");
    expect(s.source).toBe("manual_override");
  });

  it("ingests a CLI-warning status signal without a percentage", () => {
    const m = new UsageManager();
    m.ingest("claude", {
      source: "cli_warning",
      confidence: "medium",
      estimatedRemainingPercent: null,
      status: "CONSTRAINED",
      warning: "approaching usage limit",
      at: new Date().toISOString(),
    });
    const s = m.resolve("claude");
    expect(s.status).toBe("CONSTRAINED");
    expect(s.estimatedRemainingPercent).toBeNull();
    expect(s.warning).toContain("limit");
  });
});
