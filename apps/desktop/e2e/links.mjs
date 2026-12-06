import { assert } from './harness.mjs';

// Issue #183: link visibility (>= 3:1 contrast in Light & Dark), directional arrowheads,
// solid nesting vs dashed cross-link styling, 24x24 handles shown on hover/focus/select,
// quick linking without dragging or a mouse, edge context menu, and Undo Link Delete.
const SEGMENT = '[data-testid="txt-scroll"] [data-unit]';
const CARD_NODE = '.react-flow__node';
const CTRL = 2;
const SHIFT = 8;

const visibleText = (text) =>
  `[...document.querySelectorAll(${JSON.stringify(SEGMENT)})].some((e) => e.checkVisibility({ visibilityProperty: true }) && e.textContent.includes(${JSON.stringify(text)}))`;

const cardByText = (text) => `(() => {
  const el = [...document.querySelectorAll(${JSON.stringify(CARD_NODE)})].find((node) =>
    node.textContent?.includes(${JSON.stringify(text)}),
  );
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return {
    id: el.dataset.id,
    ariaLabel: el.getAttribute('aria-label') ?? '',
    left: r.left,
    top: r.top,
    right: r.right,
    bottom: r.bottom,
    width: r.width,
    height: r.height,
    center: { x: r.left + r.width / 2, y: r.top + r.height / 2 },
  };
})()`;

async function excerptPhrase(page, phrase, expectedCount) {
  await page.selectText(SEGMENT, phrase);
  await page.waitFor(
    `!document.querySelector('[data-testid="excerpt-button"]')?.disabled`,
    `Excerpt button to enable for ${phrase}`,
  );
  await page.evaluate(`document.querySelector('[data-testid="excerpt-button"]')?.click()`);
  await page.waitFor(
    `document.querySelectorAll(${JSON.stringify(CARD_NODE)}).length === ${expectedCount}`,
    `card count to reach ${expectedCount} after "${phrase}"`,
  );
}

async function clickableCardPoint(page, text) {
  // Wait past React Flow's initial `visibility: hidden` pre-measure frame and any
  // pan/fitView settling so `elementFromPoint` hits an uncovered point on the card.
  const findExpr = `(() => {
    const pane = document.querySelector('.react-flow')?.getBoundingClientRect();
    const el = [...document.querySelectorAll(${JSON.stringify(CARD_NODE)})].find((node) =>
      node.textContent?.includes(${JSON.stringify(text)}),
    );
    if (!pane || !el) return null;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    const candidates = [
      { x: r.left + r.width * 0.35, y: r.top + r.height * 0.5 },
      { x: r.left + 28, y: r.top + r.height * 0.5 },
      { x: r.left + r.width * 0.5, y: r.bottom - 14 },
      { x: r.left + r.width * 0.5, y: r.top + 14 },
    ];
    return (
      candidates.find((c) => {
        if (c.x < pane.left || c.x > pane.right || c.y < pane.top || c.y > pane.bottom) {
          return false;
        }
        const hit = document.elementFromPoint(c.x, c.y);
        return hit && el.contains(hit) && !hit.closest('.react-flow__handle, button');
      }) ?? null
    );
  })()`;
  await page.waitFor(`Boolean(${findExpr})`, `uncovered clickable point on card "${text}"`);
  const pt = await page.evaluate(findExpr);
  assert(pt, `expected an uncovered clickable point on card "${text}"`);
  return pt;
}

async function edgeMidpoint(page, ariaLabel) {
  const pt = await page.evaluate(`(() => {
    const edge = [...document.querySelectorAll('.react-flow__edge')].find(
      (el) => el.getAttribute('aria-label') === ${JSON.stringify(ariaLabel)},
    );
    const path = edge?.querySelector('.react-flow__edge-path');
    if (!path) return null;
    const mid = path.getPointAtLength(path.getTotalLength() / 2);
    const ctm = path.getScreenCTM();
    if (!ctm) return null;
    const screen = new DOMPoint(mid.x, mid.y).matrixTransform(ctm);
    return { x: screen.x, y: screen.y };
  })()`);
  assert(pt, `expected edge midpoint for "${ariaLabel}"`);
  return pt;
}

