import ePub, { type Contents, EpubCFI, type Location, type NavItem } from 'epubjs';

import { applyReadableAuthorColors } from '@/features/reader/appearance/authorColors';
import { PAGE_GUTTER_PX } from '@/features/reader/appearance/measure';
import {
  DEFAULT_SERIF_STACK,
  fontStack,
  PAGE_PALETTES,
  resolveReadingTheme,
} from '@/features/reader/appearance/themes';
import {
  buildSearchSnippet,
  type DocumentSearchResultItem,
  type SearchOptions,
  findSearchMatches,
} from '@/features/reader/DocumentSearch';
import {
  formatExternalLinkAriaLabel,
  sanitizeExternalUrl,
} from '@/features/reader/markup/externalLinks';
import {
  markViewportRect,
  rangeViewportRect,
  type ViewportRect,
} from '@/features/reader/markup/geometry';
import {
  animatePaperCurl,
  applyPaperCurl,
  easeOut,
  hasSelectionIn,
  hasTextSelection,
  isOverContent,
  PAGE_CURL_MS,
  PAGE_SLIDE_MS,
  PAGE_SPRING_BACK_MS,
  type PageGestureSample,
  prefersReducedMotion,
  resetPaperCurl,
  type TurnDirection,
  type TurnZone,
  type WheelSample,
  zoneAt,
} from '@/features/reader/paging/pageTurn';
import { computeScrollPageStep } from '@/features/reader/paging/scrollStep';
import {
  type AnnotationStyle,
  DEFAULT_READING_PREFERENCES,
  type DocumentSource,
  type EpubBilingualView,
  type EpubReadingMode,
  type PageTransition,
  type ReadingPreferences,
} from '@/types/domain';

import {
  type BilingualBookInfo,
  type BilingualPeekMatch,
  type BilingualVisibility,
  BILINGUAL_ATTR,
  BILINGUAL_BLOCK_LEVEL_TAGS,
  BILINGUAL_GROUP_ATTR,
  BILINGUAL_LANG_ATTR,
  BILINGUAL_PAIR_ATTR,
  BILINGUAL_REVEALED_ATTR,
  BILINGUAL_SHARED_BLOCK_ATTR,
  BILINGUAL_STYLE_ATTR,
  type ChapterBilingualAnalysis,
  analyzeBilingualChapter,
  applyBilingualSwap,
  buildBilingualCss,
  clearBilingualChapterMarkers,
  collectChapterBilingualPeekMatches,
  extractOpfBilingualHint,
  findBilingualPeekMatch,
  findHiddenBilingualAncestor,
  formatBilingualLanguageName,
  hasHiddenBilingualContent,
  isElementHiddenByBilingualView,
  markBilingualChapter,
  normalizeEnabledSecondaryLanguages,
  resolveBookBilingualInfo,
} from './bilingual';
import {
  type EpubCodeBlockHover,
  extractCodeBlockText,
  isCopyableCodeBlock,
  visibleCodeBlockRect,
} from './codeBlocks';
import { awaitEpubBookReady, inspectEpubArchive } from './epubArchive';
import {
  applyChapterFontScale,
  applyChapterJustify,
  calibrateChapterTypography,
  computeWideTableScrollLeft,
  DEFAULT_EPUB_BODY_PX,
  measureClippedTextWidth,
  syncWideTables,
  WIDE_TABLE_ATTR,
} from './epubTypography';
import {
  buildLogicalChapters,
  countedOffsetAtRange,
  createSearchTocLabelResolver,
  createTargetStartRange,
  type EpubLogicalChapter,
  type EpubTocItem,
  extractFragment,
  findFirstReadablePointInOrAfter,
  findFragmentTarget,
  findLastReadablePointBefore,
  findLogicalChapterForPosition,
  flattenToc,
  type IndexedSpineToc,
  indexSpineTocEntries,
  indexSpineTocWithDomBoundaries,
  resolveEpubPositionTocEntry,
  resolveEpubSelectionChapterLabel,
  resolveTocEntryByCfi,
  type SpineDomBoundaryCache,
} from './epubTocLocation';
import { isNoteRef, noteTextAt, plainText } from './linkPeekText';
import { sanitizeChapter } from './sanitizeChapter';
import {
  BilingualBreakdownAccumulator,
  type CachedBilingualSummary,
  countedOffsets,
  extractReadableRangeText,
  forEachReadableText,
  isElementRenderedVisible,
  isSubtreeUnrendered,
  rangeIntersectsRubyAnnotation,
  rawOffsetOfCounted,
  type SectionTextCount,
  TextCounter,
  whenIdle,
} from './textWeights';

export type { EpubReadingMode } from '@/types/domain';
export type { EpubCodeBlockHover } from './codeBlocks';
export type { EpubLogicalChapter, EpubTocItem } from './epubTocLocation';

export interface EpubSearchOptions extends SearchOptions {
  /** Include hidden bilingual translation text (used for whole-book re-anchoring, #285). */
  includeHiddenBilingual?: boolean;
  /** Called with the count of matches found in hidden bilingual text in this chapter (#285). */
  onHiddenMatchCount?: (count: number) => void;
}

export interface EpubSearchMatch extends DocumentSearchResultItem {
  cfiRange: string;
  chapterHref: string;
  chapterIndex: number;
  /** Where the match starts in its chapter's text, `0..1`. */
  chapterFraction?: number;
}

export interface EpubInternalLink {
  noteref: boolean;
  rect: ViewportRect | null;
}

export interface EpubExternalLink {
  rect: ViewportRect | null;
  /** Restores keyboard focus to the clicked chapter link; returns false if unloaded. */
  restoreFocus?: () => boolean;
}

/**
 * One chapter view as epub.js' default view manager holds it. `destroy` is the
 * only teardown that disconnects the chapter's `ResizeObserver`, removes its
 * listeners and revokes its blob URL, so the seam hold has to keep the view
 * itself, not just its element.
 */
interface ChapterView {
  element?: HTMLElement;
  iframe?: HTMLIFrameElement;
  contents?: Contents & { content?: Element | null; textHeight?: () => number };
  displayed?: boolean;
  _expanding?: boolean;
  lockedWidth?: number;
  settings?: { width?: number; height?: number };
  pane?: { render?: () => void };
  lock?: (what: string, width: number, height: number) => void;
  expand?: (force?: boolean) => void;
  destroy?: () => void;
}

export type EpubPageDirection = 'ltr' | 'rtl';

/**
 * The parts of epub.js' default view manager a continuous page turn touches. The
 * strip is the container that holds the chapter's columns; `delta` (or `height`
 * for vertical writing modes) is how far one page turn moves it, and `views` is
 * the collection whose `clear()` would empty the strip before the next chapter
 * has loaded.
 */
interface PaginatedManager {
  container: HTMLElement;
  writingMode?: string;
  on?: (event: string, listener: () => void) => void;
  off?: (event: string, listener: () => void) => void;
  settings?: {
    direction?: string;
    axis?: string;
    rtlScrollType?: 'default' | 'negative' | 'reverse';
  };
  layout?: { delta?: number; height?: number; pageWidth?: number; columnWidth?: number };
  views?: {
    _views?: ChapterView[];
    length: number;
    container?: HTMLElement;
    clear: () => void;
    destroy: (view: ChapterView) => void;
  };
}

export interface EpubSelection {
  cfiRange: string;
  chapterHref: string;
  text: string;
  /**
   * Chapter/section label resolved from the live chapter DOM and TOC `#fragment`
   * targets (#125). `null` means TOC entries share this XHTML file and cannot be
   * safely disambiguated, so callers must fall back to the book title only.
   * `undefined` means the TOC had no entries for this file (spine fallback applies).
   */
  chapterLabel?: string | null;
}

export interface EpubLocation {
  cfi: string;
  /** The last location on the visible page, so a match can be placed on it. */
  endCfi?: string;
  href: string;
  page?: number;
  totalPages?: number;
  chapterIndex?: number;
  totalChapters?: number;
  bookProgress?: number;
  /** Where this page starts in the book, `0..1`, by spine chapter and page. */
  fraction?: number;
  /**
   * Where the page starts and ends within its chapter, `0..1`, by page. With the
   * chapter's share of the book's text, the viewer turns these into book positions.
   */
  chapterStart?: number;
  chapterEnd?: number;
  /** Page progression direction of the book/chapter (`rtl` for Arabic/Hebrew/vertical-rl). */
  direction?: EpubPageDirection;
  /** Active TOC entry id at the reading position (any nesting depth) (#256). */
  tocEntryId?: string | null;
  /** Active TOC entry label at the reading position (any nesting depth) (#256). */
  tocEntryLabel?: string | null;
  /** 0-based index in the book's logical chapters (splitting shared-XHTML files) (#256). */
  tocChapterIndex?: number;
  /** Total logical chapters in the book (#256). */
  tocTotalChapters?: number;
  /** Where this page ends within the current logical chapter, `0..1` (#256). */
  tocChapterEnd?: number;
}

export interface EpubFramePointerUp {
  x: number;
  y: number;
  overContent: boolean;
  hasSelection: boolean;
}

export interface EpubDisplayOptions {
  /**
   * Whether landing on a hidden bilingual translation block may temporarily
   * reveal it with a notice (#280). Defaults to `true` for explicit passage
   * jumps (cards, highlights, bookmarks, search matches, internal links, and
   * Contents entries); pass `false` for approximate/positional navigation
   * (Go to %, scrubber, End of Chapter, Back/Forward, and reopening a saved
   * reading position).
   */
  readonly revealHiddenTranslation?: boolean;
}

export interface EpubBilingualPeekTarget {
  readonly groupId: string;
  readonly rect: ViewportRect;
  readonly kind: 'translation' | 'original';
  readonly getText: () => string;
  readonly revealInPage: () => void;
}

export interface EpubBilingualLanguages {
  readonly primary: string | null;
  readonly secondary: readonly string[];
}

/** The whole of what the reader needs from epub.js; nothing else imports it. */
export interface EpubHandle {
  readonly toc: readonly EpubTocItem[];
  /** Logical chapters in book order, splitting spine files shared by multiple top-level TOC entries (#256). */
  readonly logicalChapters?: readonly EpubLogicalChapter[];
  readonly isFixedLayout: boolean;
  /** True once at least one reflowable chapter has marked bilingual translations (#277). */
  readonly isBilingual?: boolean;
  /** Active primary and secondary language keys once bilingual detection settles (#286). */
  readonly bilingualLanguages?: EpubBilingualLanguages;
  /** Current book-level detected bilingual summary for caching alongside text weights (#277). */
  getBilingualSummary?(): CachedBilingualSummary | undefined;
  /** Restores a cached bilingual summary on reopen before all chapters are visited (#277). */
  restoreBilingualSummary?(summary: CachedBilingualSummary): void;
  /** Swaps detected original and translation languages for this book (#277). */
  setBilingualSwapped?(swapped: boolean): Promise<void> | void;
  /** Selects which secondary languages are shown in a 3+ language book (#286). */
  setBilingualActiveLanguages?(languages: readonly string[] | null): Promise<void> | void;
  /** Notifies when content-based bilingual detection enables or disables the toggle (#277). */
  onBilingualChange?(
    listener: (isBilingual: boolean, languages?: EpubBilingualLanguages) => void,
  ): void;
  /** Reports the hovered paired paragraph when a paired language is hidden (#282). */
  onBilingualParagraphHover?(listener: (target: EpubBilingualPeekTarget | null) => void): void;
  /**
   * Resolves a visible paired paragraph to peek via keyboard (#282): the paragraph
   * holding the current selection, the first paired paragraph on the page, or
   * the next paired paragraph after `afterGroupId` when repeating the command.
   */
  peekBilingualParagraph?(afterGroupId?: string | null): EpubBilingualPeekTarget | null;
  readonly metadataTitle: string | null;
  readonly direction?: EpubPageDirection;
  readonly chapterCount?: number;
  /** Searches one spine chapter (rendered or not) and returns CFI-anchored matches. */
  searchChapter?(
    chapterIndex: number,
    query: string,
    options?: EpubSearchOptions,
  ): Promise<readonly EpubSearchMatch[]>;
  /**
   * Resolves a CFI range inside its spine chapter and returns the plain text at
   * that range, or `null` if the chapter or CFI no longer resolves (#181).
   */
  resolveCfiText?(cfiRange: string, chapterHref?: string): Promise<string | null>;
  /** Shows a CFI or chapter, or the first chapter with no target. Rejects if it cannot. */
  display(target?: string, options?: EpubDisplayOptions): Promise<void>;
  /**
   * Which of two CFIs comes first in the book: `-1`, `0`, or `1`. Readers compare
   * positions with it; nothing outside this module parses a CFI.
   */
  compareCfi(one: string, two: string): number;
  /**
   * A click on an internal book link, as the href epub.js resolved against the book,
   * with whether it calls itself a note reference and its box in the top window.
   */
  onInternalLink(listener: (href: string, link: EpubInternalLink) => void): void;
  /**
   * A click on an external link (`http:`, `https:`, or `mailto:`) inside a chapter,
   * with its box in the top window (#236).
   */
  onExternalLink?(listener: (url: string, link: EpubExternalLink) => void): void;
  /**
   * The plain text of a short link target, such as a footnote, to show beside the
   * link; null when the link should jump instead. Never returns markup (ADR 0005).
   */
  peekLink?(href: string, link: { noteref: boolean }): Promise<string | null>;
  /** The spine position of a chapter file, or -1. */
  spineIndexOf(href: string): number;
  /** The chapter file at a spine position. */
  spineHref(index: number): string | undefined;
  /**
   * Counts a spine chapter's readable text, loading it only for the call. Null
   * when the chapter cannot be loaded. Nothing it does shows on screen.
   */
  measureChapter?(index: number): Promise<SectionTextCount | null>;
  /**
   * Shows the page holding a point part-way through a chapter's text (`0` its
   * start, `1` its end), whether or not the chapter is rendered.
   */
  displayChapterFraction(index: number, fraction: number): Promise<void>;
  /**
   * Navigates to the last readable character strictly before `nextFragment` in
   * `spineIndex`, so `End` stays inside a chapter that shares its XHTML file (#256).
   */
  displayChapterEndBefore?(spineIndex: number, nextFragment: string): Promise<void>;
  /** Resolves the TOC entry for a saved CFI anchor inside `chapterHref` (#256). */
  resolveTocEntryForCfi?(cfi: string, chapterHref: string): EpubTocItem | null | undefined;
  /** Lazily indexes any unrendered spine files that have `#fragment` TOC entries (#256). */
  indexFragmentToc?(signal?: AbortSignal): Promise<void>;
  /** Notifies listeners whenever TOC fragment positions finish indexing for a spine file (#256). */
  onTocIndexChange?(listener: () => void): void;
  next(): Promise<void>;
  previous(): Promise<void>;
  /** Registers the inert outgoing curl mirror host and stationary shadow overlay. */
  setCurlElements?(elements: { curlHost: HTMLElement | null; shadow: HTMLElement | null }): void;
  /**
   * A page turn. With `animate` the strip slides across a whole page — or across
   * a chapter seam — so both pages stay on screen; in `curl` mode the outgoing
   * spread stays pinned and peels away via conical clip; otherwise the next page
   * or chapter is shown straight away. Resolves with `true` when the page, scroll
   * position, or chapter actually moved, or `false` when blocked at a boundary
   * or canceled/superseded.
   */
  turnPage(
    direction: TurnDirection,
    options?: {
      animate?: boolean | undefined;
      transition?: PageTransition | undefined;
      spread?: boolean | undefined;
    },
  ): Promise<boolean>;
  /** Whether the current chapter has another page that way, without leaving it. */
  canTurnInPlace(direction: TurnDirection): boolean;
  /** Whether any rendered chapter frame currently holds a non-collapsed selection. */
  hasSelection(): boolean;
  /** Starts a live scrub from where the strip is now. */
  beginScrub(options?: {
    transition?: PageTransition | undefined;
    spread?: boolean | undefined;
  }): void;
  /** Follows the fingers: px of travel, signed, from where the scrub began. */
  scrubTo(displacement: number): void;
  /** Settles on the committed page, or springs back to where the scrub began. */
  endScrub(committed: TurnDirection | null): Promise<void>;
  setReadingMode(mode: EpubReadingMode): Promise<void>;
  /**
   * How many pages Two pages shows. The viewer decides from the reading measure;
   * other modes always show one.
   */
  setColumns(columns: 1 | 2): Promise<void> | void;
  /** `theme` must already be resolved: `auto` renders as Light. */
  setPreferences(preferences: ReadingPreferences): Promise<void> | void;
  /**
   * Marks a range; an underline draws only a line under the text. A mark with
   * `hasNote` also draws a dot where it ends, so a note shows on the page.
   */
  highlight(
    annotationId: string,
    cfiRange: string,
    color: string,
    style?: AnnotationStyle,
    options?: { hasNote?: boolean },
  ): void;
  removeHighlight(cfiRange: string, style?: AnnotationStyle): void;
  /** Whether a highlight's marks are on screen; the marks draw after `display` resolves. */
  setPulse(annotationId: string, pulsing: boolean): boolean;
  clearSelection(): void;
  /** The box around the selected text, in the top window's coordinates. */
  selectionRect(): ViewportRect | null;
  resize(width: number, height: number): void;
  onSelection(listener: (selection: EpubSelection | null) => void): void;
  /** A click on a highlight or underline, with the box around its marks. */
  onMarkClick(listener: (annotationId: string, rect: ViewportRect | null) => void): void;
  /**
   * The primary button going down and up inside a chapter frame. Returning `true`
   * on `down` cancels the native chapter gesture (preserving iframe selection while
   * prompting to save or discard an unsaved note draft, #198).
   */
  onPointer(listener: (down: boolean) => boolean | void): void;
  onLocation(listener: (location: EpubLocation) => void): void;
  onKeyDown(listener: (event: KeyboardEvent) => void): void;
  /**
   * Right clicks in a chapter frame. A frame is a document of its own, so its
   * `contextmenu` never reaches the window the rest of the app listens on.
   */
  onContextMenu(listener: (event: MouseEvent) => void): void;
  /** Pointer events in a chapter frame, in the top window's coordinates. */
  onGesture(listener: (sample: PageGestureSample) => void): void;
  /** Primary button release inside a chapter frame when press began outside it. */
  onFramePointerUp?(listener: (sample: EpubFramePointerUp) => void): void;
  /** Wheel events in a chapter frame; the listener reports whether it used one. */
  onWheel(listener: (wheel: WheelSample) => boolean): void;
  /** The copyable `<pre>` code block currently hovered or focused in a chapter frame, or null. */
  onCodeBlockHover?(listener: (block: EpubCodeBlockHover | null) => void): void;
  /** Notifies when a jump temporarily reveals a hidden translation/original block, or when that reveal clears (#274, #286). */
  onHiddenTranslationRevealed?(
    listener: (revealed: boolean, kind?: 'translation' | 'original') => void,
  ): void;
  /**
   * Stable in-flow slots inside `.epub-container` before and after the chapter frame
   * in vertical Scroll mode so React can render Previous/Next chapter controls (#258).
   */
  readonly scrollNavSlots?: { readonly prev: HTMLElement; readonly next: HTMLElement };
  /** Active scroll axis in Scroll mode (`horizontal` for vertical-rl chapters). */
  scrollAxis?(): 'vertical' | 'horizontal';
  /** The cursor over the chapter frames, such as a page-turn hint. */
  setCursor(cursor: string): void;
  destroy(): void;
}

/**
 * The gap epub.js leaves between paginated pages, half of it on each outer edge.
 * Its default, `width / 12`, wastes wide screens; this is the spine gutter.
 */
const PAGINATED_GAP_PX = PAGE_GUTTER_PX;
/** Scrolled chapters get the same side padding a paginated page has. */
const SCROLLED_HORIZONTAL_PADDING = `${PAGE_GUTTER_PX / 2}px`;

const MODE_FLOW: Record<EpubReadingMode, 'paginated' | 'scrolled-doc'> = {
  spread: 'paginated',
  paged: 'paginated',
  scroll: 'scrolled-doc',
};

/** epub.js shows two pages when spread is `auto` and the width reaches the minimum. */
const spreadFor = (mode: EpubReadingMode, columns: 1 | 2): 'auto' | 'none' =>
  mode === 'spread' && columns === 2 ? 'auto' : 'none';

const BOOK_TYPOGRAPHY_CSS = `
html {
  -webkit-text-size-adjust: 100%;
  text-size-adjust: 100%;
}
body.epubjs-scrolled {
  padding: 24px ${SCROLLED_HORIZONTAL_PADDING} !important;
}
body {
  color: #1c1917;
  font-family: ${DEFAULT_SERIF_STACK};
  font-size: 1.05rem;
  line-height: 1.75;
  letter-spacing: 0.01em;
  overflow-wrap: break-word;
  word-wrap: break-word;
  orphans: 2;
  widows: 2;
  -webkit-font-smoothing: antialiased;
}
p {
  margin-top: 0;
  margin-bottom: 0.85em;
}
h1, h2, h3, h4, h5, h6 {
  line-height: 1.3;
  margin-top: 1.25em;
  margin-bottom: 0.5em;
  break-after: avoid;
  page-break-after: avoid;
  break-inside: avoid;
  page-break-inside: avoid;
}
img, svg, video, figure, table, blockquote {
  max-width: 100%;
  break-inside: avoid;
  page-break-inside: avoid;
}
blockquote {
  margin: 1em 1.25em;
  padding-left: 0.875em;
  border-left: 2px solid rgba(28, 25, 23, 0.2);
}
pre, code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.9em;
}
pre {
  max-width: 100%;
  box-sizing: border-box;
  margin: 0.9em 0;
  padding: 0.75em 0.9em;
  border-radius: 6px;
  line-height: 1.5;
  tab-size: 4;
  background-color: #f3f1eb;
  border: 1px solid rgba(28, 25, 23, 0.12);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: normal;
  hyphens: none;
  -webkit-hyphens: none;
  text-indent: 2ch hanging each-line;
}
pre:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 2px;
}
pre code {
  background: transparent;
  border: 0;
  padding: 0;
  font-size: inherit;
  line-height: inherit;
  white-space: inherit;
  overflow-wrap: inherit;
  word-break: inherit;
}
pre a[aria-hidden="true"],
pre a[aria-hidden="true"] * {
  -webkit-user-drag: none;
  user-drag: none;
  -webkit-user-select: text;
  user-select: text;
  cursor: text;
}
`;

/**
 * Precedence between book styles and user appearance preferences:
 * 1. Base defaults (`data-synapse-typography`) are prepended before the book's own
 *    stylesheets so unstyled chapters read cleanly while book structural rules
 *    (`h1`–`h6`, `pre`, `code`, `blockquote`, tables, figures) win the cascade.
 * 2. User appearance preferences (`data-synapse-preferences`) are appended at the
 *    end of `<head>` so user-chosen theme colors, font family, font size, and line
 *    spacing take precedence on reflowable prose (`html`, `body`, `p`, `li`, `dd`,
 *    `dt`, `blockquote`), while preserving monospace `pre`/`code` and heading scale.
 * 3. Fixed-layout (`rendition:layout === 'pre-paginated'`) chapters skip reflowable
 *    font/line-spacing overrides so fixed coordinates and page geometry stay intact.
 */
function buildPreferencesCss(
  preferences: ReadingPreferences,
  isFixedLayout: boolean,
  options?: { baseRootPx?: number },
): string {
  const theme = resolveReadingTheme(preferences.theme, false);
  const palette = PAGE_PALETTES[theme];
  // Sepia: white figure backgrounds take the paper color.
  // Dark (reflowable): give transparent figures/inline SVGs a Light paper backing so
  // black-on-transparent equations and diagrams stay readable (#251); opaque photos
  // cover the backing unchanged. Fixed-layout layers keep transparent stacking.
  const darkDimRule = preferences.dimImages ? 'img, svg, video { filter: brightness(0.85); }' : '';
  const imageRule =
    theme === 'sepia'
      ? 'img, svg image { mix-blend-mode: multiply; }'
      : theme === 'dark'
        ? isFixedLayout
          ? darkDimRule
          : `
img {
  background-color: ${PAGE_PALETTES.light.background};
}
svg {
  background-color: ${PAGE_PALETTES.light.background};
  color: ${PAGE_PALETTES.light.text};
  border-radius: 3px;
}
svg svg {
  background-color: transparent;
  border-radius: 0;
  filter: none;
}
${darkDimRule}`
        : '';
  if (isFixedLayout) {
    return `
html, body {
  background-color: ${palette.background};
}
${imageRule}
`;
  }
  const stack = fontStack(preferences.fontFamily);
  const scale = preferences.fontSize / 100;
  // Base body size in px so books declaring `html { font-size: 62.5% }` still open
  // at the same 16.8px body size at 100% (#257). When calibrated, `html` scales
  // proportionally from its own baseline so `rem`-sized paragraphs/headings scale too.
  const bodyPx = (DEFAULT_EPUB_BODY_PX * scale).toFixed(3);
  const rootSizeRule =
    options?.baseRootPx !== undefined
      ? `font-size: ${(options.baseRootPx * scale).toFixed(3)}px !important;`
      : '';
  const lineSpacing = preferences.lineSpacing.toFixed(2);
  // Justified text needs hyphenation, or word spacing turns uneven. When Justify is
  // off, do not force `start !important` on every `<p>` (which would crush centered
  // titles and right-aligned epigraphs); `applyChapterJustify` replaces only blocks
  // whose computed alignment is `justify` (#257).
  const alignment = preferences.justify
    ? 'p { text-align: justify; hyphens: auto; -webkit-hyphens: auto; }'
    : '';
  const codeThemeCss =
    theme === 'sepia'
      ? `
pre {
  background-color: #ebe1c8 !important;
  border: 1px solid rgba(67, 52, 34, 0.2) !important;
  color: #433422 !important;
}
div.sourceCode, .code-area-container {
  background-color: transparent !important;
}`
      : theme === 'dark'
        ? `
pre {
  background-color: #202024 !important;
  border: 1px solid rgba(228, 228, 231, 0.16) !important;
  color: #e4e4e7 !important;
}
div.sourceCode, .code-area-container {
  background-color: transparent !important;
}`
        : '';
  return `
html {
  color-scheme: ${palette.colorScheme};
  ${rootSizeRule}
}
html, body {
  background-color: ${palette.background} !important;
  color: ${palette.text} !important;
}
body {
  ${stack ? `font-family: ${stack} !important;` : ''}
  font-size: ${bodyPx}px !important;
  line-height: ${lineSpacing} !important;
  --synapse-body-font-size: ${bodyPx}px;
  --synapse-line-height: ${lineSpacing};
}
p, li, dd, dt, blockquote {
  ${stack ? 'font-family: inherit !important;' : ''}
  line-height: ${lineSpacing} !important;
}
${alignment}
body:not(.epubjs-scrolled) table[${WIDE_TABLE_ATTR}="true"] {
  display: block !important;
  width: 100% !important;
  max-width: 100% !important;
  overflow-x: auto !important;
  overflow-y: hidden !important;
  box-sizing: border-box !important;
  -webkit-overflow-scrolling: touch;
}
a {
  color: inherit;
}
blockquote {
  border-left-color: ${palette.border} !important;
}
pre {
  overflow: visible !important;
  max-width: 100% !important;
  box-sizing: border-box !important;
  font-size: 0.875em !important;
  line-height: 1.5 !important;
  white-space: pre-wrap !important;
  overflow-wrap: anywhere !important;
  word-break: normal !important;
  hyphens: none !important;
  -webkit-hyphens: none !important;
  text-indent: 2ch hanging each-line !important;
  break-inside: auto !important;
  page-break-inside: auto !important;
}
pre:focus-visible {
  outline: 2px solid currentColor !important;
  outline-offset: 2px !important;
}
pre code {
  font-size: inherit !important;
  line-height: inherit !important;
  white-space: inherit !important;
  overflow-wrap: inherit !important;
  word-break: inherit !important;
  background-color: transparent !important;
}
div:has(> pre), figure:has(> pre), blockquote:has(> pre) {
  overflow: visible !important;
  break-inside: auto !important;
  page-break-inside: auto !important;
}
pre a[aria-hidden="true"],
pre a[aria-hidden="true"] * {
  -webkit-user-drag: none !important;
  user-drag: none !important;
  -webkit-user-select: text !important;
  user-select: text !important;
  cursor: text !important;
}
${codeThemeCss}
${imageRule}
`;
}

/**
 * Hyphenation needs the text's language. A chapter that does not declare one
 * takes the book's.
 */
function applyLanguage(chapter: Document, language: string | undefined): void {
  const root = chapter.documentElement;
  if (!root || !language) return;
  if (root.getAttribute('lang') || root.getAttribute('xml:lang')) return;
  root.setAttribute('lang', language);
  root.setAttribute('data-synapse-inferred-lang', 'true');
}

/**
 * Prepends iBooks-like reflow defaults before the chapter's own stylesheets so
 * unstyled books read cleanly while author-supplied rules still win the cascade.
 */
