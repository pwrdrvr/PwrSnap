import { inflateSync } from "node:zlib";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import {
  bufferSliceReader,
  detectRasterImageExt,
  encodeRgbaPng,
  extractIcoPng,
  extractPeIconPngFromReader,
  isIcoBuffer,
  isPngBuffer,
  isSafeSvgContent,
  MAX_SVG_ICON_BYTES,
  type BinarySliceReader
} from "../app-icons/icon-formats";

function makeSolidPng(
  width: number,
  height: number,
  rgba: [number, number, number, number] = [10, 20, 30, 255]
): Buffer {
  const pixels = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    pixels[i * 4] = rgba[0];
    pixels[i * 4 + 1] = rgba[1];
    pixels[i * 4 + 2] = rgba[2];
    pixels[i * 4 + 3] = rgba[3];
  }
  return encodeRgbaPng(width, height, pixels);
}

function buildIco(
  entries: Array<{ width: number; height: number; bitCount: number; payload: Buffer }>
): Buffer {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);

  const dir = Buffer.alloc(entries.length * 16);
  let offset = 6 + entries.length * 16;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const base = i * 16;
    dir[base] = entry.width >= 256 ? 0 : entry.width;
    dir[base + 1] = entry.height >= 256 ? 0 : entry.height;
    dir[base + 2] = 0;
    dir[base + 3] = 0;
    dir.writeUInt16LE(1, base + 4);
    dir.writeUInt16LE(entry.bitCount, base + 6);
    dir.writeUInt32LE(entry.payload.length, base + 8);
    dir.writeUInt32LE(offset, base + 12);
    offset += entry.payload.length;
  }
  return Buffer.concat([header, dir, ...entries.map((entry) => entry.payload)]);
}

function decodePngRgba(png: Buffer): { width: number; height: number; rgba: Buffer } {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const idatChunks: Buffer[] = [];
  let offset = 8;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("ascii", offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === "IDAT") idatChunks.push(data);
    offset += 12 + length;
    if (type === "IEND") break;
  }
  const inflated = inflateSync(Buffer.concat(idatChunks));
  const stride = width * 4;
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    expect(inflated[y * (stride + 1)]).toBe(0);
    inflated.copy(rgba, y * stride, y * (stride + 1) + 1, (y + 1) * (stride + 1));
  }
  return { width, height, rgba };
}

function buildDib32(width: number, height: number, alphaByte: number, andMaskByte = 0x00): Buffer {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(width, 4);
  header.writeInt32LE(height * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(0, 16);

  const xorData = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    xorData[i * 4] = 200; // B
    xorData[i * 4 + 1] = 100; // G
    xorData[i * 4 + 2] = 50; // R
    xorData[i * 4 + 3] = alphaByte;
  }
  const andStride = Math.floor((width + 31) / 32) * 4;
  const andData = Buffer.alloc(andStride * height, andMaskByte);
  return Buffer.concat([header, xorData, andData]);
}

function buildDib24(width: number, height: number, andMaskByte = 0x00): Buffer {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(width, 4);
  header.writeInt32LE(height * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(24, 14);
  header.writeUInt32LE(0, 16);

  const xorStride = Math.floor((width * 24 + 31) / 32) * 4;
  const xorData = Buffer.alloc(xorStride * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = y * xorStride + x * 3;
      xorData[idx] = 10; // B
      xorData[idx + 1] = 20; // G
      xorData[idx + 2] = 30; // R
    }
  }
  const andStride = Math.floor((width + 31) / 32) * 4;
  const andData = Buffer.alloc(andStride * height, andMaskByte);
  return Buffer.concat([header, xorData, andData]);
}

