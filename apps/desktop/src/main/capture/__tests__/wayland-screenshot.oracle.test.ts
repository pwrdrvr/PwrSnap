import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import sharp from "sharp";
import client from "../wayland-screenshot.gjs?raw";

// The real GJS client and a fake portal on a private bus. Even when the
// developer has a live Wayland session, never contact their desktop.
const server = `
const { Gio, GLib } = imports.gi;
const loop = GLib.MainLoop.new(null, false);
const [client, uri, status, version] = ARGV;
const bus = Gio.DBus.session;
const xml = '<node><interface name="org.freedesktop.portal.Screenshot">' +
  '<property name="version" type="u" access="read"/>' +
  '<method name="Screenshot"><arg type="s" direction="in"/>' +
  '<arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method>' +
  '</interface></node>';
const portal = Gio.DBusExportedObject.wrapJSObject(xml, {
  version: Number(version),
  Screenshot(parent, options) {
    if (parent !== "" || !options.interactive.deepUnpack()) throw new Error("Not interactive");
    const reply = (path, code) => bus.emit_signal(null, path,
      "org.freedesktop.portal.Request", "Response",
      new GLib.Variant("(ua{sv})", [code, {uri: new GLib.Variant("s", uri)}]));
    // Race the method reply and interleave a different request.
    reply("/other", 1);
    reply("/ours", Number(status));
    return "/ours";
  }
});
portal.export(bus, "/org/freedesktop/portal/desktop");
let code = 1;
Gio.bus_own_name_on_connection(bus, "org.freedesktop.portal.Desktop", 0, () => {
  const child = Gio.Subprocess.new(["/usr/bin/gjs", "-c", client, "capture"], 0);
  child.wait_async(null, (process, result) => {
    process.wait_finish(result);
    code = process.get_exit_status();
    loop.quit();
  });
}, () => loop.quit());
loop.run();
imports.system.exit(code);
`;

const supported = process.platform === "linux" &&
  existsSync("/usr/bin/gjs") && existsSync("/usr/bin/dbus-run-session");

test.runIf(supported)("only a successful reply for our request copies the selected image", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pwrsnap-portal-test-"));
  try {
    const file = join(dir, "picked region.png");
    const pixels = await sharp({ create: {
      width: 17, height: 23, channels: 3, background: "#ff8a1f"
    } }).png().toBuffer();
    await writeFile(file, pixels);
    const request = (status: number, version = 2, uri = pathToFileURL(file).href) =>
      promisify(execFile)("/usr/bin/dbus-run-session", [
        "--", "/usr/bin/gjs", "-c", server, client, uri, String(status), String(version)
      ], { encoding: "buffer", timeout: 3000 });
    expect((await request(0)).stdout).toEqual(pixels);
    await expect(request(1)).rejects.toMatchObject({ code: 10, stdout: Buffer.alloc(0) });
    await expect(request(2)).rejects.toMatchObject({ code: 1, stdout: Buffer.alloc(0) });
    await expect(request(0, 1)).rejects.toMatchObject({ code: 1, stdout: Buffer.alloc(0) });
    await expect(request(0, 2, "https://example.invalid/a.png")).rejects.toMatchObject({
      code: 1, stdout: Buffer.alloc(0)
    });
    expect(await readFile(file)).toEqual(pixels);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);
