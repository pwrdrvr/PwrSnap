// Burst Review verbs. Owned by the process that holds the recorder and the
// burst's stills (the agent in split mode — see command-routing.ts).

import { BrowserWindow, dialog, nativeImage, shell } from "electron";
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  CONTACT_SHEET_BACKGROUNDS,
  CONTACT_SHEET_SIZES,
  CONTACT_SHEET_SPACINGS,
  err,
  isContactSheetColumns,
  ok,
  type ContactSheetBackground,
  type ContactSheetLayout,
  type ContactSheetSize,
  type ContactSheetSpacing,
  type PwrSnapError,
  type RenderPreset
} from "@pwrsnap/shared";
import { bus } from "../command-bus";
import { persistStillCapture } from "../capture/persist-still-capture";
import { ensureCapturesDirReady } from "../capture/capture-storage-gate";
import {
  discardBurst,
  getBurstSessionView,
  keepBurstContactSheet,
  keepBurstFrames,
  markBurstExported,
  resolveBurstExportFrames,
  withBurstExportSession
} from "../burst/burst-session";
import {
  bakeBurstContactSheet,
  burstFileStem,
  commitBurstClipboardBatch,
  createBurstDragDir,
  publishFileAtomic,
  renderBurstSeparateFiles,
  writeBurstZip
} from "../burst/burst-export";
import {
  resolvePasteboardWriterPath,
  writeNamedPngToPasteboard,
  writeNamedPngsToPasteboard
} from "../clipboard/named-image-pasteboard";
import { PasteboardTimeoutError } from "../clipboard/pasteboard-timeout";
import { writeFilesToClipboard } from "../clipboard/file-clipboard";
import { writeClipboardImage } from "../clipboard/system-clipboard";
import { notifyClipboardChanged } from "../clipboard-events";
import { composeCartDragIcon } from "../render/cart-drag-icon";
import { findBurstReviewWindow } from "../window";
import { getMainLogger } from "../log";
import { MAX_CONTACT_SHEET_IMAGES, MAX_COPY_ALL_IMAGES } from "./cart-validators";

const log = getMainLogger("pwrsnap:burst-handlers");

const CANCELLED: PwrSnapError = { kind: "validation", code: "cancelled", message: "Export cancelled" };

function isBurstId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{6,32}$/.test(value);
}

function isFrameIndexList(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length <= 5000 &&
    value.every((i) => Number.isInteger(i) && i >= 0)
  );
}

function isRenderPreset(value: unknown): value is RenderPreset {
  return value === "low" || value === "med" || value === "high";
}

function isContactSheetSize(value: unknown): value is ContactSheetSize {
  return (CONTACT_SHEET_SIZES as readonly unknown[]).includes(value);
}

function parseContactSheetLayout(value: unknown): ContactSheetLayout | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as { columns?: unknown; spacing?: unknown; background?: unknown };
  if (!isContactSheetColumns(raw.columns)) return null;
  if (!(CONTACT_SHEET_SPACINGS as readonly unknown[]).includes(raw.spacing)) return null;
  if (!(CONTACT_SHEET_BACKGROUNDS as readonly unknown[]).includes(raw.background)) return null;
  return {
    columns: raw.columns,
    spacing: raw.spacing as ContactSheetSpacing,
    background: raw.background as ContactSheetBackground
  };
}

let burstCopySeq = 0;

function clipboardError(cause: unknown, code: string): PwrSnapError {
  return {
    kind: "clipboard",
    code: cause instanceof PasteboardTimeoutError ? "clipboard_timeout" : code,
    message: cause instanceof Error ? cause.message : String(cause)
  };
}

async function copySheetToClipboard(path: string, imageCount: number): Promise<void> {
  burstCopySeq += 1;
  const metaJson = JSON.stringify({
    kind: "burst-contact-sheet",
    imageCount,
    seq: burstCopySeq,
    ts: Date.now(),
    pid: process.pid
  });
  if (await writeNamedPngToPasteboard({ pngPath: path, fileUrlPath: path, metaJson })) return;
  const image = nativeImage.createFromPath(path);
  if (image.isEmpty()) throw new Error("The contact sheet did not decode.");
  await writeClipboardImage(image);
}

