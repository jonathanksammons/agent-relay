import type { AgentId, AgentRole, UsageState, UsageStatus, Complexity } from "@agent-relay/protocol";

/**
 * Usage-aware role scheduler (spec §11). Roles belong to the orchestrator, not to
 * a model. These are *preferences*; every provider can perform every role, and the
 * scheduler reverses roles when a provider is constrained/unavailable.
 */

export const DEFAULT_PREFERRED: Record<AgentRole, AgentId> = {
  PLANNER: "claude",
  REVIEWER: "claude",
  FAILURE_ANALYST: "claude",
  FINAL_AUDITOR: "claude",
  IMPLEMENTER: "codex",
  REPAIRER: "codex",
};

const COMPLEXITY_COST: Record<Complexity, number> = {
  trivial: 0.05,
  small: 0.1,
  medium: 0.2,
  large: 0.35,
  xl: 0.5,
};

const STATUS_AVAILABILITY: Record<UsageStatus, number> = {
  HEALTHY: 1,
  CONSTRAINED: 0.7,
  RESERVE: 0.3,
  UNKNOWN: 0.5,
  UNAVAILABLE: 0, // hard-excluded below
};

export interface ProviderRoutingInfo {
  id: AgentId;
  usage: UsageState;
  /** EWMA of recent task success in [0,1]. */
  recentSuccess: number;
  /** Count of recent repeated failures for this provider. */
  repeatedFailures: number;
  /** Count of recent protocol-validation failures. */
  protocolFailures: number;
  /** Roles this provider is reserved for (config.preserveReserveFor). */
  preserveReserveFor: string[];
}

export interface RoutingDecision {
  agent: AgentId | null;
  role: AgentRole;
  score: number;
  reason: string;
  scores: Array<{ agent: AgentId; score: number; excluded: boolean; note: string }>;
}

function roleSuitability(agent: AgentId, role: AgentRole): number {
  return DEFAULT_PREFERRED[role] === agent ? 0.3 : 0;
}

function usageScore(usage: UsageState): number {
  // Prefer measured remaining percent when available; otherwise use status band.
  if (usage.estimatedRemainingPercent !== null) {
    return Math.max(0, Math.min(1, usage.estimatedRemainingPercent / 100));
  }
  return STATUS_AVAILABILITY[usage.status];
}

/**
 * Compute the best provider for a role:
 *   score = availability + roleSuitability + remainingUsage + recentSuccess
 *           - taskCost - repeatedFailurePenalty - protocolFailurePenalty
 * UNAVAILABLE providers are hard-excluded. A role this provider is *reserving*
 * for incurs a penalty unless the role matches the reserve purpose.
 */
export function selectProvider(
  role: AgentRole,
  providers: ProviderRoutingInfo[],
  taskComplexity: Complexity = "medium",
  reservePurpose?: string,
): RoutingDecision {
  const cost = COMPLEXITY_COST[taskComplexity];
  const scores: RoutingDecision["scores"] = [];
  let best: { agent: AgentId; score: number; reason: string } | null = null;

  for (const p of providers) {
    if (p.usage.status === "UNAVAILABLE") {
      scores.push({ agent: p.id, score: -Infinity, excluded: true, note: "unavailable" });
      continue;
    }

    const availability = STATUS_AVAILABILITY[p.usage.status];
    const suitability = roleSuitability(p.id, role);
    const usage = usageScore(p.usage);
    const success = p.recentSuccess;
    const repeatPenalty = p.repeatedFailures * 0.25;
    const protocolPenalty = p.protocolFailures * 0.2;

    // Reserve handling: if a provider is in RESERVE and the role isn't part of its
    // protected purpose, discourage spending it on routine work. If the role IS
    // its reserved purpose, actively prefer it (that's what it was saved for).
    let reservePenalty = 0;
    let note = "";
    if (p.usage.status === "RESERVE") {
      const matchesPurpose = reservePurpose && p.preserveReserveFor.includes(reservePurpose);
      if (!matchesPurpose) {
        reservePenalty = 0.6;
        note = "reserve-penalty";
      } else {
        reservePenalty = -0.6; // bonus: use the reserved provider for its purpose
        note = "reserve-allowed";
      }
    }

    const score =
      availability +
      suitability +
      usage +
      success -
      cost -
      repeatPenalty -
      protocolPenalty -
      reservePenalty;

    scores.push({ agent: p.id, score: Number(score.toFixed(4)), excluded: false, note });

    if (!best || score > best.score) {
      best = {
        agent: p.id,
        score,
        reason:
          DEFAULT_PREFERRED[role] === p.id
            ? `preferred agent for ${role}`
            : `reassigned to ${p.id} for ${role} (best available score)`,
      };
    }
  }

  if (!best) {
    return { agent: null, role, score: -Infinity, reason: "no available provider", scores };
  }
  return { agent: best.agent, role, score: Number(best.score.toFixed(4)), reason: best.reason, scores };
}

/** Whether the currently-active implementer should hand off (spec §11). */
export function shouldHandOff(usage: UsageState): boolean {
  return usage.status === "RESERVE" || usage.status === "UNAVAILABLE";
}

/**
 * Provider error categories that should trigger role-failure fallback to another
 * capable provider rather than failing the run. These are availability problems,
 * not defects in the work: rate limiting, usage exhaustion, capacity, provider
 * unavailability, request timeout, or a lost authentication session.
 */
export const RECOVERABLE_PROVIDER_FAILURES: ReadonlySet<string> = new Set([
  "provider_rate_limit",
  "provider_usage_exhausted",
  "provider_capacity",
  "provider_unavailable",
  "provider_timeout",
  "provider_auth",
]);

export function isRecoverableProviderFailure(category: string | undefined | null): boolean {
  return !!category && RECOVERABLE_PROVIDER_FAILURES.has(category);
}
