// Marketing / portfolio screenshot capture — NOT a product test. Skipped
// unless PWRSNAP_PORTFOLIO_SHOTS=1 (and on anything but macOS). Drives the
// real app on a scratch profile seeded with invented data and writes
// light-theme 3200x2000 PNGs (1600x1000 window at device scale factor 2) to
// apps/desktop/portfolio-shots/, or to PWRSNAP_PORTFOLIO_SHOTS_DIR.
// How to run it, and what each shot shows: fixtures/portfolio/README.md.
//
// What is real and what is seeded:
//   - Every pixel of app UI is the real renderer at devicePixelRatio 2.
//   - Captures, the recording, the reel, chat transcripts and AI drafts are
//     fixtures. No model ran: drafts and chat chips are delivered on the same
//     events a real run uses, the speech transcript is a fixture fed through
//     the real filler extractor, and the Apple model's "ready" status is
//     injected because the capture VM has no Apple Intelligence.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Page } from "@playwright/test";
import {
  EVENT_CHANNELS,
  extractFillerCandidates,
  mergeFillerSuggestions,
  newSizzleSequenceBeat,
  normalizeSpeechWords,
  normalizeWord
} from "@pwrsnap/shared";
import { expect, launchPwrSnap, test, type LaunchedApp } from "./fixtures/electron-app";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORTFOLIO = path.join(here, "fixtures", "portfolio");
const ASSETS = path.join(PORTFOLIO, "assets");
const SHOTS = process.env.PWRSNAP_PORTFOLIO_SHOTS_DIR ?? path.resolve(here, "..", "portfolio-shots");
const DEBUG = path.join(SHOTS, "debug");
const WIN = { width: 1600, height: 1000 };
// Unpackaged, the app would report Electron's version in the status bar.
const APP_VERSION = (
  JSON.parse(readFileSync(path.resolve(here, "..", "package.json"), "utf8")) as { version: string }
).version;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

type Still = { slug: string; bundleId: string; app: string; title: string; ago: number };
const SAFARI = "com.apple.Safari";
const STILLS: Still[] = [
  { slug: "storefront-dashboard", bundleId: SAFARI, app: "Safari", title: "Storefront — Crunch Co.", ago: 9 * MIN },
  { slug: "delivery-zone-form", bundleId: SAFARI, app: "Safari", title: "New delivery zone — Crunch Co. admin", ago: 34 * MIN },
  { slug: "build-log", bundleId: "com.apple.Terminal", app: "Terminal", title: "build-01 — lantern", ago: 52 * MIN },
  { slug: "launch-board", bundleId: SAFARI, app: "Safari", title: "Spring catalogue launch — Tasklane", ago: 2 * HOUR },
  { slug: "zones-diff", bundleId: SAFARI, app: "Safari", title: "Treat shared end codes as an overlap", ago: 3 * HOUR },
  { slug: "release-notes", bundleId: SAFARI, app: "Safari", title: "Lantern 2.4 release notes", ago: 4 * HOUR },
  { slug: "checkout-funnel", bundleId: SAFARI, app: "Safari", title: "Checkout funnel — Crunch Co.", ago: DAY + 1 * HOUR },
  { slug: "delivery-map", bundleId: "com.apple.Maps", app: "Maps", title: "Delivery zones", ago: DAY + 2 * HOUR },
  { slug: "warehouse-inventory", bundleId: SAFARI, app: "Safari", title: "Warehouse inventory — Tacoma dock", ago: DAY + 3 * HOUR },
  { slug: "pricing-page", bundleId: SAFARI, app: "Safari", title: "Pick your breakfast box", ago: DAY + 5 * HOUR },
  { slug: "box-palette", bundleId: "com.apple.Preview", app: "Preview", title: "Spring box palette.pdf", ago: 2 * DAY + 1 * HOUR },
  { slug: "newsletter-preview", bundleId: "com.apple.mail", app: "Mail", title: "The Crunch letter · issue 12", ago: 2 * DAY + 2 * HOUR },
  { slug: "launch-calendar", bundleId: SAFARI, app: "Safari", title: "Launch calendar", ago: 2 * DAY + 4 * HOUR },
  { slug: "status-page", bundleId: SAFARI, app: "Safari", title: "Crunch Co. status", ago: 2 * DAY + 6 * HOUR }
];
const idOf = (slug: string): string => `pf-${slug}`;
const DASH = idOf("storefront-dashboard");
const WALK = "pf-storefront-walkthrough";
const CLIP = "pf-launch-board-clip";

const PROJECT_ID = "sz_pfspring0001";
const PROJECT_NAME = "Spring catalogue launch";
const REEL_SCENES: string[][] = [
  ["launch-board", "storefront-dashboard", "checkout-funnel", "pricing-page"],
  ["delivery-zone-form", "delivery-map", "release-notes"]
];

type Enrichment = Record<string, unknown>;
const draft = (captureId: string, fields: {
  title: string; description: string; stem: string; tags: string[]; accepted?: string[];
}): Enrichment => ({
  captureId,
  latestRunId: `run_${captureId}`,
  status: "completed",
  error: null,
  ocrText: null,
  suggestedTitle: fields.title,
  acceptedTitle: null,
  titleAcceptedAt: null,
  suggestedDescription: fields.description,
  acceptedDescription: null,
  descriptionAcceptedAt: null,
  suggestedFilenameStem: fields.stem,
  acceptedFilenameStem: null,
  filenameAcceptedAt: null,
  suggestedTags: fields.tags.map((label, i) => ({
    id: `tag_${captureId}_${String(i)}`, label, confidence: 0.9 - i * 0.07, accepted_at: null, rejected_at: null
  })),
  acceptedTags: fields.accepted ?? []
});

