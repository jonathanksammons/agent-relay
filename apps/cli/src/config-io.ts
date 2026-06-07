import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { parseConfig, defaultConfig, type AgentRelayConfig } from "@agent-relay/core";

export function agentRelayDir(repoPath: string): string {
  return join(repoPath, ".agent-relay");
}
export function configPath(repoPath: string): string {
  return join(agentRelayDir(repoPath), "config.yaml");
}

export async function loadConfig(repoPath: string): Promise<AgentRelayConfig> {
  const p = configPath(repoPath);
  if (!existsSync(p)) return defaultConfig();
  const text = await readFile(p, "utf8");
  return parseConfig(parse(text));
}

const DEFAULT_VERIFIERS_COMMENT = `# Agent Relay configuration. See docs/configuration.md.
# Verifiers are deterministic, provider-independent checks. Examples:
# verifiers:
#   - id: typecheck
#     command: pnpm
#     args: ["typecheck"]
#     kind: typecheck
#     required: true
#     timeoutSeconds: 300
#   - id: tests
#     command: pnpm
#     args: ["test"]
#     kind: unit_test
#     required: true
#     timeoutSeconds: 600
`;

export async function writeDefaultConfig(repoPath: string): Promise<string> {
  const dir = agentRelayDir(repoPath);
  await mkdir(join(dir, "reports"), { recursive: true });
  const p = configPath(repoPath);
  if (!existsSync(p)) {
    const cfg = defaultConfig();
    await writeFile(p, DEFAULT_VERIFIERS_COMMENT + "\n" + stringify(cfg));
  }
  return p;
}
