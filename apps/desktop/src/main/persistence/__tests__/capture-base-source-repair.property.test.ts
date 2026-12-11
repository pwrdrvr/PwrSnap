// Property test for the base-source drift repair, against a real SQLite
// database with every migration applied. fast-check generates a small
// library: image and video captures, with and without a bundle, each with
// raster layers that are live, rejected or still pending, naming hashes
// from a small shared pool (so a hash often appears on another capture's
// layers too).
//
// The oracle restates the contract, independently of the SQL:
//  O1  A row whose hash ANY raster layer of the same capture names, in any
//      state, is never changed. A layer on another capture does not count.
//  O2  Videos and captures without a bundle are never changed.
//  O3  Every other row is pointed at its first live raster's hash (lowest
//      z_index), or left alone when it has no live raster.
//  O4  The boot pass reports exactly the number of rows it changed, and a
//      second pass changes nothing.
//  O5  Repairing one capture at a time (the lazy read path) leaves the same
//      rows as the boot pass.
//  O6  Afterwards, the only drifted rows left are the ones with no live
//      raster to point at.

import Database from "better-sqlite3";
import fc from "fast-check";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";

let testDb: Database.Database;

vi.mock("../db", () => ({
  getDb: () => testDb
}));

vi.mock("../../log", () => ({
  getMainLogger: () => ({
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined
  })
}));

const { listCapturesWithBaseSourceDrift, repairBaseSourceDriftOnBoot, repairCaptureBaseSourceSha } = await import(
  "../capture-base-source-repair"
);

const SHAS = ["a", "b", "c", "d"].map((c) => c.repeat(64));
const AT = "2026-05-29T01:25:00.000Z";
/** A freshly migrated, empty database, serialized once: every run opens
 *  its own copy instead of re-applying every migration. */
const MIGRATED = (() => {
  const dir = new URL("../migrations/", import.meta.url);
  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");
  for (const file of readdirSync(dir).filter((name) => /^\d{4}_.+\.sql$/.test(name)).sort()) {
    db.exec(readFileSync(new URL(file, dir), "utf8"));
  }
  const image = db.serialize();
  db.close();
  return image;
})();

type LayerState = "live" | "rejected" | "pending";
type RasterSpec = { sha: number; state: LayerState };
type CaptureSpec = {
  kind: "image" | "video";
  bundle: boolean;
  rowSha: number;
  rasters: RasterSpec[];
};

const captureArb: fc.Arbitrary<CaptureSpec> = fc.record({
  kind: fc.constantFrom<"image" | "video">("image", "image", "image", "video"),
  bundle: fc.constantFrom(true, true, true, false),
  rowSha: fc.integer({ min: 0, max: SHAS.length - 1 }),
  rasters: fc.array(
    fc.record({
      sha: fc.integer({ min: 0, max: SHAS.length - 1 }),
      state: fc.constantFrom<LayerState>("live", "live", "rejected", "pending")
    }),
    { maxLength: 4 }
  )
});

function openDb(): Database.Database {
  const db = new Database(MIGRATED);
  db.pragma("foreign_keys = ON");
  return db;
}

/** Layer ids are 16-character nanoids. */
function layerId(captureIndex: number, layerIndex: number): string {
  return `L${captureIndex}_${layerIndex}`.padEnd(16, "x");
}

