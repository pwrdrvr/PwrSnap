// Concurrency model tests for burst session pinning and clipboard batch staging.
//
// Uses fast-check's async scheduler against real temporary directories on disk:
//   1. Session pinning: any interleaving of direct exports (`withBurstExportSession`),
//      `keepBurstFrames` (full or partial failure), `keepBurstContactSheet`
//      (success or failure), and `discardBurst` must never delete `rootDir`
//      while an active export or keep is reading it, and must never deadlock.
//   2. Clipboard staging: any interleaving of concurrent `commitBurstClipboardBatch`
//      calls (some failing before/during pasteboard write) must leave the last
//      succeeding batch intact on disk with zero stale batches, and a failed
//      commit must never disturb a previously committed batch.

import fc from "fast-check";
import { mkdtempSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { CaptureRecord } from "@pwrsnap/shared";

let fakeTempDir = tmpdir();
vi.mock("electron", () => ({
  app: { getPath: () => fakeTempDir }
}));

import {
  __resetBurstSessionsForTests,
  BURST_TEMP_PREFIX,
  discardBurst,
  getBurstSessionView,
  keepBurstContactSheet,
  keepBurstFrames,
  openBurstSession,
  withBurstExportSession,
  type PersistStill
} from "../burst-session";
import { commitBurstClipboardBatch } from "../burst-export";

const createdDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  __resetBurstSessionsForTests();
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("burst session pinning concurrency model", () => {
  type SessionOp =
    | { kind: "export"; frames: number[]; steps: number }
    | { kind: "keep"; frames: number[]; failAt: number | null }
    | { kind: "keepSheet"; frames: number[]; fail: boolean }
    | { kind: "discard" };

  test("rootDir is never deleted under an active export or keep across arbitrary scheduler interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(
          fc.oneof(
            fc.record({
              kind: fc.constant("export" as const),
              frames: fc.subarray([0, 1, 2], { minLength: 1 }),
              steps: fc.integer({ min: 1, max: 3 })
            }),
            fc.record({
              kind: fc.constant("keep" as const),
              frames: fc.subarray([0, 1, 2], { minLength: 1 }),
              failAt: fc.constantFrom<number | null>(null, 0, 1)
            }),
            fc.record({
              kind: fc.constant("keepSheet" as const),
              frames: fc.subarray([0, 1, 2], { minLength: 1 }),
              fail: fc.boolean()
            }),
            fc.record({ kind: fc.constant("discard" as const) })
          ) as fc.Arbitrary<SessionOp>,
          { minLength: 2, maxLength: 8 }
        ),
        async (s, ops) => {
          __resetBurstSessionsForTests();
          const rootDir = makeTempDir(BURST_TEMP_PREFIX);
          const framesDir = join(rootDir, "frames");
          await mkdir(framesDir, { recursive: true });
          const frameFiles = [0, 1, 2].map((index) => {
            const path = join(framesDir, `frame-${String(index).padStart(6, "0")}.png`);
            writeFileSync(path, `frame-${index}`);
            return { index, path, utcMs: 1_700_000_000_000 + index * 100, width: 100, height: 80 };
          });

          const burstId = openBurstSession({
            rootDir,
            framesDir,
            frames: frameFiles,
            evictedFrames: 0,
            droppedFrames: 0,
            sourceApp: null,
            sourceWindowTitle: null,
            devicePixelRatio: 1
          });

          let nextCaptureId = 0;
          const persistedIds: string[] = [];
          const promises: Promise<unknown>[] = [];
          let closedByOp = false;

          for (const [opIdx, op] of ops.entries()) {
            const p = s.schedule(Promise.resolve(), `start-${opIdx}-${op.kind}`).then(async () => {
              if (op.kind === "export") {
                const res = await withBurstExportSession(burstId, op.frames, async (snapshot) => {
                  for (let step = 0; step < op.steps; step++) {
                    // Every frame must still exist on disk while pinned.
                    for (const f of snapshot.frames) {
                      const st = await stat(f.path);
                      expect(st.isFile()).toBe(true);
                    }
                    await s.schedule(Promise.resolve(), `export-${opIdx}-step-${step}`);
                  }
                  for (const f of snapshot.frames) {
                    const st = await stat(f.path);
                    expect(st.isFile()).toBe(true);
                  }
                  return { ok: true as const, value: snapshot.frames.length };
                });
                if (!res.ok) {
                  expect(res.error.code).toBe("burst_not_found");
                }
              } else if (op.kind === "keep") {
                let calls = 0;
                const persist: PersistStill = async (stagedPath) => {
                  const st = await stat(stagedPath);
                  expect(st.isFile()).toBe(true);
                  await s.schedule(Promise.resolve(), `keep-${opIdx}-call-${calls}`);
                  const current = calls++;
                  if (op.failAt !== null && current === op.failAt) {
                    return {
                      ok: false as const,
                      error: { kind: "persistence", code: "disk_full", message: "simulated" }
                    };
                  }
                  const id = `cap-${++nextCaptureId}`;
                  persistedIds.push(id);
                  return { ok: true as const, value: { id } as CaptureRecord };
                };
                const res = await keepBurstFrames(burstId, op.frames, false, persist, false);
                if (res.ok) closedByOp = true;
              } else if (op.kind === "keepSheet") {
                const persist: PersistStill = async (stagedPath) => {
                  const st = await stat(stagedPath);
                  expect(st.isFile()).toBe(true);
                  await s.schedule(Promise.resolve(), `keepSheet-${opIdx}-persist`);
                  const id = `sheet-${++nextCaptureId}`;
                  persistedIds.push(id);
                  return { ok: true as const, value: { id } as CaptureRecord };
                };
                const res = await keepBurstContactSheet(
                  burstId,
                  op.frames,
                  async (snapshot, destPath) => {
                    for (const f of snapshot.frames) {
                      const st = await stat(f.path);
                      expect(st.isFile()).toBe(true);
                    }
                    await s.schedule(Promise.resolve(), `keepSheet-${opIdx}-bake`);
                    if (op.fail) throw new Error("simulated bake fail");
                    writeFileSync(destPath, "baked");
                    return { width: 100, height: 80, imageCount: snapshot.frames.length, scaledDown: false };
                  },
                  persist
                );
                if (res.ok) closedByOp = true;
              } else {
                await discardBurst(burstId);
                closedByOp = true;
              }
            });
            promises.push(p);
          }

          await s.waitFor(Promise.all(promises));

          if (closedByOp) {
            expect(getBurstSessionView(burstId)).toBeNull();
            await expect(stat(rootDir)).rejects.toThrow();
          } else {
            // Session stayed open; all source frames must still be intact on disk.
            expect(getBurstSessionView(burstId)).not.toBeNull();
            for (const f of frameFiles) {
              expect((await stat(f.path)).isFile()).toBe(true);
            }
          }
        }
      ),
      { numRuns: 60 }
    );
  }, 15_000);

  test("an unhandled throw inside withBurstExportSession still releases the pin so discardBurst completes", async () => {
    const rootDir = makeTempDir(BURST_TEMP_PREFIX);
    const framesDir = join(rootDir, "frames");
    await mkdir(framesDir, { recursive: true });
    const framePath = join(framesDir, "frame-000000.png");
    writeFileSync(framePath, "frame-0");
    const burstId = openBurstSession({
      rootDir,
      framesDir,
      frames: [{ index: 0, path: framePath, utcMs: 1_700_000_000_000, width: 100, height: 80 }],
      evictedFrames: 0,
      droppedFrames: 0,
      sourceApp: null,
      sourceWindowTitle: null,
      devicePixelRatio: 1
    });

    await expect(
      withBurstExportSession(burstId, [0], async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");

    await discardBurst(burstId);
    expect(getBurstSessionView(burstId)).toBeNull();
    await expect(stat(rootDir)).rejects.toThrow();
  });
});

