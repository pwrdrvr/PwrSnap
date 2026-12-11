# Agent rules: Float-over state and dock

This file holds rules that used to live in the root
[AGENTS.md](../../AGENTS.md), moved here verbatim so the root file stays
under Codex's 32 KiB project-doc cap. The root keeps a one-line summary of
each section below and says when to read this file. The rules here bind
exactly as they did there. A reference to a section that is not in this file
("see Workflow above", a heading quoted in a code comment) means the root
AGENTS.md or one of the other files in `docs/agents/`.

## The float-over asks for its state; main never sends it on a timer

**FloatOverHost subscribes to `floatOverState` and then calls
`requestFloatOverState()`. Main answers with `lastEvent` on that
channel, and sends nothing live before the request arrives. Do not bring
back a grace period after a load event.** Owners:
`wireFloatOverStateRequestChannel` in
[float-over.ts](../../apps/desktop/src/main/float-over.ts) and the subscribe
effect in
[FloatOverHost.tsx](../../apps/desktop/src/renderer/src/features/float-over/FloatOverHost.tsx).
Pinned by
[float-over-state-request.test.ts](../../apps/desktop/src/main/__tests__/float-over-state-request.test.ts)
and the "asks main for the current state" case in
[FloatOver.test.tsx](../../apps/desktop/src/renderer/src/features/float-over/__tests__/FloatOver.test.tsx).

The first `setFloatOverState` of a session creates the window, so that
event always exists before the renderer that has to show it. Main used
to send it 100ms after `did-finish-load`. React subscribes in a passive
effect after the first render, and nothing bounds how long that takes.

- **Measured in the Linux Docker harness.** With no load, FloatOverHost
  subscribed 9–48ms after `did-finish-load` and the send always found
  it. With the CPU oversubscribed, the send could land mid-render, and
  its IPC task then raced React's effect flush. It lost 2 of 2 such races
  at 6× (2 of 30 launches) and 3 of 7 at 12× (3 of 10). A lost event
  left the toast empty. Main had already put the window on screen,
  taking clicks, with the copy shortcuts armed.
- **Subscribe, then ask.** The answer travels on the state channel, and
  an event with no subscriber is dropped. The renderer test fails if the
  two lines are swapped.
- **Ask rather than latch, because this is state.** Each event replaces
  the renderer's whole state, and main keeps the latest one, so a late
  subscriber needs only that. A preload latch is for a one-shot intent
  that exists nowhere else.
- **Only the float-over's own webContents may ask.** A renderer that
  reloads asks again and gets the latest state. Main stops sending live
  at `did-start-loading` until it does.
- **Ask once per mount.** StrictMode re-runs the effect, and a repeated
  `show-loaded` resets the toast's enrichment to null.
- **Do not probe this with `page.evaluate` before the send.** It queues
  behind the first render and hides the race. Have the preload report
  its receipt times to main over IPC, aligned with
  `performance.timeOrigin`.

Measurements, the two failure timelines, and the probe:
[docs/solutions/2026-09-26-float-over-first-state-lost.md](../../docs/solutions/2026-09-26-float-over-first-state-lost.md).

## The float-over dock is the toast's own window and shows the newest snaps in the Library; PwrSnap's own captures park it

**The dock is the newest `DOCK_RECENT_LIMIT` (20) snaps in the Library,
newest first: three tabs, the rest behind ⋮ +N. However a toast closes
(countdown, Tuck, copy-and-leave, Dismiss, Open, a new capture), the
window becomes the dock whenever the Library has a snap. The dock is the
SAME BrowserWindow as the toast, reshaped. It is placed inside the work
area and parked for every PwrSnap snapshot and every recording. Other
apps' screen captures may show it.** Owners: `enterTucked` /
`applyDockLayout` / `releaseFloatOverDock` in
[float-over.ts](../../apps/desktop/src/main/float-over.ts) (where the dock
is and whether it shows), and `recentDockItems` in
[float-over-dock-model.ts](../../apps/desktop/src/renderer/src/features/float-over/float-over-dock-model.ts)
over the catalog in
[FloatOverHost.tsx](../../apps/desktop/src/renderer/src/features/float-over/FloatOverHost.tsx)
(what is on it). Pinned by
[float-over-dock.test.ts](../../apps/desktop/src/main/__tests__/float-over-dock.test.ts),
[FloatOverDock.test.tsx](../../apps/desktop/src/renderer/src/features/float-over/__tests__/FloatOverDock.test.tsx)
and
[FloatOverHost-dock-membership.model.test.tsx](../../apps/desktop/src/renderer/src/features/float-over/__tests__/FloatOverHost-dock-membership.model.test.tsx),
a model of captures, AI updates, copies, the toast's buttons and dock
clicks whose oracle is the Library's own order.

