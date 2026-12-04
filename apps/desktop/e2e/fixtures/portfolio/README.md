# Portfolio screenshot harness

`e2e/portfolio-shots.spec.ts` captures marketing and portfolio screenshots of
PwrSnap from the real app, filled with invented data. It is a capture job, not
a product test: it is skipped unless `PWRSNAP_PORTFOLIO_SHOTS=1`, and it only
runs on macOS.

Each shot is a lossless PNG, 3200 x 2000 (a 1600 x 1000 window at device scale
factor 2), in the light theme, of the window contents only. That holds up in
print at 300 dpi up to about 10.7 x 6.7 in.

| File | What it shows |
|---|---|
| `01-video-cut-suggestions.png` | A recording in the Library editor: filmstrip, waveform, the speech-based filler cut suggestions, and the "Cut idle" stretch previewed. |
| `02-sizzle-reel-composer.png` | A two-scene Sizzle Reel: clips on the timeline, narration waveform and words, both scripts, and the composer chat. |
| `03-library-ai-drafts.png` | The Library grid with a capture selected and its AI-drafted title, description, filename and tags in the right rail. |
| `04-library-chat-annotations.png` | Library chat beside a capture the agent annotated with an arrow and a box, as real layers. |
| `05-settings-ai-features.png` | Settings > AI Features: where each AI job runs, captions on the on-device Apple model, and the caption fallback. |
| `06-video-render-queue.png` | The video render queue, expanded, with jobs queued, rendering and ready. |
| `07-settings-ai-providers.png` | Settings > AI Providers: the jobs summary and every provider. |

`variants/` holds alternates of some shots, and `debug/` holds page dumps
taken before key steps.

## Running it

The spec opens windows and takes focus, so run it in the PwrSuiteLab E2E VM,
not on your own desktop. Follow "Headed macOS E2E" in
[CONTRIBUTING.md](../../../../../CONTRIBUTING.md), with:

- setup: the usual `nvm install` and `corepack pnpm install --frozen-lockfile`,
  then `command -v ffmpeg || brew install ffmpeg`, then `pnpm build:native`;
- command: `PWRSNAP_PORTFOLIO_SHOTS=1 PWRSNAP_E2E_DISABLE_GPU=1 corepack pnpm
  --filter @pwrsnap/desktop test:e2e e2e/portfolio-shots.spec.ts`;
- artifacts: `apps/desktop/portfolio-shots`.

On a Mac where taking over the screen is fine, the same command works locally.
Set `PWRSNAP_PORTFOLIO_SHOTS_DIR` to write the PNGs somewhere else.

The spec needs ffmpeg (on `PATH`, or in `PWRSNAP_FFMPEG_PATH`), macOS `say`,
and a headless Chromium (Google Chrome if installed, otherwise run
`pnpm --filter @pwrsnap/desktop exec playwright install chromium`).

Run `pnpm build:native` first. Source-app icons come from the native
window-list helper; without it every app chip in the Library shows letters
("SA Safari") instead of an icon, and the spec logs a warning. On a macOS 15
guest the build stops at the speech-transcriber helper, after window-list is
built; that failure does not affect the shots.

## Where the data comes from

Nothing is read from the machine, and nothing here is a real person, company
or product.

- `mock-screens.mjs` is HTML for the invented app screens that become the
  captures: a made-up cereal storefront called Crunch Co., its launch board,
  admin form, release notes and so on.
- `build-fixtures.mjs` renders those screens to PNG with headless Chromium,
  records a 30 s screen recording with speech made by `say`, and makes the reel
  narration. It writes to `assets/`, which is gitignored. The spec runs it
  whenever `assets/.stamp` does not match the generator's sources, so editing
  a mock screen or a script rebuilds the media on the next run.
- `reel-scripts.json` holds the narration for the reel's two scenes.

No model runs. The harness seeds what a model would have produced through the
same paths a real run uses:

- **AI drafts** (title, description, filename, tags) are delivered on
  `events:ai-run:updated`.
- **Chat transcripts** are written as thread sidecars and journals under the
  scratch profile's `Chats` folder before launch; their activity chips are
  sent as live `tool:call` events.
- **The agent's arrow and box** are `layers:upsert` calls shaped like the ones
  the chat tools make.
- **The speech transcript** is a fixture. The filler suggestions come from the
  app's own `extractFillerCandidates` / `mergeFillerSuggestions`, written to
  the editor's suggestions cache, so the panel shows exactly what the app
  would have proposed for that transcript.
- **The Apple Intelligence status** is injected as "ready", because the lab VM
  has no Apple Intelligence. Codex and the other agent CLIs are not installed
  there, so the AI Providers shot shows them as not found.
- **The direct-API connection** ("Workshop server", "Juniper 12B Vision") is a
  fictional loopback endpoint that is never called.

## Things to know

- The Settings and Sizzle Reel windows are capped by the VM's screen height.
  When the window cannot reach 1600 x 1000 natively, the spec lays it out at
  that size with a Chromium device-metrics override, so the page is laid out
  for real at that size and is not upscaled.
- The window is captured without macOS window chrome, so there are no traffic
  lights.
- Steps that only improve a shot, such as waiting for thumbnails or scrubbing
  the playhead, log `soft step ... did not hold` instead of failing. Read the
  log before trusting a shot.
