// Barrel export for @pwrsnap/shared. Subpath exports are also available
// (`@pwrsnap/shared/protocol`, `/overlay`, `/result`, `/ipc`) — prefer
// the subpaths in main / preload / renderer code so refactor scopes stay
// tight.

export * from "./protocol";
export * from "./hot-cpu-capture-rules";
export * from "./editor-tool-defaults";
export * from "./chat-schemas";
export * from "./annotation-scale";
export * from "./overlay-schemas";
export * from "./ai-enrichment-schemas";
export * from "./result";
export * from "./ipc";
export * from "./arrow";
export * from "./shape-stroke-dash";
export * from "./freehand-stroke";
export * from "./appearance-arg";
export * from "./bundle-manifest-schema-v2";
export * from "./crop-viewport";
export * from "./base-raster";
export * from "./clipboard-layer-fragment";
export * from "./clipboard-placement";
export * from "./clipboard-copy-verbs";
export * from "./text-glyph-size";
export * from "./outline-auto";
export * from "./text-html-style";
export * from "./sizzle-video-fit";
export * from "./sizzle-media-trim";
export * from "./sizzle-reel-duration";
export * from "./sizzle-phrase-match";
export * from "./sizzle-sequence-timeline";
export * from "./sizzle-timeline";
export * from "./sizzle-timeline-svg";
export * from "./sizzle-launch-template";
export * from "./sizzle-narration-alignment";
export * from "./export-ladder";
export * from "./local-agent-policy";
export * from "./desktop-platform";
export * from "./shortcut-semantics";
export * from "./hotkey-alternatives";
export * from "./capture-invocation";
export * from "./recording-audio-tracks";
export * from "./release-notes";
export * from "./video-segments";
export * from "./video-fillers";
export * from "./video-export-effort";
export * from "./capture-duplicate";
export * from "./video-activity";
export * from "./float-over-sizing";
export * from "./popover-sizing";
export * from "./contact-sheet";
export * from "./ai-enrichment-rate-limit";

export * from "./custom-models";
export * from "./apple-fm";
export * from "./enrichment-backend";
export * from "./codex-model-policy";

export * from "./camera";
export * from "./recording-devices";
export * from "./presenter";
export * from "./presenter-spans";
