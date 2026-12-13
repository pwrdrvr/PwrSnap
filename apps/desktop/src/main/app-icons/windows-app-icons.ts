// Pure-Node Windows MSIX & helper-binary app-icon resolver.
//
// Complements `native/window-list-win/main.cpp` (`IShellItemImageFactory`):
//   1. MSIX / UWP binaries live beside (or under) `AppxManifest.xml`, where
//      `IShellItemImageFactory::GetImage` often succeeds with Windows's generic
//      executable icon instead of the package's MRT-qualified logo assets
//      (`Assets\Square44x44Logo.targetsize-48_altform-unplated.png`, etc.).
//      Checking `AppxManifest.xml` first yields the real high-res logo.
//   2. Helper `.exe` binaries nested inside `resources\`, `bin\`, `helpers\`,
//      etc. often have no embedded PE icon resource; `IShellItemImageFactory`
//      would again return a generic executable icon. Detecting the missing PE
//      icon via bounded `.rsrc` (`RT_GROUP_ICON` -> `RT_ICON`) slice reads lets
//      us fall back to the owning app directory's `.ico`/`.png` or main GUI
//      `.exe` icon before falling through to Shell.
//   3. When the native Shell helper is unavailable or fails (or writes an
//      empty/non-PNG file), bounded PE extraction and owning-app fallbacks
//      still produce a crisp PNG.
//   4. Zero-byte MSIX App Execution Aliases under `%LOCALAPPDATA%\Microsoft\
//      WindowsApps\*.exe` fall cleanly through to `IShellItemImageFactory`.

import { readdir, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  extractOwningAppStem,
  findOwningAppDirectory,
  isGenericSystemDir,
  isSafeWindowsIconPath
} from "./app-icon-paths";
import {
  extractIcoPng,
  extractPeIconPngFromFile,
  isIcoBuffer,
  isPngBuffer,
  MAX_RAW_ICON_BYTES,
  writeFileAtomically
} from "./icon-formats";

const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_MSIX_ANCESTOR_HOPS = 3;

export type NativeWindowsIconExtractor = (
  exePath: string,
  outputPath: string,
  size: number
) => Promise<{ ok: true; appPath: string } | { ok: false; message: string }>;

export type WindowsExtractFileResult =
  | {
      ok: true;
      appPath: string;
      outputPath: string;
      watchedPaths: string[];
    }
  | {
      ok: false;
      message: string;
    };

export type WindowsAppIconResolverOptions = {
  homeDir?: string;
  /** Optional native `IShellItemImageFactory` helper runner. */
  extractWithNativeHelper?: NativeWindowsIconExtractor;
};

/** Parse candidate relative logo paths from a Windows MSIX `AppxManifest.xml`. */
export function parseAppxManifestLogoPaths(xml: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined): void => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    // Reject traversal, rooted/UNC, or drive-qualified manifest entries.
    if (
      trimmed.includes("..") ||
      trimmed.startsWith("/") ||
      trimmed.startsWith("\\") ||
      /^[a-zA-Z]:/.test(trimmed) ||
      /[<>"|?*\r\n]/.test(trimmed)
    ) {
      return;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(trimmed);
  };

  // Prefer crisp square app-list logos before store logos.
  for (const attr of [
    "Square44x44Logo",
    "Square150x150Logo",
    "Square71x71Logo",
    "SmallLogo",
    "Logo"
  ]) {
    const pattern = new RegExp(`\\b${attr}\\s*=\\s*"([^"]+)"`, "gi");
    for (const match of xml.matchAll(pattern)) {
      add(match[1]);
    }
  }
  for (const match of xml.matchAll(/<Logo>\s*([^<\r\n]+?)\s*<\/Logo>/gi)) {
    add(match[1]);
  }
  return candidates;
}

