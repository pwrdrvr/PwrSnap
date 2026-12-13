import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import {
  asarLookupPath,
  findForbiddenAsarEntries,
  findForeignSharpAsarPackages,
  findForeignBetterSqlite3Prebuilds,
  findForeignUnpackedNative,
  findMissingPackagedResources,
  findMissingSharpAsarRuntime,
  findMissingUnpackedNative,
  findPackagedHtmlIssues,
  sharpEsmRuntimePaths,
  verifyAsarListing,
  verifyPackagedHtml,
  verifyPackagedResources,
  verifySharpAsarRuntime,
  verifyUnpackedNative,
} from "./verify-asar-contents.mjs";

let tempRoots = [];

afterEach(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  tempRoots = [];
});

function fakeApp() {
  const root = mkdtempSync(join(tmpdir(), "pwrsnap-app-"));
  const appPath = join(root, "PwrSnap.app");
  const resources = join(appPath, "Contents", "Resources");
  mkdirSync(resources, { recursive: true });
  tempRoots.push(root);
  return { appPath, resources };
}

function fakeWindowsApp() {
  const root = mkdtempSync(join(tmpdir(), "pwrsnap-win-app-"));
  const appPath = join(root, "win-unpacked");
  const resources = join(appPath, "resources");
  mkdirSync(resources, { recursive: true });
  tempRoots.push(root);
  return { appPath, resources };
}

function writeResource(resources, name) {
  writeFileSync(join(resources, name), `${name}\n`);
}

// Mirrors the full set of platform binaries the production release
// flow injects into the stage. Tests start from a fully-populated
// fake app and selectively omit / corrupt entries to verify each
// failure mode independently.
const allUnpackedNativeFixtures = [
  "app.asar.unpacked/node_modules/@img/sharp-darwin-arm64/lib/sharp-darwin-arm64.node",
  "app.asar.unpacked/node_modules/@img/sharp-darwin-x64/lib/sharp-darwin-x64.node",
  "app.asar.unpacked/node_modules/@img/sharp-libvips-darwin-arm64/lib/libvips-cpp.8.17.3.dylib",
  "app.asar.unpacked/node_modules/@img/sharp-libvips-darwin-x64/lib/libvips-cpp.8.17.3.dylib",
  "app.asar.unpacked/node_modules/better-sqlite3/prebuilds/darwin-arm64.node",
  "app.asar.unpacked/node_modules/better-sqlite3/prebuilds/darwin-x64.node"
];

// The Intel half of the universal app: arch-named sharp packages, and
// better-sqlite3's darwin-x64 prebuild.
const isX64Fixture = (path) => /-x64(?:\/|\.node$)/.test(path);

function writeUnpackedNativeFixtures(resources, fixtures = allUnpackedNativeFixtures) {
  for (const relative of fixtures) {
    const absolute = join(resources, relative);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, `${relative}\n`);
  }
}

function windowsUnpackedRuntimeFixtures(arch) {
  const packageRoot = `app.asar.unpacked/node_modules/@img/sharp-win32-${arch}`;
  return [
    `${packageRoot}/index.cjs`,
    `${packageRoot}/package.json`,
    `${packageRoot}/LICENSE`,
    `${packageRoot}/lib/sharp-win32-${arch}-0.35.3.node`,
    `${packageRoot}/lib/libvips-42.dll`,
    `${packageRoot}/lib/libvips-cpp-8.18.3.dll`,
    "app.asar.unpacked/node_modules/@img/colour/index.cjs",
    `app.asar.unpacked/node_modules/better-sqlite3/prebuilds/win32-${arch}.node`
  ];
}

function windowsSharpAsarListing(arch) {
  const packageRoot = `/node_modules/@img/sharp-win32-${arch}`;
  return [
    ...sharpEsmRuntimePaths.map((runtimePath) => `/node_modules/sharp/${runtimePath}`),
    "/node_modules/sharp/package.json",
    "/node_modules/sharp/LICENSE",
    "/node_modules/@img/colour/package.json",
    "/node_modules/@img/colour/index.cjs",
    "/node_modules/@img/colour/color.cjs",
    `${packageRoot}/index.cjs`,
    `${packageRoot}/package.json`,
    `${packageRoot}/LICENSE`,
    `${packageRoot}/lib/sharp-win32-${arch}-0.35.3.node`
  ];
}

