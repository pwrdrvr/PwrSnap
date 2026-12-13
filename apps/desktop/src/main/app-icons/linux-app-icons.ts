// Pure-Node Linux app-icon resolver.
//
// Resolves either:
//   - a POSIX absolute executable path (e.g. `/usr/bin/firefox`, `/opt/Slack/slack`,
//     symlinked binaries, or `#!` wrapper scripts), or
//   - a FreeDesktop `.desktop` identifier / WM_CLASS / stem (e.g.
//     `org.mozilla.firefox`, `com.slack.Slack`, `firefox`).
//
// Lookup order:
//   1. Match `[Desktop Entry]` `.desktop` files across XDG application dirs
//      (`XDG_DATA_HOME/applications`, `XDG_DATA_DIRS/applications`, user/system
//      Flatpak exports, and `/var/lib/snapd/desktop/applications`) and resolve
//      `Icon=` through XDG `hicolor` (`128x128` -> `64x64` -> `48x48` ->
//      `256x256` -> `96x96` -> `32x32` -> `512x512` -> `scalable`) and
//      `/usr/share/pixmaps`.
//   2. Fall back to app-directory icon assets under a non-system install dir.
//   3. Fall back to direct XDG icon theme lookup by identifier / owning stem.
//
// Rejects SVGs that lack `<svg>` or contain `<script>`, converts `.ico` to PNG,
// validates raster magic bytes, and returns watched source paths so the cache
// invalidates when either the icon file, `.desktop` file, or binary updates.

import { readdir, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  extractDistinctiveReverseDnsTail,
  extractOwningAppStem,
  findOwningAppDirectory,
  isRunnerCommand,
  isValidLinuxPathIdentifier,
  isValidSimpleBundleIdentifier,
  normalizeExecutableStem
} from "./app-icon-paths";
import {
  detectRasterImageExt,
  extractIcoPng,
  isIcoBuffer,
  isSafeSvgContent,
  MAX_RAW_ICON_BYTES,
  MAX_SVG_ICON_BYTES,
  writeFileAtomically,
  type CachedIconExt
} from "./icon-formats";

const MAX_SCRIPT_BYTES = 16 * 1024;
const MAX_DESKTOP_FILE_BYTES = 32 * 1024;
const MAX_WRAPPER_DEPTH = 3;

export const LINUX_ICON_SIZES = [
  "128x128",
  "64x64",
  "48x48",
  "256x256",
  "96x96",
  "32x32",
  "512x512",
  "scalable"
] as const;

export type ParsedDesktopEntry = {
  execCommand?: string;
  icon?: string;
  startupWmClass?: string;
  noDisplay: boolean;
};

export type ResolvedLinuxAppIcon = {
  ext: CachedIconExt;
  bytes: Buffer;
  sourcePath: string;
  watchedPaths: string[];
};

export type LinuxAppIconResolverOptions = {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  /** Override extra desktop directories (default: `["/var/lib/snapd/desktop/applications"]`). */
  extraDesktopDirs?: readonly string[];
  /** Override pixmaps directories (default: `["/usr/share/pixmaps"]`). */
  pixmapsDirs?: readonly string[];
  /** Target icon width used when picking an entry from `.ico` files. */
  minWidth?: number;
};

