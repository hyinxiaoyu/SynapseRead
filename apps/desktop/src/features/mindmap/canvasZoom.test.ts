import { describe, expect, it } from 'vitest';

import {
  canvasWheelZoomFactor,
  clampCanvasZoom,
  panViewportByWheel,
  viewportForPinch,
  zoomViewportAtPoint,
} from '@/features/mindmap/canvasZoom';

describe('canvasZoom (#199)', () => {
  it('clamps zoom into [minZoom, maxZoom] and recovers from non-finite values', () => {
    expect(clampCanvasZoom(0.01, 0.1, 2.5)).toBe(0.1);
    expect(clampCanvasZoom(10, 0.1, 2.5)).toBe(2.5);
    expect(clampCanvasZoom(1.4, 0.1, 2.5)).toBe(1.4);
    expect(clampCanvasZoom(Number.NaN, 0.1, 2.5)).toBe(1);
    expect(clampCanvasZoom(-2, 0.1, 2.5)).toBe(1);
  });

  it('computes wheel zoom factor with capped notch magnitude and deltaMode scaling', () => {
    const zoomInNotch = canvasWheelZoomFactor(-100, 0, 600);
    const zoomOutNotch = canvasWheelZoomFactor(100, 0, 600);
    expect(zoomInNotch).toBeGreaterThan(1.1);
    expect(zoomInNotch).toBeLessThan(1.3);
    expect(zoomOutNotch).toBeCloseTo(1 / zoomInNotch, 6);

    // Line mode scales smaller deltas up before clamping.
    expect(canvasWheelZoomFactor(-1, 1, 600)).toBeGreaterThan(canvasWheelZoomFactor(-1, 0, 600));
    expect(canvasWheelZoomFactor(0, 0, 600)).toBe(1);
  });

  it('zooms around the pointer so the canvas point beneath it stays fixed', () => {
    const start = { x: 100, y: 50, zoom: 1 };
    const pointer = { x: 300, y: 250 };
    const flowBefore = {
      x: (pointer.x - start.x) / start.zoom,
      y: (pointer.y - start.y) / start.zoom,
    };

    const zoomedIn = zoomViewportAtPoint(start, pointer, 2, 0.1, 2.5);
    expect(zoomedIn).toEqual({ x: -100, y: -150, zoom: 2 });
    expect(zoomedIn.x + flowBefore.x * zoomedIn.zoom).toBeCloseTo(pointer.x, 6);
    expect(zoomedIn.y + flowBefore.y * zoomedIn.zoom).toBeCloseTo(pointer.y, 6);

    // Clamps cleanly at maxZoom without drifting off the anchor.
    const clamped = zoomViewportAtPoint(start, pointer, 10, 0.1, 2.5);
    expect(clamped.zoom).toBe(2.5);
    expect(clamped.x + flowBefore.x * clamped.zoom).toBeCloseTo(pointer.x, 6);
    expect(clamped.y + flowBefore.y * clamped.zoom).toBeCloseTo(pointer.y, 6);
  });

  it('tracks both pinch scale and pointer movement during a WebKit gesture', () => {
    const flowAnchor = { x: 200, y: 120 };
    const next = viewportForPinch(1, flowAnchor, { x: 340, y: 260 }, 1.5, 0.1, 2.5);
    expect(next.zoom).toBe(1.5);
    expect(next.x + flowAnchor.x * next.zoom).toBeCloseTo(340, 6);
    expect(next.y + flowAnchor.y * next.zoom).toBeCloseTo(260, 6);

    // Clamps to minZoom while keeping flowAnchor aligned to the pointer.
    const clampedMin = viewportForPinch(0.2, flowAnchor, { x: 100, y: 80 }, 0.1, 0.1, 2.5);
    expect(clampedMin.zoom).toBe(0.1);
    expect(clampedMin.x + flowAnchor.x * clampedMin.zoom).toBeCloseTo(100, 6);
    expect(clampedMin.y + flowAnchor.y * clampedMin.zoom).toBeCloseTo(80, 6);
  });

  it('pans horizontally and vertically without changing zoom', () => {
    const start = { x: 10, y: 20, zoom: 1.5 };
    expect(panViewportByWheel(start, 40, 60, 0)).toEqual({
      x: -10,
      y: -10,
      zoom: 1.5,
    });
    expect(panViewportByWheel(start, 3, 0, 1)).toEqual({
      x: -20,
      y: 20,
      zoom: 1.5,
    });
  });
});
