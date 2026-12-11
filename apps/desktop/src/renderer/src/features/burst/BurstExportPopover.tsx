// Floating export popover for Burst Review: Contact sheet, Copy all (separate
// images), and Zip — matching the Library Cart's export vocabulary so both
// surfaces feel like one app. Nothing here saves to the Library; exporting
// marks the burst delivered so Done / closing skips the discard prompt.

import { useMemo, type ReactElement, type RefObject } from "react";
import {
  CONTACT_SHEET_SIZES,
  CONTACT_SHEET_WIDTHS,
  planContactSheet,
  type BurstFrame,
  type ContactSheetBackground,
  type ContactSheetColumns,
  type ContactSheetLayout,
  type ContactSheetSize,
  type ContactSheetSpacing,
  type RenderPreset
} from "@pwrsnap/shared";
import { useDismissable } from "../../lib/useDismissable";
import { useFocusReturn } from "../../lib/useFocusReturn";
import { FoIcon } from "../float-over/FoIcons";

export type BurstExportMode = "sheet" | "copy" | "zip";

const MODES: ReadonlyArray<{ id: BurstExportMode; label: string }> = [
  { id: "sheet", label: "Contact sheet" },
  { id: "copy", label: "Copy all" },
  { id: "zip", label: "Zip" }
];

const PRESETS: readonly RenderPreset[] = ["low", "med", "high"];
const PRESET_LABELS: Record<RenderPreset, string> = { low: "Low", med: "Med", high: "High" };
const PRESET_HINTS: Record<RenderPreset, string> = { low: "800w", med: "1440w", high: "Full" };
const SIZE_LABELS: Record<ContactSheetSize, string> = { s: "S", m: "M", l: "L" };

/** Columns include `1` (vertical stack — great for GitHub PRs and Slack). */
const COLUMN_CHOICES: readonly ContactSheetColumns[] = ["auto", 1, 2, 3, 4, 6];
const SPACING_LABELS: Record<ContactSheetSpacing, string> = {
  none: "None",
  tight: "Tight",
  roomy: "Roomy"
};
const BACKGROUND_LABELS: Record<ContactSheetBackground, string> = {
  clear: "Clear",
  hatch: "Hatch",
  black: "Black",
  white: "White"
};

export const BURST_COPY_ALL_MAX = 100;
export const BURST_CONTACT_SHEET_MAX = 200;

function Segmented<T extends string | number>({
  label,
  options,
  value,
  onChange,
  render
}: {
  label: string;
  options: readonly T[];
  value: T;
  onChange: (next: T) => void;
  render: (option: T) => ReactElement | string;
}): ReactElement {
  return (
    <div className="ps-burst__pop-field">
      <span className="ps-burst__pop-field-label">{label}</span>
      <div className="ps-burst__pop-seg" role="radiogroup" aria-label={label}>
        {options.map((option) => (
          <button
            key={String(option)}
            type="button"
            role="radio"
            aria-checked={option === value}
            className={"ps-burst__pop-seg-btn" + (option === value ? " is-on" : "")}
            onClick={() => onChange(option)}
          >
            {render(option)}
          </button>
        ))}
      </div>
    </div>
  );
}

export interface BurstExportPopoverProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly surfaceRef: RefObject<HTMLDivElement | null>;
  readonly mode: BurstExportMode;
  readonly onModeChange: (mode: BurstExportMode) => void;
  readonly layout: ContactSheetLayout;
  readonly onLayoutChange: (patch: Partial<ContactSheetLayout>) => void;
  readonly activeSheetSize: ContactSheetSize;
  readonly onSelectSheetSize: (size: ContactSheetSize) => void;
  readonly chosenFrames: readonly BurstFrame[];
  readonly stampTime: boolean;
  readonly busy?: boolean;
  readonly busyKey: string | null;
  readonly copiedKey: string | null;
  readonly onExportSheet: (size: ContactSheetSize, action: "copy" | "save") => void;
  readonly onExportImages: (preset: RenderPreset, action: "copy" | "zip") => void;
  readonly onDragSheet: (size: ContactSheetSize) => void;
  readonly onDragImages: (preset: RenderPreset, kind: "files" | "zip") => void;
}

