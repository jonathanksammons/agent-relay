import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import YAML from "yaml";
import { Store, type RunRecord } from "@agent-relay/persistence";
import { GitManager } from "@agent-relay/git-manager";
import { Orchestrator, RunController, canTransition, defaultConfig, isTerminal, parseConfig } from "@agent-relay/core";
import { UsageManager } from "@agent-relay/usage-manager";
import { createClaudeProvider } from "@agent-relay/provider-claude";
import { createCodexProvider } from "@agent-relay/provider-codex";
import { createLogger } from "@agent-relay/shared";
import type { AgentId, AgentProvider, RunState } from "@agent-relay/protocol";

export interface DashboardOptions {
  repoPath?: string;
  host?: string;
  port?: number;
}

export interface DashboardHandle {
  server: Server;
  url: string;
}

type ProviderMode = "auto" | "healthy" | "constrained" | "reserve" | "unavailable";

function dbPath(repoPath: string): string {
  return join(repoPath, ".agent-relay", "state.sqlite");
}

function configPath(repoPath: string): string {
  return join(repoPath, ".agent-relay", "config.yaml");
}

function providers(): Map<AgentId, AgentProvider> {
  const m = new Map<AgentId, AgentProvider>();
  m.set("claude", createClaudeProvider());
  m.set("codex", createCodexProvider());
  return m;
}

async function readConfig(repoPath: string) {
  if (!existsSync(configPath(repoPath))) return defaultConfig();
  const text = await readFile(configPath(repoPath), "utf8");
  return parseConfig(YAML.parse(text));
}

async function writeConfig(repoPath: string, cfg: unknown): Promise<void> {
  await mkdir(join(repoPath, ".agent-relay"), { recursive: true });
  await writeFile(configPath(repoPath), YAML.stringify(cfg), "utf8");
}

async function ensureConfig(repoPath: string) {
  const cfg = await readConfig(repoPath);
  if (!existsSync(configPath(repoPath))) await writeConfig(repoPath, cfg);
  return cfg;
}

function latestRun(store: Store, runId?: string | null): RunRecord | undefined {
  if (runId) return store.getRun(runId);
  return store.listRuns(1)[0];
}

function resumeTarget(store: Store, run: RunRecord): RunState {
  const pauseTransition = [...store.listTransitions(run.id)].reverse().find((t) => t.nextState === "PAUSED");
  if (pauseTransition?.priorState && canTransition("PAUSED", pauseTransition.priorState)) {
    return pauseTransition.priorState;
  }
  return run.currentTaskId ? "IMPLEMENTING" : "CREATED";
}

async function launchRun(repoPath: string, store: Store, runId: string): Promise<void> {
  const cfg = await ensureConfig(repoPath);
  const usage = new UsageManager(cfg.usage.thresholds as never);
  usage.setManualMode("claude", cfg.usage.claude.mode);
  usage.setManualMode("codex", cfg.usage.codex.mode);
  const orch = new Orchestrator({
    store,
    providers: providers(),
    usage,
    git: new GitManager(repoPath),
    config: cfg,
    repoPath,
    logger: createLogger({ level: "info" }),
  });
  await orch.run(runId);
}

function noStoreSnapshot(repoPath: string) {
  return {
    repoPath,
    hasDatabase: false,
    runs: [],
    selectedRun: null,
    criteria: [],
    tasks: [],
    transitions: [],
    roleTransfers: [],
    verificationResults: [],
    findings: [],
    deferredAuditItems: [],
    events: [],
    usage: [],
    reports: { final: null, deferred: null },
  };
}

