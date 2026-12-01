// Run by protocol-file-response.test.ts. No BrowserWindow or operator profile.
const { app, net, protocol } = require("electron");
const fs = require("node:fs/promises");
const { join } = require("node:path");
const { syncBuiltinESMExports } = require("node:module");
const assert = require("node:assert/strict");
const { pathToFileURL } = require("node:url");
const dir = process.argv.at(-1);
const media = join(dir, "range.mp4");
const handles = [];
const open = fs.open;
fs.open = async (...args) => {
  const handle = await open(...args);
  if (args[0] === media) handles.push(handle);
  return handle;
};
syncBuiltinESMExports();

app.setPath("userData", dir);
app.dock?.hide();
protocol.registerSchemesAsPrivileged([{ scheme: "range-probe", privileges: { standard: true, supportFetchAPI: true } }]);
app.whenReady().then(async () => {
  const { fileResponse } = await import(pathToFileURL(join(dir, "response.mjs")).href);
  await fs.writeFile(media, Buffer.alloc(0));
  await fs.truncate(media, 128 * 1024 * 1024);
  protocol.handle("range-probe", request => fileResponse(media, request));
  const seek = range => net.fetch("range-probe://capture/video", { headers: { range } });
  const first = await seek("bytes=1-");
  assert.equal(first.status, 206);
  const reader = first.body.getReader();
  await reader.read();
  // Leave the original native response under backpressure while making
  // another seek. Neither cancel() nor an injected Request signal runs.
  const next = await seek("bytes=10000000-10000015");
  assert.equal((await next.arrayBuffer()).byteLength, 16);
  // Let the finite reads Chromium already requested finish.
  const until = Date.now() + 2000;
  while (handles.some(h => h.fd >= 0) && Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(handles.length >= 2);
  assert.equal(handles.filter(h => h.fd >= 0).length, 0, "abandoned native range holds a file open");
  await reader.cancel();
}).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
