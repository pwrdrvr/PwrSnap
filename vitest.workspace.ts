// Multi-project Vitest config. Mirrors PwrAgnt's layout: one project
// per logical surface so we can run a focused set in isolation
// (`pnpm vitest --project shared`) and so the renderer project gets
// `environment: "jsdom"` without leaking the DOM globals into Node-
// only suites.
//
// Test files live next to source under `__tests__/` directories, named
// `*.test.ts` / `*.test.tsx`. E2E specs in `apps/desktop/e2e/*.spec.ts`
// run under Playwright (separate `pnpm test:desktop-e2e` script) — they
// are deliberately excluded from this workspace.
//
// Every project loads `apps/desktop/src/test-setup/outbound-fetch-guard.ts`,
// which fails any test that makes a real outbound HTTP request. See that file
// for the rationale and for how to fix a failure.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import {
  buildBudgetThreadEnv,
  hasCliFlag,
  resolveLocalCpuBudget,
} from "./scripts/local-cpu-budget.mjs";

const REPOSITORY_ROOT = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_CPU_BUDGET = resolveLocalCpuBudget({ cwd: REPOSITORY_ROOT });
const BUDGET_THREAD_ENV = LOCAL_CPU_BUDGET
  ? buildBudgetThreadEnv(LOCAL_CPU_BUDGET.units, process.env)
  : {};
if (LOCAL_CPU_BUDGET && !process.env.GOMAXPROCS) {
  // Keep globalSetup and direct Vitest invocations within the thread's CPU checkout.
  process.env.GOMAXPROCS = String(LOCAL_CPU_BUDGET.units);
}
const DEFAULT_MAX_WORKERS =
  LOCAL_CPU_BUDGET
  && !process.env.VITEST_MAX_WORKERS
  && !hasCliFlag(process.argv.slice(2), [
    "--maxWorkers",
    "--max-workers",
    "--fileParallelism",
    "--file-parallelism",
    "--no-file-parallelism",
  ])
    ? LOCAL_CPU_BUDGET.units
    : undefined;
const PROJECT_BUDGET_ENV = Object.keys(BUDGET_THREAD_ENV).length > 0
  ? { env: BUDGET_THREAD_ENV }
  : {};

export default defineConfig({
  test: {
    ...(DEFAULT_MAX_WORKERS !== undefined ? { maxWorkers: DEFAULT_MAX_WORKERS } : {}),
    projects: [
      {
        test: {
          name: "shared",
          ...PROJECT_BUDGET_ENV,
          globals: true,
          environment: "node",
          include: ["packages/shared/src/**/__tests__/**/*.test.ts"],
          setupFiles: ["apps/desktop/src/test-setup/outbound-fetch-guard.ts"]
        }
      },
      {
        test: {
          name: "desktop-main",
          ...PROJECT_BUDGET_ENV,
          globals: true,
          environment: "node",
          // Transform the real discovery engine so its Node imports use the
          // filesystem/process fixtures in codex-discovery-real.test.ts.
          server: { deps: { inline: ["@pwrdrvr/codex-discovery"] } },
          include: [
            "scripts/**/*.test.mjs",
            "packages/pwrsnap/**/__tests__/**/*.test.mjs",
            "apps/desktop/scripts/**/*.test.mjs",
            "apps/desktop/src/main/**/__tests__/**/*.test.ts",
            "apps/desktop/src/preload/**/__tests__/**/*.test.ts",
            "apps/desktop/src/test-setup/**/__tests__/**/*.test.ts"
          ],
          // electron-log-isolation keeps fixture warnings out of the
          // operator's real ~/Library/Logs/PwrSnap/main.log.
          setupFiles: [
            "apps/desktop/src/test-setup/outbound-fetch-guard.ts",
            "apps/desktop/src/test-setup/electron-log-isolation.ts"
          ]
        }
      },
      {
        test: {
          name: "desktop-renderer",
          ...PROJECT_BUDGET_ENV,
          runner: "apps/desktop/src/test-setup/act-warning-runner.ts",
          globals: true,
          environment: "jsdom",
          include: [
            "apps/desktop/src/renderer/src/**/__tests__/**/*.test.{ts,tsx}",
            "apps/desktop/src/renderer/src/**/*.test.{ts,tsx}"
          ],
          // The renderer reaches the network through IPC, so it has no
          // egress `fetch` call site today — but jsdom inherits a live
          // `fetch` from Node, so the guard covers a violation nothing
          // else here would catch.
          setupFiles: [
            "apps/desktop/src/test-setup/outbound-fetch-guard.ts",
            "apps/desktop/src/test-setup/react-act-environment.ts"
          ]
        }
      }
    ]
  }
});
