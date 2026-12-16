# PwrSnap architecture and direction

The durable decisions — what PwrSnap is, and the shape choices that are
still true. It replaces the historical phase plans that used to live in
`docs/plans/` (pruned 2026-09-03); it deliberately carries **no** task
lists, phase order, or status tracking. Those belong in issues and PRs.

- **Enforcement rules** (the things a change can violate) live in
  [AGENTS.md](../AGENTS.md). This file explains *why*; AGENTS.md says
  *what you must not break*.
- **Post-incident notes** live in [docs/solutions/](solutions/).
- **Shipped-behavior docs** live beside this file — the
  [bundle format spec](architecture-bundle-format.md),
  [release runbook](desktop-release-runbook.md),
  [Windows guide](windows/README.md),
  [Windows port status](windows/port-status.md),
  [Windows signing](desktop-windows-signing.md),
  [ffmpeg builds](ffmpeg-build-reference.md),
  [third-party notices](third-party-license-notices.md),
  [third-party agents over MCP](mcp-third-party-agents.md).

## What PwrSnap is

A capture, annotate, and share tool that replaces SnagIt — ships on macOS
and Windows, MIT licensed, from PwrDrvr LLC.

The founding complaints it exists to answer: SnagIt's subscription pricing,
its sluggish region selector over remote desktop, its hand-tuned arrows that
look like needles on retina captures, a history browser that loses your place
when you edit, no AI, and a separate $300 product for video.

The shortest goal it is measured against is unchanged: **⌘⇧C → screenshot →
clipboard → paste into Slack.** Everything else is layered on top of that
path staying instant.

**On GNOME Wayland, local still captures can use Mutter directly.** Quick
Capture and Full Screen on one display, and each tile of All Screens, ask
the compositor for one frame through PipeWire. The system's GJS process
encodes it with GStreamer and closes the session. No stream stays open
between captures. All Screens uses one backend throughout. If Mutter fails
after the first tile, the operation stops because a portal pick cannot
identify the missing display. The selector and crop share the same PNG.
Programmatic callers keep the Electron permission flow. Full Screen on multiple displays
keeps the portal picker. On multi-display Wayland, PwrSnap offers the
desktop's own interactive Screenshot portal when available. That lets
the compositor handle selection without relying on global pointer
coordinates or placing PwrSnap's selector over the wrong display. PwrSnap
asks the user to confirm the returned screenshot before importing it
because the portal may capture the entire desktop.

**Window Capture on Wayland** uses the optional
[GNOME companion](linux-tray-support.md#optional-gnome-window-picker) on
one display. Quick Capture offers installation once and Capture Window
can retry setup. Until snapping is available, users can explicitly choose
the system window list. The companion supplies logical window frames and pointer coordinates to
the same picker Quick Capture uses. The desktop app asks Mutter for the
selected window by ID and checks its identity and dimensions again after
capture. Other configurations delegate selection to the ScreenCast portal. PwrSnap accepts only one stream identified
as a window, reads one frame from the session's PipeWire connection and
closes the session. No display coordinates or window titles are inferred.

On X11 the desktop window manager can provide the visible window stack
for snapping and attribution. PwrSnap never substitutes XWayland enumeration
for the compositor's window list because it would miss native windows.

**The selector covers every display on supported desktops.** With more than one display, a
still's selector freezes and shows all of them at once — the display under
the cursor first, so its time-to-first-paint does not grow with the number
of monitors. A pick is any window on any display, a window straddling two,
or a whole display; picks on several displays make one capture, their union
box transparent outside the picks, composed from each display's frozen
snapshot at the sharpest contributing scale. A recording is still one
rectangle on one display. The Snap / Burst / Record chooser, with its
source chips, microphone meter and camera preview, lives in exactly one
display's selector at a time, so there is never more than one microphone
stream. It is the display the user is working on, not the one under the
cursor at hotkey time: it follows the keyboard, which follows the pointer.
Main revokes the chooser from the old display, waits for that renderer to
release its microphone and camera, and then grants it to the new one. The
grant carries the user's choices (mode, cursor, sources, devices, burst rate
and limit) and leaves each display's picks alone. Record and Burst still need
a single pick on a single display.

