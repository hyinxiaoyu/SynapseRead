import {
  Check,
  ChevronDown,
  Copy,
  Link2,
  Network,
  Pencil,
  Quote,
  RefreshCw,
  StickyNote,
  Undo2,
} from 'lucide-react';
import {
  Fragment,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import { Button } from '@/components/ui/button';
import { commandDefinition, commandTooltip, formatShortcut } from '@/features/commands/commands';
import { useCommands } from '@/features/commands/registry';
import { excerptActionLabel } from '@/features/mindmap/nestingLabel';
import { CardSourceDeleteConfirm } from '@/features/reader/CardSourceDeleteConfirm';
import {
  formatShortDate,
  NavigatorEmptyState,
  RowDeleteButton,
  rowClassName,
} from '@/features/reader/navigator/parts';
import { isDeleteKey, useRovingList } from '@/features/reader/navigator/useRovingList';
import { useMarkupDefaults, writeMarkupDefaults } from '@/features/reader/markup/markupDefaults';
import { NoteEditor } from '@/features/reader/markup/NoteEditor';
import { ANNOTATION_COLORS } from '@/features/reader/markup/palette';
import { copyTextToClipboard, formatHighlightsMarkdown } from '@/lib/markdownExport';
import { cn } from '@/lib/utils';
import {
  type Annotation,
  annotationHasNote,
  type AnnotationPatch,
  type AnnotationStyle,
  type CreateAnnotationOptions,
  type ReaderHighlight,
  type ReaderSelection,
  type ReanchorSuggestion,
} from '@/types/domain';

/** `Yellow`, or the hex value for a color outside the palette (an imported note). */
export function annotationColorName(color: string): string {
  return ANNOTATION_COLORS.find(({ value }) => value === color)?.label ?? color;
}

export function formatAnnotationLocation(annotation: Annotation): string {
  const { anchor } = annotation;
  switch (anchor.format) {
    case 'pdf': {
      const spans = anchor.pageSpans;
      if (spans && spans.length > 1) {
        const firstPage = (spans[0]?.pageIndex ?? anchor.pageIndex) + 1;
        const lastPage = (spans.at(-1)?.pageIndex ?? anchor.pageIndex) + 1;
        return `Pages ${firstPage}–${lastPage}`;
      }
      return `Page ${anchor.pageIndex + 1}`;
    }
    case 'epub':
      return anchor.chapterHref;
    case 'txt':
      return `Line ${anchor.lineIndex + 1}`;
    case 'md':
      return anchor.astNodeId;
  }
}

export interface AnnotationsController {
  annotations: readonly Annotation[];
  /** Human-facing document title used when copying highlights as Markdown (#187). */
  documentTitle?: string | undefined;
  /** The last color used, which ⇧⌘H and highlight mode apply. */
  activeColor: string;
  activeStyle: AnnotationStyle;
  /** Preview's sticky highlight mode: every new selection is highlighted. */
  highlightMode: boolean;
  draftNoteOpen: boolean;
  draftNote: string;
  canUndoDelete: boolean;
  setActiveColor: (color: string) => void;
  setActiveStyle: (style: AnnotationStyle) => void;
  /** Sets both defaults in one write, so readers re-render once. */
  setActiveMarkup: (markup: { color: string; style: AnnotationStyle }) => void;
  toggleHighlightMode: () => void;
  setDraftNote: (value: string) => void;
  toggleDraftNote: () => void;
  openDraftNote: () => void;
  closeDraftNote: () => void;
  /** Marks the selection; the color and style become the new defaults. */
  createHighlight: (options?: { color?: string; style?: AnnotationStyle }) => void;
  submitNoteSelection: () => void;
  selectAnnotation: (annotation: Annotation) => void;
  updateAnnotation: (annotationId: string, patch: AnnotationPatch) => void | Promise<boolean>;
  deleteAnnotation: (annotationId: string) => void;
  undoDelete: () => void;
  isAnnotationStale: (annotation: Annotation) => boolean;
  /** The file changed and this highlight's passage no longer matches its saved text (#181). */
  isAnnotationNeedsReview?: (annotation: Annotation) => boolean;
  /** Candidate location found in the updated file for a highlight needing review (#181). */
  getReanchorSuggestion?: (annotation: Annotation) => ReanchorSuggestion | null;
  /** Re-anchors a mismatched highlight to the suggested location (#181). */
  reanchorAnnotation?:
    ((annotationId: string, suggestion: ReanchorSuggestion) => void | Promise<boolean>) | undefined;
  /** The annotation is a MindMap card's source, so deleting it asks first. */
  isCardSource?: (annotationId: string) => boolean;
  /** The annotation is currently being sent to the MindMap, so deleting it is held off (#124). */
  isExcerptingAnnotation?: (annotationId: string) => boolean;
  /** Sends an existing highlight or underline to the MindMap without duplicating it (#124). */
  excerptAnnotation?: ((annotationId: string) => void) | undefined;
  /** Opens the MindMap and reveals the card backed by this annotation (#124). */
  showAnnotationCard?: ((annotationId: string) => void) | undefined;
  /** False while an excerpt write is in flight. */
  canExcerpt?: boolean | undefined;
  /** Title of the active MindMap nesting target, or `null` for a new root (#127). */
  excerptTargetTitle?: string | null | undefined;
}

export interface UseAnnotationsOptions {
  documentId: string;
  documentTitle?: string | undefined;
  documentFileHash?: string | undefined;
  selection?: ReaderSelection | null | undefined;
  annotations?: readonly Annotation[] | undefined;
  onCreateAnnotation?: ((options?: CreateAnnotationOptions) => void) | undefined;
  onUpdateAnnotation?:
    ((annotationId: string, patch: AnnotationPatch) => void | Promise<boolean>) | undefined;
  onDeleteAnnotation?: ((annotationId: string) => void) | undefined;
  canUndoAnnotationDelete?: boolean | undefined;
  onUndoAnnotationDelete?: (() => void) | undefined;
  cardSourceAnnotationIds?: ReadonlySet<string> | undefined;
  excerptingAnnotationIds?: ReadonlySet<string> | undefined;
  onExcerptAnnotation?: ((annotationId: string) => void) | undefined;
  onShowAnnotationCard?: ((annotationId: string) => void) | undefined;
  canExcerpt?: boolean | undefined;
  excerptTargetTitle?: string | null | undefined;
  isStaleAnnotation?: (annotation: Annotation) => boolean;
  isNeedsReviewAnnotation?: (annotation: Annotation) => boolean;
  getReanchorSuggestion?: (annotation: Annotation) => ReanchorSuggestion | null;
  onReanchorAnnotation?:
    ((annotationId: string, suggestion: ReanchorSuggestion) => void | Promise<boolean>) | undefined;
  onSelectAnnotation: (annotation: Annotation) => void;
}

/**
 * Stable identity for the selection a draft note was typed for, so abandoning
 * or changing the selection can never carry a draft onto another passage (#198).
 */
function selectionDraftKey(selection: ReaderSelection | null | undefined): string | null {
  if (!selection || selection.text === null) return null;
  return JSON.stringify([selection.documentId, selection.anchor, selection.text]);
}

export function useAnnotationsController({
  documentId,
  documentTitle,
  documentFileHash,
  selection,
  annotations,
  onCreateAnnotation,
  onUpdateAnnotation,
  onDeleteAnnotation,
  canUndoAnnotationDelete,
  onUndoAnnotationDelete,
  cardSourceAnnotationIds,
  excerptingAnnotationIds,
  onExcerptAnnotation,
  onShowAnnotationCard,
  canExcerpt,
  excerptTargetTitle,
  isStaleAnnotation,
  isNeedsReviewAnnotation,
  getReanchorSuggestion,
  onReanchorAnnotation,
  onSelectAnnotation,
}: UseAnnotationsOptions): AnnotationsController {
  // The last color and style carry over between documents, open tabs, and launches.
  const { color: activeColor, style: activeStyle } = useMarkupDefaults();
  const setActiveColor = (color: string) => writeMarkupDefaults({ color });
  const setActiveStyle = (style: AnnotationStyle) => writeMarkupDefaults({ style });
  const setActiveMarkup = (markup: { color: string; style: AnnotationStyle }) =>
    writeMarkupDefaults(markup);
  const [highlightMode, setHighlightMode] = useState(false);
  const [draftNoteOpen, setDraftNoteOpen] = useState(false);
  const [draftNote, setDraftNote] = useState('');
  const currentSelectionKey = selectionDraftKey(selection);
  const [draftNoteForKey, setDraftNoteForKey] = useState<string | null>(currentSelectionKey);
  if (draftNoteForKey !== currentSelectionKey) {
    setDraftNoteForKey(currentSelectionKey);
    if (draftNote !== '') setDraftNote('');
    if (draftNoteOpen) setDraftNoteOpen(false);
  }
  const effectiveDraftNote = draftNoteForKey === currentSelectionKey ? draftNote : '';
  const effectiveDraftNoteOpen = draftNoteForKey === currentSelectionKey ? draftNoteOpen : false;
  const [localAnnotations, setLocalAnnotations] = useState<Annotation[]>([]);
  const [localDeleted, setLocalDeleted] = useState<Annotation[]>([]);

  const effectiveAnnotations = annotations ?? localAnnotations;
  const effectiveCanUndo =
    canUndoAnnotationDelete !== undefined ? canUndoAnnotationDelete : localDeleted.length > 0;

  const createWithOptions = (
    options: Required<Pick<CreateAnnotationOptions, 'color' | 'style'>> & {
      note?: string;
    },
  ) => {
    const { color, style } = options;
    const note = options.note?.trim() || null;
    if (onCreateAnnotation) {
      onCreateAnnotation({ color, style, ...(note ? { note } : {}) });
      return;
    }
    if (!selection || selection.documentId !== documentId) return;
    setLocalAnnotations((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        documentId,
        notebookId: 'local-notebook',
        anchor: selection.anchor,
        excerptText: selection.text,
        excerptImagePath: null,
        note,
        color,
        style,
        locationLabel: selection.locationLabel ?? null,
        sourceFileHash: selection.sourceFileHash ?? documentFileHash ?? null,
        createdAt: new Date().toISOString(),
      },
    ]);
  };

  const createHighlight = (options?: { color?: string; style?: AnnotationStyle }) => {
    const color = options?.color ?? activeColor;
    const style = options?.style ?? activeStyle;
    setActiveMarkup({ color, style });
    setDraftNote('');
    setDraftNoteOpen(false);
    createWithOptions({ color, style });
  };

  const submitNoteSelection = () => {
    createWithOptions({ color: activeColor, style: activeStyle, note: effectiveDraftNote });
    setDraftNote('');
    setDraftNoteOpen(false);
  };

  const updateAnnotation = (annotationId: string, patch: AnnotationPatch) => {
    if (onUpdateAnnotation) {
      return onUpdateAnnotation(annotationId, patch);
    }
    setLocalAnnotations((prev) =>
      prev.map((candidate) =>
        candidate.id === annotationId
          ? {
              ...candidate,
              note: patch.note !== null ? patch.note.trim() || null : (candidate.note ?? null),
              color: patch.color !== null ? patch.color : candidate.color,
              style: patch.style ?? candidate.style,
            }
          : candidate,
      ),
    );
  };

  const deleteAnnotation = (annotationId: string) => {
    if (onDeleteAnnotation) {
      onDeleteAnnotation(annotationId);
      return;
    }
    const target = localAnnotations.find((candidate) => candidate.id === annotationId);
    if (!target) return;
    setLocalAnnotations((prev) => prev.filter((candidate) => candidate.id !== annotationId));
    setLocalDeleted((prev) => [...prev, target]);
  };

  const undoDelete = () => {
    if (onUndoAnnotationDelete) {
      onUndoAnnotationDelete();
      return;
    }
    const last = localDeleted.at(-1);
    if (!last) return;
    setLocalDeleted((prev) => prev.slice(0, -1));
    setLocalAnnotations((prev) => [...prev, last]);
  };

  return {
    annotations: effectiveAnnotations,
    documentTitle,
    activeColor,
    activeStyle,
    highlightMode,
    draftNoteOpen: effectiveDraftNoteOpen,
    draftNote: effectiveDraftNote,
    canUndoDelete: effectiveCanUndo,
    setActiveColor,
    setActiveStyle,
    setActiveMarkup,
    toggleHighlightMode: () => setHighlightMode((current) => !current),
    setDraftNote,
    toggleDraftNote: () => {
      if (effectiveDraftNoteOpen) {
        setDraftNote('');
        setDraftNoteOpen(false);
      } else {
        setDraftNoteOpen(true);
      }
    },
    openDraftNote: () => setDraftNoteOpen(true),
    closeDraftNote: () => {
      setDraftNote('');
      setDraftNoteOpen(false);
    },
    createHighlight,
    submitNoteSelection,
    selectAnnotation: onSelectAnnotation,
    updateAnnotation,
    deleteAnnotation,
    undoDelete,
    isAnnotationStale: (annotation) => (isStaleAnnotation ? isStaleAnnotation(annotation) : false),
    isAnnotationNeedsReview: (annotation) =>
      isNeedsReviewAnnotation ? isNeedsReviewAnnotation(annotation) : false,
    getReanchorSuggestion: (annotation) =>
      getReanchorSuggestion ? getReanchorSuggestion(annotation) : null,
    reanchorAnnotation: onReanchorAnnotation,
    isCardSource: (annotationId) => cardSourceAnnotationIds?.has(annotationId) ?? false,
    isExcerptingAnnotation: (annotationId) => excerptingAnnotationIds?.has(annotationId) ?? false,
    excerptAnnotation: onExcerptAnnotation,
    showAnnotationCard: onShowAnnotationCard,
    canExcerpt,
    excerptTargetTitle,
  };
}

