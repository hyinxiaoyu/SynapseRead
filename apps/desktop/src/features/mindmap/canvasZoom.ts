import type { Viewport } from '@/types/domain';

export interface CanvasPoint {
  x: number;
  y: number;
}

/**
 * Wheel travel, in pixels, that changes zoom by a factor of `e` (#199).
 */
const WHEEL_PX_PER_E = 100;
/** Caps a single mouse-wheel notch (~100 px or 3 lines) to ~22% zoom. */
const MAX_WHEEL_PX = 20;
const LINE_PX = 16;
/** Matches `@xyflow/system`'s default `panOnScrollSpeed`. */
export const DEFAULT_PAN_ON_SCROLL_SPEED = 0.5;
/** Matches `@xyflow/system`'s line-mode normalization in `createPanOnScrollHandler`. */
const PAN_LINE_PX = 20;

export function clampCanvasZoom(zoom: number, minZoom: number, maxZoom: number): number {
  if (!Number.isFinite(zoom) || zoom <= 0) {
    return Math.min(maxZoom, Math.max(minZoom, 1));
  }
  return Math.min(maxZoom, Math.max(minZoom, zoom));
}

/**
 * The zoom multiplier for one wheel event. Up (negative `deltaY`) zooms in;
 * `deltaMode` is the WheelEvent constant (0 pixels, 1 lines, 2 pages).
 */
export function canvasWheelZoomFactor(
  deltaY: number,
  deltaMode: number,
  paneHeight: number,
): number {
  const unit = deltaMode === 1 ? LINE_PX : deltaMode === 2 ? Math.max(paneHeight, 1) : 1;
  const travel = Math.min(MAX_WHEEL_PX, Math.max(-MAX_WHEEL_PX, deltaY * unit));
  return Math.exp(-travel / WHEEL_PX_PER_E);
}

/**
 * Zooms `viewport` to `targetZoom` (clamped to `[minZoom, maxZoom]`) while
 * keeping the canvas point under `pointer` (pane-local pixels) stationary.
 */
export function zoomViewportAtPoint(
  viewport: Viewport,
  pointer: CanvasPoint,
  targetZoom: number,
  minZoom: number,
  maxZoom: number,
): Viewport {
  if (!Number.isFinite(viewport.zoom) || viewport.zoom <= 0) return viewport;
  const nextZoom = clampCanvasZoom(targetZoom, minZoom, maxZoom);
  const flowX = (pointer.x - viewport.x) / viewport.zoom;
  const flowY = (pointer.y - viewport.y) / viewport.zoom;
  return {
    x: pointer.x - flowX * nextZoom,
    y: pointer.y - flowY * nextZoom,
    zoom: nextZoom,
  };
}

/**
 * Computes the viewport during a WebKit `gesturechange` pinch from the gesture's
 * starting zoom and flow anchor point so the pinched canvas point tracks the
 * pointer smoothly even if the fingers drift slightly.
 */
export function viewportForPinch(
  startZoom: number,
  flowAnchor: CanvasPoint,
  pointer: CanvasPoint,
  scale: number,
  minZoom: number,
  maxZoom: number,
): Viewport {
  const nextZoom = clampCanvasZoom(startZoom * scale, minZoom, maxZoom);
  return {
    x: pointer.x - flowAnchor.x * nextZoom,
    y: pointer.y - flowAnchor.y * nextZoom,
    zoom: nextZoom,
  };
}

/**
 * Translates `viewport` by wheel deltas without altering zoom, matching React
 * Flow's `createPanOnScrollHandler` speed and sign conventions.
 */
export function panViewportByWheel(
  viewport: Viewport,
  deltaX: number,
  deltaY: number,
  deltaMode: number,
  speed = DEFAULT_PAN_ON_SCROLL_SPEED,
): Viewport {
  const normalize = deltaMode === 1 ? PAN_LINE_PX : 1;
  return {
    x: viewport.x - deltaX * normalize * speed,
    y: viewport.y - deltaY * normalize * speed,
    zoom: viewport.zoom,
  };
}
