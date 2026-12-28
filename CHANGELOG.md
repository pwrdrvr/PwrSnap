# Changelog

## v1.4.17 - 2026-12-28

- macOS Capture - Fixed window snapping for fullscreen apps that extend
  behind the notch. After capture, focus returns to the app you were using
  even when a fullscreen window is open on another display.
- macOS Burst and Recording - Fixed unexpected Space switches and focus loss
  when a burst or recording starts.

## v1.4.16 - 2026-12-20

- Capture Selector - Fixed the Burst button becoming unclickable after you
  move the pointer back from its help card. The capture controls now stay in
  place as you switch between Snap, Burst, and Record.

## v1.4.15 - 2026-12-16

- Linux Capture - Improved window snapping setup on GNOME Wayland. Quick
  Capture and Capture Window now guide you through enabling the extension
  so you can select windows by clicking them.
- Linux Hotkeys - Added global shortcuts on GNOME Wayland. Settings shows
  whether the desktop confirmed a binding and lets you retry, and the tray
  shows the shortcut the desktop assigned.

## v1.4.14 - 2026-12-13

- Linux - Added desktop packages for x64 and ARM64, plus update support for
  installed packages.
- Linux Capture - Added GNOME Wayland display capture and Wayland window
  capture through the system picker. An optional GNOME Shell companion
  enables PwrSnap's window picker, and X11 captures now snap to windows.
- Desktop Polish - Improved Linux window chrome and added app icon
  extraction for Linux desktop apps and Windows MSIX apps.

## v1.4.13 - 2026-12-11

- Library - Improved export protection for the live Library database and
  original capture files. Cart edits survive temporary read failures, and
  filtered views can load older matches, including older items in Trash.
- macOS Recording - Fixed recording controls disappearing over remote
  desktop. The controls stay visible to you while PwrSnap keeps them out
  of its own recording.

## v1.4.12 - 2026-12-11

- Capture Chooser - Fixed Snap, Burst, and Record controls staying on the
  first display. The chooser now follows you across displays without
  clearing your picks. Escape can cancel if the selector stops responding.
- Burst Capture - Added a choice of capture rates and an optional time
  limit. A timed burst stops automatically and opens Burst Review.
- Float-Over Dock - Improved access to recent captures. The dock shows the
  20 newest snaps, with a menu for those that don't fit along the edge.

## v1.4.11 - 2026-12-07

- Capture Repair - Fixed older snaps whose saved source no longer matched
  the image used by the editor. The repair dialog now lists snaps that
  failed during a re-run and lets you reveal them in the Library.
- Float-Over - Fixed the preview closing while the pointer is still over
  the recent snaps rail after opening another snap from it.
- Security - Updated dependencies to address reported vulnerabilities.

## v1.4.10 - 2026-12-05

- Tray - Added a Recent strip and grouped capture controls around Quick
  Capture and Record. All Screens has separate buttons for a stitched image
  and a Library group with one snap per display.
- Snap Previews - Added full-size Open and Move to Trash actions to snap
  previews. Hover over an edge tab to peek at the snap and copy it at your
  chosen size.
- Multi-Display Capture - Fixed the tray opening on the wrong display and
  overlapping screen grabs sometimes including the previous grab's preview.

## v1.4.9 - 2026-12-04

- Library Groups - Added stacked cards for related snaps in Grid and Reel.
  Browse members in a filmstrip, detach individual snaps, or trash and
  restore the whole group together.
- Multi-Snap Capture - Separate multi-picks now appear together in the
  Library. Burst Review defaults to keeping multiple snaps as a group,
  and the Cart can save snaps as a group.
- Group Exports - Copy or drag all snaps in a group, export them as a ZIP,
  or create a contact sheet directly from the Library.

## v1.4.8 - 2026-12-02

- Burst Review - Added culling with undo and redo, plus a live contact sheet
  preview for selected frames.
- Burst Exports - Added direct copy and drag for selected frames, plus ZIP
  and contact sheet exports from Burst Review. You can also save the contact
  sheet as a single snap in the Library.

## v1.4.7 - 2026-12-02

- Video Editing - Added optional on-device filler-word cut suggestions on
  macOS 26 and later. Review the suggested cuts and apply the ones you want.
- MP4 Export - Added a warning when your export settings would leave out
  recorded audio, with a shortcut to turn audio back on.

## v1.4.6 - 2026-12-01

- Video Editing - Improved editing long recordings with timeline zoom and pan,
  direct range cuts, and a preview that plays across cut joins. You can jump
  between edits with the keyboard and undo up to 300 steps.
- Video Exports - Added a render queue in the Library so you can start exports
  explicitly and follow their progress while continuing to edit.
- Video Playback and Export - Fixed timing across cuts to keep picture and
  sound aligned. Pressing Play after a media error now retries the source.

## v1.4.5 - 2026-11-29

- Cart Exports - Added Copy All to put multiple snaps on the clipboard as
  separate image files. You can also drag them out together, export a ZIP,
  or make a single contact sheet with a configurable layout and background.
- Burst Review - Improved the filmstrip so the current snap and the snaps
  you’ve chosen to keep are easier to tell apart. The strip follows keyboard
  navigation and keeps clicked thumbnails in view.

## v1.4.4 - 2026-11-24

- Performance Diagnostics - Fixed Chromium trace redaction running on the
  main process, where it could distort CPU profiles recorded at the same
  time. Redaction now runs in a separate worker.

## v1.4.3 - 2026-11-24

- AI Settings - Added a Jobs overview that shows which provider and model
  runs each AI job and which caption fallback is configured. Provider pages
  also show the jobs they handle.
- Settings - Improved navigation and made DevTools, logs, and performance
  monitoring easier to find under Support > Troubleshooting.

## v1.4.2 - 2026-11-23

- Apple Intelligence Captions - Fixed captioning stopping when the on-device
  model declines a capture. PwrSnap can retry with your configured fallback.
  Sending a capture off-device requires your approval for that destination.

## v1.4.1 - 2026-11-23

- Apple Intelligence Captions - Fixed Library search for text recognized by
  Apple Intelligence captions. You can now find those captures by on-screen
  text, including names and identifiers that may be absent from the caption.

## v1.4.0 - 2026-11-22

- Recording - Added live audio meters and controls to mute individual sources
  during a take. Recordings now preserve the tail of the longer audio track
  when sources end at different times.
- Hotkeys - Added recovery options and alternative shortcuts when a global
  hotkey is unavailable.
- Clipboard - Fixed loss of Retina density information when copying macOS
  screenshots, so compatible apps paste them at the intended size.
- Capture Captions - Improved Codex enrichment by using smaller WebP images
  for still captures.
- Performance Diagnostics - Added configurable CPU capture rules and Chromium
  tracing to help diagnose spikes with context from before the trigger.
- Updates - Fixed a macOS update restart that could rebuild capture selector
  windows while the app was shutting down.

## v1.3.8 - 2026-11-22

- Screenshots - Added multi-display selection. Pick windows or displays across
  monitors in one pass, then combine the picks into one snap or save each
  pick as its own snap with Separate.
- Float-Over - Improved dismissal after you copy or drag out a snap. The
  float-over closes when you move the pointer away.
- Apple Intelligence Captions - Improved still-image captions by reading
  on-screen text with Apple's Vision framework. On supported Macs, you can
  also choose Apple Intelligence as the offline fallback for Codex captions.

