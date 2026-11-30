import { doesPdfExcerptMatch, needsHashVerification } from '@/features/reader/anchorVerification';
import {
  buildSearchSnippet,
  type DocumentSearchResultItem,
  findSearchMatches,
  type SearchOptions,
} from '@/features/reader/DocumentSearch';
import type { PdfDocumentHandle, PdfPageText } from '@/features/reader/pdf/pdfEngine';
import { mergeLineRects } from '@/features/reader/pdf/pdfGeometry';
import { foldSearchText } from '@/features/reader/searchText';
import type {
  AnchorVerificationStatus,
  Annotation,
  Bookmark,
  NormalizedRect,
  PdfAnchor,
  ReanchorSuggestion,
} from '@/types/domain';

export interface PdfSearchMatch extends DocumentSearchResultItem {
  pageIndex: number;
  rects: readonly NormalizedRect[];
  /** Raw substring matched in the page's extracted text. */
  matchedText: string;
}

export interface PdfSearchOptions extends SearchOptions {
  /**
   * When `true` (cross-version anchor re-anchoring), skip any match whose
   * participating runs lack complete per-glyph `charRects` rather than falling
   * back to uniform-width estimation (#181). Normal Find leaves this `false`.
   */
  requireGlyphRects?: boolean;
}

const IGNORABLE_GLYPH_RE = /^[\s\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]$/;

const asPdfAnchor = (anchor: { format: string } | null | undefined): PdfAnchor | null =>
  anchor?.format === 'pdf' ? (anchor as PdfAnchor) : null;

function isValidPdfRect(rect: NormalizedRect): boolean {
  return (
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.x >= 0 &&
    rect.y >= 0 &&
    rect.width > 0 &&
    rect.height > 0 &&
    rect.x + rect.width <= 1 &&
    rect.y + rect.height <= 1
  );
}

/**
 * Returns `true` only when a PDF run carries a measured, valid bounding box for
 * every visible code point. Missing or truncated `charRects` cannot prove exact
 * glyph boundaries under proportional fonts (#181).
 */
function hasReliableRunGlyphRects(run: {
  text: string;
  charRects?: readonly (NormalizedRect | null)[];
}): boolean {
  const chars = Array.from(run.text);
  if (!run.charRects || run.charRects.length !== chars.length) return false;
  for (let index = 0; index < chars.length; index += 1) {
    const ch = chars[index];
    if (!ch || IGNORABLE_GLYPH_RE.test(ch)) continue;
    const charRect = run.charRects[index];
    if (!charRect || !isValidPdfRect(charRect)) return false;
  }
  return true;
}

