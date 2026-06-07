import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createClaudeProvider, claudeCliConfig } from "@agent-relay/provider-claude";
import { createCodexProvider, codexCliConfig } from "@agent-relay/provider-codex";
import { runAgent, buildSystemPrompt } from "@agent-relay/core";
import type { AgentExecutionRequest, AgentId, AgentProvider, ImplementationResult, ReviewResult, RoleTransfer } from "@agent-relay/protocol";
import { RoleTransfer as RoleTransferSchema } from "@agent-relay/protocol";
import { newId, nowIso, redactString } from "@agent-relay/shared";

export interface ValidateProviderOptions {
  mode: "dry-run" | "live";
  provider: "claude" | "codex" | "both";
  keepTemp: boolean;
  verbose: boolean;
  reportRoot?: string;
}

const GOAL = "Implement an add(a, b) function in the existing module and make the provided test pass. Do not modify unrelated files.";

function selectedProviders(provider: ValidateProviderOptions["provider"]): AgentId[] {
  if (provider === "both") return ["claude", "codex"];
  return [provider];
}

function providerFor(id: AgentId): AgentProvider {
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

async function writeReport(root: string, report: unknown): Promise<string> {
  await mkdir(root, { recursive: true });
  const p = join(root, `provider-validation-${Date.now()}.json`);
  await writeFile(p, redactString(JSON.stringify(report, null, 2)), "utf8");
  return p;
}

async function liveImplement(providerId: AgentId, repoPath: string): Promise<Record<string, unknown>> {
  const provider = providerFor(providerId);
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

async function liveReview(providerId: AgentId, repoPath: string): Promise<Record<string, unknown>> {
  const provider = providerFor(providerId);
  const health = await provider.healthCheck();
  if (health.status === "missing" || health.status === "unauthenticated") {
    return { provider: providerId, status: "failed", category: health.status, detail: health.detail };
  }
  const diff = spawnSync("git", ["diff"], { cwd: repoPath, encoding: "utf8" }).stdout.slice(0, 4000);
  const result = await runAgent<ReviewResult>({
    provider,
    role: "REVIEWER",
    expected: "ReviewResult",
    runId: "validation",
    taskId: "validation_add",
    prompt: `Review this validation diff. Do not edit files.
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

  if (opts.mode === "live") {
    const repoPath = await setupDisposableRepo();
    const live: Record<string, unknown> = {
      repoPath: opts.keepTemp ? repoPath : "(deleted)",
      providers,
      initialCommit: initialCommit(repoPath),
      initialCommitCreated: !!initialCommit(repoPath),
      attempts: [],
      finalVerification: null,
      tempRepositoryCleaned: false,
    };
    try {
      if (providers.length === 1) {
        (live.attempts as unknown[]).push(await liveImplement(providers[0]!, repoPath));
        live.finalVerification = runFinalVerification(repoPath);
      } else {
        const implementer = providers[0]!;
        const reviewer = providers[1]!;
        const implementation = await liveImplement(implementer, repoPath);
        (live.attempts as unknown[]).push(implementation);
        if (implementation.status === "passed") {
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
          const review = await liveReview(reviewer, repoPath);
          (live.attempts as unknown[]).push(review);
          live.finalVerification = runFinalVerification(repoPath);
          live.bothProviderHandoff = review.status === "passed" ? "completed" : "review_failed_after_handoff";
        } else {
          live.roleTransfer = null;
          live.bothProviderHandoff = "skipped: implementer did not complete successfully";
          live.finalVerification = runFinalVerification(repoPath);
        }
      }
    } finally {
      if (!opts.keepTemp) {
        await rm(repoPath, { recursive: true, force: true });
        live.tempRepositoryCleaned = true;
      }
    }
    report.live = live;
  }

  const reportPath = await writeReport(reportRoot, report);
  return { reportPath, report };
}
