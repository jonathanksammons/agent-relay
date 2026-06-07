/**
 * Repeated-failure-signature detection (spec §13). When the same normalized
 * failure recurs without meaningful change, the repair loop must stop and escalate
 * to the alternate failure analyst, then eventually BLOCK the task.
 */
export interface FailureTrackerOptions {
  /** Repeats of the same signature before we declare a loop. */
  loopThreshold: number;
}

export interface FailureVerdict {
  count: number;
  isLoop: boolean;
  recommendation: "retry" | "escalate_alternate_analyst" | "block_task";
}

export class FailureTracker {
  private readonly counts = new Map<string, number>();
  constructor(private readonly opts: FailureTrackerOptions = { loopThreshold: 2 }) {}

  /** Record a failure signature and get the recommended action. */
  record(signature: string | null): FailureVerdict {
    if (!signature) {
      return { count: 0, isLoop: false, recommendation: "retry" };
    }
    const count = (this.counts.get(signature) ?? 0) + 1;
    this.counts.set(signature, count);

    if (count >= this.opts.loopThreshold + 2) {
      return { count, isLoop: true, recommendation: "block_task" };
    }
    if (count >= this.opts.loopThreshold) {
      return { count, isLoop: true, recommendation: "escalate_alternate_analyst" };
    }
    return { count, isLoop: false, recommendation: "retry" };
  }

  /** Reset after a meaningful diff change so a genuine new attempt isn't penalized. */
  reset(signature?: string): void {
    if (signature) this.counts.delete(signature);
    else this.counts.clear();
  }

  count(signature: string): number {
    return this.counts.get(signature) ?? 0;
  }
}
