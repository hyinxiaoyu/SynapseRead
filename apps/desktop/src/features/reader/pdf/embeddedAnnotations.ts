import type { NormalizedRect } from '@/types/domain';

import type { PdfEmbeddedAnnotation, PdfInternalLink } from './pdfEngine';
import {
  noteMarkerPoint,
  type PdfRotation,
  rotatedRectBounds,
  rotateNormalizedRect,
} from './pdfGeometry';

/** CSS pixel height of the compact note indicator badge (`h-4`). */
export const EMBEDDED_MARKER_HEIGHT_PX = 16;
/** Minimum CSS pixel hit-box dimension for single overlay (`Text` / `FreeText`) triggers (`min-w-4 min-h-4`). */
export const EMBEDDED_OVERLAY_MIN_SIZE_PX = 16;
/** Gap (CSS px) left between an annotation badge and an avoided internal link edge. */
export const EMBEDDED_LINK_CLEARANCE_PX = 2;

/** Exact CSS pixel width of a compact marker badge so avoidance math matches the DOM box. */
export function embeddedMarkerWidthPx(count: number): number {
  if (count <= 1) return 16;
  return 20 + String(count).length * 8;
}

interface CssBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface EmbeddedAnnotationTriggerGroup {
  /** Stable key combining page index and member annotation ids. */
  key: string;
  /** Whether the trigger renders as a compact badge or covers a single non-overlapping overlay rect. */
  kind: 'marker' | 'overlay';
  annotations: readonly PdfEmbeddedAnnotation[];
  /** Normalized `[0, 1]` placement on the rotated page. */
  marker?: { x: number; y: number };
  /** Rendered CSS pixel width for compact `marker` triggers. */
  badgeWidthPx?: number;
  rect?: NormalizedRect;
  tooltip: string;
  ariaLabel: string;
}

function clampMarkerCoord(value: number): number {
  return Math.min(0.985, Math.max(0.015, value));
}

function boxesOverlap(a: CssBox, b: CssBox): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function boxFromCenter(cx: number, cy: number, width: number, height: number): CssBox {
  return {
    left: cx - width / 2,
    top: cy - height / 2,
    right: cx + width / 2,
    bottom: cy + height / 2,
  };
}

function clampCenterToPage(
  cx: number,
  cy: number,
  width: number,
  height: number,
  pageWidth: number,
  pageHeight: number,
): { x: number; y: number } {
  const minX = Math.min(pageWidth / 2, width / 2 + 1);
  const maxX = Math.max(minX, pageWidth - width / 2 - 1);
  const minY = Math.min(pageHeight / 2, height / 2 + 1);
  const maxY = Math.max(minY, pageHeight - height / 2 - 1);
  return {
    x: Math.min(maxX, Math.max(minX, cx)),
    y: Math.min(maxY, Math.max(minY, cy)),
  };
}

interface RawTrigger {
  annotation: PdfEmbeddedAnnotation;
  kind: 'marker' | 'overlay';
  marker?: { x: number; y: number };
  rect?: NormalizedRect;
  box: CssBox;
}

function formatSingleTooltip(annot: PdfEmbeddedAnnotation): string {
  return `${annot.author ? `${annot.author}: ` : ''}${annot.contents}`;
}

function formatGroupTooltip(annotations: readonly PdfEmbeddedAnnotation[]): string {
  if (annotations.length === 1) {
    return formatSingleTooltip(annotations[0]!);
  }
  return annotations.map((annot) => `${annot.subtype} — ${formatSingleTooltip(annot)}`).join('\n');
}

function formatGroupAriaLabel(annotations: readonly PdfEmbeddedAnnotation[]): string {
  if (annotations.length === 1) {
    const annot = annotations[0]!;
    return annot.author
      ? `Embedded ${annot.subtype} note by ${annot.author}`
      : `Embedded ${annot.subtype} note`;
  }
  const subtypes = annotations.map((annot) => annot.subtype).join(', ');
  return `${annotations.length} embedded notes (${subtypes})`;
}

/**
 * Picks an anchor strictly inside an overlapping pair's intersection so merged groups
 * (e.g. crossing `FreeText` boxes) never claim empty corners of their bounding box.
 */
function pickGroupAnchorPx(members: readonly RawTrigger[]): { x: number; y: number } {
  for (let i = 0; i < members.length; i += 1) {
    const a = members[i]!.box;
    for (let j = i + 1; j < members.length; j += 1) {
      const b = members[j]!.box;
      if (!boxesOverlap(a, b)) continue;
      const left = Math.max(a.left, b.left);
      const right = Math.min(a.right, b.right);
      const top = Math.max(a.top, b.top);
      const bottom = Math.min(a.bottom, b.bottom);
      return { x: (left + right) / 2, y: (top + bottom) / 2 };
    }
  }
  const first = members[0]!.box;
  return { x: (first.left + first.right) / 2, y: (first.top + first.bottom) / 2 };
}

