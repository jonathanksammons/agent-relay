import { resolve, join } from "node:path";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { Store } from "@agent-relay/persistence";
import { GitManager } from "@agent-relay/git-manager";
import { UsageManager } from "@agent-relay/usage-manager";
import { Orchestrator, RunController, isTerminal, canTransition } from "@agent-relay/core";
import { createClaudeProvider } from "@agent-relay/provider-claude";
import { createCodexProvider } from "@agent-relay/provider-codex";
import type { AgentProvider, AgentId } from "@agent-relay/protocol";
import { createLogger } from "@agent-relay/shared";
import { startDashboard } from "@agent-relay/dashboard";
import { loadConfig, writeDefaultConfig } from "./config-io.js";
import { runDoctor } from "./doctor.js";

const USAGE = `agent-relay — local multi-agent dev orchestrator

Usage: agent-relay <command> [options]

Commands:
  init      --repo <path>                 Scaffold .agent-relay/ config in a repo
  doctor    [--repo <path>]               Check environment & provider readiness
  start     --repo <path> --goal-file <f> Run an orchestration to completion
            --repo <path> --goal "<text>"
  status    --repo <path> [--run <id>]    Show run state, tasks, findings
  pause     --repo <path> [--run <id>]     Pause a non-terminal run
  resume    --repo <path> [--run <id>]     Resume a paused run
  cancel    --repo <path> [--run <id>]     Cancel a non-terminal run
  dashboard --repo <path> [--port <n>]     Start the local web dashboard
  providers                               Show provider health
  usage     --repo <path>                 Show current usage estimates (labeled)
  config    --repo <path>                 Print effective configuration
  audit     --repo <path> --run <id>      Print the deferred audit report

Notes:
  * Provider subscription usage may not expose an exact percentage; estimates are
    labeled with source + confidence and are never presented as exact balances.
  * Visual/manual checks are deferred to the final audit, not failed.
`;

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

