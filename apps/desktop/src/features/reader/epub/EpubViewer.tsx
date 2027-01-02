import {
  ArrowLeftRight,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  FileText,
  PanelLeft,
  ScrollText,
} from 'lucide-react';
import {
  type CSSProperties,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';

import { type SegmentedOption, SegmentedControl } from '@/components/ui/segmented-control';
import { suppressFrameContextMenu } from '@/features/commands/contextMenu';
import { dispatchEscape } from '@/features/commands/escape';
import { dispatchCommandKeydown } from '@/features/commands/registry';
import {
  type AnnotationPlacement,
  localHighlights,
  useAnnotationsController,
} from '@/features/reader/AnnotationsPanel';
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
  type DocumentSearchOutcome,
  SEARCH_HIGHLIGHT_COLOR,
  SEARCH_HIGHLIGHT_ID,
  SEARCH_MATCH_COLOR,
  searchMatchId,
  type SearchOptions,
  ToolbarSearchField,
  useDocumentSearch,
} from '@/features/reader/DocumentSearch';
import { MarkupBar, MarkupToggleButton } from '@/features/reader/markup/MarkupBar';
import { dispatchColorShortcut } from '@/features/reader/markup/colorShortcut';
import { ExternalLinkCard } from '@/features/reader/markup/ExternalLinkCard';
import { LinkPeek, type LinkPeekTarget } from '@/features/reader/markup/LinkPeek';
import { useLinkPeek } from '@/features/reader/markup/useLinkPeek';
import { SelectionPopover } from '@/features/reader/markup/SelectionPopover';
import { useSelectionPopover } from '@/features/reader/markup/useSelectionPopover';
import { ReaderNavigator } from '@/features/reader/navigator/NavigatorSidebar';
import { indexOutline, type OutlineNode } from '@/features/reader/navigator/OutlineTree';
import { useNavigator } from '@/features/reader/navigator/useNavigator';
import { PULSE_MS } from '@/features/reader/pulse';
import { AppearanceMenu, useAppearancePanel } from '@/features/reader/appearance/AppearancePopover';
import { resolvePageTransition } from '@/features/reader/appearance/transition';
import { ReaderNotice, ReaderPopoverLayer } from '@/features/reader/ReaderNotice';
import {
  computeReadingLayout,
  EPUB_BASE_FONT_REM,
  measureCharWidth,
  rootFontSizePx,
} from '@/features/reader/appearance/measure';
import {
  DEFAULT_SERIF_STACK,
  fontStack,
  PAGE_PALETTES,
  pageFooterStyle,
  pageSurfaceStyle,
  PAPER_CURL_PALETTES,
  paperCurlVariables,
} from '@/features/reader/appearance/themes';
import { useResolvedReadingTheme } from '@/features/reader/appearance/useResolvedTheme';
import {
  HistoryButtons,
  ReaderToolbar,
  TOOLBAR_HEIGHT_PX,
  ToolbarButton,
  ToolbarSeparator,
  ToolbarTitle,
} from '@/features/reader/ReaderToolbar';
import {
  animatePageTurn,
  cancelPageTurn,
  hasSelectionIn,
  isOverContent,
  type TurnDirection,
  type TurnSource,
  usePageTurnGestures,
  zoneCursor,
} from '@/features/reader/paging/pageTurn';
import { PageTurnChevrons } from '@/features/reader/paging/PageTurnChevrons';
import { PageTurnShadow } from '@/features/reader/paging/PageTurnShadow';
import {
  ReaderFooter,
  type ScrubberModel,
  scrubberSearchMarks,
} from '@/features/reader/progress/ReaderFooter';
import { useBackChip } from '@/features/reader/progress/useBackChip';
import type { FooterReadouts } from '@/features/reader/progress/useFooterReadout';
import { useMarkupToolbar, useReaderCommands } from '@/features/reader/useReaderCommands';
import { useJumpHistory, useSearchTrip } from '@/features/reader/useJumpHistory';
import { documentDisplayName, normalizeMetadataTitle } from '@/lib/documentTitles';
import { cn } from '@/lib/utils';
import {
  type AnchorVerificationStatus,
  type Annotation,
  type AnnotationStyle,
  type Bookmark,
  DEFAULT_READING_PREFERENCES,
  type DocumentViewerProps,
  type EpubAnchor,
  type EpubBilingualView,
  type ReaderSelection,
  type ReadingPreferences,
  type ReanchorSuggestion,
} from '@/types/domain';

import {
  hasHiddenBilingualContent,
  hiddenBilingualRole,
  normalizeEnabledSecondaryLanguages,
} from './bilingual';
import { BilingualViewMenu } from './BilingualViewMenu';
import { CodeBlockOverlay, type ExpandedCodeBlock } from './CodeBlockOverlay';
import {
  findEpubReanchorSuggestion,
  verifyEpubAnnotation,
  verifyEpubBookmark,
} from './epubAnchorVerification';
import { describeEpubOpenError, type EpubOpenErrorInfo } from './epubArchive';
import {
  type EpubBilingualLanguages,
  type EpubBilingualPeekTarget,
  type EpubCodeBlockHover,
  type EpubHandle,
  type EpubLocation,
  type EpubLogicalChapter,
  type EpubPageDirection,
  type EpubReadingMode,
  type EpubSearchMatch,
  type EpubTocItem,
  openEpubDocument,
} from './epubEngine';
import { EpubOpenErrorView } from './EpubOpenErrorView';
import {
  type OpenTranslationPeek,
  TranslationPeekOverlay,
  type TranslationPeekSource,
} from './TranslationPeekOverlay';
import {
  collectChapterTocItems,
  findLogicalChapterForSpineFraction,
  flattenToc,
  resolveEpubFallbackChapterLabel,
  sameChapter,
} from './epubTocLocation';
import {
  bookFraction,
  buildTextWeights,
  countVisibleBilingualText,
  locateBookFraction,
  measureBook,
  minutesLeftInSection,
  minutesLeftText,
  readCachedWeights,
  sectionCountForMinutes,
  type TextWeights,
  writeCachedWeights,
} from './textWeights';

const CURSOR_DEBOUNCE_MS = 400;
const SCROLL_EDGE_SETTLE_MS = 250;
const FALLBACK_HIGHLIGHT = '#fde047';
/** Marks are drawn just after a chapter displays, so a pulse waits for them this long. */
const MARK_WAIT_MS = 2000;
const MARK_POLL_MS = 50;

const READING_MODES: readonly SegmentedOption<EpubReadingMode>[] = [
  { value: 'spread', label: 'Two pages', icon: BookOpen, command: 'view.layoutTwoPage' },
  { value: 'paged', label: 'Single page', icon: FileText, command: 'view.layoutSingle' },
  { value: 'scroll', label: 'Scroll', icon: ScrollText, command: 'view.layoutScroll' },
];

/** A mark the viewer has asked epub.js to draw. */
interface PaintedMark {
  cfiRange: string;
  color: string;
  style: AnnotationStyle;
  hasNote: boolean;
}

const asEpubAnchor = (anchor: { format: string } | null | undefined): EpubAnchor | null =>
  anchor?.format === 'epub' ? (anchor as EpubAnchor) : null;

const annotationVerifySignature = (annotation: Annotation): string =>
  `${annotation.id}:${annotation.sourceFileHash ?? ''}:${annotation.excerptText ?? ''}:${JSON.stringify(annotation.anchor)}`;

const bookmarkVerifySignature = (bookmark: Bookmark): string =>
  `${bookmark.id}:${bookmark.sourceFileHash ?? ''}:${bookmark.label}:${JSON.stringify(bookmark.anchor)}`;

function toOutlineNodes(items: readonly EpubTocItem[]): OutlineNode<string>[] {
  return items.map((item) => ({
    id: item.id,
    label: item.label,
    target: item.href || null,
    children: toOutlineNodes(item.children),
  }));
}

function findOutlineItem(items: readonly EpubTocItem[], href: string): EpubTocItem | null {
  for (const item of items) {
    if (sameChapter(item.href, href)) return item;
    const nested = findOutlineItem(item.children, href);
    if (nested) return nested;
  }
  return null;
}

function findOutlineLabel(items: readonly EpubTocItem[], href: string): string | null {
  return findOutlineItem(items, href)?.label ?? null;
}

/** The title to show for each spine chapter: the last TOC entry at or before it. */
function chapterTitlesBySpine(handle: EpubHandle | null): readonly (string | null)[] {
  const count = handle?.chapterCount ?? 0;
  if (!handle || count === 0) return [];
  const titles: (string | null)[] = Array.from({ length: count }, () => null);
  for (const item of flattenToc(handle.toc)) {
    const index = handle.spineIndexOf(item.href);
    if (index >= 0 && titles[index] === null) titles[index] = item.label;
  }
  for (let index = 1; index < count; index += 1) titles[index] ??= titles[index - 1] ?? null;
  return titles;
}

/**
 * A tick where each top-level chapter starts, or each spine file without a TOC,
 * placed by the text before it once the book has been measured.
 */
function chapterTicks(
  handle: EpubHandle | null,
  weights: TextWeights | null,
  logicalChapters: readonly EpubLogicalChapter[],
): ScrubberModel['ticks'] {
  const count = handle?.chapterCount ?? 0;
  if (!handle || count === 0) return [];
  const hasSplitSpine = logicalChapters.some((chapter) => chapter.isSplitSpine);
  if (!hasSplitSpine) {
    if (count <= 1) return [];
    const starts = new Map<number, string>();
    for (const item of collectChapterTocItems(handle.toc, { spineCount: count })) {
      const index = handle.spineIndexOf(item.href);
      if (index > 0 && !starts.has(index)) starts.set(index, item.label);
    }
    if (handle.toc.length === 0) {
      for (let index = 1; index < count; index += 1) starts.set(index, `Chapter ${index + 1}`);
    }
    return [...starts].map(([index, label]) => ({
      position: bookFraction(weights, count, index, 0),
      label,
    }));
  }

  const ticks: { position: number; label: string }[] = [];
  for (const chapter of logicalChapters) {
    if (chapter.index === 0) continue;
    if (chapter.tocId === null && handle.toc.length > 0) continue;
    const within = chapter.isSplitSpine
      ? chapter.spineTotalChars !== null && chapter.spineTotalChars > 0
        ? chapter.startCharOffset / chapter.spineTotalChars
        : chapter.subIndex / Math.max(chapter.subCount, 1)
      : 0;
    const position = bookFraction(weights, count, chapter.spineIndex, within);
    if (position <= 0) continue;
    ticks.push({ position, label: chapter.label });
  }
  return ticks;
}

/**
 * How far through the book a location's page ends, `0..1`, once the book's text
 * has been measured: what "of book" and the Recent list say. Undefined before.
 */
function measuredProgress(location: EpubLocation, weights: TextWeights | null): number | undefined {
  const { chapterIndex, totalChapters } = location;
  if (!weights || chapterIndex === undefined || totalChapters === undefined) return undefined;
  if (weights.sections.length !== totalChapters) return undefined;
  const within = location.chapterEnd ?? location.chapterStart ?? 0;
  // Four places is finer than any percentage shown and keeps reports from jittering.
  return Math.round(bookFraction(weights, totalChapters, chapterIndex, within) * 1e4) / 1e4;
}

const pagesLeftText = (left: number) =>
  left <= 0
    ? 'Last page in chapter'
    : left === 1
      ? '1 page left in chapter'
      : `${left} pages left in chapter`;

/**
 * The TOC entry for the chapter being read: one that names the chapter file
 * itself, else the first that points into it.
 */
function currentTocId(items: readonly EpubTocItem[], href: string | null): string | null {
  if (!href) return null;
  let inFile: string | null = null;
  const walk = (nodes: readonly EpubTocItem[]): string | null => {
    for (const item of nodes) {
      if (sameChapter(item.href, href)) {
        if (!item.href.includes('#')) return item.id;
        inFile ??= item.id;
      }
      const nested = walk(item.children);
      if (nested) return nested;
    }
    return null;
  };
  return walk(items) ?? inFile;
}