export async function createDashboardSnapshot(input: {
  repoPath: string;
  runId?: string | null;
}) {
  const repoPath = resolve(input.repoPath);
  if (!existsSync(dbPath(repoPath))) return noStoreSnapshot(repoPath);

  const store = Store.open(dbPath(repoPath));
  try {
    const runs = store.listRuns(25);
    const selectedRun = latestRun(store, input.runId);
    if (!selectedRun) return { ...noStoreSnapshot(repoPath), hasDatabase: true };
    const reportDir = join(repoPath, ".agent-relay", "reports");
    const finalPath = join(reportDir, "final-report.md");
    const deferredPath = join(reportDir, "deferred-audit.md");
    return {
      repoPath,
      hasDatabase: true,
      runs,
      selectedRun,
      criteria: store.listCriteria(selectedRun.id),
      tasks: store.listTasks(selectedRun.id),
      transitions: store.listTransitions(selectedRun.id),
      roleTransfers: store.listRoleTransfers(selectedRun.id),
      verificationResults: store.listVerificationResults(selectedRun.id, 40),
      findings: store.listFindings(selectedRun.id, 40),
      deferredAuditItems: store.listDeferredAudit(selectedRun.id),
      events: store.listEvents(selectedRun.id, 40),
      usage: (["claude", "codex"] as const).map((id) => store.latestUsage(id)).filter(Boolean),
      reports: {
        final: existsSync(finalPath) ? await readFile(finalPath, "utf8") : null,
        deferred: existsSync(deferredPath) ? await readFile(deferredPath, "utf8") : null,
      },
    };
  } finally {
    store.close();
  }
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
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "content-type": typeof body === "string" ? "text/html; charset=utf-8" : "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(text);
}

function sendError(res: ServerResponse, error: unknown, status = 400): void {
  send(res, status, { ok: false, error: error instanceof Error ? error.message : String(error) });
}

async function handleStart(body: unknown): Promise<{ ok: true; runId: string }> {
  const b = body as { repoPath?: string; goal?: string };
  const repoPath = resolve(b.repoPath ?? "");
  const goal = (b.goal ?? "").trim();
  if (!repoPath || !goal) throw new Error("repoPath and goal are required");
  const git = new GitManager(repoPath);
  if (!(await git.isRepository())) throw new Error("target is not a Git repository");
  const cfg = await ensureConfig(repoPath);
  const store = Store.open(dbPath(repoPath));
  try {
    const projectId = store.upsertProject(repoPath, repoPath.split(/[\\/]/).pop() ?? "project");
    const run = store.createRun({ projectId, goal, config: cfg });
    void (async () => {
      try {
        await launchRun(repoPath, store, run.id);
      } catch (e) {
        const current = store.getRun(run.id);
        if (current && !isTerminal(current.state)) {
          new RunController(store).transition(run.id, "FAILED", {
            reason: `dashboard run failed: ${e instanceof Error ? e.message : String(e)}`,
          });
        }
      } finally {
        store.close();
      }
    })();
    return { ok: true, runId: run.id };
  } catch (e) {
    store.close();
    throw e;
  }
}

async function control(body: unknown, action: "pause" | "resume" | "cancel"): Promise<{ ok: true; runId: string; state: string }> {
  const b = body as { repoPath?: string; runId?: string };
  const repoPath = resolve(b.repoPath ?? "");
  if (!repoPath || !existsSync(dbPath(repoPath))) throw new Error("repository database not found");
  const store = Store.open(dbPath(repoPath));
  let storeOwnedByBackgroundRun = false;
  try {
    const run = latestRun(store, b.runId);
    if (!run) throw new Error("run not found");
    const rc = new RunController(store);
    if (action === "pause") {
      if (!isTerminal(run.state) && run.state !== "PAUSED") {
        rc.transition(run.id, "PAUSED", {
          reason: "paused from dashboard",
          activeAgent: run.activeAgent,
          activeRole: run.activeRole,
          taskId: run.currentTaskId,
        });
      }
    } else if (action === "cancel") {
      if (!isTerminal(run.state)) {
        rc.transition(run.id, "CANCELLED", {
          reason: "cancelled from dashboard",
          activeAgent: run.activeAgent,
          activeRole: run.activeRole,
          taskId: run.currentTaskId,
        });
      }
    } else if (run.state === "PAUSED") {
      rc.transition(run.id, resumeTarget(store, run), {
        reason: "resumed from dashboard",
        activeAgent: run.activeAgent,
        activeRole: run.activeRole,
        taskId: run.currentTaskId,
      });
      storeOwnedByBackgroundRun = true;
      void (async () => {
        try {
          await launchRun(repoPath, store, run.id);
        } finally {
          store.close();
        }
      })();
      return { ok: true, runId: run.id, state: store.getRun(run.id)?.state ?? run.state };
    }
    return { ok: true, runId: run.id, state: store.getRun(run.id)?.state ?? run.state };
  } catch (e) {
    throw e;
  } finally {
    if (!storeOwnedByBackgroundRun) store.close();
  }
}

