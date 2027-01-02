import { useVirtualizer } from '@tanstack/react-virtual';
import {
  BookOpen,
  Columns2,
  Crop,
  Expand,
  FileText,
  MessageSquare,
  MoveHorizontal,
  PanelLeft,
  RotateCcw,
  RotateCw,
  ScrollText,
  Scan,
  StickyNote,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type UIEvent,
} from 'react';

import { type SegmentedOption, SegmentedControl } from '@/components/ui/segmented-control';
import { commandTooltip } from '@/features/commands/commands';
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
import { AppearanceMenu, useAppearancePanel } from '@/features/reader/appearance/AppearancePopover';
import {
  PAPER_CURL_PALETTES,
  PAGE_PALETTES,
  PDF_UNTINTED_CURL_PALETTE,
  pdfCanvasFilter,
} from '@/features/reader/appearance/themes';
import { resolvePageTransition } from '@/features/reader/appearance/transition';
import { useResolvedReadingTheme } from '@/features/reader/appearance/useResolvedTheme';
import { ExternalLinkCard } from '@/features/reader/markup/ExternalLinkCard';
import { formatExternalLinkAriaLabel } from '@/features/reader/markup/externalLinks';
import {
  annotationAtPoint,
  focusInReaderPopover,
  selectionViewportRect,
  toViewportRect,
  type ViewportRect,
} from '@/features/reader/markup/geometry';
import { LinkPeek, type LinkPeekTarget } from '@/features/reader/markup/LinkPeek';
import { useLinkPeek } from '@/features/reader/markup/useLinkPeek';
import { MarkupBar, MarkupToggleButton } from '@/features/reader/markup/MarkupBar';
import { SelectionPopover } from '@/features/reader/markup/SelectionPopover';
import { useSelectionPopover } from '@/features/reader/markup/useSelectionPopover';
import { BookmarkToggleButton, useBookmarksController } from '@/features/reader/BookmarksPanel';
import { useFocusPageOnActivate } from '@/features/reader/focusPage';
import { useGoToField } from '@/features/reader/GoToField';
import { ReaderNotice, ReaderPopoverLayer } from '@/features/reader/ReaderNotice';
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
import { ReaderNavigator } from '@/features/reader/navigator/NavigatorSidebar';
import { NavigatorEmptyState } from '@/features/reader/navigator/parts';
import type { OutlineNode } from '@/features/reader/navigator/OutlineTree';
import { useNavigator } from '@/features/reader/navigator/useNavigator';
import { PULSE_MS } from '@/features/reader/pulse';
import { documentDisplayName } from '@/lib/documentTitles';
import { formatLocationWithSuffix } from '@/lib/sourceAttribution';
import {
  HistoryButtons,
  ReaderToolbar,
  ToolbarButton,
  ToolbarOverflowMenu,
  ToolbarSeparator,
} from '@/features/reader/ReaderToolbar';
import {
  animatePageTurn,
  animatePaperCurl,
  applyPaperCurl,
  cancelPageTurn,
  PAGE_CURL_MS,
  PAGE_SLIDE_EASING,
  PAGE_SLIDE_MS,
  PAGE_SPRING_BACK_MS,
  PAGE_TURN_ANIMATION_ID,
  prefersReducedMotion,
  resetPaperCurl,
  type TurnDirection,
  usePageTurnGestures,
  zoneCursor,
} from '@/features/reader/paging/pageTurn';
import { PageTurnChevrons } from '@/features/reader/paging/PageTurnChevrons';
import { PageTurnShadow } from '@/features/reader/paging/PageTurnShadow';
import { computeScrollPageStep } from '@/features/reader/paging/scrollStep';
import {
  ReaderFooter,
  type ScrubberModel,
  scrubberSearchMarks,
} from '@/features/reader/progress/ReaderFooter';
import { useBackChip } from '@/features/reader/progress/useBackChip';
import type { FooterReadouts } from '@/features/reader/progress/useFooterReadout';
import { useJumpHistory, useSearchTrip } from '@/features/reader/useJumpHistory';
import { useMarkupToolbar, useReaderCommands } from '@/features/reader/useReaderCommands';
import { cn } from '@/lib/utils';
import {
  DEFAULT_READING_PREFERENCES,
  type AnchorVerificationStatus,
  type Annotation,
  type AnnotationStyle,
  type Bookmark,
  type DocumentViewerProps,
  type NormalizedRect,
  type PageTransition,
  DEFAULT_PDF_LAYOUT,
  type PdfAnchor,
  type PdfDisplayMode,
  type PdfLayout,
  type PdfPageSpan,
  type PdfZoomMode,
  type ReaderHighlight,
  type ReaderSelection,
  type ReadingPreferences,
  type ReanchorSuggestion,
} from '@/types/domain';

import {
  type Cancellable,
  cropCanvasToPng,
  openPdfDocument,
  type PageSize,
  type PdfDocumentHandle,
  type PdfEmbeddedAnnotation,
  type PdfInternalLink,
  type PdfOutlineItem,
  type PdfPageAnnotations,
  type PdfPageText,
  type PdfPasswordReason,
} from './pdfEngine';
import { describePdfOpenError, type PdfOpenErrorInfo } from './pdfOpenError';
import { PdfOpenErrorView, PdfPasswordPrompt } from './PdfOpenScreens';
import {
  EmbeddedAnnotationPopover,
  type EmbeddedAnnotationTarget,
} from './EmbeddedAnnotationPopover';
import {
  buildEmbeddedAnnotationTriggers,
  EMBEDDED_MARKER_HEIGHT_PX,
  type EmbeddedAnnotationTriggerGroup,
} from './embeddedAnnotations';
import {
  normalizeBoxes,
  type NormalizedBounds,
  type PdfRotation,
  rotateNormalizedRect,
  rotatedRectBounds,
  unrotateNormalizedRect,
  noteMarkerPoint,
} from './pdfGeometry';
import {
  findPdfReanchorSuggestion,
  type PdfSearchMatch,
  searchPdfPage,
  verifyPdfAnnotation,
  verifyPdfBookmark,
} from './pdfAnchorVerification';
import {
  buildMultiPagePdfSelection,
  capturePdfCaretAnchor,
  charOffsetInTextLayer,
  domPointAtTextLayerOffset,
  firstAndLastTextLayerPoints,
  type PdfCaretAnchor,
  readPageSelection,
} from './pdfSelection';
import { isNoteMarker, linkLabel, textNearDestination } from './pdfLinkPeek';
import {
  getNoTextPdfNoticeScope,
  pdfPageHasText,
  type PdfPageTextObservation,
  textLayerHasSelectableText,
  unprobedSamplePages,
} from './pdfTextDetection';
import {
  formatPdfPageRange,
  normalizePageLabels,
  pageLabelOf,
  pagesInSpread,
  resolvePageInput,
  spreadCount,
  spreadOfPage,
} from './pdfPages';
import {
  anchoredScroll,
  clampZoomScale,
  locateInRow,
  MAX_ZOOM_SCALE,
  MIN_ZOOM_SCALE,
  pageLefts,
  type Point,
  unscalePoint,
} from './pdfZoom';
import { caretPointFromClient } from '@/features/reader/txt/selectionMapping';
import { type PinchZoomCommit, usePinchZoom } from './usePinchZoom';

const PAGE_GAP_PX = 12;
const SIDE_PADDING_PX = 12;
const OVERSCAN_PAGES = 1;
const CURSOR_DEBOUNCE_MS = 400;
const SIZE_BATCH = 50;
/** Smaller than this is a stray click, not a capture. */
const MIN_CAPTURE_PX = 4;
const CURSOR_RECT_HEIGHT = 0.001;
/** Only until the first page's size has loaded. */
const DEFAULT_PAGE_SIZE: PageSize = { width: 612, height: 792 };
const ZOOM_STEP = 0.25;
const THUMBNAIL_WIDTH_PX = 92;
const THUMBNAIL_ROW_HEIGHT_PX = 148;
/**
 * How long vertical scrolling at a zoomed page's top or bottom edge must stay
 * quiet before the next wheel event turns the page instead of decaying inertia.
 */
const EDGE_SETTLE_MS = 250;

/**
 * How the pages are tinted for a reading theme. The filter sits on each canvas
 * and leaves the bitmap alone, so a rectangle capture still saves the page's
 * original colors.
 */
interface PdfTint {
  filter: string;
  /** The theme's paper, behind a page whose PDF paints nothing. */
  background: string;
}

export type { PdfDisplayMode, PdfRotation, PdfZoomMode };

const asPdfAnchor = (anchor: { format: string } | null | undefined): PdfAnchor | null =>
  anchor?.format === 'pdf' ? (anchor as PdfAnchor) : null;

const annotationVerifySignature = (annotation: Annotation): string =>
  `${annotation.id}:${annotation.sourceFileHash ?? ''}:${annotation.excerptText ?? ''}:${JSON.stringify(annotation.anchor)}`;

const bookmarkVerifySignature = (bookmark: Bookmark): string =>
  `${bookmark.id}:${bookmark.sourceFileHash ?? ''}:${bookmark.label}:${JSON.stringify(bookmark.anchor)}`;

/** Follows an element's dimensions, settling first so a dragged pane does not re-render pages. */
function useSettledSize(ref: React.RefObject<HTMLElement | null>): {
  width: number;
  height: number;
} {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    let timer: number | undefined;
    let currentWidth = element.clientWidth;
    let currentHeight = element.clientHeight;
    setSize({ width: currentWidth, height: currentHeight });
    const observer = new ResizeObserver(() => {
      const nextWidth = element.clientWidth;
      const nextHeight = element.clientHeight;
      if (nextWidth === currentWidth && nextHeight === currentHeight) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        currentWidth = element.clientWidth;
        currentHeight = element.clientHeight;
        setSize({ width: currentWidth, height: currentHeight });
      }, 150);
    });
    observer.observe(element);
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [ref]);
  return size;
}

