// URL parser tests for the custom `pwrsnap-capture://` and
// `pwrsnap-cache://` schemes. The parsers run on the hot path of every
// renderer image fetch — the library grid, the float-over preview, the
// drag-out icon — so a regression here means the entire library shows
// 404s. The capture-id case-preservation rule is the one that bit us
// in commit 8d92916; lock it down.

import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
// Imported for their VALUES, not as literals — this is the pairing that
// broke, so the test has to read what the handlers really produce.
import { VIDEO_AUDIO_ASSET, videoPlaybackAsset } from "../handlers/recording-handlers";
import {
  isDerivedAudioAsset,
  isDerivedPlaybackAsset,
  parseAppIconBundleId,
  parseCacheUrl,
  parseCaptureId,
  parseSourceUrl,
  parseVideoAssetUrl,
  SCHEMES,
  videoAssetUrl
} from "../protocols-parse";

// A valid 64-char lowercase-hex content hash for the per-layer-source URL.
const SHA = "deadbeef".repeat(8);

describe("parseCaptureId", () => {
  test("parses a typical nanoid id from the path", () => {
    expect(parseCaptureId("pwrsnap-capture://r/3eHcq7P_nj6zANFW")).toBe("3eHcq7P_nj6zANFW");
  });

  test("preserves mixed case (the bug commit 8d92916 fixed)", () => {
    // Chromium lowercases the URL authority — but the id sits in the
    // path, so its case must round-trip. Without this guarantee every
    // mixed-case capture id 404s on the very first render.
    expect(parseCaptureId("pwrsnap-capture://r/AbCdEf_GhIjKl")).toBe("AbCdEf_GhIjKl");
  });

  test("tolerates a trailing slash", () => {
    expect(parseCaptureId("pwrsnap-capture://r/abc123/")).toBe("abc123");
  });

  test("strips query cache-busters and hash fragments", () => {
    expect(parseCaptureId("pwrsnap-capture://r/abc123?v=5")).toBe("abc123");
    expect(parseCaptureId("pwrsnap-capture://r/abc123#poster")).toBe("abc123");
  });

  test("returns null for an empty id", () => {
    expect(parseCaptureId("pwrsnap-capture://r/")).toBeNull();
    expect(parseCaptureId("pwrsnap-capture://r/////")).toBeNull();
  });

  test("rejects ids with disallowed characters", () => {
    // nanoid alphabet is [A-Za-z0-9_-]; the parser must refuse anything
    // else so a malformed URL doesn't poison the DB lookup.
    expect(parseCaptureId("pwrsnap-capture://r/abc.png")).toBeNull();
    expect(parseCaptureId("pwrsnap-capture://r/../etc/passwd")).toBeNull();
    expect(parseCaptureId("pwrsnap-capture://r/abc def")).toBeNull();
    expect(parseCaptureId("pwrsnap-capture://r/abc%20def")).toBeNull();
  });

  test("rejects the wrong scheme", () => {
    expect(parseCaptureId("file:///r/abc123")).toBeNull();
    expect(parseCaptureId("pwrsnap-cache://r/abc123")).toBeNull();
    expect(parseCaptureId("https://r/abc123")).toBeNull();
  });

  test("rejects URLs missing the literal 'r' host", () => {
    expect(parseCaptureId("pwrsnap-capture://abc123")).toBeNull();
    expect(parseCaptureId("pwrsnap-capture://x/abc123")).toBeNull();
  });

  test("uses SCHEMES.capture by default", () => {
    expect(parseCaptureId(`${SCHEMES.capture}://r/abc123`)).toBe("abc123");
  });

  test("can parse sizzle project ids with the sizzle scheme", () => {
    expect(parseCaptureId(`${SCHEMES.sizzle}://r/sz_76a98a1b-b4a`, SCHEMES.sizzle))
      .toBe("sz_76a98a1b-b4a");
    expect(parseCaptureId(`${SCHEMES.sizzle}://r/sz_76a98a1b-b4a?v=rendered`, SCHEMES.sizzle))
      .toBe("sz_76a98a1b-b4a");
  });
});

