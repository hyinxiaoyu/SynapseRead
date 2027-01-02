import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createServer as createViteServer } from 'vite';

import { assertCardKeysStayInReader } from './cardKeys.mjs';
import { assert, launchPage } from './harness.mjs';
import { notesInPlaceFlow, unsavedNoteClickAwayFlow } from './notes.mjs';

const TEXT = '.textLayer span';
/** `WHEEL_ZOOM_IDLE_MS` in `usePinchZoom.ts`: how long a quiet wheel takes to end a pinch. */
const WHEEL_ZOOM_IDLE_MS = 160;
const visibleScroller = `[...document.querySelectorAll('[data-testid="pdf-scroll"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;
const statusIs = (value) =>
  `document.querySelector('[data-testid="unified-toolbar"] [data-testid="search-status"]')?.textContent === '${value}'`;
const excerptEnabled = `![...document.querySelectorAll('button')].find((b) => b.textContent.includes('Excerpt to MindMap')).disabled`;

/** Dark or coloured pixels in a page's canvas: a blank canvas would have none. */
const inkOn = (pageIndex) => `(() => {
  const canvas = document.querySelector('[data-page-index="${pageIndex}"] canvas');
  if (!canvas || canvas.width === 0) return 0;
  const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
  let ink = 0;
  for (let i = 0; i < data.length; i += 4) if (data[i] < 128 && data[i + 3] > 0) ink += 1;
  return ink;
})()`;

/** The active tab's title, as the toolbar shows it. */
const titleIs = (title) =>
  `document.querySelector('[data-testid="unified-toolbar"] [data-testid="reader-toolbar-title"]')?.dataset.documentStem === ${JSON.stringify(title)}`;
const closeTab = (title) =>
  `[...document.querySelectorAll('[aria-label=${JSON.stringify(`Close ${title}`)}]')].forEach((b) => b.click())`;
/** Every fixture is titled "sample", so the active tab is closed by its own button. */
const closeActiveTab = `document.querySelector('[role="tab"][aria-selected="true"]').nextElementSibling.click()`;
/**
 * The picker also offers other PDFs, so this names the one wanted. Passing the
 * others on the way opens them, so they are closed again: the steps below read the
 * first `pdf-viewer` in the page and mean this one.
 */
const openPdf = async (page) => {
  await page.openUntil(`${visibleScroller} && ${titleIs('sample')}`, 'the PDF');
  for (const other of ['sample-labels', 'sample-footnotes', 'sample-protected']) {
    await page.evaluate(closeTab(other));
    await page.waitFor(
      `!document.querySelector('[aria-label="Close ${other}"]')`,
      `${other}, passed on the way, to close`,
    );
  }
};
const openLabelledPdf = (page) =>
  page.openUntil(`${visibleScroller} && ${titleIs('sample-labels')}`, 'the labelled PDF');

const scrollToPage = async (page, pageIndex) => {
  // The virtualizer only renders nearby pages, so aim for it, then align exactly.
  await page.waitFor(
    `(() => {
      const scroller = ${visibleScroller};
      const target = document.querySelector('[data-page-index="${pageIndex}"]');
      if (target) { target.scrollIntoView({ block: 'start' }); return true; }
      // The fixture's five pages are close enough in height to aim by proportion.
      scroller.scrollTop = (scroller.scrollHeight * ${pageIndex}) / 5;
      return false;
    })()`,
    `page ${pageIndex} to render`,
  );
};

export async function pdfFlow(page) {
  await page.clickButton('Show MindMap');
  await page.clickButton('Show inspector');
  await openPdf(page);

  // The worker: a rendered page does not prove this, as pdf.js falls back silently.
  await page.waitFor(`document.querySelector('[data-testid="pdf-viewer"]')`, 'the PDF to open');
  const worker = await page.evaluate(
    `document.querySelector('[data-testid="pdf-viewer"]').dataset.pdfWorker`,
  );
  assert(worker === 'worker', `pdf.js must use a real worker, but used: ${worker}`);

  await page.waitFor(
    `[...document.querySelectorAll(${JSON.stringify(TEXT)})].some((e) => e.textContent.includes('quick brown fox'))`,
    'the text layer to render',
  );
  await page.waitFor(`${inkOn(0)} > 100`, 'the canvas to show text');

  // The Stamp disclosure only informs: it has a close button and fades by itself (#45).
  const stampNotice = `document.querySelector('[data-testid="pdf-viewer"] [data-testid="pdf-unsupported-annotations-notice"]')`;
  await page.waitFor(
    `${stampNotice}?.textContent.includes('Stamp')`,
    'unsupported PDF Stamp annotation disclosure',
  );
  assert(
    await page.evaluate(
      `${stampNotice}.dataset.tone === 'info' && !!${stampNotice}.querySelector('button[aria-label="Close notice"]')`,
    ),
    'the Stamp disclosure is an info notice with a close button',
  );
  await page.waitFor(`!${stampNotice}`, 'the Stamp disclosure to fade on its own');

  // selection -> anchor -> persist, with a real drag over the real text layer.
  const selected = 'quick brown fox';
  const expected = await page.textRect(TEXT, selected);
  await page.selectText(TEXT, selected);
  await page.waitFor(excerptEnabled, 'a real drag to enable excerpting');
  await page.clickButton('Excerpt to MindMap');
  await page.waitFor(
    `document.querySelector('[aria-label^="Jump to source of quick brown fox"]')`,
    'a card titled with the selected text',
  );

  // The highlight must sit where the text is, which proves the normalization.
  const painted = await page.waitFor(
    `(() => {
      const element = document.querySelector('[data-page-index="0"] [data-annotation-id]');
      if (!element) return null;
      const r = element.getBoundingClientRect();
      return { left: r.left, right: r.right, y: r.top + r.height / 2 };
    })()`,
    'the highlight to paint',
  );
  assert(Math.abs(painted.left - expected.start.x) < 3, 'the highlight starts at the text');
  assert(Math.abs(painted.right - expected.end.x) < 3, 'the highlight ends at the text');
  assert(Math.abs(painted.y - expected.start.y) < 4, 'the highlight is on the text line');

  // With the Inspector open and the new card selected, Backspace, Delete, and Return
  // on the PDF page must neither delete the card nor move focus into its Notes (#123).
  const plainText = await page.textRect(TEXT, 'lazy dog');
  assert(plainText, 'the PDF text layer shows "lazy dog"');
  // The PDF scroll container, not its text layer, takes focus on a click.
  await assertCardKeysStayInReader(page, plainText.end, 'the PDF page', {
    selector: '[data-testid="pdf-scroll"]',
  });

  // A non-embedded CJK font only produces this text if the CMap files load. Whether its
  // glyphs then draw depends on the machine's fonts, so that is not asserted here.
  await scrollToPage(page, 4);
  await page.waitFor(
    `[...document.querySelectorAll('[data-page-index="4"] .textLayer span')].some((e) => e.textContent.includes('汉字'))`,
    'CJK text, which needs the CMap files',
  );

  // Rectangle capture over the fixture's blue box on page 3.
  await scrollToPage(page, 2);
  await page.waitFor(`document.querySelector('[data-page-index="2"] canvas')?.width > 0`, 'page 3');
  await page.waitFor(`${inkOn(2)} > 1000`, 'the blue box to draw');
  await page.clickButton('Capture area');
  const box = await page.waitFor(
    `(() => {
      const surface = document.querySelector('[data-page-index="2"] [data-testid="pdf-capture-surface"]');
      if (!surface) return null;
      const r = surface.getBoundingClientRect();
      // The box spans x 150..350 and y 400..550 on a 612 x 792 page, from the bottom.
      return {
        from: { x: r.left + r.width * (170 / 612), y: r.top + r.height * ((792 - 530) / 792) },
        to: { x: r.left + r.width * (330 / 612), y: r.top + r.height * ((792 - 420) / 792) },
      };
    })()`,
    'capture mode',
  );
  await page.drag(box.from, box.to);
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-capture-box"]')`,
    'the capture box',
  );
  await page.waitFor(excerptEnabled, 'a capture to enable excerpting');
  await page.clickButton('Excerpt to MindMap');
  await page.waitFor(
    `document.querySelector('[aria-label="Jump to source of Figure · Part One · p. 3 (sample · Part One · p. 3)"]')`,
    'a card for the capture',
  );

  // The stored PNG must hold exactly the blue box: this reads its actual pixels.
  const pixel = await page.waitFor(
    `(async () => {
      const image = document.querySelector('img[alt="Captured area"]');
      if (!image) return null;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      const at = (x, y) => [...context.getImageData(x, y, 1, 1).data];
      return {
        size: [canvas.width, canvas.height],
        corner: at(2, 2),
        center: at(canvas.width >> 1, canvas.height >> 1),
      };
    })()`,
    'the capture to show in the inspector',
  );
  for (const [name, [r, g, b]] of [
    ['corner', pixel.corner],
    ['center', pixel.center],
  ]) {
    assert(
      Math.abs(r - 26) < 12 && Math.abs(g - 102) < 12 && Math.abs(b - 204) < 12,
      `the capture's ${name} is the fixture's blue, got ${r},${g},${b}`,
    );
  }
  assert(pixel.size[0] > 50 && pixel.size[1] > 50, `the capture has real size: ${pixel.size}`);

  // Appearance on a PDF tab (#46): the Aa popover offers only what applies, and
  // the tint is a CSS filter on the canvas, so the bitmap a capture copies stays
  // the page's own colors.
  await page.clickButton('Reading appearance');
  await page.waitFor(
    `document.querySelector('[data-testid="appearance-popover"]')`,
    'the PDF appearance popover',
  );
  const pdfAppearance = await page.evaluate(`(() => {
    const panel = document.querySelector('[data-testid="appearance-popover"]');
    return {
      themes: panel?.querySelectorAll('[data-testid^="theme-swatch-"]').length ?? 0,
      tint: panel?.querySelector('[data-testid="tint-pdf-switch"]')?.getAttribute('aria-checked') ?? null,
      textSize: Boolean(panel?.querySelector('[data-testid="reading-font-size"]')),
      fonts: panel?.querySelectorAll('[data-testid^="font-option-"]').length ?? 0,
    };
  })()`);
  assert(
    pdfAppearance.themes === 4,
    `PDF appearance offers every theme: ${JSON.stringify(pdfAppearance)}`,
  );
  assert(pdfAppearance.tint === 'false', `the PDF tint starts off: ${pdfAppearance.tint}`);
  assert(
    !pdfAppearance.textSize && pdfAppearance.fonts === 0,
    'PDF appearance omits the text controls a bitmap cannot use',
  );
  await page.clickButton('Dark');
  await page.clickButton('Tint PDF pages');
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-viewer"]')?.dataset.tintPdf === 'dark'`,
    'the Dark tint on PDF pages',
  );
  const canvasFilter = await page.waitFor(
    `(() => {
      const canvas = document.querySelector('[data-page-index="2"] canvas');
      const filter = canvas ? getComputedStyle(canvas).filter : '';
      return filter.includes('invert') ? filter : null;
    })()`,
    'the Dark filter on the page canvas',
  );
  // The tint is presentation only: read the blue box out of the bitmap itself.
  const tintedBitmap = await page.evaluate(`(() => {
    const canvas = document.querySelector('[data-page-index="2"] canvas');
    const context = canvas.getContext('2d');
    const pixel = context.getImageData(
      Math.floor(canvas.width * 0.408),
      Math.floor(canvas.height * 0.4),
      1,
      1,
    ).data;
    return [...pixel];
  })()`);
  const [tintR, tintG, tintB] = tintedBitmap;
  assert(
    Math.abs(tintR - 26) < 12 && Math.abs(tintG - 102) < 12 && Math.abs(tintB - 204) < 12,
    `the tinted canvas bitmap keeps the fixture's blue, got ${tintedBitmap.slice(0, 3)} (${canvasFilter})`,
  );
  // Multiply blending would turn a highlight black on the inverted page, and an
  // opaque fill would hide it: a tinted page uses a translucent normal fill.
  const tintedMark = await page.waitFor(
    `(() => {
      const mark = document.querySelector('[data-page-index="2"] [data-annotation-id]');
      if (!mark) return null;
      const style = getComputedStyle(mark);
      return { blend: style.mixBlendMode, opacity: Number(style.opacity) };
    })()`,
    'a highlight on the tinted page',
  );
  assert(
    tintedMark.blend === 'normal',
    `a highlight leaves multiply blending when tinted: ${tintedMark.blend}`,
  );
  assert(
    tintedMark.opacity < 1,
    `a tinted highlight lets the page text through: opacity ${tintedMark.opacity}`,
  );
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="appearance-popover"]')`,
    'Esc closes the PDF appearance popover',
  );

  // Jump back to the text excerpt on page 1, from far away.
  const firstJumpLabel = await page.waitFor(
    `document.querySelector('[aria-label^="Jump to source of quick brown fox ("]')?.getAttribute('aria-label')`,
    'jump button for first PDF excerpt',
  );
  await page.clickButton(firstJumpLabel);
  const inView = await page.waitFor(
    `(() => {
      const hit = document.querySelector('[data-page-index="0"] .anchor-pulse');
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      const scroller = ${visibleScroller}.getBoundingClientRect();
      return r.top >= scroller.top && r.bottom <= scroller.bottom;
    })()`,
    'the jump to pulse the excerpt in view',
  );
  assert(inView, 'the pulsed excerpt is in the viewport');
  await page.waitFor(`!document.querySelector('.anchor-pulse')`, 'the pulse to end');

  // Per-tab state: leave and come back, and the document is not reopened.
  await page.evaluate(`${visibleScroller}.scrollTop = 1500`);
  await page.waitFor(`${visibleScroller}.scrollTop === 1500`, 'scrolling');
  await new Promise((done) => setTimeout(done, 600));
  const marker = `document.querySelector('[data-testid="pdf-viewer"]')`;
  await page.evaluate(`${marker}.dataset.sameInstance = 'yes'`);
  await page.evaluate(`[...document.querySelectorAll('[role="tab"]')].at(0).click()`);
  await page.waitFor(`!${visibleScroller}`, 'the PDF tab to be hidden');
  await page.evaluate(`[...document.querySelectorAll('[role="tab"]')].at(-1).click()`);
  await page.waitFor(`${visibleScroller}?.scrollTop === 1500`, 'the scroll position to survive');
  assert(await page.evaluate(`${marker}.dataset.sameInstance === 'yes'`), 'the tab stayed mounted');

  // Reopen from a clean mount.
  await page.evaluate(closeActiveTab);
  await page.waitFor(`!${visibleScroller}`, 'the tab to close');
  await openPdf(page);
  await page.waitFor(
    `Math.abs(${visibleScroller}?.scrollTop - 1500) < 40`,
    'reopening at the last position',
  );
  await page.waitFor(
    `document.querySelector('[data-page-index] .textLayer span')`,
    'the reopened document to render',
  );
  // A fresh open discloses the Stamp again, and its close button puts it away.
  await page.waitFor(stampNotice, 'the Stamp disclosure on reopening');
  await page.evaluate(`${stampNotice}.querySelector('button[aria-label="Close notice"]').click()`);
  await page.waitFor(`!${stampNotice}`, 'the close button to put the disclosure away');

  // Embedded PDF outline (with nested entry), jump return, and validated page input.
  await page.showSidebarTab('Table of Contents');
  // Only the current chapter's path starts expanded; open Part One to reach its section.
  await page.expandTreeItem('Part One');
  await page.waitFor(
    `[...document.querySelectorAll('[data-testid="pdf-viewer"] [data-testid="reader-toc"] [role="treeitem"]')].some((b) => b.getAttribute('aria-label') === 'Blue Box Section')`,
    'PDF outline to render nested entries from the document',
  );
  // Opening the outline narrows the pane, and fit width rescales the pages around
  // the reading position: the same place now sits at a new offset.
  await page.waitFor(
    `Math.abs(${visibleScroller}?.scrollTop - 1500) > 40`,
    'the outline to re-anchor',
  );
  await new Promise((done) => setTimeout(done, 400));
  const beforeOutlineJump = await page.evaluate(`${visibleScroller}.scrollTop`);
  await page.clickTreeItem('Part Two');
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] input[aria-label="Page number"]')?.value === '4'`,
    'PDF outline jump to page 4',
  );
  await page.clickButton('Return to previous location');
  await page.waitFor(
    `Math.abs(${visibleScroller}?.scrollTop - ${beforeOutlineJump}) < 40`,
    'returning from PDF outline jump to previous scroll offset',
  );
  // Forward retraces the jump.
  await page.clickButton('Go forward');
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] input[aria-label="Page number"]')?.value === '4'`,
    'going forward to the outline target again',
  );
  await page.clickButton('Return to previous location');
  await page.waitFor(
    `Math.abs(${visibleScroller}?.scrollTop - ${beforeOutlineJump}) < 40`,
    'returning again',
  );

  // Zoom modes, explicit zoom, and highlight alignment on page 1.
  await scrollToPage(page, 0);
  await page.clickButton('Actual size');
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-viewer"]')?.dataset.zoomMode === 'actual-size' && document.querySelector('[data-testid="pdf-zoom-level"]')?.textContent === '100%'`,
    'Actual size zoom mode (100%)',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="unified-toolbar"] button[aria-label="Zoom in"]')?.click()`,
  );
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-viewer"]')?.dataset.zoomMode === 'custom' && document.querySelector('[data-testid="pdf-zoom-level"]')?.textContent === '125%'`,
    'explicit Zoom in (125%)',
  );
  await page.waitFor(
    `[...document.querySelectorAll(${JSON.stringify(TEXT)})].some((e) => e.textContent.includes('quick brown fox'))`,
    'text layer at 125% zoom',
  );
  const zoomedExpected = await page.textRect(TEXT, selected);
  const zoomedPainted = await page.waitFor(
    `(() => {
      const element = document.querySelector('[data-page-index="0"] [data-annotation-id]');
      if (!element) return null;
      const r = element.getBoundingClientRect();
      return { left: r.left, right: r.right, y: r.top + r.height / 2 };
    })()`,
    'the highlight at 125% zoom',
  );
  assert(
    Math.abs(zoomedPainted.left - zoomedExpected.start.x) < 4,
    'highlight stays aligned at 125% zoom (left)',
  );
  assert(
    Math.abs(zoomedPainted.right - zoomedExpected.end.x) < 4,
    'highlight stays aligned at 125% zoom (right)',
  );
  await page.clickButton('Fit page');
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-viewer"]')?.dataset.zoomMode === 'fit-page'`,
    'Fit page zoom mode',
  );
  await page.clickButton('Fit width');
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-viewer"]')?.dataset.zoomMode === 'fit-width'`,
    'Fit width zoom mode',
  );

  // In-document search across unrendered PDF pages, match highlight, and return.
  await page.setInputValue('[data-testid="search-input"]', '汉字');
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="search-status"]')?.textContent === '1 of 1'`,
    'PDF search match on unrendered page 5',
  );
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-viewer"] [data-testid="search-result-location"]')?.textContent === 'Page 5'`,
    'PDF search result location for page 5',
  );
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] input[aria-label="Page number"]')?.value === '5'`,
    'PDF search jump to page 5',
  );
  await page.waitFor(
    `document.querySelector('[data-page-index="4"] [data-annotation-id="__search_active__"]')`,
    'PDF active search highlight on page 5',
  );
  await page.clickButton('Return to previous location');
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] input[aria-label="Page number"]')?.value === '1'`,
    'returning from PDF search jump to page 1',
  );

  // A phrase split across two PDF lines is found as the reader types it.
  await page.setInputValue('[data-testid="search-input"]', 'dog. Pack');
  await page.waitFor(statusIs('1 of 1'), 'PDF search across a line break');
  await page.waitFor(
    `document.querySelector('[data-page-index="0"] [data-annotation-id="__search_active__"]')`,
    'PDF active highlight for the wrapped phrase',
  );

  // Two pages hold matches: every match is tinted and the scrubber marks both.
  await page.setInputValue('[data-testid="search-input"]', 'line');
  await page.waitFor(statusIs('1 of 30'), 'PDF multiple matches on two pages');
  await page.waitFor(
    `document.querySelector('[data-annotation-id^="__search_match_"]')`,
    'PDF inactive matches tinted',
  );
  await page.waitFor(
    `document.querySelectorAll('[data-testid="progress-scrubber-search-mark"]').length === 2`,
    'PDF search matches marked on the scrubber',
  );
  await page.leaveSearch();

  // Independent bookmarks in PDF: bookmark page 4 via outline jump, return to page 1, jump to bookmark, and remove.
  await page.clickTreeItem('Part Two');
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] input[aria-label="Page number"]')?.value === '4'`,
    'PDF jump to page 4 before bookmarking',
  );
  await page.clickButton('Bookmark current location');
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="toggle-bookmark-button"]')?.getAttribute('aria-pressed') === 'true'`,
    'PDF bookmark toggle pressed',
  );
  await scrollToPage(page, 0);
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] input[aria-label="Page number"]')?.value === '1'`,
    'PDF scroll back to page 1',
  );
  await page.showSidebarTab('Bookmarks');
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-viewer"] [data-testid="bookmark-jump-button"]')`,
    'PDF bookmark item in list',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="pdf-viewer"] [data-testid="bookmark-jump-button"]').click()`,
  );
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] input[aria-label="Page number"]')?.value === '4'`,
    'jumping to PDF bookmark on page 4',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="pdf-viewer"] [data-testid="bookmark-remove-button"]').click()`,
  );
  await page.waitFor(
    `[...document.querySelectorAll('[data-testid="bookmarks-empty"]')].some((e) => e.checkVisibility({ visibilityProperty: true }))`,
    'removing PDF bookmark',
  );

  // Independent highlights & notes in PDF: highlight on page 4 without creating a MindMap node, delete, and undo.
  await page.waitFor(
    `[...document.querySelectorAll('[data-page-index="3"] .textLayer span')].some((e) => e.textContent.includes('final target sentence'))`,
    'page 4 text layer before independent highlight',
  );
  const cardCountBefore = await page.evaluate(
    `document.querySelectorAll('[aria-label^="Jump to source of "]').length`,
  );
  await page.selectText('[data-page-index="3"] .textLayer span', 'final target sentence');
  await page.waitFor(excerptEnabled, 'selecting text on page 4 for independent highlight');
  await page.clickButton('Yellow highlight');
  await page.showSidebarTab('Highlights & Notes');
  await page.waitFor(
    `[...document.querySelectorAll('[data-testid="annotation-item"]')].filter((e) => e.checkVisibility({ visibilityProperty: true })).length === 3`,
    'PDF independent highlight count (2 existing excerpts + 1 independent)',
  );
  const cardCountAfter = await page.evaluate(
    `document.querySelectorAll('[aria-label^="Jump to source of "]').length`,
  );
  assert(
    cardCountAfter === cardCountBefore,
    'independent PDF highlight must not create a MindMap card',
  );
  await page.showSidebarTab('Highlights & Notes');
  await page.waitFor(
    `document.querySelectorAll('[data-testid="pdf-viewer"] [data-testid="annotation-item"]').length === 3`,
    'PDF annotations list items',
  );
  await page.evaluate(
    `[...document.querySelectorAll('[data-testid="pdf-viewer"] [data-testid="annotation-delete-button"]')].at(-1).click()`,
  );
  await page.waitFor(
    `document.querySelectorAll('[data-testid="pdf-viewer"] [data-testid="annotation-item"]').length === 2`,
    'deleting PDF independent highlight',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="pdf-viewer"] [data-testid="undo-delete-annotation-button"]').click()`,
  );
  await page.waitFor(
    `document.querySelectorAll('[data-testid="pdf-viewer"] [data-testid="annotation-item"]').length === 3`,
    'undoing PDF highlight deletion',
  );

  // Notes in place on the highlight just made: the marker sits where it ends.
  const pdfViewer = `[...document.querySelectorAll('[data-testid="pdf-viewer"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;
  const page4Mark = `[...document.querySelectorAll('[data-page-index="3"] [data-annotation-id]')].filter((e) => !e.dataset.annotationId.startsWith('__')).at(-1)`;
  await notesInPlaceFlow(page, {
    name: 'PDF',
    viewer: pdfViewer,
    highlightPoint: `(() => {
      const mark = ${page4Mark};
      if (!mark) return null;
      const r = mark.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
    markerShown: `(() => {
      const mark = ${page4Mark};
      const marker = mark && document.querySelector('[data-page-index="3"] [data-note-marker="' + mark.dataset.annotationId + '"]');
      if (!marker) return false;
      const m = marker.getBoundingClientRect();
      const r = mark.getBoundingClientRect();
      return Math.abs(m.left + m.width / 2 - r.right) < 3 && Math.abs(m.top + m.height / 2 - r.top) < 3;
    })()`,
  });

  // Lazy thumbnails, embedded PDF annotations, internal links, display modes, and rotation.
  await page.showSidebarTab('Thumbnails');
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-viewer"] [data-testid="pdf-thumbnail-3"]')?.getAttribute('aria-current') === 'page'`,
    'PDF thumbnails sidebar active page 4',
  );
  const thumbnailFilter = await page.waitFor(
    `(() => {
      const canvas = document.querySelector('[data-testid="pdf-viewer"] [data-testid="pdf-thumbnail-0"] canvas');
      const filter = canvas ? getComputedStyle(canvas).filter : '';
      return filter.includes('invert') ? filter : null;
    })()`,
    'the Dark filter on PDF thumbnails',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="pdf-viewer"] [data-testid="pdf-thumbnail-0"]').click()`,
  );
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] input[aria-label="Page number"]')?.value === '1'`,
    'jumping to page 1 via PDF thumbnail click',
  );
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-viewer"] [data-testid="pdf-embedded-annotation"]')?.dataset.annotationSubtype === 'Highlight'`,
    'embedded PDF Highlight annotation on page 1',
  );
  // Restore the untinted page and the multiply blending it was designed for.
  await page.clickButton('Reading appearance');
  await page.clickButton('Tint PDF pages');
  await page.clickButton('Auto');
  await page.waitFor(
    `getComputedStyle(document.querySelector('[data-page-index="0"] canvas')).filter === 'none'`,
    'the page filter to clear',
  );
  await page.waitFor(
    `(() => {
      const mark = document.querySelector('[data-page-index="0"] [data-annotation-id]');
      if (!mark) return false;
      const style = getComputedStyle(mark);
      return style.mixBlendMode === 'multiply' && Number(style.opacity) === 1;
    })()`,
    'highlights back to multiply blending and full opacity',
  );
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="appearance-popover"]')`,
    'the PDF appearance popover to close',
  );

  // Unsaved note click-away guard & draft isolation on new PDF selections (#198).
  await page.hideSidebar();
  await page.waitForReaderLayout();
  await unsavedNoteClickAwayFlow(page, {
    name: 'PDF',
    viewer: pdfViewer,
    selector: '[data-page-index="0"] .textLayer span',
    firstText: 'five dozen liquor',
    secondText: 'daft zebras',
    outsidePoint: `(() => {
      const el = [...document.querySelectorAll('[data-page-index="0"] .textLayer span')].find(
        (e) => e.checkVisibility({ visibilityProperty: true }) && e.textContent.includes('SynapseRead PDF fixture'),
      );
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + 20, y: r.top + r.height / 2 };
    })()`,
  });
  const linkTarget = await page.evaluate(`(() => {
    const link = document.querySelector('[data-testid="pdf-viewer"] [data-testid="pdf-internal-link"]');
    return {
      page: Number(link?.dataset.targetPage ?? -1),
      fraction: Number(link?.dataset.targetFraction ?? 0),
    };
  })()`);
  assert(
    linkTarget.page === 3 && linkTarget.fraction > 0.05,
    `the fixture link must name a page-relative destination: ${JSON.stringify(linkTarget)}`,
  );
  await page.evaluate(
    `document.querySelector('[data-testid="pdf-viewer"] [data-testid="pdf-internal-link"]').click()`,
  );
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] input[aria-label="Page number"]')?.value === '4'`,
    'PDF internal link jump to page 4',
  );
  // The destination's vertical fraction puts the line above the target at the top,
  // rather than showing the page from its first line as a hard-coded zero would.
  await page.waitFor(
    `(() => {
      const scroller = ${visibleScroller};
      const page = document.querySelector('[data-page-index="${linkTarget.page}"]');
      if (!scroller || !page) return false;
      const height = page.getBoundingClientRect().height;
      const top = page.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      return height > 0 && Math.abs(top + ${linkTarget.fraction} * height) < 6;
    })()`,
    'PDF internal link to land on the destination fraction',
  );
  const linkChip = await page.waitFor(
    `document.querySelector('[data-testid="reader-back-chip"]')?.textContent`,
    'the Back chip after a PDF internal link',
  );
  assert(linkChip === 'Back to page 1', `PDF internal link Back chip: ${linkChip}`);
  await page.evaluate(`document.querySelector('[data-testid="reader-back-chip"]').click()`);
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] input[aria-label="Page number"]')?.value === '1'`,
    'the PDF internal link Back chip to return to page 1',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="pdf-mode-single"]').click()`,
  );
  await page.waitFor(
    `(() => {
      const pages = [...document.querySelectorAll('[data-page-index]')].map((p) => p.dataset.pageIndex);
      return document.querySelector('[data-testid="pdf-viewer"]')?.dataset.displayMode === 'single'
        && pages.includes('0') && pages.includes('1');
    })()`,
    'PDF single-page display mode, with the next page already staged',
  );
  // Page turns in single-page mode: edge clicks, Space, and Page Up, as in Preview.
  const pageField = `document.querySelector('[data-testid="unified-toolbar"] input[aria-label="Page number"]')?.value`;
  const edges = await page.evaluate(`(() => {
    const r = ${visibleScroller}.getBoundingClientRect();
    return {
      left: { x: r.left + 6, y: r.top + r.height / 2 },
      right: { x: r.right - 24, y: r.top + r.height / 2 },
    };
  })()`);
  await page.click(edges.right);
  await page.waitFor(`${pageField} === '2'`, 'a click in the right page edge to turn the page');
  await page.evaluate(`${visibleScroller}.focus()`);
  await page.press(' ', 'Space');
  await page.waitFor(`${pageField} === '3'`, 'Space to turn the page');
  await page.press('PageUp');
  await page.waitFor(`${pageField} === '2'`, 'Page Up to turn back');
  await page.click(edges.left);
  await page.waitFor(`${pageField} === '1'`, 'a click in the left page edge to turn back');
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-viewer"] [data-testid="reader-footer-readout"]')?.textContent.length > 0`,
    'the PDF footer to show progress',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="pdf-mode-two-page"]').click()`,
  );
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-viewer"]')?.dataset.displayMode === 'two-page' && document.querySelector('[data-page-index="1"]') !== null`,
    'PDF two-page display mode',
  );
  // Find in Two pages (Fit page) turns to a match on a later spread (#220).
  await page.clickButton('Fit page');
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-viewer"]')?.dataset.zoomMode === 'fit-page'`,
    'Fit page zoom mode before Two pages Find',
  );
  await page.setInputValue('[data-testid="search-input"]', '汉字');
  await page.waitFor(statusIs('1 of 1'), 'Two pages Find match on page 5');
  await page.waitFor(`${pageField} === '5'`, 'Two pages Find to turn to spread containing page 5');
  await page.waitFor(
    `document.querySelector('[data-page-index="4"] [data-annotation-id="__search_active__"]')`,
    'Two pages Find active highlight on page 5',
  );
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-viewer"] [data-testid="reader-back-chip"]')?.textContent.includes('Back to page 1')`,
    'Two pages Find Back chip',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="pdf-viewer"] [data-testid="reader-back-chip"]').click()`,
  );
  await page.waitFor(`${pageField} === '1'`, 'Two pages Find Back chip to return to page 1');
  await page.leaveSearch();
  await page.clickButton('Fit width');
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-viewer"]')?.dataset.zoomMode === 'fit-width'`,
    'Fit width zoom mode restored after Two pages Find',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="pdf-rotate-button"]').click()`,
  );
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-viewer"]')?.dataset.rotation === '90'`,
    'PDF view rotation 90 degrees',
  );
  for (let step = 0; step < 3; step += 1) {
    await page.evaluate(
      `document.querySelector('[data-testid="unified-toolbar"] [data-testid="pdf-rotate-button"]').click()`,
    );
  }
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-viewer"]')?.dataset.rotation === '0'`,
    'PDF view rotation restored to 0 degrees',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="pdf-mode-continuous"]').click()`,
  );
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-viewer"]')?.dataset.displayMode === 'continuous'`,
    'PDF continuous display mode restored',
  );
  await page.hideSidebar();

  // Find keeps the reader's place (#44): with the sidebar closed, typing must not
  // open it, because opening it rescales a fit-width page and jumps.
  await scrollToPage(page, 0);
  await page.waitFor(`${pageField} === '1'`, 'PDF back on page 1 before searching');
  const sidebarShown = `[...document.querySelectorAll('[data-testid="navigator-sidebar"]')].some((e) => e.checkVisibility({ visibilityProperty: true }))`;
  await page.setInputValue('[data-testid="search-input"]', '汉字');
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="search-status"]')?.textContent === '1 of 1'`,
    'PDF search with the sidebar closed',
  );
  await page.waitFor(`!${sidebarShown}`, 'the sidebar to stay closed while typing');
  await page.waitFor(`${pageField} === '5'`, 'the search to reach page 5 with the sidebar closed');
  // A search is one trip: one history entry, and a chip back to where it started.
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-viewer"] [data-testid="reader-back-chip"]')?.textContent.includes('Back to page 1')`,
    'a Back chip naming where the search started',
  );
  await page.clickButton('Show search results');
  await page.waitFor(sidebarShown, 'the search results to open on request');
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-viewer"] [data-testid="search-result-location"]')?.textContent === 'Page 5'`,
    'PDF search result location for page 5',
  );
  await page.leaveSearch();
  // Clearing the query leaves the sidebar as the reader left it.
  await page.waitFor(sidebarShown, 'the sidebar to stay open after the search is cleared');
  await page.hideSidebar();

  // Focus mode (#45): page turns leave the toolbar hidden, and Esc leaves.
  await page.enterFocusMode(visibleScroller);
  await page.press('ArrowRight');
  await page.assertToolbarStaysHidden('ArrowRight in PDF focus mode');
  await page.press('Escape');
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"]').dataset.immersive !== 'true'`,
    'Esc to leave PDF focus mode',
  );

  // #238: Shift-click in PDF Continuous extends across 7 pages even after page 1 unmounts,
  // saving a highlight that covers every page from A to B (never silently truncated).
  {
    const multiPagePdf = buildMixedSizePdf(
      Array.from({ length: 8 }, (_, index) => ({
        width: 612,
        height: 792,
        runs: [
          { x: 72, y: 700, text: `ShiftPage ${index + 1} line one alpha beta`, size: 16 },
          { x: 72, y: 660, text: `ShiftPage ${index + 1} line two gamma delta`, size: 16 },
        ],
      })),
    );
    await page.evaluate(`(() => {
      const bytes = new Uint8Array(${JSON.stringify(Array.from(multiPagePdf))});
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'shift-select-8p.pdf', { type: 'application/pdf' }));
      const main = document.querySelector('main');
      main.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
      main.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    })()`);
    await page.waitFor(
      `[...document.querySelectorAll('[role="tab"]')].some((t) => t.textContent.includes('shift-select-8p') && t.getAttribute('aria-selected') === 'true')`,
      '#238: 8-page PDF opens in a new tab',
    );
    const activePdfViewer = `[...document.querySelectorAll('[data-testid="pdf-viewer"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;
    await page.waitFor(
      `${activePdfViewer}?.dataset.displayMode === 'continuous'`,
      '#238: 8-page PDF is in Continuous mode',
    );
    const activeText = `[data-testid="pdf-viewer"]:not([hidden]) [data-page-index="0"] .textLayer span`;
    await page.waitFor(
      `[...${activePdfViewer}.querySelectorAll('[data-page-index="0"] .textLayer span')].some((e) => e.textContent.includes('ShiftPage 1 line one'))`,
      '#238: page 1 text layer rendered',
    );

    const startRect = await page.textRect(activeText, 'ShiftPage 1 line one');
    assert(startRect, '#238: measurable click point on PDF page 1');
    await page.click(startRect.start);

    // Scroll to page 7 (index 6) so page 1 (index 0) unmounts from the virtualizer.
    await page.waitFor(
      `(() => {
        const scroller = ${visibleScroller};
        const target = ${activePdfViewer}.querySelector('[data-page-index="6"]');
        if (target) {
          target.scrollIntoView({ block: 'start' });
          return !${activePdfViewer}.querySelector('[data-page-index="0"]');
        }
        scroller.scrollTop = (scroller.scrollHeight * 6) / 8;
        return false;
      })()`,
      '#238: scrolled to page 7 and page 1 unmounted',
    );
    await page.waitFor(
      `[...${activePdfViewer}.querySelectorAll('[data-page-index="6"] .textLayer span')].some((e) => e.textContent.includes('ShiftPage 7 line two'))`,
      '#238: page 7 text layer rendered',
    );

    const endRect = await page.textRect(
      `[data-page-index="6"] .textLayer span`,
      'ShiftPage 7 line two',
    );
    assert(endRect, '#238: measurable Shift-click point on PDF page 7');
    await page.shiftClick(endRect.end);

    await page.waitFor(
      `document.querySelector('[data-testid="selection-popover"]')?.dataset.popoverMode === 'create'`,
      '#238: selection popover appears after virtualized PDF Continuous Shift-click',
    );
    await page.clickButton('Yellow highlight');
    await page.waitFor(
      `${activePdfViewer}.querySelector('[data-page-index="6"] [data-annotation-id]')`,
      '#238: saved cross-page PDF highlight paints on page 7',
    );

    // Scroll back to page 1 and verify the SAME highlight paints on page 1 (not truncated to pages 5–7!).
    await page.evaluate(`${visibleScroller}.scrollTop = 0`);
    await page.waitFor(
      `${activePdfViewer}.querySelector('[data-page-index="0"] [data-annotation-id]')`,
      '#238: saved cross-page PDF highlight paints on page 1 after scrolling back',
    );
    const page1Id = await page.evaluate(
      `${activePdfViewer}.querySelector('[data-page-index="0"] [data-annotation-id]')?.dataset.annotationId`,
    );
    assert(Boolean(page1Id), '#238: page 1 carries the saved highlight annotation id');

    // Also verify page 4 (an intermediate page that was unmounted during Shift-click) is highlighted.
    await page.waitFor(
      `(() => {
        const scroller = ${visibleScroller};
        const target = ${activePdfViewer}.querySelector('[data-page-index="3"]');
        if (target) {
          target.scrollIntoView({ block: 'start' });
          return Boolean(target.querySelector('[data-annotation-id="' + ${JSON.stringify(page1Id)} + '"]'));
        }
        scroller.scrollTop = (scroller.scrollHeight * 3) / 8;
        return false;
      })()`,
      '#238: intermediate unmounted page 4 carries the same highlight annotation id',
    );
  }
}

/**
 * Each PDF keeps its layout (#51); a new one starts from the last display and zoom.
 * A flow of its own, so a fresh browser guarantees the labelled PDF has never been
 * opened: the picker cycles through the library, and the first read pins a layout.
 */
export async function pdfLayoutFlow(page) {
  await openPdf(page);
  const viewer = `[...document.querySelectorAll('[data-testid="pdf-viewer"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;
  const control = (testId) =>
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="${testId}"]')`;
  // The viewer only reports the cover page in Two Pages, so leave `cover` out otherwise.
  const layoutIs = ({ displayMode, zoomMode, rotation, cover }) =>
    `(() => {
      const data = ${viewer}?.dataset;
      return data?.displayMode === '${displayMode}' && data.zoomMode === '${zoomMode}'
        && data.rotation === '${rotation}'
        && ${cover === undefined ? 'true' : `data.coverPageAlone === '${cover}'`};
    })()`;
  /** Where pages sit on screen: one spread shares a top, and its pages rise in left. */
  const pageBoxes = `(() => {
    const boxes = {};
    for (const element of ${viewer}.querySelectorAll('[data-page-index]')) {
      const r = element.getBoundingClientRect();
      boxes[element.dataset.pageIndex] = { top: Math.round(r.top), left: Math.round(r.left) };
    }
    return boxes;
  })()`;

  await page.hideSidebar();
  await scrollToPage(page, 0);
  await page.evaluate(`${control('pdf-mode-two-page')}.click()`);
  await page.waitFor(`${viewer}?.dataset.coverPageAlone === 'false'`, 'two pages, cover paired');
  await page.waitFor(
    `(() => {
      const b = ${pageBoxes};
      return b[0] !== undefined && b[1] !== undefined && b[0].top === b[1].top
        && b[0].left < b[1].left;
    })()`,
    'pages 1 and 2 to face each other',
  );
  await page.evaluate(`${control('pdf-cover-page-alone')}.click()`);
  await page.waitFor(`${viewer}?.dataset.coverPageAlone === 'true'`, 'the cover page alone');
  const boxes = await page.waitFor(
    `(() => {
      const b = ${pageBoxes};
      return b[0] !== undefined && b[1] !== undefined && b[2] !== undefined
        && b[1].top === b[2].top && b[1].left < b[2].left && b[0].left < b[1].left ? b : null;
    })()`,
    'page 1 alone, then pages 2 and 3 side by side',
  );
  assert(boxes[0].left < boxes[1].left, 'the cover sits before the first spread');
  await page.evaluate(`${control('pdf-rotate-button')}.click()`);
  await page.clickButton('Fit page');
  const chosen = { displayMode: 'two-page', zoomMode: 'fit-page', rotation: 90, cover: true };
  await page.waitFor(layoutIs(chosen), 'the chosen layout');

  // A PDF never opened before takes that display and zoom, but its own rotation and cover.
  await openLabelledPdf(page);
  const inherited = { displayMode: 'two-page', zoomMode: 'fit-page', rotation: 0, cover: false };
  await page.waitFor(layoutIs(inherited), 'the new PDF to inherit display and zoom only');

  // Printed page labels in the page box, and jumps by label or physical page.
  const pageInput = `document.querySelector('[data-testid="unified-toolbar"] input[aria-label="Page number"]')`;
  const pageCount = `${control('pdf-page-count')}?.textContent`;
  await page.waitFor(
    `${pageInput}?.value === 'i' && ${pageCount} === '(1 of 6)'`,
    'the printed label of the first page',
  );
  const jumpTo = async (value) => {
    await page.setInputValue(
      '[data-testid="unified-toolbar"] input[aria-label="Page number"]',
      value,
    );
    await page.evaluate(`${pageInput}.form.requestSubmit()`);
  };
  await jumpTo('2');
  await page.waitFor(
    `${pageInput}?.value === '2' && ${pageCount} === '(4 of 6)'`,
    'printed page 2 to be the fourth page',
  );
  await jumpTo('#2');
  await page.waitFor(
    `${pageInput}?.value === 'ii' && ${pageCount} === '(2 of 6)'`,
    '#2 to be the second page, shown by its label',
  );
  await jumpTo('vii');
  await page.waitFor(
    `${pageInput}?.getAttribute('aria-invalid') === 'true'`,
    'a label the document lacks to be rejected',
  );
  // No page is printed 5, so 5 is rejected rather than read as the fifth page.
  await jumpTo('5');
  await page.waitFor(
    `${pageInput}?.getAttribute('aria-invalid') === 'true' && ${pageCount} === '(2 of 6)'`,
    'a number no label claims to be rejected',
  );

  // The first PDF changes; the labelled one was shown in Two Pages and stays there.
  // `openPdf` closes the labelled tab on the way, so it reopens from a clean mount.
  await openPdf(page);
  // Every tab is titled "sample"; mark this one to close it later from another tab.
  await page.evaluate(
    `document.querySelector('[role="tab"][aria-selected="true"]').dataset.e2e = 'first-pdf'`,
  );
  await page.evaluate(`${control('pdf-mode-continuous')}.click()`);
  const changed = { displayMode: 'continuous', zoomMode: 'fit-page', rotation: 90 };
  await page.waitFor(layoutIs(changed), 'the first PDF switched to continuous');
  await openLabelledPdf(page);
  await page.waitFor(layoutIs(inherited), 'the labelled PDF keeping the layout it was shown');

  // Reopen from a clean mount: the store forgets a closed tab, so this reads the backend.
  // It is closed from the labelled tab, so the picker's next file is not the tab that
  // becomes active, which the picker would only re-select.
  await page.evaluate(
    `document.querySelector('[data-e2e="first-pdf"]').nextElementSibling.click()`,
  );
  await page.waitFor(`!document.querySelector('[data-e2e="first-pdf"]')`, 'the PDF tab to close');
  await openPdf(page);
  await page.waitFor(layoutIs(changed), 'reopening in the saved layout');
  await page.waitFor(
    `${viewer}.querySelector('[data-page-index] .textLayer span')`,
    'the reopened layout to render',
  );
}

/**
 * Pinch and ctrl-wheel zoom (#51), as Chromium reports a trackpad pinch: a wheel with
 * Ctrl held. In every layout and rotation the page point under the pointer stays
 * there, the pages redraw sharp, and the highlight, a selection, and an area capture
 * stay on the text. WebKit's gesture events are covered by the unit tests only.
 */
export async function pdfZoomFlow(page) {
  await page.clickButton('Show MindMap');
  await openPdf(page);
  await page.hideSidebar();
  const viewer = `[...document.querySelectorAll('[data-testid="pdf-viewer"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;
  const control = (testId) =>
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="${testId}"]')`;
  const zoomLevel = `${control('pdf-zoom-level')}?.textContent`;
  const content = `${visibleScroller}.firstElementChild`;
  await page.waitFor(
    `[...document.querySelectorAll(${JSON.stringify(TEXT)})].some((e) => e.textContent.includes('quick brown fox'))`,
    'the text layer to render',
  );

  const selected = 'quick brown fox';
  await page.selectText(TEXT, selected);
  await page.waitFor(excerptEnabled, 'a selection to enable excerpting');
  await page.clickButton('Excerpt to MindMap');
  await page.waitFor(
    `document.querySelector('[data-page-index="0"] [data-annotation-id]')`,
    'the highlight to paint',
  );

  /** The page under a client point, and how far across and down it the point is. */
  const pagePointAt = ({ x, y }) =>
    page.evaluate(`(() => {
      const element = document.elementsFromPoint(${x}, ${y}).find((e) => e.matches('[data-page-index]'));
      if (!element) return null;
      const r = element.getBoundingClientRect();
      return {
        pageIndex: Number(element.dataset.pageIndex),
        x: (${x} - r.left) / r.width,
        y: (${y} - r.top) / r.height,
      };
    })()`);
  /** The bounding box of the selected words' text, and of their highlight. */
  const boxes = `(() => {
    const union = (rects) => rects.reduce((box, r) => ({
      left: Math.min(box.left, r.left), top: Math.min(box.top, r.top),
      right: Math.max(box.right, r.right), bottom: Math.max(box.bottom, r.bottom),
    }), { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity });
    const marks = [...document.querySelectorAll('[data-page-index="0"] [data-annotation-id]')];
    let text = null;
    for (const element of document.querySelectorAll('[data-page-index="0"] .textLayer span')) {
      const node = element.firstChild;
      const index = node?.nodeType === Node.TEXT_NODE ? node.data.indexOf(${JSON.stringify(selected)}) : -1;
      if (index === -1) continue;
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + ${selected.length});
      text = union([...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0));
    }
    if (!text || marks.length === 0) return null;
    return { text, mark: union(marks.map((m) => m.getBoundingClientRect())) };
  })()`;
  /** A page's canvas holds a pixel per device pixel of its box: drawn at this scale. */
  const sharp = (pageIndex) => `(() => {
    const canvas = ${viewer}.querySelector('[data-page-index="${pageIndex}"] canvas');
    if (!canvas) return false;
    const r = canvas.getBoundingClientRect();
    return Math.abs(canvas.width - r.width * devicePixelRatio) <= 2
      && Math.abs(canvas.height - r.height * devicePixelRatio) <= 2;
  })()`;

  /**
   * Zooms in with two ctrl-wheel notches over `point`, checking the preview is only a
   * transform, then that release kept the page point under the pointer.
   */
  const pinchAt = async (point, label) => {
    const before = await pagePointAt(point);
    assert(before, `${label}: a page under the pointer`);
    const level = await page.evaluate(zoomLevel);
    // Each CDP call is a round trip, and on a loaded runner one can outlast the
    // hook's idle window: an evaluate after the wheels may then see the release, or
    // a second gesture, rather than the preview. So the page samples itself as each
    // wheel is handled. A capture listener on window runs before the scroller's
    // handler and a bubble one after it, which bounds when the handler ran.
    await page.evaluate(`(() => {
      const samples = (window.__pinchSamples = []);
      let started = 0;
      const before = () => { started = performance.now(); };
      const after = () => samples.push({
        started,
        handled: performance.now(),
        transform: ${content}.style.transform,
        level: ${zoomLevel},
      });
      window.addEventListener('wheel', before, { capture: true });
      window.addEventListener('wheel', after);
      window.__stopPinchSamples = () => {
        window.removeEventListener('wheel', before, { capture: true });
        window.removeEventListener('wheel', after);
        return samples;
      };
    })()`);
    // Both notches go out at once: awaiting one round trip before sending the next
    // lets a loaded runner handle them more than the idle window apart, which splits
    // one pinch into two gestures. The intermediate zoom can then be clamped where
    // the final one would not be — a spread that still fits the pane has nothing to
    // scroll — and the point under the pointer drifts for a reason the flow is not
    // testing.
    await Promise.all([page.wheel(point, -100, 2), page.wheel(point, -100, 2)]);
    // The sends return once the browser has taken the events, not once the page has
    // handled them, so wait for the samples rather than reading them straight away.
    await page.waitFor(
      'window.__pinchSamples.length >= 2',
      `${label}: both wheel notches reached the page`,
    );
    const samples = await page.evaluate('window.__stopPinchSamples()');
    assert(samples.length === 2, `${label}: both wheel notches reached the page`);
    const [first, second] = samples;
    for (const sample of samples) {
      assert(sample.transform.startsWith('scale('), `${label}: previews with a transform`);
    }
    assert(first.level === level, `${label}: does not re-render during the gesture`);
    // The first notch's idle timer is not due before it was set plus the window, and
    // no timer runs inside an event dispatch: handled before then, the second notch
    // is certainly the same gesture. Later than that, it may rightly start another.
    if (second.handled < first.started + WHEEL_ZOOM_IDLE_MS) {
      assert(second.level === level, `${label}: does not re-render during the gesture`);
      const ratio = (sample) => Number(/^scale\(([^)]+)\)/.exec(sample.transform)?.[1]);
      assert(ratio(second) > ratio(first), `${label}: the second notch adds to the first`);
    } else {
      const gap = Math.round(second.handled - first.started);
      console.log(`     ${label}: notches handled ${gap} ms apart, so two gestures`);
    }
    await page.waitFor(
      `${zoomLevel} !== ${JSON.stringify(level)} && ${content}.style.transform === ''`,
      `${label}: the zoom to apply on release`,
    );
    await page.waitFor(sharp(before.pageIndex), `${label}: the page to redraw sharp`);
    const after = await pagePointAt(point);
    assert(after?.pageIndex === before.pageIndex, `${label}: the same page under the pointer`);
    assert(
      Math.abs(after.x - before.x) < 0.01 && Math.abs(after.y - before.y) < 0.01,
      `${label}: the same point under the pointer, was ${JSON.stringify(before)}, now ${JSON.stringify(after)}`,
    );
    const { text, mark } = await page.waitFor(boxes, `${label}: the highlight and its text`);
    for (const edge of ['left', 'top', 'right', 'bottom']) {
      assert(
        Math.abs(text[edge] - mark[edge]) < 4,
        `${label}: the highlight's ${edge} edge on the text (${text[edge]} vs ${mark[edge]})`,
      );
    }
  };
  /** The middle of the highlight, brought into view: the words themselves. */
  const overHighlight = () =>
    page.evaluate(`(() => {
      const mark = document.querySelector('[data-page-index="0"] [data-annotation-id]');
      mark.scrollIntoView({ block: 'center', inline: 'center' });
      const r = mark.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
  const reset = async () => {
    await page.clickButton('Fit width');
    await page.waitFor(`${viewer}?.dataset.zoomMode === 'fit-width'`, 'fit width again');
    await scrollToPage(page, 0);
  };

  // Continuous, then a single page.
  await scrollToPage(page, 0);
  await pinchAt(await overHighlight(), 'continuous');
  // A selection made in the zoomed layout is still the words under the drag.
  await page.selectText(TEXT, selected);
  await page.waitFor(
    `window.getSelection().toString().includes(${JSON.stringify(selected)})`,
    'a selection at the pinched zoom',
  );
  await page.evaluate(`window.getSelection().removeAllRanges()`);
  await reset();
  await page.evaluate(`${control('pdf-mode-single')}.click()`);
  await page.waitFor(`${viewer}?.dataset.displayMode === 'single'`, 'single page');
  await pinchAt(await overHighlight(), 'single page');
  await reset();

  // Two pages with the cover alone: over the left page of the 2–3 spread, which is
  // wider than the pane once zoomed, so it can stay put sideways too.
  await page.evaluate(`${control('pdf-mode-two-page')}.click()`);
  await page.waitFor(`${viewer}?.dataset.displayMode === 'two-page'`, 'two pages');
  await page.evaluate(`${control('pdf-cover-page-alone')}.click()`);
  await page.waitFor(`${viewer}?.dataset.coverPageAlone === 'true'`, 'the cover page alone');
  // A paged mode shows one spread, so turn to the 2-3 spread before pinching over it.
  await page.clickButton('Next Page');
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] input[aria-label="Page number"]')?.value === '2'`,
    'the 2-3 spread to come up',
  );
  const overSpread = await page.waitFor(
    `(() => {
      const second = ${viewer}.querySelector('[data-page-index="1"]');
      const third = ${viewer}.querySelector('[data-page-index="2"]');
      if (!second || !third) return null;
      const a = second.getBoundingClientRect();
      const b = third.getBoundingClientRect();
      const pane = ${visibleScroller}.getBoundingClientRect();
      if (Math.round(a.top) !== Math.round(b.top) || a.left < pane.left) return null;
      return { x: a.left + a.width * 0.3, y: a.top + Math.min(a.height * 0.3, 200) };
    })()`,
    'pages 2 and 3 side by side',
  );
  await pinchAt(overSpread, 'two pages, cover alone');
  await reset();
  await page.evaluate(`${control('pdf-mode-continuous')}.click()`);
  await page.waitFor(`${viewer}?.dataset.displayMode === 'continuous'`, 'continuous again');

  // Each rotation, over the highlighted words.
  for (const rotation of [90, 180, 270]) {
    await page.evaluate(`${control('pdf-rotate-button')}.click()`);
    await page.waitFor(`${viewer}?.dataset.rotation === '${rotation}'`, `rotated ${rotation}°`);
    await scrollToPage(page, 0);
    await page.waitFor(boxes, `the highlight at ${rotation}°`);
    await pinchAt(await overHighlight(), `rotated ${rotation}°`);
    if (rotation !== 270) await reset();
  }

  // An area capture at the pinched zoom, still rotated: the box sits where it was drawn.
  await page.clickButton('Capture area');
  const drawn = await page.waitFor(
    `(() => {
      const surface = ${viewer}.querySelector('[data-page-index="0"] [data-testid="pdf-capture-surface"]');
      if (!surface) return null;
      // The page is wider and taller than the pane by now: start inside both.
      const r = surface.getBoundingClientRect();
      const pane = ${visibleScroller}.getBoundingClientRect();
      const top = Math.max(r.top, pane.top) + 40;
      const left = Math.max(r.left, pane.left) + 40;
      return { from: { x: left, y: top }, to: { x: left + 120, y: top + 80 } };
    })()`,
    'capture mode',
  );
  await page.drag(drawn.from, drawn.to);
  const captured = await page.waitFor(
    `(() => {
      const box = ${viewer}.querySelector('[data-testid="pdf-capture-box"]');
      if (!box) return null;
      const r = box.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    })()`,
    'the capture box',
  );
  for (const [edge, expected] of [
    ['left', drawn.from.x],
    ['top', drawn.from.y],
    ['right', drawn.to.x],
    ['bottom', drawn.to.y],
  ]) {
    assert(
      Math.abs(captured[edge] - expected) < 3,
      `the capture box's ${edge} edge where it was drawn (${captured[edge]} vs ${expected})`,
    );
  }
  await page.clickButton('Capture area');

  // The pinched scale is the document's own: it comes back from a clean mount.
  const pinched = await page.evaluate(zoomLevel);
  await page.evaluate(closeActiveTab);
  await page.waitFor(`!${viewer}`, 'the PDF tab to close');
  await openPdf(page);
  await page.waitFor(
    `${viewer}?.dataset.zoomMode === 'custom' && ${zoomLevel} === ${JSON.stringify(pinched)}`,
    'reopening at the pinched zoom',
  );
}

