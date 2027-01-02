import { describe, expect, it } from 'vitest';

import {
  applyChapterFontScale,
  applyChapterJustify,
  calibrateChapterTypography,
  computeWideTableScrollLeft,
  DEFAULT_EPUB_BODY_PX,
  measureClippedTextWidth,
  parseComputedFontSizePx,
  syncWideTables,
  WIDE_TABLE_ATTR,
} from './epubTypography';

function createChapterWithCss(
  bookCss: string,
  bodyHtml: string,
): {
  doc: Document;
  prefsStyle: HTMLStyleElement;
} {
  const iframe = document.createElement('iframe');
  document.body.appendChild(iframe);
  const doc = iframe.contentDocument as Document;
  doc.open();
  doc.write(
    `<!DOCTYPE html><html><head><style>${bookCss}</style></head><body>${bodyHtml}</body></html>`,
  );
  doc.close();
  const prefsStyle = doc.createElement('style');
  prefsStyle.setAttribute('data-synapse-preferences', 'true');
  doc.head.appendChild(prefsStyle);
  return { doc, prefsStyle };
}

function buildTestPrefsCss(fontSizePercent: number, baseRootPx: number): string {
  const scale = fontSizePercent / 100;
  const bodyPx = (DEFAULT_EPUB_BODY_PX * scale).toFixed(3);
  return `
    html { font-size: ${(baseRootPx * scale).toFixed(3)}px !important; }
    body { font-size: ${bodyPx}px !important; }
  `;
}

function computedPx(doc: Document, el: Element): number {
  const view = doc.defaultView as Window;
  const rootRaw = view.getComputedStyle(doc.documentElement).fontSize;
  const rootPx = parseComputedFontSizePx(rootRaw, 16, 16) ?? 16;
  const bodyRaw = view.getComputedStyle(doc.body).fontSize;
  const bodyPx = parseComputedFontSizePx(bodyRaw, rootPx, rootPx) ?? DEFAULT_EPUB_BODY_PX;
  const chain: Element[] = [];
  for (let cur: Element | null = el; cur && cur !== doc.body; cur = cur.parentElement) {
    chain.unshift(cur);
  }
  let parentPx = bodyPx;
  for (const node of chain) {
    const raw = view.getComputedStyle(node as HTMLElement).fontSize;
    parentPx = parseComputedFontSizePx(raw, parentPx, rootPx) ?? parentPx;
  }
  return parentPx;
}