async function rightClickEdge(page, ariaLabel) {
  const pt = await edgeMidpoint(page, ariaLabel);
  await page.evaluate(`(() => {
    const edge = [...document.querySelectorAll('.react-flow__edge')].find(
      (el) => el.getAttribute('aria-label') === ${JSON.stringify(ariaLabel)},
    );
    edge?.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: ${pt.x},
      clientY: ${pt.y},
    }));
  })()`);
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="edge-context-menu"]'))`,
    `edge context menu for "${ariaLabel}"`,
  );
}

async function probeEdges(page) {
  return page.evaluate(`(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const rgba = (color) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = '#000';
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
      return { r, g, b, a: a / 255 };
    };
    const over = (top, bottom) => ({
      r: top.r * top.a + bottom.r * (1 - top.a),
      g: top.g * top.a + bottom.g * (1 - top.a),
      b: top.b * top.a + bottom.b * (1 - top.a),
      a: 1,
    });
    const backdrop = (element) => {
      const layers = [];
      for (let node = element; node; node = node.parentElement) {
        const layer = rgba(getComputedStyle(node).backgroundColor);
        if (layer.a > 0) layers.push(layer);
        if (layer.a >= 1) break;
      }
      return layers.reduceRight((below, layer) => over(layer, below), { r: 255, g: 255, b: 255, a: 1 });
    };
    const luminance = ({ r, g, b }) => {
      const linear = (c) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
    };
    const ratio = (a, b) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    };
    const flow = document.querySelector('.react-flow');
    const flowBg = backdrop(flow);
    return [...document.querySelectorAll('.react-flow__edge')].map((edge) => {
      const path = edge.querySelector('.react-flow__edge-path');
      const style = path ? getComputedStyle(path) : null;
      const stroke = style ? over(rgba(style.stroke), flowBg) : null;
      const markerEnd = path?.getAttribute('marker-end') ?? '';
      const markerMatch = /^url\\(["']?#([^"')]+)["']?\\)$/.exec(markerEnd);
      const markerEl = markerMatch ? document.getElementById(markerMatch[1]) : null;
      const markerPath = markerEl?.querySelector('path') ?? null;
      const markerFill = markerPath ? over(rgba(getComputedStyle(markerPath).fill), flowBg) : null;
      return {
        label: edge.getAttribute('aria-label'),
        isNesting: edge.classList.contains('mindmap-edge--nesting'),
        isCross: edge.classList.contains('mindmap-edge--cross'),
        strokeWidth: style ? Number.parseFloat(style.strokeWidth) : 0,
        strokeDasharray: style?.strokeDasharray ?? '',
        strokeRatio: stroke ? ratio(stroke, flowBg) : 0,
        markerEnd,
        hasMarker: Boolean(markerEl && markerPath),
        markerRatio: markerFill ? ratio(markerFill, flowBg) : 0,
      };
    });
  })()`);
}

