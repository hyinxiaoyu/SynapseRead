import { assert } from './harness.mjs';
import { notesInPlaceFlow, unsavedNoteClickAwayFlow } from './notes.mjs';

/** The text `measureCharWidth` samples; see `appearance/measure.ts`. */
const MEASURE_SAMPLE =
  'The quick brown fox jumps over the lazy dog, and then reads a chapter or two of a good book.';

const SEGMENT = '[data-testid="txt-scroll"] [data-unit]';
const scrollTop = `document.querySelector('[data-testid="txt-scroll"]').scrollTop`;
const visibleScroller = `[...document.querySelectorAll('[data-testid="txt-scroll"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;
const statusIs = (value) =>
  `document.querySelector('[data-testid="unified-toolbar"] [data-testid="search-status"]')?.textContent === '${value}'`;

export async function txtFlow(page) {
  await page.clickButton('Show MindMap');
  await page.clickButton('Open');
  await page.waitFor(
    `[...document.querySelectorAll(${JSON.stringify(SEGMENT)})].some((e) => e.textContent.includes('SynapseRead sample text'))`,
    'the sample text to render',
  );

  // selection -> anchor -> persist, with a real mouse drag and a real click.
  await page.selectText(SEGMENT, 'quick brown fox');
  await page.waitFor(
    `![...document.querySelectorAll('button')].find((b) => b.textContent.includes('Excerpt to MindMap')).disabled`,
    'a real drag to enable excerpting',
  );
  await page.clickButton('Excerpt to MindMap');
  await page.waitFor(
    `[...document.querySelectorAll('[data-annotation-id]')].some((e) => e.textContent === 'quick brown fox')`,
    'the excerpt to paint exactly the selected text',
  );
  await page.waitFor(
    `document.querySelector('[aria-label="Jump to source of quick brown fox (sample · Line 6)"]')`,
    'a card for the excerpt',
  );

  // Multibyte: the highlight must land on the same characters that were selected.
  await page.selectText(SEGMENT, 'café and € and 😀');
  await page.waitFor(
    `![...document.querySelectorAll('button')].find((b) => b.textContent.includes('Excerpt to MindMap')).disabled`,
    'a second selection',
  );
  await page.clickButton('Excerpt to MindMap');
  await page.waitFor(
    `[...document.querySelectorAll('[data-annotation-id]')].some((e) => e.textContent === 'café and € and 😀')`,
    'a multibyte excerpt to paint exactly',
  );

  // Scroll far down, so a jump has somewhere to come back from.
  await page.evaluate(`${visibleScroller}.scrollTop = 2600`);
  await page.waitFor(`${visibleScroller}.scrollTop === 2600`, 'scrolling');
  await page.waitFor(
    `![...document.querySelectorAll(${JSON.stringify(SEGMENT)})].some((e) => e.textContent.includes('quick brown fox') && e.getBoundingClientRect().bottom > 0 && e.getBoundingClientRect().top < innerHeight)`,
    'the excerpt to leave the viewport',
  );

  // Jump round trip: scrolled back, pulsed, then completed.
  await page.clickButton('Jump to source of quick brown fox (sample · Line 6)');
  const inView = await page.waitFor(
    `(() => {
      const hit = [...document.querySelectorAll('.anchor-pulse')].find((e) => e.textContent === 'quick brown fox');
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= innerHeight;
    })()`,
    'the jump to pulse the excerpt in view',
  );
  assert(inView, 'the pulsed excerpt is in the viewport');
  await page.waitFor(`!document.querySelector('.anchor-pulse')`, 'the pulse to end');

  // Per-tab state: another tab must not disturb this one.
  await page.evaluate(`${visibleScroller}.scrollTop = 1500`);
  await page.waitFor(`${visibleScroller}.scrollTop === 1500`, 'scrolling');
  // Longer than the cursor debounce, so reopening below has a position to restore.
  await new Promise((done) => setTimeout(done, 600));
  const tabs = () => `[...document.querySelectorAll('[role="tab"]')]`;
  await page.clickButton('Open');
  await page.waitFor(`${tabs()}.length === 2`, 'a second tab');
  await page.waitFor(`!${visibleScroller}`, 'the text tab to be hidden');
  await page.evaluate(`${tabs()}[0].click()`);
  await page.waitFor(`${visibleScroller}?.scrollTop === 1500`, 'the scroll position to survive');

  // Reopen: close the tab and reopen it from the Recent documents list, from a clean mount.
  const before = await page.evaluate(scrollTop);
  assert(before === 1500, `scroll position before closing: ${before}`);
  await page.evaluate(`document.querySelector('[aria-label^="Close sample"]').click()`);
  await page.waitFor(`!${visibleScroller}`, 'the tab to close');
  await page.clickButton('Recent documents');
  await page.waitFor(
    `document.querySelector('[data-testid="recent-documents-menu"]')`,
    'recent documents menu to open',
  );
  await page.evaluate(
    `[...document.querySelectorAll('[data-testid="recent-document-item"]')].find((b) => b.dataset.documentFormat === 'txt').click()`,
  );
  await page.waitFor(visibleScroller, 'the recent text document to reopen');
  await page.waitFor(
    `Math.abs(${visibleScroller}?.scrollTop - 1500) < 40`,
    'reopening at the last position',
  );

  // In-document search across virtualized TXT rows, active match highlight, and return.
  const visibleTxtViewer = `[...document.querySelectorAll('[data-testid="txt-viewer"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;
  const sidebarShown = `[...document.querySelectorAll('[data-testid="navigator-sidebar"]')].some((e) => e.checkVisibility({ visibilityProperty: true }))`;
  await page.setInputValue('[data-testid="search-input"]', 'quick brown fox');
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="search-status"]')?.textContent === '1 of 1'`,
    'TXT search match count',
  );
  // Find keeps the reader's place: typing must not open the sidebar, which would
  // resize the page under them (#44).
  await page.waitFor(`!${sidebarShown}`, 'the sidebar to stay closed while typing');
  // The field's list button is how the reader asks for the results.
  await page.clickButton('Show search results');
  await page.waitFor(sidebarShown, 'the search results to open on request');
  await page.waitFor(
    `${visibleTxtViewer}?.querySelector('[data-testid="search-result-location"]')?.textContent === 'Line 6'`,
    'TXT search match location',
  );
  await page.waitFor(
    `[...${visibleTxtViewer}.querySelectorAll('[data-annotation-id="__search_active__"]')].some((e) => e.textContent === 'quick brown fox')`,
    'TXT active search highlight',
  );
  await page.clickButton('Return to previous location');
  await page.waitFor(
    `Math.abs(${visibleScroller}?.scrollTop - 1500) < 40`,
    'returning from TXT search jump to previous scroll offset',
  );

  // A reader types the phrase as it reads: across a line break, without accents,
  // and with straight quotes where the file has curly ones.
  await page.setInputValue('[data-testid="search-input"]', 'dog. Pack');
  await page.waitFor(statusIs('1 of 1'), 'TXT search across a line break');
  await page.waitFor(
    `${visibleTxtViewer}?.querySelector('[data-annotation-id="__search_active__"]')`,
    'TXT active highlight for the wrapped phrase',
  );

  await page.setInputValue('[data-testid="search-input"]', 'cafe');
  await page.waitFor(statusIs('1 of 1'), 'TXT accent-insensitive search');
  await page.waitFor(
    `[...${visibleTxtViewer}.querySelectorAll('[data-annotation-id="__search_active__"]')].some((e) => e.textContent.includes('café'))`,
    'TXT accent-folded highlight covering the source accent',
  );

  // The field's menu exposes all three switches; Match Diacritics must make the
  // accent matter again.
  await page.clickButton('Search options');
  await page.waitFor(
    `[...document.querySelectorAll('[role="menuitemcheckbox"]')].filter((e) => e.checkVisibility({ visibilityProperty: true })).length === 3`,
    'all three search options in the field menu',
  );
  await page.evaluate(
    `[...document.querySelectorAll('[role="menuitemcheckbox"]')].find((e) => e.textContent.includes('Match diacritics')).click()`,
  );
  await page.waitFor(statusIs('No matches'), 'Match Diacritics excluding the unaccented query');
  await page.clickButton('Search options');
  await page.evaluate(
    `[...document.querySelectorAll('[role="menuitemcheckbox"]')].find((e) => e.textContent.includes('Match diacritics')).click()`,
  );
  await page.waitFor(statusIs('1 of 1'), 'Match Diacritics turned back off');

  await page.setInputValue('[data-testid="search-input"]', '"curly quote" - an em dash');
  await page.waitFor(statusIs('1 of 1'), 'TXT quote and dash folding');
  await page.waitFor(
    `[...${visibleTxtViewer}.querySelectorAll('[data-annotation-id="__search_active__"]')].some((e) => e.textContent.includes('curly quote'))`,
    'TXT curly-quote highlight',
  );

  await page.setInputValue('[data-testid="search-input"]', 'cooperate');
  await page.waitFor(statusIs('1 of 1'), 'TXT soft-hyphen folding');
  await page.waitFor(
    `[...${visibleTxtViewer}.querySelectorAll('[data-annotation-id="__search_active__"]')].some((e) => e.textContent.replace(/\u00ad/g, '').includes('cooperate'))`,
    'TXT soft-hyphen highlight',
  );

  // Both matches stay tinted; the active one is still the orange one, and the
  // scrubber marks where they are.
  await page.setInputValue('[data-testid="search-input"]', 'quick');
  await page.waitFor(statusIs('1 of 2'), 'TXT multiple matches');
  await page.waitFor(
    `${visibleTxtViewer}?.querySelector('[data-annotation-id^="__search_match_"]')`,
    'TXT inactive matches tinted',
  );
  await page.waitFor(
    `document.querySelectorAll('[data-testid="progress-scrubber-search-mark"]').length === 2`,
    'TXT search matches marked on the scrubber',
  );
  await page.leaveSearch();
  // Back to the position the bookmark flow below expects.
  await page.evaluate(`${visibleScroller}.scrollTop = 1500`);
  await page.waitFor(
    `Math.abs(${visibleScroller}?.scrollTop - 1500) < 40`,
    'restoring the TXT scroll position after the folding checks',
  );
  // Clearing the query leaves the sidebar as the reader left it.
  await page.waitFor(sidebarShown, 'the sidebar to stay open after the search is cleared');

  // Independent bookmarks in TXT: bookmark at scrollTop 1500, scroll to top, jump back, and remove.
  await page.clickButton('Bookmark current location');
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"] [data-testid="toggle-bookmark-button"]')?.getAttribute('aria-pressed') === 'true'`,
    'TXT bookmark toggle pressed',
  );
  await page.evaluate(`${visibleScroller}.scrollTop = 0`);
  await page.waitFor(`${visibleScroller}.scrollTop === 0`, 'scrolling TXT to top');
  await page.showSidebarTab('Bookmarks');
  await page.waitFor(
    `${visibleTxtViewer}?.querySelector('[data-testid="bookmark-jump-button"]')`,
    'TXT bookmark item in list',
  );
  await page.evaluate(
    `${visibleTxtViewer}.querySelector('[data-testid="bookmark-jump-button"]').click()`,
  );
  await page.waitFor(
    `Math.abs(${visibleScroller}?.scrollTop - 1500) < 40`,
    'jumping to TXT bookmark',
  );
  await page.evaluate(
    `${visibleTxtViewer}.querySelector('[data-testid="bookmark-remove-button"]').click()`,
  );
  await page.waitFor(
    `[...document.querySelectorAll('[data-testid="bookmarks-empty"]')].some((e) => e.checkVisibility({ visibilityProperty: true }))`,
    'removing TXT bookmark',
  );
  await page.hideSidebar();

  // Page turns: a click beside the page's right edge, Space, and Page Up, each a
  // viewport screen with reading-continuity overlap (#103). Progress sits in a footer under the page.
  await page.evaluate(`${visibleScroller}.scrollTop = 0`);
  await page.waitFor(`${visibleScroller}.scrollTop === 0`, 'scrolling TXT to the top');
  await page.waitFor(
    `/^Line \\d+ of \\d+$/.test(${visibleTxtViewer}.querySelector('[data-testid="reader-footer-readout"]')?.textContent ?? '')`,
    'the TXT footer to show the line',
  );
  const clientHeight = await page.evaluate(`${visibleScroller}.clientHeight`);
  const rightEdge = await page.evaluate(`(() => {
    const r = ${visibleScroller}.getBoundingClientRect();
    return { x: r.right - 24, y: r.top + r.height - 40 };
  })()`);
  await page.click(rightEdge);
  await page.waitFor(
    `${visibleScroller}.scrollTop > ${clientHeight * 0.5} && ${visibleScroller}.scrollTop < ${clientHeight}`,
    'a click in the right page edge to turn a page with overlap',
  );
  const afterEdgeClick = await page.evaluate(`${visibleScroller}.scrollTop`);
  await page.evaluate(`${visibleScroller}.focus()`);
  await page.press(' ', 'Space');
  await page.waitFor(
    `${visibleScroller}.scrollTop > ${afterEdgeClick + clientHeight * 0.5} && ${visibleScroller}.scrollTop < ${afterEdgeClick + clientHeight}`,
    'Space to turn a page with overlap',
  );
  const afterSpace = await page.evaluate(`${visibleScroller}.scrollTop`);
  await page.press('PageUp');
  await page.waitFor(
    `${visibleScroller}.scrollTop < ${afterSpace - clientHeight * 0.5} && ${visibleScroller}.scrollTop > 0`,
    'Page Up to turn back with overlap',
  );
  await page.press('Home');
  await page.waitFor(`${visibleScroller}.scrollTop === 0`, 'Home to go to the start');

  // Unsaved note click-away guard & draft isolation on new selections (#198).
  await unsavedNoteClickAwayFlow(page, {
    name: 'TXT',
    viewer: visibleTxtViewer,
    selector: SEGMENT,
    firstText: 'five dozen liquor',
    secondText: 'daft zebras',
    outsidePoint: `(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(SEGMENT)})].find(
        (e) => e.checkVisibility({ visibilityProperty: true }) && e.textContent.includes('Filler line 001'),
      );
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + 20, y: r.top + r.height / 2 };
    })()`,
  });

  // Drag and drop a file onto the workspace and verify it opens and renders automatically.
  await page.evaluate(`(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['Dropped E2E document content'], 'dropped-e2e.txt', { type: 'text/plain' }));
    const main = document.querySelector('main');
    main.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
    main.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  })()`);
  await page.waitFor(
    `[...document.querySelectorAll('[role="tab"]')].some((t) => t.textContent.includes('dropped-e2e') && t.getAttribute('aria-selected') === 'true')`,
    'the dropped file tab to open and activate',
  );
  await page.waitFor(
    `[...document.querySelectorAll(${JSON.stringify(SEGMENT)})].some((e) => e.textContent.includes('Dropped E2E document content'))`,
    'the dropped file content to render',
  );

  // Reading appearance controls in TXT viewer.
  await page.clickButton('Reading appearance');
  await page.waitFor(
    `document.querySelector('[data-testid="appearance-popover"]')`,
    'TXT appearance popover',
  );
  await page.clickButton('Dark');
  await page.waitFor(`${visibleTxtViewer}.dataset.readingTheme === 'dark'`, 'TXT dark theme');
  await page.assertContrast(
    '[data-testid="unified-toolbar"], [aria-label="Document reader"]',
    'TXT Dark chrome',
  );
  await page.clickButton('Light');
  await page.waitFor(`${visibleTxtViewer}.dataset.readingTheme === 'light'`, 'TXT light theme');
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="appearance-popover"]')`,
    'Esc closes the TXT appearance popover',
  );

  // Independent highlights & notes in TXT viewer: highlight dropped file text without creating a MindMap card, delete, and undo.
  await page.selectText(SEGMENT, 'Dropped E2E');
  await page.clickButton('Yellow highlight');
  await page.showSidebarTab('Highlights & Notes');
  await page.waitFor(
    `[...document.querySelectorAll('[data-testid="annotation-item"]')].filter((e) => e.checkVisibility({ visibilityProperty: true })).length === 1`,
    'TXT independent highlight count',
  );
  await page.showSidebarTab('Highlights & Notes');
  await page.waitFor(
    `${visibleTxtViewer}?.querySelectorAll('[data-testid="annotation-item"]').length === 1`,
    'TXT annotation item in list',
  );
  await page.evaluate(
    `${visibleTxtViewer}.querySelector('[data-testid="annotation-delete-button"]').click()`,
  );
  await page.waitFor(
    `${visibleTxtViewer}?.querySelector('[data-testid="annotations-empty"]')`,
    'deleting TXT independent highlight',
  );
  await page.evaluate(
    `${visibleTxtViewer}.querySelector('[data-testid="undo-delete-annotation-button"]').click()`,
  );
  await page.waitFor(
    `${visibleTxtViewer}?.querySelectorAll('[data-testid="annotation-item"]').length === 1`,
    'undoing TXT highlight deletion',
  );
  await page.hideSidebar();

  // Notes in place. A second highlight starts right after the one that gets the
  // note, so a marker that moved offsets would paint it off by some characters.
  await page.selectText(SEGMENT, 'document content');
  await page.clickButton('Green highlight');
  await page.waitFor(
    `[...${visibleTxtViewer}.querySelectorAll('[data-annotation-id]')].some((e) => e.textContent === 'document content')`,
    'a second TXT highlight',
  );
  await page.evaluate(`window.getSelection().removeAllRanges()`);
  const noteEnd = `[...${visibleTxtViewer}.querySelectorAll('[data-note-end]')].find((e) => e.textContent === 'Dropped E2E')`;
  await notesInPlaceFlow(page, {
    name: 'TXT',
    viewer: visibleTxtViewer,
    highlightPoint: `(() => {
      const mark = [...${visibleTxtViewer}.querySelectorAll('[data-annotation-id]')].find((e) => e.textContent === 'Dropped E2E');
      if (!mark) return null;
      const r = mark.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
    markerShown: `(() => {
      const end = ${noteEnd};
      if (!end) return false;
      const after = getComputedStyle(end, '::after');
      return after.content !== 'none' && parseFloat(after.width) > 0;
    })()`,
  });
  const rowText = await page.evaluate(`${noteEnd}.parentElement.textContent`);
  assert(
    rowText === 'Dropped E2E document content',
    `the TXT note marker adds no text: ${JSON.stringify(rowText)}`,
  );
  const neighbour = await page.evaluate(
    `[...${visibleTxtViewer}.querySelectorAll('[data-annotation-id]')].filter((e) => e.textContent === 'document content').length`,
  );
  assert(neighbour === 1, 'the highlight after a TXT note marker still paints exactly its text');

  // Excerpt an existing highlight from the sidebar (#124): no duplicate highlight is
  // created, its note seeds the card's notes, and In MindMap opens & reveals the card.
  await page.showSidebarTab('Highlights & Notes');
  const annotationRows = `${visibleTxtViewer}.querySelectorAll('[data-testid="annotation-item"]')`;
  await page.waitFor(`${annotationRows}.length === 2`, 'two independent TXT highlights in sidebar');
  await page.evaluate(
    `${annotationRows}[0].querySelector('[data-testid="annotation-excerpt-button"]').click()`,
  );
  await page.waitFor(
    `${annotationRows}.length === 2`,
    'promoting a highlight from the sidebar does not duplicate it',
  );
  await page.waitFor(
    `${annotationRows}[0].querySelector('[data-testid="annotation-card-badge"]')?.tagName === 'BUTTON'`,
    'promoted highlight row gains a clickable In MindMap badge button',
  );
  await page.waitFor(
    `[...document.querySelectorAll('.react-flow__node')].some((n) => n.textContent.includes('Dropped E2E') && n.textContent.includes('first line'))`,
    'promoted highlight card appears on MindMap with its seeded note',
  );
  // Hide MindMap, then click the In MindMap badge button to reopen MindMap at that card.
  await page.clickButton('Hide MindMap');
  await page.waitFor(
    `document.querySelector('[aria-label="Show MindMap"]')?.getAttribute('aria-pressed') === 'false'`,
    'MindMap collapsed before testing Show in MindMap',
  );
  await page.evaluate(
    `${annotationRows}[0].querySelector('[data-testid="annotation-card-badge"]').click()`,
  );
  await page.waitFor(
    `document.querySelector('[aria-label="Hide MindMap"]')?.getAttribute('aria-pressed') === 'true'`,
    'clicking In MindMap badge reopens the MindMap',
  );
  await page.waitFor(
    `[...document.querySelectorAll('.react-flow__node.selected')].some((n) => n.textContent.includes('Dropped E2E'))`,
    'clicking In MindMap badge selects the promoted card',
  );

  // Also promote the second highlight from its highlight popover, and verify Show in MindMap replaces Excerpt.
  await page.hideSidebar();
  const secondHighlightPoint = await page.waitFor(
    `(() => {
      const mark = [...${visibleTxtViewer}.querySelectorAll('[data-annotation-id]')].find((e) => e.textContent === 'document content');
      if (!mark) return null;
      const r = mark.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
    'second TXT highlight point for popover promotion',
  );
  await page.click(secondHighlightPoint);
  await page.waitFor(
    `document.querySelector('[data-testid="selection-popover"]')?.dataset.popoverMode === 'edit'`,
    'edit popover for second TXT highlight',
  );
  // Typing an unsaved note draft in the popover must warn instead of dropping the draft (#124).
  await page.clickButton('Add Note');
  await page.setInputValue('[data-testid="popover-note-input"]', 'Saved popover draft');
  await page.evaluate(`document.querySelector('[data-testid="popover-excerpt"]').click()`);
  await page.waitFor(
    `document.querySelector('[data-testid="popover-unsaved-note-warning"]') && document.querySelector('[data-testid="popover-note-input"]')?.value === 'Saved popover draft'`,
    'unsaved popover note blocks excerpting and preserves draft',
  );
  // Saving and immediately excerpting seeds the card with the saved note.
  await page.clickButton('Save Note');
  await page.evaluate(`document.querySelector('[data-testid="popover-excerpt"]').click()`);
  await page.waitFor(
    `!document.querySelector('[data-testid="selection-popover"]')`,
    'popover closes after promoting existing highlight',
  );
  await page.waitFor(
    `[...document.querySelectorAll('.react-flow__node')].some((n) => n.textContent.includes('document content') && n.textContent.includes('Saved popover draft'))`,
    'second highlight promoted from popover appears on MindMap with its saved note',
  );
  await page.click(secondHighlightPoint);
  await page.waitFor(
    `document.querySelector('[data-testid="popover-show-in-mindmap"]') && !document.querySelector('[data-testid="popover-excerpt"]')`,
    'already-linked highlight popover replaces Excerpt with Show in MindMap',
  );
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="selection-popover"]')`,
    'Esc closes linked highlight popover',
  );

  // Last, because resizing reflows the text and moves every scroll offset above.
  // TXT keeps the same reading measure as EPUB at every window width.
  for (const width of [1280, 1728, 2560]) {
    await page.setViewport(width);
    const perLine = await page.waitFor(
      `(() => {
        const row = ${visibleTxtViewer}?.querySelector('[role="document"] [data-index]');
        if (!row || row.closest('[role="document"]').getBoundingClientRect().width > ${width}) {
          return null;
        }
        const style = getComputedStyle(row);
        const column =
          row.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        const probe = document.createElement('span');
        probe.textContent = ${JSON.stringify(MEASURE_SAMPLE)};
        probe.style.cssText = 'position: absolute; visibility: hidden; white-space: nowrap';
        row.appendChild(probe);
        const advance = probe.getBoundingClientRect().width / probe.textContent.length;
        probe.remove();
        const perLine = column / advance;
        return perLine >= 45 && perLine <= 78 ? perLine : null;
      })()`,
      `TXT 45–78 characters per line at ${width} px`,
    );
    console.log(`     txt: ${width} px, ${perLine.toFixed(1)} characters per line`);
  }
  const documentWidth = `${visibleTxtViewer}.querySelector('[role="document"]').getBoundingClientRect().width`;
  const standardWidth = await page.evaluate(documentWidth);
  const txtFontPx = `parseFloat(getComputedStyle(${visibleTxtViewer}.querySelector('[role="document"]')).fontSize)`;
  const baseTxtFontPx = await page.evaluate(txtFontPx);
  await page.clickButton('Reading appearance');
  for (let step = 0; step < 6; step += 1) {
    await page.clickButton('Increase font size');
  }
  await page.waitFor(
    `document.querySelector('[data-testid="reading-font-size"]')?.textContent === '160%'`,
    'TXT font size reaches 160%',
  );
  await page.waitFor(
    `Math.abs(${txtFontPx} - ${baseTxtFontPx * 1.6}) < 0.5`,
    'TXT rendered font size scales to 160%',
  );
  assert(
    Math.abs((await page.evaluate(documentWidth)) - standardWidth) < 2,
    'increasing TXT font size keeps Standard page width fixed instead of expanding to full width',
  );
  await page.clickButton('Wide');
  await page.waitFor(
    `${documentWidth} > ${standardWidth} + 100`,
    'TXT Wide expands the text column',
  );
  assert(
    Math.abs((await page.evaluate(txtFontPx)) - baseTxtFontPx * 1.6) < 0.5,
    'changing TXT page width to Wide preserves rendered font size',
  );
  await page.clickButton('Standard');
  await page.waitFor(
    `Math.abs(${documentWidth} - ${standardWidth}) < 2`,
    'TXT Standard returns to the standard column cap at 160% font size',
  );
  assert(
    Math.abs((await page.evaluate(txtFontPx)) - baseTxtFontPx * 1.6) < 0.5,
    'changing TXT page width back to Standard preserves rendered font size',
  );
  await page.clickButton('Full width');
  await page.waitFor(
    `${documentWidth} >= ${visibleScroller}.clientWidth - 1`,
    'TXT Full width fills the reader pane',
  );
  assert(
    Math.abs((await page.evaluate(txtFontPx)) - baseTxtFontPx * 1.6) < 0.5,
    'changing TXT page width to Full width preserves rendered font size',
  );
  for (let step = 0; step < 6; step += 1) {
    await page.clickButton('Decrease font size');
  }
  await page.waitFor(
    `document.querySelector('[data-testid="reading-font-size"]')?.textContent === '100%'`,
    'TXT font size returns to 100%',
  );
  await page.press('Escape');
  // Reuse the same saved preference after switching documents.
  const textTabIndex = await page.evaluate(
    `${tabs()}.findIndex((tab) => tab.getAttribute('aria-selected') === 'true')`,
  );
  await page.clickButton('Open');
  await page.waitFor(`!${visibleScroller}`, 'switching away from TXT');
  await page.evaluate(`${tabs()}[${textTabIndex}].click()`);
  await page.waitFor(
    `${documentWidth} >= ${visibleScroller}.clientWidth - 1`,
    'TXT width survives document switches',
  );
  await page.setViewport(480);
  await page.waitFor(
    `${documentWidth} <= 480 && ${visibleScroller}.scrollWidth <= ${visibleScroller}.clientWidth`,
    'TXT Full width fits a narrow pane',
  );
  await page.resetViewport();

  // Focus mode (#45): page turns leave the toolbar hidden, and Esc leaves.
  await page.enterFocusMode(visibleScroller);
  await page.press('ArrowRight');
  await page.press(' ', 'Space');
  await page.assertToolbarStaysHidden('ArrowRight and Space in TXT focus mode');
  await page.press('Escape');
  await page.waitFor(
    `document.querySelector('[data-testid="unified-toolbar"]').dataset.immersive !== 'true'`,
    'Esc to leave TXT focus mode',
  );

  // Large TXT windowed mode (#197): Jump to source from a card, its context menu,
  // and the Inspector across 4,000-row windows — both while open and after closing
  // the tab — without showing a false "past the end of this file" notice.
  await page.evaluate(`window.__synapsePreview?.setLargeTextThresholdBytes(1024)`);
  try {
    await page.evaluate(`(() => {
      const lines = ['Windowed TXT E2E header'];
      for (let i = 2; i <= 6000; i += 1) {
        if (i === 5) lines.push('Line 5: windowed source anchor for card jump');
        else if (i === 5500) lines.push('Line 5500: far windowed reading position');
        else lines.push('Line ' + i + ': filler prose for windowed TXT verification');
      }
      const dt = new DataTransfer();
      dt.items.add(new File([lines.join('\\n')], 'windowed-e2e.txt', { type: 'text/plain' }));
      const main = document.querySelector('main');
      main.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
      main.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    })()`);
    await page.waitFor(
      `[...document.querySelectorAll('[role="tab"]')].some((t) => t.textContent.includes('windowed-e2e') && t.getAttribute('aria-selected') === 'true')`,
      'the windowed TXT tab to open and activate',
    );
    await page.waitFor(
      `${visibleTxtViewer}?.querySelector('[data-testid="reader-footer-readout"]')?.textContent === 'Line 1 of 6000'`,
      'windowed TXT footer showing 6000 lines',
    );
    await page.waitFor(
      `[...document.querySelectorAll(${JSON.stringify(SEGMENT)})].some((e) => e.checkVisibility({ visibilityProperty: true }) && e.textContent.includes('windowed source anchor'))`,
      'Line 5 rendered in initial window',
    );

    await page.selectText(SEGMENT, 'windowed source anchor');
    await page.clickButton('Excerpt to MindMap');
    const cardJumpSelector = `[aria-label^="Jump to source of windowed source anchor"]`;
    await page.waitFor(
      `document.querySelector(${JSON.stringify(cardJumpSelector)})`,
      'MindMap card for windowed source anchor',
    );

    const goToLine5500 = async () => {
      await page.evaluate(`(() => {
        const input = document.querySelector('[data-testid="unified-toolbar"] [data-testid="go-to-input"]');
        input.focus();
      })()`);
      await page.setInputValue(
        '[data-testid="unified-toolbar"] [data-testid="go-to-input"]',
        '5500',
      );
      await page.press('Enter', 'Enter');
      await page.waitFor(
        `${visibleTxtViewer}?.querySelector('[data-testid="reader-footer-readout"]')?.textContent === 'Line 5500 of 6000'`,
        'Go To line 5500 across windows',
      );
      await page.waitFor(
        `[...document.querySelectorAll(${JSON.stringify(SEGMENT)})].some((e) => e.checkVisibility({ visibilityProperty: true }) && e.textContent.includes('far windowed reading position'))`,
        'Line 5500 rendered in distant window',
      );
    };

    const assertCrossWindowLandedAndNoFalseNotice = async (label) => {
      await page.waitFor(
        `[...${visibleTxtViewer}.querySelectorAll('[data-annotation-id].anchor-pulse')].some((e) => e.textContent.includes('windowed source anchor'))`,
        `${label}: lands on Line 5 and pulses highlight`,
      );
      const falseNotice = await page.evaluate(
        `document.body.textContent.includes('past the end of this file')`,
      );
      assert(!falseNotice, `${label}: must not show false past-the-end notice`);
      await page.waitFor(
        `!${visibleTxtViewer}.querySelector('.anchor-pulse')`,
        `${label}: pulse completes`,
      );
    };

    // 1. Card Jump to source button across windows + Back returns to Line 5500.
    await goToLine5500();
    await page.evaluate(`document.querySelector(${JSON.stringify(cardJumpSelector)}).click()`);
    await assertCrossWindowLandedAndNoFalseNotice('card Jump to source');
    await page.clickButton('Return to previous location');
    await page.waitFor(
      `${visibleTxtViewer}?.querySelector('[data-testid="reader-footer-readout"]')?.textContent === 'Line 5500 of 6000'`,
      'Back returns to Line 5500 after cross-window card jump',
    );

    // 2. Card context menu Jump to Source across windows + Back returns to Line 5500.
    await page.evaluate(`(() => {
      const btn = document.querySelector(${JSON.stringify(cardJumpSelector)});
      const node = btn?.closest('.react-flow__node');
      const r = node.getBoundingClientRect();
      node.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: r.left + r.width / 2,
        clientY: r.top + r.height / 2,
      }));
    })()`);
    await page.waitFor(
      `[...document.querySelectorAll('[role="menuitem"]')].some((m) => m.textContent?.includes('Jump to Source'))`,
      'card context menu with Jump to Source',
    );
    await page.evaluate(`(() => {
      const item = [...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.includes('Jump to Source'));
      item?.click();
    })()`);
    await assertCrossWindowLandedAndNoFalseNotice('card context menu Jump to Source');
    await page.clickButton('Return to previous location');
    await page.waitFor(
      `${visibleTxtViewer}?.querySelector('[data-testid="reader-footer-readout"]')?.textContent === 'Line 5500 of 6000'`,
      'Back returns to Line 5500 after card context menu jump',
    );

    // 3. Inspector Jump to this excerpt across windows + Back returns to Line 5500.
    await page.clickButton('Show inspector');
    await page.waitFor(
      `document.querySelector('#inspector [aria-label^="Jump to this excerpt"]')`,
      'Inspector Jump to this excerpt button',
    );
    await page.evaluate(
      `document.querySelector('#inspector [aria-label^="Jump to this excerpt"]').click()`,
    );
    await assertCrossWindowLandedAndNoFalseNotice('Inspector Jump to this excerpt');
    await page.clickButton('Return to previous location');
    await page.waitFor(
      `${visibleTxtViewer}?.querySelector('[data-testid="reader-footer-readout"]')?.textContent === 'Line 5500 of 6000'`,
      'Back returns to Line 5500 after Inspector jump',
    );
    await page.clickButton('Hide inspector');

    // 4. Close the windowed TXT tab, then Card Jump to source reopens it at Line 5 and pulses.
    await page.evaluate(`window.__synapsePreview?.chooseMenuCommand('file.closeTab')`);
    await page.waitFor(
      `![...document.querySelectorAll('[role="tab"]')].some((t) => t.textContent.includes('windowed-e2e'))`,
      'windowed TXT tab closed',
    );
    await page.evaluate(`document.querySelector(${JSON.stringify(cardJumpSelector)}).click()`);
    await page.waitFor(
      `[...document.querySelectorAll('[role="tab"]')].some((t) => t.textContent.includes('windowed-e2e') && t.getAttribute('aria-selected') === 'true')`,
      'Card Jump to source reopens closed windowed TXT tab',
    );
    await assertCrossWindowLandedAndNoFalseNotice('reopened-tab card Jump to source');
  } finally {
    await page.evaluate(`window.__synapsePreview?.setLargeTextThresholdBytes(32 * 1024 * 1024)`);
  }

  // #235 & #253: multi-line TXT excerpt titles fold across line breaks, and highlight Undo
  // stays scoped to the active tab so Ctrl/Cmd+Z in another tab never silently restores it.
  {
    const tabCount = await page.evaluate(`${tabs()}.length`);
    let sampleTxtTabIndex = -1;
    for (let i = 0; i < tabCount; i += 1) {
      const text = await page.evaluate(`${tabs()}[${i}]?.textContent ?? ''`);
      if (text.includes('windowed-e2e')) continue;
      await page.evaluate(`${tabs()}[${i}]?.click()`);
      const isSampleTxt = await page.evaluate(`(() => {
        const scroller = ${visibleScroller};
        if (!scroller) return false;
        scroller.scrollTop = 0;
        return true;
      })()`);
      if (isSampleTxt) {
        await page.waitFor(
          `[...${visibleScroller}.querySelectorAll('[data-unit]')].some((e) => e.textContent.includes('SynapseRead sample text') || e.textContent.includes('lazy dog.'))`,
          'sample.txt content rendered after tab click',
        );
        sampleTxtTabIndex = i;
        break;
      }
    }
    assert(sampleTxtTabIndex >= 0, '#235/#253: could not locate sample.txt tab');
    await page.waitFor(
      `[...${visibleScroller}.querySelectorAll('[data-unit]')].some((e) => e.textContent.includes('lazy dog.')) && [...${visibleScroller}.querySelectorAll('[data-unit]')].some((e) => e.textContent.includes('Pack my box'))`,
      'Lines 6 and 7 visible for multi-line excerpt (#235)',
    );

    const visibleSeg = '[data-testid="txt-scroll"] [data-unit]';
    const startRect = await page.textRect(visibleSeg, 'lazy dog.');
    const endRect = await page.textRect(visibleSeg, 'Pack my box');
    assert(startRect && endRect, '#235: both lines of sample.txt must be measurable');
    await page.drag(startRect.start, endRect.end);
    await page.waitFor(
      `![...document.querySelectorAll('button')].find((b) => b.textContent.includes('Excerpt to MindMap')).disabled`,
      '#235: multi-line selection enables Excerpt to MindMap',
    );
    await page.clickButton('Excerpt to MindMap');
    await page.waitFor(
      `document.querySelector('[aria-label="Jump to source of lazy dog. Pack my box (sample · Line 6)"]')`,
      '#235: multi-line excerpt card is titled from the folded passage, not just the first line',
    );

    // #253: delete the newly created highlight in sample.txt, then switch to the other open tab.
    await page.showSidebarTab('Highlights & Notes');
    const visibleItems = `[...${visibleTxtViewer}.querySelectorAll('[data-testid="annotation-item"]')].filter((e) => e.checkVisibility({ visibilityProperty: true }))`;
    await page.waitFor(
      `${visibleItems}.some((item) => item.textContent.includes('lazy dog.') && item.textContent.includes('Pack my box'))`,
      '#253: multi-line highlight listed in Highlights & Notes',
    );
    await page.evaluate(`(() => {
      const item = ${visibleItems}.find((el) => el.textContent.includes('lazy dog.') && el.textContent.includes('Pack my box'));
      item?.querySelector('[data-testid="annotation-delete-button"]')?.click();
    })()`);
    // This highlight backs an excerpt card, so confirm removing its source highlight.
    await page.waitFor(
      `[...${visibleTxtViewer}.querySelectorAll('[data-testid="card-source-delete-confirm-button"]')].some((e) => e.checkVisibility({ visibilityProperty: true }))`,
      '#253: card-source delete confirmation button',
    );
    await page.evaluate(`(() => {
      const confirm = [...${visibleTxtViewer}.querySelectorAll('[data-testid="card-source-delete-confirm-button"]')].find((e) => e.checkVisibility({ visibilityProperty: true }));
      confirm?.click();
    })()`);
    await page.waitFor(
      `!${visibleItems}.some((item) => item.textContent.includes('lazy dog.') && item.textContent.includes('Pack my box'))`,
      '#253: deleted highlight removed from sample.txt sidebar',
    );
    await page.waitFor(
      `[...${visibleTxtViewer}.querySelectorAll('[data-testid="undo-delete-annotation-button"]')].some((e) => e.checkVisibility({ visibilityProperty: true }))`,
      '#253: sample.txt Highlights & Notes shows Undo button',
    );

    // Switch to another document tab (`windowed-e2e`): panel Undo must be absent and Ctrl+Z / menu Undo must do nothing.
    await page.evaluate(`(() => {
      const other = ${tabs()}.find((tab) => tab.textContent.includes('windowed-e2e'));
      other?.click();
    })()`);
    await page.waitFor(
      `${tabs()}.some((tab) => tab.textContent.includes('windowed-e2e') && tab.getAttribute('aria-selected') === 'true')`,
      '#253: switched to windowed-e2e tab',
    );
    const otherTabShowsUndo = await page.evaluate(
      `[...document.querySelectorAll('[data-testid="undo-delete-annotation-button"]')].some((e) => e.checkVisibility({ visibilityProperty: true }))`,
    );
    assert(!otherTabShowsUndo, '#253: another tab must not show Undo for sample.txt highlight');

    await page.evaluate(`document.activeElement?.blur?.()`);
    await page.press('z', 'KeyZ', 2);
    await page.evaluate(`window.__synapsePreview?.chooseMenuCommand('edit.undoDelete')`);
    await new Promise((done) => setTimeout(done, 150));

    // Switch back to sample.txt: highlight must still be deleted, and Undo must now restore it.
    await page.evaluate(`${tabs()}[${sampleTxtTabIndex}]?.click()`);
    await page.waitFor(
      `${visibleScroller} && [...${visibleScroller}.querySelectorAll('[data-unit]')].some((e) => e.textContent.includes('lazy dog.'))`,
      '#253: switched back to sample.txt',
    );
    const stillDeleted = await page.evaluate(
      `!${visibleItems}.some((item) => item.textContent.includes('lazy dog.') && item.textContent.includes('Pack my box'))`,
    );
    assert(stillDeleted, '#253: Ctrl+Z in another tab must not restore sample.txt highlight');

    await page.evaluate(`document.activeElement?.blur?.()`);
    await page.press('z', 'KeyZ', 2);
    await page.waitFor(
      `${visibleItems}.some((item) => item.textContent.includes('lazy dog.') && item.textContent.includes('Pack my box'))`,
      '#253: Ctrl+Z back in sample.txt restores its deleted highlight',
    );
    await page.hideSidebar();

    // #238: Shift-click extends a TXT selection accurately even after its start row has scrolled out of view.
    await page.evaluate(`${visibleScroller}.scrollTop = 0`);
    await page.waitFor(
      `[...${visibleScroller}.querySelectorAll('[data-unit]')].some((e) => e.textContent.includes('The last line of the first section'))`,
      '#238: sample.txt scrolled to top before Shift-click',
    );
    const shiftStartRect = await page.textRect(visibleSeg, 'The last line of the first section');
    assert(shiftStartRect, '#238: measurable start point on line 10');
    await page.click(shiftStartRect.start);

    // Scroll to the bottom so line 10 unmounts completely from the virtualizer.
    await page.evaluate(`${visibleScroller}.scrollTop = ${visibleScroller}.scrollHeight`);
    await page.waitFor(
      `![...${visibleScroller}.querySelectorAll('[data-unit]')].some((e) => e.textContent.includes('The last line of the first section')) && [...${visibleScroller}.querySelectorAll('[data-unit]')].some((e) => e.textContent.includes('Filler line 115'))`,
      '#238: start row unmounted and end row rendered',
    );
    const shiftEndRect = await page.textRect(visibleSeg, 'Filler line 115');
    assert(shiftEndRect, '#238: measurable end point on Filler line 115');
    await page.shiftClick(shiftEndRect.end);

    await page.waitFor(
      `document.querySelector('[data-testid="selection-popover"]')?.dataset.popoverMode === 'create'`,
      '#238: selection popover appears after virtualized TXT Shift-click',
    );
    await page.waitFor(
      `![...document.querySelectorAll('button')].find((b) => b.textContent.includes('Excerpt to MindMap')).disabled`,
      '#238: Excerpt to MindMap enabled after virtualized TXT Shift-click',
    );
    await page.clickButton('Excerpt to MindMap');
    await page.showSidebarTab('Highlights & Notes');
    await page.waitFor(
      `${visibleItems}.some((item) => item.textContent.includes('The last line of the first section') && item.textContent.includes('Filler line 115'))`,
      '#238: saved TXT excerpt spans from unmounted start row through Shift-clicked end row',
    );
    await page.hideSidebar();
  }

  // #259: Hard-wrapped Gutenberg-style TXT (~70 chars/line) reflows smoothly at 100% and 130%
  // without comb-like long/short stubs, preserves verse/tables, and keeps highlights exact.
  {
    const gutenbergContent = [
      'CHAPTER I',
      '',
      'It is a truth universally acknowledged, that a single man in',
      'possession of a good fortune, must be in want of a wife. However',
      'little known the feelings or views of such a man may be on his',
      'first entering a neighbourhood, this truth is so well fixed in the',
      'minds of the surrounding families, that he is considered the rightful',
      'property of some one or other of their daughters.',
      '',
      'My dear Mr. Bennet, said his lady to him one day, have you heard',
      'that Netherfield Park is let at last? Mr. Bennet replied that he',
      'had not. But it is, returned she, for Mrs. Long has just been',
      'here, and she told me all about it in considerable detail today.',
      '',
      'Why, my dear, you must know, Mrs. Long says that Netherfield is',
      'taken by a young man of large fortune from the north of England;',
      'that he came down on Monday in a chaise and four to see the',
      'place, and was so much delighted with it that he agreed with',
      'Mr. Morris immediately and is to take possession before Michaelmas.',
      '',
      '    Whose woods these are I think I know.',
      '    His house is in the village though;',
      '',
      '| Name   | Role   |',
      '| ------ | ------ |',
      '| Bennet | Father |',
    ].join('\n');

    await page.evaluate(`(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([${JSON.stringify(gutenbergContent)}], 'gutenberg-wrapped.txt', { type: 'text/plain' }));
      const main = document.querySelector('main');
      main.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
      main.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    })()`);
    await page.waitFor(
      `[...document.querySelectorAll('[role="tab"]')].some((t) => t.textContent.includes('gutenberg-wrapped') && t.getAttribute('aria-selected') === 'true')`,
      '#259: hard-wrapped Gutenberg TXT tab opens',
    );
    await page.waitFor(
      `${visibleTxtViewer}?.dataset.joinWrapped === 'on'`,
      '#259: hard-wrapped TXT automatically enables Join wrapped lines',
    );

    // Ensure Standard page width at 100%, then check 100% and 130% for absence of comb stubs.
    await page.clickButton('Reading appearance');
    await page.clickButton('Standard');
    await page.press('Escape');

    const measureFirstParagraphLines = () =>
      page.evaluate(`(() => {
        const block = ${visibleTxtViewer}.querySelector('[data-start-row="2"][data-end-row="7"]');
        if (!block) return null;
        const range = document.createRange();
        range.selectNodeContents(block);
        const rects = [...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1);
        const lines = [];
        for (const r of rects) {
          const existing = lines.find((l) => Math.abs(l.top - r.top) < 4);
          if (existing) {
            existing.left = Math.min(existing.left, r.left);
            existing.right = Math.max(existing.right, r.right);
          } else {
            lines.push({ top: r.top, left: r.left, right: r.right });
          }
        }
        return lines.map((l) => Math.round(l.right - l.left));
      })()`);

    const widths100 = await measureFirstParagraphLines();
    assert(
      Array.isArray(widths100) && widths100.length >= 3,
      `#259: joined paragraph renders multiple lines at 100%, got ${JSON.stringify(widths100)}`,
    );
    const max100 = Math.max(...widths100);
    for (const width of widths100.slice(0, -1)) {
      assert(
        width >= max100 * 0.65,
        `#259: no stub line at 100% (line width ${width} vs max ${max100}, all: ${JSON.stringify(widths100)})`,
      );
    }

    await page.clickButton('Reading appearance');
    for (let step = 0; step < 3; step += 1) {
      await page.clickButton('Increase font size');
    }
    await page.waitFor(
      `document.querySelector('[data-testid="reading-font-size"]')?.textContent === '130%'`,
      '#259: TXT font size reaches 130%',
    );
    await page.press('Escape');

    const widths130 = await measureFirstParagraphLines();
    assert(
      Array.isArray(widths130) && widths130.length >= 4,
      `#259: joined paragraph reflows cleanly at 130%, got ${JSON.stringify(widths130)}`,
    );
    const max130 = Math.max(...widths130);
    for (const width of widths130.slice(0, -1)) {
      assert(
        width >= max130 * 0.65,
        `#259: no comb stub line at 130% (line width ${width} vs max ${max130}, all: ${JSON.stringify(widths130)})`,
      );
    }

    // Verse and table rows remain unjoined on their own blocks.
    const preserved = await page.evaluate(`(() => ({
      verse1: Boolean(${visibleTxtViewer}.querySelector('[data-start-row="20"][data-end-row="20"]')),
      verse2: Boolean(${visibleTxtViewer}.querySelector('[data-start-row="21"][data-end-row="21"]')),
      table1: Boolean(${visibleTxtViewer}.querySelector('[data-start-row="23"][data-end-row="23"]')),
    }))()`);
    assert(
      preserved.verse1 && preserved.verse2 && preserved.table1,
      `#259: verse and table keep line breaks: ${JSON.stringify(preserved)}`,
    );

    // Highlight across a joined line break paints cleanly and restores when toggled off.
    const joinStart = await page.textRect(SEGMENT, 'single man in');
    const joinEnd = await page.textRect(SEGMENT, 'possession of');
    assert(joinStart && joinEnd, '#259: joined segments measurable');
    await page.drag(joinStart.start, joinEnd.end);
    await page.clickButton('Yellow highlight');
    await page.waitFor(
      `${visibleTxtViewer}.querySelectorAll('[data-annotation-id]').length >= 2`,
      '#259: highlight spans seamlessly across joined line break',
    );

    // Restore 100% font size and verify Aa Customize switch toggles Join wrapped lines.
    await page.clickButton('Reading appearance');
    for (let step = 0; step < 3; step += 1) {
      await page.clickButton('Decrease font size');
    }
    await page.clickButton('Customize');
    await page.evaluate(
      `document.querySelector('[data-testid="join-wrapped-lines-switch"]').click()`,
    );
    await page.waitFor(
      `${visibleTxtViewer}?.dataset.joinWrapped === 'off'`,
      '#259: Join wrapped lines switch turns reflow off',
    );
    await page.press('Escape');
  }
}
