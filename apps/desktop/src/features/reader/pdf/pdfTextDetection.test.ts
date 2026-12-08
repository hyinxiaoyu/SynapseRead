import { describe, expect, it } from 'vitest';

import {
  MAX_NO_TEXT_PROBE_PAGES,
  pdfPageHasText,
  shouldShowNoTextPdfNotice,
  textLayerHasSelectableText,
  unprobedSamplePages,
} from './pdfTextDetection';

describe('pdfTextDetection', () => {
  it('treats empty or whitespace-only runs as no text and non-whitespace runs as text', () => {
    expect(pdfPageHasText({ pageIndex: 0, runs: [] })).toBe(false);
    expect(
      pdfPageHasText({
        pageIndex: 0,
        runs: [{ text: '   \n\t ', rect: { x: 0.1, y: 0.1, width: 0.1, height: 0.02 } }],
      }),
    ).toBe(false);
    expect(
      pdfPageHasText({
        pageIndex: 0,
        runs: [{ text: 'Hello', rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.02 } }],
      }),
    ).toBe(true);
  });

  it('detects selectable text from a textLayer container', () => {
    expect(textLayerHasSelectableText({ textContent: '' })).toBe(false);
    expect(textLayerHasSelectableText({ textContent: '   \n ' })).toBe(false);
    expect(textLayerHasSelectableText({ textContent: null })).toBe(false);
    expect(textLayerHasSelectableText({ textContent: 'quick brown fox' })).toBe(true);
  });

  it('returns only unprobed pages within the leading sample window', () => {
    const observed = new Map<number, boolean>([
      [0, false],
      [2, false],
    ]);
    expect(unprobedSamplePages(10, observed)).toEqual([1, 3, 4]);
    expect(unprobedSamplePages(2, observed)).toEqual([1]);
    expect(unprobedSamplePages(0, observed)).toEqual([]);
  });

  it('shows the no-text notice only when all sampled pages lack text', () => {
    expect(shouldShowNoTextPdfNotice(3, new Map(), true)).toBe(false);
    // Cover-page only observed so far while probing is available: wait for sample window.
    expect(shouldShowNoTextPdfNotice(3, new Map([[0, false]]), true)).toBe(false);
    // Single-page image-only PDF: page 0 is the entire sample window.
    expect(shouldShowNoTextPdfNotice(1, new Map([[0, false]]), true)).toBe(true);
    // Mixed PDF (image cover + text page 2): never shows notice.
    expect(
      shouldShowNoTextPdfNotice(
        3,
        new Map([
          [0, false],
          [1, true],
        ]),
        true,
      ),
    ).toBe(false);
    // Large scanned PDF: shows once MAX_NO_TEXT_PROBE_PAGES leading pages are all empty.
    const allEmptySample = new Map<number, boolean>(
      Array.from({ length: MAX_NO_TEXT_PROBE_PAGES }, (_, index) => [index, false] as const),
    );
    expect(shouldShowNoTextPdfNotice(120, allEmptySample, true)).toBe(true);
    // When probing is unavailable, one empty rendered page is enough.
    expect(shouldShowNoTextPdfNotice(3, new Map([[0, false]]), false)).toBe(true);
  });
});