/** Searches one PDF page's extracted runs and maps matches back to normalized rects. */
export function searchPdfPage(
  pageText: PdfPageText,
  query: string,
  options: PdfSearchOptions,
): PdfSearchMatch[] {
  const requireGlyphRects = options.requireGlyphRects === true;
  if (requireGlyphRects && pageText.hasGlyphGeometry === false) {
    return [];
  }

  let fullText = '';
  const spans: {
    start: number;
    end: number;
    text: string;
    rect: NormalizedRect;
    charRects?: readonly (NormalizedRect | null)[];
  }[] = [];
  let prevHadEOL = false;

  for (const run of pageText.runs) {
    if (
      fullText.length > 0 &&
      prevHadEOL &&
      !fullText.endsWith(' ') &&
      !fullText.endsWith('\n') &&
      !run.text.startsWith(' ')
    ) {
      fullText += '\n';
    }
    const start = fullText.length;
    fullText += run.text;
    const end = fullText.length;
    spans.push({
      start,
      end,
      text: run.text,
      rect: run.rect,
      ...(run.charRects ? { charRects: run.charRects } : {}),
    });
    prevHadEOL = Boolean(run.hasEOL);
  }

  const rawMatches = findSearchMatches(fullText, query, options);
  const results: PdfSearchMatch[] = [];
  for (let matchIndex = 0; matchIndex < rawMatches.length; matchIndex += 1) {
    const rawMatch = rawMatches[matchIndex];
    if (!rawMatch) continue;
    const { start, end } = rawMatch;
    const rawRects: NormalizedRect[] = [];
    let missingGlyphGeometry = false;
    for (const span of spans) {
      if (span.end <= start || span.start >= end) continue;
      const overlapStart = Math.max(start, span.start) - span.start;
      const overlapEnd = Math.min(end, span.end) - span.start;
      const startCodePoint = Array.from(span.text.slice(0, overlapStart)).length;
      const endCodePoint = Array.from(span.text.slice(0, overlapEnd)).length;

      // Prefer real per-code-point glyph rects measured from the `.textLayer` DOM so
      // proportional fonts (e.g. `WWiiii`) never bleed onto adjacent wide glyphs (#181).
      if (hasReliableRunGlyphRects(span)) {
        for (let cp = startCodePoint; cp < endCodePoint; cp += 1) {
          const charRect = span.charRects?.[cp];
          if (charRect && isValidPdfRect(charRect)) {
            rawRects.push(charRect);
          }
        }
        continue;
      }

      if (requireGlyphRects) {
        missingGlyphGeometry = true;
        break;
      }

      const totalCodePoints = Math.max(Array.from(span.text).length, 1);
      const x = Math.min(
        1,
        Math.max(0, span.rect.x + span.rect.width * (startCodePoint / totalCodePoints)),
      );
      const width = Math.min(
        1 - x,
        Math.max(0.004, span.rect.width * ((endCodePoint - startCodePoint) / totalCodePoints)),
      );
      rawRects.push({
        x,
        y: span.rect.y,
        width,
        height: span.rect.height,
      });
    }
    if (missingGlyphGeometry) continue;
    const rects = mergeLineRects(rawRects);
    const snippet = buildSearchSnippet(fullText, start, end);
    results.push({
      id: `pdf-${pageText.pageIndex}-${matchIndex}`,
      pageIndex: pageText.pageIndex,
      rects,
      matchedText: fullText.slice(start, end),
      locationLabel: `Page ${pageText.pageIndex + 1}`,
      ...snippet,
    });
  }
  return results;
}

function extractRectText(pageText: PdfPageText, rect: NormalizedRect): string | null {
  if (pageText.hasGlyphGeometry === false) return null;
  if (!isValidPdfRect(rect)) return null;
  if (pageText.runs.length > 0 && pageText.runs.every((run) => !run.charRects)) {
    return null;
  }
  const left = Math.max(0, rect.x);
  const right = Math.min(1, rect.x + rect.width);
  const rectBottom = rect.y + rect.height;

  const overlapping = pageText.runs
    .filter((run) => {
      const box = run.rect;
      if (!isValidPdfRect(box)) return false;
      const boxBottom = box.y + box.height;
      const verticalOverlap = Math.min(rectBottom, boxBottom) - Math.max(rect.y, box.y);
      const minHeight = Math.min(rect.height, box.height);
      const centerY = box.y + box.height / 2;
      const verticallyAligned =
        (minHeight > 0 && verticalOverlap >= minHeight * 0.4) ||
        (centerY >= rect.y - rect.height * 0.15 && centerY <= rectBottom + rect.height * 0.15);
      if (!verticallyAligned) return false;
      return box.x <= right && box.x + box.width >= left;
    })
    .sort((a, b) => a.rect.x - b.rect.x);

  const parts: string[] = [];
  for (const run of overlapping) {
    const chars = Array.from(run.text);
    if (chars.length === 0) continue;
    // Cross-version verification and re-anchoring must never fall back to uniform-width
    // estimation when per-glyph geometry is missing or incomplete (#181).
    if (!hasReliableRunGlyphRects(run)) {
      return null;
    }
    let taken = '';
    for (let index = 0; index < chars.length; index += 1) {
      const charBox = run.charRects?.[index];
      if (!charBox || !isValidPdfRect(charBox)) continue;
      const charBottom = charBox.y + charBox.height;
      const verticalOverlap = Math.min(rectBottom, charBottom) - Math.max(rect.y, charBox.y);
      const minHeight = Math.min(rect.height, charBox.height);
      const charCenterY = charBox.y + charBox.height / 2;
      const charVertAligned =
        (minHeight > 0 && verticalOverlap >= minHeight * 0.4) ||
        (charCenterY >= rect.y - rect.height * 0.15 &&
          charCenterY <= rectBottom + rect.height * 0.15);
      if (!charVertAligned) continue;
      const overlapX = Math.min(right, charBox.x + charBox.width) - Math.max(left, charBox.x);
      // Include any glyph substantially covered (>= 30% of its real width) so both
      // truncated rects and rects bleeding onto adjacent proportional glyphs fail strict matching.
      if (overlapX >= charBox.width * 0.3) {
        taken += chars[index] as string;
      }
    }
    if (taken) parts.push(taken);
  }
  return parts.join('');
}

