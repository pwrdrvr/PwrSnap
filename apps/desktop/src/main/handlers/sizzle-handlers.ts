import { prepareSceneAvatar } from "../sizzle/avatar-preparation";
import { registerSizzleTimelineHandlers, dispatchTimelineJob } from "./sizzle-timeline-handlers";
import { BrowserWindow, app, shell } from "electron";
import { join } from "node:path";
import { mkdir, readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import {
  EVENT_CHANNELS,
  err,
  mediaTrimWasClamped,
  normalizeVideoMediaTrim,
  ok,
  resolveSizzleAudioSource,
  resolveVoiceoverSceneDurationSec,
  SIZZLE_SCENE_MEDIA_MAX_SEC,
  sizzleMediaSpans,
  sizzleMediaSpansDurationSec,
  sizzleMediaSpansHaveCuts,
  sizzleProjectHasCapture,
  sizzleUsesCaptureCuts,
  type CaptureRecord,
  type EventPayloads,
  type PwrSnapError,
  type Result,
  type SizzleProject,
  type SizzleRenderProgressEvent,
  type SizzleScene,
  type SizzleSequencePreviewPlan
} from "@pwrsnap/shared";
import { bus, type CommandContext, type CommandDispatchOptions } from "../command-bus";
import { getMainLogger } from "../log";
import {
  completeSizzleCloseRequest,
  isSizzleClosedForUpdate,
  markSizzleCloseRendererReady
} from "../sizzle/sizzle-close-barrier";
import {
  getSizzleStore,
  SizzleProjectNotFoundError,
  SizzleStoreCorruptError
} from "../sizzle/sizzle-store";
import { appendCapturesToScenes, removeCaptureFromScenes } from "../sizzle/scene-edits";
import { cleanupProjectChats, forkProjectChats } from "./sizzle-chat-handlers";
import {
  pruneTtsCache,
  readAudio,
  synthesize,
  ttsCacheDir,
  ttsCacheFilename,
  TtsError
} from "../sizzle/tts";
import {
  buildTranscriptPhraseSuggestions,
  resolveCachedSpeechTiming,
  resolveSpeechTiming
} from "../sizzle/speech-timing";
import {
  planSequencePreviewMedia,
  planSequenceScene,
  planSequenceTimeline,
  SequencePlannerError
} from "../sizzle/sequence-planner";
import {
  assertSizzleRenderPlatform,
  compose,
  ComposeError,
  probeDurationSec,
  type SceneInput
} from "../sizzle/composer";
import {
  AudioExtractError,
  extractVideoAudio,
  synthesizeSilence
} from "../sizzle/audio-extract";
import {
  createSizzleWindow,
  findSizzleWindow,
  positionSizzleWindowForSource
} from "../window";
import {
  getDesktopSecretStore,
  SecretUnavailableError
} from "../settings/desktop-secret-store";
import { resolveCacheFile } from "../render/coordinator";
import { getCacheRoot } from "../persistence/paths";
import { resolveFfmpegPath } from "../recording/ffmpeg-resolver";
import {
  validateSizzleCreate,
  validateSizzleDuplicate,
  validateSizzleIdRequest,
  validateSizzleOpenRequest,
  validateSizzlePreviewRequest,
  validateSizzleToggleScene,
  validateSizzleUpdate
} from "./sizzle-validators";

const log = getMainLogger("pwrsnap:sizzle-handlers");

/** The shared store: see `getDesktopSecretStore`. */
const getSecrets = getDesktopSecretStore;

function broadcastRenderProgress(event: SizzleRenderProgressEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(EVENT_CHANNELS.sizzleRenderProgress, event);
  }
}

/**
 * Broadcast the latest project list to every BrowserWindow. The
 * Library sidebar's "Sizzle Reels" section + the DetailRail Project
 * tab subscribe here so they refresh without polling.
 *
 * SYNCHRONOUS — `webContents.send` is fire-and-forget. The previous
 * `async` wrapper was misleading: it forced every mutation handler
 * to write `await broadcastProjectsChanged(...)` even though no I/O
 * was happening. Callers now pass the already-known project list
 * (returned from `store.create / update / delete / updateScenes`)
 * rather than re-reading from disk on every mutation.
 */
function broadcastProjectsChanged(projects: SizzleProject[]): void {
  const payload: EventPayloads[typeof EVENT_CHANNELS.sizzleProjectsChanged] = {
    projects
  };
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(EVENT_CHANNELS.sizzleProjectsChanged, payload);
    } catch (cause) {
      // Persistence already committed. A closing renderer must not turn a
      // successful create/update/delete into an Err that invites the user
      // to retry (and, for create, duplicate the project).
      log.warn("sizzle projects-changed broadcast failed", {
        message: cause instanceof Error ? cause.message : String(cause)
      });
    }
  }
}

function toError(cause: unknown, fallbackCode: string): PwrSnapError {
  if (cause instanceof TtsError) {
    return { kind: "render", code: cause.code, message: cause.message };
  }
  if (cause instanceof ComposeError) {
    // ComposeError path-neutralizes ffmpeg-provided text at construction.
    // Clamp again at the IPC boundary so that invariant stays explicit here.
    return {
      kind: "render",
      code: cause.code,
      message: cause.message.slice(0, 512),
      cause: cause.details?.slice(0, 1024)
    };
  }
  if (cause instanceof AudioExtractError) {
    return {
      kind: "render",
      code: cause.code,
      message: cause.message,
      cause: cause.details
    };
  }
  if (cause instanceof SceneError) {
    return { kind: "validation", code: "scene_invalid", message: cause.message };
  }
  if (cause instanceof SequencePlannerError) {
    return { kind: "validation", code: cause.code, message: cause.message };
  }
  if (cause instanceof SizzleProjectNotFoundError) {
    return { kind: "validation", code: "not_found", message: cause.message };
  }
  if (cause instanceof SecretUnavailableError) {
    return { kind: "settings", code: "secret_unavailable", message: cause.message };
  }
  if (cause instanceof Error) {
    return { kind: "unknown", code: fallbackCode, message: cause.message, cause };
  }
  return { kind: "unknown", code: fallbackCode, message: String(cause), cause };
}

