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
  verifyPdfAnnotation,
} from '@/features/reader/pdf/pdfAnchorVerification';
import type { PdfDocumentHandle, PdfPageText, PdfTextRun } from '@/features/reader/pdf/pdfEngine';
import type { Annotation, NormalizedRect } from '@/types/domain';

function measuredRun(text: string, rect: NormalizedRect, hasEOL?: boolean): PdfTextRun {
  const chars = Array.from(text);
  const step = chars.length > 0 ? rect.width / chars.length : 0;
  return {
    text,
    rect,
    charRects: chars.map((_, index) => ({
      x: rect.x + step * index,
      y: rect.y,
      width: step,
      height: rect.height,
    })),
    ...(hasEOL ? { hasEOL: true } : {}),
  };
}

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
      hasGlyphGeometry: true,
      runs: [measuredRun('😀zxx', { x: 0.1, y: 0.2, width: 0.4, height: 0.04 })],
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
      hasGlyphGeometry: true,
      runs: [{ text: 'target phrase', rect: { x: 0.1, y: 0.2, width: 0, height: 0 } }],
    };
    const pollutedPage: PdfPageText = {
      pageIndex: 1,
      hasGlyphGeometry: true,
      runs: [
        measuredRun('target phrase', { x: 0.1, y: 0.2, width: 0.4, height: 0.03 }),
        measuredRun('NOISE', { x: 0.15, y: 0.2, width: 0.1, height: 0.03 }),
      ],
    };
    const goodPage: PdfPageText = {
      pageIndex: 2,
      hasGlyphGeometry: true,
      runs: [measuredRun('target phrase', { x: 0.1, y: 0.3, width: 0.4, height: 0.03 })],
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
      hasGlyphGeometry: true,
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

  it('keeps Find working on fallback runs while refusing PDF cross-version verification and re-anchoring when glyph rects are missing or partial (#181)', async () => {
    const fallbackPage: PdfPageText = {
      pageIndex: 0,
      hasGlyphGeometry: false,
      runs: [{ text: 'WWiiii', rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.04 } }],
    };

    // Normal Find still locates "iiii" using the fallback estimation path.
    const findMatches = searchPdfPage(fallbackPage, 'iiii', {
      caseSensitive: true,
      matchDiacritics: true,
    });
    expect(findMatches).toHaveLength(1);
    expect(findMatches[0]!.rects.length).toBeGreaterThan(0);

    // Cross-version verification MUST stay `needs_review` when glyph geometry failed.
    const annotation: Annotation = {
      id: 'ann-fallback',
      documentId: 'doc-1',
      notebookId: 'nb-1',
      anchor: {
        format: 'pdf',
        pageIndex: 0,
        rects: [{ x: 0.233, y: 0.2, width: 0.267, height: 0.04 }],
      },
      excerptText: 'iiii',
      excerptImagePath: null,
      note: null,
      color: '#fde047',
      style: 'highlight',
      locationLabel: 'Page 1',
      sourceFileHash: 'hash-old',
      createdAt: '2026-01-01T00:00:00Z',
    };
    const fallbackEngine = {
      pageCount: 1,
      getPageText: async () => fallbackPage,
    } as unknown as PdfDocumentHandle;
    expect(
      await verifyPdfAnnotation(fallbackEngine, 'hash-new', annotation, async () => fallbackPage),
    ).toBe('needs_review');
    expect(
      await findPdfReanchorSuggestion(
        fallbackEngine,
        annotation.anchor as Extract<Annotation['anchor'], { format: 'pdf' }>,
        'iiii',
        async () => fallbackPage,
        (pageIndex) => `Page ${pageIndex + 1}`,
        () => false,
      ),
    ).toBeNull();

    // Partial missing `charRects` (missing a matched glyph OR an adjacent glyph) must also
    // stay `needs_review` and skip that candidate rather than saving unverified rects.
    const missingTargetGlyphPage: PdfPageText = {
      pageIndex: 0,
      hasGlyphGeometry: true,
      runs: [
        {
          text: 'WWiiii',
          rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.04 },
          charRects: [
            { x: 0.1, y: 0.2, width: 0.14, height: 0.04 },
            { x: 0.24, y: 0.2, width: 0.14, height: 0.04 },
            null, // missing glyph rect for 'i'
            { x: 0.41, y: 0.2, width: 0.03, height: 0.04 },
            { x: 0.44, y: 0.2, width: 0.03, height: 0.04 },
            { x: 0.47, y: 0.2, width: 0.03, height: 0.04 },
          ],
        },
      ],
    };
    const missingAdjacentGlyphPage: PdfPageText = {
      pageIndex: 0,
      hasGlyphGeometry: true,
      runs: [
        {
          text: 'WWiiii',
          rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.04 },
          charRects: [
            { x: 0.1, y: 0.2, width: 0.14, height: 0.04 },
            null, // missing glyph rect for adjacent 'W'
            { x: 0.38, y: 0.2, width: 0.03, height: 0.04 },
            { x: 0.41, y: 0.2, width: 0.03, height: 0.04 },
            { x: 0.44, y: 0.2, width: 0.03, height: 0.04 },
            { x: 0.47, y: 0.2, width: 0.03, height: 0.04 },
          ],
        },
      ],
    };
    for (const partialPage of [missingTargetGlyphPage, missingAdjacentGlyphPage]) {
      const partialEngine = {
        pageCount: 1,
        getPageText: async () => partialPage,
      } as unknown as PdfDocumentHandle;
      expect(
        await verifyPdfAnnotation(partialEngine, 'hash-new', annotation, async () => partialPage),
      ).toBe('needs_review');
      expect(
        await findPdfReanchorSuggestion(
          partialEngine,
          annotation.anchor as Extract<Annotation['anchor'], { format: 'pdf' }>,
          'iiii',
          async () => partialPage,
          (pageIndex) => `Page ${pageIndex + 1}`,
          () => false,
        ),
      ).toBeNull();
    }

    // If page 0 has partial/missing glyph geometry and page 1 has complete glyph rects,
    // re-anchoring skips page 0 and selects page 1 cleanly.
    const validPage1: PdfPageText = {
      pageIndex: 1,
      hasGlyphGeometry: true,
      runs: [
        {
          text: 'WWiiii',
          rect: { x: 0.1, y: 0.25, width: 0.4, height: 0.04 },
          charRects: [
            { x: 0.1, y: 0.25, width: 0.14, height: 0.04 },
            { x: 0.24, y: 0.25, width: 0.14, height: 0.04 },
            { x: 0.38, y: 0.25, width: 0.03, height: 0.04 },
            { x: 0.41, y: 0.25, width: 0.03, height: 0.04 },
            { x: 0.44, y: 0.25, width: 0.03, height: 0.04 },
            { x: 0.47, y: 0.25, width: 0.03, height: 0.04 },
          ],
        },
      ],
    };
    const multiPages = [missingTargetGlyphPage, validPage1];
    const multiEngine = {
      pageCount: 2,
      getPageText: async (idx: number) => multiPages[idx]!,
    } as unknown as PdfDocumentHandle;
    const recovered = await findPdfReanchorSuggestion(
      multiEngine,
      annotation.anchor as Extract<Annotation['anchor'], { format: 'pdf' }>,
      'iiii',
      async (idx) => multiPages[idx]!,
      (pageIndex) => `Page ${pageIndex + 1}`,
      () => false,
    );
    expect(recovered?.anchor.format).toBe('pdf');
    if (recovered?.anchor.format === 'pdf') {
      expect(recovered.anchor.pageIndex).toBe(1);
      expect(recovered.anchor.rects[0]!.x).toBeCloseTo(0.38, 4);
      expect(recovered.anchor.rects[0]!.width).toBeCloseTo(0.12, 4);
    }
  });

  it('preserves PDF word spaces when a space charRect is null or across same-line word gaps without splitting zero-width chars (#181)', async () => {
    // 1. Single run "Hello World" with null charRect on the space (index 5).
    const helloWorldBase = measuredRun('Hello World', {
      x: 0.1,
      y: 0.2,
      width: 0.33,
      height: 0.03,
    });
    const helloWorldChars = [...helloWorldBase.charRects!];
    helloWorldChars[5] = null;
    const nullSpacePage: PdfPageText = {
      pageIndex: 0,
      hasGlyphGeometry: true,
      runs: [{ ...helloWorldBase, charRects: helloWorldChars }],
    };
    const helloWorldAnchor = {
      format: 'pdf' as const,
      pageIndex: 0,
      rects: [{ x: 0.1, y: 0.2, width: 0.33, height: 0.03 }],
    };
    expect(extractPdfAnchorText(new Map([[0, nullSpacePage]]), helloWorldAnchor)).toBe(
      'Hello World',
    );
    const helloWorldAnn: Annotation = {
      id: 'ann-space-null',
      documentId: 'doc-1',
      notebookId: 'nb-1',
      anchor: helloWorldAnchor,
      excerptText: 'Hello World',
      excerptImagePath: null,
      note: null,
      color: '#fde047',
      style: 'highlight',
      locationLabel: 'Page 1',
      sourceFileHash: 'hash-old',
      createdAt: '2026-01-01T00:00:00Z',
    };
    const nullSpaceEngine = {
      pageCount: 1,
      getPageText: async () => nullSpacePage,
    } as unknown as PdfDocumentHandle;
    expect(
      await verifyPdfAnnotation(
        nullSpaceEngine,
        'hash-new',
        helloWorldAnn,
        async () => nullSpacePage,
      ),
    ).toBe('matched');

    // 2. Single run "foo\u200Bbar" with null charRect on \u200B (index 3) must stay "foobar",
    //    NOT insert a bogus space between "foo" and "bar".
    const zwBase = measuredRun('foo\u200Bbar', { x: 0.1, y: 0.3, width: 0.21, height: 0.03 });
    const zwChars = [...zwBase.charRects!];
    zwChars[3] = null;
    const zwPage: PdfPageText = {
      pageIndex: 0,
      hasGlyphGeometry: true,
      runs: [{ ...zwBase, charRects: zwChars }],
    };
    expect(
      extractPdfAnchorText(new Map([[0, zwPage]]), {
        format: 'pdf',
        pageIndex: 0,
        rects: [{ x: 0.1, y: 0.3, width: 0.21, height: 0.03 }],
      }),
    ).toBe('foobar');

    // 3. Two adjacent same-line runs "Hello" (0.10..0.18) and "World" (0.20..0.28) separated by
    //    a horizontal word gap (> 0.15 * height): both verification and re-anchoring see "Hello World".
    const splitRunsPage: PdfPageText = {
      pageIndex: 0,
      hasGlyphGeometry: true,
      runs: [
        measuredRun('Hello', { x: 0.1, y: 0.2, width: 0.08, height: 0.03 }),
        measuredRun('World', { x: 0.2, y: 0.2, width: 0.08, height: 0.03 }),
      ],
    };
    const splitAnchor = {
      format: 'pdf' as const,
      pageIndex: 0,
      rects: [{ x: 0.1, y: 0.2, width: 0.18, height: 0.03 }],
    };
    const splitEngine = {
      pageCount: 1,
      getPageText: async () => splitRunsPage,
    } as unknown as PdfDocumentHandle;
    expect(extractPdfAnchorText(new Map([[0, splitRunsPage]]), splitAnchor)).toBe('Hello World');
    expect(
      await verifyPdfAnnotation(
        splitEngine,
        'hash-new',
        { ...helloWorldAnn, anchor: splitAnchor },
        async () => splitRunsPage,
      ),
    ).toBe('matched');
    const splitSuggestion = await findPdfReanchorSuggestion(
      splitEngine,
      { format: 'pdf', pageIndex: 0, rects: [{ x: 0.1, y: 0.8, width: 0.18, height: 0.03 }] },
      'Hello World',
      async () => splitRunsPage,
      (pageIndex) => `Page ${pageIndex + 1}`,
      () => false,
    );
    expect(splitSuggestion).not.toBeNull();
    expect(splitSuggestion?.exact).toBe(true);
    expect(splitSuggestion?.matchedText).toBe('Hello World');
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
