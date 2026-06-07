import type {
  AgentEvent,
  AgentExecutionRequest,
  AgentProvider,
  AgentId,
  ProviderCapabilities,
  ProviderHealth,
  ProviderReadinessOptions,
  UsageState,
} from "@agent-relay/protocol";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { nowIso, redactString } from "@agent-relay/shared";
import { defaultSpawn, type ChildLike, type SpawnFn } from "./spawn.js";

/**
 * Provider-specific behavior is isolated here (spec §8/§9). The orchestrator only
 * ever sees the neutral AgentProvider interface. CLI flags, usage-warning shapes,
 * and auth detection live in the config object — nothing leaks into core.
 */
export interface CliProviderConfig {
  id: AgentId;
  /** Executable name/path (e.g. "claude" or "codex"). */
  executable: string;
  /** Build argv for a non-interactive run from a request. Prompt may go via stdin. */
  buildArgs: (req: AgentExecutionRequest) => { args: string[]; stdin?: string };
  /** Args that print the version (for health/doctor). */
  versionArgs: string[];
  /** Env var that indicates authentication is configured (presence only; never read value). */
  authEnvVars: string[];
  /** Optional minimal prompt probe used only for explicit provider checks/live validation. */
  authProbe?: {
    args: string[];
    stdin?: string;
    expectedText: string;
    timeoutMs?: number;
  };
  /** Extract token usage reported by a CLI probe, if present. */
  parseProbeTokenUsage?: (text: string) => number | null;
  /** Minutes to trust a successful live probe. */
  probeCacheMinutes?: number;
  /** Warn when a readiness probe reports usage above this value. */
  highProbeTokenWarningThreshold?: number;
  /** Extract a usage signal from a single stderr/stdout line, if present. */
  parseUsageWarning?: (line: string) => Partial<UsageState> | null;
  /** Classify a non-zero exit / stderr into an error category. */
  classifyError?: (code: number | null, stderr: string) => string;
  capabilities?: Partial<ProviderCapabilities>;
}

export class CliAgentProvider implements AgentProvider {
  readonly id: string;
  private readonly active = new Map<string, ChildLike>();
  private readinessProbe?: Promise<ProviderHealth>;

  constructor(
    private readonly cfg: CliProviderConfig,
    private readonly spawn: SpawnFn = defaultSpawn,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.id = cfg.id;
  }

  async capabilities(): Promise<ProviderCapabilities> {
    return {
      id: this.cfg.id,
      supportedRoles: ["PLANNER", "IMPLEMENTER", "REVIEWER", "FAILURE_ANALYST", "REPAIRER", "FINAL_AUDITOR"],
      supportsStreaming: true,
      supportsCancellation: true,
      supportsStructuredOutput: true,
      usageObservability: "cli_warning",
      ...this.cfg.capabilities,
    };
  }

  private isAuthenticated(): boolean {
    return this.cfg.authEnvVars.some((v) => !!this.env[v]);
  }

  async healthCheck(): Promise<ProviderHealth> {
    return this.checkReadiness({ allowLiveProbe: false });
  }

  async checkReadiness(options: ProviderReadinessOptions = {}): Promise<ProviderHealth> {
    if (this.readinessProbe && options.allowLiveProbe && !options.force) return this.readinessProbe;
    const run = this.checkReadinessInner(options);
    if (options.allowLiveProbe) {
      this.readinessProbe = run.finally(() => {
        this.readinessProbe = undefined;
      });
      return this.readinessProbe;
    }
    return run;
  }