async function handleUsageOverride(body: unknown): Promise<{ ok: true }> {
  const b = body as { repoPath?: string; provider?: "claude" | "codex"; mode?: ProviderMode };
  const repoPath = resolve(b.repoPath ?? "");
  if (!repoPath || !b.provider || !b.mode) throw new Error("repoPath, provider, and mode are required");
  const cfg = await ensureConfig(repoPath);
  cfg.usage[b.provider].mode = b.mode;
  await writeConfig(repoPath, cfg);
  return { ok: true };
}

export function createDashboardServer(options: DashboardOptions = {}): Server {
  const defaultRepo = options.repoPath ? resolve(options.repoPath) : process.cwd();
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      if (req.method === "GET" && url.pathname === "/") return send(res, 200, page(defaultRepo));
      if (req.method === "GET" && url.pathname === "/api/snapshot") {
        return send(res, 200, await createDashboardSnapshot({
          repoPath: url.searchParams.get("repo") ?? defaultRepo,
          runId: url.searchParams.get("run"),
        }));
      }
      if (req.method === "POST" && url.pathname === "/api/start") return send(res, 200, await handleStart(await readJson(req)));
      if (req.method === "POST" && url.pathname === "/api/pause") return send(res, 200, await control(await readJson(req), "pause"));
      if (req.method === "POST" && url.pathname === "/api/resume") return send(res, 200, await control(await readJson(req), "resume"));
      if (req.method === "POST" && url.pathname === "/api/cancel") return send(res, 200, await control(await readJson(req), "cancel"));
      if (req.method === "POST" && url.pathname === "/api/usage") return send(res, 200, await handleUsageOverride(await readJson(req)));
      return send(res, 404, { ok: false, error: "not found" });
    } catch (e) {
      return sendError(res, e);
    }
  });
}

export async function startDashboard(options: DashboardOptions = {}): Promise<DashboardHandle> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 4317;
  const server = createDashboardServer(options);
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolveListen();
    });
  });
  return { server, url: `http://${host}:${port}/` };
}

