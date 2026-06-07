/** Typed error categories used across packages for classification & routing. */
export type ErrorCategory =
  | "protocol_validation"
  | "provider_process"
  | "provider_rate_limit"
  | "provider_auth"
  | "provider_timeout"
  | "provider_cancelled"
  | "verification"
  | "git"
  | "permission_denied"
  | "config"
  | "persistence"
  | "internal";

export class AgentRelayError extends Error {
  readonly category: ErrorCategory;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    category: ErrorCategory,
    message: string,
    opts: { retryable?: boolean; details?: Record<string, unknown>; cause?: unknown } = {},
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "AgentRelayError";
    this.category = category;
    this.retryable = opts.retryable ?? false;
    this.details = opts.details;
  }
}

export function isAgentRelayError(e: unknown): e is AgentRelayError {
  return e instanceof AgentRelayError;
}
