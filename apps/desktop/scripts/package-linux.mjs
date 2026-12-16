import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { pruneSharpNativePackages } from "./sharp-platform-packages.mjs";
import { pruneBetterSqlite3Prebuilds } from "./better-sqlite3-prebuilds.mjs";
import { stagedPnpmConfigEnv } from "./staged-pnpm-config.mjs";
import { LINUX_ARCHITECTURES, LINUX_FORMATS, linuxArtifactName, writeLinuxReleaseArtifacts } from "./linux-release-artifacts.mjs";

const { arch, platform } = process;
if (platform !== "linux" || !LINUX_ARCHITECTURES.includes(arch)) throw new Error("Use a native x64 or arm64 Linux host");
const desktop = fileURLToPath(new URL("../", import.meta.url));
const root = resolve(desktop, "../..");
const stage = join(desktop, "release-stage");
const dist = join(stage, "dist");
const modules = join(stage, "node_modules");
const pnpm = (...args) => execFileSync("pnpm", args, { cwd: root, stdio: "inherit" });

pnpm("licenses:check");
pnpm("build:native");
pnpm("--filter", "@pwrsnap/desktop", "build");
rmSync(stage, { recursive: true, force: true });
pnpm("deploy", "--filter", "@pwrsnap/desktop", "--prod", "--legacy",
  "--config.allow-unused-patches=true", "--config.node-linker=hoisted", stage);
for (const name of ["LICENSE", "THIRD_PARTY_LICENSES", "CHANGELOG.md", ".pnpmfile-global.cjs"]) {
  cpSync(join(root, name), join(stage, name));
}
for (const name of ["build", "out", "electron-builder.yml"]) {
  cpSync(join(desktop, name), join(stage, name), { recursive: true });
}
const target = { nodeModulesDir: modules, platform, arch };
pruneSharpNativePackages(target);
pruneBetterSqlite3Prebuilds(target);

// pnpm's hook adds the wasm edge in the lockfile only. Electron-builder
// follows the on-disk manifest. Replace atomically to break store hardlinks.
function editManifest(dir, fields) {
  const path = join(dir, "package.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  Object.assign(manifest, fields(manifest));
  writeFileSync(path + ".new", JSON.stringify(manifest));
  renameSync(path + ".new", path);
  return manifest;
}
editManifest(join(modules, "sharp"), ({version}) => ({
  optionalDependencies: { "@img/sharp-wasm32": version }
}));
const { version } = editManifest(stage, () => ({
  desktopName: "com.pwrdrvr.pwrsnap.desktop", homepage: "https://github.com/pwrdrvr/PwrSnap"
}));
const icons = join(stage, "build/icons");
mkdirSync(icons, {recursive: true});
for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) {
  await sharp(join(desktop, "build/icon.png")).resize(size).png().toFile(join(icons, size + "x" + size + ".png"));
}
mkdirSync(dist, {recursive: true});
const output = join(stage, "linux-package");
for (const format of LINUX_FORMATS) {
  rmSync(output, { recursive: true, force: true });
  execFileSync(process.execPath, [join(desktop, "node_modules/electron-builder/cli.js"),
    "--linux", format, "--" + arch, "--publish=never", "--config.directories.output=" + output],
    { cwd: stage, stdio: "inherit", env: {...process.env, ...stagedPnpmConfigEnv(stage)} });
  const asset = linuxArtifactName(version, arch, format);
  renameSync(join(output, asset), join(dist, asset));
}
writeLinuxReleaseArtifacts(dist, version, arch);
