// Builds the fictional fixture media for e2e/portfolio-shots.spec.ts:
//   assets/stills/<slug>.png          invented app screens, 3200x2000
//   assets/layout.json                normalized boxes of marked elements
//   assets/storefront-walkthrough.mp4 synthetic "screen recording" + speech
//   assets/walkthrough.json           duration + word timings of that speech
//   assets/launch-board-clip.mp4      short silent clip
//   assets/narration-<n>.mp3 + .json  synthetic narration for the reel scenes
//   assets/.stamp                     hash of the sources that built them
//
// The spec runs this itself when assets/ is missing or stale. To run it by
// hand, from apps/desktop:  node e2e/fixtures/portfolio/build-fixtures.mjs
// Pass stills / walkthrough / clip / narration to rebuild only those (that
// leaves the stamp alone, so the spec rebuilds everything next time).
//
// Needs macOS `say`, ffmpeg on PATH, and a headless Chromium: Google Chrome
// if installed, otherwise Playwright's (`pnpm exec playwright install
// chromium`). Everything it draws or speaks is invented; it reads nothing
// from the machine. The output is generated, gitignored, and never committed.

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "@playwright/test";
import { STILLS, dashboard, kanban } from "./mock-screens.mjs";

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const assets = path.join(here, "assets");
const scratch = path.join(here, ".scratch");
const only = new Set(process.argv.slice(2));
const want = (name) => only.size === 0 || only.has(name);

/** Files whose content decides the generated media. The spec hashes the same
 *  list to tell whether assets/ is current. */
const SOURCES = ["mock-screens.mjs", "build-fixtures.mjs", "reel-scripts.json"];

async function sourceStamp(dir = here) {
  const hash = createHash("sha256");
  for (const name of SOURCES) hash.update(await readFile(path.join(dir, name)));
  return hash.digest("hex");
}

// The spec passes the ffmpeg it resolved; by hand, PATH's ffmpeg is used.
const FFMPEG = process.env.PWRSNAP_FFMPEG_PATH || "ffmpeg";

const RATE = 48000;
const VOICE = "Samantha";

async function speak(text, file) {
  const aiff = `${file}.aiff`;
  await run("say", ["-v", VOICE, "-r", "170", "-o", aiff, text]);
  const raw = `${file}.raw`;
  await run(FFMPEG, ["-y", "-loglevel", "error", "-i", aiff, "-f", "s16le", "-ar", String(RATE), "-ac", "1", raw]);
  const buf = await readFile(raw);
  const pcm = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 2));
  // Trim the synthesizer's leading / trailing silence so timings are tight.
  let a = 0;
  let b = pcm.length - 1;
  while (a < b && Math.abs(pcm[a]) < 200) a += 1;
  while (b > a && Math.abs(pcm[b]) < 200) b -= 1;
  return pcm.slice(Math.max(0, a - 240), Math.min(pcm.length, b + 480));
}

/** Lay out speech parts and pauses on one track; return samples + words. */
async function buildTrack(parts, tag) {
  const chunks = [];
  const words = [];
  let cursor = 0;
  let i = 0;
  const marks = {};
  for (const part of parts) {
    if (part.mark !== undefined) marks[part.mark] = cursor / RATE;
    if (part.pause !== undefined) {
      const n = Math.round(part.pause * RATE);
      chunks.push(new Int16Array(n));
      cursor += n;
      continue;
    }
    const pcm = await speak(part.say ?? part.text, path.join(scratch, `${tag}-${i}`));
    i += 1;
    const start = cursor / RATE;
    const dur = pcm.length / RATE;
    const tokens = part.text.split(/\s+/).filter((t) => t.length > 0);
    const weights = tokens.map((t) => t.replace(/[^\p{L}\p{N}]/gu, "").length + 1.5);
    const total = weights.reduce((x, y) => x + y, 0);
    let t = start;
    tokens.forEach((token, k) => {
      const span = (weights[k] / total) * dur;
      words.push({ word: token, startSec: +(t + 0.01).toFixed(3), endSec: +(t + span - 0.02).toFixed(3) });
      t += span;
    });
    chunks.push(pcm);
    cursor += pcm.length;
  }
  const all = new Int16Array(cursor);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.length;
  }
  // A faint room tone, far below the app's speech threshold, so pauses are
  // quiet rather than digital zero.
  let seed = 7;
  for (let k = 0; k < all.length; k += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    all[k] = Math.max(-32768, Math.min(32767, all[k] + ((seed >> 16) % 25) - 12));
  }
  const rawPath = path.join(scratch, `${tag}.raw`);
  await writeFile(rawPath, Buffer.from(all.buffer, all.byteOffset, all.byteLength));
  return { rawPath, durationSec: cursor / RATE, words, marks };
}