/**
 * Builds a valid multi-page Helvetica PDF with custom page sizes (in points), optional
 * `/Rotate`, optional text runs, optional vector graphics commands (for image-only/no-text
 * pages), and optional embedded annotations (Highlight, Text, StrikeOut, Underline, FreeText, Link).
 */
function buildMixedSizePdf(pages) {
  const esc = (text) => text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const objects = [];
  // 1: Catalog, 2: Pages, 3: Helvetica font, then per-page (Page, Content, ...Annots [+ optional AP Form XObject]).
  const pageIds = [];
  let cursorId = 4;
  for (const spec of pages) {
    pageIds.push(cursorId);
    let extraCount = 0;
    for (const annot of spec.annots ?? []) {
      extraCount += 1 + (annot.apStream ? 1 : 0);
    }
    cursorId += 2 + extraCount;
  }
  const kids = [];
  const pageObjects = [];
  let nextId = 4;
  for (const spec of pages) {
    const pageId = nextId;
    const contentId = nextId + 1;
    nextId += 2;
    const annotIds = [];
    const annotObjects = [];
    for (const annot of spec.annots ?? []) {
      const annotId = nextId;
      nextId += 1;
      let apId = null;
      if (annot.apStream) {
        apId = nextId;
        nextId += 1;
      }
      annotIds.push(`${annotId} 0 R`);
      const parts = [
        '/Type /Annot',
        `/Subtype /${annot.subtype}`,
        `/Rect [${annot.rect.join(' ')}]`,
      ];
      if (annot.contents) parts.push(`/Contents (${esc(annot.contents)})`);
      if (annot.author) parts.push(`/T (${esc(annot.author)})`);
      if (annot.color) parts.push(`/C [${annot.color.join(' ')}]`);
      if (annot.quadPoints) parts.push(`/QuadPoints [${annot.quadPoints.join(' ')}]`);
      if (annot.destPageIndex !== undefined) {
        parts.push(`/Dest [${pageIds[annot.destPageIndex]} 0 R /Fit]`);
      }
      if (annot.uri !== undefined) {
        parts.push(`/A << /S /URI /URI (${esc(annot.uri)}) >>`);
      }
      if (apId !== null) {
        parts.push(`/AP << /N ${apId} 0 R >>`);
      }
      if (annot.extra) {
        parts.push(annot.extra);
      }
      annotObjects.push(`${annotId} 0 obj\n<< ${parts.join(' ')} >>\nendobj\n`);
      if (apId !== null) {
        const w = Math.max(1, annot.rect[2] - annot.rect[0]);
        const h = Math.max(1, annot.rect[3] - annot.rect[1]);
        const apBody = annot.apStream;
        annotObjects.push(
          `${apId} 0 obj\n<< /Type /XObject /Subtype /Form /BBox [0 0 ${w} ${h}] /Length ${Buffer.byteLength(apBody, 'utf8')} >>\nstream\n${apBody}\nendstream\nendobj\n`,
        );
      }
    }
    kids.push(`${pageId} 0 R`);
    const lines = [
      ...(spec.graphics ?? []),
      ...(spec.runs ?? []).map(
        (run) => `BT /F1 ${run.size ?? 18} Tf ${run.x} ${run.y} Td (${esc(run.text)}) Tj ET`,
      ),
    ];
    const stream = lines.join('\n');
    const annotsEntry = annotIds.length > 0 ? ` /Annots [${annotIds.join(' ')}]` : '';
    const rotateEntry = spec.rotate ? ` /Rotate ${spec.rotate}` : '';
    pageObjects.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${spec.width} ${spec.height}]${rotateEntry} /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R${annotsEntry} >>\nendobj\n`,
    );
    pageObjects.push(
      `${contentId} 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj\n`,
    );
    pageObjects.push(...annotObjects);
  }
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages.length} >>\nendobj\n`,
  );
  objects.push(
    '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n',
  );
  objects.push(...pageObjects);
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, 'utf8'));
    out += obj;
  }
  const xrefPos = Buffer.byteLength(out, 'utf8');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index < offsets.length; index += 1) {
    out += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'utf8');
}

