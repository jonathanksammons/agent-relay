import { resolve, join } from "node:path";
import { readFile } from "node:fs/promises";
import { existsSync, mkdirSync, openSync } from "node:fs";
import { spawn } from "node:child_process";
import { GitManager } from "@agent-relay/git-manager";
import { UsageManager, activePersistedCooldown, clearPersistedCooldown } from "@agent-relay/usage-manager";
import { isTerminal } from "@agent-relay/core";
import { createClaudeProvider } from "@agent-relay/provider-claude";
import { createCodexProvider } from "@agent-relay/provider-codex";
import type { AgentProvider, AgentId } from "@agent-relay/protocol";
import { startDashboard } from "@agent-relay/dashboard";
import { createDaemonServer, DaemonClient, isProcessAlive, logPath, readRuntimeInfo } from "@agent-relay/daemon";
import { loadConfig, writeDefaultConfig } from "./config-io.js";
import { runDoctor } from "./doctor.js";
import { validateProviders } from "./validate-providers.js";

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
  daemon    start|run|stop|status|logs     Manage the local daemon for a repo
  validate-providers [--dry-run|--live]     Validate real provider adapter paths
            [--provider claude|codex|both]   strict: --require-both (rate limit => PARTIAL)
            [--require-both|--allow-fallback] resilient: --allow-fallback (same-provider fallback)
            [--force] [--keep-temp] [--verbose]
  providers status                        Show cached provider readiness
  providers check --provider <p> [--force] Check provider readiness explicitly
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

