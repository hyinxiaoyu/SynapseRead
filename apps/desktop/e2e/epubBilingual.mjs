import { assert } from './harness.mjs';

const visibleHost = `[...document.querySelectorAll('[data-testid="epub-host"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;
const frame = `${visibleHost}?.querySelector('iframe')`;
const frameDocument = `${frame}?.contentDocument`;
const excerptEnabled = `![...document.querySelectorAll('button')].find((b) => b.textContent.includes('Excerpt to MindMap')).disabled`;

const titleStemIs = (stem) =>
  `document.querySelector('[data-testid="unified-toolbar"] [data-testid="reader-toolbar-title"]')?.dataset.documentStem === ${JSON.stringify(stem)}`;

async function selectBilingualView(page, view) {
  await page.evaluate(`document.querySelector('[data-testid="epub-translation-toggle"]')?.click()`);
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="bilingual-view-${view}"]'))`,
    `bilingual menu option ${view}`,
  );
  await page.evaluate(`document.querySelector('[data-testid="bilingual-view-${view}"]')?.click()`);
  await page.waitFor(
    `!document.querySelector('[data-testid="epub-bilingual-menu"]')`,
    `bilingual menu closed after selecting ${view}`,
  );
}

/**
 * Captures current document stem, chapter subtitle, and body element IDs for
 * actionable failure diagnostics when a frame element is missing or times out.
 */
async function frameDiagnostics(page, targetId, prop = null) {
  return page.evaluate(`(() => {
    const title = document.querySelector('[data-testid="unified-toolbar"] [data-testid="reader-toolbar-title"]')?.dataset.documentStem ?? null;
    const subtitle = document.querySelector('[data-testid="unified-toolbar"] [data-testid="reader-toolbar-subtitle"]')?.textContent ?? null;
    const doc = ${frameDocument};
    const el = doc?.getElementById(${JSON.stringify(targetId)}) ?? null;
    const sampleIds = doc?.body
      ? [...doc.body.querySelectorAll('[id]')].slice(0, 12).map((n) => n.id)
      : [];
    const styleValue =
      el && el.nodeType === 1 && ${JSON.stringify(prop)} !== null
        ? getComputedStyle(el)[${JSON.stringify(prop)}]
        : null;
    return {
      targetId: ${JSON.stringify(targetId)},
      documentStem: title,
      chapterSubtitle: subtitle,
      hasFrameDoc: Boolean(doc),
      elementFound: Boolean(el && el.nodeType === 1),
      styleValue,
      sampleIds,
    };
  })()`);
}

/**
 * Waits until `id` exists in the active EPUB iframe and its computed `prop`
 * satisfies `predicateExpr` (e.g. `=== 'none'`). Missing elements keep waiting
 * (never treated as passing) and timeouts log target ID + current chapter state.
 */
async function waitForElementStyle(
  page,
  id,
  prop,
  predicateExpr,
  description,
  extraCondition = 'true',
) {
  const expr = `(() => {
    const el = ${frameDocument}?.getElementById(${JSON.stringify(id)});
    if (!el || el.nodeType !== 1) return false;
    return (getComputedStyle(el)[${JSON.stringify(prop)}] ${predicateExpr}) && (${extraCondition});
  })()`;
  try {
    await page.waitFor(expr, `${description} (id=${id})`);
  } catch (err) {
    const diag = await frameDiagnostics(page, id, prop);
    throw new Error(
      `${err instanceof Error ? err.message : String(err)} | diagnostics=${JSON.stringify(diag)}`,
    );
  }
}

/**
 * Reads a computed style property from `id` in the active EPUB iframe, failing
 * with target ID and current chapter diagnostics if the element is missing.
 */
