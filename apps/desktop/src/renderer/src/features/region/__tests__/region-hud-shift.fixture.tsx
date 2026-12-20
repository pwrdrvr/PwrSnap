// Browser fixture for RegionHud.shift.test.ts: the real RegionSelector,
// styled by the app's real stylesheet, with main's side of the preload API
// stubbed. The test drives it with real pointer and key events in headless
// Chromium and measures where the HUD's controls land on screen.

import { createRoot } from "react-dom/client";
import "../../../styles/app.css";
import { RegionSelector } from "../RegionSelector";

type Handler = (payload: unknown) => void;
const handlers: Record<string, Handler | null> = {};
const on =
  (name: string) =>
  (h: Handler): (() => void) => {
    handlers[name] = h;
    return () => {
      if (handlers[name] === h) handlers[name] = null;
    };
  };
const noop = (): void => undefined;

declare global {
  interface Window {
    __hud: {
      emit: (name: string, payload: unknown) => void;
      submitted: unknown[];
    };
  }
}

const submitted: unknown[] = [];
window.__hud = {
  emit: (name, payload) => handlers[name]?.(payload),
  submitted
};

(window as unknown as { pwrsnapApi: unknown }).pwrsnapApi = {
  platform: "darwin",
  versions: { chrome: "", electron: "", node: "" },
  dispatch: async () => ({ ok: true, value: {} }),
  on: () => noop,
  submitRegion: (p: unknown) => {
    submitted.push(p);
  },
  notifySelectorSnapshotPainted: noop,
  readSelectorSnapshot: async () => ({ ok: false, code: "not_mapped" }),
  notifySelectorPresented: noop,
  onSelectorPresentationRequest: on("presentation"),
  onWindowListSnapshot: on("snapshot"),
  onSelectorKey: on("key"),
  onSelectorLivenessPing: on("liveness"),
  answerSelectorLiveness: noop,
  onSelectorMode: on("mode"),
  reportSelectorPicks: noop,
  requestSelectorFocus: noop,
  onSelectorPeerPicks: on("peerPicks"),
  onSelectorChooser: on("chooser"),
  reportSelectorChooserReleased: noop,
  requestTrayResize: noop,
  requestFloatOverResize: noop,
  startCaptureDrag: noop,
  startVideoDrag: noop,
  reportSelectorDiagnostics: noop,
  perfMark: noop
};

document.body.dataset.stage = "region";
createRoot(document.getElementById("root")!).render(<RegionSelector />);
