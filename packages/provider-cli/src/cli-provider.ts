import type {
  AgentEvent,
  AgentExecutionRequest,
  AgentProvider,
  AgentId,
  ProviderCapabilities,
  ProviderHealth,
  UsageState,
} from "@agent-relay/protocol";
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
  /** Extract a usage signal from a single stderr/stdout line, if present. */
  parseUsageWarning?: (line: string) => Partial<UsageState> | null;
  /** Classify a non-zero exit / stderr into an error category. */
  classifyError?: (code: number | null, stderr: string) => string;
  capabilities?: Partial<ProviderCapabilities>;
}

export class CliAgentProvider implements AgentProvider {
  readonly id: string;
  private readonly active = new Map<string, ChildLike>();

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
    const version = await this.tryVersion();
    const authenticated = this.isAuthenticated();
    const status: ProviderHealth["status"] =
      version === null ? "missing" : authenticated ? "ready" : "unauthenticated";
    return {
      id: this.cfg.id,
      status,
      authenticated,
      version,
      detail:
        version === null
          ? `'${this.cfg.executable}' not found on PATH`
          : authenticated
            ? "ready"
            : `authenticated env not detected (${this.cfg.authEnvVars.join("/")})`,
      checkedAt: nowIso(),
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

  /**
   * Local-estimate usage only (spec §11): a CLI does not expose an exact balance.
   * Real usage signals are surfaced during execute() via parseUsageWarning and
   * fed to the UsageManager by the orchestrator. We never fabricate a percentage.
   */
  async getUsageState(): Promise<UsageState> {
    const authenticated = this.isAuthenticated();
    return {
      provider: this.cfg.id,
      status: authenticated ? "UNKNOWN" : "UNAVAILABLE",
      estimatedRemainingPercent: null,
      source: "unknown",
      confidence: "low",
      resetAt: null,
      warning: authenticated ? null : "provider not authenticated",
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