/** Extracts text strictly inside every painted rect/span of a PDF anchor (no padding, #181). */
export function extractPdfAnchorText(
  pageTexts: ReadonlyMap<number, PdfPageText>,
  anchor: PdfAnchor,
): string | null {
  const spans =
    anchor.pageSpans && anchor.pageSpans.length > 0
      ? anchor.pageSpans
      : [{ pageIndex: anchor.pageIndex, rects: anchor.rects }];
  if (spans.length === 0) return null;
  const parts: string[] = [];
  for (const span of spans) {
    if (span.rects.length === 0) return null;
    const pageText = pageTexts.get(span.pageIndex);
    if (!pageText || pageText.hasGlyphGeometry === false) return null;
    for (const rect of span.rects) {
      const covered = extractRectText(pageText, rect);
      if (covered === null) return null;
      if (covered) parts.push(covered);
    }
  }
  return parts.join(' ');
}

/** Verifies a PDF annotation against the loaded `engine` when its `sourceFileHash` changed (#181). */
export async function verifyPdfAnnotation(
  engine: PdfDocumentHandle,
  documentFileHash: string,
  annotation: Annotation,
  getPageTextCached: (pageIndex: number) => Promise<PdfPageText | null>,
): Promise<AnchorVerificationStatus> {
  if (!needsHashVerification(annotation.sourceFileHash, documentFileHash)) {
    return 'matched';
  }
  const anchor = asPdfAnchor(annotation.anchor);
  if (!anchor) return 'needs_review';
  const spans =
    anchor.pageSpans && anchor.pageSpans.length > 0
      ? anchor.pageSpans
      : [{ pageIndex: anchor.pageIndex, rects: anchor.rects }];
  if (spans.some((span) => span.pageIndex < 0 || span.pageIndex >= engine.pageCount)) {
    return 'needs_review';
  }
  if (!annotation.excerptText || annotation.excerptText.trim() === '') {
    // Area/image captures cannot be verified by text comparison after file content changes.
    return 'needs_review';
  }
  if (!engine.getPageText) return 'needs_review';

  const pageTexts = new Map<number, PdfPageText>();
  for (const span of spans) {
    if (pageTexts.has(span.pageIndex)) continue;
    const text = await getPageTextCached(span.pageIndex);
    if (!text) return 'needs_review';
    pageTexts.set(span.pageIndex, text);
  }
  const extracted = extractPdfAnchorText(pageTexts, anchor);
  if (extracted === null) return 'needs_review';
  return doesPdfExcerptMatch(extracted, annotation.excerptText) ? 'matched' : 'needs_review';
}

/** PDF bookmarks hold only a page index and label, so any changed file marks them for review. */
export function verifyPdfBookmark(
  documentFileHash: string,
  bookmark: Bookmark,
): AnchorVerificationStatus {
  return needsHashVerification(bookmark.sourceFileHash, documentFileHash)
    ? 'needs_review'
    : 'matched';
}

