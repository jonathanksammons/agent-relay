import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";

export const DAEMON_VERSION = "0.1.0";

export interface DaemonRuntimeInfo {
  daemonId: string;
  pid: number;
  host: string;
  port: number;
  token: string;
  startedAt: string;
  repoPath: string;
  logPath: string;
}

export function daemonDir(repoPath: string): string {
  return join(repoPath, ".agent-relay", "daemon");
}

export function runtimeInfoPath(repoPath: string): string {
  return join(daemonDir(repoPath), "daemon.json");
}

export function pidPath(repoPath: string): string {
  return join(daemonDir(repoPath), "daemon.pid");
}

export function logPath(repoPath: string): string {
  return join(daemonDir(repoPath), "daemon.log");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function readRuntimeInfo(repoPath: string): Promise<DaemonRuntimeInfo | null> {
  const p = runtimeInfoPath(repoPath);
  if (!existsSync(p)) return null;
  return JSON.parse(await readFile(p, "utf8")) as DaemonRuntimeInfo;
}

export async function writeRuntimeInfo(info: DaemonRuntimeInfo): Promise<void> {
  await mkdir(daemonDir(info.repoPath), { recursive: true });
  await writeFile(runtimeInfoPath(info.repoPath), JSON.stringify(info, null, 2), "utf8");
  await writeFile(pidPath(info.repoPath), String(info.pid), "utf8");
}

export async function removeRuntimeInfo(repoPath: string): Promise<void> {
  await rm(runtimeInfoPath(repoPath), { force: true });
  await rm(pidPath(repoPath), { force: true });
}
