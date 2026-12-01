import fc from "fast-check";
import { describe, expect, test } from "vitest";
import {
  adjustSuggestionBounds,
  applySuggestionCut,
  applySuggestionsBatch,
  auditionPlanForSuggestion,
  effectiveSuggestionStatus,
  extractFillerCandidates,
  mergeFillerSuggestions,
  normalizeSpeechWords,
  resolveSafeCutRange,
  restoreSuggestionRange,
  VIDEO_SEGMENT_MIN_SEC,
  VIDEO_SEGMENTS_MAX,
  videoExportSpans,
  videoSegmentsEqual,
  type ContextualFillerVerdict,
  type VideoRange,
  type VideoSpeechWord
} from "../index";

function makeWordStream(
  tokens: readonly string[],
  stepSec = 0.45,
  wordDurSec = 0.32,
  startOffset = 0.3
): { words: VideoSpeechWord[]; durationSec: number } {
  const raw = tokens.map((word, idx) => ({
    word,
    startSec: startOffset + idx * stepSec,
    endSec: startOffset + idx * stepSec + wordDurSec
  }));
  const durationSec = startOffset + tokens.length * stepSec + 1.0;
  return {
    words: normalizeSpeechWords(raw, durationSec),
    durationSec
  };
}

const arbWordList = fc
  .array(
    fc.record({
      word: fc.constantFrom(
        "Hello,",
        "um",
        "uh,",
        "ah",
        "the",
        "we",
        "like",
        "like,",
        "you",
        "know,",
        "basically",
        "actually",
        "feature",
        "ship",
        "build",
        "fast.",
        "I",
        "want",
        "to.",
        "will",
        "today."
      ),
      gap: fc.double({ min: 0, max: 0.5, noNaN: true }),
      dur: fc.double({ min: 0.04, max: 0.7, noNaN: true })
    }),
    { minLength: 1, maxLength: 40 }
  )
  .map((items) => {
    let t = 0.2;
    const raw = items.map((item) => {
      t += item.gap;
      const startSec = t;
      const endSec = t + item.dur;
      t = endSec;
      return { word: item.word, startSec, endSec };
    });
    const durationSec = Math.max(1, t + 1.0);
    return {
      words: normalizeSpeechWords(raw, durationSec),
      durationSec
    };
  });

