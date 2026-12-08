import { X } from 'lucide-react';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import { ESCAPE_LAYER, useEscapeLayer } from '@/features/commands/escape';
import { placePopover, toViewportRect, type ViewportRect } from '@/features/reader/markup/geometry';
import { cn } from '@/lib/utils';

import type { PdfEmbeddedAnnotation } from './pdfEngine';

export interface EmbeddedAnnotationTarget {
  /** Stable key combining page index and annotation id. */
  key: string;
  annotation: PdfEmbeddedAnnotation;
  /** The trigger's box in viewport coordinates, which the card sits beside. */
  rect: ViewportRect;
  /** True after click/keyboard activation; false while shown only on hover. */
  pinned: boolean;
}

/**
 * Displays an embedded PDF annotation's author and comment text beside its trigger
 * without altering the source PDF or intercepting text selection on the page (#228).
 */
export function EmbeddedAnnotationPopover({
  target,
  boundsRef,
  onDismiss,
  onReturnFocus,
  onPointerEnter,
  onPointerLeave,
}: {
  target: EmbeddedAnnotationTarget | null;
  boundsRef: RefObject<HTMLElement | null>;
  onDismiss: () => void;
  onReturnFocus: () => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
}) {
  const headingId = useId();
  const bodyId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [position, setPosition] = useState<{
    top: number;
    left: number;
    for: EmbeddedAnnotationTarget;
  } | null>(null);
  const [placement, setPlacement] = useState<'above' | 'below'>('below');
  const shown = target !== null;

  useLayoutEffect(() => {
    if (!target) return;
    const place = () => {
      const root = rootRef.current;
      if (!root) return;
      const view = root.ownerDocument.defaultView;
      const bounds = boundsRef.current
        ? toViewportRect(boundsRef.current.getBoundingClientRect())
        : { top: 0, left: 0, right: view?.innerWidth ?? 0, bottom: view?.innerHeight ?? 0 };
      const next = placePopover(
        target.rect,
        { width: root.offsetWidth, height: root.offsetHeight },
        bounds,
      );
      setPosition((current) =>
        current?.for === target && current.top === next.top && current.left === next.left
          ? current
          : { top: next.top, left: next.left, for: target },
      );
      setPlacement(next.placement);
    };
    place();
    const view = rootRef.current?.ownerDocument.defaultView;
    view?.addEventListener('resize', place);
    return () => view?.removeEventListener('resize', place);
  }, [target, boundsRef]);

  const placed = target !== null && position?.for === target;
  useEffect(() => {
    if (placed && target?.pinned) {
      closeRef.current?.focus({ preventScroll: true });
    }
  }, [placed, target?.pinned]);

  useEffect(() => {
    if (!shown || !target) return;
    const view = rootRef.current?.ownerDocument.defaultView;
    const activeKey = target.key;
    const onPointerDown = (event: PointerEvent) => {
      const node = event.target;
      if (!(node instanceof Element)) {
        onDismiss();
        return;
      }
      if (rootRef.current?.contains(node)) return;
      // Let clicking the active trigger toggle it closed in onClick instead of closing and reopening.
      const trigger = node.closest('[data-embedded-annotation-key]');
      if (trigger?.getAttribute('data-embedded-annotation-key') === activeKey) return;
      onDismiss();
    };
    const onScroll = (event: Event) => {
      const node = event.target;
      if (node instanceof Node && rootRef.current?.contains(node)) return;
      onDismiss();
    };
    view?.addEventListener('pointerdown', onPointerDown, true);
    view?.addEventListener('scroll', onScroll, true);
    return () => {
      view?.removeEventListener('pointerdown', onPointerDown, true);
      view?.removeEventListener('scroll', onScroll, true);
    };
  }, [shown, target, onDismiss]);

  const close = () => {
    const wasPinned = target?.pinned ?? false;
    onDismiss();
    if (wasPinned) onReturnFocus();
  };

  useEscapeLayer(
    ESCAPE_LAYER.linkPeek,
    shown
      ? () => {
          close();
          return true;
        }
      : null,
  );

  if (!target) return null;

  const { annotation, pinned } = target;
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };

  return (
    <div
      ref={rootRef}
      role={pinned ? 'dialog' : 'tooltip'}
      aria-labelledby={headingId}
      aria-describedby={bodyId}
      data-testid="pdf-embedded-annotation-popover"
      data-pinned={pinned ? 'true' : 'false'}
      data-placement={placement}
      data-reader-popover=""
      onKeyDown={onKeyDown}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      className={cn(
        'fixed z-40 w-72 max-w-[calc(100vw-24px)] rounded-lg border bg-background p-2.5 text-foreground shadow-lg',
        placed
          ? cn(
              'animate-in animation-duration-150 fade-in-0 zoom-in-[0.96] motion-reduce:animate-none',
              placement === 'above' ? 'slide-in-from-bottom-1' : 'slide-in-from-top-1',
            )
          : 'pointer-events-none invisible',
      )}
      style={placed && position ? { top: position.top, left: position.left } : { top: 0, left: 0 }}
    >
      <div className="mb-1 flex items-center justify-between gap-2">
        <div id={headingId} className="flex min-w-0 items-center gap-1.5 text-[11px]">
          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-medium text-muted-foreground">
            {annotation.subtype}
          </span>
          {annotation.author && (
            <span
              data-testid="pdf-embedded-annotation-author"
              className="truncate font-medium text-foreground"
            >
              {annotation.author}
            </span>
          )}
        </div>
        {pinned && (
          <button
            ref={closeRef}
            type="button"
            aria-label="Close embedded note"
            title="Close embedded note"
            onClick={close}
            className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-3.5"
          >
            <X aria-hidden="true" />
          </button>
        )}
      </div>
      <p
        id={bodyId}
        data-testid="pdf-embedded-annotation-popover-contents"
        className="max-h-48 overflow-y-auto text-xs leading-relaxed whitespace-pre-wrap text-foreground"
      >
        {annotation.contents}
      </p>
    </div>
  );
}
