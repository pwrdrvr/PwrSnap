// bundle-store — single owner of `.pwrsnap` ZIP bundles in
// ~/Documents/PwrSnap/. Mirrors the source-store invariant
// (source-store.ts:1-9): only this module writes the bundle directory;
// only this module (or its trash sweep) deletes from it. yazl is
// forbidden outside this module.
//
// ~/Documents/PwrSnap/ is UNTRUSTED INPUT. Anything from AirDrop,
// Mail, browser download, or a compromised peer's iCloud can land
// there. Every read path validates: filename allowlist (yauzl does
// NOT auto-validate — Zip-Slip is our problem), lstat + symlink
// rejection, zod schemas on manifest.json AND overlays.json before
// any extraction.
//
// Holds the security primitives, the atomic-rename helper, the
// yazl/yauzl pack/unpack integration, and the scheduleRepack debounce.
//
// Why bundles live in the user's Documents folder rather than userData:
// docs/architecture.md §"Storage: data, not pixels".

import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, rm, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { nanoid } from "nanoid";
import sharp from "sharp";
import yauzl from "yauzl";
import yazl from "yazl";

import {
  BundleDocumentV2,
  BundleManifestV2,
  BundleLayerNode as BundleLayerNodeSchema,
  type BundleLayerNode,
  type Overlay,
  cloneAffineTransform,
  validateBundleZipEntryNamesV2
} from "@pwrsnap/shared";

import type { CaptureRecord } from "@pwrsnap/shared";

import { writeFile } from "node:fs/promises";

import { buildCompositeThumbnailInProcess } from "../image/composite-thumbnail";
import {
  reportCapturesAccessFailure,
  reportCapturesAccessSuccess
} from "../storage/captures-access-health";
import {
  isCompositeThumbnailWorkerAvailable,
  runCompositeThumbnailWorker
} from "../workers/composite-thumbnail-worker-client";
import {
  getCaptureById,
  insertCapture,
  updateCaptureBundleAfterRepack
} from "./captures-repo";
import { getCacheSourcePath, getCapturesRoot, getTrashRoot } from "./paths";
import { sourceBufferHasAlpha } from "./source-alpha";
import { getCaptureEnrichment } from "./enrichment-repo";
import { getDb } from "./db";
import {
  canonicalPortableTagKeys,
  readPortableBundleCarrier,
  writePortableBundleCarrier
} from "./bundle-carrier-repo";
import {
  applyPortableBundleMetadata,
  emptyPortableBundleMetadata,
  type PortableBundleMetadata
} from "./portable-bundle-metadata";
import {
  deletePendingSourcesForCapture,
  PendingSourceMissingError,
  readPendingSourceForCapture
} from "./pending-source-store";
import { getMainLogger } from "../log";
import { buildCaptureBundleFilenameStem, bundleStemFromPath } from "./bundle-filename";
import { readBundleFilenameTimestampZone } from "./bundle-filename-settings";
import { moveFileWithExdevFallback } from "./cross-device-move";
import { TRASH_RETENTION_DAYS } from "./trash-retention";

import type { CursorLayerPlacement } from "../capture/cursor-sample";

const log = getMainLogger("pwrsnap:bundle-store");

export class BundleSourceMissingError extends Error {
  constructor() {
    super("bundle-store: v2 bundle does not contain the requested source entry");
    this.name = "BundleSourceMissingError";
  }
}

/**
 * Refuse to read or extract a bundle file whose on-disk shape would
 * let an attacker redirect us off-path: a symlink (could point
 * anywhere we have TCC for), a directory (someone built a fake
 * `.pwrsnap/` package directory), or a missing file (race during a
 * doctor walk). Throws — callers catch and quarantine or skip.
 *
 * Distinct from the ZIP entry allowlist (`validateBundleZipEntryNamesV2`):
 * this gate runs against the bundle file ITSELF before yauzl ever
 * opens it.
 */
export async function assertSafeBundleFile(filePath: string): Promise<void> {
  const stat = await lstat(filePath);
  if (stat.isSymbolicLink()) {
    throw new Error(`bundle-store: refusing to follow symlink at ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`bundle-store: ${filePath} is not a regular file (got ${stat.isDirectory() ? "directory" : "other"})`);
  }
}

/**
 * The manifest's copy of a capture's duplicate lineage. Keys are omitted,
 * not written as null, when the capture has no family, so every bundle
 * outside a family keeps the manifest it always had.
 */
export function manifestLineage(
  record: Pick<CaptureRecord, "family_id" | "duplicated_from">
): Pick<BundleManifestV2, "family_id" | "duplicated_from"> {
  return {
    ...(record.family_id != null ? { family_id: record.family_id } : {}),
    ...(record.duplicated_from != null ? { duplicated_from: record.duplicated_from } : {})
  };
}

/**
 * The manifest's copy of a capture's Library group / set membership
 * (`captures.set_id` / `captures.set_index`, migration 0040). Omitted when
 * standalone so non-grouped captures keep their existing manifest shape.
 */
export function manifestSet(
  record: Pick<CaptureRecord, "set_id" | "set_index">
): Pick<BundleManifestV2, "set_id" | "set_index"> {
  return {
    ...(record.set_id != null ? { set_id: record.set_id } : {}),
    ...(record.set_id != null && record.set_index != null ? { set_index: record.set_index } : {})
  };
}

/**
 * Atomically write a bundle (or any byte buffer) to `destPath`. The
 * temp file lives in the SAME directory as the destination — never
 * `os.tmpdir()` — so APFS rename is single-volume and atomic. fsync
 * the file body before rename, fsync the containing directory after.
 * Crash semantics: a reader sees either the old file (or no file) or
 * the new file, never partial bytes; a power loss between rename and
 * directory fsync can lose the rename, but the dir-fsync closes that
 * window.
 *
 * 0o600 on the temp file: no world-readable window during the brief
 * span between create and rename. APFS preserves the source mode
 * through rename, so the final file is also 0o600. Multi-user Macs
 * (rare, but they exist — shared family Macs, kiosks) get the same
 * isolation users expect from their Documents folder.
 *
 * Three rules baked in:
 *   1. Temp file in destination directory (no EXDEV fallback to
 *      copy+unlink — that breaks atomicity from a power-loss POV).
 *   2. fsync the file body before rename.
 *   3. fsync the containing directory after rename.
 *
 * The three steps are ordered for iCloud/Files-on-Demand safety — a
 * bundle must never be observable half-written by the sync daemon.
 *
 * `durable: false` drops both fsyncs (rules 2 and 3) and keeps the
 * temp-file + rename, so a reader still never sees partial bytes; only
 * the power-loss guarantee goes. On macOS libuv makes each fsync an
 * F_FULLFSYNC, about 4 ms apiece, which dominated the dev seeder's cost
 * per synthetic row. The E2E seeder (`e2e-capture-seed.ts`) passes it
 * too. Nothing that writes user data does.
 */
export async function atomicWriteBundle(
  destPath: string,
  contents: Buffer,
  options: { durable?: boolean } = {}
): Promise<void> {
  const durable = options.durable ?? true;
  const dir = dirname(destPath);
  await mkdir(dir, { recursive: true });

  // Hidden temp name (`.<base>.tmp-<pid>-<ts>`) — Finder hides
  // dotfiles, so a crash mid-write doesn't litter the user's
  // Documents view with a visible temp file. nanoid-style
  // suffix gives uniqueness across concurrent writes within the
  // same dir and the same millisecond.
  const base = destPath.slice(dir.length + 1);
  const tmp = join(dir, `.${base}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);

  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(tmp, "w", 0o600);
    await fh.writeFile(contents);
    if (durable) await fh.sync();
    await fh.close();
    fh = null;

    await rename(tmp, destPath);
  } catch (err) {
    if (fh !== null) {
      try {
        await fh.close();
      } catch {
        // best-effort
      }
    }
    try {
      await unlink(tmp);
    } catch {
      // best-effort cleanup of the temp file
    }
    throw err;
  }

  if (!durable) return;

  // fsync the containing directory so the rename itself is durable
  // across a power loss. On Linux this is required; on macOS it's
  // belt-and-suspenders against APFS quirks. Best-effort — if open()
  // or sync() on a directory isn't supported, continue rather than
  // failing the whole write. Close even when sync() rejects (Windows).
  try {
    const dirfd = await open(dir, "r");
    try {
      await dirfd.sync();
    } finally {
      await dirfd.close();
    }
  } catch {
    // Some filesystems / platforms don't support fsync on dirfds.
    // The single-volume rename above is still atomic at the
    // filesystem-state level; we lose only the post-crash durability
    // guarantee, not consistency.
  }
}

