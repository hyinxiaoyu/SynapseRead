import type { PaintedRange } from '@/features/reader/txt/rowSegments';

/** Result of analyzing a TXT document for hard-wrapped prose layout (#259). */
export interface HardWrapAnalysis {
  /** Whether the document appears to be hard-wrapped prose (e.g. Gutenberg ~70-char lines). */
  isHardWrapped: boolean;
  /** Estimated right-margin wrap column in characters (defaults to 70 when not detected). */
  wrapColumn: number;
}

/** A contiguous range of source rows rendered as a single visual block. */
export interface TxtDisplayBlock {
  /** First global source row in this block (inclusive). */
  startRow: number;
  /** Last global source row in this block (inclusive). */
  endRow: number;
}

const DEFAULT_WRAP_COLUMN = 70;
const MAX_SAMPLE_ROWS = 600;
const MIN_NON_BLANK_LINES = 10;
const MIN_CANDIDATE_PAIRS = 6;
const MIN_MID_SENTENCE_PAIRS = 4;
const MAX_BLOCK_ROWS = 40;

const DIVIDER_RE = /^[-=_*~#+|.:]{3,}$/;
const LIST_ITEM_RE = /^(?:[-*+•▪◦]|\(?\d{1,3}[.)]|[A-Za-z][.)])\s+/;
const TERMINAL_SENTENCE_RE = /[.!?。！？…]["”'’)\]]*$/;
const LEADING_INDENT_RE = /^[ \t\u3000]/;
const CJK_CHAR_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/;
const MAX_SINGLE_WORD_LINE_LEN = 24;
const MAX_FIRST_WORD_LEN = 30;
const MIN_PROSE_INTERNAL_SPACES = 2;

function leadingSpacesCount(text: string): number {
  let count = 0;
  while (count < text.length && text[count] === ' ') count += 1;
  return count;
}

function isHeavilyIndented(text: string): boolean {
  return text.startsWith('\t') || text.startsWith('\u3000') || leadingSpacesCount(text) >= 5;
}

function isTableOrDividerLine(trimmed: string, raw: string): boolean {
  if (DIVIDER_RE.test(trimmed)) return true;
  if (raw.includes('\t')) return true;
  // Pipe-delimited tables or ASCII box borders.
  if (trimmed.includes('|') && (trimmed.startsWith('|') || trimmed.split('|').length >= 3)) {
    return true;
  }
  if (/^\+[-=+]{3,}\+$/.test(trimmed)) return true;
  // Multiple internal runs of 2+ spaces signal aligned table columns rather than prose.
  const multiSpaceRuns = trimmed.match(/ {2,}/g);
  return multiSpaceRuns !== null && multiSpaceRuns.length >= 2;
}

function isCjkDominant(text: string): boolean {
  let nonSpace = 0;
  let cjk = 0;
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    nonSpace += 1;
    if (CJK_CHAR_RE.test(ch)) cjk += 1;
  }
  return nonSpace > 0 && cjk / nonSpace >= 0.25;
}

/**
 * Whether a trimmed line looks like space-delimited prose that can be word-wrapped
 * at a right margin. Rejects CJK-dominant lines (whose glyphs are ~2 columns wide
 * and do not wrap on spaces) and unspaced strings (URLs, tokens, hashes).
 */
function isSpaceWrappedProseLine(trimmed: string): boolean {
  if (isCjkDominant(trimmed)) return false;
  let spaces = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === ' ') {
      spaces += 1;
      if (spaces >= MIN_PROSE_INTERNAL_SPACES) return true;
    }
  }
  return false;
}

/**
 * Length of the first word on `nextTrimmed` for wrap-fit testing, or `null` when
 * `nextTrimmed` lacks space-delimited word evidence (e.g. a CJK line or a long
 * unspaced line whose entire contents would otherwise masquerade as one giant word).
 */
function firstWordForWrapFit(nextTrimmed: string): number | null {
  if (nextTrimmed.length === 0 || isCjkDominant(nextTrimmed)) return null;
  const match = /^\S+/.exec(nextTrimmed);
  if (!match) return null;
  const wordLen = match[0].length;
  // A single-word final line of a paragraph (e.g. "daughters.") has no internal spaces
  // and is short; an entire unspaced paragraph/token must not be treated as one word.
  if (wordLen === nextTrimmed.length) {
    return wordLen <= MAX_SINGLE_WORD_LINE_LEN ? wordLen : null;
  }
  return wordLen <= MAX_FIRST_WORD_LEN ? wordLen : null;
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.floor((sorted.length - 1) * fraction)),
  );
  return sorted[index] ?? 0;
}