describe("video-fillers property & domain invariants", () => {
  test("every merged suggestion stays strictly within [0, duration], meets min length, never overlaps kept neighbor words, and is sorted/disjoint", () => {
    fc.assert(
      fc.property(arbWordList, fc.array(fc.boolean(), { maxLength: 48 }), ({ words, durationSec }, flags) => {
        const { confirmed, contextual } = extractFillerCandidates(words, durationSec);
        const verdicts: ContextualFillerVerdict[] = contextual.map((c, idx) => ({
          id: c.id,
          safeToCut: flags[idx] ?? false
        }));
        const suggestions = mergeFillerSuggestions(confirmed, contextual, verdicts, words, durationSec);

        for (let i = 0; i < suggestions.length; i += 1) {
          const s = suggestions[i]!;
          expect(s.startSec).toBeGreaterThanOrEqual(0);
          expect(s.endSec).toBeLessThanOrEqual(durationSec + 1e-9);
          expect(s.endSec - s.startSec).toBeGreaterThanOrEqual(VIDEO_SEGMENT_MIN_SEC - 1e-6);
          expect(s.wordStartIndex).toBeGreaterThanOrEqual(0);
          expect(s.wordEndIndex).toBeGreaterThanOrEqual(s.wordStartIndex);
          expect(s.wordEndIndex).toBeLessThan(words.length);

          // Never overlaps kept words before or after its own word span.
          if (s.wordStartIndex > 0) {
            const prevWord = words[s.wordStartIndex - 1]!;
            expect(s.startSec).toBeGreaterThanOrEqual(prevWord.endSec - 1e-6);
          }
          if (s.wordEndIndex + 1 < words.length) {
            const nextWord = words[s.wordEndIndex + 1]!;
            expect(s.endSec).toBeLessThanOrEqual(nextWord.startSec + 1e-6);
          }

          // Sorted and strictly non-overlapping with previous suggestion.
          if (i > 0) {
            const prev = suggestions[i - 1]!;
            expect(s.startSec).toBeGreaterThanOrEqual(prev.endSec - 1e-6);
          }
        }
      }),
      { numRuns: 200 }
    );
  });

  test("applying any suggestion or batch never wipes the recording or exceeds VIDEO_SEGMENTS_MAX, and undo/restore returns status to pending", () => {
    fc.assert(
      fc.property(arbWordList, fc.array(fc.boolean(), { maxLength: 48 }), ({ words, durationSec }, flags) => {
        const { confirmed, contextual } = extractFillerCandidates(words, durationSec);
        const verdicts: ContextualFillerVerdict[] = contextual.map((c, idx) => ({
          id: c.id,
          safeToCut: flags[idx] ?? true
        }));
        const suggestions = mergeFillerSuggestions(confirmed, contextual, verdicts, words, durationSec);
        const initial: VideoRange[] = [{ start: 0, end: durationSec }];
        const emptyDismissed = new Set<string>();

        // Individual accept + undo model check.
        for (const s of suggestions) {
          expect(effectiveSuggestionStatus(s, initial, emptyDismissed)).toBe("pending");
          const afterApply = applySuggestionCut(initial, s, durationSec);
          expect(afterApply.length).toBeGreaterThan(0);
          expect(afterApply.length).toBeLessThanOrEqual(VIDEO_SEGMENTS_MAX);
          if (!videoSegmentsEqual(afterApply, initial)) {
            expect(effectiveSuggestionStatus(s, afterApply, emptyDismissed)).toBe("applied");
            // Simulating ⌘Z restores `initial` -> status returns to pending immediately.
            expect(effectiveSuggestionStatus(s, initial, emptyDismissed)).toBe("pending");
            // Explicit individual restore also returns status to pending.
            const afterRestore = restoreSuggestionRange(afterApply, s, durationSec);
            expect(effectiveSuggestionStatus(s, afterRestore, emptyDismissed)).toBe("pending");
          }
        }

        // Batch apply never wipes the recording or exceeds segment limit.
        const batch = applySuggestionsBatch(initial, suggestions, durationSec);
        expect(batch.length).toBeGreaterThan(0);
        expect(batch.length).toBeLessThanOrEqual(VIDEO_SEGMENTS_MAX);
        // Every kept span stays within [0, durationSec].
        for (const span of videoExportSpans(batch)) {
          expect(span.start).toBeGreaterThanOrEqual(0);
          expect(span.end).toBeLessThanOrEqual(durationSec + 1e-9);
          expect(span.end).toBeGreaterThan(span.start);
        }
      }),
      { numRuns: 150 }
    );
  });

  test("adjustSuggestionBounds always stays clamped within [0, duration] and preserves minimum duration", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 1, max: 600, noNaN: true }),
        fc.double({ min: -10, max: 610, noNaN: true }),
        fc.double({ min: -10, max: 610, noNaN: true }),
        (durationSec, rawStart, rawEnd) => {
          const base = {
            id: "hesitation-0-0",
            startSec: Math.min(0.4, durationSec / 3),
            endSec: Math.min(0.8, (2 * durationSec) / 3),
            wordStartIndex: 0,
            wordEndIndex: 0,
            text: "um",
            contextBefore: "",
            contextAfter: "hello",
            category: "hesitation" as const,
            confidence: "high" as const,
            source: "lexical" as const,
            reason: "Verbal hesitation"
          };
          const adjustedStart = adjustSuggestionBounds(base, { startSec: rawStart }, durationSec);
          const adjustedEnd = adjustSuggestionBounds(base, { endSec: rawEnd }, durationSec);
          const adjustedBoth = adjustSuggestionBounds(
            base,
            { startSec: rawStart, endSec: rawEnd },
            durationSec
          );
          for (const s of [adjustedStart, adjustedEnd, adjustedBoth]) {
            expect(s.startSec).toBeGreaterThanOrEqual(0);
            expect(s.endSec).toBeLessThanOrEqual(durationSec + 1e-6);
            expect(s.endSec - s.startSec).toBeGreaterThanOrEqual(
              Math.min(VIDEO_SEGMENT_MIN_SEC, durationSec) - 1e-3
            );
          }
        }
      ),
      { numRuns: 200 }
    );
  });

  test("deterministic extraction catches hesitations & stutters while deferring contextual words to Apple FM", () => {
    const { words, durationSec } = makeWordStream([
      "Hello,",
      "everyone.",
      "Um,",
      "I",
      "like",
      "this",
      "feature,",
      "and",
      "it",
      "is",
      "like,",
      "really",
      "fast.",
      "You",
      "know,",
      "basically",
      "we",
      "want",
      "to.",
      "We",
      "will",
      "ship",
      "the",
      "the",
      "fix",
      "today."
    ]);

    const { confirmed, contextual } = extractFillerCandidates(words, durationSec);
    // Deterministic high-confidence catches "Um," and first "the" of "the the".
    expect(confirmed.map((s) => `${s.category}:${s.text}`)).toEqual([
      "hesitation:Um,",
      "repetition:the"
    ]);

    // Contextual candidates include both "like"s, "You know,", "basically", and false start "we want to.".
    const contextualTexts = contextual.map((c) => `${c.category}:${c.text}`);
    expect(contextualTexts).toContain("filler:like");
    expect(contextualTexts).toContain("filler:like,");
    expect(contextualTexts).toContain("filler:You know,");
    expect(contextualTexts).toContain("filler:basically");
    expect(contextualTexts).toContain("false_start:we want to.");

    // Sentence-start capitalization in afterText keeps Apple FM grammar checks clean.
    const youKnow = contextual.find((c) => c.text === "You know,")!;
    expect(youKnow.afterText).toContain("fast. Basically");

    // Only Apple FM safeToCut=true verdicts enter merged suggestions; "I like this" is kept safe!
    const verdicts: ContextualFillerVerdict[] = contextual.map((c) => ({
      id: c.id,
      safeToCut: c.text !== "like"
    }));
    const merged = mergeFillerSuggestions(confirmed, contextual, verdicts, words, durationSec);
    expect(merged.some((s) => s.wordStartIndex === 4)).toBe(false); // "I like this" protected
    expect(merged.some((s) => s.text.includes("like,"))).toBe(true);
    expect(merged.some((s) => s.text.includes("Um,"))).toBe(true);
    expect(merged.some((s) => s.text === "the")).toBe(true);
  });

  test("resolveSafeCutRange drops ultra-short fillers boxed tightly between neighbor words instead of clipping speech", () => {
    const words = normalizeSpeechWords(
      [
        { word: "hello", startSec: 1.0, endSec: 1.4 },
        { word: "uh", startSec: 1.4, endSec: 1.45 }, // only 50 ms available between neighbors!
        { word: "world", startSec: 1.45, endSec: 1.9 }
      ],
      3.0
    );
    expect(resolveSafeCutRange(words, 1, 1, 3.0)).toBeNull();
  });

  test("auditionPlanForSuggestion previews the cut join before the suggestion is applied", () => {
    const segments: VideoRange[] = [{ start: 0, end: 12 }];
    const plan = auditionPlanForSuggestion(segments, { startSec: 5.0, endSec: 5.6 }, 12);
    expect(plan).not.toBeNull();
    expect(plan!.startSec).toBeCloseTo(3.5, 2);
    expect(plan!.stopSec).toBeCloseTo(7.1, 2);
    expect(plan!.previewSegments).toEqual([
      { start: 0, end: 5.0 },
      { start: 5.6, end: 12 }
    ]);
  });
});