## v1.3.7 - 2026-11-22

- Burst Capture - Added a macOS capture mode that takes full-resolution stills
  as the screen changes. Review the burst and keep the moments you want as
  snaps, with an optional removable pointer layer.
- Video Frames - Added the ability to copy the frame under the playhead as a
  PNG, save it as a snap, or copy its timestamp from the Library.
- Sizzle Reel and MCP - Fixed an issue where reading a large render through
  MCP could freeze the connected client. PwrSnap now reports when a file is too
  large to read through MCP and tells you where the full render was saved.

## v1.3.6 - 2026-11-21

- Credential Storage - Improved how PwrSnap reads and saves API keys and other
  credentials so keychain operations can run without blocking the app.
- Linux Credential Storage - Fixed secure credential storage on desktops where
  Chromium misses the system keyring. PwrSnap can now detect and use an
  available system keyring on those desktops.

## v1.3.5 - 2026-11-18

Apple Foundation Models are now an option for AI enrichment on Macs with Apple
Silicon, keeping capture processing on your Mac.

- AI Enrichment - Added opt-in capture titles, descriptions, tags, and file names
  using Apple's on-device model on supported Apple Silicon Macs running macOS
  27 or later. Captures are not uploaded to a server, and no API key or cloud
  account is needed. Choose Apple Intelligence in Settings > AI Providers, then
  Use for captions once the model is ready. Library and Sizzle Reel chat are
  unchanged.
- Apple Intelligence - Improved setup guidance and kept model readiness current
  across open windows, so enrichment becomes available after setup without
  restarting PwrSnap. You review and accept Apple's terms yourself.
- macOS Windows - Fixed clicking the Dock icon to restore the last focused
  window instead of opening a different one.

## v1.3.4 - 2026-11-18

- Capture Captions - Added opt-in Apple Intelligence captions on supported Macs
  running macOS 27 or later. Generate capture titles, descriptions, tags, and
  file names on your Mac without sending captures to a server. Choose Apple
  Intelligence in Settings > AI Providers; Library and Sizzle Reel chat are
  unchanged.
- Apple Intelligence - Improved setup guidance and kept model readiness current
  across open windows, so captions become available after setup without an app
  restart. PwrSnap never agrees to Apple's terms on your behalf.
- macOS Windows - Fixed clicking the Dock icon to bring back the last focused
  window instead of opening a different one.

## v1.3.3 - 2026-11-17

This is a maintenance release with no new user-facing features or intentional
changes to Library navigation, selection, or editing behavior.

- MCP Integrations - Added guidance for agent hosts to display capture images
  inline, preserve image bytes, and read media through the connection that
  created it. Existing MCP connection settings and permissions are unchanged.

## v1.3.2 - 2026-11-11

This patch simplifies local MCP relay connections and makes simultaneous
agent Sessions easier to distinguish.

- MCP Connections - Added role selection on the relay command line with
  `--role <id>`, connecting without an approval prompt. Relay connections default
  to Full Access when no role is specified; use a lower role such as
  `--role builtin.preview` to restrict access. Unknown roles refuse the
  connection. Direct IPC HTTP connections still require native approval.
- Local Agents - Improved Session names by numbering simultaneous connections
  that use the same name, making them easier to identify and revoke in Settings.

## v1.3.1 - 2026-11-11

This patch helps connected agents author Sizzle reels and improves the
connection approval window.

- Sizzle Reels - Added bundled authoring guidance discoverable through MCP,
  including editable timelines, continuous narration, music, and preview and
  export checks. Agents can read instructions and examples matching the installed
  PwrSnap version without a source checkout or documentation download.
- Agent Permissions - Fixed approval content scrolling beneath the window
  controls, keeping the dialog's controls separate from its scrollable content.

## v1.3.0 - 2026-11-10

PwrSnap's MCP integration has been rebuilt around protected local connections
instead of a network listener.

- MCP Connections - Added a bundled stdio connector for hosts such as Codex,
  Claude Code, and Cursor, with copyable setup commands in Settings. No separate
  Node installation is needed. Hosts supporting HTTP over local sockets or
  Windows named pipes can connect directly, including VS Code.
- Agent Permissions - Improved connection approval with a native PwrSnap consent
  window and permissions limited to each live Session. Disconnecting ends its
  access; connecting again requires fresh approval. Media stays behind the
  Session's permissions rather than being exposed through HTTP download links.
- Existing MCP Connections - Replaced the old loopback HTTP/OAuth connection.
  Remove the old server entry and cached OAuth login in your agent host, then
  copy the new configuration from Settings > Local agents and reconnect.
  PwrSnap must already be running with local-agent access enabled; the connector
  does not launch it. Existing approvals are not transferred.

## v1.2.6 - 2026-11-07

This patch restores existing agent connections and improves copying, updates,
and shutdown reliability.

- Local Agents - Fixed saved connections being rejected after a built-in
  role gains new permissions, preserving their original access without granting
  extra permissions. Added removal of revoked Sessions and clearer identification
  of agents with repeated names.
- Copying - Fixed capture popover buttons becoming unclickable and reporting
  success when copying failed. Retina and scale labels now match across the
  tray, popover, and Library copy cards.
- Capture Popover - Fixed AI results restarting the dismissal countdown,
  so the popover closes on its original schedule.
- App Updates - Fixed cancellation losing control of an active download and
  stale restart offers surviving a channel switch after their installer was removed.
- Shutdown - Fixed quitting stalling when the capture selector is rebuilt
  during shutdown.
- Security - Updated vulnerable app dependencies to address reported
  security advisories.

## v1.2.5 - 2026-11-06

This release expands agent-assisted reel creation and makes editor changes
more dependable.

- Sizzle Timelines - Added agent-editable timelines with local media imports,
  layered animation, precise frame timing, and a reusable launch-reel template.
  Frame inspection and movie export use the same rendering path.
- Reel Narration - Added whole-take auditioning and narration alignment to
  measured words and phrases, with delivery controls and transcript checks.
- Reel Audio - Added supplied or generated music, voice ducking, and loudness
  normalization for timeline movie exports.
- Canvas Editing - Fixed crops and grouped layer edits applying only partly
  after a failure, and made undo and redo retain failed edits for a safe retry
  without replaying the same change twice.

## v1.2.4 - 2026-11-05

This patch improves capture, editing, chat, and update reliability.

- Captures and Recordings - Fixed overlapping requests and late completions
  interfering with newer capture selections or recording attempts, and bounded
  recording stop completion so a stalled attempt does not wait indefinitely.
- Video Preview and Export - Fixed blank paused previews in recordings with
  sparse frames, and limited presenter preparation to the requested export end
  while preserving selected audio and held screen frames.
- Canvas Editing - Fixed stale pointer gestures and duplicate undo replays
  changing the wrong editing state.
- AI Chat - Fixed Stop requests, approval submissions, and completed turns
  losing their state when switching between threads.
- App Updates - Fixed duplicate and stale installation requests interfering
  with the current update attempt.
- Backups - Improved file transfer handling so completion waits for all
  pending copies, including when a backup is cancelled or a transfer fails.
- Startup - Improved startup responsiveness by moving rebuildable cache
  migration into the background without skipping required capture migrations.

## v1.2.3 - 2026-11-03

This release improves capture responsiveness, reel editing, and update reliability.

- Captures and Recordings - Improved responsiveness by preparing captures
  and stopped recordings outside the shared storage queue, so unrelated
  capture work does not have to wait for that preparation to finish.
