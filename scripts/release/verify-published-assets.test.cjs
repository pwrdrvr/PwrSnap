// Standalone Node tests: the audit workflow intentionally installs no dependencies.
const assert = require("node:assert/strict");
const { mkdtemp, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const helpers = import("./verify-published-assets.mjs");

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
