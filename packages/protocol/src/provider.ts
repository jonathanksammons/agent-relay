import { z } from "zod";
import { AgentId, AgentRole } from "./enums.js";
import type { UsageState } from "./messages.js";

/**
 * Provider-neutral agent interface (spec §8/§9). Both Claude Code and Codex
 * adapters implement this identically; the orchestrator never branches on model.
 */

export const ProviderCapabilities = z.object({
  id: AgentId,
  /** Roles this provider can perform. All real providers support every role. */
  supportedRoles: z.array(AgentRole),
  supportsStreaming: z.boolean(),
  supportsCancellation: z.boolean(),
  supportsStructuredOutput: z.boolean(),
  /** How usage is observed for this provider; informs UsageState.source. */
  usageObservability: z.enum(["provider", "rate_limit_header", "cli_warning", "estimate_only"]),
});
export type ProviderCapabilities = z.infer<typeof ProviderCapabilities>;

export const ProviderHealthStatus = z.enum(["ready", "degraded", "unauthenticated", "missing"]);
export type ProviderHealthStatus = z.infer<typeof ProviderHealthStatus>;

export const ProviderHealth = z.object({
  id: AgentId,
  status: ProviderHealthStatus,
  /** Whether auth is present — never includes the secret itself. */
  authenticated: z.boolean(),
  version: z.string().nullable(),
  detail: z.string(),
  checkedAt: z.string(),
  executableReady: z.boolean().optional(),
  authenticationReady: z.boolean().optional(),
  providerAvailable: z.boolean().optional(),
  usageStatus: z.string().optional(),
  authenticationEvidence: z
    .enum(["env_var", "persisted_cli_session", "cached_live_probe", "live_probe", "cli_status", "unknown"])
    .optional(),
  authenticationConfidence: z.enum(["high", "medium", "low"]).optional(),
  lastAuthenticatedAt: z.string().nullable().optional(),
  cacheExpiresAt: z.string().nullable().optional(),
  probeTokenUsage: z.number().int().nonnegative().nullable().optional(),
  probeWarning: z.string().nullable().optional(),
});
export type ProviderHealth = z.infer<typeof ProviderHealth>;

export interface ProviderReadinessOptions {
  /** Use a live minimal prompt if cached/status evidence is not enough. */
  allowLiveProbe?: boolean;
  /** Ignore cached readiness and run the strongest allowed check. */
  force?: boolean;
  /** Cache lifetime in minutes. Defaults to provider configuration. */
  cacheMinutes?: number;
  /** Live probe timeout in milliseconds. */
  timeoutMs?: number;
}

export interface AgentExecutionRequest {
  executionId: string;
  runId: string;
  taskId: string | null;
  role: AgentRole;
  /** Provider-neutral, already-compacted context bundle (string form). */
  prompt: string;
  /** System-role template text for the assigned role. */
  systemPrompt: string;
  workingDirectory: string;
  /** Tool/command allowlist the adapter must enforce when invoking the agent. */
  allowedCommands: string[];
  /** Name of the protocol message this execution must return. */
  expectedOutput: string;
  timeoutMs: number;
  /** AbortSignal-based cancellation. */
  signal?: AbortSignal;
}

export type AgentEventType =
  | "started"
  | "progress"
  | "tool_use"
  | "usage_warning"
  | "stdout"
  | "stderr"
  | "completed"
  | "error"
  | "cancelled";

export interface AgentEvent {
  type: AgentEventType;
  executionId: string;
  at: string;
  /** Human-readable message (already redacted by adapter). */
  message?: string;
  /** Final raw structured payload text on `completed`. */
  raw?: string;
  /** Usage signal captured from CLI warnings/headers, if any. */
  usage?: Partial<UsageState>;
  /** Error classification, present on `error`. */
  errorCategory?: string;
  data?: Record<string, unknown>;
}

export interface AgentProvider {
  readonly id: string;
  capabilities(): Promise<ProviderCapabilities>;
  healthCheck(): Promise<ProviderHealth>;
  checkReadiness?(options?: ProviderReadinessOptions): Promise<ProviderHealth>;
  getUsageState(): Promise<UsageState>;
  execute(request: AgentExecutionRequest): AsyncIterable<AgentEvent>;
  cancel(executionId: string): Promise<void>;
}
