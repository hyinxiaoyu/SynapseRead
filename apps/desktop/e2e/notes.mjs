import { assert } from './harness.mjs';

const FIRST = 'first line\nsecond line';
const EDITED = 'first line\nsecond line\nthird line';

const visibleIn = (viewer, selector) =>
  `[...(${viewer})?.querySelectorAll(${JSON.stringify(selector)}) ?? []].filter((e) => e.checkVisibility({ visibilityProperty: true }))`;
const popover = `document.querySelector('[data-testid="selection-popover"]')`;

/**
 * Notes where they were written (#48), for any reader: a note added to a
 * highlight shows on the page, opens with the highlight, and keeps its line
 * breaks in the popover and in the sidebar, where it edits in a multi-line field.
 *
 * `highlightPoint` is an expression for a point on the highlight to click, and
 * `markerShown` one that holds once the reader draws the note marker.
 */
export async function notesInPlaceFlow(page, { name, viewer, highlightPoint, markerShown }) {
  const openHighlight = async (description) => {
    const point = await page.waitFor(highlightPoint, `${name}: the highlight to click`);
    await page.click(point);
    await page.waitFor(`${popover}?.dataset.popoverMode === 'edit'`, `${name}: ${description}`);
  };

  // Saving moves focus out of the closing note field, so put it back on a control first.
  const closePopover = async (description) => {
    await page.evaluate(`${popover}.querySelector('[data-popover-control]').focus()`);
    await page.press('Escape');
    await page.waitFor(`!${popover}`, description);
  };

  await openHighlight('a click on the highlight to open it');
  await page.clickButton('Add Note');
  await page.setInputValue('[data-testid="popover-note-input"]', FIRST);
  await page.clickButton('Save Note');
  await page.waitFor(markerShown, `${name}: the note marker on the page`);
  await closePopover(`${name}: Esc to put the popover away`);

  // Opening the highlight again shows the note at once, as written, with Edit.
  await openHighlight('the noted highlight to open');
  const shown = await page.waitFor(
    `${popover}?.querySelector('[data-testid="popover-note-text"]')?.innerText`,
    `${name}: the note to show in the popover`,
  );
  assert(shown === FIRST, `${name}: the popover keeps line breaks, got ${JSON.stringify(shown)}`);
  await page.waitFor(
    `${popover}.querySelector('[data-testid="popover-note-edit"]')`,
    `${name}: an Edit button beside the note`,
  );
  await closePopover(`${name}: Esc to put the noted popover away`);

  // The sidebar shows the note's lines and edits them in a multi-line field.
  await page.showSidebarTab('Highlights & Notes');
  const preview = `${visibleIn(viewer, '[data-testid="annotation-note-preview"]')}[0]`;
  await page.waitFor(
    `${preview}?.innerText === ${JSON.stringify(FIRST)}`,
    `${name}: the sidebar note keeps its line breaks`,
  );
  await page.evaluate(
    `${preview}.closest('[data-testid="annotation-item"]').querySelector('[data-testid="annotation-edit-button"]').click()`,
  );
  const fieldTag = await page.waitFor(
    `${visibleIn(viewer, '[data-testid="annotation-note-input"]')}[0]?.tagName`,
    `${name}: the sidebar note field`,
  );
  assert(fieldTag === 'TEXTAREA', `${name}: the sidebar edits notes in a ${fieldTag}`);
  await page.setInputValue('[data-testid="annotation-note-input"]', EDITED);
  await page.evaluate(`${visibleIn(viewer, '[data-testid="annotation-note-save"]')}[0].click()`);
  await page.waitFor(
    `${preview}?.innerText === ${JSON.stringify(EDITED)}`,
    `${name}: saving from the sidebar keeps every line`,
  );

  // Has Note leaves only the noted row; turning it off brings the rest back.
  const rows = `${visibleIn(viewer, '[data-testid="annotation-item"]')}.length`;
  const before = await page.evaluate(rows);
  assert(before > 1, `${name}: more than one highlight to filter, got ${before}`);
  await page.evaluate(
    `${visibleIn(viewer, '[data-testid="annotation-filter-has-note"]')}[0].click()`,
  );
  await page.waitFor(`${rows} === 1`, `${name}: Has Note to leave the noted row`);
  await page.evaluate(
    `${visibleIn(viewer, '[data-testid="annotation-filter-has-note"]')}[0].click()`,
  );
  await page.waitFor(`${rows} === ${before}`, `${name}: every row back without Has Note`);
  await page.hideSidebar();
}

