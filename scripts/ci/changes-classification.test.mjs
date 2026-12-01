import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { portableRendererSpecs } from "../../apps/desktop/playwright.config.ts";
import { classify, scopeEvent } from "./change-scope.mjs";
import { expectedSlices } from "./flake-report.mjs";

// Each fixture lists the jobs that own the path. Adding a second path must
// run the union, including a rename's delete/add pair in either direction.
const matrix = [
  ["AGENTS.md", ""],
  ["apps/desktop/src/main/ai/__tests__/still-sizing/README.md", ""],
  [".agents/skills/example/tool.py", ""],
  ["docs/guide.md", ""],
  ["docs/windows/winget/PwrDrvr.PwrSnap.installer.yaml", "code windows"],
  ["apps/desktop/src/main/__tests__/case.test.ts", "code windows"],
  ["apps/desktop/native/recorder/main.swift", "code macos_e2e"],
  ["apps/desktop/native/verified-file-win/main.cpp", "code windows windows_e2e"],
  ["apps/desktop/src/main/ai/prompts/capture.md", "code windows linux_e2e macos_e2e windows_e2e"],
  ["crates/pwrsnap-mcp/src/main.rs", "code windows linux_e2e macos_e2e windows_e2e transport"],
  ["unmapped/input", "code windows linux_e2e macos_e2e windows_e2e transport"],
];
const jobs = ["code", "windows", "linux_e2e", "macos_e2e", "windows_e2e", "transport"];
it("runs every owning job and expects exactly its reports for mixed changes and renames", () => {
  for (const [a, aJobs] of matrix) for (const [b, bJobs] of matrix) {
    const plan = classify([{ path: a, status: "D" }, { path: b, status: "A" }], { pullRequest: true });
    const expected = new Set((aJobs + " " + bJobs).trim().split(" ").filter(Boolean));
    expect(jobs.filter((job) => plan[job]), a + " -> " + b).toEqual(jobs.filter((job) => expected.has(job)));
    const scope = Object.fromEntries(jobs.map((key) => [key, String(plan[key])]));
    const slices = expectedSlices({ ...scope, code_impacting: scope.code });
    expect(slices).toHaveLength(Number(plan.code) + Number(plan.windows) * 2 +
      Number(plan.linux_e2e) + Number(plan.macos_e2e) + Number(plan.windows_e2e));
  }
});

it("narrows only reviewed PR inputs and keeps deleted paths and unknown helpers on full test discovery", () => {
  const renderer = "apps/desktop/src/renderer/src/features/burst/BurstReview.css";
  const spec = "apps/desktop/e2e/editor-crop-clip.spec.ts";
  const visual = "apps/desktop/e2e/visual-regression.spec.ts";
  const plan = (path, status = "M", pullRequest = true) => classify([{ path, status }], { pullRequest });
  expect(plan(renderer)).toMatchObject({ related: [renderer], e2e_selection: "renderer", ffmpeg: false });
  expect(plan(renderer, "M", false)).toMatchObject({ related: [], e2e_selection: "full" });
  expect(plan(spec).e2e_selection).toEqual(["editor-crop-clip.spec.ts", "smoke.spec.ts"]);
  expect(plan("apps/desktop/e2e/smoke.spec.ts").e2e_selection).toBe("full");
  expect(plan(spec, "D").e2e_selection).toBe("full");
  expect(plan(visual).linux_e2e).toBe(false);
  for (const source of [renderer, "apps/desktop/src/main/recording/recording-exporter.ts",
    "apps/desktop/src/preload/index.ts", "packages/shared/src/ipc.ts"]) {
    expect(plan(source).related).toEqual([source]);
    expect(plan(source, "D").related).toEqual([]);
  }
  for (const file of ["apps/desktop/native/new-helper/main.rs", "apps/desktop/e2e/fixtures/electron-app.ts"]) {
    expect(plan(file)).toMatchObject({ linux_e2e: true, macos_e2e: true, windows_e2e: true, e2e_selection: "full", related: [] });
  }
});

