// Unit coverage for the `recording:*` and `permissions:*` IPC-envelope
// sanity surface — formerly five tests in
// `apps/desktop/e2e/recording-flow.spec.ts` ("recording flow — command
// bus" describe block).
//
// The original E2E suite was the most repeatable victim of the Linux
// xvfb launch-budget flake class: a 30s test timeout in
// `launchPwrSnap()` plus a 30s worker teardown, both of which produced
// the "1 flaky, 1 error not part of any test" CI exit-1 pattern. Each
// test here finishes in ~10ms; the bus call itself is the entire
// surface, no DOM, no window state observation.
//
// What's covered:
//   • recording:state idle on a fresh launch (default RecordingState)
//   • recording:cancel always succeeds (unconditional reset contract)
//   • recording:restart from idle returns validation/not_recording
//   • permissions:readiness shape (status strings + explicit evidence + fingerprint)
//   • permission actions reject unknown permission names
//
// Strategy mirrors editor-handlers.test.ts: vi.mock electron's
// systemPreferences + the recording service so we don't touch macOS TCC
// or spawn the Swift recorder binary.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { PwrSnapError, Result } from "@pwrsnap/shared";

// Full RecordingService surface — only `cancel` and `restart` are
// exercised by the 5 tests in this file. `start`, `stop`, `isActive`
// are intentionally unimplemented `vi.fn()` stubs: present so the mock
// satisfies the interface shape, but a test that accidentally invoked
// them would surface as a clean assertion failure rather than a
// TypeError. Add a real implementation only when a new test exercises
// the verb.
const mocks = vi.hoisted(() => ({
  cancel: vi.fn(async () => undefined),
  restart: vi.fn(async () => {
    throw new Error("not_recording");
  }),
  start: vi.fn(),
  muteAudio: vi.fn(async () => undefined),
  askForMediaAccess: vi.fn(async () => true),
  stop: vi.fn(),
  retryCapabilities: vi.fn(() => ({ microphone: false, systemAudio: false })),
  retry: vi.fn(async () => ({ sessionId: "retry-session" })),
  dismissFailure: vi.fn(async () => undefined),
  isActive: vi.fn(() => false),
  guardScreenCapture: vi.fn<() => Promise<Result<never, PwrSnapError> | null>>(
    async () => null
  ),
  ensureCapturesDirReady: vi.fn<() => Promise<Result<never, PwrSnapError> | null>>(
    async () => null
  ),
  mediaAccess: {
    screen: "granted",
    microphone: "granted"
  } as Record<string, string>,
  capture: null as unknown,
  // The saved MP4 audio preference an export with no `audio` resolves.
  readRecordingSettings: vi.fn(async (): Promise<Record<string, unknown>> => ({
    mp4IncludeMicrophone: true,
    mp4IncludeSystemAudio: true
  })),
  exportVideoRange: vi.fn(async (_input: unknown) => ({
    path: "/cache/export.mp4",
    byteSize: 10,
    durationSec: 4,
    widthPx: 720,
    heightPx: 404,
    fromCache: false
  }))
}));

vi.mock("electron", (): Partial<typeof import("electron")> => ({
  // `recording-permissions.ts` calls systemPreferences.getMediaAccessStatus
  // on darwin only; on Linux the helpers short-circuit to "granted".
  // We default the test runtime to Linux behavior so the readiness shape
  // is deterministic regardless of the host. Tests that need to assert
  // a specific status can override process.platform locally.
  systemPreferences: {
    getMediaAccessStatus: (permission: string) => mocks.mediaAccess[permission] ?? "granted",
    askForMediaAccess: mocks.askForMediaAccess
  } as unknown as typeof import("electron").systemPreferences,
  shell: {
    openExternal: async () => undefined
  } as unknown as typeof import("electron").shell,
  BrowserWindow: {
    getAllWindows: () => []
  } as unknown as typeof import("electron").BrowserWindow
}));

// Stub the persistence layer + video repo + export coordinator so
// `video:*` registrations don't pull in better-sqlite3 / ffmpeg. We
// never exercise those verbs in this file, but bus.register runs at
// import time and the module-load chain has to resolve.
vi.mock("../../persistence/captures-repo", () => ({
  getCaptureById: () => mocks.capture
}));

vi.mock("../../persistence/video-repo", () => ({
  getVideoMetadata: () => null,
  normalizeRange: (range: unknown) => range,
  setDefaultRange: () => undefined
}));

vi.mock("../../recording/recording-exporter", () => ({
  exportVideoRange: mocks.exportVideoRange
}));

vi.mock("../../settings/desktop-settings-store", () => ({
  getDesktopSettingsStore: () => ({ readDomain: mocks.readRecordingSettings })
}));