- Save As - Improved responsiveness by opening the destination picker while
  the image renders, rather than waiting for rendering before showing it.
- Cart Exports - Improved ZIP export and drag preparation with bounded parallel
  rendering, and fixed cancelled ZIP exports replacing the selected destination.
- Reels - Fixed concurrent scene additions overwriting each other or
  undoing edits and removals made while capture details were loading.
- Windows Updates - Improved installation to run silently and relaunch
  PwrSnap afterward, without walking through the setup wizard again.
- App Reliability - Fixed stale Library and recording HUD recovery actions,
  and kept repeated quit requests behind pending recording cleanup and saves.

## v1.2.2 - 2026-10-28

This maintenance update improves automatic update downloads.

- App Updates - Improved differential downloads from update servers,
  avoiding unnecessary full downloads when a server returns multipart
  responses the updater previously could not process.

## v1.2.1 - 2026-10-23

This security update moves PwrSnap to Electron 44.9.3. Updating is recommended.

- Connection Security - Fixed trust in compromised eMudhra intermediate
  certificates by updating the desktop runtime's certificate blocklist,
  protecting both browser-engine and Node.js network connections.
- Desktop Runtime - Improved security with the runtime fixes included
  between Electron 44.5.1 and 44.9.3.

## v1.2.0 - 2026-10-14

PwrSnap 1.2 moves to Electron 44.5.1, with more dependable clipboard,
update checks, and Codex connection discovery.

- Desktop Runtime - Improved runtime security with the move from Electron
  41 to 44.5.1, including a newer Chromium browser engine.
- Clipboard - Fixed opening menus fetching remote clipboard contents before
  you choose Paste from Clipboard, avoiding unwanted Universal Clipboard transfers.
- App Updates - Improved checks on slow connections with a longer request
  deadline and a clear timeout message instead of an unexplained abort.
- Codex Connection - Fixed discovering npm-installed Codex when PwrSnap
  starts without Node on its inherited PATH, allowing compatible installs to connect.

## v1.2.0-prerelease.1 - 2026-10-13

This first 1.2 candidate moves PwrSnap to Electron 44.5.1. It is a prerelease
for checking capture, recording, clipboard, and update behavior on the new runtime.

- Desktop Runtime - Improved runtime security with the move from Electron
  41 to 44.5.1, including a newer Chromium browser engine.
- Clipboard - Fixed opening menus fetching remote clipboard contents before
  you choose Paste from Clipboard, avoiding unwanted Universal Clipboard transfers.
- App Updates - Improved checks on slow connections with a longer request
  deadline and a clear timeout message instead of an unexplained abort.
- Codex Connection - Fixed discovering npm-installed Codex when PwrSnap
  starts without Node on its inherited PATH, allowing compatible installs to connect.

## v1.1.21 - 2026-10-11

This release makes permission recovery, AI re-runs, and updates easier to manage.

- macOS Permissions - Added a Screen Recording guide beside System Settings.
  Drag the running PwrSnap app into the permission list and relaunch that exact
  copy, avoiding confusion when multiple copies are installed.
- AI Re-runs - Improved setup, progress, and results for re-running AI on past
  snaps, with easier access from the Library and Settings and a recovery prompt
  when the caption model comes back online. Bulk re-runs are paced separately
  so they do not consume the allowance for new captures.
- AI Captions - Added an optional fallback model when the primary cannot be
  reached, with a visible FALLBACK indicator showing which backend answered.
- App Updates - Fixed update checks stopping after a download, so a newer
  release can replace the pending update instead of requiring two upgrades.

## v1.1.20 - 2026-10-11

This release makes capture controls and recording setup easier to use.

- Capture Controls - Added Shutter and Clapperboard selector styles, with
  clear Snap and Record modes and recording sources together in one compact
  bar. Choose the style in General settings.
- Recording Devices - Added saved microphone and camera choices before
  recording, with a live microphone level meter, clipping warning, and a
  short record-and-playback test to check your input before a take.
- Recording Devices - Improved handling of disconnected inputs and macOS
  Bluetooth and virtual microphones, making the selected device more dependable
  and showing when a saved device is disconnected or a source is unavailable.
- macOS Dock - Fixed redundant Dock transitions when opening additional
  windows, avoiding stale miniature Dock icons.

## v1.1.19 - 2026-10-08

This release adds presenter camera recording and batch AI re-runs, with more
control over enrichment and cleaner system shutdown.

- Camera Recording - Added an optional presenter camera alongside screen
  recordings. Adjust its position, size, framing, mirror, background cut-out,
  and sync after recording, with separate presenter settings for each reel scene.
- AI Re-runs - Added batch re-enrichment for failed or never-run captures,
  filtered by date and app, with adjustable parallelism, progress, and cancellation.
- AI Enrichment - Added live run durations and a configurable rate limit,
  making slow runs easier to understand and backlogs easier to clear while
  retaining cost-safety limits.
- System Shutdown - Improved cleanup during macOS and Linux shutdown,
  using the normal quit path and honoring cancelled shutdowns on macOS.

## v1.1.18 - 2026-10-07

This patch makes diagnostics copying more dependable immediately after startup.

- Diagnostics - Fixed the confirmation for Copy Diagnostics Info disappearing
  when used before the Library finishes starting, so the copied build details
  receive the same visible confirmation as later menu actions.

## v1.1.17 - 2026-10-06

This release adds easier window trimming and more control over recent captures,
and makes everyday menu actions easier to find.

- Window Capture - Added edge and corner resize handles to a selected window,
  letting you trim its capture from the exact window bounds instead of drawing
  a new region.
- Recent Captures - Fixed recent captures disappearing from the screen-edge
  sidebar when AI enrichment is unavailable or fails, keeping them accessible
  after the popup closes.
- Recent Captures - Added a General setting to show or hide the screen-edge
  sidebar without deleting captures or changing background AI processing.
- App Menus - Improved menu organization across platforms and added Copy
  Diagnostics Info for support, View License, and Reload Window outside
  Developer Mode. Windows also gains Close Window and an open-window list.

## v1.1.16 - 2026-10-06

This patch makes the Library detail rail and prerelease update checks more predictable.

- Library Detail Rail - Fixed the rail switching to Cart when a saved cart
  loads or when adding an item in Grid, keeping the editor's Info tab and copy
  buttons where you left them.
- Update Channels - Fixed Beta / Prerelease checks to offer newer stable
  candidates, including stable builds awaiting promotion, while still preferring
  a newer alpha or beta when one is available.

## v1.1.15 - 2026-10-05

This patch improves recording previews and background capture enrichment.

- Recording Preview - Fixed playback to stay within the current trim range,
  so previews reflect the portion of the recording you intend to keep.
- Codex Enrichment - Improved isolation of background capture descriptions
  by disabling user lifecycle hooks and notification commands for enrichment,
  without changing your chat configuration.

## v1.1.14 - 2026-10-02

This patch restores capture enrichment with newer Codex installations.

- Codex Enrichment - Fixed capture descriptions and other AI metadata from
  failing on Codex 0.160 with "failed to load workspace requirements," and
  improved configuration-error guidance when enrichment cannot start.

## v1.1.13 - 2026-10-02

This release adds freehand drawing and flexible toolbar docking, and improves
annotation controls and Codex model selection.

