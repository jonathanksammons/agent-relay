import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import type { Store } from "@agent-relay/persistence";
import type { GitManager } from "@agent-relay/git-manager";
import { runCommand, FailureTracker } from "@agent-relay/verifier";
import { buildContextBundle } from "@agent-relay/context-manager";
import { UsageManager } from "@agent-relay/usage-manager";
import {
  type AgentId,
  type AgentProvider,
  type AgentRole,
  type GoalAnalysis,
  type ImplementationResult,
  type ReviewResult,
  type TaskBoard,
  type TaskDefinition,
  type DeferredAuditItem,
  type ReviewFinding,
  type VerificationResult,
} from "@agent-relay/protocol";
import { newId, nowIso, type Logger, nullLogger } from "@agent-relay/shared";
import type { AgentRelayConfig, VerifierConfig } from "./config.js";
import { RunController } from "./run-controller.js";
import { buildSystemPrompt, withRoleTransfer } from "./role-prompts.js";
import {
  selectProvider,
  shouldHandOff,
  type ProviderRoutingInfo,
} from "./scheduler.js";
import { evaluateCompletion } from "./completion.js";
import { runAgent } from "./agent-runner.js";

export interface OrchestratorDeps {
  store: Store;
  providers: Map<AgentId, AgentProvider>;
  usage: UsageManager;
  git: GitManager;
  config: AgentRelayConfig;
  repoPath: string;
  logger?: Logger;
  signal?: AbortSignal;
}

interface ProviderStats {
  recentSuccess: number;
  repeatedFailures: number;
  protocolFailures: number;
}

/**
 * Provider-neutral orchestration core (spec §16). Drives a run from analysis to
 * completion, performing verification, repair, review, role reversal, and
 * deferred-audit generation. Persists a state transition before every action.
 */
export class Orchestrator {
  private readonly rc: RunController;
  private readonly log: Logger;
  private readonly stats = new Map<AgentId, ProviderStats>();
  private readonly failures = new FailureTracker({ loopThreshold: 2 });
  private iterations = 0;

  constructor(private readonly deps: OrchestratorDeps) {
    this.log = deps.logger ?? nullLogger;
    this.rc = new RunController(deps.store, this.log);
    for (const id of deps.providers.keys()) {
      this.stats.set(id, { recentSuccess: 0.6, repeatedFailures: 0, protocolFailures: 0 });
    }
  }

  private reportsDir(): string {
    return join(this.deps.repoPath, ".agent-relay", "reports");
  }
  private logsDir(): string {
    return join(this.deps.repoPath, ".agent-relay", "logs");
  }

  private routingInfo(role: AgentRole): ProviderRoutingInfo[] {
    const reserveKey = this.reservePurposeFor(role);
    const out: ProviderRoutingInfo[] = [];
    for (const [id] of this.deps.providers) {
      const s = this.stats.get(id)!;
      const usage = this.deps.usage.resolve(id);
      const cfg = id === "claude" ? this.deps.config.usage.claude : this.deps.config.usage.codex;
      out.push({
        id,
        usage,
        recentSuccess: s.recentSuccess,
        repeatedFailures: s.repeatedFailures,
        protocolFailures: s.protocolFailures,
        preserveReserveFor: id === "claude" || id === "codex" ? cfg.preserveReserveFor : [],
      });
    }
    void reserveKey;
    return out;
  }

  private reservePurposeFor(role: AgentRole): string | undefined {
    switch (role) {
      case "FINAL_AUDITOR":
        return "final_audit";
      case "REVIEWER":
        return "critical_review";
      case "REPAIRER":
        return "difficult_code_repair";
      default:
        return undefined;
    }
  }

  private pick(role: AgentRole, complexity: TaskDefinition["estimatedComplexity"]): AgentId {
    const decision = selectProvider(
      role,
      this.routingInfo(role),
      complexity,
      this.reservePurposeFor(role),
    );
    if (!decision.agent) {
      throw new Error(`no available provider for role ${role}`);
    }
    return decision.agent;
  }

