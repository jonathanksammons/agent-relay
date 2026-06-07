import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import YAML from "yaml";
import { Store } from "@agent-relay/persistence";
import { GitManager } from "@agent-relay/git-manager";
import { UsageManager } from "@agent-relay/usage-manager";
import { Orchestrator, RunController, defaultConfig, isTerminal, parseConfig } from "@agent-relay/core";
import { createClaudeProvider } from "@agent-relay/provider-claude";
import { createCodexProvider } from "@agent-relay/provider-codex";
import type { AgentId, AgentProvider, RunState } from "@agent-relay/protocol";
import { createLogger, newId, nowIso, redactString, type Logger } from "@agent-relay/shared";
import {
  DAEMON_VERSION,
  generateToken,
  hashToken,
  isProcessAlive,
  logPath,
  readRuntimeInfo,
  removeRuntimeInfo,
  writeRuntimeInfo,
  type DaemonRuntimeInfo,
} from "./runtime.js";

export interface DaemonServerOptions {
  repoPath: string;
  host?: string;
  port?: number;
  token?: string;
  daemonId?: string;
  providers?: Map<AgentId, AgentProvider>;
  logger?: Logger;
  staleLockMs?: number;
}

export interface DaemonHandle {
  server: Server;
  info: DaemonRuntimeInfo;
  shutdown: () => Promise<void>;
}

interface ActiveRun {
  repoPath: string;
  runId: string;
  controller: AbortController;
  promise: Promise<void>;
}

const activeRuns = new Map<string, ActiveRun>();
const activeDaemonRepos = new Set<string>();

function dbPath(repoPath: string): string {
  return join(repoPath, ".agent-relay", "state.sqlite");
}

function configPath(repoPath: string): string {
  return join(repoPath, ".agent-relay", "config.yaml");
}

async function ensureConfig(repoPath: string) {
  await mkdir(join(repoPath, ".agent-relay", "reports"), { recursive: true });
  if (!existsSync(configPath(repoPath))) {
    await writeFile(configPath(repoPath), YAML.stringify(defaultConfig()), "utf8");
  }
  return parseConfig(YAML.parse(await readFile(configPath(repoPath), "utf8")));
}

function providerEnv(repoPath: string): NodeJS.ProcessEnv {
  let cacheMinutes: number | undefined;
  try {
    if (existsSync(configPath(repoPath))) {
      cacheMinutes = parseConfig(YAML.parse(readFileSync(configPath(repoPath), "utf8"))).usage.providerProbeCacheMinutes;
    }
  } catch {
    cacheMinutes = undefined;
  }
  return {
    ...process.env,
    AGENT_RELAY_PROVIDER_CACHE_PATH:
      process.env.AGENT_RELAY_PROVIDER_CACHE_PATH ?? join(repoPath, ".agent-relay", "provider-readiness-cache.json"),
    ...(cacheMinutes ? { AGENT_RELAY_PROVIDER_PROBE_CACHE_MINUTES: String(cacheMinutes) } : {}),
  };
}

function defaultProviders(repoPath: string): Map<AgentId, AgentProvider> {
  const env = providerEnv(repoPath);
  const m = new Map<AgentId, AgentProvider>();
  m.set("claude", createClaudeProvider(undefined, env));
  m.set("codex", createCodexProvider(undefined, env));
  return m;
}

function validateHost(host: string): void {
  if (host !== "127.0.0.1" && host !== "localhost") {
    throw new Error("daemon refuses non-local bind by default");
  }
}

