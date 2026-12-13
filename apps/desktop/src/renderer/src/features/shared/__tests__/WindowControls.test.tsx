// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { EVENT_CHANNELS, type WindowControlAction } from "@pwrsnap/shared";
import {
  __resetWindowFrameForTests,
  startWindowFrameSync
} from "../../../lib/window-frame";
import { WindowControls } from "../WindowControls";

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
  __resetWindowFrameForTests();
  delete (window as { pwrsnapApi?: unknown }).pwrsnapApi;
});

function installApi() {
  const actions: WindowControlAction[] = [];
  const handlers = new Map<string, (payload: unknown) => void>();
  const api = {
    platform: "linux",
    runWindowControl: vi.fn(async (action: WindowControlAction) => {
      actions.push(action);
    }),
    readWindowFrameState: vi.fn(async () => ({ maximized: false })),
    on: vi.fn((channel: string, handler: (payload: unknown) => void) => {
      handlers.set(channel, handler);
      return () => handlers.delete(channel);
    })
  };
  (window as unknown as { pwrsnapApi: unknown }).pwrsnapApi = api;
  return { api, actions, handlers };
}

describe("WindowControls", () => {
  test("renders Minimize, Maximize/Restore, and Close and routes clicks to main", async () => {
    const { actions, handlers } = installApi();
    startWindowFrameSync("linux");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => root?.render(<WindowControls />));

    const minBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Minimize"]');
    const maxBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Maximize"]');
    const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
    expect(minBtn).not.toBeNull();
    expect(maxBtn).not.toBeNull();
    expect(closeBtn).not.toBeNull();

    await act(async () => {
      minBtn?.click();
      maxBtn?.click();
      closeBtn?.click();
    });
    expect(actions).toEqual(["minimize", "toggle-maximize", "close"]);

    await act(async () => {
      handlers.get(EVENT_CHANNELS.windowFrameState)?.({ maximized: true });
    });
    expect(container.querySelector('button[aria-label="Restore"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Maximize"]')).toBeNull();
  });

  test("omits Maximize when maximizable={false} and Minimize when minimizable={false}", async () => {
    installApi();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => root?.render(<WindowControls maximizable={false} />));
    expect(container.querySelector('button[aria-label="Minimize"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Maximize"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Restore"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Close"]')).not.toBeNull();

    await act(async () => root?.render(<WindowControls minimizable={false} maximizable={false} />));
    expect(container.querySelector('button[aria-label="Minimize"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Maximize"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Close"]')).not.toBeNull();
  });
});
