import type { PdfPageText } from './pdfEngine';

/**
 * How many leading pages to sample when the first rendered page has no text layer.
 * Avoids false positives on PDFs with an image-only cover page while keeping large
 * scanned PDFs fast on open (#216).
 */
export const MAX_NO_TEXT_PROBE_PAGES = 5;

/** True when extracted PDF page text contains at least one non-whitespace character. */
export function pdfPageHasText(pageText: PdfPageText): boolean {
  return pageText.runs.some((run) => run.text.trim().length > 0);
}

/** True when a rendered `.textLayer` DOM container contains selectable non-whitespace text. */
export function textLayerHasSelectableText(layer: Pick<Node, 'textContent'>): boolean {
  return (layer.textContent ?? '').trim().length > 0;
}

/** Leading page indices in `[0, min(pageCount, MAX_NO_TEXT_PROBE_PAGES))` not yet checked. */
export function unprobedSamplePages(
  pageCount: number,
  observedPages: ReadonlyMap<number, boolean>,
): number[] {
  const limit = Math.min(Math.max(pageCount, 0), MAX_NO_TEXT_PROBE_PAGES);
  const missing: number[] = [];
  for (let pageIndex = 0; pageIndex < limit; pageIndex += 1) {
    if (!observedPages.has(pageIndex)) missing.push(pageIndex);
  }
  return missing;
}

/**
 * Whether to show the one-time scanned/no-text PDF notice.
 *
 * Returns `false` if any observed page has text or if no page has been observed yet.
 * When `canProbeMorePages` is true, waits until the initial sample window of leading
 * pages has been checked so a PDF with an image-only cover page does not flash a
 * false warning.
 */
export function shouldShowNoTextPdfNotice(
  pageCount: number,
  observedPages: ReadonlyMap<number, boolean>,
  canProbeMorePages: boolean,
): boolean {
  if (pageCount <= 0 || observedPages.size === 0) return false;
  for (const hasText of observedPages.values()) {
    if (hasText) return false;
  }
  if (!canProbeMorePages) return true;
  return unprobedSamplePages(pageCount, observedPages).length === 0;
}
