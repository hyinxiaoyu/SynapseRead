import type { NormalizedRect } from '@/types/domain';

import type { PdfEmbeddedAnnotation } from './pdfEngine';
import { noteMarkerPoint, type PdfRotation, rotatedRectBounds } from './pdfGeometry';

/** CSS pixel diameter of the compact note indicator badge (`size-4`). */
export const EMBEDDED_MARKER_SIZE_PX = 16;
/** Minimum CSS pixel hit-box dimension for overlay (`Text` / `FreeText`) triggers (`min-w-4 min-h-4`). */
export const EMBEDDED_OVERLAY_MIN_SIZE_PX = 16;

interface CssBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface EmbeddedAnnotationTriggerGroup {
  /** Stable key combining page index and member annotation ids. */
  key: string;
  /** Whether the trigger renders as a compact corner badge or covers an overlay rect. */
  kind: 'marker' | 'overlay';
  annotations: readonly PdfEmbeddedAnnotation[];
  /** Normalized `[0, 1]` placement on the rotated page. */
  marker?: { x: number; y: number };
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
 * Computes clickable trigger entries for a page's commented embedded annotations and
 * merges triggers whose rendered CSS-pixel hit areas overlap into a single entry so
 * every overlapping annotation remains reachable by pointer and keyboard (#228).
 */
export function buildEmbeddedAnnotationTriggers(
  annotations: readonly PdfEmbeddedAnnotation[],
  pageIndex: number,
  rotation: PdfRotation,
  pageWidthPx: number,
  pageHeightPx: number,
): EmbeddedAnnotationTriggerGroup[] {
  const safeWidth = Math.max(pageWidthPx, 1);
  const safeHeight = Math.max(pageHeightPx, 1);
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
      const half = EMBEDDED_MARKER_SIZE_PX / 2;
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
    const overlays = members.filter((member) => member.kind === 'overlay' && member.rect);

    if (overlays.length > 0) {
      let minX = Infinity;
      let minY = Infinity;
      let maxRight = -Infinity;
      let maxBottom = -Infinity;
      for (const overlay of overlays) {
        const r = overlay.rect!;
        minX = Math.min(minX, r.x);
        minY = Math.min(minY, r.y);
        maxRight = Math.max(maxRight, r.x + r.width);
        maxBottom = Math.max(maxBottom, r.y + r.height);
      }
      groups.push({
        key,
        kind: 'overlay',
        annotations: memberAnnotations,
        rect: {
          x: minX,
          y: minY,
          width: Math.max(0.0001, maxRight - minX),
          height: Math.max(0.0001, maxBottom - minY),
        },
        tooltip: formatGroupTooltip(memberAnnotations),
        ariaLabel: formatGroupAriaLabel(memberAnnotations),
      });
    } else {
      const sumX = members.reduce((acc, member) => acc + (member.marker?.x ?? 0), 0);
      const sumY = members.reduce((acc, member) => acc + (member.marker?.y ?? 0), 0);
      groups.push({
        key,
        kind: 'marker',
        annotations: memberAnnotations,
        marker: {
          x: clampMarkerCoord(sumX / members.length),
          y: clampMarkerCoord(sumY / members.length),
        },
        tooltip: formatGroupTooltip(memberAnnotations),
        ariaLabel: formatGroupAriaLabel(memberAnnotations),
      });
    }
  }

  return groups;
}
