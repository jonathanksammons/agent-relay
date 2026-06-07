/**
 * Secret redaction used before any persistence or logging.
 * Conservative: it is acceptable to over-redact, never to leak.
 */

const SECRET_KEY_PATTERN =
  /(api[_-]?key|secret|token|password|passwd|authorization|auth[_-]?token|access[_-]?key|private[_-]?key|client[_-]?secret|bearer|cookie|session)/i;

// Common inline secret shapes (provider keys, bearer tokens, etc.).
const INLINE_PATTERNS: Array<{ re: RegExp; replace: string }> = [
  { re: /sk-[A-Za-z0-9_-]{16,}/g, replace: "sk-***REDACTED***" },
  { re: /sk-ant-[A-Za-z0-9_-]{16,}/g, replace: "sk-ant-***REDACTED***" },
  { re: /ghp_[A-Za-z0-9]{20,}/g, replace: "ghp_***REDACTED***" },
  { re: /\bBearer\s+[A-Za-z0-9._-]{12,}/gi, replace: "Bearer ***REDACTED***" },
  {
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replace: "***REDACTED_PRIVATE_KEY***",
  },
];

export const REDACTED = "***REDACTED***";

export function redactString(input: string): string {
  let out = input;
  for (const { re, replace } of INLINE_PATTERNS) out = out.replace(re, replace);
  return out;
}

/** Deep-redact an arbitrary value: secret-named keys are masked, strings scrubbed. */
export function redactValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return redactString(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value as object)) return "[Circular]";
  seen.add(value as object);

  if (Array.isArray(value)) return value.map((v) => redactValue(v, seen));

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY_PATTERN.test(k) ? REDACTED : redactValue(v, seen);
  }
  return out;
}