const DRAFTS: Record<string, Enrichment> = {
  [DASH]: draft(DASH, {
    title: "Crunch Co. storefront dashboard, week 41",
    description:
      "Weekly storefront dashboard in Safari. Orders are up 6.1% to 18,402, average basket slipped 1.4% to $21.80, and Pacific Northwest tops the regions list.",
    stem: "crunch-storefront-dashboard-week-41",
    tags: ["weekly-metrics", "storefront", "orders-chart"],
    accepted: ["dashboard"]
  }),
  [WALK]: draft(WALK, {
    title: "Storefront dashboard walkthrough, week 41",
    description:
      "Narrated screen recording of the Crunch Co. storefront dashboard: orders, the average basket dip and top regions, then the launch board.",
    stem: "storefront-dashboard-walkthrough-week-41",
    tags: ["walkthrough", "storefront", "launch-board"],
    accepted: ["screen-recording"]
  })
};

function findFfmpeg(): string | null {
  const candidates = [
    process.env.PWRSNAP_FFMPEG_PATH,
    path.resolve(here, "..", "build", "ffmpeg", "ffmpeg"),
    ...(process.env.PATH ?? "").split(path.delimiter).map((dir) => path.join(dir, "ffmpeg")),
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg"
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate.length > 0 && existsSync(candidate)) return candidate;
  }
  return null;
}

const sha24 = (...parts: Array<string | Buffer>): string => {
  const hash = createHash("sha256");
  parts.forEach((part, i) => {
    if (i > 0) hash.update("\0");
    hash.update(part);
  });
  return hash.digest("hex").slice(0, 24);
};

/** Every generated file the spec reads. */
const REQUIRED_ASSETS = [
  "layout.json", "walkthrough.json", "storefront-walkthrough.mp4", "launch-board-clip.mp4",
  "narration-0.mp3", "narration-0.json", "narration-1.mp3", "narration-1.json",
  ...STILLS.map((still) => path.join("stills", `${still.slug}.png`))
];

/** Build the generated fixture media unless assets/.stamp matches the
 *  generator's sources (same file list as build-fixtures.mjs `SOURCES`) and
 *  every file the spec reads is there. */
async function ensureAssets(ffmpeg: string | null): Promise<void> {
  const hash = createHash("sha256");
  for (const name of ["mock-screens.mjs", "build-fixtures.mjs", "reel-scripts.json"]) {
    hash.update(await readFile(path.join(PORTFOLIO, name)));
  }
  const want = hash.digest("hex");
  const have = await readFile(path.join(ASSETS, ".stamp"), "utf8").then((s) => s.trim(), () => "");
  if (have === want && REQUIRED_ASSETS.every((name) => existsSync(path.join(ASSETS, name)))) return;
  // eslint-disable-next-line no-console
  console.log("[portfolio] building fixture media (stills, recording, narration)…");
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    [path.join(PORTFOLIO, "build-fixtures.mjs")],
    {
      cwd: path.resolve(here, ".."),
      env: { ...process.env, ...(ffmpeg !== null ? { PWRSNAP_FFMPEG_PATH: ffmpeg } : {}) },
      maxBuffer: 16 * 1024 * 1024,
      // Killed before the beforeAll budget (600 s) so it cannot outlive the run.
      timeout: 540_000
    }
  );
  // eslint-disable-next-line no-console
  console.log(`[portfolio] ${`${stdout}${stderr}`.trim().split("\n").slice(-4).join(" | ")}`);
}

async function loadJson<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(path.join(ASSETS, name), "utf8")) as T;
}

type WordTiming = { word: string; startSec: number; endSec: number };

