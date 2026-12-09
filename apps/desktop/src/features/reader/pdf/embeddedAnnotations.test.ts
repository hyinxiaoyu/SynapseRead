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

  it('escapes a 3x3 grid of adjacent links, keeps partially-covered FreeText inside its uncovered area, and elevates only when the whole page is covered', () => {
    const pageW = 612;
    const pageH = 792;
    // 3x3 adjacent link cells covering x in [0.2, 0.5], y in [0.2, 0.35].
    const gridLinks: PdfInternalLink[] = [];
    for (let row = 0; row < 3; row += 1) {
      for (let col = 0; col < 3; col += 1) {
        gridLinks.push({
          id: `grid-${row}-${col}`,
          rect: {
            x: 0.2 + col * 0.1,
            y: 0.2 + row * 0.05,
            width: 0.1,
            height: 0.05,
          },
          targetPageIndex: 1,
        });
      }
    }

    // Center-cell Highlight: initial marker sits inside the middle cell surrounded by 8 neighbors.
    const centerAnnot: PdfEmbeddedAnnotation = {
      id: 'hl-center',
      subtype: 'Highlight',
      rects: [{ x: 0.31, y: 0.26, width: 0.08, height: 0.03 }],
      author: 'Reviewer',
      contents: 'Surrounded by 3x3 links',
      color: '#fde047',
    };
    const [escaped] = buildEmbeddedAnnotationTriggers([centerAnnot], gridLinks, 0, 0, pageW, pageH);
    expect(escaped?.kind).toBe('marker');
    const escW = escaped!.badgeWidthPx ?? EMBEDDED_MARKER_HEIGHT_PX;
    const escLeft = escaped!.marker!.x * pageW - escW / 2;
    const escRight = escaped!.marker!.x * pageW + escW / 2;
    const escTop = escaped!.marker!.y * pageH - EMBEDDED_MARKER_HEIGHT_PX / 2;
    const escBottom = escaped!.marker!.y * pageH + EMBEDDED_MARKER_HEIGHT_PX / 2;
    for (const link of gridLinks) {
      const lLeft = link.rect.x * pageW;
      const lRight = (link.rect.x + link.rect.width) * pageW;
      const lTop = link.rect.y * pageH;
      const lBottom = (link.rect.y + link.rect.height) * pageH;
      const overlaps =
        escLeft < lRight + 0.5 &&
        escRight + 0.5 > lLeft &&
        escTop < lBottom + 0.5 &&
        escBottom + 0.5 > lTop;
      expect(overlaps).toBe(false);
    }

    // Partially covered FreeText: left half overlaps the 3x3 link grid, right half [0.5..0.72] is open.
    const partialFreeText: PdfEmbeddedAnnotation = {
      id: 'ft-partial',
      subtype: 'FreeText',
      rects: [{ x: 0.35, y: 0.24, width: 0.37, height: 0.08 }],
      author: 'Editor',
      contents: 'Partially covered FreeText note',
      color: '#fde047',
    };
    const [ftTrigger] = buildEmbeddedAnnotationTriggers(
      [partialFreeText],
      gridLinks,
      0,
      0,
      pageW,
      pageH,
    );
    expect(ftTrigger?.kind).toBe('marker');
    // Placed strictly inside the FreeText's uncovered right portion [0.5..0.72, 0.24..0.32].
    const ftX = ftTrigger!.marker!.x * pageW;
    const ftY = ftTrigger!.marker!.y * pageH;
    expect(ftX - EMBEDDED_MARKER_HEIGHT_PX / 2).toBeGreaterThanOrEqual(0.5 * pageW);
    expect(ftX + EMBEDDED_MARKER_HEIGHT_PX / 2).toBeLessThanOrEqual(0.72 * pageW);
    expect(ftY - EMBEDDED_MARKER_HEIGHT_PX / 2).toBeGreaterThanOrEqual(0.24 * pageH);
    expect(ftY + EMBEDDED_MARKER_HEIGHT_PX / 2).toBeLessThanOrEqual(0.32 * pageH);

    // Extreme fallback: a full-page link leaves no link-free pixel anywhere -> routes to off-page dock.
    const [fullPageFallback] = buildEmbeddedAnnotationTriggers(
      [centerAnnot],
      [
        { id: 'full-page-link', rect: { x: 0, y: 0, width: 1, height: 1 }, targetPageIndex: 1 },
        {
          id: 'nested-small-link',
          rect: { x: 0.3, y: 0.25, width: 0.1, height: 0.04 },
          targetPageIndex: 2,
        },
      ],
      0,
      0,
      pageW,
      pageH,
    );
    expect(fullPageFallback?.kind).toBe('dock');
  });

  it('reserves fixed FreeText overlays before placing movable badges regardless of /Annots order', () => {
    const pageW = 612;
    const pageH = 792;
    // Link spans x in [72..300], Highlight shares that rect (initial marker at x=300 -> shifts right),
    // and fixed FreeText sits right next to it at x in [312..460].
    const link: PdfInternalLink = {
      id: 'link-left',
      rect: { x: 72 / pageW, y: 80 / pageH, width: 228 / pageW, height: 32 / pageH },
      targetPageIndex: 1,
    };
    const highlight: PdfEmbeddedAnnotation = {
      id: 'hl-on-link',
      subtype: 'Highlight',
      rects: [link.rect],
      author: 'Reviewer',
      contents: 'Highlight next to FreeText',
      color: '#fde047',
    };
    const freeText: PdfEmbeddedAnnotation = {
      id: 'ft-adjacent',
      subtype: 'FreeText',
      rects: [{ x: 312 / pageW, y: 68 / pageH, width: 148 / pageW, height: 56 / pageH }],
      author: 'Editor',
      contents: 'Adjacent FreeText note',
      color: '#fde047',
    };

    for (const ordered of [
      [highlight, freeText],
      [freeText, highlight],
    ] as const) {
      const triggers = buildEmbeddedAnnotationTriggers(ordered, [link], 0, 0, pageW, pageH);
      expect(triggers).toHaveLength(2);
      const ftGroup = triggers.find((t) => t.annotations[0]?.id === 'ft-adjacent')!;
      const hlGroup = triggers.find((t) => t.annotations[0]?.id === 'hl-on-link')!;
      expect(ftGroup.kind).toBe('overlay');
      expect(hlGroup.kind).toBe('marker');
      const hlW = hlGroup.badgeWidthPx ?? EMBEDDED_MARKER_HEIGHT_PX;
      const hlBox = {
        left: hlGroup.marker!.x * pageW - hlW / 2,
        right: hlGroup.marker!.x * pageW + hlW / 2,
        top: hlGroup.marker!.y * pageH - EMBEDDED_MARKER_HEIGHT_PX / 2,
        bottom: hlGroup.marker!.y * pageH + EMBEDDED_MARKER_HEIGHT_PX / 2,
      };
      const ftBox = {
        left: ftGroup.rect!.x * pageW,
        right: (ftGroup.rect!.x + ftGroup.rect!.width) * pageW,
        top: ftGroup.rect!.y * pageH,
        bottom: (ftGroup.rect!.y + ftGroup.rect!.height) * pageH,
      };
      const linkBox = {
        left: link.rect.x * pageW,
        right: (link.rect.x + link.rect.width) * pageW,
        top: link.rect.y * pageH,
        bottom: (link.rect.y + link.rect.height) * pageH,
      };
      const overlaps = (a: typeof hlBox, b: typeof hlBox) =>
        a.left < b.right + 0.5 &&
        a.right + 0.5 > b.left &&
        a.top < b.bottom + 0.5 &&
        a.bottom + 0.5 > b.top;
      expect(overlaps(hlBox, linkBox)).toBe(false);
      expect(overlaps(hlBox, ftBox)).toBe(false);
    }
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