/** Loads every page's size in order. Known sizes make scroll offsets exact. */
function usePageSizes(engine: PdfDocumentHandle): PageSize[] {
  const [sizes, setSizes] = useState<PageSize[]>([]);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const loaded: PageSize[] = [];
      for (let index = 0; index < engine.pageCount && !cancelled; index += 1) {
        loaded.push(await engine.pageSize(index));
        // The first page shows at once; after that, batches avoid a render per page.
        if (index === 0 || loaded.length % SIZE_BATCH === 0 || index === engine.pageCount - 1) {
          if (!cancelled) setSizes([...loaded]);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [engine]);
  return sizes;
}

function usePdfOutline(engine: PdfDocumentHandle, enabled: boolean): readonly PdfOutlineItem[] {
  const [outline, setOutline] = useState<readonly PdfOutlineItem[]>([]);
  useEffect(() => {
    if (!enabled || !engine.getOutline) return;
    let cancelled = false;
    engine
      .getOutline()
      .then((items) => {
        if (!cancelled) setOutline(items);
      })
      .catch(() => {
        if (!cancelled) setOutline([]);
      });
    return () => {
      cancelled = true;
    };
  }, [engine, enabled]);
  return outline;
}

/** Printed page labels, or null while loading or when they match the page numbers. */
function usePdfPageLabels(engine: PdfDocumentHandle): readonly string[] | null {
  const [labels, setLabels] = useState<readonly string[] | null>(null);
  useEffect(() => {
    if (!engine.getPageLabels) return;
    let cancelled = false;
    engine
      .getPageLabels()
      .then((raw) => {
        if (!cancelled) setLabels(normalizePageLabels(raw, engine.pageCount));
      })
      .catch(() => {
        if (!cancelled) setLabels(null);
      });
    return () => {
      cancelled = true;
    };
  }, [engine]);
  return labels;
}

function toPdfOutlineNodes(items: readonly PdfOutlineItem[]): OutlineNode<number>[] {
  return items.map((item) => ({
    id: item.id,
    label: item.title,
    target: item.pageIndex,
    children: toPdfOutlineNodes(item.children),
    ...(item.pageIndex !== null ? { hint: String(item.pageIndex + 1) } : {}),
  }));
}

/**
 * The outline entry for `pageIndex`: the one starting closest before it, the
 * deepest of several on the same page.
 */
function currentOutlineId(items: readonly OutlineNode<number>[], pageIndex: number): string | null {
  let bestId: string | null = null;
  let bestPage = -1;
  const walk = (nodes: readonly OutlineNode<number>[]) => {
    for (const node of nodes) {
      if (node.target !== null && node.target <= pageIndex && node.target >= bestPage) {
        bestId = node.id;
        bestPage = node.target;
      }
      walk(node.children);
    }
  };
  walk(items);
  return bestId;
}

/** The top-level outline section containing `pageIndex`, for grouping highlights. */
function chapterOfPage(items: readonly OutlineNode<number>[], pageIndex: number): string | null {
  let best: OutlineNode<number> | null = null;
  for (const node of items) {
    if (node.target !== null && node.target <= pageIndex && node.target >= (best?.target ?? -1)) {
      best = node;
    }
  }
  return best?.label ?? null;
}

/** Reader-produced location label for a PDF selection or capture (e.g. `"Ch. 3 · p. 41"`). */
function formatPdfLocationLabel(
  firstPageIndex: number,
  lastPageIndex: number,
  pageLabels: readonly string[] | null,
  outlineNodes: readonly OutlineNode<number>[],
): string {
  const pagePart = formatPdfPageRange(pageLabels, firstPageIndex, lastPageIndex);
  const chapter = chapterOfPage(outlineNodes, firstPageIndex);
  return formatLocationWithSuffix(chapter, pagePart);
}

const DISPLAY_MODES: readonly SegmentedOption<PdfDisplayMode>[] = [
  {
    value: 'single',
    label: 'Single page',
    icon: FileText,
    testId: 'pdf-mode-single',
    command: 'view.layoutSingle',
  },
  {
    value: 'two-page',
    label: 'Two pages',
    icon: Columns2,
    testId: 'pdf-mode-two-page',
    command: 'view.layoutTwoPage',
  },
  {
    value: 'continuous',
    label: 'Continuous scroll',
    icon: ScrollText,
    testId: 'pdf-mode-continuous',
    command: 'view.layoutScroll',
  },
];

const isSamePdfLocation = (a: PdfReturnLocation, b: PdfReturnLocation) =>
  a.pageIndex === b.pageIndex &&
  Math.abs(a.fraction - b.fraction) <= 0.02 &&
  Math.abs((a.scrollLeft ?? 0) - (b.scrollLeft ?? 0)) <= 2;

interface PdfReturnLocation {
  pageIndex: number;
  fraction: number;
  scrollLeft?: number;
}

export type { PdfSearchMatch };

function runCancellable(start: () => Cancellable): () => void {
  const task = start();
  // pdf.js rejects a cancelled render, which is expected here.
  task.promise.catch(() => undefined);
  return () => task.cancel();
}

interface CaptureBox {
  pageIndex: number;
  rect: NormalizedRect;
}

const EMPTY_PAGE_ANNOTATIONS: PdfPageAnnotations = {
  links: [],
  embeddedAnnotations: [],
  unsupportedSubtypes: [],
};
const EMPTY_OBSERVED_PAGE_TEXT: ReadonlyMap<number, PdfPageTextObservation> = new Map();
const EMPTY_DOCKED_ANNOTATIONS: readonly EmbeddedAnnotationTriggerGroup[] = [];
const EMPTY_DOCKED_BY_PAGE: ReadonlyMap<number, readonly EmbeddedAnnotationTriggerGroup[]> =
  new Map();

function PdfThumbnailItem({
  engine,
  pageIndex,
  pageSize,
  rotation,
  tint,
  isActive,
  onSelect,
}: {
  engine: PdfDocumentHandle;
  pageIndex: number;
  pageSize: PageSize;
  rotation: PdfRotation;
  tint: PdfTint | null;
  isActive: boolean;
  onSelect: (pageIndex: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rotatedWidth = rotation === 90 || rotation === 270 ? pageSize.height : pageSize.width;
  const rotatedHeight = rotation === 90 || rotation === 270 ? pageSize.width : pageSize.height;
  const scale = Math.max(0.05, THUMBNAIL_WIDTH_PX / Math.max(rotatedWidth, 1));
  const displayWidth = Math.max(24, Math.round(rotatedWidth * scale));
  const displayHeight = Math.max(24, Math.min(116, Math.round(rotatedHeight * scale)));

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    return runCancellable(() => engine.renderPage(pageIndex, canvas, scale, rotation));
  }, [engine, pageIndex, scale, rotation]);

  useEffect(() => {
    const canvas = canvasRef.current;
    return () => {
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    };
  }, []);

  return (
    <button
      type="button"
      data-testid={`pdf-thumbnail-${pageIndex}`}
      aria-label={`Thumbnail page ${pageIndex + 1}`}
      aria-current={isActive ? 'page' : undefined}
      onClick={() => onSelect(pageIndex)}
      className={cn(
        'flex w-full flex-col items-center gap-1 rounded p-1.5 text-xs transition-colors hover:bg-muted',
        isActive && 'bg-primary/10 font-medium text-primary ring-1 ring-primary',
      )}
    >
      <div
        className="overflow-hidden rounded border shadow-xs"
        style={{
          width: displayWidth,
          height: displayHeight,
          backgroundColor: tint?.background ?? '#ffffff',
        }}
      >
        <canvas
          ref={canvasRef}
          className="block size-full object-contain"
          style={tint ? { filter: tint.filter } : undefined}
        />
      </div>
      <span className="tabular-nums">{pageIndex + 1}</span>
    </button>
  );
}

function PdfThumbnailsList({
  engine,
  sizes,
  rotation,
  tint,
  currentPageIndex,
  filter,
  onSelectPage,
}: {
  engine: PdfDocumentHandle;
  sizes: readonly PageSize[];
  rotation: PdfRotation;
  tint: PdfTint | null;
  currentPageIndex: number;
  /** Page numbers containing this text, as Preview's sidebar filter does. */
  filter: string;
  onSelectPage: (pageIndex: number) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const needle = filter.trim();
  const pages = useMemo(() => {
    const all = Array.from({ length: engine.pageCount }, (_, index) => index);
    return needle ? all.filter((index) => String(index + 1).includes(needle)) : all;
  }, [engine.pageCount, needle]);
  // eslint-disable-next-line react-hooks/incompatible-library -- used only in this component, never memoized across renders.
  const virtualizer = useVirtualizer({
    count: pages.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => THUMBNAIL_ROW_HEIGHT_PX,
    overscan: 2,
  });

  const currentRow = pages.indexOf(currentPageIndex);
  useEffect(() => {
    if (currentRow >= 0) virtualizer.scrollToIndex(currentRow, { align: 'auto' });
  }, [currentRow, virtualizer]);

  if (pages.length === 0) return <NavigatorEmptyState title="No matching pages" />;

  return (
    <div
      ref={listRef}
      data-testid="pdf-thumbnails-sidebar"
      aria-label="Page thumbnails"
      role="group"
      className="min-h-0 flex-1 overflow-y-auto p-1.5"
    >
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((item) => {
          const pageIndex = pages[item.index] ?? 0;
          return (
            <div
              key={item.key}
              className="absolute top-0 left-0 w-full px-0.5"
              style={{
                height: item.size,
                transform: `translateY(${item.start}px)`,
              }}
            >
              <PdfThumbnailItem
                engine={engine}
                pageIndex={pageIndex}
                pageSize={sizes[pageIndex] ?? sizes[0] ?? DEFAULT_PAGE_SIZE}
                rotation={rotation}
                tint={tint}
                isActive={pageIndex === currentPageIndex}
                onSelect={onSelectPage}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

function PdfPage({
  engine,
  pageIndex,
  scale,
  pageWidthPx,
  pageHeightPx,
  rotation,
  tint,
  highlights,
  pulsingAnnotationId,
  captureMode,
  captureBox,
  onCapture,
  onNavigateLink,
  onOpenExternalLink,
  onPageAnnotationsLoaded,
  onPageTextLayerLoaded,
  onPageDockedAnnotationsChange,
  activeEmbeddedAnnotationKey,
  onHoverEmbeddedAnnotation,
  onLeaveEmbeddedAnnotation,
  onToggleEmbeddedAnnotation,
}: {
  engine: PdfDocumentHandle;
  pageIndex: number;
  scale: number;
  pageWidthPx: number;
  pageHeightPx: number;
  rotation: PdfRotation;
  tint: PdfTint | null;
  highlights: readonly ReaderHighlight[];
  pulsingAnnotationId: string | null;
  captureMode: boolean;
  captureBox: NormalizedRect | null;
  onCapture: (canvas: HTMLCanvasElement, rect: NormalizedRect) => void;
  /** A link was clicked, with its page and its box in the top window. */
  onNavigateLink: (link: PdfInternalLink, pageIndex: number, rect: ViewportRect) => void;
  /** An external URI link was clicked, with its URL, box in the top window, and trigger button. */
  onOpenExternalLink: (url: string, rect: ViewportRect, triggerElement: HTMLButtonElement) => void;
  onPageAnnotationsLoaded: (pageIndex: number, annotations: PdfPageAnnotations) => void;
  onPageTextLayerLoaded: (pageIndex: number, hasText: boolean) => void;
  onPageDockedAnnotationsChange: (
    pageIndex: number,
    groups: readonly EmbeddedAnnotationTriggerGroup[],
  ) => void;
  activeEmbeddedAnnotationKey: string | null;
  onHoverEmbeddedAnnotation: (
    key: string,
    annotations: readonly PdfEmbeddedAnnotation[],
    rect: ViewportRect,
    triggerElement: HTMLButtonElement,
  ) => void;
  onLeaveEmbeddedAnnotation: () => void;
  onToggleEmbeddedAnnotation: (
    key: string,
    annotations: readonly PdfEmbeddedAnnotation[],
    rect: ViewportRect,
    triggerElement: HTMLButtonElement,
  ) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{ startX: number; startY: number; x: number; y: number } | null>(
    null,
  );
  const [pageAnnotations, setPageAnnotations] =
    useState<PdfPageAnnotations>(EMPTY_PAGE_ANNOTATIONS);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    return runCancellable(() => engine.renderPage(pageIndex, canvas, scale, rotation));
  }, [engine, pageIndex, scale, rotation]);

  useEffect(() => {
    const layer = textLayerRef.current;
    if (!layer) return;
    let cancelled = false;
    delete layer.dataset.textLayerReady;
    const task = engine.renderTextLayer(pageIndex, layer, scale, rotation);
    task.promise
      .then(() => {
        if (cancelled) return;
        layer.dataset.textLayerReady = 'true';
        onPageTextLayerLoaded(pageIndex, textLayerHasSelectableText(layer));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      delete layer.dataset.textLayerReady;
      task.cancel();
    };
  }, [engine, pageIndex, scale, rotation, onPageTextLayerLoaded]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const layer = textLayerRef.current;
    return () => {
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      layer?.replaceChildren();
    };
  }, []);

  useEffect(() => {
    if (!engine.getPageAnnotations) return;
    let cancelled = false;
    engine
      .getPageAnnotations(pageIndex)
      .then((loaded) => {
        if (cancelled) return;
        setPageAnnotations(loaded);
        onPageAnnotationsLoaded(pageIndex, loaded);
      })
      .catch(() => {
        if (!cancelled) setPageAnnotations(EMPTY_PAGE_ANNOTATIONS);
      });
    return () => {
      cancelled = true;
    };
  }, [engine, pageIndex, onPageAnnotationsLoaded]);

  const pointIn = (event: ReactPointerEvent<HTMLElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };

  const finishDrag = (event: ReactPointerEvent<HTMLElement>) => {
    const canvas = canvasRef.current;
    setDrag(null);
    if (!drag || !canvas) return;
    const box = event.currentTarget.getBoundingClientRect();
    const end = pointIn(event);
    const width = Math.abs(end.x - drag.startX);
    const height = Math.abs(end.y - drag.startY);
    if (width < MIN_CAPTURE_PX || height < MIN_CAPTURE_PX) return;
    const [rect] = normalizeBoxes(
      [{ left: Math.min(end.x, drag.startX), top: Math.min(end.y, drag.startY), width, height }],
      { left: 0, top: 0, width: box.width, height: box.height },
    );
    if (rect) onCapture(canvas, rect);
  };

  const rotatedCaptureBox = captureBox ? rotateNormalizedRect(captureBox, rotation) : null;
  const allLinkRects = useMemo(
    () => [...pageAnnotations.links, ...(pageAnnotations.externalLinks ?? [])],
    [pageAnnotations.externalLinks, pageAnnotations.links],
  );
  const embeddedTriggers = useMemo(
    () =>
      buildEmbeddedAnnotationTriggers(
        pageAnnotations.embeddedAnnotations,
        allLinkRects,
        pageIndex,
        rotation,
        pageWidthPx,
        pageHeightPx,
      ),
    [
      pageAnnotations.embeddedAnnotations,
      allLinkRects,
      pageIndex,
      rotation,
      pageWidthPx,
      pageHeightPx,
    ],
  );

  const inPageEmbeddedTriggers = useMemo(
    () => embeddedTriggers.filter((group) => group.kind !== 'dock'),
    [embeddedTriggers],
  );
  const dockedEmbeddedTriggers = useMemo(
    () => embeddedTriggers.filter((group) => group.kind === 'dock'),
    [embeddedTriggers],
  );

  useEffect(() => {
    onPageDockedAnnotationsChange(pageIndex, dockedEmbeddedTriggers);
  }, [dockedEmbeddedTriggers, onPageDockedAnnotationsChange, pageIndex]);

  useEffect(
    () => () => {
      onPageDockedAnnotationsChange(pageIndex, EMPTY_DOCKED_ANNOTATIONS);
    },
    [onPageDockedAnnotationsChange, pageIndex],
  );

  return (
    <div
      data-page-index={pageIndex}
      data-page-rotation={rotation}
      data-page-tint={tint ? 'on' : undefined}
      className="pdf-page relative shadow"
      style={
        {
          '--scale-factor': scale,
          width: '100%',
          height: '100%',
          backgroundColor: tint?.background ?? '#ffffff',
        } as CSSProperties
      }
    >
      <canvas
        ref={canvasRef}
        className="block size-full"
        style={tint ? { filter: tint.filter } : undefined}
      />

      {/*
        pdf.js paints every embedded annotation appearance onto the page canvas
        (AnnotationMode.ENABLE), preserving the PDF's own colors, opacity, lines,
        shapes, and Dark/Sepia canvas tinting. Keep this overlay visually transparent
        so embedded markup is never drawn twice (#250), carrying only accessibility
        metadata while interactive triggers render above the text layer below.
      */}
      {pageAnnotations.embeddedAnnotations.map((annot) =>
        annot.rects.map((rawRect, index) => {
          const rect = rotateNormalizedRect(rawRect, rotation);
          return (
            <div
              key={`embedded-${annot.id}-${index}`}
              data-testid="pdf-embedded-annotation"
              data-annotation-subtype={annot.subtype}
              title={
                annot.contents
                  ? `${annot.author ? `${annot.author}: ` : ''}${annot.contents}`
                  : `${annot.subtype} annotation`
              }
              aria-label={
                annot.contents
                  ? `Embedded ${annot.subtype}: ${annot.contents}`
                  : `Embedded ${annot.subtype}`
              }
              className="pointer-events-none absolute"
              style={{
                left: `${rect.x * 100}%`,
                top: `${rect.y * 100}%`,
                width: `${rect.width * 100}%`,
                height: `${rect.height * 100}%`,
              }}
            >
              {index === 0 && annot.contents && (
                <span data-testid="pdf-embedded-annotation-note" className="sr-only">
                  {annot.contents}
                </span>
              )}
            </div>
          );
        }),
      )}

      {highlights.map(({ annotationId, anchor, color, style = 'highlight' }) =>
        asPdfAnchor(anchor)?.rects.map((rawRect, index) => {
          const rect = rotateNormalizedRect(rawRect, rotation);
          return (
            <div
              key={`${annotationId}-${index}`}
              data-annotation-id={annotationId}
              data-annotation-style={style}
              className={cn(
                'pointer-events-none absolute',
                // Multiply blends a translucent highlight into white paper. On an
                // inverted page it would go black, so a tinted page gets a
                // translucent fill that still shows the inverted text through it.
                tint === null ? 'mix-blend-multiply' : style !== 'underline' && 'opacity-40',
                pulsingAnnotationId === annotationId && 'anchor-pulse',
              )}
              style={
                {
                  left: `${rect.x * 100}%`,
                  top: `${rect.y * 100}%`,
                  width: `${rect.width * 100}%`,
                  height: `${rect.height * 100}%`,
                  ...(style === 'underline'
                    ? { borderBottom: `2px solid ${color}` }
                    : { backgroundColor: color }),
                  '--anchor-pulse-color': color,
                } as CSSProperties & Record<'--anchor-pulse-color', string>
              }
            />
          );
        }),
      )}

      {highlights.map(({ annotationId, anchor, color, hasNote }) => {
        const end = hasNote ? noteMarkerPoint(asPdfAnchor(anchor)?.rects ?? [], rotation) : null;
        if (!end) return null;
        return (
          <span
            key={`${annotationId}-note`}
            aria-hidden="true"
            data-note-marker={annotationId}
            className="pointer-events-none absolute z-[1] size-2 -translate-x-1/2 -translate-y-1/2 rounded-full shadow-[0_0_0_1px_rgb(0_0_0/0.55)]"
            style={{ left: `${end.x * 100}%`, top: `${end.y * 100}%`, backgroundColor: color }}
          />
        );
      })}

      <div ref={textLayerRef} data-testid="pdf-text-layer" className="textLayer" />

      {inPageEmbeddedTriggers.map((group) => {
        const count = group.annotations.length;
        const subtypeAttr =
          count === 1
            ? group.annotations[0]!.subtype
            : group.annotations.map((annot) => annot.subtype).join('+');
        const idAttr = group.annotations.map((annot) => annot.id).join(',');
        const openHover = (element: HTMLButtonElement) =>
          onHoverEmbeddedAnnotation(
            group.key,
            group.annotations,
            toViewportRect(element.getBoundingClientRect()),
            element,
          );
        const togglePinned = (event: ReactMouseEvent<HTMLButtonElement>) => {
          event.stopPropagation();
          onToggleEmbeddedAnnotation(
            group.key,
            group.annotations,
            toViewportRect(event.currentTarget.getBoundingClientRect()),
            event.currentTarget,
          );
        };

        if (group.kind === 'overlay' && group.rect) {
          const hasTextNote = group.annotations.some((annot) => annot.subtype === 'Text');
          return (
            <button
              key={`embedded-trigger-${group.key}`}
              type="button"
              data-testid="pdf-embedded-annotation-trigger"
              data-annotation-subtype={subtypeAttr}
              data-embedded-annotation-id={idAttr}
              data-embedded-annotation-key={group.key}
              data-embedded-annotation-count={count}
              title={group.tooltip}
              aria-label={group.ariaLabel}
              aria-haspopup="dialog"
              aria-expanded={activeEmbeddedAnnotationKey === group.key}
              onMouseEnter={(event) => openHover(event.currentTarget)}
              onMouseLeave={onLeaveEmbeddedAnnotation}
              onClick={togglePinned}
              className={cn(
                'absolute z-10 flex min-h-4 min-w-4 cursor-pointer items-center justify-center gap-0.5 rounded-xs border transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                hasTextNote
                  ? 'border-amber-700/45 bg-amber-300/20 text-amber-950 hover:border-amber-700/80 hover:bg-amber-300/35 dark:border-amber-400/50 dark:text-amber-100'
                  : 'border-transparent bg-transparent text-amber-950 hover:border-amber-700/70 hover:bg-amber-300/20 focus-visible:border-amber-700/70 dark:text-amber-100',
              )}
              style={{
                left: `${group.rect.x * 100}%`,
                top: `${group.rect.y * 100}%`,
                width: `${group.rect.width * 100}%`,
                height: `${group.rect.height * 100}%`,
              }}
            >
              {hasTextNote && <StickyNote aria-hidden="true" className="size-3 shrink-0" />}
              {count > 1 && (
                <span className="text-[10px] leading-none font-semibold tabular-nums">{count}</span>
              )}
            </button>
          );
        }

        if (!group.marker) return null;
        return (
          <button
            key={`embedded-trigger-${group.key}`}
            type="button"
            data-testid="pdf-embedded-annotation-trigger"
            data-annotation-subtype={subtypeAttr}
            data-embedded-annotation-id={idAttr}
            data-embedded-annotation-key={group.key}
            data-embedded-annotation-count={count}
            title={group.tooltip}
            aria-label={group.ariaLabel}
            aria-haspopup="dialog"
            aria-expanded={activeEmbeddedAnnotationKey === group.key}
            onMouseEnter={(event) => openHover(event.currentTarget)}
            onMouseLeave={onLeaveEmbeddedAnnotation}
            onClick={togglePinned}
            className={cn(
              'absolute z-10 flex -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center justify-center gap-0.5 rounded-full border border-amber-700/60 bg-background/95 text-amber-800 shadow-sm transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none dark:border-amber-400/60 dark:text-amber-300',
              count > 1 && 'px-1',
            )}
            style={{
              left: `${group.marker.x * 100}%`,
              top: `${group.marker.y * 100}%`,
              width: group.badgeWidthPx ?? EMBEDDED_MARKER_HEIGHT_PX,
              height: EMBEDDED_MARKER_HEIGHT_PX,
            }}
          >
            <MessageSquare aria-hidden="true" className="size-2.5 shrink-0" />
            {count > 1 && (
              <span className="text-[10px] leading-none font-semibold tabular-nums">{count}</span>
            )}
          </button>
        );
      })}

      {pageAnnotations.links.map((link) => {
        const rect = rotateNormalizedRect(link.rect, rotation);
        return (
          <button
            key={link.id}
            type="button"
            data-testid="pdf-internal-link"
            data-target-page={link.targetPageIndex}
            data-target-fraction={link.targetFraction}
            aria-label={`Jump to linked page ${link.targetPageIndex + 1}`}
            onClick={(event) => {
              event.stopPropagation();
              onNavigateLink(
                link,
                pageIndex,
                toViewportRect(event.currentTarget.getBoundingClientRect()),
              );
            }}
            className="absolute z-10 cursor-pointer rounded-xs border border-transparent transition-colors hover:border-primary/50 hover:bg-primary/10 focus-visible:border-primary focus-visible:outline-none"
            style={{
              left: `${rect.x * 100}%`,
              top: `${rect.y * 100}%`,
              width: `${rect.width * 100}%`,
              height: `${rect.height * 100}%`,
            }}
          />
        );
      })}

      {(pageAnnotations.externalLinks ?? []).map((link) => {
        const rect = rotateNormalizedRect(link.rect, rotation);
        return (
          <button
            key={link.id}
            type="button"
            data-testid="pdf-external-link"
            data-external-url={link.url}
            title={link.url}
            aria-label={formatExternalLinkAriaLabel(link.url, link.title)}
            onClick={(event) => {
              event.stopPropagation();
              onOpenExternalLink(
                link.url,
                toViewportRect(event.currentTarget.getBoundingClientRect()),
                event.currentTarget,
              );
            }}
            className="absolute z-10 cursor-pointer rounded-xs border border-transparent transition-colors hover:border-primary/50 hover:bg-primary/10 focus-visible:border-primary focus-visible:outline-none"
            style={{
              left: `${rect.x * 100}%`,
              top: `${rect.y * 100}%`,
              width: `${rect.width * 100}%`,
              height: `${rect.height * 100}%`,
            }}
          />
        );
      })}

      {rotatedCaptureBox && (
        <div
          data-testid="pdf-capture-box"
          className="pointer-events-none absolute border-2 border-primary"
          style={{
            left: `${rotatedCaptureBox.x * 100}%`,
            top: `${rotatedCaptureBox.y * 100}%`,
            width: `${rotatedCaptureBox.width * 100}%`,
            height: `${rotatedCaptureBox.height * 100}%`,
          }}
        />
      )}

      {captureMode && (
        <div
          data-testid="pdf-capture-surface"
          className="absolute inset-0 z-30 cursor-crosshair touch-none"
          onPointerDown={(event) => {
            event.preventDefault();
            event.currentTarget.setPointerCapture?.(event.pointerId);
            const point = pointIn(event);
            setDrag({ startX: point.x, startY: point.y, ...point });
          }}
          onPointerMove={(event) => {
            if (drag) setDrag({ ...drag, ...pointIn(event) });
          }}
          onPointerUp={finishDrag}
        >
          {drag && (
            <div
              className="absolute border-2 border-dashed border-primary bg-primary/10"
              style={{
                left: Math.min(drag.startX, drag.x),
                top: Math.min(drag.startY, drag.y),
                width: Math.abs(drag.x - drag.startX),
                height: Math.abs(drag.y - drag.startY),
              }}
            />
          )}
        </div>
      )}
    </div>
  );
}

function restoreStageSlots(stage: HTMLElement): void {
  for (const slot of stage.querySelectorAll<HTMLElement>('[data-stage-row]')) {
    if (slot.dataset.stageLeft !== undefined) slot.style.left = `${slot.dataset.stageLeft}px`;
    if (slot.dataset.stageWidth !== undefined) slot.style.width = `${slot.dataset.stageWidth}px`;
    if (slot.dataset.stageHeight !== undefined) slot.style.height = `${slot.dataset.stageHeight}px`;
    slot.style.paddingLeft = '';
    slot.style.justifyContent = '';
    slot.style.backgroundColor = '';
    slot.style.zIndex = '';
    slot.style.clipPath = '';
  }
}

function PdfPages({
  engine,
  sourceFileHash,
  document,
  isActive,
  chromeHidden = false,
  highlights,
  jumpRequest,
  onSelectionChange,
  onJumpHandled,
  onCursorChange,
  preferences,
  onPreferencesChange,
  pdfLayout,
  onPdfLayoutChange,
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
}: { engine: PdfDocumentHandle; sourceFileHash: string } & Omit<
  DocumentViewerProps<'pdf'>,
  'content'
>) {
  const documentId = document.id;
  const scrollRef = useRef<HTMLDivElement>(null);
  const readerAreaRef = useRef<HTMLDivElement>(null);
  const { width, height } = useSettledSize(scrollRef);
  const sizes = usePageSizes(engine);
  const navigator = useNavigator('pdf', ['thumbnails', 'contents', 'notes', 'bookmarks']);
  // Opening the document, or activating its tab, hands the keyboard to the page so
  // Page Down and the arrows work at once. Text entry and the tablist keep focus (#50).
  const focusPage = useFocusPageOnActivate(scrollRef, isActive);
  const [localPreferences, setLocalPreferences] = useState<ReadingPreferences>(
    () => preferences ?? DEFAULT_READING_PREFERENCES,
  );
  const effectivePreferences = preferences ?? localPreferences;
  const resolvedTheme = useResolvedReadingTheme(effectivePreferences.theme);
  const preferencesPanel = useAppearancePanel();
  // Off by default: a figure-heavy PDF should never invert unexpectedly. Light
  // keeps the page's own paper even when the switch is on.
  const tintFilter = effectivePreferences.tintPdfPages ? pdfCanvasFilter(resolvedTheme) : undefined;
  const tint: PdfTint | null =
    tintFilter === undefined
      ? null
      : { filter: tintFilter, background: PAGE_PALETTES[resolvedTheme].background };
  const updatePreferences = (patch: Partial<ReadingPreferences>) => {
    setLocalPreferences((current) => ({ ...(preferences ?? current), ...patch }));
    onPreferencesChange?.(patch);
  };
  // Chapters group highlights, name the toolbar subtitle, and tick the scrubber.
  const outline = usePdfOutline(engine, true);
  const outlineNodes = useMemo(() => toPdfOutlineNodes(outline), [outline]);
  // Read once: from here on the viewer owns its layout and reports each change.
  const [initialLayout] = useState<PdfLayout>(() => pdfLayout ?? DEFAULT_PDF_LAYOUT);
  const [zoomMode, setZoomMode] = useState<PdfZoomMode>(initialLayout.zoomMode);
  const [customScale, setCustomScale] = useState(initialLayout.scale);
  const [displayMode, setDisplayMode] = useState<PdfDisplayMode>(initialLayout.displayMode);
  const [rotation, setRotation] = useState<PdfRotation>(initialLayout.rotation);
  const [coverPageAlone, setCoverPageAlone] = useState(initialLayout.coverPageAlone);
  const reportedLayout = useRef(initialLayout);
  useEffect(() => {
    const layout: PdfLayout = {
      displayMode,
      zoomMode,
      scale: customScale,
      rotation,
      coverPageAlone,
    };
    const last = reportedLayout.current;
    if (
      last.displayMode === layout.displayMode &&
      last.zoomMode === layout.zoomMode &&
      last.scale === layout.scale &&
      last.rotation === layout.rotation &&
      last.coverPageAlone === layout.coverPageAlone
    ) {
      return;
    }
    reportedLayout.current = layout;
    // Each report is one SQLite write. Pinch and ctrl-wheel zoom only preview with a
    // transform and set customScale once, on release, so a gesture is one write too.
    onPdfLayoutChange?.(layout);
  }, [displayMode, zoomMode, customScale, rotation, coverPageAlone, onPdfLayoutChange]);
  const pageLabels = usePdfPageLabels(engine);
  const [unsupportedSubtypes, setUnsupportedSubtypes] = useState<readonly string[]>([]);
  // Pages report their annotation types as they load. A closed notice stays closed
  // until a later page adds a type it did not list.
  const unsupportedNotice = unsupportedSubtypes.length > 0 ? unsupportedSubtypes.join(', ') : null;
  const [dismissedUnsupported, setDismissedUnsupported] = useState<string | null>(null);
  const contentWidth = Math.max(width - SIDE_PADDING_PX * 2, 1);
  const availableHeight = Math.max(height - PAGE_GAP_PX * 2, 1);
  const availablePageWidth =
    displayMode === 'two-page' ? Math.max((contentWidth - PAGE_GAP_PX) / 2, 1) : contentWidth;

  const sizeOf = useCallback(
    (index: number): PageSize => {
      const raw = sizes[index] ?? sizes[0] ?? DEFAULT_PAGE_SIZE;
      return rotation === 90 || rotation === 270 ? { width: raw.height, height: raw.width } : raw;
    },
    [rotation, sizes],
  );
  const scaleOf = useCallback(
    (index: number) => {
      const size = sizeOf(index);
      switch (zoomMode) {
        case 'fit-width':
          return availablePageWidth / size.width;
        case 'fit-page':
          return Math.min(availablePageWidth / size.width, availableHeight / size.height);
        case 'actual-size':
          return 1;
        case 'custom':
          return customScale;
      }
    },
    [availableHeight, availablePageWidth, customScale, sizeOf, zoomMode],
  );
  const pageWidth = useCallback(
    (index: number) =>
      zoomMode === 'fit-width' ? availablePageWidth : sizeOf(index).width * scaleOf(index),
    [availablePageWidth, sizeOf, scaleOf, zoomMode],
  );
  const pageHeight = useCallback(
    (index: number) => sizeOf(index).height * scaleOf(index),
    [sizeOf, scaleOf],
  );

  const [pinnedPages, setPinnedPages] = useState<readonly number[]>([]);
  const [activeSelection, setActiveSelection] = useState<ReaderSelection | null>(null);
  const [captureMode, setCaptureMode] = useState(false);
  const [capture, setCapture] = useState<(CaptureBox & { highlightCount: number }) | null>(null);
  const [missedJump, setMissedJump] = useState(false);
  const history = useJumpHistory<PdfReturnLocation>(isSamePdfLocation);
  const pushHistory = history.push;
  const searchTrip = useSearchTrip(pushHistory);
  const backChip = useBackChip(history.canGoBack);
  const offerBackChip = backChip.offer;
  const markup = useMarkupToolbar();
  const pageContentRef = useRef<HTMLDivElement>(null);
  /** The three-slot strip a paged mode slides; nothing else is transformed. */
  const stageRef = useRef<HTMLDivElement>(null);
  const turnShadowRef = useRef<HTMLDivElement>(null);
  const pendingCurlRef = useRef<{
    outgoingRow: number;
    incomingRow: number;
    direction: TurnDirection;
    fromProgress: number;
    duration: number;
  } | null>(null);
  const cancelCurlRef = useRef<(() => void) | null>(null);
  const curlScrubRef = useRef<{ direction: TurnDirection | null; progress: number }>({
    direction: null,
    progress: 0,
  });
  // Focuses after the commit that reveals a hidden toolbar, as the other readers' box.
  const { inputRef: pageInputRef, focus: goToPage } = useGoToField();
  const pendingZoomTarget = useRef<PdfReturnLocation | null>(null);
  const pendingScrollRef = useRef<{
    row: number;
    pageIndex: number;
    top?: number;
    left?: number;
  } | null>(null);
  /**
   * A pinch's anchor: the point of a page that was under the pointer, as fractions
   * of the page in its displayed (rotated) frame, and where the pointer was. The
   * re-layout after release puts that point back under the pointer.
   */
  const pendingPointerAnchor = useRef<{
    pageIndex: number;
    fractionX: number;
    fractionY: number;
    pointer: Point;
  } | null>(null);

  // ---- Reopen at the last reading position ---------------------------------

  const [initialCursor] = useState(() => asPdfAnchor(document.lastCursorAnchor));
  const [initialJump] = useState(jumpRequest);
  const [currentPageIndex, setRawPageIndex] = useState(() =>
    initialCursor &&
    Number.isInteger(initialCursor.pageIndex) &&
    initialCursor.pageIndex >= 0 &&
    initialCursor.pageIndex < engine.pageCount
      ? initialCursor.pageIndex
      : 0,
  );
  const committedPageRef = useRef(currentPageIndex);
  const latestPageRef = useRef(currentPageIndex);
  const renderedRowRef = useRef(-1);
  const scrubbingRef = useRef(false);
  const activeSlideRef = useRef<{
    target: number;
    to: number;
    cancel: () => void;
    settle: () => void;
  } | null>(null);
  /**
   * Whether a turn is in flight. The scrollable column clips to the page being read
   * at rest, so its scroll range stays that page's own; while a turn runs it grows to
   * the whole stage, or a taller page sliding in is cut off at the outgoing page's
   * boundary until the turn commits.
   */
  const [turning, setTurning] = useState(false);
  const [curlSeq, setCurlSeq] = useState(0);
  const lastScrollStreamAtRef = useRef<number | null>(null);
  const pendingContinuousFadeRef = useRef<{
    scrollTop: number;
    viewportHeight: number;
    direction: TurnDirection;
    transition: PageTransition;
    animated: WeakSet<HTMLElement>;
  } | null>(null);
  const continuousFadeCleanupRafRef = useRef<number | null>(null);

  const setCurrentPageIndex = useCallback((pageIndex: number) => {
    committedPageRef.current = pageIndex;
    latestPageRef.current = pageIndex;
    setRawPageIndex(pageIndex);
  }, []);

  const effectivePageIndex = useCallback(
    () => activeSlideRef.current?.target ?? latestPageRef.current,
    [],
  );

  const cancelActiveSlide = useCallback(() => {
    const active = activeSlideRef.current;
    if (!active) return;
    activeSlideRef.current = null;
    latestPageRef.current = committedPageRef.current;
    active.cancel();
  }, []);

  const settleActiveSlide = useCallback(() => {
    const active = activeSlideRef.current;
    if (!active) return;
    activeSlideRef.current = null;
    active.settle();
  }, []);
  const [pageInput, setPageInput] = useState(() => String(currentPageIndex + 1));
  const currentPageLabel = pageLabelOf(pageLabels, currentPageIndex);
  const [pageInputInvalid, setPageInputInvalid] = useState(false);
  const restored = useRef(initialCursor === null || initialJump !== null);
  const lastReported = useRef(
    initialCursor ? `${initialCursor.pageIndex}:${initialCursor.rects[0]?.y ?? 0}` : `0:0`,
  );

  useEffect(() => {
    setPageInput(currentPageLabel);
    setPageInputInvalid(false);
  }, [currentPageIndex, currentPageLabel]);

  /**
   * A paged mode shows one row at a time, and keeps every row in the virtualizer so
   * the rows either side are rendered — and, for a PDF, rasterized — before a turn
   * needs them. Only Continuous stacks them down the pane.
   */
  const paged = displayMode !== 'continuous';
  const effectiveTransition = resolvePageTransition(effectivePreferences, { scrolled: !paged });
  useEffect(() => {
    lastScrollStreamAtRef.current = null;
  }, [displayMode]);
  const rowCount =
    displayMode === 'two-page' ? spreadCount(engine.pageCount, coverPageAlone) : engine.pageCount;

  const rowOfPage = useCallback(
    (pageIndex: number): number =>
      displayMode === 'two-page' ? spreadOfPage(pageIndex, coverPageAlone) : pageIndex,
    [coverPageAlone, displayMode],
  );

  const pagesInRow = useCallback(
    (rowIndex: number): readonly number[] =>
      displayMode === 'two-page'
        ? pagesInSpread(rowIndex, engine.pageCount, coverPageAlone)
        : [rowIndex],
    [coverPageAlone, displayMode, engine.pageCount],
  );

  const rowHeight = useCallback(
    (rowIndex: number) => {
      const pages = pagesInRow(rowIndex);
      return Math.max(...pages.map((p) => pageHeight(p)), 1);
    },
    [pageHeight, pagesInRow],
  );

  const rowWidth = useCallback(
    (rowIndex: number) => {
      const pages = pagesInRow(rowIndex);
      return (
        pages.reduce((sum, p) => sum + pageWidth(p), 0) +
        Math.max(0, pages.length - 1) * PAGE_GAP_PX
      );
    },
    [pageWidth, pagesInRow],
  );

  /** Rows are centred, but never closer to the edge than the side padding. */
  const rowLeft = useCallback(
    (rowIndex: number) => Math.max(SIDE_PADDING_PX, (width - rowWidth(rowIndex)) / 2),
    [rowWidth, width],
  );

  const currentRow = rowOfPage(currentPageIndex);
  /**
   * The rows a paged mode keeps on screen: the one being read and the two either
   * side of it. Rendering the neighbours is what makes the turn continuous — their
   * canvases are already rasterized by pdf.js before the slide starts — and
   * stopping at two keeps the live canvases bounded to three spreads.
   */
  const stageRows = paged
    ? [currentRow - 1, currentRow, currentRow + 1].filter((row) => row >= 0 && row < rowCount)
    : [];
  /**
   * How far apart adjacent slots sit. A zoomed page can be wider than the pane, so
   * the pitch follows the widest row rather than the pane: a pitch of the pane width
   * would overlap the neighbours, and the later slot would paint and take pointer
   * events over the page being read.
   */
  const stageCell = Math.max(contentWidth, ...stageRows.map(rowWidth), 1);
  /** The tallest row on the stage, which the column only needs while a turn runs. */
  const stageHeight = Math.max(...stageRows.map(rowHeight), 1);
  /** One page's worth of horizontal travel, the same for every slot. */
  const stageStride = stageCell + PAGE_GAP_PX;

  // eslint-disable-next-line react-hooks/incompatible-library -- used only in this component, never memoized across renders.
  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: (rowIndex) => rowHeight(rowIndex) + PAGE_GAP_PX,
    overscan: OVERSCAN_PAGES,
    rangeExtractor: (range) => {
      const rows = new Set<number>();
      for (
        let row = range.startIndex - range.overscan;
        row <= range.endIndex + range.overscan;
        row += 1
      ) {
        if (row >= 0 && row < range.count) rows.add(row);
      }
      for (const page of pinnedPages) {
        const row = rowOfPage(page);
        if (row >= 0 && row < range.count) rows.add(row);
      }
      return [...rows].sort((a, b) => a - b);
    },
  });

  // ---- Selection -----------------------------------------------------------

  const hasSelection = useRef(false);
  const selectionTokenRef = useRef(0);
  const activeSelectionRef = useRef<{ token: number; selection: ReaderSelection } | null>(null);
  /**
   * Reader-coordinate caret anchor captured on plain click so Shift-click in
   * Continuous mode still extends from the clicked point after its page unmounts (#238).
   */
  const caretAnchorRef = useRef<PdfCaretAnchor | null>(null);
  const extendedSelectionRef = useRef(false);
  const applyingDomSelectionRef = useRef(false);
  const shiftSelectSeqRef = useRef(0);
  const lastShiftRectRef = useRef<ViewportRect | null>(null);

  useEffect(() => {
    caretAnchorRef.current = null;
    extendedSelectionRef.current = false;
    shiftSelectSeqRef.current += 1;
    lastShiftRectRef.current = null;
  }, [displayMode]);

  useEffect(() => {
    if (!paged) return;
    caretAnchorRef.current = null;
    extendedSelectionRef.current = false;
    shiftSelectSeqRef.current += 1;
    lastShiftRectRef.current = null;
  }, [paged, currentRow]);

  const publishSelection = useCallback(
    (nextSelection: ReaderSelection) => {
      selectionTokenRef.current += 1;
      activeSelectionRef.current = {
        token: selectionTokenRef.current,
        selection: nextSelection,
      };
      setActiveSelection(nextSelection);
      onSelectionChange(nextSelection);
    },
    [onSelectionChange],
  );

  const dropSelection = useCallback(
    (notify: boolean) => {
      selectionTokenRef.current += 1;
      activeSelectionRef.current = null;
      setActiveSelection(null);
      if (notify) onSelectionChange(null);
    },
    [onSelectionChange],
  );

  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const view = root.ownerDocument;
    const selection = view.getSelection();

    if (!isActive) {
      if (selection?.anchorNode && root.contains(selection.anchorNode)) selection.removeAllRanges();
      hasSelection.current = false;
      caretAnchorRef.current = null;
      extendedSelectionRef.current = false;
      shiftSelectSeqRef.current += 1;
      lastShiftRectRef.current = null;
      dropSelection(false);
      return;
    }

    const clear = () => {
      extendedSelectionRef.current = false;
      lastShiftRectRef.current = null;
      if (!hasSelection.current) return;
      hasSelection.current = false;
      setPinnedPages([]);
      dropSelection(true);
    };

    const paintVisibleShiftSelection = (
      mountedPages: ReadonlyMap<number, HTMLElement>,
      anchor: PdfCaretAnchor,
      targetPageElement: HTMLElement,
      targetPageIndex: number,
      targetPoint: { node: Node; offset: number },
    ) => {
      const sel = view.getSelection();
      const targetLayer = targetPageElement.querySelector('.textLayer');
      if (!sel || !targetLayer) return;
      const targetCharOffset = charOffsetInTextLayer(
        targetLayer,
        targetPoint.node,
        targetPoint.offset,
      );
      if (targetCharOffset === null) return;
      const targetDom = domPointAtTextLayerOffset(targetLayer, targetCharOffset);
      if (!targetDom) return;

      let startDom: { node: Node; offset: number } | null = null;
      let endDom: { node: Node; offset: number } | null = null;

      if (anchor.pageIndex === targetPageIndex) {
        const anchorDom = domPointAtTextLayerOffset(targetLayer, anchor.charOffset);
        if (!anchorDom) return;
        if (anchor.charOffset <= targetCharOffset) {
          startDom = anchorDom;
          endDom = targetDom;
        } else {
          startDom = targetDom;
          endDom = anchorDom;
        }
      } else if (anchor.pageIndex < targetPageIndex) {
        const mountedIndices = [...mountedPages.keys()]
          .filter((idx) => idx >= anchor.pageIndex && idx <= targetPageIndex)
          .sort((a, b) => a - b);
        for (const idx of mountedIndices) {
          const el = mountedPages.get(idx);
          const layer = el?.querySelector('.textLayer');
          if (!layer) continue;
          if (idx === anchor.pageIndex) {
            startDom = domPointAtTextLayerOffset(layer, anchor.charOffset);
          } else {
            startDom = firstAndLastTextLayerPoints(layer)?.first ?? null;
          }
          if (startDom) break;
        }
        endDom = targetDom;
      } else {
        startDom = targetDom;
        const mountedIndices = [...mountedPages.keys()]
          .filter((idx) => idx >= targetPageIndex && idx <= anchor.pageIndex)
          .sort((a, b) => b - a);
        for (const idx of mountedIndices) {
          const el = mountedPages.get(idx);
          const layer = el?.querySelector('.textLayer');
          if (!layer) continue;
          if (idx === anchor.pageIndex) {
            endDom = domPointAtTextLayerOffset(layer, anchor.charOffset);
          } else {
            endDom = firstAndLastTextLayerPoints(layer)?.last ?? null;
          }
          if (endDom) break;
        }
      }

      if (!startDom || !endDom) return;
      applyingDomSelectionRef.current = true;
      try {
        const range = view.createRange();
        range.setStart(startDom.node, startDom.offset);
        range.setEnd(endDom.node, endDom.offset);
        sel.removeAllRanges();
        sel.addRange(range);
      } finally {
        applyingDomSelectionRef.current = false;
      }
    };

    const onMouseDown = (event: MouseEvent) => {
      if (captureMode || event.button !== 0 || event.defaultPrevented) return;
      const target = event.target as Element | null;
      if (target?.closest('[data-reader-popover], button, a[href]')) return;
      const pageElement = target?.closest<HTMLElement>('[data-page-index]');
      if (!pageElement || !root.contains(pageElement)) return;

      if (!event.shiftKey) {
        extendedSelectionRef.current = false;
        shiftSelectSeqRef.current += 1;
        lastShiftRectRef.current = null;
        const point = caretPointFromClient(view, event.clientX, event.clientY);
        if (point && pageElement.contains(point.node)) {
          const captured = capturePdfCaretAnchor(pageElement, point.node, point.offset, rotation);
          if (captured) caretAnchorRef.current = captured;
        }
        return;
      }

      // Shift-click: extend from the stored reader-coordinate anchor rather than
      // accepting a silently truncated browser selection starting at a mounted page (#238).
      const mountedPages = new Map<number, HTMLElement>();
      for (const el of root.querySelectorAll<HTMLElement>('[data-page-index]')) {
        const idx = Number(el.dataset.pageIndex);
        if (Number.isInteger(idx)) mountedPages.set(idx, el);
      }
      const anchor = caretAnchorRef.current;
      const targetPageIndex = Number(pageElement.dataset.pageIndex);
      if (
        !anchor ||
        !Number.isInteger(targetPageIndex) ||
        (paged && !mountedPages.has(anchor.pageIndex))
      ) {
        event.preventDefault();
        applyingDomSelectionRef.current = true;
        try {
          view.getSelection()?.removeAllRanges();
        } finally {
          applyingDomSelectionRef.current = false;
        }
        shiftSelectSeqRef.current += 1;
        clear();
        return;
      }

      const point = caretPointFromClient(view, event.clientX, event.clientY);
      if (!point || !pageElement.contains(point.node)) {
        event.preventDefault();
        applyingDomSelectionRef.current = true;
        try {
          view.getSelection()?.removeAllRanges();
        } finally {
          applyingDomSelectionRef.current = false;
        }
        shiftSelectSeqRef.current += 1;
        clear();
        return;
      }

      event.preventDefault();
      paintVisibleShiftSelection(mountedPages, anchor, pageElement, targetPageIndex, point);
      extendedSelectionRef.current = true;
      lastShiftRectRef.current = {
        top: event.clientY - 12,
        bottom: event.clientY + 12,
        left: event.clientX - 4,
        right: event.clientX + 4,
      };

      const seq = ++shiftSelectSeqRef.current;
      const loadPageText = engine.getPageSearchText
        ? (pageIndex: number) => engine.getPageSearchText!(pageIndex)
        : engine.getPageText
          ? (pageIndex: number) => engine.getPageText!(pageIndex)
          : undefined;

      void buildMultiPagePdfSelection({
        anchor,
        targetPageElement: pageElement,
        targetPageIndex,
        targetPoint: point,
        rotation,
        mountedPages,
        loadPageText,
      }).then((result) => {
        if (seq !== shiftSelectSeqRef.current) return;
        if (!result) {
          extendedSelectionRef.current = false;
          applyingDomSelectionRef.current = true;
          try {
            view.getSelection()?.removeAllRanges();
          } finally {
            applyingDomSelectionRef.current = false;
          }
          clear();
          return;
        }
        const firstSpan = result.spans[0];
        if (!firstSpan) {
          clear();
          return;
        }
        const lastSpan = result.spans.at(-1) ?? firstSpan;
        const nextAnchor: PdfAnchor = {
          format: 'pdf',
          pageIndex: firstSpan.pageIndex,
          rects: firstSpan.rects,
          ...(result.spans.length > 1 ? { pageSpans: result.spans } : {}),
        };
        const nextSelection: ReaderSelection = {
          documentId,
          anchor: nextAnchor,
          text: result.text,
          imagePng: null,
          locationLabel: formatPdfLocationLabel(
            firstSpan.pageIndex,
            lastSpan.pageIndex,
            pageLabels,
            outlineNodes,
          ),
          sourceFileHash,
        };
        hasSelection.current = true;
        setCapture(null);
        // Keep canvas memory bounded: only pin short mounted selections.
        setPinnedPages(result.spans.length <= 2 ? result.spans.map((span) => span.pageIndex) : []);
        publishSelection(nextSelection);
      });
    };

    const onMouseUp = (event: MouseEvent) => {
      if (!captureMode && event.button === 0 && !event.shiftKey) {
        const current = view.getSelection();
        if (current?.anchorNode && root.contains(current.anchorNode)) {
          const anchorEl =
            current.anchorNode.nodeType === Node.ELEMENT_NODE
              ? (current.anchorNode as Element)
              : current.anchorNode.parentElement;
          const pageElement = anchorEl?.closest('.textLayer')
            ? anchorEl.closest<HTMLElement>('[data-page-index]')
            : null;
          if (pageElement) {
            const captured = capturePdfCaretAnchor(
              pageElement,
              current.anchorNode,
              current.anchorOffset,
              rotation,
            );
            if (captured) caretAnchorRef.current = captured;
          }
        }
      }
      onChange();
    };

    const onChange = () => {
      if (applyingDomSelectionRef.current) return;
      if (extendedSelectionRef.current) {
        // Keep the full multi-page Shift-click selection intact while mounted pages
        // scroll or popover interactions occur; only drop if the user selects text
        // outside the PDF surface (and not inside a reader popover).
        const current = view.getSelection();
        const range = current && current.rangeCount > 0 ? current.getRangeAt(0) : null;
        if (
          range &&
          !range.collapsed &&
          !root.contains(range.commonAncestorContainer) &&
          !focusInReaderPopover(view)
        ) {
          clear();
        }
        return;
      }
      const current = view.getSelection();
      const range = current && current.rangeCount > 0 ? current.getRangeAt(0) : null;
      if (!range || range.collapsed || !root.contains(range.commonAncestorContainer)) {
        // A capture is a selection too, and a click on its surface must not drop it.
        // Typing a note for the selection moves the document's selection into the field.
        if (!capture && !focusInReaderPopover(view)) clear();
        return;
      }
      const pageElements = Array.from(root.querySelectorAll<HTMLElement>('[data-page-index]'));
      const spans: PdfPageSpan[] = [];
      const texts: string[] = [];
      for (const pageElement of pageElements) {
        if (!range.intersectsNode(pageElement)) continue;
        const selected = readPageSelection(range, pageElement, rotation);
        if (!selected) continue;
        const pageIndex = Number(pageElement.dataset.pageIndex);
        spans.push({ pageIndex, rects: selected.rects });
        texts.push(selected.text);
      }
      spans.sort((a, b) => a.pageIndex - b.pageIndex);
      const firstSpan = spans[0];
      if (!firstSpan) {
        clear();
        return;
      }
      const lastSpan = spans.at(-1) ?? firstSpan;
      const anchor: PdfAnchor = {
        format: 'pdf',
        pageIndex: firstSpan.pageIndex,
        rects: firstSpan.rects,
        ...(spans.length > 1 ? { pageSpans: spans } : {}),
      };
      const nextSelection: ReaderSelection = {
        documentId,
        anchor,
        text: texts.join('\n'),
        imagePng: null,
        locationLabel: formatPdfLocationLabel(
          firstSpan.pageIndex,
          lastSpan.pageIndex,
          pageLabels,
          outlineNodes,
        ),
        sourceFileHash,
      };
      hasSelection.current = true;
      lastShiftRectRef.current = null;
      setCapture(null);
      setPinnedPages(spans.map((span) => span.pageIndex));
      publishSelection(nextSelection);
    };
    root.addEventListener('mousedown', onMouseDown);
    view.addEventListener('selectionchange', onChange);
    view.addEventListener('mouseup', onMouseUp);
    return () => {
      root.removeEventListener('mousedown', onMouseDown);
      view.removeEventListener('selectionchange', onChange);
      view.removeEventListener('mouseup', onMouseUp);
    };
  }, [
    isActive,
    documentId,
    sourceFileHash,
    publishSelection,
    dropSelection,
    capture,
    captureMode,
    engine,
    paged,
    rotation,
    pageLabels,
    outlineNodes,
  ]);

  const onCapture = useCallback(
    (pageIndex: number, canvas: HTMLCanvasElement, viewportRect: NormalizedRect) => {
      scrollRef.current?.ownerDocument.getSelection()?.removeAllRanges();
      hasSelection.current = true;
      const canonicalRect = unrotateNormalizedRect(viewportRect, rotation);
      setCapture({ pageIndex, rect: canonicalRect, highlightCount: highlights.length });
      setCaptureMode(false);
      const nextSelection: ReaderSelection = {
        documentId,
        anchor: { format: 'pdf', pageIndex, rects: [canonicalRect] },
        text: null,
        imagePng: cropCanvasToPng(canvas, viewportRect),
        locationLabel: formatPdfLocationLabel(pageIndex, pageIndex, pageLabels, outlineNodes),
        sourceFileHash,
      };
      publishSelection(nextSelection);
    },
    [
      documentId,
      sourceFileHash,
      highlights.length,
      publishSelection,
      outlineNodes,
      pageLabels,
      rotation,
    ],
  );

  const toggleCaptureMode = () => {
    if (!captureMode) {
      scrollRef.current?.ownerDocument.getSelection()?.removeAllRanges();
      dismissEmbeddedAnnotation();
    }
    if (capture) {
      setCapture(null);
      hasSelection.current = false;
      dropSelection(true);
    }
    setCaptureMode(!captureMode);
  };

  // Excerpting adds a highlight, which then replaces the box.
  const visibleCapture = capture?.highlightCount === highlights.length ? capture : null;

  // When printed page labels or outline sections finish loading while a selection or
  // capture is still live, recompute its locationLabel in place without losing the
  // original PNG, rectangle, or sourceFileHash (#125).
  useEffect(() => {
    if (!isActive || !hasSelection.current || canExcerpt === false) return;
    const current = activeSelectionRef.current;
    if (
      !current ||
      current.selection.documentId !== documentId ||
      current.selection.sourceFileHash !== sourceFileHash
    ) {
      return;
    }
    const anchor = asPdfAnchor(current.selection.anchor);
    if (!anchor) return;
    if (current.selection.imagePng !== null) {
      if (
        !visibleCapture ||
        visibleCapture.pageIndex !== anchor.pageIndex ||
        anchor.rects[0] !== visibleCapture.rect
      ) {
        return;
      }
    }
    const firstPage = anchor.pageSpans?.[0]?.pageIndex ?? anchor.pageIndex;
    const lastPage = anchor.pageSpans?.at(-1)?.pageIndex ?? anchor.pageIndex;
    const nextLabel = formatPdfLocationLabel(firstPage, lastPage, pageLabels, outlineNodes);
    if (nextLabel === current.selection.locationLabel) return;
    if (activeSelectionRef.current?.token !== current.token) return;
    const refreshed: ReaderSelection = {
      ...current.selection,
      locationLabel: nextLabel,
    };
    activeSelectionRef.current = { token: current.token, selection: refreshed };
    setActiveSelection(refreshed);
    onSelectionChange(refreshed);
  }, [
    isActive,
    canExcerpt,
    documentId,
    sourceFileHash,
    visibleCapture,
    pageLabels,
    outlineNodes,
    onSelectionChange,
  ]);

  /**
   * Moves the pane down to `offset`. A paged mode shows one row at a time, so the
   * only vertical travel it has is within the page itself; a continuous one asks
   * the virtualizer, which also decides which rows are rendered.
   */
  const scrollToOffset = useCallback(
    (offset: number) => {
      if (!paged) {
        virtualizer.scrollToOffset(offset);
        return;
      }
      const scroller = scrollRef.current;
      if (scroller) scroller.scrollTop = offset;
    },
    [paged, virtualizer],
  );

  /**
   * How far down the pane a point on a page sits. A paged mode's row is always at
   * the top, so only the fraction within the page moves; a continuous one adds the
   * row's own offset.
   */
  const offsetWithin = useCallback(
    (pageIndex: number, fraction: number) => {
      if (paged) return fraction * pageHeight(pageIndex);
      const rowIndex = rowOfPage(pageIndex);
      const [start] = virtualizer.getOffsetForIndex(rowIndex, 'start') ?? [0];
      return start + fraction * pageHeight(pageIndex);
    },
    [virtualizer, pageHeight, paged, rowOfPage],
  );

  const lastScrollTop = useRef(0);
  const programmaticScrollRef = useRef<{ pageIndex: number; scrollTop: number } | null>(null);
  /**
   * Where the reader is, as a page and fraction, kept current by every scroll.
   * When the pane's width changes (a sidebar opens, the window resizes) and fit
   * width rescales the pages, the view returns here rather than to a pixel
   * offset that now belongs to another part of the document.
   */
  const layoutAnchor = useRef<PdfReturnLocation | null>(null);
  /**
   * The page and fraction at the top of the view when it is scrolled to `scrollTop`,
   * preferring `pageIndex` when it shares the row there.
   */
  const locationAt = useCallback(
    (scrollTop: number, pageIndex: number): PdfReturnLocation => {
      if (paged) {
        const height = pageHeight(pageIndex);
        const fraction = height > 0 ? Math.min(Math.max(scrollTop / height, 0), 0.99) : 0;
        return { pageIndex, fraction };
      }
      const item = virtualizer.getVirtualItemForOffset(scrollTop);
      if (!item) return { pageIndex, fraction: 0 };
      const pages = pagesInRow(item.index);
      const topPage = pages.includes(pageIndex) ? pageIndex : (pages[0] ?? pageIndex);
      const height = pageHeight(topPage);
      const fraction =
        height > 0 ? Math.min(Math.max((scrollTop - item.start) / height, 0), 0.99) : 0;
      return { pageIndex: topPage, fraction };
    },
    [virtualizer, pageHeight, paged, pagesInRow],
  );
  const currentReturnLocation = useCallback((): PdfReturnLocation => {
    const scrollLeft = pendingScrollRef.current?.left ?? scrollRef.current?.scrollLeft ?? 0;
    if (
      programmaticScrollRef.current &&
      Math.abs(lastScrollTop.current - programmaticScrollRef.current.scrollTop) <= 2
    ) {
      // Where the viewer was sent, exactly; geometry may still be settling.
      const anchor = layoutAnchor.current;
      const { pageIndex } = programmaticScrollRef.current;
      return anchor?.pageIndex === pageIndex
        ? { ...anchor, scrollLeft }
        : { pageIndex, fraction: 0, scrollLeft };
    }
    return { ...locationAt(lastScrollTop.current, effectivePageIndex()), scrollLeft };
  }, [effectivePageIndex, locationAt]);

  const reportCursor = useCallback(() => {
    if (!restored.current) return;
    const loc = currentReturnLocation();
    const y = Math.round(loc.fraction * 1e4) / 1e4;
    const key = `${loc.pageIndex}:${y}`;
    if (key === lastReported.current) return;
    lastReported.current = key;
    onCursorChange({
      format: 'pdf',
      pageIndex: loc.pageIndex,
      rects: [{ x: 0, y, width: 1, height: CURSOR_RECT_HEIGHT }],
    });
  }, [currentReturnLocation, onCursorChange]);

  const pendingCursor = useRef<number | null>(null);
  const reportCursorRef = useRef(reportCursor);
  useEffect(() => {
    reportCursorRef.current = reportCursor;
  }, [reportCursor]);

  /** Reports the reading position once scrolling (or a pinch) has settled. */
  const scheduleCursorReport = useCallback(() => {
    if (pendingCursor.current !== null) window.clearTimeout(pendingCursor.current);
    pendingCursor.current = window.setTimeout(() => {
      pendingCursor.current = null;
      reportCursorRef.current();
    }, CURSOR_DEBOUNCE_MS);
  }, []);

  const cancelActiveCurl = useCallback(() => {
    pendingCurlRef.current = null;
    cancelCurlRef.current?.();
    cancelCurlRef.current = null;
    setTurning(false);
    if (stageRef.current) restoreStageSlots(stageRef.current);
    resetPaperCurl(null, turnShadowRef.current);
  }, []);

  const clearContinuousFade = useCallback(() => {
    pendingContinuousFadeRef.current = null;
    if (continuousFadeCleanupRafRef.current !== null) {
      window.cancelAnimationFrame(continuousFadeCleanupRafRef.current);
      continuousFadeCleanupRafRef.current = null;
    }
    const content = pageContentRef.current;
    if (!content) return;
    for (const row of content.querySelectorAll<HTMLElement>('[data-continuous-row]')) {
      cancelPageTurn(row);
    }
  }, []);

  const animateVisibleContinuousRows = useCallback(
    (
      scrollTop: number,
      viewportHeight: number,
      direction: TurnDirection,
      transition: PageTransition,
      animated: WeakSet<HTMLElement>,
    ) => {
      const content = pageContentRef.current;
      if (!content) return;
      for (const row of content.querySelectorAll<HTMLElement>('[data-continuous-row]')) {
        if (animated.has(row)) continue;
        const rowStart = Number(row.dataset.rowStart);
        const rowH = Number(row.dataset.rowHeight);
        const isVisible =
          Number.isFinite(rowStart) && Number.isFinite(rowH) && viewportHeight > 0
            ? rowStart + rowH > scrollTop && rowStart < scrollTop + viewportHeight
            : true;
        if (!isVisible) continue;
        animated.add(row);
        animatePageTurn(row, direction, transition);
      }
    },
    [],
  );

  /**
   * Moves the reader to `pageIndex` at `offset`, and makes that the position every
   * later report and layout change returns to.
   */
  const scrollToPageOffset = useCallback(
    (
      pageIndex: number,
      offset: number,
      options?: { preserveCurl?: boolean; scrollLeft?: number },
    ) => {
      pendingScrollRef.current = null;
      // A jump the reader asked for wins over a turn still sliding to its own page:
      // its completion would otherwise land on the page this one is leaving.
      cancelActiveSlide();
      clearContinuousFade();
      if (!options?.preserveCurl) cancelActiveCurl();
      const targetRow = rowOfPage(pageIndex);
      const rowChangingInPaged = paged && targetRow !== renderedRowRef.current;
      setCurrentPageIndex(pageIndex);
      programmaticScrollRef.current = { pageIndex, scrollTop: offset };
      scrollToOffset(offset);
      const scroller = scrollRef.current;
      if (options?.scrollLeft !== undefined && scroller) {
        scroller.scrollLeft = options.scrollLeft;
      }
      if (rowChangingInPaged) {
        // In paged mode, the DOM still holds the outgoing spread's scroll extent
        // until React commits `currentRow`, so the browser may clamp the writes
        // above against the outgoing height/width. Re-apply both axes together
        // once the destination spread has committed (#220, #226).
        pendingScrollRef.current = {
          row: targetRow,
          pageIndex,
          top: offset,
          ...(options?.scrollLeft !== undefined ? { left: options.scrollLeft } : {}),
        };
        lastScrollTop.current = offset;
      } else {
        const actualScrollTop = scroller?.scrollTop ?? offset;
        lastScrollTop.current = actualScrollTop;
        programmaticScrollRef.current = { pageIndex, scrollTop: actualScrollTop };
        if (!paged && options?.scrollLeft !== undefined && scroller) {
          // In continuous mode, an unmounted wide page has not yet expanded the
          // virtualized column's `innerMinWidth`, so the synchronous write above
          // is clamped against the outgoing viewport width. Re-apply `scrollLeft`
          // once the target row mounts and the column reflects its width (#226).
          const expectedMinWidth = Math.ceil(rowWidth(targetRow) + SIDE_PADDING_PX * 2);
          const rowMounted = Boolean(
            scroller.querySelector(`[data-continuous-row="${targetRow}"]`),
          );
          if (
            !rowMounted ||
            (Math.abs(scroller.scrollLeft - options.scrollLeft) > 1 &&
              scroller.scrollWidth < expectedMinWidth - 1)
          ) {
            pendingScrollRef.current = {
              row: targetRow,
              pageIndex,
              left: options.scrollLeft,
            };
          }
        }
      }
      const height = pageHeight(pageIndex);
      const fraction = height > 0 ? (offset - offsetWithin(pageIndex, 0)) / height : 0;
      layoutAnchor.current = { pageIndex, fraction: Math.min(Math.max(fraction, 0), 0.99) };
      // A paged mode never scrolls vertically between rows, so the scroll event
      // that normally reports the position never fires and the turn would not be
      // saved. Report it here instead, debounced like any other move.
      scheduleCursorReport();
    },
    [
      cancelActiveCurl,
      cancelActiveSlide,
      clearContinuousFade,
      offsetWithin,
      pageHeight,
      paged,
      rowOfPage,
      rowWidth,
      scheduleCursorReport,
      scrollToOffset,
      setCurrentPageIndex,
    ],
  );

  const currentScale = scaleOf(currentPageIndex);
  const zoomPercent = Math.round(currentScale * 100);

  const applyZoom = useCallback(
    (nextMode: PdfZoomMode, nextScale?: number) => {
      pendingScrollRef.current = null;
      settleActiveSlide();
      scrubbingRef.current = false;
      pendingZoomTarget.current = currentReturnLocation();
      setZoomMode(nextMode);
      if (nextScale !== undefined) setCustomScale(clampZoomScale(nextScale));
    },
    [currentReturnLocation, settleActiveSlide],
  );

  const stepZoom = useCallback(
    (direction: 1 | -1) => {
      const next =
        direction > 0
          ? Math.floor(currentScale / ZOOM_STEP + 1e-4) * ZOOM_STEP + ZOOM_STEP
          : Math.ceil(currentScale / ZOOM_STEP - 1e-4) * ZOOM_STEP - ZOOM_STEP;
      applyZoom('custom', next);
    },
    [applyZoom, currentScale],
  );

  const commitPinch = useCallback(
    ({ ratio, origin, pointer }: PinchZoomCommit): boolean => {
      const scroller = scrollRef.current;
      const nextScale = clampZoomScale(currentScale * ratio);
      // Nothing will re-render, so the hook drops the preview itself.
      if (!scroller || (zoomMode === 'custom' && nextScale === customScale)) return false;
      // The point now under the pointer, in the content as it is laid out before release.
      const seen = { x: scroller.scrollLeft + pointer.x, y: scroller.scrollTop + pointer.y };
      const point = unscalePoint(seen, origin, ratio);
      const item = paged
        ? null
        : (virtualizer.getVirtualItemForOffset(point.y) ??
          virtualizer.getVirtualItems().find((row) => row.index === rowOfPage(currentPageIndex)));
      const rowIndex = item ? item.index : rowOfPage(currentPageIndex);
      const pages = pagesInRow(rowIndex);
      const { slot, fraction: fractionX } = locateInRow(
        point.x,
        rowLeft(rowIndex),
        pages.map((p) => pageWidth(p)),
        PAGE_GAP_PX,
      );
      const pageIndex = pages[slot] ?? currentPageIndex;
      const height = pageHeight(pageIndex);
      const fractionY =
        height > 0 ? Math.min(1, Math.max(0, (point.y - (item?.start ?? 0)) / height)) : 0;
      pendingScrollRef.current = null;
      pendingZoomTarget.current = null;
      pendingPointerAnchor.current = { pageIndex, fractionX, fractionY, pointer };
      // One render at the new scale and page: the content's minimum width, which
      // the scroll left set on release must fit in, already allows for its row.
      setCurrentPageIndex(pageIndex);
      setZoomMode('custom');
      setCustomScale(nextScale);
      return true;
    },
    [
      currentPageIndex,
      currentScale,
      customScale,
      pageHeight,
      pageWidth,
      paged,
      pagesInRow,
      rowLeft,
      rowOfPage,
      setCurrentPageIndex,
      virtualizer,
      zoomMode,
    ],
  );
  const { clearPreview: clearPinchPreview } = usePinchZoom({
    enabled: isActive,
    scrollRef,
    contentRef: pageContentRef,
    baseScale: currentScale,
    layoutKey: [zoomMode, customScale, displayMode, rotation, coverPageAlone].join(' '),
    onCommit: commitPinch,
  });
  // The re-layout below reads these only when a pinch ends, so it takes the latest
  // without re-running (and re-measuring) each time the current page changes.
  const rowGeometry = useRef({ rowOfPage, pagesInRow, rowLeft, pageWidth, locationAt });
  useLayoutEffect(() => {
    rowGeometry.current = { rowOfPage, pagesInRow, rowLeft, pageWidth, locationAt };
  });

  const applyDisplayMode = useCallback(
    (nextMode: PdfDisplayMode) => {
      if (nextMode === displayMode) return;
      pendingScrollRef.current = null;
      settleActiveSlide();
      scrubbingRef.current = false;
      pendingZoomTarget.current = currentReturnLocation();
      setDisplayMode(nextMode);
    },
    [currentReturnLocation, displayMode, settleActiveSlide],
  );

  const toggleCoverPageAlone = useCallback(() => {
    pendingScrollRef.current = null;
    settleActiveSlide();
    scrubbingRef.current = false;
    pendingZoomTarget.current = currentReturnLocation();
    setCoverPageAlone((alone) => !alone);
  }, [currentReturnLocation, settleActiveSlide]);

  const rotateBy = useCallback(
    (degrees: 90 | -90) => {
      pendingScrollRef.current = null;
      settleActiveSlide();
      scrubbingRef.current = false;
      pendingZoomTarget.current = currentReturnLocation();
      setRotation((prev) => ((prev + degrees + 360) % 360) as PdfRotation);
    },
    [currentReturnLocation, settleActiveSlide],
  );
  const rotateClockwise = useCallback(() => rotateBy(90), [rotateBy]);

  const handlePageAnnotationsLoaded = useCallback(
    (_pageIndex: number, loaded: PdfPageAnnotations) => {
      if (loaded.unsupportedSubtypes.length === 0) return;
      setUnsupportedSubtypes((prev) => {
        const merged = new Set([...prev, ...loaded.unsupportedSubtypes]);
        if (merged.size === prev.length) return prev;
        return [...merged].sort();
      });
    },
    [],
  );

  const embeddedAnnotationContext = `${isActive}|${currentPageIndex}|${displayMode}|${zoomMode}|${customScale}|${rotation}|${coverPageAlone}|${captureMode}|${width}|${height}`;
  const [embeddedAnnotationTarget, setEmbeddedAnnotationTarget] =
    useState<EmbeddedAnnotationTarget | null>(null);
  const [seenEmbeddedContext, setSeenEmbeddedContext] = useState(embeddedAnnotationContext);
  // Follow the same context lifecycle as LinkPeek: clear during render when rotating,
  // zooming, turning pages, changing layout/tab, or entering capture mode so a stale card never paints.
  if (seenEmbeddedContext !== embeddedAnnotationContext) {
    setSeenEmbeddedContext(embeddedAnnotationContext);
    setEmbeddedAnnotationTarget(null);
  }
  const embeddedHoverTimerRef = useRef<number | null>(null);

  const clearEmbeddedHoverTimer = useCallback(() => {
    if (embeddedHoverTimerRef.current !== null) {
      window.clearTimeout(embeddedHoverTimerRef.current);
      embeddedHoverTimerRef.current = null;
    }
  }, []);

  useLayoutEffect(() => {
    clearEmbeddedHoverTimer();
  }, [clearEmbeddedHoverTimer, embeddedAnnotationContext]);

  const dismissEmbeddedAnnotation = useCallback(() => {
    clearEmbeddedHoverTimer();
    setEmbeddedAnnotationTarget(null);
  }, [clearEmbeddedHoverTimer]);

  const hoverEmbeddedAnnotation = useCallback(
    (
      key: string,
      annotations: readonly PdfEmbeddedAnnotation[],
      rect: ViewportRect,
      triggerElement: HTMLButtonElement,
    ) => {
      clearEmbeddedHoverTimer();
      setEmbeddedAnnotationTarget((current) => {
        if (current?.pinned && current.key !== key) return current;
        if (current?.pinned && current.key === key) return current;
        return { key, annotations, rect, triggerElement, pinned: false };
      });
    },
    [clearEmbeddedHoverTimer],
  );

  const scheduleHideEmbeddedAnnotation = useCallback(() => {
    clearEmbeddedHoverTimer();
    embeddedHoverTimerRef.current = window.setTimeout(() => {
      embeddedHoverTimerRef.current = null;
      setEmbeddedAnnotationTarget((current) => (current?.pinned ? current : null));
    }, 120);
  }, [clearEmbeddedHoverTimer]);

  const toggleEmbeddedAnnotation = useCallback(
    (
      key: string,
      annotations: readonly PdfEmbeddedAnnotation[],
      rect: ViewportRect,
      triggerElement: HTMLButtonElement,
    ) => {
      clearEmbeddedHoverTimer();
      setEmbeddedAnnotationTarget((current) =>
        current?.pinned && current.key === key
          ? null
          : { key, annotations, rect, triggerElement, pinned: true },
      );
    },
    [clearEmbeddedHoverTimer],
  );

  useEffect(() => clearEmbeddedHoverTimer, [clearEmbeddedHoverTimer]);

  const [observedPageText, setObservedPageText] = useState<{
    engine: PdfDocumentHandle;
    pages: ReadonlyMap<number, PdfPageTextObservation>;
  }>(() => ({ engine, pages: new Map() }));
  const [dismissedNoTextHash, setDismissedNoTextHash] = useState<string | null>(null);
  const observedPages =
    observedPageText.engine === engine ? observedPageText.pages : EMPTY_OBSERVED_PAGE_TEXT;

  const recordPageTextBatch = useCallback(
    (entries: readonly (readonly [number, PdfPageTextObservation])[]) => {
      if (entries.length === 0) return;
      setObservedPageText((prev) => {
        const base = prev.engine === engine ? prev.pages : EMPTY_OBSERVED_PAGE_TEXT;
        let next: Map<number, PdfPageTextObservation> | null = null;
        for (const [pageIndex, status] of entries) {
          if (base.get(pageIndex) === status && (!next || next.get(pageIndex) === status)) {
            continue;
          }
          if (!next) next = new Map(base);
          next.set(pageIndex, status);
        }
        return next ? { engine, pages: next } : prev;
      });
    },
    [engine],
  );

  const handlePageTextLayerLoaded = useCallback(
    (pageIndex: number, hasText: boolean) => {
      recordPageTextBatch([[pageIndex, hasText ? 'text' : 'no-text']]);
    },
    [recordPageTextBatch],
  );

  const hasAnyObservedText = useMemo(() => {
    for (const status of observedPages.values()) {
      if (status === 'text') return true;
    }
    return false;
  }, [observedPages]);

  const canProbeText = Boolean(engine.getPageSearchText ?? engine.getPageText);
  // Only probe leading sample pages after a rendered page turns out empty, so normal
  // text PDFs pay zero extra getTextContent calls on open (#216).
  useEffect(() => {
    if (observedPages.size === 0 || hasAnyObservedText || !canProbeText) return;
    const readProbeText = engine.getPageSearchText ?? engine.getPageText;
    if (!readProbeText) return;
    const missing = unprobedSamplePages(engine.pageCount, observedPages);
    if (missing.length === 0) return;
    let cancelled = false;
    void (async () => {
      const batch: [number, PdfPageTextObservation][] = [];
      for (const pageIndex of missing) {
        if (cancelled) return;
        try {
          const pageText = await readProbeText(pageIndex);
          if (cancelled) return;
          const hasText = pdfPageHasText(pageText);
          batch.push([pageIndex, hasText ? 'text' : 'no-text']);
          if (hasText) break;
        } catch {
          // Leave unreadable pages as unknown so we never overstate full-document emptiness.
          batch.push([pageIndex, 'unknown']);
        }
      }
      if (!cancelled && batch.length > 0) {
        recordPageTextBatch(batch);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [canProbeText, engine, hasAnyObservedText, observedPages, recordPageTextBatch]);

  const noTextNoticeScope =
    dismissedNoTextHash === sourceFileHash
      ? 'none'
      : getNoTextPdfNoticeScope(engine.pageCount, observedPages, canProbeText);

  const startCaptureArea = useCallback(() => {
    scrollRef.current?.ownerDocument.getSelection()?.removeAllRanges();
    dismissEmbeddedAnnotation();
    setDismissedNoTextHash(sourceFileHash);
    setCapture((current) => {
      if (current) {
        hasSelection.current = false;
        dropSelection(true);
      }
      return null;
    });
    setCaptureMode(true);
  }, [dismissEmbeddedAnnotation, dropSelection, sourceFileHash]);

  const [dockedAnnotationsByPage, setDockedAnnotationsByPage] = useState<{
    engine: PdfDocumentHandle;
    pages: ReadonlyMap<number, readonly EmbeddedAnnotationTriggerGroup[]>;
  }>(() => ({ engine, pages: new Map() }));
  const dockedPages =
    dockedAnnotationsByPage.engine === engine
      ? dockedAnnotationsByPage.pages
      : EMPTY_DOCKED_BY_PAGE;

  const handlePageDockedAnnotationsChange = useCallback(
    (pageIndex: number, groups: readonly EmbeddedAnnotationTriggerGroup[]) => {
      setDockedAnnotationsByPage((prev) => {
        const base = prev.engine === engine ? prev.pages : EMPTY_DOCKED_BY_PAGE;
        const existing = base.get(pageIndex);
        const same =
          existing !== undefined &&
          existing.length === groups.length &&
          existing.every((entry, idx) => entry.key === groups[idx]?.key);
        if (groups.length === 0 && existing === undefined) return prev;
        if (same) return prev;
        const next = new Map(base);
        if (groups.length === 0) next.delete(pageIndex);
        else next.set(pageIndex, groups);
        return { engine, pages: next };
      });
    },
    [engine],
  );

  const visibleDockedTriggers = useMemo(() => {
    if (dockedPages.size === 0) return [];
    const activePages = pagesInRow(currentRow);
    const items: { pageIndex: number; group: EmbeddedAnnotationTriggerGroup }[] = [];
    for (const pageIndex of activePages) {
      const groups = dockedPages.get(pageIndex);
      if (!groups) continue;
      for (const group of groups) items.push({ pageIndex, group });
    }
    return items;
  }, [currentRow, dockedPages, pagesInRow]);

  const visibleEmbeddedAnnotationTarget =
    seenEmbeddedContext === embeddedAnnotationContext ? embeddedAnnotationTarget : null;

  // Page heights are computed rather than measured, so a change must be pushed in
  // before anything below reads an offset.
  const anchoredWidth = useRef(contentWidth);
  useLayoutEffect(() => {
    virtualizer.measure();
    const widthChanged = anchoredWidth.current !== contentWidth;
    anchoredWidth.current = contentWidth;
    const anchor = pendingPointerAnchor.current;
    if (anchor) {
      pendingPointerAnchor.current = null;
      pendingZoomTarget.current = null;
      const { rowOfPage, pagesInRow, rowLeft, pageWidth, locationAt } = rowGeometry.current;
      const rowIndex = rowOfPage(anchor.pageIndex);
      const pages = pagesInRow(rowIndex);
      const lefts = pageLefts(
        rowLeft(rowIndex),
        pages.map((p) => pageWidth(p)),
        PAGE_GAP_PX,
      );
      const slot = Math.max(0, pages.indexOf(anchor.pageIndex));
      const content = {
        x: (lefts[slot] ?? SIDE_PADDING_PX) + anchor.fractionX * pageWidth(anchor.pageIndex),
        y: offsetWithin(anchor.pageIndex, anchor.fractionY),
      };
      const next = anchoredScroll(content, anchor.pointer);
      scrollToOffset(next.top);
      const scroller = scrollRef.current;
      if (scroller) scroller.scrollLeft = next.left;
      // Zooming out near the end asks for more than the browser can scroll, and its
      // scroll event comes a frame later, or never when the top does not move. So
      // record where the view really is now, as a scroll would, and report it.
      const top = scroller?.scrollTop ?? next.top;
      lastScrollTop.current = top;
      programmaticScrollRef.current = null;
      layoutAnchor.current = locationAt(top, anchor.pageIndex);
      scheduleCursorReport();
      // The pages are laid out at the new scale now, so the preview gives way to them
      // in the same frame; each canvas redraws sharp as its render completes.
      clearPinchPreview();
      return;
    }
    const target =
      pendingZoomTarget.current ?? (widthChanged && restored.current ? layoutAnchor.current : null);
    if (target) {
      pendingZoomTarget.current = null;
      const nextTop = offsetWithin(target.pageIndex, target.fraction);
      lastScrollTop.current = nextTop;
      setCurrentPageIndex(target.pageIndex);
      scrollToOffset(nextTop);
    }
  }, [
    virtualizer,
    sizes,
    contentWidth,
    availableHeight,
    zoomMode,
    customScale,
    displayMode,
    coverPageAlone,
    rotation,
    offsetWithin,
    scrollToOffset,
    clearPinchPreview,
    scheduleCursorReport,
    setCurrentPageIndex,
  ]);

  useLayoutEffect(() => {
    if (restored.current || !initialCursor || width === 0) return;
    const pageIndex = initialCursor.pageIndex;
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= engine.pageCount) {
      restored.current = true;
      return;
    }
    if (sizes.length <= pageIndex) return;
    setCurrentPageIndex(pageIndex);
    const rawY = initialCursor.rects[0]?.y ?? 0;
    const safeY = Number.isFinite(rawY) ? Math.min(Math.max(rawY, 0), 1) : 0;
    const nextTop = offsetWithin(pageIndex, safeY);
    scrollToOffset(nextTop);
    lastScrollTop.current = scrollRef.current?.scrollTop ?? nextTop;
    restored.current = true;
  }, [engine, initialCursor, offsetWithin, scrollToOffset, setCurrentPageIndex, sizes, width]);

  // ---- Reporting the reading position --------------------------------------

  const navigateToPage = useCallback(
    (targetPageIndex: number, targetFraction = 0): boolean => {
      if (targetPageIndex < 0 || targetPageIndex >= engine.pageCount) return false;
      const previous = currentReturnLocation();
      const moved =
        previous.pageIndex !== targetPageIndex ||
        Math.abs(previous.fraction - targetFraction) > 0.05;
      if (moved) {
        pushHistory(previous);
      }
      scrollToPageOffset(targetPageIndex, offsetWithin(targetPageIndex, targetFraction));
      return moved;
    },
    [pushHistory, engine.pageCount, currentReturnLocation, offsetWithin, scrollToPageOffset],
  );

  const navigateToInternalLink = useCallback(
    (link: PdfInternalLink) => {
      const origin = currentPageIndex + 1;
      if (navigateToPage(link.targetPageIndex, link.targetFraction ?? 0)) {
        offerBackChip(`Back to page ${origin}`);
      }
    },
    [currentPageIndex, navigateToPage, offerBackChip],
  );

  /** A footnote or external URI card shown beside its link (#49, #236). */
  // Turning the page, zooming, rotating or changing the layout can move the marker
  // without a scroll event, and a background tab must not keep its card (or its Esc).
  type PdfLinkCard =
    | (LinkPeekTarget & { kind: 'internal'; link: PdfInternalLink })
    | (LinkPeekTarget & {
        kind: 'external';
        url: string;
        triggerElement: HTMLButtonElement;
      });
  const {
    peek: linkPeek,
    begin: beginLinkPeek,
    dismiss: dismissLinkPeek,
  } = useLinkPeek<PdfLinkCard>(
    `${isActive}|${currentPageIndex}|${displayMode}|${zoomMode}|${customScale}|${rotation}`,
  );
  // A link whose own text is a note marker, with a point destination, shows the text
  // there first. Anything else, or a page with no text, jumps as before.
  const activateInternalLink = useCallback(
    (link: PdfInternalLink, pageIndex: number, rect: ViewportRect) => {
      const request = beginLinkPeek();
      const fraction = link.targetFraction;
      const getPageText = engine.getPageText?.bind(engine);
      if (fraction === undefined || !getPageText) {
        request.finish(null);
        navigateToInternalLink(link);
        return;
      }
      void (async () => {
        const label = linkLabel(await getPageText(pageIndex), link.rect);
        if (!isNoteMarker(label)) return '';
        return textNearDestination(await getPageText(link.targetPageIndex), fraction);
      })()
        .catch(() => '')
        .then((text) => {
          if (!request.finish(text ? { kind: 'internal', text, rect, link } : null)) return;
          if (!text) navigateToInternalLink(link);
        });
    },
    [beginLinkPeek, engine, navigateToInternalLink],
  );

  const activateExternalLink = useCallback(
    (url: string, rect: ViewportRect, triggerElement: HTMLButtonElement) => {
      if (linkPeek?.kind === 'external' && linkPeek.triggerElement === triggerElement) {
        dismissLinkPeek();
        return;
      }
      beginLinkPeek().finish({
        kind: 'external',
        text: url,
        url,
        rect,
        triggerElement,
      });
    },
    [beginLinkPeek, dismissLinkPeek, linkPeek],
  );

  const handleReturnBack = () => {
    backChip.dismiss();
    const target = history.goBack(currentReturnLocation());
    if (target) {
      scrollToPageOffset(
        target.pageIndex,
        offsetWithin(target.pageIndex, target.fraction),
        target.scrollLeft !== undefined ? { scrollLeft: target.scrollLeft } : undefined,
      );
    }
  };

  const handleForward = () => {
    backChip.dismiss();
    const target = history.goForward(currentReturnLocation());
    if (target) {
      scrollToPageOffset(
        target.pageIndex,
        offsetWithin(target.pageIndex, target.fraction),
        target.scrollLeft !== undefined ? { scrollLeft: target.scrollLeft } : undefined,
      );
    }
  };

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
    engine: PdfDocumentHandle | null;
    statuses: Map<string, AnchorVerificationStatus>;
    suggestions: Map<string, ReanchorSuggestion | null>;
  }>({
    engine: null,
    statuses: new Map(),
    suggestions: new Map(),
  });
  const hasReportedVerificationRef = useRef(false);
  const [pdfVerificationState, setPdfVerificationState] = useState<{
    key: string;
    statuses: ReadonlyMap<string, AnchorVerificationStatus>;
    suggestions: ReadonlyMap<string, ReanchorSuggestion | null>;
  }>({
    key: '',
    statuses: new Map(),
    suggestions: new Map(),
  });

  useEffect(() => {
    const { annotations: itemsToVerify, bookmarks: bookmarksToVerify } = crossHashItemsRef.current;
    if (itemsToVerify.length === 0 && bookmarksToVerify.length === 0) {
      if (hasReportedVerificationRef.current) {
        hasReportedVerificationRef.current = false;
        setPdfVerificationState({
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
    if (cache.engine !== engine) {
      cache.engine = engine;
      cache.statuses.clear();
      cache.suggestions.clear();
    }

    let cancelled = false;
    const pageTextCache = new Map<number, Promise<PdfPageText | null>>();
    const getPageTextCached = (pageIndex: number): Promise<PdfPageText | null> => {
      if (!engine.getPageText || pageIndex < 0 || pageIndex >= engine.pageCount) {
        return Promise.resolve(null);
      }
      let pending = pageTextCache.get(pageIndex);
      if (!pending) {
        pending = engine.getPageText(pageIndex).catch(() => null);
        pageTextCache.set(pageIndex, pending);
      }
      return pending;
    };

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
          status = await verifyPdfAnnotation(engine, sourceFileHash, annotation, getPageTextCached);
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
        const status = verifyPdfBookmark(sourceFileHash, bookmark);
        if (status === 'needs_review') mismatchedBookmarkIds.push(bookmark.id);
        else if (status === 'matched') matchedBookmarkIds.push(bookmark.id);
      }

      if (cancelled) return;
      hasReportedVerificationRef.current = true;
      setPdfVerificationState({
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

      // Compute optional re-anchor suggestions for uncached mismatched text annotations
      // without blocking verification or clearing already-computed suggestions (#181).
      const suggestions = new Map<string, ReanchorSuggestion | null>(cachedSuggestions);
      let computedAny = false;
      for (const annotation of itemsToVerify) {
        if (cancelled) return;
        const signature = annotationVerifySignature(annotation);
        if (statuses.get(signature) !== 'needs_review') continue;
        if (cache.suggestions.has(signature)) continue;
        const pdfAnchor = asPdfAnchor(annotation.anchor);
        if (!pdfAnchor) {
          cache.suggestions.set(signature, null);
          continue;
        }
        const suggestion = await findPdfReanchorSuggestion(
          engine,
          pdfAnchor,
          annotation.excerptText,
          getPageTextCached,
          (pageIndex) => `Page ${pageIndex + 1}`,
          () => cancelled,
        );
        if (cancelled) return;
        cache.suggestions.set(signature, suggestion);
        suggestions.set(signature, suggestion);
        computedAny = true;
      }
      if (!cancelled && computedAny) {
        setPdfVerificationState((current) =>
          current.key === verificationKey
            ? { ...current, suggestions: new Map(suggestions) }
            : current,
        );
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [engine, documentId, sourceFileHash, verificationKey, onAnchorVerificationChange]);

  const pdfVerificationSettled =
    (crossHashAnnotations.length === 0 && crossHashBookmarks.length === 0) ||
    pdfVerificationState.key === verificationKey;

  const annotationStatusOf = useCallback(
    (annotation: Annotation): AnchorVerificationStatus => {
      if (!needsHashVerification(annotation.sourceFileHash, sourceFileHash)) return 'matched';
      return pdfVerificationState.statuses.get(annotationVerifySignature(annotation)) ?? 'checking';
    },
    [pdfVerificationState, sourceFileHash],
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
        (bookmark) => verifyPdfBookmark(sourceFileHash, bookmark) === 'needs_review',
      ).length,
    [bookmarks, sourceFileHash],
  );

  const navigateToBookmark = useCallback(
    (bookmark: Bookmark) => {
      if (verifyPdfBookmark(sourceFileHash, bookmark) === 'needs_review') {
        setPassageChangedNotice({ message: BOOKMARK_CHANGED_MESSAGE, targetTab: 'bookmarks' });
        return;
      }
      const pdfAnchor = asPdfAnchor(bookmark.anchor);
      if (!pdfAnchor || pdfAnchor.pageIndex < 0 || pdfAnchor.pageIndex >= engine.pageCount) {
        setMissedJump(true);
        return;
      }
      setMissedJump(false);
      setPassageChangedNotice(null);
      const targetFraction = pdfAnchor.rects[0]?.y ?? 0;
      const previous = currentReturnLocation();
      if (
        previous.pageIndex !== pdfAnchor.pageIndex ||
        Math.abs(previous.fraction - targetFraction) > 0.02
      ) {
        pushHistory(previous);
      }
      scrollToPageOffset(pdfAnchor.pageIndex, offsetWithin(pdfAnchor.pageIndex, targetFraction));
    },
    [
      sourceFileHash,
      pushHistory,
      currentReturnLocation,
      engine.pageCount,
      offsetWithin,
      scrollToPageOffset,
    ],
  );

  const bookmarksController = useBookmarksController<'pdf'>({
    documentId,
    documentFileHash: sourceFileHash,
    bookmarks,
    onAddBookmark,
    onRemoveBookmark,
    onRestoreBookmark,
    getCurrentLocation: () => {
      const loc = currentReturnLocation();
      const y = Math.round(loc.fraction * 1e4) / 1e4;
      return {
        anchor: {
          format: 'pdf',
          pageIndex: loc.pageIndex,
          rects: [{ x: 0, y, width: 1, height: CURSOR_RECT_HEIGHT }],
        },
        label: `Page ${loc.pageIndex + 1}`,
      };
    },
    isActiveBookmark: (bookmark) => {
      const pdfAnchor = asPdfAnchor(bookmark.anchor);
      return pdfAnchor !== null && pdfAnchor.pageIndex === currentPageIndex;
    },
    isStaleBookmark: (bookmark) => {
      if (verifyPdfBookmark(sourceFileHash, bookmark) === 'needs_review') return false;
      const pdfAnchor = asPdfAnchor(bookmark.anchor);
      return (
        pdfAnchor === null || pdfAnchor.pageIndex < 0 || pdfAnchor.pageIndex >= engine.pageCount
      );
    },
    isNeedsReviewBookmark: (bookmark) =>
      verifyPdfBookmark(sourceFileHash, bookmark) === 'needs_review',
    onSelectBookmark: navigateToBookmark,
  });

  const submitPageInput = () => {
    const target = resolvePageInput(pageInput, pageLabels, engine.pageCount, currentPageIndex);
    if (target === null) {
      setPageInputInvalid(true);
      return;
    }
    setPageInputInvalid(false);
    // The label is what the box shows, even when a physical page was typed.
    setPageInput(pageLabelOf(pageLabels, target));
    navigateToPage(target);
    // As the Go To box in the other readers: the page takes the keyboard back.
    focusPage(true);
  };

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const prevScrollTop = lastScrollTop.current;
    const nextScrollTop = event.currentTarget.scrollTop;
    lastScrollTop.current = nextScrollTop;
    const isProgrammatic =
      programmaticScrollRef.current !== null &&
      Math.abs(nextScrollTop - programmaticScrollRef.current.scrollTop) <= 2;
    // A programmatic scroll already recorded its exact target.
    if (!isProgrammatic) {
      pendingScrollRef.current = null;
      if (paged && Math.abs(nextScrollTop - prevScrollTop) > 0.5) {
        lastScrollStreamAtRef.current = Date.now();
      }
      if (!paged) clearContinuousFade();
      layoutAnchor.current = currentReturnLocation();
    }
    if (
      programmaticScrollRef.current &&
      Math.abs(nextScrollTop - programmaticScrollRef.current.scrollTop) <= 2
    ) {
      if (programmaticScrollRef.current.pageIndex !== currentPageIndex) {
        setCurrentPageIndex(programmaticScrollRef.current.pageIndex);
      }
    } else {
      programmaticScrollRef.current = null;
      if (!paged) {
        const item = virtualizer.getVirtualItemForOffset(nextScrollTop);
        if (item) {
          const pages = pagesInRow(item.index);
          const firstPage = pages[0];
          if (firstPage !== undefined && !pages.includes(currentPageIndex)) {
            setCurrentPageIndex(firstPage);
          }
        }
      }
    }
    scheduleCursorReport();
  };

  useEffect(
    () => () => {
      if (pendingCursor.current === null) return;
      window.clearTimeout(pendingCursor.current);
      reportCursorRef.current();
    },
    [],
  );

  // ---- Jumping -------------------------------------------------------------

  const jumpAnnotation = jumpRequest
    ? (annotations ?? []).find((candidate) => candidate.id === jumpRequest.annotationId)
    : undefined;
  const jumpBookmark =
    jumpRequest && !jumpAnnotation
      ? (bookmarks ?? []).find((candidate) => candidate.id === jumpRequest.annotationId)
      : undefined;
  // Derive both verification status and target coordinates from the same current record
  // snapshot so a concurrent re-anchor never validates new state against stale jump coordinates (#181).
  const jumpAnchor = asPdfAnchor(
    jumpAnnotation?.anchor ?? jumpBookmark?.anchor ?? jumpRequest?.anchor,
  );
  const jumpNonce = jumpRequest?.nonce ?? null;
  const jumpStatus = jumpRequest
    ? jumpAnnotation
      ? annotationStatusOf(jumpAnnotation)
      : jumpBookmark
        ? verifyPdfBookmark(sourceFileHash, jumpBookmark)
        : 'matched'
    : 'matched';
  const jumpIsBookmark = jumpBookmark !== undefined;
  const jumpExists =
    jumpStatus === 'matched' && jumpAnchor !== null && jumpAnchor.pageIndex < engine.pageCount;
  const jumpReady = jumpExists && sizes.length > jumpAnchor.pageIndex && width > 0;
  const [searchPulsing, setSearchPulsing] = useState(false);
  const searchPulseTimerRef = useRef<number | null>(null);
  const [annotationPulsingId, setAnnotationPulsingId] = useState<string | null>(null);
  const annotationPulseTimerRef = useRef<number | null>(null);

  const horizontalBounds = useCallback(
    (pageIndex: number, minX: number, maxRight: number): { left: number; right: number } => {
      const rowIndex = rowOfPage(pageIndex);
      const pages = pagesInRow(rowIndex);
      let pageLeft = rowLeft(rowIndex);
      for (const page of pages) {
        if (page === pageIndex) break;
        pageLeft += pageWidth(page) + PAGE_GAP_PX;
      }
      const pw = pageWidth(pageIndex);
      return {
        left: pageLeft + minX * pw,
        right: pageLeft + maxRight * pw,
      };
    },
    [pageWidth, pagesInRow, rowLeft, rowOfPage],
  );

  const horizontalScrollTarget = useCallback(
    (pageIndex: number, bounds: NormalizedBounds): number | undefined => {
      const scroller = scrollRef.current;
      if (!scroller) return undefined;
      const targetRow = rowOfPage(pageIndex);
      const overflowsHorizontally =
        rowWidth(targetRow) > contentWidth + 1 || scroller.scrollWidth > scroller.clientWidth + 1;
      if (!overflowsHorizontally) return undefined;
      const { left, right } = horizontalBounds(pageIndex, bounds.minX, bounds.maxRight);
      const viewWidth = scroller.clientWidth;
      if (viewWidth <= 0) return undefined;
      if (left >= scroller.scrollLeft && right <= scroller.scrollLeft + viewWidth) {
        return undefined;
      }
      const targetWidth = right - left;
      return targetWidth <= viewWidth
        ? Math.max(0, (left + right - viewWidth) / 2)
        : Math.max(0, left - SIDE_PADDING_PX);
    },
    [contentWidth, horizontalBounds, rowOfPage, rowWidth],
  );

  const navigateToAnnotation = useCallback(
    (annotation: Annotation) => {
      const status = annotationStatusOf(annotation);
      if (status === 'checking') return;
      if (status === 'needs_review') {
        setPassageChangedNotice({ message: PASSAGE_CHANGED_MESSAGE, targetTab: 'notes' });
        return;
      }
      const pdfAnchor = asPdfAnchor(annotation.anchor);
      if (!pdfAnchor || pdfAnchor.pageIndex < 0 || pdfAnchor.pageIndex >= engine.pageCount) {
        setMissedJump(true);
        return;
      }
      setMissedJump(false);
      setPassageChangedNotice(null);
      const rotatedBounds = rotatedRectBounds(pdfAnchor.rects, rotation);
      const targetFraction = rotatedBounds?.minY ?? 0;
      const targetScrollLeft = rotatedBounds
        ? horizontalScrollTarget(pdfAnchor.pageIndex, rotatedBounds)
        : undefined;
      const previous = currentReturnLocation();
      if (
        previous.pageIndex !== pdfAnchor.pageIndex ||
        Math.abs(previous.fraction - targetFraction) > 0.02 ||
        (targetScrollLeft !== undefined &&
          Math.abs((previous.scrollLeft ?? 0) - targetScrollLeft) > 2)
      ) {
        pushHistory(previous);
      }
      const pageStart = offsetWithin(pdfAnchor.pageIndex, 0);
      const top = offsetWithin(pdfAnchor.pageIndex, targetFraction);
      const currentViewportHeight = scrollRef.current?.clientHeight ?? 0;
      scrollToPageOffset(
        pdfAnchor.pageIndex,
        Math.max(top - currentViewportHeight / 3, pageStart),
        targetScrollLeft !== undefined ? { scrollLeft: targetScrollLeft } : undefined,
      );
      if (annotationPulseTimerRef.current !== null)
        window.clearTimeout(annotationPulseTimerRef.current);
      setAnnotationPulsingId(annotation.id);
      annotationPulseTimerRef.current = window.setTimeout(() => {
        annotationPulseTimerRef.current = null;
        setAnnotationPulsingId(null);
      }, PULSE_MS);
    },
    [
      annotationStatusOf,
      pushHistory,
      currentReturnLocation,
      engine.pageCount,
      horizontalScrollTarget,
      offsetWithin,
      rotation,
      scrollToPageOffset,
    ],
  );

  const clearSelectionAfterAnnotate = useCallback(() => {
    scrollRef.current?.ownerDocument.getSelection()?.removeAllRanges();
    hasSelection.current = false;
    caretAnchorRef.current = null;
    extendedSelectionRef.current = false;
    shiftSelectSeqRef.current += 1;
    lastShiftRectRef.current = null;
    setPinnedPages([]);
    setCapture(null);
    dropSelection(true);
  }, [dropSelection]);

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
      if (annotationStatusOf(annotation) === 'needs_review') return false;
      const pdfAnchor = asPdfAnchor(annotation.anchor);
      if (!pdfAnchor) return true;
      if (pdfAnchor.pageSpans && pdfAnchor.pageSpans.length > 0) {
        return pdfAnchor.pageSpans.some(
          (span) => span.pageIndex < 0 || span.pageIndex >= engine.pageCount,
        );
      }
      return pdfAnchor.pageIndex < 0 || pdfAnchor.pageIndex >= engine.pageCount;
    },
    isNeedsReviewAnnotation: (annotation) => annotationStatusOf(annotation) === 'needs_review',
    getReanchorSuggestion: (annotation) => {
      const suggestion =
        pdfVerificationState.suggestions.get(annotationVerifySignature(annotation)) ?? null;
      if (!suggestion) return null;
      const pdfAnchor = asPdfAnchor(suggestion.anchor);
      if (!pdfAnchor) return suggestion;
      return {
        ...suggestion,
        locationLabel: formatPdfLocationLabel(
          pdfAnchor.pageIndex,
          pdfAnchor.pageIndex,
          pageLabels,
          outlineNodes,
        ),
      };
    },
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

  /**
   * A search starts at the first match at or after the reading position, and a
   * match already on screen is shown without moving the page.
   */
  const findSearchStart = useCallback(
    (matches: readonly PdfSearchMatch[]): number => {
      const here = currentReturnLocation();
      return matches.findIndex((match) => {
        const y = rotatedRectBounds(match.rects, rotation)?.minY ?? 0;
        return (
          match.pageIndex > here.pageIndex ||
          (match.pageIndex === here.pageIndex && y >= here.fraction)
        );
      });
    },
    [currentReturnLocation, rotation],
  );

  const isSearchMatchOnScreen = useCallback(
    (match: PdfSearchMatch): boolean => {
      const scroller = scrollRef.current;
      if (!scroller) return false;
      const rotatedBounds = rotatedRectBounds(match.rects, rotation);
      if (!rotatedBounds) return false;
      if (
        paged &&
        (activeSlideRef.current !== null ||
          rowOfPage(match.pageIndex) !== rowOfPage(committedPageRef.current))
      ) {
        return false;
      }
      const top = offsetWithin(match.pageIndex, rotatedBounds.minY);
      const bottom = offsetWithin(match.pageIndex, rotatedBounds.maxBottom);
      if (top < scroller.scrollTop || bottom > scroller.scrollTop + scroller.clientHeight) {
        return false;
      }
      const rowIndex = rowOfPage(match.pageIndex);
      if (
        scroller.scrollWidth > scroller.clientWidth + 1 ||
        rowWidth(rowIndex) > contentWidth + 1
      ) {
        const { left, right } = horizontalBounds(
          match.pageIndex,
          rotatedBounds.minX,
          rotatedBounds.maxRight,
        );
        if (left < scroller.scrollLeft || right > scroller.scrollLeft + scroller.clientWidth) {
          return false;
        }
      }
      return true;
    },
    [contentWidth, horizontalBounds, offsetWithin, paged, rotation, rowOfPage, rowWidth],
  );

  const navigateToSearchMatch = useCallback(
    (match: PdfSearchMatch, _index: number, trip: number) => {
      if (!isSearchMatchOnScreen(match)) {
        const previous = currentReturnLocation();
        // One history entry per search, not one per match.
        if (searchTrip(trip, previous)) offerBackChip(`Back to page ${previous.pageIndex + 1}`);
        const rotatedBounds = rotatedRectBounds(match.rects, rotation);
        const targetScrollLeft = rotatedBounds
          ? horizontalScrollTarget(match.pageIndex, rotatedBounds)
          : undefined;
        const pageStart = offsetWithin(match.pageIndex, 0);
        const top = offsetWithin(match.pageIndex, rotatedBounds?.minY ?? 0);
        const currentViewportHeight = scrollRef.current?.clientHeight ?? 0;
        scrollToPageOffset(
          match.pageIndex,
          Math.max(top - currentViewportHeight / 3, pageStart),
          targetScrollLeft !== undefined ? { scrollLeft: targetScrollLeft } : undefined,
        );
      }
      if (searchPulseTimerRef.current !== null) window.clearTimeout(searchPulseTimerRef.current);
      setSearchPulsing(true);
      searchPulseTimerRef.current = window.setTimeout(() => {
        searchPulseTimerRef.current = null;
        setSearchPulsing(false);
      }, PULSE_MS);
    },
    [
      isSearchMatchOnScreen,
      offerBackChip,
      currentReturnLocation,
      horizontalScrollTarget,
      offsetWithin,
      rotation,
      scrollToPageOffset,
      searchTrip,
    ],
  );

  useEffect(
    () => () => {
      if (searchPulseTimerRef.current !== null) window.clearTimeout(searchPulseTimerRef.current);
      if (annotationPulseTimerRef.current !== null)
        window.clearTimeout(annotationPulseTimerRef.current);
    },
    [],
  );

  const runPdfSearch = useCallback(
    async (
      query: string,
      options: SearchOptions,
      signal: AbortSignal,
      onProgress: (matchesSoFar: readonly PdfSearchMatch[]) => void,
    ): Promise<DocumentSearchOutcome<PdfSearchMatch>> => {
      if (!engine.getPageText && !engine.getPageSearchText) return [];
      const readSearchText = engine.getPageSearchText ?? engine.getPageText!;
      const matches: PdfSearchMatch[] = [];
      let pagesWithoutText = 0;
      const observedInSearch: [number, PdfPageTextObservation][] = [];
      for (let pageIndex = 0; pageIndex < engine.pageCount; pageIndex += 1) {
        if (signal.aborted) return [];
        const scanText = await readSearchText(pageIndex);
        if (signal.aborted) return [];
        const hasText = pdfPageHasText(scanText);
        observedInSearch.push([pageIndex, hasText ? 'text' : 'no-text']);
        if (!hasText) {
          pagesWithoutText += 1;
          continue;
        }
        const candidateMatches = searchPdfPage(scanText, query, options);
        if (candidateMatches.length > 0) {
          let pageMatches = candidateMatches;
          if (engine.getPageSearchText && engine.getPageText) {
            const fullText = await engine.getPageText(pageIndex);
            if (signal.aborted) return [];
            const refined = searchPdfPage(fullText, query, options);
            if (refined.length > 0) pageMatches = refined;
          }
          matches.push(...pageMatches);
          onProgress([...matches]);
        }
      }
      recordPageTextBatch(observedInSearch);
      return {
        matches,
        textCoverage: { totalPages: engine.pageCount, pagesWithoutText },
      };
    },
    [engine, recordPageTextBatch],
  );

  const search = useDocumentSearch<PdfSearchMatch>({
    isActive,
    runSearch: runPdfSearch,
    onNavigateToMatch: navigateToSearchMatch,
    findSearchStart,
  });

  const activeSearchMatch = search.activeMatch;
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

  // Captures are excerpted from the toolbar; the popover is for selected text.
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
    if (captureMode || event.button !== 0 || event.detail > 1) return;
    const selection = event.currentTarget.ownerDocument.getSelection();
    if (selection && !selection.isCollapsed) return;
    // Highlights let clicks through to the text layer, so find the one under the point.
    const pageElement = (event.target as Element).closest('[data-page-index]');
    if (!pageElement) return;
    const hit = annotationAtPoint(event, pageElement);
    if (hit) popover.openForAnnotation(hit.annotationId, hit.rect);
  };

  const pulsingAnnotationId = jumpReady
    ? (jumpRequest?.annotationId ?? null)
    : annotationPulsingId
      ? annotationPulsingId
      : searchPulsing && activeSearchMatch
        ? SEARCH_HIGHLIGHT_ID
        : null;

  const viewportHeight = scrollRef.current?.clientHeight;
  const lastHandledJumpNonce = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!jumpReady || !jumpAnchor || jumpNonce === null) return;
    const rotatedBounds = jumpIsBookmark ? null : rotatedRectBounds(jumpAnchor.rects, rotation);
    const targetFraction = rotatedBounds?.minY ?? jumpAnchor.rects[0]?.y ?? 0;
    const targetScrollLeft = rotatedBounds
      ? horizontalScrollTarget(jumpAnchor.pageIndex, rotatedBounds)
      : undefined;
    if (lastHandledJumpNonce.current !== jumpNonce) {
      lastHandledJumpNonce.current = jumpNonce;
      const previous = currentReturnLocation();
      if (
        previous.pageIndex !== jumpAnchor.pageIndex ||
        Math.abs(previous.fraction - targetFraction) > 0.02 ||
        (targetScrollLeft !== undefined &&
          Math.abs((previous.scrollLeft ?? 0) - targetScrollLeft) > 2)
      ) {
        pushHistory(previous);
      }
    }
    scrubbingRef.current = false;
    const top = offsetWithin(jumpAnchor.pageIndex, targetFraction);
    const targetScrollTop = Math.max(top - (viewportHeight ?? 0) / 3, 0);
    scrollToPageOffset(
      jumpAnchor.pageIndex,
      targetScrollTop,
      targetScrollLeft !== undefined ? { scrollLeft: targetScrollLeft } : undefined,
    );
    // Only a new jump, or the layout it depends on, should move the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpNonce, jumpReady, contentWidth]);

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
    if (jumpExists) {
      if (!jumpReady) return;
      const timer = window.setTimeout(() => onJumpHandled(jumpNonce), PULSE_MS);
      return () => window.clearTimeout(timer);
    }
    const timer = window.setTimeout(() => {
      setMissedJump(true);
      onJumpHandled(jumpNonce);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [jumpNonce, jumpStatus, jumpIsBookmark, jumpExists, jumpReady, onJumpHandled]);

  // ---- Commands -----------------------------------------------------------

  /** The page a turn would land on, or null at either end of the document. */
  const turnTarget = (direction: TurnDirection): number | null => {
    const row = rowOfPage(effectivePageIndex()) + direction;
    if (row < 0 || row >= rowCount) return null;
    return pagesInRow(row)[0] ?? null;
  };

  /**
   * Slides the three-slot strip to `to` and then commits the page it lands on. The
   * stage is rebuilt around the new row, so nothing stays transformed and selection
   * geometry is exact again as soon as the motion ends.
   */
  const settleStage = (to: number, duration: number, done?: () => void, targetPage?: number) => {
    const stage = stageRef.current;
    if (!stage) {
      if (done) done();
      return;
    }
    const from = stage.style.transform || 'translateX(0px)';
    const target = `translateX(${to}px)`;
    // The inline style is the animation's own end state, so the strip does not snap
    // back to where it started when the animation finishes. The layout effect below
    // clears it once the new row is the one rendered, in the same frame.
    stage.style.transform = target;
    let settled = false;
    let activeEntry: {
      target: number;
      to: number;
      cancel: () => void;
      settle: () => void;
    } | null = null;
    const finish = (preserveTransformForNextTurn = false) => {
      if (settled) return;
      settled = true;
      setTurning(false);
      if (activeEntry && activeSlideRef.current === activeEntry) {
        activeSlideRef.current = null;
      }
      if (done) done();
      if (preserveTransformForNextTurn) {
        // The next turn starts immediately from the newly committed page's own frame.
        stage.style.transform = '';
      } else if (
        to === 0 ||
        (targetPage !== undefined && rowOfPage(targetPage) === renderedRowRef.current)
      ) {
        // Either a cancelled scrub returned to 0, or React stays on the same row.
        stage.style.transform = '';
      }
    };
    if (typeof stage.animate !== 'function' || prefersReducedMotion() || duration <= 0) {
      finish();
      return;
    }
    setTurning(true);
    cancelPageTurn(stage);
    const animation = stage.animate([{ transform: from }, { transform: target }], {
      duration,
      easing: PAGE_SLIDE_EASING,
    });
    animation.id = PAGE_TURN_ANIMATION_ID;
    if (targetPage !== undefined) {
      latestPageRef.current = targetPage;
    }
    activeEntry = {
      target: targetPage ?? committedPageRef.current,
      to,
      cancel: () => {
        if (settled) return;
        settled = true;
        setTurning(false);
        cancelPageTurn(stage);
        if (typeof stage.getAnimations !== 'function') animation.cancel();
        stage.style.transform = '';
      },
      settle: () => {
        cancelPageTurn(stage);
        if (typeof stage.getAnimations !== 'function') animation.cancel();
        finish(true);
      },
    };
    activeSlideRef.current = activeEntry;
    void animation.finished
      .then(() => finish(false))
      .catch(() => {
        // Cancelled animations clean up synchronously in `cancel` or `settle`.
      });
  };

  const curlBoxFor = useCallback(
    (firstRow: number, secondRow: number) => {
      const firstValid = firstRow >= 0 && firstRow < rowCount;
      const secondValid = secondRow >= 0 && secondRow < rowCount;
      const w = Math.max(
        firstValid ? rowWidth(firstRow) : 0,
        secondValid ? rowWidth(secondRow) : 0,
        1,
      );
      const h = Math.max(
        firstValid ? rowHeight(firstRow) : 0,
        secondValid ? rowHeight(secondRow) : 0,
        1,
      );
      const left = SIDE_PADDING_PX + Math.max(0, (contentWidth - w) / 2);
      return { left, width: w, height: h };
    },
    [contentWidth, rowCount, rowHeight, rowWidth],
  );

  const placeCurlSlots = (
    stage: HTMLElement,
    shadow: HTMLElement | null,
    outgoingRow: number,
    incomingRow: number,
    box: { left: number; width: number; height: number },
    rowsTotal: number,
    slotContentWidth: number,
  ) => {
    const outgoingSlot = stage.querySelector<HTMLElement>(`[data-stage-row="${outgoingRow}"]`);
    const incomingSlot =
      incomingRow >= 0 && incomingRow < rowsTotal
        ? stage.querySelector<HTMLElement>(`[data-stage-row="${incomingRow}"]`)
        : null;
    if (outgoingSlot) {
      const outgoingWidth = Number(outgoingSlot.dataset.stageWidth ?? 0);
      const outgoingNaturalLeft =
        SIDE_PADDING_PX + Math.max(0, (slotContentWidth - outgoingWidth) / 2);
      outgoingSlot.style.left = `${box.left}px`;
      outgoingSlot.style.width = `${box.width}px`;
      outgoingSlot.style.height = `${box.height}px`;
      outgoingSlot.style.paddingLeft = `${Math.max(0, outgoingNaturalLeft - box.left)}px`;
      outgoingSlot.style.justifyContent = '';
      outgoingSlot.style.backgroundColor = outgoingWidth < box.width ? 'var(--muted)' : '';
      outgoingSlot.style.zIndex = '2';
    }
    if (incomingSlot) {
      const incomingWidth = Number(incomingSlot.dataset.stageWidth ?? box.width);
      const incomingLeft = SIDE_PADDING_PX + Math.max(0, (slotContentWidth - incomingWidth) / 2);
      incomingSlot.style.left = `${incomingLeft}px`;
      incomingSlot.style.zIndex = '1';
    }
    if (shadow) {
      shadow.style.top = '0px';
      shadow.style.left = `${box.left}px`;
      shadow.style.width = `${box.width}px`;
      shadow.style.height = `${box.height}px`;
    }
    return { outgoingSlot, incomingSlot };
  };

  const curlLayoutRef = useRef({
    currentPageIndex,
    displayMode,
    contentWidth,
    rowOfPage,
    pagesInRow,
    rowCount,
    curlBoxFor,
  });
  useLayoutEffect(() => {
    curlLayoutRef.current = {
      currentPageIndex,
      displayMode,
      contentWidth,
      rowOfPage,
      pagesInRow,
      rowCount,
      curlBoxFor,
    };
  });

  // The strip is rebuilt around the row just turned to, so its slide offset is done
  // with: clearing it here, before the frame is painted, leaves no transform behind.
  // When a paper curl is pending, the outgoing slot stays pinned above the incoming
  // slot and sweeps its conical crease to completion.
  useLayoutEffect(() => {
    const stage = stageRef.current;
    const layout = curlLayoutRef.current;
    const previousRenderedRow = renderedRowRef.current;
    renderedRowRef.current = layout.rowOfPage(currentPageIndex);
    const activeSlide = activeSlideRef.current;
    if (stage) {
      stage.style.transform = activeSlide
        ? `translateX(${activeSlide.to}px)`
        : scrubbingRef.current
          ? stage.style.transform
          : '';
    }
    cancelCurlRef.current?.();
    cancelCurlRef.current = null;
    if (stage) restoreStageSlots(stage);

    const pending = pendingCurlRef.current;
    pendingCurlRef.current = null;
    if (!pending || !stage) {
      setTurning(false);
      resetPaperCurl(null, turnShadowRef.current);
      return;
    }

    if (
      layout.rowOfPage(layout.currentPageIndex) !== pending.incomingRow ||
      pending.incomingRow === previousRenderedRow
    ) {
      setTurning(false);
      resetPaperCurl(null, turnShadowRef.current);
      return;
    }

    const box = layout.curlBoxFor(pending.outgoingRow, pending.incomingRow);
    const { outgoingSlot } = placeCurlSlots(
      stage,
      turnShadowRef.current,
      pending.outgoingRow,
      pending.incomingRow,
      box,
      layout.rowCount,
      layout.contentWidth,
    );
    if (!outgoingSlot) {
      setTurning(false);
      restoreStageSlots(stage);
      resetPaperCurl(null, turnShadowRef.current);
      return;
    }

    const isSpread =
      layout.displayMode === 'two-page' &&
      (layout.pagesInRow(pending.outgoingRow).length === 2 ||
        layout.pagesInRow(pending.incomingRow).length === 2);

    cancelCurlRef.current = animatePaperCurl({
      outgoing: outgoingSlot,
      shadow: turnShadowRef.current,
      direction: pending.direction,
      from: pending.fromProgress,
      to: 1,
      duration: pending.duration,
      spread: isSpread,
      onFinish: () => {
        cancelCurlRef.current = null;
        setTurning(false);
        restoreStageSlots(stage);
      },
    });
  }, [currentPageIndex, displayMode, curlSeq]);

  useEffect(() => {
    return () => {
      cancelActiveSlide();
      clearContinuousFade();
      cancelCurlRef.current?.();
      cancelCurlRef.current = null;
    };
  }, [cancelActiveSlide, clearContinuousFade]);

  const turnPage = (direction: TurnDirection, options?: { landAtBottom?: boolean }) => {
    if (!paged) {
      const scroller = scrollRef.current;
      const nextTop = computeScrollPageStep({
        scroller,
        contentRoot: pageContentRef.current,
        direction,
      });
      if (!scroller || nextTop === null) return;
      pendingScrollRef.current = null;
      backChip.dismiss();
      scrubbingRef.current = false;
      settleActiveSlide();
      cancelCurlRef.current?.();
      cancelCurlRef.current = null;
      setTurning(false);
      clearContinuousFade();

      const loc = locationAt(nextTop, currentPageIndex);
      const prevTop = scroller.scrollTop;
      setCurrentPageIndex(loc.pageIndex);
      layoutAnchor.current = loc;
      programmaticScrollRef.current = { pageIndex: loc.pageIndex, scrollTop: nextTop };
      scrollToOffset(nextTop);
      if (scroller.scrollTop === prevTop && Math.abs(nextTop - prevTop) > 1) {
        scroller.scrollTop = nextTop;
      }
      const actualTop = scroller.scrollTop;
      lastScrollTop.current = actualTop;
      const actualLoc = locationAt(actualTop, loc.pageIndex);
      layoutAnchor.current = actualLoc;
      programmaticScrollRef.current = { pageIndex: actualLoc.pageIndex, scrollTop: actualTop };
      scheduleCursorReport();

      if (effectiveTransition !== 'none' && !prefersReducedMotion()) {
        const animated = new WeakSet<HTMLElement>();
        animateVisibleContinuousRows(
          actualTop,
          scroller.clientHeight,
          direction,
          effectiveTransition,
          animated,
        );
        pendingContinuousFadeRef.current = {
          scrollTop: actualTop,
          viewportHeight: scroller.clientHeight,
          direction,
          transition: effectiveTransition,
          animated,
        };
        if (typeof window.requestAnimationFrame === 'function') {
          continuousFadeCleanupRafRef.current = window.requestAnimationFrame(() => {
            continuousFadeCleanupRafRef.current = null;
            pendingContinuousFadeRef.current = null;
          });
        }
      }
      return;
    }

    backChip.dismiss();
    scrubbingRef.current = false;
    settleActiveSlide();
    const target = turnTarget(direction);
    if (target === null) return;
    const scroller = scrollRef.current;
    const targetOffset =
      options?.landAtBottom && direction < 0 && scroller && scroller.clientHeight > 0
        ? Math.min(
            offsetWithin(target, 1),
            Math.max(0, rowHeight(rowOfPage(target)) - scroller.clientHeight),
          )
        : offsetWithin(target, 0);
    cancelCurlRef.current?.();
    cancelCurlRef.current = null;
    // Whatever the previous turn was doing is over; each mode below says whether the
    // column has to hold both pages again.
    setTurning(false);
    const transition = effectiveTransition;
    if (transition === 'slide') {
      settleStage(
        -direction * stageStride,
        PAGE_SLIDE_MS,
        () => scrollToPageOffset(target, targetOffset),
        target,
      );
      return;
    }
    if (transition === 'curl') {
      if (!prefersReducedMotion()) {
        if (stageRef.current) {
          const targetRow = rowOfPage(target);
          if (targetRow === renderedRowRef.current) {
            // Reversed back to the already-rendered row within one batch: settle without
            // queuing a curl from an off-screen/unpainted row.
            pendingCurlRef.current = null;
            restoreStageSlots(stageRef.current);
            resetPaperCurl(null, turnShadowRef.current);
          } else {
            setTurning(true);
            pendingCurlRef.current = {
              outgoingRow: rowOfPage(effectivePageIndex()),
              incomingRow: targetRow,
              direction,
              fromProgress: 0,
              duration: PAGE_CURL_MS,
            };
            setCurlSeq((seq) => seq + 1);
          }
        } else {
          setTurning(true);
          cancelCurlRef.current = animatePaperCurl({
            shadow: turnShadowRef.current,
            direction,
            spread: displayMode === 'two-page',
            onFinish: () => {
              cancelCurlRef.current = null;
              setTurning(false);
            },
          });
        }
      }
      scrollToPageOffset(target, targetOffset, { preserveCurl: true });
      return;
    }
    scrollToPageOffset(target, targetOffset);
    if (transition !== 'none') {
      animatePageTurn(pageContentRef.current, direction, transition, turnShadowRef.current, {
        spread: displayMode === 'two-page',
      });
    }
  };

  // ---- A two-finger swipe drags the strip, or peels the curl live ----

  const scrub = {
    start: () => {
      settleActiveSlide();
      scrubbingRef.current = true;
      // The page follows the fingers, so the column has to hold both pages until the
      // scrub settles.
      setTurning(true);
      cancelCurlRef.current?.();
      cancelCurlRef.current = null;
      pendingCurlRef.current = null;
      curlScrubRef.current = { direction: null, progress: 0 };
      if (stageRef.current) restoreStageSlots(stageRef.current);
    },
    move: (displacement: number) => {
      const stage = stageRef.current;
      if (!stage) return;
      if (effectiveTransition !== 'curl') {
        stage.style.transform = `translateX(${-displacement}px)`;
        return;
      }
      if (Math.abs(displacement) < 0.5) {
        restoreStageSlots(stage);
        resetPaperCurl(null, turnShadowRef.current);
        curlScrubRef.current = { direction: null, progress: 0 };
        return;
      }
      const dir: TurnDirection = displacement < 0 ? -1 : 1;
      const outgoingRow = rowOfPage(effectivePageIndex());
      const incomingRow = outgoingRow + dir;
      const hasIncoming = incomingRow >= 0 && incomingRow < rowCount;
      const box = curlBoxFor(outgoingRow, hasIncoming ? incomingRow : outgoingRow);
      const progress = Math.min(Math.abs(displacement) / box.width, 0.995);
      if (curlScrubRef.current.direction !== null && curlScrubRef.current.direction !== dir) {
        restoreStageSlots(stage);
      }
      const { outgoingSlot } = placeCurlSlots(
        stage,
        turnShadowRef.current,
        outgoingRow,
        incomingRow,
        box,
        rowCount,
        contentWidth,
      );
      if (!outgoingSlot) return;
      const isSpread =
        displayMode === 'two-page' &&
        (pagesInRow(outgoingRow).length === 2 ||
          (hasIncoming && pagesInRow(incomingRow).length === 2));
      applyPaperCurl(outgoingSlot, turnShadowRef.current, progress, dir, { spread: isSpread });
      curlScrubRef.current = { direction: dir, progress };
    },
    end: (_velocity: number, committed: TurnDirection | null) => {
      scrubbingRef.current = false;
      const transition = effectiveTransition;
      if (transition === 'curl') {
        const { direction: dir, progress } = curlScrubRef.current;
        curlScrubRef.current = { direction: null, progress: 0 };
        const stage = stageRef.current;
        if (!stage || dir === null) {
          setTurning(false);
          resetPaperCurl(null, turnShadowRef.current);
          return;
        }
        const outgoingRow = rowOfPage(effectivePageIndex());
        const target = committed !== null ? turnTarget(committed) : null;
        if (committed === null || committed !== dir || target === null) {
          const outgoingSlot = stage.querySelector<HTMLElement>(
            `[data-stage-row="${outgoingRow}"]`,
          );
          const isSpread = displayMode === 'two-page' && pagesInRow(outgoingRow).length === 2;
          cancelCurlRef.current = animatePaperCurl({
            outgoing: outgoingSlot,
            shadow: turnShadowRef.current,
            direction: dir,
            from: progress,
            to: 0,
            duration: PAGE_SPRING_BACK_MS,
            spread: isSpread,
            onFinish: () => {
              cancelCurlRef.current = null;
              setTurning(false);
              restoreStageSlots(stage);
            },
          });
          return;
        }
        pendingCurlRef.current = {
          outgoingRow,
          incomingRow: rowOfPage(target),
          direction: committed,
          fromProgress: progress,
          duration: Math.max(120, Math.round((1 - progress) * PAGE_CURL_MS)),
        };
        setCurlSeq((seq) => seq + 1);
        scrollToPageOffset(target, offsetWithin(target, 0), { preserveCurl: true });
        return;
      }
      const target = committed === null ? null : turnTarget(committed);
      if (transition === 'slide') {
        if (committed === null || target === null) {
          settleStage(0, PAGE_SPRING_BACK_MS);
          return;
        }
        settleStage(
          -committed * stageStride,
          PAGE_SLIDE_MS,
          () => scrollToPageOffset(target, offsetWithin(target, 0)),
          target,
        );
        return;
      }
      // None, fade and stack do not own the strip: the page is committed at once
      // and the configured motion, if any, plays on the incoming page.
      settleStage(0, 0);
      if (committed === null || target === null) return;
      scrollToPageOffset(target, offsetWithin(target, 0));
      if (transition !== 'none') {
        animatePageTurn(pageContentRef.current, committed, transition, turnShadowRef.current, {
          spread: displayMode === 'two-page',
        });
      }
    },
  };

  /** Where each top-level outline chapter starts, in page order. */
  const chapterStarts = useMemo(
    () =>
      [...new Set(outlineNodes.flatMap((node) => (node.target === null ? [] : [node.target])))]
        .filter((page) => page >= 0 && page < engine.pageCount)
        .sort((a, b) => a - b),
    [outlineNodes, engine.pageCount],
  );
  const chapterTitle = chapterOfPage(outlineNodes, currentPageIndex);
  const chapterStartOf = (page: number) => chapterStarts.findLast((start) => start <= page) ?? 0;
  const nextChapterStart = (page: number) => chapterStarts.find((start) => start > page);

  const showPage = (page: number) => {
    backChip.dismiss();
    const target = Math.min(Math.max(page, 0), engine.pageCount - 1);
    scrollToPageOffset(target, offsetWithin(target, 0));
  };

  /** A big jump (contents, thumbnails, scrubber), with a chip that leads back. */
  const jumpToPage = (page: number) => {
    const target = Math.min(Math.max(page, 0), engine.pageCount - 1);
    const origin = currentPageIndex + 1;
    if (navigateToPage(target)) backChip.offer(`Back to page ${origin}`);
  };

  const lastPage = Math.max(engine.pageCount - 1, 0);
  const pagePercent = Math.round(((currentPageIndex + 1) / Math.max(engine.pageCount, 1)) * 100);
  const describePage = (page: number) => {
    const chapter = chapterOfPage(outlineNodes, page);
    return chapter ? `${chapter} · p. ${page + 1}` : `Page ${page + 1}`;
  };
  const pageAt = (fraction: number) => Math.round(Math.min(Math.max(fraction, 0), 1) * lastPage);
  const scrubber: ScrubberModel | null =
    engine.pageCount > 1
      ? {
          value: currentPageIndex / lastPage,
          valueText: `Page ${currentPageIndex + 1} of ${engine.pageCount}${
            chapterTitle ? `, ${chapterTitle}` : ''
          }, ${pagePercent}%`,
          ticks: chapterStarts
            .filter((start) => start > 0)
            .map((start) => ({
              position: start / lastPage,
              label: chapterOfPage(outlineNodes, start) ?? `Page ${start + 1}`,
            })),
          searchMarks: scrubberSearchMarks(
            search.results.map((match) => match.pageIndex / Math.max(lastPage, 1)),
          ),
          describe: (fraction) => describePage(pageAt(fraction)),
          onCommit: (fraction) => jumpToPage(pageAt(fraction)),
          onStepPage: turnPage,
          onStepChapter: (direction) =>
            showPage(
              direction > 0
                ? (nextChapterStart(currentPageIndex) ?? lastPage)
                : chapterStartOf(currentPageIndex - 1),
            ),
        }
      : null;

  const pagesLeft =
    (chapterStarts.length > 0
      ? (nextChapterStart(currentPageIndex) ?? engine.pageCount)
      : engine.pageCount) -
    currentPageIndex -
    1;
  const readouts: FooterReadouts = {
    remaining:
      pagesLeft <= 0
        ? chapterStarts.length > 0
          ? 'Last page in chapter'
          : 'Last page'
        : `${pagesLeft} ${pagesLeft === 1 ? 'page' : 'pages'} left${
            chapterStarts.length > 0 ? ' in chapter' : ''
          }`,
    position: `Page ${currentPageIndex + 1} of ${engine.pageCount}`,
    percent: `${pagePercent}%`,
  };

  const gestures = usePageTurnGestures({
    enabled: isActive && paged && !captureMode,
    areaRef: scrollRef,
    onTurn: (direction, { source }) =>
      turnPage(direction, { landAtBottom: source === 'vertical-wheel' && direction < 0 }),
    verticalWheel: (direction) => {
      const scroller = scrollRef.current;
      if (!scroller || !paged) return false;
      const effectiveHeight = rowHeight(rowOfPage(effectivePageIndex()));
      if (effectiveHeight <= scroller.clientHeight + 1) return true;
      const scrollTop = activeSlideRef.current ? 0 : scroller.scrollTop;
      const shouldScrollPage =
        direction > 0 ? scrollTop + scroller.clientHeight < effectiveHeight - 1 : scrollTop > 1;
      const timestamp = Date.now();
      if (shouldScrollPage) {
        lastScrollStreamAtRef.current = timestamp;
        return false;
      }
      if (
        lastScrollStreamAtRef.current !== null &&
        timestamp - lastScrollStreamAtRef.current < EDGE_SETTLE_MS
      ) {
        lastScrollStreamAtRef.current = timestamp;
        return false;
      }
      return true;
    },
    wheelSensitivity: effectivePreferences.wheelSensitivity,
    // A page zoomed wider than the pane scrolls sideways instead.
    canSwipe: () => {
      const scroller = scrollRef.current;
      return !scroller || scroller.scrollWidth <= scroller.clientWidth + 1;
    },
    canTurn: (direction) => {
      const row = rowOfPage(effectivePageIndex()) + direction;
      return row >= 0 && row < rowCount;
    },
    onScrubStart: scrub.start,
    onScrubMove: scrub.move,
    onScrubEnd: scrub.end,
  });

  // Entering focus mode puts the panels away; leaving it does not reopen them.
  const [wasChromeHidden, setWasChromeHidden] = useState(chromeHidden);
  if (wasChromeHidden !== chromeHidden) {
    setWasChromeHidden(chromeHidden);
    if (chromeHidden) preferencesPanel.close();
  }

  const showSidebar = navigator.open && !chromeHidden;
  const canZoomIn = currentScale < MAX_ZOOM_SCALE - 1e-4;
  const canZoomOut = currentScale > MIN_ZOOM_SCALE + 1e-4;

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
    appearance: preferencesPanel,
    extra: {
      'view.layoutSingle': { run: () => applyDisplayMode('single') },
      'view.layoutTwoPage': { run: () => applyDisplayMode('two-page') },
      'view.layoutScroll': { run: () => applyDisplayMode('continuous') },
      'edit.captureArea': {
        run: toggleCaptureMode,
        title: captureMode ? 'Leave Capture Mode' : 'Capture Area',
      },
      'view.zoomIn': { run: () => stepZoom(1), enabled: canZoomIn },
      'view.zoomOut': { run: () => stepZoom(-1), enabled: canZoomOut },
      'view.actualSize': { run: () => applyZoom('actual-size') },
      'view.zoomToFit': { run: () => applyZoom('fit-page') },
      'view.zoomToWidth': { run: () => applyZoom('fit-width') },
      'view.rotateLeft': { run: () => rotateBy(-90) },
      'view.rotateRight': { run: () => rotateBy(90) },
      'go.previousPage': { run: () => turnPage(-1) },
      'go.nextPage': { run: () => turnPage(1) },
      'go.previousChapter': {
        run: () => showPage(chapterStartOf(currentPageIndex - 1)),
        enabled: chapterStarts.length > 0 && currentPageIndex > (chapterStarts[0] ?? 0),
      },
      'go.nextChapter': {
        run: () => showPage(nextChapterStart(currentPageIndex) ?? lastPage),
        enabled: nextChapterStart(currentPageIndex) !== undefined,
      },
      'go.chapterStart': { run: () => showPage(chapterStartOf(currentPageIndex)) },
      'go.chapterEnd': {
        run: () => showPage((nextChapterStart(currentPageIndex) ?? engine.pageCount) - 1),
      },
      'go.page': { run: goToPage },
      'go.back': { run: handleReturnBack, enabled: history.canGoBack },
      'go.forward': { run: handleForward, enabled: history.canGoForward },
    },
  });

  // ---- Rendering -----------------------------------------------------------

  const byPage = useMemo(() => {
    const pages = new Map<number, ReaderHighlight[]>();
    const addPageHighlight = (
      pageIndex: number,
      annotationId: string,
      rects: NormalizedRect[],
      color: string,
      style: AnnotationStyle = 'highlight',
      hasNote = false,
    ) => {
      pages.set(pageIndex, [
        ...(pages.get(pageIndex) ?? []),
        {
          annotationId,
          anchor: { format: 'pdf', pageIndex, rects },
          color,
          style,
          hasNote,
        },
      ]);
    };
    for (const highlight of effectiveHighlights) {
      const anchor = asPdfAnchor(highlight.anchor);
      if (!anchor) continue;
      const { annotationId, color, style } = highlight;
      const hasNote = highlight.hasNote === true;
      if (anchor.pageSpans && anchor.pageSpans.length > 0) {
        const last = anchor.pageSpans.length - 1;
        for (const [index, span] of anchor.pageSpans.entries()) {
          // The note marker goes where the highlight ends: on its last page only.
          const endsHere = hasNote && index === last;
          addPageHighlight(span.pageIndex, annotationId, span.rects, color, style, endsHere);
        }
      } else {
        addPageHighlight(anchor.pageIndex, annotationId, anchor.rects, color, style, hasNote);
      }
    }
    for (const [index, match] of search.results.entries()) {
      if (index === search.activeIndex) continue;
      addPageHighlight(match.pageIndex, searchMatchId(index), [...match.rects], SEARCH_MATCH_COLOR);
    }
    if (activeSearchMatch) {
      addPageHighlight(
        activeSearchMatch.pageIndex,
        SEARCH_HIGHLIGHT_ID,
        [...activeSearchMatch.rects],
        SEARCH_HIGHLIGHT_COLOR,
      );
    }
    return pages;
  }, [effectiveHighlights, search.results, search.activeIndex, activeSearchMatch]);

  /** The rows the virtualizer renders in a continuous mode. */
  const virtualItems = paged ? [] : virtualizer.getVirtualItems();
  const virtualItemsKey = virtualItems.map((item) => item.index).join(',');
  const mountedContinuousRows = useMemo(
    () => (virtualItemsKey ? virtualItemsKey.split(',').map(Number) : []),
    [virtualItemsKey],
  );
  useLayoutEffect(() => {
    if (paged || effectiveTransition === 'none' || prefersReducedMotion()) {
      clearContinuousFade();
      return;
    }
    const pending = pendingContinuousFadeRef.current;
    if (!pending) return;
    pendingContinuousFadeRef.current = null;
    if (continuousFadeCleanupRafRef.current !== null) {
      window.cancelAnimationFrame(continuousFadeCleanupRafRef.current);
      continuousFadeCleanupRafRef.current = null;
    }
    animateVisibleContinuousRows(
      pending.scrollTop,
      pending.viewportHeight,
      pending.direction,
      pending.transition,
      pending.animated,
    );
  }, [
    paged,
    effectiveTransition,
    virtualItemsKey,
    animateVisibleContinuousRows,
    clearContinuousFade,
  ]);
  /**
   * The scrollable column is the page being read, never the neighbours staged beside
   * it: a smaller page between larger ones would otherwise scroll past its own edges
   * into blank space, and its offset would report a fraction of nothing. While a turn
   * runs it grows to the stage, so the taller page travelling across the pane is not
   * cut off at the outgoing page's boundary before the turn commits.
   */
  const columnWidth = paged
    ? Math.max(rowWidth(currentRow), turning ? stageCell : 0, 1)
    : virtualItems.reduce((max, item) => Math.max(max, rowWidth(item.index)), rowWidth(currentRow));
  const columnHeight = paged
    ? Math.max(rowHeight(currentRow), turning ? stageHeight : 0, 1)
    : virtualizer.getTotalSize();
  const innerMinWidth =
    width > 0 && columnWidth > contentWidth + 1
      ? `${Math.ceil(columnWidth + SIDE_PADDING_PX * 2)}px`
      : '100%';

  useLayoutEffect(() => {
    const pending = pendingScrollRef.current;
    if (!pending) return;
    if (paged) {
      if (pending.row !== currentRow) return;
    } else if (
      !mountedContinuousRows.includes(pending.row) ||
      columnWidth < rowWidth(pending.row) - 1
    ) {
      return;
    }
    pendingScrollRef.current = null;
    const scroller = scrollRef.current;
    if (!scroller) return;
    if (pending.top !== undefined) {
      scroller.scrollTop = pending.top;
      const actualScrollTop = scroller.scrollTop;
      lastScrollTop.current = actualScrollTop;
      programmaticScrollRef.current = {
        pageIndex: pending.pageIndex,
        scrollTop: actualScrollTop,
      };
    }
    if (pending.left !== undefined) {
      scroller.scrollLeft = pending.left;
    }
  }, [
    paged,
    currentRow,
    columnWidth,
    columnHeight,
    innerMinWidth,
    mountedContinuousRows,
    rowWidth,
  ]);

  return (
    <div
      className="flex h-full min-w-0 flex-col overflow-hidden"
      data-testid="pdf-viewer"
      data-pdf-worker={engine.usesRealWorker ? 'worker' : 'main-thread'}
      data-zoom-mode={zoomMode}
      data-display-mode={displayMode}
      data-rotation={rotation}
      data-cover-page-alone={displayMode === 'two-page' ? coverPageAlone : undefined}
      data-tint-pdf={tint ? resolvedTheme : undefined}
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
              disabled={chromeHidden}
              onClick={() => navigator.toggle()}
            />
            <SegmentedControl
              label="Display mode"
              options={DISPLAY_MODES}
              value={displayMode}
              onChange={applyDisplayMode}
            />
            {displayMode === 'two-page' && (
              <ToolbarButton
                icon={BookOpen}
                label="Cover page alone"
                pressed={coverPageAlone}
                testId="pdf-cover-page-alone"
                collapse="lg"
                onClick={toggleCoverPageAlone}
              />
            )}
            <HistoryButtons
              canGoBack={history.canGoBack}
              canGoForward={history.canGoForward}
              onBack={handleReturnBack}
              onForward={handleForward}
            />
          </>
        }
        center={
          <div className="flex min-w-0 flex-col items-center leading-tight">
            <span
              data-testid="reader-toolbar-title"
              data-document-stem={document.title}
              className="max-w-full truncate text-xs font-semibold"
            >
              {documentDisplayName(document)}
            </span>
            <form
              className="flex max-w-full min-w-0 items-center gap-1 text-[11px] text-muted-foreground"
              onSubmit={(event) => {
                event.preventDefault();
                submitPageInput();
              }}
            >
              {chapterTitle && (
                <span
                  data-testid="reader-toolbar-subtitle"
                  title={chapterTitle}
                  className="max-w-48 min-w-0 truncate"
                >
                  {chapterTitle} ·
                </span>
              )}
              <label htmlFor={`pdf-page-input-${documentId}`}>Page</label>
              <input
                ref={pageInputRef}
                id={`pdf-page-input-${documentId}`}
                type="text"
                inputMode={pageLabels ? 'text' : 'numeric'}
                aria-label="Page number"
                data-command="go.page"
                title={pageLabels ? 'Printed page, or #n for the nth page' : undefined}
                aria-invalid={pageInputInvalid}
                value={pageInput}
                onChange={(event) => {
                  setPageInput(event.target.value);
                  if (pageInputInvalid) setPageInputInvalid(false);
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
                  // Cancels here, so the Esc layers below (focus mode) do not also take it.
                  event.preventDefault();
                  setPageInput(currentPageLabel);
                  setPageInputInvalid(false);
                  focusPage(true);
                }}
                onBlur={() => {
                  if (pageInputInvalid) {
                    setPageInput(currentPageLabel);
                    setPageInputInvalid(false);
                  }
                }}
                style={{ width: `${Math.max(3, pageInput.length) + 1.5}ch` }}
                className={cn(
                  'h-4.5 max-w-20 rounded border bg-background px-1 text-center text-[11px] text-foreground tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  pageInputInvalid && 'border-destructive text-destructive',
                )}
              />
              <span data-testid="pdf-page-count" className="tabular-nums">
                {pageLabels
                  ? `(${currentPageIndex + 1} of ${engine.pageCount})`
                  : `of ${engine.pageCount}`}
              </span>
            </form>
          </div>
        }
        trailing={
          <>
            <div role="group" aria-label="Zoom controls" className="flex items-center gap-0.5">
              <ToolbarButton
                icon={MoveHorizontal}
                label="Fit width"
                command="view.zoomToWidth"
                pressed={zoomMode === 'fit-width'}
                collapse="xl"
                onClick={() => applyZoom('fit-width')}
              />
              <ToolbarButton
                icon={Expand}
                label="Fit page"
                command="view.zoomToFit"
                pressed={zoomMode === 'fit-page'}
                collapse="xl"
                onClick={() => applyZoom('fit-page')}
              />
              <ToolbarButton
                icon={Scan}
                label="Actual size"
                command="view.actualSize"
                pressed={zoomMode === 'actual-size'}
                collapse="xl"
                onClick={() => applyZoom('actual-size')}
              />
              <ToolbarButton
                icon={ZoomOut}
                label="Zoom out"
                command="view.zoomOut"
                disabled={!canZoomOut}
                onClick={() => stepZoom(-1)}
              />
              <span
                data-testid="pdf-zoom-level"
                className="min-w-9 text-center text-xs text-foreground tabular-nums"
              >
                {zoomPercent}%
              </span>
              <ToolbarButton
                icon={ZoomIn}
                label="Zoom in"
                command="view.zoomIn"
                disabled={!canZoomIn}
                onClick={() => stepZoom(1)}
              />
            </div>
            <ToolbarButton
              icon={RotateCcw}
              label="Rotate counterclockwise"
              command="view.rotateLeft"
              collapse="lg"
              onClick={() => rotateBy(-90)}
            />
            <ToolbarButton
              icon={RotateCw}
              label="Rotate clockwise"
              command="view.rotateRight"
              testId="pdf-rotate-button"
              collapse="lg"
              onClick={rotateClockwise}
            />
            <ToolbarSeparator />
            <ToolbarButton
              icon={Crop}
              label="Capture area"
              command="edit.captureArea"
              pressed={captureMode}
              onClick={toggleCaptureMode}
            />
            <MarkupToggleButton
              visible={markup.visible}
              highlightMode={annotationsController.highlightMode}
              onToggle={markup.toggle}
            />
            <AppearanceMenu
              open={preferencesPanel.open}
              onToggle={preferencesPanel.toggle}
              onClose={preferencesPanel.close}
              preferences={effectivePreferences}
              onChange={updatePreferences}
              format="pdf"
              scrolled={!paged}
            />
            <ToolbarSeparator />
            <BookmarkToggleButton
              bookmarked={bookmarksController.isCurrentBookmarked}
              onToggle={bookmarksController.toggleCurrentBookmark}
            />
            <ToolbarOverflowMenu
              items={[
                {
                  label: 'Fit width',
                  collapse: 'xl',
                  pressed: zoomMode === 'fit-width',
                  onSelect: () => applyZoom('fit-width'),
                },
                {
                  label: 'Fit page',
                  collapse: 'xl',
                  pressed: zoomMode === 'fit-page',
                  onSelect: () => applyZoom('fit-page'),
                },
                {
                  label: 'Actual size',
                  collapse: 'xl',
                  pressed: zoomMode === 'actual-size',
                  onSelect: () => applyZoom('actual-size'),
                },
                ...(displayMode === 'two-page'
                  ? [
                      {
                        label: 'Cover page alone',
                        collapse: 'lg' as const,
                        pressed: coverPageAlone,
                        onSelect: toggleCoverPageAlone,
                      },
                    ]
                  : []),
                { label: 'Rotate counterclockwise', collapse: 'lg', onSelect: () => rotateBy(-90) },
                { label: 'Rotate clockwise', collapse: 'lg', onSelect: rotateClockwise },
              ]}
            />
            <ToolbarSearchField
              search={search}
              onReturnFocus={() => scrollRef.current?.focus({ preventScroll: true })}
              onShowResults={() => navigator.show('search')}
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
            onReturnFocus={focusPage}
            contents={{
              items: outlineNodes,
              currentId: currentOutlineId(outlineNodes, currentPageIndex),
              emptyMessage: 'No outline in this document.',
              onSelect: (pageIndex: number) => jumpToPage(pageIndex),
            }}
            renderThumbnails={(filter) => (
              <PdfThumbnailsList
                engine={engine}
                sizes={sizes}
                rotation={rotation}
                tint={tint}
                currentPageIndex={currentPageIndex}
                filter={filter}
                onSelectPage={(pageIndex) => jumpToPage(pageIndex)}
              />
            )}
            annotationPlacement={(annotation): AnnotationPlacement => {
              const anchor = asPdfAnchor(annotation.anchor);
              if (!anchor) return { order: Number.MAX_SAFE_INTEGER };
              return {
                group:
                  chapterOfPage(outlineNodes, anchor.pageIndex) ?? `Page ${anchor.pageIndex + 1}`,
                order: anchor.pageIndex + (anchor.rects[0]?.y ?? 0),
              };
            }}
          />
        )}
        {/* Notices float over the page column only, never over the sidebar. */}
        <div ref={readerAreaRef} className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {markup.visible && <MarkupBar controller={annotationsController} onClose={markup.hide} />}
          <SelectionPopover
            popover={popover}
            annotations={annotationsController}
            selection={activeSelection?.text ? activeSelection : null}
            boundsRef={readerAreaRef}
            onExcerpt={onExcerptSelection}
            canExcerpt={canExcerpt}
            excerptTargetTitle={excerptTargetTitle}
            onClearExcerptTarget={onClearExcerptTarget}
            onReturnFocus={() => scrollRef.current?.focus({ preventScroll: true })}
          />
          <LinkPeek
            peek={linkPeek?.kind === 'internal' ? linkPeek : null}
            boundsRef={readerAreaRef}
            onGo={() => {
              if (linkPeek?.kind === 'internal') navigateToInternalLink(linkPeek.link);
              scrollRef.current?.focus({ preventScroll: true });
            }}
            onDismiss={dismissLinkPeek}
            onReturnFocus={() => scrollRef.current?.focus({ preventScroll: true })}
          />
          <ExternalLinkCard
            target={linkPeek?.kind === 'external' ? linkPeek : null}
            boundsRef={readerAreaRef}
            onDismiss={dismissLinkPeek}
            onReturnFocus={() => scrollRef.current?.focus({ preventScroll: true })}
          />
          <EmbeddedAnnotationPopover
            target={visibleEmbeddedAnnotationTarget}
            boundsRef={readerAreaRef}
            onDismiss={dismissEmbeddedAnnotation}
            onReturnFocus={() => scrollRef.current?.focus({ preventScroll: true })}
            onPointerEnter={clearEmbeddedHoverTimer}
            onPointerLeave={scheduleHideEmbeddedAnnotation}
          />
          <ReaderPopoverLayer hidden={chromeHidden}>
            {noTextNoticeScope !== 'none' && (
              <ReaderNotice
                tone="warning"
                testId="pdf-no-text-notice"
                onDismiss={() => setDismissedNoTextHash(sourceFileHash)}
                action={{
                  label: 'Capture Area',
                  onClick: startCaptureArea,
                }}
              >
                <span data-no-text-scope={noTextNoticeScope}>
                  {noTextNoticeScope === 'all'
                    ? 'This PDF has no selectable text. It may be scanned.'
                    : 'The checked pages have no selectable text. This PDF may be scanned.'}{' '}
                  Use {commandTooltip('Capture Area', 'edit.captureArea')} to excerpt part of a
                  page.
                </span>
              </ReaderNotice>
            )}
            {unsupportedNotice !== null && unsupportedNotice !== dismissedUnsupported && (
              <ReaderNotice
                // New types restart its fade, so the type just added gets its full 6 s.
                key={unsupportedNotice}
                tone="info"
                testId="pdf-unsupported-annotations-notice"
                onDismiss={() => setDismissedUnsupported(unsupportedNotice)}
              >
                Unsupported PDF annotation types not shown: {unsupportedNotice}. Source PDF is never
                modified.
              </ReaderNotice>
            )}
            {missedJump && (
              <ReaderNotice tone="warning" onDismiss={() => setMissedJump(false)}>
                That excerpt is on a page this file does not have. The file may have changed.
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
            {pdfVerificationSettled &&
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
            The scrollbar is always present. If it appeared once page sizes loaded, the pane
            would narrow, every page would re-render at a new scale, and that destroys any
            selection already made.
          */}
          <div className="group/page relative flex min-h-0 min-w-0 flex-1 flex-col">
            <div
              ref={scrollRef}
              onScroll={onScroll}
              onClick={openClickedHighlight}
              tabIndex={-1}
              data-testid="pdf-scroll"
              data-turn-zone={gestures.zone ?? undefined}
              className="min-h-0 min-w-0 flex-1 overflow-x-auto overflow-y-scroll bg-muted outline-none"
              style={{ cursor: zoneCursor(gestures.zone) || undefined }}
            >
              <div
                ref={pageContentRef}
                className={cn('relative', paged && 'overflow-hidden')}
                style={{
                  width: innerMinWidth,
                  height: columnHeight,
                }}
              >
                {width > 0 && paged && (
                  <div
                    ref={stageRef}
                    data-testid="pdf-stage"
                    className="absolute top-0 left-0"
                    style={{ width: '100%', height: stageHeight }}
                  >
                    {stageRows.map((row) => {
                      const pages = pagesInRow(row);
                      const itemWidth = rowWidth(row);
                      const itemHeight = rowHeight(row);
                      // Slots sit one stride apart, each page placed where it would
                      // sit as the current one, so a slide of exactly one stride lands
                      // the neighbour where it was and nothing overlaps when zoomed.
                      const slotLeft =
                        SIDE_PADDING_PX +
                        (row - currentRow) * stageStride +
                        Math.max(0, (contentWidth - itemWidth) / 2);
                      return (
                        <div
                          key={`${displayMode}-${row}`}
                          data-stage-row={row}
                          data-stage-left={slotLeft}
                          data-stage-width={itemWidth}
                          data-stage-height={itemHeight}
                          className="absolute flex items-start"
                          style={{
                            top: 0,
                            left: slotLeft,
                            width: itemWidth,
                            height: itemHeight,
                            gap: PAGE_GAP_PX,
                          }}
                        >
                          {pages.map((pageIndex) => (
                            <div
                              key={pageIndex}
                              style={{
                                width: pageWidth(pageIndex),
                                height: pageHeight(pageIndex),
                              }}
                            >
                              <PdfPage
                                engine={engine}
                                pageIndex={pageIndex}
                                scale={scaleOf(pageIndex)}
                                pageWidthPx={pageWidth(pageIndex)}
                                pageHeightPx={pageHeight(pageIndex)}
                                rotation={rotation}
                                tint={tint}
                                highlights={byPage.get(pageIndex) ?? EMPTY_HIGHLIGHTS}
                                pulsingAnnotationId={pulsingAnnotationId}
                                captureMode={captureMode}
                                captureBox={
                                  visibleCapture?.pageIndex === pageIndex
                                    ? visibleCapture.rect
                                    : null
                                }
                                onCapture={(canvas, rect) => onCapture(pageIndex, canvas, rect)}
                                onNavigateLink={activateInternalLink}
                                onOpenExternalLink={activateExternalLink}
                                onPageAnnotationsLoaded={handlePageAnnotationsLoaded}
                                onPageTextLayerLoaded={handlePageTextLayerLoaded}
                                onPageDockedAnnotationsChange={handlePageDockedAnnotationsChange}
                                activeEmbeddedAnnotationKey={
                                  visibleEmbeddedAnnotationTarget?.key ?? null
                                }
                                onHoverEmbeddedAnnotation={hoverEmbeddedAnnotation}
                                onLeaveEmbeddedAnnotation={scheduleHideEmbeddedAnnotation}
                                onToggleEmbeddedAnnotation={toggleEmbeddedAnnotation}
                              />
                            </div>
                          ))}
                        </div>
                      );
                    })}
                  </div>
                )}
                {/*
                  The paper-curl overlay lives inside `pageContentRef` so its
                  crease, conical backside, and 50% spine valley track the exact
                  PDF page or spread bounds rather than outer desk margins.
                */}
                {width > 0 && (
                  <PageTurnShadow
                    shadowRef={turnShadowRef}
                    palette={tint ? PAPER_CURL_PALETTES[resolvedTheme] : PDF_UNTINTED_CURL_PALETTE}
                    className="top-0 left-0"
                    style={{
                      left: rowLeft(currentRow),
                      width: rowWidth(currentRow),
                      height: rowHeight(currentRow),
                    }}
                  />
                )}
                {width > 0 &&
                  virtualItems.map((item) => {
                    const pages = pagesInRow(item.index);
                    const itemWidth = rowWidth(item.index);
                    const itemHeight = rowHeight(item.index);
                    const itemLeft = rowLeft(item.index);
                    return (
                      <div
                        key={`${displayMode}-${item.key}`}
                        data-continuous-row={item.index}
                        data-row-start={item.start}
                        data-row-height={itemHeight}
                        className="absolute flex items-start"
                        style={{
                          top: 0,
                          left: itemLeft,
                          width: itemWidth,
                          height: itemHeight,
                          gap: PAGE_GAP_PX,
                          transform: `translateY(${item.start}px)`,
                        }}
                      >
                        {pages.map((pageIndex) => (
                          <div
                            key={pageIndex}
                            style={{
                              width: pageWidth(pageIndex),
                              height: pageHeight(pageIndex),
                            }}
                          >
                            <PdfPage
                              engine={engine}
                              pageIndex={pageIndex}
                              scale={scaleOf(pageIndex)}
                              pageWidthPx={pageWidth(pageIndex)}
                              pageHeightPx={pageHeight(pageIndex)}
                              rotation={rotation}
                              tint={tint}
                              highlights={byPage.get(pageIndex) ?? EMPTY_HIGHLIGHTS}
                              pulsingAnnotationId={pulsingAnnotationId}
                              captureMode={captureMode}
                              captureBox={
                                visibleCapture?.pageIndex === pageIndex ? visibleCapture.rect : null
                              }
                              onCapture={(canvas, rect) => onCapture(pageIndex, canvas, rect)}
                              onNavigateLink={activateInternalLink}
                              onOpenExternalLink={activateExternalLink}
                              onPageAnnotationsLoaded={handlePageAnnotationsLoaded}
                              onPageTextLayerLoaded={handlePageTextLayerLoaded}
                              onPageDockedAnnotationsChange={handlePageDockedAnnotationsChange}
                              activeEmbeddedAnnotationKey={
                                visibleEmbeddedAnnotationTarget?.key ?? null
                              }
                              onHoverEmbeddedAnnotation={hoverEmbeddedAnnotation}
                              onLeaveEmbeddedAnnotation={scheduleHideEmbeddedAnnotation}
                              onToggleEmbeddedAnnotation={toggleEmbeddedAnnotation}
                            />
                          </div>
                        ))}
                      </div>
                    );
                  })}
              </div>
            </div>
            {paged && (
              <PageTurnChevrons
                disabled={captureMode}
                onPrevious={() => turnPage(-1)}
                onNext={() => turnPage(1)}
              />
            )}
          </div>
          {visibleDockedTriggers.length > 0 && (
            <div
              data-testid="pdf-embedded-annotation-dock"
              aria-label="Page embedded notes"
              className="flex max-h-24 shrink-0 flex-wrap items-center gap-1.5 overflow-y-auto border-t bg-muted/40 px-3 py-1 text-xs"
            >
              <span className="text-[11px] font-medium text-muted-foreground">Embedded notes:</span>
              {visibleDockedTriggers.map(({ pageIndex, group }) => {
                const count = group.annotations.length;
                const subtypeAttr =
                  count === 1
                    ? group.annotations[0]!.subtype
                    : group.annotations.map((annot) => annot.subtype).join('+');
                const idAttr = group.annotations.map((annot) => annot.id).join(',');
                const label =
                  count === 1
                    ? `${group.annotations[0]!.subtype}${group.annotations[0]!.author ? ` · ${group.annotations[0]!.author}` : ''} (p. ${pageIndex + 1})`
                    : `${count} notes (p. ${pageIndex + 1})`;
                return (
                  <button
                    key={`dock-${group.key}`}
                    type="button"
                    data-testid="pdf-embedded-annotation-trigger"
                    data-trigger-placement="dock"
                    data-annotation-subtype={subtypeAttr}
                    data-embedded-annotation-id={idAttr}
                    data-embedded-annotation-key={group.key}
                    data-embedded-annotation-count={count}
                    title={group.tooltip}
                    aria-label={group.ariaLabel}
                    aria-haspopup="dialog"
                    aria-expanded={visibleEmbeddedAnnotationTarget?.key === group.key}
                    onMouseEnter={(event) =>
                      hoverEmbeddedAnnotation(
                        group.key,
                        group.annotations,
                        toViewportRect(event.currentTarget.getBoundingClientRect()),
                        event.currentTarget,
                      )
                    }
                    onMouseLeave={scheduleHideEmbeddedAnnotation}
                    onClick={(event) => {
                      event.stopPropagation();
                      toggleEmbeddedAnnotation(
                        group.key,
                        group.annotations,
                        toViewportRect(event.currentTarget.getBoundingClientRect()),
                        event.currentTarget,
                      );
                    }}
                    className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border border-amber-700/60 bg-background px-2 text-[11px] font-medium text-amber-900 shadow-xs transition-colors hover:bg-amber-50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none dark:border-amber-400/60 dark:text-amber-200 dark:hover:bg-amber-950/40"
                  >
                    <MessageSquare aria-hidden="true" className="size-3 shrink-0" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          )}
          <ReaderFooter
            readouts={readouts}
            scrubber={scrubber}
            backLabel={backChip.label}
            onBack={handleReturnBack}
            className="border-t bg-background text-muted-foreground"
          />
        </div>
      </div>
    </div>
  );
}

const EMPTY_HIGHLIGHTS: readonly ReaderHighlight[] = [];

type PdfOpenState =
  | { status: 'loading'; documentId: string; sourceFileHash: string }
  | {
      status: 'password';
      documentId: string;
      sourceFileHash: string;
      reason: PdfPasswordReason;
      submitPassword: (password: string) => void;
      attemptSeq: number;
    }
  | { status: 'ready'; documentId: string; engine: PdfDocumentHandle; sourceFileHash: string }
  | { status: 'error'; documentId: string; sourceFileHash: string; error: PdfOpenErrorInfo };

/** PDF reader: canvas and text layer from pdf.js, virtualized by page. */
export function PdfViewer({
  content,
  onDocumentTitle,
  onCloseTab,
  onRelinkFile,
  isRelinking,
  ...props
}: DocumentViewerProps<'pdf'>) {
  const { document } = props;
  const displayTitle = documentDisplayName(document);
  const onDocumentTitleRef = useRef(onDocumentTitle);
  useEffect(() => {
    onDocumentTitleRef.current = onDocumentTitle;
  });
  const [opened, setOpened] = useState<PdfOpenState>({
    status: 'loading',
    documentId: document.id,
    sourceFileHash: document.fileHash,
  });

  useEffect(() => {
    const controller = new AbortController();
    let engine: PdfDocumentHandle | null = null;
    const documentId = document.id;
    const sourceFileHash = document.fileHash;
    content
      .loadDocumentSource(document)
      .then((source) => {
        if (controller.signal.aborted) return null;
        return openPdfDocument(source, {
          signal: controller.signal,
          onPassword: (submitPassword, reason) => {
            if (controller.signal.aborted) return;
            setOpened((previous) => ({
              status: 'password',
              documentId,
              sourceFileHash,
              reason,
              submitPassword,
              attemptSeq:
                previous.status === 'password' && previous.documentId === documentId
                  ? previous.attemptSeq + 1
                  : 1,
            }));
          },
        });
      })
      .then((handle) => {
        if (!handle) return;
        if (controller.signal.aborted) {
          handle.destroy();
          return;
        }
        engine = handle;
        setOpened({ status: 'ready', documentId, engine: handle, sourceFileHash });
        void handle.getMetadataTitle?.().then((title) => {
          if (!controller.signal.aborted && title) {
            onDocumentTitleRef.current?.(title, sourceFileHash);
          }
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setOpened({
          status: 'error',
          documentId,
          sourceFileHash,
          error: describePdfOpenError(error),
        });
      });
    return () => {
      controller.abort();
      engine?.destroy();
    };
    // Only the file matters: `document` changes each time the cursor is reported.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content, document.id]);

  const currentOpened =
    opened.documentId === document.id
      ? opened
      : ({
          status: 'loading',
          documentId: document.id,
          sourceFileHash: document.fileHash,
        } as const);

  if (currentOpened.status === 'password') {
    return (
      <PdfPasswordPrompt
        documentId={document.id}
        documentStem={document.title}
        displayTitle={displayTitle}
        isActive={props.isActive}
        reason={currentOpened.reason}
        attemptSeq={currentOpened.attemptSeq}
        onSubmitPassword={currentOpened.submitPassword}
        onCloseTab={onCloseTab}
      />
    );
  }
  if (currentOpened.status === 'error') {
    return (
      <PdfOpenErrorView
        documentStem={document.title}
        displayTitle={displayTitle}
        isActive={props.isActive}
        error={currentOpened.error}
        isRelinking={isRelinking}
        onRelinkFile={onRelinkFile}
        onCloseTab={onCloseTab}
      />
    );
  }
  if (currentOpened.status !== 'ready') {
    return <div className="p-6 text-sm text-muted-foreground">Opening {displayTitle}…</div>;
  }
  return (
    <PdfPages
      engine={currentOpened.engine}
      sourceFileHash={currentOpened.sourceFileHash}
      {...props}
    />
  );
}
