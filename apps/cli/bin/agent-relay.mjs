#!/usr/bin/env node
// Runtime entry. Uses tsx to execute the TypeScript sources directly so no build
// step is required for local use. Workspace packages resolve via pnpm symlinks.
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const { register } = await import("tsx/esm/api");
const unregister = register();
try {
  const entry = pathToFileURL(join(here, "..", "src", "index.ts")).href;
  const mod = await import(entry);
  const code = await mod.main();
  process.exit(code ?? 0);
} finally {
  unregister();
}