function intArg(argv: string[], name: string, fallback: number): number {
  const v = arg(argv, name);
  if (!v) return fallback;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function dbPath(repoPath: string): string {
  return join(repoPath, ".agent-relay", "state.sqlite");
}

function latestRun(store: Store, runId?: string): ReturnType<Store["getRun"]> {
  if (runId) return store.getRun(runId);
  return store.listRuns(1)[0];
}

async function resumeRun(repoPath: string, store: Store, runId: string): Promise<void> {
  const config = await loadConfig(repoPath);
  const usage = new UsageManager(config.usage.thresholds as never);
  usage.setManualMode("claude", config.usage.claude.mode);
  usage.setManualMode("codex", config.usage.codex.mode);
  const orch = new Orchestrator({
    store,
    providers: buildProviders(),
    usage,
    git: new GitManager(repoPath),
    config,
    repoPath,
    logger: createLogger({ level: "info", write: (l) => process.stdout.write(l + "\n") }),
  });
  await orch.run(runId);
}

function buildProviders(): Map<AgentId, AgentProvider> {
  const m = new Map<AgentId, AgentProvider>();
  m.set("claude", createClaudeProvider());
  m.set("codex", createCodexProvider());
  return m;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const cmd = argv[0];
  const repoPath = resolve(arg(argv, "repo") ?? process.cwd());

  switch (cmd) {
    case "init": {
      const p = await writeDefaultConfig(repoPath);
      const git = new GitManager(repoPath);
      const isRepo = await git.isRepository();
      console.log(`Initialized Agent Relay config at ${p}`);
      console.log(isRepo ? "Git repository detected." : "Warning: not a git repository (run `git init` first).");
      return 0;
    }

    case "doctor": {
      const checks = await runDoctor(repoPath);
      let allOk = true;
      for (const c of checks) {
        allOk = allOk && c.ok;
        console.log(`${c.ok ? "✓" : "✗"} ${c.name}: ${c.detail}`);
        if (!c.ok && c.remediation) console.log(`    → ${c.remediation}`);
      }
      return allOk ? 0 : 1;
    }

    case "providers": {
      for (const [, provider] of buildProviders()) {
        const h = await provider.healthCheck();
        console.log(`${provider.id}: ${h.status} (auth=${h.authenticated}, version=${h.version ?? "n/a"}) — ${h.detail}`);
      }
      return 0;
    }

    case "usage": {
      const usage = new UsageManager();
      const providers = buildProviders();
      for (const [id, provider] of providers) {
        const live = await provider.getUsageState();
        usage.ingest(id, {
          source: live.source,
          confidence: live.confidence,
          estimatedRemainingPercent: live.estimatedRemainingPercent,
          status: live.status,
          warning: live.warning,
          resetAt: live.resetAt,
          at: live.updatedAt,
        });
        const s = usage.resolve(id);
        const pct = s.estimatedRemainingPercent === null ? "n/a" : `~${s.estimatedRemainingPercent}%`;
        console.log(`${id}: ${s.status} (${pct}, source=${s.source}, confidence=${s.confidence})${s.warning ? ` — ${s.warning}` : ""}`);
      }
      return 0;
    }

    case "dashboard": {
      const port = intArg(argv, "port", 4317);
      const handle = await startDashboard({ repoPath, port });
      console.log(`Agent Relay dashboard: ${handle.url}`);
      await new Promise<void>(() => undefined);
      return 0;
    }

    case "config": {
      const cfg = await loadConfig(repoPath);
      console.log(JSON.stringify(cfg, null, 2));
      return 0;
    }

    case "status": {
      if (!existsSync(dbPath(repoPath))) {
        console.log("No runs yet. Use `agent-relay start`.");
        return 0;
      }
      const store = Store.open(dbPath(repoPath));
      const runId = arg(argv, "run");
      const runs = runId ? [store.getRun(runId)].filter(Boolean) : store.listResumableRuns();
      if (runs.length === 0) {
        console.log("No active runs.");
      }
      for (const run of runs) {
        if (!run) continue;
        console.log(`Run ${run.id}: ${run.state} (agent=${run.activeAgent ?? "-"}, role=${run.activeRole ?? "-"})`);
        for (const t of store.listTasks(run.id)) console.log(`  task ${t.taskId} [${t.status}] ${t.title}`);
        const findings = store.listUnresolvedFindings(run.id);
        console.log(`  unresolved findings: ${findings.length}`);
        console.log(`  deferred audit items: ${store.listDeferredAudit(run.id).length}`);
      }
      store.close();
      return 0;
    }

    case "pause": {
      if (!existsSync(dbPath(repoPath))) {
        console.error("No Agent Relay database found for this repository.");
        return 1;
      }
      const store = Store.open(dbPath(repoPath));
      try {
        const run = latestRun(store, arg(argv, "run"));
        if (!run) {
          console.error("Run not found.");
          return 1;
        }
        if (run.state === "PAUSED") {
          console.log(`Run ${run.id} is already paused.`);
          return 0;
        }
        if (isTerminal(run.state)) {
          console.error(`Run ${run.id} is terminal (${run.state}) and cannot be paused.`);
          return 1;
        }
        new RunController(store).transition(run.id, "PAUSED", {
          reason: "paused by operator",
          activeAgent: run.activeAgent,
          activeRole: run.activeRole,
          taskId: run.currentTaskId,
        });
        console.log(`Paused run ${run.id}.`);
        return 0;
      } finally {
        store.close();
      }
    }

    case "cancel": {
      if (!existsSync(dbPath(repoPath))) {
        console.error("No Agent Relay database found for this repository.");
        return 1;
      }
      const store = Store.open(dbPath(repoPath));
      try {
        const run = latestRun(store, arg(argv, "run"));
        if (!run) {
          console.error("Run not found.");
          return 1;
        }
        if (run.state === "CANCELLED") {
          console.log(`Run ${run.id} is already cancelled.`);
          return 0;
        }
        if (isTerminal(run.state)) {
          console.error(`Run ${run.id} is terminal (${run.state}) and cannot be cancelled.`);
          return 1;
        }
        new RunController(store).transition(run.id, "CANCELLED", {
          reason: "cancelled by operator",
          activeAgent: run.activeAgent,
          activeRole: run.activeRole,
          taskId: run.currentTaskId,
        });
        console.log(`Cancelled run ${run.id}.`);
        return 0;
      } finally {
        store.close();
      }
    }

    case "resume": {
      if (!existsSync(dbPath(repoPath))) {
        console.error("No Agent Relay database found for this repository.");
        return 1;
      }
      const store = Store.open(dbPath(repoPath));
      try {
        const run = latestRun(store, arg(argv, "run"));
        if (!run) {
          console.error("Run not found.");
          return 1;
        }
        if (isTerminal(run.state)) {
          console.error(`Run ${run.id} is terminal (${run.state}) and cannot be resumed.`);
          return 1;
        }
        if (run.state === "PAUSED") {
          const pauseTransition = [...store.listTransitions(run.id)].reverse().find((t) => t.nextState === "PAUSED");
          const target = pauseTransition?.priorState && canTransition("PAUSED", pauseTransition.priorState)
            ? pauseTransition.priorState
            : run.currentTaskId
              ? "IMPLEMENTING"
              : "CREATED";
          new RunController(store).transition(run.id, target, {
            reason: "resumed by operator",
            activeAgent: run.activeAgent,
            activeRole: run.activeRole,
            taskId: run.currentTaskId,
          });
        }
        await resumeRun(repoPath, store, run.id);
        const final = store.getRun(run.id)!;
        console.log(`Run ${run.id} state: ${final.state}`);
        return final.state.startsWith("COMPLETED") || final.state === "PAUSED" || final.state === "BLOCKED" ? 0 : 1;
      } finally {
        store.close();
      }
    }

    case "audit": {
      const reportPath = join(repoPath, ".agent-relay", "reports", "deferred-audit.md");
      if (!existsSync(reportPath)) {
        console.log("No deferred audit report found. Run a run to completion first.");
        return 1;
      }
      console.log(await readFile(reportPath, "utf8"));
      return 0;
    }

    case "start": {
      const goalFile = arg(argv, "goal-file");
      const goalText = arg(argv, "goal");
      const goal = goalText ?? (goalFile ? (await readFile(resolve(goalFile), "utf8")).trim() : undefined);
      if (!goal) {
        console.error("Provide --goal \"<text>\" or --goal-file <path>.");
        return 2;
      }
      const git = new GitManager(repoPath);
      if (!(await git.isRepository())) {
        console.error("Target is not a git repository. Run `git init` or `agent-relay init` first.");
        return 2;
      }
      await writeDefaultConfig(repoPath);
      const config = await loadConfig(repoPath);
      const store = Store.open(dbPath(repoPath));
      const usage = new UsageManager(config.usage.thresholds as never);
      usage.setManualMode("claude", config.usage.claude.mode);
      usage.setManualMode("codex", config.usage.codex.mode);
      const providers = buildProviders();
      const logger = createLogger({ level: "info", write: (l) => process.stdout.write(l + "\n") });

      const projectId = store.upsertProject(repoPath, repoPath.split(/[\\/]/).pop() ?? "project");
      const run = store.createRun({ projectId, goal, config });
      console.log(`Starting run ${run.id}`);
      const orch = new Orchestrator({ store, providers, usage, git, config, repoPath, logger });
      await orch.run(run.id);
      const final = store.getRun(run.id)!;
      console.log(`Run ${run.id} finished in state: ${final.state}`);
      console.log(`Reports: ${join(repoPath, ".agent-relay", "reports")}`);
      store.close();
      return final.state.startsWith("COMPLETED") ? 0 : 1;
    }

    case "--help":
    case "-h":
    case undefined:
      console.log(USAGE);
      return 0;

    default:
      console.error(`Unknown command: ${cmd}\n`);
      console.log(USAGE);
      return 2;
  }
}
