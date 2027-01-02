import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PdfPageText } from '@/features/reader/pdf/pdfEngine';
import {
  buildMultiPagePdfSelection,
  capturePdfCaretAnchor,
  charOffsetInTextLayer,
  domPointAtTextLayerOffset,
  spanFromPdfPageText,
} from '@/features/reader/pdf/pdfSelection';

function mockPageElement(pageIndex: number, lines: string[]): HTMLElement {
  const page = document.createElement('div');
  page.dataset.pageIndex = String(pageIndex);
  const layer = document.createElement('div');
  layer.className = 'textLayer';
  for (const line of lines) {
    const span = document.createElement('span');
    span.textContent = line;
    layer.append(span, document.createElement('br'));
  }
  const end = document.createElement('div');
  end.className = 'endOfContent';
  layer.append(end);
  page.append(layer);
  document.body.append(page);
  vi.spyOn(page, 'getBoundingClientRect').mockReturnValue({
    left: 0,
    top: 0,
    width: 600,
    height: 800,
    right: 600,
    bottom: 800,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  return page;
}

describe('pdfSelection (#238)', () => {
  const origGetClientRects = Range.prototype.getClientRects;

  beforeEach(() => {
    // jsdom has no layout for Range.getClientRects; give every non-collapsed range a box.
    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      writable: true,
      value: function (this: Range) {
        if (this.collapsed) return [] as unknown as DOMRectList;
        return [
          {
            left: 60,
            top: 100,
            width: 240,
            height: 16,
            right: 300,
            bottom: 116,
            x: 60,
            y: 100,
            toJSON: () => ({}),
          },
        ] as unknown as DOMRectList;
      },
    });
  });

  afterEach(() => {
    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      writable: true,
      value: origGetClientRects,
    });
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  it('round-trips charOffsetInTextLayer and domPointAtTextLayerOffset across spans', () => {
    const page = mockPageElement(0, ['Hello world', 'Second line']);
    const layer = page.querySelector('.textLayer')!;
    const spans = layer.querySelectorAll('span');
    const secondText = spans[1]!.firstChild as Text;

    const offset = charOffsetInTextLayer(layer, secondText, 6);
    expect(offset).toBe('Hello world'.length + 6);

    const point = domPointAtTextLayerOffset(layer, offset!);
    expect(point).toEqual({ node: secondText, offset: 6 });
  });

  it('builds a full multi-page selection across unmounted intermediate pages (forward and backward)', async () => {
    const page0 = mockPageElement(0, ['Page 0 intro', 'Page 0 tail']);
    const page0Span0 = page0.querySelectorAll('span')[0]!.firstChild as Text;
    const anchor0 = capturePdfCaretAnchor(page0, page0Span0, 7, 0);
    expect(anchor0).not.toBeNull();
    expect(anchor0?.tailSpan?.text).toBe('intro\nPage 0 tail');

    // Simulate scrolling down so pages 0..4 unmount and only pages 5..6 remain mounted.
    page0.remove();
    const page5 = mockPageElement(5, ['Page 5 mounted line']);
    const page6 = mockPageElement(6, ['Page 6 start', 'Page 6 end']);
    const mounted = new Map<number, HTMLElement>([
      [5, page5],
      [6, page6],
    ]);

    const loadPageText = vi.fn(async (pageIndex: number): Promise<PdfPageText> => {
      if (pageIndex === 3) {
        // Blank/image-only intermediate page contributes no text without failing the selection.
        return { pageIndex, runs: [], hasGlyphGeometry: false };
      }
      return {
        pageIndex,
        hasGlyphGeometry: false,
        runs: [
          {
            text: `Page ${pageIndex} line 1`,
            rect: { x: 0.1, y: 0.1, width: 0.5, height: 0.03 },
            hasEOL: true,
          },
          {
            text: `Page ${pageIndex} line 2`,
            rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.03 },
          },
        ],
      };
    });

    const page6Span0 = page6.querySelectorAll('span')[0]!.firstChild as Text;
    const forward = await buildMultiPagePdfSelection({
      anchor: anchor0!,
      targetPageElement: page6,
      targetPageIndex: 6,
      targetPoint: { node: page6Span0, offset: 'Page 6 start'.length },
      rotation: 0,
      mountedPages: mounted,
      loadPageText,
    });

    expect(forward).not.toBeNull();
    // Covers page 0, 1, 2, 4, 5, 6 (page 3 had no text).
    expect(forward!.spans.map((s) => s.pageIndex)).toEqual([0, 1, 2, 4, 5, 6]);
    expect(forward!.text).toContain('intro\nPage 0 tail');
    expect(forward!.text).toContain('Page 1 line 1');
    expect(forward!.text).toContain('Page 4 line 2');
    expect(forward!.text).toContain('Page 5 mounted line');
    expect(forward!.text).toContain('Page 6 start');
    expect(forward!.text).not.toContain('Page 6 end');
    expect(loadPageText).toHaveBeenCalledTimes(4);

    // Backward: anchor captured on page 6, scrolled up to page 0.
    const anchor6 = capturePdfCaretAnchor(page6, page6Span0, 'Page 6'.length, 0);
    page5.remove();
    page6.remove();
    const page0Again = mockPageElement(0, ['Page 0 intro', 'Page 0 tail']);
    const backward = await buildMultiPagePdfSelection({
      anchor: anchor6!,
      targetPageElement: page0Again,
      targetPageIndex: 0,
      targetPoint: { node: page0Again.querySelectorAll('span')[0]!.firstChild as Text, offset: 0 },
      rotation: 0,
      mountedPages: new Map([[0, page0Again]]),
      loadPageText,
    });
    expect(backward).not.toBeNull();
    expect(backward!.spans.map((s) => s.pageIndex)).toEqual([0, 1, 2, 4, 5, 6]);
    expect(backward!.text.endsWith('Page 6')).toBe(true);
  });

  it('refuses to truncate when an unmounted intermediate page cannot be loaded', async () => {
    const page0 = mockPageElement(0, ['Start page']);
    const anchor0 = capturePdfCaretAnchor(
      page0,
      page0.querySelector('span')!.firstChild as Text,
      0,
      0,
    );
    page0.remove();
    const page4 = mockPageElement(4, ['End page']);

    const failed = await buildMultiPagePdfSelection({
      anchor: anchor0!,
      targetPageElement: page4,
      targetPageIndex: 4,
      targetPoint: { node: page4.querySelector('span')!.firstChild as Text, offset: 8 },
      rotation: 0,
      mountedPages: new Map([[4, page4]]),
      loadPageText: async () => {
        throw new Error('decode failed');
      },
    });
    expect(failed).toBeNull();

    const missingLoader = await buildMultiPagePdfSelection({
      anchor: anchor0!,
      targetPageElement: page4,
      targetPageIndex: 4,
      targetPoint: { node: page4.querySelector('span')!.firstChild as Text, offset: 8 },
      rotation: 0,
      mountedPages: new Map([[4, page4]]),
      loadPageText: undefined,
    });
    expect(missingLoader).toBeNull();
  });

  it('extracts text and merged line rects via spanFromPdfPageText', () => {
    const span = spanFromPdfPageText({
      pageIndex: 2,
      runs: [
        {
          text: 'Hello',
          rect: { x: 0.1, y: 0.2, width: 0.1, height: 0.03 },
          followedBySpace: true,
        },
        { text: 'world', rect: { x: 0.22, y: 0.2, width: 0.1, height: 0.03 }, hasEOL: true },
        { text: 'Next', rect: { x: 0.1, y: 0.26, width: 0.1, height: 0.03 } },
      ],
    });
    expect(span).not.toBeNull();
    expect(span?.text).toBe('Hello world\nNext');
    expect(span?.rects.length).toBeGreaterThanOrEqual(2);
  });
});
