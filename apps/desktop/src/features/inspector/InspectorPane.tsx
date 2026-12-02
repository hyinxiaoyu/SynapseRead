import { Check, Copy, Link2, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { commandTooltip } from '@/features/commands/commands';
import { ESCAPE_LAYER, useEscapeLayer } from '@/features/commands/escape';
import { runCommand } from '@/features/commands/registry';
import { registerBeforeCloseFlush } from '@/lib/flushBeforeClose';
import { copyTextToClipboard, formatCardMarkdown } from '@/lib/markdownExport';
import { formatAnnotationSource } from '@/lib/sourceAttribution';
import { isAnnotationNeedsReview, useStudySyncStore } from '@/stores/useStudySyncStore';
import {
  isSourceRemovedCard,
  type Annotation,
  type CardPatch,
  type NoteCard,
} from '@/types/domain';

/** Idle delay before typing in the Inspector persists without a blur (#117). */
export const CARD_SAVE_DEBOUNCE_MS = 600;

type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

interface CardDraftFields {
  title: string;
  notes: string;
  tags: string;
}

interface CardDraftEntry {
  cardId: string;
  updateCard: (cardId: string, patch: CardPatch) => Promise<boolean>;
  revision: number;
  draft: CardDraftFields;
  pending: { patch: CardPatch; revision: number } | null;
  inFlight: Promise<void> | null;
  timer: number | null;
  status: SaveStatus;
  onStatus: ((cardId: string, status: SaveStatus) => void) | null;
}

// Holds unsaved, in-flight, and failed card drafts keyed by cardId so switching
// cards or unmounting CardEditor never drops an in-flight write or orphans a
// failed draft from `flushBeforeClose()` / `flushPendingEdits()` (#117, #187).
const cardDrafts = new Map<string, CardDraftEntry>();
let unregisterCardDraftsFlush: (() => void) | null = null;
let pageListenersAttached = false;

function isEntryLive(entry: CardDraftEntry): boolean {
  const state = useStudySyncStore.getState();
  return (
    state.updateCard === entry.updateCard &&
    state.cards.some((candidate) => candidate.id === entry.cardId)
  );
}

function clearEntryTimer(entry: CardDraftEntry): void {
  if (entry.timer !== null) {
    window.clearTimeout(entry.timer);
    entry.timer = null;
  }
}

function onPageHideFlushAll(): void {
  pruneStaleCardDrafts();
  for (const cardId of [...cardDrafts.keys()]) {
    void commitCardDraft(cardId);
  }
}

function onVisibilityChangeFlushAll(): void {
  if (document.visibilityState === 'hidden') {
    onPageHideFlushAll();
  }
}

function syncGlobalDraftHooks(): void {
  if (cardDrafts.size > 0) {
    if (!pageListenersAttached) {
      window.addEventListener('pagehide', onPageHideFlushAll);
      document.addEventListener('visibilitychange', onVisibilityChangeFlushAll);
      pageListenersAttached = true;
    }
    if (!unregisterCardDraftsFlush) {
      unregisterCardDraftsFlush = registerBeforeCloseFlush({
        isDirty: () => {
          pruneStaleCardDrafts();
          for (const entry of cardDrafts.values()) {
            if (entry.pending !== null || entry.inFlight !== null) return true;
          }
          return false;
        },
        flush: async () => {
          pruneStaleCardDrafts();
          await Promise.all(
            [...cardDrafts.keys()].map(async (cardId) => {
              await commitCardDraft(cardId);
              // If an in-flight write failed and restored `pending`, retry once before closing/exporting.
              if (cardDrafts.get(cardId)?.pending !== null && cardDrafts.has(cardId)) {
                await commitCardDraft(cardId);
              }
            }),
          );
        },
      });
    }
  } else {
    if (pageListenersAttached) {
      window.removeEventListener('pagehide', onPageHideFlushAll);
      document.removeEventListener('visibilitychange', onVisibilityChangeFlushAll);
      pageListenersAttached = false;
    }
    if (unregisterCardDraftsFlush) {
      unregisterCardDraftsFlush();
      unregisterCardDraftsFlush = null;
    }
  }
}

function removeCardDraft(cardId: string): void {
  const entry = cardDrafts.get(cardId);
  if (!entry) return;
  clearEntryTimer(entry);
  cardDrafts.delete(cardId);
  syncGlobalDraftHooks();
}

function pruneStaleCardDrafts(): void {
  for (const [cardId, entry] of [...cardDrafts.entries()]) {
    if (!isEntryLive(entry)) {
      clearEntryTimer(entry);
      cardDrafts.delete(cardId);
    }
  }
  syncGlobalDraftHooks();
}

function getLiveCardDraft(
  cardId: string,
  updateCard: (cardId: string, patch: CardPatch) => Promise<boolean>,
): CardDraftEntry | null {
  const entry = cardDrafts.get(cardId);
  if (!entry) return null;
  if (entry.updateCard !== updateCard || !isEntryLive(entry)) {
    removeCardDraft(cardId);
    return null;
  }
  return entry;
}

function commitCardDraft(cardId: string): Promise<void> {
  const entry = cardDrafts.get(cardId);
  if (!entry) return Promise.resolve();
  clearEntryTimer(entry);
  const pending = entry.pending;
  if (!pending) {
    return entry.inFlight ?? Promise.resolve();
  }
  const { patch, revision } = pending;
  entry.pending = null;
  // Skip persisting if the card was deleted or the store was reset before this flush ran (#116).
  if (!isEntryLive(entry)) {
    const inFlight = entry.inFlight;
    if (!inFlight) removeCardDraft(cardId);
    return inFlight ?? Promise.resolve();
  }
  entry.status = 'saving';
  entry.onStatus?.(cardId, 'saving');
  const previous = entry.inFlight ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async (): Promise<'saved' | 'skipped' | 'failed'> => {
      if (!isEntryLive(entry)) {
        return 'skipped';
      }
      try {
        const ok = await entry.updateCard(cardId, patch);
        return ok ? 'saved' : 'failed';
      } catch {
        return 'failed';
      }
    })
    .then((outcome) => {
      if (outcome === 'failed') {
        // Only retain a failed draft if it is still the latest edit revision (#117).
        if (revision === entry.revision && entry.pending === null && isEntryLive(entry)) {
          entry.pending = { patch, revision };
          entry.status = 'error';
          entry.onStatus?.(cardId, 'error');
        }
        return;
      }
      if (
        outcome === 'saved' &&
        revision === entry.revision &&
        entry.inFlight === next &&
        entry.pending === null
      ) {
        entry.status = 'saved';
        entry.onStatus?.(cardId, 'saved');
      }
    })
    .finally(() => {
      if (entry.inFlight === next) {
        entry.inFlight = null;
      }
      if (entry.pending === null && entry.inFlight === null && entry.timer === null) {
        removeCardDraft(cardId);
      }
    });
  entry.inFlight = next;
  return next;
}

