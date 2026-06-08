import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createClaudeProvider, claudeCliConfig } from "@agent-relay/provider-claude";
import { createCodexProvider, codexCliConfig } from "@agent-relay/provider-codex";
import { runAgent, buildSystemPrompt, isRecoverableProviderFailure } from "@agent-relay/core";
import { activePersistedCooldown, writePersistedCooldown } from "@agent-relay/usage-manager";
import type { AgentExecutionRequest, AgentId, AgentProvider, ImplementationResult, ReviewResult, RoleTransfer } from "@agent-relay/protocol";
import { RoleTransfer as RoleTransferSchema } from "@agent-relay/protocol";
import { newId, nowIso, redactString } from "@agent-relay/shared";

export interface ValidateProviderOptions {
  mode: "dry-run" | "live";
  provider: "claude" | "codex" | "both";
  keepTemp: boolean;
  verbose: boolean;
  reportRoot?: string;
  /**
   * Strict mode: both real providers must complete their assigned stages. A
   * provider rate limit yields PARTIAL — it is NOT silently converted into a
   * same-provider test. This proves genuine cross-provider cooperation.
   */
  requireBoth?: boolean;
  /**
   * Resilient mode: if the reviewer becomes unavailable, fall back to the
   * implementing provider for a (clearly-labelled) same-provider review, proving
   * the production run can finish despite provider exhaustion.
   */
  allowFallback?: boolean;
  /** Force live checks even if a provider is on a persisted cooldown. */
  force?: boolean;
  /** Path to the shared provider-cooldown file (gates live calls before reset). */
  cooldownPath?: string;
  /** Test seam: build providers (defaults to the real CLI adapters). */
  makeProvider?: (id: AgentId) => AgentProvider;
  /** Test seam: report a provider cooldown without reading the file. */
  isOnCooldown?: (id: AgentId) => { availableAt: string; resetAt: string | null } | null;
}

const GOAL = "Implement an add(a, b) function in the existing module and make the provided test pass. Do not modify unrelated files.";

function selectedProviders(provider: ValidateProviderOptions["provider"]): AgentId[] {
  if (provider === "both") return ["claude", "codex"];
  return [provider];
}

function providerFor(id: AgentId, make?: (id: AgentId) => AgentProvider): AgentProvider {
  if (make) return make(id);
  if (id === "claude") return createClaudeProvider();
  if (id === "codex") return createCodexProvider();
  throw new Error(`unsupported provider ${id}`);
}

function argsFor(id: AgentId): { executable: string; args: string[] } {
  const req = {} as AgentExecutionRequest;
  if (id === "claude") {
    const cfg = claudeCliConfig();
    return { executable: cfg.executable, args: cfg.buildArgs(req).args };
  }
  const cfg = codexCliConfig();
  return { executable: cfg.executable, args: cfg.buildArgs(req).args };
}

