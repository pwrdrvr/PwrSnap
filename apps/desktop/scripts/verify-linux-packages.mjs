#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, openSync, readSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { extractFile } from "@electron/asar";
import { isCliEntrypoint } from "../../../scripts/lib/cli-entrypoint.mjs";
import { LINUX_FORMATS, linuxArtifactName } from "./linux-release-artifacts.mjs";

export function verifyLinuxDesktopIcons(root, desktop) {
  assert.match(desktop, /^Icon=pwrsnap$/m);
  for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) {
    const icon = readFileSync(join(root, "usr", "share", "icons", "hicolor", `${size}x${size}`, "apps", "pwrsnap.png"));
    assert.equal(icon.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "Launcher icon must be a PNG");
    assert.equal(icon.readUInt32BE(16), size, "Launcher icon width must match its theme directory");
    assert.equal(icon.readUInt32BE(20), size, "Launcher icon height must match its theme directory");
  }
}

// The pinned ArchiveTarget wraps portable tar files in the artifact basename.
export function verifyExtractedLinuxPayload({ root, format, asset, arch }) {
  const appRoot = format === "tar.gz" ? join(root, basename(asset, ".tar.gz")) : join(root, "opt", "PwrSnap");
  const resources = join(appRoot, "resources");
  const desktopId = "com.pwrdrvr.pwrsnap";
  const desktopName = `${desktopId}.desktop`;
  const manifest = JSON.parse(extractFile(join(resources, "app.asar"), "package.json").toString("utf8"));
  assert.equal(manifest.desktopName, desktopName, "Electron must use the packaged portal identity");
  const marker = join(resources, "package-type");
  if (format === "tar.gz") assert.throws(() => statSync(marker), /ENOENT/);
  else {
    assert.equal(readFileSync(marker, "utf8").trim(), format);
    const config = readFileSync(join(resources, "app-update.yml"), "utf8");
    for (const field of ["repo: PwrSnap", "owner: pwrdrvr", "provider: github"]) {
      assert.ok(config.split("\n").includes(field), field);
    }
    const desktopPath = join(root, "usr", "share", "applications", desktopName);
    const desktop = readFileSync(desktopPath, "utf8");
    execFileSync("desktop-file-validate", [desktopPath]);
    assert.doesNotMatch(desktop, /--no-sandbox/);
    assert.ok(desktop.split("\n").includes(`StartupWMClass=${desktopId}`));
    assert.match(desktop, /Exec=.*\/opt\/PwrSnap\/pwrsnap/);
    verifyLinuxDesktopIcons(root, desktop);
  }
  for (const path of ["pwrsnap", "chrome-sandbox", "chrome_crashpad_handler", "libffmpeg.so", "resources/pwrsnap-mcp",
    `resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/linux-${arch}.node`]) {
    const file = join(appRoot, path);
    verifyLinuxElf(file, arch);
    if (!path.endsWith(".node") && !path.endsWith(".so")) assert.ok(statSync(file).mode & 0o111, file);
  }
  for (const notice of ["LICENSE.electron.txt", "LICENSES.chromium.html"]) {
    assert.ok(statSync(join(appRoot, notice)).size > 0, notice);
  }
  // The Electron codec library is required. The separate FFmpeg CLI must
  // be supplied by the distro under its own terms.
  assert.ok(!existsSync(join(resources, "PwrSnapFFmpeg")));
  execFileSync(process.execPath, [fileURLToPath(new URL("./verify-asar-contents.mjs", import.meta.url)), appRoot],
    { stdio: "inherit", env: {...process.env, PWRSNAP_TARGET_ARCH: arch} });
  assert.match(readFileSync(join(resources, "THIRD_PARTY_LICENSES"), "utf8"), /@img\/sharp-wasm32@/);
  for (const file of ["LICENSE", "THIRD_PARTY_LICENSES", "CHANGELOG.md"]) {
    assert.ok(statSync(join(resources, file)).size > 0, `Missing notice: ${file}`);
  }
}

export function verifyLinuxElf(path, arch) {
  const bytes = Buffer.alloc(20);
  const fd = openSync(path, "r");
  try {
    assert.equal(readSync(fd, bytes), bytes.length);
    assert.equal(bytes.toString("hex", 0, 6), "7f454c460201", path);
    assert.equal(bytes.readUInt16LE(18), {x64: 62, arm64: 183}[arch], path);
  } finally { closeSync(fd); }
}

