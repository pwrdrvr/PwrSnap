// GNOME 50 cannot enable a newly installed local extension by UUID until
// the next login. Only a successful, explicitly requested fresh install
// may opt this account in. Never lift a user or administrator restriction.
const {Gio} = imports.gi;
const shell = new Gio.Settings({schema_id: 'org.gnome.shell'});
const uuid = 'pwrsnap@pwrdrvr.com';
const key = 'enabled-extensions';

function enabledForLogin() {
    if (shell.get_boolean('disable-user-extensions') ||
        shell.get_strv('disabled-extensions').includes(uuid))
        return false;

    const enabled = shell.get_strv(key);
    if (enabled.includes(uuid))
        return true;
    if (ARGV[0] !== 'activate' || !shell.is_writable(key))
        return false;

    // Preserve order and abandon the update if another app just edited it.
    if (JSON.stringify(shell.get_strv(key)) !== JSON.stringify(enabled))
        return false;
    if (!shell.set_strv(key, [...enabled, uuid]))
        return false;
    Gio.Settings.sync();
    return shell.get_strv(key).includes(uuid);
}

print(enabledForLogin() ? 'enabled' : 'disabled');
