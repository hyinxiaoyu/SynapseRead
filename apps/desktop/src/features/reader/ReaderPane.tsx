import {
  AlertTriangle,
  Check,
  ChevronDown,
  Clock,
  FileCheck,
  FilePlus2,
  FolderOpen,
  Link2,
  Quote,
  X,
} from 'lucide-react';
import {
  Component,
  type ComponentType,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type WheelEvent as ReactWheelEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';

import { Button } from '@/components/ui/button';
import { commandTooltip } from '@/features/commands/commands';
import { isEditableShortcutTarget, useCommands } from '@/features/commands/registry';
import { LanSyncDialog } from '@/features/lanSync/LanSyncDialog';
import { excerptActionLabel } from '@/features/mindmap/nestingLabel';
import { useReaderChromeTheme } from '@/features/reader/appearance/useReaderChromeTheme';
import { requestActivePageFocus } from '@/features/reader/focusPage';
import { describeResumeLocation } from '@/features/reader/resumeLocation';
import {
  HiddenSyncedDocumentsSection,
  RECENT_EMPTY_STATE_LIMIT,
  RecentDocumentList,
} from '@/features/reader/RecentDocumentList';
import { ReaderPopoverLayer, ReaderPopoverSlotProvider } from '@/features/reader/ReaderNotice';
import { TOOLBAR_HEIGHT_PX } from '@/features/reader/ReaderToolbar';
import { viewerRegistry } from '@/features/reader/viewerRegistry';
import { SUPPORTED_FORMAT_LIST } from '@/lib/documentFormats';
import { documentDisplayName, documentTabLabels, documentTooltip } from '@/lib/documentTitles';
import { cn, describeError } from '@/lib/utils';
import { useDismissOnOutside } from '@/features/reader/useDismissOnOutside';
import {
  type PendingRelinkLayoutConflict,
  selectBookmarks,
  selectDocumentAnnotations,
  selectHasUndoableAnnotationDeletion,
  selectHiddenManagedDocuments,
  selectHighlights,
  selectLatestUndoableAnnotationDeletion,
  selectLatestUndoableDeletionKind,
  selectNestingTargetTitle,
  selectRecentDocuments,
  selectReopenableDocumentId,
  useStudySyncStore,
} from '@/stores/useStudySyncStore';
import {
  type AnchorLocation,
  type Annotation,
  type AnnotationPatch,
  type DocumentSourceStatus,
  type DocumentViewerProps,
  type DuplicatePdfLayoutChoice,
  type DuplicatePdfLayoutResolution,
  type PdfLayout,
  type StudyDocument,
} from '@/types/domain';

export { describeResumeLocation };

const TAB_TOOLTIP_VIEWPORT_MARGIN_PX = 8;

interface TabErrorBoundaryProps {
  document: StudyDocument;
  onCloseTab: () => void;
  children: ReactNode;
}

interface TabErrorBoundaryState {
  error: Error | null;
}

class TabErrorBoundary extends Component<TabErrorBoundaryProps, TabErrorBoundaryState> {
  override state: TabErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): TabErrorBoundaryState {
    return { error };
  }

  override render() {
    const { error } = this.state;
    const { document, onCloseTab, children } = this.props;
    if (error) {
      return (
        <div
          role="alert"
          data-testid="broken-document-fallback"
          className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm"
        >
          <AlertTriangle className="size-6 text-destructive" />
          <div className="space-y-1">
            <p className="font-medium text-foreground">
              Could not render {documentDisplayName(document)}
            </p>
            <p className="max-w-md text-xs text-muted-foreground">{describeError(error)}</p>
          </div>
          <Button variant="outline" size="sm" onClick={onCloseTab}>
            Close tab
          </Button>
        </div>
      );
    }
    return children;
  }
}

/**
 * `notice` waits while focus mode keeps the page clear. `immediateNotice` is for
 * one whose action only helps right now (a deletion's Undo), so it shows in
 * focus mode too.
 */
