// The refusal has to reach the screen, and it has to leave the user
// somewhere to go.
//
// Both halves are regressions, not hypotheticals. The first version of the
// Wayland refusal explained itself from `capture-trigger.ts`, which only the
// global hotkeys and the native tray menu route through — so the Library's
// Quick Capture button, which dispatches over IPC and voids the promise,
// became a button that did nothing at all on Ubuntu. And a modal that says
// "use Full Screen instead" and then makes the user go find Full Screen is
// the same dead end wearing a hat.

import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  showMessageBox: vi.fn(),
  createFromBuffer: vi.fn(),
  dispatch: vi.fn(),
  warn: vi.fn()
}));

vi.mock("../wayland-screenshot", () => ({ hasWaylandScreenshotPicker: async () => true }));
vi.mock("electron", () => ({
  dialog: { showMessageBox: mocks.showMessageBox },
  nativeImage: { createFromBuffer: mocks.createFromBuffer }
}));
vi.mock("../../command-bus", () => ({ bus: { dispatch: mocks.dispatch } }));
vi.mock("../../log", () => ({
  getMainLogger: () => ({
    info: () => undefined,
    warn: mocks.warn,
    error: () => undefined,
    debug: () => undefined
  })
}));

const { confirmWaylandScreenshot, showWaylandRefusalNotice } = await import("../wayland-refusal-notice");

/** The notice is fire-and-forget by design, so tests have to wait out its
 *  own promise chain — including the compositor settle before the grab. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 80));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dispatch.mockResolvedValue({ ok: true, value: {} });
});

afterEach(async () => {
  // Let any in-flight notice release its re-entrancy guard before the next
  // test, or a later `expect(showMessageBox).toHaveBeenCalled()` fails for
  // reasons that have nothing to do with what it is testing.
  await settle();
});

describe("Wayland refusal notice", () => {
  test("explains the refusal and offers the capture that works here", async () => {
    mocks.showMessageBox.mockResolvedValue({ response: 1 });
    showWaylandRefusalNotice();
    await settle();

    expect(mocks.showMessageBox).toHaveBeenCalledTimes(1);
    const [options] = mocks.showMessageBox.mock.calls[0] as [Electron.MessageBoxOptions];
    expect(options.buttons?.[0]).toBe("Capture Full Screen");
    expect(options.defaultId).toBe(0);
    expect(options.cancelId).toBe(1);
    // The headline is the part everyone reads. It must name the condition
    // actually refused — a single-display Wayland session is NOT refused, so
    // "needs an X11 session" (an earlier draft) would be false for it.
    expect(options.message).toContain("more than one display");
    // The detail is the only place the user is told WHY, so it must carry
    // the way out rather than only the refusal.
    expect(options.detail).toContain("Full Screen");
    expect(options.detail).toContain("X11");
    // Only measured claims: the probe disproved the overlay-placement one.
    expect(options.detail).not.toContain("overlay");
  });

  test("Cancel captures nothing", async () => {
    mocks.showMessageBox.mockResolvedValue({ response: 1 });
    showWaylandRefusalNotice();
    await settle();
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  test("Capture Full Screen runs the capture that Wayland does support", async () => {
    mocks.showMessageBox.mockResolvedValue({ response: 0 });
    showWaylandRefusalNotice();
    await settle();

    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    expect(mocks.dispatch.mock.calls[0]?.[0]).toBe("capture:fullScreen");
  });

  test("a failed Full Screen capture is reported on screen, not only in the log", async () => {
    mocks.showMessageBox.mockResolvedValue({ response: 0 });
    mocks.dispatch.mockResolvedValue({
      ok: false,
      error: { kind: "capture", code: "failed", message: "grab is of something else" }
    });
    showWaylandRefusalNotice();
    await settle();

    expect(mocks.showMessageBox).toHaveBeenCalledTimes(2);
    const [options] = mocks.showMessageBox.mock.calls[1] as [Electron.MessageBoxOptions];
    expect(options.detail).toBe("grab is of something else");
  });

  test("a repeated trigger does not stack alerts", async () => {
    // A held-down hotkey would otherwise queue one modal per repeat, and the
    // user would have to dismiss every one of them.
    let release: (value: { response: number }) => void = () => undefined;
    mocks.showMessageBox.mockReturnValue(
      new Promise<{ response: number }>((resolve) => {
        release = resolve;
      })
    );

    showWaylandRefusalNotice();
    showWaylandRefusalNotice();
    showWaylandRefusalNotice();
    expect(mocks.showMessageBox).toHaveBeenCalledTimes(1);

    release({ response: 1 });
    await settle();

    // ...and the guard reopens once the user has answered.
    mocks.showMessageBox.mockResolvedValue({ response: 1 });
    showWaylandRefusalNotice();
    expect(mocks.showMessageBox).toHaveBeenCalledTimes(2);
  });

  test("a dialog that fails to show does not wedge the guard shut", async () => {
    mocks.showMessageBox.mockRejectedValue(new Error("no display"));
    showWaylandRefusalNotice();
    await settle();
    expect(mocks.warn).toHaveBeenCalled();

    mocks.showMessageBox.mockResolvedValue({ response: 1 });
    showWaylandRefusalNotice();
    expect(mocks.showMessageBox).toHaveBeenCalledTimes(2);
  });
});

describe("Wayland system picker", () => {
  test.each(["picked", "cancelled", "failed"] as const)(
    "one explicit system picker choice never starts a second capture (%s)",
    async (outcome) => {
      const picker = vi.fn(async () => outcome === "picked"
        ? { ok: true as const, value: {} }
        : { ok: false as const, error: { kind: "capture" as const, code: outcome, message: "Picker failed" } });
      mocks.showMessageBox.mockResolvedValueOnce({ response: 2 }).mockResolvedValue({ response: 1 });
      showWaylandRefusalNotice(picker);
      showWaylandRefusalNotice(picker);
      await settle();
      const [options] = mocks.showMessageBox.mock.calls[0] as [Electron.MessageBoxOptions];
      expect(options.buttons?.[2]).toBe("Use System Picker");
      expect(picker).toHaveBeenCalledTimes(1);
      expect(mocks.dispatch).not.toHaveBeenCalled();
      expect(mocks.showMessageBox).toHaveBeenCalledTimes(outcome === "failed" ? 2 : 1);
    }
  );
});

test("only explicit Save accepts the preview of the returned image", async () => {
  const image = await sharp({
    create: { width: 1600, height: 600, channels: 3, background: "orange" }
  }).png().toBuffer();
  const icon = { isEmpty: () => false };
  mocks.createFromBuffer.mockReturnValue(icon);
  for (const response of [0, -1, 1]) {
    mocks.showMessageBox.mockResolvedValueOnce({ response });
    expect(await confirmWaylandScreenshot(image)).toBe(response === 1);
    expect(mocks.showMessageBox).toHaveBeenLastCalledWith(expect.objectContaining({
      icon, detail: expect.stringMatching(/1600 × 600.*entire desktop/),
      buttons: ["Cancel", "Save Screenshot"], defaultId: 0, cancelId: 0
    }));
  }
  expect(await sharp(mocks.createFromBuffer.mock.calls[0]![0]).metadata())
    .toMatchObject({ width: 320, height: 120, format: "png" });
});

test("invalid system images never reach the confirmation dialog", async () => {
  await expect(confirmWaylandScreenshot(Buffer.from("invalid"))).rejects.toThrow();
  expect(mocks.createFromBuffer).not.toHaveBeenCalled();
  expect(mocks.showMessageBox).not.toHaveBeenCalled();
});