- Freehand Drawing - Added pen, marker, airbrush, and eraser tools for drawing
  directly on captures. Save favorite drawing styles in the tool bag and erase
  parts of a stroke without changing the underlying image.
- Editor Toolbar - Added docking to the top, bottom, left, or right of the
  editing stage, keeping tools accessible without covering the capture.
  Drag the toolbar to an edge or choose its position from the docking menu.
- Annotation Controls - Improved tool icons and fast tooltips with previews
  of the stroke you will draw, using the selected color and weight.
- Codex Models - Improved the model picker and saved defaults for the current
  model catalog, and added installation-specific upgrade guidance when an
  older Codex version cannot offer the latest models.

## v1.1.12 - 2026-10-01

This release adds capture copies and families, expands annotation tools, and
makes editing and everyday desktop actions more dependable.

- Capture Copies - Added Duplicate and Edit a Copy for images and videos,
  with a choice to keep edits or start from the original. Large video copies
  run in the background with progress while you continue using the Library.
- Capture Families - Added a Family view that keeps originals and copies
  together, and restores their relationships when importing capture bundles.
  MCP agents can also duplicate captures and browse their families.
- Annotation Tools - Added nine saved tool-and-style slots and a docked
  property bar, making favorite styles quick to select and apply to existing
  annotations. Shapes now support dashed and dotted outlines.
- Arrow Labels - Improved Add label to open a ready-to-type draft at the
  arrow's tail, matching its color and size without another canvas click.
- Tooltips - Improved icon controls with faster, consistent tooltips that
  show their names and keyboard shortcuts throughout the app.
- Local AI - Added detected reasoning choices for supported local models
  during capture enrichment, with a saved choice for each model.
- Desktop Reliability - Fixed intermittent hangs when quitting on macOS
  and Linux crashes during image processing and editing.

## v1.1.11 - 2026-09-30

This patch keeps AI settings and update checks reliable across restarts and
improves everyday controls on smaller displays.

- Library AI - Improved the suggestion status layout and added an Auto-apply
  switch beside the draft actions, so the result is readable and easy to use.
- AI Connections - Improved version switching by preserving Direct API
  connections and model selections when this build saves your settings.
- Updates - Fixed automatic checks from repeatedly contacting GitHub after
  restarts, reducing rate-limit errors while keeping manual checks available.
- Float-Over and Tray - Fixed the post-capture countdown from remaining paused
  after leaving recent captures, and improved popover sizing on compact screens.
- Library Grid - Improved thumbnail controls so selection, edit, and delete
  actions stay visible over both light and dark captures.
- Window Chrome - Improved title-bar alignment and the PwrSnap mark across
  Library, Settings, Sizzle, and other desktop windows.

## v1.1.10 - 2026-09-28

This release adds direct AI model connections, non-destructive video cutting,
and a dock for captures that are still being processed.

- AI Connections - Added direct API connections for OpenAI, compatible chat
  endpoints, and Anthropic, so selected models can power Library chat, Sizzle
  chat, and capture enrichment without an installed agent.
- Video Editing - Added split, cut, and automatic idle-removal controls to the
  Library timeline. Playback and GIF/MP4 exports follow the kept footage while
  the original recording remains untouched.
- Agent Video Tools - Added video inspection and editing through PwrSnap MCP
  and in-app chat, including activity-based cuts that remove long still stretches.
- Sizzle Reels - Improved video clips to follow Library cuts by default, with
  an option to play the removed footage when a reel needs it.
- Float-Over - Added a movable screen-edge dock for captures still being read
  by AI, keeping their progress and completed results reachable without holding
  the post-capture toast open on macOS, Windows, and X11.

## v1.1.9 - 2026-09-28

This patch makes update downloads, copying, and diagnostic capture more
reliable.

- Updates - Fixed newly selected update tracks and the Updates page to start
  downloading a newer available release instead of only showing it. The restart
  action is now easier to spot.
- Clipboard - Fixed macOS image copying from hanging indefinitely when the
  pasteboard stalls, and kept copied file references usable during replacement.
- Diagnostics - Fixed quitting or installing an update during a CPU profile or
  trace from discarding the capture before it can be saved.

## v1.1.8 - 2026-09-27

This patch makes opening captures and the first post-capture notification more
reliable, and improves macOS network-permission isolation.

- Library and Editor - Fixed an Edit or Open in Library action during startup
  from being lost while the Library was loading, so the requested capture
  opens on the first attempt.
- Float-Over - Fixed the first capture of a session from occasionally showing
  no post-capture toast or leaving an invisible window that intercepted clicks.
- macOS Network Permissions - Improved separation from other Electron apps by
  giving PwrSnap's signed launcher its own identity.

## v1.1.7 - 2026-09-26

This patch improves MP4 sharing and makes capture controls more dependable on
Linux desktops.

- MP4 Export - Added microphone and system-audio switches for each recorded
  track, so you can leave unwanted audio out before copying, dragging, or
  exporting a video. Your choices carry over to later exports.
- Linux Tray - Fixed the tray icon and native menu so Quick Capture, recording,
  Library, and Settings actions are available from the desktop indicator.
- Linux Popovers - Fixed the last-capture popover and post-capture toast to
  appear and dismiss reliably on X11 and Wayland desktops.
- Linux Region Capture - Fixed the selector to align with the desktop instead
  of showing an offset snapshot. On multi-monitor Wayland sessions where
  region selection is unavailable, PwrSnap offers full-screen capture.

## v1.1.6 - 2026-09-25

This patch keeps editing controls usable in smaller windows and improves
keyboard access throughout PwrSnap.

- Library - Fixed editing tools and copy controls to stay visible at the
  minimum window size instead of being clipped by sidebars.
- Sizzle Reels - Improved narrow-window layouts so the editor keeps usable
  space beside chat and scene controls remain reachable by scrolling.
- Keyboard Access - Improved dialogs, menus, and popovers with predictable
  Tab, Escape, and arrow-key behavior, visible focus rings, and focus return.
- Annotations - Fixed existing arrows from triggering a false "+ Add label"
  prompt when opening or switching captures.

## v1.1.5 - 2026-09-23

This patch makes video review and post-capture actions more reliable in the
Float-Over.

- Video Filmstrips - Fixed every timeline preview tile to show a real video
  frame, including recordings that begin or end on a still screen.
- Float-Over - Improved video Float-Over sizing so content fits the window,
  dense details scroll in the middle, and the header and Discard, Dismiss, and
  Edit actions remain reachable.

## v1.1.4 - 2026-09-21

This patch makes Sizzle playback and PwrSnap's visual presentation more
reliable across machines.

- Sizzle Reels - Fixed newly rendered narration to load into reel playback
  immediately, including its transcript timing and measured duration.
- Typography - Fixed PwrSnap to load its bundled Geist Sans font instead of a
  system fallback, keeping labels, layout, and recording countdown text
  consistent across macOS, Windows, and Linux.

## v1.1.3 - 2026-09-19

This release makes AI configuration, recording, editing, and update decisions
clearer and more reliable.

- AI Settings - Added an AI Providers status view and a separate AI Features
  page, and now applies the selected ACP model and reasoning level to local
  agent features.
- Updates - Added links from offered versions to their GitHub release notes so
  you can review changes before installing an update.
- Recording - Fixed recording bounds, countdown focus, and the capture HUD so
  recordings stay framed on the usable work area and PwrSnap controls remain
  visible without becoming transparent.
