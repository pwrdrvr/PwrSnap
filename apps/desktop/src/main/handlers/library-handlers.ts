// Command-bus handlers for the `library:*` namespace. Phase 1 wires
// list / byId / delete; Phase 1.9 adds export.

import { listCaptureFamilies, listFamilyMembers } from "../persistence/capture-families-repo";
import {
  createCaptureSet,
  listSetMembers,
  removeCaptureFromSet,
  ungroupCaptureSet
} from "../persistence/capture-sets-repo";
import { BrowserWindow } from "electron";
import {
  ok,
  err,
  EVENT_CHANNELS,
  AddUserTagRequestSchema,
  RemoveUserTagRequestSchema
} from "@pwrsnap/shared";
import {
  validateLibraryDiscovery,
  validateLibraryCounts,
  validateLibraryListByIds,
  validateLibrarySearch
} from "./sizzle-validators";
import { z } from "zod";
import { writeClipboardText } from "../clipboard/system-clipboard";
import { parseEnrichmentRepairOpenRequest } from "../ai/enrichment-repair-open-request";
import { bus } from "../command-bus";
import {
  countCaptures,
  getAppStats,
  getCaptureById,
  getCapturesByIds,
  getKindStats,
  getTotalLive,
  getTrashTotal,
  discoverCaptureSearchFacets,
  hardDeleteCapture,
  listCaptures,
  listSoftDeletedIds,
  restoreCapture,
  searchCaptures,
  softDeleteCapture
} from "../persistence/captures-repo";
import {
  addUserTag,
  listEnrichmentsByCaptureIds,
  removeTag
} from "../persistence/enrichment-repo";
import {
  moveBundlePairToTrash,
  purgeBundlePairFromTrash,
  restoreBundlePairFromTrash,
  scheduleRepack
} from "../persistence/bundle-store";
import {
  moveSourceToTrash,
  purgeCacheForCapture,
  purgeOneFromTrash,
  restoreSourceFromTrash
} from "../persistence/source-store";
import { createMainWindow, findMainLibraryWindow } from "../window";
import { broadcastCapturesChanged, broadcastRendererEventToLocalWindows } from "../events";
import {
  relayCancellationToPeer,
  relayRendererEventToPeer
} from "../process-split/event-relay";
import { getRuntimeProcessRole } from "../process-role";
import { activateForUserSurface } from "../process-split/activate-user-surface";
import { signalLibraryWindowReady } from "../process-split/agent-bridge";
import { getMainLogger } from "../log";

const log = getMainLogger("pwrsnap:library-handlers");

// Captures-changed broadcasts go through events.ts so the renderer's
// useLibrary refetch fires in every window — including, in split mode,
// the peer process's windows (the relay rides the same helper). A
// soft-delete from the library must refresh the agent's float-over and
// vice versa.

/**
 * Bring the singleton Library window forward, creating it if it isn't
 * alive. Returns the window plus a `justCreated` flag — callers that
 * push state to the renderer use it to know whether to wait for the
 * page to load before sending IPC. Window discovery is delegated to
 * `findMainLibraryWindow` (singleton lookup); `createMainWindow` is
 * itself idempotent so the create-fallback is safe to call.
 */
function bringLibraryForward(): {
  window: BrowserWindow;
  justCreated: boolean;
} {
  const existing = findMainLibraryWindow();
  if (existing === null) {
    // Fresh window: do NOT force show() here. createMainWindow wires
    // `showWindowWhenReady`, which shows on `ready-to-show` (after the
    // first layout, before any empty-frame flash) and — via its onShow
    // — activates the app at that same moment. Forcing show() now would
    // surface the unpainted window for the renderer's entire cold load,
    // which in a freshly-spawned library process is ~4-5s of a black
    // frame. Activation rides the show, so we add nothing here.
    return { window: createMainWindow(), justCreated: true };
  }
  // Existing window — already painted; re-surface it immediately.
  if (existing.isMinimized()) existing.restore();
  if (!existing.isVisible()) existing.show();
  existing.focus();
  // Split mode: the supervisor-spawned library process is never
  // activated by Launch Services, so window.focus() alone leaves the
  // window behind the user's frontmost app. No-op off-darwin and in
  // other roles.
  activateForUserSurface();
  // Disarm the agent's cold-launch watchdog: this window is already
  // loaded, so no `did-finish-load` will fire to signal readiness.
  signalLibraryWindowReady();
  return { window: existing, justCreated: false };
}