async function setupDisposableRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "agent-relay-provider-validation-"));
  spawnSync("git", ["init"], { cwd: dir });
  spawnSync("git", ["config", "user.email", "agent-relay@example.invalid"], { cwd: dir });
  spawnSync("git", ["config", "user.name", "Agent Relay Validation"], { cwd: dir });
  await writeFile(join(dir, "math.js"), "module.exports = {};\n", "utf8");
  await writeFile(
    join(dir, "math.test.js"),
    "const { add } = require('./math.js');\nif (add(2, 3) !== 5) { console.error('expected add(2,3) to equal 5'); process.exit(1); }\nconsole.log('ok');\n",
    "utf8",
  );
  spawnSync("git", ["add", "-A"], { cwd: dir });
  spawnSync("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

function initialCommit(repoPath: string): string | null {
  const r = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoPath, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

function runFinalVerification(repoPath: string): Record<string, unknown> {
  const test = spawnSync(process.execPath, ["math.test.js"], { cwd: repoPath, encoding: "utf8" });
  return {
    command: `${process.execPath} math.test.js`,
    exitCode: test.status,
    status: test.status === 0 ? "passed" : "failed",
    stdout: test.stdout.slice(0, 1000),
    stderr: test.stderr.slice(0, 1000),
  };
}

function persistRecoverableCooldown(cooldownPath: string, attempt: Record<string, unknown>): void {
  if (!isRecoverableProviderFailure(attempt.errorCategory as string | undefined)) return;
  const provider = attempt.provider;
  if (provider !== "claude" && provider !== "codex") return;
  const usageSignals = Array.isArray(attempt.usageSignals) ? (attempt.usageSignals as Array<Record<string, unknown>>) : [];
  const resetAt = usageSignals.find((s) => typeof s.resetAt === "string")?.resetAt as string | undefined;
  const now = Date.now();
  const resetMs = resetAt ? Date.parse(resetAt) : NaN;
  const availableAt = Number.isFinite(resetMs) && resetMs > now ? new Date(resetMs).toISOString() : new Date(now + 60_000).toISOString();
  writePersistedCooldown(cooldownPath, {
    provider,
    category: String(attempt.errorCategory),
    resetAt: resetAt ?? null,
    availableAt,
    createdAt: new Date(now).toISOString(),
  });
}

async function writeReport(root: string, report: unknown): Promise<string> {
  await mkdir(root, { recursive: true });
  const p = join(root, `provider-validation-${Date.now()}.json`);
  await writeFile(p, redactString(JSON.stringify(report, null, 2)), "utf8");
  return p;
}

async function liveImplement(providerId: AgentId, repoPath: string, make?: (id: AgentId) => AgentProvider): Promise<Record<string, unknown>> {
  const provider = providerFor(providerId, make);
  const health = await provider.healthCheck();
  if (health.status === "missing" || health.status === "unauthenticated") {
    return { provider: providerId, status: "failed", category: health.status, detail: health.detail };
  }
  const prompt = `${GOAL}

You may edit math.js only. Do not modify math.test.js.
After the edit, your final response must be exactly one raw JSON object with no markdown and no prose.
The JSON must match this ImplementationResult shape:
{
  "taskId": "validation_add",
  "outcome": "completed",
  "summary": "short summary",
  "changedFiles": ["math.js"],
  "commandsRun": [],
  "testsAdded": [],
  "testsRun": [],
  "knownIssues": [],
  "deferredChecks": [],
  "recommendedNextAction": "review"
}`;
  const result = await runAgent<ImplementationResult>({
    provider,
    role: "IMPLEMENTER",
    expected: "ImplementationResult",
    runId: "validation",
    taskId: "validation_add",
    prompt,
    systemPrompt: buildSystemPrompt("IMPLEMENTER"),
    workingDirectory: repoPath,
    allowedCommands: ["read", "edit", "test"],
    timeoutMs: 120_000,
  });
  const diff = spawnSync("git", ["diff", "--", "math.js"], { cwd: repoPath, encoding: "utf8" }).stdout;
  const test = spawnSync(process.execPath, ["math.test.js"], { cwd: repoPath, encoding: "utf8" });
  return {
    provider: providerId,
    status: result.ok && diff.trim().length > 0 && test.status === 0 ? "passed" : "failed",
    protocolValid: result.ok,
    errorCategory: result.errorCategory ?? null,
    usageSignals: result.usageSignals,
    repositoryEdited: diff.trim().length > 0,
    testExitCode: test.status,
    stdout: test.stdout.slice(0, 1000),
    stderr: test.stderr.slice(0, 1000),
  };
}

async function liveReview(
  providerId: AgentId,
  repoPath: string,
  opts: { make?: (id: AgentId) => AgentProvider; selfReview?: boolean } = {},
): Promise<Record<string, unknown>> {
  const provider = providerFor(providerId, opts.make);
  const health = await provider.healthCheck();
  if (health.status === "missing" || health.status === "unauthenticated") {
    return { provider: providerId, status: "failed", category: health.status, detail: health.detail };
  }
  const diff = spawnSync("git", ["diff"], { cwd: repoPath, encoding: "utf8" }).stdout.slice(0, 4000);
  const selfNote = opts.selfReview
    ? "\nNOTE: You implemented this change. This is a same-provider fallback review; search for defects rather than defend your work."
    : "";
  const result = await runAgent<ReviewResult>({
    provider,
    role: "REVIEWER",
    expected: "ReviewResult",
    runId: "validation",
    taskId: "validation_add",
    prompt: `Review this validation diff. Do not edit files.${selfNote}
Return exactly one raw JSON object with no markdown and no prose.
The JSON must match this ReviewResult shape:
{
  "taskId": "validation_add",
  "verdict": "approved",
  "findings": [],
  "verifiedAcceptanceCriterionIds": ["validation_add"],
  "unverifiedAcceptanceCriterionIds": [],
  "deferredChecks": [],
  "recommendedNextAction": "final_verify"
}

Diff:
${diff}`,
    systemPrompt: buildSystemPrompt("REVIEWER"),
    workingDirectory: repoPath,
    allowedCommands: ["read", "git diff"],
    timeoutMs: 120_000,
  });
  return {
    provider: providerId,
    status: result.ok ? "passed" : "failed",
    protocolValid: result.ok,
    errorCategory: result.errorCategory ?? null,
    usageSignals: result.usageSignals,
    recoverable: isRecoverableProviderFailure(result.errorCategory),
  };
}

export async function validateProviders(opts: ValidateProviderOptions): Promise<{ reportPath: string; report: Record<string, unknown> }> {
  const reportRoot = resolve(opts.reportRoot ?? "validation-reports");
  const providers = selectedProviders(opts.provider);
  const dryRun = {
    goal: GOAL,
    disposableRepositoryPlan: ["create temp Git repo", "write math.js and math.test.js", "commit initial state", "delete unless --keep-temp"],
    normalizedTask: {
      taskId: "validation_add",
      title: "Implement add(a, b)",
      allowedPaths: ["math.js"],
      forbiddenPaths: ["**/* except math.js and math.test.js"],
      requiredChecks: [`${process.execPath} math.test.js`],
    },
    commands: providers.map((id) => ({ provider: id, ...argsFor(id) })),
  };

  const report: Record<string, unknown> = {
    generatedAt: nowIso(),
    mode: opts.mode,
    provider: opts.provider,
    dryRun,
    live: null,
  };

  // Strict unless fallback is explicitly requested. We never silently convert a
  // strict two-provider test into a same-provider test.
  const validationMode = opts.allowFallback ? "resilient" : "strict";
  report.validationMode = validationMode;

  const cooldownPath =
    opts.cooldownPath ??
    (process.env.AGENT_RELAY_PROVIDER_CACHE_PATH
      ? join(process.env.AGENT_RELAY_PROVIDER_CACHE_PATH, "..", "provider-cooldowns.json")
      : join(process.cwd(), ".agent-relay", "provider-cooldowns.json"));
  const onCooldown =
    opts.isOnCooldown ?? ((id: AgentId) => activePersistedCooldown(cooldownPath, id));

  if (opts.mode === "live") {
    const make = opts.makeProvider;
    const repoPath = await setupDisposableRepo();
    const live: Record<string, unknown> = {
      validationMode,
      repoPath: opts.keepTemp ? repoPath : "(deleted)",
      providers,
      initialCommit: initialCommit(repoPath),
      initialCommitCreated: !!initialCommit(repoPath),
      attempts: [],
      finalVerification: null,
      reviewIndependence: null,
      overall: null,
      tempRepositoryCleaned: false,
    };
    try {
      if (providers.length === 1) {
        const p = providers[0]!;
        const cd = opts.force ? null : onCooldown(p);
        if (cd) {
          live.overall = "pending_provider_availability";
          (live.attempts as unknown[]).push({ provider: p, status: "skipped_provider_unavailable", availableAt: cd.availableAt, resetAt: cd.resetAt });
        } else {
          (live.attempts as unknown[]).push(await liveImplement(p, repoPath, make));
          live.finalVerification = runFinalVerification(repoPath);
          live.overall = "completed";
        }
      } else {
        const implementer = providers[0]!;
        const reviewer = providers[1]!;
        const implementation = await liveImplement(implementer, repoPath, make);
        (live.attempts as unknown[]).push(implementation);
        if (implementation.status !== "passed") {
          live.roleTransfer = null;
          live.bothProviderHandoff = "skipped: implementer did not complete successfully";
          live.finalVerification = runFinalVerification(repoPath);
          live.overall = "failed";
        } else {
          const transfer: RoleTransfer = RoleTransferSchema.parse({
            transferId: newId("transfer"),
            taskId: "validation_add",
            fromAgent: implementer,
            toAgent: reviewer,
            reason: "both-provider validation review handoff",
            currentStatus: "implementation complete; review requested",
            completedWork: ["implemented add(a,b) and passed deterministic test"],
            remainingWork: ["review diff and protocol output"],
            modifiedFiles: ["math.js"],
            commandsRun: [`${process.execPath} math.test.js`],
            knownFailures: [],
            unresolvedFindings: [],
            checkpointRef: null,
            recommendedNextAction: "Review the diff without modifying files.",
          });
          live.roleTransfer = transfer;

          // Gate the live reviewer call on its persisted cooldown so we never
          // spend a paid call before a reported reset (unless forced).
          const reviewerCooldown = opts.force ? null : onCooldown(reviewer);
          if (reviewerCooldown) {
            (live.attempts as unknown[]).push({ provider: reviewer, status: "skipped_provider_unavailable", availableAt: reviewerCooldown.availableAt, resetAt: reviewerCooldown.resetAt });
            if (validationMode === "strict") {
              live.bothProviderHandoff = "review_pending_provider_availability";
              live.overall = "pending_provider_availability";
              live.reviewIndependence = "pending";
            } else {
              const fb = await liveReview(implementer, repoPath, { make, selfReview: true });
              (live.attempts as unknown[]).push(fb);
              live.finalVerification = runFinalVerification(repoPath);
              live.reviewIndependence = "same_provider_fallback";
              live.bothProviderHandoff = "completed_via_same_provider_fallback";
              live.overall = fb.status === "passed" ? "completed_with_fallback" : "failed";
            }
          } else {
            const review = await liveReview(reviewer, repoPath, { make });
            (live.attempts as unknown[]).push(review);
            persistRecoverableCooldown(cooldownPath, review);
            if (review.status === "passed") {
              live.finalVerification = runFinalVerification(repoPath);
              live.reviewIndependence = "independent";
              live.bothProviderHandoff = "completed";
              live.overall = "completed";
            } else if (validationMode === "strict") {
              // Strict: a rate-limited reviewer yields PARTIAL — do NOT fall back.
              live.finalVerification = runFinalVerification(repoPath);
              live.reviewIndependence = "independent_attempted_failed";
              live.bothProviderHandoff = "review_failed_after_handoff";
              live.overall = review.recoverable ? "partial" : "failed";
            } else {
              // Resilient: fall back to the implementer for same-provider review.
              const fb = await liveReview(implementer, repoPath, { make, selfReview: true });
              (live.attempts as unknown[]).push(fb);
              live.finalVerification = runFinalVerification(repoPath);
              live.reviewIndependence = "same_provider_fallback";
              live.bothProviderHandoff = "completed_via_same_provider_fallback";
              live.overall = fb.status === "passed" ? "completed_with_fallback" : "failed";
            }
          }
        }
      }
    } finally {
      if (!opts.keepTemp) {
        await rm(repoPath, { recursive: true, force: true });
        live.tempRepositoryCleaned = true;
      }
    }
    report.live = live;
    report.overall = live.overall ?? null;
  }

  const reportPath = await writeReport(reportRoot, report);
  return { reportPath, report };
}