// ---------------------------------------------------------------------------
// yazl/yauzl pack + unpack surface.
// ---------------------------------------------------------------------------

// The sharp pipeline + size/quality constants live in the
// dependency-thin `../image/composite-thumbnail` module so the
// worker_thread can import them without dragging in `electron`/`db`.
// Re-exported here because existing callers (and tests) import
// `COMPOSITE_THUMBNAIL_MAX_DIM_PX` from bundle-store.
export { COMPOSITE_THUMBNAIL_MAX_DIM_PX } from "../image/composite-thumbnail";

/**
 * Generate a JPEG thumbnail of the composite for the in-bundle
 * `composite_thumbnail.jpg` entry. Always returns a Buffer — never
 * null.
 *
 * Runs the sharp decode/resize/encode on a shared, reused worker thread
 * when the compiled worker bundle is available (packaged + dev builds),
 * keeping libvips off the Chromium main thread — this is what the boot-
 * time v1→v2 sweep relies on to avoid a native abort while windows are
 * coming up. The worker is spawned once and reused across the batch (one
 * libvips init, not one per capture). Under vitest (no worker bundle
 * built) it falls back to the in-process pipeline, so unit tests need no
 * worker setup. A worker-level failure (e.g. a malformed source that
 * aborts libvips) rejects rather than falling back — that fails the one
 * capture and respawns a clean worker for the rest, instead of re-
 * running the poison image on the main thread.
 *
 * Why a thumbnail at all: the Finder Thumbnail Extension's fallback
 * chain ends in `composite_thumbnail.jpg → composite.png → source.png →
 * throw`. For v2 bundles the v1 `source.png` is absent (sources live at
 * `sources/<sha256>.png`, invisible to the Swift extension) and PR #90
 * stopped writing `composite.png`, so any v2 capture without a
 * thumbnail shows no Finder/Quick Look icon. (The Electron Library
 * reconstructs from sources/* fine, so the gap was Finder/Spacebar-
 * only — easy to miss in dev, very visible in real use.)
 */
export async function buildCompositeThumbnail(
  compositePng: Buffer
): Promise<Buffer> {
  if (isCompositeThumbnailWorkerAvailable()) {
    return await runCompositeThumbnailWorker(compositePng);
  }
  return await buildCompositeThumbnailInProcess(compositePng);
}

// ---------------------------------------------------------------------------
// v2 pack surface.
// ---------------------------------------------------------------------------

export type PackBundleV2Args = {
  manifest: BundleManifestV2;
  document: BundleDocumentV2;
  /** Bounded portable_* fields extracted at the verified import boundary. */
  portableMetadata?: PortableBundleMetadata;
  /**
   * Map sha256 → bytes. Content-addressable; the writer stores each
   * entry at `sources/<sha>.png` and the reader verifies sha256 on
   * extract.
   */
  sources: Map<string, Buffer>;
  /**
   * Map nanoid → bytes. Used by rasterized effects (effect→raster
   * "freeze") and future raster masks / brush strokes.
   */
  layerBytes: Map<string, Buffer>;
  /**
   * Low-resolution composite thumbnail. Generated via
   * `buildCompositeThumbnail`, which now always returns a Buffer
   * (the previous "skip for small captures" optimization broke
   * Finder + Quick Look for v2 bundles — see the function comment).
   * Optional in the type signature only for legacy migration paths
   * that don't have composite bytes available.
   */
  thumbnailJpg?: Buffer | null;
};

/**
 * Pack a v2 `.pwrsnap` bundle into an in-memory Buffer. Pure function;
 * caller wraps with `atomicWriteBundle` to land on disk crash-safely.
 *
 * Layout written:
 *   manifest.json              — DEFLATE; BundleManifestV2 zod-parsed
 *   document.json              — DEFLATE; BundleDocumentV2 zod-parsed
 *   sources/<sha>.png          — STORE; one entry per unique source sha
 *   layers/<id>.png            — STORE; one entry per raster layer file
 *   composite_thumbnail.jpg    — STORE; written for every capture
 *                                (the Swift Thumbnail / Preview
 *                                extensions can't reconstruct from
 *                                sources/, so the thumbnail is the
 *                                only way they show a v2 bundle's
 *                                content). Optional in the API
 *                                surface for legacy migration paths
 *                                that don't have the composite bytes.
 *
 * yazl validates filenames at write time (`..`, leading `/`, etc.
 * rejected). Source sha entries use `${sha}.png` form which passes
 * the v2 path validator on read.
 *
 * Legacy `composite.png` (full-resolution baked composite) is NOT
 * written — same rationale as v1: the renderer reconstructs the
 * composite from the layer tree via composeV2() at every read, and the
 * Thumbnail Extension reads `composite_thumbnail.jpg` for previews.
 */
