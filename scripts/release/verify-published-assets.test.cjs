// Standalone Node tests: the audit workflow intentionally installs no dependencies.
const assert = require("node:assert/strict");
const { mkdtemp, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const helpers = import("./verify-published-assets.mjs");

test("a verified asset snapshot detects later replacement but allows promotion and reordering", async () => {
  const { verifyPublishedMetadata } = await helpers;
  const tag = "v1.4.15";
  const mac = { name: "PwrSnap-1.4.15-universal.dmg", state: "uploaded", size: 3, digest: `sha256:${"a".repeat(64)}` };
  const win = { ...mac, name: "PwrSnap-1.4.15-windows-x64-setup.exe", digest: `sha256:${"b".repeat(64)}` };
  const snapshot = { tag_name: tag, draft: false, prerelease: true, assets: [mac, win] };
  const promoted = { ...snapshot, prerelease: false, assets: [win, mac] };
  verifyPublishedMetadata(snapshot, promoted, tag);

  for (const replacement of [
    { ...win, digest: mac.digest },
    { ...win, size: win.size + 1 },
    { ...win, name: "unexpected.exe" },
  ]) {
    assert.throws(() => verifyPublishedMetadata(snapshot, { ...promoted, assets: [mac, replacement] }, tag), /differ/);
  }
  assert.throws(() => verifyPublishedMetadata(snapshot, { ...promoted, tag_name: "v1.4.14" }, tag), /tag/);
  assert.throws(() => verifyPublishedMetadata(snapshot, { ...promoted, assets: [mac] }, tag), /differ/);
});

test("published metadata must describe exactly the retained bytes and tagged notes", async (t) => {
  const { verifyPublishedAssets } = await helpers;
  const dir = await mkdtemp(join(tmpdir(), "pwrsnap-verify-release-"));
  t.after(() => rm(dir, { recursive: true }));
  const file = join(dir, "PwrSnap.dmg");
  await writeFile(file, "abc");
  const tag = "v1.4.9";
  const notes = "\nRelease notes\n";
  // Known SHA-256 of "abc", independent of the verifier's hashing code.
  const asset = {
    name: "PwrSnap.dmg",
    state: "uploaded",
    size: 3,
    digest: "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  };
  const release = { tag_name: tag, draft: false, body: "Release notes", assets: [asset] };
  const check = (metadata) => verifyPublishedAssets(metadata, [file], { tag, notes });

  await check(release);
  for (const assets of [[], [asset, asset], [{ ...asset, name: "other.dmg" }],
    [{ ...asset, size: 4 }], [{ ...asset, state: "starter" }], [{ ...asset, digest: null }]]) {
    await assert.rejects(check({ ...release, assets }), /asset/i);
  }
  await assert.rejects(check({ ...release, draft: true }), /draft/i);
  await assert.rejects(check({ ...release, body: "Different notes" }), /notes/i);
  await writeFile(file, "xyz");
  await assert.rejects(check(release), /digest/i);
});