function unionBoxes(boxes: readonly CssBox[]): CssBox {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const box of boxes) {
    if (box.left < left) left = box.left;
    if (box.top < top) top = box.top;
    if (box.right > right) right = box.right;
    if (box.bottom > bottom) bottom = box.bottom;
  }
  return { left, top, right, bottom };
}

/**
 * Places a compact badge as close as possible to `(anchorX, anchorY)` while staying
 * outside every internal link hotzone (and previously placed triggers) by `EMBEDDED_LINK_CLEARANCE_PX`.
 */
function placeMarkerAvoidingLinks(
  anchorX: number,
  anchorY: number,
  width: number,
  height: number,
  linkBoxes: readonly CssBox[],
  placedTriggerBoxes: readonly CssBox[],
  pageWidth: number,
  pageHeight: number,
): { x: number; y: number; box: CssBox } {
  const base = clampCenterToPage(anchorX, anchorY, width, height, pageWidth, pageHeight);
  const baseBox = boxFromCenter(base.x, base.y, width, height);
  const overlapsAnyLink = (box: CssBox) => linkBoxes.some((link) => boxesOverlap(box, link));
  const overlapsAnyTrigger = (box: CssBox) =>
    placedTriggerBoxes.some((other) => boxesOverlap(box, other));

  if (!overlapsAnyLink(baseBox) && !overlapsAnyTrigger(baseBox)) {
    return { x: base.x, y: base.y, box: baseBox };
  }

  const collidingLinks = linkBoxes.filter((link) => boxesOverlap(baseBox, link));
  const collidingTriggers = placedTriggerBoxes.filter((other) => boxesOverlap(baseBox, other));
  const allColliding = [...collidingLinks, ...collidingTriggers];
  const referenceBoxes: CssBox[] = [];
  if (collidingLinks.length > 0) referenceBoxes.push(unionBoxes(collidingLinks));
  if (allColliding.length > 0) referenceBoxes.push(unionBoxes(allColliding));
  referenceBoxes.push(...allColliding);

  const gap = EMBEDDED_LINK_CLEARANCE_PX;
  const halfW = width / 2;
  const halfH = height / 2;
  const rawCandidates: { x: number; y: number }[] = [];

  for (const ref of referenceBoxes) {
    const rightX = ref.right + gap + halfW;
    const leftX = ref.left - gap - halfW;
    const topY = ref.top - gap - halfH;
    const bottomY = ref.bottom + gap + halfH;
    rawCandidates.push(
      { x: rightX, y: base.y },
      { x: base.x, y: topY },
      { x: base.x, y: bottomY },
      { x: leftX, y: base.y },
      { x: rightX, y: topY },
      { x: rightX, y: bottomY },
      { x: leftX, y: topY },
      { x: leftX, y: bottomY },
    );
  }

  let bestClean: { x: number; y: number; box: CssBox; dist: number } | null = null;
  let bestLinkFree: { x: number; y: number; box: CssBox; dist: number } | null = null;

  for (const raw of rawCandidates) {
    const clamped = clampCenterToPage(raw.x, raw.y, width, height, pageWidth, pageHeight);
    const box = boxFromCenter(clamped.x, clamped.y, width, height);
    if (overlapsAnyLink(box)) continue;
    const dist = Math.hypot(clamped.x - base.x, clamped.y - base.y);
    if (!bestLinkFree || dist < bestLinkFree.dist) {
      bestLinkFree = { x: clamped.x, y: clamped.y, box, dist };
    }
    if (!overlapsAnyTrigger(box) && (!bestClean || dist < bestClean.dist)) {
      bestClean = { x: clamped.x, y: clamped.y, box, dist };
    }
  }

  const chosen = bestClean ?? bestLinkFree;
  if (chosen) return { x: chosen.x, y: chosen.y, box: chosen.box };
  return { x: base.x, y: base.y, box: baseBox };
}

/**
 * Computes clickable trigger entries for a page's commented embedded annotations:
 * - Clusters annotations whose rendered CSS-pixel hit areas overlap into a single compact
 *   marker entry placed inside their overlap (never expanding to a union bounding box over
 *   unoccupied text or independent annotations).
 * - Shifts triggers that intersect internal PDF links outside the link edges so both the
 *   link hotzone and the annotation trigger remain independently clickable (#228).
 */
