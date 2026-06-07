import { z } from "zod";
import { ProtocolSchemas, type ProtocolMessageName } from "./messages.js";

export interface ValidationSuccess<T> {
  ok: true;
  value: T;
}

export interface ValidationFailure {
  ok: false;
  errors: string[];
  /** Human-readable repair guidance to send back to the agent for one retry. */
  repairHint: string;
}

export type ValidationOutcome<T> = ValidationSuccess<T> | ValidationFailure;

/**
 * Attempt to extract a JSON object from an agent's raw response.
 * Agents sometimes wrap JSON in prose or fenced code blocks; we extract the
 * first balanced top-level object. This never *executes* anything — it only
 * parses text into a candidate object for schema validation.
 */
export function extractJsonCandidate(raw: string): unknown {
  const trimmed = raw.trim();
  // Prefer fenced ```json blocks.
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const body = fence?.[1]?.trim() ?? trimmed;
  try {
    return JSON.parse(body);
  } catch {
    // Fall back to first balanced { ... } region.
    const start = body.indexOf("{");
    if (start === -1) return undefined;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < body.length; i++) {
      const ch = body[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(body.slice(start, i + 1));
          } catch {
            return undefined;
          }
        }
      }
    }
    return undefined;
  }
}

function formatZodErrors(err: z.ZodError): string[] {
  return err.errors.map((e) => `${e.path.join(".") || "(root)"}: ${e.message}`);
}

/** Validate a candidate object against a named protocol schema. */
export function validateMessage<N extends ProtocolMessageName>(
  name: N,
  candidate: unknown,
): ValidationOutcome<z.infer<(typeof ProtocolSchemas)[N]>> {
  const schema = ProtocolSchemas[name] as z.ZodTypeAny;
  const result = schema.safeParse(candidate);
  if (result.success) {
    return { ok: true, value: result.data };
  }
  const errors = formatZodErrors(result.error);
  return {
    ok: false,
    errors,
    repairHint:
      `Your previous response did not match the required ${name} schema. ` +
      `Fix these problems and reply with ONLY a single valid JSON object:\n- ` +
      errors.join("\n- "),
  };
}

/** Validate directly from raw agent text (extract JSON, then schema-validate). */
export function validateRawMessage<N extends ProtocolMessageName>(
  name: N,
  raw: string,
): ValidationOutcome<z.infer<(typeof ProtocolSchemas)[N]>> {
  const candidate = extractJsonCandidate(raw);
  if (candidate === undefined) {
    return {
      ok: false,
      errors: ["no_json_found"],
      repairHint: `No JSON object was found in your response. Reply with ONLY a single valid ${name} JSON object.`,
    };
  }
  return validateMessage(name, candidate);
}
