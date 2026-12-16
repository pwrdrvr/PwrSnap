import fc from "fast-check";
import { defaultHotkeysForPlatform } from "@pwrsnap/shared";
import { expect, it, vi } from "vitest";
import {
  HotkeyRegistrationManager,
  type HotkeyPortal
} from "../hotkey-registration-manager";
import { HotkeyRecorderSuspension } from "../hotkey-recorder-suspension";
import { defaultSettings } from "../../settings/desktop-settings-service";

function harness(closed?: Promise<void>) {
  const requests: Parameters<HotkeyPortal>[] = [];
  const portal: HotkeyPortal = (...request) => {
    requests.push(request);
    return closed;
  };
  const activate = vi.fn();
  const publish = vi.fn();
  const register = vi.fn(() => true);
  const unregister = vi.fn();
  const manager = new HotkeyRegistrationManager({
    platform: "linux",
    registrar: { isRegistered: () => false, register, unregister },
    portal,
    onPortalStatusChanged: publish,
    callbackFor: () => activate,
    logger: { warn: vi.fn(), error: vi.fn() }
  });
  const hotkeys = defaultHotkeysForPlatform("linux");
  manager.initialize(hotkeys);
  return { manager, hotkeys, requests, activate, register, unregister, publish };
}

const approval = new Map([["quickCapture", "Shift+Ctrl+C"]]);

it.each(["cancelled", "rejected"] as const)("queues a retry of a %s Wayland shortcut until the recorder releases it", (outcome) => {
  const { manager, requests } = harness();
  requests[0]![2](outcome);
  manager.suspendNative();
  manager.retry("quickCapture");
  manager.retry("quickCapture");
  expect(requests).toHaveLength(1);
  expect(manager.statusSnapshot().quickCapture.state).toBe("suspended");
  manager.restoreNative();
  expect(requests).toHaveLength(2);
  expect(manager.statusSnapshot().quickCapture.state).toBe("submitted");
  requests[1]![2](approval);
  expect(manager.statusSnapshot().quickCapture.state).toBe("active");
});

it.each(["cancelled", "rejected"] as const)(
  "can retry a submitted shortcut after a %s portal response",
  (outcome) => {
    const { manager, requests, activate, register, unregister } = harness();
    const [bindings, signal, resolve] = requests[0]!;
    expect(manager.statusSnapshot().quickCapture.state).toBe("submitted");
    expect(manager.snapshot().size).toBe(0);
    bindings[0]!.activate();
    resolve(outcome);
    expect(manager.statusSnapshot().quickCapture.state).toBe(outcome);
    expect(activate).not.toHaveBeenCalled();

    expect(manager.retry("quickCapture").quickCapture.state).toBe("submitted");
    expect(signal.aborted).toBe(true);
    requests[1]![2](approval);
    expect(manager.statusSnapshot().quickCapture).toMatchObject({
      state: "active", portalTrigger: "Shift+Ctrl+C", failure: null
    });
    requests[1]![0][0]!.activate();
    expect(activate).toHaveBeenCalledTimes(1);
    manager.retry("quickCapture");
    expect(requests).toHaveLength(2);
    expect(register).not.toHaveBeenCalled();
    expect(unregister).not.toHaveBeenCalled();
  }
);

it("publishes only the triggers listed by the portal and does not retry an omitted shortcut on recorder close", () => {
  const { manager, hotkeys, requests } = harness();
  const withWindow = { ...hotkeys, window: "Ctrl+Shift+W" };
  manager.prepare(hotkeys, withWindow).commit();
  requests[1]![2](approval);
  expect(manager.statusSnapshot().window.state).toBe("rejected");
  manager.suspendNative();
  expect(manager.statusSnapshot().quickCapture.state).toBe("suspended");
  manager.restoreNative();
  expect(requests[2]![0].map(({ key }) => key)).toEqual(["quickCapture"]);
  expect(manager.statusSnapshot().window.state).toBe("rejected");
});