  private updateStats(agent: AgentId, success: boolean, protocolFailed: boolean): void {
    const s = this.stats.get(agent)!;
    s.recentSuccess = s.recentSuccess * 0.7 + (success ? 1 : 0) * 0.3;
    if (success) s.repeatedFailures = Math.max(0, s.repeatedFailures - 1);
    else s.repeatedFailures += 1;
    if (protocolFailed) s.protocolFailures += 1;
  }

  /** Ingest usage warnings emitted by a provider into the usage manager. */
  private ingestUsage(agent: AgentId, signals: Array<Partial<import("@agent-relay/protocol").UsageState>>): void {
    for (const sig of signals) {
      this.deps.usage.ingest(agent, {
        source: sig.source ?? "cli_warning",
        confidence: sig.confidence ?? "medium",
        estimatedRemainingPercent: sig.estimatedRemainingPercent ?? null,
        ...(sig.status ? { status: sig.status } : {}),
        warning: sig.warning ?? null,
        resetAt: sig.resetAt ?? null,
        at: nowIso(),
      });
    }
  }

  private async invoke<T>(
    role: AgentRole,
    agent: AgentId,
    expected: import("@agent-relay/protocol").ProtocolMessageName,
    runId: string,
    taskId: string | null,
    prompt: string,
    opts: { roleTransfer?: boolean } = {},
  ): Promise<{ ok: boolean; value?: T; protocolFailed: boolean; errorCategory?: string }> {
    const provider = this.deps.providers.get(agent)!;
    const execId = this.deps.store.createExecution({ runId, taskId, provider: agent, role });
    let system = buildSystemPrompt(role);
    if (opts.roleTransfer) system = withRoleTransfer(system);

    const allowed = ["read", "edit", "test", "build", "lint", "typecheck", "format", "git status", "git diff"];

    const result = await runAgent<T>(
      {
        provider,
        role,
        expected,
        runId,
        taskId,
        prompt,
        systemPrompt: system,
        workingDirectory: this.deps.repoPath,
        allowedCommands: allowed,
        signal: this.deps.signal,
        onEvent: (type, message) =>
          this.deps.store.appendEvent({ executionId: execId, runId, type, ...(message ? { message } : {}) }),
      },
      this.log,
    );

    if (result.raw) this.deps.store.storeRawPayload(execId, result.raw);
    this.ingestUsage(agent, result.usageSignals);
    this.deps.store.finishExecution(execId, result.ok ? "completed" : "failed", {
      errorCategory: result.errorCategory ?? null,
      protocolValid: !result.protocolFailed,
    });
    this.updateStats(agent, result.ok, result.protocolFailed);

    const ret: { ok: boolean; value?: T; protocolFailed: boolean; errorCategory?: string } = {
      ok: result.ok,
      protocolFailed: result.protocolFailed,
    };
    if (result.value !== undefined) ret.value = result.value;
    if (result.errorCategory !== undefined) ret.errorCategory = result.errorCategory;
    return ret;
  }

  /** Run the orchestration loop to a terminal/holding state. */
  async run(runId: string): Promise<void> {
    const run = this.rc.get(runId);
    await mkdir(this.reportsDir(), { recursive: true });

    try {
      this.throwIfCancelled();
      if (run.state === "CREATED") await this.analyze(runId);
      this.throwIfCancelled();
      if (this.rc.get(runId).state === "ANALYZING") {
        if (this.deps.store.listCriteria(runId).length === 0) {
          await this.performGoalAnalysis(runId);
        }
        await this.plan(runId);
      }
      this.throwIfCancelled();
      if (this.rc.get(runId).state === "PLANNING" && this.deps.store.listTasks(runId).length === 0) {
        await this.performPlanning(runId);
      }
      this.throwIfCancelled();
      await this.workTasks(runId);
      this.throwIfCancelled();
      await this.finalize(runId);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.error("orchestrator_error", { runId, message: msg });
      const cur = this.rc.get(runId);
      if (this.deps.signal?.aborted) {
        const requested = this.deps.signal.reason === "pause" ? "PAUSED" : "CANCELLED";
        if (!["FAILED", "CANCELLED", "COMPLETED", "COMPLETED_WITH_DEFERRED_AUDIT"].includes(cur.state)) {
          this.rc.transition(runId, requested, { reason: requested === "PAUSED" ? "paused by daemon" : "cancelled by daemon" });
        }
        return;
      }
      if (!["FAILED", "CANCELLED", "COMPLETED", "COMPLETED_WITH_DEFERRED_AUDIT"].includes(cur.state)) {
        this.rc.transition(runId, "FAILED", { reason: `orchestrator error: ${msg}` });
      }
    }
  }

