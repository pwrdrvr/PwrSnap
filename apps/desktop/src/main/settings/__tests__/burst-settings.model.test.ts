// Model test: the burst rate and limit, from the selector's write to the
// next launch. A sequence of `settings:write` patches (listed and unlisted
// values, either field or both, mixed with unrelated recording fields) and
// relaunches runs through the real validator and the real settings service
// against a real temp file. Oracle: the last ACCEPTED value of each field —
// a refused patch changes nothing on disk, and a relaunch reads back exactly
// what was accepted, never a default and never a refused value.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, test, vi } from "vitest";

vi.mock("electron", () => ({
  app: {
    getPath: (name: string): string => {
      if (name === "userData") return "/tmp/pwrsnap-test-burst-settings";
      throw new Error(`unexpected app.getPath: ${name}`);
    }
  },
  BrowserWindow: { getAllWindows: () => [] }
}));

import { BURST_FPS_CHOICES, BURST_LIMIT_CHOICES, BURST_OPTIONS_DEFAULT } from "@pwrsnap/shared";
import { validateSettingsWrite } from "../../handlers/settings-validators";
import { DesktopSettingsService } from "../desktop-settings-service";

type Op =
  | { kind: "write"; fps?: unknown; limitSeconds?: unknown; showRegionFrame?: boolean }
  | { kind: "relaunch" };

const anyFps = fc.oneof(fc.constantFrom<unknown>(...BURST_FPS_CHOICES), fc.constantFrom<unknown>(0, 2, 7, 30, "3", null, -1));
const anyLimit = fc.oneof(fc.constantFrom<unknown>(...BURST_LIMIT_CHOICES), fc.constantFrom<unknown>(1, 4, 60, "5", null, -3));

const op: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record(
      { kind: fc.constant("write" as const), fps: anyFps, limitSeconds: anyLimit, showRegionFrame: fc.boolean() },
      { requiredKeys: ["kind"] }
    )
  },
  fc.constant<Op>({ kind: "relaunch" })
);

describe("burst settings — write, refuse, relaunch", () => {
  test("a relaunch reads back exactly the last accepted rate and limit", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { maxLength: 12 }), async (ops) => {
        const dir = mkdtempSync(join(tmpdir(), "pwrsnap-burst-settings-"));
        const filePath = join(dir, "settings.json");
        try {
          let service = new DesktopSettingsService({ filePath });
          await service.read();
          const model = { fps: BURST_OPTIONS_DEFAULT.fps as unknown, limitSeconds: BURST_OPTIONS_DEFAULT.limitSeconds as unknown };
          for (const o of ops) {
            if (o.kind === "relaunch") {
              service = new DesktopSettingsService({ filePath });
            } else {
              const recording: Record<string, unknown> = {};
              if ("fps" in o) recording.burstFps = o.fps;
              if ("limitSeconds" in o) recording.burstLimitSeconds = o.limitSeconds;
              if ("showRegionFrame" in o) recording.showRegionFrame = o.showRegionFrame;
              const validated = validateSettingsWrite({ recording });
              const listed =
                (!("fps" in o) || (BURST_FPS_CHOICES as readonly unknown[]).includes(o.fps)) &&
                (!("limitSeconds" in o) || (BURST_LIMIT_CHOICES as readonly unknown[]).includes(o.limitSeconds));
              expect(validated.ok).toBe(listed);
              if (validated.ok) {
                await service.write(validated.value);
                if ("fps" in o) model.fps = o.fps;
                if ("limitSeconds" in o) model.limitSeconds = o.limitSeconds;
              }
            }
            const live = (await service.read()).recording;
            expect({ fps: live.burstFps, limitSeconds: live.burstLimitSeconds }).toEqual(model);
          }
          const relaunched = (await new DesktopSettingsService({ filePath }).read()).recording;
          expect({ fps: relaunched.burstFps, limitSeconds: relaunched.burstLimitSeconds }).toEqual(model);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
      { numRuns: 100 }
    );
  }, 30_000);
});
