// Property, model, query-plan, and manifest-recovery tests for Library Groups / Sets (`set_id`).
//
// Proves against a real SQLite database (with all migrations applied) and real v2 `.pwrsnap` bundles:
//   1. Group collapse & keyset pagination stability: paginating `listCaptures({ collapseSets: true })`
//      at any page size and filter produces the exact oracle result — one card per live set (represented
//      by its newest matching live member), accurate `set_count`, `set_preview` ordered by `set_index`,
//      single-live-member sets unwrapped, trashed rows never collapsed, zero duplicates or omissions.
//   2. Query plan: collapsed `listCaptures` uses `idx_captures_recency` + covering `idx_captures_set_member`
//      with zero `USE TEMP B-TREE FOR ORDER BY`.
//   3. Model test (`fc.commands`): arbitrary sequences of `createCaptureSet`, `softDeleteCapture`,
//      `restoreCapture`, `hardDeleteCapture`, `removeCaptureFromSet`, and `ungroupCaptureSet` always
//      agree with a pure reference model — including 2→1 unwrap on detach/trash and Undo restore
//      reforming the group.
//   4. Manifest mirroring & recovery: `set_id` and `set_index` survive v2 `.pwrsnap` import and are
//      repaired by `runBundleFilenameMaintenanceOnBoot()` if SQLite columns are cleared, while DB
//      conflicts are preserved and counted rather than overwritten.

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import fc from "fast-check";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { BundleDocumentV2, BundleManifestV2, CaptureRecord, LibraryCursor } from "@pwrsnap/shared";

const mocks = vi.hoisted(() => ({
  db: null as Database.Database | null,
  dataRoot: "",
  capturesRoot: "",
  scheduledRepacks: [] as string[]
}));

vi.mock("../db", () => ({
  getDb: (): Database.Database => {
    if (mocks.db === null) throw new Error("test db not initialized");
    return mocks.db;
  }
}));

vi.mock("../paths", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../paths")>()),
  getDataRoot: () => mocks.dataRoot,
  getDurableCapturesRoots: () => [{ kind: "override" as const, path: mocks.capturesRoot }]
}));

vi.mock("../../capture/capture-storage-gate", () => ({
  runWithCapturesDirFallback: async <T>(operation: (root: string) => Promise<T>): Promise<T> =>
    operation(mocks.capturesRoot)
}));

vi.mock("../bundle-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../bundle-store")>();
  return {
    ...actual,
    scheduleRepack: (captureId: string) => {
      mocks.scheduledRepacks.push(captureId);
    }
  };
});

vi.mock("../../log", () => ({
  getMainLogger: () => ({
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined
  })
}));

const {
  buildListCapturesQuery,
  insertCapture,
  listCaptures,
  softDeleteCapture,
  restoreCapture,
  hardDeleteCapture,
  getCaptureById
} = await import("../captures-repo");
const {
  createCaptureSet,
  listSetMembers,
  removeCaptureFromSet,
  ungroupCaptureSet
} = await import("../capture-sets-repo");
const { packBundleV2 } = await import("../bundle-store");
const { runBundleFilenameMaintenanceOnBoot } = await import("../bundle-filename-maintenance");
const { importPwrsnapBundle } = await import("../../import/pwrsnap-import-service");
const { validatePwrsnapBundleBytes } = await import("../../import/pwrsnap-import-reader");

const MIGRATIONS_DIR = join(__dirname, "..", "migrations");
let workDir: string | null = null;

function applyMigrations(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d{4}_.+\.sql$/.test(name))
    .sort();
  for (const file of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    const needsFkOff = sql.startsWith("-- @no-foreign-keys");
    if (needsFkOff) db.pragma("foreign_keys = OFF");
    try {
      db.exec(sql);
    } finally {
      if (needsFkOff) db.pragma("foreign_keys = ON");
    }
  }
}

let migratedTemplateBuffer: Buffer | null = null;