/** Extract the executable token from a `.desktop` `Exec=` line, skipping `env KEY=VAL` prefixes. */
export function extractDesktopExecCommand(execLine: string): string | undefined {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;

  for (let index = 0; index < execLine.length; index += 1) {
    const ch = execLine[index]!;
    if (quote !== undefined) {
      if (ch === "\\" && quote === '"' && index + 1 < execLine.length) {
        current += execLine[index + 1]!;
        index += 1;
      } else if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    if (ch === "\\" && index + 1 < execLine.length) {
      current += execLine[index + 1]!;
      index += 1;
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);

  let idx = 0;
  if (tokens[idx] === "env" || tokens[idx]?.endsWith("/env")) {
    idx += 1;
    while (idx < tokens.length) {
      const token = tokens[idx]!;
      if (token === "-u" || token === "--unset" || token === "-C" || token === "--chdir") {
        idx += 2;
        continue;
      }
      if (token.includes("=") || token.startsWith("-")) {
        idx += 1;
        continue;
      }
      break;
    }
  }
  const command = tokens[idx];
  if (!command || command.startsWith("%")) return undefined;
  return command;
}

/** Parse the `[Desktop Entry]` section of a FreeDesktop `.desktop` file. */
export function parseLinuxDesktopEntry(content: string): ParsedDesktopEntry | undefined {
  let inDesktopEntry = false;
  let execRaw: string | undefined;
  let icon: string | undefined;
  let startupWmClass: string | undefined;
  let noDisplay = false;
  let entryType: string | undefined;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      if (inDesktopEntry) break; // Stop before `[Desktop Action ...]`
      inDesktopEntry = line === "[Desktop Entry]";
      continue;
    }
    if (!inDesktopEntry) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key === "Type") entryType = value;
    else if (key === "Exec" && execRaw === undefined) execRaw = value;
    else if (key === "Icon" && icon === undefined) icon = value;
    else if (key === "StartupWMClass" && startupWmClass === undefined) startupWmClass = value;
    else if (key === "NoDisplay") noDisplay = value.toLowerCase() === "true";
  }

  if (entryType !== undefined && entryType !== "Application") return undefined;
  if (execRaw === undefined && icon === undefined) return undefined;
  const execCommand = execRaw !== undefined ? extractDesktopExecCommand(execRaw) : undefined;
  return {
    ...(execCommand !== undefined ? { execCommand } : {}),
    ...(icon !== undefined && icon.length > 0 ? { icon } : {}),
    ...(startupWmClass !== undefined && startupWmClass.length > 0 ? { startupWmClass } : {}),
    noDisplay
  };
}

/**
 * Extract referenced absolute executable paths from a Linux `#!` wrapper
 * script (ignoring the shebang line and generic runners/shells).
 */
