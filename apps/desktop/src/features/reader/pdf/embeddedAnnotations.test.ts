import { describe, expect, it } from 'vitest';

import {
  buildEmbeddedAnnotationTriggers,
  EMBEDDED_LINK_CLEARANCE_PX,
  EMBEDDED_MARKER_HEIGHT_PX,
  embeddedMarkerWidthPx,
} from './embeddedAnnotations';
import type { PdfEmbeddedAnnotation, PdfInternalLink } from './pdfEngine';
import { effectivePdfRotation, normalizePdfRotation } from './pdfGeometry';

describe('embeddedAnnotations', () => {
  it('merges overlapping Highlight and StrikeOut triggers with identical rects into one entry', () => {
    const sharedRect = { x: 0.15, y: 0.3, width: 0.4, height: 0.03 };
    const annotations: PdfEmbeddedAnnotation[] = [
      {
        id: 'hl-1',
        subtype: 'Highlight',
        rects: [sharedRect],
        author: 'Reviewer',
        contents: 'Highlight comment',
        color: '#fde047',
      },
      {
        id: 'so-1',
        subtype: 'StrikeOut',
        rects: [sharedRect],
        author: 'Copyeditor',
        contents: 'StrikeOut comment',
        color: '#e11d48',
      },
    ];

    const groups = buildEmbeddedAnnotationTriggers(annotations, [], 0, 0, 612, 792);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.kind).toBe('marker');
    expect(groups[0]?.badgeWidthPx).toBe(embeddedMarkerWidthPx(2));
    expect(groups[0]?.annotations.map((a) => a.id)).toEqual(['hl-1', 'so-1']);
    expect(groups[0]?.ariaLabel).toContain('2 embedded notes');
    expect(groups[0]?.tooltip).toContain('Reviewer: Highlight comment');
    expect(groups[0]?.tooltip).toContain('Copyeditor: StrikeOut comment');
  });

  it('keeps crossing FreeText groups compact inside their intersection so empty corners stay open', () => {
    // Two L-shaped crossing FreeText rects: horizontal top bar + vertical left bar.
    // Their intersection is x in [0.1, 0.2], y in [0.1, 0.16]; the empty bottom-right
    // corner [0.3..0.6, 0.28..0.34] holds an independent Highlight.
    const annotations: PdfEmbeddedAnnotation[] = [
      {
        id: 'ft-horizontal',
        subtype: 'FreeText',
        rects: [{ x: 0.1, y: 0.1, width: 0.5, height: 0.06 }],
        author: 'Author A',
        contents: 'Horizontal FreeText note',
        color: '#fde047',
      },
      {
        id: 'ft-vertical',
        subtype: 'FreeText',
        rects: [{ x: 0.1, y: 0.1, width: 0.1, height: 0.3 }],
        author: 'Author B',
        contents: 'Vertical FreeText note',
        color: '#fde047',
      },
      {
        id: 'corner-hl',
        subtype: 'Highlight',
        rects: [{ x: 0.3, y: 0.28, width: 0.25, height: 0.03 }],
        author: 'Reviewer',
        contents: 'Independent corner highlight',
        color: '#fde047',
      },
    ];

    const groups = buildEmbeddedAnnotationTriggers(annotations, [], 0, 0, 612, 792);
    expect(groups).toHaveLength(2);
    const merged = groups[0]!;
    const corner = groups[1]!;
    expect(merged.kind).toBe('marker');
    expect(merged.annotations.map((a) => a.id)).toEqual(['ft-horizontal', 'ft-vertical']);
    // Compact badge sits inside the actual intersection [0.1..0.2, 0.1..0.16], never covering the corner.
    expect(merged.marker?.x).toBeGreaterThanOrEqual(0.1);
    expect(merged.marker?.x).toBeLessThanOrEqual(0.2);
    expect(merged.marker?.y).toBeGreaterThanOrEqual(0.1);
    expect(merged.marker?.y).toBeLessThanOrEqual(0.16);
    expect(corner.kind).toBe('marker');
    expect(corner.annotations.map((a) => a.id)).toEqual(['corner-hl']);
  });

  it('shifts annotation badges outside overlapping internal links using actual badge width', () => {
    const pageW = 612;
    const pageH = 792;
    const sharedRect = { x: 0.12, y: 0.12, width: 0.48, height: 0.04 };
    const annotations: PdfEmbeddedAnnotation[] = [
      {
        id: 'hl-link',
        subtype: 'Highlight',
        rects: [sharedRect],
        author: 'Reviewer',
        contents: 'Highlight on linked text',
        color: '#fde047',
      },
      {
        id: 'so-link',
        subtype: 'StrikeOut',
        rects: [sharedRect],
        author: 'Copyeditor',
        contents: 'StrikeOut on linked text',
        color: '#e11d48',
      },
    ];
    const links: PdfInternalLink[] = [
      {
        id: 'link-same',
        rect: sharedRect,
        targetPageIndex: 1,
      },
    ];

    const groups = buildEmbeddedAnnotationTriggers(annotations, links, 0, 0, pageW, pageH);
    expect(groups).toHaveLength(1);
    const group = groups[0]!;
    expect(group.kind).toBe('marker');
    const badgeW = group.badgeWidthPx ?? EMBEDDED_MARKER_HEIGHT_PX;
    const badgeLeft = group.marker!.x * pageW - badgeW / 2;
    const badgeRight = group.marker!.x * pageW + badgeW / 2;
    const badgeTop = group.marker!.y * pageH - EMBEDDED_MARKER_HEIGHT_PX / 2;
    const badgeBottom = group.marker!.y * pageH + EMBEDDED_MARKER_HEIGHT_PX / 2;
    const linkLeft = sharedRect.x * pageW;
    const linkRight = (sharedRect.x + sharedRect.width) * pageW;
    const linkTop = sharedRect.y * pageH;
    const linkBottom = (sharedRect.y + sharedRect.height) * pageH;

    // Must not overlap the link box at all, and leave at least EMBEDDED_LINK_CLEARANCE_PX clearance.
    const separated =
      badgeLeft >= linkRight + EMBEDDED_LINK_CLEARANCE_PX - 0.5 ||
      badgeRight <= linkLeft - EMBEDDED_LINK_CLEARANCE_PX + 0.5 ||
      badgeTop >= linkBottom + EMBEDDED_LINK_CLEARANCE_PX - 0.5 ||
      badgeBottom <= linkTop - EMBEDDED_LINK_CLEARANCE_PX + 0.5;
    expect(separated).toBe(true);

    // When a link reaches the right page edge, the badge moves vertically outside the link instead of clipping.
    const edgeRect = { x: 0.6, y: 0.3, width: 0.4, height: 0.04 };
    const edgeGroups = buildEmbeddedAnnotationTriggers(
      [{ ...annotations[0]!, id: 'hl-edge', rects: [edgeRect] }],
      [{ id: 'link-edge', rect: edgeRect, targetPageIndex: 1 }],
      0,
      0,
      pageW,
      pageH,
    );
    const edgeMarker = edgeGroups[0]!.marker!;
    const edgeTop = edgeMarker.y * pageH - EMBEDDED_MARKER_HEIGHT_PX / 2;
    const edgeBottom = edgeMarker.y * pageH + EMBEDDED_MARKER_HEIGHT_PX / 2;
    expect(
      edgeBottom <= edgeRect.y * pageH - EMBEDDED_LINK_CLEARANCE_PX + 0.5 ||
        edgeTop >= (edgeRect.y + edgeRect.height) * pageH + EMBEDDED_LINK_CLEARANCE_PX - 0.5,
    ).toBe(true);
  });

  it('normalizes intrinsic PDF /Rotate angles and combines them with reader rotation', () => {
    expect(normalizePdfRotation(0)).toBe(0);
    expect(normalizePdfRotation(90)).toBe(90);
    expect(normalizePdfRotation(-90)).toBe(270);
    expect(normalizePdfRotation(450)).toBe(90);

    expect(effectivePdfRotation(90, 0)).toBe(90);
    expect(effectivePdfRotation(90, 90)).toBe(180);
    expect(effectivePdfRotation(270, 0)).toBe(270);
    expect(effectivePdfRotation(270, 90)).toBe(0);
    expect(effectivePdfRotation(undefined, 180)).toBe(180);
  });
});