/** aiRunUpdated fan-out for user tag edits — local windows plus, in
 *  split mode, the peer's (a tag accepted on the float-over must
 *  refresh the Library detail rail, and vice versa). */
function broadcastEnrichmentUpdated(enrichment: unknown): void {
  const payload = { run: null, enrichment };
  broadcastRendererEventToLocalWindows(EVENT_CHANNELS.aiRunUpdated, payload);
  relayRendererEventToPeer(EVENT_CHANNELS.aiRunUpdated, payload);
}

/**
 * Push a `libraryOpenCapture` event to the Library renderer so it can
 * navigate to the capture in Focus mode.
 *
 * Send exactly once, as soon as the window is done loading. Two rules
 * keep that one send from being lost:
 *
 *   • Wait on `did-stop-loading`, never `did-finish-load`. The wait is
 *     entered when `isLoading()` is true, and `isLoading()` only turns
 *     false AT `did-stop-loading`, which comes after `did-finish-load`.
 *     A request that lands between the two sees a window still loading
 *     and would wait for a `did-finish-load` that has already fired: no
 *     send at all, and the Library sits on the grid. That was the
 *     `editor-v2-capture-open` E2E flake (~1 in 40 opens in the Linux
 *     harness, where the spec dispatches right after DOMContentLoaded).
 *     Pair a state check with the event that ends that state.
 *   • The channel is LATCHED in the preload (src/preload/latched-events.ts).
 *     Its listener exists before the page's scripts run and holds the
 *     intent until the Library's React subscriber attaches, so main does
 *     not have to guess when React mounts. It used to guess: a 100ms grace
 *     after load, and a second send 100ms after the first. A resend can
 *     only deliver the intent twice now, so do not bring one back.
 */
function sendOpenCaptureWhenReady(
  window: BrowserWindow,
  captureId: string,
  justCreated: boolean
): void {
  sendLatchedIntentWhenReady(window, EVENT_CHANNELS.libraryOpenCapture, { captureId }, justCreated);
}

/** The same one send, for any channel latched in the preload. */
function sendLatchedIntentWhenReady(
  window: BrowserWindow,
  channel: string,
  payload: unknown,
  justCreated: boolean
): void {
  const send = (): void => {
    if (window.isDestroyed()) return;
    window.webContents.send(channel, payload);
  };
  if (justCreated || window.webContents.isLoading()) {
    window.webContents.once("did-stop-loading", send);
  } else {
    send();
  }
}

/** Combined-mode registration: both halves, the pre-split shape. */
export function registerLibraryHandlers(): void {
  registerLibraryDataHandlers();
  registerLibraryWindowHandlers();
}

/**
 * Pure data verbs — register in BOTH processes in split mode (plan
 * 2026-06-12-001 §D4). The agent's surfaces (tray last-snap, the
 * float-over) read and mutate captures too, and a tray preview asking
 * `library:byId` must NOT resurrect the library process — both sides
 * answer locally against the shared WAL database, and the
 * captures-changed relay keeps the other side's windows fresh.
 */
