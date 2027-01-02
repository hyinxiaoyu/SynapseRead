import { Eye, Languages } from 'lucide-react';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import { Button } from '@/components/ui/button';
import { commandTooltip } from '@/features/commands/commands';
import { ESCAPE_LAYER, useEscapeLayer } from '@/features/commands/escape';
import { placePopover, toViewportRect, type ViewportRect } from '@/features/reader/markup/geometry';
import { cn } from '@/lib/utils';

const LEAVE_GRACE_MS = 120;
const TRIGGER_SIZE_PX = 26;
const MARGIN_GAP_PX = 6;
const EDGE_PADDING_PX = 4;

/** A hovered or keyboard-selected paired paragraph whose hidden counterpart can be peeked (#282). */
export interface TranslationPeekSource {
  readonly groupId: string;
  readonly rect: ViewportRect;
  readonly kind: 'translation' | 'original';
  readonly getText: () => string;
  readonly revealInPage: () => void;
}

/** An open plain-text peek card anchored to one paragraph (#282). */
export interface OpenTranslationPeek {
  readonly groupId: string;
  readonly rect: ViewportRect;
  readonly kind: 'translation' | 'original';
  /** Plain text only — rendered as a React text node, never parsed HTML (ADR 0005). */
  readonly text: string;
  readonly revealInPage: () => void;
}

export interface TranslationPeekOverlayProps {
  hoveredTarget: TranslationPeekSource | null;
  openPeek: OpenTranslationPeek | null;
  onOpenPeek: (target: TranslationPeekSource) => void;
  onDismissPeek: () => void;
  boundsRef: RefObject<HTMLElement | null>;
  suppressed: boolean;
  invalidationKey: string;
  onReturnFocus: () => void;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * Margin peek button + plain-text translation card for a single paragraph (#282).
 *
 * Lives entirely in the host React tree so opening/closing the card never mutates
 * the EPUB chapter DOM or triggers reflow.
 */
export function TranslationPeekOverlay({
  hoveredTarget,
  openPeek,
  onOpenPeek,
  onDismissPeek,
  boundsRef,
  suppressed,
  invalidationKey,
  onReturnFocus,
}: TranslationPeekOverlayProps) {
  const textId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const showInPageRef = useRef<HTMLButtonElement>(null);
  const triggerHoveredRef = useRef(false);
  const leaveTimerRef = useRef<number | undefined>(undefined);

  const [stickyHover, setStickyHover] = useState<TranslationPeekSource | null>(null);
  const [seenInvalidationKey, setSeenInvalidationKey] = useState(invalidationKey);
  if (seenInvalidationKey !== invalidationKey) {
    setSeenInvalidationKey(invalidationKey);
    if (stickyHover !== null) setStickyHover(null);
  }
  if ((suppressed || openPeek !== null) && stickyHover !== null) {
    setStickyHover(null);
  } else if (
    !suppressed &&
    openPeek === null &&
    hoveredTarget !== null &&
    stickyHover !== hoveredTarget
  ) {
    setStickyHover(hoveredTarget);
  }

  useEffect(() => {
    window.clearTimeout(leaveTimerRef.current);
    if (suppressed || openPeek !== null) {
      triggerHoveredRef.current = false;
      return;
    }
    if (hoveredTarget !== null || triggerHoveredRef.current || stickyHover === null) return;
    leaveTimerRef.current = window.setTimeout(() => {
      if (!triggerHoveredRef.current) setStickyHover(null);
    }, LEAVE_GRACE_MS);
    return () => window.clearTimeout(leaveTimerRef.current);
  }, [hoveredTarget, suppressed, openPeek, stickyHover]);

  useEffect(
    () => () => {
      window.clearTimeout(leaveTimerRef.current);
    },
    [],
  );

  // Place the open card beside the paragraph without leaving `boundsRef`.
  const [cardPosition, setCardPosition] = useState<{
    top: number;
    left: number;
    for: OpenTranslationPeek;
  } | null>(null);
  const [placement, setPlacement] = useState<'above' | 'below'>('below');
  const cardShown = openPeek !== null;

  useLayoutEffect(() => {
    if (!openPeek) return;
    const place = () => {
      const card = cardRef.current;
      if (!card) return;
      const view = card.ownerDocument.defaultView;
      const bounds = boundsRef.current
        ? toViewportRect(boundsRef.current.getBoundingClientRect())
        : { top: 0, left: 0, right: view?.innerWidth ?? 0, bottom: view?.innerHeight ?? 0 };
      const next = placePopover(
        openPeek.rect,
        { width: card.offsetWidth, height: card.offsetHeight },
        bounds,
      );
      setCardPosition((current) =>
        current?.for === openPeek && current.top === next.top && current.left === next.left
          ? current
          : { top: next.top, left: next.left, for: openPeek },
      );
      setPlacement(next.placement);
    };
    place();
    const view = cardRef.current?.ownerDocument.defaultView;
    view?.addEventListener('resize', place);
    return () => view?.removeEventListener('resize', place);
  }, [openPeek, boundsRef]);

  const placed = openPeek !== null && cardPosition?.for === openPeek;
  useEffect(() => {
    if (placed) showInPageRef.current?.focus({ preventScroll: true });
  }, [placed]);

  useEffect(() => {
    if (!cardShown) return;
    const view = cardRef.current?.ownerDocument.defaultView;
    const onPointerDown = (event: PointerEvent) => {
      if (!cardRef.current?.contains(event.target as Node)) onDismissPeek();
    };
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && cardRef.current?.contains(target)) return;
      onDismissPeek();
    };
    view?.addEventListener('pointerdown', onPointerDown, true);
    view?.addEventListener('scroll', onScroll, true);
    return () => {
      view?.removeEventListener('pointerdown', onPointerDown, true);
      view?.removeEventListener('scroll', onScroll, true);
    };
  }, [cardShown, onDismissPeek]);

