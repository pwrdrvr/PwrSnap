import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDesktop } from "../apps/desktop/scripts/build.mjs";
import { resolveMcpBuildEnv } from "../apps/desktop/scripts/build-mcp.mjs";
import { applyLocalCpuBudgetEnv } from "./check-renderer-bytecode.mjs";
import { runTypedLint } from "./lint-typed.mjs";
import { DEFAULT_LOCAL_CPU_BUDGET } from "./local-cpu-budget.mjs";
import { runOxlint } from "./oxlint.mjs";
import { runVitest } from "./run-vitest.mjs";
import { runMcpTests } from "./test-mcp.mjs";
import { runTypecheck } from "./typecheck.mjs";

const REPOSITORY_ROOT = fileURLToPath(new URL("../", import.meta.url));
const tempDirs = [];

function makeTempDir(prefix) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeBudgetSnapshot(pwragentRoot, profile, grants, capacity = 18) {
  const dir = path.join(pwragentRoot, "runtime", "machine-cpu-budgets");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, `${profile}.json`),
    JSON.stringify({
      version: 1,
      instanceId: `inst-${profile}`,
      profile,
      capacity,
      updatedAt: 1_000,
      grants,
    }),
    "utf8",
  );
}

function cleanBudgetEnv(extra = {}) {
  const env = { ...process.env };
  delete env.CI;
  delete env.VITEST_MAX_WORKERS;
  delete env.OXLINT_THREADS;
  delete env.PWRAGENT_CPU_BUDGET;
  delete env.PWRAGENT_THREAD_ID;
  delete env.PWRAGENT_BACKEND;
  delete env.ROLLDOWN_WORKER_THREADS;
  delete env.TOKIO_WORKER_THREADS;
  delete env.RAYON_NUM_THREADS;
  delete env.CARGO_BUILD_JOBS;
  delete env.RUST_TEST_THREADS;
  delete env.UV_THREADPOOL_SIZE;
  delete env.GOMAXPROCS;
  return { ...env, ...extra };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("vitest workspace local CPU budget oracle", () => {
  it("applies the active checkout as maxWorkers and thread-pool caps unless overridden or in CI", () => {
    const pwragentRoot = makeTempDir("pwrsnap-vitest-oracle-");
    writeBudgetSnapshot(pwragentRoot, "default", [
      {
        allocationId: "alloc-vitest",
        units: 3,
        deadlineAt: Date.now() + 300_000,
        backend: "claude",
        threadId: "thread-oracle",
        directories: [REPOSITORY_ROOT],
      },
    ]);

    const probe = (extraArgs, extraEnv = {}) => {
      const env = cleanBudgetEnv({ PWRAGENT_HOME: pwragentRoot, ...extraEnv });
      const result = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          [
            `const mod = await import(${JSON.stringify(new URL("../vitest.workspace.ts", import.meta.url).href)});`,
            "const cfg = mod.default;",
            "const shared = cfg.test.projects.find((p) => p.test?.name === 'shared');",
            "console.log(JSON.stringify({",
            "  maxWorkers: cfg.test.maxWorkers ?? null,",
            "  rolldown: shared?.test?.env?.ROLLDOWN_WORKER_THREADS ?? null,",
            "  tokio: shared?.test?.env?.TOKIO_WORKER_THREADS ?? null,",
            "  rayon: shared?.test?.env?.RAYON_NUM_THREADS ?? null,",
            "  cargoJobs: shared?.test?.env?.CARGO_BUILD_JOBS ?? null,",
            "  rustTestThreads: shared?.test?.env?.RUST_TEST_THREADS ?? null,",
            "  uv: shared?.test?.env?.UV_THREADPOOL_SIZE ?? null,",
            "  go: process.env.GOMAXPROCS ?? null,",
            "}));",
          ].join(" "),
          "--",
          "vitest",
          ...extraArgs,
        ],
        { cwd: REPOSITORY_ROOT, env, encoding: "utf8" },
      );
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout.trim());
    };

    const expectedDefault = Math.min(DEFAULT_LOCAL_CPU_BUDGET, Math.max(1, os.availableParallelism()));
    const emptyRoot = makeTempDir("pwrsnap-vitest-empty-");

    expect(probe([])).toEqual({
      maxWorkers: 3,
      rolldown: "3",
      tokio: "3",
      rayon: "3",
      cargoJobs: "3",
      rustTestThreads: "3",
      uv: "3",
      go: "3",
    });

    // Explicitly identified thread without its own grant falls back to the 4-CPU default
    // rather than inheriting another thread's directory grant.
    expect(probe([], { PWRAGENT_BACKEND: "claude", PWRAGENT_THREAD_ID: "unreserved-thread" })).toEqual({
      maxWorkers: expectedDefault,
      rolldown: String(expectedDefault),
      tokio: String(expectedDefault),
      rayon: String(expectedDefault),
      cargoJobs: String(expectedDefault),
      rustTestThreads: String(expectedDefault),
      uv: String(Math.min(4, expectedDefault)),
      go: String(expectedDefault),
    });

    // Without any checkout snapshot, local runs default to 4 CPUs capped to host parallelism.
    expect(probe([], { PWRAGENT_HOME: emptyRoot })).toEqual({
      maxWorkers: expectedDefault,
      rolldown: String(expectedDefault),
      tokio: String(expectedDefault),
      rayon: String(expectedDefault),
      cargoJobs: String(expectedDefault),
      rustTestThreads: String(expectedDefault),
      uv: String(Math.min(4, expectedDefault)),
      go: String(expectedDefault),
    });

    // Larger active grant scales workers up to granted units while keeping UV_THREADPOOL_SIZE <= 4.
    writeBudgetSnapshot(emptyRoot, "default", [
      {
        allocationId: "alloc-heavy",
        units: 8,
        deadlineAt: Date.now() + 300_000,
        backend: "claude",
        threadId: "thread-heavy",
        directories: [REPOSITORY_ROOT],
      },
    ]);
    expect(probe([], { PWRAGENT_HOME: emptyRoot })).toEqual({
      maxWorkers: 8,
      rolldown: "8",
      tokio: "8",
      rayon: "8",
      cargoJobs: "8",
      rustTestThreads: "8",
      uv: "4",
      go: "8",
    });

    // Explicit CLI flag and VITEST_MAX_WORKERS override maxWorkers.
    expect(probe(["--maxWorkers=7"]).maxWorkers).toBeNull();
    expect(probe([], { VITEST_MAX_WORKERS: "6" }).maxWorkers).toBeNull();

    // CI never applies local CPU caps.
    expect(probe([], { CI: "true" })).toEqual({
      maxWorkers: null,
      rolldown: null,
      tokio: null,
      rayon: null,
      cargoJobs: null,
      rustTestThreads: null,
      uv: null,
      go: null,
    });
  });
});