export async function linksFlow(page) {
  // 1. Open MindMap and TXT sample, then create a parent card, a nested child, and a peer root.
  await page.clickButton('Show MindMap');
  await page.openUntil(visibleText('quick brown fox'), 'the TXT sample');

  await excerptPhrase(page, 'quick brown fox', 1);
  const card1Initial = await page.evaluate(cardByText('quick brown fox'));
  await page.click(await clickableCardPoint(page, 'quick brown fox'));
  await page.waitFor(
    `document.querySelector('[data-testid="excerpt-button"]')?.getAttribute('aria-label') === 'Excerpt under ‘quick brown fox’'`,
    'Card 1 selected as nesting target',
  );
  await excerptPhrase(page, 'jumps over', 2);
  await page.evaluate(
    `document.querySelector('[data-testid="clear-nesting-target-button"]')?.click()`,
  );
  await page.waitFor(
    `!document.querySelector('[data-testid="clear-nesting-target-button"]')`,
    'nesting target cleared before creating peer root',
  );
  await excerptPhrase(page, 'lazy dog', 3);

  await page.waitFor(
    `document.querySelectorAll(${JSON.stringify(CARD_NODE)}).length === 3 &&
     document.querySelectorAll('.react-flow__edge').length === 1`,
    '3 cards and 1 nesting edge to appear',
  );

  // Measure handles at default zoom (100%) before Fit View: real hit box >= 24x24px.
  const zoom1Handles = await page.evaluate(`(() => {
    const handles = [...document.querySelectorAll('.react-flow__handle.mindmap-handle')];
    return handles.map((h) => {
      const r = h.getBoundingClientRect();
      return {
        testId: h.dataset.testid,
        offsetW: h.offsetWidth,
        offsetH: h.offsetHeight,
        rectW: r.width,
        rectH: r.height,
      };
    });
  })()`);
  assert(
    zoom1Handles.length === 6 &&
      zoom1Handles.every(
        // Allow Chromium float32 sub-pixel rounding on translated layers (e.g. 23.9999px).
        (h) => h.offsetW >= 24 && h.offsetH >= 24 && h.rectW >= 23.9 && h.rectH >= 23.9,
      ),
    `expected 6 >=24x24 handles at default zoom, got ${JSON.stringify(zoom1Handles)}`,
  );

  // Fit view, deselect on an empty pane spot, and move pointer off the canvas so no card
  // is hovered, focused, or selected at rest.
  await page.evaluate(`document.querySelector('.react-flow__controls-fitview')?.click()`);
  const emptySpot = await page.evaluate(`(() => {
    const pane = document.querySelector('.react-flow__pane')?.getBoundingClientRect();
    if (!pane) return null;
    for (let y = pane.bottom - 20; y > pane.top + 20; y -= 24) {
      for (let x = pane.left + 24; x < pane.right - 24; x += 24) {
        if (document.elementFromPoint(x, y)?.classList.contains('react-flow__pane')) {
          return { x, y };
        }
      }
    }
    return null;
  })()`);
  assert(emptySpot, 'expected an empty pane point to clear selection');
  await page.click(emptySpot);
  await page.mouse('mouseMoved', 8, 8);

  // 2. Handles: hidden at rest, visible on hover / focus / selected;
  //    Jump to source button remains clickable without interference.
  await page.waitFor(
    `(() => {
      if (document.querySelectorAll('.react-flow__node.selected').length > 0) return false;
      const handles = [...document.querySelectorAll('.react-flow__handle.mindmap-handle')];
      return handles.length === 6 && handles.every((h) => getComputedStyle(h, '::after').opacity === '0');
    })()`,
    'all 6 card handles to be hidden at rest',
  );

  // Hover Card 1 -> handles become visible.
  const card1Pt = await clickableCardPoint(page, 'quick brown fox');
  await page.mouse('mouseMoved', card1Pt.x, card1Pt.y);
  await page.waitFor(
    `(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(CARD_NODE)})].find((n) =>
        n.textContent?.includes('quick brown fox'),
      );
      const handles = [...(el?.querySelectorAll('.react-flow__handle.mindmap-handle') ?? [])];
      return handles.length === 2 && handles.every((h) => getComputedStyle(h, '::after').opacity === '1');
    })()`,
    'card handles to appear on hover',
  );

  // Move pointer away -> handles return to opacity 0.
  await page.mouse('mouseMoved', 8, 8);
  await page.waitFor(
    `(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(CARD_NODE)})].find((n) =>
        n.textContent?.includes('quick brown fox'),
      );
      const handles = [...(el?.querySelectorAll('.react-flow__handle.mindmap-handle') ?? [])];
      return handles.length === 2 && handles.every((h) => getComputedStyle(h, '::after').opacity === '0');
    })()`,
    'card handles to hide after pointer leaves',
  );

  // Focus Card 2 -> handles become visible.
  await page.evaluate(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(CARD_NODE)})].find((n) =>
      n.textContent?.includes('jumps over'),
    );
    el?.focus();
  })()`);
  await page.waitFor(
    `(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(CARD_NODE)})].find((n) =>
        n.textContent?.includes('jumps over'),
      );
      const handles = [...(el?.querySelectorAll('.react-flow__handle.mindmap-handle') ?? [])];
      return handles.length === 2 && handles.every((h) => getComputedStyle(h, '::after').opacity === '1');
    })()`,
    'card handles to appear on focus',
  );

  // Click Card 1 to select it (making it nesting target too) -> handles stay visible even after blur.
  await page.click(await clickableCardPoint(page, 'quick brown fox'));
  await page.evaluate(`document.activeElement?.blur?.()`);
  await page.waitFor(
    `(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(CARD_NODE)})].find((n) =>
        n.textContent?.includes('quick brown fox'),
      );
      const handles = [...(el?.querySelectorAll('.react-flow__handle.mindmap-handle') ?? [])];
      return el?.classList.contains('selected') &&
        handles.every((h) => h.dataset.visible === 'true' && getComputedStyle(h, '::after').opacity === '1');
    })()`,
    'card handles to remain visible while selected',
  );

  // Jump to source button on Card 1 is still uncovered and clickable despite the 24x24 right handle.
  await page.clickButton('Jump to source of quick brown fox (sample · Line 6)');

  // 3. Quick linking without dragging & without a mouse:
  // 3a. Context menu Link to Card… -> click Card 3 on canvas -> creates cross-link without changing nesting target (Card 1).
  assert(card1Initial, 'Card 1 should exist');
  await page.evaluate(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(CARD_NODE)})].find((n) =>
      n.textContent?.includes('jumps over'),
    );
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2,
    }));
  })()`);
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="card-context-menu"]'))`,
    'card context menu before Link to Card',
  );
  await page.evaluate(`(() => {
    const item = [...document.querySelectorAll('[data-testid="card-context-menu"] [role="menuitem"]')].find((el) =>
      el.textContent?.includes('Link to Card'),
    );
    item?.click();
  })()`);
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="link-card-picker"]'))`,
    'LinkCardPicker to open from context menu',
  );
  await page.click(await clickableCardPoint(page, 'lazy dog'));
  await page.waitFor(
    `document.querySelectorAll('.react-flow__edge').length === 2 &&
     !document.querySelector('[data-testid="link-card-picker"]')`,
    'pointer pick in linking mode to create cross-link',
  );
  assert(
    (await page.evaluate(
      `document.querySelector('[data-testid="excerpt-button"]')?.getAttribute('aria-label')`,
    )) === 'Excerpt under ‘quick brown fox’',
    'pointer linking must keep the active nesting target unchanged',
  );

  // 3b. Keyboard-only linking via registered command (Shift+CmdOrCtrl+L):
  //     filter by title + Enter creates link; check AA contrast on LinkCardPicker.
  await page.evaluate(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(CARD_NODE)})].find((n) =>
      n.textContent?.includes('quick brown fox'),
    );
    el?.focus();
  })()`);
  await page.press('l', 'KeyL', CTRL | SHIFT);
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="link-card-picker"]')) &&
     document.activeElement?.getAttribute('role') === 'combobox'`,
    'LinkCardPicker to open with combobox focused on Shift+CmdOrCtrl+L',
  );
  await page.assertContrast('[data-testid="link-card-picker"]', 'LinkCardPicker (Light)');

  const jumpsDisabled = await page.evaluate(`(() => {
    const opt = [...document.querySelectorAll('[data-testid="link-card-picker"] [role="option"]')].find((el) =>
      el.textContent?.includes('jumps over'),
    );
    return opt?.getAttribute('aria-disabled') === 'true' && Boolean(opt?.disabled);
  })()`);
  assert(jumpsDisabled, 'already-linked child card must be disabled in LinkCardPicker');

  await page.typeText('lazy dog');
  await page.press('Enter');
  await page.waitFor(
    `document.querySelectorAll('.react-flow__edge').length === 3 &&
     !document.querySelector('[data-testid="link-card-picker"]')`,
    'keyboard Enter in LinkCardPicker to create cross-link',
  );

  // Re-open with Shift+CmdOrCtrl+L -> both targets now disabled -> Esc cancels cleanly.
  await page.press('l', 'KeyL', CTRL | SHIFT);
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="link-card-picker"]'))`,
    'LinkCardPicker to reopen for Esc cancel check',
  );
  const allDisabled = await page.evaluate(`(() => {
    const opts = [...document.querySelectorAll('[data-testid="link-card-picker"] [role="option"]')];
    return opts.length === 2 && opts.every((opt) => opt.getAttribute('aria-disabled') === 'true');
  })()`);
  assert(allDisabled, 'both linked targets should be disabled on reopen');
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="link-card-picker"]')`,
    'Escape to cancel LinkCardPicker',
  );

  // 4. Link visibility (>= 3:1 in Light & Dark), arrowheads, and solid nesting vs dashed cross-links.
  const assertEdgesOk = (reports, modeLabel) => {
    assert(reports.length === 3, `${modeLabel}: expected 3 edges, got ${JSON.stringify(reports)}`);
    const nesting = reports.filter((r) => r.isNesting && !r.isCross);
    const cross = reports.filter((r) => r.isCross && !r.isNesting);
    assert(
      nesting.length === 1 && cross.length === 2,
      `${modeLabel}: expected 1 nesting + 2 cross edges, got ${JSON.stringify(reports)}`,
    );
    for (const r of reports) {
      assert(
        r.strokeWidth >= 2 &&
          r.hasMarker &&
          r.strokeRatio >= 3 &&
          r.markerRatio >= 3 &&
          (r.isNesting ? r.strokeDasharray === 'none' : r.strokeDasharray !== 'none'),
        `${modeLabel}: edge visibility/style check failed: ${JSON.stringify(r)}`,
      );
    }
  };

  assertEdgesOk(await probeEdges(page), 'Light');

  await page.emulateMedia([{ name: 'prefers-color-scheme', value: 'dark' }]);
  try {
    await page.waitFor(
      `document.querySelector('.react-flow')?.classList.contains('dark')`,
      'React Flow to switch to dark mode for link contrast check',
    );
    assertEdgesOk(await probeEdges(page), 'Dark');
  } finally {
    await page.emulateMedia([{ name: 'prefers-color-scheme', value: 'light' }]);
    await page.waitFor(
      `document.querySelector('.react-flow')?.classList.contains('light')`,
      'React Flow to restore light mode after link contrast check',
    );
  }

  // 5. Safe removal & Undo:
  // 5a. Edge context menu Delete Link on cross-link -> "Link deleted · Undo" notice -> Ctrl+Z restores it.
  const crossLabel1 = 'Link from ‘quick brown fox’ to ‘lazy dog’';
  await rightClickEdge(page, crossLabel1);
  await page.evaluate(`(() => {
    const item = [...document.querySelectorAll('[data-testid="edge-context-menu"] [role="menuitem"]')].find((el) =>
      el.textContent?.includes('Delete Link'),
    );
    item?.click();
  })()`);
  await page.waitFor(
    `document.querySelectorAll('.react-flow__edge').length === 2`,
    'Delete Link menu item to remove cross-link',
  );
  await page.waitFor(
    `(() => {
      const notice = document.querySelector('[data-testid="link-deleted-notice"]');
      const status = document.querySelector('[data-testid="link-deleted-status"]');
      return notice?.textContent?.includes('Link deleted') && status?.textContent === 'Link deleted';
    })()`,
    'Link deleted notice and live status after Delete Link',
  );
  await page.press('z', 'KeyZ', CTRL);
  await page.waitFor(
    `document.querySelectorAll('.react-flow__edge').length === 3 &&
     Boolean(document.querySelector(${JSON.stringify(`.react-flow__edge[aria-label="${crossLabel1}"]`)}))`,
    'Ctrl+Z to restore deleted cross-link with same endpoints',
  );

  // 5b. Keyboard select + Backspace on cross-link -> click Undo button in notice -> restores it.
  const crossLabel2 = 'Link from ‘jumps over’ to ‘lazy dog’';
  await page.evaluate(`(() => {
    const edge = [...document.querySelectorAll('.react-flow__edge')].find(
      (el) => el.getAttribute('aria-label') === ${JSON.stringify(crossLabel2)},
    );
    edge?.focus();
  })()`);
  await page.press('Enter');
  await page.waitFor(
    `[...document.querySelectorAll('.react-flow__edge')].some((el) => el.getAttribute('aria-label') === ${JSON.stringify(crossLabel2)} && el.classList.contains('selected'))`,
    'Enter on focused edge to select it',
  );
  await page.press('Backspace');
  await page.waitFor(
    `document.querySelectorAll('.react-flow__edge').length === 2 &&
     Boolean(document.querySelector('[data-testid="link-deleted-notice"]'))`,
    'Backspace on selected edge to remove it and show notice',
  );
  await page.evaluate(`(() => {
    const btn = [...document.querySelectorAll('[data-testid="link-deleted-notice"] button')].find(
      (el) => el.textContent?.trim() === 'Undo',
    );
    btn?.click();
  })()`);
  await page.waitFor(
    `document.querySelectorAll('.react-flow__edge').length === 3 &&
     Boolean(document.querySelector(${JSON.stringify(`.react-flow__edge[aria-label="${crossLabel2}"]`)}))`,
    'clicking Undo in notice to restore cross-link',
  );

  // 5c. Deleting a nesting link clears the child's parent relationship (stored & accessible name),
  //     and Undo restores both the solid nesting link and the child's nested-under label.
  const nestingLabel = '‘jumps over’ nested under ‘quick brown fox’';
  await rightClickEdge(page, nestingLabel);
  await page.evaluate(`(() => {
    const item = [...document.querySelectorAll('[data-testid="edge-context-menu"] [role="menuitem"]')].find((el) =>
      el.textContent?.includes('Delete Link'),
    );
    item?.click();
  })()`);
  await page.waitFor(
    `document.querySelectorAll('.react-flow__edge').length === 2`,
    'Delete Link to remove nesting edge',
  );
  const childAfterUnnest = await page.evaluate(cardByText('jumps over'));
  assert(
    !childAfterUnnest.ariaLabel.includes('nested under'),
    `deleting nesting edge should clear child parent relationship, got aria-label: ${childAfterUnnest.ariaLabel}`,
  );

  await page.press('z', 'KeyZ', CTRL);
  await page.waitFor(
    `document.querySelectorAll('.react-flow__edge').length === 3 &&
     Boolean(document.querySelector(${JSON.stringify(`.react-flow__edge.mindmap-edge--nesting[aria-label="${nestingLabel}"]`)}))`,
    'Ctrl+Z to restore deleted nesting edge with solid style',
  );
  const childAfterRestore = await page.evaluate(cardByText('jumps over'));
  assert(
    childAfterRestore.ariaLabel.includes('nested under ‘quick brown fox’'),
    `restoring nesting edge should re-attach parent relationship, got aria-label: ${childAfterRestore.ariaLabel}`,
  );

  // 6. Issue #221: a selected MindMap link must not be deleted by Backspace/Delete
  //    from the Reader, behind a modal dialog, or while the MindMap is collapsed.
  await page.click(await edgeMidpoint(page, crossLabel2));
  await page.waitFor(
    `[...document.querySelectorAll('.react-flow__edge')].some((el) => el.getAttribute('aria-label') === ${JSON.stringify(crossLabel2)} && el.classList.contains('selected'))`,
    'clicking edge midpoint to select cross-link before #221 checks',
  );

  // 6a. Reader has focus -> Backspace/Delete leaves the selected link intact.
  const readerSpot = await page.evaluate(`(() => {
    const r = document.querySelector('[data-testid="txt-scroll"]')?.getBoundingClientRect();
    return r ? { x: r.left + r.width / 2, y: r.top + Math.min(80, r.height / 2) } : null;
  })()`);
  assert(readerSpot, 'expected TXT reader scroll container rect');
  await page.click(readerSpot);
  await page.waitFor(
    `Boolean(document.activeElement?.closest('[data-testid="txt-scroll"]'))`,
    'focus to move into TXT reader before Backspace/Delete',
  );
  await page.press('Backspace');
  await page.press('Delete');
  await new Promise((done) => setTimeout(done, 250));
  const afterReaderKeys = await page.evaluate(`({
    edges: document.querySelectorAll('.react-flow__edge').length,
    notice: Boolean(document.querySelector('[data-testid="link-deleted-notice"]')),
  })`);
  assert(
    afterReaderKeys.edges === 3 && !afterReaderKeys.notice,
    `Backspace/Delete in Reader must not delete selected link: ${JSON.stringify(afterReaderKeys)}`,
  );

  // 6b. Modal dialog open -> Backspace/Delete behind modal leaves the link intact.
  await page.press('/', 'Slash', CTRL);
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="keyboard-shortcuts-dialog"]'))`,
    'Keyboard Shortcuts modal to open',
  );
  await page.press('Backspace');
  await page.press('Delete');
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="keyboard-shortcuts-dialog"]')`,
    'Keyboard Shortcuts modal to close on Escape',
  );
  const afterModalKeys = await page.evaluate(
    `document.querySelectorAll('.react-flow__edge').length`,
  );
  assert(
    afterModalKeys === 3,
    `Backspace/Delete behind modal must not delete selected link (edges: ${afterModalKeys})`,
  );

  // 6c. Collapse MindMap -> Backspace/Delete while hidden leaves the link intact
  //     and clears the stale edge selection.
  await page.clickButton('Hide MindMap');
  await page.waitFor(
    `Boolean(document.querySelector('button[aria-label="Show MindMap"]'))`,
    'MindMap to collapse',
  );
  await page.click(readerSpot);
  await page.press('Backspace');
  await page.press('Delete');
  await new Promise((done) => setTimeout(done, 250));

  await page.clickButton('Show MindMap');
  await page.waitFor(
    `Boolean(document.querySelector('button[aria-label="Hide MindMap"]')) &&
     document.querySelectorAll('.react-flow__edge').length === 3`,
    'MindMap to reopen with all 3 edges intact',
  );
  const selectedAfterReopen = await page.evaluate(
    `document.querySelectorAll('.react-flow__edge.selected').length`,
  );
  assert(
    selectedAfterReopen === 0,
    `collapsing MindMap must clear edge selection, found ${selectedAfterReopen} selected`,
  );

  // 6d. Re-selecting the edge by clicking it and pressing Backspace still deletes
  //     the link and offers Undo.
  await page.click(await edgeMidpoint(page, crossLabel2));
  await page.waitFor(
    `[...document.querySelectorAll('.react-flow__edge')].some((el) => el.getAttribute('aria-label') === ${JSON.stringify(crossLabel2)} && el.classList.contains('selected'))`,
    're-clicking edge midpoint to select it',
  );
  await page.press('Backspace');
  await page.waitFor(
    `document.querySelectorAll('.react-flow__edge').length === 2 &&
     Boolean(document.querySelector('[data-testid="link-deleted-notice"]'))`,
    'Backspace after clicking edge to delete link and show notice',
  );
  await page.press('z', 'KeyZ', CTRL);
  await page.waitFor(
    `document.querySelectorAll('.react-flow__edge').length === 3`,
    'Ctrl+Z to restore link after mouse-select Backspace delete',
  );

  // 6e. Focusing React Flow Controls (Zoom In) while a nesting link is selected
  //     must keep the link and nesting relationship intact on Backspace/Delete,
  //     and returning focus to the edge must still allow delete + Undo.
  await page.click(await edgeMidpoint(page, nestingLabel));
  await page.waitFor(
    `[...document.querySelectorAll('.react-flow__edge')].some((el) => el.getAttribute('aria-label') === ${JSON.stringify(nestingLabel)} && el.classList.contains('selected'))`,
    'selecting nesting edge before focusing Zoom In control',
  );
  await page.evaluate(`document.querySelector('.react-flow__controls-zoomin')?.focus()`);
  await page.waitFor(
    `Boolean(document.activeElement?.classList.contains('react-flow__controls-zoomin'))`,
    'Zoom In button to receive focus',
  );
  await page.press('Backspace');
  await page.press('Delete');
  await new Promise((done) => setTimeout(done, 250));
  const afterControlKeys = await page.evaluate(`({
    edges: document.querySelectorAll('.react-flow__edge').length,
    notice: Boolean(document.querySelector('[data-testid="link-deleted-notice"]')),
    childLabel: (${cardByText('jumps over')})?.ariaLabel ?? '',
  })`);
  assert(
    afterControlKeys.edges === 3 &&
      !afterControlKeys.notice &&
      afterControlKeys.childLabel.includes('nested under ‘quick brown fox’'),
    `Backspace/Delete on Zoom In button must not delete selected nesting link: ${JSON.stringify(afterControlKeys)}`,
  );

  // Return focus to the selected nesting edge -> Backspace deletes it and Ctrl+Z restores it.
  await page.evaluate(`(() => {
    const edge = [...document.querySelectorAll('.react-flow__edge')].find(
      (el) => el.getAttribute('aria-label') === ${JSON.stringify(nestingLabel)},
    );
    edge?.focus();
  })()`);
  await page.press('Backspace');
  await page.waitFor(
    `document.querySelectorAll('.react-flow__edge').length === 2 &&
     Boolean(document.querySelector('[data-testid="link-deleted-notice"]'))`,
    'Backspace after returning focus to nesting edge to delete it',
  );
  await page.press('z', 'KeyZ', CTRL);
  await page.waitFor(
    `document.querySelectorAll('.react-flow__edge').length === 3 &&
     Boolean(document.querySelector(${JSON.stringify(`.react-flow__edge.mindmap-edge--nesting[aria-label="${nestingLabel}"]`)}))`,
    'Ctrl+Z to restore nesting edge after canvas delete',
  );

  // 6f. EdgeContextMenu Delete Link item responds to Backspace/Delete for its
  //     targeted edge — even after focus moves to a card and returns to the menu —
  //     and restores that exact edge on Undo.
  await rightClickEdge(page, crossLabel1);
  await page.waitFor(
    `document.activeElement?.getAttribute('role') === 'menuitem' &&
     document.activeElement?.textContent?.includes('Delete Link')`,
    'Delete Link menuitem to be focused when edge context menu opens',
  );
  await page.evaluate(`document.querySelector('.react-flow__node')?.focus()`);
  await page.waitFor(
    `Boolean(document.activeElement?.classList.contains('react-flow__node'))`,
    'focus to move from edge context menu to a card',
  );
  await page.evaluate(
    `document.querySelector('[data-testid="edge-context-menu"] [data-command-delete-link]')?.focus()`,
  );
  await page.waitFor(
    `Boolean(document.activeElement?.hasAttribute('data-command-delete-link'))`,
    'focus to return from card to Delete Link menuitem',
  );
  await page.press('Backspace');
  await page.waitFor(
    `document.querySelectorAll('.react-flow__edge').length === 2 &&
     !document.querySelector(${JSON.stringify(`.react-flow__edge[aria-label="${crossLabel1}"]`)}) &&
     !document.querySelector('[data-testid="edge-context-menu"]') &&
     Boolean(document.querySelector('[data-testid="link-deleted-notice"]'))`,
    'Backspace on EdgeContextMenu Delete Link to delete targeted cross-link after card focus round-trip',
  );
  await page.press('z', 'KeyZ', CTRL);
  await page.waitFor(
    `document.querySelectorAll('.react-flow__edge').length === 3 &&
     Boolean(document.querySelector(${JSON.stringify(`.react-flow__edge[aria-label="${crossLabel1}"]`)}))`,
    'Ctrl+Z to restore the exact cross-link deleted via EdgeContextMenu Backspace',
  );

  // Closing the edge context menu with Escape restores normal canvas Backspace deletion.
  await rightClickEdge(page, crossLabel1);
  await page.press('Escape');
  await page.waitFor(
    `!document.querySelector('[data-testid="edge-context-menu"]')`,
    'Escape to close edge context menu',
  );
  await page.evaluate(`(() => {
    const edge = [...document.querySelectorAll('.react-flow__edge')].find(
      (el) => el.getAttribute('aria-label') === ${JSON.stringify(crossLabel1)},
    );
    edge?.focus();
  })()`);
  await page.press('Delete');
  await page.waitFor(
    `document.querySelectorAll('.react-flow__edge').length === 2 &&
     Boolean(document.querySelector('[data-testid="link-deleted-notice"]'))`,
    'Delete on selected edge after closing EdgeContextMenu to remove link',
  );
  await page.press('z', 'KeyZ', CTRL);
  await page.waitFor(
    `document.querySelectorAll('.react-flow__edge').length === 3 &&
     Boolean(document.querySelector(${JSON.stringify(`.react-flow__edge[aria-label="${crossLabel1}"]`)}))`,
    'Ctrl+Z to restore cross-link after post-menu canvas Delete',
  );
}
