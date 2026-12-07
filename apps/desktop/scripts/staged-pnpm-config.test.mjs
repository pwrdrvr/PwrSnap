import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { macosProductionDeployArgs, stagedPnpmConfigEnv } from "./staged-pnpm-config.mjs";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const temporaryRoots = [];
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), "pwrsnap-staged-pnpm-"));
  temporaryRoots.push(root);
  return root;
}

test("a prepared stage missing its global hook fails before running the builder", () => {
  expect(() => stagedPnpmConfigEnv(fixtureRoot())).toThrow("Prepared stage is missing its pnpm global hook");
});

test.each(["release.mjs", "package-win.mjs"])("%s carries and selects the staged hook", (scriptName) => {
  const script = readFileSync(new URL(scriptName, import.meta.url), "utf8");
  expect(script).toMatch(/for \(const file of \[[^\]]*"\.pnpmfile-global\.cjs"/);
  expect(script).toContain("env: stagedPnpmConfigEnv(stageDir)");
});

test.skipIf(process.platform === "win32")("macOS production deploy stages a workspace with a patched dev-only tool", () => {
  const root = fixtureRoot();
  const workspace = join(root, "workspace");
  const desktop = join(workspace, "desktop");
  const tool = join(root, "package");
  mkdirSync(desktop, { recursive: true });
  mkdirSync(tool);
  writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "deploy-probe", private: true }));
  writeFileSync(join(tool, "package.json"), JSON.stringify({ name: "probe-build-tool", version: "1.0.0" }));
  writeFileSync(join(tool, "marker.txt"), "original\n");
  const archive = spawnSync("tar", ["-czf", join(workspace, "build-tool.tgz"), "-C", root, "package"], { encoding: "utf8" });
  expect(archive.status, archive.stderr).toBe(0);
  writeFileSync(join(desktop, "package.json"), JSON.stringify({
    name: "@pwrsnap/desktop",
    version: "1.0.0",
    devDependencies: { "probe-build-tool": "file:../build-tool.tgz" }
  }));
  writeFileSync(join(workspace, "pnpm-workspace.yaml"), [
    "packages:",
    "  - desktop",
    "patchedDependencies:",
    "  probe-build-tool@1.0.0: build-tool.patch",
    ""
  ].join("\n"));
  writeFileSync(join(workspace, "build-tool.patch"), [
    "diff --git a/marker.txt b/marker.txt",
    "--- a/marker.txt",
    "+++ b/marker.txt",
    "@@ -1 +1 @@",
    "-original",
    "+patched",
    ""
  ].join("\n"));
  cpSync(join(repoRoot, ".pnpmfile-global.cjs"), join(workspace, ".pnpmfile-global.cjs"));

  function pnpm(args) {
    // Corepack selects the repo's pin before pnpm switches to the fixture.
    // A packageManager field in the fixture would also make pnpm 12 resolve
    // itself as a config dependency from the mirror during offline install.
    return spawnSync("pnpm", ["--dir", workspace, ...args], {
      cwd: repoRoot,
      env: {
        ...process.env,
        ...stagedPnpmConfigEnv(workspace),
        COREPACK_ENABLE_NETWORK: "0",
        pnpm_config_cache_dir: join(root, "cache"),
        pnpm_config_store_dir: join(root, "store"),
        pnpm_config_offline: "true"
      },
      encoding: "utf8",
      timeout: 15_000
    });
  }

  const install = pnpm(["install"]);
  expect(install.status, install.stdout + install.stderr).toBe(0);
  expect(readFileSync(join(desktop, "node_modules/probe-build-tool/marker.txt"), "utf8")).toBe("patched\n");

  const before = pnpm(["deploy", "--filter", "@pwrsnap/desktop", "--prod", "--legacy", join(root, "before")]);
  expect(before.status).not.toBe(0);
  expect(before.stdout + before.stderr).toContain("ERR_PNPM_UNUSED_PATCH");

  const stage = join(root, "stage");
  const after = pnpm(macosProductionDeployArgs(stage));
  expect(after.status, after.stdout + after.stderr).toBe(0);
  expect(JSON.parse(readFileSync(join(stage, "package.json"), "utf8")).name).toBe("@pwrsnap/desktop");
  expect(existsSync(join(stage, "node_modules/probe-build-tool"))).toBe(false);
}, 30_000);

// XDG_CONFIG_HOME isolates the native pnpm config on macOS and Linux. The
// Windows lane still exercises the shared helper and both production callers.
test.skipIf(process.platform === "win32")("pnpm list in a relocated standalone stage suppresses the user's global hook", () => {
  const root = fixtureRoot();
  const preparedStage = join(root, "prepared");
  const restoredStage = join(root, "restored stage with spaces");
  mkdirSync(preparedStage);
  // Outside the workspace, Corepack otherwise selects the machine's default pnpm.
  const { packageManager } = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  writeFileSync(join(preparedStage, "package.json"), JSON.stringify({ name: "staged-pnpm-probe", private: true, packageManager }));
  cpSync(join(repoRoot, ".pnpmfile-global.cjs"), join(preparedStage, ".pnpmfile-global.cjs"));
  renameSync(preparedStage, restoredStage);

  const userHook = join(root, "user.cjs");
  writeFileSync(userHook, 'module.exports = { hooks: { updateConfig() { throw new Error("UNEXPECTED_USER_PNPM_HOOK"); } } };\n');
  const configHome = join(root, "config");
  mkdirSync(join(configHome, "pnpm"), { recursive: true });
  writeFileSync(join(configHome, "pnpm", "config.yaml"), `globalPnpmfile: ${JSON.stringify(userHook)}\n`);

  function list(globalHookEnv) {
    return spawnSync("pnpm", ["list", "--json", "--depth=0"], {
      cwd: restoredStage,
      env: { ...process.env, XDG_CONFIG_HOME: configHome, ...globalHookEnv },
      encoding: "utf8",
      timeout: 15_000
    });
  }

  const before = list({ pnpm_config_global_pnpmfile: "", PNPM_CONFIG_GLOBAL_PNPMFILE: "" });
  expect(before.status).not.toBe(0);
  expect(before.stdout + before.stderr).toContain("UNEXPECTED_USER_PNPM_HOOK");

  const after = list(stagedPnpmConfigEnv(restoredStage));
  expect(after.error).toBeUndefined();
  expect(after.status, after.stdout + after.stderr).toBe(0);
  expect(JSON.parse(after.stdout)[0].name).toBe("staged-pnpm-probe");
});
