import { crc32, deflateSync } from 'node:zlib';

import { assertCardKeysStayInReader } from './cardKeys.mjs';
import { assert } from './harness.mjs';
import { notesInPlaceFlow } from './notes.mjs';
import { buildUncompressedZip, dropBinaryFile } from './pagingHelpers.mjs';

const visibleHost = `[...document.querySelectorAll('[data-testid="epub-host"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;
const frame = `${visibleHost}?.querySelector('iframe')`;
const frameDocument = `${frame}?.contentDocument`;
const scroller = `${visibleHost}?.querySelector('.epub-container')`;
const stripLeft = `(${scroller}?.scrollLeft ?? 0)`;
const excerptEnabled = `![...document.querySelectorAll('button')].find((b) => b.textContent.includes('Excerpt to MindMap')).disabled`;

/**
 * Waits until the paginated strip has stopped travelling. A turn slides the strip
 * from script rather than with a Web Animation, so `getAnimations()` is empty while
 * it is still moving and text measured then would land under the drag elsewhere.
 * A turn across a chapter seam also holds the outgoing chapter's frame beside the
 * incoming one until the slide is done, so the frame count is part of the check.
 */
const waitForTurnToSettle = async (page) => {
  await page.evaluate('delete window.__stripSettle');
  await page.waitFor(
    `(() => {
      const container = ${scroller};
      const left = container?.scrollLeft ?? 0;
      const views = ${visibleHost}?.querySelectorAll('iframe').length ?? 0;
      const now = performance.now();
      const state = (window.__stripSettle ??= { left, views, since: now });
      if (state.left !== left || state.views !== views) {
        state.left = left;
        state.views = views;
        state.since = now;
        return false;
      }
      return views <= 1 && now - state.since > 200;
    })()`,
    'the page turn to settle',
  );
};

/** The text `measureCharWidth` samples; see `appearance/measure.ts`. */
const MEASURE_SAMPLE =
  'The quick brown fox jumps over the lazy dog, and then reads a chapter or two of a good book.';
// 45–75ch, with room for the gap between the canvas measure and the page's own.
const MIN_PER_LINE = 45;
const MAX_PER_LINE = 78;

/** The picker also offers `sample-uneven.epub`, so this names the book wanted. */
const sampleTitle = `document.querySelector('[data-testid="unified-toolbar"] [data-testid="reader-toolbar-title"]')?.dataset.documentStem === 'sample'`;
const openEpub = (page) => page.openUntil(`${visibleHost} && ${sampleTitle}`, 'the EPUB');

const statusIs = (value) =>
  `document.querySelector('[data-testid="unified-toolbar"] [data-testid="search-status"]')?.textContent === '${value}'`;
const chapterIs = (title) =>
  `[...(${visibleHost}?.querySelectorAll('iframe') ?? [])].some((view) => view.contentDocument?.querySelector('h1')?.textContent === '${title}')`;
/** The chapter the reader reports as its location, which the toolbar names. */
const chapterNamed = (title) =>
  `document.querySelector('[data-testid="unified-toolbar"] [data-testid="reader-toolbar-subtitle"]')?.textContent === '${title}'`;

/** Where text in the book's frame sits on screen, for a real mouse drag. */
const textPoints = (page, text) => page.waitFor(textPointsOf(text), `text in the book: ${text}`);

/** An expression for {@link textPoints}, for steps that take one. */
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
        const rects = [...range.getClientRects()].filter((r) => r.width > 0);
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

const excerpt = async (page, text) => {
  // The first excerpt opens the MindMap, which narrows the reader; the chapter re-lays
  // out 150 ms later, and text measured before then moves under the drag.
  await page.waitForReaderLayout();
  const points = await textPoints(page, text);
  await page.drag(points.start, points.end);
  await page.waitFor(excerptEnabled, `selecting "${text}" to enable excerpting`);
  await page.clickButton('Excerpt to MindMap');
  await page.waitFor(
    `document.querySelector(${JSON.stringify(`[aria-label^="Jump to source of ${text} ("]`)})`,
    `a card titled "${text}"`,
  );
  return points;
};

export async function epubFlow(page) {
  // MindMap and inspector start collapsed so the reader opens full-screen.
  const initialPanes = await page.evaluate(`({
    reader: document.getElementById('reader').getBoundingClientRect().width,
    mindmap: document.getElementById('mindmap').getBoundingClientRect().width,
    inspector: document.getElementById('inspector').getBoundingClientRect().width,
    viewport: window.innerWidth,
  })`);
  assert(
    initialPanes.mindmap === 0 && initialPanes.inspector === 0,
    `MindMap and inspector must start hidden: ${JSON.stringify(initialPanes)}`,
  );
  assert(
    initialPanes.reader >= initialPanes.viewport - 4,
    `reader must start full-screen: ${JSON.stringify(initialPanes)}`,
  );

  await page.clickButton('Show MindMap');
  await openEpub(page);
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="reader-toolbar-title"]')?.textContent === 'SynapseRead EPUB fixture'`,
    'the EPUB metadata title in the toolbar',
  );
  await page.waitFor(chapterIs('Chapter One'), 'the first chapter to render');
  // The hostile content in the fixture must not have run, or even survived.
  const security = await page.evaluate(`(() => {
    const book = ${frameDocument};
    return {
      parent: window.__bookScriptRan ?? null,
      script: book.documentElement.getAttribute('data-book-script-ran'),
      handler: book.documentElement.getAttribute('data-book-handler-ran'),
      scriptTags: book.querySelectorAll('script').length,
      handlers: book.querySelectorAll('[onerror]').length,
      sandbox: ${frame}.getAttribute('sandbox'),
    };
  })()`);
  assert(security.parent === null, 'a book script reached the parent window');
  assert(security.script === null, 'a book script ran');
  assert(security.handler === null, 'a book event handler ran');
  assert(security.scriptTags === 0 && security.handlers === 0, 'sanitizing removed active content');
  assert(security.sandbox.includes('allow-scripts'), `sandbox for WebKit: ${security.sandbox}`);

  // Resources come out of the archive, under the CSP.
  await page.waitFor(
    `${frameDocument}.querySelector('img[alt="a small box"]')?.naturalWidth === 8`,
    'the book image to load from the archive',
  );
  const heading = await page.evaluate(
    `getComputedStyle(${frameDocument}.querySelector('h1')).color`,
  );
  assert(heading === 'rgb(32, 64, 128)', `the book's stylesheet applies: ${heading}`);
  const hasTypography = await page.evaluate(
    `Boolean(${frameDocument}.querySelector('style[data-synapse-typography]'))`,
  );
  assert(hasTypography, 'iBooks-like typography defaults are injected');
  // selection -> CFI -> persist, with a real drag inside the frame.
  const points = await excerpt(page, 'quick brown fox');

  // The highlight is drawn outside the frame, so its position proves the CFI resolved.
  const mark = await page.waitFor(
    `(() => {
      const element = ${visibleHost}.querySelector('g[data-annotation-id] rect');
      if (!element) return null;
      const r = element.getBoundingClientRect();
      return { left: r.left, right: r.right, y: r.top + r.height / 2 };
    })()`,
    'the highlight to draw',
  );
  assert(Math.abs(mark.left - points.start.x) < 4, 'the highlight starts at the text');
  assert(Math.abs(mark.y - points.start.y) < 6, 'the highlight is on the text line');

  // Keys pressed inside the chapter frame are forwarded to the app, but Backspace,
  // Delete, and Return there must not act on the card the excerpt selected (#123).
  const plainText = await textPoints(page, 'lazy dog');
  // The chapter iframe itself owns focus, so the keys take the forwarded route.
  await assertCardKeysStayInReader(page, plainText.end, 'the EPUB chapter frame', {
    selector: '[data-testid="epub-host"] iframe',
  });

  // Multibyte text in another paragraph.
  await excerpt(page, '汉字');

  // Page turns: a click in the right edge of the page (inside the chapter frame),
  // a real Space press, and the edge chevron, until the second chapter shows.
  const location = `${visibleHost}.querySelector('.epub-container')?.scrollLeft ?? 0`;
  const edge = await page.evaluate(`(() => {
    const r = ${visibleHost}.getBoundingClientRect();
    return { x: r.right - 6, y: r.top + r.height - 12 };
  })()`);
  // The excerpts above leave a selection, and the click that dismisses one only does that.
  await page.evaluate(`${frameDocument}.getSelection().removeAllRanges()`);
  const before = await page.evaluate(`${location}`);
  await page.click(edge);
  await page.waitFor(
    `${chapterIs('Chapter Two')} || (${location}) !== ${before}`,
    'a click in the page edge to turn the page',
  );
  await page.evaluate(`${visibleHost}.focus()`);
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (await page.evaluate(chapterIs('Chapter Two'))) break;
    const stepBefore = await page.evaluate(`${location}`);
    if (attempt % 2 === 0) await page.press(' ', 'Space');
    else await page.clickButton('Next Page');
    // The turn has to move the strip before the next one is asked for, and it then
    // slides for a moment: the next one starts from a whole page. `getAnimations()`
    // is empty while the strip is still travelling, so wait on the strip itself.
    await page.waitFor(
      `${chapterIs('Chapter Two')} || (Boolean(${frameDocument}?.querySelector('h1')) && (${location}) !== ${stepBefore})`,
      'the page turn to advance',
    );
    await waitForTurnToSettle(page);
  }
  await page.waitFor(chapterIs('Chapter Two'), 'the second chapter');
  // The turn that reached the chapter may have carried on a page, and the page
  // slides in as it turns: turn back to the chapter's first page.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if ((await page.evaluate(stripLeft)) === 0) break;
    await page.press('ArrowLeft');
    await waitForTurnToSettle(page);
  }
  await excerpt(page, 'final target sentence');

  // Jump across chapters: the frame's chapter changes, and the highlight pulses.
  await page.clickButton('Jump to source of quick brown fox (SynapseRead EPUB fixture · One)');
  await page.waitFor(chapterIs('Chapter One'), 'the jump to change chapter');
  await page.waitFor(`${visibleHost}.querySelector('g.anchor-pulse')`, 'the highlight to pulse');
  await page.waitFor(`!${visibleHost}.querySelector('g.anchor-pulse')`, 'the pulse to end');

  // Clicking an internal chapter link while an unsaved note draft is open must
  // prompt Save or Discard instead of opening LinkPeek or navigating away (#198).
  const chapterOneDraftPoints = await textPoints(page, 'second paragraph');
  await page.drag(chapterOneDraftPoints.start, chapterOneDraftPoints.end);
  await page.waitFor(
    `document.querySelector('[data-testid="selection-popover"]')?.dataset.popoverMode === 'create'`,
    'EPUB create popover on Chapter One before internal link click',
  );
  await page.clickButton('Add Note');
  await page.setInputValue('[data-testid="popover-note-input"]', 'Draft blocking internal link');

  const linkPoint = await textPoints(page, 'Go to Chapter Two');
  await page.click(linkPoint.start);
  await page.waitFor(
    `document.querySelector('[data-testid="popover-unsaved-note-warning"]') && document.querySelector('[data-testid="popover-note-input"]')?.value === 'Draft blocking internal link'`,
    'clicking internal chapter link shows Save/Discard prompt and preserves draft',
  );
  await new Promise((done) => setTimeout(done, 350));
  const blockedLinkState = await page.evaluate(`(() => ({
    stayedOnChapterOne: ${chapterIs('Chapter One')},
    hasPeek: Boolean(document.querySelector('[data-testid="link-peek"]')),
    warning: Boolean(document.querySelector('[data-testid="popover-unsaved-note-warning"]')),
    draft: document.querySelector('[data-testid="popover-note-input"]')?.value ?? null,
    iframeSelection: String(${frameDocument}?.getSelection?.() ?? ''),
  }))()`);
  assert(
    blockedLinkState.stayedOnChapterOne &&
      !blockedLinkState.hasPeek &&
      blockedLinkState.warning &&
      blockedLinkState.draft === 'Draft blocking internal link' &&
      blockedLinkState.iframeSelection.includes('second paragraph'),
    `internal link must neither peek nor navigate while unsaved note prompt is open: ${JSON.stringify(blockedLinkState)}`,
  );

  // Resolving the draft via Discard lets the internal link navigate normally afterwards.
  await page.clickButton('Discard');
  await page.waitFor(
    `!document.querySelector('[data-testid="selection-popover"]')`,
    'Discard closes popover before following internal link',
  );
  await page.evaluate(`${frameDocument}?.getSelection?.()?.removeAllRanges()`);

  // An internal book link joins the jump history, and its chip returns to the page
  // it was followed from.
  await page.click(linkPoint.start);
  await page.waitFor(chapterIs('Chapter Two'), 'an internal link to change chapter');
  const linkChip = await page.waitFor(
    `document.querySelector('[data-testid="reader-back-chip"]')?.textContent`,
    'the Back chip after an internal link',
  );
  assert(linkChip.startsWith('Back to'), `internal link Back chip: ${linkChip}`);
  await page.evaluate(`document.querySelector('[data-testid="reader-back-chip"]').click()`);
  await page.waitFor(chapterIs('Chapter One'), 'the internal link Back chip to return');

  // And back: a highlight in the other chapter must repaint when it is shown again.
  // The newest card can sit outside the canvas viewport, where a mouse cannot reach it.
  await page.evaluate(
    `document.querySelector('[aria-label^="Jump to source of final target sentence ("]').click()`,
  );
  await page.waitFor(chapterIs('Chapter Two'), 'the jump back');
  await page.waitFor(`${visibleHost}.querySelector('g.anchor-pulse')`, 'the second pulse');
  await page.waitFor(`!${visibleHost}.querySelector('g.anchor-pulse')`, 'the second pulse to end');

  // Long enough for the debounced position to be saved.
  await new Promise((done) => setTimeout(done, 700));

  // Per-tab state: the book and its chapter survive a tab switch. The TXT, PDF,
  // and EPUB tabs were opened in that order, so switching back reaches both of the
  // earlier ones.
  for (const tab of [0, 1]) {
    await page.evaluate(`[...document.querySelectorAll('[role="tab"]')].at(${tab}).click()`);
    await page.waitFor(`!${visibleHost}`, `the book tab to be hidden behind tab ${tab + 1}`);
    // #43: epub.js marks its views visible inline, which used to paint a background
    // EPUB over the active one. The inert panel keeps the frame hidden, not removed.
    const backgroundFrame = await page.evaluate(`(() => {
      const panel = [...document.querySelectorAll('[role="tabpanel"]')].find(
        (p) => p.querySelector('[data-testid="epub-host"]'));
      const frame = panel?.querySelector('iframe');
      const view = panel?.querySelector('.epub-view');
      return {
        frame: frame ? getComputedStyle(frame).visibility : null,
        view: view ? getComputedStyle(view).visibility : null,
      };
    })()`);
    assert(
      backgroundFrame.frame === 'hidden' && backgroundFrame.view === 'hidden',
      `a background EPUB frame must stay hidden behind tab ${tab + 1}: ${JSON.stringify(backgroundFrame)}`,
    );
  }
  await page.evaluate(`[...document.querySelectorAll('[role="tab"]')].at(2).click()`);
  await page.waitFor(chapterIs('Chapter Two'), 'the chapter to survive a tab switch');

  // Reopen from a clean mount, at the saved chapter rather than the first.
  await page.evaluate(
    `[...document.querySelectorAll('[aria-label="Open documents"] [data-document-stem^="sample"] button[aria-label^="Close"]')].at(2).click()`,
  );
  await page.waitFor(`!${visibleHost}`, 'the tab to close');
  await openEpub(page);
  await page.waitFor(chapterIs('Chapter Two'), 'reopening at the last chapter');
  await page.waitFor(
    `${visibleHost}.querySelector('g[data-annotation-id] rect')`,
    'the reopened chapter to repaint its highlight',
  );
  assert(await page.evaluate(`!!${scroller}`), 'the book scrolls inside its container');

  // Reading modes: defaults to two-page spread, and switches to single-page and scroll.
  const visibleViewer = `[...document.querySelectorAll('[data-testid="epub-viewer"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;
  assert(
    (await page.evaluate(`${visibleViewer}.dataset.readingMode`)) === 'spread',
    'defaults to two-page spread mode',
  );
  // Collapse MindMap and verify the EPUB page area fills the full reader pane in two-page spread mode.
  await page.clickButton('Hide MindMap');
  await page.waitFor(
    `(() => {
      const reader = document.getElementById('reader').getBoundingClientRect().width;
      const area = ${visibleViewer}.querySelector('[data-testid="epub-page-area"]').getBoundingClientRect().width;
      return reader >= window.innerWidth - 4 && area >= reader - 4 && Number(${visibleViewer}.dataset.columns) === 2;
    })()`,
    'EPUB page area to fill the full-screen reader pane in spread mode',
  );
  await page.clickButton('Single page');
  await page.waitFor(`${visibleViewer}.dataset.readingMode === 'paged'`, 'single-page mode');
  await page.waitFor(chapterIs('Chapter Two'), 'chapter preserved in single-page mode');
  // Progress lives in the footer under the page; the toolbar names the chapter.
  await page.waitFor(
    `${visibleViewer}.querySelector('[data-testid="reader-footer-readout"]')?.textContent.match(/in chapter|% of book/)`,
    'the footer to show progress',
  );
  assert(
    await page.evaluate(
      `document.querySelector('[data-testid="unified-toolbar"] [data-testid="reader-toolbar-subtitle"]')?.textContent.length > 0`,
    ),
    'the toolbar subtitle names the chapter',
  );
  const footer = await page.evaluate(`(() => {
    const readout = ${visibleViewer}.querySelector('[data-testid="reader-footer-readout"]');
    const slider = ${visibleViewer}.querySelector('[role="slider"]');
    return {
      fontSize: parseFloat(getComputedStyle(readout).fontSize),
      valueText: slider?.getAttribute('aria-valuetext') ?? '',
    };
  })()`);
  assert(footer.fontSize >= 11, `footer text is at least 11 pt: ${footer.fontSize}`);
  assert(
    /^Chapter 2 of 2, \d+%$/.test(footer.valueText),
    `the scrubber speaks the chapter and percentage: ${footer.valueText}`,
  );

  // Table of contents: nested items, chapter jump, and return to previous location.
  await page.showSidebarTab('Table of Contents');
  await page.waitFor(
    `${visibleViewer}.querySelector('[data-testid="reader-toc"]')`,
    'EPUB table of contents sidebar',
  );
  // Only the current chapter's path starts expanded; open One to reach its section.
  await page.expandTreeItem('One');
  await page.waitFor(
    `[...${visibleViewer}.querySelectorAll('[data-testid="reader-toc"] [role="treeitem"]')].some((b) => b.getAttribute('aria-label') === 'Section 1.1')`,
    'EPUB TOC renders nested entries',
  );
  await page.clickTreeItem('One');
  await page.waitFor(chapterIs('Chapter One'), 'TOC jump to Chapter One');
  await page.clickButton('Return to previous location');
  await page.waitFor(chapterIs('Chapter Two'), 'return to Chapter Two after TOC jump');

  await page.clickButton('Scroll');
  await page.waitFor(`${visibleViewer}.dataset.readingMode === 'scroll'`, 'scroll mode');
  await page.waitFor(chapterIs('Chapter Two'), 'chapter preserved in scroll mode');

  // Reading appearance: the "Aa" popover, and a theme that tints the whole reader window.
  await page.clickButton('Reading appearance');
  await page.waitFor(
    `document.querySelector('[data-testid="appearance-popover"]')`,
    'EPUB appearance popover',
  );
  await page.clickButton('Sepia');
  await page.waitFor(`${visibleViewer}.dataset.readingTheme === 'sepia'`, 'sepia theme');
  const sepiaBg = await page.evaluate(`getComputedStyle(${frameDocument}.body).backgroundColor`);
  assert(sepiaBg === 'rgb(244, 236, 216)', `EPUB frame body applies sepia background: ${sepiaBg}`);
  const sepiaChrome = await page.evaluate(
    `getComputedStyle(document.querySelector('[data-testid="unified-toolbar"]')).backgroundColor`,
  );
  assert(sepiaChrome === 'rgb(239, 230, 209)', `the toolbar takes sepia chrome: ${sepiaChrome}`);

  // Chrome text meets WCAG AA in every theme, popover included.
  for (const theme of ['Light', 'Sepia', 'Dark']) {
    await page.clickButton(theme);
    await page.waitFor(
      `${visibleViewer}.dataset.resolvedTheme === '${theme.toLowerCase()}'`,
      `${theme} theme`,
    );
    await page.assertContrast(
      '[data-testid="unified-toolbar"], [aria-label="Document reader"]',
      `EPUB ${theme} chrome`,
    );
    // The fixture's heading sets #204080, which is 1.78:1 on the Dark page.
    // Only colors below AA are replaced; the same blue is legible on Light and Sepia.
    const expectedInk = theme === 'Dark' ? 'rgb(228, 228, 231)' : 'rgb(32, 64, 128)';
    const headingInk = await page.waitFor(
      `(() => {
        const book = ${frameDocument};
        const heading = book?.querySelector('h1');
        const body = book?.body;
        if (!heading || !body) return null;
        const color = getComputedStyle(heading).color;
        if (color !== ${JSON.stringify(expectedInk)}) return null;
        const channel = (c) => {
          const v = c / 255;
          return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        };
        const luminance = (value) => {
          const parts = (value.match(/[\\d.]+/g) || []).slice(0, 3).map(Number);
          const [r, g, b] = parts.map(channel);
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const ink = luminance(color);
        const paper = luminance(getComputedStyle(body).backgroundColor);
        return {
          color,
          ratio: (Math.max(ink, paper) + 0.05) / (Math.min(ink, paper) + 0.05),
        };
      })()`,
      `EPUB ${theme} heading at ${expectedInk}`,
    );
    assert(
      headingInk.ratio >= 4.5,
      `EPUB ${theme} heading meets AA: ${headingInk.color} at ${headingInk.ratio.toFixed(2)}:1`,
    );
  }
  await page.clickButton('Auto');
  await page.waitFor(
    `${visibleViewer}.dataset.resolvedTheme === 'light'`,
    'Auto follows the system',
  );
  // Leaving the tinted theme puts the book's own color back.
  await page.waitFor(
    `getComputedStyle(${frameDocument}.querySelector('h1')).color === 'rgb(32, 64, 128)'`,
    'the author color after leaving Dark',
  );
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="appearance-popover"]')`,
    'Esc closes the appearance popover',
  );
  assert(
    await page.evaluate(
      `document.activeElement?.getAttribute('aria-label') === 'Reading appearance'`,
    ),
    'focus returns to the Aa button',
  );

  // The reading measure holds from a laptop to a large display.
  await page.clickButton('Two pages');
  await page.waitFor(`${visibleViewer}.dataset.readingMode === 'spread'`, 'two-page mode');
  for (const width of [1280, 1728, 2560]) {
    await page.setViewport(width);
    const measure = await page.waitFor(
      `(() => {
        // A paginated frame is as wide as all its pages; the paragraph is one column.
        const paragraph = ${frame}?.contentDocument?.querySelector('p');
        if (!paragraph) return null;
        const probe = paragraph.ownerDocument.createElement('span');
        probe.textContent = ${JSON.stringify(MEASURE_SAMPLE)};
        probe.style.cssText = 'position: absolute; visibility: hidden; white-space: nowrap';
        paragraph.appendChild(probe);
        const advance = probe.getBoundingClientRect().width / probe.textContent.length;
        probe.remove();
        const perLine = paragraph.getBoundingClientRect().width / advance;
        if (perLine < ${MIN_PER_LINE} || perLine > ${MAX_PER_LINE}) return null;
        const spine = document.querySelector('[data-testid="epub-spine"]');
        return {
          perLine,
          columns: Number(${visibleViewer}.dataset.columns),
          spine: spine ? spine.getBoundingClientRect().width : 0,
        };
      })()`,
      `${MIN_PER_LINE}–${MAX_PER_LINE} characters per line at ${width} px`,
    );
    console.log(
      `     epub: ${width} px, ${measure.columns} pages, ${measure.perLine.toFixed(1)} characters per line`,
    );
    if (width >= 1728) {
      assert(measure.columns === 2, `two pages at ${width} px`);
      assert(measure.spine >= 48, `a spine gutter of 48 px at ${width} px: ${measure.spine}`);
    }
  }
  for (const mode of ['Two pages', 'Single page', 'Scroll']) {
    await page.clickButton(mode);
    await page.clickButton('Reading appearance');
    await page.clickButton('Standard');
    const hostWidth = `${visibleHost}.getBoundingClientRect().width`;
    await page.waitFor(`${hostWidth} < 1600`, `EPUB ${mode} standard width settles`);
    const standardWidth = await page.evaluate(hostWidth);
    await page.clickButton('Wide');
    await page.waitFor(
      `${hostWidth} > ${standardWidth} + 100`,
      `EPUB ${mode} Wide expands the host`,
    );
    await page.clickButton('Full width');
    await page.waitFor(
      `${hostWidth} >= ${visibleHost}.parentElement.clientWidth - 33`,
      `EPUB ${mode} Full width fills the pane`,
    );
    // Wait for epub.js's debounced resize, not just the outer React container.
    await page.waitFor(
      `(() => {
      const paragraph = ${frameDocument}?.querySelector('p');
      return paragraph && paragraph.getBoundingClientRect().width > 800;
    })()`,
      `EPUB ${mode} actual text expands beyond the standard cap`,
    );
    await page.press('Escape');
  }
  // Font size and page width stay orthogonal: raising font size under Standard never
  // widens the column cap toward Full width, and changing page width never resets the
  // rendered font size when epub.js destroys and re-mounts the chapter frame.
  await page.clickButton('Single page');
  await page.waitFor(`${visibleViewer}.dataset.readingMode === 'paged'`, 'single-page mode');
  await page.clickButton('Reading appearance');
  await page.clickButton('Standard');
  await page.waitFor(
    `${visibleHost}.getBoundingClientRect().width < 1200`,
    'EPUB Standard width settles at 2560 px',
  );
  // Let epub.js finish its 150 ms debounced resize for the Standard host width first.
  await new Promise((done) => setTimeout(done, 250));
  const epubStandardWidth = await page.evaluate(`${visibleHost}.getBoundingClientRect().width`);
  // NaN, which `waitFor` polls past, while epub.js re-mounts the chapter frame and it has
  // no body yet; reading it then would throw and end the wait at once.
  const epubFontPx = `(() => { const body = ${frameDocument}?.body; return body ? parseFloat(getComputedStyle(body).fontSize) : NaN; })()`;
  const baseEpubFontPx = await page.waitFor(epubFontPx, 'EPUB base body font size');
  for (let step = 0; step < 6; step += 1) {
    await page.clickButton('Increase font size');
  }
  await page.waitFor(
    `document.querySelector('[data-testid="reading-font-size"]')?.textContent === '160%'`,
    'EPUB font size reaches 160%',
  );
  await page.waitFor(
    `Math.abs(${epubFontPx} - ${baseEpubFontPx * 1.6}) < 0.5`,
    'EPUB rendered font size scales to 160%',
  );
  await new Promise((done) => setTimeout(done, 250));
  assert(
    Math.abs(
      (await page.evaluate(`${visibleHost}.getBoundingClientRect().width`)) - epubStandardWidth,
    ) < 2,
    'increasing EPUB font size keeps Standard page width fixed instead of expanding to full width',
  );
  await page.clickButton('Wide');
  await page.waitFor(
    `${visibleHost}.getBoundingClientRect().width > ${epubStandardWidth} + 100`,
    'EPUB Wide expands the host at 160% font size',
  );
  await new Promise((done) => setTimeout(done, 300));
  await page.waitFor(`${frameDocument}?.body`, 'EPUB chapter frame re-mounted at Wide width');
  // The re-mounted chapter takes its styles a beat after its body appears, later on a
  // slow runner, so this waits for the size to settle; it still fails if it never does.
  await page.waitFor(
    `Math.abs(${epubFontPx} - ${baseEpubFontPx * 1.6}) < 0.5`,
    'changing EPUB page width to Wide preserves rendered 160% font size across iframe re-render',
  );
  await page.clickButton('Full width');
  await page.waitFor(
    `${visibleHost}.getBoundingClientRect().width >= ${visibleHost}.parentElement.clientWidth - 33`,
    'EPUB Full width fills the pane at 160% font size',
  );
  await new Promise((done) => setTimeout(done, 300));
  await page.waitFor(`${frameDocument}?.body`, 'EPUB chapter frame re-mounted at Full width');
  // The re-mounted chapter takes its styles a beat after its body appears, later on a
  // slow runner, so this waits for the size to settle; it still fails if it never does.
  await page.waitFor(
    `Math.abs(${epubFontPx} - ${baseEpubFontPx * 1.6}) < 0.5`,
    'changing EPUB page width to Full width preserves rendered 160% font size',
  );
  for (let step = 0; step < 6; step += 1) {
    await page.clickButton('Decrease font size');
  }
  await page.waitFor(
    `document.querySelector('[data-testid="reading-font-size"]')?.textContent === '100%'`,
    'EPUB font size returns to 100%',
  );
  await page.press('Escape');
  await page.clickButton('Scroll');
  await page.waitFor(`${visibleViewer}.dataset.readingMode === 'scroll'`, 'scroll mode restored');
  await page.setViewport(480);
  await page.waitFor(
    `${visibleHost}.getBoundingClientRect().width <= 480`,
    'EPUB Full width fits a narrow pane',
  );
  await page.clickButton('Reading appearance');
  await page.clickButton('Standard');
  await page.press('Escape');
  await page.resetViewport();
  await page.clickButton('Scroll');
  await page.waitFor(`${visibleViewer}.dataset.readingMode === 'scroll'`, 'back to scroll mode');

  // In-document search across unrendered EPUB chapters, CFI highlight, and return.
  // The sidebar is already open, so the results take over its view (#44).
  await page.setInputValue('[data-testid="search-input"]', 'quick brown fox');
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="search-status"]')?.textContent === '1 of 1'`,
    'EPUB search match in unrendered Chapter One',
  );
  await page.waitFor(
    `${visibleViewer}?.querySelector('[data-testid="search-result-location"]')?.textContent === 'One'`,
    'EPUB search result location for Chapter 1',
  );
  await page.waitFor(chapterIs('Chapter One'), 'EPUB search jump to Chapter One');
  await page.waitFor(
    `${visibleHost}?.querySelector('g[data-annotation-id="__search_active__"] rect')`,
    'EPUB active search highlight',
  );
  await page.clickButton('Return to previous location');
  await page.waitFor(chapterIs('Chapter Two'), 'returning from EPUB search jump to Chapter Two');

  // The same folded matcher reads accents, curly quotes, a soft hyphen, and a
  // word split at a line end.
  await page.setInputValue('[data-testid="search-input"]', 'cafe');
  await page.waitFor(statusIs('1 of 1'), 'EPUB accent-insensitive search');
  await page.waitFor(
    `${visibleHost}?.querySelector('g[data-annotation-id="__search_active__"] rect')`,
    'EPUB accent-folded highlight',
  );

  await page.setInputValue('[data-testid="search-input"]', 'hyphenated');
  await page.waitFor(statusIs('1 of 1'), 'EPUB search across a line-end hyphen');
  await page.waitFor(
    `${visibleHost}?.querySelector('g[data-annotation-id="__search_active__"] rect')`,
    'EPUB line-end hyphen highlight',
  );

  await page.setInputValue('[data-testid="search-input"]', '"curly quote" - an em dash');
  await page.waitFor(statusIs('1 of 1'), 'EPUB quote and dash folding');
  await page.waitFor(
    `${visibleHost}?.querySelector('g[data-annotation-id="__search_active__"] rect')`,
    'EPUB curly-quote highlight',
  );

  // Two matches in the rendered chapter: the inactive one is tinted, and each has
  // its own scrubber mark where it sits in the chapter's text (#52).
  await page.setInputValue('[data-testid="search-input"]', 'and');
  await page.waitFor(statusIs('1 of 2'), 'EPUB multiple matches in one chapter');
  await page.waitFor(
    `${visibleHost}?.querySelector('g[data-annotation-id^="__search_match_"] rect')`,
    'EPUB inactive matches tinted',
  );
  await page.waitFor(
    `(() => {
      const marks = [...document.querySelectorAll('[data-testid="progress-scrubber-search-mark"]')]
        .map((mark) => parseFloat(mark.style.left));
      // Both are in Chapter One, the first half of the book by text.
      return marks.length === 2 && marks[0] !== marks[1] && marks.every((left) => left < 60);
    })()`,
    'EPUB search matches marked on the scrubber',
  );
  await page.leaveSearch();
  // Clearing the query puts the view back and leaves the sidebar open.
  await page.waitFor(
    `[...document.querySelectorAll('[data-testid="navigator-sidebar"]')].some((e) => e.checkVisibility({ visibilityProperty: true }))`,
    'the sidebar to stay open after the search is cleared',
  );

  // Independent bookmarks in EPUB: bookmark Chapter Two, jump to Chapter One, jump back via bookmark, and remove.
  // The bookmark is taken in the same task as the jump to Chapter Two, on a slowed
  // CPU, before epub.js reports the new location: it must still land on Two (#100).
  await page.showSidebarTab('Table of Contents');
  await page.clickTreeItem('One');
  await page.waitFor(chapterNamed('One'), 'the reader to report Chapter One before the jump');
  await page.cdp.send('Emulation.setCPUThrottlingRate', { rate: 8 });
  try {
    await page.evaluate(`(() => {
      const two = [...document.querySelectorAll('[role="treeitem"]')].find(
        (e) => e.getAttribute('aria-label') === 'Two' && e.checkVisibility({ visibilityProperty: true }));
      two.click();
      document.querySelector('[data-testid="unified-toolbar"] [data-testid="toggle-bookmark-button"]').click();
    })()`);
    await page.waitFor(
      `document.querySelector('[data-testid="unified-toolbar"] [data-testid="toggle-bookmark-button"]')?.getAttribute('aria-pressed') === 'true'`,
      'EPUB bookmark toggle pressed',
    );
  } finally {
    await page.cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  }
  await page.waitFor(chapterNamed('Two'), 'the reader to report Chapter Two');
  await page.showSidebarTab('Bookmarks');
  await page.waitFor(
    `${visibleViewer}?.querySelector('[data-testid="bookmark-label"]')?.textContent.startsWith('Two')`,
    'the bookmark taken during the jump to name Chapter Two',
  );
  await page.showSidebarTab('Table of Contents');
  await page.clickTreeItem('One');
  await page.waitFor(chapterIs('Chapter One'), 'EPUB jump to Chapter One before bookmark jump');
  await page.showSidebarTab('Bookmarks');
  await page.waitFor(
    `${visibleViewer}?.querySelector('[data-testid="bookmark-jump-button"]')`,
    'EPUB bookmark item in list',
  );
  await page.evaluate(
    `${visibleViewer}.querySelector('[data-testid="bookmark-jump-button"]').click()`,
  );
  await page.waitFor(chapterIs('Chapter Two'), 'jumping to EPUB bookmark in Chapter Two');
  await page.evaluate(
    `${visibleViewer}.querySelector('[data-testid="bookmark-remove-button"]').click()`,
  );
  await page.waitFor(
    `[...document.querySelectorAll('[data-testid="bookmarks-empty"]')].some((e) => e.checkVisibility({ visibilityProperty: true }))`,
    'removing EPUB bookmark',
  );
  await page.hideSidebar();

  // Independent highlights & notes in EPUB: highlight without creating a MindMap card, delete, and undo.
  await page.waitForReaderLayout();
  const epubPoints = await textPoints(page, 'final target sentence');
  await page.drag(epubPoints.start, epubPoints.end);
  await page.clickButton('Yellow highlight');
  await page.showSidebarTab('Highlights & Notes');
  await page.waitFor(
    `[...document.querySelectorAll('[data-testid="annotation-item"]')].filter((e) => e.checkVisibility({ visibilityProperty: true })).length === 4`,
    'EPUB independent highlight count (3 excerpts + 1 independent)',
  );
  await page.showSidebarTab('Highlights & Notes');
  await page.waitFor(
    `${visibleViewer}?.querySelectorAll('[data-testid="annotation-item"]').length === 4`,
    'EPUB annotations list items',
  );
  await page.evaluate(
    `[...${visibleViewer}.querySelectorAll('[data-testid="annotation-delete-button"]')].at(-1).click()`,
  );
  await page.waitFor(
    `${visibleViewer}?.querySelectorAll('[data-testid="annotation-item"]').length === 3`,
    'deleting EPUB independent highlight',
  );
  await page.evaluate(
    `${visibleViewer}.querySelector('[data-testid="undo-delete-annotation-button"]').click()`,
  );
  await page.waitFor(
    `${visibleViewer}?.querySelectorAll('[data-testid="annotation-item"]').length === 4`,
    'undoing EPUB highlight deletion',
  );
  await page.hideSidebar();

  // Notes in place on that highlight; its dot is drawn in the marks layer at its end.
  const finalPoints = textPointsOf('final target sentence');
  await notesInPlaceFlow(page, {
    name: 'EPUB',
    viewer: visibleViewer,
    highlightPoint: `(() => {
      const points = ${finalPoints};
      return points && { x: points.start.x + 6, y: points.start.y };
    })()`,
    markerShown: `(() => {
      const points = ${finalPoints};
      const dot = ${visibleHost}?.querySelector('g[data-annotation-id] circle[data-note-marker]');
      if (!points || !dot) return false;
      const box = dot.getBoundingClientRect();
      return box.width > 0 && Math.abs(box.left - points.end.x) < 8;
    })()`,
  });

  // Unsaved note click-away inside the EPUB chapter iframe (#198): clicking plain
  // chapter text must keep the iframe selection and draft intact so Save attaches
  // to the original passage, and Discard clears before the next passage.
  const uncoveredChapterTextPoint = async (excludeText, description) => {
    const point = await page.waitFor(
      `(() => {
        const view = ${frame};
        const book = view?.contentDocument;
        const area = ${visibleViewer}?.querySelector('[data-testid="epub-page-area"]');
        const pop = document.querySelector('[data-testid="selection-popover"]');
        if (!view || !book || !area || !pop) return null;
        if (pop.getAnimations({ subtree: true }).some((a) => a.playState === 'running')) {
          return null;
        }
        const outer = view.getBoundingClientRect();
        const bounds = area.getBoundingClientRect();
        const popRect = pop.getBoundingClientRect();
        const paragraphs = [...book.querySelectorAll('p')].reverse();
        for (const p of paragraphs) {
          if (!p.textContent || p.textContent.includes(${JSON.stringify(excludeText)})) continue;
          if (p.querySelector('a[href]')) continue;
          const node = p.firstChild;
          if (node?.nodeType !== Node.TEXT_NODE || !node.data.trim()) continue;
          const range = book.createRange();
          range.selectNodeContents(node);
          for (const r of range.getClientRects()) {
            if (r.width < 10 || r.height < 4) continue;
            const x = outer.left + r.left + r.width / 2;
            const y = outer.top + r.top + r.height / 2;
            if (
              x <= Math.max(bounds.left, outer.left) + 4 ||
              x >= Math.min(bounds.right, outer.right, window.innerWidth) - 4 ||
              y <= Math.max(bounds.top, outer.top) + 4 ||
              y >= Math.min(bounds.bottom, outer.bottom, window.innerHeight) - 4
            ) {
              continue;
            }
            if (
              x >= popRect.left - 4 &&
              x <= popRect.right + 4 &&
              y >= popRect.top - 4 &&
              y <= popRect.bottom + 4
            ) {
              continue;
            }
            if (document.elementFromPoint(x, y) !== view) continue;
            return { x, y };
          }
        }
        return null;
      })()`,
      description,
    );
    const hitIsFrame = await page.evaluate(
      `document.elementFromPoint(${point.x}, ${point.y}) === (${frame})`,
    );
    assert(
      hitIsFrame,
      `${description}: expected active chapter iframe at ${JSON.stringify(point)}`,
    );
    return point;
  };

  await page.waitForReaderLayout();
  const epubFirstPoints = await textPoints(page, 'Filler paragraph 1');
  await page.drag(epubFirstPoints.start, epubFirstPoints.end);
  await page.waitFor(
    `document.querySelector('[data-testid="selection-popover"]')?.dataset.popoverMode === 'create'`,
    'EPUB create popover for first filler passage',
  );
  await page.clickButton('Add Note');
  await page.setInputValue('[data-testid="popover-note-input"]', 'EPUB iframe click-away draft');

  // Click an uncovered plain chapter text point inside the EPUB iframe outside the popover.
  const epubSaveAwayPoint = await uncoveredChapterTextPoint(
    'Filler paragraph 1',
    'uncovered EPUB chapter text point for Save click-away',
  );
  await page.click(epubSaveAwayPoint);
  await page.waitFor(
    `document.querySelector('[data-testid="popover-unsaved-note-warning"]') && document.querySelector('[data-testid="popover-note-input"]')?.value === 'EPUB iframe click-away draft'`,
    'EPUB iframe click-away shows Save/Discard warning and preserves draft',
  );
  // Wait past epub.js's 250 ms selectionchange debounce to ensure iframe selection was not cleared.
  await new Promise((done) => setTimeout(done, 350));
  const epubStillAlive = await page.evaluate(`(() => ({
    warning: Boolean(document.querySelector('[data-testid="popover-unsaved-note-warning"]')),
    draft: document.querySelector('[data-testid="popover-note-input"]')?.value ?? null,
    iframeSelection: String(${frameDocument}?.getSelection?.() ?? ''),
  }))()`);
  assert(
    epubStillAlive.warning &&
      epubStillAlive.draft === 'EPUB iframe click-away draft' &&
      epubStillAlive.iframeSelection.includes('Filler paragraph 1'),
    `EPUB iframe click must preserve warning, draft, and iframe selection: ${JSON.stringify(epubStillAlive)}`,
  );

  // Save from the warning attaches the note to the original passage ('Filler paragraph 1').
  await page.clickButton('Save');
  await page.waitFor(
    `!document.querySelector('[data-testid="selection-popover"]')`,
    'EPUB Save from click-away prompt closes popover',
  );
  await page.showSidebarTab('Highlights & Notes');
  await page.waitFor(
    `${visibleViewer}?.querySelectorAll('[data-testid="annotation-item"]').length === 5`,
    'EPUB click-away Save creates the highlight with its note',
  );
  const epubSavedOnOriginal = await page.evaluate(`(() => {
    const items = [...${visibleViewer}.querySelectorAll('[data-testid="annotation-item"]')];
    return items.some((el) => el.textContent.includes('Filler paragraph 1') && el.textContent.includes('EPUB iframe click-away draft'));
  })()`);
  assert(epubSavedOnOriginal, 'EPUB saved note must attach to Filler paragraph 1');
  // Delete the temporary highlight so downstream counts stay unchanged.
  await page.evaluate(`(() => {
    const items = [...${visibleViewer}.querySelectorAll('[data-testid="annotation-item"]')];
    const match = items.find((el) => el.textContent.includes('Filler paragraph 1') && el.textContent.includes('EPUB iframe click-away draft'));
    match?.querySelector('[data-testid="annotation-delete-button"]')?.click();
  })()`);
  await page.waitFor(
    `${visibleViewer}?.querySelectorAll('[data-testid="annotation-item"]').length === 4`,
    'EPUB click-away test highlight cleaned up',
  );
  await page.hideSidebar();
  await page.waitForReaderLayout();

  // Discard on click-away must leave the next EPUB passage's Add Note field empty.
  const epubSecondPoints = await textPoints(page, 'Filler paragraph 2');
  await page.drag(epubSecondPoints.start, epubSecondPoints.end);
  await page.waitFor(
    `document.querySelector('[data-testid="selection-popover"]')?.dataset.popoverMode === 'create'`,
    'EPUB create popover for second filler passage',
  );
  await page.clickButton('Add Note');
  await page.setInputValue('[data-testid="popover-note-input"]', 'EPUB discarded draft');
  const epubDiscardAwayPoint = await uncoveredChapterTextPoint(
    'Filler paragraph 2',
    'uncovered EPUB chapter text point for Discard click-away',
  );
  await page.click(epubDiscardAwayPoint);
  await page.waitFor(
    `document.querySelector('[data-testid="popover-unsaved-note-discard"]')`,
    'EPUB Discard button in click-away warning',
  );
  await page.clickButton('Discard');
  await page.waitFor(
    `!document.querySelector('[data-testid="selection-popover"]')`,
    'EPUB Discard closes popover',
  );
  const epubThirdPoints = await textPoints(page, 'Filler paragraph 3');
  await page.drag(epubThirdPoints.start, epubThirdPoints.end);
  await page.waitFor(
    `document.querySelector('[data-testid="selection-popover"]')?.dataset.popoverMode === 'create'`,
    'EPUB create popover for third filler passage',
  );
  await page.clickButton('Add Note');
  await page.waitFor(
    `document.querySelector('[data-testid="popover-note-input"]')?.closest('[inert]') === null`,
    'EPUB note input open on third passage',
  );
  const epubNextDraft = await page.evaluate(
    `document.querySelector('[data-testid="popover-note-input"]')?.value`,
  );
  assert(
    epubNextDraft === '',
    `EPUB Add Note after Discard must start empty, got ${JSON.stringify(epubNextDraft)}`,
  );
  await page.press('Escape');
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="selection-popover"]')`,
    'Esc closes EPUB popover after verifying empty field',
  );
  await page.evaluate(`${frameDocument}?.getSelection?.()?.removeAllRanges()`);
  await page.waitFor(`!(${excerptEnabled})`, 'EPUB iframe selection cleared after click-away flow');

  // Readers know chapters by title: no row names a chapter file.
  await page.showSidebarTab('Highlights & Notes');
  const locations = await page.waitFor(
    `(() => {
      const labels = [...${visibleViewer}.querySelectorAll('[data-testid="annotation-location"]')].map((e) => e.textContent);
      return labels.length === 4 ? labels : null;
    })()`,
    'EPUB annotation locations',
  );
  assert(
    locations.every((label) => !/\.x?html/i.test(label)),
    `EPUB rows name chapters, not files: ${locations.join(', ')}`,
  );
  await page.hideSidebar();

  // EPUB underlines must render a single colored bottom line without a 4-sided box,
  // update color across Light/Sepia/Dark themes, and remain clickable to reopen the popover (#223).
  await page.waitForReaderLayout();
  const underlinePoints = await textPoints(page, 'Filler paragraph 3');
  await page.drag(underlinePoints.start, underlinePoints.end);
  await page.waitFor(
    `document.querySelector('[data-testid="selection-popover"]')?.dataset.popoverMode === 'create'`,
    'EPUB create popover before creating underline',
  );
  await page.evaluate(`document.querySelector('[data-testid="popover-underline"]')?.click()`);
  const probeUnderline = (expectedStroke) => `(() => {
    const group = ${visibleHost}?.querySelector('g.epub-underline[data-annotation-id]');
    if (!group) return null;
    const rect = group.querySelector('rect');
    const line = group.querySelector('line');
    if (!rect || !line) return null;
    const rectStyle = getComputedStyle(rect);
    const lineStyle = getComputedStyle(line);
    const rectBox = rect.getBoundingClientRect();
    const state = {
      rectStroke: rectStyle.stroke,
      rectFill: rectStyle.fill,
      rectHeight: rectBox.height,
      lineStroke: lineStyle.stroke,
      lineWidth: lineStyle.strokeWidth,
      lineOpacity: lineStyle.strokeOpacity,
    };
    return state.lineStroke === ${JSON.stringify(expectedStroke)} ? state : null;
  })()`;
  const yellowUnderline = await page.waitFor(
    probeUnderline('rgb(253, 224, 71)'),
    'EPUB underline SVG to paint a yellow bottom line without a rect border',
  );
  assert(
    yellowUnderline.rectStroke === 'none' &&
      yellowUnderline.rectFill === 'none' &&
      yellowUnderline.rectHeight > 4 &&
      yellowUnderline.lineStroke === 'rgb(253, 224, 71)' &&
      yellowUnderline.lineWidth === '2px' &&
      yellowUnderline.lineOpacity === '1',
    `unexpected initial EPUB underline styles: ${JSON.stringify(yellowUnderline)}`,
  );

  // Clicking the middle of the underlined text must still open the edit popover.
  const underlineMid = {
    x: (underlinePoints.start.x + underlinePoints.end.x) / 2,
    y: underlinePoints.start.y,
  };
  await page.click(underlineMid);
  await page.waitFor(
    `document.querySelector('[data-testid="selection-popover"]')?.dataset.popoverMode === 'edit'`,
    'clicking EPUB underlined passage opens edit popover',
  );
  await page.clickButton('Blue highlight');
  const blueUnderline = await page.waitFor(
    probeUnderline('rgb(147, 197, 253)'),
    'EPUB underline color change to blue (#93c5fd)',
  );
  assert(
    blueUnderline.rectStroke === 'none' &&
      blueUnderline.lineStroke === 'rgb(147, 197, 253)' &&
      blueUnderline.lineWidth === '2px',
    `unexpected recolored EPUB underline styles: ${JSON.stringify(blueUnderline)}`,
  );
  await page.evaluate(
    `document.querySelector('[data-testid="selection-popover"] [data-popover-control]')?.focus()`,
  );
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="selection-popover"]')`,
    'Esc closes underline edit popover',
  );

  // Underline stroke stays colored (never hardcoded black) in Light, Sepia, and Dark themes.
  await page.clickButton('Reading appearance');
  await page.waitFor(
    `document.querySelector('[data-testid="appearance-popover"]')`,
    'appearance popover for underline theme verification',
  );
  for (const theme of ['Light', 'Sepia', 'Dark']) {
    await page.clickButton(theme);
    await page.waitFor(
      `${visibleViewer}.dataset.resolvedTheme === '${theme.toLowerCase()}'`,
      `EPUB ${theme} theme for underline verification`,
    );
    const themedUnderline = await page.waitFor(
      probeUnderline('rgb(147, 197, 253)'),
      `EPUB blue underline in ${theme} theme`,
    );
    assert(
      themedUnderline.rectStroke === 'none' &&
        themedUnderline.lineStroke === 'rgb(147, 197, 253)' &&
        themedUnderline.lineWidth === '2px',
      `unexpected EPUB underline styles in ${theme} theme: ${JSON.stringify(themedUnderline)}`,
    );
  }
  await page.clickButton('Auto');
  await page.waitFor(
    `${visibleViewer}.dataset.resolvedTheme === 'light'`,
    'Auto theme restored after underline check',
  );
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="appearance-popover"]')`,
    'appearance popover closed after underline check',
  );

  // Clean up the temporary underline so downstream state stays pristine.
  await page.click(underlineMid);
  await page.waitFor(
    `document.querySelector('[data-testid="selection-popover"]')?.dataset.popoverMode === 'edit'`,
    'reopen underline popover to remove temporary underline',
  );
  await page.clickButton('Delete Highlight');
  await page.waitFor(
    `!${visibleHost}?.querySelector('g.epub-underline[data-annotation-id]')`,
    'temporary EPUB underline removed',
  );

  // Recent leaves the chapter file out of an EPUB's resume line (#52 adds a percentage).
  await page.clickButton('Recent documents');
  const resume = await page.waitFor(
    `[...document.querySelectorAll('[data-testid="recent-documents-menu"] [data-testid="recent-document-item"]')].filter((b) => b.dataset.documentFormat === 'epub').map((b) => b.textContent).join(' | ') || null`,
    'the EPUB in Recent documents',
  );
  assert(!/\.x?html/i.test(resume), `Recent names no chapter file: ${resume}`);
  await page.clickButton('Recent documents');
  await page.waitFor(
    `!document.querySelector('[data-testid="recent-documents-menu"]')`,
    'Recent documents to close',
  );

  // Back-to-back jumps: the newer one wins. epub.js resolves the older display as soon
  // as the newer one replaces it, and the older jump must not be re-issued over it (#41).
  await page.showSidebarTab('Table of Contents');
  await page.evaluate(`(() => {
    const items = [...document.querySelectorAll('[role="treeitem"]')];
    const jump = (label) => items.find((item) => item.getAttribute('aria-label') === label)?.click();
    jump('One');
    jump('Two');
  })()`);
  await page.waitFor(chapterIs('Chapter Two'), 'the newer of two back-to-back jumps to win');
  await page.hideSidebar();

  // A resize that lands while a jump is in flight must not undo it or leave the viewport
  // blank. epub.js clears its views on resize and re-displays `location.start.cfi`;
  // forcing a resize right as the return jump starts reproduces the overlap (#41).
  await page.showSidebarTab('Table of Contents');
  await page.clickTreeItem('One');
  await page.waitFor(chapterIs('Chapter One'), 'EPUB jump to Chapter One before the resize');
  await page.hideSidebar();
  await page.clickButton('Return to previous location');
  await page.evaluate(`(() => {
    const host = ${visibleHost};
    setTimeout(() => {
      host.style.width = '420px';
      host.getBoundingClientRect();
      window.dispatchEvent(new Event('resize'));
    }, 0);
  })()`);
  await page.waitFor(chapterIs('Chapter Two'), 'a resize during a jump not to undo it');
  await page.evaluate(`(${visibleHost}).style.width = ''`);
  await page.waitFor(
    `${visibleHost}.getBoundingClientRect().width > 420`,
    'the resized page area to return to its width',
  );
  await page.waitFor(chapterIs('Chapter Two'), 'restoring width after jump to keep Chapter Two');

  // An in-chapter jump must return to where it started even if a resize lands on the
  // return: epub.js re-displays its last reported location, which is now an anchor in
  // this same chapter, and a section check cannot tell the two positions apart (#41).
  const scrollerTop = `${visibleHost}.querySelector('.epub-container')?.scrollTop ?? 0`;
  await page.showSidebarTab('Table of Contents');
  await page.clickTreeItem('One');
  await page.waitFor(
    chapterIs('Chapter One'),
    'EPUB jump to Chapter One before the in-chapter return',
  );
  const originTop = await page.evaluate(scrollerTop);
  await page.expandTreeItem('One');
  await page.clickTreeItem('Section 1.1');
  await page.waitFor(
    `(${scrollerTop}) > ${originTop + 200}`,
    'the in-chapter jump to move down the chapter',
  );
  await page.hideSidebar();
  await page.clickButton('Return to previous location');
  await page.evaluate(`(() => {
    const host = ${visibleHost};
    setTimeout(() => {
      host.style.width = '420px';
      host.getBoundingClientRect();
      window.dispatchEvent(new Event('resize'));
    }, 0);
  })()`);
  await page.waitFor(
    `(${scrollerTop}) < ${originTop + 200}`,
    'an in-chapter return to survive a resize',
  );
  await page.evaluate(`(${visibleHost}).style.width = ''`);

  await focusModeFlow(page, visibleViewer);
}