describe('epubTypography (#257, #252)', () => {
  it('scales pt, px, rem (under 62.5% root), and em paragraphs at identical ratios while keeping relative headings/small/sup', () => {
    const cases = [
      {
        name: 'em control',
        css: 'p.para { font-size: 1em; } h1 { font-size: 2em; } small { font-size: 0.8em; } sup { font-size: 0.75em; }',
        expectedBody100: 16.8,
        expectedPara100: 16.8,
      },
      {
        name: '12pt paragraphs',
        css: 'p.para { font-size: 12pt; } h1 { font-size: 24pt; } small { font-size: 0.8em; } sup { font-size: 0.75em; }',
        expectedBody100: 16.8,
        expectedPara100: 16,
      },
      {
        name: '15px paragraphs',
        css: 'p.para { font-size: 15px; } h1 { font-size: 30px; } small { font-size: 0.8em; } sup { font-size: 0.75em; }',
        expectedBody100: 16.8,
        expectedPara100: 15,
      },
      {
        name: '62.5% root with 1.6rem paragraphs',
        css: 'html { font-size: 62.5%; } p.para { font-size: 1.6rem; } h1 { font-size: 3.2rem; } small { font-size: 0.8em; } sup { font-size: 0.75em; }',
        expectedBody100: 16.8,
        expectedPara100: 16,
      },
    ];

    for (const testCase of cases) {
      const { doc, prefsStyle } = createChapterWithCss(
        testCase.css,
        '<h1>Heading</h1><p class="unsized">Unsized</p><p class="para">Body <small>note</small><sup>1</sup></p>',
      );
      try {
        const cal = calibrateChapterTypography(doc, prefsStyle, buildTestPrefsCss);
        expect(cal, testCase.name).not.toBeNull();
        const baseRootPx = cal?.baseRootPx ?? 16;

        const applySize = (percent: number) => {
          prefsStyle.textContent = buildTestPrefsCss(percent, baseRootPx);
          applyChapterFontScale(cal, percent);
        };

        const h1 = doc.querySelector('h1') as Element;
        const unsized = doc.querySelector('p.unsized') as Element;
        const para = doc.querySelector('p.para') as Element;
        const small = doc.querySelector('small') as Element;
        const sup = doc.querySelector('sup') as Element;

        applySize(100);
        expect(computedPx(doc, unsized), `${testCase.name} unsized@100`).toBeCloseTo(
          testCase.expectedBody100,
          1,
        );
        expect(computedPx(doc, para), `${testCase.name} para@100`).toBeCloseTo(
          testCase.expectedPara100,
          1,
        );
        const h1Ratio100 = computedPx(doc, h1) / computedPx(doc, para);
        const smallRatio100 = computedPx(doc, small) / computedPx(doc, para);
        const supRatio100 = computedPx(doc, sup) / computedPx(doc, para);

        for (const step of [110, 120, 130, 80]) {
          applySize(step);
          const factor = step / 100;
          expect(computedPx(doc, para), `${testCase.name} para@${step}`).toBeCloseTo(
            testCase.expectedPara100 * factor,
            1,
          );
          expect(
            computedPx(doc, h1) / computedPx(doc, para),
            `${testCase.name} h1@${step}`,
          ).toBeCloseTo(h1Ratio100, 2);
          expect(
            computedPx(doc, small) / computedPx(doc, para),
            `${testCase.name} small@${step}`,
          ).toBeCloseTo(smallRatio100, 2);
          expect(
            computedPx(doc, sup) / computedPx(doc, para),
            `${testCase.name} sup@${step}`,
          ).toBeCloseTo(supRatio100, 2);
        }

        // Returning to 100% restores inline overrides cleanly.
        applySize(100);
        expect(para.hasAttribute('data-synapse-scaled-font')).toBe(false);
        expect(computedPx(doc, para)).toBeCloseTo(testCase.expectedPara100, 1);
      } finally {
        doc.defaultView?.frameElement?.remove();
      }
    }
  });

  it('replaces only justified paragraphs when Justify is off and preserves center/right alignment', () => {
    const { doc } = createChapterWithCss(
      `
        p.body { text-align: justify; }
        p.center { text-align: center; }
        p.right { text-align: right; }
      `,
      `
        <p class="center" id="title">Book Title</p>
        <p class="right" id="credit">— Author</p>
        <p class="center" id="break">* * *</p>
        <p class="body" id="body">A justified body paragraph.</p>
        <p style="text-align: justify;" id="inline-justify">Inline justified.</p>
        <p style="text-align: center;" id="inline-center">Inline centered.</p>
      `,
    );
    try {
      const view = doc.defaultView as Window;
      const title = doc.getElementById('title') as HTMLElement;
      const credit = doc.getElementById('credit') as HTMLElement;
      const sceneBreak = doc.getElementById('break') as HTMLElement;
      const bodyP = doc.getElementById('body') as HTMLElement;
      const inlineJustify = doc.getElementById('inline-justify') as HTMLElement;
      const inlineCenter = doc.getElementById('inline-center') as HTMLElement;

      applyChapterJustify(doc, false);

      expect(view.getComputedStyle(title).textAlign).toBe('center');
      expect(view.getComputedStyle(credit).textAlign).toBe('right');
      expect(view.getComputedStyle(sceneBreak).textAlign).toBe('center');
      expect(view.getComputedStyle(inlineCenter).textAlign).toBe('center');
      expect(bodyP.style.getPropertyValue('text-align')).toBe('start');
      expect(bodyP.style.getPropertyPriority('text-align')).toBe('important');
      expect(inlineJustify.style.getPropertyValue('text-align')).toBe('start');

      // Toggling Justify back on reverts inline overrides cleanly.
      applyChapterJustify(doc, true);
      expect(bodyP.style.getPropertyValue('text-align')).toBe('');
      expect(inlineJustify.style.getPropertyValue('text-align')).toBe('justify');
      expect(view.getComputedStyle(title).textAlign).toBe('center');
      expect(view.getComputedStyle(credit).textAlign).toBe('right');
    } finally {
      doc.defaultView?.frameElement?.remove();
    }
  });

  it('marks overflowing tables in paginated mode only and leaves narrow tables and Scroll mode untouched (#252)', () => {
    const { doc } = createChapterWithCss(
      '',
      `
        <table id="wide"><tr><td>Wide</td></tr></table>
        <table id="narrow"><tr><td>Narrow</td></tr></table>
        <table id="outer-wide"><tr><td><table id="nested"><tr><td>Nested</td></tr></table></td></tr></table>
      `,
    );
    try {
      const wide = doc.getElementById('wide') as HTMLElement;
      const narrow = doc.getElementById('narrow') as HTMLElement;
      const outerWide = doc.getElementById('outer-wide') as HTMLElement;
      const nested = doc.getElementById('nested') as HTMLElement;

      Object.defineProperty(wide, 'scrollWidth', { value: 1200, configurable: true });
      Object.defineProperty(narrow, 'scrollWidth', { value: 420, configurable: true });
      Object.defineProperty(outerWide, 'scrollWidth', { value: 1100, configurable: true });
      Object.defineProperty(nested, 'scrollWidth', { value: 900, configurable: true });

      expect(syncWideTables(doc, { paginated: true, columnWidth: 640 })).toBe(true);
      expect(wide.getAttribute(WIDE_TABLE_ATTR)).toBe('true');
      expect(narrow.hasAttribute(WIDE_TABLE_ATTR)).toBe(false);
      expect(outerWide.getAttribute(WIDE_TABLE_ATTR)).toBe('true');
      expect(nested.hasAttribute(WIDE_TABLE_ATTR)).toBe(false);

      // Idempotent when nothing changed.
      expect(syncWideTables(doc, { paginated: true, columnWidth: 640 })).toBe(false);

      // Scroll mode removes all wide-table markers.
      expect(syncWideTables(doc, { paginated: false, columnWidth: 640 })).toBe(true);
      expect(wide.hasAttribute(WIDE_TABLE_ATTR)).toBe(false);
      expect(outerWide.hasAttribute(WIDE_TABLE_ATTR)).toBe(false);
    } finally {
      doc.defaultView?.frameElement?.remove();
    }
  });

  it('measures clipped text width using the wide table border box instead of unclipped cells (#252)', () => {
    const { doc } = createChapterWithCss(
      'body { padding-left: 20px; padding-right: 20px; }',
      '<p id="intro">Intro</p><table id="wide" data-synapse-wide-table="true"><tr><td>Long cell</td></tr></table>',
    );
    try {
      const intro = doc.getElementById('intro') as HTMLElement;
      const wide = doc.getElementById('wide') as HTMLElement;
      const origCreateRange = doc.createRange.bind(doc);
      doc.createRange = () => {
        const range = origCreateRange();
        let selected: Node | null = null;
        range.selectNode = (node: Node) => {
          selected = node;
        };
        range.getBoundingClientRect = () =>
          selected === intro ? new DOMRect(20, 0, 560, 20) : new DOMRect(20, 40, 1600, 40);
        return range;
      };
      wide.getBoundingClientRect = () => new DOMRect(20, 40, 560, 40);

      // Uses wide table's clipped 560px box + 40px body padding = 600px (not 1600px).
      expect(measureClippedTextWidth(doc)).toBe(600);
    } finally {
      doc.defaultView?.frameElement?.remove();
    }
  });

  it('compares scaled font sizes numerically so re-applying the same size reports no change (#257)', () => {
    const { doc, prefsStyle } = createChapterWithCss(
      'p.para { font-size: 12pt; }',
      '<p class="para">Body</p>',
    );
    try {
      const cal = calibrateChapterTypography(doc, prefsStyle, buildTestPrefsCss);
      expect(cal).not.toBeNull();
      // 16px * 1.2 = 19.2px; CSSOM normalizes "19.200px" to "19.2px".
      expect(applyChapterFontScale(cal, 120)).toBe(true);
      const para = doc.querySelector('p.para') as HTMLElement;
      expect(para.style.getPropertyValue('font-size')).toBe('19.2px');
      // Re-applying identical 120% must detect no change instead of triggering relayout.
      expect(applyChapterFontScale(cal, 120)).toBe(false);
      // Changing to another size reports true, then repeating it reports false.
      expect(applyChapterFontScale(cal, 130)).toBe(true);
      expect(applyChapterFontScale(cal, 130)).toBe(false);
    } finally {
      doc.defaultView?.frameElement?.remove();
    }
  });

  it('clamps wide-table jump scrollLeft for both LTR ([0, max]) and RTL ([-max, 0]) tables (#252)', () => {
    // RTL table starting at right edge (scrollLeft = 0) jumping to an offscreen left cell.
    const rtlLeftJump = computeWideTableScrollLeft({
      currentScrollLeft: 0,
      scrollWidth: 1200,
      clientWidth: 400,
      tableLeft: 100,
      tableRight: 500,
      targetLeft: -350,
      targetRight: -200,
      isRtl: true,
    });
    expect(rtlLeftJump).toBe(-684);

    // RTL jump past the leftmost edge clamps to -maxScroll (-800), never 0.
    const rtlFarLeftJump = computeWideTableScrollLeft({
      currentScrollLeft: 0,
      scrollWidth: 1200,
      clientWidth: 400,
      tableLeft: 100,
      tableRight: 500,
      targetLeft: -700,
      targetRight: -550,
      isRtl: true,
    });
    expect(rtlFarLeftJump).toBe(-800);

    // RTL table scrolled left (-800) jumping back to an offscreen right cell clamps <= 0.
    const rtlRightJump = computeWideTableScrollLeft({
      currentScrollLeft: -800,
      scrollWidth: 1200,
      clientWidth: 400,
      tableLeft: 100,
      tableRight: 500,
      targetLeft: 1150,
      targetRight: 1300,
      isRtl: true,
    });
    expect(rtlRightJump).toBe(0);

    // LTR table starting at left edge (0) jumping to an offscreen right cell clamps in [0, max].
    const ltrRightJump = computeWideTableScrollLeft({
      currentScrollLeft: 0,
      scrollWidth: 1200,
      clientWidth: 400,
      tableLeft: 100,
      tableRight: 500,
      targetLeft: 800,
      targetRight: 950,
      isRtl: false,
    });
    expect(ltrRightJump).toBe(684);

    // Already-visible target returns null.
    expect(
      computeWideTableScrollLeft({
        currentScrollLeft: -200,
        scrollWidth: 1200,
        clientWidth: 400,
        tableLeft: 100,
        tableRight: 500,
        targetLeft: 150,
        targetRight: 300,
        isRtl: true,
      }),
    ).toBeNull();
  });
});
