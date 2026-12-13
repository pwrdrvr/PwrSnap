import { EventEmitter } from "node:events";
import { expect, test, vi } from "vitest";
import { installLinuxPackage, linuxUpdateAssets } from "../linux-updates";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));

for (const format of ["deb", "rpm", "pacman"] as const) {
  test(`${format} selects only the release tag and native CPU`, () => {
    for (const arch of ["arm64", "x64"] as const) {
      const cpu = {
        arm64: { deb: "arm64", rpm: "aarch64", pacman: "aarch64" },
        x64: { deb: "amd64", rpm: "x86_64", pacman: "x64" }
      }[arch][format];
      expect(linuxUpdateAssets(arch, format, "v1.2.3-alpha.1")).toEqual([
        arch === "x64" ? "latest-linux.yml" : "latest-linux-arm64.yml",
        `PwrSnap-1.2.3-alpha.1-linux-${cpu}.${format}`
      ]);
    }
  });

  test(`${format} authorizes only the verified file and waits for the package manager`, async () => {
    const path = `/home/Name's Files/package.${format}`;
    spawn.mockClear();
    for (const invalid of [undefined, "relative." + format, path + ".tmp"]) {
      await expect(installLinuxPackage(format, invalid)).rejects.toThrow();
    }
    expect(spawn).not.toHaveBeenCalled();
    for (const status of [126, 127, 1, null, 0, "error"]) {
      const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
      spawn.mockReturnValueOnce(child);
      const result = installLinuxPackage(format, path);
      const manager = { deb: "apt-get", rpm: "rpm", pacman: "pacman" }[format];
      expect(spawn).toHaveBeenLastCalledWith("/usr/bin/pkexec",
        expect.arrayContaining(["/usr/bin/" + manager, path]), expect.objectContaining({shell: false}));
      if (status === "error") child.emit("error", new Error("spawn failed"));
      else child.emit("close", status);
      if (status === 0) await expect(result).resolves.toBeUndefined();
      else if (status === 126) await expect(result).rejects.toThrow(/dismissed/);
      else await expect(result).rejects.toThrow(/failed/i);
    }
    expect(spawn).toHaveBeenCalledTimes(6);
  });
}