describe("verify-asar-contents", () => {
  test("pins the ESM export and every relative Sharp runtime module it reaches", () => {
    const resolvedEntrypoint = fileURLToPath(import.meta.resolve("sharp"));
    const sharpRoot = dirname(dirname(resolvedEntrypoint));
    const manifestPath = join(sharpRoot, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const importEntrypoint = manifest.exports?.["."]?.import?.default;
    expect(importEntrypoint).toBe("./dist/index.mjs");
    expect(resolvedEntrypoint).toBe(resolve(sharpRoot, importEntrypoint));

    const reachable = new Set();
    const visit = (modulePath) => {
      const runtimePath = relative(sharpRoot, modulePath).split(sep).join("/");
      if (reachable.has(runtimePath)) return;
      reachable.add(runtimePath);
      const source = readFileSync(modulePath, "utf8");
      const relativeImport =
        /\b(?:import|export)\s+(?:[^'"]*?\sfrom\s+)?["'](\.[^"']+)["']/g;
      for (const match of source.matchAll(relativeImport)) {
        const specifier = match[1];
        if (!specifier.endsWith(".mjs")) continue;
        visit(resolve(dirname(modulePath), specifier));
      }
    };
    visit(resolvedEntrypoint);

    expect([...reachable].sort()).toEqual([...sharpEsmRuntimePaths].sort());
  });

  test("flags forbidden ASAR entries", () => {
    expect(
      findForbiddenAsarEntries([
        "/out/main/index.js",
        "/node_modules/@pwrsnap/shared/src/index.ts",
        "/docs/readme.md",
      ]),
    ).toEqual([
      { label: "TypeScript source", entry: "/node_modules/@pwrsnap/shared/src/index.ts" },
      { label: "Markdown", entry: "/docs/readme.md" },
    ]);
  });

  test("throws with a grouped message for forbidden ASAR entries", () => {
    expect(() => verifyAsarListing(["/docs/readme.md"])).toThrow(
      /forbidden file\(s\) in app\.asar/,
    );
  });

  test("allows app-owned prompt Markdown in ASAR", () => {
    expect(findForbiddenAsarEntries(["/out/main/prompts/capture-enrichment.md"])).toEqual([]);
    expect(() => verifyAsarListing(["/out/main/prompts/capture-enrichment.md"])).not.toThrow();
  });

  test("allows app-owned prompt Markdown reported with Windows separators", () => {
    expect(findForbiddenAsarEntries(["\\out\\main\\prompts\\capture-enrichment.md"])).toEqual([]);
    expect(() => verifyAsarListing(["\\out\\main\\prompts\\capture-enrichment.md"])).not.toThrow();
  });

  test("passes packaged resource verification when notices and changelog exist", () => {
    const { appPath, resources } = fakeApp();
    writeResource(resources, "THIRD_PARTY_LICENSES");
    writeResource(resources, "CHANGELOG.md");
    writeResource(resources, "LICENSE");
    writeResource(resources, "PwrSnapFFmpeg");

    expect(findMissingPackagedResources(appPath)).toEqual([]);
    expect(() => verifyPackagedResources(appPath)).not.toThrow();
  });

  test("fails packaged resource verification when third-party notices are missing", () => {
    const { appPath, resources } = fakeApp();
    writeResource(resources, "CHANGELOG.md");
    writeResource(resources, "LICENSE");
    writeResource(resources, "PwrSnapFFmpeg");

    expect(findMissingPackagedResources(appPath)).toEqual(["THIRD_PARTY_LICENSES"]);
    expect(() => verifyPackagedResources(appPath)).toThrow(
      /missing packaged resource\(s\): THIRD_PARTY_LICENSES/,
    );
  });

  test("fails packaged resource verification when changelog is missing", () => {
    const { appPath, resources } = fakeApp();
    writeResource(resources, "THIRD_PARTY_LICENSES");
    writeResource(resources, "LICENSE");
    writeResource(resources, "PwrSnapFFmpeg");

    expect(findMissingPackagedResources(appPath)).toEqual(["CHANGELOG.md"]);
    expect(() => verifyPackagedResources(appPath)).toThrow(
      /missing packaged resource\(s\): CHANGELOG\.md/,
    );
  });

  test("fails packaged resource verification when the license is missing", () => {
    const { appPath, resources } = fakeApp();
    writeResource(resources, "THIRD_PARTY_LICENSES");
    writeResource(resources, "CHANGELOG.md");
    writeResource(resources, "PwrSnapFFmpeg");

    expect(findMissingPackagedResources(appPath)).toEqual(["LICENSE"]);
    expect(() => verifyPackagedResources(appPath)).toThrow(
      /missing packaged resource\(s\): LICENSE/,
    );
  });

  test("verifies Windows resources and native runtime sidecars", () => {
    const { appPath, resources } = fakeWindowsApp();
    for (const name of [
      "THIRD_PARTY_LICENSES",
      "CHANGELOG.md",
      "LICENSE",
      "PwrSnapWindowList.exe",
      "PwrSnapScreenSnapshot.exe"
    ]) {
      writeResource(resources, name);
    }
    writeUnpackedNativeFixtures(resources, windowsUnpackedRuntimeFixtures("x64"));

    expect(findMissingPackagedResources(appPath, "win32")).toEqual([]);
    expect(findMissingUnpackedNative(appPath, "win32")).toEqual([]);
    expect(() => verifyPackagedResources(appPath, "win32")).not.toThrow();
    expect(() => verifyUnpackedNative(appPath, "win32")).not.toThrow();
  });

  test.each(["x64", "arm64"])(
    "selects and verifies the win32-%s Sharp runtime",
    (arch) => {
      const { appPath, resources } = fakeWindowsApp();
      writeUnpackedNativeFixtures(resources, windowsUnpackedRuntimeFixtures(arch));
      const listing = windowsSharpAsarListing(arch);

      expect(findMissingSharpAsarRuntime(listing, "win32", arch)).toEqual([]);
      expect(findForeignSharpAsarPackages(listing, "win32", arch)).toEqual([]);
      expect(findMissingUnpackedNative(appPath, "win32", arch)).toEqual([]);
      expect(findForeignUnpackedNative(appPath, "win32", arch)).toEqual([]);
      expect(() => verifySharpAsarRuntime(listing, "win32", arch)).not.toThrow();
      expect(() => verifyUnpackedNative(appPath, "win32", arch)).not.toThrow();
    }
  );

  test("rejects foreign Sharp native slices in both ASAR metadata and unpacked payload", () => {
    const { appPath, resources } = fakeWindowsApp();
    writeUnpackedNativeFixtures(resources, [
      ...windowsUnpackedRuntimeFixtures("x64"),
      "app.asar.unpacked/node_modules/@img/sharp-win32-arm64/lib/sharp-win32-arm64.node",
      "app.asar.unpacked/node_modules/@img/sharp-darwin-arm64/lib/sharp-darwin-arm64.node"
    ]);
    const listing = [
      ...windowsSharpAsarListing("x64"),
      "/node_modules/@img/sharp-win32-arm64/index.cjs",
      "/node_modules/@img/sharp-darwin-arm64/index.cjs"
    ];

    expect(findForeignSharpAsarPackages(listing, "win32", "x64")).toEqual([
      "sharp-darwin-arm64",
      "sharp-win32-arm64"
    ]);
    expect(findForeignUnpackedNative(appPath, "win32", "x64")).toEqual([
      "sharp-darwin-arm64",
      "sharp-win32-arm64"
    ]);
    expect(() => verifySharpAsarRuntime(listing, "win32", "x64")).toThrow(
      /foreign Sharp native slice\(s\).*@img\/sharp-darwin-arm64.*@img\/sharp-win32-arm64/s
    );
    expect(() => verifyUnpackedNative(appPath, "win32", "x64")).toThrow(
      /foreign Sharp native slice\(s\).*@img\/sharp-darwin-arm64.*@img\/sharp-win32-arm64/s
    );
  });

  test("rejects another platform's better-sqlite3 prebuild left in the payload", () => {
    const { appPath, resources } = fakeWindowsApp();
    writeUnpackedNativeFixtures(resources, [
      ...windowsUnpackedRuntimeFixtures("x64"),
      "app.asar.unpacked/node_modules/better-sqlite3/prebuilds/win32-arm64.node",
      "app.asar.unpacked/node_modules/better-sqlite3/prebuilds/linux-x64.node"
    ]);

    expect(findMissingUnpackedNative(appPath, "win32", "x64")).toEqual([]);
    expect(findForeignBetterSqlite3Prebuilds(appPath, "win32", "x64")).toEqual([
      "linux-x64.node",
      "win32-arm64.node"
    ]);
    expect(() => verifyUnpackedNative(appPath, "win32", "x64")).toThrow(
      /foreign better-sqlite3 prebuild\(s\): linux-x64\.node, win32-arm64\.node/
    );
  });

  test("fails arm64 verification when the staged target slice is x64", () => {
    const { appPath, resources } = fakeWindowsApp();
    writeUnpackedNativeFixtures(resources, windowsUnpackedRuntimeFixtures("x64"));
    const listing = windowsSharpAsarListing("x64");

    expect(findMissingSharpAsarRuntime(listing, "win32", "arm64")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "/node_modules/@img/sharp-win32-arm64/index.cjs"
        })
      ])
    );
    expect(findMissingUnpackedNative(appPath, "win32", "arm64")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: "@img/sharp-win32-arm64 JavaScript loader",
          reason: expect.stringContaining("directory missing")
        })
      ])
    );
    expect(() => verifySharpAsarRuntime(listing, "win32", "arm64")).toThrow(
      /missing @img\/sharp-win32-arm64 JavaScript loader/
    );
    expect(() => verifyUnpackedNative(appPath, "win32", "arm64")).toThrow(
      /@img\/sharp-win32-arm64 JavaScript loader.*directory missing/s
    );
  });

  test("requires Sharp's ESM runtime graph, package glue, and licenses", () => {
    const listing = windowsSharpAsarListing("x64").filter(
      (entry) =>
        ![
          "/node_modules/sharp/dist/index.mjs",
          "/node_modules/sharp/dist/sharp.mjs",
          "/node_modules/sharp/package.json",
          "/node_modules/sharp/LICENSE",
          "/node_modules/@img/colour/package.json",
          "/node_modules/@img/colour/index.cjs",
          "/node_modules/@img/colour/color.cjs",
          "/node_modules/@img/sharp-win32-x64/LICENSE"
        ].includes(entry)
    );

    expect(findMissingSharpAsarRuntime(listing, "win32", "x64")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "sharp ESM runtime module dist/index.mjs" }),
        expect.objectContaining({ label: "sharp ESM runtime module dist/sharp.mjs" }),
        expect.objectContaining({ label: "sharp package manifest" }),
        expect.objectContaining({ label: "sharp license" }),
        expect.objectContaining({ label: "@img/colour package manifest" }),
        expect.objectContaining({ label: "@img/colour JavaScript loader" }),
        expect.objectContaining({ label: "@img/colour JavaScript implementation" }),
        expect.objectContaining({ label: "@img/sharp-win32-x64 license" })
      ])
    );
    expect(() => verifySharpAsarRuntime(listing, "win32", "x64")).toThrow(
      /missing sharp ESM runtime module dist\/index\.mjs.*missing sharp ESM runtime module dist\/sharp\.mjs.*missing sharp package manifest.*missing sharp license.*missing @img\/colour package manifest.*missing @img\/colour JavaScript loader.*missing @img\/colour JavaScript implementation.*missing @img\/sharp-win32-x64 license/s
    );
  });

  test("rejects lookalike files in place of Windows native libraries", () => {
    const { appPath, resources } = fakeWindowsApp();
    writeUnpackedNativeFixtures(resources, [
      ...windowsUnpackedRuntimeFixtures("x64").filter((path) => !path.includes("/lib/")),
      "app.asar.unpacked/node_modules/@img/sharp-win32-x64/lib/sharp-win32-x64-fake.node.txt",
      "app.asar.unpacked/node_modules/@img/sharp-win32-x64/lib/libvips-42.dll.bak",
      "app.asar.unpacked/node_modules/@img/sharp-win32-x64/lib/libvips-cpp-fake.dll.txt"
    ]);

    expect(findMissingUnpackedNative(appPath, "win32", "x64")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "@img/sharp-win32-x64 native binding" }),
        expect.objectContaining({ label: "@img/sharp-win32-x64 libvips runtime" }),
        expect.objectContaining({ label: "@img/sharp-win32-x64 libvips C++ runtime" })
      ])
    );
    expect(() => verifyUnpackedNative(appPath, "win32", "x64")).toThrow(
      /native binding.*libvips runtime.*libvips C\+\+ runtime/s
    );
  });

  test("requires the bundled Windows FFmpeg resource for release verification", () => {
    const { appPath, resources } = fakeWindowsApp();
    for (const name of [
      "THIRD_PARTY_LICENSES",
      "CHANGELOG.md",
      "LICENSE",
      "PwrSnapWindowList.exe",
      "PwrSnapScreenSnapshot.exe"
    ]) {
      writeResource(resources, name);
    }
    const previous = process.env.PWRSNAP_REQUIRE_FFMPEG;
    process.env.PWRSNAP_REQUIRE_FFMPEG = "1";
    try {
      expect(findMissingPackagedResources(appPath, "win32")).toContain("PwrSnapFFmpeg.exe");
      writeResource(resources, "PwrSnapFFmpeg.exe");
      expect(findMissingPackagedResources(appPath, "win32")).toEqual([]);
    } finally {
      if (previous === undefined) {
        delete process.env.PWRSNAP_REQUIRE_FFMPEG;
      } else {
        process.env.PWRSNAP_REQUIRE_FFMPEG = previous;
      }
    }
  });

  test("passes unpacked-native verification when every platform binary is present", () => {
    const { appPath, resources } = fakeApp();
    writeUnpackedNativeFixtures(resources);

    expect(findMissingUnpackedNative(appPath)).toEqual([]);
    expect(() => verifyUnpackedNative(appPath)).not.toThrow();
  });

  test("fails unpacked-native verification when a platform directory is missing", () => {
    // Drop the entry whose absence reproduces the Beta.3 crash —
    // app.asar.unpacked/.../sharp-darwin-arm64/lib/ — so this test
    // guards the exact regression the parent fix exists to prevent.
    const { appPath, resources } = fakeApp();
    writeUnpackedNativeFixtures(
      resources,
      allUnpackedNativeFixtures.filter(
        (path) => !path.includes("@img/sharp-darwin-arm64/")
      )
    );

    const missing = findMissingUnpackedNative(appPath);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({
      label: "@img/sharp-darwin-arm64 native binding",
      reason: expect.stringContaining("directory missing")
    });
    expect(() => verifyUnpackedNative(appPath)).toThrow(
      /@img\/sharp-darwin-arm64 native binding.*directory missing/s
    );
  });

  test("fails unpacked-native verification when a directory exists but lacks the required file pattern", () => {
    // Reproduces the asarUnpack-rule-missing case: the @img package
    // was injected (so the directory exists), but the libvips
    // .dylib stayed inside app.asar (so the lib/ directory has no
    // .dylib entry). macOS dyld would fail at runtime.
    const { appPath, resources } = fakeApp();
    writeUnpackedNativeFixtures(
      resources,
      allUnpackedNativeFixtures.filter(
        (path) => !path.includes("sharp-libvips-darwin-x64/")
      )
    );
    // Create the lib/ directory itself so the check has to fall
    // through to the substring assertion instead of bailing on
    // existsSync.
    mkdirSync(
      join(resources, "app.asar.unpacked/node_modules/@img/sharp-libvips-darwin-x64/lib"),
      { recursive: true }
    );

    const missing = findMissingUnpackedNative(appPath);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({
      label: "@img/sharp-libvips-darwin-x64 dylib",
      reason: expect.stringContaining("no entry matching /\\.dylib$/")
    });
    expect(() => verifyUnpackedNative(appPath)).toThrow(
      /@img\/sharp-libvips-darwin-x64 dylib.*no entry matching/s
    );
  });
});


