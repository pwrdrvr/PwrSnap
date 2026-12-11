// On-device speech-to-text filler cut suggestions for Library video editing.
//
// Architecture:
//   • macOS 26+: extracts the recording's spoken audio track (microphone
//     preferred over mixed system audio) into a bounded mono 16 kHz WAV and
//     runs the bundled signed `PwrSnapSpeechTranscriber` helper:
//       1) Apple `SpeechAnalyzer` / `SpeechTranscriber` produces word-level
//          timestamps 100% on-device (~35x real time, zero network, zero API key).
//       2) Deterministic candidate extraction (`@pwrsnap/shared`) flags
//          high-confidence hesitations ("um", "uh", "ah", "er") and immediate
//          word stutters, plus contextual candidates ("like", "you know",
//          "basically", short abandoned restarts).
//       3) When Apple Intelligence (`SystemLanguageModel.default`) is ready,
//          the helper verifies contextual candidates using a fresh, tool-less
//          BEFORE/AFTER grammar & meaning preservation check. When Apple FM
//          is unavailable, lexical hesitations & stutters still surface cleanly.
//   • Non-macOS / macOS <26 / missing Apple speech assets: NEVER uploads audio
//     automatically. Reports `status: "unavailable"` (with
//     `unavailableReason: "cloud_opt_in_available"` when an OpenAI API key is
//     stored). Only when the operator explicitly opts in
//     (`allowCloudTranscription: true`) does main decrypt `openaiApiKey` and
//     run OpenAI Whisper word-level transcription.
//   • Caching: derived JSON lives under `<cacheRoot>/video/<captureId>/` and
//     publishes through `runGatedCacheWrite` + atomic rename so Clear / Trim /
//     purge abort and drain in-flight jobs cleanly.

import { app } from "electron";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, constants, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  CaptureRecord,
  ContextualFillerVerdict,
  VideoCaptureMetadata,
  VideoFillerAnalysisResult,
  VideoFillerClassifierBackend,
  VideoFillerTranscriptBackend,
  VideoFillerUnavailableReason,
  VideoSpeechWord
} from "@pwrsnap/shared";
import {
  extractFillerCandidates,
  mergeFillerSuggestions,
  normalizeSpeechWords,
  selectedRecordingAudioStreams
} from "@pwrsnap/shared";
import { appleFmEnv, stripAnsi } from "../ai/apple-fm/fm-cli";
import { readMacosVersion } from "../ai/apple-fm/native";
import { agentScratchJail } from "../ai/enrichment-sandbox";
import { getMainLogger } from "../log";
import { runGatedCacheWrite } from "../persistence/derived-cache-gate";
import { getDesktopSecretStore } from "../settings/desktop-secret-store";
import {
  AUDIO_PIPELINE_VERSION,
  buildRecordingAudioArgs,
  probeAudioStreamCount,
  runAudioFfmpeg
} from "./recording-audio";
import { videoAssetDir } from "./video-frames";

const log = getMainLogger("pwrsnap:video-fillers");

export const VIDEO_FILLERS_CACHE_VERSION = 1;
export const VIDEO_FILLERS_MAX_DURATION_SEC = 1800; // 30 minutes
const SPEECH_HELPER_PACKAGED = "PwrSnapSpeechTranscriber";
const SPEECH_HELPER_DEV = "speech-transcriber";
const SPEECH_HELPER_MAX_OUTPUT_BYTES = 4 * 1024 * 1024; // 4 MiB
const SPEECH_STATUS_TIMEOUT_MS = 10_000;
const SPEECH_TRANSCRIBE_TIMEOUT_MS = 180_000;
const SPEECH_CLASSIFY_TIMEOUT_MS = 45_000;
const SPEECH_CLASSIFY_BATCH_SIZE = 12;
const OPENAI_WHISPER_MAX_BYTES = 24 * 1024 * 1024;

export type SpeechHelperCommand = "status" | "transcribe" | "classify";

export type SpeechHelperRunResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

export type SpeechHelperRunner = (
  args: readonly [SpeechHelperCommand],
  options: { stdin?: string; signal?: AbortSignal; timeoutMs: number; cwd?: string }
) => Promise<SpeechHelperRunResult>;

