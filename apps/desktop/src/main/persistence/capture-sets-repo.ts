// Capture sets (Library groups) — captures sharing a `set_id` (migration 0040).
//
// Captures created together from Burst Review ("Keep as group"), Multi-pick
// Separate, or Cart ("Save as group") share one opaque `set_id` and carry
// their 0-based display order in `set_index`. Neither column is a foreign key,
// so trashing or purging any member leaves the remaining members intact.
//
// Both fields are mirrored into every bundle manifest (`manifestSet()` in
// bundle-store.ts) and recovered on `.pwrsnap` import and boot maintenance so
// a rebuilt SQLite index preserves groups.

import { nanoid } from "nanoid";
import type { BundleManifestV2, CaptureRecord } from "@pwrsnap/shared";

import { getMainLogger } from "../log";
import { getCapturesByIds } from "./captures-repo";
import { getDb } from "./db";

const log = getMainLogger("pwrsnap:capture-sets");

export type SetClaim = {
  setId: string | null;
  setIndex: number | null;
};

export type SetRepairOutcome =
  /** Nothing to do: the manifest carries no set, or the row already agrees. */
  | { status: "unchanged" }
  /** At least one empty set column was filled from the manifest. */
  | { status: "repaired" }
  /** The row has unpacked edits (`edits_version > bundle_edits_version`), so
   *  the manifest is stale and must be repacked instead of restoring from it. */
  | { status: "repack-owed" }
  /** The row and manifest hold different set values. The row was kept. */
  | { status: "conflict" };

/**
 * Normalize a manifest's set claim. A `set_index` without a `set_id` is
 * malformed and dropped.
 */
export function setClaimFromManifest(
  manifest: Pick<BundleManifestV2, "set_id" | "set_index">
): SetClaim {
  const setId = typeof manifest.set_id === "string" && manifest.set_id.length > 0
    ? manifest.set_id
    : null;
  if (setId === null) {
    return { setId: null, setIndex: null };
  }
  const setIndex =
    typeof manifest.set_index === "number" &&
    Number.isInteger(manifest.set_index) &&
    manifest.set_index >= 0
      ? manifest.set_index
      : null;
  return { setId, setIndex };
}

/**
 * Fill lost `set_id` / `set_index` columns on a capture row from its bundle
 * manifest. Never overwrites a non-null value the row already holds — where DB
 * and manifest disagree, the database wins and the disagreement is logged.
 */
export function repairCaptureSetFromManifest(
  captureId: string,
  manifest: Pick<BundleManifestV2, "capture_id" | "set_id" | "set_index">
): SetRepairOutcome {
  if (manifest.capture_id !== captureId) return { status: "unchanged" };
  const claim = setClaimFromManifest(manifest);
  if (claim.setId === null) return { status: "unchanged" };

  const db = getDb();
  return db.transaction((): SetRepairOutcome => {
    const row = db
      .prepare<
        [string],
        {
          set_id: string | null;
          set_index: number | null;
          edits_version: number;
          bundle_edits_version: number;
        }
      >(
        "SELECT set_id, set_index, edits_version, bundle_edits_version FROM captures WHERE id = ?"
      )
      .get(captureId);
    if (row === undefined) return { status: "unchanged" };

    // A DB row with `edits_version > bundle_edits_version` has an unpacked
    // mutation (such as ungrouping or detaching from a set whose debounced
    // repack was cancelled on quit). Never resurrect the stale manifest's
    // set_id — schedule a repack so the bundle converges to the database.
    if (row.edits_version > row.bundle_edits_version) {
      return { status: "repack-owed" };
    }

    const setIdAgrees = row.set_id === null || row.set_id === claim.setId;
    const setIndexAgrees =
      row.set_index === null ||
      claim.setIndex === null ||
      row.set_index === claim.setIndex;
    if (!setIdAgrees || !setIndexAgrees) {
      log.warn("capture set: database and manifest disagree; keeping the database", {
        captureId,
        dbSetId: row.set_id,
        dbSetIndex: row.set_index,
        manifestSetId: claim.setId,
        manifestSetIndex: claim.setIndex
      });
      return { status: "conflict" };
    }

    const nextSetId = row.set_id ?? claim.setId;
    const nextSetIndex = row.set_index ?? claim.setIndex;
    if (nextSetId === row.set_id && nextSetIndex === row.set_index) {
      return { status: "unchanged" };
    }

    db.prepare("UPDATE captures SET set_id = ?, set_index = ? WHERE id = ?").run(
      nextSetId,
      nextSetIndex,
      captureId
    );
    log.info("capture set restored from bundle manifest", {
      captureId,
      setId: nextSetId,
      setIndex: nextSetIndex,
      filledSetId: row.set_id === null,
      filledSetIndex: row.set_index === null && nextSetIndex !== null
    });
    return { status: "repaired" };
  })();
}

/**
 * Members of one capture set in display order (`set_index ASC`, then
 * chronological order for tie-breaking / legacy null indexes). Live-only by
 * default; pass `includeDeleted: true` to inspect trashed members too.
 */
export function listSetMembers(
  setId: string,
  options: { includeDeleted?: boolean } = {}
): CaptureRecord[] {
  const deletedClause = options.includeDeleted ? "" : "AND deleted_at IS NULL";
  const ids = (
    getDb()
      .prepare(
        `SELECT id FROM captures
          WHERE set_id = ?
            ${deletedClause}
          ORDER BY COALESCE(set_index, 2147483647) ASC, captured_at ASC, id ASC`
      )
      .all(setId) as Array<{ id: string }>
  ).map((row) => row.id);
  return ids.length === 0 ? [] : getCapturesByIds(ids);
}