describe("Apple Silicon unpacked runtime", () => {
  test("requires ARM64 bindings and rejects Intel payloads without weakening universal checks", () => {
    const { appPath, resources } = fakeApp();
    writeUnpackedNativeFixtures(resources, allUnpackedNativeFixtures.filter((path) => !isX64Fixture(path)));
    expect(findMissingUnpackedNative(appPath, "darwin", "arm64")).toEqual([]);
    expect(findForeignUnpackedNative(appPath, "darwin", "arm64")).toEqual([]);
    expect(findForeignBetterSqlite3Prebuilds(appPath, "darwin", "arm64")).toEqual([]);
    expect(findMissingUnpackedNative(appPath, "darwin", "universal")).toHaveLength(3);
    writeUnpackedNativeFixtures(resources);
    expect(findForeignUnpackedNative(appPath, "darwin", "arm64")).toEqual(["sharp-darwin-x64", "sharp-libvips-darwin-x64"]);
    expect(findForeignBetterSqlite3Prebuilds(appPath, "darwin", "arm64")).toEqual(["darwin-x64.node"]);
    expect(() => verifyUnpackedNative(appPath, "darwin", "arm64")).toThrow(
      /foreign Sharp.*foreign better-sqlite3 prebuild\(s\): darwin-x64\.node/s
    );
    expect(findForeignSharpAsarPackages(["/node_modules/@img/sharp-darwin-x64/package.json"], "darwin", "arm64")).toEqual(["sharp-darwin-x64"]);
  });
});

