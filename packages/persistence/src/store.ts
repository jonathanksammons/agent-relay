import { openDatabase, type Db } from "./db.js";
import { runMigrations } from "./migrations.js";
import { newId, nowIso } from "@agent-relay/shared";
import type {
  RunState,
  AgentId,
  AgentRole,
  TaskStatus,
  AcceptanceCriterion,
  TaskDefinition,
  ReviewFinding,
  VerificationResult,
  UsageState,
  RoleTransfer,
  DeferredAuditItem,
} from "@agent-relay/protocol";

export interface RunRecord {
  id: string;
  projectId: string;
  goal: string;
  state: RunState;
  activeAgent: AgentId | null;
  activeRole: AgentRole | null;
  currentTaskId: string | null;
  branch: string | null;
  config: unknown;
  createdAt: string;
  updatedAt: string;
}

export interface TransitionRecord {
  id: string;
  runId: string;
  priorState: RunState | null;
  nextState: RunState;
  reason: string;
  activeAgent: AgentId | null;
  activeRole: AgentRole | null;
  taskId: string | null;
  checkpointRef: string | null;
  eventIds: string[];
  createdAt: string;
}

export interface VerificationResultRecord {
  id: string;
  runId: string;
  taskId: string | null;
  verifierId: string;
  command: string;
  exitCode: number | null;
  status: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  stdoutSummary: string;
  stderrSummary: string;
  fullLogPath: string | null;
  failureSignature: string | null;
}

export interface AgentEventRecord {
  id: string;
  executionId: string;
  runId: string;
  type: string;
  message: string | null;
  data: unknown;
  createdAt: string;
}

export interface RepositoryLockRecord {
  id: string;
  repoPath: string;
  runId: string;
  daemonId: string;
  pid: number;
  heartbeatAt: string;
  staleAfterMs: number;
  createdAt: string;
}

export interface RunOperationRecord {
  id: string;
  runId: string;
  operationType: string;
  status: "never_started" | "started_unknown" | "completed" | "reconciled";
  startedAt: string | null;
  completedAt: string | null;
  detail: string | null;
  createdAt: string;
}

/**
 * The durable store. SQLite is authoritative for runtime state (spec §6).
 * Repositories are intentionally explicit rather than an ORM for auditability.
 */
export class Store {
  private constructor(readonly db: Db) {}

  static open(path: string): Store {
    const db = openDatabase(path);
    runMigrations(db);
    return new Store(db);
  }

  close(): void {
    this.db.close();
  }

  // ---- projects ----
  upsertProject(repoPath: string, name: string): string {
    const existing = this.db.get<{ id: string }>("SELECT id FROM projects WHERE repo_path = ?", [
      repoPath,
    ]);
    if (existing) return existing.id;
    const id = newId("proj");
    this.db.run("INSERT INTO projects (id, repo_path, name, created_at) VALUES (?,?,?,?)", [
      id,
      repoPath,
      name,
      nowIso(),
    ]);
    return id;
  }

