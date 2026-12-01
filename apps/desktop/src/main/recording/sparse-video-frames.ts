// The native recorder appends a picture only when the screen changes.
// Expanding a slide to the edit clock is necessary for a cut inside the
// hold. Sending every one of those identical pictures to H.264 is not.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const PACKET_LIMIT = 20_000;

/** Half-open interval of integer frame numbers. */
export type TickRange = { start: number; end: number };

/** Look for proven gaps in presentation time. Packet copy reads compressed
 * bytes without starting a video decoder. A partial table, another codec,
 * or an unavailable probe just uses the regular 60 Hz encode. */
export async function probeFrameHolds(
  ffmpeg: string, source: string, endSec: number, fps: number, signal: AbortSignal
): Promise<TickRange[]> {
  try {
    const { stdout } = await promisify(execFile)(ffmpeg, [
      "-nostdin", "-v", "error", "-t", endSec.toFixed(3), "-i", source,
      "-map", "0:v:0", "-c:v", "copy", "-frames:v", String(PACKET_LIMIT),
      "-avoid_negative_ts", "disabled", "-f", "framecrc", "pipe:1"
    ], { signal, timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 2 * 1024 * 1024 });
    const timeBase = /^#tb 0: (\d+)\/(\d+)\s*$/m.exec(stdout);
    if (!timeBase || !/^#codec_id 0: h264\s*$/m.test(stdout)) return [];
    const tickScale = fps * Number(timeBase[1]) / Number(timeBase[2]);
    const packets = stdout.split("\n").filter(line => line.startsWith("0,"));
    if (!packets.length || packets.length >= PACKET_LIMIT) return [];
    const times = packets.map(packet => Number(packet.split(",", 4)[2]) * tickScale);
    if (!times.every(Number.isFinite)) return [];
    // H.264 B pictures arrive in decode order. Only presentation order
    // describes the image actually held across a gap.
    times.sort((a, b) => a - b);
    times.push(endSec * fps);
    const holds: TickRange[] = [];
    for (let i = 1; i < times.length; i++) {
      // Leave the samples either side of every change alone, including
      // fractional source timestamps rounded onto the 60 Hz edit clock.
      const start = Math.ceil(times[i - 1]!) + 1;
      const end = Math.floor(times[i]!);
      if (end - start >= fps) holds.push({ start, end });
    }
    return holds;
  } catch {
    signal.throwIfAborted();
    return [];
  }
}

/** Project held pictures onto the edited clock. Retain both ends of each
 * piece so a seek into a hold paints immediately and the final packet
 * always describes the full duration. Limit expression size on Windows. */
export function editedHolds(spans: TickRange[], holds: readonly TickRange[]): TickRange[] {
  const result: TickRange[] = [];
  let outputStart = 0;
  let first = 0;
  for (const span of spans) {
    while (first < holds.length && holds[first]!.end <= span.start) first++;
    for (let i = first; i < holds.length && holds[i]!.start < span.end; i++) {
      const start = Math.max(span.start + 1, holds[i]!.start);
      const end = Math.min(span.end - 1, holds[i]!.end);
      if (end > start) result.push({
        start: outputStart + start - span.start, end: outputStart + end - span.start
      });
    }
    outputStart += span.end - span.start;
  }
  return result.sort((a, b) => (b.end - b.start) - (a.end - a.start))
    .slice(0, 64).sort((a, b) => a.start - b.start);
}
