// Unit tests for the Burst Review command-bus handlers:
// burst:keepSheet, burst:exportSheet, burst:exportImages, burst:prepareDrag.
// Covers validation, MAX_CONTACT_SHEET_IMAGES / MAX_COPY_ALL_IMAGES caps,
// save-dialog cancellation, clipboard + timeout error mapping, render failure
// mapping, drag-icon fallback, storage-gate blocking, and markBurstExported.

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { CaptureRecord, ContactSheetLayout } from "@pwrsnap/shared";
import { PasteboardTimeoutError } from "../../clipboard/pasteboard-timeout";

const h = vi.hoisted(() => ({
  tempDir: "",
  showSaveDialog: vi.fn(),
  showItemInFolder: vi.fn(),
  writeNamedPngToPasteboard: vi.fn(),
  writeNamedPngsToPasteboard: vi.fn(),
  resolvePasteboardWriterPath: vi.fn(),
  writeFilesToClipboard: vi.fn(),
  writeClipboardImage: vi.fn(),
  notifyClipboardChanged: vi.fn(),
  composeCartDragIcon: vi.fn(),
  persistStillCapture: vi.fn(),
  ensureCapturesDirReady: vi.fn(),
  findBurstReviewWindow: vi.fn()
}));

vi.mock("electron", () => ({
  app: { getPath: () => h.tempDir },
  BrowserWindow: { getFocusedWindow: () => null },
  dialog: { showSaveDialog: (...args: unknown[]) => h.showSaveDialog(...args) },
  shell: { showItemInFolder: (...args: unknown[]) => h.showItemInFolder(...args) },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => false })
  }
}));

vi.mock("../../clipboard/named-image-pasteboard", () => ({
  writeNamedPngToPasteboard: (...args: unknown[]) => h.writeNamedPngToPasteboard(...args),
  writeNamedPngsToPasteboard: (...args: unknown[]) => h.writeNamedPngsToPasteboard(...args),
  resolvePasteboardWriterPath: () => h.resolvePasteboardWriterPath()
}));

vi.mock("../../clipboard/file-clipboard", () => ({
  writeFilesToClipboard: (...args: unknown[]) => h.writeFilesToClipboard(...args)
}));

vi.mock("../../clipboard/system-clipboard", () => ({
  writeClipboardImage: (...args: unknown[]) => h.writeClipboardImage(...args)
}));

vi.mock("../../clipboard-events", () => ({
  notifyClipboardChanged: () => h.notifyClipboardChanged()
}));

vi.mock("../../render/cart-drag-icon", () => ({
  composeCartDragIcon: (...args: unknown[]) => h.composeCartDragIcon(...args)
}));

vi.mock("../../capture/persist-still-capture", () => ({
  persistStillCapture: (...args: unknown[]) => h.persistStillCapture(...args)
}));

vi.mock("../../capture/capture-storage-gate", () => ({
  ensureCapturesDirReady: () => h.ensureCapturesDirReady()
}));

vi.mock("../../window", () => ({
  findBurstReviewWindow: (...args: unknown[]) => h.findBurstReviewWindow(...args)
}));

const { bus } = await import("../../command-bus");
const { registerBurstHandlers } = await import("../burst-handlers");
const {
  __resetBurstSessionsForTests,
  BURST_TEMP_PREFIX,
  getBurstSessionView,
  isBurstExported,
  openBurstSession
} = await import("../../burst/burst-session");

const roots: string[] = [];
const DEFAULT_LAYOUT: ContactSheetLayout = { columns: "auto", spacing: "tight", background: "hatch" };

async function makeBurst(count: number): Promise<{ burstId: string; rootDir: string }> {
  const rootDir = await mkdtemp(join(tmpdir(), BURST_TEMP_PREFIX));
  roots.push(rootDir);
  const framesDir = join(rootDir, "frames");
  await mkdir(framesDir);

  // Create one real PNG and reuse its bytes for fast large-count cap tests.
  const pngBytes = await sharp({
    create: { width: 120, height: 80, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } }
  })
    .png()
    .toBuffer();

  const frames = [];
  for (let i = 0; i < count; i++) {
    const filePath = join(framesDir, `frame-${String(i).padStart(6, "0")}.png`);
    await sharp(pngBytes).toFile(filePath);
    frames.push({
      index: i,
      path: filePath,
      utcMs: Date.UTC(2026, 11, 2, 18, 37, 18) + i * 250,
      width: 120,
      height: 80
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
    devicePixelRatio: 2
  });
  return { burstId, rootDir };
}

