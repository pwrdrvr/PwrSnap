// XDG Screenshot portal. Keep the same D-Bus connection from Screenshot
// through Response, even when the user takes a while to select an area.
const { Gio, GLib } = imports.gi;
// GLib 2.80 moved Unix streams to a separate namespace.
const OutputStream = GLib.MAJOR_VERSION === 2 && GLib.MINOR_VERSION < 80
  ? Gio.UnixOutputStream : imports.gi.GioUnix.OutputStream;
const bus = Gio.DBus.session;
const desktop = "org.freedesktop.portal.Desktop";
const path = "/org/freedesktop/portal/desktop";
const screenshot = "org.freedesktop.portal.Screenshot";
const request = "org.freedesktop.portal.Request";

function call(object, iface, method, parameters) {
  return bus.call_sync(desktop, object, iface, method, parameters, null,
    Gio.DBusCallFlags.NONE, 3000, null).deepUnpack();
}

function pick() {
  const loop = GLib.MainLoop.new(null, false);
  let handle;
  let response;
  // Subscribe before the request so an immediate response cannot be
  // missed. The callback runs once the main loop starts and the actual
  // request path is known. Ignore replies to other clients' requests.
  const subscription = bus.signal_subscribe(desktop, request, "Response", null, null,
    Gio.DBusSignalFlags.NONE, (_bus, _sender, object, _iface, _signal, data) => {
      if (object !== handle) return;
      response = data.deepUnpack();
      loop.quit();
    });
  try {
    [handle] = call(path, screenshot, "Screenshot", new GLib.Variant("(sa{sv})", ["", {
      interactive: new GLib.Variant("b", true),
      handle_token: new GLib.Variant("s", "pwrsnap_" + GLib.uuid_string_random().replaceAll("-", ""))
    }]));
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120000, () => {
      loop.quit();
      return GLib.SOURCE_REMOVE;
    });
    loop.run();
    if (!response) {
      call(handle, request, "Close", null);
      throw new Error("Picker timed out");
    }
    return response;
  } finally {
    bus.signal_unsubscribe(subscription);
  }
}

function copyImage(uri) {
  // Never pass the portal-owned filename to persistence, which consumes
  // its input. The parent caps stdout and validates the returned raster.
  const [filename, host] = GLib.filename_from_uri(uri);
  if (host || !filename) throw new Error("Expected a local file");
  const file = Gio.File.new_for_path(filename);
  const input = file.read(null);
  const output = new OutputStream({ fd: 1, close_fd: false });
  output.splice(input, Gio.OutputStreamSpliceFlags.CLOSE_SOURCE, null);
}

const [version] = call(path, "org.freedesktop.DBus.Properties", "Get",
  new GLib.Variant("(ss)", [screenshot, "version"]));
if (version.deepUnpack() < 2) throw new Error("No interactive Screenshot portal");
if (ARGV[0] === "capture") {
  const [status, result] = pick();
  if (status === 1) imports.system.exit(10);
  if (status !== 0) throw new Error("Screenshot failed");
  copyImage(result.uri.deepUnpack());
}
