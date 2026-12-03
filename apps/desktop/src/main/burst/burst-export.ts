// Direct export helpers for Burst Review: contact sheet, separate PNGs, and
// flat Zip — all without persisting anything to the Library.
//
// Files handed to the clipboard live in `burstClipboardDir()` (outside
// `pwrsnap-burst-*`, never age-pruned, holds only the latest copy), so
// Copy → Done (burst deleted) → Paste later always finds its files intact.
// Drag-out files live in `burstDragTempDir()` (age-pruned on next prepare,
// never deleted when the burst window closes).

import { app } from "electron";
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import sharp, { type OverlayOptions } from "sharp";
import yazl from "yazl";
import {
  annotationBasisPx,
  annotationTextSizePx,
  slugifyFilenameStem,
  type ContactSheetLayout,
  type ContactSheetPlan,
  type ContactSheetSize,
  type RenderPreset
} from "@pwrsnap/shared";
import { bakeContactSheet } from "../cart/contact-sheet-bake";
import { CART_DRAG_TEMP_MAX_AGE_MS, pruneCartDragTemp } from "../cart/cart-export-jobs";
import { getMainLogger } from "../log";
import {
  formatClockMs,
  formatOffset,
  framePointerPlacement,
  type BurstExportSnapshot,
  type BurstSessionFrame,
  type PointerSpriteFile
} from "./burst-session";

const log = getMainLogger("pwrsnap:burst-export");

export function burstDragTempDir(): string {
  return join(app.getPath("temp"), "pwrsnap-burst-export");
}

/** Persistent staging directory for burst copies placed on the clipboard.
 *  Holds only the latest copy batch / sheet and is never deleted when the
 *  burst session closes. */
export function burstClipboardDir(): string {
  return join(app.getPath("temp"), "pwrsnap-burst-clipboard");
}

export function burstFileStem(snapshot: Pick<BurstExportSnapshot, "sourceApp">): string {
  const raw = snapshot.sourceApp?.appName ?? "";
  const slug = slugifyFilenameStem(raw);
  return slug.length > 0 ? slug : "burst";
}

export function burstPresetMaxWidth(preset: RenderPreset): number | null {
  switch (preset) {
    case "low":
      return 800;
    case "med":
      return 1440;
    case "high":
      return null;
  }
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** High-contrast top-left timestamp pill for individually exported burst PNGs. */
function timeBadgeSvg(frameWidth: number, frameHeight: number, label: string): {
  input: Buffer;
  left: number;
  top: number;
} {
  const basis = annotationBasisPx(frameWidth, frameHeight);
  const rawFont = Math.max(12, Math.min(36, Math.round(annotationTextSizePx("small", basis) * 0.9)));
  const margin = Math.max(8, Math.round(rawFont * 0.6));
  const maxPillW = Math.max(40, frameWidth - margin * 2);
  const estCharW = 0.62;
  const padX = Math.max(8, Math.round(rawFont * 0.6));
  const fontSize = Math.max(
    10,
    Math.min(rawFont, Math.floor((maxPillW - padX * 2) / Math.max(1, label.length * estCharW)))
  );
  const pillW = Math.min(maxPillW, Math.max(40, Math.round(label.length * fontSize * estCharW + padX * 2)));
  const pillH = Math.min(Math.max(18, frameHeight - margin * 2), Math.round(fontSize * 1.75));
  const rx = Math.max(4, Math.round(pillH * 0.25));
  const baselineY = Math.round(pillH * 0.69);
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${pillW}" height="${pillH}" viewBox="0 0 ${pillW} ${pillH}">`,
    `<rect x="0.5" y="0.5" width="${pillW - 1}" height="${pillH - 1}" rx="${rx}" fill="#000000" fill-opacity="0.76" stroke="#ffffff" stroke-opacity="0.22" stroke-width="1"/>`,
    `<text x="${padX}" y="${baselineY}" fill="#f7f3eb" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="${fontSize}" font-weight="600">${escapeXml(label)}</text>`,
    `</svg>`
  ].join("");
  return {
    input: Buffer.from(svg, "utf8"),
    left: Math.min(margin, Math.max(0, frameWidth - pillW)),
    top: Math.min(margin, Math.max(0, frameHeight - pillH))
  };
}

/** Clip a sprite overlay to the base frame's bounds so Sharp never rejects
 *  a cursor that overhangs the edge of a recorded rectangle. Reuses cached
 *  resized sprite PNGs when unclipped at the same size across multiple frames. */
