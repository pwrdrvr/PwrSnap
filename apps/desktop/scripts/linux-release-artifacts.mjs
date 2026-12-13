import assert from "node:assert/strict";
import { isCliEntrypoint } from "../../../scripts/lib/cli-entrypoint.mjs";
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, openSync, readSync, readdirSync, readFileSync, lstatSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const LINUX_ARCHITECTURES = ["x64", "arm64"];
export const LINUX_FORMATS = ["deb", "rpm", "pacman", "tar.gz"];

export function linuxArtifactName(version, arch, format) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) || !LINUX_ARCHITECTURES.includes(arch) || !LINUX_FORMATS.includes(format)) {
    throw new Error(`Unsupported Linux release: ${version}/${arch}/${format}`);
  }
  const packageArch = arch === "x64" ? (format === "deb" ? "amd64" : format === "rpm" ? "x86_64" : arch)
    : (format === "rpm" || format === "pacman" ? "aarch64" : arch);
  return `PwrSnap-${version}-linux-${packageArch}.${format}`;
}

export function linuxAliasName(arch, format) {
  return `PwrSnap-linux-${arch}.${format}`;
}

export function linuxManifestName(arch) {
  return arch === "x64" ? "latest-linux.yml" : `latest-linux-${arch}.yml`;
}

export function linuxReleaseAssetNames(version, arch) {
  return [
    ...LINUX_FORMATS.flatMap(format => [linuxArtifactName(version, arch, format), linuxAliasName(arch, format)]),
    linuxManifestName(arch), `PwrSnap-linux-${arch}-SHA256SUMS`
  ];
}

// Bound memory independently of package size, including in the publish job.
function hashes(path) {
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && stat.size > 0, `Missing or empty Linux artifact: ${path}`);
  const sha256 = createHash("sha256");
  const sha512 = createHash("sha512");
  const buffer = Buffer.alloc(1024 * 1024);
  const fd = openSync(path, "r");
  try {
    let count;
    while ((count = readSync(fd, buffer)) > 0) {
      sha256.update(buffer.subarray(0, count));
      sha512.update(buffer.subarray(0, count));
    }
  } finally { closeSync(fd); }
  return { size: stat.size, sha256: sha256.digest("hex"), sha512: sha512.digest("base64") };
}

function metadata(dist, version, arch, write) {
  const checksums = [];
  const files = [];
  for (const format of LINUX_FORMATS) {
    const url = linuxArtifactName(version, arch, format);
    const path = join(dist, url);
    const { sha256, sha512, size } = hashes(path);
    const alias = linuxAliasName(arch, format);
    const stable = join(dist, alias);
    if (write) copyFileSync(path, stable);
    else assert.equal(hashes(stable).sha256, sha256, alias);
    checksums.push(`${sha256}  ${url}`, `${sha256}  ${alias}`);
    if (format !== "tar.gz") files.push({ url, size, sha512 });
  }
  const manifest = { version, files, path: files[0].url, sha512: files[0].sha512 };
  const feed = join(dist, linuxManifestName(arch));
  const sums = join(dist, `PwrSnap-linux-${arch}-SHA256SUMS`);
  const content = checksums.join("\n") + "\n";
  if (write) {
    // JSON is a YAML subset. No serialization dependency in the publish job.
    writeFileSync(feed, JSON.stringify({ ...manifest, releaseDate: new Date().toISOString() }, null, 2) + "\n");
    writeFileSync(sums, content);
  } else {
    const {releaseDate, ...actual} = JSON.parse(readFileSync(feed, "utf8"));
    assert.ok(Number.isFinite(Date.parse(releaseDate)));
    assert.deepEqual(actual, manifest);
    assert.equal(readFileSync(sums, "utf8"), content);
  }
}

export function writeLinuxReleaseArtifacts(dist, version, arch) {
  metadata(dist, version, arch, true);
}

export function verifyLinuxRelease(dist, version) {
  const expected = LINUX_ARCHITECTURES.flatMap(arch => linuxReleaseAssetNames(version, arch));
  assert.deepEqual(readdirSync(dist).sort(), expected.sort());
  for (const arch of LINUX_ARCHITECTURES) metadata(dist, version, arch, false);
}

if (isCliEntrypoint(import.meta.url)) verifyLinuxRelease(process.argv[2], process.argv[3]);
