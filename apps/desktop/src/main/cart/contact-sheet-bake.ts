// Bake a contact sheet PNG: every rendered cart image on one sheet, placed by
// the shared `planContactSheet` geometry. Sizes come from the RENDERED files
// (edits can crop), never from the capture records.

import sharp, { type OverlayOptions } from "sharp";
import {
  CONTACT_SHEET_WIDTHS,
  planContactSheet,
  type ContactSheetBackground,
  type ContactSheetImageSize,
  type ContactSheetLayout,
  type ContactSheetPlan,
  type ContactSheetSize,
  type ContactSheetTile
} from "@pwrsnap/shared";

/** The 45° hatch is a seamless tile: a pixel is dark when (x + y) mod period
 *  falls in the first half, so the stripes meet across every tile edge. */
const HATCH_PERIOD = 16;
const HATCH_DARK = [0x1d, 0x1d, 0x1f, 0xff] as const;
const HATCH_LIGHT = [0x2a, 0x2a, 0x2d, 0xff] as const;

export function hatchTile(period: number = HATCH_PERIOD): Buffer {
  const tile = Buffer.alloc(period * period * 4);
  for (let y = 0; y < period; y++) {
    for (let x = 0; x < period; x++) {
      const color = (x + y) % period < period / 2 ? HATCH_DARK : HATCH_LIGHT;
      tile.set(color, (y * period + x) * 4);
    }
  }
  return tile;
}

function solidBackground(background: ContactSheetBackground): { r: number; g: number; b: number; alpha: number } {
  switch (background) {
    case "black":
      return { r: 0, g: 0, b: 0, alpha: 1 };
    case "white":
      return { r: 255, g: 255, b: 255, alpha: 1 };
    case "clear":
    case "hatch":
      // Hatch paints over a transparent base with a tiled overlay.
      return { r: 0, g: 0, b: 0, alpha: 0 };
  }
}

export type ContactSheetBakeResult = {
  plan: ContactSheetPlan;
};

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Crisp per-tile caption strip rendered beneath a burst tile so timestamps
 * sit in the sheet gutter instead of covering the screenshot's top-left UI.
 */
function captionBarSvg(args: {
  width: number;
  height: number;
  stepNumber: number;
  label: string;
  background: ContactSheetBackground;
}): Buffer {
  const { width, height, stepNumber, label, background } = args;
  const light = background === "white";
  const barFill = light ? "#f1f1f3" : "#141416";
  const barOpacity = background === "clear" ? "0.92" : "1";
  const borderFill = light ? "#d4d4d8" : "#27272a";
  const indexColor = light ? "#c25900" : "#ff8a1f";
  const textColor = light ? "#18181b" : "#f5f2eb";
  const baseFont = Math.max(10, Math.min(18, Math.round(height * 0.44)));
  const indexText = String(stepNumber);
  const fullText = `${indexText}  ${label}`;
  // Shrink font smoothly if a narrow cell has a long timestamp so text never clips.
  const padX = Math.max(8, Math.round(height * 0.34));
  const availW = Math.max(20, width - padX * 2);
  const estCharW = 0.62;
  const fontSize = Math.max(9, Math.min(baseFont, Math.floor(availW / Math.max(1, fullText.length * estCharW))));
  const baselineY = Math.round(height * 0.67);
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="${barFill}" fill-opacity="${barOpacity}"/>`,
    `<rect x="0" y="0" width="${width}" height="1" fill="${borderFill}" fill-opacity="0.8"/>`,
    `<text x="${padX}" y="${baselineY}" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="${fontSize}" font-weight="600">`,
    `<tspan fill="${indexColor}">${escapeXml(indexText)}</tspan>`,
    `<tspan fill="${textColor}" dx="${Math.round(fontSize * 0.65)}" font-weight="500">${escapeXml(label)}</tspan>`,
    `</text>`,
    `</svg>`
  ].join("");
  return Buffer.from(svg, "utf8");
}

/**
 * Lay `imagePaths` (rendered PNGs, in cart order) out at `size` with
 * `layout`, and write the sheet to `destPath`. Throws when an image cannot be
 * read; the caller decides whether that is fatal. Checks `signal` between
 * tiles and before the write.
 */
export async function bakeContactSheet(args: {
  imagePaths: readonly string[];
  size: ContactSheetSize;
  layout: ContactSheetLayout;
  destPath: string;
  /** Optional per-tile captions (same order as `imagePaths`). When non-empty,
   *  reserves a caption bar beneath each cell and draws step + label there. */
  tileLabels?: readonly string[];
  /** Optional per-tile overlay composited onto the resized tile in tile
   *  coordinates (e.g., burst pointer sprites without full-res scratch PNGs). */
  tileOverlay?: (
    index: number,
    tile: ContactSheetTile,
    sourceSize: ContactSheetImageSize
  ) => Promise<OverlayOptions | null>;
  signal?: AbortSignal;
}): Promise<ContactSheetBakeResult> {
  const images: ContactSheetImageSize[] = [];
  for (const path of args.imagePaths) {
    args.signal?.throwIfAborted();
    const meta = await sharp(path).metadata();
    images.push({ width: meta.width ?? 1, height: meta.height ?? 1 });
  }
  const hasCaptions = args.tileLabels !== undefined && args.tileLabels.some((l) => l.length > 0);
  const plan = planContactSheet({
    images,
    widthPx: CONTACT_SHEET_WIDTHS[args.size],
    columns: args.layout.columns,
    spacing: args.layout.spacing,
    ...(hasCaptions ? { captionRow: true } : {})
  });

  const overlays: OverlayOptions[] = [];
  if (args.layout.background === "hatch") {
    overlays.push({
      input: hatchTile(),
      raw: { width: HATCH_PERIOD, height: HATCH_PERIOD, channels: 4 },
      tile: true
    });
  }
  for (const [index, path] of args.imagePaths.entries()) {
    args.signal?.throwIfAborted();
    const tile = plan.tiles[index]!;
    const sourceSize = images[index]!;
    const extraOverlay =
      args.tileOverlay !== undefined ? await args.tileOverlay(index, tile, sourceSize) : null;
    // A fast PNG keeps each tile compact in memory until the composite.
    let input: Buffer;
    if (extraOverlay !== null) {
      const { data, info } = await sharp(path)
        .resize(tile.width, tile.height, { fit: "fill" })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      input = await sharp(data, {
        raw: { width: info.width, height: info.height, channels: info.channels }
      })
        .composite([extraOverlay])
        .png({ compressionLevel: 1 })
        .toBuffer();
    } else {
      input = await sharp(path)
        .resize(tile.width, tile.height, { fit: "fill" })
        .png({ compressionLevel: 1 })
        .toBuffer();
    }
    overlays.push({ input, top: tile.y, left: tile.x });
    const label = args.tileLabels?.[index];
    if (tile.caption !== undefined && label !== undefined && label.length > 0) {
      overlays.push({
        input: captionBarSvg({
          width: tile.caption.width,
          height: tile.caption.height,
          stepNumber: index + 1,
          label,
          background: args.layout.background
        }),
        top: tile.caption.y,
        left: tile.caption.x
      });
    }
  }
  args.signal?.throwIfAborted();
  await sharp({
    create: {
      width: plan.width,
      height: plan.height,
      channels: 4,
      background: solidBackground(args.layout.background)
    }
  })
    .composite(overlays)
    .png()
    .toFile(args.destPath);
  return { plan };
}