export type SpeechHelperStatus = {
  speech: "ready" | "assets-missing" | "needs-macos-26";
  fm: string;
  locales: string[];
};

export type RawWordEntry = {
  word: string;
  startSec: number;
  endSec: number;
  confidence?: number | undefined;
};

export type VideoFillersDeps = {
  platform?: NodeJS.Platform;
  macosVersion?: string | null;
  resolveHelper?: () => Promise<SpeechHelperRunner | null>;
  extractWav?: (args: {
    sourcePath: string;
    streams: readonly number[];
    destPath: string;
    signal: AbortSignal;
  }) => Promise<void>;
  extractM4a?: (args: {
    sourcePath: string;
    streams: readonly number[];
    destPath: string;
    signal: AbortSignal;
  }) => Promise<void>;
  probeStreams?: (sourcePath: string, signal: AbortSignal) => Promise<number>;
  transcribeOpenAi?: (args: {
    apiKey: string;
    audioPath: string;
    signal: AbortSignal;
  }) => Promise<RawWordEntry[]>;
  hasOpenAiApiKey?: () => Promise<boolean>;
  getOpenAiApiKey?: () => Promise<string | null>;
  assetDirFor?: (captureId: string) => string;
  scratchDir?: () => Promise<string>;
};

export function assertSpeechTranscriberArgs(args: readonly string[]): void {
  if (args.length !== 1 || !["status", "transcribe", "classify"].includes(args[0] ?? "")) {
    throw new Error("Invalid speech transcriber command");
  }
}

export function needsMacos26(version: string | null): boolean {
  return version !== null && Number.parseInt(version, 10) < 26;
}

export function createSpeechHelperRunner(
  binary: string,
  macosVersion = readMacosVersion()
): SpeechHelperRunner {
  return (args, options) => {
    assertSpeechTranscriberArgs(args);
    return new Promise<SpeechHelperRunResult>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new DOMException("speech helper cancelled", "AbortError"));
        return;
      }
      if (needsMacos26(macosVersion)) {
        if (args[0] === "status") {
          resolve({
            code: 0,
            signal: null,
            stdout: JSON.stringify({ speech: "needs-macos-26", fm: "needs-macos-26", locales: [] }),
            stderr: ""
          });
          return;
        }
        resolve({ code: 1, signal: null, stdout: "", stderr: "needs-macos-26\n" });
        return;
      }

      const child = spawn(binary, [...args], {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        env: appleFmEnv(),
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      });
      const out: Buffer[] = [];
      const errOut: Buffer[] = [];
      let bytes = 0;
      let failure: Error | null = null;
      let settled = false;
      let exited = false;

      const finish = (action: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        action();
      };
      const rejectStopped = (reason: Error): void => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(() => reject(reason));
      };
      const stop = (reason: Error): void => {
        if (failure === null) failure = reason;
        if (exited) {
          rejectStopped(failure);
          return;
        }
        child.kill("SIGKILL");
      };
      const onAbort = (): void => stop(new DOMException("speech helper cancelled", "AbortError"));
      const timer = setTimeout(
        () => stop(new Error(`speech helper timed out after ${options.timeoutMs} ms`)),
        options.timeoutMs
      );
      options.signal?.addEventListener("abort", onAbort, { once: true });

      const collect = (sink: Buffer[]) => (chunk: Buffer): void => {
        bytes += chunk.length;
        if (bytes > SPEECH_HELPER_MAX_OUTPUT_BYTES) {
          stop(new Error("speech helper output exceeded limit"));
          return;
        }
        sink.push(chunk);
      };
      child.stdout.on("data", collect(out));
      child.stderr.on("data", collect(errOut));

      child.once("error", (error) => finish(() => reject(failure ?? error)));
      child.once("exit", () => {
        exited = true;
        if (failure !== null) rejectStopped(failure);
      });
      child.once("close", (code, signal) =>
        finish(() => {
          if (failure !== null) {
            reject(failure);
            return;
          }
          resolve({
            code,
            signal,
            stdout: stripAnsi(Buffer.concat(out).toString("utf8")),
            stderr: stripAnsi(Buffer.concat(errOut).toString("utf8"))
          });
        })
      );

      child.stdin.on("error", () => undefined);
      child.stdin.end(options.stdin ?? "");
    });
  };
}

