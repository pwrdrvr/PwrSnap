import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import type { GnomePickerAction, GnomePickerStatus } from "@pwrsnap/shared";
import { dispatch } from "../../../lib/pwrsnap";
import { Card, Row } from "../components";
import { settingsSectionId } from "../settings-nav";

const privacy = "The extension shares window positions, app identities and pointer location with local programs running as you. It shares no images or window titles.";

const states: Record<Exclude<GnomePickerStatus, "hidden">, {
  label: string; detail: string; action?: GnomePickerAction; button?: string;
}> = {
  missing: {
    label: "Snap to windows in Quick Capture and Capture Window",
    detail: "Install the bundled extension for your account. You may need to sign out and back in. " + privacy,
    action: "install", button: "Install Extension"
  },
  "pending-login": {
    label: "Installed · Sign out to continue",
    detail: "Sign out of your desktop session and sign back in. Then return here and choose Enable Extension. Restarting PwrSnap alone won’t load it.",
    action: "status", button: "Check Again"
  },
  disabled: {
    label: "Installed · Extension disabled",
    detail: privacy,
    action: "enable", button: "Enable Extension"
  },
  ready: {
    label: "Ready · Window snapping is on",
    detail: "Hover over a window in Quick Capture or Capture Window, then click to select it.",
    action: "disable", button: "Disable Extension"
  },
  "multiple-displays": {
    label: "Enabled · Requires one display",
    detail: "Capture Window uses the system picker while multiple displays are connected.",
    action: "disable", button: "Disable Extension"
  },
  unavailable: {
    label: "Enabled · No window layout received",
    detail: "Check that user extensions are turned on in GNOME Extensions. Close the overview and check again.",
    action: "disable", button: "Disable Extension"
  },
  unsupported: {
    label: "This extension requires GNOME Shell 50",
    detail: "Capture Window uses the system picker on this version of GNOME."
  },
  error: {
    label: "Couldn’t configure the window picker",
    detail: "Check GNOME Extensions and the gnome-extensions command. Capture Window can still use the system picker.",
    action: "status", button: "Check Again"
  }
};

export function GnomePickerCard({ focusRequest }: { focusRequest?: number | undefined }): ReactElement | null {
  const [status, setStatus] = useState<GnomePickerStatus>("hidden");
  const [busy, setBusy] = useState(false);
  const sequence = useRef(0);
  const run = useCallback(async (action: GnomePickerAction) => {
    const current = ++sequence.current;
    setBusy(true);
    try {
      const result = await dispatch("settings:gnomePicker", { action });
      if (current === sequence.current) setStatus(result.ok ? result.value : "error");
    } catch {
      if (current === sequence.current) setStatus("error");
    } finally {
      if (current === sequence.current) setBusy(false);
    }
  }, []);
  useEffect(() => {
    void run("status");
    return () => { sequence.current++; };
  }, [run, focusRequest]);

  if (status === "hidden" && (focusRequest === undefined || !busy)) return null;
  const state = status === "hidden" ? undefined : states[status];
  const action = state?.action;
  return (
    <Card eyebrow="WAYLAND" title="GNOME Window Picker" id={settingsSectionId("hotkeys", "gnome-picker")}
      focusRequest={focusRequest}
      headerAction={action !== "status" && state && (
        <button type="button" className="pss__top-btn" disabled={busy} onClick={() => void run("status")}>
          Check Again
        </button>
      )}>
      <div className="pss__gnome-picker" role="status">
        <Row label={busy ? "Checking GNOME…" : state?.label ?? ""} sub={state?.detail ?? ""}>
          {action && (
            <button
              key={action}
              type="button"
              className={action === "install" || action === "enable" ? "pss__top-btn is-primary" : "pss__top-btn"}
              disabled={busy}
              onClick={() => void run(action)}
            >
              {state.button}
            </button>
          )}
        </Row>
      </div>
    </Card>
  );
}
