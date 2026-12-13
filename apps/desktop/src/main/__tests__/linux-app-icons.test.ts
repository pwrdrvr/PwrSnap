import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  extractDistinctiveReverseDnsTail,
  extractOwningAppStem,
  isValidAppIconIdentifier,
  isValidLinuxPathIdentifier
} from "../app-icons/app-icon-paths";
import { encodeRgbaPng, isPngBuffer } from "../app-icons/icon-formats";
import {
  extractDesktopExecCommand,
  extractLinuxWrapperTargets,
  extractLinuxAppIconToFile,
  linuxXdgDataDirs,
  parseLinuxDesktopEntry,
  resolveLinuxAppIcon
} from "../app-icons/linux-app-icons";

function makeTinyPng(r = 12, g = 34, b = 56): Buffer {
  const rgba = Buffer.alloc(16 * 16 * 4);
  for (let i = 0; i < 16 * 16; i += 1) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = 255;
  }
  return encodeRgbaPng(16, 16, rgba);
}

describe("linux-app-icons pure parsers", () => {
  test("parses [Desktop Entry] while ignoring [Desktop Action] overrides", () => {
    const desktop = [
      "[Desktop Entry]",
      "Type=Application",
      "Name=1Password",
      'Exec=env FOO=1 "/opt/1Password/1password" %U',
      "Icon=1password",
      "StartupWMClass=1Password",
      "",
      "[Desktop Action quick-access]",
      "Name=Quick Access",
      "Icon=wrong-action-icon"
    ].join("\n");

    expect(parseLinuxDesktopEntry(desktop)).toEqual({
      execCommand: "/opt/1Password/1password",
      icon: "1password",
      startupWmClass: "1Password",
      noDisplay: false
    });
    expect(extractDesktopExecCommand("env -u DISPLAY /usr/bin/code --new-window %F")).toBe(
      "/usr/bin/code"
    );
    expect(
      extractLinuxWrapperTargets('#!/bin/sh\nexec "/opt/1Password/1password-mcp" "$@"\n')
    ).toEqual(["/opt/1Password/1password-mcp"]);
  });

  test("ignores non-Application .desktop entries", () => {
    expect(
      parseLinuxDesktopEntry("[Desktop Entry]\nType=Link\nURL=https://example.com\nIcon=web\n")
    ).toBeUndefined();
  });

  test("includes XDG_DATA_HOME, XDG_DATA_DIRS, and Flatpak exports in search order", () => {
    const dirs = linuxXdgDataDirs(
      { XDG_DATA_HOME: "/custom/home/share", XDG_DATA_DIRS: "/a/share:/b/share" },
      "/home/alice"
    );
    expect(dirs).toEqual([
      "/custom/home/share",
      "/a/share",
      "/b/share",
      path.join("/home/alice", ".local", "share", "flatpak", "exports", "share"),
      "/var/lib/flatpak/exports/share"
    ]);
  });

  test("property: owning app stem extraction strips helper/MCP/relay suffixes and rejects generic stems", () => {
    const baseArb = fc.constantFrom("1password", "pwrdisk", "pwrsnap", "obsidian", "firefox");
    const suffixArb = fc.constantFrom("-mcp", "_mcp", "-mcp-server", "-relay", "-helper", "-cli");
    fc.assert(
      fc.property(baseArb, suffixArb, (base, suffix) => {
        expect(extractOwningAppStem(`/usr/local/bin/${base}${suffix}`)).toBe(base);
      }),
      { numRuns: 30 }
    );
    expect(extractOwningAppStem("/usr/local/bin/mcp-server")).toBeUndefined();
    expect(extractOwningAppStem("/usr/bin/python3")).toBeUndefined();
  });

  test("property: reverse-DNS tail extraction rejects generic segments like app, client, desktop, server", () => {
    const vendorArb = fc.constantFrom("com.example", "org.acme", "io.demo", "com.spotify");
    const genericTailArb = fc.constantFrom(
      "app",
      "client",
      "desktop",
      "cli",
      "server",
      "service",
      "main",
      "bin",
      "helper"
    );
    fc.assert(
      fc.property(vendorArb, genericTailArb, (vendor, tail) => {
        expect(extractDistinctiveReverseDnsTail(`${vendor}.${tail}`)).toBeUndefined();
      }),
      { numRuns: 30 }
    );
    expect(extractDistinctiveReverseDnsTail("org.mozilla.firefox")).toBe("firefox");
    expect(extractDistinctiveReverseDnsTail("com.slack.Slack")).toBe("slack");
  });

  test("property: POSIX identifier validator rejects traversal, double slashes, and control characters", () => {
    const segArb = fc.stringMatching(/^[a-zA-Z0-9._-]{1,12}$/).filter((s) => s !== "." && s !== "..");
    fc.assert(
      fc.property(fc.array(segArb, { minLength: 1, maxLength: 5 }), (segments) => {
        const clean = `/${segments.join("/")}`;
        expect(isValidLinuxPathIdentifier(clean)).toBe(true);
        expect(isValidAppIconIdentifier(clean)).toBe(true);
        expect(isValidLinuxPathIdentifier(`/${segments.join("/")}/..`)).toBe(false);
        expect(isValidLinuxPathIdentifier(`//${segments.join("/")}`)).toBe(false);
        expect(isValidLinuxPathIdentifier(`${clean}/`)).toBe(false);
        expect(isValidLinuxPathIdentifier(`${clean}\0x`)).toBe(false);
      }),
      { numRuns: 50 }
    );
    expect(isValidAppIconIdentifier(".")).toBe(false);
    expect(isValidAppIconIdentifier("..")).toBe(false);
  });
});

