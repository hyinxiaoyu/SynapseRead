import {
  doesRichTextExcerptMatch,
  needsHashVerification,
} from '@/features/reader/anchorVerification';
import type { EpubHandle, EpubSearchMatch } from '@/features/reader/epub/epubEngine';
import { foldSearchText } from '@/features/reader/searchText';
import type {
  AnchorVerificationStatus,
  Annotation,
  Bookmark,
  EpubAnchor,
  ReanchorSuggestion,
} from '@/types/domain';

const asEpubAnchor = (anchor: { format: string } | null | undefined): EpubAnchor | null =>
  anchor?.format === 'epub' ? (anchor as EpubAnchor) : null;

/** Verifies an EPUB annotation's CFI text when its `sourceFileHash` differs from the current file (#181). */
export async function verifyEpubAnnotation(
  handle: EpubHandle,
  documentFileHash: string,
  annotation: Annotation,
): Promise<AnchorVerificationStatus> {
  if (!needsHashVerification(annotation.sourceFileHash, documentFileHash)) {
    return 'matched';
  }
  const anchor = asEpubAnchor(annotation.anchor);
  if (!anchor) return 'needs_review';
  if (!annotation.excerptText || annotation.excerptText.trim() === '') {
    return 'needs_review';
  }
  if (!handle.resolveCfiText) return 'needs_review';
  try {
    const resolvedText = await handle.resolveCfiText(anchor.cfiRange, anchor.chapterHref);
    if (resolvedText === null) return 'needs_review';
    return doesRichTextExcerptMatch(resolvedText, annotation.excerptText)
      ? 'matched'
      : 'needs_review';
  } catch {
    return 'needs_review';
  }
}

/** EPUB bookmarks carry no excerpt text to verify passage identity after a file change. */
export function verifyEpubBookmark(
  documentFileHash: string,
  bookmark: Bookmark,
): AnchorVerificationStatus {
  return needsHashVerification(bookmark.sourceFileHash, documentFileHash)
    ? 'needs_review'
    : 'matched';
}

/** Searches EPUB chapters (original chapter first) for a mismatched annotation's text (#181). */
export async function findEpubReanchorSuggestion(
  handle: EpubHandle,
  anchor: EpubAnchor,
  excerptText: string | null,
  isCancelled: () => boolean,
): Promise<ReanchorSuggestion | null> {
  if (
    !handle.searchChapter ||
    !handle.resolveCfiText ||
    !handle.chapterCount ||
    !excerptText ||
    excerptText.trim() === ''
  ) {
    return null;
  }
  const expectedFolded = foldSearchText(excerptText, {
    caseSensitive: false,
    matchDiacritics: false,
  }).text.trim();
  if (expectedFolded.length === 0) return null;

  const preferredChapter = handle.spineIndexOf(anchor.chapterHref);
  const chapterOrder: number[] = [];
  if (preferredChapter >= 0 && preferredChapter < handle.chapterCount) {
    chapterOrder.push(preferredChapter);
  }
  for (let index = 0; index < handle.chapterCount; index += 1) {
    if (index !== preferredChapter) chapterOrder.push(index);
  }

  const searchPass = async (
    options: { caseSensitive: boolean; matchDiacritics: boolean },
    requireExact: boolean,
  ): Promise<{ match: EpubSearchMatch; matchedText: string; exact: boolean } | null> => {
    for (const chapterIndex of chapterOrder) {
      if (isCancelled()) return null;
      // Always search the whole book including hidden bilingual translations so
      // highlights made inside translations still get re-anchoring suggestions (#285).
      const matches = await handle.searchChapter?.(chapterIndex, excerptText, {
        ...options,
        includeHiddenBilingual: true,
      });
      if (isCancelled()) return null;
      for (const candidate of matches ?? []) {
        if (isCancelled()) return null;
        let resolvedText: string | null;
        try {
          resolvedText = await handle.resolveCfiText!(candidate.cfiRange, candidate.chapterHref);
        } catch {
          resolvedText = null;
        }
        if (isCancelled()) return null;
        // Never fall back to search snippets when the candidate CFI itself cannot resolve (#181).
        if (resolvedText === null || resolvedText.trim().length === 0) continue;
        const exact = doesRichTextExcerptMatch(resolvedText, excerptText);
        if (requireExact) {
          if (!exact) continue;
        } else {
          const resolvedFolded = foldSearchText(resolvedText, {
            caseSensitive: false,
            matchDiacritics: false,
          }).text.trim();
          if (resolvedFolded !== expectedFolded) continue;
        }
        return { match: candidate, matchedText: resolvedText, exact };
      }
    }
    return null;
  };

  let verified = await searchPass({ caseSensitive: true, matchDiacritics: true }, true);
  if (!verified && !isCancelled()) {
    verified = await searchPass({ caseSensitive: false, matchDiacritics: false }, false);
  }
  if (!verified || isCancelled()) return null;

  return {
    anchor: {
      format: 'epub',
      cfiRange: verified.match.cfiRange,
      chapterHref: verified.match.chapterHref,
    },
    locationLabel: verified.match.locationLabel,
    matchedText: verified.matchedText,
    exact: verified.exact,
  };
}