/** Where the first line of text on the current page sits in the window. */
const firstLineTop = `(() => {
  const host = ${visibleHost};
  const view = host?.querySelector('iframe');
  const book = view?.contentDocument;
  if (!book?.body) return null;
  const shown = host.getBoundingClientRect();
  const outer = view.getBoundingClientRect();
  let top = Infinity;
  const walker = book.createTreeWalker(book.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.data.trim()) continue;
    const range = book.createRange();
    range.selectNodeContents(node);
    for (const r of range.getClientRects()) {
      const left = outer.left + r.left;
      if (r.width === 0 || left < shown.left || left >= shown.right) continue;
      top = Math.min(top, outer.top + r.top);
    }
  }
  return Number.isFinite(top) ? top : null;
})()`;

/** A short stretch of the first line on the current page, for a real drag. */
const firstLineWords = `(() => {
  const host = ${visibleHost};
  const view = host?.querySelector('iframe');
  const book = view?.contentDocument;
  if (!book?.body) return null;
  const shown = host.getBoundingClientRect();
  const outer = view.getBoundingClientRect();
  const walker = book.createTreeWalker(book.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.data.trim().length < 8) continue;
    const range = book.createRange();
    range.selectNodeContents(node);
    for (const r of range.getClientRects()) {
      const left = outer.left + r.left;
      if (r.width < 80 || left < shown.left || left + r.width > shown.right) continue;
      const y = outer.top + r.top + r.height / 2;
      return { start: { x: left + 2, y }, end: { x: left + Math.min(r.width - 2, 140), y } };
    }
  }
  return null;
})()`;

