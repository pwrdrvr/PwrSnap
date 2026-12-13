import { spawn } from "node:child_process";
import electronUpdater from "electron-updater";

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

export class LinuxAuthorizationDismissed extends Error {
  constructor() {
    super("Update authorization was dismissed.");
  }
}

export async function installLinuxPackage(format: LinuxPackage, file: string | undefined): Promise<void> {
  if (!file?.startsWith("/") || !file.endsWith("." + format)) throw new Error("No matching Linux update is ready.");
  const command = {
    deb: ["/usr/bin/apt-get", "-o", "DPkg::Lock::Timeout=60", "install", "-y", "--allow-downgrades"],
    rpm: ["/usr/bin/rpm", "-U", "--oldpackage"],
    pacman: ["/usr/bin/pacman", "-U", "--noconfirm"]
  }[format];
  // Drain stderr even for long transactions. A buffer limit must never kill
  // the package manager halfway through an installation.
  await new Promise<void>((resolve, reject) => {
    const child = spawn("/usr/bin/pkexec", ["--disable-internal-agent", ...command, file], {
      shell: false, stdio: ["ignore", "ignore", "pipe"]
    });
    let detail = "";
    child.stderr.on("data", (chunk: Buffer) => {
      detail = (detail + chunk.toString()).slice(-4096);
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else if (code === 126) reject(new LinuxAuthorizationDismissed());
      else reject(new Error(detail.trim() || "Package installation failed."));
    });
  });
}