function seed(db: Database.Database, captures: readonly CaptureSpec[]): void {
  const insertCapture = db.prepare(
    `INSERT INTO captures (
      id, kind, captured_at, source_app_bundle_id, source_app_name,
      legacy_src_path, bundle_path, flat_png_path,
      bundle_modified_at, bundle_format_version, bundle_edits_version,
      width_px, height_px, device_pixel_ratio, byte_size, sha256, edits_version, deleted_at
    ) VALUES (
      @id, @kind, @at, NULL, NULL, NULL, @bundle, NULL, @at, 2, 0,
      100, 100, 2, 1000, @sha, 0, NULL
    )`
  );
  const insertLayer = db.prepare(
    `INSERT INTO layers (
      id, capture_id, parent_id, kind, z_index, name, visible, locked, opacity,
      blend_mode, transform_json, data, schema_version, source, ai_run_id,
      applied_at, rejected_at, superseded_by, created_at
    ) VALUES (
      @id, @captureId, @parentId, @kind, @zIndex, @kind, 1, 0, 1,
      'normal', '[1,0,0,1,0,0]', @data, 2, 'user', NULL,
      @appliedAt, @rejectedAt, NULL, @at
    )`
  );
  captures.forEach((capture, c) => {
    const id = `cap${c}`;
    insertCapture.run({
      id,
      kind: capture.kind,
      at: AT,
      bundle: capture.bundle ? `/tmp/${id}.pwrsnap` : null,
      sha: SHAS[capture.rowSha]
    });
    const root = layerId(c, 0);
    insertLayer.run({
      id: root,
      captureId: id,
      parentId: null,
      kind: "group",
      zIndex: 0,
      data: JSON.stringify({ collapsed: false }),
      appliedAt: AT,
      rejectedAt: null,
      at: AT
    });
    capture.rasters.forEach((raster, r) =>
      insertLayer.run({
        id: layerId(c, r + 1),
        captureId: id,
        parentId: root,
        kind: "raster",
        zIndex: r * 1000,
        data: JSON.stringify({
          source_ref: { kind: "embedded", sha256: SHAS[raster.sha] },
          natural_width_px: 100,
          natural_height_px: 100
        }),
        appliedAt: raster.state === "pending" ? null : AT,
        rejectedAt: raster.state === "rejected" ? AT : null,
        at: AT
      })
    );
  });
}

function rows(db: Database.Database): string[] {
  return db
    .prepare<[], { sha256: string }>(`SELECT sha256 FROM captures ORDER BY CAST(substr(id, 4) AS INTEGER)`)
    .all()
    .map((row) => row.sha256);
}

/** The contract, restated. */
function expected(capture: CaptureSpec): { sha: string; unhealable: boolean } {
  const row = SHAS[capture.rowSha]!;
  const protectedRow = capture.rasters.some((raster) => SHAS[raster.sha] === row); // O1
  if (capture.kind !== "image" || !capture.bundle || protectedRow) return { sha: row, unhealable: false }; // O1, O2
  const firstLive = capture.rasters.find((raster) => raster.state === "live"); // O3
  return firstLive === undefined ? { sha: row, unhealable: true } : { sha: SHAS[firstLive.sha]!, unhealable: false };
}

describe("base source drift repair property", () => {
  test("only drifted rows move, each to its first live raster, the same way on both paths", () => {
    fc.assert(
      fc.property(fc.array(captureArb, { minLength: 1, maxLength: 6 }), (captures) => {
        const want = captures.map(expected);
        const before = captures.map((capture) => SHAS[capture.rowSha]!);

        // Boot pass.
        testDb = openDb();
        try {
          seed(testDb, captures);
          const reported = repairBaseSourceDriftOnBoot();
          const afterBoot = rows(testDb);
          expect(afterBoot).toEqual(want.map((w) => w.sha)); // O1–O3
          expect(reported).toBe(afterBoot.filter((sha, i) => sha !== before[i]).length); // O4
          expect(repairBaseSourceDriftOnBoot()).toBe(0); // O4
          expect(rows(testDb)).toEqual(afterBoot);
          expect(listCapturesWithBaseSourceDrift()).toEqual(
            want.flatMap((w, i) => (w.unhealable ? [`cap${i}`] : [])).sort()
          ); // O6
        } finally {
          testDb.close();
        }

        // Lazy path, one capture at a time, in reverse order.
        testDb = openDb();
        try {
          seed(testDb, captures);
          for (let i = captures.length - 1; i >= 0; i -= 1) repairCaptureBaseSourceSha(`cap${i}`);
          expect(rows(testDb)).toEqual(want.map((w) => w.sha)); // O5
        } finally {
          testDb.close();
        }
      }),
      { numRuns: 200 }
    );
  });
});