it("ignores every old result and activation following a retry, rebind, clear, or recorder lease", () => {
  fc.assert(fc.property(
    fc.constantFrom("retry", "rebind", "clear", "suspend", "suspend and restore", "record and restore"),
    fc.array(fc.constantFrom("bound", "rejected", "cancelled", "activate"), { minLength: 1, maxLength: 12 }),
    (operation, staleEvents) => {
      const { manager, hotkeys, requests, activate } = harness();
      const [oldBindings, oldSignal, resolveOld] = requests[0]!;
      const replacement = { ...hotkeys, quickCapture: "Ctrl+Shift+J" };
      let expected = "submitted";
      let saved = hotkeys.quickCapture;

      switch (operation) {
        case "retry":
          manager.retry("quickCapture");
          break;
        case "rebind":
          manager.prepare(hotkeys, replacement).commit();
          saved = replacement.quickCapture;
          break;
        case "clear":
          manager.prepare(hotkeys, { ...hotkeys, quickCapture: "" }).commit();
          expected = "unbound";
          saved = "";
          break;
        case "suspend":
          manager.suspendNative();
          expected = "suspended";
          break;
        case "suspend and restore":
          manager.suspendNative();
          manager.restoreNative();
          break;
        case "record and restore":
          manager.suspendNative();
          manager.prepare(hotkeys, replacement).commit();
          expect(requests).toHaveLength(1);
          manager.restoreNative();
          saved = replacement.quickCapture;
          break;
      }
      expect(oldSignal.aborted).toBe(true);
      for (const event of staleEvents) {
        if (event === "activate") oldBindings[0]!.activate();
        else resolveOld(event === "bound" ? approval : event);
        expect(manager.statusSnapshot().quickCapture).toMatchObject({
          state: expected, accelerator: saved, failure: null
        });
        expect(activate).not.toHaveBeenCalled();
      }
    }
  ));
});

it("keeps the current request alive while a replacement is being saved", () => {
  const { manager, hotkeys, requests } = harness();
  const edit = manager.prepare(hotkeys, { ...hotkeys, quickCapture: "Ctrl+Shift+J" });
  requests[0]![2](approval);
  edit.rollback();
  expect(requests).toHaveLength(1);
  expect(requests[0]![1].aborted).toBe(false);
  expect(manager.statusSnapshot().quickCapture.state).toBe("active");
});

it("waits for the compositor to release its grabs and restores them if the recorder closes during that wait", async () => {
  let release!: () => void;
  const closed = new Promise<void>((resolve) => { release = resolve; });
  const { manager, hotkeys, requests } = harness(closed);
  requests[0]![2](approval);
  const settings = { ...defaultSettings(), hotkeys };
  let next: Promise<unknown> = Promise.resolve();
  const recorder = new HotkeyRecorderSuspension({
    logger: { info: vi.fn(), warn: vi.fn() },
    coordinator: {
      registrationManager: manager,
      withSerializedSettings: (operation) => {
        const result = next.then(() => operation(settings));
        next = result.catch(() => undefined);
        return result;
      }
    }
  });

  const begin = recorder.begin("session", 1, 42, "documentepoch0001");
  await Promise.resolve();
  expect(requests[0]![1].aborted).toBe(true);
  expect(recorder.snapshot()).toBeNull();
  const close = recorder.releaseOwner(42, "documentepoch0001", "window closed");
  release();

  await expect(begin).resolves.toMatchObject({ accepted: false });
  await close;
  expect(manager.isNativeSuspended()).toBe(false);
  expect(requests).toHaveLength(2);
  expect(manager.statusSnapshot().quickCapture.state).toBe("submitted");
});