/** The highlights an annotation list paints, for a viewer with no store behind it. */
export function localHighlights(annotations: readonly Annotation[]): ReaderHighlight[] {
  return annotations.map((annotation) => ({
    annotationId: annotation.id,
    anchor: annotation.anchor,
    color: annotation.color,
    style: annotation.style,
    hasNote: annotationHasNote(annotation),
  }));
}

/** A 28 px target around a 20 px swatch (WCAG 2.2 target size, HIG minimum). */
export const COLOR_TARGET_CLASS =
  'flex size-7 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring';

/** A highlight color swatch; the check mark shows the choice without relying on hue. */
export function ColorDot({
  color,
  selected,
  className,
}: {
  color: string;
  selected: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex size-5 items-center justify-center rounded-full border border-black/25 text-black/75',
        selected && 'ring-2 ring-foreground ring-offset-1 ring-offset-background',
        className,
      )}
      style={{ backgroundColor: color }}
    >
      {selected && <Check className="size-3" strokeWidth={3} />}
    </span>
  );
}

function shortcutOf(id: 'edit.highlight' | 'edit.undoDelete'): string {
  const { shortcut } = commandDefinition(id);
  return shortcut ? formatShortcut(shortcut) : '';
}

/** Where an annotation sits, for grouping and ordering the list. */
export interface AnnotationPlacement {
  /** The chapter or section heading; omitted for formats without chapters. */
  group?: string;
  /** Document order; lower comes first. */
  order: number;
  /** What the row names its place as, in place of the format's default (a file name). */
  label?: string;
}