async function copyFilesToClipboard(paths: readonly string[], preset: RenderPreset): Promise<void> {
  burstCopySeq += 1;
  const metaJson = JSON.stringify({
    kind: "burst-copy-all",
    count: paths.length,
    preset,
    seq: burstCopySeq,
    ts: Date.now(),
    pid: process.pid
  });
  if (process.platform === "darwin") {
    if (paths.length === 1) {
      const p = paths[0]!;
      if (await writeNamedPngToPasteboard({ pngPath: p, fileUrlPath: p, metaJson })) return;
      const image = nativeImage.createFromPath(p);
      if (image.isEmpty()) throw new Error("The exported still did not decode.");
      await writeClipboardImage(image);
      return;
    }
    const written = await writeNamedPngsToPasteboard({
      items: paths.map((path) => ({ pngPath: path, fileUrlPath: path })),
      metaJson
    });
    if (!written) {
      throw new Error(
        resolvePasteboardWriterPath() === null
          ? "Copying several images needs PwrSnap's pasteboard helper. Reinstall PwrSnap."
          : "Could not put the images on the clipboard."
      );
    }
    return;
  }
  if (paths.length === 1) {
    const image = nativeImage.createFromPath(paths[0]!);
    if (image.isEmpty()) throw new Error("The exported still did not decode.");
    await writeClipboardImage(image);
    return;
  }
  await writeFilesToClipboard(paths);
}

async function askBurstSavePath(
  burstId: string,
  defaultPath: string,
  filter: { name: string; extensions: string[] }
): Promise<string | null> {
  const win = findBurstReviewWindow(burstId) ?? BrowserWindow.getFocusedWindow() ?? null;
  const opts = { defaultPath, filters: [filter] };
  const result = win !== null ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
  if (result.canceled || result.filePath === undefined || result.filePath.length === 0) return null;
  return result.filePath;
}