async function clippedPointerOverlay(
  spriteId: number,
  spriteBytes: Buffer,
  placement: { xPx: number; yPx: number; drawWidthPx: number; drawHeightPx: number },
  frameWidth: number,
  frameHeight: number,
  resizedCache?: Map<string, Promise<Buffer>>
): Promise<OverlayOptions | null> {
  const drawW = Math.max(1, Math.round(placement.drawWidthPx));
  const drawH = Math.max(1, Math.round(placement.drawHeightPx));
  const left = Math.round(placement.xPx);
  const top = Math.round(placement.yPx);

  const visLeft = Math.max(0, left);
  const visTop = Math.max(0, top);
  const visRight = Math.min(frameWidth, left + drawW);
  const visBottom = Math.min(frameHeight, top + drawH);
  const visW = visRight - visLeft;
  const visH = visBottom - visTop;
  if (visW <= 0 || visH <= 0) return null;

  const cacheKey = `${spriteId}:${drawW}x${drawH}`;
  const getResized = (): Promise<Buffer> => {
    const existing = resizedCache?.get(cacheKey);
    if (existing !== undefined) return existing;
    const created = sharp(spriteBytes)
      .resize(drawW, drawH, { fit: "fill" })
      .png({ compressionLevel: 1 })
      .toBuffer();
    resizedCache?.set(cacheKey, created);
    return created;
  };

  const resized = await getResized();
  if (visW === drawW && visH === drawH) {
    return { input: resized, left: visLeft, top: visTop };
  }
  const input = await sharp(resized)
    .extract({
      left: visLeft - left,
      top: visTop - top,
      width: visW,
      height: visH
    })
    .png({ compressionLevel: 1 })
    .toBuffer();
  return { input, left: visLeft, top: visTop };
}

function makeSpriteReader() {
  const cache = new Map<number, Promise<Buffer | null>>();
  return (sprite: PointerSpriteFile): Promise<Buffer | null> => {
    let pending = cache.get(sprite.id);
    if (pending === undefined) {
      pending = readFile(sprite.path).catch((cause: unknown) => {
        log.warn("burst export pointer sprite unreadable; exporting without it", {
          spriteId: sprite.id,
          code: (cause as { code?: unknown }).code ?? "unknown"
        });
        return null;
      });
      cache.set(sprite.id, pending);
    }
    return pending;
  };
}

/**
 * Render one burst frame to `destPath`, compositing its tracked pointer
 * (when `withPointer`), optional in-frame time badge (for separate exports),
 * and optional preset max-width downscale.
 */
async function renderBurstFrame(args: {
  frame: BurstSessionFrame;
  sprites: ReadonlyMap<number, PointerSpriteFile>;
  devicePixelRatio: number;
  withPointer: boolean;
  readSprite: (sprite: PointerSpriteFile) => Promise<Buffer | null>;
  resizedSprites: Map<string, Promise<Buffer>>;
  timeBadgeLabel: string | null;
  maxWidthPx: number | null;
  destPath: string;
}): Promise<void> {
  const { frame, sprites, devicePixelRatio, withPointer, readSprite, resizedSprites, timeBadgeLabel, maxWidthPx, destPath } = args;
  const overlays: OverlayOptions[] = [];

  if (withPointer) {
    const placed = framePointerPlacement(frame, sprites, devicePixelRatio);
    if (placed !== null) {
      const spriteBytes = await readSprite(placed.sprite);
      if (spriteBytes !== null) {
        const overlay = await clippedPointerOverlay(
          placed.sprite.id,
          spriteBytes,
          placed,
          frame.widthPx,
          frame.heightPx,
          resizedSprites
        );
        if (overlay !== null) overlays.push(overlay);
      }
    }
  }

  if (timeBadgeLabel !== null && timeBadgeLabel.length > 0) {
    overlays.push(timeBadgeSvg(frame.widthPx, frame.heightPx, timeBadgeLabel));
  }

  const needsResize = maxWidthPx !== null && frame.widthPx > maxWidthPx;
  if (overlays.length === 0 && !needsResize) {
    await copyFile(frame.path, destPath);
    return;
  }

  if (overlays.length > 0 && !needsResize) {
    // Single pass: composite at native resolution and write directly to disk.
    await sharp(frame.path).composite(overlays).png().toFile(destPath);
    return;
  }

  let img = sharp(frame.path);
  if (overlays.length > 0) {
    // Composite at native resolution into raw pixels (avoids redundant PNG
    // zlib compression/decompression before downscaling).
    const { data, info } = await img
      .composite(overlays)
      .raw()
      .toBuffer({ resolveWithObject: true });
    img = sharp(data, {
      raw: { width: info.width, height: info.height, channels: info.channels }
    });
  }
  if (needsResize && maxWidthPx !== null) {
    img = img.resize({ width: maxWidthPx, withoutEnlargement: true });
  }
  await img.png().toFile(destPath);
}

