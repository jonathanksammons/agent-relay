/** Single source of truth for timestamps. ISO-8601 UTC everywhere. */
export function nowIso(): string {
  return new Date().toISOString();
}

export function isoFrom(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

export function durationMs(startIso: string, endIso: string): number {
  return Date.parse(endIso) - Date.parse(startIso);
}