export function extractLinuxWrapperTargets(scriptContent: string): string[] {
  const newline = scriptContent.indexOf("\n");
  const body =
    scriptContent.startsWith("#!") && newline >= 0
      ? scriptContent.slice(newline + 1)
      : scriptContent;
  const results: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string): void => {
    const trimmed = candidate.trim().replace(/^["']+|["']+$/g, "");
    if (!trimmed.startsWith("/") || trimmed.length < 3 || seen.has(trimmed)) return;
    if (isRunnerCommand(trimmed)) return;
    seen.add(trimmed);
    results.push(trimmed);
  };
  for (const match of body.matchAll(/["'](\/[^"'\r\n]{2,240})["']/g)) {
    add(match[1]!);
  }
  for (const match of body.matchAll(
    /(?:^|[\s=])(\/(?:opt|usr\/lib|usr\/libexec|usr\/share|app|snap)\/[^\s"'`;|&<>]{1,220})/gm
  )) {
    add(match[1]!);
  }
  return results;
}

/** Return the ordered list of XDG data roots searched for `.desktop` files and icons. */
export function linuxXdgDataDirs(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir()
): string[] {
  const xdgHome = env.XDG_DATA_HOME?.trim() || path.join(homeDir, ".local", "share");
  const xdgDirs = (env.XDG_DATA_DIRS?.trim() || "/usr/local/share:/usr/share")
    .split(":")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const all = [
    xdgHome,
    ...xdgDirs,
    path.join(homeDir, ".local", "share", "flatpak", "exports", "share"),
    "/var/lib/flatpak/exports/share"
  ];
  return [...new Set(all)];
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

async function readValidatedIconFile(
  filePath: string,
  minWidth: number
): Promise<{ ext: CachedIconExt; bytes: Buffer } | undefined> {
  const lower = filePath.toLowerCase();
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size === 0) return undefined;

    if (lower.endsWith(".svg")) {
      if (info.size > MAX_SVG_ICON_BYTES) return undefined;
      const svgText = await readFile(filePath, "utf8");
      if (!isSafeSvgContent(svgText)) return undefined;
      return { ext: ".svg", bytes: Buffer.from(svgText, "utf8") };
    }

    if (info.size > MAX_RAW_ICON_BYTES) return undefined;
    const raw = await readFile(filePath);
    if (isIcoBuffer(raw)) {
      const png = extractIcoPng(raw, minWidth);
      if (png === undefined) return undefined;
      return { ext: ".png", bytes: png };
    }

    const rasterExt = detectRasterImageExt(raw);
    if (rasterExt === null) return undefined;
    return { ext: rasterExt, bytes: raw };
  } catch {
    return undefined;
  }
}

function dedupePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of paths) {
    if (item.length === 0 || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

/**
 * Resolve a Linux app icon (from either an absolute executable path or a
 * FreeDesktop desktop id / WM_CLASS / stem) into validated image bytes and its
 * watched source paths for sidecar mtime invalidation.
 */
export async function resolveLinuxAppIcon(
  identifier: string,
  options: LinuxAppIconResolverOptions = {}
): Promise<ResolvedLinuxAppIcon | null> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const minWidth = options.minWidth ?? 96;
  const extraDesktopDirs = options.extraDesktopDirs ?? ["/var/lib/snapd/desktop/applications"];
  const pixmapsDirs = options.pixmapsDirs ?? ["/usr/share/pixmaps"];

  let canonicalHomeDirPromise: Promise<string> | undefined;
  const getCanonicalHomeDir = async (): Promise<string> => {
    canonicalHomeDirPromise ??= realpath(homeDir).catch(() => homeDir);
    return await canonicalHomeDirPromise;
  };

  const dataDirs = linuxXdgDataDirs(env, homeDir);
  const desktopDirs = [
    ...dataDirs.map((dir) => path.join(dir, "applications")),
    ...extraDesktopDirs
  ];
  const iconRoots = [...dataDirs.map((dir) => path.join(dir, "icons")), path.join(homeDir, ".icons")];

  async function resolveIconName(
    iconNameOrPath: string
  ): Promise<{ ext: CachedIconExt; bytes: Buffer; sourcePath: string } | undefined> {
    const trimmed = iconNameOrPath.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith("/")) {
      if (!isValidLinuxPathIdentifier(trimmed)) return undefined;
      const loaded = await readValidatedIconFile(trimmed, minWidth);
      return loaded !== undefined ? { ...loaded, sourcePath: trimmed } : undefined;
    }

    // Non-absolute FreeDesktop icon names must be bare names without path
    // separators or traversal segments so `path.join` cannot escape icon roots.
    if (trimmed === "." || trimmed === ".." || /[/\\\0\r\n]/.test(trimmed)) {
      return undefined;
    }

    const hasExt = /\.(?:png|svg|jpg|jpeg|webp|ico)$/i.test(trimmed);
    const fileNames = hasExt ? [trimmed] : [`${trimmed}.png`, `${trimmed}.svg`];

    for (const size of LINUX_ICON_SIZES) {
      for (const root of iconRoots) {
        for (const fileName of fileNames) {
          const candidate = path.join(root, "hicolor", size, "apps", fileName);
          if (await isRegularFile(candidate)) {
            const loaded = await readValidatedIconFile(candidate, minWidth);
            if (loaded !== undefined) return { ...loaded, sourcePath: candidate };
          }
        }
      }
    }

    for (const pixmapsDir of pixmapsDirs) {
      for (const fileName of fileNames) {
        const pixmap = path.join(pixmapsDir, fileName);
        if (await isRegularFile(pixmap)) {
          const loaded = await readValidatedIconFile(pixmap, minWidth);
          if (loaded !== undefined) return { ...loaded, sourcePath: pixmap };
        }
      }
    }

    return undefined;
  }

  async function findDesktopIconForPath(
    originalPath: string,
    resolvedPath: string,
    appDir: string | undefined,
    stem: string | undefined
  ): Promise<ResolvedLinuxAppIcon | undefined> {
    const matches: Array<{ score: number; icon: string; desktopPath: string }> = [];

    for (const dir of desktopDirs) {
      const files = await readdir(dir).catch(() => []);
      for (const file of files) {
        if (!file.endsWith(".desktop")) continue;
        const desktopPath = path.join(dir, file);
        const content = await readSmallTextFile(desktopPath, MAX_DESKTOP_FILE_BYTES);
        if (content === undefined) continue;
        const entry = parseLinuxDesktopEntry(content);
        if (entry?.icon === undefined) continue;

        let score = 0;
        if (entry.execCommand !== undefined) {
          const execReal = entry.execCommand.startsWith("/")
            ? await realpath(entry.execCommand).catch(() => entry.execCommand!)
            : entry.execCommand;
          if (
            execReal === resolvedPath ||
            entry.execCommand === originalPath ||
            entry.execCommand === resolvedPath
          ) {
            score = 100;
          } else if (
            appDir !== undefined &&
            execReal.startsWith("/") &&
            (execReal.startsWith(`${appDir}/`) || path.posix.dirname(execReal) === appDir)
          ) {
            score = 80;
          } else if (stem !== undefined && stem.length >= 3) {
            const execStem = normalizeExecutableStem(entry.execCommand);
            if (execStem === stem) score = 50;
          }
        }
        if (score === 0 && stem !== undefined && stem.length >= 3) {
          const desktopStem = file.slice(0, -8).toLowerCase();
          if (desktopStem === stem || desktopStem.endsWith(`.${stem}`)) {
            score = 40;
          }
        }
        if (score > 0 && !entry.noDisplay) score += 5;
        if (score > 0) {
          matches.push({ score, icon: entry.icon, desktopPath });
        }
      }
    }

    matches.sort((a, b) => b.score - a.score);
    const binaryExists = await isRegularFile(resolvedPath);
    for (const match of matches.slice(0, 6)) {
      const resolved = await resolveIconName(match.icon);
      if (resolved !== undefined) {
        return {
          ...resolved,
          watchedPaths: dedupePaths(
            binaryExists ? [match.desktopPath, resolvedPath] : [match.desktopPath]
          )
        };
      }
    }
    return undefined;
  }

  async function findDesktopIconForIdentifier(
    desktopId: string
  ): Promise<ResolvedLinuxAppIcon | undefined> {
    const lowerId = desktopId.toLowerCase();
    const stem = extractOwningAppStem(desktopId);
    const tailSegment = extractDistinctiveReverseDnsTail(desktopId);
    const matches: Array<{ score: number; icon: string; desktopPath: string }> = [];

    for (const dir of desktopDirs) {
      const files = await readdir(dir).catch(() => []);
      for (const file of files) {
        if (!file.endsWith(".desktop")) continue;
        const desktopPath = path.join(dir, file);
        const content = await readSmallTextFile(desktopPath, MAX_DESKTOP_FILE_BYTES);
        if (content === undefined) continue;
        const entry = parseLinuxDesktopEntry(content);
        if (entry?.icon === undefined) continue;

        const desktopStem = file.slice(0, -8).toLowerCase();
        let score = 0;
        if (desktopStem === lowerId) {
          score = 100;
        } else if (
          entry.startupWmClass !== undefined &&
          entry.startupWmClass.toLowerCase() === lowerId
        ) {
          score = 90;
        } else if (desktopStem.endsWith(`.${lowerId}`)) {
          score = 75;
        } else if (
          entry.execCommand !== undefined &&
          (normalizeExecutableStem(entry.execCommand) === lowerId ||
            (stem !== undefined && normalizeExecutableStem(entry.execCommand) === stem))
        ) {
          score = 60;
        } else if (
          tailSegment !== undefined &&
          tailSegment.length >= 3 &&
          (desktopStem === tailSegment || desktopStem.endsWith(`.${tailSegment}`))
        ) {
          score = 45;
        }

        if (score > 0 && !entry.noDisplay) score += 5;
        if (score > 0) {
          matches.push({ score, icon: entry.icon, desktopPath });
        }
      }
    }

    matches.sort((a, b) => b.score - a.score);
    for (const match of matches.slice(0, 6)) {
      const resolved = await resolveIconName(match.icon);
      if (resolved !== undefined) {
        return {
          ...resolved,
          watchedPaths: [match.desktopPath]
        };
      }
    }
    return undefined;
  }

  async function resolveAppDirIcon(
    appDir: string,
    stem: string | undefined,
    resolvedBinaryPath: string
  ): Promise<ResolvedLinuxAppIcon | undefined> {
    const watchedPaths = (await isRegularFile(resolvedBinaryPath)) ? [resolvedBinaryPath] : [];
    for (const size of LINUX_ICON_SIZES) {
      const dir = path.join(appDir, "resources", "icons", "hicolor", size, "apps");
      const files = await readdir(dir).catch(() => []);
      const png = files.find((file) => file.toLowerCase().endsWith(".png"));
      if (png !== undefined) {
        const candidate = path.join(dir, png);
        const loaded = await readValidatedIconFile(candidate, minWidth);
        if (loaded !== undefined) {
          return { ...loaded, sourcePath: candidate, watchedPaths };
        }
      }
      const svg = files.find((file) => file.toLowerCase().endsWith(".svg"));
      if (svg !== undefined) {
        const candidate = path.join(dir, svg);
        const loaded = await readValidatedIconFile(candidate, minWidth);
        if (loaded !== undefined) {
          return { ...loaded, sourcePath: candidate, watchedPaths };
        }
      }
    }

    const dirName = path.basename(appDir).toLowerCase();
    const candidates = [
      path.join(appDir, "resources", "app-icon.png"),
      path.join(appDir, "resources", "icon.png"),
      path.join(appDir, "icon.png"),
      path.join(appDir, "logo.png"),
      path.join(appDir, `${dirName}.png`),
      ...(stem !== undefined
        ? [path.join(appDir, `${stem}.png`), path.join(appDir, `${stem}.svg`)]
        : [])
    ];
    for (const candidate of candidates) {
      if (await isRegularFile(candidate)) {
        const loaded = await readValidatedIconFile(candidate, minWidth);
        if (loaded !== undefined) {
          return { ...loaded, sourcePath: candidate, watchedPaths };
        }
      }
    }
    return undefined;
  }

  async function resolveForPath(
    candidatePath: string,
    visited: Set<string> = new Set(),
    depth = 0
  ): Promise<ResolvedLinuxAppIcon | undefined> {
    if (depth > MAX_WRAPPER_DEPTH) return undefined;
    const real = await realpath(candidatePath).catch(() => candidatePath);
    if (visited.has(real)) return undefined;
    visited.add(real);

    const scriptText = await readSmallTextFile(real, MAX_SCRIPT_BYTES);
    if (scriptText?.startsWith("#!")) {
      for (const wrapped of extractLinuxWrapperTargets(scriptText)) {
        if (wrapped !== real && (await isRegularFile(wrapped))) {
          const icon = await resolveForPath(wrapped, visited, depth + 1);
          if (icon !== undefined) {
            return {
              ...icon,
              watchedPaths: dedupePaths([...icon.watchedPaths, real])
            };
          }
        }
      }
    }

    const canonicalHomeDir = await getCanonicalHomeDir();
    const appDir = findOwningAppDirectory(real, "linux", homeDir, canonicalHomeDir);
    const stem = extractOwningAppStem(real) ?? extractOwningAppStem(candidatePath);

    const desktopIcon = await findDesktopIconForPath(candidatePath, real, appDir, stem);
    if (desktopIcon !== undefined) return desktopIcon;

    if (appDir !== undefined) {
      const dirIcon = await resolveAppDirIcon(appDir, stem, real);
      if (dirIcon !== undefined) return dirIcon;
    }

    if (stem !== undefined && stem.length >= 3) {
      const themeIcon = await resolveIconName(stem);
      if (themeIcon !== undefined) {
        return {
          ...themeIcon,
          watchedPaths: (await isRegularFile(real)) ? [real] : []
        };
      }
    }

    return undefined;
  }

  if (isValidLinuxPathIdentifier(identifier)) {
    return (await resolveForPath(identifier)) ?? null;
  }

  if (isValidSimpleBundleIdentifier(identifier)) {
    const desktopIcon = await findDesktopIconForIdentifier(identifier);
    if (desktopIcon !== undefined) return desktopIcon;

    const directTheme = await resolveIconName(identifier);
    if (directTheme !== undefined) {
      return { ...directTheme, watchedPaths: [] };
    }

    const lower = identifier.toLowerCase();
    if (lower !== identifier) {
      const lowerTheme = await resolveIconName(lower);
      if (lowerTheme !== undefined) {
        return { ...lowerTheme, watchedPaths: [] };
      }
    }

    const tail = extractDistinctiveReverseDnsTail(identifier);
    if (tail !== undefined) {
      const tailTheme = await resolveIconName(tail);
      if (tailTheme !== undefined) {
        return { ...tailTheme, watchedPaths: [] };
      }
    }
  }

  return null;
}

export type LinuxExtractFileResult =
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

/**
 * Resolve and write a Linux app icon to disk (atomic tmp + rename). When the
 * resolved icon is non-PNG (e.g. `.svg`), the output path's extension is
 * adjusted accordingly so `protocol-file-response` serves the matching MIME.
 */
export async function extractLinuxAppIconToFile(
  identifier: string,
  defaultPngOutputPath: string,
  size: number,
  options: LinuxAppIconResolverOptions = {}
): Promise<LinuxExtractFileResult> {
  const resolved = await resolveLinuxAppIcon(identifier, {
    ...options,
    minWidth: Math.min(size, 128)
  });
  if (resolved === null) {
    return { ok: false, message: "no matching Linux desktop or XDG icon found" };
  }
  const actualOutputPath =
    resolved.ext === ".png"
      ? defaultPngOutputPath
      : defaultPngOutputPath.replace(/\.png$/i, resolved.ext);
  await writeFileAtomically(actualOutputPath, resolved.bytes);
  return {
    ok: true,
    appPath: resolved.sourcePath,
    outputPath: actualOutputPath,
    watchedPaths: resolved.watchedPaths
  };
}
