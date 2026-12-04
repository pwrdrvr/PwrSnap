import { useEffect, useRef, type ReactElement } from "react";
import type { CaptureRecord } from "@pwrsnap/shared";
import { cacheUrl, captureSrcUrl } from "../../lib/pwrsnap";
import { DeleteConfirm } from "../shared/DeleteConfirm";
import { PsIcon } from "../shared/PsIcon";

export type GroupFilmstripProps = {
  readonly members: readonly CaptureRecord[];
  readonly activeMemberId: string;
  readonly onSelectMember: (captureId: string) => void;
  readonly onOpenMember?: (captureId: string) => void;
  readonly onRemoveFromGroup: (captureId: string) => void;
  readonly onTrashMember: (captureId: string) => void;
  readonly confirmBeforeTrash: boolean;
  readonly onDontAskAgainTrash?: () => void;
  /** Compact variant for the right inspector rail in Grid mode. */
  readonly compact?: boolean;
};

/**
 * Inline group member strip. Mounted on the Stage (Focus & Reel) so users can
 * inspect, edit, detach, or trash individual snaps in a collapsed group
 * without polluting the main Library reel, and in compact form inside the
 * DetailRail Group Inspector when a group is selected in Grid mode.
 */
export function GroupFilmstrip({
  members,
  activeMemberId,
  onSelectMember,
  onOpenMember,
  onRemoveFromGroup,
  onTrashMember,
  confirmBeforeTrash,
  onDontAskAgainTrash,
  compact = false
}: GroupFilmstripProps): ReactElement | null {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const activeIdx = Math.max(
    0,
    members.findIndex((member) => member.id === activeMemberId)
  );

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (scroller === null) return;
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(activeMemberId)
        : activeMemberId.replace(/"/g, '\\"');
    const el = scroller.querySelector<HTMLElement>(
      `[data-group-member-id="${escaped}"]`
    );
    if (el !== null && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [activeMemberId]);

  if (members.length < 2) return null;

  const isLastPair = members.length === 2;

  return (
    <section
      className={
        "psl__group-strip" + (compact ? " psl__group-strip--compact" : "")
      }
      aria-label={`Group of ${members.length} captures`}
      data-testid={compact ? "group-inspector-strip" : "stage-group-filmstrip"}
    >
      <div className="psl__group-strip-hdr">
        <span className="psl__group-strip-title">
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="7" y="7" width="13" height="13" rx="2" />
            <path d="M4 15V5a2 2 0 0 1 2-2h10" />
          </svg>
          <span>Group · {members.length} snaps</span>
        </span>
        <span className="psl__group-strip-pos" data-testid="group-strip-position">
          {activeIdx + 1} / {members.length}
        </span>
      </div>
      <div className="psl__group-strip-frames" ref={scrollerRef}>
        {members.map((member, index) => {
          const isActive = member.id === activeMemberId;
          return (
            <div
              key={member.id}
              data-group-member-id={member.id}
              className={
                "psl__group-member" +
                (isActive ? " is-active" : "") +
                (member.has_alpha ? " psl__group-member--alpha" : "")
              }
            >
              <button
                type="button"
                className="psl__group-member-btn"
                aria-pressed={isActive}
                aria-label={`Group snap ${index + 1} of ${members.length}`}
                data-testid={`group-member-${member.id}`}
                onClick={() => onSelectMember(member.id)}
                onDoubleClick={() => onOpenMember?.(member.id)}
              >
                {member.kind === "video" ? (
                  <video
                    src={captureSrcUrl(member.id)}
                    preload="metadata"
                    muted
                    playsInline
                  />
                ) : (
                  <img
                    src={cacheUrl(member.id, 140, "webp", member.edits_version)}
                    alt=""
                    loading="lazy"
                    decoding="async"
                  />
                )}
                <span className="psl__group-member-idx" aria-hidden="true">
                  {index + 1}
                </span>
              </button>
              <div className="psl__group-member-actions">
                <button
                  type="button"
                  className="psl__group-member-act"
                  aria-label={`Remove snap ${index + 1} from group`}
                  data-tip="Remove from group"
                  data-tip-detail={
                    isLastPair
                      ? "Keeps both snaps individually in Library"
                      : "Keeps snap individually in Library"
                  }
                  data-testid={`group-member-remove-${member.id}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onRemoveFromGroup(member.id);
                  }}
                >
                  <svg
                    width="11"
                    height="11"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    aria-hidden="true"
                  >
                    <path d="M6 6l12 12M18 6L6 18" />
                  </svg>
                </button>
                <DeleteConfirm
                  message="Move this snap to Trash?"
                  detail={
                    isLastPair
                      ? "The remaining snap becomes standalone. You can undo this."
                      : "Other snaps in the group stay intact. You can undo this."
                  }
                  placement="top"
                  enabled={confirmBeforeTrash}
                  {...(onDontAskAgainTrash !== undefined
                    ? { onDontAskAgain: onDontAskAgainTrash }
                    : {})}
                  onConfirm={() => onTrashMember(member.id)}
                >
                  {(trigger) => (
                    <button
                      type="button"
                      className="psl__group-member-act is-danger"
                      aria-label={`Move snap ${index + 1} to Trash`}
                      data-tip="Move snap to Trash"
                      data-testid={`group-member-trash-${member.id}`}
                      {...trigger}
                    >
                      <PsIcon name="trash" size={11} line={1.4} />
                    </button>
                  )}
                </DeleteConfirm>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