describe("parseSourceUrl", () => {
  test("parses captureId + sha from the `s/` shape", () => {
    expect(parseSourceUrl(`pwrsnap-capture://s/AbCdEf_GhIjKl/${SHA}`)).toEqual({
      captureId: "AbCdEf_GhIjKl",
      sha256: SHA
    });
  });

  test("preserves mixed-case capture id (same case-survival rule as `r/`)", () => {
    expect(parseSourceUrl(`pwrsnap-capture://s/Xy9_Zq/${SHA}`)?.captureId).toBe("Xy9_Zq");
  });

  test("tolerates a trailing slash and strips query/hash", () => {
    expect(parseSourceUrl(`pwrsnap-capture://s/abc123/${SHA}/`)?.sha256).toBe(SHA);
    expect(parseSourceUrl(`pwrsnap-capture://s/abc123/${SHA}?v=1`)?.sha256).toBe(SHA);
    expect(parseSourceUrl(`pwrsnap-capture://s/abc123/${SHA}#x`)?.sha256).toBe(SHA);
  });

  test("rejects a sha that isn't exactly 64 lowercase-hex chars", () => {
    expect(parseSourceUrl("pwrsnap-capture://s/abc/" + "a".repeat(63))).toBeNull();
    expect(parseSourceUrl("pwrsnap-capture://s/abc/" + "a".repeat(65))).toBeNull();
    expect(parseSourceUrl("pwrsnap-capture://s/abc/" + "A".repeat(64))).toBeNull(); // uppercase
    expect(parseSourceUrl("pwrsnap-capture://s/abc/" + "g".repeat(64))).toBeNull(); // non-hex
  });

  test("rejects the base `r/` shape and missing segments", () => {
    expect(parseSourceUrl(`pwrsnap-capture://r/${SHA}`)).toBeNull();
    expect(parseSourceUrl("pwrsnap-capture://s/abc123")).toBeNull(); // no sha
    expect(parseSourceUrl(`pwrsnap-capture://s/${SHA}`)).toBeNull(); // no id segment
  });

  test("rejects path traversal and the wrong scheme", () => {
    expect(parseSourceUrl(`pwrsnap-capture://s/../etc/${SHA}`)).toBeNull();
    expect(parseSourceUrl(`pwrsnap-cache://s/abc/${SHA}`)).toBeNull();
  });

  test("does not match `parseCaptureId` (the two shapes are disjoint)", () => {
    // A base-source URL must not parse as a layer-source URL and vice-versa.
    expect(parseSourceUrl("pwrsnap-capture://r/abc123")).toBeNull();
    expect(parseCaptureId(`pwrsnap-capture://s/abc123/${SHA}`)).toBeNull();
  });
});

