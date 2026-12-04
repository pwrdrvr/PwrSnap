// `captures.sha256` names the base source main re-extracts from a v2
// bundle. The v1→v2 sweep left some rows naming a hash none of the
// capture's own layers use (the bundle stores the base under the
// re-encoded hash), so every re-extract by the row's hash failed and AI
// re-runs on those snaps could never succeed. The oracle: after repair,
// a row's hash is one its live base raster uses; a row any raster layer
// (live or historical) still references is never touched.

import Database from "better-sqlite3";
import { readFileSync, readdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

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

const {
  driftedBaseSourceSha,
  listCapturesWithBaseSourceDrift,
  repairBaseSourceDriftOnBoot,
  repairCaptureBaseSourceSha
} = await import("../capture-base-source-repair");

const SHA_ROW = "a".repeat(64);
const SHA_BUNDLE = "b".repeat(64);
const SHA_PASTED = "c".repeat(64);
const AT = "2026-05-29T01:25:00.000Z";

function applyAllMigrations(): void {
  const dir = new URL("../migrations/", import.meta.url);
  const files = readdirSync(dir)
    .filter((name) => /^\d{4}_.+\.sql$/.test(name))
    .sort();
  testDb.pragma("foreign_keys = OFF");
  for (const file of files) testDb.exec(readFileSync(new URL(file, dir), "utf8"));
  testDb.pragma("foreign_keys = ON");
}

function seedCapture(
  id: string,
  opts: { sha?: string; kind?: "image" | "video"; bundle?: boolean } = {}
): void {
  testDb
    .prepare(
      `INSERT INTO captures (
        id, kind, captured_at, source_app_bundle_id, source_app_name,
        legacy_src_path, bundle_path, flat_png_path,
        bundle_modified_at, bundle_format_version, bundle_edits_version,
        width_px, height_px, device_pixel_ratio, byte_size, sha256, edits_version, deleted_at
      ) VALUES (
        @id, @kind, @at, NULL, NULL,
        NULL, @bundle, NULL,
        @at, 2, 0,
        100, 100, 2, 1000, @sha, 0, NULL
      )`
    )
    .run({
      id,
      kind: opts.kind ?? "image",
      at: AT,
      bundle: opts.bundle === false ? null : `/tmp/${id}.pwrsnap`,
      sha: opts.sha ?? SHA_ROW
    });
}

/** Layer ids are 16-character nanoids. */
function layerId(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, "_").padEnd(16, "x").slice(0, 16);
}

function insertRow(
  captureId: string,
  id: string,
  parentId: string | null,
  kind: "group" | "raster",
  data: Record<string, unknown>,
  state: { zIndex?: number; rejected?: boolean; supersededBy?: string } = {}
): void {
  testDb
    .prepare(
      `INSERT INTO layers (
        id, capture_id, parent_id, kind, z_index, name, visible, locked, opacity,
        blend_mode, transform_json, data, schema_version, source, ai_run_id,
        applied_at, rejected_at, superseded_by, created_at
      ) VALUES (
        @id, @captureId, @parentId, @kind, @zIndex, @kind, 1, 0, 1,
        'normal', '[1,0,0,1,0,0]', @data, 2, 'user', NULL,
        @at, @rejected, @supersededBy, @at
      )`
    )
    .run({
      id: layerId(id),
      captureId,
      parentId: parentId === null ? null : layerId(parentId),
      kind,
      zIndex: state.zIndex ?? 0,
      data: JSON.stringify(data),
      at: AT,
      rejected: state.rejected === true ? AT : null,
      supersededBy: state.supersededBy ?? null
    });
}

function seedTree(captureId: string, rasters: Array<{ id: string; sha: string; rejected?: boolean }>): void {
  insertRow(captureId, `${captureId}-root`, null, "group", { collapsed: false });
  rasters.forEach((raster, i) =>
    insertRow(
      captureId,
      raster.id,
      `${captureId}-root`,
      "raster",
      { source_ref: { kind: "embedded", sha256: raster.sha }, natural_width_px: 100, natural_height_px: 100 },
      { zIndex: i * 1000, rejected: raster.rejected === true }
    )
  );
}

function rowSha(id: string): string {
  return testDb.prepare<[string], { sha256: string }>(`SELECT sha256 FROM captures WHERE id = ?`).get(id)!.sha256;
}

