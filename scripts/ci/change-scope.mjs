import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { isCliEntrypoint } from "../lib/cli-entrypoint.mjs";

const full = {
  code: true, windows: true, linux_e2e: true, macos_e2e: true, windows_e2e: true,
  transport: true, ffmpeg: true, related: [], e2e_selection: "full",
};

// Distribution tests read these manifests and runbooks from disk.
const distributionContract = (path) => /^(?:docs\/(?:windows\/|ffmpeg-build-reference\.md$|desktop-release-runbook\.md$)|README\.md$)/.test(path);

function documentation(path) {
  if (distributionContract(path) || path.startsWith(".agents/skills/pwrsnap-sizzle-reels/")) return false;
  return path.startsWith("docs/") || path.startsWith(".agents/skills/") ||
    (/\.md$/i.test(path) && (!/(^|\/)src\//.test(path) || /\/__tests__\/.*README\.md$/i.test(path)));
}

const renderer = (path) => /^apps\/desktop\/src\/renderer\/src\/.*\.(?:tsx?|css)$/.test(path);
const unitSource = (path) => renderer(path) ||
  /^(?:apps\/desktop\/src\/(?:main|preload)\/|packages\/shared\/src\/).*\.ts$/.test(path);
const unitTest = (path) => /^(?:apps\/desktop\/src\/(?:main|preload|renderer)\/|packages\/shared\/src\/).*\.test\.tsx?$/.test(path);
const spec = /^apps\/desktop\/e2e\/([\w-]+\.spec\.ts)$/;
// File-wide platform gates in the E2E specs, including the hosted runners'
// visual-regression and screen-recording restrictions. Unlisted specs go to all hosts.
const allPlatforms = ["linux", "macos", "windows"];
const specGroups = [
  { platforms: ["macos"], names: ["captures-location-fallback", "clipboard-copy", "clipboard-paste", "dock-lifecycle",
    "library-focus-scroll", "library-window-sizing", "recording-flow", "region-selector-menubar",
    "render-cache-clear-recovery", "sizzle-mcp", "sizzle-timeline", "thumbnail-extension-cli",
    "tray-instant-dismiss", "visual-regression"] },
  { platforms: ["windows"], names: ["library-window-state", "region-capture", "window-picker-windows"] },
  { platforms: ["macos", "windows"], names: ["float-over-visibility", "tray-first-paint", "tray-sizing"] },
];

function specPlan(paths) {
  const files = paths.map((path) => path.match(spec)[1]);
  const hosts = new Set();
  let needsSmoke = false;
  for (const file of files) {
    const name = file.slice(0, -".spec.ts".length);
    const group = specGroups.find(({ names }) => names.includes(name));
    for (const platform of group?.platforms ?? allPlatforms) hosts.add(platform);
    // These specs can skip even on macOS when a local executable is unavailable.
    if (!group || name === "sizzle-mcp" || name === "thumbnail-extension-cli") needsSmoke = true;
  }
  // Use independent coverage when the smoke tests themselves are under review.
  const selection = files.includes("smoke.spec.ts") ? "full" : needsSmoke ? [...files, "smoke.spec.ts"] : files;
  return { hosts, selection };
}
// New helper families default to every OS until their build targets are known.
const mac = /^apps\/desktop\/native\/(?:apple-caption|pasteboard-writer|preview-extension|recorder|thumbnail-extension|window-list)\//;
const windows = /^apps\/desktop\/native\/(?:screen-snapshot-win|verified-file-win|window-list-win)\//;

export function classify(entries, { pullRequest = false } = {}) {
  if (!entries?.length) return full;
  const changed = entries.filter(({ path }) => !documentation(path));
  const paths = changed.map(({ path }) => path);
  const runtime = paths.filter((path) => !unitTest(path) && !distributionContract(path));
  const rendererOnly = runtime.length > 0 && runtime.every(renderer);
  // Job outputs also become environment variables on Windows. Bound their size.
  const selectable = pullRequest && JSON.stringify(paths).length < 8000 && changed.every(({ status, path }) =>
    ["A", "M"].includes(status) && /^[\w./-]+$/.test(path));
  const specOnly = selectable && runtime.length > 0 && runtime.every((path) => spec.test(path));
  const testsOnly = changed.length > 0 && runtime.length === 0;
  const related = selectable && paths.length <= 100 && paths.every(unitSource)
    ? paths : [];
  const specs = specOnly ? specPlan(runtime) : undefined;
  return {
    code: paths.length > 0,
    windows: paths.some((path) => !mac.test(path)),
    linux_e2e: specs?.hosts.has("linux") ?? runtime.some((path) => !mac.test(path) && !windows.test(path)),
    macos_e2e: specs?.hosts.has("macos") ?? runtime.some((path) => !windows.test(path)),
    windows_e2e: specs?.hosts.has("windows") ?? runtime.some((path) => !mac.test(path)),
    // Cargo reads the crate, ancestor config, manifests and toolchain, and the
    // workflow itself. Unknown top-level inputs conservatively run the matrix.
    transport: runtime.some((path) => !/^(?:apps\/|packages\/|design\/|docs\/|\.agents\/skills\/|scripts\/(?!ci\/change-scope\.mjs$|lib\/cli-entrypoint\.mjs$))/.test(path)),
    ffmpeg: (paths.length > 0 && !(rendererOnly || specOnly || testsOnly)) ||
      paths.some((path) => path.endsWith("/recording-exporter-audio-ffmpeg.test.ts")),
    related,
    e2e_selection: specs?.selection ?? (selectable && rendererOnly ? "renderer" : "full"),
  };
}

const sha = (value) => typeof value === "string" && /^[0-9a-f]{40}$/.test(value);

export function scopeEvent(event, name, ref, head, git) {
  const pr = event.pull_request;
  if (name === "pull_request") {
    if (!pr?.base?.ref || !Array.isArray(pr.labels) || pr.base.ref.startsWith("releases/") ||
        pr.labels.some((label) => label.name === "ci:full")) return full;
  } else if (name !== "push" || ref !== "refs/heads/main" || event.forced || pr) {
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
    const diff = git(["diff", "--no-ext-diff", "--no-renames", "--name-status", "-z", base, head, "--"]);
    const fields = diff.split("\0");
    if (fields.pop() !== "" || fields.length % 2) return full;
    const entries = [];
    for (let i = 0; i < fields.length; i += 2) {
      if (!/^[AMDT]$/.test(fields[i]) || !fields[i + 1]) return full;
      entries.push({ status: fields[i], path: fields[i + 1] });
    }
    return classify(entries, { pullRequest: Boolean(pr) });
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
    appendFileSync(process.env.GITHUB_OUTPUT, key + "=" + (Array.isArray(value) ? JSON.stringify(value) : value) + "\n");
  }
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, "### CI test scope\n\n```json\n" + JSON.stringify(plan, null, 2) + "\n```\n");
}
