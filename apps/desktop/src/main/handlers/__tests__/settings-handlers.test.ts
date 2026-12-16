// Unit tests for `settings:open`. Exercises the focus-vs-create
// branch against a mocked `window.ts` + bus. No Electron required —
// the handler is pure orchestration over those two modules.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  acceleratorsAreEquivalent,
  defaultHotkeysForPlatform,
  type Settings
} from "@pwrsnap/shared";

// Hoisted spies so `vi.mock` factories can close over them. `vi.hoisted`
// guarantees the assignments run before any imports — which is critical
// because the SUT imports the mocked module at module load.
const mocks = vi.hoisted(() => ({
  setupPicker: vi.fn(async () => "disabled"),
  createSettingsWindow: vi.fn(),
  findSettingsWindow: vi.fn(),
  positionSettingsWindowForSource: vi.fn(),
  loggerInfo: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
  loggerDebug: vi.fn()
}));

vi.mock("../../capture/gnome-companion-setup", () => ({ setupGnomeCompanion: mocks.setupPicker }));

vi.mock("../../window", () => ({
  createSettingsWindow: mocks.createSettingsWindow,
  findSettingsWindow: mocks.findSettingsWindow,
  positionSettingsWindowForSource: mocks.positionSettingsWindowForSource
}));

vi.mock("../../log", () => ({
  getMainLogger: () => ({
    info: mocks.loggerInfo,
    warn: mocks.loggerWarn,
    error: mocks.loggerError,
    debug: mocks.loggerDebug
  })
}));

// Stub `electron` so module-load succeeds without a runtime.
vi.mock("electron", (): Partial<typeof import("electron")> => ({
  app: {
    getAppPath: () => "/fixture/PwrSnap",
    getVersion: () => "1.0.0-beta.25",
    getPath: (name: string): string => {
      if (name === "userData") return "/tmp/pwrsnap-test-userData-settings-handlers";
      throw new Error(`unexpected app.getPath: ${name}`);
    }
  } as unknown as typeof import("electron").app,
  BrowserWindow: {
    getAllWindows: () => []
  } as unknown as typeof import("electron").BrowserWindow,
  safeStorage: {
    isAsyncEncryptionAvailable: async (): Promise<boolean> => true,
    encryptStringAsync: async (s: string): Promise<Buffer> => Buffer.from(`enc:${s}`),
    decryptStringAsync: async (b: Buffer): Promise<{ shouldReEncrypt: boolean; result: string }> => ({
      shouldReEncrypt: false,
      result: b.toString("utf8").replace(/^enc:/, "")
    })
  } as unknown as typeof import("electron").safeStorage
}));

// Import AFTER the mocks so the SUT's module-load picks them up.
import { bus } from "../../command-bus";
import { registerSettingsHandlers } from "../settings-handlers";

// One-shot registration. The bus throws on duplicate register, and
// vitest reuses the module across tests in the file, so we register
// once at the top.
registerSettingsHandlers();

type FakeWindow = {
  focus: ReturnType<typeof vi.fn>;
  isVisible: ReturnType<typeof vi.fn>;
  isMinimized: ReturnType<typeof vi.fn>;
  show: ReturnType<typeof vi.fn>;
  restore: ReturnType<typeof vi.fn>;
  webContents: { send: ReturnType<typeof vi.fn> };
};

function makeFakeWindow(): FakeWindow {
  return {
    focus: vi.fn(),
    isVisible: vi.fn(() => true),
    isMinimized: vi.fn(() => false),
    show: vi.fn(),
    restore: vi.fn(),
    webContents: { send: vi.fn() }
  };
}

function deferredSignal(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = () => done();
  });
  return { promise, resolve };
}