  const closeCard = () => {
    onDismissPeek();
    onReturnFocus();
  };

  useEscapeLayer(
    ESCAPE_LAYER.linkPeek,
    cardShown
      ? () => {
          closeCard();
          return true;
        }
      : null,
  );

  // Place the margin trigger button in the gutter beside the hovered paragraph.
  const activeTrigger = !suppressed && openPeek === null ? (hoveredTarget ?? stickyHover) : null;
  const [triggerPosition, setTriggerPosition] = useState<{
    top: number;
    left: number;
    for: TranslationPeekSource;
  } | null>(null);

  useLayoutEffect(() => {
    if (!activeTrigger) return;
    const placeTrigger = () => {
      const bounds = boundsRef.current
        ? toViewportRect(boundsRef.current.getBoundingClientRect())
        : {
            top: 0,
            left: 0,
            right: window.innerWidth,
            bottom: window.innerHeight,
          };
      const leftMarginSpace = activeTrigger.rect.left - bounds.left;
      const rightMarginSpace = bounds.right - activeTrigger.rect.right;
      let left: number;
      let top: number;
      if (leftMarginSpace >= TRIGGER_SIZE_PX + MARGIN_GAP_PX + EDGE_PADDING_PX) {
        left = activeTrigger.rect.left - TRIGGER_SIZE_PX - MARGIN_GAP_PX;
        top = clamp(
          activeTrigger.rect.top + 1,
          bounds.top + EDGE_PADDING_PX,
          bounds.bottom - TRIGGER_SIZE_PX - EDGE_PADDING_PX,
        );
      } else if (rightMarginSpace >= TRIGGER_SIZE_PX + MARGIN_GAP_PX + EDGE_PADDING_PX) {
        left = activeTrigger.rect.right + MARGIN_GAP_PX;
        top = clamp(
          activeTrigger.rect.top + 1,
          bounds.top + EDGE_PADDING_PX,
          bounds.bottom - TRIGGER_SIZE_PX - EDGE_PADDING_PX,
        );
      } else {
        left = clamp(
          activeTrigger.rect.right - TRIGGER_SIZE_PX,
          bounds.left + EDGE_PADDING_PX,
          bounds.right - TRIGGER_SIZE_PX - EDGE_PADDING_PX,
        );
        top = clamp(
          activeTrigger.rect.top - TRIGGER_SIZE_PX - 2,
          bounds.top + EDGE_PADDING_PX,
          bounds.bottom - TRIGGER_SIZE_PX - EDGE_PADDING_PX,
        );
      }
      setTriggerPosition((current) =>
        current?.for === activeTrigger && current.top === top && current.left === left
          ? current
          : { top, left, for: activeTrigger },
      );
    };
    placeTrigger();
    window.addEventListener('resize', placeTrigger);
    return () => window.removeEventListener('resize', placeTrigger);
  }, [activeTrigger, boundsRef]);

