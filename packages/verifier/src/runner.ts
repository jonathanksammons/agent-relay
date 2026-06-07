import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { VerificationResult } from "@agent-relay/protocol";
import { newId, nowIso } from "@agent-relay/shared";
import { reduceLog, summarizeStream, type ReducedLog } from "./log-reduction.js";

export interface CommandSpec {
  id: string;
  command: string;
  args?: string[];
  cwd: string;
  /** Only these env vars are passed through (allowlist), plus PATH essentials. */
  envAllowlist?: string[];
  timeoutSeconds?: number;
  expectedExitCode?: number;
  /** Directory to write full logs into. */
  logDir?: string;
}

export interface RunOutcome {
  result: VerificationResult;
  reduced: ReducedLog;
}

// Always-needed env on Windows for resolving executables (spec §3/§18 platform).
const ESSENTIAL_ENV = ["PATH", "Path", "PATHEXT", "SystemRoot", "windir", "TEMP", "TMP", "COMSPEC", "HOME", "USERPROFILE"];

/** Quote a single argument for cmd.exe. Wraps in double quotes when needed and
 * doubles embedded quotes. Sufficient for typical verifier args. */
function winQuote(arg: string): string {
  if (arg.length > 0 && !/[\s"^&|<>()%!]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

function buildWindowsCommandLine(command: string, args: string[]): string {
  return [winQuote(command), ...args.map(winQuote)].join(" ");
}

function buildEnv(allowlist: string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [...ESSENTIAL_ENV, ...allowlist]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

/**
 * Deterministic command runner (spec §13). Independent of both AI providers.
 * Captures full logs to disk, returns a reduced summary, and never throws on a
 * non-zero exit — failure is data, not an exception.
 */
export async function runCommand(spec: CommandSpec, signal?: AbortSignal): Promise<RunOutcome> {
  const startedAt = nowIso();
  const start = Date.now();
  const timeoutMs = (spec.timeoutSeconds ?? 300) * 1000;
  const expected = spec.expectedExitCode ?? 0;

  return await new Promise<RunOutcome>((resolve) => {
    // On Windows we must use a shell so `.cmd` shims (pnpm/npm) resolve, but
    // `shell:true` concatenates args without escaping. So we build a single
    // properly-quoted command line and pass no args array. On POSIX we spawn
    // directly (no shell) to avoid any escaping pitfalls.
    const isWin = process.platform === "win32";
    const child = isWin
      ? spawn(buildWindowsCommandLine(spec.command, spec.args ?? []), [], {
          cwd: spec.cwd,
          env: buildEnv(spec.envAllowlist ?? []),
          shell: true,
          windowsHide: true,
        })
      : spawn(spec.command, spec.args ?? [], {
          cwd: spec.cwd,
          env: buildEnv(spec.envAllowlist ?? []),
          shell: false,
          windowsHide: true,
        });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      child.kill("SIGKILL");
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (d) => (stdout += d.toString()));
    child.stderr?.on("data", (d) => (stderr += d.toString()));

    const finalize = async (exitCode: number | null) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const completedAt = nowIso();
      const durationMs = Date.now() - start;

      const status: VerificationResult["status"] = timedOut
        ? "timeout"
        : aborted
          ? "error"
          : exitCode === expected
            ? "passed"
            : "failed";
      const failed = status === "failed" || status === "timeout" || status === "error";
      const reduced = reduceLog(stdout, stderr, failed);

      let fullLogPath: string | null = null;
      if (spec.logDir) {
        try {
          await mkdir(spec.logDir, { recursive: true });
          fullLogPath = join(spec.logDir, `${spec.id}-${newId("cmd").slice(0, 12)}.log`);
          await writeFile(
            fullLogPath,
            `# command: ${spec.command} ${(spec.args ?? []).join(" ")}\n# cwd: ${spec.cwd}\n# exit: ${exitCode}\n# status: ${status}\n\n=== STDOUT ===\n${stdout}\n\n=== STDERR ===\n${stderr}\n`,
          );
        } catch {
          fullLogPath = null;
        }
      }

      const result: VerificationResult = {
        commandId: spec.id,
        command: `${spec.command} ${(spec.args ?? []).join(" ")}`.trim(),
        exitCode,
        startedAt,
        completedAt,
        durationMs,
        stdoutSummary: summarizeStream(stdout),
        stderrSummary: summarizeStream(stderr),
        fullLogPath,
        status,
      };
      resolve({ result, reduced });
    };

    child.on("error", (err) => {
      stderr += `\n[spawn error] ${err.message}`;
      void finalize(null);
    });
    child.on("close", (code) => void finalize(code));
  });
}
