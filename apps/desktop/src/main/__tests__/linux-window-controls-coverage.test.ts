// Every window that goes frameless on Linux must paint its own caption
// buttons, because nothing else will.
//
// `platformWindowChrome()` returns `titleBarStyle: "hidden"` on Linux, which
// IS `frame: false` there. macOS still draws its traffic lights into the strip
// and Windows still fills its `titleBarOverlay`, so on both a window that
// paints nothing of its own can still be moved, minimized and closed. On Linux
// it cannot: a window that forgets `<WindowControls />` opens with no way to
// close it but the keyboard or the task manager.
//
// That is a silent, platform-specific, one-window-at-a-time failure — exactly
// the shape `macos-traffic-light-position.test.ts` guards for the macOS inset,
// and worth the same treatment. The consent window is the reason this is a
// real risk rather than a theoretical one: it has no title bar at all, so it
// needed a chrome strip of its own added in the same change.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { WINDOW_CHROME_STAGES } from "@pwrsnap/shared";

const windowSource = readFileSync(fileURLToPath(new URL("../window.ts", import.meta.url)), "utf8");
const indexSource = readFileSync(fileURLToPath(new URL("../index.ts", import.meta.url)), "utf8");

/** The body of the first `if (<head>) {` block, brace-matched. */
function blockBody(source: string, head: string): string {
  const start = source.indexOf(head);
  if (start < 0) throw new Error(`no block matching ${head}`);
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced block matching ${head}`);
}

function renderer(relativePath: string): string {
  return readFileSync(
    fileURLToPath(new URL(relativePath, new URL("../../renderer/src/", import.meta.url))),
    "utf8"
  );
}

/**
 * One entry per `platformWindowChrome()` consumer — the windows that go
 * frameless on Linux — naming the renderer file that paints its strip.
 *
 * Five render a chrome bar. The sixth, the local-agent consent window, renders
 * none: LocalAgentConsentWindow.tsx gives it a fixed strip instead (on every
 * platform, with buttons on Linux), in the 52px of top padding its layout
 * already reserves.
 */
const FRAMELESS_SURFACES = [
  { stage: "library", factory: "createMainWindow", file: "features/library/Library.tsx" },
  { stage: "settings", factory: "createSettingsWindow", file: "features/settings/SettingsTitleBar.tsx" },
  { stage: "sizzle", factory: "createSizzleWindow", file: "features/sizzle/SizzleApp.tsx" },
  { stage: "document", factory: "showAppDocumentWindow", file: "features/documents/AppDocumentWindow.tsx" },
  { stage: "logs", factory: "showLogsWindow", file: "features/logs/LogsWindow.tsx" },
  { stage: "local-agent-consent", factory: "createLocalAgentConsentWindow", file: "features/local-agents/LocalAgentConsentWindow.tsx" },
  { stage: "burst-review", factory: "showBurstReviewWindow", file: "features/burst/BurstReview.tsx" }
] as const;

describe("Linux caption-button coverage", () => {
  test.each(FRAMELESS_SURFACES.map((s) => [s.factory, s.file] as const))(
    "%s paints caption buttons on Linux (%s)",
    (_factory, file) => {
      const source = renderer(file);
      expect(source).toContain("WindowControls");
      // Gated, not rendered unconditionally: on macOS and Windows the OS draws
      // these, and a second set would be a duplicate. Through the shared
      // predicate, so the six agree by construction rather than by six copies
      // of the same string comparison.
      expect(source).toContain("paintsOwnCaptionButtons");
    }
  );

  test("the bridge behind the buttons is wired in every process role", () => {
    // The buttons are painted by a renderer; the window they act on is moved
    // by main. Wiring the bridge under `role !== "agent"` — the gate the menu
    // bridge uses — leaves the consent window uncloseable in split mode: it is
    // built by the AGENT process (the consent broker runs there), it is
    // frameless on Linux, and its three buttons would invoke a channel with no
    // handler. Same failure this file exists to prevent, reached by a
    // different door.
    const calls = indexSource.match(/wireWindowControlsBridge\(\)/g) ?? [];
    expect(calls).toHaveLength(1);
    expect(blockBody(indexSource, 'if (role !== "agent") {')).not.toContain(
      "wireWindowControlsBridge"
    );
    // Same for the per-window frame-state tracking the glyph reads.
    expect(blockBody(indexSource, 'if (role !== "agent") {')).not.toContain(
      "trackWindowFrameState"
    );
  });

  test("the predicate the six share is Linux-only, and fails closed", () => {
    // The six assertions above are only worth their salt if the one function
    // they all call still means "Linux". An absent `pwrsnapApi` — a preload
    // that failed to load — must answer false rather than paint a second set
    // of buttons next to the OS's own.
    const predicates = renderer("lib/window-chrome.ts");
    expect(predicates).toMatch(
      /export function paintsOwnCaptionButtons\([^)]*\): boolean \{\s*return platform === "linux";\s*\}/
    );
  });

  test("every frameless consumer is classified here", () => {
    // A seventh window spreading platformWindowChrome() inherits framelessness
    // on Linux. Fail here so it gets caption buttons rather than shipping
    // uncloseable.
    const consumers = windowSource.match(/\.\.\.platformWindowChrome\(/g) ?? [];
    expect(consumers).toHaveLength(FRAMELESS_SURFACES.length);
    for (const { factory } of FRAMELESS_SURFACES) {
      expect(windowSource, factory).toContain(`function ${factory}(`);
    }
  });

  test("Linux takes the frameless branch, and takes it alone", () => {
    // `titleBarStyle: "hidden"` is `frame: false` on Linux. If this branch
    // ever returns a framed window again, every WindowControls above becomes a
    // second set of buttons next to the OS's own.
    const linuxBranch = windowSource.slice(windowSource.indexOf("function platformWindowChrome"));
    expect(linuxBranch).toMatch(/process\.platform === "win32"/);
    expect(linuxBranch).toMatch(/process\.platform === "darwin"/);
    // The fall-through — no third platform check, so Linux is what reaches it.
    expect(linuxBranch).toMatch(/return \{ titleBarStyle: "hidden" \};/);
  });

  test("FRAMELESS_SURFACES matches WINDOW_CHROME_STAGES one-to-one", () => {
    expect([...FRAMELESS_SURFACES.map((s) => s.stage)].sort()).toEqual(
      [...WINDOW_CHROME_STAGES].sort()
    );
  });

  test("RendererErrorBoundary keeps Linux caption controls on crashed chrome windows", () => {
    const boundary = renderer("RendererErrorBoundary.tsx");
    expect(boundary).toContain("isWindowChromeStage");
    expect(boundary).toContain("paintsOwnCaptionButtons");
    expect(boundary).toContain("WindowControls");
  });

  test("window-control IPC and frame-state sync wire before startup windows open", () => {
    const wireBridgeAt = indexSource.indexOf("wireWindowControlsBridge()");
    const trackFrameAt = indexSource.indexOf("trackWindowFrameState(window)");
    const focusSinkAt = indexSource.indexOf("installFocusSink()");
    const mainWindowAt = indexSource.indexOf("createMainWindow()");

    expect(wireBridgeAt).toBeGreaterThan(-1);
    expect(trackFrameAt).toBeGreaterThan(-1);
    expect(focusSinkAt).toBeGreaterThan(wireBridgeAt);
    expect(focusSinkAt).toBeGreaterThan(trackFrameAt);
    expect(mainWindowAt).toBeGreaterThan(wireBridgeAt);
    expect(mainWindowAt).toBeGreaterThan(trackFrameAt);
  });

  test("caption buttons cannot be squished and auxiliary titlebar crumbs can shrink", () => {
    const libraryCss = renderer("styles/library.css");
    const settingsCss = renderer("styles/settings.css");
    const sizzleCss = renderer("features/sizzle/sizzle.css");
    const documentsCss = renderer("styles/documents.css");
    const allBlocks = (css: string, selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return [...css.matchAll(new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, "gm"))]
        .map((m) => m[1] ?? "")
        .join("\n");
    };

    expect(allBlocks(libraryCss, ".ps-wincontrols")).toMatch(/flex:\s*0\s+0\s+auto/);
    expect(allBlocks(libraryCss, ".ps-wincontrols__btn")).toMatch(/flex:\s*0\s+0\s+auto/);

    const settingsCrumb = allBlocks(settingsCss, ".pss__title-crumb");
    expect(settingsCrumb).toMatch(/min-width:\s*0/);
    // Keep overflow visible on the crumb wrapper so `.pss__title-crumb-link`'s
    // focus ring is never clipped; `.here` owns the ellipsis overflow.
    expect(settingsCrumb).not.toMatch(/overflow:\s*hidden/);
    expect(allBlocks(settingsCss, ".pss__title-crumb .here")).toMatch(/text-overflow:\s*ellipsis/);

    const sizzleCrumb = allBlocks(sizzleCss, ".szl__title-crumb");
    expect(sizzleCrumb).toMatch(/min-width:\s*0/);
    // Keep overflow visible on the crumb wrapper so `.szl__title-crumb-btn`'s
    // negative-margin pill and focus ring are never clipped; `.szl__title-here`
    // owns the ellipsis overflow.
    expect(sizzleCrumb).not.toMatch(/overflow:\s*hidden/);
    expect(allBlocks(sizzleCss, ".szl__title-here")).toMatch(/text-overflow:\s*ellipsis/);

    expect(allBlocks(documentsCss, ".ps-doc")).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(allBlocks(documentsCss, ".ps-doc__crumb")).toMatch(/min-width:\s*0/);
    expect(allBlocks(documentsCss, ".ps-doc__crumb b")).toMatch(/text-overflow:\s*ellipsis/);
  });
});