- **Nothing but the Library decides what is on the dock.** The dock used
  to be a list the toasts handed snaps to, with rules for which closes
  kept a snap (a countdown did, Dismiss and Open did not) and no memory
  across a relaunch. Users could not predict it, and the ⋮ +N count grew
  only while the app ran. Do not bring back per-close membership. A snap
  leaves the dock when it leaves the Library (Trash, Discard) or when
  newer captures push it past the limit; Trash takes it off at once,
  without waiting for the captures-changed broadcast.
- **⋮ +N opens the toast on the newest snap behind the tabs.** The rail
  beside the toast scrolls through the rest of the Library. There is no
  overflow menu.

- **A shape change parks the window until the renderer draws the new
  shape.** Every layout post carries `mode: "toast" | "dock"`, main drops a
  post for the shape it has already left, and the window is shown only
  when a post for the new shape arrives. The host bumps a layout epoch on
  every state event, so it re-posts even when the new shape measures the
  same. Without that, a dock that happened to match its last size would
  never be shown.
- **The window is exactly the size of what it draws.** Transparent pixels
  still take clicks. The dock rests as an 18px sliver and widens only
  while the pointer is over it (or a peek is open, below). The one accepted exception is the rail
  beside a toast: it is only as tall as its thumbnails, capped at the
  toast's height (`--fo-rail-max`, a layout measure the host publishes
  before it measures), so with a short catalog the strip below it is
  see-through. A rail stretched to the toast's height read as a tall
  empty panel. On macOS and Windows that
  strip (and the gaps between dock tabs) passes clicks through: the host
  reports each time the pointer crosses between a drawn part
  (`FLOAT_OVER_SOLID`) and the rest, and main answers with
  `setIgnoreMouseEvents(true, { forward: true })`. Main only honors it
  while the window is on screen, and every show and park resets it to
  taking clicks, so a report can never un-park a window. Linux has no
  move forwarding, so the strip keeps taking clicks there.
- **On Windows the dock's window is 32px wide, and its edge is placed, not
  its request.** Under Electron 44, Windows will not make any window
  narrower than 32 DIP. Measured on the GitHub Windows runner at 100%: transparent or opaque,
  resizable or not, through `setBounds` or `setContentSize`, every request
  below 32 came back as 32. Electron 41 gave 18. The renderer pins the tab
  to the window's edge, so `applyDockLayout` reads the width back and puts
  THAT flush with the work area. Placed by the requested 18, the window ran
  14px past the right edge and 4px of tab showed. The spare strip is
  see-through, so it passes clicks like the rail's. The E2E specs
  assert where the tab lands (`dockGeometry`), not the window's width.
