import {
  doesTxtExcerptMatch,
  findExactMatches,
  needsHashVerification,
} from '@/features/reader/anchorVerification';
import { findSearchMatches } from '@/features/reader/searchText';
import { headingIndexAt } from '@/features/reader/txt/chapters';
import type { TxtReaderModel } from '@/features/reader/txt/windowedTextModel';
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
  model: TxtReaderModel,
  documentFileHash: string,
  annotation: Annotation,
  offWindowText?: string,
): AnchorVerificationStatus {
  if (!needsHashVerification(annotation.sourceFileHash, documentFileHash)) {
    return 'matched';
  }
  const anchor = asTxtAnchor(annotation.anchor);
  if (!anchor) return 'needs_review';
  if (!annotation.excerptText || annotation.excerptText.trim() === '') {
    return 'needs_review';
  }
  if (model.kind === 'windowed') {
    if (anchor.endByteOffset > model.loadedBytes) return 'needs_review';
    const fullRange = model.fullRangeFor(anchor);
    if (fullRange) {
      const currentText = model.slice(fullRange.startUnit, fullRange.endUnit);
      return doesTxtExcerptMatch(currentText, annotation.excerptText) ? 'matched' : 'needs_review';
    }
    if (offWindowText === undefined) return 'checking';
    return doesTxtExcerptMatch(offWindowText, annotation.excerptText) ? 'matched' : 'needs_review';
  }
  const range = model.rangeFor(anchor);
  if (!range) {
    return model.complete ? 'needs_review' : 'checking';
  }
  const currentText = model.slice(range.startUnit, range.endUnit);
  return doesTxtExcerptMatch(currentText, annotation.excerptText) ? 'matched' : 'needs_review';
}

/**
 * Verifies a TXT bookmark against the loaded model when its
 * `sourceFileHash` differs from `documentFileHash` (#181).
 */
export function verifyTxtBookmark(
  model: TxtReaderModel,
  documentFileHash: string,
  bookmark: Bookmark,
  offWindowLineText?: string,
): AnchorVerificationStatus {
  if (!needsHashVerification(bookmark.sourceFileHash, documentFileHash)) {
    return 'matched';
  }
  const anchor = asTxtAnchor(bookmark.anchor);
  if (!anchor) return 'needs_review';
  const separatorIndex = bookmark.label.indexOf(' · ');
  if (separatorIndex === -1) {
    // Plain "Line N" bookmark carries no passage snippet to prove the line stayed the same.
    return 'needs_review';
  }
  const savedSnippet = bookmark.label.slice(separatorIndex + 3).trim();
  if (!savedSnippet) return 'needs_review';

  let currentLine: string;
  if (model.kind === 'windowed') {
    if (anchor.endByteOffset > model.loadedBytes) return 'needs_review';
    const fullRange = model.fullRangeFor(anchor);
    if (fullRange) {
      currentLine = model.rowText(model.rowAtUnit(fullRange.startUnit)).trim();
    } else {
      if (offWindowLineText === undefined) return 'checking';
      currentLine = offWindowLineText.trim();
    }
  } else {
    const range = model.rangeFor(anchor);
    if (!range) {
      return model.complete ? 'needs_review' : 'checking';
    }
    currentLine = model.rowText(model.rowAtUnit(range.startUnit)).trim();
  }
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
  model: TxtReaderModel,
  anchor: TxtAnchor,
  excerptText: string | null,
): ReanchorSuggestion | null {
  if (model.kind === 'windowed' || !model.complete || !excerptText || excerptText.trim() === '') {
    return null;
  }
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
