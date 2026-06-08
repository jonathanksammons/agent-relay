import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateProviders } from "../src/validate-providers.js";
import { activePersistedCooldown } from "@agent-relay/usage-manager";
import { FakeProvider, type FakeResponse } from "@agent-relay/provider-fake";
import type { AgentExecutionRequest, AgentId, AgentProvider } from "@agent-relay/protocol";

// Fixture providers: Claude implements add() for real (edits math.js), Codex is
// rate-limited when asked to review. No paid calls are made.
function makeFixtureProvider(id: AgentId, mode: "implement" | "rate_limit" | "approve"): AgentProvider {
  const handler = async (req: AgentExecutionRequest): Promise<FakeResponse> => {
    if (req.expectedOutput === "ImplementationResult") {
      return {
        raw: JSON.stringify({ taskId: "validation_add", outcome: "completed", summary: "added", changedFiles: ["math.js"], recommendedNextAction: "review" }),
        sideEffect: async () => {
          const { writeFile } = await import("node:fs/promises");
          await writeFile(join(req.workingDirectory, "math.js"), "function add(a, b) { return a + b; }\nmodule.exports = { add };\n");
        },
      };
    }
    // ReviewResult
    if (mode === "rate_limit") {
      return { errorCategory: "provider_rate_limit", usageWarning: { provider: id, status: "UNAVAILABLE", source: "rate_limit_header", confidence: "high", resetAt: new Date(Date.now() + 3_600_000).toISOString(), warning: "rate limited", message: "rate limit" } };
    }
    return { raw: JSON.stringify({ taskId: "validation_add", verdict: "approved", findings: [], verifiedAcceptanceCriterionIds: ["validation_add"], unverifiedAcceptanceCriterionIds: [], deferredChecks: [], recommendedNextAction: "final_verify" }) };
  };
  return new FakeProvider({ id, handler });
}

describe("provider validation command", () => {
  it("dry-run reports normalized task, safe args, and no provider call result", async () => {
    const reportRoot = await mkdtemp(join(tmpdir(), "ar-provider-validation-"));
    const { report, reportPath } = await validateProviders({
      mode: "dry-run",
      provider: "both",
      keepTemp: false,
      verbose: true,
      reportRoot,
    });
    expect(reportPath).toContain(reportRoot);
    expect(report.live).toBeNull();
    expect(JSON.stringify(report)).toContain("validation_add");
    expect(JSON.stringify(report)).toContain("claude");
    expect(JSON.stringify(report)).toContain("codex");
  });

  it("#10 strict both-provider validation stays PARTIAL when the reviewer is rate-limited", async () => {
    const reportRoot = await mkdtemp(join(tmpdir(), "ar-strict-"));
    const cooldownPath = join(reportRoot, "provider-cooldowns.json");
    const { report } = await validateProviders({
      mode: "live",
      provider: "both",
      keepTemp: false,
      verbose: true,
      reportRoot,
      cooldownPath,
      requireBoth: true, // strict
      makeProvider: (id) => makeFixtureProvider(id, id === "claude" ? "implement" : "rate_limit"),
    });
    const live = report.live as Record<string, unknown>;
    expect(report.validationMode).toBe("strict");
    expect(live.overall).toBe("partial");
    expect(live.reviewIndependence).toBe("independent_attempted_failed");
    // Strict mode must NOT silently convert to same-provider review.
    expect(live.bothProviderHandoff).toBe("review_failed_after_handoff");
    expect(activePersistedCooldown(cooldownPath, "codex")).toBeTruthy();
  });

  it("#11 resilient both-provider validation completes via same-provider fallback", async () => {
    const reportRoot = await mkdtemp(join(tmpdir(), "ar-resilient-"));
    const { report } = await validateProviders({
      mode: "live",
      provider: "both",
      keepTemp: false,
      verbose: true,
      reportRoot,
      allowFallback: true, // resilient
      makeProvider: (id) => makeFixtureProvider(id, id === "claude" ? "implement" : "rate_limit"),
    });
    const live = report.live as Record<string, unknown>;
    expect(report.validationMode).toBe("resilient");
    expect(live.overall).toBe("completed_with_fallback");
    expect(live.reviewIndependence).toBe("same_provider_fallback");
  });

  it("does not run a live Codex review while Codex is on persisted cooldown (reports pending)", async () => {
    const reportRoot = await mkdtemp(join(tmpdir(), "ar-cooldown-gate-"));
    const { report } = await validateProviders({
      mode: "live",
      provider: "both",
      keepTemp: false,
      verbose: true,
      reportRoot,
      requireBoth: true,
      isOnCooldown: (id) => (id === "codex" ? { availableAt: new Date(Date.now() + 3_600_000).toISOString(), resetAt: new Date(Date.now() + 3_600_000).toISOString() } : null),
      makeProvider: (id) => makeFixtureProvider(id, "implement"),
    });
    const live = report.live as Record<string, unknown>;
    expect(live.overall).toBe("pending_provider_availability");
    expect(JSON.stringify(live.attempts)).toContain("skipped_provider_unavailable");
  });

  it("strict mode uses persisted cooldown after a prior rate-limit failure", async () => {
    const reportRoot = await mkdtemp(join(tmpdir(), "ar-strict-cooldown-"));
    const cooldownPath = join(reportRoot, "provider-cooldowns.json");
    await validateProviders({
      mode: "live",
      provider: "both",
      keepTemp: false,
      verbose: true,
      reportRoot,
      cooldownPath,
      requireBoth: true,
      makeProvider: (id) => makeFixtureProvider(id, id === "claude" ? "implement" : "rate_limit"),
    });
    const { report } = await validateProviders({
      mode: "live",
      provider: "both",
      keepTemp: false,
      verbose: true,
      reportRoot,
      cooldownPath,
      requireBoth: true,
      makeProvider: (id) => makeFixtureProvider(id, "approve"),
    });
    const live = report.live as Record<string, unknown>;
    expect(live.overall).toBe("pending_provider_availability");
    expect(JSON.stringify(live.attempts)).toContain("skipped_provider_unavailable");
  });
});