function applyBookTypography(chapter: Document): void {
  const head = chapter.querySelector('head') ?? chapter.documentElement;
  if (!head) return;
  const namespace = chapter.documentElement?.namespaceURI;
  const style = namespace
    ? chapter.createElementNS(namespace, 'style')
    : chapter.createElement('style');
  style.setAttribute('data-synapse-typography', 'true');
  style.textContent = BOOK_TYPOGRAPHY_CSS;
  head.insertBefore(style, head.firstChild);
}

function applyUserPreferencesToDocument(
  chapter: Document,
  preferences: ReadingPreferences,
  isFixedLayout: boolean,
  options?: { baseRootPx?: number },
): Element | null {
  const head = chapter.querySelector('head') ?? chapter.documentElement;
  if (!head) return null;
  let style = chapter.querySelector('style[data-synapse-preferences="true"]');
  if (!style) {
    const namespace = chapter.documentElement?.namespaceURI;
    style = namespace
      ? chapter.createElementNS(namespace, 'style')
      : chapter.createElement('style');
    style.setAttribute('data-synapse-preferences', 'true');
    head.appendChild(style);
  }
  style.textContent = buildPreferencesCss(preferences, isFixedLayout, options);
  return style;
}

/**
 * Calibrates and applies reflowable font scaling (including `pt`, `px`, and
 * `rem` under `62.5%` roots) plus selective Justify-off overrides on a live
 * chapter document (#257). Returns true when inline font scaling mutated DOM.
 */
function applyLiveChapterTypography(
  chapter: Document,
  preferences: ReadingPreferences,
  isFixedLayout: boolean,
): { fontScaled: boolean; baseRootPx: number | undefined } {
  const prefsStyle = applyUserPreferencesToDocument(chapter, preferences, isFixedLayout);
  if (isFixedLayout || !prefsStyle || !chapter.defaultView) {
    return { fontScaled: false, baseRootPx: undefined };
  }
  const calibration = calibrateChapterTypography(chapter, prefsStyle, (fontSize, baseRootPx) =>
    buildPreferencesCss({ ...preferences, fontSize }, false, { baseRootPx }),
  );
  const baseRootPx = calibration?.baseRootPx;
  if (baseRootPx !== undefined) {
    prefsStyle.textContent = buildPreferencesCss(preferences, false, { baseRootPx });
  }
  const fontScaled = applyChapterFontScale(calibration, preferences.fontSize);
  applyChapterJustify(chapter, preferences.justify);
  return { fontScaled, baseRootPx };
}

function removeBilingualStylesFromDocument(chapter: Document): void {
  for (const style of chapter.querySelectorAll(`style[${BILINGUAL_STYLE_ATTR}="true"]`)) {
    style.remove();
  }
}

function applyBilingualStylesToDocument(
  chapter: Document,
  preferences: ReadingPreferences,
  allSecondaryLanguages?: readonly string[],
  enabledSecondaryLanguages?: readonly string[] | null,
): void {
  const head = chapter.querySelector('head') ?? chapter.documentElement;
  if (!head) return;
  let style = chapter.querySelector(`style[${BILINGUAL_STYLE_ATTR}="true"]`);
  if (!style) {
    const namespace = chapter.documentElement?.namespaceURI;
    style = namespace
      ? chapter.createElementNS(namespace, 'style')
      : chapter.createElement('style');
    style.setAttribute(BILINGUAL_STYLE_ATTR, 'true');
  }
  const prefsStyle = chapter.querySelector('style[data-synapse-preferences="true"]');
  if (prefsStyle && prefsStyle.parentNode === head) {
    if (prefsStyle.nextSibling !== style) {
      head.insertBefore(style, prefsStyle.nextSibling);
    }
  } else if (style.parentNode !== head) {
    head.appendChild(style);
  }
  style.textContent = buildBilingualCss(preferences.theme, preferences.epubBilingualView, {
    ...(allSecondaryLanguages ? { allSecondaryLanguages } : {}),
    ...(enabledSecondaryLanguages !== undefined ? { enabledSecondaryLanguages } : {}),
  });
}

async function loadOpfXml(book: ReturnType<typeof ePub>): Promise<string | Document | null> {
  const rawBook = book as unknown as {
    container?: { packagePath?: string };
    path?: { toString?: () => string };
    archive?: { getText?: (url: string) => Promise<string> | undefined };
    load?: (path: string) => Promise<unknown>;
  };
  const packagePath = rawBook.container?.packagePath?.trim() || rawBook.path?.toString?.()?.trim();
  if (!packagePath) return null;
  const rootedPath = packagePath.startsWith('/') ? packagePath : `/${packagePath}`;
  try {
    if (typeof rawBook.archive?.getText === 'function') {
      const text = await rawBook.archive.getText(rootedPath);
      if (typeof text === 'string' && text.trim()) return text;
    }
  } catch {
    // Fall back to book.load below.
  }
  try {
    if (typeof rawBook.load === 'function') {
      const loaded = await rawBook.load(rootedPath);
      if (typeof loaded === 'string') return loaded;
      if (loaded && typeof loaded === 'object' && 'documentElement' in loaded) {
        return loaded as Document;
      }
    }
  } catch {
    return null;
  }
  return null;
}

const isHiddenInVisibility = (el: Element, visibility: BilingualVisibility): boolean =>
  findHiddenBilingualAncestor(el, visibility, { ignoreReveal: true }) !== null;

/**
 * Finds the first rendered, visible text point inside `el` under `visibility`,
 * skipping blocks that will be hidden by `visibility`, hidden elements, and
 * zero-box text runs when live layout metrics are available.
 */
function findFirstVisibleTextPoint(
  chapterDoc: Document,
  el: Element,
  visibility: BilingualVisibility,
): { node: Text; offset: number } | null {
  if (isSubtreeUnrendered(el, chapterDoc, { ignoreHiddenBilingual: true })) return null;
  if (isHiddenInVisibility(el, visibility)) return null;
  const bodyRect = chapterDoc.body?.getBoundingClientRect?.();
  const hasLiveLayout = bodyRect !== undefined && bodyRect.width > 0 && bodyRect.height > 0;
  const walker = chapterDoc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    const firstNonSpace = text.data.search(/\S/);
    if (firstNonSpace < 0) continue;
    const parent = text.parentElement;
    if (!parent) continue;
    if (isHiddenInVisibility(parent, visibility)) continue;
    if (!isElementRenderedVisible(parent, chapterDoc, { ignoreHiddenBilingual: true })) continue;
    if (hasLiveLayout && isElementRenderedVisible(parent, chapterDoc)) {
      const range = chapterDoc.createRange();
      const trimmedEnd = text.data.trimEnd().length;
      range.setStart(text, firstNonSpace);
      range.setEnd(text, Math.max(firstNonSpace + 1, trimmedEnd));
      const rects = Array.from(range.getClientRects());
      if (!rects.some((rect) => rect.width > 0 && rect.height > 0)) continue;
    }
    return { node: text, offset: firstNonSpace };
  }
  return null;
}

const hasVisibleTextInVisibility = (
  chapterDoc: Document,
  el: Element,
  visibility: BilingualVisibility,
): boolean => findFirstVisibleTextPoint(chapterDoc, el, visibility) !== null;

function findFallbackVisibleBlock(
  hiddenBlock: Element,
  chapterDoc: Document,
  visibility: BilingualVisibility,
): Element | null {
  const body = chapterDoc.body;
  let anchor: Element = hiddenBlock;

  // Prefer the visible counterpart in the exact same bilingual pair/group so
  // switching between Both, Original, Translation, or trilingual languages
  // keeps the reader on the same paragraph pair (#286).
  const groupId = hiddenBlock.getAttribute(BILINGUAL_GROUP_ATTR);
  if (groupId && body) {
    for (const member of body.querySelectorAll(`[${BILINGUAL_GROUP_ATTR}="${groupId}"]`)) {
      if (member === hiddenBlock || member.localName.toLowerCase() === 'br') continue;
      if (
        !isHiddenInVisibility(member, visibility) &&
        hasVisibleTextInVisibility(chapterDoc, member, visibility)
      ) {
        return member;
      }
    }
  }

  // For inline elements inside a shared block (e.g.
  // `<li>Original<br/><span lang="zh">译文</span></li>` or
  // `<td><span lang="it">…</span></td>`), prefer visible text inside the same
  // containing block first, and otherwise anchor sibling lookup on that block.
  if (!BILINGUAL_BLOCK_LEVEL_TAGS.has(hiddenBlock.localName.toLowerCase())) {
    for (
      let cur = hiddenBlock.parentElement;
      cur && cur !== body && cur !== chapterDoc.documentElement;
      cur = cur.parentElement
    ) {
      if (!BILINGUAL_BLOCK_LEVEL_TAGS.has(cur.localName.toLowerCase())) continue;
      if (isHiddenInVisibility(cur, visibility)) continue;
      if (hasVisibleTextInVisibility(chapterDoc, cur, visibility)) {
        return cur;
      }
      anchor = cur;
      break;
    }
  }

  const pairRole = anchor.getAttribute(BILINGUAL_PAIR_ATTR);
  if (pairRole === 'follow') {
    const prev = anchor.previousElementSibling;
    if (
      prev &&
      !isHiddenInVisibility(prev, visibility) &&
      hasVisibleTextInVisibility(chapterDoc, prev, visibility)
    ) {
      return prev;
    }
  } else if (pairRole === 'lead') {
    const next = anchor.nextElementSibling;
    if (
      next &&
      !isHiddenInVisibility(next, visibility) &&
      hasVisibleTextInVisibility(chapterDoc, next, visibility)
    ) {
      return next;
    }
  }

  for (let prev = anchor.previousElementSibling; prev; prev = prev.previousElementSibling) {
    if (
      !isHiddenInVisibility(prev, visibility) &&
      hasVisibleTextInVisibility(chapterDoc, prev, visibility)
    ) {
      return prev;
    }
  }
  for (let next = anchor.nextElementSibling; next; next = next.nextElementSibling) {
    if (
      !isHiddenInVisibility(next, visibility) &&
      hasVisibleTextInVisibility(chapterDoc, next, visibility)
    ) {
      return next;
    }
  }

  if (!body) return null;
  let before: Element | null = null;
  let after: Element | null = null;
  for (const el of body.querySelectorAll(
    'h1, h2, h3, h4, h5, h6, p, li, blockquote, dd, dt, td, th, caption, figcaption, div, section, article, aside',
  )) {
    if (el === anchor || el === hiddenBlock) continue;
    if (isHiddenInVisibility(el, visibility) || el.contains(anchor) || el.contains(hiddenBlock)) {
      continue;
    }
    if (!hasVisibleTextInVisibility(chapterDoc, el, visibility)) continue;
    const pos = anchor.compareDocumentPosition(el);
    if ((pos & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
      after = el;
      break;
    }
    if ((pos & Node.DOCUMENT_POSITION_PRECEDING) !== 0) {
      before = el;
    }
  }
  return before ?? after;
}

function mapToc(items: readonly NavItem[], prefix = 'toc'): EpubTocItem[] {
  return items.map((item, index) => {
    const id = item.id?.trim() || `${prefix}-${index}`;
    return {
      id,
      label: item.label.trim(),
      href: item.href.trim(),
      children: item.subitems ? mapToc(item.subitems, id) : [],
    };
  });
}

function findTocLabel(items: readonly EpubTocItem[], href: string): string | null {
  const cleanHref = (href.split('#')[0] ?? '').replace(/^(\.\/|\/)+/, '');
  for (const item of items) {
    const cleanTarget = (item.href.split('#')[0] ?? '').replace(/^(\.\/|\/)+/, '');
    if (
      cleanHref &&
      cleanTarget &&
      (cleanHref === cleanTarget ||
        cleanHref.endsWith(`/${cleanTarget}`) ||
        cleanTarget.endsWith(`/${cleanHref}`))
    ) {
      return item.label;
    }
    const nested = findTocLabel(item.children, href);
    if (nested) return nested;
  }
  return null;
}

/** A chapter's readable text, with the text node behind each stretch of it. */
function collectText(
  chapterDoc: Document,
  options?: {
    skipHiddenBilingual?: boolean;
    hiddenBilingualVisibility?: BilingualVisibility;
  },
): {
  fullText: string;
  nodes: { node: Text; start: number; end: number }[];
} {
  const nodes: { node: Text; start: number; end: number }[] = [];
  let fullText = '';
  const hiddenVisibility =
    options?.hiddenBilingualVisibility ??
    (options?.skipHiddenBilingual ? { view: 'original' as const } : undefined);
  forEachReadableText(chapterDoc, (node) => {
    if (
      hiddenVisibility &&
      findHiddenBilingualAncestor(node.parentElement, hiddenVisibility, { ignoreReveal: true }) !==
        null
    ) {
      return;
    }
    const start = fullText.length;
    fullText += node.data;
    nodes.push({ node, start, end: fullText.length });
  });
  return { fullText, nodes };
}

/** Counts a chapter's text as `collectText` would, without building it. */
function countText(chapterDoc: Document): SectionTextCount {
  const counter = new TextCounter();
  const hasSecondary = chapterDoc.body?.querySelector(`[${BILINGUAL_ATTR}="secondary"]`) !== null;
  const primaryCounter = hasSecondary ? new TextCounter() : null;
  const breakdownAcc = hasSecondary ? new BilingualBreakdownAccumulator() : null;
  forEachReadableText(chapterDoc, (node) => {
    counter.add(node.data);
    if (primaryCounter && node.parentElement?.closest(`[${BILINGUAL_ATTR}="secondary"]`) === null) {
      primaryCounter.add(node.data);
    }
    if (breakdownAcc) {
      breakdownAcc.add(node.parentElement, node.data);
    }
  });
  const total = counter.result();
  if (primaryCounter) {
    const primary = primaryCounter.result();
    return {
      characters: total.characters,
      cjk: total.cjk,
      primaryCharacters: primary.characters,
      primaryCjk: primary.cjk,
      ...(breakdownAcc ? { bilingualBreakdown: breakdownAcc.snapshot() } : {}),
    };
  }
  return total;
}

interface LoadableSection {
  href: string;
  document?: Document;
  contents?: Element;
  load(request: unknown): Promise<Element>;
  unload(): void;
  cfiFromRange(range: Range): string;
  cfiFromElement?(element: Element): string;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const NOTE_MARKER_RADIUS = 3.5;

/** What epub.js' marks-pane hands back for a drawn mark: an SVG group it redraws. */
export interface PaneMark {
  element: SVGGElement | null;
  range?: Range | undefined;
  filteredRanges?: (() => DOMRect[]) | undefined;
  render(): void;
}

/** The epub.js annotation behind a mark; it reattaches each time its chapter renders. */
export interface RenditionAnnotation {
  mark?: PaneMark | undefined;
  on(type: 'attach', listener: (mark: PaneMark | undefined) => void): void;
}

const decoratedMarks = new WeakSet<PaneMark>();
const clippedMarks = new WeakSet<PaneMark>();

/**
 * Clips mark rects horizontally to an enclosing wide table's visible box so
 * highlights inside a horizontally scrolled table track the cell without
 * bleeding across the spine or page edge (#252).
 */
function clipRectsToWideTable(range: Range | undefined, rects: DOMRect[]): DOMRect[] {
  if (!range || rects.length === 0) return rects;
  const startNode = range.startContainer;
  const startEl =
    startNode.nodeType === Node.ELEMENT_NODE ? (startNode as Element) : startNode.parentElement;
  const wideTable = startEl?.closest?.(`table[${WIDE_TABLE_ATTR}="true"]`);
  if (!wideTable) return rects;
  const bounds = wideTable.getBoundingClientRect();
  if (bounds.width <= 0) return [];
  const clipped: DOMRect[] = [];
  for (const rect of rects) {
    const left = Math.max(rect.left, bounds.left);
    const right = Math.min(rect.right, bounds.right);
    if (right - left <= 0.5) continue;
    if (left === rect.left && right === rect.right) {
      clipped.push(rect);
    } else {
      clipped.push(new DOMRect(left, rect.top, right - left, rect.height));
    }
  }
  return clipped;
}

function decorateWithWideTableClip(annotation: RenditionAnnotation) {
  const wrap = (mark: PaneMark | undefined) => {
    if (!mark || clippedMarks.has(mark) || typeof mark.filteredRanges !== 'function') return;
    clippedMarks.add(mark);
    const originalFilteredRanges = mark.filteredRanges.bind(mark);
    mark.filteredRanges = () => clipRectsToWideTable(mark.range, originalFilteredRanges());
    mark.render();
  };
  wrap(annotation.mark);
  annotation.on('attach', wrap);
}

/** A dot just past the end of the mark's last line box, in the highlight's color. */
function drawNoteMarker(mark: PaneMark, color: string) {
  const group = mark.element;
  const boxes = group?.querySelectorAll('rect');
  const last = boxes?.[boxes.length - 1];
  if (!group || !last) return;
  const right = Number(last.getAttribute('x')) + Number(last.getAttribute('width'));
  const top = Number(last.getAttribute('y'));
  if (!Number.isFinite(right) || !Number.isFinite(top)) return;
  const dot = group.ownerDocument.createElementNS(SVG_NS, 'circle');
  dot.setAttribute('data-note-marker', '');
  dot.setAttribute('cx', String(right + NOTE_MARKER_RADIUS));
  dot.setAttribute('cy', String(top + NOTE_MARKER_RADIUS));
  dot.setAttribute('r', String(NOTE_MARKER_RADIUS));
  // The group's translucent fill and stroke are inherited; the dot is solid.
  dot.setAttribute('fill', color);
  dot.setAttribute('fill-opacity', '1');
  dot.setAttribute('stroke', 'rgba(0, 0, 0, 0.55)');
  dot.setAttribute('stroke-opacity', '1');
  dot.setAttribute('stroke-width', '1');
  group.appendChild(dot);
}

/**
 * marks-pane clears and redraws a mark's rects on every resize, and epub.js
 * makes a new mark each time the chapter renders, so the dot is drawn by
 * wrapping each mark's `render` rather than once.
 */
export function decorateWithNoteMarker(annotation: RenditionAnnotation, color: string) {
  const decorate = (mark: PaneMark | undefined) => {
    if (!mark || decoratedMarks.has(mark)) return;
    decoratedMarks.add(mark);
    const render = mark.render.bind(mark);
    mark.render = () => {
      render();
      drawNoteMarker(mark, color);
    };
    mark.render();
  };
  decorate(annotation.mark);
  annotation.on('attach', decorate);
}

const toBuffer = async (source: DocumentSource): Promise<ArrayBuffer> => {
  if (source.kind === 'url') return (await fetch(source.url)).arrayBuffer();
  // A copy, because the archive reader may hold on to it after this tab closes.
  return source.bytes.slice().buffer as ArrayBuffer;
};

/**
 * Links resolve against this, not the frame's base. A chapter is a `srcdoc` frame
 * whose base is the app's page, and a packaged app is served from `tauri://localhost`,
 * whose origin is the opaque `"null"`, so neither can anchor a relative URL.
 */
const BOOK_ORIGIN = 'https://book.invalid';

function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    // A malformed escape is matched as written.
    return path;
  }
}

/**
 * Where a relative link in the chapter at `chapterHref` points, as a book path with
 * its query and fragment (`/OEBPS/notes.xhtml#fn1`), or null when it leaves the book.
 * The path is decoded so it compares with the manifest's hrefs, which are often not.
 */
export function resolveChapterLink(raw: string, chapterHref: string | undefined): string | null {
  if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) return null;
  try {
    const chapterBase = new URL(`/${(chapterHref ?? '').replace(/^\/+/, '')}`, BOOK_ORIGIN);
    const href = new URL(raw, chapterBase);
    if (href.origin !== BOOK_ORIGIN) return null;
    return `${decodePath(href.pathname)}${href.search}${href.hash}`;
  } catch {
    return null;
  }
}

/** Whether `path` names this spine item, written relative or rooted, encoded or not. */
function isSpinePath(item: { href: string; canonical?: string }, path: string): boolean {
  const clean = decodePath(path.replace(/^(\.\/|\/)+/, ''));
  if (!clean) return false;
  const href = decodePath(item.href);
  return (
    href === clean ||
    (item.canonical !== undefined && decodePath(item.canonical) === clean) ||
    href.endsWith(`/${clean}`) ||
    clean.endsWith(`/${href}`)
  );
}

function stripCloneIdentifiers(root: Element, removeScripts = false): void {
  if (removeScripts) {
    for (const script of root.querySelectorAll('script')) script.remove();
  }
  for (const candidate of [root, ...root.querySelectorAll('*')]) {
    candidate.removeAttribute('id');
    candidate.removeAttribute('data-annotation-id');
    candidate.classList.remove('anchor-pulse');
  }
}

function inlineStyleSheets(srcDoc: Document, dstDoc: Document): void {
  for (const base of srcDoc.head?.querySelectorAll('base') ?? []) {
    dstDoc.head?.appendChild(dstDoc.importNode(base, true));
  }
  for (const sheet of Array.from(srcDoc.styleSheets)) {
    try {
      const cssText = Array.from(sheet.cssRules)
        .map((rule) => rule.cssText)
        .join('\n');
      if (cssText) {
        const style = dstDoc.createElement('style');
        if (
          sheet.ownerNode instanceof Element &&
          sheet.ownerNode.hasAttribute(BILINGUAL_STYLE_ATTR)
        ) {
          style.setAttribute(BILINGUAL_STYLE_ATTR, 'true');
        }
        style.textContent = cssText;
        dstDoc.head?.appendChild(style);
      }
    } catch {
      const owner = sheet.ownerNode;
      if (
        owner &&
        (owner instanceof HTMLStyleElement ||
          (owner instanceof Element && owner.localName.toLowerCase() === 'style') ||
          (owner instanceof HTMLLinkElement && owner.rel === 'stylesheet'))
      ) {
        dstDoc.head?.appendChild(dstDoc.importNode(owner, true));
      }
    }
  }
}

function mirrorLiveFrame(view: HTMLElement, viewClone: HTMLElement, doc: Document): void {
  const liveFrame = view.querySelector('iframe');
  const liveDoc = liveFrame?.contentDocument;
  if (!liveFrame || !liveDoc) return;

  // ADR 0005: inert read-only mirror (`allow-same-origin` only, never `allow-scripts`).
  const mirrorFrame = doc.createElement('iframe');
  mirrorFrame.setAttribute('sandbox', 'allow-same-origin');
  mirrorFrame.setAttribute('aria-hidden', 'true');
  mirrorFrame.tabIndex = -1;
  if (liveFrame.width) mirrorFrame.width = liveFrame.width;
  if (liveFrame.height) mirrorFrame.height = liveFrame.height;
  mirrorFrame.style.cssText = `${liveFrame.style.cssText};pointer-events:none;border:0;`;
  viewClone.appendChild(mirrorFrame);

  let mirrorDoc = mirrorFrame.contentDocument;
  if (!mirrorDoc) return;
  // XHTML chapter docs run in CSS1Compat even when `liveDoc.doctype` is null,
  // whereas fresh `about:blank` iframes start in BackCompat (Quirks Mode).
  if (liveDoc.compatMode === 'CSS1Compat' && mirrorDoc.compatMode !== 'CSS1Compat') {
    try {
      mirrorDoc.open();
      mirrorDoc.write('<!DOCTYPE html><html><head></head><body></body></html>');
      mirrorDoc.close();
      mirrorDoc = mirrorFrame.contentDocument;
    } catch {
      // Keep default blank document if the host restricts document.open().
    }
  }
  if (!mirrorDoc) return;
  const srcRoot = liveDoc.documentElement;
  const dstRoot = mirrorDoc.documentElement;
  dstRoot.className = srcRoot.className;
  dstRoot.style.cssText = srcRoot.style.cssText;
  if (srcRoot.lang) dstRoot.lang = srcRoot.lang;
  if (srcRoot.dir) dstRoot.dir = srcRoot.dir;

  inlineStyleSheets(liveDoc, mirrorDoc);

  if (liveDoc.body) {
    const bodyClone = mirrorDoc.importNode(liveDoc.body, true);
    for (const script of bodyClone.querySelectorAll('script')) script.remove();
    for (const pre of bodyClone.querySelectorAll('[data-synapse-tabindex]')) {
      pre.removeAttribute('tabindex');
      pre.removeAttribute('data-synapse-tabindex');
    }
    mirrorDoc.body.replaceWith(bodyClone);
  }
}