export async function packBundleV2(args: PackBundleV2Args): Promise<Buffer> {
  const validatedManifest = BundleManifestV2.parse(args.manifest);
  const validatedDocument = BundleDocumentV2.parse(args.document);
  const portable = applyPortableBundleMetadata(
    validatedManifest,
    validatedDocument,
    args.portableMetadata ?? emptyPortableBundleMetadata()
  );

  const manifestBuf = Buffer.from(JSON.stringify(portable.manifestJson));
  const documentBuf = Buffer.from(JSON.stringify(portable.documentJson));

  return new Promise<Buffer>((resolve, reject) => {
    const zip = new yazl.ZipFile();
    zip.addBuffer(manifestBuf, "manifest.json");
    zip.addBuffer(documentBuf, "document.json");
    for (const [sha, bytes] of args.sources) {
      zip.addBuffer(bytes, `sources/${sha}.png`, { compress: false });
    }
    for (const [id, bytes] of args.layerBytes) {
      zip.addBuffer(bytes, `layers/${id}.png`, { compress: false });
    }
    if (args.thumbnailJpg !== null && args.thumbnailJpg !== undefined) {
      zip.addBuffer(args.thumbnailJpg, "composite_thumbnail.jpg", {
        compress: false
      });
    }

    const chunks: Buffer[] = [];
    zip.outputStream.on("data", (chunk: Buffer) => chunks.push(chunk));
    zip.outputStream.on("end", () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on("error", reject);

    zip.end();
  });
}

/**
 * Open a bundle for read, walk the central directory, validate every
 * entry against the allowlist, and hand the caller a `(zipFile,
 * entries)` pair. The caller is responsible for closing the zipFile
 * when done — typically via `closeBundle(zipFile)` in a finally block.
 *
 * This is the chokepoint for the trust-boundary check: every bundle
 * read in the codebase flows through this helper. Zip-Slip / shadow-
 * entry / extra-entry / missing-entry attacks all fail here, before
 * any byte is extracted.
 */
/**
 * Internal handle for an opened, validated v2 bundle. Most callers
 * consume the higher-level `readBundleView` adapter instead. v2 is the
 * only bundle format — a v1 bundle on disk fails to parse here.
 */
type BundleReadHandle = {
  version: 2;
  manifest: BundleManifestV2;
  entries: Map<string, yauzl.Entry>;
  zipFile: yauzl.ZipFile;
};

async function openAndValidateBundle(bundlePath: string): Promise<BundleReadHandle> {
  // Every bundle read in the codebase flows through here, which makes
  // it the accounting chokepoint for captures-access health: a macOS
  // TCC denial (EPERM on a file we own) gets reported so the Library
  // banner + log surface it instead of each caller failing silently;
  // a later success on the same path clears it. Non-permission errors
  // pass through untouched.
  try {
    const handle = await openAndValidateBundleUnchecked(bundlePath);
    reportCapturesAccessSuccess(bundlePath);
    return handle;
  } catch (cause) {
    reportCapturesAccessFailure(bundlePath, cause);
    throw cause;
  }
}

async function openAndValidateBundleUnchecked(bundlePath: string): Promise<BundleReadHandle> {
  await assertSafeBundleFile(bundlePath);

  return new Promise<BundleReadHandle>((resolve, reject) => {
    // autoClose: false because we need the file open AFTER walking
    // the central directory — extract calls happen post-'end'.
    yauzl.open(bundlePath, { lazyEntries: true, autoClose: false }, (err, zipFile) => {
      if (err !== null) return reject(err);
      if (zipFile === undefined) {
        return reject(new Error("bundle-store: yauzl.open returned no zipFile"));
      }

      // Stage 1: walk the central directory and collect ALL entry
      // names. No allowlist filter yet — that comes after we read
      // manifest.json to learn the bundle's format version.
      const allNames: string[] = [];
      const entriesByName = new Map<string, yauzl.Entry>();
      const duplicateNames: string[] = [];

      zipFile.on("entry", (entry: yauzl.Entry) => {
        allNames.push(entry.fileName);
        if (entriesByName.has(entry.fileName)) {
          duplicateNames.push(entry.fileName);
        } else {
          entriesByName.set(entry.fileName, entry);
        }
        zipFile.readEntry();
      });

      zipFile.on("end", () => {
        // manifest.json is the one universal entry. Read it FIRST to
        // learn the format version. If it's missing or duplicated, fail
        // closed.
        const manifestEntry = entriesByName.get("manifest.json");
        const manifestDup = duplicateNames.includes("manifest.json");
        if (manifestEntry === undefined || manifestDup) {
          zipFile.close();
          return reject(
            new Error(`bundle-store: bundle ${bundlePath} failed central-directory validation`)
          );
        }

        // Decompress the manifest entry — cheap, single DEFLATE block.
        readEntryToBuffer(zipFile, manifestEntry).then(
          (manifestBuf) => {
            let parsedManifest: unknown;
            try {
              parsedManifest = JSON.parse(manifestBuf.toString("utf8"));
            } catch {
              zipFile.close();
              return reject(
                new Error(
                  `bundle-store: bundle ${bundlePath} manifest is not valid JSON`
                )
              );
            }

            // Read just the format version (without zod-parsing the
            // full manifest yet — we do that below so the zod errors
            // are version-appropriate). v2 is the only supported
            // format; v1 bundles fall through to the "unknown version"
            // reject below.
            const formatVersion =
              parsedManifest !== null &&
              typeof parsedManifest === "object" &&
              "bundle_format_version" in parsedManifest
                ? (parsedManifest as { bundle_format_version: unknown }).bundle_format_version
                : undefined;

            if (formatVersion === 2) {
              const v2Validation = validateBundleZipEntryNamesV2(allNames);
              if (!v2Validation.ok) {
                zipFile.close();
                return reject(
                  new Error(
                    `bundle-store: bundle ${bundlePath} failed v2 central-directory validation`
                  )
                );
              }
              let manifest: BundleManifestV2;
              try {
                manifest = BundleManifestV2.parse(parsedManifest);
              } catch {
                zipFile.close();
                return reject(
                  new Error(
                    `bundle-store: bundle ${bundlePath} v2 manifest failed schema validation`
                  )
                );
              }
              return resolve({
                version: 2,
                manifest,
                entries: entriesByName,
                zipFile
              });
            }

            zipFile.close();
            reject(
              new Error(
                `bundle-store: bundle ${bundlePath} has unknown bundle_format_version`
              )
            );
          },
          (readErr) => {
            zipFile.close();
            reject(readErr);
          }
        );
      });

      zipFile.on("error", (zerr: Error) => {
        zipFile.close();
        reject(zerr);
      });

      zipFile.readEntry();
    });
  });
}

function readEntryToBuffer(zipFile: yauzl.ZipFile, entry: yauzl.Entry): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    zipFile.openReadStream(entry, (err, stream) => {
      if (err !== null) return reject(err);
      if (stream === undefined) {
        return reject(new Error("bundle-store: yauzl.openReadStream returned no stream"));
      }
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () => resolve(Buffer.concat(chunks)));
      stream.on("error", reject);
    });
  });
}

/**
 * Public adapter that hides the version discriminant from most callers.
 * Used by the library, doctor reconcile, capture-handlers — anything
 * that needs the canvas dims + capture_id + paired filename without
 * caring whether the bundle is v1 or v2.
 *
 * Only `composeV2` vs `compose` (separate compositors) and the future
 * v1→v2 migration touch the version-discriminated read handles
 * directly.
 */
export type BundleView = {
  version: 1 | 2;
  capture_id: string;
  canvas: { width_px: number; height_px: number };
  paired_png_filename: string;
  bundle_modified_at: string;
};

export async function readBundleView(bundlePath: string): Promise<BundleView> {
  const handle = await openAndValidateBundle(bundlePath);
  try {
    return {
      version: 2,
      capture_id: handle.manifest.capture_id,
      canvas: handle.manifest.canvas_dimensions,
      paired_png_filename: handle.manifest.paired_png_filename,
      bundle_modified_at: handle.manifest.bundle_modified_at
    };
  } finally {
    handle.zipFile.close();
  }
}

/**
 * Read and zod-parse the bundle's `manifest.json`. v2 is the only
 * supported format — a v1 file fails to parse in `openAndValidateBundle`.
 * Most callers should use `readBundleView` instead.
 */
export async function readBundleManifest(
  bundlePath: string
): Promise<BundleManifestV2> {
  const handle = await openAndValidateBundle(bundlePath);
  try {
    return handle.manifest;
  } finally {
    handle.zipFile.close();
  }
}

/**
 * Read and zod-parse the bundle's `document.json`.
 */
export async function readBundleDocument(bundlePath: string): Promise<BundleDocumentV2> {
  const handle = await openAndValidateBundle(bundlePath);
  try {
    const documentEntry = handle.entries.get("document.json");
    if (documentEntry === undefined) {
      throw new Error("bundle-store: validated v2 bundle missing document.json (impossible)");
    }
    const buf = await readEntryToBuffer(handle.zipFile, documentEntry);
    const json = JSON.parse(buf.toString("utf8"));
    return BundleDocumentV2.parse(json);
  } finally {
    handle.zipFile.close();
  }
}

/**
 * Extract `sources/<sha>.png` from a v2 bundle with content-integrity
 * verification. Recomputes sha256(zipEntryBytes) and rejects on
 * mismatch with the filename's claimed sha. Without this check, an
 * attacker who ships a v2 bundle (AirDrop, peer iCloud) can put
 * attacker-controlled bytes at `sources/<known-good-sha>.png`,
 * poisoning the dedup invariant and the effect cache.
 *
 * Errors are sanitized — attacker-controlled identifiers (the claimed
 * sha) and bytes never appear in error messages that flow to the
 * renderer via Result.error.cause.
 */
export async function readSourceFromBundle(
  bundlePath: string,
  sha: string
): Promise<Buffer> {
  const handle = await openAndValidateBundle(bundlePath);
  try {
    const entry = handle.entries.get(`sources/${sha}.png`);
    if (entry === undefined) {
      // Generic message — does not echo the requested sha, which is
      // attacker-controllable when the bundle came from outside.
      throw new BundleSourceMissingError();
    }
    const bytes = await readEntryToBuffer(handle.zipFile, entry);
    const computed = createHash("sha256").update(bytes).digest("hex");
    if (computed !== sha) {
      // Sanitized: log the bundle path (local, known) but NOT the
      // claimed sha (attacker-controlled) and NOT the byte content.
      log.warn("bundle-store: source content-integrity mismatch", { bundlePath });
      throw new Error(
        `bundle-store: source content-hash mismatch in ${bundlePath}`
      );
    }
    return bytes;
  } finally {
    handle.zipFile.close();
  }
}

