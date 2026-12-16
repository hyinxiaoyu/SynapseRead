import { ChevronLeft, ChevronRight } from 'lucide-react';

import { commandTooltip } from '@/features/commands/commands';
import { cn } from '@/lib/utils';

function Chevron({
  side,
  edge,
  disabled,
  onClick,
}: {
  side: 'previous' | 'next';
  edge: 'left' | 'right';
  disabled: boolean;
  onClick: () => void;
}) {
  const label = side === 'previous' ? 'Previous Page' : 'Next Page';
  const Icon = edge === 'left' ? ChevronLeft : ChevronRight;
  const shortcutCommand = edge === 'left' ? 'go.previousPage' : 'go.nextPage';
  return (
    <button
      type="button"
      aria-label={label}
      title={commandTooltip(label, shortcutCommand)}
      data-testid={`page-turn-${side}`}
      disabled={disabled}
      // Keeps a text selection alive, and the page keeps keyboard focus.
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      className={cn(
        'pointer-events-auto absolute top-1/2 z-20 flex size-9 -translate-y-1/2 items-center justify-center rounded-full border bg-background/90 text-foreground shadow-sm transition-[opacity,translate,scale] duration-150 outline-none motion-reduce:transition-none',
        'opacity-0 group-hover/page:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring',
        'hover:bg-accent motion-safe:active:scale-95 disabled:pointer-events-none disabled:opacity-0',
        // Gate the nudge and press scale on `motion-safe:` rather than `motion-reduce:translate-none`:
        // `translate-none` clears `-translate-y-1/2`, and `:hover` has higher specificity so
        // hovering re-applies `-50%` and jumps the button out from under a click.
        edge === 'left'
          ? 'left-2 motion-safe:hover:-translate-x-[2px]'
          : 'right-2 motion-safe:hover:translate-x-[2px]',
      )}
    >
      <Icon className="size-5" aria-hidden="true" />
    </button>
  );
}

/**
 * Previous and Next beside the page, shown while the pointer is over it (or a
 * key focuses them), like the arrows at the edges of a Books page. In RTL books
 * the edges mirror: the left chevron advances forward and the right goes back.
 */
export function PageTurnChevrons({
  onPrevious,
  onNext,
  disabled = false,
  rtl = false,
}: {
  onPrevious: () => void;
  onNext: () => void;
  disabled?: boolean;
  rtl?: boolean;
}) {
  return (
    <>
      <Chevron
        side="previous"
        edge={rtl ? 'right' : 'left'}
        disabled={disabled}
        onClick={onPrevious}
      />
      <Chevron side="next" edge={rtl ? 'left' : 'right'} disabled={disabled} onClick={onNext} />
    </>
  );
}
