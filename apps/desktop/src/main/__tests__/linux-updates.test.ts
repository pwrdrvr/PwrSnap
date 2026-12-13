import { expect, test, vi } from "vitest";
import { createLinuxUpdater, installLinuxPackage, linuxFormat, linuxUpdateAssets } from "../linux-updates";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawnSync: spawn }));
const backend = vi.hoisted(() => {
  const relaunch = vi.fn();
  class FakeUpdater {
    app = { relaunch };
    downloadedUpdateHelper = { file: "" };
    doInstall(_options: {isForceRunAfter: boolean}): boolean {
      throw new Error("Expected native install override");
    }
  }
  return {
    relaunch, autoUpdater: new FakeUpdater(),
    DebUpdater: class extends FakeUpdater {},
    RpmUpdater: class extends FakeUpdater {},
    PacmanUpdater: class extends FakeUpdater {}
  };
});
vi.mock("electron-updater", () => ({default: backend}));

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

  test(`${format} relaunches only after package manager success`, () => {
    const Native = { deb: backend.DebUpdater, rpm: backend.RpmUpdater, pacman: backend.PacmanUpdater }[format];
    backend.autoUpdater = new Native();
    expect(linuxFormat()).toBe(format);
    const updater = createLinuxUpdater(format);
    if (!(updater instanceof Native)) throw new Error("Wrong native download backend");
    const fake = updater as unknown as InstanceType<typeof Native>;
    fake.downloadedUpdateHelper.file = "/tmp/update." + format;
    backend.relaunch.mockClear();
    spawn.mockReturnValue({status: 126, stderr: ""});
    expect(() => fake.doInstall({isForceRunAfter: true})).toThrow(/dismissed/);
    expect(backend.relaunch).not.toHaveBeenCalled();
    spawn.mockReturnValue({status: 0, stderr: ""});
    expect(fake.doInstall({isForceRunAfter: true})).toBe(true);
    expect(backend.relaunch).toHaveBeenCalledTimes(1);
  });

  test(`${format} authorizes only the verified file and fails closed`, () => {
    const path = `/home/Name's Files/package.${format}`;
    spawn.mockClear();
    for (const invalid of [undefined, "relative." + format, path + ".tmp"]) {
      expect(() => installLinuxPackage(format, invalid)).toThrow();
    }
    expect(spawn).not.toHaveBeenCalled();
    for (const status of [126, 127, 1, null, 0]) {
      spawn.mockReturnValue({status, stderr: ""});
      const run = () => installLinuxPackage(format, path);
      if (status === 0) run();
      else expect(run).toThrow();
      const manager = { deb: "apt-get", rpm: "rpm", pacman: "pacman" }[format];
      expect(spawn).toHaveBeenLastCalledWith("/usr/bin/pkexec",
        expect.arrayContaining(["/usr/bin/" + manager, path]), expect.objectContaining({shell: false}));
    }
    expect(spawn).toHaveBeenCalledTimes(5);
  });
}