/** Whether an element's text is cut off by its line clamp. */
function isClamped(element: HTMLElement | null): boolean {
  return element !== null && element.scrollHeight > element.clientHeight + 1;
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

interface AnnotationRowActions {
  triggerExcerpt: () => void;
  triggerShowCard: () => void;
}

function AnnotationRow({
  annotation,
  locationLabel,
  linkedToCard,
  stale,
  needsReview = false,
  reanchorSuggestion = null,
  onReanchor,
  deletingDisabled = false,
  tabIndex,
  onFocus,
  onFocusWithin,
  onKeyDown,
  onSelect,
  onExcerpt,
  canExcerpt = true,
  excerptLabel,
  onShowCard,
  onUpdate,
  onDelete,
  confirmingDelete,
  onConfirmDelete,
  onCancelDelete,
  registerRowActions,
  onQueuedExcerptChange,
}: {
  annotation: Annotation;
  locationLabel: string;
  linkedToCard: boolean;
  stale: boolean;
  needsReview?: boolean;
  reanchorSuggestion?: ReanchorSuggestion | null;
  onReanchor?: ((suggestion: ReanchorSuggestion) => void | Promise<boolean>) | undefined;
  deletingDisabled?: boolean;
  tabIndex: number;
  onFocus: () => void;
  onFocusWithin: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  onSelect: () => void;
  onExcerpt?: (() => void) | undefined;
  canExcerpt?: boolean | undefined;
  excerptLabel: string;
  onShowCard?: (() => void) | undefined;
  onUpdate: (patch: AnnotationPatch) => void | Promise<boolean>;
  onDelete: (from: HTMLElement) => void;
  /** Deleting this card's source is waiting for the reader to confirm. */
  confirmingDelete: boolean;
  onConfirmDelete: (from: HTMLElement) => void;
  onCancelDelete: () => void;
  registerRowActions: (annotationId: string, actions: AnnotationRowActions | null) => void;
  onQueuedExcerptChange: (annotationId: string, queued: boolean) => void;
}) {
  const [editing, setEditing] = useState(false);
  const rowRef = useRef<HTMLLIElement>(null);
  const noteFieldRef = useRef<HTMLTextAreaElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [clamped, setClamped] = useState(false);
  const [noteDraft, setNoteDraft] = useState(annotation.note ?? '');
  const [prevPropNote, setPrevPropNote] = useState(annotation.note ?? '');
  const [draftDirty, setDraftDirty] = useState(false);
  const [savingNote, setSavingNote] = useState<{ draft: string } | null>(null);
  const [failedNoteDraft, setFailedNoteDraft] = useState<string | null>(null);
  const [unsavedNoteWarning, setUnsavedNoteWarning] = useState(false);
  const [reanchoring, setReanchoring] = useState(false);
  const suggestionKey =
    needsReview && reanchorSuggestion && !reanchorSuggestion.exact
      ? `${reanchorSuggestion.matchedText}\0${JSON.stringify(reanchorSuggestion.anchor)}`
      : null;
  const [confirmingSuggestionKey, setConfirmingSuggestionKey] = useState<string | null>(null);
  const confirmingApproximateReanchor =
    suggestionKey !== null && confirmingSuggestionKey === suggestionKey;

  // Keep an untouched sidebar editor in sync with updates saved elsewhere (e.g., the popover),
  // while preserving local edits or failed drafts until saved or cancelled (#124).
  if ((annotation.note ?? '') !== prevPropNote) {
    setPrevPropNote(annotation.note ?? '');
    if (!draftDirty && savingNote === null && failedNoteDraft === null) {
      setNoteDraft(annotation.note ?? '');
    }
  }

  // Offer More only where the clamp actually hides text, at the sidebar's width.
  const excerptRef = useRef<HTMLSpanElement>(null);
  const noteRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    // The editor hides the note preview, so a measurement now would miss it. The
    // effect runs again when the editor closes and the preview is back.
    if (expanded || editing) return;
    const measure = () => setClamped(isClamped(excerptRef.current) || isClamped(noteRef.current));
    measure();
    if (typeof ResizeObserver === 'undefined' || !excerptRef.current) return;
    const observer = new ResizeObserver(measure);
    observer.observe(excerptRef.current);
    if (noteRef.current) observer.observe(noteRef.current);
    return () => observer.disconnect();
  }, [expanded, editing, annotation.excerptText, annotation.note]);

  // Set by Save, ⌘↩, Esc, and Cancel as the editor closes so a trailing blur
  // neither saves a discarded draft nor saves a confirmed draft twice.
  const closing = useRef(false);
  const mountedRef = useRef(true);
  const saveSeqRef = useRef(0);
  const latestNoteDraftRef = useRef(noteDraft);
  const draftDirtyRef = useRef(draftDirty);
  const failedNoteDraftRef = useRef<string | null>(failedNoteDraft);
  const pendingSaveRef = useRef<{
    seq: number;
    draft: string;
    closeOnSuccess: boolean;
    queuedAction: 'excerpt' | 'show' | null;
  } | null>(null);
  const latestCallbacksRef = useRef({
    onExcerpt,
    onShowCard,
    onQueuedExcerptChange,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingSaveRef.current = null;
      latestCallbacksRef.current.onQueuedExcerptChange(annotation.id, false);
    };
  }, [annotation.id]);
  useEffect(() => {
    latestNoteDraftRef.current = noteDraft;
    draftDirtyRef.current = draftDirty;
    failedNoteDraftRef.current = failedNoteDraft;
    latestCallbacksRef.current = {
      onExcerpt,
      onShowCard,
      onQueuedExcerptChange,
    };
  });

  // Track both in-flight saves (explicit Save and blur auto-save) and failed drafts so
  // clicking Excerpt/Show or pressing ⇧⌘E never creates a card with a stale note (#124).
  const committedNote = savingNote !== null ? savingNote.draft : (annotation.note ?? '');
  const isSavingCurrentDraft = savingNote !== null && savingNote.draft.trim() === noteDraft.trim();
  const hasUnsavedNoteChanges =
    (editing || failedNoteDraft !== null) &&
    !isSavingCurrentDraft &&
    noteDraft.trim() !== committedNote.trim();
  if (!hasUnsavedNoteChanges && unsavedNoteWarning) {
    setUnsavedNoteWarning(false);
  }

  const closeEditor = () => {
    const returnFocus = Boolean(
      rowRef.current &&
      document.activeElement instanceof Node &&
      rowRef.current.contains(document.activeElement),
    );
    closing.current = true;
    setEditing(false);
    setUnsavedNoteWarning(false);
    if (returnFocus) {
      rowRef.current?.querySelector<HTMLElement>('[data-testid="annotation-jump-button"]')?.focus();
    }
  };

  const cancelEdit = () => {
    pendingSaveRef.current = null;
    failedNoteDraftRef.current = null;
    draftDirtyRef.current = false;
    setSavingNote(null);
    setFailedNoteDraft(null);
    setDraftDirty(false);
    onQueuedExcerptChange(annotation.id, false);
    const savedNote = annotation.note ?? '';
    latestNoteDraftRef.current = savedNote;
    setNoteDraft(savedNote);
    closeEditor();
  };

  const saveNote = ({
    closeOnSuccess,
    fromBlur = false,
  }: {
    closeOnSuccess: boolean;
    fromBlur?: boolean;
  }) => {
    if (fromBlur && (closing.current || !draftDirtyRef.current)) return;
    const trimmed = latestNoteDraftRef.current.trim();
    const existing = pendingSaveRef.current;
    if (existing && existing.draft === trimmed) {
      if (closeOnSuccess) existing.closeOnSuccess = true;
      return;
    }
    if (fromBlur && failedNoteDraftRef.current !== null && failedNoteDraftRef.current === trimmed) {
      return;
    }
    const committed = existing ? existing.draft : (annotation.note?.trim() ?? '');
    if (trimmed === committed) {
      draftDirtyRef.current = false;
      setDraftDirty(false);
      if (closeOnSuccess) {
        failedNoteDraftRef.current = null;
        setFailedNoteDraft(null);
        closeEditor();
      }
      return;
    }
    failedNoteDraftRef.current = null;
    setFailedNoteDraft(null);
    setUnsavedNoteWarning(false);
    const result = onUpdate({ note: trimmed, color: null });
    if (!isPromiseLike<boolean>(result)) {
      draftDirtyRef.current = false;
      setDraftDirty(false);
      if (closeOnSuccess) closeEditor();
      return;
    }
    const seq = (saveSeqRef.current += 1);
    const entry = {
      seq,
      draft: trimmed,
      closeOnSuccess,
      queuedAction: null as 'excerpt' | 'show' | null,
    };
    pendingSaveRef.current = entry;
    setSavingNote({ draft: trimmed });
    onQueuedExcerptChange(annotation.id, false);
    void result.then(
      (saved) => {
        if (!mountedRef.current) return;
        const isCurrent = pendingSaveRef.current?.seq === seq;
        if (isCurrent) {
          pendingSaveRef.current = null;
          setSavingNote(null);
          latestCallbacksRef.current.onQueuedExcerptChange(annotation.id, false);
        }
        if (!isCurrent) return;
        if (saved) {
          failedNoteDraftRef.current = null;
          setFailedNoteDraft(null);
          if (latestNoteDraftRef.current.trim() === trimmed) {
            draftDirtyRef.current = false;
            setDraftDirty(false);
            if (entry.closeOnSuccess || entry.queuedAction !== null) {
              closeEditor();
            }
            if (entry.queuedAction === 'excerpt') {
              latestCallbacksRef.current.onExcerpt?.();
            } else if (entry.queuedAction === 'show') {
              latestCallbacksRef.current.onShowCard?.();
            }
          }
          return;
        }
        // Save failed: keep the editor and draft intact so the user can retry (#124).
        closing.current = false;
        failedNoteDraftRef.current = trimmed;
        setFailedNoteDraft(trimmed);
        setEditing(true);
        if (entry.closeOnSuccess || entry.queuedAction !== null) {
          noteFieldRef.current?.focus();
        }
      },
      () => {
        if (!mountedRef.current) return;
        if (pendingSaveRef.current?.seq === seq) {
          pendingSaveRef.current = null;
          setSavingNote(null);
          latestCallbacksRef.current.onQueuedExcerptChange(annotation.id, false);
          closing.current = false;
          failedNoteDraftRef.current = trimmed;
          setFailedNoteDraft(trimmed);
          setEditing(true);
          if (entry.closeOnSuccess || entry.queuedAction !== null) {
            noteFieldRef.current?.focus();
          }
        }
      },
    );
  };

  const guardUnsavedNote = (): boolean => {
    const draft = latestNoteDraftRef.current.trim();
    const pending = pendingSaveRef.current;
    if (pending) {
      if (draft === pending.draft) return false;
      closing.current = false;
      setEditing(true);
      setUnsavedNoteWarning(true);
      noteFieldRef.current?.focus();
      return true;
    }
    if (!editing && failedNoteDraftRef.current === null) return false;
    if (draft === (annotation.note ?? '').trim()) return false;
    closing.current = false;
    setEditing(true);
    setUnsavedNoteWarning(true);
    noteFieldRef.current?.focus();
    return true;
  };

  const triggerExcerpt = () => {
    if (!onExcerpt || !canExcerpt) return;
    if (guardUnsavedNote()) return;
    const pending = pendingSaveRef.current;
    if (pending && pending.draft === latestNoteDraftRef.current.trim()) {
      pending.queuedAction = 'excerpt';
      onQueuedExcerptChange(annotation.id, true);
      return;
    }
    onExcerpt();
  };

  const triggerShowCard = () => {
    if (!onShowCard) return;
    if (guardUnsavedNote()) return;
    const pending = pendingSaveRef.current;
    if (pending && pending.draft === latestNoteDraftRef.current.trim()) {
      pending.queuedAction = 'show';
      onQueuedExcerptChange(annotation.id, true);
      return;
    }
    onShowCard();
  };

  const rowActionsRef = useRef<AnnotationRowActions>({ triggerExcerpt, triggerShowCard });
  useEffect(() => {
    rowActionsRef.current = { triggerExcerpt, triggerShowCard };
  });
  useEffect(() => {
    registerRowActions(annotation.id, {
      triggerExcerpt: () => rowActionsRef.current.triggerExcerpt(),
      triggerShowCard: () => rowActionsRef.current.triggerShowCard(),
    });
    return () => registerRowActions(annotation.id, null);
  }, [annotation.id, registerRowActions]);

  const date = formatShortDate(annotation.createdAt);
  const canExpand = expanded || clamped;

  return (
    <li
      ref={rowRef}
      data-testid="annotation-item"
      data-annotation-row-id={annotation.id}
      data-expanded={expanded ? 'true' : undefined}
      onFocus={onFocusWithin}
      className="group/row flex flex-col"
    >
      <div className="flex items-start gap-0.5">
        <div className="flex min-w-0 flex-1 flex-col">
          <button
            type="button"
            data-roving-row=""
            data-testid="annotation-jump-button"
            tabIndex={tabIndex}
            aria-keyshortcuts={canExpand ? 'Backspace ArrowRight ArrowLeft' : 'Backspace'}
            onFocus={onFocus}
            onKeyDown={(event) => {
              // → and ← open and close a long row in place, as in a disclosure tree.
              if (canExpand && !event.metaKey && !event.ctrlKey && !event.altKey) {
                if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
                  event.preventDefault();
                  setExpanded(event.key === 'ArrowRight');
                  return;
                }
              }
              onKeyDown(event);
            }}
            onClick={onSelect}
            className={cn(rowClassName(false), linkedToCard && 'pb-0.5')}
          >
            <span className="flex items-start gap-2">
              <span
                aria-hidden="true"
                data-testid="annotation-color-chip"
                className="mt-1 inline-block size-2.5 shrink-0 rounded-full border border-black/20"
                style={{ backgroundColor: annotation.color }}
              />
              <span
                ref={excerptRef}
                data-testid="annotation-excerpt"
                className={cn('min-w-0 break-words', !expanded && 'line-clamp-3')}
              >
                {annotation.excerptText ??
                  (annotation.excerptImagePath ? 'Captured image excerpt' : 'Note')}
              </span>
            </span>
            {annotationHasNote(annotation) && !editing && (
              <span
                ref={noteRef}
                data-testid="annotation-note-preview"
                className={cn(
                  'ml-4.5 border-l-2 pl-2 text-xs break-words whitespace-pre-wrap text-muted-foreground italic',
                  !expanded && 'line-clamp-2',
                )}
              >
                {annotation.note}
              </span>
            )}
            {!linkedToCard && (
              <span className="ml-4.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground">
                <span data-testid="annotation-location">{locationLabel}</span>
                {date && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span data-testid="annotation-date">{date}</span>
                  </>
                )}
                {needsReview ? (
                  <span
                    data-testid="annotation-needs-review"
                    className="rounded border border-destructive/40 bg-background px-1.5 text-[10px] font-medium text-destructive"
                  >
                    Needs review
                  </span>
                ) : (
                  stale && (
                    <span
                      data-testid="annotation-stale"
                      className="rounded border border-destructive/40 bg-background px-1.5 text-[10px] font-medium text-destructive"
                    >
                      Stale
                    </span>
                  )
                )}
              </span>
            )}
          </button>
          {linkedToCard && (
            // Kept outside the jump button so the interactive In MindMap badge is a real
            // button without nesting interactive elements (#124).
            <div className="ml-6.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pr-2 pb-1 text-[11px] text-muted-foreground">
              <span data-testid="annotation-location">{locationLabel}</span>
              {date && (
                <>
                  <span aria-hidden="true">·</span>
                  <span data-testid="annotation-date">{date}</span>
                </>
              )}
              <button
                type="button"
                tabIndex={-1}
                aria-label={`Show in MindMap for annotation at ${locationLabel}`}
                title="Show in MindMap"
                data-testid="annotation-card-badge"
                disabled={!onShowCard}
                onClick={triggerShowCard}
                className="inline-flex cursor-pointer items-center gap-0.5 rounded bg-secondary px-1.5 text-[10px] font-medium text-secondary-foreground outline-none hover:bg-secondary/80 focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-secondary"
              >
                <Link2 aria-hidden="true" className="size-2.5" />
                In MindMap
              </button>
              {needsReview ? (
                <span
                  data-testid="annotation-needs-review"
                  className="rounded border border-destructive/40 bg-background px-1.5 text-[10px] font-medium text-destructive"
                >
                  Needs review
                </span>
              ) : (
                stale && (
                  <span
                    data-testid="annotation-stale"
                    className="rounded border border-destructive/40 bg-background px-1.5 text-[10px] font-medium text-destructive"
                  >
                    Stale
                  </span>
                )
              )}
            </div>
          )}
          {needsReview && reanchorSuggestion && onReanchor && (
            <div className="ml-6.5 pb-1 pr-2">
              {reanchorSuggestion.exact ? (
                <button
                  type="button"
                  tabIndex={-1}
                  disabled={reanchoring}
                  data-testid="annotation-reanchor-button"
                  onClick={() => {
                    if (reanchoring) return;
                    const result = onReanchor(reanchorSuggestion);
                    if (isPromiseLike<boolean>(result)) {
                      setReanchoring(true);
                      void result.then(
                        () => {
                          if (mountedRef.current) setReanchoring(false);
                        },
                        () => {
                          if (mountedRef.current) setReanchoring(false);
                        },
                      );
                    }
                  }}
                  className="inline-flex cursor-pointer items-center gap-1 rounded bg-secondary px-1.5 py-0.5 text-[11px] font-medium text-secondary-foreground outline-none hover:bg-secondary/80 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                >
                  <RefreshCw aria-hidden="true" className="size-3 shrink-0" />
                  <span>
                    Found at{' '}
                    {reanchorSuggestion.displayLocation ?? reanchorSuggestion.locationLabel} ·
                    Update highlight
                  </span>
                </button>
              ) : !confirmingApproximateReanchor ? (
                <button
                  type="button"
                  tabIndex={-1}
                  disabled={reanchoring}
                  data-testid="annotation-reanchor-review-button"
                  onClick={() => setConfirmingSuggestionKey(suggestionKey)}
                  className="inline-flex cursor-pointer items-center gap-1 rounded bg-secondary px-1.5 py-0.5 text-[11px] font-medium text-secondary-foreground outline-none hover:bg-secondary/80 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                >
                  <RefreshCw aria-hidden="true" className="size-3 shrink-0" />
                  <span>
                    Similar match at{' '}
                    {reanchorSuggestion.displayLocation ?? reanchorSuggestion.locationLabel} ·
                    Review change
                  </span>
                </button>
              ) : (
                <div
                  data-testid="annotation-reanchor-confirm"
                  className="mt-1 space-y-1.5 rounded-md border bg-muted/40 p-2 text-[11px] text-foreground"
                >
                  <p className="font-medium">
                    Text changed at{' '}
                    {reanchorSuggestion.displayLocation ?? reanchorSuggestion.locationLabel}
                  </p>
                  <div className="space-y-1 text-muted-foreground">
                    <p>
                      Saved:{' '}
                      <span data-testid="reanchor-saved-text" className="text-foreground">
                        “{annotation.excerptText}”
                      </span>
                    </p>
                    <p>
                      Updated file:{' '}
                      <span data-testid="reanchor-candidate-text" className="text-foreground">
                        “{reanchorSuggestion.matchedText}”
                      </span>
                    </p>
                  </div>
                  <p className="text-[10px] leading-snug text-muted-foreground">
                    {linkedToCard
                      ? 'Confirming moves the highlight and updates its saved excerpt to the new text. The MindMap card keeps its title and notes.'
                      : 'Confirming moves the highlight and updates its saved excerpt to the new text.'}
                  </p>
                  <div className="flex items-center gap-1.5 pt-0.5">
                    <button
                      type="button"
                      tabIndex={-1}
                      disabled={reanchoring}
                      data-testid="annotation-reanchor-confirm-button"
                      onClick={() => {
                        if (reanchoring) return;
                        const result = onReanchor(reanchorSuggestion);
                        if (isPromiseLike<boolean>(result)) {
                          setReanchoring(true);
                          void result.then(
                            (ok) => {
                              if (!mountedRef.current) return;
                              setReanchoring(false);
                              if (ok) setConfirmingSuggestionKey(null);
                            },
                            () => {
                              if (mountedRef.current) setReanchoring(false);
                            },
                          );
                        } else {
                          setConfirmingSuggestionKey(null);
                        }
                      }}
                      className="inline-flex cursor-pointer items-center gap-1 rounded bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground outline-none hover:bg-primary/90 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                    >
                      Update to new text
                    </button>
                    <button
                      type="button"
                      tabIndex={-1}
                      disabled={reanchoring}
                      data-testid="annotation-reanchor-cancel-button"
                      onClick={() => setConfirmingSuggestionKey(null)}
                      className="inline-flex cursor-pointer items-center rounded border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center pt-1">
          {canExpand && (
            <button
              type="button"
              tabIndex={-1}
              aria-label={expanded ? 'Show less' : 'Show more'}
              aria-expanded={expanded}
              title={expanded ? 'Show less (←)' : 'Show more (→)'}
              data-testid="annotation-expand-button"
              onClick={() => setExpanded((current) => !current)}
              className="flex size-6 items-center justify-center rounded text-muted-foreground outline-none hover:bg-background hover:text-foreground"
            >
              <ChevronDown
                className={cn(
                  'size-3.5 transition-transform motion-reduce:transition-none',
                  expanded && 'rotate-180',
                )}
              />
            </button>
          )}
          {!linkedToCard && onExcerpt && (
            <button
              type="button"
              tabIndex={-1}
              aria-label={`${excerptLabel} at ${locationLabel}`}
              title={
                canExcerpt
                  ? commandTooltip(excerptLabel, 'edit.excerpt')
                  : 'Saving the last excerpt…'
              }
              data-testid="annotation-excerpt-button"
              disabled={!canExcerpt}
              onClick={triggerExcerpt}
              className="flex size-6 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity outline-none group-focus-within/row:opacity-100 group-hover/row:opacity-100 hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 motion-reduce:transition-none"
            >
              <Quote aria-hidden="true" className="size-3.5" />
            </button>
          )}
          {linkedToCard && onShowCard && (
            <button
              type="button"
              tabIndex={-1}
              aria-label={`Show in MindMap at ${locationLabel}`}
              title="Show in MindMap"
              data-testid="annotation-show-card-button"
              onClick={triggerShowCard}
              className="flex size-6 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity outline-none group-focus-within/row:opacity-100 group-hover/row:opacity-100 hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            >
              <Network aria-hidden="true" className="size-3.5" />
            </button>
          )}
          <button
            type="button"
            tabIndex={-1}
            aria-label={`Edit note and color at ${locationLabel}`}
            aria-expanded={editing}
            title="Edit note and color"
            data-testid="annotation-edit-button"
            onClick={() => {
              closing.current = false;
              setEditing((current) => !current);
            }}
            className={cn(
              'flex size-6 items-center justify-center rounded text-muted-foreground transition-opacity outline-none group-focus-within/row:opacity-100 group-hover/row:opacity-100 hover:bg-background hover:text-foreground motion-reduce:transition-none',
              editing ? 'opacity-100' : 'opacity-0',
            )}
          >
            <Pencil className="size-3.5" />
          </button>
          <RowDeleteButton
            label={`Delete annotation at ${locationLabel}`}
            testId="annotation-delete-button"
            disabled={deletingDisabled}
            disabledTitle="Sending to MindMap…"
            onDelete={onDelete}
          />
        </div>
      </div>
      {confirmingDelete && (
        <CardSourceDeleteConfirm
          className="mb-1 ml-6 pr-1"
          onCancel={() => {
            onCancelDelete();
            rowRef.current
              ?.querySelector<HTMLElement>('[data-testid="annotation-jump-button"]')
              ?.focus();
          }}
          onConfirm={() => {
            const row = rowRef.current;
            if (row) onConfirmDelete(row);
          }}
        />
      )}
      {editing && (
        <div className="mb-1 ml-6 flex flex-col gap-1 pr-1">
          <div role="group" aria-label="Change highlight color" className="flex items-center">
            {ANNOTATION_COLORS.map(({ label, value }) => {
              const active = annotation.color === value;
              return (
                <button
                  key={value}
                  type="button"
                  aria-label={`Set highlight color ${label}`}
                  aria-pressed={active}
                  data-testid={`annotation-item-color-${label.toLowerCase()}`}
                  onClick={() => onUpdate({ note: null, color: value })}
                  className={COLOR_TARGET_CLASS}
                >
                  <ColorDot color={value} selected={active} />
                </button>
              );
            })}
          </div>
          {unsavedNoteWarning && (
            <p
              role="alert"
              data-testid="annotation-unsaved-note-warning"
              className="text-xs font-medium text-destructive"
            >
              Save or cancel your note changes first.
            </p>
          )}
          <NoteEditor
            value={noteDraft}
            label={`Note for annotation at ${locationLabel}`}
            formLabel="Edit note"
            testId="annotation-note-input"
            formTestId="annotation-note-form"
            saveTestId="annotation-note-save"
            fieldRef={noteFieldRef}
            autoFocus
            onChange={(value) => {
              draftDirtyRef.current = true;
              setDraftDirty(true);
              latestNoteDraftRef.current = value;
              setNoteDraft(value);
              setUnsavedNoteWarning(false);
              if (failedNoteDraftRef.current !== null) {
                failedNoteDraftRef.current = null;
                setFailedNoteDraft(null);
              }
              if (pendingSaveRef.current) {
                pendingSaveRef.current.queuedAction = null;
                onQueuedExcerptChange(annotation.id, false);
              }
            }}
            onSave={() => saveNote({ closeOnSuccess: true })}
            onCancel={cancelEdit}
            // Leaving the field keeps what was typed, so a click elsewhere loses nothing.
            onBlur={() => saveNote({ closeOnSuccess: false, fromBlur: true })}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                cancelEdit();
              }
            }}
          />
        </div>
      )}
    </li>
  );
}

