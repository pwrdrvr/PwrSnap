import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (name) => readFileSync(resolve(root, name), "utf8");
const ci = read(".github/workflows/ci.yml");
const actionSha = "d416c1c78119b25fe03ee3ef78b75af0d69b10a7";
const workflowJobs = (workflow) => Object.fromEntries(
  [...workflow.matchAll(/^  ([\w-]+):\n([\s\S]*?)(?=^  [\w-]+:\n|$(?![\s\S]))/gm)]
    .map((match) => [match[1], match[2]])
);
const jobs = workflowJobs(ci);

describe("CI dependency cache contract", () => {
  test("the lockfile's package-manager document matches the integrity-pinned pnpm version", () => {
    // pnpm 12 activation can rewrite this document before the frozen install.
    // A stale manager resolution makes completed-tree population reject it.
    const pin = JSON.parse(read("package.json")).packageManager;
    const version = /^pnpm@(\d+\.\d+\.\d+)\+sha512\.[a-f0-9]+$/.exec(pin)?.[1];
    expect(version).toBeDefined();
    const managerDocument = read("pnpm-lock.yaml").split(/^---\s*$/m)[1];
    const resolution = managerDocument.match(
      /packageManagerDependencies:\n      pnpm:\n        specifier: (\S+)\n        version: (\S+)/
    );
    expect(resolution?.slice(1)).toEqual([version, version]);
    expect(managerDocument).toContain(`  pnpm@${version}:`);
  });

  test("the lockfile records the hook metadata emitted by pnpm install", () => {
    const directory = mkdtempSync(join(tmpdir(), "pwrsnap-pnpm-hooks-"));
    try {
      for (const file of ["pnpm-workspace.yaml", ".pnpmfile.cjs", ".pnpmfile-global.cjs"]) {
        copyFileSync(resolve(root, file), join(directory, file));
      }
      if (existsSync(resolve(root, "patches"))) {
        cpSync(resolve(root, "patches"), join(directory, "patches"), { recursive: true });
      }
      // Seed only the package-manager document so pnpm can resolve an empty
      // project with a cold cache and generate the project metadata itself.
      const { packageManager } = JSON.parse(read("package.json"));
      writeFileSync(join(directory, "package.json"), JSON.stringify({ private: true, packageManager }));
      const lockfile = read("pnpm-lock.yaml");
      const [, managerDocument] = lockfile.split(/^---\s*$/m, 2);
      writeFileSync(join(directory, "pnpm-lock.yaml"), `---${managerDocument}`);
      const result = spawnSync("pnpm", [
        "install", "--lockfile-only", "--ignore-scripts", "--offline", "--no-frozen-lockfile"
      ], {
        cwd: directory,
        encoding: "utf8",
        shell: process.platform === "win32",
        env: {
          ...process.env,
          // This synthetic empty project installs no packages, so real
          // workspace patches are unused here; keep strict checking on real installs.
          PNPM_CONFIG_ALLOW_UNUSED_PATCHES: "true",
          PNPM_CONFIG_CACHE_DIR: join(directory, "cache"),
          PNPM_CONFIG_STORE_DIR: join(directory, "store")
        }
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(0);

      const hookMetadata = (lockfile) => lockfile.match(/^(?:pnpmfileChecksum|untrackedPnpmfileReadPackageHook): .+$/gm);
      const generated = readFileSync(join(directory, "pnpm-lock.yaml"), "utf8");
      expect(hookMetadata(lockfile)).toEqual(hookMetadata(generated));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test.each([
    ["install-deps", "lint", "build", "test", "desktop-e2e"],
    ["windows-install-deps", "windows", "windows-e2e"]
  ])("%s produces the exact policy consumed by its fan-out", (producer, ...consumers) => {
    const policy = (job) => {
      const fields = ["node-version", "dependency-cache", "cache-key-suffix", "cache-inputs"];
      return fields.map((field) => job.match(new RegExp(`^          ${field}: (.+)$`, "m"))?.[1]);
    };
    const source = jobs[producer];
    expect(source).toContain("cache-mode: populate");
    expect(source).toContain("dependency-cache: node-modules");
    for (const consumer of consumers) {
      const target = jobs[consumer];
      expect(target).toContain(`needs: [changes, ${producer}]`);
      expect(target.match(/^    runs-on: (.+)$/m)?.[1]).toBe(source.match(/^    runs-on: (.+)$/m)?.[1]);
      expect(policy(target)).toEqual(policy(source));
      if (producer === "windows-install-deps") {
        const sibling = consumer === "windows" ? "windows_e2e" : "windows";
        expect(source).toContain("outputs.windows == 'true' && needs.changes.outputs.windows_e2e == 'true'");
        expect(source).toContain("with: &windows-populate-inputs");
        expect(target).toContain("with: *windows-populate-inputs");
        expect(target).toContain("id: local-deps\n        if: needs.windows-install-deps.result == 'skipped'");
        expect(target).toContain("if: steps.local-deps.outcome == 'skipped' || steps.local-deps.outputs.cache-hit == 'true'");
        expect(target).toContain("outputs." + sibling + " == 'false' && needs.windows-install-deps.result == 'skipped'");
        expect(target).toContain("outputs." + sibling + " == 'true' && needs.windows-install-deps.result == 'success'");
      }
      expect(target).toContain("cache-mode: restore");
      expect(target).toContain('PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false"');
    }
    for (const name of [producer, ...consumers]) {
      expect(jobs[name]).not.toMatch(/lookup-only:|persistent-store-dir:|cache-electron:/);
    }
  });

  test.each(["test", "windows"])("%s exposes pnpm binaries to selected unit tests", (job) => {
    for (const [key, variable] of [["related", "PWRSNAP_RELATED_FILES"], ["unit_scope", "PWRSNAP_UNIT_SCOPE"]]) {
      expect(jobs.changes).toContain(key + ": ${{ steps.classify.outputs." + key + " }}");
      expect(jobs[job]).toContain(variable + ": ${{ needs.changes.outputs." + key + " }}");
    }
    expect(jobs[job]).toContain("run: pnpm exec node scripts/ci/run-unit-selection.mjs");
  });

  test("the standalone FFmpeg job installs dependencies on package cache hits", () => {
    const audio = jobs["recording-audio-ffmpeg"];
    expect(audio).toContain(`uses: pwrdrvr/configure-nodejs@${actionSha}`);
    expect(audio).not.toMatch(/^\s+(?:dependency-cache|cache-mode|lookup-only):/m);
  });

  test("the reviewed action revision binds every invocation and completed cache", () => {
    expect(ci).toContain(`PWRSNAP_DEPENDENCY_CACHE_POLICY: pwrsnap-install-v1-${actionSha}`);
    for (const name of readdirSync(resolve(root, ".github/workflows"))) {
      if (!name.endsWith(".yml")) continue;
      for (const match of read(`.github/workflows/${name}`).matchAll(/uses: pwrdrvr\/configure-nodejs@(\S+)/g)) {
        expect(match[1]).toBe(actionSha);
      }
    }
  });

  test("additional inputs cover install lifecycle code and exclude separately built native helpers", () => {
    const inputs = ci.match(/PWRSNAP_DEPENDENCY_CACHE_INPUTS: \|\n((?:    .+\n)+)/)[1]
      .trim().split("\n").map((line) => line.trim());
    for (const file of [
      ".nvmrc", ".pnpmfile-global.cjs", "scripts/check-node-version.mjs",
      "scripts/lib/cli-entrypoint.mjs", "scripts/linux-sandbox.mjs"
    ]) expect(inputs).toContain(file);
    if (existsSync(resolve(root, "patches"))) {
      for (const patchFile of readdirSync(resolve(root, "patches")).sort()) {
        expect(inputs).toContain(`patches/${patchFile}`);
      }
    }
    expect(inputs.filter((file) => file.startsWith("apps/desktop/native/") ||
      file === "apps/desktop/scripts/build-native.mjs")).toEqual([]);
    for (const file of inputs) expect(existsSync(resolve(root, file))).toBe(true);
    expect(read("pnpm-workspace.yaml")).toContain("packageImportMethod: auto");
  });

  test("Windows consumers build helpers excluded from completed archives", () => {
    expect(jobs.windows).toContain("uses: ./.github/actions/build-ci-native");
    expect(jobs["windows-e2e"]).toContain("uses: ./.github/actions/build-ci-native");
  });

  test("macOS jobs use standard hosted runners and Actions-backed stores", () => {
    const mac = jobs["desktop-e2e-macos"];
    const benchmark = workflowJobs(read(".github/workflows/check-performance.yml"))["paired-compilers"];
    const preview = workflowJobs(read(".github/workflows/preview-build.yml")).preview;
    const release = workflowJobs(read(".github/workflows/release.yml"));
    for (const job of [mac, benchmark, preview, release.prepare, release.sign]) {
      expect(job).toContain("runs-on: macos-26\n");
      expect(job).not.toContain("persistent-store-dir:");
    }
    for (const job of [mac, benchmark, preview, release.prepare]) {
      expect(job).toContain('cache-electron: "true"');
      expect(job).not.toMatch(/dependency-cache:|cache-mode:|lookup-only:/);
    }
    for (const job of [mac, benchmark, preview]) {
      expect(job).not.toContain("github.event.pull_request.head.repo.full_name");
    }
    expect(mac).toContain("if: needs.changes.outputs.macos_e2e == 'true'");
    expect(mac).toContain("needs: changes");
    expect(mac).toContain("uses: ./.github/actions/build-ci-native");
    expect(mac).toContain("lfs: true");
    expect(mac).toContain('PWRSNAP_E2E_DISABLE_GPU: "1"');
    for (const name of readdirSync(resolve(root, ".github/workflows"))) {
      if (!name.endsWith(".yml")) continue;
      expect(read(`.github/workflows/${name}`)).not.toMatch(/^\s*runs-on:.*self-hosted/m);
    }
  });

  test("native workflows install the checkout's Rust before building or checking the relay", () => {
    const setup = "uses: ./.github/actions/setup-rust";
    const build = read(".github/actions/build-ci-native/action.yml");
    const transport = workflowJobs(read(".github/workflows/mcp-transport.yml")).native;
    const release = workflowJobs(read(".github/workflows/release.yml"));
    const preview = workflowJobs(read(".github/workflows/preview-build.yml"));
    const linux = workflowJobs(read(".github/workflows/linux-packaging.yml")).packages;

    expect(read("rust-toolchain.toml")).toMatch(/^channel = "\d+\.\d+\.\d+"$/m);
    const action = read(".github/actions/setup-rust/action.yml");
    expect(action).toContain("https://sh.rustup.rs");
    expect(action).toMatch(/^        rustup toolchain install --no-self-update$/m);

    for (const [job, command] of [
      [build, "node scripts/ci/mcp-host-cache.mjs key"],
      [transport, "rustup component add rustfmt clippy"],
      [release.prepare, "pnpm build:native"],
      [release["windows-prepare"], "node apps/desktop/scripts/package-win.mjs --prepare-only"],
      [preview.preview, "node apps/desktop/scripts/release.mjs --prepare-only"],
      [preview["preview-windows"], "pnpm --filter @pwrsnap/desktop package:win"],
      [linux, "pnpm --filter @pwrsnap/desktop package:linux"],
    ]) {
      expect(job).toContain(setup);
      expect(job).toContain(command);
      expect(job.indexOf(setup)).toBeLessThan(job.indexOf(command));
      expect(job).not.toMatch(/RUSTUP_TOOLCHAIN:|cargo \+\S+/);
    }

    for (const job of [release.prepare, release["windows-prepare"], linux]) {
      expect(job).toContain(`${setup}\n        if: hashFiles('rust-toolchain.toml') != ''`);
    }
    for (const job of Object.values(jobs)) {
      expect(job).not.toContain("RUSTUP_TOOLCHAIN:");
    }
  });

  test("Docker installs the checkout's Rust above the mounted worktree for archived refs", () => {
    const dockerfile = read("scripts/e2e/Dockerfile.e2e");
    expect(dockerfile).toContain("COPY rust-toolchain.toml /rust-toolchain.toml");
    expect(dockerfile).toContain("--default-toolchain none");
    expect(dockerfile).toContain("&& rustup toolchain install --no-self-update");
  });

  test("privileged metadata installation remains uncached with scripts disabled", () => {
    const bot = read(".github/workflows/dependabot-licenses.yml");
    expect(bot).toContain("pnpm install --frozen-lockfile --ignore-scripts");
    expect(bot).not.toMatch(/uses: pwrdrvr\/configure-nodejs@|uses: actions\/cache/);
  });
});

// The aggregate job executes on Ubuntu; this exercises its Bash directly.
describe.skipIf(process.platform === "win32")("Desktop E2E aggregate gate", () => {
  const script = jobs["desktop-e2e-result"].match(/        run: \|\n([\s\S]*)$/)[1]
    .replace(/^          /gm, "");
  const docs = {
    CODE_SELECTED: "false", LINUX_SELECTED: "false", MACOS_SELECTED: "false",
    WINDOWS_SELECTED: "false", WINDOWS_UNIT_SELECTED: "false", INSTALL_RESULT: "skipped",
    WINDOWS_INSTALL_RESULT: "skipped", LINT_RESULT: "skipped", BUILD_RESULT: "skipped", TEST_RESULT: "skipped",
    FFMPEG_SELECTED: "false", FFMPEG_RESULT: "skipped",
    LINUX_RESULT: "skipped", MACOS_RESULT: "skipped", WINDOWS_RESULT: "skipped", WINDOWS_UNIT_RESULT: "skipped",
  };
  test("runs even when the classifier fails or selects documentation only", () => {
    expect(jobs["desktop-e2e-result"]).toMatch(/^    if: always\(\)$/m);
  });
  const scenarios = [
    ["docs-only skips", docs, 0],
    ["unexpected docs-only job failure", { ...docs, TEST_RESULT: "failure" }, 1],
    ["all platforms pass", {}, 0],
    ["both Windows consumers omitted", { WINDOWS_UNIT_SELECTED: "false", WINDOWS_UNIT_RESULT: "skipped",
      WINDOWS_SELECTED: "false", WINDOWS_RESULT: "skipped", WINDOWS_INSTALL_RESULT: "skipped" }, 0],
    ["classifier failed", { CLASSIFIED: "failure" }, 1],
    ...["FFMPEG", "LINUX", "MACOS", "WINDOWS", "WINDOWS_UNIT"].flatMap((os) =>
      ["success", "skipped", "cancelled", "failure", ""].map((result) => [
        os + " outside scope, " + result, { [os + "_SELECTED"]: "false", [os + "_RESULT"]: result,
          ...(os.startsWith("WINDOWS") ? { WINDOWS_INSTALL_RESULT: "skipped" } : {}) }, result === "skipped" ? 0 : 1
      ])
    ),
    ...["LINT_RESULT", "BUILD_RESULT", "TEST_RESULT", "FFMPEG_RESULT", "INSTALL_RESULT", "WINDOWS_INSTALL_RESULT", "LINUX_RESULT", "MACOS_RESULT", "WINDOWS_RESULT", "WINDOWS_UNIT_RESULT"].flatMap((platform) =>
      ["failure", "skipped", "cancelled", ""].map((result) => [
        `${platform} is ${result || "missing"}`, { [platform]: result }, 1
      ])
    )
  ];

  test.each(scenarios)("%s", (_label, results, expectedStatus) => {
    const directory = mkdtempSync(join(tmpdir(), "pwrsnap-e2e-gate-"));
    try {
      const result = spawnSync("bash", ["-c", script], {
        env: {
          ...process.env,
          CLASSIFIED: "success", CODE_SELECTED: "true", INSTALL_RESULT: "success",
          WINDOWS_INSTALL_RESULT: "success", LINT_RESULT: "success", BUILD_RESULT: "success", TEST_RESULT: "success",
          FFMPEG_SELECTED: "true", FFMPEG_RESULT: "success",
          WINDOWS_UNIT_SELECTED: "true", WINDOWS_UNIT_RESULT: "success",
          LINUX_SELECTED: "true", MACOS_SELECTED: "true", WINDOWS_SELECTED: "true",
          LINUX_RESULT: "success",
          MACOS_RESULT: "success",
          WINDOWS_RESULT: "success",
          // Fork PRs now require the same macOS coverage as every other PR.
          IS_FORK_PR: "true",
          GITHUB_STEP_SUMMARY: join(directory, "summary.md"),
          ...results
        },
        encoding: "utf8"
      });
      expect(result.error).toBeUndefined();
      expect(result.stderr).not.toContain("unbound variable");
      expect(result.status, result.stdout + result.stderr).toBe(expectedStatus);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
