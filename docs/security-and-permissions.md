# Security & permissions

## Permission engine (`packages/core/src/permissions.ts`)

Every command is classified: `safe_read`, `repository_write`, `local_build_test`,
`dependency_install`, `destructive_repo`, `external_network`, `remote_git`, `deployment`,
`secret_access`, `infrastructure`, `unknown`. Each class maps to `allow | deny | require_approval`
from config.

Autonomous default profile:

- **allow:** repo read/edit, local build/test/lint, local branch, local commits, project-local
  dependency installs.
- **require_approval:** destructive file changes, remote push, merge, package publish.
- **deny:** deploy, secret mutation, infrastructure apply.
- **unknown / external network:** never inherit broad permission → `require_approval`.

So ordinary implementation, testing, local commits, and role switching never prompt. Only
genuinely dangerous or outward-facing side effects pause.

## Indirect-action guard

`evaluateCommandDeep` unwraps one shell layer (`bash -c`, `pwsh -Command`, `cmd /c`, …) and
re-classifies the payload, taking the **more restrictive** decision. The orchestrator cannot be
tricked into running a denied action by wrapping it. Tested in
`packages/core/test/permissions.test.ts`.

## Git safety (`packages/git-manager`)

Never force-pushes, never auto-pushes, never rewrites user history, never merges by default.
Pre-existing user changes are recorded and kept out of rollback logic. Runs prefer a dedicated
branch and clearly identify files Agent Relay changed.

## Secret hygiene

`packages/shared/src/redact.ts` masks secret-named keys and known inline secret shapes
(provider keys, bearer tokens, private-key blocks) in **all** logs and DB writes. Adapters check
only for the **presence** of auth env vars; values are never read or printed. The diagnostic
bundle and `doctor` never print secrets.
