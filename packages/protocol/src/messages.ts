import { z } from "zod";
import {
  AgentId,
  AgentRole,
  Complexity,
  Confidence,
  Severity,
  TaskStatus,
  UsageSource,
  UsageStatus,
  VerificationType,
} from "./enums.js";

/**
 * Structured agent protocol (spec §7). Every agent <-> orchestrator message is
 * validated against these schemas. Output that fails validation is never trusted
 * as a command; it triggers a single repair request, then provider fallback.
 */

// ---- A. GoalAnalysis ----
export const AcceptanceCriterion = z.object({
  id: z.string(),
  description: z.string(),
  verificationType: VerificationType,
  /** Optional command(s) that would prove this criterion automatically. */
  suggestedChecks: z.array(z.string()).default([]),
});
export type AcceptanceCriterion = z.infer<typeof AcceptanceCriterion>;

export const GoalAnalysis = z.object({
  goalSummary: z.string(),
  assumptions: z.array(z.string()).default([]),
  questionsNotRequiredForExecution: z.array(z.string()).default([]),
  acceptanceCriteria: z.array(AcceptanceCriterion).min(1),
  risks: z.array(z.string()).default([]),
  suggestedVerificationCommands: z.array(z.string()).default([]),
});
export type GoalAnalysis = z.infer<typeof GoalAnalysis>;

// ---- B. TaskDefinition ----
export const TaskDefinition = z.object({
  taskId: z.string(),
  title: z.string(),
  objective: z.string(),
  dependencies: z.array(z.string()).default([]),
  allowedPaths: z.array(z.string()).default([]),
  forbiddenPaths: z.array(z.string()).default([]),
  acceptanceCriterionIds: z.array(z.string()).default([]),
  requiredChecks: z.array(z.string()).default([]),
  estimatedComplexity: Complexity,
  status: TaskStatus.default("pending"),
});
export type TaskDefinition = z.infer<typeof TaskDefinition>;

export const TaskBoard = z.object({
  tasks: z.array(TaskDefinition),
});
export type TaskBoard = z.infer<typeof TaskBoard>;

// ---- C. ImplementationResult ----
export const ImplementationOutcome = z.enum([
  "completed",
  "partial",
  "blocked",
  "needs_review",
  "failed",
]);
export type ImplementationOutcome = z.infer<typeof ImplementationOutcome>;

export const ImplementationResult = z.object({
  taskId: z.string(),
  outcome: ImplementationOutcome,
  summary: z.string(),
  changedFiles: z.array(z.string()).default([]),
  commandsRun: z.array(z.string()).default([]),
  testsAdded: z.array(z.string()).default([]),
  testsRun: z.array(z.string()).default([]),
  knownIssues: z.array(z.string()).default([]),
  deferredChecks: z.array(z.string()).default([]),
  recommendedNextAction: z.string(),
});
export type ImplementationResult = z.infer<typeof ImplementationResult>;

// ---- D. ReviewFinding ----
export const ReviewFinding = z.object({
  findingId: z.string(),
  taskId: z.string(),
  severity: Severity,
  category: z.string(),
  file: z.string(),
  lineOrSymbol: z.string().optional(),
  problem: z.string(),
  evidence: z.string(),
  requiredChange: z.string(),
  verificationMethod: z.string(),
  blocking: z.boolean(),
});
export type ReviewFinding = z.infer<typeof ReviewFinding>;

// ---- E. ReviewResult ----
export const ReviewVerdict = z.enum(["approved", "changes_requested", "blocked"]);
export type ReviewVerdict = z.infer<typeof ReviewVerdict>;

export const ReviewResult = z.object({
  taskId: z.string(),
  verdict: ReviewVerdict,
  findings: z.array(ReviewFinding).default([]),
  verifiedAcceptanceCriterionIds: z.array(z.string()).default([]),
  unverifiedAcceptanceCriterionIds: z.array(z.string()).default([]),
  deferredChecks: z.array(z.string()).default([]),
  recommendedNextAction: z.string(),
});
export type ReviewResult = z.infer<typeof ReviewResult>;

// ---- F. UsageState ----
export const UsageState = z.object({
  provider: AgentId,
  status: UsageStatus,
  estimatedRemainingPercent: z.number().min(0).max(100).nullable(),
  source: UsageSource,
  confidence: Confidence,
  resetAt: z.string().nullable(),
  warning: z.string().nullable(),
  updatedAt: z.string(),
});
export type UsageState = z.infer<typeof UsageState>;

// ---- G. RoleTransfer ----
export const RoleTransfer = z.object({
  transferId: z.string(),
  taskId: z.string(),
  fromAgent: AgentId,
  toAgent: AgentId,
  reason: z.string(),
  currentStatus: z.string(),
  completedWork: z.array(z.string()).default([]),
  remainingWork: z.array(z.string()).default([]),
  modifiedFiles: z.array(z.string()).default([]),
  commandsRun: z.array(z.string()).default([]),
  knownFailures: z.array(z.string()).default([]),
  unresolvedFindings: z.array(z.string()).default([]),
  checkpointRef: z.string().nullable(),
  recommendedNextAction: z.string(),
});
export type RoleTransfer = z.infer<typeof RoleTransfer>;

// ---- H. VerificationResult ----
export const VerificationStatus = z.enum(["passed", "failed", "timeout", "error", "skipped"]);
export type VerificationStatus = z.infer<typeof VerificationStatus>;

export const VerificationResult = z.object({
  commandId: z.string(),
  command: z.string(),
  exitCode: z.number().nullable(),
  startedAt: z.string(),
  completedAt: z.string(),
  durationMs: z.number(),
  stdoutSummary: z.string(),
  stderrSummary: z.string(),
  fullLogPath: z.string().nullable(),
  status: VerificationStatus,
});
export type VerificationResult = z.infer<typeof VerificationResult>;

// ---- I. DeferredAuditItem ----
export const DeferredAuditItem = z.object({
  criterionId: z.string(),
  description: z.string(),
  verificationType: VerificationType,
  reasonDeferred: z.string(),
  implementationEvidence: z.array(z.string()).default([]),
  confidence: Confidence,
  auditInstructions: z.array(z.string()).default([]),
  relatedFiles: z.array(z.string()).default([]),
});
export type DeferredAuditItem = z.infer<typeof DeferredAuditItem>;

/** Discriminated registry used by validation helpers + adapters. */
export const ProtocolSchemas = {
  GoalAnalysis,
  TaskBoard,
  TaskDefinition,
  ImplementationResult,
  ReviewResult,
  ReviewFinding,
  UsageState,
  RoleTransfer,
  VerificationResult,
  DeferredAuditItem,
} as const;

export type ProtocolMessageName = keyof typeof ProtocolSchemas;

/** Role -> expected structured output message. */
export const ROLE_OUTPUT: Record<AgentRole, ProtocolMessageName> = {
  PLANNER: "TaskBoard",
  IMPLEMENTER: "ImplementationResult",
  REVIEWER: "ReviewResult",
  FAILURE_ANALYST: "ReviewResult",
  REPAIRER: "ImplementationResult",
  FINAL_AUDITOR: "ReviewResult",
};

export type { AgentRole };
