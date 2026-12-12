// Pins the racy bits of the recording service that aren't covered
// by the (macOS-only) end-to-end smoke: cancel-during-countdown
// reset, the 15s startedPromise timeout, the concurrent-start
// rejection, and the `cancelled` error surface. The Swift binary
// itself is mocked via a fake child process so the tests run on
// any platform without TCC or ScreenCaptureKit.

import { EventEmitter } from "node:events";
import { dirname, extname, join } from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { BURST_FPS_CHOICES, BURST_LIMIT_CHOICES } from "@pwrsnap/shared";

// Hoisted mock state so every imported module sees the same
// instances (and so we can assert + drive them from tests).
const mocks = vi.hoisted(() => {
  return {
    spawnedChildren: [] as FakeChild[],
    spawnCalls: [] as Array<{ command: string; args: string[] }>,
    nextSpawnError: null as Error | null,
    binaryPath: "/fake/PwrSnapRecorder",
    binaryExists: true,
    finishCamera: vi.fn(async (): Promise<unknown> => null),
    beginCamera: vi.fn(async (): Promise<void> => undefined),
    cancelCamera: vi.fn(async (): Promise<void> => undefined),
    isPackaged: false,
    stateLog: [] as Array<{ phase: string; update?: string }>,
    /** Full broadcast log including rect/displayId payloads — used
     *  by the multi-monitor translation test to verify the rect
     *  reaches the HUD in display-local coords. */
    stateLogFull: [] as Array<Record<string, unknown>>,
    currentState: { phase: "idle" } as Record<string, unknown>,
    stateObserver: null as ((next: Record<string, unknown>) => void) | null,
    infoLogs: [] as Array<{
      message: string;
      context: Record<string, unknown> | undefined;
    }>,
    pendingTimeouts: [] as Array<() => void>,
    liveWindows: [] as Array<{
      windowId: number;
      pid: number;
      title: unknown;
    }>,
    removedRecordingDirs: [] as string[],
    openBurstSession: vi.fn((_input: Record<string, unknown>): string => "burst-session-1"),
    openBurstReviewWindow: vi.fn((_burstId: string): void => undefined),
    discardBurst: vi.fn(async (_burstId: string): Promise<void> => undefined),
    warningLogs: [] as Array<{
      message: string;
      fields: Record<string, unknown> | undefined;
    }>
  };
});

vi.mock("../../burst/burst-session", () => ({
  BURST_TEMP_PREFIX: "pwrsnap-burst-",
  openBurstSession: mocks.openBurstSession,
  discardBurst: mocks.discardBurst
}));

vi.mock("../../burst/burst-review-window", () => ({
  openBurstReviewWindow: mocks.openBurstReviewWindow
}));

vi.mock("../camera-recording", () => ({
  beginCameraRecording: mocks.beginCamera,
  cancelCameraRecording: mocks.cancelCamera,
  finishCameraRecording: mocks.finishCamera,
  markCameraScreenStart: vi.fn(),
  markCameraScreenStartUtc: vi.fn(),
  prepareCameraPreview: vi.fn(),
  confirmCameraPreviewExclusion: vi.fn()
}));

class FakeChild extends EventEmitter {
  stdin = Object.assign(new EventEmitter(), { write: vi.fn() });
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killCalled = false;
  constructor() {
    super();
    // Default stream behavior — tests opt-in to emitting "started"/
    // "stopped" lines on stdout to drive the recorder state machine.
    (this.stdout as unknown as { setEncoding: (e: string) => void }).setEncoding = () => undefined;
    (this.stderr as unknown as { setEncoding: (e: string) => void }).setEncoding = () => undefined;
  }
  kill = (_signal?: string): boolean => {
    this.killCalled = true;
    // Emit exit so the recorder's `child.on("exit", ...)` reject
    // path can fire — matches real OS behavior.
    setTimeout(() => this.emit("exit", null, "SIGTERM"), 0);
    return true;
  };
  /** Test helper: pump a JSON line into the recorder's stdout
   *  parser to simulate the Swift binary's outbound events. */
  emitLine(payload: object): void {
    this.stdout.emit("data", JSON.stringify(payload) + "\n");
  }
}

vi.mock("node:child_process", () => ({
  spawn: vi.fn((command: string, args: string[] = []) => {
    mocks.spawnCalls.push({ command, args });
    if (mocks.nextSpawnError !== null) {
      const error = mocks.nextSpawnError;
      mocks.nextSpawnError = null;
      throw error;
    }
    const child = new FakeChild();
    mocks.spawnedChildren.push(child);
    return child;
  })
}));

vi.mock("node:fs", () => ({
  existsSync: () => mocks.binaryExists
}));

vi.mock("node:fs/promises", () => ({
  mkdtemp: vi.fn(async (prefix: string) =>
    prefix.includes("pwrsnap-burst-") ? "/tmp/pwrsnap-burst-fake" : "/tmp/pwrsnap-recording-fake"
  ),
  mkdir: vi.fn(async () => undefined),
  rm: vi.fn(async (path: string) => {
    mocks.removedRecordingDirs.push(path);
  })
}));

vi.mock("electron", () => ({
  app: {
    get isPackaged() {
      return mocks.isPackaged;
    },
    getAppPath: () => "/fake/appPath",
    getPath: () => "/fake/userData"
  },
  Notification: {
    isSupported: () => false
  },
  // subjectToPhysicalRect now consults screen.getAllDisplays() to
  // translate global → display-local rects. Mock both a primary
  // (id 1, bounds 0,0) and a secondary that has the same kind of
  // off-origin bounds the multi-monitor bug reproduced against.
  screen: {
    getAllDisplays: () => [
      { id: 1, bounds: { x: 0, y: 0, width: 1496, height: 967 }, scaleFactor: 2 },
      { id: 3, bounds: { x: 1496, y: -473, width: 2560, height: 1440 }, scaleFactor: 1.5 }
    ],
    getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1496, height: 967 }, scaleFactor: 2 }),
    dipToScreenRect: (_window: unknown, rect: { x: number; y: number; width: number; height: number }) => {
      const displays = [
        { id: 1, bounds: { x: 0, y: 0, width: 1496, height: 967 }, scaleFactor: 2 },
        { id: 3, bounds: { x: 1496, y: -473, width: 2560, height: 1440 }, scaleFactor: 1.5 }
      ];
      const display = displays.find((d) =>
        rect.x >= d.bounds.x &&
        rect.x < d.bounds.x + d.bounds.width &&
        rect.y >= d.bounds.y &&
        rect.y < d.bounds.y + d.bounds.height
      ) ?? displays[0]!;
      const scale = display.scaleFactor;
      return {
        x: Math.round(display.bounds.x + (rect.x - display.bounds.x) * scale),
        y: Math.round(display.bounds.y + (rect.y - display.bounds.y) * scale),
        width: Math.round(rect.width * scale),
        height: Math.round(rect.height * scale)
      };
    }
  },
  BrowserWindow: { getAllWindows: () => [] }
}));

const frameIdle = vi.hoisted(() => vi.fn(async () => undefined));
const frameId = vi.hoisted(() => vi.fn<() => number | null>(() => 8765));
vi.mock("../recording-frame", () => ({
  whenRecordingFrameIdle: frameIdle,
  pinRecordingFrameForCapture: frameId
}));
vi.mock("../recording-controller", () => ({
  pinRecordingControllerForCapture: () => 1234,
  applyRecordingStateToController: () => undefined,
  installRecordingController: () => undefined
}));

vi.mock("../recording-state", async () => {
  const real = (await import("../recording-state")) as Record<string, unknown>;
  return {
    ...real,
    setRecordingState: (next: Record<string, unknown>, update?: string) => {
      mocks.currentState = next;
      mocks.stateLog.push({ phase: next.phase as string, ...(update ? { update } : {}) });
      mocks.stateLogFull.push(next);
      mocks.stateObserver?.(next);
    },
    getRecordingState: () => mocks.currentState,
    isRecordingActive: () =>
      ["preflight", "countdown", "starting", "recording", "stopping", "processing"].includes(
        mocks.currentState.phase as string
      )
  };
});

vi.mock("../../float-over", () => ({
  setFloatOverState: vi.fn()
}));

vi.mock("../../events", () => ({
  broadcastCapturesChanged: vi.fn()
}));

vi.mock("../../handlers/codex-handlers", () => ({
  maybeEnqueueCaptureEnrichment: vi.fn()
}));

vi.mock("../../capture/window-list", () => ({
  listWindows: vi.fn(async () => mocks.liveWindows)
}));

vi.mock("../../persistence/captures-repo", () => {
  const SOURCE_WINDOW_TITLE_MAX_CODE_POINTS = 512;
  const normalizeSourceWindowTitle = (
    value: string | null | undefined
  ): string | null => {
    if (value === null || value === undefined) return null;
    const safeFormatCharacters = value.replace(
      /\p{Default_Ignorable_Code_Point}/gu,
      (character) =>
        /(?:\u200c|\u200d|[\ufe00-\ufe0f])/u.test(character) ? character : ""
    );
    const normalized = safeFormatCharacters
      .replace(/[\p{White_Space}\p{Cc}]+/gu, " ")
      .trim();
    if (normalized.replace(/\p{Default_Ignorable_Code_Point}/gu, "").length === 0) {
      return null;
    }
    return [...normalized]
      .slice(0, SOURCE_WINDOW_TITLE_MAX_CODE_POINTS)
      .join("")
      .trimEnd();
  };

  return {
    SOURCE_WINDOW_TITLE_MAX_CODE_POINTS,
    normalizeSourceWindowTitle,
    insertCapture: vi.fn(() => ({
      record: { id: "cap-1", kind: "video" }
    })),
    getCaptureById: vi.fn(() => ({ id: "cap-1", kind: "video", video: {} }))
  };
});

vi.mock("../../persistence/source-store", () => ({
  prepareExistingFileAsSource: vi.fn(async (tempPath: string) => ({
    tempPath, sha256: "deadbeef", byteSize: 1024
  })),
  adoptExistingFileAsSource: vi.fn(async () => ({
    id: "src-1",
    srcPath: "/fake/captures/src-1.mp4",
    sha256: "deadbeef",
    byteSize: 1024,
    widthPx: 0,
    heightPx: 0
  })),
  statSource: vi.fn(async () => ({ byteSize: 1024 }))
}));

vi.mock("../../persistence/video-repo", () => ({
  insertVideoMetadata: vi.fn()
}));

vi.mock("../../persistence/video-filename-maintenance", () => ({
  renameVideoSourceToEffectiveFilename: vi.fn(async () => "renamed")
}));

vi.mock("../../log", () => ({
  getMainLogger: () => ({
    debug: () => undefined,
    info: (message: string, context?: Record<string, unknown>) => {
      mocks.infoLogs.push({ message, context });
    },
    warn: (message: string, fields?: Record<string, unknown>) => {
      mocks.warningLogs.push({ message, fields });
    },
    error: () => undefined
  })
}));

// Resolve the real binary path resolver to a fixed fake string by
// stubbing existsSync (above) to true — the first candidate
// `process.resourcesPath/PwrSnapRecorder` exists in the test world.

const originalPlatform = process.platform;
const originalResourcesPath = (process as { resourcesPath?: string }).resourcesPath;

beforeEach(() => {
  vi.resetModules();
  mocks.spawnedChildren.length = 0;
  mocks.spawnCalls.length = 0;
  mocks.nextSpawnError = null;
  mocks.binaryExists = true;
  mocks.isPackaged = false;
  mocks.stateLog.length = 0;
  mocks.stateLogFull.length = 0;
  mocks.currentState = { phase: "idle" };
  mocks.stateObserver = null;
  mocks.infoLogs.length = 0;
  mocks.pendingTimeouts.length = 0;
  mocks.liveWindows.length = 0;
  mocks.removedRecordingDirs.length = 0;
  mocks.warningLogs.length = 0;
  // resolveRecorderBinary() returns null off-darwin AND probes
  // `process.resourcesPath/PwrSnapRecorder` via path.join — neither
  // works in a plain Node test runner. Stub both so the binary-
  // present branch fires and we can drive the spawned child.
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  (process as { resourcesPath?: string }).resourcesPath = "/fake";
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
  if (originalResourcesPath === undefined) {
    delete (process as { resourcesPath?: string }).resourcesPath;
  } else {
    (process as { resourcesPath?: string }).resourcesPath = originalResourcesPath;
  }
});

const SUBJECT = {
  kind: "region" as const,
  rect: { x: 0, y: 0, w: 100, h: 100 },
  displayId: 1
};
const CAPS = { systemAudio: false, microphone: false };

test("live audio reports accepted silence, source gaps, and writer gaps independently", async () => {
  const { getRecordingService } = await import("../recording-service");
  const service = getRecordingService();
  const pending = service.start({
    subject: SUBJECT, capabilities: { systemAudio: true, microphone: true }, countdownSeconds: 0
  });
  await vi.advanceTimersByTimeAsync(0);
  const child = mocks.spawnedChildren[0]!;
  child.emitLine({ event: "started", physicalRect: SUBJECT.rect });
  await pending;

  const observation = fc.record({
    state: fc.constantFrom("waiting", "writing", "no-input", "no-write"),
    age: fc.integer({ min: 0, max: 1_999 })
  });
  const report = ({ state, age }: { state: string; age: number }) => ({
    rms: state === "writing" ? 0 : null,
    lastSampleAgeMs: state === "waiting" ? null : state === "writing" ? age : 2_001 + age,
    lastInputAgeMs: state === "waiting" ? null : state === "no-input" ? 2_001 + age : age
  });
  fc.assert(fc.property(observation, observation, (system, mic) => {
    const elapsedMs = system.state === "waiting" || mic.state === "waiting" ? 2_000 : 5_000;
    const event = { event: "audioTelemetry", elapsedMs,
      systemAudio: report(system), microphone: report(mic) };
    child.emitLine(event);
    expect(mocks.stateLog.at(-1)?.update).toBe("audio-telemetry");
    expect(mocks.currentState).toMatchObject({
      phase: "recording",
      audioTelemetry: {
        systemAudio: { state: system.state },
        microphone: { state: mic.state }
      }
    });
    const lastState = mocks.currentState;
    child.emitLine(event);
    expect(mocks.currentState).toBe(lastState);
  }));
  const cancelled = service.cancel();
  child.emitLine({ event: "stopped" });
  await cancelled;
});

