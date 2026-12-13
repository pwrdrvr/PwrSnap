import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  isSafeWindowsIconPath,
  isValidWindowsExeIdentifier
} from "../app-icons/app-icon-paths";
import { encodeRgbaPng, isPngBuffer } from "../app-icons/icon-formats";
import {
  extractWindowsAppIconToFile,
  isIgnoredWindowsHelperExe,
  parseAppxManifestLogoPaths,
  rankMsixAssetVariants
} from "../app-icons/windows-app-icons";

function makeTinyPng(r = 12, g = 34, b = 56, size = 16): Buffer {
  const rgba = Buffer.alloc(size * size * 4);
  for (let i = 0; i < size * size; i += 1) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = 255;
  }
  return encodeRgbaPng(size, size, rgba);
}

function buildIcoWithPng(png: Buffer): Buffer {
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  header[6] = 64;
  header[7] = 64;
  header.writeUInt16LE(1, 10);
  header.writeUInt16LE(32, 12);
  header.writeUInt32LE(png.length, 14);
  header.writeUInt32LE(22, 18);
  return Buffer.concat([header, png]);
}

function buildMinimalPe64WithPngIcon(png: Buffer): Buffer {
  const peOffset = 0x80;
  const optSize = 240;
  const dataDirOffsetInOpt = 112;
  const rvaCountOffsetInOpt = 108;
  const sectionTableOffset = peOffset + 24 + optSize;
  const rsrcRva = 0x2000;
  const rsrcRawOffset = 0x400;

  const type3DirOff = 32;
  const type3DirSize = 24;
  const type14DirOff = type3DirOff + type3DirSize;
  const type14DirSize = 24;
  const iconLeafStart = type14DirOff + type14DirSize;
  const groupLeafStart = iconLeafStart + 40;
  const groupDataOff = groupLeafStart + 40;
  const groupDataSize = 20;
  const iconDataOff = groupDataOff + groupDataSize;

  const rsrc = Buffer.alloc(iconDataOff + png.length);
  rsrc.writeUInt16LE(2, 14);
  rsrc.writeUInt32LE(3, 16);
  rsrc.writeUInt32LE((0x80000000 | type3DirOff) >>> 0, 20);
  rsrc.writeUInt32LE(14, 24);
  rsrc.writeUInt32LE((0x80000000 | type14DirOff) >>> 0, 28);

  rsrc.writeUInt16LE(1, type3DirOff + 14);
  rsrc.writeUInt32LE(1, type3DirOff + 16);
  rsrc.writeUInt32LE((0x80000000 | iconLeafStart) >>> 0, type3DirOff + 20);
  rsrc.writeUInt16LE(1, iconLeafStart + 14);
  rsrc.writeUInt32LE(1033, iconLeafStart + 16);
  rsrc.writeUInt32LE(iconLeafStart + 24, iconLeafStart + 20);
  rsrc.writeUInt32LE(rsrcRva + iconDataOff, iconLeafStart + 24);
  rsrc.writeUInt32LE(png.length, iconLeafStart + 28);
  png.copy(rsrc, iconDataOff);

  rsrc.writeUInt16LE(1, type14DirOff + 14);
  rsrc.writeUInt32LE(1, type14DirOff + 16);
  rsrc.writeUInt32LE((0x80000000 | groupLeafStart) >>> 0, type14DirOff + 20);
  rsrc.writeUInt16LE(1, groupLeafStart + 14);
  rsrc.writeUInt32LE(1033, groupLeafStart + 16);
  rsrc.writeUInt32LE(groupLeafStart + 24, groupLeafStart + 20);
  rsrc.writeUInt32LE(rsrcRva + groupDataOff, groupLeafStart + 24);
  rsrc.writeUInt32LE(groupDataSize, groupLeafStart + 28);

  rsrc.writeUInt16LE(0, groupDataOff);
  rsrc.writeUInt16LE(1, groupDataOff + 2);
  rsrc.writeUInt16LE(1, groupDataOff + 4);
  rsrc[groupDataOff + 6] = 64;
  rsrc[groupDataOff + 7] = 64;
  rsrc.writeUInt16LE(1, groupDataOff + 10);
  rsrc.writeUInt16LE(32, groupDataOff + 12);
  rsrc.writeUInt32LE(png.length, groupDataOff + 14);
  rsrc.writeUInt16LE(1, groupDataOff + 18);

  const pe = Buffer.alloc(rsrcRawOffset + rsrc.length);
  pe[0] = 0x4d;
  pe[1] = 0x5a;
  pe.writeUInt32LE(peOffset, 0x3c);
  pe.write("PE\0\0", peOffset, "latin1");
  pe.writeUInt16LE(1, peOffset + 6);
  pe.writeUInt16LE(optSize, peOffset + 20);

  const optOffset = peOffset + 24;
  pe.writeUInt16LE(0x20b, optOffset);
  pe.writeUInt32LE(16, optOffset + rvaCountOffsetInOpt);
  pe.writeUInt32LE(rsrcRva, optOffset + dataDirOffsetInOpt + 16);
  pe.writeUInt32LE(rsrc.length, optOffset + dataDirOffsetInOpt + 20);

  pe.write(".rsrc\0\0\0", sectionTableOffset, "latin1");
  pe.writeUInt32LE(rsrc.length, sectionTableOffset + 8);
  pe.writeUInt32LE(rsrcRva, sectionTableOffset + 12);
  pe.writeUInt32LE(rsrc.length, sectionTableOffset + 16);
  pe.writeUInt32LE(rsrcRawOffset, sectionTableOffset + 20);
  rsrc.copy(pe, rsrcRawOffset);
  return pe;
}