describe("parseCacheUrl", () => {
  test("parses (id, width, format) from a well-formed url", () => {
    expect(parseCacheUrl("pwrsnap-cache://r/abc123/640w.webp")).toEqual({
      captureId: "abc123",
      width: 640,
      format: "webp"
    });
  });

  test("preserves mixed-case capture id", () => {
    expect(parseCacheUrl("pwrsnap-cache://r/AbC_xyz/1440w.png")).toEqual({
      captureId: "AbC_xyz",
      width: 1440,
      format: "png"
    });
  });

  test("accepts both png and webp formats", () => {
    expect(parseCacheUrl("pwrsnap-cache://r/abc/256w.png")?.format).toBe("png");
    expect(parseCacheUrl("pwrsnap-cache://r/abc/256w.webp")?.format).toBe("webp");
  });

  test("rejects unsupported formats", () => {
    expect(parseCacheUrl("pwrsnap-cache://r/abc/256w.jpg")).toBeNull();
    expect(parseCacheUrl("pwrsnap-cache://r/abc/256w.jpeg")).toBeNull();
    expect(parseCacheUrl("pwrsnap-cache://r/abc/256w.gif")).toBeNull();
  });

  test("clamps width to (0, 8192]", () => {
    // Width=0 gives a 0-byte output — refuse so we never wedge sharp.
    expect(parseCacheUrl("pwrsnap-cache://r/abc/0w.webp")).toBeNull();
    // 8192 is the upper bound — sharp's max for a single dim.
    expect(parseCacheUrl("pwrsnap-cache://r/abc/8192w.webp")).not.toBeNull();
    // Anything bigger is a DoS — refuse rather than let the renderer
    // worker pool allocate gigabytes of intermediate buffers.
    expect(parseCacheUrl("pwrsnap-cache://r/abc/8193w.webp")).toBeNull();
    expect(parseCacheUrl("pwrsnap-cache://r/abc/99999w.webp")).toBeNull();
  });

  test("rejects malformed width tokens", () => {
    expect(parseCacheUrl("pwrsnap-cache://r/abc/640.webp")).toBeNull(); // missing 'w'
    expect(parseCacheUrl("pwrsnap-cache://r/abc/wwebp")).toBeNull();
    expect(parseCacheUrl("pwrsnap-cache://r/abc/-1w.webp")).toBeNull();
    expect(parseCacheUrl("pwrsnap-cache://r/abc/abcw.webp")).toBeNull();
    expect(parseCacheUrl("pwrsnap-cache://r/abc/640w")).toBeNull(); // missing format
  });

  test("rejects the wrong scheme", () => {
    expect(parseCacheUrl("pwrsnap-capture://r/abc/640w.webp")).toBeNull();
    expect(parseCacheUrl("file:///r/abc/640w.webp")).toBeNull();
  });

  test("rejects extra path segments", () => {
    expect(parseCacheUrl("pwrsnap-cache://r/abc/640w.webp/extra")).toBeNull();
    expect(parseCacheUrl("pwrsnap-cache://r/abc/sub/640w.webp")).toBeNull();
  });

  test("tolerates a single trailing slash", () => {
    expect(parseCacheUrl("pwrsnap-cache://r/abc/640w.webp/")?.captureId).toBe("abc");
  });

  test("strips ?v=<n> cache-buster query suffix", () => {
    // Renderer appends ?v=<overlays_version> so Chromium re-fetches
    // after edits. The query has no semantic meaning to the
    // protocol; the parser must strip it before path-matching or
    // every cache-busted request 404s.
    expect(parseCacheUrl("pwrsnap-cache://r/abc/640w.webp?v=5")).toEqual({
      captureId: "abc",
      width: 640,
      format: "webp"
    });
    expect(parseCacheUrl("pwrsnap-cache://r/abc/72w.png?v=0")).toEqual({
      captureId: "abc",
      width: 72,
      format: "png"
    });
    // Empty query string should also work.
    expect(parseCacheUrl("pwrsnap-cache://r/abc/640w.webp?")).toEqual({
      captureId: "abc",
      width: 640,
      format: "webp"
    });
    // Hash fragments stripped too.
    expect(parseCacheUrl("pwrsnap-cache://r/abc/640w.webp#anchor")).toEqual({
      captureId: "abc",
      width: 640,
      format: "webp"
    });
    // Trailing slash + query.
    expect(parseCacheUrl("pwrsnap-cache://r/abc/640w.webp/?v=99")).toEqual({
      captureId: "abc",
      width: 640,
      format: "webp"
    });
  });
});