  const triggerCoords =
    activeTrigger && triggerPosition?.for === activeTrigger ? triggerPosition : null;

  const onCardKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    closeCard();
  };

  const triggerLabel =
    activeTrigger?.kind === 'original' ? 'Show This Original' : 'Show This Translation';
  const cardLabel = openPeek?.kind === 'original' ? 'Original' : 'Translation';

  return (
    <>
      {activeTrigger && triggerCoords && (
        <button
          type="button"
          data-testid="bilingual-peek-trigger"
          data-reader-popover=""
          aria-label={triggerLabel}
          title={commandTooltip(triggerLabel, 'view.peekTranslation')}
          onMouseDown={(event) => event.preventDefault()}
          onPointerEnter={() => {
            triggerHoveredRef.current = true;
            window.clearTimeout(leaveTimerRef.current);
          }}
          onPointerLeave={() => {
            triggerHoveredRef.current = false;
            window.clearTimeout(leaveTimerRef.current);
            leaveTimerRef.current = window.setTimeout(() => {
              if (!triggerHoveredRef.current) setStickyHover(null);
            }, LEAVE_GRACE_MS);
          }}
          onClick={() => {
            triggerHoveredRef.current = false;
            setStickyHover(null);
            onOpenPeek(activeTrigger);
          }}
          className="fixed z-30 flex size-[26px] items-center justify-center rounded-md border bg-background/95 text-muted-foreground shadow-sm transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          style={{ top: triggerCoords.top, left: triggerCoords.left }}
        >
          <Languages className="size-3.5" aria-hidden="true" />
        </button>
      )}
      {openPeek && (
        <div
          ref={cardRef}
          role="dialog"
          aria-label={cardLabel}
          aria-describedby={textId}
          data-testid="translation-peek"
          data-placement={placement}
          data-peek-kind={openPeek.kind}
          data-reader-popover=""
          onKeyDown={onCardKeyDown}
          className={cn(
            'fixed z-40 flex w-[min(24rem,calc(100vw-1rem))] animate-in flex-col gap-2 rounded-xl border bg-background p-3 text-foreground shadow-lg animation-duration-150 fade-in-0 zoom-in-[0.96] motion-reduce:animate-none',
            placement === 'above' ? 'origin-bottom' : 'origin-top',
          )}
          style={
            placed
              ? { top: cardPosition.top, left: cardPosition.left }
              : { top: 0, left: 0, visibility: 'hidden' }
          }
        >
          <p
            id={textId}
            data-testid="translation-peek-text"
            className="max-h-56 overflow-y-auto text-sm leading-relaxed whitespace-pre-line break-words select-text"
          >
            {openPeek.text}
          </p>
          <div className="flex justify-end">
            <Button
              ref={showInPageRef}
              type="button"
              size="sm"
              variant="secondary"
              data-testid="translation-peek-show-in-page"
              onClick={() => {
                onDismissPeek();
                openPeek.revealInPage();
                onReturnFocus();
              }}
            >
              <Eye aria-hidden="true" />
              Show in page
            </Button>
          </div>
          <span role="status" aria-live="polite" className="sr-only">
            {`${cardLabel}: ${openPeek.text}`}
          </span>
        </div>
      )}
    </>
  );
}