/** Rank MRT-qualified Windows MSIX asset filenames matching a manifest logo stem. */
export function rankMsixAssetVariants(
  baseStem: string,
  entries: readonly string[]
): string[] {
  const lowerStem = baseStem.toLowerCase();
  const matched = entries.filter((entry) => {
    const lower = entry.toLowerCase();
    if (!lower.endsWith(".png") && !lower.endsWith(".ico")) return false;
    return (
      lower === `${lowerStem}.png` ||
      lower === `${lowerStem}.ico` ||
      lower.startsWith(`${lowerStem}.`)
    );
  });

  const score = (name: string): number => {
    const lower = name.toLowerCase();
    let points = 0;
    if (lower.endsWith(".png")) points += 100;
    if (lower.includes("contrast-")) points -= 50;
    if (lower.includes("altform-unplated")) points += 20;
    if (lower.includes("targetsize-48") || lower.includes("scale-200")) points += 40;
    else if (lower.includes("targetsize-64") || lower.includes("scale-150")) points += 35;
    else if (lower.includes("targetsize-96") || lower.includes("scale-400")) points += 30;
    else if (lower.includes("targetsize-32") || lower.includes("scale-100")) points += 25;
    else if (lower === `${lowerStem}.png`) points += 28;
    return points;
  };

  return [...matched].sort((left, right) => {
    const diff = score(right) - score(left);
    return diff !== 0 ? diff : left.localeCompare(right);
  });
}

/** True for installer/updater/crash-reporter/MCP helper `.exe`s that should not stand in as the main GUI app. */
export function isIgnoredWindowsHelperExe(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    lower.startsWith("unins") ||
    lower.includes("uninstall") ||
    lower === "update.exe" ||
    lower === "squirrel.exe" ||
    lower.includes("updater") ||
    lower.includes("crash") ||
    lower.includes("elevation") ||
    lower.includes("setup") ||
    lower.endsWith("-mcp.exe") ||
    lower.endsWith("_mcp.exe")
  );
}

async function isRegularFile(candidatePath: string): Promise<boolean> {
  try {
    return (await stat(candidatePath)).isFile();
  } catch {
    return false;
  }
}

async function readSmallTextFile(filePath: string, maxBytes: number): Promise<string | undefined> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size === 0 || info.size > maxBytes) return undefined;
    return await readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
}

async function readPngOrIcoAsPng(filePath: string, minWidth: number): Promise<Buffer | undefined> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size === 0 || info.size > MAX_RAW_ICON_BYTES) return undefined;
    const raw = await readFile(filePath);
    if (isPngBuffer(raw)) return raw;
    if (isIcoBuffer(raw)) return extractIcoPng(raw, minWidth);
    return undefined;
  } catch {
    return undefined;
  }
}

async function verifyValidPngFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size < 24 || info.size > MAX_RAW_ICON_BYTES) return false;
    const raw = await readFile(filePath);
    return isPngBuffer(raw);
  } catch {
    return false;
  }
}

/**
 * Look up an MSIX logo asset from `AppxManifest.xml` inside `appDir`, ranking
 * MRT-qualified variants (`targetsize-48`, `altform-unplated`, `scale-200`,
 * etc.) together with the base filename before falling back to `exactPath`
 * directly when directory listing yields no valid image.
 */
export async function readMsixManifestIcon(
  appDir: string,
  minWidth = 96
): Promise<{ bytes: Buffer; sourcePath: string; manifestPath: string } | null> {
  const manifestPath = path.join(appDir, "AppxManifest.xml");
  const xml = await readSmallTextFile(manifestPath, MAX_MANIFEST_BYTES);
  if (xml === undefined) return null;

  for (const relLogo of parseAppxManifestLogoPaths(xml)) {
    const normalizedRel = relLogo.replace(/\\/g, path.sep);
    const exactPath = path.join(appDir, normalizedRel);
    const logoDir = path.dirname(exactPath);
    const logoExt = path.extname(exactPath);
    const logoStem = path.basename(exactPath, logoExt);
    const entries = await readdir(logoDir).catch(() => []);
    for (const variant of rankMsixAssetVariants(logoStem, entries)) {
      const variantPath = path.join(logoDir, variant);
      const png = await readPngOrIcoAsPng(variantPath, minWidth);
      if (png !== undefined) {
        return { bytes: png, sourcePath: variantPath, manifestPath };
      }
    }

    if (await isRegularFile(exactPath)) {
      const png = await readPngOrIcoAsPng(exactPath, minWidth);
      if (png !== undefined) {
        return { bytes: png, sourcePath: exactPath, manifestPath };
      }
    }
  }
  return null;
}