describe("entrypoint wrapper CPU budget oracles", () => {
  it("caps run-vitest, oxlint, lint-typed, typecheck, build, mcp, and renderer-bytecode locally and leaves CI uncapped", () => {
    const pwragentRoot = makeTempDir("pwrsnap-wrappers-oracle-");
    writeBudgetSnapshot(pwragentRoot, "default", [
      {
        allocationId: "alloc-six",
        units: 6,
        deadlineAt: Date.now() + 300_000,
        backend: "codex",
        threadId: "t-six",
        directories: [REPOSITORY_ROOT],
      },
    ]);
    const localEnv = cleanBudgetEnv({ PWRAGENT_HOME: pwragentRoot });
    const ciEnv = cleanBudgetEnv({ PWRAGENT_HOME: pwragentRoot, CI: "true" });

    // 1. run-vitest
    const vitestRun = vi.fn(() => ({ status: 0 }));
    expect(runVitest(["--project", "shared"], { env: localEnv, spawnSync: vitestRun })).toBe(0);
    expect(vitestRun.mock.calls[0][2].env.CARGO_BUILD_JOBS).toBe("6");
    expect(vitestRun.mock.calls[0][2].env.RUST_TEST_THREADS).toBe("6");
    expect(vitestRun.mock.calls[0][2].env.ROLLDOWN_WORKER_THREADS).toBe("6");
    expect(vitestRun.mock.calls[0][2].env.UV_THREADPOOL_SIZE).toBe("4");

    const vitestCi = vi.fn(() => ({ status: 0 }));
    expect(runVitest([], { env: ciEnv, spawnSync: vitestCi })).toBe(0);
    expect(vitestCi.mock.calls[0][2].env.CARGO_BUILD_JOBS).toBeUndefined();

    // 2. oxlint (lint:syntax)
    const oxlintRun = vi.fn(() => ({ status: 0 }));
    expect(runOxlint(".oxlintrc.json", ["scripts"], { env: localEnv, spawnSync: oxlintRun })).toBe(0);
    expect(oxlintRun.mock.calls[0][1]).toContain("--threads");
    expect(oxlintRun.mock.calls[0][1][oxlintRun.mock.calls[0][1].indexOf("--threads") + 1]).toBe("6");

    const oxlintExplicitFlag = vi.fn(() => ({ status: 0 }));
    expect(runOxlint(".oxlintrc.json", ["scripts"], {
      env: localEnv,
      extraArgs: ["--threads=2"],
      spawnSync: oxlintExplicitFlag,
    })).toBe(0);
    expect(oxlintExplicitFlag.mock.calls[0][1].filter((arg) => arg.startsWith("--threads"))).toEqual(["--threads=2"]);

    const oxlintCi = vi.fn(() => ({ status: 0 }));
    expect(runOxlint(".oxlintrc.json", ["scripts"], { env: ciEnv, spawnSync: oxlintCi })).toBe(0);
    expect(oxlintCi.mock.calls[0][1]).not.toContain("--threads");

    // 3. lint-typed (splits 6 CPUs -> 3 oxlint threads + 3 GOMAXPROCS)
    const typedRun = vi.fn(() => ({ status: 0 }));
    expect(runTypedLint([], { env: localEnv, spawnSync: typedRun })).toBe(0);
    expect(typedRun.mock.calls[0][1][typedRun.mock.calls[0][1].indexOf("--threads") + 1]).toBe("3");
    expect(typedRun.mock.calls[0][2].env.GOMAXPROCS).toBe("3");

    const typedOverride = vi.fn(() => ({ status: 0 }));
    expect(runTypedLint([], {
      env: { ...localEnv, OXLINT_THREADS: "5", GOMAXPROCS: "7" },
      spawnSync: typedOverride,
    })).toBe(0);
    expect(typedOverride.mock.calls[0][1][typedOverride.mock.calls[0][1].indexOf("--threads") + 1]).toBe("5");
    expect(typedOverride.mock.calls[0][2].env.GOMAXPROCS).toBe("7");

    // 4. typecheck
    const tscRun = vi.fn(() => ({ status: 0 }));
    expect(runTypecheck([], { env: localEnv, spawnSync: tscRun })).toBe(0);
    expect(tscRun).toHaveBeenCalledTimes(2);
    for (const [, args, options] of tscRun.mock.calls) {
      expect(args).toContain("--checkers");
      expect(args[args.indexOf("--checkers") + 1]).toBe("6");
      expect(options.env.GOMAXPROCS).toBe("6");
    }

    const tscOverride = vi.fn(() => ({ status: 0 }));
    expect(runTypecheck(["--checkers", "2"], {
      env: { ...localEnv, GOMAXPROCS: "2" },
      spawnSync: tscOverride,
    })).toBe(0);
    expect(tscOverride.mock.calls[0][1].filter((arg) => arg === "--checkers")).toHaveLength(1);
    expect(tscOverride.mock.calls[0][2].env.GOMAXPROCS).toBe("2");

    const tscCi = vi.fn(() => ({ status: 0 }));
    expect(runTypecheck([], { env: ciEnv, spawnSync: tscCi })).toBe(0);
    expect(tscCi.mock.calls[0][1]).not.toContain("--checkers");
    expect(tscCi.mock.calls[0][2].env.GOMAXPROCS).toBeUndefined();

    // 5. apps/desktop/scripts/build.mjs
    const buildRun = vi.fn(() => ({ status: 0 }));
    expect(buildDesktop([], { env: localEnv, spawnSync: buildRun })).toBe(0);
    expect(buildRun.mock.calls[0][2].env.ROLLDOWN_WORKER_THREADS).toBe("6");
    expect(buildRun.mock.calls[0][2].env.GOMAXPROCS).toBe("6");
    expect(buildRun.mock.calls[0][2].env.CARGO_BUILD_JOBS).toBe("6");

    const buildCi = vi.fn(() => ({ status: 0 }));
    expect(buildDesktop([], { env: ciEnv, spawnSync: buildCi })).toBe(0);
    expect(buildCi.mock.calls[0][2].env.ROLLDOWN_WORKER_THREADS).toBeUndefined();

    // 6. test:mcp and build-mcp
    const mcpTestRun = vi.fn(() => ({ status: 0 }));
    expect(runMcpTests(["--", "--nocapture"], {
      env: localEnv,
      rust: { cargo: "/fixture/cargo", env: localEnv },
      spawnSync: mcpTestRun,
    })).toBe(0);
    expect(mcpTestRun.mock.calls[0][2].env.CARGO_BUILD_JOBS).toBe("6");
    expect(mcpTestRun.mock.calls[0][2].env.RUST_TEST_THREADS).toBe("6");
    expect(mcpTestRun.mock.calls[0][2].env.RAYON_NUM_THREADS).toBe("6");
    expect(mcpTestRun.mock.calls[0][2].env.TOKIO_WORKER_THREADS).toBe("6");
    expect(mcpTestRun.mock.calls[0][1].slice(-2)).toEqual(["--", "--nocapture"]);

    const mcpBuildEnv = resolveMcpBuildEnv(localEnv, REPOSITORY_ROOT);
    expect(mcpBuildEnv.CARGO_BUILD_JOBS).toBe("6");
    expect(mcpBuildEnv.RAYON_NUM_THREADS).toBe("6");
    expect(resolveMcpBuildEnv({ ...localEnv, CARGO_BUILD_JOBS: "2" }, REPOSITORY_ROOT).CARGO_BUILD_JOBS).toBe("2");
    expect(resolveMcpBuildEnv(ciEnv, REPOSITORY_ROOT).CARGO_BUILD_JOBS).toBeUndefined();

    // 7. check-renderer-bytecode
    const bytecodeEnv = { ...localEnv };
    const applied = applyLocalCpuBudgetEnv(bytecodeEnv, REPOSITORY_ROOT);
    expect(applied?.localBudget.units).toBe(6);
    expect(bytecodeEnv.ROLLDOWN_WORKER_THREADS).toBe("6");
    expect(bytecodeEnv.GOMAXPROCS).toBe("6");
    expect(applyLocalCpuBudgetEnv({ ...ciEnv }, REPOSITORY_ROOT)).toBeUndefined();
  });
});