  private throwIfCancelled(): void {
    if (this.deps.signal?.aborted) throw new Error("run cancelled");
  }

  private async analyze(runId: string): Promise<void> {
    const run = this.rc.get(runId);
    const agent = this.pick("PLANNER", "medium");
    this.rc.transition(runId, "ANALYZING", { reason: "analyzing goal", activeAgent: agent, activeRole: "PLANNER" });
    await this.performGoalAnalysis(runId);
  }

  private async performGoalAnalysis(runId: string): Promise<void> {
    const run = this.rc.get(runId);
    const agent = run.activeAgent ?? this.pick("PLANNER", "medium");
    const prompt = `Analyze this development goal and produce a GoalAnalysis JSON.\n\nGOAL:\n${run.goal}`;
    const res = await this.invoke<GoalAnalysis>("PLANNER", agent, "GoalAnalysis", runId, null, prompt);
    this.throwIfCancelled();
    if (!res.ok || !res.value) {
      this.rc.transition(runId, "BLOCKED", { reason: "goal analysis failed validation" });
      throw new Error("goal analysis failed");
    }
    this.deps.store.insertCriteria(runId, res.value.acceptanceCriteria);
  }

  private async plan(runId: string): Promise<void> {
    const run = this.rc.get(runId);
    const agent = this.pick("PLANNER", "medium");
    this.rc.transition(runId, "PLANNING", { reason: "planning task board", activeAgent: agent, activeRole: "PLANNER" });
    await this.performPlanning(runId);
  }

  private async performPlanning(runId: string): Promise<void> {
    const run = this.rc.get(runId);
    const agent = run.activeAgent ?? this.pick("PLANNER", "medium");
    const criteria = this.deps.store.listCriteria(runId);
    const prompt =
      `Create a dependency-aware TaskBoard JSON for this goal.\n\nGOAL:\n${run.goal}\n\n` +
      `ACCEPTANCE CRITERIA:\n${criteria.map((c) => `- [${c.id}] ${c.description} (${c.verificationType})`).join("\n")}`;
    const res = await this.invoke<TaskBoard>("PLANNER", agent, "TaskBoard", runId, null, prompt);
    this.throwIfCancelled();
    if (!res.ok || !res.value || res.value.tasks.length === 0) {
      this.rc.transition(runId, "BLOCKED", { reason: "planning failed validation" });
      throw new Error("planning failed");
    }
    this.deps.store.insertTasks(runId, res.value.tasks);
  }

  /** Resolve which tasks are ready (deps done). */
  private nextReadyTask(runId: string): (TaskDefinition & { attempts: number }) | null {
    const tasks = this.deps.store.listTasks(runId);
    const doneIds = new Set(tasks.filter((t) => t.status === "done").map((t) => t.taskId));
    for (const t of tasks) {
      if (t.status === "done" || t.status === "cancelled" || t.status === "blocked") continue;
      if ((t.dependencies ?? []).every((d) => doneIds.has(d))) return t;
    }
    return null;
  }