/**
 * Verifies #198 in a real reader: typing a note for a new selection and clicking
 * elsewhere prompts Save or Discard without silently saving or losing the text,
 * and abandoning a draft never carries it into the next passage's Add Note field.
 */
export async function unsavedNoteClickAwayFlow(
  page,
  { name, viewer, selector, firstText, secondText, outsidePoint },
) {
  const rows = `${visibleIn(viewer, '[data-testid="annotation-item"]')}`;
  const rowCount = `${rows}.length`;

  await page.showSidebarTab('Highlights & Notes');
  const initialCount = await page.evaluate(rowCount);
  await page.hideSidebar();
  await page.waitForReaderLayout();

  // 1. Type a note for a new selection, then click elsewhere on the page.
  await page.selectText(selector, firstText);
  await page.waitFor(
    `${popover}?.dataset.popoverMode === 'create'`,
    `${name}: create popover for first passage`,
  );
  await page.clickButton('Add Note');
  await page.setInputValue('[data-testid="popover-note-input"]', 'Draft about the first passage');

  const away = await page.waitFor(outsidePoint, `${name}: an outside point on the page`);
  await page.click(away);

  await page.waitFor(
    `document.querySelector('[data-testid="popover-unsaved-note-warning"]') && document.querySelector('[data-testid="popover-note-input"]')?.value === 'Draft about the first passage'`,
    `${name}: click-away prompts Save or Discard and preserves draft`,
  );

  // Confirm nothing was silently saved, then explicitly Discard.
  await page.clickButton('Discard');
  await page.waitFor(`!${popover}`, `${name}: Discard closes the popover`);

  await page.showSidebarTab('Highlights & Notes');
  const afterDiscard = await page.evaluate(rowCount);
  assert(
    afterDiscard === initialCount,
    `${name}: Discard must not create a highlight (expected ${initialCount}, got ${afterDiscard})`,
  );
  await page.hideSidebar();
  await page.waitForReaderLayout();

  // 2. Select another passage and open Add Note: field must be empty (no stale draft leak).
  await page.selectText(selector, secondText);
  await page.waitFor(
    `${popover}?.dataset.popoverMode === 'create'`,
    `${name}: create popover for second passage`,
  );
  await page.clickButton('Add Note');
  await page.waitFor(
    `document.querySelector('[data-testid="popover-note-input"]')?.closest('[inert]') === null`,
    `${name}: note input open on second passage`,
  );
  const nextValue = await page.evaluate(
    `document.querySelector('[data-testid="popover-note-input"]')?.value`,
  );
  assert(
    nextValue === '',
    `${name}: Add Note on next passage must start empty, got ${JSON.stringify(nextValue)}`,
  );

  // 3. Type a note, click away, and choose Save from the prompt: saves on the second passage.
  await page.setInputValue('[data-testid="popover-note-input"]', 'Saved via click-away prompt');
  const awayAgain = await page.waitFor(outsidePoint, `${name}: outside point for second passage`);
  await page.click(awayAgain);
  await page.waitFor(
    `document.querySelector('[data-testid="popover-unsaved-note-save"]')`,
    `${name}: Save button in click-away warning`,
  );
  await page.clickButton('Save');
  await page.waitFor(`!${popover}`, `${name}: Save closes the popover`);

  await page.showSidebarTab('Highlights & Notes');
  await page.waitFor(
    `${rowCount} === ${initialCount + 1}`,
    `${name}: Save creates the highlight with its note`,
  );
  const savedOnSecond = await page.evaluate(`(() => {
    const items = ${rows};
    const match = items.find((el) => el.textContent.includes(${JSON.stringify(secondText)}) && el.textContent.includes('Saved via click-away prompt'));
    return Boolean(match);
  })()`);
  assert(savedOnSecond, `${name}: saved note must attach to the second passage`);

  // Clean up the test highlight so downstream annotation counts stay unchanged.
  await page.evaluate(`(() => {
    const items = ${rows};
    const match = items.find((el) => el.textContent.includes(${JSON.stringify(secondText)}) && el.textContent.includes('Saved via click-away prompt'));
    match?.querySelector('[data-testid="annotation-delete-button"]')?.click();
  })()`);
  await page.waitFor(
    `${rowCount} === ${initialCount}`,
    `${name}: clean up click-away test highlight`,
  );
  await page.hideSidebar();
  await page.waitForReaderLayout();
}