- Sizzle Reels - Improved phrase-picker placement, long-chat inspector layout,
  and trim-timeline sizing so editing remains usable in constrained space.
- Float-Over and Tray - Fixed Float-Over and tray popovers to render as opaque
  surfaces instead of showing unintended transparent background content.
- Capture Selector - Fixed selected-window outlines to stay behind windows
  picked in front, making stacked-window selections easier to inspect.

## v1.1.2 - 2026-09-17

This security patch keeps every PwrSnap window on trusted app content.

- App Security - Fixed PwrSnap to block untrusted navigations, pop-up windows,
  and embedded page loads while opening approved product links only in the
  default browser.

## v1.1.1 - 2026-09-15

This patch makes update delivery more reliable after a stable release is
promoted.

- Updates - Fixed Beta-channel installs so they continue to receive a promoted
  stable release until a newer prerelease is available.
- Updates - Fixed a completed update request from repeatedly retrying while a
  different update channel is selected, preventing the app from becoming
  unresponsive.

## v1.1.0-beta.5 - 2026-09-15

This beta makes manual update checks easier to follow and cancel, keeps local
Codex integration current, and makes Windows installs and diagnostics clearer.

- Update Checks - Improved manual update checks with live progress, clear
  download state, and cancellation, while background checks remain quiet.
- Codex Integration - Updated PwrSnap's local Codex App Server protocol support
  and fixed audio tool-result translation so local agent requests retain
  produced media across supported protocol versions.
- Windows Downloads - Added a stable `PwrSnap.Setup.exe` installer alias for a
  consistent Windows download link while updater metadata stays versioned.
- Terminal Logs - Restored level colors in terminal logs so warnings and errors
  are easier to distinguish during troubleshooting.

## v1.1.0-beta.3 - 2026-09-12

This beta makes recording audio dependable end to end, adds Apple Silicon
downloads, and tightens recording, update, and playback reliability.

- Recording Audio - Added microphone and system-audio controls with source
  status, live microphone feedback, and clear permission guidance; recordings,
  Library playback, and exports now use the audible audio tracks correctly.
- Recording Experience - Improved recording with a visible tangerine capture
  frame, actionable preflight errors, and safeguards that keep PwrSnap's own
  controls out of the finished recording.
- Apple Silicon - Added native Apple Silicon macOS DMG and updater ZIP
  downloads alongside the universal macOS release assets.
- Updates and Startup - Fixed PwrSnap to honor the saved update channel at
  startup and stopped unexpected Keychain password prompts before access is
  needed.
- Capture Controls - Fixed the Float-Over Reveal action, made Open Library an
  optional configurable hotkey, and surfaced recording-audio and matching-text
  defaults in Settings.
- Video Cache - Fixed cache clearing, trimming, and capture cleanup so they do
  not race with in-progress video playback preparation or leave stale media.

## v1.1.0-beta.2 - 2026-09-11

This beta makes Windows capture more responsive and prevents a downloaded
update from consuming the app's event loop.

- Windows Capture - Improved selector responsiveness by keeping the frozen
  screen snapshot as raw pixels, avoiding full-screen PNG encoding and
  temporary-file work on the normal Windows path.
- Updates - Fixed a post-download update-check loop that could consume the
  main event loop and leave PwrSnap unresponsive.
- Capture Storage - Fixed a bundle directory-handle leak during failed
  best-effort syncs, preventing later capture and file operations from
  accumulating open handles.

## v1.1.0-beta.1 - 2026-09-09

This beta adds local agent connections, stronger Windows media workflows, and
more reliable capture, recording, export, and update flows.

- Local Agents - Added direct connection flows for Claude Code and Codex to use
  PwrSnap's local MCP tools through the existing approval window.
- Windows Media - Fixed image, GIF, and MP4 Copy actions to place usable files
  on the clipboard, and improved MP4 export with the supported Windows encoder
  and packaged FFmpeg.
- Capture Context - Added source window titles to captured images and videos,
  where they are shown in the Library and Editor and included in search.
- Video Export - Added live export progress so longer GIF and MP4 renders show
  their current state instead of appearing stalled.
- Capture and Recording Reliability - Improved selector responsiveness, stopped
  repeated hotkeys from starting duplicate captures, and fixed recording
  restart recovery with direct access to diagnostics.
- Updates - Added Restart controls for ready updates in the tray and the
  post-capture toast.

## v1.1.0-alpha.6 - 2026-09-03

This alpha makes selecting, editing, and sharing captures more capable, with
substantial new Sizzle timeline controls and stronger Windows workflows.

- Capture Selector - Added multi-window selection that keeps gaps transparent,
  and lets you choose Snap or Record after committing a selection so one
  capture flow supports both stills and recordings without a second hotkey.
- Sizzle Reels - Added a multi-scene timeline with draggable clip moves and
  retiming, narration-word anchors, clip inspection, transition and Ken Burns
  previews, and playback directly from the timeline.
- Bundle Import - Added cross-device PwrSnap bundle import that preserves
  portable edit history and restores captures into the local Library.
- Editor Controls - Added contrast-outline controls for arrows, shapes, and
  text, plus undoable rotation with 45-degree detents and more reliable
  annotation sizing, tool commits, and transform-handle drags.
- Library Filtering - Added filter-aware match counts, per-type sidebar
  counts, and a removable active-search chip so large Libraries are easier to
  narrow and scan.
- Windows Capture - Improved Windows hotkey recording, cursor handling,
  recording permissions, path behavior, and export fidelity so capture and
  recording workflows behave predictably across displays.
- Capture Reliability - Fixed PwrSnap so Documents-folder access cannot block
  the app's main process, pasted file ingestion is safer, and post-start
  recording failures give actionable recovery details.

## v1.1.0-alpha.4 - 2026-08-20

This 1.1 alpha opens PwrSnap to trusted PwrAgent workflows while adding more
capable video and Library tools, stronger editor interactions, signed Windows
delivery, steadier update checks, and much lighter video playback.

- PwrAgent and MCP - Added a local MCP connection that lets PwrAgent and other
  approved local agents discover and search the Library, retrieve authorized
  capture resources, request image edits, and work with Sizzle projects without
  exposing PwrSnap's internal files.
- Access Control - Added native OAuth consent and named, revocable MCP Sessions
  with built-in and custom RBAC roles, requested-permission boundaries, capture
  history horizons, and sliding usage budgets; MCP access stays off until you
  enable it and every protected request is checked against the live policy.
- Video Editing - Added a focused video viewer with transport controls,
  filmstrip and waveform timelines, in/out trimming, frame stepping, keyboard
  shuttling, and range-aware exports from the Library and Float-Over.
- Library Workflows - Added composable sidebar facets with include, exclude,
  multi-select, and only filters, plus clearer grid selection, context actions,
  and copy/export affordances for handling larger capture collections.
- Sizzle Reels - Improved reel creation and editing with sensible multi-clip
  defaults, a clearer editor layout, draggable preview trimming, and visible
  render durations.
- Editor Interaction - Improved layer-property editing, arrow styling,
  click-to-select behavior, and one-gesture moves so annotation changes land
  more predictably on canvas.
- Windows Delivery - Added the protected Azure Artifact Signing release path
  for a signed Windows x64 installer and updater metadata alongside the macOS
  release assets.
- Update Checks - Fixed Settings so the Stable and Beta version labels stay
  populated instead of falling back to Unavailable, by caching GitHub release
  data in the app and backing off with a clear message when GitHub rate-limits
  the request.
