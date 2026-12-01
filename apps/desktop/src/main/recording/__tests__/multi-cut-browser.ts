import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { fileResponse } from "../../protocol-file-response";
import type { VideoRange } from "@pwrsnap/shared";
import { expect } from "vitest";

export async function openCutFixture(directory: string, source: string, width: number, height: number, duration: number, microphone: boolean) {
  const { build } = await import("vite");
  const { chromium } = await import("@playwright/test");
  await build({
    configFile: false, logLevel: "error",
    define: { "process.env.NODE_ENV": JSON.stringify("development") },
    build: { outDir: directory, emptyOutDir: false, lib: {
      entry: resolve(__dirname, "multi-cut-player.fixture.tsx"), formats: ["iife"], name: "CutFixture",
      fileName: () => "player.js"
    } }
  });
  await writeFile(join(directory, "player.html"), '<div id="root"></div><script src="player.js"></script>');
  const files = new Map([
    ["/player.html", join(directory, "player.html")], ["/player.js", join(directory, "player.js")],
    ["/source.mp4", source]
  ]);
  // Headless Chromium has no Electron custom schemes. Serve the same
  // ranged response the capture protocol returns, streaming under
  // backpressure and cancelling the body when Chromium abandons a seek.
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const path = files.get(url.pathname);
    if (!path) {
      res.writeHead(404, { "cache-control": "no-store" }).end();
      return;
    }
    try {
      const controller = new AbortController();
      res.once("close", () => { if (!res.writableFinished) controller.abort(); });
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(name, value);
      }
      const response = await fileResponse(path, new Request(url, { headers, signal: controller.signal }), { cors: true });
      if (controller.signal.aborted) return;
      const outgoing = Object.fromEntries(response.headers);
      if (url.pathname === "/player.js") outgoing["content-type"] = "text/javascript";
      if (url.pathname === "/player.html") outgoing["content-type"] = "text/html";
      res.writeHead(response.status, outgoing);
      if (response.body) await pipeline(Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>), res);
      else res.end();
    } catch {
      res.destroy();
    }
  });
  const browser = await chromium.launch({ headless: true, args: ["--autoplay-policy=no-user-gesture-required"] });
  const close = async () => {
    try {
      await browser.close();
    } finally {
      server.closeAllConnections();
      if (server.listening) await new Promise<void>(done => server.close(() => done()));
    }
  };
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Fixture server has no port");
    const origin = `http://127.0.0.1:${address.port}`;
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    page.on("pageerror", error => console.error("Player fixture", error.message));
    // Replace the native preload and its custom media URL in this standalone
    // browser. Everything from keyboard handling through edit persistence is
    // the production renderer.
    await page.addInitScript(() => {
      Object.assign(window, { pwrsnapApi: {
        on: () => () => {},
        dispatch: async (name: string, request: { keep?: VideoRange[] }) => {
          if (name !== "video:edit") return { ok: false };
          document.body.dataset.kept = JSON.stringify(request.keep);
          return { ok: true };
        }
      } });
    });
    const entry = new URL("/player.html", origin);
    entry.searchParams.set("width", String(width));
    entry.searchParams.set("height", String(height));
    entry.searchParams.set("duration", String(duration));
    entry.searchParams.set("audio", microphone ? "microphone" : "system");
    await page.goto(entry.href);
    const media = page.locator("video").first();
    await media.evaluate((el: HTMLVideoElement, url) => { el.src = url; }, `${origin}/source.mp4`);
    await media.evaluate((el: HTMLVideoElement) => new Promise<void>((resolve, reject) => {
      if (el.readyState >= 2) return resolve();
      if (el.error) return reject(new Error(el.error.message));
      el.addEventListener("loadeddata", () => resolve(), { once: true });
      el.addEventListener("error", () => reject(new Error(el.error?.message)), { once: true });
    }));
    expect(await media.evaluate((el: HTMLVideoElement) => [el.videoWidth, el.videoHeight])).toEqual([width, height]);
    // A filmstrip can decode even when the player itself stays black.
    await page.waitForFunction(() => {
      const el = document.querySelector("video")!;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 16;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(el, 0, 0, 16, 16);
      const data = ctx.getImageData(0, 0, 16, 16).data;
      return Math.max(...data.filter((_, i) => i % 4 !== 3)) > 50;
    });
    const stage = page.getByTestId("video-stage");
    return {
      close,
      async cut(cuts: VideoRange[]): Promise<VideoRange[]> {
        for (const { start, end } of cuts) {
          for (const [position, key] of [[start, "s"], [end, "s"], [(start + end) / 2, "x"]] as const) {
            await media.evaluate((el: HTMLVideoElement, t) => { el.currentTime = t; }, position);
            await stage.press(key);
          }
        }
        const saved = await page.waitForFunction(({ count, last }) => {
          const spans = JSON.parse(document.body.dataset.kept ?? "[]") as VideoRange[];
          return spans.length === count + 1 && spans.at(-1)!.start === last && spans;
        }, { count: cuts.length, last: cuts.at(-1)!.end });
        return saved.jsonValue() as Promise<VideoRange[]>;
      },
      async retryFailedLoad() {
        // Keep the URL unchanged across the failure and recovery. Chromium
        // cannot retry a failed resource merely by calling play() again.
        const unavailable = "/unavailable.mp4";
        await media.evaluate((el: HTMLVideoElement, url) => { el.src = url; }, origin + unavailable);
        await page.waitForFunction(() => document.querySelector("video")!.error !== null);
        files.set(unavailable, source);
        await stage.press("Space");
        await page.waitForFunction(() => {
          const el = document.querySelector("video")!;
          return !el.error && !el.paused && el.currentTime > 0.1;
        });
        await media.evaluate((el: HTMLVideoElement) => el.pause());
      },
      async playAcrossCuts(spans: VideoRange[]) {
        await media.evaluate(async (el: HTMLVideoElement) => { el.muted = true; await el.play(); });
        // Exercise every cut without waiting for all five minutes of kept
        // footage. Only the stage moves the playing element out of the gap.
        for (const [i, span] of spans.slice(1).entries()) {
          await media.evaluate((el: HTMLVideoElement, { gap, next }) => {
            delete el.dataset.skipped;
            const observeJump = () => {
              if (Math.abs(el.currentTime - next) > 0.05) return;
              el.dataset.skipped = "yes";
              el.removeEventListener("seeking", observeJump);
            };
            el.addEventListener("seeking", observeJump);
            el.currentTime = gap;
          }, { gap: spans[i]!.end + 0.05, next: span.start });
          await page.waitForFunction((start) => {
            const el = document.querySelector("video")!;
            return el.dataset.skipped === "yes" && !el.paused && !el.seeking && el.currentTime >= start;
          }, span.start, { timeout: 5000 });
        }
        await media.evaluate((el: HTMLVideoElement) => { el.pause(); });
      },
      async playExport(path: string, duration: number) {
        files.set("/export.mp4", path);
        await page.goto(`${origin}/export.mp4`);
        await page.locator("video").evaluate(async (el: HTMLVideoElement, end) => {
          el.muted = true;
          el.currentTime = end - 0.5;
          await el.play();
        }, duration);
        await page.waitForFunction(() => document.querySelector("video")!.ended, undefined, { timeout: 5000 });
        expect(await page.locator("video").evaluate((el: HTMLVideoElement) => el.duration)).toBeCloseTo(duration, 1);
      }
    };
  } catch (cause) {
    await close();
    throw cause;
  }
}
