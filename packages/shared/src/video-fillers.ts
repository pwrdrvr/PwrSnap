// Speech-to-text filler cut suggestion model & pure helpers.
//
// Shared by main (transcript normalization, deterministic candidate
// extraction, Apple FM verdict merging, cache validation), the renderer
// (review state derived from live `segments`, bound adjustments, atomic
// undoable cut application, pre-accept join audition planning), and
// property/model tests.
//
// Core invariants:
//   1. Manual editing never depends on transcription or AI.
//   2. Every suggestion is strictly grounded in word indices from the
//      transcript and stays within `[0, durationSec]` with length
//      `>= VIDEO_SEGMENT_MIN_SEC`.
//   3. A suggestion's cut span never overlaps any kept word outside its
//      own `[wordStartIndex, wordEndIndex]`.
//   4. Applied status is derived from the live `segments` array — so
//      ⌘Z undo immediately restores both the footage and the suggestion's
//      pending state without dual-source-of-truth drift.

import type { VideoRange } from "./protocol";
import {
  auditionWindowForVideoCut,
  cutVideoSegments,
  normalizeVideoSegments,
  VIDEO_SEGMENT_EPS_SEC,
  VIDEO_SEGMENT_MIN_SEC,
  VIDEO_SEGMENTS_MAX,
  videoExportSpans
} from "./video-segments";

export type VideoSpeechWord = {
  index: number;
  word: string;
  startSec: number;
  endSec: number;
  confidence?: number | undefined;
};

export type VideoFillerCategory =
  | "hesitation"
  | "repetition"
  | "filler"
  | "false_start";

export type VideoFillerConfidence = "high" | "medium";

export type VideoFillerSource = "lexical" | "apple-fm";

export type VideoFillerSuggestion = {
  id: string;
  startSec: number;
  endSec: number;
  wordStartIndex: number;
  wordEndIndex: number;
  text: string;
  contextBefore: string;
  contextAfter: string;
  category: VideoFillerCategory;
  confidence: VideoFillerConfidence;
  source: VideoFillerSource;
  reason: string;
};

export type VideoFillerTranscriptBackend = "apple-speech" | "openai-whisper";
export type VideoFillerClassifierBackend = "apple-fm" | "lexical-only";

export type VideoFillerUnavailableReason =
  | "needs_macos_26"
  | "speech_assets_missing"
  | "helper_missing"
  | "cloud_opt_in_available"
  | "no_provider";

export type VideoFillerAnalysisResult = {
  captureId: string;
  status: "ok" | "no_audio" | "unavailable";
  unavailableReason?: VideoFillerUnavailableReason | undefined;
  message?: string | undefined;
  transcriptBackend: VideoFillerTranscriptBackend | null;
  classifierBackend: VideoFillerClassifierBackend | null;
  classifierNote?: string | undefined;
  locale: string | null;
  words: VideoSpeechWord[];
  suggestions: VideoFillerSuggestion[];
  cached: boolean;
};

export type ContextualFillerCandidate = {
  id: number;
  wordStartIndex: number;
  wordEndIndex: number;
  category: Extract<VideoFillerCategory, "filler" | "false_start">;
  text: string;
  beforeText: string;
  afterText: string;
  defaultReason: string;
};

export type ContextualFillerVerdict = {
  id: number;
  safeToCut: boolean;
  reason?: string | undefined;
};

export type SuggestionReviewStatus = "pending" | "applied" | "dismissed";

export type SuggestionAuditionPlan = {
  /** Segments with the suggestion tentatively cut, for live join playback. */
  previewSegments: VideoRange[];
  startSec: number;
  stopSec: number;
  cutStartSec: number;
  cutEndSec: number;
};

export const VIDEO_FILLERS_MAX_CONTEXTUAL_CANDIDATES = 48;
export const VIDEO_FILLERS_MAX_SUGGESTIONS = 120;

const HESITATION_WORDS: ReadonlySet<string> = new Set([
  "um",
  "umm",
  "ummm",
  "uh",
  "uhh",
  "uhhh",
  "uhm",
  "ah",
  "ahh",
  "ahhh",
  "er",
  "erm",
  "hmm",
  "hm",
  "mm",
  "mmm"
]);