- Update Channels - Improved Check for Updates so a build that is ahead of the
  channel you picked offers a switch back to that channel's release instead of
  reporting that you are already up to date.
- Installer - Improved the macOS DMG background so the drag-to-Applications
  pill reads as true black against the window art.
- Video Playback - Fixed the CPU and GPU drain while a video plays or loops in
  the Library detail view, so leaving a long recording open no longer pins a
  core and runs the fans.
- Video Trimming - Fixed Play so the jump to your trimmed in point is reflected
  in the transport and timeline instead of leaving them showing a stale
  position.
- Minor - Release-metadata and Windows packaging path fixes, plus an
  env-gated tracing harness for diagnosing GPU-process load.

## v1.0.0-beta.25 - 2026-07-31

This beta keeps PwrSnap's Codex integration current, makes large Libraries
more responsive, and keeps tray and Float-Over content correctly sized when
you change zoom.

- Codex Compatibility - Improved PwrSnap's AI connection for Codex 0.144,
  including GPT-5.6 models, current reasoning choices, tool registration, and
  accurate usage-cost estimates.
- Library Performance - Improved pagination and large Library updates by
  eliminating repeated formatter creation and redundant fixture rebuilding,
  reducing UI stalls.
- Tray and Float-Over - Fixed popovers so changing the app zoom reliably
  resizes their content, including when the surfaces are hidden before use.

## v1.0.0-beta.24 - 2026-07-09

This beta makes captured cursors and pasted images real editable layers, fixes
PwrSnap's AI setup after Codex Desktop became ChatGPT.app, and tightens
clipboard and release publishing behavior.

- Image Cursor Layer - Added captured cursors and pasted images as first-class
  raster layers in the editor, with Layers panel selection, on-canvas dragging,
  delete, z-order, undo, copy/paste, resize handles, and reset-to-home support.
- ChatGPT Desktop - Fixed Codex discovery so PwrSnap can find the renamed
  ChatGPT.app desktop install and Homebrew Codex binaries when launched from
  the macOS GUI.
- AI Providers - Fixed disabled ACP providers so they are skipped during model
  refresh, enrichment, chat backend resolution, and startup warm-up instead of
  unexpectedly probing CLIs or opening auth flows.
- Clipboard Sharing - Fixed pasted image attachments so supported macOS paste
  targets receive PwrSnap-branded PNG filenames instead of generic `image.png`
  names.
- Release Publishing - Fixed signed prerelease publishing so GitHub Release
  notes are written automatically after macOS assets upload.

## v1.0.0-beta.23 - 2026-07-04

This beta fixes the editor idle CPU drain, makes Library grid sizing easier to
control, improves failed-update recovery, and hardens release publishing so new
GitHub Releases are created as Pre-releases from the start.

- Editor Performance - Fixed the editor idle render loop so leaving an image
  open in the editor no longer burns a renderer CPU core while nothing is
  changing.
- Library Grid - Added discoverable zoom stepper controls and round-to-target
  column sizing so thumbnail density changes land on predictable column counts
  with more consistent cell sizes.
- Updates - Fixed failed app update installs so PwrSnap records install
  attempts, detects when the expected version did not land, surfaces retry
  actions, and keeps better updater diagnostics.
- Diagnostics - Added developer diagnostics settings for capturing Library CPU
  profiles and optional heap snapshots from packaged builds when the renderer
  gets hot.
- Windows Release - Fixed unsigned Windows installer publishing so the Windows
  job waits for the canonical macOS publish path to create the GitHub Release
  before uploading the installer asset.
- Release Publishing - Fixed CI-published GitHub Releases so they are born as
  GitHub Pre-releases by default, with local and workflow checks that fail if a
  release would become Latest before validation.

## v1.0.0-beta.22 - 2026-06-28

This beta improves the Library as an editing workspace, hardens AI enrichment
recovery, and expands the release pipeline toward Windows builds while making
GitHub Release notes publish automatically.

- Library Layers - Added a Layers tab for image captures so layers can be
  selected, hidden, reordered, deleted, and uncropped without resetting every
  annotation.
- Editor Crop - Added crop-aware uncrop from the Layers panel, restoring the
  full image while preserving other annotations in the right positions.
- AI Enrichment - Fixed stuck enrichment runs so interrupted or timed-out reads
  fail cleanly and show the Regenerate action instead of leaving "reading the
  snap..." forever.
- Library Layout - Improved narrow-window behavior so the toolbar, grid, Quick
  Capture, Record Video, and cart rail adapt instead of crowding or wrapping.
- Windows Capture - Added FFmpeg-backed Windows video recording that saves
  stopped MP4 recordings through the existing Library pipeline.
- Windows Release - Added a guarded Windows installer release path with
  controlled FFmpeg artifact validation and temporary unsigned installer
  publishing while signing credentials are pending.
- Release Publishing - Fixed GitHub Releases so the matching changelog entry is
  published automatically after assets upload, with a readback check that fails
  the workflow if notes are missing.

## v1.0.0-beta.21 - 2026-06-25

This beta makes the Library a stronger everyday workspace: video capture is now
front and center, grid browsing no longer forces every click into edit mode,
cart exports can produce shareable ZIPs, and video exports are dramatically
smaller without losing their practical quality.

- Video Capture - Added Record Video as a headline action in the tray and
  Library, with live configured hotkeys, pre-capture permission checks, and
  Library-window protection when recording from the Library.
- Video Export - Fixed MP4 exports so every preset re-encodes through
  VideoToolbox with an explicit 60-frame GOP, cutting typical exported file
  sizes by roughly 50-70% while keeping codec-safe dimensions.
- Sizzle Reels - Fixed MP4 reel renders to use the same explicit GOP cadence as
  quick exports, avoiding dense-keyframe output.
- Library Grid - Improved browsing so single-click selects a capture in the
  grid, while double-click, Enter, or the Edit button opens the editor.
- Project Cart - Added ZIP export and drag-out support for image working sets,
  with preset size estimates, progress, cancellation, and bulk trash undo.
- Editor Shapes - Fixed stroked shapes so clicking or dragging the visible
  stroke line selects the shape reliably.
- Editor Text - Fixed text selection outlines, hit testing, and transform
  handles so they size from the real rendered glyph box.
- AI Providers - Fixed ACP provider failures so Float-Over, Library, and
  Settings show the provider-specific unavailable reason instead of generic or
  `[object Object]` errors.
- App Reliability - Improved experimental two-process Library startup with a
  watchdog that recovers from black-window cold-launch stalls and clearer
  per-process logs.
- Diagnostics - Fixed persistent logging and SQLite WAL retention so idle app
  runs do not churn diagnostic files or leave unbounded journal growth.

## v1.0.0-beta.20 - 2026-06-21

This beta brings the post-rollback mainline back into a packaged build: capture
and video flows disturb the desktop less, videos are easier to recognize in the
Library, editor bakes preserve more annotation detail, and Settings now exposes
both update controls and experimental feature switches in clearer places.

- Capture Flow - Fixed Library-triggered captures so the Library can stay on
  screen without appearing in its own screenshot or stealing focus afterward.
- Video Capture - Fixed interactive video capture so canceling or finishing a
  recording no longer re-activates the previous app unnecessarily.
- Library Video Cards - Added a center play affordance and hover action rail so
  videos are recognizable at rest and duration stays visible beside actions.