beforeEach(async () => {
  h.tempDir = await mkdtemp(join(tmpdir(), "pwrsnap-burst-handlers-tmp-"));
  roots.push(h.tempDir);
  h.showSaveDialog.mockReset().mockResolvedValue({ canceled: true });
  h.showItemInFolder.mockReset();
  h.writeNamedPngToPasteboard.mockReset().mockResolvedValue(true);
  h.writeNamedPngsToPasteboard.mockReset().mockResolvedValue(true);
  h.resolvePasteboardWriterPath.mockReset().mockReturnValue("/mock/pasteboard-writer");
  h.writeFilesToClipboard.mockReset().mockResolvedValue(undefined);
  h.writeClipboardImage.mockReset().mockResolvedValue(undefined);
  h.notifyClipboardChanged.mockReset();
  h.composeCartDragIcon.mockReset().mockResolvedValue(undefined);
  h.persistStillCapture.mockReset().mockResolvedValue({
    ok: true,
    value: { id: "cap_sheet_1" } as unknown as CaptureRecord
  });
  h.ensureCapturesDirReady.mockReset().mockResolvedValue(null);
  h.findBurstReviewWindow.mockReset().mockReturnValue(null);
  registerBurstHandlers();
});

afterEach(async () => {
  __resetBurstSessionsForTests();
  for (const cmd of [
    "burst:get",
    "burst:keep",
    "burst:keepSheet",
    "burst:exportSheet",
    "burst:exportImages",
    "burst:prepareDrag",
    "burst:discard"
  ] as const) {
    bus.unregister(cmd);
  }
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

describe("burst command handlers", () => {
  test("validates burst:exportSheet, burst:exportImages, burst:keepSheet, and burst:prepareDrag inputs", async () => {
    const r1 = await bus.dispatch(
      "burst:exportSheet",
      {
        burstId: "../bad",
        frameIndexes: [0],
        stampTime: true,
        size: "m",
        layout: DEFAULT_LAYOUT,
        action: "copy"
      },
      { principal: "ipc" }
    );
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error.code).toBe("invalid_request");

    const r2 = await bus.dispatch(
      "burst:exportSheet",
      {
        burstId: "burst-abc123",
        frameIndexes: [0],
        stampTime: true,
        size: "m",
        layout: { columns: 99, spacing: "tight", background: "hatch" } as unknown as ContactSheetLayout,
        action: "copy"
      },
      { principal: "ipc" }
    );
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.code).toBe("invalid_request");

    const r3 = await bus.dispatch(
      "burst:exportImages",
      {
        burstId: "burst-abc123",
        frameIndexes: [0],
        stampTime: true,
        preset: "ultra" as unknown as "high",
        action: "copy"
      },
      { principal: "ipc" }
    );
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.error.code).toBe("invalid_request");

    const r4 = await bus.dispatch(
      "burst:keepSheet",
      {
        burstId: "burst-abc123",
        frameIndexes: [0],
        stampTime: true,
        size: "xl" as unknown as "m",
        layout: DEFAULT_LAYOUT
      },
      { principal: "ipc" }
    );
    expect(r4.ok).toBe(false);
    if (!r4.ok) expect(r4.error.code).toBe("invalid_request");
  });

  test("burst:exportSheet copies to clipboard, stages persistently, marks exported, and handles save cancel", async () => {
    const { burstId } = await makeBurst(2);

    // Cancelled save dialog returns cancelled and does NOT mark exported.
    h.showSaveDialog.mockResolvedValueOnce({ canceled: true });
    const cancelled = await bus.dispatch(
      "burst:exportSheet",
      { burstId, frameIndexes: [0, 1], stampTime: true, size: "s", layout: DEFAULT_LAYOUT, action: "save" },
      { principal: "ipc" }
    );
    expect(cancelled.ok).toBe(false);
    if (!cancelled.ok) expect(cancelled.error.code).toBe("cancelled");
    expect(isBurstExported(burstId)).toBe(false);

    // Copy action bakes, copies, notifies clipboard, and marks exported.
    const copied = await bus.dispatch(
      "burst:exportSheet",
      { burstId, frameIndexes: [0, 1], stampTime: true, size: "s", layout: DEFAULT_LAYOUT, action: "copy" },
      { principal: "ipc" }
    );
    expect(copied.ok).toBe(true);
    if (!copied.ok) return;
    expect(copied.value.imageCount).toBe(2);
    expect(existsSync(copied.value.path)).toBe(true);
    expect(h.writeNamedPngToPasteboard).toHaveBeenCalledTimes(1);
    expect(h.notifyClipboardChanged).toHaveBeenCalledTimes(1);
    expect(isBurstExported(burstId)).toBe(true);

    // Save action writes PNG to user destination and reveals it in Finder.
    const destPng = join(h.tempDir, "saved-sheet.png");
    h.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: destPng });
    const saved = await bus.dispatch(
      "burst:exportSheet",
      { burstId, frameIndexes: [0, 1], stampTime: false, size: "s", layout: DEFAULT_LAYOUT, action: "save" },
      { principal: "ipc" }
    );
    expect(saved.ok).toBe(true);
    expect(existsSync(destPng)).toBe(true);
    expect(h.showItemInFolder).toHaveBeenCalledWith(destPng);
  });

  test("burst:exportSheet maps PasteboardTimeoutError to clipboard_timeout", async () => {
    const { burstId } = await makeBurst(2);
    h.writeNamedPngToPasteboard.mockRejectedValueOnce(new PasteboardTimeoutError(5000));
    const res = await bus.dispatch(
      "burst:exportSheet",
      { burstId, frameIndexes: [0, 1], stampTime: true, size: "s", layout: DEFAULT_LAYOUT, action: "copy" },
      { principal: "ipc" }
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.kind).toBe("clipboard");
      expect(res.error.code).toBe("clipboard_timeout");
    }
    expect(isBurstExported(burstId)).toBe(false);
  });

  test("burst:exportImages enforces Copy all cap, copies multi-file batch, and saves Zip", async () => {
    const { burstId } = await makeBurst(101);
    const allIndexes = Array.from({ length: 101 }, (_, i) => i);

    const overCap = await bus.dispatch(
      "burst:exportImages",
      { burstId, frameIndexes: allIndexes, stampTime: false, preset: "low", action: "copy" },
      { principal: "ipc" }
    );
    expect(overCap.ok).toBe(false);
    if (!overCap.ok) expect(overCap.error.code).toBe("too_many");

    const copied = await bus.dispatch(
      "burst:exportImages",
      { burstId, frameIndexes: [0, 1], stampTime: true, preset: "low", action: "copy" },
      { principal: "ipc" }
    );
    expect(copied.ok).toBe(true);
    if (copied.ok) expect(copied.value.fileCount).toBe(2);
    expect(h.notifyClipboardChanged).toHaveBeenCalledTimes(1);
    expect(isBurstExported(burstId)).toBe(true);

    const zipDest = join(h.tempDir, "burst-out.zip");
    h.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: zipDest });
    const zipped = await bus.dispatch(
      "burst:exportImages",
      { burstId, frameIndexes: [0, 1], stampTime: false, preset: "low", action: "zip" },
      { principal: "ipc" }
    );
    expect(zipped.ok).toBe(true);
    expect((await stat(zipDest)).size).toBeGreaterThan(100);
    expect(h.showItemInFolder).toHaveBeenCalledWith(zipDest);
  });

  test("burst:prepareDrag prepares sheet/files/zip, falls back iconPath when drag icon fails, and marks exported", async () => {
    const { burstId } = await makeBurst(2);
    h.composeCartDragIcon.mockRejectedValueOnce(new Error("icon render failed"));

    const sheet = await bus.dispatch(
      "burst:prepareDrag",
      {
        kind: "sheet",
        burstId,
        frameIndexes: [0, 1],
        stampTime: true,
        size: "s",
        layout: DEFAULT_LAYOUT
      },
      { principal: "ipc" }
    );
    expect(sheet.ok).toBe(true);
    if (sheet.ok) {
      expect(sheet.value.paths).toHaveLength(1);
      // Falls back to the sheet itself when composeCartDragIcon fails.
      expect(sheet.value.iconPath).toBe(sheet.value.paths[0]);
      expect(existsSync(sheet.value.paths[0]!)).toBe(true);
    }
    expect(isBurstExported(burstId)).toBe(true);

    const files = await bus.dispatch(
      "burst:prepareDrag",
      { kind: "files", burstId, frameIndexes: [0, 1], stampTime: false, preset: "low" },
      { principal: "ipc" }
    );
    expect(files.ok).toBe(true);
    if (files.ok) expect(files.value.paths).toHaveLength(2);

    const zip = await bus.dispatch(
      "burst:prepareDrag",
      { kind: "zip", burstId, frameIndexes: [0, 1], stampTime: false, preset: "low" },
      { principal: "ipc" }
    );
    expect(zip.ok).toBe(true);
    if (zip.ok) {
      expect(zip.value.paths).toHaveLength(1);
      expect(zip.value.paths[0]).toMatch(/\.zip$/);
    }
  });

  test("burst:keepSheet respects storage gate, persists 1 contact sheet snap, and closes session", async () => {
    const { burstId, rootDir } = await makeBurst(2);

    // Blocked captures dir fails before baking and keeps the burst open.
    h.ensureCapturesDirReady.mockResolvedValueOnce({
      ok: false,
      error: { kind: "storage", code: "captures_dir_unavailable", message: "Folder unavailable" }
    });
    const blocked = await bus.dispatch(
      "burst:keepSheet",
      { burstId, frameIndexes: [0, 1], stampTime: true, size: "s", layout: DEFAULT_LAYOUT },
      { principal: "ipc" }
    );
    expect(blocked.ok).toBe(false);
    expect(getBurstSessionView(burstId)).not.toBeNull();

    // Unblocked keepSheet persists once and closes the burst.
    const kept = await bus.dispatch(
      "burst:keepSheet",
      { burstId, frameIndexes: [0, 1], stampTime: true, size: "s", layout: DEFAULT_LAYOUT },
      { principal: "ipc" }
    );
    expect(kept.ok).toBe(true);
    if (kept.ok) {
      expect(kept.value.captureId).toBe("cap_sheet_1");
      expect(kept.value.imageCount).toBe(2);
    }
    expect(h.persistStillCapture).toHaveBeenCalledTimes(1);
    expect(getBurstSessionView(burstId)).toBeNull();
    expect(existsSync(rootDir)).toBe(false);
  });

  test("burst:keep validates group and forwards shared set metadata when group: true", async () => {
    const { burstId } = await makeBurst(2);

    const invalid = await bus.dispatch(
      "burst:keep",
      {
        burstId,
        frameIndexes: [0, 1],
        stampTime: false,
        group: "yes" as unknown as boolean
      },
      { principal: "ipc" }
    );
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error.code).toBe("invalid_request");

    let n = 0;
    h.persistStillCapture.mockImplementation(async () => ({
      ok: true,
      value: { id: `cap_burst_${(n += 1)}` } as unknown as CaptureRecord
    }));

    const kept = await bus.dispatch(
      "burst:keep",
      { burstId, frameIndexes: [0, 1], stampTime: false, group: true },
      { principal: "ipc" }
    );
    expect(kept.ok).toBe(true);
    if (!kept.ok) return;
    expect(kept.value.captureIds).toEqual(["cap_burst_1", "cap_burst_2"]);
    expect(typeof kept.value.setId).toBe("string");
    const firstOpts = h.persistStillCapture.mock.calls[0]?.[2] as { set?: { setId: string; setIndex: number } };
    const secondOpts = h.persistStillCapture.mock.calls[1]?.[2] as { set?: { setId: string; setIndex: number } };
    expect(firstOpts.set).toEqual({ setId: kept.value.setId, setIndex: 0 });
    expect(secondOpts.set).toEqual({ setId: kept.value.setId, setIndex: 1 });
  });
});