  private async maybeHandoff(runId: string, role: AgentRole, currentAgent: AgentId, task: TaskDefinition): Promise<AgentId> {
    if (!this.deps.config.routing.allowRoleReversal) return currentAgent;
    const usage = this.deps.usage.resolve(currentAgent);
    if (!shouldHandOff(usage)) return currentAgent;

    // Pick an alternate that is not the constrained one.
    const alternate = [...this.deps.providers.keys()].find((id) => id !== currentAgent);
    if (!alternate) return currentAgent;
    const altUsage = this.deps.usage.resolve(alternate);
    if (altUsage.status === "UNAVAILABLE") return currentAgent;

    this.rc.transition(runId, "SWITCHING_AGENT", {
      reason: `active ${role} ${currentAgent} is ${usage.status}; reversing roles`,
      activeAgent: currentAgent,
      taskId: task.taskId,
    });

    // Checkpoint before switch (spec §11/§14).
    let checkpointRef: string | null = null;
    if (this.deps.config.routing.checkpointBeforeSwitch) {
      try {
        checkpointRef = await this.deps.git.checkpointCommit(
          `agent-relay: checkpoint before handoff ${currentAgent}->${alternate} (task ${task.taskId})`,
        );
        this.deps.store.recordCheckpoint({ runId, kind: "pre_handoff", ref: checkpointRef, note: `${currentAgent}->${alternate}` });
      } catch (e) {
        this.log.warn("checkpoint_failed", { runId, message: e instanceof Error ? e.message : String(e) });
      }
    }

    const transferId = newId("transfer");
    const diff = await this.deps.git.diff().catch(() => "");
    const transfer = {
      transferId,
      taskId: task.taskId,
      fromAgent: currentAgent,
      toAgent: alternate,
      reason: `${currentAgent} usage ${usage.status}`,
      currentStatus: "implementation in progress",
      completedWork: [],
      remainingWork: [task.objective],
      modifiedFiles: diff
        ? diff.split("\n").filter((l) => l.startsWith("+++ ") || l.startsWith("--- ")).slice(0, 50)
        : [],
      commandsRun: [],
      knownFailures: [],
      unresolvedFindings: this.deps.store.listUnresolvedFindings(runId).map((f) => f.findingId),
      checkpointRef,
      recommendedNextAction: "Continue implementation; do not restart completed work.",
    };
    this.deps.store.recordRoleTransfer(runId, transfer);

    this.rc.transition(runId, "IMPLEMENTING", {
      reason: `roles reversed; ${alternate} now ${role}`,
      activeAgent: alternate,
      activeRole: role,
      taskId: task.taskId,
      checkpointRef,
    });
    return alternate;
  }

  private applicableVerifiers(task: TaskDefinition): VerifierConfig[] {
    return this.deps.config.verifiers.filter((v) => {
      if (v.platform !== "all" && v.platform !== process.platform) return false;
      if (v.taskIds.length > 0 && !v.taskIds.includes(task.taskId)) return false;
      // If task lists requiredChecks, restrict to those verifier ids.
      if (task.requiredChecks.length > 0) return task.requiredChecks.includes(v.id);
      return true;
    });
  }

  private async runVerifiers(
    runId: string,
    task: TaskDefinition | null,
    verifiers: VerifierConfig[],
  ): Promise<{ results: Array<{ kind: string; result: VerificationResult }>; failedSignature: string | null; allPassed: boolean }> {
    const results: Array<{ kind: string; result: VerificationResult }> = [];
    let failedSignature: string | null = null;
    let allPassed = true;
    for (const v of verifiers) {
      const outcome = await runCommand({
        id: v.id,
        command: v.command,
        args: v.args,
        cwd: v.cwd ? join(this.deps.repoPath, v.cwd) : this.deps.repoPath,
        envAllowlist: v.envAllowlist,
        timeoutSeconds: v.timeoutSeconds,
        expectedExitCode: v.expectedExitCode,
        logDir: this.logsDir(),
      });
      this.deps.store.recordVerification(runId, task?.taskId ?? null, v.id, outcome.result, outcome.reduced.failureSignature);
      results.push({ kind: v.kind, result: outcome.result });
      if (outcome.result.status !== "passed" && outcome.result.status !== "skipped") {
        allPassed = false;
        if (v.required && !failedSignature) failedSignature = outcome.reduced.failureSignature;
      }
    }
    return { results, failedSignature, allPassed };
  }

