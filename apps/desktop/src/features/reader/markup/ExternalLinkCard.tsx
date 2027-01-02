import { Check, Copy, Link2, Mail } from 'lucide-react';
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
import { ESCAPE_LAYER, useEscapeLayer } from '@/features/commands/escape';
import { copyPlainText } from '@/features/reader/markup/clipboard';
import { placePopover, toViewportRect, type ViewportRect } from '@/features/reader/markup/geometry';
import { cn } from '@/lib/utils';

const COPY_FEEDBACK_MS = 1800;

/** An external web or mailto link to show beside the link that was clicked (#236). */
export interface ExternalLinkTarget {
  /**
   * Validated external URL (`http:`, `https:`, or `mailto:`). Rendered strictly as
   * plain text so document content can never inject markup (ADR 0005).
   */
  url: string;
  /** The link's box in viewport coordinates, which the card sits beside. */
  rect: ViewportRect | null;
  /** Optional top-document trigger element to restore keyboard focus on Esc. */
  triggerElement?: HTMLElement | null;
  /**
   * Optional focus restoration callback (e.g. for links inside an EPUB chapter iframe).
   * Returns `true` when focus was restored to the original link, or `false` to fall back
   * to `onReturnFocus` (for example when the chapter has since unloaded).
   */
  restoreFocus?: () => boolean;
}

function isVisibleFocusableElement(element: HTMLElement | null): element is HTMLElement {
  if (!element || !element.isConnected) return false;
  if ('disabled' in element && (element as HTMLButtonElement).disabled) return false;
  if (element.closest('[inert], [hidden]')) return false;
  if (typeof element.checkVisibility === 'function') {
    return element.checkVisibility({ visibilityProperty: true });
  }
  return true;
}

/**
 * Shows a document's external link address beside the clicked link, with Copy Link
 * so readers can inspect and copy the exact URL while keeping the app local-first (#236).
 */
export function ExternalLinkCard({
  target,
  boundsRef,
  onDismiss,
  onReturnFocus,
}: {
  target: ExternalLinkTarget | null;
  /** The reader's area: the card stays inside it. */
  boundsRef: RefObject<HTMLElement | null>;
  onDismiss: () => void;
  /** Where focus goes when the card is put away with Esc and no trigger can take focus. */
  onReturnFocus: () => void;
}) {
  const urlId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const copyRef = useRef<HTMLButtonElement>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const [position, setPosition] = useState<{
    top: number;
    left: number;
    for: ExternalLinkTarget;
  } | null>(null);
  const [placement, setPlacement] = useState<'above' | 'below'>('below');
  const [copyState, setCopyState] = useState<{
    status: 'idle' | 'copied' | 'failed';
    for: ExternalLinkTarget | null;
  }>({ status: 'idle', for: null });
  const shown = target !== null;
  const effectiveCopyStatus =
    target !== null && copyState.for === target ? copyState.status : 'idle';

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
        feedbackTimerRef.current = null;
      }
    };
  }, []);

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
    if (placed) copyRef.current?.focus({ preventScroll: true });
  }, [placed]);

  useEffect(() => {
    if (!shown || !target) return;
    const view = rootRef.current?.ownerDocument.defaultView;
    const triggerEl = target.triggerElement ?? null;
    const onPointerDown = (event: PointerEvent) => {
      const node = event.target;
      if (node instanceof Node && rootRef.current?.contains(node)) return;
      // Clicking the active trigger toggles it closed in onClick rather than closing and reopening.
      if (triggerEl && node instanceof Node && triggerEl.contains(node)) return;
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
    const restore = target?.restoreFocus;
    const trigger = target?.triggerElement ?? null;
    onDismiss();
    if (restore?.()) return;
    if (isVisibleFocusableElement(trigger)) {
      trigger.focus({ preventScroll: true });
    } else {
      onReturnFocus();
    }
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

  const isMailto = target.url.toLowerCase().startsWith('mailto:');
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };

  const handleCopy = () => {
    const activeTarget = target;
    void copyPlainText(activeTarget.url).then((ok) => {
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
      setCopyState({ status: ok ? 'copied' : 'failed', for: activeTarget });
      feedbackTimerRef.current = window.setTimeout(() => {
        feedbackTimerRef.current = null;
        setCopyState((current) =>
          current.for === activeTarget ? { status: 'idle', for: activeTarget } : current,
        );
      }, COPY_FEEDBACK_MS);
    });
  };

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-label="External link"
      aria-describedby={urlId}
      data-testid="external-link-card"
      data-placement={placement}
      data-reader-popover=""
      onKeyDown={onKeyDown}
      className={cn(
        'fixed z-40 flex w-[min(22rem,calc(100vw-1rem))] animate-in flex-col gap-2 rounded-xl border bg-background p-3 text-foreground shadow-lg animation-duration-150 fade-in-0 zoom-in-[0.96] motion-reduce:animate-none',
        placement === 'above' ? 'origin-bottom' : 'origin-top',
      )}
      style={
        placed
          ? { top: position.top, left: position.left }
          : { top: 0, left: 0, visibility: 'hidden' }
      }
    >
      <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
        {isMailto ? (
          <Mail aria-hidden="true" className="size-3.5 shrink-0" />
        ) : (
          <Link2 aria-hidden="true" className="size-3.5 shrink-0" />
        )}
        <span>{isMailto ? 'Email address' : 'Web link'}</span>
      </div>
      <p
        id={urlId}
        data-testid="external-link-url"
        className="max-h-36 overflow-y-auto font-mono text-xs leading-relaxed break-all text-foreground select-text"
      >
        {target.url}
      </p>
      <div className="flex items-center justify-between gap-2">
        <span role="status" aria-live="polite" className="text-[11px] text-muted-foreground">
          {effectiveCopyStatus === 'copied'
            ? 'Copied to clipboard'
            : effectiveCopyStatus === 'failed'
              ? 'Could not copy link'
              : ''}
        </span>
        <Button
          ref={copyRef}
          type="button"
          size="sm"
          variant="secondary"
          data-testid="external-link-copy"
          onClick={handleCopy}
        >
          {effectiveCopyStatus === 'copied' ? (
            <>
              <Check aria-hidden="true" />
              Copied
            </>
          ) : (
            <>
              <Copy aria-hidden="true" />
              Copy Link
            </>
          )}
        </Button>
      </div>
    </div>
  );
}