export function BurstExportPopover({
  open,
  onClose,
  triggerRef,
  surfaceRef,
  mode,
  onModeChange,
  layout,
  onLayoutChange,
  activeSheetSize,
  onSelectSheetSize,
  chosenFrames,
  stampTime,
  busy = false,
  busyKey,
  copiedKey,
  onExportSheet,
  onExportImages,
  onDragSheet,
  onDragImages
}: BurstExportPopoverProps): ReactElement | null {
  useDismissable({
    open,
    onDismiss: onClose,
    surfaceRef,
    triggerRef,
    dismissOnFocusLeave: true
  });
  useFocusReturn({ open, containerRef: surfaceRef, returnFocusRef: triggerRef });

  const sheetDims = useMemo(() => {
    if (!open || chosenFrames.length === 0) return null;
    const images = chosenFrames.map((f) => ({ width: f.widthPx, height: f.heightPx }));
    return Object.fromEntries(
      CONTACT_SHEET_SIZES.map((size) => {
        const plan = planContactSheet({
          images,
          widthPx: CONTACT_SHEET_WIDTHS[size],
          columns: layout.columns,
          spacing: layout.spacing,
          ...(stampTime ? { captionRow: true } : {})
        });
        return [size, { width: plan.width, height: plan.height, columns: plan.columns }];
      })
    ) as Record<ContactSheetSize, { width: number; height: number; columns: number }>;
  }, [open, chosenFrames, layout.columns, layout.spacing, stampTime]);

  if (!open) return null;

  const count = chosenFrames.length;
  const overCap =
    (mode === "copy" && count > BURST_COPY_ALL_MAX) ||
    (mode === "sheet" && count > BURST_CONTACT_SHEET_MAX);
  const disabled = count === 0 || busy || busyKey !== null || overCap;

  return (
    <div
      ref={surfaceRef}
      className="ps-burst__pop"
      role="dialog"
      aria-label="Export chosen burst stills"
      data-testid="burst-export-popover"
    >
      <div className="ps-burst__pop-modes" role="radiogroup" aria-label="Export mode">
        {MODES.map((m) => (
          <button
            key={m.id}
            type="button"
            role="radio"
            aria-checked={m.id === mode}
            className={"ps-burst__pop-mode" + (m.id === mode ? " is-on" : "")}
            onClick={() => onModeChange(m.id)}
          >
            {m.label}
          </button>
        ))}
      </div>

      {mode === "sheet" && (
        <div className="ps-burst__pop-layout">
          <Segmented
            label="Columns"
            options={COLUMN_CHOICES}
            value={layout.columns}
            onChange={(columns) => onLayoutChange({ columns })}
            render={(c) => (c === "auto" ? "Auto" : String(c))}
          />
          <Segmented
            label="Spacing"
            options={["none", "tight", "roomy"] as const}
            value={layout.spacing}
            onChange={(spacing) => onLayoutChange({ spacing })}
            render={(s) => SPACING_LABELS[s]}
          />
          <Segmented
            label="Background"
            options={["clear", "hatch", "black", "white"] as const}
            value={layout.background}
            onChange={(background) => onLayoutChange({ background })}
            render={(b) => (
              <>
                <span className={`ps-burst__swatch ps-burst__sheet-bg--${b}`} aria-hidden="true" />
                {BACKGROUND_LABELS[b]}
              </>
            )}
          />
        </div>
      )}

      {overCap ? (
        <p className="ps-burst__pop-cap">
          {mode === "copy"
            ? `Copy all takes up to ${BURST_COPY_ALL_MAX} images`
            : `A contact sheet takes up to ${BURST_CONTACT_SHEET_MAX} images`}
        </p>
      ) : (
        <div className="ps-burst__pop-cards">
          {mode === "sheet"
            ? CONTACT_SHEET_SIZES.map((size) => {
                const key = `sheet:${size}`;
                const est = sheetDims?.[size];
                const isBusy = busyKey === key;
                const isCopied = copiedKey === key;
                const isSelected = activeSheetSize === size;
                return (
                  <div className="ps-burst__pop-card" key={size}>
                    <button
                      type="button"
                      className={
                        "ps-burst__pop-card-btn" +
                        (isSelected ? " is-default" : "") +
                        (isBusy ? " is-running" : "") +
                        (isCopied ? " is-copied" : "")
                      }
                      data-testid={`burst-export-sheet-${size}`}
                      disabled={disabled}
                      onClick={() => {
                        onSelectSheetSize(size);
                        onExportSheet(size, "copy");
                      }}
                    >
                      <span className="ps-burst__pop-card-label">{SIZE_LABELS[size]}</span>
                      <span className="ps-burst__pop-card-meta">
                        {isBusy
                          ? "Baking…"
                          : isCopied
                            ? "Copied"
                            : est !== undefined
                              ? `${est.width}×${est.height}`
                              : `${CONTACT_SHEET_WIDTHS[size]}w`}
                      </span>
                    </button>
                    <a
                      className="ps-burst__pop-drag"
                      draggable={!disabled}
                      href="#"
                      role="button"
                      data-testid={`burst-drag-sheet-${size}`}
                      aria-label={`Drag the ${SIZE_LABELS[size]} contact sheet PNG out`}
                      data-tip={`Drag the ${SIZE_LABELS[size]} sheet out`}
                      onClick={(e) => e.preventDefault()}
                      onDragStart={(e) => {
                        e.preventDefault();
                        if (disabled) return;
                        onSelectSheetSize(size);
                        onDragSheet(size);
                      }}
                    >
                      <FoIcon name="hand" size={10} />
                      File
                    </a>
                  </div>
                );
              })
            : PRESETS.map((preset) => {
                const key = `${mode}:${preset}`;
                const isBusy = busyKey === key;
                const isCopied = copiedKey === key;
                const dragKind = mode === "copy" ? "files" : "zip";
                const chipLabel = mode === "copy" ? "Files" : "File";
                const chipTip =
                  mode === "copy"
                    ? `Drag the ${PRESET_LABELS[preset]} PNGs out`
                    : `Drag the ${PRESET_LABELS[preset]} Zip out`;
                return (
                  <div className="ps-burst__pop-card" key={preset}>
                    <button
                      type="button"
                      className={
                        "ps-burst__pop-card-btn" +
                        (isBusy ? " is-running" : "") +
                        (isCopied ? " is-copied" : "")
                      }
                      data-testid={`burst-export-${mode}-${preset}`}
                      disabled={disabled}
                      onClick={() => onExportImages(preset, mode === "copy" ? "copy" : "zip")}
                    >
                      <span className="ps-burst__pop-card-label">{PRESET_LABELS[preset]}</span>
                      <span className="ps-burst__pop-card-meta">
                        {isBusy
                          ? mode === "zip"
                            ? "Zipping…"
                            : "Copying…"
                          : isCopied
                            ? "Copied"
                            : PRESET_HINTS[preset]}
                      </span>
                    </button>
                    <a
                      className="ps-burst__pop-drag"
                      draggable={!disabled}
                      href="#"
                      role="button"
                      data-testid={`burst-drag-${mode}-${preset}`}
                      aria-label={chipTip}
                      data-tip={chipTip}
                      onClick={(e) => e.preventDefault()}
                      onDragStart={(e) => {
                        e.preventDefault();
                        if (disabled) return;
                        onDragImages(preset, dragKind);
                      }}
                    >
                      <FoIcon name="hand" size={10} />
                      {chipLabel}
                    </a>
                  </div>
                );
              })}
        </div>
      )}

      <div className="ps-burst__pop-foot">
        <span className="ps-burst__pop-note">
          {mode === "sheet"
            ? "Doesn’t save to Library · click size to copy"
            : mode === "copy"
              ? `Pastes ${count} separate ${count === 1 ? "file" : "files"} · no Library copy`
              : `Saves ${count} ${count === 1 ? "PNG" : "PNGs"} as one .zip · no Library copy`}
        </span>
        {mode === "sheet" && (
          <span className="ps-burst__pop-save">
            <span className="ps-burst__pop-field-label">Save PNG</span>
            {CONTACT_SHEET_SIZES.map((size) => (
              <button
                key={size}
                type="button"
                className="ps-burst__pop-save-btn"
                data-testid={`burst-save-sheet-${size}`}
                disabled={disabled}
                data-tip={`Save the ${SIZE_LABELS[size]} contact sheet`}
                data-tip-detail={`${CONTACT_SHEET_WIDTHS[size]} px wide`}
                onClick={() => {
                  onSelectSheetSize(size);
                  onClose();
                  onExportSheet(size, "save");
                }}
              >
                {SIZE_LABELS[size]}…
              </button>
            ))}
          </span>
        )}
      </div>
    </div>
  );
}
