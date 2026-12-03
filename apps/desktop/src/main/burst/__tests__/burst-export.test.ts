// Direct Burst Review export helpers: real Sharp PNGs, real Zip archives,
// edge-overhanging pointer compositing, clipboard staging that outlives
// burst discard, and single-snap contact sheet persistence.

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { CaptureRecord } from "@pwrsnap/shared";
import {
  __resetBurstSessionsForTests,
  BURST_TEMP_PREFIX,
  discardBurst,
  getBurstSessionView,
  keepBurstContactSheet,
  openBurstSession,
  resolveBurstExportFrames,
  withBurstExportSession,
  type PersistStill
} from "../burst-session";
import {
  bakeBurstContactSheet,
  commitBurstClipboardBatch,
  renderBurstSeparateFiles,
  stageBurstClipboardBatch,
  writeBurstZip
} from "../burst-export";

const roots: string[] = [];

afterEach(async () => {
  __resetBurstSessionsForTests();
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

async function solidPng(
  path: string,
  width: number,
  height: number,
  rgba: { r: number; g: number; b: number; alpha: number }
): Promise<void> {
  await sharp({ create: { width, height, channels: 4, background: rgba } }).png().toFile(path);
}

async function makeRealBurst(count: number): Promise<{
  burstId: string;
  rootDir: string;
}> {
  const rootDir = await mkdtemp(join(tmpdir(), BURST_TEMP_PREFIX));
  roots.push(rootDir);
  const framesDir = join(rootDir, "frames");
  const pointerDir = join(rootDir, "pointers");
  await mkdir(framesDir);
  await mkdir(pointerDir);

  // Bright yellow 20×20 pointer sprite.
  const spritePath = join(pointerDir, "pointer-0.png");
  await solidPng(spritePath, 20, 20, { r: 255, g: 240, b: 0, alpha: 1 });

  const palette = [
    { r: 200, g: 40, b: 40, alpha: 1 },
    { r: 40, g: 180, b: 60, alpha: 1 },
    { r: 40, g: 90, b: 220, alpha: 1 }
  ];

  const frames = [];
  for (let i = 0; i < count; i++) {
    const filePath = join(framesDir, `frame-${String(i).padStart(6, "0")}.png`);
    await solidPng(filePath, 1000, 600, palette[i % palette.length]!);
    // Frame 0: pointer near center; Frame 1: pointer overhanging right/bottom edge.
    const pointer =
      i === 0
        ? { x: 250, y: 150, sprite: 0 }
        : i === 1
          ? { x: 498, y: 298, sprite: 0 }
          : undefined;
    frames.push({
      index: i,
      path: filePath,
      utcMs: Date.UTC(2026, 11, 2, 18, 37, 18) + i * 500,
      width: 1000,
      height: 600,
      ...(pointer !== undefined ? { pointer } : {})
    });
  }

  const burstId = openBurstSession({
    rootDir,
    framesDir,
    frames,
    evictedFrames: 0,
    droppedFrames: 0,
    sourceApp: { bundleId: "com.pwrdrvr.pwragent", appName: "PwrAgent" },
    sourceWindowTitle: "Factory",
    devicePixelRatio: 2,
    pointerDir,
    pointerSprites: [
      { id: 0, path: spritePath, pointWidth: 16, pointHeight: 16, hotspotX: 2, hotspotY: 2 }
    ]
  });
  return { burstId, rootDir };
}

describe("burst direct exports", () => {
  test("bakes a captioned contact sheet with pointers (including edge-overhanging cursor)", async () => {
    const { burstId } = await makeRealBurst(3);
    const resolved = resolveBurstExportFrames(burstId, [0, 1, 2]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const outDir = await mkdtemp(join(tmpdir(), "pwrsnap-burst-out-"));
    roots.push(outDir);
    const destPath = join(outDir, "sheet.png");

    const { plan } = await bakeBurstContactSheet({
      snapshot: resolved.value,
      size: "s",
      layout: { columns: 3, spacing: "tight", background: "black" },
      stampTime: true,
      withPointer: true,
      destPath
    });

    const meta = await sharp(destPath).metadata();
    expect([meta.width, meta.height]).toEqual([plan.width, plan.height]);
    expect(plan.columns).toBe(3);
    expect(plan.captionHeight).toBeGreaterThan(0);
    // Burst session stays open after direct export so the user can tweak or close with Done.
    expect(getBurstSessionView(burstId)).not.toBeNull();
  });

  test("renders separate PNGs at Low/Med/High without upscaling and writes a valid Zip", async () => {
    const { burstId } = await makeRealBurst(2);
    const resolved = resolveBurstExportFrames(burstId, [0, 1]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const outDir = await mkdtemp(join(tmpdir(), "pwrsnap-burst-sep-"));
    roots.push(outDir);

    const lowFiles = await renderBurstSeparateFiles({
      snapshot: resolved.value,
      preset: "low",
      stampTime: true,
      withPointer: true,
      outDir: join(outDir, "low")
    });
    expect(lowFiles).toHaveLength(2);
    const lowMeta = await sharp(lowFiles[0]!).metadata();
    expect(lowMeta.width).toBe(800);

    const medFiles = await renderBurstSeparateFiles({
      snapshot: resolved.value,
      preset: "med",
      stampTime: false,
      withPointer: false,
      outDir: join(outDir, "med")
    });
    // Source is 1000 px wide; Med (1440w) must never upscale it.
    const medMeta = await sharp(medFiles[0]!).metadata();
    expect(medMeta.width).toBe(1000);

    const zipPath = join(outDir, "burst.zip");
    await writeBurstZip(lowFiles, zipPath);
    const zipStat = await stat(zipPath);
    expect(zipStat.size).toBeGreaterThan(200);
  });

  test("clipboard staging survives discarding the burst and replaces prior batches", async () => {
    const { burstId, rootDir } = await makeRealBurst(2);
    const resolved = resolveBurstExportFrames(burstId, [0, 1]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const clipboardDir = await mkdtemp(join(tmpdir(), "pwrsnap-burst-clip-test-"));
    roots.push(clipboardDir);
    const workDir = await mkdtemp(join(tmpdir(), "pwrsnap-burst-work-"));
    roots.push(workDir);

    const sheetA = join(workDir, "sheet-a.png");
    await bakeBurstContactSheet({
      snapshot: resolved.value,
      size: "s",
      layout: { columns: 2, spacing: "tight", background: "hatch" },
      stampTime: true,
      withPointer: false,
      destPath: sheetA
    });
    const [stagedA] = await stageBurstClipboardBatch(
      [{ sourcePath: sheetA, fileName: "PwrSnap-pwragent-contact-sheet-s.png" }],
      clipboardDir
    );
    expect(existsSync(stagedA!)).toBe(true);

    // Discarding the burst wipes pwrsnap-burst-*, but the clipboard file stays intact.
    await discardBurst(burstId);
    expect(existsSync(rootDir)).toBe(false);
    expect(existsSync(stagedA!)).toBe(true);

    // A later clipboard copy replaces the older batch so files never pile up.
    const [stagedB] = await stageBurstClipboardBatch(
      [{ sourcePath: sheetA, fileName: "PwrSnap-pwragent-contact-sheet-m.png" }],
      clipboardDir
    );
    expect(existsSync(stagedB!)).toBe(true);
    expect(existsSync(stagedA!)).toBe(false);
  });

  test("keepBurstContactSheet persists one snap tagged burst + contact-sheet and closes the burst", async () => {
    const { burstId, rootDir } = await makeRealBurst(3);
    const persist = vi.fn<PersistStill>(async (tempPath, _sourceApp, options) => {
      const meta = await sharp(tempPath).metadata();
      expect(meta.width).toBeGreaterThan(0);
      expect(options.tags).toEqual(["burst", "contact-sheet"]);
      expect(options.devicePixelRatio).toBe(1);
      return {
        ok: true as const,
        value: { id: "cap_sheet_1" } as unknown as CaptureRecord
      };
    });

    const result = await keepBurstContactSheet(
      burstId,
      [0, 2],
      async (snapshot, destPath) => {
        const { plan } = await bakeBurstContactSheet({
          snapshot,
          size: "s",
          layout: { columns: 2, spacing: "tight", background: "black" },
          stampTime: true,
          withPointer: true,
          destPath
        });
        return {
          width: plan.width,
          height: plan.height,
          imageCount: snapshot.frames.length,
          scaledDown: plan.scaledDown
        };
      },
      persist
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.captureId).toBe("cap_sheet_1");
    expect(result.value.imageCount).toBe(2);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(getBurstSessionView(burstId)).toBeNull();
    expect(existsSync(rootDir)).toBe(false);
  });

  test("withBurstExportSession pins rootDir against concurrent discardBurst until export completes", async () => {
    const { burstId, rootDir } = await makeRealBurst(2);

    let releaseExport!: () => void;
    let exportStarted!: () => void;
    const startedPromise = new Promise<void>((r) => {
      exportStarted = r;
    });
    const gatePromise = new Promise<void>((r) => {
      releaseExport = r;
    });

    const exportPromise = withBurstExportSession(burstId, [0, 1], async (snapshot) => {
      exportStarted();
      await gatePromise;
      // rootDir and its frames must still exist on disk while pinned.
      expect(existsSync(rootDir)).toBe(true);
      expect(existsSync(snapshot.frames[0]!.path)).toBe(true);
      return { ok: true as const, value: snapshot.frames.length };
    });

    await startedPromise;
    // Trigger discard concurrently while the export is in flight.
    const discardPromise = discardBurst(burstId);
    await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(rootDir)).toBe(true);

    // New exports started while draining must be rejected cleanly.
    const rejected = await withBurstExportSession(burstId, [0], async () => ({
      ok: true as const,
      value: 1
    }));
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error.code).toBe("burst_not_found");

    releaseExport();
    const res = await exportPromise;
    expect(res).toEqual({ ok: true, value: 2 });
    await discardPromise;
    expect(existsSync(rootDir)).toBe(false);
  });

  test("commitBurstClipboardBatch serializes concurrent copies and preserves prior batch on write error", async () => {
    const clipboardDir = await mkdtemp(join(tmpdir(), "pwrsnap-burst-clip-race-"));
    roots.push(clipboardDir);
    const srcDir = await mkdtemp(join(tmpdir(), "pwrsnap-burst-clip-src-"));
    roots.push(srcDir);
    const srcA = join(srcDir, "a.png");
    const srcB = join(srcDir, "b.png");
    await solidPng(srcA, 40, 40, { r: 255, g: 0, b: 0, alpha: 1 });
    await solidPng(srcB, 40, 40, { r: 0, g: 0, b: 255, alpha: 1 });

    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const enteredPromise = new Promise<void>((r) => {
      firstEntered = r;
    });
    const order: string[] = [];

    const first = commitBurstClipboardBatch({
      files: [{ sourcePath: srcA, fileName: "sheet-a.png" }],
      clipboardDir,
      writeClipboard: async ([stagedPath]) => {
        order.push("first:start");
        firstEntered();
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
        // Second copy must NOT have deleted first's staged file while first was writing.
        expect(existsSync(stagedPath!)).toBe(true);
        order.push("first:end");
      }
    });

    await enteredPromise;
    const second = commitBurstClipboardBatch({
      files: [{ sourcePath: srcB, fileName: "sheet-b.png" }],
      clipboardDir,
      writeClipboard: async ([stagedPath]) => {
        order.push("second:start");
        expect(existsSync(stagedPath!)).toBe(true);
        order.push("second:end");
      }
    });

    await new Promise((r) => setTimeout(r, 15));
    releaseFirst();

    const [stagedA] = await first;
    const [stagedB] = await second;
    expect(order).toEqual(["first:start", "first:end", "second:start", "second:end"]);
    expect(existsSync(stagedB!)).toBe(true);
    expect(existsSync(stagedA!)).toBe(false);

    // A failing clipboard write cleans up its own batch and leaves stagedB intact.
    await expect(
      commitBurstClipboardBatch({
        files: [{ sourcePath: srcA, fileName: "sheet-c.png" }],
        clipboardDir,
        writeClipboard: async () => {
          throw new Error("pasteboard boom");
        }
      })
    ).rejects.toThrow("pasteboard boom");
    expect(existsSync(stagedB!)).toBe(true);
  });
});