  private async workTasks(runId: string): Promise<void> {
    let task = this.nextReadyTask(runId);
    while (task) {
      if (++this.iterations > this.deps.config.limits.maximumTotalIterations) {
        this.rc.transition(runId, "PAUSED", { reason: "maximum total iterations reached" });
        return;
      }

      this.deps.store.setTaskStatus(task.taskId, "in_progress");

      // IMPLEMENT
      let implementer = this.pick("IMPLEMENTER", task.estimatedComplexity);
      this.rc.transition(runId, "IMPLEMENTING", {
        reason: `implementing task ${task.taskId}`,
        activeAgent: implementer,
        activeRole: "IMPLEMENTER",
        taskId: task.taskId,
      });
      implementer = await this.maybeHandoff(runId, "IMPLEMENTER", implementer, task);

      const ctx = this.buildContext(runId, task);
      const impl = await this.invoke<ImplementationResult>(
        "IMPLEMENTER",
        implementer,
        "ImplementationResult",
        runId,
        task.taskId,
        `Implement the current task. Return an ImplementationResult JSON.\n\n${ctx}`,
      );
      this.throwIfCancelled();
      if (!impl.ok) {
        const attempts = this.deps.store.incrementTaskAttempts(task.taskId);
        if (attempts >= this.deps.config.limits.maximumAttemptsPerTask) {
          this.deps.store.setTaskStatus(task.taskId, "blocked");
          this.rc.transition(runId, "BLOCKED", { reason: `task ${task.taskId} exceeded attempts`, taskId: task.taskId });
          return;
        }
        continue; // retry task
      }

      // VERIFY + REPAIR loop
      const ok = await this.verifyAndRepair(runId, task, implementer);
      if (!ok) return; // blocked/paused inside

      // REVIEW
      await this.review(runId, task);

      this.deps.store.setTaskStatus(task.taskId, "done");
      task = this.nextReadyTask(runId);
    }
  }

  private buildContext(runId: string, task: TaskDefinition): string {
    const run = this.rc.get(runId);
    const criteria = this.deps.store.listCriteria(runId);
    const bundle = buildContextBundle({
      goal: run.goal,
      acceptanceCriteria: criteria.map((c) => ({ id: c.id, description: c.description })),
      permanentConstraints: [
        "Do not perform destructive, remote, or deployment actions.",
        "Preserve completed acceptance criteria and working code.",
      ],
      architectureDecisions: [],
      currentTask: task,
      relevantFiles: [],
      latestDiff: "",
      latestErrors: "",
      unresolvedFindings: this.deps.store.listUnresolvedFindings(runId),
      priorAttempts: [],
    });
    return bundle.text;
  }

  private async verifyAndRepair(runId: string, task: TaskDefinition, implementer: AgentId): Promise<boolean> {
    const verifiers = this.applicableVerifiers(task);
    for (;;) {
      this.rc.transition(runId, "VERIFYING", { reason: `verifying task ${task.taskId}`, taskId: task.taskId });
      const { results, failedSignature, allPassed } = await this.runVerifiers(runId, task, verifiers);

      if (allPassed) return true;

      const attempts = this.deps.store.incrementTaskAttempts(task.taskId);
      const verdict = this.failures.record(failedSignature);
      this.log.warn("verification_failed", { runId, taskId: task.taskId, signature: failedSignature, verdict: verdict.recommendation, attempts });

      if (
        attempts >= this.deps.config.limits.maximumAttemptsPerTask ||
        (this.deps.config.limits.stopOnRepeatedFailureSignature && verdict.recommendation === "block_task")
      ) {
        this.deps.store.setTaskStatus(task.taskId, "blocked");
        this.rc.transition(runId, "BLOCKED", { reason: `task ${task.taskId}: repeated/again failing verification`, taskId: task.taskId });
        return false;
      }

      // FAILURE ANALYST (prefer alternate when looping).
      const errorSummary = results
        .filter((r) => r.result.status !== "passed")
        .map((r) => `${r.kind}: ${r.result.stderrSummary || r.result.stdoutSummary}`)
        .join("\n")
        .slice(0, 3000);
      const analyst = this.pick("FAILURE_ANALYST", task.estimatedComplexity);
      const analysis = await this.invoke<ReviewResult>(
        "FAILURE_ANALYST",
        analyst,
        "ReviewResult",
        runId,
        task.taskId,
        `Verification failed. Diagnose root cause and produce a ReviewResult JSON with concrete findings.\n\nERRORS:\n${errorSummary}`,
      );
      if (analysis.ok && analysis.value) {
        this.deps.store.insertFindings(runId, analysis.value.findings);
      }

      // REPAIR — continue with the active writer; hand off only if it is constrained.
      this.rc.transition(runId, "REPAIRING", { reason: `repairing task ${task.taskId}`, taskId: task.taskId });
      let repairer = implementer;
      repairer = await this.maybeHandoff(runId, "REPAIRER", repairer, task);
      const findings = this.deps.store.listUnresolvedFindings(runId);
      const repair = await this.invoke<ImplementationResult>(
        "REPAIRER",
        repairer,
        "ImplementationResult",
        runId,
        task.taskId,
        `Repair the failing verification. Address ONLY these findings and re-run checks. Return an ImplementationResult JSON.\n\nFINDINGS:\n${findings
          .map((f) => `- [${f.findingId}] ${f.file}: ${f.requiredChange}`)
          .join("\n")}\n\nERRORS:\n${errorSummary}`,
        { roleTransfer: repairer !== implementer },
      );
      if (repair.ok) {
        for (const f of findings) this.deps.store.resolveFinding(f.findingId);
        this.failures.reset(); // meaningful change attempted
      }
      // loop back to VERIFYING
    }
  }