export async function resolveSpeechTranscriberRunner(): Promise<SpeechHelperRunner | null> {
  if (process.platform !== "darwin") return null;
  const binary = app?.isPackaged
    ? join(process.resourcesPath, SPEECH_HELPER_PACKAGED)
    : app?.getAppPath?.() !== undefined
      ? join(app.getAppPath(), "build", "native", SPEECH_HELPER_DEV)
      : null;
  if (binary === null) return null;
  try {
    await access(binary, constants.X_OK);
    return createSpeechHelperRunner(binary);
  } catch {
    return null;
  }
}

/** Prefer microphone stream alone so system audio/music doesn't pollute speech recognition. */
export function selectSpeechAudioStreams(
  video: VideoCaptureMetadata,
  availableStreams: number
): { streams: number[]; trackTag: "mic" | "sys" } | null {
  if (video.hasMicrophoneAudio) {
    const mic = selectedRecordingAudioStreams(
      video,
      { includeMicrophone: true, includeSystemAudio: false },
      availableStreams
    ).filter((i) => i < availableStreams);
    if (mic.length > 0) return { streams: mic, trackTag: "mic" };
  }
  if (video.hasSystemAudio) {
    const sys = selectedRecordingAudioStreams(
      video,
      { includeMicrophone: false, includeSystemAudio: true },
      availableStreams
    ).filter((i) => i < availableStreams);
    if (sys.length > 0) return { streams: sys, trackTag: "sys" };
  }
  return null;
}

type CachedFillersFile = {
  version: number;
  audioPipelineVersion: string;
  trackTag: "mic" | "sys";
  transcriptBackend: VideoFillerTranscriptBackend;
  classifierBackend: VideoFillerClassifierBackend;
  classifierNote?: string | undefined;
  locale: string | null;
  words: VideoSpeechWord[];
  suggestions: VideoFillerAnalysisResult["suggestions"];
};

function cacheFileName(trackTag: "mic" | "sys"): string {
  return `fillers-v${String(VIDEO_FILLERS_CACHE_VERSION)}-${AUDIO_PIPELINE_VERSION}-${trackTag}.json`;
}

async function readCacheFile(
  path: string,
  captureId: string,
  expectedTrackTag: "mic" | "sys"
): Promise<VideoFillerAnalysisResult | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<CachedFillersFile>;
    if (
      parsed.version !== VIDEO_FILLERS_CACHE_VERSION ||
      parsed.audioPipelineVersion !== AUDIO_PIPELINE_VERSION ||
      parsed.trackTag !== expectedTrackTag ||
      (parsed.transcriptBackend !== "apple-speech" && parsed.transcriptBackend !== "openai-whisper") ||
      (parsed.classifierBackend !== "apple-fm" && parsed.classifierBackend !== "lexical-only") ||
      !Array.isArray(parsed.words) ||
      !Array.isArray(parsed.suggestions)
    ) {
      return null;
    }
    return {
      captureId,
      status: "ok",
      transcriptBackend: parsed.transcriptBackend,
      classifierBackend: parsed.classifierBackend,
      ...(typeof parsed.classifierNote === "string" ? { classifierNote: parsed.classifierNote } : {}),
      locale: typeof parsed.locale === "string" ? parsed.locale : null,
      words: parsed.words,
      suggestions: parsed.suggestions,
      cached: true
    };
  } catch {
    return null;
  }
}

async function extractMonoWav(args: {
  sourcePath: string;
  streams: readonly number[];
  destPath: string;
  signal: AbortSignal;
}): Promise<void> {
  await runAudioFfmpeg(
    [
      "-y",
      "-i",
      args.sourcePath,
      "-vn",
      "-sn",
      ...buildRecordingAudioArgs(args.streams),
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "pcm_s16le",
      args.destPath
    ],
    { signal: args.signal }
  );
}

/** Bundled PwrSnapFFmpeg ships `aac` as its audio encoder (no MP3 encoder);
 *  mono 16 kHz 32 kbps AAC in `.m4a` stays well under OpenAI's 24 MiB limit
 *  even for 30-minute recordings and works on every packaged platform. */