describe("parseAppIconBundleId", () => {
  test("parses a typical reverse-DNS bundle id", () => {
    expect(parseAppIconBundleId("pwrsnap-app-icon://r/com.tinyspeck.slackmacgap"))
      .toBe("com.tinyspeck.slackmacgap");
  });

  test("preserves mixed case (com.apple.Terminal would 404 if collapsed)", () => {
    // NSWorkspace.urlForApplication(withBundleIdentifier:) is case-
    // sensitive on the comparison side for some apps. Path-component
    // placement is the whole reason we don't put the id in the host.
    expect(parseAppIconBundleId("pwrsnap-app-icon://r/com.apple.Terminal"))
      .toBe("com.apple.Terminal");
  });

  test("allows the full bundle-id alphabet (letters, digits, dot, underscore, dash)", () => {
    expect(parseAppIconBundleId("pwrsnap-app-icon://r/com.openai.codex"))
      .toBe("com.openai.codex");
    expect(parseAppIconBundleId("pwrsnap-app-icon://r/com.pwrdrvr.synth_air-table_v2"))
      .toBe("com.pwrdrvr.synth_air-table_v2");
  });

  test("decodes a canonical Windows executable identifier", () => {
    expect(
      parseAppIconBundleId(
        "pwrsnap-app-icon://r/C%3A%5CProgram%20Files%5CMicrosoft%20VS%20Code%5CCode.exe"
      )
    ).toBe("C:\\Program Files\\Microsoft VS Code\\Code.exe");
    expect(
      parseAppIconBundleId(
        "pwrsnap-app-icon://r/C%3A%5CWindows%5CSystem32%5CTaskmgr.exe"
      )
    ).toBe("C:\\Windows\\System32\\Taskmgr.exe");
  });

  test("decodes canonical Linux POSIX executable identifiers and rejects unsafe paths", () => {
    expect(
      parseAppIconBundleId(
        `pwrsnap-app-icon://r/${encodeURIComponent("/usr/bin/firefox")}`
      )
    ).toBe("/usr/bin/firefox");
    expect(
      parseAppIconBundleId(
        `pwrsnap-app-icon://r/${encodeURIComponent("/opt/1Password/1password")}`
      )
    ).toBe("/opt/1Password/1password");
    expect(
      parseAppIconBundleId(
        `pwrsnap-app-icon://r/${encodeURIComponent("/usr/bin/../etc/passwd")}`
      )
    ).toBeNull();
    expect(
      parseAppIconBundleId(
        `pwrsnap-app-icon://r/${encodeURIComponent("//server/share/app")}`
      )
    ).toBeNull();
    expect(parseAppIconBundleId("pwrsnap-app-icon://r/..")).toBeNull();
    expect(parseAppIconBundleId("pwrsnap-app-icon://r/.")).toBeNull();
  });

  test("tolerates a trailing slash", () => {
    expect(parseAppIconBundleId("pwrsnap-app-icon://r/com.apple.finder/"))
      .toBe("com.apple.finder");
  });

  test("strips ?v=<n> cache-buster + hash fragments", () => {
    expect(parseAppIconBundleId("pwrsnap-app-icon://r/com.apple.finder?v=17"))
      .toBe("com.apple.finder");
    expect(parseAppIconBundleId("pwrsnap-app-icon://r/com.apple.finder?"))
      .toBe("com.apple.finder");
    expect(parseAppIconBundleId("pwrsnap-app-icon://r/com.apple.finder#anchor"))
      .toBe("com.apple.finder");
  });

  test("returns null for an empty id", () => {
    expect(parseAppIconBundleId("pwrsnap-app-icon://r/")).toBeNull();
    expect(parseAppIconBundleId("pwrsnap-app-icon://r/////")).toBeNull();
  });

  test("rejects unsafe or non-canonical Windows executable identifiers", () => {
    expect(
      parseAppIconBundleId(
        "pwrsnap-app-icon://r/C%3A%5CApps%5C..%5Csecret.exe"
      )
    ).toBeNull();
    expect(
      parseAppIconBundleId(
        `pwrsnap-app-icon://r/${encodeURIComponent("C:\\Apps/../secret.exe")}`
      )
    ).toBeNull();
    expect(
      parseAppIconBundleId(
        `pwrsnap-app-icon://r/${encodeURIComponent("C:\\Apps\\../secret.exe")}`
      )
    ).toBeNull();
    expect(
      parseAppIconBundleId(
        `pwrsnap-app-icon://r/${encodeURIComponent("C:\\Apps/..\\secret.exe")}`
      )
    ).toBeNull();
    expect(
      parseAppIconBundleId(
        "pwrsnap-app-icon://r/%5C%5Cserver%5Cshare%5Capp.exe"
      )
    ).toBeNull();
    expect(
      parseAppIconBundleId(
        "pwrsnap-app-icon://r/C%3A%5CWindows%5CSystem32%5Cnotepad.dll"
      )
    ).toBeNull();
    // Renderer uses encodeURIComponent's uppercase escapes. Reject alternate
    // spellings so one identifier has one cache/protocol representation.
    expect(
      parseAppIconBundleId(
        "pwrsnap-app-icon://r/C%3a%5cWindows%5cSystem32%5cTaskmgr.exe"
      )
    ).toBeNull();
  });

  test("rejects ids with disallowed characters", () => {
    // Bundle-id alphabet is [A-Za-z0-9._-]; slashes, spaces, percent-
    // encoded sequences, anything else must 400 — never let a malformed
    // URL through to the file-system layer.
    expect(parseAppIconBundleId("pwrsnap-app-icon://r/../etc/passwd")).toBeNull();
    expect(parseAppIconBundleId("pwrsnap-app-icon://r/com.apple finder")).toBeNull();
    expect(parseAppIconBundleId("pwrsnap-app-icon://r/com.apple%2Efinder")).toBeNull();
    expect(parseAppIconBundleId("pwrsnap-app-icon://r/com.apple/finder")).toBeNull();
  });

  test("caps length at 256 chars (DoS guard)", () => {
    // Real bundle ids are <100 chars; 256 leaves head-room without
    // letting a pathological URL pass through to the file path layer.
    const ok = "a".repeat(256);
    const tooLong = "a".repeat(257);
    expect(parseAppIconBundleId(`pwrsnap-app-icon://r/${ok}`)).toBe(ok);
    expect(parseAppIconBundleId(`pwrsnap-app-icon://r/${tooLong}`)).toBeNull();
  });

  test("rejects the wrong scheme", () => {
    expect(parseAppIconBundleId("pwrsnap-capture://r/com.apple.finder")).toBeNull();
    expect(parseAppIconBundleId("file:///r/com.apple.finder")).toBeNull();
    expect(parseAppIconBundleId("https://r/com.apple.finder")).toBeNull();
  });

  test("rejects URLs missing the literal 'r' host", () => {
    expect(parseAppIconBundleId("pwrsnap-app-icon://com.apple.finder")).toBeNull();
    expect(parseAppIconBundleId("pwrsnap-app-icon://x/com.apple.finder")).toBeNull();
  });

  test("uses SCHEMES.appIcon", () => {
    expect(parseAppIconBundleId(`${SCHEMES.appIcon}://r/com.apple.finder`))
      .toBe("com.apple.finder");
  });
});

