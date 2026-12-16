// Only report a pre-existing preference. GNOME owns the entire list and
// offers no atomic append. Enable by UUID once Shell discovers the install.
const {Gio} = imports.gi;
const shell = new Gio.Settings({schema_id: 'org.gnome.shell'});
const uuid = 'pwrsnap@pwrdrvr.com';
const enabled = !shell.get_boolean('disable-user-extensions') &&
    !shell.get_strv('disabled-extensions').includes(uuid) &&
    shell.get_strv('enabled-extensions').includes(uuid);
print(enabled ? 'enabled' : 'disabled');
