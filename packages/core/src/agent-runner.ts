import type {
  AgentProvider,
  AgentExecutionRequest,
  AgentRole,
  ProtocolMessageName,
  UsageState,
} from "@agent-relay/protocol";
import { validateRawMessage } from "@agent-relay/protocol";
import { newId, type Logger, nullLogger } from "@agent-relay/shared";

export interface AgentRunResult<T = unknown> {
  ok: boolean;
  value?: T;
  raw: string;
  /** True if the structured output failed validation even after one repair. */
  protocolFailed: boolean;
  errorCategory?: string;
  usageSignals: Array<Partial<UsageState>>;
  events: number;
}

export interface AgentRunParams {
  provider: AgentProvider;
  role: AgentRole;
  expected: ProtocolMessageName;
  runId: string;
  taskId: string | null;
  prompt: string;
  systemPrompt: string;
  workingDirectory: string;
  allowedCommands: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  onEvent?: (type: string, message?: string, data?: unknown) => void;
}

/**
 * Run one agent execution and validate its structured output. On validation
 * failure, issue exactly ONE structured repair request (spec §7). Arbitrary text
 * is never parsed as a trusted command.
 */
export async function runAgent<T = unknown>(
  params: AgentRunParams,
  log: Logger = nullLogger,
): Promise<AgentRunResult<T>> {
  const usageSignals: Array<Partial<UsageState>> = [];
  let events = 0;

  const drain = async (prompt: string): Promise<{ raw: string; errorCategory?: string }> => {
    const request: AgentExecutionRequest = {
      executionId: newId("exec"),
      runId: params.runId,
      taskId: params.taskId,
      role: params.role,
      prompt,
      systemPrompt: params.systemPrompt,
      workingDirectory: params.workingDirectory,
      allowedCommands: params.allowedCommands,
      expectedOutput: params.expected,
      timeoutMs: params.timeoutMs ?? 120_000,
      ...(params.signal ? { signal: params.signal } : {}),
    };
    let raw = "";
    let errorCategory: string | undefined;
    for await (const ev of params.provider.execute(request)) {
      events++;
      params.onEvent?.(ev.type, ev.message, ev.data);
      if (ev.usage) usageSignals.push(ev.usage);
      if (ev.type === "completed" && ev.raw) raw = ev.raw;
      if (ev.type === "error") errorCategory = ev.errorCategory ?? "provider_process";
      if (ev.type === "cancelled") errorCategory = "provider_cancelled";
    }
    return errorCategory ? { raw, errorCategory } : { raw };
  };

  // First attempt.
  const first = await drain(params.prompt);
  if (first.errorCategory) {
    return {
      ok: false,
      raw: first.raw,
      protocolFailed: false,
      errorCategory: first.errorCategory,
      usageSignals,
      events,
    };
  }

  const v1 = validateRawMessage(params.expected, first.raw);
  if (v1.ok) {
    return { ok: true, value: v1.value as T, raw: first.raw, protocolFailed: false, usageSignals, events };
  }

  // One structured repair attempt.
  log.warn("protocol_validation_failed_retrying", {
    provider: params.provider.id,
    role: params.role,
    errors: v1.errors,
  });
  const repairPrompt = `${params.prompt}\n\n--- VALIDATION REPAIR REQUIRED ---\n${v1.repairHint}`;
  const second = await drain(repairPrompt);
  if (second.errorCategory) {
    return {
      ok: false,
      raw: second.raw,
      protocolFailed: true,
      errorCategory: second.errorCategory,
      usageSignals,
      events,
    };
  }
  const v2 = validateRawMessage(params.expected, second.raw);
  if (v2.ok) {
    return { ok: true, value: v2.value as T, raw: second.raw, protocolFailed: false, usageSignals, events };
  }

  return { ok: false, raw: second.raw, protocolFailed: true, usageSignals, events };
}