async function shoot(page, html, file, marksOut) {
  await page.setContent(html, { waitUntil: "load" });
  if (marksOut !== undefined) {
    const boxes = await page.evaluate(() => {
      const out = {};
      for (const el of document.querySelectorAll("[data-mark]")) {
        const r = el.getBoundingClientRect();
        out[el.getAttribute("data-mark")] = {
          x: r.x / innerWidth,
          y: r.y / innerHeight,
          w: r.width / innerWidth,
          h: r.height / innerHeight
        };
      }
      return out;
    });
    Object.assign(marksOut, boxes);
  }
  return page.screenshot({ type: "png", ...(file ? { path: file } : {}) });
}

async function encodeVideo({ frames, fps, audioRaw, out }) {
  const args = ["-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(fps), "-c:v", "png", "-i", "-"];
  if (audioRaw) args.push("-f", "s16le", "-ar", String(RATE), "-ac", "1", "-i", audioRaw);
  args.push("-c:v", "libx264", "-preset", "slow", "-crf", "17", "-pix_fmt", "yuv420p", "-r", "30", "-g", "60", "-movflags", "+faststart");
  if (audioRaw) args.push("-c:a", "aac", "-b:a", "128k", "-shortest");
  args.push(out);
  const ff = spawn(FFMPEG, args, { stdio: ["pipe", "inherit", "inherit"] });
  const done = new Promise((resolve, reject) => {
    ff.on("error", reject);
    ff.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code} encoding ${out}`))));
  });
  // If ffmpeg dies early, writes fail with EPIPE; let `done` report why.
  ff.stdin.on("error", () => undefined);
  const exited = done.then(() => true, () => true);
  for await (const png of frames) {
    if (ff.exitCode !== null) break;
    if (!ff.stdin.write(png)) {
      await Promise.race([new Promise((r) => ff.stdin.once("drain", r)), exited]);
    }
  }
  ff.stdin.end();
  await done;
}

const lerp = (a, b, t) => a + (b - a) * Math.min(1, Math.max(0, t));

async function preflight() {
  if (process.platform !== "darwin") throw new Error("build-fixtures needs macOS (it speaks with `say`).");
  for (const [tool, args] of [["say", ["-v", "?"]], [FFMPEG, ["-version"]]]) {
    try {
      await run(tool, args);
    } catch {
      throw new Error(`build-fixtures could not run \`${tool}\` (put it on PATH, or set PWRSNAP_FFMPEG_PATH for ffmpeg).`);
    }
  }
}

async function launchBrowser() {
  try {
    return await chromium.launch({ channel: "chrome", headless: true });
  } catch {
    try {
      return await chromium.launch({ headless: true });
    } catch (cause) {
      throw new Error(
        "build-fixtures needs a headless Chromium: install Google Chrome, or run " +
          "`pnpm --filter @pwrsnap/desktop exec playwright install chromium`.",
        { cause }
      );
    }
  }
}