/** Which rows the list shows, beyond the text filter. */
export interface AnnotationFilters {
  /** Empty shows every color. */
  colors: ReadonlySet<string>;
  noteOnly: boolean;
}

/** The annotations matching the text filter, the chosen colors, and Has Note. */
export function filterAnnotations(
  annotations: readonly Annotation[],
  text: string,
  filters: AnnotationFilters,
): Annotation[] {
  const needle = text.trim().toLowerCase();
  return annotations.filter(
    (annotation) =>
      (filters.colors.size === 0 || filters.colors.has(annotation.color)) &&
      (!filters.noteOnly || annotationHasNote(annotation)) &&
      (!needle ||
        (annotation.excerptText ?? '').toLowerCase().includes(needle) ||
        (annotation.note ?? '').toLowerCase().includes(needle)),
  );
}

function AnnotationFilterBar({
  filters,
  onChange,
}: {
  filters: AnnotationFilters;
  onChange: (filters: AnnotationFilters) => void;
}) {
  const toggleColor = (color: string) => {
    const colors = new Set(filters.colors);
    if (colors.has(color)) colors.delete(color);
    else colors.add(color);
    onChange({ ...filters, colors });
  };
  return (
    <div
      role="group"
      aria-label="Show only"
      data-testid="annotation-filters"
      className="flex shrink-0 items-center gap-0.5 border-b px-2 py-0.5"
    >
      {ANNOTATION_COLORS.map(({ label, value }) => {
        const pressed = filters.colors.has(value);
        return (
          <button
            key={value}
            type="button"
            aria-label={`Show ${label} highlights`}
            aria-pressed={pressed}
            title={`Show ${label} highlights`}
            data-testid={`annotation-filter-color-${label.toLowerCase()}`}
            onClick={() => toggleColor(value)}
            className={COLOR_TARGET_CLASS}
          >
            <ColorDot color={value} selected={pressed} className="size-4" />
          </button>
        );
      })}
      <button
        type="button"
        aria-pressed={filters.noteOnly}
        title="Show only highlights with a note"
        data-testid="annotation-filter-has-note"
        onClick={() => onChange({ ...filters, noteOnly: !filters.noteOnly })}
        className={cn(
          'ml-auto flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring',
          filters.noteOnly && 'bg-accent text-foreground',
        )}
      >
        <StickyNote aria-hidden="true" className="size-3" />
        Has Note
      </button>
    </div>
  );
}