function findCardNodeElement(nodeId: string): HTMLElement | null {
  for (const element of document.querySelectorAll<HTMLElement>('.react-flow__node[data-id]')) {
    if (element.dataset.id === nodeId) return element;
  }
  return null;
}

export function InspectorPane({ open = true }: { open?: boolean }) {
  const selectedNodeId = useStudySyncStore((state) => state.selectedNodeId);
  const node = useStudySyncStore((state) => state.nodes.find((n) => n.id === state.selectedNodeId));
  const card = useStudySyncStore((state) =>
    node ? state.cards.find((c) => c.id === node.cardId) : undefined,
  );

  const sectionRef = useRef<HTMLElement>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle');
  const [statusCardId, setStatusCardId] = useState<string | null>(null);
  const visibleSaveStatus: SaveStatus = card && statusCardId === card.id ? saveStatus : 'idle';

  const handleSaveStatus = useCallback((cardId: string, next: SaveStatus) => {
    setStatusCardId(cardId);
    setSaveStatus(next);
  }, []);

  // Esc inside the Inspector returns keyboard focus to the selected card (#119).
  useEscapeLayer(
    ESCAPE_LAYER.inspector,
    open && selectedNodeId !== null
      ? (event) => {
          const { target } = event;
          if (!(target instanceof Node) || !sectionRef.current?.contains(target)) return false;
          if (target instanceof HTMLElement) target.blur();
          findCardNodeElement(selectedNodeId)?.focus();
          return true;
        }
      : null,
  );

  return (
    <section
      ref={sectionRef}
      aria-label="Card inspector"
      className="flex h-full flex-col overflow-y-auto"
    >
      <header className="flex h-11 shrink-0 items-center justify-between border-b px-4 text-sm font-medium">
        <span>Inspector</span>
        {visibleSaveStatus !== 'idle' && (
          <span
            data-testid="inspector-save-status"
            aria-live="polite"
            className={
              visibleSaveStatus === 'error'
                ? 'text-xs font-normal text-destructive'
                : 'text-xs font-normal text-muted-foreground'
            }
          >
            {visibleSaveStatus === 'saving'
              ? 'Saving…'
              : visibleSaveStatus === 'error'
                ? 'Unsaved'
                : 'Saved'}
          </span>
        )}
      </header>
      {card && selectedNodeId ? (
        <CardEditor
          key={card.id}
          card={card}
          nodeId={selectedNodeId}
          open={open}
          onSaveStatus={handleSaveStatus}
        />
      ) : (
        <p className="p-4 text-sm text-muted-foreground">Select a card to edit it.</p>
      )}
    </section>
  );
}

