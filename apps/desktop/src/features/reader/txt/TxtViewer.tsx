import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import {
  type CSSProperties,
  memo,
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type UIEvent,
} from 'react';

import { PanelLeft } from 'lucide-react';

import { localHighlights, useAnnotationsController } from '@/features/reader/AnnotationsPanel';
import {
  BOOKMARK_CHANGED_MESSAGE,
  formatNeedsReviewSummary,
  needsHashVerification,
  PASSAGE_CHANGED_MESSAGE,
} from '@/features/reader/anchorVerification';
import { BookmarkToggleButton, useBookmarksController } from '@/features/reader/BookmarksPanel';
import { useFocusPageOnActivate } from '@/features/reader/focusPage';
import { GoToField, parseGoToInput, useGoToField } from '@/features/reader/GoToField';
import {
  SEARCH_HIGHLIGHT_COLOR,
  SEARCH_HIGHLIGHT_ID,
  SEARCH_MATCH_COLOR,
  searchMatchId,
  ToolbarSearchField,
  useDocumentSearch,
} from '@/features/reader/DocumentSearch';
import {
  annotationAtPoint,
  focusInReaderPopover,
  selectionViewportRect,
  type ViewportRect,
} from '@/features/reader/markup/geometry';
import { MarkupBar, MarkupToggleButton } from '@/features/reader/markup/MarkupBar';
import { SelectionPopover } from '@/features/reader/markup/SelectionPopover';
import { useSelectionPopover } from '@/features/reader/markup/useSelectionPopover';
import { ReaderNavigator } from '@/features/reader/navigator/NavigatorSidebar';
import { useNavigator } from '@/features/reader/navigator/useNavigator';
import { PULSE_MS } from '@/features/reader/pulse';
import { ReaderNotice, ReaderPopoverLayer } from '@/features/reader/ReaderNotice';
import {
  HistoryButtons,
  ReaderToolbar,
  ToolbarButton,
  ToolbarSeparator,
  ToolbarTitle,
} from '@/features/reader/ReaderToolbar';
import { AppearanceMenu, useAppearancePanel } from '@/features/reader/appearance/AppearancePopover';
import {
  measureCharWidth,
  rootFontSizePx,
  singleColumnPage,
} from '@/features/reader/appearance/measure';
import {
  DEFAULT_SERIF_STACK,
  fontStack,
  pageFooterStyle,
  pageSurfaceStyle,
} from '@/features/reader/appearance/themes';
import { resolvePageTransition } from '@/features/reader/appearance/transition';
import { useResolvedReadingTheme } from '@/features/reader/appearance/useResolvedTheme';
import {
  animatePageTurn,
  cancelPageTurn,
  type TurnDirection,
  usePageTurnGestures,
  zoneCursor,
} from '@/features/reader/paging/pageTurn';
import { PageTurnChevrons } from '@/features/reader/paging/PageTurnChevrons';
import { computeScrollPageStep } from '@/features/reader/paging/scrollStep';
import {
  ReaderFooter,
  type ScrubberModel,
  scrubberSearchMarks,
} from '@/features/reader/progress/ReaderFooter';
import { useBackChip } from '@/features/reader/progress/useBackChip';
import {
  asTxtAnchor,
  paint,
  type PaintedRange,
  type Segment,
  segmentRow,
} from '@/features/reader/txt/rowSegments';
import {
  chapterAt,
  chapterStartRows,
  headingId,
  headingIndexAt,
  headingOutline,
} from '@/features/reader/txt/chapters';
import {
  findTxtReanchorSuggestion,
  verifyTxtAnnotation,
  verifyTxtBookmark,
} from '@/features/reader/txt/txtAnchorVerification';
import { useJumpHistory, useSearchTrip } from '@/features/reader/useJumpHistory';
import { useMarkupToolbar, useReaderCommands } from '@/features/reader/useReaderCommands';
import { documentDisplayName } from '@/lib/documentTitles';
import { formatLocationWithSuffix } from '@/lib/sourceAttribution';
import { cn, describeError } from '@/lib/utils';
import {
  type AnchorVerificationStatus,
  type Annotation,
  type Bookmark,
  DEFAULT_READING_PREFERENCES,
  type DocumentContentReader,
  type DocumentViewerProps,
  type ReaderSelection,
  type ReadingPreferences,
  type TextWindowSearchMatch,
  type TextWindowSessionInfo,
  type TxtAnchor,
} from '@/types/domain';

import {
  blockIndexForRow,
  buildTxtDisplayBlocks,
  detectHardWrappedText,
  joinerTextBetween,
  rangeCoveringBreak,
  type TxtDisplayBlock,
} from './hardWrap';
import {
  caretPointFromClient,
  domBoundaryAtUnit,
  UNIT_ATTRIBUTE,
  UNIT_END_ATTRIBUTE,
  unitAtBoundary,
} from './selectionMapping';
import { type TxtSearchMatch, TxtTextModel } from './textModel';
import {
  TXT_WINDOW_EDGE_MARGIN,
  TXT_WINDOW_SIZE,
  TXT_WINDOW_STEP,
  type TxtReaderModel,
  WindowedTxtModel,
} from './windowedTextModel';

export const ROW_ESTIMATE_PX = 26;
/** Without headings, Page Up and Page Down on the scrubber move a tenth. */
const SCRUB_STEP = 0.1;
const OVERSCAN_ROWS = 12;
const CURSOR_DEBOUNCE_MS = 400;
/** A long file should fill in steadily, not re-render for every 64 KiB chunk. */
const PUBLISH_INTERVAL_MS = 100;

type TxtViewerSearchMatch = TxtSearchMatch | TextWindowSearchMatch;

function isSourceChangedError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'source_changed'
  );
}

interface LoadState {
  model: TxtReaderModel;
  rowCount: number;
  complete: boolean;
  hadReplacements: boolean;
  error: string | null;
  windowStartRow: number;
  windowLength: number;
  sessionInfo: TextWindowSessionInfo | null;
  invalidated: boolean;
}

function useTextDocument(
  content: DocumentContentReader,
  documentId: string,
  encoding: string,
  initialCursor: TxtAnchor | null,
  navSeqRef: React.MutableRefObject<number>,
  onWindowLoadError: (seq: number) => void,
  onSourceInvalidated: () => void,
) {
  const [state, setState] = useState<LoadState>(() => ({
    model: new TxtTextModel(),
    rowCount: 1,
    complete: false,
    hadReplacements: false,
    error: null,
    windowStartRow: 0,
    windowLength: 1,
    sessionInfo: null,
    invalidated: false,
  }));
  const sessionRef = useRef<TextWindowSessionInfo | null>(null);
  const windowLoadingRef = useRef(false);
  const initialCursorRef = useRef(initialCursor);
  const onWindowLoadErrorRef = useRef(onWindowLoadError);
  const onSourceInvalidatedRef = useRef(onSourceInvalidated);
  useEffect(() => {
    onWindowLoadErrorRef.current = onWindowLoadError;
    onSourceInvalidatedRef.current = onSourceInvalidated;
  }, [onWindowLoadError, onSourceInvalidated]);

  const invalidateSession = useCallback(() => {
    sessionRef.current = null;
    windowLoadingRef.current = false;
    navSeqRef.current += 1;
    setState((prev) => (prev.invalidated ? prev : { ...prev, invalidated: true }));
    onSourceInvalidatedRef.current();
  }, [navSeqRef]);

  useEffect(() => {
    const streamModel = new TxtTextModel();
    const controller = new AbortController();
    let cancelled = false;
    let activeSessionId: string | null = null;
    sessionRef.current = null;
    windowLoadingRef.current = false;
    navSeqRef.current += 1;

    let lastPublish = -Infinity;
    const publishStream = (error: string | null, invalidated = false) =>
      setState({
        model: streamModel,
        rowCount: streamModel.rowCount,
        complete: streamModel.complete,
        hadReplacements: streamModel.hadReplacements,
        error,
        windowStartRow: 0,
        windowLength: streamModel.rowCount,
        sessionInfo: null,
        invalidated,
      });

    const startStream = () =>
      content
        .readTextStream(
          documentId,
          encoding,
          (chunk) => {
            if (cancelled || controller.signal.aborted) return;
            streamModel.append(chunk);
            const now = performance.now();
            if (chunk.isLast || now - lastPublish >= PUBLISH_INTERVAL_MS) {
              lastPublish = now;
              publishStream(null);
            }
          },
          controller.signal,
        )
        .catch((error: unknown) => {
          if (!cancelled && !controller.signal.aborted) publishStream(describeError(error));
        });

    const load = async () => {
      if (content.openTextWindowSession && content.readTextWindow) {
        const info = await content.openTextWindowSession(documentId, encoding, controller.signal);
        if (cancelled || controller.signal.aborted) {
          if (info) void content.closeTextWindowSession?.(info.sessionId);
          return;
        }
        if (info) {
          activeSessionId = info.sessionId;
          sessionRef.current = info;
          let targetRow = 0;
          const cursor = initialCursorRef.current;
          if (
            cursor &&
            cursor.startByteOffset <= info.totalBytes &&
            content.resolveTextWindowOffset
          ) {
            const pos = await content.resolveTextWindowOffset(
              info.sessionId,
              cursor.startByteOffset,
            );
            if (cancelled || controller.signal.aborted) return;
            targetRow = pos.rowIndex;
          }
          const startRow = Math.max(
            0,
            Math.min(
              targetRow - Math.floor(TXT_WINDOW_SIZE / 2),
              Math.max(0, info.totalRows - TXT_WINDOW_SIZE),
            ),
          );
          const slice = await content.readTextWindow(info.sessionId, startRow, TXT_WINDOW_SIZE);
          if (cancelled || controller.signal.aborted) return;
          const windowed = new WindowedTxtModel(info, slice.startRow, slice.rows);
          setState({
            model: windowed,
            rowCount: info.totalRows,
            complete: true,
            hadReplacements: info.hadReplacements,
            error: null,
            windowStartRow: slice.startRow,
            windowLength: slice.rows.length,
            sessionInfo: info,
            invalidated: false,
          });
          return;
        }
      }
      await startStream();
    };

    load().catch((error: unknown) => {
      if (cancelled || controller.signal.aborted) return;
      if (isSourceChangedError(error)) {
        sessionRef.current = null;
        publishStream(describeError(error), true);
        onSourceInvalidatedRef.current();
        return;
      }
      publishStream(describeError(error));
    });

    return () => {
      cancelled = true;
      controller.abort();
      navSeqRef.current += 1;
      windowLoadingRef.current = false;
      sessionRef.current = null;
      if (activeSessionId) {
        void content.closeTextWindowSession?.(activeSessionId);
      }
    };
  }, [content, documentId, encoding, navSeqRef]);

  const cancelWindowLoad = useCallback(() => {
    windowLoadingRef.current = false;
  }, []);

  const loadWindow = useCallback(
    async (requestedStartRow: number, seq: number): Promise<WindowedTxtModel | null> => {
      const info = sessionRef.current;
      if (!info || !content.readTextWindow) {
        onWindowLoadErrorRef.current(seq);
        return null;
      }
      if (seq !== navSeqRef.current) {
        return null;
      }
      const maxStart = Math.max(0, info.totalRows - TXT_WINDOW_SIZE);
      const startRow = Math.max(0, Math.min(requestedStartRow, maxStart));
      windowLoadingRef.current = true;
      try {
        const slice = await content.readTextWindow(info.sessionId, startRow, TXT_WINDOW_SIZE);
        if (seq !== navSeqRef.current || sessionRef.current?.sessionId !== info.sessionId) {
          return null;
        }
        const windowed = new WindowedTxtModel(info, slice.startRow, slice.rows);
        setState((prev) =>
          prev.sessionInfo?.sessionId === info.sessionId && !prev.invalidated
            ? {
                ...prev,
                model: windowed,
                windowStartRow: slice.startRow,
                windowLength: slice.rows.length,
              }
            : prev,
        );
        return windowed;
      } catch (error) {
        if (isSourceChangedError(error)) {
          invalidateSession();
        }
        onWindowLoadErrorRef.current(seq);
        return null;
      } finally {
        if (seq === navSeqRef.current) {
          windowLoadingRef.current = false;
        }
      }
    },
    [content, invalidateSession, navSeqRef],
  );

  return {
    ...state,
    loadWindow,
    cancelWindowLoad,
    invalidateSession,
    isWindowLoading: () => windowLoadingRef.current,
  };
}