function hasFlag(argv: string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

function providerEnv(repoPath: string, cacheMinutes = 30): NodeJS.ProcessEnv {
  return {
    ...process.env,
    AGENT_RELAY_PROVIDER_CACHE_PATH:
      process.env.AGENT_RELAY_PROVIDER_CACHE_PATH ?? join(repoPath, ".agent-relay", "provider-readiness-cache.json"),
    AGENT_RELAY_PROVIDER_PROBE_CACHE_MINUTES:
      process.env.AGENT_RELAY_PROVIDER_PROBE_CACHE_MINUTES ?? String(cacheMinutes),
  };
}

function buildProviders(repoPath: string, cacheMinutes = 30): Map<AgentId, AgentProvider> {
  const env = providerEnv(repoPath, cacheMinutes);
  const m = new Map<AgentId, AgentProvider>();
  m.set("claude", createClaudeProvider(undefined, env));
  m.set("codex", createCodexProvider(undefined, env));
  return m;
}

function selectedProviderIds(value: string | undefined): AgentId[] {
  const p = value ?? "both";
  if (p === "both") return ["claude", "codex"];
  if (p === "claude" || p === "codex") return [p];
  throw new Error("--provider must be claude, codex, or both");
}

function formatHealth(h: Awaited<ReturnType<AgentProvider["healthCheck"]>>): string {
  const evidence = h.authenticationEvidence ?? "unknown";
  const confidence = h.authenticationConfidence ?? "low";
  const verified = h.lastAuthenticatedAt ?? "never";
  const tokenUsage = h.probeTokenUsage === null || h.probeTokenUsage === undefined ? "" : `, probeTokens=${h.probeTokenUsage}`;
  return `${h.id}: ${h.status} (version=${h.version ?? "n/a"})
  executable: ${h.executableReady === false ? "missing" : "ready"}
  authentication: ${h.authenticationReady ? "authenticated" : "not verified"}
  evidence: ${evidence}
  last verified: ${verified}
  confidence: ${confidence}${tokenUsage}
  detail: ${h.detail}`;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const cmd = argv[0];
  const repoPath = resolve(arg(argv, "repo") ?? process.cwd());

  switch (cmd) {
    case "validate-providers": {
      const provider = (arg(argv, "provider") ?? "both") as "claude" | "codex" | "both";
      if (!["claude", "codex", "both"].includes(provider)) {
        console.error("--provider must be claude, codex, or both");
        return 2;
      }
      const mode = hasFlag(argv, "live") ? "live" : "dry-run";
      const result = await validateProviders({
        mode,
        provider,
        keepTemp: hasFlag(argv, "keep-temp"),
        verbose: hasFlag(argv, "verbose"),
        requireBoth: hasFlag(argv, "require-both"),
        allowFallback: hasFlag(argv, "allow-fallback"),
        force: hasFlag(argv, "force"),
        cooldownPath: join(repoPath, ".agent-relay", "provider-cooldowns.json"),
      });
      console.log(`Provider validation report: ${result.reportPath}`);
      if (mode === "dry-run" || hasFlag(argv, "verbose")) {
        console.log(JSON.stringify(result.report, null, 2));
      }
      return 0;
    }

    case "daemon": {
      const sub = argv[1];
      const port = intArg(argv, "port", 4318);
      if (sub === "run") {
        const handle = await createDaemonServer({ repoPath, port });
        console.log(`Agent Relay daemon running at http://${handle.info.host}:${handle.info.port} (pid ${handle.info.pid})`);
        await new Promise<void>(() => undefined);
        return 0;
      }
      if (sub === "start") {
        const existing = await readRuntimeInfo(repoPath);
        if (existing && isProcessAlive(existing.pid)) {
          console.error(`Daemon already running (pid ${existing.pid}, http://${existing.host}:${existing.port}).`);
          return 1;
        }
        await writeDefaultConfig(repoPath);
        mkdirSync(join(repoPath, ".agent-relay", "daemon"), { recursive: true });
        const logFd = openSync(logPath(repoPath), "a");
        const child = spawn(process.execPath, [process.argv[1]!, "daemon", "run", "--repo", repoPath, "--port", String(port)], {
          cwd: process.cwd(),
          detached: true,
          stdio: ["ignore", logFd, logFd],
          windowsHide: true,
        });
        child.unref();
        for (let i = 0; i < 30; i++) {
          await new Promise((r) => setTimeout(r, 200));
          const info = await readRuntimeInfo(repoPath);
          if (info && isProcessAlive(info.pid)) {
            console.log(`Daemon started: http://${info.host}:${info.port} (pid ${info.pid})`);
            return 0;
          }
        }
        console.error(`Daemon did not become ready. See ${logPath(repoPath)}`);
        return 1;
      }
      if (sub === "status") {
        const info = await readRuntimeInfo(repoPath);
        if (!info || !isProcessAlive(info.pid)) {
          console.log("Daemon is not running.");
          return 1;
        }
        const { client } = await DaemonClient.fromRepo(repoPath);
        console.log(JSON.stringify(await client.health(), null, 2));
        return 0;
      }
      if (sub === "stop") {
        const { client, info } = await DaemonClient.fromRepo(repoPath);
        await client.request("POST", "/v1/shutdown", {});
        console.log(`Daemon stop requested for pid ${info.pid}.`);
        return 0;
      }
      if (sub === "logs") {
        const p = logPath(repoPath);
        if (!existsSync(p)) {
          console.log("No daemon log found.");
          return 1;
        }
        console.log(await readFile(p, "utf8"));
        return 0;
      }
      console.error("Usage: agent-relay daemon start|run|stop|status|logs --repo <path>");
      return 2;
    }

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
      const sub = argv[1] ?? "status";
      const cfg = await loadConfig(repoPath);
      const providers = buildProviders(repoPath, cfg.usage.providerProbeCacheMinutes);
      if (sub === "status") {
        for (const id of selectedProviderIds(arg(argv, "provider"))) {
          const h = await providers.get(id)!.healthCheck();
          console.log(formatHealth(h));
        }
        return 0;
      }
      if (sub === "check") {
        const force = hasFlag(argv, "force");
        const cooldownPath = join(repoPath, ".agent-relay", "provider-cooldowns.json");
        for (const id of selectedProviderIds(arg(argv, "provider"))) {
          // A forced manual check clears any persisted cooldown so routing can resume.
          if (force) clearPersistedCooldown(cooldownPath, id);
          const cd = force ? null : activePersistedCooldown(cooldownPath, id);
          if (cd) {
            console.log(`${id}: on cooldown until ${cd.availableAt}${cd.resetAt ? ` (reported reset ${cd.resetAt})` : ""}; not probing. Use --force to recheck now.`);
            continue;
          }
          const provider = providers.get(id)!;
          const h = provider.checkReadiness
            ? await provider.checkReadiness({ allowLiveProbe: true, force })
            : await provider.healthCheck();
          console.log(formatHealth(h));
        }
        return 0;
      }
      console.error("Usage: agent-relay providers status|check [--provider claude|codex|both] [--force]");
      return 2;
    }

    case "usage": {
      const usage = new UsageManager();
      const cfg = await loadConfig(repoPath);
      const providers = buildProviders(repoPath, cfg.usage.providerProbeCacheMinutes);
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
      const { client } = await DaemonClient.fromRepo(repoPath);
      const runId = arg(argv, "run");
      const snap = await client.request<{ runs: Array<{ id: string; state: string; activeAgent?: string | null; activeRole?: string | null }>; selectedRun?: { id: string; state: string; activeAgent?: string | null; activeRole?: string | null } | null; tasks: Array<{ taskId: string; status: string; title: string }>; findings: unknown[]; deferredAuditItems: unknown[] }>("GET", `/v1/runs${runId ? `?run=${encodeURIComponent(runId)}` : ""}`, undefined, false);
      const runs = runId ? [snap.selectedRun].filter(Boolean) : snap.runs;
      if (runs.length === 0) console.log("No runs.");
      for (const run of runs) {
        if (!run) continue;
        console.log(`Run ${run.id}: ${run.state} (agent=${run.activeAgent ?? "-"}, role=${run.activeRole ?? "-"})`);
      }
      if (snap.selectedRun) {
        for (const t of snap.tasks) console.log(`  task ${t.taskId} [${t.status}] ${t.title}`);
        console.log(`  unresolved findings: ${snap.findings.length}`);
        console.log(`  deferred audit items: ${snap.deferredAuditItems.length}`);
      }
      return 0;
    }

    case "pause": {
      const { client } = await DaemonClient.fromRepo(repoPath);
      const runId = arg(argv, "run");
      if (!runId) {
        console.error("Provide --run <id>.");
        return 2;
      }
      const r = await client.request<{ state: string }>("POST", `/v1/runs/${encodeURIComponent(runId)}/pause`, {});
      console.log(`Run ${runId} state: ${r.state}`);
      return 0;
    }

    case "cancel": {
      const { client } = await DaemonClient.fromRepo(repoPath);
      const runId = arg(argv, "run");
      if (!runId) {
        console.error("Provide --run <id>.");
        return 2;
      }
      const r = await client.request<{ state: string }>("POST", `/v1/runs/${encodeURIComponent(runId)}/cancel`, {});
      console.log(`Run ${runId} state: ${r.state}`);
      return 0;
    }

    case "resume": {
      const { client } = await DaemonClient.fromRepo(repoPath);
      const runId = arg(argv, "run");
      if (!runId) {
        console.error("Provide --run <id>.");
        return 2;
      }
      const r = await client.request<{ state: string }>("POST", `/v1/runs/${encodeURIComponent(runId)}/resume`, {});
      console.log(`Run ${runId} state: ${r.state}`);
      return 0;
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
      const { client } = await DaemonClient.fromRepo(repoPath);
      const started = await client.request<{ runId: string }>("POST", "/v1/runs", { repoPath, goal });
      console.log(`Submitted run ${started.runId} to daemon.`);
      for (;;) {
        const snap = await client.request<{ selectedRun?: { state: string } | null }>("GET", `/v1/runs?run=${encodeURIComponent(started.runId)}`, undefined, false);
        const state = snap.selectedRun?.state;
        if (state && (isTerminal(state as never) || state === "BLOCKED" || state === "PAUSED")) {
          console.log(`Run ${started.runId} finished in state: ${state}`);
          console.log(`Reports: ${join(repoPath, ".agent-relay", "reports")}`);
          return state.startsWith("COMPLETED") ? 0 : 1;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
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
