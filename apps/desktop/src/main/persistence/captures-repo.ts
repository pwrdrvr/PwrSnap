// Captures table read/write surface. Every persistent capture flows
// through this module — no other module touches the `captures` table
// directly. Pairs with `source-store.ts` which owns the on-disk PNG
// files; this module only stores the metadata row.
//
// app_stats invariant (added in 0003_perf_app_stats):
//   SUM(app_stats.count) == COUNT(captures WHERE deleted_at IS NULL)
//
// To keep the invariant intact:
//   - insertCapture wraps INSERT + bumpAppStat(+1) in a single
//     db.transaction().
//   - softDeleteCapture wraps the UPDATE + bumpAppStat(-1) in a
//     transaction.
//   - hardDeleteCapture is defensive — reads `(deleted_at, bundle_id)`
//     first; decrements only if `deleted_at IS NULL` (i.e., the row
//     was hard-deleted without prior soft-delete; the GC sweep that
//     hard-deletes already-soft-deleted rows is unaffected).
//
// db.ts boots with a dev-only invariant self-check that throws on
// drift, so a broken mutation path fails on next boot.

import type {
  CaptureRecord,
  CaptureSearchDiscovery,
  CaptureSearchRequest,
  CaptureSearchResultRow,
  LibraryAppStat,
  LibraryCountsRequest,
  LibraryCursor,
  LibraryKindStat
} from "@pwrsnap/shared";
import { normalizeTagLabel } from "@pwrsnap/shared";
import { getDb } from "./db";
import { notifyFamiliesChanged } from "./family-change-signal";
import {
  capturePathReferencePredicate,
  capturePathReferencePrefix,
  registerCapturePathReferenceFunctions
} from "./capture-path-references";
import { prepareCached } from "./prepare-cached";
import { listEnrichmentsByCaptureIds } from "./enrichment-repo";
import { getVideoMetadata, listVideoMetadata } from "./video-repo";

/** Persisted window titles are metadata, not unbounded document content. */
export const SOURCE_WINDOW_TITLE_MAX_CODE_POINTS = 512;

const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;