/**
 * Bake the chosen burst stills into a contact sheet PNG at `destPath`.
 * Pointers are composited directly onto each resized tile (zero full-res
 * scratch PNG round-trips) when `withPointer` is true; when `stampTime` is
 * true, timestamps sit cleanly in each tile's gutter caption bar.
 */
export async function bakeBurstContactSheet(args: {
  snapshot: BurstExportSnapshot;
  size: ContactSheetSize;
  layout: ContactSheetLayout;
  stampTime: boolean;
  withPointer: boolean;
  destPath: string;
  signal?: AbortSignal;
}): Promise<{ plan: ContactSheetPlan }> {
  const { snapshot, size, layout, stampTime, withPointer, destPath, signal } = args;
  const readSprite = makeSpriteReader();
  const resizedSprites = new Map<string, Promise<Buffer>>();
  const firstUtcMs = snapshot.frames[0]!.utcMs;
  const imagePaths = snapshot.frames.map((f) => f.path);
  const tileLabels = stampTime
    ? snapshot.frames.map((frame) => `${formatClockMs(frame.utcMs)} (${formatOffset(frame.utcMs - firstUtcMs)})`)
    : undefined;

  return bakeContactSheet({
    imagePaths,
    size,
    layout,
    destPath,
    ...(tileLabels !== undefined ? { tileLabels } : {}),
    ...(withPointer
      ? {
          tileOverlay: async (index, tile, sourceSize) => {
            const frame = snapshot.frames[index]!;
            const placed = framePointerPlacement(frame, snapshot.sprites, snapshot.devicePixelRatio);
            if (placed === null) return null;
            const spriteBytes = await readSprite(placed.sprite);
            if (spriteBytes === null) return null;
            const scaleX = tile.width / Math.max(1, sourceSize.width);
            const scaleY = tile.height / Math.max(1, sourceSize.height);
            return clippedPointerOverlay(
              placed.sprite.id,
              spriteBytes,
              {
                xPx: placed.xPx * scaleX,
                yPx: placed.yPx * scaleY,
                drawWidthPx: placed.drawWidthPx * scaleX,
                drawHeightPx: placed.drawHeightPx * scaleY
              },
              tile.width,
              tile.height,
              resizedSprites
            );
          }
        }
      : {}),
    ...(signal !== undefined ? { signal } : {})
  });
}

/**
 * Render the chosen burst stills as separate uniquely-named PNG files inside
 * `outDir`, honoring `preset`, `stampTime`, and `withPointer`.
 */
export async function renderBurstSeparateFiles(args: {
  snapshot: BurstExportSnapshot;
  preset: RenderPreset;
  stampTime: boolean;
  withPointer: boolean;
  outDir: string;
  signal?: AbortSignal;
}): Promise<string[]> {
  const { snapshot, preset, stampTime, withPointer, outDir, signal } = args;
  await mkdir(outDir, { recursive: true });
  const readSprite = makeSpriteReader();
  const resizedSprites = new Map<string, Promise<Buffer>>();
  const firstUtcMs = snapshot.frames[0]!.utcMs;
  const maxWidthPx = burstPresetMaxWidth(preset);
  const stem = burstFileStem(snapshot);
  const widthDigits = Math.max(2, String(snapshot.frames.length).length);
  const paths: string[] = [];

  for (const [i, frame] of snapshot.frames.entries()) {
    signal?.throwIfAborted();
    const num = String(i + 1).padStart(widthDigits, "0");
    const destPath = join(outDir, `PwrSnap-${stem}-${num}-${preset}.png`);
    const label = stampTime
      ? `${formatClockMs(frame.utcMs)} (${formatOffset(frame.utcMs - firstUtcMs)})`
      : null;
    await renderBurstFrame({
      frame,
      sprites: snapshot.sprites,
      devicePixelRatio: snapshot.devicePixelRatio,
      withPointer,
      readSprite,
      resizedSprites,
      timeBadgeLabel: label,
      maxWidthPx,
      destPath
    });
    paths.push(destPath);
  }
  return paths;
}

