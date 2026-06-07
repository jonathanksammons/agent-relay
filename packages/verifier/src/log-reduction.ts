import { createHash } from "node:crypto";

/**
 * Reduce huge command logs to agent-sized summaries (spec §13). Extracts failed
 * test names, compiler errors, exception traces, error codes, and file:line
 * references. Full logs stay on disk; only summaries go to agents.
 */

const PATTERNS = {
  failedTest:
    /(?:✗|×|FAIL|failed|not ok)\s+(.+?)(?:$|\n)|●\s+(.+?)(?:\s+›|\n)|✕\s+(.+?)(?:$|\n)/gi,
  compilerError:
    /(?:error TS\d+:|error\[E\d+\]:|error:|SyntaxError:|TypeError:|ReferenceError:).+/gi,
  fileLine: /([\w./\\-]+\.\w+):(\d+)(?::(\d+))?/g,
  exception: /(?:Exception|Error|Traceback)[\s\S]{0,400}/g,
} as const;

export interface ReducedLog {
  failedTests: string[];
  compilerErrors: string[];
  fileReferences: string[];
  summary: string;
  /** Normalized hash for repeated-failure detection. */
  failureSignature: string | null;
}

function uniqueTrimmed(values: string[], max: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    const t = v.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

function collect(re: RegExp, text: string): string[] {
  const out: string[] = [];
  let m: RegExpExecArray | null;
  re.lastIndex = 0;
  while ((m = re.exec(text)) !== null) {
    const captured = m.slice(1).find((g) => g) ?? m[0];
    out.push(captured);
    if (out.length > 500) break;
  }
  return out;
}

/**
 * Normalize a log for signature hashing: strip volatile tokens (timestamps,
 * durations, hex addresses, absolute paths) so the same logical failure hashes
 * identically across attempts.
 */
export function normalizeForSignature(text: string): string {
  return text
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}[.\d]*Z?/g, "<TS>")
    .replace(/\b\d+(?:\.\d+)?\s?(ms|s|seconds|minutes)\b/gi, "<DUR>")
    .replace(/0x[0-9a-f]+/gi, "<ADDR>")
    .replace(/[A-Za-z]:\\[^\s:]+|\/[^\s:]+/g, "<PATH>")
    .replace(/:\d+(?::\d+)?/g, ":<N>")
    .replace(/\s+/g, " ")
    .trim();
}

export function reduceLog(stdout: string, stderr: string, failed: boolean): ReducedLog {
  const combined = `${stdout}\n${stderr}`;
  const failedTests = uniqueTrimmed(collect(PATTERNS.failedTest, combined), 50);
  const compilerErrors = uniqueTrimmed(collect(PATTERNS.compilerError, combined), 50);
  const fileReferences = uniqueTrimmed(collect(PATTERNS.fileLine, combined), 50);

  const parts: string[] = [];
  if (failedTests.length) parts.push(`Failed tests (${failedTests.length}):\n- ${failedTests.join("\n- ")}`);
  if (compilerErrors.length)
    parts.push(`Errors (${compilerErrors.length}):\n- ${compilerErrors.join("\n- ")}`);
  if (!parts.length) {
    // Fall back to the tail of stderr/stdout.
    const tail = (stderr.trim() || stdout.trim()).split("\n").slice(-15).join("\n");
    parts.push(tail);
  }
  const summary = parts.join("\n\n").slice(0, 4000);

  let failureSignature: string | null = null;
  if (failed) {
    const signatureBasis = normalizeForSignature(
      [...compilerErrors, ...failedTests].join("\n") || combined.slice(-2000),
    );
    failureSignature = createHash("sha256").update(signatureBasis).digest("hex").slice(0, 16);
  }

  return { failedTests, compilerErrors, fileReferences, summary, failureSignature };
}

export function summarizeStream(text: string, maxChars = 2000): string {
  if (text.length <= maxChars) return text;
  const head = text.slice(0, Math.floor(maxChars * 0.3));
  const tail = text.slice(-Math.floor(maxChars * 0.7));
  return `${head}\n...[truncated ${text.length - maxChars} chars]...\n${tail}`;
}
