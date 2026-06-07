import type { Db } from "./db.js";
import { nowIso } from "@agent-relay/shared";

export interface Migration {
  id: number;
  name: string;
  up: string;
}

/**
 * Initial schema (spec §19). All timestamps are ISO-8601 UTC text. Provider raw
 * payloads live in a dedicated, size-capped table separate from normalized events.
 */
export const MIGRATIONS: Migration[] = [
  {
    id: 1,
    name: "initial_schema",
    up: `
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      repo_path TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE runs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      goal TEXT NOT NULL,
      state TEXT NOT NULL,
      active_agent TEXT,
      active_role TEXT,
      current_task_id TEXT,
      branch TEXT,
      config_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE run_state_transitions (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      prior_state TEXT,
      next_state TEXT NOT NULL,
      reason TEXT NOT NULL,
      active_agent TEXT,
      active_role TEXT,
      task_id TEXT,
      checkpoint_ref TEXT,
      event_ids TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE acceptance_criteria (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      description TEXT NOT NULL,
      verification_type TEXT NOT NULL,
      suggested_checks_json TEXT NOT NULL,
      verified INTEGER NOT NULL DEFAULT 0,
      deferred INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      title TEXT NOT NULL,
      objective TEXT NOT NULL,
      allowed_paths_json TEXT NOT NULL,
      forbidden_paths_json TEXT NOT NULL,
      acceptance_criterion_ids_json TEXT NOT NULL,
      required_checks_json TEXT NOT NULL,
      estimated_complexity TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE task_dependencies (
      task_id TEXT NOT NULL REFERENCES tasks(id),
      depends_on_task_id TEXT NOT NULL REFERENCES tasks(id),
      PRIMARY KEY (task_id, depends_on_task_id)
    );

    CREATE TABLE agent_executions (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      task_id TEXT,
      provider TEXT NOT NULL,
      role TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      error_category TEXT,
      protocol_valid INTEGER
    );

    CREATE TABLE agent_events (
      id TEXT PRIMARY KEY,
      execution_id TEXT NOT NULL REFERENCES agent_executions(id),
      run_id TEXT NOT NULL,
      type TEXT NOT NULL,
      message TEXT,
      data_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE provider_raw_payloads (
      id TEXT PRIMARY KEY,
      execution_id TEXT NOT NULL REFERENCES agent_executions(id),
      payload TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE provider_health (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      authenticated INTEGER NOT NULL,
      version TEXT,
      detail TEXT NOT NULL,
      checked_at TEXT NOT NULL
    );

    CREATE TABLE provider_usage_snapshots (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      estimated_remaining_percent REAL,
      source TEXT NOT NULL,
      confidence TEXT NOT NULL,
      reset_at TEXT,
      warning TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE role_assignments (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      task_id TEXT,
      provider TEXT NOT NULL,
      role TEXT NOT NULL,
      score REAL,
      reason TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE role_transfers (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      task_id TEXT NOT NULL,
      from_agent TEXT NOT NULL,
      to_agent TEXT NOT NULL,
      reason TEXT NOT NULL,
      checkpoint_ref TEXT,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE verification_commands (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      verifier_id TEXT NOT NULL,
      command TEXT NOT NULL,
      args_json TEXT NOT NULL,
      required INTEGER NOT NULL,
      timeout_seconds INTEGER NOT NULL
    );

    CREATE TABLE verification_results (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      task_id TEXT,
      verifier_id TEXT NOT NULL,
      command TEXT NOT NULL,
      exit_code INTEGER,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      stdout_summary TEXT NOT NULL,
      stderr_summary TEXT NOT NULL,
      full_log_path TEXT,
      failure_signature TEXT
    );

    CREATE TABLE review_findings (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      task_id TEXT NOT NULL,
      severity TEXT NOT NULL,
      category TEXT NOT NULL,
      file TEXT NOT NULL,
      line_or_symbol TEXT,
      problem TEXT NOT NULL,
      evidence TEXT NOT NULL,
      required_change TEXT NOT NULL,
      verification_method TEXT NOT NULL,
      blocking INTEGER NOT NULL,
      resolved INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE deferred_audit_items (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      criterion_id TEXT NOT NULL,
      description TEXT NOT NULL,
      verification_type TEXT NOT NULL,
      reason_deferred TEXT NOT NULL,
      implementation_evidence_json TEXT NOT NULL,
      confidence TEXT NOT NULL,
      audit_instructions_json TEXT NOT NULL,
      related_files_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE permissions_requests (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      operation TEXT NOT NULL,
      classification TEXT NOT NULL,
      decision TEXT NOT NULL,
      detail TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE git_checkpoints (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      kind TEXT NOT NULL,
      ref TEXT NOT NULL,
      branch TEXT,
      note TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE decisions (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      summary TEXT NOT NULL,
      rationale TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE artifacts (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      kind TEXT NOT NULL,
      path TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX idx_transitions_run ON run_state_transitions(run_id);
    CREATE INDEX idx_tasks_run ON tasks(run_id);
    CREATE INDEX idx_events_exec ON agent_events(execution_id);
    CREATE INDEX idx_findings_run ON review_findings(run_id);
    CREATE INDEX idx_vresults_run ON verification_results(run_id);
    CREATE INDEX idx_usage_provider ON provider_usage_snapshots(provider, updated_at);
    `,
  },
  {
    id: 2,
    name: "daemon_runtime",
    up: `
    CREATE TABLE daemon_instances (
      id TEXT PRIMARY KEY,
      pid INTEGER NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL,
      token_hash TEXT NOT NULL,
      started_at TEXT NOT NULL,
      heartbeat_at TEXT NOT NULL,
      status TEXT NOT NULL
    );

    CREATE TABLE repository_locks (
      id TEXT PRIMARY KEY,
      repo_path TEXT NOT NULL UNIQUE,
      run_id TEXT NOT NULL,
      daemon_id TEXT NOT NULL,
      pid INTEGER NOT NULL,
      heartbeat_at TEXT NOT NULL,
      stale_after_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE run_leases (
      run_id TEXT PRIMARY KEY,
      daemon_id TEXT NOT NULL,
      status TEXT NOT NULL,
      heartbeat_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE run_operations (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      operation_type TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      detail TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX idx_repo_locks_repo ON repository_locks(repo_path);
    CREATE INDEX idx_run_operations_run ON run_operations(run_id);
    `,
  },
];