function preserveTitleJoinerOrVariationSelector(value: string): boolean {
  const codePoint = value.codePointAt(0);
  return (
    codePoint === 0x200c ||
    codePoint === 0x200d ||
    (codePoint !== undefined && codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint !== undefined && codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  );
}

/**
 * Normalize whitespace/control text and remove invisible formatting controls,
 * while retaining joiners/variation selectors inside visible Unicode titles.
 * The code-point bound avoids splitting a surrogate pair; a title that contains
 * no displayable content becomes NULL.
 */
export function normalizeSourceWindowTitle(
  value: unknown
): string | null {
  if (typeof value !== "string") return null;
  const safeFormatCharacters = value.replace(DEFAULT_IGNORABLE, (character) =>
    preserveTitleJoinerOrVariationSelector(character) ? character : ""
  );
  const normalized = safeFormatCharacters
    .replace(/[\p{White_Space}\p{Cc}]+/gu, " ")
    .trim();
  const visibleContent = normalized.replace(DEFAULT_IGNORABLE, "");
  if (visibleContent.length === 0) return null;
  return [...normalized]
    .slice(0, SOURCE_WINDOW_TITLE_MAX_CODE_POINTS)
    .join("")
    .trimEnd();
}

type CaptureRow = {
  id: string;
  kind: "image" | "video";
  captured_at: string;
  source_app_bundle_id: string | null;
  source_app_name: string | null;
  source_window_title: string | null;
  legacy_src_path: string | null;
  bundle_path: string | null;
  flat_png_path: string | null;
  bundle_modified_at: string | null;
  bundle_format_version: number;
  bundle_edits_version: number;
  width_px: number;
  height_px: number;
  device_pixel_ratio: number;
  byte_size: number;
  sha256: string;
  edits_version: number;
  deleted_at: string | null;
  has_alpha: number;
  family_id: string | null;
  duplicated_from: string | null;
  set_id: string | null;
  set_index: number | null;
};

function rowToRecord(row: CaptureRow): CaptureRecord {
  return {
    id: row.id,
    kind: row.kind,
    captured_at: row.captured_at,
    legacy_src_path: row.legacy_src_path,
    bundle_path: row.bundle_path,
    flat_png_path: row.flat_png_path,
    bundle_modified_at: row.bundle_modified_at,
    bundle_format_version: row.bundle_format_version,
    bundle_edits_version: row.bundle_edits_version,
    width_px: row.width_px,
    height_px: row.height_px,
    device_pixel_ratio: row.device_pixel_ratio,
    byte_size: row.byte_size,
    sha256: row.sha256,
    source_app_bundle_id: row.source_app_bundle_id,
    source_app_name: row.source_app_name,
    source_window_title: row.source_window_title,
    edits_version: row.edits_version,
    deleted_at: row.deleted_at,
    has_alpha: row.has_alpha === 1,
    family_id: row.family_id,
    duplicated_from: row.duplicated_from,
    set_id: row.set_id ?? null,
    set_index: row.set_index ?? null,
    // video metadata is hydrated separately by the read APIs below —
    // rowToRecord is shared with insert paths where the metadata
    // doesn't exist yet, so we default to null here.
    video: null
  };
}

export type InsertCapture = {
  id: string;
  kind: "image" | "video";
  captured_at: string;
  source_app_bundle_id: string | null;
  source_app_name: string | null;
  /**
   * Exact selected-window title. Omitted and null values persist as NULL;
   * non-null values are normalized and bounded before binding to SQLite.
   */
  source_window_title?: string | null;
  /**
   * Pre-bundle-migration source path. New captures (post-bundle-flow
   * rewire) pass `null` here and populate `bundle_path` instead. The
   * legacy migration walks rows where this is non-null and bundle_path
   * is null.
   */
  legacy_src_path: string | null;
  /**
   * Bundle pair paths. Optional for the legacy-data path (which uses
   * `legacy_src_path` only); required for new bundle-flow captures.
   */
  bundle_path?: string | null;
  flat_png_path?: string | null;
  bundle_modified_at?: string | null;
  /**
   * v1 = 1 (default; new captures created before v2 write path landed);
   * v2 = 2 (captures written via persistCaptureFromTempV2). Cached
   * projection; doctor reconciles from manifest at read time.
   */
  bundle_format_version?: number;
  bundle_edits_version?: number;
  width_px: number;
  height_px: number;
  device_pixel_ratio: number;
  byte_size: number;
  sha256: string;
  /**
   * 1 = the source PNG has at least one non-opaque pixel (transparency
   * checker shown in the grid / editor); 0 = opaque. Optional on insert —
   * the legacy-data path and older callers omit it and the row defaults
   * to 0 (opaque). See migration 0025.
   */
  has_alpha?: boolean;
  /** Duplicate lineage — see CaptureRecord.family_id. Omitted = NULL. */
  family_id?: string | null;
  duplicated_from?: string | null;
  /** Capture set / Library group membership — see CaptureRecord.set_id. Omitted = NULL. */
  set_id?: string | null;
  set_index?: number | null;
};

/**
 * Insert a new capture row. The bundle / paired-PNG / legacy source
 * files should already be on disk before this is called; bundle_path
 * / flat_png_path / legacy_src_path columns point at them.
 *
 * Wrapped in `db.transaction()` with `bumpAppStat(+1)` so the
 * `SUM(app_stats.count) == COUNT(live captures)` invariant cannot
 * drift on partial failure.
 *
 * Note: identical bytes — same sha256 — are allowed to coexist as
 * separate captures. See migration 0021. A user pasting the same
 * image five times to edit each differently is a valid workflow;
 * dedup-by-source-hash was removed because it broke that flow.
 */
export function insertCapture(input: InsertCapture): { record: CaptureRecord } {
  const db = getDb();
  return db.transaction(() => insertCaptureInTx(db, input))();
}

/**
 * Bulk variant of `insertCapture`. Runs every insert inside a single
 * SQLite transaction so the chain pays ONE commit + fsync instead of
 * N (better-sqlite3 commits per `db.transaction()`).
 *
 * Only used by the E2E test bridge today — the production capture
 * flow ingests captures one-at-a-time as the user fires them. If a
 * future feature wants bulk import (e.g. restore from backup), it
 * should call this directly rather than looping over the single
 * variant.
 */
export function insertCapturesBatch(
  inputs: InsertCapture[]
): Array<{ record: CaptureRecord }> {
  const db = getDb();
  return db.transaction(() => inputs.map((input) => insertCaptureInTx(db, input)))();
}

function insertCaptureInTx(
  db: ReturnType<typeof getDb>,
  input: InsertCapture
): { record: CaptureRecord } {
  // Bundle columns are optional on InsertCapture (legacy-data path uses
  // legacy_src_path only). Normalize undefined → null/0 before binding
  // so the prepared statement always sees a value for every @-param.
  const params = {
    ...input,
    bundle_path: input.bundle_path ?? null,
    flat_png_path: input.flat_png_path ?? null,
    bundle_modified_at: input.bundle_modified_at ?? null,
    bundle_format_version: input.bundle_format_version ?? 1,
    bundle_edits_version: input.bundle_edits_version ?? 0,
    source_window_title: normalizeSourceWindowTitle(input.source_window_title),
    has_alpha: input.has_alpha === true ? 1 : 0,
    family_id: input.family_id ?? null,
    duplicated_from: input.duplicated_from ?? null,
    set_id: input.set_id ?? null,
    set_index: input.set_index ?? null,
    legacy_composite_v2_migrated_at:
      input.bundle_path === null || input.bundle_path === undefined
        ? null
        : (input.bundle_modified_at ?? input.captured_at)
  };
  const inserted = db
    .prepare(
      `INSERT INTO captures (
        id, kind, captured_at,
        source_app_bundle_id, source_app_name, source_window_title, legacy_src_path,
        bundle_path, flat_png_path, bundle_modified_at,
        bundle_format_version, bundle_edits_version,
        legacy_composite_v2_migrated_at,
        width_px, height_px, device_pixel_ratio,
        byte_size, sha256, has_alpha, family_id, duplicated_from, set_id, set_index,
        edits_version, deleted_at
      ) VALUES (
        @id, @kind, @captured_at,
        @source_app_bundle_id, @source_app_name, @source_window_title, @legacy_src_path,
        @bundle_path, @flat_png_path, @bundle_modified_at,
        @bundle_format_version, @bundle_edits_version,
        @legacy_composite_v2_migrated_at,
        @width_px, @height_px, @device_pixel_ratio,
        @byte_size, @sha256, @has_alpha, @family_id, @duplicated_from, @set_id, @set_index,
        0, NULL
      )
      RETURNING *`
    )
    .get(params) as CaptureRow;

  bumpAppStat(input.source_app_bundle_id, +1);
  notifyFamiliesChanged([inserted.family_id]);
  return { record: rowToRecord(inserted) };
}

/**
 * Update bundle convergence columns after a successful re-pack.
 * Called from `bundle-store.runRepack` once the new bundle has been
 * written; this advances `bundle_edits_version` to match the row's
 * `edits_version` at pack time. The doctor's mid-debounce recovery
 * rule (`edits_version > bundle_edits_version` means re-pack owed)
 * reads these columns to decide whether to re-pack on boot.
 *
 * Renamed from updateCaptureBundleAfterRepack's earlier signature in
 * migration 0004 — `bundle_overlays_version` → `bundle_edits_version`.
 * Same semantics work for both v1 (overlays) and v2 (layers); the
 * table being read is gated by `bundle_format_version`.
 */
export function updateCaptureBundleAfterRepack(
  captureId: string,
  fields: { bundle_modified_at: string; bundle_edits_version: number }
): void {
  const db = getDb();
  db.prepare(
    `UPDATE captures
     SET bundle_modified_at = @bundle_modified_at,
         bundle_edits_version = @bundle_edits_version
     WHERE id = @id`
  ).run({ id: captureId, ...fields });
}

export function updateCaptureBundlePath(captureId: string, bundlePath: string): void {
  const db = getDb();
  db.prepare(
    `UPDATE captures
     SET bundle_path = @bundle_path
     WHERE id = @id`
  ).run({ id: captureId, bundle_path: bundlePath });
}

/**
 * Count rows whose durable absolute path still points inside `root`, including
 * soft-deleted rows. Deleted rows matter: Restore moves their files back to
 * the original stored path, so switching roots while one exists would create
 * the same split library the sticky fallback is designed to avoid.
 *
 * Boundary-safe `substr` matching avoids LIKE wildcard escaping and prevents
 * `/Users/me/PwrSnap-old` from matching `/Users/me/PwrSnap`.
 */
export function countCapturePathReferencesUnder(
  root: string,
  platform: string = process.platform
): number {
  const db = getDb();
  if (platform === "win32") {
    registerCapturePathReferenceFunctions(db);
  }
  const bundlePredicate = capturePathReferencePredicate("bundle_path", platform);
  const flatPngPredicate = capturePathReferencePredicate("flat_png_path", platform);
  const legacyPredicate = capturePathReferencePredicate("legacy_src_path", platform);
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM captures
       WHERE (bundle_path IS NOT NULL AND ${bundlePredicate})
          OR (flat_png_path IS NOT NULL AND ${flatPngPredicate})
          OR (legacy_src_path IS NOT NULL AND ${legacyPredicate})`
    )
    .get({ prefix: capturePathReferencePrefix(root, platform) }) as { count: number };
  return row.count;
}

export function updateCaptureLegacySourcePath(captureId: string, legacySrcPath: string): void {
  const db = getDb();
  db.prepare(
    `UPDATE captures
     SET legacy_src_path = @legacy_src_path
     WHERE id = @id`
  ).run({ id: captureId, legacy_src_path: legacySrcPath });
}

/**
 * Update the canvas dimensions (width_px, height_px) of a capture and
 * bump its edits_version atomically. Returns the PREVIOUS dims so the
 * caller can stash them for undo. Returns null if no row matched.
 *
 * Used by `bundle:updateCanvasDimensions` for the v2-native crop op
 * (Option A from the v2-editor plan): cropping doesn't rewrite the
 * source raster bytes — it just shrinks the canvas the compositor
 * paints into. The next scheduled repack reads the new dims from
 * the captures row when building the bundle manifest.
 */
export function updateCaptureCanvasDimensions(
  captureId: string,
  fields: { widthPx: number; heightPx: number }
): { widthPx: number; heightPx: number } | null {
  const db = getDb();
  const tx = db.transaction((): { widthPx: number; heightPx: number } | null => {
    const row = db
      .prepare<[string], { width_px: number; height_px: number }>(
        `SELECT width_px, height_px FROM captures WHERE id = ?`
      )
      .get(captureId);
    if (row === undefined) return null;
    db.prepare<{
      id: string;
      width_px: number;
      height_px: number;
    }>(
      `UPDATE captures
          SET width_px = @width_px,
              height_px = @height_px,
              edits_version = edits_version + 1
        WHERE id = @id`
    ).run({
      id: captureId,
      width_px: fields.widthPx,
      height_px: fields.heightPx
    });
    return { widthPx: row.width_px, heightPx: row.height_px };
  });
  return tx();
}

export function getCaptureById(id: string): CaptureRecord | null {
  // prepareCached: this is the protocol resolver's per-media-fetch hot
  // path — don't re-plan the point lookup on every renderer request.
  const db = getDb();
  const row = prepareCached(db, "SELECT * FROM captures WHERE id = ?").get(id) as
    | CaptureRow
    | undefined;
  if (row === undefined) return null;
  const record = rowToRecord(row);
  if (record.kind === "video") {
    record.video = getVideoMetadata(record.id);
  }
  return record;
}

/**
 * Batched id-lookup. Returns rows in the SAME ORDER as the input
 * `ids` array — missing ids are silently dropped. Soft-deleted rows
 * (`deleted_at IS NOT NULL`) are returned by this function; callers
 * that want only live rows should filter the result themselves
 * (matches `getCaptureById` semantics — that returns the row even if
 * soft-deleted, the deletion is just a status flag).
 *
 * Pairs `WHERE id IN (?, ?, …)` for the captures table with a single
 * batched `listVideoMetadata` for any video rows in the result —
 * total 2 round-trips regardless of input size (vs. 2N for an N-id
 * `getCaptureById` loop).
 *
 * Used by `library:listByIds` to render an arbitrary capture set
 * (e.g. a sizzle project's scene list) without paying N point lookups.
 *
 * Throws `RangeError` if `ids.length > 999` — SQLite's default
 * `SQLITE_LIMIT_VARIABLE_NUMBER` is 999 and we'd silently start
 * losing trailing ids past that without the explicit check.
 */
export function getCapturesByIds(ids: readonly string[]): CaptureRecord[] {
  if (ids.length === 0) return [];
  // The validator layer caps at 500; defend in depth here against a
  // caller that bypasses the validator. SQLite's compile-time
  // SQLITE_LIMIT_VARIABLE_NUMBER is 999 (default); blowing past it
  // throws a confusing "too many SQL variables" error.
  if (ids.length > 999) {
    throw new RangeError(
      `getCapturesByIds: ${ids.length} ids exceeds SQLite parameter limit (999)`
    );
  }
  const db = getDb();
  const placeholders = ids.map(() => "?").join(", ");
  const rows = db
    .prepare(`SELECT * FROM captures WHERE id IN (${placeholders})`)
    .all(...ids) as CaptureRow[];
  // Map by id so we can return in input order. Rows from `IN` come
  // back in an arbitrary (typically rowid) order, NOT the input order.
  const byId = new Map<string, CaptureRow>();
  for (const row of rows) byId.set(row.id, row);

  // Single batched video-metadata fetch for any video rows in the
  // result set. Avoids N+1 the way the per-id loop would.
  const videoIds: string[] = [];
  for (const row of rows) {
    if (row.kind === "video") videoIds.push(row.id);
  }
  const videoById = listVideoMetadata(videoIds);

  const out: CaptureRecord[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (row === undefined) continue; // missing id — silently dropped
    const record = rowToRecord(row);
    if (record.kind === "video") {
      record.video = videoById.get(id) ?? null;
    }
    out.push(record);
  }
  return out;
}

/**
 * Keyset-paginated list. Cursor encodes the last (captured_at, id)
 * of the previous page; the new query requests rows strictly less
 * than that tuple (lexicographic — captured_at DESC, id DESC). When
 * `cursor` is omitted, returns the most-recent page.
 *
 * Index used: `idx_captures_recency (captured_at DESC, id DESC) WHERE
 * deleted_at IS NULL`. The tuple comparison `(captured_at, id) < (?, ?)`
 * is optimized into a range scan against this index by SQLite ≥3.15.
 * Confirm with EXPLAIN QUERY PLAN — if it ever falls back to SCAN,
 * rewrite to the disjunctive form `captured_at < ? OR (captured_at = ?
 * AND id < ?)`.
 */
export type ListCapturesArgs = {
  cursor?: LibraryCursor | undefined;
  limit?: number | undefined;
  appBundleId?: string | undefined;
  appBundleIds?: Array<string | null> | undefined;
  /** Negative source-app facet. Emits a `NOT (…)` clause alongside
   *  (not instead of) any positive filter. `null` entries exclude the
   *  "no source app" bucket. An empty array is a no-op. */
  excludeAppBundleIds?: ReadonlyArray<string | null> | undefined;
  includeDeleted?: boolean | undefined;
  /** Collapse live captures sharing a `set_id` into one representative row
   *  with `set_count` and `set_preview` attached when 2+ live members exist. */
  collapseSets?: boolean | undefined;
};

export type ListCapturesResult = {
  rows: CaptureRecord[];
  nextCursor: LibraryCursor | null;
};

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;

/**
 * Build the negative source-app clause for `excludeAppBundleIds`.
 * Exported for direct SQL-shape testing — the NULL handling here is
 * the whole reason this isn't a one-liner.
 *
 * SQL's three-valued logic makes the naive `source_app_bundle_id NOT
 * IN (…)` a trap: for a row with a NULL bundle id the expression
 * evaluates to NULL, which WHERE treats as false, so "everything
 * except Electron" would silently also drop every capture with no
 * source app. We therefore add an explicit `IS NULL` arm — unless the
 * caller passed `null` in the exclude list, which means they DID want
 * the no-source-app bucket gone, and the arm flips to `IS NOT NULL`.
 *
 * Returns `null` for an empty list (a no-op filter, not "exclude
 * everything"). Mutates `params` with the bound values.
 */
export function buildExcludeAppBundleClause(
  bundleIds: ReadonlyArray<string | null>,
  params: Record<string, unknown>,
  columnPrefix = ""
): string | null {
  const col = `${columnPrefix}source_app_bundle_id`;
  const placeholders: string[] = [];
  let excludesNullBundle = false;
  for (const [index, bundleId] of bundleIds.entries()) {
    if (bundleId === null) {
      excludesNullBundle = true;
      continue;
    }
    const key = `excludeAppBundleId${index}`;
    placeholders.push(`@${key}`);
    params[key] = bundleId;
  }
  if (placeholders.length === 0) {
    return excludesNullBundle ? `${col} IS NOT NULL` : null;
  }
  const notIn = `${col} NOT IN (${placeholders.join(", ")})`;
  return excludesNullBundle
    ? `(${col} IS NOT NULL AND ${notIn})`
    : `(${col} IS NULL OR ${notIn})`;
}

/**
 * Push the source-app facet predicates (positive ∧ negative) onto a
 * caller's `where` / `params`. Extracted from `listCaptures` so
 * `countCaptures` composes byte-identical predicates — a count that
 * disagreed with the list it labels would be worse than no count.
 *
 * The two facets compose conjunctively (include ∧ ¬exclude), though the
 * Library sidebar's facet model only ever sends one side at a time.
 */
function pushSourceAppFacetClauses(
  filter: {
    appBundleId?: string | undefined;
    appBundleIds?: ReadonlyArray<string | null> | undefined;
    excludeAppBundleIds?: ReadonlyArray<string | null> | undefined;
  },
  where: string[],
  params: Record<string, unknown>,
  columnPrefix = ""
): void {
  const col = `${columnPrefix}source_app_bundle_id`;
  const appBundleIds =
    filter.appBundleIds !== undefined
      ? filter.appBundleIds
      : filter.appBundleId !== undefined
      ? [filter.appBundleId]
      : undefined;
  if (appBundleIds !== undefined) {
    const exactBundleClauses: string[] = [];
    let includesNullBundle = false;
    for (const [index, bundleId] of appBundleIds.entries()) {
      if (bundleId === null) {
        includesNullBundle = true;
        continue;
      }
      const key = `appBundleId${index}`;
      exactBundleClauses.push(`${col} = @${key}`);
      params[key] = bundleId;
    }
    const bundleWhere = [
      ...exactBundleClauses,
      ...(includesNullBundle ? [`${col} IS NULL`] : [])
    ];
    where.push(bundleWhere.length > 0 ? `(${bundleWhere.join(" OR ")})` : "0 = 1");
  } else if (filter.appBundleId !== undefined) {
    where.push(`${col} = @appBundleId`);
    params.appBundleId = filter.appBundleId;
  }
  if (filter.excludeAppBundleIds !== undefined) {
    const excludeClause = buildExcludeAppBundleClause(
      filter.excludeAppBundleIds,
      params,
      columnPrefix
    );
    if (excludeClause !== null) where.push(excludeClause);
  }
}

export function buildListCapturesQuery(filter: ListCapturesArgs): {
  sql: string;
  params: Record<string, unknown>;
  limit: number;
} {
  const limit = Math.min(MAX_LIMIT, filter.limit ?? DEFAULT_LIMIT);
  const where: string[] = [];
  const params: Record<string, unknown> = { limit };
  const collapseSets = filter.collapseSets === true;
  const colPrefix = collapseSets ? "c." : "";

  if (!filter.includeDeleted) where.push(`${colPrefix}deleted_at IS NULL`);
  if (filter.cursor !== undefined) {
    where.push(`(${colPrefix}captured_at, ${colPrefix}id) < (@cursor_at, @cursor_id)`);
    params.cursor_at = filter.cursor.capturedAt;
    params.cursor_id = filter.cursor.id;
  }
  pushSourceAppFacetClauses(filter, where, params, colPrefix);

  if (collapseSets) {
    // Representative rule: among live rows matching the same filter and
    // sharing `set_id`, only the newest by `(captured_at DESC, id DESC)`
    // appears in the collapsed timeline. Every standalone row (`set_id IS NULL`)
    // and every soft-deleted row (`deleted_at IS NOT NULL`) passes through
    // untouched. Because `(captured_at, id)` is a strict total order, each
    // live set has exactly one representative, preserving O(log N) keyset
    // pagination against `idx_captures_recency` + `idx_captures_set_member`.
    const subWhere: string[] = [
      "s.set_id = c.set_id",
      "s.deleted_at IS NULL",
      "(s.captured_at, s.id) > (c.captured_at, c.id)"
    ];
    pushSourceAppFacetClauses(filter, subWhere, params, "s.");
    where.push(
      `(c.set_id IS NULL OR c.deleted_at IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM captures AS s WHERE ${subWhere.join(" AND ")}
      ))`
    );
  }

  const sql = collapseSets
    ? `SELECT c.* FROM captures AS c
        ${where.length > 0 ? "WHERE " + where.join(" AND ") : ""}
        ORDER BY c.captured_at DESC, c.id DESC
        LIMIT @limit`
    : `SELECT * FROM captures
        ${where.length > 0 ? "WHERE " + where.join(" AND ") : ""}
        ORDER BY captured_at DESC, id DESC
        LIMIT @limit`;

  return { sql, params, limit };
}

export function listCaptures(filter: ListCapturesArgs): ListCapturesResult {
  const db = getDb();
  const collapseSets = filter.collapseSets === true;
  const { sql, params, limit } = buildListCapturesQuery(filter);
  const rawRows = db.prepare(sql).all(params) as CaptureRow[];
  const rows = rawRows.map(rowToRecord);
  // Hydrate video metadata in one bulk query rather than N round-
  // trips. The Library list path goes through here and would otherwise
  // pay N×(SELECT) on every grid render when video captures appear.
  const videoIds = rows
    .filter((r) => r.kind === "video")
    .map((r) => r.id);
  if (videoIds.length > 0) {
    const meta = listVideoMetadata(videoIds);
    for (const r of rows) {
      if (r.kind === "video") {
        r.video = meta.get(r.id) ?? null;
      }
    }
  }
  if (collapseSets) {
    hydrateCollapsedSetSummaries(db, rows, filter);
  }
  const last = rows[rows.length - 1];
  const nextCursor: LibraryCursor | null =
    rows.length === limit && last !== undefined
      ? { capturedAt: last.captured_at, id: last.id }
      : null;
  return { rows, nextCursor };
}

/**
 * Hydrate `set_count` and up to 3 ordered `set_preview` descriptors for the
 * collapsed live sets appearing on one page of `listCaptures`:
 *   1. One batched `COUNT(*) GROUP BY set_id` (using `idx_captures_set_member`)
 *      returns at most `pageSize` rows — never `pageSize × groupSize`.
 *   2. For each multi-member set (`count >= 2`), a `LIMIT 3` seek against
 *      `idx_captures_set_preview` fetches only the 3 cover/stack thumbnails in
 *      display order with zero temp B-tree sort.
 * Single-member sets stay unwrapped (`set_count` and `set_preview` undefined).
 */
function hydrateCollapsedSetSummaries(
  db: ReturnType<typeof getDb>,
  rows: CaptureRecord[],
  filter: ListCapturesArgs
): void {
  const setIds = [
    ...new Set(
      rows
        .filter((row) => row.deleted_at === null && row.set_id != null)
        .map((row) => row.set_id!)
    )
  ];
  if (setIds.length === 0) return;

  const countParams: Record<string, unknown> = {};
  const placeholders = setIds.map((id, index) => {
    const key = `setId${index}`;
    countParams[key] = id;
    return `@${key}`;
  });
  const countWhere: string[] = [
    "deleted_at IS NULL",
    `set_id IN (${placeholders.join(", ")})`
  ];
  pushSourceAppFacetClauses(filter, countWhere, countParams);

  const countRows = db
    .prepare(
      `SELECT set_id, COUNT(*) AS cnt
         FROM captures
        WHERE ${countWhere.join(" AND ")}
        GROUP BY set_id`
    )
    .all(countParams) as Array<{ set_id: string; cnt: number }>;

  const countBySetId = new Map<string, number>();
  for (const entry of countRows) {
    if (entry.cnt >= 2) {
      countBySetId.set(entry.set_id, entry.cnt);
    }
  }
  if (countBySetId.size === 0) return;

  const previewBaseParams: Record<string, unknown> = {};
  const previewWhere: string[] = ["set_id = @setId", "deleted_at IS NULL"];
  pushSourceAppFacetClauses(filter, previewWhere, previewBaseParams);
  const previewStmt = db.prepare(
    `SELECT id, edits_version, kind, has_alpha
       FROM captures
      WHERE ${previewWhere.join(" AND ")}
      ORDER BY COALESCE(set_index, 2147483647) ASC,
               captured_at ASC,
               id ASC
      LIMIT 3`
  );

  const previewBySetId = new Map<
    string,
    Array<{ id: string; edits_version: number; kind: "image" | "video"; has_alpha: boolean }>
  >();
  for (const setId of countBySetId.keys()) {
    const previewRows = previewStmt.all({ ...previewBaseParams, setId }) as Array<{
      id: string;
      edits_version: number;
      kind: "image" | "video";
      has_alpha: number;
    }>;
    previewBySetId.set(
      setId,
      previewRows.map((member) => ({
        id: member.id,
        edits_version: member.edits_version,
        kind: member.kind,
        has_alpha: member.has_alpha === 1
      }))
    );
  }

  for (const row of rows) {
    if (row.deleted_at !== null || row.set_id == null) continue;
    const count = countBySetId.get(row.set_id);
    if (count !== undefined && count >= 2) {
      row.set_count = count;
      row.set_preview = previewBySetId.get(row.set_id) ?? [];
    }
  }
}

/**
 * Full-text + filter search across live captures. Feeds
 * `library:search` which feeds the Sizzle Composer agent's
 * `library_search` tool.
 *
 * Two query plans share one filter spec:
 *
 *   - `query` set → JOIN `capture_search_fts` (FTS5 virtual table
 *     populated by migration 0032), MATCH the sanitized query,
 *     extract `snippet(...)` for the matched fragment. Results default
 *     to FTS5 rank (relevance), with explicit chronological overrides.
 *   - `query` absent → no JOIN. Filter-only scan ordered by
 *     `captured_at DESC, id DESC` (newest first) unless explicitly
 *     ordered oldest-first.
 *
 * Soft-deleted rows are always excluded. Result hydrates video
 * metadata + per-row enrichment in two batched queries (same shape
 * as `listCaptures` for video, plus `listEnrichmentsByCaptureIds` for
 * enrichment).
 *
 * `limit` defaults to `SEARCH_DEFAULT_LIMIT` (100) and caps at
 * `SEARCH_MAX_LIMIT` (500). The agent should narrow its query rather
 * than paginate — there's no cursor.
 */
const SEARCH_DEFAULT_LIMIT = 100;
/** Hard cap on `searchCaptures` row count. Exported so the validator
 *  layer (`validateLibrarySearch`) can reference it instead of
 *  hard-coding `500` and silently drifting if the cap moves. */
export const SEARCH_MAX_LIMIT = 500;

export function searchCaptures(filter: CaptureSearchRequest): CaptureSearchResultRow[] {
  const db = getDb();
  const limit = Math.min(SEARCH_MAX_LIMIT, filter.limit ?? SEARCH_DEFAULT_LIMIT);
  const order = filter.order ?? (filter.query === undefined ? "newest" : "relevance");

  // Filter clauses applied to the captures table directly. Same shape
  // as listCaptures (deleted_at + appBundleIds) plus the new kinds /
  // dateRange / hasOcr.
  const where: string[] = ["captures.deleted_at IS NULL"];
  const params: Record<string, unknown> = { limit };

  if (filter.appBundleIds !== undefined) {
    // Explicit empty array means "from this set of zero apps" —
    // semantically match-nothing, not match-all. Push `0 = 1` so
    // the query short-circuits to zero rows. Without this, an
    // empty-array caller would silently see the entire library.
    if (filter.appBundleIds.length === 0) {
      where.push("0 = 1");
    } else {
      const exactClauses: string[] = [];
      let includesNullBundle = false;
      for (const [index, bundleId] of filter.appBundleIds.entries()) {
        if (bundleId === null) {
          includesNullBundle = true;
          continue;
        }
        const key = `appBundleId${index}`;
        exactClauses.push(`captures.source_app_bundle_id = @${key}`);
        params[key] = bundleId;
      }
      const bundleWhere = [
        ...exactClauses,
        ...(includesNullBundle ? ["captures.source_app_bundle_id IS NULL"] : [])
      ];
      // bundleWhere is guaranteed non-empty here (we entered the
      // else branch because length > 0), so the join always
      // produces at least one OR clause.
      where.push(`(${bundleWhere.join(" OR ")})`);
    }
  }
  if (filter.sourceAppNames !== undefined) {
    // Human-facing application filters intentionally use exact equality,
    // not FTS/prefix matching. Discovery returns these same source_app_name
    // values so an agent can reuse one without knowing a macOS bundle ID.
    if (filter.sourceAppNames.length === 0) {
      where.push("0 = 1");
    } else {
      const names = filter.sourceAppNames
        .map((name) => name.trim())
        .filter((name) => name.length > 0);
      if (names.length === 0) {
        where.push("0 = 1");
      } else {
        const placeholders = names.map((_, i) => `@sourceAppName${i}`).join(", ");
        for (const [index, name] of names.entries()) {
          params[`sourceAppName${index}`] = name;
        }
        where.push(`captures.source_app_name IN (${placeholders})`);
      }
    }
  }
  if (filter.tagFilter !== undefined) {
    // Match accepted content tags by their normalized label. This is an
    // exact equality filter (not an FTS/prefix match); `any` and `all`
    // intentionally have distinct SQL semantics.
    const labels = [...new Set(
      filter.tagFilter.labels
        .map(normalizeTagLabel)
        .filter((label) => label.length > 0)
    )];
    if (labels.length === 0) {
      where.push("0 = 1");
    } else {
      const placeholders = labels.map((_, i) => `@tagLabel${i}`).join(", ");
      for (const [index, label] of labels.entries()) {
        params[`tagLabel${index}`] = label;
      }
      const tagMatches = `
        FROM capture_tags
        JOIN tags ON tags.id = capture_tags.tag_id
        WHERE capture_tags.capture_id = captures.id
          AND tags.kind = 'content'
          AND tags.normalized_label IN (${placeholders})`;
      if (filter.tagFilter.match === "all") {
        params.tagFilterCount = labels.length;
        where.push(`(
          SELECT COUNT(DISTINCT tags.normalized_label)
          ${tagMatches}
        ) = @tagFilterCount`);
      } else {
        where.push(`EXISTS (SELECT 1 ${tagMatches})`);
      }
    }
  }
  if (filter.kinds !== undefined) {
    // Same match-nothing semantics as appBundleIds — explicit
    // empty array means the caller wants zero rows back.
    if (filter.kinds.length === 0) {
      where.push("0 = 1");
    } else {
      const placeholders = filter.kinds
        .map((_, i) => `@kind${i}`)
        .join(", ");
      for (const [i, kind] of filter.kinds.entries()) {
        params[`kind${i}`] = kind;
      }
      where.push(`captures.kind IN (${placeholders})`);
    }
  }
  if (filter.dateRange !== undefined) {
    where.push("captures.captured_at BETWEEN @date_start AND @date_end");
    params.date_start = filter.dateRange.start;
    params.date_end = filter.dateRange.end;
  }
  if (filter.hasOcr === true) {
    // The LEFT JOIN below is conditional — only the hasOcr filter
    // forces it because it's the only one that needs to read a
    // column from capture_enrichments. Inlined as EXISTS so the
    // ordering / snippet/rank logic stays simple.
    where.push(
      "EXISTS (SELECT 1 FROM capture_enrichments WHERE capture_enrichments.capture_id = captures.id AND capture_enrichments.ocr_text IS NOT NULL AND capture_enrichments.ocr_text != '')"
    );
  }

  // Build the SQL — two distinct shapes depending on whether `query`
  // is set. We keep them as parallel branches rather than parameterizing
  // because the query plans are genuinely different: FTS5-JOIN can order
  // by rank, while filter-only queries use chronological ordering.
  let captureRows: CaptureRow[];
  const snippetByCaptureId = new Map<string, string>();

  // Two paths share the query branch trigger: an explicit query
  // string ALWAYS goes through FTS5 (even if sanitization drops it
  // to empty — in which case buildFts5Query returns null and we
  // short-circuit to []). An undefined query goes through the
  // filter-only branch.
  if (filter.query !== undefined) {
    const fts5Query = buildFts5Query(filter.query);
    if (fts5Query === null) {
      // Query had no usable tokens after sanitization — return empty.
      // This includes the empty-string and pure-punctuation cases
      // that previously were caught by a separate trim() check; we
      // collapse to one decision point so the test can pin both
      // "empty input" and "only-junk input" via the same branch.
      return [];
    }
    params.fts5_query = fts5Query;
    const sql = `
      SELECT captures.*,
             snippet(capture_search_fts, -1, '[hit]', '[/hit]', '…', 12) AS match_snippet
        FROM capture_search_fts
        JOIN captures ON captures.id = capture_search_fts.capture_id
       WHERE capture_search_fts MATCH @fts5_query
         AND ${where.join(" AND ")}
       ORDER BY ${order === "relevance" ? "rank" : chronologicalOrderSql(order)}
       LIMIT @limit
    `;
    const rawRows = db.prepare(sql).all(params) as Array<
      CaptureRow & { match_snippet: string | null }
    >;
    captureRows = rawRows.map(({ match_snippet: _ignored, ...rest }) => rest);
    for (const row of rawRows) {
      if (row.match_snippet !== null) {
        snippetByCaptureId.set(row.id, row.match_snippet);
      }
    }
  } else {
    const sql = `
      SELECT captures.*
        FROM captures
       WHERE ${where.join(" AND ")}
       ORDER BY ${chronologicalOrderSql(order === "oldest" ? "oldest" : "newest")}
       LIMIT @limit
    `;
    captureRows = db.prepare(sql).all(params) as CaptureRow[];
  }

  // Hydrate — video metadata + enrichment in two bulk queries.
  const records = captureRows.map(rowToRecord);
  const videoIds = records.filter((r) => r.kind === "video").map((r) => r.id);
  if (videoIds.length > 0) {
    const meta = listVideoMetadata(videoIds);
    for (const r of records) {
      if (r.kind === "video") r.video = meta.get(r.id) ?? null;
    }
  }
  const enrichmentByCaptureId = listEnrichmentsByCaptureIds(records.map((r) => r.id));

  return records.map((record) => ({
    record,
    enrichment: enrichmentByCaptureId.get(record.id) ?? null,
    matchSnippet: snippetByCaptureId.get(record.id) ?? null
  }));
}

/**
 * Read the live-library facets an external agent needs to build precise,
 * reusable structured searches. Application names deliberately group by their
 * human display string; a bundle ID is returned only when that name maps to
 * exactly one known bundle among live captures.
 */
export function discoverCaptureSearchFacets(
  input: { limit?: number | undefined } = {}
): CaptureSearchDiscovery {
  const db = getDb();
  const limit = Math.min(SEARCH_MAX_LIMIT, input.limit ?? SEARCH_DEFAULT_LIMIT);
  const applications = db.prepare(
    `SELECT
       source_app_name AS name,
       CASE WHEN COUNT(DISTINCT source_app_bundle_id) = 1
         THEN MIN(source_app_bundle_id)
         ELSE NULL
       END AS bundleId,
       COUNT(*) AS count,
       MAX(captured_at) AS mostRecentCapturedAt
     FROM captures
     WHERE deleted_at IS NULL
       AND source_app_name IS NOT NULL
       AND TRIM(source_app_name) != ''
     GROUP BY source_app_name
     ORDER BY count DESC, mostRecentCapturedAt DESC, name ASC
     LIMIT @limit`
  ).all({ limit }) as Array<{
    name: string;
    bundleId: string | null;
    count: number;
    mostRecentCapturedAt: string;
  }>;
  const tags = db.prepare(
    `SELECT
       tags.label AS label,
       COUNT(*) AS count,
       MAX(captures.captured_at) AS mostRecentCapturedAt
     FROM capture_tags
     JOIN tags ON tags.id = capture_tags.tag_id
     JOIN captures ON captures.id = capture_tags.capture_id
     WHERE captures.deleted_at IS NULL
       AND tags.kind = 'content'
     GROUP BY tags.id
     ORDER BY count DESC, mostRecentCapturedAt DESC, label ASC
     LIMIT @limit`
  ).all({ limit }) as Array<{
    label: string;
    count: number;
    mostRecentCapturedAt: string;
  }>;
  return {
    applications: applications.map((application) => ({
      name: application.name,
      ...(application.bundleId === null ? {} : { bundleId: application.bundleId }),
      count: application.count,
      mostRecentCapturedAt: application.mostRecentCapturedAt
    })),
    tags
  };
}

function chronologicalOrderSql(order: "newest" | "oldest"): string {
  return order === "oldest"
    ? "captures.captured_at ASC, captures.id ASC"
    : "captures.captured_at DESC, captures.id DESC";
}

/**
 * Sanitize a user-supplied search query into an FTS5 MATCH expression.
 * Goal: prevent SQL injection / FTS5 parse errors from untrusted input
 * while preserving useful search semantics (substring + prefix match).
 *
 * Strategy:
 *
 *   1. SPLIT on the union of whitespace AND every character the
 *      `unicode61` tokenizer uses as a separator (punctuation,
 *      hyphens, slashes, etc.). This is the critical bit — the
 *      tokenizer indexes content "spotify-playlist" as separate
 *      tokens `spotify` + `playlist`, so a user query of
 *      "spotify-playlist" must ALSO split into the same two tokens
 *      to match. The previous version (split on whitespace, then
 *      strip `-` from inside tokens) produced "spotifyplaylist"
 *      which matched nothing.
 *   2. For each token, strip any remaining FTS5 metacharacters
 *      (double quotes, `*`, etc.) that would break MATCH parsing.
 *      This catches edge cases like a query already containing
 *      a literal quote.
 *   3. Skip tokens that end up empty after stripping (e.g. user
 *      typed pure punctuation that's NOT a separator, like emoji).
 *   4. Wrap each surviving token in double quotes (phrase-mode for
 *      safety) AND append a `*` for prefix matching ("telegram"
 *      matches "telegrams", "telegraph", etc.).
 *   5. Join with FTS5's implicit AND (whitespace).
 *
 * Returns `null` if no usable tokens survive — caller should treat
 * that as "empty result set" rather than dispatching a query.
 */
function buildFts5Query(raw: string): string | null {
  // Token separator: anything that's NOT a Unicode letter or digit.
  // This mirrors SQLite's `unicode61` tokenizer default behavior —
  // which treats sequences of letters + digits as tokens and every
  // other character (whitespace, punctuation, hyphens, emoji, …) as
  // a separator. Using the negative-Unicode-class split keeps query
  // tokenization in lockstep with content tokenization so a query
  // "spotify-playlist" produces ["spotify", "playlist"] — the same
  // shape the indexed content "Spotify-Playlist" was tokenized into.
  // The previous version (whitespace-split + strip `-` inside tokens)
  // produced "spotifyplaylist" which matched nothing.
  const tokens = raw
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return null;
  // Wrap each token as a quoted phrase + prefix wildcard:
  //   • `"…"` is FTS5 phrase mode — content inside is matched as a
  //     literal token, so any AND/OR/NOT or operator characters that
  //     somehow survived the split (shouldn't, but defense in depth)
  //     don't trigger the query parser.
  //   • `*` suffix is prefix matching — "telegram" matches
  //     "telegrams", "telegraph", etc.
  return tokens.map((token) => `"${token}"*`).join(" ");
}

/**
 * Soft-delete: set `deleted_at` to now and decrement `app_stats` for
 * the row's bundle. Caller (`source-store.moveSourceToTrash` or the
 * bundle-pair trash path) handles the file move. Wrapped in
 * db.transaction() so the invariant cannot drift on partial failure.
 *
 * Atomic ordering: DB write first, then file move — on crash, the file
 * is reachable via the record's path columns (legacy_src_path for
 * pre-bundle captures; bundle_path / flat_png_path for bundle captures)
 * but the row is soft-deleted, so library queries skip it.
 *
 * Idempotent: a second call on an already-deleted row is a no-op
 * (the WHERE deleted_at IS NULL clause filters it).
 */
export function softDeleteCapture(id: string): void {
  const db = getDb();
  db.transaction(() => {
    const row = db
      .prepare(
        "SELECT source_app_bundle_id, family_id FROM captures WHERE id = ? AND deleted_at IS NULL"
      )
      .get(id) as { source_app_bundle_id: string | null; family_id: string | null } | undefined;
    if (row === undefined) return; // already deleted or unknown id
    db.prepare("UPDATE captures SET deleted_at = datetime('now') WHERE id = ? AND deleted_at IS NULL").run(id);
    bumpAppStat(row.source_app_bundle_id, -1);
    notifyFamiliesChanged([row.family_id]);
  })();
}

/**
 * Inverse of softDeleteCapture: clear deleted_at so the row reappears
 * in live library queries, and re-increment the app_stats bucket.
 * Caller is responsible for moving the trash file back to its
 * original location (legacy_src_path for pre-bundle captures;
 * bundle_path / flat_png_path for bundle captures). Wrapped in
 * db.transaction() so the SUM(app_stats.count) == COUNT(live captures)
 * invariant cannot drift on partial failure.
 */
export function restoreCapture(id: string): void {
  const db = getDb();
  db.transaction(() => {
    const row = db
      .prepare(
        "SELECT source_app_bundle_id, family_id FROM captures WHERE id = ? AND deleted_at IS NOT NULL"
      )
      .get(id) as { source_app_bundle_id: string | null; family_id: string | null } | undefined;
    if (row === undefined) return; // already live or unknown id
    db.prepare("UPDATE captures SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL").run(id);
    bumpAppStat(row.source_app_bundle_id, +1);
    notifyFamiliesChanged([row.family_id]);
  })();
}

/**
 * Hard-delete: remove the row + cascade. Defensive — if the caller
 * forgot to soft-delete first, we still need to keep `app_stats` in
 * sync, so we read `(deleted_at, bundle_id)` and decrement only when
 * `deleted_at IS NULL` (the GC sweep path soft-deletes first, so
 * this branch fires only for unexpected callers; failing-loud is
 * not appropriate here because the row is going away anyway).
 */
export function hardDeleteCapture(id: string): void {
  const db = getDb();
  db.transaction(() => {
    const row = db
      .prepare("SELECT source_app_bundle_id, deleted_at, family_id FROM captures WHERE id = ?")
      .get(id) as
      | { source_app_bundle_id: string | null; deleted_at: string | null; family_id: string | null }
      | undefined;
    if (row === undefined) return;
    if (row.deleted_at === null) {
      bumpAppStat(row.source_app_bundle_id, -1);
    }
    // ON DELETE CASCADE removes the render_cache + layers rows.
    db.prepare("DELETE FROM captures WHERE id = ?").run(id);
    notifyFamiliesChanged([row.family_id]);
  })();
}

// ── app_stats maintenance ──────────────────────────────────────────

/**
 * UPSERT a delta into the app_stats bucket for `bundleId` (treating
 * NULL as its own bucket via COALESCE). Always called from inside
 * another `db.transaction()` so it composes safely with the captures
 * mutation that triggered it.
 *
 * Module-private — callers go through `insertCapture` /
 * `softDeleteCapture` / `hardDeleteCapture`.
 */
function bumpAppStat(bundleId: string | null, delta: number): void {
  const db = getDb();
  // The unique index is on COALESCE(source_app_bundle_id, ''), so we
  // can't use the standard ON CONFLICT shortcut on the column itself.
  // Two-statement UPSERT instead — cheap, both indexed.
  const updated = db
    .prepare(
      `UPDATE app_stats
         SET count = count + @delta
       WHERE COALESCE(source_app_bundle_id, '') = COALESCE(@bundleId, '')`
    )
    .run({ bundleId, delta });
  if (updated.changes === 0) {
    // First time we see this bundle — insert with `delta` (which is
    // +1 in the only call site that can create a new bucket). On a
    // negative delta into an unknown bucket, `count >= 0` would fire,
    // which is the right behavior (decrement of a non-existent
    // bucket is a logic bug worth surfacing).
    db.prepare(
      "INSERT INTO app_stats (source_app_bundle_id, count) VALUES (@bundleId, @delta)"
    ).run({ bundleId, delta });
  }
}

/**
 * Read the denormalized per-app counts plus a representative display
 * name. Returned in the head-page response of `library:list` so the
 * sidebar binds without a separate round-trip. The display name comes
 * from the latest live capture in the bucket that has a non-empty
 * OS-supplied `source_app_name`; this keeps labels correct even when
 * all rows for the bucket are outside the first keyset page.
 */
export function getAppStats(): LibraryAppStat[] {
  const db = getDb();
  const rows = db
    .prepare(
      `WITH latest_names AS (
         SELECT bundleKey, source_app_name
         FROM (
           SELECT
             COALESCE(source_app_bundle_id, '') AS bundleKey,
             source_app_name,
             ROW_NUMBER() OVER (
               PARTITION BY COALESCE(source_app_bundle_id, '')
               ORDER BY captured_at DESC, id DESC
             ) AS rn
           FROM captures
           WHERE deleted_at IS NULL
             AND source_app_name IS NOT NULL
             AND source_app_name != ''
         )
         WHERE rn = 1
       )
       SELECT
         s.source_app_bundle_id AS bundleId,
         s.count AS count,
         n.source_app_name AS sourceAppName
       FROM app_stats s
       LEFT JOIN latest_names n
         ON n.bundleKey = COALESCE(s.source_app_bundle_id, '')
       ORDER BY s.count DESC`
    )
    .all() as Array<{ bundleId: string | null; count: number; sourceAppName: string | null }>;
  return rows;
}

/** Total live row count derived from `app_stats`. No COUNT(*). */
export function getTotalLive(): number {
  const db = getDb();
  const row = db
    .prepare("SELECT COALESCE(SUM(count), 0) AS total FROM app_stats")
    .get() as { total: number };
  return row.total;
}

/**
 * Live capture count per kind, for the Library sidebar's Types rows.
 *
 * Deliberately NOT denormalized into `app_stats`. That table carries an
 * incremental-maintenance invariant (see the module header) that every
 * insert / soft-delete / restore path has to honor; adding a `kind`
 * dimension would widen that contract for a query measured at ~3ms warm
 * over a 3.7k-row library. A kind with no live captures is simply
 * absent from the result — callers default to 0.
 */
export function getKindStats(): LibraryKindStat[] {
  const db = getDb();
  const rows = prepareCached(
    db,
    `SELECT kind, COUNT(*) AS count
     FROM captures
     WHERE deleted_at IS NULL
     GROUP BY kind`
  ).all() as Array<{ kind: "image" | "video"; count: number }>;
  return rows;
}

/**
 * Soft-deleted row count, for the sidebar's Trash row. The renderer
 * partitions trash out of the same keyset window it uses for live rows,
 * so its own `records.filter(deleted).length` only ever sees the loaded
 * pages. Served by `idx_captures_deleted_at`.
 */
export function getTrashTotal(): number {
  const db = getDb();
  const row = prepareCached(
    db,
    "SELECT COUNT(*) AS total FROM captures WHERE deleted_at IS NOT NULL"
  ).get() as { total: number };
  return row.total;
}

/**
 * Exact count of captures matching a composed sidebar filter. Backs
 * `library:counts`; see that verb's protocol doc for why the renderer
 * cannot answer this from its loaded rows.
 *
 * Predicate composition is shared with `listCaptures` via
 * `pushSourceAppFacetClauses`, so the count and the grid it labels can
 * never disagree about what a source-app facet means.
 */
export function countCaptures(filter: LibraryCountsRequest): number {
  const db = getDb();
  const where: string[] = [];
  const params: Record<string, unknown> = {};

  where.push(filter.scope === "trash" ? "deleted_at IS NOT NULL" : "deleted_at IS NULL");

  // `captured_at` is stored as ISO-8601 UTC, so a lexicographic
  // comparison IS a chronological one (same assumption the keyset
  // cursor in listCaptures relies on). The upper bound is EXCLUSIVE so
  // a caller can express a day as [midnight, next midnight) without
  // having to name the last representable instant of the day.
  if (filter.capturedAtStart !== undefined) {
    where.push("captured_at >= @capturedAtStart");
    params.capturedAtStart = filter.capturedAtStart;
  }
  if (filter.capturedAtEnd !== undefined) {
    where.push("captured_at < @capturedAtEnd");
    params.capturedAtEnd = filter.capturedAtEnd;
  }

  // Absent = both kinds. An explicitly empty array is "no kinds
  // selected" and must count zero — see LibraryCountsRequest.kinds.
  // Branch on DISTINCT kinds, not array length: `["image", "image"]`
  // is a legal value of the parameter type, and reading its length as
  // "both kinds" would drop the predicate and silently count the whole
  // library. (The bus validator de-duplicates, but this function is
  // exported and must not depend on that.)
  if (filter.kinds !== undefined) {
    const kinds = [...new Set(filter.kinds)];
    if (kinds.length === 0) return 0;
    if (kinds.length === 1) {
      where.push("kind = @kind");
      params.kind = kinds[0];
    }
  }

  pushSourceAppFacetClauses(filter, where, params);

  const row = db
    .prepare(`SELECT COUNT(*) AS total FROM captures WHERE ${where.join(" AND ")}`)
    .get(params) as { total: number };
  return row.total;
}

/**
 * Reconciliation. Recompute `app_stats` from the live captures table
 * and overwrite. Cheap (one indexed scan + bulk insert via UPSERT).
 * Called from a hidden "Repair stats" dev tray entry and on startup
 * if the dev-only invariant self-check fires (db.ts).
 */
export function recomputeAppStats(): void {
  const db = getDb();
  db.transaction(() => {
    db.exec("DELETE FROM app_stats");
    db.exec(
      `INSERT INTO app_stats (source_app_bundle_id, count)
       SELECT source_app_bundle_id, COUNT(*)
       FROM captures
       WHERE deleted_at IS NULL
       GROUP BY source_app_bundle_id`
    );
  })();
}

/** Every currently-soft-deleted capture id. Used by Empty-Trash. */
export function listSoftDeletedIds(): string[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT id FROM captures WHERE deleted_at IS NOT NULL")
    .all() as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

/**
 * IDs of captures soft-deleted long enough to physically remove. Used
 * by the boot-time GC sweep.
 */
export function listExpiredTrash(maxAgeDays: number): string[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id FROM captures
       WHERE deleted_at IS NOT NULL
         AND deleted_at < datetime('now', @offset)`
    )
    .all({ offset: `-${maxAgeDays} days` }) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}