export function buildEmbeddedAnnotationTriggers(
  annotations: readonly PdfEmbeddedAnnotation[],
  links: readonly PdfInternalLink[],
  pageIndex: number,
  rotation: PdfRotation,
  pageWidthPx: number,
  pageHeightPx: number,
): EmbeddedAnnotationTriggerGroup[] {
  const safeWidth = Math.max(pageWidthPx, 1);
  const safeHeight = Math.max(pageHeightPx, 1);
  const linkBoxes: CssBox[] = links.map((link) => {
    const rect = rotateNormalizedRect(link.rect, rotation);
    return {
      left: rect.x * safeWidth,
      top: rect.y * safeHeight,
      right: (rect.x + rect.width) * safeWidth,
      bottom: (rect.y + rect.height) * safeHeight,
    };
  });

  const items: RawTrigger[] = [];
  for (const annot of annotations) {
    if (!annot.contents) continue;
    const isOverlay = annot.subtype === 'Text' || annot.subtype === 'FreeText';
    if (isOverlay) {
      const bounds = rotatedRectBounds(annot.rects, rotation);
      if (!bounds) continue;
      const rect: NormalizedRect = {
        x: bounds.minX,
        y: bounds.minY,
        width: Math.max(0.0001, bounds.maxRight - bounds.minX),
        height: Math.max(0.0001, bounds.maxBottom - bounds.minY),
      };
      const leftPx = rect.x * safeWidth;
      const topPx = rect.y * safeHeight;
      const widthPx = Math.max(rect.width * safeWidth, EMBEDDED_OVERLAY_MIN_SIZE_PX);
      const heightPx = Math.max(rect.height * safeHeight, EMBEDDED_OVERLAY_MIN_SIZE_PX);
      items.push({
        annotation: annot,
        kind: 'overlay',
        rect,
        box: {
          left: leftPx,
          top: topPx,
          right: leftPx + widthPx,
          bottom: topPx + heightPx,
        },
      });
    } else {
      const point = noteMarkerPoint(annot.rects, rotation);
      if (!point) continue;
      const x = clampMarkerCoord(point.x);
      const y = clampMarkerCoord(point.y);
      const cx = x * safeWidth;
      const cy = y * safeHeight;
      const half = EMBEDDED_MARKER_HEIGHT_PX / 2;
      items.push({
        annotation: annot,
        kind: 'marker',
        marker: { x, y },
        box: {
          left: cx - half,
          top: cy - half,
          right: cx + half,
          bottom: cy + half,
        },
      });
    }
  }

  // Group transitively overlapping hit boxes via connected components, keeping original order.
  const visited = new Array<boolean>(items.length).fill(false);
  const groups: EmbeddedAnnotationTriggerGroup[] = [];
  const placedTriggerBoxes: CssBox[] = [];

  for (let start = 0; start < items.length; start += 1) {
    if (visited[start]) continue;
    const queue = [start];
    visited[start] = true;
    const componentIndices: number[] = [];

    while (queue.length > 0) {
      const current = queue.shift()!;
      componentIndices.push(current);
      const currentBox = items[current]!.box;
      for (let candidate = 0; candidate < items.length; candidate += 1) {
        if (visited[candidate]) continue;
        if (boxesOverlap(currentBox, items[candidate]!.box)) {
          visited[candidate] = true;
          queue.push(candidate);
        }
      }
    }

    componentIndices.sort((a, b) => a - b);
    const members = componentIndices.map((idx) => items[idx]!);
    const memberAnnotations = members.map((member) => member.annotation);
    const key = `${pageIndex}:${memberAnnotations.map((annot) => annot.id).join('|')}`;
    const single = members.length === 1 ? members[0]! : null;

    if (
      single &&
      single.kind === 'overlay' &&
      single.rect &&
      !linkBoxes.some((link) => boxesOverlap(single.box, link))
    ) {
      placedTriggerBoxes.push(single.box);
      groups.push({
        key,
        kind: 'overlay',
        annotations: memberAnnotations,
        rect: single.rect,
        tooltip: formatGroupTooltip(memberAnnotations),
        ariaLabel: formatGroupAriaLabel(memberAnnotations),
      });
      continue;
    }

    // Multi-annotation groups (including overlapping FreeText rects) and link-colliding
    // overlays render as compact badges so unoccupied corners and internal links stay unobstructed.
    const badgeWidthPx = embeddedMarkerWidthPx(memberAnnotations.length);
    const anchor =
      single && single.kind === 'marker' && single.marker
        ? { x: single.marker.x * safeWidth, y: single.marker.y * safeHeight }
        : single && single.kind === 'overlay'
          ? { x: single.box.right, y: single.box.top }
          : pickGroupAnchorPx(members);
    const placed = placeMarkerAvoidingLinks(
      anchor.x,
      anchor.y,
      badgeWidthPx,
      EMBEDDED_MARKER_HEIGHT_PX,
      linkBoxes,
      placedTriggerBoxes,
      safeWidth,
      safeHeight,
    );
    placedTriggerBoxes.push(placed.box);
    groups.push({
      key,
      kind: 'marker',
      annotations: memberAnnotations,
      marker: {
        x: placed.x / safeWidth,
        y: placed.y / safeHeight,
      },
      badgeWidthPx,
      tooltip: formatGroupTooltip(memberAnnotations),
      ariaLabel: formatGroupAriaLabel(memberAnnotations),
    });
  }

  return groups;
}