export function registerLibraryDataHandlers(): void {
  bus.register("library:list", async (req) => {
    const { rows, nextCursor } = listCaptures(req);
    // Unfiltered head-page requests return appStats + totalLive so the
    // sidebar binds without a separate round-trip. Filtered source-app
    // fetches also omit stats; their callers only need rows and would
    // otherwise pay the global stats query on every filter click.
    if (
      req.cursor === undefined &&
      req.appBundleId === undefined &&
      req.appBundleIds === undefined &&
      req.excludeAppBundleIds === undefined
    ) {
      return ok({
        rows,
        nextCursor,
        appStats: getAppStats(),
        totalLive: getTotalLive(),
        kindStats: getKindStats(),
        trashTotal: getTrashTotal()
      });
    }
    return ok({ rows, nextCursor });
  });

  // Exact match-set size for a composed sidebar filter. The renderer
  // applies scope / types / source-app client-side over a partially
  // loaded keyset window, so it can only count the rows it happens to
  // hold — this verb answers for the whole table instead. One COUNT(*)
  // per filter change; see `library:counts` in the protocol for why
  // Sizzle Reels projects are excluded.
  bus.register("library:counts", async (req) => {
    const v = validateLibraryCounts(req);
    if (!v.ok) return err(v.error);
    return ok({ total: countCaptures(v.value) });
  });

  bus.register("library:families", async () => ok({ families: listCaptureFamilies() }));

  bus.register("library:family", async (req) => {
    if (typeof req?.familyId !== "string" || req.familyId.length === 0 || req.familyId.length > 64) {
      return err({
        kind: "validation",
        code: "invalid_family_id",
        message: "library:family requires a familyId"
      });
    }
    return ok({ members: listFamilyMembers(req.familyId) });
  });

  bus.register("library:set", async (req) => {
    if (typeof req?.setId !== "string" || req.setId.length === 0 || req.setId.length > 64) {
      return err({
        kind: "validation",
        code: "invalid_set_id",
        message: "library:set requires a setId"
      });
    }
    return ok({ members: listSetMembers(req.setId) });
  });

  bus.register("library:createSet", async (req) => {
    const rawIds = req?.captureIds;
    if (
      !Array.isArray(rawIds) ||
      rawIds.length < 2 ||
      rawIds.length > 500 ||
      !rawIds.every((id) => typeof id === "string" && id.length > 0 && id.length <= 64)
    ) {
      return err({
        kind: "validation",
        code: "invalid_capture_ids",
        message: "library:createSet requires at least 2 capture IDs"
      });
    }
    const created = createCaptureSet(rawIds);
    if (created === null) {
      return err({
        kind: "validation",
        code: "too_few_live_captures",
        message: "At least 2 live captures are required to create a group"
      });
    }
    for (const id of created.updatedIds) {
      const record = getCaptureById(id);
      if (record !== null && record.kind === "image" && record.bundle_path !== null) {
        scheduleRepack(id);
      }
    }
    broadcastCapturesChanged(created.updatedIds);
    return ok({ setId: created.setId, captureIds: created.captureIds });
  });

  bus.register("library:removeFromSet", async (req) => {
    if (typeof req?.captureId !== "string" || req.captureId.length === 0 || req.captureId.length > 64) {
      return err({
        kind: "validation",
        code: "invalid_capture_id",
        message: "library:removeFromSet requires a captureId"
      });
    }
    const result = removeCaptureFromSet(req.captureId);
    for (const id of result.updatedIds) {
      const record = getCaptureById(id);
      if (record !== null && record.kind === "image" && record.bundle_path !== null) {
        scheduleRepack(id);
      }
    }
    if (result.updatedIds.length > 0) {
      broadcastCapturesChanged(result.updatedIds);
    }
    return ok({
      setId: result.setId,
      remainingCount: result.remainingCount,
      ...(result.unwrappedCaptureId !== null ? { unwrappedCaptureId: result.unwrappedCaptureId } : {})
    });
  });

  bus.register("library:ungroupSet", async (req) => {
    if (typeof req?.setId !== "string" || req.setId.length === 0 || req.setId.length > 64) {
      return err({
        kind: "validation",
        code: "invalid_set_id",
        message: "library:ungroupSet requires a setId"
      });
    }
    const result = ungroupCaptureSet(req.setId);
    for (const id of result.captureIds) {
      const record = getCaptureById(id);
      if (record !== null && record.kind === "image" && record.bundle_path !== null) {
        scheduleRepack(id);
      }
    }
    if (result.captureIds.length > 0) {
      broadcastCapturesChanged(result.captureIds);
    }
    return ok({ captureIds: result.captureIds });
  });

  bus.register("library:byId", async (req) => {
    const record = getCaptureById(req.id);
    return ok(record);
  });

  bus.register("library:listByIds", async (req) => {
    // Validates the ids array (length cap + non-empty strings).
    const v = validateLibraryListByIds(req);
    if (!v.ok) return err(v.error);
    // Batched lookup: one `WHERE id IN (?, ?, …)` against the captures
    // table + one batched `listVideoMetadata` for any video rows in
    // the result. Two round-trips total regardless of input size; the
    // helper returns rows in INPUT order with missing ids silently
    // dropped — see `getCapturesByIds` doc for the full contract.
    const rows = getCapturesByIds(v.ids);
    // Drop soft-deleted rows. The sizzle project view shows what
    // currently exists; if a scene's capture got soft-deleted, the
    // row vanishes from the filtered grid (the underlying SizzleScene
    // stays in the project file, so undeleting the capture brings it
    // back).
    const live = rows.filter((r) => r.deleted_at === null);
    return ok({ rows: live });
  });

  bus.register("library:listByIdsWithMetadata", async (req) => {
    // Same shape as library:listByIds, plus per-row CaptureEnrichment
    // — feeds the Project Asset Cart's right-rail display and the
    // Sizzle Composer chat agent's `library_get_metadata` tool.
    const v = validateLibraryListByIds(req);
    if (!v.ok) return err(v.error);
    const captureRows = getCapturesByIds(v.ids);
    const liveRows = captureRows.filter((r) => r.deleted_at === null);
    // Bulk fetch enrichment for the LIVE rows only — there's no point
    // hydrating enrichment for rows we're about to drop. Returns a
    // Map keyed by captureId; missing keys = no enrichment row =
    // surface as null per the protocol contract.
    const enrichmentByCaptureId = listEnrichmentsByCaptureIds(
      liveRows.map((r) => r.id)
    );
    const rows = liveRows.map((record) => ({
      record,
      enrichment: enrichmentByCaptureId.get(record.id) ?? null
    }));
    return ok({ rows });
  });

  bus.register("library:search", async (req) => {
    const v = validateLibrarySearch(req);
    if (!v.ok) return err(v.error);
    // `searchCaptures` handles the FTS5 join + filter composition +
    // metadata hydration. See its doc for the full query-plan
    // distinction (FTS5 path vs filter-only path).
    const rows = searchCaptures(v.value);
    return ok({ rows });
  });

  bus.register("library:discover", async (req) => {
    const v = validateLibraryDiscovery(req);
    if (!v.ok) return err(v.error);
    // Facets deliberately come from the same live-only persistence layer as
    // library:search. This keeps Trash out of reusable agent filter values.
    return ok(discoverCaptureSearchFacets(v.value));
  });

  bus.register("library:delete", async (req) => {
    const record = getCaptureById(req.id);
    if (record === null) {
      return err({ kind: "validation", code: "not_found", message: `capture not found: ${req.id}` });
    }
    bus.cancel(req.id);
    // Split mode: in-flight work for this capture may live in the
    // OTHER process (the agent's enrichment run) — mirror the cancel.
    relayCancellationToPeer(req.id);
    softDeleteCapture(req.id);
    try {
      if (record.bundle_path !== null) {
        // Bundle-pair trash: both files move to <userData>/.trash/<id>/,
        // paired PNG first (regenerable), bundle second (system of record).
        await moveBundlePairToTrash({
          captureId: req.id,
          bundlePath: record.bundle_path,
          flatPngPath: record.flat_png_path
        });
      } else if (record.legacy_src_path !== null) {
        // Pre-bundle (legacy) capture — trash the single flat PNG.
        await moveSourceToTrash(record.legacy_src_path, record.id);
      }
    } catch (cause) {
      log.warn("library:delete: trash move failed", {
        captureId: req.id,
        message: cause instanceof Error ? cause.message : String(cause)
      });
    }
    broadcastCapturesChanged([req.id]);
    return ok(undefined);
  });

  bus.register("library:restore", async (req) => {
    const record = getCaptureById(req.id);
    if (record === null) {
      return err({ kind: "validation", code: "not_found", message: `capture not found: ${req.id}` });
    }
    if (record.deleted_at === null) {
      // Already live — make this idempotent rather than an error so a
      // double-click on Restore doesn't surface as a failure toast.
      return ok(undefined);
    }
    restoreCapture(req.id);
    try {
      if (record.bundle_path !== null) {
        await restoreBundlePairFromTrash({
          captureId: req.id,
          bundlePath: record.bundle_path,
          flatPngPath: record.flat_png_path
        });
      } else if (record.legacy_src_path !== null) {
        await restoreSourceFromTrash(req.id, record.legacy_src_path);
      }
    } catch (cause) {
      log.warn("library:restore: file restore failed", {
        captureId: req.id,
        message: cause instanceof Error ? cause.message : String(cause)
      });
    }
    broadcastCapturesChanged([req.id]);
    return ok(undefined);
  });

  bus.register("library:purge", async (req) => {
    const record = getCaptureById(req.id);
    if (record === null) {
      return err({ kind: "validation", code: "not_found", message: `capture not found: ${req.id}` });
    }
    if (record.deleted_at === null) {
      return err({
        kind: "validation",
        code: "not_in_trash",
        message: `capture is not in trash: ${req.id}`
      });
    }
    try {
      // Bundle captures live at <userData>/.trash/<id>/{<id>.pwrsnap, <id>.png};
      // legacy captures live as a single <userData>/.trash/<id><ext> file
      // where the extension comes from the original legacy_src_path
      // (PR #64: .png for image, .mp4 for video). Branch on what the
      // record actually has.
      if (record.bundle_path !== null) {
        await purgeBundlePairFromTrash(req.id);
      } else if (record.legacy_src_path !== null) {
        await purgeOneFromTrash(req.id, record.legacy_src_path);
      }
    } catch (cause) {
      log.warn("library:purge: trash file remove failed", {
        captureId: req.id,
        message: cause instanceof Error ? cause.message : String(cause)
      });
    }
    // Drop every cached derivative (image render-cache dir AND, for
    // videos, the GIF/MP4 export-cache dir). SQL CASCADE removes
    // the DB rows pointing at them, but the files themselves don't
    // get cleaned up by foreign keys. Best-effort — log + continue
    // on any rm failure.
    try {
      await purgeCacheForCapture(req.id);
    } catch (cause) {
      log.warn("library:purge: cache cleanup failed", {
        captureId: req.id,
        message: cause instanceof Error ? cause.message : String(cause)
      });
    }
    hardDeleteCapture(req.id);
    broadcastCapturesChanged([req.id]);
    return ok(undefined);
  });

  bus.register("library:purgeAll", async () => {
    const ids = listSoftDeletedIds();
    let removed = 0;
    for (const id of ids) {
      // Look up the row before we hard-delete so we know which
      // extension to look for in trash. PNG vs MP4 vs future kinds
      // all live in the same `.trash/` directory; the basename
      // alone doesn't tell purgeOneFromTrash which file to remove.
      const record = getCaptureById(id);
      try {
        if (record === null) continue;
        if (record.bundle_path !== null) {
          await purgeBundlePairFromTrash(id);
        } else if (record.legacy_src_path !== null) {
          await purgeOneFromTrash(id, record.legacy_src_path);
        }
      } catch (cause) {
        log.warn("library:purgeAll: trash file remove failed", {
          captureId: id,
          message: cause instanceof Error ? cause.message : String(cause)
        });
      }
      try {
        await purgeCacheForCapture(id);
      } catch (cause) {
        log.warn("library:purgeAll: cache cleanup failed", {
          captureId: id,
          message: cause instanceof Error ? cause.message : String(cause)
        });
      }
      hardDeleteCapture(id);
      removed += 1;
    }
    if (removed > 0) broadcastCapturesChanged(ids);
    return ok({ removedCount: removed });
  });

  bus.register("library:addTag", async (req) => {
    const parsed = AddUserTagRequestSchema.safeParse(req);
    if (!parsed.success) {
      return err({
        kind: "validation",
        code: "invalid_request",
        message: parsed.error.message
      });
    }
    try {
      const enrichment = addUserTag(parsed.data.captureId, parsed.data.label);
      scheduleRepack(parsed.data.captureId);
      // Reuse the AI-run broadcast channel — every renderer that cares
      // about a capture's enrichment (DetailRail, FloatOverHost) already
      // subscribes here and refreshes from `payload.enrichment`. A new
      // channel would just be a parallel subscriber on every window for
      // the same shape.
      broadcastEnrichmentUpdated(enrichment);
      return ok(enrichment);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isNotFound = /not found or deleted/.test(message);
      return err({
        kind: "validation",
        code: isNotFound ? "not_found" : "invalid_request",
        message
      });
    }
  });

  bus.register("library:removeTag", async (req) => {
    const parsed = RemoveUserTagRequestSchema.safeParse(req);
    if (!parsed.success) {
      return err({
        kind: "validation",
        code: "invalid_request",
        message: parsed.error.message
      });
    }
    try {
      const enrichment = removeTag(parsed.data.captureId, parsed.data.label);
      scheduleRepack(parsed.data.captureId);
      broadcastEnrichmentUpdated(enrichment);
      return ok(enrichment);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isNotFound = /not found/.test(message);
      return err({
        kind: "validation",
        code: isNotFound ? "not_found" : "invalid_request",
        message
      });
    }
  });
}

