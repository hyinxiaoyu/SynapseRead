import { assert } from './harness.mjs';

const META = 4;
const SHIFT = 8;

const PANE_METRICS = `(() => {
  const rect = (el) => {
    if (!el) return null;
    const box = el.getBoundingClientRect();
    return { left: box.left, right: box.right, width: box.width, height: box.height };
  };
  const reader = document.getElementById('reader');
  const mindmap = document.getElementById('mindmap');
  const inspector = document.getElementById('inspector');
  const tablist = document.querySelector('[aria-label="Open documents"]');
  const activeTab = document.querySelector('[role="tab"][aria-selected="true"]');
  const activeTabClose = activeTab?.nextElementSibling ?? null;
  const excerptButton = document.querySelector('[data-testid="excerpt-button"]');
  return {
    reader: rect(reader),
    mindmap: rect(mindmap),
    inspector: rect(inspector),
    tablist: rect(tablist),
    activeTab: rect(activeTab),
    activeTabClose: rect(activeTabClose),
    excerptButton: rect(excerptButton),
  };
})()`;

const approx = (actual, expected, tolerance, label) => {
  assert(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${expected} ± ${tolerance}, got ${actual}`,
  );
};

async function measure(page) {
  await page.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
  return page.evaluate(PANE_METRICS);
}

function assertReaderControlsVisible(metrics, context) {
  assert(
    metrics.reader.width >= 420,
    `${context}: reader should stay >= 420 px, got ${metrics.reader.width}`,
  );
  assert(
    metrics.activeTab && metrics.activeTab.width > 20,
    `${context}: active tab should remain visible, got ${JSON.stringify(metrics.activeTab)}`,
  );
  assert(
    metrics.tablist &&
      metrics.activeTabClose &&
      metrics.activeTabClose.left >= metrics.tablist.left - 0.5 &&
      metrics.activeTabClose.right <= metrics.tablist.right + 0.5,
    `${context}: active tab Close button (${JSON.stringify(metrics.activeTabClose)}) must stay inside tablist (${JSON.stringify(metrics.tablist)})`,
  );
  assert(
    metrics.excerptButton &&
      metrics.excerptButton.left >= metrics.reader.left - 0.5 &&
      metrics.excerptButton.right <= metrics.reader.right + 0.5,
    `${context}: Excerpt to MindMap (${JSON.stringify(metrics.excerptButton)}) must stay inside reader (${JSON.stringify(metrics.reader)})`,
  );
}

async function dragSeparatorBy(page, separatorIndex, deltaX) {
  const separatorBox = await page.evaluate(`(() => {
    const separators = [...document.querySelectorAll('[data-slot="resizable-handle"]')];
    const target = separators[${separatorIndex}];
    if (!target) return null;
    const rect = target.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  assert(separatorBox, `expected resize handle #${separatorIndex}`);

  await page.cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: separatorBox.x,
    y: separatorBox.y,
  });
  await page.cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    button: 'left',
    clickCount: 1,
    x: separatorBox.x,
    y: separatorBox.y,
  });
  await page.cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    button: 'left',
    buttons: 1,
    x: separatorBox.x + deltaX,
    y: separatorBox.y,
  });
  await page.cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    button: 'left',
    clickCount: 1,
    x: separatorBox.x + deltaX,
    y: separatorBox.y,
  });
}

/**
 * Verifies #180 across default and user-dragged widths at 960 × 600 and 1440 × 900:
 * - Hiding either side pane gives its width back to the reader, leaving the
 *   sibling pane unchanged (±1 px), even when a dragged width is constrained at 960 px.
 * - Any sequence of Show/Hide MindMap and Show/Hide inspector restores identical
 *   widths without squeezing the reader below its 420 px floor.
 * - Direct widen, toggle-then-widen, and focus-mode-then-widen all restore the
 *   user's dragged preferred width at 1440 × 900.
 */