export function checkDependencies(format, names) {
  const required = {
    deb: ["pkexec", "apt", "gir1.2-wnck-3.0", "gir1.2-gstreamer-1.0", "gir1.2-gtk-3.0", "gstreamer1.0-pipewire", "gstreamer1.0-plugins-base", "gstreamer1.0-plugins-good"],
    rpm: ["polkit", "rpm", "libwnck3", "gtk3", "pipewire-gstreamer", "gstreamer1-plugins-base", "gstreamer1-plugins-good"],
    pacman: ["polkit", "pacman", "libwnck3", "gtk3", "gst-plugin-pipewire", "gst-plugins-base", "gst-plugins-good"]
  }[format];
  for (const dep of [...required, "nss", "gjs", "xdg-desktop-portal", "ffmpeg"]) {
    const name = format === "deb" && dep === "nss" ? "libnss3" : dep;
    assert.ok(names.includes(name), `Missing ${format} dependency ${name}`);
  }
}

function runCli() {
  if (process.platform !== "linux") throw new Error("Linux package validation requires Linux tools");
  const [dist, version] = process.argv.slice(2);
  if (!dist || !version) throw new Error("Usage: verify-linux-packages.mjs <dist> <version>");
  const arch = process.arch;
  for (const format of LINUX_FORMATS) {
    const asset = join(dist, linuxArtifactName(version, arch, format));
    const root = mkdtempSync(join(tmpdir(), "pwrsnap-package-check-"));
    try {
      if (format === "deb") {
        const fields = execFileSync("dpkg-deb", ["-f", asset, "Package", "Architecture", "Version"], { encoding: "utf8" });
        assert.ok(fields.includes(`Version: ${version.replaceAll("-", "~")}\n`));
        assert.match(execFileSync("dpkg-deb", ["-f", asset, "Description"], {encoding: "utf8"}), /^\S/);
        assert.match(fields, /Package: pwrsnap\n/);
        assert.match(fields, new RegExp(`Architecture: ${arch === "x64" ? "amd64" : "arm64"}\\n`));
        checkDependencies(format, execFileSync("dpkg-deb", ["-f", asset, "Depends"], {encoding:"utf8"}).trim().split(/[ ,|]+/));
        execFileSync("dpkg-deb", ["-x", asset, root]);
      } else if (format === "rpm") {
        // rpm can try to initialize a system database even for a file query.
        const query = (...args) => execFileSync("rpm", [
          "--dbpath", join(root, "rpmdb"), "-qp", ...args, asset
        ], {encoding: "utf8"}).trim();
        const fields = query("--queryformat", "%{NAME} %{ARCH} %{VERSION}");
        assert.equal(fields, `pwrsnap ${arch === "x64" ? "x86_64" : "aarch64"} ${version.replaceAll("-", "~")}`);
        checkDependencies(format, query("--requires").split("\n").map(name => name.replace(/^\/usr\/bin\//, "")));
        // rpm2cpio understands RPM 6 headers that libarchive can reject.
        execFileSync("bash", ["-o", "pipefail", "-c",
          'rpm2cpio "$1" | (cd "$2" && cpio -idm --quiet --no-absolute-filenames)',
          "extract-rpm", asset, root]);
      } else {
        execFileSync("tar", ["-xf", asset, "-C", root]);
        if (format === "pacman") {
          const info = readFileSync(join(root, ".PKGINFO"), "utf8");
          checkDependencies(format, [...info.matchAll(/^depend = (.+)$/gm)].map(m => m[1]));
          assert.ok(info.includes("pkgver = " + version.replaceAll("-", "_") + "-"));
          assert.match(info, /^pkgdesc = \S/m);
          assert.match(info, /^pkgname = pwrsnap$/m);
          assert.match(info, new RegExp(`^arch = ${arch === "x64" ? "x86_64" : "aarch64"}$`, "m"));
        }
      }
      verifyExtractedLinuxPayload({ root, format, asset, arch });
      console.log(`Verified ${format}/${arch} package metadata, payload, notices and updater identity`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
}

if (isCliEntrypoint(import.meta.url)) runCli();