// Stub the recording service factory before recording-handlers imports
// it. We do NOT use `__setRecordingServiceForTests` because the
// production path (`getRecordingService()`) spawns a NativeRecorderService
// on first call, which on a non-macOS test box still resolves a
// `null` binary and is safe, but on macOS would try to spawn the real
// recorder. Mocking the module keeps the test platform-agnostic.
vi.mock("../../recording/recording-service", () => ({
  getRecordingService: () => mocks
}));

vi.mock("../../capture/screen-permission-gate", () => ({
  guardScreenCapture: () => mocks.guardScreenCapture(),
  markScreenCapturePrompted: vi.fn(async () => undefined),
  readScreenCapturePrompted: vi.fn(async () => false)
}));

vi.mock("../../capture/capture-storage-gate", () => ({
  ensureCapturesDirReady: () => mocks.ensureCapturesDirReady()
}));

const { bus } = await import("../../command-bus");
const { registerRecordingHandlers } = await import("../recording-handlers");
const { setRecordingState } = await import("../../recording/recording-state");
const originalPlatform = process.platform;

registerRecordingHandlers();

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  setRecordingState({ phase: "idle" });
  mocks.cancel.mockClear();
  mocks.restart.mockClear();
  mocks.start.mockClear();
  mocks.muteAudio.mockClear();
  mocks.stop.mockReset();
  mocks.stop.mockResolvedValue({ captureId: "cap-1" });
  mocks.askForMediaAccess.mockReset();
  mocks.askForMediaAccess.mockResolvedValue(true);
  mocks.retryCapabilities.mockReset();
  mocks.retryCapabilities.mockReturnValue({ microphone: false, systemAudio: false });
  mocks.retry.mockClear();
  mocks.dismissFailure.mockClear();
  mocks.guardScreenCapture.mockReset();
  mocks.guardScreenCapture.mockResolvedValue(null);
  mocks.ensureCapturesDirReady.mockReset();
  mocks.ensureCapturesDirReady.mockResolvedValue(null);
  mocks.mediaAccess.screen = "granted";
  mocks.mediaAccess.microphone = "granted";
  mocks.capture = null;
  mocks.exportVideoRange.mockClear();
});

afterEach(() => {
  Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
});