export function buildCloudSpeechAudioArgs(args: {
  sourcePath: string;
  streams: readonly number[];
  destPath: string;
}): string[] {
  return [
    "-y",
    "-i",
    args.sourcePath,
    "-vn",
    "-sn",
    ...buildRecordingAudioArgs(args.streams),
    "-ac",
    "1",
    "-ar",
    "16000",
    "-c:a",
    "aac",
    "-b:a",
    "32k",
    "-movflags",
    "+faststart",
    args.destPath
  ];
}

async function extractSpeechM4a(args: {
  sourcePath: string;
  streams: readonly number[];
  destPath: string;
  signal: AbortSignal;
}): Promise<void> {
  await runAudioFfmpeg(buildCloudSpeechAudioArgs(args), { signal: args.signal });
}

async function transcribeWithOpenAiWhisper(args: {
  apiKey: string;
  audioPath: string;
  signal: AbortSignal;
}): Promise<RawWordEntry[]> {
  const info = await stat(args.audioPath);
  if (info.size > OPENAI_WHISPER_MAX_BYTES) {
    throw new Error("Extracted audio exceeds the 24 MiB OpenAI transcription limit.");
  }
  const bytes = await readFile(args.audioPath);
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: "audio/mp4" }), "recording.m4a");
  form.append("model", "whisper-1");
  form.append("response_format", "verbose_json");
  form.append("timestamp_granularities[]", "word");
  const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${args.apiKey}` },
    body: form,
    redirect: "error",
    signal: AbortSignal.any([args.signal, AbortSignal.timeout(180_000)])
  });
  if (!res.ok) {
    throw new Error(`OpenAI transcription failed (HTTP ${res.status})`);
  }
  const body = (await res.json()) as {
    words?: Array<{ word?: unknown; start?: unknown; end?: unknown }>;
  };
  return (body.words ?? [])
    .filter(
      (item): item is { word: string; start: number; end: number } =>
        typeof item.word === "string" &&
        typeof item.start === "number" &&
        typeof item.end === "number"
    )
    .map((item) => ({ word: item.word, startSec: item.start, endSec: item.end }));
}

async function probeHelperStatus(
  helper: SpeechHelperRunner,
  cwd: string,
  signal: AbortSignal
): Promise<SpeechHelperStatus | null> {
  try {
    const res = await helper(["status"], { timeoutMs: SPEECH_STATUS_TIMEOUT_MS, cwd, signal });
    if (res.code !== 0) return null;
    const parsed = JSON.parse(res.stdout) as Partial<SpeechHelperStatus>;
    if (
      (parsed.speech !== "ready" &&
        parsed.speech !== "assets-missing" &&
        parsed.speech !== "needs-macos-26") ||
      typeof parsed.fm !== "string"
    ) {
      return null;
    }
    return {
      speech: parsed.speech,
      fm: parsed.fm,
      locales: Array.isArray(parsed.locales)
        ? parsed.locales.filter((x): x is string => typeof x === "string")
        : []
    };
  } catch {
    return null;
  }
}

async function classifyContextualWithAppleFm(
  helper: SpeechHelperRunner,
  candidates: ReadonlyArray<{ id: number; beforeText: string; afterText: string }>,
  cwd: string,
  signal: AbortSignal
): Promise<{ verdicts: ContextualFillerVerdict[]; degraded: boolean }> {
  const verdicts: ContextualFillerVerdict[] = [];
  let degraded = false;
  for (let offset = 0; offset < candidates.length; offset += SPEECH_CLASSIFY_BATCH_SIZE) {
    signal.throwIfAborted();
    const chunk = candidates.slice(offset, offset + SPEECH_CLASSIFY_BATCH_SIZE);
    try {
      const res = await helper(["classify"], {
        stdin: JSON.stringify({
          candidates: chunk.map((c) => ({ id: c.id, before: c.beforeText, after: c.afterText }))
        }),
        timeoutMs: SPEECH_CLASSIFY_TIMEOUT_MS,
        cwd,
        signal
      });
      if (res.code !== 0) {
        degraded = true;
        break;
      }
      const parsed = JSON.parse(res.stdout) as {
        verdicts?: Array<{ id?: unknown; safeToCut?: unknown }>;
      };
      if (!Array.isArray(parsed.verdicts)) {
        degraded = true;
        break;
      }
      for (const item of parsed.verdicts) {
        if (typeof item.id === "number" && typeof item.safeToCut === "boolean") {
          verdicts.push({ id: item.id, safeToCut: item.safeToCut });
        }
      }
    } catch (cause) {
      if (signal.aborted) throw cause;
      degraded = true;
      break;
    }
  }
  return { verdicts, degraded };
}

function fmUnavailableNote(fmState: string): string {
  switch (fmState) {
    case "apple-intelligence-off":
      return "Apple Intelligence is off — showing explicit hesitations and repetitions only.";
    case "model-not-ready":
      return "Apple Intelligence model is still preparing — showing explicit hesitations and repetitions only.";
    case "device-not-eligible":
    case "unsupported-arch":
      return "Apple Intelligence is unsupported on this Mac — showing explicit hesitations and repetitions only.";
    default:
      return "Apple Intelligence is unavailable — showing explicit hesitations and repetitions only.";
  }
}

const inFlight = new Map<string, Promise<VideoFillerAnalysisResult>>();

/**
 * Analyze a video capture's spoken audio for filler cut suggestions.
 * Coalesces concurrent identical calls and gates cache writes under
 * `runGatedCacheWrite`.
 */
export async function ensureVideoFillerSuggestions(
  record: CaptureRecord,
  video: VideoCaptureMetadata,
  options: {
    force?: boolean | undefined;
    allowCloudTranscription?: boolean | undefined;
  } = {},
  deps: VideoFillersDeps = {}
): Promise<VideoFillerAnalysisResult> {
  if (!video.hasMicrophoneAudio && !video.hasSystemAudio) {
    return {
      captureId: record.id,
      status: "no_audio",
      message: "This recording has no audio track to transcribe.",
      transcriptBackend: null,
      classifierBackend: null,
      locale: null,
      words: [],
      suggestions: [],
      cached: false
    };
  }
  if (video.durationSec > VIDEO_FILLERS_MAX_DURATION_SEC) {
    throw new Error("Filler suggestions are limited to recordings of 30 minutes or less.");
  }
  if (record.legacy_src_path === null) {
    throw new Error(`video-fillers: capture ${record.id} has no source path`);
  }

  const key = `${record.id}:${options.force ? "1" : "0"}:${options.allowCloudTranscription ? "cloud" : "local"}`;
  const existing = inFlight.get(key);
  if (existing !== undefined) return existing;

  const trackTag: "mic" | "sys" = video.hasMicrophoneAudio ? "mic" : "sys";
  const assetDir = (deps.assetDirFor ?? videoAssetDir)(record.id);
  const target = join(assetDir, cacheFileName(trackTag));

  // Registered synchronously, before any await — derived-cache gate contract.
  const promise = runGatedCacheWrite(record.id, target, (signal) =>
    analyzeOrReadCache(record, video, options, { assetDir, target, trackTag }, signal, deps)
  ).finally(() => {
    if (inFlight.get(key) === promise) inFlight.delete(key);
  });
  inFlight.set(key, promise);
  return promise;
}

async function analyzeOrReadCache(
  record: CaptureRecord,
  video: VideoCaptureMetadata,
  options: { force?: boolean | undefined; allowCloudTranscription?: boolean | undefined },
  spec: { assetDir: string; target: string; trackTag: "mic" | "sys" },
  signal: AbortSignal,
  deps: VideoFillersDeps
): Promise<VideoFillerAnalysisResult> {
  if (options.force !== true) {
    const cached = await readCacheFile(spec.target, record.id, spec.trackTag);
    if (cached !== null) return cached;
  }
  signal.throwIfAborted();

  const platform = deps.platform ?? process.platform;
  const macosVersion = deps.macosVersion !== undefined ? deps.macosVersion : readMacosVersion();
  const scratchDir = await (deps.scratchDir ?? (() => agentScratchJail("speech-fillers")))();
  await mkdir(scratchDir, { recursive: true });

  const helper =
    platform === "darwin" ? await (deps.resolveHelper ?? resolveSpeechTranscriberRunner)() : null;
  const helperStatus = helper !== null ? await probeHelperStatus(helper, scratchDir, signal) : null;
  signal.throwIfAborted();

  let transcriptBackend: VideoFillerTranscriptBackend | null = null;
  let classifierBackend: VideoFillerClassifierBackend = "lexical-only";
  let classifierNote: string | undefined;
  let locale: string | null = null;
  let rawWords: RawWordEntry[] = [];

  if (helper !== null && helperStatus !== null && helperStatus.speech === "ready") {
    const sourcePath = record.legacy_src_path!;
    const available = await (deps.probeStreams ?? probeAudioStreamCount)(sourcePath, signal);
    const selected = selectSpeechAudioStreams(video, available);
    if (selected === null) {
      return {
        captureId: record.id,
        status: "no_audio",
        message: "This recording has no audible audio track to transcribe.",
        transcriptBackend: null,
        classifierBackend: null,
        locale: null,
        words: [],
        suggestions: [],
        cached: false
      };
    }

    await mkdir(spec.assetDir, { recursive: true });
    const wavPath = join(spec.assetDir, `speech-in-${randomUUID()}.wav`);
    try {
      await (deps.extractWav ?? extractMonoWav)({
        sourcePath,
        streams: selected.streams,
        destPath: wavPath,
        signal
      });
      signal.throwIfAborted();
      const res = await helper(["transcribe"], {
        stdin: JSON.stringify({ audioPath: wavPath }),
        timeoutMs: SPEECH_TRANSCRIBE_TIMEOUT_MS,
        cwd: scratchDir,
        signal
      });
      if (res.code !== 0) {
        const code = res.stderr.trim();
        if (code === "assets-missing") {
          return buildUnavailableResult(record.id, "speech_assets_missing", deps);
        }
        throw new Error(`On-device speech transcription failed (${code || `exit ${String(res.code)}`}).`);
      }
      const parsed = JSON.parse(res.stdout) as {
        locale?: unknown;
        words?: Array<{ word?: unknown; startSec?: unknown; endSec?: unknown; confidence?: unknown }>;
      };
      locale = typeof parsed.locale === "string" ? parsed.locale : null;
      rawWords = (parsed.words ?? [])
        .filter(
          (w): w is { word: string; startSec: number; endSec: number; confidence?: number } =>
            typeof w.word === "string" &&
            typeof w.startSec === "number" &&
            typeof w.endSec === "number"
        )
        .map((w) => ({
          word: w.word,
          startSec: w.startSec,
          endSec: w.endSec,
          ...(typeof w.confidence === "number" ? { confidence: w.confidence } : {})
        }));
      transcriptBackend = "apple-speech";
    } finally {
      await rm(wavPath, { force: true }).catch(() => undefined);
    }
  } else {
    // On-device Apple Speech is unavailable. Never send audio off-device
    // unless the operator explicitly opted in (`allowCloudTranscription`).
    const localReason: VideoFillerUnavailableReason =
      platform === "darwin" && (needsMacos26(macosVersion) || helperStatus?.speech === "needs-macos-26")
        ? "needs_macos_26"
        : platform === "darwin" && helperStatus?.speech === "assets-missing"
          ? "speech_assets_missing"
          : platform === "darwin" && helper === null
            ? "helper_missing"
            : "no_provider";

    if (options.allowCloudTranscription !== true) {
      return buildUnavailableResult(record.id, localReason, deps);
    }

    const apiKey = await (
      deps.getOpenAiApiKey ?? (() => getDesktopSecretStore().getValue("openaiApiKey"))
    )();
    if (apiKey === null || apiKey.trim().length === 0) {
      return {
        captureId: record.id,
        status: "unavailable",
        unavailableReason: "no_provider",
        message: "Configure an OpenAI API key in Settings to use cloud speech transcription.",
        transcriptBackend: null,
        classifierBackend: null,
        locale: null,
        words: [],
        suggestions: [],
        cached: false
      };
    }

    const sourcePath = record.legacy_src_path!;
    const available = await (deps.probeStreams ?? probeAudioStreamCount)(sourcePath, signal);
    const selected = selectSpeechAudioStreams(video, available);
    if (selected === null) {
      return {
        captureId: record.id,
        status: "no_audio",
        message: "This recording has no audible audio track to transcribe.",
        transcriptBackend: null,
        classifierBackend: null,
        locale: null,
        words: [],
        suggestions: [],
        cached: false
      };
    }

    await mkdir(spec.assetDir, { recursive: true });
    const m4aPath = join(spec.assetDir, `speech-in-${randomUUID()}.m4a`);
    try {
      await (deps.extractM4a ?? extractSpeechM4a)({
        sourcePath,
        streams: selected.streams,
        destPath: m4aPath,
        signal
      });
      signal.throwIfAborted();
      rawWords = await (deps.transcribeOpenAi ?? transcribeWithOpenAiWhisper)({
        apiKey,
        audioPath: m4aPath,
        signal
      });
      transcriptBackend = "openai-whisper";
    } finally {
      await rm(m4aPath, { force: true }).catch(() => undefined);
    }
  }

  const words = normalizeSpeechWords(rawWords, video.durationSec);
  const { confirmed, contextual } = extractFillerCandidates(words, video.durationSec);
  let verdicts: ContextualFillerVerdict[] = [];

  if (helper !== null && helperStatus !== null && helperStatus.fm === "ready") {
    classifierBackend = "apple-fm";
    if (contextual.length > 0) {
      const classified = await classifyContextualWithAppleFm(helper, contextual, scratchDir, signal);
      verdicts = classified.verdicts;
      if (classified.degraded) {
        classifierNote =
          "Apple Intelligence could not verify all contextual phrases — showing verified fillers and explicit hesitations.";
      }
    }
  } else {
    classifierBackend = "lexical-only";
    if (contextual.length > 0 && helperStatus !== null) {
      classifierNote = fmUnavailableNote(helperStatus.fm);
    }
  }

  const suggestions = mergeFillerSuggestions(
    confirmed,
    contextual,
    verdicts,
    words,
    video.durationSec
  );

  const file: CachedFillersFile = {
    version: VIDEO_FILLERS_CACHE_VERSION,
    audioPipelineVersion: AUDIO_PIPELINE_VERSION,
    trackTag: spec.trackTag,
    transcriptBackend,
    classifierBackend,
    ...(classifierNote !== undefined ? { classifierNote } : {}),
    locale,
    words,
    suggestions
  };
  await mkdir(spec.assetDir, { recursive: true });
  const tmp = `${spec.target}.${String(process.pid)}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(file), "utf8");
    signal.throwIfAborted();
    await rename(tmp, spec.target);
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }

  log.info("video filler suggestions analysed", {
    captureId: record.id,
    transcriptBackend,
    classifierBackend,
    wordCount: words.length,
    suggestionCount: suggestions.length
  });

  return {
    captureId: record.id,
    status: "ok",
    transcriptBackend,
    classifierBackend,
    ...(classifierNote !== undefined ? { classifierNote } : {}),
    locale,
    words,
    suggestions,
    cached: false
  };
}