/** Everything that has to be on disk before main first reads it. */
async function seedHome(homeRoot: string): Promise<void> {
  const scripts = await loadJson<string[]>("../reel-scripts.json");
  const now = Date.now();

  // --- reel project (scenes model: one voiceover over N clips per scene)
  const scenes = REEL_SCENES.map((slugs, n) => {
    const script = scripts[n]!;
    return {
      id: `sc_pfscene${String(n + 1)}`,
      kind: "sequence",
      captureId: idOf(slugs[0]!),
      scriptLine: script,
      narration: script,
      beats: slugs.map((slug, k) => ({
        ...newSizzleSequenceBeat(idOf(slug)),
        id: `bt_pf${String(n + 1)}${String(k + 1)}`,
        ...(k > 0 && k % 2 === 0 ? { transition: "crossfade" } : {})
      })),
      durationOverrideSec: null,
      mediaTrim: null,
      audioSource: "voiceover",
      transition: "crossfade"
    };
  });
  const created = new Date(now - 3 * HOUR).toISOString();
  await writeFile(
    path.join(homeRoot, "sizzle-projects.json"),
    JSON.stringify({
      schemaVersion: 1,
      projects: [{
        id: PROJECT_ID,
        name: PROJECT_NAME,
        createdAt: created,
        modifiedAt: new Date(now - 20 * MIN).toISOString(),
        coverCaptureId: idOf("launch-board"),
        scenes,
        voice: "onyx",
        ttsModel: "tts-1-hd",
        ttsProvider: "openai",
        resolution: "1080p",
        outputPath: null,
        lastRenderedAt: null
      }]
    }, null, 2)
  );

  // --- cached narration audio + word timing for each scene (cache-only read)
  const ttsDir = path.join(homeRoot, "sizzle-cache", "tts");
  const timingDir = path.join(homeRoot, "sizzle-cache", "speech-timing");
  await mkdir(ttsDir, { recursive: true });
  await mkdir(timingDir, { recursive: true });
  for (let n = 0; n < scripts.length; n += 1) {
    const text = scripts[n]!.trim();
    const audio = await readFile(path.join(ASSETS, `narration-${String(n)}.mp3`));
    const meta = await loadJson<{ durationSec: number; words: WordTiming[] }>(`narration-${String(n)}.json`);
    await writeFile(path.join(ttsDir, `${sha24("openai", "tts-1-hd", "onyx", text)}.mp3`), audio);
    const audioHash = createHash("sha256").update(audio).digest("hex").slice(0, 24);
    await writeFile(
      path.join(timingDir, `${sha24("openai", "tts-1-hd", "onyx", text, audioHash)}.json`),
      JSON.stringify({
        text,
        durationSec: meta.durationSec,
        quality: "precise",
        words: meta.words.map((w, index) => ({
          index, word: w.word, normalized: normalizeWord(w.word), startSec: w.startSec, endSec: w.endSec
        })),
        warnings: []
      }, null, 2)
    );
  }

  // --- chat transcripts (text only on disk; activity chips are live events)
  const chats = path.join(homeRoot, "Documents", "PwrSnap", "Chats");
  const writeThread = async (dir: string, thread: {
    threadId: string; name: string; anchor: string; at: number;
    messages: Array<{ id: string; role: "user" | "assistant"; text: string }>;
  }): Promise<void> => {
    const full = path.join(chats, dir);
    await mkdir(full, { recursive: true });
    await writeFile(path.join(full, "pwrsnap-thread.json"), JSON.stringify({
      schemaVersion: 1,
      threadId: thread.threadId,
      name: thread.name,
      createdAt: new Date(thread.at).toISOString(),
      modifiedAt: new Date(thread.at + 90_000).toISOString(),
      anchorCaptureId: thread.anchor,
      focusHistory: [],
      archived: false,
      pinned: false
    }));
    await writeFile(
      path.join(full, "pwrsnap-thread.journal.jsonl"),
      thread.messages
        .map((m, i) => JSON.stringify({ kind: "message", message: { ...m, createdAt: thread.at + i * 40_000 } }))
        .join("\n") + "\n"
    );
  };
  await writeThread("portfolio-library-chat", {
    threadId: "thr_pf_library_1",
    name: "Basket drop",
    anchor: DASH,
    at: now - 6 * MIN,
    messages: LIBRARY_CHAT
  });
  await writeThread("portfolio-reel-chat", {
    threadId: "thr_pf_reel_1",
    name: "Launch reel",
    anchor: PROJECT_ID,
    at: now - 40 * MIN,
    messages: REEL_CHAT
  });
}

const LIBRARY_CHAT = [
  {
    id: "pf_lib_u1",
    role: "user" as const,
    text: "Point an arrow at the average basket drop, and put a box around Pacific Northwest in the top regions list."
  },
  {
    id: "pf_lib_a1",
    role: "assistant" as const,
    text: "Added a red arrow pointing at the 1.4% average basket drop and a blue box around Pacific Northwest. Both are separate layers, so you can move or delete either one."
  }
];
const LIBRARY_CHIPS = [
  "Read capture details", "Looked at the canvas", "Drew an arrow", "Drew a rectangle", "Looked at the canvas"
];
const REEL_CHAT = [
  {
    id: "pf_reel_u1",
    role: "user" as const,
    text: "Make a 20 second reel for the spring catalogue launch. Open on the launch board, show this week's storefront numbers, and end on the delivery zone fix."
  },
  {
    id: "pf_reel_a1",
    role: "assistant" as const,
    text: "Built two scenes. Scene 1 runs the launch board, the week 41 dashboard, the checkout funnel and the pricing page under one voiceover. Scene 2 covers the zone overlap: the form error, the zone map, then the 2.4 release notes. Clips cut on the narration, with a crossfade into the funnel and between scenes."
  },
  {
    id: "pf_reel_u2",
    role: "user" as const,
    text: "Tighten the second script so it ends on the catalogue going live."
  },
  {
    id: "pf_reel_a2",
    role: "assistant" as const,
    text: "Rewrote scene 2 to close on “the catalogue goes live” and re-timed its three clips to the new line. The reel now runs about 19 seconds."
  }
];
const REEL_CHIPS: Record<string, string[]> = {
  pf_reel_a1: ["Searched the library", "Added a sequence scene", "Added a sequence scene", "Wrote a script line", "Set a transition"],
  pf_reel_a2: ["Wrote a script line", "Retimed clips"]
};

async function sendAll(app: LaunchedApp, channel: string, body: unknown): Promise<void> {
  await app.electronApp.evaluate(({ BrowserWindow }, payload) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(payload.channel, payload.body);
    }
  }, { channel, body });
}

/** The VM has no Apple Intelligence; show the provider as a Mac that does. */
async function pushAppleReady(app: LaunchedApp): Promise<void> {
  await sendAll(app, EVENT_CHANNELS.appleFmStatusChanged, {
    status: {
      state: "ready",
      transport: "native",
      modelLabel: null,
      detail: null,
      macosVersion: "27.2",
      checkedAt: Date.now() + 30 * DAY
    }
  });
}

async function must<T extends { ok: boolean }>(label: string, result: Promise<T>): Promise<T> {
  const value = await result;
  expect(value.ok, `${label}: ${JSON.stringify(value)}`).toBe(true);
  return value;
}