/**
 * Real-browser regression for #220 and #226:
 * 1. Back restores both horizontal and vertical reading positions after rotated zoomed Find
 *    (same-page and cross-spread, keeping one history entry per search trip).
 * 2. Jumping from a short spread (440x220) to a tall spread (850x1100) in Two pages at Actual
 *    size and 180° brings the active highlight into the viewport on the first navigation.
 */
export async function pdfRotatedNavigationFlow(page, server) {
  const viewer = `[...document.querySelectorAll('[data-testid="pdf-viewer"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;
  const control = (testId) =>
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="${testId}"]')`;
  const pageField = `document.querySelector('[data-testid="unified-toolbar"] input[aria-label="Page number"]')?.value`;
  const overlayInViewport = (pageIndex) => `(() => {
    const scroller = ${visibleScroller};
    const mark = ${viewer}?.querySelector('[data-page-index="${pageIndex}"] [data-annotation-id="__search_active__"]');
    if (!scroller || !mark) return null;
    const s = scroller.getBoundingClientRect();
    const r = mark.getBoundingClientRect();
    return {
      inVertical: r.top >= s.top - 1 && r.bottom <= s.bottom + 1,
      inHorizontal: r.left >= s.left - 1 && r.right <= s.right + 1,
      scrollTop: Math.round(scroller.scrollTop),
      scrollLeft: Math.round(scroller.scrollLeft),
      markTop: Math.round(r.top),
      markBottom: Math.round(r.bottom),
      viewTop: Math.round(s.top),
      viewBottom: Math.round(s.bottom),
    };
  })()`;

  // ---- Part 1: Back restores horizontal + vertical reading position on sample.pdf ----
  await openPdf(page);
  await page.hideSidebar();
  await page.waitFor(
    `[...document.querySelectorAll(${JSON.stringify(TEXT)})].some((e) => e.textContent.includes('quick brown fox'))`,
    'sample.pdf text layer',
  );
  await page.evaluate(`${control('pdf-mode-single')}.click()`);
  await page.waitFor(`${viewer}?.dataset.displayMode === 'single'`, 'single-page mode');
  await page.evaluate(`${control('pdf-rotate-button')}.click()`);
  await page.evaluate(`${control('pdf-rotate-button')}.click()`);
  await page.waitFor(`${viewer}?.dataset.rotation === '180'`, '180° rotation');
  await page.clickButton('Actual size');
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-zoom-level"]')?.textContent === '100%'`,
    '100% zoom',
  );
  for (let step = 0; step < 8; step += 1) {
    await page.evaluate(
      `document.querySelector('[data-testid="unified-toolbar"] button[aria-label="Zoom in"]')?.click()`,
    );
  }
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-zoom-level"]')?.textContent === '300%'`,
    '300% zoom',
  );

  // Pan to (scrollLeft=42, scrollTop=60) and let scroll events settle.
  await page.evaluate(`(() => {
    const s = ${visibleScroller};
    s.scrollLeft = 42;
    s.scrollTop = 60;
  })()`);
  await page.waitFor(
    `Math.abs(${visibleScroller}.scrollLeft - 42) <= 1 && Math.abs(${visibleScroller}.scrollTop - 60) <= 1`,
    'initial pan to (42, 60)',
  );
  await new Promise((done) => setTimeout(done, 100));

  await page.setInputValue('[data-testid="search-input"]', 'quick brown fox');
  await page.waitFor(statusIs('1 of 1'), 'Find match at 180° 300%');
  const singleMatch = await page.waitFor(
    `(() => {
      const m = ${overlayInViewport(0)};
      return m && m.inVertical && m.inHorizontal && m.scrollTop > 500 && m.scrollLeft > 400 ? m : null;
    })()`,
    'rotated 180° match scrolled into view on both axes',
  );
  assert(
    singleMatch.inVertical && singleMatch.inHorizontal,
    `rotated match must be visible: ${JSON.stringify(singleMatch)}`,
  );
  await page.waitFor(
    `${viewer}?.querySelector('[data-testid="reader-back-chip"]')?.textContent === 'Back to page 1'`,
    'Back chip after same-page rotated Find',
  );

  // Clicking Back must restore BOTH scrollTop=60 and scrollLeft=42.
  await page.evaluate(`${viewer}.querySelector('[data-testid="reader-back-chip"]').click()`);
  await page.waitFor(
    `Math.abs(${visibleScroller}.scrollTop - 60) <= 2 && Math.abs(${visibleScroller}.scrollLeft - 42) <= 2`,
    'Back to restore both vertical (60) and horizontal (42) scroll positions',
  );

  // Forward returns to the match on both axes.
  await page.clickButton('Go forward');
  await page.waitFor(
    `Math.abs(${visibleScroller}.scrollTop - ${singleMatch.scrollTop}) <= 2 && Math.abs(${visibleScroller}.scrollLeft - ${singleMatch.scrollLeft}) <= 2`,
    'Forward to restore both vertical and horizontal match offsets',
  );
  await page.leaveSearch();

  // ---- Part 2: Short spread (440x220) -> tall spread (850x1100) in Two pages, Actual size, 180° ----
  await page.evaluate(closeActiveTab);
  await page.waitFor(`!${viewer}`, 'sample.pdf tab to close');

  const mixedPdf = buildMixedSizePdf([
    { width: 440, height: 220, runs: [{ x: 36, y: 170, text: 'Short spread left' }] },
    { width: 440, height: 220, runs: [{ x: 36, y: 170, text: 'Short spread right' }] },
    {
      width: 850,
      height: 1100,
      runs: [
        // Near unrotated top-left -> sits near bottom-right at 180° (y ≈ 1020 px).
        { x: 72, y: 1020, text: 'Tall page top target' },
        { x: 72, y: 540, text: 'Tall page middle target' },
      ],
    },
  ]);
  server.addAssetOverride((relative) => {
    if (
      relative.endsWith('.pdf') &&
      !relative.includes('footnotes') &&
      !relative.includes('labels') &&
      !relative.includes('protected')
    ) {
      return mixedPdf;
    }
    return null;
  });

  const reopenUpdatedPdf = async () => {
    await page.openUntil(
      `document.querySelector('[data-testid="source-recovery-dialog"]')?.checkVisibility({ visibilityProperty: true })`,
      'changed-file recovery dialog for overridden sample.pdf',
    );
    await page.clickButton('Use updated file');
    await page.waitFor(
      `${viewer}?.checkVisibility({ visibilityProperty: true })`,
      'updated PDF viewer',
    );
    for (const other of ['sample-labels', 'sample-footnotes', 'sample-protected']) {
      await page.evaluate(closeTab(other));
      await page.waitFor(
        `!document.querySelector('[aria-label="Close ${other}"]')`,
        `${other}, passed on the way, to close`,
      );
    }
  };

  // Reopen sample.pdf with our mixed-size PDF bytes, configure Two pages + Actual size + 180°
  // while the toolbar is wide, then narrow the viewport to 800x860 (~800x768 PDF pane) so 220px
  // fits vertically (maxScrollTop=0) while 1100px overflows vertically and both spreads (892px,
  // 850px) overflow horizontally.
  await reopenUpdatedPdf();
  await page.hideSidebar();
  await page.waitFor(
    `[...document.querySelectorAll(${JSON.stringify(TEXT)})].some((e) => e.textContent.includes('Short spread left'))`,
    'mixed-size PDF text layer',
  );
  await page.evaluate(`${control('pdf-mode-two-page')}.click()`);
  await page.waitFor(`${viewer}?.dataset.displayMode === 'two-page'`, 'two-page mode');
  await page.clickButton('Actual size');
  await page.waitFor(`${viewer}?.dataset.zoomMode === 'actual-size'`, 'actual-size zoom');
  while ((await page.evaluate(`${viewer}?.dataset.rotation`)) !== '180') {
    await page.evaluate(`${control('pdf-rotate-button')}.click()`);
  }
  await page.waitFor(`${viewer}?.dataset.rotation === '180'`, '180° rotation on mixed-size PDF');
  await page.setViewport(800, 860);
  await page.waitForReaderLayout();

  // Pan the short spread horizontally to scrollLeft=36 before searching so Back can be verified.
  await page.evaluate(`${visibleScroller}.scrollLeft = 36`);
  await page.waitFor(
    `Math.abs(${visibleScroller}.scrollLeft - 36) <= 1 && ${visibleScroller}.scrollTop === 0`,
    'short spread positioned at (36, 0)',
  );
  await new Promise((done) => setTimeout(done, 100));

  // First Find must jump to page 3 AND scroll both vertically and horizontally so the active
  // overlay sits inside the viewport immediately (no second Next match click needed).
  await page.setInputValue('[data-testid="search-input"]', 'Tall page');
  await page.waitFor(statusIs('1 of 2'), 'first match on tall page 3');
  await page.waitFor(`${pageField} === '3'`, 'turn to page 3 spread');
  const firstHit = await page.waitFor(overlayInViewport(2), 'active search highlight on page 3');
  assert(
    firstHit.scrollTop > 0 && firstHit.inVertical && firstHit.inHorizontal,
    `first cross-spread Find from short spread to tall spread must bring active highlight into viewport: ${JSON.stringify(firstHit)}`,
  );
  await page.waitFor(
    `${viewer}?.querySelector('[data-testid="reader-back-chip"]')?.textContent === 'Back to page 1'`,
    'Back chip after cross-spread Find',
  );

  // Step to match 2 on page 3: one-entry-per-search keeps Back pointing to page 1 at (36, 0).
  await page.clickButton('Next match');
  await page.waitFor(statusIs('2 of 2'), 'second match on tall page 3');
  const secondHit = await page.waitFor(overlayInViewport(2), 'second match overlay on page 3');
  assert(
    secondHit.inVertical && secondHit.inHorizontal,
    `second match must be visible: ${JSON.stringify(secondHit)}`,
  );
  await page.evaluate(`${viewer}.querySelector('[data-testid="reader-back-chip"]').click()`);
  await page.waitFor(`${pageField} === '1'`, 'cross-spread Back to return to spread 1');
  await page.waitFor(
    `Math.abs(${visibleScroller}.scrollLeft - 36) <= 2 && ${visibleScroller}.scrollTop === 0`,
    'cross-spread Back to restore horizontal scrollLeft=36 and scrollTop=0',
  );
  await page.leaveSearch();

  // ---- Part 3: Continuous mode jump from narrow page 1 to unmounted wide page 9 (1650x1100) ----
  await page.evaluate(closeActiveTab);
  await page.waitFor(`!${viewer}`, 'mixed-size PDF tab to close');
  server.clearAssetOverrides();

  const continuousWidePdf = buildMixedSizePdf([
    ...Array.from({ length: 8 }, (_, index) => ({
      width: 440,
      height: 220,
      runs: [{ x: 36, y: 170, text: `Narrow page ${index + 1}` }],
    })),
    {
      width: 1650,
      height: 1100,
      runs: [{ x: 30, y: 800, text: 'Wide continuous target' }],
    },
  ]);
  server.addAssetOverride((relative) => {
    if (
      relative.endsWith('.pdf') &&
      !relative.includes('footnotes') &&
      !relative.includes('labels') &&
      !relative.includes('protected')
    ) {
      return continuousWidePdf;
    }
    return null;
  });

  await page.setViewport(1440, 900);
  await reopenUpdatedPdf();
  await page.hideSidebar();
  await page.waitFor(
    `[...document.querySelectorAll(${JSON.stringify(TEXT)})].some((e) => e.textContent.includes('Narrow page 1'))`,
    '9-page continuous PDF text layer',
  );
  await page.evaluate(`${control('pdf-mode-continuous')}.click()`);
  await page.waitFor(`${viewer}?.dataset.displayMode === 'continuous'`, 'continuous mode');
  await page.clickButton('Actual size');
  await page.waitFor(`${viewer}?.dataset.zoomMode === 'actual-size'`, 'actual-size zoom');
  while ((await page.evaluate(`${viewer}?.dataset.rotation`)) !== '180') {
    await page.evaluate(`${control('pdf-rotate-button')}.click()`);
  }
  await page.waitFor(`${viewer}?.dataset.rotation === '180'`, '180° rotation on 9-page PDF');
  await page.setViewport(800, 860);
  await page.waitForReaderLayout();
  await page.evaluate(`${visibleScroller}.scrollTop = 0; ${visibleScroller}.scrollLeft = 0;`);
  await page.waitFor(
    `!document.querySelector('[data-continuous-row="8"]') && ${visibleScroller}.scrollTop === 0`,
    'page 9 outside rendered rows before Find',
  );

  // First Find must reveal the active overlay on BOTH axes without needing a second Next match click.
  await page.setInputValue('[data-testid="search-input"]', 'Wide continuous target');
  await page.waitFor(statusIs('1 of 1'), 'Find match on unmounted wide page 9');
  await page.waitFor(`${pageField} === '9'`, 'Continuous Find to move to page 9');
  const wideHit = await page.waitFor(
    `(() => {
      const m = ${overlayInViewport(8)};
      return m && m.scrollLeft > 500 ? m : null;
    })()`,
    'active search highlight on newly mounted wide page 9 with horizontal alignment',
  );
  assert(
    wideHit.inVertical && wideHit.inHorizontal,
    `first Continuous Find to an unmounted wide page must reveal overlay on both axes: ${JSON.stringify(wideHit)}`,
  );
}

