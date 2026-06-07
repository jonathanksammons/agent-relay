import type {
  AgentEvent,
  AgentExecutionRequest,
  AgentProvider,
  AgentId,
  ProviderCapabilities,
  ProviderHealth,
  UsageState,
} from "@agent-relay/protocol";
import { nowIso } from "@agent-relay/shared";

/**
 * Deterministic, scriptable provider for tests (spec §3/§21). Implements the
 * same AgentProvider contract as the real adapters, so the orchestrator cannot
 * tell it apart. No network, no paid calls.
 */
export interface FakeResponse {
  /** Raw structured payload text the agent "returns" (validated downstream).
   *  Optional for error/rate-limit responses that never reach `completed`. */
  raw?: string;
  /** Optional filesystem/side effect performed when this execution runs. */
  sideEffect?: (req: AgentExecutionRequest) => Promise<void> | void;
  /** Optional usage warning event to emit mid-execution. */
  usageWarning?: Partial<UsageState> & { message: string };
  /** Force an error of this category instead of completing. */
  errorCategory?: string;
  /** Artificial delay in ms (kept tiny for tests). */
  delayMs?: number;
}

export type FakeHandler = (req: AgentExecutionRequest) => FakeResponse | Promise<FakeResponse>;

export interface FakeProviderOptions {
  id?: AgentId;
  handler: FakeHandler;
  usage?: () => UsageState;
  health?: () => ProviderHealth;
}

export class FakeProvider implements AgentProvider {
  readonly id: string;
  private readonly cancelled = new Set<string>();

  constructor(private readonly opts: FakeProviderOptions) {
    this.id = opts.id ?? "fake";
  }

  async capabilities(): Promise<ProviderCapabilities> {
    return {
      id: (this.opts.id ?? "fake") as AgentId,
      supportedRoles: ["PLANNER", "IMPLEMENTER", "REVIEWER", "FAILURE_ANALYST", "REPAIRER", "FINAL_AUDITOR"],
      supportsStreaming: true,
      supportsCancellation: true,
      supportsStructuredOutput: true,
      usageObservability: "estimate_only",
    };
  }

  async healthCheck(): Promise<ProviderHealth> {
    if (this.opts.health) return this.opts.health();
    return {
      id: (this.opts.id ?? "fake") as AgentId,
      status: "ready",
      authenticated: true,
      version: "fake-1.0.0",
      detail: "fake provider ready",
      checkedAt: nowIso(),
    };
  }

  async getUsageState(): Promise<UsageState> {
    if (this.opts.usage) return this.opts.usage();
    return {
      provider: (this.opts.id ?? "fake") as AgentId,
      status: "HEALTHY",
      estimatedRemainingPercent: 100,
      source: "local_estimate",
      confidence: "low",
      resetAt: null,
      warning: null,
      updatedAt: nowIso(),
    };
  }

  async *execute(request: AgentExecutionRequest): AsyncIterable<AgentEvent> {
    const evt = (e: Omit<AgentEvent, "executionId" | "at">): AgentEvent => ({
      ...e,
      executionId: request.executionId,
      at: nowIso(),
    });

    yield evt({ type: "started", message: `fake ${this.id} role=${request.role}` });

    if (request.signal?.aborted || this.cancelled.has(request.executionId)) {
      yield evt({ type: "cancelled", message: "aborted before run" });
      return;
    }

    const response = await this.opts.handler(request);
    if (response.delayMs) await new Promise((r) => setTimeout(r, response.delayMs));

    if (request.signal?.aborted || this.cancelled.has(request.executionId)) {
      yield evt({ type: "cancelled", message: "aborted during run" });
      return;
    }

    if (response.usageWarning) {
      yield evt({
        type: "usage_warning",
        message: response.usageWarning.message,
        usage: response.usageWarning,
      });
    }

    if (response.errorCategory) {
      yield evt({ type: "error", message: "fake error", errorCategory: response.errorCategory });
      return;
    }

    if (response.sideEffect) {
      await response.sideEffect(request);
      yield evt({ type: "tool_use", message: "applied side effect" });
    }

    yield evt({ type: "completed", raw: response.raw ?? "" });
  }

  async cancel(executionId: string): Promise<void> {
    this.cancelled.add(executionId);
  }
}
