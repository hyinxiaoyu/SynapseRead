import {
  doesRichTextExcerptMatch,
  needsHashVerification,
} from '@/features/reader/anchorVerification';
import type { EpubHandle, EpubSearchMatch } from '@/features/reader/epub/epubEngine';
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
  if (!handle.searchChapter || !handle.chapterCount || !excerptText || excerptText.trim() === '') {
    return null;
  }
  const preferredChapter = handle.spineIndexOf(anchor.chapterHref);
  const chapterOrder: number[] = [];
  if (preferredChapter >= 0 && preferredChapter < handle.chapterCount) {
    chapterOrder.push(preferredChapter);
  }
  for (let index = 0; index < handle.chapterCount; index += 1) {
    if (index !== preferredChapter) chapterOrder.push(index);
  }

  const searchPass = async (options: {
    caseSensitive: boolean;
    matchDiacritics: boolean;
  }): Promise<EpubSearchMatch | null> => {
    for (const chapterIndex of chapterOrder) {
      if (isCancelled()) return null;
      const matches = await handle.searchChapter?.(chapterIndex, excerptText, options);
      if (isCancelled()) return null;
      const first = matches?.[0];
      if (first) return first;
    }
    return null;
  };

  let match = await searchPass({ caseSensitive: true, matchDiacritics: true });
  if (!match && !isCancelled()) {
    match = await searchPass({ caseSensitive: false, matchDiacritics: false });
  }
  if (!match || isCancelled()) return null;

  let resolvedText: string | null = null;
  if (handle.resolveCfiText) {
    try {
      resolvedText = await handle.resolveCfiText(match.cfiRange, match.chapterHref);
    } catch {
      resolvedText = null;
    }
  }
  if (isCancelled()) return null;
  const matchedText =
    resolvedText && resolvedText.trim().length > 0 ? resolvedText : match.matchText;

  return {
    anchor: {
      format: 'epub',
      cfiRange: match.cfiRange,
      chapterHref: match.chapterHref,
    },
    locationLabel: match.locationLabel,
    matchedText,
    exact: doesRichTextExcerptMatch(matchedText, excerptText),
  };
}
