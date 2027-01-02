/** Marks a text segment: its value is the unit offset of the segment's first character. */
export const UNIT_ATTRIBUTE = 'data-unit';
/**
 * Present on visual joiner spans rendered between joined hard-wrapped rows (#259).
 * Its value is the unit offset where the following row begins, so selections that
 * cross LF (`\n`), CRLF (`\r\n`), or windowed row-slot gaps map back to exact model units.
 */
export const UNIT_END_ATTRIBUTE = 'data-unit-end';

function segmentOf(node: Node | null | undefined, edge: 'first' | 'last'): HTMLElement | null {
  if (!node) return null;
  const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  if (!element) return null;
  const own = element.closest<HTMLElement>(`[${UNIT_ATTRIBUTE}]`);
  if (own) return own;
  const inside = element.querySelectorAll<HTMLElement>(`[${UNIT_ATTRIBUTE}]`);
  return (edge === 'first' ? inside[0] : inside[inside.length - 1]) ?? null;
}

const unitOf = (segment: HTMLElement) => Number(segment.getAttribute(UNIT_ATTRIBUTE));
const endOf = (segment: HTMLElement) => {
  const explicitEnd = segment.getAttribute(UNIT_END_ATTRIBUTE);
  if (explicitEnd !== null) return Number(explicitEnd);
  return unitOf(segment) + (segment.textContent?.length ?? 0);
};

/**
 * Resolves a DOM boundary point to a text position. Browsers report boundaries
 * either inside a text node or as a child index on any ancestor (a triple-click
 * often ends at the start of the next row), so both forms are handled.
 */
export function unitAtBoundary(node: Node, offset: number): number | null {
  if (node.nodeType === Node.TEXT_NODE) {
    const segment = segmentOf(node, 'first');
    if (!segment) return null;
    const explicitEnd = segment.getAttribute(UNIT_END_ATTRIBUTE);
    if (explicitEnd !== null) {
      return offset > 0 ? Number(explicitEnd) : unitOf(segment);
    }
    return unitOf(segment) + offset;
  }
  const following = segmentOf(node.childNodes[offset], 'first');
  if (following) return unitOf(following);
  const preceding = segmentOf(node.childNodes[offset - 1], 'last') ?? segmentOf(node, 'last');
  return preceding ? endOf(preceding) : null;
}

/**
 * Maps a model unit offset back to a DOM `(node, offset)` inside `root` for
 * mounted segments, or `null` if no segment covering `targetUnit` is mounted (#238).
 */
export function domBoundaryAtUnit(
  root: HTMLElement,
  targetUnit: number,
): { node: Node; offset: number } | null {
  const segments = root.querySelectorAll<HTMLElement>(`[${UNIT_ATTRIBUTE}]`);
  for (const segment of segments) {
    const start = unitOf(segment);
    const end = endOf(segment);
    if (targetUnit < start) {
      return null;
    }
    if (targetUnit <= end) {
      const text = segment.firstChild;
      const explicitEnd = segment.getAttribute(UNIT_END_ATTRIBUTE);
      if (text && text.nodeType === Node.TEXT_NODE) {
        const textLen = (text as Text).length;
        if (explicitEnd !== null) {
          return { node: text, offset: targetUnit >= Number(explicitEnd) ? textLen : 0 };
        }
        return { node: text, offset: Math.max(0, Math.min(targetUnit - start, textLen)) };
      }
      return { node: segment, offset: targetUnit >= end ? segment.childNodes.length : 0 };
    }
  }
  return null;
}

/**
 * Resolves a viewport `(clientX, clientY)` point to a DOM caret boundary across
 * Chromium, WebKit, and Firefox (`caretPositionFromPoint` with `caretRangeFromPoint`
 * fallback).
 */
export function caretPointFromClient(
  doc: Document,
  clientX: number,
  clientY: number,
): { node: Node; offset: number } | null {
  const withPosition = doc as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  if (typeof withPosition.caretPositionFromPoint === 'function') {
    const position = withPosition.caretPositionFromPoint(clientX, clientY);
    if (position?.offsetNode) {
      return { node: position.offsetNode, offset: position.offset };
    }
  }
  if (typeof doc.caretRangeFromPoint === 'function') {
    const range = doc.caretRangeFromPoint(clientX, clientY);
    if (range) {
      return { node: range.startContainer, offset: range.startOffset };
    }
  }
  return null;
}
