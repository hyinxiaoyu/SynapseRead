import { Waypoints, X } from 'lucide-react';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

export interface LinkCandidate {
  nodeId: string;
  title: string;
  sourceLabel: string | null;
  alreadyLinked: boolean;
}

/**
 * Floating non-modal card picker for quick linking without drag-and-drop (#183).
 * Pointer users can click any card directly on the canvas or pick from this list;
 * keyboard users can filter by title and connect with ArrowUp/ArrowDown + Enter.
 */
export function LinkCardPicker({
  sourceTitle,
  candidates,
  onSelect,
  onCancel,
}: {
  sourceTitle: string;
  candidates: readonly LinkCandidate[];
  onSelect: (targetNodeId: string) => void;
  onCancel: () => void;
}) {
  const [query, setQuery] = useState('');
  const [activeNodeId, setActiveNodeId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const isComposingRef = useRef(false);
  const optionRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const displaySource = sourceTitle.trim() || 'Untitled card';

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return candidates;
    return candidates.filter(
      (candidate) =>
        candidate.title.toLowerCase().includes(needle) ||
        (candidate.sourceLabel?.toLowerCase().includes(needle) ?? false),
    );
  }, [candidates, query]);

  const enabledFiltered = useMemo(
    () => filtered.filter((candidate) => !candidate.alreadyLinked),
    [filtered],
  );

  const effectiveActiveNodeId = useMemo(() => {
    if (activeNodeId && enabledFiltered.some((candidate) => candidate.nodeId === activeNodeId)) {
      return activeNodeId;
    }
    return enabledFiltered[0]?.nodeId ?? null;
  }, [activeNodeId, enabledFiltered]);

  const activeOptionId = effectiveActiveNodeId
    ? `${baseId}-opt-${effectiveActiveNodeId}`
    : undefined;

  const moveSelection = (delta: 1 | -1) => {
    if (enabledFiltered.length === 0) return;
    const currentIndex = enabledFiltered.findIndex(
      (candidate) => candidate.nodeId === effectiveActiveNodeId,
    );
    const baseIndex = currentIndex === -1 ? (delta === 1 ? -1 : 0) : currentIndex;
    const nextIndex = (baseIndex + delta + enabledFiltered.length) % enabledFiltered.length;
    const nextCandidate = enabledFiltered[nextIndex];
    if (!nextCandidate) return;
    setActiveNodeId(nextCandidate.nodeId);
    optionRefs.current.get(nextCandidate.nodeId)?.scrollIntoView?.({ block: 'nearest' });
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    // Ignore IME composition keys (including WebKit's post-compositionend Enter with
    // keyCode 229 and `Process`) so candidate selection, confirmation, or cancellation
    // never navigates, submits, or closes the picker.
    const isImeKey =
      event.nativeEvent.isComposing ||
      isComposingRef.current ||
      event.key === 'Process' ||
      event.nativeEvent.keyCode === 229 ||
      event.keyCode === 229;
    if (isImeKey) {
      if (event.key === 'Escape') {
        // Keep the browser's default IME cancel behavior while preventing the
        // window-level Escape layer from closing the picker.
        event.stopPropagation();
        event.nativeEvent.stopPropagation();
      }
      return;
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveSelection(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveSelection(-1);
    } else if (event.key === 'Enter') {
      if (effectiveActiveNodeId) {
        event.preventDefault();
        onSelect(effectiveActiveNodeId);
      }
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  };

  const emptyMessage =
    filtered.length === 0 && query.trim() !== ''
      ? 'No matching cards.'
      : enabledFiltered.length === 0 && filtered.length === 0
        ? 'No other cards to link to.'
        : null;

  return (
    <div
      data-testid="link-card-picker"
      data-arrow-keys=""
      role="region"
      aria-label={`Link from ${displaySource}`}
      className="absolute top-3 left-1/2 z-40 w-80 max-w-[calc(100%-1.5rem)] -translate-x-1/2 rounded-lg border bg-background p-2.5 text-foreground shadow-lg"
    >
      <div className="flex items-start gap-2">
        <Waypoints className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-medium">
            Link from <span className="font-semibold">‘{displaySource}’</span>
          </p>
          <p className="text-[11px] text-muted-foreground">
            Click a card on the canvas or choose one below.
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="-mt-1 -mr-1 size-6 shrink-0"
          aria-label="Cancel linking"
          title="Cancel linking (Esc)"
          onClick={onCancel}
        >
          <X />
        </Button>
      </div>

      <Input
        ref={inputRef}
        type="text"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onCompositionStart={() => {
          isComposingRef.current = true;
        }}
        onCompositionEnd={() => {
          isComposingRef.current = false;
        }}
        onKeyDown={handleKeyDown}
        placeholder="Filter cards by title…"
        role="combobox"
        aria-label="Choose a card to link to"
        aria-autocomplete="list"
        aria-expanded="true"
        aria-controls={listboxId}
        {...(activeOptionId ? { 'aria-activedescendant': activeOptionId } : {})}
        className="mt-2 h-8 text-xs"
      />

      <div
        id={listboxId}
        role="listbox"
        aria-label="Cards"
        className="mt-1.5 max-h-48 overflow-y-auto overscroll-contain rounded-md border bg-card/40 p-1"
      >
        {emptyMessage ? (
          <p className="px-2 py-2 text-center text-xs text-muted-foreground">{emptyMessage}</p>
        ) : (
          filtered.map((candidate) => {
            const isActive = candidate.nodeId === effectiveActiveNodeId;
            return (
              <button
                key={candidate.nodeId}
                ref={(el) => {
                  if (el) optionRefs.current.set(candidate.nodeId, el);
                  else optionRefs.current.delete(candidate.nodeId);
                }}
                id={`${baseId}-opt-${candidate.nodeId}`}
                type="button"
                role="option"
                aria-selected={isActive}
                aria-disabled={candidate.alreadyLinked || undefined}
                disabled={candidate.alreadyLinked}
                onClick={() => {
                  if (!candidate.alreadyLinked) onSelect(candidate.nodeId);
                }}
                onMouseEnter={() => {
                  if (!candidate.alreadyLinked) setActiveNodeId(candidate.nodeId);
                }}
                className={cn(
                  'flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-xs transition-colors outline-none',
                  candidate.alreadyLinked
                    ? 'cursor-not-allowed text-muted-foreground opacity-60'
                    : isActive
                      ? 'bg-accent text-accent-foreground'
                      : 'text-foreground hover:bg-accent hover:text-accent-foreground',
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{candidate.title}</span>
                  {candidate.sourceLabel && (
                    <span className="block truncate text-[11px] text-muted-foreground">
                      {candidate.sourceLabel}
                    </span>
                  )}
                </span>
                {candidate.alreadyLinked && (
                  <span className="shrink-0 text-[11px] text-muted-foreground">Already linked</span>
                )}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
