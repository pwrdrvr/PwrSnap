// The private D-Bus connection and its portal handles live as long as stdin
// stays open. Closing stdin also releases them when the Electron parent dies.
const { Gio, GLib } = imports.gi;
const bus = Gio.DBus.session;
const desktop = "org.freedesktop.portal.Desktop";
const path = "/org/freedesktop/portal/desktop";
const shortcutsInterface = "org.freedesktop.portal.GlobalShortcuts";
const requestInterface = "org.freedesktop.portal.Request";
const sessionInterface = "org.freedesktop.portal.Session";
const loop = GLib.MainLoop.new(null, false);
const variant = (type, value) => new GLib.Variant(type, value);
const token = () => variant("s", "pwrsnap_" + GLib.uuid_string_random().replaceAll("-", ""));
const emit = (event, payload = null) => print(JSON.stringify([event, payload]));

let request;
let session;
let cancelled = false;
let stopping = false;
let portalLost = false;

function call(object, iface, method, parameters = null) {
  return bus.call_sync(desktop, object, iface, method, parameters, null,
    Gio.DBusCallFlags.NONE, 2000, null).deepUnpack();
}

function requestResult(method, type, args, options = {}) {
  let response;
  // Install the listener before calling the portal. Dispatch runs in the
  // main loop below, after the method has returned its actual request path.
  const subscription = bus.signal_subscribe(desktop, requestInterface, "Response", null, null,
    Gio.DBusSignalFlags.NONE, (_bus, _sender, object, _iface, _signal, data) => {
      if (object !== request) return;
      response = data.deepUnpack();
      request = undefined;
      loop.quit();
    });
  try {
    [request] = call(path, shortcutsInterface, method, variant(type,
      [...args, { ...options, handle_token: token() }]));
    loop.run();
    if (!response) throw new Error("Request closed");
    const [status, result] = response;
    cancelled = status === 1;
    if (status !== 0) throw new Error("Request declined");
    return result;
  } finally {
    bus.signal_unsubscribe(subscription);
  }
}

function registerHost(appId) {
  try {
    call(path, "org.freedesktop.host.portal.Registry", "Register", variant("(sa{sv})", [appId, {}]));
  } catch (error) {
    // The host registry was introduced after the initial shortcuts portal.
    // If it exists, an identity rejection must be surfaced to the user.
    const name = Gio.DBusError.get_remote_error(error);
    if (name !== "org.freedesktop.DBus.Error.UnknownMethod" &&
        name !== "org.freedesktop.DBus.Error.UnknownInterface") throw error;
  }
}

const InputStream = GLib.MAJOR_VERSION === 2 && GLib.MINOR_VERSION < 80
  ? Gio.UnixInputStream : imports.gi.GioUnix.InputStream;
const stdin = new InputStream({ fd: 0, close_fd: false });
stdin.read_bytes_async(1, GLib.PRIORITY_DEFAULT, null, (stream, result) => {
  stream.read_bytes_finish(result);
  stopping = true;
  loop.quit();
});

try {
  const [appId, encoded] = ARGV;
  bus.signal_subscribe("org.freedesktop.DBus", "org.freedesktop.DBus",
    "NameOwnerChanged", "/org/freedesktop/DBus", desktop,
    Gio.DBusSignalFlags.NONE, (_bus, _sender, _object, _iface, _signal, data) => {
      const [, oldOwner] = data.deepUnpack();
      if (!oldOwner) return;
      // A new owner cannot continue sessions created by the old one.
      portalLost = true;
      loop.quit();
    });
  registerHost(appId);
  const shortcuts = JSON.parse(encoded).map(([id, description, trigger]) => [id, {
    description: variant("s", description),
    preferred_trigger: variant("s", trigger)
  }]);
  session = requestResult("CreateSession", "(a{sv})", [], {
    session_handle_token: token()
  }).session_handle.deepUnpack();
  bus.signal_subscribe(desktop, sessionInterface, "Closed", session, null,
    Gio.DBusSignalFlags.NONE, () => loop.quit());

  const requested = new Set(shortcuts.map(([id]) => id));
  const triggers = new Map();
  let confirmed = false;
  function report(pairs, initial = false) {
    let changed = initial;
    for (const [id, props] of pairs) {
      if (!requested.has(id)) continue;
      const trigger = props.trigger_description?.deepUnpack() || null;
      if (triggers.get(id) === trigger) continue;
      triggers.set(id, trigger);
      changed = true;
    }
    if (changed) emit("bound", [...triggers]);
  }

  bus.signal_subscribe(desktop, shortcutsInterface, "Activated", path, null,
    Gio.DBusSignalFlags.NONE, (_bus, _sender, _object, _iface, _signal, data) => {
      const [handle, id] = data.deepUnpack();
      if (confirmed && handle === session) emit("activate", id);
    });
  bus.signal_subscribe(desktop, shortcutsInterface, "ShortcutsChanged", path, null,
    Gio.DBusSignalFlags.NONE, (_bus, _sender, _object, _iface, _signal, data) => {
      const [handle, pairs] = data.deepUnpack();
      if (confirmed && handle === session) report(pairs);
    });
  const result = requestResult("BindShortcuts", "(oa(sa{sv})sa{sv})", [session, shortcuts, ""]);
  confirmed = true;
  report(result.shortcuts.deepUnpack(), true);
  loop.run();
} catch (error) {
  if (!stopping) emit(cancelled ? "cancelled" : "rejected");
} finally {
  for (const [object, iface] of [[request, requestInterface], [session, sessionInterface]]) {
    if (portalLost || !object) continue;
    try {
      call(object, iface, "Close");
    } catch {
      // Closing the process's D-Bus connection releases any remaining handles.
    }
  }
}