describe("recording microphone preflight", () => {
  const request = {
    subject: { kind: "display" as const, displayId: 1 },
    capabilities: { microphone: true, systemAudio: false },
    countdownSeconds: 0
  };

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    mocks.start.mockResolvedValue({ sessionId: "mic-session" });
  });

  test("waits for first-use consent, then records with the selected microphone", async () => {
    mocks.mediaAccess.microphone = "not-determined";
    let grant!: (value: boolean) => void;
    mocks.askForMediaAccess.mockImplementationOnce(() => new Promise((resolve) => { grant = resolve; }));
    const pending = bus.dispatch("recording:start", request, { principal: "ipc" });
    await vi.waitFor(() => expect(mocks.askForMediaAccess).toHaveBeenCalledWith("microphone"));
    expect(mocks.start).not.toHaveBeenCalled();
    grant(true);
    expect(await pending).toEqual({ ok: true, value: { sessionId: "mic-session" } });
    expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ capabilities: request.capabilities }));
  });

  test("does not start a silent recording when consent is declined", async () => {
    mocks.mediaAccess.microphone = "not-determined";
    mocks.askForMediaAccess.mockImplementationOnce(async () => {
      mocks.mediaAccess.microphone = "denied";
      return false;
    });
    expect(await bus.dispatch("recording:start", request, { principal: "ipc" })).toMatchObject({
      ok: false, error: { kind: "permission", code: "microphone_not_granted" }
    });
    expect(mocks.start).not.toHaveBeenCalled();
  });

  test.each(["denied", "restricted"])("does not re-prompt a %s microphone", async (status) => {
    mocks.mediaAccess.microphone = status;
    expect(await bus.dispatch("recording:start", request, { principal: "ipc" })).toMatchObject({
      ok: false, error: { code: "microphone_not_granted" }
    });
    expect(mocks.askForMediaAccess).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
  });

  test("returns an actionable error when the OS prompt fails", async () => {
    mocks.mediaAccess.microphone = "not-determined";
    mocks.askForMediaAccess.mockRejectedValueOnce(new Error("TCC unavailable"));
    expect(await bus.dispatch("recording:start", request, { principal: "ipc" })).toMatchObject({
      ok: false, error: { kind: "permission", code: "microphone_request_failed" }
    });
    expect(mocks.start).not.toHaveBeenCalled();
  });

  test.each([true, false])("does not prompt when already granted (microphone=%s)", async (microphone) => {
    expect(await bus.dispatch("recording:start", {
      ...request, capabilities: { microphone, systemAudio: false }
    }, { principal: "ipc" })).toMatchObject({ ok: true });
    expect(mocks.askForMediaAccess).not.toHaveBeenCalled();
  });

  test("a named microphone rides through to the recorder", async () => {
    const capabilities = {
      microphone: true,
      systemAudio: false,
      microphoneDevice: { label: "Granola Interface (USB)" }
    };
    expect(await bus.dispatch("recording:start", { ...request, capabilities }, { principal: "ipc" })).toMatchObject({
      ok: true
    });
    expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ capabilities }));
  });

  // A name with the microphone off, or a malformed one, means the caller
  // meant something this request cannot say. Refuse rather than guess.
  test.each([
    [{ microphone: false, systemAudio: false, microphoneDevice: { label: "Granola Interface" } }],
    [{ microphone: true, systemAudio: false, microphoneDevice: { label: "" } }],
    [{ microphone: true, systemAudio: false, microphoneDevice: "Granola Interface" }],
    [{ microphone: true, systemAudio: false, microphoneDevice: { label: "Granola", deviceId: "x" } }]
  ])("refuses a microphone name it cannot honour: %j", async (capabilities) => {
    expect(
      await bus.dispatch(
        "recording:start",
        { ...request, capabilities } as unknown as typeof request,
        { principal: "ipc" }
      )
    ).toMatchObject({ ok: false });
    expect(mocks.start).not.toHaveBeenCalled();
  });

  test("does not ask for unselected microphone access", async () => {
    mocks.mediaAccess.microphone = "not-determined";
    expect(await bus.dispatch("recording:start", {
      ...request, capabilities: { microphone: false, systemAudio: true }
    }, { principal: "ipc" })).toMatchObject({ ok: true });
    expect(mocks.askForMediaAccess).not.toHaveBeenCalled();
  });

  test("retry shares the first-use permission flow", async () => {
    mocks.mediaAccess.microphone = "not-determined";
    mocks.retryCapabilities.mockReturnValueOnce(request.capabilities);
    expect(await bus.dispatch("recording:retry", { sessionId: "failed-session" }, { principal: "ipc" })).toMatchObject({ ok: true });
    expect(mocks.askForMediaAccess).toHaveBeenCalledOnce();
    expect(mocks.retry).toHaveBeenCalledWith("failed-session");
  });

  // A guard decides; it does not act. The preflight used to
  // `void bus.dispatch("settings:open", ...)` for every microphone status
  // that was not `not-determined` — `denied`, `restricted`, `unavailable`
  // AND `unknown` — so a hotkey-driven recording threw a PwrSnap window
  // the user had not asked for on top of an error that sends them to
  // *macOS* System Settings instead, and re-threw it on every Retry. For
  // `restricted` and `unavailable` that page has nothing actionable on
  // it at all. The interactive caller (record-from-selection.ts) already
  // offers the same window as a dialog BUTTON, which is where the choice
  // belongs.
  test.each(["denied", "restricted", "unavailable", "unknown"])(
    "opens no window of its own for a %s microphone",
    async (status) => {
      mocks.mediaAccess.microphone = status;
      const opened = vi.fn(async () => ({ ok: true as const, value: undefined }));
      bus.register("settings:open", opened);
      try {
        expect(await bus.dispatch("recording:start", request, { principal: "ipc" })).toMatchObject({
          ok: false, error: { kind: "permission", code: "microphone_not_granted" }
        });
        // And again on the retry the failure card offers, which shares
        // this guard.
        mocks.retryCapabilities.mockReturnValueOnce(request.capabilities);
        expect(
          await bus.dispatch("recording:retry", { sessionId: "failed-session" }, { principal: "ipc" })
        ).toMatchObject({ ok: false, error: { code: "microphone_not_granted" } });
        expect(opened).not.toHaveBeenCalled();
      } finally {
        bus.unregister("settings:open");
      }
    }
  );

  test.each(["win32", "linux"])("rejects unsupported audio on %s instead of silently discarding it", async (platform) => {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    expect(await bus.dispatch("recording:start", request, { principal: "ipc" })).toMatchObject({
      ok: false, error: { code: "recording_audio_unsupported" }
    });
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.askForMediaAccess).not.toHaveBeenCalled();
  });
});

