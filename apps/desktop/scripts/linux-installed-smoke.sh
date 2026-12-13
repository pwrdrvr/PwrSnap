#!/usr/bin/env bash
set -euo pipefail
[[ $EUID != 0 && ${GITHUB_ACTIONS:-} == true ]]
[[ $(readlink -f /usr/bin/pwrsnap) == /opt/PwrSnap/pwrsnap ]]
[[ $(stat -c '%u:%a' /opt/PwrSnap/chrome-sandbox) =~ ^0:(4755|755)$ ]]
[[ -x /usr/bin/pkexec && -x /usr/bin/gjs ]]
export HOME
HOME=$(mktemp -d)
export XDG_CONFIG_HOME="$HOME/config" XDG_CACHE_HOME="$HOME/cache" XDG_DATA_HOME="$HOME/data"
export XDG_SESSION_TYPE=x11
mkdir -p "$HOME/Documents" "$XDG_CONFIG_HOME"
ffmpeg -v error -f lavfi -i color=size=16x16 -frames:v 1 -threads 1 "$HOME/frame.png"
test -s "$HOME/frame.png"
for plugin in pipewiresrc videoconvert pngenc fdsink; do gst-inspect-1.0 "$plugin" >/dev/null; done
gjs -c 'imports.gi.versions.Gtk = "3.0"; imports.gi.versions.Wnck = "3.0";
  const {Gtk, Wnck, Gio, Gst} = imports.gi;
  Gtk.init(null); Gst.init(null); Wnck.Screen.get_default().force_update();'

/usr/bin/pwrsnap >"$HOME/launch.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
for attempt in {1..60}; do
  kill -0 "$pid" 2>/dev/null || break
  db=$(find "$HOME" -name pwrsnap.db -size +0c -print -quit)
  if xdotool search --onlyvisible --class '[Pp]wr[Ss]nap' >/dev/null &&
     [[ -n "$db" ]] &&
     grep -rFq --include='*.log' 'sharp: using the WebAssembly build' "$HOME"; then
    sleep 3
    test "$(sqlite3 -readonly -cmd '.timeout 5000' "$db" 'pragma quick_check')" = ok
    kill -0 "$pid"
    exit 0
  fi
  sleep 1
done
cat "$HOME/launch.log"
exit 1
