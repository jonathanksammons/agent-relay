import { z } from "zod";
import { HumanVerificationMode } from "@agent-relay/protocol";

/** Configuration schema (spec §18). Parsed from `.agent-relay/config.yaml`. */

const PermissionDecision = z.enum(["allow", "deny", "require_approval"]);
export type PermissionDecision = z.infer<typeof PermissionDecision>;

const ProviderMode = z.enum(["auto", "healthy", "constrained", "reserve", "unavailable"]);
export type ProviderMode = z.infer<typeof ProviderMode>;

export const VerifierConfig = z.object({
  id: z.string(),
  command: z.string(),
  args: z.array(z.string()).default([]),
  cwd: z.string().optional(),
  envAllowlist: z.array(z.string()).default([]),
  required: z.boolean().default(true),
  timeoutSeconds: z.number().int().positive().default(300),
  expectedExitCode: z.number().int().default(0),
  kind: z
    .enum(["build", "unit_test", "integration_test", "lint", "format", "typecheck", "custom"])
    .default("custom"),
  taskIds: z.array(z.string()).default([]),
  platform: z.enum(["all", "win32", "darwin", "linux"]).default("all"),
});
export type VerifierConfig = z.infer<typeof VerifierConfig>;

export const AgentRelayConfig = z.object({
  version: z.literal(1).default(1),
  autonomy: z
    .object({
      humanVerificationMode: HumanVerificationMode.default("deferred"),
      finalHumanApproval: z.boolean().default(false),
      continueAfterVisualUncertainty: z.boolean().default(true),
      continueAfterManualTestRequirement: z.boolean().default(true),
    })
    .default({}),
  routing: z
    .object({
      dynamicRoles: z.boolean().default(true),
      allowRoleReversal: z.boolean().default(true),
      checkpointBeforeSwitch: z.boolean().default(true),
      preserveCurrentImplementation: z.boolean().default(true),
    })
    .default({}),
  usage: z
    .object({
      thresholds: z
        .object({
          constrainedPercent: z.number().default(30),
          reservePercent: z.number().default(15),
          unavailablePercent: z.number().default(5),
        })
        .default({}),
      providerProbeCacheMinutes: z.number().int().positive().default(30),
      // Cooldown applied to a provider after a recoverable failure (rate limit,
      // capacity, auth-session loss) when no reset time is reported. Exponential.
      cooldown: z
        .object({
          baseSeconds: z.number().int().positive().default(60),
          maxSeconds: z.number().int().positive().default(3600),
          multiplier: z.number().positive().default(2),
        })
        .default({}),
      claude: z
        .object({
          mode: ProviderMode.default("auto"),
          preserveReserveFor: z.array(z.string()).default([]),
        })
        .default({}),
      codex: z
        .object({
          mode: ProviderMode.default("auto"),
          preserveReserveFor: z.array(z.string()).default([]),
        })
        .default({}),
    })
    .default({}),
  // Self-review / cross-provider review policy (role-failure fallback).
  review: z
    .object({
      // Prefer a review by a provider that did NOT implement the work.
      preferIndependentProvider: z.boolean().default(true),
      // Permit same-provider review when no independent provider is available.
      allowSameProviderFallback: z.boolean().default(true),
      // Require independent review (blocks completion if unavailable). Default off:
      // production runs do not block solely because independent review was unavailable.
      requireIndependentProvider: z.boolean().default(false),
    })
    .default({}),
  completion: z
    .object({
      allowDeferredAuditItems: z.boolean().default(true),
      requireBuildSuccess: z.boolean().default(true),
      requireTestsSuccess: z.boolean().default(true),
      requireLintSuccess: z.boolean().default(true),
      requireZeroCriticalFindings: z.boolean().default(true),
    })
    .default({}),
  limits: z
    .object({
      maximumTotalIterations: z.number().default(30),
      maximumAttemptsPerTask: z.number().default(5),
      maximumConsecutiveNoProgressTurns: z.number().default(2),
      maximumRunMinutes: z.number().default(180),
      stopOnRepeatedFailureSignature: z.boolean().default(true),
      stopOnNoProgress: z.boolean().default(true),
    })
    .default({}),
  permissions: z
    .object({
      editRepository: PermissionDecision.default("allow"),
      createLocalBranch: PermissionDecision.default("allow"),
      createLocalCommits: PermissionDecision.default("allow"),
      installProjectDependencies: PermissionDecision.default("allow"),
      destructiveFileChanges: PermissionDecision.default("require_approval"),
      remotePush: PermissionDecision.default("require_approval"),
      mergeBranch: PermissionDecision.default("require_approval"),
      deploy: PermissionDecision.default("deny"),
      modifySecrets: PermissionDecision.default("deny"),
      infrastructureApply: PermissionDecision.default("deny"),
      packagePublish: PermissionDecision.default("require_approval"),
    })
    .default({}),
  verifiers: z.array(VerifierConfig).default([]),
});
export type AgentRelayConfig = z.infer<typeof AgentRelayConfig>;

export function defaultConfig(): AgentRelayConfig {
  return AgentRelayConfig.parse({});
}

export function parseConfig(raw: unknown): AgentRelayConfig {
  return AgentRelayConfig.parse(raw ?? {});
}
