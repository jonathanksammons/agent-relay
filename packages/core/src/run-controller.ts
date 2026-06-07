import type { Store, RunRecord } from "@agent-relay/persistence";
import type { AgentId, AgentRole, RunState } from "@agent-relay/protocol";
import { type Logger, nullLogger } from "@agent-relay/shared";
import { assertTransition, isTerminal } from "./state-machine.js";

/**
 * Persists every state transition BEFORE the next action is taken (spec §5).
 * On crash, the last durable state is authoritative and the daemon resumes from
 * it. Possibly-destructive operations are never auto-replayed by this layer.
 */
export class RunController {
  constructor(
    private readonly store: Store,
    private readonly log: Logger = nullLogger,
  ) {}

  get(runId: string): RunRecord {
    const run = this.store.getRun(runId);
    if (!run) throw new Error(`run not found: ${runId}`);
    return run;
  }

  transition(
    runId: string,
    next: RunState,
    opts: {
      reason: string;
      activeAgent?: AgentId | null;
      activeRole?: AgentRole | null;
      taskId?: string | null;
      checkpointRef?: string | null;
      eventIds?: string[];
    },
  ): RunRecord {
    const run = this.get(runId);
    assertTransition(run.state, next);
    this.store.applyTransition({
      runId,
      priorState: run.state,
      nextState: next,
      reason: opts.reason,
      activeAgent: opts.activeAgent,
      activeRole: opts.activeRole,
      taskId: opts.taskId,
      checkpointRef: opts.checkpointRef,
      eventIds: opts.eventIds,
    });
    this.log.info("state_transition", {
      runId,
      from: run.state,
      to: next,
      reason: opts.reason,
      activeAgent: opts.activeAgent ?? run.activeAgent ?? undefined,
      activeRole: opts.activeRole ?? run.activeRole ?? undefined,
    });
    return this.get(runId);
  }

  isTerminal(runId: string): boolean {
    return isTerminal(this.get(runId).state);
  }
}
