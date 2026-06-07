import { describe, it, expect } from "vitest";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import {
  UsageManager,
  writePersistedCooldown,
  readPersistedCooldowns,
  activePersistedCooldown,
  clearPersistedCooldown,
} from "@agent-relay/usage-manager";

describe("usage cooldown / reset handling", () => {
  it("a reported reset time blocks routing until reset (#6)", () => {
    const m = new UsageManager();
    m.ingest("codex", { source: "provider", confidence: "high", estimatedRemainingPercent: 90, at: new Date().toISOString() });
    const resetAt = new Date(Date.now() + 60_000).toISOString();
    m.markUnavailable("codex", { category: "provider_rate_limit", resetAt });

    const before = m.resolve("codex");
    expect(before.status).toBe("UNAVAILABLE");
    expect(before.resetAt).toBe(resetAt);
    expect(m.activeCooldown("codex")).toBeTruthy();

    // After the reset elapses, the cooldown no longer forces UNAVAILABLE.
    expect(m.activeCooldown("codex", Date.now() + 61_000)).toBeUndefined();
  });

  it("uses exponential backoff when no reset time is reported", () => {
    const m = new UsageManager(undefined, { baseSeconds: 10, maxSeconds: 100, multiplier: 2 });
    const now = Date.now();
    const c1 = m.markUnavailable("codex", { category: "provider_rate_limit", now });
    expect(Date.parse(c1.availableAt) - now).toBe(10_000);
    const c2 = m.markUnavailable("codex", { category: "provider_rate_limit", now });
    expect(Date.parse(c2.availableAt) - now).toBe(20_000);
    const c3 = m.markUnavailable("codex", { category: "provider_rate_limit", now });
    expect(Date.parse(c3.availableAt) - now).toBe(40_000);
  });

  it("a rate-limited provider is not presented as available again until reset (#5)", () => {
    const m = new UsageManager();
    m.ingest("codex", { source: "provider", confidence: "high", estimatedRemainingPercent: 90, at: new Date().toISOString() });
    m.markUnavailable("codex", { category: "provider_rate_limit", resetAt: new Date(Date.now() + 30_000).toISOString() });
    expect(m.resolve("codex").status).toBe("UNAVAILABLE");
  });

  it("manual force / clearCooldown permits recheck (#7)", () => {
    const m = new UsageManager();
    m.ingest("codex", { source: "provider", confidence: "high", estimatedRemainingPercent: 90, at: new Date().toISOString() });
    m.markUnavailable("codex", { category: "provider_rate_limit", resetAt: new Date(Date.now() + 60_000).toISOString() });
    expect(m.resolve("codex").status).toBe("UNAVAILABLE");

    m.clearCooldown("codex");
    expect(m.resolve("codex").status).toBe("HEALTHY"); // 90% signal restored
  });

  it("a successful execution clears the cooldown streak", () => {
    const m = new UsageManager();
    m.markUnavailable("codex", { category: "provider_timeout" });
    expect(m.activeCooldown("codex")).toBeTruthy();
    m.noteSuccess("codex");
    expect(m.activeCooldown("codex")).toBeUndefined();
  });

  it("manual override still wins over a cooldown (operator can re-enable)", () => {
    const m = new UsageManager();
    m.markUnavailable("claude", { category: "provider_rate_limit", resetAt: new Date(Date.now() + 60_000).toISOString() });
    m.setManualMode("claude", "healthy");
    expect(m.resolve("claude").status).toBe("HEALTHY");
  });

  it("persists cooldowns to a shared file and reads them back", () => {
    const dir = mkdtempSync(join(tmpdir(), "ar-cooldown-"));
    const path = join(dir, "provider-cooldowns.json");
    const availableAt = new Date(Date.now() + 60_000).toISOString();
    writePersistedCooldown(path, { provider: "codex", category: "provider_rate_limit", resetAt: availableAt, availableAt, createdAt: new Date().toISOString() });

    expect(readPersistedCooldowns(path).codex?.availableAt).toBe(availableAt);
    expect(activePersistedCooldown(path, "codex")).toBeTruthy();
    expect(activePersistedCooldown(path, "codex", Date.now() + 61_000)).toBeNull();

    clearPersistedCooldown(path, "codex");
    expect(activePersistedCooldown(path, "codex")).toBeNull();
  });
});