- **The peek grows the window around the stack; the tabs never move.**
  Resting on a tab for `PEEK_INTENT_MS` (350ms) flies a card out beside
  the stack: the snap bigger, copy S / M / L, Open full size, Move to
  Trash. Owners: the state machine and geometry in
  [float-over-dock-peek.ts](../../apps/desktop/src/renderer/src/features/float-over/float-over-dock-peek.ts),
  `FloatOverDock` / `FloatOverDockPeek`, and `floatOverDockWindowBounds` /
  `floatOverDockRoom` in float-over.ts. The window then holds the stack
  AND the card, and the dock post says where the stack sits inside it
  (`stackTop`, `stackHeight`); main places the window so the stack lands
  exactly where `floatOverDockBounds` puts a stack alone. The card stays
  inside the room main reports on `floatOverDockRoom` (sent after every
  dock layout and drag), so main never has to clamp the window, which
  would move the tabs. **The stack's offset in the window must not depend
  on which tab the card is for.** Main applies a layout a few frames after
  the renderer draws it, so every change to that offset draws the tabs off
  their spot until the window catches up (seen as the tabs popping on a
  peek's open, close or tab switch). The window grows above the stack only
  when the card cannot fit below the stack's top, and then by the
  shortfall alone; a dock near the bottom of the screen still moves once
  on open and once on close. Pinned by
  [FloatOverDock-window.model.test.tsx](../../apps/desktop/src/renderer/src/features/float-over/__tests__/FloatOverDock-window.model.test.tsx),
  which also caps the work a sweep across the tabs does (one settings
  read per dock, one metrics read per snap shown).
- **A pointer that leaves across a see-through spot must be reported as
  having left.** There the window is click-through, so the page never sees
  the exit and Chromium keeps the last point it saw as the mouse position.
  When the window then shrinks, its content (pinned to the screen edge)
  slides under that stale point, Chromium re-hits it after the layout
  change, and a tab is hovered by nobody: the tabs rolled out and the
  peek reopened after they had fully closed. Main's pass-through watch is
  the only thing that sees the cursor leave, so it sends the page a
  `mouseLeave` input event (`checkPassThroughCursor`). The peek card is
  flush with the window's far edge and bottom (no shadow margin), so
  leaving the card is a real window exit. Pinned by the "tells the page
  the mouse left" case in float-over-dock.test.ts. A drag measures from the stack, not the window
  top. Everything but the card and the tabs passes clicks through
  (`.fod-peek` is in `FLOAT_OVER_SOLID`). Hover is the stack's and the
  card's, never the window's: most of a peek-sized window is
  see-through. Pinned by
  [float-over-dock-peek.property.test.ts](../../apps/desktop/src/renderer/src/features/float-over/__tests__/float-over-dock-peek.property.test.ts)
  (a pointer-and-clock model) and the peek cases in float-over-dock.test.ts
  and FloatOverDock.test.tsx. Design: the "Snap Actions" page of the
  PwrSnap design canvas.
- **No native shadow on the dock.** macOS draws the shadow, with a light
  rim, around the window's whole shape, which outlined the gap between
  the tabs. `setWindowShape` turns it off for the dock and back on for
  the toast.
- **macOS origin-moving dock shrinks are shielded behind `setOpacity(0)`
  across a frame barrier.** When a right-edge dock shrinks (`84 → 18`
  after the tabs slide in, or `408 → 84` when a peek closes), or a peek
  near the bottom shrinks upward, `BrowserWindow.setBounds` updates the
  `NSWindow` origin in the browser process's `CATransaction` while
  Chromium's GPU process commits the resized web surface through its own
  `CAContext`. Calling `setBounds` while WindowServer still has
  `alphaValue = 1` — even right after `setOpacity(0)` in the same turn —
  lets the GPU process commit the smaller surface (whose right-pinned
  sliver now sits at local `x = 0`) at the old window origin, flashing
  the sliver at `workArea.right - 84` (or `-342`) before jumping to the
  edge. On `darwin` only (`dockResizeNeedsOpacityShield`), `applyDockLayout`
  sets `setOpacity(0)`, waits one renderer `requestAnimationFrame`
  (`floatOverDockResizeSync` / `ackFloatOverDockResize`, with a bounded
  fallback timeout) so WindowServer latches `alphaValue = 0`, calls
  `setBounds`, waits two frames for Blink/GPU to paint the resized
  viewport, and restores `setOpacity(1)`. Never run this on Windows
  (`setOpacity` breaks transparent windows there). Pinned by
  [float-over-dock-shrink.model.test.ts](../../apps/desktop/src/main/__tests__/float-over-dock-shrink.model.test.ts).
- **No rounded window corners, ever** (`roundedCorners: false` in
  `createFloatOverWindow`). macOS and Windows 11 round a frameless
  window's corners unless told not to. The toast's own 14px radius hid
  that, but on the 18px-wide dock it cut all four window corners, and the
  top tab and the bottom ⋮ tab read as one canoe. It is a construction
  option, so it cannot follow the shape the way the shadow does. The
  headless render harness cannot show this: there is no window around
  the page. Only a real display does.
- **Placed flush inside the work area, never past it.** AppKit moves a
  window placed outside it (see "macOS MOVES a window placed outside the
  work area"). The tabs only look like they run off the screen, because
  the window's own edge clips them.
- **Never in a PwrSnap capture; visible to everyone else's.** The
  chrome-hide `cancel` before every snapshot parks it on every platform,
  and a recording parks it for the whole take
  (`subscribeToRecordingState`). It is NOT content-protected: it used to
  be, and that made it impossible to screenshot the dock to report a
  problem with it.
- **Only a cancel that ENDS a capture session brings the dock back.** That
  is a cancel from `idle` or `hidden`. The same event from `loaded` or
  `tucked` is the chrome hide before a snapshot, and must only park.
  `holdDock: true` is for a session that hands the screen to a
  recording. A path that hides the chrome and can then end with no toast
  and no session-ending cancel calls `releaseFloatOverDock()`. Today that
  is `capture:fullScreen` / `capture:allScreens` (wrapped in
  capture-handlers.ts) and `startRecordingFromSelection`. Without it, a
  failed capture strands the waiting snaps until the next one.
- **A tuck sent because a new capture started is `markOnly`.** It records
  that snaps are waiting without touching the screen. A plain tuck that
  lands after the new capture's `show-loaded` would collapse the toast the
  user is about to look at.
- **The rail and the dock read the same catalog.** It pages
  `library:list` newest first, keeps itself current from the
  captures-changed broadcast, and scrolls past the toast's height. The
  toast's own snap joins it as soon as the first page lands, even if the
  page was read before the capture was saved. Opening a snap from either
  never removes or reorders anything: the order is capture time. Ages
  count from `captured_at`.
- **AI glyphs come from the snaps this session's toasts tracked.** The
  host keeps a status list of the snaps its toasts showed (`retainSnap`),
  only to lay their glyphs over the tabs: `!` failed, `✓` completed while
  waiting, a ring while the model reads. A snap nobody tracked this
  session (older, or from before a relaunch) has no glyph. Re-read an
  active image on capture-change broadcasts too: a deletion closes its
  toast and takes it off the catalog.
- **`recording.showRecentCaptureSidebar` decides whether the dock is SEEN,
  never what is on it.** Off parks the window through the same
  `dockParked()` gate a recording uses (`setFloatOverRecentSidebarVisible`
  in float-over.ts, fed from `onSettingsChanged` in index.ts). The
  renderer still retains, tucks and shows status glyphs exactly as with it
  on, and main never sends `dismiss` for it, so turning it back on shows
  the same tabs. Do not implement "off" as a dismiss or as a renderer-side
  skip of `retainSnap`: either one makes the switch lose the glyphs. The
  only renderer change is that the toast drops its Tuck button, which
  would send the snap somewhere invisible. The countdown is unchanged.
- **"No run yet" means "not yet" only for a snap just taken**
  (`mayAwaitFirstRun`) with AI enabled and available. `awaitingFirstRun`
  keeps an older snap or one with AI off from showing a waiting glyph
  or being counted as in-flight. A real queued/running run still wins.
  Expire that expectation after `FIRST_RUN_GRACE_MS` when no run arrives,
  so a skipped enrichment becomes a plain tab.
- **No dock where placement is not ours** (`windowPlacementIsOurs()`,
  native Wayland). `float-over:capabilities` says so. The toast then holds
  the corner while the model reads, as it did before the dock existed.
- **The dock's position is process-lifetime, not a setting.** It resets on
  relaunch, deliberately. Persisting it means a new field in Settings.
- **Headless E2E cannot see any of this.** Placement, content protection
  and the park are window-server behavior. Check a change on a real
  display, and on Windows and Linux as well as macOS.

## Taking the snap, then a leave, closes the toast; a close onto the tabs folds

**Taking the snap arms the toast: a successful click on one of its copy
cards (or a card's FILE chip), a ⌘1–3 shortcut copy, or a file dragged
out of the preview or a FILE chip. From then on, every stretch with the
pointer outside the window drains the bar over `COPY_LEAVE_CLOSE_MS`
(400ms) and closes the toast the way the countdown does, onto the edge
tabs. Every hold on the countdown other than the pointer still holds the
close.** Owner: the countdown effect, `armingCopy`, the pulse effect and
`startDragOut` in
[FloatOver.tsx](../../apps/desktop/src/renderer/src/features/float-over/FloatOver.tsx).
Pinned by
[FloatOver-copy-close.property.test.tsx](../../apps/desktop/src/renderer/src/features/float-over/__tests__/FloatOver-copy-close.property.test.tsx),
a model of enter / leave / copy / shortcut / drag / dragover / drop /
wait sequences. Design: the "Float-Over Copy Close" page of the PwrSnap
design canvas.

- **Not Esc.** The toast never takes keyboard focus from the app the user
  is in. The pointer leaving is the signal it already has.
- **A ⌘1–3 copy usually closes the toast at once.** Main owns the chords
  globally and pulses the card (`floatOverCopyPulse`), so the press comes
  from another app with the pointer already elsewhere: the drain starts
  right away. A failed card click does not arm. The pulse fires at the
  keypress, before the copy's result, so a failed shortcut copy still
  arms.
- **A drag is not a hold; its leave is the leave.** Mid native drag the
  window gets no mouse events, only `dragover` while the pointer is over
  it. `DRAG_OUT_LEAVE_MS` without one means the file, and the pointer,
  left. The toast then folds while the drag is still in flight; the drag
  session belongs to the OS, and the window is only reshaped and parked,
  never destroyed. Main prepares the dragged file before `startDrag`, and
  the window parks at least ~800ms after the drag starts (150 + 400 +
  260), so a cold render slower than that would start the drag from a
  parked window. Not
  verified on a real display yet: check macOS and Windows.
- **Videos are not armed** by any of these: GIF/MP4 copies can encode for
  seconds and the toast shows their progress.
- **"Outside" is the window, not the toast.** Moving onto the rail is
  still inside (`externalHover`). The see-through strip under a short
  rail counts as outside.
- **A snap opened under a pointer resting on the rail stays held.** A
  thumb click comes back as `show-loaded` while the rail stays mounted,
  so no new mouseenter arrives: never reset the rail's hover on
  `show-loaded`. The rail clears it when it unmounts, which every path
  that hides the window does first, so a new capture inherits no hold.
  Every mousemove re-derives the rail's hover from the point, as the
  toast does its own, so a hold dropped by a blur comes back on the next
  move. Pinned by
  [FloatOverHost-rail-hover.model.test.tsx](../../apps/desktop/src/renderer/src/features/float-over/__tests__/FloatOverHost-rail-hover.model.test.tsx).
- **It is a timeout, not a dismiss.** It goes through `onTimeout`, so the
  snap stays on the edge tabs until explicitly dismissed.
- **Every close onto visible tabs folds into the edge** (`is-tucking`, the
  `fo-tuck` keyframes in float-over-dock.css): the countdown, Tuck, and
  a leave after taking the snap. A dismiss, Open, Trash, Discard, a close with Recent captures
  off, tabs on the left, no dock (native Wayland) and reduced motion keep
  the plain fade. The fold is a transform on `.fo-shell`, never on
  `.fo-host__measure`: the host measures that wrapper's own box, so main
  does not resize the window mid-fold, and the fold needs nothing from
  the window server on any platform.
