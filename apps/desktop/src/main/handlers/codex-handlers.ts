import { automaticPlanBlock } from "../ai/chatgpt-plan/errors";
import { DirectEnrichmentBackend } from "../ai/direct-api/enrichment";
import { resolveNativeCaptionRunner } from "../ai/apple-fm/native";
import {
  APPLE_FM_ENRICHMENT_TIMEOUT_MS,
  APPLE_FM_QUEUE_CONCURRENCY,
  APPLE_FM_QUEUE_LANE,
  AppleFmEnrichmentBackend,
  AppleFmError
} from "../ai/apple-fm/enrichment";
import { getAppleFmStatusService } from "../ai/apple-fm/service";
import { DirectApiError } from "../ai/direct-api/transport";
import { EnrichmentQueue, DIRECT_ENRICHMENT_TIMEOUT_MS } from "../ai/direct-api/enrichment-queue";
import { getCustomModelService } from "./custom-model-handlers";
import {
  AcceptAllDraftsRequestSchema,
  AcceptDescriptionRequestSchema,
  AcceptFilenameStemRequestSchema,
  AcceptTitleRequestSchema,
  AcceptTagRequestSchema,
  EVENT_CHANNELS,
  DEFAULT_CODEX_CAPTION_MODEL,
  DEFAULT_ENRICHMENT_REASONING_EFFORT,
  RejectTagRequestSchema,
  customEnrichmentConcurrency,
  aiEnrichmentRefillIntervalMs,
  applyCodexModelVisibility,
  effectiveAiEnrichmentRateLimit,
  codexEffortForModel,
  hasObsoleteCodexDefaults,
  resolveManagedCodexEnrichmentModel,
  resolveCustomModel,
  err,
  ok,
  APPLE_FM_DISPLAY_NAME,
  APPLE_FM_MODEL_ID,
  APPLE_FM_PROVIDER,
  appleRefusalFallbackRoute,
  isAppleFmProvider
} from "@pwrsnap/shared";
import type {
  AiEnrichmentBudgetStatus,
  AiEnrichmentTriggerSource,
  AiRunSnapshot,
  AiRunUsageDetail,
  CaptureEnrichment,
  CaptureRecord,
  CodexModelOption,
  CustomConnection,
  EnrichmentPrimaryRecovery,
  ResolvedCustomModel,
  PwrSnapError,
  Req,
  Res,
  Result,
  Settings,
  SettingsPatch
} from "@pwrsnap/shared";
import {
  CaptureEnrichmentClient,
  type CaptureEnrichmentResponse,
  type EnrichmentBackend
} from "../ai/capture-enrichment-client";
import { broadcastRendererEventToLocalWindows } from "../events";
import { relayRendererEventToPeer } from "../process-split/event-relay";
import { AcpCaptureEnrichmentClient } from "../ai/acp-enrichment-client";
import {
  AcpAgentUnavailableError,
  ENRICHMENT_PRIMARY_DOWN_MS,
  EnrichmentPrimaryHealth,
  enrichmentFallbackFor,
  isEnrichmentBackendUnavailable,
  settingsWithEnrichmentDefault
} from "../ai/enrichment-fallback";
import { resolveEnabledAcpAgent } from "../ai/acp-agent-pool";
import { findAcpModelLabel } from "../ai/acp-model-cache";
import { findCodexModelLabel, saveCodexModelLabels } from "../ai/codex-model-cache";
import { listCodexModels, type CodexModelLister } from "../ai/codex-model-client";
import { codexEnvForProfile } from "../ai/agent-kit-bindings";
import { agentErrorMessage } from "../ai/agent-error-message";
import { estimateAiUsageCost } from "../ai/ai-usage-cost";
import {
  AI_ENRICHMENT_BUDGET_DEFAULTS,
  aiEnrichmentBudget,
  type AiEnrichmentBudget
} from "../ai/enrichment-budget";
import {
  DEFAULT_ENRICHMENT_IMAGE_MAX_EDGE_PX,
  prepareEnrichmentImage,
  prepareEnrichmentVideoFrames,
  type EnrichmentStillFormat,
  type PreparedEnrichmentImage,
  type PreparedEnrichmentVideoFrames
} from "../ai/enrichment-image";
import {
  isEnrichmentResultEmpty,
  type CaptureEnrichmentPromptMetadata
} from "../ai/enrichment-schema";
import { bus, handlerThrewResult, type CommandContext } from "../command-bus";
import { getMainLogger } from "../log";
import { notifyAiRunObservers } from "../ai/ai-run-observers";
import {
  cancelAiRun,
  completeAiRun,
  createAiRun,
  failAiRun,
  getAiRun,
  markAiRunFallback,
  markAiRunRunning
} from "../persistence/ai-runs-repo";
import {
  getAiRunUsageDetail,
  getAiUsageSummary,
  listAiRunUsageRowsMissingPrice,
  listAiUsageRuns,
  replaceAiRunMediaInputs,
  saveAiRunUsage,
  updateAiRunUsageCost,
  type SaveAiRunMediaInput
} from "../persistence/ai-usage-repo";
import { getCaptureById } from "../persistence/captures-repo";
import { ensureEffectiveSrcPath } from "../persistence/source-store";
import {
  acceptAllDrafts,
  acceptDescription,
  acceptFilenameStem,
  acceptTitle,
  acceptSuggestedTag,
  getCaptureEnrichment,
  getEnrichmentSummaries,
  getTopUserTags,
  rejectSuggestedTag,
  setLatestEnrichmentRun,
  storeCompletedEnrichment
} from "../persistence/enrichment-repo";
import { renameBundleToEffectiveFilename } from "../persistence/bundle-filename-maintenance";
import { scheduleRepack } from "../persistence/bundle-store";
import { renameVideoSourceToEffectiveFilename } from "../persistence/video-filename-maintenance";
import { getCodexCliCompatibilityAlert } from "../settings/codex-compatibility-alert";
import { getDesktopSettingsStore } from "../settings/desktop-settings-store";

const log = getMainLogger("pwrsnap:codex-handlers");

type CodexEnrichmentBackend = EnrichmentBackend & {
  readonly stillImageFormat?: EnrichmentStillFormat;
};

export type CodexClientFactory = (
  command: string,
  env?: NodeJS.ProcessEnv
) => CodexEnrichmentBackend | Promise<CodexEnrichmentBackend>;
export type SettingsReader = () => Promise<Settings>;
export type SettingsWriter = (patch: SettingsPatch) => Promise<Settings>;
type ModelDefaultsReconciler = (
  models: readonly CodexModelOption[], catalog: { command: string; profile: string }
) => Promise<Settings>;

const activeRuns = new Map<string, AbortController>();
const directEnrichmentQueue = new EnrichmentQueue();

/**
 * Default ceiling for a single enrichment turn (the agent call itself,
 * not image prep). A turn that exceeds this is aborted and the run is
 * failed, so a stalled agent subprocess can't wedge the snap on
 * "… is reading the snap" until the next relaunch (the boot-time
 * `failOrphanedRunsOnBoot` sweep is the only other safety net).
 *
 * Deliberately generous: a genuine hang never returns, so even a long
 * ceiling catches it, while a too-short ceiling would kill legitimately
 * slow turns — ACP "thinking" models (Kimi with thinking on) can take
 * minutes. Biased toward "only fires on a true stall" to avoid
 * false-positive failures on slow-but-fine reads.
 */
export const ENRICHMENT_TURN_TIMEOUT_MS = 240_000;

/** Thrown by `withTurnTimeout` when an enrichment turn outruns its
 *  deadline. Distinct from an `AbortError` (user/context cancel) so the
 *  run handler routes a timeout to `failAiRun` ("could not read … →
 *  Regenerate"), not the silent `cancelAiRun` path. */
class EnrichmentTimeoutError extends Error {
  constructor(public readonly timeoutMs: number) {
    super(`enrichment turn exceeded ${Math.round(timeoutMs / 1000)}s`);
    this.name = "EnrichmentTimeoutError";
  }
}

/**
 * Race `promise` against a deadline. If the deadline wins, `onTimeout`
 * fires (best-effort: abort the turn so the agent/subprocess is told to
 * stop) and the returned promise rejects with `EnrichmentTimeoutError`.
 *
 * The deadline is enforced HERE rather than relying on the backend to
 * honor the abort: a stalled ACP agent may never reject on abort, so a
 * race is the only thing guaranteed to unblock `runCaptureEnrichment`.
 * A non-positive / non-finite `timeoutMs` disables the timeout (returns
 * the promise unchanged). The `.then(…, …)` rejection handler also
 * absorbs the loser's late rejection (post-abort), so no
 * unhandledRejection escapes.
 */
function withTurnTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      reject(new EnrichmentTimeoutError(timeoutMs));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error as Error);
      }
    );
  });
}

function broadcastAiRunUpdated(payload: {
  run: AiRunSnapshot | null;
  enrichment: CaptureEnrichment | null;
}): void {
  // Local windows + the peer process (split mode): enrichment runs in
  // the agent, but the Library's DetailRail subscribes to this channel
  // for the live "running → done, here's the text" transition — a run
  // the library didn't start must still land in its focused view.
  broadcastRendererEventToLocalWindows(EVENT_CHANNELS.aiRunUpdated, payload);
  relayRendererEventToPeer(EVENT_CHANNELS.aiRunUpdated, payload);
  notifyAiRunObservers(payload.run);
}