/** Flips "Focus mode uses full screen", which sits at the end of the Aa popover. */
async function toggleFocusFullScreen(page) {
  await page.clickButton('Reading appearance');
  const reveal = (name) =>
    page.evaluate(`[...document.querySelectorAll('[data-testid="appearance-popover"] button')]
      .find((b) => b.getAttribute('aria-label') === ${JSON.stringify(name)} || b.textContent.trim() === ${JSON.stringify(name)})
      ?.scrollIntoView({ block: 'center' })`);
  await reveal('Customize');
  await page.clickButton('Customize');
  await page.waitFor(
    `!document.querySelector('[data-testid="focus-full-screen-switch"]')?.closest('[inert]')`,
    'Customize to open',
  );
  // The disclosure animates open; scroll once it has its height.
  await new Promise((done) => setTimeout(done, 300));
  await reveal('Focus mode uses full screen');
  await page.clickButton('Focus mode uses full screen');
}

/** Focus mode keeps the chrome off the text (#45). */
async function focusModeFlow(page, visibleViewer) {
  const toolbar = `document.querySelector('[data-testid="unified-toolbar"]')`;
  await page.clickButton('Single page');
  await page.waitFor(`${visibleViewer}.dataset.readingMode === 'paged'`, 'single-page mode');
  // A continuation page, where the text starts right at the top margin.
  await page.evaluate(`${visibleHost}.focus()`);
  await page.press('End');
  await page.waitFor(firstLineTop, 'text on the last page of the chapter');

  await page.enterFocusMode(visibleHost);
  await page.waitFor(
    `getComputedStyle(${visibleViewer}.querySelector('[data-testid="epub-page-area"]')).paddingTop === '48px'`,
    'the toolbar band as the top margin',
  );
  const toolbarBottom = await page.evaluate(`${toolbar}.getBoundingClientRect().height`);
  const top = await page.waitFor(
    `(() => { const top = ${firstLineTop}; return top !== null && top >= ${toolbarBottom} ? top : null; })()`,
    `the first line below the ${toolbarBottom} px toolbar`,
  );
  console.log(`     epub: focus mode, first line at ${top.toFixed(0)} px`);

  // A page turn shows on the page; the toolbar stays away.
  await page.press('ArrowRight');
  await page.assertToolbarStaysHidden('ArrowRight in EPUB focus mode');

  // Esc inside the chapter: the selection's popover first, then focus mode.
  const words = await page.waitFor(firstLineWords, 'a line of text on the page');
  await page.drag(words.start, words.end);
  await page.waitFor(
    `document.querySelector('[data-testid="selection-popover"]')`,
    'the selection popover in focus mode',
  );
  await page.waitFor(
    `document.activeElement === ${visibleHost}.querySelector('iframe')`,
    'focus inside the chapter after selecting',
  );
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="selection-popover"]')`,
    'Esc in the chapter to close the popover',
  );
  assert(await page.inFocusMode(), 'the first Esc only closes the popover');
  // Click back into the text, so the next Esc also starts inside the chapter.
  await page.click(words.start);
  await page.waitFor(
    `document.activeElement === ${visibleHost}.querySelector('iframe')`,
    'focus back inside the chapter',
  );
  await page.press('Escape');
  await page.waitFor(`!(${toolbar}.dataset.immersive)`, 'Esc in the chapter to leave focus mode');

  // "Focus mode uses full screen" ties the two together.
  await toggleFocusFullScreen(page);
  await page.waitFor(
    `document.querySelector('[data-testid="focus-full-screen-switch"]')?.getAttribute('aria-checked') === 'true'`,
    'the full-screen preference on',
  );
  await page.press('Escape');
  await page.waitFor(`!document.querySelector('[data-testid="appearance-popover"]')`, 'Aa closed');
  await page.clickButton('Enter focus mode');
  await page.waitFor('document.fullscreenElement !== null', 'focus mode to enter full screen');
  // The window changed size under the pointer; bring the toolbar back from the top edge.
  await page.mouse('mouseMoved', 200, 2);
  await page.clickButton('Exit focus mode');
  await page.waitFor('document.fullscreenElement === null', 'leaving focus mode to leave it');
  assert(!(await page.inFocusMode()), 'focus mode off');
  await toggleFocusFullScreen(page);
  await page.press('Escape');

  // Shared-XHTML EPUB fixture (#125, #256): four chapters (plus a nested section) in one
  // XHTML file targeted by `#fragment` TOC entries must drive excerpt attribution, toolbar
  // subtitle, Contents active marker, bookmarks, Highlights & Notes groups, search result
  // titles, chapter-scoped footer/scrubber progress, and chapter navigation (`⌥↓`/`⌥↑`/`Home`/`End`).
  const ALT = 1;
  const sharedTitle = `document.querySelector('[data-testid="unified-toolbar"] [data-testid="reader-toolbar-title"]')?.dataset.documentStem === 'sample-shared-xhtml'`;
  await page.openUntil(`${visibleHost} && ${sharedTitle}`, 'the shared-XHTML EPUB');
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="reader-toolbar-title"]')?.textContent === 'Shared Chapters Fixture'`,
    'shared-XHTML EPUB metadata title',
  );
  await page.waitFor(chapterIs('Chapter One: Arrival'), 'shared-XHTML chapters to render');
  await page.waitFor(chapterNamed('Chapter One: Arrival'), 'shared-XHTML subtitle Chapter One');
  await page.waitFor(
    `/^Chapter 1 of 4, \\d+%$/.test(${visibleViewer}?.querySelector('[role="slider"]')?.getAttribute('aria-valuetext') ?? '')`,
    'shared-XHTML scrubber Chapter 1 of 4',
  );
  await page.waitFor(
    `${visibleViewer}?.querySelectorAll('[data-testid="progress-scrubber-tick"]').length === 3`,
    'shared-XHTML scrubber has 3 chapter ticks',
  );

  // Ensure MindMap is visible so card faces can be verified directly.
  const mindmapClosed = await page.evaluate(
    `document.getElementById('mindmap').getBoundingClientRect().width === 0`,
  );
  if (mindmapClosed) await page.clickButton('Show MindMap');

  await excerpt(page, 'Arrival harbor passage');

  // Next Chapter (`⌥↓`) moves within the shared file from Chapter One to Chapter Two.
  await page.press('ArrowDown', 'ArrowDown', ALT);
  await page.waitFor(chapterNamed('Chapter Two: Departure'), '⌥↓ to move to Chapter Two');
  await page.waitFor(
    `/^Chapter 2 of 4, \\d+%$/.test(${visibleViewer}?.querySelector('[role="slider"]')?.getAttribute('aria-valuetext') ?? '')`,
    'shared-XHTML scrubber Chapter 2 of 4 after ⌥↓',
  );
  await page.waitForReaderLayout();
  await excerpt(page, 'Departure voyage passage');

  const sharedSources = await page.evaluate(`(() => {
    const cards = [...document.querySelectorAll('.react-flow__node')];
    const describe = (needle) => {
      const node = cards.find((card) => card.textContent?.includes(needle));
      if (!node) return null;
      return {
        source: node.querySelector('[data-testid="card-source-attribution"]')?.textContent ?? null,
        jumpLabel:
          node.querySelector('button[aria-label^="Jump to source of"]')?.getAttribute('aria-label') ??
          null,
      };
    };
    return {
      arrival: describe('Arrival harbor passage'),
      departure: describe('Departure voyage passage'),
    };
  })()`);
  assert(
    sharedSources.arrival?.source === 'Shared Chapters Fixture · Chapter One: Arrival' &&
      sharedSources.arrival.jumpLabel ===
        'Jump to source of Arrival harbor passage (Shared Chapters Fixture · Chapter One: Arrival)',
    `unexpected Chapter One attribution in shared-XHTML EPUB: ${JSON.stringify(sharedSources.arrival)}`,
  );
  assert(
    sharedSources.departure?.source === 'Shared Chapters Fixture · Chapter Two: Departure' &&
      sharedSources.departure.jumpLabel ===
        'Jump to source of Departure voyage passage (Shared Chapters Fixture · Chapter Two: Departure)',
    `unexpected Chapter Two attribution in shared-XHTML EPUB: ${JSON.stringify(sharedSources.departure)}`,
  );

  // Open Inspector on the second chapter's card (selected by the second excerpt) and verify its source.
  const inspectorClosed = await page.evaluate(
    `document.getElementById('inspector').getBoundingClientRect().width === 0`,
  );
  if (inspectorClosed) await page.clickButton('Show inspector');
  await page.waitFor(
    `document.querySelector('[data-testid="inspector-excerpt-source"]')?.textContent === 'Shared Chapters Fixture · Chapter Two: Departure'`,
    'Inspector to show Chapter Two: Departure for shared-XHTML excerpt',
  );
  const sharedInspectorJump = await page.evaluate(
    `document.querySelector('[data-testid="inspector-excerpt-row"] button')?.getAttribute('aria-label')`,
  );
  assert(
    sharedInspectorJump ===
      'Jump to this excerpt (Shared Chapters Fixture · Chapter Two: Departure)',
    `unexpected Inspector jump label for shared-XHTML EPUB: ${sharedInspectorJump}`,
  );

  // Hide MindMap and Inspector so the reader has full width for Two Pages chapter checks (#256).
  await page.clickButton('Hide inspector');
  await page.clickButton('Hide MindMap');
  await page.clickButton('Two pages');
  await page.waitFor(
    `${visibleViewer}?.dataset.readingMode === 'spread' && Number(${visibleViewer}?.dataset.columns) === 2`,
    'Two Pages spread mode for shared-XHTML #256',
  );

  // Select Chapter Three in Contents and verify subtitle, aria-current, scrubber, and chapter-scoped pages left.
  await page.showSidebarTab('Table of Contents');
  await page.clickTreeItem('Chapter Three: Crossing');
  await page.waitFor(chapterNamed('Chapter Three: Crossing'), 'subtitle to show Chapter Three');
  await page.waitFor(
    `${visibleViewer}?.querySelector('[data-testid="reader-toc"] [aria-current="location"]')?.getAttribute('aria-label') === 'Chapter Three: Crossing'`,
    'Contents aria-current to mark Chapter Three',
  );
  await page.waitFor(
    `/^Chapter 3 of 4, \\d+%$/.test(${visibleViewer}?.querySelector('[role="slider"]')?.getAttribute('aria-valuetext') ?? '')`,
    'scrubber aria-valuetext to say Chapter 3 of 4',
  );

  // Ensure the footer readout is on "remaining" so we can verify chapter-scoped page counts.
  await page.evaluate(`(() => {
    const readout = ${visibleViewer}?.querySelector('[data-testid="reader-footer-readout"]');
    for (let i = 0; i < 4 && readout && readout.getAttribute('data-readout') !== 'remaining'; i += 1) {
      readout.click();
    }
  })()`);
  const ch3Remaining = await page.evaluate(
    `${visibleViewer}?.querySelector('[data-testid="reader-footer-readout"]')?.textContent ?? ''`,
  );
  const ch3PagesLeftMatch = /(\d+) pages? left in chapter/.exec(ch3Remaining);
  assert(
    ch3PagesLeftMatch !== null && Number(ch3PagesLeftMatch[1]) < 12,
    `expected Chapter Three pages left to count only Chapter Three (not the rest of the file), got: ${ch3Remaining}`,
  );

  // Bookmark in Chapter Three must be labelled under Chapter Three.
  await page.evaluate(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="toggle-bookmark-button"]')?.click()`,
  );
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="toggle-bookmark-button"]')?.getAttribute('aria-pressed') === 'true'`,
    'Chapter Three bookmark pressed',
  );
  await page.showSidebarTab('Bookmarks');
  await page.waitFor(
    `[...${visibleViewer}.querySelectorAll('[data-testid="bookmark-label"]')].some((e) => e.textContent?.startsWith('Chapter Three: Crossing'))`,
    'Chapter Three bookmark label',
  );

  // Highlight a passage in Chapter Three and verify Highlights & Notes groups it under Chapter Three.
  await page.hideSidebar();
  await page.waitForReaderLayout();
  const ch3Points = await textPoints(page, 'Crossing passage begins');
  await page.drag(ch3Points.start, ch3Points.end);
  await page.clickButton('Yellow highlight');
  await page.showSidebarTab('Highlights & Notes');
  await page.waitFor(
    `(() => {
      const groups = [...${visibleViewer}.querySelectorAll('[data-testid="annotation-group"]')].map((e) => e.textContent?.trim());
      return (
        groups.includes('Chapter One: Arrival') &&
        groups.includes('Chapter Two: Departure') &&
        groups.includes('Chapter Three: Crossing') &&
        groups.indexOf('Chapter One: Arrival') < groups.indexOf('Chapter Two: Departure') &&
        groups.indexOf('Chapter Two: Departure') < groups.indexOf('Chapter Three: Crossing')
      );
    })()`,
    'Highlights & Notes to group Chapter One, Two, and Three separately in book order',
  );

  // Search results in shared-XHTML file must carry each match's chapter title.
  // The sidebar is already open, so search results take over its view automatically.
  await page.setInputValue('[data-testid="search-input"]', 'Landfall beacon passage');
  await page.waitFor(statusIs('1 of 1'), 'shared-XHTML search for Chapter Four passage');
  await page.waitFor(
    `${visibleViewer}?.querySelector('[data-testid="search-result-location"]')?.textContent === 'Chapter Four: Landfall'`,
    'search result in shared-XHTML to be titled Chapter Four: Landfall',
  );
  await page.leaveSearch();

  // Return to Chapter Three and page forward past Section 3.2: Open Sea; Contents must mark it.
  await page.showSidebarTab('Table of Contents');
  await page.clickTreeItem('Chapter Three: Crossing');
  await page.waitFor(chapterNamed('Chapter Three: Crossing'), 'back on Chapter Three');
  await page.waitForReaderLayout();
  // Return keyboard focus to the reader host so ArrowRight turns pages instead of navigating the TOC tree.
  await page.evaluate(`${visibleHost}?.focus()`);
  let sawOpenSea = false;
  for (let turn = 0; turn < 12; turn += 1) {
    await page.press('ArrowRight');
    await new Promise((resolve) => setTimeout(resolve, 250));
    const currentToc = await page.evaluate(
      `${visibleViewer}?.querySelector('[data-testid="reader-toc"] [aria-current="location"]')?.getAttribute('aria-label') ?? null`,
    );
    if (currentToc === 'Section 3.2: Open Sea') {
      sawOpenSea = true;
      break;
    }
  }
  assert(
    sawOpenSea,
    'expected Contents aria-current to advance to nested Section 3.2: Open Sea when paging past its heading',
  );

  // Home returns to start of Chapter Three; End moves to end of Chapter Three without entering Chapter Four.
  await page.hideSidebar();
  await page.press('Home');
  await page.waitFor(
    chapterNamed('Chapter Three: Crossing'),
    'Home to return to Chapter Three start',
  );
  await page.press('End');
  await page.waitFor(
    `(() => {
      const sub = document.querySelector('[data-testid="unified-toolbar"] [data-testid="reader-toolbar-subtitle"]')?.textContent ?? '';
      const slider = ${visibleViewer}?.querySelector('[role="slider"]')?.getAttribute('aria-valuetext') ?? '';
      return sub !== 'Chapter Four: Landfall' && /^Chapter 3 of 4, \\d+%$/.test(slider);
    })()`,
    'End to stay at end of Chapter Three without spilling into Chapter Four',
  );

  // ⌥↓ moves from Chapter Three to Chapter Four, and ⌥↑ returns to Chapter Three.
  await page.press('ArrowDown', 'ArrowDown', ALT);
  await page.waitFor(chapterNamed('Chapter Four: Landfall'), '⌥↓ to move to Chapter Four');
  await page.waitFor(
    `/^Chapter 4 of 4, \\d+%$/.test(${visibleViewer}?.querySelector('[role="slider"]')?.getAttribute('aria-valuetext') ?? '')`,
    'scrubber Chapter 4 of 4 after ⌥↓',
  );
  await page.press('ArrowUp', 'ArrowUp', ALT);
  await page.waitFor(chapterNamed('Chapter Three: Crossing'), '⌥↑ to return to Chapter Three');
  await page.waitFor(
    `/^Chapter 3 of 4, \\d+%$/.test(${visibleViewer}?.querySelector('[role="slider"]')?.getAttribute('aria-valuetext') ?? '')`,
    'scrubber Chapter 3 of 4 after ⌥↑',
  );

  // Two Pages relayout anchor stability (#255): toggling sidebar, MindMap, Focus Mode,
  // font size, window size, or Single Page must keep the reader's first paragraph on
  // screen and restore the exact spread (and saved reading position) when toggled back.
  const unevenTitle = `document.querySelector('[data-testid="unified-toolbar"] [data-testid="reader-toolbar-title"]')?.dataset.documentStem === 'sample-uneven'`;
  // `sample-uneven` was already opened while cycling to `sample-shared-xhtml`; activate its tab
  // directly (skipping `sample-protected.pdf`, which waits on a password prompt).
  const hasUnevenTab = await page.evaluate(
    `!!document.querySelector('[aria-label="Open documents"] [data-document-stem="sample-uneven"]')`,
  );
  if (hasUnevenTab) {
    await page.evaluate(
      `document.querySelector('[aria-label="Open documents"] [data-document-stem="sample-uneven"] [role="tab"]')?.click()`,
    );
    await page.waitFor(`${visibleHost} && ${unevenTitle}`, 'the uneven EPUB tab to activate');
  } else {
    await page.openUntil(`${visibleHost} && ${unevenTitle}`, 'the uneven EPUB for #255');
  }
  const inspectorStillOpen = await page.evaluate(
    `document.getElementById('inspector').getBoundingClientRect().width > 0`,
  );
  if (inspectorStillOpen) await page.clickButton('Hide inspector');
  const mindmapStillOpen = await page.evaluate(
    `document.getElementById('mindmap').getBoundingClientRect().width > 0`,
  );
  if (mindmapStillOpen) await page.clickButton('Hide MindMap');
  await page.clickButton('Two pages');
  await page.waitFor(
    `${visibleViewer}?.dataset.readingMode === 'spread' && Number(${visibleViewer}?.dataset.columns) === 2`,
    'Two Pages spread mode for #255',
  );
  await page.showSidebarTab('Table of Contents');
  await page.clickTreeItem('Chapter Three');
  await page.waitFor(chapterIs('Chapter Three'), 'Chapter Three of sample-uneven.epub');
  await page.hideSidebar();
  await page.waitForReaderLayout();

  const readVisibleParagraphs = async () =>
    page.evaluate(`(() => {
      const host = ${visibleHost};
      const container = host?.querySelector('.epub-container');
      const iframe = host?.querySelector('iframe');
      const doc = iframe?.contentDocument;
      if (!container || !iframe || !doc) return { all: [], firstStarting: null };
      const cRect = container.getBoundingClientRect();
      const iRect = iframe.getBoundingClientRect();
      const all = [];
      let firstStarting = null;
      for (const p of doc.querySelectorAll('p')) {
        const r = p.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        const left = iRect.left + r.left;
        const right = iRect.left + r.right;
        const top = iRect.top + r.top;
        const bottom = iRect.top + r.bottom;
        if (
          right > cRect.left + 2 &&
          left < cRect.right - 2 &&
          bottom > cRect.top + 2 &&
          top < cRect.bottom - 2
        ) {
          const text = (p.textContent ?? '').trim();
          if (!text) continue;
          all.push(text);
          if (firstStarting === null && left >= cRect.left - 2) {
            firstStarting = text;
          }
        }
      }
      return { all, firstStarting };
    })()`);

  // Turn four spreads forward into Chapter Three so the reader is mid-chapter.
  for (let turn = 0; turn < 4; turn += 1) {
    const before = await page.evaluate(`${scroller}?.scrollLeft ?? 0`);
    await page.press('ArrowRight');
    await page.waitFor(
      `(${scroller}?.scrollLeft ?? 0) > ${before}`,
      `Two Pages turn ${turn + 1} into Chapter Three`,
    );
  }
  await page.waitForReaderLayout();

  const initialSpread = await readVisibleParagraphs();
  const anchorParagraph = initialSpread.firstStarting ?? initialSpread.all[0];
  assert(
    typeof anchorParagraph === 'string' && /^Paragraph \d+ of Chapter Three/.test(anchorParagraph),
    `expected numbered Chapter Three paragraph after 4 turns, got: ${JSON.stringify(initialSpread)}`,
  );

  const expectAnchorOnScreen = async (label) => {
    await page.waitForReaderLayout();
    const current = await readVisibleParagraphs();
    assert(
      current.all.includes(anchorParagraph),
      `${label}: expected "${anchorParagraph}" to remain on screen, got ${JSON.stringify(current.all.slice(0, 4))}`,
    );
    return current;
  };

  const expectOriginalSpreadRestored = async (label) => {
    const current = await expectAnchorOnScreen(label);
    assert(
      current.firstStarting === anchorParagraph,
      `${label}: expected original spread starting at "${anchorParagraph}", got "${current.firstStarting}"`,
    );
  };

  // 1. Toggle the sidebar three full round trips.
  for (let trip = 1; trip <= 3; trip += 1) {
    await page.showSidebarTab('Table of Contents');
    await expectAnchorOnScreen(`sidebar open #${trip}`);
    await page.hideSidebar();
    await expectOriginalSpreadRestored(`sidebar close #${trip}`);
  }

  // 2. Toggle MindMap and Inspector on and off.
  await page.clickButton('Show MindMap');
  await expectAnchorOnScreen('MindMap open');
  await page.clickButton('Hide MindMap');
  await expectOriginalSpreadRestored('MindMap close');
  await page.clickButton('Show inspector');
  await expectAnchorOnScreen('Inspector open');
  await page.clickButton('Hide inspector');
  await expectOriginalSpreadRestored('Inspector close');

  // 3. Enter and exit Focus Mode.
  await page.clickButton('Enter focus mode');
  await expectAnchorOnScreen('Focus Mode on');
  await page.mouse('mouseMoved', 200, 2);
  await page.clickButton('Exit focus mode');
  await expectOriginalSpreadRestored('Focus Mode off');

  // 4. Bigger Text then Smaller Text.
  await page.clickButton('Reading appearance');
  await page.waitFor(
    `document.querySelector('[data-testid="appearance-popover"]')`,
    'appearance popover for #255',
  );
  await page.clickButton('Increase font size');
  await expectAnchorOnScreen('Bigger Text');
  await page.clickButton('Decrease font size');
  await expectOriginalSpreadRestored('Smaller Text back to original');
  await page.press('Escape');

  // 5. Window resize narrower and back.
  await page.setViewport(1120, 820);
  await expectAnchorOnScreen('window resize narrower');
  await page.resetViewport();
  await expectOriginalSpreadRestored('window resize restored');

  // 6. Two Pages -> Single Page -> Two Pages.
  await page.clickButton('Single page');
  await page.waitFor(`${visibleViewer}?.dataset.readingMode === 'paged'`, 'Single Page for #255');
  await expectAnchorOnScreen('Two Pages -> Single Page');
  await page.clickButton('Two pages');
  await page.waitFor(
    `${visibleViewer}?.dataset.readingMode === 'spread' && Number(${visibleViewer}?.dataset.columns) === 2`,
    'back to Two Pages for #255',
  );
  await expectOriginalSpreadRestored('Single Page -> Two Pages');

  // 7. Saved reading position survives closing and reopening the tab after relayouts.
  await new Promise((resolve) => setTimeout(resolve, 600));
  await page.evaluate(
    `document.querySelector('[aria-label="Open documents"] [data-document-stem="sample-uneven"] button[aria-label^="Close"]')?.click()`,
  );
  await page.waitFor(`!(${unevenTitle})`, 'sample-uneven tab to close');
  await page.clickButton('Recent documents');
  await page.waitFor(
    `!!document.querySelector('[data-testid="recent-documents-menu"] [data-testid="recent-document-item"][data-document-stem="sample-uneven"]')`,
    'sample-uneven in Recent documents',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="recent-documents-menu"] [data-testid="recent-document-item"][data-document-stem="sample-uneven"]')?.click()`,
  );
  await page.waitFor(`${visibleHost} && ${unevenTitle}`, 'sample-uneven reopened');
  await page.waitFor(chapterIs('Chapter Three'), 'sample-uneven reopened in Chapter Three');
  await expectOriginalSpreadRestored('reopened tab at saved reading anchor');

  // ---- Issues #257, #251, #252, #237: typography, dark figures, wide tables, damaged/DRM EPUBs ----
  await epubPolishFlow(page);
}