  private async review(runId: string, task: TaskDefinition): Promise<void> {
    this.rc.transition(runId, "REVIEWING", { reason: `reviewing task ${task.taskId}`, taskId: task.taskId });
    const reviewer = this.pick("REVIEWER", task.estimatedComplexity);
    const diff = await this.deps.git.diff().catch(() => "");
    const review = await this.invoke<ReviewResult>(
      "REVIEWER",
      reviewer,
      "ReviewResult",
      runId,
      task.taskId,
      `Review the implementation of task ${task.taskId}. Return a ReviewResult JSON.\n\nDIFF (truncated):\n${diff.slice(0, 4000)}`,
    );
    if (!review.ok || !review.value) return; // proceed; verifier evidence already gating

    // Dedupe + persist findings; mark verified criteria.
    const blocking = review.value.findings.filter((f) => f.blocking && (f.severity === "critical" || f.severity === "high"));
    if (review.value.findings.length) this.deps.store.insertFindings(runId, review.value.findings);
    for (const cid of review.value.verifiedAcceptanceCriterionIds) this.deps.store.setCriterionVerified(cid, true);

    if (blocking.length > 0) {
      // One focused repair round for blocking findings.
      this.rc.transition(runId, "REPAIRING", { reason: `addressing ${blocking.length} blocking findings`, taskId: task.taskId });
      const repairer = this.pick("REPAIRER", task.estimatedComplexity);
      const repair = await this.invoke<ImplementationResult>(
        "REPAIRER",
        repairer,
        "ImplementationResult",
        runId,
        task.taskId,
        `Address these blocking review findings only. Return an ImplementationResult JSON.\n\n${blocking
          .map((f) => `- [${f.findingId}] ${f.file}: ${f.requiredChange}`)
          .join("\n")}`,
      );
      if (repair.ok) for (const f of blocking) this.deps.store.resolveFinding(f.findingId);
      await this.verifyAndRepair(runId, task, repairer);
    }
  }