async function launchDemo(): Promise<LaunchedApp> {
  await mkdir(DEBUG, { recursive: true });
  const ffmpeg = findFfmpeg();
  // eslint-disable-next-line no-console
  console.log(`[portfolio] ffmpeg: ${ffmpeg ?? "NOT FOUND"}`);
  if (!existsSync(path.resolve(here, "..", "build", "native", "window-list"))) {
    // eslint-disable-next-line no-console
    console.log("[portfolio] WARNING: no native window-list helper; run `pnpm build:native` or source-app icons show as letters");
  }
  const app = await launchPwrSnap({
    env: {
      // The seeds below are written under the scratch home; an inherited data
      // root would send the app's caches and chats somewhere else.
      PWRSNAP_DATA_ROOT: undefined,
      PWRSNAP_E2E_DISABLE_GPU: "1",
      PWRSNAP_E2E_APP_VERSION: APP_VERSION,
      ...(ffmpeg !== null ? { PWRSNAP_FFMPEG_PATH: ffmpeg } : {})
    },
    extraArgs: ["--force-device-scale-factor=2"],
    windowSize: WIN,
    seedUserData: seedHome
  });
  try {
    expect(await app.window.evaluate(() => window.devicePixelRatio)).toBe(2);
    await must("theme", app.dispatch("settings:write", { appearance: { theme: "light" } }));

    // Where each AI job runs: captions on the Apple model, with a local
    // (loopback, keyless) model as the fallback and for both chats.
    await soft("ai enabled", () => must("ai enabled", app.dispatch("settings:write", {
      ai: { enabled: true, consentAcceptedAt: new Date(Date.now() - 30 * DAY).toISOString() }
    })));
    await soft("ai routing", async () => {
      const connection = await must("connection", app.dispatch("customModels:saveConnection", {
        connection: {
          name: "Workshop server",
          baseUrl: "http://127.0.0.1:8080/v1",
          protocol: "openai-chat",
          auth: { type: "none" }
        }
      }));
      const connectionId = (connection as unknown as { value: { id: string } }).value.id;
      const models = await must("models", app.dispatch("customModels:setModels", {
        connectionId,
        models: [{
          displayName: "Juniper 12B Vision",
          modelId: "juniper-12b-vision",
          capabilities: { vision: true, streaming: true },
          maxOutputTokens: 4096
        }]
      }));
      const custom = `custom:${(models as unknown as { value: Array<{ id: string }> }).value[0]!.id}`;
      await must("chat routing", app.dispatch("settings:write", {
        ai: { defaults: { libraryChat: { provider: custom }, sizzleChat: { provider: custom } } }
      }));
      await must("caption routing", app.dispatch("settings:write", {
        ai: { defaults: { enrichment: { provider: "apple:system" } } }
      }));
      await must("caption fallback", app.dispatch("settings:write", {
        ai: { enrichmentFallback: { provider: custom }, enrichmentFallbackPaused: false }
      }));
    });

    await seedLibrary(app);
    await pushAppleReady(app);
    return app;
  } catch (cause) {
    await dumpAll(app, "launch-failed");
    await app.close().catch(() => undefined);
    throw cause;
  }
}

async function seedLibrary(app: LaunchedApp): Promise<void> {
  const tmp = path.join(app.homeRoot, "portfolio-tmp");
  const bundles = path.join(app.homeRoot, "Documents", "PwrSnap");
  await mkdir(tmp, { recursive: true });
  await mkdir(bundles, { recursive: true });
  const now = Date.now();

  const stills = [];
  for (const still of STILLS) {
    // persistBundleCapture consumes its temp file, so hand it a copy.
    const tempPath = path.join(tmp, `${still.slug}.png`);
    await copyFile(path.join(ASSETS, "stills", `${still.slug}.png`), tempPath);
    stills.push({ ...still, id: idOf(still.slug), tempPath, capturedAt: new Date(now - still.ago).toISOString() });
  }
  // One at a time: each call packs a 3200x2000 bundle, and a single batched
  // evaluate would run past the fixture's 10 s bound on slow hardware.
  for (const still of stills) {
    await app.electronApp.evaluate(async (_electron, s) => {
      const bridge = (globalThis as unknown as {
        __PWRSNAP_TEST__: { persistBundleCapture: (input: Record<string, unknown>) => Promise<unknown> };
      }).__PWRSNAP_TEST__;
      await bridge.persistBundleCapture({
        tempPath: s.tempPath,
        sourceApp: { bundleId: s.bundleId, appName: s.app },
        sourceWindowTitle: s.title,
        captureId: s.id,
        capturedAt: s.capturedAt,
        devicePixelRatio: 2,
        outputDir: s.outputDir
      });
    }, { ...still, outputDir: bundles });
  }

  const walk = await loadJson<{ durationSec: number }>("walkthrough.json");
  const videos = [
    { id: WALK, file: "storefront-walkthrough.mp4", durationSec: walk.durationSec, mic: true, ago: 20 * MIN, title: "Storefront — Crunch Co." },
    { id: CLIP, file: "launch-board-clip.mp4", durationSec: 9.6, mic: false, ago: DAY + 4 * HOUR, title: "Spring catalogue launch — Tasklane" }
  ];
  for (const video of videos) {
    const target = path.join(bundles, `${video.id}.mp4`);
    await copyFile(path.join(ASSETS, video.file), target);
    const byteSize = (await stat(target)).size;
    await app.electronApp.evaluate(async (_electron, v) => {
      const bridge = (globalThis as unknown as {
        __PWRSNAP_TEST__: {
          seedCapture: (input: Record<string, unknown>) => Promise<unknown>;
          seedVideoMetadata: (input: Record<string, unknown>) => void;
        };
      }).__PWRSNAP_TEST__;
      await bridge.seedCapture({
        id: v.id,
        kind: "video",
        captured_at: v.capturedAt,
        source_app_bundle_id: "com.apple.Safari",
        source_app_name: "Safari",
        source_window_title: v.title,
        src_path: v.target,
        width_px: 2560,
        height_px: 1600,
        device_pixel_ratio: 2,
        byte_size: v.byteSize,
        sha256: v.id
      });
      bridge.seedVideoMetadata({
        captureId: v.id,
        durationSec: v.durationSec,
        containerFormat: "mp4",
        hasSystemAudio: false,
        hasMicrophoneAudio: v.mic,
        requestedSystemAudio: false,
        requestedMicrophone: v.mic,
        subject: { kind: "region", rect: { x: 0, y: 0, w: 1280, h: 800 }, displayId: 1 }
      });
    }, { ...video, target, byteSize, capturedAt: new Date(now - video.ago).toISOString() });
  }

  // The agent's two annotations on the dashboard, as the chat tools write them.
  const layout = await loadJson<Record<string, Record<string, { x: number; y: number; w: number; h: number }>>>("layout.json");
  const delta = layout["storefront-dashboard"]!["kpi-delta-2"]!;
  const region = layout["storefront-dashboard"]!["region-0"]!;
  const stamp = new Date(now - 5 * MIN).toISOString();
  const common = (id: string, name: string): Record<string, unknown> => ({
    id, parent_id: null, name, visible: true, locked: false, opacity: 1, blend_mode: "normal",
    transform: [1, 0, 0, 1, 0, 0], z_index: 0, source: "codex", ai_run_id: null,
    applied_at: stamp, rejected_at: null, superseded_by: null, created_at: stamp, kind: "vector"
  });
  const layers = [
    {
      ...common("pfAiArrow0000001", "AI arrow"),
      shape: {
        kind: "arrow",
        from: { x: delta.x + delta.w + 0.1, y: delta.y - 0.016 },
        to: { x: delta.x + delta.w + 0.008, y: delta.y + delta.h / 2 },
        color: "#ff3b30"
      }
    },
    {
      ...common("pfAiRect00000001", "AI rectangle"),
      shape: {
        kind: "shape",
        shape: "rect",
        rect: { x: region.x - 0.007, y: region.y - 0.008, w: region.w + 0.014, h: region.h + 0.016 },
        color: "#2f7bff"
      }
    }
  ];
  for (const layer of layers) {
    const result = await app.dispatch("layers:upsert", {
      captureId: DASH, layer: layer as never, bumpZIndexToMax: true
    });
    // eslint-disable-next-line no-console
    if (!result.ok) console.log(`[portfolio] layers:upsert failed: ${JSON.stringify(result)}`);
  }

  await sendAll(app, EVENT_CHANNELS.capturesChanged, { changedIds: [...stills.map((s) => s.id), WALK, CLIP] });
  // The reel project shows up as a tile too, so count captures by id.
  await expect
    .poll(() => app.window.locator(".psl__cell[data-cell-id^='pf-']").count(), { timeout: 30_000 })
    .toBe(STILLS.length + 2);
}