describe("recording:start with output burst", () => {
  const rect = { x: 10, y: 20, w: 400, h: 300 };
  const burst = {
    subject: { kind: "region" as const, rect, displayId: 1 },
    capabilities: { microphone: false, systemAudio: false },
    captureCursor: true,
    output: "burst" as const
  };

  // Rule: a burst is silent stills of one rectangle. ANY sound, camera,
  // named microphone or whole-display subject means the caller wanted
  // something else, and the request is refused whole — never started with
  // half of it dropped. Checked over every combination of the five
  // forbidden ingredients, each on its own and together.
  test("refuses every burst that asks for sound, a camera or a display", async () => {
    const { default: fc } = await import("fast-check");
    const { validateRecordingStartRequest } = await import("../recording-handlers");
    fc.assert(
      fc.property(
        fc.record({
          microphone: fc.boolean(),
          systemAudio: fc.boolean(),
          camera: fc.boolean(),
          device: fc.boolean(),
          display: fc.boolean()
        }),
        (pick) => {
          // A named microphone is only well-formed with the microphone on.
          const device = pick.device && pick.microphone;
          const capabilities = {
            microphone: pick.microphone,
            systemAudio: pick.systemAudio,
            ...(pick.camera ? { camera: { deviceId: "cam-1" } } : {}),
            ...(device ? { microphoneDevice: { label: "Desk Mic" } } : {})
          };
          const subject = pick.display ? { kind: "display" as const, displayId: 1 } : burst.subject;
          const { output: _output, ...asVideo } = { ...burst, subject, capabilities };
          // Oracle: the same request as a video is well-formed, so any
          // refusal below is the burst rule and nothing else.
          expect(validateRecordingStartRequest(asVideo).ok).toBe(true);
          const result = validateRecordingStartRequest({ ...burst, subject, capabilities });
          const forbidden = pick.microphone || pick.systemAudio || pick.camera || device || pick.display;
          expect(result.ok).toBe(!forbidden);
        }
      ),
      { numRuns: 64 }
    );
  });

  test("an unknown output is refused", async () => {
    const { validateRecordingStartRequest } = await import("../recording-handlers");
    expect(validateRecordingStartRequest({ ...burst, output: "gif" }).ok).toBe(false);
  });

  // Rule: a rate and limit are accepted only on a burst, only as listed
  // choices, and only as the pair. Oracle: membership in the shared lists.
  test("a burst rate and limit are listed choices, on a burst only", async () => {
    const { default: fc } = await import("fast-check");
    const { BURST_FPS_CHOICES, BURST_LIMIT_CHOICES } = await import("@pwrsnap/shared");
    const { validateRecordingStartRequest } = await import("../recording-handlers");
    fc.assert(
      fc.property(
        fc.oneof(fc.constantFrom<unknown>(...BURST_FPS_CHOICES), fc.integer({ min: -5, max: 60 }), fc.double(), fc.string()),
        fc.oneof(fc.constantFrom<unknown>(...BURST_LIMIT_CHOICES), fc.integer({ min: -5, max: 120 }), fc.string()),
        fc.boolean(),
        fc.boolean(),
        (fps, limitSeconds, asVideo, extraKey) => {
          const options = { fps, limitSeconds, ...(extraKey ? { loop: true } : {}) };
          const base = asVideo ? (({ output: _o, ...rest }) => rest)(burst) : burst;
          const listed =
            (BURST_FPS_CHOICES as readonly unknown[]).includes(fps) &&
            (BURST_LIMIT_CHOICES as readonly unknown[]).includes(limitSeconds);
          expect(validateRecordingStartRequest({ ...base, burst: options }).ok).toBe(listed && !asVideo && !extraKey);
        }
      ),
      { numRuns: 300 }
    );
  });

  test("a burst's rate and limit reach the recording service", async () => {
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    mocks.start.mockResolvedValue({ sessionId: "burst-session" });
    const request = { ...burst, burst: { fps: 3 as const, limitSeconds: 5 as const } };
    expect((await bus.dispatch("recording:start", request, { principal: "ipc" })).ok).toBe(true);
    expect(mocks.start).toHaveBeenCalledWith(
      expect.objectContaining({ output: "burst", burst: { fps: 3, limitSeconds: 5 } })
    );
  });

  test("off macOS a burst is a typed refusal before anything starts", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    expect(await bus.dispatch("recording:start", burst, { principal: "ipc" })).toMatchObject({
      ok: false,
      error: { code: "burst_unsupported" }
    });
    expect(mocks.start).not.toHaveBeenCalled();
  });

  test("on macOS a burst starts with no countdown and the burst output", async () => {
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    mocks.start.mockResolvedValue({ sessionId: "burst-session" });
    expect(await bus.dispatch("recording:start", burst, { principal: "ipc" })).toEqual({
      ok: true,
      value: { sessionId: "burst-session" }
    });
    expect(mocks.start).toHaveBeenCalledWith(
      expect.objectContaining({ output: "burst", countdownSeconds: 0, captureCursor: true })
    );
  });
});