it.each(["cancelled", "rejected", "omitted"] as const)(
  "restores an already approved shortcut after the replacement request is %s",
  (outcome) => {
    const { manager, hotkeys, requests, activate } = harness();
    requests[0]![2](approval);
    const withWindow = { ...hotkeys, window: "Ctrl+Shift+W" };
    manager.prepare(hotkeys, withWindow).commit();
    requests[1]![2](outcome === "omitted" ? new Map() : outcome);

    expect(requests[2]?.[0].map(({ key }) => key)).toEqual(["quickCapture"]);
    expect(manager.statusSnapshot().quickCapture.state).toBe("submitted");
    expect(manager.statusSnapshot().window.state).toBe(outcome === "cancelled" ? "cancelled" : "rejected");
    requests[2]![2](approval);
    requests[2]![0][0]!.activate();
    expect(activate).toHaveBeenCalledOnce();

    manager.retry("window");
    expect(requests[3]![0].map(({ key }) => key)).toEqual(["quickCapture", "window"]);
  }
);

it("dispatches a confirmed binding without a desktop trigger description", () => {
  const { manager, requests, activate } = harness();
  requests[0]![2](new Map([["quickCapture", null]]));
  expect(manager.snapshot().get("quickCapture")).toBe("Control+Shift+C");
  expect(manager.statusSnapshot().quickCapture).toMatchObject({ state: "active", portalTrigger: null });
  requests[0]![0][0]!.activate();
  expect(activate).toHaveBeenCalledOnce();
});

it.each(["end", "close"] as const)("restores shortcuts when the last queued recorder receives %s behind a settings write", async (cancel) => {
  let releasePortal!: () => void;
  const closed = new Promise<void>((resolve) => { releasePortal = resolve; });
  const { manager, hotkeys, requests } = harness(closed);
  requests[0]![2](approval);
  const settings = { ...defaultSettings(), hotkeys };
  let next: Promise<unknown> = Promise.resolve();
  const coordinator: NonNullable<ConstructorParameters<typeof HotkeyRecorderSuspension>[0]["coordinator"]> = {
    registrationManager: manager,
    withSerializedSettings: (operation) => {
      const result = next.then(() => operation(settings));
      next = result.catch(() => undefined);
      return result;
    }
  };
  const recorder = new HotkeyRecorderSuspension({
    logger: { info: vi.fn(), warn: vi.fn() },
    coordinator
  });
  const documentId = "documentepoch0001";
  const first = recorder.begin("first", 1, 42, documentId);
  await Promise.resolve();
  expect(requests[0]![1].aborted).toBe(true);

  let releaseWrite!: () => void;
  const write = coordinator.withSerializedSettings(() => new Promise<void>((resolve) => { releaseWrite = resolve; }));
  const second = recorder.begin("second", 2, 42, documentId);
  releasePortal();
  await expect(first).resolves.toMatchObject({ accepted: false });
  expect(manager.isNativeSuspended()).toBe(true);
  const cancelled = cancel === "close"
    ? recorder.releaseOwner(42, documentId, "window closed")
    : recorder.end("second", 2, 42, documentId);

  releaseWrite();
  await write;
  await expect(second).resolves.toMatchObject({ accepted: false });
  await cancelled;
  expect(manager.isNativeSuspended()).toBe(false);
  expect(requests[1]?.[0].map(({ key }) => key)).toEqual(["quickCapture"]);
});

it("invalidates an active binding when its portal exits and waits for an explicit retry", () => {
  const { manager, requests } = harness();
  requests[0]![2](approval);
  requests[0]![2]("rejected");
  expect(manager.snapshot().size).toBe(0);
  expect(manager.statusSnapshot().quickCapture).toMatchObject({
    state: "rejected", failure: { code: "portal_rejected" }
  });
  expect(requests).toHaveLength(1);
  manager.retry("quickCapture");
  expect(requests).toHaveLength(2);
});

it("attempts automatic restoration once if the desktop also refuses the previous bindings", () => {
  const { manager, hotkeys, requests } = harness();
  requests[0]![2](approval);
  manager.prepare(hotkeys, { ...hotkeys, window: "Ctrl+Shift+W" }).commit();
  requests[1]![2]("cancelled");
  requests[2]![2]("rejected");
  expect(requests).toHaveLength(3);
  expect(manager.statusSnapshot().quickCapture.state).toBe("rejected");
  expect(manager.statusSnapshot().window.state).toBe("cancelled");
});

