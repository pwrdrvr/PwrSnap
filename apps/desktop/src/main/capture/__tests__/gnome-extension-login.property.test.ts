import { Script } from "node:vm";
import fc from "fast-check";
import { expect, test } from "vitest";
import loginScript from "../gnome-extension-login.gjs?raw";

const script = new Script(loginScript);
const uuid = "pwrsnap@pwrdrvr.com";

// Execute the shipped GJS helper with a stand-in for the GNOME preferences
// service. A writer can always commit after the last read and before a write.
test("login activation preserves every other extension and honors restrictions", () => {
  fc.assert(fc.property(fc.record({
    others: fc.array(fc.string(), { maxLength: 12 }),
    existing: fc.boolean(),
    globalOff: fc.boolean(), disabled: fc.boolean()
  }), ({ others, existing, globalOff, disabled }) => {
    const before = existing ? [uuid, ...others] : others;
    const edited = [...before, "other@example.org"];
    let enabled = before;
    let lastCommitted = before;
    class Settings {
      static sync() {}
      get_boolean() { return globalOff; }
      is_writable() { return true; }
      get_strv(key: string) {
        if (key === "disabled-extensions") return disabled ? [uuid] : [];
        expect(key).toBe("enabled-extensions");
        return [...enabled];
      }
      set_strv(key: string, next: string[]) {
        expect(key).toBe("enabled-extensions");
        // The other app commits after the last read, just before set_strv.
        lastCommitted = edited;
        enabled = [...next];
        return true;
      }
    }
    let outcome = "";
    script.runInNewContext({
      imports: { gi: { Gio: { Settings } } }, ARGV: ["activate"],
      print: (message: string) => { outcome = message; }
    });
    const allowed = !globalOff && !disabled;
    expect(enabled).toEqual(lastCommitted);
    expect(outcome).toBe(allowed && before.includes(uuid) ? "enabled" : "disabled");
  }));
});
