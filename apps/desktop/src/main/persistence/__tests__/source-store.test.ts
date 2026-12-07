// Pins the trash + restore round-trip across both image (.png) and
// video (.mp4) source extensions. Pre-Fast-Video-Capture the helpers
// hardcoded `<id>.png` which would have lost any video source on
// soft-delete + restore; this test fails loud if that regression
// returns.

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  capturesRoot: "",
  trashRoot: "",
  cacheRoot: "",
  readSourceFromBundle: vi.fn(),
  readSourceForCapture: vi.fn(),
  repairCaptureBaseSourceSha: vi.fn<(captureId: string) => string | null>()
}));

class FakeBundleSourceMissingError extends Error {}

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, readFile: mocks.readFile.mockImplementation(actual.readFile) };
});

vi.mock("../paths", () => ({
  getCapturesRoot: () => mocks.capturesRoot,
  getTrashRoot: () => mocks.trashRoot,
  getCacheRoot: () => mocks.cacheRoot,
  getCacheSourcePath: (id: string) => join(mocks.cacheRoot, id, "source.png"),
  getCacheLayerSourcePath: (id: string, sha: string) =>
    join(mocks.cacheRoot, id, "sources", `${sha}.png`)
}));

vi.mock("../bundle-store", () => ({
  BundleSourceMissingError: FakeBundleSourceMissingError,
  readSourceFromBundle: (...args: unknown[]) => mocks.readSourceFromBundle(...args),
  readSourceForCapture: (...args: unknown[]) => mocks.readSourceForCapture(...args)
}));

vi.mock("../capture-base-source-repair", () => ({
  repairCaptureBaseSourceSha: (captureId: string) => mocks.repairCaptureBaseSourceSha(captureId)
}));

vi.mock("../../log", () => ({
  getMainLogger: () => ({
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined
  })
}));

let tempRoot: string;