/** Words that are commonly repeated intentionally for emphasis or dialogue. */
const INTENTIONAL_REPEAT_EXCLUDED: ReadonlySet<string> = new Set([
  "very",
  "really",
  "so",
  "ha",
  "yes",
  "no",
  "oh",
  "bye",
  "night",
  "wait",
  "go",
  "more",
  "much",
  "many",
  "far",
  "long",
  "good",
  "well",
  "okay",
  "ok",
  "please",
  "hey",
  "hi",
  "hello"
]);

const CONTEXTUAL_SINGLE_FILLERS: ReadonlySet<string> = new Set([
  "like",
  "basically",
  "actually",
  "literally",
  "honestly"
]);

const CONTEXTUAL_CLAUSE_OPENERS: ReadonlySet<string> = new Set([
  "so",
  "well",
  "okay",
  "right"
]);

const CONTEXTUAL_MULTI_PHRASES: ReadonlyArray<readonly [string, string]> = [
  ["you", "know"],
  ["i", "mean"],
  ["kind", "of"],
  ["sort", "of"]
];

const RESTART_OPENERS: ReadonlySet<string> = new Set([
  "i",
  "we",
  "you",
  "they",
  "it",
  "this",
  "that",
  "here",
  "let",
  "so",
  "if",
  "when",
  "the"
]);

const MAX_HESITATION_GROUP_GAP_SEC = 0.4;
const MAX_STUTTER_GAP_SEC = 0.6;
const MAX_TWO_WORD_STUTTER_GAP_SEC = 0.7;
const MAX_SILENCE_PAD_SEC = 0.025;
const MERGE_ADJACENT_GAP_SEC = 0.15;

function roundMs(sec: number): number {
  return Math.round(sec * 1000) / 1000;
}

function clampSec(sec: number, durationSec: number): number {
  return Math.min(Math.max(sec, 0), Math.max(durationSec, 0));
}

/** Lowercase word stripped of leading/trailing punctuation. */
export function normalizeFillerToken(word: string): string {
  return word
    .trim()
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, "");
}

