import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateProviders } from "../src/validate-providers.js";

describe("provider validation command", () => {
  it("dry-run reports normalized task, safe args, and no provider call result", async () => {
    const reportRoot = await mkdtemp(join(tmpdir(), "ar-provider-validation-"));
    const { report, reportPath } = await validateProviders({
      mode: "dry-run",
      provider: "both",
      keepTemp: false,
      verbose: true,
      reportRoot,
    });
    expect(reportPath).toContain(reportRoot);
    expect(report.live).toBeNull();
    expect(JSON.stringify(report)).toContain("validation_add");
    expect(JSON.stringify(report)).toContain("claude");
    expect(JSON.stringify(report)).toContain("codex");
  });
});