async function resolveParentAppDirIcon(
  appDir: string,
  realExePath: string,
  minWidth: number
): Promise<{ bytes: Buffer; sourcePath: string } | null> {
  const dirName = path.basename(appDir);
  const stem = extractOwningAppStem(realExePath);
  const iconFiles = [
    path.join(appDir, "app.ico"),
    path.join(appDir, "icon.ico"),
    path.join(appDir, `${dirName}.ico`),
    ...(stem !== undefined ? [path.join(appDir, `${stem}.ico`)] : []),
    path.join(appDir, "resources", "app.ico"),
    path.join(appDir, "resources", "icon.ico"),
    path.join(appDir, "icon.png"),
    path.join(appDir, "app-icon.png"),
    path.join(appDir, "resources", "icon.png")
  ];

  for (const iconFile of iconFiles) {
    if (await isRegularFile(iconFile)) {
      const png = await readPngOrIcoAsPng(iconFile, minWidth);
      if (png !== undefined) {
        return { bytes: png, sourcePath: iconFile };
      }
    }
  }

  // Check sibling/parent main GUI `.exe` files in the owning app directory.
  const entries = await readdir(appDir).catch(() => []);
  const dirNorm = dirName.toLowerCase().replace(/[^a-z0-9]/g, "");
  const stemNorm = stem?.replace(/[^a-z0-9]/g, "") ?? "";

  const scoreExe = (name: string): number => {
    const lower = name.slice(0, -4).toLowerCase().replace(/[^a-z0-9]/g, "");
    if (lower === dirNorm) return 3;
    if (stemNorm.length > 0 && lower === stemNorm) return 2;
    if (stemNorm.length > 0 && (lower.includes(stemNorm) || stemNorm.includes(lower))) return 1;
    return 0;
  };

  const exeCandidates = entries
    .filter((entry) => entry.toLowerCase().endsWith(".exe") && !isIgnoredWindowsHelperExe(entry))
    .sort((left, right) => {
      const diff = scoreExe(right) - scoreExe(left);
      return diff !== 0 ? diff : left.localeCompare(right);
    });

  const lowerReal = realExePath.toLowerCase();
  for (const exeName of exeCandidates.slice(0, 4)) {
    const exePath = path.join(appDir, exeName);
    if (exePath.toLowerCase() === lowerReal) continue;
    const png = await extractPeIconPngFromFile(exePath, minWidth);
    if (png !== undefined) {
      return { bytes: png, sourcePath: exePath };
    }
  }

  return null;
}

/**
 * Extract a Windows app icon to `outputPath` (PNG) using MSIX `AppxManifest.xml`
 * lookup, helper-binary owning-app fallback (`.ico`/`.png`/parent GUI `.exe`),
 * native `IShellItemImageFactory` (when available), and bounded PE `.rsrc`
 * extraction.
 */
