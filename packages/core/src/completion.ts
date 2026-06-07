import type { AgentRelayConfig } from "./config.js";
import type { ReviewFinding, VerificationResult } from "@agent-relay/protocol";

export interface CompletionInputs {
  allTasksClosed: boolean;
  requiredVerifications: Array<{ kind: string; result: VerificationResult }>;
  unresolvedFindings: ReviewFinding[];
  /** Acceptance criteria that are automatically verifiable and their pass state. */
  automatedCriteria: Array<{ id: string; verified: boolean }>;
  /** Whether any non-automated criteria remain (visual/manual/human). */
  hasDeferredItems: boolean;
}

export interface CompletionDecision {
  complete: boolean;
  finalState: "COMPLETED" | "COMPLETED_WITH_DEFERRED_AUDIT" | null;
  blockers: string[];
}

/**
 * Default completion policy (spec §12). Visual/manual checks may remain deferred;
 * final human approval is not required. We never mark deferred checks as "passed".
 */
export function evaluateCompletion(
  cfg: AgentRelayConfig,
  inputs: CompletionInputs,
): CompletionDecision {
  const blockers: string[] = [];

  if (!inputs.allTasksClosed) blockers.push("not all implementation tasks are closed");

  const byKind = (kind: string) =>
    inputs.requiredVerifications.filter((v) => v.kind === kind).map((v) => v.result);
  const anyFailed = (results: VerificationResult[]) =>
    results.some((r) => r.status !== "passed" && r.status !== "skipped");

  if (cfg.completion.requireBuildSuccess && anyFailed(byKind("build"))) {
    blockers.push("required build did not pass");
  }
  if (
    cfg.completion.requireTestsSuccess &&
    (anyFailed(byKind("unit_test")) || anyFailed(byKind("integration_test")))
  ) {
    blockers.push("required tests did not pass");
  }
  if (
    cfg.completion.requireLintSuccess &&
    (anyFailed(byKind("lint")) || anyFailed(byKind("format")) || anyFailed(byKind("typecheck")))
  ) {
    blockers.push("required lint/format/typecheck did not pass");
  }

  if (cfg.completion.requireZeroCriticalFindings) {
    const criticalOpen = inputs.unresolvedFindings.filter(
      (f) => f.severity === "critical" || (f.severity === "high" && f.blocking),
    );
    if (criticalOpen.length > 0) {
      blockers.push(`${criticalOpen.length} unresolved critical/high-blocking finding(s)`);
    }
  }

  const automatedUnverified = inputs.automatedCriteria.filter((c) => !c.verified);
  if (automatedUnverified.length > 0) {
    blockers.push(`${automatedUnverified.length} automatically-verifiable criteria not verified`);
  }

  if (blockers.length > 0) {
    return { complete: false, finalState: null, blockers };
  }

  const finalState =
    inputs.hasDeferredItems && cfg.completion.allowDeferredAuditItems
      ? "COMPLETED_WITH_DEFERRED_AUDIT"
      : inputs.hasDeferredItems
        ? "COMPLETED_WITH_DEFERRED_AUDIT" // still cannot claim deferred passed; complete-with-audit
        : "COMPLETED";

  return { complete: true, finalState, blockers: [] };
}
