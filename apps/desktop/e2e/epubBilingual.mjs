import { assert } from './harness.mjs';

const visibleHost = `[...document.querySelectorAll('[data-testid="epub-host"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;
const frame = `${visibleHost}?.querySelector('iframe')`;
const frameDocument = `${frame}?.contentDocument`;
const excerptEnabled = `![...document.querySelectorAll('button')].find((b) => b.textContent.includes('Excerpt to MindMap')).disabled`;

const titleStemIs = (stem) =>
  `document.querySelector('[data-testid="unified-toolbar"] [data-testid="reader-toolbar-title"]')?.dataset.documentStem === ${JSON.stringify(stem)}`;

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
      togglePressed: toggle?.getAttribute('aria-pressed'),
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
    initialVisual.togglePressed === 'true',
    `expected toggle pressed=true: ${JSON.stringify(initialVisual)}`,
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

  // Verify Sepia and Dark muted colors (AA contrast, intact under authorColors).
  await page.clickButton('Reading appearance');
  await page.waitFor(
    `document.querySelector('[data-testid="appearance-popover"]')`,
    'appearance popover',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="appearance-popover"] [role="radio"][aria-label="Sepia"]')?.click()`,
  );
  await page.waitFor(
    `getComputedStyle(${frameDocument}.getElementById('p1-zh')).color === 'rgb(110, 87, 55)'`,
    'Sepia muted translation color (#6e5737)',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="appearance-popover"] [role="radio"][aria-label="Dark"]')?.click()`,
  );
  await page.waitFor(
    `getComputedStyle(${frameDocument}.getElementById('p1-zh')).color === 'rgb(161, 161, 170)'`,
    'Dark muted translation color (#a1a1aa)',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="appearance-popover"] [role="radio"][aria-label="Light"]')?.click()`,
  );
  await page.waitFor(
    `getComputedStyle(${frameDocument}.getElementById('p1-zh')).color === 'rgb(107, 100, 92)'`,
    'Light muted translation color restored',
  );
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

  // Toggle translations OFF via toolbar button.
  await page.evaluate(`document.querySelector('[data-testid="epub-translation-toggle"]')?.click()`);
  await page.waitFor(
    `getComputedStyle(${frameDocument}.getElementById('p1-zh')).display === 'none'`,
    'secondary blocks to hide',
  );

  // Original paragraph reverts 100% to native book margin (16px from style.css).
  const hiddenCheck = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const host = ${visibleHost};
    const marks = [...host.querySelectorAll('g[data-annotation-id] rect')]
      .map((r) => r.getBoundingClientRect())
      .filter((r) => r.width > 0 && r.height > 0);
    return {
      togglePressed: document.querySelector('[data-testid="epub-translation-toggle"]')?.getAttribute('aria-pressed'),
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
  assert(hiddenCheck.togglePressed === 'false', 'toggle must show unpressed when hidden');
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

  // Active search re-ran and must report 0 matches for hidden secondary text.
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="search-status"]')?.textContent === 'No matches'`,
    'hidden translation text excluded from Find',
  );
  await page.setInputValue('[data-testid="search-input"]', '');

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
    return {
      p1ZhDisplay: getComputedStyle(doc.getElementById('p1-zh')).display,
      p2ZhDisplay: getComputedStyle(doc.getElementById('p2-zh')).display,
    };
  })()`);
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
  await page.waitFor(
    `getComputedStyle(${frameDocument}.getElementById('p2-zh')).display !== 'none' && !document.querySelector('[data-testid="hidden-translation-revealed-notice"]')`,
    'Show translation action to restore all translations and close notice',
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

  // Toggle translations OFF while anchored on the secondary paragraph.
  await page.evaluate(`document.querySelector('[data-testid="epub-translation-toggle"]')?.click()`);
  await page.waitFor(
    `getComputedStyle(${frameDocument}.getElementById('c2-anchor-zh')).display === 'none'`,
    'mid-chapter secondary anchor hidden after toggle off',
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
      togglePressed: document.querySelector('[data-testid="epub-translation-toggle"]')?.getAttribute('aria-pressed'),
      secondaryDisplay: sec ? getComputedStyle(sec).display : null,
    };
  })()`);
  assert(
    persistedState.togglePressed === 'false' && persistedState.secondaryDisplay === 'none',
    `expected showEpubTranslation=false to persist across reopen: ${JSON.stringify(persistedState)}`,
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
  const anthCh1Hidden = await page.evaluate(
    `getComputedStyle(${frameDocument}.getElementById('anth-p1-fr')).display`,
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
    const p1 = doc.getElementById('anth-fr-1');
    const p2 = doc.getElementById('anth-fr-2');
    const p3 = doc.getElementById('anth-fr-3');
    return {
      markedCount: doc.body.querySelectorAll('[data-synapse-bilingual]').length,
      displays: [p1, p2, p3].map((el) => getComputedStyle(el).display),
    };
  })()`);
  assert(
    anthCh2HiddenCheck.markedCount === 0 && anthCh2HiddenCheck.displays.every((d) => d !== 'none'),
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

  // Turning translations ON leaves unpaired French chapter unmuted.
  await page.evaluate(`document.querySelector('[data-testid="epub-translation-toggle"]')?.click()`);
  await page.waitFor(
    `document.querySelector('[data-testid="epub-translation-toggle"]')?.getAttribute('aria-pressed') === 'true'`,
    'translations turned back on in anthology',
  );
  const anthUnmutedColor = await page.evaluate(
    `getComputedStyle(${frameDocument}.getElementById('anth-fr-1')).color`,
  );
  assert(
    anthUnmutedColor !== 'rgb(107, 100, 92)',
    `#279 unpaired French chapter must not be muted when translations are shown: ${anthUnmutedColor}`,
  );
}
