import { useEffect, useRef } from 'react';

import {
  type CanvasPoint,
  canvasWheelZoomFactor,
  panViewportByWheel,
  viewportForPinch,
  zoomViewportAtPoint,
} from '@/features/mindmap/canvasZoom';
import type { Viewport } from '@/types/domain';

/** WebKit's `GestureEvent`, which TypeScript's DOM library does not declare. */
interface GestureEventLike extends UIEvent {
  readonly scale: number;
  readonly clientX: number;
  readonly clientY: number;
}

function isNoWheelTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('.nowheel') !== null;
}

/**
 * Supplements React Flow's `panOnScroll` + `zoomOnPinch` on the MindMap canvas (#199):
 *
 * - Handles WebKit's trackpad pinch (`gesturestart`/`gesturechange`/`gestureend`)
 *   to zoom around the pointer and prevents WKWebView from zooming the whole app,
 *   suppressing any duplicate `ctrlKey` wheel events WebKit emits mid-gesture.
 * - Handles `⌘+wheel` (`metaKey`) to zoom around the pointer even without React
 *   Flow's keydown-based `zoomActivationKeyCode`.
 * - Unifies `Shift+wheel` (without Ctrl/⌘) into a single horizontal pan that
 *   prefers any existing non-zero `deltaX` before falling back to `deltaY`, so
 *   React Flow's non-macOS handler cannot overwrite an already-horizontal delta
 *   with `deltaY`.
 */
export function useCanvasGestures({
  open,
  domNode,
  minZoom,
  maxZoom,
  getViewport,
  setViewport,
}: {
  open: boolean;
  domNode: HTMLElement | null;
  minZoom: number;
  maxZoom: number;
  getViewport: () => Viewport;
  setViewport: (viewport: Viewport, options?: { duration?: number }) => Promise<boolean>;
}) {
  const latest = useRef({ minZoom, maxZoom, getViewport, setViewport });
  useEffect(() => {
    latest.current = { minZoom, maxZoom, getViewport, setViewport };
  });

  useEffect(() => {
    if (!open || !domNode) return;
    const renderer = domNode.querySelector<HTMLElement>('.react-flow__renderer') ?? domNode;
    let webkitGesture: { startZoom: number; flowAnchor: CanvasPoint } | null = null;

    const pointerInRenderer = (clientX: number, clientY: number): CanvasPoint => {
      const rect = renderer.getBoundingClientRect();
      return {
        x: clientX - rect.left - renderer.clientLeft,
        y: clientY - rect.top - renderer.clientTop,
      };
    };

    const onGestureStart = (event: Event) => {
      const gestureEvent = event as GestureEventLike;
      event.preventDefault();
      if (isNoWheelTarget(event.target)) {
        webkitGesture = null;
        return;
      }
      const start = latest.current.getViewport();
      if (!(start.zoom > 0)) return;
      const pointer = pointerInRenderer(gestureEvent.clientX, gestureEvent.clientY);
      webkitGesture = {
        startZoom: start.zoom,
        flowAnchor: {
          x: (pointer.x - start.x) / start.zoom,
          y: (pointer.y - start.y) / start.zoom,
        },
      };
    };

    const onGestureChange = (event: Event) => {
      const gestureEvent = event as GestureEventLike;
      event.preventDefault();
      if (!webkitGesture || !Number.isFinite(gestureEvent.scale) || gestureEvent.scale <= 0) {
        return;
      }
      const pointer = pointerInRenderer(gestureEvent.clientX, gestureEvent.clientY);
      const next = viewportForPinch(
        webkitGesture.startZoom,
        webkitGesture.flowAnchor,
        pointer,
        gestureEvent.scale,
        latest.current.minZoom,
        latest.current.maxZoom,
      );
      void latest.current.setViewport(next, { duration: 0 });
    };

    const onGestureEnd = (event: Event) => {
      event.preventDefault();
      webkitGesture = null;
    };

    const onWindowBlur = () => {
      webkitGesture = null;
    };

    const onWheelCapture = (event: WheelEvent) => {
      // WebKit may emit ctrl-wheel events alongside a `gesture*` pinch; swallow
      // them so React Flow does not apply a second zoom on top of our gesture.
      if (webkitGesture !== null && event.ctrlKey) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (isNoWheelTarget(event.target)) {
        if (event.ctrlKey || event.metaKey) {
          event.preventDefault();
        }
        return;
      }
      if (event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const current = latest.current.getViewport();
        const pointer = pointerInRenderer(event.clientX, event.clientY);
        const paneHeight = renderer.clientHeight || domNode.getBoundingClientRect().height;
        const factor = canvasWheelZoomFactor(event.deltaY, event.deltaMode, paneHeight);
        const next = zoomViewportAtPoint(
          current,
          pointer,
          current.zoom * factor,
          latest.current.minZoom,
          latest.current.maxZoom,
        );
        void latest.current.setViewport(next, { duration: 0 });
        return;
      }
      if (event.shiftKey && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        event.stopImmediatePropagation();
        // Prefer an existing horizontal delta (native Shift+wheel or trackpad
        // swipe) before falling back to deltaY, and stop React Flow's non-macOS
        // handler from overwriting deltaX with deltaY (#199).
        const horizontalDelta = event.deltaX !== 0 ? event.deltaX : event.deltaY;
        if (horizontalDelta === 0) return;
        const current = latest.current.getViewport();
        const next = panViewportByWheel(current, horizontalDelta, 0, event.deltaMode);
        void latest.current.setViewport(next, { duration: 0 });
      }
    };

    renderer.addEventListener('wheel', onWheelCapture, { capture: true, passive: false });
    renderer.addEventListener('gesturestart', onGestureStart, { passive: false });
    renderer.addEventListener('gesturechange', onGestureChange, { passive: false });
    renderer.addEventListener('gestureend', onGestureEnd, { passive: false });
    window.addEventListener('blur', onWindowBlur);
    return () => {
      webkitGesture = null;
      renderer.removeEventListener('wheel', onWheelCapture, true);
      renderer.removeEventListener('gesturestart', onGestureStart);
      renderer.removeEventListener('gesturechange', onGestureChange);
      renderer.removeEventListener('gestureend', onGestureEnd);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [open, domNode]);
}
