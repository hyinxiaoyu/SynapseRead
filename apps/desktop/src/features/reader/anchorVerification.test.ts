import { describe, expect, it } from 'vitest';

import {
  doesPdfExcerptMatch,
  doesRichTextExcerptMatch,
  doesTxtExcerptMatch,
  findExactMatches,
  formatNeedsReviewSummary,
  needsHashVerification,
} from '@/features/reader/anchorVerification';
import { findEpubReanchorSuggestion } from '@/features/reader/epub/epubAnchorVerification';
import type { EpubHandle } from '@/features/reader/epub/epubEngine';
import {
  extractPdfAnchorText,
  findPdfReanchorSuggestion,
  searchPdfPage,
} from '@/features/reader/pdf/pdfAnchorVerification';
import type { PdfDocumentHandle, PdfPageText } from '@/features/reader/pdf/pdfEngine';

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

  it('aligns PDF search rects with Unicode code points (emoji/surrogate pairs) and skips unextractable candidates (#181)', async () => {
    // 1. Surrogate-pair emoji "😀" takes 2 UTF-16 code units but 1 Unicode code point.
    //    Searching "z" in "😀zxx" must produce a rect whose strict extraction returns "z".
    const emojiPage: PdfPageText = {
      pageIndex: 0,
      runs: [{ text: '😀zxx', rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.04 } }],
    };
    const matches = searchPdfPage(emojiPage, 'z', { caseSensitive: true, matchDiacritics: true });
    expect(matches).toHaveLength(1);
    const extracted = extractPdfAnchorText(new Map([[0, emojiPage]]), {
      format: 'pdf',
      pageIndex: 0,
      rects: [...matches[0]!.rects],
    });
    expect(extracted).toBe('z');

    const emojiEngine = {
      pageCount: 1,
      getPageText: async () => emojiPage,
    } as unknown as PdfDocumentHandle;
    const emojiSuggestion = await findPdfReanchorSuggestion(
      emojiEngine,
      { format: 'pdf', pageIndex: 0, rects: [{ x: 0.1, y: 0.8, width: 0.1, height: 0.04 }] },
      'z',
      async () => emojiPage,
      (pageIndex) => `Page ${pageIndex + 1}`,
      () => false,
    );
    expect(emojiSuggestion).not.toBeNull();
    expect(emojiSuggestion?.exact).toBe(true);
    expect(emojiSuggestion?.matchedText).toBe('z');

    // 2. When page 0 has invalid/unextractable rects (zero-height run) and page 1 has
    //    overlapping noise inside the painted rect, `findPdfReanchorSuggestion` must skip
    //    both and select page 2's clean candidate rather than falling back to search text.
    const degeneratePage: PdfPageText = {
      pageIndex: 0,
      runs: [{ text: 'target phrase', rect: { x: 0.1, y: 0.2, width: 0, height: 0 } }],
    };
    const pollutedPage: PdfPageText = {
      pageIndex: 1,
      runs: [
        { text: 'target phrase', rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.03 } },
        { text: 'NOISE', rect: { x: 0.15, y: 0.2, width: 0.1, height: 0.03 } },
      ],
    };
    const goodPage: PdfPageText = {
      pageIndex: 2,
      runs: [{ text: 'target phrase', rect: { x: 0.1, y: 0.3, width: 0.4, height: 0.03 } }],
    };
    const pages = [degeneratePage, pollutedPage, goodPage];
    const skipEngine = {
      pageCount: pages.length,
      getPageText: async (idx: number) => pages[idx]!,
    } as unknown as PdfDocumentHandle;
    const skippedSuggestion = await findPdfReanchorSuggestion(
      skipEngine,
      { format: 'pdf', pageIndex: 0, rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.03 }] },
      'target phrase',
      async (idx) => pages[idx]!,
      (pageIndex) => `Page ${pageIndex + 1}`,
      () => false,
    );
    expect(skippedSuggestion?.anchor.format).toBe('pdf');
    if (skippedSuggestion?.anchor.format === 'pdf') {
      expect(skippedSuggestion.anchor.pageIndex).toBe(2);
    }
    expect(skippedSuggestion?.exact).toBe(true);
    expect(skippedSuggestion?.matchedText).toBe('target phrase');

    // 3. When ONLY unextractable candidates exist, returns null (no unverified update offered).
    const allBadEngine = {
      pageCount: 1,
      getPageText: async () => degeneratePage,
    } as unknown as PdfDocumentHandle;
    const noSuggestion = await findPdfReanchorSuggestion(
      allBadEngine,
      { format: 'pdf', pageIndex: 0, rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.03 }] },
      'target phrase',
      async () => degeneratePage,
      (pageIndex) => `Page ${pageIndex + 1}`,
      () => false,
    );
    expect(noSuggestion).toBeNull();
  });

  it('uses real per-character text-layer rects under proportional fonts (WWiiii) so re-anchored highlights never bleed onto wide glyphs (#181)', async () => {
    // Proportional font geometry: 'W' is 0.14 wide, 'i' is 0.03 wide (total run [0.10, 0.50]).
    // Uniform-width estimation would place "iiii" at [0.233, 0.50], covering the second 'W'!
    const proportionalPage: PdfPageText = {
      pageIndex: 0,
      runs: [
        {
          text: 'WWiiii',
          rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.04 },
          charRects: [
            { x: 0.1, y: 0.2, width: 0.14, height: 0.04 }, // W
            { x: 0.24, y: 0.2, width: 0.14, height: 0.04 }, // W
            { x: 0.38, y: 0.2, width: 0.03, height: 0.04 }, // i
            { x: 0.41, y: 0.2, width: 0.03, height: 0.04 }, // i
            { x: 0.44, y: 0.2, width: 0.03, height: 0.04 }, // i
            { x: 0.47, y: 0.2, width: 0.03, height: 0.04 }, // i
          ],
        },
      ],
    };

    // A uniform-width rect [0.233, 0.50] bleeds over the second 'W' and MUST extract "Wiiii" (rejected!).
    const uniformBleedText = extractPdfAnchorText(new Map([[0, proportionalPage]]), {
      format: 'pdf',
      pageIndex: 0,
      rects: [{ x: 0.233, y: 0.2, width: 0.267, height: 0.04 }],
    });
    expect(uniformBleedText).toBe('Wiiii');
    expect(doesPdfExcerptMatch(uniformBleedText!, 'iiii')).toBe(false);

    // Re-anchoring "iiii" produces the exact narrow [0.38, 0.50] rect covering ONLY "iiii".
    const engine = {
      pageCount: 1,
      getPageText: async () => proportionalPage,
    } as unknown as PdfDocumentHandle;
    const suggestion = await findPdfReanchorSuggestion(
      engine,
      { format: 'pdf', pageIndex: 0, rects: [{ x: 0.1, y: 0.8, width: 0.12, height: 0.04 }] },
      'iiii',
      async () => proportionalPage,
      (pageIndex) => `Page ${pageIndex + 1}`,
      () => false,
    );
    expect(suggestion).not.toBeNull();
    expect(suggestion?.exact).toBe(true);
    expect(suggestion?.matchedText).toBe('iiii');
    expect(suggestion?.anchor.format).toBe('pdf');
    if (suggestion?.anchor.format === 'pdf') {
      expect(suggestion.anchor.rects).toHaveLength(1);
      expect(suggestion.anchor.rects[0]!.x).toBeCloseTo(0.38, 4);
      expect(suggestion.anchor.rects[0]!.width).toBeCloseTo(0.12, 4);
      // Strictly extracts "iiii" with zero overlap onto "WW".
      expect(extractPdfAnchorText(new Map([[0, proportionalPage]]), suggestion.anchor)).toBe(
        'iiii',
      );
    }
  });

  it('skips EPUB candidates whose CFI fails resolution and returns null when none resolve (#181)', async () => {
    const badCfi = 'epubcfi(/6/2!/4/2,/1:0,/1:13)';
    const goodCfi = 'epubcfi(/6/4!/4/2,/1:0,/1:13)';

    // First candidate returns null from resolveCfiText; second candidate resolves cleanly.
    const partialHandle = {
      chapterCount: 2,
      spineIndexOf: () => 0,
      searchChapter: async (chapterIndex: number) =>
        chapterIndex === 0
          ? [
              {
                cfiRange: badCfi,
                chapterHref: 'ch1.xhtml',
                locationLabel: 'Ch 1',
                matchText: 'target phrase',
                prefix: '',
                suffix: '',
              },
            ]
          : [
              {
                cfiRange: goodCfi,
                chapterHref: 'ch2.xhtml',
                locationLabel: 'Ch 2',
                matchText: 'target phrase',
                prefix: '',
                suffix: '',
              },
            ],
      resolveCfiText: async (cfi: string) => (cfi === goodCfi ? 'target phrase' : null),
    } as unknown as EpubHandle;

    const suggestion = await findEpubReanchorSuggestion(
      partialHandle,
      { format: 'epub', cfiRange: 'epubcfi(/6/2!/4/9,/1:0,/1:5)', chapterHref: 'ch1.xhtml' },
      'target phrase',
      () => false,
    );
    expect(suggestion).toEqual({
      anchor: { format: 'epub', cfiRange: goodCfi, chapterHref: 'ch2.xhtml' },
      locationLabel: 'Ch 2',
      matchedText: 'target phrase',
      exact: true,
    });

    // When every candidate fails CFI resolution, returns null (never falls back to search matchText).
    const brokenHandle = {
      ...partialHandle,
      resolveCfiText: async () => null,
    } as unknown as EpubHandle;
    const none = await findEpubReanchorSuggestion(
      brokenHandle,
      { format: 'epub', cfiRange: 'epubcfi(/6/2!/4/9,/1:0,/1:5)', chapterHref: 'ch1.xhtml' },
      'target phrase',
      () => false,
    );
    expect(none).toBeNull();
  });
});