- Editor Effects - Fixed v2 highlight and blur layers so baked exports preserve
  their geometry and visibility on dark captures.
- Editor Paste - Fixed layer paste so copied layers keep their PwrSnap payload
  and no longer corrupt later bakes during the repack window.
- Library Grid - Added trackpad pinch-to-zoom for thumbnail density, with a
  sticky size that survives relaunches and window resizes.
- Image Export - Added experimental DPI-aware export presets so Low, Med, and
  High scale from the capture's own resolution instead of collapsing together.
- Settings Updates - Added release-channel versions, manual update checks, and
  restart-to-install controls directly in Settings.
- Settings Experimental - Improved Settings organization by moving soak-only
  toggles into a dedicated Experimental tab.
- Developer Workflow - Fixed terminal shutdown handling so Ctrl+C in dev runs
  follows the normal app cleanup path.
- Minor - React and Vite dependency updates, release-skill note guidance, and
  small supporting test and infrastructure updates.

## v1.0.0-beta.18 - 2026-06-14

This beta tightens the editor and update experience after the first
public-ready build: text tools behave more predictably, crop/export output is
more faithful, Codex chat model choices are cleaner, and the app-update notice
is less intrusive.

- Fixed editor text selection geometry, rotated-text baking, and text-edit undo
  so text layers behave correctly both on canvas and in exported output.
- Wired macOS Edit > Undo / Redo into PwrSnap's editor undo stack.
- Fixed off-origin editor crops so the visible editor view and baked effects
  are clipped and translated correctly.
- Filtered Codex chat model choices so unsupported models no longer show up in
  the chat backend selector.
- Moved the app-update notice into a lower-left toast instead of consuming the
  main Library surface.
- Hardened tray sizing and Windows E2E teardown behavior exposed by the newer
  Windows runner image.

## v1.0.0-beta.17 - 2026-06-13

This is the "ready to open the doors" beta: the macOS dogfood build is more
polished, the Windows port is real enough to track in public, and the agentic
capture loop is sharper from first launch through export.

- Added the first Windows GUI path: tray, float-over controls, capture flow,
  window picker, custom window chrome, and installer work are now in-tree.
- Added launch-at-login with tray-only startup so PwrSnap can be present
  without throwing a full Library window in your face.
- Made capture startup and selector behavior more resilient: snapshots stay
  side-effect free, the replacement selector warms up sooner, macOS selectors
  rebuild after hide/show transitions, and selector windows re-raise when the
  system tries to bury them.
- Improved AI enrichment with Kimi/ACP model support, Fast/Thinking mode
  labels, accurate provider naming, quieter ACP logs, and export filenames
  based on enrichment stems.
- Tightened macOS permission handling by detecting and surfacing TCC denials
  when PwrSnap cannot read the captures folder.
- Took startup latency seriously with a profiling harness and by moving
  login-shell PATH work off the critical path.
- Polished the everyday surfaces: tray shortcuts match Settings, float-over
  countdowns resume correctly after saving AI drafts, and tray/float-over
  colors now line up with the Library's black ramp.
- Kept image exports practical by reusing source-width presets instead of
  needlessly resizing captures.
- Promoted the Windows cross-platform port plan and captured the current
  gotchas so the open-source work has a visible map.

## v1.0.0-beta.16 - 2026-06-07

- Added capture selection-mode affordances, including a crosshair cursor,
  Escape step-back behavior, and drag-to-redraw support.
- Switched chat, enrichment, and Settings AI flows to consume
  `@pwrdrvr/agent-kit`.
- Improved Grok and ACP enrichment with cleaner JSON handling, correct model
  reporting, and friendlier model names.
- Fixed Codex discovery path display and auxiliary-window placement on the
  source display.
- Prevented Sizzle narration truncation.
- Improved Windows portability for build, typecheck, and unit-test paths.
- Updated Electron, Playwright, and electron-log dependencies.

## v1.0.0-beta.15 - 2026-06-04

- Trimmed and fully wired the Settings surface for the release.
- Switched the desktop app to consume the published Codex protocol package.
- Fixed Library tile and frame hover flicker so grid previews no longer pulse
  during hover interactions.

## v1.0.0-beta.14 - 2026-06-03

- Added reel duplication from the Sizzle Composer and Library.
- Restored Sizzle Library reel covers and previews, and guarded video trim
  fitting for safer sequence rendering.
- Improved capture flow and AI enrichment polish across six user-facing fixes.
- Surfaced Codex turn errors instead of silently dropping them.
- Fixed preview synchronization and repaired the dev Electron runtime path.
- Refined editor toolbar icons and kept highlight preview opacity consistent.
- Added Escape cancellation for the recording lead-in countdown.

## v1.0.0-beta.13 - 2026-06-01

- Added Sizzle sequence scenes plus a sequence editor with real waveforms, auto
  beat timing, drag reorder, and undo support.
- Added AI usage cost observability and an AI enrichment budget breaker across
  Codex-backed surfaces.
- Fixed Codex thread isolation for PwrSnap chat and capture metadata pipelines.
- Exposed chat-driven layer style updates in the editor.
- Changed the Shape tool shortcut to `S`.
- Prepared repository metadata and docs for the MIT open-source release,
  including PwrDrvr/PwrAgent brand-orange parity notes.
- Updated runtime and tooling dependencies, including React, better-sqlite3,
  Zod, Vite, Vitest, Geist Mono, and Node 24 type pinning.
- Improved settings safety by disabling secret replacement until the value has
  actually been edited.

## v1.0.0-beta.12 - 2026-05-30

- Routed external `.pwrsnap` capture opens through the main Library Focus
  editor instead of the retired standalone editor window.
- Added Library Back and Forward history controls so Finder-opened captures can
  return to the previous Library view.
- Fixed Library grid selection tracking by selected capture id.
- Added single-instance `.pwrsnap` file-open handoff so Finder-launched
  processes forward queued file paths to the running app before exiting.
- Upgraded GitHub Actions cache usage to the Node.js 24-backed v5 action.

## v1.0.0-beta.11 - 2026-05-30

- Replaced the redistributed FFmpeg binary with PwrSnap's pinned custom-built
  LGPL FFmpeg, including release-published source archives and SHA-256 sidecars.
- Renamed `.pwrsnap` bundles with readable capture filenames based on capture
  time, source app, effective filename, and a short content hash.
- Made Codex filename suggestions become the effective filename by default
  while preserving explicit user overrides.
- Fixed New from Clipboard so pasting copied capture pixels creates a new
  independent capture instead of returning the original source row.
- Removed the remaining v1 image bundle read/write and migration paths now that
  the library has moved to v2-only image bundles.

## v1.0.0-beta.10 - 2026-05-29

- Added Sizzle Composer Chat, bringing the shared agent chat substrate into the
  sizzle composition workflow.
- Added AI enrichment controls for managing capture enrichment behavior.
- Fixed sizzle project date handling so project timestamps stay stable.

## v1.0.0-beta.9 - 2026-05-29

- Added Library Chat, a live Codex-powered agent surface that can browse, edit,
  and redact captures from the Library.
- Added Project Asset Cart support for collecting captures into Sizzle Reel
  projects, backed by the new Library search and metadata lookup substrate.
- Wired Library search into the topbar search input.
- Added the Shape tool with rectangle, square, circle, oval, and parallelogram
  options.
