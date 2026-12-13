import { spawnSync } from "node:child_process";
import electronUpdater, { type BaseUpdater } from "electron-updater";

export type LinuxPackage = "deb" | "rpm" | "pacman";

// electron-updater reads resources/package-type. Its fallback is AppImage,
// which does not apply to our tar archives or an unknown installation.
export function linuxFormat(): LinuxPackage | undefined {
  if (process.arch !== "arm64" && process.arch !== "x64") return undefined;
  const updater = electronUpdater.autoUpdater;
  if (updater instanceof electronUpdater.DebUpdater) return "deb";
  if (updater instanceof electronUpdater.RpmUpdater) return "rpm";
  if (updater instanceof electronUpdater.PacmanUpdater) return "pacman";
  return undefined;
}

export function linuxUpdateAssets(arch: string, format: LinuxPackage, tag: string): string[] {
  const cpu = arch === "arm64"
    ? (format === "deb" ? "arm64" : "aarch64")
    : { deb: "amd64", rpm: "x86_64", pacman: "x64" }[format];
  return [
    arch === "arm64" ? "latest-linux-arm64.yml" : "latest-linux.yml",
    `PwrSnap-${tag.replace(/^v/, "")}-linux-${cpu}.${format}`
  ];
}

export function installLinuxPackage(format: LinuxPackage, file: string | null | undefined): void {
  if (!file?.startsWith("/") || !file.endsWith("." + format)) throw new Error("No matching Linux update is ready.");
  const command = {
    deb: ["/usr/bin/apt-get", "-o", "DPkg::Lock::Timeout=60", "install", "-y", "--allow-downgrades"],
    rpm: ["/usr/bin/rpm", "-U", "--oldpackage"],
    pacman: ["/usr/bin/pacman", "-U", "--noconfirm"]
  }[format];
  const result = spawnSync("/usr/bin/pkexec", ["--disable-internal-agent", ...command, file], {
    shell: false, encoding: "utf8", stdio: ["ignore", "ignore", "pipe"]
  });
  if (result.error) throw result.error;
  if (result.status === 126) throw new Error("Update authorization was dismissed.");
  if (result.status !== 0) throw new Error(result.stderr.trim() || "Package installation failed.");
}

// Retain the native backend's extension selection, SHA512 verification and
// quit latch. Pass the raw archive as one argument. A failed dpkg invocation
// followed by a successful dependency repair would falsely report success.
export function createLinuxUpdater(format: LinuxPackage): BaseUpdater {
  switch (format) {
    case "deb":
      return new class extends electronUpdater.DebUpdater {
        protected override doInstall(options: { isForceRunAfter: boolean }): boolean {
          installLinuxPackage(format, this.downloadedUpdateHelper?.file);
          if (options.isForceRunAfter) this.app.relaunch();
          return true;
        }
      }();
    case "rpm":
      return new class extends electronUpdater.RpmUpdater {
        protected override doInstall(options: { isForceRunAfter: boolean }): boolean {
          installLinuxPackage(format, this.downloadedUpdateHelper?.file);
          if (options.isForceRunAfter) this.app.relaunch();
          return true;
        }
      }();
    case "pacman":
      return new class extends electronUpdater.PacmanUpdater {
        protected override doInstall(options: { isForceRunAfter: boolean }): boolean {
          installLinuxPackage(format, this.downloadedUpdateHelper?.file);
          if (options.isForceRunAfter) this.app.relaunch();
          return true;
        }
      }();
  }
}
