# PwrSnap on Linux

Choose a glibc desktop on AMD64 (`x64`) or ARM64 (`arm64`). The SQLite
binding requires glibc 2.34 and GLIBCXX_3.4.29. CI tests installed startup on
Ubuntu 24.04. Other distributions need compatible desktop services.

## Downloads and verification

The [release page](https://github.com/pwrdrvr/PwrSnap/releases) has
versioned packages and identical stable filenames. Use the following names
under [the latest stable release](https://github.com/pwrdrvr/PwrSnap/releases/latest)
after the first Linux release is promoted.

| Package | AMD64 | ARM64 |
| --- | --- | --- |
| Debian | PwrSnap-linux-x64.deb | PwrSnap-linux-arm64.deb |
| RPM | PwrSnap-linux-x64.rpm | PwrSnap-linux-arm64.rpm |
| pacman | PwrSnap-linux-x64.pacman | PwrSnap-linux-arm64.pacman |
| Portable | PwrSnap-linux-x64.tar.gz | PwrSnap-linux-arm64.tar.gz |

Download the matching `PwrSnap-linux-x64-SHA256SUMS` or
`PwrSnap-linux-arm64-SHA256SUMS` from the same release. Run
`sha256sum --check --ignore-missing PwrSnap-linux-x64-SHA256SUMS` for AMD64
and confirm your file reports OK. Substitute arm64 throughout for ARM64.
The checksums detect corruption. Linux packages are unsigned.

Install with `sudo apt install ./PwrSnap-linux-x64.deb`,
`sudo dnf install ./PwrSnap-linux-x64.rpm` or
`sudo pacman -U ./PwrSnap-linux-x64.pacman`. Launch PwrSnap from the
applications menu or run `pwrsnap` as your desktop user. Native installs
check the selected release track using `latest-linux.yml` (AMD64) or
`latest-linux-arm64.yml` (ARM64). Restart closes Sizzle after you save
or discard edits, then asks Polkit to authorize apt-get, rpm or pacman.
A graphical authentication agent is required. Canceling the close or
dismissing authorization leaves the download ready for another Restart.
If dependencies change, use your distribution's installer.

For portable use, extract the tarball into a new directory and run
`./pwrsnap` there. Use a system supporting unprivileged user namespaces.
On systems where sandbox startup is blocked, use the native package.
Keep Electron's sandbox enabled. To update, quit PwrSnap, verify the new
archive and replace the extracted directory.

## Desktop services

Native packages declare the capture tools. Portable users need GTK 3,
NSS, ALSA, GBM, libsecret, GLib tools, XDG utilities, the desktop portal
and the distribution's FFmpeg CLI on PATH. Available video codecs depend
on that FFmpeg build. The macOS and Windows FFmpeg binaries are separate.

- GNOME Wayland uses Mutter ScreenCast, PipeWire and `/usr/bin/gjs` with
  Gio, GLib and GStreamer 1.0 introspection. Install the PipeWire, base
  and good plugins for pipewiresrc, videoconvert, pngenc and fdsink.
  Configure the portal backend for your session. Multi-display region
  selection uses the system screenshot picker with confirmation.
- **Capture Window** on Wayland uses the system window picker by default,
  including on multiple displays. On GNOME Shell 50 with one display, the
  [optional GNOME Window Picker](linux-tray-support.md#optional-gnome-window-picker)
  adds window snapping to Quick Capture and opens PwrSnap’s own selector
  for Capture Window. It also needs `gnome-extensions` and the GStreamer
  `videocrop` element.
- X11 window snapping uses GJS with GTK/GDK 3 and Wnck 3 introspection
  and an EWMH window manager.
- See [tray support](linux-tray-support.md) for desktop-specific limitations.