/**
 * Window verbs + library-surface-only utilities — library-owned in
 * split mode; the agent forwards these over the bridge (and the
 * forward is what spawns the library process on demand).
 */
export function registerLibraryWindowHandlers(): void {
  bus.register("library:export", async () => {
    // Phase 1.9 fills this in (`pwrsnap export` CLI hook).
    return err({
      kind: "validation",
      code: "not_implemented",
      message: "library:export lands in Phase 1.9"
    });
  });

  bus.register("library:focus", async () => {
    // Singleton: raise the existing library window if alive, otherwise
    // create one. Dock-icon show/hide is owned by the window's
    // `ready-to-show` / `closed` handlers — see createMainWindow in
    // ../window.ts.
    // Cold-launch breadcrumbs are split-mode-only (this handler also runs
    // in combined); single-process logs stay unchanged.
    const splitDiag = getRuntimeProcessRole() === "library";
    if (splitDiag) log.info("library:focus handler: begin");
    bringLibraryForward();
    if (splitDiag) log.info("library:focus handler: done");
    return ok(undefined);
  });

  bus.register("library:openInLibrary", async (req) => {
    const record = getCaptureById(req.captureId);
    if (record === null) {
      return err({
        kind: "validation",
        code: "not_found",
        message: `capture not found: ${req.captureId}`
      });
    }
    if (record.deleted_at !== null) {
      return err({
        kind: "validation",
        code: "deleted",
        message: `capture is in trash: ${req.captureId}`
      });
    }
    const { window: main, justCreated } = bringLibraryForward();
    sendOpenCaptureWhenReady(main, req.captureId, justCreated);
    return ok(undefined);
  });

  bus.register("library:openEnrichmentRepair", async (req) => {
    const request = parseEnrichmentRepairOpenRequest(req?.request);
    if (request === null) {
      return err({ kind: "validation", code: "invalid_request", message: "invalid re-run request" });
    }
    const { window: main, justCreated } = bringLibraryForward();
    sendLatchedIntentWhenReady(main, EVENT_CHANNELS.libraryOpenEnrichmentRepair, request, justCreated);
    return ok(undefined);
  });

  bus.register("clipboard:copyText", async (req) => {
    const parsed = z.object({ text: z.string().max(100_000) }).safeParse(req);
    if (!parsed.success) {
      return err({
        kind: "validation",
        code: "invalid_request",
        message: parsed.error.message
      });
    }
    // Single chokepoint for plain-text clipboard writes. Surfaces (OCR
    // copy, AI-derived text) route here instead of calling
    // `navigator.clipboard.writeText` directly so a future redaction
    // policy or audit hook only plugs in once.
    await writeClipboardText(parsed.data.text);
    return ok(undefined);
  });

  bus.register("editor:open", async (req) => {
    const record = getCaptureById(req.captureId);
    if (record === null) {
      return err({
        kind: "validation",
        code: "not_found",
        message: `capture not found: ${req.captureId}`
      });
    }
    if (record.deleted_at !== null) {
      return err({
        kind: "validation",
        code: "deleted",
        message: `capture is in trash: ${req.captureId}`
      });
    }
    const { window: main, justCreated } = bringLibraryForward();
    sendOpenCaptureWhenReady(main, req.captureId, justCreated);
    log.info("editor opened in library", { captureId: req.captureId });
    return ok(undefined);
  });
}

// Reachability for hard-delete during GC sweeps. Not bus-exposed —
// internal callers only.
//
// The cache purge is as load-bearing here as it is on `library:purge`.
// Boot GC used to drop the rows and leave the per-capture cache dir
// behind, which was tolerable while the orphan was a filmstrip JPEG and a
// small `audio.m4a`. It stopped being tolerable when playback began
// caching a stream-copied rendition — a full second copy of the video, a
// few hundred MB for a long take — that nothing would ever collect again.
// Fire-and-forget: a cache file we fail to unlink must not abort the
// sweep or block startup.
export function gcHardDeleteCaptures(captureIds: string[]): void {
  for (const id of captureIds) {
    hardDeleteCapture(id);
    void purgeCacheForCapture(id).catch((cause: unknown) => {
      log.warn("gc cache purge failed", { captureId: id, cause: String(cause) });
    });
  }
}
