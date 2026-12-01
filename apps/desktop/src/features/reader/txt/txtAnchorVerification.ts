import {
  doesTxtExcerptMatch,
  findExactMatches,
  needsHashVerification,
} from '@/features/reader/anchorVerification';
import { findSearchMatches } from '@/features/reader/searchText';
import { headingIndexAt } from '@/features/reader/txt/chapters';
import type { TxtTextModel } from '@/features/reader/txt/textModel';
import { formatLocationWithSuffix } from '@/lib/sourceAttribution';
import type {
  AnchorVerificationStatus,
  Annotation,
  Bookmark,
  ReanchorSuggestion,
  TxtAnchor,
} from '@/types/domain';

const asTxtAnchor = (anchor: { format: string } | null | undefined): TxtAnchor | null =>
  anchor?.format === 'txt' ? (anchor as TxtAnchor) : null;

/**
 * Verifies a TXT annotation against the loaded `TxtTextModel` when its
 * `sourceFileHash` differs from `documentFileHash` (#181).
 */
export function verifyTxtAnnotation(
  model: TxtTextModel,
  documentFileHash: string,
  annotation: Annotation,
): AnchorVerificationStatus {
  if (!needsHashVerification(annotation.sourceFileHash, documentFileHash)) {
    return 'matched';
  }
  const anchor = asTxtAnchor(annotation.anchor);
  if (!anchor) return 'needs_review';
  const range = model.rangeFor(anchor);
  if (!range) {
    return model.complete ? 'needs_review' : 'checking';
  }
  if (!annotation.excerptText || annotation.excerptText.trim() === '') {
    return 'needs_review';
  }
  const currentText = model.slice(range.startUnit, range.endUnit);
  return doesTxtExcerptMatch(currentText, annotation.excerptText) ? 'matched' : 'needs_review';
}

/**
 * Verifies a TXT bookmark against the loaded `TxtTextModel` when its
 * `sourceFileHash` differs from `documentFileHash` (#181).
 */
export function verifyTxtBookmark(
  model: TxtTextModel,
  documentFileHash: string,
  bookmark: Bookmark,
): AnchorVerificationStatus {
  if (!needsHashVerification(bookmark.sourceFileHash, documentFileHash)) {
    return 'matched';
  }
  const anchor = asTxtAnchor(bookmark.anchor);
  if (!anchor) return 'needs_review';
  const range = model.rangeFor(anchor);
  if (!range) {
    return model.complete ? 'needs_review' : 'checking';
  }
  const separatorIndex = bookmark.label.indexOf(' · ');
  if (separatorIndex === -1) {
    // Plain "Line N" bookmark carries no passage snippet to prove the line stayed the same.
    return 'needs_review';
  }
  const savedSnippet = bookmark.label.slice(separatorIndex + 3).trim();
  if (!savedSnippet) return 'needs_review';
  const currentLine = model.rowText(model.rowAtUnit(range.startUnit)).trim();
  if (savedSnippet.endsWith('…')) {
    const prefix = savedSnippet.slice(0, -1);
    return prefix.length > 0 && currentLine.startsWith(prefix) ? 'matched' : 'needs_review';
  }
  return currentLine === savedSnippet ? 'matched' : 'needs_review';
}

/**
 * Searches the loaded `TxtTextModel` for a mismatched annotation's `excerptText`,
 * exact first and then with folded Find matching, returning source-file byte
 * offsets derived from `TxtTextModel` (ADR 0002, #181).
 */
export function findTxtReanchorSuggestion(
  model: TxtTextModel,
  anchor: TxtAnchor,
  excerptText: string | null,
): ReanchorSuggestion | null {
  if (!model.complete || !excerptText || excerptText.trim() === '') return null;
  const fullText = model.slice(0, model.rowStart(model.rowCount));
  if (fullText.length === 0) return null;

  let candidates = findExactMatches(fullText, excerptText);
  if (candidates.length === 0) {
    candidates = findSearchMatches(fullText, excerptText);
  }
  if (candidates.length === 0) return null;

  let bestAnchor: TxtAnchor | null = null;
  let bestMatchedText = '';
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const nextAnchor = model.anchorForRange(candidate.start, candidate.end);
    if (!nextAnchor) continue;
    const distance = Math.abs(nextAnchor.startByteOffset - anchor.startByteOffset);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestAnchor = nextAnchor;
      bestMatchedText = model.slice(candidate.start, candidate.end);
    }
  }
  if (!bestAnchor) return null;

  const anchorRow = model.rowAtSourceOffset(bestAnchor.startByteOffset) ?? 0;
  const heading = model.headings[headingIndexAt(model.headings, anchorRow)] ?? null;
  const linePart = `Line ${bestAnchor.lineIndex + 1}`;
  const locationLabel = formatLocationWithSuffix(heading?.label, linePart);
  return {
    anchor: bestAnchor,
    locationLabel,
    displayLocation: linePart,
    matchedText: bestMatchedText,
    exact: doesTxtExcerptMatch(bestMatchedText, excerptText),
  };
}
