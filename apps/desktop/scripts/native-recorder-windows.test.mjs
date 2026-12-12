import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";

const run = promisify(execFile);
const native = resolve(import.meta.dirname, "..", "native", "recorder");

test("the initial stream and retry use the same required window IDs", async () => {
  const source = await readFile(join(native, "main.swift"), "utf8");
  expect(source).not.toMatch(/excludingApplications:|excludePids/);
  expect(source.match(/SCContentFilter\(/g)).toHaveLength(1);
  expect(source).toContain("let required = Set(req.excludeWindowIds)");
  expect(source).toMatch(/for attempt in 1\.\.\.2 \{[\s\S]*?SCShareableContent\.excludingDesktopWindows[\s\S]*?guard let excluded = recordingExclusions\(\s*windows: content.windows, required: required/);
  expect(source).toContain("SCContentFilter(display: display, excludingWindows: excluded.windows)");
  expect(source).toContain("SCStream(filter: filter, configuration: cfg, delegate: self)");
});

test.skipIf(process.platform !== "darwin")("native exclusions match every subset of a synthetic window list", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pwrsnap-recorder-windows-"));
  try {
    const binary = join(dir, "verify");
    await run("xcrun", ["swiftc", "-parse-as-library", "-o", binary,
      join(native, "window-exclusions.swift"), join(native, "tests", "window-exclusions-model.swift")],
      { timeout: 90_000 });
    const result = await run(binary, [], { timeout: 30_000 });
    expect(result.stdout).toContain("window exclusions: ok");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 125_000);
