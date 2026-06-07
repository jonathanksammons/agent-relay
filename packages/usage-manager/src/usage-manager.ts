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

/** Exponential cooldown configuration used when a provider reports no reset time. */
export interface CooldownPolicy {
  baseSeconds: number;
  maxSeconds: number;
  multiplier: number;
}

export const DEFAULT_COOLDOWN: CooldownPolicy = { baseSeconds: 60, maxSeconds: 3600, multiplier: 2 };

/**
 * A provider cooldown: the provider is treated as UNAVAILABLE until `availableAt`.
 * Created from a recoverable failure. Reset time (when reported by the provider)
 * is authoritative; otherwise an exponential backoff is used. Manual force clears it.
 */
export interface ProviderCooldown {
  provider: AgentId;
  category: string;
  /** Provider-reported reset time, if any (authoritative). */
  resetAt: string | null;
  /** When the provider may be routed to again. */
  availableAt: string;
  source: UsageSource;
  confidence: Confidence;
  warning: string | null;
  consecutiveFailures: number;
  createdAt: string;
}

export class UsageManager {
  private signals = new Map<AgentId, UsageSignal[]>();
  private manual = new Map<AgentId, ManualMode>();
  private cooldowns = new Map<AgentId, ProviderCooldown>();

  constructor(
    private thresholds: UsageThresholds = DEFAULT_THRESHOLDS,
    private cooldownPolicy: CooldownPolicy = DEFAULT_COOLDOWN,
  ) {}

  setCooldownPolicy(p: CooldownPolicy): void {
    this.cooldownPolicy = p;
  }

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

  /**
   * Record a recoverable provider failure and put the provider on cooldown so the
   * scheduler stops routing to it (spec: avoid retrying the limited provider before
   * its reset/cooldown). Reset time is authoritative; otherwise exponential backoff.
   */
  markUnavailable(
    provider: AgentId,
    opts: {
      category: string;
      resetAt?: string | null;
      warning?: string | null;
      source?: UsageSource;
      confidence?: Confidence;
      now?: number;
    },
  ): ProviderCooldown {
    const now = opts.now ?? Date.now();
    const prior = this.cooldowns.get(provider);
    const consecutiveFailures = (prior?.consecutiveFailures ?? 0) + 1;

    const resetMs = opts.resetAt ? Date.parse(opts.resetAt) : NaN;
    let availableAtMs: number;
    if (Number.isFinite(resetMs) && resetMs > now) {
      availableAtMs = resetMs;
    } else {
      const { baseSeconds, maxSeconds, multiplier } = this.cooldownPolicy;
      const backoff = Math.min(
        baseSeconds * Math.pow(multiplier, consecutiveFailures - 1),
        maxSeconds,
      );
      availableAtMs = now + backoff * 1000;
    }

    const cooldown: ProviderCooldown = {
      provider,
      category: opts.category,
      resetAt: opts.resetAt ?? null,
      availableAt: new Date(availableAtMs).toISOString(),
      source: opts.source ?? "rate_limit_header",
      confidence: opts.confidence ?? "high",
      warning: opts.warning ?? null,
      consecutiveFailures,
      createdAt: new Date(now).toISOString(),
    };
    this.cooldowns.set(provider, cooldown);
    return cooldown;
  }

  /** Re-apply a cooldown loaded from durable storage (survives daemon restart). */
  applyPersistedCooldown(cooldown: ProviderCooldown): void {
    this.cooldowns.set(cooldown.provider, cooldown);
  }

  /** The active cooldown for a provider, or undefined if none/expired. */
  activeCooldown(provider: AgentId, now = Date.now()): ProviderCooldown | undefined {
    const c = this.cooldowns.get(provider);
    if (!c) return undefined;
    return Date.parse(c.availableAt) > now ? c : undefined;
  }

  getCooldown(provider: AgentId): ProviderCooldown | undefined {
    return this.cooldowns.get(provider);
  }

  listCooldowns(): ProviderCooldown[] {
    return [...this.cooldowns.values()];
  }

  /** Manual force: clear cooldown so the provider can be rechecked/rerouted. */
  clearCooldown(provider: AgentId): void {
    this.cooldowns.delete(provider);
  }

  /** Note a successful execution: clears any cooldown and failure streak. */
  noteSuccess(provider: AgentId): void {
    this.cooldowns.delete(provider);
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
    // Manual override (including a manual force to a healthy state) wins over
    // everything, so an operator can always re-enable a provider.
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

    // An active cooldown forces UNAVAILABLE until its reset/backoff elapses, so we
    // do not re-route work to (or re-probe) a rate-limited provider before reset.
    const cooldown = this.activeCooldown(provider);
    if (cooldown) {
      return {
        provider,
        status: "UNAVAILABLE",
        estimatedRemainingPercent: null,
        source: cooldown.source,
        confidence: cooldown.confidence,
        resetAt: cooldown.resetAt ?? cooldown.availableAt,
        warning:
          cooldown.warning ??
          `cooling down after ${cooldown.category}; available at ${cooldown.availableAt}`,
        updatedAt: cooldown.createdAt,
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