/**
 * Inspects a sample of rows to decide whether a TXT document is hard-wrapped prose
 * (such as Project Gutenberg novels wrapped around 60–80 characters).
 *
 * One-paragraph-per-line files, CJK novels, verse, tables, and lists return
 * `{ isHardWrapped: false, wrapColumn: 70 }`.
 */
export function detectHardWrappedText(
  rowCount: number,
  rowText: (row: number) => string,
  startRow = 0,
): HardWrapAnalysis {
  const limit = Math.min(rowCount, MAX_SAMPLE_ROWS);
  if (limit < MIN_NON_BLANK_LINES) {
    return { isHardWrapped: false, wrapColumn: DEFAULT_WRAP_COLUMN };
  }

  const sampled: string[] = [];
  const allNonBlankLengths: number[] = [];
  const unindentedProseLengths: number[] = [];
  let longLineCount = 0;

  for (let offset = 0; offset < limit; offset += 1) {
    const raw = rowText(startRow + offset);
    sampled.push(raw);
    const trimmedEnd = raw.trimEnd();
    const trimmed = trimmedEnd.trimStart();
    if (trimmed.length === 0) continue;
    allNonBlankLengths.push(trimmedEnd.length);
    if (trimmedEnd.length > 95) longLineCount += 1;
    if (
      !isHeavilyIndented(raw) &&
      !isTableOrDividerLine(trimmed, raw) &&
      isSpaceWrappedProseLine(trimmed) &&
      trimmedEnd.length <= 92
    ) {
      unindentedProseLengths.push(trimmedEnd.length);
    }
  }

  if (allNonBlankLengths.length < MIN_NON_BLANK_LINES || unindentedProseLengths.length < 8) {
    return { isHardWrapped: false, wrapColumn: DEFAULT_WRAP_COLUMN };
  }

  if (longLineCount / allNonBlankLengths.length > 0.08) {
    return { isHardWrapped: false, wrapColumn: DEFAULT_WRAP_COLUMN };
  }

  allNonBlankLengths.sort((a, b) => a - b);
  const p95All = percentile(allNonBlankLengths, 0.95);
  const p90All = percentile(allNonBlankLengths, 0.9);
  if (p95All > 92 || p90All < 50) {
    return { isHardWrapped: false, wrapColumn: DEFAULT_WRAP_COLUMN };
  }

  unindentedProseLengths.sort((a, b) => a - b);
  const wrapColumn = percentile(unindentedProseLengths, 0.95);
  if (wrapColumn < 55 || wrapColumn > 88) {
    return { isHardWrapped: false, wrapColumn: DEFAULT_WRAP_COLUMN };
  }

  const minWrappedLen = Math.max(40, Math.floor(wrapColumn * 0.62));
  let candidatePairs = 0;
  let wrappedPairs = 0;
  let midSentenceWrappedPairs = 0;

  for (let index = 0; index + 1 < sampled.length; index += 1) {
    const rawCurrent = sampled[index] as string;
    const rawNext = sampled[index + 1] as string;
    const current = rawCurrent.trimEnd();
    const currentTrimmed = current.trimStart();
    const next = rawNext.trimEnd();
    const nextTrimmed = next.trimStart();
    if (currentTrimmed.length === 0 || nextTrimmed.length === 0) continue;
    // Indented continuation or list item starts a new structural unit.
    if (LEADING_INDENT_RE.test(rawNext) || LIST_ITEM_RE.test(nextTrimmed)) continue;
    if (isHeavilyIndented(rawCurrent)) continue;
    if (
      isTableOrDividerLine(currentTrimmed, rawCurrent) ||
      isTableOrDividerLine(nextTrimmed, rawNext)
    ) {
      continue;
    }
    if (!isSpaceWrappedProseLine(currentTrimmed)) continue;
    if (current.length > wrapColumn + 2) continue;

    const nextWord = firstWordForWrapFit(nextTrimmed);
    if (nextWord === null) continue;

    candidatePairs += 1;
    if (current.length >= minWrappedLen && current.length + 1 + nextWord > wrapColumn - 2) {
      wrappedPairs += 1;
      if (!TERMINAL_SENTENCE_RE.test(current)) {
        midSentenceWrappedPairs += 1;
      }
    }
  }

  const isHardWrapped =
    candidatePairs >= MIN_CANDIDATE_PAIRS &&
    wrappedPairs / candidatePairs >= 0.55 &&
    midSentenceWrappedPairs >= MIN_MID_SENTENCE_PAIRS &&
    midSentenceWrappedPairs / wrappedPairs >= 0.35;

  return {
    isHardWrapped,
    wrapColumn: isHardWrapped ? wrapColumn : DEFAULT_WRAP_COLUMN,
  };
}