const TxtJoiner = memo(function TxtJoiner({
  unit,
  unitEnd,
  text,
  range,
  pulsingAnnotationId,
}: {
  unit: number;
  unitEnd: number;
  text: string;
  range: PaintedRange | null;
  pulsingAnnotationId: string | null;
}) {
  if (text.length === 0) return null;
  const attrs = {
    [UNIT_ATTRIBUTE]: unit,
    [UNIT_END_ATTRIBUTE]: unitEnd,
  };
  if (!range) {
    return <span {...attrs}>{text}</span>;
  }
  const style: CSSProperties & Record<'--anchor-pulse-color', string> =
    range.style === 'underline'
      ? {
          textDecorationLine: 'underline',
          textDecorationColor: range.color,
          textDecorationThickness: '0.18em',
          textUnderlineOffset: '0.2em',
          '--anchor-pulse-color': range.color,
        }
      : {
          backgroundColor: range.color,
          color: '#000',
          '--anchor-pulse-color': range.color,
        };
  return (
    <span
      {...attrs}
      data-annotation-id={range.annotationId}
      data-annotation-style={range.style}
      style={style}
      className={cn(pulsingAnnotationId === range.annotationId && 'anchor-pulse')}
    >
      {text}
    </span>
  );
});

const TxtRow = memo(function TxtRow({
  segments,
  pulsingAnnotationId,
}: {
  segments: Segment[];
  pulsingAnnotationId: string | null;
}) {
  return (
    <>
      {segments.map(({ unit, text, range, endsNote }) => {
        const unitAttribute = { [UNIT_ATTRIBUTE]: unit };
        if (!range) {
          return (
            <span key={unit} {...unitAttribute}>
              {text}
            </span>
          );
        }
        const style: CSSProperties & Record<'--anchor-pulse-color', string> =
          range.style === 'underline'
            ? {
                textDecorationLine: 'underline',
                textDecorationColor: range.color,
                textDecorationThickness: '0.18em',
                textUnderlineOffset: '0.2em',
                '--anchor-pulse-color': range.color,
              }
            : {
                backgroundColor: range.color,
                color: '#000',
                '--anchor-pulse-color': range.color,
              };
        // The note marker is a `::after` box, so it adds no text and moves no offset.
        return (
          <span
            key={unit}
            {...unitAttribute}
            data-annotation-id={range.annotationId}
            data-annotation-style={range.style}
            data-note-end={endsNote ? '' : undefined}
            style={style}
            className={cn(pulsingAnnotationId === range.annotationId && 'anchor-pulse')}
          >
            {text}
          </span>
        );
      })}
    </>
  );
});

/**
 * Virtualized TXT reader. Rows come from {@link TxtTextModel}, which also owns
 * every conversion between DOM positions and source bytes.
 */
