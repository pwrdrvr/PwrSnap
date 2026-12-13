import { Script } from "node:vm";
import { expect, test } from "vitest";
import client from "../wayland-screenshot.gjs?raw";

// Exercise the embedded program even on hosts without GJS. The portal
// interleaves unrelated replies and may cancel at any request boundary.
const program = new Script(client);
const session = "/sessions/ours";
const variant = (data: unknown) => ({ deepUnpack: () => data });

function replay(fault: string) {
  const events: string[] = [];
  let method = "";
  let respond: (...args: unknown[]) => void;
  let timeout: () => void;
  const stream = [42, {
    source_type: fault === "untyped" ? undefined : variant(fault === "monitor" ? 1 : 2),
    "pipewire-serial": fault === "serial" ? variant(72) : undefined
  }];
  const streams = fault === "empty" ? [] : fault === "multiple" ? [stream, stream] : [stream];
  const bus = {
    signal_subscribe(...args: unknown[]) {
      respond = args.at(-1) as typeof respond;
      return 1;
    },
    signal_unsubscribe() {},
    call_sync(_service: string, path: string, _iface: string, name: string, args: { data: unknown[] }) {
      if (name === "Get") return variant([variant(fault === "unsupported" ? 1 : 7)]);
      if (name === "Close") {
        events.push(path === session ? "close session" : "close request");
        return variant([]);
      }
      method = name;
      events.push(name);
      if (name === "SelectSources") {
        const [handle, options] = args.data as [string, Record<string, ReturnType<typeof variant>>];
        expect(handle).toBe(session);
        expect(options.types?.deepUnpack()).toBe(2);
        expect(options.multiple?.deepUnpack()).toBe(false);
        expect(options.persist_mode).toBeUndefined();
      }
      return variant(["/requests/" + name]);
    },
    call_with_unix_fd_list_sync(_service: string, _path: string, _iface: string, name: string) {
      events.push(name);
      if (fault === "remote") throw new Error("remote");
      return [variant([0]), { get: (index: number) => index === 0 ? 12 : -1 }];
    }
  };
  const gi = {
    versions: {},
    Gio: { DBus: { session: bus }, DBusCallFlags: {}, DBusSignalFlags: {} },
    GLib: {
      Variant: class {
        constructor(_signature: string, public data: unknown) {}
        deepUnpack() { return this.data; }
      },
      uuid_string_random: () => "request",
      get_monotonic_time: () => 0,
      timeout_add(_priority: number, _ms: number, callback: () => void) {
        timeout = callback;
        return 1;
      },
      Source: { remove() {} },
      close: (fd: number) => events.push("close " + fd),
      MainLoop: { new: () => ({
        run() {
          respond(null, null, "/other", null, null, variant([1, {}]));
          if (method === "Start" && fault === "timeout") return timeout();
          const status = fault === method ? 1 : fault === "denied" && method === "Start" ? 2 : 0;
          respond(null, null, "/requests/" + method, null, null, variant([status, {
            session_handle: variant(session), streams: variant(streams)
          }]));
        },
        quit() {}
      }) }
    },
    Gst: {
      init() {}, State: { PLAYING: "play", NULL: "release" },
      MessageType: { EOS: 1, ERROR: 2 }, SECOND: 1,
      parse_launch(description: string) {
        events.push("pipeline");
        const target = fault === "serial" ? "target-object=72" : "path=42";
        expect(description).toContain("pipewiresrc fd=12 " + target + " num-buffers=1");
        return {
          set_state: (state: string) => events.push(state),
          get_bus: () => ({ timed_pop_filtered: () => ({ type: fault === "encoder" ? 2 : 1 }) })
        };
      }
    }
  };
  const run = () => program.runInNewContext({
    ARGV: ["window"], imports: { gi, system: { exit: (code: number) => { throw new Error("exit " + code); } } }
  });
  return { run, events };
}

const steps = ["CreateSession", "SelectSources", "Start"];

test.each(steps)("cancellation at %s never reads pixels and releases an acquired session", (step) => {
  const { run, events } = replay(step);
  expect(run).toThrow("exit 10");
  expect(events).toEqual([...steps.slice(0, steps.indexOf(step) + 1),
    ...(step === "CreateSession" ? [] : ["close session"])]);
});

test.each(["monitor", "multiple", "empty", "untyped", "denied", "timeout", "unsupported"])(
  "no PipeWire access on %s", (fault) => {
    const { run, events } = replay(fault);
    expect(run).toThrow();
    expect(events).toEqual(fault === "unsupported" ? [] :
      [...steps, ...(fault === "timeout" ? ["close request"] : []), "close session"]);
  }
);

test.each(["success", "serial", "remote", "encoder"])("one window frame lifecycle on %s", (fault) => {
  const { run, events } = replay(fault);
  if (fault === "encoder" || fault === "remote") expect(run).toThrow();
  else run();
  expect(events).toEqual([...steps, "OpenPipeWireRemote",
    ...(fault === "remote" ? [] : ["pipeline", "play", "release", "close 12"]), "close session"]);
});
