import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import type { Store } from "@agent-relay/persistence";
import type { GitManager } from "@agent-relay/git-manager";
import { runCommand, FailureTracker } from "@agent-relay/verifier";
import { buildContextBundle } from "@agent-relay/context-manager";
import {
  UsageManager,
  type ProviderCooldown,
  writePersistedCooldown,
  clearPersistedCooldown,
  readPersistedCooldowns,
} from "@agent-relay/usage-manager";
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
import { canTransition } from "./state-machine.js";
import { buildSystemPrompt, withRoleTransfer } from "./role-prompts.js";
import {
  selectProvider,
  shouldHandOff,
  isRecoverableProviderFailure,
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
  /** Optional path to a shared provider-cooldown file (durable across processes). */
  cooldownPath?: string;
}

interface ProviderStats {
  recentSuccess: number;
  repeatedFailures: number;
  protocolFailures: number;
}

/** Internal signal: the run was durably paused (e.g. no provider available). */
class HaltSignal extends Error {}

export type ReviewIndependence = "independent" | "same_provider_fallback" | "unavailable";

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
    this.deps.usage.setCooldownPolicy(deps.config.usage.cooldown);
    this.loadPersistedCooldowns();
  }

  /**
   * Restore provider cooldowns persisted as UNAVAILABLE usage snapshots so a
   * rate-limited provider stays off-limits across a daemon restart until its
   * reported reset (spec: use the cached unavailable state until reset/force).
   */
  private loadPersistedCooldowns(): void {
    const fileCooldowns = this.deps.cooldownPath ? readPersistedCooldowns(this.deps.cooldownPath) : {};
    for (const id of this.deps.providers.keys()) {
      const file = fileCooldowns[id];
      if (file && Date.parse(file.availableAt) > Date.now()) {
        this.deps.usage.applyPersistedCooldown({
          provider: id,
          category: file.category,
          resetAt: file.resetAt,
          availableAt: file.availableAt,
          source: "rate_limit_header",
          confidence: "high",
          warning: `persisted cooldown until ${file.availableAt}`,
          consecutiveFailures: 1,
          createdAt: file.createdAt,
        });
        continue;
      }
      const latest = this.deps.store.latestUsage(id);
      if (!latest || latest.status !== "UNAVAILABLE" || !latest.resetAt) continue;
      if (Date.parse(latest.resetAt) <= Date.now()) continue;
      const cooldown: ProviderCooldown = {
        provider: id,
        category: "persisted",
        resetAt: latest.resetAt,
        availableAt: latest.resetAt,
        source: latest.source,
        confidence: latest.confidence,
        warning: latest.warning,
        consecutiveFailures: 1,
        createdAt: latest.updatedAt,
      };
      this.deps.usage.applyPersistedCooldown(cooldown);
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
  ): Promise<{
    ok: boolean;
    value?: T;
    protocolFailed: boolean;
    errorCategory?: string;
    usageSignals: Array<Partial<import("@agent-relay/protocol").UsageState>>;
  }> {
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
    if (result.ok) {
      this.deps.usage.noteSuccess(agent);
      if (this.deps.cooldownPath) clearPersistedCooldown(this.deps.cooldownPath, agent);
    }

    const ret: {
      ok: boolean;
      value?: T;
      protocolFailed: boolean;
      errorCategory?: string;
      usageSignals: Array<Partial<import("@agent-relay/protocol").UsageState>>;
    } = {
      ok: result.ok,
      protocolFailed: result.protocolFailed,
      usageSignals: result.usageSignals,
    };
    if (result.value !== undefined) ret.value = result.value;
    if (result.errorCategory !== undefined) ret.errorCategory = result.errorCategory;
    return ret;
  }

  /**
   * Record a recoverable provider failure: mark the provider UNAVAILABLE with a
   * cooldown (provider-reported reset is authoritative; otherwise exponential
   * backoff), persist that as a usage snapshot for durability/dashboard, and log a
   * decision. Returns the cooldown so callers can report reset evidence.
   */
  private markProviderFailure(
    runId: string,
    agent: AgentId,
    category: string,
    signals: Array<Partial<import("@agent-relay/protocol").UsageState>>,
  ): ProviderCooldown {
    // Prefer a provider-reported reset time captured during execution.
    const resetSignal = [...signals].reverse().find((s) => s.resetAt);
    const warningSignal = [...signals].reverse().find((s) => s.warning);
    const cooldown = this.deps.usage.markUnavailable(agent, {
      category,
      resetAt: resetSignal?.resetAt ?? null,
      warning: warningSignal?.warning ?? `${category}`,
      source: resetSignal?.source ?? "rate_limit_header",
      confidence: resetSignal?.confidence ?? "high",
    });
    // Persist as a usage snapshot (durable; survives restart; shown in dashboard).
    this.deps.store.recordUsage({
      provider: agent,
      status: "UNAVAILABLE",
      estimatedRemainingPercent: null,
      source: cooldown.source,
      confidence: cooldown.confidence,
      resetAt: cooldown.resetAt ?? cooldown.availableAt,
      warning: cooldown.warning,
      updatedAt: cooldown.createdAt,
    });
    this.deps.store.recordDecision(
      runId,
      `provider_unavailable:${agent}`,
      JSON.stringify({ category, resetAt: cooldown.resetAt, availableAt: cooldown.availableAt }),
    );
    // Durable, cross-process cooldown so live validation isn't attempted before reset.
    if (this.deps.cooldownPath) {
      writePersistedCooldown(this.deps.cooldownPath, {
        provider: agent,
        category,
        resetAt: cooldown.resetAt,
        availableAt: cooldown.availableAt,
        createdAt: cooldown.createdAt,
      });
    }
    this.log.warn("provider_failure_cooldown", {
      runId,
      provider: agent,
      category,
      availableAt: cooldown.availableAt,
    } as never);
    return cooldown;
  }

  /** Pick the best available provider for a role, excluding a set; null if none. */
  private pickAvailable(
    role: AgentRole,
    complexity: TaskDefinition["estimatedComplexity"],
    exclude: ReadonlySet<AgentId> = new Set(),
  ): AgentId | null {
    const info = this.routingInfo(role).filter((p) => !exclude.has(p.id));
    if (info.length === 0) return null;
    const decision = selectProvider(role, info, complexity, this.reservePurposeFor(role));
    return decision.agent;
  }

  /** Record a structured RoleTransfer + checkpoint for a role-failure fallback. */
  private async performFallbackTransfer(
    runId: string,
    role: AgentRole,
    fromAgent: AgentId,
    toAgent: AgentId,
    taskId: string | null,
    reason: string,
  ): Promise<string | null> {
    let checkpointRef: string | null = null;
    if (this.deps.config.routing.checkpointBeforeSwitch) {
      try {
        checkpointRef = await this.deps.git.checkpointCommit(
          `agent-relay: checkpoint before role-failure fallback ${fromAgent}->${toAgent} (${role})`,
        );
        this.deps.store.recordCheckpoint({ runId, kind: "pre_fallback", ref: checkpointRef, note: `${fromAgent}->${toAgent} ${role}` });
      } catch (e) {
        this.log.warn("checkpoint_failed", { runId, message: e instanceof Error ? e.message : String(e) });
      }
    }
    const diff = await this.deps.git.diff().catch(() => "");
    this.deps.store.recordRoleTransfer(runId, {
      transferId: newId("transfer"),
      taskId: taskId ?? "(none)",
      fromAgent,
      toAgent,
      reason,
      currentStatus: `${role} reassigned after provider failure`,
      completedWork: [],
      remainingWork: [`complete ${role}`],
      modifiedFiles: diff
        ? diff.split("\n").filter((l) => l.startsWith("+++ ") || l.startsWith("--- ")).slice(0, 50)
        : [],
      commandsRun: [],
      knownFailures: [reason],
      unresolvedFindings: this.deps.store.listUnresolvedFindings(runId).map((f) => f.findingId),
      checkpointRef,
      recommendedNextAction:
        "Continue; do not restart completed work or replace verified acceptance criteria.",
    });
    // Reflect the reassignment in the state machine when the move is legal.
    const cur = this.rc.get(runId).state;
    if (canTransition(cur, "SWITCHING_AGENT")) {
      this.rc.transition(runId, "SWITCHING_AGENT", { reason, activeAgent: fromAgent, taskId: taskId ?? null });
      if (canTransition("SWITCHING_AGENT", cur)) {
        this.rc.transition(runId, cur, { reason: `roles reversed; ${toAgent} now ${role}`, activeAgent: toAgent, activeRole: role, taskId: taskId ?? null, checkpointRef });
      }
    }
    return checkpointRef;
  }

  /**
   * Invoke a role, automatically falling back to the best remaining capable
   * provider when the assigned one hits a recoverable availability failure
   * (rate limit, usage exhaustion, capacity, timeout, lost auth). The limited
   * provider is put on cooldown and not retried before its reset. Returns the
   * agent that ultimately produced the result (or null if none was available).
   */
  private async invokeWithFallback<T>(
    role: AgentRole,
    expected: import("@agent-relay/protocol").ProtocolMessageName,
    runId: string,
    taskId: string | null,
    prompt: string,
    opts: {
      complexity?: TaskDefinition["estimatedComplexity"];
      preferAgent?: AgentId;
      exclude?: ReadonlySet<AgentId>;
    } = {},
  ): Promise<{ ok: boolean; value?: T; agent: AgentId | null; protocolFailed: boolean; errorCategory?: string; usedFallback: boolean }> {
    const complexity = opts.complexity ?? "medium";
    const tried = new Set<AgentId>(opts.exclude ?? []);
    let agent: AgentId | null =
      opts.preferAgent && !tried.has(opts.preferAgent) ? opts.preferAgent : this.pickAvailable(role, complexity, tried);
    let usedFallback = false;
    let lastErr: string | undefined;

    while (agent) {
      const res = await this.invoke<T>(role, agent, expected, runId, taskId, prompt, { roleTransfer: usedFallback });
      if (res.ok) {
        return { ok: true, ...(res.value !== undefined ? { value: res.value } : {}), agent, protocolFailed: false, usedFallback };
      }
      lastErr = res.errorCategory;
      // A protocol/defect failure is not an availability problem; let the caller handle it.
      if (!isRecoverableProviderFailure(res.errorCategory)) {
        return { ok: false, agent, protocolFailed: res.protocolFailed, ...(res.errorCategory ? { errorCategory: res.errorCategory } : {}), usedFallback };
      }
      // Availability failure: cooldown the provider and reassign to the next best.
      this.markProviderFailure(runId, agent, res.errorCategory!, res.usageSignals);
      tried.add(agent);
      const next = this.pickAvailable(role, complexity, tried);
      if (!next) break;
      await this.performFallbackTransfer(runId, role, agent, next, taskId, `${agent} ${res.errorCategory} during ${role}; reassigning to ${next}`);
      agent = next;
      usedFallback = true;
    }
    return { ok: false, agent: null, protocolFailed: false, errorCategory: lastErr ?? "no_provider_available", usedFallback };
  }

  /** Durably pause when no capable provider remains, rather than looping. */
  private async pauseNoProvider(runId: string, reason: string): Promise<never> {
    let checkpointRef: string | null = null;
    try {
      checkpointRef = await this.deps.git.checkpointCommit(`agent-relay: checkpoint before pause — ${reason}`);
      this.deps.store.recordCheckpoint({ runId, kind: "pre_pause", ref: checkpointRef, note: reason });
    } catch (e) {
      this.log.warn("checkpoint_failed", { runId, message: e instanceof Error ? e.message : String(e) });
    }
    this.deps.store.recordDecision(runId, "run_paused:no_provider_available", reason);
    const cur = this.rc.get(runId).state;
    if (canTransition(cur, "PAUSED")) {
      this.rc.transition(runId, "PAUSED", { reason, checkpointRef });
    }
    throw new HaltSignal(reason);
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
      if (e instanceof HaltSignal) return; // already durably paused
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
    const agent = this.pickAvailable("PLANNER", "medium");
    this.rc.transition(runId, "ANALYZING", {
      reason: "analyzing goal",
      ...(agent ? { activeAgent: agent } : {}),
      activeRole: "PLANNER",
    });
    await this.performGoalAnalysis(runId);
  }

  private async performGoalAnalysis(runId: string): Promise<void> {
    const run = this.rc.get(runId);
    const prompt = `Analyze this development goal and produce a GoalAnalysis JSON.\n\nGOAL:\n${run.goal}`;
    const res = await this.invokeWithFallback<GoalAnalysis>("PLANNER", "GoalAnalysis", runId, null, prompt, {
      ...(run.activeAgent ? { preferAgent: run.activeAgent } : {}),
    });
    this.throwIfCancelled();
    if (res.errorCategory === "no_provider_available") {
      await this.pauseNoProvider(runId, "no provider available for goal analysis");
    }
    if (!res.ok || !res.value) {
      this.rc.transition(runId, "BLOCKED", { reason: "goal analysis failed validation" });
      throw new Error("goal analysis failed");
    }
    this.deps.store.insertCriteria(runId, res.value.acceptanceCriteria);
  }

  private async plan(runId: string): Promise<void> {
    const agent = this.pickAvailable("PLANNER", "medium");
    this.rc.transition(runId, "PLANNING", {
      reason: "planning task board",
      ...(agent ? { activeAgent: agent } : {}),
      activeRole: "PLANNER",
    });
    await this.performPlanning(runId);
  }

  private async performPlanning(runId: string): Promise<void> {
    const run = this.rc.get(runId);
    const criteria = this.deps.store.listCriteria(runId);
    const prompt =
      `Create a dependency-aware TaskBoard JSON for this goal.\n\nGOAL:\n${run.goal}\n\n` +
      `ACCEPTANCE CRITERIA:\n${criteria.map((c) => `- [${c.id}] ${c.description} (${c.verificationType})`).join("\n")}`;
    const res = await this.invokeWithFallback<TaskBoard>("PLANNER", "TaskBoard", runId, null, prompt, {
      ...(run.activeAgent ? { preferAgent: run.activeAgent } : {}),
    });
    this.throwIfCancelled();
    if (res.errorCategory === "no_provider_available") {
      await this.pauseNoProvider(runId, "no provider available for planning");
    }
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
      let implementer = this.pickAvailable("IMPLEMENTER", task.estimatedComplexity);
      if (!implementer) {
        await this.pauseNoProvider(runId, `no provider available to implement task ${task.taskId}`);
      }
      implementer = implementer!;
      this.rc.transition(runId, "IMPLEMENTING", {
        reason: `implementing task ${task.taskId}`,
        activeAgent: implementer,
        activeRole: "IMPLEMENTER",
        taskId: task.taskId,
      });
      implementer = await this.maybeHandoff(runId, "IMPLEMENTER", implementer, task);

      const ctx = this.buildContext(runId, task);
      const impl = await this.invokeWithFallback<ImplementationResult>(
        "IMPLEMENTER",
        "ImplementationResult",
        runId,
        task.taskId,
        `Implement the current task. Return an ImplementationResult JSON.\n\n${ctx}`,
        { complexity: task.estimatedComplexity, preferAgent: implementer },
      );
      this.throwIfCancelled();
      if (impl.errorCategory === "no_provider_available") {
        await this.pauseNoProvider(runId, `no provider available to implement task ${task.taskId}`);
      }
      if (impl.agent) implementer = impl.agent; // a fallback may have changed the writer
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
      await this.review(runId, task, implementer);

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
      const analysis = await this.invokeWithFallback<ReviewResult>(
        "FAILURE_ANALYST",
        "ReviewResult",
        runId,
        task.taskId,
        `Verification failed. Diagnose root cause and produce a ReviewResult JSON with concrete findings.\n\nERRORS:\n${errorSummary}`,
        { complexity: task.estimatedComplexity },
      );
      if (analysis.ok && analysis.value) {
        this.deps.store.insertFindings(runId, analysis.value.findings);
      }

      // REPAIR — continue with the active writer; hand off only if it is constrained.
      this.rc.transition(runId, "REPAIRING", { reason: `repairing task ${task.taskId}`, taskId: task.taskId });
      let repairer = implementer;
      repairer = await this.maybeHandoff(runId, "REPAIRER", repairer, task);
      const findings = this.deps.store.listUnresolvedFindings(runId);
      const repair = await this.invokeWithFallback<ImplementationResult>(
        "REPAIRER",
        "ImplementationResult",
        runId,
        task.taskId,
        `Repair the failing verification. Address ONLY these findings and re-run checks. Return an ImplementationResult JSON.\n\nFINDINGS:\n${findings
          .map((f) => `- [${f.findingId}] ${f.file}: ${f.requiredChange}`)
          .join("\n")}\n\nERRORS:\n${errorSummary}`,
        { complexity: task.estimatedComplexity, preferAgent: repairer },
      );
      if (repair.errorCategory === "no_provider_available") {
        await this.pauseNoProvider(runId, `no provider available to repair task ${task.taskId}`);
      }
      if (repair.agent) repairer = repair.agent;
      if (repair.ok) {
        for (const f of findings) this.deps.store.resolveFinding(f.findingId);
        this.failures.reset(); // meaningful change attempted
      }
      // loop back to VERIFYING
    }
  }

  /**
   * Review with role-failure fallback and a configurable self-review policy.
   * Prefer an independent provider (one that did NOT implement the work). If the
   * independent reviewer hits a recoverable failure (e.g. Codex rate limit), put it
   * on cooldown and reassign. When no independent provider remains, fall back to the
   * implementer for same-provider review (clearly labelled, lower confidence) unless
   * policy forbids it. The deterministic verifier remains authoritative throughout.
   */
  private async review(runId: string, task: TaskDefinition, implementerAgent: AgentId): Promise<void> {
    this.rc.transition(runId, "REVIEWING", { reason: `reviewing task ${task.taskId}`, taskId: task.taskId });
    const policy = this.deps.config.review;
    const diff = await this.deps.git.diff().catch(() => "");
    const reviewPrompt = (selfReview: boolean) =>
      `Review the implementation of task ${task.taskId}. Return a ReviewResult JSON.${
        selfReview
          ? "\n\nIMPORTANT: You implemented this change. This is a same-provider fallback review because no independent provider is available. Do NOT defend your work — actively search for defects, regressions, and unmet acceptance criteria. Base your review ONLY on the diff and verification evidence below, not on your earlier implementation response."
          : ""
      }\n\nDIFF (truncated):\n${diff.slice(0, 4000)}`;

    // Prefer an independent reviewer (different provider than the implementer).
    const independentCandidate =
      policy.preferIndependentProvider
        ? this.pickAvailable("REVIEWER", task.estimatedComplexity, new Set([implementerAgent]))
        : this.pickAvailable("REVIEWER", task.estimatedComplexity);

    let review: { ok: boolean; value?: ReviewResult; agent: AgentId | null; errorCategory?: string } | null = null;
    let independence: ReviewIndependence = "unavailable";
    let reviewerAgent: AgentId | null = null;
    const attemptedIndependent = !!(independentCandidate && independentCandidate !== implementerAgent);

    if (attemptedIndependent) {
      // Try the independent reviewer, with fallback to OTHER independent providers
      // (not the implementer) — those would not be independent.
      const res = await this.invokeWithFallback<ReviewResult>(
        "REVIEWER",
        "ReviewResult",
        runId,
        task.taskId,
        reviewPrompt(false),
        { complexity: task.estimatedComplexity, preferAgent: independentCandidate!, exclude: new Set([implementerAgent]) },
      );
      if (res.ok && res.value) {
        review = res;
        reviewerAgent = res.agent;
        independence = "independent";
      }
    }

    // Same-provider fallback: independent review unavailable but policy permits it.
    if (!review && policy.allowSameProviderFallback) {
      const usable = this.pickAvailable("REVIEWER", task.estimatedComplexity); // may be the implementer
      if (usable) {
        const sameProvider = usable === implementerAgent;
        // Record a structured RoleTransfer when reassigning from a failed
        // independent reviewer to a same-provider fallback (auditability).
        if (attemptedIndependent && independentCandidate && usable !== independentCandidate) {
          await this.performFallbackTransfer(
            runId,
            "REVIEWER",
            independentCandidate,
            usable,
            task.taskId,
            `independent reviewer ${independentCandidate} unavailable; ${sameProvider ? "same-provider" : "alternate"} review fallback to ${usable}`,
          );
        }
        const res = await this.invoke<ReviewResult>(
          "REVIEWER",
          usable,
          "ReviewResult",
          runId,
          task.taskId,
          reviewPrompt(sameProvider),
        );
        if (res.ok && res.value) {
          review = { ok: true, value: res.value, agent: usable };
          reviewerAgent = usable;
          independence = sameProvider ? "same_provider_fallback" : "independent";
        }
      }
    }

    // Record review-independence evidence (never describe fallback as independent).
    const reviewConfidence = independence === "same_provider_fallback" ? "medium" : independence === "independent" ? "high" : "low";
    this.deps.store.recordDecision(
      runId,
      `review_independence:${independence}`,
      JSON.stringify({
        taskId: task.taskId,
        reviewerProvider: reviewerAgent,
        implementerProvider: implementerAgent,
        confidence: reviewConfidence,
        note:
          independence === "same_provider_fallback"
            ? "Independent cross-provider review was unavailable; review performed by the implementing provider as a fallback."
            : independence === "unavailable"
              ? "No provider was available to review; deterministic verification remains authoritative."
              : "Independent cross-provider review.",
      }),
    );

    if (!review || !review.value) return; // proceed; verifier evidence already gating

    // Dedupe + persist findings; mark verified criteria.
    const blocking = review.value.findings.filter((f) => f.blocking && (f.severity === "critical" || f.severity === "high"));
    if (review.value.findings.length) this.deps.store.insertFindings(runId, review.value.findings);
    for (const cid of review.value.verifiedAcceptanceCriterionIds) this.deps.store.setCriterionVerified(cid, true);

    if (blocking.length > 0) {
      // One focused repair round for blocking findings (with role-failure fallback).
      this.rc.transition(runId, "REPAIRING", { reason: `addressing ${blocking.length} blocking findings`, taskId: task.taskId });
      const repair = await this.invokeWithFallback<ImplementationResult>(
        "REPAIRER",
        "ImplementationResult",
        runId,
        task.taskId,
        `Address these blocking review findings only. Return an ImplementationResult JSON.\n\n${blocking
          .map((f) => `- [${f.findingId}] ${f.file}: ${f.requiredChange}`)
          .join("\n")}`,
        { complexity: task.estimatedComplexity, preferAgent: implementerAgent },
      );
      if (repair.errorCategory === "no_provider_available") {
        await this.pauseNoProvider(runId, `no provider available to repair blocking findings for task ${task.taskId}`);
      }
      if (repair.ok) for (const f of blocking) this.deps.store.resolveFinding(f.findingId);
      await this.verifyAndRepair(runId, task, repair.agent ?? implementerAgent);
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
    const decisions = this.deps.store.listDecisions(runId);

    // Cross-provider review independence (never describe fallback as independent).
    const reviewDecisions = decisions
      .filter((d) => d.summary.startsWith("review_independence:"))
      .map((d) => {
        const kind = d.summary.split(":")[1] ?? "unknown";
        let info: Record<string, unknown> = {};
        try {
          info = d.rationale ? (JSON.parse(d.rationale) as Record<string, unknown>) : {};
        } catch {
          info = {};
        }
        return { kind, info };
      });
    const sameProviderFallbacks = reviewDecisions.filter((r) => r.kind === "same_provider_fallback");

    // Provider availability / cooldown evidence.
    const providerFailures = decisions.filter((d) => d.summary.startsWith("provider_unavailable:"));
    const cooldowns = this.deps.usage.listCooldowns();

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
      `## Cross-provider review`,
      ...(reviewDecisions.length
        ? reviewDecisions.map(
            (r) =>
              `- task ${String(r.info.taskId ?? "?")}: **${r.kind}** — reviewer ${String(r.info.reviewerProvider ?? "n/a")}, implementer ${String(r.info.implementerProvider ?? "n/a")}, confidence ${String(r.info.confidence ?? "n/a")}`,
          )
        : ["- (no review independence recorded)"]),
      ...(sameProviderFallbacks.length
        ? [
            ``,
            `> NOTE: Independent cross-provider review was unavailable for ${sameProviderFallbacks.length} task(s); ` +
              `review was performed by the implementing provider as a same-provider fallback (lower confidence). ` +
              `This is not independent review. The deterministic verifier remained authoritative.`,
          ]
        : []),
      ``,
      `## Provider availability`,
      ...(providerFailures.length || cooldowns.length
        ? [
            ...providerFailures.map((d) => {
              let info: Record<string, unknown> = {};
              try {
                info = d.rationale ? (JSON.parse(d.rationale) as Record<string, unknown>) : {};
              } catch {
                info = {};
              }
              const provider = d.summary.split(":")[1] ?? "?";
              return `- ${provider}: ${String(info.category ?? "failure")} — reset ${String(info.resetAt ?? "n/a")}, cooldown until ${String(info.availableAt ?? "n/a")}`;
            }),
            ...cooldowns.map(
              (c) => `- ${c.provider}: active cooldown (${c.category}) until ${c.availableAt}${c.resetAt ? ` (reported reset ${c.resetAt})` : ""}`,
            ),
          ]
        : ["- all providers available"]),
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