/**
 * Group 2+ live captures under a new shared `set_id` with 0-based `set_index`
 * matching the deduplicated input order. Returns null when fewer than 2 live
 * captures match. Any previous set left with a single total member (no other
 * live or trashed siblings) is unwrapped so it becomes a plain snap cleanly.
 */
export function createCaptureSet(
  captureIds: readonly string[]
): { setId: string; captureIds: string[]; updatedIds: string[] } | null {
  const deduped = [...new Set(captureIds)];
  if (deduped.length < 2) return null;

  const db = getDb();
  return db.transaction(() => {
    const placeholders = deduped.map(() => "?").join(", ");
    const existing = db
      .prepare(
        `SELECT id, set_id FROM captures
          WHERE id IN (${placeholders})
            AND deleted_at IS NULL`
      )
      .all(...deduped) as Array<{ id: string; set_id: string | null }>;
    const byId = new Map(existing.map((row) => [row.id, row]));
    const liveIds = deduped.filter((id) => byId.has(id));
    if (liveIds.length < 2) return null;

    const affectedOldSets = new Set<string>();
    for (const id of liveIds) {
      const oldSetId = byId.get(id)?.set_id ?? null;
      if (oldSetId !== null) affectedOldSets.add(oldSetId);
    }

    const setId = nanoid(16);
    const updateStmt = db.prepare(
      "UPDATE captures SET set_id = ?, set_index = ?, edits_version = edits_version + 1 WHERE id = ? AND deleted_at IS NULL"
    );
    for (const [index, id] of liveIds.entries()) {
      updateStmt.run(setId, index, id);
    }

    const updatedIds = [...liveIds];
    for (const oldSetId of affectedOldSets) {
      const unwrapped = unwrapSingletonSetInTx(db, oldSetId);
      if (unwrapped !== null) updatedIds.push(unwrapped);
    }

    return { setId, captureIds: liveIds, updatedIds };
  })();
}

/**
 * Detach one capture from its group without trashing it. Leaves remaining
 * members intact; if only one member remains in that set overall, unwraps that
 * sole remaining member to a plain snap as well.
 */
export function removeCaptureFromSet(captureId: string): {
  setId: string | null;
  remainingCount: number;
  unwrappedCaptureId: string | null;
  updatedIds: string[];
} {
  const db = getDb();
  return db.transaction(() => {
    const row = db
      .prepare<[string], { set_id: string | null }>(
        "SELECT set_id FROM captures WHERE id = ? AND deleted_at IS NULL"
      )
      .get(captureId);
    if (row === undefined || row.set_id === null) {
      return { setId: null, remainingCount: 0, unwrappedCaptureId: null, updatedIds: [] };
    }
    const setId = row.set_id;
    db.prepare(
      "UPDATE captures SET set_id = NULL, set_index = NULL, edits_version = edits_version + 1 WHERE id = ?"
    ).run(captureId);
    const updatedIds = [captureId];
    const unwrappedCaptureId = unwrapSingletonSetInTx(db, setId);
    if (unwrappedCaptureId !== null) {
      updatedIds.push(unwrappedCaptureId);
    }
    const remaining = db
      .prepare<[string], { count: number }>(
        "SELECT COUNT(*) AS count FROM captures WHERE set_id = ? AND deleted_at IS NULL"
      )
      .get(setId)?.count ?? 0;
    return {
      setId,
      remainingCount: remaining,
      unwrappedCaptureId,
      updatedIds
    };
  })();
}

/**
 * Dissolve a group by clearing `set_id` and `set_index` on all live members.
 */
export function ungroupCaptureSet(setId: string): { captureIds: string[] } {
  const db = getDb();
  return db.transaction(() => {
    const rows = db
      .prepare<[string], { id: string }>(
        `SELECT id FROM captures
          WHERE set_id = ?
            AND deleted_at IS NULL
          ORDER BY COALESCE(set_index, 2147483647) ASC, captured_at ASC, id ASC`
      )
      .all(setId);
    if (rows.length === 0) return { captureIds: [] };
    db.prepare(
      "UPDATE captures SET set_id = NULL, set_index = NULL, edits_version = edits_version + 1 WHERE set_id = ? AND deleted_at IS NULL"
    ).run(setId);
    return { captureIds: rows.map((row) => row.id) };
  })();
}

/**
 * If `setId` now has exactly one member left across the entire table (no other
 * live or trashed siblings), clear its `set_id` / `set_index` so it unwraps
 * permanently to a plain snap. When a trashed sibling still exists, keep the
 * live member's `set_id` so restoring the trashed sibling reforms the group
 * (while `listCaptures` still renders a 1-live-member set as a plain snap).
 */
function unwrapSingletonSetInTx(
  db: ReturnType<typeof getDb>,
  setId: string
): string | null {
  const members = db
    .prepare<[string], { id: string; deleted_at: string | null }>(
      "SELECT id, deleted_at FROM captures WHERE set_id = ?"
    )
    .all(setId);
  if (members.length !== 1) return null;
  const sole = members[0]!;
  if (sole.deleted_at !== null) return null;
  db.prepare(
    "UPDATE captures SET set_id = NULL, set_index = NULL, edits_version = edits_version + 1 WHERE id = ?"
  ).run(sole.id);
  return sole.id;
}
