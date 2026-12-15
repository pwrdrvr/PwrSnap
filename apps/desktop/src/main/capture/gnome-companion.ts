// The optional Shell extension sends one front-to-back layout per connection.
// No pixel traffic, commands or pointer-move round trips over this socket.
import { lstat } from "node:fs/promises";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";
import { screen, type Display } from "electron";
import { z } from "zod";
import { linuxSessionType } from "./linux-session";
import type { WindowInfo, WindowListSnapshot } from "./window-list";

export function gnomeWayland(): boolean {
  return linuxSessionType() === "wayland" &&
    process.env.XDG_CURRENT_DESKTOP?.toLowerCase().split(":").includes("gnome") === true;
}

function socketPath(): string | null {
  const { WAYLAND_DISPLAY: name, XDG_RUNTIME_DIR: dir } = process.env;
  if (!gnomeWayland() || !name || !/^[\w.-]+$/.test(name) || !dir || !isAbsolute(dir)) return null;
  return join(dir, `pwrsnap-${name}.sock`);
}

export async function hasGnomeCompanion(): Promise<boolean> {
  const path = socketPath();
  if (!path) return false;
  return lstat(path).then(s => s.isSocket() && s.uid === process.getuid?.(), () => false);
}

const rect = z.object({
  x: z.int(), y: z.int(), width: z.int().positive().max(65536), height: z.int().positive().max(65536)
});
// Mutter can list a new Wayland surface before its first buffer is mapped.
// Accept only the empty pair seen during mapping. Other malformed frames
// still invalidate the snapshot instead of exposing a covered window.
const emptyRect = rect.extend({ width: z.literal(0), height: z.literal(0) });
const scene = z.object({
  version: z.literal(1),
  monitor: rect,
  cursor: z.object({ x: z.number(), y: z.number() }),
  windows: z.array(z.object({
    windowId: z.int().positive(), sequence: z.int().nonnegative(), pid: z.int(),
    bounds: rect.or(emptyRect), buffer: rect.or(emptyRect),
    appName: z.string().max(256).nullable(), bundleId: z.string().max(256).nullable()
  })).max(1024)
});

type Target = Pick<Display, "id" | "bounds" | "scaleFactor">;

export function decodeGnomeScene(input: unknown, display: Target): WindowListSnapshot | null {
  const result = scene.safeParse(input);
  if (!result.success) return null;
  const { monitor, windows, cursor } = result.data;
  const { bounds } = display;
  if (monitor.width !== bounds.width || monitor.height !== bounds.height) return null;
  const ids = new Set<number>();
  const owners = new Set<number>();
  const stack: WindowInfo[] = [];
  for (const w of windows) {
    if (ids.has(w.windowId)) return null;
    ids.add(w.windowId);
    if (w.bounds.width === 0 && w.buffer.width === 0) continue;
    if (w.bounds.width === 0 || w.buffer.width === 0) return null;
    const { x, y, width, height } = w.bounds;
    stack.push({
      windowId: w.windowId, pid: w.pid, title: null, appName: w.appName,
      bundleId: w.bundleId,
      bounds: { x: x - monitor.x + bounds.x, y: y - monitor.y + bounds.y, width, height },
      layer: 0, alpha: 1, isFrontmostInApp: !owners.has(w.pid),
      gnome: { sequence: w.sequence, left: x - w.buffer.x, top: y - w.buffer.y }
    });
    owners.add(w.pid);
  }
  const x = cursor.x - monitor.x;
  const y = cursor.y - monitor.y;
  return {
    windows: stack, frontmostPid: null, frontmostBundleId: null,
    ...(x >= 0 && y >= 0 && x < bounds.width && y < bounds.height ? { cursor: { x, y } } : {})
  };
}

function readScene(path: string): Promise<unknown> {
  return new Promise(resolve => {
    const socket = createConnection(path);
    const deadline = setTimeout(() => socket.destroy(), 500);
    const chunks: Buffer[] = [];
    let size = 0;
    socket.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1024 * 1024) socket.destroy();
      else chunks.push(chunk);
    });
    socket.once("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolve(null);
      }
    });
    socket.once("error", () => resolve(null));
    socket.once("close", () => {
      clearTimeout(deadline);
      resolve(null);
    });
  });
}

export async function gnomeWindowList(displayId: number): Promise<WindowListSnapshot | null> {
  const path = socketPath();
  if (!path) return null;
  const displays = screen.getAllDisplays();
  const first = displays[0];
  if (first?.id !== displayId || displays.length !== 1 || !(await hasGnomeCompanion())) return null;
  const raw = await readScene(path);
  const current = screen.getAllDisplays();
  const last = current[0];
  if (current.length !== 1 || last?.id !== first.id || first.scaleFactor !== last.scaleFactor ||
      first.rotation !== last.rotation || JSON.stringify(first.bounds) !== JSON.stringify(last.bounds)) return null;
  return decodeGnomeScene(raw, first);
}

// Never associate a replacement window or a resized buffer with the
// selector's frozen geometry. Moving alone leaves window pixels local.
export function sameGnomeTarget(target: WindowInfo, current: WindowInfo | undefined): boolean {
  return !!target.gnome && !!current?.gnome && target.pid > 0 &&
    target.windowId === current.windowId && target.pid === current.pid &&
    target.gnome.sequence === current.gnome.sequence &&
    target.gnome.left === current.gnome.left && target.gnome.top === current.gnome.top &&
    target.bounds.width === current.bounds.width && target.bounds.height === current.bounds.height;
}
