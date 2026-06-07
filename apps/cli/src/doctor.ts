import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDatabase, migrationStatus, runMigrations } from "@agent-relay/persistence";
import { createClaudeProvider } from "@agent-relay/provider-claude";
import { createCodexProvider } from "@agent-relay/provider-codex";
import { configPath, loadConfig } from "./config-io.js";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  remediation?: string;
}

function which(cmd: string, args: string[] = ["--version"]): string | null {
  try {
    const r = spawnSync(cmd, args, { encoding: "utf8", shell: process.platform === "win32" });
    if (r.status === 0) return (r.stdout || r.stderr).trim().split("\n")[0] ?? "";
    return null;
  } catch {
    return null;
  }
}

/** Provider doctor (spec §22). Never prints secrets or triggers live provider probes. */
export async function runDoctor(repoPath: string): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const cfg = await loadConfig(repoPath);

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  checks.push({
    name: "Node.js >= 22",
    ok: nodeMajor >= 22,
    detail: `found ${process.version}`,
    remediation: nodeMajor >= 22 ? undefined : "Install Node.js 22 or newer.",
  });

  const pnpm = which("pnpm");
  checks.push({ name: "pnpm", ok: !!pnpm, detail: pnpm ?? "not found", ...(pnpm ? {} : { remediation: "npm i -g pnpm" }) });

  const git = which("git");
  checks.push({ name: "git", ok: !!git, detail: git ?? "not found", ...(git ? {} : { remediation: "Install Git." }) });

  // SQLite readiness via the built-in driver + a throwaway migration.
  try {
    const db = openDatabase(join(tmpdir(), `ar-doctor-${Date.now()}.sqlite`));
    runMigrations(db);
    const st = migrationStatus(db);
    db.close();
    checks.push({ name: "SQLite (node:sqlite)", ok: st.pending.length === 0, detail: `migrations ${st.current}/${st.latest}` });
  } catch (e) {
    checks.push({ name: "SQLite (node:sqlite)", ok: false, detail: String(e), remediation: "Use Node 22+ which bundles node:sqlite." });
  }

  // Provider readiness is cache-only. Doctor must not spend provider usage unless
  // the user explicitly runs `providers check`.
  for (const create of [createClaudeProvider, createCodexProvider]) {
    const provider = create(undefined, {
      ...process.env,
      AGENT_RELAY_PROVIDER_CACHE_PATH:
        process.env.AGENT_RELAY_PROVIDER_CACHE_PATH ?? join(repoPath, ".agent-relay", "provider-readiness-cache.json"),
      AGENT_RELAY_PROVIDER_PROBE_CACHE_MINUTES:
        process.env.AGENT_RELAY_PROVIDER_PROBE_CACHE_MINUTES ?? String(cfg.usage.providerProbeCacheMinutes),
    });
    const health = await provider.healthCheck();
    checks.push({
      name: `provider:${provider.id}`,
      ok: health.status === "ready",
      detail: `${health.status}${health.version ? ` (${health.version})` : ""} — ${health.detail}; authentication=${health.authenticationReady ? "authenticated" : "not verified"}, evidence=${health.authenticationEvidence ?? "unknown"}, lastVerified=${health.lastAuthenticatedAt ?? "never"}, confidence=${health.authenticationConfidence ?? "low"}`,
      ...(health.status === "ready"
        ? {}
        : {
            remediation:
              health.status === "missing"
                ? `Install the ${provider.id} CLI and ensure it is on PATH.`
                : `Run agent-relay providers check --provider ${provider.id} --force to verify persisted CLI login, or authenticate the ${provider.id} CLI.`,
          }),
    });
  }

  // Config + repo
  const repoConfig = configPath(repoPath);
  checks.push({
    name: "config",
    ok: existsSync(repoConfig),
    detail: existsSync(repoConfig) ? repoConfig : "no .agent-relay/config.yaml",
    ...(existsSync(repoConfig) ? {} : { remediation: "Run `agent-relay init` in the repo." }),
  });

  checks.push({
    name: "Windows shell",
    ok: true,
    detail: process.platform === "win32" ? "win32: using shell for .cmd shims" : `${process.platform}: direct spawn`,
  });

  return checks;
}
