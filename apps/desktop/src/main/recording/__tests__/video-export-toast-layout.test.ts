// Real headless Chromium verification of Render Queue Toast layout stability
// across queued, rendering percentage ticks, ready, cancelled, failed, and
// compact ↔ expanded transitions, ensuring 0 px shift of surrounding Library
// content and 0 px horizontal/vertical jitter during live progress updates.
//
// When PWRSNAP_EXPORT_UX_SCREENSHOT_DIR is set, also captures 100% contrived
// PNG screenshots for PR review evidence.

import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { describe, expect, test } from "vitest";
import { EVENT_CHANNELS } from "@pwrsnap/shared";

const hasChromium = (() => {
  try {
    const executable = chromium.executablePath();
    return typeof executable === "string" && executable.length > 0 && existsSync(executable);
  } catch {
    return false;
  }
})();

type Rect = { x: number; y: number; width: number; height: number };

function expectSameRect(a: Rect, b: Rect): void {
  expect(Math.abs(a.x - b.x)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(a.y - b.y)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(a.width - b.width)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(a.height - b.height)).toBeLessThanOrEqual(0.5);
}

describe.skipIf(!hasChromium)("VideoRenderQueueToast headless Chromium layout stability", () => {
  test("compact/expanded transitions and live progress ticks never shift surrounding Library layout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pwrsnap-toast-layout-"));
    const screenshotDir = process.env.PWRSNAP_EXPORT_UX_SCREENSHOT_DIR;
    if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });

    const { build } = await import("vite");

    await build({
      configFile: false,
      logLevel: "error",
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: {
        outDir: dir,
        emptyOutDir: false,
        cssCodeSplit: false,
        lib: {
          entry: resolve(__dirname, "video-export-toast.fixture.tsx"),
          formats: ["iife"],
          name: "ToastLayoutFixture",
          fileName: () => "bundle.js"
        }
      }
    });

    const { readdirSync } = await import("node:fs");
    const builtFiles = readdirSync(dir);
    const cssName = builtFiles.find((f) => f.endsWith(".css")) ?? "style.css";

    await writeFile(
      join(dir, "index.html"),
      `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/${cssName}"></head><body style="margin:0"><div id="root"></div><script src="/bundle.js"></script></body></html>`
    );

    const { readFile } = await import("node:fs/promises");
    const server = createServer(async (req, res) => {
      const path = new URL(req.url!, "http://127.0.0.1").pathname;
      const safeName = path === "/" ? "index.html" : path.replace(/^\/+/, "");
      const mime = safeName.endsWith(".html")
        ? "text/html; charset=utf-8"
        : safeName.endsWith(".js")
          ? "text/javascript; charset=utf-8"
          : safeName.endsWith(".css")
            ? "text/css; charset=utf-8"
            : safeName.endsWith(".woff2")
              ? "font/woff2"
              : "application/octet-stream";
      try {
        const body = await readFile(join(dir, safeName));
        res.writeHead(200, { "content-type": mime }).end(body);
      } catch {
        res.writeHead(404).end();
      }
    });

    const browser = await chromium.launch({ headless: true });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("server failed to bind");
      const page = await browser.newPage({ viewport: { width: 1120, height: 680 } });
      page.setDefaultTimeout(5_000);
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => {
        pageErrors.push(err.message);
        console.error("Fixture pageerror:", err.message);
      });

      await page.addInitScript(
        ({ progressChannel, settingsChannel }: { progressChannel: string; settingsChannel: string }) => {
          const handlers = new Map<string, Set<(payload: unknown) => void>>();
          const pendingExports = new Map<string, (value: unknown) => void>();
          let highCached = false;
          const recordingPrefs = { mp4IncludeMicrophone: true, mp4IncludeSystemAudio: true };

          Object.assign(window, {
            __emitRenderProgress: (payload: unknown) => {
              const set = handlers.get(progressChannel);
              if (!set) return;
              for (const fn of set) fn(payload);
            },
            __finishExport: (runId: string, result: unknown) => {
              if ((result as { ok?: boolean })?.ok) highCached = true;
              const resolve = pendingExports.get(runId);
              if (resolve) {
                pendingExports.delete(runId);
                resolve(result);
              }
            },
            pwrsnapApi: {
              platform: "darwin",
              on: (channel: string, cb: (payload: unknown) => void) => {
                let set = handlers.get(channel);
                if (!set) {
                  set = new Set();
                  handlers.set(channel, set);
                }
                set.add(cb);
                return () => set?.delete(cb);
              },
              startVideoDrag: () => undefined,
              dispatch: async (name: string, req: Record<string, unknown>) => {
                if (name === "settings:read") {
                  return {
                    ok: true,
                    value: { recording: { ...recordingPrefs } }
                  };
                }
                if (name === "settings:write") {
                  const rec = (req.recording ?? {}) as Partial<typeof recordingPrefs>;
                  if (rec.mp4IncludeMicrophone !== undefined) {
                    recordingPrefs.mp4IncludeMicrophone = rec.mp4IncludeMicrophone;
                  }
                  if (rec.mp4IncludeSystemAudio !== undefined) {
                    recordingPrefs.mp4IncludeSystemAudio = rec.mp4IncludeSystemAudio;
                  }
                  const set = handlers.get(settingsChannel);
                  if (set) {
                    for (const fn of set) fn({ settings: { recording: { ...recordingPrefs } } });
                  }
                  return { ok: true, value: undefined };
                }
                if (name === "video:presetMetrics") {
                  const mp4Audio = {
                    includeMicrophone: recordingPrefs.mp4IncludeMicrophone,
                    includeSystemAudio: recordingPrefs.mp4IncludeSystemAudio
                  };
                  const audioSuffix = `s${mp4Audio.includeSystemAudio ? 1 : 0}m${mp4Audio.includeMicrophone ? 1 : 0}`;
                  const isHighHit = highCached && mp4Audio.includeMicrophone && mp4Audio.includeSystemAudio;
                  return {
                    ok: true,
                    value: {
                      mp4Audio,
                      metrics: [
                        {
                          format: "gif",
                          preset: "low",
                          widthPx: 480,
                          heightPx: 312,
                          byteSize: 28_400_000,
                          fromCache: false,
                          cacheKey: "ck-gif-low",
                          estimatedRenderMs: 42_000,
                          requiresExplicitRender: true
                        },
                        {
                          format: "gif",
                          preset: "med",
                          widthPx: 540,
                          heightPx: 350,
                          byteSize: 51_200_000,
                          fromCache: false,
                          cacheKey: "ck-gif-med",
                          estimatedRenderMs: 58_000,
                          requiresExplicitRender: true
                        },
                        {
                          format: "gif",
                          preset: "high",
                          widthPx: 720,
                          heightPx: 468,
                          byteSize: 89_500_000,
                          fromCache: false,
                          cacheKey: "ck-gif-high",
                          estimatedRenderMs: 92_000,
                          requiresExplicitRender: true
                        },
                        {
                          format: "mp4",
                          preset: "low",
                          widthPx: 720,
                          heightPx: 468,
                          byteSize: 8_200_000,
                          fromCache: false,
                          cacheKey: `ck-mp4-low-${audioSuffix}`,
                          estimatedRenderMs: 28_000,
                          requiresExplicitRender: true
                        },
                        {
                          format: "mp4",
                          preset: "med",
                          widthPx: 1080,
                          heightPx: 702,
                          byteSize: 16_400_000,
                          fromCache: false,
                          cacheKey: `ck-mp4-med-${audioSuffix}`,
                          estimatedRenderMs: 36_000,
                          requiresExplicitRender: true
                        },
                        {
                          format: "mp4",
                          preset: "high",
                          widthPx: 1512,
                          heightPx: 982,
                          byteSize: isHighHit ? 18_900_000 : 21_500_000,
                          fromCache: isHighHit,
                          cacheKey: `ck-mp4-high-${audioSuffix}`,
                          estimatedRenderMs: isHighHit ? 0 : 48_000,
                          requiresExplicitRender: !isHighHit
                        }
                      ]
                    }
                  };
                }
                if (name === "video:export") {
                  return new Promise((resolve) => {
                    pendingExports.set(String(req.runId), resolve);
                  });
                }
                if (name === "video:cancelExport") {
                  const runId = String(req.runId);
                  const resolve = pendingExports.get(runId);
                  if (resolve) {
                    pendingExports.delete(runId);
                    resolve({
                      ok: false,
                      error: { kind: "render", code: "video_export_cancelled", message: "Cancelled" }
                    });
                  }
                  return { ok: true, value: undefined };
                }
                return { ok: true, value: { path: "/tmp/out.mp4" } };
              }
            }
          });
        },
        {
          progressChannel: EVENT_CHANNELS.renderProgress,
          settingsChannel: EVENT_CHANNELS.settingsChanged
        }
      );

      await page.goto(`http://127.0.0.1:${addr.port}/`);
      await page.waitForSelector('[data-testid="psl-copy-row-video-mp4"]');

      const measure = async (selector: string): Promise<Rect> => {
        const box = await page.locator(selector).boundingBox();
        if (!box) throw new Error(`Missing element ${selector}`);
        return box;
      };

      const stageBefore = await measure('[data-testid="fixture-stage"]');
      const railBefore = await measure('[data-testid="fixture-rail"]');

      // Hover High MP4 card to confirm explicit Render tooltip and capture "render-first" view.
      const highCardBtn = page.locator('[data-testid="psl-copy-row-video-mp4"] .fo__copy-card').nth(2).locator("button.fo__copy-btn");
      expect(await highCardBtn.getAttribute("data-tip")).toBe("Render High MP4 · ⌘6");
      await highCardBtn.hover();
      await page.waitForTimeout(420);
      if (screenshotDir) {
        await page.screenshot({ path: join(screenshotDir, "01-render-first-cards.png") });
      }

      // Click High MP4 to enqueue render → compact toast appears.
      await highCardBtn.click();
      await page.waitForSelector('[data-testid="video-render-queue-toast"][data-state="compact"]');
      // Wait for the 160ms entrance transform to settle before baselining the toast's y coordinate.
      await page.waitForTimeout(220);

      const runIdHigh = await page.evaluate(() => {
        const q = (window as unknown as { __renderQueue: { state: { jobs: Array<{ runId: string }> } } }).__renderQueue;
        return q.state.jobs[0]!.runId;
      });

      const toastQueuedRect = await measure('[data-testid="video-render-queue-toast"]');
      expectSameRect(await measure('[data-testid="fixture-stage"]'), stageBefore);
      expectSameRect(await measure('[data-testid="fixture-rail"]'), railBefore);

      // Tick progress 0% → 9% → 42% → 99% and assert 0 px width/height jitter!
      for (const ratio of [0, 0.09, 0.42, 0.99]) {
        await page.evaluate(
          ({ runId, r }) => {
            (window as unknown as { __emitRenderProgress: (p: unknown) => void }).__emitRenderProgress({
              runId,
              captureId: "fixture-heavy-walkthrough",
              format: "mp4",
              preset: "high",
              phase: "encoding",
              ratio: r
            });
          },
          { runId: runIdHigh, r: ratio }
        );
        const tickRect = await measure('[data-testid="video-render-queue-toast"]');
        expectSameRect(tickRect, toastQueuedRect);
        expectSameRect(await measure('[data-testid="fixture-stage"]'), stageBefore);
        expectSameRect(await measure('[data-testid="fixture-rail"]'), railBefore);
        if (ratio === 0.42 && screenshotDir) {
          await page.screenshot({ path: join(screenshotDir, "02-toast-compact-rendering.png") });
        }
      }

      // Complete High MP4 first so we can verify & screenshot the compact Ready toast
      // (Copy / Save / Reveal / Drag / Dismiss) and the flipped cached File handle!
      await page.evaluate(
        ({ runId }) => {
          const w = window as unknown as {
            __finishExport: (id: string, res: unknown) => void;
          };
          w.__finishExport(runId, {
            ok: true,
            value: {
              path: "/cache/demo-high.mp4",
              byteSize: 18_900_000,
              widthPx: 1512,
              heightPx: 982,
              durationSec: 278,
              fromCache: false,
              cacheKey: "ck-mp4-high-s1m1"
            }
          });
        },
        { runId: runIdHigh }
      );

      // Verify High MP4 card flipped to cached instant File handle!
      const highChip = page.locator('[data-testid="psl-copy-row-video-mp4"] .fo__copy-card').nth(2).locator("a.fo__copy-file");
      await page.waitForFunction(
        () =>
          document
            .querySelectorAll('[data-testid="psl-copy-row-video-mp4"] .fo__copy-card')[2]
            ?.querySelector("a.fo__copy-file")
            ?.getAttribute("draggable") === "true"
      );
      expect(await highChip.textContent()).toBe("File");
      expect(await highChip.getAttribute("draggable")).toBe("true");
      expectSameRect(await measure('[data-testid="fixture-stage"]'), stageBefore);
      expectSameRect(await measure('[data-testid="fixture-rail"]'), railBefore);
      if (screenshotDir) {
        await page.waitForTimeout(180);
        await page.screenshot({ path: join(screenshotDir, "03-toast-compact-ready.png") });
      }

      // Enqueue Med MP4, Low MP4, and Low GIF so expanded view shows queued, ready, cancelled, and failed.
      await page.locator('[data-testid="psl-copy-row-video-mp4"] .fo__copy-card').nth(1).locator("button.fo__copy-btn").click();
      await page.locator('[data-testid="psl-copy-row-video-mp4"] .fo__copy-card').nth(0).locator("button.fo__copy-btn").click();
      await page.locator('[data-testid="psl-copy-row-video-gif"] .fo__copy-card').nth(0).locator("button.fo__copy-btn").click();

      await page.evaluate(() => {
        const w = window as unknown as {
          __finishExport: (id: string, res: unknown) => void;
          __renderQueue: {
            state: {
              jobs: Array<{
                id: string;
                runId: string;
                coords: { format: string; preset: string };
              }>;
            };
            cancelJob: (id: string) => void;
          };
        };
        const med = w.__renderQueue.state.jobs.find(
          (j) => j.coords.format === "mp4" && j.coords.preset === "med"
        );
        if (med) w.__renderQueue.cancelJob(med.id);
        const gifLow = w.__renderQueue.state.jobs.find(
          (j) => j.coords.format === "gif" && j.coords.preset === "low"
        );
        if (gifLow) {
          w.__finishExport(gifLow.runId, {
            ok: false,
            error: {
              kind: "render",
              code: "video_export_failed",
              message: "FFmpeg palette pass timed out. Retry the export."
            }
          });
        }
      });

      // Expand toast from compact!
      await page.locator('[data-testid="render-queue-toggle"]').click();
      await page.waitForSelector('[data-testid="video-render-queue-toast"][data-state="expanded"]');

      const expandedRect = await measure('[data-testid="video-render-queue-toast"]');
      // Same width, anchored bottom-left, 0 px shift on Library stage & rail!
      expect(Math.abs(expandedRect.width - toastQueuedRect.width)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(expandedRect.x - toastQueuedRect.x)).toBeLessThanOrEqual(0.5);
      expectSameRect(await measure('[data-testid="fixture-stage"]'), stageBefore);
      expectSameRect(await measure('[data-testid="fixture-rail"]'), railBefore);
      expect(pageErrors).toEqual([]);

      if (screenshotDir) {
        await page.screenshot({ path: join(screenshotDir, "04-toast-expanded-queue.png") });
      }

      // Collapse back to compact and assert 0 px shift!
      await page.locator('[data-testid="render-queue-toggle"]').click();
      await page.waitForSelector('[data-testid="video-render-queue-toast"][data-state="compact"]');
      expectSameRect(await measure('[data-testid="fixture-stage"]'), stageBefore);
      expectSameRect(await measure('[data-testid="fixture-rail"]'), railBefore);

      // Exercise muted MP4 warning callouts (sidebar + active toast + ready toast) with 0 px layout shift!
      await page.evaluate(() => {
        const w = window as unknown as {
          __renderQueue: {
            state: { jobs: Array<{ id: string; status: string }> };
            cancelJob: (id: string) => void;
            dismissToast: () => void;
          };
        };
        for (const job of w.__renderQueue.state.jobs) {
          if (job.status === "queued" || job.status === "rendering") {
            w.__renderQueue.cancelJob(job.id);
          }
        }
      });
      await page.waitForTimeout(50);
      await page.evaluate(() => {
        (window as unknown as { __renderQueue: { dismissToast: () => void } }).__renderQueue.dismissToast();
      });

      // Turn Mic and System audio OFF → sidebar shows unmistakable warning callout.
      await page.locator('button.psl__copy-audio-toggle[data-track="microphone"]').click();
      await page.locator('button.psl__copy-audio-toggle[data-track="systemAudio"]').click();
      await page.waitForSelector('[data-testid="psl-copy-audio-warning"]');
      expect(await page.locator('[data-testid="psl-copy-audio-warning"]').textContent()).toContain(
        "Mic & System audio are OFF — MP4 exports muted"
      );
      // Verify visible breathing room between the warning callout and the MP4 preset cards below it.
      const warningRect = await measure('[data-testid="psl-copy-audio-warning"]');
      const mp4RowRect = await measure('[data-testid="psl-copy-row-video-mp4"]');
      expect(mp4RowRect.y - (warningRect.y + warningRect.height)).toBeGreaterThanOrEqual(6);

      // Start muted High MP4 render → compact toast displays non-blocking audio warning while rendering.
      await highCardBtn.click();
      await page.waitForSelector('[data-testid="render-queue-audio-warning"]');
      const mutedRunId = await page.evaluate(() => {
        const q = (window as unknown as { __renderQueue: { state: { jobs: Array<{ runId: string }> } } }).__renderQueue;
        return q.state.jobs[0]!.runId;
      });
      await page.evaluate(
        ({ runId }) => {
          (window as unknown as { __emitRenderProgress: (p: unknown) => void }).__emitRenderProgress({
            runId,
            captureId: "fixture-heavy-walkthrough",
            format: "mp4",
            preset: "high",
            phase: "encoding",
            ratio: 0.56
          });
        },
        { runId: mutedRunId }
      );
      await page.waitForTimeout(180);
      expectSameRect(await measure('[data-testid="fixture-stage"]'), stageBefore);
      expectSameRect(await measure('[data-testid="fixture-rail"]'), railBefore);
      if (screenshotDir) {
        await page.screenshot({ path: join(screenshotDir, "05-muted-rendering-warning.png") });
      }

      // Finish muted render → compact Ready toast keeps warning right above Copy/Save/Reveal/Drag.
      await page.evaluate(
        ({ runId }) => {
          (window as unknown as { __finishExport: (id: string, res: unknown) => void }).__finishExport(
            runId,
            {
              ok: true,
              value: {
                path: "/cache/demo-high-muted.mp4",
                byteSize: 17_200_000,
                widthPx: 1512,
                heightPx: 982,
                durationSec: 278,
                fromCache: false,
                cacheKey: "ck-mp4-high-s0m0"
              }
            }
          );
        },
        { runId: mutedRunId }
      );
      await page.waitForTimeout(180);
      expect(await page.locator('[data-testid="render-queue-audio-warning"]').textContent()).toContain(
        "Mic & System audio were OFF — rendered muted"
      );
      expectSameRect(await measure('[data-testid="fixture-stage"]'), stageBefore);
      expectSameRect(await measure('[data-testid="fixture-rail"]'), railBefore);
      if (screenshotDir) {
        await page.screenshot({ path: join(screenshotDir, "06-muted-ready-warning.png") });
      }
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
      server.closeAllConnections();
      if (server.listening) {
        await new Promise<void>((done) => server.close(() => done()));
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
