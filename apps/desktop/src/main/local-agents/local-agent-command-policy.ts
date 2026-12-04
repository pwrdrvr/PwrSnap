import type { LocalAgentCapability } from "@pwrsnap/shared";

export type LocalAgentCommandRequirement =
  | { all: readonly LocalAgentCapability[] }
  | { any: readonly LocalAgentCapability[] };

/**
 * Authorization floor for commands reachable from the local-agent MCP surface.
 * Unknown commands are denied. Broader workflow checks may add requirements at
 * the tool boundary, but they may never bypass this floor.
 */
export function localAgentCommandRequirement(
  name: string,
  req: unknown
): LocalAgentCommandRequirement | null {
  switch (name) {
    case "library:list":
    case "library:search":
    case "library:discover":
    case "library:listByIdsWithMetadata":
    case "library:families":
    case "library:family":
    case "library:set":
    case "codex:enrichment":
      return { all: ["library.read"] };

    // These lookup commands support narrowly scoped workflows that already
    // possess a capture/project identifier. Catalog tools separately require
    // library.read before exposing their returned metadata to a model.
    case "library:byId":
      return {
        any: [
          "library.read",
          "capture.edit",
          "trash.write",
          "sizzle.compose",
          "sizzle.preview.read",
          "sizzle.full.read"
        ]
      };

    case "library:delete":
      return { all: ["trash.write"] };

    case "render:composite":
      return { all: ["capture.composite.read"] };

    case "render:captureExport":
      return {
        all: [captureExportVariant(req) === "original"
          ? "capture.original.read"
          : "capture.composite.read"]
      };

    case "codex:libraryChat:create":
    case "codex:libraryChat:list":
    case "codex:libraryChat:send":
    case "codex:libraryChat:wait":
    case "codex:libraryChat:history":
    case "codex:libraryChat:rename":
    case "codex:libraryChat:archive":
    case "codex:libraryChat:interrupt":
    case "codex:libraryChat:approval":
      return { all: ["capture.edit"] };

    case "layers:list":
    case "layers:upsert":
    case "layers:update":
    case "layers:delete":
    case "layers:reorder":
    case "layers:reorderMany":
    case "bundle:cropCanvas":
    case "library:addTag":
    case "library:removeTag":
    case "library:openInLibrary":
    case "editor:open":
    // Video edits — cuts, trims, "cut the still parts". Same grant as
    // drawing on an image: both change what the capture exports, and
    // both are undoable from the Library.
    case "video:edit":
    case "video:setDefaultRange":
    // A duplicate adds a capture rather than changing one, but it is the
    // first half of "make an edited copy": the grant that may draw on a
    // snap may also fork it. The source is never touched. The job list is
    // how a duplicating agent waits out a background video copy; it is
    // not a catalog read.
    case "capture:duplicate":
    case "capture:duplicateJobs":
      return { all: ["capture.edit"] };

    // Reading a video's edit and its activity track. An agent granted
    // only `capture.edit` still has to see the timeline to cut it, the
    // same reasoning that opens `library:byId` to editors. The edit
    // summary is what a with-edits duplicate would carry, so an editor
    // deciding `withEdits` may read it too.
    case "video:inspect":
    case "video:activity":
    case "capture:editSummary":
      return { any: ["library.read", "capture.edit"] };

    case "sizzle:create":
    case "sizzle:delete":
    case "sizzle:toggleScene":
    case "sizzle:update":
    case "sizzle:setTimeline":
    case "sizzle:setBindings":
    case "sizzle:applyLaunchTemplate":
    case "sizzle:alignNarration":
      return { all: ["sizzle.compose"] };
    case "sizzle:prepareNarration":
      return { all: ["sizzle.compose", "sizzle.preview.read"] };
    case "codex:sizzleChat:create":
    case "codex:sizzleChat:list":
    case "codex:sizzleChat:send":
    case "codex:sizzleChat:history":
    case "codex:sizzleChat:rename":
    case "codex:sizzleChat:archive":
    case "codex:sizzleChat:interrupt":
    case "codex:sizzleChat:approval":
      return { all: ["sizzle.compose"] };

    case "sizzle:list":
    case "sizzle:get":
      return {
        any: ["sizzle.compose", "sizzle.preview.read", "sizzle.full.read"]
      };

    case "sizzle:importAsset":
      return { all: ["sizzle.compose", "sizzle.assets.import"] };
    case "sizzle:importCapture":
      return { all: ["sizzle.compose", "capture.composite.read"] };
    case "sizzle:inspectFrames":
    case "sizzle:timelineFrame":
      return { all: ["sizzle.preview.read"] };

    case "sizzle:render":
      return {
        all: [sizzleRenderMode(req) === "preview"
          ? "sizzle.preview.read"
          : "sizzle.full.read"]
      };

    case "sizzle:audioQa":
      return { all: ["sizzle.full.read"] };

    default:
      return null;
  }
}

export function satisfiesLocalAgentCommandRequirement(
  capabilities: readonly LocalAgentCapability[],
  requirement: LocalAgentCommandRequirement
): boolean {
  const held = new Set(capabilities);
  if ("all" in requirement) {
    return requirement.all.every((capability) => held.has(capability));
  }
  return requirement.any.some((capability) => held.has(capability));
}

function captureExportVariant(req: unknown): "composite" | "original" {
  if (typeof req !== "object" || req === null) return "composite";
  return (req as { variant?: unknown }).variant === "original" ? "original" : "composite";
}

function sizzleRenderMode(req: unknown): "preview" | "full" {
  if (typeof req !== "object" || req === null) return "full";
  return (req as { mode?: unknown }).mode === "preview" ? "preview" : "full";
}