/** EPUB reader: epub.js renders each chapter in an iframe, addressed by CFI. */
export function EpubViewer({
  document,
  isActive,
  chromeHidden = false,
  content,
  highlights,
  jumpRequest,
  onSelectionChange,
  onJumpHandled,
  onCursorChange,
  preferences,
  onPreferencesChange,
  onBilingualSwappedChange,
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
  onDocumentTitle,
  onAnchorVerificationChange,
  onReanchorAnnotation,
  onCloseTab,
  onRelinkFile,
  isRelinking,
}: DocumentViewerProps<'epub'>) {
  const documentId = document.id;
  // Snapshot the source hash this EPUB handle was opened from (#181).
  const [sourceFileHash] = useState(document.fileHash);
  const hostRef = useRef<HTMLDivElement>(null);
  const curlHostRef = useRef<HTMLDivElement>(null);
  const turnShadowRef = useRef<HTMLDivElement>(null);
  const readerAreaRef = useRef<HTMLDivElement>(null);
  const pendingAreaDownRef = useRef<{ x: number; y: number } | null>(null);
  const pendingFrameDownRef = useRef<{ x: number; y: number } | null>(null);
  const [handle, setHandle] = useState<EpubHandle | null>(null);
  const [bilingualState, setBilingualState] = useState<{
    book: EpubHandle;
    value: boolean;
    languages: EpubBilingualLanguages;
  } | null>(null);
  const [bilingualMenuOpen, setBilingualMenuOpen] = useState(false);
  const [enabledSecondaryLanguages, setEnabledSecondaryLanguages] = useState<
    readonly string[] | null
  >(() => {
    try {
      const raw = window.localStorage.getItem(`synapseread.bilingualLangs.${sourceFileHash}`);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
        return parsed.length > 0 ? parsed : null;
      }
    } catch {
      // Ignore storage access errors.
    }
    return null;
  });
  const updateEnabledSecondaryLanguages = useCallback(
    (next: readonly string[] | null) => {
      setEnabledSecondaryLanguages(next);
      try {
        const key = `synapseread.bilingualLangs.${sourceFileHash}`;
        if (next === null) window.localStorage.removeItem(key);
        else window.localStorage.setItem(key, JSON.stringify(next));
      } catch {
        // Ignore storage access errors.
      }
    },
    [sourceFileHash],
  );
  const [localBilingualSwapped, setLocalBilingualSwapped] = useState<boolean>(() =>
    Boolean(document.epubBilingualSwapped),
  );
  const bilingualSwapped = onBilingualSwappedChange
    ? Boolean(document.epubBilingualSwapped)
    : localBilingualSwapped;
  const updateBilingualSwapped = useCallback(
    (next: boolean) => {
      if (onBilingualSwappedChange) onBilingualSwappedChange(next);
      else setLocalBilingualSwapped(next);
    },
    [onBilingualSwappedChange],
  );
  const isBilingual =
    handle !== null &&
    (bilingualState?.book === handle ? bilingualState.value : Boolean(handle.isBilingual));
  const bilingualSecondaryLanguages = useMemo<readonly string[]>(() => {
    if (!handle) return [];
    if (bilingualState?.book === handle) return bilingualState.languages.secondary;
    return handle.bilingualLanguages?.secondary ?? [];
  }, [handle, bilingualState]);
  const [activeSelection, setActiveSelection] = useState<ReaderSelection | null>(null);
  const [hoveredCodeBlock, setHoveredCodeBlock] = useState<EpubCodeBlockHover | null>(null);
  const [expandedCodeBlock, setExpandedCodeBlock] = useState<ExpandedCodeBlock | null>(null);
  const [hoveredBilingualParagraph, setHoveredBilingualParagraph] =
    useState<EpubBilingualPeekTarget | null>(null);
  const [openTranslationPeek, setOpenTranslationPeek] = useState<OpenTranslationPeek | null>(null);
  const [staleAnnotationIds, setStaleAnnotationIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [localPreferences, setLocalPreferences] = useState<ReadingPreferences>(
    () => preferences ?? DEFAULT_READING_PREFERENCES,
  );
  const effectivePreferences = preferences ?? localPreferences;
  const bilingualView = effectivePreferences.epubBilingualView;
  const [lastSingleBilingualView, setLastSingleBilingualView] = useState<
    'original' | 'translation'
  >(bilingualView === 'translation' ? 'translation' : 'original');
  if (
    (bilingualView === 'original' || bilingualView === 'translation') &&
    lastSingleBilingualView !== bilingualView
  ) {
    setLastSingleBilingualView(bilingualView);
  }
  const effectiveSecondaryLanguages = useMemo(
    () =>
      bilingualSecondaryLanguages.length > 1
        ? normalizeEnabledSecondaryLanguages(bilingualSecondaryLanguages, enabledSecondaryLanguages)
        : bilingualSecondaryLanguages,
    [bilingualSecondaryLanguages, enabledSecondaryLanguages],
  );
  const bilingualVisibility = useMemo(
    () => ({
      view: bilingualView,
      ...(bilingualSecondaryLanguages.length > 1 && enabledSecondaryLanguages !== null
        ? { enabledSecondaryLanguages: effectiveSecondaryLanguages }
        : {}),
    }),
    [
      bilingualView,
      bilingualSecondaryLanguages.length,
      enabledSecondaryLanguages,
      effectiveSecondaryLanguages,
    ],
  );
  const hasHiddenBilingual =
    isBilingual && hasHiddenBilingualContent(bilingualVisibility, bilingualSecondaryLanguages);
  const canPeekBilingual = isBilingual && bilingualView !== 'both';
  const hiddenMatchRole =
    isBilingual && hasHiddenBilingual
      ? (hiddenBilingualRole(bilingualVisibility, bilingualSecondaryLanguages) ?? 'translation')
      : 'translation';
  const readingMode = effectivePreferences.epubReadingMode;
  const paged = readingMode !== 'scroll';
  const cancelTurnAnimation = useCallback(() => {
    if (hostRef.current) cancelPageTurn(hostRef.current);
  }, []);
  const preferencesPanel = useAppearancePanel();
  const theme = useResolvedReadingTheme(effectivePreferences.theme);
  // The engine paints the page; it gets the theme already settled against the system.
  const enginePreferences = useMemo(
    () => ({ ...effectivePreferences, theme }),
    [effectivePreferences, theme],
  );

  // ---- Reading measure: column count and page width -------------------------

  const areaRef = useRef<HTMLDivElement>(null);
  const pageFrameRef = useRef<HTMLDivElement>(null);
  const [availableWidth, setAvailableWidth] = useState(0);
  useLayoutEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    setAvailableWidth(area.clientWidth);
    const observer = new ResizeObserver(() => setAvailableWidth(area.clientWidth));
    observer.observe(area);
    return () => observer.disconnect();
  }, []);
  const [currentHref, setCurrentHref] = useState<string | null>(null);
  const [currentCfi, setCurrentCfi] = useState<string | null>(null);
  const [activeTocEntry, setActiveTocEntry] = useState<{
    id: string | null;
    label: string | null;
  } | null>(null);
  const [logicalChapterPosition, setLogicalChapterPosition] = useState<{
    index: number;
    total: number;
    endFraction?: number;
  } | null>(null);
  const [tocIndexVersion, setTocIndexVersion] = useState(0);
  const [pageDirection, setPageDirection] = useState<EpubPageDirection>('ltr');
  const isRtl = pageDirection === 'rtl';
  const [chapterFontFamily, setChapterFontFamily] = useState<string | null>(null);
  /**
   * Each chapter's resolved body font, by href. The family is the book's own unless
   * the reader asked for a serif or sans stack, so it only has to be read once per
   * chapter — and again when the typography preferences change.
   */
  const chapterFonts = useRef(new Map<string, string | null>());
  // Measure the base (100%) advance so font size scales glyphs without changing page width.
  const charWidth = measureCharWidth(
    fontStack(effectivePreferences.fontFamily) ?? (chapterFontFamily || DEFAULT_SERIF_STACK),
    rootFontSizePx() * EPUB_BASE_FONT_REM,
  );
  const layout = computeReadingLayout({
    availableWidth,
    charWidth,
    margins: effectivePreferences.margins,
    pageWidth: effectivePreferences.pageWidth,
    spread: readingMode === 'spread',
  });
  // Read when the book opens, so the first render already has the right pages.
  const columnsRef = useRef(layout.columns);
  useEffect(() => {
    columnsRef.current = layout.columns;
  });
  const navigator = useNavigator('epub', ['contents', 'notes', 'bookmarks']);
  // Opening the book, or activating its tab, hands the keyboard to the page so
  // Page Down and the arrows work at once. Text entry and the tablist keep focus (#50).
  const focusPage = useFocusPageOnActivate(hostRef, isActive);

  const updatePreferences = useCallback(
    (patch: Partial<ReadingPreferences>) => {
      setLocalPreferences((prev) => ({ ...(preferences ?? prev), ...patch }));
      onPreferencesChange?.(patch);
    },
    [onPreferencesChange, preferences],
  );
  const [staleBookmarkIds, setStaleBookmarkIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pageInfo, setPageInfo] = useState<{ page: number; totalPages: number } | null>(null);
  const [chapterPosition, setChapterPosition] = useState<{
    chapter: number;
    totalChapters: number;
    /** The engine's own estimate, used when it reports no in-chapter position. */
    percent: number;
    fraction: number;
    /** Where the page starts and ends in its chapter, `0..1`. */
    chapterStart?: number;
    chapterEnd?: number;
  } | null>(null);
  /** Each chapter's share of the text, for the book it was measured in. */
  const [measured, setMeasured] = useState<{ book: EpubHandle; weights: TextWeights } | null>(null);
  const textWeightsRef = useRef<TextWeights | null>(null);
  const textWeights = measured !== null && measured.book === handle ? measured.weights : null;
  /**
   * The book position shown in the footer and scrubber: by characters once the
   * book is measured, by spine file until then.
   */
  const bookProgress = useMemo(() => {
    if (!chapterPosition) return null;
    const { chapter, totalChapters, chapterStart, chapterEnd } = chapterPosition;
    const weighted =
      textWeights !== null &&
      textWeights.sections.length === totalChapters &&
      chapterStart !== undefined;
    if (!weighted) return chapterPosition;
    return {
      ...chapterPosition,
      percent: Math.round(
        bookFraction(textWeights, totalChapters, chapter - 1, chapterEnd ?? chapterStart) * 100,
      ),
      fraction: bookFraction(textWeights, totalChapters, chapter - 1, chapterStart),
    };
  }, [chapterPosition, textWeights]);
  const history = useJumpHistory<string>();
  const pushHistory = history.push;
  const searchTrip = useSearchTrip(pushHistory);
  const backChip = useBackChip(history.canGoBack);
  const offerBackChip = backChip.offer;
  const markup = useMarkupToolbar();
  const [error, setError] = useState<EpubOpenErrorInfo | null>(null);
  const [missedJump, setMissedJump] = useState(false);
  const [hiddenTranslationReveal, setHiddenTranslationReveal] = useState<{
    nonce: number;
    kind: 'translation' | 'original';
  } | null>(null);
  const hiddenRevealSeqRef = useRef(0);
  // Taken once: the store feeds every cursor report back through this prop.
  const [initialCursor] = useState(() => asEpubAnchor(document.lastCursorAnchor));
  const [initialJump] = useState(jumpRequest);
  const currentLocationRef = useRef<EpubLocation | null>(null);

  /**
   * Jumps, page turns, scrubs, and relayouts still on their way. Until they
   * settle, `currentLocationRef` may still be the page the reader is leaving,
   * so a bookmark toggled now waits for them (#100, #121).
   */
  const navigationSessionRef = useRef(0);
  const navigationsInFlight = useRef(0);
  const bookmarkToggleQueued = useRef(false);
  const scrubDoneRef = useRef<(() => void) | null>(null);
  const [navigationsSettled, setNavigationsSettled] = useState(0);
  const trackNavigation = useCallback(<T,>(navigation: Promise<T>): Promise<T> => {
    const session = navigationSessionRef.current;
    navigationsInFlight.current += 1;
    // A counter, not a flag: a jump that settles before React renders would leave a
    // flag where it started, and nothing would run the waiting toggle.
    const settle = () => {
      if (session !== navigationSessionRef.current) return;
      navigationsInFlight.current = Math.max(0, navigationsInFlight.current - 1);
      if (navigationsInFlight.current === 0) setNavigationsSettled((count) => count + 1);
    };
    return navigation.finally(settle);
  }, []);

  // Callbacks and flags the long-lived engine listeners read at the time they fire.
  const latest = useRef({
    isActive,
    paged,
    onSelectionChange,
    onCursorChange,
    onDocumentTitle,
  });
  useEffect(() => {
    latest.current = {
      isActive,
      paged,
      onSelectionChange,
      onCursorChange,
      onDocumentTitle,
    };
  });

  // ---- Opening, and reporting the reading position -------------------------

  const restored = useRef(false);
  const lastReported = useRef(initialCursor?.cfiRange ?? null);
  const lastReportedProgress = useRef<number | undefined>(undefined);
  /**
   * The percentage saved last session, sent with the cursor until this book is
   * measured. Leaving progress out clears the saved one, and a reader who turns a
   * page and closes the book before measuring finishes should not lose it.
   */
  const savedProgress = useRef<number | undefined>(undefined);
  const flushCursorRef = useRef<() => void>(() => undefined);
  const pendingLocation = useRef<EpubLocation | null>(null);
  const cursorTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;
    let opened: EpubHandle | null = null;
    const sourceFileHash = document.fileHash;
    savedProgress.current = document.lastProgress ?? undefined;
    lastReportedProgress.current = savedProgress.current;

    const flushCursor = () => {
      const location = pendingLocation.current;
      pendingLocation.current = null;
      if (!location) return;
      const progress = measuredProgress(location, textWeightsRef.current) ?? savedProgress.current;
      if (location.cfi === lastReported.current && progress === lastReportedProgress.current) {
        return;
      }
      lastReported.current = location.cfi;
      lastReportedProgress.current = progress;
      latest.current.onCursorChange(
        { format: 'epub', cfiRange: location.cfi, chapterHref: location.href },
        progress,
      );
    };
    flushCursorRef.current = flushCursor;

    void (async () => {
      try {
        const source = await content.loadDocumentSource(document);
        if (cancelled) return;
        const engine = await openEpubDocument(
          source,
          host,
          effectivePreferences.epubReadingMode,
          enginePreferences,
          columnsRef.current,
          bilingualSwapped,
          enabledSecondaryLanguages,
        );
        if (cancelled) {
          engine.destroy();
          return;
        }
        opened = engine;
        setPageDirection(engine.direction ?? 'ltr');
        engine.onBilingualChange?.((next, langs) => {
          if (!cancelled) {
            setBilingualState({
              book: engine,
              value: next,
              languages: langs ?? engine.bilingualLanguages ?? { primary: null, secondary: [] },
            });
          }
        });
        engine.onHiddenTranslationRevealed?.((revealed, kind) => {
          if (cancelled) return;
          if (revealed) {
            hiddenRevealSeqRef.current += 1;
            setHiddenTranslationReveal({
              nonce: hiddenRevealSeqRef.current,
              kind: kind ?? 'translation',
            });
          } else {
            setHiddenTranslationReveal(null);
          }
        });

        const metadataTitle = normalizeMetadataTitle(engine.metadataTitle);
        if (metadataTitle) {
          latest.current.onDocumentTitle?.(metadataTitle, sourceFileHash);
        }

        const spineTitles = chapterTitlesBySpine(engine);
        let hasSelection = false;
        engine.onSelection((selection) => {
          if (!latest.current.isActive) return;
          if (!selection) {
            if (hasSelection) {
              setActiveSelection(null);
              latest.current.onSelectionChange(null);
            }
            hasSelection = false;
            return;
          }
          hasSelection = true;
          const locationLabel =
            selection.chapterLabel !== undefined
              ? selection.chapterLabel
              : resolveEpubFallbackChapterLabel(
                  engine.toc,
                  selection.chapterHref,
                  engine.spineIndexOf(selection.chapterHref),
                  spineTitles,
                );
          const nextSelection: ReaderSelection = {
            documentId,
            anchor: {
              format: 'epub',
              cfiRange: selection.cfiRange,
              chapterHref: selection.chapterHref,
            },
            text: selection.text,
            imagePng: null,
            locationLabel,
            sourceFileHash,
          };
          setActiveSelection(nextSelection);
          latest.current.onSelectionChange(nextSelection);
        });
        engine.onLocation((location) => {
          currentLocationRef.current = location;
          setCurrentHref(location.href);
          setCurrentCfi(location.cfi);
          if (location.direction !== undefined) {
            setPageDirection(location.direction);
          }
          // `getComputedStyle` across an iframe boundary is a layout read on the
          // chapter's document, and it used to run on every turn inside the same
          // chapter for a value that cannot change there. One lookup per chapter.
          let family = chapterFonts.current.get(location.href);
          if (family === undefined) {
            const body = host.querySelector('iframe')?.contentDocument?.body;
            family = body
              ? (body.ownerDocument.defaultView?.getComputedStyle(body).fontFamily ?? null)
              : null;
            chapterFonts.current.set(location.href, family);
          }
          const resolvedFamily = family ?? null;
          // Nothing below is needed to paint the page the reader is turning to, so
          // it lands after the turn instead of inside its first frame (#86).
          startTransition(() => {
            setChapterFontFamily(resolvedFamily);
            if (location.tocEntryId !== undefined || location.tocEntryLabel !== undefined) {
              setActiveTocEntry({
                id: location.tocEntryId ?? null,
                label: location.tocEntryLabel ?? null,
              });
            } else {
              setActiveTocEntry(null);
            }
            if (
              location.tocChapterIndex !== undefined &&
              location.tocTotalChapters !== undefined &&
              location.tocTotalChapters > 0
            ) {
              setLogicalChapterPosition({
                index: location.tocChapterIndex,
                total: location.tocTotalChapters,
                ...(location.tocChapterEnd === undefined
                  ? {}
                  : { endFraction: location.tocChapterEnd }),
              });
            } else {
              setLogicalChapterPosition(null);
            }
            if (location.page !== undefined && location.totalPages !== undefined) {
              setPageInfo({ page: location.page, totalPages: location.totalPages });
            }
            if (
              location.chapterIndex !== undefined &&
              location.totalChapters !== undefined &&
              location.totalChapters > 0
            ) {
              const percent =
                location.bookProgress ??
                Math.round(((location.chapterIndex + 1) / location.totalChapters) * 100);
              setChapterPosition({
                chapter: location.chapterIndex + 1,
                totalChapters: location.totalChapters,
                percent,
                fraction: location.fraction ?? location.chapterIndex / location.totalChapters,
                ...(location.chapterStart === undefined
                  ? {}
                  : { chapterStart: location.chapterStart }),
                ...(location.chapterEnd === undefined ? {} : { chapterEnd: location.chapterEnd }),
              });
            }
          });
          // Layout during opening reports positions the reader never chose.
          if (!restored.current) return;
          pendingLocation.current = location;
          window.clearTimeout(cursorTimer.current);
          cursorTimer.current = window.setTimeout(flushCursor, CURSOR_DEBOUNCE_MS);
        });
        const target = initialJump ? undefined : initialCursor?.cfiRange;
        // An unusable saved position must not stop the book from opening.
        // Restoring a saved position never reveals a hidden bilingual translation (#280).
        await engine
          .display(target, { revealHiddenTranslation: false })
          .catch(() => engine.display(undefined, { revealHiddenTranslation: false }));
        if (cancelled) return;
        restored.current = true;
        setHandle(engine);
      } catch (cause) {
        if (!cancelled) setError(describeEpubOpenError(cause));
      }
    })();

    return () => {
      cancelled = true;
      navigationSessionRef.current += 1;
      navigationsInFlight.current = 0;
      bookmarkToggleQueued.current = false;
      scrubDoneRef.current?.();
      scrubDoneRef.current = null;
      window.clearTimeout(cursorTimer.current);
      flushCursor();
      restored.current = false;
      flushCursorRef.current = () => undefined;
      setHiddenTranslationReveal(null);
      opened?.destroy();
    };
    // Only the file matters: `document` changes each time the cursor is reported.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content, documentId]);

  // ---- Measuring the book's text, behind the first page ----------------------

  // Starts once the first page is showing and measures one chapter per idle
  // moment, so it never holds up opening or a page turn. Closing the book aborts
  // it before the next chapter loads. A fixed-layout book is a page per file, so
  // equal shares are already right for it.
  useEffect(() => {
    const count = handle?.chapterCount ?? 0;
    const measure = handle?.measureChapter;
    if (!handle || !measure || handle.isFixedLayout || count === 0) return;
    const fileHash = document.fileHash;
    const accept = (weights: TextWeights) => {
      textWeightsRef.current = weights;
      setMeasured({ book: handle, weights });
      // The saved position gains the percentage the Recent list shows.
      const here = currentLocationRef.current;
      if (restored.current && here) {
        pendingLocation.current = here;
        flushCursorRef.current();
      }
    };
    // Measured on an earlier open: no pass, and no jump from the by-file
    // percentage to the by-text one.
    const cached = readCachedWeights(fileHash, count, Date.now(), bilingualSwapped);
    if (cached) {
      if (cached.bilingual?.isBilingual) {
        handle.restoreBilingualSummary?.(cached.bilingual);
      }
      accept(cached);
      return () => {
        textWeightsRef.current = null;
      };
    }
    const controller = new AbortController();
    const wasBilingualBefore = Boolean(handle.isBilingual);
    void (async () => {
      let weights = await measureBook(
        count,
        (index) => measure.call(handle, index),
        controller.signal,
      );
      if (controller.signal.aborted) return;
      // If a later chapter discovered the book is bilingual, re-measure once so
      // earlier chapters also carry accurate primary-only counts (#277, #284).
      if (!wasBilingualBefore && handle.isBilingual) {
        weights = await measureBook(
          count,
          (index) => measure.call(handle, index),
          controller.signal,
        );
        if (controller.signal.aborted) return;
      }
      const bilingual = handle.getBilingualSummary?.();
      const finalWeights = bilingual ? buildTextWeights(weights.sections, bilingual) : weights;
      writeCachedWeights(fileHash, finalWeights, Date.now(), bilingualSwapped);
      accept(finalWeights);
    })().catch(() => undefined);
    return () => {
      controller.abort();
      textWeightsRef.current = null;
    };
  }, [handle, document.fileHash, bilingualSwapped]);

  useEffect(() => {
    if (!handle) return;
    handle.onTocIndexChange?.(() => setTocIndexVersion((version) => version + 1));
    const controller = new AbortController();
    void handle.indexFragmentToc?.(controller.signal).catch(() => undefined);
    return () => {
      controller.abort();
      handle.onTocIndexChange?.(() => undefined);
    };
  }, [handle]);

  // ---- Highlights ----------------------------------------------------------

  const painted = useRef(new Map<string, PaintedMark>());
  const searchPulseCleanupRef = useRef<(() => void) | null>(null);
  /**
   * `describeHere` is built below, where the chapter title is known, but a search
   * jump needs it to name where the trip started; it is read through a ref.
   */
  const describeHereRef = useRef<() => string>(() => 'previous location');

  /** A search starts at the first match at or after the reading position. */
  const findSearchStart = useCallback(
    (matches: readonly EpubSearchMatch[]): number => {
      const here = currentLocationRef.current;
      // Nothing has been read yet: start at the first match.
      if (!handle || !here) return 0;
      return matches.findIndex((match) => handle.compareCfi(match.cfiRange, here.cfi) >= 0);
    },
    [handle],
  );

  /** Whether the visible page already holds the match, so no move is needed. */
  const isSearchMatchOnScreen = useCallback(
    (match: EpubSearchMatch): boolean => {
      const here = currentLocationRef.current;
      if (!handle || !here || !here.endCfi) return false;
      return (
        handle.compareCfi(match.cfiRange, here.cfi) >= 0 &&
        handle.compareCfi(match.cfiRange, here.endCfi) <= 0
      );
    },
    [handle],
  );

  const navigateToSearchMatch = useCallback(
    (match: EpubSearchMatch, _index: number, trip: number) => {
      if (!handle) return;
      searchPulseCleanupRef.current?.();
      searchPulseCleanupRef.current = null;

      let cancelled = false;
      let endPulse: number | undefined;
      let pollForMarks: number | undefined;
      searchPulseCleanupRef.current = () => {
        cancelled = true;
        window.clearTimeout(endPulse);
        window.clearTimeout(pollForMarks);
        handle.setPulse(SEARCH_HIGHLIGHT_ID, false);
      };

      // The highlight sync effect owns every mark, including the active search
      // one; painting here as well would race a search-tint cleanup for the same
      // CFI and let epub.js remove both marks at once.

      const startPulse = () => {
        const waitedSince = performance.now();
        const pulse = () => {
          if (cancelled) return;
          const hasMarks = handle.setPulse(SEARCH_HIGHLIGHT_ID, true);
          if (!hasMarks && performance.now() - waitedSince < MARK_WAIT_MS) {
            pollForMarks = window.setTimeout(pulse, MARK_POLL_MS);
            return;
          }
          endPulse = window.setTimeout(() => {
            handle.setPulse(SEARCH_HIGHLIGHT_ID, false);
          }, PULSE_MS);
        };
        pulse();
      };

      // The match is already in view: show it without moving the page.
      if (isSearchMatchOnScreen(match)) {
        startPulse();
        return;
      }

      const previous = currentLocationRef.current?.cfi ?? currentLocationRef.current?.href ?? null;
      const origin = describeHereRef.current();
      cancelTurnAnimation();
      void trackNavigation(handle.display(match.cfiRange))
        .then(() => {
          if (cancelled) return;
          // One history entry per search, not one per match.
          if (previous && previous !== match.cfiRange && searchTrip(trip, previous)) {
            offerBackChip(`Back to ${origin}`);
          }
          startPulse();
        })
        .catch(() => undefined);
    },
    [
      cancelTurnAnimation,
      handle,
      isSearchMatchOnScreen,
      offerBackChip,
      searchTrip,
      trackNavigation,
    ],
  );

  useEffect(
    () => () => {
      searchPulseCleanupRef.current?.();
    },
    [],
  );

  const navigateAfterShowTranslationRef = useRef(false);
  const consumeAutoNavigateOnRevision = useCallback(() => {
    if (!navigateAfterShowTranslationRef.current) return false;
    navigateAfterShowTranslationRef.current = false;
    return true;
  }, []);

  const handleShowHiddenSearchMatches = useCallback(() => {
    navigateAfterShowTranslationRef.current = true;
    updateEnabledSecondaryLanguages(null);
    updatePreferences({ epubBilingualView: 'both' });
  }, [updateEnabledSecondaryLanguages, updatePreferences]);

  const runEpubSearch = useCallback(
    async (
      query: string,
      options: SearchOptions,
      signal: AbortSignal,
      onProgress: (matchesSoFar: readonly EpubSearchMatch[]) => void,
    ): Promise<DocumentSearchOutcome<EpubSearchMatch>> => {
      if (!handle?.searchChapter) return [];
      const count = handle.chapterCount ?? 0;
      const matches: EpubSearchMatch[] = [];
      let hiddenMatchCount = 0;
      for (let chapterIndex = 0; chapterIndex < count; chapterIndex += 1) {
        if (signal.aborted) return [];
        const chapterMatches = await handle.searchChapter(chapterIndex, query, {
          ...options,
          onHiddenMatchCount: (hidden) => {
            hiddenMatchCount += hidden;
          },
        });
        if (signal.aborted) return [];
        if (chapterMatches.length > 0) {
          matches.push(...chapterMatches);
          onProgress([...matches]);
        }
      }
      return hiddenMatchCount > 0 ? { matches, hiddenMatchCount } : matches;
    },
    [handle],
  );

  const search = useDocumentSearch<EpubSearchMatch>({
    isActive,
    runSearch: runEpubSearch,
    onNavigateToMatch: navigateToSearchMatch,
    findSearchStart,
    consumeAutoNavigateOnRevision,
    searchRevision: handle
      ? isBilingual
        ? `${bilingualView}:${bilingualSwapped}:${effectiveSecondaryLanguages.join(',')}`
        : true
      : false,
  });

  const activeSearchMatch = search.activeMatch;

  // ---- Anchor verification after content-changing relinks (#181) -----------

  const [passageChangedNotice, setPassageChangedNotice] = useState<{
    message: string;
    targetTab: 'notes' | 'bookmarks';
  } | null>(null);
  const [reviewNoticeDismissedHash, setReviewNoticeDismissedHash] = useState<string | null>(null);
  const crossHashAnnotations = useMemo(
    () =>
      (annotations ?? []).filter((annotation) =>
        needsHashVerification(annotation.sourceFileHash, sourceFileHash),
      ),
    [annotations, sourceFileHash],
  );
  const crossHashBookmarks = useMemo(
    () =>
      (bookmarks ?? []).filter((bookmark) =>
        needsHashVerification(bookmark.sourceFileHash, sourceFileHash),
      ),
    [bookmarks, sourceFileHash],
  );
  const verificationKey = useMemo(
    () =>
      `${sourceFileHash}|${crossHashAnnotations.map(annotationVerifySignature).join(',')}|${crossHashBookmarks.map(bookmarkVerifySignature).join(',')}`,
    [sourceFileHash, crossHashAnnotations, crossHashBookmarks],
  );
  const crossHashItemsRef = useRef({
    annotations: crossHashAnnotations,
    bookmarks: crossHashBookmarks,
  });
  useEffect(() => {
    crossHashItemsRef.current = {
      annotations: crossHashAnnotations,
      bookmarks: crossHashBookmarks,
    };
  });
  const verifiedCacheRef = useRef<{
    handle: EpubHandle | null;
    statuses: Map<string, AnchorVerificationStatus>;
    suggestions: Map<string, ReanchorSuggestion | null>;
  }>({
    handle: null,
    statuses: new Map(),
    suggestions: new Map(),
  });
  const hasReportedVerificationRef = useRef(false);
  const [epubVerificationState, setEpubVerificationState] = useState<{
    key: string;
    statuses: ReadonlyMap<string, AnchorVerificationStatus>;
    suggestions: ReadonlyMap<string, ReanchorSuggestion | null>;
  }>({
    key: '',
    statuses: new Map(),
    suggestions: new Map(),
  });

  useEffect(() => {
    if (!handle) return;
    const { annotations: itemsToVerify, bookmarks: bookmarksToVerify } = crossHashItemsRef.current;
    if (itemsToVerify.length === 0 && bookmarksToVerify.length === 0) {
      if (hasReportedVerificationRef.current) {
        hasReportedVerificationRef.current = false;
        setEpubVerificationState({
          key: verificationKey,
          statuses: new Map(),
          suggestions: new Map(),
        });
        onAnchorVerificationChange?.({
          documentId,
          fileHash: sourceFileHash,
          mismatchedAnnotationIds: [],
          matchedAnnotationIds: [],
          mismatchedBookmarkIds: [],
          matchedBookmarkIds: [],
        });
      }
      return;
    }

    const cache = verifiedCacheRef.current;
    if (cache.handle !== handle) {
      cache.handle = handle;
      cache.statuses.clear();
      cache.suggestions.clear();
    }

    let cancelled = false;
    void (async () => {
      const statuses = new Map<string, AnchorVerificationStatus>();
      const cachedSuggestions = new Map<string, ReanchorSuggestion | null>();
      const mismatchedAnnotationIds: string[] = [];
      const matchedAnnotationIds: string[] = [];

      for (const annotation of itemsToVerify) {
        if (cancelled) return;
        const signature = annotationVerifySignature(annotation);
        let status = cache.statuses.get(signature);
        if (status === undefined) {
          status = await verifyEpubAnnotation(handle, sourceFileHash, annotation);
          if (cancelled) return;
          cache.statuses.set(signature, status);
        }
        statuses.set(signature, status);
        if (status === 'needs_review') {
          mismatchedAnnotationIds.push(annotation.id);
          if (cache.suggestions.has(signature)) {
            cachedSuggestions.set(signature, cache.suggestions.get(signature) ?? null);
          }
        } else if (status === 'matched') {
          matchedAnnotationIds.push(annotation.id);
        }
      }

      const mismatchedBookmarkIds: string[] = [];
      const matchedBookmarkIds: string[] = [];
      for (const bookmark of bookmarksToVerify) {
        const status = verifyEpubBookmark(sourceFileHash, bookmark);
        if (status === 'needs_review') mismatchedBookmarkIds.push(bookmark.id);
        else if (status === 'matched') matchedBookmarkIds.push(bookmark.id);
      }

      if (cancelled) return;
      hasReportedVerificationRef.current = true;
      setEpubVerificationState({
        key: verificationKey,
        statuses: new Map(statuses),
        suggestions: new Map(cachedSuggestions),
      });
      onAnchorVerificationChange?.({
        documentId,
        fileHash: sourceFileHash,
        mismatchedAnnotationIds,
        matchedAnnotationIds,
        mismatchedBookmarkIds,
        matchedBookmarkIds,
      });

      const suggestions = new Map<string, ReanchorSuggestion | null>(cachedSuggestions);
      let computedAny = false;
      for (const annotation of itemsToVerify) {
        if (cancelled) return;
        const signature = annotationVerifySignature(annotation);
        if (statuses.get(signature) !== 'needs_review') continue;
        if (cache.suggestions.has(signature)) continue;
        const epubAnchor = asEpubAnchor(annotation.anchor);
        if (!epubAnchor) {
          cache.suggestions.set(signature, null);
          continue;
        }
        const suggestion = await findEpubReanchorSuggestion(
          handle,
          epubAnchor,
          annotation.excerptText,
          () => cancelled,
        );
        if (cancelled) return;
        cache.suggestions.set(signature, suggestion);
        suggestions.set(signature, suggestion);
        computedAny = true;
      }
      if (!cancelled && computedAny) {
        setEpubVerificationState((current) =>
          current.key === verificationKey
            ? { ...current, suggestions: new Map(suggestions) }
            : current,
        );
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [handle, documentId, sourceFileHash, verificationKey, onAnchorVerificationChange]);

  const epubVerificationSettled =
    (crossHashAnnotations.length === 0 && crossHashBookmarks.length === 0) ||
    epubVerificationState.key === verificationKey;

  const annotationStatusOf = useCallback(
    (annotation: Annotation): AnchorVerificationStatus => {
      if (!needsHashVerification(annotation.sourceFileHash, sourceFileHash)) return 'matched';
      return (
        epubVerificationState.statuses.get(annotationVerifySignature(annotation)) ?? 'checking'
      );
    },
    [epubVerificationState, sourceFileHash],
  );

  const annotationStatusById = useMemo(() => {
    const map = new Map<string, AnchorVerificationStatus>();
    for (const annotation of annotations ?? []) {
      map.set(annotation.id, annotationStatusOf(annotation));
    }
    return map;
  }, [annotations, annotationStatusOf]);

  const mismatchedAnnotationCount = useMemo(
    () =>
      (annotations ?? []).filter((annotation) => annotationStatusOf(annotation) === 'needs_review')
        .length,
    [annotations, annotationStatusOf],
  );

  const mismatchedBookmarkCount = useMemo(
    () =>
      (bookmarks ?? []).filter(
        (bookmark) => verifyEpubBookmark(sourceFileHash, bookmark) === 'needs_review',
      ).length,
    [bookmarks, sourceFileHash],
  );

  const navigateToBookmark = useCallback(
    (bookmark: Bookmark) => {
      if (verifyEpubBookmark(sourceFileHash, bookmark) === 'needs_review') {
        setPassageChangedNotice({ message: BOOKMARK_CHANGED_MESSAGE, targetTab: 'bookmarks' });
        return;
      }
      if (!handle) return;
      const epubAnchor = asEpubAnchor(bookmark.anchor);
      if (!epubAnchor) {
        setMissedJump(true);
        return;
      }
      const previous = currentLocationRef.current?.cfi ?? currentLocationRef.current?.href ?? null;
      cancelTurnAnimation();
      void trackNavigation(handle.display(epubAnchor.cfiRange))
        .then(() => {
          setMissedJump(false);
          setPassageChangedNotice(null);
          if (previous && previous !== epubAnchor.cfiRange) {
            pushHistory(previous);
          }
        })
        .catch(() => {
          setStaleBookmarkIds((prev) => new Set(prev).add(bookmark.id));
          setMissedJump(true);
        });
    },
    [sourceFileHash, cancelTurnAnimation, handle, pushHistory, trackNavigation],
  );

  const bookmarksController = useBookmarksController<'epub'>({
    documentId,
    documentFileHash: sourceFileHash,
    bookmarks,
    onAddBookmark,
    onRemoveBookmark,
    onRestoreBookmark,
    // Only a position the book has reported is bookmarkable: the saved cursor or a
    // guessed first chapter may not be where the reader is, or even in the book.
    getCurrentLocation: () => {
      const loc = currentLocationRef.current;
      if (!loc) return null;
      const { cfi: cfiRange, href: chapterHref } = loc;
      const chapterNum =
        loc.tocChapterIndex !== undefined
          ? loc.tocChapterIndex + 1
          : loc.chapterIndex !== undefined
            ? loc.chapterIndex + 1
            : bookProgress?.chapter;
      const pageNum = loc.page ?? pageInfo?.page;
      const chapterTitle =
        loc.tocEntryLabel !== undefined
          ? (loc.tocEntryLabel ?? (chapterNum !== undefined ? `Ch. ${chapterNum}` : chapterHref))
          : (findOutlineLabel(handle?.toc ?? [], chapterHref) ??
            (chapterNum !== undefined ? `Ch. ${chapterNum}` : chapterHref));
      const label =
        readingMode !== 'scroll' && pageNum !== undefined
          ? `${chapterTitle} · Page ${pageNum}`
          : chapterTitle;
      return {
        anchor: { format: 'epub', cfiRange, chapterHref },
        label,
      };
    },
    isActiveBookmark: (bookmark) => {
      const epubAnchor = asEpubAnchor(bookmark.anchor);
      if (!epubAnchor) return false;
      const activeCfi = currentLocationRef.current?.cfi ?? currentCfi;
      return activeCfi !== undefined && activeCfi !== null && epubAnchor.cfiRange === activeCfi;
    },
    isStaleBookmark: (bookmark) =>
      verifyEpubBookmark(sourceFileHash, bookmark) !== 'needs_review' &&
      staleBookmarkIds.has(bookmark.id),
    isNeedsReviewBookmark: (bookmark) =>
      verifyEpubBookmark(sourceFileHash, bookmark) === 'needs_review',
    onSelectBookmark: navigateToBookmark,
  });

  // A toggle during a jump applies where the jump lands, once that render has the
  // new location; a second toggle before then (including after the navigation
  // promise settles but before the flush effect runs) cancels the first (#100, #121).
  const { toggleCurrentBookmark } = bookmarksController;
  const toggleBookmark = useCallback(() => {
    if (navigationsInFlight.current > 0 || bookmarkToggleQueued.current) {
      bookmarkToggleQueued.current = !bookmarkToggleQueued.current;
      return;
    }
    toggleCurrentBookmark();
  }, [toggleCurrentBookmark]);
  useEffect(() => {
    if (!bookmarkToggleQueued.current || navigationsInFlight.current > 0) return;
    bookmarkToggleQueued.current = false;
    toggleCurrentBookmark();
  }, [navigationsSettled, toggleCurrentBookmark]);

  const navigateToAnnotation = useCallback(
    (annotation: Annotation) => {
      const status = annotationStatusOf(annotation);
      if (status === 'checking') return;
      if (status === 'needs_review') {
        setPassageChangedNotice({ message: PASSAGE_CHANGED_MESSAGE, targetTab: 'notes' });
        return;
      }
      if (!handle) return;
      const epubAnchor = asEpubAnchor(annotation.anchor);
      if (!epubAnchor) {
        setMissedJump(true);
        return;
      }
      const previous = currentLocationRef.current?.cfi ?? currentLocationRef.current?.href ?? null;
      cancelTurnAnimation();
      void trackNavigation(handle.display(epubAnchor.cfiRange))
        .then(() => {
          setMissedJump(false);
          setPassageChangedNotice(null);
          if (previous && previous !== epubAnchor.cfiRange) {
            pushHistory(previous);
          }
          handle.setPulse(annotation.id, true);
          window.setTimeout(() => {
            handle.setPulse(annotation.id, false);
          }, PULSE_MS);
        })
        .catch(() => {
          setStaleAnnotationIds((prev) => new Set(prev).add(annotation.id));
          setMissedJump(true);
        });
    },
    [annotationStatusOf, cancelTurnAnimation, handle, pushHistory, trackNavigation],
  );

  const clearSelectionAfterAnnotate = useCallback(() => {
    handle?.clearSelection();
    setActiveSelection(null);
    onSelectionChange(null);
  }, [handle, onSelectionChange]);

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
    isStaleAnnotation: (annotation) =>
      annotationStatusOf(annotation) !== 'needs_review' && staleAnnotationIds.has(annotation.id),
    isNeedsReviewAnnotation: (annotation) => annotationStatusOf(annotation) === 'needs_review',
    getReanchorSuggestion: (annotation) =>
      epubVerificationState.suggestions.get(annotationVerifySignature(annotation)) ?? null,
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
    onSelectAnnotation: navigateToAnnotation,
  });

  const effectiveHighlights = useMemo(() => {
    const raw =
      annotations !== undefined
        ? highlights
        : [...highlights, ...localHighlights(annotationsController.annotations)];
    // Never paint a highlight that is still being verified or no longer matches (#181).
    return raw.filter(
      (highlight) => (annotationStatusById.get(highlight.annotationId) ?? 'matched') === 'matched',
    );
  }, [annotations, annotationsController.annotations, highlights, annotationStatusById]);

  const getSelectionRect = useCallback(() => handle?.selectionRect() ?? null, [handle]);
  const popover = useSelectionPopover({
    isActive,
    selection: activeSelection,
    annotations: annotationsController,
    surfaceRef: areaRef,
    getSelectionRect,
  });
  const { openForAnnotation, reportPointer } = popover;
  /** A footnote or external link card shown beside its reference (#49, #236). */
  // Turning the page leaves the reference behind, and a new mode, spread or typeface
  // moves it, so its card goes too. A background tab must not keep its card (or its Esc).
  type EpubLinkCard =
    | (LinkPeekTarget & { kind: 'internal'; href: string })
    | (LinkPeekTarget & { kind: 'external'; url: string; restoreFocus?: () => boolean });
  const preferencesKey = JSON.stringify(effectivePreferences);
  const {
    peek: linkPeek,
    begin: beginLinkPeek,
    dismiss: dismissLinkPeek,
  } = useLinkPeek<EpubLinkCard>(
    `${isActive}|${currentCfi}|${readingMode}|${layout.columns}|${preferencesKey}`,
    {
      // Bookmarking during a pending link lookup defers until the link settles
      // rather than cancelling the automatic jump (#100).
      shouldIgnorePointerDown: (event) => {
        const element =
          event.target instanceof Element
            ? event.target
            : event.target instanceof Node
              ? event.target.parentElement
              : null;
        return Boolean(element?.closest('[data-command="bookmarks.toggle"]'));
      },
    },
  );
  const dismissTranslationPeek = useCallback(() => {
    setOpenTranslationPeek(null);
  }, []);
  const openBilingualPeek = useCallback(
    (source: TranslationPeekSource) => {
      const text = source.getText().trim();
      if (!text) return;
      dismissLinkPeek();
      setHoveredBilingualParagraph(null);
      setOpenTranslationPeek({
        groupId: source.groupId,
        rect: source.rect,
        kind: source.kind,
        text,
        revealInPage: source.revealInPage,
      });
    },
    [dismissLinkPeek],
  );
  const peekContext = `${isActive}|${currentCfi ?? ''}|${readingMode}|${layout.columns}|${layout.pageWidth}|${preferencesKey}|${bilingualSwapped}|${effectiveSecondaryLanguages.join(',')}|${chromeHidden}`;
  const [seenPeekContext, setSeenPeekContext] = useState(peekContext);
  if (seenPeekContext !== peekContext) {
    setSeenPeekContext(peekContext);
    setOpenTranslationPeek(null);
    setHoveredBilingualParagraph(null);
    if (!isActive || chromeHidden) setBilingualMenuOpen(false);
  }

  useEffect(() => {
    if (!handle) return;
    handle.onMarkClick((annotationId, rect) => {
      if (!latest.current.isActive) return;
      openForAnnotation(annotationId, rect);
    });
    handle.onPointer((down) => {
      // A press in the chapter never reaches the window, where a card listens.
      if (down) {
        if (reportPointer(true)) return true;
        dismissLinkPeek();
        dismissTranslationPeek();
        return false;
      }
      pendingFrameDownRef.current = null;
      return reportPointer(false);
    });
    handle.onCodeBlockHover?.((block) => {
      if (!latest.current.isActive) return;
      setHoveredCodeBlock(block);
    });
    handle.onBilingualParagraphHover?.((target) => {
      if (!latest.current.isActive) return;
      setHoveredBilingualParagraph(target);
    });
    return () => {
      handle.onCodeBlockHover?.(() => undefined);
      handle.onBilingualParagraphHover?.(() => undefined);
    };
  }, [handle, openForAnnotation, reportPointer, dismissLinkPeek, dismissTranslationPeek]);

  useEffect(() => {
    if (!handle) return;
    const wanted = new Map<string, PaintedMark>();
    // epub.js keys marks by `(cfiRange, style)`, not by our annotation id, and
    // overwrites an existing mark at the same range without detaching it. Keep
    // one owner per mark so a search tint can never orphan a user highlight.
    const ownerByMark = new Map<string, string>();
    const markKey = (mark: { cfiRange: string; style: AnnotationStyle }) =>
      `${mark.style}\u0000${mark.cfiRange}`;
    const setWanted = (annotationId: string, mark: PaintedMark) => {
      const key = markKey(mark);
      const previousOwner = ownerByMark.get(key);
      if (previousOwner !== undefined && previousOwner !== annotationId) {
        wanted.delete(previousOwner);
      }
      wanted.set(annotationId, mark);
      ownerByMark.set(key, annotationId);
    };

    for (const {
      annotationId,
      anchor,
      color,
      style = 'highlight',
      hasNote = false,
    } of effectiveHighlights) {
      const epubAnchor = asEpubAnchor(anchor);
      if (epubAnchor) {
        setWanted(annotationId, { cfiRange: epubAnchor.cfiRange, color, style, hasNote });
      }
    }
    // A jump can target an annotation from another notebook, with no highlight here.
    const jumpAnnotation = jumpRequest
      ? (annotations ?? []).find((candidate) => candidate.id === jumpRequest.annotationId)
      : undefined;
    const jumpBookmark =
      jumpRequest && !jumpAnnotation
        ? (bookmarks ?? []).find((candidate) => candidate.id === jumpRequest.annotationId)
        : undefined;
    const jumpAnchor = asEpubAnchor(
      jumpAnnotation?.anchor ?? jumpBookmark?.anchor ?? jumpRequest?.anchor,
    );
    const jumpStatus = jumpRequest
      ? jumpAnnotation
        ? annotationStatusOf(jumpAnnotation)
        : jumpBookmark
          ? verifyEpubBookmark(sourceFileHash, jumpBookmark)
          : 'matched'
      : 'matched';
    if (
      jumpRequest &&
      jumpAnchor &&
      jumpStatus === 'matched' &&
      !wanted.has(jumpRequest.annotationId)
    ) {
      setWanted(jumpRequest.annotationId, {
        cfiRange: jumpAnchor.cfiRange,
        color: FALLBACK_HIGHLIGHT,
        style: 'highlight',
        hasNote: false,
      });
    }
    for (const [index, match] of search.results.entries()) {
      if (index === search.activeIndex) continue;
      if (currentHref && !sameChapter(match.chapterHref, currentHref)) continue;
      setWanted(searchMatchId(index), {
        cfiRange: match.cfiRange,
        color: SEARCH_MATCH_COLOR,
        style: 'highlight',
        hasNote: false,
      });
    }
    if (activeSearchMatch) {
      setWanted(SEARCH_HIGHLIGHT_ID, {
        cfiRange: activeSearchMatch.cfiRange,
        color: SEARCH_HIGHLIGHT_COLOR,
        style: 'highlight',
        hasNote: false,
      });
    }

    for (const [annotationId, existing] of painted.current) {
      const next = wanted.get(annotationId);
      if (
        !next ||
        next.cfiRange !== existing.cfiRange ||
        next.color !== existing.color ||
        next.style !== existing.style ||
        next.hasNote !== existing.hasNote
      ) {
        handle.removeHighlight(existing.cfiRange, existing.style);
        painted.current.delete(annotationId);
      }
    }
    for (const [annotationId, mark] of wanted) {
      if (!painted.current.has(annotationId)) {
        handle.highlight(annotationId, mark.cfiRange, mark.color, mark.style, {
          hasNote: mark.hasNote,
        });
        painted.current.set(annotationId, mark);
      }
    }
  }, [
    handle,
    effectiveHighlights,
    annotations,
    bookmarks,
    jumpRequest,
    annotationStatusOf,
    sourceFileHash,
    search.results,
    search.activeIndex,
    activeSearchMatch,
    currentHref,
  ]);

  // ---- Jumping -------------------------------------------------------------

  useEffect(() => {
    if (!handle || !jumpRequest) return;
    const { nonce, annotationId } = jumpRequest;
    const jumpAnnotation = (annotations ?? []).find((candidate) => candidate.id === annotationId);
    const jumpBookmark = !jumpAnnotation
      ? (bookmarks ?? []).find((candidate) => candidate.id === annotationId)
      : undefined;
    const jumpStatus = jumpAnnotation
      ? annotationStatusOf(jumpAnnotation)
      : jumpBookmark
        ? verifyEpubBookmark(sourceFileHash, jumpBookmark)
        : 'matched';
    if (jumpStatus === 'checking') return;
    if (jumpStatus === 'needs_review') {
      const isBookmark = jumpBookmark !== undefined;
      const timer = window.setTimeout(() => {
        setPassageChangedNotice({
          message: isBookmark ? BOOKMARK_CHANGED_MESSAGE : PASSAGE_CHANGED_MESSAGE,
          targetTab: isBookmark ? 'bookmarks' : 'notes',
        });
        onJumpHandled(nonce);
      }, 0);
      return () => window.clearTimeout(timer);
    }
    cancelTurnAnimation();
    const anchor = asEpubAnchor(
      jumpAnnotation?.anchor ?? jumpBookmark?.anchor ?? jumpRequest.anchor,
    );
    let cancelled = false;
    let endPulse: number | undefined;
    let pollForMarks: number | undefined;

    const finish = (found: boolean) => {
      if (cancelled) return;
      setMissedJump(!found);
      onJumpHandled(nonce);
    };

    void (async () => {
      const previous = currentLocationRef.current?.cfi ?? currentLocationRef.current?.href ?? null;
      try {
        if (!anchor) throw new Error('not an EPUB anchor');
        await trackNavigation(handle.display(anchor.cfiRange));
      } catch {
        finish(false);
        return;
      }
      if (cancelled) return;
      if (previous && previous !== anchor.cfiRange) {
        pushHistory(previous);
      }
      const waitedSince = performance.now();
      const startPulse = () => {
        if (cancelled) return;
        const hasMarks = handle.setPulse(annotationId, true);
        if (!hasMarks && performance.now() - waitedSince < MARK_WAIT_MS) {
          pollForMarks = window.setTimeout(startPulse, MARK_POLL_MS);
          return;
        }
        endPulse = window.setTimeout(() => {
          handle.setPulse(annotationId, false);
          finish(true);
        }, PULSE_MS);
      };
      startPulse();
    })();

    return () => {
      cancelled = true;
      window.clearTimeout(endPulse);
      window.clearTimeout(pollForMarks);
      handle.setPulse(annotationId, false);
    };
  }, [
    annotations,
    annotationStatusOf,
    bookmarks,
    cancelTurnAnimation,
    handle,
    jumpRequest,
    onJumpHandled,
    pushHistory,
    sourceFileHash,
    trackNavigation,
  ]);

  // ---- Reading mode, keyboard navigation, and pane changes -----------------

  useEffect(() => {
    if (!handle) return;
    cancelTurnAnimation();
    void trackNavigation(handle.setReadingMode(readingMode)).catch(() => undefined);
  }, [cancelTurnAnimation, handle, readingMode, trackNavigation]);

  useEffect(() => {
    if (!handle) return;
    // A typography change rewrites every chapter's body font.
    chapterFonts.current.clear();
    const pending = handle.setPreferences(enginePreferences);
    if (pending) void trackNavigation(pending).catch(() => undefined);
  }, [handle, enginePreferences, trackNavigation]);

  useEffect(() => {
    if (!handle?.setBilingualSwapped) return;
    const pending = handle.setBilingualSwapped(bilingualSwapped);
    if (pending) void trackNavigation(pending).catch(() => undefined);
  }, [handle, bilingualSwapped, trackNavigation]);

  useEffect(() => {
    if (!handle?.setBilingualActiveLanguages) return;
    const pending = handle.setBilingualActiveLanguages(
      bilingualSecondaryLanguages.length > 1 ? enabledSecondaryLanguages : null,
    );
    if (pending) void trackNavigation(pending).catch(() => undefined);
  }, [handle, bilingualSecondaryLanguages.length, enabledSecondaryLanguages, trackNavigation]);

  useEffect(() => {
    if (!handle) return;
    const pending = handle.setColumns(layout.columns);
    if (pending) void trackNavigation(pending).catch(() => undefined);
  }, [handle, layout.columns, trackNavigation]);

  useLayoutEffect(() => {
    if (!handle || !isActive) return;
    // Keys typed inside a chapter's iframe never reach the window, so the frame
    // forwards them: Esc takes the app's dismissal order, and every shortcut
    // reaches the registry.
    const onFrameKeyDown = (event: KeyboardEvent) => {
      // 1–5 pick a color while the selection popover is open, even from in here.
      if (dispatchColorShortcut(event)) {
        event.preventDefault();
        return;
      }
      if (dispatchEscape(event)) return;
      dispatchCommandKeydown(event);
    };
    handle.onKeyDown(onFrameKeyDown);
    return () => {
      handle.onKeyDown(() => undefined);
    };
  }, [handle, isActive]);

  useEffect(() => {
    // The store drops the selection on a tab switch; keep the frame in step.
    if (handle && !isActive) handle.clearSelection();
  }, [handle, isActive]);

  useLayoutEffect(() => {
    if (!handle) return;
    // A right click in a chapter is a right click in another document, so the
    // window's context-menu guard never sees it (#84).
    handle.onContextMenu(suppressFrameContextMenu);
    return () => {
      handle.onContextMenu(() => undefined);
    };
  }, [handle]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !handle) return;
    let timer: number | undefined;
    let size = { width: host.clientWidth, height: host.clientHeight };
    const observer = new ResizeObserver(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const next = { width: host.clientWidth, height: host.clientHeight };
        if (next.width === size.width && next.height === size.height) return;
        size = next;
        handle.resize(next.width, next.height);
      }, 150);
    });
    observer.observe(host);
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [handle, readingMode]);

  const outlineItems = useMemo(() => toOutlineNodes(handle?.toc ?? []), [handle]);

  const tocIndex = useMemo(() => indexOutline(outlineItems), [outlineItems]);
  const chapterTitles = useMemo(() => chapterTitlesBySpine(handle), [handle]);
  const logicalChapters = useMemo<readonly EpubLogicalChapter[]>(() => {
    void tocIndexVersion;
    return handle?.logicalChapters ?? [];
  }, [handle, tocIndexVersion]);
  const annotationPlacement = (annotation: Annotation): AnnotationPlacement => {
    void tocIndexVersion;
    const anchor = asEpubAnchor(annotation.anchor);
    if (!anchor) return { group: 'Unknown chapter', order: Number.MAX_SAFE_INTEGER };
    const resolvedItem = handle?.resolveTocEntryForCfi?.(anchor.cfiRange, anchor.chapterHref);
    const item =
      resolvedItem !== undefined
        ? resolvedItem
        : findOutlineItem(handle?.toc ?? [], anchor.chapterHref);
    const spineIndex = handle?.spineIndexOf(anchor.chapterHref) ?? -1;
    // Readers know chapters by title; the file name is an implementation detail.
    const title =
      item?.label ??
      (spineIndex >= 0 ? (chapterTitles[spineIndex] ?? `Chapter ${spineIndex + 1}`) : null) ??
      'Unknown chapter';
    const tocOrder = item ? (tocIndex.get(item.id)?.order ?? 0) : 0;
    const tocStride = tocIndex.size + 1;
    return {
      group: title,
      label: title,
      // Book order by spine position + TOC order within shared-XHTML files, then
      // the TOC for chapters outside the spine; CFI order within a chapter comes
      // from `compareAnnotationCfis`.
      order:
        spineIndex >= 0
          ? spineIndex * tocStride + tocOrder
          : item
            ? (handle?.chapterCount ?? 0) * tocStride + tocOrder
            : Number.MAX_SAFE_INTEGER,
    };
  };
  const compareAnnotationCfis = (a: Annotation, b: Annotation): number => {
    const one = asEpubAnchor(a.anchor);
    const two = asEpubAnchor(b.anchor);
    if (!handle || !one || !two) return 0;
    try {
      return handle.compareCfi(one.cfiRange, two.cfiRange);
    } catch {
      // A malformed CFI from an old import keeps its creation order.
      return 0;
    }
  };

  const ticks = useMemo(
    () => chapterTicks(handle, textWeights, logicalChapters),
    [handle, textWeights, logicalChapters],
  );
  const chapterCount = handle?.chapterCount ?? 0;
  const currentChapterIndex = bookProgress ? bookProgress.chapter - 1 : 0;
  const effectiveChapterCount =
    logicalChapterPosition?.total ??
    (logicalChapters.length > 0 ? logicalChapters.length : chapterCount);
  const currentLogicalIndex =
    logicalChapterPosition?.index ??
    (logicalChapters.length > 0
      ? Math.max(
          0,
          logicalChapters.findIndex((chapter) => chapter.spineIndex === currentChapterIndex),
        )
      : currentChapterIndex);
  const currentLogicalChapter = logicalChapters[currentLogicalIndex] ?? null;
  const chapterTitle =
    activeTocEntry !== null
      ? (activeTocEntry.label ??
        currentLogicalChapter?.label ??
        chapterTitles[currentChapterIndex] ??
        (bookProgress ? `Chapter ${currentLogicalIndex + 1}` : null))
      : ((currentHref ? findOutlineLabel(handle?.toc ?? [], currentHref) : null) ??
        chapterTitles[currentChapterIndex] ??
        (bookProgress ? `Chapter ${bookProgress.chapter}` : null));
  const effectiveTransition = resolvePageTransition(effectivePreferences, { scrolled: !paged });
  const toolbarMargin = paged && chromeHidden;

  useEffect(() => {
    if (effectiveTransition === 'none') cancelTurnAnimation();
  }, [effectiveTransition, cancelTurnAnimation]);

  /** Where the reader is, for "Back to …". */
  const describeHere = useCallback(() => {
    const place = chapterTitle ?? 'previous location';
    return paged && pageInfo ? `${place}, page ${pageInfo.page}` : place;
  }, [chapterTitle, paged, pageInfo]);

  useEffect(() => {
    describeHereRef.current = describeHere;
  }, [describeHere]);

  /** A big jump: remembered in history, with a chip that leads back. */
  const jumpWithBackChip = useCallback(
    (go: () => Promise<void>, target?: string) => {
      cancelTurnAnimation();
      const loc = currentLocationRef.current;
      const previous = loc?.cfi ?? loc?.href ?? null;
      const alreadyAtTarget =
        target !== undefined &&
        (target === previous ||
          (!target.includes('#') &&
            loc?.href !== undefined &&
            sameChapter(target, loc.href) &&
            (loc.page ?? 1) === 1));
      const origin = describeHere();
      void trackNavigation(go())
        .then(() => {
          if (previous && !alreadyAtTarget) {
            pushHistory(previous);
            offerBackChip(`Back to ${origin}`);
          }
        })
        .catch(() => undefined);
    },
    [cancelTurnAnimation, describeHere, offerBackChip, pushHistory, trackNavigation],
  );

  const handleTocSelect = (target: string) => {
    if (!handle) return;
    jumpWithBackChip(() => handle.display(target), target);
  };

  // An internal link comes from the chapter's frame. The engine only forwards the
  // href, so the jump joins the reader's history and offers the way back here.
  // A footnote reference, or a link to a short target, shows the target's text
  // beside the link first; Go to Note then makes the same jump (#49).
  // Validated external links (`http:`, `https:`, `mailto:`) open the address card (#236).
  useEffect(() => {
    if (!handle) return;
    handle.onInternalLink((href, link) => {
      if (!isActive) return;
      const request = beginLinkPeek();
      const jump = () => jumpWithBackChip(() => handle.display(href), href);
      if (!handle.peekLink) {
        request.finish(null);
        jump();
        return;
      }
      void trackNavigation(
        handle
          .peekLink(href, { noteref: link.noteref })
          .catch(() => null)
          .then((text) => {
            if (!request.finish(text ? { kind: 'internal', text, rect: link.rect, href } : null))
              return;
            if (!text) jump();
          }),
      );
    });
    handle.onExternalLink?.((url, link) => {
      if (!isActive) return;
      beginLinkPeek().finish({
        kind: 'external',
        text: url,
        url,
        rect: link.rect,
        ...(link.restoreFocus ? { restoreFocus: link.restoreFocus } : {}),
      });
    });
    return () => {
      handle.onInternalLink(() => undefined);
      handle.onExternalLink?.(() => undefined);
    };
  }, [handle, isActive, jumpWithBackChip, beginLinkPeek, trackNavigation]);

  /** A two-page spread hinges at its spine; a single page on its leading edge. */
  const spread = readingMode === 'spread' && layout.columns === 2;

  useEffect(() => {
    if (!handle?.setCurlElements) return;
    handle.setCurlElements({
      curlHost: curlHostRef.current,
      shadow: turnShadowRef.current,
    });
    return () => {
      handle.setCurlElements?.({ curlHost: null, shadow: null });
    };
  }, [handle]);

  const lastScrollStreamAtRef = useRef<number | null>(null);
  const scrollBoundaryTurnInFlightRef = useRef(false);
  const pendingScrollBottomRef = useRef(false);
  const prevScrollChapterRef = useRef<number>(currentChapterIndex);

  useLayoutEffect(() => {
    const chapterChanged = prevScrollChapterRef.current !== currentChapterIndex;
    prevScrollChapterRef.current = currentChapterIndex;
    if (!paged && chapterChanged && pendingScrollBottomRef.current) {
      pendingScrollBottomRef.current = false;
      const scroller = hostRef.current?.querySelector<HTMLElement>('.epub-container');
      if (scroller && scroller.clientHeight > 0) {
        scroller.scrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      }
    }
  }, [currentChapterIndex, paged]);

  useEffect(() => {
    lastScrollStreamAtRef.current = null;
    scrollBoundaryTurnInFlightRef.current = false;
    pendingScrollBottomRef.current = false;
  }, [paged]);

  const turnPage = (direction: TurnDirection, meta?: { source?: TurnSource }) => {
    if (!handle) return;
    const isScrollWheelTurn = !paged && meta?.source === 'vertical-wheel';
    if (isScrollWheelTurn && scrollBoundaryTurnInFlightRef.current) return;
    backChip.dismiss();
    if (isScrollWheelTurn) {
      scrollBoundaryTurnInFlightRef.current = true;
    }
    if (!paged && direction < 0) {
      pendingScrollBottomRef.current = true;
    } else {
      pendingScrollBottomRef.current = false;
    }
    // `slide` is the page's own motion: the engine mirrors the outgoing page across
    // the page area and carries the incoming one with it, so the whole page turns,
    // not just the reading measure. For `curl`, the engine captures the outgoing
    // spread and sweeps a conical crease over the stationary incoming spread.
    const slides = paged && effectiveTransition === 'slide';
    const engineCurls =
      paged && effectiveTransition === 'curl' && typeof handle.setCurlElements === 'function';
    void trackNavigation(
      handle.turnPage(direction, { animate: slides, transition: effectiveTransition, spread }),
    )
      .then((turned) => {
        if (!turned) {
          pendingScrollBottomRef.current = false;
          return;
        }
        if (isScrollWheelTurn) {
          lastScrollStreamAtRef.current = Date.now();
        }
        if (!slides && !engineCurls && effectiveTransition !== 'none') {
          const visualDirection: TurnDirection = isRtl ? (direction > 0 ? -1 : 1) : direction;
          animatePageTurn(
            hostRef.current,
            visualDirection,
            effectiveTransition,
            turnShadowRef.current,
            {
              spread,
            },
          );
        }
      })
      .catch(() => {
        pendingScrollBottomRef.current = false;
      })
      .finally(() => {
        if (isScrollWheelTurn) {
          scrollBoundaryTurnInFlightRef.current = false;
        }
      });
  };

  // ---- A two-finger swipe scrubs the strip the chapter is laid out on ----

  const scrub = {
    start: () => {
      if (!handle) return;
      handle.beginScrub({ transition: effectiveTransition, spread });
      // `beginScrub` claims navigation ownership synchronously in the engine;
      // hold a tracked navigation until `endScrub` takes over so an in-flight
      // display() superseded by the scrub cannot flush a queued bookmark early (#121).
      if (scrubDoneRef.current === null) {
        void trackNavigation(
          new Promise<void>((resolve) => {
            scrubDoneRef.current = resolve;
          }),
        );
      }
    },
    move: (displacement: number) => handle?.scrubTo(displacement),
    end: (_velocity: number, committed: TurnDirection | null) => {
      if (committed !== null) backChip.dismiss();
      const finishActiveScrub = () => {
        const done = scrubDoneRef.current;
        scrubDoneRef.current = null;
        done?.();
      };
      if (!handle) {
        finishActiveScrub();
        return;
      }
      // `slide` and `curl` settle the strip themselves. Fade and stack do not own
      // it, so the engine lands the page at once and the motion plays here — as a
      // turn of the same mode does, in place or across a seam.
      const motion =
        committed !== null &&
        paged &&
        (effectiveTransition === 'fade' || effectiveTransition === 'stack');
      const settleScrub = trackNavigation(handle.endScrub(committed));
      finishActiveScrub();
      void settleScrub
        .then(() => {
          if (motion) {
            const visualDirection: TurnDirection = isRtl ? (committed > 0 ? -1 : 1) : committed;
            animatePageTurn(
              hostRef.current,
              visualDirection,
              effectiveTransition,
              turnShadowRef.current,
              {
                spread,
              },
            );
          }
        })
        .catch(() => undefined);
    },
  };

  const goToChapter = (index: number) => {
    const href =
      logicalChapters.length > 0 ? logicalChapters[index]?.targetHref : handle?.spineHref(index);
    if (!handle || href === undefined) return;
    cancelTurnAnimation();
    backChip.dismiss();
    lastScrollStreamAtRef.current = Date.now();
    void trackNavigation(handle.display(href, { revealHiddenTranslation: false })).catch(
      () => undefined,
    );
  };

  const goToScrollChapter = (href: string) => {
    if (!handle) return;
    cancelTurnAnimation();
    backChip.dismiss();
    lastScrollStreamAtRef.current = Date.now();
    void trackNavigation(handle.display(href, { revealHiddenTranslation: false }))
      .then(() => {
        hostRef.current?.focus({ preventScroll: true });
      })
      .catch(() => undefined);
  };

  const goToChapterEdge = (edge: 'start' | 'end') => {
    if (!handle || !bookProgress) return;
    cancelTurnAnimation();
    backChip.dismiss();
    if (currentLogicalChapter?.isSplitSpine) {
      if (edge === 'start') {
        const startAction =
          currentLogicalChapter.startFragment !== null
            ? handle.display(currentLogicalChapter.targetHref, { revealHiddenTranslation: false })
            : handle.displayChapterFraction(currentLogicalChapter.spineIndex, 0);
        void trackNavigation(startAction).catch(() => undefined);
        return;
      }
      if (currentLogicalChapter.nextChapterFragment !== null && handle.displayChapterEndBefore) {
        void trackNavigation(
          handle.displayChapterEndBefore(
            currentLogicalChapter.spineIndex,
            currentLogicalChapter.nextChapterFragment,
          ),
        ).catch(() => undefined);
        return;
      }
    }
    void trackNavigation(
      handle.displayChapterFraction(currentChapterIndex, edge === 'start' ? 0 : 1),
    ).catch(() => undefined);
  };

  const scrubber: ScrubberModel | null =
    handle && chapterCount > 0 && bookProgress
      ? {
          value: Math.min(Math.max(bookProgress.fraction, 0), 1),
          valueText: `Chapter ${currentLogicalIndex + 1} of ${effectiveChapterCount}, ${bookProgress.percent}%`,
          rtl: isRtl,
          ticks,
          searchMarks: scrubberSearchMarks(
            search.results.map((match) =>
              bookFraction(
                textWeights,
                chapterCount,
                match.chapterIndex,
                match.chapterFraction ?? 0.5,
              ),
            ),
          ),
          describe: (fraction) => {
            const { index, within } = locateBookFraction(textWeights, chapterCount, fraction);
            const logical = findLogicalChapterForSpineFraction(logicalChapters, index, within);
            const title = logical?.label ?? chapterTitles[index] ?? `Chapter ${index + 1}`;
            return `${title} · ${Math.round(fraction * 100)}%`;
          },
          onCommit: (fraction) => {
            const { index, within } = locateBookFraction(textWeights, chapterCount, fraction);
            jumpWithBackChip(() => handle.displayChapterFraction(index, within));
          },
          onStepPage: turnPage,
          onStepChapter: (direction) => goToChapter(currentLogicalIndex + direction),
        }
      : null;

  // ---- Go To: a percentage of the book, by text once it has been measured ----

  const goTo = useGoToField();
  const goToInput = (text: string): boolean => {
    const target = parseGoToInput(text, 'percent');
    if (!handle || chapterCount === 0 || target?.kind !== 'percent') return false;
    const { index, within } = locateBookFraction(textWeights, chapterCount, target.percent / 100);
    jumpWithBackChip(() => handle.displayChapterFraction(index, within));
    return true;
  };

  const readouts: FooterReadouts = {};
  if (paged && pageInfo) {
    readouts.remaining = pagesLeftText(pageInfo.totalPages - pageInfo.page);
    readouts.position = `Page ${pageInfo.page} of ${pageInfo.totalPages} in chapter`;
  }
  const chapterText = (() => {
    if (
      textWeights &&
      currentLogicalChapter?.isSplitSpine &&
      currentLogicalChapter.endCharOffset !== null
    ) {
      if (isBilingual && currentLogicalChapter.bilingualBreakdown) {
        return countVisibleBilingualText(
          currentLogicalChapter.bilingualBreakdown,
          bilingualVisibility,
        );
      }
      if (
        isBilingual &&
        bilingualView !== 'both' &&
        currentLogicalChapter.primaryStartCharOffset !== undefined &&
        currentLogicalChapter.primaryEndCharOffset !== null &&
        currentLogicalChapter.primaryEndCharOffset !== undefined
      ) {
        const primaryChars = Math.max(
          0,
          currentLogicalChapter.primaryEndCharOffset - currentLogicalChapter.primaryStartCharOffset,
        );
        const primaryCjk = Math.max(
          0,
          (currentLogicalChapter.primaryEndCjkOffset ??
            currentLogicalChapter.primaryStartCjkOffset ??
            0) - (currentLogicalChapter.primaryStartCjkOffset ?? 0),
        );
        if (bilingualView === 'original') {
          return { characters: primaryChars, cjk: primaryCjk };
        }
        const totalChars = Math.max(
          0,
          currentLogicalChapter.endCharOffset - currentLogicalChapter.startCharOffset,
        );
        const totalCjk = Math.max(
          0,
          (currentLogicalChapter.endCjkOffset ?? currentLogicalChapter.startCjkOffset) -
            currentLogicalChapter.startCjkOffset,
        );
        const translationChars = Math.max(0, totalChars - primaryChars);
        if (translationChars > 0) {
          return { characters: translationChars, cjk: Math.max(0, totalCjk - primaryCjk) };
        }
      }
      return {
        characters: Math.max(
          0,
          currentLogicalChapter.endCharOffset - currentLogicalChapter.startCharOffset,
        ),
        cjk: Math.max(
          0,
          (currentLogicalChapter.endCjkOffset ?? currentLogicalChapter.startCjkOffset) -
            currentLogicalChapter.startCjkOffset,
        ),
      };
    }
    const section = textWeights?.sections[currentChapterIndex];
    return section
      ? sectionCountForMinutes(section, isBilingual ? bilingualVisibility : 'both')
      : undefined;
  })();
  const chapterMinutesWithin = currentLogicalChapter?.isSplitSpine
    ? (logicalChapterPosition?.endFraction ??
      (paged && pageInfo && pageInfo.totalPages > 0 ? pageInfo.page / pageInfo.totalPages : 0))
    : (chapterPosition?.chapterEnd ?? chapterPosition?.chapterStart ?? 0);
  if (chapterText && chapterText.characters > 0 && chapterPosition) {
    readouts.minutes = minutesLeftText(minutesLeftInSection(chapterText, chapterMinutesWithin));
  }
  if (bookProgress) readouts.percent = `${bookProgress.percent}% of book`;

  // ---- Page-turn gestures: edge clicks and swipes, also from inside the frame ----

  const clickGesturesEnabled = handle !== null && isActive && paged && expandedCodeBlock === null;
  const gesturesEnabled = handle !== null && isActive && expandedCodeBlock === null;
  const gestures = usePageTurnGestures({
    enabled: gesturesEnabled,
    clickZones: paged,
    rtl: isRtl,
    areaRef,
    pageRef: pageFrameRef,
    // Both `slide` and `curl` act across the full page area, not the narrower
    // reading measure; a scrub must reach the pane's edge, not the measure's.
    // Fall back to the measure before the pane has been laid out.
    scrubWidth: () => {
      const paneWidth = areaRef.current?.getBoundingClientRect().width ?? 0;
      if (
        paged &&
        (effectiveTransition === 'slide' || effectiveTransition === 'curl') &&
        paneWidth > 0
      ) {
        return paneWidth;
      }
      return (
        pageFrameRef.current?.getBoundingClientRect().width ||
        hostRef.current?.getBoundingClientRect().width ||
        0
      );
    },
    onTurn: turnPage,
    canSwipe: () => paged,
    canTurn: (direction) => {
      if (!paged) {
        return (
          !scrollBoundaryTurnInFlightRef.current &&
          chapterCount > 0 &&
          (direction > 0 ? currentChapterIndex < chapterCount - 1 : currentChapterIndex > 0)
        );
      }
      return (
        (handle?.canTurnInPlace(direction) ?? false) ||
        (chapterCount > 0 &&
          (direction > 0 ? currentChapterIndex < chapterCount - 1 : currentChapterIndex > 0))
      );
    },
    hasSelection: () => handle?.hasSelection() ?? false,
    verticalWheel: (direction) => {
      if (paged) return true;
      if (!handle || handle.scrollAxis?.() === 'horizontal') return false;
      if (scrollBoundaryTurnInFlightRef.current) return true;
      const hasTargetChapter =
        chapterCount > 0 &&
        (direction > 0 ? currentChapterIndex < chapterCount - 1 : currentChapterIndex > 0);
      if (!hasTargetChapter) return false;
      const scroller = hostRef.current?.querySelector<HTMLElement>('.epub-container');
      if (!scroller || scroller.clientHeight <= 0) return false;
      const canScrollChapter =
        direction > 0
          ? scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 1
          : scroller.scrollTop > 1;
      const timestamp = Date.now();
      if (canScrollChapter) {
        lastScrollStreamAtRef.current = timestamp;
        return false;
      }
      if (
        lastScrollStreamAtRef.current !== null &&
        timestamp - lastScrollStreamAtRef.current < SCROLL_EDGE_SETTLE_MS
      ) {
        lastScrollStreamAtRef.current = timestamp;
        return false;
      }
      return true;
    },
    wheelSensitivity: effectivePreferences.wheelSensitivity,
    onScrubStart: scrub.start,
    onScrubMove: scrub.move,
    onScrubEnd: scrub.end,
  });
  const { handleSample, handleWheel, zone } = gestures;
  useEffect(() => {
    if (!handle) return;
    handle.onGesture((sample) => {
      if (sample.kind === 'down') {
        pendingAreaDownRef.current = null;
        pendingFrameDownRef.current = { x: sample.x, y: sample.y };
      } else if (sample.kind === 'click') {
        pendingFrameDownRef.current = null;
      }
      handleSample(sample);
    });
    handle.onFramePointerUp?.((sample) => {
      const down = pendingAreaDownRef.current;
      pendingAreaDownRef.current = null;
      if (!down) return;
      handleSample({
        kind: 'click',
        x: sample.x,
        y: sample.y,
        overContent: sample.overContent,
        hasSelection: sample.hasSelection,
      });
    });
    handle.onWheel((sample) => {
      const handled = handleWheel(sample);
      if (!handled && !latest.current.paged && !sample.defaultPrevented && !sample.ctrlKey) {
        cancelTurnAnimation();
      }
      return handled;
    });
    return () => {
      handle.onGesture(() => undefined);
      handle.onFramePointerUp?.(() => undefined);
      handle.onWheel(() => false);
    };
  }, [cancelTurnAnimation, handle, handleSample, handleWheel]);
  useEffect(() => {
    const area = areaRef.current;
    if (!area || !clickGesturesEnabled) {
      pendingAreaDownRef.current = null;
      pendingFrameDownRef.current = null;
      return;
    }
    const doc = area.ownerDocument;
    const view = doc.defaultView;
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || isOverContent(event.target, event.clientX, event.clientY)) return;
      pendingFrameDownRef.current = null;
      pendingAreaDownRef.current = { x: event.clientX, y: event.clientY };
    };
    const onPointerUp = (event: PointerEvent) => {
      if (event.button !== 0) return;
      if (pendingAreaDownRef.current !== null) {
        pendingAreaDownRef.current = null;
        return;
      }
      if (pendingFrameDownRef.current === null) return;
      pendingFrameDownRef.current = null;
      // Do not call `reportPointer(false)` here: `pointerup` bubbles to `ownerDoc`,
      // where `epubEngine` calls `clearFramePointerDown()` -> `onPointer(false)` once.
      handleSample({
        kind: 'click',
        x: event.clientX,
        y: event.clientY,
        overContent: isOverContent(event.target, event.clientX, event.clientY),
        hasSelection: hasSelectionIn(doc),
      });
    };
    const clearPending = () => {
      pendingAreaDownRef.current = null;
      pendingFrameDownRef.current = null;
    };
    area.addEventListener('pointerdown', onPointerDown);
    area.addEventListener('pointerup', onPointerUp);
    area.addEventListener('pointercancel', clearPending);
    view?.addEventListener('pointerup', clearPending);
    view?.addEventListener('pointercancel', clearPending);
    return () => {
      clearPending();
      area.removeEventListener('pointerdown', onPointerDown);
      area.removeEventListener('pointerup', onPointerUp);
      area.removeEventListener('pointercancel', clearPending);
      view?.removeEventListener('pointerup', clearPending);
      view?.removeEventListener('pointercancel', clearPending);
    };
  }, [areaRef, clickGesturesEnabled, handleSample]);
  useEffect(() => {
    handle?.setCursor(zoneCursor(zone, isRtl));
  }, [handle, isRtl, zone]);

  const currentHistoryLocation = (): string =>
    currentLocationRef.current?.cfi ?? currentLocationRef.current?.href ?? currentCfi ?? '';

  const handleReturnBack = () => {
    if (!handle) return;
    backChip.dismiss();
    const target = history.goBack(currentHistoryLocation());
    if (target) {
      cancelTurnAnimation();
      void trackNavigation(handle.display(target, { revealHiddenTranslation: false })).catch(
        () => undefined,
      );
    }
  };

  const handleForward = () => {
    if (!handle) return;
    backChip.dismiss();
    const target = history.goForward(currentHistoryLocation());
    if (target) {
      cancelTurnAnimation();
      void trackNavigation(handle.display(target, { revealHiddenTranslation: false })).catch(
        () => undefined,
      );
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

  // Switching away from this tab or following a jump puts the code dialog and pill away.
  const [seenActiveForCode, setSeenActiveForCode] = useState(isActive);
  if (seenActiveForCode !== isActive) {
    setSeenActiveForCode(isActive);
    if (!isActive) {
      setHoveredCodeBlock(null);
      setExpandedCodeBlock(null);
    }
  }
  const [seenJumpForCode, setSeenJumpForCode] = useState(jumpRequest);
  if (seenJumpForCode !== jumpRequest) {
    setSeenJumpForCode(jumpRequest);
    if (jumpRequest !== null) {
      setHoveredCodeBlock(null);
      setExpandedCodeBlock(null);
    }
  }

  const ready = handle !== null;
  useReaderCommands({
    isActive,
    ready,
    chromeHidden,
    focusPage,
    search,
    navigator,
    bookmarks: { ...bookmarksController, toggleCurrentBookmark: toggleBookmark },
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
      'bookmarks.toggle': {
        run: toggleBookmark,
        enabled: ready && currentCfi !== null,
        title: bookmarksController.isCurrentBookmarked ? 'Remove Bookmark' : 'Add Bookmark',
      },
      'view.layoutSingle': {
        run: () => updatePreferences({ epubReadingMode: 'paged' }),
        enabled: ready,
      },
      'view.layoutTwoPage': {
        run: () => updatePreferences({ epubReadingMode: 'spread' }),
        enabled: ready,
      },
      'view.layoutScroll': {
        run: () => updatePreferences({ epubReadingMode: 'scroll' }),
        enabled: ready,
      },
      'view.toggleTranslation': {
        run: () => {
          const next: EpubBilingualView =
            bilingualView === 'both' ? lastSingleBilingualView : 'both';
          updatePreferences({ epubBilingualView: next });
        },
        enabled: ready && isBilingual,
        title:
          bilingualView === 'both'
            ? lastSingleBilingualView === 'translation'
              ? 'Show Translation Only'
              : 'Show Original Only'
            : 'Show Both Languages',
      },
      'view.bilingualBoth': {
        run: () => updatePreferences({ epubBilingualView: 'both' }),
        enabled: ready && isBilingual,
      },
      'view.bilingualOriginal': {
        run: () => {
          setLastSingleBilingualView('original');
          updatePreferences({ epubBilingualView: 'original' });
        },
        enabled: ready && isBilingual,
      },
      'view.bilingualTranslation': {
        run: () => {
          setLastSingleBilingualView('translation');
          updatePreferences({ epubBilingualView: 'translation' });
        },
        enabled: ready && isBilingual,
      },
      'view.peekTranslation': {
        run: () => {
          const target = handle?.peekBilingualParagraph?.(openTranslationPeek?.groupId ?? null);
          if (target) openBilingualPeek(target);
        },
        enabled: ready && canPeekBilingual,
        title: bilingualView === 'translation' ? 'Show This Original' : 'Show This Translation',
      },
      'view.swapTranslation': {
        run: () => updateBilingualSwapped(!bilingualSwapped),
        enabled: ready && isBilingual,
      },
      'go.previousPage': {
        run: () => turnPage(-1),
        enabled: ready && expandedCodeBlock === null,
        mirrorHorizontalArrows: isRtl,
      },
      'go.nextPage': {
        run: () => turnPage(1),
        enabled: ready && expandedCodeBlock === null,
        mirrorHorizontalArrows: isRtl,
      },
      'go.previousChapter': {
        run: () => goToChapter(currentLogicalIndex - 1),
        enabled: ready && currentLogicalIndex > 0,
      },
      'go.nextChapter': {
        run: () => goToChapter(currentLogicalIndex + 1),
        enabled: ready && currentLogicalIndex < effectiveChapterCount - 1,
      },
      'go.chapterStart': {
        run: () => goToChapterEdge('start'),
        enabled: ready && expandedCodeBlock === null,
      },
      'go.chapterEnd': {
        run: () => goToChapterEdge('end'),
        enabled: ready && expandedCodeBlock === null,
      },
      'go.page': { run: goTo.focus, enabled: ready, title: 'Go to Percentage…' },
      'go.back': { run: handleReturnBack, enabled: ready && history.canGoBack },
      'go.forward': { run: handleForward, enabled: ready && history.canGoForward },
    },
  });

  const displayTitle = documentDisplayName(document);
  if (error) {
    return (
      <EpubOpenErrorView
        documentStem={document.title}
        displayTitle={displayTitle}
        isActive={isActive}
        error={error}
        isRelinking={isRelinking}
        onRelinkFile={onRelinkFile}
        onCloseTab={onCloseTab}
      />
    );
  }

  const showSidebar = navigator.open && !chromeHidden;
  // Derive Scroll-mode Previous/Next labels and target hrefs together from the
  // same logical chapter so shared-XHTML books (where chapters A and B share one
  // spine file before C) land directly on the chapter named on the button (#258).
  const prevScrollChapter = (() => {
    if (paged || currentChapterIndex <= 0) return null;
    const prevSpineIndex = currentChapterIndex - 1;
    const logical = logicalChapters.findLast((chapter) => chapter.spineIndex === prevSpineIndex);
    const href = logical?.targetHref ?? handle?.spineHref(prevSpineIndex);
    if (href === undefined) return null;
    const label =
      logical?.label ?? chapterTitles[prevSpineIndex] ?? `Chapter ${prevSpineIndex + 1}`;
    return { label, href };
  })();
  const nextScrollChapter = (() => {
    if (paged || chapterCount <= 0 || currentChapterIndex >= chapterCount - 1) return null;
    const nextSpineIndex = currentChapterIndex + 1;
    const logical = logicalChapters.find((chapter) => chapter.spineIndex === nextSpineIndex);
    const href = logical?.targetHref ?? handle?.spineHref(nextSpineIndex);
    if (href === undefined) return null;
    const label =
      logical?.label ?? chapterTitles[nextSpineIndex] ?? `Chapter ${nextSpineIndex + 1}`;
    return { label, href };
  })();
  const scrollNavButtonStyle: CSSProperties = {
    color: PAGE_PALETTES[theme].text,
    borderColor: PAGE_PALETTES[theme].border,
    backgroundColor: PAGE_PALETTES[theme].background,
  };
  return (
    <div
      className="flex h-full flex-col"
      data-testid="epub-viewer"
      data-reading-mode={readingMode}
      data-reading-theme={effectivePreferences.theme}
      data-resolved-theme={theme}
      data-reading-margins={effectivePreferences.margins}
      data-columns={layout.columns}
      data-page-direction={pageDirection}
      data-chrome-hidden={chromeHidden || undefined}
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
              disabled={!handle || chromeHidden}
              onClick={() => navigator.toggle()}
            />
            <SegmentedControl
              label="Reading mode"
              options={READING_MODES}
              value={readingMode}
              disabled={!handle}
              onChange={(mode) => updatePreferences({ epubReadingMode: mode })}
            />
            <HistoryButtons
              canGoBack={history.canGoBack}
              canGoForward={history.canGoForward}
              disabled={!handle}
              onBack={handleReturnBack}
              onForward={handleForward}
            />
          </>
        }
        center={<ToolbarTitle title={displayTitle} stem={document.title} subtitle={chapterTitle} />}
        trailing={
          <>
            <AppearanceMenu
              open={preferencesPanel.open}
              onToggle={() => {
                setBilingualMenuOpen(false);
                preferencesPanel.toggle();
              }}
              onClose={preferencesPanel.close}
              preferences={effectivePreferences}
              onChange={updatePreferences}
              format="epub"
              scrolled={!paged}
              disabled={!handle}
            />
            {isBilingual && (
              <>
                <BilingualViewMenu
                  open={bilingualMenuOpen}
                  onToggle={() => {
                    preferencesPanel.close();
                    setBilingualMenuOpen((open) => !open);
                  }}
                  onClose={() => setBilingualMenuOpen(false)}
                  view={bilingualView}
                  onViewChange={(next) => {
                    if (next !== 'both') setLastSingleBilingualView(next);
                    updatePreferences({ epubBilingualView: next });
                  }}
                  secondaryLanguages={bilingualSecondaryLanguages}
                  enabledSecondaryLanguages={enabledSecondaryLanguages}
                  onEnabledSecondaryChange={(langs) => {
                    updateEnabledSecondaryLanguages(
                      langs.length >= bilingualSecondaryLanguages.length ? null : langs,
                    );
                  }}
                  disabled={!handle}
                />
                <ToolbarButton
                  icon={ArrowLeftRight}
                  label="Swap Original and Translation"
                  command="view.swapTranslation"
                  pressed={bilingualSwapped}
                  testId="epub-translation-swap"
                  disabled={!handle}
                  onClick={() => updateBilingualSwapped(!bilingualSwapped)}
                />
              </>
            )}
            <MarkupToggleButton
              visible={markup.visible}
              highlightMode={annotationsController.highlightMode}
              onToggle={markup.toggle}
            />
            <ToolbarSeparator />
            <GoToField
              inputRef={goTo.inputRef}
              label="Go to percentage of book"
              tooltipLabel="Go to a percentage of the book, such as 50%"
              placeholder="Go to %"
              disabled={!handle}
              onGo={goToInput}
              onReturnFocus={() => focusPage(true)}
            />
            <BookmarkToggleButton
              bookmarked={bookmarksController.isCurrentBookmarked}
              disabled={!handle || currentCfi === null}
              onToggle={toggleBookmark}
            />
            <ToolbarSearchField
              search={search}
              disabled={!handle}
              onReturnFocus={() => hostRef.current?.focus({ preventScroll: true })}
              onShowResults={() => navigator.show('search')}
              {...(isBilingual
                ? { onShowHiddenMatches: handleShowHiddenSearchMatches, hiddenMatchRole }
                : {})}
            />
          </>
        }
      />
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {showSidebar && (
          <ReaderNavigator
            navigator={navigator}
            bookmarks={bookmarksController}
            annotations={annotationsController}
            search={search}
            groupSearchResults
            {...(isBilingual
              ? {
                  onShowHiddenSearchMatches: handleShowHiddenSearchMatches,
                  hiddenSearchMatchRole: hiddenMatchRole,
                }
              : {})}
            onReturnFocus={focusPage}
            contents={{
              items: outlineItems,
              currentId:
                activeTocEntry !== null
                  ? activeTocEntry.id
                  : currentTocId(handle?.toc ?? [], currentHref),
              emptyMessage: 'No table of contents in this book.',
              onSelect: handleTocSelect,
            }}
            annotationPlacement={annotationPlacement}
            compareAnnotations={compareAnnotationCfis}
          />
        )}
        {/* Notices float over the page column only, never over the sidebar. */}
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
            onReturnFocus={() => hostRef.current?.focus({ preventScroll: true })}
          />
          <LinkPeek
            peek={linkPeek?.kind === 'internal' ? linkPeek : null}
            boundsRef={readerAreaRef}
            onGo={() => {
              if (handle && linkPeek?.kind === 'internal') {
                const { href } = linkPeek;
                jumpWithBackChip(() => handle.display(href), href);
              }
              hostRef.current?.focus({ preventScroll: true });
            }}
            onDismiss={dismissLinkPeek}
            onReturnFocus={() => hostRef.current?.focus({ preventScroll: true })}
          />
          <ExternalLinkCard
            target={linkPeek?.kind === 'external' ? linkPeek : null}
            boundsRef={readerAreaRef}
            onDismiss={dismissLinkPeek}
            onReturnFocus={() => hostRef.current?.focus({ preventScroll: true })}
          />
          <TranslationPeekOverlay
            hoveredTarget={canPeekBilingual ? hoveredBilingualParagraph : null}
            openPeek={canPeekBilingual ? openTranslationPeek : null}
            onOpenPeek={openBilingualPeek}
            onDismissPeek={dismissTranslationPeek}
            boundsRef={readerAreaRef}
            suppressed={
              !canPeekBilingual ||
              popover.target !== null ||
              linkPeek !== null ||
              expandedCodeBlock !== null ||
              hoveredCodeBlock !== null ||
              !isActive
            }
            invalidationKey={peekContext}
            onReturnFocus={() => hostRef.current?.focus({ preventScroll: true })}
          />
          <CodeBlockOverlay
            hoveredBlock={hoveredCodeBlock}
            expandedBlock={expandedCodeBlock}
            onExpand={(block) => {
              setHoveredCodeBlock(null);
              setExpandedCodeBlock(block);
            }}
            onCloseExpanded={() => setExpandedCodeBlock(null)}
            boundsRef={readerAreaRef}
            suppressed={
              popover.target !== null ||
              linkPeek !== null ||
              openTranslationPeek !== null ||
              expandedCodeBlock !== null ||
              !isActive
            }
            invalidationKey={`${currentCfi ?? ''}|${readingMode}|${layout.columns}|${layout.pageWidth}|${preferencesKey}|${showSidebar}|${markup.visible}|${chromeHidden}`}
            theme={theme}
            fontSizePercent={effectivePreferences.fontSize}
            onReturnFocus={() => hostRef.current?.focus({ preventScroll: true })}
          />
          <ReaderPopoverLayer hidden={chromeHidden}>
            {hiddenTranslationReveal !== null && hasHiddenBilingual && (
              <ReaderNotice
                key={`hidden-translation-revealed-${hiddenTranslationReveal.nonce}`}
                tone="info"
                testId="hidden-translation-revealed-notice"
                onDismiss={() => setHiddenTranslationReveal(null)}
                action={{
                  label:
                    hiddenTranslationReveal.kind === 'original' ? 'Show both' : 'Show translation',
                  onClick: () => {
                    setHiddenTranslationReveal(null);
                    updateEnabledSecondaryLanguages(null);
                    updatePreferences({ epubBilingualView: 'both' });
                  },
                }}
              >
                {hiddenTranslationReveal.kind === 'original'
                  ? 'Original text was temporarily shown for this passage.'
                  : 'Translation was temporarily shown for this passage.'}
              </ReaderNotice>
            )}
            {missedJump && (
              <ReaderNotice tone="warning" onDismiss={() => setMissedJump(false)}>
                That excerpt could not be found in this book. The file may have changed.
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
            {epubVerificationSettled &&
              reviewNoticeDismissedHash !== sourceFileHash &&
              (mismatchedAnnotationCount > 0 || mismatchedBookmarkCount > 0) && (
                <ReaderNotice
                  tone="warning"
                  testId="anchor-review-notice"
                  onDismiss={() => setReviewNoticeDismissedHash(sourceFileHash)}
                  action={{
                    label: 'Review',
                    onClick: () =>
                      navigator.show(mismatchedAnnotationCount > 0 ? 'notes' : 'bookmarks'),
                  }}
                >
                  {formatNeedsReviewSummary(mismatchedAnnotationCount, mismatchedBookmarkCount)}
                </ReaderNotice>
              )}
          </ReaderPopoverLayer>
          {/*
            The page's color fills the margins too, so the page never sits in a
            frame of bright chrome, and nothing flashes while a chapter loads.
          */}
          <div
            ref={areaRef}
            data-testid="epub-page-area"
            data-turn-zone={zone ?? undefined}
            data-toolbar-margin={toolbarMargin || undefined}
            className="group/page relative flex min-h-0 min-w-0 flex-1 justify-center overflow-hidden pt-1.5"
            onWheel={(event) => {
              if (!paged && !event.ctrlKey && !event.defaultPrevented) {
                cancelTurnAnimation();
              }
            }}
            onClick={(event) => {
              if (
                event.button !== 0 ||
                event.defaultPrevented ||
                !handle?.hasSelection() ||
                isOverContent(event.target, event.clientX, event.clientY)
              ) {
                return;
              }
              handle.clearSelection();
              if (activeSelection) {
                setActiveSelection(null);
                latest.current.onSelectionChange(null);
              }
            }}
            style={{
              ...pageSurfaceStyle(theme),
              // The slide's seam shadow reads the same calibrated cast colour as
              // the curl, so it stays visible on Light, Sepia, and Dark paper.
              ...(paperCurlVariables(PAPER_CURL_PALETTES[theme]) as CSSProperties),
              cursor: zoneCursor(zone, isRtl) || undefined,
              // The toolbar floats over the page in focus mode. A page does not
              // scroll out from under it, so its band is the page's top margin and
              // showing the toolbar never covers the first line (#45).
              ...(toolbarMargin ? { paddingTop: TOOLBAR_HEIGHT_PX } : undefined),
            }}
          >
            {/*
              Stationary page measure box outside `epub-slide-pane` so page-turn
              edge zones never drift while the slide pane or host animates (#107).
            */}
            <div
              ref={pageFrameRef}
              aria-hidden="true"
              data-testid="epub-page-frame"
              className={cn(
                'pointer-events-none absolute inset-y-0 left-1/2 -translate-x-1/2',
                availableWidth === 0 && 'w-full',
              )}
              style={availableWidth > 0 ? { width: layout.pageWidth } : undefined}
            />
            {/*
              The pane is the paper the turn moves: page-area wide, with the
              reading measure centred inside it. Translating the pane (rather than
              the measure) carries the margins, the spine, and the incoming page's
              paper together, so the seam sits at the page-area edge instead of
              inside the text column.
            */}
            <div
              data-testid="epub-slide-pane"
              className="relative flex h-full w-full justify-center"
              style={pageSurfaceStyle(theme)}
            >
              <div
                className={cn('relative h-full', availableWidth === 0 && 'w-full')}
                style={availableWidth > 0 ? { width: layout.pageWidth } : undefined}
              >
                <div
                  ref={hostRef}
                  tabIndex={-1}
                  data-testid="epub-host"
                  className={cn(
                    'relative h-full overflow-hidden',
                    availableWidth === 0 && 'w-full',
                  )}
                  style={{
                    ...pageSurfaceStyle(theme),
                    ...(availableWidth > 0 ? { width: layout.pageWidth } : undefined),
                  }}
                />
                {readingMode === 'spread' && layout.columns === 2 && (
                  <div
                    aria-hidden="true"
                    data-testid="epub-spine"
                    className="pointer-events-none absolute inset-y-3 left-1/2 z-[15] w-12 -translate-x-1/2"
                    style={{
                      background: `linear-gradient(to right, transparent, ${PAGE_PALETTES[theme].spine} 50%, transparent)`,
                    }}
                  />
                )}
              </div>
            </div>
            {/*
              The turn acts on the whole page, not on the reading measure. The
              column width only says where the words sit; a sheet that peeled
              inside it would leave the margins of the same paper standing still
              while the sheet moved, which reads as a card sliding on a page.
              So both the outgoing surface and the curl shading span the page
              area, and the mirrored chapter inside `epub-curl-host` is offset
              back to where its text column sits.
            */}
            <div
              ref={curlHostRef}
              inert
              aria-hidden="true"
              data-testid="epub-curl-host"
              className="pointer-events-none invisible absolute inset-0 z-10 overflow-hidden"
              style={pageSurfaceStyle(theme)}
            />
            <PageTurnShadow
              shadowRef={turnShadowRef}
              palette={PAPER_CURL_PALETTES[theme]}
              className="inset-0"
            />
            {paged && (
              <PageTurnChevrons
                disabled={!handle || expandedCodeBlock !== null}
                rtl={isRtl}
                onPrevious={() => turnPage(-1)}
                onNext={() => turnPage(1)}
              />
            )}
            {!paged &&
              handle?.scrollNavSlots &&
              prevScrollChapter !== null &&
              createPortal(
                <nav
                  aria-label="Previous chapter"
                  className="flex justify-start px-7 pt-3 pb-1"
                  style={pageSurfaceStyle(theme)}
                >
                  <button
                    type="button"
                    data-testid="epub-scroll-prev-chapter"
                    aria-label={`Previous chapter: ${prevScrollChapter.label}`}
                    onClick={() => goToScrollChapter(prevScrollChapter.href)}
                    style={scrollNavButtonStyle}
                    className="inline-flex min-h-9 max-w-full items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm font-medium transition-opacity hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  >
                    <ChevronLeft aria-hidden="true" className="h-4 w-4 shrink-0" />
                    <span className="truncate">Previous: {prevScrollChapter.label}</span>
                  </button>
                </nav>,
                handle.scrollNavSlots.prev,
              )}
            {!paged &&
              handle?.scrollNavSlots &&
              nextScrollChapter !== null &&
              createPortal(
                <nav
                  aria-label="Next chapter"
                  className="flex justify-end px-7 pt-4 pb-8"
                  style={pageSurfaceStyle(theme)}
                >
                  <button
                    type="button"
                    data-testid="epub-scroll-next-chapter"
                    aria-label={`Next chapter: ${nextScrollChapter.label}`}
                    onClick={() => goToScrollChapter(nextScrollChapter.href)}
                    style={scrollNavButtonStyle}
                    className="inline-flex min-h-9 max-w-full items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm font-medium transition-opacity hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  >
                    <span className="truncate">Next: {nextScrollChapter.label}</span>
                    <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0" />
                  </button>
                </nav>,
                handle.scrollNavSlots.next,
              )}
          </div>
          <ReaderFooter
            readouts={readouts}
            scrubber={scrubber}
            backLabel={backChip.label}
            onBack={handleReturnBack}
            disabled={!handle}
            style={pageFooterStyle(theme)}
          />
        </div>
      </div>
    </div>
  );
}