function page(defaultRepo: string): string {
  const repo = JSON.stringify(defaultRepo);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent Relay Dashboard</title>
<style>
:root { color-scheme: light; --text:#202124; --muted:#5f6368; --line:#dadce0; --panel:#fff; --bg:#f7f8f9; --ok:#188038; --warn:#b06000; --bad:#b3261e; --accent:#0b57d0; }
* { box-sizing: border-box; }
body { margin:0; font:14px/1.45 system-ui, Segoe UI, Arial, sans-serif; color:var(--text); background:var(--bg); }
header { height:56px; display:flex; align-items:center; justify-content:space-between; padding:0 20px; border-bottom:1px solid var(--line); background:#fff; position:sticky; top:0; z-index:2; }
h1 { font-size:18px; margin:0; font-weight:650; }
h2 { font-size:14px; margin:0 0 10px; }
main { display:grid; grid-template-columns:340px minmax(0, 1fr); gap:16px; padding:16px; }
section, aside { background:var(--panel); border:1px solid var(--line); border-radius:8px; padding:14px; }
.stack { display:grid; gap:12px; align-content:start; }
label { display:grid; gap:6px; color:var(--muted); font-size:12px; }
input, textarea, select { width:100%; border:1px solid var(--line); border-radius:6px; padding:9px 10px; font:inherit; background:#fff; color:var(--text); }
textarea { min-height:130px; resize:vertical; }
button { border:1px solid var(--line); border-radius:6px; background:#fff; color:var(--text); padding:8px 10px; font:inherit; cursor:pointer; }
button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
button.danger { color:var(--bad); }
.row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.grid { display:grid; grid-template-columns:repeat(2, minmax(0,1fr)); gap:12px; }
.kpi { border:1px solid var(--line); border-radius:8px; padding:10px; min-height:74px; }
.kpi strong { display:block; font-size:20px; }
.muted { color:var(--muted); }
.pill { display:inline-block; border:1px solid var(--line); border-radius:999px; padding:2px 8px; font-size:12px; }
.good { color:var(--ok); } .warn { color:var(--warn); } .bad { color:var(--bad); }
table { width:100%; border-collapse:collapse; }
th, td { text-align:left; border-bottom:1px solid var(--line); padding:7px 6px; vertical-align:top; }
th { color:var(--muted); font-weight:600; font-size:12px; }
pre { white-space:pre-wrap; background:#f1f3f4; border:1px solid var(--line); border-radius:8px; padding:10px; max-height:260px; overflow:auto; }
@media (max-width: 900px) { main { grid-template-columns:1fr; } .grid { grid-template-columns:1fr; } header { align-items:flex-start; height:auto; padding:12px; gap:10px; flex-direction:column; } }
</style>
</head>
<body>
<header><h1>Agent Relay</h1><div class="row"><span id="state" class="pill">idle</span><button id="refresh">Refresh</button></div></header>
<main>
<aside class="stack">
  <section class="stack">
    <h2>Run</h2>
    <label>Repository path<input id="repo" value=""></label>
    <label>Goal<textarea id="goal" placeholder="Describe the development goal"></textarea></label>
    <button class="primary" id="start">Start Run</button>
    <div class="row"><button id="pause">Pause</button><button id="resume">Resume</button><button class="danger" id="cancel">Cancel</button></div>
    <label>Run<select id="run"></select></label>
    <p class="muted" id="message"></p>
  </section>
  <section>
    <h2>Usage Overrides</h2>
    <div class="grid">
      <label>Claude<select id="claudeMode"><option>auto</option><option>healthy</option><option>constrained</option><option>reserve</option><option>unavailable</option></select></label>
      <label>Codex<select id="codexMode"><option>auto</option><option>healthy</option><option>constrained</option><option>reserve</option><option>unavailable</option></select></label>
    </div>
  </section>
</aside>
<div class="stack">
  <section class="grid">
    <div class="kpi"><span class="muted">Current task</span><strong id="currentTask">-</strong></div>
    <div class="kpi"><span class="muted">Active agent / role</span><strong id="agentRole">-</strong></div>
    <div class="kpi"><span class="muted">Deferred audits</span><strong id="deferredCount">0</strong></div>
    <div class="kpi"><span class="muted">Unresolved findings</span><strong id="findingCount">0</strong></div>
  </section>
  <section><h2>Acceptance Criteria</h2><div id="criteria"></div></section>
  <section><h2>Task Board</h2><div id="tasks"></div></section>
  <section><h2>Verification</h2><div id="verification"></div></section>
  <section><h2>Findings</h2><div id="findings"></div></section>
  <section><h2>Usage</h2><div id="usage"></div></section>
  <section><h2>Role Switch History</h2><div id="transfers"></div></section>
  <section><h2>Final Report</h2><pre id="report"></pre></section>
</div>
</main>
<script>
const defaultRepo = ${repo};
let selectedRun = null;
const q = (id) => document.getElementById(id);
q("repo").value = defaultRepo;
function esc(s){return String(s ?? "").replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function table(rows, cols){ if(!rows.length) return '<p class="muted">No records.</p>'; return '<table><thead><tr>'+cols.map(c=>'<th>'+esc(c[0])+'</th>').join('')+'</tr></thead><tbody>'+rows.map(r=>'<tr>'+cols.map(c=>'<td>'+esc(c[1](r))+'</td>').join('')+'</tr>').join('')+'</tbody></table>'; }
async function api(path, body){ const res = await fetch(path, {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body)}); const json = await res.json(); if(!res.ok || json.ok === false) throw new Error(json.error || 'request failed'); return json; }
async function load(){
  const repo = q("repo").value || defaultRepo;
  const run = q("run").value || selectedRun || "";
  const res = await fetch('/api/snapshot?repo='+encodeURIComponent(repo)+'&run='+encodeURIComponent(run));
  const s = await res.json();
  selectedRun = s.selectedRun?.id || null;
  q("state").textContent = s.selectedRun ? s.selectedRun.state : 'idle';
  q("currentTask").textContent = s.selectedRun?.currentTaskId || '-';
  q("agentRole").textContent = s.selectedRun ? ((s.selectedRun.activeAgent || '-') + ' / ' + (s.selectedRun.activeRole || '-')) : '-';
  q("deferredCount").textContent = s.deferredAuditItems.length;
  q("findingCount").textContent = s.findings.filter(f => !f.resolved).length;
  q("run").innerHTML = s.runs.map(r => '<option value="'+esc(r.id)+'">'+esc(r.id+' - '+r.state)+'</option>').join('');
  if (selectedRun) q("run").value = selectedRun;
  q("criteria").innerHTML = table(s.criteria, [['ID', r=>r.id], ['Type', r=>r.verificationType], ['Status', r=>r.verified ? 'verified' : (r.deferred ? 'deferred' : 'open')], ['Description', r=>r.description]]);
  q("tasks").innerHTML = table(s.tasks, [['Task', r=>r.taskId], ['Status', r=>r.status], ['Attempts', r=>r.attempts], ['Title', r=>r.title]]);
  q("verification").innerHTML = table(s.verificationResults, [['Verifier', r=>r.verifierId], ['Status', r=>r.status], ['Exit', r=>r.exitCode], ['Summary', r=>r.stderrSummary || r.stdoutSummary]]);
  q("findings").innerHTML = table(s.findings, [['Severity', r=>r.severity], ['File', r=>r.file], ['Resolved', r=>r.resolved ? 'yes' : 'no'], ['Required change', r=>r.requiredChange]]);
  q("usage").innerHTML = table(s.usage, [['Provider', r=>r.provider], ['Status', r=>r.status], ['Estimate', r=>r.estimatedRemainingPercent == null ? 'n/a' : '~'+r.estimatedRemainingPercent+'%'], ['Source', r=>r.source+' / '+r.confidence], ['Warning', r=>r.warning || '']]);
  q("transfers").innerHTML = table(s.roleTransfers, [['Task', r=>r.taskId], ['From', r=>r.fromAgent], ['To', r=>r.toAgent], ['Reason', r=>r.reason], ['Checkpoint', r=>r.checkpointRef || '-']]);
  q("report").textContent = s.reports.final || s.reports.deferred || 'No final report yet.';
}
q("refresh").onclick = load;
q("run").onchange = () => { selectedRun = q("run").value; load(); };
q("start").onclick = async () => { try { const r = await api('/api/start', {repoPath:q("repo").value, goal:q("goal").value}); selectedRun = r.runId; q("message").textContent = 'Started '+r.runId; await load(); } catch(e){ q("message").textContent = e.message; } };
for (const action of ['pause','resume','cancel']) q(action).onclick = async () => { try { await api('/api/'+action, {repoPath:q("repo").value, runId:selectedRun}); await load(); } catch(e){ q("message").textContent = e.message; } };
for (const [id, provider] of [['claudeMode','claude'], ['codexMode','codex']]) q(id).onchange = async () => { try { await api('/api/usage', {repoPath:q("repo").value, provider, mode:q(id).value}); q("message").textContent = provider+' override saved'; } catch(e){ q("message").textContent = e.message; } };
load();
setInterval(load, 5000);
</script>
</body>
</html>`;
}