async function renameAtomic(tmpPath: string, destPath: string): Promise<void> {
  try {
    await rename(tmpPath, destPath);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | null)?.code;
    if (code !== "EEXIST" && code !== "EPERM") throw cause;
    await rm(destPath, { force: true });
    await rename(tmpPath, destPath);
  }
}

/** Write a flat stored ZIP archive of `filePaths` atomically to `destPath`. */
export async function writeBurstZip(filePaths: readonly string[], destPath: string): Promise<void> {
  const tmpPath = join(dirname(destPath), `.${basename(destPath)}.tmp-${randomUUID().slice(0, 8)}`);
  try {
    const zip = new yazl.ZipFile();
    const output = zip.outputStream as Readable;
    const destination = createWriteStream(tmpPath);
    for (const filePath of filePaths) {
      const metadata = await stat(filePath);
      if (!metadata.isFile()) throw new Error(`not a file: ${filePath}`);
      zip.addReadStream(createReadStream(filePath), basename(filePath), {
        compress: false,
        size: metadata.size,
        mtime: metadata.mtime
      });
    }
    zip.end();
    await pipeline(output, destination);
    await renameAtomic(tmpPath, destPath);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

/** Atomically copy `source` to `destPath` via a sibling temp file + rename. */
export async function publishFileAtomic(source: string, destPath: string): Promise<void> {
  const tmpPath = join(dirname(destPath), `.${basename(destPath)}.tmp-${randomUUID().slice(0, 8)}`);
  try {
    await copyFile(source, tmpPath);
    await renameAtomic(tmpPath, destPath);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

// Serialize clipboard staging + pasteboard writes + pruning across concurrent
// copy exports (including multiple open Burst Review windows) so one copy
// never deletes another copy's still-writing or in-flight staged files.
let clipboardQueueTail: Promise<void> = Promise.resolve();

function enqueueClipboardCommit<T>(task: () => Promise<T>): Promise<T> {
  const next = clipboardQueueTail.then(task, task);
  clipboardQueueTail = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

/**
 * Atomically stage `files` into a fresh clipboard batch, invoke
 * `writeClipboard(stagedPaths)`, and prune earlier clipboard batches ONLY
 * after the pasteboard write succeeds — all serialized under one queue so
 * concurrent copies never delete each other's staged files. On error, the
 * new batch dir is cleaned up without disturbing any prior clipboard files.
 */
export async function commitBurstClipboardBatch(args: {
  files: readonly { sourcePath: string; fileName: string }[];
  writeClipboard: (stagedPaths: string[]) => Promise<void>;
  clipboardDir?: string;
}): Promise<string[]> {
  const clipboardDir = args.clipboardDir ?? burstClipboardDir();
  return enqueueClipboardCommit(async () => {
    await mkdir(clipboardDir, { recursive: true });
    const batchId = `batch-${randomUUID().slice(0, 8)}`;
    const batchDir = join(clipboardDir, batchId);
    const staged: string[] = [];
    try {
      await mkdir(batchDir, { recursive: true });
      for (const file of args.files) {
        const dest = join(batchDir, basename(file.fileName));
        await publishFileAtomic(file.sourcePath, dest);
        staged.push(dest);
      }
      await args.writeClipboard(staged);
    } catch (cause) {
      await rm(batchDir, { recursive: true, force: true }).catch(() => undefined);
      throw cause;
    }
    // Only prune earlier batches once the new pasteboard write succeeded.
    for (const entry of await readdir(clipboardDir).catch(() => [] as string[])) {
      if (entry === batchId || entry.startsWith(".")) continue;
      await rm(join(clipboardDir, entry), { recursive: true, force: true }).catch(() => undefined);
    }
    return staged;
  });
}

/** Replace the persistent burst clipboard staging dir with `files`, returning
 *  the staged paths that survive after the burst session closes. */
export async function stageBurstClipboardBatch(
  files: readonly { sourcePath: string; fileName: string }[],
  clipboardDir: string = burstClipboardDir()
): Promise<string[]> {
  return commitBurstClipboardBatch({
    files,
    writeClipboard: async () => undefined,
    clipboardDir
  });
}

/** Create a fresh pruned folder inside `burstDragTempDir()` for a drag-out. */
export async function createBurstDragDir(prefix: string): Promise<string> {
  const root = burstDragTempDir();
  await mkdir(root, { recursive: true });
  await pruneCartDragTemp(root, CART_DRAG_TEMP_MAX_AGE_MS);
  const dir = join(root, `${prefix}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  return dir;
}
