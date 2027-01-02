import { hasWordGapBetweenRuns } from '@/features/reader/pdf/pdfAnchorVerification';
import type { PdfPageText } from '@/features/reader/pdf/pdfEngine';
import {
  mergeLineRects,
  normalizeBoxes,
  type PdfRotation,
  unrotateNormalizedRect,
} from '@/features/reader/pdf/pdfGeometry';
import type { NormalizedRect, PdfPageSpan } from '@/types/domain';

export interface PdfPageSelectionSpan {
  rects: NormalizedRect[];
  text: string;
}

/**
 * Reader-coordinate caret anchor captured on click while the page is mounted,
 * so a later Shift-click still extends from the exact clicked position even
 * after that page has been unmounted by virtualization (#238).
 */
export interface PdfCaretAnchor {
  pageIndex: number;
  /** UTF-16 offset across the page's `.textLayer` text nodes. */
  charOffset: number;
  /** Unrotated selection from this caret to the end of `pageIndex`. */
  tailSpan: PdfPageSelectionSpan | null;
  /** Unrotated selection from the start of `pageIndex` to this caret. */
  headSpan: PdfPageSelectionSpan | null;
}

function isEndOfContentNode(node: Node): boolean {
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return el?.closest('.endOfContent') !== null;
}

function collectLayerTextNodes(layer: Element): Text[] {
  const view = layer.ownerDocument;
  const walker = view.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const textNode = current as Text;
    if (textNode.data.length === 0 || isEndOfContentNode(textNode)) continue;
    nodes.push(textNode);
  }
  return nodes;
}

/** Returns the first and last text-node boundaries inside a PDF `.textLayer`. */
export function firstAndLastTextLayerPoints(layer: Element): {
  first: { node: Text; offset: number };
  last: { node: Text; offset: number };
} | null {
  const nodes = collectLayerTextNodes(layer);
  const first = nodes[0];
  const last = nodes[nodes.length - 1];
  if (!first || !last) return null;
  return {
    first: { node: first, offset: 0 },
    last: { node: last, offset: last.data.length },
  };
}

/**
 * Converts a DOM boundary point inside a PDF `.textLayer` (or its parent page
 * element) to a deterministic UTF-16 character offset across the layer's text nodes.
 */
export function charOffsetInTextLayer(layer: Element, node: Node, offset: number): number | null {
  const nodes = collectLayerTextNodes(layer);
  if (nodes.length === 0) return null;

  if (node.nodeType === Node.TEXT_NODE) {
    let total = 0;
    for (const candidate of nodes) {
      if (candidate === node) {
        return total + Math.max(0, Math.min(offset, candidate.data.length));
      }
      total += candidate.data.length;
    }
    return null;
  }

  // Element boundary: measure how much of the layer's text precedes `(node, offset)`.
  const view = layer.ownerDocument;
  const probe = view.createRange();
  try {
    probe.setStart(node, Math.max(0, Math.min(offset, node.childNodes.length)));
    probe.collapse(true);
  } catch {
    return null;
  }

  let total = 0;
  for (const candidate of nodes) {
    const nodeRange = view.createRange();
    nodeRange.selectNodeContents(candidate);
    if (probe.compareBoundaryPoints(Range.START_TO_START, nodeRange) <= 0) {
      return total;
    }
    if (probe.compareBoundaryPoints(Range.START_TO_END, nodeRange) <= 0) {
      return total + candidate.data.length;
    }
    total += candidate.data.length;
  }
  return total;
}

/** Inverse of {@link charOffsetInTextLayer}: maps a character offset back to a DOM point. */
export function domPointAtTextLayerOffset(
  layer: Element,
  charOffset: number,
): { node: Text; offset: number } | null {
  const nodes = collectLayerTextNodes(layer);
  if (nodes.length === 0) return null;
  let remaining = Math.max(0, charOffset);
  for (const candidate of nodes) {
    if (remaining <= candidate.data.length) {
      return { node: candidate, offset: remaining };
    }
    remaining -= candidate.data.length;
  }
  const last = nodes[nodes.length - 1] as Text;
  return { node: last, offset: last.data.length };
}

