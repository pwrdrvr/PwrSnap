// Shared pure identifier validation, executable stem normalization, and
// owning-app-directory helpers for cross-platform app-icon resolution.
//
// Zero Electron imports — used by main-process icon cache, protocol parser,
// Linux resolver, and Windows resolver.

import path from "node:path";

const RUNNER_BASENAMES: ReadonlySet<string> = new Set([
  "bash",
  "bun",
  "bunx",
  "cargo",
  "cmd",
  "dash",
  "deno",
  "docker",
  "dotnet",
  "env",
  "fish",
  "go",
  "java",
  "javaw",
  "node",
  "nodejs",
  "npm",
  "npx",
  "perl",
  "pipx",
  "pnpm",
  "pnpx",
  "podman",
  "powershell",
  "pwsh",
  "py",
  "python",
  "python3",
  "ruby",
  "sh",
  "uv",
  "uvx",
  "wsl",
  "zsh"
]);

const GENERIC_APP_STEMS: ReadonlySet<string> = new Set([
  "app",
  "bin",
  "cli",
  "default",
  "fastmcp",
  "index",
  "main",
  "mcp",
  "mcp-server",
  "mcp_server",
  "proxy",
  "relay",
  "rmcp",
  "run",
  "server",
  "server-mcp",
  "server_mcp",
  "service",
  "stdio",
  "tool",
  "tools"
]);

/**
 * Simple bundle / desktop identifier: macOS `CFBundleIdentifier`
 * (`com.apple.Terminal`), Linux `.desktop` id (`org.mozilla.firefox`), or
 * Linux WM_CLASS / stem (`firefox`, `code`). Rejects `.` and `..`.
 */
export function isValidSimpleBundleIdentifier(identifier: string): boolean {
  if (identifier.length === 0 || identifier.length > 256) return false;
  if (identifier === "." || identifier === "..") return false;
  return /^[A-Za-z0-9._-]+$/.test(identifier);
}

/**
 * Windows drive-absolute `.exe` identifier emitted by the Windows window-list
 * helper (`QueryFullProcessImageNameW`). Rejects forward slashes, NUL bytes,
 * UNC/device paths, and `..` traversal.
 */
