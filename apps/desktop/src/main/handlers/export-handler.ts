// `library:export` — backup the entire library to a target directory.
// Per the plan §"Phase 1": single-user backup story for "I'm migrating
// to a new Mac" or "the DB got corrupted by an iCloud sync".
//
// Strategy:
//   1. VACUUM INTO <dest>/pwrsnap.db — consistent snapshot, doesn't
//      block readers.
//   2. Hardlink (same volume, fast, no copy) or copy (cross-volume)
//      every durable capture root. Documents stays at <dest>/captures/
//      for backup compatibility; the sticky home root lands at
//      <dest>/captures-home/.
//   3. Hardlink/copy render-cache/ similarly so the user's renders survive.
//   4. Write a manifest with sha256 of the snapshot DB + capture
//      count for verification.
//
// Refuses to export safeStorage-encrypted secrets (Phase 3) — the
// encryption key is bound to the user's login keychain and isn't
// portable. Document in the manifest.

import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, link, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { ok, err } from "@pwrsnap/shared";
import { bus } from "../command-bus";
import { getDb } from "../persistence/db";
import { getCacheRoot, getDbPath, getDurableCapturesRoots } from "../persistence/paths";
import { getMainLogger } from "../log";

const log = getMainLogger("pwrsnap:export");

export function registerExportHandler(): void {
  // Re-register `library:export` over the not-implemented stub from
  // library-handlers.ts. The bus throws on duplicate, so we
  // unregister first.
  bus.unregister("library:export");
  bus.register("library:export", async (req, ctx) => {
    if (typeof req.destDir !== "string" || req.destDir.length === 0) {
      return err({ kind: "validation", code: "invalid_dest", message: "destDir required" });
    }
    try {
      const result = await exportLibrary(req.destDir, ctx.signal);
      return ok(result);
    } catch (cause) {
      log.error("export failed", {
        destDir: req.destDir,
        message: cause instanceof Error ? cause.message : String(cause)
      });
      return err({
        kind: "persistence",
        code: "export_failed",
        message: cause instanceof Error ? cause.message : String(cause),
        cause
      });
    }
  });
}

async function identity(path: string): Promise<string | null> {
  try {
    const { dev, ino } = await stat(path, { bigint: true });
    return `${dev}:${ino}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// Resolve even a future directory through its closest existing ancestor.
// Missing names have no filesystem identity yet. Treat case aliases as
// overlapping on macOS and Windows until the directory exists.
async function destinationPath(target: string): Promise<string> {
  let ancestor = resolve(target);
  while (await identity(ancestor) === null) {
    const parent = dirname(ancestor);
    if (parent === ancestor) throw new Error("Cannot resolve export destination");
    ancestor = parent;
  }
  const path = join(await realpath(ancestor), relative(ancestor, target));
  return process.platform === "linux" ? path : path.toLowerCase();
}

async function checkDestination(dest: string, sources: string[]): Promise<void> {
  const conflict = new Error(
    "Choose an export destination outside the PwrSnap capture and cache folders and separate from the live database."
  );
  const db = await identity(getDbPath());
  if (db !== null && db === await identity(join(dest, "pwrsnap.db"))) throw conflict;

  const roots = new Set<string>();
  for (const source of sources) roots.add(await destinationPath(source));
  // Check the actual mirror targets too. A reused backup may have an
  // existing directory junction that points back into a live root.
  for (const name of ["", "captures", "captures-home", "render-cache"]) {
    for (let path = await destinationPath(join(dest, name)); ; path = dirname(path)) {
      if (roots.has(path)) throw conflict;
      if (path === dirname(path)) break;
    }
  }
}

export async function exportLibrary(
  destDir: string,
  signal?: AbortSignal
): Promise<{ destDir: string; manifestPath: string }> {
  signal?.throwIfAborted();
  const capturesRoots = getDurableCapturesRoots();
  const cacheRoot = getCacheRoot();
  await checkDestination(destDir, [...capturesRoots.map((root) => root.path), cacheRoot]);
  signal?.throwIfAborted();
  await mkdir(destDir, { recursive: true });
  // A re-export replaces the snapshot before transferring files. Its old
  // completion marker must not describe a failed or cancelled new backup.
  const manifestPath = join(destDir, "manifest.json");
  await rm(manifestPath, { force: true });
  signal?.throwIfAborted();

  // 1. VACUUM INTO — consistent snapshot of the DB.
  const dbDest = join(destDir, "pwrsnap.db");
  const db = getDb();
  // VACUUM INTO requires the destination not exist.
  if (existsSync(dbDest)) {
    await rm(dbDest, { force: true });
  }
  db.exec(`VACUUM INTO '${dbDest.replace(/'/g, "''")}'`);

  // 2 + 3. Hardlink captures/ and render-cache/ recursively.
  let captureFileCount = 0;
  let cacheFileCount = 0;
  const exportedCaptureRoots: Array<{
    kind: (typeof capturesRoots)[number]["kind"];
    source_path: string;
    backup_directory: string;
    files: number;
  }> = [];
  for (const capturesRoot of capturesRoots) {
    signal?.throwIfAborted();
    const backupDirectory = capturesRoot.kind === "home" ? "captures-home" : "captures";
    const files = existsSync(capturesRoot.path)
      ? await mirrorTree(capturesRoot.path, join(destDir, backupDirectory), signal)
      : 0;
    captureFileCount += files;
    exportedCaptureRoots.push({
      kind: capturesRoot.kind,
      source_path: capturesRoot.path,
      backup_directory: backupDirectory,
      files
    });
  }
  if (existsSync(cacheRoot)) {
    cacheFileCount = await mirrorTree(cacheRoot, join(destDir, "render-cache"), signal);
  }

  // 4. Manifest with sha256 of the snapshot DB.
  const dbBuf = await readFile(dbDest);
  const dbSha256 = createHash("sha256").update(dbBuf).digest("hex");
  const manifest = {
    schema_version: 2,
    exported_at: new Date().toISOString(),
    source_db_path: getDbPath(),
    db_sha256: dbSha256,
    db_byte_size: dbBuf.length,
    capture_files: captureFileCount,
    capture_roots: exportedCaptureRoots,
    cache_files: cacheFileCount,
    notes: [
      "safeStorage-encrypted secrets (OAuth tokens etc.) are not exported — they're bound to the user's login keychain and won't decrypt on another machine. Reconnect destinations after restoring."
    ]
  };
  signal?.throwIfAborted();
  const manifestTempPath = join(destDir, `.manifest-${randomUUID()}.tmp`);
  try {
    await writeFile(manifestTempPath, JSON.stringify(manifest, null, 2));
    signal?.throwIfAborted();
    await rename(manifestTempPath, manifestPath);
  } finally {
    await rm(manifestTempPath, { force: true });
  }

  log.info("library exported", {
    destDir,
    captureFiles: captureFileCount,
    cacheFiles: cacheFileCount
  });
  return { destDir, manifestPath };
}

