import { existsSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { dirname, extname, join } from "node:path";

import type { BundleManifestV2, FilenameTimestampZone } from "@pwrsnap/shared";

import { getMainLogger } from "../log";
import {
  capturesAccessRemediationCopy,
  isPermissionDenial,
  reportCapturesAccessFailure
} from "../storage/captures-access-health";
import { buildCaptureBundleFilenameStem, bundleStemFromPath } from "./bundle-filename";
import { readBundleFilenameTimestampZone } from "./bundle-filename-settings";
import { getDb } from "./db";
import {
  readBundleManifest,
  runExclusiveBundleFileOperation,
  scheduleRepack
} from "./bundle-store";
import { repairCaptureLineageFromManifest } from "./capture-lineage";
import { repairCaptureSetFromManifest } from "./capture-sets-repo";
import { updateCaptureBundlePath } from "./captures-repo";
import { inspectRenameDestination, renameWithCaseSupport } from "./platform-path";

const log = getMainLogger("pwrsnap:bundle-filename-maintenance");

const MAX_COLLISION_SUFFIX = 99;
const MAX_BOOT_FAILURES = 10;

type FilenameRow = {
  id: string;
  captured_at: string;
  source_app_name: string | null;
  bundle_path: string | null;
  sha256: string;
  suggested_filename_stem: string | null;
  accepted_filename_stem: string | null;
};

export type BundleFilenameMaintenanceResult = {
  attempted: number;
  renamed: number;
  repaired: number;
  skipped: number;
  failed: number;
  /** Rows whose bundle read was denied by the OS (EPERM/EACCES).
   *  Tracked separately from `failed` — a denial is an environment
   *  problem reported via captures-access-health, not a per-row error,
   *  and must not burn the boot error budget. */
  permissionDenied: number;
  /** Rows whose lost duplicate lineage was filled from their manifest. */
  lineageRepaired: number;
  /** Rows whose lineage disagrees with their manifest (the row was kept). */
  lineageConflicts: number;
  /** Rows whose lost capture-set membership was filled from their manifest. */
  setRepaired: number;
  /** Rows whose set membership disagrees with their manifest (the row was kept). */
  setConflicts: number;
};

/** Called with each bundle manifest the pass reads anyway. */
type ManifestInspector = (captureId: string, manifest: BundleManifestV2) => void;

export async function renameBundleToEffectiveFilename(
  captureId: string
): Promise<"renamed" | "repaired" | "skipped"> {
  const row = getFilenameRow(captureId);
  if (row === null) return "skipped";
  return renameBundleRow(row);
}

export async function runBundleFilenameMaintenanceOnBoot(): Promise<BundleFilenameMaintenanceResult> {
  const rows = getDb()
    .prepare(
      `SELECT captures.id, captures.captured_at, captures.source_app_name,
              captures.bundle_path, captures.sha256,
              capture_enrichments.suggested_filename_stem,
              capture_enrichments.accepted_filename_stem
         FROM captures
         LEFT JOIN capture_enrichments
           ON capture_enrichments.capture_id = captures.id
        WHERE captures.kind = 'image'
          AND captures.bundle_path IS NOT NULL
          AND captures.deleted_at IS NULL
        ORDER BY captures.captured_at ASC`
    )
    .all() as FilenameRow[];

  const result: BundleFilenameMaintenanceResult = {
    attempted: rows.length,
    renamed: 0,
    repaired: 0,
    skipped: 0,
    failed: 0,
    permissionDenied: 0,
    lineageRepaired: 0,
    lineageConflicts: 0,
    setRepaired: 0,
    setConflicts: 0
  };

  const timestampZone = await readBundleFilenameTimestampZone();
  // Duplicate lineage and capture-set membership ride along: this pass
  // already opens every live bundle's manifest, one at a time, so restoring
  // `family_id`/`duplicated_from` and `set_id`/`set_index` costs no extra
  // read of a TCC-gated root.
  const inspectBootManifest: ManifestInspector = (captureId, manifest) => {
    try {
      const outcome = repairCaptureLineageFromManifest(captureId, manifest);
      if (outcome.status === "repaired") {
        result.lineageRepaired += 1;
        if (outcome.rootedId !== null) scheduleRepack(outcome.rootedId);
      } else if (outcome.status === "conflict") {
        result.lineageConflicts += 1;
      }
    } catch (error) {
      // A lineage write must never cost the row its rename.
      log.warn("capture lineage repair failed", {
        captureId,
        message: error instanceof Error ? error.message : String(error)
      });
    }
    try {
      const setOutcome = repairCaptureSetFromManifest(captureId, manifest);
      if (setOutcome.status === "repaired") {
        result.setRepaired += 1;
      } else if (setOutcome.status === "repack-owed") {
        scheduleRepack(captureId);
      } else if (setOutcome.status === "conflict") {
        result.setConflicts += 1;
      }
    } catch (error) {
      // A set repair write must never cost the row its rename.
      log.warn("capture set repair failed", {
        captureId,
        message: error instanceof Error ? error.message : String(error)
      });
    }
  };

  for (const row of rows) {
    try {
      const outcome = await renameBundleRow(row, timestampZone, inspectBootManifest);
      result[outcome] += 1;
    } catch (error) {
      // macOS TCC denial (EPERM on a file we own). PER-FILE, not
      // all-or-nothing: bundles created under the current TCC identity
      // carry a com.apple.macl grant and keep working while older ones
      // are denied. So skip the row WITHOUT burning the error budget —
      // aborting would also starve the readable rows — and let the
      // bundle-store chokepoint account the denial to
      // captures-access-health (Library banner + loud first-denial
      // log). One actionable summary line below.
      if (isPermissionDenial(error)) {
        result.permissionDenied += 1;
        // Usually already reported via the bundle-store read chokepoint
        // (dedup makes this a no-op then); reporting here too covers
        // denials from direct fs calls like the lstat in
        // assertBundleBelongsToCapture.
        if (row.bundle_path !== null) {
          reportCapturesAccessFailure(row.bundle_path, error);
        }
        continue;
      }
      result.failed += 1;
      log.warn("bundle filename maintenance failed", {
        captureId: row.id,
        message: error instanceof Error ? error.message : String(error)
      });
      if (result.failed >= MAX_BOOT_FAILURES) {
        log.warn("bundle filename maintenance stopped after error budget", {
          failed: result.failed,
          attempted: result.attempted
        });
        break;
      }
    }
  }

  if (result.permissionDenied > 0) {
    log.warn(bundleFilenamePermissionWarning(process.platform), {
      permissionDenied: result.permissionDenied,
      attempted: result.attempted
    });
  }
  log.info("bundle filename maintenance complete", result);
  return result;
}

export function bundleFilenamePermissionWarning(platform: string): string {
  const cause =
    platform === "darwin"
      ? "macOS denied access (TCC)."
      : platform === "win32"
        ? "Windows denied filesystem access."
        : "the operating system denied filesystem access.";
  return `bundle filename maintenance: some bundles are unreadable — ${cause} ${capturesAccessRemediationCopy(platform)}`;
}

function getFilenameRow(captureId: string): FilenameRow | null {
  const row = getDb()
    .prepare(
      `SELECT captures.id, captures.captured_at, captures.source_app_name,
              captures.bundle_path, captures.sha256,
              capture_enrichments.suggested_filename_stem,
              capture_enrichments.accepted_filename_stem
         FROM captures
         LEFT JOIN capture_enrichments
           ON capture_enrichments.capture_id = captures.id
        WHERE captures.id = ?
          AND captures.kind = 'image'
          AND captures.deleted_at IS NULL`
    )
    .get(captureId) as FilenameRow | undefined;
  return row ?? null;
}

async function renameBundleRow(
  row: FilenameRow,
  timestampZone?: FilenameTimestampZone,
  inspectManifest?: ManifestInspector
): Promise<"renamed" | "repaired" | "skipped"> {
  const zone = timestampZone ?? (await readBundleFilenameTimestampZone());
  return runExclusiveBundleFileOperation(row.id, async () => {
    const currentRow = getFilenameRow(row.id);
    if (currentRow === null) return "skipped";
    return renameBundleRowLocked(currentRow, zone, inspectManifest);
  });
}

async function renameBundleRowLocked(
  row: FilenameRow,
  timestampZone: FilenameTimestampZone,
  inspectManifest?: ManifestInspector
): Promise<"renamed" | "repaired" | "skipped"> {
  if (row.bundle_path === null) return "skipped";

  const current = await resolveCurrentBundlePath(row);
  if (current === null) return "skipped";
  const currentPath = current.path;
  inspectManifest?.(row.id, current.manifest);

  const desiredStem = buildCaptureBundleFilenameStem({
    capturedAt: row.captured_at,
    sourceAppName: row.source_app_name,
    effectiveFilenameStem: row.accepted_filename_stem ?? row.suggested_filename_stem,
    sha256: row.sha256,
    timestampZone
  });
  const desiredPath = await resolveAvailableTargetPath(currentPath, desiredStem, row.id);

  if (currentPath === desiredPath) {
    if (row.bundle_path !== currentPath) {
      updateCaptureBundlePath(row.id, currentPath);
      return "repaired";
    }
    return "skipped";
  }

  await assertBundleBelongsToCapture(currentPath, row.id);
  await renameWithCaseSupport(currentPath, desiredPath);
  updateCaptureBundlePath(row.id, desiredPath);

  log.info("bundle renamed", {
    captureId: row.id,
    from: currentPath,
    to: desiredPath
  });
  return "renamed";
}

async function resolveCurrentBundlePath(
  row: FilenameRow
): Promise<{ path: string; manifest: BundleManifestV2 } | null> {
  if (row.bundle_path === null) return null;
  if (existsSync(row.bundle_path)) {
    const manifest = await assertBundleBelongsToCapture(row.bundle_path, row.id);
    return { path: row.bundle_path, manifest };
  }

  const repaired = await findBundleByManifestCaptureId(dirname(row.bundle_path), row.id);
  if (repaired !== null) {
    updateCaptureBundlePath(row.id, repaired.path);
    log.info("bundle path repaired from manifest scan", {
      captureId: row.id,
      oldPath: row.bundle_path,
      repairedPath: repaired.path
    });
    return repaired;
  }
  return null;
}

async function resolveAvailableTargetPath(
  currentPath: string,
  desiredStem: string,
  captureId: string
): Promise<string> {
  const dir = dirname(currentPath);
  for (let suffix = 0; suffix <= MAX_COLLISION_SUFFIX; suffix += 1) {
    const stem = suffix === 0 ? desiredStem : `${desiredStem}-${suffix + 1}`;
    const candidate = join(dir, `${stem}.pwrsnap`);
    const destination = await inspectRenameDestination(currentPath, candidate);
    if (
      destination.kind === "same-path" ||
      destination.kind === "same-entry" ||
      destination.kind === "absent"
    ) {
      return candidate;
    }
    if ((await bundlePathCaptureId(candidate)) === captureId) {
      throw new Error(`duplicate bundle files exist for ${captureId}`);
    }
  }
  throw new Error(`no available bundle filename for ${captureId}`);
}

async function findBundleByManifestCaptureId(
  dir: string,
  captureId: string
): Promise<{ path: string; manifest: BundleManifestV2 } | null> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  for (const name of names) {
    if (extname(name).toLowerCase() !== ".pwrsnap") continue;
    const candidate = join(dir, name);
    const manifest = await bundlePathManifest(candidate);
    if (manifest?.capture_id === captureId) return { path: candidate, manifest };
  }
  return null;
}

