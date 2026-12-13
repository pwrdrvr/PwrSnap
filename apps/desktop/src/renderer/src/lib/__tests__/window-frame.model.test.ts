// @vitest-environment jsdom
//
// Model-based test for the renderer's Linux window-frame store.
//
// Broken promises verified here:
// 1. Repeated startWindowFrameSync calls stay O(1): one readWindowFrameState
//    IPC and one event subscription per window.
// 2. A rejected readWindowFrameState promise is absorbed cleanly without an
//    unhandled rejection.
// 3. Any push from main wins over an in-flight initial read that resolves late,
//    and subscribers are notified only on true state transitions.

import fc from "fast-check";
import { afterEach, describe, expect, test, vi } from "vitest";
import { EVENT_CHANNELS, type WindowFrameState } from "@pwrsnap/shared";
import {
  __resetWindowFrameForTests,
  isWindowMaximized,
  startWindowFrameSync,
  subscribeWindowFrame
} from "../window-frame";

type Step =
  | { type: "start" }
  | { type: "push"; payload: unknown }
  | { type: "resolve-read"; state: WindowFrameState | null }
  | { type: "reject-read" };

afterEach(() => {
  __resetWindowFrameForTests();
  delete (window as { pwrsnapApi?: unknown }).pwrsnapApi;
});

async function runFrameModel(steps: readonly Step[]): Promise<void> {
  __resetWindowFrameForTests();
  const hooks: {
    resolveRead: ((state: WindowFrameState | null) => void) | null;
    rejectRead: ((err: Error) => void) | null;
    pushHandler: ((payload: unknown) => void) | null;
  } = {
    resolveRead: null,
    rejectRead: null,
    pushHandler: null
  };
  let readSettled = false;

  const api = {
    platform: "linux",
    readWindowFrameState: vi.fn(
      () =>
        new Promise<WindowFrameState | null>((resolve, reject) => {
          hooks.resolveRead = resolve;
          hooks.rejectRead = reject;
        })
    ),
    on: vi.fn((channel: string, handler: (payload: unknown) => void) => {
      if (channel === EVENT_CHANNELS.windowFrameState) hooks.pushHandler = handler;
      return () => {
        if (hooks.pushHandler === handler) hooks.pushHandler = null;
      };
    })
  };
  (window as unknown as { pwrsnapApi: unknown }).pwrsnapApi = api;

  let started = false;
  let pushed = false;
  let oracleMaximized = false;
  let notifications = 0;
  let expectedNotifications = 0;

  const unsubscribe = subscribeWindowFrame(() => {
    notifications += 1;
  });

  try {
    for (const step of steps) {
      switch (step.type) {
        case "start": {
          startWindowFrameSync();
          started = true;
          break;
        }
        case "push": {
          if (started && hooks.pushHandler !== null) {
            hooks.pushHandler(step.payload);
            if (step.payload !== null && typeof step.payload === "object") {
              pushed = true;
              const next = (step.payload as { maximized?: unknown }).maximized === true;
              if (next !== oracleMaximized) {
                oracleMaximized = next;
                expectedNotifications += 1;
              }
            }
          }
          break;
        }
        case "resolve-read": {
          if (started && !readSettled && hooks.resolveRead !== null) {
            readSettled = true;
            hooks.resolveRead(step.state);
            await Promise.resolve();
            await Promise.resolve();
            if (step.state !== null && !pushed) {
              const next = step.state.maximized;
              if (next !== oracleMaximized) {
                oracleMaximized = next;
                expectedNotifications += 1;
              }
            }
          }
          break;
        }
        case "reject-read": {
          if (started && !readSettled && hooks.rejectRead !== null) {
            readSettled = true;
            hooks.rejectRead(new Error("ipc unavailable"));
            await Promise.resolve();
            await Promise.resolve();
          }
          break;
        }
      }

      if (started) {
        expect(api.readWindowFrameState).toHaveBeenCalledTimes(1);
        expect(api.on).toHaveBeenCalledTimes(1);
        expect(document.documentElement.dataset["windowFrame"]).toBe(
          oracleMaximized ? "maximized" : "restored"
        );
      }
      expect(isWindowMaximized()).toBe(oracleMaximized);
      expect(notifications).toBe(expectedNotifications);
    }
  } finally {
    unsubscribe();
  }
}

describe("window-frame store model", () => {
  test("interleaved starts, pushes, late reads and rejections match the oracle", async () => {
    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.constant<Step>({ type: "start" }),
      fc.oneof(
        fc.boolean().map((maximized): Step => ({ type: "push", payload: { maximized } })),
        fc.constant<Step>({ type: "push", payload: null }),
        fc.constant<Step>({ type: "push", payload: "bad" })
      ),
      fc.oneof(
        fc.boolean().map((maximized): Step => ({ type: "resolve-read", state: { maximized } })),
        fc.constant<Step>({ type: "resolve-read", state: null })
      ),
      fc.constant<Step>({ type: "reject-read" })
    );

    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 24 }), async (steps) => {
        await runFrameModel([{ type: "start" }, ...steps]);
      }),
      { numRuns: 100 }
    );
  });

  test("pinned: rejected initial read does not trigger an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      await runFrameModel([
        { type: "start" },
        { type: "reject-read" },
        { type: "push", payload: { maximized: true } }
      ]);
      // Give Node a macrotask tick to surface any unhandled rejection.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