async function requireElementStyle(page, id, prop, context) {
  const result = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const el = doc?.getElementById(${JSON.stringify(id)}) ?? null;
    if (!el || el.nodeType !== 1) {
      const title = document.querySelector('[data-testid="unified-toolbar"] [data-testid="reader-toolbar-title"]')?.dataset.documentStem ?? null;
      const subtitle = document.querySelector('[data-testid="unified-toolbar"] [data-testid="reader-toolbar-subtitle"]')?.textContent ?? null;
      const sampleIds = doc?.body
        ? [...doc.body.querySelectorAll('[id]')].slice(0, 12).map((n) => n.id)
        : [];
      return {
        ok: false,
        diagnostics: { targetId: ${JSON.stringify(id)}, documentStem: title, chapterSubtitle: subtitle, hasFrameDoc: Boolean(doc), sampleIds },
      };
    }
    return { ok: true, value: getComputedStyle(el)[${JSON.stringify(prop)}] };
  })()`);
  assert(
    result.ok,
    `${context}: missing element "${id}" in EPUB frame: ${JSON.stringify(result.diagnostics)}`,
  );
  return result.value;
}

function textPointsOf(text) {
  return `(() => {
    const view = ${frame};
    const book = view?.contentDocument;
    if (!book) return null;
    const walker = book.createTreeWalker(book.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = node.data.indexOf(${JSON.stringify(text)});
      if (index === -1) continue;
      const range = book.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + ${JSON.stringify(text)}.length);
      const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
      if (rects.length === 0) continue;
      const outer = view.getBoundingClientRect();
      const first = rects[0];
      const last = rects[rects.length - 1];
      return {
        start: { x: outer.left + first.left + 0.5, y: outer.top + first.top + first.height / 2 },
        end: { x: outer.left + last.right - 0.5, y: outer.top + last.top + last.height / 2 },
      };
    }
    return null;
  })()`;
}

async function createExcerpt(page, text) {
  await page.waitForReaderLayout();
  const points = await page.waitFor(textPointsOf(text), `visible text "${text}"`);
  await page.drag(points.start, points.end);
  await page.waitFor(excerptEnabled, `selecting "${text}" to enable excerpting`);
  await page.clickButton('Excerpt to MindMap');
  await page.waitFor(
    `document.querySelector(${JSON.stringify(`[aria-label^="Jump to source of ${text} ("]`)})`,
    `MindMap card for "${text}"`,
  );
  await page.evaluate(`${frameDocument}?.getSelection()?.removeAllRanges()`);
}

async function openBilingual(page) {
  const hasTab = await page.evaluate(
    `!!document.querySelector('[aria-label="Open documents"] [data-document-stem="sample-bilingual"]')`,
  );
  if (hasTab) {
    await page.evaluate(
      `document.querySelector('[aria-label="Open documents"] [data-document-stem="sample-bilingual"] [role="tab"]')?.click()`,
    );
    await page.waitFor(`${visibleHost} && ${titleStemIs('sample-bilingual')}`, 'bilingual tab');
    return;
  }
  await page.openUntil(
    `${visibleHost} && ${titleStemIs('sample-bilingual')}`,
    'the bilingual EPUB fixture',
  );
}

export async function epubBilingualFlow(page) {
  // ---- 1. Monolingual zero-regression check ---------------------------------
  await page.openUntil(`${visibleHost} && ${titleStemIs('sample')}`, 'monolingual sample.epub');
  await page.waitFor(
    `${frameDocument}?.querySelector('h1')?.textContent === 'Chapter One'`,
    'monolingual Chapter One to render',
  );
  const monoCheck = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const h1 = doc.querySelector('h1');
    const p = doc.querySelector('p');
    return {
      togglePresent: Boolean(document.querySelector('[data-testid="epub-translation-toggle"]')),
      bilingualAttrs: doc.querySelectorAll('[data-synapse-bilingual], [data-synapse-bilingual-pair], [data-synapse-bilingual-revealed]').length,
      bilingualStyles: doc.querySelectorAll('style[data-synapse-bilingual]').length,
      h1Color: getComputedStyle(h1).color,
      pOpacity: getComputedStyle(p).opacity,
    };
  })()`);
  assert(!monoCheck.togglePresent, 'monolingual EPUB must not render translation toggle');
  assert(
    monoCheck.bilingualAttrs === 0,
    `monolingual EPUB must have zero bilingual attrs: ${JSON.stringify(monoCheck)}`,
  );
  assert(monoCheck.bilingualStyles === 0, 'monolingual EPUB must have zero bilingual style tags');
  assert(
    monoCheck.h1Color === 'rgb(32, 64, 128)',
    `monolingual h1 color drifted: ${monoCheck.h1Color}`,
  );
  assert(
    monoCheck.pOpacity === '1',
    `monolingual paragraph opacity drifted: ${monoCheck.pOpacity}`,
  );

  // ---- 2. Open bilingual EPUB 3 fixture & verify DOM / visual behavior ------
  await openBilingual(page);
  await page.waitFor(
    `${frameDocument}?.getElementById('p1-zh')?.getAttribute('data-synapse-bilingual') === 'secondary'`,
    'bilingual Chapter One to render and mark secondary blocks',
  );

  // Switch to Scroll mode so all elements on Chapter One sit in one viewport
  // without spread column clipping during style and drag checks.
  await page.clickButton('Scroll');
  await page.waitFor(
    `document.querySelector('[data-testid="epub-viewer"][data-reading-mode="scroll"]')`,
    'scroll mode for bilingual checks',
  );
  await page.waitFor(
    `Boolean(${frameDocument}?.getElementById('p1-zh')) && Boolean(${frameDocument}?.getElementById('tbl-zh'))`,
    'bilingual Chapter One iframe to remount in Scroll mode',
  );
  await page.waitForReaderLayout();

  const initialVisual = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const toggle = document.querySelector('[data-testid="epub-translation-toggle"]');
    const prefsStyle = doc.querySelector('style[data-synapse-preferences="true"]');
    const biStyle = doc.querySelector('style[data-synapse-bilingual="true"]');
    const ch1En = doc.getElementById('ch1-en');
    const ch1Zh = doc.getElementById('ch1-zh');
    const p1En = doc.getElementById('p1-en');
    const p1Zh = doc.getElementById('p1-zh');
    const pInlineZh = doc.getElementById('p-inline-zh');
    const inlineForeignZh = doc.getElementById('inline-foreign-zh');
    const liSharedZh = doc.getElementById('li-shared-zh');
    const liSharedBr = doc.getElementById('li-shared-br');
    const ulZh = doc.getElementById('ul-zh');
    const tblZh = doc.getElementById('tbl-zh');
    const pre = doc.getElementById('code-sample');
    const ruby = doc.querySelector('ruby');
    const ref1 = doc.getElementById('ref1');
    return {
      toggleLabel: toggle?.getAttribute('aria-label'),
      biAfterPrefs: prefsStyle?.nextElementSibling === biStyle,
      p1EnPair: p1En?.getAttribute('data-synapse-bilingual-pair'),
      p1ZhRole: p1Zh?.getAttribute('data-synapse-bilingual'),
      p1ZhPair: p1Zh?.getAttribute('data-synapse-bilingual-pair'),
      pInlineZhRole: pInlineZh?.getAttribute('data-synapse-bilingual'),
      pInlineZhColor: pInlineZh ? getComputedStyle(pInlineZh).color : null,
      inlineForeignZhRole: inlineForeignZh?.getAttribute('data-synapse-bilingual'),
      inlineForeignZhColor: inlineForeignZh ? getComputedStyle(inlineForeignZh).color : null,
      liSharedZhRole: liSharedZh?.getAttribute('data-synapse-bilingual'),
      liSharedBrRole: liSharedBr?.getAttribute('data-synapse-bilingual'),
      ulZhRole: ulZh?.getAttribute('data-synapse-bilingual'),
      ulZhColor: ulZh ? getComputedStyle(ulZh).color : null,
      tblZhRole: tblZh?.getAttribute('data-synapse-bilingual'),
      tblZhColor: tblZh ? getComputedStyle(tblZh).color : null,
      preAttr: pre?.getAttribute('data-synapse-bilingual'),
      rubyAttr: ruby?.getAttribute('data-synapse-bilingual'),
      hasFootnoteRef: Boolean(ref1),
      lightColor: getComputedStyle(p1Zh).color,
      lightOpacity: getComputedStyle(p1Zh).opacity,
      p1EnMarginBottom: parseFloat(getComputedStyle(p1En).marginBottom),
      p1ZhMarginTop: parseFloat(getComputedStyle(p1Zh).marginTop),
      p1ZhMarginBottom: parseFloat(getComputedStyle(p1Zh).marginBottom),
      ch1EnMarginBottom: parseFloat(getComputedStyle(ch1En).marginBottom),
      ch1ZhMarginTop: parseFloat(getComputedStyle(ch1Zh).marginTop),
    };
  })()`);
  assert(
    initialVisual.toggleLabel === 'Bilingual view: Both',
    `expected initial bilingual view Both: ${JSON.stringify(initialVisual)}`,
  );
  assert(initialVisual.biAfterPrefs, 'bilingual <style> must follow preferences <style>');
  assert(
    initialVisual.p1EnPair === 'lead',
    `expected p1-en pair=lead: ${JSON.stringify(initialVisual)}`,
  );
  assert(
    initialVisual.p1ZhRole === 'secondary' && initialVisual.p1ZhPair === 'follow',
    'expected p1-zh secondary+follow',
  );
  // #281: translated paragraph with inline primary term, translated list/table, and
  // <br>-separated shared list item are marked and muted; inline foreign word in
  // original prose is never marked or muted.
  assert(
    initialVisual.pInlineZhRole === 'secondary' &&
      initialVisual.pInlineZhColor === 'rgb(107, 100, 92)',
    `expected p-inline-zh marked & muted: ${JSON.stringify(initialVisual)}`,
  );
  assert(
    initialVisual.ulZhRole === 'secondary' && initialVisual.ulZhColor === 'rgb(107, 100, 92)',
    `expected ul-zh marked & muted: ${JSON.stringify(initialVisual)}`,
  );
  assert(
    initialVisual.tblZhRole === 'secondary' && initialVisual.tblZhColor === 'rgb(107, 100, 92)',
    `expected tbl-zh marked & muted: ${JSON.stringify(initialVisual)}`,
  );
  assert(
    initialVisual.liSharedZhRole === 'secondary' && initialVisual.liSharedBrRole === 'secondary',
    `expected shared li <br> and translation span marked: ${JSON.stringify(initialVisual)}`,
  );
  assert(
    initialVisual.inlineForeignZhRole === null &&
      initialVisual.inlineForeignZhColor !== 'rgb(107, 100, 92)',
    `inline foreign word in original prose must stay unmarked/unmuted: ${JSON.stringify(initialVisual)}`,
  );
  assert(
    initialVisual.preAttr === null && initialVisual.rubyAttr === null,
    '<pre> and <ruby> must not be marked',
  );
  assert(initialVisual.hasFootnoteRef, 'footnote anchor must stay intact');
  // Light secondaryText (#6b645c) survives author stylesheet p.authored-zh (#222222).
  assert(
    initialVisual.lightColor === 'rgb(107, 100, 92)',
    `Light muted color mismatch: ${initialVisual.lightColor}`,
  );
  assert(initialVisual.lightOpacity === '1', 'translation must not use opacity');
  assert(
    initialVisual.p1EnMarginBottom < initialVisual.p1ZhMarginBottom &&
      initialVisual.p1ZhMarginTop === 0,
    `expected tight intra-pair vs wider inter-pair rhythm: ${JSON.stringify(initialVisual)}`,
  );
  assert(
    initialVisual.ch1ZhMarginTop === 0,
    `expected paired heading follow margin-top 0: ${initialVisual.ch1ZhMarginTop}`,
  );

  // Verify Light, Sepia, and Dark muted colors on page + AA contrast inside dark callout
  // and dark table header in all three themes (#283).
  const checkDarkBoxContrast = async (themeLabel) => {
    const contrast = await page.evaluate(`(() => {
      const doc = ${frameDocument};
      const parseRgb = (s) => {
        const m = /rgba?\\(\\s*([\\d.]+)\\s*,\\s*([\\d.]+)\\s*,\\s*([\\d.]+)/i.exec(s || '');
        return m ? [+m[1], +m[2], +m[3]] : null;
      };
      const relLum = ([r, g, b]) =>
        [r, g, b].map((v) => {
          const c = v / 255;
          return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
        }).reduce((acc, c, i) => acc + c * [0.2126, 0.7152, 0.0722][i], 0);
      const ratio = (fg, bg) => {
        const a = parseRgb(fg);
        const b = parseRgb(bg);
        if (!a || !b) return 0;
        const l1 = relLum(a);
        const l2 = relLum(b);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const callout = doc?.getElementById('dark-callout');
      const calloutZh = doc?.getElementById('dark-callout-zh');
      const thZh = doc?.getElementById('dark-th-zh');
      const calloutBg = callout ? getComputedStyle(callout).backgroundColor : '';
      const calloutZhColor = calloutZh ? getComputedStyle(calloutZh).color : '';
      const thBg = thZh ? getComputedStyle(thZh).backgroundColor : '';
      const thZhColor = thZh ? getComputedStyle(thZh).color : '';
      return {
        calloutBg,
        calloutZhColor,
        calloutRatio: ratio(calloutZhColor, calloutBg),
        thBg,
        thZhColor,
        thRatio: ratio(thZhColor, thBg),
      };
    })()`);
    assert(
      contrast.calloutRatio >= 4.5,
      `#283 ${themeLabel}: dark callout translation contrast must be >= 4.5:1: ${JSON.stringify(contrast)}`,
    );
    assert(
      contrast.thRatio >= 4.5,
      `#283 ${themeLabel}: dark table header translation contrast must be >= 4.5:1: ${JSON.stringify(contrast)}`,
    );
  };

  await checkDarkBoxContrast('Light');

  await page.clickButton('Reading appearance');
  await page.waitFor(
    `document.querySelector('[data-testid="appearance-popover"]')`,
    'appearance popover',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="appearance-popover"] [role="radio"][aria-label="Sepia"]')?.click()`,
  );
  await waitForElementStyle(
    page,
    'p1-zh',
    'color',
    "=== 'rgb(110, 87, 55)'",
    'Sepia muted translation color (#6e5737)',
  );
  await checkDarkBoxContrast('Sepia');
  await page.evaluate(
    `document.querySelector('[data-testid="appearance-popover"] [role="radio"][aria-label="Dark"]')?.click()`,
  );
  await waitForElementStyle(
    page,
    'p1-zh',
    'color',
    "=== 'rgb(161, 161, 170)'",
    'Dark muted translation color (#a1a1aa)',
  );
  await checkDarkBoxContrast('Dark');
  await page.evaluate(
    `document.querySelector('[data-testid="appearance-popover"] [role="radio"][aria-label="Light"]')?.click()`,
  );
  await waitForElementStyle(
    page,
    'p1-zh',
    'color',
    "=== 'rgb(107, 100, 92)'",
    'Light muted translation color restored',
  );
  await checkDarkBoxContrast('Light restored');
  await page.press('Escape');

  // ---- 3. Highlights, bookmarks, toggle off, native style revert & Find -----
  await page.clickButton('Show MindMap');
  await createExcerpt(page, 'luminous orbital beacon');
  await createExcerpt(page, '明亮的轨道信标');
  await page.evaluate(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="toggle-bookmark-button"]')?.click()`,
  );
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="toggle-bookmark-button"]')?.getAttribute('aria-pressed') === 'true'`,
    'Chapter One bookmark added',
  );

  // Search finds secondary text while translations are shown.
  await page.setInputValue('[data-testid="search-input"]', '明亮的轨道信标');
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="search-status"]')?.textContent === '1 of 1'`,
    'search match in visible translation',
  );

  // Switch to Original view via toolbar menu.
  await selectBilingualView(page, 'original');
  await waitForElementStyle(page, 'p1-zh', 'display', "=== 'none'", 'secondary blocks to hide');
  await page.waitFor(
    `Boolean(${frameDocument}?.getElementById('tbl-zh')) && Boolean(${frameDocument}?.getElementById('li-shared'))`,
    'Chapter One elements present after hiding translations',
  );

  // Original paragraph reverts 100% to native book margin (16px from style.css).
  const hiddenCheck = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const host = ${visibleHost};
    const requiredIds = ['p1-en', 'p1-zh', 'p-inline-zh', 'inline-foreign-zh', 'ul-zh', 'tbl-zh', 'li-shared', 'li-shared-zh', 'li-shared-br', 'li1-en'];
    const missing = requiredIds.filter((id) => doc?.getElementById(id)?.nodeType !== 1);
    if (missing.length > 0) {
      return {
        missing,
        chapterSubtitle: document.querySelector('[data-testid="unified-toolbar"] [data-testid="reader-toolbar-subtitle"]')?.textContent ?? null,
      };
    }
    const marks = [...host.querySelectorAll('g[data-annotation-id] rect')]
      .map((r) => r.getBoundingClientRect())
      .filter((r) => r.width > 0 && r.height > 0);
    return {
      missing: [],
      toggleLabel: document.querySelector('[data-testid="epub-translation-toggle"]')?.getAttribute('aria-label'),
      p1ZhDisplay: getComputedStyle(doc.getElementById('p1-zh')).display,
      pInlineZhDisplay: getComputedStyle(doc.getElementById('p-inline-zh')).display,
      inlineForeignZhDisplay: getComputedStyle(doc.getElementById('inline-foreign-zh')).display,
      ulZhDisplay: getComputedStyle(doc.getElementById('ul-zh')).display,
      tblZhDisplay: getComputedStyle(doc.getElementById('tbl-zh')).display,
      liSharedZhDisplay: getComputedStyle(doc.getElementById('li-shared-zh')).display,
      liSharedBrDisplay: getComputedStyle(doc.getElementById('li-shared-br')).display,
      liSharedHeight: doc.getElementById('li-shared').getBoundingClientRect().height,
      li1EnHeight: doc.getElementById('li1-en').getBoundingClientRect().height,
      p1EnMarginBottom: getComputedStyle(doc.getElementById('p1-en')).marginBottom,
      visibleHighlightRects: marks.length,
    };
  })()`);
  assert(
    hiddenCheck.missing.length === 0,
    `missing expected Chapter One elements after hiding translations: ${JSON.stringify(hiddenCheck)}`,
  );
  assert(
    hiddenCheck.toggleLabel === 'Bilingual view: Original',
    `expected toggle label Original when hidden: ${JSON.stringify(hiddenCheck)}`,
  );
  assert(hiddenCheck.p1ZhDisplay === 'none', 'secondary block must be display:none');
  assert(
    hiddenCheck.pInlineZhDisplay === 'none' &&
      hiddenCheck.ulZhDisplay === 'none' &&
      hiddenCheck.tblZhDisplay === 'none' &&
      hiddenCheck.liSharedZhDisplay === 'none' &&
      hiddenCheck.liSharedBrDisplay === 'none',
    `#281 secondary shapes must hide when translations are off: ${JSON.stringify(hiddenCheck)}`,
  );
  assert(
    hiddenCheck.inlineForeignZhDisplay !== 'none',
    'inline foreign word in original prose must stay visible when translations are off',
  );
  assert(
    Math.abs(hiddenCheck.liSharedHeight - hiddenCheck.li1EnHeight) < 4,
    `shared list item must leave no blank line after hiding translation: ${JSON.stringify(hiddenCheck)}`,
  );
  assert(
    hiddenCheck.p1EnMarginBottom === '16px',
    `native original paragraph margin must revert to 16px, got ${hiddenCheck.p1EnMarginBottom}`,
  );
  assert(
    hiddenCheck.visibleHighlightRects > 0,
    'primary highlight must remain visible after hiding translation',
  );

  // Active search re-ran and reports hidden translation match count + Show translation action (#285).
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="search-status"]')?.textContent === 'No matches · 1 in hidden translation'`,
    'hidden translation match count reported in Find',
  );
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="unified-toolbar"] [data-testid="search-show-translation"]'))`,
    'Show translation action in Find bar',
  );

  // Clicking Show translation in Find switches back to Both and resolves the match (#285).
  await page.evaluate(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="search-show-translation"]')?.click()`,
  );
  await page.waitFor(
    `document.querySelector('[data-testid="epub-translation-toggle"]')?.getAttribute('aria-label') === 'Bilingual view: Both'`,
    'Show translation from Find re-enabled Both view',
  );
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="search-status"]')?.textContent === '1 of 1'`,
    'Find immediately found translation match after Show translation',
  );
  await page.setInputValue('[data-testid="search-input"]', '');

  // Switch back to Original view for footnote card and hidden-anchor jump checks (#284).
  await selectBilingualView(page, 'original');
  await waitForElementStyle(page, 'p1-zh', 'display', "=== 'none'", 'secondary blocks re-hidden');
  // Wait for the relayout triggered by toggling translations to settle so its scroll
  // event cannot race and dismiss the footnote peek card opened below.
  await page.waitForReaderLayout();

  // Footnote card omits hidden translation in bilingual note, but keeps translator-only note (#284).
  await page.evaluate(`${frameDocument}?.getElementById('ref1')?.click()`);
  await page.waitFor(
    `document.querySelector('[data-testid="link-peek"] [data-testid="link-peek-text"]')?.textContent?.includes('Footnote explanation for bilingual testing.')`,
    'bilingual footnote peek card original text',
  );
  const biPeekText = await page.evaluate(
    `document.querySelector('[data-testid="link-peek"] [data-testid="link-peek-text"]')?.textContent ?? ''`,
  );
  assert(
    biPeekText.includes('Footnote explanation for bilingual testing.') &&
      !biPeekText.includes('用于双语测试的脚注译文'),
    `#284 bilingual footnote card must omit hidden translation: ${JSON.stringify(biPeekText)}`,
  );
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="link-peek"]')`,
    'bilingual footnote peek dismissed',
  );

  await page.evaluate(`${frameDocument}?.getElementById('ref-trans')?.click()`);
  await page.waitFor(
    `document.querySelector('[data-testid="link-peek"] [data-testid="link-peek-text"]')?.textContent?.includes('译者注：仅在译文中出现的说明。')`,
    'translator-only footnote peek card text',
  );
  const transPeekText = await page.evaluate(
    `document.querySelector('[data-testid="link-peek"] [data-testid="link-peek-text"]')?.textContent ?? ''`,
  );
  assert(
    transPeekText.includes('译者注：仅在译文中出现的说明。'),
    `#284 translator-only footnote card must still appear when translations are hidden: ${JSON.stringify(transPeekText)}`,
  );
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="link-peek"]')`,
    'translator-only footnote peek dismissed',
  );

  // ---- 4. Hidden-anchor jump reveal & one-click "Show translation" ----------
  await page.showSidebarTab('Table of Contents');
  await page.clickTreeItem('Chapter Two: Harbor Notes');
  await page.waitFor(
    `Boolean(${frameDocument}?.getElementById('ch2-en'))`,
    'Chapter Two to render',
  );
  await page.hideSidebar();

  // Jump from MindMap to the hidden secondary translation excerpt on Chapter One.
  await page.evaluate(
    `document.querySelector('[aria-label^="Jump to source of 明亮的轨道信标 ("]')?.click()`,
  );
  await page.waitFor(
    `${frameDocument}?.getElementById('p1-zh')?.getAttribute('data-synapse-bilingual-revealed') === 'true'`,
    'hidden secondary translation block to be temporarily revealed on jump',
  );
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="hidden-translation-revealed-notice"]'))`,
    'temporary reveal notice to appear',
  );
  const revealedCheck = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const p1 = doc?.getElementById('p1-zh');
    const p2 = doc?.getElementById('p2-zh');
    return {
      missing: [
        ...(p1?.nodeType !== 1 ? ['p1-zh'] : []),
        ...(p2?.nodeType !== 1 ? ['p2-zh'] : []),
      ],
      chapterSubtitle: document.querySelector('[data-testid="unified-toolbar"] [data-testid="reader-toolbar-subtitle"]')?.textContent ?? null,
      p1ZhDisplay: p1?.nodeType === 1 ? getComputedStyle(p1).display : null,
      p2ZhDisplay: p2?.nodeType === 1 ? getComputedStyle(p2).display : null,
    };
  })()`);
  assert(
    revealedCheck.missing.length === 0,
    `missing Chapter One elements during reveal check: ${JSON.stringify(revealedCheck)}`,
  );
  assert(revealedCheck.p1ZhDisplay !== 'none', 'jumped secondary block must be visible');
  assert(revealedCheck.p2ZhDisplay === 'none', 'other secondary blocks must stay hidden');

  // Navigating away clears the temporary reveal and dismisses the notice.
  await page.showSidebarTab('Table of Contents');
  await page.clickTreeItem('Chapter Two: Harbor Notes');
  await page.waitFor(
    `Boolean(${frameDocument}?.getElementById('ch2-en')) && !document.querySelector('[data-testid="hidden-translation-revealed-notice"]')`,
    'temporary reveal notice to clear when navigating away',
  );
  await page.hideSidebar();

  // Jump again and click "Show translation" in the notice to turn global toggle back on.
  await page.evaluate(
    `document.querySelector('[aria-label^="Jump to source of 明亮的轨道信标 ("]')?.click()`,
  );
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="hidden-translation-revealed-notice"]'))`,
    'reveal notice to reappear on second jump',
  );
  await page.evaluate(
    `[...document.querySelectorAll('[data-testid="hidden-translation-revealed-notice"] button')].find((b) => b.textContent?.trim() === 'Show translation')?.click()`,
  );
  await waitForElementStyle(
    page,
    'p2-zh',
    'display',
    "!== 'none'",
    'Show translation action to restore all translations and close notice',
    `!document.querySelector('[data-testid="hidden-translation-revealed-notice"]')`,
  );

  // ---- 5. Hiding translation from a secondary anchor skips hidden notes -----
  // Switch to paginated Single page mode, jump directly onto a mid-chapter
  // secondary paragraph that has hidden editor notes between it and its original
  // paragraph (plus a hidden inline prefix inside the original), then toggle
  // translations off and verify the visible original paragraph stays in viewport.
  await page.clickButton('Hide MindMap');
  await page.clickButton('Single page');
  await page.waitFor(
    `document.querySelector('[data-testid="epub-viewer"][data-reading-mode="paged"]')`,
    'Single page mode for safe relayout anchor check',
  );
  await page.waitForReaderLayout();

  await page.setInputValue('[data-testid="search-input"]', '中段译文锚点');
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="search-status"]')?.textContent === '1 of 1'`,
    'Find jump to mid-chapter secondary anchor',
  );
  await page.waitFor(
    `Boolean(${frameDocument}?.getElementById('c2-anchor-zh'))`,
    'Chapter Two rendered at mid-chapter secondary anchor',
  );
  await page.setInputValue('[data-testid="search-input"]', '');
  await page.waitForReaderLayout();

  const isElementInViewport = (id) => `(() => {
    const host = ${visibleHost};
    const container = host?.querySelector('.epub-container');
    const iframe = host?.querySelector('iframe');
    const doc = iframe?.contentDocument;
    const el = doc?.getElementById(${JSON.stringify(id)});
    if (!container || !iframe || !el) return false;
    const cRect = container.getBoundingClientRect();
    const iRect = iframe.getBoundingClientRect();
    const rects = [...el.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
    return rects.some((r) => {
      const left = iRect.left + r.left;
      const right = iRect.left + r.right;
      const top = iRect.top + r.top;
      const bottom = iRect.top + r.bottom;
      return (
        right > cRect.left + 2 &&
        left < cRect.right - 2 &&
        bottom > cRect.top + 2 &&
        top < cRect.bottom - 2
      );
    });
  })()`;

  await page.waitFor(
    isElementInViewport('c2-anchor-zh'),
    'mid-chapter secondary anchor to be visible in viewport before hiding',
  );
  const beforeHideScrollLeft = await page.evaluate(
    `${visibleHost}?.querySelector('.epub-container')?.scrollLeft ?? 0`,
  );
  assert(
    beforeHideScrollLeft > 0,
    `expected mid-chapter secondary anchor past page 1, got scrollLeft=${beforeHideScrollLeft}`,
  );

  // Switch to Original view while anchored on the secondary paragraph.
  await selectBilingualView(page, 'original');
  await waitForElementStyle(
    page,
    'c2-anchor-zh',
    'display',
    "=== 'none'",
    'mid-chapter secondary anchor hidden after switching to Original',
  );
  await page.waitForReaderLayout();
  await page.waitFor(
    isElementInViewport('c2-anchor-en'),
    'corresponding visible original paragraph to remain in viewport after hiding translation',
  );
  const afterHideScrollLeft = await page.evaluate(
    `${visibleHost}?.querySelector('.epub-container')?.scrollLeft ?? 0`,
  );
  assert(
    afterHideScrollLeft > 0,
    `expected original anchor to stay past page 1 (not reset to top), got scrollLeft=${afterHideScrollLeft}`,
  );

  // ---- 6. Global toggle persists across closing and reopening the book ------
  await page.evaluate(
    `document.querySelector('[aria-label="Open documents"] [data-document-stem="sample-bilingual"] button[aria-label^="Close"]')?.click()`,
  );
  await page.waitFor(`!(${titleStemIs('sample-bilingual')})`, 'bilingual tab to close');
  await page.clickButton('Recent documents');
  await page.waitFor(
    `!!document.querySelector('[data-testid="recent-documents-menu"] [data-testid="recent-document-item"][data-document-stem="sample-bilingual"]')`,
    'bilingual book in Recent documents',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="recent-documents-menu"] [data-testid="recent-document-item"][data-document-stem="sample-bilingual"]')?.click()`,
  );
  await page.waitFor(
    `${visibleHost} && ${titleStemIs('sample-bilingual')}`,
    'bilingual book reopened',
  );
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="epub-translation-toggle"]')) && Boolean(${frameDocument}?.querySelector('[data-synapse-bilingual="secondary"]'))`,
    'bilingual chapter and translation toggle rendered on reopen',
  );
  const persistedState = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const sec = doc.querySelector('[data-synapse-bilingual="secondary"]');
    return {
      toggleLabel: document.querySelector('[data-testid="epub-translation-toggle"]')?.getAttribute('aria-label'),
      secondaryDisplay: sec ? getComputedStyle(sec).display : null,
    };
  })()`);
  assert(
    persistedState.toggleLabel === 'Bilingual view: Original' &&
      persistedState.secondaryDisplay === 'none',
    `expected epubBilingualView=original to persist across reopen: ${JSON.stringify(persistedState)}`,
  );

  // ---- 7. #280 & #278: #fragment link reveal, non-skipping turns, Go to %, End & reopen ----
  // Navigate to Chapter 1 in Single page mode (translations are still hidden).
  await page.showSidebarTab('Table of Contents');
  await page.clickTreeItem('Chapter One: Dual Reading');
  await page.waitFor(
    `Boolean(${frameDocument}?.getElementById('link-to-zh'))`,
    'Chapter One with #fragment link to hidden translation',
  );
  await page.hideSidebar();
  await page.waitForReaderLayout();

  // Click the #fragment link pointing to #c2-anchor-zh in Chapter 2 (#280).
  // Short targets show LinkPeek first; clicking its Go action follows the #fragment jump.
  await page.evaluate(`${frameDocument}?.getElementById('link-to-zh')?.click()`);
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="link-peek-go"]'))`,
    'LinkPeek popover for #fragment link',
  );
  await page.evaluate(`document.querySelector('[data-testid="link-peek-go"]')?.click()`);
  await page.waitFor(
    `${frameDocument}?.getElementById('c2-anchor-zh')?.getAttribute('data-synapse-bilingual-revealed') === 'true'`,
    '#fragment link to reveal hidden translation in Chapter 2',
  );
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="hidden-translation-revealed-notice"]'))`,
    'reveal notice after #fragment link jump',
  );
  await page.waitForReaderLayout();
  await page.waitFor(
    isElementInViewport('c2-anchor-zh'),
    'revealed #fragment translation target to land inside viewport (not page 1)',
  );

  // #278: Turning forward after temporary reveal must NOT skip an original paragraph.
  const visibleOriginalParagraphIndices = () => `(() => {
    const host = ${visibleHost};
    const container = host?.querySelector('.epub-container');
    const iframe = host?.querySelector('iframe');
    const doc = iframe?.contentDocument;
    if (!container || !iframe || !doc) return [];
    const cRect = container.getBoundingClientRect();
    const iRect = iframe.getBoundingClientRect();
    const originals = [...doc.querySelectorAll('p')].filter((p) => {
      if (p.getAttribute('data-synapse-bilingual') === 'secondary') return false;
      const st = getComputedStyle(p);
      return st.display !== 'none' && st.visibility !== 'hidden';
    });
    const visible = [];
    for (let idx = 0; idx < originals.length; idx += 1) {
      const rects = [...originals[idx].getClientRects()].filter((r) => r.width > 0 && r.height > 0);
      const inView = rects.some((r) => {
        const left = iRect.left + r.left;
        const right = iRect.left + r.right;
        const top = iRect.top + r.top;
        const bottom = iRect.top + r.bottom;
        return (
          right > cRect.left + 2 &&
          left < cRect.right - 2 &&
          bottom > cRect.top + 2 &&
          top < cRect.bottom - 2
        );
      });
      if (inView) visible.push(idx);
    }
    return visible;
  })()`;

  const beforeTurnIndices = await page.evaluate(visibleOriginalParagraphIndices());
  const beforeTurnScroll = await page.evaluate(
    `${visibleHost}?.querySelector('.epub-container')?.scrollLeft ?? 0`,
  );
  assert(
    beforeTurnIndices.length > 0,
    `expected visible original paragraphs before turn: ${JSON.stringify(beforeTurnIndices)}`,
  );
  const lastOriginalBeforeTurn = beforeTurnIndices[beforeTurnIndices.length - 1];

  await page.press('ArrowRight');
  await page.waitFor(
    `(${visibleHost}?.querySelector('.epub-container')?.scrollLeft ?? 0) > ${beforeTurnScroll}`,
    'forward page turn after temporary reveal',
  );
  await page.waitFor(
    `!document.querySelector('[data-testid="hidden-translation-revealed-notice"]')`,
    'temporary reveal notice to dismiss on page turn',
  );
  await page.waitForReaderLayout();
  const afterTurnIndices = await page.evaluate(visibleOriginalParagraphIndices());
  assert(
    afterTurnIndices.length > 0,
    `expected visible original paragraphs after turn: ${JSON.stringify(afterTurnIndices)}`,
  );
  const firstOriginalAfterTurn = afterTurnIndices[0];
  assert(
    firstOriginalAfterTurn <= lastOriginalBeforeTurn + 1,
    `#278 skipped an original paragraph on page turn after temporary reveal: before=${JSON.stringify(beforeTurnIndices)} after=${JSON.stringify(afterTurnIndices)}`,
  );
  const otherVisibleTranslations = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    return [...doc.querySelectorAll('[data-synapse-bilingual="secondary"]')]
      .filter((el) => el.id !== 'c2-anchor-zh' && getComputedStyle(el).display !== 'none')
      .map((el) => el.id);
  })()`);
  assert(
    otherVisibleTranslations.length === 0,
    `no other translations may appear after page turn: ${JSON.stringify(otherVisibleTranslations)}`,
  );

  // Turning backward returns without skipping paragraphs either.
  const midTurnScroll = await page.evaluate(
    `${visibleHost}?.querySelector('.epub-container')?.scrollLeft ?? 0`,
  );
  await page.press('ArrowLeft');
  await page.waitFor(
    `(${visibleHost}?.querySelector('.epub-container')?.scrollLeft ?? 0) < ${midTurnScroll}`,
    'backward page turn after temporary reveal',
  );
  await page.waitForReaderLayout();
  const afterBackIndices = await page.evaluate(visibleOriginalParagraphIndices());
  assert(
    afterBackIndices[afterBackIndices.length - 1] >= firstOriginalAfterTurn - 1,
    `#278 skipped an original paragraph on backward page turn: back=${JSON.stringify(afterBackIndices)} next=${JSON.stringify(afterTurnIndices)}`,
  );

  // #280: End of Chapter and Go to % never reveal a hidden translation or show the notice.
  const noRevealedTranslations = `(() => {
    const doc = ${frameDocument};
    const revealed = doc ? doc.querySelectorAll('[data-synapse-bilingual-revealed="true"]').length : -1;
    const notice = Boolean(document.querySelector('[data-testid="hidden-translation-revealed-notice"]'));
    return { revealed, notice };
  })()`;

  await page.press('End');
  await page.waitForReaderLayout();
  const endState = await page.evaluate(noRevealedTranslations);
  assert(
    endState.revealed === 0 && !endState.notice,
    `#280 End of Chapter must never reveal hidden translations: ${JSON.stringify(endState)}`,
  );

  // Go to 45% and 75% via ⌥⌘G.
  const ALT = 1;
  const META = 4;
  const goToBox = `document.querySelector('[data-testid="unified-toolbar"] [data-testid="go-to-input"]')`;
  for (const pct of ['45%', '75%']) {
    await page.press('g', 'KeyG', ALT | META);
    await page.waitFor(`document.activeElement === ${goToBox}`, `focus Go To for ${pct}`);
    await page.typeText(pct);
    for (const type of ['keyDown', 'keyUp']) {
      await page.cdp.send('Input.dispatchKeyEvent', {
        type,
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        ...(type === 'keyDown' ? { text: '\r' } : {}),
      });
    }
    await page.waitForReaderLayout();
    const goToState = await page.evaluate(noRevealedTranslations);
    assert(
      goToState.revealed === 0 && !goToState.notice,
      `#280 Go to ${pct} must never reveal hidden translations: ${JSON.stringify(goToState)}`,
    );
  }

  // Reopening a book whose saved cursor was on a secondary translation never reveals it (#280).
  await page.clickButton('Show MindMap');
  await page.evaluate(
    `document.querySelector('[aria-label^="Jump to source of 明亮的轨道信标 ("]')?.click()`,
  );
  await page.waitFor(
    `${frameDocument}?.getElementById('p1-zh')?.getAttribute('data-synapse-bilingual-revealed') === 'true'`,
    're-reveal p1-zh before closing to test reopen',
  );
  // Allow debounced cursor flush to persist before closing.
  await new Promise((done) => setTimeout(done, 500));
  await page.evaluate(
    `document.querySelector('[aria-label="Open documents"] [data-document-stem="sample-bilingual"] button[aria-label^="Close"]')?.click()`,
  );
  await page.waitFor(
    `!(${titleStemIs('sample-bilingual')})`,
    'bilingual tab to close before reopen',
  );
  await page.clickButton('Recent documents');
  await page.waitFor(
    `!!document.querySelector('[data-testid="recent-documents-menu"] [data-testid="recent-document-item"][data-document-stem="sample-bilingual"]')`,
    'bilingual book in Recent documents for #280 reopen',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="recent-documents-menu"] [data-testid="recent-document-item"][data-document-stem="sample-bilingual"]')?.click()`,
  );
  await page.waitFor(
    `${visibleHost} && ${titleStemIs('sample-bilingual')}`,
    'bilingual book reopened for #280',
  );
  await page.waitForReaderLayout();
  const reopenState = await page.evaluate(noRevealedTranslations);
  assert(
    reopenState.revealed === 0 && !reopenState.notice,
    `#280 reopening with translations hidden must never show a stray translation or notice: ${JSON.stringify(reopenState)}`,
  );

  // ---- 8. #279: Anthology fixture keeps unpaired foreign chapters readable & unmuted ----
  await page.openUntil(
    `${visibleHost} && ${titleStemIs('sample-anthology')}`,
    'the anthology EPUB fixture',
  );
  await page.waitFor(
    `${frameDocument}?.getElementById('anth-p1-fr')?.getAttribute('data-synapse-bilingual') === 'secondary'`,
    'anthology paired Chapter One rendered',
  );
  // Chapter 1 (paired) hides French translations while global Hide Translation is active.
  const anthCh1Hidden = await requireElementStyle(
    page,
    'anth-p1-fr',
    'display',
    'anthology Chapter One paired translation hidden check',
  );
  assert(
    anthCh1Hidden === 'none',
    `anthology paired chapter must still hide translations: ${anthCh1Hidden}`,
  );

  // Switch to Chapter 2 (unpaired French letters): must stay fully visible and unmarked.
  await page.showSidebarTab('Table of Contents');
  await page.clickTreeItem('Part II: Lettres Portugaises');
  await page.waitFor(
    `Boolean(${frameDocument}?.getElementById('anth-fr-1'))`,
    'anthology unpaired French chapter rendered',
  );
  await page.hideSidebar();
  await page.waitForReaderLayout();

  const anthCh2HiddenCheck = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const ids = ['anth-fr-1', 'anth-fr-2', 'anth-fr-3'];
    const els = ids.map((id) => doc?.getElementById(id) ?? null);
    const missing = ids.filter((_, idx) => els[idx]?.nodeType !== 1);
    return {
      missing,
      markedCount: doc?.body ? doc.body.querySelectorAll('[data-synapse-bilingual]').length : -1,
      displays: missing.length === 0 ? els.map((el) => getComputedStyle(el).display) : [],
    };
  })()`);
  assert(
    anthCh2HiddenCheck.missing.length === 0 &&
      anthCh2HiddenCheck.markedCount === 0 &&
      anthCh2HiddenCheck.displays.every((d) => d !== 'none'),
    `#279 unpaired French chapter must stay unmarked and readable with translations hidden: ${JSON.stringify(anthCh2HiddenCheck)}`,
  );

  // Excerpt from unpaired French chapter jumps back WITHOUT any temporary reveal notice.
  await createExcerpt(page, 'manqué de prévoyance');
  await page.showSidebarTab('Table of Contents');
  await page.clickTreeItem('Part I: Paired Letters');
  await page.waitFor(
    `Boolean(${frameDocument}?.getElementById('anth-p1-en'))`,
    'returned to anthology Chapter One',
  );
  await page.hideSidebar();
  await page.evaluate(
    `document.querySelector('[aria-label^="Jump to source of manqué de prévoyance ("]')?.click()`,
  );
  await page.waitFor(
    `Boolean(${frameDocument}?.getElementById('anth-fr-1'))`,
    'jumped back to unpaired French chapter',
  );
  await page.waitForReaderLayout();
  const anthJumpNotice = await page.evaluate(
    `Boolean(document.querySelector('[data-testid="hidden-translation-revealed-notice"]'))`,
  );
  assert(
    !anthJumpNotice,
    '#279 jumping to an excerpt in an unpaired foreign chapter must not show temporary reveal notice',
  );

  // Switching back to Both leaves unpaired French chapter unmuted.
  await selectBilingualView(page, 'both');
  await page.waitFor(
    `document.querySelector('[data-testid="epub-translation-toggle"]')?.getAttribute('aria-label') === 'Bilingual view: Both'`,
    'Both view restored in anthology',
  );
  await page.waitFor(
    `Boolean(${frameDocument}?.getElementById('anth-fr-1'))`,
    'anthology Chapter Two iframe ready after toggling translations on',
  );
  await page.waitForReaderLayout();
  const anthUnmutedColor = await requireElementStyle(
    page,
    'anth-fr-1',
    'color',
    'anthology Chapter Two unmuted check',
  );
  assert(
    anthUnmutedColor !== 'rgb(107, 100, 92)',
    `#279 unpaired French chapter must not be muted when translations are shown: ${anthUnmutedColor}`,
  );

  // ---- 9. Regression: reopening a saved cursor inside a shared <li> inline translation ----
  // Anchor on `#c2-shared-zh` in the middle of Chapter 2 while translations are shown in
  // Scroll mode so the persisted cursor sits directly inside the inline `<span lang="zh-Hans">`,
  // close the book, disable translations globally on the anthology tab (and switch back to
  // Single page), then reopen `sample-bilingual`: `#c2-shared-li` original text must stay in
  // the viewport, must NOT jump to the last page, and `#c2-shared-zh` must stay hidden.
  await openBilingual(page);
  await page.clickButton('Hide MindMap');
  await page.clickButton('Scroll');
  await page.waitFor(
    `document.querySelector('[data-testid="epub-viewer"][data-reading-mode="scroll"]')`,
    'Scroll mode for saving inline-translation cursor',
  );
  await page.showSidebarTab('Table of Contents');
  await page.clickTreeItem('Chapter Two: Harbor Notes');
  await page.waitFor(
    `Boolean(${frameDocument}?.getElementById('c2-shared-zh'))`,
    'Chapter Two with mid-chapter shared list item',
  );
  await page.hideSidebar();
  await page.waitForReaderLayout();
  // Scroll `#c2-shared-zh` to the very top of the scroll container so the saved CFI
  // lands inside the inline secondary `<span>` rather than an earlier block.
  await page.evaluate(`(() => {
    const host = ${visibleHost};
    const scroller = host?.querySelector('.epub-container');
    const iframe = host?.querySelector('iframe');
    const target = iframe?.contentDocument?.getElementById('c2-shared-zh');
    if (!scroller || !iframe || !target) return;
    const sRect = scroller.getBoundingClientRect();
    const iRect = iframe.getBoundingClientRect();
    const tRect = target.getBoundingClientRect();
    scroller.scrollTop += Math.round(iRect.top + tRect.top - sRect.top + 2);
  })()`);
  // Wait past the debounced cursor save (CURSOR_DEBOUNCE_MS) before closing.
  await new Promise((done) => setTimeout(done, 600));
  await page.evaluate(
    `document.querySelector('[aria-label="Open documents"] [data-document-stem="sample-bilingual"] button[aria-label^="Close"]')?.click()`,
  );
  await page.waitFor(
    `!(${titleStemIs('sample-bilingual')})`,
    'bilingual tab closed with inline-translation cursor saved',
  );

  // Switch back to Single page and hide translations globally via the anthology tab.
  await page.waitFor(
    `${visibleHost} && ${titleStemIs('sample-anthology')}`,
    'anthology tab active after closing bilingual book',
  );
  await page.clickButton('Single page');
  await page.waitFor(
    `document.querySelector('[data-testid="epub-viewer"][data-reading-mode="paged"]')`,
    'Single page mode restored before reopening bilingual book',
  );
  await selectBilingualView(page, 'original');
  await page.waitFor(
    `document.querySelector('[data-testid="epub-translation-toggle"]')?.getAttribute('aria-label') === 'Bilingual view: Original'`,
    'global view set to Original before reopening bilingual book',
  );

  // Reopen `sample-bilingual` from Recent documents.
  await page.clickButton('Recent documents');
  await page.waitFor(
    `!!document.querySelector('[data-testid="recent-documents-menu"] [data-testid="recent-document-item"][data-document-stem="sample-bilingual"]')`,
    'bilingual book in Recent documents for shared-li reopen regression',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="recent-documents-menu"] [data-testid="recent-document-item"][data-document-stem="sample-bilingual"]')?.click()`,
  );
  await page.waitFor(
    `${visibleHost} && ${titleStemIs('sample-bilingual')}`,
    'bilingual book reopened for shared-li regression',
  );
  await page.waitFor(
    `Boolean(${frameDocument}?.getElementById('c2-shared-li'))`,
    'Chapter Two rendered on reopen from inline shared-li cursor',
  );
  await page.waitForReaderLayout();
  await page.waitFor(
    isElementInViewport('c2-shared-li'),
    'same shared list item original text must remain in viewport on reopen',
  );
  const sharedLiReopenCheck = await page.evaluate(`(() => {
    const host = ${visibleHost};
    const scroller = host?.querySelector('.epub-container');
    const doc = ${frameDocument};
    const sharedZh = doc?.getElementById('c2-shared-zh');
    const maxScrollLeft = scroller ? scroller.scrollWidth - scroller.clientWidth : 0;
    return {
      scrollLeft: scroller?.scrollLeft ?? 0,
      maxScrollLeft,
      sharedZhDisplay: sharedZh?.nodeType === 1 ? getComputedStyle(sharedZh).display : null,
      sharedZhRevealed: sharedZh?.getAttribute('data-synapse-bilingual-revealed') ?? null,
      noticePresent: Boolean(document.querySelector('[data-testid="hidden-translation-revealed-notice"]')),
    };
  })()`);
  assert(
    sharedLiReopenCheck.scrollLeft < sharedLiReopenCheck.maxScrollLeft - 2,
    `reopening from shared <li> inline translation must not jump to the last page: ${JSON.stringify(sharedLiReopenCheck)}`,
  );
  assert(
    sharedLiReopenCheck.sharedZhDisplay === 'none' &&
      sharedLiReopenCheck.sharedZhRevealed === null &&
      !sharedLiReopenCheck.noticePresent,
    `reopening from shared <li> inline translation must keep translation hidden with no notice: ${JSON.stringify(sharedLiReopenCheck)}`,
  );

  // ---- 10. Swap Original and Translation persists per book (#277) -----------
  await page.showSidebarTab('Table of Contents');
  await page.clickTreeItem('Chapter One: Dual Reading');
  await page.waitFor(
    `Boolean(${frameDocument}?.getElementById('p1-en'))`,
    'Chapter One rendered for Swap Original and Translation check',
  );
  await page.hideSidebar();
  await page.evaluate(`document.querySelector('[data-testid="epub-translation-swap"]')?.click()`);
  await page.waitFor(
    `document.querySelector('[data-testid="epub-translation-swap"]')?.getAttribute('aria-pressed') === 'true'`,
    'Swap Original and Translation toggled on',
  );
  await waitForElementStyle(
    page,
    'p1-en',
    'display',
    "=== 'none'",
    'English original hides once swapped to translation',
  );
  await waitForElementStyle(
    page,
    'p1-zh',
    'display',
    "!== 'none'",
    'Chinese translation stays visible once swapped to original',
  );

  // Close and reopen sample-bilingual: swap choice persists.
  await page.evaluate(
    `document.querySelector('[aria-label="Open documents"] [data-document-stem="sample-bilingual"] button[aria-label^="Close"]')?.click()`,
  );
  await page.waitFor(`!(${titleStemIs('sample-bilingual')})`, 'bilingual tab closed after swap');
  await page.clickButton('Recent documents');
  await page.waitFor(
    `!!document.querySelector('[data-testid="recent-documents-menu"] [data-testid="recent-document-item"][data-document-stem="sample-bilingual"]')`,
    'bilingual book in Recent documents after swap',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="recent-documents-menu"] [data-testid="recent-document-item"][data-document-stem="sample-bilingual"]')?.click()`,
  );
  await page.waitFor(
    `${visibleHost} && ${titleStemIs('sample-bilingual')}`,
    'bilingual book reopened with swapped setting',
  );
  await page.waitFor(
    `document.querySelector('[data-testid="epub-translation-swap"]')?.getAttribute('aria-pressed') === 'true'`,
    'swap choice persisted across reopen',
  );
  await waitForElementStyle(
    page,
    'p1-en',
    'display',
    "=== 'none'",
    'English remains hidden after reopening swapped book',
  );
  // Restore unswapped state cleanly.
  await page.evaluate(`document.querySelector('[data-testid="epub-translation-swap"]')?.click()`);
  await page.waitFor(
    `document.querySelector('[data-testid="epub-translation-swap"]')?.getAttribute('aria-pressed') === 'false'`,
    'swap toggled back off',
  );

  // ---- 11. #286: Translation-only view & hidden-original jump reveal --------
  await page.clickButton('Scroll');
  await page.waitFor(
    `document.querySelector('[data-testid="epub-viewer"][data-reading-mode="scroll"]')`,
    'Scroll mode for Translation view and single-paragraph peek checks',
  );
  await page.waitFor(
    `Boolean(${frameDocument}?.getElementById('p1-en')) && Boolean(${frameDocument}?.getElementById('li-shared'))`,
    'Chapter One ready for Translation view',
  );

  // Create an excerpt directly inside the bare-text primary segment of `<li id="li-shared">`
  // before switching to Translation view so we verify CFI jump-back afterwards (#286).
  await page.clickButton('Show MindMap');
  await createExcerpt(page, 'Shared item original.');
  await page.clickButton('Hide MindMap');

  await selectBilingualView(page, 'translation');
  await waitForElementStyle(
    page,
    'p1-en',
    'display',
    "=== 'none'",
    'paired original hidden in Translation view',
  );
  await waitForElementStyle(
    page,
    'p1-zh',
    'display',
    "!== 'none'",
    'translation stays visible in Translation view',
  );

  const transViewCheck = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const p1En = doc.getElementById('p1-en');
    const p1Zh = doc.getElementById('p1-zh');
    const pre = doc.getElementById('code-sample');
    const liShared = doc.getElementById('li-shared');
    const liSharedBr = doc.getElementById('li-shared-br');
    const liSharedZh = doc.getElementById('li-shared-zh');
    const li1Zh = doc.getElementById('li1-zh');
    return {
      toggleLabel: document.querySelector('[data-testid="epub-translation-toggle"]')?.getAttribute('aria-label'),
      p1EnDisplay: getComputedStyle(p1En).display,
      p1ZhDisplay: getComputedStyle(p1Zh).display,
      p1ZhColor: getComputedStyle(p1Zh).color,
      preDisplay: pre ? getComputedStyle(pre).display : null,
      liSharedFontSize: liShared ? getComputedStyle(liShared).fontSize : null,
      liSharedVisibility: liShared ? getComputedStyle(liShared).visibility : null,
      liSharedBrDisplay: liSharedBr ? getComputedStyle(liSharedBr).display : null,
      liSharedZhFontSize: liSharedZh ? getComputedStyle(liSharedZh).fontSize : null,
      liSharedZhVisibility: liSharedZh ? getComputedStyle(liSharedZh).visibility : null,
      liSharedHeight: liShared ? liShared.getBoundingClientRect().height : 0,
      li1ZhHeight: li1Zh ? li1Zh.getBoundingClientRect().height : 0,
    };
  })()`);
  assert(
    transViewCheck.toggleLabel === 'Bilingual view: Translation',
    `expected Translation view label: ${JSON.stringify(transViewCheck)}`,
  );
  assert(
    transViewCheck.p1EnDisplay === 'none' && transViewCheck.p1ZhDisplay !== 'none',
    `expected paired original hidden and translation visible: ${JSON.stringify(transViewCheck)}`,
  );
  assert(
    transViewCheck.p1ZhColor !== 'rgb(107, 100, 92)',
    `#286 translation must use normal text color (not muted secondaryText): ${JSON.stringify(transViewCheck)}`,
  );
  assert(
    transViewCheck.preDisplay !== 'none',
    `#286 untranslated code block must stay visible in Translation view: ${JSON.stringify(transViewCheck)}`,
  );
  // Shared `<li id="li-shared">Shared item original.<br/><span lang="zh">...</span></li>`:
  // bare original text and <br> are hidden while the Chinese span stays visible at normal size.
  assert(
    transViewCheck.liSharedFontSize === '0px' &&
      transViewCheck.liSharedVisibility === 'hidden' &&
      transViewCheck.liSharedBrDisplay === 'none' &&
      transViewCheck.liSharedZhVisibility === 'visible' &&
      parseFloat(transViewCheck.liSharedZhFontSize) >= 12 &&
      Math.abs(transViewCheck.liSharedHeight - transViewCheck.li1ZhHeight) < 6,
    `#286 shared <li> bare original must be hidden cleanly in Translation view: ${JSON.stringify(transViewCheck)}`,
  );

  // Jump from MindMap to the excerpt in hidden original text (`luminous orbital beacon`) -> reveals temporarily.
  await page.clickButton('Show MindMap');
  await page.evaluate(
    `document.querySelector('[aria-label^="Jump to source of luminous orbital beacon ("]')?.click()`,
  );
  await page.waitFor(
    `${frameDocument}?.getElementById('p1-en')?.getAttribute('data-synapse-bilingual-revealed') === 'true'`,
    '#286 hidden original block temporarily revealed on MindMap jump',
  );
  await page.waitFor(
    `document.querySelector('[data-testid="hidden-translation-revealed-notice"]')?.textContent?.includes('Original text was temporarily shown')`,
    '#286 hidden original reveal notice text',
  );

  // Jump from MindMap to the excerpt in bare original text of `<li id="li-shared">` -> reveals shared block + <br>.
  await page.evaluate(
    `document.querySelector('[aria-label^="Jump to source of Shared item original. ("]')?.click()`,
  );
  await page.waitFor(
    `${frameDocument}?.getElementById('li-shared')?.getAttribute('data-synapse-bilingual-revealed') === 'true' && ${frameDocument}?.getElementById('li-shared-br')?.getAttribute('data-synapse-bilingual-revealed') === 'true'`,
    '#286 bare-text shared <li> excerpt jump reveals shared block and <br>',
  );
  const revealedSharedLi = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const li = doc.getElementById('li-shared');
    return {
      visibility: getComputedStyle(li).visibility,
      fontSize: getComputedStyle(li).fontSize,
    };
  })()`);
  assert(
    revealedSharedLi.visibility === 'visible' && parseFloat(revealedSharedLi.fontSize) >= 12,
    `#286 revealed shared <li> must restore original text legibility: ${JSON.stringify(revealedSharedLi)}`,
  );
  await page.clickButton('Hide MindMap');

  // ---- 12. #282: Single-paragraph translation peek card without reflow ------
  await selectBilingualView(page, 'original');
  await waitForElementStyle(
    page,
    'p1-zh',
    'display',
    "=== 'none'",
    'translations hidden for single-paragraph peek check',
  );
  await page.waitForReaderLayout();

  // Trigger keyboard command Shift+Alt+Cmd+T (macOS) / Shift+Alt+Ctrl+T.
  const isMac = await page.evaluate(`navigator.platform.toLowerCase().includes('mac')`);
  await page.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'T',
    code: 'KeyT',
    shiftKey: true,
    altKey: true,
    metaKey: ${isMac},
    ctrlKey: ${!isMac},
    bubbles: true,
    cancelable: true,
  }))`);
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="translation-peek"]'))`,
    '#282 translation peek card opened via keyboard',
  );
  const peekCheck = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const card = document.querySelector('[data-testid="translation-peek"]');
    const text = document.querySelector('[data-testid="translation-peek-text"]')?.textContent ?? '';
    return {
      role: card?.getAttribute('role'),
      text,
      p1ZhDisplay: getComputedStyle(doc.getElementById('p1-zh')).display,
      p2ZhDisplay: getComputedStyle(doc.getElementById('p2-zh')).display,
      p1ZhRevealed: doc.getElementById('p1-zh').getAttribute('data-synapse-bilingual-revealed'),
    };
  })()`);
  assert(
    peekCheck.role === 'dialog' && peekCheck.text.length > 0,
    `#282 peek card must be a dialog with plain text: ${JSON.stringify(peekCheck)}`,
  );
  assert(
    peekCheck.p1ZhDisplay === 'none' &&
      peekCheck.p2ZhDisplay === 'none' &&
      peekCheck.p1ZhRevealed === null,
    `#282 peek card must not unhide or reflow translations in the page: ${JSON.stringify(peekCheck)}`,
  );

  // Esc closes the card cleanly.
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="translation-peek"]')`,
    '#282 translation peek card dismissed on Esc',
  );

  // Open again via keyboard and click "Show in page" to reveal ONLY that paragraph's translation.
  await page.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'T',
    code: 'KeyT',
    shiftKey: true,
    altKey: true,
    metaKey: ${isMac},
    ctrlKey: ${!isMac},
    bubbles: true,
    cancelable: true,
  }))`);
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="translation-peek-show-in-page"]'))`,
    '#282 Show in page button inside peek card',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="translation-peek-show-in-page"]')?.click()`,
  );
  await page.waitFor(
    `!document.querySelector('[data-testid="translation-peek"]')`,
    '#282 peek card closed after Show in page',
  );
  const showInPageCheck = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const revealed = [...doc.querySelectorAll('[data-synapse-bilingual-revealed="true"]')].map((el) => el.id);
    return {
      revealed,
      toggleLabel: document.querySelector('[data-testid="epub-translation-toggle"]')?.getAttribute('aria-label'),
    };
  })()`);
  assert(
    showInPageCheck.revealed.length === 1 &&
      showInPageCheck.toggleLabel === 'Bilingual view: Original',
    `#282 Show in page must reveal only one paragraph while keeping Original view: ${JSON.stringify(showInPageCheck)}`,
  );

  // Restore Both view cleanly at the end of the suite.
  await selectBilingualView(page, 'both');
}
