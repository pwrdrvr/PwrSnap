// Video stage — the `kind === "video"` arm of the Library Focus / Reel
// stage. Replaces the bare `<video controls>` with:
//
//   • a chromeless <video> (our transport, no ⋮ download / PiP menu),
//   • `VideoTransport` (play/pause · timecode · loop-in-range · mute ·
//     fullscreen) with key hints in the button titles,
//   • `VideoTimeline` (filmstrip + activity + waveform + playhead +
//     in/out handles + splits and cuts),
//   • a keyboard model (space, J/K/L, ←/→ frame, ⇧←/⇧→ 1 s, I/O, S
//     split, X cut, Home/End) that is active only while the stage has
//     focus and no text input does — see `video-transport-keys.ts`.
//     ⌘Z / ⇧⌘Z undo edits through the window's edit-menu bridge.
//
// The edit (trim + cuts) is owned by `useVideoTrimRange` (local +
// debounced `video:edit`), instantiated ONCE at the Library level and
// passed in as `trim` — the DetailRail's export cards read that same
// live object, so a click during the persist debounce can't export a
// stale edit.
//
// Playback always plays the EDIT: it starts at the in-point, skips every
// cut, and ends at the out-point (`videoEditPlaybackStep`, the same rule
// the sizzle reel preview follows). Loop only decides what happens at the
// end — wrap to the in-point, or stop. To look at footage the edit
// removed, scrub into it; a paused head shows whatever frame it is on.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement
} from "react";
import {
  adjacentVideoEditPoint,
  adjustSuggestionBounds,
  applySuggestionCut,
  applySuggestionsBatch,
  auditionPlanForSuggestion,
  auditionWindowForVideoCut,
  cutVideoSegments,
  effectiveSuggestionStatus,
  nextPlayableVideoTime,
  restoreSuggestionRange,
  splitVideoSegmentsAt,
  toggleVideoPiece,
  videoCuts,
  videoEditPlaybackStep,
  videoExportSpans,
  videoJoinForAudition,
  videoPieceAt,
  videoSegmentsEqual,
  type CaptureRecord,
  type VideoCaptureMetadata,
  type VideoFillerAnalysisResult,
  type VideoRange
} from "@pwrsnap/shared";
import { registerEditorUndoRedo } from "../../lib/editMenuBridge";
import { dispatch } from "../../lib/pwrsnap";
import { rendererShortcutPlatform } from "../../lib/shortcut-platform";
import { isPrimaryAccel } from "../shared/keyboard";
import { usePlayheadSource } from "../shared/playhead";
import { useVideoActivity } from "../shared/useVideoActivity";
import { useVideoPlaybackSrc } from "../shared/useVideoPlaybackSrc";
import { VideoTimeline } from "../shared/VideoTimeline";
import { useVideoTimelineAssets } from "../shared/useVideoTimelineAssets";
import type { UseVideoTrimRange } from "../shared/useVideoTrimRange";
import {
  clampTime,
  clampTimelineViewport,
  DEFAULT_FRAME_STEP_SEC,
  formatTimecode,
  maxTimelineZoom,
  MIN_RANGE_SEC,
  nextTimelineZoom,
  revealTimeInViewport,
  roundTime,
  stepTime,
  zoomTimelineViewport,
  type TimelineViewport
} from "../shared/video-range";
import { VideoTransport } from "./VideoTransport";
import {
  FillerSuggestionsPanel,
  type AnnotatedFillerSuggestion
} from "./FillerSuggestionsPanel";
import {
  placeVideoFrameMenu,
  VideoFrameMenu,
  VideoFrameStatusPill,
  type VideoFrameMenuState
} from "./VideoFrameMenu";
import {
  publishVideoFramePosition,
  registerVideoFramePosition
} from "../shared/video-frame-actions";
import { PresenterLayer } from "../camera/PresenterLayer";
import { presenterKeyAction, usePresenter } from "../camera/usePresenter";
import {
  isTextEntryTarget,
  nextShuttleRate,
  transportIntentForKey,
  type TransportIntent
} from "./video-transport-keys";

export type VideoStageProps = {
  record: CaptureRecord;
  video: VideoCaptureMetadata;
  /** The window's shared trim-range instance (Library owns it; the
   *  DetailRail's export cards read the same object). Deliberately NOT
   *  instantiated here: a stage-local copy leaves the rail exporting
   *  the persisted `defaultRange`, which lags the timeline by the
   *  persist debounce plus an IPC round-trip. */
  trim: UseVideoTrimRange;
  /** True in Reel mode. Reel is a BROWSING surface — ←/→ walk the
   *  filmstrip between captures — so the stage does not grab focus on
   *  mount there. Focus mode is a single-capture surface with nothing
   *  else competing for the keyboard, so it still autofocuses and the
   *  transport owns the arrows immediately.
   *
   *  Frame stepping is not lost in Reel: the stage's keydown handler
   *  only runs when focus is already inside it, and one click on the
   *  video puts it there (see `onPointerDownCapture`). Until then the
   *  keydown targets `document.body`, never reaches this subtree, and
   *  the Library's window-level handler navigates as it should. */
  reel?: boolean;
};

const FILM_LANE_H = 56;

// ── how fast the playhead is allowed to move ────────────────────────
//
// PR #446 took React off the playhead path; React is now absent from
// renderer profiles during playback. What was left is not JS at all —
// it is compositor frame production. ANY DOM mutation inside a frame
// makes Chromium produce a compositor frame at that vsync, so a head
// that moves every rAF pins frame production at the DISPLAY's rate
// (120 Hz on ProMotion) instead of the ~48 Hz these VFR screen
// recordings actually decode at. Measured A/B on a real capture, window
// forced visible, display confirmed at 120 fps:
//
//   | variant                            | GPU proc | renderer |
//   | video alone (native loop attr)     |   6.0 %  |   5.2 %  |
//   | + JS seek loop (loop-in-range)     |   7.9 %  |   6.2 %  |
//   | + filmstrip image, head FROZEN     |   8.4 %  |   6.2 %  |
//   | + head moving every rAF (120 Hz)   |  18.1 %  |  14.1 %  |
//   | + head throttled to ~30 Hz         |  11.4 %  |   9.1 %  |
//
// The moving head cost more than decoding and compositing the video
// itself. Raster runs in the GPU process under out-of-process
// rasterization, which is why it lands there and not in the renderer.
//
// Ruled out by measurement — do not retry these:
//   • `will-change: transform` / `translateZ(0)` layer promotion on the
//     head and/or the strip: 19.3 % vs 18.1 %, i.e. nothing.
//   • The rounded border + `overflow: hidden` on `.psl__video-frame`:
//     no measurable effect.
//   • wavesurfer: built with `interact: false`, `cursorWidth: 0`, and
//     never bound to the media element — it is static during playback.