  private async checkReadinessInner(options: ProviderReadinessOptions): Promise<ProviderHealth> {
    const checkedAt = nowIso();
    const version = await this.tryVersion();
    if (version === null) {
      return {
        id: this.cfg.id,
        status: "missing",
        authenticated: false,
        version,
        detail: `'${this.cfg.executable}' not found on PATH`,
        checkedAt,
        executableReady: false,
        authenticationReady: false,
        providerAvailable: false,
        usageStatus: "UNKNOWN",
        authenticationEvidence: "unknown",
        authenticationConfidence: "low",
        lastAuthenticatedAt: null,
        cacheExpiresAt: null,
        probeTokenUsage: null,
        probeWarning: null,
      };
    }

    const envAuth = this.isAuthenticated();
    if (envAuth && !options.force) {
      return this.readyHealth({
        version,
        detail: "authenticated through configured environment variable presence",
        checkedAt,
        evidence: "env_var",
        confidence: "high",
        lastAuthenticatedAt: checkedAt,
        cacheExpiresAt: null,
      });
    }

    const cacheMinutes = options.cacheMinutes ?? this.probeCacheMinutes();
    const cached = options.force ? null : this.readCached(version, cacheMinutes);
    if (cached) {
      return this.readyHealth({
        version,
        detail: "authenticated through cached persisted CLI session probe",
        checkedAt,
        evidence: "persisted_cli_session",
        confidence: cached.confidence,
        lastAuthenticatedAt: cached.verifiedAt,
        cacheExpiresAt: cached.expiresAt,
        probeTokenUsage: cached.tokenUsage,
        probeWarning: cached.warning,
      });
    }

    if (options.allowLiveProbe && this.cfg.authProbe) {
      const probed = await this.runAuthProbe(version, options.timeoutMs ?? this.cfg.authProbe.timeoutMs ?? 45_000);
      return probed;
    }

    return {
      id: this.cfg.id,
      status: "degraded",
      authenticated: false,
      version,
      detail: "executable ready; authentication not verified without cached evidence or explicit live probe",
      checkedAt,
      executableReady: true,
      authenticationReady: false,
      providerAvailable: true,
      usageStatus: "UNKNOWN",
      authenticationEvidence: "unknown",
      authenticationConfidence: "low",
      lastAuthenticatedAt: null,
      cacheExpiresAt: null,
      probeTokenUsage: null,
      probeWarning: null,
    };
  }

  private tryVersion(): Promise<string | null> {
    return new Promise((resolve) => {
      let out = "";
      let child: ChildLike;
      try {
        child = this.spawn(this.cfg.executable, this.cfg.versionArgs, {
          cwd: process.cwd(),
          env: this.env,
        });
      } catch {
        resolve(null);
        return;
      }
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.on("error", () => resolve(null));
      child.on("close", (code) => resolve(code === 0 ? out.trim().split("\n")[0] ?? "" : null));
    });
  }

  private readyHealth(input: {
    version: string;
    detail: string;
    checkedAt: string;
    evidence: ProviderHealth["authenticationEvidence"];
    confidence: NonNullable<ProviderHealth["authenticationConfidence"]>;
    lastAuthenticatedAt: string | null;
    cacheExpiresAt: string | null;
    probeTokenUsage?: number | null;
    probeWarning?: string | null;
  }): ProviderHealth {
    return {
      id: this.cfg.id,
      status: "ready",
      authenticated: true,
      version: input.version,
      detail: input.detail,
      checkedAt: input.checkedAt,
      executableReady: true,
      authenticationReady: true,
      providerAvailable: true,
      usageStatus: "UNKNOWN",
      authenticationEvidence: input.evidence,
      authenticationConfidence: input.confidence,
      lastAuthenticatedAt: input.lastAuthenticatedAt,
      cacheExpiresAt: input.cacheExpiresAt,
      probeTokenUsage: input.probeTokenUsage ?? null,
      probeWarning: input.probeWarning ?? null,
    };
  }

  private probeCacheMinutes(): number {
    const raw = this.env.AGENT_RELAY_PROVIDER_PROBE_CACHE_MINUTES;
    const n = raw ? Number(raw) : (this.cfg.probeCacheMinutes ?? 30);
    return Number.isFinite(n) && n > 0 ? n : 30;
  }

  private cachePath(): string {
    return this.env.AGENT_RELAY_PROVIDER_CACHE_PATH || join(process.cwd(), ".agent-relay", "provider-readiness-cache.json");
  }

  private cacheKey(version: string): string {
    return `${this.cfg.id}:${this.cfg.executable}:${version}`;
  }

