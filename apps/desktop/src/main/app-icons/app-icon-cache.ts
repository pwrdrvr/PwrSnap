// Native app-icon cache: per-platform-identifier icon extracted from the
// installed macOS bundle, Windows executable / MSIX manifest, or Linux
// `.desktop` / XDG icon theme, addressed by the `pwrsnap-app-icon://` protocol.
//
// Layout (under `getAppIconsRoot()`):
//
//   <cacheKey>.<ext>    — the icon image (`.png` by default; Linux SVG icons
//                          may cache as `.svg` after script-tag validation)
//   <cacheKey>.json     — sidecar: { identifier, sourcePath, sourceMtimeMs,
//                                    extractedAt, version, ext?,
//                                    watchedSources? }
//
// Reverse-DNS bundle / desktop ids are already filename-safe and remain
// readable as cache keys. Windows and Linux executable paths are SHA-256 keyed
// (`win-<hex>` / `linux-<hex>`) so path separators can never become filesystem
// structure under the cache root.
//
// Validity rule: a cached icon is fresh when the sidecar's `sourceMtimeMs`
// matches the live `Info.plist` (macOS `.app`), executable / logo asset
// (Windows), or resolved icon asset (Linux), AND every recorded secondary
// watched source (`.desktop` file, `AppxManifest.xml`, executable) matches its
// recorded mtime. App updates rewrite those sources; moves and missing sources
// force re-resolution and extraction.
//
// In-flight dedup: two parallel `pwrsnap-app-icon://` requests for
// the same identifier share one extraction. Negative results
// (uninstalled apps, blocklisted bundle ids) are cached in-memory
// with a TTL so we don't re-run extraction repeatedly while
// the sidebar repaints.

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { extractAppIcon } from "../capture/window-list";
import { getMainLogger } from "../log";
import { getAppIconsRoot } from "../persistence/paths";
import {
  isValidAppIconIdentifier,
  isValidLinuxPathIdentifier,
  isValidSimpleBundleIdentifier
} from "./app-icon-paths";
import type { CachedIconExt } from "./icon-formats";

const log = getMainLogger("pwrsnap:app-icons");

type LegacySidecar = {
  version: 1;
  bundleId: string;
  appPath: string;
  infoPlistMtimeMs: number;
  extractedAt: number;
};

type WatchedSource = {
  path: string;
  mtimeMs: number;
};

type Sidecar = {
  version: 2;
  identifier: string;
  sourcePath: string;
  sourceMtimeMs: number;
  extractedAt: number;
  ext?: CachedIconExt;
  watchedSources?: WatchedSource[];
};

const VALID_CACHED_EXTS: ReadonlySet<string> = new Set([".png", ".svg", ".jpg", ".webp"]);

function parseCachedExt(raw: unknown): CachedIconExt | null {
  if (raw === undefined) return ".png";
  if (typeof raw === "string" && VALID_CACHED_EXTS.has(raw)) {
    return raw as CachedIconExt;
  }
  return null;
}

function cachedExtFromPath(filePath: string): CachedIconExt {
  const ext = extname(filePath).toLowerCase();
  return VALID_CACHED_EXTS.has(ext) ? (ext as CachedIconExt) : ".png";
}

type AnySidecar = LegacySidecar | Sidecar;

/** Extract size (px) passed to the native helper. AppKit may add a Retina
 *  representation; Windows asks the shell for the best icon at this size.
 *  Plenty for the largest in-app surface (the
 *  26px AppTag tile on a 3× display = 78 actual pixels) and small
 *  enough to keep the per-bundle cache file tiny. */
const EXTRACT_SIZE_PX = 128;

/** Negative-cache TTL. Long enough to absorb repaint storms, short
 *  enough that installing the app and reloading the library "just
 *  works" within a couple of minutes. */
const NEGATIVE_TTL_MS = 5 * 60_000;

/** Synthetic placeholders the renderer may pass when no real bundle
 *  id was captured (`"any"` from `mapBundleIdToAppId`, or `"unknown"`
 *  for legacy fixtures). Short-circuits before we hit the Swift
 *  helper or even the regex validator. Empty / malformed strings are
 *  already rejected by `isValidIdentifier` below — no need to enumerate
 *  them here. */
const PERMANENT_MISS: ReadonlySet<string> = new Set<string>([
  "any",
  "unknown"
]);

