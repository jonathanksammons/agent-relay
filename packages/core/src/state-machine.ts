import type { RunState } from "@agent-relay/protocol";
import { AgentRelayError } from "@agent-relay/shared";

/**
 * Durable orchestrator state machine (spec §5).
 * The transition table is the single authority for legal moves. Every state can
 * move to PAUSED/CANCELLED/FAILED (operator/abnormal control), plus from
 * non-terminal states back from PAUSED on resume.
 */

const TERMINAL: ReadonlySet<RunState> = new Set([
  "COMPLETED",
  "COMPLETED_WITH_DEFERRED_AUDIT",
  "FAILED",
  "CANCELLED",
]);

// Operator/abnormal transitions allowed from any non-terminal state.
const UNIVERSAL_TARGETS: ReadonlySet<RunState> = new Set(["PAUSED", "CANCELLED", "FAILED"]);

const TABLE: Record<RunState, ReadonlySet<RunState>> = {
  CREATED: new Set(["ANALYZING"]),
  ANALYZING: new Set(["PLANNING", "BLOCKED"]),
  PLANNING: new Set(["IMPLEMENTING", "BLOCKED"]),
  IMPLEMENTING: new Set(["VERIFYING", "SWITCHING_AGENT", "BLOCKED"]),
  VERIFYING: new Set(["REVIEWING", "REPAIRING", "SWITCHING_AGENT", "BLOCKED"]),
  REVIEWING: new Set([
    "REPAIRING",
    "IMPLEMENTING", // next task
    "FINAL_VERIFYING",
    "SWITCHING_AGENT",
    "BLOCKED",
  ]),
  REPAIRING: new Set(["VERIFYING", "SWITCHING_AGENT", "BLOCKED"]),
  SWITCHING_AGENT: new Set([
    "IMPLEMENTING",
    "VERIFYING",
    "REVIEWING",
    "REPAIRING",
    "PLANNING",
    "FINAL_VERIFYING",
    "BLOCKED",
  ]),
  FINAL_VERIFYING: new Set([
    "COMPLETED",
    "COMPLETED_WITH_DEFERRED_AUDIT",
    "REPAIRING",
    "BLOCKED",
  ]),
  // Recoverable holding states.
  BLOCKED: new Set(["PLANNING", "IMPLEMENTING", "SWITCHING_AGENT"]),
  PAUSED: new Set([
    "CREATED",
    "ANALYZING",
    "PLANNING",
    "IMPLEMENTING",
    "VERIFYING",
    "REVIEWING",
    "REPAIRING",
    "SWITCHING_AGENT",
    "FINAL_VERIFYING",
    "BLOCKED",
  ]),
  // Terminal.
  COMPLETED: new Set(),
  COMPLETED_WITH_DEFERRED_AUDIT: new Set(),
  FAILED: new Set(),
  CANCELLED: new Set(),
};

export function isTerminal(state: RunState): boolean {
  return TERMINAL.has(state);
}

export function allowedTransitions(from: RunState): RunState[] {
  const base = new Set(TABLE[from]);
  if (!TERMINAL.has(from)) {
    for (const t of UNIVERSAL_TARGETS) base.add(t);
  }
  return [...base];
}

export function canTransition(from: RunState, to: RunState): boolean {
  if (from === to) return false;
  if (TERMINAL.has(from)) return false;
  if (UNIVERSAL_TARGETS.has(to)) return true;
  return TABLE[from].has(to);
}

export function assertTransition(from: RunState, to: RunState): void {
  if (!canTransition(from, to)) {
    throw new AgentRelayError(
      "internal",
      `Illegal state transition: ${from} -> ${to}. Allowed: ${allowedTransitions(from).join(", ") || "(none, terminal)"}`,
      { details: { from, to } },
    );
  }
}
