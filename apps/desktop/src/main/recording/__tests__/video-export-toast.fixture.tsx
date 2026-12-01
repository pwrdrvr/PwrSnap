import { createRoot } from "react-dom/client";
import type { CaptureRecord, VideoRange } from "@pwrsnap/shared";
import "../../../renderer/src/styles/fonts.css";
import "../../../renderer/src/styles/tokens.css";
import "../../../renderer/src/styles/app.css";
import "../../../renderer/src/styles/float-over.css";
import "../../../renderer/src/styles/library.css";
import { FastTooltipHost } from "../../../renderer/src/lib/useFastTooltip";
import { VideoRenderQueueProvider, useVideoRenderQueue } from "../../../renderer/src/features/shared/VideoRenderQueueContext";
import { VideoRenderQueueToast } from "../../../renderer/src/features/shared/VideoRenderQueueToast";
import { VideoExportPresetsPanel } from "../../../renderer/src/features/shared/VideoExportPresetsPanel";

const HEAVY_SPANS: VideoRange[] = Array.from({ length: 101 }, (_, i) => ({
  start: Number((i * 2.95).toFixed(2)),
  end: Number((i * 2.95 + 2.75).toFixed(2))
}));

const HEAVY_RECORD = {
  id: "fixture-heavy-walkthrough",
  kind: "video",
  captured_at: "2026-12-01T12:00:00.000Z",
  legacy_src_path: "/tmp/fixture-heavy-walkthrough.mp4",
  bundle_path: null,
  flat_png_path: null,
  bundle_modified_at: null,
  bundle_format_version: 1,
  bundle_edits_version: 0,
  width_px: 1512,
  height_px: 982,
  device_pixel_ratio: 2,
  byte_size: 48_000_000,
  sha256: "sha-fixture-heavy",
  edits_version: 0,
  source_app_bundle_id: "com.example.pwrsnapdemo",
  source_app_name: "Demo Studio",
  source_window_title: "Product Walkthrough (5m · 100 cuts)",
  has_alpha: false,
  deleted_at: null,
  video: {
    durationSec: 300,
    containerFormat: "mp4",
    hasSystemAudio: true,
    hasMicrophoneAudio: true,
    requestedSystemAudio: true,
    requestedMicrophone: true,
    defaultRange: { start: 0, end: 300 },
    segments: HEAVY_SPANS,
    previewPath: null,
    previewStatus: "ready"
  }
} as CaptureRecord;

function QueueDriverBridge(): null {
  const queue = useVideoRenderQueue();
  (window as unknown as { __renderQueue?: typeof queue }).__renderQueue = queue;
  return null;
}

function FixtureShell() {
  return (
    <div
      className="app-shell"
      style={{
        display: "grid",
        gridTemplateColumns: "1fr 360px",
        width: "100vw",
        height: "100vh",
        background: "var(--bg-app)",
        color: "var(--text-primary)",
        overflow: "hidden"
      }}
    >
      <VideoRenderQueueProvider>
        <QueueDriverBridge />
        <main
          data-testid="fixture-stage"
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: "12px",
            padding: "32px",
            borderRight: "1px solid var(--border-subtle)"
          }}
        >
          <div
            style={{
              width: "560px",
              height: "340px",
              borderRadius: "10px",
              border: "1px solid var(--border-default)",
              background:
                "linear-gradient(135deg, color-mix(in srgb, var(--accent) 14%, var(--bg-panel)), var(--bg-panel-elevated))",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: "8px"
            }}
          >
            <div style={{ font: "700 18px/1.2 var(--font-sans)" }}>
              Product Walkthrough · 5:00
            </div>
            <div
              style={{
                font: "500 12px/1.4 var(--font-mono)",
                color: "var(--text-secondary)"
              }}
            >
              1512 × 982 · 100 cuts · Contrived Demo Media
            </div>
          </div>
        </main>

        <aside
          data-testid="fixture-rail"
          style={{
            display: "flex",
            flexDirection: "column",
            justifyContent: "flex-end",
            padding: "16px",
            background: "var(--bg-sidebar)"
          }}
        >
          <div className="psl__right-footer" style={{ borderTop: "1px solid var(--border-subtle)", paddingTop: "12px" }}>
            <div className="psl__copy-eyebrow">
              <span>Export · 4:38</span>
              <span className="psl__copy-eyebrow-line" />
            </div>
            <VideoExportPresetsPanel
              captureId={HEAVY_RECORD.id}
              audioTracks={{ microphone: true, systemAudio: true }}
              range={HEAVY_RECORD.video!.defaultRange}
              segments={HEAVY_SPANS}
              record={HEAVY_RECORD}
              shortcutPlatform="darwin"
            />
          </div>
        </aside>

        <div className="app-toast-stack">
          <VideoRenderQueueToast />
        </div>
        <FastTooltipHost />
      </VideoRenderQueueProvider>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<FixtureShell />);