async function main() {
  await preflight();
  await mkdir(path.join(assets, "stills"), { recursive: true });
  await mkdir(scratch, { recursive: true });
  // A full rebuild must not leave an old stamp vouching for half-new media.
  if (only.size === 0) await rm(path.join(assets, ".stamp"), { force: true });
  const browser = await launchBrowser();

  if (want("stills")) {
    const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    const layout = {};
    for (const [slug, make] of Object.entries(STILLS)) {
      const marks = {};
      await shoot(page, make(), path.join(assets, "stills", `${slug}.png`), marks);
      if (Object.keys(marks).length > 0) layout[slug] = marks;
      console.log("still", slug);
    }
    await writeFile(path.join(assets, "layout.json"), JSON.stringify(layout, null, 2));
    await ctx.close();
  }

  if (want("walkthrough")) {
    const track = await buildTrack(
      [
        { pause: 0.7 },
        { mark: "s1", text: "So this is the" },
        { pause: 0.12 },
        { text: "um,", say: "um" },
        { pause: 0.18 },
        { text: "weekly storefront dashboard for Crunch Co." },
        { pause: 0.7 },
        { mark: "s2", text: "Orders are up six percent on last week, and" },
        { pause: 0.1 },
        { text: "uh,", say: "uh" },
        { pause: 0.2 },
        { text: "conversion held steady." },
        { pause: 0.6 },
        { mark: "s3", text: "Average basket is," },
        { pause: 0.08 },
        { text: "you know,", say: "you know" },
        { pause: 0.1 },
        { text: "down a little this week." },
        { mark: "idle", pause: 6.4 },
        { mark: "s4", text: "The Pacific Northwest is" },
        { pause: 0.06 },
        { text: "like,", say: "like" },
        { pause: 0.1 },
        { text: "still our top region." },
        { pause: 0.8 },
        { mark: "s5", text: "We should,", say: "We should" },
        { pause: 0.3 },
        { text: "we moved the" },
        { pause: 0.12 },
        { text: "the zone error card to review." },
        { pause: 0.6 },
        { mark: "s6", text: "And that's the week." },
        { mark: "end", pause: 0.9 }
      ],
      "walk"
    );
    const dur = track.durationSec;
    const m = track.marks;
    const fps = 5;
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    const cache = new Map();
    const frameAt = (t) => {
      if (t < m.s2) {
        const k = (t - 0.2) / (m.s2 - 0.2);
        return dashboard({ w: 1280, h: 800, chart: 0.17, cursor: { x: Math.round(lerp(880, 330, k) / 8) * 8, y: Math.round(lerp(560, 118, k) / 8) * 8 } });
      }
      if (t < m.s3) {
        const k = (t - m.s2) / (m.s3 - m.s2);
        return dashboard({ w: 1280, h: 800, chart: Math.round(lerp(0.17, 1, k * 1.25) * 6) / 6, hotKpi: k < 0.55 ? 0 : 1, cursor: { x: k < 0.55 ? 190 : 480, y: 236 } });
      }
      if (t < m.idle) {
        const k = (t - m.s3) / (m.idle - m.s3);
        return dashboard({ w: 1280, h: 800, hotKpi: 2, cursor: { x: Math.round(lerp(480, 760, k * 1.5) / 8) * 8, y: 236 } });
      }
      if (t < m.s4) return dashboard({ w: 1280, h: 800, hotKpi: 2, cursor: { x: 760, y: 236 } });
      if (t < m.s5) {
        const k = (t - m.s4) / (m.s5 - m.s4);
        return dashboard({ w: 1280, h: 800, hotRegion: 0, cursor: { x: Math.round(lerp(760, 1040, k * 2) / 8) * 8, y: Math.round(lerp(236, 372, k * 2) / 8) * 8 } });
      }
      const k = (t - m.s5) / (dur - m.s5);
      return kanban({ hot: "Shipping zone limit error on save", moved: k > 0.45, cursor: { x: k > 0.45 ? 760 : 470, y: k > 0.45 ? 150 : 250 } });
    };
    async function* frames() {
      const count = Math.ceil(dur * fps);
      for (let i = 0; i < count; i += 1) {
        const html = frameAt(i / fps);
        let png = cache.get(html);
        if (png === undefined) {
          png = await shoot(page, html, null);
          cache.set(html, png);
        }
        yield png;
      }
    }
    await encodeVideo({ frames: frames(), fps, audioRaw: track.rawPath, out: path.join(assets, "storefront-walkthrough.mp4") });
    await ctx.close();
    await writeFile(
      path.join(assets, "walkthrough.json"),
      JSON.stringify({ durationSec: +dur.toFixed(3), marks: m, words: track.words }, null, 2)
    );
    console.log("walkthrough", dur.toFixed(2), "s,", cache.size, "unique frames");
  }

  if (want("clip")) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    const states = [
      kanban({ cursor: { x: 300, y: 400 } }),
      kanban({ hot: "Shipping zone limit error on save", cursor: { x: 470, y: 250 } }),
      kanban({ hot: "Shipping zone limit error on save", moved: true, cursor: { x: 760, y: 150 } }),
      kanban({ moved: true, cursor: { x: 900, y: 420 } })
    ];
    async function* frames() {
      for (const html of states) {
        const png = await shoot(page, html, null);
        for (let i = 0; i < 12; i += 1) yield png;
      }
    }
    await encodeVideo({ frames: frames(), fps: 5, audioRaw: null, out: path.join(assets, "launch-board-clip.mp4") });
    await ctx.close();
    console.log("clip");
  }

  if (want("narration")) {
    const scripts = JSON.parse(await readFile(path.join(here, "reel-scripts.json"), "utf8"));
    for (const [n, script] of scripts.entries()) {
      const sentences = script.match(/[^.!?]+[.!?]+/g).map((s) => s.trim());
      const parts = [{ pause: 0.25 }];
      for (const s of sentences) parts.push({ text: s }, { pause: 0.32 });
      const track = await buildTrack(parts, `narr-${n}`);
      const mp3 = path.join(assets, `narration-${n}.mp3`);
      await run(FFMPEG, ["-y", "-loglevel", "error", "-f", "s16le", "-ar", String(RATE), "-ac", "1", "-i", track.rawPath, "-c:a", "libmp3lame", "-b:a", "128k", mp3]);
      await writeFile(
        path.join(assets, `narration-${n}.json`),
        JSON.stringify({ text: script, durationSec: +track.durationSec.toFixed(3), words: track.words }, null, 2)
      );
      console.log("narration", n, track.durationSec.toFixed(2), "s");
    }
  }

  await browser.close();
  await rm(scratch, { recursive: true, force: true });
  if (only.size === 0) await writeFile(path.join(assets, ".stamp"), `${await sourceStamp()}\n`);
}

await main();