/** The selected text on one page, and where it is, read from the text layer's runs. */
export function readPageSelection(
  range: Range,
  pageElement: HTMLElement,
  rotation: PdfRotation = 0,
): PdfPageSelectionSpan | null {
  const layer = pageElement.querySelector('.textLayer');
  if (!layer) return null;
  const view = layer.ownerDocument;
  const box = pageElement.getBoundingClientRect();
  const walker = view.createTreeWalker(layer, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);

  const boxes: DOMRect[] = [];
  let text = '';
  let prevPartRect: NormalizedRect | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      if ((node as Element).tagName === 'BR' && text && range.intersectsNode(node)) {
        text += '\n';
        prevPartRect = null;
      }
      continue;
    }
    if (isEndOfContentNode(node)) continue;
    if (!range.intersectsNode(node)) continue;
    const textNode = node as Text;
    const part = view.createRange();
    part.selectNodeContents(textNode);
    if (range.startContainer === textNode) part.setStart(textNode, range.startOffset);
    if (range.endContainer === textNode) part.setEnd(textNode, range.endOffset);
    if (part.collapsed) continue;
    const partClientRects = Array.from(part.getClientRects());
    boxes.push(...partClientRects);
    const partText = part.toString();
    const partNormalized = mergeLineRects(normalizeBoxes(partClientRects, box)).map((rect) =>
      unrotateNormalizedRect(rect, rotation),
    );
    const firstPartRect = partNormalized[0] ?? null;
    if (
      prevPartRect &&
      firstPartRect &&
      hasWordGapBetweenRuns({ text, rect: prevPartRect }, { text: partText, rect: firstPartRect })
    ) {
      text += ' ';
    }
    text += partText;
    if (partNormalized.length > 0) {
      prevPartRect = partNormalized[partNormalized.length - 1] ?? null;
    }
  }

  const viewportRects = mergeLineRects(normalizeBoxes(boxes, box));
  const rects = viewportRects.map((rect) => unrotateNormalizedRect(rect, rotation));
  const cleaned = text.replace(/\n{2,}/g, '\n').trim();
  return rects.length > 0 && cleaned ? { rects, text: cleaned } : null;
}

/** Captures a DOM-independent anchor snapshot for `(node, offset)` on a mounted PDF page. */
export function capturePdfCaretAnchor(
  pageElement: HTMLElement,
  node: Node,
  offset: number,
  rotation: PdfRotation,
): PdfCaretAnchor | null {
  const rawIndex = pageElement.dataset.pageIndex;
  if (rawIndex === undefined) return null;
  const pageIndex = Number(rawIndex);
  if (!Number.isInteger(pageIndex) || pageIndex < 0) return null;
  const layer = pageElement.querySelector('.textLayer');
  if (!layer) return null;

  const charOffset = charOffsetInTextLayer(layer, node, offset);
  if (charOffset === null) return null;
  const resolved = domPointAtTextLayerOffset(layer, charOffset);
  const bounds = firstAndLastTextLayerPoints(layer);
  if (!resolved || !bounds) return null;

  const view = pageElement.ownerDocument;
  const headRange = view.createRange();
  headRange.setStart(bounds.first.node, bounds.first.offset);
  headRange.setEnd(resolved.node, resolved.offset);
  const headSpan = headRange.collapsed ? null : readPageSelection(headRange, pageElement, rotation);

  const tailRange = view.createRange();
  tailRange.setStart(resolved.node, resolved.offset);
  tailRange.setEnd(bounds.last.node, bounds.last.offset);
  const tailSpan = tailRange.collapsed ? null : readPageSelection(tailRange, pageElement, rotation);

  return { pageIndex, charOffset, headSpan, tailSpan };
}

/** Builds a full-page selection span (unrotated rects + text) from extracted PDF page text. */
export function spanFromPdfPageText(pageText: PdfPageText): PdfPageSelectionSpan | null {
  if (pageText.runs.length === 0) return null;
  let fullText = '';
  let prevHadEOL = false;
  let prevRun: PdfPageText['runs'][number] | null = null;
  const rawRects: NormalizedRect[] = [];

  for (const run of pageText.runs) {
    if (
      fullText.length > 0 &&
      prevHadEOL &&
      !fullText.endsWith(' ') &&
      !fullText.endsWith('\n') &&
      !run.text.startsWith(' ')
    ) {
      fullText += '\n';
    } else if (prevRun && hasWordGapBetweenRuns(prevRun, run)) {
      fullText += ' ';
    }
    fullText += run.text;
    rawRects.push(run.rect);
    prevHadEOL = Boolean(run.hasEOL);
    prevRun = run;
  }

  const rects = mergeLineRects(rawRects);
  const cleaned = fullText.replace(/\n{2,}/g, '\n').trim();
  return rects.length > 0 && cleaned ? { rects, text: cleaned } : null;
}

/** Reads the complete text and unrotated rects of a currently mounted PDF page. */
function readFullMountedPage(
  pageElement: HTMLElement,
  rotation: PdfRotation,
): PdfPageSelectionSpan | null {
  const layer = pageElement.querySelector('.textLayer');
  if (!layer) return null;
  const bounds = firstAndLastTextLayerPoints(layer);
  if (!bounds) return null;
  const range = pageElement.ownerDocument.createRange();
  range.setStart(bounds.first.node, bounds.first.offset);
  range.setEnd(bounds.last.node, bounds.last.offset);
  return range.collapsed ? null : readPageSelection(range, pageElement, rotation);
}