test("mute requests go only to the armed source in the current take and settle on its own acknowledgement", async () => {
  const { getRecordingService } = await import("../recording-service");
  const service = getRecordingService();
  const pending = service.start({
    subject: SUBJECT, capabilities: { systemAudio: false, microphone: true }, countdownSeconds: 0
  });
  await vi.advanceTimersByTimeAsync(0);
  const child = mocks.spawnedChildren[0]!;
  child.emitLine({ event: "started", physicalRect: SUBJECT.rect });
  const { sessionId } = await pending;
  const adjust = (muted: boolean) => service.muteAudio!({ sessionId, source: "microphone", muted });
  await expect(service.muteAudio!({ sessionId: "old", source: "microphone", muted: true })).rejects.toThrow("control_unavailable");
  await expect(service.muteAudio!({ sessionId, source: "systemAudio", muted: true })).rejects.toThrow("control_unavailable");
  expect(child.stdin.write).toHaveBeenCalledTimes(1);

  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 10 }), async changes => {
    for (const muted of changes) {
      const acknowledged = vi.fn();
      const request = adjust(muted).then(acknowledged);
      const lastWrite = child.stdin.write.mock.calls.at(-1)?.[0];
      const details = JSON.parse(lastWrite as string) as { requestId: number };
      expect(details).toMatchObject({ type: "muteAudio", source: "microphone", muted });
      child.emitLine({ event: "audioMuteResult", requestId: details.requestId - 1, applied: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(acknowledged).not.toHaveBeenCalled();
      await expect(adjust(!muted)).rejects.toThrow("control_unavailable");
      child.emitLine({ event: "audioTelemetry", elapsedMs: 125, microphone: {
        lastInputAgeMs: 5, lastSampleAgeMs: 5, rms: muted ? 0 : 0.5, muted
      } });
      child.emitLine({ event: "audioMuteResult", requestId: details.requestId, applied: true });
      await request;
      const state = mocks.currentState.audioTelemetry as { microphone: { muted?: boolean } };
      expect(state.microphone.muted === true).toBe(muted);
    }
  }), { numRuns: 25 });

  const restoreMute = adjust(true);
  const muteId = JSON.parse(child.stdin.write.mock.calls.at(-1)![0]).requestId;
  child.emitLine({ event: "audioTelemetry", elapsedMs: 200, microphone: {
    lastInputAgeMs: 5, lastSampleAgeMs: 5, rms: 0, muted: true
  } });
  child.emitLine({ event: "audioMuteResult", requestId: muteId, applied: true });
  await restoreMute;

  const beforeSend = process.hrtime.bigint();
  const timedOut = expect(adjust(false)).rejects.toThrow("recorder_mute_timeout");
  const afterSend = process.hrtime.bigint();
  const unmute = JSON.parse(child.stdin.write.mock.calls.at(-1)![0]) as {
    requestId: number; expiresAtNs: string;
  };
  expect(typeof unmute.expiresAtNs).toBe("string");
  const deadline = BigInt(unmute.expiresAtNs);
  expect(deadline).toBeGreaterThanOrEqual(beforeSend + 1_500_000_000n);
  expect(deadline).toBeLessThanOrEqual(afterSend + 1_500_000_000n);
  await vi.advanceTimersByTimeAsync(1_500);
  await timedOut;

  // The helper's queue drains after the original request has expired. The
  // native fixture checks that the rejection does not apply the command.
  // Its late rejection must also leave a newer in-flight request alone.
  const replacementSettled = vi.fn();
  const replacement = adjust(false).then(replacementSettled);
  const replacementId = JSON.parse(child.stdin.write.mock.calls.at(-1)![0]).requestId;
  child.emitLine({ event: "audioMuteResult", requestId: unmute.requestId, applied: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(replacementSettled).not.toHaveBeenCalled();
  expect(mocks.currentState).toMatchObject({ audioTelemetry: { microphone: { muted: true } } });
  child.emitLine({ event: "audioMuteResult", requestId: replacementId, applied: true });
  await replacement;

  const inFlight = expect(adjust(true)).rejects.toThrow("cancelled");
  const cancelled = service.cancel();
  child.emitLine({ event: "stopped" });
  await Promise.all([inFlight, cancelled]);
});

describe("RecordingService.start cancel-during-countdown", () => {
  test("cancel mid-countdown bails the loop without re-asserting countdown state", async () => {
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();

    // Use `.then(_, err => err)` so the rejection is observed
    // immediately and we can assert on it without the
    // `await expect.rejects` microtask-ordering race that fights
    // Vitest's fake timer / unhandled-rejection detector.
    let startOutcome: Error | "ok" | null = null;
    const startPromise = service
      .start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 3 })
      .then(() => (startOutcome = "ok"))
      .catch((err: Error) => (startOutcome = err));

    // Let the spawn-and-prepare phase settle. The microtask queue
    // needs to run so the countdown loop reaches its first setTimeout.
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.stateLog.map((s) => s.phase)).toContain("preflight");
    expect(mocks.stateLog.map((s) => s.phase)).toContain("countdown");

    // Tick into the SECOND countdown iteration so we're mid-loop.
    await vi.advanceTimersByTimeAsync(1100);

    // Cancel from another caller (e.g. tray Cancel Recording).
    // cancel() internally awaits `Promise.race([stoppedPromise,
    // setTimeout(500)])`; with fake timers we have to advance past
    // that 500ms grace before the await resolves. THEN we have to
    // advance another second so the countdown loop's in-flight
    // `setTimeout(1000)` fires — only then does the loop iterate
    // to the bail check and throw "cancelled".
    const cancelDone = service.cancel();
    await vi.advanceTimersByTimeAsync(600);
    await cancelDone;
    await vi.advanceTimersByTimeAsync(1100);
    await startPromise;

    // The countdown loop should HAVE BAILED. Drain remaining
    // timers — the loop must NOT push another `countdown` state.
    const stateLogAfterCancel = mocks.stateLog.length;
    await vi.advanceTimersByTimeAsync(5000);

    // The only post-cancel state should be the cancel's own `idle`
    // transition (already counted above). No new countdown states.
    const newStates = mocks.stateLog.slice(stateLogAfterCancel);
    expect(newStates.filter((s) => s.phase === "countdown")).toHaveLength(0);

    // start() rejected with "cancelled" so the handler can surface
    // the typed validation error.
    expect(startOutcome).toBeInstanceOf(Error);
    expect((startOutcome as unknown as Error).message).toBe("cancelled");
  });

  test("cancel works even when no child has spawned (stuck state)", async () => {
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();

    // No start() called — cancel from idle is a no-op that always
    // resets state to idle (the unconditional-reset contract).
    await expect(service.cancel()).resolves.toBeUndefined();
    expect(mocks.stateLog.at(-1)?.phase).toBe("idle");
  });
});

describe("RecordingService.start concurrent guard", () => {
  test("second start while a session is in flight throws already_recording", async () => {
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();

    let firstOutcome: Error | "ok" | null = null;
    const first = service
      .start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 3 })
      .then(() => (firstOutcome = "ok"))
      .catch((err: Error) => (firstOutcome = err));
    await vi.advanceTimersByTimeAsync(0);

    let secondOutcome: Error | "ok" | null = null;
    const second = service
      .start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 3 })
      .then(() => (secondOutcome = "ok"))
      .catch((err: Error) => (secondOutcome = err));
    await second;
    expect(secondOutcome).toBeInstanceOf(Error);
    expect((secondOutcome as unknown as Error).message).toBe("already_recording");

    // Don't leak the first promise — cancel it cleanly so the test
    // doesn't hang on the 15s startedPromise timeout. cancel()'s
    // own 500ms grace needs timer advancement under fake timers.
    const cancelDone = service.cancel();
    await vi.advanceTimersByTimeAsync(600);
    await cancelDone;
    // Drain the pending countdown setTimeout so the loop bails.
    await vi.advanceTimersByTimeAsync(1100);
    await first;
    expect(firstOutcome).toBeInstanceOf(Error);
  });
});