function hasSentenceEndingPunctuation(word: string): boolean {
  return /[.!?]["')\]]*$/.test(word.trim());
}

function hasClausePunctuation(word: string): boolean {
  return /[,;:—–-]["')\]]*$/.test(word.trim()) || hasSentenceEndingPunctuation(word);
}

/**
 * Canonicalize raw transcribed words into finite, clamped, ordered,
 * contiguously indexed `VideoSpeechWord` entries.
 */
export function normalizeSpeechWords(
  raw: ReadonlyArray<{
    word: string;
    startSec: number;
    endSec: number;
    confidence?: number | undefined;
  }>,
  durationSec: number
): VideoSpeechWord[] {
  const d = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  if (d <= 0) return [];
  const cleaned = raw
    .filter(
      (item) =>
        typeof item.word === "string" &&
        item.word.trim().length > 0 &&
        Number.isFinite(item.startSec) &&
        Number.isFinite(item.endSec)
    )
    .map((item) => {
      const startSec = Math.max(0, Math.min(d, roundMs(clampSec(item.startSec, d))));
      const endSec = Math.max(0, Math.min(d, roundMs(clampSec(item.endSec, d))));
      const confidence =
        typeof item.confidence === "number" && Number.isFinite(item.confidence)
          ? Math.min(1, Math.max(0, roundMs(item.confidence)))
          : undefined;
      return {
        word: item.word.trim(),
        startSec,
        endSec,
        ...(confidence !== undefined ? { confidence } : {})
      };
    })
    .filter((item) => item.endSec > item.startSec)
    .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);

  // Enforce non-decreasing boundaries so a noisy ASR overlap between
  // neighboring tokens cannot invert word ordering.
  const out: VideoSpeechWord[] = [];
  for (const item of cleaned) {
    const prev = out[out.length - 1];
    const startSec = prev !== undefined ? Math.max(item.startSec, prev.endSec) : item.startSec;
    if (item.endSec <= startSec) continue;
    out.push({
      index: out.length,
      word: item.word,
      startSec,
      endSec: item.endSec,
      ...(item.confidence !== undefined ? { confidence: item.confidence } : {})
    });
  }
  return out;
}

/**
 * Compute a safe cut range for `words[wordStart..wordEnd]` that stays
 * strictly inside `[prevWord.endSec, nextWord.startSec]` and meets
 * `VIDEO_SEGMENT_MIN_SEC` without ever clipping a kept neighbor word.
 */
export function resolveSafeCutRange(
  words: readonly VideoSpeechWord[],
  wordStart: number,
  wordEnd: number,
  durationSec: number
): { startSec: number; endSec: number } | null {
  if (wordStart < 0 || wordEnd < wordStart || wordEnd >= words.length || durationSec <= 0) {
    return null;
  }
  const first = words[wordStart]!;
  const last = words[wordEnd]!;
  const minBound = wordStart > 0 ? words[wordStart - 1]!.endSec : 0;
  const maxBound = wordEnd + 1 < words.length ? words[wordEnd + 1]!.startSec : durationSec;

  const clampedMin = clampSec(minBound, durationSec);
  const clampedMax = clampSec(maxBound, durationSec);
  if (clampedMax - clampedMin < VIDEO_SEGMENT_MIN_SEC - 1e-9) {
    return null;
  }

  let start = clampSec(first.startSec, durationSec);
  let end = clampSec(last.endSec, durationSec);
  start = Math.max(start, clampedMin);
  end = Math.min(end, clampedMax);

  // Softly trim into surrounding silence (up to half each gap, capped at
  // MAX_SILENCE_PAD_SEC) so the resulting join doesn't keep dead mouth-noise.
  const leftPad = Math.min(MAX_SILENCE_PAD_SEC, Math.max(0, (start - clampedMin) / 2));
  const rightPad = Math.min(MAX_SILENCE_PAD_SEC, Math.max(0, (clampedMax - end) / 2));
  start -= leftPad;
  end += rightPad;

  // If the spoken filler is shorter than VIDEO_SEGMENT_MIN_SEC, expand
  // strictly into surrounding silence without ever crossing neighbor words.
  if (end - start < VIDEO_SEGMENT_MIN_SEC) {
    const deficit = VIDEO_SEGMENT_MIN_SEC - (end - start);
    const leftRoom = Math.max(0, start - clampedMin);
    const rightRoom = Math.max(0, clampedMax - end);
    const takeLeft = Math.min(leftRoom, deficit / 2);
    const takeRight = Math.min(rightRoom, deficit - takeLeft);
    const extraLeft = Math.min(leftRoom - takeLeft, deficit - takeLeft - takeRight);
    start -= takeLeft + extraLeft;
    end += takeRight;
  }

  start = Math.max(clampedMin, Math.min(clampedMax, roundMs(start)));
  end = Math.max(start, Math.min(clampedMax, roundMs(end)));
  if (end - start < VIDEO_SEGMENT_MIN_SEC - 1e-9) {
    return null;
  }
  return { startSec: start, endSec: end };
}

function contextSlice(
  words: readonly VideoSpeechWord[],
  from: number,
  toExclusive: number
): string {
  const start = Math.max(0, from);
  const end = Math.min(words.length, toExclusive);
  if (end <= start) return "";
  return words
    .slice(start, end)
    .map((w) => w.word)
    .join(" ");
}

function buildBeforeAfterSnippet(
  words: readonly VideoSpeechWord[],
  wordStart: number,
  wordEnd: number
): { beforeText: string; afterText: string } {
  const winStart = Math.max(0, wordStart - 5);
  const winEnd = Math.min(words.length, wordEnd + 6);
  const beforeTokens = words.slice(winStart, winEnd).map((w) => w.word);
  const leftTokens = words.slice(winStart, wordStart).map((w) => w.word);
  const rightTokens = words.slice(wordEnd + 1, winEnd).map((w) => w.word);

  // If the deleted span starts a sentence (beginning of transcript or right
  // after `.`/`?`/`!`), capitalize the next surviving word in `afterText`
  // so small language models judge grammar rather than lowercase noise.
  const startsSentence =
    wordStart === 0 || hasSentenceEndingPunctuation(words[wordStart - 1]!.word);
  const adjustedRight = [...rightTokens];
  if (startsSentence && adjustedRight.length > 0) {
    const firstRight = adjustedRight[0]!;
    adjustedRight[0] = firstRight.replace(/^\p{Ll}/u, (ch) => ch.toUpperCase());
  }

  const beforeText = beforeTokens.join(" ").replace(/\s+/g, " ").trim();
  const afterText = [...leftTokens, ...adjustedRight]
    .join(" ")
    .replace(/\s+([,.!?;:])/g, "$1")
    .replace(/([,.!?;:])\s*([,.!?;:])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();

  return { beforeText, afterText };
}

function makeSuggestionId(
  category: VideoFillerCategory,
  wordStart: number,
  wordEnd: number,
  startSec: number,
  endSec: number
): string {
  return `${category}-${wordStart}-${wordEnd}-${Math.round(startSec * 1000)}-${Math.round(endSec * 1000)}`;
}

/**
 * Extract deterministic high-confidence fillers (hesitations + immediate
 * stutters) and contextual candidates (discourse fillers + short restarts)
 * for optional on-device Apple FM verification.
 */
export function extractFillerCandidates(
  words: readonly VideoSpeechWord[],
  durationSec: number
): {
  confirmed: VideoFillerSuggestion[];
  contextual: ContextualFillerCandidate[];
} {
  const confirmed: VideoFillerSuggestion[] = [];
  const contextual: ContextualFillerCandidate[] = [];
  const claimed = new Set<number>();

  const claimRange = (start: number, end: number): void => {
    for (let i = start; i <= end; i += 1) claimed.add(i);
  };
  const anyClaimed = (start: number, end: number): boolean => {
    for (let i = start; i <= end; i += 1) {
      if (claimed.has(i)) return true;
    }
    return false;
  };

  // Pass 1: Explicit hesitations (um, uh, ah, er, erm, hmm, mm)
  for (let i = 0; i < words.length; i += 1) {
    const norm = normalizeFillerToken(words[i]!.word);
    if (!HESITATION_WORDS.has(norm)) continue;
    let end = i;
    while (
      end + 1 < words.length &&
      HESITATION_WORDS.has(normalizeFillerToken(words[end + 1]!.word)) &&
      words[end + 1]!.startSec - words[end]!.endSec <= MAX_HESITATION_GROUP_GAP_SEC
    ) {
      end += 1;
    }
    const range = resolveSafeCutRange(words, i, end, durationSec);
    if (range !== null) {
      const text = contextSlice(words, i, end + 1);
      confirmed.push({
        id: makeSuggestionId("hesitation", i, end, range.startSec, range.endSec),
        startSec: range.startSec,
        endSec: range.endSec,
        wordStartIndex: i,
        wordEndIndex: end,
        text,
        contextBefore: contextSlice(words, i - 4, i),
        contextAfter: contextSlice(words, end + 1, end + 5),
        category: "hesitation",
        confidence: "high",
        source: "lexical",
        reason: "Verbal hesitation"
      });
      claimRange(i, end);
    }
    i = end;
  }

  // Pass 2: Immediate word stutters (1-word and 2-word accidental repeats)
  for (let i = 0; i < words.length; i += 1) {
    if (claimed.has(i)) continue;
    // Two-word immediate repeat: `w[i] w[i+1]` followed immediately by `w[i+2] w[i+3]`
    if (i + 3 < words.length && !anyClaimed(i, i + 3)) {
      const a0 = normalizeFillerToken(words[i]!.word);
      const a1 = normalizeFillerToken(words[i + 1]!.word);
      const b0 = normalizeFillerToken(words[i + 2]!.word);
      const b1 = normalizeFillerToken(words[i + 3]!.word);
      const gap = words[i + 2]!.startSec - words[i + 1]!.endSec;
      if (
        a0.length > 0 &&
        a1.length > 0 &&
        a0 === b0 &&
        a1 === b1 &&
        gap >= 0 &&
        gap <= MAX_TWO_WORD_STUTTER_GAP_SEC &&
        !hasSentenceEndingPunctuation(words[i]!.word) &&
        !hasSentenceEndingPunctuation(words[i + 1]!.word)
      ) {
        const range = resolveSafeCutRange(words, i, i + 1, durationSec);
        if (range !== null) {
          const text = contextSlice(words, i, i + 2);
          confirmed.push({
            id: makeSuggestionId("repetition", i, i + 1, range.startSec, range.endSec),
            startSec: range.startSec,
            endSec: range.endSec,
            wordStartIndex: i,
            wordEndIndex: i + 1,
            text,
            contextBefore: contextSlice(words, i - 4, i),
            contextAfter: contextSlice(words, i + 2, i + 6),
            category: "repetition",
            confidence: "high",
            source: "lexical",
            reason: "Repeated phrase"
          });
          claimRange(i, i + 1);
          i += 1;
          continue;
        }
      }
    }

    // Single-word immediate repeat: `w[i]` followed by `w[i+1]`
    if (i + 1 < words.length && !anyClaimed(i, i + 1)) {
      const cur = normalizeFillerToken(words[i]!.word);
      const next = normalizeFillerToken(words[i + 1]!.word);
      const gap = words[i + 1]!.startSec - words[i]!.endSec;
      if (
        cur.length > 0 &&
        cur === next &&
        !/^\d+$/.test(cur) &&
        !INTENTIONAL_REPEAT_EXCLUDED.has(cur) &&
        gap >= 0 &&
        gap <= MAX_STUTTER_GAP_SEC &&
        !hasSentenceEndingPunctuation(words[i]!.word)
      ) {
        const range = resolveSafeCutRange(words, i, i, durationSec);
        if (range !== null) {
          confirmed.push({
            id: makeSuggestionId("repetition", i, i, range.startSec, range.endSec),
            startSec: range.startSec,
            endSec: range.endSec,
            wordStartIndex: i,
            wordEndIndex: i,
            text: words[i]!.word,
            contextBefore: contextSlice(words, i - 4, i),
            contextAfter: contextSlice(words, i + 1, i + 5),
            category: "repetition",
            confidence: "high",
            source: "lexical",
            reason: "Repeated word"
          });
          claimRange(i, i);
        }
      }
    }
  }

  // Pass 3: Contextual candidates (for Apple FM BEFORE/AFTER grammar check)
  const contextualClaimed = new Set<number>(claimed);
  const pushContextual = (
    wordStart: number,
    wordEnd: number,
    category: Extract<VideoFillerCategory, "filler" | "false_start">,
    defaultReason: string
  ): void => {
    if (contextual.length >= VIDEO_FILLERS_MAX_CONTEXTUAL_CANDIDATES) return;
    for (let k = wordStart; k <= wordEnd; k += 1) {
      if (contextualClaimed.has(k)) return;
    }
    if (resolveSafeCutRange(words, wordStart, wordEnd, durationSec) === null) return;
    const { beforeText, afterText } = buildBeforeAfterSnippet(words, wordStart, wordEnd);
    if (beforeText.length === 0 || afterText.length === 0 || beforeText === afterText) return;
    for (let k = wordStart; k <= wordEnd; k += 1) contextualClaimed.add(k);
    contextual.push({
      id: contextual.length + 1,
      wordStartIndex: wordStart,
      wordEndIndex: wordEnd,
      category,
      text: contextSlice(words, wordStart, wordEnd + 1),
      beforeText,
      afterText,
      defaultReason
    });
  };

  for (let i = 0; i < words.length; i += 1) {
    if (contextual.length >= VIDEO_FILLERS_MAX_CONTEXTUAL_CANDIDATES) break;
    if (contextualClaimed.has(i)) continue;
    const norm = normalizeFillerToken(words[i]!.word);
    if (norm.length === 0) continue;

    // 3a. Multi-word discourse fillers ("you know", "i mean", "kind of", "sort of")
    if (i + 1 < words.length && !contextualClaimed.has(i + 1)) {
      const nextNorm = normalizeFillerToken(words[i + 1]!.word);
      const matchedPhrase = CONTEXTUAL_MULTI_PHRASES.some(
        ([a, b]) => a === norm && b === nextNorm
      );
      if (matchedPhrase) {
        pushContextual(i, i + 1, "filler", "Discourse filler phrase");
        continue;
      }
    }

    // 3b. Single-word contextual fillers ("like", "basically", "actually", "literally", "honestly")
    if (CONTEXTUAL_SINGLE_FILLERS.has(norm)) {
      pushContextual(i, i, "filler", "Contextual filler word");
      continue;
    }

    // 3c. Clause-leading filler ("so,", "well,", "okay,", "right,") at sentence boundary
    if (
      CONTEXTUAL_CLAUSE_OPENERS.has(norm) &&
      (i === 0 || hasSentenceEndingPunctuation(words[i - 1]!.word)) &&
      i + 1 < words.length &&
      (hasClausePunctuation(words[i]!.word) || words[i + 1]!.startSec - words[i]!.endSec >= 0.15)
    ) {
      pushContextual(i, i, "filler", "Verbal filler opener");
      continue;
    }

    // 3d. Short abandoned false start: 2–4 word clause ending in punctuation or
    // pause followed immediately by a new clause starting with the same opener.
    if (
      RESTART_OPENERS.has(norm) &&
      (i === 0 ||
        contextualClaimed.has(i - 1) ||
        hasClausePunctuation(words[i - 1]!.word) ||
        words[i]!.startSec - words[i - 1]!.endSec >= 0.15)
    ) {
      for (let len = 2; len <= 4 && i + len + 1 < words.length; len += 1) {
        const endIdx = i + len - 1;
        const nextIdx = i + len;
        const boundaryPause = words[nextIdx]!.startSec - words[endIdx]!.endSec;
        if (!hasClausePunctuation(words[endIdx]!.word) && boundaryPause < 0.2) continue;
        if (normalizeFillerToken(words[nextIdx]!.word) === norm) {
          pushContextual(i, endIdx, "false_start", "Abandoned false start");
          break;
        }
      }
    }
  }

  return { confirmed, contextual };
}

/**
 * Merge deterministic suggestions with Apple FM-verified contextual verdicts.
 * Enforces strict word-index grounding, non-overlap, `[0, durationSec]`,
 * minimum span length, and adjacent-filler coalescing.
 */
export function mergeFillerSuggestions(
  confirmed: readonly VideoFillerSuggestion[],
  contextual: readonly ContextualFillerCandidate[],
  verdicts: readonly ContextualFillerVerdict[],
  words: readonly VideoSpeechWord[],
  durationSec: number
): VideoFillerSuggestion[] {
  const verdictById = new Map<number, ContextualFillerVerdict>();
  for (const v of verdicts) {
    if (Number.isInteger(v.id)) verdictById.set(v.id, v);
  }

  const all: VideoFillerSuggestion[] = [...confirmed];
  for (const cand of contextual) {
    const verdict = verdictById.get(cand.id);
    if (verdict?.safeToCut !== true) continue;
    const range = resolveSafeCutRange(words, cand.wordStartIndex, cand.wordEndIndex, durationSec);
    if (range === null) continue;
    const reason =
      typeof verdict.reason === "string" && verdict.reason.trim().length > 0
        ? verdict.reason.trim().slice(0, 80)
        : cand.defaultReason;
    all.push({
      id: makeSuggestionId(
        cand.category,
        cand.wordStartIndex,
        cand.wordEndIndex,
        range.startSec,
        range.endSec
      ),
      startSec: range.startSec,
      endSec: range.endSec,
      wordStartIndex: cand.wordStartIndex,
      wordEndIndex: cand.wordEndIndex,
      text: cand.text,
      contextBefore: contextSlice(words, cand.wordStartIndex - 4, cand.wordStartIndex),
      contextAfter: contextSlice(words, cand.wordEndIndex + 1, cand.wordEndIndex + 5),
      category: cand.category,
      confidence: "medium",
      source: "apple-fm",
      reason
    });
  }

  all.sort((a, b) => a.startSec - b.startSec || a.wordStartIndex - b.wordStartIndex);

  const merged: VideoFillerSuggestion[] = [];
  for (const item of all) {
    const prev = merged[merged.length - 1];
    if (prev === undefined) {
      merged.push(item);
      continue;
    }
    // Never allow overlapping suggestions. If two adjacent filler spans touch
    // directly with no kept word between them and a small gap, coalesce them
    // into one cleaner cut proposal.
    if (
      item.wordStartIndex === prev.wordEndIndex + 1 &&
      item.startSec - prev.endSec <= MERGE_ADJACENT_GAP_SEC
    ) {
      const range = resolveSafeCutRange(words, prev.wordStartIndex, item.wordEndIndex, durationSec);
      if (range !== null) {
        merged[merged.length - 1] = {
          id: makeSuggestionId(
            prev.category,
            prev.wordStartIndex,
            item.wordEndIndex,
            range.startSec,
            range.endSec
          ),
          startSec: range.startSec,
          endSec: range.endSec,
          wordStartIndex: prev.wordStartIndex,
          wordEndIndex: item.wordEndIndex,
          text: contextSlice(words, prev.wordStartIndex, item.wordEndIndex + 1),
          contextBefore: prev.contextBefore,
          contextAfter: item.contextAfter,
          category: prev.category,
          confidence: prev.confidence === "high" && item.confidence === "high" ? "high" : "medium",
          source: prev.source === "apple-fm" || item.source === "apple-fm" ? "apple-fm" : "lexical",
          reason:
            prev.reason === item.reason ? prev.reason : `${prev.reason} + ${item.reason.toLowerCase()}`
        };
        continue;
      }
    }
    if (item.startSec < prev.endSec - VIDEO_SEGMENT_EPS_SEC) {
      continue;
    }
    merged.push(item);
    if (merged.length >= VIDEO_FILLERS_MAX_SUGGESTIONS) break;
  }

  return merged;
}

// ── review state & edit helpers ────────────────────────────────────────

/** Fraction (0..1) of `range` that is currently cut out of `segments`. */
export function suggestionCutOverlapFraction(
  range: { startSec: number; endSec: number },
  segments: readonly VideoRange[]
): number {
  const span = range.endSec - range.startSec;
  if (!(span > 0)) return 0;
  let kept = 0;
  for (const seg of videoExportSpans(segments)) {
    const overlap = Math.min(range.endSec, seg.end) - Math.max(range.startSec, seg.start);
    if (overlap > 0) kept += overlap;
  }
  return Math.min(1, Math.max(0, 1 - kept / span));
}

/**
 * Derive a suggestion's effective status from the live `segments` edit
 * and session-local `dismissedIds`. Deriving `"applied"` directly from
 * `segments` guarantees that ⌘Z undo and manual edits never drift out of
 * sync with the suggestion panel.
 */
export function effectiveSuggestionStatus(
  suggestion: Pick<VideoFillerSuggestion, "id" | "startSec" | "endSec">,
  segments: readonly VideoRange[],
  dismissedIds: ReadonlySet<string>
): SuggestionReviewStatus {
  if (suggestionCutOverlapFraction(suggestion, segments) >= 0.85) return "applied";
  if (dismissedIds.has(suggestion.id)) return "dismissed";
  return "pending";
}

/** Adjust a suggestion's proposed `[startSec, endSec]` within `[0, durationSec]`. */
export function adjustSuggestionBounds(
  suggestion: VideoFillerSuggestion,
  patch: { startSec?: number; endSec?: number },
  durationSec: number
): VideoFillerSuggestion {
  const d = Math.max(durationSec, 0);
  const min = Math.min(VIDEO_SEGMENT_MIN_SEC, d);
  let start = patch.startSec !== undefined && Number.isFinite(patch.startSec)
    ? clampSec(patch.startSec, d)
    : suggestion.startSec;
  let end = patch.endSec !== undefined && Number.isFinite(patch.endSec)
    ? clampSec(patch.endSec, d)
    : suggestion.endSec;

  if (patch.startSec !== undefined && patch.endSec === undefined) {
    start = Math.min(start, Math.max(0, end - min));
  } else if (patch.endSec !== undefined && patch.startSec === undefined) {
    end = Math.max(end, Math.min(d, start + min));
  } else if (end - start < min) {
    end = Math.min(d, start + min);
    start = Math.max(0, end - min);
  }
  const finalStart = Math.max(0, Math.min(d, roundMs(start)));
  const finalEnd = Math.max(finalStart, Math.min(d, roundMs(end)));
  return {
    ...suggestion,
    startSec: finalStart,
    endSec: finalEnd
  };
}

/**
 * Apply one filler suggestion cut to `segments`. Never wipes the whole
 * recording or exceeds `VIDEO_SEGMENTS_MAX` (returns original segments
 * unchanged if unsafe).
 */
export function applySuggestionCut(
  segments: readonly VideoRange[],
  suggestion: Pick<VideoFillerSuggestion, "startSec" | "endSec">,
  durationSec: number
): VideoRange[] {
  const next = cutVideoSegments(
    segments,
    [{ start: suggestion.startSec, end: suggestion.endSec }],
    durationSec
  );
  if (next.length === 0 || next.length > VIDEO_SEGMENTS_MAX) return [...segments];
  return next;
}

/**
 * Apply multiple filler suggestions in one atomic edit (one undo step).
 * Caps cleanly at `VIDEO_SEGMENTS_MAX` without discarding earlier cuts.
 */
export function applySuggestionsBatch(
  segments: readonly VideoRange[],
  suggestions: ReadonlyArray<Pick<VideoFillerSuggestion, "startSec" | "endSec">>,
  durationSec: number
): VideoRange[] {
  if (suggestions.length === 0) return [...segments];
  const cuts = suggestions.map((s) => ({ start: s.startSec, end: s.endSec }));
  const next = cutVideoSegments(segments, cuts, durationSec);
  if (next.length > 0 && next.length <= VIDEO_SEGMENTS_MAX) return next;
  // Fall back to applying prefix greedily while staying within VIDEO_SEGMENTS_MAX.
  let acc = [...segments];
  for (const s of suggestions) {
    const candidate = cutVideoSegments(acc, [{ start: s.startSec, end: s.endSec }], durationSec);
    if (candidate.length > 0 && candidate.length <= VIDEO_SEGMENTS_MAX) {
      acc = candidate;
    }
  }
  return acc;
}

/** Restore a previously applied filler span back into `segments` (undoable). */
export function restoreSuggestionRange(
  segments: readonly VideoRange[],
  suggestion: Pick<VideoFillerSuggestion, "startSec" | "endSec">,
  durationSec: number
): VideoRange[] {
  const merged = normalizeVideoSegments(
    [...segments, { start: suggestion.startSec, end: suggestion.endSec }],
    durationSec
  );
  if (merged.length === 0 || merged.length > VIDEO_SEGMENTS_MAX) return [...segments];
  return merged;
}

/**
 * Build a live join-audition plan for previewing how a suggestion will sound
 * BEFORE accepting it (or re-auditioning an already-applied suggestion).
 */
export function auditionPlanForSuggestion(
  segments: readonly VideoRange[],
  suggestion: Pick<VideoFillerSuggestion, "startSec" | "endSec">,
  durationSec: number,
  options: { preRollSec?: number; postRollSec?: number } = {}
): SuggestionAuditionPlan | null {
  const previewSegments = cutVideoSegments(
    segments,
    [{ start: suggestion.startSec, end: suggestion.endSec }],
    durationSec
  );
  if (previewSegments.length === 0) return null;
  const win = auditionWindowForVideoCut(
    previewSegments,
    { start: suggestion.startSec, end: suggestion.endSec },
    {
      preRollSec: options.preRollSec ?? 1.5,
      postRollSec: options.postRollSec ?? 1.5
    }
  );
  if (win === null) return null;
  return {
    previewSegments,
    startSec: roundMs(clampSec(win.startSec, durationSec)),
    stopSec: roundMs(clampSec(win.stopSec, durationSec)),
    cutStartSec: suggestion.startSec,
    cutEndSec: suggestion.endSec
  };
}
