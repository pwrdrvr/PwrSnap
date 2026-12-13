import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { isCliEntrypoint } from "../lib/cli-entrypoint.mjs";
import { localLinkTargets, releaseReadmes } from "../lib/release-document-links.mjs";

const full = {
  code: true, windows: true, linux_e2e: true, macos_e2e: true, windows_e2e: true,
  transport: true, ffmpeg: true, related: [], unit_scope: {}, e2e_selection: "full",
};

// Distribution tests read these manifests and runbooks from disk.
const distributionContract = (path) => /^(?:docs\/(?:windows\/|ffmpeg-build-reference\.md$|desktop-release-runbook\.md$)|(?:README|CHANGELOG)\.md$)/.test(path);

function documentation(path) {
  if (distributionContract(path) || path.startsWith(".agents/skills/pwrsnap-sizzle-reels/")) return false;
  return path.startsWith("docs/") || path.startsWith(".agents/skills/") ||
    (/\.md$/i.test(path) && (!/(^|\/)src\//.test(path) || /\/__tests__\/.*README\.md$/i.test(path)));
}

const renderer = (path) => /^apps\/desktop\/src\/renderer\/src\/.*\.(?:tsx?|css)$/.test(path);
const unitSource = (path) => renderer(path) ||
  /^(?:apps\/desktop\/src\/(?:main|preload)\/|packages\/shared\/src\/).*\.ts$/.test(path);
const unitTest = (path) => /^(?:apps\/desktop\/src\/(?:main|preload|renderer)\/|packages\/shared\/src\/).*\.test\.tsx?$/.test(path);
// These renderer modules calculate view state. Changes to their consumers
// (including window chrome, input handlers and platform bridges) keep native E2E.
const portableModels = new Set([
  "features/burst/burst-review-model.ts",
  "features/library/enrichment-repair/enrichment-repair-model.ts",
  "features/shared/video-render-queue-state.ts",
].map((file) => "apps/desktop/src/renderer/src/" + file));
// The shared edit model feeds both native export and the player's timeline.
// Keep capture, recording, export, clipboard, Sizzle and window checks on
// their hosts. Only the reviewed still-image editor scenarios move to Linux.
const videoEditSources = new Set([
  "packages/shared/src/video-segments.ts",
  ...[
    "features/camera/CameraLane.tsx", "features/library/VideoStage.tsx",
    "features/library/VideoTransport.tsx", "features/library/video-transport-keys.ts",
    "features/shared/VideoTimeline.tsx", "features/shared/ZoomableWaveform.tsx",
    "features/shared/useVideoTrimRange.ts", "features/shared/video-range.ts", "styles/video-timeline.css",
  ].map((file) => "apps/desktop/src/renderer/src/" + file),
]);
// All three contain runnable cases on Linux and Windows. Other script suites
// may be entirely platform-gated or exercise release/native contracts.
const runtimeCacheSuites = new Set([
  "dev-electron-runtime-cache.test.mjs", "electron-runtime-lifecycle.test.mjs", "ensure-electron-runtime.test.mjs",
].map((file) => "apps/desktop/scripts/" + file));
const spec = /^apps\/desktop\/e2e\/([\w-]+\.spec\.ts)$/;
// New helper families default to every OS until their build targets are known.
const mac = /^apps\/desktop\/native\/(?:apple-caption|pasteboard-writer|preview-extension|recorder|speech-transcriber|thumbnail-extension|window-list)\//;
const windows = /^apps\/desktop\/native\/(?:screen-snapshot-win|verified-file-win|window-list-win)\//;

const desktopManifest = "apps/desktop/package.json";
const changelog = "CHANGELOG.md";

function releaseManifest(source) {
  // Compare the original text with only the version value masked. This
  // preserves every other byte, even changes a JSON parser could collapse.
  if (source.includes("\uFFFD")) return null;
  const matches = [...source.matchAll(/("version"\s*:\s*)"([^"\\]*)"/g)];
  if (matches.length !== 1) return null;
  const [member, key, version] = matches[0];
  if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(version) ||
      JSON.parse(source)?.version !== version) return null;
  return { version, body: source.replace(member, key + '""') };
}

function releaseMetadataEdit({ path, status, oldMode, newMode }, git, base, head) {
  if (status !== "M" || oldMode !== "100644" || newMode !== oldMode) return false;
  if (path === changelog) return true;
  if (path !== desktopManifest) return false;
  const before = releaseManifest(git(["show", base + ":" + path]));
  const after = releaseManifest(git(["show", head + ":" + path]));
  return before && after && before.version !== after.version && before.body === after.body;
}

export function classify(entries, { pullRequest = false,
  isReleaseMetadataEdit = () => false,
  readDocument = (file) => readFileSync(new URL("../../" + file, import.meta.url), "utf8") } = {}) {
  if (!entries?.length) return full;
  // Sparse checkouts still have the tested Git blobs for all three readmes.
  let linkTargets;
  const changed = entries.filter((entry) => {
    const { path, status } = entry;
    if (isReleaseMetadataEdit(entry)) return false;
    if (!documentation(path)) return true;
    if (status !== "D" && status !== "T") return false;
    linkTargets ??= releaseReadmes.flatMap((file) => localLinkTargets(file, readDocument(file)));
    return linkTargets.some((target) => path === target || path.startsWith(target + "/"));
  });
  const paths = changed.map(({ path }) => path);
  if (paths.some((path) => path.startsWith(".github/") || path.startsWith("scripts/ci/") ||
    (!pullRequest && (path === changelog || path === desktopManifest)))) return full;
  // Job outputs also become environment variables on Windows. Bound their size.
  const withinPathBudget = JSON.stringify(paths).length < 8000;
  const safeInputs = changed.every(({ status, path }) =>
    ["A", "M"].includes(status) && /^[\w./-]+$/.test(path));
  const selectable = withinPathBudget && safeInputs && paths.length <= 100;
  const runtime = paths.filter((path) => !unitTest(path) && !(selectable && runtimeCacheSuites.has(path)) &&
    !distributionContract(path) && !documentation(path));
  const rendererOnly = runtime.length > 0 && runtime.every(renderer);
  const videoEditOnly = selectable && runtime.length > 0 && runtime.every((path) => videoEditSources.has(path));
  const rendererInputs = selectable && paths.length > 0 && paths.every(renderer);
  const portable = rendererInputs && runtime.every((path) => portableModels.has(path));
  const scriptSuites = selectable && paths.length > 0 && paths.every((path) => runtimeCacheSuites.has(path));
  const specOnly = selectable && runtime.length > 0 && runtime.every((path) => spec.test(path));
  const testsOnly = changed.length > 0 && runtime.length === 0;
  const eligible = pullRequest && safeInputs && paths.length > 0 && paths.every(unitSource);
  const unitScope = { changedInputs: paths.length };
  if (eligible && paths.length > 100) unitScope.reason = "file-count-limit";
  else if (eligible && !withinPathBudget) unitScope.reason = "path-size-limit";
  if (scriptSuites) unitScope.exactSuites = true;
  const related = scriptSuites || (eligible && !unitScope.reason) ? paths : [];

  // The spec edit itself may change a platform guard. Only the separate CI
  // config can exclude a host. Smoke keeps runtime skips from emptying a run.
  const specs = specOnly ? runtime.map((path) => path.match(spec)[1]) : [];
  let e2eSelection = "full";
  if (specs.length && !specs.includes("smoke.spec.ts")) e2eSelection = [...specs, "smoke.spec.ts"];
  else if (videoEditOnly) e2eSelection = "video-edit";
  // The renderer and video profiles omit different specs. A mixed diff needs
  // the native coverage of both, including Library trim and export checks.
  else if (selectable && rendererOnly && !runtime.some((path) => videoEditSources.has(path))) e2eSelection = "renderer";
  const windowsUnit = paths.some((path) => !mac.test(path)) && !rendererInputs &&
    !(selectable && paths.every((path) => spec.test(path)));
  return {
    code: paths.length > 0,
    windows: windowsUnit,
    linux_e2e: runtime.some((path) => !mac.test(path) && !windows.test(path)) &&
      !(specOnly && specs.every((file) => file === "visual-regression.spec.ts")),
    macos_e2e: !portable && runtime.some((path) => !windows.test(path)),
    windows_e2e: !portable && runtime.some((path) => !mac.test(path)),
    // Cargo reads the crate, ancestor config, manifests and toolchain, and the
    // workflow itself. Unknown top-level inputs conservatively run the matrix.
    transport: runtime.some((path) => !/^(?:apps\/|packages\/|design\/|docs\/|\.agents\/skills\/|scripts\/(?!ci\/change-scope\.mjs$|lib\/(?:cli-entrypoint|release-document-links)\.mjs$))/.test(path)),
    ffmpeg: (paths.length > 0 && !(rendererOnly || specOnly || testsOnly)) ||
      paths.some((path) => path.endsWith("/recording-exporter-audio-ffmpeg.test.ts")),
    related, unit_scope: unitScope,
    e2e_selection: e2eSelection,
  };
}

const sha = (value) => typeof value === "string" && /^[0-9a-f]{40}$/.test(value);

export function scopeEvent(event, name, ref, head, git) {
  const pr = event.pull_request;
  if (name === "pull_request") {
    if (!pr?.base?.ref || !Array.isArray(pr.labels) || pr.base.ref.startsWith("releases/") ||
        pr.labels.some((label) => label.name === "ci:full")) return full;
  } else if (name !== "push" || ref !== "refs/heads/main" || event.forced !== false || pr) {
    return full;
  }
  const base = pr ? pr.base?.sha : event.before;
  if (!sha(head) || !sha(base) || !sha(pr ? pr.head?.sha : event.after)) return full;
  // For a PR, compare the tested merge tree with its actual first parent.
  // A stale event, shallow boundary or missing pre-push commit means full CI.
  try {
    if (git(["rev-parse", "HEAD"]).trim() !== head) return full;
    if (pr ? git(["rev-parse", "HEAD^1", "HEAD^2"]).trim().split(/\s+/).join(" ") !== base + " " + pr.head.sha
      : head !== event.after) return full;
    // Raw diff records also prove that a metadata edit kept its file type and mode.
    const diff = git(["diff", "--no-ext-diff", "--no-renames", "--raw", "--no-abbrev", "-z", base, head, "--"]);
    const fields = diff.split("\0");
    if (fields.pop() !== "" || fields.length % 2) return full;
    const entries = [];
    for (let i = 0; i < fields.length; i += 2) {
      const match = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]{40} [0-9a-f]{40} ([AMDT])$/.exec(fields[i]);
      if (!match || !fields[i + 1]) return full;
      const [, oldMode, newMode, status] = match;
      entries.push({ status, path: fields[i + 1], oldMode, newMode });
    }
    return classify(entries, { pullRequest: Boolean(pr),
      isReleaseMetadataEdit: (entry) => !pr && releaseMetadataEdit(entry, git, base, head),
      readDocument: (file) => git(["show", head + ":" + file]) });
  } catch (error) {
    console.warn("Cannot verify change range. Running full CI.", error.message);
    return full;
  }
}

if (isCliEntrypoint(import.meta.url)) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const plan = scopeEvent(event, process.env.GITHUB_EVENT_NAME, process.env.GITHUB_REF, process.env.GITHUB_SHA,
    (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }));
  for (const [key, value] of Object.entries(plan)) {
    appendFileSync(process.env.GITHUB_OUTPUT, key + "=" + (typeof value === "object" ? JSON.stringify(value) : value) + "\n");
  }
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, "### CI test scope\n\n```json\n" + JSON.stringify(plan, null, 2) + "\n```\n");
}