// Each assertion observes the public lifecycle or owned resources; no private
// service fields are patched. Keep both backends in these race schedules.
describe.each(["darwin", "win32"])("RecordingService attempt ownership on %s", (platform) => {
  async function loadService() {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    const { __setRecordingServiceForTests, getRecordingService } = await import("../recording-service");
    __setRecordingServiceForTests(null);
    return getRecordingService();
  }
  function observe<T>(promise: Promise<T>) {
    const result: { value?: T; error?: Error; settled: boolean } = { settled: false };
    void promise.then(value => { result.value = value; result.settled = true; },
      (error: Error) => { result.error = error; result.settled = true; });
    return result;
  }
  async function recording(service: import("../recording-service").RecordingService) {
    const start = service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 });
    void start.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    const child = mocks.spawnedChildren.at(-1)!;
    if (platform === "darwin") child.emitLine({ event: "started" });
    await start;
    return child;
  }
  async function cancel(service: import("../recording-service").RecordingService) {
    const done = service.cancel();
    await vi.advanceTimersByTimeAsync(600);
    await done;
  }

  test("reserves admission before the first microtask or temp allocation completes", async () => {
    const service = await loadService();
    const first = observe(service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 3 }));
    const second = observe(service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 3 }));
    const activeAtAdmission = service.isActive();
    await vi.advanceTimersByTimeAsync(0);
    const phaseAtAdmission = mocks.currentState.phase;
    await cancel(service);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(activeAtAdmission).toBe(true);
    expect(phaseAtAdmission).toBe("countdown");
    expect(second.error?.message).toBe("already_recording");
    expect(first.error?.message).toBe("cancelled");
    expect(mocks.spawnedChildren).toHaveLength(platform === "darwin" ? 1 : 0);
    expect(mocks.spawnedChildren.every(child => child.killCalled)).toBe(true);
  });

  test.each(["resolve", "reject"])("cancel during mkdtemp ignores its late %s and allows a replacement", async (completion) => {
    const fs = await import("node:fs/promises");
    let resolve!: (dir: string) => void;
    let reject!: (error: Error) => void;
    vi.mocked(fs.mkdtemp).mockImplementationOnce(() => new Promise((res, rej) => { resolve = res; reject = rej; }));
    const service = await loadService();
    const old = observe(service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 }));
    const cancelling = service.cancel();
    await vi.advanceTimersByTimeAsync(0);
    const settledBeforeAllocation = old.settled;
    if (completion === "resolve") resolve("/tmp/pwrsnap-recording-old");
    else reject(new Error("late allocation failure"));
    await cancelling;
    const replacement = await recording(service);
    const state = { ...mocks.currentState };
    await vi.advanceTimersByTimeAsync(20_000);
    expect(settledBeforeAllocation).toBe(true);
    expect(old.error?.message).toBe("cancelled");
    expect(mocks.spawnedChildren).toHaveLength(1);
    expect(replacement.killCalled).toBe(false);
    expect(mocks.currentState).toEqual(state);
    expect(mocks.removedRecordingDirs).toEqual(completion === "resolve" ? ["/tmp/pwrsnap-recording-old"] : []);
    await cancel(service);
  });

  test.each(["resolve", "reject"])("cancel settles startup while camera startup later %ss", async (completion) => {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    mocks.beginCamera.mockImplementationOnce(() => new Promise<void>((res, rej) => { resolve = res; reject = rej; }));
    const service = await loadService();
    const old = observe(service.start({ subject: SUBJECT, capabilities: { ...CAPS, camera: { deviceId: "camera" } }, countdownSeconds: 0 }));
    await vi.advanceTimersByTimeAsync(0);
    await cancel(service);
    const settledAtCancel = old.settled;
    const replacement = await recording(service);
    const state = { ...mocks.currentState };
    if (completion === "resolve") resolve();
    else reject(new Error("late camera failure"));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(settledAtCancel).toBe(true);
    expect(old.error?.message).toBe("cancelled");
    expect(mocks.spawnedChildren).toHaveLength(1);
    expect(replacement.killCalled).toBe(false);
    expect(mocks.currentState).toEqual(state);
    await cancel(service);
  });

  test("repeated cancel joins cleanup and holds admission until cleanup finishes", async () => {
    const service = await loadService();
    const child = await recording(service);
    const first = service.cancel();
    const second = service.cancel();
    const overlap = observe(service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 }));
    await vi.advanceTimersByTimeAsync(600);
    await Promise.all([first, second]);
    expect(overlap.error?.message).toBe("already_recording");
    expect(child.stdin.write.mock.calls.filter(([line]) => line === "q" || line.includes('"type":"stop"'))).toHaveLength(1);
    expect(mocks.removedRecordingDirs).toHaveLength(1);
    expect(mocks.currentState.phase).toBe("idle");
  });

  test("stop coalesces repeated requests and rejects destructive controls during finalization", async () => {
    const service = await loadService();
    const child = await recording(service);
    const first = service.stop();
    const second = service.stop();
    const cancelResult = observe(service.cancel());
    const restartResult = observe(service.restart());
    if (platform === "darwin") child.emitLine({ event: "stopped", durationSec: 2, containerFormat: "mp4", hasSystemAudio: false, hasMicrophoneAudio: false, outputPath: "/tmp/pwrsnap-recording-fake/original.mp4" });
    else child.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(600);
    expect(await first).toEqual(await second);
    expect(cancelResult.error?.message).toBe("control_unavailable");
    expect(restartResult.error?.message).toBe("control_unavailable");
    expect(mocks.currentState.phase).toBe("ready");
    const { adoptExistingFileAsSource } = await import("../../persistence/source-store");
    expect(adoptExistingFileAsSource).toHaveBeenCalledTimes(1);
    expect(child.stdin.write.mock.calls.filter(([line]) => line === "q" || line.includes('"type":"stop"'))).toHaveLength(1);
  });

  test("processing holds admission and repeated stop shares the durable adoption", async () => {
    const sourceStore = await import("../../persistence/source-store");
    const adopt = vi.mocked(sourceStore.adoptExistingFileAsSource).getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(sourceStore.adoptExistingFileAsSource).mockImplementationOnce(async (...args) => { await gate; return adopt(...args); });
    const service = await loadService();
    const child = await recording(service);
    const stopped = service.stop();
    if (platform === "darwin") child.emitLine({ event: "stopped", durationSec: 2, containerFormat: "mp4", hasSystemAudio: false, hasMicrophoneAudio: false, outputPath: "/tmp/original.mp4" });
    else child.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.currentState.phase).toBe("processing");
    const repeated = service.stop();
    const cancelled = observe(service.cancel());
    const restarted = observe(service.restart());
    const overlapping = observe(service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 }));
    release();
    await vi.advanceTimersByTimeAsync(600);
    expect(await stopped).toEqual(await repeated);
    expect(cancelled.error?.message).toBe("control_unavailable");
    expect(restarted.error?.message).toBe("control_unavailable");
    expect(overlapping.error?.message).toBe("already_recording");
    expect(sourceStore.adoptExistingFileAsSource).toHaveBeenCalledTimes(1);
    expect(mocks.currentState.phase).toBe("ready");
  });

  test("a second restart cannot create another replacement", async () => {
    const service = await loadService();
    const child = await recording(service);
    const restarted = service.restart();
    const repeated = observe(service.restart());
    if (platform === "darwin") child.emitLine({ event: "stopped" });
    else child.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(3_600);
    const replacement = mocks.spawnedChildren.at(-1)!;
    if (platform === "darwin") replacement.emitLine({ event: "started" });
    await restarted;
    expect(repeated.error?.message).toBe("control_unavailable");
    expect(mocks.spawnedChildren).toHaveLength(2);
    await cancel(service);
  });

  test("cancel keeps admission while camera cleanup drains", async () => {
    const service = await loadService();
    await recording(service);
    let release!: () => void;
    mocks.cancelCamera.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const cancelled = observe(service.cancel());
    await vi.advanceTimersByTimeAsync(600);
    const overlapping = observe(service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(cancelled.settled).toBe(false);
    expect(service.isActive()).toBe(true);
    expect(overlapping.error?.message).toBe("already_recording");
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(cancelled.settled).toBe(true);
    expect(mocks.currentState.phase).toBe("idle");
    await recording(service);
    await cancel(service);
  });

  test("camera cleanup rejection still releases cancellation admission", async () => {
    const service = await loadService();
    const child = await recording(service);
    const sessionId = mocks.currentState.sessionId;
    mocks.cancelCamera.mockRejectedValueOnce(new Error("camera file close failed"));
    const cancelled = observe(service.cancel());
    const repeated = observe(service.cancel());
    await vi.advanceTimersByTimeAsync(600);
    expect(service.isActive()).toBe(false);
    expect(mocks.currentState.phase).toBe("idle");
    expect(cancelled).toMatchObject({ settled: true, value: undefined });
    expect(repeated).toMatchObject({ settled: true, value: undefined });
    expect(cancelled.error).toBeUndefined();
    expect(repeated.error).toBeUndefined();
    expect(child.killCalled).toBe(true);
    expect(mocks.warningLogs).toContainEqual({
      message: "recording camera cleanup failed",
      fields: { sessionId, message: "camera file close failed" }
    });
    await service.cancel();
    await recording(service);
    await cancel(service);
  });

  test("camera cleanup rejection after adoption preserves the ready result", async () => {
    const service = await loadService();
    const child = await recording(service);
    mocks.cancelCamera.mockRejectedValueOnce(new Error("camera temp removal failed"));
    const stopped = observe(service.stop());
    if (platform === "darwin") child.emitLine({ event: "stopped", durationSec: 2, containerFormat: "mp4", hasSystemAudio: false, hasMicrophoneAudio: false, outputPath: "/tmp/original.mp4" });
    else child.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toMatchObject({ settled: true, value: { captureId: "cap-1" } });
    expect(stopped.error).toBeUndefined();
    expect(service.isActive()).toBe(false);
    expect(mocks.currentState).toMatchObject({ phase: "ready", captureId: "cap-1" });
    await recording(service);
    await cancel(service);
  });

  test.each(["resolve", "reject"])("dismiss waits for current failure cleanup to %s and completes on the first request", async (completion) => {
    const service = await loadService();
    let release!: () => void;
    let reject!: (error: Error) => void;
    mocks.cancelCamera.mockImplementationOnce(() => new Promise<void>((res, rej) => { release = res; reject = rej; }));
    mocks.nextSpawnError = new Error("recorder spawn failed");
    const starting = observe(service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.currentState.phase).toBe("failed");
    const failedId = mocks.currentState.sessionId as string;
    const dismiss = observe(service.dismissFailure(failedId));
    const stale = observe(service.dismissFailure("another-session"));
    await vi.advanceTimersByTimeAsync(0);
    const waitingForCleanup = !dismiss.settled;
    const phaseBeforeCleanup = mocks.currentState.phase;
    if (completion === "resolve") release();
    else reject(new Error("camera cleanup failed"));
    await vi.advanceTimersByTimeAsync(0);
    expect(waitingForCleanup).toBe(true);
    expect(phaseBeforeCleanup).toBe("failed");
    expect(dismiss).toMatchObject({ settled: true, value: undefined });
    expect(dismiss.error).toBeUndefined();
    expect(stale.error?.message).toBe("stale_failure");
    expect(starting.error?.message).toBe("recorder spawn failed");
    expect(service.isActive()).toBe(false);
    expect(mocks.currentState.phase).toBe("idle");
    await recording(service);
    await cancel(service);
  });

  test("dismiss revalidates a failure after waiting when retry claims it", async () => {
    const service = await loadService();
    let release!: () => void;
    mocks.cancelCamera.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    mocks.nextSpawnError = new Error("recorder spawn failed");
    const starting = observe(service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 }));
    await vi.advanceTimersByTimeAsync(0);
    const failedId = mocks.currentState.sessionId as string;
    const dismiss = observe(service.dismissFailure(failedId));
    await vi.advanceTimersByTimeAsync(0);
    const waitingForCleanup = !dismiss.settled;
    const retry = service.retry(failedId);
    void retry.catch(() => undefined);
    release();
    await vi.advanceTimersByTimeAsync(0);
    if (platform === "darwin") mocks.spawnedChildren.at(-1)!.emitLine({ event: "started" });
    const replacement = await retry;
    expect(waitingForCleanup).toBe(true);
    expect(dismiss.error?.message).toBe("stale_failure");
    expect(starting.error?.message).toBe("recorder spawn failed");
    expect(mocks.currentState).toMatchObject({ phase: "recording", sessionId: replacement.sessionId });
    await cancel(service);
  });

  test.each(["exit", "error", "silence"])("stop reaches a bounded failure after %s without acknowledgement and preserves output", async (terminal) => {
    const service = await loadService();
    const child = await recording(service);
    if (terminal === "silence") child.kill = () => { child.killCalled = true; return true; };
    const stopped = observe(service.stop());
    if (terminal === "exit") child.emit("exit", 7, null);
    if (terminal === "error") child.emit("error", new Error("stop process failure"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stopped.settled).toBe(true);
    expect(stopped.error).toBeInstanceOf(Error);
    expect(mocks.currentState).toMatchObject({ phase: "failed", code: terminal === "silence" ? "stop_timeout" : "stop_failed", canRetry: false });
    expect(service.isActive()).toBe(false);
    expect(child.killCalled).toBe(true);
    expect(mocks.removedRecordingDirs).toEqual([]);
    const { adoptExistingFileAsSource } = await import("../../persistence/source-store");
    expect(adoptExistingFileAsSource).not.toHaveBeenCalled();
    const failure = mocks.currentState.sessionId as string;
    await service.dismissFailure(failure);
    const replacement = await recording(service);
    child.emit("exit", 0, null);
    child.emit("error", new Error("late terminal event"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.currentState.phase).toBe("recording");
    expect(replacement.killCalled).toBe(false);
    await cancel(service);
  });

  test("retry reserves admission before its asynchronous preparation", async () => {
    const service = await loadService();
    mocks.nextSpawnError = new Error("spawn failed");
    await expect(service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 })).rejects.toThrow("spawn failed");
    const failedId = mocks.currentState.sessionId as string;
    const retry = service.retry(failedId);
    const duplicate = observe(service.retry(failedId));
    const fresh = observe(service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 }));
    const dismiss = observe(service.dismissFailure(failedId));
    await vi.advanceTimersByTimeAsync(0);
    if (platform === "darwin") mocks.spawnedChildren.at(-1)!.emitLine({ event: "started" });
    await retry;
    expect(duplicate.error?.message).toBe("stale_failure");
    expect(fresh.error?.message).toBe("already_recording");
    expect(dismiss.error?.message).toBe("stale_failure");
    expect(mocks.spawnedChildren).toHaveLength(1);
    await cancel(service);
  });
});

describe("RecordingService native startup settlement", () => {
  test.each(["silence", "started", "error", "exit"])("cancel while starting isolates late %s and the old deadline from a replacement", async (late) => {
    const { __setRecordingServiceForTests, getRecordingService } = await import("../recording-service");
    __setRecordingServiceForTests(null);
    const service = getRecordingService();
    let error: Error | undefined;
    const old = service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 }).catch((cause: Error) => { error = cause; });
    await vi.advanceTimersByTimeAsync(0);
    const oldChild = mocks.spawnedChildren[0]!;
    const cancelling = service.cancel();
    await vi.advanceTimersByTimeAsync(600);
    await cancelling;
    const settledAtCancel = error?.message;
    const next = service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 });
    await vi.advanceTimersByTimeAsync(0);
    const child = mocks.spawnedChildren[1]!;
    child.emitLine({ event: "started" });
    await next;
    const state = { ...mocks.currentState };
    if (late === "started") oldChild.emitLine({ event: "started" });
    if (late === "error") oldChild.emitLine({ event: "error", code: "late", message: "late startup error" });
    if (late === "exit") oldChild.emit("exit", 7, null);
    await vi.advanceTimersByTimeAsync(20_000);
    await old;
    expect(settledAtCancel).toBe("cancelled");
    expect(error?.message).toBe("cancelled");
    expect(child.killCalled).toBe(false);
    expect(mocks.currentState).toEqual(state);
    const cleanup = service.cancel();
    await vi.advanceTimersByTimeAsync(600);
    await cleanup;
  });

  test("stop before the started acknowledgement cannot enter finalization", async () => {
    const { getRecordingService, __setRecordingServiceForTests } = await import("../recording-service");
    __setRecordingServiceForTests(null);
    const service = getRecordingService();
    const starting = service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 });
    await vi.advanceTimersByTimeAsync(0);
    const stopped = service.stop().catch((error: Error) => error);
    mocks.spawnedChildren[0]!.emitLine({ event: "started" });
    await starting;
    expect(await Promise.race([stopped, Promise.resolve("pending")])).not.toBe("pending");
    await expect(stopped).resolves.toMatchObject({ message: "control_unavailable" });
    const cleanup = service.cancel();
    await vi.advanceTimersByTimeAsync(600);
    await cleanup;
  });

  test("buffered stopped acknowledgement after exit still completes exactly once", async () => {
    const { getRecordingService, __setRecordingServiceForTests } = await import("../recording-service");
    __setRecordingServiceForTests(null);
    const service = getRecordingService();
    const start = service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 });
    await vi.advanceTimersByTimeAsync(0);
    const child = mocks.spawnedChildren[0]!;
    child.emitLine({ event: "started" });
    await start;
    const stop = service.stop();
    child.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(0);
    child.emitLine({ event: "stopped", durationSec: 2, containerFormat: "mp4", hasSystemAudio: false, hasMicrophoneAudio: false, outputPath: "/tmp/original.mp4" });
    child.emit("close", 0, null);
    await stop;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.currentState.phase).toBe("ready");
  });
});

describe("RecordingService unavailable packaged recorder", () => {
  test.each([
    { platform: "darwin", expectedCommand: "native" },
    { platform: "win32", expectedCommand: "ffmpeg" }
  ])("marks a missing packaged $expectedCommand backend as non-retryable", async ({
    platform
  }) => {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    (process as { resourcesPath?: string }).resourcesPath =
      platform === "win32" ? "C:\\fake" : "/fake";
    mocks.binaryExists = false;
    mocks.isPackaged = true;
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();

    await expect(
      service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 })
    ).rejects.toThrow();

    expect(mocks.currentState).toMatchObject({
      phase: "failed",
      code: "recorder_unavailable",
      canRetry: false
    });
    await expect(
      Promise.resolve().then(() =>
        service.retryCapabilities(mocks.currentState.sessionId as string)
      )
    ).rejects.toThrow("stale_failure");
  });
});

describe("macOS recorder window exclusions", () => {
  test.each([8765, null])("zero-countdown start sends only the HUD and enabled frame (frame %s)", async (id) => {
    const ready = deferred<undefined>();
    frameIdle.mockReturnValueOnce(ready.promise);
    frameId.mockReturnValueOnce(id);
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();

    let outcome: Error | "ok" | null = null;
    const startPromise = service
      .start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 })
      .then(() => (outcome = "ok"))
      .catch((err: Error) => (outcome = err));
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.spawnedChildren).toHaveLength(0);
    ready.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    const child = mocks.spawnedChildren[0]!;
    const startCmd = JSON.parse(child.stdin.write.mock.calls[0]![0].trim());
    // Don't leak the in-flight start.
    const cancelDone = service.cancel();
    await vi.advanceTimersByTimeAsync(600);
    await cancelDone;
    await vi.advanceTimersByTimeAsync(16_000);
    await startPromise;
    expect(startCmd.excludeWindowIds).toEqual(id === null ? [1234] : [1234, id]);
    expect(startCmd).not.toHaveProperty("excludePids");
    expect(outcome).toBeInstanceOf(Error);
  });
});