describe("commitBurstClipboardBatch concurrency model", () => {
  test("serialized commits leave the last successful batch intact with zero stale batches, and failures preserve prior state", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(
          fc.record({
            fileCount: fc.integer({ min: 1, max: 3 }),
            failClipboard: fc.boolean()
          }),
          { minLength: 1, maxLength: 6 }
        ),
        async (s, batches) => {
          const workRoot = makeTempDir("pwrsnap-cb-model-");
          fakeTempDir = workRoot;
          const clipboardDir = join(workRoot, "clipboard");

          // Pre-seed a prior clipboard batch to confirm a failed commit never wipes it.
          const seedSrc = join(workRoot, "seed.png");
          writeFileSync(seedSrc, "seed-bytes");
          const [seedPath] = await commitBurstClipboardBatch({
            files: [{ sourcePath: seedSrc, fileName: "seed.png" }],
            writeClipboard: async () => undefined,
            clipboardDir
          });

          let lastCommitted: { staged: string[]; expected: Map<string, string> } = {
            staged: [seedPath!],
            expected: new Map([["seed.png", "seed-bytes"]])
          };

          const jobs = batches.map((batch, idx) => {
            const files: Array<{ sourcePath: string; fileName: string }> = [];
            const expected = new Map<string, string>();
            for (let f = 0; f < batch.fileCount; f++) {
              const name = `b${idx}-f${f}.png`;
              const src = join(workRoot, name);
              const payload = `payload-${idx}-${f}`;
              writeFileSync(src, payload);
              files.push({ sourcePath: src, fileName: name });
              expected.set(name, payload);
            }

            return s.schedule(Promise.resolve(), `launch-${idx}`).then(async () => {
              try {
                const staged = await commitBurstClipboardBatch({
                  files,
                  clipboardDir,
                  writeClipboard: async (paths) => {
                    // Every staged file must exist while pasteboard write is in flight.
                    for (const p of paths) {
                      expect((await stat(p)).isFile()).toBe(true);
                    }
                    await s.schedule(Promise.resolve(), `clipboard-${idx}`);
                    for (const p of paths) {
                      expect((await stat(p)).isFile()).toBe(true);
                    }
                    if (batch.failClipboard) throw new Error("pasteboard failed");
                  }
                });
                lastCommitted = { staged, expected };
              } catch (cause) {
                expect(batch.failClipboard).toBe(true);
                expect((cause as Error).message).toBe("pasteboard failed");
              }
            });
          });

          await s.waitFor(Promise.all(jobs));

          // Exactly one batch directory remains, holding the last successful commit's exact bytes.
          const dirs = (await readdir(clipboardDir)).filter((e) => !e.startsWith("."));
          expect(dirs).toHaveLength(1);
          for (const stagedPath of lastCommitted.staged) {
            const contents = await readFile(stagedPath, "utf8");
            const fileName = stagedPath.split(/[\\/]/).at(-1)!;
            expect(contents).toBe(lastCommitted.expected.get(fileName));
          }
        }
      ),
      { numRuns: 40 }
    );
  }, 15_000);
});
