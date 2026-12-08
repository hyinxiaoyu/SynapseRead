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
/** Subpixel safety buffer so browser rounding never lets an adjacent link capture the badge edge. */
const SUBPIXEL_EPS_PX = 0.5;
/** Upper bound on grid coordinates inspected per axis on dense pages to stay O(1) bounded. */
const MAX_GRID_COORDS_PER_AXIS = 48;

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
  /**
   * True only when no link-free placement exists anywhere on the page (e.g. a full-page
   * link covers every pixel), allowing the compact badge to stay clickable above links.
   */
  aboveLinks?: boolean;
  tooltip: string;
  ariaLabel: string;
}

function clampMarkerCoord(value: number): number {
  return Math.min(0.985, Math.max(0.015, value));
}

function boxesOverlap(a: CssBox, b: CssBox, margin = 0): boolean {
  return (
    a.left < b.right + margin &&
    a.right + margin > b.left &&
    a.top < b.bottom + margin &&
    a.bottom + margin > b.top
  );
}

function boxFromCenter(cx: number, cy: number, width: number, height: number): CssBox {
  return {
    left: cx - width / 2,
    top: cy - height / 2,
    right: cx + width / 2,
    bottom: cy + height / 2,
  };
}

function clampCenterToRegion(cx: number, cy: number, region: CssBox): { x: number; y: number } {
  return {
    x: Math.min(region.right, Math.max(region.left, cx)),
    y: Math.min(region.bottom, Math.max(region.top, cy)),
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
 * Expands each obstacle box into the Minkowski forbidden region for a badge center of
 * size `(width, height)` with `clearance` px margin. Any center `(x, y)` outside every
 * forbidden region is guaranteed to produce a badge box with zero link overlap.
 */
function expandToForbiddenCenters(
  boxes: readonly CssBox[],
  width: number,
  height: number,
  clearance: number,
): CssBox[] {
  const padX = width / 2 + clearance;
  const padY = height / 2 + clearance;
  return boxes.map((box) => ({
    left: box.left - padX,
    top: box.top - padY,
    right: box.right + padX,
    bottom: box.bottom + padY,
  }));
}

/**
 * Computes connected-component unions of overlapping forbidden regions so adjacent
 * link grids (e.g. a 3×3 block of touching link cells) produce outer boundary edges
 * in O(L) candidates without getting trapped in neighboring cells.
 */
function connectedComponentUnions(regions: readonly CssBox[]): CssBox[] {
  const visited = new Array<boolean>(regions.length).fill(false);
  const unions: CssBox[] = [];
  for (let start = 0; start < regions.length; start += 1) {
    if (visited[start]) continue;
    visited[start] = true;
    const queue = [start];
    const component: CssBox[] = [];
    while (queue.length > 0) {
      const idx = queue.shift()!;
      const cur = regions[idx]!;
      component.push(cur);
      for (let next = 0; next < regions.length; next += 1) {
        if (visited[next]) continue;
        // Touching or overlapping forbidden regions leave no room for a badge between them.
        if (
          cur.left <= regions[next]!.right &&
          cur.right >= regions[next]!.left &&
          cur.top <= regions[next]!.bottom &&
          cur.bottom >= regions[next]!.top
        ) {
          visited[next] = true;
          queue.push(next);
        }
      }
    }
    unions.push(unionBoxes(component));
  }
  return unions;
}

function dedupeNearest(
  values: readonly number[],
  anchor: number,
  min: number,
  max: number,
): number[] {
  const clamped = values.map((v) => Math.min(max, Math.max(min, v)));
  clamped.sort((a, b) => a - b);
  const unique: number[] = [];
  for (const v of clamped) {
    const prev = unique.at(-1);
    if (prev === undefined || Math.abs(v - prev) > 0.25) {
      unique.push(v);
    }
  }
  if (unique.length <= MAX_GRID_COORDS_PER_AXIS) return unique;
  return unique
    .sort((a, b) => Math.abs(a - anchor) - Math.abs(b - anchor))
    .slice(0, MAX_GRID_COORDS_PER_AXIS);
}

/**
 * Searches `centerRegion` for the closest feasible center `(x, y)` to `(anchorX, anchorY)`
 * whose full `width × height` badge box does not overlap any `linkBoxes` (with subpixel
 * safety), preferring positions that also avoid `placedTriggerBoxes`.
 *
 * Returns `null` if no link-free position exists inside `centerRegion`.
 */
function findLinkFreeCenterInRegion(
  anchorX: number,
  anchorY: number,
  width: number,
  height: number,
  clearance: number,
  centerRegion: CssBox,
  linkBoxes: readonly CssBox[],
  placedTriggerBoxes: readonly CssBox[],
): { x: number; y: number; box: CssBox } | null {
  if (centerRegion.left > centerRegion.right || centerRegion.top > centerRegion.bottom) {
    return null;
  }
  const base = clampCenterToRegion(anchorX, anchorY, centerRegion);
  const overlapsAnyLink = (box: CssBox) =>
    linkBoxes.some((link) => boxesOverlap(box, link, SUBPIXEL_EPS_PX));
  const overlapsAnyTrigger = (box: CssBox) =>
    placedTriggerBoxes.some((other) => boxesOverlap(box, other, SUBPIXEL_EPS_PX));

  const baseBox = boxFromCenter(base.x, base.y, width, height);
  if (!overlapsAnyLink(baseBox) && !overlapsAnyTrigger(baseBox)) {
    return { x: base.x, y: base.y, box: baseBox };
  }

  const forbiddenLinks = expandToForbiddenCenters(linkBoxes, width, height, clearance);
  const forbiddenTriggers = expandToForbiddenCenters(placedTriggerBoxes, width, height, clearance);
  const allForbidden = [...forbiddenLinks, ...forbiddenTriggers];
  const componentUnions = connectedComponentUnions(forbiddenLinks);
  const allUnions = connectedComponentUnions(allForbidden);

  interface PlacementCandidate {
    x: number;
    y: number;
    box: CssBox;
    dist: number;
  }
  const best: { clean: PlacementCandidate | null; linkFree: PlacementCandidate | null } = {
    clean: null,
    linkFree: null,
  };

  const consider = (rawX: number, rawY: number) => {
    const pt = clampCenterToRegion(rawX, rawY, centerRegion);
    const box = boxFromCenter(pt.x, pt.y, width, height);
    if (overlapsAnyLink(box)) return;
    const dist = Math.hypot(pt.x - base.x, pt.y - base.y);
    if (!best.linkFree || dist < best.linkFree.dist) {
      best.linkFree = { x: pt.x, y: pt.y, box, dist };
    }
    if (!overlapsAnyTrigger(box) && (!best.clean || dist < best.clean.dist)) {
      best.clean = { x: pt.x, y: pt.y, box, dist };
    }
  };

  // Phase 1 (O(L)): check base, region corners/midpoints, and orthogonal projections & corners
  // of every forbidden box and connected-component cluster union (jumps cleanly past 3×3 link grids).
  consider(base.x, base.y);
  const regionMidX = (centerRegion.left + centerRegion.right) / 2;
  const regionMidY = (centerRegion.top + centerRegion.bottom) / 2;
  consider(regionMidX, regionMidY);
  consider(centerRegion.left, centerRegion.top);
  consider(centerRegion.right, centerRegion.top);
  consider(centerRegion.left, centerRegion.bottom);
  consider(centerRegion.right, centerRegion.bottom);

  for (const rect of [...componentUnions, ...allUnions, ...allForbidden]) {
    consider(rect.right, base.y);
    consider(rect.left, base.y);
    consider(base.x, rect.top);
    consider(base.x, rect.bottom);
    consider(rect.right, rect.top);
    consider(rect.right, rect.bottom);
    consider(rect.left, rect.top);
    consider(rect.left, rect.bottom);
  }

  // Phase 2 (exact arrangement vertices): handles concave/L-shaped/corridor link layouts where
  // the nearest free pocket lies at the intersection of edges from two distinct forbidden regions.
  if (!best.clean) {
    const xs = dedupeNearest(
      [
        base.x,
        centerRegion.left,
        centerRegion.right,
        regionMidX,
        ...allForbidden.flatMap((rect) => [rect.left, rect.right]),
      ],
      base.x,
      centerRegion.left,
      centerRegion.right,
    );
    const ys = dedupeNearest(
      [
        base.y,
        centerRegion.top,
        centerRegion.bottom,
        regionMidY,
        ...allForbidden.flatMap((rect) => [rect.top, rect.bottom]),
      ],
      base.y,
      centerRegion.top,
      centerRegion.bottom,
    );
    for (const x of xs) {
      for (const y of ys) {
        consider(x, y);
      }
    }
  }

  const chosen = best.clean ?? best.linkFree;
  return chosen ? { x: chosen.x, y: chosen.y, box: chosen.box } : null;
}

/**
 * Places a compact badge outside all internal link hotzones:
 * 1. If `preferredRegion` is supplied (e.g. the interior of a partially-covered `FreeText`),
 *    first searches inside that region so the entry stays on the annotation's own uncovered area.
 * 2. Otherwise searches the whole page across connected link clusters (handling 3×3 adjacent grids).
 * 3. Only if literally no link-free spot exists anywhere on the page, returns `aboveLinks: true`
 *    so the compact badge remains clickable above links instead of being buried beneath them.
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
  preferredOverlayBox?: CssBox,
): { x: number; y: number; box: CssBox; aboveLinks: boolean } {
  const halfW = width / 2;
  const halfH = height / 2;
  const minPageX = Math.min(pageWidth / 2, halfW + 1);
  const maxPageX = Math.max(minPageX, pageWidth - halfW - 1);
  const minPageY = Math.min(pageHeight / 2, halfH + 1);
  const maxPageY = Math.max(minPageY, pageHeight - halfH - 1);
  const pageCenterRegion: CssBox = {
    left: minPageX,
    top: minPageY,
    right: maxPageX,
    bottom: maxPageY,
  };

  // For partially covered overlays (e.g. FreeText), prefer placing the trigger inside the
  // annotation's own uncovered area before moving outside it.
  if (preferredOverlayBox) {
    const interiorRegion: CssBox = {
      left: Math.max(pageCenterRegion.left, preferredOverlayBox.left + halfW),
      top: Math.max(pageCenterRegion.top, preferredOverlayBox.top + halfH),
      right: Math.min(pageCenterRegion.right, preferredOverlayBox.right - halfW),
      bottom: Math.min(pageCenterRegion.bottom, preferredOverlayBox.bottom - halfH),
    };
    const interiorCenterX = (preferredOverlayBox.left + preferredOverlayBox.right) / 2;
    const interiorCenterY = (preferredOverlayBox.top + preferredOverlayBox.bottom) / 2;
    for (const clearance of [EMBEDDED_LINK_CLEARANCE_PX, 1]) {
      const inOverlay = findLinkFreeCenterInRegion(
        interiorCenterX,
        interiorCenterY,
        width,
        height,
        clearance,
        interiorRegion,
        linkBoxes,
        placedTriggerBoxes,
      );
      if (inOverlay) {
        return { ...inOverlay, aboveLinks: false };
      }
    }
  }

  for (const clearance of [EMBEDDED_LINK_CLEARANCE_PX, 1]) {
    const onPage = findLinkFreeCenterInRegion(
      anchorX,
      anchorY,
      width,
      height,
      clearance,
      pageCenterRegion,
      linkBoxes,
      placedTriggerBoxes,
    );
    if (onPage) {
      return { ...onPage, aboveLinks: false };
    }
  }

  // Entire page is covered by links: keep the compact badge reachable above links.
  const fallback = clampCenterToRegion(anchorX, anchorY, pageCenterRegion);
  return {
    x: fallback.x,
    y: fallback.y,
    box: boxFromCenter(fallback.x, fallback.y, width, height),
    aboveLinks: linkBoxes.some((link) =>
      boxesOverlap(boxFromCenter(fallback.x, fallback.y, width, height), link, SUBPIXEL_EPS_PX),
    ),
  };
}

/**
 * Computes clickable trigger entries for a page's commented embedded annotations:
 * - Clusters annotations whose rendered CSS-pixel hit areas overlap into a single compact
 *   marker entry placed inside their overlap (never expanding to a union bounding box over
 *   unoccupied text or independent annotations).
 * - Keeps partially-covered `FreeText`/`Text` triggers inside their own uncovered area when
 *   possible, otherwise shifts triggers cleanly outside colliding link clusters (including
 *   adjacent multi-link grids) so links and annotations remain independently clickable (#228).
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
      !linkBoxes.some((link) => boxesOverlap(single.box, link, SUBPIXEL_EPS_PX))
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
          ? {
              x: (single.box.left + single.box.right) / 2,
              y: (single.box.top + single.box.bottom) / 2,
            }
          : pickGroupAnchorPx(members);
    const preferredOverlayBox = single && single.kind === 'overlay' ? single.box : undefined;
    const placed = placeMarkerAvoidingLinks(
      anchor.x,
      anchor.y,
      badgeWidthPx,
      EMBEDDED_MARKER_HEIGHT_PX,
      linkBoxes,
      placedTriggerBoxes,
      safeWidth,
      safeHeight,
      preferredOverlayBox,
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
      ...(placed.aboveLinks ? { aboveLinks: true } : {}),
      tooltip: formatGroupTooltip(memberAnnotations),
      ariaLabel: formatGroupAriaLabel(memberAnnotations),
    });
  }

  return groups;
}