export async function extractWindowsAppIconToFile(
  identifier: string,
  outputPath: string,
  size: number,
  options: WindowsAppIconResolverOptions = {}
): Promise<WindowsExtractFileResult> {
  if (!isSafeWindowsIconPath(identifier)) {
    return { ok: false, message: "unsafe Windows executable path" };
  }
  const real = await realpath(identifier).catch(() => identifier);
  if (!isSafeWindowsIconPath(real)) {
    return { ok: false, message: "unsafe resolved Windows executable path" };
  }

  const homeDir = options.homeDir ?? os.homedir();
  const canonicalHomeDir = await realpath(homeDir).catch(() => homeDir);
  const minWidth = Math.min(size, 128);
  const realStat = await stat(real).catch(() => null);
  const realIsRegular = realStat?.isFile() === true;
  const realIsNonEmpty = realIsRegular && realStat.size > 0;

  // 1. MSIX `AppxManifest.xml` in ancestor directories (up to 3 hops, stopping
  //    at generic system dirs / homeDir). Checked ahead of Shell because
  //    `IShellItemImageFactory` returns a generic executable icon for many MSIX
  //    binaries instead of their MRT logo assets.
  let dir = path.dirname(real);
  for (let hop = 0; hop < MAX_MSIX_ANCESTOR_HOPS; hop += 1) {
    if (
      isGenericSystemDir(dir, "win32", homeDir) ||
      isGenericSystemDir(dir, "win32", canonicalHomeDir)
    ) {
      break;
    }
    const msixIcon = await readMsixManifestIcon(dir, minWidth);
    if (msixIcon !== null) {
      await writeFileAtomically(outputPath, msixIcon.bytes);
      return {
        ok: true,
        appPath: msixIcon.sourcePath,
        outputPath,
        watchedPaths: realIsRegular ? [msixIcon.manifestPath, real] : [msixIcon.manifestPath]
      };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // 2. Probe whether `real` itself carries an embedded PE icon. If it is a
  //    non-empty helper `.exe` inside a non-system app directory with NO
  //    embedded PE icon (e.g. `App\resources\helper-mcp.exe`), resolve the
  //    owning app's `.ico` / `.png` / main GUI `.exe` BEFORE calling Shell so
  //    we don't settle for Windows's generic executable icon.
  const directPe =
    realIsNonEmpty && real.toLowerCase().endsWith(".exe")
      ? await extractPeIconPngFromFile(real, minWidth)
      : undefined;
  const appDir = findOwningAppDirectory(real, "win32", homeDir, canonicalHomeDir);
  let parentChecked = false;

  if (realIsNonEmpty && directPe === undefined && appDir !== undefined) {
    parentChecked = true;
    const parentIcon = await resolveParentAppDirIcon(appDir, real, minWidth);
    if (parentIcon !== null) {
      await writeFileAtomically(outputPath, parentIcon.bytes);
      return {
        ok: true,
        appPath: parentIcon.sourcePath,
        outputPath,
        watchedPaths: [real]
      };
    }
  }

  // 3. Native Shell helper (`IShellItemImageFactory`) — handles standard
  //    installed Win32 apps, high-DPI shell icons, and zero-byte MSIX App
  //    Execution Aliases under `%LOCALAPPDATA%\Microsoft\WindowsApps\*.exe`.
  let nativeFailure: string | undefined;
  if (options.extractWithNativeHelper !== undefined) {
    const nativeResult = await options.extractWithNativeHelper(identifier, outputPath, size);
    if (nativeResult.ok && (await verifyValidPngFile(outputPath))) {
      return {
        ok: true,
        appPath: nativeResult.appPath,
        outputPath,
        watchedPaths: []
      };
    }
    nativeFailure = nativeResult.ok
      ? "native helper wrote empty or invalid PNG"
      : nativeResult.message;
  }

  // 4. Fallbacks when Shell failed, was unavailable, or produced an empty/corrupt PNG.
  if (directPe !== undefined) {
    await writeFileAtomically(outputPath, directPe);
    return {
      ok: true,
      appPath: real,
      outputPath,
      watchedPaths: []
    };
  }

  if (!parentChecked && appDir !== undefined) {
    const parentIcon = await resolveParentAppDirIcon(appDir, real, minWidth);
    if (parentIcon !== null) {
      await writeFileAtomically(outputPath, parentIcon.bytes);
      return {
        ok: true,
        appPath: parentIcon.sourcePath,
        outputPath,
        watchedPaths: realIsRegular ? [real] : []
      };
    }
  }

  return {
    ok: false,
    message: nativeFailure ?? "no Windows app icon found"
  };
}