export function ReaderPane({
  notice,
  immediateNotice,
}: {
  notice?: ReactNode;
  immediateNotice?: ReactNode;
}) {
  const documents = useStudySyncStore((state) => state.documents);
  const annotations = useStudySyncStore((state) => state.annotations);
  const openDocumentIds = useStudySyncStore((state) => state.openDocumentIds);
  const activeDocumentId = useStudySyncStore((state) => state.activeDocumentId);
  const selection = useStudySyncStore((state) => state.selection);
  const isExcerpting = useStudySyncStore((state) => state.isExcerpting);
  const openDocument = useStudySyncStore((state) => state.openDocument);
  const reopenRecentDocument = useStudySyncStore((state) => state.reopenRecentDocument);
  const hideRecentDocument = useStudySyncStore((state) => state.hideRecentDocument);
  const restoreRecentDocument = useStudySyncStore((state) => state.restoreRecentDocument);
  const deleteManagedDocumentCopy = useStudySyncStore((state) => state.deleteManagedDocumentCopy);
  const reopenClosedDocument = useStudySyncStore((state) => state.reopenClosedDocument);
  const closedDocumentIds = useStudySyncStore((state) => state.closedDocumentIds);
  const lockedDocumentIds = useStudySyncStore((state) => state.lockedDocumentIds);
  const activateDocument = useStudySyncStore((state) => state.activateDocument);
  const closeDocument = useStudySyncStore((state) => state.closeDocument);
  const excerptSelection = useStudySyncStore((state) => state.excerptSelection);
  const setNestingTarget = useStudySyncStore((state) => state.setNestingTarget);
  const nestingTargetTitle = useStudySyncStore((state) =>
    selectNestingTargetTitle(state.nodes, state.cards, state.nestingTargetNodeId),
  );
  const immersive = useStudySyncStore((state) => state.immersive);
  const jumpRequest = useStudySyncStore((state) => state.jumpRequest);
  const [recentMenuOpen, setRecentMenuOpen] = useState(false);
  const [tabMenuOpen, setTabMenuOpen] = useState(false);
  const [pendingDeleteManagedDocId, setPendingDeleteManagedDocId] = useState<string | null>(null);
  const [deletingManagedCopy, setDeletingManagedCopy] = useState(false);
  const [tabOverflow, setTabOverflow] = useState({ left: false, right: false });
  const [focusedTabId, setFocusedTabId] = useState<string | null>(null);
  const tablistRef = useRef<HTMLDivElement>(null);
  const tabItemRefs = useRef(new Map<string, HTMLDivElement>());
  const recentMenuRootRef = useRef<HTMLDivElement>(null);
  const recentMenuToggleRef = useRef<HTMLButtonElement>(null);
  const emptyStateRecentRef = useRef<HTMLDivElement>(null);
  const deleteCancelButtonRef = useRef<HTMLButtonElement>(null);
  const deleteEntryPointRef = useRef<'popover' | 'empty-state' | null>(null);
  const tabMenuRootRef = useRef<HTMLDivElement>(null);
  const tabMenuToggleRef = useRef<HTMLButtonElement>(null);
  const tabOverflowItemRefs = useRef(new Map<string, HTMLButtonElement>());
  const openButtonRef = useRef<HTMLButtonElement>(null);
  const pendingOverflowCloseFocusRef = useRef<{
    closedId: string;
    nextTargetId: string | null;
  } | null>(null);
  const pendingOverflowGoneFocusRef = useRef(false);
  const tabTooltipRef = useRef<HTMLDivElement>(null);
  const [viewerLayers, setViewerLayers] = useState<Record<string, HTMLDivElement>>({});
  const chromeTheme = useReaderChromeTheme();
  const hasTabOverflow = tabOverflow.left || tabOverflow.right;

  const registerViewerLayer = useCallback((documentId: string, element: HTMLDivElement | null) => {
    setViewerLayers((current) => {
      if (element === null) {
        if (!(documentId in current)) return current;
        const next = { ...current };
        delete next[documentId];
        return next;
      }
      if (current[documentId] === element) return current;
      return { ...current, [documentId]: element };
    });
  }, []);

  const openDocuments = useMemo(
    () =>
      openDocumentIds
        .map((id) => documents.find((document) => document.id === id))
        .filter((document) => document !== undefined),
    [openDocumentIds, documents],
  );
  const recentDocuments = useMemo(() => selectRecentDocuments(documents), [documents]);
  const hiddenManagedDocuments = useMemo(
    () => selectHiddenManagedDocuments(documents),
    [documents],
  );
  const hasAnyRecentOrHiddenManaged =
    recentDocuments.length > 0 || hiddenManagedDocuments.length > 0;
  const pendingDeleteManagedDoc = useMemo(
    () =>
      pendingDeleteManagedDocId !== null
        ? (documents.find((doc) => doc.id === pendingDeleteManagedDocId) ?? null)
        : null,
    [documents, pendingDeleteManagedDocId],
  );
  const pendingDeleteAnnotationCount = useMemo(() => {
    if (!pendingDeleteManagedDoc) return 0;
    return annotations.filter((ann) => ann.documentId === pendingDeleteManagedDoc.id).length;
  }, [annotations, pendingDeleteManagedDoc]);

  const tabLabels = useMemo(() => documentTabLabels(openDocuments), [openDocuments]);
  const focusedTabDocument =
    focusedTabId !== null && !immersive
      ? openDocuments.find((document) => document.id === focusedTabId)
      : undefined;
  const focusedTabTooltipText = focusedTabDocument ? documentTooltip(focusedTabDocument) : null;

  const updateTabOverflow = useCallback(() => {
    const el = tablistRef.current;
    const left = el !== null && !immersive && el.scrollLeft > 1;
    const right = el !== null && !immersive && el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setTabOverflow((current) =>
      current.left === left && current.right === right ? current : { left, right },
    );
    if (!left && !right) {
      const active = window.document.activeElement;
      if (
        (active instanceof Node && tabMenuRootRef.current?.contains(active)) ||
        pendingOverflowCloseFocusRef.current !== null
      ) {
        pendingOverflowGoneFocusRef.current = true;
      }
      setTabMenuOpen(false);
    }
  }, [immersive]);

  const scrollTabIntoView = useCallback(
    (documentId: string | null) => {
      if (immersive || documentId === null) return;
      const tabItem = tabItemRefs.current.get(documentId);
      if (!tabItem) return;
      tabItem.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      const list = tablistRef.current;
      if (!list || list.scrollWidth <= list.clientWidth) return;
      // Keep the active tab clear of the 16 px edge fades only when there is spare room;
      // never push an edge out of view when the tab fills the strip width (#200).
      const pad = Math.max(
        0,
        Math.min(16, Math.floor((list.clientWidth - tabItem.offsetWidth) / 2)),
      );
      if (pad === 0) return;
      const listRect = list.getBoundingClientRect();
      const itemRect = tabItem.getBoundingClientRect();
      if (listRect.width <= 0 || itemRect.width <= 0) return;
      if (itemRect.left < listRect.left + pad) {
        list.scrollLeft = Math.max(0, list.scrollLeft - (listRect.left + pad - itemRect.left));
      } else if (itemRect.right > listRect.right - pad) {
        const maxScroll = Math.max(0, list.scrollWidth - list.clientWidth);
        list.scrollLeft = Math.min(
          maxScroll,
          list.scrollLeft + (itemRect.right - (listRect.right - pad)),
        );
      }
    },
    [immersive],
  );

  const scrollActiveTabIntoViewRef = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    scrollActiveTabIntoViewRef.current = () => scrollTabIntoView(activeDocumentId);
  }, [activeDocumentId, scrollTabIntoView]);

  // Keep the active tab (including its close button) visible after every activation,
  // tab-list mutation, jump-to-source, or exit from focus mode, without moving focus (#200).
  useLayoutEffect(() => {
    scrollTabIntoView(activeDocumentId);
    updateTabOverflow();
  }, [
    activeDocumentId,
    openDocumentIds,
    tabLabels,
    immersive,
    jumpRequest,
    hasTabOverflow,
    scrollTabIntoView,
    updateTabOverflow,
  ]);

  useEffect(() => {
    const el = tablistRef.current;
    if (!el) return;
    let previousWidth = el.clientWidth;
    const onScroll = () => updateTabOverflow();
    el.addEventListener('scroll', onScroll, { passive: true });
    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            const nextWidth = el.clientWidth;
            const widthChanged = nextWidth !== previousWidth;
            previousWidth = nextWidth;
            if (widthChanged && nextWidth > 0) {
              scrollActiveTabIntoViewRef.current();
            }
            updateTabOverflow();
          })
        : null;
    observer?.observe(el);
    return () => {
      el.removeEventListener('scroll', onScroll);
      observer?.disconnect();
    };
  }, [updateTabOverflow]);

  useLayoutEffect(() => {
    if (!focusedTabDocument || !tabTooltipRef.current) return;
    const positionTooltip = () => {
      const tab = window.document.getElementById(`reader-tab-${focusedTabDocument.id}`);
      const tooltip = tabTooltipRef.current;
      if (!tab || !tooltip) return;
      // Measure from the left edge so prior right-edge coordinates never narrow the tooltip.
      tooltip.style.left = '0px';
      tooltip.style.top = '0px';
      const tabRect = tab.getBoundingClientRect();
      const tooltipRect = tooltip.getBoundingClientRect();
      const maxLeft = Math.max(
        TAB_TOOLTIP_VIEWPORT_MARGIN_PX,
        window.innerWidth - tooltipRect.width - TAB_TOOLTIP_VIEWPORT_MARGIN_PX,
      );
      const left = Math.min(Math.max(tabRect.left, TAB_TOOLTIP_VIEWPORT_MARGIN_PX), maxLeft);
      const maxTop = Math.max(
        TAB_TOOLTIP_VIEWPORT_MARGIN_PX,
        window.innerHeight - tooltipRect.height - TAB_TOOLTIP_VIEWPORT_MARGIN_PX,
      );
      const top = Math.min(Math.max(tabRect.bottom + 4, TAB_TOOLTIP_VIEWPORT_MARGIN_PX), maxTop);
      tooltip.style.left = `${left}px`;
      tooltip.style.top = `${top}px`;
    };
    positionTooltip();
    const tablist = tablistRef.current;
    tablist?.addEventListener('scroll', positionTooltip, { passive: true });
    window.addEventListener('resize', positionTooltip);
    return () => {
      tablist?.removeEventListener('scroll', positionTooltip);
      window.removeEventListener('resize', positionTooltip);
    };
  }, [focusedTabDocument, focusedTabTooltipText, openDocuments.length]);
  const activeDocument = openDocuments.find((document) => document.id === activeDocumentId);
  const activeViewerLayer =
    activeDocumentId !== null ? (viewerLayers[activeDocumentId] ?? null) : null;
  const deferredNotice = immersive ? null : notice;
  const shownNotices =
    deferredNotice || immediateNotice ? (
      <>
        {deferredNotice}
        {immediateNotice}
      </>
    ) : null;
  const canReopenClosedTab =
    selectReopenableDocumentId(closedDocumentIds, openDocumentIds, documents, lockedDocumentIds) !==
    null;

  /** Next or previous tab, wrapping around at the ends, as Safari's do. */
  const stepTab = (direction: 1 | -1) => {
    if (activeDocumentId === null || openDocuments.length < 2) return;
    const index = openDocuments.findIndex((document) => document.id === activeDocumentId);
    const next = openDocuments[(index + direction + openDocuments.length) % openDocuments.length];
    if (next) activateDocument(next.id);
  };

  useCommands({
    'file.open': { run: () => void openDocument() },
    'file.closeTab': {
      run: () => {
        if (activeDocumentId !== null) closeDocument(activeDocumentId);
      },
      enabled: activeDocumentId !== null,
    },
    'file.reopenClosedTab': {
      run: () => void reopenClosedDocument(),
      enabled: canReopenClosedTab,
    },
    'window.nextTab': { run: () => stepTab(1), enabled: openDocuments.length > 1 },
    'window.previousTab': { run: () => stepTab(-1), enabled: openDocuments.length > 1 },
    'edit.excerpt': {
      run: () => void excerptSelection(),
      enabled: selection !== null && !isExcerpting,
      ...(nestingTargetTitle ? { title: excerptActionLabel(nestingTargetTitle) } : {}),
    },
  });

  useDismissOnOutside(
    recentMenuOpen,
    (reason) => {
      const active = window.document.activeElement;
      const shouldRestoreFocus =
        reason === 'escape' &&
        active instanceof Node &&
        (recentMenuRootRef.current?.contains(active) ?? false);
      setRecentMenuOpen(false);
      if (shouldRestoreFocus) {
        recentMenuToggleRef.current?.focus();
      }
    },
    { rootRef: recentMenuRootRef },
  );
  useDismissOnOutside(
    tabMenuOpen,
    (reason) => {
      const active = window.document.activeElement;
      const shouldRestoreFocus =
        reason === 'escape' &&
        active instanceof Node &&
        (tabMenuRootRef.current?.contains(active) ?? false);
      setTabMenuOpen(false);
      if (shouldRestoreFocus) {
        tabMenuToggleRef.current?.focus();
      }
    },
    { rootRef: tabMenuRootRef },
  );

  // Restore keyboard focus after closing a tab from the overflow menu (or when
  // overflow disappears while focus is inside the menu), running in useEffect so
  // it executes after any sibling Viewer's activation focus effect (#200).
  useEffect(() => {
    const pendingClose = pendingOverflowCloseFocusRef.current;
    if (pendingClose !== null) {
      if (openDocuments.some((doc) => doc.id === pendingClose.closedId)) return;
      pendingOverflowCloseFocusRef.current = null;
      if (tabMenuOpen && hasTabOverflow) {
        const nextRow =
          pendingClose.nextTargetId !== null
            ? tabOverflowItemRefs.current.get(pendingClose.nextTargetId)
            : undefined;
        if (nextRow) {
          nextRow.focus();
          return;
        }
        if (tabMenuToggleRef.current) {
          tabMenuToggleRef.current.focus();
          return;
        }
      }
      pendingOverflowGoneFocusRef.current = false;
      const activeTab =
        activeDocumentId !== null
          ? window.document.getElementById(`reader-tab-${activeDocumentId}`)
          : null;
      if (activeTab instanceof HTMLElement) {
        activeTab.focus();
      } else {
        openButtonRef.current?.focus();
      }
      return;
    }

    if (pendingOverflowGoneFocusRef.current && !hasTabOverflow) {
      pendingOverflowGoneFocusRef.current = false;
      const activeTab =
        activeDocumentId !== null
          ? window.document.getElementById(`reader-tab-${activeDocumentId}`)
          : null;
      if (activeTab instanceof HTMLElement) {
        activeTab.focus();
      } else {
        openButtonRef.current?.focus();
      }
    }
  }, [activeDocumentId, hasTabOverflow, openDocuments, tabMenuOpen]);

  const handleTablistWheel = useCallback((event: ReactWheelEvent<HTMLDivElement>) => {
    const el = tablistRef.current;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && event.deltaY !== 0) {
      el.scrollLeft += event.deltaY;
    }
  }, []);

  const handleTabKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
      if (openDocuments.length <= 1) return;
      let nextIndex: number | null = null;
      if (event.key === 'ArrowRight') {
        nextIndex = (currentIndex + 1) % openDocuments.length;
      } else if (event.key === 'ArrowLeft') {
        nextIndex = (currentIndex - 1 + openDocuments.length) % openDocuments.length;
      } else if (event.key === 'Home') {
        nextIndex = 0;
      } else if (event.key === 'End') {
        nextIndex = openDocuments.length - 1;
      }
      if (nextIndex === null) return;
      event.preventDefault();
      const targetDoc = openDocuments[nextIndex];
      if (!targetDoc) return;
      activateDocument(targetDoc.id);
      const tabButton = window.document.getElementById(`reader-tab-${targetDoc.id}`);
      if (tabButton instanceof HTMLElement) {
        tabButton.focus();
      }
    },
    [activateDocument, openDocuments],
  );

  const clearNestingTarget = useCallback(() => {
    setNestingTarget(null);
  }, [setNestingTarget]);

  const handleOpenRecent = useCallback(
    (documentId: string) => {
      setRecentMenuOpen(false);
      if (documentId === activeDocumentId) {
        scrollTabIntoView(documentId);
        updateTabOverflow();
      }
      void reopenRecentDocument(documentId);
    },
    [activeDocumentId, reopenRecentDocument, scrollTabIntoView, updateTabOverflow],
  );

  const handleRemoveRecent = useCallback(
    (documentId: string) => {
      const target = documents.find((doc) => doc.id === documentId);
      const willHaveHiddenManaged =
        hiddenManagedDocuments.length > 0 || Boolean(target?.isManagedCopy);
      if (
        !willHaveHiddenManaged &&
        recentDocuments.length <= 1 &&
        recentDocuments.some((doc) => doc.id === documentId)
      ) {
        setRecentMenuOpen(false);
      }
      void hideRecentDocument(documentId);
    },
    [documents, hiddenManagedDocuments.length, hideRecentDocument, recentDocuments],
  );

  const handleRestoreHiddenManaged = useCallback(
    (documentId: string) => {
      void restoreRecentDocument(documentId);
    },
    [restoreRecentDocument],
  );

  const handleRequestDeleteManagedCopy = useCallback(
    (documentId: string, entryPoint: 'popover' | 'empty-state') => {
      deleteEntryPointRef.current = entryPoint;
      setRecentMenuOpen(false);
      setPendingDeleteManagedDocId(documentId);
    },
    [],
  );

  const handleRequestDeleteManagedCopyFromPopover = useCallback(
    (documentId: string) => handleRequestDeleteManagedCopy(documentId, 'popover'),
    [handleRequestDeleteManagedCopy],
  );

  const handleRequestDeleteManagedCopyFromEmptyState = useCallback(
    (documentId: string) => handleRequestDeleteManagedCopy(documentId, 'empty-state'),
    [handleRequestDeleteManagedCopy],
  );

  const resolveDeleteDialogFocusFallback = useCallback((): HTMLElement | null => {
    const entryPoint = deleteEntryPointRef.current;
    if (entryPoint === 'empty-state') {
      const container = emptyStateRecentRef.current;
      if (container && container.isConnected) {
        const nextControl = container.querySelector<HTMLElement>(
          '[data-testid="recent-document-item"], [data-testid="hidden-synced-document-item"], [data-testid="hidden-synced-documents-toggle"]',
        );
        if (nextControl && nextControl.isConnected) {
          return nextControl;
        }
      }
    }
    if (recentMenuToggleRef.current && recentMenuToggleRef.current.isConnected) {
      return recentMenuToggleRef.current;
    }
    if (openButtonRef.current && openButtonRef.current.isConnected) {
      return openButtonRef.current;
    }
    return null;
  }, []);

  const handleConfirmDeleteManagedCopy = useCallback(async () => {
    if (!pendingDeleteManagedDocId || deletingManagedCopy) return;
    setDeletingManagedCopy(true);
    try {
      await deleteManagedDocumentCopy(pendingDeleteManagedDocId);
      setPendingDeleteManagedDocId(null);
    } finally {
      setDeletingManagedCopy(false);
    }
  }, [deleteManagedDocumentCopy, deletingManagedCopy, pendingDeleteManagedDocId]);

  const releaseTabPointerFocus = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    // Clicking a tab or its close button picks a document to read, not to step through
    // the tablist: keep pointer focus off the tab strip and flush any active editable
    // field's `onBlur` commit/reset handler before activation or close (#50, #64).
    event.preventDefault();
    const active = window.document.activeElement;
    if (
      active instanceof HTMLElement &&
      (active.closest('[role="tablist"]') !== null ||
        tabMenuRootRef.current?.contains(active) ||
        isEditableShortcutTarget(active))
    ) {
      active.blur();
    }
  }, []);

  const handleCloseFromOverflow = useCallback(
    (documentId: string) => {
      const active = window.document.activeElement;
      const keyboardActivated =
        active instanceof Node && (tabMenuRootRef.current?.contains(active) ?? false);
      if (keyboardActivated) {
        const index = openDocuments.findIndex((doc) => doc.id === documentId);
        const nextTarget =
          index === -1 ? null : (openDocuments[index + 1] ?? openDocuments[index - 1] ?? null);
        pendingOverflowCloseFocusRef.current = {
          closedId: documentId,
          nextTargetId: nextTarget?.id ?? null,
        };
      } else {
        pendingOverflowCloseFocusRef.current = null;
      }
      closeDocument(documentId);
    },
    [closeDocument, openDocuments],
  );

  return (
    <section
      aria-label="Document reader"
      data-reading-theme={chromeTheme.theme ?? undefined}
      className="flex h-full flex-col bg-background text-foreground"
      style={chromeTheme.style}
    >
      {/* Focus mode hides the tabs; Esc or the toolbar brings them back. */}
      <header
        className={cn(
          '@container/tabstrip relative flex h-10 shrink-0 items-center gap-1 border-b px-2',
          immersive && 'hidden',
        )}
      >
        <div className="relative flex min-w-0 flex-1 items-center">
          <div
            ref={tablistRef}
            role="tablist"
            aria-label="Open documents"
            onWheel={handleTablistWheel}
            className="flex min-w-0 flex-1 gap-1 overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {openDocuments.map((document, index) => {
              const isActive = document.id === activeDocumentId;
              const displayName = documentDisplayName(document);
              const tabLabel = tabLabels.get(document.id) ?? {
                base: displayName,
                suffix: '',
                suffixDisplay: '',
                text: displayName,
              };
              const tooltipText = documentTooltip(document);
              const isTooltipShown = focusedTabDocument?.id === document.id;
              return (
                <div
                  key={document.id}
                  ref={(element) => {
                    if (element) tabItemRefs.current.set(document.id, element);
                    else tabItemRefs.current.delete(document.id);
                  }}
                  data-document-stem={document.title}
                  className={cn(
                    'flex max-w-[min(12rem,100%)] shrink-0 items-center rounded-md text-sm',
                    isActive ? 'bg-accent font-medium' : 'text-muted-foreground hover:bg-accent/60',
                  )}
                >
                  <button
                    id={`reader-tab-${document.id}`}
                    type="button"
                    role="tab"
                    aria-label={tabLabel.text}
                    aria-selected={isActive}
                    aria-controls={`reader-tabpanel-${document.id}`}
                    aria-describedby={
                      isTooltipShown ? `reader-tab-tooltip-${document.id}` : undefined
                    }
                    title={tooltipText}
                    tabIndex={isActive ? 0 : -1}
                    className="flex min-w-0 flex-1 items-center overflow-hidden py-1 pr-1 pl-3 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onMouseDown={releaseTabPointerFocus}
                    onFocus={() => setFocusedTabId(document.id)}
                    onBlur={() => {
                      setFocusedTabId((current) => (current === document.id ? null : current));
                    }}
                    onClick={() => {
                      activateDocument(document.id);
                      if (document.id === activeDocumentId) {
                        scrollTabIntoView(document.id);
                        updateTabOverflow();
                      }
                      requestActivePageFocus();
                    }}
                    onKeyDown={(event) => handleTabKeyDown(event, index)}
                  >
                    <span className="min-w-0 truncate">{tabLabel.base}</span>
                    {tabLabel.suffixDisplay && (
                      <span
                        data-testid="tab-label-suffix"
                        className="ml-1 shrink-0 whitespace-nowrap text-muted-foreground"
                      >
                        {tabLabel.suffixDisplay}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    aria-label={`Close ${displayName}`}
                    title={`Close ${displayName}`}
                    className="mr-0.5 flex size-6 shrink-0 items-center justify-center rounded outline-none hover:bg-background focus-visible:ring-2 focus-visible:ring-ring"
                    onMouseDown={releaseTabPointerFocus}
                    onClick={() => {
                      closeDocument(document.id);
                      requestActivePageFocus();
                    }}
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
          {tabOverflow.left && (
            <div
              aria-hidden="true"
              data-testid="tab-overflow-fade-left"
              className="pointer-events-none absolute inset-y-0 left-0 z-10 w-4 bg-gradient-to-r from-background to-transparent"
            />
          )}
          {tabOverflow.right && (
            <div
              aria-hidden="true"
              data-testid="tab-overflow-fade-right"
              className="pointer-events-none absolute inset-y-0 right-0 z-10 w-4 bg-gradient-to-l from-background to-transparent"
            />
          )}
        </div>
        {hasTabOverflow && (
          <div ref={tabMenuRootRef} className="contents">
            <Button
              ref={tabMenuToggleRef}
              variant={tabMenuOpen ? 'selected' : 'ghost'}
              size="icon"
              aria-label="All open tabs"
              aria-expanded={tabMenuOpen}
              aria-controls="reader-tab-overflow-menu"
              title={`All open tabs (${openDocuments.length})`}
              data-testid="tab-overflow-toggle"
              className="size-7 shrink-0"
              onClick={() => {
                setRecentMenuOpen(false);
                setTabMenuOpen((open) => !open);
              }}
            >
              <ChevronDown className="size-4" />
            </Button>
            {tabMenuOpen && (
              <div
                id="reader-tab-overflow-menu"
                role="region"
                aria-label="Open tabs"
                data-testid="tab-overflow-menu"
                data-reader-popover=""
                className="absolute top-10 right-2 z-40 w-72 max-w-[calc(100%-1rem)] origin-top-right animate-in rounded-md border bg-background p-1.5 shadow-md animation-duration-150 fade-in-0 slide-in-from-top-1 zoom-in-[0.96] motion-reduce:animate-none"
              >
                <p className="px-2 py-1 text-xs font-medium text-muted-foreground">
                  Open tabs ({openDocuments.length})
                </p>
                <ol data-testid="tab-overflow-list" className="max-h-64 divide-y overflow-y-auto">
                  {openDocuments.map((document) => {
                    const isActive = document.id === activeDocumentId;
                    const displayName = documentDisplayName(document);
                    const tabLabel = tabLabels.get(document.id) ?? {
                      base: displayName,
                      suffix: '',
                      suffixDisplay: '',
                      text: displayName,
                    };
                    const tooltipText = documentTooltip(document);
                    return (
                      <li
                        key={document.id}
                        className={cn('flex items-center rounded', isActive && 'bg-accent/70')}
                      >
                        <button
                          ref={(element) => {
                            if (element) tabOverflowItemRefs.current.set(document.id, element);
                            else tabOverflowItemRefs.current.delete(document.id);
                          }}
                          type="button"
                          data-testid="tab-overflow-item"
                          data-document-id={document.id}
                          aria-label={tabLabel.text}
                          aria-current={isActive ? 'true' : undefined}
                          title={tooltipText}
                          onMouseDown={releaseTabPointerFocus}
                          onClick={() => {
                            setTabMenuOpen(false);
                            activateDocument(document.id);
                            if (document.id === activeDocumentId) {
                              scrollTabIntoView(document.id);
                              updateTabOverflow();
                            }
                            requestActivePageFocus();
                          }}
                          className={cn(
                            'flex min-w-0 flex-1 items-center gap-1.5 rounded px-2 py-1.5 text-left text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring',
                            isActive ? 'font-medium text-foreground' : 'text-foreground/90',
                          )}
                        >
                          <Check
                            aria-hidden="true"
                            className={cn('size-3.5 shrink-0', !isActive && 'invisible')}
                          />
                          <span className="min-w-0 truncate">{tabLabel.base}</span>
                          {tabLabel.suffixDisplay && (
                            <span className="shrink-0 whitespace-nowrap text-muted-foreground">
                              {tabLabel.suffixDisplay}
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          data-testid="tab-overflow-close"
                          aria-label={`Close ${tabLabel.text}`}
                          title={`Close ${displayName}`}
                          onMouseDown={releaseTabPointerFocus}
                          onClick={() => handleCloseFromOverflow(document.id)}
                          className="mr-1 flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground outline-none hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <X className="size-3.5" />
                        </button>
                      </li>
                    );
                  })}
                </ol>
              </div>
            )}
          </div>
        )}
        {hasAnyRecentOrHiddenManaged && (
          <div ref={recentMenuRootRef} className="contents">
            <Button
              ref={recentMenuToggleRef}
              variant={recentMenuOpen ? 'selected' : 'ghost'}
              size="sm"
              aria-label="Recent documents"
              aria-pressed={recentMenuOpen}
              title="Recent documents"
              data-testid="recent-documents-toggle"
              data-recent-count={recentDocuments.length}
              className="shrink-0 @max-xl/tabstrip:size-8 @max-xl/tabstrip:px-0"
              onClick={() => {
                setTabMenuOpen(false);
                setRecentMenuOpen((open) => !open);
              }}
            >
              <Clock />
              <span className="@max-xl/tabstrip:hidden">Recent</span>
            </Button>
            {recentMenuOpen && (
              <div
                role="region"
                aria-label="Recent documents"
                data-testid="recent-documents-menu"
                data-reader-popover=""
                className="absolute top-10 right-2 z-40 w-80 origin-top-right animate-in rounded-md border bg-background p-1.5 shadow-md animation-duration-150 fade-in-0 slide-in-from-top-1 zoom-in-[0.96] motion-reduce:animate-none"
              >
                {recentDocuments.length > 0 && (
                  <>
                    <p className="px-2 py-1 text-xs font-medium text-muted-foreground">
                      Recent documents
                    </p>
                    <RecentDocumentList
                      documents={recentDocuments}
                      onOpen={handleOpenRecent}
                      onRemove={handleRemoveRecent}
                      onDeleteManagedCopy={handleRequestDeleteManagedCopyFromPopover}
                      className="max-h-60 overflow-y-auto"
                    />
                  </>
                )}
                {hiddenManagedDocuments.length > 0 && (
                  <HiddenSyncedDocumentsSection
                    documents={hiddenManagedDocuments}
                    defaultExpanded={recentDocuments.length === 0}
                    onOpen={handleOpenRecent}
                    onRestore={handleRestoreHiddenManaged}
                    onDeleteManagedCopy={handleRequestDeleteManagedCopyFromPopover}
                    className={
                      recentDocuments.length > 0
                        ? 'mt-1.5 max-h-48 overflow-y-auto'
                        : 'border-t-0 pt-0 max-h-60 overflow-y-auto'
                    }
                  />
                )}
              </div>
            )}
          </div>
        )}
        <Button
          ref={openButtonRef}
          variant="ghost"
          size="sm"
          aria-label="Open"
          title={commandTooltip('Open', 'file.open')}
          className="shrink-0 @max-xl/tabstrip:size-8 @max-xl/tabstrip:px-0"
          onClick={() => void openDocument()}
        >
          <FolderOpen />
          <span className="@max-xl/tabstrip:hidden">Open</span>
        </Button>
        <ExcerptButton
          hasSelection={selection !== null}
          busy={isExcerpting}
          nestingTargetTitle={nestingTargetTitle}
          onExcerpt={() => void excerptSelection()}
          onClearNestingTarget={clearNestingTarget}
        />
      </header>

      <div className="relative min-h-0 flex-1">
        {/*
          Every open tab stays mounted so it keeps its scroll position, loaded text,
          and parsed document. `visibility` rather than `display: none` keeps layout
          alive; a box with no layout loses its scroll offset.
        */}
        {openDocuments.map((document) => {
          const isActive = document.id === activeDocumentId;
          return (
            <div
              key={document.id}
              id={`reader-tabpanel-${document.id}`}
              role="tabpanel"
              aria-labelledby={`reader-tab-${document.id}`}
              className="absolute inset-0"
              style={{ visibility: isActive ? 'visible' : 'hidden' }}
              inert={!isActive}
            >
              <TabErrorBoundary document={document} onCloseTab={() => closeDocument(document.id)}>
                <DocumentTab
                  document={document}
                  isActive={isActive}
                  nestingTargetTitle={nestingTargetTitle}
                  onClearNestingTarget={clearNestingTarget}
                  onCloseTab={() => closeDocument(document.id)}
                  onRegisterPopoverLayer={registerViewerLayer}
                />
              </TabErrorBoundary>
            </div>
          );
        })}
        {!activeDocument && (
          <div data-testid="reader-empty-state" className="h-full overflow-y-auto">
            <div className="flex min-h-full flex-col items-center justify-center gap-5 p-6 text-center text-sm text-muted-foreground">
              <p>Open a {SUPPORTED_FORMAT_LIST} file to start reading.</p>
              {hasAnyRecentOrHiddenManaged && (
                <div
                  ref={emptyStateRecentRef}
                  role="region"
                  aria-label="Recent documents"
                  data-testid="empty-state-recent-documents"
                  className="w-full max-w-md rounded-md border bg-background p-3 text-left shadow-xs"
                >
                  {recentDocuments.length > 0 && (
                    <>
                      <p className="mb-2 text-xs font-medium text-muted-foreground">
                        Continue reading
                      </p>
                      <RecentDocumentList
                        documents={recentDocuments}
                        limit={RECENT_EMPTY_STATE_LIMIT}
                        onOpen={handleOpenRecent}
                        onRemove={handleRemoveRecent}
                        onDeleteManagedCopy={handleRequestDeleteManagedCopyFromEmptyState}
                        className="max-h-[min(28rem,60vh)] overflow-y-auto"
                      />
                    </>
                  )}
                  {hiddenManagedDocuments.length > 0 && (
                    <HiddenSyncedDocumentsSection
                      documents={hiddenManagedDocuments}
                      defaultExpanded={recentDocuments.length === 0}
                      onOpen={handleOpenRecent}
                      onRestore={handleRestoreHiddenManaged}
                      onDeleteManagedCopy={handleRequestDeleteManagedCopyFromEmptyState}
                      className={recentDocuments.length > 0 ? 'mt-2' : 'border-t-0 pt-0'}
                    />
                  )}
                </div>
              )}
            </div>
          </div>
        )}
        {shownNotices &&
          (activeViewerLayer && !immersive ? (
            createPortal(shownNotices, activeViewerLayer)
          ) : (
            <ReaderPopoverLayer topOffset={immersive ? TOOLBAR_HEIGHT_PX : 0}>
              {shownNotices}
            </ReaderPopoverLayer>
          ))}
      </div>
      {pendingDeleteManagedDoc &&
        createPortal(
          <LanSyncDialog
            open
            size="sm"
            testId="delete-managed-copy-dialog"
            title="Delete local synced copy?"
            dismissible={!deletingManagedCopy}
            dismissBlockedHint="Wait for the deletion to finish"
            initialFocusRef={deleteCancelButtonRef}
            restoreFocusFallback={resolveDeleteDialogFocusFallback}
            onClose={() => {
              if (!deletingManagedCopy) {
                setPendingDeleteManagedDocId(null);
              }
            }}
            footer={
              <div className="ml-auto flex items-center justify-end gap-2">
                <Button
                  ref={deleteCancelButtonRef}
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="delete-managed-copy-cancel"
                  disabled={deletingManagedCopy}
                  onClick={() => setPendingDeleteManagedDocId(null)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="delete-managed-copy-confirm"
                  disabled={deletingManagedCopy}
                  className="border-destructive/40 text-destructive hover:bg-destructive/10"
                  onClick={() => void handleConfirmDeleteManagedCopy()}
                >
                  {deletingManagedCopy ? 'Deleting…' : 'Delete local copy'}
                </Button>
              </div>
            }
          >
            <p className="text-xs leading-relaxed text-muted-foreground">
              {pendingDeleteAnnotationCount > 0 ? (
                <>
                  Remove the synced file for{' '}
                  <strong className="font-medium text-foreground">
                    {documentDisplayName(pendingDeleteManagedDoc)}
                  </strong>{' '}
                  from this device to free disk space. Your {pendingDeleteAnnotationCount}{' '}
                  {pendingDeleteAnnotationCount === 1
                    ? 'highlight or note'
                    : 'highlights and notes'}{' '}
                  and MindMap cards will be kept, and you can restore the file later via LAN sync or
                  relinking.
                </>
              ) : (
                <>
                  Remove the synced copy of{' '}
                  <strong className="font-medium text-foreground">
                    {documentDisplayName(pendingDeleteManagedDoc)}
                  </strong>{' '}
                  from this device to free disk space. Any highlights or MindMap cards are
                  preserved; otherwise its reading position and bookmarks on this device will be
                  removed. You can import it again later from another device.
                </>
              )}
            </p>
          </LanSyncDialog>,
          window.document.body,
        )}
      {focusedTabDocument &&
        focusedTabTooltipText !== null &&
        createPortal(
          <div
            ref={tabTooltipRef}
            role="tooltip"
            id={`reader-tab-tooltip-${focusedTabDocument.id}`}
            className="pointer-events-none fixed top-0 left-0 z-50 max-w-[min(24rem,calc(100vw-16px))] rounded-md border bg-background px-2 py-1 text-xs whitespace-pre-line [overflow-wrap:anywhere] shadow-md"
          >
            {focusedTabTooltipText}
          </div>,
          window.document.body,
        )}
    </section>
  );
}

/** Why Excerpt to MindMap cannot run, for its tooltip. */
export function excerptUnavailableReason(hasSelection: boolean, busy: boolean): string | null {
  if (busy) return 'Saving the last excerpt…';
  if (!hasSelection) return 'Select text or capture an area in the document to excerpt it';
  return null;
}

/**
 * The primary action only once there is something to excerpt. Until then it is a
 * ghost button, and its tooltip says why: a disabled control shows no tooltip of
 * its own, so the wrapper carries it.
 */
function ExcerptButton({
  hasSelection,
  busy,
  nestingTargetTitle,
  onExcerpt,
  onClearNestingTarget,
}: {
  hasSelection: boolean;
  busy: boolean;
  nestingTargetTitle: string | null;
  onExcerpt: () => void;
  onClearNestingTarget: () => void;
}) {
  const reason = excerptUnavailableReason(hasSelection, busy);
  const label = excerptActionLabel(nestingTargetTitle);
  const tooltip = commandTooltip(label, 'edit.excerpt');
  return (
    <span className="inline-flex shrink-0 items-center">
      <span
        title={reason ? `${tooltip}: ${reason}` : tooltip}
        data-testid="excerpt-button-wrapper"
        className="inline-flex"
      >
        <Button
          size="sm"
          variant={reason ? 'ghost' : 'default'}
          aria-label={label}
          data-testid="excerpt-button"
          aria-description={reason ?? undefined}
          disabled={reason !== null}
          className={cn(
            '@max-xl/tabstrip:size-8 @max-xl/tabstrip:px-0',
            nestingTargetTitle && 'max-w-56 rounded-r-none',
          )}
          // Keeps the reader's text selection alive through the click in every engine.
          onMouseDown={(event) => event.preventDefault()}
          onClick={onExcerpt}
        >
          <Quote className="shrink-0" />
          <span className="truncate @max-xl/tabstrip:hidden">{label}</span>
        </Button>
      </span>
      {nestingTargetTitle && (
        <Button
          size="icon"
          variant={reason ? 'outline' : 'secondary'}
          aria-label={`Clear nesting target ‘${nestingTargetTitle}’`}
          title={`Clear nesting target ‘${nestingTargetTitle}’ — next excerpt will be a new root`}
          data-testid="clear-nesting-target-button"
          className="h-8 w-7 shrink-0 rounded-l-none border-l-0"
          // Keeps the reader's text selection alive so they can immediately excerpt as a root.
          onMouseDown={(event) => event.preventDefault()}
          onClick={onClearNestingTarget}
        >
          <X className="size-3.5" />
        </Button>
      )}
    </span>
  );
}

function formatRecoveryRecordCounts(
  highlightsCount: number,
  bookmarksCount: number,
  cardsCount: number,
): string | null {
  const parts: string[] = [];
  if (highlightsCount > 0) {
    parts.push(`${highlightsCount} ${highlightsCount === 1 ? 'highlight' : 'highlights'}`);
  }
  if (bookmarksCount > 0) {
    parts.push(`${bookmarksCount} ${bookmarksCount === 1 ? 'bookmark' : 'bookmarks'}`);
  }
  if (cardsCount > 0) {
    parts.push(`${cardsCount} ${cardsCount === 1 ? 'card' : 'cards'}`);
  }
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0] ?? null;
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)}`;
}

type PdfLayoutDiffField = 'displayMode' | 'zoomMode' | 'scale' | 'rotation' | 'coverPageAlone';

interface PdfLayoutDiffEntry {
  field: PdfLayoutDiffField;
  label: string;
  note?: string;
  originalValue: string;
  duplicateValue: string;
}

function formatPdfDisplayMode(mode: PdfLayout['displayMode']): string {
  return mode === 'two-page' ? 'Two pages' : mode === 'single' ? 'Single page' : 'Continuous';
}

function formatPdfZoomMode(mode: PdfLayout['zoomMode']): string {
  return mode === 'fit-page'
    ? 'Fit page'
    : mode === 'actual-size'
      ? '100%'
      : mode === 'custom'
        ? 'Custom'
        : 'Fit width';
}

function formatPdfScale(scale: number): string {
  const pct = scale * 100;
  const rounded = Math.round(pct);
  return Math.abs(pct - rounded) < 0.05 ? `${rounded}%` : `${Number(pct.toFixed(1))}%`;
}

function diffPdfLayouts(original: PdfLayout, duplicate: PdfLayout): PdfLayoutDiffEntry[] {
  const diffs: PdfLayoutDiffEntry[] = [];
  if (original.displayMode !== duplicate.displayMode) {
    diffs.push({
      field: 'displayMode',
      label: 'Page layout',
      originalValue: formatPdfDisplayMode(original.displayMode),
      duplicateValue: formatPdfDisplayMode(duplicate.displayMode),
    });
  }
  if (original.zoomMode !== duplicate.zoomMode) {
    diffs.push({
      field: 'zoomMode',
      label: 'Zoom mode',
      originalValue: formatPdfZoomMode(original.zoomMode),
      duplicateValue: formatPdfZoomMode(duplicate.zoomMode),
    });
  }
  if (original.scale !== duplicate.scale) {
    const customInactive = original.zoomMode !== 'custom' && duplicate.zoomMode !== 'custom';
    const customPartial = original.zoomMode !== 'custom' || duplicate.zoomMode !== 'custom';
    diffs.push({
      field: 'scale',
      label: customPartial ? 'Saved custom zoom' : 'Custom zoom',
      ...(customInactive
        ? { note: 'Restored when switching to Custom zoom' }
        : customPartial
          ? { note: 'Restored in Custom zoom' }
          : {}),
      originalValue: formatPdfScale(original.scale),
      duplicateValue: formatPdfScale(duplicate.scale),
    });
  }
  if (original.rotation !== duplicate.rotation) {
    diffs.push({
      field: 'rotation',
      label: 'Rotation',
      originalValue: `${original.rotation}°`,
      duplicateValue: `${duplicate.rotation}°`,
    });
  }
  if (original.coverPageAlone !== duplicate.coverPageAlone) {
    const twoPageInactive =
      original.displayMode !== 'two-page' && duplicate.displayMode !== 'two-page';
    const twoPagePartial =
      original.displayMode !== 'two-page' || duplicate.displayMode !== 'two-page';
    diffs.push({
      field: 'coverPageAlone',
      label: 'Cover page alone',
      ...(twoPageInactive
        ? { note: 'Restored when switching to Two pages' }
        : twoPagePartial
          ? { note: 'Applies in Two pages mode' }
          : {}),
      originalValue: original.coverPageAlone ? 'On' : 'Off',
      duplicateValue: duplicate.coverPageAlone ? 'On' : 'Off',
    });
  }
  return diffs;
}

function describePdfLayout(
  layout: PdfLayout,
  differingFields: ReadonlySet<PdfLayoutDiffField>,
): string {
  const mode = formatPdfDisplayMode(layout.displayMode);
  const zoom =
    layout.zoomMode === 'custom'
      ? formatPdfScale(layout.scale)
      : formatPdfZoomMode(layout.zoomMode);
  const parts = [mode, zoom];
  if (differingFields.has('scale') && layout.zoomMode !== 'custom') {
    parts.push(`Custom zoom ${formatPdfScale(layout.scale)}`);
  }
  if (layout.rotation !== 0 || differingFields.has('rotation')) {
    parts.push(`${layout.rotation}°`);
  }
  if (differingFields.has('coverPageAlone')) {
    parts.push(`Cover page alone: ${layout.coverPageAlone ? 'On' : 'Off'}`);
  } else if (layout.displayMode === 'two-page' && layout.coverPageAlone) {
    parts.push('Cover page alone');
  }
  return parts.join(' · ');
}

function SourceRecoveryDialog({
  document,
  status,
  annotations,
  bookmarksCount,
  linkedCardsCount,
  pendingLayoutConflict,
  isRelinking,
  onRelinkFile,
  onConfirmChangedInPlace,
  onOpenAsNewDocument,
  onResolveLayoutConflict,
  onCancelLayoutConflict,
  onCloseTab,
}: {
  document: StudyDocument;
  status: DocumentSourceStatus;
  annotations: readonly Annotation[];
  bookmarksCount: number;
  linkedCardsCount: number;
  pendingLayoutConflict: PendingRelinkLayoutConflict | null;
  isRelinking: boolean;
  onRelinkFile: () => void;
  onConfirmChangedInPlace: () => void;
  onOpenAsNewDocument: () => void;
  onResolveLayoutConflict: (choice: DuplicatePdfLayoutChoice) => void;
  onCancelLayoutConflict: () => void;
  onCloseTab: () => void;
}) {
  const isMissing = status.state === 'missing';
  const isOk = status.state === 'ok';
  const displayTitle = documentDisplayName(document);
  const recordCounts = formatRecoveryRecordCounts(
    annotations.length,
    bookmarksCount,
    linkedCardsCount,
  );
  const layoutDiffs = pendingLayoutConflict
    ? diffPdfLayouts(
        pendingLayoutConflict.conflict.originalLayout,
        pendingLayoutConflict.conflict.duplicateLayout,
      )
    : [];
  const differingLayoutFields = new Set(layoutDiffs.map((entry) => entry.field));
  const isSubmittingLayoutChoice =
    isRelinking || pendingLayoutConflict?.submittingChoice !== undefined;
  return (
    <div
      role="alert"
      data-testid="source-recovery-dialog"
      data-source-state={status.state}
      className="flex h-full flex-col items-center justify-center gap-4 overflow-y-auto p-6 text-center text-sm"
    >
      <AlertTriangle className="size-7 text-amber-500" />
      <div className="max-w-lg space-y-1.5">
        <h3 className="font-semibold text-foreground">
          {isMissing
            ? `${displayTitle} could not be found at its original location`
            : isOk
              ? `Relink ${displayTitle}`
              : `${displayTitle} has changed on disk`}
        </h3>
        <p className="text-xs text-muted-foreground">
          {isMissing
            ? recordCounts
              ? `The file was moved, renamed, or deleted. Relink file… lets you locate it again — your ${recordCounts} are kept safely.`
              : 'The file was moved, renamed, or deleted. Relink file… lets you locate it again.'
            : isOk
              ? 'Choose which saved PDF layout to keep before completing the relink.'
              : recordCounts
                ? `This file changed after you made ${recordCounts} here. Use updated file keeps everything and checks each highlight and bookmark against the new text — any that no longer match are marked for review instead of painted on different text. Open as a new document opens the current file separately and leaves ${displayTitle} and its records untouched in Recent. Relink file… lets you choose the original file or another copy.`
                : `This file changed since you last opened it. Use updated file opens the new version, Open as a new document opens the current file separately while keeping ${displayTitle} in Recent, or choose Relink file… to pick another copy.`}
        </p>
        <p className="font-mono text-[11px] break-all text-muted-foreground">
          Path: {document.filePath}
        </p>
      </div>
      {pendingLayoutConflict ? (
        <div
          data-testid="relink-layout-conflict-dialog"
          aria-busy={isSubmittingLayoutChoice}
          className="w-full max-w-lg space-y-3 rounded-md border bg-muted/30 p-4 text-left text-xs"
        >
          <p className="font-medium text-foreground">
            Choose which PDF layout to keep while merging “
            {pendingLayoutConflict.conflict.duplicateTitle}”
          </p>
          {pendingLayoutConflict.refreshedAfterChange && (
            <p
              data-testid="relink-layout-conflict-refreshed"
              className="rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-foreground"
            >
              The file or saved layout changed before confirming. Review the updated differences
              below and choose again.
            </p>
          )}
          <p className="text-muted-foreground">
            An older empty copy of this file has a different PDF layout. Choose which layout to keep
            on {displayTitle} before removing the empty copy, or cancel to leave both entries and
            layouts untouched.
          </p>
          {layoutDiffs.length > 0 && (
            <dl
              data-testid="relink-layout-conflict-diffs"
              className="space-y-1.5 rounded border bg-background/70 p-2.5"
            >
              {layoutDiffs.map((entry) => (
                <div
                  key={entry.field}
                  data-testid={`relink-layout-diff-${entry.field}`}
                  className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5"
                >
                  <dt className="font-medium text-foreground">
                    {entry.label}
                    {entry.note && (
                      <span className="ml-1.5 font-normal text-muted-foreground">
                        ({entry.note})
                      </span>
                    )}
                  </dt>
                  <dd className="text-muted-foreground">
                    <span>
                      Original:{' '}
                      <strong className="font-medium text-foreground">{entry.originalValue}</strong>
                    </span>
                    <span className="mx-1.5">·</span>
                    <span>
                      Copy:{' '}
                      <strong className="font-medium text-foreground">
                        {entry.duplicateValue}
                      </strong>
                    </span>
                  </dd>
                </div>
              ))}
            </dl>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              data-testid="relink-keep-original-layout"
              disabled={isSubmittingLayoutChoice}
              onClick={() => onResolveLayoutConflict('keep-original')}
            >
              Keep original (
              {describePdfLayout(
                pendingLayoutConflict.conflict.originalLayout,
                differingLayoutFields,
              )}
              )
            </Button>
            <Button
              variant="secondary"
              size="sm"
              data-testid="relink-keep-duplicate-layout"
              disabled={isSubmittingLayoutChoice}
              onClick={() => onResolveLayoutConflict('keep-duplicate')}
            >
              Use copy’s layout (
              {describePdfLayout(
                pendingLayoutConflict.conflict.duplicateLayout,
                differingLayoutFields,
              )}
              )
            </Button>
            <Button
              variant="outline"
              size="sm"
              data-testid="relink-cancel-layout-choice"
              disabled={isSubmittingLayoutChoice}
              onClick={onCancelLayoutConflict}
            >
              Cancel
            </Button>
          </div>
          {isSubmittingLayoutChoice && (
            <p
              data-testid="relink-layout-conflict-busy"
              role="status"
              className="text-muted-foreground"
            >
              Applying layout choice…
            </p>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button
            size="sm"
            data-testid="relink-file-button"
            disabled={isRelinking}
            onClick={onRelinkFile}
          >
            <Link2 />
            Relink file…
          </Button>
          {!isMissing && (
            <>
              <Button
                variant="secondary"
                size="sm"
                data-testid="confirm-changed-file-button"
                disabled={isRelinking}
                onClick={onConfirmChangedInPlace}
              >
                <FileCheck />
                Use updated file
              </Button>
              <Button
                variant="secondary"
                size="sm"
                data-testid="open-as-new-document-button"
                disabled={isRelinking}
                onClick={onOpenAsNewDocument}
              >
                <FilePlus2 />
                Open as a new document
              </Button>
            </>
          )}
          <Button variant="outline" size="sm" onClick={onCloseTab}>
            Close tab
          </Button>
        </div>
      )}
      {(annotations.length > 0 || bookmarksCount > 0) && (
        <div
          data-testid="preserved-notes-summary"
          className="w-full max-w-lg rounded-md border bg-muted/20 p-3 text-left text-xs"
        >
          <p className="mb-1.5 font-medium text-foreground">
            Saved records kept (
            {recordCounts ?? `${annotations.length} highlights, ${bookmarksCount} bookmarks`})
          </p>
          {annotations.length > 0 && (
            <ul className="max-h-40 divide-y overflow-y-auto">
              {annotations.map((annotation) => (
                <li
                  key={annotation.id}
                  data-testid="preserved-annotation-item"
                  className="py-1.5 text-xs"
                >
                  {annotation.excerptText && (
                    <p className="truncate font-medium text-foreground">
                      “{annotation.excerptText}”
                    </p>
                  )}
                  {annotation.note && (
                    <p className="truncate text-muted-foreground">{annotation.note}</p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Mounted as a sibling *after* `<Viewer>` inside `DocumentTab`. React runs
 * sibling passive cleanups in tree order, so this cleanup is guaranteed to fire
 * after `<Viewer>`'s unmount effect has synchronously called `onCursorChange`,
 * keeping all viewers callback-only without touching the store directly.
 */
function UnmountSentinel({ documentId }: { documentId: string }) {
  const registerMountedViewer = useStudySyncStore((state) => state.registerMountedViewer);
  useEffect(() => registerMountedViewer(documentId), [registerMountedViewer, documentId]);
  return null;
}

function DocumentTab({
  document,
  isActive,
  nestingTargetTitle,
  onClearNestingTarget,
  onCloseTab,
  onRegisterPopoverLayer,
}: {
  document: StudyDocument;
  isActive: boolean;
  nestingTargetTitle: string | null;
  onClearNestingTarget: () => void;
  onCloseTab: () => void;
  onRegisterPopoverLayer: (documentId: string, element: HTMLDivElement | null) => void;
}) {
  const content = useStudySyncStore((state) => state.content);
  const sourceStatus = useStudySyncStore(
    (state) => state.documentSourceStatuses[document.id] ?? null,
  );
  const sourceVerification = useStudySyncStore(
    (state) => state.documentSourceVerifications[document.id],
  );
  const relinkedNonce = useStudySyncStore(
    (state) => state.relinkedNonceByDocumentId[document.id] ?? 0,
  );
  const relinkDocument = useStudySyncStore((state) => state.relinkDocument);
  const openAsNewDocument = useStudySyncStore((state) => state.openAsNewDocument);
  const cancelRelinkLayoutConflict = useStudySyncStore((state) => state.cancelRelinkLayoutConflict);
  const pendingLayoutConflict = useStudySyncStore(
    (state) => state.pendingRelinkLayoutConflicts[document.id] ?? null,
  );
  const isRelinking = useStudySyncStore((state) =>
    Boolean(state.relinkingDocumentIds[document.id]),
  );
  const verifyDocumentSource = useStudySyncStore((state) => state.verifyDocumentSource);
  const annotations = useStudySyncStore((state) => state.annotations);
  const hasUndoableAnnotation = useStudySyncStore((state) =>
    selectHasUndoableAnnotationDeletion(state, document.id),
  );
  const latestUndoableKind = useStudySyncStore((state) =>
    selectLatestUndoableDeletionKind(state, document.id),
  );
  const cards = useStudySyncStore((state) => state.cards);
  const allBookmarks = useStudySyncStore((state) => state.bookmarks);
  const readingPreferences = useStudySyncStore((state) => state.readingPreferences);
  const updateReadingPreferences = useStudySyncStore((state) => state.updateReadingPreferences);
  const isPdf = document.format === 'pdf';
  const pdfLayout = useStudySyncStore((state) =>
    isPdf ? state.pdfLayouts[document.id] : undefined,
  );
  const loadPdfLayout = useStudySyncStore((state) => state.loadPdfLayout);
  const savePdfLayout = useStudySyncStore((state) => state.savePdfLayout);
  const addBookmark = useStudySyncStore((state) => state.addBookmark);
  const removeBookmark = useStudySyncStore((state) => state.removeBookmark);
  const restoreBookmark = useStudySyncStore((state) => state.restoreBookmark);
  const createAnnotationFromSelection = useStudySyncStore(
    (state) => state.createAnnotationFromSelection,
  );
  const updateAnnotation = useStudySyncStore((state) => state.updateAnnotation);
  const reanchorAnnotation = useStudySyncStore((state) => state.reanchorAnnotation);
  const removeAnnotation = useStudySyncStore((state) => state.removeAnnotation);
  const undoRemoveAnnotation = useStudySyncStore((state) => state.undoRemoveAnnotation);
  const jumpRequest = useStudySyncStore((state) =>
    state.jumpRequest?.documentId === document.id ? state.jumpRequest : null,
  );
  const setSelection = useStudySyncStore((state) => state.setSelection);
  const completeJump = useStudySyncStore((state) => state.completeJump);
  const reportCursor = useStudySyncStore((state) => state.reportCursor);
  const reportDocumentTitle = useStudySyncStore((state) => state.reportDocumentTitle);
  const setDocumentBilingualSwapped = useStudySyncStore(
    (state) => state.setDocumentBilingualSwapped,
  );
  const reportAnchorVerification = useStudySyncStore((state) => state.reportAnchorVerification);
  const immersive = useStudySyncStore((state) => state.immersive);
  const isExcerpting = useStudySyncStore((state) => state.isExcerpting);
  const excerptingAnnotationIdsList = useStudySyncStore((state) => state.excerptingAnnotationIds);
  const excerptSelection = useStudySyncStore((state) => state.excerptSelection);
  const excerptAnnotation = useStudySyncStore((state) => state.excerptAnnotation);
  const showAnnotationCard = useStudySyncStore((state) => state.showAnnotationCard);

  const highlights = useMemo(
    () => selectHighlights(annotations, document.id),
    [annotations, document.id],
  );
  const documentAnnotations = useMemo(
    () => selectDocumentAnnotations(annotations, document.id),
    [annotations, document.id],
  );
  const cardSourceAnnotationIds = useMemo(
    () => new Set(cards.flatMap((card) => card.annotationIds)),
    [cards],
  );
  const documentLinkedCardsCount = useMemo(() => {
    const docAnnotationIds = new Set(documentAnnotations.map((annotation) => annotation.id));
    if (docAnnotationIds.size === 0) return 0;
    return cards.filter((card) => card.annotationIds.some((id) => docAnnotationIds.has(id))).length;
  }, [cards, documentAnnotations]);
  const excerptingAnnotationIds = useMemo(
    () => new Set(excerptingAnnotationIdsList),
    [excerptingAnnotationIdsList],
  );
  const bookmarks = useMemo(
    () => selectBookmarks(allBookmarks, document.id),
    [allBookmarks, document.id],
  );
  const onCursorChange = useCallback(
    (anchor: AnchorLocation, progress?: number) => reportCursor(document.id, anchor, progress),
    [reportCursor, document.id],
  );
  const onPreferencesChange = useCallback(
    (patch: Partial<typeof readingPreferences>) => {
      void updateReadingPreferences(patch);
    },
    [updateReadingPreferences],
  );
  const pdfLayoutLoaded = pdfLayout !== undefined;
  useEffect(() => {
    if (isPdf && !pdfLayoutLoaded) void loadPdfLayout(document.id);
  }, [isPdf, pdfLayoutLoaded, loadPdfLayout, document.id]);
  const onPdfLayoutChange = useCallback(
    (layout: PdfLayout) => {
      void savePdfLayout(document.id, layout);
    },
    [savePdfLayout, document.id],
  );
  const onAddBookmark = useCallback(
    (anchor: AnchorLocation, label?: string, sourceFileHash?: string) => {
      void addBookmark(document.id, anchor, label, sourceFileHash);
    },
    [addBookmark, document.id],
  );
  const onRemoveBookmark = useCallback(
    (bookmarkId: string) => {
      void removeBookmark(bookmarkId);
    },
    [removeBookmark],
  );
  const onRestoreBookmark = useCallback(
    (bookmarkId: string) => restoreBookmark(bookmarkId),
    [restoreBookmark],
  );
  const onCreateAnnotation = useCallback(
    (options?: { color?: string; note?: string }) => {
      void createAnnotationFromSelection(options);
    },
    [createAnnotationFromSelection],
  );
  const onUpdateAnnotation = useCallback(
    (annotationId: string, patch: AnnotationPatch) => updateAnnotation(annotationId, patch),
    [updateAnnotation],
  );
  const onDeleteAnnotation = useCallback(
    (annotationId: string) => {
      void removeAnnotation(annotationId);
    },
    [removeAnnotation],
  );
  const onUndoAnnotationDelete = useCallback(() => {
    const latestAnnotation = selectLatestUndoableAnnotationDeletion(
      useStudySyncStore.getState(),
      document.id,
    );
    if (!latestAnnotation) return;
    void undoRemoveAnnotation(
      latestAnnotation.opId > 0 ? latestAnnotation.opId : undefined,
      document.id,
    );
  }, [document.id, undoRemoveAnnotation]);
  const onExcerptSelection = useCallback(() => {
    void excerptSelection();
  }, [excerptSelection]);
  const onExcerptAnnotation = useCallback(
    (annotationId: string) => {
      void excerptAnnotation(annotationId);
    },
    [excerptAnnotation],
  );
  const onShowAnnotationCard = useCallback(
    (annotationId: string) => {
      showAnnotationCard(annotationId);
    },
    [showAnnotationCard],
  );
  const onDocumentTitle = useCallback(
    (title: string, sourceFileHash: string) => {
      void reportDocumentTitle(document.id, title, sourceFileHash);
    },
    [reportDocumentTitle, document.id],
  );
  const onBilingualSwappedChange = useCallback(
    (swapped: boolean) => {
      void setDocumentBilingualSwapped(document.id, swapped);
    },
    [setDocumentBilingualSwapped, document.id],
  );
  const registerPopoverLayer = useCallback(
    (element: HTMLDivElement | null) => onRegisterPopoverLayer(document.id, element),
    [onRegisterPopoverLayer, document.id],
  );
  const onSourceInvalidated = useCallback(() => {
    void verifyDocumentSource(document.id);
  }, [verifyDocumentSource, document.id]);
  const onRelinkFile = useCallback(() => {
    void relinkDocument(document.id, false);
  }, [relinkDocument, document.id]);

  if ((sourceStatus && sourceStatus.state !== 'ok') || pendingLayoutConflict) {
    const recoveryStatus = sourceStatus ?? {
      documentId: document.id,
      state: 'ok' as const,
      currentFileHash: document.fileHash,
      fileSizeBytes: null,
    };
    return (
      <SourceRecoveryDialog
        document={document}
        status={recoveryStatus}
        annotations={documentAnnotations}
        bookmarksCount={bookmarks.length}
        linkedCardsCount={documentLinkedCardsCount}
        pendingLayoutConflict={pendingLayoutConflict}
        isRelinking={isRelinking}
        onRelinkFile={onRelinkFile}
        onConfirmChangedInPlace={() => void relinkDocument(document.id, true)}
        onOpenAsNewDocument={() => void openAsNewDocument(document.id)}
        onResolveLayoutConflict={(choice) => {
          if (!pendingLayoutConflict || isRelinking) return;
          const { conflict, confirmInPlace } = pendingLayoutConflict;
          const resolution: DuplicatePdfLayoutResolution = {
            choice,
            originalFileHash: conflict.originalFileHash,
            targetFileHash: conflict.targetFileHash,
            duplicateDocumentId: conflict.duplicateDocumentId,
            originalLayout: conflict.originalLayout,
            duplicateLayout: conflict.duplicateLayout,
          };
          void relinkDocument(document.id, confirmInPlace, resolution);
        }}
        onCancelLayoutConflict={() => cancelRelinkLayoutConflict(document.id)}
        onCloseTab={onCloseTab}
      />
    );
  }

  if (sourceVerification?.phase === 'error') {
    return (
      <div
        data-testid="source-verification-error"
        className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm"
      >
        <p className="font-medium text-foreground">
          Could not verify {documentDisplayName(document)}
        </p>
        <p className="max-w-md text-xs text-muted-foreground">{sourceVerification.message}</p>
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" onClick={() => void verifyDocumentSource(document.id)}>
            Retry
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={onCloseTab}>
            Close tab
          </Button>
        </div>
      </div>
    );
  }

  // Gate reader content on restored tabs until source verification completes (#218).
  // Windowed-capable TXT tabs mount `TxtViewer` early so large files start their
  // hash-checked indexing pass immediately, while small TXT files still wait for
  // verification before streaming text.
  if (
    sourceVerification?.phase === 'pending' &&
    !(document.format === 'txt' && sourceVerification.allowWindowedTxtBootstrap)
  ) {
    return (
      <div
        data-testid="source-verification-pending"
        className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground"
      >
        Checking {documentDisplayName(document)}…
      </div>
    );
  }

  // The viewer reads its layout once, on mount, so it waits for the saved one
  // rather than opening in the default and jumping.
  if (isPdf && !pdfLayout) {
    return (
      <div className="p-6 text-sm text-muted-foreground">
        Opening {documentDisplayName(document)}…
      </div>
    );
  }

  // Safe: the entry is looked up by this document's own format.
  const Viewer = viewerRegistry[document.format] as ComponentType<DocumentViewerProps>;
  return (
    <ReaderPopoverSlotProvider register={registerPopoverLayer}>
      <Viewer
        key={`${document.id}:${relinkedNonce}`}
        document={document}
        isActive={isActive}
        chromeHidden={immersive}
        content={content}
        highlights={highlights}
        jumpRequest={jumpRequest}
        onSelectionChange={setSelection}
        onJumpHandled={completeJump}
        onCursorChange={onCursorChange}
        preferences={readingPreferences}
        onPreferencesChange={onPreferencesChange}
        {...(pdfLayout ? { pdfLayout, onPdfLayoutChange } : {})}
        {...(document.format === 'epub' ? { onBilingualSwappedChange } : {})}
        bookmarks={bookmarks}
        onAddBookmark={onAddBookmark}
        onRemoveBookmark={onRemoveBookmark}
        onRestoreBookmark={onRestoreBookmark}
        annotations={documentAnnotations}
        onCreateAnnotation={onCreateAnnotation}
        onUpdateAnnotation={onUpdateAnnotation}
        onDeleteAnnotation={onDeleteAnnotation}
        canUndoAnnotationDelete={hasUndoableAnnotation}
        canUndoAnnotationCommand={latestUndoableKind === 'annotation'}
        onUndoAnnotationDelete={onUndoAnnotationDelete}
        cardSourceAnnotationIds={cardSourceAnnotationIds}
        excerptingAnnotationIds={excerptingAnnotationIds}
        onExcerptSelection={onExcerptSelection}
        onExcerptAnnotation={onExcerptAnnotation}
        onShowAnnotationCard={onShowAnnotationCard}
        canExcerpt={!isExcerpting}
        excerptTargetTitle={nestingTargetTitle}
        onClearExcerptTarget={onClearNestingTarget}
        onDocumentTitle={onDocumentTitle}
        onAnchorVerificationChange={reportAnchorVerification}
        onReanchorAnnotation={reanchorAnnotation}
        onSourceInvalidated={onSourceInvalidated}
        onCloseTab={onCloseTab}
        onRelinkFile={onRelinkFile}
        isRelinking={isRelinking}
      />
      <UnmountSentinel key={`sentinel:${document.id}:${relinkedNonce}`} documentId={document.id} />
    </ReaderPopoverSlotProvider>
  );
}
