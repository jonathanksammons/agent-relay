import { describe, it, expect, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { GitManager } from "@agent-relay/git-manager";

async function newRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ar-git-"));
  const run = (args: string[]) => spawnSync("git", args, { cwd: dir });
  run(["init"]);
  run(["config", "user.email", "test@example.com"]);
  run(["config", "user.name", "Test"]);
  run(["commit", "--allow-empty", "-m", "init"]);
  return dir;
}

describe("git manager", () => {
  let dir: string;
  let git: GitManager;

  beforeEach(async () => {
    dir = await newRepo();
    git = new GitManager(dir);
  });

  it("detects a repository", async () => {
    expect(await git.isRepository()).toBe(true);
    expect(await new GitManager(tmpdir()).isRepository()).toBe(false);
  });

  it("reports dirty working tree and pre-existing changes", async () => {
    await writeFile(join(dir, "user.txt"), "user change");
    const status = await git.status();
    expect(status.clean).toBe(false);
    expect(status.changedFiles).toContain("user.txt");
    expect(await git.isDirty()).toBe(true);
  });

  it("creates a run branch", async () => {
    const name = await git.createRunBranch("agent-relay/run-123");
    expect(name).toBe("agent-relay/run-123");
    expect(await git.currentBranch()).toBe("agent-relay/run-123");
  });

  it("creates and restores checkpoints", async () => {
    await writeFile(join(dir, "a.txt"), "v1");
    const c1 = await git.checkpointCommit("checkpoint 1");
    await writeFile(join(dir, "a.txt"), "v2-broken");
    const c2 = await git.checkpointCommit("checkpoint 2");
    expect(c1).not.toBe(c2);

    await git.restoreCheckpoint(c1);
    expect(await git.headCommit()).toBe(c1);
    const changed = await git.changedSince(c1);
    expect(changed).toHaveLength(0);
  });

  it("returns HEAD when there is nothing to checkpoint", async () => {
    const head = await git.headCommit();
    const cp = await git.checkpointCommit("noop");
    expect(cp).toBe(head);
  });

  it("safely stashes dirty changes", async () => {
    await writeFile(join(dir, "b.txt"), "scratch");
    const ref = await git.safeStash("ar stash");
    expect(ref).toBeTruthy();
    expect((await git.status()).clean).toBe(true);
  });
});
