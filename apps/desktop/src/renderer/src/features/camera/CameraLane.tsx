// The camera lane — one row of the timeline strip, showing where the
// camera track sits against the screen recording. It IS the sync control:
// drag the camera's span sideways and the presenter moves earlier or
// later; the toolbar's ‹ › and ⌥←/⌥→ nudge it a frame at a time.
//
// The span sits at `offsetSec + syncOffsetSec` (when the camera's first
// frame plays) and is `durationSec` long, so a camera that started late or
// stopped early is visibly shorter than the screen.

import { useRef, useState, type PointerEvent as ReactPointerEvent, type ReactElement } from "react";
import {
  formatSyncOffset,
  PRESENTER_SYNC_LIMIT_SEC,
  type AvatarStyle,
  type CameraTrackMetadata,
  type PresenterSpan
} from "@pwrsnap/shared";
import { PresenterIcon } from "./PresenterIcons";
import { syncNudgeKeys } from "./PresenterToolbar";
import { useCameraStrip } from "./useCameraStrip";

export type CameraLaneModel = {
  readonly captureId: string;
  readonly track: CameraTrackMetadata;
  readonly style: AvatarStyle;
  readonly selected: boolean;
  readonly missing: boolean;
  /** Pieces with their own presenter, marked along the lane's top. */
  readonly spans?: readonly PresenterSpan[];
  readonly onSelect: () => void;
  /** A finished drag — the new sync offset, in seconds. */
  readonly onSyncChange: (syncOffsetSec: number) => void;
};

export const CAMERA_LANE_H = 30;
/** The span's inner height: the lane less its 3px insets and 1px border. */
const SPAN_INNER_H = CAMERA_LANE_H - 8;

/** Thumbnails for a span this wide, so each keeps the camera's aspect.
 *  Rounded to fours so a window resize rarely rebuilds the strip. */
export function cameraStripCells(spanWidthPx: number, camera: CameraTrackMetadata): number {
  const cellW = SPAN_INNER_H * (camera.width / camera.height);
  const cells = Math.round(spanWidthPx / cellW / 4) * 4;
  return Math.max(4, Math.min(96, cells));
}

type Drag = { pointerId: number; startX: number; start: number; moved: boolean };