const darwinSlices = [
  "sharp-darwin-arm64",
  "sharp-darwin-x64",
  "sharp-libvips-darwin-arm64",
  "sharp-libvips-darwin-x64"
];

function universalSharpAsarListing() {
  return [
    ...sharpEsmRuntimePaths.map((runtimePath) => `/node_modules/sharp/${runtimePath}`),
    "/node_modules/sharp/package.json",
    "/node_modules/sharp/LICENSE",
    "/node_modules/@img/colour/package.json",
    "/node_modules/@img/colour/index.cjs",
    "/node_modules/@img/colour/color.cjs",
    ...darwinSlices.map((name) => `/node_modules/@img/${name}/package.json`)
  ];
}

// Linux requires this package, and every macOS or Windows payload rejects it.
const wasmAsarEntries = [
  "/node_modules/@img/sharp-wasm32/package.json",
  "/node_modules/@img/sharp-wasm32/lib/sharp-wasm32.node.wasm"
];

describe("universal macOS Sharp runtime", () => {
  test("passes a clean universal app that carries both Darwin slices", () => {
    const { appPath, resources } = fakeApp();
    writeUnpackedNativeFixtures(resources);
    const listing = universalSharpAsarListing();

    expect(findForeignSharpAsarPackages(listing, "darwin", "universal")).toEqual([]);
    expect(findForeignUnpackedNative(appPath, "darwin", "universal")).toEqual([]);
    expect(() => verifySharpAsarRuntime(listing, "darwin", "universal")).not.toThrow();
    expect(() => verifyUnpackedNative(appPath, "darwin", "universal")).not.toThrow();
    // A bare call checks the universal app, which is what runCli assumes.
    expect(() => verifySharpAsarRuntime(listing, "darwin")).not.toThrow();
    expect(() => verifyUnpackedNative(appPath)).not.toThrow();
  });

  test("refuses @img/sharp-wasm32 in the universal ASAR listing", () => {
    const listing = [...universalSharpAsarListing(), ...wasmAsarEntries];

    expect(findForeignSharpAsarPackages(listing, "darwin", "universal")).toEqual([
      "sharp-wasm32"
    ]);
    expect(() => verifySharpAsarRuntime(listing, "darwin", "universal")).toThrow(
      /foreign Sharp native slice\(s\): @img\/sharp-wasm32/
    );
    expect(() => verifySharpAsarRuntime(listing, "darwin")).toThrow(/@img\/sharp-wasm32/);
  });

  test("refuses @img/sharp-wasm32 nested under another package in the listing", () => {
    const listing = [
      ...universalSharpAsarListing(),
      "/node_modules/sharp/node_modules/@img/sharp-wasm32/package.json"
    ];
    expect(findForeignSharpAsarPackages(listing, "darwin", "universal")).toEqual([
      "sharp-wasm32"
    ]);
  });

  test("refuses @img/sharp-wasm32 in the universal unpacked payload, at any depth", () => {
    const { appPath, resources } = fakeApp();
    writeUnpackedNativeFixtures(resources, [
      ...allUnpackedNativeFixtures,
      "app.asar.unpacked/node_modules/@img/sharp-wasm32/lib/sharp-wasm32.node.wasm"
    ]);
    expect(findForeignUnpackedNative(appPath, "darwin", "universal")).toEqual([
      "sharp-wasm32"
    ]);
    expect(() => verifyUnpackedNative(appPath, "darwin", "universal")).toThrow(
      /foreign Sharp native slice\(s\): @img\/sharp-wasm32.*Linux-only/s
    );

    const nested = fakeApp();
    writeUnpackedNativeFixtures(nested.resources, [
      ...allUnpackedNativeFixtures,
      "app.asar.unpacked/node_modules/sharp/node_modules/@img/sharp-wasm32/lib/sharp-wasm32.node.wasm"
    ]);
    expect(findForeignUnpackedNative(nested.appPath, "darwin", "universal")).toEqual([
      "sharp-wasm32"
    ]);
  });

  test("refuses non-Darwin native slices in the universal app", () => {
    const listing = [
      ...universalSharpAsarListing(),
      "/node_modules/@img/sharp-win32-x64/package.json",
      "/node_modules/@img/sharp-linux-arm64/package.json"
    ];
    expect(findForeignSharpAsarPackages(listing, "darwin", "universal")).toEqual([
      "sharp-linux-arm64",
      "sharp-win32-x64"
    ]);
  });

  test("refuses @img/sharp-wasm32 on macOS and Windows", () => {
    for (const [platform, arch, base] of [
      ["darwin", "universal", universalSharpAsarListing()],
      ["darwin", "arm64", universalSharpAsarListing().filter((entry) => !entry.includes("-x64/"))],
      ["win32", "x64", windowsSharpAsarListing("x64")],
      ["win32", "arm64", windowsSharpAsarListing("arm64")]
    ]) {
      expect(findForeignSharpAsarPackages(base, platform, arch)).toEqual([]);
      expect(findForeignSharpAsarPackages([...base, ...wasmAsarEntries], platform, arch)).toEqual([
        "sharp-wasm32"
      ]);
    }
  });

  test("fails closed for a target nobody mapped", () => {
    const listing = universalSharpAsarListing();
    expect(() => findForeignSharpAsarPackages(listing, "linux", "ia32")).toThrow(
      /unsupported Sharp package target: linux\/ia32/
    );
    expect(() => findForeignSharpAsarPackages(listing, "darwin", "ia32")).toThrow(
      /unsupported Sharp package target: darwin\/ia32/
    );
  });
});

