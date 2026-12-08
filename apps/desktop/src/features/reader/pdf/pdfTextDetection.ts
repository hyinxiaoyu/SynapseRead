import type { PdfPageText } from './pdfEngine';

/**
 * How many leading pages to sample when the first rendered page has no text layer.
 * Avoids false positives on PDFs with an image-only cover page while keeping large
 * scanned PDFs fast on open (#216).
 */
export const MAX_NO_TEXT_PROBE_PAGES = 5;

/**
 * Result of checking a single PDF page for selectable text:
 * - `'text'`: at least one non-whitespace text item was found
 * - `'no-text'`: the page was read and had zero non-whitespace text items
 * - `'unknown'`: reading/probing the page failed, so it is neither confirmed empty nor retried
 */
export type PdfPageTextObservation = 'text' | 'no-text' | 'unknown';

/**
 * Scope of the scanned/no-text PDF notice:
 * - `'none'`: do not show a notice (text found, still sampling, or no page confirmed empty)
 * - `'partial'`: all sampled pages lacked text, but unchecked or unreadable pages remain
 * - `'all'`: every page in the document has been confirmed to have no selectable text
 */
export type NoTextPdfNoticeScope = 'none' | 'partial' | 'all';

/** True when extracted PDF page text contains at least one non-whitespace character. */
export function pdfPageHasText(pageText: PdfPageText): boolean {
  return pageText.runs.some((run) => run.text.trim().length > 0);
}

/** True when a rendered `.textLayer` DOM container contains selectable non-whitespace text. */
export function textLayerHasSelectableText(layer: Pick<Node, 'textContent'>): boolean {
  return (layer.textContent ?? '').trim().length > 0;
}

/** Leading page indices in `[0, min(pageCount, MAX_NO_TEXT_PROBE_PAGES))` not yet attempted. */
export function unprobedSamplePages(
  pageCount: number,
  observedPages: ReadonlyMap<number, PdfPageTextObservation>,
): number[] {
  const limit = Math.min(Math.max(pageCount, 0), MAX_NO_TEXT_PROBE_PAGES);
  const missing: number[] = [];
  for (let pageIndex = 0; pageIndex < limit; pageIndex += 1) {
    if (!observedPages.has(pageIndex)) missing.push(pageIndex);
  }
  return missing;
}

/**
 * Determines whether and how strongly to word the one-time no-text PDF notice.
 *
 * Returns `'none'` if any page has text, if no page was confirmed `'no-text'`, or while
 * leading sample pages are still being probed. Returns `'all'` only when every page in
 * the document has been confirmed `'no-text'`; returns `'partial'` when only a subset
 * of pages was checked or some pages failed to read (`'unknown'`).
 */
export function getNoTextPdfNoticeScope(
  pageCount: number,
  observedPages: ReadonlyMap<number, PdfPageTextObservation>,
  canProbeMorePages: boolean,
): NoTextPdfNoticeScope {
  if (pageCount <= 0 || observedPages.size === 0) return 'none';
  let confirmedNoTextCount = 0;
  for (const status of observedPages.values()) {
    if (status === 'text') return 'none';
    if (status === 'no-text') confirmedNoTextCount += 1;
  }
  if (confirmedNoTextCount === 0) return 'none';
  if (canProbeMorePages && unprobedSamplePages(pageCount, observedPages).length > 0) {
    return 'none';
  }
  return confirmedNoTextCount >= pageCount ? 'all' : 'partial';
}
