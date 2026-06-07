import type { ReviewFinding, RoleTransfer, TaskDefinition } from "@agent-relay/protocol";

/**
 * Compact, task-specific context bundle (spec §6). We never send a whole run
 * transcript to an agent. Certain sections are PROTECTED and must never be
 * summarized away: explicit user constraints, acceptance criteria, known
 * regressions, destructive-action restrictions, unresolved critical findings.
 */

export interface ContextSources {
  goal: string;
  acceptanceCriteria: Array<{ id: string; description: string }>;
  permanentConstraints: string[];
  architectureDecisions: string[];
  currentTask: TaskDefinition;
  relevantFiles: Array<{ path: string; summary: string }>;
  latestDiff: string;
  latestErrors: string;
  unresolvedFindings: ReviewFinding[];
  priorAttempts: string[];
  roleTransfer?: RoleTransfer | null;
}

export interface ContextBundle {
  text: string;
  approxTokens: number;
  truncated: boolean;
}

interface Section {
  title: string;
  body: string;
  protected: boolean;
  /** Lower = trimmed first when over budget. */
  priority: number;
}

const CHARS_PER_TOKEN = 4; // rough estimate

function approxTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function buildContextBundle(
  sources: ContextSources,
  maxTokens = 6000,
): ContextBundle {
  const criticalFindings = sources.unresolvedFindings.filter(
    (f) => f.severity === "critical" || (f.severity === "high" && f.blocking),
  );

  const sections: Section[] = [
    { title: "GOAL", body: sources.goal, protected: true, priority: 100 },
    {
      title: "ACCEPTANCE CRITERIA",
      body: sources.acceptanceCriteria.map((c) => `- [${c.id}] ${c.description}`).join("\n"),
      protected: true,
      priority: 99,
    },
    {
      title: "PERMANENT CONSTRAINTS (never violate)",
      body: sources.permanentConstraints.map((c) => `- ${c}`).join("\n"),
      protected: true,
      priority: 98,
    },
    {
      title: "UNRESOLVED CRITICAL FINDINGS",
      body:
        criticalFindings
          .map((f) => `- [${f.findingId}] (${f.severity}) ${f.file}: ${f.requiredChange}`)
          .join("\n") || "(none)",
      protected: true,
      priority: 97,
    },
    {
      title: "CURRENT TASK",
      body: `id: ${sources.currentTask.taskId}\ntitle: ${sources.currentTask.title}\nobjective: ${sources.currentTask.objective}\nallowedPaths: ${sources.currentTask.allowedPaths.join(", ") || "(any in repo)"}\nforbiddenPaths: ${sources.currentTask.forbiddenPaths.join(", ") || "(none)"}\nrequiredChecks: ${sources.currentTask.requiredChecks.join(", ") || "(none)"}`,
      protected: true,
      priority: 96,
    },
    ...(sources.roleTransfer
      ? [
          {
            title: "ROLE TRANSFER HANDOFF",
            body: `from ${sources.roleTransfer.fromAgent} -> ${sources.roleTransfer.toAgent}\nstatus: ${sources.roleTransfer.currentStatus}\ncompleted: ${sources.roleTransfer.completedWork.join("; ")}\nremaining: ${sources.roleTransfer.remainingWork.join("; ")}\nknownFailures: ${sources.roleTransfer.knownFailures.join("; ")}\ncheckpoint: ${sources.roleTransfer.checkpointRef ?? "(none)"}`,
            protected: true,
            priority: 95,
          },
        ]
      : []),
    {
      title: "LATEST TEST/BUILD ERRORS",
      body: sources.latestErrors || "(none)",
      protected: true, // known regressions must survive
      priority: 90,
    },
    {
      title: "ARCHITECTURE DECISIONS",
      body: sources.architectureDecisions.map((d) => `- ${d}`).join("\n") || "(none)",
      protected: false,
      priority: 60,
    },
    {
      title: "RELEVANT FILES",
      body:
        sources.relevantFiles.map((f) => `### ${f.path}\n${f.summary}`).join("\n\n") || "(none)",
      protected: false,
      priority: 50,
    },
    {
      title: "LATEST DIFF",
      body: sources.latestDiff || "(none)",
      protected: false,
      priority: 40,
    },
    {
      title: "PRIOR ATTEMPTS FOR THIS TASK",
      body: sources.priorAttempts.map((a, i) => `attempt ${i + 1}: ${a}`).join("\n") || "(none)",
      protected: false,
      priority: 30,
    },
  ];

  const render = (secs: Section[]) =>
    secs.map((s) => `== ${s.title} ==\n${s.body}`).join("\n\n");

  let truncated = false;
  let working = [...sections];

  // Trim non-protected sections (lowest priority first) until within budget.
  while (approxTokens(render(working)) > maxTokens) {
    const trimmable = working
      .filter((s) => !s.protected)
      .sort((a, b) => a.priority - b.priority);
    if (trimmable.length === 0) break;
    const victim = trimmable[0]!;
    const idx = working.indexOf(victim);
    const budgetLeft = maxTokens - approxTokens(render(working.filter((s) => s !== victim)));
    if (budgetLeft > 50) {
      // Summarize victim down to fit instead of dropping entirely.
      const maxChars = Math.max(0, budgetLeft * CHARS_PER_TOKEN - 100);
      working[idx] = {
        ...victim,
        body: victim.body.slice(0, maxChars) + "\n...[summarized]",
      };
      truncated = true;
      break;
    } else {
      working = working.filter((s) => s !== victim);
      truncated = true;
    }
  }

  const text = render(working);
  return { text, approxTokens: approxTokens(text), truncated };
}