async function bundlePathCaptureId(bundlePath: string): Promise<string | null> {
  return (await bundlePathManifest(bundlePath))?.capture_id ?? null;
}

async function bundlePathManifest(bundlePath: string): Promise<BundleManifestV2 | null> {
  try {
    return await readBundleManifest(bundlePath);
  } catch {
    return null;
  }
}

async function assertBundleBelongsToCapture(
  bundlePath: string,
  captureId: string
): Promise<BundleManifestV2> {
  const stat = await lstat(bundlePath);
  if (!stat.isFile()) {
    throw new Error(`bundle path is not a regular file: ${bundlePath}`);
  }
  const manifest = await readBundleManifest(bundlePath);
  if (manifest.capture_id !== captureId) {
    throw new Error(`bundle manifest capture_id mismatch at ${bundlePath}`);
  }
  return manifest;
}

export function expectedBundleStemForCapture(
  captureId: string,
  timestampZone: FilenameTimestampZone = "local"
): string | null {
  const row = getFilenameRow(captureId);
  if (row === null) return null;
  return buildCaptureBundleFilenameStem({
    capturedAt: row.captured_at,
    sourceAppName: row.source_app_name,
    effectiveFilenameStem: row.accepted_filename_stem ?? row.suggested_filename_stem,
    sha256: row.sha256,
    timestampZone
  });
}

export function bundlePathAlreadyUsesExpectedStem(bundlePath: string, expectedStem: string): boolean {
  return bundleStemFromPath(bundlePath) === expectedStem;
}
