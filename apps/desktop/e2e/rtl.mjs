import { assert } from './harness.mjs';

const visibleViewer = `[...document.querySelectorAll('[data-testid="epub-viewer"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;
const visibleHost = `${visibleViewer}?.querySelector('[data-testid="epub-host"]')`;
const scroller = `${visibleHost}?.querySelector('.epub-container')`;
const visibleTxtViewer = `[...document.querySelectorAll('[data-testid="txt-viewer"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;

const titleIs = (stem) =>
  `document.querySelector('[data-testid="unified-toolbar"] [data-testid="reader-toolbar-title"]')?.dataset.documentStem === ${JSON.stringify(stem)}`;

const epubStateExpr = `(() => {
  const viewer = ${visibleViewer};
  const host = ${visibleHost};
  const container = ${scroller};
  const iframe = host?.querySelector('iframe');
  const h1 = iframe?.contentDocument?.querySelector('h1')?.textContent?.trim() ?? null;
  const footer = viewer?.querySelector('[data-testid="reader-footer"]')?.textContent?.trim() ?? '';
  const pagesMatch = footer.match(/(\\d+)\\s+pages?\\s+left|Last page in chapter/);
  const pagesLeft = pagesMatch ? (pagesMatch[1] ? Number(pagesMatch[1]) : 0) : null;
  return {
    direction: viewer?.dataset.pageDirection ?? null,
    mode: viewer?.dataset.readingMode ?? null,
    columns: Number(viewer?.dataset.columns ?? 0),
    scrollLeft: container?.scrollLeft ?? 0,
    scrollTop: container?.scrollTop ?? 0,
    scrollWidth: container?.scrollWidth ?? 0,
    clientWidth: container?.clientWidth ?? 0,
    scrollHeight: container?.scrollHeight ?? 0,
    clientHeight: container?.clientHeight ?? 0,
    views: host?.querySelectorAll('iframe').length ?? 0,
    h1,
    footer,
    pagesLeft,
  };
})()`;

const waitForTurnToSettle = async (page) => {
  await page.evaluate('delete window.__rtlSettle');
  await page.waitFor(
    `(() => {
      const viewer = ${visibleViewer};
      const container = ${scroller};
      const left = container?.scrollLeft ?? 0;
      const top = container?.scrollTop ?? 0;
      const views = ${visibleHost}?.querySelectorAll('iframe').length ?? 0;
      const curlHidden = viewer?.querySelector('[data-testid="epub-curl-host"]')?.style.visibility !== 'visible';
      const pane = viewer?.querySelector('[data-testid="epub-slide-pane"]');
      const paneUntransformed = !pane || getComputedStyle(pane).transform === 'none';
      const now = performance.now();
      const state = (window.__rtlSettle ??= { left, top, views, since: now });
      if (state.left !== left || state.top !== top || state.views !== views || !curlHidden || !paneUntransformed) {
        state.left = left;
        state.top = top;
        state.views = views;
        state.since = now;
        return false;
      }
      return views === 1 && now - state.since > 200;
    })()`,
    'RTL EPUB turn to settle',
  );
};

// Dispatch continuous swipe wheel streams inside one task (like `paging.mjs` and
// `wheelPaging.mjs`): multi-step CDP `Input.dispatchMouseEvent` round trips can
// outlast `SCRUB_IDLE_MS` (90 ms) on loaded runners and split the gesture into
// sub-threshold (< 50 px) scrubs that each spring back. Returns event delivery,
// synchronous stage state, and next-frame stage state for clear diagnostics.
const dispatchEpubHorizontalSwipe = (page, deltas) =>
  page.evaluate(`(async () => {
    const viewer = ${visibleViewer};
    const host = ${visibleHost};
    const container = ${scroller};
    const doc = host?.querySelector('iframe')?.contentDocument;
    const target = doc?.body ?? host;
    const WheelCtor = doc?.defaultView?.WheelEvent ?? WheelEvent;
    const beforeScrollLeft = container?.scrollLeft ?? 0;
    let preventedCount = 0;
    for (const deltaX of ${JSON.stringify(deltas)}) {
      const event = new WheelCtor('wheel', { deltaX, deltaY: 0, bubbles: true, cancelable: true });
      target?.dispatchEvent(event);
      if (event.defaultPrevented) preventedCount += 1;
    }
    const readStage = () => {
      const curlHost = viewer?.querySelector('[data-testid="epub-curl-host"]');
      return {
        scrollLeft: container?.scrollLeft ?? 0,
        curlVisibility: curlHost?.style.visibility ?? null,
        curlTransform: curlHost?.style.transform ?? null,
      };
    };
    const sync = readStage();
    const nextFrame = await new Promise((resolve) =>
      requestAnimationFrame(() => resolve(readStage())),
    );
    return {
      reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
      dispatchedCount: ${deltas.length},
      preventedCount,
      beforeScrollLeft,
      sync,
      nextFrame,
    };
  })()`);

const pageAreaBox = (page) =>
  page.evaluate(`(() => {
    const area = ${visibleViewer}?.querySelector('[data-testid="epub-page-area"]');
    const r = area?.getBoundingClientRect();
    return r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } : null;
  })()`);

export async function rtlFlow(page) {
  // Windows and macOS CI runners may enable OS "Reduce motion", which intentionally
  // bypasses `epub-curl-host` slide staging. Match `paging.mjs` and `wheelPaging.mjs`
  // by opting into animated transitions explicitly.
  await page.emulateMedia([{ name: 'prefers-reduced-motion', value: 'no-preference' }]);

  // ---- 1. Horizontal RTL Arabic EPUB (Two Pages + Single Page + controls + bookmarks) ----
  await page.openUntil(`${visibleViewer} && ${titleIs('sample-rtl')}`, 'the RTL Arabic EPUB');
  await page.waitFor(
    `${visibleHost}?.querySelector('iframe')?.contentDocument?.querySelector('h1')`,
    'RTL chapter 1 to render',
  );
  await waitForTurnToSettle(page);

  const initial = await page.evaluate(epubStateExpr);
  assert(initial.direction === 'rtl', `expected rtl page direction: ${JSON.stringify(initial)}`);
  assert(initial.mode === 'spread', `expected Two Pages default mode: ${JSON.stringify(initial)}`);
  assert(initial.h1 === 'الفصل الأول', `expected chapter 1 heading: ${JSON.stringify(initial)}`);
  assert(initial.scrollLeft === 0, `expected initial scrollLeft 0: ${JSON.stringify(initial)}`);
  assert(
    initial.scrollWidth > initial.clientWidth,
    `expected multi-page chapter: ${JSON.stringify(initial)}`,
  );
  assert(
    initial.pagesLeft !== null && initial.pagesLeft > 0,
    `expected pages left > 0: ${JSON.stringify(initial)}`,
  );

  // Verify chevron buttons are mirrored: Next Page is on the left, Previous Page on the right.
  const chevrons = await page.evaluate(`(() => {
    const viewer = ${visibleViewer};
    const nextBtn = viewer?.querySelector('[data-testid="page-turn-next"]')?.getBoundingClientRect();
    const prevBtn = viewer?.querySelector('[data-testid="page-turn-previous"]')?.getBoundingClientRect();
    const scrubber = viewer?.querySelector('[data-testid="progress-scrubber"]');
    return {
      nextLeft: nextBtn?.left ?? null,
      prevLeft: prevBtn?.left ?? null,
      scrubberDir: scrubber?.dataset.direction ?? null,
    };
  })()`);
  assert(
    chevrons.nextLeft !== null &&
      chevrons.prevLeft !== null &&
      chevrons.nextLeft < chevrons.prevLeft,
    `expected Next Page chevron on the left of Previous Page in RTL: ${JSON.stringify(chevrons)}`,
  );
  assert(
    chevrons.scrubberDir === 'rtl',
    `expected RTL scrubber direction: ${JSON.stringify(chevrons)}`,
  );

  // Focus the reader host and turn forward with ArrowLeft (mirrored for RTL).
  await page.evaluate(`${visibleHost}?.focus()`);
  await page.press('ArrowLeft');
  await waitForTurnToSettle(page);
  const afterArrowLeft = await page.evaluate(epubStateExpr);
  assert(
    afterArrowLeft.scrollLeft < 0,
    `ArrowLeft must advance forward (negative scrollLeft) in RTL: ${JSON.stringify(afterArrowLeft)}`,
  );
  assert(
    afterArrowLeft.pagesLeft !== null && afterArrowLeft.pagesLeft < initial.pagesLeft,
    `pages left must decrease after ArrowLeft: ${JSON.stringify({ initial, afterArrowLeft })}`,
  );

  // Space also advances forward.
  await page.press(' ', 'Space');
  await waitForTurnToSettle(page);
  const afterSpace = await page.evaluate(epubStateExpr);
  assert(
    afterSpace.scrollLeft < afterArrowLeft.scrollLeft,
    `Space must advance forward further in RTL: ${JSON.stringify({ afterArrowLeft, afterSpace })}`,
  );

  // Bookmark this non-first spread, then verify navigating back via Bookmarks lands here.
  const bookmarkedScrollLeft = afterSpace.scrollLeft;
  await page.evaluate(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="toggle-bookmark-button"]')?.click()`,
  );
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="toggle-bookmark-button"]')?.getAttribute('aria-pressed') === 'true'`,
    'bookmark to activate on RTL page',
  );

  // ArrowRight goes backward in RTL.
  await page.press('ArrowRight');
  await waitForTurnToSettle(page);
  const afterArrowRight = await page.evaluate(epubStateExpr);
  assert(
    Math.abs(afterArrowRight.scrollLeft - afterArrowLeft.scrollLeft) <= 2,
    `ArrowRight must go back one spread in RTL: ${JSON.stringify({ afterArrowLeft, afterArrowRight })}`,
  );

  // Click zones are mirrored: left edge goes forward, right edge goes backward.
  const area = await pageAreaBox(page);
  assert(area !== null, 'expected visible epub-page-area');
  await page.click({ x: area.left + 12, y: area.top + area.height / 2 });
  await waitForTurnToSettle(page);
  const afterLeftClick = await page.evaluate(epubStateExpr);
  assert(
    Math.abs(afterLeftClick.scrollLeft - afterSpace.scrollLeft) <= 2,
    `clicking left edge must go forward in RTL: ${JSON.stringify({ afterSpace, afterLeftClick })}`,
  );

  await page.click({ x: area.right - 12, y: area.top + area.height / 2 });
  await waitForTurnToSettle(page);
  const afterRightClick = await page.evaluate(epubStateExpr);
  assert(
    Math.abs(afterRightClick.scrollLeft - afterArrowLeft.scrollLeft) <= 2,
    `clicking right edge must go back in RTL: ${JSON.stringify({ afterArrowLeft, afterRightClick })}`,
  );

  // Mirrored continuous horizontal swipe: fingers right (deltaX < 0) scrubs rightward and
  // advances forward, fingers left (deltaX > 0) scrubs leftward and goes back.
  const translateXOf = (transform) => {
    const match =
      typeof transform === 'string' ? transform.match(/translateX\((-?[\d.]+)px\)/) : null;
    return match ? Number(match[1]) : null;
  };
  const scrubForward = await dispatchEpubHorizontalSwipe(page, [-45, -45, -45, -45, -45, -45]);
  assert(
    scrubForward.preventedCount === scrubForward.dispatchedCount,
    `expected reader to handle every RTL forward swipe wheel event: ${JSON.stringify(scrubForward)}`,
  );
  const nextForwardX = translateXOf(scrubForward.nextFrame.curlTransform);
  assert(
    scrubForward.sync.curlVisibility === 'visible' &&
      scrubForward.sync.curlTransform === 'translateX(270px)' &&
      ((scrubForward.nextFrame.curlVisibility === 'visible' &&
        nextForwardX !== null &&
        nextForwardX >= 270) ||
        scrubForward.nextFrame.scrollLeft < scrubForward.beforeScrollLeft),
    `expected RTL forward scrub to stage outgoing spread rightward: ${JSON.stringify(scrubForward)}`,
  );
  await waitForTurnToSettle(page);
  const afterSwipeForward = await page.evaluate(epubStateExpr);
  assert(
    afterSwipeForward.scrollLeft < afterRightClick.scrollLeft,
    `swiping right (deltaX < 0) must advance forward in RTL: ${JSON.stringify({ afterRightClick, afterSwipeForward })}`,
  );
  assert(
    afterSwipeForward.pagesLeft !== null &&
      afterRightClick.pagesLeft !== null &&
      afterSwipeForward.pagesLeft < afterRightClick.pagesLeft,
    `pages left must decrease after RTL forward swipe: ${JSON.stringify({ afterRightClick, afterSwipeForward })}`,
  );

  const scrubBack = await dispatchEpubHorizontalSwipe(page, [45, 45, 45, 45, 45, 45]);
  assert(
    scrubBack.preventedCount === scrubBack.dispatchedCount,
    `expected reader to handle every RTL backward swipe wheel event: ${JSON.stringify(scrubBack)}`,
  );
  const nextBackX = translateXOf(scrubBack.nextFrame.curlTransform);
  assert(
    scrubBack.sync.curlVisibility === 'visible' &&
      scrubBack.sync.curlTransform === 'translateX(-270px)' &&
      ((scrubBack.nextFrame.curlVisibility === 'visible' &&
        nextBackX !== null &&
        nextBackX <= -270) ||
        scrubBack.nextFrame.scrollLeft > scrubBack.beforeScrollLeft),
    `expected RTL backward scrub to stage outgoing spread leftward: ${JSON.stringify(scrubBack)}`,
  );
  await waitForTurnToSettle(page);
  const afterSwipeBack = await page.evaluate(epubStateExpr);
  assert(
    Math.abs(afterSwipeBack.scrollLeft - afterRightClick.scrollLeft) <= 2,
    `swiping left (deltaX > 0) must go back in RTL: ${JSON.stringify({ afterSwipeForward, afterSwipeBack })}`,
  );

  // Also verify single-shot Chromium CDP horizontal mouseWheel input through real hit-testing.
  const center = { x: (area.left + area.right) / 2, y: (area.top + area.bottom) / 2 };
  await page.swipe(center, -120, { steps: 1 });
  await waitForTurnToSettle(page);
  const afterWheelForward = await page.evaluate(epubStateExpr);
  assert(
    afterWheelForward.scrollLeft < afterSwipeBack.scrollLeft,
    `discrete horizontal wheel right (deltaX < 0) must advance forward in RTL: ${JSON.stringify({ afterSwipeBack, afterWheelForward })}`,
  );

  await page.swipe(center, 120, { steps: 1 });
  await waitForTurnToSettle(page);
  const afterWheelBack = await page.evaluate(epubStateExpr);
  assert(
    Math.abs(afterWheelBack.scrollLeft - afterSwipeBack.scrollLeft) <= 2,
    `discrete horizontal wheel left (deltaX > 0) must go back in RTL: ${JSON.stringify({ afterWheelForward, afterWheelBack })}`,
  );

  // Step forward with ArrowLeft all the way across the chapter boundary into Chapter 2.
  let steps = 0;
  let state = afterSwipeBack;
  while (state.h1 === 'الفصل الأول' && steps < 20) {
    const prevLeft = state.scrollLeft;
    await page.press('ArrowLeft');
    await waitForTurnToSettle(page);
    state = await page.evaluate(epubStateExpr);
    assert(
      state.h1 === 'الفصل الثاني' || state.scrollLeft < prevLeft,
      `stuck during RTL chapter 1 walk at step ${steps}: ${JSON.stringify({ prevLeft, state })}`,
    );
    steps += 1;
  }
  assert(
    state.h1 === 'الفصل الثاني',
    `failed to cross into chapter 2 in RTL Two Pages: ${JSON.stringify(state)}`,
  );
  assert(
    state.scrollLeft === 0,
    `expected chapter 2 to start at scrollLeft 0: ${JSON.stringify(state)}`,
  );

  // Step backward from Chapter 2 Page 1 -> lands at the end of Chapter 1.
  await page.press('ArrowRight');
  await waitForTurnToSettle(page);
  const backInCh1 = await page.evaluate(epubStateExpr);
  assert(
    backInCh1.h1 === 'الفصل الأول' && backInCh1.scrollLeft < 0,
    `expected ArrowRight from chapter 2 start to land at end of chapter 1: ${JSON.stringify(backInCh1)}`,
  );

  // Return to the saved bookmark via the Bookmarks sidebar and confirm position matches.
  await page.showSidebarTab('Bookmarks');
  await page.waitFor(
    `${visibleViewer}?.querySelector('[data-testid="bookmark-jump-button"]')`,
    'saved RTL bookmark row',
  );
  await page.evaluate(
    `${visibleViewer}?.querySelector('[data-testid="bookmark-jump-button"]')?.click()`,
  );
  await waitForTurnToSettle(page);
  const afterBookmarkJump = await page.evaluate(epubStateExpr);
  assert(
    afterBookmarkJump.h1 === 'الفصل الأول' && afterBookmarkJump.scrollLeft < 0,
    `bookmark jump in RTL must restore non-first spread (was ${bookmarkedScrollLeft}): ${JSON.stringify(afterBookmarkJump)}`,
  );
  await page.hideSidebar();
  await page.waitForReaderLayout();

  // Verify the RTL progress scrubber jumps forward when clicking near its left edge
  // (toward 100%) and back toward Chapter 1 when clicking near its right edge (0%).
  const scrubberBox = await page.evaluate(`(() => {
    const el = ${visibleViewer}?.querySelector('[data-testid="progress-scrubber"]');
    const r = el?.getBoundingClientRect();
    return r ? { left: r.left, right: r.right, top: r.top, height: r.height, width: r.width } : null;
  })()`);
  assert(scrubberBox !== null && scrubberBox.width > 0, 'expected visible progress-scrubber');
  await page.click({
    x: scrubberBox.left + scrubberBox.width * 0.1,
    y: scrubberBox.top + scrubberBox.height / 2,
  });
  await waitForTurnToSettle(page);
  const afterScrubLeft = await page.evaluate(epubStateExpr);
  assert(
    afterScrubLeft.h1 === 'الفصل الثاني',
    `clicking near left edge of RTL scrubber must jump forward to chapter 2: ${JSON.stringify(afterScrubLeft)}`,
  );
  await page.click({
    x: scrubberBox.right - scrubberBox.width * 0.05,
    y: scrubberBox.top + scrubberBox.height / 2,
  });
  await waitForTurnToSettle(page);
  const afterScrubRight = await page.evaluate(epubStateExpr);
  assert(
    afterScrubRight.h1 === 'الفصل الأول' && afterScrubRight.scrollLeft === 0,
    `clicking near right edge of RTL scrubber must jump back to start of chapter 1: ${JSON.stringify(afterScrubRight)}`,
  );

  // Switch to Single Page and verify forward, backward, and cross-chapter turns.
  await page.clickButton('Single page');
  await waitForTurnToSettle(page);
  await page.evaluate(`${visibleHost}?.focus()`);
  const singleStart = await page.evaluate(epubStateExpr);
  assert(singleStart.mode === 'paged', `expected Single Page mode: ${JSON.stringify(singleStart)}`);

  await page.press('ArrowLeft');
  await waitForTurnToSettle(page);
  const singleForward = await page.evaluate(epubStateExpr);
  assert(
    singleForward.scrollLeft < singleStart.scrollLeft || singleForward.h1 === 'الفصل الثاني',
    `Single Page ArrowLeft must advance in RTL: ${JSON.stringify({ singleStart, singleForward })}`,
  );

  await page.press('ArrowRight');
  await waitForTurnToSettle(page);
  const singleBack = await page.evaluate(epubStateExpr);
  assert(
    Math.abs(singleBack.scrollLeft - singleStart.scrollLeft) <= 2,
    `Single Page ArrowRight must return to previous page in RTL: ${JSON.stringify({ singleStart, singleBack })}`,
  );

  // Next Page chevron button advances forward in Single Page too.
  await page.evaluate(`${visibleViewer}?.querySelector('[data-testid="page-turn-next"]')?.click()`);
  await waitForTurnToSettle(page);
  const singleNextBtn = await page.evaluate(epubStateExpr);
  assert(
    singleNextBtn.scrollLeft < singleBack.scrollLeft || singleNextBtn.h1 === 'الفصل الثاني',
    `Next Page button must advance in RTL Single Page: ${JSON.stringify({ singleBack, singleNextBtn })}`,
  );

  // Switch back to Two Pages, advance to a non-first spread, close the tab,
  // and reopen to verify the saved RTL reading position resumes accurately.
  await page.clickButton('Two pages');
  await waitForTurnToSettle(page);
  await page.evaluate(`${visibleHost}?.focus()`);
  await page.press('ArrowLeft');
  await waitForTurnToSettle(page);
  const beforeClose = await page.evaluate(epubStateExpr);
  assert(
    beforeClose.scrollLeft < 0,
    `expected non-first spread before closing RTL tab: ${JSON.stringify(beforeClose)}`,
  );
  // Wait for the debounced cursor save (CURSOR_DEBOUNCE_MS = 400ms) before closing.
  await new Promise((done) => setTimeout(done, 550));
  await page.evaluate(
    `document.querySelector('[aria-label="Open documents"] [data-document-stem="sample-rtl"] button[aria-label^="Close"]')?.click()`,
  );
  await page.waitFor(`!(${visibleViewer} && ${titleIs('sample-rtl')})`, 'sample-rtl tab to close');
  await page.openUntil(`${visibleViewer} && ${titleIs('sample-rtl')}`, 'reopening sample-rtl');
  await page.waitFor(
    `${visibleHost}?.querySelector('iframe')?.contentDocument?.querySelector('h1')`,
    'reopened RTL chapter to render',
  );
  await waitForTurnToSettle(page);
  const afterReopen = await page.evaluate(epubStateExpr);
  assert(
    afterReopen.h1 === beforeClose.h1 && afterReopen.scrollLeft < 0,
    `reopened RTL EPUB must resume at saved non-first spread: ${JSON.stringify({ beforeClose, afterReopen })}`,
  );

  // ---- 2. Japanese vertical-rl EPUB (forward, backward, and across chapter boundary) ----
  await page.openUntil(
    `${visibleViewer} && ${titleIs('sample-vertical')}`,
    'the vertical-rl Japanese EPUB',
  );
  await page.waitFor(
    `${visibleHost}?.querySelector('iframe')?.contentDocument?.querySelector('h1')`,
    'vertical-rl chapter 1 to render',
  );
  await waitForTurnToSettle(page);

  const vertInit = await page.evaluate(epubStateExpr);
  assert(
    vertInit.direction === 'rtl',
    `expected rtl page direction for vertical-rl: ${JSON.stringify(vertInit)}`,
  );
  assert(
    vertInit.h1 === '第一章',
    `expected chapter 1 in vertical-rl: ${JSON.stringify(vertInit)}`,
  );
  assert(
    vertInit.scrollTop === 0,
    `expected initial scrollTop 0 in vertical-rl: ${JSON.stringify(vertInit)}`,
  );
  assert(
    vertInit.scrollHeight > vertInit.clientHeight,
    `expected multi-page vertical-rl chapter: ${JSON.stringify(vertInit)}`,
  );

  await page.evaluate(`${visibleHost}?.focus()`);
  await page.press('ArrowLeft');
  await waitForTurnToSettle(page);
  const vertForward1 = await page.evaluate(epubStateExpr);
  assert(
    vertForward1.scrollTop > 0,
    `ArrowLeft must advance forward in vertical-rl: ${JSON.stringify(vertForward1)}`,
  );

  await page.press('ArrowLeft');
  await waitForTurnToSettle(page);
  const vertForward2 = await page.evaluate(epubStateExpr);
  assert(
    vertForward2.scrollTop > vertForward1.scrollTop,
    `second ArrowLeft must advance further in vertical-rl: ${JSON.stringify({ vertForward1, vertForward2 })}`,
  );

  // ArrowRight must turn BACKWARD (previously broken in vertical-rl).
  await page.press('ArrowRight');
  await waitForTurnToSettle(page);
  const vertBack1 = await page.evaluate(epubStateExpr);
  assert(
    Math.abs(vertBack1.scrollTop - vertForward1.scrollTop) <= 2,
    `ArrowRight must go back in vertical-rl: ${JSON.stringify({ vertForward1, vertBack1 })}`,
  );

  await page.press('ArrowRight');
  await waitForTurnToSettle(page);
  const vertBack0 = await page.evaluate(epubStateExpr);
  assert(
    vertBack0.scrollTop === 0,
    `second ArrowRight must return to page 1 of chapter 1 in vertical-rl: ${JSON.stringify(vertBack0)}`,
  );

  // Walk across the chapter seam into Chapter 2, then back into the end of Chapter 1.
  let vertSteps = 0;
  let vertState = vertBack0;
  while (vertState.h1 === '第一章' && vertSteps < 30) {
    const prevTop = vertState.scrollTop;
    await page.press('ArrowLeft');
    await waitForTurnToSettle(page);
    vertState = await page.evaluate(epubStateExpr);
    assert(
      vertState.h1 === '第二章' || vertState.scrollTop > prevTop,
      `stuck during vertical-rl chapter 1 walk at step ${vertSteps}: ${JSON.stringify({ prevTop, vertState })}`,
    );
    vertSteps += 1;
  }
  assert(
    vertState.h1 === '第二章',
    `failed to cross into chapter 2 in vertical-rl: ${JSON.stringify(vertState)}`,
  );

  await page.press('ArrowRight');
  await waitForTurnToSettle(page);
  const vertBackInCh1 = await page.evaluate(epubStateExpr);
  assert(
    vertBackInCh1.h1 === '第一章' && vertBackInCh1.scrollTop > 0,
    `ArrowRight from chapter 2 start must land on last page of chapter 1 in vertical-rl: ${JSON.stringify(vertBackInCh1)}`,
  );

  // ---- 3. Mixed Arabic / Hebrew / English TXT per-line direction and punctuation ----
  await page.openUntil(`${visibleTxtViewer} && ${titleIs('sample-rtl')}`, 'the RTL TXT fixture');
  await page.waitFor(
    `${visibleTxtViewer}?.querySelectorAll('[data-index]').length >= 5`,
    'all 5 rows of sample-rtl.txt to render',
  );

  const txtRows = await page.evaluate(`(() => {
    const viewer = ${visibleTxtViewer};
    const rows = [...(viewer?.querySelectorAll('[data-index]') ?? [])]
      .sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index));
    const charRect = (row, charIndex) => {
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      let seen = 0;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (seen + node.data.length > charIndex) {
          const offset = charIndex - seen;
          const range = document.createRange();
          range.setStart(node, offset);
          range.setEnd(node, offset + 1);
          const rect = range.getBoundingClientRect();
          return { left: rect.left, right: rect.right };
        }
        seen += node.data.length;
      }
      return null;
    };
    return rows.slice(0, 5).map((row) => {
      const text = (row.textContent ?? '').replace(/\\n$/, '');
      const periodIndex = text.lastIndexOf('.');
      return {
        text,
        dirAttr: row.getAttribute('dir'),
        computedDirection: getComputedStyle(row).direction,
        firstChar: charRect(row, 0),
        periodChar: periodIndex >= 0 ? charRect(row, periodIndex) : null,
      };
    });
  })()`);

  assert(txtRows.length === 5, `expected 5 rows in sample-rtl.txt: ${JSON.stringify(txtRows)}`);

  // Row 0: Arabic -> rtl, final period is visually to the LEFT of the first character.
  assert(
    txtRows[0].dirAttr === 'auto' && txtRows[0].computedDirection === 'rtl',
    `Arabic row must resolve to rtl: ${JSON.stringify(txtRows[0])}`,
  );
  assert(
    txtRows[0].periodChar &&
      txtRows[0].firstChar &&
      txtRows[0].periodChar.right <= txtRows[0].firstChar.left,
    `Arabic sentence period must draw at the visual left end: ${JSON.stringify(txtRows[0])}`,
  );

  // Row 1: Hebrew -> rtl, final period is visually to the LEFT of the first character.
  assert(
    txtRows[1].dirAttr === 'auto' && txtRows[1].computedDirection === 'rtl',
    `Hebrew row must resolve to rtl: ${JSON.stringify(txtRows[1])}`,
  );
  assert(
    txtRows[1].periodChar &&
      txtRows[1].firstChar &&
      txtRows[1].periodChar.right <= txtRows[1].firstChar.left,
    `Hebrew sentence period must draw at the visual left end: ${JSON.stringify(txtRows[1])}`,
  );

  // Row 2: English -> ltr, final period is visually to the RIGHT of the first character.
  assert(
    txtRows[2].dirAttr === 'auto' && txtRows[2].computedDirection === 'ltr',
    `English row must resolve to ltr: ${JSON.stringify(txtRows[2])}`,
  );
  assert(
    txtRows[2].periodChar &&
      txtRows[2].firstChar &&
      txtRows[2].periodChar.left >= txtRows[2].firstChar.right,
    `English sentence period must draw at the visual right end: ${JSON.stringify(txtRows[2])}`,
  );

  // Row 3: Mixed Arabic-first -> rtl; Row 4: Mixed English-first -> ltr.
  assert(
    txtRows[3].computedDirection === 'rtl',
    `Arabic-first mixed row must resolve to rtl: ${JSON.stringify(txtRows[3])}`,
  );
  assert(
    txtRows[4].computedDirection === 'ltr',
    `English-first mixed row must resolve to ltr: ${JSON.stringify(txtRows[4])}`,
  );
}