async function buildUnavailableResult(
  captureId: string,
  localReason: VideoFillerUnavailableReason,
  deps: VideoFillersDeps
): Promise<VideoFillerAnalysisResult> {
  // Check secret STATUS only — never decrypt credentials on a status probe.
  const hasKey = await (
    deps.hasOpenAiApiKey ??
    (async () => {
      const status = await getDesktopSecretStore().getStatus("openaiApiKey");
      return status.configured;
    })
  )().catch(() => false);

  const baseMessage =
    localReason === "needs_macos_26"
      ? "On-device speech transcription requires macOS 26 or later."
      : localReason === "speech_assets_missing"
        ? "On-device macOS speech assets are not installed yet (check System Settings → Keyboard → Dictation)."
        : localReason === "helper_missing"
          ? "The on-device speech helper is not built in this checkout (run pnpm build:native)."
          : "On-device speech transcription is currently available on macOS 26+.";

  if (hasKey) {
    return {
      captureId,
      status: "unavailable",
      unavailableReason: "cloud_opt_in_available",
      message: `${baseMessage} You can transcribe with your configured OpenAI API key instead (uploads extracted audio to OpenAI).`,
      transcriptBackend: null,
      classifierBackend: null,
      locale: null,
      words: [],
      suggestions: [],
      cached: false
    };
  }
  return {
    captureId,
    status: "unavailable",
    unavailableReason: localReason,
    message: `${baseMessage} Manual multi-cut editing works without transcription.`,
    transcriptBackend: null,
    classifierBackend: null,
    locale: null,
    words: [],
    suggestions: [],
    cached: false
  };
}