/**
 * Builds a complete PDF selection between a stored `anchor` and a Shift-clicked
 * point on `targetPageElement`, fetching unmounted intermediate pages from the
 * PDF engine rather than silently truncating to mounted pages (#238).
 *
 * Returns `null` if an unmounted intermediate page cannot be loaded so the
 * caller never accepts a shortened range.
 */
export async function buildMultiPagePdfSelection({
  anchor,
  targetPageElement,
  targetPageIndex,
  targetPoint,
  rotation,
  mountedPages,
  loadPageText,
}: {
  anchor: PdfCaretAnchor;
  targetPageElement: HTMLElement;
  targetPageIndex: number;
  targetPoint: { node: Node; offset: number };
  rotation: PdfRotation;
  mountedPages: ReadonlyMap<number, HTMLElement>;
  loadPageText?: ((pageIndex: number) => Promise<PdfPageText>) | undefined;
}): Promise<{ spans: PdfPageSpan[]; text: string } | null> {
  const targetLayer = targetPageElement.querySelector('.textLayer');
  if (!targetLayer) return null;
  const targetCharOffset = charOffsetInTextLayer(targetLayer, targetPoint.node, targetPoint.offset);
  if (targetCharOffset === null) return null;
  const targetDom = domPointAtTextLayerOffset(targetLayer, targetCharOffset);
  if (!targetDom) return null;

  // Same page (both ends mounted).
  if (anchor.pageIndex === targetPageIndex) {
    const anchorDom = domPointAtTextLayerOffset(targetLayer, anchor.charOffset);
    if (!anchorDom) return null;
    const range = targetPageElement.ownerDocument.createRange();
    if (anchor.charOffset <= targetCharOffset) {
      range.setStart(anchorDom.node, anchorDom.offset);
      range.setEnd(targetDom.node, targetDom.offset);
    } else {
      range.setStart(targetDom.node, targetDom.offset);
      range.setEnd(anchorDom.node, anchorDom.offset);
    }
    if (range.collapsed) return null;
    const selected = readPageSelection(range, targetPageElement, rotation);
    if (!selected) return null;
    return {
      spans: [{ pageIndex: targetPageIndex, rects: selected.rects }],
      text: selected.text,
    };
  }

  const forward = anchor.pageIndex < targetPageIndex;
  const firstPage = forward ? anchor.pageIndex : targetPageIndex;
  const lastPage = forward ? targetPageIndex : anchor.pageIndex;

  const targetBounds = firstAndLastTextLayerPoints(targetLayer);
  if (!targetBounds) return null;

  const targetRange = targetPageElement.ownerDocument.createRange();
  if (forward) {
    targetRange.setStart(targetBounds.first.node, targetBounds.first.offset);
    targetRange.setEnd(targetDom.node, targetDom.offset);
  } else {
    targetRange.setStart(targetDom.node, targetDom.offset);
    targetRange.setEnd(targetBounds.last.node, targetBounds.last.offset);
  }
  const targetSpan = targetRange.collapsed
    ? null
    : readPageSelection(targetRange, targetPageElement, rotation);

  const spans: PdfPageSpan[] = [];
  const texts: string[] = [];
  const append = (pageIndex: number, span: PdfPageSelectionSpan | null) => {
    if (!span || span.rects.length === 0 || !span.text) return;
    spans.push({ pageIndex, rects: span.rects });
    texts.push(span.text);
  };

  append(firstPage, forward ? anchor.tailSpan : targetSpan);

  for (let pageIndex = firstPage + 1; pageIndex < lastPage; pageIndex += 1) {
    const mounted = mountedPages.get(pageIndex);
    const mountedLayer = mounted?.querySelector<HTMLElement>('.textLayer') ?? null;
    // Trust a mounted page's DOM only once its `.textLayer` has finished rendering
    // and yields text; otherwise fall back to the PDF engine so a mounted page whose
    // text layer is still loading is never silently skipped (#238).
    if (mounted && mountedLayer?.dataset.textLayerReady === 'true') {
      const mountedSpan = readFullMountedPage(mounted, rotation);
      if (mountedSpan) {
        append(pageIndex, mountedSpan);
        continue;
      }
    }
    if (!loadPageText) {
      // Cannot verify or load an unmounted/unready intermediate page; refuse truncation.
      return null;
    }
    try {
      const pageText = await loadPageText(pageIndex);
      append(pageIndex, spanFromPdfPageText(pageText));
    } catch {
      return null;
    }
  }

  append(lastPage, forward ? targetSpan : anchor.headSpan);

  if (spans.length === 0) return null;
  return { spans, text: texts.join('\n') };
}