beforeEach(() => {
  testDb = new Database(":memory:");
  applyAllMigrations();
});

afterEach(() => {
  testDb.close();
});

describe("capture base source drift", () => {
  test("a row naming a hash no layer uses is pointed at its base raster's hash", () => {
    seedCapture("drift");
    seedTree("drift", [{ id: "drift-base", sha: SHA_BUNDLE }]);

    expect(listCapturesWithBaseSourceDrift()).toEqual(["drift"]);
    expect(driftedBaseSourceSha("drift")).toBe(SHA_BUNDLE);
    expect(repairCaptureBaseSourceSha("drift")).toBe(SHA_BUNDLE);
    expect(rowSha("drift")).toBe(SHA_BUNDLE);
    // Idempotent: once healed, nothing drifts.
    expect(listCapturesWithBaseSourceDrift()).toEqual([]);
    expect(repairCaptureBaseSourceSha("drift")).toBeNull();
  });

  test("the base is the bottom raster, not a pasted image above it", () => {
    seedCapture("paste");
    seedTree("paste", [
      { id: "paste-base", sha: SHA_BUNDLE },
      { id: "paste-img", sha: SHA_PASTED }
    ]);
    expect(repairCaptureBaseSourceSha("paste")).toBe(SHA_BUNDLE);
  });

  test("a row whose hash any raster layer references, live or historical, is left alone", () => {
    seedCapture("live");
    seedTree("live", [{ id: "live-base", sha: SHA_ROW }]);
    // The base was replaced: the live raster uses a new hash, but a
    // rejected (historical) layer still names the row's.
    seedCapture("history");
    seedTree("history", [
      { id: "history-old", sha: SHA_ROW, rejected: true },
      { id: "history-new", sha: SHA_BUNDLE }
    ]);

    expect(listCapturesWithBaseSourceDrift()).toEqual([]);
    expect(repairBaseSourceDriftOnBoot()).toBe(0);
    expect(rowSha("live")).toBe(SHA_ROW);
    expect(rowSha("history")).toBe(SHA_ROW);
  });

  test("videos, bundle-less captures and captures with no raster are left alone", () => {
    seedCapture("video", { kind: "video" });
    seedCapture("legacy", { bundle: false });
    seedTree("legacy", [{ id: "legacy-base", sha: SHA_BUNDLE }]);
    seedCapture("bare");
    insertRow("bare", "bare-root", null, "group", { collapsed: false });

    expect(listCapturesWithBaseSourceDrift()).toEqual(["bare"]);
    expect(repairBaseSourceDriftOnBoot()).toBe(0);
    expect(rowSha("video")).toBe(SHA_ROW);
    expect(rowSha("legacy")).toBe(SHA_ROW);
    expect(rowSha("bare")).toBe(SHA_ROW);
  });

  test("the boot pass heals every drifted row and only those", () => {
    for (const id of ["d1", "d2", "d3"]) {
      seedCapture(id);
      seedTree(id, [{ id: `${id}-base`, sha: SHA_BUNDLE }]);
    }
    seedCapture("fine");
    seedTree("fine", [{ id: "fine-base", sha: SHA_ROW }]);

    expect(repairBaseSourceDriftOnBoot()).toBe(3);
    expect(["d1", "d2", "d3", "fine"].map(rowSha)).toEqual([SHA_BUNDLE, SHA_BUNDLE, SHA_BUNDLE, SHA_ROW]);
    // Oracle: afterwards every bundled image row is referenced by a layer.
    expect(listCapturesWithBaseSourceDrift()).toEqual([]);
  });

  test("a read-only database still gets the corrected hash back, and the row is unchanged", () => {
    seedCapture("ro");
    seedTree("ro", [{ id: "ro-base", sha: SHA_BUNDLE }]);
    testDb.pragma("query_only = ON");
    expect(repairCaptureBaseSourceSha("ro")).toBe(SHA_BUNDLE);
    expect(rowSha("ro")).toBe(SHA_ROW);
  });

  test("the boot pass counts only rows it rewrote", () => {
    seedCapture("ro");
    seedTree("ro", [{ id: "ro-base", sha: SHA_BUNDLE }]);
    testDb.pragma("query_only = ON");
    expect(repairBaseSourceDriftOnBoot()).toBe(0);
    expect(listCapturesWithBaseSourceDrift()).toEqual(["ro"]);
  });
});
