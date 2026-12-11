import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { basename } from "node:path";
import { isCliEntrypoint } from "../lib/cli-entrypoint.mjs";

export async function verifyPublishedAssets(release, files, { tag, notes }) {
  assert.equal(release.tag_name, tag, "Unexpected release tag");
  assert.equal(release.draft, false, "Release is still a draft");
  assert.ok(notes.trim(), "Tagged release notes are empty");
  assert.equal(release.body?.trim(), notes.trim(), "Release notes differ from the tagged changelog");
  assert.ok(files.length > 0, "Retained release assets are required");
  assert.equal(release.assets.length, files.length, "Release asset inventory differs from retained artifacts");
  const assets = new Map(release.assets.map((asset) => [asset.name, asset]));
  assert.equal(assets.size, files.length, "Release has duplicate assets");

  for (const file of files) {
    const name = basename(file);
    const asset = assets.get(name);
    assert.equal(asset?.state, "uploaded", `Release asset ${name} is missing, incomplete, or duplicated in the input`);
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
  const [tag, notesFile, metadataFile, ...files] = process.argv.slice(2);
  assert.ok(tag && notesFile && metadataFile && files.length,
    "Usage: verify-published-assets.mjs <tag> <notes-file> <release-json> <artifact-files...>");
  const notes = await readFile(notesFile, "utf8");
  const release = JSON.parse(await readFile(metadataFile, "utf8"));
  await verifyPublishedAssets(release, files, { tag, notes });
  console.log(`Verified ${files.length} published assets and release notes against retained artifacts for ${tag}`);
}
