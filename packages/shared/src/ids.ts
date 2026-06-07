import { randomUUID } from "node:crypto";

/** Prefix-tagged, sortable-ish unique identifiers for durable records. */
export type IdPrefix =
  | "run"
  | "task"
  | "ac" // acceptance criterion
  | "exec"
  | "evt"
  | "finding"
  | "transfer"
  | "cmd"
  | "vres"
  | "ckpt"
  | "audit"
  | "perm"
  | "dec"
  | "art"
  | "msg"
  | "proj"
  | "daemon"
  | "lock"
  | "op";

/**
 * Generate a durable unique id of the form `<prefix>_<uuid>`.
 * UUID v4 keeps ids globally unique across machines and resumed runs.
 */
export function newId(prefix: IdPrefix): string {
  return `${prefix}_${randomUUID()}`;
}