/** Builds a valid 16x16 transparent RGBA PNG with a black horizontal stroke in the middle (#251). */
function buildTransparentBlackStrokePng() {
  const width = 16;
  const height = 16;
  const rows = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 4);
    row[0] = 0; // filter: None
    for (let x = 0; x < width; x += 1) {
      const off = 1 + x * 4;
      if (y >= 6 && y <= 9) {
        row[off] = 0;
        row[off + 1] = 0;
        row[off + 2] = 0;
        row[off + 3] = 255; // opaque black ink
      }
    }
    rows.push(row);
  }
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = deflateSync(Buffer.concat(rows));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildCustomEpubBase64({
  id,
  title,
  headExtra = '',
  bodyHtml,
  extraEntries = [],
  direction,
  lang = 'en',
}) {
  const manifestExtras = extraEntries
    .filter((entry) => entry.manifestId)
    .map(
      (entry) =>
        `    <item id="${entry.manifestId}" href="${entry.manifestHref}" media-type="${entry.mediaType}"/>`,
    )
    .join('\n');
  const spineDirAttr = direction ? ` page-progression-direction="${direction}"` : '';
  const htmlDirAttr = direction ? ` dir="${direction}"` : '';
  const containerXml = `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;
  const contentOpf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">${id}</dc:identifier>
    <dc:title>${title}</dc:title>
    <dc:language>${lang}</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
${manifestExtras}
  </manifest>
  <spine${spineDirAttr}>
    <itemref idref="ch1"/>
  </spine>
</package>`;
  const nav = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"${htmlDirAttr}>
<head><title>Contents</title></head>
<body><nav epub:type="toc"><ol><li><a href="ch1.xhtml">${title}</a></li></ol></nav></body>
</html>`;
  const ch1 = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"${htmlDirAttr}>
<head><title>${title}</title>${headExtra}</head>
<body>${bodyHtml}</body>
</html>`;
  const entries = [
    { name: 'mimetype', content: 'application/epub+zip' },
    { name: 'META-INF/container.xml', content: containerXml },
    { name: 'OEBPS/content.opf', content: contentOpf },
    { name: 'OEBPS/nav.xhtml', content: nav },
    { name: 'OEBPS/ch1.xhtml', content: ch1 },
    ...extraEntries.map((entry) => ({ name: entry.name, content: entry.content })),
  ];
  return buildUncompressedZip(entries).toString('base64');
}

