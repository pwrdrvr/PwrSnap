import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { basename } from "node:path";
import { isCliEntrypoint } from "../lib/cli-entrypoint.mjs";

function publishedInventory(release, tag) {
  assert.equal(release.tag_name, tag, "Unexpected release tag");
  assert.equal(release.draft, false, "Release is still a draft");
  assert.ok(release.assets.length > 0, "Release assets are required");
  const assets = new Map();
  for (const { name, size, digest, state } of release.assets) {
    assert.ok(name && !assets.has(name), "Release has an unnamed or duplicate asset");
    assert.equal(state, "uploaded", `Release asset ${name} is incomplete`);
    assert.ok(Number.isSafeInteger(size) && size >= 0, `Release asset ${name} has an invalid size`);
    assert.match(digest ?? "", /^sha256:[a-f0-9]{64}$/, `Release asset ${name} has an unavailable digest`);
    assets.set(name, { size, digest });
  }
  return assets;
}

export function verifyPublishedMetadata(snapshot, current, tag) {
  assert.deepEqual(publishedInventory(current, tag), publishedInventory(snapshot, tag),
    "Current release asset names, sizes or digests differ from the verified CI snapshot");
}

export async function verifyPublishedAssets(release, files, { tag, notes }) {
  const assets = publishedInventory(release, tag);
  assert.ok(notes.trim(), "Tagged release notes are empty");
  assert.equal(release.body?.trim(), notes.trim(), "Release notes differ from the tagged changelog");
  assert.ok(files.length > 0, "Retained release assets are required");
  assert.equal(assets.size, files.length, "Release asset inventory differs from retained artifacts");

  for (const file of files) {
    const name = basename(file);
    const asset = assets.get(name);
    assert.ok(asset, `Release asset ${name} is missing or duplicated in the input`);
    const info = await lstat(file);
    assert.ok(info.isFile(), `Retained asset ${name} must be a regular file`);
    assert.equal(asset.size, info.size, `Release asset ${name} has a different size`);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    assert.equal(asset.digest, `sha256:${hash.digest("hex")}`, `Release asset ${name} has a different or unavailable digest`);
    assets.delete(name);
  }
}

if (isCliEntrypoint(import.meta.url)) {
  if (process.argv[2] === "--compare-metadata") {
    const [tag, snapshotFile, currentFile] = process.argv.slice(3);
    assert.ok(tag && snapshotFile && currentFile,
      "Usage: verify-published-assets.mjs --compare-metadata <tag> <verified-json> <current-json>");
    const snapshot = JSON.parse(await readFile(snapshotFile, "utf8"));
    const current = JSON.parse(await readFile(currentFile, "utf8"));
    verifyPublishedMetadata(snapshot, current, tag);
    console.log(`Current ${tag} assets match the verified CI snapshot`);
    process.exit(0);
  }
  const [tag, notesFile, metadataFile, ...files] = process.argv.slice(2);
  assert.ok(tag && notesFile && metadataFile && files.length,
    "Usage: verify-published-assets.mjs <tag> <notes-file> <release-json> <artifact-files...>");
  const notes = await readFile(notesFile, "utf8");
  const release = JSON.parse(await readFile(metadataFile, "utf8"));
  await verifyPublishedAssets(release, files, { tag, notes });
  console.log(`Verified ${files.length} published assets and release notes against retained artifacts for ${tag}`);
}