describe("RecordingService.start microphoneDevice", () => {
  // The selector's microphone pick has to reach the recorder, which used
  // to open the system default no matter what the chip showed.
  async function startCommand(capabilities: typeof CAPS & {
    microphoneDevice?: { label: string };
  }): Promise<Record<string, unknown>> {
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();
    const startPromise = service
      .start({ subject: SUBJECT, capabilities, countdownSeconds: 0 })
      .catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    const child = mocks.spawnedChildren[0]!;
    const startCmd = JSON.parse(child.stdin.write.mock.calls[0]![0].trim()) as Record<string, unknown>;
    const cancelDone = service.cancel();
    await vi.advanceTimersByTimeAsync(600);
    await cancelDone;
    await vi.advanceTimersByTimeAsync(16_000);
    await startPromise;
    return startCmd;
  }

  test("a named input reaches the recorder by its label", async () => {
    const startCmd = await startCommand({
      ...CAPS,
      microphone: true,
      microphoneDevice: { label: "Granola Interface (USB)" }
    });
    expect(startCmd.microphone).toBe(true);
    expect(startCmd.microphoneDevice).toBe("Granola Interface (USB)");
  });

  test("no named input sends no name, so the recorder opens the default", async () => {
    const startCmd = await startCommand({ ...CAPS, microphone: true });
    expect("microphoneDevice" in startCmd).toBe(false);
  });

  test("a name with the microphone off is not sent", async () => {
    const startCmd = await startCommand({
      ...CAPS,
      microphone: false,
      microphoneDevice: { label: "Granola Interface (USB)" }
    });
    expect("microphoneDevice" in startCmd).toBe(false);
  });
});

describe("RecordingService.start showsCursor (cursor capture)", () => {
  test("captureCursor:false writes showsCursor:false to the recorder", async () => {
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();

    const startPromise = service
      .start({ subject: SUBJECT, capabilities: CAPS, captureCursor: false, countdownSeconds: 0 })
      .catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);

    const child = mocks.spawnedChildren[0]!;
    const startCmd = JSON.parse(child.stdin.write.mock.calls[0]![0].trim());
    expect(startCmd.showsCursor).toBe(false);

    const cancelDone = service.cancel();
    await vi.advanceTimersByTimeAsync(600);
    await cancelDone;
    await vi.advanceTimersByTimeAsync(16_000);
    await startPromise;
  });

  test("omitting captureCursor omits showsCursor (recorder defaults to true)", async () => {
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();

    const startPromise = service
      .start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 })
      .catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);

    const child = mocks.spawnedChildren[0]!;
    const startCmd = JSON.parse(child.stdin.write.mock.calls[0]![0].trim());
    // JSON.stringify drops `undefined`, so the key is absent and the
    // Swift side falls back to `cfg.showsCursor = req.showsCursor ?? true`.
    expect("showsCursor" in startCmd).toBe(false);

    const cancelDone = service.cancel();
    await vi.advanceTimersByTimeAsync(600);
    await cancelDone;
    await vi.advanceTimersByTimeAsync(16_000);
    await startPromise;
  });

  test("restart preserves the cursor choice across the cancel→start", async () => {
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();

    const first = service
      .start({ subject: SUBJECT, capabilities: CAPS, captureCursor: false, countdownSeconds: 3 })
      .catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.spawnedChildren).toHaveLength(1);

    const restartPromise = service.restart().catch(() => undefined);
    await vi.advanceTimersByTimeAsync(700);
    await vi.advanceTimersByTimeAsync(1100);

    expect(mocks.spawnedChildren).toHaveLength(2);
    const newStartCmd = JSON.parse(
      mocks.spawnedChildren[1]!.stdin.write.mock.calls[0]![0].trim()
    );
    expect(newStartCmd.showsCursor).toBe(false);

    const cancelDone = service.cancel();
    await vi.advanceTimersByTimeAsync(600);
    await cancelDone;
    await vi.advanceTimersByTimeAsync(1100);
    await first;
    await restartPromise;
  });
});

describe("RecordingService.start multi-monitor rect translation", () => {
  test("subject on secondary display gets translated to display-local before reaching recorder + HUD", async () => {
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();

    // Subject mimics what region-selector resolves for a window on
    // display 3 (bounds.x=1496, bounds.y=-473): rect is in GLOBAL
    // logical coords (selector translates window-local → global at
    // resolve time). Display-local equivalent is x=247, y=185.
    const globalSubject = {
      kind: "region" as const,
      rect: { x: 1496 + 247, y: -473 + 185, w: 800, h: 600 },
      displayId: 3
    };

    let outcome: Error | "ok" | null = null;
    const startPromise = service
      .start({ subject: globalSubject, capabilities: CAPS, countdownSeconds: 0 })
      .then(() => (outcome = "ok"))
      .catch((err: Error) => (outcome = err));
    await vi.advanceTimersByTimeAsync(0);

    // Inspect the JSON that landed on the recorder's stdin — the
    // Swift binary's ScreenCaptureKit `sourceRect` is relative to
    // the captured display, so we need DISPLAY-LOCAL coords here.
    const child = mocks.spawnedChildren[0]!;
    const startCmd = JSON.parse(child.stdin.write.mock.calls[0]![0].trim());
    expect(startCmd.rect).toEqual({ x: 247, y: 185, w: 800, h: 600 });

    // And the broadcast state carries the same display-local rect
    // for the HUD's `fillRect` (which then ADDS display.bounds back
    // to position the BrowserWindow in global coords). If the rect
    // here were still global, the HUD would be offset twice.
    const preflight = mocks.stateLogFull.find((s) => s.phase === "preflight") as
      | { rect?: { x: number; y: number } }
      | undefined;
    expect(preflight?.rect).toEqual({ x: 247, y: 185, w: 800, h: 600 });

    // Don't leak the in-flight start — fake timers + advance.
    const cancelDone = service.cancel();
    await vi.advanceTimersByTimeAsync(600);
    await cancelDone;
    await vi.advanceTimersByTimeAsync(16_000);
    await startPromise;
    expect(outcome).toBeInstanceOf(Error);
  });
});

describe("RecordingService.restart", () => {
  test("restart from idle (no active session) throws not_recording", async () => {
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();
    await expect(service.restart()).rejects.toThrow("not_recording");
  });

  test("restart during an active session cancels the old child and spawns a new one", async () => {
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();

    let firstOutcome: Error | "ok" | null = null;
    const first = service
      .start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 3 })
      .then(() => (firstOutcome = "ok"))
      .catch((err: Error) => (firstOutcome = err));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.spawnedChildren).toHaveLength(1);

    let restartOutcome: { sessionId: string } | Error | null = null;
    const restartPromise = service
      .restart()
      .then((res) => (restartOutcome = res))
      .catch((err: Error) => (restartOutcome = err));

    // Drive cancel's 500ms grace + restart's spawn microtask.
    await vi.advanceTimersByTimeAsync(700);
    // Drain the original countdown setTimeout so the first start
    // rejects with "cancelled" cleanly.
    await vi.advanceTimersByTimeAsync(1100);

    expect(mocks.spawnedChildren).toHaveLength(2);
    // The new spawn sent the same subject. Inspect the JSON.
    const newStartCmd = JSON.parse(
      mocks.spawnedChildren[1]!.stdin.write.mock.calls[0]![0].trim()
    );
    expect(newStartCmd.rect).toEqual({ x: 0, y: 0, w: 100, h: 100 });
    expect(newStartCmd.captureAtMs).toBeGreaterThan(Date.now());

    // Tidy: cancel the restarted session.
    const cancelDone = service.cancel();
    await vi.advanceTimersByTimeAsync(600);
    await cancelDone;
    await vi.advanceTimersByTimeAsync(1100);
    await first;
    await restartPromise;
    expect(firstOutcome).toBeInstanceOf(Error);
    // restartOutcome is either the new session payload OR a
    // cancelled error from our cleanup. Either way, the
    // assertion that the second spawn happened is the load-
    // bearing part.
    void restartOutcome;
  });
});

describe("RecordingService restart isolates retired recorder events", () => {
  test.each(["exit", "started", "error", "partial stdout"])(
    "ignores delayed %s from the cancelled recorder during the replacement countdown",
    async (event) => {
      const { __setRecordingServiceForTests, getRecordingService } = await import(
        "../recording-service"
      );
      __setRecordingServiceForTests(null);
      const service = getRecordingService();
      const firstStart = service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 });
      await vi.advanceTimersByTimeAsync(0);
      const oldChild = mocks.spawnedChildren[0]!;
      oldChild.emitLine({ event: "started", physicalRect: SUBJECT.rect });
      await firstStart;
      // Hold exit until AFTER restart has installed its new promise, as in
      // the installed-app log. A stop acknowledgement is not process exit.
      oldChild.kill = vi.fn(() => true);
      const outcome = vi.fn();
      const restarted = service.restart().then(outcome, outcome);
      oldChild.emitLine({ event: "stopped", durationSec: 2 });
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.spawnedChildren).toHaveLength(2);
      const replacement = mocks.spawnedChildren[1]!;
      if (event === "exit") oldChild.emit("exit", 0, null);
      if (event === "started") oldChild.emitLine({ event: "started" });
      if (event === "error") oldChild.emitLine({ event: "error", code: "late", message: "old session" });
      if (event === "partial stdout") oldChild.stdout.emit("data", '{"event":');
      await vi.advanceTimersByTimeAsync(3_000);
      expect(outcome).not.toHaveBeenCalled();
      expect(mocks.currentState).toMatchObject({ phase: "starting" });
      replacement.emitLine({ event: "started", physicalRect: SUBJECT.rect });
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome).toHaveBeenCalledWith({ sessionId: mocks.currentState.sessionId });
      await restarted;
      expect(mocks.currentState).toMatchObject({ phase: "recording" });
      expect(replacement.killCalled).toBe(false);
      // A retired process also cannot fail the now-active replacement.
      oldChild.emit("exit", 0, null);
      oldChild.emit("error", new Error("late process error"));
      oldChild.emitLine({ event: "error", code: "late", message: "old session" });
      expect(mocks.currentState).toMatchObject({ phase: "recording" });
      const cancelled = service.cancel();
      replacement.emitLine({ event: "stopped", durationSec: 1 });
      await cancelled;
    }
  );
});

describe("RecordingService.stop source-app metadata → capture row", () => {
  // The Library renders `record.source_app_name ?? "Unknown app"`,
  // so the recording-service has to populate those fields whenever
  // the subject knows them. The window-subject path resolves app
  // info from the window-list helper at selection time; region and
  // display subjects don't have a single source app so they
  // legitimately write null. These tests pin that contract — a
  // future refactor that drops the optional fields off
  // RecordingSubject (or stops reading them in stop()) will fail
  // here long before it ships to the Library.

  async function runFullCapture(
    subject: import("@pwrsnap/shared").RecordingSubject,
    liveTitle?: unknown,
    livePid = 700
  ): Promise<Record<string, unknown>> {
    const removedDirsBefore = mocks.removedRecordingDirs.length;
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();

    const startPromise = service.start({
      subject,
      capabilities: CAPS,
      countdownSeconds: 0
    });
    // Let the spawn + start command write land.
    await vi.advanceTimersByTimeAsync(0);
    const child = mocks.spawnedChildren.at(-1)!;
    // Ack "started" so the recorder transitions out of starting and
    // start() resolves cleanly.
    child.emitLine({
      event: "started",
      physicalRect: { x: 0, y: 0, w: 100, h: 100 }
    });
    await vi.advanceTimersByTimeAsync(0);
    const started = await startPromise;

    if (subject.kind === "window" && liveTitle !== undefined) {
      mocks.liveWindows.splice(0, mocks.liveWindows.length, {
        windowId: subject.windowId,
        pid: livePid,
        title: liveTitle
      });
      expect(
        service.attachTrustedWindowIdentity?.(started.sessionId, {
          windowId: subject.windowId,
          pid: 700
        })
      ).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
    }

    // Now stop and pump the "stopped" event so the post-stop
    // pipeline (adoptExistingFileAsSource → insertCapture)
    // runs to completion.
    const stopPromise = service.stop();
    await vi.advanceTimersByTimeAsync(0);
    child.emitLine({
      event: "stopped",
      durationSec: 2.5,
      containerFormat: "mp4",
      hasSystemAudio: false,
      hasMicrophoneAudio: false,
      requestedSystemAudio: false,
      requestedMicrophone: false,
      outputPath: "/fake/captures/src-1.mp4"
    });
    await vi.advanceTimersByTimeAsync(0);
    await stopPromise;
    expect(mocks.removedRecordingDirs.slice(removedDirsBefore)).toEqual([
      "/tmp/pwrsnap-recording-fake"
    ]);

    // Pull the row that landed on insertCapture. The mock at
    // the top of this file returns a fixed record; we want the
    // FIRST positional arg of the LAST call.
    const captures = await import("../../persistence/captures-repo");
    const calls = (captures.insertCapture as unknown as { mock: { calls: unknown[][] } }).mock
      .calls;
    expect(calls.length).toBeGreaterThanOrEqual(1);
    return calls.at(-1)![0] as Record<string, unknown>;
  }

  test("trusted live title observed after start lands on the capture row", async () => {
    const row = await runFullCapture(
      {
        kind: "window",
        windowId: 12345,
        rect: { x: 0, y: 0, w: 100, h: 100 },
        displayId: 1,
        appName: "Microsoft Edge",
        appBundleId: "com.microsoft.edgemac"
      },
      "設計レビュー — Edge 🚀"
    );
    expect(row.source_app_name).toBe("Microsoft Edge");
    expect(row.source_app_bundle_id).toBe("com.microsoft.edgemac");
    expect(row.source_window_title).toBe("設計レビュー — Edge 🚀");
  });

  test("normalizes controls and bounds a very long window title before insert", async () => {
    const row = await runFullCapture(
      {
        kind: "window",
        windowId: 12345,
        rect: { x: 0, y: 0, w: 100, h: 100 },
        displayId: 1
      },
      `\u0000  Quarterly\tPlan\n${"🚀".repeat(600)}  \u0007`
    );
    const persistedTitle = row.source_window_title;
    expect(typeof persistedTitle).toBe("string");
    expect(persistedTitle).toMatch(/^Quarterly Plan 🚀/u);
    expect(persistedTitle).not.toMatch(/[\p{White_Space}\p{Cc}]$/u);
    expect([...(persistedTitle as string)]).toHaveLength(512);
  });

  test("window subject with no app fields and a control-only live title writes null", async () => {
    const row = await runFullCapture(
      {
        kind: "window",
        windowId: 12345,
        rect: { x: 0, y: 0, w: 100, h: 100 },
        displayId: 1
      },
      "\u0000\t\n\u0007"
    );
    expect(row.source_app_name).toBeNull();
    expect(row.source_app_bundle_id).toBeNull();
    expect(row.source_window_title).toBeNull();
  });

  test("vanished or reused window identity persists null", async () => {
    const vanished = await runFullCapture({
      kind: "window",
      windowId: 12345,
      rect: { x: 0, y: 0, w: 100, h: 100 },
      displayId: 1
    });
    expect(vanished.source_window_title).toBeNull();

    const reused = await runFullCapture(
      {
        kind: "window",
        windowId: 12345,
        rect: { x: 0, y: 0, w: 100, h: 100 },
        displayId: 1
      },
      "Wrong process title",
      701
    );
    expect(reused.source_window_title).toBeNull();
  });

  test("malformed native title cannot fail stop after the durable file is ready", async () => {
    const row = await runFullCapture(
      {
        kind: "window",
        windowId: 12345,
        rect: { x: 0, y: 0, w: 100, h: 100 },
        displayId: 1
      },
      42
    );
    const sourceStore = await import("../../persistence/source-store");
    expect(sourceStore.adoptExistingFileAsSource).toHaveBeenCalled();
    expect(row.source_window_title).toBeNull();
  });

  test("region subject writes null app metadata (no single source app)", async () => {
    const row = await runFullCapture({
      kind: "region",
      rect: { x: 0, y: 0, w: 100, h: 100 },
      displayId: 1
    });
    expect(row.source_app_name).toBeNull();
    expect(row.source_app_bundle_id).toBeNull();
    expect(row.source_window_title).toBeNull();
  });
});