export function CameraLane({
  lane,
  durationSec,
  width,
  viewStartSec = 0,
  viewEndSec = durationSec
}: {
  readonly lane: CameraLaneModel;
  readonly durationSec: number;
  readonly width: number;
  readonly viewStartSec?: number | undefined;
  readonly viewEndSec?: number | undefined;
}): ReactElement {
  const { track, style } = lane;
  const viewSpan = Math.max(0.001, viewEndSec - viewStartSec);
  const strip = useCameraStrip(
    lane.captureId,
    track,
    cameraStripCells((width * track.durationSec) / Math.max(durationSec, 0.001), track)
  );
  const [draftSync, setDraftSync] = useState<number | null>(null);
  const drag = useRef<Drag | null>(null);
  const sync = draftSync ?? style.syncOffsetSec ?? 0;
  const startSec = track.offsetSec + sync;
  const endSec = startSec + track.durationSec;
  // Span and ghost coordinates stay UNCLAMPED relative to the visible
  // window so `.vtl__camera-span` (`background-size: 100% 100%`) keeps
  // its camera thumbnails aligned with the zoomed filmstrip/waveform
  // and sync drags move visibly even when the camera extends past both
  // viewport edges. `.vtl__strip` clips the overflow horizontally.
  const rawFrac = (sec: number): number => (sec - viewStartSec) / viewSpan;
  const clampedFrac = (sec: number): number => Math.max(0, Math.min(1, rawFrac(sec)));
  const pct = (sec: number): string => `${Math.round(rawFrac(sec) * 10000) / 100}%`;
  const fromRight = (sec: number): string => `${Math.round((1 - rawFrac(sec)) * 10000) / 100}%`;
  const clampedPct = (sec: number): string => `${Math.round(clampedFrac(sec) * 10000) / 100}%`;
  const left = pct(startSec);
  const right = fromRight(endSec);
  const badgeLeft = clampedPct(startSec);
  const savedStart = track.offsetSec + (style.syncOffsetSec ?? 0);
  const ghost =
    draftSync !== null ? { left: pct(savedStart), right: fromRight(savedStart + track.durationSec) } : null;
  const visStart = Math.max(viewStartSec, startSec);
  const visEnd = Math.min(viewEndSec, endSec);
  const tipSec = visEnd > visStart ? (visStart + visEnd) / 2 : (viewStartSec + viewEndSec) / 2;

  const badge = lane.missing
    ? { tone: "is-bad", text: "Camera file missing" }
    : track.timing === "estimated"
      ? { tone: "is-warn", text: "Camera · timing estimated" }
      : !style.visible
        ? { tone: "", text: "Camera · hidden" }
        : { tone: "", text: "Camera" };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    // The strip under the lane scrubs; the span is ours.
    e.stopPropagation();
    e.preventDefault();
    lane.onSelect();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { pointerId: e.pointerId, startX: e.clientX, start: style.syncOffsetSec ?? 0, moved: false };
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId || width <= 0) return;
    const dx = e.clientX - d.startX;
    if (!d.moved && Math.abs(dx) < 3) return;
    d.moved = true;
    const next = d.start + (dx / width) * viewSpan;
    const clamped = Math.max(-PRESENTER_SYNC_LIMIT_SEC, Math.min(PRESENTER_SYNC_LIMIT_SEC, next));
    // Whole frames, so a drag and the ‹ › buttons land on the same values.
    setDraftSync(Math.round(clamped * 30) / 30);
  };
  const finish = (commit: boolean) => (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    drag.current = null;
    const value = draftSync;
    setDraftSync(null);
    if (commit && d.moved && value !== null) lane.onSyncChange(Math.round(value * 1000) / 1000);
  };

  return (
    <div
      className={
        "vtl__camera" +
        (lane.selected ? " is-selected" : "") +
        (!style.visible ? " is-hidden" : "") +
        (lane.missing ? " is-missing" : "")
      }
      style={{ height: `${CAMERA_LANE_H}px` }}
      data-testid="video-timeline-camera"
    >
      {ghost !== null ? <div className="vtl__camera-ghost" style={ghost} aria-hidden="true" /> : null}
      {(lane.spans ?? []).map((span) => (
        <i
          key={`${span.start}-${span.end}`}
          className={"vtl__camera-own" + (span.avatar.visible ? "" : " is-hidden")}
          style={{ left: pct(span.start), right: fromRight(span.end) }}
          data-tip={span.avatar.visible ? "This piece has its own presenter" : "The presenter is hidden in this piece"}
          data-testid="video-timeline-camera-own"
        />
      ))}
      {!lane.missing ? (
        <div
          className={"vtl__camera-span" + (strip.url === null ? " is-loading" : "")}
          style={{
            left,
            right,
            ...(strip.url !== null ? { backgroundImage: `url(${strip.url})` } : {})
          }}
          role="slider"
          tabIndex={-1}
          aria-label="Camera sync"
          aria-valuemin={-PRESENTER_SYNC_LIMIT_SEC}
          aria-valuemax={PRESENTER_SYNC_LIMIT_SEC}
          aria-valuenow={sync}
          aria-valuetext={formatSyncOffset(sync)}
          data-presenter-ui=""
          data-tip="Drag to sync the camera"
          data-tip-detail={`${syncNudgeKeys()} moves it one frame`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={finish(true)}
          onPointerCancel={finish(false)}
          data-testid="video-timeline-camera-span"
        />
      ) : null}
      <span
        className={`vtl__camera-badge ${badge.tone}`}
        style={{ left: lane.missing ? "6px" : `calc(${badgeLeft} + 5px)` }}
      >
        <PresenterIcon name={lane.missing ? "warn" : style.visible ? "camera" : "eyeOff"} size={11} />
        {badge.text}
      </span>
      {draftSync !== null ? (
        <span
          className="vtl__camera-tip"
          style={{ left: clampedPct(tipSec) }}
        >
          {formatSyncOffset(draftSync)}
        </span>
      ) : null}
    </div>
  );
}
