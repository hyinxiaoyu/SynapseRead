import { assert } from './harness.mjs';
import { dropBinaryFile } from './pagingHelpers.mjs';

const SEGMENT = '[data-testid="txt-scroll"] [data-unit]';
const visibleTxtViewer = `[...document.querySelectorAll('[data-testid="txt-viewer"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;
const visiblePdfViewer = `[...document.querySelectorAll('[data-testid="pdf-viewer"]')].find((e) => e.checkVisibility({ visibilityProperty: true }))`;
const tabs = `[...document.querySelectorAll('[role="tab"]')]`;

/** Builds a minimal valid 1-page Helvetica (proportional font) PDF with one line per entry. */
function buildHelveticaPdf(lines) {
  const esc = (text) => text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const streamLines = lines
    .map((line, index) => `BT /F1 24 Tf 72 ${700 - index * 60} Td (${esc(line)}) Tj ET`)
    .join('\n');
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(streamLines, 'utf8')} >>\nstream\n${streamLines}\nendstream\nendobj\n`,
  ];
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

export async function anchorDriftFlow(page, server) {
  let mutateTxt = false;
  let pdfBytes = buildHelveticaPdf(['WWiiii']);
  server.addAssetOverride((relative, original) => {
    if (relative.endsWith('.txt') && mutateTxt) {
      const text = original.toString('utf8');
      if (!text.startsWith('SynapseRead sample text')) return null;
      const updated = text.replace(
        'SynapseRead sample text\n\n',
        'SynapseRead sample text\n\nInserted preface line after annotating.\n',
      );
      return Buffer.from(updated, 'utf8');
    }
    if (
      relative.endsWith('.pdf') &&
      !relative.includes('footnotes') &&
      !relative.includes('labels') &&
      !relative.includes('protected')
    ) {
      return pdfBytes;
    }
    return null;
  });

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
  mutateTxt = true;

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
  mutateTxt = false;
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

  // Proportional-font PDF re-anchoring (#181): in Helvetica, "W" is >4x wider than "i".
  // Re-anchoring "iiii" inside "WWiiii" after a shift must paint ONLY "iiii", never bleeding onto "WW".
  await page.evaluate(`${tabs}[1].click()`);
  await page.waitFor(
    `[...${visiblePdfViewer}?.querySelectorAll('.textLayer span') ?? []].some((e) => e.textContent === 'WWiiii')`,
    'proportional Helvetica PDF text layer to render WWiiii',
  );
  await page.selectText('[data-testid="pdf-viewer"] .textLayer span', 'iiii');
  await page.clickButton('Yellow highlight');
  await page.waitFor(
    `${visiblePdfViewer}?.querySelectorAll('[data-annotation-id]').length === 1`,
    'initial PDF highlight on iiii to paint',
  );

  // Shift "WWiiii" down by inserting a header line above it, then switch away and back.
  pdfBytes = buildHelveticaPdf(['Inserted header line', 'WWiiii']);
  await page.evaluate(`${tabs}[0].click()`);
  await page.waitFor(`!${visiblePdfViewer}`, 'switching away from PDF tab');
  await page.evaluate(`${tabs}[1].click()`);
  await page.waitFor(
    `document.querySelector('[data-testid="source-recovery-dialog"]')?.checkVisibility({ visibilityProperty: true })`,
    'source recovery dialog after PDF bytes changed',
  );
  await page.clickButton('Use updated file');
  await page.waitFor(
    `[...${visiblePdfViewer}?.querySelectorAll('.textLayer span') ?? []].some((e) => e.textContent === 'Inserted header line')`,
    'updated PDF text layer to render',
  );
  await page.waitFor(
    `${visiblePdfViewer}?.querySelector('[data-testid="anchor-review-notice"]')?.checkVisibility({ visibilityProperty: true })`,
    'PDF anchor review notice after content change',
  );
  const paintedBeforeReanchor = await page.evaluate(
    `${visiblePdfViewer}.querySelectorAll('[data-annotation-id]:not([data-annotation-id^="__"])').length`,
  );
  assert(
    paintedBeforeReanchor === 0,
    `mismatched PDF highlight must not paint before re-anchoring, got ${paintedBeforeReanchor}`,
  );

  await page.showSidebarTab('Highlights & Notes');
  const pdfReanchorLabel = await page.evaluate(`(() => {
    const btn = ${visiblePdfViewer}.querySelector('[data-testid="annotation-reanchor-button"]');
    if (!btn) return null;
    const label = btn.textContent.trim();
    btn.click();
    return label;
  })()`);
  assert(
    pdfReanchorLabel && pdfReanchorLabel.includes('Update highlight'),
    `expected PDF Update highlight button, got: ${pdfReanchorLabel}`,
  );
  await page.waitFor(
    `${visiblePdfViewer}?.querySelectorAll('[data-annotation-id]:not([data-annotation-id^="__"])').length === 1`,
    're-anchored PDF highlight to paint',
  );

  // Measure the painted highlight box against the real DOM glyph boxes of "WW" and "iiii".
  const geometry = await page.evaluate(`(() => {
    const viewer = ${visiblePdfViewer};
    const mark = viewer.querySelector('[data-annotation-id]:not([data-annotation-id^="__"])');
    const span = [...viewer.querySelectorAll('.textLayer span')].find((s) => s.textContent === 'WWiiii');
    const textNode = span?.firstChild;
    if (!mark || !textNode) return null;
    const wwRange = document.createRange();
    wwRange.setStart(textNode, 0);
    wwRange.setEnd(textNode, 2);
    const iiiiRange = document.createRange();
    iiiiRange.setStart(textNode, 2);
    iiiiRange.setEnd(textNode, 6);
    const m = mark.getBoundingClientRect();
    const ww = wwRange.getBoundingClientRect();
    const iiii = iiiiRange.getBoundingClientRect();
    return {
      mark: { left: m.left, right: m.right, top: m.top, bottom: m.bottom },
      ww: { left: ww.left, right: ww.right },
      iiii: { left: iiii.left, right: iiii.right, top: iiii.top, bottom: iiii.bottom },
    };
  })()`);
  assert(geometry !== null, 'measured PDF highlight and text-layer glyph boxes');
  assert(
    geometry.mark.left >= geometry.ww.right - 2,
    `re-anchored PDF highlight must not bleed onto "WW": ${JSON.stringify(geometry)}`,
  );
  assert(
    Math.abs(geometry.mark.left - geometry.iiii.left) <= 4 &&
      Math.abs(geometry.mark.right - geometry.iiii.right) <= 4,
    `re-anchored PDF highlight must align tightly with "iiii": ${JSON.stringify(geometry)}`,
  );

  // 6. Reproduce offscreen glyph-measurement failure in real Chromium: stub ONLY
  //    Range.prototype.getClientRects on the offscreen `.pdf-page` (`left === -100000px`)
  //    while leaving the visible `.textLayer` intact. Relinking to another updated PDF
  //    must keep the highlight in Needs review, never paint the old highlight, and never
  //    offer an estimated Update highlight candidate — while Find still works (#181).
  await page.evaluate(`(() => {
    const orig = Range.prototype.getClientRects;
    window.__origRangeGetClientRects = orig;
    Range.prototype.getClientRects = function (...args) {
      const container = this.startContainer;
      const el = container?.nodeType === Node.ELEMENT_NODE ? container : container?.parentElement;
      const pageHost = el?.closest?.('.pdf-page');
      if (pageHost && pageHost.style.left === '-100000px') {
        return { length: 0, item: () => null, [Symbol.iterator]: function* () {} };
      }
      return orig.apply(this, args);
    };
  })()`);
  try {
    pdfBytes = buildHelveticaPdf(['Inserted header line', 'Second inserted line', 'WWiiii']);
    await page.evaluate(`${tabs}[0].click()`);
    await page.waitFor(`!${visiblePdfViewer}`, 'switching away from PDF tab before fallback check');
    await page.evaluate(`${tabs}[1].click()`);
    await page.waitFor(
      `document.querySelector('[data-testid="source-recovery-dialog"]')?.checkVisibility({ visibilityProperty: true })`,
      'PDF source-recovery dialog on second update',
    );
    await page.clickButton('Use updated file');
    await page.waitFor(
      `[...${visiblePdfViewer}?.querySelectorAll('.textLayer span') ?? []].some((e) => e.textContent === 'Second inserted line')`,
      'second updated PDF visible text layer to render',
    );
    await page.waitFor(
      `${visiblePdfViewer}?.querySelector('[data-testid="anchor-review-notice"]')?.checkVisibility({ visibilityProperty: true })`,
      'PDF anchor review notice when glyph measurement fails',
    );
    const paintedOnFallback = await page.evaluate(
      `${visiblePdfViewer}.querySelectorAll('[data-annotation-id]:not([data-annotation-id^="__"])').length`,
    );
    assert(
      paintedOnFallback === 0,
      `old PDF highlight must not paint when glyph measurement fails, got ${paintedOnFallback}`,
    );
    await page.showSidebarTab('Highlights & Notes');
    await page.waitFor(
      `${visiblePdfViewer}?.querySelector('[data-testid="annotations-needs-review-count"]')?.textContent?.includes('1 needs review')`,
      'PDF highlight remains 1 needs review when glyph measurement fails',
    );
    // Give async re-anchor search time to settle, then confirm no Update highlight button appears.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const hasReanchorBtn = await page.evaluate(
      `Boolean(${visiblePdfViewer}?.querySelector('[data-testid="annotation-reanchor-button"]'))`,
    );
    assert(
      !hasReanchorBtn,
      'PDF Update highlight must NOT be offered when offscreen glyph measurement failed',
    );
  } finally {
    await page.evaluate(`(() => {
      if (window.__origRangeGetClientRects) {
        Range.prototype.getClientRects = window.__origRangeGetClientRects;
        delete window.__origRangeGetClientRects;
      }
    })()`);
  }

  // 7. Reopening an edited-in-place file via Open… (#214) must reuse the existing
  //    document (no empty duplicate tab), show the "has changed on disk" recovery
  //    screen immediately, and allow "Use updated file" to keep highlights & cards
  //    and run #181 anchor verification.
  mutateTxt = true;
  await page.openUntil(
    `document.querySelector('[data-testid="source-recovery-dialog"]')?.checkVisibility({ visibilityProperty: true })`,
    'source recovery dialog after reopening edited sample.txt via Open',
  );
  const sampleTabCount = await page.evaluate(
    `${tabs}.filter((tab) => tab.textContent?.trim().startsWith('sample') && !tab.textContent?.includes('-')).length`,
  );
  // Only `sample.txt`, `sample.pdf`, `sample.epub`, `sample.md` (at most 1 txt copy — specifically
  // no duplicate `sample.txt` tab with the same title added beyond the 4 distinct formats).
  const exactSampleTitleTabs = await page.evaluate(
    `${tabs}.filter((tab) => tab.textContent?.trim() === 'sample.txt').length`,
  );
  assert(
    exactSampleTitleTabs <= 1 && sampleTabCount <= 4,
    `reopening edited sample.txt via Open must not create a duplicate tab (exact=${exactSampleTitleTabs}, sample=${sampleTabCount})`,
  );
  const reopenRecoveryText = await page.evaluate(
    `document.querySelector('[data-testid="source-recovery-dialog"]').textContent`,
  );
  assert(
    reopenRecoveryText.includes('has changed on disk') &&
      reopenRecoveryText.includes('3 highlights') &&
      reopenRecoveryText.includes('1 card'),
    `reopen recovery screen must keep saved record counts: ${reopenRecoveryText}`,
  );
  await page.clickButton('Use updated file');
  await page.waitFor(
    `[...document.querySelectorAll(${JSON.stringify(SEGMENT)})].some((e) => e.textContent.includes('Inserted preface line after annotating.'))`,
    'updated TXT content to render after reopening via Open and confirming',
  );
  await page.waitFor(
    `${visibleTxtViewer}?.querySelector('[data-testid="anchor-review-notice"]')?.checkVisibility({ visibilityProperty: true })`,
    'anchor review notice to run after reopening via Open and confirming (#214)',
  );

  // 8. Issue #234: dropping two different PDFs under one filename (`paper.pdf`)
  //    lets the reader choose "Open as a new document", leaving the old document
  //    and its highlight/bookmark/card untouched in Recent (relinkable as missing),
  //    while subsequent opens and edits of `paper.pdf` resolve to the new document.
  const paperABytes = buildHelveticaPdf(['Alpha original paper passage']);
  const paperBBytes = buildHelveticaPdf(['Beta unrelated paper content']);
  const paperBEditedBytes = buildHelveticaPdf(['Beta revised second edition']);

  await dropBinaryFile(page, paperABytes.toString('base64'), 'paper.pdf', 'application/pdf');
  await page.waitFor(
    `[...${visiblePdfViewer}?.querySelectorAll('.textLayer span') ?? []].some((e) => e.textContent.includes('Alpha original paper passage'))`,
    'first dropped paper.pdf (Paper A) to render',
  );
  await page.selectText('[data-testid="pdf-viewer"] .textLayer span', 'Alpha original');
  await page.clickButton('Yellow highlight');
  await page.waitFor(
    `${visiblePdfViewer}?.querySelectorAll('[data-annotation-id]:not([data-annotation-id^="__"])').length === 1`,
    'Paper A highlight to paint',
  );
  await page.clickButton('Bookmark current location');
  await page.showSidebarTab('Bookmarks');
  await page.waitFor(
    `${visiblePdfViewer}?.querySelectorAll('[data-testid="bookmark-item"]').length === 1`,
    'Paper A bookmark to appear',
  );

  // Drop unrelated Paper B under the exact same name `paper.pdf`.
  await dropBinaryFile(page, paperBBytes.toString('base64'), 'paper.pdf', 'application/pdf');
  await page.waitFor(
    `document.querySelector('[data-testid="source-recovery-dialog"]')?.checkVisibility({ visibilityProperty: true })`,
    'source recovery dialog after dropping unrelated paper.pdf',
  );
  const samePathRecoveryText = await page.evaluate(
    `document.querySelector('[data-testid="source-recovery-dialog"]').textContent`,
  );
  assert(
    samePathRecoveryText.includes('has changed on disk') &&
      samePathRecoveryText.includes('1 highlight') &&
      samePathRecoveryText.includes('1 bookmark') &&
      samePathRecoveryText.includes('Open as a new document'),
    `same-path recovery dialog must offer Open as a new document and list saved records: ${samePathRecoveryText}`,
  );
  await page.assertContrast(
    '[data-testid="source-recovery-dialog"]',
    'Source recovery dialog with Open as a new document action',
  );

  await page.clickButton('Open as a new document');
  await page.waitFor(
    `[...${visiblePdfViewer}?.querySelectorAll('.textLayer span') ?? []].some((e) => e.textContent.includes('Beta unrelated paper content'))`,
    'Paper B to render as a new document',
  );
  const paperBHighlights = await page.evaluate(
    `${visiblePdfViewer}.querySelectorAll('[data-annotation-id]:not([data-annotation-id^="__"])').length`,
  );
  assert(paperBHighlights === 0, `new document must have 0 highlights, got ${paperBHighlights}`);
  await page.showSidebarTab('Bookmarks');
  const paperBBookmarks = await page.evaluate(
    `${visiblePdfViewer}.querySelectorAll('[data-testid="bookmark-item"]').length`,
  );
  assert(paperBBookmarks === 0, `new document must have 0 bookmarks, got ${paperBBookmarks}`);

  // Dropping Paper B again (unchanged) resolves directly to Paper B (no recovery dialog).
  await dropBinaryFile(page, paperBBytes.toString('base64'), 'paper.pdf', 'application/pdf');
  await page.waitFor(
    `!document.querySelector('[data-testid="source-recovery-dialog"]') && [...${visiblePdfViewer}?.querySelectorAll('.textLayer span') ?? []].some((e) => e.textContent.includes('Beta unrelated paper content'))`,
    're-dropping unchanged Paper B resolves to Paper B without recovery dialog',
  );

  // Dropping an edited Paper B under `paper.pdf` resolves to Paper B (0 saved records),
  // NOT to Paper A (which had 1 highlight and 1 bookmark).
  await dropBinaryFile(page, paperBEditedBytes.toString('base64'), 'paper.pdf', 'application/pdf');
  await page.waitFor(
    `document.querySelector('[data-testid="source-recovery-dialog"]')?.checkVisibility({ visibilityProperty: true })`,
    'source recovery dialog for edited Paper B',
  );
  const editedPaperBRecovery = await page.evaluate(
    `document.querySelector('[data-testid="source-recovery-dialog"]').textContent`,
  );
  assert(
    !editedPaperBRecovery.includes('1 highlight') && !editedPaperBRecovery.includes('1 bookmark'),
    `edited paper.pdf must resolve to Paper B (not Paper A): ${editedPaperBRecovery}`,
  );
  await page.clickButton('Use updated file');
  await page.waitFor(
    `[...${visiblePdfViewer}?.querySelectorAll('.textLayer span') ?? []].some((e) => e.textContent.includes('Beta revised second edition'))`,
    'edited Paper B to render after Use updated file',
  );

  // Paper A stays in Recent with its records intact and opens as missing with Relink file…
  await page.evaluate(`document.querySelector('[data-testid="recent-documents-toggle"]').click()`);
  await page.waitFor(
    `document.querySelector('[data-testid="recent-documents-menu"]')?.checkVisibility({ visibilityProperty: true })`,
    'Recent documents menu to open',
  );
  const paperRecentItems = await page.evaluate(
    `[...document.querySelectorAll('[data-testid="recent-document-item"]')].filter((el) => el.textContent?.includes('paper')).length`,
  );
  assert(
    paperRecentItems >= 2,
    `both Paper A and Paper B must appear in Recent, found ${paperRecentItems}`,
  );
  // Click the older Paper A entry (second `paper` item, since Paper B was opened more recently).
  await page.evaluate(`(() => {
    const items = [...document.querySelectorAll('[data-testid="recent-document-item"]')]
      .filter((el) => el.textContent?.includes('paper'));
    const target = items[items.length - 1];
    target?.click();
  })()`);
  await page.waitFor(
    `document.querySelector('[data-testid="source-recovery-dialog"][data-source-state="missing"]')?.checkVisibility({ visibilityProperty: true })`,
    'detached Paper A to open on missing recovery dialog with Relink file',
  );
  const detachedPaperAText = await page.evaluate(
    `document.querySelector('[data-testid="source-recovery-dialog"]').textContent`,
  );
  assert(
    detachedPaperAText.includes('could not be found at its original location') &&
      detachedPaperAText.includes('1 highlight') &&
      detachedPaperAText.includes('1 bookmark') &&
      !detachedPaperAText.includes('Open as a new document'),
    `detached Paper A recovery dialog must show missing with preserved records: ${detachedPaperAText}`,
  );
}