/** Tell every Library window that a caption model is reachable again, so it
 *  can offer to re-run what failed while it was down. */
function publishEnrichmentPrimaryRecovered(recovery: EnrichmentPrimaryRecovery): void {
  log.info("capture enrichment primary outage ended", { ...recovery });
  broadcastRendererEventToLocalWindows(EVENT_CHANNELS.enrichmentPrimaryRecovered, recovery);
  relayRendererEventToPeer(EVENT_CHANNELS.enrichmentPrimaryRecovered, recovery);
}

function preparedMediaShape(
  prepared: PreparedEnrichmentImage | PreparedEnrichmentVideoFrames | null
): Record<string, unknown> | null {
  if (prepared === null) return null;
  if ("frames" in prepared) {
    return {
      imageCount: prepared.frames.length,
      maxEdgePx: Math.max(0, ...prepared.frames.map((frame) => Math.max(frame.width, frame.height))),
      byteSizes: prepared.frames.map((frame) => frame.byteSize),
      formats: prepared.frames.map((frame) => frame.format),
      videoFrameSamplePositions: prepared.frames.map((frame) => ({
        positionPct: frame.positionPct,
        timestampSec: frame.timestampSec
      }))
    };
  }
  return {
    imageCount: 1,
    maxEdgePx: Math.max(prepared.width, prepared.height),
    byteSizes: [prepared.byteSize],
    formats: [prepared.format],
    videoFrameSamplePositions: []
  };
}

function preparedMediaInputs(
  prepared: PreparedEnrichmentImage | PreparedEnrichmentVideoFrames
): SaveAiRunMediaInput[] {
  if ("frames" in prepared) {
    return prepared.frames.map((frame, index) => ({
      ...preparedImageAccountingBase(frame, index),
      role: "video-frame",
      transform: "video-frame",
      videoPositionPct: frame.positionPct,
      videoTimestampSec: frame.timestampSec
    }));
  }
  return [
    {
      ...preparedImageAccountingBase(prepared, 0),
      role: "capture",
      transform: `prepared-${prepared.format}`
    }
  ];
}

function preparedImageAccountingBase(
  image: PreparedEnrichmentImage,
  ordinal: number
): Omit<SaveAiRunMediaInput, "role" | "transform"> {
  return {
    ordinal,
    sourceMimeType: image.sourceMimeType,
    sentMimeType: image.sentMimeType,
    format: image.format,
    encoder: image.encoder,
    quality: image.quality,
    sourceWidthPx: image.sourceWidth,
    sourceHeightPx: image.sourceHeight,
    sentWidthPx: image.width,
    sentHeightPx: image.height,
    sentByteSize: image.byteSize,
    maxEdgePx: image.maxEdgePx,
    maxBytes: image.maxBytes,
    scaleRatio: image.scaleRatio
  };
}

function broadcastAiBudgetUpdated(payload: AiEnrichmentBudgetStatus): void {
  // Same cross-process shape as aiRunUpdated — Settings → AI (a
  // library-process window) shows the live budget meter.
  broadcastRendererEventToLocalWindows(EVENT_CHANNELS.aiBudgetUpdated, payload);
  relayRendererEventToPeer(EVENT_CHANNELS.aiBudgetUpdated, payload);
}

function validationError(code: string, message: string): Result<never, PwrSnapError> {
  return err({ kind: "validation", code, message });
}

function isUsageSummaryWindow(value: unknown): value is "24h" | "7d" | "30d" {
  return value === "24h" || value === "7d" || value === "30d";
}

function parseUsageRunsPage(req: {
  limit?: number;
  offset?: number;
}): Result<{ limit: number; offset: number }, PwrSnapError> {
  const limit = req.limit ?? 25;
  const offset = req.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    return validationError("invalid_request", "usage run limit must be an integer from 1 to 100");
  }
  if (!Number.isInteger(offset) || offset < 0) {
    return validationError("invalid_request", "usage run offset must be a non-negative integer");
  }
  return ok({ limit, offset });
}

function parseCodexModelsRequest(req: {
  includeHidden?: boolean;
}): Result<{ includeHidden: boolean }, PwrSnapError> {
  const includeHidden = req.includeHidden ?? false;
  if (typeof includeHidden !== "boolean") {
    return validationError("invalid_request", "includeHidden must be a boolean");
  }
  return ok({ includeHidden });
}

function refreshKnownAiUsagePrices(): void {
  for (const row of listAiRunUsageRowsMissingPrice()) {
    const cost = estimateAiUsageCost({
      model: row.model,
      provider: row.modelProvider,
      serviceTier: row.serviceTier,
      tokens: row.tokens
    });
    if (cost.status === "available") {
      updateAiRunUsageCost(row.aiRunId, cost);
    }
  }
}