/**
 * Real-browser regression for #228 (overlapping embedded annotation triggers above .textLayer,
 * intrinsic /Rotate StrikeOut orientation, keyboard focus & rotate lifecycle) and #216
 * (partial vs full no-text notice scoping and image-only/mixed PDF Find status).
 */
export async function pdfAnnotationsAndNoTextFlow(page, server) {
  const primaryModifier = process.platform === 'darwin' ? 4 : 2;
  const viewer = `[...document.querySelectorAll('[data-testid="pdf-viewer"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;
  const pageField = `document.querySelector('[data-testid="unified-toolbar"] input[aria-label="Page number"]')?.value`;
  const goToPageNumber = async (pageNum) => {
    const selector = '[data-testid="unified-toolbar"] input[aria-label="Page number"]';
    await page.evaluate(`(() => {
      const input = document.querySelector(${JSON.stringify(selector)});
      input?.focus();
    })()`);
    await page.waitFor(
      `document.activeElement === document.querySelector(${JSON.stringify(selector)})`,
      `focus Page number input before entering ${pageNum}`,
    );
    await page.setInputValue(selector, String(pageNum));
    await page.press('Enter');
    await page.waitFor(
      `${pageField} === ${JSON.stringify(String(pageNum))} && document.activeElement !== document.querySelector(${JSON.stringify(selector)}) && Boolean(document.querySelector('[data-page-index="${pageNum - 1}"]'))`,
      `navigate to page ${pageNum} via focused Page number input`,
    );
  };
  const overrideSamplePdf = (bytes) => {
    server.clearAssetOverrides();
    server.addAssetOverride((relative) => {
      if (
        relative.endsWith('.pdf') &&
        !relative.includes('footnotes') &&
        !relative.includes('labels') &&
        !relative.includes('protected')
      ) {
        return bytes;
      }
      return null;
    });
  };
  const reopenUpdatedPdf = async () => {
    await page.openUntil(
      `document.querySelector('[data-testid="source-recovery-dialog"]')?.checkVisibility({ visibilityProperty: true })`,
      'changed-file recovery dialog for overridden sample.pdf',
    );
    await page.clickButton('Use updated file');
    await page.waitFor(
      `${viewer}?.checkVisibility({ visibilityProperty: true })`,
      'updated PDF viewer',
    );
    for (const other of ['sample-labels', 'sample-footnotes', 'sample-protected']) {
      await page.evaluate(closeTab(other));
      await page.waitFor(
        `!document.querySelector('[aria-label="Close ${other}"]')`,
        `${other}, passed on the way, to close`,
      );
    }
  };

  // ---- Part 1 (#228): Overlapping Highlight+StrikeOut+Link, crossing FreeText with open corner, keyboard focus, resize & split-pane drag ----
  const sharedRect = [72, 680, 370, 712];
  const sharedQuadPoints = [72, 712, 370, 712, 72, 680, 370, 680];
  const cornerRect = [180, 540, 390, 572];
  const cornerQuadPoints = [180, 572, 390, 572, 180, 540, 390, 540];
  const annotationsPdf = buildMixedSizePdf([
    {
      width: 612,
      height: 792,
      runs: [
        { x: 72, y: 688, text: 'Highlighted passage stays selectable' },
        { x: 180, y: 548, text: 'Corner prose stays selectable' },
      ],
      annots: [
        {
          subtype: 'Highlight',
          rect: sharedRect,
          quadPoints: sharedQuadPoints,
          author: 'Reviewer',
          contents: 'Highlight comment text',
          color: [1, 0.9, 0.2],
        },
        {
          subtype: 'StrikeOut',
          rect: sharedRect,
          quadPoints: sharedQuadPoints,
          author: 'Copyeditor',
          contents: 'Delete this phrase',
          color: [0.9, 0.1, 0.2],
        },
        // Internal link shares the EXACT same rect as Highlight + StrikeOut (#228).
        {
          subtype: 'Link',
          rect: sharedRect,
          destPageIndex: 1,
        },
        {
          subtype: 'Text',
          rect: [470, 680, 498, 708],
          author: 'Editor',
          contents: 'Sticky note body',
          color: [1, 0.85, 0.2],
        },
        // Two L-shaped crossing FreeText rects; bottom-right corner of their bounding box holds cornerRect.
        {
          subtype: 'FreeText',
          rect: [72, 600, 420, 636],
          author: 'Author A',
          contents: 'Horizontal FreeText note',
          color: [1, 0.9, 0.2],
        },
        {
          subtype: 'FreeText',
          rect: [72, 520, 120, 636],
          author: 'Author B',
          contents: 'Vertical FreeText note',
          color: [1, 0.9, 0.2],
        },
        {
          subtype: 'Highlight',
          rect: cornerRect,
          quadPoints: cornerQuadPoints,
          author: 'Corner Reviewer',
          contents: 'Independent corner highlight',
          color: [1, 0.9, 0.2],
        },
      ],
    },
    {
      width: 612,
      height: 792,
      runs: [
        { x: 72, y: 700, text: 'Surrounding prose stays selectable' },
        { x: 72, y: 668, text: 'Second page destination' },
      ],
      annots: [
        // 3x3 adjacent internal links covering x in [120, 300], y in [560, 650], jumping back to page 1.
        ...Array.from({ length: 9 }, (_, idx) => {
          const row = Math.floor(idx / 3);
          const col = idx % 3;
          const x1 = 120 + col * 60;
          const y1 = 560 + row * 30;
          return {
            subtype: 'Link',
            rect: [x1, y1, x1 + 60, y1 + 30],
            destPageIndex: 0,
          };
        }),
        // Highlight centered inside the middle cell of the 3x3 adjacent link grid.
        {
          subtype: 'Highlight',
          rect: [186, 594, 234, 616],
          quadPoints: [186, 616, 234, 616, 186, 594, 234, 594],
          author: 'Grid Reviewer',
          contents: 'Center cell highlight note',
          color: [1, 0.9, 0.2],
        },
        // FreeText partially covered on the left by the bottom-right link cell, uncovered on [300..430].
        {
          subtype: 'FreeText',
          rect: [260, 548, 430, 596],
          author: 'Partial Author',
          contents: 'Partially covered FreeText note',
          color: [1, 0.9, 0.2],
        },
      ],
    },
  ]);
  overrideSamplePdf(annotationsPdf);
  await openPdf(page);
  await page.hideSidebar();
  await page.waitFor(
    `[...document.querySelectorAll(${JSON.stringify(TEXT)})].some((e) => e.textContent.includes('Corner prose stays selectable'))`,
    'embedded annotations fixture text layer',
  );
  // 4 triggers on page 1: Highlight+StrikeOut (merged, shifted outside Link), Text, FreeText+FreeText (merged compact), Corner Highlight.
  await page.waitFor(
    `document.querySelectorAll('[data-page-index="0"] [data-testid="pdf-embedded-annotation-trigger"]').length === 4`,
    'all four embedded annotation triggers on page 1',
  );

  // Real pointer hit-test and click on the merged Highlight+StrikeOut trigger (shifted outside the intersecting Link).
  const mergedHit = await page.evaluate(`(() => {
    const trigger = document.querySelector('[data-page-index="0"] [data-testid="pdf-embedded-annotation-trigger"][data-annotation-subtype="Highlight+StrikeOut"]');
    const link = document.querySelector('[data-page-index="0"] [data-testid="pdf-internal-link"]');
    const tr = trigger.getBoundingClientRect();
    const lr = link.getBoundingClientRect();
    const cx = tr.left + tr.width / 2;
    const cy = tr.top + tr.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    return {
      cx,
      cy,
      hitIsTrigger: trigger.contains(hit),
      key: trigger.dataset.embeddedAnnotationKey,
      linkCx: lr.left + lr.width / 2,
      linkCy: lr.top + lr.height / 2,
      linkHitIsLink: link.contains(document.elementFromPoint(lr.left + lr.width / 2, lr.top + lr.height / 2)),
    };
  })()`);
  assert(
    mergedHit.hitIsTrigger && mergedHit.linkHitIsLink,
    `both the link-avoiding annotation trigger and the intersecting internal link must be independently hit-testable: ${JSON.stringify(mergedHit)}`,
  );
  await page.click({ x: mergedHit.cx, y: mergedHit.cy });
  const mergedItems = await page.waitFor(
    `(() => {
      const popover = document.querySelector('[data-testid="pdf-embedded-annotation-popover"]');
      if (!popover || popover.dataset.pinned !== 'true') return null;
      const items = [...popover.querySelectorAll('[data-testid="pdf-embedded-annotation-item"]')];
      if (items.length !== 2) return null;
      return items.map((item) => ({
        subtype: item.dataset.annotationSubtype,
        author: item.querySelector('[data-testid="pdf-embedded-annotation-author"]')?.textContent ?? '',
        body: item.querySelector('[data-testid="pdf-embedded-annotation-popover-contents"]')?.textContent ?? '',
      }));
    })()`,
    'merged popover listing both Highlight and StrikeOut annotations',
  );
  assert(
    mergedItems[0].subtype === 'Highlight' &&
      mergedItems[0].author === 'Reviewer' &&
      mergedItems[0].body === 'Highlight comment text' &&
      mergedItems[1].subtype === 'StrikeOut' &&
      mergedItems[1].author === 'Copyeditor' &&
      mergedItems[1].body === 'Delete this phrase',
    `expected both overlapping annotations in popover, got: ${JSON.stringify(mergedItems)}`,
  );

  // Keyboard flow: Escape restores focus to trigger 1, Tab moves to trigger 2 (Text), Enter opens trigger 2,
  // and Cmd/Ctrl+R rotates the PDF and immediately dismisses the stale pinned popover.
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="pdf-embedded-annotation-popover"]')`,
    'Escape to dismiss merged popover',
  );
  const focusAfterEsc = await page.evaluate(
    `document.activeElement?.getAttribute('data-embedded-annotation-key')`,
  );
  assert(
    focusAfterEsc === mergedHit.key,
    `Escape must return focus to the triggering button (${mergedHit.key}), got: ${focusAfterEsc}`,
  );
  await page.press('Tab');
  const focusAfterTab = await page.evaluate(
    `document.activeElement?.getAttribute('data-annotation-subtype')`,
  );
  assert(
    focusAfterTab === 'Text',
    `Tab after Escape must advance directly to the next embedded annotation trigger (Text), got: ${focusAfterTab}`,
  );
  await page.press('Enter');
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-embedded-annotation-popover"]')?.dataset.pinned === 'true' && document.querySelector('[data-testid="pdf-embedded-annotation-popover"]')?.textContent.includes('Sticky note body')`,
    'Enter on second trigger to open pinned sticky note popover',
  );
  await page.press('r', 'KeyR', primaryModifier);
  await page.waitFor(
    `${viewer}?.dataset.rotation === '90' && !document.querySelector('[data-testid="pdf-embedded-annotation-popover"]')`,
    'rotate shortcut to rotate page and close stale pinned popover',
  );
  for (let step = 0; step < 3; step += 1) {
    await page.press('r', 'KeyR', primaryModifier);
  }
  await page.waitFor(`${viewer}?.dataset.rotation === '0'`, 'rotation back to 0°');

  // Crossing FreeText group renders a compact badge: both FreeText notes are readable, while the empty
  // corner of their bounding box keeps prose drag-selectable AND the independent Highlight clickable.
  const freeTextHit = await page.evaluate(`(() => {
    const group = document.querySelector('[data-page-index="0"] [data-testid="pdf-embedded-annotation-trigger"][data-annotation-subtype="FreeText+FreeText"]');
    const corner = document.querySelector('[data-page-index="0"] [data-testid="pdf-embedded-annotation-trigger"][data-annotation-subtype="Highlight"]');
    const gr = group.getBoundingClientRect();
    const cr = corner.getBoundingClientRect();
    return {
      groupCx: gr.left + gr.width / 2,
      groupCy: gr.top + gr.height / 2,
      groupHit: group.contains(document.elementFromPoint(gr.left + gr.width / 2, gr.top + gr.height / 2)),
      cornerCx: cr.left + cr.width / 2,
      cornerCy: cr.top + cr.height / 2,
      cornerHit: corner.contains(document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2)),
    };
  })()`);
  assert(
    freeTextHit.groupHit && freeTextHit.cornerHit,
    `crossing FreeText group and independent corner Highlight must both be hit-testable: ${JSON.stringify(freeTextHit)}`,
  );
  await page.click({ x: freeTextHit.groupCx, y: freeTextHit.groupCy });
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-embedded-annotation-popover"]')?.textContent.includes('Horizontal FreeText note') && document.querySelector('[data-testid="pdf-embedded-annotation-popover"]')?.textContent.includes('Vertical FreeText note')`,
    'crossing FreeText group popover listing both FreeText comments',
  );
  await page.click({ x: freeTextHit.cornerCx, y: freeTextHit.cornerCy });
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-embedded-annotation-popover"]')?.textContent.includes('Independent corner highlight')`,
    'independent Highlight trigger in FreeText bounding-box corner',
  );

  // Resizing the window from 1440px -> 960px closes the pinned popover instead of leaving it at stale coordinates.
  await page.setViewport(960, 900);
  await page.waitFor(
    `!document.querySelector('[data-testid="pdf-embedded-annotation-popover"]')`,
    'window resize to close pinned popover',
  );
  await page.setViewport(1440, 900);
  await page.waitForReaderLayout();

  // Dragging the split-pane separator closes an open pinned popover immediately.
  await page.clickButton('Show MindMap');
  await page.waitFor(
    `Boolean(document.querySelector('[role="separator"]'))`,
    'split-pane separator',
  );
  await page.waitForReaderLayout();
  const cornerAfterSplit = await page.evaluate(`(() => {
    const corner = document.querySelector('[data-page-index="0"] [data-testid="pdf-embedded-annotation-trigger"][data-annotation-subtype="Highlight"]');
    const r = corner.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await page.click(cornerAfterSplit);
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-embedded-annotation-popover"]')?.dataset.pinned === 'true'`,
    'pinned popover before split-pane drag',
  );
  const sepPoint = await page.evaluate(`(() => {
    const sep = document.querySelector('[role="separator"]');
    const r = sep.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await page.drag(sepPoint, { x: sepPoint.x - 140, y: sepPoint.y });
  await page.waitFor(
    `!document.querySelector('[data-testid="pdf-embedded-annotation-popover"]')`,
    'split-pane drag to close pinned popover',
  );
  await page.clickButton('Hide MindMap');
  await page.waitForReaderLayout();

  // Dragging across prose inside the empty corner of the crossing FreeText bounding box selects text cleanly.
  await page.selectText('[data-page-index="0"] .textLayer span', 'Corner prose');
  const cornerSelected = await page.evaluate(`window.getSelection()?.toString() ?? ''`);
  assert(
    cornerSelected.includes('Corner prose'),
    `prose in crossing FreeText bounding-box corner must remain selectable, got: ${JSON.stringify(cornerSelected)}`,
  );

  // StrikeOut overlay adds no duplicate line or fill — pdf.js paints the single PDF line on canvas (#250).
  const strikeOverlay = await page.evaluate(`(() => {
    const visual = document.querySelector('[data-page-index="0"] [data-testid="pdf-embedded-annotation"][data-annotation-subtype="StrikeOut"]');
    if (!visual) return null;
    const style = getComputedStyle(visual);
    return {
      borderBottomWidth: style.borderBottomWidth,
      backgroundColor: style.backgroundColor,
      hasDuplicateLine: Boolean(visual.querySelector('[data-testid="pdf-embedded-strikeout-line"]')),
    };
  })()`);
  assert(
    strikeOverlay &&
      strikeOverlay.borderBottomWidth === '0px' &&
      strikeOverlay.backgroundColor === 'rgba(0, 0, 0, 0)' &&
      !strikeOverlay.hasDuplicateLine,
    `StrikeOut overlay must not paint a duplicate line over pdf.js canvas: ${JSON.stringify(strikeOverlay)}`,
  );

  // Real pointer click on the intersecting internal link jumps to page 2.
  const linkCenter = await page.evaluate(`(() => {
    const link = document.querySelector('[data-page-index="0"] [data-testid="pdf-internal-link"]');
    const r = link.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await page.click(linkCenter);
  await page.waitFor(
    `${pageField} === '2'`,
    'real pointer click on intersecting internal link to jump to page 2',
  );

  // ---- Part 1b (#228): 3x3 adjacent link grid + partially covered FreeText on page 2 ----
  await page.waitFor(
    `document.querySelectorAll('[data-page-index="1"] [data-testid="pdf-embedded-annotation-trigger"]').length === 2 && document.querySelectorAll('[data-page-index="1"] [data-testid="pdf-internal-link"]').length === 9`,
    '3x3 adjacent links and two embedded annotation triggers on page 2',
  );
  // Ensure page 2's top half is scrolled cleanly into view before hit-testing.
  await page.evaluate(
    `document.querySelector('[data-page-index="1"]').scrollIntoView({ block: 'start' })`,
  );
  await page.waitFor(
    `(() => {
      const r = document.querySelector('[data-page-index="1"] [data-testid="pdf-embedded-annotation-trigger"]')?.getBoundingClientRect();
      return r && r.top >= 40 && r.bottom <= window.innerHeight - 20;
    })()`,
    'page 2 triggers visible inside viewport',
  );

  const page2Hits = await page.evaluate(`(() => {
    const gridHl = document.querySelector('[data-page-index="1"] [data-testid="pdf-embedded-annotation-trigger"][data-annotation-subtype="Highlight"]');
    const partialFt = document.querySelector('[data-page-index="1"] [data-testid="pdf-embedded-annotation-trigger"][data-annotation-subtype="FreeText"]');
    const partialFtVisual = document.querySelector('[data-page-index="1"] [data-testid="pdf-embedded-annotation"][data-annotation-subtype="FreeText"]');
    const centerLink = document.querySelectorAll('[data-page-index="1"] [data-testid="pdf-internal-link"]')[4];
    const gr = gridHl.getBoundingClientRect();
    const fr = partialFt.getBoundingClientRect();
    const fvr = partialFtVisual.getBoundingClientRect();
    const lr = centerLink.getBoundingClientRect();
    const gridCx = gr.left + gr.width / 2;
    const gridCy = gr.top + gr.height / 2;
    const ftCx = fr.left + fr.width / 2;
    const ftCy = fr.top + fr.height / 2;
    const linkCx = lr.left + lr.width / 2;
    const linkCy = lr.top + lr.height / 2;
    return {
      gridCx,
      gridCy,
      gridHit: gridHl.contains(document.elementFromPoint(gridCx, gridCy)),
      ftCx,
      ftCy,
      ftHit: partialFt.contains(document.elementFromPoint(ftCx, ftCy)),
      ftInsideOwnVisual:
        ftCx >= fvr.left && ftCx <= fvr.right && ftCy >= fvr.top && ftCy <= fvr.bottom,
      linkCx,
      linkCy,
      linkHit: centerLink.contains(document.elementFromPoint(linkCx, linkCy)),
    };
  })()`);
  assert(
    page2Hits.gridHit && page2Hits.ftHit && page2Hits.ftInsideOwnVisual && page2Hits.linkHit,
    `3x3-escaped Highlight, partially-covered FreeText (inside its uncovered area), and center link must all be independently hit-testable: ${JSON.stringify(page2Hits)}`,
  );

  // Real pointer clicks open both annotations and do not trigger link jumps.
  await page.click({ x: page2Hits.gridCx, y: page2Hits.gridCy });
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-embedded-annotation-popover"]')?.textContent.includes('Center cell highlight note') && ${pageField} === '2'`,
    'clicking 3x3-escaped Highlight trigger opens its comment without jumping',
  );
  await page.click({ x: page2Hits.ftCx, y: page2Hits.ftCy });
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-embedded-annotation-popover"]')?.textContent.includes('Partially covered FreeText note') && ${pageField} === '2'`,
    'clicking partially-covered FreeText trigger opens its comment without jumping',
  );
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="pdf-embedded-annotation-popover"]')`,
    'Escape closes page 2 annotation popover',
  );

  // Surrounding prose on page 2 remains drag-selectable.
  await page.selectText('[data-page-index="1"] .textLayer span', 'Surrounding prose');
  const surroundingSelected = await page.evaluate(`window.getSelection()?.toString() ?? ''`);
  assert(
    surroundingSelected.includes('Surrounding prose'),
    `surrounding prose on page 2 must remain drag-selectable, got: ${JSON.stringify(surroundingSelected)}`,
  );

  // Real pointer click on the center link of the 3x3 grid still jumps back to page 1.
  await page.click({ x: page2Hits.linkCx, y: page2Hits.linkCy });
  await page.waitFor(
    `${pageField} === '1'`,
    'real pointer click on center cell of 3x3 link grid to jump back to page 1',
  );

  // ---- Part 1c (#228): /Annots order invariance (Highlight+Link next to fixed FreeText in both orders) ----
  await page.evaluate(closeActiveTab);
  await page.waitFor(`!${viewer}`, 'first annotations PDF tab to close');

  const linkNearFtRect = [72, 680, 300, 712];
  const linkNearFtQuad = [72, 712, 300, 712, 72, 680, 300, 680];
  const adjacentFtRect = [308, 668, 460, 720];
  const orderInvariancePdf = buildMixedSizePdf([
    {
      width: 612,
      height: 792,
      runs: [{ x: 72, y: 688, text: 'Order A linked highlight next to FreeText' }],
      annots: [
        { subtype: 'Link', rect: linkNearFtRect, destPageIndex: 2 },
        {
          subtype: 'Highlight',
          rect: linkNearFtRect,
          quadPoints: linkNearFtQuad,
          author: 'Reviewer A',
          contents: 'Order A highlight comment',
          color: [1, 0.9, 0.2],
        },
        {
          subtype: 'FreeText',
          rect: adjacentFtRect,
          author: 'Editor A',
          contents: 'Order A FreeText comment',
          color: [1, 0.9, 0.2],
        },
      ],
    },
    {
      width: 612,
      height: 792,
      runs: [{ x: 72, y: 688, text: 'Order B linked highlight next to FreeText' }],
      annots: [
        { subtype: 'Link', rect: linkNearFtRect, destPageIndex: 2 },
        {
          subtype: 'FreeText',
          rect: adjacentFtRect,
          author: 'Editor B',
          contents: 'Order B FreeText comment',
          color: [1, 0.9, 0.2],
        },
        {
          subtype: 'Highlight',
          rect: linkNearFtRect,
          quadPoints: linkNearFtQuad,
          author: 'Reviewer B',
          contents: 'Order B highlight comment',
          color: [1, 0.9, 0.2],
        },
      ],
    },
    {
      width: 612,
      height: 792,
      runs: [{ x: 72, y: 688, text: 'Page three target' }],
    },
  ]);
  overrideSamplePdf(orderInvariancePdf);
  await reopenUpdatedPdf();
  await page.hideSidebar();

  for (const [pageIdx, label] of [
    [0, 'A'],
    [1, 'B'],
  ]) {
    await goToPageNumber(pageIdx + 1);
    await page.waitFor(
      `document.querySelectorAll('[data-page-index="${pageIdx}"] [data-testid="pdf-embedded-annotation-trigger"]').length === 2`,
      `Order ${label} triggers`,
    );
    await page.evaluate(
      `document.querySelector('[data-page-index="${pageIdx}"]').scrollIntoView({ block: 'start' })`,
    );
    const hits = await page.evaluate(`(() => {
      const hl = document.querySelector('[data-page-index="${pageIdx}"] [data-testid="pdf-embedded-annotation-trigger"][data-annotation-subtype="Highlight"]');
      const ft = document.querySelector('[data-page-index="${pageIdx}"] [data-testid="pdf-embedded-annotation-trigger"][data-annotation-subtype="FreeText"]');
      const link = document.querySelector('[data-page-index="${pageIdx}"] [data-testid="pdf-internal-link"]');
      const hr = hl.getBoundingClientRect();
      const fr = ft.getBoundingClientRect();
      const lr = link.getBoundingClientRect();
      const hCx = hr.left + hr.width / 2;
      const hCy = hr.top + hr.height / 2;
      const fCx = fr.left + fr.width / 2;
      const fCy = fr.top + fr.height / 2;
      const lCx = lr.left + lr.width / 2;
      const lCy = lr.top + lr.height / 2;
      return {
        hCx,
        hCy,
        hlHit: hl.contains(document.elementFromPoint(hCx, hCy)),
        fCx,
        fCy,
        ftHit: ft.contains(document.elementFromPoint(fCx, fCy)),
        lCx,
        lCy,
        linkHit: link.contains(document.elementFromPoint(lCx, lCy)),
      };
    })()`);
    assert(
      hits.hlHit && hits.ftHit && hits.linkHit,
      `Order ${label}: Highlight, adjacent FreeText, and Link must all be independently hit-testable: ${JSON.stringify(hits)}`,
    );
    await page.click({ x: hits.hCx, y: hits.hCy });
    await page.waitFor(
      `document.querySelector('[data-testid="pdf-embedded-annotation-popover"]')?.textContent.includes('Order ${label} highlight comment')`,
      `Order ${label} Highlight click opens Highlight comment (not FreeText)`,
    );
    await page.click({ x: hits.fCx, y: hits.fCy });
    await page.waitFor(
      `document.querySelector('[data-testid="pdf-embedded-annotation-popover"]')?.textContent.includes('Order ${label} FreeText comment')`,
      `Order ${label} FreeText click opens FreeText comment`,
    );
    await page.press('Escape');
    await page.waitFor(
      `!document.querySelector('[data-testid="pdf-embedded-annotation-popover"]')`,
      `Order ${label} Escape closes popover`,
    );
    await page.click({ x: hits.lCx, y: hits.lCy });
    await page.waitFor(`${pageField} === '3'`, `Order ${label} Link click jumps to page 3`);
  }

  // ---- Part 1d (#228): Full-page link (-> p. 2) + nested small link (-> p. 3) + 20 docked notes at 960x600 with MindMap & Inspector ----
  await page.evaluate(closeActiveTab);
  await page.waitFor(`!${viewer}`, 'order invariance PDF tab to close');

  const smallLinkRect = [200, 620, 320, 660];
  const twentyDockedAnnots = Array.from({ length: 20 }, (_, idx) => {
    const col = idx % 4;
    const row = Math.floor(idx / 4);
    const x1 = 40 + col * 130;
    const y1 = 700 - row * 110;
    const x2 = x1 + 90;
    const y2 = y1 + 24;
    return {
      subtype: 'Highlight',
      rect: [x1, y1, x2, y2],
      quadPoints: [x1, y2, x2, y2, x1, y1, x2, y1],
      author: `Dock Reviewer ${idx + 1}`,
      contents: `Docked comment #${idx + 1}`,
      color: [1, 0.9, 0.2],
    };
  });
  const fullPageLinkPdf = buildMixedSizePdf([
    {
      width: 612,
      height: 792,
      runs: [{ x: 200, y: 632, text: 'Small link inside full-page link' }],
      annots: [
        { subtype: 'Link', rect: [0, 0, 612, 792], destPageIndex: 1 },
        { subtype: 'Link', rect: smallLinkRect, destPageIndex: 2 },
        ...twentyDockedAnnots,
      ],
    },
    {
      width: 612,
      height: 792,
      runs: [{ x: 72, y: 688, text: 'Full-page link destination page two' }],
    },
    {
      width: 612,
      height: 792,
      runs: [{ x: 72, y: 688, text: 'Small nested link destination page three' }],
    },
  ]);
  overrideSamplePdf(fullPageLinkPdf);
  await reopenUpdatedPdf();
  await page.hideSidebar();
  await page.clickButton('Show MindMap');
  await page.clickButton('Show inspector');
  await page.setViewport(960, 600);
  await page.waitForReaderLayout();
  await page.waitFor(
    `document.querySelectorAll('[data-testid="pdf-embedded-annotation-dock"] [data-testid="pdf-embedded-annotation-trigger"]').length === 20 && document.querySelectorAll('[data-page-index="0"] [data-testid="pdf-internal-link"]').length === 2`,
    '20 off-page dock triggers and both full-page + nested small links at 960x600',
  );
  assert(
    await page.evaluate(
      `document.querySelectorAll('[data-page-index="0"] [data-testid="pdf-embedded-annotation-trigger"]').length === 0`,
    ),
    'no in-page badge may sit over links when routed to the off-page dock',
  );

  // Verify the dock stays bounded and scrollable while keeping a healthy PDF scroll viewport height.
  const dockMetrics = await page.evaluate(`(() => {
    const dock = document.querySelector('[data-testid="pdf-embedded-annotation-dock"]');
    const scroller = ${visibleScroller};
    return {
      dockHeight: Math.round(dock.getBoundingClientRect().height),
      dockScrollHeight: dock.scrollHeight,
      dockClientHeight: dock.clientHeight,
      pdfViewportHeight: Math.round(scroller.getBoundingClientRect().height),
    };
  })()`);
  assert(
    dockMetrics.dockHeight <= 120 &&
      dockMetrics.dockScrollHeight > dockMetrics.dockClientHeight &&
      dockMetrics.pdfViewportHeight >= 240,
    `off-page dock must cap height and scroll without squeezing the PDF viewport at 960x600: ${JSON.stringify(dockMetrics)}`,
  );

  // 1. Scroll the dock to reveal the 20th (last) note and open it with a real pointer click.
  const lastDockPoint = await page.evaluate(`(() => {
    const dock = document.querySelector('[data-testid="pdf-embedded-annotation-dock"]');
    dock.scrollTop = dock.scrollHeight;
    const triggers = [...dock.querySelectorAll('[data-testid="pdf-embedded-annotation-trigger"]')];
    const last = triggers.at(-1);
    last.scrollIntoView({ block: 'nearest' });
    const r = last.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    return { x, y, hit: last.contains(document.elementFromPoint(x, y)) };
  })()`);
  assert(
    lastDockPoint.hit,
    `20th docked annotation trigger must be hit-testable after scrolling dock: ${JSON.stringify(lastDockPoint)}`,
  );
  await page.click(lastDockPoint);
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-embedded-annotation-popover"]')?.textContent.includes('Docked comment #20') && ${pageField} === '1'`,
    'clicking 20th docked trigger opens its comment popover on page 1',
  );
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="pdf-embedded-annotation-popover"]')`,
    'Escape closes docked comment popover',
  );

  // 2. Real pointer click on the small nested link jumps to page 3 (unblocked by any badge or dock).
  await page.evaluate(
    `document.querySelector('[data-page-index="0"] [data-testid="pdf-internal-link"][data-target-page="2"]').scrollIntoView({ block: 'center' })`,
  );
  const smallLinkPoint = await page.evaluate(`(() => {
    const link = document.querySelector('[data-page-index="0"] [data-testid="pdf-internal-link"][data-target-page="2"]');
    const r = link.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    return { x, y, hit: link.contains(document.elementFromPoint(x, y)) };
  })()`);
  assert(
    smallLinkPoint.hit,
    `small nested link must remain 100% hit-testable at 960x600: ${JSON.stringify(smallLinkPoint)}`,
  );
  await page.click(smallLinkPoint);
  await page.waitFor(`${pageField} === '3'`, 'small nested link jumps to page 3');

  // 3. Return to page 1 via focused Page number input + Enter, then click the full-page link -> page 2.
  await goToPageNumber(1);
  await page.evaluate(
    `document.querySelector('[data-page-index="0"]').scrollIntoView({ block: 'start' })`,
  );
  const fullLinkPoint = await page.evaluate(`(() => {
    const scroller = ${visibleScroller};
    const sr = scroller.getBoundingClientRect();
    const link = document.querySelector('[data-page-index="0"] [data-testid="pdf-internal-link"][data-target-page="1"]');
    const r = link.getBoundingClientRect();
    const x = Math.max(r.left, sr.left) + 24;
    const y = Math.max(r.top, sr.top) + 24;
    return { x, y, hit: link.contains(document.elementFromPoint(x, y)) };
  })()`);
  assert(
    fullLinkPoint.hit,
    `full-page link must remain hit-testable at 960x600: ${JSON.stringify(fullLinkPoint)}`,
  );
  await page.click(fullLinkPoint);
  await page.waitFor(`${pageField} === '2'`, 'full-page link jumps to page 2');

  // Restore standard viewport and hide MindMap & Inspector before subsequent parts.
  await page.setViewport(1440, 900);
  await page.clickButton('Hide inspector');
  await page.clickButton('Hide MindMap');
  await page.waitForReaderLayout();

  // ---- Part 2 (#250, #236): Single-renderer embedded PDF markup, commented Square/Ink/Squiggly, and URI external links ----
  await page.evaluate(closeActiveTab);
  await page.waitFor(`!${viewer}`, 'annotations PDF tab to close');
  await page.cdp.send('Browser.grantPermissions', {
    permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
    origin: await page.evaluate('location.origin'),
  });

  // Use uppercase host + explicit default port so pdf.js normalizes `raw.url` to
  // `https://example.org/` while we assert Copy Link preserves the verbatim PDF URI (#236).
  const externalPdfUrl = 'https://EXAMPLE.org:443';
  const markupAndLinksPdf = buildMixedSizePdf([
    {
      width: 612,
      height: 792,
      runs: [
        { x: 72, y: 700, text: 'Single-painted highlight sample' },
        { x: 72, y: 620, text: 'Single-line underline sample' },
        { x: 72, y: 500, text: 'Paragraph inside square remains selectable' },
        { x: 72, y: 380, text: 'Reference dataset link available here' },
      ],
      annots: [
        // Highlight with explicit yellow /AP stream rgb(255, 217, 0): must not be darkened by a second overlay fill.
        {
          subtype: 'Highlight',
          rect: [72, 692, 340, 724],
          quadPoints: [72, 724, 340, 724, 72, 692, 340, 692],
          color: [1, 0.85, 0],
          apStream: '1 0.85 0 rg 0 0 268 32 re f',
        },
        // Underline with explicit blue /AP line: overlay must not add a second amber border.
        {
          subtype: 'Underline',
          rect: [72, 612, 320, 638],
          quadPoints: [72, 638, 320, 638, 72, 612, 320, 612],
          color: [0, 0, 1],
          apStream: '0 0 1 RG 2 w 0 2 m 248 2 l S',
        },
        // Commented Square with /AP: visible on canvas, interactive trigger + popover, text underneath selectable.
        {
          subtype: 'Square',
          rect: [64, 480, 440, 536],
          author: 'Supervisor',
          contents: 'Rewrite this paragraph before submission',
          color: [0, 0, 1],
          apStream: '0 0 1 RG 2 w 1 1 374 54 re S',
        },
        // Commented Ink with /AP and commented Squiggly without /AP + form Widget with /AP: none may trigger "not shown".
        {
          subtype: 'Ink',
          rect: [460, 660, 540, 720],
          author: 'Reviewer',
          contents: 'Check margin arrow',
          color: [1, 0, 0],
          apStream: '1 0 0 RG 2 w 5 5 m 70 50 l S',
        },
        {
          subtype: 'Squiggly',
          rect: [72, 560, 260, 580],
          quadPoints: [72, 580, 260, 580, 72, 560, 260, 560],
          author: 'Copyeditor',
          contents: 'Awkward phrasing',
          color: [0, 0.7, 0],
        },
        {
          subtype: 'Widget',
          rect: [460, 560, 560, 588],
          apStream: '0.9 0.9 0.9 rg 0 0 100 28 re f 0 0 0 RG 1 w 0 0 100 28 re S',
          extra: '/FT /Tx /T (ReviewerField) /V (Checked)',
        },
        // External URI link (#236) and disallowed javascript: link (must never be rendered).
        {
          subtype: 'Link',
          rect: [72, 372, 380, 404],
          uri: externalPdfUrl,
          contents: 'Cited dataset',
        },
        {
          subtype: 'Link',
          rect: [72, 320, 260, 350],
          uri: 'javascript:alert(1)',
        },
      ],
    },
  ]);
  overrideSamplePdf(markupAndLinksPdf);
  await reopenUpdatedPdf();
  await page.hideSidebar();
  await page.waitFor(
    `[...document.querySelectorAll(${JSON.stringify(TEXT)})].some((e) => e.textContent.includes('Paragraph inside square'))`,
    '#250/#236 fixture text layer',
  );
  await page.waitFor(`${inkOn(0)} > 500`, '#250/#236 fixture canvas paint');

  // 1. No "not shown" notice appears for Square, Ink, Squiggly, or Widget (#250).
  await page.waitFor(
    `document.querySelectorAll('[data-page-index="0"] [data-testid="pdf-embedded-annotation-trigger"]').length === 3`,
    'Square, Ink, and Squiggly comment triggers on page 1',
  );
  assert(
    await page.evaluate(
      `!document.querySelector('[data-testid="pdf-unsupported-annotations-notice"]')`,
    ),
    'visible Square, Ink, Squiggly, and Widget annotations must not trigger an unsupported-annotations notice',
  );

  // 2. Highlight with /AP: overlay adds no fill/blend so on-screen color equals the PDF canvas pixel color.
  const highlightCheck = await page.evaluate(`(() => {
    const pageEl = document.querySelector('[data-page-index="0"]');
    const canvas = pageEl?.querySelector('canvas');
    const hl = pageEl?.querySelector('[data-testid="pdf-embedded-annotation"][data-annotation-subtype="Highlight"]');
    if (!canvas || !hl) return null;
    const cr = canvas.getBoundingClientRect();
    const hr = hl.getBoundingClientRect();
    const px = Math.round(((hr.left + hr.width * 0.92 - cr.left) / cr.width) * canvas.width);
    const py = Math.round(((hr.top + hr.height * 0.5 - cr.top) / cr.height) * canvas.height);
    const [r, g, b] = canvas.getContext('2d').getImageData(px, py, 1, 1).data;
    const style = getComputedStyle(hl);
    return {
      canvasRgb: [r, g, b],
      overlayBg: style.backgroundColor,
      overlayBlend: style.mixBlendMode,
      overlayOpacity: style.opacity,
    };
  })()`);
  assert(
    highlightCheck &&
      highlightCheck.canvasRgb[0] >= 245 &&
      highlightCheck.canvasRgb[1] >= 205 &&
      highlightCheck.canvasRgb[2] <= 20 &&
      highlightCheck.overlayBg === 'rgba(0, 0, 0, 0)' &&
      highlightCheck.overlayBlend === 'normal' &&
      highlightCheck.overlayOpacity === '1',
    `embedded Highlight must paint once via pdf.js canvas with transparent overlay: ${JSON.stringify(highlightCheck)}`,
  );

  // 3. Underline with /AP: overlay draws zero border/lines (single PDF line on canvas).
  const underlineCheck = await page.evaluate(`(() => {
    const ul = document.querySelector('[data-page-index="0"] [data-testid="pdf-embedded-annotation"][data-annotation-subtype="Underline"]');
    if (!ul) return null;
    const style = getComputedStyle(ul);
    return {
      borderBottomWidth: style.borderBottomWidth,
      backgroundColor: style.backgroundColor,
      childCount: ul.children.length,
    };
  })()`);
  assert(
    underlineCheck &&
      underlineCheck.borderBottomWidth === '0px' &&
      underlineCheck.backgroundColor === 'rgba(0, 0, 0, 0)' &&
      underlineCheck.childCount === 0,
    `embedded Underline must show only the PDF canvas line with no overlay border: ${JSON.stringify(underlineCheck)}`,
  );

  // 4. Commented Square opens its popover on click and leaves prose underneath selectable.
  const squareHit = await page.evaluate(`(() => {
    const trigger = document.querySelector('[data-page-index="0"] [data-testid="pdf-embedded-annotation-trigger"][data-annotation-subtype="Square"]');
    if (!trigger) return null;
    const r = trigger.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  assert(squareHit, 'Square comment trigger must exist');
  await page.click(squareHit);
  await page.waitFor(
    `(() => {
      const pop = document.querySelector('[data-testid="pdf-embedded-annotation-popover"]');
      return pop?.textContent.includes('Supervisor') && pop?.textContent.includes('Rewrite this paragraph before submission');
    })()`,
    'Square trigger opens popover with author and comment',
  );
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="pdf-embedded-annotation-popover"]')`,
    'Escape closes Square comment popover',
  );
  await page.selectText('[data-page-index="0"] .textLayer span', 'Paragraph inside square');
  const squareSelected = await page.evaluate(`window.getSelection()?.toString() ?? ''`);
  assert(
    squareSelected.includes('Paragraph inside square'),
    `text inside commented Square must remain selectable, got: ${JSON.stringify(squareSelected)}`,
  );
  // Dismiss the selection popover and scroll the external link into view before clicking it.
  await page.press('Escape');
  await page.evaluate(`window.getSelection()?.removeAllRanges()`);
  await page.waitFor(
    `!document.querySelector('[data-testid="selection-popover"]')`,
    'selection popover closed before clicking PDF external link',
  );

  // 5. External URI link in PDF shows pointer cursor, accessible name with URL, opens card, and copies exact URL (#236).
  await page.evaluate(
    `document.querySelector('[data-page-index="0"] [data-testid="pdf-external-link"]')?.scrollIntoView({ block: 'center' })`,
  );
  const pdfExtLink = await page.evaluate(`(() => {
    const links = [...document.querySelectorAll('[data-page-index="0"] [data-testid="pdf-external-link"]')];
    const first = links[0];
    if (!first) return null;
    const r = first.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    return {
      count: links.length,
      cursor: getComputedStyle(first).cursor,
      ariaLabel: first.getAttribute('aria-label') ?? '',
      url: first.dataset.externalUrl ?? '',
      x,
      y,
      hit: first.contains(document.elementFromPoint(x, y)),
    };
  })()`);
  assert(
    pdfExtLink &&
      pdfExtLink.count === 1 &&
      pdfExtLink.cursor === 'pointer' &&
      pdfExtLink.ariaLabel.includes(externalPdfUrl) &&
      pdfExtLink.url === externalPdfUrl &&
      pdfExtLink.hit,
    `PDF external link must expose pointer cursor, URL in aria-label, be hit-testable, and reject javascript: links: ${JSON.stringify(pdfExtLink)}`,
  );
  const hrefBeforePdfExtClick = await page.evaluate('location.href');
  await page.evaluate(`navigator.clipboard.writeText('__stale__')`);
  await page.click({ x: pdfExtLink.x, y: pdfExtLink.y });
  await page.waitFor(
    `document.querySelector('[data-testid="external-link-url"]')?.textContent === ${JSON.stringify(externalPdfUrl)}`,
    'PDF external link card showing full URL',
  );
  await page.evaluate(`document.querySelector('[data-testid="external-link-copy"]')?.click()`);
  await page.waitFor(
    `document.querySelector('[data-testid="external-link-copy"]')?.textContent?.includes('Copied')`,
    'PDF external link Copy Link confirmation',
  );
  const copiedPdfUrl = await page.evaluate('navigator.clipboard.readText()');
  assert(
    copiedPdfUrl === externalPdfUrl,
    `PDF Copy Link clipboard mismatch: expected ${externalPdfUrl}, got ${JSON.stringify(copiedPdfUrl)}`,
  );
  assert(
    (await page.evaluate('location.href')) === hrefBeforePdfExtClick,
    'clicking a PDF external link must never navigate the app webview',
  );
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="external-link-card"]')`,
    'Escape closes PDF external link card',
  );

  // ---- Part 3 (#216): 6-page all-empty PDF (partial wording -> upgrades to full after Find) ----
  await page.evaluate(closeActiveTab);
  await page.waitFor(`!${viewer}`, 'rotated PDF tab to close');

  const sixPageImageOnlyPdf = buildMixedSizePdf(
    Array.from({ length: 6 }, (_, index) => ({
      width: 612,
      height: 792,
      graphics: [`0.1 0.2 ${(0.2 + index * 0.1).toFixed(1)} rg 72 560 420 120 re f`],
    })),
  );
  overrideSamplePdf(sixPageImageOnlyPdf);
  await reopenUpdatedPdf();
  await page.hideSidebar();
  await page.waitFor(`${inkOn(0)} > 1000`, '6-page image-only page 1 canvas to paint');
  const noTextSpanCount = await page.evaluate(
    `${viewer}.querySelectorAll('[data-page-index="0"] .textLayer span').length`,
  );
  assert(noTextSpanCount === 0, `image-only PDF must have 0 text spans, got ${noTextSpanCount}`);

  // Only 5 of 6 pages were probed on open -> partial wording with Capture Area action.
  const partialNotice = await page.waitFor(
    `(() => {
      const notice = document.querySelector('[data-testid="pdf-no-text-notice"]');
      if (!notice) return null;
      return {
        scope: notice.querySelector('[data-no-text-scope]')?.getAttribute('data-no-text-scope') ?? '',
        statusText: notice.querySelector('[role="status"]')?.textContent ?? '',
        hasCaptureButton: Boolean([...notice.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Capture Area')),
      };
    })()`,
    'partial no-text PDF notice on 6-page image-only PDF',
  );
  assert(
    partialNotice.scope === 'partial' &&
      partialNotice.statusText.includes('The checked pages have no selectable text') &&
      partialNotice.hasCaptureButton,
    `expected partial no-text notice with Capture Area button: ${JSON.stringify(partialNotice)}`,
  );

  // Find inspects all 6 pages -> reports no searchable text and upgrades notice to whole-PDF wording.
  await page.setInputValue('[data-testid="search-input"]', 'quick');
  await page.waitFor(
    statusIs('No searchable text in this PDF'),
    'Find status for 6-page image-only PDF',
  );
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-no-text-notice"] [data-no-text-scope]')?.getAttribute('data-no-text-scope') === 'all' && document.querySelector('[data-testid="pdf-no-text-notice"] [role="status"]')?.textContent.includes('This PDF has no selectable text')`,
    'notice to upgrade to full-document wording once all 6 pages are confirmed empty',
  );
  await page.clickButton('Show search results');
  await page.waitFor(
    `document.querySelector('[data-testid="search-results-no-text"]')?.textContent.includes('No searchable text in this PDF')`,
    'Search Results sidebar message for image-only PDF',
  );
  await page.leaveSearch();
  await page.hideSidebar();

  // Notice button starts Capture Area and dismisses the notice.
  await page.evaluate(
    `[...document.querySelectorAll('[data-testid="pdf-no-text-notice"] button')].find((b) => b.textContent.trim() === 'Capture Area').click()`,
  );
  await page.waitFor(
    `!document.querySelector('[data-testid="pdf-no-text-notice"]') && Boolean(document.querySelector('[data-testid="pdf-capture-surface"]'))`,
    'Capture Area button in notice to start Capture Area and dismiss notice',
  );

  // ---- Part 4 (#216): 6-page PDF with text starting on page 6 (partial notice -> clears on Find, hit & miss) ----
  await page.evaluate(closeActiveTab);
  await page.waitFor(`!${viewer}`, '6-page image-only PDF tab to close');

  const textOnSixthPagePdf = buildMixedSizePdf([
    ...Array.from({ length: 5 }, () => ({
      width: 612,
      height: 792,
      graphics: ['0.1 0.2 0.5 rg 72 560 420 120 re f'],
    })),
    {
      width: 612,
      height: 792,
      runs: [{ x: 72, y: 680, text: 'Sixth page searchable prose' }],
    },
  ]);
  overrideSamplePdf(textOnSixthPagePdf);
  await reopenUpdatedPdf();
  await page.hideSidebar();
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-no-text-notice"] [data-no-text-scope]')?.getAttribute('data-no-text-scope') === 'partial'`,
    'partial notice on open when pages 1-5 are empty and page 6 has text',
  );

  // Searching finds text on page 6, mentions the 5 unsearchable pages, and clears the no-text notice.
  await page.setInputValue('[data-testid="search-input"]', 'searchable');
  await page.waitFor(
    statusIs('1 of 1 · 5 pages have no text'),
    'mixed 6-page PDF hit status mentioning 5 pages without text',
  );
  await page.waitFor(
    `!document.querySelector('[data-testid="pdf-no-text-notice"]')`,
    'partial no-text notice to clear once Find discovers text on page 6',
  );
  await page.clickButton('Show search results');
  await page.waitFor(
    `document.querySelector('[data-testid="search-results-partial-no-text"]')?.textContent.includes('5 pages have no text')`,
    'mixed PDF Search Results note mentioning 5 pages without text',
  );
  await page.setInputValue('[data-testid="search-input"]', 'absentword');
  await page.waitFor(
    statusIs('No matches · 5 pages have no text'),
    'mixed 6-page PDF zero-match status mentioning 5 pages without text',
  );
}