**A multi-pick can be a set instead of one image.** The selector's output
shape has three answers: Windows (the union box, transparent between the
picks), Box (the union box, opaque), and Separate, which saves one
ordinary capture per pick. A set has no record kind and no bundle concept
of its own: each item is a normal v2 bundle with its own source app, window
title, pixel density and (for at most one item) cursor layer, cropped exactly
as a lone pick of the same rect would be. When 2+ items are saved together
(from Multi-pick Separate, Burst Review's default **Keep as group**, or
Cart's **Save as group**), they share a nullable non-FK `set_id` and 0-based
`set_index` in SQLite (migration `0040_capture_sets.sql`) and in
`BundleManifestV2`, so `.pwrsnap` import and the boot filename maintenance
pass recover groups if the SQLite index is rebuilt. The clipboard, editor,
and enrichment paths stay unaware that sets exist; the float-over opens on
the first pick and the rest wait in its recent-snaps rail. In the Library
Grid and Reel, `library:list` (`collapseSets: true`) collapses live captures
sharing a `set_id` into one stacked card (represented by its newest live
member, preserving O(log N) keyset pagination via `idx_captures_recency` +
covering `idx_captures_set_member`, with `set_count` and up to 3 ordered
preview thumbnails). Selecting a group shows an inline member filmstrip on
the stage to inspect, edit, detach (`library:removeFromSet`), or trash
individual members without cluttering the main reel, and reuses
`CartExportPanel` in `DetailRail` for Copy all, Zip, and Contact Sheet
export. Trashing a group moves all members to Trash as one undoable batch;
removing or trashing down to one remaining member unwraps it back into a
plain snap (and 1-click Undo restores the group).

Two things it is **not**:

- **Not an image editor.** PwrSnap is an annotator. The layer model is
  plumbing that makes annotations composable and machine-writable — it is
  not an invitation to build Photoshop. New surface that only makes sense
  to someone editing images, rather than someone marking up a screenshot,
  is out of scope by default.
- **Not an AI product with a capture feature.** AI is a second user of the
  same primitives a human uses. An AI-placed arrow is an ordinary arrow that
  happens to carry `source: "ai"`.

## Storage: data, not pixels

The source raster is immutable. Every annotation is structured data, and the
composite is rendered on demand and cached, keyed by content.

This is the single decision the most code depends on. It is what makes
per-annotation undo a delete rather than a frame reconstruction, keeps one
raster on disk instead of two, lets AI propose an annotation as data the
user can accept or reject, and keeps OCR and search running against
unredacted pixels while the user sees the redacted composite.

The *shape* of that data has changed and will change again — the original
flat `overlays` SQLite table is gone, replaced by the v2 layer tree. The
principle is what carries forward, not the schema.

**Captures are files the user owns.** `.pwrsnap` bundles live in the user's
Documents folder (`~/Documents/PwrSnap` by default, relocatable), not buried
in application support. SQLite is an *index* over those bundles — fast
listing, search, and metadata — never the only copy of a user's work. A
wiped `userData` must cost the user their index, not their captures.

That choice is why `~/Documents` access is on the critical path, and why
main-thread synchronous reads under the captures roots are forbidden — see
AGENTS.md §"Never block the main thread on a TCC-gated path".

**Bundle format v2 (layer tree) is the only format.** See AGENTS.md
§"Bundle format v2" for the current rules, and
[docs/architecture-bundle-format.md](architecture-bundle-format.md) for the
format specification and its design rationale. Read that document's §Status
first; it marks which of its own sections are historical.

**A new annotation kind is invisible to the builds before it.** A vector
layer's `shape` is a zod discriminated union, so a build that predates a
kind cannot parse a layer that carries it. The freehand `stroke` kind (the
Draw tool: pen, marker, airbrush) is the current example. On a build without
it:

- The Library, editor, thumbnails and exports skip the stroke row (logged
  by `listLayerTree`) and render everything else. Strokes are missing from
  anything that build copies or exports.
- Edits that build makes to such a capture reach SQLite but not the
  bundle: repack refuses a durable history it cannot parse, so the
  `.pwrsnap` keeps its strokes and does not pick up those edits until a
  newer build repacks it.
- Opening or importing such a `.pwrsnap` (Finder, AirDrop) fails whole:
  the layer document does not parse. A copied layer fragment that holds a
  stroke fails its schema check the same way.
- A Draw slot in the tool bag reads as an empty slot. An unrelated
  settings write keeps it on disk; saving the bag from that build replaces
  it. `editor.toolStyles.draw` is an unknown key there and survives.

Nothing is lost on disk by opening a capture in an older build. What that
build cannot do is show the strokes, or move its own edits to the capture
into the bundle. Adding a kind is still additive (no `schemaVersion` bump),
but it is not free; weigh it against reusing an existing kind.

**Presenter cameras are separate sources.** In the capture selector the
camera is a source chip beside the microphone (`K`); arming it opens a live
preview, and its caret a device list. A sandboxed Electron renderer
records the selected camera to its own immutable file; it is never muxed into
or painted onto the screen original. `<capture-id>.camera` beside the screen
file holds the source and a timing/hash manifest. Copy, trash, restore and
purge treat both sources as one capture. Source time maps through a stored
camera-start minus screen-start offset (the native host clock converted through UTC on macOS,
gdigrab's input timestamp on Windows); an editor sync adjustment can refine it.
Earlier macOS recordings whose incompatible uptime epochs put the entire camera
hours outside the screen timeline are recovered on read by aligning their ends.
This is labelled estimated timing; the source, manifest and stored index remain
untouched. In UI copy CAMERA is the source (device, file, timeline lane) and
PRESENTER is the object drawn on the canvas; "avatar" is the schema's name only.
The presenter is edited as an object on the Library's video stage, never in a
form: select it, drag it (it snaps to the edges and centre lines), resize it
from a corner, and use the toolbar that rides above it for look, framing,
mirror, position, size and frame-step sync. The timeline's camera lane shows
where the camera ran, and dragging it is the sync control.
During native macOS recording, the same camera stream may appear in a
nonfocusable preview outside the recorded rectangle. Native ScreenCaptureKit
must confirm its explicit window exclusion before the preview becomes visible.
Missing exclusion, changed display geometry, or no free area hides the preview;
other platforms keep it hidden. Electron content protection alone is insufficient.

Background removal uses the bundled Apache-2.0 MediaPipe landscape selfie
segmenter in a worker on both platforms. It is a soft person mask, with
imperfect hair and fast-motion edges. Raw recording never depends on a mask
pass. Masks and composed videos are disposable caches keyed by source hash,
model revision and processing settings. Nothing uploads camera frames.
The agent owns presenter preparation in split mode; reel scenes request it
through the video command bus. Shared mask and composition jobs survive one
consumer cancelling while another still needs them. Cache cleanup aborts and
drains these jobs in the owning process before removing their files.
Crop, placement, size, mirror, background, outline shape, visibility and sync
adjustment are data: a Library default and optional independent overrides on
each reel scene. A scene inherits the recording's presenter until it is edited,
in the scene inspector or on the paused reel stage; either writes the scene's
own copy. Within one recording, a kept piece (between splits)
can carry its own presenter: these are source-time spans stored apart from
the cut list, so re-trimming never re-times them, and outside any span the
recording's presenter shows. Scene overrides replace both. A cut-out's edge
tightness ramps the soft mask with the same lookup in preview and in FFmpeg.
A recording nobody has edited gets a computed default
for its camera and canvas aspect (a head-and-shoulders cut-out flush in the
bottom-right, unmirrored). Every renderer resolves the style through the same
shared geometry (`packages/shared/src/presenter.ts`), and circle and rounded
outlines use one corner-radius rule in CSS and in the FFmpeg alpha mask, so the
stage preview and the exported file agree.
Preview overlays the camera at the screen's source time; export composes it
on the final reel canvas before applying cuts and speed changes, so letterboxing
the screen never moves the presenter. The delivered video is
opaque, and the original camera remains editable.

**Recorded audio remains editable.** On macOS, the capture selector
offers independent system-audio and microphone choices, both
opt-in, with a live level meter on the microphone. The original MP4
**retains separate tracks** — that is the invariant; everything else is
a rendering of it. Muting or replacing audio in a reel never changes the
original recording. The current Windows recorder is video-only, and main
gates the audio chips on the backend's own capability table — it simply
withholds the source set the selector would render — so a source that
cannot be recorded is absent from the UI, never present-but-doomed.

**Sources are chosen by device, before the take.** The microphone and
camera chips name the device the take will record from, and their device
pickers save the choice as `recording.microphoneDevice` / `.cameraDevice`
(`null` follows the system default). Turning a source on or off is still a
per-take decision that is never written back. A saved device carries
Chromium's `deviceId`, which the selector and the camera recorder open it by,
and its name. The name is the fallback when the per-profile salt changes the
id, and it is the only key the native microphone recorder can use:
AVFoundation knows nothing of Chromium ids, so `recording:start` carries
`microphoneDevice: { label }` and the recorder matches it against the
attached inputs. Chromium's label is not always the CoreAudio name, so the
match is a ladder: the device name, ignoring the trailing "(Built-in)" /
"(USB)" tag Chromium adds; then the input's data source name, which Chromium
uses for some virtual devices; then the one Bluetooth input whose name
contains the label as whole words, because Chromium shows a headset's product
name ("AirPods") where macOS shows the owner's name for it. Two such headsets
are not guessed between. A name that matches nothing fails the start rather than
recording a different microphone than the chip showed. That failure is the
backstop, not the path a user meets: when the chip never opened the microphone
(a Quick Capture that only offers Record), Record first lists the inputs, and a
saved device that has gone opens the picker on the system default, with a note
saying so, instead of starting. A chip that did open the microphone already fell
back to the default and names it. The microphone picker's
gain check (a dBFS peak meter with a peak hold and a clip latch, and a short
record-and-play-back test) runs on the selector's own preview stream and keeps
the test in renderer memory. It never reaches the take or the disk, and it
does not exist once a take is live.

Because a two-track MP4 plays only its first track in ordinary players,
every path that hands audio to something outside PwrSnap mixes the
selected tracks into one AAC stream: MP4 export, native sizzle audio,
and in-app playback all do. Playback cannot filter on the way out, so it
asks `video:playback` for a URL and main answers with either the capture
itself or a cached, stream-copied rendition whose audio is the same mix
(`prepareVideoPlayback`). A recording whose audible track is not track 0
— system audio armed with nothing playing through it, in front of a good
microphone — is the case that needs it.

Keeping the stems in the source file is what leaves that door open:
mixing at record time would close it permanently, for every recording
already made.

**A video's edit is data too.** Trimming and cutting never touch the
recording. The edit is a list of KEPT spans in source time
(`VideoCaptureMetadata.segments`; the model is
`packages/shared/src/video-segments.ts`): a gap between spans is a cut,
touching spans are a split, and `defaultRange` stays the outer range so
every consumer that understands one range keeps working. Exports render
the spans and Library playback plays them (loop only decides whether the
edit repeats); the timeline never ripples. The Library timeline, MCP agents
(`pwrsnap_video_edit` → `video:edit`) and the in-app chat (`edit_video`)
all edit that one list, and the Library adopts an agent's edit as an
ordinary undoable change. Sizzle reels read the edit live: a video clip
plays its trim window minus the capture's interior cuts — and a clip with
no trim of its own takes the Library's current in/out as that window — so
editing a recording in the Library re-edits every reel that uses it on the
next preview and render. A clip that needs the removed footage back opts
out (`useCaptureCuts: false`) without touching the capture. Agents decide
what to cut without seeing a frame: `video:inspect` returns a
run-length-encoded on-screen activity track with the still stretches
already found. A stretch counts as still only if the picture holds AND the
recorded audio stays below speech level, because a static screen with someone
talking over it is content, not idle. One cached ffmpeg pass per capture
(`recording/video-activity.ts`), a derived-cache lane like the filmstrip
and waveform. Optional speech-to-text filler cut suggestions
(`video:fillerSuggestions`, `recording/video-fillers.ts`) layer cleanly on top
of the same non-destructive segment model: manual editing never depends on
transcription, nothing runs automatically on open, and nothing cuts speech
until the user accepts a proposal (every accept or batch apply commits through
`video:edit` and reverts with `⌘Z`). On macOS 26+ the bundled
`PwrSnapSpeechTranscriber` helper runs on-device Apple `SpeechAnalyzer`
transcription (preferring the microphone track when present) and verifies
contextual discourse fillers and false starts with a fresh, tool-less Apple
Foundation Models (`SystemLanguageModel.default`) before/after grammar check,
degrading cleanly to deterministic hesitation and stutter detection when Apple
Intelligence is unavailable. Off-device OpenAI Whisper transcription is never
triggered automatically and requires explicit operator opt-in. Derived filler
analyses cache under `<cacheRoot>/video/<id>/` through the derived-cache
admission gate.

**A frame of a video becomes an ordinary snap.** Copy Frame and Save Frame
as Snap (the video stage's right-click menu and the export panel's FRAME
row) take the frame on screen AT OR BEFORE the playhead — the one the
player is showing — never the nearest frame after it, decoded once into the
derived cache (`recording/video-frame-still.ts`). A saved frame is captured
at its moment in the recording (the stop time minus the time left), not at
the moment of the save.

**Burst is a recording that produces stills.** The chooser's third mode
runs the same recorder, HUD and take lifecycle as a video. The recorder
writes lossless stills of one rectangle at full pixel resolution, up to ten
a second, into a ring that keeps the newest 300
(`native/recorder/burst.swift`). A frame is written only when it differs
from the last still kept by more than a text caret's worth of pixels, each
changed by more than an invisible 3/255 (`native/recorder/frame-change.swift`).
ScreenCaptureKit's own change signal is not enough: it reports frames whose
pixels are identical. The pointer is never painted into a burst's stills:
with the cursor on, the recorder tracks it beside them
(`native/recorder/pointer.swift`), so moving it alone is not a change. The
review draws it on top, and a kept still gets it back as the same removable
Cursor layer a screenshot has. It records no sound or camera,
and `recording:start` refuses a burst that asks for them. At Stop the
recording service hands the temp directory to a burst session
(`burst/burst-session.ts`), which owns it from then on. The Burst Review
window shows the stills from that directory, lets the user cull unwanted
stills with undo/redo, preview the chosen stills as a live contact sheet, and
export them directly (contact sheet copy/save/drag, multi-file clipboard
copy/drag, or Zip) without saving anything to the Library. Exported clipboard
files stage outside the burst temp directory (`pwrsnap-burst-clipboard`) so
pasting survives closing the burst, and once exported, Done/closing discards
the burst without a confirmation prompt. Keep defaults to **Keep as group**
when 2+ stills are chosen (ordinary snaps tagged `burst`, linked by a shared
`set_id` and capture-order `set_index` so they land as one stacked Library
card), while also offering **Save as 1 contact sheet** (tagged `burst` and
`contact-sheet`) and **Keep N individual snaps** (each captured at its
frame's own time, with optional removable time-label and Cursor layers). Everything not
kept is deleted, because a burst is a way to catch a moment, not a new kind
of capture. Bursts are macOS-only (`outputs.burst` in the recording
capabilities) until another backend can write stills.

**A duplicate is an independent capture; the family is only a label.**
Duplicate (and Edit a Copy) makes a new capture with its own id, bundle and
rows. Choosing "with edits" carries the layer tree (re-keyed, because layer
ids are global) or the video's kept spans. Choosing base-only carries the
source pixels or recording alone. Enrichment is copied, not re-run. No copy
shares storage with or depends on its source, so trashing, purging or editing
one never reaches another. Lineage is two plain columns, `family_id` (the
root's id) and `duplicated_from`. They are deliberately NOT foreign keys: a
purged original must leave its copies' family intact. Both are mirrored in
the bundle manifest, following the rule that SQLite is an index and the bundle
holds the user's work, and both are read back from it
(`persistence/capture-lineage.ts`). Capture ids are global, so a manifest's
lineage ids are kept as they are. A `.pwrsnap` imported from another machine
keeps a foreign `family_id`, and later imports of its siblings or its root
regroup under it. The root's own row decides the family: a root already in
the library with no family is rooted, as duplicating it would. An import
remapped to a new id because the library already holds that id is recorded as
a copy of the capture that holds it, and the manifest written for it says so
under the new id. An edge that would close a `duplicated_from` cycle is
dropped. The boot filename pass already reads every live bundle's manifest,
and it fills lineage a rebuilt or restored database lost. It only fills empty
columns: where the row and its manifest disagree, the row wins and the
disagreement is logged. Videos have no bundle, so their lineage lives only in
SQLite (`capture/capture-duplicate.ts`,
`persistence/capture-families-repo.ts`). MCP agents reach the same verbs
(`pwrsnap_capture_duplicate` → `capture:duplicate`, plus the edit summary
and family reads), and so does the in-app chat (`duplicate_capture`), so
"make a blurred copy" is duplicate-then-edit on the copy's id. Neither
surface defaults `withEdits`: the Library's remembered choice is the user's,
never an agent's.

**A video copy that cannot be cloned runs in the background, and its row
appears only when the file is whole.** A clone (`/bin/cp -c` on macOS,
because Node's `COPYFILE_FICLONE` does not clone there; the FICLONE ioctl on
Linux) commits before `capture:duplicate` answers. Anything else, which
includes every Windows copy, answers at once with a job. The bytes stream
outside the captures-root lock so screenshots are not blocked. Progress goes
to every window on `events:capture-duplicate:job`, relayed across the process
split because `capture:*` is agent-owned. Screen and camera clones are attempted
outside the captures-root lock; if either needs a byte copy, that work belongs
to the same cancellable job. Until the commit, screen bytes live under
`<copy>.partial` and camera bytes under `<copy-id>.camera.partial`, and no row
points at them.
An intent row (`capture_duplicate_intents`) names the staging and destination
paths before anything is written. It is deleted in the transaction that
inserts the capture, so a crash leaves a record, and the next start removes
those paths and the camera directories derived from the copy id. Recovery
never lists the captures root
(`capture/file-copy.ts`, `capture/duplicate-jobs.ts`).

## Agent-authored Sizzle timelines

Sizzle supports a versioned, deterministic composition contract alongside its
existing narrated capture scenes. A timeline owns its canvas, frame rate,
fixed integer-frame scene slots, ordered visual layers, bindings, and
independently placed audio tracks. It accepts data, never executable HTML,
JavaScript, expressions, or arbitrary network URLs. Changing a spoken line
must fit its slot or fail explicitly; it cannot silently move later scenes.

Agents can read and update timelines directly through MCP, import local media
with a separate permission, snapshot edited library captures, apply the
reusable launch template, and inspect frames. Project revisions are compared
inside the serialized store write, so concurrent edits fail instead of
overwriting one another. Chat is an optional author of the same data.

Imported sources are immutable managed copies under the OS videos directory's
`PwrSnap/Assets`, independent of the screenshot captures-location preference.
A library import snapshots current edits, including recording cuts and the
selected export audio; later capture edits do not alter that snapshot.
Full movies and their timeline/diagnostic JSON land in `Videos/PwrSnap`
(`Movies/PwrSnap` on macOS).

The built-in compositor evaluates absolute frames into escaped SVG, rasterizes
with Sharp in a Node utility process, and encodes through the existing vetted
OS H.264 encoders and native AAC. Frame inspection and movie generation share
that renderer. Scene caches depend on resolved visual data; audio edits and
unrelated binding changes reuse those pictures. Audio preparation handles
provided takes or explicitly configured speech, bounded slot fitting,
transcription checks, supplied or seeded sample-free music, ducking, and final
loudness normalization. Continuous narration can set visual boundaries through
the existing sequence word-timing engine and phrase matcher. Alignment saves
measured frame durations; visual cuts never slice or fade the voice track.
Narration preparation can also save a managed, untrimmed audio asset for
audition and offline reuse, without replacing the project’s speech recipe. Speech credentials remain in DesktopSecretStore.

The agent process owns these jobs, including their child lifetime, so long
cache writes participate in the same admission gate as cache cleanup. The
Library process owns the project editor and persistence. See
[the agent reel guide](sizzle-agent-reels.md) for the shipped contract.

## AI uses the user's chosen agent or direct API

Built-in Codex and ACP connections remain available. Users can also configure
direct HTTP **connections**: OpenAI Responses, OpenAI-compatible Chat
Completions, and Anthropic Messages. Main makes these requests itself; no
agent, external proxy, or subprocess is required. Legacy text `/completions`
is a different protocol and is not supported.

Sign in with ChatGPT is a Direct API connection with `auth: { type: "chatgpt" }`.
Main calls `https://api.openai.com/v1/responses` itself with the plan's access
token, through the same path as an API-key connection. Like every direct
connection, it has no tools, and no agent, app-server or subprocess serves it;
the Codex and ACP harnesses are unchanged. The token goes only to that exact
address. The registration and rotating tokens stay in DesktopSecretStore, and
the agent process alone refreshes them. In split mode the agent executes
Library chat requests and returns response text and usage over the bridge. `ai.chatgptPlan` holds only a label and booleans, and is
main-owned. Automatic post-capture use on the plan needs its own consent on top
of the general AI consent. See [Sign in with ChatGPT](sign-in-with-chatgpt.md)
for the request shape, errors and operator steps.

Codex model choices come from the selected installation's live catalog.
Normal pickers hide GPT-5.5 and the GPT-5.6 family, each model only when its
own replacement is advertised, so a saved default never disappears without
being migrated. Saved Codex defaults move to advertised replacements:
GPT-5.5, GPT-5.6 (except Luna), and GPT-6-Sol move to GPT-6.1-Sol;
GPT-5.6-Luna moves to GPT-6-Luna. Discovery reconciles these defaults inside
the serialized settings store, including before automatic Codex enrichment.
Only explicit choices migrate. An unset enrichment model is PwrSnap's managed
default: it resolves per run to GPT-5.6-Luna or its advertised successor and
is never written to settings, so a later default change still reaches everyone
who never picked a model. GPT-6-Astra selections, existing threads, and ACP/direct API defaults retain
their configured models. Replacement capabilities and reasoning efforts
come from the catalog, never from the model's name.

A connection (`ai.customConnections`) is one endpoint: a stable UUID, a name,
the base URL, an explicit protocol, and public sign-in configuration (none,
API key, or OAuth). Models (`ai.customModels`) hang under a connection by
`connectionId` and carry only what differs per model: display name, exact
model ID, capabilities, and output limit. `custom:<modelUuid>` selects a model
in the existing chat and enrichment defaults. Removing a model or connection
leaves prior thread/default references unavailable; it never redirects a
prompt to a different provider. Both lists are main-owned — `settings:write`
refuses them and the `customModels:*` verbs are the only writers — so the
limits, id minting, and credential clean-up happen in one place. The first
cut stored one flat entry per model; its files are read, regrouped into
connections, and keep their stored keys.

Captions can name a second choice, `ai.enrichmentFallback`, for a primary that
can stop answering underneath PwrSnap: a local model server is often stopped,
an agent CLI can be uninstalled, and a Codex primary needs the network. Without
it every caption failed until regenerated by hand. It is off by default, has
the shape of a surface default (`{}` = Codex on its managed caption default),
and is armed only when enabled on another backend than the primary's — never Codex behind
Codex. The same run moves to it once when nothing answered at the
primary: a refused or reset connection, HTTP 404/502/503, or an uninstalled
agent; for Codex, only the App Server's own `codexErrorInfo` for a connection
that got no HTTP answer at all (`httpConnectionFailed`,
`responseStreamConnectionFailed` or `responseTooManyFailedAttempts` with no
status). Behind Codex, Settings presents it as the offline fallback and offers
only models on this Mac to start from (Apple's on-device model, a loopback
Direct API model). Turning fallback off keeps the selected settings for
the next time it is enabled. An unreachable primary is then
marked down in memory for 60 s, so later captures go straight to the fallback
and the log records the transition once. Apple's native primary also has a
capture-specific refusal route described below. A removed or repointed
custom model fails the run. The run records the primary it stood in for
(`ai_runs.fallback_from`); usage and cost are booked to the backend that
answered.

Each connection owns at most one credential, `customModelCredential:<connectionId>`
in `DesktopSecretStore`, shared by every model under it and bound to the
connection's base URL and sign-in metadata. Repointing a connection (new URL,
new sign-in type, new OAuth endpoints) clears its credential rather than
sending it somewhere the user did not enter it; removing the connection clears
it too, and any credential no connection references is swept. No status read
decrypts secrets. Linux `basic_text`, unavailable storage, and locked
credentials never cause plaintext fallback. API keys are write-only inputs;
access and refresh tokens never enter renderer projections, settings, logs, or
exports.

OAuth supports documented public native-client authorization-code flows with
S256 PKCE, state, a loopback callback, serialized refresh, and local logout with
best-effort provider revocation. Users must supply the provider's authorization
and token endpoints plus a registered client ID (and scopes/resource where
required). A subscription or generic API URL does not establish API access.
Confidential clients requiring a client secret are not supported.

Display names prefer explicit `display_name` discovery metadata. For loopback
endpoints without that metadata, new entries suggest the model ID's filename
without `.gguf`, retaining size/quantization suffixes. This is a label only:
paths are never read and request IDs remain exact. Saved user names are never
replaced. Status and usage labels resolve the saved model by its UUID.
The Library's per-capture attribution comes only from recorded run metadata,
shown once. Current defaults describe the next Regenerate/Refresh action in
its tooltip; missing historical metadata never falls back to today's default.
Selecting a capture only reads its saved enrichment, including a saved failure.
It never starts or retries inference. Automatic enrichment is triggered when a
new capture is persisted; running it again requires an explicit user action.

Direct enrichment uses a FIFO queue per connection, shared by all its models,
through `@shutterstock/p-map-iterable`. The configurable parallelism defaults
to one for loopback endpoints and two elsewhere; a changed limit takes effect
after that connection's current queue drains. Waiting runs remain `queued`
and do not prepare images, decrypt credentials, or start a request deadline.
At admission, a run aged 15 minutes is failed without dispatch. Cancellation
immediately updates the run; queued cancellations leave tombstones that are
discarded at admission, and active cancellation aborts the HTTP request.
Each admitted direct enrichment gets a separate 15-minute model-call deadline.
Queued work retains its selected model and rejects a changed endpoint/protocol/
auth configuration rather than sending a capture to a new destination.

Custom capabilities are explicit. Image input is three-state — yes, no, or
unknown — and only an explicit yes sends an image or makes a model eligible for
captions. Discovery lists the connection's models and accepts only unambiguous
per-row metadata; `/props` vision applies only when a Chat Completions `/models`
identifies precisely one model. Names and URLs never imply vision, reasoning,
Fast mode, or prices; the operator confirms each model. Usage tokens are
recorded when returned, with custom pricing unavailable. Redirects are refused,
remote endpoints require HTTPS, HTTP is loopback-only, response sizes and
request duration are bounded, and server error bodies are not surfaced. A
401/403 is reported as a rejected credential so Settings can ask for it again.

Settings → AI Providers shows installed agents and direct connections side by
side; each connection is its own screen, edited in steps (where it is, how it
signs in, which models, which jobs use it) that save as they pass.

Direct chat reuses PwrSnap's local journal and streaming/cancellation lifecycle.
It supports text conversation and the current Library image when the model
accepts images, but has no editing tools or automatic library/reel access. Enrichment
sends app-prepared image bytes and validates the same structured result as the
agent paths. The model cannot execute code, read paths, call tools, or select
additional network destinations: only main's fixed inference request is made.

On macOS 27 and later, captions can instead run on Apple's on-device
Foundation Model, selected as `apple:system`. It is a caption backend only:
`settings:write` refuses it for the chat surfaces, and it has no model choice,
effort or usage accounting. Main sends bounded image paths and capture
metadata together on stdin to the bundled, signed `PwrSnapAppleCaption`
helper. It uses a fresh `SystemLanguageModel.default` session without tools.
Vision recognizes text from still images before the one model turn.
The helper checks the model's selected search snippets against the bounded
Vision evidence and returns them as `ocrText` with the caption fields. The
raw Vision evidence is discarded. Runs queue one at a time.

Readiness comes from the model's typed availability. Settings explains the
state, reads on request and caches the answer with no timer. When Apple's
native primary reports a typed refusal, the handler goes straight to the
configured alternate when it is enabled. Off-device fallback requires explicit
approval for the saved destination. This route leaves Apple health alone.
Explicit guardrail violations, setup failures, and refusals from the legacy
development CLI still fail the run. The provider is
absent on Windows and Linux. A development checkout without the helper can use
the guarded `/usr/bin/fm` transport. [The shipped reference](apple-intelligence-captions.md)
covers setup.

**Capture enrichment is a jailed, unattended path.** A screenshot is
untrusted input that can carry text engineered to steer a model. Enrichment
runs with no tools, no model-initiated network, no filesystem beyond the
agent scratch jail (or bounded image bytes for direct APIs and the on-device
model), no inherited
Codex lifecycle hooks or notification commands, and no UI to
approve anything — enforced in the transport, not the prompt. This is
the most security-sensitive surface in the app; AGENTS.md §"Capture
enrichment runs in a sandbox jail" is the authority, including the measured
difference between the Codex and ACP postures.

**Tool-using AI belongs on the user-facing chat surfaces**, which have their
own approval policy and a human watching. Do not grow enrichment a tool to
make a feature work.

## Library: browsing must never lose your place

Grid and Reel are two **layouts** of one browse shell. Focus is an
orthogonal **takeover** you enter from either and exit back into.

The rule underneath: **viewing or editing a capture never reorders history.**
The incumbent's worst behavior was re-inserting an edited copy at the front
of recents, overwriting the spot you were looking at. Selecting is a
lightweight act that updates an inspector in place; entering the editor is
explicit.

The view-state union is the enforcement point — see
[library-view.ts](../apps/desktop/src/renderer/src/features/library/library-view.ts),
whose comment carries the transition rules. Inspector and overlay state
stays out of that union.

The Library is built to scale: keyset pagination, virtualized rows,
denormalized counts. It is not a fixture list, and changes there should be
measured against a seeded large library rather than a handful of captures.

## Process and transport shape

- **One command bus.** Every command routes through
  [command-bus.ts](../apps/desktop/src/main/command-bus.ts) — ipcMain, the
  local HTTP RPC surface, and MCP all dispatch through it, so there is
  exactly one place to register a command and one place to enforce auth and
  capability checks.
- **Renderers stay sandboxed.** `contextIsolation: true, sandbox: true,
  nodeIntegration: false`, without exception. Heavy work goes to the main
  process or a child process, never to a privileged renderer.
- **`Result` for anything crossing a process boundary.** Electron `invoke`
  strips `instanceof`, so handlers return
  `Result<Res, PwrSnapError>` rather than throwing across the gap.
- **Settings and secrets have exactly one substrate.** No sibling JSON
  files, no plaintext secrets, no second IPC channel. See AGENTS.md
  §"Settings substrate".
- **Local MCP has no network listener.** Most hosts launch the bundled Rust
  `pwrsnap-mcp` stdio byte relay. It connects once to the independently running
  desktop over a private Unix socket or a SID-protected local Windows pipe;
  it cannot launch the desktop. Electron launches the native listener as a
  transport child and owns the full MCP server, catalog, validation, command
  bus dispatch and native consent. No privileged handler runs in the relay.
  The same protected IPC endpoint also accepts HTTP/1.x for hosts such as
  VS Code. A bounded first-line classifier chooses HTTP or the explicit raw
  relay preamble once per connection. HTTP bytes, including prefetched bytes,
  reach Electron's HTTP parser without a second OS listener or TCP bind.
  Both modes connect to the same desktop-owned MCP factory and authorization.
  Transport version 1 is negotiated independently of application releases;
  MCP initialization identifies the authoritative desktop interface.
- **Native consent belongs to a live external connection.** Same-account IPC
  identifies an OS account, never an authorized role. Each external session
  needs the existing native approval window, has an immutable consent ceiling
  applied by the grant service even when the command bus re-resolves a role,
  and is revoked on disconnect. Existing OAuth credentials are retained for
  explicit revocation but are not accepted by the new transport. Migration
  requires stdio configuration and new native consent; approvals are not
  transferred. Revoked Session entries can be removed without deleting audit
  history; each new approval has a new id even when its name repeats. Retained
  legacy OAuth registrations are metadata only and confer no transport access.
  Missing or disconnected desktops require a manual reconnect,
  with no reconnect, replay or handler fallback in the transport.
  Direct IPC HTTP requires a Settings bootstrap and native approval. Its
  in-memory bearer credential expires after two minutes unless initialized,
  can initialize only one logical Session, and authenticates every subsequent
  HTTP request alongside the MCP Session id. It cannot resume a closed
  Session. The last authenticated IPC socket closing or an interrupted
  request/SSE stream ends the Session. OAuth browser redirects over IPC are
  unsupported; no authorization or token routes are reintroduced.
- **Internal ACP chat uses the same byte transport with a separate endpoint.**
  App-minted per-chat, per-run tokens continue to select their own catalog and
  dispatcher. Catalog conversion now lives in Electron main; list requests
  read the current registration. Unregister closes its connections. Neither
  the external role graph nor unrelated app services are widened. These
  internal endpoints reject HTTP framing.
  See [mcp-third-party-agents.md](mcp-third-party-agents.md).
  The Sizzle authoring skill and its timeline reference are bundled from
  `.agents/skills/pwrsnap-sizzle-reels/` and discoverable as Markdown MCP
  resources through the official SDK's Skills extension (SEP-2640), including
  capability advertisement, `skills/list`, `skills/get`, verbatim frontmatter
  and a complete raw-byte SHA-256/size manifest. A reader tool remains for
  tool-discovery clients. The external native endpoint also accepts modern
  `server/discover` requests without creating a grant; every protected request
  still requires native consent. Direct HTTP and internal
  ACP keep their existing initialization contracts. Guidance reads
  require a live approved Session but no media permissions or capture budget;
  the files contain product instructions only, never user media or secrets.
  Built-in role upgrades preserve existing sessions' approved permissions and
  limits in a retained custom profile; expanded roles require new approval.
  Arbitrary drift from a canonical built-in definition remains rejected.

## Direction — open and deliberately unresolved

- **Sizzle composition.** The built-in timeline compositor above and the
  existing narrated-scene composer cover the shipped surfaces. Remotion
  remains on the do-not-look list in AGENTS.md §"Dependency licensing";
  neither compositor depends on a restricted video framework.
- **Windows.** Ships signed, with a known backlog tracked in
  [docs/windows/port-status.md](windows/port-status.md) §Status. No Arm64
  package yet.
- **Linux.** Native x64 and arm64 packages use the distribution's FFmpeg,
  desktop services and package manager. Portable archives update manually.
  See [Linux installation](linux.md).
- **Cloud sync and alternate storage targets** (Drive / Dropbox / S3 / R2)
  are named goals with no shipped implementation. Nothing in the current
  storage model blocks them — bundles are already portable files.

## When this document is wrong

Fix it in the same PR as the change that made it wrong. It is short on
purpose: a living document that nobody trusts is worse than no document,
and the pruned phase plans are the cautionary example — they carried
`status: active` and unchecked task lists over features that had shipped
months earlier.
