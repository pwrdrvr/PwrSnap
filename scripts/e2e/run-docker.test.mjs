import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const wrapper = fileURLToPath(new URL("./run-docker.sh", import.meta.url));
// Exercise macOS's Bash 3.2 even when a newer Bash is on PATH.
const wrapperBash = process.platform === "darwin" ? "/bin/bash" : "bash";
const legacyImage = "pwrsnap-e2e:local";
const testTitle = "one-shot failure probe";
const diagnostic = "Playwright diagnostic before the summary";
const summary = "summary one\nsummary two\nsummary three\n";

function withDockerFixture(check) {
  const dir = mkdtempSync(join(tmpdir(), "pwrsnap-docker-wrapper-"));
  try {
    const repo = join(dir, "repo");
    const bin = join(dir, "bin");
    const stage = join(dir, "stage");
    const imageLog = join(dir, "images");
    const buildLog = join(dir, "build-args");
    const shellEnv = join(dir, "container-env");
    const dockerfile = join(repo, "scripts/e2e/Dockerfile.e2e");
    const pin = join(repo, "rust-toolchain.toml");
    mkdirSync(bin);
    mkdirSync(join(repo, "scripts/e2e"), { recursive: true });
    mkdirSync(join(repo, "apps/desktop"), { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(dockerfile, "FROM node:24.22-bookworm\n");
    writeFileSync(pin, '[toolchain]\nchannel = "1.100.1"\n');
    writeFileSync(imageLog, legacyImage + "\n");

    // Model the image tags Docker has locally and execute the wrapper's
    // actual container command, mapping its /work mount to the staged tree.
    writeFileSync(join(bin, "docker"), `#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const log = process.env.FIXTURE_IMAGES;
const hasImage = (tag) => readFileSync(log, "utf8").split("\\n").includes(tag);
switch (args[0]) {
  case "images":
    if (hasImage(args[2])) console.log("fixture-image");
    break;
  case "version":
    console.log("linux/arm64");
    break;
  case "image":
    console.log({ "{{.Os}}": "linux", "{{.Architecture}}": "arm64", "{{.Variant}}": "" }[args[3]]);
    break;
  case "build":
    writeFileSync(process.env.FIXTURE_BUILD_ARGS, JSON.stringify(args));
    appendFileSync(log, args[args.indexOf("-t") + 1] + "\\n");
    break;
  case "run": {
    const [tag, shell, flag, command] = args.slice(-4);
    if (!hasImage(tag) || shell !== "bash" || flag !== "-lc" ||
        !args.includes(process.env.FIXTURE_STAGE + ":/work")) process.exit(98);
    const run = spawnSync(shell, ["-c", command], {
      stdio: "inherit",
      env: { ...process.env, BASH_ENV: process.env.FIXTURE_SHELL_ENV },
    });
    process.exit(run.status ?? 98);
  }
  default:
    process.exit(98);
}
`, { mode: 0o755 });
    writeFileSync(shellEnv, `cd() {
  if [[ "$1" == /work ]]; then builtin cd "$FIXTURE_STAGE"; else builtin cd "$@"; fi
}
`);
    writeFileSync(join(bin, "xvfb-run"), `#!/usr/bin/env bash
[[ "$1" == --auto-servernum ]] || exit 98
shift
exec "$@"
`, { mode: 0o755 });
    writeFileSync(join(bin, "pnpm"), `#!/usr/bin/env bash
case "$*" in
  'install --frozen-lockfile=false'|'build:native'|'--filter @pwrsnap/desktop build') exit 0 ;;
  'exec playwright test -c playwright.config.ts -g ${testTitle} --workers 1 --retries 0 --reporter list'|\
  'exec playwright test -c playwright.config.ts -g ${testTitle} --workers 1 --retries 0 --reporter line')
    printf '%s\\n' '${diagnostic}' >&2
    printf '%s' '${summary}'
    exit "$FIXTURE_TEST_EXIT" ;;
  *) exit 98 ;;
esac
`, { mode: 0o755 });

    function run(testExit = 0, args = []) {
      const result = spawnSync(wrapperBash, [wrapper, "--stage", stage, "--test", testTitle, ...args], {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: [bin, process.env.PATH].join(delimiter),
          FIXTURE_IMAGES: imageLog,
          FIXTURE_BUILD_ARGS: buildLog,
          FIXTURE_STAGE: stage,
          FIXTURE_SHELL_ENV: shellEnv,
          FIXTURE_TEST_EXIT: String(testExit),
        },
      });
      expect(result.error).toBeUndefined();
      return result;
    }
    check({
      run,
      repo,
      dockerfile,
      pin,
      images: () => readFileSync(imageLog, "utf8").trim().split("\n"),
      buildArgs: () => JSON.parse(readFileSync(buildLog, "utf8")),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === "win32")("Docker E2E wrapper", () => {
  test.each([
    ["without --platform", []],
    ["with --platform", ["--platform", "linux/arm64"]],
  ])("forwards the Docker build arguments %s", (_label, platformArgs) => {
    withDockerFixture(({ run, repo, dockerfile, buildArgs }) => {
      const result = run(0, ["--build", "--image", legacyImage, ...platformArgs]);
      expect(result.status, result.stderr).toBe(0);
      expect(buildArgs()).toEqual([
        "build", ...platformArgs, "-f", realpathSync(dockerfile), "-t", legacyImage, realpathSync(repo),
      ]);
    });
  });

  test("builds a fresh default image for each Dockerfile or toolchain change", () => {
    withDockerFixture(({ run, dockerfile, pin, images }) => {
      function expectImages(count) {
        const result = run();
        expect(result.status, result.stderr).toBe(0);
        expect(images()).toHaveLength(count);
      }

      expectImages(2);
      expectImages(2);
      writeFileSync(dockerfile, "FROM node:24.23-bookworm\n");
      expectImages(3);
      writeFileSync(pin, '[toolchain]\nchannel = "1.100.2"\n');
      expectImages(4);
      expect(new Set(images()).size).toBe(4);

      const explicit = run(0, ["--image", legacyImage]);
      expect(explicit.status, explicit.stderr).toBe(0);
      expect(images()).toHaveLength(4);
    });
  });

  test("returns Playwright's exit status and streams diagnostics for a one-shot failure", () => {
    withDockerFixture(({ run }) => {
      const result = run(23);
      expect(result.stderr).toContain(diagnostic);
      expect(result.stdout).toContain(summary);
      expect(result.status).toBe(23);
    });
  });
});