/**
 * Decides whether `currentRow` should flow directly into `nextRow` as one
 * reflowed paragraph. Keeps blank lines, headings, verse, tables, lists,
 * indented lines, and intentionally short lines on their own lines (#259).
 */
export function shouldJoinWrappedRows(
  currentRow: number,
  currentText: string,
  nextRow: number,
  nextText: string,
  options: {
    wrapColumn: number;
    headingRows?: ReadonlySet<number>;
  },
): boolean {
  if (options.headingRows?.has(currentRow) || options.headingRows?.has(nextRow)) {
    return false;
  }
  const current = currentText.trimEnd();
  const currentTrimmed = current.trimStart();
  const next = nextText.trimEnd();
  const nextTrimmed = next.trimStart();
  if (currentTrimmed.length === 0 || nextTrimmed.length === 0) return false;
  if (LEADING_INDENT_RE.test(nextText) || LIST_ITEM_RE.test(nextTrimmed)) return false;
  if (isHeavilyIndented(currentText)) return false;
  if (
    isTableOrDividerLine(currentTrimmed, currentText) ||
    isTableOrDividerLine(nextTrimmed, nextText)
  ) {
    return false;
  }
  if (!isSpaceWrappedProseLine(currentTrimmed)) return false;

  const wrapColumn = options.wrapColumn;
  if (current.length > wrapColumn + 16) return false;
  const minWrappedLen = Math.max(40, Math.floor(wrapColumn * 0.62));
  if (current.length < minWrappedLen) return false;

  const nextWord = firstWordForWrapFit(nextTrimmed);
  if (nextWord === null) return false;
  return current.length + 1 + nextWord > wrapColumn - 4;
}

/**
 * Groups consecutive hard-wrapped prose rows within `[windowStartRow, windowStartRow + windowLength)`
 * into visual display blocks while leaving structural breaks untouched.
 */
export function buildTxtDisplayBlocks(
  windowStartRow: number,
  windowLength: number,
  rowText: (row: number) => string,
  options: {
    wrapColumn: number;
    headingRows?: ReadonlySet<number>;
    maxBlockRows?: number;
  },
): TxtDisplayBlock[] {
  const blocks: TxtDisplayBlock[] = [];
  if (windowLength <= 0) return blocks;
  const maxRows = options.maxBlockRows ?? MAX_BLOCK_ROWS;

  let blockStart = windowStartRow;
  let prevRow = windowStartRow;
  let prevText = rowText(prevRow);

  for (let offset = 1; offset < windowLength; offset += 1) {
    const row = windowStartRow + offset;
    const text = rowText(row);
    const canJoin =
      row - blockStart < maxRows && shouldJoinWrappedRows(prevRow, prevText, row, text, options);
    if (!canJoin) {
      blocks.push({ startRow: blockStart, endRow: prevRow });
      blockStart = row;
    }
    prevRow = row;
    prevText = text;
  }
  blocks.push({ startRow: blockStart, endRow: prevRow });
  return blocks;
}

/** Binary search for the display block containing `globalRow`. */
export function blockIndexForRow(blocks: readonly TxtDisplayBlock[], globalRow: number): number {
  if (blocks.length === 0) return 0;
  let low = 0;
  let high = blocks.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    const block = blocks[mid] as TxtDisplayBlock;
    if (globalRow <= block.endRow) high = mid;
    else low = mid + 1;
  }
  return low;
}

/**
 * The visible separator inserted between two joined source rows. Uses an empty
 * joiner when the previous row already ends with horizontal whitespace or when
 * joining adjacent CJK characters so no spurious spaces appear.
 */
export function joinerTextBetween(prevText: string, nextText: string): string {
  if (prevText.length === 0 || nextText.length === 0) return '';
  if (/[ \t]$/.test(prevText) || /^[ \t]/.test(nextText)) return '';
  const lastChar = prevText[prevText.length - 1] as string;
  const firstChar = nextText[0] as string;
  if (CJK_CHAR_RE.test(lastChar) && CJK_CHAR_RE.test(firstChar)) return '';
  return ' ';
}

/**
 * The winning painted highlight/search range spanning the line break between
 * `rowEndUnit` and the start of the following row, if any.
 */
export function rangeCoveringBreak(
  rowEndUnit: number,
  ranges: readonly PaintedRange[],
): PaintedRange | null {
  return ranges.findLast((r) => r.startUnit <= rowEndUnit && r.endUnit > rowEndUnit) ?? null;
}