it("compares actual Git trees, including both ends of a rename, with full coverage on unverifiable ranges", () => {
  const dir = mkdtempSync(join(tmpdir(), "pwrsnap-scope-"));
  const git = (args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
  try {
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.name", "Test"]);
    git(["config", "user.email", "test@example.com"]);
    writeFileSync(join(dir, "old.ts"), "old\n");
    git(["add", "."]);
    git(["-c", "commit.gpgSign=false", "commit", "-qm", "base"]);
    const base = git(["rev-parse", "HEAD"]);
    git(["checkout", "-qb", "topic"]);
    mkdirSync(join(dir, "docs"));
    git(["mv", "old.ts", "docs/guide.md"]);
    git(["-c", "commit.gpgSign=false", "commit", "-qm", "rename"]);
    const topic = git(["rev-parse", "HEAD"]);
    git(["checkout", "-q", "main"]);
    git(["-c", "commit.gpgSign=false", "merge", "--no-ff", "-qm", "merge", "topic"]);
    const head = git(["rev-parse", "HEAD"]);
    const pr = { base: { ref: "main", sha: base }, head: { sha: topic }, labels: [] };
    const check = (payload) => scopeEvent({ pull_request: payload }, "pull_request", "", head, git);
    expect(check(pr).code).toBe(true);
    writeFileSync(join(dir, "docs/guide.md"), "changed\n");
    git(["-c", "commit.gpgSign=false", "commit", "-qam", "docs"]);
    const after = git(["rev-parse", "HEAD"]);
    const push = (event, ref = "refs/heads/main") => scopeEvent(event, "push", ref, after, git);
    expect(push({ before: head, after }).code).toBe(false);
    for (const plan of [push({ before: "a".repeat(40), after }), push({ before: head, after, forced: true }),
      push({ before: head, after }, "refs/heads/releases/v1"), check({ ...pr, labels: [{ name: "ci:full" }] }),
      check({ ...pr, head: { sha: base } }), scopeEvent({}, "workflow_dispatch", "", after, git)]) {
      expect(plan).toEqual(classify([]));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("schedules the union of runnable spec platforms and preserves a runnable fallback", () => {
  const owners = [
    ["library-window-state", ["windows"]],
    ["window-picker-windows", ["windows"]],
    ["library-window-sizing", ["macos"]],
    ["clipboard-paste", ["macos"]],
    ["visual-regression", ["macos"]],
    ["sizzle-mcp", ["macos"]],
    ["thumbnail-extension-cli", ["macos"]],
    ["region-capture", ["windows"]],
    ["float-over-visibility", ["macos", "windows"]],
    ["new-spec-with-runtime-skips", ["linux", "macos", "windows"]],
  ];
  for (const [a, aHosts] of owners) for (const [b, bHosts] of owners) {
    const names = [...new Set([a, b])].map((name) => name + ".spec.ts");
    const entries = names.map((name) => ({ path: "apps/desktop/e2e/" + name, status: "M" }));
    const plan = classify(entries, { pullRequest: true });
    for (const os of ["linux", "macos", "windows"]) {
      expect(plan[os + "_e2e"], names.join(",") + " on " + os).toBe([...aHosts, ...bHosts].includes(os));
    }
    expect(plan.e2e_selection).toEqual(expect.arrayContaining(names));
    const needsSmoke = [a, b].some((name) => ["sizzle-mcp", "thumbnail-extension-cli", "new-spec-with-runtime-skips"].includes(name));
    expect(plan.e2e_selection.includes("smoke.spec.ts")).toBe(needsSmoke);
  }
});

it("validates every shipped sizzle resource, including additions and removals", () => {
  const root = ".agents/skills/pwrsnap-sizzle-reels/";
  for (const path of ["SKILL.md", "agents/openai.yaml", "references/timeline.md", "new/resource.json"]) {
    for (const status of ["A", "M", "D"]) for (const pullRequest of [true, false]) {
      expect(classify([{ path: root + path, status }], { pullRequest })).toMatchObject({
        code: true, windows: true, related: [], transport: false,
      });
    }
  }
});

it("keeps system clipboard and native keyboard modifier cases on their host platforms", () => {
  for (const name of portableRendererSpecs) {
    const source = readFileSync("apps/desktop/e2e/" + name + ".spec.ts", "utf8");
    expect(source, name).not.toMatch(/\bclipboard\.|ControlOrMeta\+|Meta\+|\baccel\(\)/);
  }
});
