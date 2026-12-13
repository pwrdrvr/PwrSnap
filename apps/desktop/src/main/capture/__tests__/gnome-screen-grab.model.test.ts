import { Script } from "node:vm";
import { expect, test } from "vitest";
import fc from "fast-check";
import script from "../gnome-screen-grab.gjs?raw";

// Run the unmodified GJS helper against a simulated session bus and encoder.
// No CI host needs a live desktop, a permission grant, or the GI libraries.
const helper = new Script(script);
type Tile = { id: number; x: number; y: number; scaleFactor: number };

function run(tiles: Tile[], target: number, fault = "", window = false) {
  const events: string[] = [];
  let signal: (...args: unknown[]) => void;
  const monitors = tiles.map(({ id, x, y, scaleFactor }) => [
    x + 200, y + 400, scaleFactor, 0, false, [[`panel-${id}`]]
  ]).reverse();
  const bus = {
    call_sync(_service: string, _path: string, _iface: string, method: string, args: { data: string[] }) {
      events.push(method);
      if (method === fault) throw new Error(method);
      switch (method) {
        case "GetCurrentState":
          return { deepUnpack: () => [
            fault === "hotplug" && events.length > 1 ? 2 : 1, [], monitors
          ] };
        case "CreateSession": return { deepUnpack: () => ["/session"] };
        case "RecordWindow": {
          const properties = args.data[0] as unknown as { "window-id": { data: number } };
          events.push(String(properties["window-id"].data));
          return { deepUnpack: () => ["/stream"] };
        }
        case "RecordMonitor":
          events.push(args.data[0]!);
          return { deepUnpack: () => ["/stream"] };
        case "Start":
        case "Stop": return { deepUnpack: () => [] };
        default: throw new Error(method);
      }
    },
    signal_subscribe(...args: unknown[]) {
      signal = args.at(-1) as typeof signal;
      return 1;
    },
    signal_unsubscribe() { events.push("unsubscribe"); }
  };
  const gi = {
    versions: {},
    Gio: { DBus: { session: bus }, DBusCallFlags: {}, DBusSignalFlags: {} },
    GLib: {
      Variant: class { constructor(_sig: string, public data: unknown) {} },
      MainLoop: { new: () => ({
        run: () => signal(null, null, null, null, null, { deepUnpack: () => [42] }),
        quit: () => {}
      }) }
    },
    Gst: {
      init: () => {}, State: { PLAYING: "play", NULL: "release" },
      MessageType: { EOS: 1, ERROR: 2 }, SECOND: 1,
      parse_launch: (description: string) => {
        expect(description).toContain("path=42 num-buffers=1");
        if (window) {
          expect(description).toContain("width=2560,height=1600 ! videocrop left=44 top=44 right=-1 bottom=-1");
          expect(description).toContain("width=690,height=458 ! pngenc");
        }
        return {
          set_state: (state: string) => events.push(state),
          get_bus: () => ({ timed_pop_filtered: () => ({ type: fault === "encoder" ? 2 : 1 }) })
        };
      }
    }
  };
  const execute = () => helper.runInNewContext({
    imports: { gi }, ARGV: window ? ["window", String(target), JSON.stringify({
      left: 44, top: 44, width: 690, height: 458, canvasWidth: 2560, canvasHeight: 1600, scaleFactor: 2
    })] : [JSON.stringify(tiles), String(target)]
  });
  if (fault) expect(execute).toThrow();
  else execute();
  return events;
}

test("translated origins and reversed enumeration preserve the intended connector", () => {
  fc.assert(fc.property(fc.array(fc.constantFrom(1, 1.25, 2), { minLength: 1, maxLength: 8 }),
    fc.nat(), (scales, pick) => {
      const tiles = scales.map((scaleFactor, id) => ({ id, x: id * 800, y: 0, scaleFactor }));
      const target = pick % tiles.length;
      expect(run(tiles, target)).toEqual([
        "GetCurrentState", "CreateSession", "RecordMonitor", `panel-${target}`,
        "Start", "unsubscribe", "play", "release", "GetCurrentState", "Stop"
      ]);
    }));
});

test.each(["RecordMonitor", "Start", "encoder", "hotplug"])("a failure at %s stops the session", (fault) => {
  const events = run([{ id: 4, x: 0, y: 0, scaleFactor: 1 }], 4, fault);
  expect(events.at(-1)).toBe("Stop");
  if (events.includes("play")) expect(events).toContain("release");
});

test("ambiguous origins are rejected before creating a session", () => {
  expect(run([1, 2].map(id => ({ id, x: 0, y: 0, scaleFactor: 1 })), 1, "ambiguous"))
    .toEqual(["GetCurrentState"]);
});


test.each(["", "RecordWindow", "Start", "encoder", "hotplug"])(
  "a GNOME window stream never requests a monitor and always closes (fault %s)", fault => {
    const events = run([{ id: 3, x: 0, y: 0, scaleFactor: 2 }], 3921315409, fault, true);
    expect(events).not.toContain("RecordMonitor");
    expect(events.at(-1)).toBe("Stop");
    if (!fault) expect(events).toEqual([
      "GetCurrentState", "CreateSession", "RecordWindow", "3921315409",
      "Start", "unsubscribe", "play", "release", "GetCurrentState", "Stop"
    ]);
  }
);
