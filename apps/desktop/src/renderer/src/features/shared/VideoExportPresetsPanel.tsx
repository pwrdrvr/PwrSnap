// Self-contained 6-card export grid (GIF L/M/H + MP4 L/M/H) for a
// single video capture. Owns the two hooks the library DetailRail
// originally wired by hand (`useVideoExportPresets` for the per-cell
// state machine + bus dispatch, `useVideoPresetMetrics` for the
// dim/byte labels) so the tray popover and float-over toast can drop
// the same chrome in with one line.
//
// The library DetailRail kept its hand-wired version because it
// composes the hooks with surrounding state (selection changes,
// per-cell render metrics for image fallback). The two surfaces
// here just want the cards — pass a captureId and you get the same
// behavior: click-to-copy a re-encoded file to clipboard, click FILE
// chip to copy the platform-native absolute path, drag FILE chip for
// native drag-out.
//
// `captureId === null` renders an idle grid with no metric IPC fired
// — same shape as `useVideoExportPresets` accepting a null input, so
// the panel is safe to mount even before a video selection lands.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import type {
  CaptureRecord,
  FloatOverVideoCopyShortcutEvent,
  ShortcutPlatform,
  VideoRange
} from "@pwrsnap/shared";
import { useMp4ExportAudio, type RecordedAudioTracks } from "./useMp4ExportAudio";
import { useLibraryVideoExportBinding } from "./useLibraryVideoExportMode";
import { useVideoExportPresets } from "./useVideoExportPresets";
import { useVideoPresetMetrics, videoPresetKey } from "./useVideoPresetMetrics";
import {
  videoCaptureLabel,
  videoHasActivePresenter,
  videoPresenterRevision,
  type VideoExportContextMeta
} from "./video-export-card-mode";
import {
  VideoExportPresetGrid,
  type FormatSwitch,
  type VideoExportFormat
} from "./VideoExportPresetGrid";

export type VideoExportPresetsPanelProps = {
  readonly captureId: string | null;
  /** Audio tracks the take recorded (`recordedAudioTracks(record.video)`).
   *  Drives the MP4 row's Mic / System toggles; the toggled choice rides
   *  on every MP4 copy, path copy and drag from this grid. */
  readonly audioTracks: RecordedAudioTracks;
  /** Trim range to export (rides explicitly on every copy / drag /
   *  export call and re-keys the metrics). Omitted → main falls back
   *  to the record's persisted `defaultRange`. */
  readonly range?: VideoRange | undefined;
  /** Export spans when the edit has cuts. */
  readonly segments?: readonly VideoRange[] | undefined;
  /** Optional capture record when mounted inside the Library window. Enables
   *  the 1-second render-first threshold and Render Queue Toast integration. */
  readonly record?: CaptureRecord | undefined;
  /** Monotonic renderer-side signal for a native/global shortcut. The
   *  sequence prevents a range update from replaying the same shortcut
   *  when `triggerCopy` is recreated with the new live range. */
  readonly copyShortcut?: VideoCopyShortcutRequest | null | undefined;
  readonly shortcutPlatform?: ShortcutPlatform;
  readonly showShortcutHints?: boolean;
};

export type VideoCopyShortcutRequest = FloatOverVideoCopyShortcutEvent & {
  readonly sequence: number;
};

// The format a compact popover shows. It starts on MP4 (the one that carries
// audio and the one people paste) and remembers the last pick for the life of
// the window, so a second recording opens on what the last one did. Not a
// setting: nothing outside the popover reads it.
let lastFormat: VideoExportFormat = "mp4";

export function VideoExportPresetsPanel({
  captureId,
  audioTracks,
  range,
  segments,
  record,
  copyShortcut,
  shortcutPlatform,
  showShortcutHints
}: VideoExportPresetsPanelProps): ReactElement {
  const { audio, control } = useMp4ExportAudio(audioTracks);
  const [metricsRefreshSeq, setMetricsRefreshSeq] = useState(0);
  const bumpMetricsRefresh = useCallback(() => {
    setMetricsRefreshSeq((n) => n + 1);
  }, []);
  const { states, triggerCopy, triggerCopyPath, triggerDrag } =
    useVideoExportPresets(
      captureId === null
        ? null
        : { captureId, range, segments, audio, onExportSuccess: bumpMetricsRefresh }
    );
  const presenterRevision = videoPresenterRevision(
    record?.kind === "video" ? record.video : undefined
  );
  const metrics = useVideoPresetMetrics(
    captureId,
    range,
    segments,
    audio,
    metricsRefreshSeq,
    presenterRevision
  );
  const videoContext = useMemo<VideoExportContextMeta | null>(() => {
    if (captureId === null || record === undefined || record.kind !== "video" || !record.video) {
      return null;
    }
    return {
      captureId,
      captureLabel: videoCaptureLabel(record),
      sourceWidthPx: record.width_px,
      sourceHeightPx: record.height_px,
      durationSec: record.video.durationSec,
      range: range ?? record.video.defaultRange,
      segments,
      audio,
      hasRecordedAudio: audioTracks.microphone || audioTracks.systemAudio,
      recordedAudio: {
        microphone: audioTracks.microphone,
        systemAudio: audioTracks.systemAudio
      },
      hasPresenter: videoHasActivePresenter(record.video),
      presenterRevision
    };
  }, [
    audio,
    audioTracks.microphone,
    audioTracks.systemAudio,
    captureId,
    presenterRevision,
    range,
    record,
    segments
  ]);
  const { modes, queueStates, onRender, onOpenQueue } = useLibraryVideoExportBinding(
    videoContext,
    metrics
  );
  const [format, setFormatState] = useState<VideoExportFormat>(lastFormat);
  const setFormat = useCallback((next: VideoExportFormat): void => {
    lastFormat = next;
    setFormatState(next);
  }, []);
  const formatSwitch: FormatSwitch = { active: format, onChange: setFormat };
  const handledShortcutSequenceRef = useRef<number | null>(null);
  useEffect(() => {
    if (
      copyShortcut === undefined ||
      copyShortcut === null ||
      copyShortcut.sequence === handledShortcutSequenceRef.current
    ) {
      return;
    }
    handledShortcutSequenceRef.current = copyShortcut.sequence;
    if (copyShortcut.captureId !== captureId) return;
    // A chord for the format the compact switch is hiding brings that row
    // forward, so the card's "Copied" feedback is on screen.
    setFormat(copyShortcut.format);
    const key = videoPresetKey(copyShortcut.format, copyShortcut.preset);
    if (modes?.[key] === "render-first" && onRender !== undefined) {
      onRender(copyShortcut.format, copyShortcut.preset);
      return;
    }
    triggerCopy(copyShortcut.format, copyShortcut.preset);
  }, [captureId, copyShortcut, modes, onRender, setFormat, triggerCopy]);
  return (
    <VideoExportPresetGrid
      metrics={metrics}
      states={states}
      modes={modes}
      queueStates={queueStates}
      onCopy={triggerCopy}
      onCopyPath={triggerCopyPath}
      onDrag={triggerDrag}
      onRender={onRender}
      onOpenQueue={onOpenQueue}
      mp4Audio={control}
      formatSwitch={formatSwitch}
      {...(shortcutPlatform === undefined ? {} : { shortcutPlatform })}
      {...(showShortcutHints === undefined ? {} : { showShortcutHints })}
    />
  );
}
