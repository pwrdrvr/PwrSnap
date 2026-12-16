import { Script } from "node:vm";
import fc from "fast-check";
import { expect, test } from "vitest";
import loginScript from "../gnome-extension-login.gjs?raw";

const script = new Script(loginScript);
const uuid = "pwrsnap@pwrdrvr.com";

// Execute the shipped GJS helper with a stand-in for the GNOME preferences
// service. The only permissible write appends this UUID to an unchanged list.
test("login activation preserves every other extension and honors restrictions", () => {
  fc.assert(fc.property(fc.record({
    others: fc.array(fc.string(), { maxLength: 12 }),
    existing: fc.boolean(), activate: fc.boolean(), writable: fc.boolean(),
    globalOff: fc.boolean(), disabled: fc.boolean(), concurrentEdit: fc.boolean()
  }), ({ others, existing, activate, writable, globalOff, disabled, concurrentEdit }) => {
    const before = existing ? [uuid, ...others] : others;
    let enabled = [...before];
    let reads = 0;
    const writes: string[][] = [];
    class Settings {
      static sync() {}
      get_boolean() { return globalOff; }
      is_writable() { return writable; }
      get_strv(key: string) {
        if (key === "disabled-extensions") return disabled ? [uuid] : [];
        expect(key).toBe("enabled-extensions");
        if (++reads === 2 && concurrentEdit) enabled = [...enabled, "other@example.org"];
        return [...enabled];
      }
      set_strv(key: string, next: string[]) {
        expect(key).toBe("enabled-extensions");
        writes.push([...next]);
        enabled = [...next];
        return true;
      }
    }
    let outcome = "";
    script.runInNewContext({
      imports: { gi: { Gio: { Settings } } }, ARGV: [activate ? "activate" : "status"],
      print: (message: string) => { outcome = message; }
    });
    const allowed = !globalOff && !disabled;
    const append = allowed && activate && writable && !before.includes(uuid) && !concurrentEdit;
    expect(writes).toEqual(append ? [[...before, uuid]] : []);
    expect(outcome).toBe(allowed && enabled.includes(uuid) ? "enabled" : "disabled");
  }));
});