/** PwrSnap-synthetic bundle ids — captures that didn't come from an
 *  identifiable running macOS app, so a Launch Services lookup would
 *  always miss. These are expected to be unresolvable, so we
 *  short-circuit BEFORE the extract call to skip both the miss log
 *  and the roundtrip to the native helper. The renderer's
 *  `AppIcon` component renders a domain-specific glyph for each
 *  (e.g., a clipboard for `com.pwrsnap.clipboard`).
 *
 *  Currently:
 *    • `com.pwrsnap.clipboard` — paste-from-clipboard captures
 *      (PR #48). Stamped by `capture-handlers.ts` when ingesting
 *      an image from the clipboard. */
const SYNTHETIC_BUNDLE_IDS: ReadonlySet<string> = new Set<string>([
  "com.pwrsnap.clipboard"
]);

const inFlight = new Map<string, Promise<string | null>>();
const negativeCache = new Map<string, number>();
let rootEnsured = false;

async function ensureRoot(): Promise<void> {
  if (rootEnsured) return;
  await mkdir(getAppIconsRoot(), { recursive: true });
  rootEnsured = true;
}

function cacheKeyFor(identifier: string): string {
  if (isValidSimpleBundleIdentifier(identifier)) return identifier;
  const prefix = isValidLinuxPathIdentifier(identifier) ? "linux" : "win";
  return `${prefix}-${createHash("sha256").update(identifier).digest("hex")}`;
}

function iconPathFor(identifier: string, ext: CachedIconExt = ".png"): string {
  return join(getAppIconsRoot(), `${cacheKeyFor(identifier)}${ext}`);
}

function sidecarPathFor(identifier: string): string {
  return join(getAppIconsRoot(), `${cacheKeyFor(identifier)}.json`);
}

async function readSidecar(identifier: string): Promise<AnySidecar | null> {
  try {
    const buf = await readFile(sidecarPathFor(identifier), "utf8");
    const parsed = JSON.parse(buf) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      ((parsed as { version?: unknown }).version !== 1 &&
        (parsed as { version?: unknown }).version !== 2)
    ) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    if (record.version === 2) {
      if (parseCachedExt(record.ext) === null) return null;
      if (record.watchedSources !== undefined) {
        if (
          !Array.isArray(record.watchedSources) ||
          !record.watchedSources.every(
            (entry) =>
              typeof entry === "object" &&
              entry !== null &&
              typeof (entry as { path?: unknown }).path === "string" &&
              typeof (entry as { mtimeMs?: unknown }).mtimeMs === "number"
          )
        ) {
          return null;
        }
      }
    }
    return parsed as AnySidecar;
  } catch {
    return null;
  }
}

async function writeSidecar(sidecar: Sidecar): Promise<void> {
  // tmp + rename so a crash mid-write doesn't leave a half-flushed
  // JSON sidecar that parses but lies. If the rename itself fails,
  // best-effort unlink the tmp so it doesn't leak on disk forever.
  const finalPath = sidecarPathFor(sidecar.identifier);
  const tmpPath = `${finalPath}.tmp-${process.pid}`;
  await writeFile(tmpPath, JSON.stringify(sidecar), "utf8");
  try {
    await rename(tmpPath, finalPath);
  } catch (cause) {
    await unlink(tmpPath).catch(() => undefined);
    throw cause;
  }
}