describe("settings:open", () => {
  beforeEach(() => {
    mocks.createSettingsWindow.mockReset();
    mocks.findSettingsWindow.mockReset();
    mocks.positionSettingsWindowForSource.mockReset();
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  test("only the local Settings window can change the GNOME extension", async () => {
    mocks.findSettingsWindow.mockReturnValue({ id: 12 });
    for (const ctx of [
      { principal: "bridge", sourceWindowId: 12 },
      { principal: "ipc" },
      { principal: "ipc", sourceWindowId: 11 }
    ] as const) {
      const result = await bus.dispatch("settings:gnomePicker", { action: "install" }, ctx);
      expect(result.ok).toBe(false);
    }
    const settings = { principal: "ipc", sourceWindowId: 12 } as const;
    const invalid = await bus.dispatch("settings:gnomePicker", { action: "other" as never }, settings);
    expect(invalid.ok).toBe(false);
    expect(mocks.setupPicker).not.toHaveBeenCalled();
    const status = await bus.dispatch("settings:gnomePicker", { action: "status" }, settings);
    expect(status).toEqual({ ok: true, value: "disabled" });
    expect(mocks.setupPicker).toHaveBeenCalledExactlyOnceWith("status");
  });

  test("creates a new Settings window when none exists", async () => {
    mocks.findSettingsWindow.mockReturnValue(null);
    const fake = makeFakeWindow();
    mocks.createSettingsWindow.mockReturnValue(fake);

    const result = await bus.dispatch("settings:open", {}, { principal: "ipc" });

    expect(result.ok).toBe(true);
    expect(mocks.createSettingsWindow).toHaveBeenCalledTimes(1);
    expect(mocks.createSettingsWindow).toHaveBeenCalledWith(undefined, {});
    // No focus on the just-created window — `ready-to-show` shows it.
    expect(fake.focus).not.toHaveBeenCalled();
  });

  test("passes the source window id when creating a new Settings window", async () => {
    mocks.findSettingsWindow.mockReturnValue(null);
    mocks.createSettingsWindow.mockReturnValue(makeFakeWindow());

    await bus.dispatch("settings:open", {}, { principal: "ipc", sourceWindowId: 42 });

    expect(mocks.createSettingsWindow).toHaveBeenCalledWith(undefined, {
      sourceWindowId: 42
    });
  });

  test("focuses the existing window when one is open (no create)", async () => {
    const fake = makeFakeWindow();
    mocks.findSettingsWindow.mockReturnValue(fake);

    const result = await bus.dispatch("settings:open", {}, { principal: "ipc" });

    expect(result.ok).toBe(true);
    expect(mocks.createSettingsWindow).not.toHaveBeenCalled();
    expect(mocks.positionSettingsWindowForSource).toHaveBeenCalledWith(fake, {});
    expect(fake.focus).toHaveBeenCalledTimes(1);
  });

  test("repositions an existing Settings window to the source display before focusing", async () => {
    const fake = makeFakeWindow();
    mocks.findSettingsWindow.mockReturnValue(fake);

    await bus.dispatch("settings:open", {}, { principal: "ipc", sourceWindowId: 7 });

    expect(mocks.positionSettingsWindowForSource).toHaveBeenCalledWith(fake, {
      sourceWindowId: 7
    });
    expect(fake.focus).toHaveBeenCalledTimes(1);
  });

  test("passes source bounds when creating from a non-window affordance", async () => {
    mocks.findSettingsWindow.mockReturnValue(null);
    mocks.createSettingsWindow.mockReturnValue(makeFakeWindow());
    const sourceBounds = { x: 1800, y: 0, width: 24, height: 24 };

    await bus.dispatch("settings:open", {}, { principal: "ipc", sourceBounds });

    expect(mocks.createSettingsWindow).toHaveBeenCalledWith(undefined, {
      sourceBounds
    });
  });

  test("restores the existing window when minimized", async () => {
    const fake = makeFakeWindow();
    fake.isMinimized.mockReturnValue(true);
    mocks.findSettingsWindow.mockReturnValue(fake);

    await bus.dispatch("settings:open", {}, { principal: "ipc" });

    expect(fake.restore).toHaveBeenCalledTimes(1);
    expect(fake.focus).toHaveBeenCalledTimes(1);
  });

  test("shows the existing window when hidden", async () => {
    const fake = makeFakeWindow();
    fake.isVisible.mockReturnValue(false);
    mocks.findSettingsWindow.mockReturnValue(fake);

    await bus.dispatch("settings:open", {}, { principal: "ipc" });

    expect(fake.show).toHaveBeenCalledTimes(1);
    expect(fake.focus).toHaveBeenCalledTimes(1);
  });

  test("passes `page` as a hash fragment on first create", async () => {
    mocks.findSettingsWindow.mockReturnValue(null);
    mocks.createSettingsWindow.mockReturnValue(makeFakeWindow());

    await bus.dispatch("settings:open", { page: "hotkeys" }, { principal: "ipc" });

    expect(mocks.createSettingsWindow).toHaveBeenCalledWith("page=hotkeys", {});
  });

  test("navigates the existing window via typed event when `page` is supplied", async () => {
    const fake = makeFakeWindow();
    mocks.findSettingsWindow.mockReturnValue(fake);

    await bus.dispatch("settings:open", { page: "about" }, { principal: "ipc" });

    expect(fake.webContents.send).toHaveBeenCalledTimes(1);
    expect(fake.webContents.send).toHaveBeenCalledWith(
      "events:settings:navigate",
      { page: "about" }
    );
  });

  test("passes a known `sub` into the hash on first create", async () => {
    mocks.findSettingsWindow.mockReturnValue(null);
    mocks.createSettingsWindow.mockReturnValue(makeFakeWindow());

    const result = await bus.dispatch(
      "settings:open",
      { page: "ai", sub: "codex" },
      { principal: "ipc" }
    );

    expect(result.ok).toBe(true);
    expect(mocks.createSettingsWindow).toHaveBeenCalledWith("page=ai&sub=codex", {});
    expect(mocks.loggerWarn).not.toHaveBeenCalled();
  });

  test("carries a known `sub` on the typed navigate event", async () => {
    const fake = makeFakeWindow();
    mocks.findSettingsWindow.mockReturnValue(fake);

    await bus.dispatch("settings:open", { page: "ai", sub: "kimi" }, { principal: "ipc" });

    expect(fake.webContents.send).toHaveBeenCalledWith("events:settings:navigate", {
      page: "ai",
      sub: "kimi"
    });
  });

  // An unknown sub never blocks opening Settings: the page's hub opens and
  // the stale link is logged. Covers a renamed/unknown screen, a sub on a
  // page that has none, a non-string, and a sub with no page at all.
  test.each([
    { req: { page: "ai", sub: "claude" }, hash: "page=ai", event: { page: "ai" } },
    { req: { page: "hotkeys", sub: "codex" }, hash: "page=hotkeys", event: { page: "hotkeys" } },
    { req: { page: "ai", sub: 42 }, hash: "page=ai", event: { page: "ai" } },
    { req: { page: "ai", sub: "codex&page=developer" }, hash: "page=ai", event: { page: "ai" } },
    { req: { sub: "codex" }, hash: undefined, event: undefined }
  ])("drops an unknown sub and opens the hub: $req", async ({ req, hash, event }) => {
    mocks.findSettingsWindow.mockReturnValue(null);
    mocks.createSettingsWindow.mockReturnValue(makeFakeWindow());

    const created = await bus.dispatch(
      "settings:open",
      req as unknown as Record<string, never>,
      { principal: "ipc" }
    );

    expect(created.ok).toBe(true);
    expect(mocks.createSettingsWindow).toHaveBeenCalledWith(hash, {});
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      "settings:open: ignoring unknown sub; opening the page's hub",
      expect.objectContaining({ page: (req as { page?: string }).page ?? null })
    );

    const fake = makeFakeWindow();
    mocks.findSettingsWindow.mockReturnValue(fake);
    const navigated = await bus.dispatch(
      "settings:open",
      req as unknown as Record<string, never>,
      { principal: "ipc" }
    );

    expect(navigated.ok).toBe(true);
    if (event === undefined) {
      expect(fake.webContents.send).not.toHaveBeenCalled();
    } else {
      expect(fake.webContents.send).toHaveBeenCalledWith("events:settings:navigate", event);
    }
  });

  test("rejects unknown `page` with kind=validation, code=invalid_page", async () => {
    const fake = makeFakeWindow();
    mocks.findSettingsWindow.mockReturnValue(fake);

    const result = await bus.dispatch(
      "settings:open",
      // Intentionally bypass the type guard — the bus passes JSON through.
      { page: "not-a-page" } as unknown as Record<string, never>,
      { principal: "ipc" }
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("invalid_page");
    // No event fired for the rejected request.
    expect(fake.webContents.send).not.toHaveBeenCalled();
  });
});

describe("settings:* validation", () => {
  test("settings:write rejects null over a non-nullable string field", async () => {
    const result = await bus.dispatch(
      "settings:write",
      // pinnedPath is `string`, not `string | null` — null is rejected.
      { codex: { pinnedPath: null } } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("invalid_codex_pinnedPath");
  });

  test("settings:write rejects an invalid codex.mode literal", async () => {
    const result = await bus.dispatch(
      "settings:write",
      { codex: { mode: "bogus" } } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("invalid_codex_mode");
  });

  test("settings:write accepts newer Codex model ids", async () => {
    const result = await bus.dispatch(
      "settings:write",
      { codex: { captionModel: "gpt-5.5" } } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.value.codex.captionModel).toBe("gpt-5.5");
  });

  test("settings:write rejects an invalid codex.captionModel shape", async () => {
    const result = await bus.dispatch(
      "settings:write",
      { codex: { captionModel: "" } } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("invalid_codex_captionModel");
  });

  test("settings:write rejects non-boolean ai.enabled", async () => {
    const result = await bus.dispatch(
      "settings:write",
      { ai: { enabled: "yes" } } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("invalid_ai_enabled");
  });

  test.each([
    { burst: 0, perMinute: 10 },
    { burst: 20, perMinute: 601 },
    { burst: 2.5, perMinute: 10 },
    { burst: 20 },
    "fast"
  ])("settings:write rejects an out-of-range ai.enrichmentRateLimit %j", async (enrichmentRateLimit) => {
    const result = await bus.dispatch(
      "settings:write",
      { ai: { enrichmentRateLimit } } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("invalid_ai_enrichmentRateLimit");
  });

  test("settings:write accepts an ai.enrichmentRateLimit and null to clear it", async () => {
    const set = await bus.dispatch(
      "settings:write",
      { ai: { enrichmentRateLimit: { burst: 60, perMinute: 120 } } },
      { principal: "ipc" }
    );
    expect(set.ok).toBe(true);
    if (!set.ok) throw new Error("unreachable");
    expect(set.value.ai.enrichmentRateLimit).toEqual({ burst: 60, perMinute: 120 });
    const cleared = await bus.dispatch("settings:write", { ai: { enrichmentRateLimit: null } }, { principal: "ipc" });
    expect(cleared.ok && cleared.value.ai.enrichmentRateLimit).toBeNull();
  });

  test("settings:write rejects non-boolean general.launchAtLogin", async () => {
    const result = await bus.dispatch(
      "settings:write",
      { general: { launchAtLogin: "yes" } } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("invalid_general_launchAtLogin");
  });

  test("settings:write accepts a boolean general.launchAtLogin", async () => {
    const result = await bus.dispatch(
      "settings:write",
      { general: { launchAtLogin: true } },
      { principal: "ipc" }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.value.general.launchAtLogin).toBe(true);
  });

  test("settings:write accepts a valid ai.defaults per-surface patch", async () => {
    const result = await bus.dispatch(
      "settings:write",
      {
        ai: {
          defaults: {
            // `provider` is a backend selector for EVERY surface now —
            // chat surfaces and enrichment alike ("codex" / "acp:<known>").
            libraryChat: { provider: "acp:gemini", model: "gpt-5.5", reasoning: "high" },
            enrichment: { provider: "acp:qwen", model: "gpt-5.4-mini" }
          }
        }
      } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.value.ai.defaults.libraryChat).toEqual({
      provider: "acp:gemini",
      model: "gpt-5.5",
      reasoning: "high"
    });
    expect(result.value.ai.defaults.enrichment.provider).toBe("acp:qwen");
  });

  test("settings:write rejects a free-text (non-backend) enrichment provider", async () => {
    const result = await bus.dispatch(
      "settings:write",
      {
        ai: { defaults: { enrichment: { provider: "openai" } } }
      } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("invalid_ai_defaults_enrichment_provider");
  });

  test("settings:write accepts codex / empty chat-surface provider", async () => {
    const result = await bus.dispatch(
      "settings:write",
      {
        ai: { defaults: { sizzleChat: { provider: "codex" }, libraryChat: { provider: "" } } }
      } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.value.ai.defaults.sizzleChat.provider).toBe("codex");
    // Empty string clears the field back to the Codex default.
    expect(result.value.ai.defaults.libraryChat.provider).toBeUndefined();
  });

  test("settings:write rejects an unknown acp: chat-surface provider", async () => {
    const result = await bus.dispatch(
      "settings:write",
      {
        ai: { defaults: { libraryChat: { provider: "acp:bogus" } } }
      } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("invalid_ai_defaults_libraryChat_provider");
  });

  test("settings:write rejects a free-text chat-surface provider", async () => {
    const result = await bus.dispatch(
      "settings:write",
      {
        ai: { defaults: { sizzleChat: { provider: "openai" } } }
      } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("invalid_ai_defaults_sizzleChat_provider");
  });

  test("settings:write rejects an invalid ai.defaults reasoning", async () => {
    const result = await bus.dispatch(
      "settings:write",
      {
        ai: { defaults: { sizzleChat: { reasoning: "not an effort!" } } }
      } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("invalid_ai_defaults_sizzleChat_reasoning");
  });

  test("settings:write rejects an unknown ai.defaults surface", async () => {
    const result = await bus.dispatch(
      "settings:write",
      {
        ai: { defaults: { bogusSurface: { model: "gpt-5.5" } } }
      } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("invalid_ai_defaults_surface");
  });

  test("settings:write rejects a malformed ai.defaults model token", async () => {
    const result = await bus.dispatch(
      "settings:write",
      {
        ai: { defaults: { enrichment: { model: "has spaces!" } } }
      } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("invalid_ai_defaults_enrichment_model");
  });

  test("settings:write accepts the empty-string clear sentinel for ai.defaults reasoning", async () => {
    const result = await bus.dispatch(
      "settings:write",
      {
        ai: { defaults: { libraryChat: { reasoning: "" } } }
      } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(true);
  });

  test("settings:write accepts recognized ai.acp.enabledAgentIds", async () => {
    const result = await bus.dispatch(
      "settings:write",
      {
        ai: { acp: { enabledAgentIds: ["kimi", "qwen"] } }
      } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.value.ai.acp.enabledAgentIds).toEqual(["kimi", "qwen"]);
  });

  test("settings:write accepts an empty ai.acp.enabledAgentIds (clear)", async () => {
    const result = await bus.dispatch(
      "settings:write",
      {
        ai: { acp: { enabledAgentIds: [] } }
      } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(true);
  });

  test("settings:write rejects an unknown ai.acp agent id", async () => {
    const result = await bus.dispatch(
      "settings:write",
      {
        ai: { acp: { enabledAgentIds: ["kimi", "bogus"] } }
      } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("invalid_ai_acp_agent_id");
  });

  test("settings:write rejects a non-array ai.acp.enabledAgentIds", async () => {
    const result = await bus.dispatch(
      "settings:write",
      {
        ai: { acp: { enabledAgentIds: "kimi" } }
      } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("invalid_ai_acp_enabledAgentIds");
  });

  test("settings:write accepts an ai.acp.agents per-agent preference", async () => {
    const result = await bus.dispatch(
      "settings:write",
      {
        ai: { acp: { agents: { qwen: { selectedPath: "/nvm/qwen" } } } }
      } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.value.ai.acp.agents).toEqual({ qwen: { selectedPath: "/nvm/qwen" } });
  });

  test("settings:write rejects an unknown agent id in ai.acp.agents", async () => {
    const result = await bus.dispatch(
      "settings:write",
      {
        ai: { acp: { agents: { bogus: { overridePath: "/x" } } } }
      } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("invalid_ai_acp_agent_id");
  });

  test("settings:write rejects a non-string ai.acp.agents path leaf", async () => {
    const result = await bus.dispatch(
      "settings:write",
      {
        ai: { acp: { agents: { qwen: { overridePath: 42 } } } }
      } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("invalid_ai_acp_agent_pref");
  });

  test("settings:refreshCodexDiscovery rejects non-boolean force", async () => {
    const result = await bus.dispatch(
      "settings:refreshCodexDiscovery",
      { force: "truthy" } as unknown as { force?: boolean },
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("invalid_force");
  });

  test("E2E suppresses automatic Codex discovery but permits an explicit forced probe", async () => {
    const originalE2E = process.env.PWRSNAP_E2E;
    const { DesktopSettingsStore } = await import(
      "../../settings/desktop-settings-store"
    );
    const explicitSnapshot = {
      candidates: [],
      resolvedPath: null,
      auth: null,
      refreshedAt: "2026-08-03T00:00:00.000Z"
    };
    const discovery = vi
      .spyOn(
        DesktopSettingsStore.prototype,
        "refreshCodexDiscoveryForUserRequest"
      )
      .mockResolvedValue(explicitSnapshot);

    process.env.PWRSNAP_E2E = "1";
    try {
      const automatic = await bus.dispatch(
        "settings:refreshCodexDiscovery",
        { force: false },
        { principal: "ipc" }
      );
      expect(automatic.ok).toBe(true);
      if (!automatic.ok) throw new Error("unreachable");
      expect(automatic.value).toMatchObject({
        candidates: [],
        resolvedPath: null,
        auth: null
      });
      expect(discovery).not.toHaveBeenCalled();

      const explicit = await bus.dispatch(
        "settings:refreshCodexDiscovery",
        { force: true },
        { principal: "ipc" }
      );
      expect(explicit).toEqual({ ok: true, value: explicitSnapshot });
      expect(discovery).toHaveBeenCalledOnce();
      expect(discovery).toHaveBeenCalledWith();
    } finally {
      discovery.mockRestore();
      if (originalE2E === undefined) delete process.env.PWRSNAP_E2E;
      else process.env.PWRSNAP_E2E = originalE2E;
    }
  });

  test("settings:replaceSecret rejects unknown secret name", async () => {
    const result = await bus.dispatch(
      "settings:replaceSecret",
      { name: "bogusKey", value: "x" } as unknown as {
        name: "openaiApiKey";
        value: string;
      },
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("invalid_secret_name");
  });

  test("settings:replaceSecret rejects an oversized value", async () => {
    const huge = "x".repeat(70_000);
    const result = await bus.dispatch(
      "settings:replaceSecret",
      { name: "openaiApiKey", value: huge },
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("secret_too_large");
  });

  test("settings:replaceSecret rejects empty value (route through clearSecret)", async () => {
    const result = await bus.dispatch(
      "settings:replaceSecret",
      { name: "openaiApiKey", value: "" },
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("empty_secret");
  });

  test("settings:write rejects an unrecognizable hotkey accelerator shape", async () => {
    // "garbage" has no `+`, no modifier, no recognizable key token —
    // exactly what the shape regex is meant to catch before it lands
    // on disk and a future `globalShortcut.register(...)` returns false.
    const result = await bus.dispatch(
      "settings:write",
      { hotkeys: { quickCapture: "garbage" } } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("invalid_hotkey_shape");
  });

  test("settings:write accepts the empty-string `unbound` sentinel for a hotkey", async () => {
    // "" is the canonical "unbound" sentinel — the dynamic registrar
    // skips it. Validation must let it through; the prior failing test
    // for "garbage" proves the shape regex doesn't fall through to
    // accept everything.
    const result = await bus.dispatch(
      "settings:write",
      { hotkeys: { region: "" } } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(true);
  });

  test("settings:write rejects a hotkey value that's a non-string (number)", async () => {
    const result = await bus.dispatch(
      "settings:write",
      { hotkeys: { videoCapture: 42 } } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("invalid_hotkey");
  });

  test("settings:write validates the newer hotkey keys (reshowFloatOver)", async () => {
    // The validator loops a fixed key list — make sure the keys added
    // alongside the capture-mode + re-show hotkeys are actually covered.
    const bad = await bus.dispatch(
      "settings:write",
      { hotkeys: { reshowFloatOver: 42 } } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(bad.ok).toBe(false);
    if (bad.ok) throw new Error("unreachable");
    expect(bad.error.code).toBe("invalid_hotkey");

    const good = await bus.dispatch(
      "settings:write",
      { hotkeys: { reshowFloatOver: "CommandOrControl+Alt+Shift+F" } } as unknown as Record<
        string,
        never
      >,
      { principal: "ipc" }
    );
    expect(good.ok).toBe(true);
  });

  test("settings:write validates the newer hotkey keys (openLibrary)", async () => {
    // `openLibrary` is the newest entry in the validator's fixed key
    // list; without it the loop would wave through any garbage the
    // renderer sent for the Open Library binding.
    const bad = await bus.dispatch(
      "settings:write",
      { hotkeys: { openLibrary: "garbage" } } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(bad.ok).toBe(false);
    if (bad.ok) throw new Error("unreachable");
    expect(bad.error.code).toBe("invalid_hotkey_shape");

    const good = await bus.dispatch(
      "settings:write",
      { hotkeys: { openLibrary: "CommandOrControl+Alt+Shift+L" } } as unknown as Record<
        string,
        never
      >,
      { principal: "ipc" }
    );
    expect(good.ok).toBe(true);
  });

  test("settings:write rejects an invalid filename timestamp zone", async () => {
    const result = await bus.dispatch(
      "settings:write",
      { storage: { filenameTimestampZone: "localish" } } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("invalid_storage_filenameTimestampZone");
  });

  test("settings:write accepts UTC filename timestamps", async () => {
    const result = await bus.dispatch(
      "settings:write",
      { storage: { filenameTimestampZone: "utc" } },
      { principal: "ipc" }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.value.storage.filenameTimestampZone).toBe("utc");
  });

  test("settings:write validates captures location and keeps it main-owned", async () => {
    const bad = await bus.dispatch(
      "settings:write",
      { storage: { capturesLocation: "desktop" } } as unknown as Record<string, never>,
      { principal: "ipc" }
    );
    expect(bad.ok).toBe(false);
    if (bad.ok) throw new Error("unreachable");
    expect(bad.error.code).toBe("invalid_storage_capturesLocation");

    const blocked = await bus.dispatch(
      "settings:write",
      { storage: { capturesLocation: "home" } },
      { principal: "ipc" }
    );
    expect(blocked.ok).toBe(false);
    if (blocked.ok) throw new Error("unreachable");
    expect(blocked.error.code).toBe("captures_location_main_owned");

    const good = await bus.dispatch(
      "settings:write",
      { storage: { capturesLocation: "home" } },
      { principal: "bridge" }
    );
    expect(good.ok).toBe(true);
    if (!good.ok) throw new Error("unreachable");
    expect(good.value.storage.capturesLocation).toBe("home");
  });

  test("settings:clearSecret rejects unknown secret name", async () => {
    const result = await bus.dispatch(
      "settings:clearSecret",
      { name: "bogusKey" } as unknown as { name: "openaiApiKey" },
      { principal: "ipc" }
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error.code).toBe("invalid_secret_name");
  });
});

// Integration: drive the full settings:write → events:settings:changed →
// settings:read loop through the real bus + a tmpdir-backed
// DesktopSettingsService. We inject via the `__setSettingsServicesForTests`
// seam so the lazy-init code path doesn't try to call `app.getPath`
// through the partial mock above.
describe("settings:read + settings:write round-trip (integration)", () => {
  test("Settings re-arms a pending install and persists explicit enable and disable decisions", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { DesktopSettingsStore } = await import("../../settings/desktop-settings-store");
    const { DesktopSecretStore } = await import("../../settings/desktop-secret-store");
    const { __setSettingsServicesForTests } = await import("../settings-handlers");
    const dir = await mkdtemp(join(tmpdir(), "pwrsnap-snapping-"));
    const store = () => new DesktopSettingsStore({ filePath: join(dir, "settings.json") });
    const service = store();
    const secrets = new DesktopSecretStore({ filePath: join(dir, "secrets.bin") });
    __setSettingsServicesForTests({ service, secrets });
    mocks.findSettingsWindow.mockReturnValue({ id: 12 });
    try {
      await service.write({ recording: { windowSnappingPrompted: true } });
      for (const [action, status, finished] of [
        ["status", "pending-login", true],
        ["install", "error", true],
        ["install", "pending-login", false],
        ["status", "disabled", false],
        ["enable", "error", false],
        ["enable", "ready", true],
        // After a reinstall, GNOME can enable the extension outside PwrSnap.
        ["install", "pending-login", false],
        ["status", "ready", false],
        ["disable", "disabled", true]
      ] as const) {
        mocks.setupPicker.mockResolvedValueOnce(status);
        const result = await bus.dispatch("settings:gnomePicker", { action }, { principal: "ipc", sourceWindowId: 12 });
        expect(result).toEqual({ ok: true, value: status });
        expect((await store().read()).recording.windowSnappingPrompted).toBe(finished);
      }
    } finally {
      mocks.findSettingsWindow.mockReset();
      __setSettingsServicesForTests({ service: null, secrets: null });
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("catalog migration broadcasts committed defaults once to settings listeners", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { DesktopSettingsStore } = await import("../../settings/desktop-settings-store");
    const { DesktopSecretStore } = await import("../../settings/desktop-secret-store");
    const { __setSettingsServicesForTests, reconcileCodexModelDefaults, onSettingsChanged } =
      await import("../settings-handlers");
    const dir = await mkdtemp(join(tmpdir(), "pwrsnap-codex-default-broadcast-"));
    const service = new DesktopSettingsStore({ filePath: join(dir, "settings.json") });
    const secrets = new DesktopSecretStore({ filePath: join(dir, "secrets.bin") });
    // An explicit choice migrates; the managed default (unset) never does.
    await service.write({ ai: { defaults: { enrichment: { model: "gpt-5.6-luna" } } } });
    __setSettingsServicesForTests({ service, secrets });
    const listener = vi.fn();
    const unsubscribe = onSettingsChanged(listener);
    try {
      const models = [{ id: "gpt-6-luna", model: "gpt-6-luna", displayName: "GPT-6-Luna",
        description: "", hidden: false, inputModalities: ["text", "image"] as ("text" | "image")[],
        defaultServiceTier: null, isDefault: true }];
      const result = await reconcileCodexModelDefaults(models, { command: "codex", profile: "" });
      expect(result.ai.defaults.enrichment.model).toBe("gpt-6-luna");
      expect(listener).toHaveBeenCalledExactlyOnceWith(result);
      await reconcileCodexModelDefaults(models, { command: "codex", profile: "" });
      expect(listener).toHaveBeenCalledTimes(1);
      const read = await bus.dispatch("settings:read", {}, { principal: "ipc" });
      expect(read.ok && read.value.ai.defaults.enrichment.model).toBe("gpt-6-luna");
    } finally {
      unsubscribe();
      __setSettingsServicesForTests({ service: null, secrets: null });
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("repeated settings and export-strategy reads share one disk hydration", async () => {
    const { DesktopSettingsService, defaultSettings } = await import(
      "../../settings/desktop-settings-service"
    );
    const { DesktopSecretStore } = await import(
      "../../settings/desktop-secret-store"
    );
    const {
      __setSettingsServicesForTests,
      getActiveExportStrategy
    } = await import("../settings-handlers");
    const readTextFile = vi.fn(async () => JSON.stringify(defaultSettings()));
    const service = new DesktopSettingsService({
      filePath: "/tmp/pwrsnap-settings-handler-store/settings.json",
      readTextFile
    });
    const secrets = new DesktopSecretStore({
      filePath: "/tmp/pwrsnap-settings-handler-store/secrets.bin"
    });
    __setSettingsServicesForTests({ service, secrets });

    const [first, second, strategyA, strategyB] = await Promise.all([
      bus.dispatch("settings:read", {}, { principal: "ipc" }),
      bus.dispatch("settings:read", {}, { principal: "ipc" }),
      getActiveExportStrategy(),
      getActiveExportStrategy()
    ]);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(strategyA).toBe(strategyB);
    expect(readTextFile).toHaveBeenCalledTimes(1);

    __setSettingsServicesForTests({ service: null, secrets: null });
  });

  test("write → read returns the patched value; broadcast fires", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = await mkdtemp(path.join(tmpdir(), "pwrsnap-settings-handlers-"));
    const { DesktopSettingsService } = await import(
      "../../settings/desktop-settings-service"
    );
    const { DesktopSecretStore } = await import(
      "../../settings/desktop-secret-store"
    );
    const { __setSettingsServicesForTests } = await import("../settings-handlers");
    const service = new DesktopSettingsService({
      filePath: path.join(dir, "settings.json")
    });
    const secrets = new DesktopSecretStore({
      filePath: path.join(dir, "secrets.bin")
    });
    __setSettingsServicesForTests({ service, secrets });
    const pinnedPath =
      process.platform === "win32" ? String.raw`C:\tools\codex.exe` : "/opt/codex";

    // BrowserWindow.getAllWindows() returns [] in our mock, so the
    // broadcast loop is a no-op — that's fine for asserting handler
    // behavior. We assert on the merged Settings the handler returned.
    const writeRes = await bus.dispatch(
      "settings:write",
      { codex: { mode: "pinned", pinnedPath } },
      { principal: "ipc" }
    );
    expect(writeRes.ok).toBe(true);
    if (!writeRes.ok) throw new Error("unreachable");
    expect(writeRes.value.codex.mode).toBe("pinned");
    expect(writeRes.value.codex.pinnedPath).toBe(pinnedPath);

    const readRes = await bus.dispatch("settings:read", {}, { principal: "ipc" });
    expect(readRes.ok).toBe(true);
    if (!readRes.ok) throw new Error("unreachable");
    expect(readRes.value.codex.mode).toBe("pinned");
    expect(readRes.value.codex.pinnedPath).toBe(pinnedPath);
    // Unmentioned fields stay at defaults
    expect(readRes.value.ai.enabled).toBe(false);

    const aliasWrite = await bus.dispatch(
      "settings:write",
      { hotkeys: { region: "Ctrl+Alt+R" } },
      { principal: "ipc" }
    );
    expect(aliasWrite.ok).toBe(true);
    if (!aliasWrite.ok) throw new Error("unreachable");
    expect(aliasWrite.value.hotkeys.region).toBe("Control+Alt+R");
    expect((await service.read()).hotkeys.region).toBe("Control+Alt+R");

    __setSettingsServicesForTests({ service: null, secrets: null });
  });

  test("Windows settings:write accepts and canonically persists AltGr and numpad keys", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = await mkdtemp(path.join(tmpdir(), "pwrsnap-hotkey-grammar-"));
    const { DesktopSettingsService } = await import(
      "../../settings/desktop-settings-service"
    );
    const { DesktopSecretStore } = await import(
      "../../settings/desktop-secret-store"
    );
    const {
      __setHotkeyRegistrationManagerForTests,
      __setSettingsServicesForTests,
      __setShortcutPlatformForTests,
      onSettingsChanged
    } = await import("../settings-handlers");
    const service = new DesktopSettingsService({
      filePath: path.join(dir, "settings.json"),
      shortcutPlatform: "win32"
    });
    const secrets = new DesktopSecretStore({
      filePath: path.join(dir, "secrets.bin")
    });
    __setSettingsServicesForTests({ service, secrets });
    __setHotkeyRegistrationManagerForTests(null);
    __setShortcutPlatformForTests("win32");
    const listener = vi.fn();
    const unsubscribe = onSettingsChanged(listener);

    const altGr = await bus.dispatch(
      "settings:write",
      { hotkeys: { region: "AltGr+Q" } },
      { principal: "ipc" }
    );
    const num0 = await bus.dispatch(
      "settings:write",
      { hotkeys: { fullScreen: "Ctrl+Num0" } },
      { principal: "ipc" }
    );
    const numAdd = await bus.dispatch(
      "settings:write",
      { hotkeys: { allScreens: "Control+NumAdd" } },
      { principal: "ipc" }
    );
    const defaultAlias = await bus.dispatch(
      "settings:write",
      { hotkeys: { quickCapture: "CommandOrControl+Shift+C" } },
      { principal: "ipc" }
    );

    expect(altGr.ok).toBe(true);
    expect(num0.ok).toBe(true);
    expect(numAdd.ok).toBe(true);
    expect(defaultAlias.ok).toBe(true);
    if (!altGr.ok || !num0.ok || !numAdd.ok || !defaultAlias.ok) {
      throw new Error("unreachable");
    }
    expect(altGr.value.hotkeys.region).toBe("AltGr+Q");
    expect(num0.value.hotkeys.fullScreen).toBe("Control+num0");
    expect(numAdd.value.hotkeys.allScreens).toBe("Control+numadd");
    const persisted = await service.read();
    expect(persisted.hotkeys).toMatchObject({
      region: "AltGr+Q",
      fullScreen: "Control+num0",
      allScreens: "Control+numadd",
      quickCapture: "Control+Shift+C"
    });
    expect(
      acceleratorsAreEquivalent(
        persisted.hotkeys.quickCapture,
        defaultHotkeysForPlatform("win32").quickCapture,
        "win32"
      )
    ).toBe(true);
    expect(listener).toHaveBeenCalledTimes(4);

    unsubscribe();
    __setShortcutPlatformForTests(null);
    __setSettingsServicesForTests({ service: null, secrets: null });
  });

  test("Windows settings:write rejects invalid shortcut tokens without persistence or broadcast", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = await mkdtemp(path.join(tmpdir(), "pwrsnap-hotkey-invalid-"));
    const { DesktopSettingsService } = await import(
      "../../settings/desktop-settings-service"
    );
    const { DesktopSecretStore } = await import(
      "../../settings/desktop-secret-store"
    );
    const {
      __setHotkeyRegistrationManagerForTests,
      __setSettingsServicesForTests,
      __setShortcutPlatformForTests,
      onSettingsChanged
    } = await import("../settings-handlers");
    const service = new DesktopSettingsService({
      filePath: path.join(dir, "settings.json")
    });
    const secrets = new DesktopSecretStore({
      filePath: path.join(dir, "secrets.bin")
    });
    await service.write({ hotkeys: { region: "Control+Alt+R" } });
    __setSettingsServicesForTests({ service, secrets });
    __setHotkeyRegistrationManagerForTests(null);
    __setShortcutPlatformForTests("win32");
    const listener = vi.fn();
    const unsubscribe = onSettingsChanged(listener);

    for (const accelerator of [
      "Control++",
      "Control+NumPlus",
      "AltGr+Control+Q",
      "Command+Shift+C",
      "Super+Command+C"
    ]) {
      const result = await bus.dispatch(
        "settings:write",
        { hotkeys: { region: accelerator } },
        { principal: "ipc" }
      );
      expect(result.ok, accelerator).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.error).toMatchObject({
        kind: "validation",
        code: "invalid_hotkey_shape"
      });
      expect(result.error.message).toContain("Windows");
      expect(result.error.message).not.toContain("win32");
      expect(result.error.message).not.toMatch(/Cmd|Command|⌘|Super/);
    }

    expect((await service.read()).hotkeys.region).toBe("Control+Alt+R");
    expect(listener).not.toHaveBeenCalled();

    unsubscribe();
    __setShortcutPlatformForTests(null);
    __setSettingsServicesForTests({ service: null, secrets: null });
  });

  test("taken hotkey preserves the prior live binding and disk state with no event", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = await mkdtemp(path.join(tmpdir(), "pwrsnap-hotkey-handler-"));
    const { DesktopSettingsService } = await import(
      "../../settings/desktop-settings-service"
    );
    const { DesktopSecretStore } = await import(
      "../../settings/desktop-secret-store"
    );
    const { HotkeyRegistrationManager } = await import(
      "../../hotkeys/hotkey-registration-manager"
    );
    const {
      __setHotkeyRegistrationManagerForTests,
      __setSettingsServicesForTests,
      onSettingsChanged
    } = await import("../settings-handlers");
    const service = new DesktopSettingsService({
      filePath: path.join(dir, "settings.json")
    });
    const secrets = new DesktopSecretStore({
      filePath: path.join(dir, "secrets.bin")
    });
    await service.write({ hotkeys: { quickCapture: "Control+Alt+R" } });
    const live = new Map<string, () => void>();
    const register = vi.fn((accelerator: string, callback: () => void) => {
      if (accelerator === "Control+Shift+C" || live.has(accelerator)) return false;
      live.set(accelerator, callback);
      return true;
    });
    const unregister = vi.fn((accelerator: string) => {
      live.delete(accelerator);
    });
    const manager = new HotkeyRegistrationManager({
      platform: "win32",
      registrar: { register, unregister, isRegistered: (accelerator) => live.has(accelerator) },
      callbackFor: () => vi.fn(),
      logger: { warn: vi.fn(), error: vi.fn() }
    });
    manager.initialize((await service.read()).hotkeys);
    __setSettingsServicesForTests({ service, secrets });
    __setHotkeyRegistrationManagerForTests(manager);
    const listener = vi.fn();
    const unsubscribe = onSettingsChanged(listener);

    const result = await bus.dispatch(
      "settings:write",
      { hotkeys: { quickCapture: "Control+Shift+C" } },
      { principal: "ipc" }
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error).toMatchObject({
      kind: "settings",
      code: "hotkey_unavailable"
    });
    expect((await service.read()).hotkeys.quickCapture).toBe("Control+Alt+R");
    expect(live.has("Control+Alt+R")).toBe(true);
    expect(live.has("Control+Shift+C")).toBe(false);
    expect(listener).not.toHaveBeenCalled();
    expect(register).toHaveBeenCalledWith("Control+Shift+C", expect.any(Function));

    unsubscribe();
    __setHotkeyRegistrationManagerForTests(null);
    __setSettingsServicesForTests({ service: null, secrets: null });
  });

  test("boot status preserves a taken binding and Retry activates only it after release", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = await mkdtemp(path.join(tmpdir(), "pwrsnap-hotkey-status-"));
    const { DesktopSettingsService } = await import(
      "../../settings/desktop-settings-service"
    );
    const { DesktopSecretStore } = await import(
      "../../settings/desktop-secret-store"
    );
    const { HotkeyRegistrationManager } = await import(
      "../../hotkeys/hotkey-registration-manager"
    );
    const {
      __setHotkeyRegistrationManagerForTests,
      __setSettingsServicesForTests,
      onSettingsChanged
    } = await import("../settings-handlers");
    const service = new DesktopSettingsService({
      filePath: path.join(dir, "settings.json")
    });
    const secrets = new DesktopSecretStore({
      filePath: path.join(dir, "secrets.bin")
    });
    await service.write({
      hotkeys: {
        quickCapture: "Control+Shift+C",
        region: "Control+Alt+R"
      }
    });
    const live = new Map<string, () => void>();
    const unavailable = new Set(["Control+Shift+C"]);
    const register = vi.fn((accelerator: string, callback: () => void) => {
      if (unavailable.has(accelerator) || live.has(accelerator)) return false;
      live.set(accelerator, callback);
      return true;
    });
    const unregister = vi.fn((accelerator: string) => {
      live.delete(accelerator);
    });
    const manager = new HotkeyRegistrationManager({
      platform: "win32",
      registrar: { register, unregister, isRegistered: (accelerator) => live.has(accelerator) },
      callbackFor: () => vi.fn(),
      logger: { warn: vi.fn(), error: vi.fn() }
    });
    manager.initialize((await service.read()).hotkeys);
    __setSettingsServicesForTests({ service, secrets });
    __setHotkeyRegistrationManagerForTests(manager);
    const listener = vi.fn();
    const unsubscribe = onSettingsChanged(listener);

    const bootStatus = await bus.dispatch(
      "settings:hotkeyStatus",
      {},
      { principal: "ipc" }
    );

    expect(bootStatus.ok).toBe(true);
    if (!bootStatus.ok) throw new Error("unreachable");
    expect(bootStatus.value.quickCapture).toMatchObject({
      accelerator: "Control+Shift+C",
      state: "inactive",
      failure: { code: "unavailable" }
    });
    expect(bootStatus.value.region).toMatchObject({
      accelerator: "Control+Alt+R",
      state: "active",
      failure: null
    });
    expect((await service.read()).hotkeys.quickCapture).toBe("Control+Shift+C");

    const liveBeforeRetry = new Map(live);
    unavailable.delete("Control+Shift+C");
    const retry = await bus.dispatch(
      "settings:retryHotkey",
      { key: "quickCapture" },
      { principal: "ipc" }
    );

    expect(retry.ok).toBe(true);
    if (!retry.ok) throw new Error("unreachable");
    expect(retry.value.quickCapture).toMatchObject({
      accelerator: "Control+Shift+C",
      state: "active",
      failure: null
    });
    expect(retry.value.region.state).toBe("active");
    for (const [accelerator, callback] of liveBeforeRetry) {
      expect(live.get(accelerator)).toBe(callback);
    }
    expect(live.has("Control+Shift+C")).toBe(true);
    expect(live.size).toBe(liveBeforeRetry.size + 1);
    expect(unregister).not.toHaveBeenCalled();
    expect((await service.read()).hotkeys.quickCapture).toBe("Control+Shift+C");
    expect(listener).not.toHaveBeenCalled();

    unsubscribe();
    __setHotkeyRegistrationManagerForTests(null);
    __setSettingsServicesForTests({ service: null, secrets: null });
  });

  test("settings:retryHotkey rejects an unknown runtime key", async () => {
    const result = await bus.dispatch(
      "settings:retryHotkey",
      { key: "future-but-not-yet-declared" } as never,
      { principal: "ipc" }
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error).toMatchObject({
      kind: "validation",
      code: "invalid_hotkey_key"
    });
  });

  test("Retry waits for an in-flight atomic settings write and cannot create a ghost binding", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = await mkdtemp(path.join(tmpdir(), "pwrsnap-hotkey-retry-race-"));
    const { DesktopSettingsService } = await import(
      "../../settings/desktop-settings-service"
    );
    const { DesktopSecretStore } = await import(
      "../../settings/desktop-secret-store"
    );
    const { HotkeyRegistrationManager } = await import(
      "../../hotkeys/hotkey-registration-manager"
    );
    const {
      __setHotkeyRegistrationManagerForTests,
      __setSettingsServicesForTests,
      onSettingsChanged
    } = await import("../settings-handlers");
    const atomicWriteEntered = deferredSignal();
    const releaseAtomicWrite = deferredSignal();

    class DeferredAtomicWriteService extends DesktopSettingsService {
      private armed = false;

      armNextAtomicWrite(): void {
        this.armed = true;
      }

      protected override async atomicWriteJson(value: Settings): Promise<void> {
        if (this.armed) {
          this.armed = false;
          atomicWriteEntered.resolve();
          await releaseAtomicWrite.promise;
        }
        await super.atomicWriteJson(value);
      }
    }

    const service = new DeferredAtomicWriteService({
      filePath: path.join(dir, "settings.json")
    });
    const secrets = new DesktopSecretStore({
      filePath: path.join(dir, "secrets.bin")
    });
    await service.write({
      hotkeys: {
        quickCapture: "Control+Shift+C",
        region: "Control+Alt+R"
      }
    });
    const live = new Map<string, () => void>();
    const unavailable = new Set(["Control+Shift+C"]);
    const register = vi.fn((accelerator: string, callback: () => void) => {
      if (unavailable.has(accelerator) || live.has(accelerator)) return false;
      live.set(accelerator, callback);
      return true;
    });
    const unregister = vi.fn((accelerator: string) => {
      live.delete(accelerator);
    });
    const manager = new HotkeyRegistrationManager({
      platform: "win32",
      registrar: { register, unregister, isRegistered: (accelerator) => live.has(accelerator) },
      callbackFor: () => vi.fn(),
      logger: { warn: vi.fn(), error: vi.fn() }
    });
    manager.initialize((await service.read()).hotkeys);
    const liveBeforeWrite = new Map(live);
    __setSettingsServicesForTests({ service, secrets });
    __setHotkeyRegistrationManagerForTests(manager);
    const listener = vi.fn();
    const unsubscribe = onSettingsChanged(listener);

    service.armNextAtomicWrite();
    const writePromise = bus.dispatch(
      "settings:write",
      { hotkeys: { quickCapture: "Control+Alt+X" } },
      { principal: "ipc" }
    );
    await atomicWriteEntered.promise;
    expect(live.has("Control+Alt+X")).toBe(true);

    unavailable.delete("Control+Shift+C");
    let retrySettled = false;
    const retryPromise = bus
      .dispatch(
        "settings:retryHotkey",
        { key: "quickCapture" },
        { principal: "ipc" }
      )
      .then((result) => {
        retrySettled = true;
        return result;
      });
    await Promise.resolve();
    await Promise.resolve();

    expect(retrySettled).toBe(false);
    expect(live.has("Control+Shift+C")).toBe(false);

    releaseAtomicWrite.resolve();
    const [write, retry] = await Promise.all([writePromise, retryPromise]);

    expect(write.ok).toBe(true);
    expect(retry.ok).toBe(true);
    if (!retry.ok) throw new Error("unreachable");
    expect(retry.value.quickCapture).toMatchObject({
      accelerator: "Control+Alt+X",
      state: "active",
      failure: null
    });
    expect(live.has("Control+Alt+X")).toBe(true);
    expect(live.has("Control+Shift+C")).toBe(false);
    expect(
      register.mock.calls.filter(([accelerator]) => accelerator === "Control+Shift+C")
    ).toHaveLength(1);
    for (const [accelerator, callback] of liveBeforeWrite) {
      expect(live.get(accelerator)).toBe(callback);
    }
    expect((await service.read()).hotkeys.quickCapture).toBe("Control+Alt+X");
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    __setHotkeyRegistrationManagerForTests(null);
    __setSettingsServicesForTests({ service: null, secrets: null });
  });

  test("disk failure rolls back a staged hotkey and keeps the prior live binding", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = await mkdtemp(path.join(tmpdir(), "pwrsnap-hotkey-disk-failure-"));
    const { DesktopSettingsService, defaultSettings } = await import(
      "../../settings/desktop-settings-service"
    );
    const { DesktopSecretStore } = await import(
      "../../settings/desktop-secret-store"
    );
    const { HotkeyRegistrationManager } = await import(
      "../../hotkeys/hotkey-registration-manager"
    );
    const {
      __setHotkeyRegistrationManagerForTests,
      __setSettingsServicesForTests
    } = await import("../settings-handlers");
    const live = new Map<string, () => void>();
    const register = vi.fn((accelerator: string, callback: () => void) => {
      if (live.has(accelerator)) return false;
      live.set(accelerator, callback);
      return true;
    });
    const unregister = vi.fn((accelerator: string) => {
      live.delete(accelerator);
    });
    const manager = new HotkeyRegistrationManager({
      platform: "win32",
      registrar: { register, unregister, isRegistered: (accelerator) => live.has(accelerator) },
      callbackFor: () => vi.fn(),
      logger: { warn: vi.fn(), error: vi.fn() }
    });
    manager.initialize(defaultSettings("win32").hotkeys);
    class FailingAtomicSettingsService extends DesktopSettingsService {
      protected override async atomicWriteJson(): Promise<void> {
        throw new Error("synthetic atomic settings write failure");
      }
    }
    const service = new FailingAtomicSettingsService({
      filePath: path.join(dir, "settings.json"),
      shortcutPlatform: "win32"
    });
    const secrets = new DesktopSecretStore({
      filePath: path.join(dir, "secrets.bin")
    });
    __setSettingsServicesForTests({ service, secrets });
    __setHotkeyRegistrationManagerForTests(manager);

    const result = await bus.dispatch(
      "settings:write",
      { hotkeys: { quickCapture: "Control+Alt+X" } },
      { principal: "ipc" }
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("write_failed");
    expect(live.has("Control+Shift+C")).toBe(true);
    expect(live.has("Control+Alt+X")).toBe(false);
    expect(unregister).toHaveBeenCalledWith("Control+Alt+X");

    __setHotkeyRegistrationManagerForTests(null);
    __setSettingsServicesForTests({ service: null, secrets: null });
  });

  test("localAgents:list + revoke manage grants without exposing tokens", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = await mkdtemp(path.join(tmpdir(), "pwrsnap-local-agents-handlers-"));
    const { DesktopSettingsService } = await import(
      "../../settings/desktop-settings-service"
    );
    const { DesktopSecretStore } = await import(
      "../../settings/desktop-secret-store"
    );
    const { LocalAgentGrantService } = await import(
      "../../local-agents/local-agent-grants"
    );
    const { __setSettingsServicesForTests } = await import("../settings-handlers");
    const service = new DesktopSettingsService({
      filePath: path.join(dir, "settings.json")
    });
    const secrets = new DesktopSecretStore({
      filePath: path.join(dir, "secrets.bin")
    });
    __setSettingsServicesForTests({ service, secrets });

    const grantService = new LocalAgentGrantService({
      settings: service,
      secrets,
      now: () => new Date("2026-06-07T12:00:00.000Z"),
      makeId: () => "lag_handler",
      makeToken: () => "pws_local_handler-token"
    });
    await grantService.createGrant({
      name: "PwrAgent",
      capabilities: ["library.read", "capture.composite.read"]
    });

    const list = await bus.dispatch("localAgents:list", {}, { principal: "ipc" });
    expect(list.ok).toBe(true);
    if (!list.ok) throw new Error("unreachable");
    expect(list.value.grants).toHaveLength(1);
    expect(list.value.roles.some((role) => role.id === "builtin.preview")).toBe(true);
    expect(list.value.listenerStatus).toEqual({ state: "off" });
    expect(JSON.stringify(list.value)).not.toContain("pws_local_handler-token");

    const createdRole = await bus.dispatch(
      "localAgents:roleCreate",
      {
        name: "Metadata + edit",
        description: "A custom role for handler coverage.",
        permissions: ["library.read", "capture.edit"],
        maxCaptureAgeDays: 7,
        budgets: {
          search: { limit: 50, windowSeconds: 86_400 },
          "preview.read": { limit: 200, windowSeconds: 86_400 },
          "original.read": { limit: 25, windowSeconds: 86_400 },
          edit: { limit: 25, windowSeconds: 86_400 },
          delete: { limit: 10, windowSeconds: 86_400 }
        }
      },
      { principal: "ipc" }
    );
    expect(createdRole.ok).toBe(true);
    if (!createdRole.ok) throw new Error("unreachable");
    const assigned = await bus.dispatch(
      "localAgents:assignRole",
      { sessionId: "lag_handler", roleId: createdRole.value.id },
      { principal: "ipc" }
    );
    expect(assigned.ok).toBe(true);
    if (!assigned.ok) throw new Error("unreachable");
    expect(assigned.value).toMatchObject({
      roleId: createdRole.value.id,
      capabilities: ["library.read", "capture.edit"]
    });

    const revoked = await bus.dispatch(
      "localAgents:revoke",
      { id: "lag_handler" },
      { principal: "ipc" }
    );
    expect(revoked.ok).toBe(true);
    if (!revoked.ok) throw new Error("unreachable");
    expect(revoked.value.revokedAt).not.toBeNull();

    __setSettingsServicesForTests({ service: null, secrets: null });
  });

  test("localAgents:remove deletes only revoked Sessions, and only for the app", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = await mkdtemp(path.join(tmpdir(), "pwrsnap-local-agents-remove-"));
    const { DesktopSettingsService } = await import(
      "../../settings/desktop-settings-service"
    );
    const { DesktopSecretStore } = await import("../../settings/desktop-secret-store");
    const { LocalAgentGrantService } = await import("../../local-agents/local-agent-grants");
    const { __setSettingsServicesForTests } = await import("../settings-handlers");
    const service = new DesktopSettingsService({ filePath: path.join(dir, "settings.json") });
    const secrets = new DesktopSecretStore({ filePath: path.join(dir, "secrets.bin") });
    __setSettingsServicesForTests({ service, secrets });
    let seq = 0;
    const grantService = new LocalAgentGrantService({
      settings: service,
      secrets,
      makeId: () => `lag_remove_${++seq}`
    });
    const kept = await grantService.createGrant({ name: "PwrAgent", capabilities: ["library.read"] });
    const old = await grantService.createGrant({ name: "PwrAgent old", capabilities: ["library.read"] });
    const older = await grantService.createGrant({ name: "PwrAgent older", capabilities: ["library.read"] });

    const active = await bus.dispatch("localAgents:remove", { id: kept.grant.id }, { principal: "ipc" });
    expect(active).toMatchObject({ ok: false, error: { code: "session_active" } });

    await bus.dispatch("localAgents:revoke", { id: old.grant.id }, { principal: "ipc" });
    await bus.dispatch("localAgents:revoke", { id: older.grant.id }, { principal: "ipc" });

    // An MCP agent cannot reach either verb, whatever its role.
    for (const name of ["localAgents:remove", "localAgents:removeRevoked"] as const) {
      const denied = await bus.dispatch(
        name,
        { id: old.grant.id } as never,
        { principal: "mcp", localAgent: { clientId: kept.grant.id, capabilities: ["library.read"] } }
      );
      expect(denied.ok).toBe(false);
    }
    expect((await grantService.list()).map((grant) => grant.id)).toHaveLength(3);

    const one = await bus.dispatch("localAgents:remove", { id: old.grant.id }, { principal: "ipc" });
    expect(one).toEqual({ ok: true, value: { removedIds: [old.grant.id] } });
    const rest = await bus.dispatch("localAgents:removeRevoked", {}, { principal: "ipc" });
    expect(rest).toEqual({ ok: true, value: { removedIds: [older.grant.id] } });
    expect((await grantService.list()).map((grant) => grant.id)).toEqual([kept.grant.id]);

    const empty = await bus.dispatch("localAgents:remove", { id: " " }, { principal: "ipc" });
    expect(empty).toMatchObject({ ok: false, error: { code: "invalid_local_agent_id" } });

    __setSettingsServicesForTests({ service: null, secrets: null });
  });
});
