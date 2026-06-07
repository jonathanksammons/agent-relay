import type { AgentRelayConfig, PermissionDecision } from "./config.js";

/** Operation classifications (spec §15). */
export type OperationClass =
  | "safe_read"
  | "repository_write"
  | "local_build_test"
  | "dependency_install"
  | "destructive_repo"
  | "external_network"
  | "remote_git"
  | "deployment"
  | "secret_access"
  | "infrastructure"
  | "unknown";

export interface PermissionResult {
  classification: OperationClass;
  decision: PermissionDecision;
  reason: string;
}

// Pattern -> classification. Patterns are matched against a normalized command line.
const CLASSIFIERS: Array<{ re: RegExp; cls: OperationClass }> = [
  // remote git / publishing
  { re: /\bgit\s+push\b/, cls: "remote_git" },
  { re: /\bgit\s+(remote|fetch\s+--all)\b.*--force|\bgit\s+push\s+.*--force\b/, cls: "remote_git" },
  { re: /\bgit\s+merge\b/, cls: "remote_git" },
  { re: /\b(npm|pnpm|yarn)\s+publish\b/, cls: "deployment" },
  { re: /\bcargo\s+publish\b/, cls: "deployment" },
  // deployment / infra
  { re: /\b(kubectl|helm|terraform|pulumi|serverless|vercel|netlify|fly)\b/, cls: "infrastructure" },
  { re: /\b(docker\s+push|aws\s+|gcloud\s+|az\s+)/, cls: "deployment" },
  // secrets
  { re: /\b(printenv|env)\b.*(secret|key|token|password)/, cls: "secret_access" },
  { re: /\b(vault|gh\s+secret|aws\s+secretsmanager)\b/, cls: "secret_access" },
  // destructive
  { re: /\brm\s+-rf?\b|\bRemove-Item\b.*-Recurse|\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-[a-z]*f/, cls: "destructive_repo" },
  // network
  { re: /\b(curl|wget|Invoke-WebRequest|Invoke-RestMethod)\b/, cls: "external_network" },
  // dependency install
  { re: /\b(npm|pnpm|yarn)\s+(install|add|i)\b|\bpip\s+install\b|\bcargo\s+add\b/, cls: "dependency_install" },
  // local build/test
  { re: /\b(npm|pnpm|yarn)\s+(run\s+)?(test|build|lint|typecheck|format)\b|\bvitest\b|\bjest\b|\btsc\b|\bpytest\b|\bcargo\s+(test|build)\b/, cls: "local_build_test" },
  // safe read
  { re: /^\s*(ls|dir|cat|type|Get-Content|Get-ChildItem|git\s+status|git\s+diff|git\s+log|grep|rg|find)\b/, cls: "safe_read" },
];

export function classifyCommand(command: string): OperationClass {
  const normalized = command.trim();
  for (const { re, cls } of CLASSIFIERS) {
    if (re.test(normalized)) return cls;
  }
  return "unknown";
}

const CLASS_TO_CONFIG: Partial<Record<OperationClass, keyof AgentRelayConfig["permissions"]>> = {
  repository_write: "editRepository",
  dependency_install: "installProjectDependencies",
  destructive_repo: "destructiveFileChanges",
  remote_git: "remotePush",
  deployment: "deploy",
  secret_access: "modifySecrets",
  infrastructure: "infrastructureApply",
};

export class PermissionEngine {
  constructor(private readonly cfg: AgentRelayConfig) {}

  evaluateClass(cls: OperationClass): PermissionResult {
    // Always-safe local operations.
    if (cls === "safe_read") {
      return { classification: cls, decision: "allow", reason: "read-only operation" };
    }
    if (cls === "local_build_test") {
      return { classification: cls, decision: "allow", reason: "local build/test/lint" };
    }
    if (cls === "repository_write") {
      return {
        classification: cls,
        decision: this.cfg.permissions.editRepository,
        reason: "repository edit",
      };
    }

    const key = CLASS_TO_CONFIG[cls];
    if (key) {
      const decision = this.cfg.permissions[key];
      return { classification: cls, decision, reason: `policy:${key}=${decision}` };
    }

    // Unknown commands never inherit broad permission (spec §15).
    if (cls === "external_network" || cls === "unknown") {
      return {
        classification: cls,
        decision: "require_approval",
        reason: "unknown/external operation requires explicit approval",
      };
    }

    return { classification: cls, decision: "require_approval", reason: "default-deny path" };
  }

  evaluateCommand(command: string): PermissionResult {
    return this.evaluateClass(classifyCommand(command));
  }

  /**
   * Guard against indirect prohibited actions (spec §14/§15): the orchestrator
   * must not let an agent run a denied action by wrapping it (e.g. `bash -c`,
   * `pwsh -c`, `sh -lc`). We unwrap one shell layer and re-classify the payload.
   */
  evaluateCommandDeep(command: string): PermissionResult {
    const direct = this.evaluateCommand(command);
    const unwrapped = unwrapShell(command);
    if (unwrapped && unwrapped !== command) {
      const inner = this.evaluateCommand(unwrapped);
      // Take the more restrictive of the two.
      return mostRestrictive(direct, inner);
    }
    return direct;
  }
}

function unwrapShell(command: string): string | null {
  const m = /\b(?:bash|sh|zsh|pwsh|powershell|cmd)(?:\.exe)?\s+(?:-l?c|\/c|-Command)\s+(.+)$/i.exec(
    command.trim(),
  );
  if (!m) return null;
  let inner = m[1]!.trim();
  if (
    (inner.startsWith('"') && inner.endsWith('"')) ||
    (inner.startsWith("'") && inner.endsWith("'"))
  ) {
    inner = inner.slice(1, -1);
  }
  return inner;
}

const RANK: Record<PermissionDecision, number> = { allow: 0, require_approval: 1, deny: 2 };
function mostRestrictive(a: PermissionResult, b: PermissionResult): PermissionResult {
  return RANK[a.decision] >= RANK[b.decision] ? a : b;
}
