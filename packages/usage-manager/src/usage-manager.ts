import type { AgentId, UsageState, UsageStatus, UsageSource, Confidence } from "@agent-relay/protocol";
import { nowIso } from "@agent-relay/shared";

/**
 * Multi-source usage system (spec §11). Exact subscription balance is frequently
 * NOT available from providers. We combine signals and ALWAYS label each value
 * with its source + confidence. A local estimate is never presented as an exact
 * provider balance.
 */

export interface UsageThresholds {
  constrainedPercent: number; // <= this => CONSTRAINED
  reservePercent: number; // <= this => RESERVE
  unavailablePercent: number; // <= this => UNAVAILABLE
}

export const DEFAULT_THRESHOLDS: UsageThresholds = {
  constrainedPercent: 30,
  reservePercent: 15,
  unavailablePercent: 5,
};

export type ManualMode = "auto" | "healthy" | "constrained" | "reserve" | "unavailable";

export interface UsageSignal {
  source: UsageSource;
  confidence: Confidence;
  /** 0-100 if known, else null. */
  estimatedRemainingPercent: number | null;
  /** Direct status override from a non-numeric signal (e.g. CLI warning). */
  status?: UsageStatus;
  resetAt?: string | null;
  warning?: string | null;
  at: string;
}

// Confidence ranking for choosing the authoritative signal.
const CONFIDENCE_RANK: Record<Confidence, number> = { high: 3, medium: 2, low: 1 };
const SOURCE_RANK: Record<UsageSource, number> = {
  provider: 6,
  rate_limit_header: 5,
  cli_warning: 4,
  manual_override: 7, // manual override wins when set
  local_estimate: 2,
  unknown: 1,
};

export function statusFromPercent(pct: number, t: UsageThresholds): UsageStatus {
  if (pct <= t.unavailablePercent) return "UNAVAILABLE";
  if (pct <= t.reservePercent) return "RESERVE";
  if (pct <= t.constrainedPercent) return "CONSTRAINED";
  return "HEALTHY";
}

export class UsageManager {
  private signals = new Map<AgentId, UsageSignal[]>();
  private manual = new Map<AgentId, ManualMode>();

  constructor(private thresholds: UsageThresholds = DEFAULT_THRESHOLDS) {}

  setThresholds(t: UsageThresholds): void {
    this.thresholds = t;
  }

  setManualMode(provider: AgentId, mode: ManualMode): void {
    this.manual.set(provider, mode);
  }

  /** Record any observed signal (provider quota, rate-limit header, CLI warning, local estimate). */
  ingest(provider: AgentId, signal: UsageSignal): void {
    const list = this.signals.get(provider) ?? [];
    list.push(signal);
    // Keep last 50 signals per provider.
    if (list.length > 50) list.splice(0, list.length - 50);
    this.signals.set(provider, list);
  }

  /** Track local request/token estimate as a low-confidence fallback signal. */
  recordLocalEstimate(provider: AgentId, estimatedRemainingPercent: number): void {
    this.ingest(provider, {
      source: "local_estimate",
      confidence: "low",
      estimatedRemainingPercent,
      at: nowIso(),
    });
  }

  /**
   * Resolve the current authoritative UsageState for a provider.
   * Manual override (non-auto) always wins. Otherwise pick the highest-ranked
   * recent signal by (source, confidence, recency).
   */
  resolve(provider: AgentId): UsageState {
    const manual = this.manual.get(provider);
    if (manual && manual !== "auto") {
      const status = manual.toUpperCase() as UsageStatus;
      return {
        provider,
        status,
        estimatedRemainingPercent: null,
        source: "manual_override",
        confidence: "high",
        resetAt: null,
        warning: `manual override: ${manual}`,
        updatedAt: nowIso(),
      };
    }

    const list = this.signals.get(provider) ?? [];
    if (list.length === 0) {
      return {
        provider,
        status: "UNKNOWN",
        estimatedRemainingPercent: null,
        source: "unknown",
        confidence: "low",
        resetAt: null,
        warning: null,
        updatedAt: nowIso(),
      };
    }

    const best = [...list].sort((a, b) => {
      const s = SOURCE_RANK[b.source] - SOURCE_RANK[a.source];
      if (s !== 0) return s;
      const c = CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence];
      if (c !== 0) return c;
      return Date.parse(b.at) - Date.parse(a.at);
    })[0]!;

    const status =
      best.status ??
      (best.estimatedRemainingPercent !== null
        ? statusFromPercent(best.estimatedRemainingPercent, this.thresholds)
        : "UNKNOWN");

    return {
      provider,
      status,
      estimatedRemainingPercent: best.estimatedRemainingPercent,
      source: best.source,
      confidence: best.confidence,
      resetAt: best.resetAt ?? null,
      warning: best.warning ?? null,
      updatedAt: best.at,
    };
  }
}
