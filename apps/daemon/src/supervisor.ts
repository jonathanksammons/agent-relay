import { join } from "node:path";
import { Store } from "@agent-relay/persistence";
import { GitManager } from "@agent-relay/git-manager";
import { UsageManager } from "@agent-relay/usage-manager";
import { Orchestrator, parseConfig } from "@agent-relay/core";
import { createClaudeProvider } from "@agent-relay/provider-claude";
import { createCodexProvider } from "@agent-relay/provider-codex";
import type { AgentProvider, AgentId } from "@agent-relay/protocol";
import { createLogger, type Logger } from "@agent-relay/shared";

/**
 * Thin supervisor around the tested Orchestrator (spec §5: "The daemon must recover
 * interrupted runs after restart"). It does NOT auto-replay non-idempotent steps —
 * it resumes from the last durable RunState, which the Orchestrator advances safely.
 *
 * This is intentionally minimal; the orchestration intelligence lives in
 * `@agent-relay/core` and is exercised by the end-to-end test.
 */
export class Supervisor {
  private readonly log: Logger;
  constructor(
    private readonly repoPath: string,
    private readonly dbPath: string,
    logger?: Logger,
  ) {
    this.log = logger ?? createLogger({ level: "info" });
  }

  private providers(): Map<AgentId, AgentProvider> {
    const m = new Map<AgentId, AgentProvider>();
    m.set("claude", createClaudeProvider());
    m.set("codex", createCodexProvider());
    return m;
  }

  /** Resume every non-terminal run found in the database. */
  async resumeAll(): Promise<void> {
    const store = Store.open(this.dbPath);
    try {
      const runs = store.listResumableRuns();
      this.log.info("daemon_resume", { count: runs.length } as never);
      for (const run of runs) {
        const config = parseConfig(run.config);
        const usage = new UsageManager(config.usage.thresholds as never);
        usage.setManualMode("claude", config.usage.claude.mode);
        usage.setManualMode("codex", config.usage.codex.mode);
        const git = new GitManager(this.repoPath);
        const orch = new Orchestrator({
          store,
          providers: this.providers(),
          usage,
          git,
          config,
          repoPath: this.repoPath,
          logger: this.log,
          cooldownPath: join(this.repoPath, ".agent-relay", "provider-cooldowns.json"),
        });
        await orch.run(run.id);
      }
    } finally {
      store.close();
    }
  }
}
