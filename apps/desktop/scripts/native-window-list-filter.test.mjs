import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";

const run = promisify(execFile);
const native = resolve(import.meta.dirname, "..", "native", "window-list");
const buildNativeScript = resolve(import.meta.dirname, "build-native.mjs");

test("window-list main.swift and build-native.mjs wire the pure window filter", async () => {
  const [mainSource, buildSource] = await Promise.all([
    readFile(join(native, "main.swift"), "utf8"),
    readFile(buildNativeScript, "utf8")
  ]);
  expect(mainSource).toContain("filterOnScreenWindows(");
  expect(mainSource).toContain("activeDisplayBounds()");
  expect(buildSource).toContain('join(nativeRoot, "window-list", "window-filter.swift")');
});

test.skipIf(process.platform !== "darwin")("native window filter matches oracle across elevated fullscreen and system chrome cases", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pwrsnap-window-filter-"));
  try {
    const binary = join(dir, "verify");
    await run(
      "xcrun",
      [
        "swiftc",
        "-parse-as-library",
        "-o",
        binary,
        join(native, "window-filter.swift"),
        join(native, "tests", "window-filter-model.swift")
      ],
      { timeout: 90_000 }
    );
    const result = await run(binary, [], { timeout: 30_000 });
    expect(result.stdout).toContain("window filter: ok");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 125_000);
