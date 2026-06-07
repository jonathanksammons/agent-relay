import { nowIso } from "./time.js";
import { redactValue } from "./redact.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogFields {
  runId?: string;
  taskId?: string;
  executionId?: string;
  provider?: string;
  commandId?: string;
  [key: string]: unknown;
}

export interface Logger {
  child(fields: LogFields): Logger;
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

export interface LoggerOptions {
  level?: LogLevel;
  /** Sink for serialized JSON lines. Defaults to process.stderr. */
  write?: (line: string) => void;
  base?: LogFields;
}

/** Structured JSON logger. Always redacts secrets before emitting. */
export function createLogger(opts: LoggerOptions = {}): Logger {
  const level = opts.level ?? "info";
  const write = opts.write ?? ((line: string) => process.stderr.write(line + "\n"));
  const base = opts.base ?? {};

  function emit(lvl: LogLevel, msg: string, fields?: LogFields): void {
    if (LEVEL_ORDER[lvl] < LEVEL_ORDER[level]) return;
    const record = redactValue({ ts: nowIso(), level: lvl, msg, ...base, ...fields });
    write(JSON.stringify(record));
  }

  return {
    child(fields: LogFields): Logger {
      return createLogger({ level, write, base: { ...base, ...fields } });
    },
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
  };
}

/** Test/quiet logger that discards output. */
export const nullLogger: Logger = createLogger({ level: "error", write: () => {} });
