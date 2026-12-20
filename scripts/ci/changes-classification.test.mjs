import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { expect, it, vi } from "vitest";
import { portableRendererSpecs, stillEditorSpecs } from "../../apps/desktop/playwright.config.ts";
import { classify, scopeEvent } from "./change-scope.mjs";
import { unitSelection } from "./run-unit-selection.mjs";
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
  ["rust-toolchain.toml", "code windows linux_e2e macos_e2e windows_e2e transport"],
  [".github/actions/setup-rust/action.yml", "code windows linux_e2e macos_e2e windows_e2e transport"],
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
  expect(plan(renderer, "M", false)).toMatchObject({ related: [], e2e_selection: "renderer" });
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
    const push = (event, ref = "refs/heads/main") => scopeEvent({ forced: false, ...event }, "push", ref, after, git);
    expect(push({ before: head, after }).code).toBe(false);
    for (const plan of [push({ before: "a".repeat(40), after }), push({ before: head, after, forced: true }), push({ before: head, after, forced: undefined }),
      push({ before: head, after }, "refs/heads/releases/v1"), check({ ...pr, labels: [{ name: "ci:full" }] }),
      check({ ...pr, head: { sha: base } }), scopeEvent({}, "workflow_dispatch", "", after, git)]) {
      expect(plan).toEqual(classify([]));
    }
    mkdirSync(join(dir, "docs/windows/winget"), { recursive: true });
    writeFileSync(join(dir, "README.md"), "[Guide](docs/guide.md#usage)");
    for (const file of ["docs/windows/README.md", "docs/windows/winget/README.md"]) writeFileSync(join(dir, file), "");
    git(["add", "."]);
    git(["-c", "commit.gpgSign=false", "commit", "-qm", "link to guide"]);
    const beforeRemoval = git(["rev-parse", "HEAD"]);
    git(["mv", "docs/guide.md", "docs/renamed.md"]);
    git(["-c", "commit.gpgSign=false", "commit", "-qm", "rename checked target"]);
    const removal = git(["rev-parse", "HEAD"]);
    expect(scopeEvent({ before: beforeRemoval, after: removal, forced: false }, "push", "refs/heads/main", removal, git)).toMatchObject({
      code: true, windows: true, linux_e2e: false, macos_e2e: false, windows_e2e: false, transport: false,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// This fixture runs over 100 Git processes across 13 edits. On Windows their
// startup time alone can exceed Vitest's five-second default.
it("only excludes ordinary release metadata edits from a verified main push", () => {
  const dir = mkdtempSync(join(tmpdir(), "pwrsnap-release-scope-"));
  const git = (args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const manifest = "apps/desktop/package.json";
  const packageBefore = readFileSync(manifest, "utf8");
  const packageAfter = packageBefore.replace(/^  "version": ".*",$/m, '  "version": "100.0.0-rc.1",');
  const renderer = "apps/desktop/src/renderer/src/features/library/Library.tsx";
  const file = (path, contents) => writeFileSync(join(dir, path), contents);
  const commit = () => {
    git(["add", "."]);
    git(["-c", "commit.gpgSign=false", "commit", "-qm", "fixture"]);
    return git(["rev-parse", "HEAD"]).trim();
  };
  try {
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.name", "Test"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "core.autocrlf", "false"]);
    git(["config", "core.filemode", "false"]);
    mkdirSync(join(dir, "apps/desktop"), { recursive: true });
    mkdirSync(join(dir, posix.dirname(renderer)), { recursive: true });
    file(manifest, packageBefore);
    file("CHANGELOG.md", "Old notes\n");
    file(renderer, "old source\n");
    const base = commit();
    const classifyEdit = (edit) => {
      git(["reset", "--hard", base]);
      edit();
      const after = commit();
      const event = { before: base, after, forced: false };
      return (ref = "refs/heads/main", readGit = git) => scopeEvent(event, "push", ref, after, readGit);
    };
    const changelog = () => file("CHANGELOG.md", "New notes\n");
    const version = () => file(manifest, packageAfter);
    for (const [name, edit] of [["changelog", changelog], ["version", version],
      ["release prep", () => { changelog(); version(); }]]) {
      const plan = classifyEdit(edit);
      expect(plan(), name).toMatchObject(Object.fromEntries(jobs.map((job) => [job, false])));
      expect(plan("refs/tags/v100.0.0-rc.1"), name).toEqual(classify([]));
      expect(plan("refs/heads/releases/v100"), name).toEqual(classify([]));
    }
    const source = classifyEdit(() => { changelog(); version(); file(renderer, "new source\n"); });
    expect(source()).toEqual(classify([{ path: renderer, status: "M" }]));
    for (const modified of [
      packageAfter.replace(/("dependencies": \{)/, '$1\n    "new-dependency": "1.0.0",'),
      packageAfter.replace(/("build"\s*:\s*")/, '$1echo fixture && '),
      packageAfter.replace('"100.0.0-rc.1"', '"unrecognized"'),
      packageAfter.slice(0, -4),
    ]) {
      expect(modified, "the fixture must change more than the version").not.toBe(packageAfter);
      expect(classifyEdit(() => { changelog(); file(manifest, modified); })()).toEqual(classify([]));
    }
    for (const path of [manifest, "CHANGELOG.md"]) {
      expect(classifyEdit(() => rmSync(join(dir, path)))()).toEqual(classify([]));
      expect(classifyEdit(() => git(["update-index", "--chmod=+x", path]))()).toEqual(classify([]));
    }
    const unreadable = classifyEdit(version);
    expect(unreadable("refs/heads/main", (args) => {
      if (args[0] === "show") throw new Error("missing blob");
      return git(args);
    })).toEqual(classify([]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

it("runs each edited spec on every host on which CI permits that file", async () => {
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
  const linuxJob = workflow.split("\n  desktop-e2e:\n")[1].split(/\n  [\w-]+:\n/)[0];
  const flag = linuxJob.match(/PWRSNAP_E2E_SKIP_LINUX_VISUAL_REGRESSION: "(\d+)"/)?.[1];
  let linuxIgnore;
  try {
    vi.stubEnv("PWRSNAP_E2E_SKIP_LINUX_VISUAL_REGRESSION", flag);
    vi.stubEnv("PWRSNAP_E2E_SELECTION", "full");
    vi.resetModules();
    linuxIgnore = (await import("../../apps/desktop/playwright.config.ts")).default.testIgnore;
  } finally {
    vi.unstubAllEnvs();
  }
  const directory = "apps/desktop/e2e";
  for (const name of readdirSync(directory).filter((file) => file.endsWith(".spec.ts"))) {
    const plan = classify([{ path: directory + "/" + name, status: "M" }], { pullRequest: true });
    // Linux CI explicitly ignores the visual golden file in Playwright config.
    // All other exclusions belong to the edited spec and may change in this PR.
    expect(plan.linux_e2e, name).toBe(!linuxIgnore.some((pattern) => posix.matchesGlob(directory + "/" + name, pattern)));
    expect(plan.macos_e2e, name).toBe(true);
    expect(plan.windows_e2e, name).toBe(true);
    expect(plan.e2e_selection, name).toEqual(name === "smoke.spec.ts" ? "full" : [name, "smoke.spec.ts"]);
  }
});

it("selects units for the shipped changelog and removal of any real release-document link target", () => {
  const docs = ["README.md", "docs/windows/README.md", "docs/windows/winget/README.md"];
  const targets = new Set();
  for (const file of docs) {
    for (const match of readFileSync(file, "utf8").matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      const target = match[1].split("#")[0];
      if (target && !/^(https?:|mailto:)/.test(target)) targets.add(posix.join(posix.dirname(file), target));
    }
  }
  expect(targets).toContain("docs/third-party-license-notices.md");
  for (const pullRequest of [false, true]) {
    for (const path of targets) {
      expect(classify([{ path, status: "D" }], { pullRequest }), path).toMatchObject({ code: true, windows: true, related: [] });
    }
    for (const status of ["A", "M", "D"]) {
      expect(classify([{ path: "CHANGELOG.md", status }], { pullRequest })).toMatchObject({ code: true, windows: true, related: [] });
    }
  }
});

it("preserves related-discovery limits without exporting the rejected paths", () => {
  const check = (count, padding, reason) => {
    const entries = Array.from({ length: count }, (_, i) => ({
      status: "M", path: "packages/shared/src/" + "a".repeat(padding) + i + ".ts",
    }));
    const plan = classify(entries, { pullRequest: true });
    const selection = unitSelection(plan.related, plan.unit_scope);
    expect(selection.mode).toBe(reason ? "full-fallback" : "related");
    expect(selection.changedInputs).toBe(count);
    expect(selection.reason).toBe(reason);
    expect(plan.related).toHaveLength(reason ? 0 : count);
    if (reason) expect(JSON.stringify(plan).length).toBeLessThan(500);
  };
  check(101, 0, "file-count-limit");
  check(80, 100, "path-size-limit");
  check(100, 0);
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

it("chooses native coverage by all changed inputs on verified PRs and main", () => {
  const model = "apps/desktop/src/renderer/src/features/burst/burst-review-model.ts";
  const view = "apps/desktop/src/renderer/src/features/library/Library.tsx";
  const viewTest = view.replace(".tsx", ".test.tsx");
  const toolTest = "apps/desktop/scripts/ensure-electron-runtime.test.mjs";
  for (const pullRequest of [false, true]) {
    const plan = (...paths) => classify(paths.map((path) => ({ path, status: "M" })), { pullRequest });
    for (const paths of [[model], [model, viewTest], [viewTest]]) {
      expect(plan(...paths)).toMatchObject({ windows: false, macos_e2e: false, windows_e2e: false,
        linux_e2e: paths.includes(model) });
    }
    expect(plan(view, viewTest)).toMatchObject({ windows: false, macos_e2e: true, windows_e2e: true, e2e_selection: "renderer" });
    expect(plan(view, toolTest)).toMatchObject({ windows: true, macos_e2e: true, windows_e2e: true });
    const suites = plan(toolTest);
    expect(unitSelection(suites.related, suites.unit_scope)).toMatchObject({ mode: "suites", args: ["run", "--config", "vitest.workspace.ts", toolTest] });
    expect(suites).toMatchObject({ windows: true, macos_e2e: false, windows_e2e: false, linux_e2e: false });
    for (const name of ["native-apple-search-text", "app-icon", "unknown"]) {
      expect(plan("apps/desktop/scripts/" + name + ".test.mjs")).toMatchObject({
        windows: true, linux_e2e: true, macos_e2e: true, windows_e2e: true, related: [],
      });
    }
    for (const checkpoint of [".github/workflows/ci.yml", "scripts/ci/run-unit-selection.mjs"]) {
      expect(plan(checkpoint, model)).toEqual(classify([]));
    }
    expect(plan("apps/desktop/src/main/clipboard/write.ts", model)).toMatchObject({
      windows: true, linux_e2e: true, macos_e2e: true, windows_e2e: true, e2e_selection: "full"
    });
  }
});

it("keeps native video integrations and defaults to native coverage for unreviewed specs", () => {
  const files = readdirSync("apps/desktop/e2e").filter((name) => name.endsWith(".spec.ts"));
  const omitted = stillEditorSpecs.map((name) => name + ".spec.ts");
  expect(omitted.every((name) => files.includes(name))).toBe(true);
  expect(omitted.every((name) => name === "editor.spec.ts" || name.startsWith("editor-"))).toBe(true);
  for (const path of ["CHANGELOG.md", "apps/desktop/package.json"]) {
    expect(classify([{ path, status: "M" }])).toEqual(classify([]));
  }
  const inputs = ["packages/shared/src/video-segments.ts", "apps/desktop/src/renderer/src/features/library/VideoStage.tsx"];
  const plan = (files) => classify(files.map((path) => ({ path, status: "M" })));
  expect(plan(inputs)).toMatchObject({ windows: true, linux_e2e: true, macos_e2e: true, windows_e2e: true,
    ffmpeg: true, e2e_selection: "video-edit" });
  expect(plan([...inputs, "apps/desktop/src/main/recording/recording-exporter.ts"]).e2e_selection).toBe("full");
});

it("keeps every editor spec that exercises the system clipboard on native video-edit runs", () => {
  for (const name of stillEditorSpecs) {
    const source = readFileSync("apps/desktop/e2e/" + name + ".spec.ts", "utf8");
    expect(source, name).not.toMatch(/\bclipboard\.|capture:pasteFromClipboard/);
  }
});

it("schedules the native decoded-frame oracle for changes to the preview frame step", () => {
  const path = "apps/desktop/src/renderer/src/features/shared/video-range.ts";
  for (const pullRequest of [true, false]) {
    expect(classify([{ path, status: "M" }], { pullRequest })).toMatchObject({
      macos_e2e: true, windows_e2e: true, e2e_selection: "video-edit",
    });
  }
  expect(stillEditorSpecs).not.toContain("recording-flow");
});

it("adding a renderer path preserves every already-selected native spec", () => {
  const features = "apps/desktop/src/renderer/src/features/";
  const paths = ["library/VideoStage.tsx", "burst/burst-review-model.ts", "library/Library.tsx",
    "shared/video-range.ts", "shared/__tests__/video-range.test.ts"].map((file) => features + file);
  const all = readdirSync("apps/desktop/e2e").filter((file) => file.endsWith(".spec.ts"))
    .map((file) => file.slice(0, -".spec.ts".length));
  const excluded = { full: [], renderer: portableRendererSpecs, "video-edit": stillEditorSpecs };
  const inventory = (plan, job) => new Set(plan[job] ? all.filter((name) => !excluded[plan.e2e_selection].includes(name)) : []);
  for (const pullRequest of [true, false]) {
    const plan = (files) => classify(files.map((path) => ({ path, status: "M" })), { pullRequest });
    for (let mask = 1; mask < 2 ** paths.length; mask++) {
      const changed = paths.filter((_, index) => mask & (1 << index));
      const before = plan(changed);
      for (const added of paths.filter((path) => !changed.includes(path))) {
        const after = plan([...changed, added]);
        for (const job of ["macos_e2e", "windows_e2e"]) {
          const lost = inventory(before, job).difference(inventory(after, job));
          expect([...lost], job + ": " + changed.join(", ") + " + " + added).toEqual([]);
        }
      }
    }
  }
});