export function runMigrations(db: Db): { applied: number[]; current: number } {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  );`);

  const appliedRows = db.all<{ id: number }>("SELECT id FROM schema_migrations ORDER BY id");
  const appliedSet = new Set(appliedRows.map((r) => r.id));
  const applied: number[] = [];

  for (const m of MIGRATIONS.sort((a, b) => a.id - b.id)) {
    if (appliedSet.has(m.id)) continue;
    db.transaction(() => {
      db.exec(m.up);
      db.run("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)", [
        m.id,
        m.name,
        nowIso(),
      ]);
    });
    applied.push(m.id);
  }

  const current = db.get<{ id: number }>("SELECT MAX(id) AS id FROM schema_migrations")?.id ?? 0;
  return { applied, current };
}

export function migrationStatus(db: Db): { current: number; latest: number; pending: number[] } {
  const has = db.get<{ c: number }>(
    "SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name='schema_migrations'",
  );
  const latest = Math.max(...MIGRATIONS.map((m) => m.id));
  if (!has || has.c === 0) {
    return { current: 0, latest, pending: MIGRATIONS.map((m) => m.id) };
  }
  const appliedRows = db.all<{ id: number }>("SELECT id FROM schema_migrations");
  const appliedSet = new Set(appliedRows.map((r) => r.id));
  const pending = MIGRATIONS.filter((m) => !appliedSet.has(m.id)).map((m) => m.id);
  const current = appliedRows.length ? Math.max(...appliedRows.map((r) => r.id)) : 0;
  return { current, latest, pending };
}
