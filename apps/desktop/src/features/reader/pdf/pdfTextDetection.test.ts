import { describe, expect, it } from 'vitest';

import {
  getNoTextPdfNoticeScope,
  MAX_NO_TEXT_PROBE_PAGES,
  pdfPageHasText,
  type PdfPageTextObservation,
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
    const observed = new Map<number, PdfPageTextObservation>([
      [0, 'no-text'],
      [2, 'unknown'],
    ]);
    expect(unprobedSamplePages(10, observed)).toEqual([1, 3, 4]);
    expect(unprobedSamplePages(2, observed)).toEqual([1]);
    expect(unprobedSamplePages(0, observed)).toEqual([]);
  });

  it('distinguishes partial checked pages from full-document confirmation and keeps failed pages unknown', () => {
    expect(getNoTextPdfNoticeScope(3, new Map(), true)).toBe('none');
    // Cover-page only observed while probing is available: wait for sample window.
    expect(getNoTextPdfNoticeScope(3, new Map([[0, 'no-text']]), true)).toBe('none');
    // Single-page image-only PDF: all 1 of 1 pages confirmed empty.
    expect(getNoTextPdfNoticeScope(1, new Map([[0, 'no-text']]), true)).toBe('all');
    // Mixed PDF (image cover + text page 2): never shows notice.
    expect(
      getNoTextPdfNoticeScope(
        3,
        new Map([
          [0, 'no-text'],
          [1, 'text'],
        ]),
        true,
      ),
    ).toBe('none');
    // 6-page PDF with only the 5-page sample checked: partial wording until page 6 is checked.
    const fivePageSample = new Map<number, PdfPageTextObservation>(
      Array.from({ length: MAX_NO_TEXT_PROBE_PAGES }, (_, index) => [index, 'no-text'] as const),
    );
    expect(getNoTextPdfNoticeScope(6, fivePageSample, true)).toBe('partial');
    // Once page 6 is also confirmed empty, upgrades to full-document wording.
    const allSixEmpty = new Map<number, PdfPageTextObservation>([
      ...fivePageSample,
      [5, 'no-text'],
    ]);
    expect(getNoTextPdfNoticeScope(6, allSixEmpty, true)).toBe('all');
    // If page 6 turns out to have text, notice clears completely.
    const textOnSixth = new Map<number, PdfPageTextObservation>([...fivePageSample, [5, 'text']]);
    expect(getNoTextPdfNoticeScope(6, textOnSixth, true)).toBe('none');
    // Unreadable/failed pages stay unknown and never allow claiming the whole PDF has no text.
    expect(
      getNoTextPdfNoticeScope(
        3,
        new Map([
          [0, 'no-text'],
          [1, 'unknown'],
          [2, 'no-text'],
        ]),
        true,
      ),
    ).toBe('partial');
    // If every observed page failed to read, never show a no-text notice.
    expect(
      getNoTextPdfNoticeScope(
        2,
        new Map([
          [0, 'unknown'],
          [1, 'unknown'],
        ]),
        true,
      ),
    ).toBe('none');
    // When probing is unavailable, 1 of 3 pages observed empty is still partial.
    expect(getNoTextPdfNoticeScope(3, new Map([[0, 'no-text']]), false)).toBe('partial');
  });
});