export function TxtViewer({
  document,
  isActive,
  content,
  highlights,
  jumpRequest,
  onSelectionChange,
  onJumpHandled,
  onCursorChange,
  chromeHidden = false,
  preferences,
  onPreferencesChange,
  bookmarks,
  onAddBookmark,
  onRemoveBookmark,
  onRestoreBookmark,
  annotations,
  onCreateAnnotation,
  onUpdateAnnotation,
  onDeleteAnnotation,
  canUndoAnnotationDelete,
  canUndoAnnotationCommand,
  onUndoAnnotationDelete,
  cardSourceAnnotationIds,
  excerptingAnnotationIds,
  onExcerptSelection,
  onExcerptAnnotation,
  onShowAnnotationCard,
  canExcerpt,
  excerptTargetTitle,
  onClearExcerptTarget,
  onAnchorVerificationChange,
  onReanchorAnnotation,
  onSourceInvalidated,
}: DocumentViewerProps<'txt'>) {
  const [initialCursor] = useState(() => asTxtAnchor(document.lastCursorAnchor));
  const navSeqRef = useRef(0);
  const pendingWindowScrollRef = useRef<
    | {
        kind: 'jump';
        navSeq: number;
        globalRow: number;
        align: 'start' | 'center' | 'end';
        pin: boolean;
      }
    | { kind: 'preserve'; navSeq: number; globalRow: number; offsetDelta: number }
    | null
  >(null);
  const onWindowLoadError = useCallback((failedSeq: number) => {
    if (pendingWindowScrollRef.current?.navSeq === failedSeq) {
      pendingWindowScrollRef.current = null;
    }
  }, []);
  const handleSourceInvalidated = useCallback(() => {
    onSourceInvalidated?.();
  }, [onSourceInvalidated]);
  const load = useTextDocument(
    content,
    document.id,
    document.encoding,
    initialCursor,
    navSeqRef,
    onWindowLoadError,
    handleSourceInvalidated,
  );
  const {
    model,
    rowCount,
    complete,
    windowStartRow,
    windowLength,
    loadWindow,
    cancelWindowLoad,
    invalidateSession,
    isWindowLoading,
    invalidated: sessionInvalidated,
  } = load;
  const documentId = document.id;
  // Snapshot the source hash this text stream was opened from (#125).
  const [sourceFileHash] = useState(document.fileHash);
  const scrollRef = useRef<HTMLDivElement>(null);
  const readerAreaRef = useRef<HTMLDivElement>(null);

  const [localPreferences, setLocalPreferences] = useState<ReadingPreferences>(
    () => preferences ?? DEFAULT_READING_PREFERENCES,
  );
  const effectivePreferences = preferences ?? localPreferences;
  const effectiveTransition = resolvePageTransition(effectivePreferences, { scrolled: true });
  const preferencesPanel = useAppearancePanel();
  const theme = useResolvedReadingTheme(effectivePreferences.theme);
  const fontFamily = fontStack(effectivePreferences.fontFamily) ?? DEFAULT_SERIF_STACK;
  // Measure the base (100%) advance so font size scales glyphs without changing page width.
  const page = singleColumnPage(
    measureCharWidth(fontFamily, rootFontSizePx()),
    effectivePreferences.margins,
    effectivePreferences.pageWidth,
  );

  const updatePreferences = (patch: Partial<ReadingPreferences>) => {
    setLocalPreferences((prev) => ({ ...(preferences ?? prev), ...patch }));
    onPreferencesChange?.(patch);
  };

  // Rows holding the selection's ends stay rendered: if the browser's selection
  // endpoints left the DOM, scrolling away would silently destroy the selection.
  const [pinnedRows, setPinnedRows] = useState<readonly number[]>([]);
  const [activeSelection, setActiveSelection] = useState<ReaderSelection | null>(null);
  const [missedJump, setMissedJump] = useState(false);
  // Which load the malformed-bytes notice was closed for: reopening the file with
  // another encoding is a new decode, and its malformed bytes deserve a new warning.
  const loadKey = `${document.id}\u0000${document.encoding}`;
  const [replacementsClosedFor, setReplacementsClosedFor] = useState<string | null>(null);
  const [joinWrappedOverride, setJoinWrappedOverride] = useState<{
    key: string;
    value: boolean;
  } | null>(null);

  // The model's headings list only grows; its length stands in for its contents.
  const headingCount = model.headings.length;
  const headings = useMemo(
    () => model.headings.slice(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [model, headingCount],
  );
  const headingRowSet = useMemo(() => new Set(headings.map((h) => h.row)), [headings]);

  // Detect hard-wrapped prose (e.g. Gutenberg ~70-char lines) so lines reflow
  // smoothly at any text size without comb-like stubs (#259).
  const hardWrap = useMemo(() => {
    if (windowLength === 0) return { isHardWrapped: false, wrapColumn: 70 };
    return detectHardWrappedText(windowLength, (row) => model.rowText(row), windowStartRow);
    // `rowCount` and `complete` stand in for the mutable stream model's loaded length.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, rowCount, complete, windowStartRow, windowLength]);

  const joinWrappedLines =
    joinWrappedOverride?.key === loadKey ? joinWrappedOverride.value : hardWrap.isHardWrapped;

  const displayBlocks: readonly TxtDisplayBlock[] | null = useMemo(() => {
    if (!joinWrappedLines) return null;
    return buildTxtDisplayBlocks(windowStartRow, windowLength, (row) => model.rowText(row), {
      wrapColumn: hardWrap.wrapColumn,
      headingRows: headingRowSet,
    });
    // `rowCount` and `complete` stand in for the mutable stream model's loaded length.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    joinWrappedLines,
    model,
    rowCount,
    complete,
    windowStartRow,
    windowLength,
    hardWrap.wrapColumn,
    headingRowSet,
  ]);

  const virtualItemCount = displayBlocks ? displayBlocks.length : windowLength;
  const blockForGlobalRow = useCallback(
    (globalRow: number): number => {
      if (displayBlocks) return blockIndexForRow(displayBlocks, globalRow);
      return Math.max(0, Math.min(globalRow - windowStartRow, Math.max(0, windowLength - 1)));
    },
    [displayBlocks, windowStartRow, windowLength],
  );
  const globalRowOfBlock = useCallback(
    (blockIndex: number): number => {
      if (displayBlocks) {
        return displayBlocks[blockIndex]?.startRow ?? windowStartRow;
      }
      return windowStartRow + blockIndex;
    },
    [displayBlocks, windowStartRow],
  );
  const lastGlobalRowOfBlock = useCallback(
    (blockIndex: number): number => {
      if (displayBlocks) {
        return displayBlocks[blockIndex]?.endRow ?? windowStartRow;
      }
      return windowStartRow + blockIndex;
    },
    [displayBlocks, windowStartRow],
  );

  const history = useJumpHistory<{ scrollTop: number; row: number }>();
  const pushHistory = history.push;
  const searchTrip = useSearchTrip(pushHistory);
  const backChip = useBackChip(history.canGoBack);
  const offerBackChip = backChip.offer;
  const markup = useMarkupToolbar();
  const [currentRow, setCurrentRow] = useState(0);
  const currentRowRef = useRef(0);
  useEffect(() => {
    currentRowRef.current = currentRow;
  }, [currentRow]);
  /** Scrolled to the very end, where the last rows can never reach the top. */
  const [atEnd, setAtEnd] = useState(false);
  /**
   * The row a jump asked for. Near the end of the file the scroll offset clamps, so
   * the row at the top is not the row that was asked for; until the reader scrolls,
   * the jump's row is where they are (otherwise ⌥↑ from the last chapter is stuck).
   */
  const pinnedRow = useRef<number | null>(null);
  const unpin = () => {
    pinnedRow.current = null;
  };
  const pageRef = useRef<HTMLDivElement>(null);
  const cancelTurnAnimation = useCallback(() => {
    if (pageRef.current) cancelPageTurn(pageRef.current);
  }, []);
  const [annotationPulsingId, setAnnotationPulsingId] = useState<string | null>(null);
  const annotationPulseTimerRef = useRef<number | null>(null);

  // eslint-disable-next-line react-hooks/incompatible-library -- used only in this component, never memoized across renders.
  const virtualizer = useVirtualizer({
    count: virtualItemCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_ESTIMATE_PX,
    overscan: OVERSCAN_ROWS,
    rangeExtractor: (range) => {
      const rows = new Set(defaultRangeExtractor(range));
      for (const row of pinnedRows) {
        if (row < windowStartRow || row >= windowStartRow + windowLength) continue;
        const local = blockForGlobalRow(row);
        if (local >= 0 && local < range.count) rows.add(local);
      }
      return [...rows].sort((a, b) => a - b);
    },
  });

  const activeWindowJumpRef = useRef<{ nonce: number; seq: number } | null>(null);
  const onJumpHandledRef = useRef(onJumpHandled);
  useEffect(() => {
    onJumpHandledRef.current = onJumpHandled;
  });

  const settleSupersededWindowJump = useCallback(() => {
    const superseded = activeWindowJumpRef.current;
    if (superseded === null) return;
    activeWindowJumpRef.current = null;
    // Settle a cross-window store jump superseded by newer navigation without
    // showing a false out-of-range notice (`completeJump` checks the nonce, #197).
    onJumpHandledRef.current(superseded.nonce);
  }, []);

  const beginNavigation = useCallback(() => {
    navSeqRef.current += 1;
    pendingWindowScrollRef.current = null;
    cancelWindowLoad();
    settleSupersededWindowJump();
    return navSeqRef.current;
  }, [cancelWindowLoad, settleSupersededWindowJump]);

  useLayoutEffect(() => {
    const pending = pendingWindowScrollRef.current;
    if (!pending) return;
    if (pending.navSeq !== navSeqRef.current) {
      pendingWindowScrollRef.current = null;
      return;
    }
    if (pending.globalRow < windowStartRow || pending.globalRow >= windowStartRow + windowLength) {
      return;
    }
    pendingWindowScrollRef.current = null;
    const localIndex = blockForGlobalRow(pending.globalRow);
    if (pending.kind === 'jump') {
      if (pending.pin) pinnedRow.current = pending.globalRow;
      setCurrentRow(pending.globalRow);
      setAtEnd(false);
      virtualizer.scrollToIndex(localIndex, { align: pending.align });
    } else {
      virtualizer.scrollToIndex(localIndex, { align: 'start' });
      const scroller = scrollRef.current;
      if (scroller && pending.offsetDelta !== 0) {
        scroller.scrollTop += pending.offsetDelta;
      }
    }
  }, [windowStartRow, windowLength, blockForGlobalRow, virtualizer]);

  const scrollToGlobalRow = useCallback(
    (
      globalRow: number,
      align: 'start' | 'center' | 'end' = 'start',
      {
        pin = false,
        seq,
        onSettled,
        onSuperseded,
      }: {
        pin?: boolean;
        seq?: number;
        onSettled?: (loaded: WindowedTxtModel | true | null) => void;
        onSuperseded?: () => void;
      } = {},
    ) => {
      if (sessionInvalidated) {
        onSettled?.(null);
        return;
      }
      if (seq !== undefined && seq !== navSeqRef.current) {
        onSuperseded?.();
        return;
      }
      const target = Math.max(0, Math.min(globalRow, Math.max(0, rowCount - 1)));
      cancelTurnAnimation();
      const inLoadedWindow =
        model.kind === 'stream' ||
        (target >= windowStartRow + (windowStartRow > 0 ? 50 : 0) &&
          target <
            windowStartRow + windowLength - (windowStartRow + windowLength < rowCount ? 50 : 0));
      if (inLoadedWindow) {
        if (seq === undefined) {
          beginNavigation();
        } else {
          pendingWindowScrollRef.current = null;
          cancelWindowLoad();
        }
        if (pin) pinnedRow.current = target;
        setCurrentRow(target);
        setAtEnd(false);
        virtualizer.scrollToIndex(blockForGlobalRow(target), { align });
        onSettled?.(true);
        return;
      }
      const activeSeq = seq ?? beginNavigation();
      pendingWindowScrollRef.current = {
        kind: 'jump',
        navSeq: activeSeq,
        globalRow: target,
        align,
        pin,
      };
      const desiredStart = Math.max(
        0,
        Math.min(target - Math.floor(TXT_WINDOW_SIZE / 2), Math.max(0, rowCount - TXT_WINDOW_SIZE)),
      );
      void loadWindow(desiredStart, activeSeq).then((loaded) => {
        if (activeSeq !== navSeqRef.current) {
          onSuperseded?.();
          return;
        }
        onSettled?.(loaded);
      });
    },
    [
      sessionInvalidated,
      rowCount,
      cancelTurnAnimation,
      model.kind,
      windowStartRow,
      windowLength,
      beginNavigation,
      cancelWindowLoad,
      blockForGlobalRow,
      virtualizer,
      loadWindow,
    ],
  );

  // ---- Selection -----------------------------------------------------------

  const hasSelection = useRef(false);
  /**
   * Model-coordinate caret anchor recorded on explicit pointer placement so
   * Shift-click still extends from the exact clicked position even after that
   * row has scrolled out of the virtualized DOM (#238).
   */
  const caretAnchorRef = useRef<{ unit: number; byteOffset: number; row: number } | null>(null);
  const pendingShiftSelectionRef = useRef<{
    anchorUnit: number;
    focusUnit: number;
    startUnit: number;
    endUnit: number;
  } | null>(null);
  const applyingDomSelectionRef = useRef(false);
  const lastShiftRectRef = useRef<ViewportRect | null>(null);

  // A layout effect, so the listener swaps to a new model in the same commit that
  // renders its rows. With a passive effect, a selection in between reads an empty model.
  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const view = root.ownerDocument;
    const selection = view.getSelection();

    if (!isActive || sessionInvalidated) {
      // The store drops the selection on a tab switch; keep the DOM in step.
      if (selection?.anchorNode && root.contains(selection.anchorNode)) selection.removeAllRanges();
      hasSelection.current = false;
      caretAnchorRef.current = null;
      pendingShiftSelectionRef.current = null;
      lastShiftRectRef.current = null;
      setActiveSelection(null);
      return;
    }

    const clear = () => {
      pendingShiftSelectionRef.current = null;
      lastShiftRectRef.current = null;
      if (!hasSelection.current) return;
      hasSelection.current = false;
      setPinnedRows([]);
      setActiveSelection(null);
      onSelectionChange(null);
    };

    const publishUnitRange = (startUnit: number, endUnit: number): boolean => {
      const selected = model.selectionFor(startUnit, endUnit);
      if (!selected) {
        clear();
        return false;
      }
      hasSelection.current = true;
      setPinnedRows([model.rowAtUnit(startUnit), model.rowAtUnit(endUnit)]);
      const anchorRow =
        model.rowAtSourceOffset(selected.anchor.startByteOffset) ?? model.rowAtUnit(startUnit);
      const heading = model.headings[headingIndexAt(model.headings, anchorRow)] ?? null;
      const linePart = `Line ${selected.anchor.lineIndex + 1}`;
      const locationLabel = formatLocationWithSuffix(heading?.label, linePart);
      const nextSelection: ReaderSelection = {
        documentId,
        anchor: selected.anchor,
        text: selected.text,
        imagePng: null,
        locationLabel,
        sourceFileHash,
      };
      setActiveSelection(nextSelection);
      onSelectionChange(nextSelection);
      return true;
    };

    const recordCaretFromUnit = (unit: number | null) => {
      if (unit === null) return;
      const byteOffset = model.sourceOffsetAt(unit);
      if (byteOffset === null) return;
      caretAnchorRef.current = { unit, byteOffset, row: model.rowAtUnit(unit) };
    };

    const onMouseDown = (event: MouseEvent) => {
      if (event.button !== 0 || event.defaultPrevented) return;
      const target = event.target as Element | null;
      if (target?.closest('[data-reader-popover]')) return;
      const page = pageRef.current;
      if (!page || !page.contains(target)) return;

      if (!event.shiftKey) {
        pendingShiftSelectionRef.current = null;
        lastShiftRectRef.current = null;
        const point = caretPointFromClient(view, event.clientX, event.clientY);
        if (point && page.contains(point.node)) {
          recordCaretFromUnit(unitAtBoundary(point.node, point.offset));
        }
        return;
      }

      // Shift-click: extend from the stored reader-model anchor rather than letting
      // the browser fabricate a selection from an unmounted/re-anchored DOM caret (#238).
      const anchor = caretAnchorRef.current;
      const point = caretPointFromClient(view, event.clientX, event.clientY);
      if (!point || !page.contains(point.node)) return;
      const focusUnit = unitAtBoundary(point.node, point.offset);
      if (!anchor || focusUnit === null) {
        event.preventDefault();
        view.getSelection()?.removeAllRanges();
        clear();
        return;
      }

      const anchorUnit =
        model.kind === 'windowed'
          ? model.unitAtSourceOffset(anchor.byteOffset, 'down')
          : anchor.unit;
      if (anchorUnit === null) {
        // Anchor is outside the currently loaded windowed slice: never accept a shortened range.
        event.preventDefault();
        view.getSelection()?.removeAllRanges();
        clear();
        return;
      }

      event.preventDefault();
      const startUnit = Math.min(anchorUnit, focusUnit);
      const endUnit = Math.max(anchorUnit, focusUnit);
      lastShiftRectRef.current = {
        top: event.clientY - 12,
        bottom: event.clientY + 12,
        left: event.clientX - 4,
        right: event.clientX + 4,
      };
      if (!publishUnitRange(startUnit, endUnit)) {
        view.getSelection()?.removeAllRanges();
        return;
      }
      pendingShiftSelectionRef.current = { anchorUnit, focusUnit, startUnit, endUnit };
    };

    const onMouseUp = (event: MouseEvent) => {
      if (event.shiftKey) return;
      if (event.button === 0) {
        const current = view.getSelection();
        if (current?.anchorNode && root.contains(current.anchorNode)) {
          const anchorEl =
            current.anchorNode.nodeType === Node.ELEMENT_NODE
              ? (current.anchorNode as Element)
              : current.anchorNode.parentElement;
          if (anchorEl?.closest(`[${UNIT_ATTRIBUTE}]`)) {
            recordCaretFromUnit(unitAtBoundary(current.anchorNode, current.anchorOffset));
          }
        }
      }
      onChange();
    };

    const onChange = () => {
      if (applyingDomSelectionRef.current || pendingShiftSelectionRef.current !== null) return;
      const current = view.getSelection();
      const range = current && current.rangeCount > 0 ? current.getRangeAt(0) : null;
      if (
        !range ||
        range.collapsed ||
        !root.contains(range.startContainer) ||
        !root.contains(range.endContainer)
      ) {
        // Typing a note for the selection moves the document's selection into the field.
        if (focusInReaderPopover(view)) return;
        clear();
        return;
      }
      const startUnit = unitAtBoundary(range.startContainer, range.startOffset);
      const endUnit = unitAtBoundary(range.endContainer, range.endOffset);
      if (startUnit === null || endUnit === null) {
        clear();
        return;
      }
      lastShiftRectRef.current = null;
      publishUnitRange(startUnit, endUnit);
    };
    root.addEventListener('mousedown', onMouseDown);
    view.addEventListener('selectionchange', onChange);
    view.addEventListener('mouseup', onMouseUp);
    return () => {
      root.removeEventListener('mousedown', onMouseDown);
      view.removeEventListener('selectionchange', onChange);
      view.removeEventListener('mouseup', onMouseUp);
    };
  }, [isActive, sessionInvalidated, model, documentId, sourceFileHash, onSelectionChange]);

  // Paint the DOM selection once `pinnedRows` has mounted both endpoints of a
  // cross-window Shift-click selection (#238).
  useLayoutEffect(() => {
    const pending = pendingShiftSelectionRef.current;
    const root = scrollRef.current;
    if (!pending || !root || !isActive || sessionInvalidated) return;
    const anchorDom = domBoundaryAtUnit(root, pending.anchorUnit);
    const focusDom = domBoundaryAtUnit(root, pending.focusUnit);
    if (!anchorDom || !focusDom) return;
    const sel = root.ownerDocument.getSelection();
    if (!sel) return;
    applyingDomSelectionRef.current = true;
    try {
      if (typeof sel.setBaseAndExtent === 'function') {
        sel.setBaseAndExtent(anchorDom.node, anchorDom.offset, focusDom.node, focusDom.offset);
      } else {
        const startDom = domBoundaryAtUnit(root, pending.startUnit);
        const endDom = domBoundaryAtUnit(root, pending.endUnit);
        if (startDom && endDom) {
          const range = root.ownerDocument.createRange();
          range.setStart(startDom.node, startDom.offset);
          range.setEnd(endDom.node, endDom.offset);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
    } finally {
      applyingDomSelectionRef.current = false;
    }
    pendingShiftSelectionRef.current = null;
  }, [pinnedRows, isActive, sessionInvalidated, activeSelection]);

  // ---- Reopen at the last reading position ---------------------------------

  // Taken once: the store feeds every cursor report back through this prop, and
  // treating those as new targets would fight the user's scrolling.
  const [initialJump] = useState(jumpRequest);
  const restored = useRef(initialCursor === null || initialJump !== null);
  const lastReportedByte = useRef(initialCursor?.startByteOffset ?? null);

  useLayoutEffect(() => {
    if (restored.current || !initialCursor) return;
    const range = model.rangeFor(initialCursor);
    if (range) {
      const targetRow = model.rowAtUnit(range.startUnit);
      setCurrentRow(targetRow);
      virtualizer.scrollToIndex(blockForGlobalRow(targetRow), { align: 'start' });
      restored.current = true;
    } else if (complete) {
      restored.current = true;
    }
  }, [model, rowCount, complete, initialCursor, blockForGlobalRow, virtualizer, windowStartRow]);

  // ---- Reporting the reading position --------------------------------------

  // Recorded while scrolling: by the time an unmount flush runs, the ref is detached.
  const lastScrollTop = useRef(0);
  const layoutSnapshot = useRef({
    fontFamily: effectivePreferences.fontFamily,
    fontSize: effectivePreferences.fontSize,
    lineSpacing: effectivePreferences.lineSpacing,
    margins: effectivePreferences.margins,
    pageWidth: effectivePreferences.pageWidth,
    justify: effectivePreferences.justify,
    joinWrappedLines,
  });

  useLayoutEffect(() => {
    const prev = layoutSnapshot.current;
    const changed =
      prev.fontFamily !== effectivePreferences.fontFamily ||
      prev.fontSize !== effectivePreferences.fontSize ||
      prev.lineSpacing !== effectivePreferences.lineSpacing ||
      prev.margins !== effectivePreferences.margins ||
      prev.pageWidth !== effectivePreferences.pageWidth ||
      prev.justify !== effectivePreferences.justify ||
      prev.joinWrappedLines !== joinWrappedLines;
    if (!changed) return;
    layoutSnapshot.current = {
      fontFamily: effectivePreferences.fontFamily,
      fontSize: effectivePreferences.fontSize,
      lineSpacing: effectivePreferences.lineSpacing,
      margins: effectivePreferences.margins,
      pageWidth: effectivePreferences.pageWidth,
      justify: effectivePreferences.justify,
      joinWrappedLines,
    };
    const anchorGlobalRow = currentRowRef.current;
    const targetBlock = blockForGlobalRow(anchorGlobalRow);
    const frame = window.requestAnimationFrame(() => {
      virtualizer.measure();
      if (targetBlock > 0) {
        virtualizer.scrollToIndex(targetBlock, { align: 'start' });
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [
    effectivePreferences.fontFamily,
    effectivePreferences.fontSize,
    effectivePreferences.lineSpacing,
    effectivePreferences.margins,
    effectivePreferences.pageWidth,
    effectivePreferences.justify,
    joinWrappedLines,
    blockForGlobalRow,
    virtualizer,
  ]);
  const reportCursor = useCallback(() => {
    if (!restored.current || sessionInvalidated) return;
    if (pendingWindowScrollRef.current?.kind === 'jump') return;
    const blockIdx = virtualizer.getVirtualItemForOffset(lastScrollTop.current)?.index ?? 0;
    const globalRow = globalRowOfBlock(blockIdx);
    const anchor = model.cursorAnchorForRow(globalRow);
    if (!anchor || anchor.startByteOffset === lastReportedByte.current) return;
    lastReportedByte.current = anchor.startByteOffset;
    onCursorChange(anchor);
  }, [virtualizer, globalRowOfBlock, model, onCursorChange, sessionInvalidated]);

  const pendingCursor = useRef<number | null>(null);
  const pendingCursorSeqRef = useRef<number | null>(null);
  const reportCursorRef = useRef(reportCursor);
  useEffect(() => {
    reportCursorRef.current = reportCursor;
  }, [reportCursor]);

  /** Reads where the reader is from the scroller: a jump's row while pinned, else the top row. */
  const readPosition = (scroller: HTMLElement) => {
    lastScrollTop.current = scroller.scrollTop;
    const topItem = virtualizer.getVirtualItemForOffset(lastScrollTop.current);
    const topBlock = topItem?.index ?? 0;
    const row = globalRowOfBlock(topBlock);
    const localRow = row - windowStartRow;
    const pinned = pinnedRow.current;
    const bottomBlock =
      virtualizer.getVirtualItemForOffset(scroller.scrollTop + scroller.clientHeight - 1)?.index ??
      topBlock;
    const bottomRow = lastGlobalRowOfBlock(bottomBlock);
    if (pinned !== null && pinned >= row && pinned <= bottomRow) {
      setCurrentRow(pinned);
      setAtEnd(false);
    } else {
      pinnedRow.current = null;
      setCurrentRow(row);
      const atWindowBottom =
        scroller.scrollTop > 0 &&
        scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
      setAtEnd(atWindowBottom && windowStartRow + windowLength >= rowCount);
    }

    if (
      model.kind === 'windowed' &&
      !sessionInvalidated &&
      !hasSelection.current &&
      !isWindowLoading() &&
      pendingWindowScrollRef.current === null
    ) {
      const offsetDelta = topItem ? scroller.scrollTop - topItem.start : 0;
      if (
        localRow > windowLength - TXT_WINDOW_EDGE_MARGIN &&
        windowStartRow + windowLength < rowCount
      ) {
        const nextStart = Math.min(
          windowStartRow + TXT_WINDOW_STEP,
          Math.max(0, rowCount - TXT_WINDOW_SIZE),
        );
        if (nextStart !== windowStartRow) {
          const seq = ++navSeqRef.current;
          settleSupersededWindowJump();
          pendingWindowScrollRef.current = {
            kind: 'preserve',
            navSeq: seq,
            globalRow: row,
            offsetDelta,
          };
          void loadWindow(nextStart, seq);
        }
      } else if (localRow < TXT_WINDOW_EDGE_MARGIN && windowStartRow > 0) {
        const nextStart = Math.max(0, windowStartRow - TXT_WINDOW_STEP);
        if (nextStart !== windowStartRow) {
          const seq = ++navSeqRef.current;
          settleSupersededWindowJump();
          pendingWindowScrollRef.current = {
            kind: 'preserve',
            navSeq: seq,
            globalRow: row,
            offsetDelta,
          };
          void loadWindow(nextStart, seq);
        }
      }
    }
  };

  /**
   * Moves the view somewhere other than a jump's row (Back, Forward, a jump from the
   * canvas), letting go of any pinned row. A move to where the offset already is (as
   * at the clamped end of the file) fires no scroll event, so read the position here.
   */
  const scrollUnpinned = (move: () => void) => {
    cancelTurnAnimation();
    pinnedRow.current = null;
    const scroller = scrollRef.current;
    const before = scroller?.scrollTop;
    move();
    if (scroller && scroller.scrollTop === before) readPosition(scroller);
  };

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    readPosition(event.currentTarget);
    const scrollNavSeq = navSeqRef.current;
    pendingCursorSeqRef.current = scrollNavSeq;
    if (pendingCursor.current !== null) window.clearTimeout(pendingCursor.current);
    pendingCursor.current = window.setTimeout(() => {
      pendingCursor.current = null;
      if (pendingCursorSeqRef.current !== navSeqRef.current) return;
      reportCursor();
    }, CURSOR_DEBOUNCE_MS);
  };

  // Closing a tab must not lose the position from a scroll still being debounced.
  useEffect(
    () => () => {
      if (pendingCursor.current === null) return;
      window.clearTimeout(pendingCursor.current);
      reportCursorRef.current();
    },
    [],
  );

  // ---- Anchor verification after content-changing relinks (#181) -----------

  const [passageChangedNotice, setPassageChangedNotice] = useState<{
    message: string;
    targetTab: 'notes' | 'bookmarks';
  } | null>(null);
  const [reviewNoticeDismissedKey, setReviewNoticeDismissedKey] = useState<string | null>(null);

  type SliceOutcome = { kind: 'text'; text: string } | { kind: 'unavailable' };
  const [offWindowSlices, setOffWindowSlices] = useState<Record<string, SliceOutcome>>({});
  const verifiedStatusCacheRef = useRef<Map<string, AnchorVerificationStatus>>(new Map());

  const sliceCacheKey = useCallback(
    (sessionId: string, startByteOffset: number, endByteOffset: number) =>
      `${sessionId}:${sourceFileHash}:${startByteOffset}:${endByteOffset}`,
    [sourceFileHash],
  );

  const annotationVerifyCacheKey = useCallback(
    (annotation: Annotation, sessionId: string) => {
      const anchor = asTxtAnchor(annotation.anchor);
      return `a:${sessionId}:${sourceFileHash}:${annotation.id}:${anchor?.startByteOffset ?? -1}:${anchor?.endByteOffset ?? -1}:${annotation.excerptText ?? ''}`;
    },
    [sourceFileHash],
  );

  const bookmarkVerifyCacheKey = useCallback(
    (bookmark: Bookmark, sessionId: string) => {
      const anchor = asTxtAnchor(bookmark.anchor);
      return `b:${sessionId}:${sourceFileHash}:${bookmark.id}:${anchor?.startByteOffset ?? -1}:${anchor?.endByteOffset ?? -1}:${bookmark.label}`;
    },
    [sourceFileHash],
  );

  useEffect(() => {
    if (model.kind !== 'windowed' || sessionInvalidated || !content.readTextWindowSlice) return;
    const sessionId = model.sessionId;
    const seenKeys = new Set<string>();
    const needed: Array<{ key: string; startByte: number; endByte: number }> = [];
    for (const annotation of annotations ?? []) {
      if (!needsHashVerification(annotation.sourceFileHash, sourceFileHash)) continue;
      if (verifiedStatusCacheRef.current.has(annotationVerifyCacheKey(annotation, sessionId))) {
        continue;
      }
      const anchor = asTxtAnchor(annotation.anchor);
      if (!anchor || anchor.endByteOffset > model.loadedBytes || model.coversAnchor(anchor)) {
        continue;
      }
      const key = sliceCacheKey(sessionId, anchor.startByteOffset, anchor.endByteOffset);
      if (offWindowSlices[key] === undefined && !seenKeys.has(key)) {
        seenKeys.add(key);
        needed.push({ key, startByte: anchor.startByteOffset, endByte: anchor.endByteOffset });
      }
    }
    for (const bookmark of bookmarks ?? []) {
      if (!needsHashVerification(bookmark.sourceFileHash, sourceFileHash)) continue;
      if (verifiedStatusCacheRef.current.has(bookmarkVerifyCacheKey(bookmark, sessionId))) {
        continue;
      }
      const anchor = asTxtAnchor(bookmark.anchor);
      if (!anchor || anchor.endByteOffset > model.loadedBytes || model.coversAnchor(anchor)) {
        continue;
      }
      const key = sliceCacheKey(sessionId, anchor.startByteOffset, anchor.endByteOffset);
      if (offWindowSlices[key] === undefined && !seenKeys.has(key)) {
        seenKeys.add(key);
        needed.push({ key, startByte: anchor.startByteOffset, endByte: anchor.endByteOffset });
      }
    }
    if (needed.length === 0) return;
    let cancelled = false;
    void Promise.all(
      needed.map(async (item): Promise<readonly [string, SliceOutcome] | null> => {
        try {
          const text = await content.readTextWindowSlice!(sessionId, item.startByte, item.endByte);
          return [item.key, { kind: 'text', text }];
        } catch (error) {
          if (isSourceChangedError(error)) {
            invalidateSession();
            return null;
          }
          return [item.key, { kind: 'unavailable' }];
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      const valid = entries.filter(
        (entry): entry is readonly [string, SliceOutcome] => entry !== null,
      );
      if (valid.length === 0) return;
      setOffWindowSlices((prev) => {
        const next = { ...prev };
        for (const [k, v] of valid) next[k] = v;
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [
    model,
    sessionInvalidated,
    annotations,
    bookmarks,
    sourceFileHash,
    content,
    offWindowSlices,
    invalidateSession,
    sliceCacheKey,
    annotationVerifyCacheKey,
    bookmarkVerifyCacheKey,
  ]);

  const annotationVerification = useMemo(() => {
    const map = new Map<string, AnchorVerificationStatus>();
    const sessionId = model.kind === 'windowed' ? model.sessionId : 'stream';
    for (const annotation of annotations ?? []) {
      const cacheKey = annotationVerifyCacheKey(annotation, sessionId);
      const cached = verifiedStatusCacheRef.current.get(cacheKey);
      if (cached !== undefined) {
        map.set(annotation.id, cached);
        continue;
      }
      const anchor = asTxtAnchor(annotation.anchor);
      const outcome =
        model.kind === 'windowed' && anchor
          ? offWindowSlices[sliceCacheKey(sessionId, anchor.startByteOffset, anchor.endByteOffset)]
          : undefined;
      if (outcome?.kind === 'unavailable') {
        map.set(annotation.id, 'checking');
        continue;
      }
      const status = verifyTxtAnnotation(
        model,
        sourceFileHash,
        annotation,
        outcome?.kind === 'text' ? outcome.text : undefined,
      );
      if (status !== 'checking') {
        verifiedStatusCacheRef.current.set(cacheKey, status);
      }
      map.set(annotation.id, status);
    }
    return map;
    // `rowCount` and `complete` stand in for the mutable model's loaded length.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, rowCount, complete, sourceFileHash, annotations, offWindowSlices]);

  const bookmarkVerification = useMemo(() => {
    const map = new Map<string, AnchorVerificationStatus>();
    const sessionId = model.kind === 'windowed' ? model.sessionId : 'stream';
    for (const bookmark of bookmarks ?? []) {
      const cacheKey = bookmarkVerifyCacheKey(bookmark, sessionId);
      const cached = verifiedStatusCacheRef.current.get(cacheKey);
      if (cached !== undefined) {
        map.set(bookmark.id, cached);
        continue;
      }
      const anchor = asTxtAnchor(bookmark.anchor);
      const outcome =
        model.kind === 'windowed' && anchor
          ? offWindowSlices[sliceCacheKey(sessionId, anchor.startByteOffset, anchor.endByteOffset)]
          : undefined;
      if (outcome?.kind === 'unavailable') {
        map.set(bookmark.id, 'checking');
        continue;
      }
      const status = verifyTxtBookmark(
        model,
        sourceFileHash,
        bookmark,
        outcome?.kind === 'text' ? outcome.text : undefined,
      );
      if (status !== 'checking') {
        verifiedStatusCacheRef.current.set(cacheKey, status);
      }
      map.set(bookmark.id, status);
    }
    return map;
    // `rowCount` and `complete` stand in for the mutable model's loaded length.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, rowCount, complete, sourceFileHash, bookmarks, offWindowSlices]);

  const verificationCounts = useMemo(() => {
    const mismatchedAnnotationIds: string[] = [];
    const matchedAnnotationIds: string[] = [];
    const mismatchedBookmarkIds: string[] = [];
    const matchedBookmarkIds: string[] = [];
    let hasCrossHashItems = false;

    for (const annotation of annotations ?? []) {
      if (!needsHashVerification(annotation.sourceFileHash, sourceFileHash)) continue;
      hasCrossHashItems = true;
      const status = annotationVerification.get(annotation.id);
      if (status === 'needs_review') mismatchedAnnotationIds.push(annotation.id);
      else if (status === 'matched') matchedAnnotationIds.push(annotation.id);
    }
    for (const bookmark of bookmarks ?? []) {
      if (!needsHashVerification(bookmark.sourceFileHash, sourceFileHash)) continue;
      hasCrossHashItems = true;
      const status = bookmarkVerification.get(bookmark.id);
      if (status === 'needs_review') mismatchedBookmarkIds.push(bookmark.id);
      else if (status === 'matched') matchedBookmarkIds.push(bookmark.id);
    }
    return {
      hasCrossHashItems,
      mismatchedAnnotationIds,
      matchedAnnotationIds,
      mismatchedBookmarkIds,
      matchedBookmarkIds,
    };
  }, [annotations, bookmarks, sourceFileHash, annotationVerification, bookmarkVerification]);

  const hasReportedVerificationRef = useRef(false);
  useEffect(() => {
    if (!onAnchorVerificationChange) return;
    if (!verificationCounts.hasCrossHashItems) {
      if (!hasReportedVerificationRef.current) return;
      hasReportedVerificationRef.current = false;
      onAnchorVerificationChange({
        documentId,
        fileHash: sourceFileHash,
        mismatchedAnnotationIds: [],
        matchedAnnotationIds: [],
        mismatchedBookmarkIds: [],
        matchedBookmarkIds: [],
      });
      return;
    }
    hasReportedVerificationRef.current = true;
    onAnchorVerificationChange({
      documentId,
      fileHash: sourceFileHash,
      mismatchedAnnotationIds: verificationCounts.mismatchedAnnotationIds,
      matchedAnnotationIds: verificationCounts.matchedAnnotationIds,
      mismatchedBookmarkIds: verificationCounts.mismatchedBookmarkIds,
      matchedBookmarkIds: verificationCounts.matchedBookmarkIds,
    });
  }, [onAnchorVerificationChange, documentId, sourceFileHash, verificationCounts]);

  const reanchorSuggestions = useMemo(() => {
    const map = new Map<string, ReturnType<typeof findTxtReanchorSuggestion>>();
    if (!complete) return map;
    for (const annotation of annotations ?? []) {
      if (annotationVerification.get(annotation.id) !== 'needs_review') continue;
      const txtAnchor = asTxtAnchor(annotation.anchor);
      if (!txtAnchor) continue;
      map.set(annotation.id, findTxtReanchorSuggestion(model, txtAnchor, annotation.excerptText));
    }
    return map;
    // `rowCount` and `complete` stand in for the mutable model's loaded length.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, rowCount, complete, annotations, annotationVerification]);

  // ---- Jumping -------------------------------------------------------------

  const jumpAnnotation = jumpRequest
    ? (annotations ?? []).find((candidate) => candidate.id === jumpRequest.annotationId)
    : undefined;
  const jumpBookmark =
    jumpRequest && !jumpAnnotation
      ? (bookmarks ?? []).find((candidate) => candidate.id === jumpRequest.annotationId)
      : undefined;
  // Derive both verification status and target coordinates from the same current record
  // snapshot so a concurrent re-anchor can never validate a new anchor while scrolling to
  // stale coordinates from an earlier `jumpRequest` (#181).
  const jumpAnchor = asTxtAnchor(
    jumpAnnotation?.anchor ?? jumpBookmark?.anchor ?? jumpRequest?.anchor,
  );
  const jumpStatus = jumpRequest
    ? jumpAnnotation
      ? (annotationVerification.get(jumpAnnotation.id) ?? 'matched')
      : jumpBookmark
        ? (bookmarkVerification.get(jumpBookmark.id) ?? 'matched')
        : 'matched'
    : 'matched';
  const jumpRange = jumpStatus === 'matched' && jumpAnchor ? model.rangeFor(jumpAnchor) : null;
  const jumpStartInWindow =
    jumpAnchor !== null &&
    (model.kind !== 'windowed' ||
      (jumpAnchor.startByteOffset >= model.windowStartByte &&
        jumpAnchor.startByteOffset < model.windowEndByte));
  const jumpNonce = jumpRequest?.nonce ?? null;
  const jumpResolved = jumpStatus === 'matched' && jumpRange !== null && jumpStartInWindow;
  const jumpRow = jumpResolved && jumpRange ? model.rowAtUnit(jumpRange.startUnit) : null;
  const jumpIsBookmark = jumpBookmark !== undefined;
  const [failedWindowJumpNonce, setFailedWindowJumpNonce] = useState<number | null>(null);
  const [lastSeenJumpNonce, setLastSeenJumpNonce] = useState<number | null>(jumpNonce);
  if (lastSeenJumpNonce !== jumpNonce) {
    setLastSeenJumpNonce(jumpNonce);
    if (jumpNonce !== null && missedJump) setMissedJump(false);
  }
  const windowedSessionId = model.kind === 'windowed' ? model.sessionId : null;
  const canResolveWindowedJump =
    jumpNonce !== null &&
    !jumpResolved &&
    jumpStatus === 'matched' &&
    jumpAnchor !== null &&
    model.kind === 'windowed' &&
    !sessionInvalidated &&
    jumpAnchor.startByteOffset >= 0 &&
    jumpAnchor.endByteOffset >= jumpAnchor.startByteOffset &&
    jumpAnchor.endByteOffset <= model.loadedBytes &&
    content.resolveTextWindowOffset !== undefined &&
    failedWindowJumpNonce !== jumpNonce;
  const lastHandledJumpNonce = useRef<number | null>(null);
  const [searchPulsing, setSearchPulsing] = useState(false);
  const searchPulseTimerRef = useRef<number | null>(null);

  /**
   * Resolves a byte offset outside the currently loaded TXT window to its global
   * row and scrolls there, cancelling stale lookups on newer navigation (#197).
   * Shared across store `jumpRequest`, Highlights & Notes, and Bookmarks.
   */
  const resolveWindowedAnchor = useCallback(
    (
      anchor: TxtAnchor,
      options: {
        align: 'start' | 'center';
        pin?: boolean;
        onStarted?: (seq: number) => void;
        onBeforeScroll?: () => void;
        onSettled?: (loaded: WindowedTxtModel | true | null) => void;
        onSuperseded?: () => void;
        onError?: (error: unknown) => void;
      },
    ): (() => void) | null => {
      if (
        model.kind !== 'windowed' ||
        sessionInvalidated ||
        anchor.startByteOffset < 0 ||
        anchor.endByteOffset < anchor.startByteOffset ||
        anchor.endByteOffset > model.loadedBytes ||
        !content.resolveTextWindowOffset
      ) {
        return null;
      }
      const seq = beginNavigation();
      options.onStarted?.(seq);
      let cancelled = false;
      void content
        .resolveTextWindowOffset(model.sessionId, anchor.startByteOffset)
        .then((pos) => {
          if (cancelled) return;
          if (seq !== navSeqRef.current) {
            options.onSuperseded?.();
            return;
          }
          options.onBeforeScroll?.();
          scrollToGlobalRow(pos.rowIndex, options.align, {
            ...(options.pin ? { pin: true } : {}),
            seq,
            onSettled: (loaded) => {
              if (cancelled) return;
              if (seq !== navSeqRef.current) {
                options.onSuperseded?.();
                return;
              }
              options.onSettled?.(loaded);
            },
            onSuperseded: () => {
              if (!cancelled) options.onSuperseded?.();
            },
          });
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          if (seq !== navSeqRef.current) {
            options.onSuperseded?.();
            return;
          }
          if (isSourceChangedError(error)) invalidateSession();
          options.onError?.(error);
        });
      return () => {
        cancelled = true;
      };
    },
    [model, sessionInvalidated, content, beginNavigation, scrollToGlobalRow, invalidateSession],
  );

  /** The global row at the top of the viewport, which is where the reader is. */
  const readingRow = useCallback(
    () => globalRowOfBlock(virtualizer.getVirtualItemForOffset(lastScrollTop.current)?.index ?? 0),
    [virtualizer, globalRowOfBlock],
  );

  /** A search starts at the first match at or after the reading position. */
  const findSearchStart = useCallback(
    (matches: readonly TxtViewerSearchMatch[]): number => {
      const here = readingRow();
      return matches.findIndex((match) => match.rowIndex >= here);
    },
    [readingRow],
  );

  /** Whether a global row is wholly inside the viewport, so a match there needs no move. */
  const isRowOnScreen = useCallback(
    (row: number): boolean => {
      const scroller = scrollRef.current;
      if (!scroller) return false;
      if (row < windowStartRow || row >= windowStartRow + windowLength) return false;
      const local = blockForGlobalRow(row);
      const element = scroller.querySelector(`[data-index="${local}"]`);
      if (!element) return false;
      const box = element.getBoundingClientRect();
      const viewport = scroller.getBoundingClientRect();
      return box.top >= viewport.top && box.bottom <= viewport.bottom;
    },
    [windowStartRow, windowLength, blockForGlobalRow],
  );

  const navigateToSearchMatch = useCallback(
    (match: TxtViewerSearchMatch, _index: number, trip: number) => {
      if (!isRowOnScreen(match.rowIndex)) {
        cancelTurnAnimation();
        const previousTop = scrollRef.current?.scrollTop ?? lastScrollTop.current;
        const origin = readingRow();
        // One history entry per search, not one per match.
        if (searchTrip(trip, { scrollTop: previousTop, row: origin })) {
          offerBackChip(`Back to line ${origin + 1}`);
        }
        scrollToGlobalRow(match.rowIndex, 'center');
      }
      if (searchPulseTimerRef.current !== null) window.clearTimeout(searchPulseTimerRef.current);
      setSearchPulsing(true);
      searchPulseTimerRef.current = window.setTimeout(() => {
        searchPulseTimerRef.current = null;
        setSearchPulsing(false);
      }, PULSE_MS);
    },
    [cancelTurnAnimation, isRowOnScreen, offerBackChip, searchTrip, readingRow, scrollToGlobalRow],
  );

  useEffect(
    () => () => {
      if (searchPulseTimerRef.current !== null) window.clearTimeout(searchPulseTimerRef.current);
      if (annotationPulseTimerRef.current !== null)
        window.clearTimeout(annotationPulseTimerRef.current);
    },
    [],
  );

  // Contents lists the headings the text model finds as the file streams in (#52).
  const navigator = useNavigator('txt', ['contents', 'notes', 'bookmarks']);
  // Opening the file, or activating its tab, hands the keyboard to the page so
  // Page Down and the arrows work at once. Text entry and the tablist keep focus (#50).
  const focusPage = useFocusPageOnActivate(scrollRef, isActive);
  const showSidebar = navigator.open && !chromeHidden;

  const search = useDocumentSearch<TxtViewerSearchMatch>({
    isActive,
    runSearch: async (query, options, signal) => {
      if (model.kind === 'windowed' && content.searchTextWindow) {
        if (sessionInvalidated) {
          throw new Error('Document source changed; search unavailable until reloaded.');
        }
        try {
          const result = await content.searchTextWindow(
            model.sessionId,
            query,
            {
              caseSensitive: options.caseSensitive,
              wholeWord: options.wholeWord,
              matchDiacritics: options.matchDiacritics,
            },
            signal,
          );
          return { matches: result.matches, truncated: result.truncated };
        } catch (error) {
          if (isSourceChangedError(error)) {
            invalidateSession();
          }
          throw error;
        }
      }
      return (model as TxtTextModel).search(query, options);
    },
    onNavigateToMatch: navigateToSearchMatch,
    findSearchStart,
    searchRevision: `${rowCount}:${complete}`,
  });

  const getCurrentLocation = useCallback(() => {
    const blockIdx = virtualizer.getVirtualItemForOffset(lastScrollTop.current)?.index ?? 0;
    const row = model.kind === 'windowed' ? globalRowOfBlock(blockIdx) : currentRow;
    const anchor = model.cursorAnchorForRow(row);
    if (!anchor) return null;
    const snippet = model.rowText(row).trim();
    const label = snippet
      ? `Line ${row + 1} · ${snippet.length > 48 ? `${snippet.slice(0, 48)}…` : snippet}`
      : `Line ${row + 1}`;
    return { anchor, label };
  }, [virtualizer, globalRowOfBlock, currentRow, model]);

  const isActiveBookmark = useCallback(
    (bookmark: Bookmark) => {
      const txtAnchor = asTxtAnchor(bookmark.anchor);
      if (!txtAnchor) return false;
      const range = model.rangeFor(txtAnchor);
      if (!range) return false;
      const blockIdx = virtualizer.getVirtualItemForOffset(lastScrollTop.current)?.index ?? 0;
      const row = model.kind === 'windowed' ? globalRowOfBlock(blockIdx) : currentRow;
      return model.rowAtUnit(range.startUnit) === row;
    },
    [model, virtualizer, globalRowOfBlock, currentRow],
  );

  const isStaleBookmark = useCallback(
    (bookmark: Bookmark) => {
      if (bookmarkVerification.get(bookmark.id) === 'needs_review') return false;
      if (!complete) return false;
      const txtAnchor = asTxtAnchor(bookmark.anchor);
      if (!txtAnchor) return true;
      if (model.kind === 'windowed') {
        return txtAnchor.endByteOffset > model.loadedBytes;
      }
      return model.rangeFor(txtAnchor) === null;
    },
    [bookmarkVerification, complete, model],
  );

  const isNeedsReviewBookmark = useCallback(
    (bookmark: Bookmark) => bookmarkVerification.get(bookmark.id) === 'needs_review',
    [bookmarkVerification],
  );

  const handleSelectBookmark = useCallback(
    (bookmark: Bookmark) => {
      const status = bookmarkVerification.get(bookmark.id);
      if (status === 'checking') return;
      if (status === 'needs_review') {
        setPassageChangedNotice({ message: BOOKMARK_CHANGED_MESSAGE, targetTab: 'bookmarks' });
        return;
      }
      const txtAnchor = asTxtAnchor(bookmark.anchor);
      if (!txtAnchor) {
        if (complete) setMissedJump(true);
        return;
      }
      const range = model.rangeFor(txtAnchor);
      const startInWindow =
        model.kind !== 'windowed' ||
        (txtAnchor.startByteOffset >= model.windowStartByte &&
          txtAnchor.startByteOffset < model.windowEndByte);
      if (range && startInWindow) {
        setMissedJump(false);
        setPassageChangedNotice(null);
        cancelTurnAnimation();
        const previousTop = scrollRef.current?.scrollTop ?? lastScrollTop.current;
        pushHistory({ scrollTop: previousTop, row: currentRow });
        scrollToGlobalRow(model.rowAtUnit(range.startUnit), 'start', { pin: true });
        return;
      }
      const previousTop = scrollRef.current?.scrollTop ?? lastScrollTop.current;
      const originRow = currentRow;
      if (
        resolveWindowedAnchor(txtAnchor, {
          align: 'start',
          pin: true,
          onBeforeScroll: () => {
            setMissedJump(false);
            setPassageChangedNotice(null);
            pushHistory({ scrollTop: previousTop, row: originRow });
          },
        })
      ) {
        return;
      }
      if (complete) setMissedJump(true);
    },
    [
      bookmarkVerification,
      cancelTurnAnimation,
      pushHistory,
      currentRow,
      model,
      complete,
      scrollToGlobalRow,
      resolveWindowedAnchor,
    ],
  );

  const bookmarksController = useBookmarksController<'txt'>({
    documentId,
    documentFileHash: sourceFileHash,
    bookmarks,
    onAddBookmark,
    onRemoveBookmark,
    onRestoreBookmark,
    getCurrentLocation,
    isActiveBookmark,
    isStaleBookmark,
    isNeedsReviewBookmark,
    onSelectBookmark: handleSelectBookmark,
  });

  const handleSelectAnnotation = useCallback(
    (annotation: Annotation) => {
      const status = annotationVerification.get(annotation.id);
      if (status === 'checking') return;
      if (status === 'needs_review') {
        setPassageChangedNotice({ message: PASSAGE_CHANGED_MESSAGE, targetTab: 'notes' });
        return;
      }
      const txtAnchor = asTxtAnchor(annotation.anchor);
      if (!txtAnchor) {
        if (complete) setMissedJump(true);
        return;
      }
      const pulse = () => {
        if (annotationPulseTimerRef.current !== null)
          window.clearTimeout(annotationPulseTimerRef.current);
        setAnnotationPulsingId(annotation.id);
        annotationPulseTimerRef.current = window.setTimeout(() => {
          annotationPulseTimerRef.current = null;
          setAnnotationPulsingId(null);
        }, PULSE_MS);
      };
      const range = model.rangeFor(txtAnchor);
      const startInWindow =
        model.kind !== 'windowed' ||
        (txtAnchor.startByteOffset >= model.windowStartByte &&
          txtAnchor.startByteOffset < model.windowEndByte);
      if (range && startInWindow) {
        setMissedJump(false);
        setPassageChangedNotice(null);
        cancelTurnAnimation();
        const previousTop = scrollRef.current?.scrollTop ?? lastScrollTop.current;
        pushHistory({ scrollTop: previousTop, row: currentRow });
        scrollToGlobalRow(model.rowAtUnit(range.startUnit), 'center');
        pulse();
        return;
      }
      const previousTop = scrollRef.current?.scrollTop ?? lastScrollTop.current;
      const originRow = currentRow;
      if (
        resolveWindowedAnchor(txtAnchor, {
          align: 'center',
          onBeforeScroll: () => {
            setMissedJump(false);
            setPassageChangedNotice(null);
            pushHistory({ scrollTop: previousTop, row: originRow });
          },
          onSettled: (loaded) => {
            if (loaded !== null) pulse();
          },
        })
      ) {
        return;
      }
      if (complete) setMissedJump(true);
    },
    [
      annotationVerification,
      cancelTurnAnimation,
      pushHistory,
      currentRow,
      model,
      complete,
      scrollToGlobalRow,
      resolveWindowedAnchor,
    ],
  );

  const clearSelectionAfterAnnotate = useCallback(() => {
    scrollRef.current?.ownerDocument.getSelection()?.removeAllRanges();
    hasSelection.current = false;
    caretAnchorRef.current = null;
    pendingShiftSelectionRef.current = null;
    lastShiftRectRef.current = null;
    setPinnedRows([]);
    setActiveSelection(null);
    onSelectionChange(null);
  }, [onSelectionChange]);

  const prevHighlightCount = useRef(highlights.length);
  useEffect(() => {
    const grew = highlights.length > prevHighlightCount.current;
    prevHighlightCount.current = highlights.length;
    if (grew && activeSelection) clearSelectionAfterAnnotate();
  }, [highlights.length, activeSelection, clearSelectionAfterAnnotate]);

  const annotationsController = useAnnotationsController({
    documentId,
    documentTitle: documentDisplayName(document),
    documentFileHash: sourceFileHash,
    selection: activeSelection,
    annotations,
    onCreateAnnotation: onCreateAnnotation
      ? (options) => {
          onCreateAnnotation(options);
          clearSelectionAfterAnnotate();
        }
      : undefined,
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
    isStaleAnnotation: (annotation) => {
      if (annotationVerification.get(annotation.id) === 'needs_review') return false;
      if (!complete) return false;
      const txtAnchor = asTxtAnchor(annotation.anchor);
      if (!txtAnchor) return true;
      if (model.kind === 'windowed') {
        return txtAnchor.endByteOffset > model.loadedBytes;
      }
      return model.rangeFor(txtAnchor) === null;
    },
    isNeedsReviewAnnotation: (annotation) =>
      annotationVerification.get(annotation.id) === 'needs_review',
    getReanchorSuggestion: (annotation) => reanchorSuggestions.get(annotation.id) ?? null,
    onReanchorAnnotation: onReanchorAnnotation
      ? (annotationId, suggestion) =>
          onReanchorAnnotation(
            annotationId,
            suggestion.anchor,
            suggestion.locationLabel,
            sourceFileHash,
            suggestion.exact ? undefined : suggestion.matchedText,
          )
      : undefined,
    onSelectAnnotation: handleSelectAnnotation,
  });

  const getSelectionRect = useCallback(
    () => selectionViewportRect(scrollRef.current) ?? lastShiftRectRef.current,
    [],
  );
  const popover = useSelectionPopover({
    isActive,
    selection: activeSelection,
    annotations: annotationsController,
    surfaceRef: scrollRef,
    getSelectionRect,
  });
  const openClickedHighlight = (event: ReactMouseEvent<HTMLElement>) => {
    const page = pageRef.current;
    if (!page || event.button !== 0 || event.detail > 1) return;
    const selection = page.ownerDocument.getSelection();
    if (selection && !selection.isCollapsed) return;
    const hit = annotationAtPoint(event, page);
    if (hit) popover.openForAnnotation(hit.annotationId, hit.rect);
  };

  const effectiveHighlights = useMemo(() => {
    const raw =
      annotations !== undefined
        ? highlights
        : [...highlights, ...localHighlights(annotationsController.annotations)];
    // Never paint a highlight that is still being verified or no longer matches (#181).
    return raw.filter(
      (highlight) =>
        (annotationVerification.get(highlight.annotationId) ?? 'matched') === 'matched',
    );
  }, [annotations, annotationsController.annotations, highlights, annotationVerification]);

  const activeSearchMatch = search.activeMatch;
  const activeSearchRange = useMemo(
    () => (activeSearchMatch ? model.rangeFor(activeSearchMatch.anchor) : null),
    // `rowCount` and `complete` stand in for the mutable model's loaded length.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [model, rowCount, complete, activeSearchMatch],
  );

  /** Every match painted in a light tint; the active one is added orange on top. */
  const searchRanges = useMemo(() => {
    const ranges: PaintedRange[] = [];
    for (const [index, match] of search.results.entries()) {
      if (index === search.activeIndex) continue;
      const range = model.rangeFor(match.anchor);
      if (!range) continue;
      ranges.push({
        annotationId: searchMatchId(index),
        color: SEARCH_MATCH_COLOR,
        style: 'highlight',
        ...range,
      });
    }
    return ranges;
    // `rowCount` and `complete` stand in for the mutable model's loaded length.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, rowCount, complete, search.results, search.activeIndex]);

  const pulsingAnnotationId = jumpResolved
    ? (jumpRequest?.annotationId ?? null)
    : annotationPulsingId
      ? annotationPulsingId
      : searchPulsing && activeSearchRange
        ? SEARCH_HIGHLIGHT_ID
        : null;

  useLayoutEffect(() => {
    if (jumpRow === null || jumpNonce === null) return;
    if (lastHandledJumpNonce.current !== jumpNonce) {
      lastHandledJumpNonce.current = jumpNonce;
      beginNavigation();
      const previousTop = scrollRef.current?.scrollTop ?? lastScrollTop.current;
      pushHistory({ scrollTop: previousTop, row: currentRow });
    }
    scrollUnpinned(() =>
      virtualizer.scrollToIndex(blockForGlobalRow(jumpRow), { align: 'center' }),
    );
    // `scrollUnpinned` reads only refs and the virtualizer; re-running on its identity
    // would repeat the jump on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pushHistory, jumpNonce, jumpRow, blockForGlobalRow, virtualizer]);

  const resolveWindowedJumpRef = useRef({
    resolveWindowedAnchor,
    pushHistory,
    currentRow,
  });
  useEffect(() => {
    resolveWindowedJumpRef.current = {
      resolveWindowedAnchor,
      pushHistory,
      currentRow,
    };
  });

  useEffect(() => {
    if (!canResolveWindowedJump || jumpNonce === null || !jumpAnchor) return;
    const previousTop = scrollRef.current?.scrollTop ?? lastScrollTop.current;
    const originRow = resolveWindowedJumpRef.current.currentRow;
    const clearActiveIfCurrent = () => {
      if (activeWindowJumpRef.current?.nonce === jumpNonce) {
        activeWindowJumpRef.current = null;
      }
    };
    const cancel = resolveWindowedJumpRef.current.resolveWindowedAnchor(jumpAnchor, {
      align: 'center',
      onStarted: (seq) => {
        activeWindowJumpRef.current = { nonce: jumpNonce, seq };
      },
      onBeforeScroll: () => {
        setMissedJump(false);
        setPassageChangedNotice(null);
        if (lastHandledJumpNonce.current !== jumpNonce) {
          lastHandledJumpNonce.current = jumpNonce;
          resolveWindowedJumpRef.current.pushHistory({
            scrollTop: previousTop,
            row: originRow,
          });
        }
      },
      onSettled: (loaded) => {
        clearActiveIfCurrent();
        if (loaded === null) {
          setFailedWindowJumpNonce(jumpNonce);
          return;
        }
        if (loaded !== true && loaded.rangeFor(jumpAnchor) === null) {
          setFailedWindowJumpNonce(jumpNonce);
        }
      },
      onSuperseded: () => {
        clearActiveIfCurrent();
        onJumpHandledRef.current(jumpNonce);
      },
      onError: () => {
        clearActiveIfCurrent();
        setFailedWindowJumpNonce(jumpNonce);
      },
    });
    return () => {
      clearActiveIfCurrent();
      cancel?.();
    };
  }, [jumpNonce, canResolveWindowedJump, jumpAnchor, windowedSessionId]);

  const handleReturnBack = () => {
    backChip.dismiss();
    const target = history.goBack({
      scrollTop: scrollRef.current?.scrollTop ?? lastScrollTop.current,
      row: currentRow,
    });
    // Through the virtualizer, not the element: a search jump leaves an unfinished
    // `scrollToIndex` behind, and a raw `scrollTop` write would let its reconcile loop
    // snap the view back to the match the reader is returning from (#41).
    if (target !== undefined) {
      if (model.kind === 'windowed') {
        scrollToGlobalRow(target.row, 'start');
      } else {
        beginNavigation();
        scrollUnpinned(() => virtualizer.scrollToOffset(target.scrollTop, { align: 'start' }));
      }
    }
  };

  const handleForward = () => {
    backChip.dismiss();
    const target = history.goForward({
      scrollTop: scrollRef.current?.scrollTop ?? lastScrollTop.current,
      row: currentRow,
    });
    if (target !== undefined) {
      if (model.kind === 'windowed') {
        scrollToGlobalRow(target.row, 'start');
      } else {
        beginNavigation();
        scrollUnpinned(() => virtualizer.scrollToOffset(target.scrollTop, { align: 'start' }));
      }
    }
  };

  // Entering focus mode puts the panels away; leaving it does not reopen them.
  const [wasChromeHidden, setWasChromeHidden] = useState(chromeHidden);
  if (wasChromeHidden !== chromeHidden) {
    setWasChromeHidden(chromeHidden);
    if (chromeHidden) {
      preferencesPanel.close();
    }
  }

  const turnPage = (direction: TurnDirection) => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const nextTop = computeScrollPageStep({
      scroller,
      contentRoot: pageRef.current,
      direction,
    });
    if (nextTop === null) return;
    const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const targetTop = Math.min(Math.max(nextTop, 0), maxScrollTop);
    if (targetTop === scroller.scrollTop) return;
    beginNavigation();
    unpin();
    backChip.dismiss();
    cancelTurnAnimation();
    scroller.scrollTop = targetTop;
    animatePageTurn(pageRef.current, direction, effectiveTransition);
  };

  const canTurn = (direction: TurnDirection) => {
    const scroller = scrollRef.current;
    if (!scroller || scroller.scrollHeight <= scroller.clientHeight + 1) return false;
    return direction > 0
      ? scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 1
      : scroller.scrollTop > 1;
  };

  const scrollToEdge = (edge: 'start' | 'end') => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    unpin();
    backChip.dismiss();
    cancelTurnAnimation();
    if (model.kind === 'windowed') {
      scrollToGlobalRow(edge === 'start' ? 0 : Math.max(0, rowCount - 1), edge);
      return;
    }
    beginNavigation();
    scroller.scrollTo({ top: edge === 'start' ? 0 : scroller.scrollHeight });
  };

  // ---- Chapters: headings found in the text ---------------------------------

  const outline = useMemo(() => headingOutline(headings), [headings]);
  const chapterStarts = useMemo(() => chapterStartRows(headings), [headings]);
  const hasChapters = headings.length > 0;
  // A last chapter shorter than the page never reaches the top; at the end of the
  // file it is the one being read, so Next Chapter does not offer it again.
  const chapterRow = atEnd && complete ? rowCount - 1 : currentRow;
  const currentHeading = headings[headingIndexAt(headings, chapterRow)] ?? null;
  const chapterIndex = chapterAt(chapterStarts, chapterRow);

  /** A jump the reader may want to undo: remembered, with a chip leading back. */
  const jumpToRow = (row: number, seq?: number) => {
    if (seq !== undefined && seq !== navSeqRef.current) return;
    // Already there: nothing to go back to, as in the other readers.
    if (row === currentRow) {
      showRow(row, seq);
      return;
    }
    const origin = currentRow + 1;
    backChip.dismiss();
    pushHistory({
      scrollTop: scrollRef.current?.scrollTop ?? lastScrollTop.current,
      row: currentRow,
    });
    showRow(row, seq);
    offerBackChip(`Back to line ${origin}`);
  };

  const handleHeadingSelect = (startByte: number) => {
    if (model.kind === 'windowed') {
      const match = headings.find((h) => h.startByte === startByte);
      if (match) {
        jumpToRow(match.row);
        return;
      }
      if (!sessionInvalidated && content.resolveTextWindowOffset) {
        const seq = beginNavigation();
        void content
          .resolveTextWindowOffset(model.sessionId, startByte)
          .then((pos) => {
            if (seq !== navSeqRef.current) return;
            jumpToRow(pos.rowIndex, seq);
          })
          .catch((error) => {
            if (isSourceChangedError(error)) invalidateSession();
          });
      }
      return;
    }
    const row = model.rowAtSourceOffset(startByte);
    if (row !== null) jumpToRow(row);
  };

  const goToChapter = (index: number) => {
    const row = chapterStarts[index];
    if (row === undefined) return;
    backChip.dismiss();
    showRow(row);
  };

  const goToChapterEnd = () => {
    const next = chapterStarts[chapterIndex + 1];
    if (next === undefined) {
      scrollToEdge('end');
      return;
    }
    unpin();
    backChip.dismiss();
    cancelTurnAnimation();
    const last = Math.max(next - 1, chapterStarts[chapterIndex] ?? 0);
    scrollToGlobalRow(last, 'end');
  };

  // ---- Progress: by source byte, so it does not depend on row heights ----------

  // `rowCount` and `complete` stand in for the mutable model's loaded length.
  const loadedBytes = useMemo(
    () => model.loadedBytes,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [model, rowCount, complete],
  );
  const currentByte = model.cursorAnchorForRow(currentRow)?.startByteOffset ?? 0;
  const fraction = loadedBytes > 0 ? Math.min(currentByte / loadedBytes, 1) : 0;
  const percent = Math.round(fraction * 100);
  const rowAtFraction = (at: number) => {
    const clamped = Math.min(Math.max(at, 0), 1);
    if (model.kind === 'windowed') {
      return Math.round(clamped * Math.max(rowCount - 1, 0));
    }
    const byte = Math.floor(clamped * loadedBytes);
    return model.rowAtUnit(model.unitAtSourceOffset(byte, 'down') ?? 0);
  };
  const jumpToFraction = (at: number, recordHistory: boolean) => {
    const clamped = Math.min(Math.max(at, 0), 1);
    const origin = currentRow + 1;
    if (model.kind === 'windowed' && !sessionInvalidated && content.resolveTextWindowOffset) {
      const byte = Math.floor(clamped * loadedBytes);
      const originRow = currentRow;
      const previousTop = scrollRef.current?.scrollTop ?? lastScrollTop.current;
      const seq = beginNavigation();
      void content
        .resolveTextWindowOffset(model.sessionId, byte)
        .then((pos) => {
          if (seq !== navSeqRef.current) return;
          if (recordHistory) {
            pushHistory({ scrollTop: previousTop, row: originRow });
          } else {
            backChip.dismiss();
          }
          scrollToGlobalRow(pos.rowIndex, 'start', { pin: true, seq });
          if (recordHistory) offerBackChip(`Back to line ${origin}`);
        })
        .catch((error) => {
          if (isSourceChangedError(error)) invalidateSession();
        });
      return;
    }
    const targetRow = rowAtFraction(clamped);
    if (recordHistory) {
      jumpToRow(targetRow);
    } else {
      backChip.dismiss();
      showRow(targetRow);
    }
  };
  function showRow(row: number, seq?: number) {
    scrollToGlobalRow(row, 'start', seq === undefined ? { pin: true } : { pin: true, seq });
  }
  const describeRow = (row: number) => {
    const heading = headings[headingIndexAt(headings, row)];
    return heading ? `${heading.label} · Line ${row + 1}` : `Line ${row + 1}`;
  };

  // ---- Go To: a line, or a percentage of the file -------------------------------

  const goTo = useGoToField();
  const goToInput = (text: string): boolean => {
    const target = parseGoToInput(text, 'line');
    if (!target || loadedBytes === 0) return false;
    if (target.kind === 'line') {
      if (target.line > rowCount) return false;
      jumpToRow(target.line - 1);
    } else {
      jumpToFraction(target.percent / 100, true);
    }
    return true;
  };
  const scrubber: ScrubberModel | null =
    loadedBytes > 0
      ? {
          value: fraction,
          valueText: `Line ${currentRow + 1} of ${rowCount}, ${percent}%`,
          ticks: headings
            // After the first line: a BOM puts the first heading at byte 3, not 0.
            .filter((heading) => heading.row > 0)
            .map((heading) => ({
              position: Math.min(heading.startByte / loadedBytes, 1),
              label: heading.label,
            })),
          searchMarks: scrubberSearchMarks(
            search.results.map((match) => (match.lineNumber - 1) / Math.max(rowCount, 1)),
          ),
          describe: (at) => `${describeRow(rowAtFraction(at))} · ${Math.round(at * 100)}%`,
          onCommit: (at) => jumpToFraction(at, true),
          onStepPage: turnPage,
          onStepChapter: (direction) => {
            if (hasChapters) {
              goToChapter(chapterIndex + direction);
              return;
            }
            jumpToFraction(fraction + direction * SCRUB_STEP, false);
          },
        }
      : null;

  const gestures = usePageTurnGestures({
    enabled: isActive,
    areaRef: scrollRef,
    pageRef,
    onTurn: turnPage,
    canSwipe: () => {
      const scroller = scrollRef.current;
      return !scroller || scroller.scrollWidth <= scroller.clientWidth + 1;
    },
    canTurn,
  });

  useReaderCommands({
    isActive,
    chromeHidden,
    focusPage,
    search,
    navigator,
    bookmarks: bookmarksController,
    annotations: annotationsController,
    canUndoAnnotationCommand,
    selectionText: activeSelection?.text ?? null,
    markup,
    popover,
    reflowable: {
      preferences: effectivePreferences,
      onChange: updatePreferences,
      panel: preferencesPanel,
    },
    extra: {
      'go.previousPage': { run: () => turnPage(-1) },
      'go.nextPage': { run: () => turnPage(1) },
      'go.previousChapter': {
        run: () => goToChapter(chapterIndex - 1),
        enabled: hasChapters && chapterIndex > 0,
      },
      'go.nextChapter': {
        run: () => goToChapter(chapterIndex + 1),
        enabled: hasChapters && chapterIndex < chapterStarts.length - 1,
      },
      // Without headings a text file is one chapter: Home and End go to its edges.
      'go.chapterStart': hasChapters
        ? { run: () => goToChapter(chapterIndex) }
        : { run: () => scrollToEdge('start'), title: 'Start of Document' },
      'go.chapterEnd': hasChapters
        ? { run: goToChapterEnd }
        : { run: () => scrollToEdge('end'), title: 'End of Document' },
      'go.page': { run: goTo.focus, title: 'Go to Line or Percentage…' },
      'go.back': { run: handleReturnBack, enabled: history.canGoBack },
      'go.forward': { run: handleForward, enabled: history.canGoForward },
    },
  });

  useEffect(() => {
    if (jumpNonce === null) return;
    if (jumpStatus === 'checking') return;
    if (jumpStatus === 'needs_review') {
      const timer = window.setTimeout(() => {
        setPassageChangedNotice({
          message: jumpIsBookmark ? BOOKMARK_CHANGED_MESSAGE : PASSAGE_CHANGED_MESSAGE,
          targetTab: jumpIsBookmark ? 'bookmarks' : 'notes',
        });
        onJumpHandled(jumpNonce);
      }, 0);
      return () => window.clearTimeout(timer);
    }
    if (jumpResolved) {
      const timer = window.setTimeout(() => onJumpHandled(jumpNonce), PULSE_MS);
      return () => window.clearTimeout(timer);
    }
    // In windowed mode an anchor within `loadedBytes` lives outside the current
    // 4,000-row slice until `resolveWindowedAnchor` loads its window (#197).
    if (canResolveWindowedJump) return;
    // Not loaded yet: this effect re-runs as chunks arrive. Once the file has
    // ended the anchor is unreachable, which means the file changed on disk.
    if (!complete && jumpAnchor) return;
    const timer = window.setTimeout(() => {
      setMissedJump(true);
      onJumpHandled(jumpNonce);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [
    jumpNonce,
    jumpStatus,
    jumpIsBookmark,
    jumpResolved,
    canResolveWindowedJump,
    jumpAnchor,
    complete,
    onJumpHandled,
  ]);

  // ---- Rendering -----------------------------------------------------------

  const ranges = useMemo(() => {
    const painted = paint(model, effectiveHighlights);
    // A jump can target an annotation from another notebook, with no highlight here.
    if (
      jumpRange &&
      jumpRequest &&
      !painted.some((range) => range.annotationId === jumpRequest.annotationId)
    ) {
      painted.push({
        annotationId: jumpRequest.annotationId,
        color: '#fde047',
        style: 'highlight',
        ...jumpRange,
      });
    }
    for (const range of searchRanges) painted.push(range);
    if (activeSearchRange) {
      painted.push({
        annotationId: SEARCH_HIGHLIGHT_ID,
        color: SEARCH_HIGHLIGHT_COLOR,
        style: 'highlight',
        ...activeSearchRange,
      });
    }
    return painted;
    // `rowCount` and `complete` stand in for the mutable model's loaded length.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    model,
    rowCount,
    complete,
    effectiveHighlights,
    jumpRequest,
    jumpRange?.startUnit,
    jumpRange?.endUnit,
    searchRanges,
    activeSearchRange?.startUnit,
    activeSearchRange?.endUnit,
  ]);

  const displayTitle = documentDisplayName(document);

  if (load.error) {
    return (
      <div role="alert" className="p-6 text-sm text-destructive">
        Could not read {displayTitle}: {load.error}
      </div>
    );
  }

  return (
    <div
      className="relative flex h-full flex-col bg-background text-foreground"
      data-testid="txt-viewer"
      data-reading-theme={effectivePreferences.theme}
      data-resolved-theme={theme}
      data-reading-margins={effectivePreferences.margins}
      data-join-wrapped={joinWrappedLines ? 'on' : 'off'}
    >
      <ReaderToolbar
        isActive={isActive}
        leading={
          <>
            <ToolbarButton
              icon={PanelLeft}
              label="Sidebar"
              command="view.toggleSidebar"
              pressed={showSidebar}
              testId="sidebar-toggle"
              disabled={chromeHidden}
              onClick={() => navigator.toggle()}
            />
            <HistoryButtons
              canGoBack={history.canGoBack}
              canGoForward={history.canGoForward}
              onBack={handleReturnBack}
              onForward={handleForward}
            />
          </>
        }
        center={
          <ToolbarTitle
            title={displayTitle}
            stem={document.title}
            subtitle={currentHeading?.label}
          />
        }
        trailing={
          <>
            <AppearanceMenu
              open={preferencesPanel.open}
              onToggle={preferencesPanel.toggle}
              onClose={preferencesPanel.close}
              preferences={effectivePreferences}
              onChange={updatePreferences}
              format="txt"
              txtJoinWrappedLines={{
                checked: joinWrappedLines,
                detected: hardWrap.isHardWrapped,
                onChange: (checked) => setJoinWrappedOverride({ key: loadKey, value: checked }),
              }}
            />
            <MarkupToggleButton
              visible={markup.visible}
              highlightMode={annotationsController.highlightMode}
              onToggle={markup.toggle}
            />
            <ToolbarSeparator />
            <GoToField
              inputRef={goTo.inputRef}
              label="Go to line or percentage"
              tooltipLabel="Go to line, or a percentage such as 50%"
              placeholder="Line or %"
              onGo={goToInput}
              onReturnFocus={() => focusPage(true)}
            />
            <BookmarkToggleButton
              bookmarked={bookmarksController.isCurrentBookmarked}
              onToggle={bookmarksController.toggleCurrentBookmark}
            />
            <ToolbarSearchField
              search={search}
              onReturnFocus={() => scrollRef.current?.focus({ preventScroll: true })}
              onShowResults={() => navigator.show('search')}
            />
          </>
        }
      />
      <div className="relative flex min-h-0 flex-1">
        {showSidebar && (
          <ReaderNavigator
            navigator={navigator}
            bookmarks={bookmarksController}
            annotations={annotationsController}
            search={search}
            groupSearchResults={false}
            onReturnFocus={focusPage}
            contents={{
              items: outline,
              currentId: currentHeading ? headingId(currentHeading) : null,
              emptyMessage: complete
                ? 'No chapter headings found in this file.'
                : 'Looking for chapter headings…',
              onSelect: handleHeadingSelect,
            }}
            annotationPlacement={(annotation) => ({
              order: asTxtAnchor(annotation.anchor)?.startByteOffset ?? Number.MAX_SAFE_INTEGER,
            })}
          />
        )}
        <div ref={readerAreaRef} className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {markup.visible && <MarkupBar controller={annotationsController} onClose={markup.hide} />}
          <SelectionPopover
            popover={popover}
            annotations={annotationsController}
            selection={activeSelection}
            boundsRef={readerAreaRef}
            onExcerpt={onExcerptSelection}
            canExcerpt={canExcerpt}
            excerptTargetTitle={excerptTargetTitle}
            onClearExcerptTarget={onClearExcerptTarget}
            onReturnFocus={() => scrollRef.current?.focus({ preventScroll: true })}
          />
          <ReaderPopoverLayer hidden={chromeHidden}>
            {load.hadReplacements && replacementsClosedFor !== loadKey && (
              <ReaderNotice
                tone="warning"
                testId="txt-replacements-notice"
                onDismiss={() => setReplacementsClosedFor(loadKey)}
              >
                This file has bytes that are not valid UTF-8. They are shown as �.
              </ReaderNotice>
            )}
            {missedJump && (
              <ReaderNotice tone="warning" onDismiss={() => setMissedJump(false)}>
                That excerpt is past the end of this file, which may have changed since it was
                saved.
              </ReaderNotice>
            )}
            {passageChangedNotice && (
              <ReaderNotice
                tone="warning"
                testId="passage-changed-notice"
                onDismiss={() => setPassageChangedNotice(null)}
                action={{
                  label:
                    passageChangedNotice.targetTab === 'notes'
                      ? 'Review highlights'
                      : 'Review bookmarks',
                  onClick: () => {
                    const target = passageChangedNotice.targetTab;
                    setPassageChangedNotice(null);
                    navigator.show(target);
                  },
                }}
              >
                {passageChangedNotice.message}
              </ReaderNotice>
            )}
            {complete &&
              reviewNoticeDismissedKey !== loadKey &&
              (verificationCounts.mismatchedAnnotationIds.length > 0 ||
                verificationCounts.mismatchedBookmarkIds.length > 0) && (
                <ReaderNotice
                  tone="warning"
                  testId="anchor-review-notice"
                  onDismiss={() => setReviewNoticeDismissedKey(loadKey)}
                  action={{
                    label: 'Review',
                    onClick: () =>
                      navigator.show(
                        verificationCounts.mismatchedAnnotationIds.length > 0
                          ? 'notes'
                          : 'bookmarks',
                      ),
                  }}
                >
                  {formatNeedsReviewSummary(
                    verificationCounts.mismatchedAnnotationIds.length,
                    verificationCounts.mismatchedBookmarkIds.length,
                  )}
                </ReaderNotice>
              )}
          </ReaderPopoverLayer>
          <div className="group/page relative flex min-h-0 flex-1 flex-col">
            <div
              ref={scrollRef}
              onScroll={onScroll}
              // The reader scrolling by hand lets go of a jump's row.
              onWheel={unpin}
              onPointerDown={unpin}
              onTouchStart={unpin}
              onKeyDown={unpin}
              tabIndex={-1}
              data-testid="txt-scroll"
              data-turn-zone={gestures.zone ?? undefined}
              className="min-h-0 flex-1 overflow-auto outline-none"
              style={{ ...pageSurfaceStyle(theme), cursor: zoneCursor(gestures.zone) || undefined }}
            >
              <div
                ref={pageRef}
                role="document"
                onClick={openClickedHighlight}
                aria-label={displayTitle}
                // Hyphenation needs a language; a text file declares none.
                lang={window.navigator.language || undefined}
                className="relative mx-auto w-full"
                style={{
                  height: virtualizer.getTotalSize(),
                  maxWidth: Number.isFinite(page.maxWidth) ? page.maxWidth : '100%',
                  fontFamily,
                  fontSize: `${(effectivePreferences.fontSize / 100).toFixed(2)}rem`,
                  lineHeight:
                    effectivePreferences.lineSpacing === 1.75
                      ? 1.625
                      : effectivePreferences.lineSpacing,
                }}
              >
                {virtualizer.getVirtualItems().map((item) => {
                  const block: TxtDisplayBlock = displayBlocks
                    ? (displayBlocks[item.index] ?? {
                        startRow: windowStartRow + item.index,
                        endRow: windowStartRow + item.index,
                      })
                    : {
                        startRow: windowStartRow + item.index,
                        endRow: windowStartRow + item.index,
                      };
                  const joined = block.endRow > block.startRow;
                  return (
                    <div
                      key={item.key}
                      data-index={item.index}
                      data-start-row={block.startRow}
                      data-end-row={block.endRow}
                      dir="auto"
                      ref={virtualizer.measureElement}
                      className="absolute top-0 left-0 min-h-[1lh] w-full break-words whitespace-pre-wrap"
                      style={{
                        transform: `translateY(${item.start}px)`,
                        paddingInline: page.sidePadding,
                        ...(effectivePreferences.justify
                          ? { textAlign: 'justify', hyphens: 'auto' }
                          : { textAlign: 'start', hyphens: 'manual' }),
                      }}
                    >
                      {!joined ? (
                        <TxtRow
                          segments={segmentRow(
                            model.rowStart(block.startRow),
                            model.rowStart(block.startRow + 1),
                            model.rowText(block.startRow),
                            ranges,
                          )}
                          pulsingAnnotationId={pulsingAnnotationId}
                        />
                      ) : (
                        Array.from(
                          { length: block.endRow - block.startRow + 1 },
                          (_, offset) => block.startRow + offset,
                        ).map((globalRow) => {
                          const rowStart = model.rowStart(globalRow);
                          const nextRowStart = model.rowStart(globalRow + 1);
                          const text = model.rowText(globalRow);
                          const hasNext = globalRow < block.endRow;
                          const rowEndUnit = rowStart + text.length;
                          const joiner = hasNext
                            ? joinerTextBetween(text, model.rowText(globalRow + 1))
                            : '';
                          return (
                            <span key={globalRow}>
                              <TxtRow
                                segments={segmentRow(rowStart, nextRowStart, text, ranges)}
                                pulsingAnnotationId={pulsingAnnotationId}
                              />
                              {hasNext && joiner.length > 0 && (
                                <TxtJoiner
                                  unit={rowEndUnit}
                                  unitEnd={nextRowStart}
                                  text={joiner}
                                  range={rangeCoveringBreak(rowEndUnit, ranges)}
                                  pulsingAnnotationId={pulsingAnnotationId}
                                />
                              )}
                            </span>
                          );
                        })
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
            <PageTurnChevrons onPrevious={() => turnPage(-1)} onNext={() => turnPage(1)} />
          </div>
          <ReaderFooter
            readouts={{
              position: `Line ${currentRow + 1} of ${rowCount}${complete ? '' : '…'}`,
              percent: `${percent}%${complete ? '' : '…'}`,
            }}
            scrubber={scrubber}
            backLabel={backChip.label}
            onBack={handleReturnBack}
            style={pageFooterStyle(theme)}
          />
        </div>
      </div>
    </div>
  );
}
