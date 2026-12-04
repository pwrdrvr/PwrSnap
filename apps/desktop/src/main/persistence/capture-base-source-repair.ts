// Repairs `captures.sha256` when it names a base source the capture's own
// layers never reference.
//
// `captures.sha256` is how main finds the base image inside a v2 bundle
// (`sources/<sha>.png`): the lazy re-extract of the cached `source.png`,
// the crop projection, duplicate, and AI enrichment all read it. The
// eager v1→v2 boot sweep of late May 2026 re-encoded some sources while
// rebuilding their bundles and stored them under the NEW hash, in both
// the bundle and the layer rows, but left the row's `sha256` naming the
// ORIGINAL file. Those captures still render (the editor reads each
// layer's `source_ref`), but anything that re-extracts the base by the
// row's hash fails with "v2 bundle does not contain the requested source
// entry", forever, so AI re-runs on them could never succeed.
//
// The repair is conservative. A row drifts only when NO raster layer of
// that capture, live or historical, references its hash; the base then
// becomes the raster `selectBaseRaster` already renders as the base. A
// capture whose base was legitimately replaced keeps a layer row naming
// the old hash, so it is never touched. Nothing on disk is read, written
// or deleted.

import { selectBaseRaster } from "@pwrsnap/shared";

import { getMainLogger } from "../log";
import { getDb } from "./db";
import { listLayerTree } from "./layers-repo";

const log = getMainLogger("pwrsnap:capture-base-source-repair");

/** No raster layer of the capture, in any state, references this hash. */
const NO_LAYER_REFERENCES_SHA = `NOT EXISTS (
  SELECT 1 FROM layers l
   WHERE l.capture_id = c.id
     AND l.kind = 'raster'
     AND json_extract(l.data, '$.source_ref.sha256') = c.sha256
)`;

/** Image captures with a bundle whose recorded base hash no layer uses. */
export function listCapturesWithBaseSourceDrift(): string[] {
  return getDb()
    .prepare<[], { id: string }>(
      `SELECT c.id FROM captures c
        WHERE c.kind = 'image'
          AND c.bundle_path IS NOT NULL
          AND ${NO_LAYER_REFERENCES_SHA}
        ORDER BY c.id`
    )
    .all()
    .map((row) => row.id);
}

/**
 * The base source hash a capture's layers actually use, when its row
 * names one they do not. Null when the row is fine, or when there is no
 * embedded base raster to point it at. Read-only.
 */
export function driftedBaseSourceSha(captureId: string): string | null {
  const row = getDb()
    .prepare<[string], { sha256: string }>(
      `SELECT c.sha256 FROM captures c
        WHERE c.id = ?
          AND c.kind = 'image'
          AND c.bundle_path IS NOT NULL
          AND ${NO_LAYER_REFERENCES_SHA}`
    )
    .get(captureId);
  if (row === undefined) return null;
  const base = selectBaseRaster(listLayerTree(captureId), row.sha256);
  if (base === undefined || base.source_ref.kind !== "embedded") return null;
  const healed = base.source_ref.sha256;
  return healed === row.sha256 ? null : healed;
}

/**
 * Point one drifted row at the base its layers use. Returns the hash the
 * capture's base source now lives under, or null when nothing drifted.
 * The write is guarded on the old hash so a concurrent change wins. A
 * read-only database (the Library process in verify mode) still gets the
 * corrected hash back, so the caller can read the right entry; the boot
 * pass in the writing process persists it.
 */
export function repairCaptureBaseSourceSha(captureId: string): string | null {
  const db = getDb();
  const before = db
    .prepare<[string], { sha256: string }>(`SELECT sha256 FROM captures WHERE id = ?`)
    .get(captureId);
  const healed = driftedBaseSourceSha(captureId);
  if (before === undefined || healed === null) return null;
  try {
    const { changes } = db
      .prepare(`UPDATE captures SET sha256 = @healed WHERE id = @id AND sha256 = @before`)
      .run({ id: captureId, healed, before: before.sha256 });
    if (changes > 0) log.info("repaired drifted base source hash", { captureId });
  } catch (cause) {
    log.warn("could not persist repaired base source hash", {
      captureId,
      message: cause instanceof Error ? cause.message : String(cause)
    });
  }
  return healed;
}

/** Boot pass: repair every drifted row. Database only. Returns how many
 *  rows the pass actually rewrote (a row it could not write, or one with
 *  no base raster to point at, still drifts and is not counted). */
export function repairBaseSourceDriftOnBoot(): number {
  let repaired = 0;
  for (const captureId of listCapturesWithBaseSourceDrift()) {
    try {
      if (repairCaptureBaseSourceSha(captureId) !== null && driftedBaseSourceSha(captureId) === null) {
        repaired += 1;
      }
    } catch (cause) {
      log.warn("base source drift repair skipped a capture", {
        captureId,
        message: cause instanceof Error ? cause.message : String(cause)
      });
    }
  }
  return repaired;
}