describe("windows-app-icons pure parsers", () => {
  test("parses AppxManifest.xml logos in priority order and rejects traversal/rooted paths", () => {
    const xml = `
      <Package>
        <Properties><Logo>Assets\\StoreLogo.png</Logo></Properties>
        <Applications>
          <Application>
            <uap:VisualElements
              Square44x44Logo="Assets\\Square44x44Logo.png"
              Square150x150Logo="Assets\\Square150x150Logo.png"
              SmallLogo="..\\..\\evil.png"
              Logo="C:\\Windows\\bad.png"
            />
          </Application>
        </Applications>
      </Package>
    `;
    expect(parseAppxManifestLogoPaths(xml)).toEqual([
      "Assets\\Square44x44Logo.png",
      "Assets\\Square150x150Logo.png",
      "Assets\\StoreLogo.png"
    ]);
  });

  test("ranks MRT asset variants preferring unplated PNG at targetsize-48 over contrast/lower scales", () => {
    const ranked = rankMsixAssetVariants("Square44x44Logo", [
      "Square44x44Logo.contrast-black_scale-200.png",
      "Square44x44Logo.scale-100.png",
      "Square44x44Logo.targetsize-48_altform-unplated.png",
      "Unrelated.png"
    ]);
    expect(ranked[0]).toBe("Square44x44Logo.targetsize-48_altform-unplated.png");
    expect(ranked).not.toContain("Unrelated.png");
    expect(ranked.at(-1)).toBe("Square44x44Logo.contrast-black_scale-200.png");
  });

  test("filters installer/updater/MCP helper exe names", () => {
    expect(isIgnoredWindowsHelperExe("uninstall.exe")).toBe(true);
    expect(isIgnoredWindowsHelperExe("Update.exe")).toBe(true);
    expect(isIgnoredWindowsHelperExe("pwrdisk-mcp.exe")).toBe(true);
    expect(isIgnoredWindowsHelperExe("PwrDisk.exe")).toBe(false);
  });

  test("property: rankMsixAssetVariants always ranks standard unplated targetsize-48 PNG above contrast and .ico regardless of input order", () => {
    const baseEntries = [
      "Square44x44Logo.targetsize-48_altform-unplated.png",
      "Square44x44Logo.scale-100.png",
      "Square44x44Logo.contrast-white_targetsize-48.png",
      "Square44x44Logo.ico"
    ];
    fc.assert(
      fc.property(fc.shuffledSubarray(baseEntries, { minLength: 4, maxLength: 4 }), (shuffled) => {
        const ranked = rankMsixAssetVariants("Square44x44Logo", shuffled);
        expect(ranked[0]).toBe("Square44x44Logo.targetsize-48_altform-unplated.png");
        expect(ranked.indexOf("Square44x44Logo.scale-100.png")).toBeLessThan(
          ranked.indexOf("Square44x44Logo.contrast-white_targetsize-48.png")
        );
        expect(ranked.at(-1)).toBe("Square44x44Logo.ico");
      }),
      { numRuns: 30 }
    );
  });

  test("property: isSafeWindowsIconPath and isValidWindowsExeIdentifier reject UNC, mixed-slash prefixes, NUL bytes, and mixed-slash traversal", () => {
    const hostArb = fc.stringMatching(/^[a-z0-9-]{1,12}$/);
    fc.assert(
      fc.property(hostArb, (host) => {
        expect(isSafeWindowsIconPath(`\\\\${host}\\share\\app.exe`)).toBe(false);
        expect(isSafeWindowsIconPath(`//${host}/share/app.exe`)).toBe(false);
        expect(isSafeWindowsIconPath(`\\/${host}\\share\\app.exe`)).toBe(false);
        expect(isSafeWindowsIconPath(`/\\${host}\\share\\app.exe`)).toBe(false);
        expect(isSafeWindowsIconPath(`\\\\?\\C:\\${host}\\app.exe`)).toBe(false);
        expect(isSafeWindowsIconPath(`\\/?\\C:\\${host}\\app.exe`)).toBe(false);
        expect(isSafeWindowsIconPath(`C:\\Apps\\..\\${host}.exe`)).toBe(false);
        expect(isSafeWindowsIconPath(`C:\\Apps\\${host}\0.exe`)).toBe(false);
        expect(isSafeWindowsIconPath(`C:\\Program Files\\${host}\\app.exe`)).toBe(true);

        expect(isValidWindowsExeIdentifier(`C:\\Apps/../${host}.exe`)).toBe(false);
        expect(isValidWindowsExeIdentifier(`C:\\Apps\\../${host}.exe`)).toBe(false);
        expect(isValidWindowsExeIdentifier(`C:\\Apps/..\\${host}.exe`)).toBe(false);
        expect(isValidWindowsExeIdentifier(`C:\\Apps/${host}.exe`)).toBe(false);
        expect(isValidWindowsExeIdentifier(`C:\\Apps\\${host}\0.exe`)).toBe(false);
        expect(isValidWindowsExeIdentifier(`C:\\Program Files\\${host}\\app.exe`)).toBe(true);
      }),
      { numRuns: 40 }
    );
  });
});