describe("RecordingService trusted window-title timing", () => {
  const windowSubject: import("@pwrsnap/shared").RecordingSubject = {
    kind: "window",
    windowId: 12345,
    rect: { x: 0, y: 0, w: 100, h: 100 },
    displayId: 1,
    appName: "Example",
    appBundleId: "com.example"
  };

  async function finishNativeStop(
    service: import("../recording-service").RecordingService,
    child: FakeChild
  ): Promise<Record<string, unknown>> {
    const stopPromise = service.stop();
    child.emitLine({
      event: "stopped",
      durationSec: 2.5,
      containerFormat: "mp4",
      hasSystemAudio: false,
      hasMicrophoneAudio: false,
      requestedSystemAudio: false,
      requestedMicrophone: false,
      outputPath: "/fake/captures/src-1.mp4"
    });
    await vi.advanceTimersByTimeAsync(0);
    await stopPromise;
    const captures = await import("../../persistence/captures-repo");
    const calls = (captures.insertCapture as unknown as { mock: { calls: unknown[][] } })
      .mock.calls;
    return calls.at(-1)![0] as Record<string, unknown>;
  }

  test("resolves the changed title only after the countdown and actual start", async () => {
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();
    mocks.liveWindows.push({ windowId: 12345, pid: 700, title: "Selector title" });

    const startPromise = service.start({
      subject: windowSubject,
      capabilities: CAPS,
      countdownSeconds: 3
    });
    await vi.advanceTimersByTimeAsync(1_000);
    mocks.liveWindows[0]!.title = "Changed during countdown — 東京 🚀";
    await vi.advanceTimersByTimeAsync(2_100);
    const child = mocks.spawnedChildren[0]!;
    child.emitLine({
      event: "started",
      physicalRect: { x: 0, y: 0, w: 100, h: 100 }
    });
    await vi.advanceTimersByTimeAsync(0);
    const started = await startPromise;
    expect(
      service.attachTrustedWindowIdentity?.(started.sessionId, {
        windowId: 12345,
        pid: 700
      })
    ).toBe(true);

    const row = await finishNativeStop(service, child);
    expect(row.source_window_title).toBe("Changed during countdown — 東京 🚀");
  });

  test("persists null when the selected window disappears during countdown", async () => {
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();
    mocks.liveWindows.push({ windowId: 12345, pid: 700, title: "Closing window" });

    const startPromise = service.start({
      subject: windowSubject,
      capabilities: CAPS,
      countdownSeconds: 3
    });
    await vi.advanceTimersByTimeAsync(1_000);
    mocks.liveWindows.length = 0;
    await vi.advanceTimersByTimeAsync(2_100);
    const child = mocks.spawnedChildren[0]!;
    child.emitLine({
      event: "started",
      physicalRect: { x: 0, y: 0, w: 100, h: 100 }
    });
    await vi.advanceTimersByTimeAsync(0);
    const started = await startPromise;
    expect(
      service.attachTrustedWindowIdentity?.(started.sessionId, {
        windowId: 12345,
        pid: 700
      })
    ).toBe(true);

    const row = await finishNativeStop(service, child);
    expect(row.source_window_title).toBeNull();
  });

  test("restart re-resolves the title for the new actual start", async () => {
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();
    mocks.liveWindows.push({ windowId: 12345, pid: 700, title: "First start" });

    const firstStartPromise = service.start({
      subject: windowSubject,
      capabilities: CAPS,
      countdownSeconds: 0
    });
    await vi.advanceTimersByTimeAsync(0);
    const firstChild = mocks.spawnedChildren[0]!;
    firstChild.emitLine({
      event: "started",
      physicalRect: { x: 0, y: 0, w: 100, h: 100 }
    });
    await vi.advanceTimersByTimeAsync(0);
    const firstStarted = await firstStartPromise;
    expect(
      service.attachTrustedWindowIdentity?.(firstStarted.sessionId, {
        windowId: 12345,
        pid: 700
      })
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(0);

    const restartPromise = service.restart();
    firstChild.emitLine({
      event: "stopped",
      durationSec: 0.5,
      containerFormat: "mp4",
      hasSystemAudio: false,
      hasMicrophoneAudio: false,
      requestedSystemAudio: false,
      requestedMicrophone: false,
      outputPath: "/tmp/discarded.mp4"
    });
    await vi.advanceTimersByTimeAsync(1_000);
    mocks.liveWindows[0]!.title = "Restarted title";
    await vi.advanceTimersByTimeAsync(2_100);
    const restartedChild = mocks.spawnedChildren[1]!;
    restartedChild.emitLine({
      event: "started",
      physicalRect: { x: 0, y: 0, w: 100, h: 100 }
    });
    await vi.advanceTimersByTimeAsync(0);
    await restartPromise;

    const row = await finishNativeStop(service, restartedChild);
    expect(row.source_window_title).toBe("Restarted title");
  });
});

describe.each(["darwin", "win32"])("window-title retries on %s", (platform) => {
  test.each(["start failure", "post-start failure", "reused window"])("%s refreshes trusted provenance", async (scenario) => {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    const { __setRecordingServiceForTests, getRecordingService } = await import("../recording-service");
    __setRecordingServiceForTests(null);
    const service = getRecordingService();
    const identity = { windowId: 12345, pid: 700 };
    const subject = { kind: "window" as const, windowId: 12345,
      displayId: 1, rect: { x: 0, y: 0, w: 100, h: 100 } };
    mocks.liveWindows.push({ ...identity, title: "Original title" });
    const acknowledge = async (): Promise<void> => {
      await vi.advanceTimersByTimeAsync(0);
      if (platform === "darwin") mocks.spawnedChildren.at(-1)!.emitLine({
        event: "started", physicalRect: { x: 0, y: 0, w: 100, h: 100 }
      });
      await vi.advanceTimersByTimeAsync(0);
    };
    if (scenario === "post-start failure") {
      const starting = service.start({ subject, capabilities: CAPS, countdownSeconds: 0 });
      await acknowledge();
      const started = await starting;
      expect(service.attachTrustedWindowIdentity?.(started.sessionId, identity)).toBe(true);
      mocks.spawnedChildren.at(-1)!.emit("error", new Error("recorder failed"));
    } else {
      mocks.nextSpawnError = new Error("start failed");
      await expect(service.start({ subject, capabilities: CAPS, countdownSeconds: 0 })).rejects.toThrow("start failed");
      expect(service.attachTrustedWindowIdentity?.(mocks.currentState.sessionId as string, identity)).toBe(true);
    }
    expect(mocks.currentState.phase).toBe("failed");
    mocks.liveWindows[0]!.title = "Refreshed title — 東京";
    if (scenario === "reused window") mocks.liveWindows[0]!.pid = 701;
    const retry = service.retry(mocks.currentState.sessionId as string);
    await acknowledge();
    await retry;
    const child = mocks.spawnedChildren.at(-1)!;
    const stopped = service.stop();
    if (platform === "darwin") child.emitLine({
      event: "stopped", durationSec: 2, containerFormat: "mp4",
      hasSystemAudio: false, hasMicrophoneAudio: false,
 requestedSystemAudio: false,
 requestedMicrophone: false,
      outputPath: "/fake/captures/src-1.mp4"
    });
    else child.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(0);
    await stopped;
    const { insertCapture } = await import("../../persistence/captures-repo");
    expect(vi.mocked(insertCapture).mock.calls.at(-1)![0].source_window_title)
      .toBe(scenario === "reused window" ? null : "Refreshed title — 東京");
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe("RecordingService.stop preparation ordering", () => {
  async function stopNative() {
    const { __setRecordingServiceForTests, getRecordingService } = await import("../recording-service");
    __setRecordingServiceForTests(null);
    const service = getRecordingService();
    const started = service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 });
    await vi.advanceTimersByTimeAsync(0);
    const child = mocks.spawnedChildren[0]!;
    child.emitLine({ event: "started", physicalRect: { x: 0, y: 0, w: 100, h: 100 } });
    await started;
    const stopped = service.stop();
    child.emitLine({
      event: "stopped", durationSec: 2.5, containerFormat: "mp4",
      hasSystemAudio: false, hasMicrophoneAudio: false,
      requestedSystemAudio: false, requestedMicrophone: false,
      outputPath: "/tmp/pwrsnap-recording-fake/native-session.mp4"
    });
    return { stopped };
  }

  test("prepares the screen while the camera finishes, outside the root queue, and publishes after both adoptions", async () => {
    const source = await import("../../persistence/source-store");
    const captures = await import("../../persistence/captures-repo");
    const events = await import("../../events");
    const gate = await import("../../capture/capture-storage-gate");
    const preparation = deferred<Awaited<ReturnType<typeof source.prepareExistingFileAsSource>>>();
    const camera = deferred<unknown>();
    const adoption = deferred<null>();
    const adopt = vi.fn(() => adoption.promise);
    mocks.finishCamera.mockReturnValueOnce(camera.promise);
    vi.mocked(source.prepareExistingFileAsSource).mockReturnValueOnce(preparation.promise);
    const { stopped } = await stopNative();
    await vi.advanceTimersByTimeAsync(0);
    expect(source.prepareExistingFileAsSource).toHaveBeenCalled();
    camera.resolve({ adopt });
    await vi.advanceTimersByTimeAsync(0);
    await expect(gate.runExclusiveCapturesRootOperation(async () => "screenshot")).resolves.toBe("screenshot");
    expect(source.adoptExistingFileAsSource).not.toHaveBeenCalled();
    preparation.resolve({ tempPath: "/tmp/pwrsnap-recording-fake/native-session.mp4", sha256: "deadbeef", byteSize: 1024 });
    await vi.advanceTimersByTimeAsync(0);
    expect(adopt).toHaveBeenCalledWith("/fake/captures/src-1.mp4", "src-1");
    expect(captures.insertCapture).not.toHaveBeenCalled();
    expect(events.broadcastCapturesChanged).not.toHaveBeenCalled();
    expect(mocks.removedRecordingDirs).toEqual([]);
    adoption.resolve(null);
    await expect(stopped).resolves.toEqual({ captureId: "cap-1" });
    expect(captures.insertCapture).toHaveBeenCalled();
    expect(events.broadcastCapturesChanged).toHaveBeenCalled();
  });

  test.each(["screen", "camera"] as const)("drains the other preparation before reporting a %s failure or cleaning up", async (failure) => {
    const source = await import("../../persistence/source-store");
    const captures = await import("../../persistence/captures-repo");
    const screen = deferred<Awaited<ReturnType<typeof source.prepareExistingFileAsSource>>>();
    const camera = deferred<unknown>();
    mocks.finishCamera.mockReturnValueOnce(camera.promise);
    vi.mocked(source.prepareExistingFileAsSource).mockReturnValueOnce(screen.promise);
    const { stopped } = await stopNative();
    let settled = false;
    const outcome = stopped.catch((cause: unknown) => cause).finally(() => { settled = true; });
    const error = new Error(`${failure} preparation failed`);
    if (failure === "screen") screen.reject(error);
    else camera.reject(error);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    expect(mocks.removedRecordingDirs).toEqual([]);
    if (failure === "screen") camera.resolve(null);
    else screen.resolve({ tempPath: "/tmp/take.mp4", sha256: "sha", byteSize: 1 });
    expect(await outcome).toBe(error);
    expect(source.adoptExistingFileAsSource).not.toHaveBeenCalled();
    expect(captures.insertCapture).not.toHaveBeenCalled();
    expect(mocks.removedRecordingDirs).toEqual([]);
  });
});

describe("RecordingService.stop recorder temp lifecycle", () => {
  test("preserves native recorder output and clears lifecycle state when adoption fails", async () => {
    const sourceStore = await import("../../persistence/source-store");
    vi.mocked(sourceStore.adoptExistingFileAsSource).mockRejectedValueOnce(
      new Error("native source adoption failed")
    );
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();

    const started = service.start({
      subject: SUBJECT,
      capabilities: CAPS,
      countdownSeconds: 0
    });
    await vi.advanceTimersByTimeAsync(0);
    const child = mocks.spawnedChildren[0]!;
    child.emitLine({
      event: "started",
      physicalRect: { x: 0, y: 0, w: 100, h: 100 }
    });
    await started;

    const recoveryPath = "/tmp/pwrsnap-recording-fake/native-session.mp4";
    const stopped = service.stop();
    child.emitLine({
      event: "stopped",
      durationSec: 2.5,
      containerFormat: "mp4",
      hasSystemAudio: false,
      hasMicrophoneAudio: false,
      requestedSystemAudio: false,
      requestedMicrophone: false,
      outputPath: recoveryPath
    });

    await expect(stopped).rejects.toThrow("native source adoption failed");
    expect(service.isActive()).toBe(false);
    expect(mocks.stateLogFull.at(-1)).toEqual({
      phase: "failed",
      sessionId: expect.any(String),
      code: "processing_failed",
      canRetry: false,
      displayId: 1
    });
    expect(mocks.removedRecordingDirs).toEqual([]);
    expect(mocks.warningLogs).toContainEqual({
      message: "recording adoption failed; recorder output preserved for recovery",
      fields: {
        outputPath: recoveryPath,
        tempDir: "/tmp/pwrsnap-recording-fake",
        message: "native source adoption failed"
      }
    });
  });

  test("clears native lifecycle without a recovery claim after adoption succeeds", async () => {
    const sourceStore = await import("../../persistence/source-store");
    vi.mocked(sourceStore.statSource).mockRejectedValueOnce(
      new Error("post-adoption stat failed")
    );
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();

    const started = service.start({
      subject: SUBJECT,
      capabilities: CAPS,
      countdownSeconds: 0
    });
    await vi.advanceTimersByTimeAsync(0);
    const child = mocks.spawnedChildren[0]!;
    child.emitLine({
      event: "started",
      physicalRect: { x: 0, y: 0, w: 100, h: 100 }
    });
    await started;

    const stopped = service.stop();
    child.emitLine({
      event: "stopped",
      durationSec: 2.5,
      containerFormat: "mp4",
      hasSystemAudio: false,
      hasMicrophoneAudio: false,
      requestedSystemAudio: false,
      requestedMicrophone: false,
      outputPath: "/tmp/pwrsnap-recording-fake/native-session.mp4"
    });

    await expect(stopped).rejects.toThrow("post-adoption stat failed");
    expect(service.isActive()).toBe(false);
    expect(mocks.stateLogFull.at(-1)).toEqual({
      phase: "failed",
      sessionId: expect.any(String),
      code: "processing_failed",
      canRetry: false,
      displayId: 1
    });
    expect(mocks.removedRecordingDirs).toEqual(["/tmp/pwrsnap-recording-fake"]);
    expect(mocks.warningLogs.map(({ message }) => message)).not.toContain(
      "recording adoption failed; recorder output preserved for recovery"
    );
  });
});

describe("RecordingService.start startedPromise timeout", () => {
  test("a microphone setup failure becomes an actionable durable failure", async () => {
    const { __setRecordingServiceForTests, getRecordingService } = await import("../recording-service");
    __setRecordingServiceForTests(null);
    const service = getRecordingService();
    const result = service.start({
      subject: SUBJECT,
      capabilities: { systemAudio: false, microphone: true },
      countdownSeconds: 0
    }).catch((cause: unknown) => cause);
    await vi.advanceTimersByTimeAsync(0);
    const child = mocks.spawnedChildren[0]!;
    child.emitLine({ event: "error", code: "microphone_unavailable", message: "private device details" });
    await result;
    expect(child.killCalled).toBe(true);
    expect(mocks.currentState).toMatchObject({ phase: "failed", code: "microphone_unavailable", canRetry: true });
    expect(JSON.stringify(mocks.stateLogFull)).not.toContain("private device details");
  });
  test("recorder that never acks `started` is killed after 15s and state goes to failed", async () => {
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();

    let outcome: Error | "ok" | null = null;
    const startPromise = service
      .start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 })
      .then(() => (outcome = "ok"))
      .catch((err: Error) => (outcome = err));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.spawnedChildren).toHaveLength(1);
    const child = mocks.spawnedChildren[0]!;

    // Recorder never emits `started`. Advance 15s past the timeout.
    await vi.advanceTimersByTimeAsync(15_500);
    await startPromise;

    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as unknown as Error).message).toBe("recorder_start_timeout");

    // We SIGTERM'd the wedged child.
    expect(child.killCalled).toBe(true);
    // State path includes a `failed` transition for the HUD/tray.
    expect(mocks.stateLog.map((s) => s.phase)).toContain("failed");
    expect(mocks.removedRecordingDirs).toEqual(["/tmp/pwrsnap-recording-fake"]);
  });

  test("native recorder exit after start becomes a durable safe failure", async () => {
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();

    const started = service.start({
      subject: SUBJECT,
      capabilities: CAPS,
      countdownSeconds: 0
    });
    await vi.advanceTimersByTimeAsync(0);
    const child = mocks.spawnedChildren[0]!;
    child.emitLine({ event: "started", physicalRect: SUBJECT.rect });
    await started;

    child.emit("exit", 7, null);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(service.isActive()).toBe(false);
    expect(mocks.currentState).toMatchObject({
      phase: "failed",
      code: "recorder_exited",
      canRetry: true,
      displayId: 1
    });
    expect(mocks.currentState).not.toHaveProperty("message");
  });
});

