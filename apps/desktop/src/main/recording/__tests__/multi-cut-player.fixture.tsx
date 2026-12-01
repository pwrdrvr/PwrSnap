// Browser entry for the opt-in five-minute recording test.
import { createRoot } from "react-dom/client";
import type { CaptureRecord, VideoCaptureMetadata } from "@pwrsnap/shared";
import { VideoStage } from "../../../renderer/src/features/library/VideoStage";
import { useVideoTrimRange } from "../../../renderer/src/features/shared/useVideoTrimRange";

const dims = new URLSearchParams(location.search);
const range = { start: 0, end: Number(dims.get("duration")) };
const microphone = dims.get("audio") === "microphone";
const video: VideoCaptureMetadata = {
  durationSec: range.end, containerFormat: "mp4", hasSystemAudio: !microphone, hasMicrophoneAudio: microphone,
  requestedSystemAudio: !microphone, requestedMicrophone: microphone, defaultRange: range, segments: [range],
  previewPath: null, previewStatus: "ready"
};
const record = { id: "cut-fixture", kind: "video", width_px: Number(dims.get("width")), height_px: Number(dims.get("height")), video } as CaptureRecord;

function Player() {
  const trim = useVideoTrimRange({
    captureId: record.id, durationSec: range.end, persistedRange: range, persistedSegments: [range], persist: "edit"
  });
  return <VideoStage record={record} video={video} trim={trim} />;
}

createRoot(document.getElementById("root")!).render(<Player />);