describe("windows-app-icons filesystem resolution", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pwrsnap-win-icons-")));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  test("prioritizes MSIX AppxManifest.xml MRT logos (including nested bin/) ahead of native Shell helper", async () => {
    const msixRoot = path.join(tempDir, "AgileBits.1Password_8.0");
    const assetsDir = path.join(msixRoot, "Assets");
    const msixBinDir = path.join(msixRoot, "bin");
    mkdirSync(assetsDir, { recursive: true });
    mkdirSync(msixBinDir, { recursive: true });

    const manifestPath = path.join(msixRoot, "AppxManifest.xml");
    writeFileSync(
      manifestPath,
      `<Package><Applications><Application><uap:VisualElements Square44x44Logo="Assets\\Square44x44Logo.png" /></Application></Applications></Package>`
    );
    const pngUnplated = makeTinyPng(10, 20, 30, 48);
    const pngBase = makeTinyPng(1, 1, 1, 44);
    const pngContrast = makeTinyPng(255, 0, 0, 48);
    const preferredLogoPath = path.join(
      assetsDir,
      "Square44x44Logo.targetsize-48_altform-unplated.png"
    );
    // Ship the bare base asset alongside MRT variants: MRT ranking must still win!
    writeFileSync(path.join(assetsDir, "Square44x44Logo.png"), pngBase);
    writeFileSync(preferredLogoPath, pngUnplated);
    writeFileSync(path.join(assetsDir, "Square44x44Logo.contrast-black_scale-200.png"), pngContrast);

    const msixExe = path.join(msixRoot, "1password-mcp.exe");
    const msixNestedExe = path.join(msixBinDir, "helper-mcp.exe");
    writeFileSync(msixExe, "stub");
    writeFileSync(msixNestedExe, "stub");

    const nativeHelper = vi.fn();
    const out1 = path.join(tempDir, "out-msix-1.png");
    const res1 = await extractWindowsAppIconToFile(msixExe, out1, 128, {
      homeDir: tempDir,
      extractWithNativeHelper: nativeHelper
    });
    expect(res1.ok).toBe(true);
    if (res1.ok) {
      expect(res1.appPath).toBe(preferredLogoPath);
      expect(res1.watchedPaths).toContain(manifestPath);
      expect(readFileSync(out1).equals(pngUnplated)).toBe(true);
    }

    const out2 = path.join(tempDir, "out-msix-2.png");
    const res2 = await extractWindowsAppIconToFile(msixNestedExe, out2, 128, {
      homeDir: tempDir,
      extractWithNativeHelper: nativeHelper
    });
    expect(res2.ok).toBe(true);
    if (res2.ok) {
      expect(res2.appPath).toBe(preferredLogoPath);
      expect(res2.watchedPaths).toContain(manifestPath);
    }
    expect(nativeHelper).not.toHaveBeenCalled();
  });

  test("resolves helper .exe inside resources/ or bin/ via parent app.ico or parent GUI .exe PE icon instead of generic Shell icon", async () => {
    // 1. Parent app.ico fallback
    const classicApp = path.join(tempDir, "PwrDisk");
    const resourcesDir = path.join(classicApp, "resources");
    mkdirSync(resourcesDir, { recursive: true });
    const helperExe = path.join(resourcesDir, "pwrdisk-mcp.exe");
    writeFileSync(helperExe, "helper binary with no PE icon");
    const icoPng = makeTinyPng(44, 55, 66, 32);
    const icoPath = path.join(classicApp, "app.ico");
    writeFileSync(icoPath, buildIcoWithPng(icoPng));

    const nativeHelper = vi.fn();
    const outIco = path.join(tempDir, "out-ico.png");
    const icoRes = await extractWindowsAppIconToFile(helperExe, outIco, 128, {
      homeDir: tempDir,
      extractWithNativeHelper: nativeHelper
    });
    expect(icoRes.ok).toBe(true);
    if (icoRes.ok) {
      expect(icoRes.appPath).toBe(icoPath);
      expect(readFileSync(outIco).equals(icoPng)).toBe(true);
    }
    expect(nativeHelper).not.toHaveBeenCalled();

    // 2. Parent GUI .exe PE icon fallback (when no standalone .ico exists)
    const peApp = path.join(tempDir, "AcmeStudio");
    const peBinDir = path.join(peApp, "bin");
    mkdirSync(peBinDir, { recursive: true });
    const peHelperExe = path.join(peBinDir, "acmestudio-cli.exe");
    writeFileSync(peHelperExe, "helper without icon");
    const parentPng = makeTinyPng(77, 88, 99, 64);
    const parentGuiExe = path.join(peApp, "AcmeStudio.exe");
    writeFileSync(parentGuiExe, buildMinimalPe64WithPngIcon(parentPng));
    // Also place an uninstaller exe with a different icon to ensure it's skipped
    writeFileSync(
      path.join(peApp, "uninstall.exe"),
      buildMinimalPe64WithPngIcon(makeTinyPng(255, 0, 0, 64))
    );

    const outPe = path.join(tempDir, "out-parent-pe.png");
    const peRes = await extractWindowsAppIconToFile(peHelperExe, outPe, 128, {
      homeDir: tempDir,
      extractWithNativeHelper: nativeHelper
    });
    expect(peRes.ok).toBe(true);
    if (peRes.ok) {
      expect(peRes.appPath).toBe(parentGuiExe);
      expect(readFileSync(outPe).equals(parentPng)).toBe(true);
    }
    expect(nativeHelper).not.toHaveBeenCalled();
  });

  test("stops at homeDir and WindowsApps so generic dirs fall through to Shell, and falls back to direct PE when Shell fails", async () => {
    // `<homeDir>/bin` must NOT read `<homeDir>/app.ico`
    const homeBinDir = path.join(tempDir, "bin");
    mkdirSync(homeBinDir, { recursive: true });
    const homeBinExe = path.join(homeBinDir, "orphan-mcp.exe");
    writeFileSync(homeBinExe, "stub");
    writeFileSync(path.join(tempDir, "app.ico"), buildIcoWithPng(makeTinyPng(9, 9, 9)));

    // 0-byte WindowsApps execution alias must fall through to Shell
    const aliasDir = path.join(tempDir, "WindowsApps");
    mkdirSync(aliasDir, { recursive: true });
    const aliasExe = path.join(aliasDir, "wt.exe");
    writeFileSync(aliasExe, "");

    const shellPng = makeTinyPng(12, 34, 56, 48);
    const nativeHelper = vi.fn(async (exePath: string, outPath: string) => {
      writeFileSync(outPath, shellPng);
      return { ok: true as const, appPath: exePath };
    });

    const outHomeBin = path.join(tempDir, "out-home-bin.png");
    const resHomeBin = await extractWindowsAppIconToFile(homeBinExe, outHomeBin, 128, {
      homeDir: tempDir,
      extractWithNativeHelper: nativeHelper
    });
    expect(resHomeBin.ok).toBe(true);
    expect(nativeHelper).toHaveBeenCalledWith(homeBinExe, outHomeBin, 128);

    nativeHelper.mockClear();
    const outAlias = path.join(tempDir, "out-alias.png");
    const resAlias = await extractWindowsAppIconToFile(aliasExe, outAlias, 128, {
      homeDir: tempDir,
      extractWithNativeHelper: nativeHelper
    });
    expect(resAlias.ok).toBe(true);
    expect(nativeHelper).toHaveBeenCalledWith(aliasExe, outAlias, 128);

    // Direct PE fallback when native Shell helper fails or writes empty output
    const directDir = path.join(tempDir, "DirectApp");
    mkdirSync(directDir, { recursive: true });
    const directPng = makeTinyPng(1, 200, 1, 64);
    const directExe = path.join(directDir, "DirectApp.exe");
    writeFileSync(directExe, buildMinimalPe64WithPngIcon(directPng));

    const failingShell = vi.fn(async () => ({ ok: false as const, message: "shell failed" }));
    const outDirect = path.join(tempDir, "out-direct-pe.png");
    const resDirect = await extractWindowsAppIconToFile(directExe, outDirect, 128, {
      homeDir: tempDir,
      extractWithNativeHelper: failingShell
    });
    expect(resDirect.ok).toBe(true);
    expect(failingShell).toHaveBeenCalledTimes(1);
    expect(isPngBuffer(readFileSync(outDirect))).toBe(true);
    expect(readFileSync(outDirect).equals(directPng)).toBe(true);

    // Empty/corrupt Shell output also falls back to PE
    const emptyShell = vi.fn(async (exePath: string, outPath: string) => {
      writeFileSync(outPath, Buffer.alloc(0));
      return { ok: true as const, appPath: exePath };
    });
    const outEmpty = path.join(tempDir, "out-empty-shell.png");
    const resEmpty = await extractWindowsAppIconToFile(directExe, outEmpty, 128, {
      homeDir: tempDir,
      extractWithNativeHelper: emptyShell
    });
    expect(resEmpty.ok).toBe(true);
    expect(readFileSync(outEmpty).equals(directPng)).toBe(true);
  });

  test("rejects UNC, device, and traversal paths without calling Shell", async () => {
    const nativeHelper = vi.fn();
    for (const unsafe of [
      "\\\\evil.example\\share\\mcp.exe",
      "\\\\?\\C:\\Windows\\notepad.exe",
      "C:\\Apps\\..\\Windows\\notepad.exe"
    ]) {
      const res = await extractWindowsAppIconToFile(
        unsafe,
        path.join(tempDir, "never.png"),
        128,
        { homeDir: tempDir, extractWithNativeHelper: nativeHelper }
      );
      expect(res.ok).toBe(false);
    }
    expect(nativeHelper).not.toHaveBeenCalled();
  });
});
