import { assert } from './harness.mjs';

// Issue #186: reader-authored own cards — creation from the empty-canvas hint,
// double-click on empty canvas (without zooming), canvas context menu ("New Card
// Here"), and registered command (Shift+CmdOrCtrl+N); non-overlapping placement;
// Title focused in Inspector; no jump button / no "Source removed"; nesting an
// excerpt under an own card; delete + Undo.
const SEGMENT = '[data-testid="txt-scroll"] [data-unit]';
const CARD_NODE = '.react-flow__node';
const CTRL = 2;
const META = 4;
const SHIFT = 8;

const visibleText = (text) =>
  `[...document.querySelectorAll(${JSON.stringify(SEGMENT)})].some((e) => e.checkVisibility({ visibilityProperty: true }) && e.textContent.includes(${JSON.stringify(text)}))`;

const titleInputExpr = `(() => {
  const label = [...document.querySelectorAll('label')].find((l) => l.textContent?.includes('Title'));
  return label?.querySelector('input') ?? null;
})()`;

const cardByText = (text) => `(() => {
  const el = [...document.querySelectorAll(${JSON.stringify(CARD_NODE)})].find((node) =>
    node.textContent?.includes(${JSON.stringify(text)}),
  );
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return {
    id: el.dataset.id,
    left: r.left,
    top: r.top,
    right: r.right,
    bottom: r.bottom,
    center: { x: r.left + r.width / 2, y: r.top + r.height / 2 },
  };
})()`;

async function assertNoCardOverlaps(page, description) {
  const overlap = await page.evaluate(`(() => {
    const rects = [...document.querySelectorAll(${JSON.stringify(CARD_NODE)})].map((el) => {
      const r = el.getBoundingClientRect();
      return { id: el.dataset.id, text: (el.textContent ?? '').slice(0, 30), r };
    });
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        const a = rects[i].r;
        const b = rects[j].r;
        const overlapsX = a.left < b.right && a.right > b.left;
        const overlapsY = a.top < b.bottom && a.bottom > b.top;
        if (overlapsX && overlapsY) {
          return { a: rects[i], b: rects[j] };
        }
      }
    }
    return null;
  })()`);
  assert(
    overlap === null,
    `${description}: cards must not overlap, got ${JSON.stringify(overlap)}`,
  );
}

async function waitForTitleFocused(page, expectedValue, description) {
  await page.waitFor(
    `(() => {
      const input = ${titleInputExpr};
      return input !== null && document.activeElement === input && input.value === ${JSON.stringify(expectedValue)};
    })()`,
    description,
  );
}

async function findEmptyPaneSpot(page) {
  const spot = await page.evaluate(`(() => {
    const pane = document.querySelector('.react-flow__pane')?.getBoundingClientRect();
    if (!pane) return null;
    const nodes = [...document.querySelectorAll(${JSON.stringify(CARD_NODE)})].map((el) =>
      el.getBoundingClientRect(),
    );
    const controls = document.querySelector('.react-flow__controls')?.getBoundingClientRect();
    const minimap = document.querySelector('.react-flow__minimap')?.getBoundingClientRect();
    const blockers = [...nodes, ...(controls ? [controls] : []), ...(minimap ? [minimap] : [])];
    for (let y = pane.top + 36; y < pane.bottom - 60; y += 28) {
      for (let x = pane.left + 36; x < pane.right - 60; x += 28) {
        const blocked = blockers.some(
          (b) => x >= b.left - 12 && x <= b.right + 12 && y >= b.top - 12 && y <= b.bottom + 12,
        );
        if (!blocked) return { x, y };
      }
    }
    return null;
  })()`);
  assert(spot, 'expected an unobstructed empty spot on the MindMap canvas');
  return spot;
}