export async function openEpubDocument(
  source: DocumentSource,
  element: HTMLElement,
  initialMode: EpubReadingMode = 'spread',
  initialPreferences: ReadingPreferences = DEFAULT_READING_PREFERENCES,
  initialColumns: 1 | 2 = 2,
  initialBilingualSwapped = false,
  initialBilingualActiveLanguages: readonly string[] | null = null,
): Promise<EpubHandle> {
  const buffer = await toBuffer(source);
  await inspectEpubArchive(buffer);
  const book = ePub(buffer);
  try {
    await awaitEpubBookReady(book as unknown as Parameters<typeof awaitEpubBookReady>[0]);
  } catch (cause) {
    try {
      book.destroy();
    } catch {
      // Ignore cleanup errors from a failed book open.
    }
    throw cause;
  }
  const metadataLayout = (
    book.packaging as unknown as { metadata?: { layout?: string } } | undefined
  )?.metadata?.layout;
  const language = (
    book.packaging as unknown as { metadata?: { language?: string } } | undefined
  )?.metadata?.language?.trim();
  const rawMetadataTitle = (
    book.packaging as unknown as { metadata?: { title?: unknown } } | undefined
  )?.metadata?.title;
  const metadataTitle = typeof rawMetadataTitle === 'string' ? rawMetadataTitle : null;
  const rawMetadataDirection = (
    book.packaging as unknown as { metadata?: { direction?: unknown } } | undefined
  )?.metadata?.direction;
  const metadataDirection: EpubPageDirection = rawMetadataDirection === 'rtl' ? 'rtl' : 'ltr';
  const isFixedLayout = metadataLayout === 'pre-paginated';
  const opfXml = isFixedLayout ? null : await loadOpfXml(book);
  const opfHint = extractOpfBilingualHint(opfXml, isFixedLayout);
  let currentBilingualSwapped = initialBilingualSwapped;
  let activeSecondaryLanguages: readonly string[] | null = initialBilingualActiveLanguages;
  const chapterAnalyses = new Map<string, ChapterBilingualAnalysis>();
  let chapterAnalysisSeq = 0;
  let cachedBilingualBase: BilingualBookInfo | null = null;
  let detectedBilingualInfo: BilingualBookInfo = {
    isBilingual: false,
    primary: opfHint.languages[0] ?? null,
    secondary: [],
    languages: opfHint.languages,
  };
  let activeBilingualInfo: BilingualBookInfo = detectedBilingualInfo;
  let hasMarkedBilingual = false;
  let bilingualChangeListener: (
    isBilingual: boolean,
    languages?: EpubBilingualLanguages,
  ) => void = () => undefined;
  let currentPreferences: ReadingPreferences = { ...initialPreferences };

  const currentBilingualLanguages = (): EpubBilingualLanguages => ({
    primary: activeBilingualInfo.primary,
    secondary: [...activeBilingualInfo.secondary],
  });

  const bilingualVisibilityFor = (
    view: EpubBilingualView,
    enabledOverride: readonly string[] | null = activeSecondaryLanguages,
  ): BilingualVisibility => {
    const allSecondary = activeBilingualInfo.secondary;
    const enabled =
      allSecondary.length > 1 && enabledOverride !== null
        ? normalizeEnabledSecondaryLanguages(allSecondary, enabledOverride)
        : null;
    return {
      view,
      ...(enabled !== null ? { enabledSecondaryLanguages: enabled } : {}),
    };
  };

  const currentBilingualVisibility = (): BilingualVisibility =>
    bilingualVisibilityFor(currentPreferences.epubBilingualView);

  const isBilingualHidingAnything = (visibility = currentBilingualVisibility()): boolean =>
    hasMarkedBilingual &&
    !isFixedLayout &&
    hasHiddenBilingualContent(visibility, activeBilingualInfo.secondary);

  const applyActiveBilingualStyles = (chapter: Document): void => {
    applyBilingualStylesToDocument(
      chapter,
      currentPreferences,
      activeBilingualInfo.secondary,
      activeBilingualInfo.secondary.length > 1 ? activeSecondaryLanguages : null,
    );
  };

  const bilingualSignature = (info: BilingualBookInfo): string =>
    `${info.isBilingual ? '1' : '0'}|${info.primary ?? ''}|${info.secondary.join(',')}|${info.matchLevel ?? 'primary'}`;

  let lastNotifiedLanguagesSig = '';
  const notifyBilingualState = (nextMarked: boolean): void => {
    const langSig = `${nextMarked ? '1' : '0'}|${activeBilingualInfo.primary ?? ''}|${activeBilingualInfo.secondary.join(',')}`;
    if (nextMarked === hasMarkedBilingual && langSig === lastNotifiedLanguagesSig) return;
    hasMarkedBilingual = nextMarked;
    lastNotifiedLanguagesSig = langSig;
    if (!destroyed) bilingualChangeListener(nextMarked, currentBilingualLanguages());
  };

  let onBilingualConfigRecomputed: (excludeDoc?: Document) => void = () => undefined;

  const processChapterBilingual = (chapter: Document, section?: { href?: string }): void => {
    if (isFixedLayout) return;
    const key = section?.href?.trim() || `doc-${++chapterAnalysisSeq}`;
    const analysis = analyzeBilingualChapter(chapter, opfHint);
    chapterAnalyses.set(key, analysis);

    const resolved = resolveBookBilingualInfo(opfHint, Array.from(chapterAnalyses.values()), false);
    const nextDetected = resolved.isBilingual
      ? resolved
      : cachedBilingualBase?.isBilingual
        ? cachedBilingualBase
        : resolved;
    const nextActive = applyBilingualSwap(nextDetected, currentBilingualSwapped);
    const changed = bilingualSignature(nextActive) !== bilingualSignature(activeBilingualInfo);
    detectedBilingualInfo = nextDetected;
    activeBilingualInfo = nextActive;

    if (activeBilingualInfo.isBilingual) {
      const marked = markBilingualChapter(chapter, activeBilingualInfo, opfHint);
      if (marked) {
        applyActiveBilingualStyles(chapter);
        notifyBilingualState(true);
      } else {
        removeBilingualStylesFromDocument(chapter);
      }
      if (changed) {
        onBilingualConfigRecomputed(chapter);
        if (hasMarkedBilingual) notifyBilingualState(true);
      }
    } else if (changed) {
      clearBilingualChapterMarkers(chapter);
      removeBilingualStylesFromDocument(chapter);
      onBilingualConfigRecomputed(chapter);
    }
  };

  book.spine.hooks.content.register(sanitizeChapter);
  if (!isFixedLayout) {
    book.spine.hooks.content.register((chapter: Document, section?: { href?: string }) => {
      processChapterBilingual(chapter, section);
    });
    book.spine.hooks.content.register(applyBookTypography);
    book.spine.hooks.content.register((chapter: Document) => applyLanguage(chapter, language));
  }
  book.spine.hooks.content.register((chapter: Document) => {
    applyUserPreferencesToDocument(chapter, currentPreferences, isFixedLayout);
    if (
      activeBilingualInfo.isBilingual &&
      chapter.body?.querySelector(`[${BILINGUAL_ATTR}="secondary"]`) !== null
    ) {
      applyActiveBilingualStyles(chapter);
    }
  });

  const toc = mapToc(book.navigation?.toc ?? []);
  const spineItems =
    (
      book.spine as unknown as {
        spineItems?: { href: string; canonical?: string; document?: Document }[];
      }
    ).spineItems ?? [];
  const resolveTarget = (target?: string): string | undefined => {
    if (!target || target.startsWith('epubcfi(')) return target;
    if (book.spine.get(target)) return target;
    const [rawPath = '', fragment] = target.split('#');
    const matched = spineItems.find((item) => isSpinePath(item, rawPath));
    if (!matched) return target;
    return fragment ? `${matched.href}#${fragment}` : matched.href;
  };

  const spineHrefs = spineItems.map((item) => item.href);
  /** Book-wide per-spine TOC metadata (IDs, CFIs, character counts only — zero DOM references). */
  const indexedTocBySpine = new Map<number, IndexedSpineToc>();
  /** Document-scoped DOM boundary cache; GC'd automatically whenever a chapter document unloads. */
  const docBoundariesCache = new WeakMap<Document, SpineDomBoundaryCache>();
  let logicalChaptersCache = buildLogicalChapters(spineHrefs, toc, indexedTocBySpine);
  let tocIndexListener: () => void = () => undefined;
  let pendingFragmentTarget: { href: string; fragment: string } | undefined;

  const cfiOfElement = (
    section: LoadableSection | null | undefined,
    chapterDoc: Document,
    el: Element,
  ): string | null => {
    try {
      if (typeof section?.cfiFromElement === 'function') {
        return section.cfiFromElement(el);
      }
      if (typeof section?.cfiFromRange === 'function') {
        return section.cfiFromRange(createTargetStartRange(chapterDoc, el));
      }
    } catch {
      // Fall through to null.
    }
    return null;
  };

  /**
   * Indexes `spineIndex` from `chapterDoc`.
   *
   * - Stores ONLY pure DOM-free metadata in `indexedTocBySpine` so unloaded background
   *   sections can always be garbage-collected.
   * - When `cacheDomBoundaries` is true (for the live rendered document), stores boundary
   *   `TextPoint`s exclusively in `docBoundariesCache` (`WeakMap<Document, ...>`), avoiding
   *   full-spine DOM rescans on repeated page turns without retaining unloaded documents.
   */
  const ensureSpineTocIndexed = (
    spineIndex: number,
    section: LoadableSection | null | undefined,
    chapterDoc: Document | null | undefined,
    cacheDomBoundaries = false,
  ): { index: IndexedSpineToc; boundaries: SpineDomBoundaryCache | null } | null => {
    if (spineIndex < 0 || spineIndex >= spineHrefs.length || !chapterDoc) return null;
    const existingIndex = indexedTocBySpine.get(spineIndex);
    const existingBoundaries = docBoundariesCache.get(chapterDoc) ?? null;
    if (existingIndex && (!cacheDomBoundaries || existingBoundaries !== null)) {
      return { index: existingIndex, boundaries: existingBoundaries };
    }
    const spineHref = spineHrefs[spineIndex] ?? '';
    if (cacheDomBoundaries) {
      const { index, boundaries } = indexSpineTocWithDomBoundaries(
        toc,
        spineHref,
        chapterDoc,
        (el) => cfiOfElement(section, chapterDoc, el),
      );
      docBoundariesCache.set(chapterDoc, boundaries);
      indexedTocBySpine.set(spineIndex, index);
      logicalChaptersCache = buildLogicalChapters(spineHrefs, toc, indexedTocBySpine);
      tocIndexListener();
      return { index, boundaries };
    }
    const index = indexSpineTocEntries(toc, spineHref, chapterDoc, (el) =>
      cfiOfElement(section, chapterDoc, el),
    );
    indexedTocBySpine.set(spineIndex, index);
    logicalChaptersCache = buildLogicalChapters(spineHrefs, toc, indexedTocBySpine);
    tocIndexListener();
    return { index, boundaries: null };
  };

  const safeCompareCfi = (one: string, two: string): number => new EpubCFI().compare(one, two);

  const rangeFromCfi = (
    cfi: string | undefined,
    contents: Contents | undefined,
    chapterDoc: Document | null,
  ): Range | null => {
    if (!cfi || !chapterDoc) return null;
    if (typeof contents?.range === 'function') {
      try {
        const fromContents = contents.range(cfi);
        if (fromContents) return fromContents;
      } catch {
        // Fall back to EpubCFI.
      }
    }
    try {
      return new EpubCFI(cfi).toRange(chapterDoc) ?? null;
    } catch {
      return null;
    }
  };

  const pageOfPosition = (
    chapterDoc: Document,
    point: { node: Text; offset: number } | null,
    fallbackElement: Element | null,
    displayedTotal: number,
  ): number | null => {
    if (displayedTotal <= 0) return null;
    const manager = viewManager();
    const axis = manager?.settings?.axis === 'vertical' ? 'vertical' : 'horizontal';
    let rect: DOMRect | undefined;
    if (point) {
      try {
        const range = chapterDoc.createRange();
        range.setStart(point.node, point.offset);
        range.setEnd(point.node, Math.min(point.offset + 1, point.node.data.length));
        rect = range.getClientRects()[0] ?? range.getBoundingClientRect();
      } catch {
        rect = undefined;
      }
    }
    if ((!rect || (rect.width === 0 && rect.height === 0)) && fallbackElement) {
      rect = fallbackElement.getClientRects()[0] ?? fallbackElement.getBoundingClientRect();
    }
    if (!rect) return null;
    if (axis === 'vertical') {
      const pageHeight =
        manager?.layout?.height ||
        chapterDoc.defaultView?.innerHeight ||
        manager?.container?.clientHeight ||
        0;
      if (pageHeight <= 0) return null;
      const page = Math.floor(Math.max(0, rect.top) / pageHeight) + 1;
      return Math.min(Math.max(page, 1), displayedTotal);
    }
    const layoutPageWidth = manager?.layout?.pageWidth;
    const scrollWidth = chapterDoc.documentElement?.scrollWidth ?? 0;
    const pageWidth =
      layoutPageWidth && layoutPageWidth > 0
        ? layoutPageWidth
        : scrollWidth > 0
          ? scrollWidth / displayedTotal
          : 0;
    if (pageWidth <= 0) return null;
    const rawIndex = Math.floor(Math.max(0, rect.left) / pageWidth);
    const page = isRtl() ? displayedTotal - rawIndex : rawIndex + 1;
    return Math.min(Math.max(page, 1), displayedTotal);
  };

  let currentMode: EpubReadingMode = initialMode;
  let currentColumns: 1 | 2 = initialColumns;
  /**
   * Reading anchor moved only by user navigation (page turns, jumps, committed
   * scrubs, and scrolling in Scroll mode). Relayouts re-display this anchor
   * without letting Two Pages spread rounding pull it backwards (#255).
   */
  let currentCfi: string | undefined;
  let currentAnchorHref: string | undefined;
  /** When true, relayout `relocated` reports preserve `currentCfi` within the same chapter. */
  let preserveAnchor = false;
  /** Last location confirmed as visible; never seeded with an unconfirmed jump target. */
  let confirmedCfi: string | undefined;
  let confirmedAnchorHref: string | undefined;
  let confirmedPreserveAnchor = false;
  let confirmedLocation: Location | undefined;

  const anchorHrefOf = (cfi: string): string | undefined => {
    const bySpine = book.spine.get(cfi)?.href;
    if (bySpine) return bySpine;
    if (cfi === currentCfi && currentAnchorHref !== undefined) return currentAnchorHref;
    try {
      const parsed = new EpubCFI(cfi);
      if (Number.isInteger(parsed.spinePos) && parsed.spinePos >= 0) {
        return spineItems[parsed.spinePos]?.href;
      }
    } catch {
      return undefined;
    }
    return undefined;
  };

  const lockReadingAnchor = (target: string | undefined) => {
    if (target !== undefined && target.startsWith('epubcfi(')) {
      preserveAnchor = true;
    }
  };

  const rendition = book.renderTo(element, {
    flow: MODE_FLOW[currentMode],
    width: '100%',
    height: '100%',
    spread: spreadFor(currentMode, currentColumns),
    // The viewer chooses the column count from the reading measure.
    minSpreadWidth: 0,
    gap: PAGINATED_GAP_PX,
    // Without this, WebKit never fires the listeners epub.js needs: see
    // `docs/adr/0005-epub-sandbox.md`, which also covers why it is safe here.
    allowScriptedContent: true,
  } as Parameters<typeof book.renderTo>[1] & { gap: number });

  let selectionListener: (selection: EpubSelection | null) => void = () => undefined;
  /**
   * epub.js debounces `selectionchange` by 250 ms (`Contents.onSelectionChange`),
   * so a drag longer than that reports a partial selection first. The toolbar and
   * the selection popover read the last report, so a click right after the release
   * could excerpt the partial text. Report the settled selection on release, and
   * drop the debounced duplicate that follows it.
   */
  let releasedSelection: { cfiRange: string; text: string } | null = null;
  /** The selection a press started on: a click inside it must not report it again. */
  let pressedSelection: { cfiRange: string; text: string } | null = null;
  const hasContentsSelection = (contents: Contents): boolean =>
    hasTextSelection(
      contents.window?.getSelection?.() ?? contents.document?.getSelection?.() ?? null,
    );
  const extractSelectionText = (selection: Selection | null, range: Range | null): string => {
    if (range && rangeIntersectsRubyAnnotation(range)) {
      return extractReadableRangeText(range, {
        ...(isBilingualHidingAnything()
          ? { hiddenBilingualVisibility: currentBilingualVisibility() }
          : {}),
      });
    }
    return selection?.toString().trim() ?? '';
  };
  const selectionOf = (contents: Contents) => {
    const selection = contents.window.getSelection();
    if (!hasTextSelection(selection) || selection.rangeCount === 0) return null;
    try {
      const range = selection.getRangeAt(0);
      const cfiRange = contents.cfiFromRange(range);
      const text = extractSelectionText(selection, range);
      return text && cfiRange
        ? { cfiRange, text, range, document: contents.document ?? null }
        : null;
    } catch {
      return null;
    }
  };
  const reportSelection = (
    selection: {
      cfiRange: string;
      text: string;
      range: Range | null;
      document: Document | null;
    },
    released: boolean,
  ) => {
    const chapterHref = book.spine.get(selection.cfiRange)?.href;
    // Core refuses an excerpt of only whitespace.
    if (!chapterHref) {
      releasedSelection = null;
      selectionListener(null);
      return;
    }
    if (
      !released &&
      releasedSelection?.cfiRange === selection.cfiRange &&
      releasedSelection.text === selection.text
    ) {
      releasedSelection = null;
      return;
    }
    releasedSelection = released ? { cfiRange: selection.cfiRange, text: selection.text } : null;
    const chapterLabel = resolveEpubSelectionChapterLabel({
      toc,
      chapterHref,
      document: selection.document,
      selectionRange: selection.range,
    });
    selectionListener({
      cfiRange: selection.cfiRange,
      chapterHref,
      text: selection.text,
      ...(chapterLabel !== undefined ? { chapterLabel } : {}),
    });
  };
  let locationListener: (location: EpubLocation) => void = () => undefined;
  let internalLinkListener: (href: string, link: EpubInternalLink) => void = () => undefined;
  let externalLinkListener: (url: string, link: EpubExternalLink) => void = () => undefined;
  let keyDownListener: (event: KeyboardEvent) => void = () => undefined;
  let contextMenuListener: (event: MouseEvent) => void = () => undefined;
  let gestureListener: (sample: PageGestureSample) => void = () => undefined;
  let framePointerUpListener: (sample: EpubFramePointerUp) => void = () => undefined;
  let wheelListener: (wheel: WheelSample) => boolean = () => false;
  let markClickListener: (annotationId: string, rect: ViewportRect | null) => void = () =>
    undefined;
  let pointerListener: (down: boolean) => boolean | void = () => undefined;
  let codeBlockHoverListener: (block: EpubCodeBlockHover | null) => void = () => undefined;
  let bilingualParagraphHoverListener: (target: EpubBilingualPeekTarget | null) => void = () =>
    undefined;
  let hiddenTranslationRevealedListener: (
    revealed: boolean,
    kind?: 'translation' | 'original',
  ) => void = () => undefined;
  let hasActiveRevealNotice = false;
  type PendingRevealTarget =
    | { readonly kind: 'cfi'; readonly cfi: string }
    | { readonly kind: 'fragment'; readonly href: string; readonly fragment: string };
  let pendingRevealTarget: PendingRevealTarget | undefined;
  let destroyed = false;

  const dismissTemporaryRevealNotice = (notify = true) => {
    if (hasActiveRevealNotice) {
      hasActiveRevealNotice = false;
      if (notify && !destroyed) hiddenTranslationRevealedListener(false);
    }
  };

  const clearTemporaryReveals = (notify = true, exceptHref?: string) => {
    for (const item of spineItems) {
      if (!item.document || (exceptHref !== undefined && item.href === exceptHref)) continue;
      for (const el of item.document.querySelectorAll(`[${BILINGUAL_REVEALED_ATTR}]`)) {
        el.removeAttribute(BILINGUAL_REVEALED_ATTR);
      }
    }
    if (exceptHref === undefined || displayedHref() !== exceptHref) {
      for (const contents of contentsList()) {
        for (const el of contents.document.querySelectorAll(`[${BILINGUAL_REVEALED_ATTR}]`)) {
          el.removeAttribute(BILINGUAL_REVEALED_ATTR);
        }
      }
    }
    dismissTemporaryRevealNotice(notify);
  };

  const findHiddenBlockForCfi = (
    cfi: string,
    contents: Contents | undefined,
    chapterDoc: Document | null,
    visibility: BilingualVisibility = currentBilingualVisibility(),
  ): Element | null => {
    if (!chapterDoc || !cfi.startsWith('epubcfi(')) return null;
    const range = rangeFromCfi(cfi, contents, chapterDoc);
    if (!range) return null;
    const startNode = range.startContainer;
    const startEl =
      startNode.nodeType === Node.ELEMENT_NODE ? (startNode as Element) : startNode.parentElement;
    return findHiddenBilingualAncestor(startEl, visibility, { ignoreReveal: true });
  };

  const findHiddenBlockForFragment = (
    fragment: string,
    chapterDoc: Document | null,
    visibility: BilingualVisibility = currentBilingualVisibility(),
  ): Element | null => {
    if (!chapterDoc) return null;
    const targetEl = findFragmentTarget(chapterDoc, fragment);
    if (!targetEl) return null;
    return findHiddenBilingualAncestor(targetEl, visibility, { ignoreReveal: true });
  };

  const findHiddenBlockForTarget = (
    target: PendingRevealTarget,
    contents: Contents | undefined,
    chapterDoc: Document | null,
    visibility: BilingualVisibility = currentBilingualVisibility(),
  ): Element | null =>
    target.kind === 'cfi'
      ? findHiddenBlockForCfi(target.cfi, contents, chapterDoc, visibility)
      : findHiddenBlockForFragment(target.fragment, chapterDoc, visibility);

  const revealAdjacentHiddenBr = (hiddenEl: Element, visibility: BilingualVisibility): void => {
    if (hiddenEl.hasAttribute(BILINGUAL_SHARED_BLOCK_ATTR)) {
      for (const child of Array.from(hiddenEl.children)) {
        if (
          child.localName.toLowerCase() === 'br' &&
          isElementHiddenByBilingualView(child, visibility, { ignoreReveal: true })
        ) {
          child.setAttribute(BILINGUAL_REVEALED_ATTR, 'true');
        }
      }
      return;
    }
    const isMeaningful = (node: ChildNode): boolean => {
      if (node.nodeType === Node.COMMENT_NODE) return false;
      if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? '').trim().length > 0;
      return node.nodeType === Node.ELEMENT_NODE;
    };
    for (let prev = hiddenEl.previousSibling; prev; prev = prev.previousSibling) {
      if (!isMeaningful(prev)) continue;
      if (
        prev.nodeType === Node.ELEMENT_NODE &&
        (prev as Element).localName.toLowerCase() === 'br' &&
        isElementHiddenByBilingualView(prev as Element, visibility, { ignoreReveal: true })
      ) {
        (prev as Element).setAttribute(BILINGUAL_REVEALED_ATTR, 'true');
      }
      break;
    }
    for (let next = hiddenEl.nextSibling; next; next = next.nextSibling) {
      if (!isMeaningful(next)) continue;
      if (
        next.nodeType === Node.ELEMENT_NODE &&
        (next as Element).localName.toLowerCase() === 'br' &&
        isElementHiddenByBilingualView(next as Element, visibility, { ignoreReveal: true })
      ) {
        (next as Element).setAttribute(BILINGUAL_REVEALED_ATTR, 'true');
      }
      break;
    }
  };

  const revealHiddenBilingualInDoc = (
    target: PendingRevealTarget,
    contents: Contents | undefined,
    chapterDoc: Document | null,
    notify = true,
  ): boolean => {
    const visibility = currentBilingualVisibility();
    if (!isBilingualHidingAnything(visibility)) return false;
    const hiddenBlock = findHiddenBlockForTarget(target, contents, chapterDoc, visibility);
    if (!hiddenBlock) return false;
    if (hiddenBlock.getAttribute(BILINGUAL_REVEALED_ATTR) !== 'true') {
      hiddenBlock.setAttribute(BILINGUAL_REVEALED_ATTR, 'true');
    }
    revealAdjacentHiddenBr(hiddenBlock, visibility);
    const kind: 'translation' | 'original' =
      hiddenBlock.getAttribute(BILINGUAL_ATTR) === 'secondary' ? 'translation' : 'original';
    if (notify && !hasActiveRevealNotice) {
      hasActiveRevealNotice = true;
      if (!destroyed) hiddenTranslationRevealedListener(true, kind);
    }
    return true;
  };

  const cfiForVisibleElement = (
    section: LoadableSection | null | undefined,
    contents: Contents | undefined,
    chapterDoc: Document,
    el: Element,
    visibility: BilingualVisibility = currentBilingualVisibility(),
  ): string | null => {
    const point = findFirstVisibleTextPoint(chapterDoc, el, visibility);
    if (point) {
      const range = chapterDoc.createRange();
      range.setStart(point.node, point.offset);
      range.setEnd(point.node, point.offset);
      try {
        if (typeof contents?.cfiFromRange === 'function') {
          const cfi = contents.cfiFromRange(range);
          if (cfi) return cfi;
        }
        if (typeof section?.cfiFromRange === 'function') {
          const cfi = section.cfiFromRange(range);
          if (cfi) return cfi;
        }
      } catch {
        // Fall through to element-level CFI.
      }
    }
    return cfiOfElement(section, chapterDoc, el);
  };

  const resolveSafeRelayoutTarget = (
    target: string | undefined,
    nextVisibility: BilingualVisibility = currentBilingualVisibility(),
  ): string | undefined => {
    if (!hasMarkedBilingual || !target || !target.startsWith('epubcfi(')) return target;
    for (const contents of contentsList()) {
      const chapterDoc = contents.document;
      const hiddenBlock = findHiddenBlockForCfi(target, contents, chapterDoc, nextVisibility);
      if (!hiddenBlock) continue;
      const fallbackEl = findFallbackVisibleBlock(hiddenBlock, chapterDoc, nextVisibility);
      if (!fallbackEl) return target;
      const sectionHref = anchorHrefOf(target);
      const section = (sectionHref !== undefined
        ? book.spine.get(sectionHref)
        : book.spine.get(target)) as unknown as LoadableSection | null;
      const fallbackCfi = cfiForVisibleElement(
        section,
        contents,
        chapterDoc,
        fallbackEl,
        nextVisibility,
      );
      if (fallbackCfi) return fallbackCfi;
    }
    return target;
  };
  let framePointerDown = false;
  let blockedFrameGesture = false;
  let blockedFrameGestureTimer: number | null = null;
  let frameCursor = '';
  /** One listener for every chapter document, so it can be removed again by identity. */
  const onChapterContextMenu = (event: MouseEvent) => contextMenuListener(event);
  const codeBlockIds = new WeakMap<Element, string>();
  let nextCodeBlockId = 0;
  const wiredChapterDocs = new WeakSet<Document>();
  const wrappedTextWidthContents = new WeakSet<Contents>();
  const wrappedLocationOfContents = new WeakSet<Contents>();
  const hoveredCodeDocs = new WeakSet<Document>();
  const codeTabObservers = new Set<MutationObserver>();
  let lastHoveredBlock: {
    id: string;
    rect: ViewportRect;
    top: number;
    left: number;
    bottom: number;
    right: number;
  } | null = null;
  let lastHoveredBilingual: {
    groupId: string;
    rect: ViewportRect;
    top: number;
    left: number;
    bottom: number;
    right: number;
  } | null = null;
  const zeroRect: DOMRectReadOnly = {
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 0,
    bottom: 0,
    width: 0,
    height: 0,
    toJSON: () => ({}),
  };
  const TABBABLE_SELECTOR =
    'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]';
  const isTabbable = (el: Element): boolean => {
    const htmlEl = el as HTMLElement;
    if (htmlEl.tabIndex < 0) return false;
    if (el.hasAttribute('disabled')) return false;
    if (el.closest('[inert], [hidden]') !== null) return false;
    if (
      el.localName.toLowerCase() === 'a' &&
      el.getAttribute('aria-hidden') === 'true' &&
      el.closest('pre') !== null
    ) {
      return false;
    }
    if (
      typeof htmlEl.checkVisibility === 'function' &&
      !htmlEl.checkVisibility({ visibilityProperty: true })
    ) {
      return false;
    }
    return true;
  };
  const isChapterElementVisible = (
    candidate: Element,
    frameRect: DOMRectReadOnly,
    hostRect: DOMRectReadOnly,
  ): boolean => {
    if (candidate.localName.toLowerCase() === 'pre') {
      return visibleCodeBlockRect(candidate, frameRect, hostRect) !== null;
    }
    const clientRects =
      typeof candidate.getClientRects === 'function' ? Array.from(candidate.getClientRects()) : [];
    const fragments = clientRects.length > 0 ? clientRects : [candidate.getBoundingClientRect()];
    return fragments.some(
      (rect) =>
        rect.width > 0 &&
        rect.height > 0 &&
        rect.right + frameRect.left > hostRect.left &&
        rect.left + frameRect.left < hostRect.right &&
        rect.bottom + frameRect.top > hostRect.top &&
        rect.top + frameRect.top < hostRect.bottom,
    );
  };
  const syncCodeBlockTabStops = (contents: Contents) => {
    const chapterDoc = contents.document;
    const pres = chapterDoc.querySelectorAll('pre');
    if (pres.length === 0) return;
    const frameRect =
      currentMode !== 'scroll'
        ? (contents.window.frameElement?.getBoundingClientRect() ?? zeroRect)
        : zeroRect;
    const hostRect =
      currentMode !== 'scroll' && frameRect.width > 0 ? element.getBoundingClientRect() : zeroRect;
    const checkVisibility = currentMode !== 'scroll' && frameRect.width > 0 && hostRect.width > 0;
    for (const pre of pres) {
      const managed = pre.hasAttribute('data-synapse-tabindex');
      if (pre.hasAttribute('tabindex') && !managed) continue;
      const focusable =
        isCopyableCodeBlock(pre) &&
        (!checkVisibility || visibleCodeBlockRect(pre, frameRect, hostRect) !== null);
      if (focusable) {
        if (pre.getAttribute('tabindex') !== '0') pre.setAttribute('tabindex', '0');
        if (!managed) pre.setAttribute('data-synapse-tabindex', 'true');
      } else if (managed) {
        pre.removeAttribute('tabindex');
        pre.removeAttribute('data-synapse-tabindex');
      }
    }
  };
  const blockIdOf = (pre: Element): string => {
    let id = codeBlockIds.get(pre);
    if (!id) {
      nextCodeBlockId += 1;
      id = `code-${nextCodeBlockId}`;
      codeBlockIds.set(pre, id);
    }
    return id;
  };
  const clearBilingualParagraphHover = () => {
    if (lastHoveredBilingual === null) return;
    lastHoveredBilingual = null;
    if (!destroyed) bilingualParagraphHoverListener(null);
  };
  const clearCodeBlockHover = () => {
    clearBilingualParagraphHover();
    if (lastHoveredBlock === null) return;
    lastHoveredBlock = null;
    if (!destroyed) codeBlockHoverListener(null);
  };
  const computeVisibleElementViewportRect = (
    el: Element,
    contents: Contents,
  ): ViewportRect | null => {
    const frameRect = contents.window.frameElement?.getBoundingClientRect() ?? zeroRect;
    const hostRect = element.getBoundingClientRect();
    const raw = el.getBoundingClientRect();
    if (raw.width <= 0 || raw.height <= 0) return null;
    const top = frameRect.top + raw.top;
    const left = frameRect.left + raw.left;
    const right = frameRect.left + raw.right;
    const bottom = frameRect.top + raw.bottom;
    if (hostRect.width > 0 && hostRect.height > 0) {
      const visLeft = Math.max(left, hostRect.left);
      const visRight = Math.min(right, hostRect.right);
      const visTop = Math.max(top, hostRect.top);
      const visBottom = Math.min(bottom, hostRect.bottom);
      if (visRight - visLeft <= 1 || visBottom - visTop <= 1) return null;
      return {
        top: visTop,
        left: visLeft,
        right: visRight,
        bottom: visBottom,
      };
    }
    return { top, left, right, bottom };
  };
  const formatPeekCounterpartText = (hiddenElements: readonly Element[]): string => {
    const distinctLangs = new Set<string>();
    for (const el of hiddenElements) {
      const lang = el.getAttribute(BILINGUAL_LANG_ATTR);
      if (lang) distinctLangs.add(lang);
    }
    const showLangLabels = distinctLangs.size >= 2;
    const parts: string[] = [];
    for (const el of hiddenElements) {
      const text = el.hasAttribute(BILINGUAL_SHARED_BLOCK_ATTR)
        ? plainText(el, { bilingualVisibility: { view: 'original' } })
        : plainText(el);
      if (!text) continue;
      if (showLangLabels) {
        const lang = el.getAttribute(BILINGUAL_LANG_ATTR);
        parts.push(lang ? `${formatBilingualLanguageName(lang)}: ${text}` : text);
      } else {
        parts.push(text);
      }
    }
    return parts.join('\n\n');
  };
  const buildBilingualPeekTarget = (
    match: BilingualPeekMatch,
    contents: Contents,
  ): EpubBilingualPeekTarget | null => {
    const rect = computeVisibleElementViewportRect(match.anchorElement, contents);
    if (!rect) return null;
    const text = formatPeekCounterpartText(match.hiddenElements);
    if (!text) return null;
    const revealInPage = () => {
      if (destroyed) return;
      const visibility = currentBilingualVisibility();
      let revealedAny = false;
      for (const el of match.hiddenElements) {
        if (!el.isConnected) continue;
        if (el.getAttribute(BILINGUAL_REVEALED_ATTR) !== 'true') {
          el.setAttribute(BILINGUAL_REVEALED_ATTR, 'true');
          revealedAny = true;
        }
        revealAdjacentHiddenBr(el, visibility);
      }
      if (!revealedAny) return;
      clearBilingualParagraphHover();
      const views = (
        rendition as unknown as {
          views?: () => { forEach?: (fn: (view: { _needsReframe?: boolean }) => void) => void };
        }
      ).views?.();
      views?.forEach?.((view) => {
        view._needsReframe = true;
      });
      (contents as unknown as { expand?: () => void }).expand?.();
      if (!hasActiveRevealNotice) {
        hasActiveRevealNotice = true;
        hiddenTranslationRevealedListener(true, match.kind);
      }
    };
    return {
      groupId: match.groupId,
      rect,
      kind: match.kind,
      getText: () => formatPeekCounterpartText(match.hiddenElements) || text,
      revealInPage,
    };
  };
  const ownerDoc = element.ownerDocument;
  const scrollPrevSlot = ownerDoc.createElement('div');
  scrollPrevSlot.dataset.testid = 'epub-scroll-prev-slot';
  scrollPrevSlot.dataset.noPageTurn = 'true';
  scrollPrevSlot.style.width = '100%';
  scrollPrevSlot.style.boxSizing = 'border-box';
  scrollPrevSlot.style.lineHeight = 'normal';
  scrollPrevSlot.style.wordSpacing = 'normal';

  const scrollNextSlot = ownerDoc.createElement('div');
  scrollNextSlot.dataset.testid = 'epub-scroll-next-slot';
  scrollNextSlot.dataset.noPageTurn = 'true';
  scrollNextSlot.style.width = '100%';
  scrollNextSlot.style.boxSizing = 'border-box';
  scrollNextSlot.style.lineHeight = 'normal';
  scrollNextSlot.style.wordSpacing = 'normal';

  let scrollContainerResizeObserver: ResizeObserver | null = null;
  let observedScrollContainer: HTMLElement | null = null;
  let syncingScrollContainer = false;
  let appliedScrollOverflowX = false;

  const currentScrollAxis = (): 'vertical' | 'horizontal' =>
    viewManager()?.settings?.axis === 'horizontal' ? 'horizontal' : 'vertical';

  /**
   * Keeps Scroll-mode chapter frames sized to `.epub-container`'s visible width
   * (`clientWidth`) so classic scrollbars never introduce horizontal overflow, and
   * maintains the in-flow Previous/Next chapter nav slots around the chapter view (#258).
   */
  const syncScrollContainer = () => {
    if (destroyed || syncingScrollContainer) return;
    const manager = viewManager();
    const scroller =
      element.querySelector<HTMLElement>('.epub-container') ??
      (manager?.container as HTMLElement | undefined) ??
      null;
    if (!scroller) return;

    const isVerticalScroll =
      currentMode === 'scroll' && !isFixedLayout && currentScrollAxis() !== 'horizontal';
    if (!isVerticalScroll) {
      if (scrollPrevSlot.parentNode) scrollPrevSlot.remove();
      if (scrollNextSlot.parentNode) scrollNextSlot.remove();
      if (appliedScrollOverflowX) {
        scroller.style.overflowX = '';
        appliedScrollOverflowX = false;
      }
      if (scrollContainerResizeObserver) {
        scrollContainerResizeObserver.disconnect();
        scrollContainerResizeObserver = null;
        observedScrollContainer = null;
      }
      return;
    }

    syncingScrollContainer = true;
    try {
      if (scroller.style.overflowX !== 'hidden') {
        scroller.style.overflowX = 'hidden';
        appliedScrollOverflowX = true;
      }
      if (scroller.firstElementChild !== scrollPrevSlot) {
        scroller.prepend(scrollPrevSlot);
      }
      if (scroller.lastElementChild !== scrollNextSlot) {
        scroller.append(scrollNextSlot);
      }

      const visibleWidth = scroller.clientWidth;
      if (visibleWidth > 0) {
        const views = manager?.views?._views ?? [];
        for (const view of views) {
          if (!view.iframe) continue;
          const elWidth = view.element?.offsetWidth ?? 0;
          const lockedWidth = view.lockedWidth ?? 0;
          if (
            Math.abs(lockedWidth - visibleWidth) >= 1 ||
            (elWidth > 0 && Math.abs(elWidth - visibleWidth) >= 1)
          ) {
            const height = view.settings?.height ?? scroller.clientHeight;
            // `IframeView.expand()` reads `this.contents.textHeight()` and sets
            // `_expanding = true` beforehand, so calling it before `onLoad` sets
            // `view.contents` throws and permanently blocks subsequent expands (#258).
            const contentsReady =
              view.contents !== undefined &&
              typeof view.contents.textHeight === 'function' &&
              Boolean(view.contents.document) &&
              Boolean(view.contents.content ?? view.contents.document?.body);
            // `view.lock()` invokes `expand()` internally when `view.displayed` is true.
            if (view.displayed && !contentsReady) continue;
            view.lock?.('width', visibleWidth, height);
            if (contentsReady && !view._expanding) {
              view.expand?.();
              view.pane?.render?.();
            }
          }
        }
      }

      if (typeof ResizeObserver !== 'undefined' && observedScrollContainer !== scroller) {
        scrollContainerResizeObserver?.disconnect();
        observedScrollContainer = scroller;
        scrollContainerResizeObserver = new ResizeObserver(() => {
          syncScrollContainer();
        });
        scrollContainerResizeObserver.observe(scroller);
      }
    } finally {
      syncingScrollContainer = false;
    }
  };

  const isCodeActionPillTarget = (target: EventTarget | null): boolean => {
    const targetElement = target as Element | null;
    return (
      typeof targetElement?.closest === 'function' &&
      targetElement.closest('[data-testid="epub-code-action-pill"]') !== null
    );
  };
  const isBilingualPeekTriggerTarget = (target: EventTarget | null): boolean => {
    const targetElement = target as Element | null;
    return (
      typeof targetElement?.closest === 'function' &&
      targetElement.closest('[data-testid="bilingual-peek-trigger"]') !== null
    );
  };
  const isCopyBufferTarget = (target: EventTarget | null): boolean => {
    const targetElement = target as Element | null;
    return (
      typeof targetElement?.hasAttribute === 'function' &&
      targetElement.hasAttribute('data-synapse-copy-buffer')
    );
  };
  const clearFramePointerDown = () => {
    if (!framePointerDown) return;
    framePointerDown = false;
    pressedSelection = null;
    pointerListener(false);
  };
  const onOwnerPointerDown = (event: PointerEvent) => {
    if (event.button === 0) clearFramePointerDown();
    if (lastHoveredBlock !== null && !isCodeActionPillTarget(event.target)) {
      lastHoveredBlock = null;
      if (!destroyed) codeBlockHoverListener(null);
    }
    if (lastHoveredBilingual !== null && !isBilingualPeekTriggerTarget(event.target)) {
      clearBilingualParagraphHover();
    }
  };
  const onOwnerPointerUp = () => {
    clearFramePointerDown();
  };
  const onOwnerPointerMove = (event: PointerEvent) => {
    if (event.buttons !== 0) return;
    if (lastHoveredBlock !== null && !isCodeActionPillTarget(event.target)) {
      const targetNode = event.target as Node | null;
      const { rect } = lastHoveredBlock;
      if (!(
        targetNode &&
        element.contains(targetNode) &&
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top - 24 &&
        event.clientY <= rect.bottom
      )) {
        lastHoveredBlock = null;
        if (!destroyed) codeBlockHoverListener(null);
      }
    }
    if (lastHoveredBilingual !== null && !isBilingualPeekTriggerTarget(event.target)) {
      const { rect } = lastHoveredBilingual;
      const inBand =
        event.clientY >= rect.top - 12 &&
        event.clientY <= rect.bottom + 12 &&
        event.clientX >= rect.left - 44 &&
        event.clientX <= rect.right + 44;
      if (!inBand) {
        clearBilingualParagraphHover();
      }
    }
  };
  const onOwnerFocusIn = (event: FocusEvent) => {
    if (lastHoveredBlock === null && lastHoveredBilingual === null) return;
    if (
      isCodeActionPillTarget(event.target) ||
      isBilingualPeekTriggerTarget(event.target) ||
      isCopyBufferTarget(event.target)
    ) {
      return;
    }
    const targetNode = event.target as Node | null;
    if (targetNode && element.contains(targetNode)) return;
    clearCodeBlockHover();
  };
  ownerDoc.addEventListener('pointermove', onOwnerPointerMove);
  ownerDoc.addEventListener('pointerdown', onOwnerPointerDown);
  ownerDoc.addEventListener('pointerup', onOwnerPointerUp);
  ownerDoc.addEventListener('pointercancel', onOwnerPointerUp);
  ownerDoc.addEventListener('focusin', onOwnerFocusIn);

  rendition.hooks.content.register((contents: Contents) => {
    const chapterDoc = contents.document;
    chapterDoc.body?.classList.toggle('epubjs-scrolled', currentMode === 'scroll');
    const offset = () => {
      const frame = contents.window.frameElement;
      const rect = frame?.getBoundingClientRect();
      return { left: rect?.left ?? 0, top: rect?.top ?? 0 };
    };
    const hasSelection = () => hasContentsSelection(contents);
    const hasAnySelection = () =>
      hasSelection() || contentsList().some(hasContentsSelection) || hasSelectionIn(ownerDoc);
    const turnZoneAt = (topWindowX: number): TurnZone | null => {
      const pageFrame = element
        .closest('[data-testid="epub-page-area"]')
        ?.querySelector('[data-testid="epub-page-frame"]');
      const pageRect = pageFrame?.getBoundingClientRect();
      if (pageRect && pageRect.width > 0) return zoneAt(topWindowX, pageRect);
      const hostRect = element.getBoundingClientRect();
      if (hostRect.width > 0) return zoneAt(topWindowX, hostRect);
      const frameRect = contents.window.frameElement?.getBoundingClientRect();
      if (frameRect && frameRect.width > 0) return zoneAt(topWindowX, frameRect);
      return null;
    };
    const inspectCodeBlock = (pre: Element | null, clientPoint?: { x: number; y: number }) => {
      if (destroyed) return;
      if (!pre || !isCopyableCodeBlock(pre)) {
        clearCodeBlockHover();
        return;
      }
      const frameRect = contents.window.frameElement?.getBoundingClientRect() ?? zeroRect;
      const hostRect = element.getBoundingClientRect();
      const pointer = clientPoint
        ? { x: frameRect.left + clientPoint.x, y: frameRect.top + clientPoint.y }
        : undefined;
      const rect = visibleCodeBlockRect(pre, frameRect, hostRect, pointer);
      if (!rect) {
        clearCodeBlockHover();
        return;
      }
      const id = blockIdOf(pre);
      const top = Math.round(rect.top);
      const left = Math.round(rect.left);
      const bottom = Math.round(rect.bottom);
      const right = Math.round(rect.right);
      if (
        lastHoveredBlock &&
        lastHoveredBlock.id === id &&
        lastHoveredBlock.top === top &&
        lastHoveredBlock.left === left &&
        lastHoveredBlock.bottom === bottom &&
        lastHoveredBlock.right === right
      ) {
        return;
      }
      lastHoveredBlock = { id, rect, top, left, bottom, right };
      const focusBlock = (): boolean => {
        if (destroyed || !pre.isConnected) return false;
        const focusablePre = pre as HTMLElement;
        if (typeof focusablePre.focus !== 'function') return false;
        syncCodeBlockTabStops(contents);
        contents.window.focus?.();
        focusablePre.focus({ preventScroll: true });
        return chapterDoc.activeElement === pre;
      };
      const focusAfterBlock = (): boolean => {
        if (destroyed) return false;
        syncCodeBlockTabStops(contents);
        const currentFrameRect = contents.window.frameElement?.getBoundingClientRect() ?? zeroRect;
        const currentHostRect = element.getBoundingClientRect();
        const checkChapterVisibility =
          currentMode !== 'scroll' && currentFrameRect.width > 0 && currentHostRect.width > 0;
        for (const candidate of chapterDoc.querySelectorAll(TABBABLE_SELECTOR)) {
          if (candidate === pre || pre.contains(candidate)) continue;
          if ((pre.compareDocumentPosition(candidate) & 4) === 0) continue;
          if (!isTabbable(candidate)) continue;
          if (
            checkChapterVisibility &&
            !isChapterElementVisible(candidate, currentFrameRect, currentHostRect)
          ) {
            continue;
          }
          contents.window.focus?.();
          (candidate as HTMLElement).focus({ preventScroll: true });
          return true;
        }
        for (const candidate of ownerDoc.querySelectorAll(TABBABLE_SELECTOR)) {
          if (element.contains(candidate)) continue;
          if (isCodeActionPillTarget(candidate) || isCopyBufferTarget(candidate)) continue;
          if ((element.compareDocumentPosition(candidate) & 4) === 0) continue;
          if (!isTabbable(candidate)) continue;
          clearCodeBlockHover();
          (candidate as HTMLElement).focus({ preventScroll: true });
          return true;
        }
        return false;
      };
      codeBlockHoverListener({
        id,
        rect,
        getText: () => extractCodeBlockText(pre),
        focusBlock,
        focusAfterBlock,
      });
    };
    const preFromTarget = (target: EventTarget | null): Element | null => {
      const targetElement = target as Element | null;
      return typeof targetElement?.closest === 'function' ? targetElement.closest('pre') : null;
    };
    chapterDoc.documentElement.style.cursor = frameCursor;
    if (!wiredChapterDocs.has(chapterDoc)) {
      wiredChapterDocs.add(chapterDoc);
      const clearBlockedFrameGestureSoon = () => {
        if (blockedFrameGestureTimer !== null) window.clearTimeout(blockedFrameGestureTimer);
        blockedFrameGestureTimer = window.setTimeout(() => {
          blockedFrameGestureTimer = null;
          blockedFrameGesture = false;
        }, 0);
      };
      // Capture pointer/mouse/click events in the chapter frame before epub.js or
      // our link/page-turn handlers run so a blocked dismiss (e.g. an unsaved note
      // draft in SelectionPopover, #198) keeps the iframe's text selection intact.
      chapterDoc.addEventListener(
        'pointerdown',
        (event: PointerEvent) => {
          if (event.button !== 0) return;
          if (pointerListener(true) === true) {
            blockedFrameGesture = true;
            if (blockedFrameGestureTimer !== null) {
              window.clearTimeout(blockedFrameGestureTimer);
              blockedFrameGestureTimer = null;
            }
            event.preventDefault();
            event.stopImmediatePropagation();
            return;
          }
          blockedFrameGesture = false;
          framePointerDown = true;
          pressedSelection = selectionOf(contents);
          const { left, top } = offset();
          gestureListener({
            kind: 'down',
            x: left + event.clientX,
            y: top + event.clientY,
            hasSelection: hasSelection(),
          });
        },
        true,
      );
      chapterDoc.addEventListener(
        'mousedown',
        (event: MouseEvent) => {
          if (!blockedFrameGesture) return;
          event.preventDefault();
          event.stopImmediatePropagation();
        },
        true,
      );
      chapterDoc.addEventListener(
        'pointerup',
        (event: PointerEvent) => {
          if (!blockedFrameGesture) return;
          event.preventDefault();
          event.stopImmediatePropagation();
          clearBlockedFrameGestureSoon();
        },
        true,
      );
      chapterDoc.addEventListener(
        'pointercancel',
        () => {
          if (!blockedFrameGesture) return;
          blockedFrameGesture = false;
        },
        true,
      );
      chapterDoc.addEventListener(
        'click',
        (event: MouseEvent) => {
          if (!blockedFrameGesture) return;
          blockedFrameGesture = false;
          if (blockedFrameGestureTimer !== null) {
            window.clearTimeout(blockedFrameGestureTimer);
            blockedFrameGestureTimer = null;
          }
          event.preventDefault();
          event.stopImmediatePropagation();
        },
        true,
      );
      // Give validated external links accessible names and tooltips that include
      // their address plus an explicit pointer cursor without mutating chapter text
      // nodes or shifting CFIs (#236).
      const chapterHref = spineItems[contents.sectionIndex]?.href;
      for (const anchor of chapterDoc.querySelectorAll('a[href]')) {
        const raw = anchor.getAttribute('href') ?? '';
        if (!raw || resolveChapterLink(raw, chapterHref) !== null) continue;
        const externalUrl = sanitizeExternalUrl(raw);
        if (!externalUrl) continue;
        anchor.setAttribute('data-synapse-external-link', 'true');
        const currentLabel = anchor.getAttribute('aria-label') ?? anchor.textContent;
        anchor.setAttribute('aria-label', formatExternalLinkAriaLabel(externalUrl, currentLabel));
        const existingTitle = (anchor.getAttribute('title') ?? '').trim();
        if (!existingTitle) {
          anchor.setAttribute('title', externalUrl);
        } else if (!existingTitle.includes(externalUrl)) {
          anchor.setAttribute('title', `${existingTitle} (${externalUrl})`);
        }
        if ('style' in anchor && anchor.style) {
          (anchor as HTMLElement).style.cursor = 'pointer';
        }
      }

      // epub.js puts a click handler on every relative link that calls `display()`
      // directly, before the viewer hears about it, so an internal link would jump
      // without joining the reader's jump history or offering the way back. Capture
      // both internal and external link clicks first: internal links navigate through
      // the viewer, validated external links (`http:`, `https:`, `mailto:`) open the
      // address card (#236), and disallowed schemes (`javascript:`, `file:`, etc.)
      // are suppressed cleanly.
      chapterDoc.addEventListener(
        'click',
        (event: MouseEvent) => {
          if (event.button !== 0 || event.defaultPrevented) return;
          const target = event.target as Element | null;
          const anchor = target?.closest?.('a[href]') ?? null;
          // Pandoc line-number anchors inside `<pre>` are decorative targets (and in
          // `.html` spine chapters HTML5 parses `<a .../>` as wrapping the line's
          // code spans): suppress LinkPeek/navigation, but still update hover on click.
          const pre = anchor?.closest('pre') ?? null;
          if (anchor?.getAttribute('aria-hidden') === 'true' && pre !== null) {
            event.preventDefault();
            event.stopPropagation();
            if (!hasSelection()) inspectCodeBlock(pre, { x: event.clientX, y: event.clientY });
            return;
          }
          const raw = anchor?.getAttribute('href') ?? '';
          if (!anchor || !raw) return;
          const linkRect = () => {
            const frame = contents.window.frameElement?.getBoundingClientRect();
            const box = anchor.getBoundingClientRect?.();
            return box && (box.width > 0 || box.height > 0)
              ? {
                  top: box.top + (frame?.top ?? 0),
                  left: box.left + (frame?.left ?? 0),
                  bottom: box.bottom + (frame?.top ?? 0),
                  right: box.right + (frame?.left ?? 0),
                }
              : null;
          };
          const href = resolveChapterLink(raw, spineItems[contents.sectionIndex]?.href);
          if (href === null) {
            event.preventDefault();
            event.stopPropagation();
            const externalUrl = sanitizeExternalUrl(raw);
            if (externalUrl) {
              const restoreFocus = (): boolean => {
                if (destroyed || !anchor.isConnected) return false;
                const frame = contents.window.frameElement;
                if (frame && (!frame.isConnected || frame.closest('[inert], [hidden]'))) {
                  return false;
                }
                if (anchor.closest('[inert], [hidden]')) return false;
                if (
                  typeof anchor.checkVisibility === 'function' &&
                  !anchor.checkVisibility({ visibilityProperty: true })
                ) {
                  return false;
                }
                const focusableAnchor = anchor as HTMLElement;
                if (typeof focusableAnchor.focus !== 'function') return false;
                contents.window.focus?.();
                focusableAnchor.focus({ preventScroll: true });
                return chapterDoc.activeElement === anchor;
              };
              externalLinkListener(externalUrl, { rect: linkRect(), restoreFocus });
            }
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          internalLinkListener(href, {
            noteref: isNoteRef(anchor),
            rect: linkRect(),
          });
        },
        true,
      );
      // `selected` only reports new selections, not one that has been cleared.
      chapterDoc.addEventListener('selectionchange', () => {
        if (!hasSelection()) {
          releasedSelection = null;
          selectionListener(null);
        }
      });
      chapterDoc.addEventListener('keydown', (event: KeyboardEvent) => {
        if (
          !event.defaultPrevented &&
          !event.isComposing &&
          event.key === 'Tab' &&
          !event.shiftKey &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.metaKey
        ) {
          const pre = preFromTarget(event.target);
          if (pre && event.target === pre && isCopyableCodeBlock(pre)) {
            if (lastHoveredBlock?.id !== blockIdOf(pre)) inspectCodeBlock(pre);
            const scope = element.closest('[data-testid="epub-viewer"]') ?? ownerDoc;
            const copyButton = scope.querySelector<HTMLElement>('[data-testid="epub-code-copy"]');
            if (copyButton && !copyButton.hasAttribute('disabled')) {
              event.preventDefault();
              copyButton.focus({ preventScroll: true });
              return;
            }
          }
        }
        keyDownListener(event);
      });
      // The app guards the webview's own context menu on the window, and a chapter is
      // a frame: its right clicks never reach that listener. The same function serves
      // every chapter, so a re-rendered document gets one listener, not two.
      chapterDoc.addEventListener('contextmenu', onChapterContextMenu);
      // Page turns are decided outside the frame, in the top window's coordinates.
      chapterDoc.addEventListener('pointerup', (event: PointerEvent) => {
        if (event.button !== 0) return;
        const wasDownInFrame = framePointerDown;
        framePointerDown = false;
        pointerListener(false);
        const selection = selectionOf(contents);
        const pressed = pressedSelection;
        pressedSelection = null;
        if (!wasDownInFrame) {
          const { left, top } = offset();
          framePointerUpListener({
            x: left + event.clientX,
            y: top + event.clientY,
            overContent: isOverContent(event.target, event.clientX, event.clientY),
            hasSelection: hasSelection(),
          });
        }
        if (!selection) return;
        // A click inside the existing selection leaves it in place; it is not a new
        // one, and reporting it again would re-open a popover the reader dismissed.
        if (pressed?.cfiRange === selection.cfiRange && pressed.text === selection.text) return;
        reportSelection(selection, true);
      });
      chapterDoc.addEventListener('pointercancel', () => {
        clearFramePointerDown();
      });
      chapterDoc.addEventListener('mousedown', (event: MouseEvent) => {
        if (
          currentMode === 'scroll' ||
          event.button !== 0 ||
          event.detail <= 1 ||
          event.defaultPrevented
        ) {
          return;
        }
        if (hasAnySelection()) return;
        if (isOverContent(event.target, event.clientX, event.clientY)) return;
        const { left } = offset();
        if (turnZoneAt(left + event.clientX) !== null) {
          event.preventDefault();
        }
      });
      chapterDoc.addEventListener('pointermove', (event: PointerEvent) => {
        if (event.buttons !== 0) return;
        const { left, top } = offset();
        gestureListener({
          kind: 'move',
          x: left + event.clientX,
          y: top + event.clientY,
          overContent: isOverContent(event.target, event.clientX, event.clientY),
        });
      });
      chapterDoc.documentElement.addEventListener('pointerleave', () => {
        gestureListener({ kind: 'leave' });
      });
      chapterDoc.addEventListener('click', (event: MouseEvent) => {
        if (event.button !== 0 || event.defaultPrevented) return;
        const { left, top } = offset();
        gestureListener({
          kind: 'click',
          x: left + event.clientX,
          y: top + event.clientY,
          overContent: isOverContent(event.target, event.clientX, event.clientY),
          hasSelection: hasSelection(),
        });
      });
      chapterDoc.addEventListener(
        'wheel',
        (event: WheelEvent) => {
          const sample: WheelSample = {
            deltaX: event.deltaX,
            deltaY: event.deltaY,
            deltaMode: event.deltaMode,
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
            altKey: event.altKey,
            shiftKey: event.shiftKey,
            buttons: event.buttons,
            defaultPrevented: event.defaultPrevented,
            target: event.target,
          };
          if (wheelListener(sample)) event.preventDefault();
        },
        { passive: false },
      );
      // Repaint marks-pane highlights whenever a horizontally scrollable wide table
      // scrolls so highlights stay aligned and clipped to the table viewport (#252).
      chapterDoc.addEventListener(
        'scroll',
        (event: Event) => {
          const target = event.target as Element | null;
          if (
            !target ||
            target.nodeType !== Node.ELEMENT_NODE ||
            !target.hasAttribute(WIDE_TABLE_ATTR)
          ) {
            return;
          }
          const views = (
            rendition as unknown as {
              views?: () => {
                forEach?: (
                  fn: (view: {
                    document?: Document;
                    contents?: Contents;
                    pane?: { render?: () => void };
                  }) => void,
                ) => void;
              };
            }
          ).views?.();
          views?.forEach?.((view) => {
            if (view.document === chapterDoc || view.contents === contents) {
              view.pane?.render?.();
            }
          });
        },
        true,
      );
    }
    if (!hoveredCodeDocs.has(chapterDoc)) {
      hoveredCodeDocs.add(chapterDoc);
      const inspectBilingualParagraph = (target: EventTarget | null) => {
        if (destroyed || !isBilingualHidingAnything() || hasSelection()) {
          clearBilingualParagraphHover();
          return;
        }
        const raw = target as Node | null;
        const targetEl = raw?.nodeType === 1 ? (raw as Element) : (raw?.parentElement ?? null);
        const match = findBilingualPeekMatch(targetEl, chapterDoc, currentBilingualVisibility());
        if (!match) {
          clearBilingualParagraphHover();
          return;
        }
        const peekTarget = buildBilingualPeekTarget(match, contents);
        if (!peekTarget) {
          clearBilingualParagraphHover();
          return;
        }
        const top = Math.round(peekTarget.rect.top);
        const left = Math.round(peekTarget.rect.left);
        const bottom = Math.round(peekTarget.rect.bottom);
        const right = Math.round(peekTarget.rect.right);
        if (
          lastHoveredBilingual &&
          lastHoveredBilingual.groupId === peekTarget.groupId &&
          lastHoveredBilingual.top === top &&
          lastHoveredBilingual.left === left &&
          lastHoveredBilingual.bottom === bottom &&
          lastHoveredBilingual.right === right
        ) {
          return;
        }
        lastHoveredBilingual = {
          groupId: peekTarget.groupId,
          rect: peekTarget.rect,
          top,
          left,
          bottom,
          right,
        };
        bilingualParagraphHoverListener(peekTarget);
      };
      chapterDoc.addEventListener('pointermove', (event: PointerEvent) => {
        if (event.buttons !== 0) return;
        const pre = preFromTarget(event.target);
        if (!pre) {
          if (lastHoveredBlock !== null) {
            lastHoveredBlock = null;
            if (!destroyed) codeBlockHoverListener(null);
          }
          inspectBilingualParagraph(event.target);
          return;
        }
        clearBilingualParagraphHover();
        inspectCodeBlock(pre, { x: event.clientX, y: event.clientY });
      });
      chapterDoc.addEventListener('click', (event: MouseEvent) => {
        if (event.button !== 0 || event.defaultPrevented || hasSelection()) return;
        const pre = preFromTarget(event.target);
        if (!pre) {
          clearCodeBlockHover();
          return;
        }
        inspectCodeBlock(pre, { x: event.clientX, y: event.clientY });
      });
      chapterDoc.addEventListener('focusin', (event: FocusEvent) => {
        inspectCodeBlock(preFromTarget(event.target));
      });
      chapterDoc.addEventListener('pointerdown', () => {
        clearCodeBlockHover();
      });
      chapterDoc.addEventListener('dragstart', (event: DragEvent) => {
        const rawTarget = event.target as Node | null;
        const targetElement =
          rawTarget?.nodeType === 1 ? (rawTarget as Element) : (rawTarget?.parentElement ?? null);
        if (targetElement?.closest('pre a[aria-hidden="true"]')) {
          event.preventDefault();
        }
      });
      chapterDoc.documentElement.addEventListener('pointerleave', (event: PointerEvent) => {
        if (lastHoveredBlock !== null) {
          lastHoveredBlock = null;
          if (!destroyed) codeBlockHoverListener(null);
        }
        if (lastHoveredBilingual !== null) {
          const frameRect = contents.window.frameElement?.getBoundingClientRect() ?? zeroRect;
          const topX = frameRect.left + event.clientX;
          const topY = frameRect.top + event.clientY;
          const { rect } = lastHoveredBilingual;
          const movingIntoMargin =
            topY >= rect.top - 12 &&
            topY <= rect.bottom + 12 &&
            topX >= rect.left - 44 &&
            topX <= rect.right + 44;
          if (!movingIntoMargin) clearBilingualParagraphHover();
        }
      });
      if (chapterDoc.documentElement) {
        const observer = new MutationObserver(() => syncCodeBlockTabStops(contents));
        observer.observe(chapterDoc.documentElement, { childList: true, subtree: true });
        codeTabObservers.add(observer);
      }
    }
    // `section.load()` runs `book.spine.hooks.content` only on the first parse of a
    // chapter, so any later view created by a resize, mode switch, or chapter revisit
    // must receive the latest preferences here too before author colors are audited.
    const { fontScaled } = applyLiveChapterTypography(
      contents.document,
      currentPreferences,
      isFixedLayout,
    );
    if (!wrappedTextWidthContents.has(contents)) {
      const measurable = contents as unknown as { textWidth?: () => number };
      if (typeof measurable.textWidth === 'function') {
        wrappedTextWidthContents.add(contents);
        const originalTextWidth = measurable.textWidth.bind(contents);
        measurable.textWidth = () => {
          if (
            currentMode !== 'scroll' &&
            !isFixedLayout &&
            contents.document.body?.querySelector(`table[${WIDE_TABLE_ATTR}="true"]`) !== null
          ) {
            const clipped = measureClippedTextWidth(contents.document);
            if (clipped !== null) return clipped;
          }
          return originalTextWidth();
        };
      }
    }
    if (!wrappedLocationOfContents.has(contents)) {
      const locatable = contents as unknown as {
        locationOf?: (target: string, ignoreClass?: string) => { left: number; top: number };
      };
      if (typeof locatable.locationOf === 'function') {
        wrappedLocationOfContents.add(contents);
        const originalLocationOf = locatable.locationOf.bind(contents);
        locatable.locationOf = (target: string, ignoreClass?: string) => {
          const pos = originalLocationOf(target, ignoreClass);
          if (currentMode === 'scroll' || isFixedLayout) return pos;
          const chapterDoc = contents.document;
          let targetEl: Element | null = null;
          if (target.startsWith('epubcfi(')) {
            const range = rangeFromCfi(target, contents, chapterDoc);
            if (range) {
              const node = range.startContainer;
              targetEl =
                node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
            }
          } else {
            const frag = extractFragment(target);
            if (frag !== null) targetEl = findFragmentTarget(chapterDoc, frag);
          }
          const wideTable = targetEl?.closest?.(`table[${WIDE_TABLE_ATTR}="true"]`);
          if (!wideTable) return pos;
          const tableRect = wideTable.getBoundingClientRect();
          if (tableRect.width <= 0) return pos;
          // Clamp horizontal target coordinates to the table's own column box so
          // jumping to a scrolled-off cell stays on the table's page instead of
          // turning to a phantom page (#252).
          const clampedLeft = Math.min(
            Math.max(pos.left, tableRect.left),
            Math.max(tableRect.left, tableRect.right - 1),
          );
          return { left: clampedLeft, top: pos.top };
        };
      }
    }
    const wideTableChanged = syncWideTables(contents.document, {
      paginated: currentMode !== 'scroll' && !isFixedLayout,
      columnWidth: viewManager()?.layout?.columnWidth,
    });
    if (fontScaled || wideTableChanged) {
      const views = (
        rendition as unknown as {
          views?: () => { forEach?: (fn: (view: { _needsReframe?: boolean }) => void) => void };
        }
      ).views?.();
      views?.forEach?.((view) => {
        view._needsReframe = true;
      });
      (contents as unknown as { expand?: () => void }).expand?.();
      void (rendition as unknown as { reportLocation?: () => Promise<void> }).reportLocation?.();
    }
    if (activeBilingualInfo.isBilingual) {
      const marked =
        contents.document.body?.querySelector(`[${BILINGUAL_ATTR}="secondary"]`) !== null ||
        markBilingualChapter(contents.document, activeBilingualInfo, opfHint);
      if (marked) {
        applyActiveBilingualStyles(contents.document);
        notifyBilingualState(true);
        if (pendingRevealTarget) {
          const contentsIndex = (contents as unknown as { sectionIndex?: number }).sectionIndex;
          const matchesHref =
            pendingRevealTarget.kind === 'cfi' ||
            typeof contentsIndex !== 'number' ||
            spineItems[contentsIndex]?.href === pendingRevealTarget.href;
          if (matchesHref) {
            revealHiddenBilingualInDoc(pendingRevealTarget, contents, contents.document, true);
          }
        }
      } else {
        removeBilingualStylesFromDocument(contents.document);
      }
    }
    // Dark and Sepia color `html` and `body`; a chapter's own colors survive.
    // The iframe's load event has already run, so its stylesheets are applied.
    if (!isFixedLayout) applyReadableAuthorColors(contents.document, currentPreferences.theme);
    syncCodeBlockTabStops(contents);
    if (currentMode === 'scroll') syncScrollContainer();
  });
  rendition.on('selected', (cfiRange: string, contents: Contents) => {
    const selection = contents.window.getSelection();
    let range: Range | null = null;
    if (selection && selection.rangeCount > 0) {
      try {
        range = selection.getRangeAt(0);
      } catch {
        range = null;
      }
    }
    if (!range && typeof contents.range === 'function') {
      try {
        range = contents.range(cfiRange);
      } catch {
        range = null;
      }
    }
    const text = extractSelectionText(selection, range);
    if (!text) {
      releasedSelection = null;
      selectionListener(null);
      return;
    }
    reportSelection({ cfiRange, text, range, document: contents.document ?? null }, false);
  });
  const emitRelocated = (location: Location, updateAnchor = false) => {
    clearCodeBlockHover();
    for (const contents of contentsList()) {
      syncCodeBlockTabStops(contents);
    }
    // An uncommitted scrub or spring-back moves the hidden strip ahead of commit;
    // keep the reported location on the resting page until the turn settles.
    if (scrubbing || settlingSpringBack) return;
    const totalChapters = Math.max(spineItems.length, 1);
    const rawIndex =
      typeof location.start.index === 'number'
        ? location.start.index
        : spineItems.findIndex((item) => item.href === location.start.href);
    const chapterIndex = Math.min(Math.max(rawIndex >= 0 ? rawIndex : 0, 0), totalChapters - 1);
    const activeContents = contentsList()[0];
    const chapterDoc = activeContents?.document ?? null;
    const section = book.spine.get(chapterIndex) as unknown as LoadableSection | null;

    if (
      !updateAnchor &&
      pendingFragmentTarget &&
      (pendingFragmentTarget.href === location.start.href ||
        isSpinePath({ href: pendingFragmentTarget.href }, location.start.href))
    ) {
      const targetEl = chapterDoc
        ? findFragmentTarget(chapterDoc, pendingFragmentTarget.fragment)
        : null;
      const fragmentCfi =
        targetEl && chapterDoc ? cfiOfElement(section, chapterDoc, targetEl) : null;
      pendingFragmentTarget = undefined;
      if (fragmentCfi) {
        currentCfi = fragmentCfi;
        currentAnchorHref = location.start.href;
        preserveAnchor = true;
      }
    }

    const anchorHref =
      !updateAnchor &&
      preserveAnchor &&
      currentCfi !== undefined &&
      currentCfi.startsWith('epubcfi(')
        ? anchorHrefOf(currentCfi)
        : undefined;
    const keepingAnchor =
      anchorHref !== undefined &&
      (anchorHref === location.start.href ||
        isSpinePath({ href: anchorHref }, location.start.href));
    const effectiveCfi =
      keepingAnchor && currentCfi !== undefined ? currentCfi : location.start.cfi;
    if (!keepingAnchor) {
      preserveAnchor = false;
      currentCfi = effectiveCfi;
      currentAnchorHref = location.start.href;
    } else if (renditionState().location?.start?.cfi !== effectiveCfi) {
      // epub.js' `onResized`, `flow`, and `spread` fall back to
      // `rendition.location.start.cfi` when no explicit CFI is passed; keep it
      // on the preserved reading anchor so native window resizes do not drift
      // back to the spread start (#255).
      Reflect.set(rendition, 'location', {
        ...location,
        start: { ...location.start, cfi: effectiveCfi },
      });
    }
    confirmedCfi = effectiveCfi;
    confirmedAnchorHref = location.start.href;
    confirmedPreserveAnchor = keepingAnchor;
    confirmedLocation = keepingAnchor
      ? ({ ...location, start: { ...location.start, cfi: effectiveCfi } } as Location)
      : location;

    const indexedResult = ensureSpineTocIndexed(chapterIndex, section, chapterDoc, true);
    const indexed = indexedResult?.index ?? null;
    const docBoundaries = indexedResult?.boundaries ?? null;
    const positionRange = rangeFromCfi(effectiveCfi, activeContents, chapterDoc);
    let resolvedTocEntry = resolveEpubPositionTocEntry({
      toc,
      chapterHref: location.start.href,
      document: chapterDoc,
      positionRange,
      failClosed: false,
    });
    if (resolvedTocEntry === null && !positionRange && indexed && effectiveCfi) {
      resolvedTocEntry = resolveTocEntryByCfi(indexed.entries, effectiveCfi, safeCompareCfi);
    }
    const logicalChapter = findLogicalChapterForPosition(logicalChaptersCache, chapterIndex, {
      cfi: effectiveCfi,
      compareCfi: safeCompareCfi,
      document: chapterDoc,
      positionRange,
    });

    const displayed = location.start.displayed;
    const chapterFraction =
      displayed && displayed.total > 0
        ? Math.min(Math.max(displayed.page / displayed.total, 0), 1)
        : 1;
    const bookProgress = Math.round(((chapterIndex + chapterFraction) / totalChapters) * 100);
    // The page's start, so the first page of a chapter sits on its scrubber tick.
    const pageStart =
      displayed && displayed.total > 0
        ? Math.min(Math.max((displayed.page - 1) / displayed.total, 0), 1)
        : 0;

    let reportedPage = displayed?.page;
    let reportedTotalPages = displayed?.total;
    let tocChapterEnd: number | undefined;
    if (logicalChapter?.isSplitSpine) {
      if (displayed && displayed.total > 0 && chapterDoc && currentMode !== 'scroll') {
        const startBoundary =
          logicalChapter.startFragment !== null
            ? ((logicalChapter.tocId !== null
                ? docBoundaries?.byTocId.get(logicalChapter.tocId)
                : undefined) ?? docBoundaries?.byFragment.get(logicalChapter.startFragment))
            : undefined;
        const startEl =
          startBoundary?.targetElement ??
          (logicalChapter.startFragment !== null
            ? findFragmentTarget(chapterDoc, logicalChapter.startFragment)
            : null);
        const startPoint =
          startBoundary !== undefined
            ? startBoundary.firstPointInOrAfter
            : startEl
              ? findFirstReadablePointInOrAfter(chapterDoc, startEl)
              : null;
        const chStartPage =
          logicalChapter.startFragment !== null
            ? (pageOfPosition(chapterDoc, startPoint, startEl, displayed.total) ?? 1)
            : 1;

        let chEndPage = displayed.total;
        if (logicalChapter.nextChapterFragment !== null) {
          const nextBoundary = docBoundaries?.byFragment.get(logicalChapter.nextChapterFragment);
          const nextEl =
            nextBoundary?.targetElement ??
            findFragmentTarget(chapterDoc, logicalChapter.nextChapterFragment);
          const endPoint =
            nextBoundary !== undefined
              ? nextBoundary.lastPointBefore
              : nextEl
                ? findLastReadablePointBefore(chapterDoc, nextEl)
                : null;
          const endPointPage = endPoint
            ? pageOfPosition(chapterDoc, endPoint, null, displayed.total)
            : null;
          if (endPointPage !== null) {
            chEndPage = endPointPage;
          } else if (nextEl) {
            const nextStartPage = pageOfPosition(chapterDoc, null, nextEl, displayed.total);
            if (nextStartPage !== null) chEndPage = Math.max(chStartPage, nextStartPage - 1);
          }
          chEndPage = Math.max(chStartPage, Math.min(chEndPage, displayed.total));
        }

        reportedTotalPages = Math.max(1, chEndPage - chStartPage + 1);
        reportedPage = Math.min(Math.max(displayed.page - chStartPage + 1, 1), reportedTotalPages);
        tocChapterEnd = Math.min(Math.max(reportedPage / reportedTotalPages, 0), 1);
      } else if (currentMode === 'scroll' && chapterDoc && logicalChapter.endCharOffset !== null) {
        const endRange = rangeFromCfi(
          location.end?.cfi ?? effectiveCfi,
          activeContents,
          chapterDoc,
        );
        if (endRange) {
          const endChars = countedOffsetAtRange(chapterDoc, endRange);
          const span = Math.max(logicalChapter.endCharOffset - logicalChapter.startCharOffset, 1);
          tocChapterEnd = Math.min(
            Math.max((endChars - logicalChapter.startCharOffset) / span, 0),
            1,
          );
        }
      }
    }

    locationListener({
      cfi: effectiveCfi,
      ...(location.end?.cfi !== undefined ? { endCfi: location.end.cfi } : {}),
      href: location.start.href,
      chapterIndex,
      totalChapters,
      bookProgress,
      fraction: (chapterIndex + pageStart) / totalChapters,
      chapterStart: pageStart,
      chapterEnd: chapterFraction,
      direction: currentPageDirection(),
      ...(reportedPage !== undefined && reportedTotalPages !== undefined
        ? { page: reportedPage, totalPages: reportedTotalPages }
        : {}),
      ...(resolvedTocEntry !== undefined
        ? {
            tocEntryId: resolvedTocEntry?.id ?? null,
            tocEntryLabel: resolvedTocEntry?.label.trim() ?? null,
          }
        : {}),
      ...(logicalChapter !== null
        ? {
            tocChapterIndex: logicalChapter.index,
            tocTotalChapters: logicalChaptersCache.length,
          }
        : {}),
      ...(tocChapterEnd !== undefined ? { tocChapterEnd } : {}),
    });
  };

  rendition.on('relocated', (location: Location) => {
    if (currentMode === 'scroll') syncScrollContainer();
    emitRelocated(location);
  });
  rendition.on('rendered', () => {
    if (currentMode === 'scroll') syncScrollContainer();
  });
  rendition.on('resized', () => {
    lockReadingAnchor(pendingTarget ?? currentCfi);
    if (currentMode === 'scroll') syncScrollContainer();
  });

  const contentsList = () => rendition.getContents() as unknown as Contents[];

  /**
   * epub.js reports locations late: `display()` resolves the in-flight display as
   * soon as another one replaces it, `reportLocation()` runs a frame after the queue
   * drains, and the resize path clears every view and re-displays the location it
   * last saw. A resize landing around a jump therefore silently undoes it — the Back
   * button is consumed and the page does not move (#41).
   *
   * So every navigation takes an epoch (a newer one always wins), a jump withholds
   * the lagging location from the resize path, and a jump only counts as done once
   * the queue drained, the reader reports the location asked for, and a view exists
   * to show it. A jump overridden on the way is re-issued.
   */
  const renditionState = () =>
    rendition as unknown as {
      location?: { start?: { href?: string; cfi?: string } };
      q: { enqueue: (task: () => Promise<void>) => Promise<unknown> };
    };
  const displayedHref = () => renditionState().location?.start?.href;
  /** epub.js' resize accepts a CFI to restore, which its typings leave out. */
  const resizeTo = (width: number, height: number, target?: string) =>
    (
      rendition as unknown as {
        resize: (width?: number, height?: number, epubcfi?: string) => void;
      }
    ).resize(width, height, target);

  interface QueuedTurn {
    direction: TurnDirection;
    animate: boolean;
    transition: PageTransition | undefined;
    spread: boolean;
    resolve: (turned: boolean) => void;
    reject: (reason?: unknown) => void;
  }

  /** A newer navigation; an older one must neither repair nor wait for it. */
  let navigation = 0;
  let seamEpoch: number | null = null;
  let drainingTurns = false;
  let queueGeneration = 0;
  const pendingTurns: QueuedTurn[] = [];
  const clearPendingTurns = () => {
    queueGeneration += 1;
    if (pendingTurns.length === 0) return;
    const queued = pendingTurns.splice(0, pendingTurns.length);
    for (const item of queued) item.resolve(false);
  };
  const beginNavigation = (preserveQueue = false) => {
    if (!preserveQueue) clearPendingTurns();
    else seamEpoch = null;
    pendingFragmentTarget = undefined;
    return ++navigation;
  };
  /** Where a jump is heading, so a resize restores it instead of the old location. */
  let pendingTarget: string | undefined;

  /** Resolves once epub.js' queue drained and its rAF-gated location report ran. */
  const settled = () =>
    renditionState()
      .q.enqueue(() => new Promise<void>((done) => requestAnimationFrame(() => done())))
      .catch(() => undefined);

  const renderViewPane = (chapterDoc: Document, contents?: Contents) => {
    const views = (
      rendition as unknown as {
        views?: () => {
          forEach?: (
            fn: (view: {
              document?: Document;
              contents?: Contents;
              pane?: { render?: () => void };
            }) => void,
          ) => void;
        };
      }
    ).views?.();
    views?.forEach?.((view) => {
      if (view.document === chapterDoc || (contents !== undefined && view.contents === contents)) {
        view.pane?.render?.();
      }
    });
  };

  const scrollWideTableToCfi = (cfi: string | undefined) => {
    if (!cfi || !cfi.startsWith('epubcfi(') || currentMode === 'scroll' || isFixedLayout) return;
    for (const activeContents of contentsList()) {
      const chapterDoc = activeContents.document;
      const range = rangeFromCfi(cfi, activeContents, chapterDoc);
      if (!range) continue;
      const startNode = range.startContainer;
      const startEl =
        startNode.nodeType === Node.ELEMENT_NODE ? (startNode as Element) : startNode.parentElement;
      const wideTable = startEl?.closest?.(
        `table[${WIDE_TABLE_ATTR}="true"]`,
      ) as HTMLElement | null;
      if (!wideTable) continue;
      const rangeRect = range.getClientRects()[0] ?? range.getBoundingClientRect();
      const tableRect = wideTable.getBoundingClientRect();
      if (tableRect.width <= 0) continue;
      const isRtlTable = chapterDoc.defaultView?.getComputedStyle(wideTable).direction === 'rtl';
      const nextScrollLeft = computeWideTableScrollLeft({
        currentScrollLeft: wideTable.scrollLeft,
        scrollWidth: wideTable.scrollWidth,
        clientWidth: wideTable.clientWidth,
        tableLeft: tableRect.left,
        tableRight: tableRect.right,
        targetLeft: rangeRect.left,
        targetRight: rangeRect.right,
        isRtl: isRtlTable,
      });
      if (nextScrollLeft !== null) {
        wideTable.scrollLeft = nextScrollLeft;
        renderViewPane(chapterDoc, activeContents);
      }
      return;
    }
  };

  const display = async (target?: string, options?: EpubDisplayOptions) => {
    clearCodeBlockHover();
    if (hasMarkedBilingual) clearTemporaryReveals(true);
    // A newer navigation owns the strip: a slide still running would keep writing
    // its old page offset into the chapter this display is about to load.
    settleSlide();
    clearCurlStage();
    const allowReveal = options?.revealHiddenTranslation !== false;
    const resolved = resolveTarget(target);
    const previousCfi = currentCfi;
    const previousAnchorHref = currentAnchorHref;
    const previousPreserveAnchor = preserveAnchor;
    const previousPendingFragment = pendingFragmentTarget;
    const previousLocation = renditionState().location;
    const epoch = beginNavigation();
    const wanted = resolved === undefined ? undefined : book.spine.get(resolved)?.href;
    const fragment =
      resolved !== undefined && !resolved.startsWith('epubcfi(') ? extractFragment(resolved) : null;
    let displayTarget = resolved;
    if (fragment !== null && wanted !== undefined) {
      // epub.js' `contents.locationOf("#id")` only calls `getElementById(raw)` and
      // misses percent-encoded ids or legacy `<a name="...">`. Resolve via CFI when
      // the target document is already rendered and `getElementById(fragment)` misses.
      const renderedDoc = displayedHref() === wanted ? (contentsList()[0]?.document ?? null) : null;
      if (renderedDoc && !renderedDoc.getElementById(fragment)) {
        const el = findFragmentTarget(renderedDoc, fragment);
        const section = book.spine.get(wanted) as unknown as LoadableSection | null;
        const cfi = el ? cfiOfElement(section, renderedDoc, el) : null;
        if (cfi) displayTarget = cfi;
      }
    }
    // On cold reopen, the target chapter has not parsed yet so `hasMarkedBilingual`
    // may still be false. Check whenever the view itself hides a language (monolingual
    // chapters have zero bilingual attributes, so hidden-block lookups return null).
    const hidingBilingual =
      !isFixedLayout &&
      (currentPreferences.epubBilingualView !== 'both' || isBilingualHidingAnything());
    if (
      hidingBilingual &&
      !allowReveal &&
      displayTarget !== undefined &&
      (displayTarget.startsWith('epubcfi(') || (fragment !== null && wanted !== undefined))
    ) {
      // Approximate/positional navigation (Go to %, scrubber, End, Back/Forward,
      // reopening a saved cursor) must never reveal a hidden passage (#280, #286).
      // Move a hidden target to its paired or nearest visible block.
      const visibility = currentBilingualVisibility();
      const renderedSameChapter = wanted !== undefined && displayedHref() === wanted;
      if (renderedSameChapter) {
        const section = book.spine.get(wanted) as unknown as LoadableSection | null;
        for (const activeContents of contentsList()) {
          const hiddenBlock = displayTarget.startsWith('epubcfi(')
            ? findHiddenBlockForCfi(
                displayTarget,
                activeContents,
                activeContents.document,
                visibility,
              )
            : fragment !== null
              ? findHiddenBlockForFragment(fragment, activeContents.document, visibility)
              : null;
          if (!hiddenBlock) continue;
          const fallbackEl = findFallbackVisibleBlock(
            hiddenBlock,
            activeContents.document,
            visibility,
          );
          const fallbackCfi = fallbackEl
            ? cfiForVisibleElement(
                section,
                activeContents,
                activeContents.document,
                fallbackEl,
                visibility,
              )
            : null;
          if (fallbackCfi) {
            displayTarget = fallbackCfi;
          }
          break;
        }
      } else if (wanted !== undefined) {
        const targetSpineIndex = spineItems.findIndex((item) => item.href === wanted);
        if (targetSpineIndex >= 0) {
          const targetToCheck = displayTarget;
          const fallbackCfi = await withSection(
            targetSpineIndex,
            (section, chapterDoc) => {
              const hiddenBlock = targetToCheck.startsWith('epubcfi(')
                ? findHiddenBlockForCfi(targetToCheck, undefined, chapterDoc, visibility)
                : fragment !== null
                  ? findHiddenBlockForFragment(fragment, chapterDoc, visibility)
                  : null;
              if (!hiddenBlock) return null;
              const fallbackEl = findFallbackVisibleBlock(hiddenBlock, chapterDoc, visibility);
              if (!fallbackEl) return null;
              return cfiForVisibleElement(section, undefined, chapterDoc, fallbackEl, visibility);
            },
            null,
          );
          if (epoch !== navigation || destroyed) return;
          if (fallbackCfi) {
            displayTarget = fallbackCfi;
          }
        }
      }
    }
    pendingRevealTarget =
      hidingBilingual && allowReveal
        ? displayTarget !== undefined && displayTarget.startsWith('epubcfi(')
          ? { kind: 'cfi', cfi: displayTarget }
          : fragment !== null && wanted !== undefined
            ? { kind: 'fragment', href: wanted, fragment }
            : undefined
        : undefined;
    if (pendingRevealTarget !== undefined) {
      // Reveal on the cached section doc and any already-rendered live view BEFORE
      // `rendition.display()` measures target rects, so hidden blocks lay out
      // with real geometry instead of collapsing to 0x0.
      const targetSection =
        wanted !== undefined ? (spineItems.find((item) => item.href === wanted) ?? null) : null;
      if (targetSection?.document) {
        revealHiddenBilingualInDoc(pendingRevealTarget, undefined, targetSection.document, false);
      }
      if (wanted !== undefined && displayedHref() === wanted) {
        for (const activeContents of contentsList()) {
          if (
            revealHiddenBilingualInDoc(
              pendingRevealTarget,
              activeContents,
              activeContents.document,
              true,
            )
          ) {
            (activeContents as unknown as { expand?: () => void }).expand?.();
          }
        }
      }
    }
    if (displayTarget !== undefined) {
      currentCfi = displayTarget;
      currentAnchorHref = wanted;
    }
    preserveAnchor = displayTarget !== undefined && displayTarget.startsWith('epubcfi(');
    pendingFragmentTarget =
      displayTarget !== undefined &&
      !displayTarget.startsWith('epubcfi(') &&
      fragment !== null &&
      wanted !== undefined
        ? { href: wanted, fragment }
        : undefined;
    // epub.js' resize path clears all views and re-displays `this.location.start.cfi`
    // only when `this.location && this.location.start` is truthy (`onResized`). Seeding
    // `location` with the destination ahead of `reportLocation()` keeps a resize during
    // the jump from either restoring the pre-jump chapter or skipping re-display after
    // `manager.resize()` detaches the in-flight iframe.
    pendingTarget = displayTarget;
    Reflect.set(
      rendition,
      'location',
      displayTarget !== undefined && wanted !== undefined
        ? { start: { href: wanted, cfi: displayTarget } }
        : undefined,
    );
    try {
      await (rendition.display(displayTarget) as unknown as Promise<void>);
      if (epoch !== navigation || !wanted) return;
      if (pendingRevealTarget !== undefined && !hasActiveRevealNotice) {
        let revealedAfterDisplay = false;
        for (const activeContents of contentsList()) {
          if (
            revealHiddenBilingualInDoc(
              pendingRevealTarget,
              activeContents,
              activeContents.document,
              true,
            )
          ) {
            revealedAfterDisplay = true;
            (activeContents as unknown as { expand?: () => void }).expand?.();
          }
        }
        if (revealedAfterDisplay && epoch === navigation) {
          await (rendition.display(displayTarget) as unknown as Promise<void>);
        }
      }
      // An href match alone would also be true of a view that only scrolled, or of
      // one the resize destroyed; the contents check tells a landed jump from those.
      const landed = async () => {
        await settled();
        const ok =
          epoch !== navigation || (displayedHref() === wanted && contentsList().length > 0);
        if (ok && epoch === navigation) {
          scrollWideTableToCfi(displayTarget);
        }
        return ok;
      };
      if (await landed()) return;
      // Each repair starts from a drained queue, so a late resize cannot interleave
      // with it the way it did with the original jump.
      for (let repair = 0; repair < 2; repair += 1) {
        if (epoch !== navigation) return;
        await (rendition.display(displayTarget) as unknown as Promise<void>);
        if (await landed()) return;
      }
    } catch (err) {
      // Never retain an unconfirmed target CFI after a failed display (#121).
      if (epoch === navigation) {
        if (hasMarkedBilingual) clearTemporaryReveals(true);
        currentCfi = previousCfi;
        currentAnchorHref = previousAnchorHref;
        preserveAnchor = previousPreserveAnchor;
        pendingFragmentTarget = previousPendingFragment;
        Reflect.set(rendition, 'location', previousLocation);
      }
      throw err;
    } finally {
      if (epoch === navigation) {
        pendingTarget = undefined;
        pendingRevealTarget = undefined;
      }
    }
  };

  /**
   * Chapters loaded only for `withSection`, by how many calls are using each.
   * Search and the measuring pass can ask for the same chapter at once; the last
   * one out unloads it, so neither finds the document gone under it.
   */
  const borrowed = new Map<number, { users: number; ready: Promise<unknown> }>();

  /** Runs `read` on a spine chapter's document, loading it only for the call. */
  const withSection = async <T>(
    index: number,
    read: (section: LoadableSection, chapterDoc: Document) => T,
    fallback: T,
  ): Promise<T> => {
    const section = book.spine.get(index) as unknown as LoadableSection | null;
    if (!section) return fallback;
    let loan = borrowed.get(index);
    // Loaded by the rendition: it is showing, so it stays loaded.
    if (!loan && section.document && section.contents) {
      return read(section, section.document);
    }
    if (loan) {
      loan.users += 1;
    } else {
      loan = { users: 1, ready: section.load(book.load.bind(book)) };
      borrowed.set(index, loan);
    }
    try {
      await loan.ready;
      return section.document ? read(section, section.document) : fallback;
    } finally {
      loan.users -= 1;
      if (loan.users === 0) {
        borrowed.delete(index);
        section.unload();
      }
    }
  };

  // ---- The paginated strip: continuous page turns ---------------------------

  /**
   * epub.js builds its view manager on its own render queue, so it does not exist
   * when this engine is created: every use asks for it again.
   */
  const viewManager = () => (rendition as unknown as { manager?: PaginatedManager }).manager;
  let scrollManager: PaginatedManager | undefined;
  const onManagerScrolled = () => {
    // In Scroll mode, user scrolling moves the reading anchor; in paginated
    // modes, epub.js' internal scrollTo calls during relayout must not.
    if (
      currentMode === 'scroll' &&
      !scrubbing &&
      !settlingSpringBack &&
      pendingTarget === undefined
    ) {
      preserveAnchor = false;
      pendingFragmentTarget = undefined;
    }
  };
  const attachManagerScrollListener = () => {
    const manager = viewManager();
    if (!manager || manager === scrollManager) return;
    scrollManager?.off?.('scrolled', onManagerScrolled);
    scrollManager = manager;
    manager.on?.('scrolled', onManagerScrolled);
  };
  attachManagerScrollListener();
  rendition.on('started', attachManagerScrollListener);

  interface PaginatedStrip {
    container: HTMLElement;
    stride: number;
    axis: 'horizontal' | 'vertical';
    rtl: boolean;
    rtlScrollType: 'default' | 'negative' | 'reverse';
    viewportSpan: number;
    scrollSpan: number;
    maxPos: number;
  }

  /** Page progression direction, accounting for spine metadata and `vertical-rl` chapters. */
  const currentPageDirection = (): EpubPageDirection => {
    const manager = viewManager();
    const managerDir = manager?.settings?.direction;
    if (managerDir === 'rtl') return 'rtl';
    if (manager?.writingMode === 'vertical-rl') return 'rtl';
    if (managerDir === 'ltr') return 'ltr';
    const renditionDir = (rendition as unknown as { settings?: { direction?: string } }).settings
      ?.direction;
    if (renditionDir === 'rtl') return 'rtl';
    const container = manager?.container;
    if (container && (container.dir === 'rtl' || container.style.direction === 'rtl')) {
      return 'rtl';
    }
    return metadataDirection;
  };

  const isRtl = (): boolean => currentPageDirection() === 'rtl';

  /** Visual screen direction for slide/curl animations (negated for RTL books). */
  const visualDirection = (direction: TurnDirection): TurnDirection =>
    isRtl() ? (direction > 0 ? -1 : 1) : direction;

  /**
   * The strip epub.js lays a chapter out on: CSS columns stepped along either
   * `scrollLeft` (LTR positive, RTL negative/default) or `scrollTop` (`vertical-rl`).
   * All turn math runs on a direction-free page offset `0..maxPos` and translates
   * to the container's native scroll coordinate only at read/write boundaries.
   */
  const strip = (): PaginatedStrip | null => {
    if (currentMode === 'scroll') return null;
    const manager = viewManager();
    const container = manager?.container;
    if (!container) return null;
    const axis: 'horizontal' | 'vertical' =
      manager?.settings?.axis === 'vertical' ? 'vertical' : 'horizontal';
    if (axis === 'vertical') {
      if (container.clientHeight <= 0) return null;
      const stride = manager?.layout?.height || container.clientHeight;
      if (stride <= 0) return null;
      const viewportSpan = container.offsetHeight || container.clientHeight;
      const scrollSpan = container.scrollHeight;
      return {
        container,
        stride,
        axis,
        rtl: false,
        rtlScrollType: 'negative',
        viewportSpan,
        scrollSpan,
        maxPos: Math.max(0, scrollSpan - container.clientHeight),
      };
    }
    if (container.clientWidth <= 0) return null;
    const stride = manager?.layout?.delta ?? container.clientWidth;
    if (stride <= 0) return null;
    const rtl =
      manager?.settings?.direction === 'rtl' ||
      container.dir === 'rtl' ||
      container.style.direction === 'rtl' ||
      (manager?.settings?.direction === undefined && metadataDirection === 'rtl');
    const rtlScrollType = manager?.settings?.rtlScrollType ?? 'negative';
    const viewportSpan = container.offsetWidth || container.clientWidth;
    const scrollSpan = container.scrollWidth;
    return {
      container,
      stride,
      axis,
      rtl,
      rtlScrollType,
      viewportSpan,
      scrollSpan,
      maxPos: Math.max(0, scrollSpan - container.clientWidth),
    };
  };

  const readStripPos = (current: PaginatedStrip): number => {
    if (current.axis === 'vertical') return Math.max(0, current.container.scrollTop);
    if (!current.rtl) return current.container.scrollLeft;
    if (current.rtlScrollType === 'default') {
      return Math.max(0, current.maxPos - current.container.scrollLeft);
    }
    if (current.rtlScrollType === 'reverse') {
      return Math.max(0, current.container.scrollLeft);
    }
    return Math.max(0, -current.container.scrollLeft);
  };

  const writeStripPos = (current: PaginatedStrip, pos: number): void => {
    if (current.axis === 'vertical') {
      current.container.scrollTop = Math.max(0, pos);
      return;
    }
    if (!current.rtl) {
      current.container.scrollLeft = pos;
      return;
    }
    if (current.rtlScrollType === 'default') {
      current.container.scrollLeft = Math.max(0, current.maxPos - pos);
      return;
    }
    if (current.rtlScrollType === 'reverse') {
      current.container.scrollLeft = Math.max(0, pos);
      return;
    }
    current.container.scrollLeft = pos <= 0 ? 0 : -pos;
  };

  const stepStripPos = (
    current: PaginatedStrip,
    fromPos: number,
    direction: TurnDirection,
  ): number =>
    direction > 0
      ? Math.min(fromPos + current.stride, current.maxPos)
      : Math.max(0, fromPos - current.stride);

  /**
   * The strip's own slide. It is driven from script rather than handed to
   * `slideScroll`, because a second turn has to be able to take over: the frame
   * loop is cancelled and the strip put where the first turn was heading, so a
   * turn never starts from half-way between two pages — and a slide never keeps
   * writing offsets into a chapter that has already been replaced.
   */
  let slideFrame = 0;
  let slideTarget = 0;
  let slideDone: (() => void) | null = null;

  const cancelSlide = () => {
    if (slideFrame !== 0) {
      cancelAnimationFrame(slideFrame);
      slideFrame = 0;
    }
    const done = slideDone;
    slideDone = null;
    if (done) done();
  };

  const reportLocation = () => {
    (rendition as unknown as { reportLocation?: () => void }).reportLocation?.();
  };

  const setStripHidden = (hidden: boolean) => {
    const current = strip();
    if (current) current.container.style.visibility = hidden ? 'hidden' : '';
  };

  const isReportedLocation = (value: unknown): value is Location => {
    if (!value || typeof value !== 'object') return false;
    const start = (value as { start?: { cfi?: unknown; href?: unknown } }).start;
    return typeof start?.cfi === 'string' && typeof start.href === 'string';
  };

  const readVisibleLocation = (): Location | undefined => {
    try {
      const located = (
        rendition as unknown as { currentLocation?: () => Location | undefined }
      ).currentLocation?.();
      return isReportedLocation(located) ? located : undefined;
    } catch {
      // Fake or unmounted renditions may not implement `currentLocation()`.
      return undefined;
    }
  };

  const syncCurrentCfiFromScroll = (updateAnchor = true) => {
    if (updateAnchor) preserveAnchor = false;
    const located = readVisibleLocation();
    if (located) {
      if (updateAnchor) {
        currentCfi = located.start.cfi;
        currentAnchorHref = located.start.href;
      }
      Reflect.set(rendition, 'location', located);
      emitRelocated(located, updateAnchor);
    }
    reportLocation();
  };

  const restoreScrubBaseLocation = (
    baseCfi: string | undefined,
    baseLocation: unknown,
    basePreserveAnchor = false,
    baseAnchorHref?: string,
  ) => {
    // Prefer the actually visible location after spring-back; fall back to the
    // confirmed location captured before the scrub (never an unconfirmed jump target).
    preserveAnchor = basePreserveAnchor;
    const visible = readVisibleLocation();
    const resolvedLocation =
      visible ?? (isReportedLocation(baseLocation) ? baseLocation : confirmedLocation);
    const resolvedCfi =
      basePreserveAnchor && baseCfi !== undefined
        ? baseCfi
        : (resolvedLocation?.start.cfi ?? baseCfi ?? confirmedCfi);
    if (resolvedCfi !== undefined) {
      currentCfi = resolvedCfi;
      currentAnchorHref =
        basePreserveAnchor && baseAnchorHref !== undefined
          ? baseAnchorHref
          : (resolvedLocation?.start.href ?? confirmedAnchorHref);
    }
    if (resolvedLocation !== undefined) {
      Reflect.set(rendition, 'location', resolvedLocation);
      emitRelocated(resolvedLocation);
    } else if (baseLocation !== undefined) {
      Reflect.set(rendition, 'location', baseLocation);
    }
    reportLocation();
  };

  /** Puts the strip where the slide in flight was heading, if one is running. */
  const settleSlide = () => {
    seam.armed = false;
    if (slideStage !== null) {
      const stage = slideStage;
      const current = strip();
      // A scrub still under the fingers or springing back has not committed, so
      // it lands on `scrubBase`; a turn or committed scrub records its landing.
      const cancelling = scrubbing || settlingSpringBack;
      const landing = cancelling ? scrubBase : stage.landing;
      if (cancelling) {
        scrubbing = false;
        scrubMoved = false;
        settlingSpringBack = false;
      }
      cancelStage();
      endSlideStage();
      if (current && (!stage.seam || cancelling)) writeStripPos(current, landing);
      if (cancelling) {
        restoreScrubBaseLocation(
          scrubBaseCfi,
          scrubBaseLocation,
          scrubBasePreserveAnchor,
          scrubBaseAnchorHref,
        );
      } else if (!stage.seam) {
        syncCurrentCfiFromScroll();
      }
      return;
    }
    const inFlight = slideFrame !== 0 || slideDone !== null;
    cancelSlide();
    if (scrubbing && scrubCurl === null) {
      const moved = scrubMoved;
      scrubbing = false;
      scrubMoved = false;
      settlingSpringBack = false;
      if (moved) {
        const current = strip();
        if (current) writeStripPos(current, scrubBase);
        restoreScrubBaseLocation(
          scrubBaseCfi,
          scrubBaseLocation,
          scrubBasePreserveAnchor,
          scrubBaseAnchorHref,
        );
      }
      return;
    }
    // Without this, a finished slide's target would be re-applied to a chapter
    // that has since been replaced, and the strip would jump to the old page.
    if (!inFlight) return;
    const current = strip();
    if (current) {
      writeStripPos(current, slideTarget);
      syncCurrentCfiFromScroll();
    }
  };

  /*
   * The whole-page slide. Scrolling the strip only moves text inside the reading
   * measure, leaving the margins of the same paper standing still; so the
   * outgoing page is mirrored across the page area and the live pane carries the
   * incoming one, and the two travel together. `offset` runs from 0 to
   * `-visual * paneWidth`, which puts the seam between them at the page area's
   * edges instead of at the text column's.
   */
  let slideStage: {
    direction: TurnDirection;
    visual: TurnDirection;
    paneWidth: number;
    offset: number;
    surface: HTMLElement;
    /** Direction-free strip position this stage lands on when settled or discarded. */
    landing: number;
    /** True when the turn crosses a chapter seam and awaits `rendition.next/prev`. */
    seam: boolean;
  } | null = null;
  let stageFrame = 0;
  let stageDone: (() => void) | null = null;

  /** The paper the turn moves: the full-area pane, or the host in a bare fixture. */
  const slideSurface = (): HTMLElement =>
    element.closest<HTMLElement>('[data-testid="epub-slide-pane"]') ?? element;

  const applySlideStage = (offset: number) => {
    const stage = slideStage;
    if (stage === null) return;
    stage.offset = offset;
    if (curlHost) curlHost.style.transform = `translateX(${offset}px)`;
    stage.surface.style.transform = `translateX(${stage.visual * stage.paneWidth + offset}px)`;
    // The pane's leading edge is the seam; a soft cast shadow reads as the page
    // edge passing over the outgoing paper. It fades in and out with the travel.
    const progress = Math.min(Math.abs(offset) / Math.max(stage.paneWidth, 1), 1);
    const strength = Math.sin(Math.PI * progress);
    if (strength < 0.02) {
      stage.surface.style.boxShadow = '';
    } else {
      const cast = -stage.visual * (10 + 14 * progress);
      stage.surface.style.boxShadow = `${cast}px 0 24px -4px var(--page-turn-cast, rgba(20, 16, 12, 0.25))`;
    }
  };

  const endSlideStage = () => {
    const stage = slideStage;
    slideStage = null;
    if (stage) {
      stage.surface.style.transform = '';
      stage.surface.style.boxShadow = '';
      stage.surface.style.zIndex = '';
    }
    setStripHidden(false);
    if (curlHost) {
      curlHost.style.transform = '';
      curlHost.style.visibility = 'hidden';
      curlHost.replaceChildren();
    }
    // A bare fixture stages the host itself; clear it even when a pane was used.
    if (element) element.style.transform = '';
  };

  const cancelStage = () => {
    if (stageFrame !== 0) {
      cancelAnimationFrame(stageFrame);
      stageFrame = 0;
    }
    const done = stageDone;
    stageDone = null;
    if (done) done();
  };

  /**
   * Mirrors the outgoing page and advances the host to the incoming one, so the
   * first painted frame is the outgoing page alone. Returns the page area's
   * width, or `null` when the strip cannot be staged and the caller must fall
   * back to scrolling it.
   */
  const beginSlideStage = (
    direction: TurnDirection,
    options?: { seam?: boolean; useExistingMirror?: boolean; advanceStrip?: boolean },
  ): number | null => {
    const current = strip();
    const mirror = curlHost;
    if (!current || !mirror || prefersReducedMotion()) return null;
    const paneWidth = mirror.getBoundingClientRect().width;
    if (paneWidth <= 0) return null;
    if (!options?.useExistingMirror && !captureOutgoingSpread()) return null;
    const surface = slideSurface();
    const isSeam = options?.seam ?? false;
    const advance = options?.advanceStrip ?? !isSeam;
    const visual = visualDirection(direction);
    const currentPos = readStripPos(current);
    const landing = advance ? stepStripPos(current, currentPos, direction) : currentPos;
    slideStage = { direction, visual, paneWidth, offset: 0, surface, landing, seam: isSeam };
    mirror.style.transform = 'translateX(0px)';
    surface.style.boxShadow = '';
    // Keep the incoming pane above the outgoing mirror (`z-10`) and below the
    // page-turn chevrons (`z-20`) so its leading-edge seam shadow falls onto the
    // outgoing paper instead of being occluded behind it.
    surface.style.zIndex = '15';
    surface.style.transform = `translateX(${visual * paneWidth}px)`;
    setStripHidden(isSeam);
    if (advance) writeStripPos(current, landing);
    return paneWidth;
  };

  /**
   * Flips an existing stage to the other direction without re-cloning the page:
   * the outgoing page at `base` is the one the mirror already holds. Returns
   * `false` when there is no stage or strip to restage.
   */
  const restageSlideStage = (
    direction: TurnDirection,
    base: number,
    options?: { seam?: boolean },
  ): boolean => {
    const stage = slideStage;
    const current = strip();
    if (stage === null || !current) return false;
    const isSeam = options?.seam ?? false;
    const visual = visualDirection(direction);
    const landing = isSeam ? base : stepStripPos(current, base, direction);
    stage.direction = direction;
    stage.visual = visual;
    stage.offset = 0;
    stage.landing = landing;
    stage.seam = isSeam;
    setStripHidden(isSeam);
    writeStripPos(current, landing);
    if (curlHost) curlHost.style.transform = 'translateX(0px)';
    stage.surface.style.boxShadow = '';
    stage.surface.style.zIndex = '15';
    stage.surface.style.transform = `translateX(${visual * stage.paneWidth}px)`;
    return true;
  };

  const animateSlideStage = (to: number, duration: number): Promise<void> =>
    new Promise((resolve) => {
      const stage = slideStage;
      if (stage === null) {
        resolve();
        return;
      }
      const from = stage.offset;
      if (duration <= 0 || Math.abs(to - from) < 0.5) {
        applySlideStage(to);
        resolve();
        return;
      }
      cancelStage();
      const started = performance.now();
      stageDone = resolve;
      const step = () => {
        const progress = Math.min((performance.now() - started) / duration, 1);
        applySlideStage(from + (to - from) * easeOut(progress));
        if (progress < 1) {
          stageFrame = requestAnimationFrame(step);
        } else {
          stageFrame = 0;
          stageDone = null;
          resolve();
        }
      };
      stageFrame = requestAnimationFrame(step);
    });

  const slideStrip = (target: number, duration: number): Promise<void> =>
    new Promise((resolve) => {
      const current = strip();
      if (!current) {
        resolve();
        return;
      }
      cancelSlide();
      slideTarget = target;
      const from = readStripPos(current);
      if (prefersReducedMotion() || duration <= 0 || Math.abs(target - from) < 0.5) {
        writeStripPos(current, target);
        resolve();
        return;
      }
      const started = performance.now();
      slideDone = resolve;
      const step = () => {
        const progress = Math.min((performance.now() - started) / duration, 1);
        writeStripPos(current, from + (target - from) * easeOut(progress));
        if (progress < 1) {
          slideFrame = requestAnimationFrame(step);
        } else {
          slideFrame = 0;
          slideDone = null;
          resolve();
        }
      };
      slideFrame = requestAnimationFrame(step);
    });

  /** Direction-free offset where the strip sat when the fingers landed. */
  let scrubbing = false;
  let scrubMoved = false;
  let settlingSpringBack = false;
  let scrubBase = 0;
  let scrubBaseCfi: string | undefined;
  let scrubBaseAnchorHref: string | undefined;
  let scrubBasePreserveAnchor = false;
  let scrubBaseLocation: unknown;
  let scrubTransition: PageTransition | undefined;
  let scrubSpread = false;

  /** Whether the chapter has another page that way, independent of LTR/RTL/vertical. */
  const canTurnInPlace = (direction: TurnDirection): boolean => {
    const current = strip();
    if (!current) return false;
    const base = scrubbing ? scrubBase : readStripPos(current);
    if (direction < 0) return base > 1;
    return current.axis === 'vertical'
      ? base + current.viewportSpan < current.scrollSpan - 1
      : base + current.viewportSpan + current.stride <= current.scrollSpan + 1;
  };

  /**
   * epub.js empties the container before the next chapter's iframe has loaded, so
   * a turn across a spine seam shows a blank page for as long as the parse takes.
   * While a seam turn is armed, `views.clear()` forgets its views instead of
   * destroying them: their iframes stay painted in the strip, one page away from
   * the incoming chapter, and the turn slides across the seam between them.
   */
  const seam = { armed: false, held: [] as ChapterView[] };
  let seamViews: PaginatedManager['views'];
  let clearViews: (() => void) | undefined;

  /** Installs the hold on epub.js' view collection, once that collection exists. */
  const ensureSeamHold = (): boolean => {
    if (clearViews !== undefined) return true;
    const views = viewManager()?.views;
    if (!views) return false;
    const original = views.clear.bind(views);
    views.clear = () => {
      if (!seam.armed) {
        original();
        return;
      }
      for (const view of views._views ?? []) {
        const held = view.element;
        if (held?.parentElement) {
          // `manager.clear()` calls `views.hide()` before `views.clear()`, hiding
          // both the view wrapper and its iframe before we hold them for the slide.
          held.style.visibility = 'visible';
          for (const frame of held.querySelectorAll('iframe')) {
            frame.style.visibility = 'visible';
          }
          seam.held.push(view);
        }
      }
      views._views = [];
      views.length = 0;
    };
    seamViews = views;
    clearViews = original;
    return true;
  };

  /**
   * Runs epub.js' own teardown for a view the seam hold kept painted. Removing
   * only the element would leave the chapter's `ResizeObserver` connected, its
   * listeners attached and its blob URL alive, once per seam turn.
   */
  const destroyHeldView = (view: ChapterView) => {
    const element = view.element;
    const views = seamViews;
    // `Views.destroy` takes the element out of its own container, so it only
    // applies while the element is still there.
    if (views && element && views.container && element.parentElement === views.container) {
      views.destroy(view);
      return;
    }
    view.destroy?.();
    element?.remove();
  };

  /** Arms the hold, and returns what settles it once the new chapter is up. */
  const armSeam = ():
    ((direction: TurnDirection, options?: { animate?: boolean }) => Promise<void>) | null => {
    if (!ensureSeamHold()) return null;
    seam.armed = true;
    seam.held = [];
    // The turn this seam belongs to. A newer navigation — a contents jump, a link,
    // a relayout — owns the strip from then on, and this one must not write to it.
    const epoch = navigation;
    return async (direction, options) => {
      seam.armed = false;
      const held = seam.held;
      seam.held = [];
      const current = epoch === navigation ? strip() : null;
      let finalPos: number | null = null;
      try {
        if (current && held.length > 0) {
          const { stride, axis, scrollSpan } = current;
          const heldSpan = held.reduce(
            (sum, view) =>
              sum +
              (axis === 'vertical'
                ? (view.element?.offsetHeight ?? 0)
                : (view.element?.offsetWidth ?? 0)),
            0,
          );
          /*
           * The seam is a page turn too: the held chapter's last page is the
           * outgoing page, and the incoming chapter's first page is one stride
           * away. Stage it like an in-place turn, so the margins of both chapters
           * travel with the paper instead of standing still at the seam.
           */
          const slideSeam = async (target: number) => {
            if (options?.animate === false) return;
            const paneWidth = beginSlideStage(direction);
            if (paneWidth === null) {
              await slideStrip(target, PAGE_SLIDE_MS);
              return;
            }
            const stage = slideStage;
            await animateSlideStage(
              -(stage?.visual ?? visualDirection(direction)) * paneWidth,
              PAGE_SLIDE_MS,
            );
            if (slideStage === stage) endSlideStage();
          };
          if (direction > 0) {
            const start = Math.max(0, heldSpan - stride);
            writeStripPos(current, start);
            finalPos = 0;
            await slideSeam(start + stride);
          } else {
            const incomingSpan = Math.max(0, scrollSpan - heldSpan);
            writeStripPos(current, incomingSpan);
            const target = Math.max(0, incomingSpan - stride);
            finalPos = target;
            await slideSeam(target);
          }
        }
      } finally {
        // Only this seam turn may clean up its stage; a newer navigation owns its own.
        if (epoch === navigation && slideStage !== null) {
          cancelStage();
          endSlideStage();
        }
        for (const view of held) destroyHeldView(view);
        if (current && finalPos !== null && epoch === navigation) {
          // Re-measure strip after removing held views so `maxPos` reflects the new chapter.
          const settledStrip = strip() ?? current;
          writeStripPos(settledStrip, finalPos);
          (rendition as unknown as { reportLocation?: () => void }).reportLocation?.();
        }
      }
    };
  };

  let curlHost: HTMLElement | null = null;
  let curlShadow: HTMLElement | null = null;
  let cancelCurl: (() => void) | null = null;
  let curlRunToken: symbol | null = null;
  let scrubCurl: {
    spread: boolean;
    direction: TurnDirection | null;
    progress: number;
    captured: boolean;
    seam: boolean;
  } | null = null;

  const clearCurlStage = () => {
    const restoreBase = (scrubbing && scrubMoved) || settlingSpringBack;
    const hadActiveCurl = cancelCurl !== null;
    curlRunToken = null;
    cancelCurl?.();
    cancelCurl = null;
    scrubCurl = null;
    scrubbing = false;
    scrubMoved = false;
    settlingSpringBack = false;
    scrubTransition = undefined;
    scrubSpread = false;
    seam.armed = false;
    setStripHidden(false);
    resetPaperCurl(curlHost, curlShadow);
    if (curlHost) {
      curlHost.style.transform = '';
      curlHost.style.visibility = 'hidden';
      curlHost.replaceChildren();
    }
    if (restoreBase) {
      const current = strip();
      if (current) writeStripPos(current, scrubBase);
      restoreScrubBaseLocation(
        scrubBaseCfi,
        scrubBaseLocation,
        scrubBasePreserveAnchor,
        scrubBaseAnchorHref,
      );
    } else if (hadActiveCurl) {
      syncCurrentCfiFromScroll();
    }
  };

  const runCurlAnimation = (params: {
    from: number;
    to: number;
    duration: number;
    direction: TurnDirection;
    spread: boolean;
    captured: boolean;
    token: symbol;
  }): Promise<boolean> =>
    new Promise((resolve) => {
      let settledRun = false;
      const settleRun = (completed: boolean) => {
        if (settledRun) return;
        settledRun = true;
        cancelCurl = null;
        if (curlRunToken === params.token) {
          curlRunToken = null;
          setStripHidden(false);
          if (curlHost) {
            curlHost.style.visibility = 'hidden';
            curlHost.replaceChildren();
          }
        }
        resolve(completed);
      };
      const cancelAnim = animatePaperCurl({
        outgoing: params.captured ? curlHost : null,
        shadow: curlShadow,
        direction: visualDirection(params.direction),
        from: params.from,
        to: params.to,
        duration: params.duration,
        spread: params.spread,
        onFinish: () => settleRun(true),
      });
      if (!settledRun) {
        cancelCurl = () => {
          cancelAnim();
          settleRun(false);
        };
      }
    });

  /**
   * Captures the currently visible EPUB views inside an inert mirror above the
   * live strip so `curlHost` can peel away at (0, 0) without moving `epub-host`
   * or promoting multi-thousand-pixel `.epub-view` layers to the GPU.
   */
  const captureOutgoingSpread = (): boolean => {
    if (!curlHost || currentMode === 'scroll') return false;
    curlHost.replaceChildren();
    const current = strip();
    const container = current?.container ?? element;
    const scrollLeft = current?.container.scrollLeft ?? 0;
    const scrollTop = current?.container.scrollTop ?? 0;
    const viewportWidth = current?.container.clientWidth ?? element.clientWidth;
    const viewportHeight = current?.container.clientHeight ?? element.clientHeight;
    const doc = curlHost.ownerDocument;
    /*
     * The mirror spans the whole page area, while the live strip only spans the
     * reading measure. The copied views are clipped to a box the size of the live
     * viewport, positioned where that viewport sits inside the page, so columns
     * from the previous or next page never show in the paper margins; the paper
     * around the box is the mirror's own.
     */
    const hostBox = element.getBoundingClientRect();
    const containerBox = container.getBoundingClientRect();
    const mirrorBox = curlHost.getBoundingClientRect();
    const hasContainerBox = containerBox.width > 0 && containerBox.height > 0;
    const viewport = doc.createElement('div');
    viewport.dataset.testid = 'epub-mirror-viewport';
    viewport.style.position = 'absolute';
    viewport.style.left = `${hostBox.left - mirrorBox.left}px`;
    viewport.style.top = `${hostBox.top - mirrorBox.top}px`;
    viewport.style.width = `${viewportWidth}px`;
    viewport.style.height = `${viewportHeight}px`;
    viewport.style.overflow = 'hidden';
    viewport.style.pointerEvents = 'none';
    curlHost.appendChild(viewport);

    for (const view of container.querySelectorAll<HTMLElement>('.epub-view')) {
      const viewWidth = view.offsetWidth;
      const viewBox = hasContainerBox ? view.getBoundingClientRect() : null;
      let relativeLeft: number;
      let relativeTop: number;
      if (viewBox && viewBox.width > 0 && viewBox.height > 0) {
        if (
          viewBox.right <= containerBox.left - 1 ||
          viewBox.left >= containerBox.right + 1 ||
          viewBox.bottom <= containerBox.top - 1 ||
          viewBox.top >= containerBox.bottom + 1
        ) {
          continue;
        }
        relativeLeft = viewBox.left - containerBox.left;
        relativeTop = viewBox.top - containerBox.top;
      } else {
        const viewLeft = view.offsetLeft;
        if (viewportWidth > 0 && viewWidth > 0) {
          if (
            viewLeft + viewWidth <= scrollLeft - 1 ||
            viewLeft >= scrollLeft + viewportWidth + 1
          ) {
            continue;
          }
        }
        relativeLeft = viewLeft - scrollLeft;
        relativeTop = view.offsetTop - scrollTop;
      }
      const viewClone = doc.createElement('div');
      viewClone.style.position = 'absolute';
      viewClone.style.top = `${relativeTop}px`;
      viewClone.style.left = `${relativeLeft}px`;
      viewClone.style.width = view.style.width || `${viewWidth}px`;
      viewClone.style.height = view.style.height || `${view.offsetHeight}px`;
      viewClone.style.overflow = 'hidden';
      viewClone.style.pointerEvents = 'none';
      viewport.appendChild(viewClone);

      mirrorLiveFrame(view, viewClone, doc);

      for (const child of Array.from(view.children)) {
        if (child.tagName.toLowerCase() !== 'svg') continue;
        const svgClone = doc.importNode(child, true) as SVGSVGElement;
        stripCloneIdentifiers(svgClone);
        svgClone.style.pointerEvents = 'none';
        viewClone.appendChild(svgClone);
      }
    }

    // JSDOM fallback when `epubjs` views are mocked without `.epub-view` nodes.
    const fallbackDoc = contentsList()[0]?.document;
    if (viewport.childElementCount === 0 && fallbackDoc?.body) {
      const cloneBox = doc.createElement('div');
      cloneBox.style.cssText = 'position:absolute;inset:0;pointer-events:none;overflow:hidden;';
      for (const node of Array.from(fallbackDoc.body.childNodes)) {
        const imported = doc.importNode(node, true);
        if (imported instanceof Element) stripCloneIdentifiers(imported, true);
        cloneBox.appendChild(imported);
      }
      viewport.appendChild(cloneBox);
    }

    if (viewport.childElementCount === 0) {
      viewport.remove();
      return false;
    }
    /*
     * The spine is a sibling of the live host, not part of the `.epub-view`, so
     * the mirror would lose the outgoing spread's gutter as soon as the pane
     * moves. Copy it into the mirror viewport at the same place, so it travels
     * with the outgoing paper while the incoming pane brings its own.
     */
    const liveSpine = element.parentElement?.querySelector<HTMLElement>(
      '[data-testid="epub-spine"]',
    );
    if (liveSpine) {
      const spineBox = liveSpine.getBoundingClientRect();
      const spineClone = doc.createElement('div');
      spineClone.dataset.testid = 'epub-mirror-spine';
      spineClone.style.position = 'absolute';
      spineClone.style.left = `${spineBox.left - hostBox.left}px`;
      spineClone.style.top = `${spineBox.top - hostBox.top}px`;
      spineClone.style.width = `${spineBox.width}px`;
      spineClone.style.height = `${spineBox.height}px`;
      spineClone.style.backgroundImage = getComputedStyle(liveSpine).backgroundImage;
      spineClone.style.pointerEvents = 'none';
      viewport.appendChild(spineClone);
    }
    curlHost.style.visibility = 'visible';
    return true;
  };

  const currentChapterIndex = (direction: TurnDirection): number => {
    const views = viewManager()?.views?._views;
    const view = (direction > 0 ? views?.at(-1) : views?.[0]) as
      (ChapterView & { index?: number; section?: { index?: number } }) | undefined;
    if (typeof view?.section?.index === 'number') return view.section.index;
    if (typeof view?.index === 'number') return view.index;
    const contents = contentsList();
    const frame = direction > 0 ? contents.at(-1) : contents[0];
    const frameIndex = (frame as (Contents & { sectionIndex?: number }) | undefined)?.sectionIndex;
    if (typeof frameIndex === 'number') return frameIndex;
    const start = renditionState().location?.start as
      { index?: number; href?: string; cfi?: string } | undefined;
    if (typeof start?.index === 'number') return start.index;
    if (start?.href) {
      const byHref = spineIndexOf(start.href);
      if (byHref >= 0) return byHref;
    }
    const cfi = start?.cfi ?? currentCfi;
    if (cfi) {
      const section = book.spine.get(cfi) as { index?: number; href?: string } | null;
      if (typeof section?.index === 'number') return section.index;
      if (section?.href) {
        const byHref = spineIndexOf(section.href);
        if (byHref >= 0) return byHref;
      }
    }
    return -1;
  };

  const canCrossChapter = (direction: TurnDirection): boolean => {
    if (spineItems.length === 0) return false;
    const views = viewManager()?.views?._views;
    const view = (direction > 0 ? views?.at(-1) : views?.[0]) as
      (ChapterView & { section?: { next?: () => unknown; prev?: () => unknown } }) | undefined;
    const section = view?.section;
    if (direction > 0 && typeof section?.next === 'function') {
      return Boolean(section.next());
    }
    if (direction < 0 && typeof section?.prev === 'function') {
      return Boolean(section.prev());
    }
    const index = currentChapterIndex(direction);
    if (index < 0) return false;
    return direction > 0 ? index < spineItems.length - 1 : index > 0;
  };

  const drainPendingTurns = async (gen: number): Promise<boolean> => {
    drainingTurns = true;
    let lastMovedItem: QueuedTurn | null = null;
    try {
      while (pendingTurns.length > 0 && gen === queueGeneration && !destroyed) {
        const item = pendingTurns.shift();
        if (!item) break;
        const isFinal = pendingTurns.length === 0;
        let moved = false;
        try {
          moved = await executeTurn(
            item.direction,
            isFinal ? item.animate : false,
            isFinal ? item.transition : 'none',
            item.spread,
            isFinal,
          );
        } catch (err) {
          item.reject(err);
          for (const remaining of pendingTurns.splice(0, pendingTurns.length)) {
            remaining.resolve(false);
          }
          if (lastMovedItem) {
            const winner = lastMovedItem;
            lastMovedItem = null;
            winner.resolve(true);
            return true;
          }
          return false;
        }
        if (gen !== queueGeneration || destroyed) {
          item.resolve(false);
          return false;
        }
        if (moved) {
          lastMovedItem?.resolve(false);
          lastMovedItem = item;
        } else {
          item.resolve(false);
        }
      }
      if (lastMovedItem) {
        const winner = lastMovedItem;
        lastMovedItem = null;
        winner.resolve(true);
        return true;
      }
      return false;
    } finally {
      lastMovedItem?.resolve(false);
      drainingTurns = false;
    }
  };

  const finishSeamTurn = async (epoch: number): Promise<boolean> => {
    syncCurrentCfiFromScroll();
    if (epoch !== navigation || destroyed) return false;
    if (!drainingTurns && pendingTurns.length > 0) {
      const drainGen = queueGeneration;
      const laterMoved = await drainPendingTurns(drainGen);
      if (drainGen !== queueGeneration || destroyed) return false;
      return !laterMoved;
    }
    return true;
  };

  const clearOtherChapterReveals = () => {
    if (hasMarkedBilingual && !destroyed) {
      clearTemporaryReveals(true, displayedHref());
    }
  };

  const crossChapter = (direction: TurnDirection): Promise<void> => {
    const manager = viewManager();
    const rtlOrVertical = isRtl() || manager?.settings?.axis === 'vertical';
    const turnPromise = (direction > 0
      ? rendition.next()
      : rendition.prev()) as unknown as Promise<void>;
    if (!rtlOrVertical) return turnPromise;
    const beforeViews = manager?.views?._views ? [...manager.views._views] : null;
    const beforeIndex = currentChapterIndex(direction);
    return turnPromise.then(async () => {
      if (destroyed) return;
      const currentManager = viewManager();
      const afterViews = currentManager?.views?._views;
      // epub.js' RTL `next()` checks `scrollLeft - delta > -scrollWidth` with zero
      // tolerance for fractional pixels, and its vertical `prev()` leaves scrollTop
      // at 0. Recover cleanly when a cross-chapter turn stalls on the same view.
      const stuckOnSameView =
        beforeViews !== null &&
        beforeViews.length > 0 &&
        afterViews !== undefined &&
        afterViews.length === beforeViews.length &&
        afterViews.every((view, index) => view === beforeViews[index]);
      if (stuckOnSameView && beforeIndex >= 0) {
        const targetHref = spineItems[beforeIndex + direction]?.href;
        if (targetHref !== undefined) {
          await (rendition.display(targetHref) as unknown as Promise<void>);
          if (destroyed) return;
        }
      }
      if (direction < 0 && currentMode !== 'scroll') {
        const landed = strip();
        if (landed && (landed.axis === 'vertical' || stuckOnSameView)) {
          writeStripPos(landed, landed.maxPos);
        }
      }
    });
  };

  const executeTurn = async (
    direction: TurnDirection,
    animate: boolean,
    transition?: PageTransition,
    spread = false,
    allowAnimation = true,
  ): Promise<boolean> => {
    clearCodeBlockHover();
    if (hasMarkedBilingual && hasActiveRevealNotice) {
      // Dismiss the temporary reveal notice without collapsing the revealed
      // translation out of the chapter layout mid-turn, so the next/previous
      // page never skips or repeats original paragraphs (#278).
      dismissTemporaryRevealNotice(true);
    }
    // A turn starts from a whole page, so any slide or curl still running settles first.
    settleSlide();
    clearCurlStage();
    const inDrain = drainingTurns;
    const epoch = beginNavigation(inDrain);
    pendingTarget = undefined;

    const shouldAnimateFinal = () =>
      allowAnimation && pendingTurns.length === 0 && epoch === navigation && !destroyed;

    if (currentMode === 'scroll') {
      const scroller =
        element.querySelector<HTMLElement>('.epub-container') ??
        (viewManager()?.container as HTMLElement | undefined) ??
        null;
      if (scroller && scroller.clientHeight > 0) {
        const contentRoot =
          scroller.querySelector('iframe')?.contentDocument?.body ??
          contentsList()[0]?.document?.body ??
          scroller;
        const nextTop = computeScrollPageStep({ scroller, contentRoot, direction });
        if (nextTop !== null) {
          scroller.scrollTop = nextTop;
          syncCurrentCfiFromScroll();
          return true;
        }
        const atBoundary =
          direction > 0
            ? scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1
            : scroller.scrollTop <= 1;
        if (!atBoundary) return false;
      }
      if (!canCrossChapter(direction)) return false;
      seamEpoch = epoch;
      try {
        await (direction > 0 ? rendition.next() : rendition.prev());
        if (epoch !== navigation || destroyed) return false;
        if (hasMarkedBilingual) clearTemporaryReveals(true, displayedHref());
        if (direction < 0) {
          for (const contents of contentsList()) {
            (contents as unknown as { expand?: () => void }).expand?.();
          }
          await settled();
          if (epoch !== navigation || destroyed) return false;
          syncScrollContainer();
          const nextScroller =
            element.querySelector<HTMLElement>('.epub-container') ??
            (viewManager()?.container as HTMLElement | undefined) ??
            scroller;
          if (nextScroller) {
            nextScroller.scrollTop = Math.max(
              0,
              nextScroller.scrollHeight - nextScroller.clientHeight,
            );
          }
        } else {
          syncScrollContainer();
        }
        if (seamEpoch === epoch) seamEpoch = null;
        return finishSeamTurn(epoch);
      } catch (err) {
        if (!inDrain && epoch === navigation) clearPendingTurns();
        throw err;
      } finally {
        if (seamEpoch === epoch) seamEpoch = null;
      }
    }

    if (transition === 'curl' && !prefersReducedMotion() && (curlHost || curlShadow)) {
      if (canTurnInPlace(direction)) {
        const current = strip();
        if (current) {
          const captured = allowAnimation ? captureOutgoingSpread() : false;
          if (captured)
            applyPaperCurl(curlHost, curlShadow, 0, visualDirection(direction), { spread });
          writeStripPos(current, stepStripPos(current, readStripPos(current), direction));
          syncCurrentCfiFromScroll();
          if (!allowAnimation) return true;
          const token = Symbol('curl');
          curlRunToken = token;
          const completed = await runCurlAnimation({
            from: 0,
            to: 1,
            duration: PAGE_CURL_MS,
            direction,
            spread,
            captured,
            token,
          });
          return completed && epoch === navigation && !destroyed;
        }
      }
      if (!canCrossChapter(direction)) return false;
      const captured = captureOutgoingSpread();
      if (captured) applyPaperCurl(curlHost, curlShadow, 0, visualDirection(direction), { spread });
      seamEpoch = epoch;
      try {
        await crossChapter(direction);
      } catch (err) {
        if (seamEpoch === epoch) seamEpoch = null;
        if (epoch === navigation) {
          if (!inDrain) clearPendingTurns();
          clearCurlStage();
        }
        throw err;
      }
      if (seamEpoch === epoch) seamEpoch = null;
      if (epoch !== navigation || destroyed) return false;
      clearOtherChapterReveals();
      if (shouldAnimateFinal()) {
        const token = Symbol('curl');
        curlRunToken = token;
        const completed = await runCurlAnimation({
          from: 0,
          to: 1,
          duration: PAGE_CURL_MS,
          direction,
          spread,
          captured,
          token,
        });
        if (completed && epoch === navigation && !destroyed) {
          syncCurrentCfiFromScroll();
        }
        return completed && epoch === navigation && !destroyed;
      }
      clearCurlStage();
      return finishSeamTurn(epoch);
    }

    if (canTurnInPlace(direction)) {
      const current = strip();
      if (current) {
        if (animate && allowAnimation) {
          const paneWidth = beginSlideStage(direction);
          if (paneWidth !== null) {
            const stage = slideStage;
            await animateSlideStage(
              -(stage?.visual ?? visualDirection(direction)) * paneWidth,
              PAGE_SLIDE_MS,
            );
            // A newer turn may have taken the stage over; it owns the cleanup.
            if (slideStage === stage) endSlideStage();
            if (epoch !== navigation || destroyed) return false;
            syncCurrentCfiFromScroll();
            return true;
          }
          const targetPos = stepStripPos(current, readStripPos(current), direction);
          await slideStrip(targetPos, PAGE_SLIDE_MS);
          if (epoch !== navigation || destroyed) return false;
          syncCurrentCfiFromScroll();
          return true;
        }
        writeStripPos(current, stepStripPos(current, readStripPos(current), direction));
        syncCurrentCfiFromScroll();
        return true;
      }
    }

    if (!canCrossChapter(direction)) return false;

    if (animate && !prefersReducedMotion() && curlHost) {
      const paneWidth = curlHost.getBoundingClientRect().width;
      if (paneWidth > 0 && captureOutgoingSpread()) {
        // Freeze the outgoing page above the strip while epub.js parses and lays
        // out the next chapter so `views.clear()` / `scrollTo(0, 0)` never flashes.
        curlHost.style.transform = 'translateX(0px)';
        seamEpoch = epoch;
        try {
          await crossChapter(direction);
        } catch (err) {
          if (seamEpoch === epoch) seamEpoch = null;
          if (epoch === navigation) {
            if (!inDrain) clearPendingTurns();
            clearCurlStage();
          }
          throw err;
        }
        if (seamEpoch === epoch) seamEpoch = null;
        if (epoch !== navigation || destroyed) return false;
        clearOtherChapterReveals();
        if (shouldAnimateFinal()) {
          const stagedWidth = beginSlideStage(direction, {
            useExistingMirror: true,
            advanceStrip: false,
          });
          if (stagedWidth !== null) {
            const stage = slideStage;
            await animateSlideStage(
              -(stage?.visual ?? visualDirection(direction)) * stagedWidth,
              PAGE_SLIDE_MS,
            );
            if (slideStage === stage) endSlideStage();
            if (epoch !== navigation || destroyed) return false;
            syncCurrentCfiFromScroll();
            return true;
          }
        }
        clearCurlStage();
        return finishSeamTurn(epoch);
      }
    }

    const settleSeam = animate && !prefersReducedMotion() ? armSeam() : null;
    seamEpoch = epoch;
    try {
      await crossChapter(direction);
    } catch (err) {
      if (!inDrain && epoch === navigation) clearPendingTurns();
      throw err;
    } finally {
      if (seamEpoch === epoch) seamEpoch = null;
      if (settleSeam) await settleSeam(direction, { animate: shouldAnimateFinal() });
    }
    if (epoch !== navigation || destroyed) return false;
    clearOtherChapterReveals();
    return finishSeamTurn(epoch);
  };

  const turn = async (
    direction: TurnDirection,
    animate: boolean,
    transition?: PageTransition,
    spread = false,
  ): Promise<boolean> => {
    if (seamEpoch !== null && seamEpoch === navigation) {
      return new Promise<boolean>((resolve, reject) => {
        pendingTurns.push({ direction, animate, transition, spread, resolve, reject });
      });
    }
    return executeTurn(direction, animate, transition, spread);
  };

  const endScrub = async (committed: TurnDirection | null) => {
    if (committed !== null && hasMarkedBilingual && hasActiveRevealNotice) {
      dismissTemporaryRevealNotice(true);
    }
    const activeCurl = scrubCurl;
    const transition = scrubTransition;
    const spread = scrubSpread;
    const base = scrubBase;
    const baseCfi = scrubBaseCfi;
    const baseAnchorHref = scrubBaseAnchorHref;
    const basePreserveAnchor = scrubBasePreserveAnchor;
    const baseLocation = scrubBaseLocation;
    const inPlace = committed !== null && canTurnInPlace(committed);
    scrubbing = false;
    scrubMoved = false;
    scrubTransition = undefined;
    scrubSpread = false;
    scrubCurl = null;
    if (activeCurl) {
      const current = strip();
      if (!current || activeCurl.direction === null) {
        clearCurlStage();
        return;
      }
      writeStripPos(current, base);
      const inPlaceCurl = committed !== null && committed === activeCurl.direction && inPlace;
      if (committed === null || committed !== activeCurl.direction) {
        const epoch = navigation;
        settlingSpringBack = true;
        setStripHidden(activeCurl.seam);
        const token = Symbol('curl');
        curlRunToken = token;
        const completed = await runCurlAnimation({
          from: activeCurl.progress,
          to: 0,
          duration: PAGE_SPRING_BACK_MS,
          direction: activeCurl.direction,
          spread: activeCurl.spread,
          captured: activeCurl.captured,
          token,
        });
        if (!completed || epoch !== navigation || destroyed || scrubbing) return;
        settlingSpringBack = false;
        setStripHidden(false);
        restoreScrubBaseLocation(baseCfi, baseLocation, basePreserveAnchor, baseAnchorHref);
        return;
      }
      const duration = Math.max(120, Math.round((1 - activeCurl.progress) * PAGE_CURL_MS));
      if (inPlaceCurl) {
        const epoch = navigation;
        setStripHidden(false);
        writeStripPos(current, stepStripPos(current, base, committed));
        const token = Symbol('curl');
        curlRunToken = token;
        const completed = await runCurlAnimation({
          from: activeCurl.progress,
          to: 1,
          duration,
          direction: committed,
          spread: activeCurl.spread,
          captured: activeCurl.captured,
          token,
        });
        if (completed && epoch === navigation && !destroyed && !scrubbing && !settlingSpringBack) {
          syncCurrentCfiFromScroll();
        }
        return;
      }
      const epoch = beginNavigation();
      setStripHidden(true);
      applyPaperCurl(
        activeCurl.captured ? curlHost : null,
        curlShadow,
        activeCurl.progress,
        visualDirection(committed),
        {
          spread: activeCurl.spread,
        },
      );
      try {
        await crossChapter(committed);
      } catch (err) {
        if (epoch === navigation) clearCurlStage();
        throw err;
      }
      if (epoch !== navigation || destroyed) return;
      clearOtherChapterReveals();
      setStripHidden(false);
      const token = Symbol('curl');
      curlRunToken = token;
      const completed = await runCurlAnimation({
        from: activeCurl.progress,
        to: 1,
        duration,
        direction: committed,
        spread: activeCurl.spread,
        captured: activeCurl.captured,
        token,
      });
      if (completed && epoch === navigation && !destroyed && !scrubbing) {
        syncCurrentCfiFromScroll();
      }
      return;
    }

    const current = strip();
    if (!current) return;

    // A staged scrub settles the whole-page slide the fingers were driving.
    if (slideStage !== null) {
      const stage = slideStage;
      const commit =
        committed !== null && committed === stage.direction && (stage.seam ? true : inPlace);
      if (!commit) {
        const epoch = navigation;
        settlingSpringBack = true;
        // Record where this settle lands before the animation: an interruption
        // during the spring-back must restore the cancelled scrub's page.
        stage.landing = base;
        await animateSlideStage(0, PAGE_SPRING_BACK_MS);
        // A turn or navigation that arrived during the settle owns the page now.
        if (epoch !== navigation || slideStage !== stage || destroyed) return;
        settlingSpringBack = false;
        writeStripPos(current, base);
        endSlideStage();
        restoreScrubBaseLocation(baseCfi, baseLocation, basePreserveAnchor, baseAnchorHref);
        return;
      }
      if (!stage.seam) {
        const epoch = navigation;
        stage.landing = stepStripPos(current, base, stage.direction);
        await animateSlideStage(-stage.visual * stage.paneWidth, PAGE_SLIDE_MS);
        if (epoch !== navigation || slideStage !== stage || destroyed) return;
        endSlideStage();
        syncCurrentCfiFromScroll();
        return;
      }
      const epoch = beginNavigation();
      // Keep the outgoing page visible where the fingers released until the next
      // chapter finishes loading so a slow parse never leaves a blank paper pane.
      try {
        await crossChapter(committed);
      } catch (err) {
        if (epoch === navigation && slideStage === stage) {
          cancelStage();
          endSlideStage();
        }
        throw err;
      }
      if (epoch !== navigation || slideStage !== stage || destroyed) return;
      clearOtherChapterReveals();
      setStripHidden(false);
      const landed = strip();
      stage.landing = landed ? readStripPos(landed) : 0;
      const progress = Math.min(Math.abs(stage.offset) / Math.max(stage.paneWidth, 1), 1);
      const duration = Math.max(120, Math.round((1 - progress) * PAGE_SLIDE_MS));
      await animateSlideStage(-stage.visual * stage.paneWidth, duration);
      if (epoch !== navigation || slideStage !== stage || destroyed) return;
      endSlideStage();
      syncCurrentCfiFromScroll();
      return;
    }

    settleSlide();
    // Only `slide` settles by moving the strip. `none`, `fade` and `stack` land at
    // once and play their own motion on the incoming page, as a turn does.
    const slides = transition === undefined || transition === 'slide';
    const settleMs = slides ? PAGE_SLIDE_MS : 0;
    const springMs = slides ? PAGE_SPRING_BACK_MS : 0;
    if (committed === null) {
      const epoch = navigation;
      settlingSpringBack = true;
      await slideStrip(base, springMs);
      if (epoch === navigation && !destroyed && !scrubbing && settlingSpringBack) {
        settlingSpringBack = false;
        restoreScrubBaseLocation(baseCfi, baseLocation, basePreserveAnchor, baseAnchorHref);
      }
      return;
    }
    if (inPlace) {
      const epoch = navigation;
      await slideStrip(stepStripPos(current, base, committed), settleMs);
      if (epoch === navigation && !destroyed && !scrubbing && !settlingSpringBack) {
        syncCurrentCfiFromScroll();
      }
      return;
    }
    // The fingers reached the chapter's edge: settle back, then cross the seam.
    const epoch = navigation;
    await slideStrip(base, springMs);
    if (epoch !== navigation || destroyed || scrubbing) return;
    await turn(committed, transition === 'slide', transition, spread);
  };

  const syncLoadedDocumentsBilingual = (excludeDoc?: Document): boolean => {
    indexedTocBySpine.clear();
    let markedAny = false;
    const seen = new Set<Document>();
    const applyDoc = (doc: Document, isLive: boolean): void => {
      if (doc === excludeDoc || seen.has(doc)) return;
      seen.add(doc);
      if (activeBilingualInfo.isBilingual) {
        const marked = markBilingualChapter(doc, activeBilingualInfo, opfHint);
        if (marked) {
          markedAny = true;
          applyActiveBilingualStyles(doc);
        } else {
          removeBilingualStylesFromDocument(doc);
        }
      } else {
        clearBilingualChapterMarkers(doc);
        removeBilingualStylesFromDocument(doc);
      }
      if (isLive && !isFixedLayout) {
        doc.documentElement?.removeAttribute('data-synapse-color-theme');
        applyReadableAuthorColors(doc, currentPreferences.theme);
      }
    };
    for (const item of spineItems) {
      if (item.document) applyDoc(item.document, false);
    }
    for (const contents of contentsList()) {
      applyDoc(contents.document, true);
    }
    return markedAny;
  };

  const relayoutAfterBilingualChange = (target: string | undefined): Promise<void> | undefined => {
    lockReadingAnchor(target);
    const views = (
      rendition as unknown as {
        views?: () => { forEach?: (fn: (view: { _needsReframe?: boolean }) => void) => void };
      }
    ).views?.();
    views?.forEach?.((view) => {
      view._needsReframe = true;
    });
    for (const contents of contentsList()) {
      (contents as unknown as { expand?: () => void }).expand?.();
    }
    if (element.clientWidth > 0 && element.clientHeight > 0) {
      clearPendingTurns();
      resizeTo(element.clientWidth, element.clientHeight, target);
      if (target) {
        const epoch = beginNavigation();
        pendingTarget = target;
        return (rendition.display(target) as unknown as Promise<void>)
          .then(async () => {
            if (epoch === navigation && !destroyed) await settled();
          })
          .catch(() => undefined)
          .finally(() => {
            if (epoch === navigation) pendingTarget = undefined;
          });
      }
    }
    return undefined;
  };

  onBilingualConfigRecomputed = (excludeDoc?: Document) => {
    const markedOther = syncLoadedDocumentsBilingual(excludeDoc);
    if (markedOther) notifyBilingualState(true);
  };

  const spineIndexOf = (href: string) => {
    const path = href.split('#')[0] ?? '';
    if (!path.replace(/^(\.\/|\/)+/, '')) return -1;
    return spineItems.findIndex((item) => isSpinePath(item, path));
  };

  return {
    toc,
    get logicalChapters() {
      return logicalChaptersCache;
    },
    isFixedLayout,
    get isBilingual() {
      return hasMarkedBilingual;
    },
    get bilingualLanguages(): EpubBilingualLanguages {
      return currentBilingualLanguages();
    },
    getBilingualSummary(): CachedBilingualSummary | undefined {
      if (
        !hasMarkedBilingual ||
        !detectedBilingualInfo.isBilingual ||
        !detectedBilingualInfo.primary ||
        detectedBilingualInfo.secondary.length === 0
      ) {
        return undefined;
      }
      return {
        isBilingual: true,
        primary: detectedBilingualInfo.primary,
        secondary: [...detectedBilingualInfo.secondary],
        matchLevel: detectedBilingualInfo.matchLevel ?? 'primary',
      };
    },
    restoreBilingualSummary(summary: CachedBilingualSummary): void {
      if (
        isFixedLayout ||
        !summary.isBilingual ||
        !summary.primary ||
        summary.secondary.length === 0
      ) {
        return;
      }
      cachedBilingualBase = {
        isBilingual: true,
        primary: summary.primary,
        secondary: [...summary.secondary],
        languages: [summary.primary, ...summary.secondary],
        matchLevel: summary.matchLevel,
      };
      if (!detectedBilingualInfo.isBilingual) {
        detectedBilingualInfo = cachedBilingualBase;
        activeBilingualInfo = applyBilingualSwap(detectedBilingualInfo, currentBilingualSwapped);
        syncLoadedDocumentsBilingual();
      }
      notifyBilingualState(true);
    },
    setBilingualSwapped(swapped: boolean) {
      if (swapped === currentBilingualSwapped) return undefined;
      clearCodeBlockHover();
      const rawTarget = pendingTarget ?? currentCfi;
      const shouldRelayout = isBilingualHidingAnything();
      currentBilingualSwapped = swapped;
      if (!detectedBilingualInfo.isBilingual) return undefined;
      clearTemporaryReveals(true);
      activeBilingualInfo = applyBilingualSwap(detectedBilingualInfo, currentBilingualSwapped);
      syncLoadedDocumentsBilingual();
      notifyBilingualState(hasMarkedBilingual);
      const safeTarget = shouldRelayout
        ? resolveSafeRelayoutTarget(rawTarget, currentBilingualVisibility())
        : rawTarget;
      if (shouldRelayout && safeTarget !== undefined && safeTarget !== rawTarget) {
        currentCfi = safeTarget;
        currentAnchorHref = anchorHrefOf(safeTarget) ?? currentAnchorHref;
        confirmedCfi = safeTarget;
        confirmedAnchorHref = currentAnchorHref;
      }
      if (shouldRelayout) {
        return relayoutAfterBilingualChange(safeTarget);
      }
      return undefined;
    },
    setBilingualActiveLanguages(languages: readonly string[] | null) {
      const normalizedNext =
        languages === null || activeBilingualInfo.secondary.length <= 1
          ? null
          : normalizeEnabledSecondaryLanguages(activeBilingualInfo.secondary, languages);
      const prevSig = activeSecondaryLanguages?.join(',') ?? '*';
      const nextSig = normalizedNext?.join(',') ?? '*';
      if (prevSig === nextSig) return undefined;
      clearCodeBlockHover();
      const rawTarget = pendingTarget ?? currentCfi;
      const nextVisibility = bilingualVisibilityFor(
        currentPreferences.epubBilingualView,
        normalizedNext,
      );
      const safeTarget = hasMarkedBilingual
        ? resolveSafeRelayoutTarget(rawTarget, nextVisibility)
        : rawTarget;
      clearTemporaryReveals(true);
      activeSecondaryLanguages = normalizedNext;
      if (safeTarget !== undefined && safeTarget !== rawTarget) {
        currentCfi = safeTarget;
        currentAnchorHref = anchorHrefOf(safeTarget) ?? currentAnchorHref;
        confirmedCfi = safeTarget;
        confirmedAnchorHref = currentAnchorHref;
      }
      if (!hasMarkedBilingual || isFixedLayout) return undefined;
      for (const item of spineItems) {
        if (
          item.document &&
          item.document.body?.querySelector(`[${BILINGUAL_ATTR}="secondary"]`) !== null
        ) {
          applyActiveBilingualStyles(item.document);
        }
      }
      for (const contents of contentsList()) {
        if (contents.document.body?.querySelector(`[${BILINGUAL_ATTR}="secondary"]`) !== null) {
          applyActiveBilingualStyles(contents.document);
          contents.document.documentElement?.removeAttribute('data-synapse-color-theme');
          applyReadableAuthorColors(contents.document, currentPreferences.theme);
        }
      }
      return relayoutAfterBilingualChange(safeTarget);
    },
    onBilingualChange(listener) {
      bilingualChangeListener = listener;
    },
    onBilingualParagraphHover(listener) {
      bilingualParagraphHoverListener = listener;
    },
    peekBilingualParagraph(afterGroupId?: string | null) {
      const visibility = currentBilingualVisibility();
      if (!isBilingualHidingAnything(visibility)) return null;
      const visibleEntries: { match: BilingualPeekMatch; contents: Contents }[] = [];
      let selectedGroupId: string | null = null;
      for (const contents of contentsList()) {
        const chapterDoc = contents.document;
        if (!afterGroupId && selectedGroupId === null) {
          const sel = contents.window?.getSelection?.() ?? chapterDoc.getSelection?.() ?? null;
          if (sel && sel.rangeCount > 0) {
            const node = sel.getRangeAt(0).startContainer;
            const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
            const selMatch = findBilingualPeekMatch(el, chapterDoc, visibility);
            if (selMatch) selectedGroupId = selMatch.groupId;
          }
        }
        for (const match of collectChapterBilingualPeekMatches(chapterDoc, visibility)) {
          if (computeVisibleElementViewportRect(match.anchorElement, contents) !== null) {
            visibleEntries.push({ match, contents });
          }
        }
      }
      if (visibleEntries.length === 0) return null;
      let chosen = visibleEntries[0]!;
      if (afterGroupId) {
        const currentIndex = visibleEntries.findIndex(
          (entry) => entry.match.groupId === afterGroupId,
        );
        chosen =
          currentIndex >= 0
            ? visibleEntries[(currentIndex + 1) % visibleEntries.length]!
            : visibleEntries[0]!;
      } else if (selectedGroupId) {
        const selectedEntry = visibleEntries.find(
          (entry) => entry.match.groupId === selectedGroupId,
        );
        if (selectedEntry) chosen = selectedEntry;
      }
      return buildBilingualPeekTarget(chosen.match, chosen.contents);
    },
    metadataTitle,
    direction: metadataDirection,
    chapterCount: spineItems.length,
    async searchChapter(chapterIndex, query, options) {
      if (query.trim() === '') return [];
      return withSection(
        chapterIndex,
        (section, chapterDoc) => {
          const visibility = currentBilingualVisibility();
          const skipHiddenBilingual =
            isBilingualHidingAnything(visibility) && !options?.includeHiddenBilingual;
          const { fullText, nodes } = collectText(
            chapterDoc,
            skipHiddenBilingual ? { hiddenBilingualVisibility: visibility } : undefined,
          );
          if (skipHiddenBilingual && options?.onHiddenMatchCount) {
            const hiddenSegments: string[] = [];
            let currentHiddenRoot: Element | null = null;
            let buffer = '';
            forEachReadableText(chapterDoc, (node) => {
              const hiddenRoot = findHiddenBilingualAncestor(node.parentElement, visibility, {
                ignoreReveal: true,
              });
              if (hiddenRoot === null) return;
              if (hiddenRoot !== currentHiddenRoot) {
                if (buffer) hiddenSegments.push(buffer);
                currentHiddenRoot = hiddenRoot;
                buffer = node.data;
              } else {
                buffer += node.data;
              }
            });
            if (buffer) hiddenSegments.push(buffer);
            let hiddenCount = 0;
            for (const segment of hiddenSegments) {
              hiddenCount += findSearchMatches(segment, query, options).length;
            }
            options.onHiddenMatchCount(hiddenCount);
          }
          const rawMatches = findSearchMatches(fullText, query, options);
          // Counted like the measuring pass, so a mark sits where the weights put it.
          const counted = countedOffsets(fullText, [
            ...rawMatches.map((match) => match.start),
            fullText.length,
          ]);
          const countedLength = counted.at(-1) ?? 0;
          const fallbackLabel = findTocLabel(toc, section.href) ?? `Ch. ${chapterIndex + 1}`;
          const resolveMatchLabel = createSearchTocLabelResolver(toc, section.href, chapterDoc);
          const matches: EpubSearchMatch[] = [];

          for (let index = 0; index < rawMatches.length; index += 1) {
            const match = rawMatches[index];
            if (!match) continue;
            const startEntry = nodes.find((entry) => entry.end > match.start);
            const endEntry = nodes.findLast((entry) => entry.start < match.end);
            if (!startEntry || !endEntry) continue;
            const startOffset = Math.max(0, match.start - startEntry.start);
            const endOffset = Math.min(endEntry.node.data.length, match.end - endEntry.start);
            const range = chapterDoc.createRange();
            range.setStart(startEntry.node, startOffset);
            range.setEnd(endEntry.node, endOffset);
            const cfiRange = section.cfiFromRange(range);
            const snippet = buildSearchSnippet(fullText, match.start, match.end);
            const resolvedLabel = resolveMatchLabel(range);
            const locationLabel =
              resolvedLabel !== undefined
                ? (resolvedLabel ?? `Ch. ${chapterIndex + 1}`)
                : fallbackLabel;
            matches.push({
              id: `epub-${chapterIndex}-${index}`,
              cfiRange,
              chapterHref: section.href,
              chapterIndex,
              chapterFraction: countedLength > 0 ? (counted[index] ?? 0) / countedLength : 0,
              locationLabel,
              ...snippet,
            });
          }
          return matches;
        },
        [],
      );
    },
    async resolveCfiText(cfiRange) {
      let cfi: EpubCFI;
      try {
        cfi = new EpubCFI(cfiRange);
      } catch {
        return null;
      }
      if (
        !Number.isInteger(cfi.spinePos) ||
        cfi.spinePos < 0 ||
        cfi.spinePos >= spineItems.length
      ) {
        return null;
      }
      return withSection(
        cfi.spinePos,
        (_section, chapterDoc) => {
          try {
            const range = cfi.toRange(chapterDoc);
            if (!range) return null;
            return rangeIntersectsRubyAnnotation(range)
              ? extractReadableRangeText(range, { ignoreHiddenBilingual: true })
              : range.toString();
          } catch {
            return null;
          }
        },
        null,
      );
    },
    display,
    compareCfi(one, two) {
      return new EpubCFI().compare(one, two);
    },
    spineIndexOf,
    async peekLink(href, { noteref }) {
      const hash = href.indexOf('#');
      if (hash < 0) return null;
      const index = spineIndexOf(href);
      if (index < 0) return null;
      const fragment = href.slice(hash + 1);
      const visibility = currentBilingualVisibility();
      return withSection(
        index,
        (_section, chapterDoc) =>
          noteTextAt(chapterDoc, fragment, {
            noteref,
            ...(isBilingualHidingAnything(visibility) ? { bilingualVisibility: visibility } : {}),
          }),
        null,
      );
    },
    spineHref: (index) => spineItems[index]?.href,
    measureChapter: (index) =>
      withSection(
        index,
        (section, chapterDoc) => {
          const result = ensureSpineTocIndexed(index, section, chapterDoc, false);
          if (result) {
            return result.index.primaryChars !== undefined && result.index.primaryCjk !== undefined
              ? {
                  characters: result.index.totalChars,
                  cjk: result.index.totalCjk,
                  primaryCharacters: result.index.primaryChars,
                  primaryCjk: result.index.primaryCjk,
                  ...(result.index.bilingualBreakdown !== undefined
                    ? { bilingualBreakdown: result.index.bilingualBreakdown }
                    : {}),
                }
              : { characters: result.index.totalChars, cjk: result.index.totalCjk };
          }
          return countText(chapterDoc);
        },
        null,
      ),
    resolveTocEntryForCfi(cfi, chapterHref) {
      const index = spineIndexOf(chapterHref);
      if (index < 0) return undefined;
      const indexed = indexedTocBySpine.get(index);
      if (!indexed) return undefined;
      return resolveTocEntryByCfi(indexed.entries, cfi, safeCompareCfi);
    },
    async indexFragmentToc(signal) {
      const fragmentSpines = new Set<number>();
      for (const item of flattenToc(toc)) {
        if (extractFragment(item.href) === null) continue;
        const index = spineIndexOf(item.href);
        if (index >= 0 && !indexedTocBySpine.has(index)) {
          fragmentSpines.add(index);
        }
      }
      for (const index of fragmentSpines) {
        if (signal?.aborted || destroyed) return;
        if (indexedTocBySpine.has(index)) continue;
        if (signal) {
          try {
            await whenIdle(signal);
          } catch {
            return;
          }
        }
        if (signal?.aborted || destroyed || indexedTocBySpine.has(index)) continue;
        await withSection(
          index,
          (section, chapterDoc) => {
            ensureSpineTocIndexed(index, section, chapterDoc, false);
            return null;
          },
          null,
        ).catch(() => null);
      }
    },
    onTocIndexChange(listener) {
      tocIndexListener = listener;
    },
    async displayChapterEndBefore(spineIndex, nextFragment) {
      const href = spineItems[spineIndex]?.href;
      if (href === undefined) throw new Error(`no chapter ${spineIndex}`);
      const visibility = currentBilingualVisibility();
      const skipHiddenBilingual = isBilingualHidingAnything(visibility);
      const cfi = await withSection(
        spineIndex,
        (section, chapterDoc) => {
          const boundary = findFragmentTarget(chapterDoc, nextFragment);
          if (!boundary) return null;
          const point =
            findLastReadablePointBefore(
              chapterDoc,
              boundary,
              skipHiddenBilingual ? { hiddenBilingualVisibility: visibility } : undefined,
            ) ?? (skipHiddenBilingual ? findLastReadablePointBefore(chapterDoc, boundary) : null);
          if (!point) return null;
          const range = chapterDoc.createRange();
          range.setStart(point.node, point.offset);
          range.setEnd(point.node, point.offset);
          return section.cfiFromRange(range);
        },
        null,
      );
      await display(cfi ?? href, { revealHiddenTranslation: false });
    },
    async displayChapterFraction(index, fraction) {
      const href = spineItems[index]?.href;
      if (href === undefined) throw new Error(`no chapter ${index}`);
      if (fraction <= 0) {
        await display(href, { revealHiddenTranslation: false });
        return;
      }
      const visibility = currentBilingualVisibility();
      const skipHiddenBilingual = isBilingualHidingAnything(visibility);
      const cfi = await withSection(
        index,
        (section, chapterDoc) => {
          let { fullText, nodes } = collectText(
            chapterDoc,
            skipHiddenBilingual ? { hiddenBilingualVisibility: visibility } : undefined,
          );
          if (nodes.length === 0 && skipHiddenBilingual) {
            ({ fullText, nodes } = collectText(chapterDoc));
          }
          if (nodes.length === 0) return null;
          // `fraction` is of the counted text the weights measure, not of the raw
          // text, so indentation in pretty-printed XHTML does not move the target.
          const countedLength = countedOffsets(fullText, [fullText.length])[0] ?? 0;
          const target = Math.min(
            rawOffsetOfCounted(fullText, Math.floor(fraction * countedLength)),
            fullText.length - 1,
          );
          const entry = nodes.find((candidate) => candidate.end > target) ?? nodes.at(-1);
          if (!entry) return null;
          const range = chapterDoc.createRange();
          const at = Math.min(Math.max(target - entry.start, 0), entry.node.length);
          range.setStart(entry.node, at);
          range.setEnd(entry.node, at);
          return section.cfiFromRange(range);
        },
        null,
      );
      await display(cfi ?? href, { revealHiddenTranslation: false });
    },
    next: async () => {
      await turn(1, false);
    },
    previous: async () => {
      await turn(-1, false);
    },
    setCurlElements({ curlHost: nextHost, shadow }) {
      clearCurlStage();
      curlHost = nextHost;
      curlShadow = shadow;
    },
    turnPage: (direction, options) =>
      turn(direction, options?.animate ?? true, options?.transition, options?.spread),
    canTurnInPlace,
    hasSelection() {
      return contentsList().some(hasContentsSelection);
    },
    beginScrub(options) {
      clearCodeBlockHover();
      // A scrub starts from a whole page and claims navigation ownership so any
      // in-flight seam turn or jump that finishes later cannot overwrite it.
      settleSlide();
      clearCurlStage();
      beginNavigation();
      pendingTarget = undefined;
      scrubbing = true;
      scrubMoved = false;
      settlingSpringBack = false;
      const currentStrip = strip();
      scrubBase = currentStrip ? readStripPos(currentStrip) : 0;
      const visible = readVisibleLocation();
      const basePreserved = confirmedPreserveAnchor && confirmedCfi !== undefined;
      scrubBasePreserveAnchor = basePreserved;
      scrubBaseCfi = basePreserved ? confirmedCfi : (visible?.start.cfi ?? confirmedCfi);
      scrubBaseAnchorHref = basePreserved
        ? confirmedAnchorHref
        : (visible?.start.href ?? confirmedAnchorHref);
      scrubBaseLocation = visible ?? confirmedLocation;
      scrubTransition = options?.transition;
      scrubSpread = options?.spread ?? false;
      if (
        options?.transition === 'curl' &&
        currentMode !== 'scroll' &&
        !prefersReducedMotion() &&
        (curlHost || curlShadow)
      ) {
        scrubCurl = {
          spread: options.spread ?? false,
          direction: null,
          progress: 0,
          captured: false,
          seam: false,
        };
      }
    },
    scrubTo(displacement) {
      const current = strip();
      if (!current) return;
      // A scrub takes over from a slide rather than fighting it for the offset.
      cancelSlide();
      if (scrubCurl) {
        if (displacement === 0) {
          scrubMoved = false;
          writeStripPos(current, scrubBase);
          setStripHidden(false);
          resetPaperCurl(curlHost, curlShadow);
          if (curlHost) {
            curlHost.style.visibility = 'hidden';
            curlHost.replaceChildren();
          }
          scrubCurl.direction = null;
          scrubCurl.progress = 0;
          scrubCurl.captured = false;
          scrubCurl.seam = false;
          return;
        }
        scrubMoved = true;
        const dir: TurnDirection = displacement < 0 ? -1 : 1;
        if (!scrubCurl.captured) {
          writeStripPos(current, scrubBase);
          scrubCurl.captured = captureOutgoingSpread();
        }
        if (scrubCurl.direction !== dir) {
          writeStripPos(current, scrubBase);
          const seamTurn = !canTurnInPlace(dir);
          scrubCurl.seam = seamTurn;
          setStripHidden(seamTurn);
          if (!seamTurn) {
            writeStripPos(current, stepStripPos(current, scrubBase, dir));
          }
          scrubCurl.direction = dir;
        }
        const paneWidth = curlHost?.getBoundingClientRect().width ?? 0;
        const span = paneWidth > 0 ? paneWidth : current.stride;
        const progress = Math.min(
          Math.max(Math.abs(displacement) / Math.max(span, 1), 0.005),
          0.995,
        );
        scrubCurl.progress = progress;
        applyPaperCurl(
          scrubCurl.captured ? curlHost : null,
          curlShadow,
          progress,
          visualDirection(dir),
          {
            spread: scrubCurl.spread,
          },
        );
        return;
      }

      // A staged slide follows the fingers across the whole page area.
      if (scrubTransition === undefined || scrubTransition === 'slide') {
        if (displacement === 0) {
          scrubMoved = false;
          if (slideStage !== null) {
            endSlideStage();
            writeStripPos(current, scrubBase);
          }
          return;
        }
        scrubMoved = true;
        const dir: TurnDirection = displacement < 0 ? -1 : 1;
        const seamTurn = !canTurnInPlace(dir);
        if (slideStage === null) {
          writeStripPos(current, scrubBase);
          if (beginSlideStage(dir, { seam: seamTurn }) === null) {
            writeStripPos(current, scrubBase + displacement);
            return;
          }
        } else if (slideStage.direction !== dir) {
          // The same outgoing page is on both sides of a reversal, so the mirror
          // already holds it; restage instead of cloning the chapter again.
          writeStripPos(current, scrubBase);
          if (!restageSlideStage(dir, scrubBase, { seam: seamTurn })) {
            endSlideStage();
            writeStripPos(current, scrubBase + displacement);
            return;
          }
        }
        // The stage offset is the page's travel, which runs opposite the fingers
        // in LTR and with them in RTL (where forward enters from the left).
        applySlideStage(isRtl() ? displacement : -displacement);
        return;
      }

      scrubMoved = displacement !== 0;
      writeStripPos(current, scrubBase + displacement);
    },
    endScrub,
    async setReadingMode(mode) {
      if (mode === currentMode) return;
      clearCodeBlockHover();
      // A relayout replaces the strip's chapter, so a slide in flight must land
      // before epub.js re-displays, not keep writing into the new one.
      settleSlide();
      clearCurlStage();
      currentMode = mode;
      const epoch = beginNavigation();
      const target = pendingTarget ?? currentCfi;
      const wanted = target === undefined ? undefined : book.spine.get(target)?.href;
      pendingTarget = target;
      lockReadingAnchor(target);
      // Clear `location` while changing flow, spread, and stage size so
      // `rendition.flow` and `onResized` do not enqueue stale displays first.
      Reflect.set(rendition, 'location', undefined);
      rendition.flow(MODE_FLOW[mode]);
      rendition.spread(spreadFor(mode, currentColumns), 0);
      if (element.clientWidth > 0 && element.clientHeight > 0) {
        resizeTo(element.clientWidth, element.clientHeight, target);
      }
      rendition.clear();
      Reflect.set(
        rendition,
        'location',
        target !== undefined && wanted !== undefined
          ? { start: { href: wanted, cfi: target } }
          : undefined,
      );
      try {
        await (rendition.display(target) as unknown as Promise<void>).catch(() => {
          preserveAnchor = false;
          return rendition.display() as unknown as Promise<void>;
        });
        if (epoch === navigation && !destroyed) {
          syncScrollContainer();
          syncCurrentCfiFromScroll(false);
          await settled();
          if (epoch === navigation && !destroyed) syncScrollContainer();
        }
      } finally {
        if (epoch === navigation) pendingTarget = undefined;
      }
    },

    setColumns(columns) {
      if (columns === currentColumns) return;
      // The column count changes the stride, so a slide in flight is already
      // measured in the wrong units.
      clearPendingTurns();
      settleSlide();
      clearCurlStage();
      const before = spreadFor(currentMode, currentColumns);
      currentColumns = columns;
      const after = spreadFor(currentMode, columns);
      if (before === after) return;
      clearCodeBlockHover();
      const target = pendingTarget ?? currentCfi;
      lockReadingAnchor(target);
      // epub.js re-lays out on resize and returns to the current location then.
      rendition.spread(after, 0);
      if (element.clientWidth > 0 && element.clientHeight > 0) {
        resizeTo(element.clientWidth, element.clientHeight, target);
      }
      if (target) {
        const epoch = beginNavigation();
        pendingTarget = target;
        return (rendition.display(target) as unknown as Promise<void>)
          .then(async () => {
            if (epoch === navigation && !destroyed) await settled();
          })
          .catch(() => undefined)
          .finally(() => {
            if (epoch === navigation) pendingTarget = undefined;
          });
      }
      return undefined;
    },

    setPreferences(preferences) {
      clearCodeBlockHover();
      const typographyChanged =
        preferences.fontFamily !== currentPreferences.fontFamily ||
        preferences.fontSize !== currentPreferences.fontSize ||
        preferences.lineSpacing !== currentPreferences.lineSpacing ||
        preferences.justify !== currentPreferences.justify;
      const translationChanged =
        hasMarkedBilingual &&
        preferences.epubBilingualView !== currentPreferences.epubBilingualView;
      const nextVisibility = bilingualVisibilityFor(preferences.epubBilingualView);
      const rawTarget = pendingTarget ?? currentCfi;
      const safeTarget =
        translationChanged &&
        hasHiddenBilingualContent(nextVisibility, activeBilingualInfo.secondary)
          ? resolveSafeRelayoutTarget(rawTarget, nextVisibility)
          : rawTarget;
      if (translationChanged) {
        clearTemporaryReveals(true);
      }
      if (translationChanged && safeTarget !== undefined && safeTarget !== rawTarget) {
        currentCfi = safeTarget;
        currentAnchorHref = anchorHrefOf(safeTarget) ?? currentAnchorHref;
        confirmedCfi = safeTarget;
        confirmedAnchorHref = currentAnchorHref;
      }
      currentPreferences = { ...preferences };
      // `section.render()` re-serializes cached `section.document` on resize or mode
      // switches without re-running `book.spine.hooks.content`, and `IframeView.onLoad`
      // measures the frame before `rendition.hooks.content` runs. Keep every loaded
      // section document in sync so re-renders measure and paint at the current size.
      for (const item of spineItems) {
        if (item.document) {
          applyUserPreferencesToDocument(item.document, currentPreferences, isFixedLayout);
          if (
            hasMarkedBilingual &&
            item.document.body?.querySelector(`[${BILINGUAL_ATTR}="secondary"]`) !== null
          ) {
            applyActiveBilingualStyles(item.document);
          }
        }
      }
      let wideTableChanged = false;
      for (const contents of contentsList()) {
        applyLiveChapterTypography(contents.document, currentPreferences, isFixedLayout);
        if (
          syncWideTables(contents.document, {
            paginated: currentMode !== 'scroll' && !isFixedLayout,
            columnWidth: viewManager()?.layout?.columnWidth,
          })
        ) {
          wideTableChanged = true;
        }
        if (
          hasMarkedBilingual &&
          contents.document.body?.querySelector(`[${BILINGUAL_ATTR}="secondary"]`) !== null
        ) {
          applyActiveBilingualStyles(contents.document);
        }
        if (translationChanged) {
          // Re-audit author colors on both hide and show so dark-box overrides
          // revert cleanly when hiding translations and re-apply when showing (#283).
          contents.document.documentElement?.removeAttribute('data-synapse-color-theme');
        }
        // Free when the theme has not changed: the chapter remembers which theme
        // its colors were settled for, and the book's own colors stay untouched.
        if (!isFixedLayout) {
          applyReadableAuthorColors(contents.document, currentPreferences.theme);
        }
      }
      if ((typographyChanged || translationChanged || wideTableChanged) && !isFixedLayout) {
        const target = safeTarget;
        lockReadingAnchor(target);
        // `manager.resize` early-returns when the host dimensions did not change
        // (such as a font-size change inside a fixed page width), so expand live
        // views explicitly to reflow iframe bounds and re-place highlight marks.
        const views = (
          rendition as unknown as {
            views?: () => { forEach?: (fn: (view: { _needsReframe?: boolean }) => void) => void };
          }
        ).views?.();
        views?.forEach?.((view) => {
          view._needsReframe = true;
        });
        for (const contents of contentsList()) {
          (contents as unknown as { expand?: () => void }).expand?.();
        }
        if (element.clientWidth > 0 && element.clientHeight > 0) {
          clearPendingTurns();
          resizeTo(element.clientWidth, element.clientHeight, target);
          if (target && (currentMode !== 'scroll' || translationChanged)) {
            const epoch = beginNavigation();
            pendingTarget = target;
            return (rendition.display(target) as unknown as Promise<void>)
              .then(async () => {
                if (epoch === navigation && !destroyed) await settled();
              })
              .catch(() => undefined)
              .finally(() => {
                if (epoch === navigation) pendingTarget = undefined;
              });
          }
        }
      }
      return undefined;
    },

    highlight(annotationId, cfiRange, color, style = 'highlight', options = {}) {
      // marks-pane forwards clicks in the frame to the mark under them.
      const onClick = () => {
        // Search marks are painted by the reader, not annotations it can open.
        if (annotationId.startsWith('__')) return;
        // A drag that ends over a mark clicks it too; that press made a selection instead.
        if (contentsList().some(hasContentsSelection)) return;
        const marks = element.querySelectorAll(
          `[data-annotation-id="${CSS.escape(annotationId)}"]`,
        );
        markClickListener(annotationId, markViewportRect(Array.from(marks), annotationId));
      };
      // The note dot comes from `decorateWithNoteMarker` alone, so the mark's data
      // says only which annotation it is.
      const data = { annotationId };
      // `add` is what `highlight` and `underline` call, and the one typed to
      // return the annotation, which the note dot needs.
      const annotation =
        style === 'underline'
          ? rendition.annotations.add('underline', cfiRange, data, onClick, 'epub-underline', {
              stroke: color,
              'stroke-opacity': '1',
              'stroke-width': '2',
            })
          : rendition.annotations.add('highlight', cfiRange, data, onClick, 'epub-highlight', {
              fill: color,
              'fill-opacity': '0.4',
              'mix-blend-mode': 'multiply',
            });
      decorateWithWideTableClip(annotation as unknown as RenditionAnnotation);
      if (options.hasNote) {
        decorateWithNoteMarker(annotation as unknown as RenditionAnnotation, color);
      }
    },
    removeHighlight: (cfiRange, style = 'highlight') =>
      rendition.annotations.remove(cfiRange, style),

    setPulse(annotationId, pulsing) {
      const marks = element.querySelectorAll(`[data-annotation-id="${CSS.escape(annotationId)}"]`);
      for (const mark of marks) mark.classList.toggle('anchor-pulse', pulsing);
      return marks.length > 0;
    },

    clearSelection() {
      for (const contents of contentsList()) contents.window.getSelection()?.removeAllRanges();
    },
    selectionRect() {
      for (const contents of contentsList()) {
        const selection = contents.window.getSelection();
        if (!hasTextSelection(selection) || selection.rangeCount === 0) continue;
        const frame = contents.window.frameElement?.getBoundingClientRect();
        return rangeViewportRect(selection.getRangeAt(0), {
          left: frame?.left ?? 0,
          top: frame?.top ?? 0,
        });
      }
      return null;
    },
    onMarkClick(listener) {
      markClickListener = listener;
    },
    onPointer(listener) {
      pointerListener = listener;
    },
    resize: (width, height) => {
      clearCodeBlockHover();
      // A resize clears epub.js' views. Restore the jump in flight, or the current
      // location, rather than the stale location epub.js last reported (#41).
      clearPendingTurns();
      settleSlide();
      clearCurlStage();
      const target = pendingTarget ?? currentCfi;
      lockReadingAnchor(target);
      resizeTo(width, height, target);
      syncScrollContainer();
    },
    onSelection(listener) {
      selectionListener = listener;
    },
    onInternalLink(listener) {
      internalLinkListener = listener;
    },
    onExternalLink(listener) {
      externalLinkListener = listener;
    },
    onLocation(listener) {
      locationListener = listener;
    },
    onKeyDown(listener) {
      keyDownListener = listener;
    },
    onContextMenu(listener) {
      contextMenuListener = listener;
    },
    onGesture(listener) {
      gestureListener = listener;
    },
    onFramePointerUp(listener) {
      framePointerUpListener = listener;
    },
    onWheel(listener) {
      wheelListener = listener;
    },
    onCodeBlockHover(listener) {
      codeBlockHoverListener = listener;
    },
    onHiddenTranslationRevealed(listener) {
      hiddenTranslationRevealedListener = listener;
    },
    scrollNavSlots: { prev: scrollPrevSlot, next: scrollNextSlot },
    scrollAxis: currentScrollAxis,
    setCursor(cursor) {
      if (cursor === frameCursor) return;
      frameCursor = cursor;
      for (const contents of contentsList()) {
        contents.document.documentElement.style.cursor = cursor;
      }
    },
    destroy() {
      clearCodeBlockHover();
      destroyed = true;
      framePointerDown = false;
      blockedFrameGesture = false;
      if (blockedFrameGestureTimer !== null) {
        window.clearTimeout(blockedFrameGestureTimer);
        blockedFrameGestureTimer = null;
      }
      clearPendingTurns();
      indexedTocBySpine.clear();
      tocIndexListener = () => undefined;
      framePointerUpListener = () => undefined;
      codeBlockHoverListener = () => undefined;
      bilingualParagraphHoverListener = () => undefined;
      hiddenTranslationRevealedListener = () => undefined;
      bilingualChangeListener = () => undefined;
      hasActiveRevealNotice = false;
      pendingRevealTarget = undefined;
      for (const observer of codeTabObservers) observer.disconnect();
      codeTabObservers.clear();
      scrollContainerResizeObserver?.disconnect();
      scrollContainerResizeObserver = null;
      observedScrollContainer = null;
      scrollPrevSlot.remove();
      scrollNextSlot.remove();
      ownerDoc.removeEventListener('pointermove', onOwnerPointerMove);
      ownerDoc.removeEventListener('pointerdown', onOwnerPointerDown);
      ownerDoc.removeEventListener('pointerup', onOwnerPointerUp);
      ownerDoc.removeEventListener('pointercancel', onOwnerPointerUp);
      ownerDoc.removeEventListener('focusin', onOwnerFocusIn);
      cancelSlide();
      clearCurlStage();
      scrollManager?.off?.('scrolled', onManagerScrolled);
      scrollManager = undefined;
      // The seam hold shadows one method on the manager; leave it as we found it.
      if (seamViews && clearViews) seamViews.clear = clearViews;
      // A view epub.js has already thrown away took its document with it; the rest
      // still carry the listener the chapter hook added.
      for (const contents of contentsList()) {
        contents.document.removeEventListener('contextmenu', onChapterContextMenu);
      }
      book.destroy();
    },
  };
}
