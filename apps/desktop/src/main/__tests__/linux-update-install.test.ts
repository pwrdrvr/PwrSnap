import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import electronUpdater from "electron-updater";
import { app } from "electron";
import { checkForAppUpdatesNow, initAppUpdater, disposeAutoUpdater, installDownloadedAppUpdate } from "../auto-updater";
import { createAppUpdateInstallAttemptStore } from "../update-install-attempt-store";
import {
  completeSizzleCloseRequest, installSizzleQuitBarrier, isSizzleClosedForUpdate,
  markSizzleCloseRendererReady, wireSizzleCloseBarrier
} from "../sizzle/sizzle-close-barrier";

const fixture = vi.hoisted(() => ({
  backend: undefined as import("electron-updater").DebUpdater | undefined,
  path: "", spawn: vi.fn(), sync: vi.fn(), relaunch: vi.fn(), quit: vi.fn()
}));
vi.mock("node:child_process", () => ({ spawn: fixture.spawn, spawnSync: fixture.sync }));
vi.mock("electron", async () => ({
  app: Object.assign(new (await import("node:events")).EventEmitter(), {
    isPackaged: true, getVersion: () => "1.0.0", getPath: () => fixture.path,
    relaunch: fixture.relaunch, quit: fixture.quit
  })
}));
vi.mock("electron-updater", async (original) => {
  const real = (await original<{ default: typeof import("electron-updater") }>()).default;
  class DebUpdater extends real.DebUpdater {
    constructor() {
      super(null, {
        version: "1.0.0", name: "PwrSnap", isPackaged: true, appUpdateConfigPath: "",
        userDataPath: "", baseCachePath: "", whenReady: async () => {},
        relaunch: fixture.relaunch, quit: fixture.quit, onQuit: () => {}
      });
      fixture.backend = this;
      // Keep the real BaseUpdater latch live, but never run a real installer.
      this.downloadedUpdateHelper = {
        file: "/tmp/update.deb", downloadedFileInfo: {}
      } as typeof this.downloadedUpdateHelper;
    }
    protected override doInstall(): boolean {
      throw new Error("Unexpected synchronous install");
    }
  }
  return { default: { DebUpdater, autoUpdater: new DebUpdater() } };
});
vi.mock("../events", () => ({ broadcastRendererEventToLocalWindows: () => {} }));
vi.mock("../process-split/event-relay", () => ({ relayRendererEventToPeer: () => {} }));
vi.mock("../log", () => ({ getMainLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) }));

const platform = process.platform;
afterEach(() => {
  disposeAutoUpdater();
  vi.unstubAllEnvs();
  Object.defineProperty(process, "platform", { value: platform });
  rmSync(fixture.path, { force: true, recursive: true });
});

test("Restart can retry after quit cancellation and dismissal, and only commits once after success", async () => {
  fixture.path = mkdtempSync(join(tmpdir(), "pwrsnap-update-test-"));
  vi.stubEnv("NODE_ENV", "production");
  Object.defineProperty(process, "platform", { value: "linux" });
  const attempts = createAppUpdateInstallAttemptStore(fixture.path);
  const nativeQuit = vi.spyOn(electronUpdater.DebUpdater.prototype, "quitAndInstall");
  fixture.sync.mockReturnValue({ status: 126 });
  const child = () => Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
  const dismiss = child();
  const failure = child();
  const success = child();
  fixture.spawn.mockReturnValueOnce(dismiss).mockReturnValueOnce(failure).mockReturnValueOnce(success);
  installSizzleQuitBarrier(app);
  const send = vi.fn();
  const window = Object.assign(new EventEmitter(), {
    id: 100, isDestroyed: () => false,
    webContents: Object.assign(new EventEmitter(), { send, isDestroyed: () => false }),
    close() {
      const preventDefault = vi.fn();
      window.emit("close", { preventDefault });
      if (!preventDefault.mock.calls.length) window.emit("closed");
    }
  });
  wireSizzleCloseBarrier(window as unknown as Electron.BrowserWindow);
  markSizzleCloseRendererReady(window.id);
  initAppUpdater(() => ({ train: "stable", channel: "latest" }));
  const backend = fixture.backend!;
  backend.emit("update-downloaded", {
    version: "1.0.1", downloadedFile: "/tmp/update.deb", files: [],
    path: "update.deb", sha512: "", releaseDate: new Date().toISOString()
  });
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

  const canceled = installDownloadedAppUpdate();
  await tick();
  expect(send).toHaveBeenCalledOnce();
  expect(fixture.sync).not.toHaveBeenCalled();
  expect(backend).toHaveProperty("quitAndInstallCalled", false);
  expect(fixture.spawn).not.toHaveBeenCalled();
  expect(attempts.read()).toBeUndefined();
  expect(completeSizzleCloseRequest(window.id, 1, "cancel")).toBe(true);
  expect(await canceled).toMatchObject({ status: "error", message: expect.stringMatching(/cancel/i) });

  const first = installDownloadedAppUpdate();
  await tick();
  expect(completeSizzleCloseRequest(window.id, 1, "close")).toBe(false);
  expect(completeSizzleCloseRequest(window.id, 2, "close")).toBe(true);
  await tick();
  expect(fixture.spawn).toHaveBeenCalledOnce();
  expect(attempts.read()?.expectedVersion).toBe("1.0.1");
  expect(installDownloadedAppUpdate()).toBe(first);
  expect(await checkForAppUpdatesNow("manual")).toMatchObject({ status: "skipped" });
  expect(isSizzleClosedForUpdate()).toBe(true);
  const preventDefault = vi.fn();
  (app as EventEmitter).emit("before-quit", { preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(fixture.relaunch).not.toHaveBeenCalled();
  dismiss.emit("close", 126);
  expect(await first).toMatchObject({ status: "error", message: expect.stringMatching(/dismissed/) });
  expect(attempts.read()).toBeUndefined();
  expect(fixture.quit).not.toHaveBeenCalled();
  expect(isSizzleClosedForUpdate()).toBe(false);

  const failed = installDownloadedAppUpdate();
  await tick();
  failure.stderr.emit("data", Buffer.from("Package manager failed"));
  failure.emit("close", 1);
  expect(await failed).toEqual({ status: "error", message: "Package manager failed" });
  expect(attempts.read()?.expectedVersion).toBe("1.0.1");
  expect(fixture.relaunch).not.toHaveBeenCalled();

  const next = installDownloadedAppUpdate();
  await tick();
  expect(fixture.spawn).toHaveBeenCalledTimes(3);
  success.emit("close", 0);
  expect(await next).toEqual({ status: "restarting" });
  expect(attempts.read()?.expectedVersion).toBe("1.0.1");
  expect(fixture.relaunch).toHaveBeenCalledOnce();
  expect(fixture.quit).toHaveBeenCalledOnce();
  expect(installDownloadedAppUpdate()).toBe(next);
  expect(nativeQuit).not.toHaveBeenCalled();
  expect(backend).toHaveProperty("quitAndInstallCalled", false);
  expect(backend.autoInstallOnAppQuit).toBe(false);
});