describe("recording:* command-bus surface", () => {
  // Note: `recording-state.ts` holds module-level state. None of the
  // tests in this file call setRecordingState, so the default `{ phase:
  // "idle" }` is stable across this describe. If you add a test that
  // mutates the state, add a `beforeEach` that resets it explicitly —
  // within-file test order is NOT a contract.
  test("recording:state returns idle on a fresh launch", async () => {
    const result = await bus.dispatch("recording:state", {}, { principal: "ipc" });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.value).toEqual({ phase: "idle" });
  });

  test("recording:cancel from idle is an unconditional reset (always succeeds)", async () => {
    // The tray's Cancel menu item relies on this — it lets the user
    // clear a wedged HUD even if main-side state is out of sync. The
    // handler delegates to RecordingService.cancel(); we assert the
    // delegation happens and the Result is ok.
    mocks.cancel.mockClear();

    const result = await bus.dispatch("recording:cancel", {}, { principal: "ipc" });

    expect(result.ok).toBe(true);
    expect(mocks.cancel).toHaveBeenCalledTimes(1);
  });

  test("recording:restart from idle is rejected before calling the backend", async () => {
    const result = await bus.dispatch("recording:restart", {}, { principal: "ipc" });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected error");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("control_unavailable");
    expect(mocks.restart).not.toHaveBeenCalled();
  });

  test("recording:capabilities reports only implemented host controls", async () => {
    const result = await bus.dispatch("recording:capabilities", {}, { principal: "ipc" });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.controls).toEqual({
      stop: true,
      cancel: true,
      restart: true,
      pauseResume: false
    });
    expect(result.value.sources.webcam).toBe(true);
    expect(result.value.sources.liveAudioLevels).toBe(false);
  });

  test("recording:stop rejects lead-in and finalization concurrency", async () => {
    for (const state of [
      {
        phase: "countdown" as const,
        sessionId: "rec-1",
        secondsRemaining: 2,
        rect: { x: 0, y: 0, w: 100, h: 100 },
        displayId: 1
      },
      { phase: "stopping" as const, sessionId: "rec-1" },
      { phase: "processing" as const, sessionId: "rec-1" }
    ]) {
      setRecordingState(state);
      const result = await bus.dispatch("recording:stop", {}, { principal: "ipc" });
      expect(result).toMatchObject({
        ok: false,
        error: { kind: "validation", code: "control_unavailable" }
      });
    }
    expect(mocks.stop).not.toHaveBeenCalled();
  });

  test("recording:muteAudio addresses only a supported armed source in the named take", async () => {
    const request = { sessionId: "rec-1", source: "microphone", muted: true } as const;
    const send = () => bus.dispatch("recording:muteAudio", request, { principal: "ipc" });
    const state = {
      phase: "recording", sessionId: request.sessionId, startedAt: new Date(0).toISOString(),
      rect: { x: 0, y: 0, w: 100, h: 100 }, displayId: 1,
      capabilities: { systemAudio: false, microphone: true }
    } as const;
    setRecordingState(state);
    expect(await send()).toMatchObject({ ok: false, error: { code: "control_unavailable" } });
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    for (const invalid of [
      { ...request, sessionId: "retired" },
      { ...request, source: "systemAudio" as const }
    ]) {
      const result = await bus.dispatch("recording:muteAudio", invalid, { principal: "ipc" });
      expect(result).toMatchObject({ ok: false, error: { code: "control_unavailable" } });
    }
    expect(mocks.muteAudio).not.toHaveBeenCalled();
    expect(await send()).toEqual({ ok: true, value: undefined });
    expect(mocks.muteAudio).toHaveBeenCalledExactlyOnceWith(request);
  });

  test("recording:cancel cannot interrupt Stop-owned finalization", async () => {
    for (const state of [
      { phase: "stopping" as const, sessionId: "rec-1" },
      { phase: "processing" as const, sessionId: "rec-1" }
    ]) {
      setRecordingState(state);
      const result = await bus.dispatch("recording:cancel", {}, { principal: "ipc" });
      expect(result).toMatchObject({
        ok: false,
        error: { kind: "validation", code: "control_unavailable" }
      });
    }
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  test("recording:stop delegates exactly once during active capture", async () => {
    setRecordingState({
      phase: "recording",
      sessionId: "rec-1",
      startedAt: new Date(0).toISOString(),
      rect: { x: 0, y: 0, w: 100, h: 100 },
      displayId: 1,
      capabilities: { systemAudio: false, microphone: false }
    });

    const result = await bus.dispatch("recording:stop", {}, { principal: "ipc" });

    expect(result).toEqual({ ok: true, value: { captureId: "cap-1" } });
    expect(mocks.stop).toHaveBeenCalledTimes(1);
  });

  // A Cancel during a Restart ends the restart with "cancelled": no take,
  // and nothing failed — not a logged recording_restart_failed.
  test("a restart cancelled mid-way is a cancellation, not a failure", async () => {
    setRecordingState({
      phase: "recording",
      sessionId: "rec-1",
      startedAt: new Date(0).toISOString(),
      rect: { x: 0, y: 0, w: 100, h: 100 },
      displayId: 1,
      capabilities: { systemAudio: false, microphone: false }
    });
    mocks.restart.mockRejectedValueOnce(new Error("cancelled"));
    const result = await bus.dispatch("recording:restart", {}, { principal: "ipc" });
    expect(result).toMatchObject({ ok: false, error: { kind: "validation", code: "cancelled" } });
  });

  test("failed state blocks generic start/cancel/restart and allows only session recovery", async () => {
    setRecordingState({
      phase: "failed",
      sessionId: "failed-session",
      code: "recorder_exited",
      canRetry: true,
      displayId: 1
    });

    const start = await bus.dispatch(
      "recording:start",
      {
        subject: { kind: "display", displayId: 1 },
        capabilities: { microphone: false, systemAudio: false },
        countdownSeconds: 0
      },
      { principal: "ipc" }
    );
    const cancel = await bus.dispatch("recording:cancel", {}, { principal: "ipc" });
    const restart = await bus.dispatch("recording:restart", {}, { principal: "ipc" });

    expect(start.ok).toBe(false);
    expect(cancel.ok).toBe(false);
    expect(restart.ok).toBe(false);
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(mocks.restart).not.toHaveBeenCalled();

    const retry = await bus.dispatch(
      "recording:retry",
      { sessionId: "failed-session" },
      { principal: "ipc" }
    );
    expect(retry).toEqual({ ok: true, value: { sessionId: "retry-session" } });
    expect(mocks.retryCapabilities).toHaveBeenCalledWith("failed-session");
    expect(mocks.guardScreenCapture).toHaveBeenCalledTimes(1);
    expect(mocks.ensureCapturesDirReady).toHaveBeenCalledTimes(1);
    expect(mocks.retry).toHaveBeenCalledWith("failed-session");

    const dismiss = await bus.dispatch(
      "recording:dismissFailure",
      { sessionId: "failed-session" },
      { principal: "ipc" }
    );
    expect(dismiss).toEqual({ ok: true, value: undefined });
    expect(mocks.dismissFailure).toHaveBeenCalledWith("failed-session");
  });

  test("retry stops at the shared screen and storage preflight gates", async () => {
    setRecordingState({
      phase: "failed",
      sessionId: "failed-session",
      code: "recorder_exited",
      canRetry: true,
      displayId: 1
    });
    mocks.guardScreenCapture.mockResolvedValueOnce({
      ok: false,
      error: { kind: "permission", code: "screen_not_granted", message: "Grant screen access." }
    });

    const screenBlocked = await bus.dispatch(
      "recording:retry",
      { sessionId: "failed-session" },
      { principal: "ipc" }
    );
    expect(screenBlocked).toMatchObject({
      ok: false,
      error: { code: "screen_not_granted" }
    });
    expect(mocks.ensureCapturesDirReady).not.toHaveBeenCalled();
    expect(mocks.retry).not.toHaveBeenCalled();

    mocks.ensureCapturesDirReady.mockResolvedValueOnce({
      ok: false,
      error: { kind: "persistence", code: "captures_not_writable", message: "Choose storage." }
    });
    const storageBlocked = await bus.dispatch(
      "recording:retry",
      { sessionId: "failed-session" },
      { principal: "ipc" }
    );
    expect(storageBlocked).toMatchObject({
      ok: false,
      error: { code: "captures_not_writable" }
    });
    expect(mocks.retry).not.toHaveBeenCalled();
  });

  test("retry rechecks revoked audio permission from the original capability snapshot", async () => {
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    try {
      setRecordingState({
        phase: "failed",
        sessionId: "failed-session",
        code: "recorder_exited",
        canRetry: true,
        displayId: 1
      });
      mocks.retryCapabilities.mockReturnValueOnce({
        microphone: true,
        systemAudio: false
      });
      mocks.mediaAccess.microphone = "denied";

      const result = await bus.dispatch(
        "recording:retry",
        { sessionId: "failed-session" },
        { principal: "ipc" }
      );

      expect(result).toMatchObject({
        ok: false,
        error: { code: "microphone_not_granted" }
      });
      expect(mocks.retry).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, "platform", {
        value: originalPlatform,
        configurable: true
      });
    }
  });

  test("retry failures return fixed safe copy instead of raw process detail", async () => {
    setRecordingState({
      phase: "failed",
      sessionId: "failed-session",
      code: "recorder_spawn_failed",
      canRetry: true,
      displayId: 1
    });
    mocks.retry.mockRejectedValueOnce(
      new Error("C:\\Users\\private\\PwrSnapFFmpeg.exe --token secret")
    );

    const result = await bus.dispatch(
      "recording:retry",
      { sessionId: "failed-session" },
      { principal: "ipc" }
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected error");
    expect(result.error.message).toBe("The video recorder couldn't start.");
    expect(JSON.stringify(result)).not.toContain("PwrSnapFFmpeg.exe");
    expect(JSON.stringify(result)).not.toContain("--token");
  });

  function audioCapture(tracks: { system: boolean; microphone: boolean }): unknown {
    return {
      id: "cap-audio",
      kind: "video",
      width_px: 1_280,
      height_px: 720,
      deleted_at: null,
      video: {
        durationSec: 8,
        defaultRange: { start: 1, end: 5 },
        hasSystemAudio: tracks.system,
        hasMicrophoneAudio: tracks.microphone
      }
    };
  }

  test("video:export rejects segments outside the recording before encoding", async () => {
    mocks.capture = audioCapture({ system: false, microphone: false });
    const result = await bus.dispatch("video:export", { captureId: "cap-audio", format: "mp4", preset: "med", segments: [{ start: 100, end: 101 }] }, { principal: "ipc" });
    expect(result).toMatchObject({ ok: false, error: { kind: "validation", code: "invalid_segments" } });
    expect(mocks.exportVideoRange).not.toHaveBeenCalled();
  });

  test("video:export with no audio keeps every recorded track the saved preference keeps", async () => {
    mocks.capture = audioCapture({ system: true, microphone: true });

    const result = await bus.dispatch(
      "video:export",
      { captureId: "cap-audio", format: "mp4", preset: "med" },
      { principal: "ipc" }
    );

    expect(result.ok).toBe(true);
    expect(mocks.exportVideoRange).toHaveBeenCalledOnce();
    expect(mocks.exportVideoRange.mock.calls[0]?.[0]).toMatchObject({
      audio: { includeSystemAudio: true, includeMicrophone: true }
    });
  });

  // The ⌘4–⌘6 shortcuts and drag-out send no `audio`. Before the MP4 audio
  // toggle, omitted meant "every track", so a mic switched off on the grid
  // still shipped from a keystroke.
  test("video:export with no audio leaves out a track the user switched off", async () => {
    mocks.capture = audioCapture({ system: true, microphone: true });
    mocks.readRecordingSettings.mockResolvedValueOnce({
      mp4IncludeMicrophone: false,
      mp4IncludeSystemAudio: true
    });

    const result = await bus.dispatch(
      "video:export",
      { captureId: "cap-audio", format: "mp4", preset: "med" },
      { principal: "ipc" }
    );

    expect(result.ok).toBe(true);
    expect(mocks.exportVideoRange.mock.calls[0]?.[0]).toMatchObject({
      audio: { includeSystemAudio: true, includeMicrophone: false }
    });
  });

  test("video:export exports silently when the saved preference cannot be read", async () => {
    mocks.capture = audioCapture({ system: true, microphone: true });
    mocks.readRecordingSettings.mockRejectedValueOnce(new Error("settings unreadable"));

    const result = await bus.dispatch(
      "video:export",
      { captureId: "cap-audio", format: "mp4", preset: "med" },
      { principal: "ipc" }
    );

    expect(result.ok).toBe(true);
    expect(mocks.exportVideoRange.mock.calls[0]?.[0]).toMatchObject({
      audio: { includeSystemAudio: false, includeMicrophone: false }
    });
  });

  test("video:export honors an explicit audio choice over the saved preference", async () => {
    mocks.capture = audioCapture({ system: true, microphone: true });
    mocks.readRecordingSettings.mockResolvedValueOnce({
      mp4IncludeMicrophone: false,
      mp4IncludeSystemAudio: false
    });

    const result = await bus.dispatch(
      "video:export",
      {
        captureId: "cap-audio",
        format: "mp4",
        preset: "med",
        audio: { includeSystemAudio: false, includeMicrophone: true }
      },
      { principal: "ipc" }
    );

    expect(result.ok).toBe(true);
    expect(mocks.exportVideoRange.mock.calls[0]?.[0]).toMatchObject({
      audio: { includeSystemAudio: false, includeMicrophone: true }
    });
  });

  test.each([
    ["spoofed title", "Untrusted renderer title"],
    ["non-string title", { nested: "value" }]
  ])("recording:start rejects %s before touching the recorder", async (_name, windowTitle) => {
    const result = await bus.dispatch(
      "recording:start",
      {
        subject: {
          kind: "window",
          windowId: 77,
          rect: { x: 0, y: 0, w: 100, h: 100 },
          displayId: 1,
          windowTitle
        },
        capabilities: { systemAudio: false, microphone: false },
        countdownSeconds: 0
      } as never,
      { principal: "ipc" }
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected error");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("invalid_recording_start");
    expect(mocks.start).not.toHaveBeenCalled();
  });

  test.each([
    ["rect", { x: 0, y: 0, w: 0, h: 100 }],
    ["displayId", 1.5],
    ["windowId", -1],
    ["appName", 42],
    ["appBundleId", { path: "spoof" }]
  ])("recording:start validates window subject field %s", async (field, invalidValue) => {
    const subject: Record<string, unknown> = {
      kind: "window",
      windowId: 77,
      rect: { x: 0, y: 0, w: 100, h: 100 },
      displayId: 1,
      appName: "Example",
      appBundleId: "com.example"
    };
    subject[field] = invalidValue;
    const result = await bus.dispatch(
      "recording:start",
      {
        subject,
        capabilities: { systemAudio: false, microphone: false },
        countdownSeconds: 0
      } as never,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    expect(mocks.start).not.toHaveBeenCalled();
  });

  test.each([
    ["capabilities", { systemAudio: "yes", microphone: false }],
    ["countdownSeconds", 31],
    ["captureCursor", "yes"],
    ["unknown", true]
  ])("recording:start validates top-level field %s", async (field, invalidValue) => {
    const request: Record<string, unknown> = {
      subject: {
        kind: "region",
        rect: { x: 0, y: 0, w: 100, h: 100 },
        displayId: 1
      },
      capabilities: { systemAudio: false, microphone: false },
      countdownSeconds: 0
    };
    request[field] = invalidValue;
    const result = await bus.dispatch(
      "recording:start",
      request as never,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    expect(mocks.start).not.toHaveBeenCalled();
  });
});

describe("permissions:* command-bus surface", () => {
  test("permissions:readiness returns the expected shape", async () => {
    const result = await bus.dispatch("permissions:readiness", {}, { principal: "ipc" });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    const r = result.value;
    const validStatuses = [
      "granted",
      "denied",
      "not-determined",
      "restricted",
      "unavailable",
      "unknown"
    ];
    expect(validStatuses).toContain(r.screenRecording);
    expect(validStatuses).toContain(r.microphone);
    expect(validStatuses).toContain(r.systemAudio);
    expect(["darwin", "win32", "other"]).toContain(r.permissionEvidence.platform);
    expect(r.permissionEvidence).toHaveProperty("screen.kind");
    expect(r.permissionEvidence).toHaveProperty("microphone.kind");
    expect(r.permissionEvidence).toHaveProperty("systemAudio.kind");
    // Superset field over RecordingReadiness: whether PwrSnap has ever
    // triggered the screen prompt. Settings handlers aren't registered in
    // this file, so the gate's settings:read returns unknown_command and
    // the flag defaults to false — but the field must always be present.
    expect(typeof r.screenCapturePrompted).toBe("boolean");
    // 16-char hex prefix of a sha1 over the permission triple +
    // recorder backend. Stability is the contract — the routing memory
    // compares fingerprints across boots to decide whether to re-prompt.
    expect(r.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });

  test("permissions:request rejects unknown permission names", async () => {
    const result = await bus.dispatch(
      "permissions:request",
      // Bypass the type guard — a buggy renderer (or a future MCP / HTTP
      // RPC caller) could ship an arbitrary string. The validator at
      // the bus boundary closes that hole.
      { permission: "bogus" } as never,
      { principal: "ipc" }
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected error");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("unknown_permission");
  });

  test("permissions:request reports unknown without prompting off Darwin", async () => {
    Object.defineProperty(process, "platform", {
      value: "win32",
      configurable: true
    });
    try {
      const result = await bus.dispatch(
        "permissions:request",
        { permission: "microphone" },
        { principal: "ipc" }
      );

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("expected ok");
      expect(result.value).toEqual({ status: "unknown" });
    } finally {
      Object.defineProperty(process, "platform", {
        value: originalPlatform,
        configurable: true
      });
    }
  });

  test("permissions:openSoundSettings is a typed refusal where there is no page", async () => {
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    try {
      const result = await bus.dispatch("permissions:openSoundSettings", {}, { principal: "ipc" });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected error");
      expect(result.error.kind).toBe("permission");
      expect(result.error.code).toBe("permission_settings_unsupported");
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    }
  });

  test("permissions:openSystemSettings rejects unknown permission names", async () => {
    const result = await bus.dispatch(
      "permissions:openSystemSettings",
      { permission: "bogus" } as never,
      { principal: "ipc" }
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected error");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("unknown_permission");
  });

  test.each(["screen", "systemAudio"] as const)(
    "permissions:openSystemSettings rejects unsupported Windows %s settings",
    async (permission) => {
      Object.defineProperty(process, "platform", {
        value: "win32",
        configurable: true
      });
      try {
        const result = await bus.dispatch(
          "permissions:openSystemSettings",
          { permission },
          { principal: "ipc" }
        );

        expect(result.ok).toBe(false);
        if (result.ok) throw new Error("expected error");
        expect(result.error.kind).toBe("permission");
        expect(result.error.code).toBe("permission_settings_unsupported");
      } finally {
        Object.defineProperty(process, "platform", {
          value: originalPlatform,
          configurable: true
        });
      }
    }
  );
});