function ExcerptImage({ annotation }: { annotation: Annotation }) {
  const captureUrl = useStudySyncStore((state) => state.captureUrl);
  const [url, setUrl] = useState<string | null>(null);
  const annotationId = annotation.id;
  useEffect(() => {
    let cancelled = false;
    captureUrl(annotationId)
      .then((resolved) => {
        if (!cancelled) setUrl(resolved);
      })
      // The card still works without its picture, which may have been removed from disk.
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [captureUrl, annotationId]);
  return url ? (
    <img src={url} alt="Captured area" className="w-full rounded border bg-white" />
  ) : (
    <p className="text-xs">Image excerpt</p>
  );
}

const parseTags = (value: string) => [
  ...new Set(
    value
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean),
  ),
];

function CardEditor({
  card,
  nodeId,
  open,
  onSaveStatus,
}: {
  card: NoteCard;
  nodeId: string;
  open: boolean;
  onSaveStatus: (cardId: string, status: SaveStatus) => void;
}) {
  const annotations = useStudySyncStore((state) => state.annotations);
  const documents = useStudySyncStore((state) => state.documents);
  const nodes = useStudySyncStore((state) => state.nodes);
  const edges = useStudySyncStore((state) => state.edges);
  const cards = useStudySyncStore((state) => state.cards);
  const anchorVerificationByDocumentId = useStudySyncStore(
    (state) => state.anchorVerificationByDocumentId,
  );
  const updateCard = useStudySyncStore((state) => state.updateCard);
  const jumpToNode = useStudySyncStore((state) => state.jumpToNode);
  const inspectRequest = useStudySyncStore((state) => state.inspectRequest);
  const completeInspect = useStudySyncStore((state) => state.completeInspect);

  const titleRef = useRef<HTMLInputElement>(null);
  const notesRef = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState<CardDraftFields>(() => {
    const existing = getLiveCardDraft(card.id, updateCard);
    if (existing) {
      return existing.draft;
    }
    return {
      title: card.title,
      notes: card.markdownNotes,
      tags: card.tags.join(', '),
    };
  });

  const mountedRef = useRef(true);
  const commit = (): Promise<void> => commitCardDraft(card.id);

  useEffect(() => {
    mountedRef.current = true;
    const existing = getLiveCardDraft(card.id, updateCard);
    if (existing) {
      existing.onStatus = onSaveStatus;
      onSaveStatus(card.id, existing.status);
    }
    return () => {
      mountedRef.current = false;
      const current = cardDrafts.get(card.id);
      if (current && current.onStatus === onSaveStatus) {
        current.onStatus = null;
      }
      // Keep the draft entry registered with `flushBeforeClose` / `flushPendingEdits`
      // while this unmount commit is in flight or retained after a failure (#117, #187).
      void commitCardDraft(card.id);
    };
  }, [card.id, onSaveStatus, updateCard]);

  // Opening the Inspector from an existing card focuses Notes (#119); creating a
  // new own card focuses Title with its default text selected (#186).
  useEffect(() => {
    if (!open || !inspectRequest || inspectRequest.nodeId !== nodeId) return;
    if (inspectRequest.focusField === 'title') {
      const title = titleRef.current;
      if (title) {
        title.focus();
        title.select();
      }
    } else {
      const notes = notesRef.current;
      if (notes) {
        notes.focus();
        const end = notes.value.length;
        notes.setSelectionRange(end, end);
      }
    }
    completeInspect(inspectRequest.nonce);
  }, [open, inspectRequest, nodeId, completeInspect]);

  const edit = (next: CardDraftFields) => {
    setDraft(next);
    let entry = getLiveCardDraft(card.id, updateCard);
    if (!entry) {
      entry = {
        cardId: card.id,
        updateCard,
        revision: 0,
        draft: next,
        pending: null,
        inFlight: null,
        timer: null,
        status: 'saving',
        onStatus: onSaveStatus,
      };
      cardDrafts.set(card.id, entry);
      syncGlobalDraftHooks();
    }
    entry.revision += 1;
    entry.draft = next;
    entry.onStatus = onSaveStatus;
    entry.status = 'saving';
    entry.pending = {
      revision: entry.revision,
      patch: {
        title: next.title.trim() || card.title,
        markdownNotes: next.notes,
        tags: parseTags(next.tags),
      },
    };
    onSaveStatus(card.id, 'saving');
    clearEntryTimer(entry);
    entry.timer = window.setTimeout(() => {
      const current = cardDrafts.get(card.id);
      if (current) current.timer = null;
      void commitCardDraft(card.id);
    }, CARD_SAVE_DEBOUNCE_MS);
  };

  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copiedTimerRef = useRef<number | null>(null);
  const copyRequestIdRef = useRef(0);
  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    },
    [],
  );

  const handleCopyMarkdown = async () => {
    const requestId = ++copyRequestIdRef.current;
    const markdown = formatCardMarkdown(
      {
        title: draft.title.trim() || card.title,
        markdownNotes: draft.notes,
        tags: parseTags(draft.tags),
        annotationIds: card.annotationIds,
      },
      {
        annotations,
        documents,
        nodeId,
        nodes,
        edges,
        cards,
        isNeedsReview: (annotation) =>
          isAnnotationNeedsReview(annotation, documents, anchorVerificationByDocumentId),
      },
    );
    const ok = await copyTextToClipboard(markdown);
    if (!mountedRef.current || requestId !== copyRequestIdRef.current) return;
    setCopyStatus(ok ? 'copied' : 'failed');
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(
      () => {
        copiedTimerRef.current = null;
        if (mountedRef.current && requestId === copyRequestIdRef.current) {
          setCopyStatus('idle');
        }
      },
      ok ? 1500 : 2500,
    );
  };

  const excerpts = card.annotationIds
    .map((id) => annotations.find((annotation) => annotation.id === id))
    .filter((annotation) => annotation !== undefined);
  const showSourceRemoved = isSourceRemovedCard(card);

  return (
    <div className="flex flex-1 flex-col gap-4 p-4">
      <label className="flex flex-col gap-1.5 text-sm font-medium">
        Title
        <Input
          ref={titleRef}
          value={draft.title}
          onChange={(event) => edit({ ...draft, title: event.target.value })}
          onBlur={() => void commit()}
        />
      </label>
      <label className="flex flex-col gap-1.5 text-sm font-medium">
        Notes
        <Textarea
          ref={notesRef}
          value={draft.notes}
          placeholder="Write in Markdown…"
          onChange={(event) => edit({ ...draft, notes: event.target.value })}
          onBlur={() => void commit()}
        />
      </label>
      <label className="flex flex-col gap-1.5 text-sm font-medium">
        Tags
        <Input
          value={draft.tags}
          placeholder="comma, separated"
          onChange={(event) => edit({ ...draft, tags: event.target.value })}
          onBlur={() => void commit()}
        />
      </label>
      {(excerpts.length > 0 || showSourceRemoved) && (
        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">Excerpts</h3>
          {showSourceRemoved && (
            <p data-testid="inspector-source-removed" className="text-xs text-muted-foreground">
              Source removed. The highlight this card came from was deleted; its notes and tags are
              kept.
            </p>
          )}
          {excerpts.map((annotation) => {
            const sourceLabel = formatAnnotationSource(annotation, documents);
            const excerptNeedsReview = isAnnotationNeedsReview(
              annotation,
              documents,
              anchorVerificationByDocumentId,
            );
            return (
              <div
                key={annotation.id}
                data-testid="inspector-excerpt-row"
                className="flex items-start gap-1.5 rounded-md bg-muted p-2"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  {(sourceLabel || excerptNeedsReview) && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {sourceLabel && (
                        <p
                          data-testid="inspector-excerpt-source"
                          className="text-[11px] leading-snug break-words text-muted-foreground"
                        >
                          {sourceLabel}
                        </p>
                      )}
                      {excerptNeedsReview && (
                        <span
                          data-testid="inspector-excerpt-needs-review"
                          className="rounded border border-destructive/40 bg-background px-1.5 py-0.5 text-[10px] font-medium text-destructive"
                        >
                          Needs review
                        </span>
                      )}
                    </div>
                  )}
                  {annotation.excerptImagePath ? (
                    <ExcerptImage annotation={annotation} />
                  ) : (
                    <p className="text-xs break-words">{annotation.excerptText}</p>
                  )}
                  {excerptNeedsReview && (
                    <p className="text-[11px] text-muted-foreground">
                      This passage changed when the file was updated.
                    </p>
                  )}
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={
                    sourceLabel ? `Jump to this excerpt (${sourceLabel})` : 'Jump to this excerpt'
                  }
                  className="size-6 shrink-0"
                  onClick={() => jumpToNode(nodeId, annotation.id)}
                >
                  <Link2 />
                </Button>
              </div>
            );
          })}
        </div>
      )}
      <div className="mt-auto flex flex-col gap-1 border-t pt-3">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="inspector-copy-markdown-button"
          className={
            copyStatus === 'failed'
              ? 'w-full justify-start text-destructive hover:text-destructive'
              : 'w-full justify-start'
          }
          onClick={() => void handleCopyMarkdown()}
        >
          {copyStatus === 'copied' ? <Check /> : <Copy />}
          {copyStatus === 'copied'
            ? 'Copied Markdown'
            : copyStatus === 'failed'
              ? 'Copy failed'
              : 'Copy as Markdown'}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          title={commandTooltip('Delete Card', 'edit.deleteCard')}
          className="w-full justify-start text-destructive hover:bg-destructive/10 hover:text-destructive"
          onClick={() => {
            void commit();
            runCommand('edit.deleteCard', 'toolbar');
          }}
        >
          <Trash2 />
          Delete Card
        </Button>
      </div>
    </div>
  );
}
