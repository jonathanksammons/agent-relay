import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Durable, process-shared provider cooldown record. Persisting cooldowns to a
 * small JSON file lets independent processes (the orchestrator and the opt-in
 * `validate-providers` command) agree on when a rate-limited provider becomes
 * available again — so a live validation is not attempted before the reported
 * reset, and a paid call is not wasted (spec: cooldown/reset handling).
 */
export interface PersistedCooldown {
  provider: string;
  category: string;
  /** Provider-reported reset time, if any. */
  resetAt: string | null;
  /** When the provider may be used again. */
  availableAt: string;
  createdAt: string;
}

export function readPersistedCooldowns(path: string): Record<string, PersistedCooldown> {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, PersistedCooldown>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** The active (un-expired) cooldown for a provider, or null. */
export function activePersistedCooldown(
  path: string,
  provider: string,
  now = Date.now(),
): PersistedCooldown | null {
  const entry = readPersistedCooldowns(path)[provider];
  if (!entry) return null;
  return Date.parse(entry.availableAt) > now ? entry : null;
}

export function writePersistedCooldown(path: string, entry: PersistedCooldown): void {
  const all = readPersistedCooldowns(path);
  all[entry.provider] = entry;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(all, null, 2), "utf8");
}

export function clearPersistedCooldown(path: string, provider: string): void {
  if (!existsSync(path)) return;
  const all = readPersistedCooldowns(path);
  if (!(provider in all)) return;
  delete all[provider];
  writeFileSync(path, JSON.stringify(all, null, 2), "utf8");
}