function getMigratedTemplateBuffer(): Buffer {
  if (migratedTemplateBuffer !== null) return migratedTemplateBuffer;
  const db = new Database(":memory:");
  try {
    db.pragma("foreign_keys = ON");
    applyMigrations(db);
    migratedTemplateBuffer = db.serialize();
    return migratedTemplateBuffer;
  } finally {
    db.close();
  }
}

function resetDb(): Database.Database {
  mocks.db?.close();
  const db = new Database(getMigratedTemplateBuffer());
  db.pragma("foreign_keys = ON");
  mocks.db = db;
  return db;
}

beforeEach(() => {
  mocks.scheduledRepacks = [];
  resetDb();
});

afterEach(async () => {
  mocks.db?.close();
  mocks.db = null;
  if (workDir !== null) {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    workDir = null;
  }
});

type SeedCapture = {
  id: string;
  capturedAt: string;
  sourceAppBundleId: string | null;
  hasAlpha?: boolean;
  setId: string | null;
  setIndex: number | null;
  deletedAt: string | null;
};

function seedRow(row: SeedCapture): void {
  insertCapture({
    id: row.id,
    kind: "image",
    captured_at: row.capturedAt,
    legacy_src_path: null,
    bundle_path: `/tmp/${row.id}.pwrsnap`,
    flat_png_path: null,
    bundle_format_version: 2,
    width_px: 100,
    height_px: 80,
    device_pixel_ratio: 2,
    byte_size: 1000,
    sha256: `sha-${row.id}`,
    source_app_bundle_id: row.sourceAppBundleId,
    source_app_name: row.sourceAppBundleId,
    source_window_title: null,
    has_alpha: row.hasAlpha ?? false,
    set_id: row.setId,
    set_index: row.setIndex
  });
  if (row.deletedAt !== null) {
    mocks.db!.prepare("UPDATE captures SET deleted_at = ? WHERE id = ?").run(row.deletedAt, row.id);
  }
}

/** Pure JS oracle for `listCaptures({ collapseSets: true, includeDeleted, appBundleIds, excludeAppBundleIds })`. */
function oracleCollapse(
  rows: readonly SeedCapture[],
  opts: {
    includeDeleted: boolean;
    appBundleIds?: ReadonlyArray<string | null> | undefined;
    excludeAppBundleIds?: ReadonlyArray<string | null> | undefined;
  }
): Array<{ id: string; setCount?: number; previewIds?: string[] }> {
  const matching = rows.filter((r) => {
    if (!opts.includeDeleted && r.deletedAt !== null) return false;
    if (opts.appBundleIds !== undefined) {
      if (!opts.appBundleIds.includes(r.sourceAppBundleId)) return false;
    }
    if (opts.excludeAppBundleIds !== undefined && opts.excludeAppBundleIds.length > 0) {
      if (opts.excludeAppBundleIds.includes(r.sourceAppBundleId)) return false;
    }
    return true;
  });

  // Group matching LIVE rows by set_id.
  const liveBySet = new Map<string, SeedCapture[]>();
  for (const r of matching) {
    if (r.deletedAt === null && r.setId !== null) {
      const list = liveBySet.get(r.setId) ?? [];
      list.push(r);
      liveBySet.set(r.setId, list);
    }
  }

  // Representative for each live set is its MAX(captured_at, id).
  const repBySet = new Map<string, SeedCapture>();
  for (const [setId, members] of liveBySet) {
    const sorted = [...members].sort((a, b) =>
      a.capturedAt !== b.capturedAt
        ? b.capturedAt.localeCompare(a.capturedAt)
        : b.id.localeCompare(a.id)
    );
    repBySet.set(setId, sorted[0]!);
  }

  // Keep standalone rows, trashed rows (never collapsed), and each live set's representative.
  const kept = matching.filter((r) => {
    if (r.deletedAt !== null || r.setId === null) return true;
    return repBySet.get(r.setId)?.id === r.id;
  });

  // Order by (captured_at DESC, id DESC).
  kept.sort((a, b) =>
    a.capturedAt !== b.capturedAt
      ? b.capturedAt.localeCompare(a.capturedAt)
      : b.id.localeCompare(a.id)
  );

  return kept.map((r) => {
    if (r.deletedAt !== null || r.setId === null) return { id: r.id };
    const members = liveBySet.get(r.setId) ?? [];
    if (members.length < 2) return { id: r.id };
    const ordered = [...members].sort((a, b) => {
      const ai = a.setIndex ?? 2147483647;
      const bi = b.setIndex ?? 2147483647;
      if (ai !== bi) return ai - bi;
      if (a.capturedAt !== b.capturedAt) return a.capturedAt.localeCompare(b.capturedAt);
      return a.id.localeCompare(b.id);
    });
    return {
      id: r.id,
      setCount: members.length,
      previewIds: ordered.slice(0, 3).map((m) => m.id)
    };
  });
}

