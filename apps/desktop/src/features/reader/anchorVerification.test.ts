import { describe, expect, it } from 'vitest';

import {
  doesPdfExcerptMatch,
  doesRichTextExcerptMatch,
  doesTxtExcerptMatch,
  findExactMatches,
  formatNeedsReviewSummary,
  needsHashVerification,
} from '@/features/reader/anchorVerification';

describe('anchorVerification', () => {
  it('checks whether sourceFileHash is unknown or differs from the current file hash', () => {
    expect(needsHashVerification('hash-a', 'hash-a')).toBe(false);
    expect(needsHashVerification('hash-a', 'hash-b')).toBe(true);
    expect(needsHashVerification(null, 'hash-b')).toBe(true);
    expect(needsHashVerification(undefined, 'hash-b')).toBe(true);
  });

  it('matches TXT excerpts verbatim while allowing CRLF/LF normalization', () => {
    expect(doesTxtExcerptMatch('The quick brown fox.', 'The quick brown fox.')).toBe(true);
    expect(doesTxtExcerptMatch('line 1\r\nline 2', 'line 1\nline 2')).toBe(true);
    expect(doesTxtExcerptMatch('The quick brown dog.', 'The quick brown fox.')).toBe(false);
    expect(doesTxtExcerptMatch('any text', '   ')).toBe(false);
  });

  it('matches rich text (EPUB) excerpts across collapsed whitespace while preserving case and accents', () => {
    expect(doesRichTextExcerptMatch('The  quick\n\tbrown   fox.', 'The quick brown fox.')).toBe(
      true,
    );
    expect(doesRichTextExcerptMatch('The quick brown fox.', 'the quick brown fox.')).toBe(false);
    expect(doesRichTextExcerptMatch('cafe', 'café')).toBe(false);
  });

  it('matches PDF excerpts strictly under the painted rectangle and rejects truncated or shifted passages', () => {
    expect(doesPdfExcerptMatch('The quick brown fox', 'The quick brown fox')).toBe(true);
    // Partial/truncated coverage under the painted rect must NOT pass verification (#181).
    expect(doesPdfExcerptMatch('he quick brow', 'The quick brown')).toBe(false);
    expect(doesPdfExcerptMatch('he quick brown fo', 'The quick brown fox')).toBe(false);
    // Short excerpts require an exact match and never match inside unrelated text.
    expect(doesPdfExcerptMatch('a fox jumped', 'fox')).toBe(false);
    // Different text at the same rects fails cleanly.
    expect(doesPdfExcerptMatch('Preface added here', 'The quick brown fox')).toBe(false);
  });

  it('finds exact matches in verbatim and CRLF-converted text', () => {
    expect(findExactMatches('alpha beta alpha', 'alpha')).toEqual([
      { start: 0, end: 5 },
      { start: 11, end: 16 },
    ]);
    expect(findExactMatches('first\r\nsecond\r\nthird', 'first\nsecond')).toEqual([
      { start: 0, end: 13 },
    ]);
  });

  it('formats review summary counts in plain English', () => {
    expect(formatNeedsReviewSummary(0, 0)).toBeNull();
    expect(formatNeedsReviewSummary(1, 0)).toBe(
      '1 highlight no longer matches the updated file and needs review.',
    );
    expect(formatNeedsReviewSummary(2, 1)).toBe(
      '2 highlights and 1 bookmark no longer match the updated file and need review.',
    );
    expect(formatNeedsReviewSummary(0, 2)).toBe(
      '2 bookmarks no longer match the updated file and need review.',
    );
  });
});
