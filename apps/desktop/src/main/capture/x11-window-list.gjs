// Optional host desktop services. Wnck exposes the window manager's X11
// stacking order and frame geometry. This is never a Wayland window list.
imports.gi.versions.Gtk = "3.0";
imports.gi.versions.Gdk = "3.0";
imports.gi.versions.Wnck = "3.0";
const { Gtk, Gdk, Wnck } = imports.gi;
Gtk.init(null);

// GDK_SCALE=1 keeps the X root in pixels. Only publish coordinates when
// the physical layout agrees with Electron and a single conversion maps
// every point, including a window spanning two monitors.
function layoutScale(displays) {
  const display = Gdk.Display.get_default();
  const scale = displays[0]?.scaleFactor;
  if (!Number.isFinite(scale) || scale <= 0 ||
      display.get_n_monitors() !== displays.length) return null;
  const rect = ({ x, y, width, height }) => [x, y, width, height].join(",");
  const monitors = new Set();
  for (let i = 0; i < displays.length; i++) {
    monitors.add(rect(display.get_monitor(i).get_geometry()));
  }
  for (const { bounds, scaleFactor } of displays) {
    if (scaleFactor !== scale) return null;
    const physical = {
      x: Math.round(bounds.x * scale), y: Math.round(bounds.y * scale),
      width: Math.round(bounds.width * scale), height: Math.round(bounds.height * scale)
    };
    if (!monitors.delete(rect(physical))) return null;
  }
  return scale;
}

function snapshot(scale) {
  if (scale === null) return [];
  const screen = Wnck.Screen.get_default();
  screen.force_update();
  const workspace = screen.get_active_workspace();
  if (!workspace || screen.get_showing_desktop()) return [];
  const types = new Set([Wnck.WindowType.NORMAL, Wnck.WindowType.DIALOG, Wnck.WindowType.UTILITY]);
  const owners = new Set();
  const windows = [];
  // Wnck gives bottom to top. PwrSnap hit-tests the first matching frame.
  for (const win of screen.get_windows_stacked().reverse()) {
    if (!types.has(win.get_window_type()) || win.is_minimized() || win.is_shaded() ||
        !win.is_visible_on_workspace(workspace) || !win.is_in_viewport(workspace)) continue;
    const [x, y, width, height] = win.get_geometry();
    const windowId = win.get_xid();
    const pid = win.get_pid();
    if (width <= 0 || height <= 0 || windowId <= 0) continue;
    windows.push({
      windowId, pid, bundleId: null,
      appName: win.get_class_group_name() || win.get_class_instance_name() || null,
      // The live title check requires an owner pid to detect XID reuse.
      title: pid > 0 ? win.get_name() || null : null,
      bounds: { x: x / scale, y: y / scale, width: width / scale, height: height / scale },
      layer: 0, alpha: 1, isFrontmostInApp: !owners.has(pid)
    });
    owners.add(pid);
  }
  return windows;
}

print(JSON.stringify({ windows: snapshot(layoutScale(JSON.parse(ARGV[0]))) }));