/**
 * Read a raster source for a live capture. The bundle is the durable
 * source of truth, but newly pasted/dropped raster layers are written
 * to pending-sources first and only folded into the bundle by the
 * debounced repack. Renderers must be able to consume that pending
 * source during the debounce window, and repack must be able to read
 * it so the bundle can become durable.
 */
export async function readSourceForCapture(
  captureId: string,
  bundlePath: string,
  sha: string
): Promise<Buffer> {
  try {
    return await readSourceFromBundle(bundlePath, sha);
  } catch (cause) {
    if (!(cause instanceof BundleSourceMissingError)) {
      throw cause;
    }
  }

  try {
    return await readPendingSourceForCapture(captureId, sha);
  } catch (cause) {
    if (!(cause instanceof PendingSourceMissingError)) {
      throw cause;
    }
  }

  const cacheSourcePath = getCacheSourcePath(captureId).replace(/source\.png$/, `${sha}.png`);
  const bytes = await readFile(cacheSourcePath);
  const computed = createHash("sha256").update(bytes).digest("hex");
  if (computed !== sha) {
    log.warn("bundle-store: cached source content-integrity mismatch", { captureId });
    throw new Error("bundle-store: cached source content-hash mismatch");
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Capture-flow orchestrator — the single seam capture-handlers uses to
// turn a freshly-captured PNG temp file into a bundle pair + DB row.
// ---------------------------------------------------------------------------

export type PersistCaptureFromTempArgs = {
  tempPath: string;
  sourceApp: { bundleId: string | null; appName: string | null } | null;
  /** Exact selected-window title; omitted/null for every non-window capture. */
  sourceWindowTitle?: string | null | undefined;
  /** Optional stable id for controlled imports and deterministic E2E fixtures. */
  captureId?: string | undefined;
  /** Optional capture timestamp for controlled imports and deterministic E2E fixtures. */
  capturedAt?: string | undefined;
  /** Defaults to `getCapturesRoot()` (`~/Documents/PwrSnap/`). */
  outputDir?: string;
  /**
   * Defaults to true. False skips the bundle write's fsyncs (see
   * {@link atomicWriteBundle}). Only the dev seeder's `capture:ingest`
   * passes false: its rows are synthetic, regenerated from a fixed plan,
   * and wiped on every run. Never pass it for a capture a user made.
   */
  durable?: boolean | undefined;
  /**
   * Captured-display DPR. Capture callers pass the selected display's
   * scale explicitly. Unknown/imported density defaults to 1 because
   * inventing Retina/High-DPI detail produces false export labels.
   * Surfaces in `CaptureRecord.device_pixel_ratio` for thumbnail /
   * preset-rendering math.
   */
  devicePixelRatio?: number | undefined;
  /**
   * Cursor sprite sampled at capture-trigger time (cursor-capture plan,
   * Phase 3). When present, the sprite is embedded as a second bundle
   * source and a deletable "Cursor" raster layer is placed above the
   * base Source at (xPx, yPx) canvas pixels, drawn at drawWidth/HeightPx
   * (the transform scale maps the sprite's natural raster to that box —
   * Retina/XL-cursor sprites exceed their point size). Undefined = no
   * cursor layer (setting off, sampling failed, cursor outside region).
   */
  cursorLayer?: CursorLayerPlacement | undefined;
  /**
   * Duplicate lineage for a base-image copy (`capture:duplicate` with
   * `withEdits: false`). Written to the row AND the manifest up front so
   * the new bundle never needs a repack just to learn its family.
   */
  lineage?: { familyId: string; duplicatedFrom: string } | undefined;
  /**
   * Capture set / Library group membership (`set_id` + 0-based `set_index`).
   * Written to the row and bundle manifest up front so a rebuilt index
   * preserves groups without a repack pass.
   */
  set?: { setId: string; setIndex: number } | undefined;
  /**
   * Ordinary user annotations the capture starts with, stacked above the
   * source (and the cursor layer) in order. Burst capture uses this for the
   * capture-time label on each kept frame: an annotation, not pixels, so the
   * user can move or delete it like any label they drew. Each node is
   * schema-checked here; a shape that does not parse fails the capture
   * rather than writing a bundle no reader could open.
   */
  annotations?: ReadonlyArray<{ name: string; shape: Overlay }> | undefined;
};

export type PersistCaptureFromTempResult = {
  record: CaptureRecord;
};

// ---------------------------------------------------------------------------
// Re-pack debounce — replaces the bundle when the layer tree changes.
// ---------------------------------------------------------------------------

// Pending timers keyed by capture id. Setting a new timer for the
// same capture clears the previous — debounce by latest edit, not
// by edit count.
const repackTimers = new Map<string, NodeJS.Timeout>();

// In-flight repack promises so concurrent doctor walks (Phase 2)
// can cooperate instead of racing on the same capture's bundle file.
const repackInFlight = new Map<string, Promise<void>>();

// Per-capture bundle-file operation queue. Repacking rewrites the
// bundle at its current path, while filename maintenance moves that
// same file and updates captures.bundle_path. They must not overlap.
const bundleFileOperations = new Map<string, Promise<void>>();

export async function runExclusiveBundleFileOperation<T>(
  captureId: string,
  operation: () => Promise<T>
): Promise<T> {
  const previous = bundleFileOperations.get(captureId);
  const current = (async (): Promise<T> => {
    if (previous !== undefined) {
      await previous.catch(() => undefined);
    }
    return operation();
  })();
  const currentDone = current.then(
    () => undefined,
    () => undefined
  );
  bundleFileOperations.set(captureId, currentDone);
  try {
    return await current;
  } finally {
    if (bundleFileOperations.get(captureId) === currentDone) {
      bundleFileOperations.delete(captureId);
    }
  }
}

/**
 * Debounced re-pack request. Called after every edit (layer upsert /
 * delete) — the existing `captures.edits_version` bump is the
 * convergence trigger. Multiple rapid edits coalesce into one re-pack
 * run.
 *
 * Debounce window is 5s (the v2 bundle is larger, ~1.5-3s pack cost
 * for the tree-walking compositor, hence the longer pause to
 * coalesce). When the bundle lives under iCloud Drive
 * (`~/Library/Mobile Documents`), defer to 30s idle so a 100MB bundle
 * re-uploads on natural pauses rather than every keystroke.
 *
 * The DB stays the live read path during the debounce window. A
 * crash during the window reruns the pack on next boot via the
 * `edits_version > bundle_edits_version` check the doctor applies.
 */
export function scheduleRepack(captureId: string): void {
  const existing = repackTimers.get(captureId);
  if (existing !== undefined) clearTimeout(existing);

  const delay = computeRepackDelayMs(captureId);

  const timer = setTimeout(() => {
    repackTimers.delete(captureId);
    let record: ReturnType<typeof getCaptureById>;
    try {
      record = getCaptureById(captureId);
    } catch {
      // DB already closed — the debounce window outlived the process's
      // teardown (quit-time in production, suite teardown under
      // vitest, where the uncaught throw fails the whole run as an
      // unhandled error even with every test green). Dropping the
      // re-pack is safe: `edits_version > bundle_edits_version` reruns
      // it on next boot, the same crash-recovery path the debounce
      // window already relies on.
      return;
    }
    if (record === null) return;
    // Only image captures own v2 layer-tree bundles. Metadata handlers also
    // accept video captures, whose vestigial bundle_format_version=1 must
    // never route into this repacker.
    if (
      record.kind !== "image" ||
      record.bundle_format_version !== 2 ||
      record.bundle_path === null ||
      record.deleted_at !== null
    ) {
      return;
    }
    void runRepackV2(captureId).catch((err: unknown) => {
      log.error("bundle-store: repack failed", {
        captureId,
        message: err instanceof Error ? err.message : String(err)
      });
    });
  }, delay);
  repackTimers.set(captureId, timer);
}

/**
 * Cancel every pending debounced re-pack. Call at app teardown BEFORE
 * `closeDatabase()` — a repack timer that fires after the DB closes
 * throws from `getCaptureById` as an uncaught exception. The pending
 * work is not lost; the next boot's `edits_version >
 * bundle_edits_version` check re-packs anything the cancel dropped.
 */
export function cancelScheduledRepacks(): void {
  for (const timer of repackTimers.values()) {
    clearTimeout(timer);
  }
  repackTimers.clear();
}

const REPACK_DEBOUNCE_MS_V2 = 5_000;
const REPACK_DEBOUNCE_MS_ICLOUD = 30_000;

function computeRepackDelayMs(captureId: string): number {
  const record = getCaptureById(captureId);
  if (record === null) return REPACK_DEBOUNCE_MS_V2;
  // iCloud-aware: a bundle sitting under ~/Library/Mobile Documents/
  // (Apple's iCloud Drive backing dir) triggers a full re-upload on
  // every re-pack. Defer to 30s idle so drawing 10 arrows in
  // succession doesn't saturate uplink with 10 separate uploads.
  if (record.bundle_path !== null && record.bundle_path.includes("/Mobile Documents/")) {
    return REPACK_DEBOUNCE_MS_ICLOUD;
  }
  return REPACK_DEBOUNCE_MS_V2;
}

/**
 * Wait for any in-flight repack on a capture to complete. Used by
 * the Phase 2 doctor reconcile pass so its central-directory walk
 * doesn't race a bundle rewrite on the same capture.
 */
export async function awaitInFlightRepack(captureId: string): Promise<void> {
  const promise = repackInFlight.get(captureId);
  if (promise !== undefined) {
    await promise;
  }
  const bundleOperation = bundleFileOperations.get(captureId);
  if (bundleOperation !== undefined) {
    await bundleOperation;
  }
}

function basename(p: string): string {
  const idx = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return idx >= 0 ? p.slice(idx + 1) : p;
}

function uniqueBundleFilenameStem(outputDir: string, preferredStem: string): string {
  for (let index = 0; index < 100; index += 1) {
    const stem = index === 0 ? preferredStem : `${preferredStem}-${index + 1}`;
    if (!existsSync(join(outputDir, `${stem}.pwrsnap`))) return stem;
  }
  throw new Error(`bundle-store: no available filename for ${preferredStem}`);
}

// ---------------------------------------------------------------------------
// v2 capture-flow orchestrator.
// ---------------------------------------------------------------------------

/**
 * Read a screencapture-CLI temp file, pack a v2 `.pwrsnap` bundle.
 * Inserts the capture row at `bundle_format_version = 2` and seeds
 * the `layers` table with a root group + a raster layer pointing at
 * the single source.
 *
 * Identical pixels produce TWO captures — pasting the same image
 * five times to edit each differently is a valid workflow.
 *
 * Initial v2 document has the canvas == source dimensions and one
 * raster at identity transform — visually indistinguishable from the
 * v1 path, but the bundle/document/DB tree is the v2 shape. The
 * editor can then add overlay / vector / effect layers on top.
 */
/**
 * Composite the sampled cursor sprite onto a copy of the source PNG for
 * the initial in-bundle thumbnail (Finder/QuickLook). Mirrors how the
 * compositor will draw the cursor layer: sprite resized to its draw box
 * (transform scale), placed at (xPx, yPx), clipped at the canvas edges
 * (sharp.composite refuses negative offsets, so edge overhang is
 * pre-cropped here). Exported for tests.
 */
export async function compositeCursorForThumbnail(
  sourcePng: Buffer,
  canvasWidthPx: number,
  canvasHeightPx: number,
  cursor: CursorLayerPlacement
): Promise<Buffer> {
  const drawW = Math.max(1, Math.round(cursor.drawWidthPx));
  const drawH = Math.max(1, Math.round(cursor.drawHeightPx));
  const x = Math.round(cursor.xPx);
  const y = Math.round(cursor.yPx);
  // Visible window of the draw box inside the canvas.
  const visLeft = Math.max(0, -x);
  const visTop = Math.max(0, -y);
  const visRight = Math.min(drawW, canvasWidthPx - x);
  const visBottom = Math.min(drawH, canvasHeightPx - y);
  const visW = visRight - visLeft;
  const visH = visBottom - visTop;
  if (visW <= 0 || visH <= 0) return sourcePng;

  let overlay = sharp(cursor.pngBytes).resize(drawW, drawH, { fit: "fill" });
  if (visW !== drawW || visH !== drawH) {
    overlay = sharp(await overlay.png().toBuffer()).extract({
      left: visLeft,
      top: visTop,
      width: visW,
      height: visH
    });
  }
  return sharp(sourcePng)
    .composite([
      {
        input: await overlay.png().toBuffer(),
        left: Math.max(0, x),
        top: Math.max(0, y)
      }
    ])
    .png()
    .toBuffer();
}

/**
 * The manifest and layer tree every new v2 capture starts with: canvas
 * == source dimensions, a root group, and one raster at identity
 * pointing at the single embedded source. `persistCaptureFromTempV2`
 * builds on this (adding an optional cursor layer); the E2E seeder
 * (`e2e-capture-seed.ts`) uses it as-is, so a seeded capture has the
 * same shape a real one does.
 */
export function buildInitialV2Tree(args: {
  captureId: string;
  createdAt: string;
  sha256: string;
  widthPx: number;
  heightPx: number;
  pairedPngFilename: string;
  lineage?: { familyId: string; duplicatedFrom: string } | undefined;
  set?: { setId: string; setIndex: number } | undefined;
}): { manifest: BundleManifestV2; rootGroupId: string; layers: BundleLayerNode[] } {
  const now = args.createdAt;
  const rootGroupId = nanoid(16);
  const rasterLayerId = nanoid(16);

  const manifest: BundleManifestV2 = {
    bundle_format_version: 2,
    capture_id: args.captureId,
    canvas_dimensions: { width_px: args.widthPx, height_px: args.heightPx },
    paired_png_filename: args.pairedPngFilename,
    created_at: now,
    bundle_modified_at: now,
    ...(args.lineage === undefined
      ? {}
      : manifestLineage({
          family_id: args.lineage.familyId,
          duplicated_from: args.lineage.duplicatedFrom
        })),
    ...(args.set === undefined
      ? {}
      : manifestSet({
          set_id: args.set.setId,
          set_index: args.set.setIndex
        }))
  };

  const layers: BundleLayerNode[] = [
    {
      id: rootGroupId,
      parent_id: null,
      kind: "group" as const,
      collapsed: false,
      name: "Root",
      visible: true,
      locked: false,
      opacity: 1,
      blend_mode: "normal" as const,
      transform: [1, 0, 0, 1, 0, 0] as [number, number, number, number, number, number],
      z_index: 0,
      source: "user" as const,
      ai_run_id: null,
      applied_at: now,
      rejected_at: null,
      superseded_by: null,
      created_at: now
    },
    {
      id: rasterLayerId,
      parent_id: rootGroupId,
      kind: "raster" as const,
      source_ref: { kind: "embedded" as const, sha256: args.sha256 },
      natural_width_px: args.widthPx,
      natural_height_px: args.heightPx,
      name: "Source",
      visible: true,
      locked: false,
      opacity: 1,
      blend_mode: "normal" as const,
      transform: [1, 0, 0, 1, 0, 0] as [number, number, number, number, number, number],
      // Home transform, set for uniformity. Identity at creation (the base
      // fills the frame 1:1); the base never shows a Reset control, so this
      // is only ever carried, never applied. Separate literal — not aliased.
      original_transform: [1, 0, 0, 1, 0, 0] as [number, number, number, number, number, number],
      z_index: 0,
      source: "user" as const,
      ai_run_id: null,
      applied_at: now,
      rejected_at: null,
      superseded_by: null,
      created_at: now
    }
  ];

  return { manifest, rootGroupId, layers };
}

export async function persistCaptureFromTempV2(
  args: PersistCaptureFromTempArgs,
  // Capture handlers supply the root lock + Documents-denial retry here.
  // Preparation runs first; only the durable commit owns the selected root.
  withOutputDir?: (
    operation: (outputDir: string) => Promise<PersistCaptureFromTempResult>
  ) => Promise<PersistCaptureFromTempResult>
): Promise<PersistCaptureFromTempResult> {
  // Lazy-import to avoid cycle: layers-repo → captures-repo →
  // bundle-store. layers-repo only used by the v2 orchestrator.
  const { insertLayerTreeForCapture } = await import("./layers-repo");

  const buf = await readFile(args.tempPath);
  const sha256 = createHash("sha256").update(buf).digest("hex");

  const id = args.captureId ?? nanoid(16);
  const meta = await sharp(buf).metadata();
  const widthPx = meta.width ?? 0;
  const heightPx = meta.height ?? 0;
  if (widthPx === 0 || heightPx === 0) {
    throw new Error(`bundle-store v2: failed to read PNG dimensions from ${args.tempPath}`);
  }

  const now = args.capturedAt ?? new Date().toISOString();
  // These preparations consume only immutable input bytes/settings. Observe
  // every promise together, including sibling failures, before entering the
  // captures-root guard. Cursor composition still precedes its thumbnail.
  const [hasAlpha, timestampZone, prepared] = await Promise.all([
    sourceBufferHasAlpha(buf, meta),
    readBundleFilenameTimestampZone(),
    (async () => {
      const { manifest, rootGroupId, layers: initialLayers } = buildInitialV2Tree({
        captureId: id,
        createdAt: now,
        sha256,
        widthPx,
        heightPx,
        pairedPngFilename: `${id}.png`,
        lineage: args.lineage,
        set: args.set
      });

      // Optional cursor layer (cursor-capture Phase 3): embed the sampled
      // sprite as a second content-addressed source and stack a deletable
      // "Cursor" raster above the base Source. The transform's scale maps
      // the sprite's natural raster onto its on-canvas draw box (Retina /
      // enlarged-cursor sprites carry more pixels than their point size).
      // A sprite that fails to decode is dropped — the capture itself
      // never fails on this nicety.
      let cursorSource: { sha256: string; bytes: Buffer } | null = null;
      if (args.cursorLayer !== undefined) {
        try {
          const cursorMeta = await sharp(args.cursorLayer.pngBytes).metadata();
          const cw = cursorMeta.width ?? 0;
          const chh = cursorMeta.height ?? 0;
          if (cw > 0 && chh > 0) {
            const cursorSha = createHash("sha256")
              .update(args.cursorLayer.pngBytes)
              .digest("hex");
            cursorSource = { sha256: cursorSha, bytes: args.cursorLayer.pngBytes };
            // The sprite's on-canvas draw box — also the cursor layer's "home"
            // transform, so Layers-panel Reset restores it to the true captured
            // pointer position + size.
            const cursorTransform: [number, number, number, number, number, number] = [
              args.cursorLayer.drawWidthPx / cw,
              0,
              0,
              args.cursorLayer.drawHeightPx / chh,
              args.cursorLayer.xPx,
              args.cursorLayer.yPx
            ];
            initialLayers.push({
              id: nanoid(16),
              parent_id: rootGroupId,
              kind: "raster" as const,
              source_ref: { kind: "embedded" as const, sha256: cursorSha },
              natural_width_px: cw,
              natural_height_px: chh,
              name: "Cursor",
              visible: true,
              locked: false,
              opacity: 1,
              blend_mode: "normal" as const,
              transform: cursorTransform,
              // Independent copy — never an alias of `transform` — so a future
              // in-place edit of one can't silently corrupt the stored home.
              original_transform: cloneAffineTransform(cursorTransform),
              z_index: 1,
              source: "user" as const,
              ai_run_id: null,
              applied_at: now,
              rejected_at: null,
              superseded_by: null,
              created_at: now
            });
          }
        } catch (cause) {
          log.warn("cursor layer dropped: sprite decode failed", {
            message: cause instanceof Error ? cause.message : String(cause)
          });
        }
      }

      for (const annotation of args.annotations ?? []) {
        initialLayers.push(
          BundleLayerNodeSchema.parse({
            id: nanoid(16),
            parent_id: rootGroupId,
            kind: "vector",
            shape: annotation.shape,
            name: annotation.name,
            visible: true,
            locked: false,
            opacity: 1,
            blend_mode: "normal",
            transform: [1, 0, 0, 1, 0, 0],
            z_index: initialLayers.length,
            source: "user",
            ai_run_id: null,
            applied_at: now,
            rejected_at: null,
            superseded_by: null,
            created_at: now
          })
        );
      }

      const document: BundleDocumentV2 = {
        document_format_version: 1,
        edits_version: 0,
        layers: initialLayers,
        tags: [],
        description: null,
        ai_runs: []
      };

      // Pack v2 bundle. Single source → single sources/<sha>.png entry;
      // no rasterized layers yet. Initial composite == source bytes, so
      // the thumbnail is built from the source PNG directly.
      const sources = new Map<string, Buffer>([[sha256, buf]]);
      if (cursorSource !== null) sources.set(cursorSource.sha256, cursorSource.bytes);

      // Thumbnail: when a cursor layer landed, composite the sprite onto a
      // throwaway copy of the source FIRST so the in-bundle thumbnail
      // (Finder/QuickLook) shows the cursor from the start. This replaces
      // an earlier scheduleRepack(id) — a full compose + whole-bundle
      // rewrite seconds after every capture (and an iCloud re-upload for
      // synced bundles) just to refresh a thumbnail, which also silently
      // never happened if the app quit inside the debounce window. The
      // composite here is a few ms of sharp work on bytes already in hand.
      let thumbnailSourceBuf: Buffer = buf;
      if (cursorSource !== null && args.cursorLayer !== undefined) {
        try {
          thumbnailSourceBuf = await compositeCursorForThumbnail(
            buf,
            widthPx,
            heightPx,
            args.cursorLayer
          );
        } catch (cause) {
          // Best-effort — a stale (cursor-less) thumbnail until the first
          // natural repack is acceptable; failing the capture is not.
          log.warn("cursor thumbnail composite failed — using bare source", {
            message: cause instanceof Error ? cause.message : String(cause)
          });
        }
      }
      const thumbnailJpg = await buildCompositeThumbnail(thumbnailSourceBuf);

      return { manifest, document, initialLayers, sources, thumbnailJpg };
    })()
  ]);

  const persist = async (outputDir: string): Promise<PersistCaptureFromTempResult> => {
    // Choose a name against the currently guarded root on EVERY attempt.
    // A Documents-denial retry reuses preparation but has its own filename.
    const filenameStem = uniqueBundleFilenameStem(outputDir, buildCaptureBundleFilenameStem({
      capturedAt: now,
      sourceAppName: args.sourceApp?.appName ?? null,
      effectiveFilenameStem: null,
      sha256,
      timestampZone
    }));
    const bundlePath = join(outputDir, `${filenameStem}.pwrsnap`);
    const { document, initialLayers, sources, thumbnailJpg } = prepared;
    const manifest = { ...prepared.manifest, paired_png_filename: `${filenameStem}.png` };
    const bundleBuf = await packBundleV2({
      manifest,
      document,
      sources,
      layerBytes: new Map(),
      thumbnailJpg
    });

    await atomicWriteBundle(bundlePath, bundleBuf, { durable: args.durable ?? true });

    // Materialize source.png to per-capture cache.
    const cacheSource = getCacheSourcePath(id);
    await mkdir(dirname(cacheSource), { recursive: true });
    await writeFile(cacheSource, buf);

    try {
      await unlink(args.tempPath);
    } catch {
      // best-effort
    }

    const { record } = insertCapture({
      id,
      kind: "image",
      captured_at: now,
      source_app_bundle_id: args.sourceApp?.bundleId ?? null,
      source_app_name: args.sourceApp?.appName ?? null,
      source_window_title: args.sourceWindowTitle ?? null,
      legacy_src_path: null,
      bundle_path: bundlePath,
      flat_png_path: null,
      bundle_modified_at: now,
      bundle_format_version: 2,
      bundle_edits_version: 0,
      width_px: widthPx,
      height_px: heightPx,
      device_pixel_ratio: args.devicePixelRatio ?? 1,
      byte_size: buf.length,
      sha256,
      has_alpha: hasAlpha,
      family_id: args.lineage?.familyId ?? null,
      duplicated_from: args.lineage?.duplicatedFrom ?? null,
      set_id: args.set?.setId ?? null,
      set_index: args.set?.setIndex ?? null
    });

    // Seed the layers table so listLayerTree returns the initial tree
    // without re-reading the bundle. The bundle's document.json is the
    // durable record; the layers table is the cached projection.
    insertLayerTreeForCapture(id, initialLayers);

    log.info("bundle-store: persisted new v2 capture", {
      id,
      bundlePath,
      byteSize: buf.length,
      widthPx,
      heightPx
    });

    return { record };
  };
  return withOutputDir !== undefined
    ? withOutputDir(persist)
    : persist(args.outputDir ?? getCapturesRoot());
}

// ---------------------------------------------------------------------------
// v2 repack — re-renders composite from layer tree, re-packs bundle.
// ---------------------------------------------------------------------------

async function runRepackV2(captureId: string): Promise<void> {
  const existing = repackInFlight.get(captureId);
  if (existing !== undefined) {
    await existing;
  }

  const { listAllLayersForBundle } = await import("./layers-repo");
  const { composeV2 } = await import("../render/compose-tree");
  const {
    readAndValidateInstalledPwrsnapBundle,
    validateInstalledPwrsnapLayerGraph
  } = await import("../import/pwrsnap-import-reader");

  const promise = runExclusiveBundleFileOperation(captureId, async () => {
    const initialRecord = getCaptureById(captureId);
    if (initialRecord === null) {
      log.warn("bundle-store: v2 repack target missing", { captureId });
      return;
    }
    if (initialRecord.bundle_path === null) {
      log.warn("bundle-store: v2 repack skipped; no bundle path on row", { captureId });
      return;
    }
    const installedBundlePath = initialRecord.bundle_path;
    // Repack uses the import boundary's verified descriptor lease and bounded
    // schema/image/graph validation. Installed bundles are not subject to the
    // external import carrier's aggregate 128 MiB ceiling: local edits can
    // legitimately produce a larger archive from individually valid assets.
    // The raw errno hook runs before VerifiedFileError sanitization so a TCC
    // denial still drives captures-folder health; success clears recovery.
    const portable = await readAndValidateInstalledPwrsnapBundle(
      installedBundlePath,
      {
        onFileSystemError: (cause) => {
          reportCapturesAccessFailure(installedBundlePath, cause);
        },
        onFileSystemSuccess: () => {
          reportCapturesAccessSuccess(installedBundlePath);
        }
      }
    );

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const composeRecord = getCaptureById(captureId);
      if (composeRecord === null || composeRecord.bundle_path === null) return;
      if (composeRecord.bundle_path !== initialRecord.bundle_path) {
        throw new Error("bundle-store: capture bundle path changed during repack");
      }

      const composeResult = await composeV2({
        captureId,
        bundlePath: composeRecord.bundle_path,
        canvasWidthPx: composeRecord.width_px,
        canvasHeightPx: composeRecord.height_px,
        width: composeRecord.width_px,
        format: "png"
      });
      const compositePng = await readFile(composeResult.cachePath);

      // Bind every synchronous DB projection to one edit checkpoint. If an
      // edit landed while composeV2 was awaiting, discard that composite and
      // retry instead of claiming the newer version with older pixels.
      const snapshot = getDb().transaction(() => {
        const record = getCaptureById(captureId);
        if (record === null || record.bundle_path === null) return null;
        const layers = listAllLayersForBundle(captureId);
        validateInstalledPwrsnapLayerGraph(layers);
        return {
          record,
          layers,
          enrichment: getCaptureEnrichment(captureId),
          carrier: readPortableBundleCarrier(captureId)
        };
      })();
      if (snapshot === null) return;
      if (
        snapshot.record.bundle_path !== composeRecord.bundle_path ||
        snapshot.record.edits_version !== composeRecord.edits_version
      ) {
        continue;
      }

      const preferredOrder =
        snapshot.carrier?.layerOrder ?? portable.document.layers.map((layer) => layer.id);
      const layers = orderBundleLayers(snapshot.layers, preferredOrder);
      const referencedSources = new Set(
        layers
          .filter((layer) => layer.kind === "raster")
          .map((layer) => layer.source_ref.sha256)
      );
      const sources = new Map<string, Buffer>();
      for (const sha of referencedSources) {
        const installed = portable.sources.get(sha);
        sources.set(sha, installed ?? (await readPendingOrCachedSource(captureId, sha)));
      }
      const layerIds = new Set(layers.map((layer) => layer.id));
      const layerBytes = new Map(
        [...portable.layerBytes].filter(([layerId]) => layerIds.has(layerId))
      );

      const now = new Date().toISOString();
      const filenameStem = bundleStemFromPath(snapshot.record.bundle_path);
      const manifest: BundleManifestV2 = {
        bundle_format_version: 2,
        capture_id: captureId,
        canvas_dimensions: {
          width_px: snapshot.record.width_px,
          height_px: snapshot.record.height_px
        },
        paired_png_filename: `${filenameStem}.png`,
        created_at: snapshot.record.captured_at,
        bundle_modified_at: now,
        ...manifestLineage(snapshot.record),
        ...manifestSet(snapshot.record)
      };
      const acceptedDescription = snapshot.enrichment?.acceptedDescription ?? null;
      const acceptedTags = snapshot.enrichment?.acceptedTags ?? [];
      const carrierProjectionMatches =
        snapshot.carrier !== null &&
        arraysEqual(
          canonicalPortableTagKeys(acceptedTags),
          snapshot.carrier.projectedTagKeys
        );
      const tags = carrierProjectionMatches
        ? (snapshot.carrier!.fullTags ?? portable.document.tags)
        : acceptedTags;
      const description =
        snapshot.carrier !== null &&
        acceptedDescription === snapshot.carrier.projectedDescription
          ? snapshot.carrier.fullDescription
          : acceptedDescription;
      const document: BundleDocumentV2 = {
        document_format_version: 1,
        edits_version: snapshot.record.edits_version,
        layers,
        tags,
        description,
        ai_runs: snapshot.carrier?.aiRuns ?? portable.document.ai_runs
      };
      const portableMetadata =
        snapshot.carrier?.portableMetadata ?? portable.portableMetadata;

      const thumbnailJpg = await buildCompositeThumbnail(compositePng);
      const bundleBuf = await packBundleV2({
        manifest,
        document,
        portableMetadata,
        sources,
        layerBytes,
        thumbnailJpg
      });

      const latest = getCaptureById(captureId);
      if (
        latest === null ||
        latest.bundle_path !== snapshot.record.bundle_path ||
        latest.edits_version !== snapshot.record.edits_version
      ) {
        continue;
      }

      await atomicWriteBundle(snapshot.record.bundle_path, bundleBuf);
      getDb().transaction(() => {
        updateCaptureBundleAfterRepack(captureId, {
          bundle_modified_at: now,
          bundle_edits_version: snapshot.record.edits_version
        });
        writePortableBundleCarrier(captureId, document, portableMetadata);
      })();
      await deletePendingSourcesForCapture(captureId, sources.keys()).catch((cause) => {
        log.warn("bundle-store: v2 repack pending-source cleanup failed", {
          captureId,
          message: cause instanceof Error ? cause.message : String(cause)
        });
      });

      log.info("bundle-store: v2 repacked", {
        captureId,
        layerCount: layers.length,
        bundleBytes: bundleBuf.length
      });
      return;
    }

    throw new Error("bundle-store: capture kept changing during repack; retry deferred");
  });

  repackInFlight.set(captureId, promise);
  try {
    await promise;
  } finally {
    repackInFlight.delete(captureId);
  }
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function orderBundleLayers(
  layers: readonly BundleDocumentV2["layers"][number][],
  preferredOrder: readonly string[]
): BundleDocumentV2["layers"] {
  const byId = new Map(layers.map((layer) => [layer.id, layer]));
  const ordered: BundleDocumentV2["layers"] = [];
  for (const id of preferredOrder) {
    const layer = byId.get(id);
    if (layer === undefined) continue;
    ordered.push(layer);
    byId.delete(id);
  }
  ordered.push(...byId.values());
  return ordered;
}

async function readPendingOrCachedSource(captureId: string, sha: string): Promise<Buffer> {
  try {
    return await readPendingSourceForCapture(captureId, sha);
  } catch (cause) {
    if (!(cause instanceof PendingSourceMissingError)) throw cause;
  }
  const cacheSourcePath = getCacheSourcePath(captureId).replace(/source\.png$/, `${sha}.png`);
  const bytes = await readFile(cacheSourcePath);
  if (createHash("sha256").update(bytes).digest("hex") !== sha) {
    throw new Error("bundle-store: cached source content-hash mismatch");
  }
  return bytes;
}

/** Run the same v2 repack used by the edit debounce and await durability. */
export async function repackCaptureNow(captureId: string): Promise<void> {
  await runRepackV2(captureId);
}

// ---------------------------------------------------------------------------
// Trash + GC for bundle pairs.
// ---------------------------------------------------------------------------

/**
 * Move a bundle + paired PNG to `<userData>/.trash/<id>/`. Each move is
 * an atomic rename when the roots share a volume; a relocated Documents
 * folder can cross a Windows drive boundary, so EXDEV uses a completed
 * destination-sibling copy before deleting the source. The paired PNG is
 * moved first and reversed on bundle failure so a partial failure never
 * leaves the SoR (the bundle) orphaned in the live folder while the
 * derivative sits in trash.
 *
 * Idempotent: missing files are silently skipped (deleted-out-of-band
 * by Finder, already-trashed twice in a row, etc.).
 */
export async function moveBundlePairToTrash(args: {
  captureId: string;
  bundlePath: string | null;
  flatPngPath: string | null;
}): Promise<void> {
  const trashDir = join(getTrashRoot(), args.captureId);
  await mkdir(trashDir, { recursive: true });

  const pngTrashPath =
    args.flatPngPath !== null ? join(trashDir, basename(args.flatPngPath)) : null;
  const bundleTrashPath =
    args.bundlePath !== null ? join(trashDir, basename(args.bundlePath)) : null;

  // Paired PNG FIRST (derivative). On failure here, nothing's
  // moved — return early; the live folder is still consistent.
  if (args.flatPngPath !== null && pngTrashPath !== null && existsSync(args.flatPngPath)) {
    try {
      await moveFileWithExdevFallback(args.flatPngPath, pngTrashPath);
    } catch (cause) {
      log.warn("trash move: paired PNG rename failed (bailing before bundle move)", {
        captureId: args.captureId,
        flatPngPath: args.flatPngPath,
        message: cause instanceof Error ? cause.message : String(cause)
      });
      return;
    }
  }

  // Bundle SECOND (system of record). On failure, reverse the
  // PNG move so the live folder converges back to its prior state.
  if (args.bundlePath !== null && bundleTrashPath !== null && existsSync(args.bundlePath)) {
    try {
      await moveFileWithExdevFallback(args.bundlePath, bundleTrashPath);
    } catch (cause) {
      log.warn("trash move: bundle rename failed; reversing paired-PNG rename", {
        captureId: args.captureId,
        bundlePath: args.bundlePath,
        message: cause instanceof Error ? cause.message : String(cause)
      });
      if (
        args.flatPngPath !== null &&
        pngTrashPath !== null &&
        existsSync(pngTrashPath)
      ) {
        try {
          await moveFileWithExdevFallback(pngTrashPath, args.flatPngPath);
        } catch (reverseCause) {
          log.error(
            "trash move: reverse rename also failed; bundle pair is now split — surface to user via doctor",
            {
              captureId: args.captureId,
              message: reverseCause instanceof Error ? reverseCause.message : String(reverseCause)
            }
          );
        }
      }
      throw cause;
    }
  }
}

/**
 * Restore a bundle + paired PNG from `<userData>/.trash/<id>/` to
 * their original locations. Inverse of `moveBundlePairToTrash`.
 * Skips missing files (idempotent).
 */
export async function restoreBundlePairFromTrash(args: {
  captureId: string;
  bundlePath: string | null;
  flatPngPath: string | null;
}): Promise<void> {
  const trashDir = join(getTrashRoot(), args.captureId);

  if (args.flatPngPath !== null) {
    const pngTrashPath = join(trashDir, basename(args.flatPngPath));
    if (existsSync(pngTrashPath)) {
      await mkdir(dirname(args.flatPngPath), { recursive: true });
      await moveFileWithExdevFallback(pngTrashPath, args.flatPngPath);
    }
  }
  if (args.bundlePath !== null) {
    const bundleTrashPath = join(trashDir, basename(args.bundlePath));
    if (existsSync(bundleTrashPath)) {
      await mkdir(dirname(args.bundlePath), { recursive: true });
      await moveFileWithExdevFallback(bundleTrashPath, args.bundlePath);
    }
  }

  // Best-effort cleanup of the per-id trash directory if it's empty.
  try {
    const remaining = await readdir(trashDir);
    if (remaining.length === 0) {
      await rm(trashDir, { recursive: true, force: true });
    }
  } catch {
    // best-effort
  }
}

/**
 * Hard-remove a single capture's bundle-pair trash directory. Used
 * by `library:purge` and `library:purgeAll`. Idempotent — missing
 * trash dir is a no-op. Does not touch the legacy `<id>.png` flat
 * trash file; callers that need to clean both call
 * `purgeOneFromTrash` (legacy) + this in sequence.
 */
export async function purgeBundlePairFromTrash(captureId: string): Promise<void> {
  const trashDir = join(getTrashRoot(), captureId);
  if (!existsSync(trashDir)) return;
  await rm(trashDir, { recursive: true, force: true });
}

/**
 * Boot-time GC for bundle-pair trash. Walks every per-id directory
 * under `<userData>/.trash/<id>/`, removes those whose mtime
 * exceeds TRASH_RETENTION_DAYS. Pairs cleanly with `sweepTrash`
 * from source-store (which still handles legacy `<id>.png` flat
 * trash files); both are called from `runBootGc()`.
 */
export async function sweepBundleTrash(
  expiredCaptureIds: readonly string[]
): Promise<{ removedDirs: number }> {
  const trashRoot = getTrashRoot();
  if (!existsSync(trashRoot)) {
    return { removedDirs: 0 };
  }

  const cutoffMs = Date.now() - TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  let removed = 0;

  for (const id of expiredCaptureIds) {
    const trashDir = join(trashRoot, id);
    if (!existsSync(trashDir)) continue;
    try {
      const stat = statSync(trashDir);
      if (!stat.isDirectory()) continue;
      if (stat.mtimeMs < cutoffMs) {
        await rm(trashDir, { recursive: true, force: true });
        removed += 1;
      }
    } catch (err) {
      log.warn("bundle trash sweep failed for capture", {
        captureId: id,
        message: err instanceof Error ? err.message : String(err)
      });
    }
  }

  if (removed > 0) {
    log.info("bundle trash swept", { removedDirs: removed });
  }
  return { removedDirs: removed };
}