async function dump(page: Page, label: string): Promise<void> {
  try {
    await mkdir(DEBUG, { recursive: true });
    await page.screenshot({ path: path.join(DEBUG, `${label}.png`), type: "png", timeout: 10_000 });
    await writeFile(path.join(DEBUG, `${label}.html`), await page.content());
  } catch (error) {
    // eslint-disable-next-line no-console
    console.log(`[portfolio] dump ${label} failed: ${String(error)}`);
  }
}

async function dumpAll(app: LaunchedApp, label: string): Promise<void> {
  let i = 0;
  for (const page of app.electronApp.windows()) {
    const stage = /stage=([\w-]+)/.exec(page.url())?.[1] ?? "library";
    if (stage === "region" || stage === "tray" || stage === "float-over") continue;
    await dump(page, `${label}-${stage}-${String(i)}`);
    i += 1;
  }
}

/** Try something that only improves the shot; log instead of failing. */
async function soft(label: string, action: () => Promise<unknown>): Promise<boolean> {
  try {
    await action();
    return true;
  } catch (error) {
    // eslint-disable-next-line no-console
    console.log(`[portfolio] soft step "${label}" did not hold: ${String(error).split("\n")[0]}`);
    return false;
  }
}

async function imagesLoaded(page: Page, selector: string): Promise<void> {
  await expect
    .poll(() => page.evaluate((sel) => {
      const imgs = Array.from(document.querySelectorAll<HTMLImageElement>(sel));
      return imgs.length > 0 && imgs.every((img) => img.complete && img.naturalWidth > 0);
    }, selector), { timeout: 30_000 })
    .toBe(true);
}

async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
}

async function shoot(app: LaunchedApp, page: Page, file: string): Promise<void> {
  await pushAppleReady(app);
  await settle(page);
  await page.waitForTimeout(400);
  const state = await page.evaluate(() => ({
    theme: document.documentElement.getAttribute("data-theme"),
    dpr: window.devicePixelRatio,
    w: window.innerWidth,
    h: window.innerHeight
  }));
  // eslint-disable-next-line no-console
  console.log(`[portfolio] ${file}: ${JSON.stringify(state)}`);
  expect(state.theme, "light theme").toBe("light");
  await mkdir(path.dirname(path.join(SHOTS, file)), { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, file), type: "png", caret: "hide" });
}

/** Give an auxiliary window the same 1600x1000 viewport as the Library.
 *  Native resize first; a window the screen clamps gets a device-metrics
 *  override instead (real layout at the requested size, not a rescale). */
