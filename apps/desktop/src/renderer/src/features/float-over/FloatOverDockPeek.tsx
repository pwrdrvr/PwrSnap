// The card that flies out of the edge tabs when the pointer rests on one:
// the snap at four times the tab's size, its title and age, copy S / M / L
// (the toast's Low / Med / High), Open full size and Move to Trash. When it
// opens and closes is float-over-dock-peek.ts; where it sits is
// `peekLayout` there; FloatOverDock renders it.

import { useEffect, useRef, useState } from "react";
import type { ExportStrategy, FloatOverDockSide } from "@pwrsnap/shared";
import { cacheUrl, captureSrcUrl } from "../../lib/pwrsnap";
import { copyImagePreset, type ImageCopyPreset } from "../../lib/clipboard-copy";
import { resolveImageCopyCards } from "../shared/CopyButton";
import { usePresetRenderMetrics } from "../shared/usePresetRenderMetrics";
import { TrashArmButton } from "../shared/TrashArmButton";
import { FoIcon } from "./FoIcons";
import { dockItemTitle, type DockItem } from "./float-over-dock-model";
import { capturedAtMs, formatThumbAge, useNow, ageTickMs } from "./float-over-age";
import { PEEK_CARD_HEIGHT, PEEK_CARD_WIDTH } from "./float-over-dock-peek";

/** S / M / L on the card; the same presets as Low / Med / High. */
const SIZE_LETTER: Record<ImageCopyPreset, string> = { low: "S", med: "M", high: "L" };
const SIZE_WORD: Record<ImageCopyPreset, string> = { low: "Low", med: "Med", high: "High" };
/** How long a copy button says Copied (or Failed). */
const COPY_FLASH_MS = 1200;

export type FloatOverDockPeekProps = {
  readonly item: DockItem;
  readonly side: FloatOverDockSide;
  /** The export strategy, read once by the dock: the card is swapped for
   *  every tab the pointer crosses, and the strategy is not per snap. */
  readonly strategy: ExportStrategy;
  /** From the top of the window, CSS px (see `peekLayout`). */
  readonly top: number;
  /** The nub's offset from the card's top, centred on its tab. */
  readonly nubTop: number;
  /** Distance from the window's screen-edge side to the card. */
  readonly inset: number;
  readonly onPointerEnter: () => void;
  readonly onPointerLeave: () => void;
  readonly onOpenFull: (captureId: string) => void;
  readonly onTrash: (captureId: string) => void;
};

export function FloatOverDockPeek({
  item,
  side,
  strategy,
  top,
  nubTop,
  inset,
  onPointerEnter,
  onPointerLeave,
  onOpenFull,
  onTrash
}: FloatOverDockPeekProps): React.ReactElement {
  const record = item.record;
  const isVideo = record?.kind === "video";
  const title = dockItemTitle(item);
  const at = record === null ? null : capturedAtMs(record.captured_at);
  const now = useNow(at === null ? null : ageTickMs(at, Date.now()));
  const src =
    record === null
      ? captureSrcUrl(item.captureId)
      : isVideo
        ? null
        : cacheUrl(item.captureId, 800, "webp", record.edits_version);
  const dims =
    record === null ? null : `${record.width_px.toLocaleString()} × ${record.height_px.toLocaleString()}`;

  return (
    <div
      className={`fod-peek fod-peek--${side}`}
      data-testid="float-over-dock-peek"
      data-capture-id={item.captureId}
      style={{
        top,
        width: PEEK_CARD_WIDTH,
        height: PEEK_CARD_HEIGHT,
        ...(side === "right" ? { right: inset } : { left: inset })
      }}
      onMouseEnter={onPointerEnter}
      onMouseLeave={onPointerLeave}
    >
      <span className="fod-peek__nub" style={{ top: nubTop - 6 }} aria-hidden="true" />
      <div className="fod-peek__hdr">
        <span className="fod-peek__title" data-tip={title}>
          {title}
        </span>
        {at !== null ? <span className="fod-peek__age">{formatThumbAge(at, now)}</span> : null}
      </div>
      <div
        className="fod-peek__img"
        onClick={() => onOpenFull(item.captureId)}
      >
        {src !== null ? <img src={src} alt="" draggable={false} /> : null}
        {isVideo ? (
          <span className="fod-peek__play" aria-hidden="true">
            <FoIcon name="play" size={14} />
          </span>
        ) : null}
        {dims !== null ? <span className="fod-peek__dims">{dims}</span> : null}
        <button
          type="button"
          className="fod-peek__open"
          data-tip="Open full size"
          data-tip-detail="View, mark up, crop"
          aria-label={`Open ${title} full size`}
          onClick={(event) => {
            event.stopPropagation();
            onOpenFull(item.captureId);
          }}
        >
          <FoIcon name="expand" size={11} />
          <span className="fod-peek__open-label" aria-hidden="true">
            Open full size
          </span>
        </button>
      </div>
      <div className="fod-peek__row">
        {isVideo ? (
          <span className="fod-peek__note">Click the tab to copy as GIF or MP4.</span>
        ) : record === null ? (
          <span className="fod-peek__note">Click the tab to copy.</span>
        ) : (
          <PeekCopyRow record={record} strategy={strategy} />
        )}
        <TrashArmButton
          className="fod-peek__trash"
          iconSize={14}
          onConfirm={() => onTrash(item.captureId)}
          testId="float-over-dock-peek-trash"
        />
      </div>
    </div>
  );
}

function PeekCopyRow({
  record,
  strategy
}: {
  record: NonNullable<DockItem["record"]>;
  strategy: ExportStrategy;
}): React.ReactElement {
  const metrics = usePresetRenderMetrics(record.id, record.edits_version);
  const cards = resolveImageCopyCards({
    widthPx: record.width_px,
    heightPx: record.height_px,
    devicePixelRatio: record.device_pixel_ratio,
    byteSize: record.byte_size,
    strategy,
    metrics,
    platform: window.pwrsnapApi?.platform
  });
  const [flash, setFlash] = useState<{ preset: ImageCopyPreset; ok: boolean } | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);
  const copy = (preset: ImageCopyPreset): void => {
    void copyImagePreset(record.id, preset).then((result) => {
      if (!mountedRef.current) return;
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      setFlash({ preset, ok: result.ok });
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (mountedRef.current) setFlash(null);
      }, COPY_FLASH_MS);
    });
  };
  return (
    <div className="fod-peek__sizes" role="group" aria-label="Copy">
      {cards.map((card) => {
        const shown = flash?.preset === card.preset ? flash : null;
        return (
          <button
            key={card.preset}
            type="button"
            className={`fod-peek__size${shown !== null ? (shown.ok ? " is-copied" : " is-failed") : ""}`}
            disabled={card.disabled}
            data-tip={`Copy ${SIZE_WORD[card.preset]}`}
            data-tip-detail={card.disabled ? "The snap is too small for this size" : `${card.dim} · ${card.bytes}`}
            aria-label={`Copy ${SIZE_WORD[card.preset]}, ${card.dim}`}
            onClick={() => copy(card.preset)}
          >
            {shown !== null ? (
              <em>{shown.ok ? "Copied" : "Failed"}</em>
            ) : (
              <>
                <b>{SIZE_LETTER[card.preset]}</b>
                <span>{card.dim}</span>
              </>
            )}
          </button>
        );
      })}
    </div>
  );
}
