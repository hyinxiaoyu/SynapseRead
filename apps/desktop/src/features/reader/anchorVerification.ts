import { foldSearchText } from '@/features/reader/searchText';

export const PASSAGE_CHANGED_MESSAGE =
  'This passage changed when the file was updated. Review it in Highlights & Notes.';

export const BOOKMARK_CHANGED_MESSAGE =
  "This bookmark's passage changed when the file was updated. Review it in Bookmarks.";

/**
 * Whether an annotation or bookmark must be verified against the loaded file:
 * true when its `sourceFileHash` is unknown (pre-v21 legacy rows) or differs
 * from the document's current `fileHash` (#181).
 */
export function needsHashVerification(
  sourceFileHash: string | null | undefined,
  currentFileHash: string,
): boolean {
  return !sourceFileHash || sourceFileHash !== currentFileHash;
}

/** Normalizes `\r\n` and `\r` to `\n` so line-ending conversions do not cause false mismatches. */
export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** Exact TXT text comparison (allowing only CRLF/LF normalization). */
export function doesTxtExcerptMatch(currentText: string, excerptText: string): boolean {
  if (excerptText.trim() === '') return false;
  return normalizeLineEndings(currentText) === normalizeLineEndings(excerptText);
}

/**
 * Exact case- and diacritic-sensitive match after collapsing HTML/PDF whitespace
 * runs and normalizing punctuation/soft-hyphens.
 */
export function doesRichTextExcerptMatch(currentText: string, excerptText: string): boolean {
  const expected = foldSearchText(excerptText, {
    caseSensitive: true,
    matchDiacritics: true,
  }).text.trim();
  if (expected.length === 0) return false;
  const actual = foldSearchText(currentText, {
    caseSensitive: true,
    matchDiacritics: true,
  }).text.trim();
  return actual === expected;
}

/**
 * PDF text comparison strictly under the actual painted normalized rects (no
 * outer padding or truncated-edge forgiveness, #181).
 */
export function doesPdfExcerptMatch(actualRectText: string, excerptText: string): boolean {
  return doesRichTextExcerptMatch(actualRectText, excerptText);
}

/**
 * Finds all non-overlapping exact occurrences of `needle` in `haystack`,
 * returning UTF-16 ranges in `haystack`. Handles CRLF/LF differences if the
 * verbatim search finds nothing.
 */
export function findExactMatches(
  haystack: string,
  needle: string,
): Array<{ start: number; end: number }> {
  if (haystack.length === 0 || needle.length === 0) return [];
  const exact: Array<{ start: number; end: number }> = [];
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, from);
    if (found === -1) break;
    exact.push({ start: found, end: found + needle.length });
    from = found + needle.length;
  }
  if (exact.length > 0) return exact;

  // Fallback for CRLF <-> LF line-ending conversion while keeping exact characters.
  const normNeedle = normalizeLineEndings(needle);
  if (normNeedle === needle && !haystack.includes('\r')) return [];
  const normChars: string[] = [];
  const normToOrig: number[] = [];
  for (let index = 0; index < haystack.length; index += 1) {
    const ch = haystack[index] as string;
    if (ch === '\r') {
      normChars.push('\n');
      normToOrig.push(index);
      if (haystack[index + 1] === '\n') index += 1;
    } else {
      normChars.push(ch);
      normToOrig.push(index);
    }
  }
  normToOrig.push(haystack.length);
  const normHaystack = normChars.join('');
  const matches: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  while (cursor <= normHaystack.length - normNeedle.length) {
    const found = normHaystack.indexOf(normNeedle, cursor);
    if (found === -1) break;
    const start = normToOrig[found] ?? 0;
    const end = normToOrig[found + normNeedle.length] ?? haystack.length;
    matches.push({ start, end });
    cursor = found + normNeedle.length;
  }
  return matches;
}

/** Human-readable count summary for the reader's post-relink warning notice (#181). */
export function formatNeedsReviewSummary(
  annotationCount: number,
  bookmarkCount: number,
): string | null {
  const parts: string[] = [];
  if (annotationCount > 0) {
    parts.push(`${annotationCount} ${annotationCount === 1 ? 'highlight' : 'highlights'}`);
  }
  if (bookmarkCount > 0) {
    parts.push(`${bookmarkCount} ${bookmarkCount === 1 ? 'bookmark' : 'bookmarks'}`);
  }
  if (parts.length === 0) return null;
  const total = annotationCount + bookmarkCount;
  const verb = total === 1 ? 'no longer matches' : 'no longer match';
  const reviewVerb = total === 1 ? 'needs' : 'need';
  return `${parts.join(' and ')} ${verb} the updated file and ${reviewVerb} review.`;
}