describe("linux-app-icons filesystem resolution", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pwrsnap-linux-icons-")));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  test.skipIf(process.platform === "win32")(
    "resolves .desktop -> XDG hicolor, pixmaps, StartupWMClass, app-dir fallbacks, rejects scripted SVGs, and breaks wrapper cycles",
    async () => {
      const xdgData = path.join(tempDir, "xdg-share");
      const desktopDir = path.join(xdgData, "applications");
      const snapDesktopDir = path.join(tempDir, "snap-desktop");
      const pixmapsDir = path.join(tempDir, "pixmaps");
      const icon128Dir = path.join(xdgData, "icons", "hicolor", "128x128", "apps");
      const svgDir = path.join(xdgData, "icons", "hicolor", "scalable", "apps");
      const optDir = path.join(tempDir, "opt", "1Password");
      const binDir = path.join(tempDir, "bin");

      mkdirSync(desktopDir, { recursive: true });
      mkdirSync(snapDesktopDir, { recursive: true });
      mkdirSync(pixmapsDir, { recursive: true });
      mkdirSync(icon128Dir, { recursive: true });
      mkdirSync(svgDir, { recursive: true });
      mkdirSync(optDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });

      const realMcp = path.join(optDir, "1password-mcp");
      const realApp = path.join(optDir, "1password");
      writeFileSync(realMcp, "binary");
      writeFileSync(realApp, "binary");
      const symlinkMcp = path.join(binDir, "1password-mcp");
      symlinkSync(realMcp, symlinkMcp);

      const onePassPng = makeTinyPng(9, 8, 7);
      const onePassDesktop = path.join(desktopDir, "1password.desktop");
      writeFileSync(
        onePassDesktop,
        `[Desktop Entry]\nType=Application\nName=1Password\nExec=${realApp} %U\nIcon=1password\nStartupWMClass=1Password\n`
      );
      const onePassIconPath = path.join(icon128Dir, "1password.png");
      writeFileSync(onePassIconPath, onePassPng);

      // Unsafe SVG with <script> must be rejected; clean SVG accepted.
      writeFileSync(
        path.join(desktopDir, "evil.desktop"),
        "[Desktop Entry]\nType=Application\nExec=/opt/evil/evil-mcp\nIcon=evil\n"
      );
      writeFileSync(path.join(svgDir, "evil.svg"), "<svg><script>alert(1)</script></svg>");

      writeFileSync(
        path.join(desktopDir, "clean.desktop"),
        "[Desktop Entry]\nType=Application\nExec=/opt/clean/clean-mcp\nIcon=clean\n"
      );
      const cleanSvg = '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';
      writeFileSync(path.join(svgDir, "clean.svg"), cleanSvg);

      // Snap desktop entry pointing to pixmaps icon
      const snapPng = makeTinyPng(20, 40, 60);
      writeFileSync(
        path.join(snapDesktopDir, "org.example.SnapApp.desktop"),
        "[Desktop Entry]\nType=Application\nExec=/snap/snapapp/current/bin/snapapp\nIcon=snapapp\n"
      );
      writeFileSync(path.join(pixmapsDir, "snapapp.png"), snapPng);

      // App-directory fallback without any .desktop file
      const standaloneDir = path.join(tempDir, "opt", "StandaloneApp");
      mkdirSync(path.join(standaloneDir, "resources"), { recursive: true });
      const standaloneBin = path.join(standaloneDir, "standalone");
      writeFileSync(standaloneBin, "binary");
      const standalonePng = makeTinyPng(99, 88, 77);
      writeFileSync(path.join(standaloneDir, "resources", "app-icon.png"), standalonePng);

      const resolverOpts = {
        homeDir: tempDir,
        env: { XDG_DATA_HOME: xdgData, XDG_DATA_DIRS: xdgData },
        extraDesktopDirs: [snapDesktopDir],
        pixmapsDirs: [pixmapsDir]
      };

      // Symlinked helper in shared install dir matches owning app's .desktop -> hicolor PNG
      const onePassRes = await resolveLinuxAppIcon(symlinkMcp, resolverOpts);
      expect(onePassRes).not.toBeNull();
      expect(onePassRes!.ext).toBe(".png");
      expect(isPngBuffer(onePassRes!.bytes)).toBe(true);
      expect(onePassRes!.sourcePath).toBe(onePassIconPath);
      expect(onePassRes!.watchedPaths).toContain(onePassDesktop);

      // StartupWMClass / desktop id lookup resolves without a path
      const wmClassRes = await resolveLinuxAppIcon("1Password", resolverOpts);
      expect(wmClassRes?.sourcePath).toBe(onePassIconPath);

      // Snap desktop + pixmaps fallback
      const snapRes = await resolveLinuxAppIcon("org.example.SnapApp", resolverOpts);
      expect(snapRes?.ext).toBe(".png");
      expect(snapRes?.sourcePath).toBe(path.join(pixmapsDir, "snapapp.png"));

      // App-directory icon asset fallback
      const appDirRes = await resolveLinuxAppIcon(standaloneBin, resolverOpts);
      expect(appDirRes?.ext).toBe(".png");
      expect(appDirRes?.sourcePath).toBe(path.join(standaloneDir, "resources", "app-icon.png"));

      // Scripted SVG rejected; clean SVG accepted and written with .svg extension
      expect(await resolveLinuxAppIcon("/opt/evil/evil-mcp", resolverOpts)).toBeNull();
      const cleanOutPng = path.join(tempDir, "out-clean.png");
      const cleanExtracted = await extractLinuxAppIconToFile(
        "/opt/clean/clean-mcp",
        cleanOutPng,
        128,
        resolverOpts
      );
      expect(cleanExtracted.ok).toBe(true);
      if (cleanExtracted.ok) {
        expect(cleanExtracted.outputPath).toBe(path.join(tempDir, "out-clean.svg"));
        expect(readFileSync(cleanExtracted.outputPath, "utf8")).toBe(cleanSvg);
      }

      // Cyclic `#!` wrappers terminate without hanging, while valid wrapper resolves
      const cycleDir = path.join(tempDir, "cycle");
      mkdirSync(cycleDir, { recursive: true });
      const selfReal = path.join(cycleDir, "self-real");
      const selfLink = path.join(cycleDir, "self-link");
      const wrapA = path.join(cycleDir, "wrap-a");
      const wrapB = path.join(cycleDir, "wrap-b");
      const goodWrap = path.join(cycleDir, "good-wrap");
      writeFileSync(selfReal, `#!/bin/sh\nexec "${selfLink}" "$@"\n`);
      symlinkSync(selfReal, selfLink);
      writeFileSync(wrapA, `#!/bin/sh\nexec "${wrapB}" "$@"\n`);
      writeFileSync(wrapB, `#!/bin/sh\nexec "${wrapA}" "$@"\n`);
      writeFileSync(goodWrap, `#!/bin/sh\nexec "${symlinkMcp}" "$@"\n`);

      expect(await resolveLinuxAppIcon(selfLink, resolverOpts)).toBeNull();
      expect(await resolveLinuxAppIcon(wrapA, resolverOpts)).toBeNull();
      expect((await resolveLinuxAppIcon(goodWrap, resolverOpts))?.sourcePath).toBe(onePassIconPath);
    }
  );

  test.skipIf(process.platform === "win32")(
    "extractLinuxAppIconToFile updates watchedPaths so sidecar invalidates on .desktop or icon change",
    async () => {
      const xdgData = path.join(tempDir, "xdg");
      const desktopDir = path.join(xdgData, "applications");
      const iconDir = path.join(xdgData, "icons", "hicolor", "128x128", "apps");
      mkdirSync(desktopDir, { recursive: true });
      mkdirSync(iconDir, { recursive: true });

      const desktopPath = path.join(desktopDir, "org.example.demo.desktop");
      const iconPath = path.join(iconDir, "demo.png");
      writeFileSync(
        desktopPath,
        "[Desktop Entry]\nType=Application\nExec=/usr/bin/demo\nIcon=demo\n"
      );
      writeFileSync(iconPath, makeTinyPng(1, 2, 3));
      const t0 = new Date(1_700_000_000_000);
      utimesSync(desktopPath, t0, t0);
      utimesSync(iconPath, t0, t0);

      const outPath = path.join(tempDir, "cache.png");
      const result = await extractLinuxAppIconToFile("org.example.demo", outPath, 128, {
        homeDir: tempDir,
        env: { XDG_DATA_HOME: xdgData, XDG_DATA_DIRS: xdgData },
        extraDesktopDirs: [],
        pixmapsDirs: []
      });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.appPath).toBe(iconPath);
        expect(result.outputPath).toBe(outPath);
        expect(result.watchedPaths).toEqual([desktopPath]);
        expect(isPngBuffer(readFileSync(outPath))).toBe(true);
      }
    }
  );

  test.skipIf(process.platform === "win32")(
    "guards against cache-busting missing binaries, generic reverse-DNS tail collisions, and relative Icon= traversal",
    async () => {
      const xdgData = path.join(tempDir, "xdg-guard");
      const desktopDir = path.join(xdgData, "applications");
      const iconDir = path.join(xdgData, "icons", "hicolor", "128x128", "apps");
      mkdirSync(desktopDir, { recursive: true });
      mkdirSync(iconDir, { recursive: true });

      // 1. Removed/missing binary inside a still-existing app dir must NOT be recorded in watchedPaths
      const staleAppDir = path.join(tempDir, "opt", "RemovedBinApp");
      mkdirSync(path.join(staleAppDir, "resources"), { recursive: true });
      const appDirIcon = path.join(staleAppDir, "resources", "app-icon.png");
      writeFileSync(appDirIcon, makeTinyPng(10, 20, 30));
      const missingBinary = path.join(staleAppDir, "removed-binary");

      // 2. Unrelated app with generic tail `.client` / `app.png` must NOT match `com.spotify.client` or `com.unknown.app`
      writeFileSync(
        path.join(desktopDir, "org.unrelated.client.desktop"),
        "[Desktop Entry]\nType=Application\nExec=/usr/bin/unrelated\nIcon=unrelated\n"
      );
      writeFileSync(path.join(iconDir, "unrelated.png"), makeTinyPng(50, 60, 70));
      writeFileSync(path.join(iconDir, "app.png"), makeTinyPng(80, 90, 100));
      writeFileSync(path.join(iconDir, "desktop.png"), makeTinyPng(80, 90, 100));

      // 3. Relative traversal in non-absolute Icon= must NEVER read files outside iconRoots
      const secretPng = path.join(tempDir, "secret.png");
      writeFileSync(secretPng, makeTinyPng(255, 0, 0));
      writeFileSync(
        path.join(desktopDir, "org.evil.traversal.desktop"),
        "[Desktop Entry]\nType=Application\nExec=/usr/bin/traversal\nIcon=../../../../../secret.png\n"
      );
      writeFileSync(
        path.join(desktopDir, "org.evil.subdir.desktop"),
        "[Desktop Entry]\nType=Application\nExec=/usr/bin/subdir\nIcon=nested/icon.png\n"
      );

      const opts = {
        homeDir: tempDir,
        env: { XDG_DATA_HOME: xdgData, XDG_DATA_DIRS: xdgData },
        extraDesktopDirs: [],
        pixmapsDirs: []
      };

      const staleRes = await resolveLinuxAppIcon(missingBinary, opts);
      expect(staleRes?.sourcePath).toBe(appDirIcon);
      expect(staleRes?.watchedPaths).toEqual([]);

      expect(await resolveLinuxAppIcon("com.spotify.client", opts)).toBeNull();
      expect(await resolveLinuxAppIcon("com.unknown.app", opts)).toBeNull();
      expect(await resolveLinuxAppIcon("com.unknown.desktop", opts)).toBeNull();

      expect(await resolveLinuxAppIcon("org.evil.traversal", opts)).toBeNull();
      expect(await resolveLinuxAppIcon("org.evil.subdir", opts)).toBeNull();
    }
  );
});
