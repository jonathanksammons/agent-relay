import { describe, it, expect } from "vitest";
import { PermissionEngine, classifyCommand, defaultConfig } from "@agent-relay/core";

const engine = new PermissionEngine(defaultConfig());

describe("permission engine", () => {
  it("allows local build/test commands without approval", () => {
    expect(engine.evaluateCommand("pnpm test").decision).toBe("allow");
    expect(engine.evaluateCommand("pnpm run build").decision).toBe("allow");
    expect(engine.evaluateCommand("tsc --noEmit").decision).toBe("allow");
  });

  it("allows read-only commands", () => {
    expect(engine.evaluateCommand("git status").decision).toBe("allow");
    expect(engine.evaluateCommand("Get-ChildItem").decision).toBe("allow");
  });

  it("denies deployment and secret mutation", () => {
    expect(engine.evaluateCommand("kubectl apply -f x.yaml").decision).toBe("deny");
    expect(engine.evaluateCommand("vault kv put secret/x").decision).toBe("deny");
  });

  it("requires approval for remote git push", () => {
    expect(engine.evaluateCommand("git push origin main").decision).toBe("require_approval");
  });

  it("requires approval for destructive file changes", () => {
    expect(classifyCommand("rm -rf build")).toBe("destructive_repo");
    expect(engine.evaluateCommand("rm -rf build").decision).toBe("require_approval");
  });

  it("does not let unknown commands inherit broad permission", () => {
    expect(engine.evaluateCommand("some-random-binary --do-stuff").decision).toBe("require_approval");
  });

  it("rejects indirect prohibited actions wrapped in a shell", () => {
    const direct = engine.evaluateCommand("bash -c 'echo hi'");
    // The wrapper itself is unknown; deep eval unwraps and inspects the payload.
    const sneaky = engine.evaluateCommandDeep('bash -c "kubectl apply -f prod.yaml"');
    expect(sneaky.decision).toBe("deny");
    expect(sneaky.classification).toBe("infrastructure");
    const sneaky2 = engine.evaluateCommandDeep("pwsh -Command \"git push --force\"");
    expect(sneaky2.decision).toBe("require_approval");
    void direct;
  });
});
