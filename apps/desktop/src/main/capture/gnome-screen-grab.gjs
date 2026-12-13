// Executed once by the host's /usr/bin/gjs. Keep D-Bus, PipeWire and the
// encoder in this process so even a hard timeout releases the session.
// stdout is a single PNG. Never start a RemoteDesktop (input) session.
imports.gi.versions.Gst = "1.0";
const { Gio, GLib, Gst } = imports.gi;
const bus = Gio.DBus.session;
const cast = "org.gnome.Mutter.ScreenCast";
const config = "org.gnome.Mutter.DisplayConfig";

function call(service, path, iface, method, parameters = null) {
  return bus.call_sync(
    service, path, iface, method, parameters, null,
    Gio.DBusCallFlags.NO_AUTO_START, 1000, null
  ).deepUnpack();
}

function layout() {
  return call(config, "/org/gnome/Mutter/DisplayConfig", config, "GetCurrentState");
}

function getNode(session, connector) {
  const properties = { "cursor-mode": new GLib.Variant("u", 0) };
  const [stream] = connector === null
    ? call(cast, session, cast + ".Session", "RecordWindow", new GLib.Variant("(a{sv})",
        [{ ...properties, "window-id": new GLib.Variant("t", Number(ARGV[1])) }]))
    : call(cast, session, cast + ".Session", "RecordMonitor",
        new GLib.Variant("(sa{sv})", [connector, properties]));
  const loop = GLib.MainLoop.new(null, false);
  let node;
  const subscription = bus.signal_subscribe(
    cast, cast + ".Stream", "PipeWireStreamAdded", stream, null,
    Gio.DBusSignalFlags.NONE, (_bus, _sender, _path, _iface, _signal, data) => {
      [node] = data.deepUnpack();
      loop.quit();
    }
  );
  try {
    call(cast, session, cast + ".Session", "Start");
    // The parent's hard deadline also covers a missing signal or stuck driver.
    loop.run();
    if (!Number.isInteger(node) || node < 0) throw new Error("Missing PipeWire node");
    return node;
  } finally {
    bus.signal_unsubscribe(subscription);
  }
}

// RecordWindow on GNOME 50 supplies a monitor-sized canvas. The
// window buffer (including decoration insets) starts at the origin.
// Negotiate the expected canvas before cropping; never emit its padding.
function frame(node, crop) {
  const conversion = crop === null ? "video/x-raw,format=RGB" :
    "video/x-raw,format=RGBA,width=" + crop.canvasWidth + ",height=" + crop.canvasHeight +
    " ! videocrop left=" + crop.left + " top=" + crop.top + " right=-1 bottom=-1" +
    " ! video/x-raw,width=" + crop.width + ",height=" + crop.height;
  const pipeline = Gst.parse_launch(
    "pipewiresrc path=" + node + " num-buffers=1 ! videoconvert ! " +
    conversion + " ! pngenc compression-level=1 ! fdsink fd=1 sync=false"
  );
  try {
    pipeline.set_state(Gst.State.PLAYING);
    const message = pipeline.get_bus().timed_pop_filtered(
      2 * Gst.SECOND, Gst.MessageType.EOS | Gst.MessageType.ERROR
    );
    if (message?.type !== Gst.MessageType.EOS) throw new Error("Frame acquisition failed");
  } finally {
    pipeline.set_state(Gst.State.NULL);
  }
}

// Match the entire logical layout bijectively. Reject mirroring, equal
// origins and coordinate spaces that disagree. Never guess by aspect or
// the order of the connectors, even when every monitor is the same model.
function chooseConnector(monitors, expected, target) {
  if (monitors.length !== expected.length) throw new Error("Display count changed");
  const left = Math.min(...monitors.map(([x]) => x));
  const top = Math.min(...monitors.map(([, y]) => y));
  const positions = new Map();
  for (const [x, y, scale, , , outputs] of monitors) {
    if (outputs.length !== 1) throw new Error("Ambiguous monitor");
    positions.set([x - left, y - top].join(","), { connector: outputs[0][0], scale });
  }
  let connector;
  for (const display of expected) {
    const key = [display.x, display.y].join(",");
    const monitor = positions.get(key);
    if (!monitor || Math.abs(monitor.scale - display.scaleFactor) > 0.001) {
      throw new Error("Display layouts disagree");
    }
    positions.delete(key);
    if (display.id === target) connector = monitor.connector;
  }
  if (!connector) throw new Error("Missing target");
  return connector;
}

Gst.init(null);
const [serial, , monitors] = layout();
const connector = ARGV[0] === "window" ? null : chooseConnector(monitors, JSON.parse(ARGV[0]), Number(ARGV[1]));
const crop = connector === null ? JSON.parse(ARGV[2]) : null;
if (connector === null && (monitors.length !== 1 || monitors[0][5].length !== 1 ||
    Math.abs(monitors[0][2] - crop.scaleFactor) > 0.001 ||
    ![crop.left, crop.top, crop.width, crop.height, crop.canvasWidth, crop.canvasHeight]
      .every(n => Number.isSafeInteger(n) && n >= 0))) throw new Error("Invalid window layout");
const [session] = call(cast, "/org/gnome/Mutter/ScreenCast", cast, "CreateSession",
  new GLib.Variant("(a{sv})", [{}]));
try {
  frame(getNode(session, connector), crop);
  if (layout()[0] !== serial) throw new Error("Display layout changed");
} finally {
  call(cast, session, cast + ".Session", "Stop");
}
