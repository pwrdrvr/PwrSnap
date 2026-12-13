// One process and D-Bus connection own each user-initiated portal pick.
const { Gio, GLib } = imports.gi;
const bus = Gio.DBus.session;
const desktop = "org.freedesktop.portal.Desktop";
const path = "/org/freedesktop/portal/desktop";
const screenshot = "org.freedesktop.portal.Screenshot";
const cast = "org.freedesktop.portal.ScreenCast";
const request = "org.freedesktop.portal.Request";
const sessionInterface = "org.freedesktop.portal.Session";
const WINDOW = 2;
const cancelled = new Error("Cancelled");
const deadline = GLib.get_monotonic_time() + 120 * 1000000;

function call(object, iface, method, parameters) {
  return bus.call_sync(desktop, object, iface, method, parameters, null,
    Gio.DBusCallFlags.NONE, 3000, null).deepUnpack();
}

function property(iface, name) {
  const [value] = call(path, "org.freedesktop.DBus.Properties", "Get",
    new GLib.Variant("(ss)", [iface, name]));
  return value.deepUnpack();
}

function token() {
  return new GLib.Variant("s", "pwrsnap_" + GLib.uuid_string_random().replaceAll("-", ""));
}

function pick(iface, method, signature, args, options = {}) {
  const loop = GLib.MainLoop.new(null, false);
  let handle;
  let response;
  let timer;
  // Subscribe before sending. Even an immediate Response is delivered
  // after the synchronous method returns its actual request path.
  const subscription = bus.signal_subscribe(desktop, request, "Response", null, null,
    Gio.DBusSignalFlags.NONE, (_bus, _sender, object, _iface, _signal, data) => {
      if (object !== handle) return;
      response = data.deepUnpack();
      loop.quit();
    });
  try {
    [handle] = call(path, iface, method, new GLib.Variant(signature,
      [...args, { ...options, handle_token: token() }]));
    const remaining = Math.max(1, Math.ceil((deadline - GLib.get_monotonic_time()) / 1000));
    timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, remaining, () => {
      timer = undefined;
      loop.quit();
      return GLib.SOURCE_REMOVE;
    });
    loop.run();
    if (!response) {
      call(handle, request, "Close", null);
      throw new Error("Picker timed out");
    }
    const [status, result] = response;
    if (status === 1) throw cancelled;
    if (status !== 0) throw new Error("Portal request failed");
    return result;
  } finally {
    if (timer !== undefined) GLib.Source.remove(timer);
    bus.signal_unsubscribe(subscription);
  }
}

function copyImage(uri) {
  // GLib 2.80 moved Unix streams to a separate namespace.
  const OutputStream = GLib.MAJOR_VERSION === 2 && GLib.MINOR_VERSION < 80
    ? Gio.UnixOutputStream : imports.gi.GioUnix.OutputStream;
  // Never pass the portal-owned filename to persistence, which consumes
  // its input. The parent caps stdout and validates the returned raster.
  const [filename, host] = GLib.filename_from_uri(uri);
  if (host || !filename) throw new Error("Expected a local file");
  const file = Gio.File.new_for_path(filename);
  const input = file.read(null);
  const output = new OutputStream({ fd: 1, close_fd: false });
  output.splice(input, Gio.OutputStreamSpliceFlags.CLOSE_SOURCE, null);
}

function readFrame(Gst, session, target) {
  const [reply, fds] = bus.call_with_unix_fd_list_sync(desktop, path, cast, "OpenPipeWireRemote",
    new GLib.Variant("(oa{sv})", [session, {}]), null, Gio.DBusCallFlags.NONE, 3000, null, null);
  const fd = fds.get(reply.deepUnpack()[0]);
  if (!Number.isInteger(fd) || fd < 0) throw new Error("Missing PipeWire remote");
  try {
    const pipeline = Gst.parse_launch(
      "pipewiresrc fd=" + fd + " " + target + " num-buffers=1 ! videoconvert ! " +
      "video/x-raw,format=RGB ! pngenc compression-level=1 ! fdsink fd=1 sync=false"
    );
    try {
      pipeline.set_state(Gst.State.PLAYING);
      const message = pipeline.get_bus().timed_pop_filtered(
        5 * Gst.SECOND, Gst.MessageType.EOS | Gst.MessageType.ERROR
      );
      if (message?.type !== Gst.MessageType.EOS) throw new Error("Window frame unavailable");
    } finally {
      pipeline.set_state(Gst.State.NULL);
    }
  } finally {
    GLib.close(fd);
  }
}

function captureWindow() {
  if (!(property(cast, "AvailableSourceTypes") & WINDOW)) throw new Error("No window sharing");
  imports.gi.versions.Gst = "1.0";
  const { Gst } = imports.gi;
  Gst.init(null);
  const created = pick(cast, "CreateSession", "(a{sv})", [], { session_handle_token: token() });
  const session = created.session_handle.deepUnpack();
  try {
    // Default cursor mode is hidden and permissions are non-persistent.
    pick(cast, "SelectSources", "(oa{sv})", [session], {
      types: new GLib.Variant("u", WINDOW), multiple: new GLib.Variant("b", false)
    });
    const result = pick(cast, "Start", "(osa{sv})", [session, ""]);
    const streams = result.streams.deepUnpack();
    if (streams.length !== 1 || streams[0][1].source_type?.deepUnpack() !== WINDOW) {
      throw new Error("Expected exactly one verified window");
    }
    const [node, properties] = streams[0];
    // Portal v6 supplies a stable object serial. Older portals provide
    // the node id within this session's restricted PipeWire connection.
    const serial = properties["pipewire-serial"]?.deepUnpack();
    if (!Number.isSafeInteger(serial ?? node) || (serial ?? node) <= 0) throw new Error("Invalid stream");
    const target = serial === undefined ? "path=" + node : "target-object=" + serial;
    readFrame(Gst, session, target);
  } finally {
    // A backend may already have closed a cancelled session. Cleanup
    // must not turn user cancellation into an error or trigger a retry.
    try { call(session, sessionInterface, "Close", null); } catch { /* closed on disconnect */ }
  }
}

try {
  if (ARGV[0] === "window") {
    captureWindow();
  } else {
    if (property(screenshot, "version") < 2) throw new Error("No interactive Screenshot portal");
    if (ARGV[0] === "capture") {
      const result = pick(screenshot, "Screenshot", "(sa{sv})", [""], {
        interactive: new GLib.Variant("b", true)
      });
      copyImage(result.uri.deepUnpack());
    }
  }
} catch (error) {
  if (error === cancelled) imports.system.exit(10);
  throw error;
}