describe("Windows FFmpeg recorder", () => {
  function argAfter(args: string[], flag: string): string {
    const index = args.indexOf(flag);
    expect(index).toBeGreaterThanOrEqual(0);
    return args[index + 1]!;
  }

  async function loadWindowsService() {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    (process as { resourcesPath?: string }).resourcesPath = "C:\\fake";
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    return getRecordingService();
  }

  async function cancelAndExit(
    service: import("../recording-service").RecordingService,
    child: FakeChild
  ): Promise<void> {
    const cancelPromise = service.cancel();
    child.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(0);
    await cancelPromise;
  }

  test.each([
    { countdownSeconds: 1, delivery: "state observer" },
    { countdownSeconds: 1, delivery: "queued microtask" },
    { countdownSeconds: 0, delivery: "state observer" },
    { countdownSeconds: 0, delivery: "queued microtask" }
  ])("cancel at the Windows starting boundary with $countdownSeconds seconds via $delivery cannot spawn a retired attempt", async ({ countdownSeconds, delivery }) => {
    const service = await loadWindowsService();
    let cancelDone: Promise<void> | undefined;
    mocks.stateObserver = (next) => {
      if (next.phase !== "starting") return;
      mocks.stateObserver = null;
      if (delivery === "queued microtask") {
        queueMicrotask(() => { cancelDone = service.cancel(); });
      } else {
        cancelDone = service.cancel();
      }
    };
    const start = service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds })
      .catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(0);
    if (countdownSeconds > 0) {
      expect(mocks.currentState.phase).toBe("countdown");
      await vi.advanceTimersByTimeAsync(countdownSeconds * 1_000);
    }
    expect(cancelDone).toBeDefined();
    await cancelDone;
    expect(await start).toMatchObject({ message: "cancelled" });
    expect(mocks.currentState.phase).toBe("idle");
    expect(service.isActive()).toBe(false);
    // Count live children separately: spawning after cleanup's kill step can
    // leave the service idle with an untracked FFmpeg process still capturing.
    expect(mocks.spawnedChildren.filter(child => !child.killCalled)).toHaveLength(0);
    expect(mocks.spawnCalls).toHaveLength(0);
    expect(mocks.removedRecordingDirs).toEqual(["/tmp/pwrsnap-recording-fake"]);
    const phasesAfterCancel = mocks.stateLog.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(mocks.stateLog).toHaveLength(phasesAfterCancel);

    // The cancelled attempt must also leave admission available for a take.
    await service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 });
    expect(mocks.spawnedChildren).toHaveLength(1);
    expect(mocks.spawnedChildren[0]!.killCalled).toBe(false);
    await cancelAndExit(service, mocks.spawnedChildren[0]!);
  });

  test("restart keeps the selected camera and a later camera-off take stays off", async () => {
    const service = await loadWindowsService();
    const camera = { deviceId: "presenter-camera", label: "Presenter camera" };
    await service.start({ subject: SUBJECT, capabilities: { ...CAPS, camera }, countdownSeconds: 0 });
    expect(mocks.beginCamera).toHaveBeenLastCalledWith(camera);
    // Caller state can change after start; the take owns a snapshot.
    camera.deviceId = "different-camera";
    const restart = service.restart();
    mocks.spawnedChildren[0]!.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(3_100);
    await restart;

    expect(mocks.beginCamera).toHaveBeenCalledTimes(2);
    expect(mocks.beginCamera).toHaveBeenLastCalledWith({ deviceId: "presenter-camera", label: "Presenter camera" });
    expect(mocks.cancelCamera).toHaveBeenCalled();
    expect(mocks.spawnCalls[1]!.args).toContain("info");
    await cancelAndExit(service, mocks.spawnedChildren[1]!);

    await service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 });
    expect(mocks.beginCamera).toHaveBeenCalledTimes(2);
    await cancelAndExit(service, mocks.spawnedChildren[2]!);
  });

  test.each([
    { label: "explicit true", captureCursor: true, drawMouse: "1" },
    { label: "explicit false", captureCursor: false, drawMouse: "0" },
    { label: "omitted default", captureCursor: undefined, drawMouse: "1" }
  ])("wires $label to gdigrab and logs the effective choice", async ({
    captureCursor,
    drawMouse
  }) => {
    const service = await loadWindowsService();

    if (captureCursor === undefined) {
      await service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 });
    } else {
      await service.start({
        subject: SUBJECT,
        capabilities: CAPS,
        captureCursor,
        countdownSeconds: 0
      });
    }

    const call = mocks.spawnCalls[0]!;
    expect(argAfter(call.args, "-draw_mouse")).toBe(drawMouse);
    const startLog = mocks.infoLogs.find(
      ({ message }) => message === "starting Windows ffmpeg recorder"
    );
    expect(startLog?.context).toMatchObject({ captureCursor: drawMouse === "1" });
    expect(startLog?.context).not.toHaveProperty("args");
    expect(startLog?.context).not.toHaveProperty("subject");

    await cancelAndExit(service, mocks.spawnedChildren[0]!);
  });

  test.each([
    { label: "explicit cursor-on", captureCursor: true, drawMouse: "1" },
    { label: "explicit cursor-off", captureCursor: false, drawMouse: "0" },
    { label: "default cursor-on", captureCursor: undefined, drawMouse: "1" }
  ])("restart preserves the $label choice", async ({ captureCursor, drawMouse }) => {
    const service = await loadWindowsService();
    if (captureCursor === undefined) {
      await service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 });
    } else {
      await service.start({
        subject: SUBJECT,
        capabilities: CAPS,
        captureCursor,
        countdownSeconds: 0
      });
    }

    const firstChild = mocks.spawnedChildren[0]!;
    const restartPromise = service.restart();
    firstChild.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(3_100);
    await restartPromise;

    expect(mocks.spawnCalls).toHaveLength(2);
    expect(argAfter(mocks.spawnCalls[1]!.args, "-draw_mouse")).toBe(drawMouse);

    await cancelAndExit(service, mocks.spawnedChildren[1]!);
  });

  test("cancel clears cursor-off state before a new default session", async () => {
    const service = await loadWindowsService();
    await service.start({
      subject: SUBJECT,
      capabilities: CAPS,
      captureCursor: false,
      countdownSeconds: 0
    });
    await cancelAndExit(service, mocks.spawnedChildren[0]!);
    await expect(service.restart()).rejects.toThrow("not_recording");

    await service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 });

    expect(mocks.spawnCalls).toHaveLength(2);
    expect(argAfter(mocks.spawnCalls[1]!.args, "-draw_mouse")).toBe("1");

    await cancelAndExit(service, mocks.spawnedChildren[1]!);
  });

  test("cancel during countdown clears cursor state before FFmpeg spawns", async () => {
    const service = await loadWindowsService();
    let startOutcome: Error | "ok" | null = null;
    const firstStart = service
      .start({
        subject: SUBJECT,
        capabilities: CAPS,
        captureCursor: false,
        countdownSeconds: 3
      })
      .then(() => (startOutcome = "ok"))
      .catch((error: Error) => (startOutcome = error));
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.spawnCalls).toHaveLength(0);
    await service.cancel();
    await vi.advanceTimersByTimeAsync(1_100);
    await firstStart;

    expect(startOutcome).toBeInstanceOf(Error);
    expect((startOutcome as unknown as Error).message).toBe("cancelled");
    await expect(service.restart()).rejects.toThrow("not_recording");

    await service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 });
    expect(argAfter(mocks.spawnCalls[0]!.args, "-draw_mouse")).toBe("1");

    await cancelAndExit(service, mocks.spawnedChildren[0]!);
  });

  test("a synchronous spawn failure stays actionable and retry preserves cursor state", async () => {
    const service = await loadWindowsService();
    mocks.nextSpawnError = new Error("synthetic spawn failure");

    await expect(
      service.start({
        subject: SUBJECT,
        capabilities: CAPS,
        captureCursor: false,
        countdownSeconds: 0
      })
    ).rejects.toThrow("synthetic spawn failure");
    expect(service.isActive()).toBe(false);
    await expect(service.restart()).rejects.toThrow("not_recording");
    expect(mocks.currentState).toMatchObject({
      phase: "failed",
      code: "recorder_spawn_failed",
      canRetry: true,
      displayId: 1
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.currentState).toMatchObject({ phase: "failed" });

    mocks.nextSpawnError = new Error("C:\\private\\secret retry --token=hidden");
    await expect(service.retry(mocks.currentState.sessionId as string)).rejects.toThrow(
      "secret retry"
    );
    expect(mocks.currentState).toMatchObject({
      phase: "failed",
      code: "recorder_spawn_failed"
    });
    expect(mocks.currentState).not.toHaveProperty("message");

    await service.retry(mocks.currentState.sessionId as string);
    expect(argAfter(mocks.spawnCalls[2]!.args, "-draw_mouse")).toBe("0");

    await cancelAndExit(service, mocks.spawnedChildren[0]!);
  });

  test("an unexpected exit remains failed until the matching session is dismissed", async () => {
    const service = await loadWindowsService();
    await service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 });

    mocks.spawnedChildren[0]!.emit("exit", 9, null);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(service.isActive()).toBe(false);
    expect(mocks.currentState).toMatchObject({
      phase: "failed",
      code: "recorder_exited",
      canRetry: true,
      displayId: 1
    });
    expect(mocks.currentState).not.toHaveProperty("message");
    await expect(service.dismissFailure("stale-session")).rejects.toThrow("stale_failure");

    await service.dismissFailure(mocks.currentState.sessionId as string);
    expect(mocks.currentState).toEqual({ phase: "idle" });
  });

  test("an asynchronous spawn failure blocks a fresh start until session retry", async () => {
    const service = await loadWindowsService();
    await service.start({
      subject: SUBJECT,
      capabilities: CAPS,
      captureCursor: false,
      countdownSeconds: 0
    });

    mocks.spawnedChildren[0]!.emit("error", new Error("synthetic async spawn failure"));
    await vi.advanceTimersByTimeAsync(0);

    expect(service.isActive()).toBe(false);
    await expect(service.restart()).rejects.toThrow("not_recording");
    await expect(
      service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 })
    ).rejects.toThrow("failure_action_required");

    const failedSessionId = mocks.currentState.sessionId as string;
    const retryPromise = service.retry(failedSessionId);
    await expect(service.dismissFailure(failedSessionId)).rejects.toThrow("stale_failure");
    await retryPromise;
    expect(argAfter(mocks.spawnCalls[1]!.args, "-draw_mouse")).toBe("0");

    await cancelAndExit(service, mocks.spawnedChildren[1]!);
  });

  test("successful stop clears cursor state before a new default session", async () => {
    const service = await loadWindowsService();
    await service.start({
      subject: SUBJECT,
      capabilities: CAPS,
      captureCursor: false,
      countdownSeconds: 0
    });

    const firstChild = mocks.spawnedChildren[0]!;
    const stopPromise = service.stop();
    firstChild.emit("exit", 0, null);
    await stopPromise;
    await expect(service.restart()).rejects.toThrow("not_recording");

    await service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 });
    expect(argAfter(mocks.spawnCalls[1]!.args, "-draw_mouse")).toBe("1");

    await cancelAndExit(service, mocks.spawnedChildren[1]!);
  });

  test("spawns gdigrab and persists the stopped MP4", async () => {
    const service = await loadWindowsService();

    await service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 });

    expect(mocks.spawnCalls).toHaveLength(1);
    const call = mocks.spawnCalls[0]!;
    expect(call.command).toContain("PwrSnapFFmpeg.exe");
    expect(call.args).toContain("gdigrab");
    expect(call.args).toContain("-video_size");
    expect(call.args).toContain("200x200");
    expect(call.args).toContain("h264_mf");
    expect(mocks.stateLog.map((s) => s.phase)).toEqual([
      "preflight",
      "starting",
      "recording"
    ]);

    const child = mocks.spawnedChildren[0]!;
    const stopPromise = service.stop();
    expect(child.stdin.write).toHaveBeenCalledWith("q");
    child.emit("exit", 0, null);
    const stopped = await stopPromise;

    expect(stopped.captureId).toBe("cap-1");
    expect(mocks.stateLog.map((s) => s.phase)).toContain("processing");
    expect(mocks.stateLog.map((s) => s.phase)).toContain("ready");

    const captures = await import("../../persistence/captures-repo");
    const calls = (captures.insertCapture as unknown as { mock: { calls: unknown[][] } }).mock
      .calls;
    const row = calls.at(-1)![0] as Record<string, unknown>;
    expect(row.source_window_title).toBeNull();
    expect(mocks.removedRecordingDirs).toEqual(["/tmp/pwrsnap-recording-fake"]);
  });

  test("persists source_window_title for a window subject", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    (process as { resourcesPath?: string }).resourcesPath = "C:\\fake";
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();

    const started = await service.start({
      subject: {
        kind: "window",
        windowId: 133048,
        rect: { x: 0, y: 0, w: 100, h: 100 },
        displayId: 1,
        appName: "slack",
        appBundleId: "C:\\Program Files\\Slack\\slack.exe"
      },
      capabilities: CAPS,
      countdownSeconds: 0
    });
    mocks.liveWindows.push({
      windowId: 133048,
      pid: 900,
      title: "项目状态 — Café 🚀"
    });
    expect(
      service.attachTrustedWindowIdentity?.(started.sessionId, {
        windowId: 133048,
        pid: 900
      })
    ).toBe(true);

    const child = mocks.spawnedChildren[0]!;
    const stopPromise = service.stop();
    child.emit("exit", 0, null);
    await stopPromise;

    const captures = await import("../../persistence/captures-repo");
    const calls = (captures.insertCapture as unknown as { mock: { calls: unknown[][] } }).mock
      .calls;
    const row = calls.at(-1)![0] as Record<string, unknown>;
    expect(row.source_window_title).toBe("项目状态 — Café 🚀");
  });

  test("preserves the complete recorder output when source adoption fails", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    (process as { resourcesPath?: string }).resourcesPath = "C:\\fake";
    const sourceStore = await import("../../persistence/source-store");
    vi.mocked(sourceStore.adoptExistingFileAsSource).mockRejectedValueOnce(
      new Error("source adoption failed")
    );
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();

    await service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 });
    const child = mocks.spawnedChildren[0]!;
    const stopPromise = service.stop();
    child.emit("exit", 0, null);

    await expect(stopPromise).rejects.toThrow("source adoption failed");
    expect(service.isActive()).toBe(false);
    expect(mocks.stateLogFull.at(-1)).toEqual({
      phase: "failed",
      sessionId: expect.any(String),
      code: "processing_failed",
      canRetry: false,
      displayId: 1
    });
    expect(mocks.removedRecordingDirs).toEqual([]);
    const preservationLog = mocks.warningLogs.find(
      ({ message }) => message === "recording adoption failed; recorder output preserved for recovery"
    );
    expect(preservationLog?.fields?.tempDir).toBe("/tmp/pwrsnap-recording-fake");
    const recoveryOutputPath = preservationLog?.fields?.outputPath;
    expect(typeof recoveryOutputPath).toBe("string");
    expect(dirname(recoveryOutputPath as string)).toBe(
      join("/tmp", "pwrsnap-recording-fake")
    );
    expect(extname(recoveryOutputPath as string)).toBe(".mp4");
  });

  test("cleans lifecycle without a false recovery claim after durable Windows adoption", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    (process as { resourcesPath?: string }).resourcesPath = "C:\\fake";
    const sourceStore = await import("../../persistence/source-store");
    vi.mocked(sourceStore.statSource).mockRejectedValueOnce(
      new Error("post-adoption metadata failed")
    );
    const { __setRecordingServiceForTests, getRecordingService } = await import(
      "../recording-service"
    );
    __setRecordingServiceForTests(null);
    const service = getRecordingService();

    await service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 });
    const child = mocks.spawnedChildren[0]!;
    const stopPromise = service.stop();
    child.emit("exit", 0, null);

    await expect(stopPromise).rejects.toThrow("post-adoption metadata failed");
    expect(service.isActive()).toBe(false);
    expect(mocks.stateLogFull.at(-1)).toEqual({
      phase: "failed",
      sessionId: expect.any(String),
      code: "processing_failed",
      canRetry: false,
      displayId: 1
    });
    expect(mocks.removedRecordingDirs).toEqual(["/tmp/pwrsnap-recording-fake"]);
    expect(mocks.warningLogs.map(({ message }) => message)).not.toContain(
      "recording adoption failed; recorder output preserved for recovery"
    );
  });

  test("converts selected DIP rects to physical pixels before gdigrab", async () => {
    const service = await loadWindowsService();

    await service.start({
      subject: {
        kind: "region",
        rect: { x: 1496 + 20, y: -473 + 10, w: 100, h: 80 },
        displayId: 3
      },
      capabilities: CAPS,
      countdownSeconds: 0
    });

    const call = mocks.spawnCalls[0]!;
    expect(argAfter(call.args, "-offset_x")).toBe("1526");
    expect(argAfter(call.args, "-offset_y")).toBe("-458");
    expect(argAfter(call.args, "-video_size")).toBe("150x120");

    const cancelPromise = service.cancel();
    await vi.advanceTimersByTimeAsync(600);
    await cancelPromise;
  });

  test("does not persist when ffmpeg only exits after stop timeout kill", async () => {
    const service = await loadWindowsService();

    await service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0 });
    const child = mocks.spawnedChildren[0]!;

    let stopOutcome: Error | { captureId: string } | null = null;
    const stopPromise = service
      .stop()
      .then((result) => (stopOutcome = result))
      .catch((err: Error) => (stopOutcome = err));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(child.killCalled).toBe(true);
    child.emit("exit", null, "SIGTERM");
    await vi.advanceTimersByTimeAsync(0);
    await stopPromise;

    const observedStopOutcome: unknown = stopOutcome;
    expect(observedStopOutcome).toBeInstanceOf(Error);
    if (!(observedStopOutcome instanceof Error)) {
      throw new Error("expected stop to fail");
    }
    expect(observedStopOutcome.message).toContain("ffmpeg recorder exited unexpectedly");
    expect(mocks.stateLog.map((s) => s.phase)).toContain("failed");
    expect(mocks.stateLog.map((s) => s.phase)).not.toContain("processing");
    expect(mocks.stateLog.map((s) => s.phase)).not.toContain("ready");
    // A forced exit cannot prove the original is unusable; retain it.
    expect(mocks.removedRecordingDirs).toEqual([]);
  });
});