beforeEach(async () => {
  vi.resetModules();
  tempRoot = await mkdtemp(join(tmpdir(), "pwrsnap-source-store-"));
  mocks.capturesRoot = join(tempRoot, "captures");
  mocks.trashRoot = join(tempRoot, ".trash");
  mocks.cacheRoot = join(tempRoot, "render-cache");
  await mkdir(mocks.capturesRoot, { recursive: true });
  await mkdir(mocks.trashRoot, { recursive: true });
  await mkdir(mocks.cacheRoot, { recursive: true });
  mocks.readSourceFromBundle.mockReset();
  mocks.readSourceForCapture.mockReset();
  mocks.repairCaptureBaseSourceSha.mockReset();
  mocks.repairCaptureBaseSourceSha.mockReturnValue(null);
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe("source-store extension generalization", () => {
  test("sweeps stale files and recorder directories from the supplied OS temp root", async () => {
    const { sweepStaleTempFiles } = await import("../source-store");
    const windowsStyleTempRoot = join(tempRoot, "Windows", "Temp");
    const staleFile = join(windowsStyleTempRoot, "pwrsnap-stale.png");
    const staleRecordingDir = join(
      windowsStyleTempRoot,
      "pwrsnap-recording-leaked"
    );
    const recentFile = join(windowsStyleTempRoot, "pwrsnap-recent.png");
    const unrelated = join(windowsStyleTempRoot, "other-app.tmp");
    await mkdir(staleRecordingDir, { recursive: true });
    await writeFile(join(staleRecordingDir, "recording.mp4"), "video");
    await writeFile(staleFile, "image");
    await writeFile(recentFile, "image");
    await writeFile(unrelated, "other");
    const staleTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(staleFile, staleTime, staleTime);
    await utimes(staleRecordingDir, staleTime, staleTime);

    await expect(sweepStaleTempFiles(windowsStyleTempRoot)).resolves.toEqual({
      removedFiles: 2
    });
    expect(existsSync(staleFile)).toBe(false);
    expect(existsSync(staleRecordingDir)).toBe(false);
    expect(existsSync(recentFile)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
  });

  test("moveSourceToTrash + restoreSourceFromTrash preserves .png", async () => {
    const { moveSourceToTrash, restoreSourceFromTrash, effectiveSrcPathFor } = await import(
      "../source-store"
    );
    const srcPath = join(mocks.capturesRoot, "img-1.png");
    await writeFile(srcPath, "fake-png-bytes");

    await moveSourceToTrash(srcPath, "img-1");
    expect(existsSync(srcPath)).toBe(false);
    expect(existsSync(join(mocks.trashRoot, "img-1.png"))).toBe(true);

    // effectiveSrcPathFor reads the extension from legacy_src_path even for
    // soft-deleted rows; this is what the protocol handler relies on.
    expect(
      effectiveSrcPathFor({ id: "img-1", legacy_src_path: srcPath, deleted_at: "2026-05-18T00:00:00Z" })
    ).toBe(join(mocks.trashRoot, "img-1.png"));

    await restoreSourceFromTrash("img-1", srcPath);
    expect(existsSync(srcPath)).toBe(true);
    expect(existsSync(join(mocks.trashRoot, "img-1.png"))).toBe(false);
    expect(await readFile(srcPath, "utf8")).toBe("fake-png-bytes");
  });

  test("moveSourceToTrash + restoreSourceFromTrash preserves .mp4", async () => {
    const { moveSourceToTrash, restoreSourceFromTrash, effectiveSrcPathFor } = await import(
      "../source-store"
    );
    const srcPath = join(mocks.capturesRoot, "vid-1.mp4");
    await writeFile(srcPath, "fake-mp4-bytes");

    await moveSourceToTrash(srcPath, "vid-1");
    expect(existsSync(srcPath)).toBe(false);
    expect(existsSync(join(mocks.trashRoot, "vid-1.mp4"))).toBe(true);
    expect(
      effectiveSrcPathFor({ id: "vid-1", legacy_src_path: srcPath, deleted_at: "2026-05-18T00:00:00Z" })
    ).toBe(join(mocks.trashRoot, "vid-1.mp4"));

    await restoreSourceFromTrash("vid-1", srcPath);
    expect(existsSync(srcPath)).toBe(true);
    expect(existsSync(join(mocks.trashRoot, "vid-1.mp4"))).toBe(false);
  });

  test("purgeOneFromTrash uses legacy_src_path extension", async () => {
    const { purgeOneFromTrash } = await import("../source-store");
    const trashPath = join(mocks.trashRoot, "vid-2.mp4");
    await writeFile(trashPath, "trashed");

    // purgeOneFromTrash takes the live legacy_src_path so it can read the
    // extension; for a .mp4 source it removes the .mp4 trash file
    // (not a phantom .png).
    await purgeOneFromTrash("vid-2", join(mocks.capturesRoot, "vid-2.mp4"));
    expect(existsSync(trashPath)).toBe(false);
  });

  test("sweepTrash cleans both .png and .mp4 files older than the cutoff", async () => {
    const { sweepTrash } = await import("../source-store");
    const oldPng = join(mocks.trashRoot, "old-img.png");
    const oldMp4 = join(mocks.trashRoot, "old-vid.mp4");
    const youngPng = join(mocks.trashRoot, "young-img.png");
    await writeFile(oldPng, "x");
    await writeFile(oldMp4, "x");
    await writeFile(youngPng, "x");

    // Backdate the two "old" files past the 30-day retention cutoff.
    const oldMs = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const youngMs = Date.now() - 20 * 24 * 60 * 60 * 1000;
    const { utimes } = await import("node:fs/promises");
    await utimes(oldPng, new Date(oldMs), new Date(oldMs));
    await utimes(oldMp4, new Date(oldMs), new Date(oldMs));
    await utimes(youngPng, new Date(youngMs), new Date(youngMs));

    const result = await sweepTrash(["old-img", "old-vid", "young-img"]);
    expect(result.removedFiles).toBe(2);
    expect(existsSync(oldPng)).toBe(false);
    expect(existsSync(oldMp4)).toBe(false);
    expect(existsSync(youngPng)).toBe(true);
  });

  test("adoption hashes multiple chunks without retaining a whole-file buffer", async () => {
    const { adoptExistingFileAsSource, prepareExistingFileAsSource } = await import("../source-store");
    const tempPath = join(tempRoot, "large-recording.mp4");
    const bytes = Buffer.alloc(256 * 1024 + 3);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
    await writeFile(tempPath, bytes);
    mocks.readFile.mockClear();

    const stored = await adoptExistingFileAsSource(await prepareExistingFileAsSource(tempPath));
    expect(stored.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(stored.byteSize).toBe(bytes.length);
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(await readFile(stored.srcPath)).toEqual(bytes);
  });

  test("preparation leaves the input owned by the recorder until commit and preserves it on a target failure", async () => {
    const { adoptExistingFileAsSource, prepareExistingFileAsSource } = await import("../source-store");
    const tempPath = join(tempRoot, "retry.mp4");
    await writeFile(tempPath, "recording");
    const prepared = await prepareExistingFileAsSource(tempPath);
    expect(await readFile(tempPath, "utf8")).toBe("recording");
    const blockedRoot = join(tempRoot, "not-a-directory");
    await writeFile(blockedRoot, "block");
    await expect(adoptExistingFileAsSource(prepared, blockedRoot)).rejects.toThrow();
    expect(await readFile(tempPath, "utf8")).toBe("recording");
    const stored = await adoptExistingFileAsSource(prepared);
    expect(await readFile(stored.srcPath, "utf8")).toBe("recording");
    expect(stored.sha256).toBe(prepared.sha256);
  });

  test("an unreadable input fails preparation before creating a capture source", async () => {
    const { prepareExistingFileAsSource } = await import("../source-store");
    await expect(prepareExistingFileAsSource(join(tempRoot, "missing.mp4"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("adoptExistingFileAsSource keeps the source extension", async () => {
    const { adoptExistingFileAsSource, prepareExistingFileAsSource } = await import("../source-store");
    const tempPath = join(tempRoot, "recorder-temp.mp4");
    await writeFile(tempPath, "video-bytes");

    const stored = await adoptExistingFileAsSource(await prepareExistingFileAsSource(tempPath));
    expect(stored.srcPath.endsWith(".mp4")).toBe(true);
    expect(existsSync(tempPath)).toBe(false); // rename consumed it
    expect(existsSync(stored.srcPath)).toBe(true);
    expect(stored.byteSize).toBe("video-bytes".length);
    // sha256 is deterministic over the content
    expect(stored.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("ensureEffectiveSrcPath — lazy re-extract after cache wipe", () => {
  test("bundle: re-extracts via readSourceFromBundle keyed by record.sha256", async () => {
    const { ensureEffectiveSrcPath } = await import("../source-store");
    const fakeBundleBytes = Buffer.from("source-png-bytes");
    mocks.readSourceFromBundle.mockResolvedValue(fakeBundleBytes);
    const cachePath = join(mocks.cacheRoot, "cap-1", "source.png");
    expect(existsSync(cachePath)).toBe(false);

    const returned = await ensureEffectiveSrcPath({
      id: "cap-1",
      legacy_src_path: null,
      bundle_path: "/fake/bundle.pwrsnap",
      sha256: "abc123",
      deleted_at: null
    });

    expect(returned).toBe(cachePath);
    expect(existsSync(cachePath)).toBe(true);
    expect(await readFile(cachePath)).toEqual(fakeBundleBytes);
    expect(mocks.readSourceFromBundle).toHaveBeenCalledWith("/fake/bundle.pwrsnap", "abc123");
  });

  test("a row hash the bundle lacks is healed to the hash the layers use, and re-read", async () => {
    // Pre-fix: the miss was thrown, so every AI re-run on a capture whose
    // row drifted from its bundle failed forever.
    const { ensureEffectiveSrcPath } = await import("../source-store");
    const bytes = Buffer.from("real-base-bytes");
    mocks.readSourceFromBundle.mockImplementation(async (_bundle: string, sha: string) => {
      if (sha === "healed") return bytes;
      throw new FakeBundleSourceMissingError("missing");
    });
    mocks.repairCaptureBaseSourceSha.mockReturnValue("healed");

    const returned = await ensureEffectiveSrcPath({
      id: "cap-drift",
      legacy_src_path: null,
      bundle_path: "/fake/bundle.pwrsnap",
      sha256: "drifted",
      deleted_at: null
    });

    expect(mocks.repairCaptureBaseSourceSha).toHaveBeenCalledWith("cap-drift");
    expect(mocks.readSourceFromBundle.mock.calls.map((call) => call[1])).toEqual(["drifted", "healed"]);
    expect(await readFile(returned)).toEqual(bytes);
  });

  test("a miss with nothing to heal to, or any other read error, still throws", async () => {
    const { ensureEffectiveSrcPath } = await import("../source-store");
    const record = {
      id: "cap-miss",
      legacy_src_path: null,
      bundle_path: "/fake/bundle.pwrsnap",
      sha256: "gone",
      deleted_at: null
    };
    mocks.readSourceFromBundle.mockRejectedValue(new FakeBundleSourceMissingError("missing"));
    await expect(ensureEffectiveSrcPath(record)).rejects.toBeInstanceOf(FakeBundleSourceMissingError);

    mocks.repairCaptureBaseSourceSha.mockClear();
    mocks.readSourceFromBundle.mockRejectedValue(new Error("zip is corrupt"));
    await expect(ensureEffectiveSrcPath(record)).rejects.toThrow("zip is corrupt");
    expect(mocks.repairCaptureBaseSourceSha).not.toHaveBeenCalled();
  });

  test("cache already present: no re-extract, no bundle read", async () => {
    const { ensureEffectiveSrcPath } = await import("../source-store");
    const cachePath = join(mocks.cacheRoot, "cap-warm", "source.png");
    await mkdir(join(mocks.cacheRoot, "cap-warm"), { recursive: true });
    await writeFile(cachePath, "existing-bytes");

    const returned = await ensureEffectiveSrcPath({
      id: "cap-warm",
      legacy_src_path: null,
      bundle_path: "/fake/bundle.pwrsnap",
      sha256: "abc123",
      deleted_at: null
    });

    expect(returned).toBe(cachePath);
    expect(await readFile(cachePath, "utf8")).toBe("existing-bytes");
    expect(mocks.readSourceFromBundle).not.toHaveBeenCalled();
  });

  test("soft-deleted record: returns trash path without bundle round-trip", async () => {
    const { ensureEffectiveSrcPath } = await import("../source-store");
    const legacyPath = join(mocks.capturesRoot, "deleted.png");

    const returned = await ensureEffectiveSrcPath({
      id: "deleted",
      legacy_src_path: legacyPath,
      bundle_path: "/fake/bundle.pwrsnap",
      deleted_at: "2026-05-18T00:00:00Z"
    });

    expect(returned).toBe(join(mocks.trashRoot, "deleted.png"));
    expect(mocks.readSourceFromBundle).not.toHaveBeenCalled();
  });

  test("legacy non-bundle record: returns legacy_src_path without bundle read", async () => {
    const { ensureEffectiveSrcPath } = await import("../source-store");
    const legacyPath = join(mocks.capturesRoot, "legacy.png");

    const returned = await ensureEffectiveSrcPath({
      id: "legacy",
      legacy_src_path: legacyPath,
      bundle_path: null,
      deleted_at: null
    });

    expect(returned).toBe(legacyPath);
    expect(mocks.readSourceFromBundle).not.toHaveBeenCalled();
  });

  test("bundle without sha256: throws rather than producing a bogus path", async () => {
    const { ensureEffectiveSrcPath } = await import("../source-store");

    await expect(
      ensureEffectiveSrcPath({
        id: "cap-broken",
        legacy_src_path: null,
        bundle_path: "/fake/bundle.pwrsnap",
        deleted_at: null
      })
    ).rejects.toThrow(/sha256 missing/);
    expect(mocks.readSourceFromBundle).not.toHaveBeenCalled();
  });
});

describe("ensureLayerSourcePath — per-layer raster source resolution", () => {
  const RECORD = {
    id: "cap_layers",
    legacy_src_path: null,
    bundle_path: "/fake/bundle.pwrsnap",
    sha256: "a".repeat(64), // the BASE source sha
    deleted_at: null
  } as const;
  const LAYER_SHA = "b".repeat(64); // a pasted raster — different sha

  test("resolves a non-base layer source via readSourceForCapture (pending/cache fallback) and caches it", async () => {
    // The fix for the "broken image box": a freshly pasted raster lives in
    // the pending store, NOT the bundle, so resolution must go through the
    // full fallback chain (readSourceForCapture), not bundle-only.
    const bytes = Buffer.from("pasted-png-bytes");
    mocks.readSourceForCapture.mockResolvedValue(bytes);
    const { ensureLayerSourcePath } = await import("../source-store");

    const path = await ensureLayerSourcePath(RECORD, LAYER_SHA);
    expect(path).toBe(join(mocks.cacheRoot, "cap_layers", "sources", `${LAYER_SHA}.png`));
    expect(mocks.readSourceForCapture).toHaveBeenCalledWith(
      "cap_layers",
      "/fake/bundle.pwrsnap",
      LAYER_SHA
    );
    expect(existsSync(path!)).toBe(true);
    expect((await readFile(path!)).equals(bytes)).toBe(true);
  });

  test("returns the cached file without re-reading on the second request", async () => {
    mocks.readSourceForCapture.mockResolvedValue(Buffer.from("x"));
    const { ensureLayerSourcePath } = await import("../source-store");
    await ensureLayerSourcePath(RECORD, LAYER_SHA);
    mocks.readSourceForCapture.mockClear();
    const second = await ensureLayerSourcePath(RECORD, LAYER_SHA);
    expect(second).not.toBeNull();
    expect(mocks.readSourceForCapture).not.toHaveBeenCalled();
  });

  test("returns null (→ 404) when the source isn't in bundle/pending/cache", async () => {
    mocks.readSourceForCapture.mockRejectedValue(new Error("missing everywhere"));
    const { ensureLayerSourcePath } = await import("../source-store");
    expect(await ensureLayerSourcePath(RECORD, LAYER_SHA)).toBeNull();
  });

  test("a legacy / non-bundle capture has no layer sources → null", async () => {
    const { ensureLayerSourcePath } = await import("../source-store");
    const legacy = { ...RECORD, bundle_path: null };
    expect(await ensureLayerSourcePath(legacy, LAYER_SHA)).toBeNull();
    expect(mocks.readSourceForCapture).not.toHaveBeenCalled();
  });
});