function validateRepoPath(input: string): string {
  const repoPath = resolve(input);
  if (!existsSync(repoPath) || !statSync(repoPath).isDirectory()) {
    throw new Error("repository path does not exist or is not a directory");
  }
  return repoPath;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += b.length;
    if (size > 1_000_000) throw new Error("request body too large");
    chunks.push(b);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function authorized(req: IncomingMessage, token: string): boolean {
  return req.headers["x-agent-relay-token"] === token;
}

function latestRun(store: Store, runId?: string | null) {
  return runId ? store.getRun(runId) : store.listRuns(1)[0];
}

function resumeTarget(store: Store, runId: string, fallback: RunState): RunState {
  const t = [...store.listTransitions(runId)].reverse().find((row) => row.nextState === "PAUSED");
  return t?.priorState ?? fallback;
}

async function snapshot(store: Store, repoPath: string, runId?: string | null) {
  const runs = store.listRuns(50);
  const selectedRun = latestRun(store, runId);
  if (!selectedRun) {
    return { repoPath, runs, selectedRun: null, criteria: [], tasks: [], transitions: [], roleTransfers: [], verificationResults: [], findings: [], deferredAuditItems: [], events: [], usage: [], operations: [], locks: store.listRepositoryLocks(), reports: { final: null, deferred: null } };
  }
  const finalPath = join(repoPath, ".agent-relay", "reports", "final-report.md");
  const deferredPath = join(repoPath, ".agent-relay", "reports", "deferred-audit.md");
  return {
    repoPath,
    runs,
    selectedRun,
    criteria: store.listCriteria(selectedRun.id),
    tasks: store.listTasks(selectedRun.id),
    transitions: store.listTransitions(selectedRun.id),
    roleTransfers: store.listRoleTransfers(selectedRun.id),
    verificationResults: store.listVerificationResults(selectedRun.id, 50),
    findings: store.listFindings(selectedRun.id, 50),
    deferredAuditItems: store.listDeferredAudit(selectedRun.id),
    events: store.listEvents(selectedRun.id, 50),
    usage: (["claude", "codex"] as const).map((p) => store.latestUsage(p)).filter(Boolean),
    operations: store.listRunOperations(selectedRun.id),
    locks: store.listRepositoryLocks(),
    reports: {
      final: existsSync(finalPath) ? await readFile(finalPath, "utf8") : null,
      deferred: existsSync(deferredPath) ? await readFile(deferredPath, "utf8") : null,
    },
  };
}

export async function createDaemonServer(options: DaemonServerOptions): Promise<DaemonHandle> {
  const repoPath = validateRepoPath(options.repoPath);
  const host = options.host ?? "127.0.0.1";
  validateHost(host);
  const port = options.port ?? 4318;
  const token = options.token ?? generateToken();
  const daemonId = options.daemonId ?? newId("daemon");
  const providers = options.providers ?? defaultProviders(repoPath);
  const log = options.logger ?? createLogger({ level: "info" });
  const staleLockMs = options.staleLockMs ?? 30_000;
  const runtime: DaemonRuntimeInfo = {
    daemonId,
    pid: process.pid,
    host,
    port,
    token,
    startedAt: nowIso(),
    repoPath,
    logPath: logPath(repoPath),
  };

  const existing = await readRuntimeInfo(repoPath);
  if (activeDaemonRepos.has(repoPath)) {
    throw new Error("daemon already running for repository");
  }
  if (existing && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
    throw new Error(`daemon already running for repository (pid ${existing.pid})`);
  }
  activeDaemonRepos.add(repoPath);

  await mkdir(join(repoPath, ".agent-relay", "daemon"), { recursive: true });
  const store = Store.open(dbPath(repoPath));
  store.recordDaemonInstance({
    id: daemonId,
    pid: process.pid,
    host,
    port,
    tokenHash: hashToken(token),
    status: "running",
  });
  await writeRuntimeInfo(runtime);

  const heartbeat = setInterval(() => {
    try {
      store.updateDaemonHeartbeat(daemonId);
      for (const run of activeRuns.values()) {
        if (run.repoPath === repoPath) {
          store.heartbeatRepositoryLock(repoPath, daemonId);
          store.upsertRunLease(run.runId, daemonId, "running");
        }
      }
    } catch (e) {
      log.warn("daemon_heartbeat_failed", { message: e instanceof Error ? e.message : String(e) });
    }
  }, 1000);

  const runOwned = async (runId: string): Promise<void> => {
    const run = store.getRun(runId);
    if (!run) return;
    const cfg = parseConfig(run.config);
    const usage = new UsageManager(cfg.usage.thresholds as never);
    usage.setManualMode("claude", cfg.usage.claude.mode);
    usage.setManualMode("codex", cfg.usage.codex.mode);
    const controller = new AbortController();
    const opId = store.createRunOperation({ runId, operationType: "orchestrate", status: "never_started" });
    const orch = new Orchestrator({
      store,
      providers,
      usage,
      git: new GitManager(repoPath),
      config: cfg,
      repoPath,
      logger: log,
      signal: controller.signal,
      cooldownPath: join(repoPath, ".agent-relay", "provider-cooldowns.json"),
    });
    const promise = (async () => {
      try {
        store.markRunOperationStarted(opId, "provider invocation may be in progress");
        await orch.run(runId);
        store.markRunOperationCompleted(opId, store.getRun(runId)?.state ?? "unknown");
      } finally {
        activeRuns.delete(runId);
        store.completeRunLease(runId, store.getRun(runId)?.state ?? "unknown");
        store.releaseRepositoryLock(repoPath, daemonId);
      }
    })();
    activeRuns.set(runId, { repoPath, runId, controller, promise });
    await promise;
  };

  const startRun = async (body: unknown) => {
    const b = body as { repoPath?: string; goal?: string };
    const requestedRepo = validateRepoPath(b.repoPath ?? repoPath);
    if (requestedRepo !== repoPath) throw new Error("this daemon only owns its configured repository");
    const goal = (b.goal ?? "").trim();
    if (!goal) throw new Error("goal is required");
    const git = new GitManager(repoPath);
    if (!(await git.isRepository())) throw new Error("target is not a Git repository");
    const cfg = await ensureConfig(repoPath);
    const projectId = store.upsertProject(repoPath, repoPath.split(/[\\/]/).pop() ?? "project");
    const run = store.createRun({ projectId, goal, config: cfg });
    const lock = store.acquireRepositoryLock({
      repoPath,
      runId: run.id,
      daemonId,
      pid: process.pid,
      staleAfterMs: staleLockMs,
    });
    if (!lock.acquired) throw new Error(`repository is locked by run ${lock.existing?.runId}`);
    store.upsertRunLease(run.id, daemonId, "running");
    void runOwned(run.id).catch((e) => {
      const current = store.getRun(run.id);
      if (current && !isTerminal(current.state)) {
        new RunController(store).transition(run.id, "FAILED", {
          reason: `daemon run failed: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
    });
    return { ok: true, runId: run.id, staleLockRecovered: lock.staleRecovered };
  };

  const recoverRuns = async () => {
    for (const run of store.listResumableRuns()) {
      if (activeRuns.has(run.id) || run.state === "PAUSED" || run.state === "BLOCKED") continue;
      const lock = store.acquireRepositoryLock({ repoPath, runId: run.id, daemonId, pid: process.pid, staleAfterMs: staleLockMs });
      if (!lock.acquired) continue;
      store.createRunOperation({
        runId: run.id,
        operationType: "restart_reconcile",
        status: "reconciled",
        detail: "daemon restart recovered resumable run; no completed operation replayed",
      });
      void runOwned(run.id).catch((e) => log.error("daemon_recovery_failed", { runId: run.id, message: String(e) }));
    }
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? host}`);
      if (req.method !== "GET" && !authorized(req, token)) {
        return send(res, 401, { ok: false, error: "unauthenticated" });
      }
      if (req.method === "GET" && url.pathname === "/v1/health") {
        return send(res, 200, { ok: true, daemonId, status: "healthy", startedAt: runtime.startedAt });
      }
      if (req.method === "GET" && url.pathname === "/v1/version") {
        return send(res, 200, { ok: true, version: DAEMON_VERSION });
      }
      if (req.method === "POST" && url.pathname === "/v1/runs") {
        return send(res, 200, await startRun(await readJson(req)));
      }
      if (req.method === "GET" && url.pathname === "/v1/runs") {
        return send(res, 200, { ok: true, ...(await snapshot(store, repoPath, url.searchParams.get("run"))) });
      }
      const runControl = url.pathname.match(/^\/v1\/runs\/([^/]+)\/(pause|resume|cancel)$/);
      if (req.method === "POST" && runControl) {
        const [, runId, action] = runControl;
        const run = store.getRun(runId!);
        if (!run) return send(res, 404, { ok: false, error: "run not found" });
        const rc = new RunController(store);
        if (action === "pause" && !isTerminal(run.state) && run.state !== "PAUSED") {
          const active = activeRuns.get(run.id);
          if (active) active.controller.abort("pause");
          else rc.transition(run.id, "PAUSED", { reason: "paused through daemon", activeAgent: run.activeAgent, activeRole: run.activeRole, taskId: run.currentTaskId });
        } else if (action === "cancel" && !isTerminal(run.state)) {
          const active = activeRuns.get(run.id);
          if (active) active.controller.abort("cancel");
          else rc.transition(run.id, "CANCELLED", { reason: "cancelled through daemon", activeAgent: run.activeAgent, activeRole: run.activeRole, taskId: run.currentTaskId });
          store.releaseRepositoryLock(repoPath, daemonId);
        } else if (action === "resume" && run.state === "PAUSED") {
          rc.transition(run.id, resumeTarget(store, run.id, run.currentTaskId ? "IMPLEMENTING" : "CREATED"), {
            reason: "resumed through daemon",
            activeAgent: run.activeAgent,
            activeRole: run.activeRole,
            taskId: run.currentTaskId,
          });
          const lock = store.acquireRepositoryLock({ repoPath, runId: run.id, daemonId, pid: process.pid, staleAfterMs: staleLockMs });
          if (!lock.acquired) return send(res, 409, { ok: false, error: `repository is locked by run ${lock.existing?.runId}` });
          void runOwned(run.id).catch((e) => log.error("daemon_resume_failed", { runId: run.id, message: String(e) }));
        }
        return send(res, 200, { ok: true, runId: run.id, state: store.getRun(run.id)?.state });
      }
      if (req.method === "GET" && url.pathname === "/v1/events") {
        const runId = url.searchParams.get("run");
        return send(res, 200, { ok: true, events: runId ? store.listEvents(runId, 100) : [] });
      }
      if (req.method === "GET" && url.pathname === "/v1/providers") {
        const out = [];
        for (const [id, provider] of providers) out.push({ id, health: await provider.healthCheck(), usage: await provider.getUsageState() });
        return send(res, 200, { ok: true, providers: out });
      }
      if (req.method === "POST" && url.pathname === "/v1/providers/usage-override") {
        const b = (await readJson(req)) as { provider?: "claude" | "codex"; mode?: string };
        if (!b.provider || !["auto", "healthy", "constrained", "reserve", "unavailable"].includes(b.mode ?? "")) {
          return send(res, 400, { ok: false, error: "provider and valid mode are required" });
        }
        const cfg = await ensureConfig(repoPath);
        cfg.usage[b.provider].mode = b.mode as never;
        await writeFile(configPath(repoPath), YAML.stringify(cfg), "utf8");
        return send(res, 200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/v1/shutdown") {
        send(res, 200, { ok: true });
        setTimeout(() => void shutdown(), 10);
        return;
      }
      return send(res, 404, { ok: false, error: "not found" });
    } catch (e) {
      const message = redactString(e instanceof Error ? e.message : String(e));
      return send(res, 400, { ok: false, error: message });
    }
  });

  const shutdown = async (): Promise<void> => {
    clearInterval(heartbeat);
    for (const run of activeRuns.values()) run.controller.abort();
    await Promise.allSettled([...activeRuns.values()].map((r) => r.promise));
    store.updateDaemonHeartbeat(daemonId, "stopped");
    store.releaseRepositoryLock(repoPath, daemonId);
    await removeRuntimeInfo(repoPath);
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    store.close();
    activeDaemonRepos.delete(repoPath);
  };

  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolveListen();
    });
  });
  const address = server.address();
  if (address && typeof address === "object") {
    runtime.port = address.port;
    store.recordDaemonInstance({
      id: daemonId,
      pid: process.pid,
      host,
      port: runtime.port,
      tokenHash: hashToken(token),
      status: "running",
    });
    await writeRuntimeInfo(runtime);
  }
  await recoverRuns();
  log.info("daemon_started", { daemonId, host, port: runtime.port, repoPath });
  return { server, info: runtime, shutdown };
}