async function sizeAuxWindow(app: LaunchedApp, page: Page, stage: string): Promise<void> {
  const read = (): Promise<{ w: number; h: number }> =>
    page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const cur = await read();
    if (cur.w === WIN.width && cur.h === WIN.height) return;
    await app.electronApp.evaluate(({ BrowserWindow }, target) => {
      const win = BrowserWindow.getAllWindows().find(
        (w) => !w.isDestroyed() && w.webContents.getURL().includes(`stage=${target.stage}`)
      );
      if (!win) throw new Error(`no ${target.stage} window`);
      win.setMinimumSize(0, 0);
      win.setContentSize(target.width, target.height + (target.attempt % 2));
      win.setContentSize(target.width, target.height);
    }, { ...WIN, stage, attempt });
    await page.waitForTimeout(350);
  }
  const cur = await read();
  if (cur.w === WIN.width && cur.h === WIN.height) return;
  // eslint-disable-next-line no-console
  console.log(`[portfolio] ${stage} window stuck at ${String(cur.w)}x${String(cur.h)}; using a device-metrics override`);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: WIN.width, height: WIN.height, deviceScaleFactor: 2, mobile: false
  });
  await expect.poll(read, { timeout: 10_000 }).toEqual({ w: WIN.width, h: WIN.height });
}

async function auxWindow(app: LaunchedApp, stage: string): Promise<Page> {
  let found: Page | undefined;
  await expect
    .poll(() => {
      found = app.electronApp.windows().find((page) => page.url().includes(`stage=${stage}`));
      return found !== undefined;
    }, { timeout: 20_000 })
    .toBe(true);
  const page = found!;
  await page.waitForLoadState("domcontentloaded");
  return page;
}

/** Deliver a finished assistant turn's activity chips the way a live turn
 *  does: re-commit the message under a turn id, then its tool calls. */
async function sendChips(
  app: LaunchedApp,
  surface: "library" | "sizzle",
  threadId: string,
  message: { id: string; text: string },
  chips: string[],
  createdAt: string
): Promise<void> {
  const committed = surface === "library" ? EVENT_CHANNELS.libraryChatMessageCommitted : EVENT_CHANNELS.sizzleChatMessageCommitted;
  const toolCall = surface === "library" ? EVENT_CHANNELS.libraryChatToolCall : EVENT_CHANNELS.sizzleChatToolCall;
  const turnId = `turn_${message.id}`;
  await sendAll(app, committed, {
    threadId,
    turnId,
    message: { id: message.id, role: "assistant", content: [{ kind: "text", text: message.text }], status: "complete", createdAt }
  });
  for (const [i, summary] of chips.entries()) {
    await sendAll(app, toolCall, { threadId, turnId, callId: `${turnId}_${String(i)}`, tool: "tool", ok: true, summary });
  }
}

/** Put AI drafts in the rail for the selected capture (no model ran). */
async function showDraft(app: LaunchedApp, page: Page, captureId: string): Promise<void> {
  // The rail's own read has to land first or it would overwrite the draft.
  await soft("rail idle pill", () =>
    expect(page.locator(".ps-codex-pill").first()).toBeVisible({ timeout: 10_000 }));
  await page.waitForTimeout(600);
  await expect
    .poll(async () => {
      await sendAll(app, EVENT_CHANNELS.aiRunUpdated, { enrichment: DRAFTS[captureId] });
      await page.waitForTimeout(250);
      return page.locator(".ps-codex-pill.is-ready").count();
    }, { timeout: 15_000 })
    .toBeGreaterThan(0);
}

async function openFocus(app: LaunchedApp, captureId: string): Promise<Page> {
  await must("openInLibrary", app.dispatch("library:openInLibrary", { captureId }));
  await expect(app.window.locator(".psl")).toHaveAttribute("data-mode", "focus", { timeout: 15_000 });
  return app.window;
}

async function writeFillerCache(app: LaunchedApp): Promise<number> {
  const walk = await loadJson<{ durationSec: number; words: WordTiming[] }>("walkthrough.json");
  // Fixture transcript → the app's real extraction. The contextual candidates
  // are approved the way the on-device classifier approves a true filler.
  const words = normalizeSpeechWords(walk.words, walk.durationSec);
  const { confirmed, contextual } = extractFillerCandidates(words, walk.durationSec);
  const suggestions = mergeFillerSuggestions(
    confirmed,
    contextual,
    contextual.map((candidate) => ({ id: candidate.id, safeToCut: true })),
    words,
    walk.durationSec
  );
  const dir = path.join(app.homeRoot, "render-cache", "video", WALK);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "fillers-v1-mixed-audio-v3-mic.json"), JSON.stringify({
    version: 1,
    audioPipelineVersion: "mixed-audio-v3",
    trackTag: "mic",
    transcriptBackend: "apple-speech",
    classifierBackend: "apple-fm",
    locale: "en-US",
    words,
    suggestions
  }));
  // eslint-disable-next-line no-console
  console.log(`[portfolio] filler suggestions: ${suggestions.map((s) => `${s.category}:${s.text}`).join(" | ")}`);
  return suggestions.length;
}