function paginateCollapsed(opts: {
  includeDeleted: boolean;
  appBundleIds?: Array<string | null> | undefined;
  excludeAppBundleIds?: ReadonlyArray<string | null> | undefined;
  limit: number;
}): CaptureRecord[] {
  const out: CaptureRecord[] = [];
  let cursor: LibraryCursor | undefined;
  let pages = 0;
  for (;;) {
    pages += 1;
    expect(pages).toBeLessThan(100);
    const page = listCaptures({
      limit: opts.limit,
      includeDeleted: opts.includeDeleted,
      collapseSets: true,
      ...(opts.appBundleIds === undefined ? {} : { appBundleIds: opts.appBundleIds }),
      ...(opts.excludeAppBundleIds === undefined
        ? {}
        : { excludeAppBundleIds: opts.excludeAppBundleIds }),
      ...(cursor === undefined ? {} : { cursor })
    });
    out.push(...page.rows);
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  return out;
}

describe("Library Groups / Sets — collapse & keyset pagination property", () => {
  test("collapsed keyset pagination matches the pure oracle at every page size and filter", () => {
    const appArb = fc.constantFrom<string | null>(null, "com.example.alpha", "com.example.beta");
    const setArb = fc.constantFrom<string | null>(null, "set_aaaaaaaa", "set_bbbbbbbb", "set_cccccccc");
    const appSubsetArb = fc.option(
      fc.uniqueArray(appArb, { minLength: 0, maxLength: 3 }),
      { nil: undefined }
    );
    const itemArb = fc.record({
      // Deliberately small timestamp pool to exercise tie-breaking on `id`!
      tsOffset: fc.integer({ min: 0, max: 6 }),
      sourceAppBundleId: appArb,
      setId: setArb,
      setIndex: fc.option(fc.integer({ min: 0, max: 10 }), { nil: null }),
      deleted: fc.boolean()
    });

    fc.assert(
      fc.property(
        fc.array(itemArb, { minLength: 1, maxLength: 24 }),
        fc.boolean(),
        appSubsetArb,
        appSubsetArb,
        fc.integer({ min: 1, max: 7 }),
        (specs, includeDeleted, appBundleIds, excludeAppBundleIds, pageSize) => {
          resetDb();
          const rows: SeedCapture[] = specs.map((spec, idx) => ({
            id: `cap_${String(idx).padStart(3, "0")}`,
            capturedAt: new Date(Date.UTC(2026, 10, 20, 12, 0, spec.tsOffset)).toISOString(),
            sourceAppBundleId: spec.sourceAppBundleId,
            setId: spec.setId,
            setIndex: spec.setId === null ? null : spec.setIndex,
            deletedAt: spec.deleted ? "2026-11-21T00:00:00.000Z" : null
          }));
          for (const row of rows) seedRow(row);

          const actual = paginateCollapsed({
            includeDeleted,
            ...(appBundleIds === undefined ? {} : { appBundleIds }),
            ...(excludeAppBundleIds === undefined ? {} : { excludeAppBundleIds }),
            limit: pageSize
          });
          const expected = oracleCollapse(rows, {
            includeDeleted,
            appBundleIds,
            excludeAppBundleIds
          });

          const projected = actual.map((r) => ({
            id: r.id,
            ...(r.set_count === undefined ? {} : { setCount: r.set_count }),
            ...(r.set_preview === undefined
              ? {}
              : { previewIds: r.set_preview.map((p) => p.id) })
          }));
          expect(projected).toEqual(expected);
          // No duplicate ids across pages.
          expect(new Set(actual.map((r) => r.id)).size).toBe(actual.length);
        }
      ),
      { numRuns: 120 }
    );
  }, 20_000);

  test("set_preview preserves has_alpha for each preview item and listSetMembers uses index without temp B-tree sort", () => {
    seedRow({
      id: "cap_alpha_0",
      capturedAt: "2026-11-20T12:00:00.000Z",
      sourceAppBundleId: null,
      hasAlpha: true,
      setId: "set_alpha_test",
      setIndex: 0,
      deletedAt: null
    });
    seedRow({
      id: "cap_alpha_1",
      capturedAt: "2026-11-20T12:00:01.000Z",
      sourceAppBundleId: null,
      hasAlpha: false,
      setId: "set_alpha_test",
      setIndex: 1,
      deletedAt: null
    });

    const page = listCaptures({ collapseSets: true, limit: 10 });
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]!.set_preview).toEqual([
      { id: "cap_alpha_0", edits_version: 0, kind: "image", has_alpha: true },
      { id: "cap_alpha_1", edits_version: 0, kind: "image", has_alpha: false }
    ]);

    const memberPlan = mocks.db!
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT id FROM captures
          WHERE set_id = ? AND deleted_at IS NULL
          ORDER BY COALESCE(set_index, 2147483647) ASC, captured_at ASC, id ASC`
      )
      .all("set_alpha_test") as Array<{ detail: string }>;
    const memberDetails = memberPlan.map((r) => r.detail).join("\n");
    expect(memberDetails).toContain("idx_captures_set_preview");
    expect(memberDetails).not.toContain("USE TEMP B-TREE FOR ORDER BY");
  });

  test("EXPLAIN QUERY PLAN of real listCaptures() SQL uses idx_captures_recency and covering idx_captures_set_member with no temp B-tree sort", () => {
    const db = mocks.db!;
    const cursor = { capturedAt: "2026-11-20T12:00:05.000Z", id: "cap_005" };
    const shapes = [
      { label: "live head", filter: { collapseSets: true, includeDeleted: false, limit: 50 } },
      { label: "live paged", filter: { collapseSets: true, includeDeleted: false, limit: 50, cursor } },
      { label: "includeDeleted head", filter: { collapseSets: true, includeDeleted: true, limit: 100 } },
      { label: "includeDeleted paged", filter: { collapseSets: true, includeDeleted: true, limit: 100, cursor } }
    ] as const;

    for (const shape of shapes) {
      const { sql, params } = buildListCapturesQuery(shape.filter);
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params) as Array<{ detail: string }>;
      const details = plan.map((r) => r.detail).join("\n");
      expect(details, `${shape.label} must use idx_captures_recency`).toContain("idx_captures_recency");
      expect(details, `${shape.label} must use covering idx_captures_set_member`).toContain(
        "COVERING INDEX idx_captures_set_member"
      );
      expect(details, `${shape.label} must not temp-sort`).not.toContain("USE TEMP B-TREE FOR ORDER BY");
    }
  });
});

describe("Library Groups / Sets — member lifecycle model test", () => {
  type ModelRow = SeedCapture;
  type ModelState = {
    rows: Map<string, ModelRow>;
    knownSetIds: string[];
  };

  function checkMatchesModel(m: ModelState): void {
    const allRows = [...m.rows.values()];
    const expected = oracleCollapse(allRows, { includeDeleted: false });
    const actual = listCaptures({ limit: 100, includeDeleted: false, collapseSets: true }).rows;
    expect(
      actual.map((r) => ({
        id: r.id,
        ...(r.set_count === undefined ? {} : { setCount: r.set_count }),
        ...(r.set_preview === undefined ? {} : { previewIds: r.set_preview.map((p) => p.id) })
      }))
    ).toEqual(expected);

    for (const setId of m.knownSetIds) {
      const expectedMembers = allRows
        .filter((r) => r.setId === setId && r.deletedAt === null)
        .sort((a, b) => {
          const ai = a.setIndex ?? 2147483647;
          const bi = b.setIndex ?? 2147483647;
          if (ai !== bi) return ai - bi;
          if (a.capturedAt !== b.capturedAt) return a.capturedAt.localeCompare(b.capturedAt);
          return a.id.localeCompare(b.id);
        })
        .map((r) => r.id);
      const actualMembers = listSetMembers(setId).map((r) => r.id);
      expect(actualMembers).toEqual(expectedMembers);
    }
  }

  class CreateSetCmd implements fc.Command<ModelState, unknown> {
    constructor(readonly ids: readonly string[]) {}
    check(m: Readonly<ModelState>): boolean {
      const liveIds = this.ids.filter((id) => {
        const r = m.rows.get(id);
        return r !== undefined && r.deletedAt === null;
      });
      return new Set(liveIds).size >= 2;
    }
    run(m: ModelState): void {
      const uniqueLive = [...new Set(this.ids)].filter((id) => {
        const r = m.rows.get(id);
        return r !== undefined && r.deletedAt === null;
      });
      const res = createCaptureSet(uniqueLive);
      expect(res).not.toBeNull();
      expect(res!.captureIds).toEqual(uniqueLive);
      const affectedOldSets = new Set<string>();
      for (const id of uniqueLive) {
        const old = m.rows.get(id)!.setId;
        if (old !== null) affectedOldSets.add(old);
      }
      m.knownSetIds.push(res!.setId);
      for (let i = 0; i < uniqueLive.length; i += 1) {
        const row = m.rows.get(uniqueLive[i]!)!;
        row.setId = res!.setId;
        row.setIndex = i;
      }
      for (const oldSetId of affectedOldSets) {
        const remaining = [...m.rows.values()].filter((r) => r.setId === oldSetId);
        if (remaining.length === 1 && remaining[0]!.deletedAt === null) {
          remaining[0]!.setId = null;
          remaining[0]!.setIndex = null;
        }
      }
      checkMatchesModel(m);
    }
    toString(): string {
      return `CreateSet(${this.ids.join(",")})`;
    }
  }

  class SoftDeleteCmd implements fc.Command<ModelState, unknown> {
    constructor(readonly id: string) {}
    check(m: Readonly<ModelState>): boolean {
      const r = m.rows.get(this.id);
      return r !== undefined && r.deletedAt === null;
    }
    run(m: ModelState): void {
      softDeleteCapture(this.id);
      m.rows.get(this.id)!.deletedAt = "2026-11-22T00:00:00.000Z";
      checkMatchesModel(m);
    }
    toString(): string {
      return `SoftDelete(${this.id})`;
    }
  }

  class RestoreCmd implements fc.Command<ModelState, unknown> {
    constructor(readonly id: string) {}
    check(m: Readonly<ModelState>): boolean {
      const r = m.rows.get(this.id);
      return r !== undefined && r.deletedAt !== null;
    }
    run(m: ModelState): void {
      restoreCapture(this.id);
      m.rows.get(this.id)!.deletedAt = null;
      checkMatchesModel(m);
    }
    toString(): string {
      return `Restore(${this.id})`;
    }
  }

  class HardDeleteCmd implements fc.Command<ModelState, unknown> {
    constructor(readonly id: string) {}
    check(m: Readonly<ModelState>): boolean {
      return m.rows.has(this.id);
    }
    run(m: ModelState): void {
      hardDeleteCapture(this.id);
      m.rows.delete(this.id);
      checkMatchesModel(m);
    }
    toString(): string {
      return `HardDelete(${this.id})`;
    }
  }

  class RemoveFromSetCmd implements fc.Command<ModelState, unknown> {
    constructor(readonly id: string) {}
    check(m: Readonly<ModelState>): boolean {
      const r = m.rows.get(this.id);
      return r !== undefined && r.deletedAt === null;
    }
    run(m: ModelState): void {
      const row = m.rows.get(this.id)!;
      const oldSetId = row.setId;
      const res = removeCaptureFromSet(this.id);
      if (oldSetId === null) {
        expect(res.setId).toBeNull();
        expect(res.remainingCount).toBe(0);
      } else {
        expect(res.setId).toBe(oldSetId);
        row.setId = null;
        row.setIndex = null;
        // Mirror singleton unwrap: only unwraps if 1 live member remains AND 0 trashed siblings remain.
        const remainingAll = [...m.rows.values()].filter((r) => r.setId === oldSetId);
        const remainingLive = remainingAll.filter((r) => r.deletedAt === null);
        if (remainingLive.length === 1 && remainingAll.length === 1) {
          remainingLive[0]!.setId = null;
          remainingLive[0]!.setIndex = null;
          expect(res.unwrappedCaptureId).toBe(remainingLive[0]!.id);
          expect(res.remainingCount).toBe(0);
        } else {
          expect(res.unwrappedCaptureId).toBeNull();
          expect(res.remainingCount).toBe(remainingLive.length);
        }
      }
      checkMatchesModel(m);
    }
    toString(): string {
      return `RemoveFromSet(${this.id})`;
    }
  }

  class UngroupSetCmd implements fc.Command<ModelState, unknown> {
    constructor(readonly setSlot: number) {}
    check(m: Readonly<ModelState>): boolean {
      return m.knownSetIds.length > 0;
    }
    run(m: ModelState): void {
      const setId = m.knownSetIds[this.setSlot % m.knownSetIds.length]!;
      const cleared = ungroupCaptureSet(setId).captureIds;
      const expectedCleared = [...m.rows.values()]
        .filter((r) => r.setId === setId && r.deletedAt === null)
        .map((r) => r.id);
      expect(new Set(cleared)).toEqual(new Set(expectedCleared));
      for (const r of m.rows.values()) {
        if (r.setId === setId && r.deletedAt === null) {
          r.setId = null;
          r.setIndex = null;
        }
      }
      checkMatchesModel(m);
    }
    toString(): string {
      return `UngroupSet(${this.setSlot})`;
    }
  }

  test("arbitrary sequences of group create, trash, undo-restore, detach, purge, and ungroup match the model", () => {
    const ids = ["cap_0", "cap_1", "cap_2", "cap_3", "cap_4", "cap_5"];
    const idArb = fc.constantFrom(...ids);
    const cmds = fc.commands(
      [
        fc.uniqueArray(idArb, { minLength: 2, maxLength: 4 }).map((list) => new CreateSetCmd(list)),
        idArb.map((id) => new SoftDeleteCmd(id)),
        idArb.map((id) => new RestoreCmd(id)),
        idArb.map((id) => new HardDeleteCmd(id)),
        idArb.map((id) => new RemoveFromSetCmd(id)),
        fc.nat(10).map((slot) => new UngroupSetCmd(slot))
      ],
      { maxCommands: 25 }
    );

    fc.assert(
      fc.property(cmds, (seq) => {
        resetDb();
        const rows = new Map<string, ModelRow>();
        for (let i = 0; i < ids.length; i += 1) {
          const row: ModelRow = {
            id: ids[i]!,
            capturedAt: new Date(Date.UTC(2026, 10, 20, 12, 0, i)).toISOString(),
            sourceAppBundleId: "com.example.app",
            setId: i < 3 ? "set_initial1" : null,
            setIndex: i < 3 ? i : null,
            deletedAt: null
          };
          seedRow(row);
          rows.set(row.id, row);
        }
        const model: ModelState = { rows, knownSetIds: ["set_initial1"] };
        fc.modelRun(() => ({ model, real: {} }), seq);
      }),
      { numRuns: 80 }
    );
  }, 20_000);
});

describe("Library Groups / Sets — manifest mirroring, import & boot maintenance recovery", () => {
  async function writeTestBundle(args: {
    id: string;
    capturedAt: string;
    rgb: { r: number; g: number; b: number };
    setId: string;
    setIndex: number;
  }): Promise<string> {
    const png = await sharp({
      create: { width: 40, height: 30, channels: 4, background: { ...args.rgb, alpha: 1 } }
    })
      .png()
      .toBuffer();
    const sha256 = createHash("sha256").update(png).digest("hex");
    const rootId = `g_${args.id}`.padEnd(16, "0").slice(0, 16);
    const rasterId = `r_${args.id}`.padEnd(16, "0").slice(0, 16);
    const manifest: BundleManifestV2 = {
      bundle_format_version: 2,
      capture_id: args.id,
      canvas_dimensions: { width_px: 40, height_px: 30 },
      paired_png_filename: `${args.id}.png`,
      created_at: args.capturedAt,
      bundle_modified_at: args.capturedAt,
      set_id: args.setId,
      set_index: args.setIndex
    };
    const document: BundleDocumentV2 = {
      document_format_version: 1,
      edits_version: 1,
      layers: [
        {
          id: rootId,
          parent_id: null,
          kind: "group",
          collapsed: false,
          name: "Root",
          visible: true,
          locked: false,
          opacity: 1,
          blend_mode: "normal",
          transform: [1, 0, 0, 1, 0, 0],
          z_index: 0,
          source: "user",
          ai_run_id: null,
          applied_at: args.capturedAt,
          rejected_at: null,
          superseded_by: null,
          created_at: args.capturedAt
        },
        {
          id: rasterId,
          parent_id: rootId,
          kind: "raster",
          source_ref: { kind: "embedded", sha256 },
          natural_width_px: 40,
          natural_height_px: 30,
          name: "Source",
          visible: true,
          locked: false,
          opacity: 1,
          blend_mode: "normal",
          transform: [1, 0, 0, 1, 0, 0],
          z_index: 0,
          source: "user",
          ai_run_id: null,
          applied_at: args.capturedAt,
          rejected_at: null,
          superseded_by: null,
          created_at: args.capturedAt
        }
      ],
      tags: [],
      description: "",
      ai_runs: []
    };
    const bytes = await packBundleV2({
      manifest,
      document,
      portableMetadata: { version: 1, manifest: {}, document: {}, layers: {}, aiRuns: {} },
      sources: new Map([[sha256, png]]),
      layerBytes: new Map()
    });
    const outDir = join(workDir!, "incoming");
    await fs.mkdir(outDir, { recursive: true });
    const outPath = join(outDir, `${args.id}.pwrsnap`);
    await fs.writeFile(outPath, bytes);
    return outPath;
  }

  test("import recovers set_id + set_index from v2 manifests, and boot maintenance repairs cleared DB columns without clobbering conflicts", async () => {
    workDir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "pwrsnap-set-recovery-")));
    mocks.dataRoot = join(workDir, "data");
    mocks.capturesRoot = join(workDir, "captures");
    await fs.mkdir(mocks.dataRoot, { recursive: true });
    await fs.mkdir(mocks.capturesRoot, { recursive: true });

    const setId = "set_portable_001";
    const p1 = await writeTestBundle({
      id: "cap_imp_1",
      capturedAt: "2026-11-20T10:00:00.000Z",
      rgb: { r: 240, g: 80, b: 20 },
      setId,
      setIndex: 0
    });
    const p2 = await writeTestBundle({
      id: "cap_imp_2",
      capturedAt: "2026-11-20T10:00:05.000Z",
      rgb: { r: 20, g: 160, b: 240 },
      setId,
      setIndex: 1
    });

    const imp1 = await importPwrsnapBundle(p1);
    const imp2 = await importPwrsnapBundle(p2);
    expect(imp1.status).toBe("imported");
    expect(imp2.status).toBe("imported");

    // DB rows recovered set_id + set_index and collapse into one group card.
    const r1 = getCaptureById("cap_imp_1")!;
    const r2 = getCaptureById("cap_imp_2")!;
    expect(r1.set_id).toBe(setId);
    expect(r1.set_index).toBe(0);
    expect(r2.set_id).toBe(setId);
    expect(r2.set_index).toBe(1);

    const collapsed = listCaptures({ limit: 20, collapseSets: true });
    expect(collapsed.rows).toHaveLength(1);
    expect(collapsed.rows[0]!.id).toBe("cap_imp_2");
    expect(collapsed.rows[0]!.set_count).toBe(2);
    expect(collapsed.rows[0]!.set_preview?.map((p) => p.id)).toEqual(["cap_imp_1", "cap_imp_2"]);

    // Imported bundle's own manifest still carries set_id + set_index.
    const copiedBytes = await fs.readFile(r1.bundle_path!);
    const validated = await validatePwrsnapBundleBytes(copiedBytes);
    expect(validated.manifest.set_id).toBe(setId);
    expect(validated.manifest.set_index).toBe(0);

    // Simulate a rebuilt/recovered SQLite index that lost set_id + set_index.
    mocks.db!.prepare("UPDATE captures SET set_id = NULL, set_index = NULL").run();
    expect(listCaptures({ limit: 20, collapseSets: true }).rows).toHaveLength(2);

    const repaired = await runBundleFilenameMaintenanceOnBoot();
    expect(repaired.setRepaired).toBe(2);
    expect(repaired.setConflicts).toBe(0);
    expect(getCaptureById("cap_imp_1")?.set_id).toBe(setId);
    expect(getCaptureById("cap_imp_1")?.set_index).toBe(0);
    expect(getCaptureById("cap_imp_2")?.set_id).toBe(setId);
    expect(getCaptureById("cap_imp_2")?.set_index).toBe(1);
    expect(listCaptures({ limit: 20, collapseSets: true }).rows).toHaveLength(1);

    // If DB already disagrees with the manifest (e.g., user regrouped before repack),
    // boot maintenance keeps the DB value and reports a conflict.
    mocks.db!.prepare("UPDATE captures SET set_id = ? WHERE id = ?").run("set_db_authoritative", "cap_imp_1");
    const conflictRun = await runBundleFilenameMaintenanceOnBoot();
    expect(conflictRun.setRepaired).toBe(0);
    expect(conflictRun.setConflicts).toBe(1);
    expect(getCaptureById("cap_imp_1")?.set_id).toBe("set_db_authoritative");

    // Ungrouping or detaching bumps `edits_version` ahead of `bundle_edits_version`.
    // If the app quits before debounced `scheduleRepack` runs, the bundle manifest
    // still holds the old `set_id`, and boot maintenance MUST NOT resurrect the
    // dissolved group — it keeps SQLite NULL and schedules a repack instead.
    mocks.db!.prepare("UPDATE captures SET set_id = ?, set_index = 0 WHERE id = ?").run(setId, "cap_imp_1");
    mocks.scheduledRepacks = [];
    ungroupCaptureSet(setId);
    expect(getCaptureById("cap_imp_1")?.set_id).toBeNull();
    expect(getCaptureById("cap_imp_2")?.set_id).toBeNull();

    const afterUngroupBoot = await runBundleFilenameMaintenanceOnBoot();
    expect(afterUngroupBoot.setRepaired).toBe(0);
    expect(afterUngroupBoot.setConflicts).toBe(0);
    expect(getCaptureById("cap_imp_1")?.set_id).toBeNull();
    expect(getCaptureById("cap_imp_2")?.set_id).toBeNull();
    expect(new Set(mocks.scheduledRepacks)).toEqual(new Set(["cap_imp_1", "cap_imp_2"]));

    // Colliding capture_id with DIFFERENT bytes (remapped duplicate import) must
    // drop the foreign set_id/set_index so it joins family_id as a standalone copy
    // instead of injecting a duplicate set_index into the existing set.
    const collidingPath = await writeTestBundle({
      id: "cap_imp_1",
      capturedAt: "2026-11-20T10:00:00.000Z",
      rgb: { r: 99, g: 222, b: 111 },
      setId,
      setIndex: 0
    });
    const collided = await importPwrsnapBundle(collidingPath);
    expect(collided.status).toBe("imported");
    if (collided.status !== "imported") return;
    expect(collided.captureIdChanged).toBe(true);
    expect(collided.record.set_id).toBeNull();
    expect(collided.record.set_index).toBeNull();
    const collidedBytes = await fs.readFile(collided.record.bundle_path!);
    const collidedValidated = await validatePwrsnapBundleBytes(collidedBytes);
    expect(collidedValidated.manifest.set_id).toBeUndefined();
    expect(collidedValidated.manifest.set_index).toBeUndefined();
  });
});