  private async finalize(runId: string): Promise<void> {
    // Stop if blocked/paused/cancelled.
    const state = this.rc.get(runId).state;
    if (["BLOCKED", "PAUSED", "FAILED", "CANCELLED"].includes(state)) return;

    this.rc.transition(runId, "FINAL_VERIFYING", { reason: "final verification" });
    const requiredVerifiers = this.deps.config.verifiers.filter((v) => v.required && (v.platform === "all" || v.platform === process.platform));
    const { results } = await this.runVerifiers(runId, null, requiredVerifiers);

    const criteria = this.deps.store.listCriteria(runId);
    const automated = criteria.filter((c) => c.verificationType === "automated");
    const nonAutomated = criteria.filter((c) => c.verificationType !== "automated");

    // Mark automated criteria verified if their required checks passed.
    for (const c of automated) {
      if (results.every((r) => r.result.status === "passed" || r.result.status === "skipped")) {
        this.deps.store.setCriterionVerified(c.id, true);
      }
    }

    // Build deferred audit items for visual/manual/human criteria (spec §12).
    const deferred: DeferredAuditItem[] = [];
    if (this.deps.config.autonomy.humanVerificationMode !== "disabled") {
      for (const c of nonAutomated) {
        this.deps.store.setCriterionDeferred(c.id, true);
        deferred.push({
          criterionId: c.id,
          description: c.description,
          verificationType: c.verificationType,
          reasonDeferred:
            c.verificationType === "visual"
              ? "Visual appearance cannot be observed by the orchestrator locally."
              : "Requires human/manual observation.",
          implementationEvidence: [`Implemented by tasks; see verification-report.md`],
          confidence: "medium",
          auditInstructions: c.suggestedChecks.length
            ? c.suggestedChecks
            : [`Manually verify: ${c.description}`],
          relatedFiles: [],
        });
      }
    }
    if (deferred.length) this.deps.store.insertDeferredAudit(runId, deferred);

    const tasks = this.deps.store.listTasks(runId);
    const decision = evaluateCompletion(this.deps.config, {
      allTasksClosed: tasks.every((t) => t.status === "done" || t.status === "cancelled"),
      requiredVerifications: results,
      unresolvedFindings: this.deps.store.listUnresolvedFindings(runId),
      automatedCriteria: this.deps.store.listCriteria(runId).filter((c) => c.verificationType === "automated").map((c) => ({ id: c.id, verified: c.verified })),
      hasDeferredItems: deferred.length > 0,
    });

    await this.writeReports(runId, results, deferred, decision.finalState ?? "BLOCKED");

    if (decision.complete && decision.finalState) {
      this.rc.transition(runId, decision.finalState, { reason: `completion criteria met (${decision.finalState})` });
    } else {
      this.rc.transition(runId, "BLOCKED", { reason: `completion blocked: ${decision.blockers.join("; ")}` });
    }
  }

  private async writeReports(
    runId: string,
    results: Array<{ kind: string; result: VerificationResult }>,
    deferred: DeferredAuditItem[],
    finalState: string,
  ): Promise<void> {
    const dir = this.reportsDir();
    await mkdir(dir, { recursive: true });
    const findings = this.deps.store.listUnresolvedFindings(runId);
    const transfers = this.deps.store.listRoleTransfers(runId);

    const verification = [
      `# Verification Report`,
      ``,
      ...results.map(
        (r) => `- **${r.kind}** \`${r.result.command}\` → **${r.result.status}** (exit ${r.result.exitCode}, ${r.result.durationMs}ms)`,
      ),
    ].join("\n");
    await writeFile(join(dir, "verification-report.md"), verification + "\n");

    const audit = [
      `# Deferred Audit`,
      ``,
      deferred.length ? "" : "_No deferred items._",
      ...deferred.map((d) =>
        [
          `## ${d.criterionId} (${d.verificationType}, confidence: ${d.confidence})`,
          d.description,
          ``,
          `**Why deferred:** ${d.reasonDeferred}`,
          `**Audit steps:**`,
          ...d.auditInstructions.map((s) => `1. ${s}`),
        ].join("\n"),
      ),
    ].join("\n");
    await writeFile(join(dir, "deferred-audit.md"), audit + "\n");

    const final = [
      `# Final Report`,
      ``,
      `Run: ${runId}`,
      `Final state: **${finalState}**`,
      `Generated: ${nowIso()}`,
      ``,
      `## Verifications`,
      ...results.map((r) => `- ${r.kind}: ${r.result.status}`),
      ``,
      `## Role transfers (${transfers.length})`,
      ...transfers.map((t) => `- ${t.fromAgent} → ${t.toAgent}: ${t.reason}`),
      ``,
      `## Unresolved findings (${findings.length})`,
      ...findings.map((f) => `- [${f.severity}] ${f.file}: ${f.problem}`),
      ``,
      `## Deferred audit items (${deferred.length})`,
      ...deferred.map((d) => `- ${d.criterionId}: ${d.description}`),
      ``,
      `See \`deferred-audit.md\` and \`verification-report.md\` for detail.`,
    ].join("\n");
    await writeFile(join(dir, "final-report.md"), final + "\n");
  }
}