  private readCacheFile(): Record<string, CachedReadiness> {
    const p = this.cachePath();
    if (!existsSync(p)) return {};
    try {
      const parsed = JSON.parse(readFileSync(p, "utf8")) as Record<string, CachedReadiness>;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  private writeCacheFile(cache: Record<string, CachedReadiness>): void {
    const p = this.cachePath();
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(cache, null, 2), "utf8");
  }

  private readCached(version: string, cacheMinutes: number): CachedReadiness | null {
    const entry = this.readCacheFile()[this.cacheKey(version)];
    if (!entry || entry.status !== "authenticated") return null;
    const expiresAt = Date.parse(entry.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
    const maxAgeAt = Date.parse(entry.verifiedAt) + cacheMinutes * 60_000;
    if (maxAgeAt <= Date.now()) return null;
    return entry;
  }

  private writeAuthenticatedCache(version: string, tokenUsage: number | null, warning: string | null): CachedReadiness {
    const verifiedAt = nowIso();
    const expiresAt = new Date(Date.now() + this.probeCacheMinutes() * 60_000).toISOString();
    const entry: CachedReadiness = {
      status: "authenticated",
      verifiedAt,
      expiresAt,
      evidence: "persisted_cli_session",
      confidence: "high",
      tokenUsage,
      warning,
    };
    const cache = this.readCacheFile();
    cache[this.cacheKey(version)] = entry;
    this.writeCacheFile(cache);
    return entry;
  }

  private invalidateCache(version: string): void {
    const cache = this.readCacheFile();
    delete cache[this.cacheKey(version)];
    this.writeCacheFile(cache);
  }

  private async runAuthProbe(version: string, timeoutMs: number): Promise<ProviderHealth> {
    const probe = this.cfg.authProbe!;
    const startedAt = nowIso();
    const result = await this.collectProcess(this.cfg.executable, probe.args, probe.stdin ?? "", process.cwd(), timeoutMs);
    const combined = `${result.stdout}\n${result.stderr}`;
    const tokenUsage = this.cfg.parseProbeTokenUsage?.(combined) ?? null;
    const warning =
      tokenUsage !== null && tokenUsage > (this.cfg.highProbeTokenWarningThreshold ?? 1000)
        ? `readiness probe reported high token usage: ${tokenUsage}`
        : null;
    const authRejected = this.cfg.classifyError?.(result.code, result.stderr) === "provider_auth";
    if (result.timedOut) {
      return this.unreadyProbeHealth(version, "provider readiness probe timed out", startedAt, tokenUsage, warning);
    }
    if (authRejected) {
      this.invalidateCache(version);
      return this.unreadyProbeHealth(version, redactString(result.stderr.slice(-300) || "authentication rejected"), startedAt, tokenUsage, warning, "unauthenticated");
    }
    if (result.code === 0 && combined.includes(probe.expectedText)) {
      const entry = this.writeAuthenticatedCache(version, tokenUsage, warning);
      return this.readyHealth({
        version,
        detail: warning ? `authenticated through persisted CLI session; ${warning}` : "authenticated through persisted CLI session",
        checkedAt: nowIso(),
        evidence: "persisted_cli_session",
        confidence: "high",
        lastAuthenticatedAt: entry.verifiedAt,
        cacheExpiresAt: entry.expiresAt,
        probeTokenUsage: tokenUsage,
        probeWarning: warning,
      });
    }
    const category = this.cfg.classifyError?.(result.code, result.stderr) ?? "provider_process";
    return this.unreadyProbeHealth(version, `${category}: ${redactString((result.stderr || result.stdout).slice(-300))}`, startedAt, tokenUsage, warning);
  }

  private unreadyProbeHealth(
    version: string,
    detail: string,
    checkedAt: string,
    tokenUsage: number | null,
    warning: string | null,
    status: ProviderHealth["status"] = "degraded",
  ): ProviderHealth {
    return {
      id: this.cfg.id,
      status,
      authenticated: false,
      version,
      detail,
      checkedAt,
      executableReady: true,
      authenticationReady: false,
      providerAvailable: status !== "missing",
      usageStatus: "UNKNOWN",
      authenticationEvidence: "live_probe",
      authenticationConfidence: "low",
      lastAuthenticatedAt: null,
      cacheExpiresAt: null,
      probeTokenUsage: tokenUsage,
      probeWarning: warning,
    };
  }

  private collectProcess(command: string, args: string[], stdin: string, cwd: string, timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
    return new Promise((resolve) => {
      let child: ChildLike;
      try {
        child = this.spawn(command, args, { cwd, env: this.env });
      } catch (e) {
        resolve({ code: null, stdout: "", stderr: String(e), timedOut: false });
        return;
      }
      let stdout = "";
      let stderr = "";
      let settled = false;
      const done = (r: { code: number | null; stdout: string; stderr: string; timedOut: boolean }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(r);
      };
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        done({ code: null, stdout, stderr, timedOut: true });
      }, timeoutMs);
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
      child.on("error", (err) => done({ code: null, stdout, stderr: err.message, timedOut: false }));
      child.on("close", (code) => done({ code, stdout, stderr, timedOut: false }));
      if (child.stdin) {
        child.stdin.write(stdin);
        child.stdin.end();
      }
    });
  }

  /**
   * Local-estimate usage only (spec §11): a CLI does not expose an exact balance.
   * Real usage signals are surfaced during execute() via parseUsageWarning and
   * fed to the UsageManager by the orchestrator. We never fabricate a percentage.
   */
  async getUsageState(): Promise<UsageState> {
    const health = await this.healthCheck();
    return {
      provider: this.cfg.id,
      status: health.status === "missing" ? "UNAVAILABLE" : "UNKNOWN",
      estimatedRemainingPercent: null,
      source: "unknown",
      confidence: "low",
      resetAt: null,
      warning: health.status === "missing" ? "provider executable missing" : null,
      updatedAt: nowIso(),
    };
  }