async function sourceMtime(sourcePath: string): Promise<number | null> {
  try {
    const statPath = sourcePath.toLowerCase().endsWith(".app")
      ? join(sourcePath, "Contents", "Info.plist")
      : sourcePath;
    const st = await stat(statPath);
    return st.mtimeMs;
  } catch {
    return null;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Defence-in-depth for protocol input. Executable paths are never used as
 *  cache filenames (see cacheKeyFor), and traversal/device/UNC forms are
 *  rejected before any filesystem or shell API sees them. */
function isValidIdentifier(identifier: string): boolean {
  return isValidAppIconIdentifier(identifier);
}

/**
 * Return a path to a fresh icon PNG for `identifier`, or `null` when
 * we can't produce one (app not installed locally, helper not
 * available, etc.). Safe to call concurrently — duplicate requests
 * coalesce into one extraction.
 */
export async function getAppIconPath(identifier: string): Promise<string | null> {
  if (PERMANENT_MISS.has(identifier)) return null;
  if (!isValidIdentifier(identifier)) return null;

  const negUntil = negativeCache.get(identifier);
  if (negUntil !== undefined && negUntil > Date.now()) return null;
  if (negUntil !== undefined) negativeCache.delete(identifier);

  const existing = inFlight.get(identifier);
  if (existing !== undefined) return existing;

  // PwrSnap-synthetic bundle ids — captures that didn't come from an
  // identifiable running app (e.g., `com.pwrsnap.clipboard` for
  // paste-from-clipboard captures, PR #48). No installed `.app`
  // exists for these, so the macOS Launch Services lookup would
  // always miss. Short-circuit BEFORE the extract call so we don't
  // log a "miss" line for what's actually expected. The renderer's
  // `AppIcon` component has its own UI affordance for these (see
  // apps/desktop/src/renderer/src/features/shared/AppIcons.tsx).
  if (SYNTHETIC_BUNDLE_IDS.has(identifier)) {
    return null;
  }

  const work = (async (): Promise<string | null> => {
    try {
      await ensureRoot();

      const sidecar = await readSidecar(identifier);
      const previousExt: CachedIconExt | undefined =
        sidecar === null ? undefined : sidecar.version === 2 ? (sidecar.ext ?? ".png") : ".png";
      if (sidecar !== null && previousExt !== undefined) {
        const cachedPath = iconPathFor(identifier, previousExt);
        if (await fileExists(cachedPath)) {
          const sidecarIdentifier =
            sidecar.version === 1 ? sidecar.bundleId : sidecar.identifier;
          const sourcePath = sidecar.version === 1 ? sidecar.appPath : sidecar.sourcePath;
          const recordedMtime =
            sidecar.version === 1 ? sidecar.infoPlistMtimeMs : sidecar.sourceMtimeMs;
          const liveMtime = await sourceMtime(sourcePath);
          let allFresh =
            sidecarIdentifier === identifier &&
            liveMtime !== null &&
            liveMtime === recordedMtime;

          if (allFresh && sidecar.version === 2 && sidecar.watchedSources !== undefined) {
            for (const watched of sidecar.watchedSources) {
              const watchedLiveMtime = await sourceMtime(watched.path);
              if (watchedLiveMtime === null || watchedLiveMtime !== watched.mtimeMs) {
                allFresh = false;
                break;
              }
            }
          }

          if (allFresh) {
            return cachedPath;
          }
        }
      }

      const defaultOutPath = iconPathFor(identifier, ".png");
      const result = await extractAppIcon(identifier, defaultOutPath, EXTRACT_SIZE_PX);
      if (!result.ok) {
        log.info("app-icon extract miss", { identifier, message: result.message });
        negativeCache.set(identifier, Date.now() + NEGATIVE_TTL_MS);
        return null;
      }
      const finalOutPath = result.outputPath ?? defaultOutPath;
      const finalExt = cachedExtFromPath(finalOutPath);
      if (previousExt !== undefined && previousExt !== finalExt) {
        await unlink(iconPathFor(identifier, previousExt)).catch(() => undefined);
      }

      const liveMtime = await sourceMtime(result.appPath);
      const watchedSources: WatchedSource[] = [];
      const seenWatched = new Set<string>([result.appPath]);
      for (const watchedPath of result.watchedPaths ?? []) {
        if (seenWatched.has(watchedPath)) continue;
        seenWatched.add(watchedPath);
        const watchedMtime = await sourceMtime(watchedPath);
        watchedSources.push({ path: watchedPath, mtimeMs: watchedMtime ?? 0 });
      }

      await writeSidecar({
        version: 2,
        identifier,
        sourcePath: result.appPath,
        sourceMtimeMs: liveMtime ?? 0,
        extractedAt: Date.now(),
        ...(finalExt !== ".png" ? { ext: finalExt } : {}),
        ...(watchedSources.length > 0 ? { watchedSources } : {})
      });
      return finalOutPath;
    } catch (cause) {
      log.warn("app-icon resolve threw", {
        identifier,
        message: cause instanceof Error ? cause.message : String(cause)
      });
      negativeCache.set(identifier, Date.now() + NEGATIVE_TTL_MS);
      return null;
    } finally {
      inFlight.delete(identifier);
    }
  })();

  inFlight.set(identifier, work);
  return work;
}