test.describe("portfolio shots", () => {
  test.skip(process.env.PWRSNAP_PORTFOLIO_SHOTS !== "1", "capture job; set PWRSNAP_PORTFOLIO_SHOTS=1");
  test.skip(process.platform !== "darwin", "captured on macOS");
  test.setTimeout(300_000);

  test.beforeAll(async ({}, testInfo) => {
    testInfo.setTimeout(600_000);
    await ensureAssets(findFfmpeg());
  });

  test("01 video editor with speech cut suggestions", async () => {
    const app = await launchDemo();
    try {
      const count = await writeFillerCache(app);
      expect(count).toBeGreaterThan(2);
      const page = await openFocus(app, WALK);
      await expect(page.locator('[data-testid="video-stage"]')).toBeVisible({ timeout: 20_000 });
      await expect(page.locator('[data-testid="video-timeline"]')).toBeVisible({ timeout: 20_000 });
      await soft("filmstrip", () => imagesLoaded(page, ".vtl__film-img"));
      await soft("waveform", () => expect(page.locator("canvas.vtl__wave-canvas").first()).toBeVisible({ timeout: 30_000 }));
      await soft("video frame", () => expect
        .poll(() => page.evaluate(() => (document.querySelector("video")?.readyState ?? 0) >= 2), { timeout: 30_000 })
        .toBe(true));
      // Scrub to a frame with something to look at, the way a user would.
      await soft("scrub", async () => {
        const walk = await loadJson<{ durationSec: number }>("walkthrough.json");
        const box = (await page.locator(".vtl__strip").boundingBox())!;
        await page.mouse.click(box.x + box.width * (13.3 / walk.durationSec), box.y + 18);
        await page.waitForTimeout(1200);
        // eslint-disable-next-line no-console
        console.log(`[portfolio] transport: ${(await page.locator('[data-testid="video-transport"]').innerText()).replace(/\s+/g, " ")}`);
      });
      await soft("draft", () => showDraft(app, page, WALK));
      await page.mouse.move(700, 4);
      await soft("editor variant", () => shoot(app, page, "variants/01d-video-editor.png"));

      await page.locator('[data-testid="video-transport-fillers"]').click();
      await expect(page.locator('[data-testid="filler-suggestions-panel"]')).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('[data-testid="filler-suggestions-list"]')).toBeVisible({ timeout: 20_000 });
      const idle = await soft("cut idle chip", () =>
        expect(page.locator('[data-testid="video-timeline-cut-idle"]')).toBeVisible({ timeout: 45_000 }));
      await page.mouse.move(700, 4);
      await shoot(app, page, "variants/01a-no-idle-preview.png");
      // Hovering the chip previews the idle stretch it would cut.
      if (idle) {
        await page.locator('[data-testid="video-timeline-cut-idle"]').hover();
        await page.waitForTimeout(500);
      }
      await shoot(app, page, "01-video-cut-suggestions.png");
      await soft("applied variant", async () => {
        await page.mouse.move(700, 4);
        await page.locator('[data-testid^="filler-accept-"]').first().click();
        await page.waitForTimeout(600);
        if (idle) {
          await page.locator('[data-testid="video-timeline-cut-idle"]').hover();
          await page.waitForTimeout(500);
        }
        await shoot(app, page, "variants/01c-one-cut-applied.png");
      });
    } catch (cause) {
      await dumpAll(app, "01-failed");
      throw cause;
    } finally {
      await app.close();
    }
  });

  test("02 sizzle reel composer", async () => {
    const app = await launchDemo();
    try {
      await must("sizzle:open", app.dispatch("sizzle:open", { projectId: PROJECT_ID }));
      const page = await auxWindow(app, "sizzle");
      await sizeAuxWindow(app, page, "sizzle");
      await expect(page.locator('[data-testid="sizzle-timeline"]')).toBeVisible({ timeout: 30_000 });
      await expect(page.locator("textarea.szl__scene-script").first()).toBeVisible({ timeout: 15_000 });
      await soft("clip thumbs", () => imagesLoaded(page, '[data-testid="sizzle-timeline-clips"] img'));
      await soft("stage image", () => imagesLoaded(page, '[data-testid="sizzle-reel-stage"] img'));
      await expect(page.locator('[data-testid^="message-list-msg-"]')).toHaveCount(REEL_CHAT.length, { timeout: 20_000 });
      await soft("narration waveform", () =>
        expect(page.locator('[data-testid="sizzle-timeline-wave-0"]')).toBeVisible({ timeout: 20_000 }));
      await soft("fit zoom", async () => {
        await page.locator('[data-testid="sizzle-timeline-zoom-fit"]').click();
        await page.waitForTimeout(600);
      });
      await dump(page, "02-before-chips");
      await soft("chips", async () => {
        for (const message of REEL_CHAT) {
          const chips = REEL_CHIPS[message.id];
          if (chips === undefined) continue;
          await sendChips(app, "sizzle", "thr_pf_reel_1", message, chips, new Date().toISOString());
        }
        await expect(page.locator('[data-testid="message-list-chip"]')).toHaveCount(7, { timeout: 10_000 });
      });
      await page.waitForTimeout(1500);
      await page.mouse.move(700, 4);
      await shoot(app, page, "variants/02a-head-at-start.png");
      await soft("scrub reel", async () => {
        const box = (await page.locator('[data-testid="sizzle-timeline-ruler"]').boundingBox())!;
        await page.mouse.click(box.x + box.width * 0.2, box.y + box.height / 2);
        await page.waitForTimeout(1500);
        // eslint-disable-next-line no-console
        console.log(`[portfolio] reel silent labels: ${String(await page.locator('[data-testid="sizzle-reel-silent"]').count())}`);
      });
      await soft("stage image", () => imagesLoaded(page, '[data-testid="sizzle-reel-stage"] img'));
      await page.mouse.move(700, 4);
      await shoot(app, page, "02-sizzle-reel-composer.png");
    } catch (cause) {
      await dumpAll(app, "02-failed");
      throw cause;
    } finally {
      await app.close();
    }
  });

  test("03 library grid with AI drafts", async () => {
    const app = await launchDemo();
    try {
      const page = app.window;
      await expect(page.locator(".psl")).toHaveAttribute("data-mode", "grid");
      await soft("thumbs", () => imagesLoaded(page, ".psl__cell img"));
      await page.locator(`.psl__cell[data-cell-id="${DASH}"]`).click();
      await expect(page.locator(`.psl__cell[data-cell-id="${DASH}"].is-selected`)).toHaveCount(1);
      await dump(page, "03-before-draft");
      await showDraft(app, page, DASH);
      await soft("copy sizes settle", () =>
        expect(page.locator(".psl__copy-eyebrow-meta").filter({ hasText: "rendering files" })).toHaveCount(0, { timeout: 30_000 }));
      await page.mouse.move(700, 4);
      await shoot(app, page, "03-library-ai-drafts.png");
    } catch (cause) {
      await dumpAll(app, "03-failed");
      throw cause;
    } finally {
      await app.close();
    }
  });

  test("04 library chat annotated a capture", async () => {
    const app = await launchDemo();
    try {
      const page = await openFocus(app, DASH);
      await expect(page.locator('[data-testid="editor-image"]')).toBeVisible({ timeout: 20_000 });
      await page.locator('[data-testid="psl-right-tab-chat"]').click();
      await expect(page.locator('[data-testid^="message-list-msg-"]')).toHaveCount(LIBRARY_CHAT.length, { timeout: 20_000 });
      await dump(page, "04-before-chips");
      await soft("chips", async () => {
        await sendChips(app, "library", "thr_pf_library_1", LIBRARY_CHAT[1]!, LIBRARY_CHIPS, new Date().toISOString());
        await expect(page.locator('[data-testid="message-list-chip"]')).toHaveCount(LIBRARY_CHIPS.length, { timeout: 10_000 });
      });
      await soft("copy sizes settle", () =>
        expect(page.locator(".psl__copy-eyebrow-meta").filter({ hasText: "rendering files" })).toHaveCount(0, { timeout: 30_000 }));
      await page.mouse.move(700, 4);
      await shoot(app, page, "04-library-chat-annotations.png");
    } catch (cause) {
      await dumpAll(app, "04-failed");
      throw cause;
    } finally {
      await app.close();
    }
  });

  test("05 settings: where each AI job runs", async () => {
    const app = await launchDemo();
    try {
      await must("settings:open", app.dispatch("settings:open", { page: "ai-features" }));
      const page = await auxWindow(app, "settings");
      await sizeAuxWindow(app, page, "settings");
      await expect(page.locator("h1.pss__main-title")).toHaveText("AI Features", { timeout: 20_000 });
      const ready = async (needle: string): Promise<void> => {
        await expect
          .poll(async () => {
            await pushAppleReady(app);
            await page.waitForTimeout(300);
            return (await page.locator("body").innerText()).includes(needle);
          }, { timeout: 30_000 })
          .toBe(true);
        await page.waitForTimeout(1500);
        await pushAppleReady(app);
      };
      await soft("apple ready (features)", () => ready("on this Mac"));
      await page.mouse.move(800, 4);
      await shoot(app, page, "05-settings-ai-features.png");

      await must("settings:open ai", app.dispatch("settings:open", { page: "ai" }));
      await expect(page.locator("h1.pss__main-title")).toHaveText("AI Providers", { timeout: 20_000 });
      await soft("apple ready (providers)", () => ready("Ready"));
      await page.mouse.move(800, 4);
      await shoot(app, page, "07-settings-ai-providers.png");
    } catch (cause) {
      await dumpAll(app, "05-failed");
      throw cause;
    } finally {
      await app.close();
    }
  });

  test("06 video render queue", async () => {
    const app = await launchDemo();
    try {
      const page = await openFocus(app, WALK);
      await expect(page.locator('[data-testid="video-timeline"]')).toBeVisible({ timeout: 20_000 });
      await soft("filmstrip", () => imagesLoaded(page, ".vtl__film-img"));
      await soft("waveform", () => expect(page.locator("canvas.vtl__wave-canvas").first()).toBeVisible({ timeout: 30_000 }));
      await soft("draft", () => showDraft(app, page, WALK));
      await expect(page.locator(".fo__copy-btn.is-render-required").first()).toBeVisible({ timeout: 30_000 });
      const gif = page.locator('[data-testid="psl-copy-row-video-gif"] .fo__copy-btn');
      const mp4 = page.locator('[data-testid="psl-copy-row-video-mp4"] .fo__copy-btn');
      // eslint-disable-next-line no-console
      console.log(`[portfolio] export cards: gif ${String(await gif.count())}, mp4 ${String(await mp4.count())}`);
      // The two slow GIFs first, so they hold both encode slots while the rest queue.
      for (const card of [gif.nth(2), gif.nth(1), mp4.nth(2), mp4.nth(1), gif.nth(0), mp4.nth(0)]) {
        await card.click({ timeout: 5_000 }).catch((error: unknown) => {
          // eslint-disable-next-line no-console
          console.log(`[portfolio] card click failed: ${String(error).split("\n")[0]}`);
        });
        await page.waitForTimeout(120);
      }
      const toast = page.locator('[data-testid="video-render-queue-toast"]');
      await expect(toast).toBeVisible({ timeout: 15_000 });
      await soft("expand", async () => {
        if ((await toast.getAttribute("data-state")) !== "expanded") {
          await page.locator('[data-testid="render-queue-toggle"]').click();
        }
        await expect(toast).toHaveAttribute("data-state", "expanded", { timeout: 5_000 });
      });
      await page.mouse.move(700, 4);
      await shoot(app, page, "variants/06a-render-queue-start.png");
      await soft("progress", () => expect
        .poll(async () => /\b([1-9]\d?)%/.test(await toast.innerText()), { timeout: 45_000, intervals: [200] })
        .toBe(true));
      // eslint-disable-next-line no-console
      console.log(`[portfolio] queue: ${(await toast.innerText()).replace(/\s+/g, " ").slice(0, 400)}`);
      await shoot(app, page, "06-video-render-queue.png");
      await page.waitForTimeout(3000);
      await shoot(app, page, "variants/06b-render-queue-later.png");
      await soft("compact variant", async () => {
        await page.locator('[data-testid="render-queue-toggle"]').click();
        await page.waitForTimeout(500);
        await shoot(app, page, "variants/06c-render-queue-compact.png");
      });
    } catch (cause) {
      await dumpAll(app, "06-failed");
      throw cause;
    } finally {
      await app.close();
    }
  });
});