- Added a right-click editor context menu for layer operations, including Escape
  handling that closes open context menus without dropping the current selection.
- Wired the six-card video export grid into the tray and float-over surfaces.
- Improved v1-to-v2 migration by removing the v1 capture write path and
  deferring/offloading the boot sweep to avoid startup crashes.
- Fixed editor effect fidelity so rotated blur and pixelate previews match the
  baked output.
- Fixed capture and permissions polish, including keeping the Library visible
  after capture cancel and triggering first-run TCC prompts for Screen Recording
  and System Audio.
- Documented the bake render cache model as content-addressed with tolerated
  orphan entries.

## v1.0.0-beta.8 - 2026-05-28

- Added Sizzle Reels MVP and Phase 2/3a project-mode work, including narrated
  Ken Burns reels from captures, videos, and crossfade transitions.
- Added Full Screen and All Screens capture modes.
- Added per-format small, medium, and large video export presets with copy and
  drag parity.
- Added the vertical Library right rail with Info, OCR, and Chat tabs.
- Added editor multi-selection, keyboard nudging, paste, z-order controls, and
  rotation support.
- Improved text annotation fidelity with WYSIWYG display/edit behavior,
  output-resolution text rendering, direct layer selection, and live glyph
  dragging.
- Fixed video capture/library polish, including source-app logging, keeping the
  capture window on top, video-specific GIF/MP4 export presets, and Paste from
  Clipboard menu refresh after in-app copy.
- Fixed tray and layout regressions, including the missing TrayMenu effect
  import, scrollable Library sidebar overflow, and narrow-stage toolbar wrapping.
- Fixed Sizzle Reel rendering on GitHub-hosted macOS runners by allowing
  VideoToolbox to fall back to Apple's software encoder when a hardware
  compression session is unavailable, and by using explicit bitrate settings
  that work in both VideoToolbox hardware and software modes.
- Moved IPC envelope coverage from Desktop E2E into faster Vitest coverage.

## v1.0.0-beta.5 - 2026-05-26

- Fixed v2 crop handling so crop is treated as a viewport: text, arrows, blur,
  and image layers keep their absolute source positions across crop, undo, and
  Reset.
- Fixed editor arrow rendering with pixel-space SVG output, thickness-scaled
  heads, and golden-ratio proportions.
- Added export-surface integration coverage for the main export, copy, and
  render paths.
- Fixed v2 medium-copy behavior so Copy MED returns the rendered composite
  instead of the bare source image.
- Fixed the AI Providers settings page to use the real Codex caption model
  picker.
- Fixed Library metadata to show the real app version and made Quick Capture
  hotkey changes apply live.
- Corrected README AI-provider claims to describe the existing provider-routing
  behavior accurately.

## v1.0.0-beta.4 - 2026-05-25

- Fixed the beta.3 packaged-app startup failure by explicitly shipping the
  Sharp `@img` native bindings, libvips dylibs, and ffmpeg Darwin binaries
  outside `app.asar`, with release verification that fails if they are missing.
- Added the `.pwrsnap` bundle storage format as the system of record, including
  bundle migration/reconciliation, layer-tree groundwork, and thumbnail/source
  handling that no longer depends on paired PNG files.
- Added macOS Quick Look Thumbnail and Preview extensions for `.pwrsnap`
  bundles, plus diagnostic tooling and thumbnail preference fixes for Finder.
- Expanded the editor with v1 polish, zoom/pan, undo/redo, draggable toolbar,
  v2 tool UX, dual-format rendering, lazy doctor checks, and three blur styles.
- Improved AI annotation and enrichment flows across the float-over, Library
  sidebar, capture titles, descriptions, tags, and sensitive-content metadata.
- Improved visual fidelity and app metadata with full-color source app icons,
  composite thumbnails, theme/accent cleanup, grid-cell polish, and tray preview
  consistency.
- Fixed capture and shell integration issues around Library z-order, Dock icon
  behavior, render-cache re-extraction, legacy composite migration toasts, and
  Linux `window.show` fallback behavior.
- Updated release and dependency policy docs to ban restricted-license
  dependencies and keep release packaging checks aligned with the shipped app.

## v1.0.0-beta.3 - 2026-05-19

- Added fast video capture support, including the native recorder pipeline,
  ffmpeg runtime packaging, video persistence, and playback/export surfaces.
- Added Codex-powered capture enrichment so new snaps can get generated
  titles, descriptions, suggested tags, and sensitive-content review metadata.
- Improved tray responsiveness by pre-warming the popover at boot and polished
  the last-snap preview aspect ratio to match the float-over surface.
- Cleaned up desktop build noise by silencing Swift recorder warnings,
  removing redundant main-process dynamic imports, and allowing the ffmpeg
  installer postinstall script needed for release packaging.
- Updated the release workflow artifact actions to versions that run on the
  Node.js 24 action runtime.

## v1.0.0-beta.2 - 2026-05-18

- Fixed universal macOS release packaging so the prebuilt window-list helper
  and Sharp's Darwin optional dependencies merge cleanly into the signed app.
- Tightened the native helper build cache so release builds rebuild the helper
  whenever a universal binary is required but the cached output is single-arch.

## v1.0.0-beta.1 - 2026-05-18

- Added app updates, update channel settings, and an update-ready banner so
  dogfood builds can move forward from inside PwrSnap.
- Added Settings coverage for themes, editable hotkeys, storage cache controls,
  developer-menu visibility, and app/tray entry points.
- Added Timed (5s) capture, native file drag, clipboard image paste, cache-path
  copying, and stronger tray last-snap actions.
- Improved capture reliability for window selection, source app filtering,
  capture preview timing, focus handling, and raw image clipboard formats.
- Improved library scale and polish with 100k-capture seeding, isolated filter
  state, optimized PNG copies, trash UX, and source-filter test hardening.
- Shipped MIT community standards, third-party license notices, bundled release
  documents, universal macOS DMG/ZIP artifacts, the stable `PwrSnap.dmg`
  download alias, and environment-gated Apple signing secrets.

## v1.0.0-alpha.3 - 2026-05-06

- Restored the missing tray icon in the packaged desktop app.

## v1.0.0-alpha.2 - 2026-05-06

- Decode the GitHub Actions `CSC_LINK` signing certificate secret to a
  temporary `.p12` file before invoking electron-builder.
- Re-cut the desktop alpha after the failed `v1.0.0-alpha.1` tag run.

## v1.0.0-alpha.1 - 2026-05-06

- Fixed the macOS entitlements plist so codesign can parse it during packaged
  builds.
- Re-cut the first desktop alpha after the failed `v1.0.0-alpha.0` tag run.

## v1.0.0-alpha.0 - 2026-05-06

- First closed-source desktop alpha for macOS arm64 dogfooding.
- Added the ScreenCaptureKit-powered capture flow with region/window modes,
  snap-to-window selection, source-app tracking, and focus-safe overlay
  choreography.
- Added the local library with grid, reel, and focus views, including thumbnail
  cache-busting, sticky day labels, filmstrip navigation, and detail-rail copy
  actions.
- Added editing and rendering support for arrows, rectangles, highlights, blur,
  text overlays, and correctly sized compositing/copy exports.
- Added tray and float-over surfaces with dynamic sizing, copy presets, and
  hardened popover dismissal behavior.
- Added the macOS release pipeline: custom DMG background, signed/notarized
  packaging workflow, metadata checks, asar-content verification, and CI gates.