describe("packaged renderer HTML", () => {
  const cleanReader = (entry) => {
    if (entry === "/out/renderer/index.html") {
      return '<!doctype html><html><head><script type="module" crossorigin src="./assets/index.js"></script></head></html>';
    }
    throw new Error(`unexpected read of ${entry}`);
  };

  test("passes a clean bundle", () => {
    const listing = ["/out/renderer/index.html", "/out/main/index.js"];
    expect(findPackagedHtmlIssues(listing, cleanReader)).toEqual({
      remoteScripts: [],
      unreadable: [],
      scanned: 1
    });
    expect(() => verifyPackagedHtml(listing, cleanReader)).not.toThrow();
  });

  test("fails a bundle carrying the React DevTools bridge", () => {
    const reader = () =>
      '<!doctype html><html><head><script src="http://localhost:8097"></script></head></html>';
    expect(() => verifyPackagedHtml(["/out/renderer/index.html"], reader)).toThrow(
      /1 packaged HTML file\(s\) load a remote script/
    );
    // The remediation has to name the variable, or an operator reading CI has
    // no way to connect the failure to the build they made.
    expect(() => verifyPackagedHtml(["/out/renderer/index.html"], reader)).toThrow(
      /PWRSNAP_REACT_DEVTOOLS/
    );
  });

  test("fails closed when an HTML entry cannot be read", () => {
    // The whole job of this gate is to stop something shipping, so "could not
    // look" has to be as loud as "looked and found it".
    const reader = () => {
      throw new Error("Expected to find file at: /out/renderer/index.html but found a directory or link");
    };
    expect(() => verifyPackagedHtml(["/out/renderer/index.html"], reader)).toThrow(
      /could not be read/
    );
  });

  test("ignores dependency HTML the app never loads", () => {
    // An unscoped scan would read a vendored playground page and fail the
    // release with a message about a flag that has nothing to do with it.
    const listing = ["/node_modules/some-dep/demo/playground.html"];
    const reader = () => {
      throw new Error("should not be read");
    };
    expect(findPackagedHtmlIssues(listing, reader)).toEqual({
      remoteScripts: [],
      unreadable: [],
      scanned: 0
    });
  });

  test("fails closed when the scan matched no app HTML at all", () => {
    // A gate that inspects zero files and prints OK is indistinguishable from
    // one that inspected the renderer and cleared it. If electron-builder ever
    // stops putting the renderer HTML under /out/, the remote-script check
    // must fail loudly rather than pass vacuously for every later release.
    const reader = () => {
      throw new Error("should not be read");
    };
    expect(() => verifyPackagedHtml(["/out/main/index.js"], reader)).toThrow(
      /no packaged renderer HTML to inspect/
    );
    expect(() => verifyPackagedHtml([], reader)).toThrow(
      /expected at least one \/out\/\*\*\/\*\.html entry/
    );
  });

  test("rebuilds the platform lookup path @electron/asar resolves", () => {
    // asar resolves a node by splitting on path.sep, so a forward-slash path
    // finds nothing on Windows and EVERY html entry reports as unreadable —
    // a release that fails for the wrong reason. The separator is a parameter
    // so the Windows branch is testable from a POSIX host.
    expect(asarLookupPath("/out/renderer/index.html", "/")).toBe(
      "out/renderer/index.html"
    );
    expect(asarLookupPath("/out/renderer/index.html", "\\")).toBe(
      "out\\renderer\\index.html"
    );
  });

  test("normalizes a Windows-built listing before matching", () => {
    // `listPackage` joins with `path.sep`, so a Windows run yields
    // backslashes and `isRendererHtmlEntry`'s `^/out/` would miss the file.
    const reader = () => '<script src="http://localhost:8097"></script>';
    const { remoteScripts } = findPackagedHtmlIssues(
      ["\\out\\renderer\\index.html"],
      reader
    );
    expect(remoteScripts).toHaveLength(1);
    expect(remoteScripts[0].entry).toBe("/out/renderer/index.html");
  });
});

test.each(["x64", "arm64"])("Linux %s requires the full wasm dependency chain and refuses native sharp", arch => {
  const linux = [
    ...universalSharpAsarListing().filter(path => !path.includes("darwin")),
    ...wasmAsarEntries,
    "/node_modules/@emnapi/runtime/package.json",
    "/node_modules/tslib/package.json"
  ];
  verifySharpAsarRuntime(linux, "linux", arch);
  for (const path of linux.filter(entry => entry.endsWith("package.json"))) {
    expect(() => verifySharpAsarRuntime(linux.filter(entry => entry !== path), "linux", arch)).toThrow();
  }
  const leaked = `/node_modules/sharp/node_modules/@img/sharp-linux-${arch}/package.json`;
  expect(() => verifySharpAsarRuntime([...linux, leaked], "linux", arch)).toThrow(/foreign Sharp/);
});