async function defaultSettingsReader(): Promise<Settings> {
  const result = await bus.dispatch("settings:read", {}, { principal: "ipc" });
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

async function defaultSettingsWriter(patch: SettingsPatch): Promise<Settings> {
  const result = await bus.dispatch("settings:write", patch, { principal: "ipc" });
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

function codexCommandForSettings(settings: Settings): string {
  return settings.codex.mode === "pinned" && settings.codex.pinnedPath !== ""
    ? settings.codex.pinnedPath
    : "codex";
}

/** Resolve the enrichment model from an explicit per-surface selection or
 *  PwrSnap's managed default. `codex.captionModel` is a read-compatibility
 *  field only; using it here would materialize an old product default as a
 *  permanent user pin. */
function enrichmentModelForSettings(
  settings: Settings,
  managedModel: string = DEFAULT_CODEX_CAPTION_MODEL
): string {
  const surfaceModel = settings.ai.defaults.enrichment.model;
  if (surfaceModel !== undefined && surfaceModel.length > 0) return surfaceModel;
  return managedModel;
}

/** One live Codex catalog: the installation + auth profile it was listed for. */
function codexCatalogKey(settings: Settings): string {
  return JSON.stringify([codexCommandForSettings(settings), settings.codex.profile]);
}

function appleFallbackImageSendGuard(settings: Settings, readSettings: SettingsReader): (() => Promise<void>) | undefined {
  const consentKey = appleRefusalFallbackRoute(settings.ai)?.consentKey;
  if (consentKey == null) return undefined;
  const provider = settings.ai.enrichmentFallback?.provider;
  const codexKey = !provider || provider === "codex" ? codexCatalogKey(settings) : null;
  return async () => {
    const current = await readSettings();
    const { ai } = current;
    if (!ai.enabled || ai.consentAcceptedAt === null || ai.budgetSafetyDisabledAt !== null ||
        ai.enrichmentFallbackPaused === true || ai.appleRefusalFallbackConsent !== consentKey ||
        appleRefusalFallbackRoute(ai)?.consentKey !== consentKey ||
        (codexKey !== null && codexCatalogKey(current) !== codexKey)) {
      throw new Error("the approved caption fallback is no longer enabled for this capture.");
    }
  };
}

/** Enrich a usage detail with friendly model labels for the UI. `lookupLabel`
 *  maps a model id → display label (the ACP model caches; `undefined` for Codex
 *  / unprobed agents). Resolves BOTH the effective `model` and the requested
 *  `run.selectedModel`: the effective label drives the strip's headline name,
 *  and the requested label is shown while a run is in flight (effective unknown)
 *  AND in the "you picked X — agent ran Y" override note. selectedModelLabel
 *  falls back to the raw id so a Codex model (no ACP label) still shows. Pure +
 *  dependency-injected for testing. Exported for testing. */
export function withUsageModelLabels(
  detail: AiRunUsageDetail,
  lookupLabel: (modelId: string) => string | undefined,
  customModels: Settings["ai"]["customModels"] = []
): AiRunUsageDetail {
  const selected = detail.run.selectedModel;
  // Match the persisted provider UUID, not just the model ID: two connections
  // can serve the same ID under different user-chosen names.
  const custom = detail.modelProvider?.startsWith("custom:") === true;
  const entry = customModels?.find((m) => `custom:${m.id}` === detail.modelProvider);
  const label = (id: string): string | undefined => isAppleFmProvider(detail.modelProvider)
    ? `${APPLE_FM_DISPLAY_NAME} (on-device)`
    : custom
      ? (entry?.modelId === id ? entry.displayName : "Custom model unavailable")
      : lookupLabel(id);
  return {
    ...detail,
    modelLabel:
      typeof detail.model === "string" && detail.model.length > 0
        ? label(detail.model) ?? null
        : null,
    selectedModelLabel:
      typeof selected === "string" && selected.length > 0 ? label(selected) ?? selected : null
  };
}

/** Backend-aware enrichment model selection. For an ACP agent, use the
 *  per-surface model id verbatim ("" → the agent's own default) — the Codex
 *  managed Codex fallback is meaningless there and a Codex id would be wrong.
 *  A disabled ACP selection falls back to PwrSnap's managed Codex default.
 *  Exported for testing. */
export function enrichmentSelectedModel(
  settings: Settings,
  acpAgentId: string | undefined,
  managedModel: string = DEFAULT_CODEX_CAPTION_MODEL
): string {
  if (isAppleFmProvider(settings.ai.defaults.enrichment.provider)) return APPLE_FM_MODEL_ID;
  if (settings.ai.defaults.enrichment.provider?.startsWith("custom:")) {
    return settings.ai.customModels?.find((m) => `custom:${m.id}` === settings.ai.defaults.enrichment.provider)?.modelId ?? "";
  }
  if (acpAgentId !== undefined) return settings.ai.defaults.enrichment.model ?? "";
  if (settings.ai.defaults.enrichment.provider?.startsWith("acp:") === true) {
    return managedModel;
  }
  return enrichmentModelForSettings(settings, managedModel);
}

/** Resolve the enrichment reasoning effort from the per-surface AI
 *  default. Enrichment is high-volume + cost-sensitive, so the
 *  historical default is "low" — preserved when the user hasn't pinned
 *  a reasoning value. */
function enrichmentEffortForSettings(
  settings: Settings,
  managedModel: CodexModelOption | undefined
): string {
  const { model, reasoning } = settings.ai.defaults.enrichment;
  if (reasoning !== undefined) return reasoning;
  // The managed model can be a successor that does not take "low".
  return managedModel !== undefined && !model
    ? codexEffortForModel(DEFAULT_ENRICHMENT_REASONING_EFFORT, managedModel)
    : DEFAULT_ENRICHMENT_REASONING_EFFORT;
}

/** The ACP agent id to run enrichment on, when `ai.defaults.enrichment.provider`
 *  selects one ("acp:<id>"); undefined → Codex (the default backend). */
function enrichmentAcpAgentId(settings: Settings): string | undefined {
  const provider = settings.ai.defaults.enrichment.provider;
  if (provider === undefined || !provider.startsWith("acp:")) return undefined;
  const agentId = provider.slice("acp:".length);
  return settings.ai.acp.enabledAgentIds.includes(agentId) ? agentId : undefined;
}

/** Everything a run needs to reach ONE enrichment backend, resolved from a
 *  settings snapshot at enqueue time. A run carries one for its primary and,
 *  when `ai.enrichmentFallback` is armed, one for the fallback. */
type EnrichmentBackendPlan = {
  /** "codex", "acp:<id>", "custom:<uuid>" or "apple:system": logs and the
   *  run record. */
  provider: string;
  /** Set when the backend is Apple's on-device model. */
  appleFm?: true;
  /** The model id sent to the backend; "" → the ACP agent's own default. */
  selectedModel: string;
  /** A Direct API model's "custom:<uuid>", sent as `modelProvider`. */
  selectedProvider?: string;
  /** Snapshot keeps queued work on the endpoint selected when it was requested. */
  customConnection?: CustomConnection;
  customModel?: ResolvedCustomModel;
  /** Set when the backend is an ACP agent (Gemini/Qwen/…); `acpSettings` is
   *  the snapshot used to resolve the agent's active install. */
  acpAgentId?: string;
  acpSettings?: Settings;
  /** Reasoning effort for the turn. */
  effort: string;
  /** Per-turn deadline (ms). */
  turnTimeoutMs: number;
};

/** Resolve the backend `ai.defaults.enrichment` selects in `settings`. Called
 *  with the fallback swapped into that slot to resolve the fallback, so the
 *  two can never disagree about what a selector means. */
function resolveEnrichmentBackendPlan(
  settings: Settings,
  managedEnrichment: CodexModelOption | undefined,
  defaultTurnTimeoutMs: number,
  turnTimeoutOverrideMs: number | undefined
): EnrichmentBackendPlan {
  // `provider` is a BACKEND selector ("" / codex → Codex; "acp:<id>" → an ACP
  // agent; "custom:<uuid>" → a Direct API model). The model is resolved
  // against that backend so an ACP run carries its OWN model id (or "" →
  // agent default), not a Codex fallback.
  const acpAgentId = enrichmentAcpAgentId(settings);
  const provider = settings.ai.defaults.enrichment.provider;
  const custom = provider?.startsWith("custom:") === true ? provider : undefined;
  const customModel = custom !== undefined
    ? resolveCustomModel(settings.ai.customConnections, settings.ai.customModels, custom.slice("custom:".length))
    : null;
  const customConnection = settings.ai.customConnections?.find((c) => c.id === customModel?.connectionId);
  if (isAppleFmProvider(provider)) {
    // The on-device model has no model choice, no reasoning effort and no
    // account. An explicit per-call deadline still wins (tests, repair).
    return {
      provider: APPLE_FM_PROVIDER,
      selectedModel: APPLE_FM_MODEL_ID,
      selectedProvider: APPLE_FM_PROVIDER,
      appleFm: true,
      effort: "",
      // A little past the backend's own deadline, so its kill-and-explain
      // wins the race against the generic turn timeout.
      turnTimeoutMs: turnTimeoutOverrideMs ?? APPLE_FM_ENRICHMENT_TIMEOUT_MS + 10_000
    };
  }
  return {
    provider: custom ?? (acpAgentId !== undefined ? `acp:${acpAgentId}` : "codex"),
    selectedModel: enrichmentSelectedModel(settings, acpAgentId, managedEnrichment?.id),
    ...(custom !== undefined ? { selectedProvider: custom } : {}),
    ...(customConnection && customModel ? { customConnection, customModel } : {}),
    ...(acpAgentId !== undefined ? { acpAgentId, acpSettings: settings } : {}),
    effort: enrichmentEffortForSettings(settings, managedEnrichment),
    turnTimeoutMs: turnTimeoutOverrideMs ?? (customModel ? DIRECT_ENRICHMENT_TIMEOUT_MS : defaultTurnTimeoutMs)
  };
}

/** Resolve the selected ACP agent's active install (honoring the user's
 *  per-agent override / pick from `ai.acp.agents`) and build an enrichment
 *  client that rides the SHARED pooled agent process — enrichment never spawns
 *  its own instance. Returns null when the agent isn't installed.
 *
 *  Note on thoughts: enrichment wants the agent's ANSWER, not its
 *  chain-of-thought. The pooled one-shot keeps reasoning prose out of rawText
 *  by collecting the agent_message_delta stream (see acp-pooled-one-shot.ts)
 *  rather than by cloning a thought-suppressed strategy — the shared client's
 *  strategy serves chat too, so it can't be mutated per surface. */
async function buildAcpEnrichmentClient(
  agentId: string,
  settings: Settings
): Promise<AcpCaptureEnrichmentClient | null> {
  const agent = await resolveEnabledAcpAgent({ settings, agentId });
  if (agent === null) return null;
  return new AcpCaptureEnrichmentClient({ agent });
}

function triggerSourceOrDefault(
  value: AiEnrichmentTriggerSource | undefined,
  fallback: AiEnrichmentTriggerSource
): AiEnrichmentTriggerSource {
  return value ?? fallback;
}

function mapError(error: unknown): Result<never, PwrSnapError> {
  return err({
    kind: "unknown",
    code: "codex_enrichment_failed",
    message: error instanceof Error ? error.message : String(error),
    cause: error
  });
}

async function tryRenameCaptureAssetToEffectiveFilename(captureId: string): Promise<void> {
  try {
    await renameBundleToEffectiveFilename(captureId);
  } catch (error) {
    log.warn("bundle filename rename skipped after enrichment update", {
      captureId,
      message: error instanceof Error ? error.message : String(error)
    });
  }
  try {
    await renameVideoSourceToEffectiveFilename(captureId);
  } catch (error) {
    log.warn("video filename rename skipped after enrichment update", {
      captureId,
      message: error instanceof Error ? error.message : String(error)
    });
  }
}

export function maybeEnqueueCaptureEnrichment(captureId: string): void {
  void defaultSettingsReader()
    .then((settings) => {
      if (!settings.ai.enabled || settings.ai.consentAcceptedAt === null) {
        return null;
      }
      return bus.dispatch(
        "codex:enrich",
        { captureId, triggerSource: "auto-enrichment" },
        { principal: "ipc", cancellationKey: captureId }
      );
    })
    .then((result) => {
      if (result === null) return;
      if (!result.ok) {
        log.warn("auto enrichment skipped", {
          captureId,
          code: result.error.code,
          message: result.error.message
        });
      }
    })
    .catch((error: unknown) => {
      log.warn("auto enrichment settings read failed", {
        captureId,
        message: error instanceof Error ? error.message : String(error)
      });
    });
}

/** Which bucket an enqueue draws on. Never a request field: see
 *  `enqueueEnrichment` in `registerCodexHandlers`. */
type EnrichmentBudgetPolicy = "live" | "operator-repair";

/** How the operator-started re-run (enrichment-repair-job.ts) enqueues
 *  enrichment. It has no bus verb: `registerCodexHandlers` returns it, and
 *  index.ts hands it to the repair handlers in the same process. */
export type EnrichmentRepairDispatcher = {
  /** Enqueue one capture as `library-repair`, outside the live budget.
   *  Every other refusal (AI off, no consent, the breaker) still applies. */
  enrich: (captureId: string, stillEligible?: () => boolean) => Promise<Result<Res<"codex:enrich">, PwrSnapError>>;
  /** Least time between two repair starts: one refill interval of the
   *  rate limit in force (the user's steady rate, without its burst). */
  dispatchIntervalMs: () => Promise<number>;
};

export function registerCodexHandlers(params?: {
  clientFactory?: CodexClientFactory;
  modelLister?: CodexModelLister;
  settingsReader?: SettingsReader;
  settingsWriter?: SettingsWriter;
  modelDefaultsReconciler?: ModelDefaultsReconciler;
  budget?: AiEnrichmentBudget;
  /** Which enrichment primaries are down; tests inject a clock. */
  primaryHealth?: EnrichmentPrimaryHealth;
  /** Where a primary's recovery is reported; tests observe it. */
  onPrimaryRecovered?: (recovery: EnrichmentPrimaryRecovery) => void;
  /** Override the per-turn enrichment timeout (ms). Defaults to
   *  `ENRICHMENT_TURN_TIMEOUT_MS`; tests pass a tiny value. */
  turnTimeoutMs?: number;
}): EnrichmentRepairDispatcher {
  const modelListInFlight = new Map<string, Promise<CodexModelOption[]>>();
  const clientFactory =
    params?.clientFactory ??
    (async (command, env) => {
      // No `captureMetadataWorkspaceDir` override: the client defaults to the
      // app-owned scratch jail (`defaultEnrichmentWorkspaceDir`). This used to
      // pass ~/Documents/PwrSnap/Chats/.capture-metadata, which put the agent's
      // cwd and runtime workspace root two levels under the user's captures,
      // inside the TCC-gated Documents tree. The option survives for tests.
      const resolved = await getDesktopSettingsStore().resolveCompatibleCodexCommand({
        command,
        ...(env !== undefined ? { env } : {})
      });
      return new CaptureEnrichmentClient({
        command,
        codexVersion: resolved.version ?? null,
        ...(env !== undefined ? { env } : {})
      });
    });
  const modelLister = params?.modelLister ?? listCodexModels;
  const closeClientAfterRun = params?.clientFactory !== undefined;
  const settingsReader = params?.settingsReader ?? defaultSettingsReader;
  const settingsWriter = params?.settingsWriter ?? defaultSettingsWriter;
  // Injected readers own an isolated settings state in tests; production
  // reconciliation uses the serialized store and broadcasts committed changes.
  const modelDefaultsReconciler: ModelDefaultsReconciler = params?.modelDefaultsReconciler ??
    (params?.settingsReader !== undefined ? async () => settingsReader() : async (models, catalog) => {
      const { reconcileCodexModelDefaults } = await import("./settings-handlers");
      return reconcileCodexModelDefaults(models, catalog);
    });
  const refreshDefaultsBeforeEnrichment = params?.settingsReader === undefined ||
    params?.modelDefaultsReconciler !== undefined;
  // What each live catalog (command + profile) resolves PwrSnap's managed
  // enrichment default to, recorded by every successful codex:models listing
  // (null: it lists neither managed id). Enrichment lists a catalog at most
  // once per process; after that the managed default is a lookup. The result
  // is never written to settings, so a later default change still applies.
  const managedEnrichmentByCatalog = new Map<string, CodexModelOption | null>();
  const budget = params?.budget ?? aiEnrichmentBudget;
  const turnTimeoutMs = params?.turnTimeoutMs ?? ENRICHMENT_TURN_TIMEOUT_MS;
  // Production registers once, so this is the process's one record of which
  // enrichment primaries are down.
  const primaryHealth = params?.primaryHealth ?? new EnrichmentPrimaryHealth();
  const onPrimaryRecovered = params?.onPrimaryRecovered ?? publishEnrichmentPrimaryRecovered;

  bus.register("codex:compatibilityAlert", async () => {
    return ok(getCodexCliCompatibilityAlert());
  });

  // The one enqueue path. `budgetPolicy` never comes from the request: the
  // bus verb below always passes "live", whatever `triggerSource` says, and
  // only the in-process repair dispatcher this function returns passes
  // "operator-repair". So no renderer, HTTP or MCP caller can claim the
  // exemption by naming a trigger source.
  const enqueueEnrichment = async (
    req: Req<"codex:enrich">,
    ctx: CommandContext,
    budgetPolicy: EnrichmentBudgetPolicy,
    stillEligible?: () => boolean
  ): Promise<Result<Res<"codex:enrich">, PwrSnapError>> => {
    const triggerSource = budgetPolicy === "operator-repair"
      ? "library-repair"
      : triggerSourceOrDefault(req.triggerSource, "unknown");
    let settings: Settings;
    try {
      settings = await settingsReader();
    } catch (error) {
      return err({
        kind: "settings",
        code: "read_failed",
        message: error instanceof Error ? error.message : String(error),
        cause: error
      });
    }
    if (settings.ai.budgetSafetyDisabledAt !== null) {
      const status = budget.status(settings);
      broadcastAiBudgetUpdated(status);
      return validationError(
        "ai_budget_safety_disabled",
        "AI enrichment was disabled after repeated budget exhaustion"
      );
    }
    if (!settings.ai.enabled) {
      return validationError("ai_disabled", "AI enrichment is disabled");
    }
    if (settings.ai.consentAcceptedAt === null) {
      return validationError("ai_consent_required", "AI enrichment consent is required");
    }

    const capture = getCaptureById(req.captureId);
    if (capture === null || capture.deleted_at !== null) {
      return validationError("not_found", `capture not found: ${req.captureId}`);
    }

    const enrichmentProvider = settings.ai.defaults.enrichment.provider;
    if (refreshDefaultsBeforeEnrichment && (!enrichmentProvider || enrichmentProvider === "codex") &&
        !managedEnrichmentByCatalog.has(codexCatalogKey(settings)) &&
        (!settings.ai.defaults.enrichment.model || hasObsoleteCodexDefaults(settings, ["enrichment"]))) {
      // Both the managed default and a superseded explicit model depend on
      // the live catalog, and automatic enrichment can precede any model
      // picker. List it once before taking the run's settings snapshot.
      const catalog = await bus.dispatch("codex:models", {}, { principal: "ipc" });
      if (!catalog.ok) log.warn("Codex enrichment catalog unavailable", { code: catalog.error.code });
      settings = await settingsReader();
      // A user can turn AI off while model discovery is in flight.
      if (!settings.ai.enabled || settings.ai.consentAcceptedAt === null ||
          settings.ai.budgetSafetyDisabledAt !== null) {
        return validationError("ai_disabled", "AI enrichment is disabled");
      }
    }

    if (triggerSource === "auto-enrichment") {
      const provider = settings.ai.defaults.enrichment.provider;
      const model = provider?.startsWith("custom:")
        ? resolveCustomModel(settings.ai.customConnections, settings.ai.customModels, provider.slice("custom:".length))
        : null;
      const blocked = model?.auth.type === "chatgpt" ? automaticPlanBlock(settings) : null;
      if (blocked) return validationError(blocked.code, blocked.message);
    }

    const managedEnrichment = managedEnrichmentByCatalog.get(codexCatalogKey(settings)) ?? undefined;
    const codexCommand = codexCommandForSettings(settings);
    let bucketBefore: AiEnrichmentBudgetStatus;
    let bucketAfter: AiEnrichmentBudgetStatus;
    if (budgetPolicy === "operator-repair") {
      // A re-run the operator started from a preview that named its size.
      // It paces itself (enrichment-repair-job.ts) and takes nothing from
      // the bucket live captures draw on, so it can neither starve them nor
      // count toward the breaker. The status is logged for context only.
      bucketBefore = budget.status(settings);
      bucketAfter = bucketBefore;
      log.info("capture enrichment outside the live budget", {
        captureId: capture.id,
        captureKind: capture.kind,
        triggerSource,
        bucket: bucketBefore
      });
    } else {
      const budgetDecision = budget.consume(settings);
      broadcastAiBudgetUpdated(budgetDecision.after);
      if (!budgetDecision.allowed) {
        log.warn("capture enrichment budget limited", {
          captureId: capture.id,
          captureKind: capture.kind,
          sourceAppName: capture.source_app_name,
          sourceAppBundleId: capture.source_app_bundle_id,
          triggerSource,
          codexCommand,
          reason: budgetDecision.reason,
          bucketBefore: budgetDecision.before,
          bucketAfter: budgetDecision.after
        });
        if (budgetDecision.shouldDisableAi) {
          const disabledAt = new Date().toISOString();
          void settingsWriter({
            ai: {
              enabled: false,
              budgetSafetyDisabledAt: disabledAt
            }
          })
            .then((nextSettings) => {
              const status = budget.status(nextSettings);
              broadcastAiBudgetUpdated(status);
              log.warn("AI enrichment disabled by budget circuit breaker", {
                captureId: capture.id,
                triggerSource,
                disabledAt,
                limitedAttemptsLastHour: status.limitedAttemptsLastHour,
                disableThreshold: status.disableThreshold
              });
            })
            .catch((error: unknown) => {
              log.warn("AI enrichment budget auto-disable failed", {
                captureId: capture.id,
                triggerSource,
                message: error instanceof Error ? error.message : String(error)
              });
            });
        }
        return validationError(
          budgetDecision.shouldDisableAi ? "ai_budget_safety_disabled" : "ai_budget_limited",
          budgetDecision.shouldDisableAi
            ? "AI enrichment was disabled after repeated budget exhaustion"
            : "AI enrichment is in budget-limited slow mode"
        );
      }
      log.info("capture enrichment budget consumed", {
        captureId: capture.id,
        captureKind: capture.kind,
        sourceAppName: capture.source_app_name,
        sourceAppBundleId: capture.source_app_bundle_id,
        triggerSource,
        bucketBefore: budgetDecision.before,
        bucketAfter: budgetDecision.after
      });
      bucketBefore = budgetDecision.before;
      bucketAfter = budgetDecision.after;
    }
    // `ai.defaults.enrichment.provider` is a BACKEND selector ("" / codex →
    // Codex; "acp:<id>" → an ACP agent). The selected model is resolved against
    // that backend so an ACP run carries its OWN model id (or "" → agent
    // default), not a Codex fallback. Computed here so the run record reports
    // the model that will actually run — and so it is SNAPSHOT at enqueue
    // time. Re-reading the setting inside `runCaptureEnrichment` would mean a
    // Settings flip mid-run silently swaps providers and skews run metrics.
    const primary = resolveEnrichmentBackendPlan(settings, managedEnrichment, turnTimeoutMs, params?.turnTimeoutMs);
    // Armed when the fallback runs on another backend than the primary
    // (`enrichmentFallbackFor`). Resolved from the same snapshot, so a
    // Settings change mid-run can't swap either backend. Resolved only if
    // the hop happens: the catalog listing above runs for a Codex PRIMARY, so
    // a Codex fallback learns the managed caption model here, when needed —
    // a local-first setup lists no Codex models while its primary answers.
    const fallbackDefault = enrichmentFallbackFor(settings);
    const fallbackSettings = fallbackDefault === null
      ? null
      : settingsWithEnrichmentDefault(settings, fallbackDefault);
    const authorizeFallbackImageSend = fallbackDefault === null ? undefined : appleFallbackImageSendGuard(settings, settingsReader);
    const resolveFallback = fallbackSettings === null
      ? undefined
      : async (): Promise<EnrichmentBackendPlan> => {
        if (authorizeFallbackImageSend !== undefined) await authorizeFallbackImageSend();
        const catalogKey = codexCatalogKey(fallbackSettings);
        const { provider, model } = fallbackSettings.ai.defaults.enrichment;
        const codexBacked = enrichmentAcpAgentId(fallbackSettings) === undefined &&
          provider?.startsWith("custom:") !== true && !isAppleFmProvider(provider);
        if (refreshDefaultsBeforeEnrichment && codexBacked && !model &&
            !managedEnrichmentByCatalog.has(catalogKey)) {
          const catalog = await bus.dispatch("codex:models", {}, { principal: "ipc" });
          if (!catalog.ok) log.warn("Codex enrichment catalog unavailable", { code: catalog.error.code });
        }
        return resolveEnrichmentBackendPlan(
          fallbackSettings,
          managedEnrichmentByCatalog.get(catalogKey) ?? undefined,
          turnTimeoutMs,
          params?.turnTimeoutMs
        );
      };
    // No await between the final eligibility read and claiming the capture.
    if (stillEligible && !stillEligible()) {
      return validationError("repair_skipped", "Capture no longer eligible");
    }
    const run = createAiRun({
      captureId: capture.id,
      codexCommand,
      triggerSource,
      selectedModel: primary.selectedModel,
      request: {
        media: {
          maxLongEdgePx: DEFAULT_ENRICHMENT_IMAGE_MAX_EDGE_PX,
          // The still format is chosen at the turn, for the active backend.
          ...(capture.kind === "video" ? { format: "jpeg" } : {}),
          samples:
            capture.kind === "video" && capture.video !== null && capture.video !== undefined
              ? [15, 50, 85]
              : undefined
        }
      }
    });
    const enrichment = setLatestEnrichmentRun(capture.id, run.id);
    broadcastAiRunUpdated({ run, enrichment });
    // Source-path resolution (re-extracting source.png from the
    // bundle when Storage → Clear/Trim wiped the per-capture cache)
    // happens INSIDE runCaptureEnrichment so the extraction cost
    // doesn't block the bus dispatch and any extraction failure
    // flows through the same failAiRun + broadcast path as every
    // other enrichment error — no zombie "run started" state.
    void runCaptureEnrichment({
      runId: run.id,
      capture,
      metadata: {
        sourceAppName: capture.source_app_name,
        sourceAppBundleId: capture.source_app_bundle_id,
        captureKind: capture.kind,
        widthPx: capture.width_px,
        heightPx: capture.height_px,
        capturedAt: capture.captured_at,
        // Bias Codex toward tags the user already curates. 20 is enough
        // to cover common cases (workflow, content-type, screen-type
        // facets) without bloating the system prompt for every snap.
        existingUserTags: getTopUserTags(20),
        videoDurationSec: capture.kind === "video" ? capture.video?.durationSec ?? null : null
      },
      command: codexCommand,
      env: codexEnvForProfile(settings.codex.profile),
      settingsReader,
      primary,
      ...(resolveFallback !== undefined ? { resolveFallback } : {}),
      ...(authorizeFallbackImageSend !== undefined ? { authorizeFallbackImageSend } : {}),
      primaryHealth,
      onPrimaryRecovered,
      triggerSource,
      budgetBefore: bucketBefore,
      budgetAfter: bucketAfter,
      ctx,
      clientFactory,
      closeClientAfterRun
    });
    return ok({ runId: run.id });
  };

  bus.register("codex:enrich", (req, ctx) => enqueueEnrichment(req, ctx, "live"));

  bus.register("codex:enrichment", async (req) => {
    return ok(getCaptureEnrichment(req.captureId));
  });

  bus.register("codex:enrichmentsForCaptures", async (req) => {
    return ok(getEnrichmentSummaries(req.captureIds));
  });

  bus.register("codex:acceptTitle", async (req) => {
    const parsed = AcceptTitleRequestSchema.safeParse(req);
    if (!parsed.success) {
      return validationError("invalid_request", parsed.error.message);
    }
    try {
      const enrichment = acceptTitle(parsed.data.captureId, parsed.data.title);
      broadcastAiRunUpdated({ run: null, enrichment });
      return ok(enrichment);
    } catch (error) {
      return mapError(error);
    }
  });

  bus.register("codex:acceptDescription", async (req) => {
    const parsed = AcceptDescriptionRequestSchema.safeParse(req);
    if (!parsed.success) {
      return validationError("invalid_request", parsed.error.message);
    }
    try {
      const enrichment = acceptDescription(parsed.data.captureId, parsed.data.description);
      scheduleRepack(parsed.data.captureId);
      broadcastAiRunUpdated({ run: null, enrichment });
      return ok(enrichment);
    } catch (error) {
      return mapError(error);
    }
  });

  bus.register("codex:acceptFilenameStem", async (req) => {
    const parsed = AcceptFilenameStemRequestSchema.safeParse(req);
    if (!parsed.success) {
      return validationError("invalid_request", parsed.error.message);
    }
    try {
      const enrichment = acceptFilenameStem(parsed.data.captureId, parsed.data.filenameStem);
      await tryRenameCaptureAssetToEffectiveFilename(parsed.data.captureId);
      broadcastAiRunUpdated({ run: null, enrichment });
      return ok(enrichment);
    } catch (error) {
      return mapError(error);
    }
  });

  bus.register("codex:acceptAllDrafts", async (req) => {
    const parsed = AcceptAllDraftsRequestSchema.safeParse(req);
    if (!parsed.success) {
      return validationError("invalid_request", parsed.error.message);
    }
    try {
      // Spread `parsed.data` so undefined fields stay undefined rather
      // than being explicitly enumerated — keeps the repo signature
      // clean.
      const enrichment = acceptAllDrafts(parsed.data);
      if ((parsed.data.description ?? "").trim().length > 0) {
        scheduleRepack(parsed.data.captureId);
      }
      if (parsed.data.filenameStem !== undefined) {
        await tryRenameCaptureAssetToEffectiveFilename(parsed.data.captureId);
      }
      broadcastAiRunUpdated({ run: null, enrichment });
      return ok(enrichment);
    } catch (error) {
      return mapError(error);
    }
  });

  bus.register("codex:acceptTag", async (req) => {
    const parsed = AcceptTagRequestSchema.safeParse(req);
    if (!parsed.success) {
      return validationError("invalid_request", parsed.error.message);
    }
    try {
      const enrichment = acceptSuggestedTag(parsed.data.captureId, parsed.data.tagId);
      scheduleRepack(parsed.data.captureId);
      broadcastAiRunUpdated({ run: null, enrichment });
      return ok(enrichment);
    } catch (error) {
      return mapError(error);
    }
  });

  bus.register("codex:rejectTag", async (req) => {
    const parsed = RejectTagRequestSchema.safeParse(req);
    if (!parsed.success) {
      return validationError("invalid_request", parsed.error.message);
    }
    try {
      const enrichment = rejectSuggestedTag(parsed.data.captureId, parsed.data.tagId);
      broadcastAiRunUpdated({ run: null, enrichment });
      return ok(enrichment);
    } catch (error) {
      return mapError(error);
    }
  });

  bus.register("codex:runStatus", async (req) => {
    return ok(getAiRun(req.runId));
  });

  bus.register("codex:budgetStatus", async () => {
    let settings: Settings;
    try {
      settings = await settingsReader();
    } catch (error) {
      return err({
        kind: "settings",
        code: "read_failed",
        message: error instanceof Error ? error.message : String(error),
        cause: error
      });
    }
    return ok(budget.status(settings));
  });

  bus.register("codex:models", async (req) => {
    const startedAt = performance.now();
    const parsed = parseCodexModelsRequest(req);
    if (!parsed.ok) return parsed;
    const includeHidden = parsed.value.includeHidden;
    log.info("codex:models request received", { includeHidden });
    let settings: Settings;
    try {
      settings = await settingsReader();
    } catch (error) {
      log.warn("codex:models settings read failed", {
        includeHidden,
        durationMs: Math.round(performance.now() - startedAt),
        message: error instanceof Error ? error.message : String(error)
      });
      return err({
        kind: "settings",
        code: "read_failed",
        message: error instanceof Error ? error.message : String(error),
        cause: error
      });
    }
    const command = codexCommandForSettings(settings);
    const env = codexEnvForProfile(settings.codex.profile);
    const codexHome = env["CODEX_HOME"] ?? null;
    const profile = settings.codex.profile.length > 0 ? settings.codex.profile : "(default)";
    let selectedModel = enrichmentModelForSettings(settings);
    log.info("codex:models listing", {
      command,
      codexHome,
      profile,
      selectedModel,
      includeHidden
    });
    try {
      const inFlightKey = JSON.stringify([command, codexHome ?? "", includeHidden]);
      let listing = modelListInFlight.get(inFlightKey);
      if (listing === undefined) {
        listing = modelLister({ command, env, includeHidden });
        modelListInFlight.set(inFlightKey, listing);
      } else {
        log.info("codex:models joined in-flight listing", {
          command,
          codexHome,
          profile,
          selectedModel,
          includeHidden
        });
      }
      let models: CodexModelOption[];
      try {
        models = await listing;
      } finally {
        if (modelListInFlight.get(inFlightKey) === listing) {
          modelListInFlight.delete(inFlightKey);
        }
      }
      // Persist id → displayName so the usage strip can show a Codex run's
      // friendly model name (the run record only stores the id).
      saveCodexModelLabels(models);
      const managed = resolveManagedCodexEnrichmentModel(models);
      managedEnrichmentByCatalog.set(codexCatalogKey(settings), managed ?? null);
      const reconciled = await modelDefaultsReconciler(models, { command, profile: settings.codex.profile });
      selectedModel = enrichmentModelForSettings(reconciled, managed?.id);
      models = applyCodexModelVisibility(models, includeHidden);
      const modelIds = models.map((model) => model.id);
      const imageCapableModelIds = models
        .filter(
          (model) =>
            model.inputModalities.includes("text") && model.inputModalities.includes("image")
        )
        .map((model) => model.id);
      const logPayload = {
        command,
        codexHome,
        profile,
        selectedModel,
        includeHidden,
        count: models.length,
        imageCapableCount: imageCapableModelIds.length,
        modelIds,
        imageCapableModelIds,
        durationMs: Math.round(performance.now() - startedAt)
      };
      if (models.length === 0) {
        log.warn("codex:models returned no models", logPayload);
      } else {
        log.info("codex:models listed models", logPayload);
      }
      return ok({ models, selectedModel });
    } catch (error) {
      log.warn("codex:models failed", {
        command,
        codexHome,
        profile,
        selectedModel,
        includeHidden,
        durationMs: Math.round(performance.now() - startedAt),
        message: error instanceof Error ? error.message : String(error)
      });
      return err({
        kind: "unknown",
        code: "codex_models_failed",
        message: error instanceof Error ? error.message : String(error),
        cause: error
      });
    }
  });

  bus.register("codex:usageSummary", async (req) => {
    if (!isUsageSummaryWindow(req.window)) {
      return validationError("invalid_request", "usage summary window must be 24h, 7d, or 30d");
    }
    refreshKnownAiUsagePrices();
    return ok(getAiUsageSummary(req.window));
  });

  bus.register("codex:usageRuns", async (req) => {
    const parsed = parseUsageRunsPage(req);
    if (!parsed.ok) return parsed;
    refreshKnownAiUsagePrices();
    return ok(listAiUsageRuns(parsed.value));
  });

  bus.register("codex:usageRunDetail", async (req) => {
    if (typeof req.runId !== "string" || req.runId.trim() === "") {
      return validationError("invalid_request", "runId is required");
    }
    refreshKnownAiUsagePrices();
    const detail = getAiRunUsageDetail(req.runId);
    if (detail === null) return ok(null);
    // Custom names are scoped to the run's provider UUID; built-in labels
    // resolve from ACP then Codex caches. Never cross those namespaces.
    return ok(
      withUsageModelLabels(detail, (id) => findAcpModelLabel(id) ?? findCodexModelLabel(id),
        detail.modelProvider?.startsWith("custom:") ? (await settingsReader()).ai.customModels : [])
    );
  });

  bus.register("codex:cancel", async (req) => {
    activeRuns.get(req.runId)?.abort();
    activeRuns.delete(req.runId);
    const run = cancelAiRun(req.runId);
    const enrichment = run?.captureId ? getCaptureEnrichment(run.captureId) : null;
    broadcastAiRunUpdated({ run, enrichment });
    return ok(undefined);
  });

  const enrichAliases = {
    "codex:annotate": "annotate",
    "codex:describe": "describe",
    "codex:tag": "tag",
    "codex:filename": "filename",
    "codex:sensitiveScan": "sensitive-scan"
  } as const;
  for (const [name, fallbackTriggerSource] of Object.entries(enrichAliases) as Array<
    [keyof typeof enrichAliases, (typeof enrichAliases)[keyof typeof enrichAliases]]
  >) {
    bus.register(name, async (req, ctx) => {
      return bus.dispatch(
        "codex:enrich",
        {
          captureId: req.captureId,
          triggerSource: triggerSourceOrDefault(req.triggerSource, fallbackTriggerSource)
        },
        {
          principal: ctx.principal,
          cancellationKey: req.captureId
        }
      );
    });
  }

  return {
    enrich: async (captureId, stillEligible) => {
      try {
        return await enqueueEnrichment(
          { captureId },
          // The scope a bus dispatch keyed by capture id gets, so deleting
          // the capture still aborts the run.
          { signal: bus.cancellationSignal(captureId), principal: "ipc" },
          "operator-repair",
          stillEligible
        );
      } catch (cause) {
        // What the bus turns a throwing handler into, so one bad capture
        // fails on its own instead of ending the whole re-run.
        log.error("repair enrichment threw", {
          captureId,
          message: cause instanceof Error ? cause.message : String(cause)
        });
        return handlerThrewResult(cause);
      }
    },
    dispatchIntervalMs: async () => {
      try {
        const settings = await settingsReader();
        return aiEnrichmentRefillIntervalMs(effectiveAiEnrichmentRateLimit(settings.ai.enrichmentRateLimit));
      } catch {
        // The next `enrich` reports the read failure and stops the job.
        return AI_ENRICHMENT_BUDGET_DEFAULTS.refillIntervalMs;
      }
    }
  };
}

async function runCaptureEnrichment(params: {
  runId: string;
  capture: CaptureRecord;
  metadata: CaptureEnrichmentPromptMetadata;
  command: string;
  /** Process env for the spawned Codex (CODEX_HOME for the selected profile). */
  env?: NodeJS.ProcessEnv;
  /**
   * Re-read just before the result is persisted so a `auto-accept`
   * toggle the user flipped DURING the run is honored — not the
   * value captured at enqueue. Reading at completion matches what
   * the float-over checkbox visibly promises.
   */
  settingsReader: SettingsReader;
  /** The backend `ai.defaults.enrichment` selects. */
  primary: EnrichmentBackendPlan;
  /** The eligible `ai.enrichmentFallback`. The run moves here once, for an
   *  unreachable primary or a typed refusal from Apple's native primary. */
  resolveFallback?: () => Promise<EnrichmentBackendPlan>;
  /** Recheck off-device approval again at the transport's image-send boundary. */
  authorizeFallbackImageSend?: () => Promise<void>;
  /** Which primaries are down right now; one per registration. */
  primaryHealth: EnrichmentPrimaryHealth;
  /** A primary that runs could not reach answered again. */
  onPrimaryRecovered: (recovery: EnrichmentPrimaryRecovery) => void;
  triggerSource: AiEnrichmentTriggerSource;
  budgetBefore: AiEnrichmentBudgetStatus;
  budgetAfter: AiEnrichmentBudgetStatus;
  ctx: CommandContext;
  clientFactory: CodexClientFactory;
  closeClientAfterRun: boolean;
}): Promise<void> {
  const captureId = params.capture.id;
  // The backend actually running this enrichment, for the logs (enrichment is
  // no longer always Codex). Both move to the fallback if the run does.
  let active = params.primary;
  let provider = active.provider;
  const startedAt = performance.now();
  const abortController = new AbortController();
  const abortFromContext = (): void => abortController.abort();
  params.ctx.signal.addEventListener("abort", abortFromContext, { once: true });
  if (params.ctx.signal.aborted) abortController.abort();
  activeRuns.set(params.runId, abortController);

  let prepared: PreparedEnrichmentImage | PreparedEnrichmentVideoFrames | null = null;
  const scratchMedia: Array<PreparedEnrichmentImage | PreparedEnrichmentVideoFrames> = [];
  let client: EnrichmentBackend | null = null;
  let slot: ReturnType<EnrichmentQueue["acquire"]> | undefined;
  const savePendingUsage = (modelProvider: string): void => {
    saveAiRunUsage({ aiRunId: params.runId, modelProvider,
      usageStatus: "unavailable", usageUnavailableReason: "Run queued or in progress",
      cost: { status: "unavailable", reason: "usage unavailable" } });
  };
  // A Direct API backend shares its connection's concurrency slots with every
  // other run on that endpoint; wait for one before talking to it.
  const enterBackend = async (plan: EnrichmentBackendPlan): Promise<void> => {
    if (plan.customConnection) {
      slot = directEnrichmentQueue.acquire(plan.customConnection.id,
        customEnrichmentConcurrency(plan.customConnection), abortController.signal);
      await slot.ready;
    }
    if (plan.appleFm) {
      // One on-device run at a time, in capture order: the model shares this
      // Mac's memory with whatever the user is doing.
      slot = directEnrichmentQueue.acquire(APPLE_FM_QUEUE_LANE, APPLE_FM_QUEUE_CONCURRENCY,
        abortController.signal);
      await slot.ready;
    }
  };
  // Test-provided Codex clients may need close; the ACP wrapper's close() is a
  // no-op (its runs ride the shared pooled agent process).
  const releaseClient = async (plan: EnrichmentBackendPlan): Promise<void> => {
    if (!params.closeClientAfterRun && plan.acpAgentId === undefined) return;
    await client?.close().catch((error: unknown) => {
      log.warn("enrichment client close failed", {
        runId: params.runId,
        message: error instanceof Error ? error.message : String(error)
      });
    });
  };

  // Leave the primary for the fallback: release what the primary held,
  // resolve the fallback, record the hop on the run and take its slot.
  // Resolving can list the Codex catalog, which has no deadline of its own;
  // the run is already queued or running, so bound it like a turn.
  const moveToFallback = async (resolve: () => Promise<EnrichmentBackendPlan>): Promise<void> => {
    await releaseClient(active);
    client = null;
    slot?.release();
    slot = undefined;
    abortController.signal.throwIfAborted();
    const fallback = await withTurnTimeout(resolve(), active.turnTimeoutMs, () => abortController.abort());
    abortController.signal.throwIfAborted();
    log.debug("capture enrichment fallback resolved", {
      runId: params.runId,
      fallbackProvider: fallback.provider,
      selectedModel: fallback.selectedModel
    });
    const primaryProvider = active.provider;
    active = fallback;
    provider = fallback.provider;
    const moved = markAiRunFallback(params.runId, primaryProvider, fallback.selectedModel);
    savePendingUsage(fallback.provider);
    broadcastAiRunUpdated({ run: moved, enrichment: getCaptureEnrichment(captureId) });
    await enterBackend(fallback);
  };
  const resolveFallback = params.resolveFallback;
  const health = params.primaryHealth;
  // The primary returned a caption: if runs could not reach it before, say
  // so once.
  const endPrimaryOutage = (primaryProvider: string): void => {
    const outage = health.endOutage(primaryProvider);
    if (outage === null) return;
    params.onPrimaryRecovered({
      provider: primaryProvider,
      downSince: new Date(outage.downSince).toISOString(),
      upAt: new Date(outage.upAt).toISOString()
    });
  };

  try {
    // A primary that was just unreachable goes straight to the fallback: no
    // connect attempt and no per-capture warning until its window expires.
    const primaryDown = resolveFallback !== undefined && health.isDown(active.provider);
    if (primaryDown) {
      log.debug("capture enrichment primary marked down; using fallback", {
        runId: params.runId,
        captureId,
        provider
      });
      await moveToFallback(resolveFallback);
    } else {
      if (active.selectedProvider !== undefined) savePendingUsage(active.provider);
      await enterBackend(active);
    }
    if (params.ctx.signal.aborted) abortController.abort();
    abortController.signal.throwIfAborted();
    const running = markAiRunRunning(params.runId);
    broadcastAiRunUpdated({
      run: running,
      enrichment: getCaptureEnrichment(captureId)
    });

    const metadata: CaptureEnrichmentPromptMetadata = { ...params.metadata };
    const prepareMedia = async (
      stillFormat: EnrichmentStillFormat
    ): Promise<PreparedEnrichmentImage | PreparedEnrichmentVideoFrames> => {
      if (prepared !== null && ("frames" in prepared || prepared.format === stillFormat)) {
        return prepared;
      }
      // Storage can evict a bundle's extracted source while the primary is
      // running. Resolve it again whenever an attempt needs a new derivative.
      const sourcePath = await ensureEffectiveSrcPath(params.capture);
      const abortSignal = abortController.signal;
      if (metadata.captureKind !== "video") {
        // A fallback may require a different encoding of the original still.
        return prepareEnrichmentImage(sourcePath, { format: stillFormat, abortSignal });
      }
      const durationSec = metadata.videoDurationSec;
      if (typeof durationSec !== "number" || !Number.isFinite(durationSec) || durationSec < 0) {
        throw new Error("video capture enrichment requires duration metadata");
      }
      const video = await prepareEnrichmentVideoFrames(sourcePath, {
        durationSec,
        sourceWidthPx: metadata.widthPx,
        sourceHeightPx: metadata.heightPx,
        abortSignal
      });
      metadata.videoFrameSamples = video.frames.map(({ positionPct, timestampSec }) => ({
        positionPct,
        timestampSec
      }));
      return video;
    };

    const runTurn = async (
      plan: EnrichmentBackendPlan,
      authorizeImageSend?: () => Promise<void>
    ): Promise<Result<CaptureEnrichmentResponse, unknown>> => {
      const acpAgentId = plan.acpAgentId;
      let stillFormat: EnrichmentStillFormat = "jpeg";
      abortController.signal.throwIfAborted();
      try {
        if (plan.appleFm) {
          const nativeRun = await resolveNativeCaptionRunner();
          client = new AppleFmEnrichmentBackend(nativeRun === null ? {} : { nativeRun });
        } else if (plan.selectedProvider?.startsWith("custom:")) {
          const service = getCustomModelService();
          const selected = await service.selected(plan.selectedProvider, plan.selectedModel);
          if (plan.customModel && (selected.connectionId !== plan.customModel.connectionId
            || selected.baseUrl !== plan.customModel.baseUrl || selected.protocol !== plan.customModel.protocol
            || JSON.stringify(selected.auth) !== JSON.stringify(plan.customModel.auth))) {
            throw new DirectApiError("The connection changed while enrichment was queued. Regenerate to use its new configuration.");
          }
          client = new DirectEnrichmentBackend(selected, service,
            selected.auth.type === "chatgpt" && params.triggerSource === "auto-enrichment"
              ? async () => {
                const blocked = automaticPlanBlock(await params.settingsReader());
                if (blocked) throw new DirectApiError(blocked.message);
              } : undefined);
        } else if (acpAgentId !== undefined) {
          const acpClient = await buildAcpEnrichmentClient(
            acpAgentId,
            plan.acpSettings ?? (await params.settingsReader())
          );
          if (acpClient === null) throw new AcpAgentUnavailableError(acpAgentId);
          client = acpClient;
        } else {
          const codexClient = await params.clientFactory(params.command, params.env);
          client = codexClient;
          stillFormat = codexClient.stillImageFormat ?? "jpeg";
        }
      } catch (error) {
        return err(error);
      }

      // Local preparation and accounting errors fail the run directly.
      // Only the backend attempt result feeds primary health.
      abortController.signal.throwIfAborted();
      const media = await prepareMedia(stillFormat);
      // The per-run accounting describes the latest prepared input handed
      // to a backend. An offline hop may replace it with a new derivative.
      if (prepared !== media) {
        prepared = media;
        scratchMedia.push(media);
        abortController.signal.throwIfAborted();
        replaceAiRunMediaInputs(params.runId, preparedMediaInputs(media));
      }
      const imagePaths = "frames" in media ? media.frames.map((frame) => frame.path) : [media.path];
      log.info("capture enrichment turn starting", {
        runId: params.runId,
        captureId,
        captureKind: metadata.captureKind,
        sourceAppName: metadata.sourceAppName,
        sourceAppBundleId: metadata.sourceAppBundleId,
        triggerSource: params.triggerSource,
        provider,
        preparedMedia: preparedMediaShape(prepared),
        bucketBefore: params.budgetBefore,
        bucketAfter: params.budgetAfter
      });
      // Bound the turn: a stalled agent (the ACP path forwards an abort
      // signal but enforces no deadline) would otherwise leave the run in
      // `running` forever. On timeout we abort the controller (best-effort
      // stop) and the race rejects with EnrichmentTimeoutError → the catch
      // fails the run so the UI shows "could not read … Regenerate".
      abortController.signal.throwIfAborted();
      try {
        return ok(await withTurnTimeout(
          client.enrichCapture({
            imagePaths,
            metadata,
            // Pass the resolved model for BOTH backends. For ACP this is the user's
            // chosen agent model (the kit ignores an unknown id and falls back to the
            // agent default, so a stale value can't break the run); "" → null → agent
            // default. For Codex it's the caption model.
            model: plan.selectedModel.length > 0 ? plan.selectedModel : null,
            ...(acpAgentId === undefined && plan.selectedProvider !== undefined && !plan.appleFm
              ? { modelProvider: plan.selectedProvider }
              : {}),
            effort: plan.effort,
            abortSignal: abortController.signal,
            ...(authorizeImageSend !== undefined ? { authorizeImageSend } : {}),
            // Attribution for a denied sandbox escalation. Enrichment never
            // legitimately asks for a tool / file / network, so if this run does,
            // the error log needs to name the capture that provoked it.
            diagnostics: { runId: params.runId, captureId }
          }),
          plan.turnTimeoutMs,
          () => abortController.abort()
        ));
      } catch (error) {
        return err(error);
      }
    };

    let attempt = await runTurn(active);
    if (!primaryDown) {
      if (attempt.ok) {
        if (health.markUp(active.provider)) {
          log.info("capture enrichment primary reachable again", { runId: params.runId, provider });
        }
        endPrimaryOutage(active.provider);
      } else {
        const primaryError = attempt.error;
        const aborted = abortController.signal.aborted;
        const appleRefusal = active.appleFm && primaryError instanceof AppleFmError && primaryError.code === "refusal";
        if (aborted || (!appleRefusal && !isEnrichmentBackendUnavailable(primaryError))) {
          // It answered, just not with a caption: it is up.
          if (!aborted && health.markUp(active.provider)) {
            log.info("capture enrichment primary reachable again", { runId: params.runId, provider });
          }
          // Not the end of the outage, though: a re-run offered now would
          // fail the same way (a 401 from a model that came back is still a
          // failure). The outage ends on the first caption it returns.
          throw primaryError;
        }
        // A refusal only affects this capture. Reachability failures still
        // track an outage and can put later captures straight on the fallback.
        if (!appleRefusal) health.noteUnreachable(active.provider);
        if (resolveFallback === undefined) throw primaryError;
        if (!appleRefusal) {
          const details = {
            runId: params.runId,
            captureId,
            triggerSource: params.triggerSource,
            provider,
            message: agentErrorMessage(primaryError)
          };
          if (health.markDown(active.provider)) {
            log.warn("capture enrichment primary unreachable; using fallback until it answers", {
              ...details,
              recheckAfterMs: ENRICHMENT_PRIMARY_DOWN_MS
            });
          } else {
            log.debug("capture enrichment primary still unreachable; using fallback", details);
          }
        }
        await moveToFallback(resolveFallback);
        attempt = await runTurn(active, params.authorizeFallbackImageSend);
      }
    }
    if (!attempt.ok) throw attempt.error;
    const response = attempt.value;
    abortController.signal.throwIfAborted();

    // A "completed but blank" reply is a failure, not a success. The result
    // schema defaults title/description/ocrText to "", so an agent that returns
    // {} or empty values (seen with Grok) would otherwise persist an all-empty
    // enrichment + mark the run completed → the toast/rail show nothing with no
    // way to retry. Treat all-empty as a failure so the UI surfaces "could not
    // read … Regenerate".
    if (isEnrichmentResultEmpty(response.result)) {
      throw new Error(
        `${response.modelProvider ?? provider} returned an empty enrichment ` +
          "(no title, description, tags, or text)"
      );
    }

    const latencyMs = Math.round(performance.now() - startedAt);
    // Read settings at completion (not at enqueue) so the auto-accept
    // checkbox the user just toggled in the float-over toast wins over
    // whatever was set when the capture happened. Soft-fail: if the
    // read errors, fall back to "don't auto-accept" — the user still
    // sees the suggestion in the toast and can click Use.
    let autoAccept = false;
    try {
      const settings = await params.settingsReader();
      autoAccept =
        settings.ai.enabled &&
        settings.ai.consentAcceptedAt !== null &&
        settings.ai.autoAcceptSuggestions === true;
    } catch (error) {
      log.warn("settings read failed during enrichment completion", {
        captureId,
        message: error instanceof Error ? error.message : String(error)
      });
    }
    abortController.signal.throwIfAborted();
    storeCompletedEnrichment({
      captureId,
      aiRunId: params.runId,
      result: response.result,
      autoAccept
    });
    if (autoAccept) scheduleRepack(captureId);
    const tokens = response.tokens;
    saveAiRunUsage({
      aiRunId: params.runId,
      threadId: response.threadId,
      turnId: response.turnId,
      model: response.model ?? null,
      modelProvider: response.modelProvider ?? null,
      serviceTier: response.serviceTier ?? null,
      usageStatus: tokens === null ? "unavailable" : "available",
      usageUnavailableReason:
        tokens === null
          ? `${response.modelProvider ?? "the agent"} did not report token usage`
          : null,
      tokens,
      cost: estimateAiUsageCost({
        model: response.model ?? null,
        provider: response.modelProvider ?? null,
        serviceTier: response.serviceTier ?? null,
        tokens
      })
    });
    await tryRenameCaptureAssetToEffectiveFilename(captureId);
    const completed = completeAiRun(params.runId, response.result, latencyMs);
    broadcastAiRunUpdated({
      run: completed,
      enrichment: getCaptureEnrichment(captureId)
    });
    log.info("capture enrichment completed", {
      runId: params.runId,
      captureId,
      captureKind: params.metadata.captureKind,
      sourceAppName: params.metadata.sourceAppName,
      sourceAppBundleId: params.metadata.sourceAppBundleId,
      triggerSource: params.triggerSource,
      provider,
      userAgent: response.userAgent,
      threadId: response.threadId,
      turnId: response.turnId,
      latencyMs,
      preparedMedia: preparedMediaShape(prepared),
      outcome: "completed"
    });
  } catch (error) {
    const latencyMs = Math.round(performance.now() - startedAt);
    // A setup failure (terms, model not ready, fm reconfigured) means the
    // cached status is stale; the next Settings read asks macOS again.
    if (error instanceof AppleFmError && error.setupRelated) getAppleFmStatusService().invalidate();
    const isTimeout = error instanceof EnrichmentTimeoutError;
    const isAbort = !isTimeout && (abortController.signal.aborted || (error instanceof DOMException && error.name === "AbortError"));
    try {
      saveAiRunUsage({
        aiRunId: params.runId,
        ...(active !== params.primary || active.selectedProvider !== undefined ? { modelProvider: active.provider } : {}),
        usageStatus: "unavailable",
        usageUnavailableReason: isAbort
          ? "AI run was cancelled before token usage was reported"
          : "No token usage was reported before the run failed",
        cost: { status: "unavailable", reason: "usage unavailable" }
      });
    } catch (usageError) {
      log.warn("AI usage accounting skipped after run failure", {
        runId: params.runId,
        message: usageError instanceof Error ? usageError.message : String(usageError)
      });
    }
    // A timeout is a failure, not a user cancel — phrase it to read after
    // CodexStatusPill's "{provider} could not read this snap: " prefix.
    const message = isTimeout
      ? `the read timed out after ${Math.round(error.timeoutMs / 1000)}s`
      : agentErrorMessage(error);
    const run = isAbort
      ? cancelAiRun(params.runId)
      : failAiRun(params.runId, message, latencyMs);
    broadcastAiRunUpdated({
      run,
      enrichment: getCaptureEnrichment(captureId)
    });
    if (!isAbort) {
      log.warn("capture enrichment failed", {
        runId: params.runId,
        captureId,
        captureKind: params.metadata.captureKind,
        sourceAppName: params.metadata.sourceAppName,
        sourceAppBundleId: params.metadata.sourceAppBundleId,
        triggerSource: params.triggerSource,
        codexCommand: params.command,
        provider,
        preparedMedia: preparedMediaShape(prepared),
        outcome: isTimeout ? "timed-out" : "failed",
        timedOut: isTimeout,
        message
      });
    } else {
      log.info("capture enrichment cancelled", {
        runId: params.runId,
        captureId,
        captureKind: params.metadata.captureKind,
        sourceAppName: params.metadata.sourceAppName,
        sourceAppBundleId: params.metadata.sourceAppBundleId,
        triggerSource: params.triggerSource,
        codexCommand: params.command,
        provider,
        preparedMedia: preparedMediaShape(prepared),
        outcome: "cancelled"
      });
    }
  } finally {
    activeRuns.delete(params.runId);
    params.ctx.signal.removeEventListener("abort", abortFromContext);
    await Promise.all(scratchMedia.map((media) =>
      media.cleanup().catch((error: unknown) => {
        log.warn("enrichment image cleanup failed", {
          runId: params.runId,
          message: error instanceof Error ? error.message : String(error)
        });
      })
    ));
    // The default Codex enrichment wrapper is processless; the app-wide Codex
    // owner closes at app shutdown. Test-provided clients may still need close.
    await releaseClient(active);
    slot?.release();
  }
}