  async *execute(request: AgentExecutionRequest): AsyncIterable<AgentEvent> {
    const at = () => nowIso();
    const mk = (e: Omit<AgentEvent, "executionId" | "at">): AgentEvent => ({
      ...e,
      executionId: request.executionId,
      at: at(),
    });

    if (request.signal?.aborted) {
      yield mk({ type: "cancelled", message: "aborted before start" });
      return;
    }

    const { args, stdin } = this.cfg.buildArgs(request);
    // Full prompt = system role + neutral context. Sent via stdin to avoid argv limits.
    const input = stdin ?? `${request.systemPrompt}\n\n${request.prompt}\n`;

    let child: ChildLike;
    try {
      child = this.spawn(this.cfg.executable, args, {
        cwd: request.workingDirectory,
        env: this.env,
      });
    } catch (e) {
      yield mk({ type: "error", message: redactString(String(e)), errorCategory: "provider_process" });
      return;
    }
    this.active.set(request.executionId, child);

    if (child.stdin) {
      child.stdin.write(input);
      child.stdin.end();
    }

    // Bridge callback-style child events into an async queue.
    const queue: AgentEvent[] = [];
    let resolveNext: (() => void) | null = null;
    let done = false;
    let stderrBuf = "";
    let stdoutBuf = "";

    const push = (e: AgentEvent) => {
      queue.push(e);
      resolveNext?.();
      resolveNext = null;
    };

    const onAbort = () => child.kill("SIGTERM");
    request.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => child.kill("SIGKILL"), request.timeoutMs);

    // Finalize only after stdout/stderr have fully ended AND the process closed,
    // so error classification sees the complete stderr (not a race).
    let endedOut = false;
    let endedErr = false;
    let closeCode: number | null = null;
    let gotClose = false;
    let erroredOut = false;
    const seenUsage = new Set<string>();

    const scanUsage = (chunk: string, fromErr: boolean) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (!line) continue;
        const usage = this.cfg.parseUsageWarning?.(line);
        if (usage && !seenUsage.has(line)) {
          seenUsage.add(line);
          push(mk({ type: "usage_warning", message: fromErr ? redactString(line) : "usage signal", usage }));
        }
      }
    };

    const maybeFinalize = () => {
      if (erroredOut || !gotClose || !endedOut || !endedErr) return;
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
      this.active.delete(request.executionId);
      if (request.signal?.aborted) {
        push(mk({ type: "cancelled", message: "execution cancelled" }));
      } else if (closeCode === 0) {
        push(mk({ type: "completed", raw: stdoutBuf.trim() }));
      } else {
        const category = this.cfg.classifyError?.(closeCode, stderrBuf) ?? "provider_process";
        push(mk({ type: "error", message: redactString(stderrBuf.slice(-500)), errorCategory: category }));
      }
      done = true;
      resolveNext?.();
    };

    child.stdout.on("data", (d: Buffer) => {
      const s = d.toString();
      stdoutBuf += s;
      scanUsage(s, false);
    });
    child.stdout.on("end", () => {
      endedOut = true;
      maybeFinalize();
    });
    child.stderr.on("data", (d: Buffer) => {
      const s = d.toString();
      stderrBuf += s;
      scanUsage(s, true);
    });
    child.stderr.on("end", () => {
      endedErr = true;
      maybeFinalize();
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      erroredOut = true;
      push(mk({ type: "error", message: redactString(err.message), errorCategory: "provider_process" }));
      done = true;
      resolveNext?.();
    });
    child.on("close", (code) => {
      gotClose = true;
      closeCode = code;
      // Real processes emit child 'close' only after stdio streams have ended, so
      // buffers are already complete. As a backstop (e.g. a killed process whose
      // streams never 'end'), force completion on the next tick.
      setImmediate(() => {
        endedOut = true;
        endedErr = true;
        maybeFinalize();
      });
    });

    yield mk({ type: "started", message: `${this.cfg.executable} ${args.join(" ")}` });

    // Drain the queue until the process closes.
    for (;;) {
      while (queue.length > 0) {
        yield queue.shift()!;
      }
      if (done) break;
      await new Promise<void>((r) => (resolveNext = r));
    }
    while (queue.length > 0) yield queue.shift()!;
  }

  async cancel(executionId: string): Promise<void> {
    this.active.get(executionId)?.kill("SIGTERM");
    this.active.delete(executionId);
  }
}

interface CachedReadiness {
  status: "authenticated";
  verifiedAt: string;
  expiresAt: string;
  evidence: "persisted_cli_session";
  confidence: "high" | "medium" | "low";
  tokenUsage: number | null;
  warning: string | null;
}