function buildDib8(width: number, height: number): Buffer {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(width, 4);
  header.writeInt32LE(height * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(8, 14);
  header.writeUInt32LE(0, 16);
  header.writeUInt32LE(2, 32); // clrUsed = 2

  const palette = Buffer.alloc(8);
  palette[0] = 0;
  palette[1] = 0;
  palette[2] = 255; // red
  const xorStride = Math.floor((width * 8 + 31) / 32) * 4;
  const xorData = Buffer.alloc(xorStride * height, 0);
  const andStride = Math.floor((width + 31) / 32) * 4;
  const andData = Buffer.alloc(andStride * height, 0x00);
  return Buffer.concat([header, palette, xorData, andData]);
}

function buildMinimalPeWithIconGroups(
  pePlus: boolean,
  groups: Array<{
    name?: string;
    id?: number;
    entries: Array<{ id: number; width: number; height: number; bitCount: number; payload: Buffer }>;
  }>
): Buffer {
  const peOffset = 0x80;
  const optSize = pePlus ? 240 : 224;
  const dataDirOffsetInOpt = pePlus ? 112 : 96;
  const rvaCountOffsetInOpt = pePlus ? 108 : 92;
  const sectionTableOffset = peOffset + 24 + optSize;
  const rsrcRva = 0x2000;
  const rsrcRawOffset = 0x400;

  const allIcons = groups.flatMap((g) => g.entries);
  const namedGroups = groups.filter((g) => g.name !== undefined);
  const idGroups = groups.filter((g) => g.name === undefined);
  const orderedSpecGroups = [...namedGroups, ...idGroups];

  const type3DirOff = 32;
  const type3DirSize = 16 + allIcons.length * 8;
  const type14DirOff = type3DirOff + type3DirSize;
  const type14DirSize = 16 + orderedSpecGroups.length * 8;
  const iconLeavesStart = type14DirOff + type14DirSize;
  const groupLeavesStart = iconLeavesStart + allIcons.length * 40;
  let cursor = groupLeavesStart + orderedSpecGroups.length * 40;

  // Name string entries (length-prefixed UTF-16LE)
  const groupNameOffsets = new Map<number, number>();
  for (let i = 0; i < orderedSpecGroups.length; i += 1) {
    const name = orderedSpecGroups[i]!.name;
    if (name !== undefined) {
      groupNameOffsets.set(i, cursor);
      cursor += 2 + name.length * 2;
    }
  }

  const groupDataOffsets: number[] = [];
  for (const group of orderedSpecGroups) {
    groupDataOffsets.push(cursor);
    cursor += 6 + group.entries.length * 14;
  }

  const iconDataOffsets: number[] = [];
  for (const icon of allIcons) {
    iconDataOffsets.push(cursor);
    cursor += icon.payload.length;
  }

  const rsrc = Buffer.alloc(cursor);
  rsrc.writeUInt16LE(2, 14);
  rsrc.writeUInt32LE(3, 16);
  rsrc.writeUInt32LE((0x80000000 | type3DirOff) >>> 0, 20);
  rsrc.writeUInt32LE(14, 24);
  rsrc.writeUInt32LE((0x80000000 | type14DirOff) >>> 0, 28);

  rsrc.writeUInt16LE(allIcons.length, type3DirOff + 14);
  for (let i = 0; i < allIcons.length; i += 1) {
    const icon = allIcons[i]!;
    const leafBase = iconLeavesStart + i * 40;
    rsrc.writeUInt32LE(icon.id, type3DirOff + 16 + i * 8);
    rsrc.writeUInt32LE((0x80000000 | leafBase) >>> 0, type3DirOff + 16 + i * 8 + 4);

    rsrc.writeUInt16LE(1, leafBase + 14);
    rsrc.writeUInt32LE(1033, leafBase + 16);
    rsrc.writeUInt32LE(leafBase + 24, leafBase + 20);
    rsrc.writeUInt32LE(rsrcRva + iconDataOffsets[i]!, leafBase + 24);
    rsrc.writeUInt32LE(icon.payload.length, leafBase + 28);
    icon.payload.copy(rsrc, iconDataOffsets[i]!);
  }

  rsrc.writeUInt16LE(namedGroups.length, type14DirOff + 12);
  rsrc.writeUInt16LE(idGroups.length, type14DirOff + 14);
  for (let i = 0; i < orderedSpecGroups.length; i += 1) {
    const group = orderedSpecGroups[i]!;
    const leafBase = groupLeavesStart + i * 40;
    const entryOff = type14DirOff + 16 + i * 8;
    const nameOff = groupNameOffsets.get(i);
    if (nameOff !== undefined && group.name !== undefined) {
      rsrc.writeUInt16LE(group.name.length, nameOff);
      rsrc.write(group.name, nameOff + 2, "utf16le");
      rsrc.writeUInt32LE((0x80000000 | nameOff) >>> 0, entryOff);
    } else {
      rsrc.writeUInt32LE(group.id ?? 1, entryOff);
    }
    rsrc.writeUInt32LE((0x80000000 | leafBase) >>> 0, entryOff + 4);

    rsrc.writeUInt16LE(1, leafBase + 14);
    rsrc.writeUInt32LE(1033, leafBase + 16);
    rsrc.writeUInt32LE(leafBase + 24, leafBase + 20);
    const dataOff = groupDataOffsets[i]!;
    const dataSize = 6 + group.entries.length * 14;
    rsrc.writeUInt32LE(rsrcRva + dataOff, leafBase + 24);
    rsrc.writeUInt32LE(dataSize, leafBase + 28);

    rsrc.writeUInt16LE(0, dataOff);
    rsrc.writeUInt16LE(1, dataOff + 2);
    rsrc.writeUInt16LE(group.entries.length, dataOff + 4);
    for (let j = 0; j < group.entries.length; j += 1) {
      const icon = group.entries[j]!;
      const base = dataOff + 6 + j * 14;
      rsrc[base] = icon.width >= 256 ? 0 : icon.width;
      rsrc[base + 1] = icon.height >= 256 ? 0 : icon.height;
      rsrc.writeUInt16LE(1, base + 4);
      rsrc.writeUInt16LE(icon.bitCount, base + 6);
      rsrc.writeUInt32LE(icon.payload.length, base + 8);
      rsrc.writeUInt16LE(icon.id, base + 12);
    }
  }

  const totalSize = rsrcRawOffset + rsrc.length;
  const pe = Buffer.alloc(totalSize);
  pe[0] = 0x4d;
  pe[1] = 0x5a;
  pe.writeUInt32LE(peOffset, 0x3c);
  pe.write("PE\0\0", peOffset, "latin1");
  pe.writeUInt16LE(1, peOffset + 6);
  pe.writeUInt16LE(optSize, peOffset + 20);

  const optOffset = peOffset + 24;
  pe.writeUInt16LE(pePlus ? 0x20b : 0x10b, optOffset);
  pe.writeUInt32LE(16, optOffset + rvaCountOffsetInOpt);
  pe.writeUInt32LE(rsrcRva, optOffset + dataDirOffsetInOpt + 16);
  pe.writeUInt32LE(rsrc.length, optOffset + dataDirOffsetInOpt + 20);

  pe.write(".rsrc\0\0\0", sectionTableOffset, "latin1");
  pe.writeUInt32LE(rsrc.length, sectionTableOffset + 8);
  pe.writeUInt32LE(rsrcRva, sectionTableOffset + 12);
  pe.writeUInt32LE(rsrc.length, sectionTableOffset + 16);
  pe.writeUInt32LE(rsrcRawOffset, sectionTableOffset + 20);
  rsrc.copy(pe, rsrcRawOffset);
  return pe;
}

function buildMinimalPeWithIcons(
  pePlus: boolean,
  icons: Array<{ id: number; width: number; height: number; bitCount: number; payload: Buffer }>
): Buffer {
  return buildMinimalPeWithIconGroups(pePlus, [{ id: 1, entries: icons }]);
}

describe("app-icon-formats", () => {
  test("detects raster magic bytes and rejects arbitrary non-image buffers", () => {
    expect(detectRasterImageExt(makeSolidPng(16, 16))).toBe(".png");
    expect(detectRasterImageExt(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(".jpg");
    expect(detectRasterImageExt(Buffer.from("RIFF\x00\x00\x00\x00WEBP"))).toBe(".webp");
    expect(detectRasterImageExt(Buffer.from("not an image"))).toBeNull();
  });

  test("validates SVG markup and rejects active payloads, scripts, event handlers, foreignObject, entities, and oversized payloads", () => {
    expect(isSafeSvgContent('<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>')).toBe(
      true
    );
    expect(
      isSafeSvgContent(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><defs><linearGradient id="g"/></defs><path d="M0 0h24v24H0z"/></svg>'
      )
    ).toBe(true);
    expect(isSafeSvgContent("<svg><script>alert(1)</script></svg>")).toBe(false);
    expect(isSafeSvgContent('<svg><SCRIPT src="evil.js"/></svg>')).toBe(false);
    expect(isSafeSvgContent("<svg><script/></svg>")).toBe(false);
    expect(isSafeSvgContent("<svg><svg:script>alert(1)</svg:script></svg>")).toBe(false);
    expect(isSafeSvgContent('<svg onload="alert(1)"></svg>')).toBe(false);
    expect(isSafeSvgContent('<svg><image href="x" onerror="alert(1)"/></svg>')).toBe(false);
    expect(isSafeSvgContent('<svg><a href="javascript:alert(1)"><rect/></a></svg>')).toBe(false);
    expect(isSafeSvgContent("<svg><foreignObject><body/></foreignObject></svg>")).toBe(false);
    expect(isSafeSvgContent('<!DOCTYPE svg [<!ENTITY xxe "boom">]><svg/>')).toBe(false);
    expect(isSafeSvgContent('<?xml-stylesheet type="text/xsl" href="x"?><svg/>')).toBe(false);
    expect(isSafeSvgContent("<html><body>not svg</body></html>")).toBe(false);
    expect(isSafeSvgContent(`<svg>${"a".repeat(MAX_SVG_ICON_BYTES + 1)}</svg>`)).toBe(false);
  });

  test("extracts the crispest ICO PNG entry >= minWidth", () => {
    const ico = buildIco([
      { width: 32, height: 32, bitCount: 32, payload: makeSolidPng(32, 32) },
      { width: 256, height: 256, bitCount: 32, payload: makeSolidPng(256, 256) },
      { width: 128, height: 128, bitCount: 32, payload: makeSolidPng(128, 128) }
    ]);

    expect(isIcoBuffer(ico)).toBe(true);
    const extracted = extractIcoPng(ico, 96);
    expect(extracted).toBeDefined();
    expect(isPngBuffer(extracted!)).toBe(true);
    expect(extracted!.readUInt32BE(16)).toBe(128);
  });

  test("converts 32-bit BGRA (including legacy 0-alpha with AND mask) and 24-bit BGR ICO DIBs to PNG", () => {
    const png32 = extractIcoPng(
      buildIco([{ width: 48, height: 48, bitCount: 32, payload: buildDib32(48, 48, 180) }])
    );
    expect(png32).toBeDefined();
    const decoded32 = decodePngRgba(png32!);
    expect(decoded32.width).toBe(48);
    expect(decoded32.height).toBe(48);
    expect([...decoded32.rgba.subarray(0, 4)]).toEqual([50, 100, 200, 180]);

    const pngLegacy = extractIcoPng(
      buildIco([{ width: 32, height: 32, bitCount: 32, payload: buildDib32(32, 32, 0, 0x55) }])
    );
    const decodedLegacy = decodePngRgba(pngLegacy!);
    expect([...decodedLegacy.rgba.subarray(0, 4)]).toEqual([50, 100, 200, 255]);
    expect([...decodedLegacy.rgba.subarray(4, 8)]).toEqual([50, 100, 200, 0]);

    const png24 = extractIcoPng(
      buildIco([{ width: 16, height: 16, bitCount: 24, payload: buildDib24(16, 16, 0x55) }])
    );
    const decoded24 = decodePngRgba(png24!);
    expect([...decoded24.rgba.subarray(0, 4)]).toEqual([30, 20, 10, 255]);
    expect([...decoded24.rgba.subarray(4, 8)]).toEqual([30, 20, 10, 0]);
  });

  test.each([false, true])(
    "extracts RT_GROUP_ICON -> RT_ICON from PE (pePlus=%s) using bounded slice reads",
    async (pePlus) => {
      const peBytes = buildMinimalPeWithIcons(pePlus, [
        { id: 1, width: 48, height: 48, bitCount: 32, payload: buildDib32(48, 48, 255) },
        { id: 2, width: 128, height: 128, bitCount: 32, payload: makeSolidPng(128, 128) }
      ]);
      const padded = Buffer.concat([peBytes, Buffer.alloc(2 * 1024 * 1024)]);
      const baseReader = bufferSliceReader(padded);
      let totalBytesRead = 0;
      const countingReader: BinarySliceReader = {
        size: baseReader.size,
        async read(offset: number, length: number): Promise<Buffer> {
          const chunk = await baseReader.read(offset, length);
          totalBytesRead += chunk.length;
          return chunk;
        }
      };

      const extracted = await extractPeIconPngFromReader(countingReader, 96);
      expect(extracted).toBeDefined();
      expect(isPngBuffer(extracted!)).toBe(true);
      expect(extracted!.readUInt32BE(16)).toBe(128);
      expect(totalBytesRead).toBeLessThan(8192);
    }
  );

  test("zero wBitCount in ICO/PE directory entries reads actual depth so 32-bit DIBs and sub-256px PNGs outrank 8-bit icons", async () => {
    // ICO: 32-bit DIB with wBitCount=0 must outrank an 8-bit DIB with wBitCount=8
    const ico = buildIco([
      { width: 48, height: 48, bitCount: 8, payload: buildDib8(48, 48) },
      { width: 48, height: 48, bitCount: 0, payload: buildDib32(48, 48, 220) }
    ]);
    const icoPng = extractIcoPng(ico, 48);
    expect(icoPng).toBeDefined();
    // 32-bit DIB has RGBA [50, 100, 200, 220]; 8-bit DIB has RGBA [255, 0, 0, 255]
    expect([...decodePngRgba(icoPng!).rgba.subarray(0, 4)]).toEqual([50, 100, 200, 220]);

    // PE: sub-256px PNG with wBitCount=0 must outrank an 8-bit DIB with wBitCount=8
    const png128 = makeSolidPng(128, 128, [7, 8, 9, 255]);
    const peSub256Png = buildMinimalPeWithIcons(true, [
      { id: 1, width: 128, height: 128, bitCount: 8, payload: buildDib8(128, 128) },
      { id: 2, width: 128, height: 128, bitCount: 0, payload: png128 }
    ]);
    const extractedPng = await extractPeIconPngFromReader(bufferSliceReader(peSub256Png), 96);
    expect(extractedPng?.equals(png128)).toBe(true);

    // PE: 32-bit DIB with wBitCount=0 must outrank an 8-bit DIB with wBitCount=8
    const peZeroDib = buildMinimalPeWithIcons(true, [
      { id: 1, width: 48, height: 48, bitCount: 8, payload: buildDib8(48, 48) },
      { id: 2, width: 48, height: 48, bitCount: 0, payload: buildDib32(48, 48, 210) }
    ]);
    const extractedDib = await extractPeIconPngFromReader(bufferSliceReader(peZeroDib), 48);
    expect(extractedDib).toBeDefined();
    expect([...decodePngRgba(extractedDib!).rgba.subarray(0, 4)]).toEqual([50, 100, 200, 210]);
  });

  test("PE RT_GROUP_ICON prefers named primary icon groups before numeric IDs, matching Windows Explorer", async () => {
    const mainPng = makeSolidPng(64, 64, [11, 22, 33, 255]);
    const docPng = makeSolidPng(64, 64, [200, 10, 10, 255]);
    const peNamedAndNumeric = buildMinimalPeWithIconGroups(true, [
      { name: "MAINICON", entries: [{ id: 10, width: 64, height: 64, bitCount: 32, payload: mainPng }] },
      { id: 1, entries: [{ id: 20, width: 64, height: 64, bitCount: 32, payload: docPng }] }
    ]);
    const pickedNamed = await extractPeIconPngFromReader(bufferSliceReader(peNamedAndNumeric), 64);
    expect(pickedNamed?.equals(mainPng)).toBe(true);

    // When only numeric groups exist, lowest numeric ID still wins.
    const peNumericOnly = buildMinimalPeWithIconGroups(true, [
      { id: 10, entries: [{ id: 1, width: 64, height: 64, bitCount: 32, payload: docPng }] },
      { id: 2, entries: [{ id: 2, width: 64, height: 64, bitCount: 32, payload: mainPng }] }
    ]);
    const pickedLowestId = await extractPeIconPngFromReader(bufferSliceReader(peNumericOnly), 64);
    expect(pickedLowestId?.equals(mainPng)).toBe(true);
  });

  test("property: ICO extraction selects the smallest PNG >= minWidth (or largest below) regardless of order", () => {
    const widthsArb = fc.uniqueArray(fc.constantFrom(16, 24, 32, 48, 64, 96, 128, 256), {
      minLength: 1,
      maxLength: 6
    });
    fc.assert(
      fc.property(widthsArb, (widths) => {
        const minWidth = 96;
        const ico = buildIco(
          widths.map((w) => ({ width: w, height: w, bitCount: 32, payload: makeSolidPng(w, w) }))
        );
        const extracted = extractIcoPng(ico, minWidth);
        expect(extracted).toBeDefined();
        const above = widths.filter((w) => w >= minWidth).sort((a, b) => a - b);
        const expectedWidth = above[0] ?? Math.max(...widths);
        expect(extracted!.readUInt32BE(16)).toBe(expectedWidth);
      }),
      { numRuns: 50 }
    );
  });

  test("property: arbitrary/malformed buffers never throw in ICO or PE extractors", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ minLength: 0, maxLength: 512 }), async (raw) => {
        const buf = Buffer.from(raw);
        expect(() => isIcoBuffer(buf)).not.toThrow();
        expect(() => extractIcoPng(buf)).not.toThrow();
        await expect(extractPeIconPngFromReader(bufferSliceReader(buf))).resolves.toBeUndefined();
      }),
      { numRuns: 60 }
    );
  });
});
