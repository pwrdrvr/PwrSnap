import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { WINDOW_CHROME_STAGES, type WindowControlAction } from "@pwrsnap/shared";
import { RendererErrorBoundary } from "./RendererErrorBoundary";

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  vi.restoreAllMocks();
});

describe("RendererErrorBoundary", () => {
  test("reveals the log owned by the failing renderer process", async () => {
    const calls: string[] = [];
    Object.defineProperty(window, "pwrsnapApi", {
      configurable: true,
      value: {
        dispatch: async (name: string) => {
          calls.push(name);
          return { ok: true, value: undefined };
        },
        on: () => () => undefined
      }
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const Broken = (): never => {
      throw new Error("renderer broke");
    };
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        createElement(
          RendererErrorBoundary,
          { stage: "tray", children: createElement(Broken) }
        )
      );
    });
    const button = Array.from(container.querySelectorAll("button")).find(
      (candidate) => candidate.textContent === "Reveal Log File"
    );
    expect(button).toBeDefined();

    await act(async () => button?.click());

    expect(calls).toContain("renderer:reportError");
    expect(calls).toContain("renderer:revealLogFile");
    expect(calls).not.toContain("logs:openWindow");
    expect(container.querySelector(".renderer-failure__chrome")).toBeNull();
    expect(container.querySelector(".ps-wincontrols")).toBeNull();
  });

  test.each(WINDOW_CHROME_STAGES)(
    "keeps a draggable titlebar and working Linux caption controls when %s crashes",
    async (stage) => {
      const controlActions: WindowControlAction[] = [];
      Object.defineProperty(window, "pwrsnapApi", {
        configurable: true,
        value: {
          platform: "linux",
          dispatch: async () => ({ ok: true, value: undefined }),
          on: () => () => undefined,
          runWindowControl: async (action: WindowControlAction) => {
            controlActions.push(action);
          }
        }
      });
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const Broken = (): never => {
        throw new Error(`${stage} crashed`);
      };
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);

      await act(async () => {
        root?.render(
          createElement(RendererErrorBoundary, { stage, children: createElement(Broken) })
        );
      });

      const chrome = container.querySelector(".renderer-failure__chrome");
      expect(chrome, stage).not.toBeNull();
      const closeBtn = chrome?.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
      expect(closeBtn, stage).not.toBeNull();

      await act(async () => closeBtn?.click());
      expect(controlActions).toEqual(["close"]);
    }
  );

  test.each(["darwin", "win32"] as const)(
    "renders the fallback chrome bar without Linux caption buttons on %s",
    async (platform) => {
      Object.defineProperty(window, "pwrsnapApi", {
        configurable: true,
        value: {
          platform,
          dispatch: async () => ({ ok: true, value: undefined }),
          on: () => () => undefined
        }
      });
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const Broken = (): never => {
        throw new Error("boom");
      };
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);

      await act(async () => {
        root?.render(
          createElement(RendererErrorBoundary, { stage: "settings", children: createElement(Broken) })
        );
      });

      expect(container.querySelector(".renderer-failure__chrome")).not.toBeNull();
      expect(container.querySelector(".ps-wincontrols")).toBeNull();
    }
  );
});
