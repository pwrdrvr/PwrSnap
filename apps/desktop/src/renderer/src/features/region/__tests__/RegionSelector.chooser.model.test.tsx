/** @vitest-environment jsdom */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import fc from "fast-check";
import type { SelectorChooserState } from "@pwrsnap/shared";

import type { SelectorChooserGrant, WindowSnapEntry } from "../../../preload-types";
import { RegionSelector } from "../RegionSelector";
import { __resetEscapeClaimForTests } from "../../../lib/useDismissable";
import { __resetMediaOpensForTests } from "../../shared/media-opens";

// Model of ONE selector renderer in a multi-display session, as main drives
// it: grants and revokes of the Snap / Burst / Record chooser, interleaved
// with the user's keys and picks and with the microphone's `getUserMedia`
// settling whenever it does.
//
// Promises, from the hand-off contract (selector-chooser.ts):
//   (1) The release answer means the media is let go: when this renderer
//       answers a revoke, no microphone or camera stream it asked for is
//       open or still opening. Main grants the next display on that answer,
//       so an open still in flight here becomes a second microphone.
//   (2) Without the chooser the renderer asks for no device at all.
//   (3) Each revoke gets exactly one answer; nothing else gets one.
//   (4) A grant or revoke never touches this display's picks.
//   (5) The answer carries the choices the grant brought, untouched.

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

const URL = "pwrsnap-screen://r/chooser-model";
const WIN: WindowSnapEntry = {
  windowId: 4242,
  pid: 1,
  bundleId: "com.test.app",
  appName: "Target App",
  title: null,
  ownedByUs: false,
  zIndex: 0,
  rect: { x: 200, y: 150, w: 400, h: 300 },
  rawRect: { x: 200, y: 150, w: 400, h: 300 }
};

type Stream = { kind: "audio" | "video"; state: "pending" | "live" | "stopped" | "failed" };

type Op =
  | { kind: "revoke" }
  | { kind: "grant"; state: SelectorChooserState }
  | { kind: "key"; key: "r" | "b" | "s" | "m" | "f" | "k" }
  | { kind: "pick" }
  | { kind: "settle"; index: number; ok: boolean }
  | { kind: "tick" };

const stateArb: fc.Arbitrary<SelectorChooserState> = fc.record({
  terminal: fc.constantFrom("snap" as const, "record" as const, "burst" as const),
  captureCursor: fc.boolean(),
  sources: fc.record({ microphone: fc.boolean(), systemAudio: fc.boolean() }),
  cameraOn: fc.boolean(),
  microphoneDevice: fc.constant(null),
  cameraDevice: fc.constant(null),
  burst: fc.record({
    fps: fc.constantFrom(1 as const, 3 as const, 5 as const, 10 as const),
    limitSeconds: fc.constantFrom(0 as const, 3 as const, 10 as const)
  })
});

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { arbitrary: fc.constant({ kind: "revoke" as const }), weight: 3 },
  { arbitrary: fc.record({ kind: fc.constant("grant" as const), state: stateArb }), weight: 3 },
  {
    arbitrary: fc.record({ kind: fc.constant("key" as const), key: fc.constantFrom("r", "b", "s", "m", "f", "k") as fc.Arbitrary<"r"> }),
    weight: 4
  },
  { arbitrary: fc.constant({ kind: "pick" as const }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant("settle" as const), index: fc.nat(4), ok: fc.boolean() }), weight: 4 },
  { arbitrary: fc.constant({ kind: "tick" as const }), weight: 1 }
);

