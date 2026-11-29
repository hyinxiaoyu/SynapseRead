import { assert } from './harness.mjs';

const SEGMENT = '[data-testid="txt-scroll"] [data-unit]';
const visibleTxtViewer = `[...document.querySelectorAll('[data-testid="txt-viewer"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;
const tabs = `[...document.querySelectorAll('[role="tab"]')]`;

export async function anchorDriftFlow(page, server) {
  await page.clickButton('Show MindMap');
  await page.clickButton('Open');
  await page.waitFor(
    `[...document.querySelectorAll(${JSON.stringify(SEGMENT)})].some((e) => e.textContent.includes('SynapseRead sample text'))`,
    'sample.txt to render',
  );

  // 1. Highlight line 1 (will keep exact byte offsets after inserting below line 2).
  await page.selectText(SEGMENT, 'SynapseRead sample text');
  await page.clickButton('Yellow highlight');
  await page.waitFor(
    `[...${visibleTxtViewer}.querySelectorAll('[data-annotation-id]')].some((e) => e.textContent === 'SynapseRead sample text')`,
    'line 1 highlight to paint',
  );

  // 2. Highlight line 6 (will drift after insertion; left un-reanchored to test restore-on-relink-back).
  await page.selectText(SEGMENT, 'The quick brown fox jumps over the lazy dog.');
  await page.clickButton('Green highlight');
  await page.waitFor(
    `[...${visibleTxtViewer}.querySelectorAll('[data-annotation-id]')].some((e) => e.textContent === 'The quick brown fox jumps over the lazy dog.')`,
    'line 6 highlight to paint',
  );

  // 3. Excerpt line 7 to MindMap (will drift after insertion; will be re-anchored via button).
  await page.selectText(SEGMENT, 'Pack my box with five dozen liquor jugs.');
  await page.waitFor(
    `![...document.querySelectorAll('button')].find((b) => b.textContent.includes('Excerpt to MindMap')).disabled`,
    'Excerpt to MindMap to enable',
  );
  await page.clickButton('Excerpt to MindMap');
  await page.waitFor(
    `[...${visibleTxtViewer}.querySelectorAll('[data-annotation-id]')].some((e) => e.textContent === 'Pack my box with five dozen liquor jugs.')`,
    'line 7 card excerpt highlight to paint',
  );
  await page.waitFor(
    `document.querySelector('[aria-label^="Jump to source of Pack my box with five dozen liquor jugs."]')`,
    'MindMap card for line 7 excerpt',
  );

  // Open a second tab so switching away and back triggers source verification.
  await page.clickButton('Open');
  await page.waitFor(`${tabs}.length === 2`, 'second tab to open');

  // Mutate the TXT fixture bytes on disk (via the test server) by inserting a line below line 2.
  server.addAssetOverride((relative, original) => {
    if (!relative.endsWith('.txt')) return null;
    const text = original.toString('utf8');
    if (!text.startsWith('SynapseRead sample text')) return null;
    const updated = text.replace(
      'SynapseRead sample text\n\n',
      'SynapseRead sample text\n\nInserted preface line after annotating.\n',
    );
    return Buffer.from(updated, 'utf8');
  });

  // Switch back to sample.txt -> recovery screen explains what changed and what is preserved.
  await page.evaluate(`${tabs}[0].click()`);
  await page.waitFor(
    `document.querySelector('[data-testid="source-recovery-dialog"]')?.checkVisibility({ visibilityProperty: true })`,
    'source recovery dialog after TXT bytes changed',
  );
  const recoveryText = await page.evaluate(
    `document.querySelector('[data-testid="source-recovery-dialog"]').textContent`,
  );
  assert(
    recoveryText.includes('3 highlights') && recoveryText.includes('1 card'),
    `recovery screen lists saved record counts: ${recoveryText}`,
  );
  await page.clickButton('Use updated file');

  // Wait for updated text and post-update verification notice.
  await page.waitFor(
    `[...document.querySelectorAll(${JSON.stringify(SEGMENT)})].some((e) => e.textContent.includes('Inserted preface line after annotating.'))`,
    'updated TXT content to render',
  );
  await page.waitFor(
    `${visibleTxtViewer}?.querySelector('[data-testid="anchor-review-notice"]')?.checkVisibility({ visibilityProperty: true })`,
    'anchor review summary notice after content-changing relink',
  );

  // Acceptance #1: NO highlight paints text that differs from its stored excerpt.
  const paintedTexts = await page.evaluate(
    `[...${visibleTxtViewer}.querySelectorAll('[data-annotation-id]:not([data-annotation-id^="__"])')].map((e) => e.textContent)`,
  );
  assert(
    paintedTexts.length === 1 && paintedTexts[0] === 'SynapseRead sample text',
    `only the unchanged highlight should paint, got: ${JSON.stringify(paintedTexts)}`,
  );

  // Acceptance #2 & #3: MindMap card shows Needs review, and jumping explains "This passage changed".
  await page.waitFor(
    `document.querySelector('[data-testid="card-source-needs-review"]')?.textContent?.trim() === 'Needs review'`,
    'MindMap card Needs review badge',
  );
  await page.waitFor(
    `document.querySelector('[data-testid="mindmap-needs-review-count"]')?.textContent?.includes('1')`,
    'MindMap header Needs review count',
  );
  await page.evaluate(
    `document.querySelector('[aria-label^="Jump to source of Pack my box with five dozen liquor jugs."]').click()`,
  );
  await page.waitFor(
    `${visibleTxtViewer}?.querySelector('[data-testid="passage-changed-notice"]')?.textContent?.includes('This passage changed')`,
    'passage changed notice when jumping from mismatched card',
  );
  const pulsedOnMismatch = await page.evaluate(`document.querySelectorAll('.anchor-pulse').length`);
  assert(pulsedOnMismatch === 0, 'mismatched jump must not pulse unrelated text');

  // Open Highlights & Notes via the notice's Review button (or sidebar).
  await page.showSidebarTab('Highlights & Notes');
  await page.waitFor(
    `${visibleTxtViewer}?.querySelector('[data-testid="annotations-needs-review-count"]')?.textContent?.includes('2')`,
    '2 highlights counted as needing review',
  );
  const reviewBadgeCount = await page.evaluate(
    `${visibleTxtViewer}.querySelectorAll('[data-testid="annotation-needs-review"]').length`,
  );
  assert(reviewBadgeCount === 2, `expected 2 Needs review badges, got ${reviewBadgeCount}`);

  // Check WCAG AA contrast on the new badges and notices.
  await page.assertContrast(
    '[aria-label="Document reader"], [data-testid="mindmap-pane"]',
    'Anchor drift review badges and notices',
  );

  // Re-anchor the MindMap card's highlight via "Found at Line 8 · Update highlight".
  const packReanchorClicked = await page.evaluate(`(() => {
    const items = [...${visibleTxtViewer}.querySelectorAll('[data-testid="annotation-item"]')];
    const target = items.find((item) => item.textContent.includes('Pack my box with five dozen liquor jugs.'));
    const button = target?.querySelector('[data-testid="annotation-reanchor-button"]');
    if (!button) return null;
    const label = button.textContent.trim();
    button.click();
    return label;
  })()`);
  assert(
    packReanchorClicked &&
      packReanchorClicked.includes('Found at Line 8') &&
      packReanchorClicked.includes('Update highlight'),
    `expected Found at Line 8 · Update highlight button, got: ${packReanchorClicked}`,
  );

  // After re-anchoring, the highlight paints on its new line and the card is clear.
  await page.waitFor(
    `[...${visibleTxtViewer}.querySelectorAll('[data-annotation-id]')].some((e) => e.textContent === 'Pack my box with five dozen liquor jugs.')`,
    're-anchored highlight to paint on its new location',
  );
  await page.waitFor(
    `!document.querySelector('[data-testid="card-source-needs-review"]')`,
    'MindMap card Needs review badge to clear after re-anchoring',
  );
  await page.waitFor(
    `${visibleTxtViewer}?.querySelector('[data-testid="annotations-needs-review-count"]')?.textContent?.includes('1')`,
    'remaining Needs review count to drop to 1',
  );

  // Jumping from the re-anchored card now lands on and pulses the passage!
  await page.evaluate(
    `document.querySelector('[aria-label^="Jump to source of Pack my box with five dozen liquor jugs."]').click()`,
  );
  await page.waitFor(
    `[...document.querySelectorAll('.anchor-pulse')].some((e) => e.textContent === 'Pack my box with five dozen liquor jugs.')`,
    'jump after re-anchoring to pulse the exact passage',
  );

  // Acceptance #2: Relinking back to the original file restores the un-reanchored highlight.
  server.clearAssetOverrides();
  await page.evaluate(`${tabs}[1].click()`);
  await page.waitFor(`!${visibleTxtViewer}`, 'switching away to second tab');
  await page.evaluate(`${tabs}[0].click()`);
  await page.waitFor(
    `document.querySelector('[data-testid="source-recovery-dialog"]')?.checkVisibility({ visibilityProperty: true })`,
    'source recovery dialog after restoring original TXT bytes',
  );
  await page.clickButton('Use updated file');
  await page.waitFor(
    `![...document.querySelectorAll(${JSON.stringify(SEGMENT)})].some((e) => e.textContent.includes('Inserted preface line after annotating.'))
      && [...document.querySelectorAll(${JSON.stringify(SEGMENT)})].some((e) => e.textContent.includes('SynapseRead sample text'))`,
    'original TXT content to render again',
  );
  await page.waitFor(
    `[...${visibleTxtViewer}.querySelectorAll('[data-annotation-id]')].some((e) => e.textContent === 'The quick brown fox jumps over the lazy dog.')`,
    'original un-reanchored highlight to be restored when relinked back to original file',
  );
}