  // ---- runs ----
  createRun(input: {
    projectId: string;
    goal: string;
    config: unknown;
    branch?: string | null;
  }): RunRecord {
    const id = newId("run");
    const ts = nowIso();
    this.db.run(
      `INSERT INTO runs (id, project_id, goal, state, active_agent, active_role, current_task_id, branch, config_json, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [
        id,
        input.projectId,
        input.goal,
        "CREATED",
        null,
        null,
        null,
        input.branch ?? null,
        JSON.stringify(input.config),
        ts,
        ts,
      ],
    );
    return this.getRun(id)!;
  }

  getRun(id: string): RunRecord | undefined {
    const row = this.db.get<Record<string, unknown>>("SELECT * FROM runs WHERE id = ?", [id]);
    return row ? this.mapRun(row) : undefined;
  }

  /** Runs not in a terminal state — used by the daemon to recover after restart. */
  listResumableRuns(): RunRecord[] {
    const rows = this.db.all<Record<string, unknown>>(
      `SELECT * FROM runs WHERE state NOT IN ('COMPLETED','COMPLETED_WITH_DEFERRED_AUDIT','FAILED','CANCELLED')`,
    );
    return rows.map((r) => this.mapRun(r));
  }

  listRuns(limit = 25): RunRecord[] {
    const rows = this.db.all<Record<string, unknown>>(
      "SELECT * FROM runs ORDER BY updated_at DESC, created_at DESC LIMIT ?",
      [limit],
    );
    return rows.map((r) => this.mapRun(r));
  }

  private mapRun(row: Record<string, unknown>): RunRecord {
    return {
      id: row.id as string,
      projectId: row.project_id as string,
      goal: row.goal as string,
      state: row.state as RunState,
      activeAgent: (row.active_agent as AgentId) ?? null,
      activeRole: (row.active_role as AgentRole) ?? null,
      currentTaskId: (row.current_task_id as string) ?? null,
      branch: (row.branch as string) ?? null,
      config: JSON.parse((row.config_json as string) ?? "null"),
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
    };
  }

  /** Apply a state transition atomically: append the record AND update the run. */
  applyTransition(t: {
    runId: string;
    priorState: RunState | null;
    nextState: RunState;
    reason: string;
    activeAgent?: AgentId | null;
    activeRole?: AgentRole | null;
    taskId?: string | null;
    checkpointRef?: string | null;
    eventIds?: string[];
  }): TransitionRecord {
    const id = newId("evt");
    const ts = nowIso();
    const record: TransitionRecord = {
      id,
      runId: t.runId,
      priorState: t.priorState,
      nextState: t.nextState,
      reason: t.reason,
      activeAgent: t.activeAgent ?? null,
      activeRole: t.activeRole ?? null,
      taskId: t.taskId ?? null,
      checkpointRef: t.checkpointRef ?? null,
      eventIds: t.eventIds ?? [],
      createdAt: ts,
    };
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO run_state_transitions
         (id, run_id, prior_state, next_state, reason, active_agent, active_role, task_id, checkpoint_ref, event_ids, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [
          id,
          record.runId,
          record.priorState,
          record.nextState,
          record.reason,
          record.activeAgent,
          record.activeRole,
          record.taskId,
          record.checkpointRef,
          JSON.stringify(record.eventIds),
          ts,
        ],
      );
      this.db.run(
        `UPDATE runs SET state=?, active_agent=COALESCE(?, active_agent), active_role=COALESCE(?, active_role),
         current_task_id=COALESCE(?, current_task_id), updated_at=? WHERE id=?`,
        [
          record.nextState,
          record.activeAgent,
          record.activeRole,
          record.taskId,
          ts,
          record.runId,
        ],
      );
    });
    return record;
  }

  listTransitions(runId: string): TransitionRecord[] {
    const rows = this.db.all<Record<string, unknown>>(
      "SELECT * FROM run_state_transitions WHERE run_id=? ORDER BY rowid",
      [runId],
    );
    return rows.map((r) => ({
      id: r.id as string,
      runId: r.run_id as string,
      priorState: (r.prior_state as RunState) ?? null,
      nextState: r.next_state as RunState,
      reason: r.reason as string,
      activeAgent: (r.active_agent as AgentId) ?? null,
      activeRole: (r.active_role as AgentRole) ?? null,
      taskId: (r.task_id as string) ?? null,
      checkpointRef: (r.checkpoint_ref as string) ?? null,
      eventIds: JSON.parse((r.event_ids as string) ?? "[]"),
      createdAt: r.created_at as string,
    }));
  }

  // ---- acceptance criteria ----
  insertCriteria(runId: string, criteria: AcceptanceCriterion[]): void {
    this.db.transaction(() => {
      for (const c of criteria) {
        this.db.run(
          `INSERT OR REPLACE INTO acceptance_criteria
           (id, run_id, description, verification_type, suggested_checks_json, verified, deferred, created_at)
           VALUES (?,?,?,?,?,?,?,?)`,
          [c.id, runId, c.description, c.verificationType, JSON.stringify(c.suggestedChecks ?? []), 0, 0, nowIso()],
        );
      }
    });
  }

  setCriterionVerified(id: string, verified: boolean): void {
    this.db.run("UPDATE acceptance_criteria SET verified=? WHERE id=?", [verified ? 1 : 0, id]);
  }

  setCriterionDeferred(id: string, deferred: boolean): void {
    this.db.run("UPDATE acceptance_criteria SET deferred=? WHERE id=?", [deferred ? 1 : 0, id]);
  }

  listCriteria(runId: string): Array<AcceptanceCriterion & { verified: boolean; deferred: boolean }> {
    const rows = this.db.all<Record<string, unknown>>(
      "SELECT * FROM acceptance_criteria WHERE run_id=?",
      [runId],
    );
    return rows.map((r) => ({
      id: r.id as string,
      description: r.description as string,
      verificationType: r.verification_type as AcceptanceCriterion["verificationType"],
      suggestedChecks: JSON.parse((r.suggested_checks_json as string) ?? "[]"),
      verified: Boolean(r.verified),
      deferred: Boolean(r.deferred),
    }));
  }

  // ---- tasks ----
  insertTasks(runId: string, tasks: TaskDefinition[]): void {
    this.db.transaction(() => {
      for (const t of tasks) {
        const ts = nowIso();
        this.db.run(
          `INSERT OR REPLACE INTO tasks
           (id, run_id, title, objective, allowed_paths_json, forbidden_paths_json, acceptance_criterion_ids_json,
            required_checks_json, estimated_complexity, status, attempts, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,COALESCE((SELECT attempts FROM tasks WHERE id=?),0),?,?)`,
          [
            t.taskId,
            runId,
            t.title,
            t.objective,
            JSON.stringify(t.allowedPaths ?? []),
            JSON.stringify(t.forbiddenPaths ?? []),
            JSON.stringify(t.acceptanceCriterionIds ?? []),
            JSON.stringify(t.requiredChecks ?? []),
            t.estimatedComplexity,
            t.status ?? "pending",
            t.taskId,
            ts,
            ts,
          ],
        );
        for (const dep of t.dependencies ?? []) {
          this.db.run(
            "INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_task_id) VALUES (?,?)",
            [t.taskId, dep],
          );
        }
      }
    });
  }

  setTaskStatus(taskId: string, status: TaskStatus): void {
    this.db.run("UPDATE tasks SET status=?, updated_at=? WHERE id=?", [status, nowIso(), taskId]);
  }

  incrementTaskAttempts(taskId: string): number {
    this.db.run("UPDATE tasks SET attempts = attempts + 1, updated_at=? WHERE id=?", [
      nowIso(),
      taskId,
    ]);
    return this.db.get<{ attempts: number }>("SELECT attempts FROM tasks WHERE id=?", [taskId])
      ?.attempts ?? 0;
  }

  listTasks(runId: string): Array<TaskDefinition & { attempts: number }> {
    const rows = this.db.all<Record<string, unknown>>(
      "SELECT * FROM tasks WHERE run_id=? ORDER BY created_at, id",
      [runId],
    );
    return rows.map((r) => {
      const deps = this.db
        .all<{ depends_on_task_id: string }>(
          "SELECT depends_on_task_id FROM task_dependencies WHERE task_id=?",
          [r.id as string],
        )
        .map((d) => d.depends_on_task_id);
      return {
        taskId: r.id as string,
        title: r.title as string,
        objective: r.objective as string,
        dependencies: deps,
        allowedPaths: JSON.parse((r.allowed_paths_json as string) ?? "[]"),
        forbiddenPaths: JSON.parse((r.forbidden_paths_json as string) ?? "[]"),
        acceptanceCriterionIds: JSON.parse((r.acceptance_criterion_ids_json as string) ?? "[]"),
        requiredChecks: JSON.parse((r.required_checks_json as string) ?? "[]"),
        estimatedComplexity: r.estimated_complexity as TaskDefinition["estimatedComplexity"],
        status: r.status as TaskStatus,
        attempts: r.attempts as number,
      };
    });
  }

  // ---- agent executions / events ----
  createExecution(input: {
    runId: string;
    taskId: string | null;
    provider: AgentId;
    role: AgentRole;
  }): string {
    const id = newId("exec");
    this.db.run(
      `INSERT INTO agent_executions (id, run_id, task_id, provider, role, status, started_at)
       VALUES (?,?,?,?,?,?,?)`,
      [id, input.runId, input.taskId, input.provider, input.role, "running", nowIso()],
    );
    return id;
  }

  finishExecution(
    id: string,
    status: string,
    opts: { errorCategory?: string | null; protocolValid?: boolean | null } = {},
  ): void {
    this.db.run(
      `UPDATE agent_executions SET status=?, completed_at=?, error_category=?, protocol_valid=? WHERE id=?`,
      [
        status,
        nowIso(),
        opts.errorCategory ?? null,
        opts.protocolValid === undefined ? null : opts.protocolValid ? 1 : 0,
        id,
      ],
    );
  }

  appendEvent(input: {
    executionId: string;
    runId: string;
    type: string;
    message?: string;
    data?: unknown;
  }): string {
    const id = newId("evt");
    this.db.run(
      `INSERT INTO agent_events (id, execution_id, run_id, type, message, data_json, created_at)
       VALUES (?,?,?,?,?,?,?)`,
      [
        id,
        input.executionId,
        input.runId,
        input.type,
        input.message ?? null,
        input.data ? JSON.stringify(input.data) : null,
        nowIso(),
      ],
    );
    return id;
  }

  listEvents(runId: string, limit = 50): AgentEventRecord[] {
    const rows = this.db.all<Record<string, unknown>>(
      "SELECT * FROM agent_events WHERE run_id=? ORDER BY created_at DESC, id DESC LIMIT ?",
      [runId, limit],
    );
    return rows.map((r) => ({
      id: r.id as string,
      executionId: r.execution_id as string,
      runId: r.run_id as string,
      type: r.type as string,
      message: (r.message as string) ?? null,
      data: r.data_json ? JSON.parse(r.data_json as string) : null,
      createdAt: r.created_at as string,
    }));
  }

  /** Size-capped raw payload storage, kept separate from normalized events. */
  storeRawPayload(executionId: string, payload: string, maxBytes = 1_000_000): string {
    const capped = payload.length > maxBytes ? payload.slice(0, maxBytes) : payload;
    const id = newId("art");
    this.db.run(
      "INSERT INTO provider_raw_payloads (id, execution_id, payload, byte_size, created_at) VALUES (?,?,?,?,?)",
      [id, executionId, capped, Buffer.byteLength(capped), nowIso()],
    );
    return id;
  }

  // ---- usage snapshots ----
  recordUsage(u: UsageState): void {
    this.db.run(
      `INSERT INTO provider_usage_snapshots
       (id, provider, status, estimated_remaining_percent, source, confidence, reset_at, warning, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [
        newId("art"),
        u.provider,
        u.status,
        u.estimatedRemainingPercent,
        u.source,
        u.confidence,
        u.resetAt,
        u.warning,
        u.updatedAt,
      ],
    );
  }

  latestUsage(provider: AgentId): UsageState | undefined {
    const r = this.db.get<Record<string, unknown>>(
      "SELECT * FROM provider_usage_snapshots WHERE provider=? ORDER BY updated_at DESC, id DESC LIMIT 1",
      [provider],
    );
    if (!r) return undefined;
    return {
      provider: r.provider as AgentId,
      status: r.status as UsageState["status"],
      estimatedRemainingPercent: (r.estimated_remaining_percent as number) ?? null,
      source: r.source as UsageState["source"],
      confidence: r.confidence as UsageState["confidence"],
      resetAt: (r.reset_at as string) ?? null,
      warning: (r.warning as string) ?? null,
      updatedAt: r.updated_at as string,
    };
  }

  // ---- findings ----
  insertFindings(runId: string, findings: ReviewFinding[]): void {
    this.db.transaction(() => {
      for (const f of findings) {
        this.db.run(
          `INSERT OR REPLACE INTO review_findings
           (id, run_id, task_id, severity, category, file, line_or_symbol, problem, evidence, required_change,
            verification_method, blocking, resolved, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,COALESCE((SELECT resolved FROM review_findings WHERE id=?),0),?)`,
          [
            f.findingId,
            runId,
            f.taskId,
            f.severity,
            f.category,
            f.file,
            f.lineOrSymbol ?? null,
            f.problem,
            f.evidence,
            f.requiredChange,
            f.verificationMethod,
            f.blocking ? 1 : 0,
            f.findingId,
            nowIso(),
          ],
        );
      }
    });
  }

  resolveFinding(findingId: string): void {
    this.db.run("UPDATE review_findings SET resolved=1 WHERE id=?", [findingId]);
  }

  listUnresolvedFindings(runId: string): ReviewFinding[] {
    const rows = this.db.all<Record<string, unknown>>(
      "SELECT * FROM review_findings WHERE run_id=? AND resolved=0",
      [runId],
    );
    return rows.map((r) => ({
      findingId: r.id as string,
      taskId: r.task_id as string,
      severity: r.severity as ReviewFinding["severity"],
      category: r.category as string,
      file: r.file as string,
      lineOrSymbol: (r.line_or_symbol as string) ?? undefined,
      problem: r.problem as string,
      evidence: r.evidence as string,
      requiredChange: r.required_change as string,
      verificationMethod: r.verification_method as string,
      blocking: Boolean(r.blocking),
    }));
  }

  listFindings(runId: string, limit = 100): Array<ReviewFinding & { resolved: boolean }> {
    const rows = this.db.all<Record<string, unknown>>(
      "SELECT * FROM review_findings WHERE run_id=? ORDER BY created_at DESC, id DESC LIMIT ?",
      [runId, limit],
    );
    return rows.map((r) => ({
      findingId: r.id as string,
      taskId: r.task_id as string,
      severity: r.severity as ReviewFinding["severity"],
      category: r.category as string,
      file: r.file as string,
      lineOrSymbol: (r.line_or_symbol as string) ?? undefined,
      problem: r.problem as string,
      evidence: r.evidence as string,
      requiredChange: r.required_change as string,
      verificationMethod: r.verification_method as string,
      blocking: Boolean(r.blocking),
      resolved: Boolean(r.resolved),
    }));
  }

  // ---- verification results ----
  recordVerification(
    runId: string,
    taskId: string | null,
    verifierId: string,
    result: VerificationResult,
    failureSignature: string | null,
  ): void {
    this.db.run(
      `INSERT INTO verification_results
       (id, run_id, task_id, verifier_id, command, exit_code, status, started_at, completed_at, duration_ms,
        stdout_summary, stderr_summary, full_log_path, failure_signature)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        newId("vres"),
        runId,
        taskId,
        verifierId,
        result.command,
        result.exitCode,
        result.status,
        result.startedAt,
        result.completedAt,
        result.durationMs,
        result.stdoutSummary,
        result.stderrSummary,
        result.fullLogPath,
        failureSignature,
      ],
    );
  }

  countRecentFailureSignature(runId: string, signature: string): number {
    return (
      this.db.get<{ c: number }>(
        "SELECT count(*) AS c FROM verification_results WHERE run_id=? AND failure_signature=?",
        [runId, signature],
      )?.c ?? 0
    );
  }

  listVerificationResults(runId: string, limit = 50): VerificationResultRecord[] {
    const rows = this.db.all<Record<string, unknown>>(
      "SELECT * FROM verification_results WHERE run_id=? ORDER BY completed_at DESC, id DESC LIMIT ?",
      [runId, limit],
    );
    return rows.map((r) => ({
      id: r.id as string,
      runId: r.run_id as string,
      taskId: (r.task_id as string) ?? null,
      verifierId: r.verifier_id as string,
      command: r.command as string,
      exitCode: (r.exit_code as number) ?? null,
      status: r.status as string,
      startedAt: r.started_at as string,
      completedAt: r.completed_at as string,
      durationMs: r.duration_ms as number,
      stdoutSummary: r.stdout_summary as string,
      stderrSummary: r.stderr_summary as string,
      fullLogPath: (r.full_log_path as string) ?? null,
      failureSignature: (r.failure_signature as string) ?? null,
    }));
  }

  // ---- role transfers ----
  recordRoleTransfer(runId: string, transfer: RoleTransfer): void {
    this.db.run(
      `INSERT INTO role_transfers (id, run_id, task_id, from_agent, to_agent, reason, checkpoint_ref, payload_json, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [
        transfer.transferId,
        runId,
        transfer.taskId,
        transfer.fromAgent,
        transfer.toAgent,
        transfer.reason,
        transfer.checkpointRef,
        JSON.stringify(transfer),
        nowIso(),
      ],
    );
  }

  listRoleTransfers(runId: string): RoleTransfer[] {
    const rows = this.db.all<{ payload_json: string }>(
      "SELECT payload_json FROM role_transfers WHERE run_id=? ORDER BY created_at, id",
      [runId],
    );
    return rows.map((r) => JSON.parse(r.payload_json) as RoleTransfer);
  }

  // ---- deferred audit items ----
  insertDeferredAudit(runId: string, items: DeferredAuditItem[]): void {
    this.db.transaction(() => {
      for (const item of items) {
        this.db.run(
          `INSERT OR REPLACE INTO deferred_audit_items
           (id, run_id, criterion_id, description, verification_type, reason_deferred, implementation_evidence_json,
            confidence, audit_instructions_json, related_files_json, created_at)
           VALUES ((SELECT id FROM deferred_audit_items WHERE run_id=? AND criterion_id=?),?,?,?,?,?,?,?,?,?,?)`,
          [
            runId,
            item.criterionId,
            runId,
            item.criterionId,
            item.description,
            item.verificationType,
            item.reasonDeferred,
            JSON.stringify(item.implementationEvidence ?? []),
            item.confidence,
            JSON.stringify(item.auditInstructions ?? []),
            JSON.stringify(item.relatedFiles ?? []),
            nowIso(),
          ],
        );
      }
    });
  }

  listDeferredAudit(runId: string): DeferredAuditItem[] {
    const rows = this.db.all<Record<string, unknown>>(
      "SELECT * FROM deferred_audit_items WHERE run_id=?",
      [runId],
    );
    return rows.map((r) => ({
      criterionId: r.criterion_id as string,
      description: r.description as string,
      verificationType: r.verification_type as DeferredAuditItem["verificationType"],
      reasonDeferred: r.reason_deferred as string,
      implementationEvidence: JSON.parse((r.implementation_evidence_json as string) ?? "[]"),
      confidence: r.confidence as DeferredAuditItem["confidence"],
      auditInstructions: JSON.parse((r.audit_instructions_json as string) ?? "[]"),
      relatedFiles: JSON.parse((r.related_files_json as string) ?? "[]"),
    }));
  }

  // ---- git checkpoints ----
  recordCheckpoint(input: {
    runId: string;
    kind: string;
    ref: string;
    branch?: string | null;
    note?: string | null;
  }): string {
    const id = newId("ckpt");
    this.db.run(
      "INSERT INTO git_checkpoints (id, run_id, kind, ref, branch, note, created_at) VALUES (?,?,?,?,?,?,?)",
      [id, input.runId, input.kind, input.ref, input.branch ?? null, input.note ?? null, nowIso()],
    );
    return id;
  }

  // ---- decisions (audit trail: review independence, fallbacks, etc.) ----
  recordDecision(runId: string, summary: string, rationale?: string | null): string {
    const id = newId("dec");
    this.db.run("INSERT INTO decisions (id, run_id, summary, rationale, created_at) VALUES (?,?,?,?,?)", [
      id,
      runId,
      summary,
      rationale ?? null,
      nowIso(),
    ]);
    return id;
  }

  listDecisions(runId: string): Array<{ id: string; summary: string; rationale: string | null; createdAt: string }> {
    const rows = this.db.all<Record<string, unknown>>(
      "SELECT * FROM decisions WHERE run_id=? ORDER BY created_at, id",
      [runId],
    );
    return rows.map((r) => ({
      id: r.id as string,
      summary: r.summary as string,
      rationale: (r.rationale as string) ?? null,
      createdAt: r.created_at as string,
    }));
  }

  // ---- permission requests ----
  recordPermission(input: {
    runId: string;
    operation: string;
    classification: string;
    decision: string;
    detail?: string | null;
  }): void {
    this.db.run(
      "INSERT INTO permissions_requests (id, run_id, operation, classification, decision, detail, created_at) VALUES (?,?,?,?,?,?,?)",
      [
        newId("perm"),
        input.runId,
        input.operation,
        input.classification,
        input.decision,
        input.detail ?? null,
        nowIso(),
      ],
    );
  }

  // ---- daemon runtime ----
  recordDaemonInstance(input: {
    id: string;
    pid: number;
    host: string;
    port: number;
    tokenHash: string;
    status: string;
  }): void {
    const ts = nowIso();
    this.db.run(
      `INSERT OR REPLACE INTO daemon_instances
       (id, pid, host, port, token_hash, started_at, heartbeat_at, status)
       VALUES (?, ?, ?, ?, ?, COALESCE((SELECT started_at FROM daemon_instances WHERE id=?), ?), ?, ?)`,
      [input.id, input.pid, input.host, input.port, input.tokenHash, input.id, ts, ts, input.status],
    );
  }

  updateDaemonHeartbeat(daemonId: string, status = "running"): void {
    this.db.run("UPDATE daemon_instances SET heartbeat_at=?, status=? WHERE id=?", [
      nowIso(),
      status,
      daemonId,
    ]);
  }

  acquireRepositoryLock(input: {
    repoPath: string;
    runId: string;
    daemonId: string;
    pid: number;
    staleAfterMs: number;
  }): { acquired: boolean; existing?: RepositoryLockRecord; staleRecovered: boolean } {
    const existing = this.getRepositoryLock(input.repoPath);
    const now = Date.now();
    if (existing) {
      const stale = now - Date.parse(existing.heartbeatAt) > existing.staleAfterMs;
      if (!stale && existing.daemonId !== input.daemonId) {
        return { acquired: false, existing, staleRecovered: false };
      }
      if (stale) {
        this.db.run("DELETE FROM repository_locks WHERE repo_path=?", [input.repoPath]);
      } else if (existing.daemonId === input.daemonId && existing.runId === input.runId) {
        this.db.run("UPDATE repository_locks SET run_id=?, heartbeat_at=?, pid=? WHERE repo_path=?", [
          input.runId,
          nowIso(),
          input.pid,
          input.repoPath,
        ]);
        return { acquired: true, existing: this.getRepositoryLock(input.repoPath), staleRecovered: false };
      } else if (existing.daemonId === input.daemonId) {
        return { acquired: false, existing, staleRecovered: false };
      }
    }
    this.db.run(
      `INSERT INTO repository_locks
       (id, repo_path, run_id, daemon_id, pid, heartbeat_at, stale_after_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        newId("lock"),
        input.repoPath,
        input.runId,
        input.daemonId,
        input.pid,
        nowIso(),
        input.staleAfterMs,
        nowIso(),
      ],
    );
    return { acquired: true, existing: this.getRepositoryLock(input.repoPath), staleRecovered: Boolean(existing) };
  }

  getRepositoryLock(repoPath: string): RepositoryLockRecord | undefined {
    const r = this.db.get<Record<string, unknown>>("SELECT * FROM repository_locks WHERE repo_path=?", [repoPath]);
    return r ? this.mapRepositoryLock(r) : undefined;
  }

  listRepositoryLocks(): RepositoryLockRecord[] {
    return this.db
      .all<Record<string, unknown>>("SELECT * FROM repository_locks ORDER BY created_at")
      .map((r) => this.mapRepositoryLock(r));
  }

  heartbeatRepositoryLock(repoPath: string, daemonId: string): void {
    this.db.run("UPDATE repository_locks SET heartbeat_at=? WHERE repo_path=? AND daemon_id=?", [
      nowIso(),
      repoPath,
      daemonId,
    ]);
  }

  releaseRepositoryLock(repoPath: string, daemonId: string): void {
    this.db.run("DELETE FROM repository_locks WHERE repo_path=? AND daemon_id=?", [repoPath, daemonId]);
  }

  private mapRepositoryLock(r: Record<string, unknown>): RepositoryLockRecord {
    return {
      id: r.id as string,
      repoPath: r.repo_path as string,
      runId: r.run_id as string,
      daemonId: r.daemon_id as string,
      pid: r.pid as number,
      heartbeatAt: r.heartbeat_at as string,
      staleAfterMs: r.stale_after_ms as number,
      createdAt: r.created_at as string,
    };
  }

  upsertRunLease(runId: string, daemonId: string, status: string): void {
    const ts = nowIso();
    this.db.run(
      `INSERT INTO run_leases (run_id, daemon_id, status, heartbeat_at, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET daemon_id=excluded.daemon_id, status=excluded.status, heartbeat_at=excluded.heartbeat_at`,
      [runId, daemonId, status, ts, ts],
    );
  }

  completeRunLease(runId: string, status: string): void {
    this.db.run("UPDATE run_leases SET status=?, heartbeat_at=? WHERE run_id=?", [
      status,
      nowIso(),
      runId,
    ]);
  }

  createRunOperation(input: {
    runId: string;
    operationType: string;
    status: RunOperationRecord["status"];
    detail?: string | null;
  }): string {
    const id = newId("op");
    this.db.run(
      `INSERT INTO run_operations (id, run_id, operation_type, status, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, input.runId, input.operationType, input.status, input.detail ?? null, nowIso()],
    );
    return id;
  }

  markRunOperationStarted(id: string, detail?: string | null): void {
    this.db.run("UPDATE run_operations SET status='started_unknown', started_at=?, detail=COALESCE(?, detail) WHERE id=?", [
      nowIso(),
      detail ?? null,
      id,
    ]);
  }

  markRunOperationCompleted(id: string, detail?: string | null): void {
    this.db.run("UPDATE run_operations SET status='completed', completed_at=?, detail=COALESCE(?, detail) WHERE id=?", [
      nowIso(),
      detail ?? null,
      id,
    ]);
  }

  listRunOperations(runId: string): RunOperationRecord[] {
    return this.db
      .all<Record<string, unknown>>("SELECT * FROM run_operations WHERE run_id=? ORDER BY created_at, id", [
        runId,
      ])
      .map((r) => ({
        id: r.id as string,
        runId: r.run_id as string,
        operationType: r.operation_type as string,
        status: r.status as RunOperationRecord["status"],
        startedAt: (r.started_at as string) ?? null,
        completedAt: (r.completed_at as string) ?? null,
        detail: (r.detail as string) ?? null,
        createdAt: r.created_at as string,
      }));
  }
}