/**
 * End-to-end verification for #201:
 * 1. Opening a password-protected PDF prompts in-tab; wrong password reports error and
 *    keeps the form; right password opens in a real pdf.js worker.
 * 2. Highlights, notes, rectangle captures, excerpts, search, and Jump to source all work
 *    on the decrypted PDF.
 * 3. The password is never saved; closing and reopening (including via Jump to source)
 *    asks for the password again and completes the jump once unlocked.
 * 4. Invalid / corrupted PDFs explain the problem in plain language with secondary
 *    technical details, Relink file…, and Close tab.
 */
export async function pdfProtectedFlow(page, server) {
  const viewer = `[...document.querySelectorAll('[data-testid="pdf-viewer"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;
  const prompt = `[...document.querySelectorAll('[data-testid="pdf-password-prompt"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;

  await page.clickButton('Show MindMap');
  await page.clickButton('Show inspector');

  // Open the password-protected fixture.
  await page.openUntil(
    `${prompt} && ${titleIs('sample-protected')}`,
    'password prompt for sample-protected.pdf',
  );
  // Close any other tabs opened while cycling the preview library.
  await page.evaluate(`(() => {
    for (const button of document.querySelectorAll('[role="tab"] ~ button[aria-label^="Close "]')) {
      const tab = button.previousElementSibling;
      if (tab?.getAttribute('aria-selected') !== 'true') button.click();
    }
  })()`);
  await page.waitFor(
    `document.querySelectorAll('[role="tab"]').length === 1`,
    'only protected tab open',
  );

  const promptState = await page.evaluate(`(() => {
    const root = ${prompt};
    const submit = root?.querySelector('[data-testid="pdf-password-submit"]');
    const closeBtn = root?.querySelector('[data-testid="pdf-password-close-tab"]');
    return {
      text: root?.textContent ?? '',
      submitDisabled: submit?.disabled ?? null,
      hasCloseTab: Boolean(closeBtn),
    };
  })()`);
  assert(
    promptState.text.includes('sample-protected is protected') &&
      promptState.text.includes('Enter its password to open it.'),
    `unexpected password prompt copy: ${JSON.stringify(promptState)}`,
  );
  assert(
    promptState.submitDisabled === true,
    'Open button must start disabled while password is empty',
  );
  assert(promptState.hasCloseTab, 'password prompt must offer Close tab');
  await page.assertContrast('[data-testid="pdf-password-prompt"]', 'PDF password prompt');

  // Closing the tab directly from the password prompt closes cleanly, and reopening asks again.
  await page.evaluate(`${prompt}.querySelector('[data-testid="pdf-password-close-tab"]').click()`);
  await page.waitFor(`!${prompt}`, 'password prompt tab to close via Close tab button');
  await page.openUntil(
    `${prompt} && ${titleIs('sample-protected')}`,
    'password prompt again after closing protected tab before unlocking',
  );
  await page.evaluate(`(() => {
    for (const button of document.querySelectorAll('[role="tab"] ~ button[aria-label^="Close "]')) {
      const tab = button.previousElementSibling;
      if (tab?.getAttribute('aria-selected') !== 'true') button.click();
    }
  })()`);
  await page.waitFor(
    `document.querySelectorAll('[role="tab"]').length === 1`,
    'only reopened protected tab open',
  );

  // Wrong password stays on the prompt and explains the mistake.
  await page.setInputValue('[data-testid="pdf-password-input"]', 'wrong-password');
  await page.evaluate(`${prompt}.querySelector('[data-testid="pdf-password-input"]').focus()`);
  await page.press('Enter');
  await page.waitFor(
    `${prompt}?.querySelector('[data-testid="pdf-password-error"]')?.textContent.includes('Incorrect password')`,
    'incorrect password feedback',
  );
  assert(
    !(await page.evaluate(`Boolean(${viewer})`)),
    'wrong password must not open the PDF viewer',
  );

  // Correct password unlocks the document in a real pdf.js worker.
  await page.setInputValue('[data-testid="pdf-password-input"]', 'synapse-secret');
  await page.evaluate(`${prompt}.querySelector('[data-testid="pdf-password-submit"]').click()`);
  await page.waitFor(
    `${viewer}?.checkVisibility({ visibilityProperty: true })`,
    'unlocked PDF viewer',
  );
  const worker = await page.evaluate(`${viewer}.dataset.pdfWorker`);
  assert(worker === 'worker', `protected PDF must decrypt in a real worker, got: ${worker}`);
  await page.waitFor(
    `[...document.querySelectorAll(${JSON.stringify(TEXT)})].some((e) => e.textContent.includes('Unlocked passage on the first page.'))`,
    'decrypted page 1 text layer',
  );
  await page.waitFor(`${inkOn(0)} > 100`, 'decrypted page 1 canvas ink');
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="reader-toolbar-title"]')?.textContent === 'Protected Course Reader'`,
    'decrypted PDF metadata title in toolbar',
  );

  // Highlight + note on page 1.
  await page.selectText(TEXT, 'Unlocked passage');
  await page.clickButton('Yellow highlight');
  const highlightPoint = await page.waitFor(
    `(() => {
      const el = document.querySelector('[data-page-index="0"] [data-annotation-id]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
    'highlight painted on decrypted page 1',
  );
  await page.click(highlightPoint);
  await page.waitFor(
    `document.querySelector('[data-testid="selection-popover"]')?.dataset.popoverMode === 'edit'`,
    'edit popover for decrypted highlight',
  );
  await page.clickButton('Add Note');
  await page.setInputValue('[data-testid="popover-note-input"]', 'Decrypted margin note');
  await page.clickButton('Save Note');
  await page.waitFor(
    `document.querySelector('[data-page-index="0"] [data-note-marker]')`,
    'note marker painted on decrypted page 1',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="selection-popover"] [data-popover-control]')?.focus()`,
  );
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="selection-popover"]')`,
    'note popover closed',
  );

  // Text excerpt to MindMap on page 1.
  await page.selectText(TEXT, 'Highlights and excerpts work');
  await page.waitFor(excerptEnabled, 'excerpt button enabled on decrypted PDF');
  await page.clickButton('Excerpt to MindMap');
  await page.waitFor(
    `document.querySelector('[aria-label^="Jump to source of Highlights and excerpts work"]')`,
    'MindMap card for decrypted text excerpt',
  );

  // Search jumps to page 2, and rectangle capture works on page 2's green box.
  await page.setInputValue('[data-testid="search-input"]', 'target sentence');
  await page.waitFor(statusIs('1 of 1'), 'search match on decrypted page 2');
  await page.waitFor(
    `[...document.querySelectorAll('[data-page-index="1"] .textLayer span')].some((e) => e.textContent.includes('target sentence'))`,
    'decrypted page 2 text layer',
  );
  await page.leaveSearch();

  await page.waitFor(`${inkOn(1)} > 1000`, 'decrypted page 2 green box');
  await page.clickButton('Capture area');
  const captureCoords = await page.waitFor(
    `(() => {
      const surface = document.querySelector('[data-page-index="1"] [data-testid="pdf-capture-surface"]');
      if (!surface) return null;
      const r = surface.getBoundingClientRect();
      // Box spans x 140..340 and y 420..560 on a 612 x 792 page from bottom.
      return {
        from: { x: r.left + r.width * (160 / 612), y: r.top + r.height * ((792 - 540) / 792) },
        to: { x: r.left + r.width * (320 / 612), y: r.top + r.height * ((792 - 440) / 792) },
      };
    })()`,
    'capture surface on decrypted page 2',
  );
  await page.drag(captureCoords.from, captureCoords.to);
  await page.waitFor(
    `document.querySelector('[data-testid="pdf-capture-box"]')`,
    'capture box on page 2',
  );
  await page.waitFor(excerptEnabled, 'capture enables Excerpt to MindMap');
  await page.clickButton('Excerpt to MindMap');
  await page.waitFor(
    `document.querySelector('img[alt="Captured area"]')`,
    'capture thumbnail in inspector for decrypted PDF',
  );

  // Jump to source on the page-1 text card scrolls back to page 1.
  await page.evaluate(
    `document.querySelector('[aria-label^="Jump to source of Highlights and excerpts work"]').click()`,
  );
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] input[aria-label="Page number"]')?.value === '1'`,
    'Jump to source back to page 1 of decrypted PDF',
  );

  // Password must never appear in browser storage.
  const leakedToStorage = await page.evaluate(`(() => {
    const dumps = [
      ...Object.entries(localStorage),
      ...Object.entries(sessionStorage),
    ].map(([k, v]) => k + '=' + v).join('\\n');
    return dumps.includes('synapse-secret');
  })()`);
  assert(!leakedToStorage, 'PDF password must never be stored in localStorage or sessionStorage');

  // Closing the tab and reopening via Jump to source asks for the password again,
  // then completes the pending jump once unlocked.
  await page.evaluate(closeActiveTab);
  await page.waitFor(`!${viewer}`, 'protected PDF tab to close');
  await page.evaluate(
    `document.querySelector('[aria-label^="Jump to source of Highlights and excerpts work"]').click()`,
  );
  await page.waitFor(
    `${prompt}?.checkVisibility({ visibilityProperty: true })`,
    'password prompt again on reopen',
  );
  await page.setInputValue('[data-testid="pdf-password-input"]', 'synapse-secret');
  await page.evaluate(`${prompt}.querySelector('[data-testid="pdf-password-submit"]').click()`);
  await page.waitFor(
    `${viewer}?.checkVisibility({ visibilityProperty: true })`,
    're-unlocked PDF viewer',
  );
  await page.waitFor(
    `document.querySelectorAll('[data-page-index="0"] [data-annotation-id]').length >= 2`,
    'restored highlights on re-unlocked PDF',
  );

  // Close protected tab, then verify plain-language error view for an invalid PDF.
  await page.evaluate(closeActiveTab);
  await page.waitFor(`!${viewer}`, 'protected PDF tab to close before invalid PDF test');

  server.clearAssetOverrides();
  server.addAssetOverride((relative) => {
    if (
      relative.endsWith('.pdf') &&
      !relative.includes('footnotes') &&
      !relative.includes('labels') &&
      !relative.includes('protected')
    ) {
      return Buffer.from('%PDF-1.7\nnot a valid pdf body', 'utf8');
    }
    return null;
  });

  const errorScreen = `[...document.querySelectorAll('[data-testid="pdf-open-error"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;
  // sample.pdf was already opened once while cycling to sample-protected.pdf, so overriding its
  // bytes triggers source recovery first; confirming "Use updated file" opens the corrupted bytes.
  await page.openUntil(
    `document.querySelector('[data-testid="source-recovery-dialog"]')?.checkVisibility({ visibilityProperty: true })`,
    'changed-file recovery dialog for corrupted sample.pdf',
  );
  await page.clickButton('Use updated file');
  await page.waitFor(
    `${errorScreen} && ${titleIs('sample')}`,
    'plain-language invalid PDF error screen',
  );
  const errorState = await page.evaluate(`(() => {
    const root = ${errorScreen};
    const details = root?.querySelector('[data-testid="pdf-error-details"]');
    return {
      text: root?.textContent ?? '',
      kind: root?.dataset.errorKind ?? null,
      detailsOpen: details?.open ?? null,
      detailsText: details?.textContent ?? '',
      hasRelink: Boolean(root?.querySelector('[data-testid="pdf-error-relink-button"]')),
      hasCloseTab: Boolean(root?.querySelector('[data-testid="pdf-error-close-tab"]')),
    };
  })()`);
  assert(errorState.kind === 'invalid-pdf', `expected invalid-pdf kind, got ${errorState.kind}`);
  assert(
    errorState.text.includes('Could not open sample') &&
      errorState.text.includes('This file isn’t a readable PDF. It may be damaged or incomplete.'),
    `unexpected invalid PDF error text: ${JSON.stringify(errorState)}`,
  );
  assert(
    errorState.detailsOpen === false && errorState.detailsText.includes('Invalid PDF structure.'),
    `technical detail should be collapsed secondary info: ${JSON.stringify(errorState)}`,
  );
  assert(
    errorState.hasRelink && errorState.hasCloseTab,
    'invalid PDF error should offer Relink file… and Close tab',
  );
  await page.assertContrast('[data-testid="pdf-open-error"]', 'PDF open error screen');

  // Close tab button on the error screen closes the tab cleanly.
  await page.evaluate(
    `${errorScreen}.querySelector('[data-testid="pdf-error-close-tab"]').click()`,
  );
  await page.waitFor(`!${errorScreen}`, 'invalid PDF tab to close via Close tab button');

  // Real-worker regression tests for openPdfDocument() abort settlement, fetch cancellation,
  // and structured ResponseException classification regardless of filename (#201).
  await verifyRealWorkerCancelAndErrorClassification();
}

async function verifyRealWorkerCancelAndErrorClassification() {
  const protectedBytes = readFileSync(
    resolve(import.meta.dirname, '../../../fixtures/documents/sample-protected.pdf'),
  );
  const openSlowResponses = new Set();
  let slowRequestAborted = false;

  const viteServer = await createViteServer({
    root: resolve(import.meta.dirname, '..'),
    configFile: resolve(import.meta.dirname, '../vite.config.ts'),
    logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
    plugins: [
      {
        name: 'e2e-pdf-engine-regression',
        configureServer(srv) {
          srv.middlewares.use((req, res, next) => {
            const pathname = (req.url ?? '').split('?')[0];
            if (pathname === '/__e2e/protected.pdf') {
              res.setHeader('Content-Type', 'application/pdf');
              res.setHeader('Cache-Control', 'no-store');
              res.end(protectedBytes);
              return;
            }
            if (pathname === '/__e2e/slow.pdf') {
              openSlowResponses.add(res);
              req.on('close', () => {
                if (!res.writableEnded) slowRequestAborted = true;
                openSlowResponses.delete(res);
              });
              // Leave headers pending until pdf.js cancels its fetch AbortController.
              return;
            }
            if (
              pathname === '/__e2e/report.pdf' ||
              pathname === '/__e2e/encrypted-report.pdf' ||
              pathname === '/__e2e/corruption-report.pdf'
            ) {
              res.statusCode = 403;
              res.setHeader('Content-Type', 'text/plain');
              res.end('Forbidden');
              return;
            }
            next();
          });
        },
      },
    ],
  });

  let launched = null;
  try {
    await viteServer.listen();
    const address = viteServer.httpServer?.address();
    assert(
      address && typeof address === 'object',
      'expected Vite test server to bind an ephemeral port',
    );
    const baseUrl = `http://127.0.0.1:${address.port}/`;
    launched = await launchPage(baseUrl);
    const { page } = launched;

    const results = await page.evaluate(`(async () => {
      const { openPdfDocument } = await import('/src/features/reader/pdf/pdfEngine.ts');
      const { describePdfOpenError } = await import('/src/features/reader/pdf/pdfOpenError.ts');

      const protectedUrl = new URL('/__e2e/protected.pdf', location.href).href;
      const slowUrl = new URL('/__e2e/slow.pdf', location.href).href;
      const protectedBytes = new Uint8Array(await (await fetch(protectedUrl)).arrayBuffer());

      const expectAbortWithin = async (promise, label, timeoutMs = 500) => {
        const outcome = await Promise.race([
          promise.then(
            () => ({ kind: 'resolved' }),
            (err) => ({ kind: 'rejected', name: err?.name ?? null, message: String(err) }),
          ),
          new Promise((resolve) => setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs)),
        ]);
        if (outcome.kind !== 'rejected' || outcome.name !== 'AbortError') {
          throw new Error(label + ': expected AbortError within ' + timeoutMs + 'ms, got ' + JSON.stringify(outcome));
        }
      };

      const verifyReopenPromptsAndUnlocks = async (source, label) => {
        const reasons = [];
        const handle = await openPdfDocument(source, {
          onPassword: (submit, reason) => {
            reasons.push(reason);
            if (reason === 'need-password') submit('synapse-secret');
          },
        });
        const info = { usesRealWorker: handle.usesRealWorker, pageCount: handle.pageCount, reasons };
        handle.destroy();
        if (!info.usesRealWorker || info.pageCount !== 2 || info.reasons[0] !== 'need-password') {
          throw new Error(label + ': unexpected reopen result ' + JSON.stringify(info));
        }
        return info;
      };

      // Timing 1: Abort while waiting for the first password prompt.
      {
        const controller = new AbortController();
        let resolvePrompt;
        const prompted = new Promise((r) => { resolvePrompt = r; });
        const openPromise = openPdfDocument(
          { kind: 'bytes', bytes: protectedBytes },
          {
            signal: controller.signal,
            onPassword: (_submit, reason) => resolvePrompt(reason),
          },
        );
        const reason = await prompted;
        if (reason !== 'need-password') throw new Error('timing 1 expected need-password, got ' + reason);
        controller.abort();
        await expectAbortWithin(openPromise, 'timing 1 (abort during first password prompt)');
        await verifyReopenPromptsAndUnlocks({ kind: 'bytes', bytes: protectedBytes }, 'timing 1 reopen');
      }

      // Timing 2: Submit password (both right and wrong) and abort immediately.
      for (const candidatePassword of ['synapse-secret', 'wrong-password']) {
        const controller = new AbortController();
        let resolveSubmit;
        const ready = new Promise((r) => { resolveSubmit = r; });
        const openPromise = openPdfDocument(
          { kind: 'bytes', bytes: protectedBytes },
          {
            signal: controller.signal,
            onPassword: (submit) => resolveSubmit(submit),
          },
        );
        const submit = await ready;
        submit(candidatePassword);
        controller.abort();
        await expectAbortWithin(
          openPromise,
          'timing 2 (abort immediately after submitting ' + candidatePassword + ')',
        );
        await verifyReopenPromptsAndUnlocks({ kind: 'bytes', bytes: protectedBytes }, 'timing 2 reopen');
      }

      // Timing 3: Abort while URL fetch() is still in flight; verify fetch AbortSignal aborts.
      const originalFetch = window.fetch.bind(window);
      let capturedSignal = null;
      let resolveFetchStarted;
      const fetchStarted = new Promise((r) => { resolveFetchStarted = r; });
      window.fetch = (input, init) => {
        const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (reqUrl.includes('/__e2e/slow.pdf')) {
          capturedSignal = init?.signal ?? (input instanceof Request ? input.signal : null);
          resolveFetchStarted();
        }
        return originalFetch(input, init);
      };
      try {
        const controller = new AbortController();
        const openPromise = openPdfDocument({ kind: 'url', url: slowUrl }, { signal: controller.signal });
        await fetchStarted;
        if (!capturedSignal) throw new Error('timing 3: expected pdf.js fetch() to pass an AbortSignal');
        if (capturedSignal.aborted) throw new Error('timing 3: fetch signal was already aborted before cancel');
        controller.abort();
        await expectAbortWithin(openPromise, 'timing 3 (abort during in-flight URL fetch)');
        if (!capturedSignal.aborted) {
          throw new Error('timing 3: underlying fetch AbortSignal was not aborted after close');
        }
      } finally {
        window.fetch = originalFetch;
      }
      await verifyReopenPromptsAndUnlocks({ kind: 'url', url: protectedUrl }, 'timing 3 URL reopen');

      // Structured HTTP 403 ResponseException classification must ignore filename keywords.
      const forbiddenKinds = {};
      for (const name of ['report.pdf', 'encrypted-report.pdf', 'corruption-report.pdf']) {
        const url = new URL('/__e2e/' + name, location.href).href;
        try {
          const handle = await openPdfDocument({ kind: 'url', url });
          handle.destroy();
          throw new Error('expected 403 error for ' + name);
        } catch (err) {
          forbiddenKinds[name] = {
            errorName: err?.name ?? null,
            status: err?.status ?? null,
            classified: describePdfOpenError(err),
          };
        }
      }

      // Stalled Terminate handshake: dropping the worker's Terminate message must still
      // force-terminate the real worker once after the teardown timeout, settling abort
      // with AbortError and preserving an already-received HTTP 403 ResponseException.
      const origPostMessage = Worker.prototype.postMessage;
      const origTerminate = Worker.prototype.terminate;
      const terminateCounts = new WeakMap();
      const createdWorkers = [];
      Worker.prototype.postMessage = function (message, ...rest) {
        if (message && typeof message === 'object' && message.action === 'Terminate') {
          return;
        }
        return origPostMessage.call(this, message, ...rest);
      };
      Worker.prototype.terminate = function () {
        if (!terminateCounts.has(this)) createdWorkers.push(this);
        terminateCounts.set(this, (terminateCounts.get(this) ?? 0) + 1);
        return origTerminate.call(this);
      };
      try {
        // 1. Abort while waiting for password when Terminate never receives an ack.
        {
          const beforeCount = createdWorkers.length;
          const controller = new AbortController();
          let resolvePrompt;
          const prompted = new Promise((r) => { resolvePrompt = r; });
          const openPromise = openPdfDocument(
            { kind: 'bytes', bytes: protectedBytes },
            {
              signal: controller.signal,
              onPassword: (_submit, reason) => resolvePrompt(reason),
            },
          );
          await prompted;
          controller.abort();
          await expectAbortWithin(openPromise, 'stalled Terminate abort', 1500);
          const terminatedWorkers = createdWorkers.slice(beforeCount);
          if (
            terminatedWorkers.length !== 1 ||
            terminateCounts.get(terminatedWorkers[0]) !== 1
          ) {
            throw new Error(
              'stalled Terminate abort: expected worker to terminate exactly once, got ' +
                JSON.stringify(terminatedWorkers.map((w) => terminateCounts.get(w))),
            );
          }
        }

        // 2. HTTP 403 when Terminate never receives an ack must preserve the 403 exception.
        {
          const beforeCount = createdWorkers.length;
          const url = new URL('/__e2e/report.pdf', location.href).href;
          const outcome = await Promise.race([
            openPdfDocument({ kind: 'url', url }).then(
              (handle) => {
                handle.destroy();
                return { kind: 'resolved' };
              },
              (err) => ({
                kind: 'rejected',
                name: err?.name ?? null,
                status: err?.status ?? null,
                message: err?.message ?? String(err),
              }),
            ),
            new Promise((resolve) => setTimeout(() => resolve({ kind: 'timeout' }), 1500)),
          ]);
          if (
            outcome.kind !== 'rejected' ||
            outcome.name !== 'ResponseException' ||
            outcome.status !== 403
          ) {
            throw new Error(
              'stalled Terminate 403: expected ResponseException(403), got ' +
                JSON.stringify(outcome),
            );
          }
          const terminatedWorkers = createdWorkers.slice(beforeCount);
          if (
            terminatedWorkers.length !== 1 ||
            terminateCounts.get(terminatedWorkers[0]) !== 1
          ) {
            throw new Error(
              'stalled Terminate 403: expected worker to terminate exactly once, got ' +
                JSON.stringify(terminatedWorkers.map((w) => terminateCounts.get(w))),
            );
          }
        }
      } finally {
        Worker.prototype.postMessage = origPostMessage;
        Worker.prototype.terminate = origTerminate;
      }

      return { forbiddenKinds };
    })()`);

    assert(
      slowRequestAborted,
      'expected stalled /__e2e/slow.pdf server request to be aborted when PDF open cancelled',
    );
    for (const name of ['report.pdf', 'encrypted-report.pdf', 'corruption-report.pdf']) {
      const entry = results.forbiddenKinds[name];
      assert(
        entry?.errorName === 'ResponseException' &&
          entry?.status === 403 &&
          entry?.classified?.kind === 'unreadable-file' &&
          entry?.classified?.canRelink === true &&
          entry?.classified?.technicalDetail?.includes(name),
        `expected 403 ${name} to classify as unreadable-file with raw detail preserved, got ${JSON.stringify(entry)}`,
      );
    }
  } finally {
    for (const res of openSlowResponses) {
      try {
        res.destroy();
      } catch {
        // Ignore already-closed test responses.
      }
    }
    openSlowResponses.clear();
    if (launched) await launched.close();
    await viteServer.close();
  }
}