async function run(startHeld: boolean, ops: readonly Op[]): Promise<void> {
  __resetEscapeClaimForTests();
  __resetMediaOpensForTests();
  const streams: Stream[] = [];
  const pending: Array<{ stream: Stream; resolve: () => void; reject: () => void }> = [];
  let chooserHandler: ((p: SelectorChooserGrant) => void) | null = null;
  let modeHandler: ((p: unknown) => void) | null = null;
  let snapshotHandler: ((p: unknown) => void) | null = null;
  const answers: Array<{ screenUrl: string; state: SelectorChooserState }> = [];
  // The model of main's side: whether this display holds the chooser as far
  // as main knows, and whether a revoke is waiting for its answer.
  let held = startHeld;
  let awaitingAnswer = false;
  let revokesSent = 0;
  // The choices last granted, while no key has touched them since.
  let granted: SelectorChooserState | null = null;
  let streamsAtRevoke = 0;
  let now = 0;
  let revokedAt = 0;

  const liveOrOpening = (): Stream[] => streams.filter((s) => s.state === "pending" || s.state === "live");

  const getUserMedia = vi.fn((constraints: { audio?: unknown; video?: unknown }) => {
    const stream: Stream = { kind: constraints.video ? "video" : "audio", state: "pending" };
    streams.push(stream);
    return new Promise<MediaStream>((resolve, reject) => {
      pending.push({
        stream,
        resolve: () => {
          stream.state = "live";
          const track = {
            kind: stream.kind,
            label: "Desk Device",
            stop: () => { stream.state = "stopped"; },
            getSettings: () => ({ deviceId: "dev-1" }),
            onended: null
          };
          resolve({ getTracks: () => [track], getAudioTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream);
        },
        reject: () => {
          stream.state = "failed";
          reject(Object.assign(new Error("denied"), { name: "NotAllowedError" }));
        }
      });
    });
  });
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia,
      enumerateDevices: () => Promise.resolve([]),
      addEventListener: () => undefined,
      removeEventListener: () => undefined
    }
  });
  vi.stubGlobal(
    "AudioContext",
    class {
      createAnalyser(): unknown {
        return { fftSize: 0, connect: () => undefined, getFloatTimeDomainData: (b: Float32Array) => b.fill(0) };
      }
      createMediaStreamSource(): unknown {
        return { connect: () => undefined };
      }
      close(): Promise<void> {
        return Promise.resolve();
      }
    }
  );

  // jsdom's media element has no playback; the camera preview calls play().
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());

  window.pwrsnapApi = {
    platform: "test",
    versions: { chrome: "", electron: "", node: "" },
    dispatch: vi.fn(() => Promise.resolve({ ok: true, value: {} })),
    on: vi.fn(() => () => undefined),
    submitRegion: vi.fn(),
    notifySelectorSnapshotPainted: vi.fn(),
    readSelectorSnapshot: vi.fn(() => Promise.resolve({ ok: false, code: "not_mapped" })),
    notifySelectorPresented: vi.fn(),
    onSelectorPresentationRequest: () => () => undefined,
    onWindowListSnapshot: (h: (p: unknown) => void) => { snapshotHandler = h; return () => undefined; },
    onSelectorKey: () => () => undefined,
    // Selector liveness (#879): main's ping and the answer. Not part of
    // this model; the selector only needs the subscription to exist.
    onSelectorLivenessPing: () => () => undefined,
    answerSelectorLiveness: vi.fn(),
    onSelectorMode: (h: (p: unknown) => void) => { modeHandler = h; return () => undefined; },
    reportSelectorPicks: vi.fn(),
    requestSelectorFocus: vi.fn(),
    onSelectorPeerPicks: () => () => undefined,
    onSelectorChooser: (h: (p: SelectorChooserGrant) => void) => { chooserHandler = h; return () => undefined; },
    reportSelectorChooserReleased: (payload: { screenUrl: string; state: SelectorChooserState }) => {
      // (1) Let go means let go — unless the bound on waiting for an open
      // that never settles (a permission prompt left unanswered) ran out.
      if (now - revokedAt < CHOOSER_RELEASE_WAIT_BOUND_MS) {
        expect(liveOrOpening(), "a release answer while a device is open or opening").toEqual([]);
      } else {
        expect(liveOrOpening().filter((s) => s.state === "live")).toEqual([]);
      }
      answers.push(payload);
    },
    requestTrayResize: vi.fn(),
    requestFloatOverResize: vi.fn(),
    startCaptureDrag: vi.fn(),
    startVideoDrag: vi.fn(),
    reportSelectorDiagnostics: vi.fn(),
    perfMark: vi.fn()
  } as unknown as NonNullable<Window["pwrsnapApi"]>;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  const flush = async (): Promise<void> => {
    await act(async () => {
      for (let i = 0; i < 6; ++i) await Promise.resolve();
    });
  };
  try {
    await act(async () => { root.render(createElement(RegionSelector)); });
    await act(async () => {
      modeHandler?.({
        mode: "auto",
        screenUrl: URL,
        multiDisplay: true,
        quickCaptureAction: "ask",
        burstOffered: true,
        cameraOffered: true,
        cursor: true,
        sources: { microphone: true, systemAudio: false },
        devices: { microphone: null, camera: null },
        burst: { fps: 10, limitSeconds: 0 },
        ...(startHeld ? {} : { chooserHeld: false })
      });
    });
    await act(async () => {
      snapshotHandler?.({ windows: [WIN], displayBounds: { width: window.innerWidth, height: window.innerHeight } });
    });
    await flush();

    for (const op of ops) {
      const picksBefore = document.body.dataset.pickCount;
      if (op.kind === "revoke") {
        // Main revokes only the holder, and only once.
        if (!held || awaitingAnswer) continue;
        held = false;
        awaitingAnswer = true;
        revokesSent += 1;
        revokedAt = now;
        streamsAtRevoke = streams.length;
        await act(async () => { chooserHandler?.({ screenUrl: URL, held: false }); });
        expect(document.body.dataset.pickCount, "a revoke keeps the picks").toBe(picksBefore);
      } else if (op.kind === "grant") {
        // Main grants only once this display's last revoke was answered.
        if (held || awaitingAnswer) continue;
        held = true;
        granted = op.state;
        await act(async () => { chooserHandler?.({ screenUrl: URL, held: true, state: op.state }); });
        expect(document.body.dataset.pickCount, "a grant keeps the picks").toBe(picksBefore);
      } else if (op.kind === "key") {
        if (held) granted = null;
        await act(async () => {
          window.dispatchEvent(new KeyboardEvent("keydown", { key: op.key, bubbles: true, cancelable: true }));
        });
      } else if (op.kind === "pick") {
        const x = WIN.rect.x + 10;
        const y = WIN.rect.y + 10;
        await act(async () => {
          window.dispatchEvent(new MouseEvent("mousemove", { clientX: x, clientY: y, bubbles: true }));
        });
        await act(async () => {
          window.dispatchEvent(new MouseEvent("mousedown", { clientX: x, clientY: y, button: 0, bubbles: true }));
        });
        await act(async () => {
          window.dispatchEvent(new MouseEvent("mouseup", { clientX: x, clientY: y, button: 0, bubbles: true }));
        });
      } else if (op.kind === "settle") {
        const next = pending.splice(op.index % Math.max(1, pending.length), 1)[0];
        if (next !== undefined) {
          await act(async () => { (op.ok ? next.resolve : next.reject)(); });
        }
      } else if (op.kind === "tick") {
        now += 500;
        await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      }
      await flush();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      if (awaitingAnswer && answers.length === revokesSent) awaitingAnswer = false;
      // (2) Without the chooser, no device is asked for.
      if (!held) {
        expect(streams.length, "no device opened without the chooser").toBe(streamsAtRevoke);
      }
      // (3) One answer per revoke, never more.
      expect(answers.length).toBeLessThanOrEqual(revokesSent);
      // (5) The answer carries the granted choices when nothing changed them.
      const last = answers.at(-1);
      if (last !== undefined && answers.length === revokesSent && granted !== null && op.kind === "revoke") {
        // The camera chip names the camera it opened in `sources.camera`:
        // the chip choosing the device, carried on so the next display opens
        // the same one. Everything else is exactly what was granted.
        const { camera: _opened, ...answered } = last.state.sources ?? { microphone: false, systemAudio: false };
        expect({ ...last.state, sources: last.state.sources === null ? null : answered }).toEqual(granted);
      }
    }
  } finally {
    // Settle every open still in flight, so no continuation outlives the run.
    await act(async () => {
      for (const p of pending.splice(0)) p.reject();
    });
    // Let a release answer still waiting on those opens go out to THIS
    // run's API, not the next one's.
    await act(async () => { await vi.advanceTimersByTimeAsync(CHOOSER_RELEASE_WAIT_BOUND_MS); });
    await act(async () => { root.unmount(); });
    container.remove();
    Reflect.deleteProperty(navigator, "mediaDevices");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
}

/** How long a release answer may wait on a device open that never settles. */
const CHOOSER_RELEASE_WAIT_BOUND_MS = 1500;

afterEach(() => {
  vi.useRealTimers();
});

test("a revoke while the microphone is still opening answers only once it has closed", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
  // Record with the microphone on, revoked before getUserMedia settles.
  await run(true, [{ kind: "key", key: "r" }, { kind: "revoke" }, { kind: "settle", index: 0, ok: true }]);
});

test("one renderer's chooser hand-off under generated orders", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.array(opArb, { minLength: 1, maxLength: 25 }), async (startHeld, ops) => {
      await run(startHeld, ops);
    }),
    { numRuns: 150 }
  );
}, 60_000);