/**
 * Mirror a directory tree at `src` to `dest` using hardlinks where
 * possible (same volume) and falling back to copies cross-volume.
 * Returns the number of files written.
 */
async function mirrorTree(src: string, dest: string, signal?: AbortSignal): Promise<number> {
  const files = filesToMirror(src, dest, signal);
  let count = 0;
  let failure: { cause: unknown } | undefined;
  // Root and directory enumeration stays serial. Two file transfers plus
  // at most one enumeration/mkdir leave a libuv thread available if Documents
  // access is awaiting TCC consent. No promise is created per file in the tree.
  const worker = async (): Promise<void> => {
    try {
      while (failure === undefined) {
        signal?.throwIfAborted();
        const next = await files.next();
        if (next.done || failure !== undefined) return;
        signal?.throwIfAborted();
        try {
          await link(next.value.srcPath, next.value.destPath);
        } catch (error) {
          signal?.throwIfAborted();
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            // An unchanged hardlink already is the desired backup. Inspect
            // the entry itself so a symlink to the source never qualifies.
            const entry = await lstat(next.value.destPath, { bigint: true });
            if (entry.isFile() && `${entry.dev}:${entry.ino}` === await identity(next.value.srcPath)) {
              count++;
              continue;
            }
          }
          // A reused file can still be hardlinked to live data. Replace
          // the directory entry without writing through the old inode.
          const temp = join(dirname(next.value.destPath), `.capture-${randomUUID()}.tmp`);
          try {
            await copyFile(next.value.srcPath, temp);
            signal?.throwIfAborted();
            await rename(temp, next.value.destPath);
          } finally {
            await rm(temp, { force: true });
          }
        }
        count++;
      }
    } catch (cause) {
      failure ??= { cause };
    }
  };
  // A failed copy or cancellation stops admission, but already-started fs
  // operations must settle before the caller observes failure or completion.
  await Promise.all([worker(), worker()]);
  await files.return(undefined);
  if (failure !== undefined) throw failure.cause;
  signal?.throwIfAborted();
  return count;
}

async function* filesToMirror(
  src: string,
  dest: string,
  signal?: AbortSignal
): AsyncGenerator<{ srcPath: string; destPath: string }, void> {
  signal?.throwIfAborted();
  await mkdir(dest, { recursive: true });
  const stack: string[] = [src];
  while (stack.length > 0) {
    signal?.throwIfAborted();
    const dir = stack.pop()!;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      signal?.throwIfAborted();
      const srcPath = join(dir, entry.name);
      const relPath = relative(src, srcPath);
      const destPath = join(dest, relPath);
      if (entry.isDirectory()) {
        // The parent was already admitted. Never follow a reused nested
        // symlink or junction into another tree, even several levels down.
        try {
          await mkdir(destPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          if (!(await lstat(destPath)).isDirectory()) {
            throw new Error("Export destination contains a link or file in place of a directory");
          }
        }
        stack.push(srcPath);
        continue;
      }
      if (!entry.isFile()) continue;
      yield { srcPath, destPath };
    }
  }
}
