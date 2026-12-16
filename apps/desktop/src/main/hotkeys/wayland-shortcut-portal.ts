import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { HotkeyPortal } from "./hotkey-registration-manager";
import script from "./wayland-shortcut-portal.gjs?raw";

const MODIFIERS: Readonly<Record<string, string>> = {
  CommandOrControl: "CTRL",
  Control: "CTRL",
  Alt: "ALT",
  Shift: "SHIFT",
  Super: "LOGO",
  AltGr: "CTRL+ALT"
};
const KEY_SYMS: Readonly<Record<string, string>> = {
  Plus: "plus",
  Space: "space",
  Backspace: "BackSpace",
  PageUp: "Page_Up",
  PageDown: "Page_Down",
  PrintScreen: "Print",
  "!": "exclam",
  '"': "quotedbl",
  "#": "numbersign",
  "$": "dollar",
  "%": "percent",
  "&": "ampersand",
  "'": "apostrophe",
  "(": "parenleft",
  ")": "parenright",
  "*": "asterisk",
  ",": "comma",
  "-": "minus",
  ".": "period",
  "/": "slash",
  ":": "colon",
  ";": "semicolon",
  "<": "less",
  "=": "equal",
  ">": "greater",
  "?": "question",
  "@": "at",
  "[": "bracketleft",
  "\\": "backslash",
  "]": "bracketright",
  "^": "asciicircum",
  "_": "underscore",
  "`": "grave",
  "{": "braceleft",
  "|": "bar",
  "}": "braceright",
  "~": "asciitilde",
  VolumeUp: "XF86AudioRaiseVolume",
  VolumeDown: "XF86AudioLowerVolume",
  VolumeMute: "XF86AudioMute",
  MediaNextTrack: "XF86AudioNext",
  MediaPreviousTrack: "XF86AudioPrev",
  MediaStop: "XF86AudioStop",
  MediaPlayPause: "XF86AudioPlay",
  numadd: "KP_Add",
  numsub: "KP_Subtract",
  numdec: "KP_Decimal",
  numdiv: "KP_Divide",
  nummult: "KP_Multiply"
};

function preferredTrigger(accelerator: string): string {
  const parts = accelerator.split("+");
  const key = parts.pop()!;
  const keysym = KEY_SYMS[key] ?? (/^num[0-9]$/.test(key)
    ? `KP_${key.slice(-1)}`
    : /^[A-Z]$/.test(key) ? key.toLowerCase() : key);
  return [...parts.map((modifier) => MODIFIERS[modifier]), keysym].join("+");
}

/** One connection owns each bind and its activation signals. Wait for the
 * previous helper to close its request/session before opening a replacement. */
export function createWaylandShortcutPortal(appId: string): HotkeyPortal {
  let closed = Promise.resolve();
  return (bindings, signal, resolve) => {
    closed = closed.then(() => {
      if (signal.aborted) return;
      return new Promise<void>((done) => {
        const byId = new Map(bindings.map((binding) => {
          const trigger = preferredTrigger(binding.accelerator);
          // The portal persists user choices by shortcut ID. An edit to the
          // requested chord must be a different ID to request a fresh choice.
          const id: string = `${binding.key}:${trigger}`;
          return [id, { ...binding, trigger }] as const;
        }));
        const shortcuts = [...byId].map(([id, { trigger, description }]) => [id, description, trigger]);
        const child = spawn("/usr/bin/gjs", ["-c", script, appId, JSON.stringify(shortcuts)], {
          stdio: ["pipe", "pipe", "ignore"]
        });
        const stop = (): void => {
          child.stdin.end();
          // A stuck D-Bus call must not strand later retries.
          killTimer = setTimeout(() => child.kill("SIGKILL"), 5_000);
          killTimer.unref();
        };
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        let finished = false;
        const lines = createInterface({ input: child.stdout });
        lines.on("line", (line) => {
          if (signal.aborted) return;
          // stdout is the private protocol. An unexpected diagnostic line
          // must not crash the desktop or confirm a binding.
          let message: unknown;
          try {
            message = JSON.parse(line);
          } catch {
            return;
          }
          if (!Array.isArray(message)) return;
          const [event, payload] = message;
          if (event === "bound" && Array.isArray(payload)) {
            const bound = new Map<string, string | null>();
            for (const pair of payload) {
              if (!Array.isArray(pair)) continue;
              const [id, trigger] = pair;
              const binding = typeof id === "string" ? byId.get(id) : undefined;
              if (binding && (trigger === null || typeof trigger === "string")) {
                bound.set(binding.key, trigger);
              }
            }
            resolve(bound);
          } else if (event === "activate" && typeof payload === "string") {
            byId.get(payload)?.activate();
          } else if (event === "cancelled" || event === "rejected") {
            finished = true;
            resolve(event);
          }
        });
        child.on("error", () => { /* close also follows failed spawn */ });
        child.stdin.on("error", () => { /* the helper may have already exited */ });
        child.once("close", () => {
          signal.removeEventListener("abort", stop);
          clearTimeout(killTimer);
          if (!signal.aborted && !finished) resolve("rejected");
          done();
        });
        signal.addEventListener("abort", stop, { once: true });
      });
    });
    return closed;
  };
}