export function registerBurstHandlers(): void {
  bus.register("burst:get", async (req) => {
    if (!isBurstId(req.burstId)) {
      return err({ kind: "validation", code: "invalid_request", message: "burstId is required" });
    }
    const view = getBurstSessionView(req.burstId);
    if (view === null) {
      return err({ kind: "validation", code: "burst_not_found", message: "This burst has already been closed." });
    }
    return ok(view);
  });

  bus.register("burst:keep", async (req) => {
    if (
      !isBurstId(req.burstId) ||
      !isFrameIndexList(req.frameIndexes) ||
      typeof req.stampTime !== "boolean" ||
      (req.pointer !== undefined && typeof req.pointer !== "boolean") ||
      (req.group !== undefined && typeof req.group !== "boolean")
    ) {
      return err({ kind: "validation", code: "invalid_request", message: "burstId, frameIndexes and stampTime are required" });
    }
    const storageBlocked = await ensureCapturesDirReady();
    if (storageBlocked !== null) return storageBlocked;
    return keepBurstFrames(
      req.burstId,
      req.frameIndexes,
      req.stampTime,
      (tempPath, sourceApp, options) => persistStillCapture(tempPath, sourceApp, options),
      req.pointer ?? true,
      req.group
    );
  });

  bus.register("burst:keepSheet", async (req, ctx) => {
    const layout = parseContactSheetLayout(req.layout);
    if (
      !isBurstId(req.burstId) ||
      !isFrameIndexList(req.frameIndexes) ||
      typeof req.stampTime !== "boolean" ||
      (req.pointer !== undefined && typeof req.pointer !== "boolean") ||
      !isContactSheetSize(req.size) ||
      layout === null
    ) {
      return err({
        kind: "validation",
        code: "invalid_request",
        message: "burstId, frameIndexes, stampTime, size and layout are required"
      });
    }
    const preview = resolveBurstExportFrames(req.burstId, req.frameIndexes);
    if (!preview.ok) return preview;
    if (preview.value.frames.length > MAX_CONTACT_SHEET_IMAGES) {
      return err({
        kind: "validation",
        code: "too_many",
        message: `A contact sheet takes up to ${MAX_CONTACT_SHEET_IMAGES} images`
      });
    }
    const storageBlocked = await ensureCapturesDirReady();
    if (storageBlocked !== null) return storageBlocked;
    const withPointer = req.pointer ?? true;
    return keepBurstContactSheet(
      req.burstId,
      req.frameIndexes,
      async (snapshot, destPath) => {
        const { plan } = await bakeBurstContactSheet({
          snapshot,
          size: req.size,
          layout,
          stampTime: req.stampTime,
          withPointer,
          destPath,
          signal: ctx.signal
        });
        return {
          width: plan.width,
          height: plan.height,
          imageCount: snapshot.frames.length,
          scaledDown: plan.scaledDown
        };
      },
      (tempPath, sourceApp, options) => persistStillCapture(tempPath, sourceApp, options)
    );
  });

  bus.register("burst:exportSheet", async (req, ctx) => {
    const layout = parseContactSheetLayout(req.layout);
    if (
      !isBurstId(req.burstId) ||
      !isFrameIndexList(req.frameIndexes) ||
      typeof req.stampTime !== "boolean" ||
      (req.pointer !== undefined && typeof req.pointer !== "boolean") ||
      !isContactSheetSize(req.size) ||
      layout === null ||
      (req.action !== "copy" && req.action !== "save")
    ) {
      return err({
        kind: "validation",
        code: "invalid_request",
        message: "Invalid burst contact sheet export request"
      });
    }
    const resolved = resolveBurstExportFrames(req.burstId, req.frameIndexes);
    if (!resolved.ok) return resolved;
    if (resolved.value.frames.length > MAX_CONTACT_SHEET_IMAGES) {
      return err({
        kind: "validation",
        code: "too_many",
        message: `A contact sheet takes up to ${MAX_CONTACT_SHEET_IMAGES} images`
      });
    }

    const stem = burstFileStem(resolved.value);
    const fileName = `PwrSnap-${stem}-contact-sheet-${req.size}.png`;
    let saveDest: string | null = null;
    if (req.action === "save") {
      saveDest = await askBurstSavePath(req.burstId, fileName, { name: "PNG Image", extensions: ["png"] });
      if (saveDest === null) return err(CANCELLED);
    }

    return withBurstExportSession(req.burstId, req.frameIndexes, async (snapshot) => {
      const workDir = await createBurstDragDir("sheet-work");
      const builtPath = join(workDir, fileName);
      let writingClipboard = false;
      try {
        const { plan } = await bakeBurstContactSheet({
          snapshot,
          size: req.size,
          layout,
          stampTime: req.stampTime,
          withPointer: req.pointer ?? true,
          destPath: builtPath,
          signal: ctx.signal
        });
        let finalPath: string;
        if (saveDest !== null) {
          await publishFileAtomic(builtPath, saveDest);
          shell.showItemInFolder(saveDest);
          finalPath = saveDest;
        } else {
          const [staged] = await commitBurstClipboardBatch({
            files: [{ sourcePath: builtPath, fileName }],
            writeClipboard: async ([stagedPath]) => {
              writingClipboard = true;
              await copySheetToClipboard(stagedPath!, snapshot.frames.length);
            }
          });
          finalPath = staged!;
          notifyClipboardChanged();
        }
        markBurstExported(req.burstId);
        return ok({
          width: plan.width,
          height: plan.height,
          imageCount: snapshot.frames.length,
          scaledDown: plan.scaledDown,
          path: finalPath
        });
      } catch (cause) {
        log.warn("burst:exportSheet failed", {
          burstId: req.burstId,
          action: req.action,
          message: cause instanceof Error ? cause.message : String(cause)
        });
        return err(
          writingClipboard
            ? clipboardError(cause, "copy_failed")
            : { kind: "render", code: "export_failed", message: "Could not make the contact sheet" }
        );
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  });

  bus.register("burst:exportImages", async (req, ctx) => {
    if (
      !isBurstId(req.burstId) ||
      !isFrameIndexList(req.frameIndexes) ||
      typeof req.stampTime !== "boolean" ||
      (req.pointer !== undefined && typeof req.pointer !== "boolean") ||
      !isRenderPreset(req.preset) ||
      (req.action !== "copy" && req.action !== "zip")
    ) {
      return err({
        kind: "validation",
        code: "invalid_request",
        message: "Invalid burst image export request"
      });
    }
    const resolved = resolveBurstExportFrames(req.burstId, req.frameIndexes);
    if (!resolved.ok) return resolved;
    if (req.action === "copy" && resolved.value.frames.length > MAX_COPY_ALL_IMAGES) {
      return err({
        kind: "validation",
        code: "too_many",
        message: `Copy all takes up to ${MAX_COPY_ALL_IMAGES} images`
      });
    }

    const stem = burstFileStem(resolved.value);
    let zipDest: string | null = null;
    if (req.action === "zip") {
      zipDest = await askBurstSavePath(req.burstId, `PwrSnap-${stem}-burst-${req.preset}.zip`, {
        name: "ZIP Archive",
        extensions: ["zip"]
      });
      if (zipDest === null) return err(CANCELLED);
    }

    return withBurstExportSession(req.burstId, req.frameIndexes, async (snapshot) => {
      const workDir = await createBurstDragDir("images-work");
      let writingClipboard = false;
      try {
        const rendered = await renderBurstSeparateFiles({
          snapshot,
          preset: req.preset,
          stampTime: req.stampTime,
          withPointer: req.pointer ?? true,
          outDir: workDir,
          signal: ctx.signal
        });
        if (zipDest !== null) {
          await writeBurstZip(rendered, zipDest);
          shell.showItemInFolder(zipDest);
          markBurstExported(req.burstId);
          return ok({ fileCount: rendered.length, path: zipDest });
        }
        const staged = await commitBurstClipboardBatch({
          files: rendered.map((sourcePath) => ({ sourcePath, fileName: basename(sourcePath) })),
          writeClipboard: async (stagedPaths) => {
            writingClipboard = true;
            await copyFilesToClipboard(stagedPaths, req.preset);
          }
        });
        notifyClipboardChanged();
        markBurstExported(req.burstId);
        return ok({ fileCount: staged.length });
      } catch (cause) {
        log.warn("burst:exportImages failed", {
          burstId: req.burstId,
          action: req.action,
          message: cause instanceof Error ? cause.message : String(cause)
        });
        return err(
          writingClipboard
            ? clipboardError(cause, "copy_failed")
            : { kind: "render", code: "export_failed", message: "Could not export the burst images" }
        );
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  });

  bus.register("burst:prepareDrag", async (req, ctx) => {
    if (
      !isBurstId(req.burstId) ||
      !isFrameIndexList(req.frameIndexes) ||
      typeof req.stampTime !== "boolean" ||
      (req.pointer !== undefined && typeof req.pointer !== "boolean")
    ) {
      return err({ kind: "validation", code: "invalid_request", message: "Invalid burst drag request" });
    }
    const withPointer = req.pointer ?? true;

    if (req.kind === "sheet") {
      const layout = parseContactSheetLayout(req.layout);
      if (!isContactSheetSize(req.size) || layout === null) {
        return err({ kind: "validation", code: "invalid_request", message: "size and layout are required" });
      }
      return withBurstExportSession(req.burstId, req.frameIndexes, async (snapshot) => {
        if (snapshot.frames.length > MAX_CONTACT_SHEET_IMAGES) {
          return err({
            kind: "validation",
            code: "too_many",
            message: `A contact sheet takes up to ${MAX_CONTACT_SHEET_IMAGES} images`
          });
        }
        const stem = burstFileStem(snapshot);
        try {
          const dir = await createBurstDragDir("sheet");
          const sheetPath = join(dir, `PwrSnap-${stem}-contact-sheet-${req.size}.png`);
          await bakeBurstContactSheet({
            snapshot,
            size: req.size,
            layout,
            stampTime: req.stampTime,
            withPointer,
            destPath: sheetPath,
            signal: ctx.signal
          });
          const iconDest = join(dir, "drag.png");
          let iconPath: string | null = sheetPath;
          try {
            await composeCartDragIcon({
              imagePath: sheetPath,
              count: snapshot.frames.length,
              destPath: iconDest,
              chip: "SHEET"
            });
            iconPath = iconDest;
          } catch {
            // keep sheet itself
          }
          markBurstExported(req.burstId);
          return ok({ paths: [sheetPath], iconPath });
        } catch (cause) {
          log.warn("burst:prepareDrag sheet failed", {
            burstId: req.burstId,
            message: cause instanceof Error ? cause.message : String(cause)
          });
          return err({ kind: "render", code: "export_failed", message: "Could not make the contact sheet" });
        }
      });
    }

    if (req.kind !== "files" && req.kind !== "zip") {
      return err({ kind: "validation", code: "invalid_request", message: "Invalid burst drag kind" });
    }
    if (!isRenderPreset(req.preset)) {
      return err({ kind: "validation", code: "invalid_request", message: "preset is required" });
    }
    const dragKind = req.kind;
    const preset = req.preset;

    return withBurstExportSession(req.burstId, req.frameIndexes, async (snapshot) => {
      if (dragKind === "files" && snapshot.frames.length > MAX_COPY_ALL_IMAGES) {
        return err({
          kind: "validation",
          code: "too_many",
          message: `Copy all takes up to ${MAX_COPY_ALL_IMAGES} images`
        });
      }
      const stem = burstFileStem(snapshot);
      try {
        const dir = await createBurstDragDir(dragKind);
        const rendered = await renderBurstSeparateFiles({
          snapshot,
          preset,
          stampTime: req.stampTime,
          withPointer,
          outDir: join(dir, "files"),
          signal: ctx.signal
        });
        const firstPath = rendered[0]!;
        if (dragKind === "files") {
          const iconDest = join(dir, "drag.png");
          let iconPath: string | null = firstPath;
          try {
            await composeCartDragIcon({
              imagePath: firstPath,
              count: rendered.length,
              destPath: iconDest,
              chip: "PNG"
            });
            iconPath = iconDest;
          } catch {
            // keep first rendered frame
          }
          markBurstExported(req.burstId);
          return ok({ paths: rendered, iconPath });
        }
        const zipPath = join(dir, `PwrSnap-${stem}-burst-${preset}.zip`);
        await writeBurstZip(rendered, zipPath);
        const iconDest = join(dir, "drag.png");
        let iconPath: string | null = firstPath;
        try {
          await composeCartDragIcon({
            imagePath: firstPath,
            count: rendered.length,
            destPath: iconDest,
            chip: "ZIP"
          });
          iconPath = iconDest;
        } catch {
          // keep first rendered frame
        }
        markBurstExported(req.burstId);
        return ok({ paths: [zipPath], iconPath });
      } catch (cause) {
        log.warn("burst:prepareDrag failed", {
          burstId: req.burstId,
          kind: dragKind,
          message: cause instanceof Error ? cause.message : String(cause)
        });
        return err({ kind: "render", code: "export_failed", message: "Could not prepare the burst files for dragging" });
      }
    });
  });

  bus.register("burst:discard", async (req) => {
    if (!isBurstId(req.burstId)) {
      return err({ kind: "validation", code: "invalid_request", message: "burstId is required" });
    }
    await discardBurst(req.burstId);
    return ok(undefined);
  });
}
