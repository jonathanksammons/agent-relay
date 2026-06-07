import { z } from "zod";

/** Durable orchestrator run states (spec §5). */
export const RunState = z.enum([
  "CREATED",
  "ANALYZING",
  "PLANNING",
  "IMPLEMENTING",
  "VERIFYING",
  "REVIEWING",
  "REPAIRING",
  "SWITCHING_AGENT",
  "FINAL_VERIFYING",
  "COMPLETED",
  "COMPLETED_WITH_DEFERRED_AUDIT",
  "BLOCKED",
  "PAUSED",
  "FAILED",
  "CANCELLED",
]);
export type RunState = z.infer<typeof RunState>;

/** Provider-independent orchestration roles (spec §10). */
export const AgentRole = z.enum([
  "PLANNER",
  "IMPLEMENTER",
  "REVIEWER",
  "FAILURE_ANALYST",
  "REPAIRER",
  "FINAL_AUDITOR",
]);
export type AgentRole = z.infer<typeof AgentRole>;

/** Logical provider/agent identity. The orchestrator owns roles, not models. */
export const AgentId = z.enum(["claude", "codex", "fake"]);
export type AgentId = z.infer<typeof AgentId>;

/** Usage health buckets (spec §11). */
export const UsageStatus = z.enum(["HEALTHY", "CONSTRAINED", "RESERVE", "UNAVAILABLE", "UNKNOWN"]);
export type UsageStatus = z.infer<typeof UsageStatus>;

export const UsageSource = z.enum([
  "provider",
  "rate_limit_header",
  "cli_warning",
  "local_estimate",
  "manual_override",
  "unknown",
]);
export type UsageSource = z.infer<typeof UsageSource>;

export const Confidence = z.enum(["high", "medium", "low"]);
export type Confidence = z.infer<typeof Confidence>;

export const Severity = z.enum(["critical", "high", "medium", "low", "info"]);
export type Severity = z.infer<typeof Severity>;

export const TaskStatus = z.enum([
  "pending",
  "ready",
  "in_progress",
  "in_review",
  "repairing",
  "blocked",
  "done",
  "cancelled",
]);
export type TaskStatus = z.infer<typeof TaskStatus>;

export const Complexity = z.enum(["trivial", "small", "medium", "large", "xl"]);
export type Complexity = z.infer<typeof Complexity>;

export const VerificationType = z.enum(["automated", "visual", "manual", "human"]);
export type VerificationType = z.infer<typeof VerificationType>;

export const HumanVerificationMode = z.enum(["required", "deferred", "disabled"]);
export type HumanVerificationMode = z.infer<typeof HumanVerificationMode>;
