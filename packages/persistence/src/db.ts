import { createRequire } from "node:module";

// Load the built-in node:sqlite via createRequire so bundlers/test runners
// (Vite/Vitest) don't try to resolve it as a file. node:sqlite ships with
// Node >=22 and needs no native compilation.
const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
type DatabaseSync = import("node:sqlite").DatabaseSync;

/**
 * Thin wrapper over the built-in node:sqlite driver. Keeping the surface tiny
 * here means the underlying driver (node:sqlite, better-sqlite3, ...) can be
 * swapped without touching repositories.
 */
export interface SqlValue {
  [key: string]: string | number | bigint | null | Uint8Array;
}

export interface Db {
  exec(sql: string): void;
  run(sql: string, params?: ReadonlyArray<unknown>): { changes: number; lastInsertRowid: number | bigint };
  get<T = Record<string, unknown>>(sql: string, params?: ReadonlyArray<unknown>): T | undefined;
  all<T = Record<string, unknown>>(sql: string, params?: ReadonlyArray<unknown>): T[];
  transaction<T>(fn: () => T): T;
  close(): void;
  readonly raw: DatabaseSync;
}

function normalizeParams(params: ReadonlyArray<unknown>): unknown[] {
  // node:sqlite accepts string | number | bigint | null | Uint8Array.
  return params.map((p) => {
    if (p === undefined) return null;
    if (typeof p === "boolean") return p ? 1 : 0;
    return p;
  });
}

export function openDatabase(path: string): Db {
  const raw = new DatabaseSync(path);
  raw.exec("PRAGMA journal_mode = WAL;");
  raw.exec("PRAGMA foreign_keys = ON;");
  raw.exec("PRAGMA busy_timeout = 5000;");

  const db: Db = {
    raw,
    exec(sql: string): void {
      raw.exec(sql);
    },
    run(sql, params = []) {
      const stmt = raw.prepare(sql);
      const r = stmt.run(...(normalizeParams(params) as never[]));
      return { changes: Number(r.changes), lastInsertRowid: r.lastInsertRowid as number };
    },
    get<T = Record<string, unknown>>(sql: string, params: ReadonlyArray<unknown> = []) {
      const stmt = raw.prepare(sql);
      return stmt.get(...(normalizeParams(params) as never[])) as T | undefined;
    },
    all<T = Record<string, unknown>>(sql: string, params: ReadonlyArray<unknown> = []) {
      const stmt = raw.prepare(sql);
      return stmt.all(...(normalizeParams(params) as never[])) as T[];
    },
    transaction<T>(fn: () => T): T {
      raw.exec("BEGIN");
      try {
        const result = fn();
        raw.exec("COMMIT");
        return result;
      } catch (e) {
        raw.exec("ROLLBACK");
        throw e;
      }
    },
    close(): void {
      raw.close();
    },
  };
  return db;
}
