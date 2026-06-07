import { spawn } from "node:child_process";
import { AgentRelayError } from "@agent-relay/shared";

export interface GitExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface WorkingTreeStatus {
  branch: string;
  clean: boolean;
  /** Paths with staged/unstaged/untracked changes. */
  changedFiles: string[];
  ahead: number;
  behind: number;
}

/**
 * Git safety + checkpointing (spec §14). The manager NEVER pushes, force-pushes,
 * rewrites history, or merges by default. It records and preserves pre-existing
 * user changes separately from Agent Relay's own checkpoints.
 */
export class GitManager {
  constructor(private readonly repoPath: string) {}

  private exec(args: string[]): Promise<GitExecResult> {
    return new Promise((resolve) => {
      const child = spawn("git", args, {
        cwd: this.repoPath,
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d.toString()));
      child.stderr.on("data", (d) => (stderr += d.toString()));
      child.on("error", (e) => resolve({ code: 127, stdout, stderr: stderr + e.message }));
      child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    });
  }

  private async execOrThrow(args: string[]): Promise<string> {
    const r = await this.exec(args);
    if (r.code !== 0) {
      throw new AgentRelayError("git", `git ${args.join(" ")} failed (${r.code}): ${r.stderr.trim()}`, {
        details: { args, code: r.code },
      });
    }
    return r.stdout.trim();
  }

  async isRepository(): Promise<boolean> {
    const r = await this.exec(["rev-parse", "--is-inside-work-tree"]);
    return r.code === 0 && r.stdout.trim() === "true";
  }

  /** Initialize ONLY when explicitly requested by config/caller (spec §14). */
  async init(): Promise<void> {
    await this.execOrThrow(["init"]);
  }

  async currentBranch(): Promise<string> {
    return this.execOrThrow(["rev-parse", "--abbrev-ref", "HEAD"]);
  }

  async status(): Promise<WorkingTreeStatus> {
    const porcelain = await this.execOrThrow(["status", "--porcelain=v1", "--branch"]);
    const lines = porcelain.split("\n");
    let branch = "HEAD";
    let ahead = 0;
    let behind = 0;
    const changedFiles: string[] = [];
    for (const line of lines) {
      if (line.startsWith("## ")) {
        const head = line.slice(3);
        branch = head.split("...")[0]!.trim();
        const aheadM = /ahead (\d+)/.exec(head);
        const behindM = /behind (\d+)/.exec(head);
        if (aheadM) ahead = Number(aheadM[1]);
        if (behindM) behind = Number(behindM[1]);
      } else if (line.trim()) {
        changedFiles.push(line.slice(3).trim());
      }
    }
    return { branch, clean: changedFiles.length === 0, changedFiles, ahead, behind };
  }

  async isDirty(): Promise<boolean> {
    return !(await this.status()).clean;
  }

  /** Create + checkout an Agent Relay run branch. */
  async createRunBranch(name: string): Promise<string> {
    await this.execOrThrow(["checkout", "-b", name]);
    return name;
  }

  async checkout(ref: string): Promise<void> {
    await this.execOrThrow(["checkout", ref]);
  }

  /** Capture the current diff (optionally against a ref). */
  async diff(ref?: string): Promise<string> {
    const args = ["diff"];
    if (ref) args.push(ref);
    const r = await this.exec(args);
    return r.stdout;
  }

  async headCommit(): Promise<string> {
    return this.execOrThrow(["rev-parse", "HEAD"]);
  }

  /**
   * Create a local checkpoint commit of all changes. Returns the commit SHA.
   * Uses `--no-verify` is intentionally NOT used; hooks run normally.
   */
  async checkpointCommit(message: string): Promise<string> {
    await this.execOrThrow(["add", "-A"]);
    const status = await this.status();
    if (status.clean) {
      // Nothing to commit; return current HEAD as the checkpoint.
      return this.headCommit();
    }
    await this.execOrThrow(["commit", "-m", message]);
    return this.headCommit();
  }

  /** Safe stash of current changes; returns the stash ref or null if nothing to stash. */
  async safeStash(message: string): Promise<string | null> {
    const before = await this.status();
    if (before.clean) return null;
    await this.execOrThrow(["stash", "push", "--include-untracked", "-m", message]);
    const list = await this.execOrThrow(["stash", "list"]);
    return list.split("\n")[0]?.split(":")[0] ?? "stash@{0}";
  }

  /** Restore a checkpoint commit (hard reset to it on the current branch). */
  async restoreCheckpoint(commit: string): Promise<void> {
    await this.execOrThrow(["reset", "--hard", commit]);
  }

  async hasConflicts(): Promise<boolean> {
    const r = await this.exec(["diff", "--name-only", "--diff-filter=U"]);
    return r.code === 0 && r.stdout.trim().length > 0;
  }

  /** List files Agent Relay changed since a baseline commit. */
  async changedSince(baseline: string): Promise<string[]> {
    const r = await this.exec(["diff", "--name-only", baseline]);
    if (r.code !== 0) return [];
    return r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  }
}