export function isValidWindowsExeIdentifier(identifier: string): boolean {
  if (identifier.length === 0 || identifier.length > 2048) return false;
  if (!/^[A-Za-z]:\\[^<>:"|?*/\0\r\n]+\.exe$/i.test(identifier)) return false;
  return !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(identifier);
}

/**
 * Linux / POSIX absolute executable path identifier (e.g. `/usr/bin/firefox`,
 * `/opt/Slack/slack`). Rejects double slashes, trailing slashes, control
 * characters, and `.` / `..` traversal segments.
 */
export function isValidLinuxPathIdentifier(identifier: string): boolean {
  if (identifier.length < 2 || identifier.length > 2048) return false;
  if (!identifier.startsWith("/") || identifier.startsWith("//") || identifier.endsWith("/")) {
    return false;
  }
  if (identifier.includes("//")) return false;
  if (/[\0\r\n]/.test(identifier)) return false;
  return !/(?:^|\/)\.\.?(?:\/|$)/.test(identifier);
}

/**
 * Defence-in-depth validator shared by the protocol parser, icon cache, and
 * extractor entry points. Accepts macOS bundle ids, Linux desktop ids or
 * canonical POSIX executable paths, and Windows drive-absolute `.exe` paths.
 */
export function isValidAppIconIdentifier(identifier: string): boolean {
  return (
    isValidSimpleBundleIdentifier(identifier) ||
    isValidWindowsExeIdentifier(identifier) ||
    isValidLinuxPathIdentifier(identifier)
  );
}

/**
 * Reject Windows UNC (`\\server\share`), mixed-slash UNC/device prefixes
 * (`\/...`, `/\...`, `\\?\`, `\\.\`), NUL bytes, and `..` traversal paths so
 * filesystem reads and Shell icon APIs never trigger outbound SMB/NTLM requests
 * for untrusted paths.
 */
export function isSafeWindowsIconPath(filePath: string): boolean {
  if (!filePath || filePath.length > 2048) return false;
  if (/^[\\/]{2}/.test(filePath)) return false;
  if (/[<>"|?*\0\r\n]/.test(filePath)) return false;
  return !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(filePath);
}

const GENERIC_REVERSE_DNS_TAILS: ReadonlySet<string> = new Set([
  ...GENERIC_APP_STEMS,
  "client",
  "desktop",
  "helper",
  "linux",
  "mac",
  "macos",
  "win",
  "windows"
]);

/**
 * Extract a distinctive trailing segment from a reverse-DNS identifier (e.g.
 * `org.mozilla.firefox` -> `"firefox"`), returning `undefined` for generic
 * segments like `app`, `client`, `desktop`, `main`, or `server` so fallback
 * icon lookups never match an unrelated application.
 */
export function extractDistinctiveReverseDnsTail(identifier: string): string | undefined {
  if (!identifier.includes(".")) return undefined;
  const tail = identifier.split(".").pop()?.trim().toLowerCase();
  if (tail === undefined || tail.length < 3) return undefined;
  if (GENERIC_REVERSE_DNS_TAILS.has(tail) || isRunnerCommand(tail)) return undefined;
  return tail;
}

/** Normalize a command basename (lowercased, stripping common executable/script extensions). */
export function normalizeExecutableStem(commandOrPath: string): string {
  const base = commandOrPath.trim().split(/[/\\]/).pop() ?? "";
  return base
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat|ps1|sh|py|js|mjs|cjs|appimage)$/i, "");
}

/** True when `commandOrPath` is a generic language runtime/runner rather than an owning desktop app. */
export function isRunnerCommand(commandOrPath: string): boolean {
  const stem = normalizeExecutableStem(commandOrPath);
  if (!stem) return false;
  if (RUNNER_BASENAMES.has(stem)) return true;
  return /^python3?(?:\.\d+)+$/.test(stem);
}

/** Derive a candidate owning-app stem from a helper executable name (e.g. `1password-mcp` -> `1password`). */
export function extractOwningAppStem(commandOrPath: string): string | undefined {
  const stem = normalizeExecutableStem(commandOrPath);
  if (!stem) return undefined;
  const stripped = stem
    .replace(/^(?:mcp[-_]?server[-_]?|mcp[-_]?)/, "")
    .replace(/(?:[-_]?mcp[-_]?server|[-_]?mcp|[-_]?relay|[-_]?helper|[-_]?cli|[-_]?bridge)$/, "")
    .replace(/^[-_.]+|[-_.]+$/g, "");
  const candidate = stripped || stem;
  if (candidate.length < 2 || GENERIC_APP_STEMS.has(candidate) || isRunnerCommand(candidate)) {
    return undefined;
  }
  return candidate;
}

/** True when `dirPath` is a shared/system directory rather than an app-specific install root. */
export function isGenericSystemDir(
  dirPath: string,
  platform: NodeJS.Platform,
  homeDir: string
): boolean {
  if (platform === "win32") {
    const normalized = path.win32.normalize(dirPath).replace(/[\\/]+$/, "").toLowerCase();
    if (/^[a-z]:$/.test(normalized) || normalized === "\\" || normalized === "") return true;
    const base = path.win32.basename(normalized);
    if (
      base === "program files" ||
      base === "program files (x86)" ||
      base === "windows" ||
      base === "system32" ||
      base === "syswow64" ||
      base === "windowsapps" ||
      base === "programs" ||
      base === "appdata" ||
      base === "local" ||
      base === "roaming" ||
      base === "users" ||
      base === "node_modules"
    ) {
      return true;
    }
    const lowerHome = path.win32.normalize(homeDir).replace(/[\\/]+$/, "").toLowerCase();
    return normalized === lowerHome;
  }

  const normalized = path.posix.normalize(dirPath).replace(/\/+$/, "") || "/";
  const lowerHome = path.posix.normalize(homeDir).replace(/\/+$/, "");
  if (normalized === lowerHome) return true;
  return (
    normalized === "/" ||
    normalized === "/bin" ||
    normalized === "/sbin" ||
    normalized === "/usr" ||
    normalized === "/usr/bin" ||
    normalized === "/usr/sbin" ||
    normalized === "/usr/local" ||
    normalized === "/usr/local/bin" ||
    normalized === "/usr/lib" ||
    normalized === "/usr/libexec" ||
    normalized === "/usr/share" ||
    normalized === "/opt" ||
    normalized === "/opt/homebrew" ||
    normalized === "/opt/homebrew/bin" ||
    normalized === "/home" ||
    normalized === "/tmp" ||
    normalized === "/var" ||
    normalized === "/snap" ||
    normalized === "/app" ||
    normalized.endsWith("/.local/bin") ||
    normalized.endsWith("/node_modules/.bin")
  );
}

/**
 * Return the owning app directory root on Linux/Windows (walking out of
 * helper subdirectories like `resources/`, `bin/`, `helpers/`, `libexec/`),
 * or `undefined` when the binary lives directly inside a generic system dir.
 */
export function findOwningAppDirectory(
  filePath: string,
  platform: NodeJS.Platform,
  homeDir: string,
  canonicalHomeDir?: string
): string | undefined {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const isGeneric = (candidate: string): boolean =>
    isGenericSystemDir(candidate, platform, homeDir) ||
    (canonicalHomeDir !== undefined &&
      canonicalHomeDir !== homeDir &&
      isGenericSystemDir(candidate, platform, canonicalHomeDir));

  let dir = pathMod.dirname(filePath);
  for (let hop = 0; hop < 3; hop += 1) {
    if (isGeneric(dir)) return undefined;
    const base = pathMod.basename(dir).toLowerCase();
    if (
      base === "resources" ||
      base === "bin" ||
      base === "scripts" ||
      base === "helpers" ||
      base === "mcp" ||
      base === "libexec"
    ) {
      const parent = pathMod.dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
      continue;
    }
    return dir;
  }
  return isGeneric(dir) ? undefined : dir;
}
