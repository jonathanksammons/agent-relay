import { describe, it, expect } from "vitest";
import { tmpdir } from "node:os";
import { mkdtemp, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Store } from "@agent-relay/persistence";
import { defaultConfig } from "@agent-relay/core";
import { createDaemonServer } from "@agent-relay/daemon";
import { main } from "../src/index.js";
import { runDoctor } from "../src/doctor.js";
import { loadConfig, writeDefaultConfig } from "../src/config-io.js";

async function tmpRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ar-cli-"));
  spawnSync("git", ["init"], { cwd: dir });
  return dir;
}

describe("cli", () => {
  it("init scaffolds config and config loads with defaults", async () => {
    const dir = await tmpRepo();
    const code = await main(["init", "--repo", dir]);
    expect(code).toBe(0);
    expect(existsSync(join(dir, ".agent-relay", "config.yaml"))).toBe(true);
    const cfg = await loadConfig(dir);
    expect(cfg.autonomy.humanVerificationMode).toBe("deferred");
    expect(cfg.permissions.deploy).toBe("deny");
  });

  it("start refuses a non-git directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ar-nogit-"));
    const code = await main(["start", "--repo", dir, "--goal", "do something"]);
    expect(code).toBe(2);
  });

  it("doctor returns actionable checks without throwing", async () => {
    const dir = await tmpRepo();
    await writeDefaultConfig(dir);
    const checks = await runDoctor(dir);
    const names = checks.map((c) => c.name);
    expect(names).toContain("Node.js >= 22");
    expect(names).toContain("SQLite (node:sqlite)");
    expect(names.some((n) => n.startsWith("provider:"))).toBe(true);
    // Every failing check carries remediation guidance.
    for (const c of checks) if (!c.ok) expect(c.remediation, c.name).toBeTruthy();
  });

  it("writes a parseable yaml config", async () => {
    const dir = await tmpRepo();
    await writeDefaultConfig(dir);
    const text = await readFile(join(dir, ".agent-relay", "config.yaml"), "utf8");
    expect(text).toContain("humanVerificationMode");
  });

  it("pauses and cancels persisted runs", async () => {
    const dir = await tmpRepo();
    await writeDefaultConfig(dir);
    const daemon = await createDaemonServer({ repoPath: dir, port: 0 });
    const store = Store.open(join(dir, ".agent-relay", "state.sqlite"));
    const projectId = store.upsertProject(dir, "sample");
    const run = store.createRun({ projectId, goal: "control run", config: defaultConfig() });
    store.close();

    try {
      expect(await main(["pause", "--repo", dir, "--run", run.id])).toBe(0);
      let check = Store.open(join(dir, ".agent-relay", "state.sqlite"));
      expect(check.getRun(run.id)?.state).toBe("PAUSED");
      check.close();

      expect(await main(["cancel", "--repo", dir, "--run", run.id])).toBe(0);
      check = Store.open(join(dir, ".agent-relay", "state.sqlite"));
      expect(check.getRun(run.id)?.state).toBe("CANCELLED");
      check.close();
    } finally {
      await daemon.shutdown();
    }
  });
});