export async function workspaceLayoutFlow(page) {
  await page.setViewport(960, 600);
  await page.clickButton('Open');
  await page.waitFor(
    'document.querySelector(\'[role="tab"][aria-selected="true"]\')',
    'active document tab',
  );

  // 1) Default widths at 960 × 600: full toggle sequence.
  await page.clickButton('Show MindMap');
  await page.clickButton('Show inspector');
  const allOpen = await measure(page);

  assertReaderControlsVisible(allOpen, 'default 960x600 all panes open');
  assert(allOpen.mindmap.width > 0, `mindmap should be open, got ${allOpen.mindmap.width}`);
  assert(allOpen.inspector.width > 0, `inspector should be open, got ${allOpen.inspector.width}`);

  await page.clickButton('Hide MindMap');
  const mindMapHidden = await measure(page);
  approx(mindMapHidden.mindmap.width, 0, 1, 'MindMap collapsed width');
  approx(
    mindMapHidden.inspector.width,
    allOpen.inspector.width,
    1,
    'Inspector width after hiding MindMap',
  );
  approx(
    mindMapHidden.reader.width,
    allOpen.reader.width + allOpen.mindmap.width,
    2,
    'Reader width after hiding MindMap',
  );

  await page.clickButton('Hide inspector');
  await page.clickButton('Show MindMap');
  await page.clickButton('Show inspector');
  const reopenedAll = await measure(page);
  approx(reopenedAll.reader.width, allOpen.reader.width, 1, 'Reader width after full cycle');
  approx(reopenedAll.mindmap.width, allOpen.mindmap.width, 1, 'MindMap width after full cycle');
  approx(
    reopenedAll.inspector.width,
    allOpen.inspector.width,
    1,
    'Inspector width after full cycle',
  );
  assertReaderControlsVisible(reopenedAll, 'default 960x600 after full cycle');

  // 1b) Single side pane open at 960 × 600: dragging to the constraint boundary
  //     matches hide/show and focus mode without any width jump (<= 1 px).
  await page.clickButton('Hide inspector');
  await dragSeparatorBy(page, 0, -150);
  const singleMindMapDragged = await measure(page);
  assertReaderControlsVisible(singleMindMapDragged, '960x600 MindMap-alone dragged to limit');
  await page.clickButton('Hide MindMap');
  await page.clickButton('Show MindMap');
  const singleMindMapReopened = await measure(page);
  approx(
    singleMindMapReopened.mindmap.width,
    singleMindMapDragged.mindmap.width,
    1,
    'MindMap-alone hide/show matches dragged boundary width at 960x600',
  );
  await page.clickButton('Enter focus mode');
  await page.clickButton('Exit focus mode');
  const singleMindMapAfterFocus = await measure(page);
  approx(
    singleMindMapAfterFocus.mindmap.width,
    singleMindMapDragged.mindmap.width,
    1,
    'MindMap-alone focus-mode restore matches dragged boundary width at 960x600',
  );

  await page.clickButton('Hide MindMap');
  await page.clickButton('Show inspector');
  await dragSeparatorBy(page, 1, -150);
  const singleInspectorDragged = await measure(page);
  assertReaderControlsVisible(singleInspectorDragged, '960x600 Inspector-alone dragged to limit');
  await page.clickButton('Hide inspector');
  await page.clickButton('Show inspector');
  const singleInspectorReopened = await measure(page);
  approx(
    singleInspectorReopened.inspector.width,
    singleInspectorDragged.inspector.width,
    1,
    'Inspector-alone hide/show matches dragged boundary width at 960x600',
  );
  await page.clickButton('Enter focus mode');
  await page.clickButton('Exit focus mode');
  const singleInspectorAfterFocus = await measure(page);
  approx(
    singleInspectorAfterFocus.inspector.width,
    singleInspectorDragged.inspector.width,
    1,
    'Inspector-alone focus-mode restore matches dragged boundary width at 960x600',
  );

  // 2) Drag a non-default width at 1440 × 900 with both panes open, then shrink to 960 × 600.
  await page.clickButton('Show MindMap');
  await page.resetViewport();
  const beforeDrag = await measure(page);
  await dragSeparatorBy(page, 0, -100);
  const draggedAllOpen = await measure(page);
  assert(
    draggedAllOpen.mindmap.width > beforeDrag.mindmap.width + 60,
    `dragging handle should widen MindMap (${beforeDrag.mindmap.width} -> ${draggedAllOpen.mindmap.width})`,
  );

  // Shrink to 960 × 600: all three panes remain visible and reader stays >= 420 px.
  await page.setViewport(960, 600);
  const narrowDraggedAllOpen = await measure(page);
  assertReaderControlsVisible(narrowDraggedAllOpen, 'dragged 960x600 all panes open');
  assert(
    narrowDraggedAllOpen.mindmap.width > 0 && narrowDraggedAllOpen.inspector.width > 0,
    `all three panes should stay visible at 960x600, got ${JSON.stringify(narrowDraggedAllOpen)}`,
  );

  // Hide Inspector at 960 × 600: MindMap must stay unchanged (±1 px) and Reader gets Inspector's width.
  await page.clickButton('Hide inspector');
  const narrowInspectorHidden = await measure(page);
  approx(narrowInspectorHidden.inspector.width, 0, 1, 'Inspector collapsed at 960x600');
  approx(
    narrowInspectorHidden.mindmap.width,
    narrowDraggedAllOpen.mindmap.width,
    1,
    'MindMap stays unchanged when hiding Inspector at 960x600',
  );
  approx(
    narrowInspectorHidden.reader.width,
    narrowDraggedAllOpen.reader.width + narrowDraggedAllOpen.inspector.width,
    2,
    'Reader gets Inspector width at 960x600',
  );
  assertReaderControlsVisible(narrowInspectorHidden, 'dragged 960x600 Inspector hidden');

  // Re-show Inspector, then hide MindMap at 960 × 600: Inspector must stay unchanged (±1 px).
  await page.clickButton('Show inspector');
  const narrowRestoredAfterInspector = await measure(page);
  approx(
    narrowRestoredAfterInspector.mindmap.width,
    narrowDraggedAllOpen.mindmap.width,
    1,
    'MindMap restores constrained width on re-showing Inspector at 960x600',
  );
  await page.clickButton('Hide MindMap');
  const narrowMindMapHidden = await measure(page);
  approx(narrowMindMapHidden.mindmap.width, 0, 1, 'MindMap collapsed at 960x600');
  approx(
    narrowMindMapHidden.inspector.width,
    narrowDraggedAllOpen.inspector.width,
    1,
    'Inspector stays unchanged when hiding MindMap at 960x600',
  );
  approx(
    narrowMindMapHidden.reader.width,
    narrowDraggedAllOpen.reader.width + narrowDraggedAllOpen.mindmap.width,
    2,
    'Reader gets MindMap width at 960x600',
  );
  assertReaderControlsVisible(narrowMindMapHidden, 'dragged 960x600 MindMap hidden');
  await page.clickButton('Show MindMap');

  // 3a) Direct widen 960 -> 1440 (no toggles) restores dragged preferred width.
  await page.resetViewport();
  const afterDirectWiden = await measure(page);
  approx(
    afterDirectWiden.mindmap.width,
    draggedAllOpen.mindmap.width,
    2,
    'Direct widen restores dragged MindMap width',
  );
  approx(
    afterDirectWiden.inspector.width,
    draggedAllOpen.inspector.width,
    2,
    'Direct widen restores Inspector width',
  );

  // 3b) Shrink -> toggle side pane -> widen restores dragged preferred width.
  await page.setViewport(960, 600);
  await page.clickButton('Hide inspector');
  await page.clickButton('Show inspector');
  await page.resetViewport();
  const afterToggleWiden = await measure(page);
  approx(
    afterToggleWiden.mindmap.width,
    draggedAllOpen.mindmap.width,
    2,
    'Toggle-then-widen restores dragged MindMap width',
  );
  approx(
    afterToggleWiden.inspector.width,
    draggedAllOpen.inspector.width,
    2,
    'Toggle-then-widen restores Inspector width',
  );

  // 3c) Shrink -> enter/exit focus mode -> widen restores dragged preferred width.
  await page.setViewport(960, 600);
  await page.clickButton('Enter focus mode');
  await page.clickButton('Exit focus mode');
  await page.resetViewport();
  const afterFocusWiden = await measure(page);
  approx(
    afterFocusWiden.mindmap.width,
    draggedAllOpen.mindmap.width,
    2,
    'Focus-mode-then-widen restores dragged MindMap width',
  );
  approx(
    afterFocusWiden.inspector.width,
    draggedAllOpen.inspector.width,
    2,
    'Focus-mode-then-widen restores Inspector width',
  );

  // Also verify widening while inside focus mode, then exiting focus mode at 1440 × 900.
  await page.setViewport(960, 600);
  await page.clickButton('Enter focus mode');
  await page.resetViewport();
  await page.clickButton('Exit focus mode');
  const afterWidenInFocus = await measure(page);
  approx(
    afterWidenInFocus.mindmap.width,
    draggedAllOpen.mindmap.width,
    2,
    'Widen-inside-focus-mode then exit restores dragged MindMap width',
  );
  approx(
    afterWidenInFocus.inspector.width,
    draggedAllOpen.inspector.width,
    2,
    'Widen-inside-focus-mode then exit restores Inspector width',
  );

  // 4) Hidden side panes stay inert and out of Tab order, and hiding a focused
  //    pane returns focus to the reading page without stealing focus on show (#196).
  await page.selectText('[data-testid="txt-scroll"] [data-unit]', 'quick brown fox');
  await page.clickButton('Excerpt to MindMap');
  await page.waitFor(
    `document.querySelector('[aria-label^="Jump to source of quick brown fox"]')`,
    'card created before testing hidden-pane focus isolation',
  );
  const initialCardTransform = await page.waitFor(
    `document.querySelector('.react-flow__node')?.style.transform`,
    'card transform before hiding panes',
  );

  // Focus a card in MindMap, hide via ⇧⌘M -> MindMap is inert and focus returns to reader page.
  await page.waitFor(
    `(() => {
      const node = document.querySelector('.react-flow__node');
      return Boolean(node && getComputedStyle(node).visibility === 'visible');
    })()`,
    'MindMap card visible before focusing',
  );
  await page.evaluate(`document.querySelector('.react-flow__node')?.focus()`);
  await page.waitFor(
    `Boolean(document.getElementById('mindmap')?.contains(document.activeElement))`,
    'focus inside MindMap before hiding',
  );
  await page.press('m', 'KeyM', META | SHIFT);
  await page.waitFor(
    `document.getElementById('mindmap')?.inert === true && document.activeElement?.dataset?.testid === 'txt-scroll'`,
    'hiding focused MindMap marks it inert and moves focus to the reader page',
  );

  // Showing MindMap again must not take focus from the reader page.
  await page.press('m', 'KeyM', META | SHIFT);
  await page.waitFor(
    `document.getElementById('mindmap')?.inert === false`,
    're-showing MindMap clears inert',
  );
  const focusAfterShowMindMap = await page.evaluate(
    `document.activeElement?.dataset?.testid ?? null`,
  );
  assert(
    focusAfterShowMindMap === 'txt-scroll',
    `showing MindMap must not steal focus, got ${JSON.stringify(focusAfterShowMindMap)}`,
  );

  // Focus a control inside Inspector, enter focus mode via ⇧⌘F -> both panes become inert and focus returns to reader page.
  await page.evaluate(
    `document.querySelector('#inspector button[aria-label="Copy as Markdown"], #inspector button')?.focus()`,
  );
  await page.waitFor(
    `Boolean(document.getElementById('inspector')?.contains(document.activeElement))`,
    'focus inside Inspector before hiding',
  );
  await page.press('f', 'KeyF', META | SHIFT);
  await page.waitFor(
    `document.getElementById('inspector')?.inert === true && document.getElementById('mindmap')?.inert === true && document.activeElement?.dataset?.testid === 'txt-scroll'`,
    'focus mode marks both panes inert and moves focus from Inspector to the reader page',
  );
  await page.press('Escape');
  await page.waitFor(
    `document.getElementById('inspector')?.inert === false && document.getElementById('mindmap')?.inert === false`,
    'exiting focus mode restores both panes',
  );

  // Now hide both side panes so both are collapsed and inert outside focus mode.
  await page.clickButton('Hide inspector');
  await page.clickButton('Hide MindMap');
  await page.waitFor(
    `document.getElementById('mindmap')?.inert === true && document.getElementById('inspector')?.inert === true`,
    'both side panes collapsed and inert',
  );

  // Tab and Shift+Tab through the entire window: focus must never enter a hidden
  // panel, hit a collapsed resize handle, or land outside the visible window.
  await page.evaluate(`document.querySelector('[data-testid="txt-scroll"]')?.focus()`);
  for (let step = 0; step < 35; step += 1) {
    await page.press('Tab', 'Tab', step >= 25 ? SHIFT : 0);
    const active = await page.evaluate(`(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return { isBody: true };
      const r = el.getBoundingClientRect();
      return {
        isBody: false,
        tag: el.tagName,
        label: el.getAttribute('aria-label') || el.textContent?.trim().slice(0, 40) || '',
        inMindMap: Boolean(document.getElementById('mindmap')?.contains(el)),
        inInspector: Boolean(document.getElementById('inspector')?.contains(el)),
        isHandle: el.dataset.slot === 'resizable-handle',
        rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height },
        viewport: { width: window.innerWidth, height: window.innerHeight },
      };
    })()`);
    if (active.isBody) continue;
    assert(
      !active.inMindMap && !active.inInspector && !active.isHandle,
      `step ${step}: focus escaped into hidden pane or handle: ${JSON.stringify(active)}`,
    );
    assert(
      active.rect.width > 0 &&
        active.rect.height > 0 &&
        active.rect.right > 0 &&
        active.rect.left < active.viewport.width &&
        active.rect.bottom > 0 &&
        active.rect.top < active.viewport.height,
      `step ${step}: focus landed outside visible window: ${JSON.stringify(active)}`,
    );
  }

  // Pressing editing/arrow keys while side panes are hidden cannot edit, move, or delete cards.
  await page.press('ArrowDown', 'ArrowDown');
  await page.press('ArrowDown', 'ArrowDown');
  await page.press('Backspace', 'Backspace');
  await page.typeText('EDITED-INVISIBLY');

  await page.clickButton('Show MindMap');
  await page.clickButton('Show inspector');
  const cardAfter = await page.evaluate(`(() => {
    const node = document.querySelector('.react-flow__node');
    const title = document.querySelector('#inspector input')?.value ?? null;
    return node ? { transform: node.style.transform, text: node.textContent, title } : null;
  })()`);
  assert(cardAfter !== null, 'hidden-pane keys must not delete the card');
  assert(
    cardAfter.transform === initialCardTransform,
    `hidden-pane arrows must not move the card (${initialCardTransform} -> ${cardAfter.transform})`,
  );
  assert(
    cardAfter.title && !cardAfter.title.includes('EDITED-INVISIBLY'),
    `hidden-pane typing must not rename the card: ${JSON.stringify(cardAfter.title)}`,
  );
}