function toPersistenceError(cause: unknown, fallbackCode: string): PwrSnapError {
  if (cause instanceof SizzleProjectNotFoundError) {
    return { kind: "validation", code: "not_found", message: cause.message };
  }
  if (cause instanceof SizzleStoreCorruptError) {
    return {
      kind: "persistence",
      code: "sizzle_project_file_invalid",
      message: cause.message,
      cause
    };
  }
  return {
    kind: "persistence",
    code: fallbackCode,
    message: cause instanceof Error ? cause.message : String(cause),
    cause
  };
}

function dispatchOptionsForContext(ctx?: CommandContext): CommandDispatchOptions {
  if (ctx?.principal === "mcp") {
    return {
      principal: "mcp",
      ...(ctx.localAgent !== undefined ? { localAgent: ctx.localAgent } : {})
    };
  }
  return { principal: "ipc" };
}

async function loadCapture(
  captureId: string,
  ctx?: CommandContext
): Promise<CaptureRecord | null> {
  const result = await bus.dispatch(
    "library:byId",
    { id: captureId },
    dispatchOptionsForContext(ctx)
  );
  if (!result.ok) return null;
  if (ctx?.principal === "mcp" && result.value?.deleted_at !== null) return null;
  return result.value;
}

function captureIdsForScenes(scenes: readonly SizzleScene[]): string[] {
  return [...new Set(scenes.flatMap((scene) =>
    scene.kind === "sequence" && scene.beats !== undefined
      ? [scene.captureId, ...scene.beats.map((beat) => beat.captureId)]
      : [scene.captureId]
  ))];
}

async function validateExternalLiveCaptures(
  scenes: readonly SizzleScene[],
  ctx: CommandContext
): Promise<Result<void, PwrSnapError>> {
  if (ctx.principal !== "mcp") return ok(undefined);
  for (const captureId of captureIdsForScenes(scenes)) {
    const capture = await loadCapture(captureId, ctx);
    if (capture === null) {
      return err({
        kind: "validation",
        code: "capture_missing",
        message: `Capture ${captureId} was not found or is in Trash`
      });
    }
  }
  return ok(undefined);
}

async function resolveImagePath(
  captureId: string,
  width: number
): Promise<string | null> {
  // resolveCacheFile renders the capture at the requested width via
  // the same pipeline `pwrsnap-cache://` uses. Works for v1 + v2
  // bundles, soft-deleted rows, and legacy captures alike.
  return resolveCacheFile({ captureId, width, format: "png" });
}

/**
 * Per-scene audio policy resolver. Forwards to the canonical impl in
 * `@pwrsnap/shared` so the renderer's editor UI (which gates the
 * preview button + script placeholder) and the main-process render
 * path consult the SAME function. Previously duplicated in both
 * processes — a guaranteed-divergence footgun.
 */
export const resolveAudioSource = resolveSizzleAudioSource;

/**
 * Prepare a single scene's `SceneInput` — runs the per-scene audio
 * work (TTS synth, native-audio extract, or silence synth) plus the
 * image-path resolve for image scenes. Independent per-scene; safe
 * to run many in parallel via `Promise.all`.
 *
 * Extracted from the render handler so the prep loop can fan out
 * across scenes. Sequential prep used to be ~hundreds of ms × scene
 * count; parallel prep is bounded by the longest single scene plus
 * a small dispatch tax.
 */
async function prepareSceneInput(args: {
  scene: SizzleScene;
  capture: CaptureRecord;
  effectiveAudio: "native" | "voiceover" | "muted";
  project: SizzleProject;
  apiKey: string | null;
  sceneIdx: number;
  imageWidth: number;
  imageHeight: number;
  signal?: AbortSignal | undefined;
}): Promise<SceneInput> {
  const { scene, capture, effectiveAudio, project, apiKey, sceneIdx, imageWidth } = args;
  let audioPath: string;
  let durationSec: number;

  if (capture.kind === "video") {
    const trim = normalizeVideoMediaTrim({
      trim: scene.mediaTrim,
      defaultRange: {
        start: capture.video?.defaultRange.start ?? 0,
        end: capture.video?.defaultRange.end ?? capture.video?.durationSec ?? 5
      },
      sourceDurationSec: capture.video?.durationSec ?? 5
    });
    if (mediaTrimWasClamped(scene.mediaTrim, trim)) {
      log.info("sizzle:render clamped media trim to source duration", {
        sceneIdx,
        requestedStartSec: scene.mediaTrim!.startSec,
        requestedEndSec: scene.mediaTrim!.endSec,
        sourceDurationSec: capture.video?.durationSec ?? null,
        startSec: trim.startSec,
        endSec: trim.endSec
      });
    }
    // The scene plays its trim minus any Library cuts inside it (unless
    // it opted out). Everything below sizes the scene from what is KEPT.
    const spans = sizzleMediaSpans({
      trim,
      segments: capture.video?.segments,
      useCaptureCuts: sizzleUsesCaptureCuts(scene),
      maxSec: SIZZLE_SCENE_MEDIA_MAX_SEC
    });
    const cut = sizzleMediaSpansHaveCuts(spans);
    const trimDur = sizzleMediaSpansDurationSec(spans);

    // Scene duration policy for video scenes:
    //   • durationOverrideSec wins if explicitly set.
    //   • Voiceover longer than the trim: extend to fit the voiceover.
    //     Composer holds the last frame via tpad for the remainder
    //     (documentary-style — narration is load-bearing, B-roll holds).
    //   • Native + muted: scene duration matches trim.
    if (effectiveAudio === "voiceover") {
      const tts = await synthesize({
        provider: project.ttsProvider,
        apiKey: apiKey!,
        text: scene.scriptLine.trim(),
        voice: project.voice,
        model: project.ttsModel
      });
      const voiceoverDur = await probeDurationSec(tts.audioPath);
      audioPath = tts.audioPath;
      durationSec = resolveVoiceoverSceneDurationSec({
        durationOverrideSec: scene.durationOverrideSec,
        voiceoverDurationSec: voiceoverDur,
        defaultVisualDurationSec: trimDur
      });
      if (durationSec > trimDur + 0.05) {
        log.info("sizzle:render holding last frame for voiceover", {
          sceneIdx,
          trimDur: trimDur.toFixed(2),
          voiceoverDur: voiceoverDur.toFixed(2),
          sceneDur: durationSec.toFixed(2),
          freezeFrameSec: (durationSec - trimDur).toFixed(2)
        });
      }
    } else if (effectiveAudio === "native") {
      audioPath = await extractVideoAudio({
        videoPath: capture.legacy_src_path!,
        hasSystemAudio: capture.video?.hasSystemAudio ?? false,
        hasMicrophoneAudio: capture.video?.hasMicrophoneAudio ?? false,
        requestedSystemAudio: capture.video?.requestedSystemAudio ?? false,
        requestedMicrophone: capture.video?.requestedMicrophone ?? false,
        startSec: spans[0]!.start,
        durationSec: trimDur,
        ...(cut ? { spans } : {})
      });
      durationSec =
        scene.durationOverrideSec !== null && scene.durationOverrideSec > 0
          ? scene.durationOverrideSec
          : trimDur;
    } else {
      // muted
      durationSec =
        scene.durationOverrideSec !== null && scene.durationOverrideSec > 0
          ? scene.durationOverrideSec
          : trimDur;
      audioPath = await synthesizeSilence(durationSec);
    }

    return {
      kind: "video",
      videoPath: await prepareSceneAvatar(capture, scene.avatar, args.signal, {
        width: args.imageWidth, height: args.imageHeight
      }),
      startSec: spans[0]!.start,
      trimDurationSec: trimDur,
      durationSec,
      audioPath,
      transition: scene.transition,
      ...(cut ? { spans } : {})
    };
  }

  // image scene
  const imagePath = await resolveImagePath(scene.captureId, imageWidth);
  if (imagePath === null) {
    throw new SceneError(`Scene ${sceneIdx}: could not render capture image`);
  }
  if (effectiveAudio === "voiceover") {
    const tts = await synthesize({
      provider: project.ttsProvider,
      apiKey: apiKey!,
      text: scene.scriptLine.trim(),
      voice: project.voice,
      model: project.ttsModel
    });
    const measured = await probeDurationSec(tts.audioPath);
    durationSec = resolveVoiceoverSceneDurationSec({
      durationOverrideSec: scene.durationOverrideSec,
      voiceoverDurationSec: measured,
      defaultVisualDurationSec: 0
    });
    audioPath = tts.audioPath;
  } else {
    // image + muted (or image + native that fell back to muted)
    durationSec =
      scene.durationOverrideSec !== null && scene.durationOverrideSec > 0
        ? scene.durationOverrideSec
        : 3.0;
    audioPath = await synthesizeSilence(durationSec);
  }
  return {
    kind: "image",
    imagePath,
    audioPath,
    durationSec,
    transition: scene.transition
  };
}

