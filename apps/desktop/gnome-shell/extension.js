// SPDX-License-Identifier: MIT
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

function rect({x, y, width, height}) {
    return {x, y, width, height};
}

function snapshot() {
    const display = global.display;
    if (Main.sessionMode.isLocked || Main.sessionMode.isGreeter ||
        Main.overview.visible || display.get_n_monitors() !== 1)
        return null;

    const [x, y] = global.get_pointer();
    const workspace = global.workspace_manager.get_active_workspace();
    const types = new Set([Meta.WindowType.NORMAL, Meta.WindowType.DIALOG,
        Meta.WindowType.MODAL_DIALOG, Meta.WindowType.UTILITY]);
    const candidates = workspace.list_windows().filter(w =>
        types.has(w.get_window_type()) && w.showing_on_its_workspace() &&
        !w.minimized && !w.is_override_redirect());
    if (candidates.length > 1024)
        return null;

    const tracker = Shell.WindowTracker.get_default();
    const windows = display.sort_windows_by_stacking(candidates).reverse().map(w => {
        const app = tracker.get_window_app(w);
        // A window-backed Shell.App can derive display text from a window.
        // Use only the application class when there is no desktop entry.
        const id = app?.get_id();
        const desktopEntry = id && !id.startsWith('window:');
        return {
            windowId: w.get_id(),
            sequence: w.get_stable_sequence(),
            pid: w.get_pid(),
            bounds: rect(w.get_frame_rect()),
            buffer: rect(w.get_buffer_rect()),
            appName: (desktopEntry ? app.get_name() : w.get_wm_class())?.slice(0, 256) ?? null,
            bundleId: desktopEntry ? id.slice(0, 256) : null,
        };
    });
    return {version: 1, monitor: rect(display.get_monitor_geometry(0)), cursor: {x, y}, windows};
}

// One immutable reply per connection in the user's private runtime directory.
// No input, commands, image capture, polling or per-window event subscriptions.
export default class PwrSnapExtension extends Extension {
    enable() {
        const name = GLib.getenv('WAYLAND_DISPLAY');
        const runtime = GLib.getenv('XDG_RUNTIME_DIR');
        if (!runtime || !name || !/^[\w.-]+$/.test(name))
            return;

        const path = GLib.build_filenamev([runtime, `pwrsnap-${name}.sock`]);
        const file = Gio.File.new_for_path(path);
        // A Shell crash can leave a socket behind. Never replace a file,
        // symlink or FIFO found at the same path.
        if (file.query_exists(null)) {
            const info = file.query_info('unix::mode', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
            if ((info.get_attribute_uint32('unix::mode') & 0o170000) !== 0o140000)
                return;
            file.delete(null);
        }
        const service = new Gio.SocketService();
        service.add_address(Gio.UnixSocketAddress.new(path), Gio.SocketType.STREAM,
            Gio.SocketProtocol.DEFAULT, null);
        this._service = service;
        this._file = file;
        this._incoming = service.connect('incoming', (_service, connection) => {
            if (this._pending || !connection.get_socket().get_credentials().is_same_user(new Gio.Credentials())) {
                connection.close(null);
                return true;
            }
            this._send(connection);
            return true;
        });
        service.start();
    }

    async _send(connection) {
        const cancel = new Gio.Cancellable();
        this._pending = cancel;
        this._timeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            this._timeout = 0;
            cancel.cancel();
            return GLib.SOURCE_REMOVE;
        });
        try {
            const bytes = new TextEncoder().encode(JSON.stringify(snapshot()));
            await new Promise((resolve, reject) => {
                connection.get_output_stream().write_all_async(bytes, GLib.PRIORITY_DEFAULT,
                    cancel, (stream, result) => {
                        try {
                            resolve(stream.write_all_finish(result));
                        } catch (e) {
                            reject(e);
                        }
                    });
            });
        } catch {
            // A disconnected reader or an unavailable window invalidates this request.
        } finally {
            if (this._pending === cancel)
                this._clearPending();
            connection.close(null);
        }
    }

    _clearPending() {
        if (this._timeout)
            GLib.Source.remove(this._timeout);
        this._timeout = 0;
        this._pending?.cancel();
        this._pending = null;
    }

    disable() {
        this._clearPending();
        if (!this._service)
            return;
        this._service.disconnect(this._incoming);
        this._service.stop();
        this._service.close();
        this._service = null;
        if (this._file.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null) === Gio.FileType.SPECIAL)
            this._file.delete(null);
        this._file = null;
    }
}