export async function ownCardsFlow(page) {
  // 1. Open MindMap on an empty canvas: hint includes a clickable New Card button with AA contrast.
  await page.clickButton('Show MindMap');
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="mindmap-empty-hint"] button'))`,
    'New Card button inside empty-canvas hint',
  );
  await page.assertContrast(
    '[data-testid="mindmap-empty-hint"]',
    'empty canvas hint with New Card',
  );

  // 2. Click "New Card" in the empty-canvas hint: card is created, hint vanishes,
  //    Inspector opens with Title focused and selected, ready to type.
  await page.clickButton('New Card');
  await page.waitFor(
    `document.querySelectorAll(${JSON.stringify(CARD_NODE)}).length === 1`,
    'first own card to appear from empty-canvas hint',
  );
  await waitForTitleFocused(page, 'Untitled card', 'Inspector Title focused for new own card');

  // Typing directly replaces the selected default title.
  await page.typeText('Why do habits stick?');
  await page.waitFor(
    `Boolean(${cardByText('Why do habits stick?')})`,
    'typed Title to appear on the own card',
  );

  // 3. Own card shows no jump button and no "Source removed" anywhere (canvas, Inspector, context menu).
  const ownCardChecks = await page.evaluate(`(() => {
    const card = [...document.querySelectorAll(${JSON.stringify(CARD_NODE)})].find((node) =>
      node.textContent?.includes('Why do habits stick?'),
    );
    return {
      hasSourceRemovedOnCard: Boolean(card?.querySelector('[data-testid="card-source-removed"]')),
      hasJumpButtonOnCard: Boolean(card?.querySelector('button[aria-label*="Jump to source"]')),
      hasSourceRemovedInInspector: Boolean(
        document.querySelector('[data-testid="inspector-source-removed"]'),
      ),
    };
  })()`);
  assert(
    !ownCardChecks.hasSourceRemovedOnCard &&
      !ownCardChecks.hasJumpButtonOnCard &&
      !ownCardChecks.hasSourceRemovedInInspector,
    `own card must have no jump button and no Source removed: ${JSON.stringify(ownCardChecks)}`,
  );

  // Card context menu on an own card also omits Jump to Source.
  const topicBox = await page.evaluate(cardByText('Why do habits stick?'));
  await page.evaluate(`(() => {
    const el = document.querySelector('.react-flow__node[data-id="${topicBox.id}"]');
    el?.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: ${topicBox.center.x},
      clientY: ${topicBox.center.y},
    }));
  })()`);
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="card-context-menu"]'))`,
    'own card context menu',
  );
  assert(
    !(await page.evaluate(
      `document.querySelector('[data-testid="card-context-menu"]')?.textContent?.includes('Jump to Source')`,
    )),
    'own card context menu must not offer Jump to Source',
  );
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="card-context-menu"]')`,
    'own card context menu to close on Escape',
  );

  // 4. Select the own card as nesting target and excerpt from the TXT sample under it.
  await page.openUntil(visibleText('quick brown fox'), 'the TXT sample');
  const topicForTarget = await page.evaluate(cardByText('Why do habits stick?'));
  await page.click(topicForTarget.center);
  await page.waitFor(
    `document.querySelector('[data-testid="excerpt-button"]')?.getAttribute('aria-label') === 'Excerpt under ‘Why do habits stick?’'`,
    'own card to become the excerpt nesting target',
  );

  await page.selectText(SEGMENT, 'quick brown fox');
  await page.waitFor(
    `!document.querySelector('[data-testid="excerpt-button"]')?.disabled`,
    'Excerpt button to enable for selection',
  );
  await page.evaluate(`document.querySelector('[data-testid="excerpt-button"]')?.click()`);
  await page.waitFor(
    `document.querySelectorAll(${JSON.stringify(CARD_NODE)}).length === 2 &&
     document.querySelectorAll('.react-flow__edge').length === 1`,
    'excerpt to nest under the own card with an edge',
  );
  await assertNoCardOverlaps(page, 'after nesting excerpt under own card');

  // 5. Double-clicking empty canvas creates a card near that spot WITHOUT zooming.
  const parseScale = (transform) => {
    const match = /scale\(([^)]+)\)/.exec(transform);
    return match ? Number(match[1]) : Number.NaN;
  };
  const zoomBeforeDbl = await page.evaluate(
    `document.querySelector('.react-flow__viewport')?.style.transform ?? ''`,
  );
  const dblSpot = await findEmptyPaneSpot(page);
  await page.multiClick(dblSpot, 2);
  await page.waitFor(
    `document.querySelectorAll(${JSON.stringify(CARD_NODE)}).length === 3`,
    'double-click on empty canvas to create an own card',
  );
  await waitForTitleFocused(page, 'Untitled card', 'Inspector Title focused after double-click');
  await page.typeText('Double-click topic');
  await page.waitFor(
    `Boolean(${cardByText('Double-click topic')})`,
    'double-click card title to update',
  );
  const zoomAfterDbl = await page.evaluate(
    `document.querySelector('.react-flow__viewport')?.style.transform ?? ''`,
  );
  const scaleBefore = parseScale(zoomBeforeDbl);
  const scaleAfter = parseScale(zoomAfterDbl);
  assert(
    Number.isFinite(scaleBefore) &&
      Number.isFinite(scaleAfter) &&
      Math.abs(scaleAfter - scaleBefore) < 0.05,
    `double-clicking empty canvas must not zoom: before=${zoomBeforeDbl}, after=${zoomAfterDbl}`,
  );
  await assertNoCardOverlaps(page, 'after double-click own card');

  // 6. Right-clicking empty canvas offers "New Card Here" and creates a non-overlapping card.
  const menuSpot = await findEmptyPaneSpot(page);
  await page.evaluate(`(() => {
    const pane = document.querySelector('.react-flow__pane');
    pane?.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: ${menuSpot.x},
      clientY: ${menuSpot.y},
    }));
  })()`);
  await page.waitFor(
    `document.querySelector('[data-testid="canvas-context-menu"]')?.textContent?.includes('New Card Here')`,
    'canvas context menu with New Card Here',
  );
  await page.evaluate(`(() => {
    const item = [...document.querySelectorAll('[data-testid="canvas-context-menu"] [role="menuitem"]')].find((el) =>
      el.textContent?.includes('New Card Here'),
    );
    item?.click();
  })()`);
  await page.waitFor(
    `document.querySelectorAll(${JSON.stringify(CARD_NODE)}).length === 4`,
    'New Card Here to create an own card',
  );
  await waitForTitleFocused(page, 'Untitled card', 'Inspector Title focused after New Card Here');
  await page.typeText('Context-menu topic');
  await page.waitFor(
    `Boolean(${cardByText('Context-menu topic')})`,
    'context-menu card title to update',
  );
  await assertNoCardOverlaps(page, 'after New Card Here');

  // 7. Registered command (Shift+CmdOrCtrl+N) nests under the active nesting target.
  await page.evaluate(`document.querySelector('.react-flow__controls-fitview')?.click()`);
  await page.waitFor(
    `(() => {
      const pane = document.querySelector('.react-flow')?.getBoundingClientRect();
      const card = ${cardByText('Why do habits stick?')};
      return Boolean(
        pane && card &&
        card.center.x > pane.left && card.center.x < pane.right &&
        card.center.y > pane.top && card.center.y < pane.bottom,
      );
    })()`,
    'Fit View to bring Why do habits stick? into view',
  );
  const topicForShortcut = await page.evaluate(cardByText('Why do habits stick?'));
  await page.click(topicForShortcut.center);
  await page.waitFor(
    `document.querySelector('[data-testid="excerpt-button"]')?.getAttribute('aria-label') === 'Excerpt under ‘Why do habits stick?’'`,
    'Why do habits stick? to be selected as nesting target before Shift+Cmd+N',
  );
  await page.press('n', 'KeyN', META | SHIFT);
  await page.waitFor(
    `document.querySelectorAll(${JSON.stringify(CARD_NODE)}).length === 5 &&
     document.querySelectorAll('.react-flow__edge').length === 2`,
    'Shift+Cmd+N to nest a new own card under the active target',
  );
  await waitForTitleFocused(page, 'Untitled card', 'Inspector Title focused after Shift+Cmd+N');
  await page.typeText('Shortcut nested topic');
  await page.waitFor(
    `Boolean(${cardByText('Shortcut nested topic')})`,
    'shortcut card title to update',
  );
  await assertNoCardOverlaps(page, 'after Shift+Cmd+N nested own card');

  // 8. Delete the own card and Undo: child excerpt survives re-rooted, then Undo restores
  //    the own card and its edges without turning it into "Source removed".
  await page.evaluate(`document.querySelector('.react-flow__controls-fitview')?.click()`);
  await page.waitFor(
    `(() => {
      const pane = document.querySelector('.react-flow')?.getBoundingClientRect();
      const card = ${cardByText('Why do habits stick?')};
      return Boolean(
        pane && card &&
        card.center.x > pane.left && card.center.x < pane.right &&
        card.center.y > pane.top && card.center.y < pane.bottom,
      );
    })()`,
    'Fit View to bring Why do habits stick? into view before delete',
  );
  const topicToDelete = await page.evaluate(cardByText('Why do habits stick?'));
  await page.click(topicToDelete.center);
  await page.press('Backspace');
  await page.waitFor(
    `document.querySelectorAll(${JSON.stringify(CARD_NODE)}).length === 4 &&
     !${cardByText('Why do habits stick?')} &&
     Boolean(${cardByText('quick brown fox')})`,
    'deleting own card to remove it while keeping its child excerpt',
  );

  await page.press('z', 'KeyZ', CTRL);
  await page.waitFor(
    `document.querySelectorAll(${JSON.stringify(CARD_NODE)}).length === 5 &&
     document.querySelectorAll('.react-flow__edge').length === 2 &&
     Boolean(${cardByText('Why do habits stick?')})`,
    'Undo to restore the own card and its child edges',
  );
  const restoredChecks = await page.evaluate(`(() => {
    const card = [...document.querySelectorAll(${JSON.stringify(CARD_NODE)})].find((node) =>
      node.textContent?.includes('Why do habits stick?'),
    );
    return {
      hasSourceRemoved: Boolean(card?.querySelector('[data-testid="card-source-removed"]')),
      hasJumpButton: Boolean(card?.querySelector('button[aria-label*="Jump to source"]')),
    };
  })()`);
  assert(
    !restoredChecks.hasSourceRemoved && !restoredChecks.hasJumpButton,
    `restored own card must keep own-card presentation: ${JSON.stringify(restoredChecks)}`,
  );
}