it.each([32, 64, 128])("publishes only actual state changes across %i duplicate portal reports", (size) => {
  const { manager, requests, publish } = harness();
  const resolve = requests[0]![2];
  publish.mockClear();
  for (let i = 0; i < size; i++) resolve(new Map(approval));
  const remapped = new Map([["quickCapture", "Ctrl+J"]]);
  for (let i = 0; i < size; i++) resolve(new Map(remapped));
  expect(manager.statusSnapshot().quickCapture.portalTrigger).toBe("Ctrl+J");
  expect(publish).toHaveBeenCalledTimes(2);
});

it("matches a model of visible changes under repeated, null-label, and remapped reports", () => {
  fc.assert(fc.property(fc.array(fc.constantFrom("Ctrl+C", "Ctrl+J", null), { minLength: 1 }), (triggers) => {
    const { manager, requests, publish } = harness();
    let last: string | null | undefined;
    let changes = 0;
    publish.mockClear();
    for (const trigger of triggers) {
      if (last !== trigger) changes++;
      last = trigger;
      requests[0]![2](new Map([["quickCapture", trigger]]));
      expect(manager.statusSnapshot().quickCapture).toMatchObject({ state: "active", portalTrigger: trigger });
      expect(publish).toHaveBeenCalledTimes(changes);
    }
  }));
});

async function replayRecorderHandoff(release: "end" | "close", replacement: "accepted" | "cancelled" | "unavailable") {
  const { manager, hotkeys, requests } = harness();
  const settings = { ...defaultSettings(), hotkeys };
  let baton: Promise<unknown> = Promise.resolve();
  const coordinator: NonNullable<ConstructorParameters<typeof HotkeyRecorderSuspension>[0]["coordinator"]> = {
    registrationManager: manager,
    withSerializedSettings: (operation) => {
      const result = baton.then(() => operation(settings));
      baton = result.catch(() => undefined);
      return result;
    }
  };
  const recorder = new HotkeyRecorderSuspension({
    coordinator,
    inputScope: {
      suspend: (owner) => {
        if (owner === 42 && replacement === "unavailable") throw new Error("Settings window unavailable");
      },
      restore: () => undefined
    },
    logger: { info: vi.fn(), warn: vi.fn() }
  });
  const earlierDocument = "documentepoch0001";
  const laterDocument = "documentepoch0002";
  await recorder.begin("earlier", 1, 41, earlierDocument);
  let unblock!: () => void;
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const write = coordinator.withSerializedSettings(() => new Promise<void>((resolve) => {
    unblock = resolve;
    enter();
  }));
  await entered;
  const released = release === "end"
    ? recorder.end("earlier", 1, 41, earlierDocument)
    : recorder.releaseOwner(41, earlierDocument, "window closed");
  const next = recorder.begin("later", 1, 42, laterDocument);
  const nextResult = replacement === "unavailable"
    ? expect(next).rejects.toThrow("Settings window unavailable")
    : expect(next).resolves.toMatchObject({ accepted: replacement === "accepted" });
  const cancel = replacement === "cancelled" ? recorder.end("later", 1, 42, laterDocument) : undefined;

  unblock();
  await write;
  try {
    await expect(released).resolves.toBe(true);
    await nextResult;
    await cancel;
    expect(manager.isNativeSuspended()).toBe(replacement === "accepted");
    expect(requests).toHaveLength(replacement === "accepted" ? 1 : 2);
  } finally {
    await recorder.dispose();
  }
}

it.each(["end", "close"] as const)("keeps a queued replacement alive when the prior recorder receives %s", async (release) => {
  await replayRecorderHandoff(release, "accepted");
});

it("models cancellation on either side of a queued recorder handoff", async () => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom("end", "close"),
    fc.constantFrom("accepted", "cancelled", "unavailable"),
    replayRecorderHandoff
  ));
});
