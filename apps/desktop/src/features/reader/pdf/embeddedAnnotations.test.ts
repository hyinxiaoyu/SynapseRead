import { describe, expect, it } from 'vitest';

import { buildEmbeddedAnnotationTriggers } from './embeddedAnnotations';
import type { PdfEmbeddedAnnotation } from './pdfEngine';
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

    const groups = buildEmbeddedAnnotationTriggers(annotations, 0, 0, 612, 792);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.kind).toBe('marker');
    expect(groups[0]?.annotations.map((a) => a.id)).toEqual(['hl-1', 'so-1']);
    expect(groups[0]?.ariaLabel).toContain('2 embedded notes');
    expect(groups[0]?.tooltip).toContain('Reviewer: Highlight comment');
    expect(groups[0]?.tooltip).toContain('Copyeditor: StrikeOut comment');
  });

  it('keeps non-overlapping triggers separate and merges overlay+marker overlaps into an overlay group', () => {
    const annotations: PdfEmbeddedAnnotation[] = [
      {
        id: 'hl-top',
        subtype: 'Highlight',
        rects: [{ x: 0.1, y: 0.1, width: 0.3, height: 0.03 }],
        contents: 'Top note',
        color: '#fde047',
      },
      {
        id: 'hl-bottom',
        subtype: 'Highlight',
        rects: [{ x: 0.1, y: 0.5, width: 0.3, height: 0.03 }],
        contents: 'Bottom note',
        color: '#fde047',
      },
      {
        id: 'text-near-bottom',
        subtype: 'Text',
        // Overlaps hl-bottom's top-right marker at (0.4, 0.5).
        rects: [{ x: 0.39, y: 0.49, width: 0.04, height: 0.04 }],
        contents: 'Sticky next to bottom',
        color: '#fde047',
      },
    ];

    const groups = buildEmbeddedAnnotationTriggers(annotations, 0, 0, 612, 792);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.annotations.map((a) => a.id)).toEqual(['hl-top']);
    expect(groups[0]?.kind).toBe('marker');
    expect(groups[1]?.annotations.map((a) => a.id)).toEqual(['hl-bottom', 'text-near-bottom']);
    expect(groups[1]?.kind).toBe('overlay');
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