/** Ceiling on head publishes while playing. A 1 px line and a tenths-of-
 *  a-second timecode gain nothing above ~30 Hz. */
const PLAYHEAD_MIN_PUBLISH_MS = 33;

/** Floor, once `requestVideoFrameCallback` is doing the driving. rVFC
 *  fires once per DECODED frame, which is exactly the right rate —
 *  there is no reason to move the head faster than the picture. But
 *  these are VFR screen recordings: a stretch where nothing on screen
 *  moved can go a long time between frames, and the head would visibly
 *  stall even though the clock is running. The rAF loop covers that
 *  gap.
 *
 *  50 ms, NOT the 100 ms the timecode's own tenths resolution suggests:
 *  sampling a signal at its own period cannot reproduce it. rAF is
 *  quantized to vsync, so a 100 ms floor yields real gaps of 100–108 ms,
 *  which beat against `floor(sec * 10)` and drop a tenth outright every
 *  couple of seconds — the readout visibly jumps 0:04.1 → 0:04.3. Two
 *  publishes per tenth is the cheapest rate that always lands one. */
const PLAYHEAD_MAX_GAP_MS = 50;

export function VideoStage({
  record,
  video,
  trim,
  reel = false
}: VideoStageProps): ReactElement {
  const captureId = record.id;
  const durationSec = video.durationSec;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const [playing, setPlaying] = useState(false);
  // ONE number owns audibility. `muted` is derived, not stored: two
  // independent states let the pair reach `muted: false, volume: 0` —
  // the mute button reading "sound is on" over an element nothing can
  // be heard from, with the slider the only way back.
  const [volume, setVolume] = useState(1);
  const muted = volume === 0;
  // Where the mute button returns to. Held in a ref because restoring it
  // is not a render input — only the level it restores TO is.
  const lastAudibleRef = useRef(1);
  // Read by `loadedmetadata`, which fires again on every source swap. A
  // closure over `volume` there would re-apply whatever the level was
  // when the listener was attached.
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  // Position + play state carried across a source swap. Assigning `src`
  // runs the media load algorithm, which stops the element and resets
  // `currentTime` to 0 — and does NOT fire `pause`, so nothing else
  // notices. Measured in Chromium: paused true, currentTime 0, events
  // abort/emptied/timeupdate/loadstart/suspend/durationchange/
  // loadedmetadata, no pause.
  const resumeAfterSwapRef = useRef<{ time: number; playing: boolean } | null>(null);
  // What the <video> should actually load — the capture URL, or a prepared
  // rendition when the audible audio is not the track a player would take.
  // Seeded with the capture URL, so the first frame still paints while the
  // question is being answered.
  const playbackUrl = useVideoPlaybackSrc({
    captureId,
    video,
    // Record where to come back to BEFORE the src changes: assigning it
    // resets the element to 0 and stops it, silently (see above).
    onBeforeSwap: () => {
      const el = videoRef.current;
      if (el === null) return;
      resumeAfterSwapRef.current = { time: el.currentTime, playing: !el.paused };
    }
  });
  const [loopInRange, setLoopInRange] = useState(true);
  // `currentTime` is the DISCRETE head — seek, pause, capture switch.
  // The per-frame head rides `playhead` instead, straight to the two
  // DOM nodes that draw it, because re-rendering this subtree at 60 Hz
  // is the single largest renderer cost of a playing video. See
  // `shared/playhead.ts` and
  // docs/solutions/2026-08-20-video-stage-playhead-cpu.md.
  const [currentTime, setCurrentTime] = useState(0);
  const playhead = usePlayheadSource();
  const [stripWidth, setStripWidth] = useState(0);
  const stripWidthRef = useRef(stripWidth);
  stripWidthRef.current = stripWidth;
  const [timelineViewport, setTimelineViewport] = useState<TimelineViewport>(() =>
    clampTimelineViewport(durationSec, 1, 0)
  );
  const [cutMarkSec, setCutMarkSec] = useState<number | null>(null);
  const cutMarkRef = useRef<number | null>(null);
  cutMarkRef.current = cutMarkSec;
  const splitTrailRef = useRef<{ prev: number | null; last: number | null }>({ prev: null, last: null });
  const auditionStopRef = useRef<number | null>(null);
  const auditionSpansRef = useRef<readonly VideoRange[] | null>(null);
  const [auditioning, setAuditioning] = useState(false);
  const lastAuditionRef = useRef<{ cutStart: number; cutEnd: number; stopSec: number } | null>(null);
  const shuttleRef = useRef<{ direction: -1 | 1; rate: number; raf: number; last: number } | null>(
    null
  );

  // Optional speech-to-text filler cut suggestions (strictly opt-in via transport button).
  const hasAudio = video.hasSystemAudio || video.hasMicrophoneAudio;
  const [fillerPanelOpen, setFillerPanelOpen] = useState(false);
  const [fillerLoading, setFillerLoading] = useState(false);
  const [fillerError, setFillerError] = useState<string | null>(null);
  const [fillerResult, setFillerResult] = useState<VideoFillerAnalysisResult | null>(null);
  const [fillerOverrides, setFillerOverrides] = useState<
    Record<string, { startSec: number; endSec: number }>
  >({});
  const [dismissedFillerIds, setDismissedFillerIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [showDismissedFillers, setShowDismissedFillers] = useState(false);
  const [selectedFillerId, setSelectedFillerId] = useState<string | null>(null);
  const [hoveredFillerId, setHoveredFillerId] = useState<string | null>(null);
  const fillerReqSeqRef = useRef(0);

  const { range, setRange, segments, setSegments } = trim;
  const rangeRef = useRef(range);
  rangeRef.current = range;
  const segmentsRef = useRef(segments);
  segmentsRef.current = segments;
  const spans = useMemo(() => videoExportSpans(segments), [segments]);
  const spansRef = useRef(spans);
  spansRef.current = spans;
  const hasCuts = spans.length > 1;
  const activity = useVideoActivity(captureId);

  // Edit undo / redo rides the window's edit-menu bridge, the same slot
  // the image editor uses — so ⌘Z, the Edit menu and its accelerator
  // all reach this stack, and an empty stack falls through to the
  // Library's restore-last-deleted. The trim's EditHistory orders the
  // trim and presenter stacks into one line of edits.
  const editHistory = trim.history;
  useEffect(
    () =>
      registerEditorUndoRedo({
        undo: () => editHistory.undo(),
        redo: () => editHistory.redo(),
        canUndo: () => editHistory.canUndo(),
        canRedo: () => editHistory.canRedo()
      }),
    [editHistory]
  );
  const loopRef = useRef(loopInRange);
  loopRef.current = loopInRange;

  // Whole-clip loops wrap in the media pipeline via the element's own
  // `loop` attribute — no JS seek per iteration, and (the reason this
  // exists) no dependence on the rAF wrap observing the end at all.
  //
  // The wrap below fires at `range.end - 5 ms`, and `range.end` comes
  // from the persisted `durationSec`, which is WALL-CLOCK elapsed
  // recording time (`recording-service.ts`), not the encoded media
  // duration. Wall clock always runs long — recorder startup, the
  // dropped tail, the final partial GOP — so for a real recording the
  // threshold sits PAST where the media actually ends and the rAF tick
  // never reaches it. Measured on a 2 s file whose row claimed 2.3 s:
  // loop-in-range played once and parked at the end, paused.
  //
  // Exact bounds, deliberately, rather than `isFullRange`: that 50 ms
  // tolerance is for the "FULL CLIP" label, not for playback. Native
  // looping always wraps the WHOLE media, so adopting it for a range
  // trimmed a few px inside the ends would silently discard those
  // in/out points. Every whole-clip range the app produces
  // (`fullRange`, the recorder's seed) is exact, so the common case
  // still gets it; anything hand-trimmed falls to the wrap + the
  // `ended` recovery below.
  //
  // And never with cuts or an active join/filler audition: the element's
  // native loop plays straight through cuts and wraps at EOF without firing
  // `ended`, preventing an audition near the end of an uncut clip from
  // auto-stopping.
  const nativeLoop =
    !auditioning && loopInRange && !hasCuts && range.start <= 0 && range.end >= durationSec;
  const nativeLoopRef = useRef(nativeLoop);
  nativeLoopRef.current = nativeLoop;

  const assets = useVideoTimelineAssets({
    captureId,
    stripWidthPx: stripWidth,
    laneHeightPx: FILM_LANE_H,
    sourceWidthPx: record.width_px,
    sourceHeightPx: record.height_px,
    wantAudio: true,
    hasAudioTrack: video.hasSystemAudio || video.hasMicrophoneAudio
  });

  // ── playback plumbing ───────────────────────────────────────────────

  const stopShuttle = useCallback((): void => {
    const s = shuttleRef.current;
    if (s !== null) {
      cancelAnimationFrame(s.raf);
      shuttleRef.current = null;
    }
  }, []);

  /** Publish a discrete head position to BOTH channels. Every
   *  non-playback move goes through here so the two never drift. */
  const publishTime = useCallback(
    (sec: number): void => {
      const t = roundTime(clampTime(sec, durationSec));
      playhead.set(t);
      setCurrentTime(t);
    },
    [durationSec, playhead]
  );

  /** Settle React state on whatever the element landed on. Called
   *  wherever continuous motion stops — the rAF loops only publish to
   *  `playhead`, so without this the discrete head would stay wherever
   *  playback began. */
  const settleTime = useCallback((): void => {
    const el = videoRef.current;
    if (el === null) return;
    publishTime(el.currentTime);
  }, [publishTime]);

  const revealInTimeline = useCallback(
    (sec: number, landRatio?: number): void => {
      setTimelineViewport((prev) =>
        revealTimeInViewport(prev, durationSec, sec, landRatio === undefined ? {} : { landRatio })
      );
    },
    [durationSec]
  );

  const zoomTimeline = useCallback(
    (direction: -1 | 0 | 1): void => {
      const anchor = videoRef.current?.currentTime ?? playhead.get();
      if (direction === 0) {
        setTimelineViewport(clampTimelineViewport(durationSec, 1, 0));
        return;
      }
      const maxZoom = maxTimelineZoom(durationSec, stripWidthRef.current);
      setTimelineViewport((prev) => {
        const nextZoom = nextTimelineZoom(prev.zoom, direction, maxZoom);
        return zoomTimelineViewport(prev, durationSec, nextZoom, anchor);
      });
    },
    [durationSec, playhead]
  );

  const clearAudition = useCallback((): void => {
    auditionStopRef.current = null;
    auditionSpansRef.current = null;
    setAuditioning(false);
  }, []);

  const seek = useCallback(
    (sec: number, options?: { reveal?: boolean }): void => {
      clearAudition();
      const el = videoRef.current;
      const t = roundTime(clampTime(sec, durationSec));
      if (el !== null) el.currentTime = t;
      publishTime(t);
      if (options?.reveal === true) revealInTimeline(t, 0.5);
    },
    [clearAudition, durationSec, publishTime, revealInTimeline]
  );

  const pause = useCallback((): void => {
    clearAudition();
    stopShuttle();
    const el = videoRef.current;
    if (el !== null) {
      el.pause();
      el.playbackRate = 1;
    }
    setPlaying(false);
    settleTime();
  }, [clearAudition, settleTime, stopShuttle]);

  const play = useCallback((): void => {
    clearAudition();
    stopShuttle();
    const el = videoRef.current;
    if (el === null) return;
    const r = rangeRef.current;
    // Play the edit: from the in-point when the head sits outside the
    // range or at its end, and from the next kept part when it sits in a
    // cut.
    const next =
      el.currentTime >= r.end - 0.01
        ? null
        : nextPlayableVideoTime(segmentsRef.current, el.currentTime);
    const target = next ?? r.start;
    // A network or decoder error sticks to this resource selection.
    // Retry on an explicit Play, carrying the edited position across load().
    if (el.error) el.load();
    if (target !== el.currentTime) el.currentTime = target;
    el.playbackRate = 1;
    settleTime();
    void el.play().catch(() => undefined);
  }, [clearAudition, settleTime, stopShuttle]);

  /** Audition the active or nearest cut join: plays 1.5 s of kept audio
   *  leading into the cut, skips across the cut, plays 1.5 s after, and
   *  auto-pauses so the user can judge and tweak the join immediately. */
  const auditionJoin = useCallback((): void => {
    stopShuttle();
    const el = videoRef.current;
    if (el === null) return;
    const current = segmentsRef.current;
    const now = el.currentTime;
    const last = lastAuditionRef.current;
    const existingCuts = videoCuts(current, durationSec, { outer: false });
    const repeatedCut =
      last !== null && Math.abs(now - last.stopSec) <= 0.2
        ? existingCuts.find(
            (c) => Math.abs(c.start - last.cutStart) <= 0.01 && Math.abs(c.end - last.cutEnd) <= 0.01
          ) ?? null
        : null;
    const cut = repeatedCut ?? videoJoinForAudition(current, durationSec, now);
    if (cut === null) return;
    const win = auditionWindowForVideoCut(current, cut, { preRollSec: 1.5, postRollSec: 1.5 });
    if (win === null) return;
    const start = roundTime(clampTime(win.startSec, durationSec));
    const stop = roundTime(clampTime(win.stopSec, durationSec));
    auditionStopRef.current = stop;
    auditionSpansRef.current = null;
    setAuditioning(true);
    lastAuditionRef.current = { cutStart: cut.start, cutEnd: cut.end, stopSec: stop };
    if (el.error) el.load();
    el.loop = false;
    el.currentTime = start;
    el.playbackRate = 1;
    publishTime(start);
    revealInTimeline(cut.start, 0.5);
    void el.play().catch(() => {
      clearAudition();
    });
  }, [clearAudition, durationSec, publishTime, revealInTimeline, stopShuttle]);

  // ── speech-to-text filler suggestions ──────────────────────────────

  const runFillerScan = useCallback(
    (opts?: { force?: boolean; allowCloudTranscription?: boolean }): void => {
      const seq = ++fillerReqSeqRef.current;
      setFillerLoading(true);
      setFillerError(null);
      void dispatch("video:fillerSuggestions", {
        captureId,
        ...(opts?.force === true ? { force: true } : {}),
        ...(opts?.allowCloudTranscription === true ? { allowCloudTranscription: true } : {})
      }).then(
        (res) => {
          if (seq !== fillerReqSeqRef.current) return;
          setFillerLoading(false);
          if (res === undefined) {
            setFillerError("Could not analyze speech fillers.");
            return;
          }
          if (!res.ok) {
            setFillerError(res.error.message);
            return;
          }
          setFillerResult(res.value);
          if (opts?.force === true) {
            setFillerOverrides({});
            setDismissedFillerIds(new Set());
          }
        },
        () => {
          if (seq !== fillerReqSeqRef.current) return;
          setFillerLoading(false);
          setFillerError("Could not analyze speech fillers.");
        }
      );
    },
    [captureId]
  );

  const toggleFillerPanel = useCallback((): void => {
    const next = !fillerPanelOpen;
    setFillerPanelOpen(next);
    if (next && fillerResult === null && !fillerLoading) {
      runFillerScan();
    }
  }, [fillerLoading, fillerPanelOpen, fillerResult, runFillerScan]);

  const annotatedFillers = useMemo<AnnotatedFillerSuggestion[]>(() => {
    if (fillerResult === null || fillerResult.status !== "ok") return [];
    return fillerResult.suggestions.map((raw) => {
      const override = fillerOverrides[raw.id];
      const item =
        override !== undefined
          ? { ...raw, startSec: override.startSec, endSec: override.endSec }
          : raw;
      return {
        ...item,
        status: effectiveSuggestionStatus(item, segments, dismissedFillerIds)
      };
    });
  }, [dismissedFillerIds, fillerOverrides, fillerResult, segments]);

  const pendingFillerCount = useMemo(
    () => annotatedFillers.filter((s) => s.status === "pending").length,
    [annotatedFillers]
  );

  const activeFillerId = hoveredFillerId ?? selectedFillerId;

  const selectFiller = useCallback(
    (id: string): void => {
      const found = annotatedFillers.find((s) => s.id === id);
      if (found === undefined) return;
      setSelectedFillerId(id);
      pause();
      seek(found.startSec, { reveal: true });
    },
    [annotatedFillers, pause, seek]
  );

  const previewFiller = useCallback(
    (suggestion: AnnotatedFillerSuggestion): void => {
      stopShuttle();
      setSelectedFillerId(suggestion.id);
      const el = videoRef.current;
      if (el === null) return;
      const plan = auditionPlanForSuggestion(segmentsRef.current, suggestion, durationSec, {
        preRollSec: 1.5,
        postRollSec: 1.5
      });
      if (plan === null) {
        seek(suggestion.startSec, { reveal: true });
        return;
      }
      auditionSpansRef.current = videoExportSpans(plan.previewSegments);
      auditionStopRef.current = plan.stopSec;
      setAuditioning(true);
      if (el.error) el.load();
      el.loop = false;
      el.currentTime = plan.startSec;
      el.playbackRate = 1;
      publishTime(plan.startSec);
      revealInTimeline(suggestion.startSec, 0.5);
      void el.play().catch(() => {
        clearAudition();
      });
    },
    [clearAudition, durationSec, publishTime, revealInTimeline, seek, stopShuttle]
  );

  const acceptFiller = useCallback(
    (suggestion: AnnotatedFillerSuggestion): void => {
      const current = segmentsRef.current;
      const next = applySuggestionCut(current, suggestion, durationSec);
      if (videoSegmentsEqual(next, current)) return;
      setSegments(next, true);
      setSelectedFillerId(suggestion.id);
      pause();
      seek(suggestion.startSec, { reveal: true });
    },
    [durationSec, pause, seek, setSegments]
  );

  const restoreAppliedFiller = useCallback(
    (suggestion: AnnotatedFillerSuggestion): void => {
      const current = segmentsRef.current;
      const next = restoreSuggestionRange(current, suggestion, durationSec);
      if (videoSegmentsEqual(next, current)) return;
      setSegments(next, true);
      setSelectedFillerId(suggestion.id);
    },
    [durationSec, setSegments]
  );

  const applyAllPendingFillers = useCallback((): void => {
    const pending = annotatedFillers.filter((s) => s.status === "pending");
    if (pending.length === 0) return;
    const current = segmentsRef.current;
    const next = applySuggestionsBatch(current, pending, durationSec);
    if (videoSegmentsEqual(next, current)) return;
    setSegments(next, true);
    pause();
  }, [annotatedFillers, durationSec, pause, setSegments]);

  const dismissFiller = useCallback((id: string): void => {
    setDismissedFillerIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  const undismissFiller = useCallback((id: string): void => {
    setDismissedFillerIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, []);

  const adjustFiller = useCallback(
    (id: string, patch: { startSec?: number; endSec?: number }): void => {
      const found = annotatedFillers.find((s) => s.id === id);
      if (found === undefined) return;
      const adjusted = adjustSuggestionBounds(found, patch, durationSec);
      setFillerOverrides((prev) => ({
        ...prev,
        [id]: { startSec: adjusted.startSec, endSec: adjusted.endSec }
      }));
      setSelectedFillerId(id);
    },
    [annotatedFillers, durationSec]
  );

  // Scrubbing the timeline (body scrub or a trim handle) pauses for the
  // duration of the gesture and restores playback on release. Without
  // this, a drag started while playing fights itself — the element keeps
  // advancing between the seeks, so the frame under the handle is never
  // the frame you're looking at and the playhead wanders off on its own.
  // Deliberately keyed off the element's own `playing` state, so a drag
  // started while paused stays paused.
  const resumeAfterDragRef = useRef(false);
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const [pendingResume, setPendingResume] = useState(false);
  const onTimelineInteracting = useCallback(
    (interacting: boolean): void => {
      if (interacting) {
        resumeAfterDragRef.current = playingRef.current;
        pause();
        return;
      }
      if (!resumeAfterDragRef.current) return;
      resumeAfterDragRef.current = false;
      setPendingResume(true);
    },
    [pause]
  );

  // Resume AFTER the commit, never inline in the drag-end callback.
  // `play()`'s loop-in-range check reads `rangeRef`, which is assigned
  // during render — so in the same synchronous tick it still holds the
  // range as of the last commit. That matters for Escape-cancel, which
  // restores the range and ends the drag in one tick: playing inline
  // would test the head against the ABANDONED range and snap it to the
  // in-point the user just backed out of.
  useEffect(() => {
    if (!pendingResume) return;
    setPendingResume(false);
    play();
  }, [pendingResume, play]);

  // Reverse shuttle emulation: Chromium doesn't honor negative
  // playbackRate, so J steps `currentTime` backwards each frame.
  const shuttle = useCallback(
    (direction: -1 | 1): void => {
      const el = videoRef.current;
      if (el === null) return;
      const rate = nextShuttleRate(
        shuttleRef.current === null
          ? playing && direction === 1
            ? { direction: 1, rate: el.playbackRate }
            : null
          : { direction: shuttleRef.current.direction, rate: shuttleRef.current.rate },
        direction
      );
      stopShuttle();
      if (direction === 1) {
        el.playbackRate = rate;
        if (el.paused) void el.play().catch(() => undefined);
        shuttleRef.current = { direction, rate, raf: 0, last: 0 };
        return;
      }
      el.pause();
      const tick = (now: number): void => {
        const s = shuttleRef.current;
        if (s === null || s.direction !== -1) return;
        const dt = s.last === 0 ? 0 : (now - s.last) / 1000;
        s.last = now;
        const next = Math.max(0, el.currentTime - dt * s.rate);
        el.currentTime = next;
        playhead.set(roundTime(next));
        if (next <= 0) {
          shuttleRef.current = null;
          settleTime();
          return;
        }
        s.raf = requestAnimationFrame(tick);
      };
      shuttleRef.current = { direction, rate, raf: requestAnimationFrame(tick), last: 0 };
    },
    [playhead, playing, settleTime, stopShuttle]
  );

  const commitMarkedCut = useCallback(
    (markStart: number, markEnd: number): void => {
      setCutMarkSec(null);
      const start = roundTime(Math.min(markStart, markEnd));
      const end = roundTime(Math.max(markStart, markEnd));
      if (end - start < MIN_RANGE_SEC) return;
      const current = segmentsRef.current;
      const next = cutVideoSegments(current, [{ start, end }], durationSec);
      if (videoSegmentsEqual(next, current)) return;
      setSegments(next, true);
      pause();
      seek(start, { reveal: true });
    },
    [durationSec, pause, seek, setSegments]
  );

  const runIntent = useCallback(
    (intent: TransportIntent): void => {
      const el = videoRef.current;
      const now = el?.currentTime ?? currentTime;
      switch (intent.type) {
        case "togglePlay": {
          const isPlaying = el !== null ? !el.paused : playing;
          if (isPlaying || shuttleRef.current !== null) pause();
          else play();
          return;
        }
        case "pause":
          pause();
          return;
        case "shuttle":
          clearAudition();
          shuttle(intent.direction);
          return;
        case "step":
          pause();
          seek(stepTime(now, intent.frames * DEFAULT_FRAME_STEP_SEC, durationSec), { reveal: true });
          return;
        case "seekBy":
          seek(stepTime(now, intent.seconds, durationSec), { reveal: true });
          return;
        case "setIn": {
          const start = roundTime(now);
          setRange({ start, end: Math.max(rangeRef.current.end, start + MIN_RANGE_SEC) }, true);
          return;
        }
        case "setOut": {
          const end = roundTime(now);
          setRange({ start: Math.min(rangeRef.current.start, end - MIN_RANGE_SEC), end }, true);
          return;
        }
        case "markCut": {
          const t = roundTime(now);
          if (cutMarkRef.current === null) {
            setCutMarkSec(t);
          } else {
            commitMarkedCut(cutMarkRef.current, t);
          }
          return;
        }
        case "split": {
          const t = roundTime(now);
          const current = segmentsRef.current;
          const next = splitVideoSegmentsAt(current, t);
          if (next.length !== current.length) {
            splitTrailRef.current = { prev: splitTrailRef.current.last, last: t };
            setSegments(next, true);
          }
          return;
        }
        case "toggleCut": {
          if (cutMarkRef.current !== null) {
            commitMarkedCut(cutMarkRef.current, roundTime(now));
            return;
          }
          const current = segmentsRef.current;
          // Guard the `S` (start) → `S` (end) → `X` trap: when the user
          // places two splits and immediately presses X while still on
          // the second split, cut the freshly bracketed piece rather
          // than the entire remainder of the recording.
          const trail = splitTrailRef.current;
          let piece = videoPieceAt(current, durationSec, now);
          let moveHeadToStart = false;
          if (
            trail.prev !== null &&
            trail.last !== null &&
            Math.abs(now - trail.last) <= 0.01 &&
            trail.last > trail.prev
          ) {
            const bracketIdx = current.findIndex(
              (seg) => Math.abs(seg.start - trail.prev!) <= 0.01 && Math.abs(seg.end - trail.last!) <= 0.01
            );
            if (bracketIdx >= 0) {
              const seg = current[bracketIdx]!;
              piece = { kind: "kept", index: bracketIdx, start: seg.start, end: seg.end };
              moveHeadToStart = true;
            }
          }
          splitTrailRef.current = { prev: null, last: null };
          if (piece === null) return;
          const next = toggleVideoPiece(current, durationSec, piece);
          if (!videoSegmentsEqual(next, current)) {
            setSegments(next, true);
            if (moveHeadToStart) seek(piece.start, { reveal: true });
          }
          return;
        }
        case "auditionJoin":
          auditionJoin();
          return;
        case "jumpEdit": {
          const target = adjacentVideoEditPoint(segmentsRef.current, now, intent.direction);
          if (target === null) return;
          pause();
          seek(target.time, { reveal: true });
          return;
        }
        case "zoomTimeline":
          zoomTimeline(intent.direction);
          return;
        case "seekStart":
          seek(0, { reveal: true });
          return;
        case "seekEnd":
          pause();
          seek(durationSec, { reveal: true });
          return;
        default:
          return;
      }
    },
    [
      auditionJoin,
      clearAudition,
      commitMarkedCut,
      currentTime,
      durationSec,
      pause,
      play,
      playing,
      seek,
      setRange,
      setSegments,
      shuttle,
      zoomTimeline
    ]
  );

  const presenterTimeline = useMemo(
    () => ({
      segments,
      durationSec,
      subscribe: playhead.subscribe,
      now: playhead.get,
      history: trim.history
    }),
    [segments, durationSec, playhead, trim.history]
  );
  const presenter = usePresenter(record, presenterTimeline);

  // Escape while a cut mark is armed cancels the mark without closing
  // Focus mode (same capture-phase contract as VideoTimeline mid-drag).
  useEffect(() => {
    if (cutMarkSec === null) return;
    const onEscape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setCutMarkSec(null);
    };
    window.addEventListener("keydown", onEscape, { capture: true });
    return () => window.removeEventListener("keydown", onEscape, { capture: true });
  }, [cutMarkSec]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (isTextEntryTarget(e.target)) return;
    // Primary+ / Primary− / Primary0 zoom the timeline (matches SizzleTimeline).
    if (isPrimaryAccel(e.nativeEvent, rendererShortcutPlatform()) && !e.altKey) {
      if (e.key === "=" || e.key === "+") {
        e.preventDefault();
        e.stopPropagation();
        zoomTimeline(1);
        return;
      }
      if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        e.stopPropagation();
        zoomTimeline(-1);
        return;
      }
      if (e.key === "0") {
        e.preventDefault();
        e.stopPropagation();
        zoomTimeline(0);
        return;
      }
    }
    if (presenter !== null) {
      const action = presenterKeyAction(e, presenter.selected);
      if (action !== null) {
        e.preventDefault();
        e.stopPropagation();
        if (action === "deselect") presenter.setSelected(false);
        else presenter.act(action);
        return;
      }
    }
    // A focused transport button keeps native space/enter activation.
    if ((e.key === " " || e.key === "Enter") && (e.target as HTMLElement).tagName === "BUTTON") return;
    const intent = transportIntentForKey(e);
    if (intent === null) return;
    e.preventDefault();
    e.stopPropagation();
    runIntent(intent);
  };

  // Element event → state.
  useEffect(() => {
    const el = videoRef.current;
    if (el === null) return;
    const onPlay = (): void => setPlaying(true);
    const onPause = (): void => {
      setPlaying(false);
      settleTime();
    };
    const onEnded = (): void => {
      // An active join audition must auto-stop at EOF (e.g., when
      // encoded media duration is shorter than persisted wall-clock
      // `durationSec`) rather than wrapping back to the in-point.
      if (auditionStopRef.current !== null) {
        clearAudition();
        setPlaying(false);
        stopShuttle();
        settleTime();
        return;
      }
      // Same drift as above, for a TRIMMED range whose out-point is the
      // clip end: the rAF wrap can't reach `range.end`, so the media
      // ends first and loop-in-range would just stop. Wrap here instead.
      // (A full-clip loop never gets here — `loop` is on the element.)
      //
      // The target is checked against the ELEMENT's duration, not the
      // persisted one, precisely because the two disagree. A `start`
      // past the real end clamps straight back to the end and re-fires
      // `ended`, so an unguarded replay spins: measured 61 `ended` /
      // 62 `play()` calls in 6 s against a 2 s file whose row claimed
      // 12.5 s. `el.duration` is NaN until metadata loads, hence the
      // fallback.
      const wrapTo = rangeRef.current.start;
      const mediaEnd = Number.isFinite(el.duration) ? el.duration : Number.POSITIVE_INFINITY;
      if (loopRef.current && shuttleRef.current === null && wrapTo < mediaEnd - 0.01) {
        el.currentTime = wrapTo;
        playhead.set(roundTime(wrapTo));
        void el.play().catch(() => undefined);
        return;
      }
      setPlaying(false);
      stopShuttle();
      settleTime();
    };
    const onLoaded = (): void => {
      el.volume = volumeRef.current;
      el.muted = volumeRef.current === 0;
      // A swap landed. Put the user back where they were: the element is
      // at 0 and stopped, and because no `pause` fired, `playing` still
      // says it is running.
      const resume = resumeAfterSwapRef.current;
      resumeAfterSwapRef.current = null;
      if (resume === null) return;
      if (resume.time > 0) el.currentTime = resume.time;
      settleTime();
      if (!resume.playing) return;
      void el.play().catch(() => setPlaying(false));
    };
    el.addEventListener("play", onPlay);
    el.addEventListener("pause", onPause);
    el.addEventListener("ended", onEnded);
    el.addEventListener("loadedmetadata", onLoaded);
    return () => {
      el.removeEventListener("play", onPlay);
      el.removeEventListener("pause", onPause);
      el.removeEventListener("ended", onEnded);
      el.removeEventListener("loadedmetadata", onLoaded);
    };
  }, [captureId, clearAudition, playhead, settleTime, stopShuttle]);

  // Smooth playhead: a frame loop while playing (timeupdate is ~4 Hz),
  // plus the loop-in-range wrap.
  //
  // Two rates, deliberately, and they are not the same rate:
  //
  //   • The WRAP CHECK runs every animation frame. It has to — being a
  //     frame late on the out-point is visible — and it costs nothing
  //     at the compositor because setting `el.currentTime` mutates the
  //     media pipeline, not the DOM.
  //   • The PUBLISH is throttled. It is the only thing here that
  //     touches the DOM, and that is what drives the whole rendering
  //     pipeline — see `PLAYHEAD_MIN_PUBLISH_MS`.
  //
  // Publishes to `playhead` ONLY. `setCurrentTime` here re-rendered the
  // transport and the timeline — ~180 elements, one tick span per
  // minute of source — on every animation frame; the two subscribers
  // write their own nodes instead. React state settles on `pause` /
  // `ended` / seek.
  useEffect(() => {
    const el = videoRef.current;
    if (el === null || !playing) return;

    let raf = 0;
    let vfc = 0;
    let lastPublishMs = Number.NEGATIVE_INFINITY;
    let vfcDriving = false;
    let pendingSeekTarget: number | null = null;

    /** Publish unless one landed less than `minGapMs` ago. `0` forces —
     *  used for discrete jumps, which must never be swallowed. */
    const publish = (nowMs: number, sec: number, minGapMs: number): void => {
      if (nowMs - lastPublishMs < minGapMs) return;
      lastPublishMs = nowMs;
      playhead.set(roundTime(sec));
    };

    const tick = (nowMs: number): void => {
      const t = el.currentTime;
      if (pendingSeekTarget !== null && (!el.seeking || t >= pendingSeekTarget - 0.005)) {
        pendingSeekTarget = null;
      }
      const auditionStop = auditionStopRef.current;
      if (auditionStop !== null && t >= auditionStop - 0.015) {
        clearAudition();
        el.pause();
        return;
      }
      // A whole-clip native loop wraps in the media pipeline and has no
      // cuts to skip; everything else follows the edit (or the tentative
      // pre-accept suggestion audition spans when previewing a filler).
      const previewSpans = auditionSpansRef.current;
      const step =
        previewSpans === null && nativeLoopRef.current
          ? ({ kind: "play" } as const)
          : videoEditPlaybackStep(previewSpans ?? spansRef.current, t);
      if (step.kind === "end") {
        if (auditionStop !== null) {
          clearAudition();
          el.pause();
          return;
        }
        const r = rangeRef.current;
        if (!loopRef.current) {
          el.pause();
          return;
        }
        el.currentTime = r.start;
        pendingSeekTarget = r.start;
        publish(nowMs, r.start, 0);
      } else if (step.kind === "seek") {
        // Jumping a cut. Do not re-issue the exact same seek while
        // Chromium is still completing it on a slower machine.
        if (!(el.seeking && pendingSeekTarget === step.sec)) {
          el.currentTime = step.sec;
          pendingSeekTarget = step.sec;
          publish(nowMs, step.sec, 0);
        }
      } else {
        publish(nowMs, t, vfcDriving ? PLAYHEAD_MAX_GAP_MS : PLAYHEAD_MIN_PUBLISH_MS);
      }
      raf = requestAnimationFrame(tick);
    };

    const onVideoFrame = (nowMs: number): void => {
      vfcDriving = true;
      // Deliberately `el.currentTime`, not the callback's
      // `meta.mediaTime`. rVFC's value here is WHEN it fires — once per
      // presented frame, which is what limits the rate to the media's —
      // not what it reports. `mediaTime` is the truer head by less than
      // one frame, which is below what a 1 px line and a tenths
      // timecode can show, and trusting it needs a staleness heuristic:
      // a frame decoded just before a loop wrap arrives AFTER the wrap
      // put the head back at the in-point, so publishing its
      // `mediaTime` flicks the head to the far end. Any magnitude
      // threshold for that stops working once the trimmed range is
      // shorter than the threshold, and `MIN_RANGE_SEC` is 0.1 s.
      publish(nowMs, el.currentTime, PLAYHEAD_MIN_PUBLISH_MS);
      vfc = el.requestVideoFrameCallback(onVideoFrame);
    };

    raf = requestAnimationFrame(tick);
    if (typeof el.requestVideoFrameCallback === "function") {
      vfc = el.requestVideoFrameCallback(onVideoFrame);
    }
    return () => {
      cancelAnimationFrame(raf);
      if (vfc !== 0 && typeof el.cancelVideoFrameCallback === "function") {
        el.cancelVideoFrameCallback(vfc);
      }
    };
  }, [clearAudition, playhead, playing]);

  // Capture switch: reset transient state.
  useEffect(() => {
    clearAudition();
    lastAuditionRef.current = null;
    splitTrailRef.current = { prev: null, last: null };
    fillerReqSeqRef.current += 1;
    setFillerPanelOpen(false);
    setFillerLoading(false);
    setFillerError(null);
    setFillerResult(null);
    setFillerOverrides({});
    setDismissedFillerIds(new Set());
    setShowDismissedFillers(false);
    setSelectedFillerId(null);
    setHoveredFillerId(null);
    setCutMarkSec(null);
    setTimelineViewport(clampTimelineViewport(durationSec, 1, 0));
    stopShuttle();
    setPlaying(false);
    setCurrentTime(0);
    playhead.set(0);
  }, [captureId, clearAudition, durationSec, playhead, stopShuttle]);

  // Focus the stage on mount so the keyboard model is live immediately
  // — Focus mode ONLY. Focus is a single-capture surface with nothing
  // else that wants focus, so claiming the arrows is free there.
  //
  // Reel is not: it's a browsing surface whose whole point is walking
  // captures with ←/→ (Library's window keydown handler). Autofocusing
  // here handed every arrow press to the transport — the stage's
  // handler `stopPropagation`s a matched intent, and React's root-
  // container delegation means that stops the native event before it
  // reaches the window listener — so prev/next-capture navigation died
  // the moment a video scrolled into the reel. Frame stepping still
  // works in Reel once the user clicks into the video, which focuses
  // the root and routes keydowns through this subtree.
  useEffect(() => {
    if (reel) return;
    rootRef.current?.focus({ preventScroll: true });
  }, [captureId, reel]);

  useEffect(() => () => stopShuttle(), [stopShuttle]);

  const toggleMute = (): void => {
    changeVolume(volume === 0 ? lastAudibleRef.current : 0);
  };

  // Volume was previously never assigned at all, so playback sat at 1.0
  // with mute as the only control — which made "I cannot hear it" and "it
  // is playing quietly" indistinguishable from the UI.
  const changeVolume = (next: number): void => {
    const clamped = Math.min(1, Math.max(0, next));
    const el = videoRef.current;
    // Remember the level the mute button comes back to, so muting is not
    // a one-way trip to zero.
    if (clamped > 0) lastAudibleRef.current = clamped;
    setVolume(clamped);
    if (el === null) return;
    el.volume = clamped;
    // Moving the slider off zero is an unmute; dragging it to zero is a
    // mute. Leaving the two controls independent lets the slider sit at
    // 80% while the element is silent, with nothing on screen saying why.
    el.muted = clamped === 0;
  };

  const toggleFullscreen = (): void => {
    const el = videoRef.current;
    if (el === null) return;
    if (document.fullscreenElement !== null) {
      void document.exitFullscreen().catch(() => undefined);
      return;
    }
    void (record.video?.camera ? el.parentElement : el)?.requestFullscreen?.().catch(() => undefined);
  };

  const onStripWidth = useCallback((w: number) => setStripWidth(w), []);

  // Copy Frame / Save Frame as Snap. The rail's FRAME row asks this stage
  // where the head is (see video-frame-actions.ts): the live element time,
  // and the discrete head for its label.
  const [frameMenu, setFrameMenu] = useState<VideoFrameMenuState | null>(null);
  const closeFrameMenu = useCallback(() => setFrameMenu(null), []);
  const currentTimeRef = useRef(currentTime);
  currentTimeRef.current = currentTime;
  useEffect(
    () =>
      registerVideoFramePosition(captureId, () => videoRef.current?.currentTime ?? currentTimeRef.current),
    [captureId]
  );
  useEffect(() => {
    publishVideoFramePosition(captureId, currentTime);
  }, [captureId, currentTime]);

  return (
    <div
      ref={rootRef}
      className="psl__video-stage"
      tabIndex={0}
      onKeyDown={onKeyDown}
      onPointerDownCapture={(e) => {
        // A press anywhere but the presenter, its toolbar or its lane
        // deselects it — the same rule as an annotation in the editor.
        if (
          presenter?.selected === true &&
          !(e.target instanceof Element && e.target.closest("[data-presenter-ui]") !== null)
        ) {
          presenter.setSelected(false);
        }
        // Clicking anywhere in the stage arms the keyboard model.
        const root = rootRef.current;
        if (root !== null && !root.contains(document.activeElement)) {
          root.focus({ preventScroll: true });
        }
      }}
      aria-label={`Video player, ${formatTimecode(durationSec)}`}
      data-testid="video-stage"
    >
      {trim.editError && <div role="alert">{trim.editError}</div>}
      <div
        className="psl__video-frame"
        onContextMenu={(e) => {
          if (e.target instanceof Element && e.target.closest("[data-presenter-ui]") !== null) return;
          e.preventDefault();
          const at = placeVideoFrameMenu(e.clientX, e.clientY, {
            width: window.innerWidth,
            height: window.innerHeight
          });
          setFrameMenu({ ...at, timeSec: videoRef.current?.currentTime ?? currentTime });
        }}
      >
        <video
          ref={videoRef}
          className="psl__video-el"
          src={playbackUrl}
          playsInline
          preload="metadata"
          loop={nativeLoop}
          onClick={() => runIntent({ type: "togglePlay" })}
          onDoubleClick={toggleFullscreen}
        />
        {presenter !== null && (
          <PresenterLayer
            capture={record}
            style={presenter.style}
            videoRef={videoRef}
            editing={presenter.editing}
          />
        )}
        <VideoFrameStatusPill captureId={captureId} />
      </div>
      {frameMenu !== null && (
        <VideoFrameMenu captureId={captureId} menu={frameMenu} onClose={closeFrameMenu} />
      )}
      <VideoTransport
        playing={playing}
        currentTime={currentTime}
        playhead={playhead}
        durationSec={durationSec}
        loopInRange={loopInRange}
        muted={muted}
        volume={volume}
        onVolumeChange={changeVolume}
        onTogglePlay={() => runIntent({ type: "togglePlay" })}
        onToggleLoop={() => setLoopInRange((v) => !v)}
        onMarkCut={() => runIntent({ type: "markCut" })}
        cutMarkActive={cutMarkSec !== null}
        onSplit={() => runIntent({ type: "split" })}
        onAuditionJoin={hasCuts ? () => runIntent({ type: "auditionJoin" }) : undefined}
        fillers={
          hasAudio
            ? {
                open: fillerPanelOpen,
                loading: fillerLoading,
                pendingCount: pendingFillerCount,
                onToggle: toggleFillerPanel
              }
            : undefined
        }
        presenter={
          presenter === null
            ? undefined
            : { visible: presenter.style.visible, onToggle: () => presenter.act({ type: "toggleVisible" }) }
        }
        onToggleMute={toggleMute}
        onFullscreen={toggleFullscreen}
      />
      <VideoTimeline
        durationSec={durationSec}
        currentTime={currentTime}
        playhead={playhead}
        playing={playing}
        range={range}
        segments={segments}
        onSegmentsChange={setSegments}
        activity={activity}
        frames={assets.frames}
        audioBlob={assets.audioBlob}
        viewport={timelineViewport}
        onViewportChange={setTimelineViewport}
        cutMarkSec={cutMarkSec}
        fillerSuggestions={fillerPanelOpen ? annotatedFillers : undefined}
        activeFillerId={fillerPanelOpen ? activeFillerId : null}
        onSelectFiller={selectFiller}
        onSeek={(sec) => {
          seek(sec);
        }}
        onRangeChange={setRange}
        onWidthChange={onStripWidth}
        onInteractingChange={onTimelineInteracting}
        label="Recording timeline"
        cameraLane={presenter?.lane}
      />
      {fillerPanelOpen && (
        <FillerSuggestionsPanel
          loading={fillerLoading}
          error={fillerError}
          result={fillerResult}
          suggestions={annotatedFillers}
          activeId={activeFillerId}
          showDismissed={showDismissedFillers}
          onToggleShowDismissed={() => setShowDismissedFillers((v) => !v)}
          onSelect={selectFiller}
          onHover={setHoveredFillerId}
          onPreview={previewFiller}
          onAccept={acceptFiller}
          onRestoreApplied={restoreAppliedFiller}
          onDismiss={dismissFiller}
          onUndismiss={undismissFiller}
          onAdjustBounds={adjustFiller}
          onApplyAll={applyAllPendingFillers}
          onRescan={() => runFillerScan({ force: true })}
          onOptInCloud={() => runFillerScan({ force: true, allowCloudTranscription: true })}
          onClose={() => setFillerPanelOpen(false)}
        />
      )}
      {presenter !== null && presenter.error !== "" && (
        <p className="psl__video-audio-note" role="alert">
          The presenter could not be saved: {presenter.error}
        </p>
      )}
      {video.requestedSystemAudio && !video.hasSystemAudio && (
        // The one thing left worth saying. The preview now plays what the
        // waveform draws, so the old "system audio only" apology is gone —
        // but a source the user ARMED and got nothing from is still worth
        // a line, or the only evidence is a receipt on a toast they have
        // already dismissed.
        <p className="psl__video-audio-note">
          System audio was on for this recording but captured nothing —
          nothing was playing through this computer.
        </p>
      )}
    </div>
  );
}
