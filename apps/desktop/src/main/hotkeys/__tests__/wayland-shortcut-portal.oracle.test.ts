import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import client from "../wayland-shortcut-portal.gjs?raw";

// Run the shipped helper against a portal on a private D-Bus session.
const portal = `
const { Gio, GLib } = imports.gi;
const [client, test, burstSize] = ARGV;
const bus = Gio.DBus.session;
const loop = GLib.MainLoop.new(null, false);
const name = "org.freedesktop.portal.Desktop";
const root = "/org/freedesktop/portal/desktop";
const shortcuts = "org.freedesktop.portal.GlobalShortcuts";
const session = "/session";
const id = "quickCapture:CTRL+c";
const variant = (type, value) => new GLib.Variant(type, value);
const method = (name, ...types) => '<method name="' + name + '">' +
  types.map(type => '<arg type="' + type + '" direction="in"/>').join("") +
  '<arg type="o" direction="out"/></method>';
const exported = Gio.DBusExportedObject.wrapJSObject(
  '<node><interface name="' + shortcuts + '">' +
  method("CreateSession", "a{sv}") + method("BindShortcuts", "o", "a(sa{sv})", "s", "a{sv}") +
  '</interface></node>', {
    CreateSession() {
      reply("/create", { session_handle: variant("s", session) });
      return "/create";
    },
    BindShortcuts() {
      reply("/bind", { shortcuts: variant("a(sa{sv})", [[id, {}]]) });
      return "/bind";
    }
  });
function reply(path, result) {
  bus.emit_signal(null, path, "org.freedesktop.portal.Request", "Response", variant("(ua{sv})", [0, result]));
}
exported.export(bus, root);

let child;
let received = 0;
const owner = Gio.bus_own_name_on_connection(bus, name, 0, () => {
  child = Gio.Subprocess.new(["/usr/bin/gjs", "-c", client, "pwrsnap", JSON.stringify([[id, "Quick Capture", "CTRL+c"]])],
    Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE);
  const lines = new Gio.DataInputStream({ base_stream: child.get_stdout_pipe() });
  function read() {
    lines.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, result) => {
      const [line] = stream.read_line_finish_utf8(result);
      if (line === null) {
        loop.quit();
        return;
      }
      print(line);
      received++;
      if (test === "status burst") {
        const [event, payload] = JSON.parse(line);
        if (received === 1) {
          function report(pairs) {
            bus.emit_signal(null, root, shortcuts, "ShortcutsChanged", variant("(oa(sa{sv}))", [session, pairs]));
          }
          for (let i = 0; i < Number(burstSize); i++) report([[id, {}], ["unrequested-" + i, {}]]);
          const remapped = [[id, { trigger_description: variant("s", "Ctrl+J") }]];
          for (let i = 0; i < Number(burstSize); i++) report(remapped);
          bus.emit_signal(null, root, shortcuts, "Activated", variant("(osta{sv})", [session, id, 0, {}]));
        } else if (event === "activate" && payload === id) {
          child.get_stdin_pipe().close(null);
        }
      } else if (received === 1) {
        bus.emit_signal(null, root, shortcuts, "Activated", variant("(osta{sv})", [session, id, 0, {}]));
      } else if (received === 2) {
        if (test === "owner loss") Gio.bus_unown_name(owner);
        else child.get_stdin_pipe().close(null);
      }
      read();
    });
  }
  read();
}, null);
const deadline = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
  printerr("Helper stayed alive after portal owner loss");
  child?.force_exit();
  imports.system.exit(1);
});
loop.run();
GLib.Source.remove(deadline);
child.wait(null);
imports.system.exit(child.get_exit_status());
`;

const supported = process.platform === "linux" &&
  existsSync("/usr/bin/gjs") && existsSync("/usr/bin/dbus-run-session");

it.runIf(supported).each(["trigger text", "owner loss"])("handles portal %s on the real D-Bus helper", async (mode) => {
  const { stdout } = await promisify(execFile)("/usr/bin/dbus-run-session", [
    "--", "/usr/bin/gjs", "-c", portal, client, mode
  ], { timeout: 5000 });
  expect(stdout.trim().split("\n").map((line) => JSON.parse(line))).toEqual([
    ["bound", [["quickCapture:CTRL+c", null]]],
    ["activate", "quickCapture:CTRL+c"]
  ]);
});

it.runIf(supported).each([64, 128, 256])("publishes only changed requested bindings across two bursts of %i portal reports", async (size) => {
  const { stdout } = await promisify(execFile)("/usr/bin/dbus-run-session", [
    "--", "/usr/bin/gjs", "-c", portal, client, "status burst", String(size)
  ], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
  const messages = stdout.trim().split("\n").map((line) => JSON.parse(line));
  expect(messages.filter(([event]) => event === "bound")).toHaveLength(2);
  expect(messages).toEqual([
    ["bound", [["quickCapture:CTRL+c", null]]],
    ["bound", [["quickCapture:CTRL+c", "Ctrl+J"]]],
    ["activate", "quickCapture:CTRL+c"]
  ]);
});