export function registerSizzleHandlers(
  runtime: { platform?: NodeJS.Platform } = {}
): void {
  const store = getSizzleStore();
  const renderPlatform = runtime.platform ?? process.platform;
  registerSizzleTimelineHandlers(store, pushProjectsChanged);

  async function readProject(
    id: string,
    fallbackCode: string
  ): Promise<Result<SizzleProject | null, PwrSnapError>> {
    try {
      return ok(await store.get(id));
    } catch (cause) {
      return err(toPersistenceError(cause, fallbackCode));
    }
  }

  bus.register("sizzle:open", async (req, ctx) => {
    const v = validateSizzleOpenRequest(req);
    if (!v.ok) return err(v.error);
    if (v.projectId !== undefined) {
      try {
        const repair = await store.persistDerivedFieldsForProject(v.projectId);
        if (repair?.repaired === true) {
          await pushProjectsChanged();
        }
      } catch (cause) {
        log.warn("sizzle:open cover repair failed", {
          projectId: v.projectId,
          message: cause instanceof Error ? cause.message : String(cause)
        });
      }
    }
    if (isSizzleClosedForUpdate()) {
      return err({ kind: "validation", code: "update_in_progress", message: "PwrSnap is installing an update." });
    }
    const existing = findSizzleWindow();
    const placementSource: NonNullable<Parameters<typeof createSizzleWindow>[1]> = {};
    if (ctx.sourceWindowId !== undefined) {
      placementSource.sourceWindowId = ctx.sourceWindowId;
    }
    if (ctx.sourceBounds !== undefined) {
      placementSource.sourceBounds = ctx.sourceBounds;
    }
    if (existing !== null) {
      // Window already loaded → navigate via a live event (the renderer
      // is subscribed). Mirrors settings:open.
      if (existing.isMinimized()) existing.restore();
      positionSizzleWindowForSource(existing, placementSource);
      existing.show();
      existing.focus();
      if (v.projectId !== undefined) {
        existing.webContents.send(EVENT_CHANNELS.sizzleNav, { projectId: v.projectId });
      }
      return ok(undefined);
    }
    // New window → the target rides the URL hash so the renderer opens to
    // it on mount (no event race against the renderer's subscribe).
    const window = createSizzleWindow(
      v.projectId !== undefined ? `projectId=${encodeURIComponent(v.projectId)}` : undefined,
      placementSource
    );
    window.show();
    window.focus();
    return ok(undefined);
  });

  bus.register("sizzle:list", async () => {
    try {
      const projects = await store.list();
      return ok({ projects });
    } catch (cause) {
      return err(toPersistenceError(cause, "sizzle_list_failed"));
    }
  });

  bus.register("sizzle:closeResponse", async (req, ctx) => {
    if (
      ctx.principal !== "ipc" ||
      ctx.sourceWindowId === undefined ||
      !Number.isSafeInteger(req.requestId) ||
      req.requestId < 1 ||
      (req.action !== "close" && req.action !== "cancel") ||
      !completeSizzleCloseRequest(ctx.sourceWindowId, req.requestId, req.action)
    ) {
      return err({
        kind: "validation",
        code: "sizzle_close_request_invalid",
        message: "The Sizzle close request is no longer active."
      });
    }
    return ok(undefined);
  });

  bus.register("sizzle:closeReady", async (_req, ctx) => {
    if (
      ctx.principal !== "ipc" ||
      ctx.sourceWindowId === undefined ||
      !markSizzleCloseRendererReady(ctx.sourceWindowId)
    ) {
      return err({
        kind: "validation",
        code: "sizzle_close_window_invalid",
        message: "The Sizzle window is no longer active."
      });
    }
    return ok(undefined);
  });

  // Helper: snapshot+broadcast. The store's in-memory cache makes
  // `list()` cheap after a mutation (returns a clone of the just-
  // written blob, no disk I/O). The broadcast itself is synchronous.
  async function pushProjectsChanged(): Promise<void> {
    const all = await store.list();
    broadcastProjectsChanged(all);
  }

  bus.register("sizzle:create", async (req) => {
    const v = validateSizzleCreate(req);
    if (!v.ok) return err(v.error);
    try {
      const project = await store.create(v.name);
      await pushProjectsChanged();
      return ok(project);
    } catch (cause) {
      return err(toPersistenceError(cause, "sizzle_create_failed"));
    }
  });

  bus.register("sizzle:duplicate", async (req) => {
    const v = validateSizzleDuplicate(req);
    if (!v.ok) return err(v.error);
    try {
      const project = await store.duplicate(v.value.id, v.value.name);
      await pushProjectsChanged();
      if (v.value.forkChat) {
        void forkProjectChats(v.value.id, project.id).catch((cause: unknown) => {
          log.warn("sizzle:duplicate chat fork failed", {
            sourceProjectId: v.value.id,
            targetProjectId: project.id,
            message: cause instanceof Error ? cause.message : String(cause)
          });
        });
      }
      return ok(project);
    } catch (cause) {
      return err(toPersistenceError(cause, "sizzle_duplicate_failed"));
    }
  });

  bus.register("sizzle:update", async (req, ctx) => {
    const v = validateSizzleUpdate(req);
    if (!v.ok) return err(v.error);
    if (v.value.patch.scenes !== undefined) {
      const live = await validateExternalLiveCaptures(v.value.patch.scenes, ctx);
      if (!live.ok) return live;
    }
    try {
      const project = await store.update(v.value.id, v.value.patch);
      await pushProjectsChanged();
      return ok(project);
    } catch (cause) {
      return err(toPersistenceError(cause, "sizzle_update_failed"));
    }
  });

  bus.register("sizzle:delete", async (req) => {
    const v = validateSizzleIdRequest(req);
    if (!v.ok) return err(v.error);
    try {
      await store.delete(v.id);
      // Cascade: remove the project's chat thread(s) + their on-disk dirs so
      // deleting a reel leaves no orphan chat state (locked decision #6).
      // Best-effort — a cleanup failure must not block the delete.
      await cleanupProjectChats(v.id).catch((cause: unknown) => {
        log.warn("sizzle:delete chat cleanup failed", {
          projectId: v.id,
          message: cause instanceof Error ? cause.message : String(cause)
        });
      });
      await pushProjectsChanged();
      return ok(undefined);
    } catch (cause) {
      return err(toPersistenceError(cause, "sizzle_delete_failed"));
    }
  });

  bus.register("sizzle:toggleScene", async (req, ctx) => {
    const v = validateSizzleToggleScene(req);
    if (!v.ok) return err(v.error);
    const projectResult = await readProject(v.projectId, "sizzle_toggle_failed");
    if (!projectResult.ok) return projectResult;
    const project = projectResult.value;
    if (project === null) {
      return err({ kind: "validation", code: "not_found", message: "Project not found" });
    }
    let nextScenes: SizzleScene[];
    if (sizzleProjectHasCapture(project.scenes, v.captureId)) {
      // Remove the capture wherever it appears: a simple scene goes
      // away whole; a clip is pulled out of its sequence scene, and a
      // scene left with no clips goes away too.
      nextScenes = removeCaptureFromScenes(project.scenes, v.captureId);
    } else {
      if (ctx?.principal === "mcp") {
        const capture = await loadCapture(v.captureId, ctx);
        if (capture === null) {
          return err({
            kind: "validation",
            code: "capture_missing",
            message: `Capture ${v.captureId} was not found or is in Trash`
          });
        }
      }
      // Add the capture as a clip of the last scene when that scene is
      // a sequence (the default reel shape: one voiceover, N clips), or
      // as a fresh one-clip sequence scene otherwise. Narration stays
      // empty — the user fills it in from the sizzle editor. (The
      // editor's "Add scene" flow does a separate Codex enrichment
      // prefill; for the in-library +/✓ toggle we keep it cheap.)
      nextScenes = appendCapturesToScenes(project.scenes, [v.captureId]);
    }
    try {
      const updated = await store.update(project.id, { scenes: nextScenes });
      await pushProjectsChanged();
      return ok(updated);
    } catch (cause) {
      return err(toError(cause, "sizzle_toggle_failed"));
    }
  });

  bus.register("sizzle:previewSceneAudio", async (req) => {
    const v = validateSizzlePreviewRequest(req);
    if (!v.ok) return err(v.error);
    const projectResult = await readProject(v.projectId, "sizzle_preview_failed");
    if (!projectResult.ok) return projectResult;
    const project = projectResult.value;
    if (project === null) {
      return err({ kind: "validation", code: "not_found", message: "Project not found" });
    }
    const scene = project.scenes.find((s) => s.id === v.sceneId);
    if (scene === undefined) {
      return err({ kind: "validation", code: "not_found", message: "Scene not found" });
    }
    const capture = await loadCapture(scene.captureId);
    if (capture === null) {
      return err({
        kind: "validation",
        code: "capture_missing",
        message: "The capture for this scene was deleted"
      });
    }
    const effectiveAudio = resolveAudioSource(
      scene.audioSource,
      capture.kind,
      scene.scriptLine
    );
    log.info("sizzle:previewSceneAudio", {
      projectId: project.id,
      sceneId: scene.id,
      captureKind: capture.kind,
      effectiveAudio,
      voice: project.voice,
      model: project.ttsModel,
      scriptLen: scene.scriptLine.length
    });

    try {
      if (effectiveAudio === "voiceover") {
        const text = scene.scriptLine.trim();
        if (text.length === 0) {
          return err({
            kind: "validation",
            code: "empty_script",
            message: "Write a script line first, then preview"
          });
        }
        let apiKey: string | null;
        try {
          apiKey = await getSecrets().getValue("openaiApiKey");
        } catch (cause) {
          return err(toError(cause, "secret_read_failed"));
        }
        if (apiKey === null || apiKey.length === 0) {
          return err({
            kind: "validation",
            code: "no_api_key",
            message: "Set your OpenAI API key in Settings → AI Providers"
          });
        }
        const tts = await synthesize({
          provider: project.ttsProvider,
          apiKey,
          text,
          voice: project.voice,
          model: project.ttsModel
        });
        const durationSec = await probeDurationSec(tts.audioPath);
        const bytes = await readFile(tts.audioPath);
        return ok({
          audioBase64: bytes.toString("base64"),
          mimeType: "audio/mpeg" as const,
          durationSec
        });
      }
      if (effectiveAudio === "native") {
        // Preview the video's native audio for the trim range.
        const video = capture.kind === "video" ? capture.video : null;
        if (video === null || video === undefined) {
          return err({
            kind: "validation",
            code: "no_native_audio",
            message: "This scene's capture has no audio to preview"
          });
        }
        if (capture.legacy_src_path === null) {
          return err({
            kind: "validation",
            code: "no_video_path",
            message: "Video file path is not yet available for this capture"
          });
        }
        const trim = scene.mediaTrim ?? {
          startSec: video.defaultRange.start,
          endSec: video.defaultRange.end
        };
        // Same spans the render plays, so the preview hears the cut.
        const spans = sizzleMediaSpans({
          trim,
          segments: video.segments,
          useCaptureCuts: sizzleUsesCaptureCuts(scene),
          maxSec: SIZZLE_SCENE_MEDIA_MAX_SEC
        });
        const audioPath = await extractVideoAudio({
          videoPath: capture.legacy_src_path,
          hasSystemAudio: video.hasSystemAudio,
          hasMicrophoneAudio: video.hasMicrophoneAudio,
          requestedSystemAudio: video.requestedSystemAudio,
          requestedMicrophone: video.requestedMicrophone,
          startSec: spans[0]!.start,
          durationSec: sizzleMediaSpansDurationSec(spans),
          ...(sizzleMediaSpansHaveCuts(spans) ? { spans } : {})
        });
        const durationSec = await probeDurationSec(audioPath);
        const bytes = await readFile(audioPath);
        return ok({
          audioBase64: bytes.toString("base64"),
          mimeType: "audio/mp4" as const,
          durationSec
        });
      }
      // muted
      return err({
        kind: "validation",
        code: "muted_scene",
        message: "This scene is muted — nothing to preview"
      });
    } catch (cause) {
      return err(toError(cause, "preview_failed"));
    }
  });

  bus.register("sizzle:previewSequenceScenePlan", async (req) => {
    const v = validateSizzlePreviewRequest(req);
    if (!v.ok) return err(v.error);
    const projectResult = await readProject(
      v.projectId,
      "sizzle_sequence_preview_failed"
    );
    if (!projectResult.ok) return projectResult;
    const project = projectResult.value;
    if (project === null) {
      return err({ kind: "validation", code: "not_found", message: "Project not found" });
    }
    const scene = project.scenes.find((s) => s.id === v.sceneId);
    if (scene === undefined) {
      return err({ kind: "validation", code: "not_found", message: "Scene not found" });
    }
    if (scene.kind !== "sequence") {
      return err({
        kind: "validation",
        code: "not_sequence",
        message: "Scene is not a sequence scene"
      });
    }
    const text = scene.scriptLine.trim();
    if (text.length === 0) {
      return err({
        kind: "validation",
        code: "empty_script",
        message: "Write narration first, then preview the sequence timeline"
      });
    }

    let apiKey: string | null;
    try {
      apiKey = await getSecrets().getValue("openaiApiKey");
    } catch (cause) {
      return err(toError(cause, "secret_read_failed"));
    }
    if (apiKey === null || apiKey.length === 0) {
      return err({
        kind: "validation",
        code: "no_api_key",
        message: "Set your OpenAI API key in Settings → AI Providers"
      });
    }

    try {
      const tts = await synthesize({
        provider: project.ttsProvider,
        apiKey,
        text,
        voice: project.voice,
        model: project.ttsModel
      });
      const durationSec = await probeDurationSec(tts.audioPath);
      const speechTiming = await resolveSpeechTiming({
        provider: project.ttsProvider,
        model: project.ttsModel,
        voice: project.voice,
        text,
        audioPath: tts.audioPath,
        durationSec,
        apiKey
      });
      const timeline = planSequenceTimeline(scene, speechTiming);
      const beatCaptureIds = [
        ...new Set((scene.beats ?? []).map((beat) => beat.captureId))
      ];
      const loadedCaptures = await Promise.all(
        beatCaptureIds.map(async (captureId) => [captureId, await loadCapture(captureId)] as const)
      );
      const capturesById = new Map<string, CaptureRecord>();
      for (const [captureId, capture] of loadedCaptures) {
        if (capture !== null) capturesById.set(captureId, capture);
      }
      const mediaPlan = planSequencePreviewMedia({
        scene,
        capturesById,
        timeline
      });
      const bytes = await readFile(tts.audioPath);
      const warnings: SizzleSequencePreviewPlan["warnings"] = [
        ...speechTiming.warnings.map((warning) => ({
          code: warning.code,
          message: warning.message
        })),
        ...timeline.diagnostics.map((diagnostic) => ({
          beatId: diagnostic.beatId,
          code: diagnostic.code,
          message: diagnostic.message
        })),
        ...mediaPlan.diagnostics.map((diagnostic) => ({
          beatId: diagnostic.beatId,
          code: diagnostic.code,
          message: diagnostic.message
        }))
      ];
      return ok({
        audioBase64: bytes.toString("base64"),
        mimeType: "audio/mpeg" as const,
        durationSec: timeline.durationSec,
        timingQuality: speechTiming.quality,
        warnings,
        transcriptPhrases: buildTranscriptPhraseSuggestions(speechTiming),
        words: speechTiming.words,
        beats: mediaPlan.beatPlans
      });
    } catch (cause) {
      return err(toError(cause, "sizzle_sequence_preview_failed"));
    }
  });

  bus.register("sizzle:loadSequenceSceneAudio", async (req) => {
    const v = validateSizzlePreviewRequest(req);
    if (!v.ok) return err(v.error);
    const projectResult = await readProject(
      v.projectId,
      "sizzle_load_sequence_audio_failed"
    );
    if (!projectResult.ok) return projectResult;
    const project = projectResult.value;
    if (project === null) {
      return err({ kind: "validation", code: "not_found", message: "Project not found" });
    }
    const scene = project.scenes.find((s) => s.id === v.sceneId);
    if (scene === undefined) {
      return err({ kind: "validation", code: "not_found", message: "Scene not found" });
    }
    // Legacy one-capture scenes are served too. Their narration is cached
    // under the SAME (provider, model, voice, text) tuple the render path
    // synthesizes with, so a scene that has ever been rendered already has a
    // file here — refusing it was the only reason the reel player had no
    // sound on a pre-sequence reel. Still strictly cache-only.
    //
    // A scene that explicitly renders its OWN audio (or none) is skipped, so
    // the editor can never sound narration the export will not use. `auto`
    // falls through: it resolves to native only over a video, and in that
    // case the render never synthesized anything, so the cache simply misses.
    if (
      scene.kind !== "sequence" &&
      (scene.audioSource === "native" || scene.audioSource === "muted")
    ) {
      return ok({ cached: false as const });
    }
    const text = scene.scriptLine.trim();
    if (text.length === 0) {
      return ok({ cached: false as const });
    }
    // Cache-only: this runs proactively on reel open, so it must NEVER
    // synthesize, resolve speech timing, or hit any API — it only reads
    // the content-addressed TTS file if a prior preview/render already
    // produced it. Same hash tuple as synthesize() so the filenames
    // agree. A missing file (or any read error) is a normal "not yet
    // generated" miss, not a failure.
    const audioPath = join(
      ttsCacheDir(),
      ttsCacheFilename({
        provider: project.ttsProvider,
        model: project.ttsModel,
        voice: project.voice,
        text
      })
    );
    try {
      const bytes = await readAudio(audioPath);
      const speechTiming = await resolveCachedSpeechTiming({
        provider: project.ttsProvider,
        model: project.ttsModel,
        voice: project.voice,
        text,
        audioPath
      });
      return ok({
        cached: true as const,
        audioBase64: bytes.toString("base64"),
        mimeType: "audio/mpeg" as const,
        // `transcriptPhrases` is the legacy picker feed: sliding 5-word
        // windows capped at 300, so a >300-word script has unanchorable
        // words past the cap there. The timeline's ribbon reads `words`
        // instead, which is the full list.
        transcriptPhrases:
          speechTiming === null ? [] : buildTranscriptPhraseSuggestions(speechTiming),
        // Already computed above — hand it back so the composer can label
        // the Render button exactly on open. Still cache-only: no
        // synthesis, no API, no probe. `words` rides along for the
        // timeline's word ribbon; null together with `durationSec`
        // (no timing sidecar = the renderer's estimated state).
        durationSec: speechTiming?.durationSec ?? null,
        words: speechTiming?.words ?? null
      });
    } catch {
      return ok({ cached: false as const });
    }
  });

  bus.register("sizzle:revealOutput", async (req) => {
    const v = validateSizzleIdRequest(req);
    if (!v.ok) return err(v.error);
    let project: SizzleProject | null;
    try {
      project = await store.get(v.id);
    } catch (cause) {
      return err(toPersistenceError(cause, "sizzle_reveal_failed"));
    }
    if (project === null || project.outputPath === null) {
      return err({
        kind: "validation",
        code: "no_output",
        message: "Project has no rendered output yet"
      });
    }
    try {
      const output = await stat(project.outputPath);
      if (!output.isFile()) {
        return err({
          kind: "persistence",
          code: "output_missing",
          message: "The rendered output is missing. Render the reel again, then reveal it."
        });
      }
      shell.showItemInFolder(project.outputPath);
      return ok(undefined);
    } catch (cause) {
      if (
        typeof cause === "object" &&
        cause !== null &&
        "code" in cause &&
        (cause as { code?: unknown }).code === "ENOENT"
      ) {
        return err({
          kind: "persistence",
          code: "output_missing",
          message: "The rendered output is missing. Render the reel again, then reveal it."
        });
      }
      return err(toPersistenceError(cause, "sizzle_reveal_failed"));
    }
  });

  bus.register("sizzle:render", async (req, ctx): Promise<Result<{
    outputPath: string;
    durationSec: number;
    renderId: string;
    widthPx: number;
    heightPx: number;
  }, PwrSnapError>> => {
    const v = validateSizzleIdRequest(req);
    if (!v.ok) return err(v.error);
    const projectResult = await readProject(v.id, "sizzle_render_failed");
    if (!projectResult.ok) return projectResult;
    const project = projectResult.value;
    if (project === null) {
      return err({ kind: "validation", code: "not_found", message: `Project ${v.id} not found` });
    }
    if (project.timeline !== undefined) {
      if (req.mode !== undefined && req.mode !== "preview" && req.mode !== "full") return err({ kind: "validation", code: "invalid_render_mode", message: "render mode must be preview or full" });
      const mode = req.mode ?? "full";
      broadcastRenderProgress({ projectId: project.id, phase: "compose", message: "Rendering timeline", ratio: 0.1 });
      const rendered = await dispatchTimelineJob(project, mode, ctx);
      if (!rendered.ok) {
        broadcastRenderProgress({ projectId: project.id, phase: "failed", message: rendered.error.message, ratio: 0, error: { code: rendered.error.code, message: rendered.error.message } });
        return rendered;
      }
      if (mode === "full") {
        await store.update(project.id, { outputPath: rendered.value.outputPath, lastRenderedAt: new Date().toISOString() });
        await pushProjectsChanged();
      }
      broadcastRenderProgress({ projectId: project.id, phase: "done", message: `Rendered ${rendered.value.renderedScenes} scenes; reused ${rendered.value.cachedScenes}`, ratio: 1 });
      return ok(rendered.value);
    }
    if (project.scenes.length === 0) {
      return err({
        kind: "validation",
        code: "no_scenes",
        message: "Add at least one scene before rendering"
      });
    }

    if (req.mode !== undefined && req.mode !== "preview" && req.mode !== "full") {
      return err({
        kind: "validation",
        code: "invalid_render_mode",
        message: "render mode must be preview or full"
      });
    }
    try {
      // Fail before capture loading, TTS, or audio extraction. Linux has no
      // packaged/vetted H.264 artifact, so paying for scene preparation first
      // would only delay the same deterministic refusal from compose().
      assertSizzleRenderPlatform(renderPlatform);
    } catch (cause) {
      const e = toError(cause, "unsupported_platform");
      broadcastRenderProgress({
        projectId: project.id,
        phase: "failed",
        message: e.message,
        ratio: 0,
        error: { code: e.code, message: e.message }
      });
      return err(e);
    }
    const renderMode = req.mode ?? "full";
    const dims =
      renderMode === "preview"
        ? { w: 640, h: 360 }
        : project.resolution === "720p"
          ? { w: 1280, h: 720 }
          : { w: 1920, h: 1080 };

    broadcastRenderProgress({ projectId: project.id, phase: "tts", message: "Resolving scenes", ratio: 0 });

    // Pre-load every scene's capture so we can validate audio policy
    // for the whole project before kicking off any TTS or extraction
    // work. Avoids spending OpenAI tokens / disk extraction on a
    // project that's about to fail with "scene 5 has no script".
    //
    // Parallel fetch — `loadCapture` is a bus dispatch and the per-id
    // round-trips are independent. For a 50-scene reel this turns a
    // 50× sequential await into one fan-out, cutting the pre-load
    // phase from ~hundreds of ms to single digits. The synchronous
    // validation walk that follows still emits errors in scene order
    // (first failing scene wins, matching the prior loop's behavior).
    const captureIds = [
      ...new Set(
        project.scenes.flatMap((scene) =>
          scene.kind === "sequence" && scene.beats !== undefined
            ? scene.beats.map((beat) => beat.captureId)
            : [scene.captureId]
        )
      )
    ];
    const loadedCaptures = await Promise.all(
      captureIds.map(async (captureId) => [captureId, await loadCapture(captureId, ctx)] as const)
    );
    const captureMap = new Map<string, CaptureRecord>();
    for (const [captureId, capture] of loadedCaptures) {
      if (capture !== null) captureMap.set(captureId, capture);
    }
    const captures: Array<{ scene: SizzleScene; capture: CaptureRecord; effectiveAudio: "native" | "voiceover" | "muted" }> = [];
    for (let i = 0; i < project.scenes.length; i++) {
      const scene = project.scenes[i]!;
      const capture = captureMap.get(scene.captureId) ?? null;
      if (scene.kind === "sequence") {
        if (scene.scriptLine.trim().length === 0) {
          const message = `Scene ${i + 1}: sequence scenes require non-empty narration`;
          broadcastRenderProgress({
            projectId: project.id,
            phase: "failed",
            message,
            ratio: 0,
            error: { code: "empty_script", message }
          });
          return err({ kind: "validation", code: "empty_script", message });
        }
        for (const beat of scene.beats ?? []) {
          if (!captureMap.has(beat.captureId)) {
            const message = `Scene ${i + 1}, beat ${beat.id}: capture ${beat.captureId} not found (it may have been deleted)`;
            broadcastRenderProgress({
              projectId: project.id,
              phase: "failed",
              message,
              ratio: 0,
              error: { code: "capture_missing", message }
            });
            return err({ kind: "validation", code: "capture_missing", message });
          }
        }
        const firstBeatCapture = scene.beats?.[0] !== undefined ? captureMap.get(scene.beats[0].captureId) : capture;
        if (firstBeatCapture === undefined || firstBeatCapture === null) {
          const message = `Scene ${i + 1}: sequence scene has no loadable beats`;
          broadcastRenderProgress({
            projectId: project.id,
            phase: "failed",
            message,
            ratio: 0,
            error: { code: "capture_missing", message }
          });
          return err({ kind: "validation", code: "capture_missing", message });
        }
        captures.push({ scene, capture: firstBeatCapture, effectiveAudio: "voiceover" });
        continue;
      }
      if (capture === null) {
        const message = `Scene ${i + 1}: capture ${scene.captureId} not found (it may have been deleted)`;
        broadcastRenderProgress({
          projectId: project.id,
          phase: "failed",
          message,
          ratio: 0,
          error: { code: "capture_missing", message }
        });
        return err({ kind: "validation", code: "capture_missing", message });
      }
      const effectiveAudio = resolveAudioSource(
        scene.audioSource,
        capture.kind,
        scene.scriptLine
      );
      if (effectiveAudio === "voiceover" && scene.scriptLine.trim().length === 0) {
        const message = `Scene ${i + 1}: voiceover audio source requires a non-empty script line`;
        broadcastRenderProgress({
          projectId: project.id,
          phase: "failed",
          message,
          ratio: 0,
          error: { code: "empty_script", message }
        });
        return err({ kind: "validation", code: "empty_script", message });
      }
      if (effectiveAudio === "native" && (capture.kind !== "video" || capture.legacy_src_path === null)) {
        const message = `Scene ${i + 1}: native audio requires a video capture with a source file`;
        broadcastRenderProgress({
          projectId: project.id,
          phase: "failed",
          message,
          ratio: 0,
          error: { code: "no_native_audio", message }
        });
        return err({ kind: "validation", code: "no_native_audio", message });
      }
      captures.push({ scene, capture, effectiveAudio });
    }

    // Resolve OpenAI key once for the project (if any scene uses
    // voiceover). The early-out matches the validation strictness
    // above.
    const anyVoiceover = captures.some((c) => c.effectiveAudio === "voiceover");
    let apiKey: string | null = null;
    if (anyVoiceover) {
      try {
        apiKey = await getSecrets().getValue("openaiApiKey");
      } catch (cause) {
        const e = toError(cause, "secret_read_failed");
        broadcastRenderProgress({ projectId: project.id, phase: "failed", message: e.message, ratio: 0, error: { code: e.code, message: e.message } });
        return err(e);
      }
      if (apiKey === null || apiKey.length === 0) {
        const message = "Set your OpenAI API key in Settings → AI Providers";
        broadcastRenderProgress({ projectId: project.id, phase: "failed", message, ratio: 0, error: { code: "no_api_key", message } });
        return err({ kind: "validation", code: "no_api_key", message });
      }
    }

    log.info("sizzle:render starting", {
      projectId: project.id,
      voice: project.voice,
      model: project.ttsModel,
      ffmpegPath: resolveFfmpegPath(),
      scenes: captures.map((c, i) => ({
        idx: i + 1,
        kind: c.capture.kind,
        effectiveAudio: c.effectiveAudio,
        transition: c.scene.transition
      }))
    });

    // Per-scene preparation runs in parallel — each scene's work
    // (TTS synth or audio extraction or silence synth, plus the
    // image-path resolve for image scenes) is independent: different
    // cache files, different network requests, no shared mutable
    // state. For a 50-scene reel this turns ~50 serial awaits into
    // one fan-out. TTS calls hit OpenAI's content-addressed cache so
    // duplicate-text scenes coalesce on the renderer side, and the
    // network rate-limit is well above what one render can produce.
    //
    // Progress broadcasts fire as each scene resolves, in completion
    // order — not scene order. That's fine for the progress bar
    // (which reads ratio, not scene-index). The final sceneInputs
    // array is rebuilt in scene order before the composer runs.
    const sceneInputGroups: SceneInput[][] = new Array(captures.length);
    let prepared = 0;
    try {
      await Promise.all(
        captures.map(async ({ scene, capture, effectiveAudio }, i) => {
          if (scene.kind === "sequence") {
            const tts = await synthesize({
              provider: project.ttsProvider,
              apiKey: apiKey!,
              text: scene.scriptLine.trim(),
              voice: project.voice,
              model: project.ttsModel
            });
            const durationSec = await probeDurationSec(tts.audioPath);
            const speechTiming = await resolveSpeechTiming({
              provider: project.ttsProvider,
              model: project.ttsModel,
              voice: project.voice,
              text: scene.scriptLine.trim(),
              audioPath: tts.audioPath,
              durationSec,
              apiKey
            });
            const imagePathByCaptureId = new Map<string, string>();
            await Promise.all(
              (scene.beats ?? []).map(async (beat) => {
                const beatCapture = captureMap.get(beat.captureId);
                if (beatCapture?.kind !== "image") return;
                const imagePath = await resolveImagePath(beat.captureId, dims.w);
                if (imagePath === null) {
                  throw new SceneError(`Scene ${i + 1}, beat ${beat.id}: could not render capture image`);
                }
                imagePathByCaptureId.set(beat.captureId, imagePath);
              })
            );
            const presenterCaptures = new Map(captureMap);
            for (const beat of scene.beats ?? []) {
              const source = captureMap.get(beat.captureId);
              if (source?.video?.camera) {
                presenterCaptures.set(source.id, {
                  ...source,
                  legacy_src_path: await prepareSceneAvatar(source, scene.avatar, ctx.signal, {
                    width: dims.w, height: dims.h
                  })
                });
              }
            }
            sceneInputGroups[i] = planSequenceScene({
              scene,
              capturesById: presenterCaptures,
              imagePathByCaptureId,
              narrationAudioPath: tts.audioPath,
              speechTiming
            }).sceneInputs;
          } else {
            const sceneInput = await prepareSceneInput({
              scene,
              capture,
              effectiveAudio,
              project,
              apiKey,
              sceneIdx: i + 1,
              imageWidth: dims.w,
              imageHeight: dims.h,
              signal: ctx.signal
            });
            sceneInputGroups[i] = [sceneInput];
          }
          prepared += 1;
          broadcastRenderProgress({
            projectId: project.id,
            phase: "tts",
            message: `Prepared scene ${prepared}/${captures.length}`,
            ratio: (prepared / captures.length) * 0.5
          });
        })
      );
    } catch (cause) {
      const e = toError(cause, "scene_prep_failed");
      broadcastRenderProgress({ projectId: project.id, phase: "failed", message: e.message, ratio: 0, error: { code: e.code, message: e.message } });
      return err(e);
    }
    const sceneInputs = sceneInputGroups.flat();

    broadcastRenderProgress({ projectId: project.id, phase: "compose", message: "Composing video", ratio: 0.5 });

    const renderId = createHash("sha256")
      .update(JSON.stringify({
        projectId: project.id,
        modifiedAt: project.modifiedAt,
        renderMode,
        width: dims.w,
        height: dims.h
      }))
      .digest("hex")
      .slice(0, 24);
    const outDir =
      renderMode === "preview"
        ? join(getCacheRoot(), "sizzle-previews", project.id)
        : join(app.getPath("videos"), "PwrSnap");
    await mkdir(outDir, { recursive: true });
    const outputPath =
      renderMode === "preview"
        ? join(outDir, `${renderId}.mp4`)
        : join(outDir, `${sanitizeProjectFilename(project.name)}-${project.id}.mp4`);

    try {
      await compose({
        scenes: sceneInputs,
        outputPath,
        width: dims.w,
        height: dims.h,
        fps: 30,
        // Pass the owning process's runtime platform explicitly so the
        // composer selects the matching packaged PwrSnapFFmpeg encoder. On
        // Windows this is the combined process; split macOS uses the Library
        // child, which still reports the same host platform.
        platform: renderPlatform,
        signal: ctx.signal,
        onProgress: (ratio) => {
          broadcastRenderProgress({
            projectId: project.id,
            phase: "encode",
            message: "Encoding",
            ratio: 0.5 + ratio * 0.5
          });
        }
      });
    } catch (cause) {
      const e = toError(cause, "compose_failed");
      broadcastRenderProgress({ projectId: project.id, phase: "failed", message: e.message, ratio: 0, error: { code: e.code, message: e.message } });
      return err(e);
    }

    const totalSec = sceneInputs.reduce((acc, s) => acc + (s.audioDurationSec ?? s.durationSec), 0);
    if (renderMode === "full") {
      await store.update(project.id, {
        outputPath,
        lastRenderedAt: new Date().toISOString()
      });
      await pushProjectsChanged();
    }
    log.info("sizzle:render done", {
      id: project.id,
      renderMode,
      totalSec,
      outputPath
    });
    broadcastRenderProgress({ projectId: project.id, phase: "done", message: "Render complete", ratio: 1 });
    void store.list().then((projects) => pruneTtsCache(projects)).catch((cause) => {
      log.warn("tts cache sweep failed", {
        message: cause instanceof Error ? cause.message : String(cause)
      });
    });
    return ok({
      outputPath,
      durationSec: totalSec,
      renderId,
      widthPx: dims.w,
      heightPx: dims.h
    });
  });
}

class SceneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SceneError";
  }
}

/**
 * Sanitize a user-supplied project name for use as the leading
 * component of the output filename. See sizzle-handlers.test.ts for
 * the full behavior contract.
 */
export function sanitizeProjectFilename(name: string): string {
  const stripped = name
    .replace(/[^\w.\- ]+/g, "_")
    .replace(/^\.+/, "_")
    .replace(/_+/g, "_")
    .trim()
    .slice(0, 60);
  return stripped.length > 0 ? stripped : "sizzle";
}