/** Searches PDF pages (nearest to original page first) for a mismatched annotation's text (#181). */
export async function findPdfReanchorSuggestion(
  engine: PdfDocumentHandle,
  anchor: PdfAnchor,
  excerptText: string | null,
  getPageTextCached: (pageIndex: number) => Promise<PdfPageText | null>,
  formatLocation: (pageIndex: number) => string,
  isCancelled: () => boolean,
): Promise<ReanchorSuggestion | null> {
  if (!engine.getPageText || !excerptText || excerptText.trim() === '') return null;
  const pageOrder: number[] = [];
  for (let index = 0; index < engine.pageCount; index += 1) pageOrder.push(index);
  pageOrder.sort(
    (a, b) => Math.abs(a - anchor.pageIndex) - Math.abs(b - anchor.pageIndex) || a - b,
  );

  const expectedFolded = foldSearchText(excerptText, {
    caseSensitive: false,
    matchDiacritics: false,
  }).text.trim();
  if (expectedFolded.length === 0) return null;

  const originalY = anchor.rects[0]?.y ?? 0;
  const searchPass = async (
    options: SearchOptions,
    requireExact: boolean,
  ): Promise<{ anchor: PdfAnchor; matchedText: string; exact: boolean } | null> => {
    let best: { anchor: PdfAnchor; matchedText: string; exact: boolean } | null = null;
    let bestPageDist = Number.POSITIVE_INFINITY;
    let bestYDist = Number.POSITIVE_INFINITY;
    for (const pageIndex of pageOrder) {
      if (isCancelled()) return null;
      const pageDist = Math.abs(pageIndex - anchor.pageIndex);
      if (pageDist > bestPageDist) break;
      const pageText = await getPageTextCached(pageIndex);
      if (!pageText || pageText.hasGlyphGeometry === false || isCancelled()) continue;
      const pageMap = new Map([[pageIndex, pageText]]);
      const matches = searchPdfPage(pageText, excerptText, {
        ...options,
        requireGlyphRects: true,
      });
      for (const match of matches) {
        if (match.rects.length === 0 || !match.rects.every(isValidPdfRect)) continue;
        const candidateAnchor: PdfAnchor = {
          format: 'pdf',
          pageIndex: match.pageIndex,
          rects: [...match.rects],
        };
        // Only trust text actually extracted from the final candidate rects; never fall back
        // to search text when rect extraction is empty or covers different characters (#181).
        const coveredText = extractPdfAnchorText(pageMap, candidateAnchor);
        if (coveredText === null || coveredText.trim().length === 0) continue;
        const exact = doesPdfExcerptMatch(coveredText, excerptText);
        if (requireExact) {
          if (!exact) continue;
        } else {
          const coveredFolded = foldSearchText(coveredText, {
            caseSensitive: false,
            matchDiacritics: false,
          }).text.trim();
          if (coveredFolded !== expectedFolded) continue;
        }
        const yDist = Math.abs((match.rects[0]?.y ?? 0) - originalY);
        if (pageDist < bestPageDist || (pageDist === bestPageDist && yDist < bestYDist)) {
          best = { anchor: candidateAnchor, matchedText: coveredText, exact };
          bestPageDist = pageDist;
          bestYDist = yDist;
        }
      }
    }
    return best;
  };

  let verified = await searchPass({ caseSensitive: true, matchDiacritics: true }, true);
  if (!verified && !isCancelled()) {
    verified = await searchPass({ caseSensitive: false, matchDiacritics: false }, false);
  }
  if (!verified || isCancelled()) return null;

  return {
    anchor: verified.anchor,
    locationLabel: formatLocation(verified.anchor.pageIndex),
    matchedText: verified.matchedText,
    exact: verified.exact,
  };
}