// A burst rides the take lifecycle, then hands its temp directory to a
// review session at Stop. Rules: the native start asks for stills at the
// display's pixel scale into the burst's own frames dir; progress shows up
// in the published state; on Stop the session takes the directory (the
// retiring attempt must not delete it) and the review opens; a hand-off
// that fails keeps the stills on disk for recovery.
describe("RecordingService burst on darwin", () => {
  async function loadService() {
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    const { __setRecordingServiceForTests, getRecordingService } = await import("../recording-service");
    __setRecordingServiceForTests(null);
    return getRecordingService();
  }

  async function burstTake(
    service: import("../recording-service").RecordingService,
    extra: { captureCursor?: boolean; burst?: import("@pwrsnap/shared").BurstOptions } = {}
  ) {
    const start = service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0, output: "burst", ...extra });
    void start.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    const child = mocks.spawnedChildren.at(-1)!;
    child.emitLine({ event: "started" });
    await start;
    return child;
  }

  const stoppedBurst = {
    event: "stopped",
    durationSec: 2,
    containerFormat: "burst",
    burst: {
      written: 3,
      dropped: 1,
      failed: 0,
      evicted: 0,
      frames: [{ index: 0, path: "/tmp/pwrsnap-burst-fake/frames/frame-000000.png", utcMs: 1, width: 200, height: 200 }]
    }
  };

  // The pointer is never painted into a burst's stills — moving it must not
  // read as a change. With the cursor on it is tracked beside them instead;
  // with it off there is no pointer at all. "Unset" means on, as for video.
  test.each([
    { label: "on", captureCursor: true as boolean | undefined, tracked: true },
    { label: "unset", captureCursor: undefined, tracked: true },
    { label: "off", captureCursor: false, tracked: false }
  ])("cursor $label: no pointer in the pixels; tracked beside them only when on", async ({ captureCursor, tracked }) => {
    const service = await loadService();
    const child = await burstTake(service, captureCursor === undefined ? {} : { captureCursor });
    const startCmd = JSON.parse(child.stdin.write.mock.calls[0]![0].trim()) as Record<string, unknown>;
    expect(startCmd.showsCursor).toBe(false);
    if (tracked) expect(startCmd.burstPointerDir).toBe(join("/tmp/pwrsnap-burst-fake", "pointer"));
    else expect("burstPointerDir" in startCmd).toBe(false);

    const sprites = [{ id: 0, path: "/tmp/pwrsnap-burst-fake/pointer/pointer-0.png" }];
    const stop = service.stop();
    child.emitLine({ ...stoppedBurst, burst: { ...stoppedBurst.burst, pointerSprites: sprites } });
    await vi.advanceTimersByTimeAsync(600);
    await stop;
    const input = mocks.openBurstSession.mock.calls.at(-1)![0];
    if (tracked) {
      expect(input).toMatchObject({ pointerDir: join("/tmp/pwrsnap-burst-fake", "pointer"), pointerSprites: sprites });
    } else {
      expect(input).not.toHaveProperty("pointerDir");
      expect(input).not.toHaveProperty("pointerSprites");
    }
  });

  test("stills at pixel scale, progress in state, and the directory handed to the review", async () => {
    const service = await loadService();
    const child = await burstTake(service);
    const startCmd = JSON.parse(child.stdin.write.mock.calls[0]![0].trim()) as Record<string, unknown>;
    expect(startCmd).toMatchObject({
      mode: "burst",
      excludeWindowIds: [1234, 8765],
      burstDir: join("/tmp/pwrsnap-burst-fake", "frames"),
      burstFps: 10,
      burstMaxFrames: 300,
      pixelScale: 2
    });
    expect(mocks.currentState).toMatchObject({ phase: "recording", output: "burst", burstFrames: 0 });
    child.emitLine({ event: "burstProgress", kept: 7, written: 9 });
    expect(mocks.currentState).toMatchObject({ phase: "recording", output: "burst", burstFrames: 7 });

    expect(mocks.stateLog.at(-1)?.update).toBe("burst-progress");
    const emitted = mocks.stateLog.length;
    child.emitLine({ event: "burstProgress", kept: 7, written: 10 });
    expect(mocks.stateLog).toHaveLength(emitted);

    const stop = service.stop();
    child.emitLine(stoppedBurst);
    await vi.advanceTimersByTimeAsync(600);
    expect(await stop).toEqual({ captureId: "", burstId: "burst-session-1" });
    expect(mocks.openBurstSession).toHaveBeenCalledWith(
      expect.objectContaining({
        rootDir: "/tmp/pwrsnap-burst-fake",
        framesDir: join("/tmp/pwrsnap-burst-fake", "frames"),
        frames: stoppedBurst.burst.frames,
        droppedFrames: 1,
        devicePixelRatio: 2
      })
    );
    expect(mocks.openBurstReviewWindow).toHaveBeenCalledWith("burst-session-1");
    // Ownership moved: the attempt's retirement left the stills alone.
    expect(mocks.removedRecordingDirs).not.toContain("/tmp/pwrsnap-burst-fake");
    expect(mocks.currentState.phase).toBe("idle");
    // Admission is free for the next take.
    expect(service.isActive()).toBe(false);
  });

  // Model test over every rate × limit, against what can happen first
  // (nothing, a Stop, a Cancel). Rules: the recorder is asked for exactly
  // the chosen rate; the running state names the rate and limit; a limited
  // take sends exactly one stop at its limit — not a millisecond before —
  // and opens the review like a hand Stop; a take the user already ended
  // never gets a second stop when its limit would have come.
  const stopWrites = (child: { stdin: { write: { mock: { calls: unknown[][] } } } }): number =>
    child.stdin.write.mock.calls.filter((call) => String(call[0]).includes('"type":"stop"')).length;
  const rateLimitCases = BURST_FPS_CHOICES.flatMap((fps) =>
    BURST_LIMIT_CHOICES.flatMap((limitSeconds) =>
      (["none", "stop", "cancel"] as const).map((first) => ({ fps, limitSeconds, first }))
    )
  );
  test.each(rateLimitCases)(
    "rate $fps/s, limit $limitSeconds s, user does $first first",
    async ({ fps, limitSeconds, first }) => {
      const service = await loadService();
      const child = await burstTake(service, { burst: { fps, limitSeconds } });
      const startCmd = JSON.parse(child.stdin.write.mock.calls[0]![0].trim()) as Record<string, unknown>;
      expect(startCmd).toMatchObject({ mode: "burst", burstFps: fps, burstMaxFrames: 300 });
      expect(mocks.currentState).toMatchObject({ phase: "recording", output: "burst", burst: { fps, limitSeconds } });

      if (first === "stop") {
        // One second in: before the shortest limit (3 s).
        await vi.advanceTimersByTimeAsync(1_000);
        const stop = service.stop();
        child.emitLine(stoppedBurst);
        await vi.advanceTimersByTimeAsync(600);
        await stop;
        expect(stopWrites(child)).toBe(1);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(stopWrites(child)).toBe(1);
        expect(mocks.openBurstReviewWindow).toHaveBeenCalledTimes(1);
        return;
      }
      if (first === "cancel") {
        await vi.advanceTimersByTimeAsync(1_000);
        const cancel = service.cancel();
        await vi.advanceTimersByTimeAsync(600);
        await cancel;
        const writesAfterCancel = stopWrites(child);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(stopWrites(child)).toBe(writesAfterCancel);
        expect(mocks.openBurstReviewWindow).not.toHaveBeenCalled();
        expect(mocks.currentState.phase).toBe("idle");
        return;
      }
      if (limitSeconds === 0) {
        // Until Stop: nothing ends the take on its own.
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(stopWrites(child)).toBe(0);
        expect(mocks.currentState.phase).toBe("recording");
        return;
      }
      await vi.advanceTimersByTimeAsync(limitSeconds * 1000 - 1);
      expect(stopWrites(child)).toBe(0);
      expect(mocks.currentState.phase).toBe("recording");
      await vi.advanceTimersByTimeAsync(1);
      expect(stopWrites(child)).toBe(1);
      child.emitLine(stoppedBurst);
      await vi.advanceTimersByTimeAsync(600);
      expect(mocks.openBurstReviewWindow).toHaveBeenCalledWith("burst-session-1");
      expect(mocks.openBurstSession).toHaveBeenCalledWith(expect.objectContaining({ fps }));
      expect(mocks.currentState.phase).toBe("idle");
      expect(service.isActive()).toBe(false);
      expect(stopWrites(child)).toBe(1);
    }
  );

  // Model test over sequences, not single actions: time passing, Stop,
  // Cancel, Restart, the recorder acknowledging a stop, and a fresh burst
  // once idle, interleaved freely. The real service runs; only the recorder
  // process is faked, and it answers "started" as soon as asked. Promises:
  //   P1  a take gets at most one stop command, ever;
  //   P2  a limited take gets its stop exactly when its OWN clock reaches
  //       the limit, unless the user stopped or cancelled it first — an
  //       earlier take's timer never stops a later take;
  //   P3  the review opens once per take whose stop the recorder
  //       acknowledged inside the 10 s stop deadline, never for a cancelled
  //       one, and never for one whose recorder stayed silent past it (that
  //       take fails instead);
  //   P4  once every take has ended and been acknowledged, nothing is active.
  type Op =
    | { kind: "advance"; ms: number }
    | { kind: "stop" }
    | { kind: "cancel" }
    | { kind: "restart" }
    | { kind: "ack" }
    | { kind: "startAgain" };
  const op: fc.Arbitrary<Op> = fc.oneof(
    { weight: 4, arbitrary: fc.record({ kind: fc.constant("advance" as const), ms: fc.integer({ min: 1, max: 140 }).map((n) => n * 50) }) },
    fc.constant<Op>({ kind: "stop" }),
    fc.constant<Op>({ kind: "cancel" }),
    fc.constant<Op>({ kind: "restart" }),
    { weight: 2, arbitrary: fc.constant<Op>({ kind: "ack" }) },
    fc.constant<Op>({ kind: "startAgain" })
  );
  type Take = {
    child: FakeChild | null;
    startedAt: number | null;
    end: null | "stopping" | "cancelled" | "done" | "failed";
    stopAt: number | null;
  };

  async function replayLifecycle(burst: { fps: 1 | 3 | 5 | 10; limitSeconds: 0 | 3 | 5 | 10 | 30 }, ops: readonly Op[]): Promise<void> {
    // Fresh state per run. A previous run's service can still hold timers
    // (a restart's countdown, a discard deadline); left armed they would fire
    // here and spawn a stray recorder into this run.
    vi.clearAllTimers();
    mocks.spawnedChildren.length = 0;
    mocks.currentState = { phase: "idle" };
    mocks.openBurstReviewWindow.mockClear();
    const service = await loadService();
    const stopWrites = (child: FakeChild): number =>
      child.stdin.write.mock.calls.filter((call) => String(call[0]).includes('"type":"stop"')).length;
    const startWritten = (child: FakeChild): boolean =>
      child.stdin.write.mock.calls.some((call) => String(call[0]).includes('"type":"start"'));
    const takes: Take[] = [];
    let reviews = 0;
    const current = (): Take | undefined => takes[takes.length - 1];
    const quiet = (p: Promise<unknown>): void => void p.catch(() => undefined);

    // The fake recorder: any child that asked to start is told it started.
    // A take's clock is the one the HUD shows — the published `startedAt` —
    // which for a restart begins after its countdown, not at the answer.
    const seenSessions = new Set<unknown>();
    const answerStarts = async (): Promise<void> => {
      const take = current();
      if (take === undefined || take.end !== null) return;
      const child = mocks.spawnedChildren.at(-1);
      if (take.child === null && child !== undefined && !takes.some((t) => t.child === child) && startWritten(child)) {
        take.child = child;
        child.emitLine({ event: "started" });
        await vi.advanceTimersByTimeAsync(0);
      }
      const state = mocks.currentState;
      if (take.startedAt === null && state.phase === "recording" && !seenSessions.has(state.sessionId)) {
        seenSessions.add(state.sessionId);
        take.startedAt = Date.parse(String(state.startedAt));
      }
    };
    const begin = async (): Promise<void> => {
      takes.push({ child: null, startedAt: null, end: null, stopAt: null });
      quiet(service.start({ subject: SUBJECT, capabilities: CAPS, countdownSeconds: 0, output: "burst", burst }));
      await vi.advanceTimersByTimeAsync(0);
      await answerStarts();
    };
    const recording = (t: Take | undefined): t is Take => t !== undefined && t.startedAt !== null && t.end === null;
    const stopping = (t: Take, at: number): void => {
      t.end = "stopping";
      t.stopAt = at;
    };
    /** The service's own stop deadline (stopRecorder). */
    const STOP_DEADLINE_MS = 10_000;
    const expireStops = (): void => {
      for (const x of takes) {
        if (x.end === "stopping" && x.stopAt !== null && Date.now() - x.stopAt >= STOP_DEADLINE_MS) x.end = "failed";
      }
    };
    const ack = async (x: Take): Promise<void> => {
      if (x.end !== "stopping" || x.child === null) return;
      x.child.emitLine({
        event: "stopped",
        durationSec: 1,
        containerFormat: "burst",
        burst: { written: 1, dropped: 0, failed: 0, evicted: 0, frames: [] }
      });
      await vi.advanceTimersByTimeAsync(0);
      x.end = "done";
      reviews += 1;
    };

    const check = (): void => {
      for (const t of takes) {
        if (t.child === null) continue;
        // P1
        expect(stopWrites(t.child)).toBeLessThanOrEqual(1);
        // P2: the limit's stop lands exactly at the take's own deadline.
        const deadline = burst.limitSeconds > 0 && t.startedAt !== null ? t.startedAt + burst.limitSeconds * 1000 : null;
        const expected = t.end !== null || (deadline !== null && Date.now() >= deadline) ? 1 : 0;
        expect(stopWrites(t.child)).toBe(expected);
      }
      // P3
      expect(mocks.openBurstReviewWindow).toHaveBeenCalledTimes(reviews);
    };

    /** Time passes in 50 ms steps, so the model sees every take go live and
     *  every limit land at the step it happens. */
    const advanceBy = async (ms: number): Promise<void> => {
      for (let elapsed = 0; elapsed < ms; elapsed += 50) {
        await vi.advanceTimersByTimeAsync(50);
        await answerStarts();
        const now = current();
        if (recording(now) && burst.limitSeconds > 0 && Date.now() >= now.startedAt! + burst.limitSeconds * 1000) {
          stopping(now, now.startedAt! + burst.limitSeconds * 1000);
        }
        expireStops();
        check();
      }
    };

    await begin();
    for (const o of ops) {
      const t = current();
      switch (o.kind) {
        case "advance":
          await advanceBy(o.ms);
          break;
        case "stop":
          quiet(service.stop());
          await vi.advanceTimersByTimeAsync(0);
          if (recording(t)) stopping(t, Date.now());
          break;
        case "cancel": {
          // Admission is the service's (it may cancel a take still counting
          // down); the model follows what it accepted and checks the result.
          const active = service.isActive();
          let refused = false;
          service.cancel().catch(() => {
            refused = true;
          });
          await vi.advanceTimersByTimeAsync(0);
          if (active && !refused && t !== undefined && t.end === null) t.end = "cancelled";
          break;
        }
        case "restart": {
          let refused = false;
          service.restart().catch(() => {
            refused = true;
          });
          await vi.advanceTimersByTimeAsync(0);
          if (refused || t === undefined || t.end !== null) break;
          // Accepted: this take is cancelled, and a new one starts once it is
          // gone and its 3 s countdown has run (answered by later advances).
          t.end = "cancelled";
          takes.push({ child: null, startedAt: null, end: null, stopAt: null });
          break;
        }
        case "ack":
          if (t !== undefined) await ack(t);
          break;
        case "startAgain":
          if (
            !service.isActive() &&
            mocks.currentState.phase === "idle" &&
            takes.every((x) => x.end === "done" || x.end === "cancelled")
          ) {
            await vi.advanceTimersByTimeAsync(600);
            await begin();
          }
          break;
      }
      check();
    }
    // P4: settle every take, then nothing is active. Acknowledge first: a
    // pending stop left past its deadline is a failure, not a review.
    for (const x of takes) await ack(x);
    await advanceBy(5_000);
    for (const x of takes) {
      if (x.end === null && x.startedAt !== null) {
        quiet(service.stop());
        await vi.advanceTimersByTimeAsync(0);
        stopping(x, Date.now());
      }
      await ack(x);
    }
    await vi.advanceTimersByTimeAsync(1_000);
    check();
    expect(service.isActive()).toBe(false);
  }

  test("interleaved time, Stop, Cancel, Restart and acks keep one stop per take, on its own clock", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({ fps: fc.constantFrom(...BURST_FPS_CHOICES), limitSeconds: fc.constantFrom(...BURST_LIMIT_CHOICES) }),
        fc.array(op, { maxLength: 16 }),
        replayLifecycle
      ),
      { numRuns: 150 }
    );
  }, 30_000);

  // Shrunk from the model: a Cancel pressed while a Restart was still
  // discarding the old take joined that discard and reported success, and
  // the restart then started a fresh take the user had just cancelled.
  test("Cancel during a Restart leaves no take running", async () => {
    await replayLifecycle({ fps: 1, limitSeconds: 0 }, [{ kind: "restart" }, { kind: "cancel" }]);
  });

  test("a take with no rate or limit runs as bursts always have: 10/s until Stop", async () => {
    const service = await loadService();
    const child = await burstTake(service);
    const startCmd = JSON.parse(child.stdin.write.mock.calls[0]![0].trim()) as Record<string, unknown>;
    expect(startCmd.burstFps).toBe(10);
    expect(mocks.currentState).toMatchObject({ burst: { fps: 10, limitSeconds: 0 } });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(stopWrites(child)).toBe(0);
  });

  test("a hand-off that fails keeps the stills for recovery", async () => {
    mocks.openBurstSession.mockImplementationOnce(() => {
      throw new Error("burst root is not a burst temp directory");
    });
    const service = await loadService();
    const child = await burstTake(service);
    const stop = service.stop();
    void stop.catch(() => undefined);
    child.emitLine(stoppedBurst);
    await vi.advanceTimersByTimeAsync(600);
    await expect(stop).rejects.toThrow("burst root");
    expect(mocks.openBurstReviewWindow).not.toHaveBeenCalled();
    expect(mocks.removedRecordingDirs).not.toContain("/tmp/pwrsnap-burst-fake");
    expect(mocks.currentState.phase).toBe("failed");
  });

  test("a review window that cannot open discards the session instead of stranding it", async () => {
    mocks.openBurstReviewWindow.mockImplementationOnce(() => {
      throw new Error("no display");
    });
    const service = await loadService();
    const child = await burstTake(service);
    const stop = service.stop();
    void stop.catch(() => undefined);
    child.emitLine(stoppedBurst);
    await vi.advanceTimersByTimeAsync(600);
    await expect(stop).rejects.toThrow("no display");
    expect(mocks.discardBurst).toHaveBeenCalledWith("burst-session-1");
    // The take itself had already ended cleanly.
    expect(mocks.currentState.phase).toBe("idle");
    expect(service.isActive()).toBe(false);
  });
});