describe("parseVideoAssetUrl", () => {
  // The producer and the whitelist are two files that must agree on a
  // filename, and they silently disagreed once: a new playback asset was
  // added without its pattern, so every URL main handed the player 404'd
  // and the video rendered as a black frame with no error anywhere. Assert
  // the REAL constants against the REAL whitelist rather than string
  // literals, which is the only version of this test that could have
  // caught it.
  test("every asset the handlers actually produce is servable", () => {
    // `videoPlaybackAsset` takes the source cache key, so exercise it with a
    // real digest slice rather than a placeholder — the key's alphabet and
    // width are part of what the whitelist has to admit.
    const key = createHash("sha256").update("source").digest("hex").slice(0, 24);
    for (const asset of [VIDEO_AUDIO_ASSET, videoPlaybackAsset(key)]) {
      expect(parseVideoAssetUrl(`pwrsnap-cache://v/cap/${asset}`)).toEqual({
        captureId: "cap",
        asset
      });
    }
  });

  // The other half of the same agreement, and the half that drifted next.
  // The orphan sweep in `ensureVideoAudioAsset` decides what it may DELETE;
  // this file decides what it may SERVE. When the sweep re-spelled the list
  // it skipped `audio-mixed-vN.m4a` — a name still served, so still a real
  // orphan — and that file survived every pipeline bump. Both sides now
  // read `isDerivedAudioAsset`, so pin that they cannot disagree: anything
  // servable-but-not-current must be reclaimable, and the live names must
  // never be.
  test("the sweep can reclaim every stale audio asset the resolver still serves", () => {
    const stale = [
      "audio.m4a",
      "audio-mixed-v1.m4a",
      "audio-mixed-v2.m4a",
      "mixed-audio-v1.m4a"
    ].filter((name) => name !== VIDEO_AUDIO_ASSET);
    expect(stale.length).toBeGreaterThan(0);
    for (const asset of stale) {
      // Servable, so a renderer holding an old URL still works…
      expect(parseVideoAssetUrl(`pwrsnap-cache://v/cap/${asset}`)).not.toBeNull();
      // …and sweepable, so it does not live forever.
      expect(isDerivedAudioAsset(asset)).toBe(true);
    }
  });

  // The playback lane sweeps itself, against a key the waveform lane cannot
  // compute. Each rendition is a FULL COPY of a recording, so a spelling the
  // resolver serves but no sweep recognises strands source-sized bytes until
  // the capture is hard-deleted. The unkeyed name is the one that matters
  // here: #496 shipped it, so it is already on disk in the wild.
  test("the playback sweep can reclaim every rendition spelling ever shipped", () => {
    for (const asset of [
      "playback-mixed-audio-v1.mp4",
      "playback-mixed-audio-v2.mp4",
      "playback-mixed-audio-v2-0123456789abcdef01234567.mp4"
    ]) {
      expect(parseVideoAssetUrl(`pwrsnap-cache://v/cap/${asset}`)).not.toBeNull();
      expect(isDerivedPlaybackAsset(asset)).toBe(true);
    }
  });

  // The two sweeps delete on different schedules, so each must decline the
  // other's files. An audio sweep that claimed renditions would drop the one
  // a player is loading right now; a playback sweep that claimed the mixed
  // audio would take the waveform out from under the timeline.
  test("the two sweeps never claim each other's assets", () => {
    expect(isDerivedPlaybackAsset(VIDEO_AUDIO_ASSET)).toBe(false);
    expect(isDerivedPlaybackAsset("audio.m4a")).toBe(false);
    expect(isDerivedAudioAsset("playback-mixed-audio-v2.mp4")).toBe(false);
    expect(isDerivedAudioAsset("playback-mixed-audio-v2-0123456789abcdef01234567.mp4")).toBe(false);
  });

  test("the filmstrip is never mistaken for a sweepable audio derivative", () => {
    for (const predicate of [isDerivedAudioAsset, isDerivedPlaybackAsset]) {
      expect(predicate("frames-v2-n24-w96.jpg")).toBe(false);
      expect(predicate("frames-n24-w96.jpg")).toBe(false);
      expect(predicate("poster.png")).toBe(false);
    }
  });

  test("parses filmstrip + audio assets and preserves capture-id case", () => {
    expect(parseVideoAssetUrl("pwrsnap-cache://v/AbC_1-x/frames-v2-n24-w96.jpg")).toEqual({
      captureId: "AbC_1-x",
      asset: "frames-v2-n24-w96.jpg"
    });
    // The unversioned v1 spelling stays addressable for a renderer holding
    // an old URL.
    expect(parseVideoAssetUrl("pwrsnap-cache://v/cap/frames-n24-w96.jpg")?.asset).toBe(
      "frames-n24-w96.jpg"
    );
    expect(parseVideoAssetUrl("pwrsnap-cache://v/cap/audio.m4a")).toEqual({
      captureId: "cap",
      asset: "audio.m4a"
    });
  });

  test("strips cache-buster query and trailing slash", () => {
    expect(parseVideoAssetUrl("pwrsnap-cache://v/cap/audio.m4a?v=3")?.asset).toBe("audio.m4a");
    expect(parseVideoAssetUrl("pwrsnap-cache://v/cap/audio-mixed-v2.m4a")?.asset).toBe("audio-mixed-v2.m4a");
    expect(parseVideoAssetUrl("pwrsnap-cache://v/cap/mixed-audio-v2.m4a?v=3")?.asset).toBe(
      "mixed-audio-v2.m4a"
    );
    expect(
      parseVideoAssetUrl("pwrsnap-cache://v/cap/playback-mixed-audio-v2.mp4?v=3")?.asset
    ).toBe("playback-mixed-audio-v2.mp4");
    expect(parseVideoAssetUrl("pwrsnap-cache://v/cap/frames-n8-w64.jpg/")?.asset).toBe(
      "frames-n8-w64.jpg"
    );
  });

  test("rejects anything outside the asset whitelist (no traversal, no free-form names)", () => {
    expect(parseVideoAssetUrl("pwrsnap-cache://v/cap/../../secrets.bin")).toBeNull();
    expect(parseVideoAssetUrl("pwrsnap-cache://v/cap/poster.png")).toBeNull();
    expect(parseVideoAssetUrl("pwrsnap-cache://v/cap/frames-n24-w96.png")).toBeNull();
    expect(parseVideoAssetUrl("pwrsnap-cache://v/cap/frames-nx-w96.jpg")).toBeNull();
    expect(parseVideoAssetUrl("pwrsnap-cache://v/cap/frames-v-n24-w96.jpg")).toBeNull();
    expect(parseVideoAssetUrl("pwrsnap-cache://v/cap/frames-vx-n24-w96.jpg")).toBeNull();
    expect(parseVideoAssetUrl("pwrsnap-cache://v/cap/frames-v2-v2-n24-w96.jpg")).toBeNull();
    expect(parseVideoAssetUrl("pwrsnap-cache://v/cap/a/audio.m4a")).toBeNull();
    expect(parseVideoAssetUrl("pwrsnap-cache://v/cap")).toBeNull();
    expect(parseVideoAssetUrl("pwrsnap-cache://v//audio.m4a")).toBeNull();
  });

  test("rejects the r/ render-cache shape and other schemes", () => {
    expect(parseVideoAssetUrl("pwrsnap-cache://r/cap/320w.webp")).toBeNull();
    expect(parseVideoAssetUrl("pwrsnap-capture://v/cap/audio.m4a")).toBeNull();
    // and vice-versa: the render-cache parser doesn't accept v/
    expect(parseCacheUrl("pwrsnap-cache://v/cap/audio.m4a")).toBeNull();
  });

  test("videoAssetUrl round-trips through the parser", () => {
    const url = videoAssetUrl("Cap_9", "frames-v2-n24-w96.jpg");
    expect(url).toBe(`${SCHEMES.cache}://v/Cap_9/frames-v2-n24-w96.jpg`);
    expect(parseVideoAssetUrl(url)).toEqual({ captureId: "Cap_9", asset: "frames-v2-n24-w96.jpg" });
  });
});