async function epubPolishFlow(page) {
  const visibleViewer = `[...document.querySelectorAll('[data-testid="epub-viewer"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;

  // 1. Issue #257 (pt/px/rem + 62.5% root scaling & Justify off) + Issue #251 (Dark transparent figures).
  const transparentPng = buildTransparentBlackStrokePng();
  const typographyAndFiguresEpub = buildCustomEpubBase64({
    id: 'epub-polish-typo-fig',
    title: 'Typography And Figures',
    headExtra: `<style>
      html { font-size: 62.5%; }
      h1 { font-size: 24pt; }
      p.rem-para { font-size: 1.6rem; text-align: justify; }
      p.pt-para { font-size: 12pt; text-align: justify; }
      p.px-para { font-size: 15px; }
      p.center { text-align: center; }
      p.right { text-align: right; }
    </style>`,
    bodyHtml: `
      <h1>Typography And Figures</h1>
      <p class="center" id="p-center">Centered Title Line</p>
      <p class="right" id="p-right">Epigraph Credit</p>
      <p class="unsized" id="p-unsized">Unsized body text paragraph.</p>
      <p class="rem-para" id="p-rem">Paragraph sized in rem units under a sixty-two point five percent root.</p>
      <p class="pt-para" id="p-pt">Paragraph sized in twelve point absolute units <small id="s-small">small note</small>.</p>
      <p class="px-para" id="p-px">Paragraph sized in fifteen pixel absolute units.</p>
      <figure>
        <img id="fig-png" src="equation.png" alt="black equation on transparent" width="64" height="64"/>
        <svg id="fig-svg" width="120" height="40" xmlns="http://www.w3.org/2000/svg">
          <rect x="4" y="4" width="112" height="32" fill="none" stroke="black" stroke-width="2"/>
          <text x="20" y="25">Input</text>
        </svg>
      </figure>
    `,
    extraEntries: [
      {
        name: 'OEBPS/equation.png',
        content: transparentPng,
        manifestId: 'eq-png',
        manifestHref: 'equation.png',
        mediaType: 'image/png',
      },
    ],
  });

  await dropBinaryFile(page, typographyAndFiguresEpub, 'typo-figures.epub', 'application/epub+zip');
  await page.waitFor(chapterIs('Typography And Figures'), 'typo-figures EPUB to render');
  await page.waitFor(
    `${frameDocument}?.getElementById('fig-png')?.naturalWidth === 16`,
    'transparent PNG figure to load',
  );
  await page.waitForReaderLayout();

  const readSizes = async () =>
    page.evaluate(`(() => {
      const doc = ${frameDocument};
      const px = (id) => parseFloat(getComputedStyle(doc.getElementById(id)).fontSize);
      return {
        h1: parseFloat(getComputedStyle(doc.querySelector('h1')).fontSize),
        unsized: px('p-unsized'),
        rem: px('p-rem'),
        pt: px('p-pt'),
        px: px('p-px'),
        small: px('s-small'),
      };
    })()`);

  const sizes100 = await readSizes();
  assert(
    Math.abs(sizes100.unsized - 16.8) < 0.6,
    `62.5% root unsized body must open near 16.8px, got ${JSON.stringify(sizes100)}`,
  );
  assert(
    Math.abs(sizes100.rem - 16) < 0.6 &&
      Math.abs(sizes100.pt - 16) < 0.6 &&
      Math.abs(sizes100.px - 15) < 0.6,
    `baseline rem/pt/px sizes at 100%: ${JSON.stringify(sizes100)}`,
  );

  // Increase font size twice (to 120%) and verify every unit scales by 1.2x.
  await page.clickButton('Reading appearance');
  await page.waitFor(
    `document.querySelector('[data-testid="appearance-popover"]')`,
    'appearance popover for #257',
  );
  await page.clickButton('Increase font size');
  await page.clickButton('Increase font size');
  await page.waitFor(
    `Math.abs(parseFloat(getComputedStyle(${frameDocument}.getElementById('p-pt')).fontSize) - ${(sizes100.pt * 1.2).toFixed(2)}) < 0.8`,
    'pt paragraph to scale to 120%',
  );
  const sizes120 = await readSizes();
  for (const key of ['h1', 'unsized', 'rem', 'pt', 'px', 'small']) {
    const ratio = sizes120[key] / sizes100[key];
    assert(
      Math.abs(ratio - 1.2) < 0.05,
      `expected ${key} to scale by 1.2x, got ${ratio.toFixed(3)} (${sizes100[key]} -> ${sizes120[key]})`,
    );
  }
  await page.clickButton('Decrease font size');
  await page.clickButton('Decrease font size');
  await page.waitFor(
    `Math.abs(parseFloat(getComputedStyle(${frameDocument}.getElementById('p-pt')).fontSize) - ${sizes100.pt.toFixed(2)}) < 0.8`,
    'pt paragraph to return to 100%',
  );

  // Customize -> turn Justify off and verify centered/right paragraphs keep their alignment.
  await page.clickButton('Customize');
  await page.waitFor(
    `document.querySelector('[data-testid="appearance-popover"]') && !document.querySelector('[data-testid="appearance-popover"] [inert]')`,
    'Customize view for Justify toggle',
  );
  await page.evaluate(`(() => {
    const sw = [...document.querySelectorAll('[data-testid="appearance-popover"] [role="switch"]')].find(
      (el) => el.getAttribute('aria-label')?.includes('Justify') || el.closest('label,div')?.textContent?.includes('Justify'),
    );
    sw?.click();
  })()`);
  await page.waitFor(
    `getComputedStyle(${frameDocument}.getElementById('p-pt')).textAlign === 'start'`,
    'justified paragraph to become ragged when Justify is off',
  );
  const alignments = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    return {
      center: getComputedStyle(doc.getElementById('p-center')).textAlign,
      right: getComputedStyle(doc.getElementById('p-right')).textAlign,
      pt: getComputedStyle(doc.getElementById('p-pt')).textAlign,
      rem: getComputedStyle(doc.getElementById('p-rem')).textAlign,
    };
  })()`);
  assert(
    alignments.center === 'center' &&
      alignments.right === 'right' &&
      alignments.pt === 'start' &&
      alignments.rem === 'start',
    `Justify off must preserve center/right while making justified ragged: ${JSON.stringify(alignments)}`,
  );
  // Restore Justify on and close popover.
  await page.evaluate(`(() => {
    const sw = [...document.querySelectorAll('[data-testid="appearance-popover"] [role="switch"]')].find(
      (el) => el.getAttribute('aria-label')?.includes('Justify') || el.closest('label,div')?.textContent?.includes('Justify'),
    );
    sw?.click();
  })()`);
  await page.press('Escape');

  // Issue #251: switch to Dark theme and verify transparent PNG + inline SVG get Light paper backing.
  await page.clickButton('Reading appearance');
  await page.waitFor(
    `document.querySelector('[data-testid="appearance-popover"]')`,
    'appearance popover for Dark theme #251',
  );
  await page.clickButton('Dark');
  await page.waitFor(
    `${visibleViewer}?.dataset.resolvedTheme === 'dark'`,
    'Dark theme active for #251',
  );
  const darkFigures = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const img = doc.getElementById('fig-png');
    const svg = doc.getElementById('fig-svg');
    return {
      pageBg: getComputedStyle(doc.body).backgroundColor,
      imgBg: getComputedStyle(img).backgroundColor,
      svgBg: getComputedStyle(svg).backgroundColor,
      svgColor: getComputedStyle(svg).color,
    };
  })()`);
  assert(
    darkFigures.pageBg === 'rgb(24, 24, 27)' &&
      darkFigures.imgBg === 'rgb(251, 250, 247)' &&
      darkFigures.svgBg === 'rgb(251, 250, 247)' &&
      darkFigures.svgColor === 'rgb(28, 25, 23)',
    `Dark theme must back transparent figures/SVG with Light paper: ${JSON.stringify(darkFigures)}`,
  );
  // Restore Light theme and verify transparent figures stay transparent in Light.
  await page.clickButton('Light');
  await page.waitFor(
    `${visibleViewer}?.dataset.resolvedTheme === 'light'`,
    'Light theme restored after #251',
  );
  const lightFigures = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    return {
      imgBg: getComputedStyle(doc.getElementById('fig-png')).backgroundColor,
      svgBg: getComputedStyle(doc.getElementById('fig-svg')).backgroundColor,
    };
  })()`);
  assert(
    lightFigures.imgBg === 'rgba(0, 0, 0, 0)' && lightFigures.svgBg === 'rgba(0, 0, 0, 0)',
    `Light theme figure backgrounds must stay unchanged: ${JSON.stringify(lightFigures)}`,
  );
  await page.press('Escape');

  // 2. Issue #252: Wide EPUB table contained in Two Pages & Single Page, scrollable, highlightable.
  const wideHeaderCells = Array.from(
    { length: 8 },
    (_, i) => `<th>Column_${i + 1}_Identifier</th>`,
  ).join('');
  const wideRowCells = Array.from(
    { length: 8 },
    (_, i) => `<td>r1c${i + 1}_identifier_value_0${i + 1}</td>`,
  ).join('');
  const wideTableEpub = buildCustomEpubBase64({
    id: 'epub-polish-wide-table',
    title: 'Wide Table Fixture',
    headExtra: `<style>
      table { border-collapse: collapse; }
      th, td { border: 1px solid #999; padding: 6px 10px; white-space: nowrap; }
    </style>`,
    bodyHtml: `
      <h1>Wide Table Fixture</h1>
      <p>Introductory paragraph before tables.</p>
      <table id="wide-table">
        <thead><tr>${wideHeaderCells}</tr></thead>
        <tbody><tr>${wideRowCells}</tr></tbody>
      </table>
      <table id="narrow-table">
        <thead><tr><th>A</th><th>B</th></tr></thead>
        <tbody><tr><td>One</td><td>Two</td></tr></tbody>
      </table>
    `,
  });

  await dropBinaryFile(page, wideTableEpub, 'wide-table.epub', 'application/epub+zip');
  await page.waitFor(chapterIs('Wide Table Fixture'), 'wide-table EPUB to render');
  await page.waitFor(
    `${frameDocument}?.getElementById('wide-table')?.getAttribute('data-synapse-wide-table') === 'true'`,
    'wide table to be contained in Two Pages',
  );
  await page.waitForReaderLayout();

  const twoPageTable = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const iframe = ${frame};
    const iRect = iframe.getBoundingClientRect();
    const wide = doc.getElementById('wide-table');
    const narrow = doc.getElementById('narrow-table');
    const container = ${scroller};
    const spine = ${visibleViewer}.querySelector('[data-testid="epub-spine"]');
    const readout = ${visibleViewer}.querySelector('[data-testid="reader-footer-readout"]')?.textContent ?? '';
    const wRect = wide.getBoundingClientRect();
    const sRect = spine?.getBoundingClientRect();
    return {
      wideAttr: wide.getAttribute('data-synapse-wide-table'),
      narrowAttr: narrow.getAttribute('data-synapse-wide-table'),
      narrowDisplay: getComputedStyle(narrow).display,
      wideClientWidth: wide.clientWidth,
      wideScrollWidth: wide.scrollWidth,
      wideRightViewport: iRect.left + wRect.right,
      spineCenterX: sRect ? sRect.left + sRect.width / 2 : null,
      containerScrollWidth: container?.scrollWidth ?? 0,
      containerClientWidth: container?.clientWidth ?? 0,
      readout,
    };
  })()`);
  assert(
    twoPageTable.wideAttr === 'true' &&
      twoPageTable.narrowAttr === null &&
      twoPageTable.narrowDisplay === 'table' &&
      twoPageTable.wideScrollWidth > twoPageTable.wideClientWidth + 100 &&
      (twoPageTable.spineCenterX === null ||
        twoPageTable.wideRightViewport <= twoPageTable.spineCenterX + 2) &&
      twoPageTable.containerScrollWidth <= twoPageTable.containerClientWidth + 2 &&
      (twoPageTable.readout.includes('Last page in chapter') ||
        twoPageTable.readout.includes('1 page left in chapter')),
    `Two Pages wide table containment failed: ${JSON.stringify(twoPageTable)}`,
  );

  // Scroll wide table sideways to column 8, select, and excerpt text inside the scrolled table.
  await page.evaluate(`(() => {
    const wide = ${frameDocument}.getElementById('wide-table');
    wide.scrollLeft = wide.scrollWidth;
  })()`);
  const scrolledPoints = await textPoints(page, 'r1c8_identifier_value_08');
  await page.drag(scrolledPoints.start, scrolledPoints.end);
  await page.waitFor(excerptEnabled, 'selecting scrolled wide-table cell to enable excerpting');
  await page.clickButton('Excerpt to MindMap');
  await page.waitFor(
    `document.querySelector('[aria-label^="Jump to source of r1c8_identifier_value_08 ("]')`,
    'card excerpted from horizontally scrolled wide table',
  );
  // Verify the highlight on column 8 is drawn inside the table bounds, and clips when scrolled back to column 1.
  await page.waitFor(
    `${visibleHost}.querySelectorAll('g[data-annotation-id] rect').length > 0`,
    'highlight on scrolled wide-table cell to draw',
  );
  await page.evaluate(`(() => {
    const wide = ${frameDocument}.getElementById('wide-table');
    wide.scrollLeft = 0;
  })()`);
  await page.waitFor(
    `${visibleHost}.querySelectorAll('g[data-annotation-id] rect').length === 0`,
    'highlight on scrolled-off column 8 to clip cleanly when scrolled back to column 1',
  );

  const mindmapOpenAfterExcerpt = await page.evaluate(
    `document.getElementById('mindmap').getBoundingClientRect().width > 0`,
  );
  if (mindmapOpenAfterExcerpt) {
    await page.clickButton('Hide MindMap');
  }
  await page.waitForReaderLayout();

  // Switch to Single Page and verify containment & no phantom pages.
  await page.clickButton('Single page');
  await page.waitFor(
    `${visibleViewer}?.dataset.readingMode === 'paged'`,
    'Single Page mode for wide table',
  );
  await page.waitFor(
    `${frameDocument}?.getElementById('wide-table')?.getAttribute('data-synapse-wide-table') === 'true'`,
    'wide table contained in Single Page',
  );
  await page.waitForReaderLayout();
  const singlePageTable = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const iframe = ${frame};
    const container = ${scroller};
    const wide = doc.getElementById('wide-table');
    const iRect = iframe.getBoundingClientRect();
    const cRect = container.getBoundingClientRect();
    const wRect = wide.getBoundingClientRect();
    return {
      wideScrollWidth: wide.scrollWidth,
      wideClientWidth: wide.clientWidth,
      fitsInsideContainer: iRect.left + wRect.right <= cRect.right + 2,
      containerScrollWidth: container?.scrollWidth ?? 0,
      containerClientWidth: container?.clientWidth ?? 0,
      readout: ${visibleViewer}.querySelector('[data-testid="reader-footer-readout"]')?.textContent ?? '',
    };
  })()`);
  assert(
    singlePageTable.wideScrollWidth > singlePageTable.wideClientWidth + 100 &&
      singlePageTable.fitsInsideContainer &&
      singlePageTable.containerScrollWidth <= singlePageTable.containerClientWidth + 2 &&
      singlePageTable.readout.includes('Last page in chapter'),
    `Single Page wide table containment failed: ${JSON.stringify(singlePageTable)}`,
  );

  // Switch to Scroll mode and verify wide-table override is removed.
  await page.clickButton('Scroll');
  await page.waitFor(
    `${visibleViewer}?.dataset.readingMode === 'scroll'`,
    'Scroll mode for wide table',
  );
  await page.waitFor(
    `${frameDocument}?.getElementById('wide-table')?.getAttribute('data-synapse-wide-table') === null`,
    'Scroll mode removes wide-table containment',
  );
  await page.clickButton('Two pages');
  await page.waitFor(
    `${visibleViewer}?.dataset.readingMode === 'spread'`,
    'restored Two Pages after wide table check',
  );

  // 2b. RTL wide table jump regression: jumping from rightmost edge to an offscreen
  // leftmost cell scrolls negative scrollLeft into view without turning the page (#252).
  const rtlHeaderCells = Array.from(
    { length: 8 },
    (_, i) => `<th>RTL_Col_${i + 1}_Header</th>`,
  ).join('');
  const rtlRowCells = Array.from(
    { length: 8 },
    (_, i) =>
      `<td id="rtl-cell-${i + 1}">${i === 7 ? 'rtl_c8_leftmost_cell' : `rtl_c${i + 1}_wide_value_0${i + 1}`}</td>`,
  ).join('');
  const rtlFiller = Array.from(
    { length: 30 },
    (_, i) =>
      `<p>فقرة عربية رقم ${i + 1} لملء صفحات متعددة بعد الجدول العريض حتى نتحقق من عدم حدوث قلب صفحة عند القفز.</p>`,
  ).join('\n');
  const rtlWideTableEpub = buildCustomEpubBase64({
    id: 'epub-polish-rtl-wide-table',
    title: 'RTL Wide Table Fixture',
    direction: 'rtl',
    lang: 'ar',
    headExtra: `<style>
      table { border-collapse: collapse; direction: rtl; }
      th, td { border: 1px solid #999; padding: 6px 10px; white-space: nowrap; }
    </style>`,
    bodyHtml: `
      <h1>RTL Wide Table Fixture</h1>
      <table id="rtl-wide-table" dir="rtl">
        <thead><tr>${rtlHeaderCells}</tr></thead>
        <tbody><tr>${rtlRowCells}</tr></tbody>
      </table>
      ${rtlFiller}
    `,
  });

  await dropBinaryFile(page, rtlWideTableEpub, 'rtl-wide-table.epub', 'application/epub+zip');
  await page.waitFor(chapterIs('RTL Wide Table Fixture'), 'RTL wide-table EPUB to render');
  await page.waitFor(
    `${frameDocument}?.getElementById('rtl-wide-table')?.getAttribute('data-synapse-wide-table') === 'true'`,
    'RTL wide table to be contained in Two Pages',
  );
  await page.waitForReaderLayout();

  // Scroll RTL wide table leftward (negative scrollLeft) to expose leftmost cell and excerpt it.
  await page.evaluate(`(() => {
    const wide = ${frameDocument}.getElementById('rtl-wide-table');
    wide.scrollLeft = -(wide.scrollWidth - wide.clientWidth);
  })()`);
  await page.waitFor(
    `(${frameDocument}?.getElementById('rtl-wide-table')?.scrollLeft ?? 0) < -50`,
    'RTL wide table to scroll into negative scrollLeft',
  );
  const rtlCellPoints = await textPoints(page, 'rtl_c8_leftmost_cell');
  await page.drag(rtlCellPoints.start, rtlCellPoints.end);
  await page.waitFor(excerptEnabled, 'selecting leftmost RTL table cell to enable excerpting');
  await page.clickButton('Excerpt to MindMap');
  await page.waitFor(
    `document.querySelector('[aria-label^="Jump to source of rtl_c8_leftmost_cell ("]')`,
    'card excerpted from leftmost RTL wide-table cell',
  );
  await page.waitForReaderLayout();

  // Scroll back to the rightmost edge (scrollLeft = 0) so the leftmost cell is offscreen left.
  await page.evaluate(`(() => {
    const wide = ${frameDocument}.getElementById('rtl-wide-table');
    wide.scrollLeft = 0;
  })()`);
  const beforeRtlJump = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const wide = doc.getElementById('rtl-wide-table');
    const cell = doc.getElementById('rtl-cell-8');
    const wRect = wide.getBoundingClientRect();
    const cRect = cell.getBoundingClientRect();
    return {
      tableScrollLeft: wide.scrollLeft,
      scrollerLeft: ${scroller}?.scrollLeft ?? 0,
      cellOffscreenLeft: cRect.right < wRect.left + 1,
    };
  })()`);
  assert(
    beforeRtlJump.tableScrollLeft === 0 && beforeRtlJump.cellOffscreenLeft,
    `expected leftmost RTL cell to start offscreen left at scrollLeft=0: ${JSON.stringify(beforeRtlJump)}`,
  );

  // Jump from the MindMap card back to the offscreen leftmost RTL table cell.
  await page.evaluate(
    `document.querySelector('[aria-label^="Jump to source of rtl_c8_leftmost_cell ("]').click()`,
  );
  await page.waitFor(
    `(() => {
      const doc = ${frameDocument};
      const wide = doc?.getElementById('rtl-wide-table');
      const cell = doc?.getElementById('rtl-cell-8');
      if (!wide || !cell) return false;
      const wRect = wide.getBoundingClientRect();
      const cRect = cell.getBoundingClientRect();
      return wide.scrollLeft < 0 && cRect.left >= wRect.left - 1 && cRect.right <= wRect.right + 1;
    })()`,
    'jumping to leftmost RTL wide-table cell to bring it into the table viewport',
  );
  const afterRtlJump = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const wide = doc.getElementById('rtl-wide-table');
    const cell = doc.getElementById('rtl-cell-8');
    const wRect = wide.getBoundingClientRect();
    const cRect = cell.getBoundingClientRect();
    return {
      tableScrollLeft: wide.scrollLeft,
      scrollerLeft: ${scroller}?.scrollLeft ?? 0,
      cellLeft: cRect.left,
      cellRight: cRect.right,
      tableLeft: wRect.left,
      tableRight: wRect.right,
    };
  })()`);
  assert(
    afterRtlJump.tableScrollLeft < 0 &&
      afterRtlJump.cellLeft >= afterRtlJump.tableLeft - 1 &&
      afterRtlJump.cellRight <= afterRtlJump.tableRight + 1 &&
      afterRtlJump.scrollerLeft === beforeRtlJump.scrollerLeft,
    `RTL wide-table jump must reveal leftmost cell without turning page: before=${JSON.stringify(beforeRtlJump)} after=${JSON.stringify(afterRtlJump)}`,
  );

  const mindmapOpenAfterRtl = await page.evaluate(
    `document.getElementById('mindmap').getBoundingClientRect().width > 0`,
  );
  if (mindmapOpenAfterRtl) {
    await page.clickButton('Hide MindMap');
  }
  await page.waitForReaderLayout();

  // 3. Issue #237: damaged EPUB, synthetic DRM EPUB, and DRM-free font-obfuscated EPUB.
  const damagedBytes = Buffer.alloc(4000, 0xab).toString('base64');
  await dropBinaryFile(page, damagedBytes, 'damaged-test.epub', 'application/epub+zip');
  await page.waitFor(
    `document.querySelector('[data-testid="epub-open-error"][data-error-kind="invalid-epub"]')?.getAttribute('role') === 'alert'`,
    'plain-language damaged EPUB error view',
  );
  const damagedMsg = await page.evaluate(
    `document.querySelector('[data-testid="epub-open-error"]')?.textContent ?? ''`,
  );
  assert(
    damagedMsg.includes("This file isn't a readable EPUB. It may be damaged or incomplete."),
    `unexpected damaged EPUB message: ${damagedMsg}`,
  );
  await page.evaluate(`document.querySelector('[data-testid="epub-error-close-tab"]')?.click()`);
  await page.waitFor(
    `!document.querySelector('[data-testid="epub-open-error"]')`,
    'Close tab dismisses damaged EPUB error tab',
  );

  const drmEpub = buildCustomEpubBase64({
    id: 'epub-polish-drm',
    title: 'Protected Book',
    bodyHtml: '<h1>Unreachable</h1>',
    extraEntries: [
      {
        name: 'META-INF/encryption.xml',
        content: `<?xml version="1.0" encoding="UTF-8"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/ch1.xhtml"/></enc:CipherData>
  </enc:EncryptedData>
</encryption>`,
      },
    ],
  });
  await dropBinaryFile(page, drmEpub, 'drm-test.epub', 'application/epub+zip');
  await page.waitFor(
    `document.querySelector('[data-testid="epub-open-error"][data-error-kind="drm"]')?.getAttribute('role') === 'alert'`,
    'plain-language DRM EPUB error view',
  );
  const drmState = await page.evaluate(`({
    text: document.querySelector('[data-testid="epub-open-error"]')?.textContent ?? '',
    activeIframes: document.querySelector('[data-testid="epub-open-error"]')?.closest('[role="tabpanel"]')?.querySelectorAll('iframe').length ?? 0,
  })`);
  assert(
    drmState.text.includes(
      'This book is protected by DRM, and SynapseRead can only open DRM-free EPUBs.',
    ) && drmState.activeIframes === 0,
    `DRM EPUB must explain DRM with no chapter frames: ${JSON.stringify(drmState)}`,
  );
  await page.evaluate(`document.querySelector('[data-testid="epub-error-close-tab"]')?.click()`);
  await page.waitFor(
    `!document.querySelector('[data-testid="epub-open-error"]')`,
    'Close tab dismisses DRM EPUB error tab',
  );

  // DRM-free EPUB with IDPF font obfuscation opens normally.
  const obfuscatedFontEpub = buildCustomEpubBase64({
    id: 'epub-polish-font-obf',
    title: 'Obfuscated Font Book',
    bodyHtml: '<h1>Obfuscated Font Book</h1><p>Opens cleanly despite font obfuscation.</p>',
    extraEntries: [
      {
        name: 'META-INF/encryption.xml',
        content: `<?xml version="1.0" encoding="UTF-8"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/fonts/book.otf"/></enc:CipherData>
  </enc:EncryptedData>
</encryption>`,
      },
    ],
  });
  await dropBinaryFile(page, obfuscatedFontEpub, 'font-obf.epub', 'application/epub+zip');
  await page.waitFor(chapterIs('Obfuscated Font Book'), 'font-obfuscated DRM-free EPUB to render');

  // 4. Issue #260: EPUB furigana (<ruby>/<rt>/<rp>) omitted from highlights, excerpts, and Find,
  // and hidden editor notes inside ruby selections are excluded while jump-back preserves anchor.
  const rubyFiller = Array.from(
    { length: 40 },
    (_, i) =>
      `<p>補足段落 ${i + 1}: 複数ページにまたがる日本語テキストでジャンプ戻りを検証するための文章です。</p>`,
  ).join('\n');
  const rubyEpub = buildCustomEpubBase64({
    id: 'epub-ruby-furigana',
    title: 'Ruby Furigana Book',
    lang: 'ja',
    headExtra: `<style>.editor-note { display: none; }</style>`,
    bodyHtml: `<h1>第一章</h1>
<p id="ruby-sentence"><ruby>漢字<rp>(</rp><rt>かんじ</rt><rp>)</rp></ruby>を読む。そして<ruby>漢<rt>かん</rt>字<rt>じ</rt></ruby>を書く。</p>
<p id="ruby-hidden-note">A<ruby>漢<rp>(</rp><rt>かん</rt><rp>)</rp></ruby><span class="editor-note">EDITOR ONLY</span><span hidden="hidden">SECRET</span>B</p>
${rubyFiller}`,
  });
  await dropBinaryFile(page, rubyEpub, 'ruby-furigana.epub', 'application/epub+zip');
  await page.waitFor(chapterIs('第一章'), 'ruby furigana EPUB to render');
  await page.waitForReaderLayout();

  // Select across `<ruby>漢字<rp>(</rp><rt>かんじ</rt><rp>)</rp></ruby>を読む` and highlight it.
  await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const p = doc?.getElementById('ruby-sentence');
    if (!p) throw new Error('missing ruby-sentence');
    const ruby = p.querySelector('ruby');
    const afterRuby = ruby?.nextSibling;
    if (!ruby?.firstChild || !afterRuby) throw new Error('missing ruby nodes');
    const range = doc.createRange();
    range.setStart(ruby.firstChild, 0);
    range.setEnd(afterRuby, 3); // "を読む"
    const sel = doc.defaultView.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
  })()`);
  await page.waitFor(
    `document.querySelector('[data-testid="selection-popover"]')?.dataset.popoverMode === 'create'`,
    'selection popover over ruby text',
  );
  await page.clickButton('Yellow highlight');
  await page.waitFor(
    `!document.querySelector('[data-testid="selection-popover"]')`,
    'ruby highlight created',
  );
  await page.showSidebarTab('Highlights & Notes');
  const rubyAnnText = await page.waitFor(
    `(() => {
      const items = [...${visibleViewer}.querySelectorAll('[data-testid="annotation-item"]')];
      return items.length > 0 ? items[0].textContent : null;
    })()`,
    'ruby highlight listed in Highlights & Notes',
  );
  assert(
    rubyAnnText.includes('漢字を読む') &&
      !rubyAnnText.includes('かんじ') &&
      !rubyAnnText.includes('(かんじ)'),
    `ruby highlight must store only base text, got ${JSON.stringify(rubyAnnText)}`,
  );
  await page.hideSidebar();
  await page.waitForReaderLayout();

  // Excerpting ruby text spanning a hidden editor note stores only visible base text ("A漢B")
  // and jumping back from a later spread returns to the exact original passage.
  await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const p = doc?.getElementById('ruby-hidden-note');
    if (!p?.firstChild || !p.lastChild) throw new Error('missing ruby-hidden-note nodes');
    const range = doc.createRange();
    range.setStart(p.firstChild, 0); // "A"
    range.setEnd(p.lastChild, p.lastChild.data.length); // "B"
    const sel = doc.defaultView.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
  })()`);
  await page.waitFor(
    `document.querySelector('[data-testid="selection-popover"]')?.dataset.popoverMode === 'create'`,
    'selection popover over ruby + hidden editor note',
  );
  const originRubyScrollLeft = await page.evaluate(
    `${visibleHost}?.querySelector('.epub-container')?.scrollLeft ?? 0`,
  );
  await page.clickButton('Excerpt to MindMap');
  const rubyCardLabel = await page.waitFor(
    `(() => {
      const btn = document.querySelector('#mindmap [aria-label^="Jump to source of A漢B"]');
      return btn ? btn.getAttribute('aria-label') : null;
    })()`,
    'MindMap card created with visible ruby base text only (A漢B)',
  );
  const rubyCardText = await page.evaluate(
    `document.querySelector('#mindmap [aria-label^="Jump to source of A漢B"]')?.closest('.react-flow__node')?.textContent ?? ''`,
  );
  assert(
    rubyCardLabel.includes('A漢B') &&
      rubyCardText.includes('A漢B') &&
      !rubyCardText.includes('かん') &&
      !rubyCardText.includes('EDITOR ONLY') &&
      !rubyCardText.includes('SECRET'),
    `ruby + hidden note card must store only visible base text "A漢B", got label=${JSON.stringify(rubyCardLabel)} text=${JSON.stringify(rubyCardText)}`,
  );
  // Turn forward to a later spread, then jump back from the MindMap card to verify anchor fidelity.
  await page.clickButton('Next Page');
  await page.waitFor(
    `(${visibleHost}?.querySelector('.epub-container')?.scrollLeft ?? 0) > ${originRubyScrollLeft}`,
    'turn away from A漢B spread before jumping back',
  );
  await page.evaluate(
    `document.querySelector('#mindmap [aria-label^="Jump to source of A漢B"]')?.click()`,
  );
  await page.waitFor(
    `Math.abs((${visibleHost}?.querySelector('.epub-container')?.scrollLeft ?? -1) - ${originRubyScrollLeft}) <= 2`,
    'MindMap jump returns to original A漢B spread',
  );
  if (await page.evaluate(`document.getElementById('mindmap').getBoundingClientRect().width > 0`)) {
    await page.clickButton('Hide MindMap');
  }
  await page.waitForReaderLayout();

  // Find matches a word containing ruby (`漢字を読む`) and draws a search mark on screen.
  await page.setInputValue('[data-testid="search-input"]', '漢字を読む');
  await page.waitFor(statusIs('1 of 1'), 'Find matches 1 of 1 for ruby-annotated word 漢字を読む');
  await page.waitFor(
    `${visibleHost}?.querySelector('g[data-annotation-id="__search_active__"] rect')`,
    'Find highlight mark renders over ruby word on screen',
  );
  await page.setInputValue('[data-testid="search-input"]', '');

  // External web and mailto links in EPUB chapters show their full address with Copy Link,
  // while disallowed schemes (`javascript:`, `file:`) are never offered (#236).
  await page.cdp.send('Browser.grantPermissions', {
    permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
    origin: await page.evaluate('location.origin'),
  });
  const externalEpubUrl = 'https://EXAMPLE.org:443/second';
  const externalEpub = buildCustomEpubBase64({
    id: 'epub-external-links',
    title: 'External Links Book',
    lang: 'en',
    bodyHtml: `<h1>References</h1>
<p>Three consecutive links: <a id="web-ref-1" href="https://example.org/first">first link</a>, <a id="web-ref" href="${externalEpubUrl}">available here</a>, and <a id="web-ref-3" href="https://example.org/third">third link</a>.</p>
<p>Contact <a id="mail-ref" href="mailto:author@example.org">the author</a> with corrections.</p>
<p><a id="bad-file" href="file:///etc/passwd">disallowed file link</a></p>`,
  });
  await dropBinaryFile(page, externalEpub, 'external-links.epub', 'application/epub+zip');
  await page.waitFor(chapterIs('References'), 'external links EPUB to render');
  await page.waitForReaderLayout();

  const epubLinkMeta = await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const web = doc?.getElementById('web-ref');
    const bad = doc?.getElementById('bad-file');
    if (!web || !bad) return null;
    const frame = ${visibleHost}?.querySelector('iframe')?.getBoundingClientRect();
    const r = web.getBoundingClientRect();
    const br = bad.getBoundingClientRect();
    return {
      cursor: doc.defaultView.getComputedStyle(web).cursor,
      ariaLabel: web.getAttribute('aria-label') ?? '',
      x: (frame?.left ?? 0) + r.left + r.width / 2,
      y: (frame?.top ?? 0) + r.top + r.height / 2,
      badX: (frame?.left ?? 0) + br.left + br.width / 2,
      badY: (frame?.top ?? 0) + br.top + br.height / 2,
    };
  })()`);
  assert(
    epubLinkMeta &&
      epubLinkMeta.cursor === 'pointer' &&
      epubLinkMeta.ariaLabel.includes(externalEpubUrl),
    `EPUB external link must expose pointer cursor and URL in aria-label: ${JSON.stringify(epubLinkMeta)}`,
  );

  const hrefBeforeEpubExtClick = await page.evaluate('location.href');
  await page.evaluate(`navigator.clipboard.writeText('__stale__')`);
  await page.click({ x: epubLinkMeta.x, y: epubLinkMeta.y });
  await page.waitFor(
    `document.querySelector('[data-testid="external-link-url"]')?.textContent === ${JSON.stringify(externalEpubUrl)}`,
    'EPUB external link card showing full URL',
  );
  await page.evaluate(`document.querySelector('[data-testid="external-link-copy"]')?.click()`);
  await page.waitFor(
    `document.querySelector('[data-testid="external-link-copy"]')?.textContent?.includes('Copied')`,
    'EPUB external link Copy Link confirmation',
  );
  const copiedEpubUrl = await page.evaluate('navigator.clipboard.readText()');
  assert(
    copiedEpubUrl === externalEpubUrl,
    `EPUB Copy Link clipboard mismatch: expected ${externalEpubUrl}, got ${JSON.stringify(copiedEpubUrl)}`,
  );
  assert(
    (await page.evaluate('location.href')) === hrefBeforeEpubExtClick,
    'clicking an EPUB external link must never navigate the app webview',
  );
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="external-link-card"]')`,
    'Escape closes EPUB external link card',
  );

  // Keyboard flow across three consecutive EPUB external links: focus link 2, Enter opens card,
  // Esc restores focus to link 2 inside the chapter iframe, and Tab advances directly to link 3.
  await page.evaluate(`(() => {
    const doc = ${frameDocument};
    const second = doc?.getElementById('web-ref');
    if (!second) throw new Error('missing second external link');
    doc.defaultView.focus();
    second.focus();
  })()`);
  await page.waitFor(
    `${frameDocument}?.activeElement?.id === 'web-ref'`,
    'focus on second EPUB external link before Enter',
  );
  await page.press('Enter');
  await page.waitFor(
    `document.querySelector('[data-testid="external-link-url"]')?.textContent === ${JSON.stringify(externalEpubUrl)} && document.activeElement?.getAttribute('data-testid') === 'external-link-copy'`,
    'Enter on second EPUB external link opens card and focuses Copy Link',
  );
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="external-link-card"]') && ${frameDocument}?.activeElement?.id === 'web-ref'`,
    'Escape closes EPUB external link card and restores focus to second link',
  );
  await page.press('Tab');
  await page.waitFor(
    `${frameDocument}?.activeElement?.id === 'web-ref-3'`,
    'Tab after Escape advances from second link directly to third link',
  );

  // Clicking a disallowed `file:` link never opens the card or navigates.
  await page.click({ x: epubLinkMeta.badX, y: epubLinkMeta.badY });
  assert(
    await page.evaluate(`!document.querySelector('[data-testid="external-link-card"]')`),
    'disallowed file: link in EPUB must not open external link card',
  );
  assert(
    (await page.evaluate('location.href')) === hrefBeforeEpubExtClick,
    'disallowed file: link in EPUB must never navigate the app webview',
  );
}