const NO_FILTERS: AnnotationFilters = { colors: new Set(), noteOnly: false };

/**
 * The Navigator's Highlights & Notes tab: grouped by chapter, each row with its
 * color, excerpt, note, and date.
 */
export function AnnotationsList({
  controller,
  filter,
  linkedAnnotationIds,
  placementOf,
  compareWithinOrder,
  onDeleted,
}: {
  controller: AnnotationsController;
  filter: string;
  linkedAnnotationIds?: ReadonlySet<string>;
  placementOf?: (annotation: Annotation) => AnnotationPlacement;
  /**
   * Orders annotations that share a placement order, such as two in one EPUB
   * chapter. Without it they keep the order they were made in.
   */
  compareWithinOrder?: (a: Annotation, b: Annotation) => number;
  /** Told after a row is deleted, so ⌘Z knows what to restore. */
  onDeleted?: () => void;
}) {
  const [filters, setFilters] = useState<AnnotationFilters>(NO_FILTERS);
  /** The card-source row whose delete is waiting for the reader to confirm it. */
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  /** Row currently holding focus, so ⇧⌘E excerpts or reveals it via the command registry (#124). */
  const [focusedAnnotationId, setFocusedAnnotationId] = useState<string | null>(null);
  /** Rows whose Excerpt/Show action is queued behind an in-flight note save (#124). */
  const [queuedExcerptIds, setQueuedExcerptIds] = useState<readonly string[]>([]);
  const rowActionsRef = useRef(new Map<string, AnnotationRowActions>());
  const listRef = useRef<HTMLOListElement>(null);

  const registerRowActions = useCallback(
    (annotationId: string, actions: AnnotationRowActions | null) => {
      if (actions) rowActionsRef.current.set(annotationId, actions);
      else rowActionsRef.current.delete(annotationId);
    },
    [],
  );
  const handleQueuedExcerptChange = useCallback((annotationId: string, queued: boolean) => {
    setQueuedExcerptIds((current) => {
      const has = current.includes(annotationId);
      if (queued === has) return current;
      return queued ? [...current, annotationId] : current.filter((id) => id !== annotationId);
    });
  }, []);

  useEffect(() => {
    if (focusedAnnotationId === null) return;
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const list = listRef.current;
      if (!list || !target || !list.contains(target)) {
        setFocusedAnnotationId(null);
        return;
      }
      const item = target.closest<HTMLElement>('[data-annotation-row-id]');
      setFocusedAnnotationId(item?.dataset.annotationRowId ?? null);
    };
    document.addEventListener('focusin', onFocusIn, true);
    return () => document.removeEventListener('focusin', onFocusIn, true);
  }, [focusedAnnotationId]);
  const placed = filterAnnotations(controller.annotations, filter, filters)
    .map((annotation, index) => ({
      annotation,
      placement: placementOf?.(annotation) ?? { order: index },
    }))
    .sort(
      (a, b) =>
        a.placement.order - b.placement.order ||
        (compareWithinOrder?.(a.annotation, b.annotation) ?? 0),
    );
  const isRowBusyExcerpting = (annotationId: string): boolean =>
    (controller.isExcerptingAnnotation?.(annotationId) ?? false) ||
    queuedExcerptIds.includes(annotationId);
  if (
    confirmingDeleteId !== null &&
    (!placed.some(({ annotation }) => annotation.id === confirmingDeleteId) ||
      isRowBusyExcerpting(confirmingDeleteId))
  ) {
    setConfirmingDeleteId(null);
  }
  if (
    focusedAnnotationId !== null &&
    !placed.some(({ annotation }) => annotation.id === focusedAnnotationId)
  ) {
    setFocusedAnnotationId(null);
  }
  const roving = useRovingList(placed.length);
  const filtering = filters.colors.size > 0 || filters.noteOnly;
  const excerptLabel = excerptActionLabel(controller.excerptTargetTitle);
  const isLinked = (annotationId: string): boolean =>
    linkedAnnotationIds?.has(annotationId) ?? controller.isCardSource?.(annotationId) ?? false;
  const focusedAnnotation =
    focusedAnnotationId !== null
      ? (placed.find(({ annotation }) => annotation.id === focusedAnnotationId)?.annotation ?? null)
      : null;
  const focusedLinked = focusedAnnotation !== null && isLinked(focusedAnnotation.id);
  const focusedCanAct =
    focusedAnnotation !== null &&
    (focusedLinked
      ? controller.showAnnotationCard !== undefined
      : controller.excerptAnnotation !== undefined);

  useCommands(
    {
      'edit.excerpt': {
        run: () => {
          if (!focusedAnnotation) return;
          const rowActions = rowActionsRef.current.get(focusedAnnotation.id);
          if (focusedLinked) {
            if (rowActions) rowActions.triggerShowCard();
            else controller.showAnnotationCard?.(focusedAnnotation.id);
          } else if (controller.canExcerpt !== false) {
            if (rowActions) rowActions.triggerExcerpt();
            else controller.excerptAnnotation?.(focusedAnnotation.id);
          }
        },
        enabled: focusedLinked
          ? controller.showAnnotationCard !== undefined
          : controller.canExcerpt !== false && controller.excerptAnnotation !== undefined,
        title: focusedLinked ? 'Show in MindMap' : excerptLabel,
      },
    },
    focusedCanAct,
  );

  const [copyAllStatus, setCopyAllStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copiedAllTimerRef = useRef<number | null>(null);
  const copyAllRequestIdRef = useRef(0);
  const listMountedRef = useRef(true);
  useEffect(() => {
    listMountedRef.current = true;
    return () => {
      listMountedRef.current = false;
      if (copiedAllTimerRef.current !== null) window.clearTimeout(copiedAllTimerRef.current);
    };
  }, []);

  const handleCopyAll = async () => {
    if (placed.length === 0) return;
    const requestId = ++copyAllRequestIdRef.current;
    const placementById = new Map(
      placed.map(({ annotation, placement }) => [annotation.id, placement]),
    );
    const markdown = formatHighlightsMarkdown(
      placed.map(({ annotation }) => annotation),
      {
        documentTitle: controller.documentTitle,
        locationLabelOf: (annotation) => placementById.get(annotation.id)?.label ?? null,
        isNeedsReview: controller.isAnnotationNeedsReview,
      },
    );
    const ok = await copyTextToClipboard(markdown);
    if (!listMountedRef.current || requestId !== copyAllRequestIdRef.current) return;
    setCopyAllStatus(ok ? 'copied' : 'failed');
    if (copiedAllTimerRef.current !== null) window.clearTimeout(copiedAllTimerRef.current);
    copiedAllTimerRef.current = window.setTimeout(
      () => {
        copiedAllTimerRef.current = null;
        if (listMountedRef.current && requestId === copyAllRequestIdRef.current) {
          setCopyAllStatus('idle');
        }
      },
      ok ? 1500 : 2500,
    );
  };

  const needsReviewCount = controller.annotations.filter((annotation) =>
    Boolean(controller.isAnnotationNeedsReview?.(annotation)),
  ).length;

  const header = (
    <div className="flex h-7 shrink-0 items-center justify-between gap-2 border-b px-3 text-[11px] text-muted-foreground">
      <span className="flex min-w-0 items-center gap-1.5 truncate">
        <span data-testid="annotations-count">
          {filtering || filter.trim() ? `${placed.length} of ` : ''}
          {controller.annotations.length}{' '}
          {controller.annotations.length === 1 ? 'highlight' : 'highlights'}
        </span>
        {needsReviewCount > 0 && (
          <span
            data-testid="annotations-needs-review-count"
            className="shrink-0 rounded border border-destructive/40 bg-background px-1.5 text-[10px] font-medium text-destructive"
          >
            {needsReviewCount} {needsReviewCount === 1 ? 'needs' : 'need'} review
          </span>
        )}
      </span>
      <span className="flex shrink-0 items-center gap-1">
        {placed.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            className={cn(
              'h-6 px-1.5 text-[11px]',
              copyAllStatus === 'failed' && 'text-destructive hover:text-destructive',
            )}
            aria-label="Copy all visible highlights as Markdown"
            title="Copy all visible highlights as Markdown"
            data-testid="copy-all-annotations-button"
            onClick={() => void handleCopyAll()}
          >
            {copyAllStatus === 'copied' ? (
              <Check className="size-3" />
            ) : (
              <Copy className="size-3" />
            )}
            {copyAllStatus === 'copied'
              ? 'Copied'
              : copyAllStatus === 'failed'
                ? 'Copy failed'
                : 'Copy All'}
          </Button>
        )}
        {controller.canUndoDelete && (
          <Button
            variant="ghost"
            size="sm"
            className="h-6 px-1.5 text-[11px]"
            aria-label="Undo annotation deletion"
            title={`Undo annotation deletion (${shortcutOf('edit.undoDelete')})`}
            data-testid="undo-delete-annotation-button"
            onClick={controller.undoDelete}
          >
            <Undo2 className="size-3" />
            Undo
          </Button>
        )}
      </span>
    </div>
  );

  let body;
  if (controller.annotations.length === 0) {
    body = (
      <NavigatorEmptyState testId="annotations-empty" title="No highlights or notes yet">
        Select text, then choose a color in the popover above it, or press{' '}
        {shortcutOf('edit.highlight')} to highlight it.
      </NavigatorEmptyState>
    );
  } else if (placed.length === 0) {
    body = <NavigatorEmptyState testId="annotations-no-match" title="No matching highlights" />;
  } else {
    body = (
      <ol
        ref={listRef}
        {...roving.listProps}
        aria-label="Highlights and notes"
        data-testid="annotations-list"
        data-arrow-keys=""
        onBlur={(event) => {
          const next = event.relatedTarget as Element | null;
          if (
            !next ||
            !event.currentTarget.contains(next) ||
            !next.closest('[data-testid="annotation-item"]')
          ) {
            setFocusedAnnotationId(null);
          }
        }}
        className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1"
      >
        {placed.map(({ annotation, placement }, index) => {
          const groupStart =
            placement.group !== undefined && placed[index - 1]?.placement.group !== placement.group;
          const deletingDisabled = isRowBusyExcerpting(annotation.id);
          const remove = (from: HTMLElement) => {
            if (isRowBusyExcerpting(annotation.id)) return;
            roving.refocusAfterRemoval(from, index);
            setConfirmingDeleteId(null);
            controller.deleteAnnotation(annotation.id);
            onDeleted?.();
          };
          const requestRemove = (from: HTMLElement) => {
            if (isRowBusyExcerpting(annotation.id)) return;
            if (controller.isCardSource?.(annotation.id)) {
              setConfirmingDeleteId(annotation.id);
              from
                .closest('[data-testid="annotation-item"]')
                ?.querySelector<HTMLElement>('[data-testid="card-source-delete-confirm-button"]')
                ?.focus();
              return;
            }
            remove(from);
          };
          return (
            <Fragment key={annotation.id}>
              {groupStart && (
                <li
                  role="presentation"
                  data-testid="annotation-group"
                  className="sticky top-0 z-10 truncate bg-background/95 px-2 pt-2 pb-1 text-[11px] font-semibold text-muted-foreground backdrop-blur-sm"
                >
                  {placement.group}
                </li>
              )}
              <AnnotationRow
                annotation={annotation}
                locationLabel={placement.label ?? formatAnnotationLocation(annotation)}
                linkedToCard={isLinked(annotation.id)}
                stale={controller.isAnnotationStale(annotation)}
                needsReview={controller.isAnnotationNeedsReview?.(annotation) ?? false}
                reanchorSuggestion={controller.getReanchorSuggestion?.(annotation) ?? null}
                onReanchor={
                  controller.reanchorAnnotation
                    ? (suggestion) => controller.reanchorAnnotation?.(annotation.id, suggestion)
                    : undefined
                }
                deletingDisabled={deletingDisabled}
                tabIndex={roving.tabIndexFor(index)}
                onFocus={() => roving.onRowFocus(index)}
                onFocusWithin={() => setFocusedAnnotationId(annotation.id)}
                onKeyDown={(event) => {
                  if (roving.onRowKeyDown(event, index)) return;
                  if (isDeleteKey(event)) {
                    event.preventDefault();
                    requestRemove(event.currentTarget);
                  }
                }}
                onSelect={() => controller.selectAnnotation(annotation)}
                onExcerpt={
                  controller.excerptAnnotation
                    ? () => controller.excerptAnnotation?.(annotation.id)
                    : undefined
                }
                canExcerpt={controller.canExcerpt}
                excerptLabel={excerptLabel}
                onShowCard={
                  controller.showAnnotationCard
                    ? () => controller.showAnnotationCard?.(annotation.id)
                    : undefined
                }
                onUpdate={(patch) => controller.updateAnnotation(annotation.id, patch)}
                onDelete={requestRemove}
                confirmingDelete={confirmingDeleteId === annotation.id}
                onConfirmDelete={remove}
                onCancelDelete={() => setConfirmingDeleteId(null)}
                registerRowActions={registerRowActions}
                onQueuedExcerptChange={handleQueuedExcerptChange}
              />
            </Fragment>
          );
        })}
      </ol>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="annotations-panel">
      {header}
      {controller.annotations.length > 0 && (
        <AnnotationFilterBar filters={filters} onChange={setFilters} />
      )}
      {body}
    </div>
  );
}
