import { describe, it, expect } from "vitest";
import { tmpdir } from "node:os";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { runCommand, reduceLog, normalizeForSignature, FailureTracker } from "@agent-relay/verifier";

describe("log reduction", () => {
  it("extracts compiler errors and computes a stable failure signature", () => {
    const log = `src/a.ts:12:5 - error TS2304: Cannot find name 'foo'.\nsrc/b.ts:3:1 - error TS2552: Cannot find name 'bar'.`;
    const r = reduceLog("", log, true);
    expect(r.compilerErrors.length).toBeGreaterThan(0);
    expect(r.failureSignature).toBeTruthy();
    const r2 = reduceLog("", log, true);
    expect(r2.failureSignature).toBe(r.failureSignature);
  });

  it("normalizes volatile tokens so the same failure hashes identically", () => {
    const a = normalizeForSignature("error at 2024-01-01T00:00:00Z took 12ms /tmp/abc:42");
    const b = normalizeForSignature("error at 2025-12-31T23:59:59Z took 99ms /var/xyz:7");
    expect(a).toBe(b);
  });

  it("extracts failed test names", () => {
    const r = reduceLog("✗ should add numbers\n✗ should subtract", "", true);
    expect(r.failedTests).toContain("should add numbers");
  });
});

describe("failure tracker", () => {
  it("escalates then blocks on repeated identical signatures", () => {
    const t = new FailureTracker({ loopThreshold: 2 });
    expect(t.record("sig").recommendation).toBe("retry");
    expect(t.record("sig").recommendation).toBe("escalate_alternate_analyst");
    expect(t.record("sig").recommendation).toBe("escalate_alternate_analyst");
    expect(t.record("sig").recommendation).toBe("block_task");
  });

  it("resets after meaningful change", () => {
    const t = new FailureTracker({ loopThreshold: 2 });
    t.record("sig");
    t.record("sig");
    t.reset("sig");
    expect(t.record("sig").recommendation).toBe("retry");
  });
});

describe("command runner", () => {
  it("runs a passing command", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ar-verif-"));
    const { result } = await runCommand({
      id: "ok",
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      cwd: dir,
    });
    expect(result.status).toBe("passed");
    expect(result.exitCode).toBe(0);
  });

  it("captures a failing command without throwing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ar-verif-"));
    const { result, reduced } = await runCommand({
      id: "fail",
      command: process.execPath,
      args: ["-e", "console.error('error: boom'); process.exit(1)"],
      cwd: dir,
      logDir: dir,
    });
    expect(result.status).toBe("failed");
    expect(result.exitCode).toBe(1);
    expect(reduced.failureSignature).toBeTruthy();
    expect(result.fullLogPath).toBeTruthy();
  });

  it("times out a long-running command", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ar-verif-"));
    const { result } = await runCommand({
      id: "slow",
      command: process.execPath,
      args: ["-e", "setTimeout(()=>{}, 60000)"],
      cwd: dir,
      timeoutSeconds: 0.001 as unknown as number,
    });
    // timeoutSeconds*1000 rounds to ~1ms; the process is killed.
    expect(["timeout", "error", "failed"]).toContain(result.status);
  });
});
