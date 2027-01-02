import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useMemo } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildSearchSnippet,
  findSearchMatches,
  type SearchOptions,
  SEARCH_HIGHLIGHT_ID,
  searchMatchId,
} from '@/features/reader/DocumentSearch';
import { suppressDefaultContextMenu } from '@/features/commands/contextMenu';
import { commandState, runCommand } from '@/features/commands/registry';
import type { PageGestureSample, WheelSample } from '@/features/reader/paging/pageTurn';
import { PULSE_MS } from '@/features/reader/pulse';
import { createMemoryBackend } from '@/lib/backend/memoryBackend';
import {
  createStudySyncStore,
  selectBookmarks,
  selectDocumentAnnotations,
  selectHighlights,
} from '@/stores/useStudySyncStore';

import { EpubOpenError } from './epubArchive';
import {
  type EpubBilingualPeekTarget,
  type EpubCodeBlockHover,
  type EpubFramePointerUp,
  type EpubInternalLink,
  type EpubLocation,
  type EpubLogicalChapter,
  type EpubReadingMode,
  type EpubSearchMatch,
  type EpubSelection,
  type EpubTocItem,
  openEpubDocument,
} from './epubEngine';
import { EpubViewer } from './EpubViewer';

// jsdom has no layout for epub.js to render into: this replaces only the engine seam,
// and `pnpm e2e` drives the real one. Everything above that seam here is real.
const engine = vi.hoisted(() => ({
  toc: [] as EpubTocItem[],
  isFixedLayout: false,
  isBilingual: false,
  chapters: [
    {
      href: 'OEBPS/chapter1.xhtml',
      label: 'One',
      text: 'The quick brown fox jumps over the lazy dog.',
      cfi: 'epubcfi(/6/2!/4/6,/1:4,/1:19)',
    },
    {
      href: 'OEBPS/chapter2.xhtml',
      label: 'Two',
      text: 'Second chapter contains final target sentence and Fox.',
      cfi: 'epubcfi(/6/4!/4/4,/1:0,/1:10)',
    },
  ],
  displayed: [] as (string | undefined)[],
  displayCalls: [] as { target: string | undefined; revealHiddenTranslation?: boolean }[],
  highlighted: new Map<string, string>(),
  highlightStyles: new Map<string, string>(),
  noted: new Set<string>(),
  removed: [] as string[],
  pulsing: new Set<string>(),
  selectionCleared: 0,
  destroyed: 0,
  failCfi: null as string | null,
  /** Holds every jump until released, as a slow machine holds epub.js' `relocated`. */
  gate: null as Promise<void> | null,
  emitSelection: (() => undefined) as (selection: unknown) => void,
  emitLocation: (() => undefined) as (location: unknown) => void,
  emitInternalLink: (() => undefined) as (href: string, link?: EpubInternalLink) => void,
  emitExternalLink: (() => undefined) as (
    url: string,
    link?: {
      rect: { top: number; left: number; bottom: number; right: number } | null;
      restoreFocus?: () => boolean;
    },
  ) => void,
  /** The engine's link peek; null leaves it out, so every link jumps. */
  peek: null as ((href: string, link: { noteref: boolean }) => Promise<string | null>) | null,
  emitKeyDown: (() => undefined) as (event: KeyboardEvent) => void,
  emitContextMenu: (() => undefined) as (event: MouseEvent) => void,
  emitGesture: (() => undefined) as (sample: PageGestureSample) => void,
  emitFramePointerUp: (() => undefined) as (sample: EpubFramePointerUp) => void,
  emitWheel: (() => false) as (wheel: WheelSample) => boolean,
  emitMarkClick: (() => undefined) as (annotationId: string, rect: null) => void,
  emitPointer: (() => false) as (down: boolean) => boolean | void,
  emitCodeBlockHover: (() => undefined) as (block: EpubCodeBlockHover | null) => void,
  emitBilingualParagraphHover: (() => undefined) as (
    target: EpubBilingualPeekTarget | null,
  ) => void,
  emitHiddenTranslationRevealed: (() => undefined) as (
    revealed: boolean,
    kind?: 'translation' | 'original',
  ) => void,
  cursor: '',
  displayedFractions: [] as [number, number][],
  /** The engine's text measurement; null leaves it out, as the old seam did. */
  measure: null as ((index: number) => Promise<{ characters: number; cjk: number } | null>) | null,
  next: vi.fn(async () => undefined),
  previous: vi.fn(async () => undefined),
  turnResult: true,
  hasSelection: false,
  /** A page turn, recorded as the `next`/`previous` the rest of the suite watches. */
  turnPage: vi.fn(async (direction: 1 | -1) => {
    if (!engine.turnResult) return false;
    if (direction > 0) await engine.next();
    else await engine.previous();
    return true;
  }),
  /** Whether the chapter has another page that way; the fixture chapter does. */
  inPlace: true,
  scrubs: [] as number[],
  scrubEnds: [] as (1 | -1 | null)[],
  setReadingMode: vi.fn<(mode: EpubReadingMode) => Promise<void>>(async () => undefined),
  setPreferences: vi.fn(),
  setColumns: vi.fn<(columns: 1 | 2) => void>(),
  setBilingualSwapped: vi.fn<(swapped: boolean) => void>(),
  setBilingualActiveLanguages: vi.fn<(languages: readonly string[] | null) => void>(),
  bilingualLanguages: { primary: 'en' as string | null, secondary: ['zh'] as readonly string[] },
  peekBilingualParagraph: vi.fn<(afterGroupId?: string | null) => EpubBilingualPeekTarget | null>(
    () => null,
  ),
  emitBilingualChange: (() => undefined) as (
    isBilingual: boolean,
    languages?: { primary: string | null; secondary: readonly string[] },
  ) => void,
  hiddenMatchCounts: new Map<number, number>(),
  lastSearchOptions: null as { includeHiddenBilingual?: boolean } | null,
  metadataTitle: null as string | null,
  direction: 'ltr' as 'ltr' | 'rtl',
  /** Optional text resolved at a CFI for changed-file anchor verification tests (#181). */
  cfiTexts: new Map<string, string | null>(),
  resolveCfiTextGate: null as (() => Promise<void>) | null,
  resolveCfiTextCalls: 0,
  searchChapterCalls: 0,
  logicalChapters: null as readonly EpubLogicalChapter[] | null,
  resolveTocEntryForCfi: null as
    ((cfi: string, chapterHref: string) => EpubTocItem | null | undefined) | null,
  displayedEndBefore: [] as [number, string][],
  scrollNavSlots: undefined as { prev: HTMLElement; next: HTMLElement } | undefined,
}));

vi.mock('./epubEngine', () => ({
  openEpubDocument: vi.fn(async () => ({
    get toc() {
      return engine.toc;
    },
    get logicalChapters() {
      return engine.logicalChapters ?? undefined;
    },
    get isFixedLayout() {
      return engine.isFixedLayout;
    },
    get isBilingual() {
      return engine.isBilingual;
    },
    get bilingualLanguages() {
      return engine.bilingualLanguages;
    },
    setBilingualSwapped: engine.setBilingualSwapped,
    setBilingualActiveLanguages: engine.setBilingualActiveLanguages,
    onBilingualChange(
      listener: (
        isBilingual: boolean,
        languages?: { primary: string | null; secondary: readonly string[] },
      ) => void,
    ) {
      engine.emitBilingualChange = listener;
    },
    onBilingualParagraphHover(listener: (target: EpubBilingualPeekTarget | null) => void) {
      engine.emitBilingualParagraphHover = listener;
    },
    peekBilingualParagraph: engine.peekBilingualParagraph,
    get metadataTitle() {
      return engine.metadataTitle;
    },
    get direction() {
      return engine.direction;
    },
    get chapterCount() {
      return engine.chapters.length;
    },
    async searchChapter(
      chapterIndex: number,
      query: string,
      options?: SearchOptions & {
        includeHiddenBilingual?: boolean;
        onHiddenMatchCount?: (count: number) => void;
      },
    ): Promise<readonly EpubSearchMatch[]> {
      engine.searchChapterCalls += 1;
      engine.lastSearchOptions = options ?? null;
      const hiddenCount = engine.hiddenMatchCounts.get(chapterIndex) ?? 0;
      if (hiddenCount > 0 && !options?.includeHiddenBilingual) {
        options?.onHiddenMatchCount?.(hiddenCount);
      }
      const chapter = engine.chapters[chapterIndex];
      if (!chapter) return [];
      const matches = findSearchMatches(chapter.text, query, options);
      return matches.map((match, index) => ({
        id: `epub-${chapterIndex}-${index}`,
        // Distinct ranges: epub.js keys marks by CFI, not by annotation id.
        cfiRange: index === 0 ? chapter.cfi : `${chapter.cfi}@${index}`,
        chapterHref: chapter.href,
        chapterIndex,
        locationLabel: chapter.label,
        ...buildSearchSnippet(chapter.text, match.start, match.end),
      }));
    },
    async resolveCfiText(cfiRange: string): Promise<string | null> {
      engine.resolveCfiTextCalls += 1;
      if (engine.resolveCfiTextGate) {
        await engine.resolveCfiTextGate();
      }
      if (engine.cfiTexts.has(cfiRange)) {
        return engine.cfiTexts.get(cfiRange) ?? null;
      }
      return null;
    },
    async display(target?: string, options?: { revealHiddenTranslation?: boolean }) {
      if (target && target === engine.failCfi) throw new Error('no such location');
      engine.displayed.push(target);
      engine.displayCalls.push({
        target,
        ...(options?.revealHiddenTranslation === undefined
          ? {}
          : { revealHiddenTranslation: options.revealHiddenTranslation }),
      });
      await engine.gate;
    },
    // Stands in for `EpubCFI.compare`: the fixture's CFIs sort in book order.
    compareCfi: (one: string, two: string) => (one === two ? 0 : one < two ? -1 : 1),
    spineIndexOf: (href: string) =>
      engine.chapters.findIndex((chapter) => chapter.href === href.split('#')[0]),
    spineHref: (index: number) => engine.chapters[index]?.href,
    get measureChapter() {
      return engine.measure ?? undefined;
    },
    async displayChapterFraction(index: number, fraction: number) {
      engine.displayedFractions.push([index, fraction]);
      engine.displayed.push(engine.chapters[index]?.href);
      await engine.gate;
    },
    async displayChapterEndBefore(spineIndex: number, nextFragment: string) {
      engine.displayedEndBefore.push([spineIndex, nextFragment]);
      await engine.gate;
    },
    resolveTocEntryForCfi(cfi: string, chapterHref: string) {
      return engine.resolveTocEntryForCfi?.(cfi, chapterHref);
    },
    next: engine.next,
    previous: engine.previous,
    turnPage: engine.turnPage,
    canTurnInPlace: () => engine.inPlace,
    hasSelection: () => engine.hasSelection,
    beginScrub: () => {
      engine.scrubs.length = 0;
    },
    scrubTo: (displacement: number) => {
      engine.scrubs.push(displacement);
    },
    endScrub: async (committed: 1 | -1 | null) => {
      engine.scrubEnds.push(committed);
      if (committed === null) return;
      if (committed > 0) await engine.next();
      else await engine.previous();
    },
    setReadingMode: engine.setReadingMode,
    setPreferences: engine.setPreferences,
    setColumns: engine.setColumns,
    highlight(
      annotationId: string,
      cfiRange: string,
      _color: string,
      style = 'highlight',
      options: { hasNote?: boolean } = {},
    ) {
      engine.highlighted.set(annotationId, cfiRange);
      engine.highlightStyles.set(annotationId, style);
      if (options.hasNote) engine.noted.add(annotationId);
      else engine.noted.delete(annotationId);
    },
    removeHighlight: (cfiRange: string) => {
      engine.removed.push(cfiRange);
      // epub.js keys marks by CFI, so removing one removes every id at that range.
      for (const [id, range] of engine.highlighted) {
        if (range === cfiRange) engine.highlighted.delete(id);
      }
    },
    setPulse(annotationId: string, pulsing: boolean) {
      if (pulsing) engine.pulsing.add(annotationId);
      else engine.pulsing.delete(annotationId);
      return engine.highlighted.has(annotationId);
    },
    clearSelection() {
      engine.selectionCleared += 1;
      engine.hasSelection = false;
    },
    resize: () => undefined,
    selectionRect: () => null,
    onMarkClick(listener: (annotationId: string, rect: null) => void) {
      engine.emitMarkClick = listener;
    },
    onPointer(listener: (down: boolean) => boolean | void) {
      engine.emitPointer = listener;
    },
    onSelection(listener: (selection: EpubSelection | null) => void) {
      engine.emitSelection = listener as (selection: unknown) => void;
    },
    onLocation(listener: (location: EpubLocation) => void) {
      engine.emitLocation = listener as (location: unknown) => void;
    },
    onInternalLink(listener: (href: string, link: EpubInternalLink) => void) {
      engine.emitInternalLink = (href, link = { noteref: false, rect: null }) =>
        listener(href, link);
    },
    onExternalLink(
      listener: (
        url: string,
        link: {
          rect: { top: number; left: number; bottom: number; right: number } | null;
          restoreFocus?: () => boolean;
        },
      ) => void,
    ) {
      engine.emitExternalLink = (url, link = { rect: null }) => listener(url, link);
    },
    get peekLink() {
      return engine.peek ?? undefined;
    },
    onKeyDown(listener: (event: KeyboardEvent) => void) {
      engine.emitKeyDown = listener;
    },
    onContextMenu(listener: (event: MouseEvent) => void) {
      engine.emitContextMenu = listener;
    },
    onGesture(listener: (sample: PageGestureSample) => void) {
      engine.emitGesture = listener;
    },
    onFramePointerUp(listener: (sample: EpubFramePointerUp) => void) {
      engine.emitFramePointerUp = listener;
    },
    onWheel(listener: (wheel: WheelSample) => boolean) {
      engine.emitWheel = listener;
    },
    onCodeBlockHover(listener: (block: EpubCodeBlockHover | null) => void) {
      engine.emitCodeBlockHover = listener;
    },
    onHiddenTranslationRevealed(listener: (revealed: boolean) => void) {
      engine.emitHiddenTranslationRevealed = listener;
    },
    get scrollNavSlots() {
      return engine.scrollNavSlots;
    },
    setCursor(cursor: string) {
      engine.cursor = cursor;
    },
    destroy() {
      engine.destroyed += 1;
    },
  })),
}));

const CFI = 'epubcfi(/6/2!/4/6,/1:4,/1:19)';
const FAR_CFI = 'epubcfi(/6/4!/4/4,/1:0,/1:10)';

type Store = ReturnType<typeof createStudySyncStore>;

function Harness({
  store,
  documentId,
  isActive = true,
  chromeHidden = false,
  onDocumentTitle,
  onCloseTab,
  onRelinkFile,
}: {
  store: Store;
  documentId: string;
  isActive?: boolean;
  chromeHidden?: boolean;
  onDocumentTitle?: (title: string, sourceFileHash: string) => void;
  onCloseTab?: () => void;
  onRelinkFile?: () => void;
}) {
  const state = store();
  const document = state.documents.find((candidate) => candidate.id === documentId);
  const highlights = useMemo(
    () => selectHighlights(state.annotations, documentId),
    [state.annotations, documentId],
  );
  const bookmarks = useMemo(
    () => selectBookmarks(state.bookmarks, documentId),
    [state.bookmarks, documentId],
  );
  const annotations = useMemo(
    () => selectDocumentAnnotations(state.annotations, documentId),
    [state.annotations, documentId],
  );
  if (document?.format !== 'epub') throw new Error('expected an epub document');
  return (
    <EpubViewer
      document={{ ...document, format: 'epub' }}
      isActive={isActive}
      chromeHidden={chromeHidden}
      content={state.content}
      highlights={highlights}
      jumpRequest={state.jumpRequest?.documentId === documentId ? state.jumpRequest : null}
      onSelectionChange={state.setSelection}
      onJumpHandled={state.completeJump}
      onCursorChange={(anchor, progress) => state.reportCursor(documentId, anchor, progress)}
      preferences={state.readingPreferences}
      onPreferencesChange={(patch) => void state.updateReadingPreferences(patch)}
      onBilingualSwappedChange={(swapped) =>
        void state.setDocumentBilingualSwapped(documentId, swapped)
      }
      bookmarks={bookmarks}
      onAddBookmark={(anchor, label, sourceFileHash) =>
        void state.addBookmark(documentId, anchor, label, sourceFileHash)
      }
      onRemoveBookmark={(id) => void state.removeBookmark(id)}
      onRestoreBookmark={(id) => state.restoreBookmark(id)}
      annotations={annotations}
      onCreateAnnotation={(options) => void state.createAnnotationFromSelection(options)}
      onUpdateAnnotation={(id, patch) => void state.updateAnnotation(id, patch)}
      onDeleteAnnotation={(id) => void state.removeAnnotation(id)}
      canUndoAnnotationDelete={state.deletedAnnotationHistory.length > 0}
      onUndoAnnotationDelete={() => void state.undoRemoveAnnotation()}
      onAnchorVerificationChange={state.reportAnchorVerification}
      onReanchorAnnotation={(annotationId, anchor, locationLabel, expectedFileHash, excerptText) =>
        state.reanchorAnnotation(annotationId, anchor, locationLabel, expectedFileHash, excerptText)
      }
      {...(onDocumentTitle ? { onDocumentTitle } : {})}
      {...(onCloseTab ? { onCloseTab } : {})}
      {...(onRelinkFile ? { onRelinkFile } : {})}
    />
  );
}

const setup = async () => {
  const backend = createMemoryBackend({ library: { '/books/book.epub': new Uint8Array([1]) } });
  const store = createStudySyncStore(backend);
  await store.getState().initialize();
  await store.getState().openDocument();
  return { backend, store, documentId: store.getState().activeDocumentId as string };
};

const reopen = async (backend: ReturnType<typeof createMemoryBackend>) => {
  const store = createStudySyncStore(backend);
  await store.getState().initialize();
  await store.getState().openDocument();
  return store;
};

/**
 * The book is open and wired up. The button enables on the commit that sets the
 * handle, but that commit's effects (the engine's preferences, the page-turn
 * callbacks) run in a later task, which under load is after the test's next
 * synchronous assertion. Every such commit hands the engine its preferences.
 */
const opened = () =>
  waitFor(() => {
    expect(screen.getByRole('button', { name: 'Next Page' })).toBeEnabled();
    expect(engine.setPreferences).toHaveBeenCalled();
  });

const select = (cfiRange = CFI, text = 'quick brown fox') =>
  act(() => engine.emitSelection({ cfiRange, chapterHref: 'OEBPS/chapter1.xhtml', text }));

/**
 * At 1440 px, with the fallback character width (0.5em of 16.8 px = 8.4 px) and
 * normal margins (16 px): two columns of 75ch = 630 px, each page 630 + 64 px.
 */
let pageAreaWidth = 1440;
const TWO_PAGE_WIDTH = '1388px';
const ONE_PAGE_WIDTH = '694px';

describe('EpubViewer', () => {
  beforeEach(() => {
    engine.toc = [
      {
        id: 'toc-1',
        label: 'One',
        href: 'OEBPS/chapter1.xhtml',
        children: [
          { id: 'toc-1-1', label: 'Section 1.1', href: 'OEBPS/chapter1.xhtml#s1', children: [] },
        ],
      },
      { id: 'toc-2', label: 'Two', href: 'OEBPS/chapter2.xhtml', children: [] },
    ];
    engine.displayed = [];
    engine.displayCalls = [];
    engine.isBilingual = false;
    engine.bilingualLanguages = { primary: 'en', secondary: ['zh'] };
    engine.emitHiddenTranslationRevealed = () => undefined;
    engine.emitBilingualChange = () => undefined;
    engine.emitBilingualParagraphHover = () => undefined;
    engine.peekBilingualParagraph.mockReset();
    engine.peekBilingualParagraph.mockReturnValue(null);
    engine.setBilingualActiveLanguages.mockClear();
    engine.hiddenMatchCounts = new Map();
    engine.lastSearchOptions = null;
    engine.direction = 'ltr';
    engine.highlighted = new Map();
    engine.highlightStyles = new Map();
    engine.noted = new Set();
    engine.removed = [];
    engine.pulsing = new Set();
    engine.selectionCleared = 0;
    engine.destroyed = 0;
    engine.failCfi = null;
    engine.gate = null;
    engine.displayedFractions = [];
    engine.cursor = '';
    engine.measure = null;
    engine.peek = null;
    engine.cfiTexts = new Map();
    engine.resolveCfiTextGate = null;
    engine.resolveCfiTextCalls = 0;
    engine.searchChapterCalls = 0;
    engine.logicalChapters = null;
    engine.resolveTocEntryForCfi = null;
    engine.displayedEndBefore = [];
    engine.inPlace = true;
    engine.turnResult = true;
    engine.hasSelection = false;
    engine.emitFramePointerUp = () => undefined;
    engine.scrubs = [];
    engine.scrubEnds = [];
    engine.metadataTitle = null;
    window.localStorage.clear();
    engine.next.mockClear();
    engine.previous.mockClear();
    engine.turnPage.mockClear();
    engine.setReadingMode.mockClear();
    engine.setPreferences.mockClear();
    engine.setColumns.mockClear();
    engine.setBilingualSwapped.mockClear();
    // jsdom has no layout: give the page area a width, so the measure has room to work.
    pageAreaWidth = 1440;
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.dataset.testid === 'epub-page-area' ? pageAreaWidth : 0;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('gives the page the keyboard on open and on tab activation, unless a field has focus', async () => {
    const { store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} isActive={false} />);
    const host = await screen.findByTestId('epub-host');
    expect(host).not.toHaveFocus();

    view.rerender(<Harness store={store} documentId={documentId} isActive />);
    await waitFor(() => expect(screen.getByTestId('epub-host')).toHaveFocus());

    // Switching tabs while typing must not take the keyboard away from the field.
    const field = screen.getByTestId('search-input') as HTMLInputElement;
    field.focus();
    view.rerender(<Harness store={store} documentId={documentId} isActive={false} />);
    view.rerender(<Harness store={store} documentId={documentId} isActive />);
    expect(field).toHaveFocus();
  });

  it('goes to a percentage of the book from the Go To box (go.page)', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    const host = await screen.findByTestId('epub-host');
    await waitFor(() => expect(host).toHaveFocus());
    const input = screen.getByTestId('go-to-input');
    await waitFor(() => expect(input).toBeEnabled());
    expect(input).toHaveAccessibleName('Go to percentage of book');

    fireEvent.keyDown(window, { key: 'g', code: 'KeyG', altKey: true, ctrlKey: true });
    expect(input).toHaveFocus();
    // A bare number is a percentage: a book has no lines to count.
    fireEvent.change(input, { target: { value: '75' } });
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(engine.displayedFractions.at(-1)).toEqual([1, 0.5]));
    expect(host).toHaveFocus();
    expect(input).toHaveValue('');

    input.focus();
    fireEvent.change(input, { target: { value: '150%' } });
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveFocus();

    // Esc gives the page the keyboard back without going anywhere.
    const jumps = engine.displayedFractions.length;
    fireEvent.keyDown(input, { key: 'Escape', code: 'Escape' });
    expect(host).toHaveFocus();
    expect(input).toHaveValue('');
    expect(engine.displayedFractions).toHaveLength(jumps);
  });

  it('runs selection -> CFI anchor -> persist -> reopen', async () => {
    const { backend, store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} />);
    await opened();

    select();
    const expectedHash = store.getState().documents.find((d) => d.id === documentId)?.fileHash;
    expect(store.getState().selection).toEqual({
      documentId,
      anchor: { format: 'epub', cfiRange: CFI, chapterHref: 'OEBPS/chapter1.xhtml' },
      text: 'quick brown fox',
      imagePng: null,
      locationLabel: 'One',
      sourceFileHash: expectedHash,
    });

    await act(() => store.getState().excerptSelection());
    const annotationId = store.getState().annotations[0]?.id as string;
    expect(store.getState().annotations[0]?.locationLabel).toBe('One');
    await waitFor(() => expect(engine.highlighted.get(annotationId)).toBe(CFI));
    expect(store.getState().cards[0]?.title).toBe('quick brown fox');
    view.unmount();

    engine.highlighted = new Map();
    const reopened = await reopen(backend);
    render(<Harness store={reopened} documentId={documentId} />);
    await opened();
    await waitFor(() => expect(engine.highlighted.get(annotationId)).toBe(CFI));
  });

  it('uses resolved chapterLabel and refuses to guess among shared-XHTML #fragment TOC entries (#125)', async () => {
    const { store, documentId } = await setup();
    engine.toc = [
      {
        id: 'ch1',
        label: 'Chapter One: Arrival',
        href: 'OEBPS/chapter1.xhtml#arrival',
        children: [],
      },
      {
        id: 'ch2',
        label: 'Chapter Two: Departure',
        href: 'OEBPS/chapter1.xhtml#departure',
        children: [],
      },
    ];
    render(<Harness store={store} documentId={documentId} />);
    await opened();

    // When the engine resolves the second chapter's fragment, Viewer preserves it.
    act(() =>
      engine.emitSelection({
        cfiRange: CFI,
        chapterHref: 'OEBPS/chapter1.xhtml',
        text: 'Departure passage',
        chapterLabel: 'Chapter Two: Departure',
      }),
    );
    expect(store.getState().selection?.locationLabel).toBe('Chapter Two: Departure');
    await act(() => store.getState().excerptSelection());
    expect(store.getState().annotations[0]?.locationLabel).toBe('Chapter Two: Departure');

    // When the engine explicitly reports null (unresolvable fragment), Viewer does not guess Arrival.
    act(() =>
      engine.emitSelection({
        cfiRange: FAR_CFI,
        chapterHref: 'OEBPS/chapter1.xhtml',
        text: 'Ambiguous passage',
        chapterLabel: null,
      }),
    );
    expect(store.getState().selection?.locationLabel).toBeNull();

    // Even if chapterLabel is omitted, fallback refuses to guess the first fragment entry.
    act(() =>
      engine.emitSelection({
        cfiRange: FAR_CFI,
        chapterHref: 'OEBPS/chapter1.xhtml',
        text: 'Fallback passage',
      }),
    );
    expect(store.getState().selection?.locationLabel).toBeNull();
  });

  it('clears the selection when the frame reports it collapsed', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await opened();
    select();
    expect(store.getState().selection).not.toBeNull();

    act(() => engine.emitSelection(null));
    expect(store.getState().selection).toBeNull();
  });

  it('ignores selection reports while its tab is hidden, and clears the frame', async () => {
    const { store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} />);
    await opened();

    view.rerender(<Harness store={store} documentId={documentId} isActive={false} />);
    await waitFor(() => expect(engine.selectionCleared).toBe(1));
    act(() => undefined);
    select();
    expect(store.getState().selection).toBeNull();
  });

  it('runs a jump round trip: display, pulse, complete', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await opened();
    select(FAR_CFI, 'far away');
    await act(() => store.getState().excerptSelection());
    const annotationId = store.getState().annotations[0]?.id as string;
    await waitFor(() => expect(engine.highlighted.has(annotationId)).toBe(true));
    const nodeId = store.getState().nodes[0]?.id as string;

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      act(() => store.getState().jumpToNode(nodeId));
      await waitFor(() => expect(engine.pulsing.has(annotationId)).toBe(true));
      expect(engine.displayed.at(-1)).toBe(FAR_CFI);
      expect(store.getState().jumpRequest).not.toBeNull();

      await act(async () => void vi.advanceTimersByTime(PULSE_MS + 10));
      expect(store.getState().jumpRequest).toBeNull();
      expect(engine.pulsing.has(annotationId)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('completes a jump to a location the book no longer has, and says so', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await opened();
    engine.failCfi = FAR_CFI;
    act(() =>
      store.setState({
        jumpRequest: {
          nonce: 5,
          documentId,
          annotationId: 'gone',
          anchor: { format: 'epub', cfiRange: FAR_CFI, chapterHref: 'gone.xhtml' },
        },
      }),
    );
    await waitFor(() => expect(store.getState().jumpRequest).toBeNull());
    expect(await screen.findByText(/could not be found/)).toHaveAttribute('role', 'status');
  });

  it('reopens at the last reading position, without overwriting it first', async () => {
    const { backend, store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} />);
    await opened();
    expect(engine.displayed).toEqual([undefined]);

    act(() => engine.emitLocation({ cfi: FAR_CFI, href: 'OEBPS/chapter2.xhtml' }));
    await waitFor(
      () =>
        expect(store.getState().documents[0]?.lastCursorAnchor).toEqual({
          format: 'epub',
          cfiRange: FAR_CFI,
          chapterHref: 'OEBPS/chapter2.xhtml',
        }),
      { timeout: 2000 },
    );
    view.unmount();

    engine.displayed = [];
    engine.displayCalls = [];
    const reopened = await reopen(backend);
    const update = vi.spyOn(backend, 'updateDocumentCursor');
    render(<Harness store={reopened} documentId={documentId} />);
    await opened();
    expect(engine.displayed).toEqual([FAR_CFI]);

    // Displaying reports where it landed, which is not news.
    act(() => engine.emitLocation({ cfi: FAR_CFI, href: 'OEBPS/chapter2.xhtml' }));
    await new Promise((resolve) => window.setTimeout(resolve, 500));
    expect(update).not.toHaveBeenCalled();
  });

  it('opens the book anyway if the saved position is unusable', async () => {
    const { backend, store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} />);
    await opened();
    act(() =>
      store.getState().reportCursor(documentId, {
        format: 'epub',
        cfiRange: FAR_CFI,
        chapterHref: 'gone.xhtml',
      }),
    );
    view.unmount();

    engine.displayed = [];
    engine.displayCalls = [];
    engine.failCfi = FAR_CFI;
    const reopened = await reopen(backend);
    render(<Harness store={reopened} documentId={documentId} />);
    await opened();
    expect(engine.displayed).toEqual([undefined]);
  });

  it('flushes a debounced position when the tab closes', async () => {
    const { backend, store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} />);
    await opened();
    const update = vi.spyOn(backend, 'updateDocumentCursor');

    act(() => engine.emitLocation({ cfi: FAR_CFI, href: 'OEBPS/chapter2.xhtml' }));
    view.unmount();

    expect(update).toHaveBeenCalledWith(
      documentId,
      expect.objectContaining({ format: 'epub', cfiRange: FAR_CFI }),
      undefined,
    );
    expect(engine.destroyed).toBe(1);
  });

  it('moves through the book with its controls and Left/Right arrow keys', async () => {
    const { store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} />);
    await opened();
    fireEvent.click(screen.getByRole('button', { name: 'Next Page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Previous Page' }));
    expect(engine.next).toHaveBeenCalledOnce();
    expect(engine.previous).toHaveBeenCalledOnce();

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(engine.next).toHaveBeenCalledTimes(2);
    expect(engine.previous).toHaveBeenCalledTimes(2);

    act(() => engine.emitKeyDown(new KeyboardEvent('keydown', { key: 'ArrowRight' })));
    act(() => engine.emitKeyDown(new KeyboardEvent('keydown', { key: 'ArrowLeft' })));
    expect(engine.next).toHaveBeenCalledTimes(3);
    expect(engine.previous).toHaveBeenCalledTimes(3);

    view.rerender(<Harness store={store} documentId={documentId} isActive={false} />);
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(engine.next).toHaveBeenCalledTimes(3);
  });

  it('hides the webview menu for a right click inside a chapter', async () => {
    const stop = suppressDefaultContextMenu();
    try {
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await opened();
      // A chapter frame's right click never reaches the window, so the engine
      // forwards it to the viewer (#84).
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      act(() => engine.emitContextMenu(event));
      expect(event.defaultPrevented).toBe(true);
    } finally {
      stop();
    }
  });

  it('defaults to two-page spread mode and switches between reading modes', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await opened();

    const viewer = screen.getByTestId('epub-viewer');
    const host = screen.getByTestId('epub-host');
    expect(viewer).toHaveAttribute('data-reading-mode', 'spread');
    expect(viewer).toHaveAttribute('data-columns', '2');
    expect(host.style.width).toBe(TWO_PAGE_WIDTH);
    expect(screen.getByTestId('epub-spine')).toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: 'Reading mode' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Two pages' })).toHaveAttribute(
      'aria-checked',
      'true',
    );

    fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
    expect(viewer).toHaveAttribute('data-reading-mode', 'paged');
    expect(viewer).toHaveAttribute('data-columns', '1');
    expect(host.style.width).toBe(ONE_PAGE_WIDTH);
    expect(screen.queryByTestId('epub-spine')).not.toBeInTheDocument();
    expect(engine.setReadingMode).toHaveBeenLastCalledWith('paged');

    fireEvent.click(screen.getByRole('radio', { name: 'Scroll' }));
    expect(viewer).toHaveAttribute('data-reading-mode', 'scroll');
    expect(host.style.width).toBe(ONE_PAGE_WIDTH);
    expect(engine.setReadingMode).toHaveBeenLastCalledWith('scroll');

    // The segmented control is one tab stop; arrow keys move and select, wrapping,
    // and do not also turn the page.
    const scroll = screen.getByRole('radio', { name: 'Scroll' });
    expect(scroll).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('radio', { name: 'Two pages' })).toHaveAttribute('tabindex', '-1');
    scroll.focus();
    fireEvent.keyDown(scroll, { key: 'ArrowLeft' });
    expect(viewer).toHaveAttribute('data-reading-mode', 'paged');
    expect(screen.getByRole('radio', { name: 'Single page' })).toHaveFocus();
    expect(engine.previous).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('radio', { name: 'Single page' }), { key: 'End' });
    expect(viewer).toHaveAttribute('data-reading-mode', 'scroll');
    fireEvent.keyDown(screen.getByRole('radio', { name: 'Scroll' }), { key: 'ArrowRight' });
    expect(viewer).toHaveAttribute('data-reading-mode', 'spread');
  });

  it('persists reading mode and appearance preferences across restart', async () => {
    const { backend, store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} />);
    await opened();

    fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reading appearance' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Sepia' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Full width' }));
    fireEvent.click(screen.getByRole('radio', { name: 'San Francisco' }));
    fireEvent.click(screen.getByRole('button', { name: 'Increase font size' }));
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }));
    const margins = screen.getByRole('radiogroup', { name: 'Margins' });
    fireEvent.click(within(margins).getByRole('radio', { name: 'Wide' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Justify' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Dim images in Dark theme' }));

    await waitFor(() =>
      expect(store.getState().readingPreferences).toEqual({
        theme: 'sepia',
        fontFamily: 'sf-pro',
        fontSize: 110,
        lineSpacing: 1.75,
        margins: 'wide',
        pageWidth: 'full',
        justify: false,
        dimImages: true,
        epubReadingMode: 'paged',
        pageTransition: 'slide',
        scrollPageTransition: null,
        tintPdfPages: false,
        focusModeFullScreen: false,
        wheelSensitivity: 3,
        epubBilingualView: 'both',
      }),
    );
    expect(engine.setPreferences).toHaveBeenLastCalledWith(
      expect.objectContaining({
        theme: 'sepia',
        fontFamily: 'sf-pro',
        fontSize: 110,
        margins: 'wide',
        pageWidth: 'full',
        justify: false,
      }),
    );
    expect(screen.getByTestId('epub-viewer')).toHaveAttribute('data-reading-theme', 'sepia');
    expect(screen.getByTestId('epub-viewer')).toHaveAttribute('data-reading-margins', 'wide');
    // The page's color fills the margins around it.
    expect(screen.getByTestId('epub-page-area').style.backgroundColor).toBe('rgb(244, 236, 216)');
    view.unmount();

    const reopened = await reopen(backend);
    render(<Harness store={reopened} documentId={documentId} />);
    await opened();
    expect(screen.getByTestId('epub-viewer')).toHaveAttribute('data-reading-mode', 'paged');
    expect(screen.getByTestId('epub-viewer')).toHaveAttribute('data-reading-theme', 'sepia');
    expect(screen.getByTestId('epub-viewer')).toHaveAttribute('data-reading-margins', 'wide');
  });

  it('shows two pages only where each column holds the minimum measure', async () => {
    // 900 px: two columns would be (868 / 2 - 64) = 370 px, under 45ch (378 px).
    pageAreaWidth = 900;
    const { store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} />);
    await opened();

    const viewer = screen.getByTestId('epub-viewer');
    expect(viewer).toHaveAttribute('data-reading-mode', 'spread');
    expect(viewer).toHaveAttribute('data-columns', '1');
    expect(screen.queryByTestId('epub-spine')).not.toBeInTheDocument();
    expect(vi.mocked(openEpubDocument).mock.lastCall?.[4]).toBe(1);
    view.unmount();

    pageAreaWidth = 2560;
    render(<Harness store={store} documentId={documentId} />);
    await opened();
    expect(screen.getByTestId('epub-viewer')).toHaveAttribute('data-columns', '2');
    // Capped at 75ch per column: the pages stay 1388 px and center in the window.
    expect(screen.getByTestId('epub-host').style.width).toBe(TWO_PAGE_WIDTH);
    expect(vi.mocked(openEpubDocument).mock.lastCall?.[4]).toBe(2);
  });

  it('keeps font size and page width independent across adjustments', async () => {
    pageAreaWidth = 1440;
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await opened();

    const host = screen.getByTestId('epub-host');
    fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
    expect(host.style.width).toBe(ONE_PAGE_WIDTH);

    fireEvent.click(screen.getByRole('button', { name: 'Reading appearance' }));
    // Increase font size to 160%, then switch page width across Wide, Full width, and Standard.
    for (let step = 0; step < 6; step += 1) {
      fireEvent.click(screen.getByRole('button', { name: 'Increase font size' }));
    }
    expect(screen.getByTestId('reading-font-size')).toHaveTextContent('160%');
    expect(host.style.width).toBe(ONE_PAGE_WIDTH);

    fireEvent.click(screen.getByRole('radio', { name: 'Wide' }));
    expect(screen.getByTestId('reading-font-size')).toHaveTextContent('160%');
    expect(host.style.width).toBe(`${110 * 8.4 + 64}px`);

    fireEvent.click(screen.getByRole('radio', { name: 'Standard' }));
    expect(screen.getByTestId('reading-font-size')).toHaveTextContent('160%');
    expect(host.style.width).toBe(ONE_PAGE_WIDTH);

    // Increasing font size all the way to 200% in Standard width never expands to full width.
    for (let step = 0; step < 4; step += 1) {
      fireEvent.click(screen.getByRole('button', { name: 'Increase font size' }));
    }
    expect(screen.getByTestId('reading-font-size')).toHaveTextContent('200%');
    expect(host.style.width).toBe(ONE_PAGE_WIDTH);
    await waitFor(() =>
      expect(store.getState().readingPreferences).toMatchObject({
        fontSize: 200,
        pageWidth: 'standard',
      }),
    );
  });

  it('settles the Auto theme against the system appearance', async () => {
    const listeners = new Set<() => void>();
    let dark = true;
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        get matches() {
          return dark;
        },
        addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
        removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
      })),
    );
    try {
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      const viewer = screen.getByTestId('epub-viewer');
      expect(viewer).toHaveAttribute('data-reading-theme', 'auto');
      expect(viewer).toHaveAttribute('data-resolved-theme', 'dark');
      expect(engine.setPreferences).toHaveBeenLastCalledWith(
        expect.objectContaining({ theme: 'dark' }),
      );

      dark = false;
      act(() => {
        for (const listener of listeners) listener();
      });
      expect(viewer).toHaveAttribute('data-resolved-theme', 'light');
      expect(engine.setPreferences).toHaveBeenLastCalledWith(
        expect.objectContaining({ theme: 'light' }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows progress in a footer whose readout cycles, and the chapter in the toolbar', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await opened();

    act(() =>
      engine.emitLocation({
        cfi: CFI,
        href: 'OEBPS/chapter1.xhtml',
        page: 2,
        totalPages: 4,
        chapterIndex: 0,
        totalChapters: 2,
        bookProgress: 25,
        fraction: 0.125,
      }),
    );

    expect(screen.getByTestId('reader-toolbar-subtitle')).toHaveTextContent('One');
    const readout = screen.getByTestId('reader-footer-readout');
    expect(readout).toHaveTextContent('2 pages left in chapter');
    fireEvent.click(readout);
    expect(readout).toHaveTextContent('Page 2 of 4 in chapter');
    fireEvent.click(readout);
    expect(readout).toHaveTextContent('25% of book');
    fireEvent.click(readout);
    expect(readout).toHaveTextContent('2 pages left in chapter');

    // Scroll mode has no pages: only whole-book progress remains, and it is remembered.
    fireEvent.click(readout);
    fireEvent.click(readout);
    fireEvent.click(screen.getByRole('radio', { name: 'Scroll' }));
    expect(screen.getByTestId('reader-footer-readout')).toHaveTextContent('25% of book');
    expect(JSON.parse(window.localStorage.getItem('synapseread.footer.v1') ?? '{}')).toEqual({
      readout: 'percent',
    });
  });

  it('scrubs by chapter with ticks, a spoken position, keys, and a Back chip', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await opened();
    act(() =>
      engine.emitLocation({
        cfi: CFI,
        href: 'OEBPS/chapter1.xhtml',
        page: 3,
        totalPages: 4,
        chapterIndex: 0,
        totalChapters: 2,
        bookProgress: 38,
        fraction: 0.25,
      }),
    );

    const slider = screen.getByRole('slider', { name: 'Reading position' });
    expect(slider).toHaveAttribute('aria-valuenow', '25');
    expect(slider).toHaveAttribute('aria-valuetext', 'Chapter 1 of 2, 38%');
    // Chapter Two starts halfway through the spine.
    const ticks = screen.getAllByTestId('progress-scrubber-tick');
    expect(ticks).toHaveLength(1);
    expect(ticks[0]).toHaveStyle({ left: '50%' });

    vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 20));
    fireEvent.pointerMove(slider, { clientX: 150 });
    expect(screen.getByTestId('progress-scrubber-tooltip')).toHaveTextContent('Two · 75%');
    fireEvent.pointerDown(slider, { clientX: 150, button: 0, pointerId: 1 });
    fireEvent.pointerUp(slider, { clientX: 150, button: 0, pointerId: 1 });
    await waitFor(() => expect(engine.displayedFractions).toEqual([[1, 0.5]]));
    const chip = await screen.findByTestId('reader-back-chip');
    expect(chip).toHaveTextContent('Back to One, page 3');
    fireEvent.click(chip);
    expect(engine.displayed.at(-1)).toBe(CFI);
    expect(screen.queryByTestId('reader-back-chip')).not.toBeInTheDocument();

    // Arrow keys turn a page, Page Up and Page Down move a chapter.
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(engine.next).toHaveBeenCalledOnce();
    fireEvent.keyDown(slider, { key: 'PageDown' });
    expect(engine.displayed.at(-1)).toBe('OEBPS/chapter2.xhtml');
  });

  it('follows an internal book link, remembers where it came from, and returns', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await opened();
    act(() =>
      engine.emitLocation({
        cfi: CFI,
        href: 'OEBPS/chapter1.xhtml',
        page: 3,
        totalPages: 4,
        chapterIndex: 0,
        totalChapters: 2,
        bookProgress: 38,
        fraction: 0.25,
      }),
    );

    act(() => engine.emitInternalLink('OEBPS/chapter2.xhtml'));
    await waitFor(() => expect(engine.displayed.at(-1)).toBe('OEBPS/chapter2.xhtml'));
    const chip = await screen.findByTestId('reader-back-chip');
    expect(chip).toHaveTextContent('Back to One, page 3');

    fireEvent.click(chip);
    expect(engine.displayed.at(-1)).toBe(CFI);
    await waitFor(() => expect(screen.queryByTestId('reader-back-chip')).not.toBeInTheDocument());

    act(() =>
      engine.emitLocation({
        cfi: CFI,
        href: 'OEBPS/chapter1.xhtml',
        page: 1,
        totalPages: 4,
        chapterIndex: 0,
        totalChapters: 2,
        bookProgress: 12,
        fraction: 0,
      }),
    );
    act(() => engine.emitInternalLink('/OEBPS/chapter1.xhtml'));
    await waitFor(() => expect(engine.displayed.at(-1)).toBe('/OEBPS/chapter1.xhtml'));
    expect(screen.queryByTestId('reader-back-chip')).not.toBeInTheDocument();
  });

  it('shows a footnote beside its reference, goes to it, and jumps for other links (#49)', async () => {
    const asked: [string, boolean][] = [];
    engine.peek = async (href, { noteref }) => {
      asked.push([href, noteref]);
      // Text that looks like markup must show as written, never as elements.
      return href.endsWith('#fn1')
        ? 'The <b>first</b> footnote <img src=x onerror=alert(1)>'
        : null;
    };
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await opened();
    act(() =>
      engine.emitLocation({
        cfi: CFI,
        href: 'OEBPS/chapter1.xhtml',
        page: 2,
        totalPages: 4,
        chapterIndex: 0,
        totalChapters: 2,
        bookProgress: 30,
        fraction: 0.2,
      }),
    );
    const displayedBefore = engine.displayed.length;

    act(() =>
      engine.emitInternalLink('OEBPS/notes.xhtml#fn1', {
        noteref: true,
        rect: { top: 100, left: 100, bottom: 116, right: 108 },
      }),
    );
    const card = await screen.findByTestId('link-peek');
    expect(asked).toEqual([['OEBPS/notes.xhtml#fn1', true]]);
    expect(screen.getByTestId('link-peek-text').textContent).toBe(
      'The <b>first</b> footnote <img src=x onerror=alert(1)>',
    );
    expect(card.querySelector('b, img')).toBeNull();
    // Peeking goes nowhere, and the keyboard is on Go to Note.
    expect(engine.displayed.length).toBe(displayedBefore);
    expect(screen.getByTestId('link-peek-go')).toHaveFocus();

    // A press in the chapter puts the card away.
    act(() => engine.emitPointer(true));
    act(() => engine.emitPointer(false));
    expect(screen.queryByTestId('link-peek')).not.toBeInTheDocument();

    // Go to Note jumps, with the way back.
    act(() => engine.emitInternalLink('OEBPS/notes.xhtml#fn1', { noteref: true, rect: null }));
    fireEvent.click(await screen.findByTestId('link-peek-go'));
    await waitFor(() => expect(engine.displayed.at(-1)).toBe('OEBPS/notes.xhtml#fn1'));
    expect(screen.queryByTestId('link-peek')).not.toBeInTheDocument();
    expect(await screen.findByTestId('reader-back-chip')).toHaveTextContent('Back to One, page 2');

    // Esc puts a card away without going anywhere.
    act(() => engine.emitInternalLink('OEBPS/notes.xhtml#fn1', { noteref: true, rect: null }));
    await screen.findByTestId('link-peek');
    const jumps = engine.displayed.length;
    fireEvent.keyDown(screen.getByTestId('link-peek-go'), { key: 'Escape' });
    expect(screen.queryByTestId('link-peek')).not.toBeInTheDocument();
    expect(engine.displayed.length).toBe(jumps);

    // A target with nothing to peek at is a plain jump.
    act(() => engine.emitInternalLink('OEBPS/chapter2.xhtml#long'));
    await waitFor(() => expect(engine.displayed.at(-1)).toBe('OEBPS/chapter2.xhtml#long'));
    expect(screen.queryByTestId('link-peek')).not.toBeInTheDocument();
  });

  it('puts a footnote card away when the reader moves on without a press (#49)', async () => {
    engine.peek = async () => 'A note.';
    const { store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} />);
    await opened();
    const peek = async () => {
      act(() => engine.emitInternalLink('OEBPS/notes.xhtml#fn1', { noteref: true, rect: null }));
      await screen.findByTestId('link-peek');
    };

    // A tab switched from the keyboard keeps its card no more than its Esc.
    await peek();
    view.rerender(<Harness store={store} documentId={documentId} isActive={false} />);
    expect(screen.queryByTestId('link-peek')).not.toBeInTheDocument();
    view.rerender(<Harness store={store} documentId={documentId} />);
    expect(screen.queryByTestId('link-peek')).not.toBeInTheDocument();

    // A new font size, as Cmd+= sets it, moves the reference.
    await peek();
    await act(async () => store.getState().updateReadingPreferences({ fontSize: 120 }));
    expect(screen.queryByTestId('link-peek')).not.toBeInTheDocument();
  });

  it('never opens a card, or jumps, once the reader moved on while it was read (#49)', async () => {
    let release: (text: string) => void = () => undefined;
    engine.peek = () => new Promise<string>((resolve) => (release = resolve));
    const { store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} />);
    await opened();
    const jumps = engine.displayed.length;

    // A press in the chapter while the note is read.
    act(() => engine.emitInternalLink('OEBPS/notes.xhtml#fn1', { noteref: true, rect: null }));
    act(() => engine.emitPointer(true));
    await act(async () => release('A note.'));
    expect(screen.queryByTestId('link-peek')).not.toBeInTheDocument();

    // A tab switch while the note is read.
    act(() => engine.emitInternalLink('OEBPS/notes.xhtml#fn1', { noteref: true, rect: null }));
    view.rerender(<Harness store={store} documentId={documentId} isActive={false} />);
    view.rerender(<Harness store={store} documentId={documentId} />);
    await act(async () => release('A note.'));
    expect(screen.queryByTestId('link-peek')).not.toBeInTheDocument();
    expect(engine.displayed.length).toBe(jumps);
  });

  it('turns pages from the page edges, swipes, and Space, never over text', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await opened();
    vi.spyOn(screen.getByTestId('epub-page-frame'), 'getBoundingClientRect').mockReturnValue(
      new DOMRect(100, 0, 1000, 800),
    );

    const click = (x: number, overContent = false, hasSelection = false) =>
      act(() => {
        engine.emitGesture({ kind: 'down', x, y: 300, hasSelection });
        engine.emitGesture({ kind: 'click', x, y: 300, overContent, hasSelection });
      });
    click(1050);
    expect(engine.next).toHaveBeenCalledOnce();
    click(150);
    expect(engine.previous).toHaveBeenCalledOnce();
    // Text, a selection, and the middle of the page are the reader's.
    click(1050, true);
    click(1050, false, true);
    click(600);
    expect(engine.next).toHaveBeenCalledOnce();
    expect(engine.previous).toHaveBeenCalledOnce();

    act(() => engine.emitGesture({ kind: 'move', x: 1080, y: 300, overContent: false }));
    expect(engine.cursor).toBe('e-resize');
    act(() => engine.emitGesture({ kind: 'move', x: 1080, y: 300, overContent: true }));
    expect(engine.cursor).toBe('');

    // A swipe scrubs the strip live, and turns one page when the fingers lift.
    let used = false;
    act(() => {
      for (let event = 0; event < 8; event += 1) {
        used = engine.emitWheel({ deltaX: 30, deltaY: 2, ctrlKey: false });
      }
    });
    expect(used).toBe(true);
    expect(engine.scrubs.at(-1)).toBe(240);
    await waitFor(() => expect(engine.scrubEnds).toEqual([1]));
    expect(engine.next).toHaveBeenCalledTimes(2);
    // Vertical mouse wheel also turns in paginated mode (#106).
    let wheelUsed = false;
    act(() => {
      wheelUsed = engine.emitWheel({ deltaX: 0, deltaY: 40, ctrlKey: false });
    });
    expect(wheelUsed).toBe(true);
    expect(engine.next).toHaveBeenCalledTimes(3);

    fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    fireEvent.keyDown(window, { key: 'PageUp', code: 'PageUp' });
    expect(engine.next).toHaveBeenCalledTimes(4);
    expect(engine.previous).toHaveBeenCalledTimes(2);

    // Scroll mode scrolls: no edge zones and no wheel interception.
    fireEvent.click(screen.getByRole('radio', { name: 'Scroll' }));
    click(1050);
    expect(engine.emitWheel({ deltaX: 0, deltaY: 40, ctrlKey: false })).toBe(false);
    expect(engine.next).toHaveBeenCalledTimes(4);
    expect(screen.queryByRole('button', { name: 'Next Page' })).not.toBeInTheDocument();
  });

  it('turns across chapter seams with slide and fade swipes while rubber-banding at book edges', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await opened();
    vi.spyOn(screen.getByTestId('epub-page-frame'), 'getBoundingClientRect').mockReturnValue(
      new DOMRect(100, 0, 1000, 800),
    );
    act(() =>
      engine.emitLocation({
        cfi: CFI,
        href: 'OEBPS/chapter1.xhtml',
        page: 2,
        totalPages: 2,
        chapterIndex: 0,
        totalChapters: 2,
        fraction: 0.4,
      }),
    );

    // At the chapter seam in `slide` mode, forward crosses to Chapter Two while
    // backward at Chapter One rubber-bands without leaving the book.
    engine.inPlace = false;
    act(() => {
      for (let event = 0; event < 8; event += 1) {
        engine.emitWheel({ deltaX: 30, deltaY: 2, ctrlKey: false });
      }
    });
    await waitFor(() => expect(engine.scrubEnds).toEqual([1]));
    expect(engine.next).toHaveBeenCalledTimes(1);

    act(() => {
      for (let event = 0; event < 8; event += 1) {
        engine.emitWheel({ deltaX: -30, deltaY: 2, ctrlKey: false });
      }
    });
    await waitFor(() => expect(engine.scrubEnds).toEqual([1, null]));
    expect(engine.previous).not.toHaveBeenCalled();

    // Switch to `Fade`: backward crosses from Chapter Two to Chapter One, while
    // forward at the final chapter rubber-bands.
    fireEvent.click(screen.getByRole('button', { name: 'Reading appearance' }));
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Fade' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reading appearance' }));
    act(() =>
      engine.emitLocation({
        cfi: FAR_CFI,
        href: 'OEBPS/chapter2.xhtml',
        page: 1,
        totalPages: 2,
        chapterIndex: 1,
        totalChapters: 2,
        fraction: 0.5,
      }),
    );

    act(() => {
      for (let event = 0; event < 8; event += 1) {
        engine.emitWheel({ deltaX: -30, deltaY: 2, ctrlKey: false });
      }
    });
    await waitFor(() => expect(engine.scrubEnds).toEqual([1, null, -1]));
    expect(engine.previous).toHaveBeenCalledTimes(1);

    act(() => {
      for (let event = 0; event < 8; event += 1) {
        engine.emitWheel({ deltaX: 30, deltaY: 2, ctrlKey: false });
      }
    });
    await waitFor(() => expect(engine.scrubEnds).toEqual([1, null, -1, null]));
    expect(engine.next).toHaveBeenCalledTimes(1);
  });

  it('goes by chapter with Option-arrows and to chapter edges with Home and End', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await opened();
    act(() =>
      engine.emitLocation({
        cfi: CFI,
        href: 'OEBPS/chapter1.xhtml',
        page: 2,
        totalPages: 4,
        chapterIndex: 0,
        totalChapters: 2,
      }),
    );
    fireEvent.keyDown(window, { key: 'ArrowDown', code: 'ArrowDown', altKey: true });
    expect(engine.displayed.at(-1)).toBe('OEBPS/chapter2.xhtml');
    fireEvent.keyDown(window, { key: 'End', code: 'End' });
    fireEvent.keyDown(window, { key: 'Home', code: 'Home' });
    await waitFor(() =>
      expect(engine.displayedFractions).toEqual([
        [0, 1],
        [0, 0],
      ]),
    );
  });

  it('navigates nested TOC entries, handles empty TOCs, and returns to previous locations', async () => {
    const { store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} />);
    await opened();

    act(() =>
      engine.emitLocation({
        cfi: CFI,
        href: 'OEBPS/chapter1.xhtml',
        page: 1,
        totalPages: 3,
        chapterIndex: 0,
        totalChapters: 2,
        bookProgress: 17,
      }),
    );

    // The sidebar opens on Contents, with the current chapter's path expanded.
    fireEvent.click(screen.getByTestId('sidebar-toggle'));
    const toc = screen.getByTestId('reader-toc');
    expect(toc).toBeInTheDocument();
    expect(screen.getByTestId('navigator-tab-contents')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('navigator-tab-thumbnails')).not.toBeInTheDocument();
    const one = screen.getByRole('treeitem', { name: 'One' });
    expect(one).toHaveAttribute('aria-current', 'location');
    expect(one).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('treeitem', { name: 'Section 1.1' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('treeitem', { name: 'Two' }));
    await waitFor(() => expect(engine.displayed.at(-1)).toBe('OEBPS/chapter2.xhtml'));

    const backButton = await screen.findByRole('button', { name: 'Return to previous location' });
    fireEvent.click(backButton);
    await waitFor(() => expect(engine.displayed.at(-1)).toBe(CFI));
    expect(
      screen.queryByRole('button', { name: 'Return to previous location' }),
    ).not.toBeInTheDocument();

    view.unmount();

    // Empty outline state
    engine.toc = [];
    render(<Harness store={store} documentId={documentId} />);
    await opened();
    fireEvent.keyDown(window, { key: '3', code: 'Digit3', altKey: true, metaKey: true });
    expect(screen.getByTestId('reader-toc')).toHaveTextContent(
      'No table of contents in this book.',
    );
  });

  it('keeps one mark per CFI when a search match coincides with a user highlight', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await opened();
    select();
    await act(() => store.getState().excerptSelection());
    const annotationId = store.getState().annotations[0]?.id as string;
    await waitFor(() => expect(engine.highlighted.get(annotationId)).toBe(CFI));

    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    const searchInput = await screen.findByTestId('search-input');
    fireEvent.change(searchInput, { target: { value: 'quick brown fox' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'));

    // The search mark and the user highlight share one CFI: epub.js can hold
    // only one, so the search mark owns it while search is active.
    await waitFor(() => expect(engine.highlighted.get(SEARCH_HIGHLIGHT_ID)).toBe(CFI));
    expect(engine.highlighted.has(annotationId)).toBe(false);
    expect(engine.removed).toContain(CFI);

    fireEvent.change(searchInput, { target: { value: '' } });
    await waitFor(() => expect(engine.highlighted.get(annotationId)).toBe(CFI));
    expect(engine.highlighted.has(SEARCH_HIGHLIGHT_ID)).toBe(false);
  });

  it('tints every match in the rendered chapter and marks it on the scrubber', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await opened();

    act(() =>
      engine.emitLocation({
        cfi: CFI,
        href: 'OEBPS/chapter1.xhtml',
        page: 1,
        totalPages: 2,
        chapterIndex: 0,
        totalChapters: 2,
        bookProgress: 25,
      }),
    );

    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    const searchInput = await screen.findByTestId('search-input');
    // "The" opens Chapter One and "the" sits later in the same sentence: two
    // matches on the rendered chapter, one of which is not the active match.
    fireEvent.change(searchInput, { target: { value: 'the' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 2'));

    await waitFor(() => expect(engine.highlighted.get(searchMatchId(1))).toBe(`${CFI}@1`));
    expect(engine.highlightStyles.get(searchMatchId(1))).toBe('highlight');
    expect(screen.getAllByTestId('progress-scrubber-search-mark')).toHaveLength(1);
  });

  it('opens search via iframe Cmd/Ctrl+F, searches across chapters, highlights CFI matches, and supports return', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await opened();

    act(() =>
      engine.emitLocation({
        cfi: CFI,
        href: 'OEBPS/chapter1.xhtml',
        page: 1,
        totalPages: 2,
        chapterIndex: 0,
        totalChapters: 2,
        bookProgress: 25,
      }),
    );

    // Trigger Cmd+F from inside the EPUB iframe via `emitKeyDown`.
    act(() =>
      engine.emitKeyDown(
        new KeyboardEvent('keydown', { key: 'f', metaKey: true, cancelable: true }),
      ),
    );
    const searchInput = await screen.findByTestId('search-input');

    // Search for "fox", matching both Chapter One ("fox") and unrendered Chapter Two ("Fox").
    fireEvent.change(searchInput, { target: { value: 'fox' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 2'));
    // Typing leaves the sidebar alone: opening it would resize the page.
    expect(screen.queryByTestId('navigator-sidebar')).not.toBeInTheDocument();
    await waitFor(() => expect(engine.highlighted.get(SEARCH_HIGHLIGHT_ID)).toBe(CFI));

    // Jump to the next match in Chapter Two.
    fireEvent.click(screen.getByRole('button', { name: 'Next match' }));
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('2 of 2'));
    await waitFor(() => expect(engine.displayed.at(-1)).toBe(FAR_CFI));
    await waitFor(() => expect(engine.highlighted.get(SEARCH_HIGHLIGHT_ID)).toBe(FAR_CFI));
    expect(engine.pulsing.has(SEARCH_HIGHLIGHT_ID)).toBe(true);

    // Return to previous location returns to Chapter One (`CFI`).
    const backButton = await screen.findByRole('button', { name: 'Return to previous location' });
    fireEvent.click(backButton);
    await waitFor(() => expect(engine.displayed.at(-1)).toBe(CFI));

    // Case-sensitive search narrows to only Chapter Two's "Fox".
    fireEvent.change(searchInput, { target: { value: 'Fox' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search options' }));
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /Match case/ }));
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'));
    // The field's list button lists the results where the reader asks for them.
    fireEvent.click(screen.getByRole('button', { name: 'Show search results' }));
    expect(screen.getByTestId('navigator-sidebar')).toHaveAttribute('data-navigator-tab', 'search');
    expect(screen.getByTestId('search-result-location')).toHaveTextContent('Two');
  });

  it('adds, lists, jumps to, persists, removes, and handles stale bookmarks without creating cards or annotations', async () => {
    const { backend, store, documentId } = await setup();
    const first = render(<Harness store={store} documentId={documentId} />);
    await opened();

    act(() =>
      engine.emitLocation({
        cfi: CFI,
        href: 'OEBPS/chapter1.xhtml',
        page: 1,
        totalPages: 2,
        chapterIndex: 0,
        totalChapters: 2,
        bookProgress: 25,
      }),
    );

    // Trigger Cmd+D from inside the EPUB iframe via `emitKeyDown`.
    act(() =>
      engine.emitKeyDown(
        new KeyboardEvent('keydown', { key: 'd', metaKey: true, cancelable: true }),
      ),
    );
    await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
    expect(store.getState().annotations).toEqual([]);
    expect(store.getState().cards).toEqual([]);
    expect(store.getState().nodes).toEqual([]);
    expect(screen.getByTestId('toggle-bookmark-button')).toHaveAttribute('aria-pressed', 'true');

    // Move to Chapter Two (`FAR_CFI`) and verify the toggle button reflects the new location.
    act(() =>
      engine.emitLocation({
        cfi: FAR_CFI,
        href: 'OEBPS/chapter2.xhtml',
        page: 1,
        totalPages: 2,
        chapterIndex: 1,
        totalChapters: 2,
        bookProgress: 75,
      }),
    );
    expect(screen.getByTestId('toggle-bookmark-button')).toHaveAttribute('aria-pressed', 'false');

    // Show Bookmarks in the sidebar and jump back to Chapter One's bookmark.
    fireEvent.click(screen.getByTestId('sidebar-toggle'));
    fireEvent.click(screen.getByTestId('navigator-tab-bookmarks'));
    expect(await screen.findByTestId('bookmark-label')).toHaveTextContent('One · Page 1');
    fireEvent.click(screen.getByTestId('bookmark-jump-button'));
    await waitFor(() => expect(engine.displayed.at(-1)).toBe(CFI));

    // Return to previous location returns to Chapter Two (`FAR_CFI`).
    const backButton = await screen.findByRole('button', { name: 'Return to previous location' });
    fireEvent.click(backButton);
    await waitFor(() => expect(engine.displayed.at(-1)).toBe(FAR_CFI));

    // Add a stale bookmark whose CFI fails `display` and verify stale badge & status.
    const staleCfi = 'epubcfi(/6/99!/4/2/1:0)';
    engine.failCfi = staleCfi;
    await act(() =>
      store.getState().addBookmark(
        documentId,
        {
          format: 'epub',
          chapterHref: 'OEBPS/missing.xhtml',
          cfiRange: staleCfi,
        },
        'Missing chapter',
      ),
    );
    const jumpButtons = screen.getAllByTestId('bookmark-jump-button');
    fireEvent.click(jumpButtons[1] as HTMLElement);
    expect(await screen.findByTestId('bookmark-stale')).toHaveTextContent('Stale');
    expect(await screen.findByText(/could not be found in this book/)).toHaveAttribute(
      'role',
      'status',
    );

    // Persist across reopen and remove bookmarks.
    first.unmount();
    const reopened = await reopen(backend);
    render(<Harness store={reopened} documentId={documentId} />);
    await opened();
    // The Bookmarks tab is remembered for EPUB documents.
    fireEvent.click(screen.getByTestId('sidebar-toggle'));
    expect(await screen.findAllByTestId('bookmark-item')).toHaveLength(2);

    const removeButtons = screen.getAllByTestId('bookmark-remove-button');
    fireEvent.click(removeButtons[0] as HTMLElement);
    await waitFor(() => expect(reopened.getState().bookmarks).toHaveLength(1));
  });

  describe('bookmarking during a jump (#100)', () => {
    const chapterOne: EpubLocation = {
      cfi: CFI,
      href: 'OEBPS/chapter1.xhtml',
      page: 1,
      totalPages: 2,
      chapterIndex: 0,
      totalChapters: 2,
      bookProgress: 25,
    };
    const chapterTwo: EpubLocation = {
      cfi: FAR_CFI,
      href: 'OEBPS/chapter2.xhtml',
      page: 1,
      totalPages: 2,
      chapterIndex: 1,
      totalChapters: 2,
      bookProgress: 75,
    };

    /** Holds the next jumps until `land` reports where they arrived. */
    const holdJumps = () => {
      let release = () => undefined as void;
      engine.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return async (location: EpubLocation) => {
        // epub.js reports the destination, then `display()` settles.
        act(() => engine.emitLocation(location));
        engine.gate = null;
        await act(async () => {
          release();
          await Promise.resolve();
        });
      };
    };

    const pressShortcut = () =>
      act(() =>
        engine.emitKeyDown(
          new KeyboardEvent('keydown', { key: 'd', metaKey: true, cancelable: true }),
        ),
      );

    const openAtChapterOne = async () => {
      const opened_ = await setup();
      render(<Harness store={opened_.store} documentId={opened_.documentId} />);
      await opened();
      act(() => engine.emitLocation(chapterOne));
      return opened_;
    };

    const jumps: [string, () => void | Promise<void>][] = [
      [
        'a Contents entry',
        () => {
          fireEvent.click(screen.getByTestId('sidebar-toggle'));
          fireEvent.click(screen.getByRole('treeitem', { name: 'Two' }));
        },
      ],
      ['a book link', () => act(() => engine.emitInternalLink('OEBPS/chapter2.xhtml'))],
      [
        'Go To',
        () => {
          const input = screen.getByTestId('go-to-input');
          fireEvent.change(input, { target: { value: '75' } });
          fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
        },
      ],
    ];

    it.each(jumps)('bookmarks the destination when toggled right after %s', async (_name, jump) => {
      const { store } = await openAtChapterOne();
      const land = holdJumps();
      await jump();
      await waitFor(() => expect(engine.displayed.at(-1)).toBe('OEBPS/chapter2.xhtml'));

      // Both ways in: the toolbar button and the shortcut from the chapter frame.
      fireEvent.click(screen.getByTestId('toggle-bookmark-button'));
      await act(async () => undefined);
      expect(store.getState().bookmarks).toEqual([]);

      await land(chapterTwo);
      await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
      const [saved] = store.getState().bookmarks;
      expect(saved?.anchor).toEqual({
        format: 'epub',
        cfiRange: FAR_CFI,
        chapterHref: 'OEBPS/chapter2.xhtml',
      });
      expect(saved?.label).toBe('Two · Page 1');
      expect(screen.getByTestId('toggle-bookmark-button')).toHaveAttribute('aria-pressed', 'true');
    });

    it('adds at the destination instead of removing the bookmark being left', async () => {
      const { store } = await openAtChapterOne();
      pressShortcut();
      await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
      expect(screen.getByTestId('toggle-bookmark-button')).toHaveAttribute('aria-pressed', 'true');

      const land = holdJumps();
      act(() => engine.emitInternalLink('OEBPS/chapter2.xhtml'));
      await waitFor(() => expect(engine.displayed.at(-1)).toBe('OEBPS/chapter2.xhtml'));
      // The origin is bookmarked, so toggling against it would remove that bookmark.
      pressShortcut();
      await land(chapterTwo);

      await waitFor(() => expect(store.getState().bookmarks).toHaveLength(2));
      expect(store.getState().bookmarks.map((bookmark) => bookmark.anchor)).toEqual([
        { format: 'epub', cfiRange: CFI, chapterHref: 'OEBPS/chapter1.xhtml' },
        { format: 'epub', cfiRange: FAR_CFI, chapterHref: 'OEBPS/chapter2.xhtml' },
      ]);
      expect(screen.getByTestId('toggle-bookmark-button')).toHaveAttribute('aria-pressed', 'true');
    });

    it('treats two toggles during one jump as two toggles at the destination', async () => {
      const { store } = await openAtChapterOne();
      const land = holdJumps();
      act(() => engine.emitInternalLink('OEBPS/chapter2.xhtml'));
      await waitFor(() => expect(engine.displayed.at(-1)).toBe('OEBPS/chapter2.xhtml'));
      pressShortcut();
      pressShortcut();
      await land(chapterTwo);
      await act(async () => undefined);

      expect(store.getState().bookmarks).toEqual([]);
      expect(screen.getByTestId('toggle-bookmark-button')).toHaveAttribute('aria-pressed', 'false');
    });

    it('waits for the last of overlapping jumps', async () => {
      const { store } = await openAtChapterOne();
      // epub.js settles a display as soon as a newer one replaces it.
      const settleFirst = holdJumps();
      act(() => engine.emitInternalLink('OEBPS/chapter1.xhtml#s1'));
      const land = holdJumps();
      act(() => engine.emitInternalLink('OEBPS/chapter2.xhtml'));
      await waitFor(() => expect(engine.displayed.at(-1)).toBe('OEBPS/chapter2.xhtml'));
      await settleFirst(chapterOne);
      pressShortcut();
      await act(async () => undefined);
      expect(store.getState().bookmarks).toEqual([]);

      await land(chapterTwo);
      await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
      expect(store.getState().bookmarks[0]?.anchor).toMatchObject({ cfiRange: FAR_CFI });
    });

    it.each<[string, () => void]>([
      ['shortcut', () => pressShortcut()],
      [
        'toolbar pointer click',
        () => {
          const button = screen.getByTestId('toggle-bookmark-button');
          const target = button.querySelector('svg') ?? button;
          fireEvent.pointerDown(target);
          fireEvent.pointerUp(target);
          fireEvent.click(button);
        },
      ],
    ])(
      'defers bookmarking across a delayed peekLink lookup via %s until the automatic jump lands',
      async (_trigger, toggle) => {
        let resolvePeek: (text: string | null) => void = () => undefined;
        engine.peek = () =>
          new Promise<string | null>((resolve) => {
            resolvePeek = resolve;
          });

        const { store } = await setup().then(async (opened_) => {
          render(<Harness store={opened_.store} documentId={opened_.documentId} />);
          await opened();
          act(() => engine.emitLocation({ ...chapterOne, page: 3 }));
          return opened_;
        });
        const displayedBefore = engine.displayed.length;

        act(() => engine.emitInternalLink('OEBPS/chapter2.xhtml#section'));
        // Toggling while peekLink is still resolving the link intent must not save the origin
        // or cancel the pending link jump via window pointerdown capture.
        toggle();
        await act(async () => undefined);
        expect(engine.displayed.length).toBe(displayedBefore);
        expect(store.getState().bookmarks).toEqual([]);

        const land = holdJumps();
        await act(async () => {
          resolvePeek(null);
          await Promise.resolve();
        });
        await waitFor(() => expect(engine.displayed.at(-1)).toBe('OEBPS/chapter2.xhtml#section'));
        expect(store.getState().bookmarks).toEqual([]);

        await land(chapterTwo);
        await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
        const [saved] = store.getState().bookmarks;
        expect(saved?.anchor).toEqual({
          format: 'epub',
          cfiRange: FAR_CFI,
          chapterHref: 'OEBPS/chapter2.xhtml',
        });
        expect(saved?.label).toBe('Two · Page 1');
        expect(screen.getByTestId('toggle-bookmark-button')).toHaveAttribute(
          'aria-pressed',
          'true',
        );
      },
    );

    it('still cancels a pending peekLink lookup on non-bookmark pointer input', async () => {
      let resolvePeek: (text: string | null) => void = () => undefined;
      engine.peek = () =>
        new Promise<string | null>((resolve) => {
          resolvePeek = resolve;
        });

      await openAtChapterOne();
      const displayedBefore = engine.displayed.length;

      act(() => engine.emitInternalLink('OEBPS/chapter2.xhtml#section'));
      fireEvent.pointerDown(screen.getByTestId('sidebar-toggle'));
      await act(async () => {
        resolvePeek(null);
        await Promise.resolve();
      });
      expect(engine.displayed.length).toBe(displayedBefore);
    });

    it('applies a deferred bookmark to the origin page when peekLink opens a preview instead of jumping', async () => {
      let resolvePeek: (text: string | null) => void = () => undefined;
      engine.peek = () =>
        new Promise<string | null>((resolve) => {
          resolvePeek = resolve;
        });

      const { store } = await openAtChapterOne();
      const displayedBefore = engine.displayed.length;

      act(() =>
        engine.emitInternalLink('OEBPS/chapter2.xhtml#fn1', {
          noteref: true,
          rect: { top: 100, left: 100, bottom: 116, right: 108 },
        }),
      );
      pressShortcut();
      await act(async () => undefined);
      expect(store.getState().bookmarks).toEqual([]);

      await act(async () => {
        resolvePeek('A short footnote.');
        await Promise.resolve();
      });
      expect(await screen.findByTestId('link-peek')).toBeInTheDocument();
      expect(engine.displayed.length).toBe(displayedBefore);

      await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
      const [saved] = store.getState().bookmarks;
      expect(saved?.anchor).toEqual({
        format: 'epub',
        cfiRange: CFI,
        chapterHref: 'OEBPS/chapter1.xhtml',
      });
      expect(saved?.label).toBe('One · Page 1');
      expect(screen.getByTestId('toggle-bookmark-button')).toHaveAttribute('aria-pressed', 'true');
    });

    it('saves nothing before the book reports a location, never a placeholder', async () => {
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      expect(screen.getByTestId('toggle-bookmark-button')).toBeDisabled();
      expect(commandState('bookmarks.toggle').enabled).toBe(false);
      pressShortcut();
      await act(async () => undefined);
      expect(store.getState().bookmarks).toEqual([]);

      act(() => engine.emitLocation(chapterTwo));
      expect(screen.getByTestId('toggle-bookmark-button')).toBeEnabled();
      expect(commandState('bookmarks.toggle').enabled).toBe(true);
      pressShortcut();
      await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
      expect(store.getState().bookmarks[0]?.anchor).toEqual({
        format: 'epub',
        cfiRange: FAR_CFI,
        chapterHref: 'OEBPS/chapter2.xhtml',
      });
    });
  });

  describe('bookmarking during page turns, scrubs, and mode switches (#121)', () => {
    const chapterOnePageOne: EpubLocation = {
      cfi: CFI,
      href: 'OEBPS/chapter1.xhtml',
      page: 1,
      totalPages: 2,
      chapterIndex: 0,
      totalChapters: 2,
      bookProgress: 25,
    };
    const chapterOnePageTwo: EpubLocation = {
      cfi: 'epubcfi(/6/2!/4/8,/1:0,/1:12)',
      href: 'OEBPS/chapter1.xhtml',
      page: 2,
      totalPages: 2,
      chapterIndex: 0,
      totalChapters: 2,
      bookProgress: 50,
    };
    const chapterTwoPageOne: EpubLocation = {
      cfi: FAR_CFI,
      href: 'OEBPS/chapter2.xhtml',
      page: 1,
      totalPages: 2,
      chapterIndex: 1,
      totalChapters: 2,
      bookProgress: 75,
    };

    const pressShortcut = () =>
      act(() =>
        engine.emitKeyDown(
          new KeyboardEvent('keydown', { key: 'd', metaKey: true, cancelable: true }),
        ),
      );

    const openAtPageOne = async () => {
      const opened_ = await setup();
      render(<Harness store={opened_.store} documentId={opened_.documentId} />);
      await opened();
      act(() => engine.emitLocation(chapterOnePageOne));
      return opened_;
    };

    it('defers a bookmark toggle during an in-flight page turn until the turn settles', async () => {
      const { store } = await openAtPageOne();
      let releaseTurn = () => undefined as void;
      engine.turnPage.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            releaseTurn = () => {
              engine.emitLocation(chapterOnePageTwo);
              resolve(true);
            };
          }),
      );

      fireEvent.click(screen.getByTestId('page-turn-next'));
      pressShortcut();
      await act(async () => undefined);
      expect(store.getState().bookmarks).toEqual([]);

      await act(async () => {
        releaseTurn();
        await Promise.resolve();
      });

      await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
      expect(store.getState().bookmarks[0]?.anchor).toEqual({
        format: 'epub',
        cfiRange: chapterOnePageTwo.cfi,
        chapterHref: 'OEBPS/chapter1.xhtml',
      });
      expect(store.getState().bookmarks[0]?.label).toBe('One · Page 2');
    });

    it('defers a bookmark toggle during a committed scrub until the scrub settles', async () => {
      const { store } = await openAtPageOne();
      let releaseScrub = () => undefined as void;
      engine.next.mockImplementationOnce(
        () =>
          new Promise<undefined>((resolve) => {
            releaseScrub = () => {
              engine.emitLocation(chapterOnePageTwo);
              resolve(undefined);
            };
          }),
      );

      act(() => {
        for (let event = 0; event < 8; event += 1) {
          engine.emitWheel({ deltaX: 30, deltaY: 2, ctrlKey: false });
        }
      });
      await waitFor(() => expect(engine.scrubEnds).toEqual([1]), { timeout: 1000 });

      pressShortcut();
      await act(async () => undefined);
      expect(store.getState().bookmarks).toEqual([]);

      await act(async () => {
        releaseScrub();
        await Promise.resolve();
      });

      await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
      expect(store.getState().bookmarks[0]?.anchor).toEqual({
        format: 'epub',
        cfiRange: chapterOnePageTwo.cfi,
        chapterHref: 'OEBPS/chapter1.xhtml',
      });
    });

    it('does not flush a queued bookmark early when a page turn supersedes an in-flight display() jump', async () => {
      const { store } = await openAtPageOne();
      let releaseJump = () => undefined as void;
      engine.gate = new Promise<void>((resolve) => {
        releaseJump = resolve;
      });
      act(() => engine.emitInternalLink('OEBPS/chapter2.xhtml'));
      await waitFor(() => expect(engine.displayed.at(-1)).toBe('OEBPS/chapter2.xhtml'));

      pressShortcut();
      await act(async () => undefined);
      expect(store.getState().bookmarks).toEqual([]);

      let releaseTurn = () => undefined as void;
      engine.turnPage.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            releaseTurn = () => {
              engine.emitLocation(chapterOnePageTwo);
              resolve(true);
            };
          }),
      );
      fireEvent.click(screen.getByTestId('page-turn-next'));

      // The superseded display() jump resolves early while the page turn is still in flight.
      engine.gate = null;
      await act(async () => {
        releaseJump();
        await Promise.resolve();
      });
      expect(store.getState().bookmarks).toEqual([]);

      // Only after the superseding page turn settles is the bookmark recorded at its landing page.
      await act(async () => {
        releaseTurn();
        await Promise.resolve();
      });
      await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
      expect(store.getState().bookmarks[0]?.anchor).toEqual({
        format: 'epub',
        cfiRange: chapterOnePageTwo.cfi,
        chapterHref: 'OEBPS/chapter1.xhtml',
      });
    });

    it('does not flush a queued bookmark early when a reading-mode switch supersedes an in-flight display() jump', async () => {
      const { store } = await openAtPageOne();
      let releaseJump = () => undefined as void;
      engine.gate = new Promise<void>((resolve) => {
        releaseJump = resolve;
      });
      act(() => engine.emitInternalLink('OEBPS/chapter2.xhtml'));
      await waitFor(() => expect(engine.displayed.at(-1)).toBe('OEBPS/chapter2.xhtml'));

      pressShortcut();
      await act(async () => undefined);
      expect(store.getState().bookmarks).toEqual([]);

      let releaseMode = () => undefined as void;
      engine.setReadingMode.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseMode = () => {
              engine.emitLocation(chapterTwoPageOne);
              resolve();
            };
          }),
      );
      fireEvent.click(screen.getByRole('radio', { name: 'Scroll' }));

      // Superseded display() resolves early; bookmark must wait for setReadingMode to settle.
      engine.gate = null;
      await act(async () => {
        releaseJump();
        await Promise.resolve();
      });
      expect(store.getState().bookmarks).toEqual([]);

      await act(async () => {
        releaseMode();
        await Promise.resolve();
      });
      await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
      expect(store.getState().bookmarks[0]?.anchor).toEqual({
        format: 'epub',
        cfiRange: chapterTwoPageOne.cfi,
        chapterHref: 'OEBPS/chapter2.xhtml',
      });
    });

    it('defers a bookmark toggle during a cross-chapter seam turn until Chapter Two lands', async () => {
      const { store } = await openAtPageOne();
      let releaseSeam = () => undefined as void;
      engine.turnPage.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            releaseSeam = () => {
              engine.emitLocation(chapterTwoPageOne);
              resolve(true);
            };
          }),
      );

      fireEvent.click(screen.getByTestId('page-turn-next'));
      pressShortcut();
      await act(async () => undefined);
      expect(store.getState().bookmarks).toEqual([]);

      await act(async () => {
        releaseSeam();
        await Promise.resolve();
      });

      await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
      expect(store.getState().bookmarks[0]?.anchor).toEqual({
        format: 'epub',
        cfiRange: chapterTwoPageOne.cfi,
        chapterHref: 'OEBPS/chapter2.xhtml',
      });
      expect(store.getState().bookmarks[0]?.label).toBe('Two · Page 1');
    });

    it('holds a queued bookmark across scrub start and cancelled spring-back when scrub supersedes display()', async () => {
      const { store } = await openAtPageOne();
      let releaseJump = () => undefined as void;
      engine.gate = new Promise<void>((resolve) => {
        releaseJump = resolve;
      });
      act(() => engine.emitInternalLink('OEBPS/chapter2.xhtml'));
      await waitFor(() => expect(engine.displayed.at(-1)).toBe('OEBPS/chapter2.xhtml'));

      pressShortcut();
      await act(async () => undefined);
      expect(store.getState().bookmarks).toEqual([]);

      // Start an uncommitted backward scrub at the book's start (rubber-bands and springs back to null).
      engine.inPlace = false;
      act(() => {
        for (let event = 0; event < 8; event += 1) {
          engine.emitWheel({ deltaX: -30, deltaY: 2, ctrlKey: false });
        }
      });
      expect(engine.scrubs.length).toBeGreaterThan(0);

      // The superseded display() settles while the scrub is still active; bookmark must wait.
      engine.gate = null;
      await act(async () => {
        releaseJump();
        await Promise.resolve();
      });
      expect(store.getState().bookmarks).toEqual([]);

      // Once the idle wheel gesture ends with `null` (spring-back), the bookmark lands on page 1.
      await waitFor(() => expect(engine.scrubEnds).toEqual([null]), { timeout: 1000 });
      await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
      expect(store.getState().bookmarks[0]?.anchor).toEqual({
        format: 'epub',
        cfiRange: chapterOnePageOne.cfi,
        chapterHref: 'OEBPS/chapter1.xhtml',
      });
    });

    it('does not flush a queued bookmark early when display() supersedes an in-flight page turn', async () => {
      const { store } = await openAtPageOne();
      let releaseTurn = () => undefined as void;
      engine.turnPage.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            releaseTurn = () => resolve(false);
          }),
      );
      fireEvent.click(screen.getByTestId('page-turn-next'));
      pressShortcut();

      let releaseJump = () => undefined as void;
      engine.gate = new Promise<void>((resolve) => {
        releaseJump = resolve;
      });
      act(() => engine.emitInternalLink('OEBPS/chapter2.xhtml'));
      await waitFor(() => expect(engine.displayed.at(-1)).toBe('OEBPS/chapter2.xhtml'));

      // Superseded page turn resolves early while display() is still in flight.
      await act(async () => {
        releaseTurn();
        await Promise.resolve();
      });
      expect(store.getState().bookmarks).toEqual([]);

      // Only once display() reports Chapter Two and settles is the bookmark created.
      act(() => engine.emitLocation(chapterTwoPageOne));
      engine.gate = null;
      await act(async () => {
        releaseJump();
        await Promise.resolve();
      });
      await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
      expect(store.getState().bookmarks[0]?.anchor).toEqual({
        format: 'epub',
        cfiRange: chapterTwoPageOne.cfi,
        chapterHref: 'OEBPS/chapter2.xhtml',
      });
    });

    it('applies a queued bookmark on the resting page when a turn rejects or is a boundary no-op', async () => {
      const { store } = await openAtPageOne();

      // 1. Rejected turn still decrements navigationsInFlight and bookmarks the resting page.
      let rejectTurn: (reason?: unknown) => void = () => undefined;
      engine.turnPage.mockImplementationOnce(
        () =>
          new Promise<boolean>((_resolve, reject) => {
            rejectTurn = reject;
          }),
      );
      fireEvent.click(screen.getByTestId('page-turn-next'));
      pressShortcut();
      expect(store.getState().bookmarks).toEqual([]);

      await act(async () => {
        rejectTurn(new Error('chapter load failed'));
        await Promise.resolve();
      });
      await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
      expect(store.getState().bookmarks[0]?.anchor).toEqual({
        format: 'epub',
        cfiRange: chapterOnePageOne.cfi,
        chapterHref: 'OEBPS/chapter1.xhtml',
      });

      // 2. Boundary no-op turn (returns false, no location change) toggles off cleanly.
      let releaseNoop = () => undefined as void;
      engine.turnPage.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            releaseNoop = () => resolve(false);
          }),
      );
      fireEvent.click(screen.getByTestId('page-turn-previous'));
      pressShortcut();
      await act(async () => {
        releaseNoop();
        await Promise.resolve();
      });
      await waitFor(() => expect(store.getState().bookmarks).toEqual([]));
    });

    it('drops a queued bookmark on unmount and does not leak it when a stale turn resolves later', async () => {
      const opened_ = await setup();
      const { unmount } = render(<Harness store={opened_.store} documentId={opened_.documentId} />);
      await opened();
      act(() => engine.emitLocation(chapterOnePageOne));

      let releaseTurn = () => undefined as void;
      engine.turnPage.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            releaseTurn = () => resolve(true);
          }),
      );
      fireEvent.click(screen.getByTestId('page-turn-next'));
      pressShortcut();

      unmount();
      await act(async () => {
        releaseTurn();
        await Promise.resolve();
      });
      expect(opened_.store.getState().bookmarks).toEqual([]);
    });

    it('clears a queued bookmark on document switch so a stale turn cannot bookmark the new document', async () => {
      const backend = createMemoryBackend({
        library: {
          '/books/first.epub': new Uint8Array([1, 2, 3]),
          '/books/second.epub': new Uint8Array([4, 5, 6]),
        },
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const firstId = store.getState().activeDocumentId!;
      await store.getState().openDocument();
      const secondId = store.getState().activeDocumentId!;
      expect(secondId).not.toBe(firstId);

      const { rerender } = render(<Harness store={store} documentId={firstId} />);
      await opened();
      act(() => engine.emitLocation(chapterOnePageOne));

      let releaseOldTurn = () => undefined as void;
      engine.turnPage.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            releaseOldTurn = () => resolve(true);
          }),
      );
      fireEvent.click(screen.getByTestId('page-turn-next'));
      pressShortcut();
      expect(store.getState().bookmarks).toEqual([]);

      // Switch to second document before the first document's turn settles.
      rerender(<Harness store={store} documentId={secondId} />);
      await waitFor(() => expect(engine.destroyed).toBeGreaterThanOrEqual(1));
      act(() => engine.emitLocation(chapterTwoPageOne));

      await act(async () => {
        releaseOldTurn();
        await Promise.resolve();
      });
      expect(store.getState().bookmarks).toEqual([]);
    });

    it('defers a bookmark toggled mid-scrub (after beginScrub/scrubTo, before endScrub) until commit lands (#121)', async () => {
      const { store } = await openAtPageOne();
      const area = screen.getByTestId('epub-host').parentElement?.parentElement;
      const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        top: 0,
        right: 800,
        bottom: 600,
        left: 0,
        toJSON: () => ({}),
      });
      expect(area).toBeTruthy();
      try {
        let releaseCommit = () => undefined as void;
        engine.next.mockImplementationOnce(
          () =>
            new Promise<undefined>((resolve) => {
              releaseCommit = () => {
                engine.emitLocation(chapterOnePageTwo);
                resolve(undefined);
              };
            }),
        );

        // Start scrubbing and move (240px < 800px surfaceWidth), before idle endScrub fires.
        act(() => {
          for (let event = 0; event < 8; event += 1) {
            engine.emitWheel({ deltaX: 30, deltaY: 2, ctrlKey: false });
          }
        });
        expect(engine.scrubs.length).toBeGreaterThan(0);
        expect(engine.scrubEnds).toEqual([]);

        // Toggle bookmark mid-scrub (before endScrub is even called).
        pressShortcut();
        await act(async () => undefined);
        expect(store.getState().bookmarks).toEqual([]);

        // Wait for gesture idle -> endScrub(1) starts -> still waiting for releaseCommit.
        await waitFor(() => expect(engine.scrubEnds).toEqual([1]), { timeout: 1000 });
        expect(store.getState().bookmarks).toEqual([]);

        await act(async () => {
          releaseCommit();
          await Promise.resolve();
        });
        await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
        expect(store.getState().bookmarks[0]?.anchor).toEqual({
          format: 'epub',
          cfiRange: chapterOnePageTwo.cfi,
          chapterHref: 'OEBPS/chapter1.xhtml',
        });
      } finally {
        rectSpy.mockRestore();
      }
    });

    it('releases scrub tracking cleanly when switching to scroll mode mid-scrub (#121)', async () => {
      const { store } = await openAtPageOne();
      const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        top: 0,
        right: 800,
        bottom: 600,
        left: 0,
        toJSON: () => ({}),
      });
      try {
        act(() => {
          for (let event = 0; event < 8; event += 1) {
            engine.emitWheel({ deltaX: 30, deltaY: 2, ctrlKey: false });
          }
        });
        expect(engine.scrubs.length).toBeGreaterThan(0);
        expect(engine.scrubEnds).toEqual([]);

        pressShortcut();
        // Switching to Scroll disables paged gestures mid-scrub; tracking must settle to 0.
        fireEvent.click(screen.getByRole('radio', { name: 'Scroll' }));
        await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
        expect(store.getState().bookmarks[0]?.anchor).toEqual({
          format: 'epub',
          cfiRange: chapterOnePageOne.cfi,
          chapterHref: 'OEBPS/chapter1.xhtml',
        });
      } finally {
        rectSpy.mockRestore();
      }
    });

    it.each([
      ['target page has no bookmark', false],
      ['target page already has a bookmark', true],
    ])(
      'cancels a queued bookmark when a second toggle fires after navigation settles but before the flush effect runs (%s) (#121)',
      async (_label, targetAlreadyBookmarked) => {
        const { store, documentId } = await openAtPageOne();
        if (targetAlreadyBookmarked) {
          await store.getState().toggleBookmark(
            documentId,
            {
              format: 'epub',
              cfiRange: chapterTwoPageOne.cfi,
              chapterHref: chapterTwoPageOne.href,
            },
            'Two · Page 1',
          );
          await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
        }

        let releaseTurn = () => undefined as void;
        engine.turnPage.mockImplementationOnce(
          () =>
            new Promise<boolean>((resolve) => {
              releaseTurn = () => {
                engine.emitLocation(chapterTwoPageOne);
                resolve(true);
              };
            }),
        );

        fireEvent.click(screen.getByTestId('page-turn-next'));
        // 1. First toggle while navigation is in flight -> queues bookmarkToggleQueued.
        pressShortcut();
        expect(store.getState().bookmarks).toHaveLength(targetAlreadyBookmarked ? 1 : 0);

        // 2. Navigation Promise resolves (navigationsInFlight -> 0), then BEFORE React runs
        //    the flush effect, a second toggle fires in the same microtask turn.
        await act(async () => {
          releaseTurn();
          await Promise.resolve();
          await Promise.resolve();
          engine.emitKeyDown(
            new KeyboardEvent('keydown', { key: 'd', metaKey: true, cancelable: true }),
          );
        });
        await act(async () => undefined);

        // 3. Both toggles must cancel out cleanly in both initial states.
        if (targetAlreadyBookmarked) {
          expect(store.getState().bookmarks).toHaveLength(1);
          expect(store.getState().bookmarks[0]?.anchor).toEqual({
            format: 'epub',
            cfiRange: chapterTwoPageOne.cfi,
            chapterHref: chapterTwoPageOne.href,
          });
        } else {
          expect(store.getState().bookmarks).toEqual([]);
        }
      },
    );
  });

  it('creates, lists, jumps to, edits, deletes, and undoes independent highlights and notes without creating MindMap cards', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await opened();

    select(CFI, 'quick brown fox');
    // The selection popover offers the colors; choosing one highlights at once.
    const popover = await screen.findByTestId('selection-popover');
    expect(popover).toHaveAttribute('data-popover-mode', 'create');
    fireEvent.click(screen.getByRole('button', { name: 'Pink highlight' }));

    await waitFor(() => expect(store.getState().annotations).toHaveLength(1));
    expect(store.getState().cards).toEqual([]);
    expect(engine.noted.size).toBe(0);
    expect(store.getState().nodes).toEqual([]);
    const annotationId = store.getState().annotations[0]?.id as string;
    expect(store.getState().annotations[0]?.color).toBe('#f9a8d4');
    expect(engine.highlighted.get(annotationId)).toBe(CFI);
    await waitFor(() => expect(screen.queryByTestId('selection-popover')).toBeNull());

    // Clicking the mark reopens the popover to restyle it as an underline.
    act(() => engine.emitMarkClick(annotationId, null));
    expect(await screen.findByTestId('selection-popover')).toHaveAttribute(
      'data-popover-mode',
      'edit',
    );
    expect(screen.getByRole('button', { name: 'Pink highlight' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Underline' }));
    await waitFor(() => expect(store.getState().annotations[0]?.style).toBe('underline'));
    await waitFor(() => expect(engine.highlightStyles.get(annotationId)).toBe('underline'));
    // A press in the page puts the popover away.
    act(() => engine.emitPointer(true));
    await waitFor(() => expect(screen.queryByTestId('selection-popover')).toBeNull());
    act(() => engine.emitPointer(false));

    fireEvent.keyDown(window, { key: '4', code: 'Digit4', altKey: true, metaKey: true });
    expect(await screen.findByTestId('annotation-item')).toHaveTextContent('quick brown fox');
    // Grouped under the chapter's TOC title.
    expect(screen.getByTestId('annotation-group')).toHaveTextContent('One');

    fireEvent.click(screen.getByTestId('annotation-edit-button'));
    const noteInput = screen.getByTestId('annotation-note-input');
    fireEvent.change(noteInput, { target: { value: 'EPUB chapter note' } });
    fireEvent.blur(noteInput);
    await waitFor(() => expect(store.getState().annotations[0]?.note).toBe('EPUB chapter note'));
    // A note repaints the mark with its marker.
    await waitFor(() => expect(engine.noted.has(annotationId)).toBe(true));
    // The row names the chapter, never its file.
    expect(screen.getByTestId('annotation-location')).toHaveTextContent('One');
    expect(screen.getByTestId('annotation-item')).not.toHaveTextContent('chapter1.xhtml');

    fireEvent.click(screen.getByTestId('annotation-jump-button'));
    await waitFor(() => expect(engine.displayed.at(-1)).toBe(CFI));

    fireEvent.click(screen.getByTestId('annotation-delete-button'));
    await waitFor(() => expect(store.getState().annotations).toHaveLength(0));
    expect(engine.removed).toContain(CFI);

    fireEvent.click(await screen.findByTestId('undo-delete-annotation-button'));
    await waitFor(() => expect(store.getState().annotations).toHaveLength(1));
    expect(store.getState().annotations[0]?.note).toBe('EPUB chapter note');
  });

  it('lists highlights in one chapter by CFI, not by when they were made', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await opened();

    const LATER_CFI = 'epubcfi(/6/2!/4/8,/1:0,/1:5)';
    select(LATER_CFI, 'lazy dog');
    fireEvent.click(await screen.findByRole('button', { name: 'Yellow highlight' }));
    await waitFor(() => expect(store.getState().annotations).toHaveLength(1));
    select(CFI, 'quick brown fox');
    fireEvent.click(await screen.findByRole('button', { name: 'Yellow highlight' }));
    await waitFor(() => expect(store.getState().annotations).toHaveLength(2));

    fireEvent.keyDown(window, { key: '4', code: 'Digit4', altKey: true, metaKey: true });
    await screen.findAllByTestId('annotation-item');
    expect(screen.getAllByTestId('annotation-excerpt').map((e) => e.textContent)).toEqual([
      'quick brown fox',
      'lazy dog',
    ]);
    expect(screen.getAllByTestId('annotation-group')).toHaveLength(1);
  });

  it('takes Esc from inside a chapter: note, then popover, then Find (#45)', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await opened();
    const frameEscape = () => {
      const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
      act(() => engine.emitKeyDown(event));
      return event;
    };

    fireEvent.change(screen.getByTestId('search-input'), { target: { value: 'fox' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 2'));
    select();
    fireEvent.click(await screen.findByTestId('popover-note'));
    expect(screen.getByTestId('popover-note')).toHaveAttribute('aria-pressed', 'true');
    // A click back into the chapter moves focus into its frame, out of this document.
    act(() => (document.activeElement as HTMLElement | null)?.blur());

    expect(frameEscape().defaultPrevented).toBe(true);
    expect(screen.getByTestId('popover-note')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('selection-popover')).toBeInTheDocument();

    frameEscape();
    expect(screen.queryByTestId('selection-popover')).toBeNull();
    expect(screen.getByTestId('search-input')).toHaveValue('fox');

    frameEscape();
    expect(screen.getByTestId('search-input')).toHaveValue('');
    // Nothing left to close here: the key goes on to the app (focus mode, if on).
    expect(frameEscape().defaultPrevented).toBe(false);
  });

  it('keeps the toolbar band as the top margin of a paged book in focus mode (#45)', async () => {
    const { store, documentId } = await setup();
    const { rerender } = render(<Harness store={store} documentId={documentId} />);
    await opened();
    const pageArea = () => screen.getByTestId('epub-page-area');
    expect(pageArea().style.paddingTop).toBe('');

    rerender(<Harness store={store} documentId={documentId} chromeHidden />);
    expect(pageArea().style.paddingTop).toBe('48px');
    expect(pageArea()).toHaveAttribute('data-toolbar-margin', 'true');

    fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
    await waitFor(() =>
      expect(screen.getByTestId('epub-viewer')).toHaveAttribute('data-reading-mode', 'paged'),
    );
    expect(pageArea().style.paddingTop).toBe('48px');

    // Scrolled text moves out from under the toolbar by itself.
    fireEvent.click(screen.getByRole('radio', { name: 'Scroll' }));
    await waitFor(() =>
      expect(screen.getByTestId('epub-viewer')).toHaveAttribute('data-reading-mode', 'scroll'),
    );
    expect(pageArea().style.paddingTop).toBe('');
  });

  it('lets a missed-jump notice be closed, and keeps it off the page in focus mode', async () => {
    const { store, documentId } = await setup();
    const { rerender } = render(<Harness store={store} documentId={documentId} />);
    await opened();
    engine.failCfi = FAR_CFI;
    act(() =>
      store.setState({
        jumpRequest: {
          nonce: 6,
          documentId,
          annotationId: 'gone',
          anchor: { format: 'epub', cfiRange: FAR_CFI, chapterHref: 'gone.xhtml' },
        },
      }),
    );
    expect(await screen.findByText(/could not be found/)).toBeInTheDocument();

    rerender(<Harness store={store} documentId={documentId} chromeHidden />);
    expect(screen.queryByText(/could not be found/)).toBeNull();
    rerender(<Harness store={store} documentId={documentId} />);
    expect(screen.getByText(/could not be found/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close notice' }));
    expect(screen.queryByText(/could not be found/)).toBeNull();
  });

  describe('with chapters of uneven length (#52)', () => {
    const twoChapters = engine.chapters;
    /** Two short front-matter files, then chapters of 7,800 and 4,940 characters. */
    const COUNTS = [130, 130, 7800, 4940].map((characters) => ({ characters, cjk: 0 }));
    const ONE_CFI = 'epubcfi(/6/6!/4/2,/1:0,/1:5)';

    beforeEach(() => {
      engine.chapters = [
        { href: 'OEBPS/title.xhtml', label: 'Title', text: 'Uneven', cfi: 'epubcfi(/6/2!/4/2)' },
        { href: 'OEBPS/copyright.xhtml', label: 'Copyright', text: 'C', cfi: 'epubcfi(/6/4!/4/2)' },
        { href: 'OEBPS/one.xhtml', label: 'One', text: 'One', cfi: ONE_CFI },
        { href: 'OEBPS/two.xhtml', label: 'Two', text: 'Two', cfi: 'epubcfi(/6/8!/4/2)' },
      ];
      engine.toc = engine.chapters.map((chapter, index) => ({
        id: `toc-${index}`,
        label: chapter.label,
        href: chapter.href,
        children: [],
      }));
    });

    afterEach(() => {
      engine.chapters = twoChapters;
      engine.isFixedLayout = false;
    });

    /** The first page of three in chapter One, by spine file 58% of the way in. */
    const onFirstPageOfOne = () =>
      act(() =>
        engine.emitLocation({
          cfi: ONE_CFI,
          href: 'OEBPS/one.xhtml',
          page: 1,
          totalPages: 3,
          chapterIndex: 2,
          totalChapters: 4,
          bookProgress: 58,
          fraction: 0.5,
          chapterStart: 0,
          chapterEnd: 1 / 3,
        }),
      );

    const tickPositions = () =>
      screen.getAllByTestId('progress-scrubber-tick').map((tick) => parseFloat(tick.style.left));

    it('weighs the percentage, scrubber, and ticks by text once the book is measured', async () => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const displayedWhenMeasuring: number[] = [];
      engine.measure = vi.fn(async (index: number) => {
        displayedWhenMeasuring.push(engine.displayed.length);
        if (index === 3) await gate;
        return COUNTS[index] ?? null;
      });
      const { backend, store, documentId } = await setup();
      const update = vi.spyOn(backend, 'updateDocumentCursor');
      render(<Harness store={store} documentId={documentId} />);
      await opened();
      onFirstPageOfOne();

      // Until the pass finishes, every file is an equal share, as before.
      const slider = screen.getByRole('slider', { name: 'Reading position' });
      expect(slider).toHaveAttribute('aria-valuetext', 'Chapter 3 of 4, 58%');
      expect(tickPositions()).toEqual([25, 50, 75]);
      await waitFor(() => expect(engine.measure).toHaveBeenCalledTimes(4));
      // Measuring starts behind the first page, never before it.
      expect(Math.min(...displayedWhenMeasuring)).toBeGreaterThan(0);

      release();
      // (260 + 7,800 / 3) of 13,000 characters lie behind the end of this page.
      await waitFor(() => expect(slider).toHaveAttribute('aria-valuetext', 'Chapter 3 of 4, 22%'));
      expect(slider).toHaveAttribute('aria-valuenow', '2');
      const ticks = tickPositions();
      expect(ticks).toHaveLength(3);
      expect(ticks[0]).toBeCloseTo(1);
      expect(ticks[1]).toBeCloseTo(2);
      expect(ticks[2]).toBeCloseTo(62);

      // Halfway along the scrubber is 6,500 characters in: most of the way through One.
      vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 20));
      fireEvent.pointerMove(slider, { clientX: 100 });
      expect(screen.getByTestId('progress-scrubber-tooltip')).toHaveTextContent('One · 50%');
      fireEvent.pointerDown(slider, { clientX: 100, button: 0, pointerId: 1 });
      fireEvent.pointerUp(slider, { clientX: 100, button: 0, pointerId: 1 });
      await waitFor(() => expect(engine.displayedFractions).toHaveLength(1));
      const [index, within] = engine.displayedFractions[0] ?? [];
      expect(index).toBe(2);
      expect(within).toBeCloseTo(6240 / 7800);

      // The saved position gains the measured percentage, for the Recent list.
      await waitFor(() =>
        expect(update).toHaveBeenLastCalledWith(
          documentId,
          { format: 'epub', cfiRange: ONE_CFI, chapterHref: 'OEBPS/one.xhtml' },
          0.22,
        ),
      );
      expect(store.getState().documents.find((doc) => doc.id === documentId)?.lastProgress).toBe(
        0.22,
      );
    });

    it('offers the minutes left in the chapter once the chapter is measured', async () => {
      engine.measure = vi.fn(async (index: number) => COUNTS[index] ?? null);
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await opened();
      onFirstPageOfOne();

      const readout = screen.getByTestId('reader-footer-readout');
      expect(readout).toHaveTextContent('2 pages left in chapter');
      // Not offered before the text is measured: pages left goes straight to the page number.
      fireEvent.click(readout);
      expect(readout).toHaveAttribute('data-readout', 'position');
      fireEvent.click(readout);
      fireEvent.click(readout);
      expect(readout).toHaveAttribute('data-readout', 'remaining');

      await waitFor(() => expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '2'));
      fireEvent.click(readout);
      // Two thirds of 7,800 characters at 1,300 a minute.
      expect(readout).toHaveAttribute('data-readout', 'minutes');
      expect(readout).toHaveTextContent('About 4 minutes left in chapter');
    });

    it('stops measuring when the book closes', async () => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      engine.measure = vi.fn(async (index: number) => {
        await gate;
        return COUNTS[index] ?? null;
      });
      const { store, documentId } = await setup();
      const view = render(<Harness store={store} documentId={documentId} />);
      await opened();
      await waitFor(() => expect(engine.measure).toHaveBeenCalledOnce());
      view.unmount();
      release();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(engine.measure).toHaveBeenCalledOnce();
    });

    it('leaves a fixed-layout book in equal shares: a page per file', async () => {
      engine.isFixedLayout = true;
      engine.measure = vi.fn(async (index: number) => COUNTS[index] ?? null);
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await opened();
      onFirstPageOfOne();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(engine.measure).not.toHaveBeenCalled();
      expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext', 'Chapter 3 of 4, 58%');
    });

    it('reopens a measured book by text at once, without measuring it again', async () => {
      engine.measure = vi.fn(async (index: number) => COUNTS[index] ?? null);
      const { store, documentId } = await setup();
      const first = render(<Harness store={store} documentId={documentId} />);
      await opened();
      onFirstPageOfOne();
      const slider = () => screen.getByRole('slider', { name: 'Reading position' });
      await waitFor(() =>
        expect(slider()).toHaveAttribute('aria-valuetext', 'Chapter 3 of 4, 22%'),
      );
      expect(engine.measure).toHaveBeenCalledTimes(4);
      first.unmount();

      render(<Harness store={store} documentId={documentId} />);
      await opened();
      onFirstPageOfOne();
      // No by-file 58% first: the weights come from the last open.
      expect(slider()).toHaveAttribute('aria-valuetext', 'Chapter 3 of 4, 22%');
      expect(engine.measure).toHaveBeenCalledTimes(4);
    });

    it('measures again when the cached weights do not fit the book', async () => {
      engine.measure = vi.fn(async (index: number) => COUNTS[index] ?? null);
      const { store, documentId } = await setup();
      const fileHash = store.getState().documents.find((doc) => doc.id === documentId)?.fileHash;
      window.localStorage.setItem(
        'synapseread.epubTextWeights.v1',
        JSON.stringify({ [fileHash ?? '']: { at: 1, rules: 1, sections: [[5, 0]] } }),
      );
      render(<Harness store={store} documentId={documentId} />);
      await opened();
      await waitFor(() => expect(engine.measure).toHaveBeenCalledTimes(4));
    });

    it('keeps the saved percentage when the reader moves before measuring finishes', async () => {
      engine.measure = vi.fn(() => new Promise<null>(() => undefined));
      const { backend, store, documentId } = await setup();
      store
        .getState()
        .reportCursor(
          documentId,
          { format: 'epub', cfiRange: ONE_CFI, chapterHref: 'OEBPS/one.xhtml' },
          0.37,
        );
      const update = vi.spyOn(backend, 'updateDocumentCursor');
      const view = render(<Harness store={store} documentId={documentId} />);
      await opened();
      act(() =>
        engine.emitLocation({
          cfi: 'epubcfi(/6/8!/4/2)',
          href: 'OEBPS/two.xhtml',
          chapterIndex: 3,
          totalChapters: 4,
        }),
      );
      view.unmount();

      expect(update).toHaveBeenLastCalledWith(
        documentId,
        expect.objectContaining({ cfiRange: 'epubcfi(/6/8!/4/2)' }),
        0.37,
      );
      expect(store.getState().documents.find((doc) => doc.id === documentId)?.lastProgress).toBe(
        0.37,
      );
    });
  });

  it('shows why a book could not open', async () => {
    const backend = createMemoryBackend({
      library: {
        '/books/book.epub': async () => {
          throw { code: 'io', message: 'file is gone' };
        },
      },
    });
    const store = createStudySyncStore(backend);
    await store.getState().initialize();
    await store.getState().openDocument();
    render(<Harness store={store} documentId={store.getState().activeDocumentId as string} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('file is gone');
  });

  describe('code block overlay (#104)', () => {
    const hoverBlock = (overrides: Partial<EpubCodeBlockHover> = {}): EpubCodeBlockHover => ({
      id: 'code-1',
      rect: { top: 200, left: 100, right: 600, bottom: 320 },
      getText: () => '  const a = 1;\n\treturn a;',
      ...overrides,
    });

    it('copies from the action pill, expands the modal viewer, gates page-turn commands, and closes on Esc', async () => {
      const writeText = vi.fn(async () => undefined);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      });
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      act(() => engine.emitCodeBlockHover(hoverBlock()));
      expect(screen.getByTestId('epub-code-action-pill')).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByTestId('epub-code-copy'));
      });
      expect(writeText).toHaveBeenCalledWith('  const a = 1;\n\treturn a;');
      expect(screen.getByTestId('epub-code-copy')).toHaveTextContent('Copied');

      fireEvent.click(screen.getByTestId('epub-code-expand'));
      expect(screen.queryByTestId('epub-code-action-pill')).toBeNull();
      expect(screen.getByTestId('epub-code-dialog')).toBeInTheDocument();
      expect(screen.getByTestId('epub-code-dialog-scroll')).toHaveFocus();
      expect(screen.getByTestId('epub-code-dialog-pre').textContent).toBe(
        '  const a = 1;\n\treturn a;',
      );

      // Page-turn commands (arrows, Space, Home/End, and iframe keys) are disabled while expanded.
      const nextCalls = engine.next.mock.calls.length;
      const prevCalls = engine.previous.mock.calls.length;
      const fractionCalls = engine.displayedFractions.length;
      fireEvent.keyDown(window, { key: 'ArrowRight' });
      fireEvent.keyDown(window, { key: 'ArrowLeft' });
      fireEvent.keyDown(window, { key: ' ' });
      fireEvent.keyDown(window, { key: 'Home' });
      fireEvent.keyDown(window, { key: 'End' });
      act(() => engine.emitKeyDown(new KeyboardEvent('keydown', { key: 'ArrowRight' })));
      expect(engine.next).toHaveBeenCalledTimes(nextCalls);
      expect(engine.previous).toHaveBeenCalledTimes(prevCalls);
      expect(engine.displayedFractions).toHaveLength(fractionCalls);

      // Esc from chapter frame closes the expanded dialog before Find/popover and returns focus to host.
      fireEvent.change(screen.getByTestId('search-input'), { target: { value: 'fox' } });
      const esc = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
      act(() => engine.emitKeyDown(esc));
      expect(esc.defaultPrevented).toBe(true);
      expect(screen.queryByTestId('epub-code-dialog')).toBeNull();
      expect(screen.getByTestId('search-input')).toHaveValue('fox');
      expect(screen.getByTestId('epub-host')).toHaveFocus();

      // Page-turn commands work again after closing.
      fireEvent.keyDown(window, { key: 'ArrowRight' });
      expect(engine.next).toHaveBeenCalledTimes(nextCalls + 1);

      // Font size and theme preferences propagate into the expanded dialog.
      await act(async () =>
        store.getState().updateReadingPreferences({ fontSize: 160, theme: 'dark' }),
      );
      act(() => engine.emitCodeBlockHover(hoverBlock({ id: 'code-themed' })));
      fireEvent.click(screen.getByTestId('epub-code-expand'));
      const pre = screen.getByTestId('epub-code-dialog-pre');
      expect(Number.parseFloat(pre.style.fontSize)).toBeCloseTo((0.92 * 160) / 100, 3);
      expect(screen.getByTestId('epub-code-dialog-scroll').style.backgroundColor).toBe(
        'rgb(24, 24, 27)',
      );
    });

    it('suppresses the pill on selection/linkPeek, invalidates on relocation, and closes dialog on tab switch or jump', async () => {
      engine.peek = async () => 'Footnote text.';
      const { store, documentId } = await setup();
      const view = render(<Harness store={store} documentId={documentId} />);
      await opened();

      // Suppresses when selection popover is active.
      act(() => engine.emitCodeBlockHover(hoverBlock()));
      expect(screen.getByTestId('epub-code-action-pill')).toBeInTheDocument();
      select();
      expect(await screen.findByTestId('selection-popover')).toBeInTheDocument();
      expect(screen.queryByTestId('epub-code-action-pill')).toBeNull();

      act(() => engine.emitSelection(null));
      await waitFor(() => expect(screen.queryByTestId('selection-popover')).toBeNull());

      // Suppresses when LinkPeek is open.
      act(() => engine.emitCodeBlockHover(hoverBlock({ id: 'code-2' })));
      expect(screen.getByTestId('epub-code-action-pill')).toBeInTheDocument();
      act(() =>
        engine.emitInternalLink('OEBPS/notes.xhtml#fn1', {
          noteref: true,
          rect: { top: 100, left: 100, bottom: 116, right: 108 },
        }),
      );
      await screen.findByTestId('link-peek');
      expect(screen.queryByTestId('epub-code-action-pill')).toBeNull();
      act(() => engine.emitPointer(true));
      act(() => engine.emitPointer(false));
      expect(screen.queryByTestId('link-peek')).toBeNull();

      // Relocation clears pill immediately without waiting for leave grace.
      act(() => engine.emitCodeBlockHover(hoverBlock({ id: 'code-3' })));
      expect(screen.getByTestId('epub-code-action-pill')).toBeInTheDocument();
      act(() => engine.emitLocation({ cfi: FAR_CFI, href: 'OEBPS/chapter2.xhtml' }));
      expect(screen.queryByTestId('epub-code-action-pill')).toBeNull();

      // Inactive tab ignores hover and closes an open expanded dialog.
      act(() => engine.emitCodeBlockHover(hoverBlock({ id: 'code-4' })));
      fireEvent.click(screen.getByTestId('epub-code-expand'));
      expect(screen.getByTestId('epub-code-dialog')).toBeInTheDocument();

      view.rerender(<Harness store={store} documentId={documentId} isActive={false} />);
      expect(screen.queryByTestId('epub-code-dialog')).toBeNull();
      act(() => engine.emitCodeBlockHover(hoverBlock({ id: 'code-5' })));
      expect(screen.queryByTestId('epub-code-action-pill')).toBeNull();

      // Jump request closes an open expanded dialog.
      view.rerender(<Harness store={store} documentId={documentId} isActive />);
      act(() => engine.emitCodeBlockHover(hoverBlock({ id: 'code-6' })));
      fireEvent.click(screen.getByTestId('epub-code-expand'));
      expect(screen.getByTestId('epub-code-dialog')).toBeInTheDocument();
      act(() =>
        store.setState({
          jumpRequest: {
            nonce: 99,
            documentId,
            annotationId: 'ann-1',
            anchor: { format: 'epub', cfiRange: FAR_CFI, chapterHref: 'OEBPS/chapter2.xhtml' },
          },
        }),
      );
      expect(screen.queryByTestId('epub-code-dialog')).toBeNull();
    });

    it('keeps Copy label when clipboard write and execCommand fallback both fail', async () => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: vi.fn(async () => Promise.reject(new Error('denied'))) },
      });
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        value: vi.fn(() => false),
      });

      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      act(() => engine.emitCodeBlockHover(hoverBlock()));
      const pillCopy = screen.getByTestId('epub-code-copy');
      await act(async () => {
        fireEvent.click(pillCopy);
      });
      expect(pillCopy).toHaveTextContent('Copy');

      fireEvent.click(screen.getByTestId('epub-code-expand'));
      const dialogCopy = screen.getByTestId('epub-code-dialog-copy');
      await act(async () => {
        fireEvent.click(dialogCopy);
      });
      expect(dialogCopy).toHaveTextContent('Copy');
    });
  });

  describe('scroll-mode fade, paginated vertical wheel, and consecutive clicks (#103, #106, #107)', () => {
    it('plays fade only on moved explicit page turns in scroll mode and preserves paginated transitions (#103)', async () => {
      const originalAnimate = HTMLElement.prototype.animate;
      const animateSpy = vi.fn<HTMLElement['animate']>(
        () => ({ id: '', cancel: vi.fn() }) as unknown as Animation,
      );
      HTMLElement.prototype.animate = animateSpy;

      try {
        const { store, documentId } = await setup();
        await act(async () => {
          await store.getState().updateReadingPreferences({ pageTransition: 'curl' });
        });
        render(<Harness store={store} documentId={documentId} />);
        await opened();

        act(() =>
          engine.emitLocation({
            cfi: CFI,
            href: 'OEBPS/chapter1.xhtml',
            page: 1,
            totalPages: 2,
            chapterIndex: 0,
            totalChapters: 2,
            bookProgress: 25,
            fraction: 0.25,
          }),
        );

        // Switch to Scroll mode: Appearance popover offers only None/Fade, resolving curl -> fade.
        fireEvent.click(screen.getByRole('radio', { name: 'Scroll' }));
        expect(screen.getByTestId('epub-viewer')).toHaveAttribute('data-reading-mode', 'scroll');

        fireEvent.click(screen.getByRole('button', { name: 'Reading appearance' }));
        fireEvent.click(screen.getByRole('button', { name: 'Customize' }));
        expect(screen.getByRole('radio', { name: 'Fade' })).toHaveAttribute('aria-checked', 'true');
        expect(screen.queryByRole('radio', { name: 'Curl' })).not.toBeInTheDocument();
        expect(screen.queryByRole('radio', { name: 'Slide' })).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Reading appearance' }));

        // Explicit page turns in scroll mode animate with fade when moved === true.
        const host = screen.getByTestId('epub-host');
        await act(async () => {
          fireEvent.keyDown(window, { key: 'ArrowRight' });
          await Promise.resolve();
        });
        expect(engine.turnPage).toHaveBeenLastCalledWith(1, {
          animate: false,
          transition: 'fade',
          spread: false,
        });
        expect(animateSpy).toHaveBeenCalledTimes(1);
        expect(animateSpy.mock.instances[0]).toBe(host);
        expect(animateSpy.mock.calls[0]?.[0]).toEqual([{ opacity: 0.2 }, { opacity: 1 }]);

        await act(async () => {
          fireEvent.keyDown(window, { key: ' ', code: 'Space' });
          await Promise.resolve();
        });
        await act(async () => {
          fireEvent.keyDown(window, { key: ' ', code: 'Space', shiftKey: true });
          await Promise.resolve();
        });
        await act(async () => {
          fireEvent.keyDown(window, { key: 'PageDown', code: 'PageDown' });
          await Promise.resolve();
        });
        expect(animateSpy).toHaveBeenCalledTimes(4);

        // Scrubber step page triggers fade in scroll mode.
        const slider = screen.getByRole('slider', { name: 'Reading position' });
        await act(async () => {
          fireEvent.keyDown(slider, { key: 'ArrowRight' });
          await Promise.resolve();
        });
        expect(animateSpy).toHaveBeenCalledTimes(5);

        // Boundary no-op (turned === false) must not play fade.
        engine.turnResult = false;
        await act(async () => {
          fireEvent.keyDown(window, { key: 'ArrowRight' });
          await Promise.resolve();
        });
        expect(animateSpy).toHaveBeenCalledTimes(5);
        engine.turnResult = true;

        // Non-page-turn jumps (TOC, GoTo, Chapter, Back, internal links) stay instant without fade.
        fireEvent.click(screen.getByTestId('sidebar-toggle'));
        fireEvent.click(screen.getByRole('treeitem', { name: 'Two' }));
        await waitFor(() => expect(engine.displayed.at(-1)).toBe('OEBPS/chapter2.xhtml'));
        fireEvent.keyDown(window, { key: 'ArrowDown', code: 'ArrowDown', altKey: true });
        fireEvent.keyDown(window, { key: 'Home', code: 'Home' });
        act(() => engine.emitInternalLink('OEBPS/chapter1.xhtml'));
        await waitFor(() => expect(engine.displayed.at(-1)).toBe('OEBPS/chapter1.xhtml'));
        expect(engine.emitWheel({ deltaX: 0, deltaY: 120, ctrlKey: false })).toBe(false);
        expect(animateSpy).toHaveBeenCalledTimes(5);

        // Choosing None in scroll mode skips fade while preserving pageTransition: 'curl' for paged mode.
        fireEvent.click(screen.getByRole('button', { name: 'Reading appearance' }));
        fireEvent.click(screen.getByRole('button', { name: 'Customize' }));
        fireEvent.click(screen.getByRole('radio', { name: 'None' }));
        fireEvent.click(screen.getByRole('button', { name: 'Reading appearance' }));
        await act(async () => {
          fireEvent.keyDown(window, { key: 'ArrowRight' });
          await Promise.resolve();
        });
        expect(animateSpy).toHaveBeenCalledTimes(5);

        fireEvent.click(screen.getByRole('radio', { name: 'Two pages' }));
        expect(store.getState().readingPreferences.pageTransition).toBe('curl');
        expect(store.getState().readingPreferences.scrollPageTransition).toBe('none');

        // Paged fade also gates animatePageTurn on turned === true.
        await act(async () => {
          await store.getState().updateReadingPreferences({ pageTransition: 'fade' });
        });
        engine.turnResult = false;
        await act(async () => {
          fireEvent.keyDown(window, { key: 'ArrowRight' });
          await Promise.resolve();
        });
        expect(animateSpy).toHaveBeenCalledTimes(5);
        engine.turnResult = true;
        await act(async () => {
          fireEvent.keyDown(window, { key: 'ArrowRight' });
          await Promise.resolve();
        });
        expect(animateSpy).toHaveBeenCalledTimes(6);
      } finally {
        HTMLElement.prototype.animate = originalAnimate;
      }
    });

    it('cancels in-flight page-turn animation on navigation jumps and scroll-mode wheeling', async () => {
      const { store, documentId } = await setup();
      await act(async () => {
        await store.getState().updateReadingPreferences({ pageTransition: 'fade' });
      });
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      const host = screen.getByTestId('epub-host');
      const activeAnimations: { id: string; cancel: ReturnType<typeof vi.fn> }[] = [];
      const cancelCalls: ReturnType<typeof vi.fn>[] = [];
      host.animate = vi.fn(() => {
        const cancel = vi.fn(() => {
          const index = activeAnimations.indexOf(entry);
          if (index >= 0) activeAnimations.splice(index, 1);
        });
        const entry = { id: '', cancel };
        activeAnimations.push(entry);
        cancelCalls.push(cancel);
        return entry as unknown as Animation;
      }) as unknown as HTMLElement['animate'];
      host.getAnimations = vi.fn(
        () => [...activeAnimations] as unknown as Animation[],
      ) as unknown as HTMLElement['getAnimations'];

      const emitCh1 = () =>
        act(() =>
          engine.emitLocation({
            cfi: CFI,
            href: 'OEBPS/chapter1.xhtml',
            page: 1,
            totalPages: 2,
            chapterIndex: 0,
            totalChapters: 2,
            bookProgress: 25,
            fraction: 0.25,
          }),
        );
      emitCh1();

      const triggerFade = async () => {
        await act(async () => {
          fireEvent.keyDown(window, { key: 'ArrowRight' });
          await Promise.resolve();
        });
        expect(activeAnimations).toHaveLength(1);
        expect(activeAnimations[0]?.id).toBe('page-turn');
      };

      // 1. jumpWithBackChip (via TOC) cancels in-flight fade.
      await triggerFade();
      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      fireEvent.click(screen.getByRole('treeitem', { name: 'Two' }));
      expect(activeAnimations).toHaveLength(0);
      await waitFor(() => expect(engine.displayed.at(-1)).toBe('OEBPS/chapter2.xhtml'));

      // 2. goToChapter cancels in-flight fade.
      await triggerFade();
      fireEvent.keyDown(window, { key: 'ArrowDown', code: 'ArrowDown', altKey: true });
      expect(activeAnimations).toHaveLength(0);

      // 3. goToChapterEdge cancels in-flight fade.
      await triggerFade();
      fireEvent.keyDown(window, { key: 'Home', code: 'Home' });
      expect(activeAnimations).toHaveLength(0);

      // 4. handleReturnBack and handleForward cancel in-flight fade.
      await triggerFade();
      fireEvent.click(screen.getByRole('button', { name: 'Return to previous location' }));
      expect(activeAnimations).toHaveLength(0);

      await triggerFade();
      fireEvent.click(screen.getByRole('button', { name: 'Go forward' }));
      expect(activeAnimations).toHaveLength(0);

      // 5. External jumpRequest cancels in-flight fade.
      await triggerFade();
      act(() =>
        store.setState({
          jumpRequest: {
            nonce: 99,
            documentId,
            annotationId: 'ann-jump',
            anchor: {
              format: 'epub',
              cfiRange: FAR_CFI,
              chapterHref: 'OEBPS/chapter2.xhtml',
            },
          },
        }),
      );
      expect(activeAnimations).toHaveLength(0);

      // 6. Scroll-mode manual wheeling (both inside iframe and on outer page area) cancels in-flight fade.
      fireEvent.click(screen.getByRole('radio', { name: 'Scroll' }));
      await triggerFade();
      expect(engine.emitWheel({ deltaX: 0, deltaY: 120, ctrlKey: false })).toBe(false);
      expect(activeAnimations).toHaveLength(0);

      await triggerFade();
      fireEvent.wheel(screen.getByTestId('epub-page-area'), { deltaX: 0, deltaY: 120 });
      expect(activeAnimations).toHaveLength(0);
      expect(cancelCalls.length).toBeGreaterThanOrEqual(8);
    });

    it('turns pages on vertical mouse wheel in spread/paged modes with modifier, drag, scrollable, and boundary guards (#106)', async () => {
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      act(() =>
        engine.emitLocation({
          cfi: CFI,
          href: 'OEBPS/chapter1.xhtml',
          page: 1,
          totalPages: 2,
          chapterIndex: 0,
          totalChapters: 2,
          fraction: 0,
        }),
      );

      // Discrete pixel notch and line-mode vertical wheel turn in Two pages (spread) mode.
      act(() => {
        expect(engine.emitWheel({ deltaX: 0, deltaY: 120, ctrlKey: false })).toBe(true);
      });
      expect(engine.next).toHaveBeenCalledTimes(1);
      act(() => {
        expect(engine.emitWheel({ deltaX: 0, deltaY: -3, deltaMode: 1, ctrlKey: false })).toBe(
          true,
        );
      });
      expect(engine.previous).toHaveBeenCalledTimes(1);

      // Single page (paged) mode also handles vertical wheel.
      fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
      act(() => {
        expect(engine.emitWheel({ deltaX: 0, deltaY: 120, ctrlKey: false })).toBe(true);
      });
      expect(engine.next).toHaveBeenCalledTimes(2);

      // Modifiers and active drag (buttons !== 0) do not turn.
      expect(engine.emitWheel({ deltaX: 0, deltaY: 120, ctrlKey: true })).toBe(false);
      expect(engine.emitWheel({ deltaX: 0, deltaY: 120, ctrlKey: false, metaKey: true })).toBe(
        false,
      );
      expect(engine.emitWheel({ deltaX: 0, deltaY: 120, ctrlKey: false, altKey: true })).toBe(
        false,
      );
      expect(engine.emitWheel({ deltaX: 0, deltaY: 120, ctrlKey: false, shiftKey: true })).toBe(
        false,
      );
      expect(engine.emitWheel({ deltaX: 0, deltaY: 120, ctrlKey: false, buttons: 1 })).toBe(false);
      expect(engine.next).toHaveBeenCalledTimes(2);

      // Nested vertically scrollable container inside iframe keeps native scrolling.
      const iframeDoc = document.implementation.createHTMLDocument('');
      const scroller = iframeDoc.createElement('div');
      scroller.style.overflowY = 'auto';
      Object.defineProperty(scroller, 'scrollHeight', { value: 400 });
      Object.defineProperty(scroller, 'clientHeight', { value: 100 });
      const inner = iframeDoc.createElement('p');
      scroller.appendChild(inner);
      iframeDoc.body.appendChild(scroller);
      expect(engine.emitWheel({ deltaX: 0, deltaY: 120, ctrlKey: false, target: inner })).toBe(
        false,
      );
      expect(engine.next).toHaveBeenCalledTimes(2);

      // At book boundaries: does not turn, returns true to block bounce scroll.
      engine.inPlace = false;
      expect(engine.emitWheel({ deltaX: 0, deltaY: -120, ctrlKey: false })).toBe(true);
      expect(engine.previous).toHaveBeenCalledTimes(1);

      act(() =>
        engine.emitLocation({
          cfi: FAR_CFI,
          href: 'OEBPS/chapter2.xhtml',
          page: 1,
          totalPages: 1,
          chapterIndex: 1,
          totalChapters: 2,
          fraction: 0.5,
        }),
      );
      expect(engine.emitWheel({ deltaX: 0, deltaY: 120, ctrlKey: false })).toBe(true);
      expect(engine.next).toHaveBeenCalledTimes(2);

      // Scroll mode ignores vertical wheel.
      fireEvent.click(screen.getByRole('radio', { name: 'Scroll' }));
      expect(engine.emitWheel({ deltaX: 0, deltaY: 120, ctrlKey: false })).toBe(false);
      expect(engine.next).toHaveBeenCalledTimes(2);
    });

    it('applies wheelSensitivity from preferences in paginated EPUB modes and drops stale accumulation on change (#111)', async () => {
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        act(() =>
          engine.emitLocation({
            cfi: CFI,
            href: 'OEBPS/chapter1.xhtml',
            page: 2,
            totalPages: 4,
            chapterIndex: 0,
            totalChapters: 2,
            fraction: 0.25,
          }),
        );

        // At sensitivity 1 (Very low), a gentle [8, 8] = 16px gesture does not turn.
        await act(async () => store.getState().updateReadingPreferences({ wheelSensitivity: 1 }));
        act(() => {
          expect(engine.emitWheel({ deltaX: 0, deltaY: 8, ctrlKey: false })).toBe(true);
          vi.advanceTimersByTime(16);
          expect(engine.emitWheel({ deltaX: 0, deltaY: 8, ctrlKey: false })).toBe(true);
          vi.advanceTimersByTime(120);
        });
        expect(engine.next).not.toHaveBeenCalled();

        // Partial 24px under sensitivity 1 is cleared when changing sensitivity to 5 (Very high).
        act(() => {
          expect(engine.emitWheel({ deltaX: 0, deltaY: 24, ctrlKey: false })).toBe(true);
        });
        await act(async () => store.getState().updateReadingPreferences({ wheelSensitivity: 5 }));
        act(() => vi.advanceTimersByTime(120));
        expect(engine.next).not.toHaveBeenCalled();

        // At sensitivity 5, [8, 8] = 16px turns forward and [-8, -8] = -16px turns back in spread and paged modes.
        act(() => {
          expect(engine.emitWheel({ deltaX: 0, deltaY: 8, ctrlKey: false })).toBe(true);
          vi.advanceTimersByTime(16);
          expect(engine.emitWheel({ deltaX: 0, deltaY: 8, ctrlKey: false })).toBe(true);
        });
        expect(engine.next).toHaveBeenCalledTimes(1);

        act(() => vi.advanceTimersByTime(120));
        fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
        act(() => {
          expect(engine.emitWheel({ deltaX: 0, deltaY: -8, ctrlKey: false })).toBe(true);
          vi.advanceTimersByTime(16);
          expect(engine.emitWheel({ deltaX: 0, deltaY: -8, ctrlKey: false })).toBe(true);
        });
        expect(engine.previous).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps stationary edge zones during slides, dismisses iframe selection on outer margin click, and bridges cross-frame slide clicks (#107)', async () => {
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      const pageFrame = screen.getByTestId('epub-page-frame');
      const host = screen.getByTestId('epub-host');
      const area = screen.getByTestId('epub-page-area');
      vi.spyOn(pageFrame, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 1000, 800));
      // Simulate epub-host translated off-screen during an active slide animation.
      vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(1500, 0, 1000, 800));

      // Stationary pageFrame still maps rapid consecutive edge clicks at x=1050 to next.
      act(() => {
        engine.emitGesture({ kind: 'down', x: 1050, y: 300, hasSelection: false });
        engine.emitGesture({
          kind: 'click',
          x: 1050,
          y: 300,
          overContent: false,
          hasSelection: false,
        });
        engine.emitGesture({ kind: 'down', x: 1050, y: 300, hasSelection: false });
        engine.emitGesture({
          kind: 'click',
          x: 1050,
          y: 300,
          overContent: false,
          hasSelection: false,
        });
      });
      expect(engine.next).toHaveBeenCalledTimes(2);

      // Clicking outer margin while iframe text is selected dismisses selection instead of turning.
      engine.hasSelection = true;
      act(() => {
        fireEvent.pointerDown(area, { button: 0, clientX: 1050, clientY: 300 });
        fireEvent.pointerUp(area, { button: 0, clientX: 1050, clientY: 300 });
        fireEvent.click(area, { button: 0, clientX: 1050, clientY: 300 });
      });
      expect(engine.next).toHaveBeenCalledTimes(2);
      expect(engine.selectionCleared).toBe(1);
      expect(engine.hasSelection).toBe(false);

      // Next click on the outer margin turns now that selection was dismissed.
      act(() => {
        fireEvent.pointerDown(area, { button: 0, clientX: 1050, clientY: 300 });
        fireEvent.pointerUp(area, { button: 0, clientX: 1050, clientY: 300 });
        fireEvent.click(area, { button: 0, clientX: 1050, clientY: 300 });
      });
      expect(engine.next).toHaveBeenCalledTimes(3);

      // Cross-iframe slide click: pointerdown on outer area -> pointerup inside iframe.
      act(() => {
        fireEvent.pointerDown(area, { button: 0, clientX: 1050, clientY: 300 });
        engine.emitFramePointerUp({ x: 1051, y: 300, overContent: false, hasSelection: false });
      });
      expect(engine.next).toHaveBeenCalledTimes(4);

      // Cross-iframe drag (> 4px slop) or overContent does not turn.
      act(() => {
        fireEvent.pointerDown(area, { button: 0, clientX: 1050, clientY: 300 });
        engine.emitFramePointerUp({ x: 1080, y: 300, overContent: false, hasSelection: false });
      });
      expect(engine.next).toHaveBeenCalledTimes(4);

      // Cross-iframe slide click: pointerdown inside iframe -> pointerup on outer area.
      act(() => {
        engine.emitGesture({ kind: 'down', x: 150, y: 300, hasSelection: false });
        fireEvent.pointerUp(area, { button: 0, clientX: 151, clientY: 300 });
      });
      expect(engine.previous).toHaveBeenCalledTimes(1);

      // Drag from iframe to outer margin (> 4px) does not turn (preserves selection drags).
      act(() => {
        engine.emitGesture({ kind: 'down', x: 300, y: 300, hasSelection: false });
        fireEvent.pointerUp(area, { button: 0, clientX: 150, clientY: 300 });
      });
      expect(engine.previous).toHaveBeenCalledTimes(1);
    });

    it('prevents native multi-click selection on blank turn margins, ignores whitespace selections, and supports Click 1 dismissal + rapid Click 2 turn (#107)', async () => {
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      const pageFrame = screen.getByTestId('epub-page-frame');
      const host = screen.getByTestId('epub-host');
      const area = screen.getByTestId('epub-page-area');
      vi.spyOn(pageFrame, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 1000, 800));
      // Simulate epub-host translated during slide while pageFrame remains stationary.
      vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(1500, 0, 1000, 800));

      const fireMouseDown = (
        target: Element,
        init: { button?: number; detail?: number; clientX: number; clientY?: number },
      ) => {
        const event = new MouseEvent('mousedown', {
          bubbles: true,
          cancelable: true,
          button: init.button ?? 0,
          detail: init.detail ?? 1,
          clientX: init.clientX,
          clientY: init.clientY ?? 300,
        });
        target.dispatchEvent(event);
        return event;
      };

      // Blank turn-margin mousedown prevents default on detail >= 2, not detail 1, not center, not interactive controls/code/text.
      expect(fireMouseDown(area, { detail: 1, clientX: 1050 }).defaultPrevented).toBe(false);
      expect(fireMouseDown(area, { detail: 2, clientX: 1050 }).defaultPrevented).toBe(true);
      expect(fireMouseDown(area, { detail: 2, clientX: 150 }).defaultPrevented).toBe(true);
      expect(fireMouseDown(area, { detail: 2, clientX: 600 }).defaultPrevented).toBe(false);
      const interactiveLink = document.createElement('a');
      interactiveLink.href = '#note';
      interactiveLink.textContent = 'Note';
      const codeEl = document.createElement('code');
      codeEl.textContent = 'let x = 1;';
      area.append(interactiveLink, codeEl);
      expect(fireMouseDown(interactiveLink, { detail: 2, clientX: 1050 }).defaultPrevented).toBe(
        false,
      );
      expect(fireMouseDown(codeEl, { detail: 2, clientX: 1050 }).defaultPrevented).toBe(false);
      interactiveLink.remove();
      codeEl.remove();

      // Whitespace-only host selection (" \n ") does not block cross-frame pointerup or outer multi-click turns.
      const wsNode = document.createTextNode(' \n ');
      area.append(wsNode);
      const selection = window.getSelection();
      if (!selection) throw new Error('missing selection');
      const wsRange = document.createRange();
      wsRange.setStart(wsNode, 0);
      wsRange.setEnd(wsNode, wsNode.length);
      selection.removeAllRanges();
      selection.addRange(wsRange);

      act(() => {
        engine.emitGesture({ kind: 'down', x: 1050, y: 300, hasSelection: false });
        fireEvent.pointerUp(area, { button: 0, clientX: 1050, clientY: 300 });
      });
      expect(engine.next).toHaveBeenCalledTimes(1);

      expect(fireMouseDown(area, { detail: 2, clientX: 1050 }).defaultPrevented).toBe(true);
      act(() => {
        fireEvent.pointerDown(area, { button: 0, clientX: 1050, clientY: 300 });
        fireEvent.pointerUp(area, { button: 0, clientX: 1050, clientY: 300 });
        fireEvent.click(area, { button: 0, detail: 2, clientX: 1050, clientY: 300 });
      });
      expect(engine.next).toHaveBeenCalledTimes(2);
      selection.removeAllRanges();
      wsNode.remove();

      // Active real iframe selection: detail: 2 mousedown is not prevented while selection exists;
      // Click 1 dismisses selection without turning, and rapid Click 2 prevents native selection and turns once.
      engine.hasSelection = true;
      expect(fireMouseDown(area, { detail: 2, clientX: 1050 }).defaultPrevented).toBe(false);
      act(() => {
        fireEvent.pointerDown(area, { button: 0, clientX: 1050, clientY: 300 });
        expect(fireMouseDown(area, { detail: 1, clientX: 1050 }).defaultPrevented).toBe(false);
        fireEvent.pointerUp(area, { button: 0, clientX: 1050, clientY: 300 });
        fireEvent.click(area, { button: 0, detail: 1, clientX: 1050, clientY: 300 });
      });
      expect(engine.next).toHaveBeenCalledTimes(2);
      expect(engine.selectionCleared).toBe(1);
      expect(engine.hasSelection).toBe(false);

      act(() => {
        fireEvent.pointerDown(area, { button: 0, clientX: 1050, clientY: 300 });
        expect(fireMouseDown(area, { detail: 2, clientX: 1050 }).defaultPrevented).toBe(true);
        fireEvent.pointerUp(area, { button: 0, clientX: 1050, clientY: 300 });
        fireEvent.click(area, { button: 0, detail: 2, clientX: 1050, clientY: 300 });
      });
      expect(engine.next).toHaveBeenCalledTimes(3);

      // Scroll mode disables edge gestures and never prevents native mousedown selection.
      fireEvent.click(screen.getByRole('radio', { name: 'Scroll' }));
      expect(fireMouseDown(area, { detail: 2, clientX: 1050 }).defaultPrevented).toBe(false);
    });
  });

  describe('hostile anchor recovery (T-38)', () => {
    it('falls back cleanly to the start of the book on a malformed or unresolvable CFI', async () => {
      const malformedCfi = 'epubcfi(/6/999!/invalid/path)';
      engine.failCfi = malformedCfi;

      const { store, documentId } = await setup();
      store.setState((state) => ({
        documents: state.documents.map((doc) =>
          doc.id === documentId
            ? {
                ...doc,
                lastCursorAnchor: {
                  format: 'epub',
                  cfiRange: malformedCfi,
                  chapterHref: 'OEBPS/missing.xhtml',
                },
              }
            : doc,
        ),
      }));

      render(<Harness store={store} documentId={documentId} />);
      // Failed CFI rejects before recording in `engine.displayed`, so fallback `engine.display()` records `undefined`.
      await waitFor(() => expect(engine.displayed).toEqual([undefined]));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  describe('metadata title reporting (#129)', () => {
    it('reports normalized dc:title once loaded and ignores placeholders or null', async () => {
      const onDocumentTitle = vi.fn();
      engine.metadataTitle = '  Middlemarch:\nA Study of Provincial Life  ';
      const { store, documentId } = await setup();
      const sourceFileHash = store.getState().documents.find((d) => d.id === documentId)?.fileHash;
      render(<Harness store={store} documentId={documentId} onDocumentTitle={onDocumentTitle} />);
      await waitFor(() =>
        expect(onDocumentTitle).toHaveBeenCalledWith(
          'Middlemarch: A Study of Provincial Life',
          sourceFileHash,
        ),
      );

      onDocumentTitle.mockClear();
      engine.metadataTitle = 'Untitled';
      const { store: s2, documentId: d2 } = await setup();
      render(<Harness store={s2} documentId={d2} onDocumentTitle={onDocumentTitle} />);
      await waitFor(() => expect(engine.displayed.length).toBeGreaterThan(0));
      expect(onDocumentTitle).not.toHaveBeenCalled();

      engine.metadataTitle = null;
      const { store: s3, documentId: d3 } = await setup();
      render(<Harness store={s3} documentId={d3} onDocumentTitle={onDocumentTitle} />);
      await waitFor(() => expect(engine.displayed.length).toBeGreaterThan(0));
      expect(onDocumentTitle).not.toHaveBeenCalled();
    });
  });

  describe('selection locationLabel (#125)', () => {
    it('publishes the TOC chapter title on selection and persists it with the excerpt', async () => {
      engine.toc = [
        { id: 'toc-1', label: 'Chapter One: Arrival', href: 'OEBPS/chapter1.xhtml', children: [] },
        {
          id: 'toc-2',
          label: 'Chapter Two: Departure',
          href: 'OEBPS/chapter2.xhtml',
          children: [],
        },
      ];
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      select();
      expect(store.getState().selection?.locationLabel).toBe('Chapter One: Arrival');

      await act(() => store.getState().excerptSelection());
      expect(store.getState().annotations[0]?.locationLabel).toBe('Chapter One: Arrival');
    });
  });

  describe('anchor drift protection and recovery (#181)', () => {
    it('suppresses mismatched EPUB highlights after a content-changing relink, guards jumps, and re-anchors via searchChapter', async () => {
      let epubBytes = new Uint8Array([1, 2, 3]);
      const backend = createMemoryBackend({
        library: { '/books/book.epub': async () => epubBytes },
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;
      const oldHash = store.getState().documents.find((d) => d.id === documentId)!.fileHash;

      // Two annotations created on the original EPUB: one whose CFI text stays identical,
      // one whose CFI now resolves to different text (the passage moved to Chapter Two).
      store.getState().setSelection({
        documentId,
        anchor: { format: 'epub', cfiRange: CFI, chapterHref: 'OEBPS/chapter1.xhtml' },
        text: 'unchanged passage',
        imagePng: null,
        locationLabel: 'One',
        sourceFileHash: oldHash,
      });
      const unchangedAnn = (await store.getState().createAnnotationFromSelection())!;

      const shiftedCfi = 'epubcfi(/6/2!/4/8,/1:0,/1:21)';
      store.getState().setSelection({
        documentId,
        anchor: { format: 'epub', cfiRange: shiftedCfi, chapterHref: 'OEBPS/chapter1.xhtml' },
        text: 'final target sentence',
        imagePng: null,
        locationLabel: 'One',
        sourceFileHash: oldHash,
      });
      await store.getState().excerptSelection();
      const shiftedAnn = store
        .getState()
        .annotations.find((a) => a.excerptText === 'final target sentence')!;
      const cardNodeId = store.getState().nodes[0]!.id;

      await store
        .getState()
        .addBookmark(
          documentId,
          { format: 'epub', cfiRange: shiftedCfi, chapterHref: 'OEBPS/chapter1.xhtml' },
          'One · Page 1',
        );

      // Update EPUB bytes: CFI still has "unchanged passage", shiftedCfi now holds unrelated text,
      // and "final target sentence" lives in Chapter Two (`engine.chapters[1]`).
      epubBytes = new Uint8Array([4, 5, 6]);
      engine.cfiTexts.set(CFI, 'unchanged   passage');
      engine.cfiTexts.set(shiftedCfi, 'completely different edited words');
      engine.cfiTexts.set(FAR_CFI, 'final target sentence');

      const relinked = await act(() => store.getState().relinkDocument(documentId, true));
      expect(relinked?.contentChanged).toBe(true);

      render(<Harness store={store} documentId={documentId} />);
      await opened();

      await waitFor(() => {
        const report = store.getState().anchorVerificationByDocumentId[documentId];
        expect(report?.matchedAnnotationIds).toEqual([unchangedAnn.id]);
        expect(report?.mismatchedAnnotationIds).toEqual([shiftedAnn.id]);
        expect(report?.mismatchedBookmarkIds).toHaveLength(1);
      });

      // Only the unchanged highlight is painted on the EPUB; the mismatched one is never painted.
      expect(engine.highlighted.has(unchangedAnn.id)).toBe(true);
      expect(engine.highlighted.has(shiftedAnn.id)).toBe(false);

      // Jumping from the mismatched card explains why and does NOT navigate epub.js to shiftedCfi.
      const displayedBefore = engine.displayed.length;
      act(() => store.getState().jumpToNode(cardNodeId));
      expect(await screen.findByTestId('passage-changed-notice')).toHaveTextContent(
        /This passage changed/i,
      );
      expect(engine.displayed.slice(displayedBefore)).not.toContain(shiftedCfi);
      expect(engine.highlighted.has(shiftedAnn.id)).toBe(false);

      // Highlights & Notes marks it Needs review and offers re-anchoring to Chapter Two.
      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      fireEvent.click(screen.getByTestId('navigator-tab-notes'));
      expect(await screen.findByTestId('annotations-needs-review-count')).toHaveTextContent(
        '1 needs review',
      );
      const reanchorBtn = await screen.findByTestId('annotation-reanchor-button');
      expect(reanchorBtn).toHaveTextContent('Found at Two · Update highlight');

      await act(async () => {
        fireEvent.click(reanchorBtn);
      });
      await waitFor(() => {
        const updated = store.getState().annotations.find((a) => a.id === shiftedAnn.id)!;
        expect(updated.anchor).toEqual({
          format: 'epub',
          cfiRange: FAR_CFI,
          chapterHref: 'OEBPS/chapter2.xhtml',
        });
        expect(updated.sourceFileHash).toBe(relinked!.document.fileHash);
        expect(engine.highlighted.get(shiftedAnn.id)).toBe(FAR_CFI);
      });
    });

    it('offers no update button when EPUB candidate CFI cannot be resolved (#181)', async () => {
      let epubBytes = new Uint8Array([1, 2, 3]);
      const backend = createMemoryBackend({
        library: { '/books/unresolvable.epub': async () => epubBytes },
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;
      const oldHash = store.getState().documents[0]!.fileHash;

      const shiftedCfi = 'epubcfi(/6/2!/4/8,/1:0,/1:21)';
      store.getState().setSelection({
        documentId,
        anchor: { format: 'epub', cfiRange: shiftedCfi, chapterHref: 'OEBPS/chapter1.xhtml' },
        text: 'final target sentence',
        imagePng: null,
        locationLabel: 'One',
        sourceFileHash: oldHash,
      });
      await store.getState().createAnnotationFromSelection();

      epubBytes = new Uint8Array([4, 5, 6]);
      engine.cfiTexts.set(shiftedCfi, 'different text');
      // Candidate CFI `FAR_CFI` fails resolution -> returns null!
      engine.cfiTexts.set(FAR_CFI, null);

      await act(() => store.getState().relinkDocument(documentId, true));
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      fireEvent.click(screen.getByTestId('navigator-tab-notes'));
      expect(await screen.findByTestId('annotation-needs-review')).toHaveTextContent(
        'Needs review',
      );
      expect(screen.queryByTestId('annotation-reanchor-button')).not.toBeInTheDocument();
      expect(screen.queryByTestId('annotation-reanchor-review-button')).not.toBeInTheDocument();
    });

    it('blocks sidebar annotation clicks while EPUB verification is checking and routes by result once settled (#181)', async () => {
      let epubBytes = new Uint8Array([1, 2, 3]);
      const backend = createMemoryBackend({
        library: { '/books/epub-checking-click.epub': async () => epubBytes },
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;
      const oldHash = store.getState().documents[0]!.fileHash;

      const matchedCfi = 'epubcfi(/6/2!/4/6,/1:4,/1:19)';
      const driftedCfi = 'epubcfi(/6/4!/4/9,/1:0,/1:20)';
      store.getState().setSelection({
        documentId,
        anchor: { format: 'epub', cfiRange: matchedCfi, chapterHref: 'OEBPS/chapter1.xhtml' },
        text: 'quick brown fox',
        imagePng: null,
        locationLabel: 'One',
        sourceFileHash: oldHash,
      });
      const matchedAnn = (await store.getState().createAnnotationFromSelection())!;

      store.getState().setSelection({
        documentId,
        anchor: { format: 'epub', cfiRange: driftedCfi, chapterHref: 'OEBPS/chapter2.xhtml' },
        text: 'old moved sentence',
        imagePng: null,
        locationLabel: 'Two',
        sourceFileHash: oldHash,
      });
      const driftedAnn = (await store.getState().createAnnotationFromSelection())!;

      let releaseCfi!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseCfi = resolve;
      });
      engine.resolveCfiTextGate = () => gate;
      engine.failCfi = driftedCfi;
      engine.cfiTexts.set(matchedCfi, 'quick brown fox');
      engine.cfiTexts.set(driftedCfi, 'completely different');
      epubBytes = new Uint8Array([4, 5, 6]);
      await act(() => store.getState().relinkDocument(documentId, true));

      render(<Harness store={store} documentId={documentId} />);
      await opened();
      engine.displayed.length = 0;

      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      fireEvent.click(screen.getByTestId('navigator-tab-notes'));
      const rows = await screen.findAllByTestId('annotation-item');
      const driftedRow = rows.find((el) => el.textContent?.includes('old moved sentence'))!;
      const matchedRow = rows.find((el) => el.textContent?.includes('quick brown fox'))!;

      // While verification is still `checking`, clicking either sidebar annotation MUST NOT
      // call handle.display or mark anything stale.
      fireEvent.click(within(driftedRow).getByRole('button', { name: /old moved sentence/i }));
      fireEvent.click(within(matchedRow).getByRole('button', { name: /quick brown fox/i }));
      expect(engine.displayed).toEqual([]);
      expect(screen.queryByTestId('annotation-stale')).toBeNull();
      expect(screen.queryByTestId('passage-changed-notice')).toBeNull();

      // Release verification and wait for statuses to settle.
      await act(async () => {
        releaseCfi();
        await gate;
      });
      await waitFor(() => {
        const report = store.getState().anchorVerificationByDocumentId[documentId];
        expect(report?.matchedAnnotationIds).toEqual([matchedAnn.id]);
        expect(report?.mismatchedAnnotationIds).toEqual([driftedAnn.id]);
      });

      // Clicking the drifted annotation now shows passage-changed-notice and does not display.
      fireEvent.click(within(driftedRow).getByRole('button', { name: /old moved sentence/i }));
      expect(await screen.findByTestId('passage-changed-notice')).toHaveTextContent(
        /This passage changed/i,
      );
      expect(engine.displayed).toEqual([]);

      // Clicking the matched annotation navigates cleanly via handle.display.
      fireEvent.click(within(matchedRow).getByRole('button', { name: /quick brown fox/i }));
      await waitFor(() => {
        expect(engine.displayed).toEqual([matchedCfi]);
      });
    });

    it('does not rescan EPUB chapters or dismiss approximate re-anchor confirmation on unrelated edits or new highlights (#181)', async () => {
      let epubBytes = new Uint8Array([1, 2, 3]);
      const backend = createMemoryBackend({
        library: { '/books/epub-stable-confirm.epub': async () => epubBytes },
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;
      const oldHash = store.getState().documents[0]!.fileHash;

      const oldCfi = 'epubcfi(/6/2!/4/2,/1:0,/1:3)';
      const approxCfi = engine.chapters[1]!.cfi;
      store.getState().setSelection({
        documentId,
        anchor: { format: 'epub', cfiRange: oldCfi, chapterHref: 'OEBPS/chapter1.xhtml' },
        text: 'fox',
        imagePng: null,
        locationLabel: 'One',
        sourceFileHash: oldHash,
      });
      const driftedAnn = (await store.getState().createAnnotationFromSelection())!;

      const previousChapters = engine.chapters;
      // Updated book: chapter 1 no longer contains "fox", chapter 2 has case-different "Fox".
      engine.chapters = [
        {
          href: 'OEBPS/chapter1.xhtml',
          label: 'One',
          text: 'Rewritten opening paragraph without target.',
          cfi: 'epubcfi(/6/2!/4/6,/1:0,/1:10)',
        },
        {
          href: 'OEBPS/chapter2.xhtml',
          label: 'Two',
          text: 'Second chapter mentions Fox once.',
          cfi: approxCfi,
        },
      ];
      try {
        engine.cfiTexts.set(oldCfi, 'Rewritten');
        engine.cfiTexts.set(approxCfi, 'Fox');
        epubBytes = new Uint8Array([4, 5, 6]);
        const relinked = await act(() => store.getState().relinkDocument(documentId, true));
        const newHash = relinked!.document.fileHash;

        render(<Harness store={store} documentId={documentId} />);
        await opened();

        fireEvent.click(screen.getByTestId('sidebar-toggle'));
        fireEvent.click(screen.getByTestId('navigator-tab-notes'));
        const reviewBtn = await screen.findByTestId('annotation-reanchor-review-button');
        fireEvent.click(reviewBtn);
        expect(await screen.findByTestId('annotation-reanchor-confirm')).toBeInTheDocument();

        const resolveCallsAfterSettle = engine.resolveCfiTextCalls;
        const searchCallsAfterSettle = engine.searchChapterCalls;

        // Edit note/color and create a new highlight on the current file hash.
        await act(async () => {
          await store
            .getState()
            .updateAnnotation(driftedAnn.id, { note: 'Note while confirming', color: '#86efac' });
        });
        await act(async () => {
          store.getState().setSelection({
            documentId,
            anchor: {
              format: 'epub',
              cfiRange: 'epubcfi(/6/2!/4/6,/1:0,/1:9)',
              chapterHref: 'OEBPS/chapter1.xhtml',
            },
            text: 'Rewritten',
            imagePng: null,
            locationLabel: 'One',
            sourceFileHash: newHash,
          });
          await store.getState().createAnnotationFromSelection();
        });

        expect(engine.resolveCfiTextCalls).toBe(resolveCallsAfterSettle);
        expect(engine.searchChapterCalls).toBe(searchCallsAfterSettle);
        expect(screen.getByTestId('annotation-reanchor-confirm')).toBeInTheDocument();
      } finally {
        engine.chapters = previousChapters;
      }
    });

    it('clears stale deleted IDs from anchorVerificationByDocumentId when the last EPUB Needs review annotation and bookmark are deleted (#181)', async () => {
      let epubBytes = new Uint8Array([1, 2, 3]);
      const backend = createMemoryBackend({
        library: { '/books/epub-clear-last-review.epub': async () => epubBytes },
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;
      const oldHash = store.getState().documents[0]!.fileHash;

      const oldCfi = 'epubcfi(/6/2!/4/2,/1:0,/1:12)';
      store.getState().setSelection({
        documentId,
        anchor: { format: 'epub', cfiRange: oldCfi, chapterHref: 'OEBPS/chapter1.xhtml' },
        text: 'Old drifted quote',
        imagePng: null,
        locationLabel: 'One',
        sourceFileHash: oldHash,
      });
      const driftedAnn = (await store.getState().createAnnotationFromSelection())!;
      const driftedBm = (await store
        .getState()
        .addBookmark(
          documentId,
          { format: 'epub', cfiRange: oldCfi, chapterHref: 'OEBPS/chapter1.xhtml' },
          'One',
          oldHash,
        ))!;

      engine.cfiTexts.set(oldCfi, 'Changed text');
      epubBytes = new Uint8Array([4, 5, 6]);
      await act(() => store.getState().relinkDocument(documentId, true));

      render(<Harness store={store} documentId={documentId} />);
      await opened();
      await waitFor(() => {
        const report = store.getState().anchorVerificationByDocumentId[documentId];
        expect(report?.mismatchedAnnotationIds).toEqual([driftedAnn.id]);
        expect(report?.mismatchedBookmarkIds).toEqual([driftedBm.id]);
      });

      await act(async () => {
        await store.getState().removeAnnotation(driftedAnn.id);
        await store.getState().removeBookmark(driftedBm.id);
      });
      await waitFor(() => {
        const report = store.getState().anchorVerificationByDocumentId[documentId];
        expect(report?.mismatchedAnnotationIds).toEqual([]);
        expect(report?.mismatchedBookmarkIds).toEqual([]);
      });
    });

    it('mirrors keyboard arrows, chevrons, and progress scrubber for RTL EPUBs (#249)', async () => {
      engine.direction = 'rtl';
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      act(() => {
        engine.emitLocation({
          cfi: CFI,
          href: 'OEBPS/chapter1.xhtml',
          chapterIndex: 0,
          totalChapters: 2,
          bookProgress: 25,
          fraction: 0.25,
          chapterStart: 0.25,
          chapterEnd: 0.5,
          page: 1,
          totalPages: 4,
          direction: 'rtl',
        });
      });

      expect(screen.getByTestId('epub-viewer')).toHaveAttribute('data-page-direction', 'rtl');
      expect(screen.getByTestId('page-turn-next')).toHaveClass('left-2');
      expect(screen.getByTestId('page-turn-previous')).toHaveClass('right-2');

      // ArrowLeft turns forward (+1); ArrowRight turns back (-1); Space still turns forward (+1).
      fireEvent.keyDown(window, { key: 'ArrowLeft', code: 'ArrowLeft' });
      expect(engine.next).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(window, { key: 'ArrowRight', code: 'ArrowRight' });
      expect(engine.previous).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(window, { key: ' ', code: 'Space' });
      expect(engine.next).toHaveBeenCalledTimes(2);

      // Scrubber runs right-to-left: left edge is 100%, right edge is 0%, ArrowLeft steps forward.
      const scrubber = screen.getByTestId('progress-scrubber');
      expect(scrubber).toHaveAttribute('data-direction', 'rtl');
      vi.spyOn(scrubber, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 20));
      fireEvent.pointerDown(scrubber, { clientX: 20, button: 0, pointerId: 1 });
      fireEvent.pointerUp(scrubber, { clientX: 20, button: 0, pointerId: 1 });
      expect(engine.displayedFractions.at(-1)?.[0]).toBe(1);

      fireEvent.keyDown(scrubber, { key: 'ArrowLeft' });
      expect(engine.next).toHaveBeenCalledTimes(3);
      fireEvent.keyDown(scrubber, { key: 'ArrowRight' });
      expect(engine.previous).toHaveBeenCalledTimes(2);
    });

    it('tracks shared-XHTML chapters across toolbar, Contents, bookmarks, highlights, footer, scrubber, and chapter shortcuts (#256)', async () => {
      const originalChapters = engine.chapters;
      engine.chapters = [
        {
          href: 'OEBPS/text.xhtml',
          label: 'Chapter 1',
          text: 'Shared text',
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
        },
      ];
      engine.toc = [
        { id: 'ch1', label: 'Chapter 1', href: 'OEBPS/text.xhtml#ch1', children: [] },
        { id: 'ch2', label: 'Chapter 2', href: 'OEBPS/text.xhtml#ch2', children: [] },
        {
          id: 'ch3',
          label: 'Chapter 3',
          href: 'OEBPS/text.xhtml#ch3',
          children: [
            { id: 's32', label: 'Section 3.2', href: 'OEBPS/text.xhtml#s32', children: [] },
          ],
        },
        { id: 'ch4', label: 'Chapter 4', href: 'OEBPS/text.xhtml#ch4', children: [] },
      ];
      engine.logicalChapters = [
        {
          index: 0,
          spineIndex: 0,
          spineHref: 'OEBPS/text.xhtml',
          targetHref: 'OEBPS/text.xhtml#ch1',
          tocId: 'ch1',
          label: 'Chapter 1',
          isSplitSpine: true,
          subIndex: 0,
          subCount: 4,
          startFragment: 'ch1',
          nextChapterFragment: 'ch2',
          startCfi: 'epubcfi(/6/2!/4/2)',
          nextChapterStartCfi: 'epubcfi(/6/2!/4/4)',
          startCharOffset: 0,
          endCharOffset: 3900,
          startCjkOffset: 0,
          endCjkOffset: 0,
          spineTotalChars: 15600,
          spineTotalCjk: 0,
        },
        {
          index: 1,
          spineIndex: 0,
          spineHref: 'OEBPS/text.xhtml',
          targetHref: 'OEBPS/text.xhtml#ch2',
          tocId: 'ch2',
          label: 'Chapter 2',
          isSplitSpine: true,
          subIndex: 1,
          subCount: 4,
          startFragment: 'ch2',
          nextChapterFragment: 'ch3',
          startCfi: 'epubcfi(/6/2!/4/4)',
          nextChapterStartCfi: 'epubcfi(/6/2!/4/6)',
          startCharOffset: 3900,
          endCharOffset: 7800,
          startCjkOffset: 0,
          endCjkOffset: 0,
          spineTotalChars: 15600,
          spineTotalCjk: 0,
        },
        {
          index: 2,
          spineIndex: 0,
          spineHref: 'OEBPS/text.xhtml',
          targetHref: 'OEBPS/text.xhtml#ch3',
          tocId: 'ch3',
          label: 'Chapter 3',
          isSplitSpine: true,
          subIndex: 2,
          subCount: 4,
          startFragment: 'ch3',
          nextChapterFragment: 'ch4',
          startCfi: 'epubcfi(/6/2!/4/6)',
          nextChapterStartCfi: 'epubcfi(/6/2!/4/8)',
          startCharOffset: 7800,
          endCharOffset: 11700,
          startCjkOffset: 0,
          endCjkOffset: 0,
          spineTotalChars: 15600,
          spineTotalCjk: 0,
        },
        {
          index: 3,
          spineIndex: 0,
          spineHref: 'OEBPS/text.xhtml',
          targetHref: 'OEBPS/text.xhtml#ch4',
          tocId: 'ch4',
          label: 'Chapter 4',
          isSplitSpine: true,
          subIndex: 3,
          subCount: 4,
          startFragment: 'ch4',
          nextChapterFragment: null,
          startCfi: 'epubcfi(/6/2!/4/8)',
          nextChapterStartCfi: null,
          startCharOffset: 11700,
          endCharOffset: 15600,
          startCjkOffset: 0,
          endCjkOffset: 0,
          spineTotalChars: 15600,
          spineTotalCjk: 0,
        },
      ];
      engine.measure = vi.fn(async () => ({ characters: 15600, cjk: 0 }));
      engine.resolveTocEntryForCfi = (cfi) => {
        if (cfi.includes('/4/6')) return engine.toc[2];
        if (cfi.includes('/4/4')) return engine.toc[1];
        return engine.toc[0];
      };

      try {
        const { store, documentId } = await setup();
        store.getState().setSelection({
          documentId,
          anchor: {
            format: 'epub',
            cfiRange: 'epubcfi(/6/2!/4/2/2,/1:0,/1:5)',
            chapterHref: 'OEBPS/text.xhtml',
          },
          text: 'Ch1 quote',
          imagePng: null,
        });
        await store.getState().createAnnotationFromSelection();
        store.getState().setSelection({
          documentId,
          anchor: {
            format: 'epub',
            cfiRange: 'epubcfi(/6/2!/4/6/2,/1:0,/1:5)',
            chapterHref: 'OEBPS/text.xhtml',
          },
          text: 'Ch3 quote',
          imagePng: null,
        });
        await store.getState().createAnnotationFromSelection();
        store.getState().setSelection(null);

        render(<Harness store={store} documentId={documentId} />);
        await opened();

        act(() => {
          engine.emitLocation({
            cfi: 'epubcfi(/6/2!/4/6/2/1:0)',
            href: 'OEBPS/text.xhtml',
            page: 3,
            totalPages: 12,
            chapterIndex: 0,
            totalChapters: 1,
            bookProgress: 52,
            fraction: 0.52,
            chapterStart: 0.52,
            chapterEnd: 0.56,
            tocEntryId: 'ch3',
            tocEntryLabel: 'Chapter 3',
            tocChapterIndex: 2,
            tocTotalChapters: 4,
            tocChapterEnd: 3 / 12,
          });
        });

        expect(screen.getByTestId('reader-toolbar-subtitle')).toHaveTextContent('Chapter 3');
        const slider = screen.getByRole('slider', { name: 'Reading position' });
        expect(slider).toHaveAttribute('aria-valuetext', 'Chapter 3 of 4, 52%');

        // 3 chapter ticks at 25%, 50%, 75%.
        const ticks = screen.getAllByTestId('progress-scrubber-tick');
        expect(ticks.map((t) => parseFloat(t.style.left))).toEqual([25, 50, 75]);

        // Scrubber hover at 60% names Chapter 3.
        vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 20));
        fireEvent.pointerMove(slider, { clientX: 120 });
        expect(screen.getByTestId('progress-scrubber-tooltip')).toHaveTextContent(
          'Chapter 3 · 60%',
        );

        // Pages left and minutes left are scoped to Chapter 3 (3,900 chars, 75% left = ~2 min).
        const readout = screen.getByTestId('reader-footer-readout');
        expect(readout).toHaveTextContent('9 pages left in chapter');
        await waitFor(() => expect(engine.measure).toHaveBeenCalledOnce());
        fireEvent.click(readout);
        expect(readout).toHaveTextContent('About 2 minutes left in chapter');

        // Contents marks Chapter 3, and advancing into nested Section 3.2 marks Section 3.2.
        fireEvent.keyDown(window, { key: '3', code: 'Digit3', altKey: true, metaKey: true });
        expect(screen.getByRole('treeitem', { name: 'Chapter 3' })).toHaveAttribute(
          'aria-current',
          'location',
        );

        // Bookmark saves as "Chapter 3 · Page 3".
        fireEvent.click(screen.getByTestId('toggle-bookmark-button'));
        await waitFor(() =>
          expect(selectBookmarks(store.getState().bookmarks, documentId)[0]?.label).toBe(
            'Chapter 3 · Page 3',
          ),
        );

        // Highlights & Notes groups Chapter 1 and Chapter 3 highlights separately.
        fireEvent.click(screen.getByRole('tab', { name: 'Highlights & Notes' }));
        const groups = screen
          .getAllByTestId('annotation-group')
          .map((el) => el.textContent?.trim());
        expect(groups).toEqual(['Chapter 1', 'Chapter 3']);

        // Next/Previous chapter commands move within the shared file; Home/End stay in Chapter 3.
        expect(commandState('go.nextChapter')?.enabled).toBe(true);
        expect(commandState('go.previousChapter')?.enabled).toBe(true);
        fireEvent.keyDown(window, { key: 'ArrowDown', code: 'ArrowDown', altKey: true });
        expect(engine.displayed.at(-1)).toBe('OEBPS/text.xhtml#ch4');
        fireEvent.keyDown(window, { key: 'ArrowUp', code: 'ArrowUp', altKey: true });
        expect(engine.displayed.at(-1)).toBe('OEBPS/text.xhtml#ch2');
        fireEvent.keyDown(window, { key: 'Home', code: 'Home' });
        expect(engine.displayed.at(-1)).toBe('OEBPS/text.xhtml#ch3');
        fireEvent.keyDown(window, { key: 'End', code: 'End' });
        expect(engine.displayedEndBefore.at(-1)).toEqual([0, 'ch4']);

        // Nested section entry updates Contents aria-current and toolbar subtitle.
        fireEvent.click(screen.getByRole('tab', { name: 'Table of Contents' }));
        act(() => {
          engine.emitLocation({
            cfi: 'epubcfi(/6/2!/4/6/8/1:0)',
            href: 'OEBPS/text.xhtml',
            page: 8,
            totalPages: 12,
            chapterIndex: 0,
            totalChapters: 1,
            bookProgress: 65,
            fraction: 0.65,
            chapterStart: 0.65,
            chapterEnd: 0.69,
            tocEntryId: 's32',
            tocEntryLabel: 'Section 3.2',
            tocChapterIndex: 2,
            tocTotalChapters: 4,
            tocChapterEnd: 8 / 12,
          });
        });
        expect(screen.getByTestId('reader-toolbar-subtitle')).toHaveTextContent('Section 3.2');
        expect(screen.getByRole('treeitem', { name: 'Section 3.2' })).toHaveAttribute(
          'aria-current',
          'location',
        );
      } finally {
        engine.chapters = originalChapters;
      }
    });

    it('steps into the second chapter and stops at chapter end when a clickable Volume wraps two chapters in one XHTML file (#256)', async () => {
      const originalChapters = engine.chapters;
      engine.chapters = [
        {
          href: 'OEBPS/vol1.xhtml',
          label: '第一卷',
          text: 'Volume 1 text',
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
        },
        {
          href: 'OEBPS/vol2.xhtml',
          label: '第二卷',
          text: 'Volume 2 text',
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
        },
      ];
      engine.toc = [
        {
          id: 'vol1',
          label: '第一卷',
          href: 'OEBPS/vol1.xhtml',
          children: [
            { id: 'ch1', label: '第一章', href: 'OEBPS/vol1.xhtml#ch1', children: [] },
            { id: 'ch2', label: '第二章', href: 'OEBPS/vol1.xhtml#ch2', children: [] },
          ],
        },
        { id: 'vol2', label: '第二卷', href: 'OEBPS/vol2.xhtml', children: [] },
      ];
      engine.logicalChapters = [
        {
          index: 0,
          spineIndex: 0,
          spineHref: 'OEBPS/vol1.xhtml',
          targetHref: 'OEBPS/vol1.xhtml#ch1',
          tocId: 'ch1',
          label: '第一章',
          isSplitSpine: true,
          subIndex: 0,
          subCount: 2,
          startFragment: 'ch1',
          nextChapterFragment: 'ch2',
          startCfi: 'epubcfi(/6/2!/4/4)',
          nextChapterStartCfi: 'epubcfi(/6/2!/4/6)',
          startCharOffset: 3,
          endCharOffset: 2000,
          startCjkOffset: 3,
          endCjkOffset: 2000,
          spineTotalChars: 4000,
          spineTotalCjk: 4000,
        },
        {
          index: 1,
          spineIndex: 0,
          spineHref: 'OEBPS/vol1.xhtml',
          targetHref: 'OEBPS/vol1.xhtml#ch2',
          tocId: 'ch2',
          label: '第二章',
          isSplitSpine: true,
          subIndex: 1,
          subCount: 2,
          startFragment: 'ch2',
          nextChapterFragment: null,
          startCfi: 'epubcfi(/6/2!/4/6)',
          nextChapterStartCfi: null,
          startCharOffset: 2000,
          endCharOffset: 4000,
          startCjkOffset: 2000,
          endCjkOffset: 4000,
          spineTotalChars: 4000,
          spineTotalCjk: 4000,
        },
        {
          index: 2,
          spineIndex: 1,
          spineHref: 'OEBPS/vol2.xhtml',
          targetHref: 'OEBPS/vol2.xhtml',
          tocId: 'vol2',
          label: '第二卷',
          isSplitSpine: false,
          subIndex: 0,
          subCount: 1,
          startFragment: null,
          nextChapterFragment: null,
          startCfi: null,
          nextChapterStartCfi: null,
          startCharOffset: 0,
          endCharOffset: null,
          startCjkOffset: 0,
          endCjkOffset: null,
          spineTotalChars: 4000,
          spineTotalCjk: 4000,
        },
      ];

      try {
        const { store, documentId } = await setup();
        render(<Harness store={store} documentId={documentId} />);
        await opened();

        act(() => {
          engine.emitLocation({
            cfi: 'epubcfi(/6/2!/4/4/1:0)',
            href: 'OEBPS/vol1.xhtml',
            page: 1,
            totalPages: 5,
            chapterIndex: 0,
            totalChapters: 2,
            bookProgress: 10,
            fraction: 0.05,
            chapterStart: 0.05,
            chapterEnd: 0.1,
            tocEntryId: 'ch1',
            tocEntryLabel: '第一章',
            tocChapterIndex: 0,
            tocTotalChapters: 3,
            tocChapterEnd: 0.2,
          });
        });

        // Scrubber counts 3 chapters and places ticks only for 第二章 (25%) and 第二卷 (50%), not a leading edge tick for 第一章.
        const slider = screen.getByRole('slider', { name: 'Reading position' });
        expect(slider).toHaveAttribute('aria-valuetext', 'Chapter 1 of 3, 10%');
        expect(
          screen.getAllByTestId('progress-scrubber-tick').map((t) => parseFloat(t.style.left)),
        ).toEqual([25, 50]);

        // Next Chapter goes to 第二章 inside the same file (never skips straight to 第二卷).
        fireEvent.keyDown(window, { key: 'ArrowDown', code: 'ArrowDown', altKey: true });
        expect(engine.displayed.at(-1)).toBe('OEBPS/vol1.xhtml#ch2');

        // End stays at the end of 第一章 (before `#ch2`), never jumping to the end of vol1.xhtml.
        fireEvent.keyDown(window, { key: 'End', code: 'End' });
        expect(engine.displayedEndBefore.at(-1)).toEqual([0, 'ch2']);
        expect(engine.displayedFractions).toEqual([]);
      } finally {
        engine.chapters = originalChapters;
      }
    });

    it('keeps nested textbook sections selectable in Contents while scrubber and Next Chapter count only Chapter 1 and Chapter 2 (#256)', async () => {
      const originalChapters = engine.chapters;
      engine.chapters = [
        {
          href: 'OEBPS/ch1.xhtml',
          label: 'Chapter 1',
          text: 'Chapter 1 text',
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
        },
        {
          href: 'OEBPS/ch2.xhtml',
          label: 'Chapter 2',
          text: 'Chapter 2 text',
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
        },
      ];
      engine.toc = [
        {
          id: 'ch1',
          label: 'Chapter 1',
          href: 'OEBPS/ch1.xhtml',
          children: [
            {
              id: 's11',
              label: 'Section 1.1',
              href: 'OEBPS/ch1.xhtml#s11',
              children: [
                {
                  id: 's111',
                  label: 'Subsection 1.1.1',
                  href: 'OEBPS/ch1.xhtml#s111',
                  children: [],
                },
              ],
            },
            { id: 's12', label: 'Section 1.2', href: 'OEBPS/ch1.xhtml#s12', children: [] },
          ],
        },
        { id: 'ch2', label: 'Chapter 2', href: 'OEBPS/ch2.xhtml', children: [] },
      ];
      engine.logicalChapters = [
        {
          index: 0,
          spineIndex: 0,
          spineHref: 'OEBPS/ch1.xhtml',
          targetHref: 'OEBPS/ch1.xhtml',
          tocId: 'ch1',
          label: 'Chapter 1',
          isSplitSpine: false,
          subIndex: 0,
          subCount: 1,
          startFragment: null,
          nextChapterFragment: null,
          startCfi: null,
          nextChapterStartCfi: null,
          startCharOffset: 0,
          endCharOffset: null,
          startCjkOffset: 0,
          endCjkOffset: null,
          spineTotalChars: 4000,
          spineTotalCjk: 0,
        },
        {
          index: 1,
          spineIndex: 1,
          spineHref: 'OEBPS/ch2.xhtml',
          targetHref: 'OEBPS/ch2.xhtml',
          tocId: 'ch2',
          label: 'Chapter 2',
          isSplitSpine: false,
          subIndex: 0,
          subCount: 1,
          startFragment: null,
          nextChapterFragment: null,
          startCfi: null,
          nextChapterStartCfi: null,
          startCharOffset: 0,
          endCharOffset: null,
          startCjkOffset: 0,
          endCjkOffset: null,
          spineTotalChars: 4000,
          spineTotalCjk: 0,
        },
      ];

      try {
        const { store, documentId } = await setup();
        render(<Harness store={store} documentId={documentId} />);
        await opened();

        act(() => {
          engine.emitLocation({
            cfi: 'epubcfi(/6/2!/4/6/1:0)',
            href: 'OEBPS/ch1.xhtml',
            page: 3,
            totalPages: 8,
            chapterIndex: 0,
            totalChapters: 2,
            bookProgress: 18,
            fraction: 0.125,
            chapterStart: 0.25,
            chapterEnd: 0.375,
            tocEntryId: 's111',
            tocEntryLabel: 'Subsection 1.1.1',
            tocChapterIndex: 0,
            tocTotalChapters: 2,
          });
        });

        // Scrubber shows only Chapter 1 of 2 with a single tick at Chapter 2 (50%).
        const slider = screen.getByRole('slider', { name: 'Reading position' });
        expect(slider).toHaveAttribute('aria-valuetext', 'Chapter 1 of 2, 18%');
        expect(
          screen.getAllByTestId('progress-scrubber-tick').map((t) => parseFloat(t.style.left)),
        ).toEqual([50]);

        // Contents highlights Subsection 1.1.1 and lets the reader select Section 1.2 directly.
        fireEvent.keyDown(window, { key: '3', code: 'Digit3', altKey: true, metaKey: true });
        expect(screen.getByRole('treeitem', { name: 'Subsection 1.1.1' })).toHaveAttribute(
          'aria-current',
          'location',
        );
        fireEvent.click(screen.getByRole('treeitem', { name: 'Section 1.2' }));
        expect(engine.displayed.at(-1)).toBe('OEBPS/ch1.xhtml#s12');

        // Next Chapter from Section 1.1 / Subsection 1.1.1 jumps straight to Chapter 2, not Section 1.2.
        fireEvent.keyDown(window, { key: 'ArrowDown', code: 'ArrowDown', altKey: true });
        expect(engine.displayed.at(-1)).toBe('OEBPS/ch2.xhtml');
      } finally {
        engine.chapters = originalChapters;
      }
    });
  });

  describe('EPUB 3 bilingual views (#275, #286) and single-paragraph translation peek (#282)', () => {
    it('omits bilingual controls and disables bilingual commands on monolingual EPUBs', async () => {
      engine.isBilingual = false;
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      expect(screen.queryByTestId('epub-translation-toggle')).not.toBeInTheDocument();
      expect(screen.queryByTestId('bilingual-peek-trigger')).not.toBeInTheDocument();
      expect(commandState('view.toggleTranslation').enabled).toBe(false);
      expect(commandState('view.bilingualBoth').enabled).toBe(false);
      expect(commandState('view.bilingualOriginal').enabled).toBe(false);
      expect(commandState('view.bilingualTranslation').enabled).toBe(false);
      expect(commandState('view.peekTranslation').enabled).toBe(false);
    });

    it('switches between Both, Original, and Translation via toolbar menu, View menu commands, and ⌥⌘T (#286)', async () => {
      engine.isBilingual = true;
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      const toggle = screen.getByTestId('epub-translation-toggle');
      expect(toggle).toHaveAttribute('aria-haspopup', 'menu');
      expect(commandState('view.toggleTranslation')).toMatchObject({
        enabled: true,
        title: 'Show Original Only',
      });
      expect(commandState('view.bilingualBoth').enabled).toBe(true);
      expect(commandState('view.bilingualOriginal').enabled).toBe(true);
      expect(commandState('view.bilingualTranslation').enabled).toBe(true);
      // In `both` view with all translations visible, single-paragraph peek is disabled (#282).
      expect(commandState('view.peekTranslation').enabled).toBe(false);

      // Open the toolbar menu and pick Translation.
      fireEvent.click(toggle);
      const menu = screen.getByTestId('epub-bilingual-menu');
      expect(within(menu).getByTestId('bilingual-view-both')).toHaveAttribute(
        'aria-checked',
        'true',
      );
      fireEvent.click(within(menu).getByTestId('bilingual-view-translation'));
      await waitFor(() =>
        expect(store.getState().readingPreferences.epubBilingualView).toBe('translation'),
      );
      expect(engine.setPreferences).toHaveBeenLastCalledWith(
        expect.objectContaining({ epubBilingualView: 'translation' }),
      );
      expect(commandState('view.peekTranslation').enabled).toBe(true);

      // ⌥⌘T toggles between Both and the single view used last (Translation).
      fireEvent.keyDown(window, { key: 't', code: 'KeyT', altKey: true, metaKey: true });
      await waitFor(() =>
        expect(store.getState().readingPreferences.epubBilingualView).toBe('both'),
      );
      expect(commandState('view.toggleTranslation')).toMatchObject({
        enabled: true,
        title: 'Show Translation Only',
      });

      fireEvent.keyDown(window, { key: 't', code: 'KeyT', altKey: true, metaKey: true });
      await waitFor(() =>
        expect(store.getState().readingPreferences.epubBilingualView).toBe('translation'),
      );

      // View menu commands switch directly to Original and back to Both.
      act(() => runCommand('view.bilingualOriginal', 'menu'));
      await waitFor(() =>
        expect(store.getState().readingPreferences.epubBilingualView).toBe('original'),
      );
      act(() => runCommand('view.bilingualBoth', 'menu'));
      await waitFor(() =>
        expect(store.getState().readingPreferences.epubBilingualView).toBe('both'),
      );
    });

    it('lets readers choose individual translation languages by name in a three-language EPUB (#286)', async () => {
      engine.isBilingual = true;
      engine.bilingualLanguages = { primary: 'en', secondary: ['zh', 'ja'] };
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      fireEvent.click(screen.getByTestId('epub-translation-toggle'));
      const menu = screen.getByTestId('epub-bilingual-menu');
      const zhItem = within(menu).getByTestId('bilingual-lang-zh');
      const jaItem = within(menu).getByTestId('bilingual-lang-ja');
      expect(zhItem).toHaveTextContent('Chinese');
      expect(jaItem).toHaveTextContent('Japanese');
      expect(zhItem).toHaveAttribute('aria-checked', 'true');
      expect(jaItem).toHaveAttribute('aria-checked', 'true');

      // Uncheck Chinese so the book shows English + Japanese only.
      fireEvent.click(zhItem);
      await waitFor(() =>
        expect(engine.setBilingualActiveLanguages).toHaveBeenLastCalledWith(['ja']),
      );
      expect(zhItem).toHaveAttribute('aria-checked', 'false');
      expect(jaItem).toHaveAttribute('aria-checked', 'true');
      // Sole remaining translation cannot be unchecked.
      expect(jaItem).toBeDisabled();
    });

    it('opens single-paragraph translation peek by margin button and keyboard, renders plain text only, closes on Esc, and supports Show in page (#282)', async () => {
      engine.isBilingual = true;
      const { store, documentId } = await setup();
      await store.getState().updateReadingPreferences({ epubBilingualView: 'original' });
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      const revealFirst = vi.fn();
      const firstTarget: EpubBilingualPeekTarget = {
        groupId: '1',
        rect: { top: 120, left: 200, right: 640, bottom: 160 },
        kind: 'translation',
        getText: () => '第一段译文 <b>not html</b> <script>alert(1)</script>',
        revealInPage: revealFirst,
      };
      const secondTarget: EpubBilingualPeekTarget = {
        groupId: '2',
        rect: { top: 200, left: 200, right: 640, bottom: 240 },
        kind: 'translation',
        getText: () => '第二段译文。',
        revealInPage: vi.fn(),
      };

      // Mouse path: hovering a paired paragraph reveals the margin trigger button.
      act(() => engine.emitBilingualParagraphHover(firstTarget));
      const trigger = screen.getByTestId('bilingual-peek-trigger');
      fireEvent.click(trigger);

      const card = screen.getByTestId('translation-peek');
      expect(card).toHaveAttribute('role', 'dialog');
      expect(card).toHaveAttribute('aria-label', 'Translation');
      const cardText = screen.getByTestId('translation-peek-text');
      expect(cardText).toHaveTextContent('第一段译文 <b>not html</b> <script>alert(1)</script>');
      // Plain text only (ADR 0005): zero injected <b> or <script> elements.
      expect(cardText.querySelector('b, script')).toBeNull();

      // Esc closes the card without changing the global preference.
      fireEvent.keyDown(card, { key: 'Escape' });
      expect(screen.queryByTestId('translation-peek')).not.toBeInTheDocument();
      expect(store.getState().readingPreferences.epubBilingualView).toBe('original');

      // Keyboard path: ⇧⌥⌘T opens first paragraph, repeating advances to the next paragraph.
      engine.peekBilingualParagraph.mockImplementation((afterGroupId?: string | null) =>
        afterGroupId === '1' ? secondTarget : firstTarget,
      );
      fireEvent.keyDown(window, {
        key: 'T',
        code: 'KeyT',
        shiftKey: true,
        altKey: true,
        metaKey: true,
      });
      expect(screen.getByTestId('translation-peek-text')).toHaveTextContent('第一段译文');

      fireEvent.keyDown(window, {
        key: 'T',
        code: 'KeyT',
        shiftKey: true,
        altKey: true,
        metaKey: true,
      });
      expect(screen.getByTestId('translation-peek-text')).toHaveTextContent('第二段译文。');

      // Show in page closes the card and reveals only that paragraph in place.
      const revealSecond = secondTarget.revealInPage;
      fireEvent.click(screen.getByTestId('translation-peek-show-in-page'));
      expect(revealSecond).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('translation-peek')).not.toBeInTheDocument();
      expect(store.getState().readingPreferences.epubBilingualView).toBe('original');
    });

    it('shows a dismissible notice when a hidden translation or original is revealed and lets the user show both in one click', async () => {
      engine.isBilingual = true;
      const { store, documentId } = await setup();
      await store.getState().updateReadingPreferences({ epubBilingualView: 'original' });
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      expect(screen.queryByTestId('hidden-translation-revealed-notice')).not.toBeInTheDocument();

      act(() => engine.emitHiddenTranslationRevealed(true, 'translation'));
      const notice = screen.getByTestId('hidden-translation-revealed-notice');
      expect(notice).toHaveTextContent(/temporarily shown/i);

      // Dismissing closes the notice without changing the global preference.
      fireEvent.click(within(notice).getByRole('button', { name: 'Close notice' }));
      expect(screen.queryByTestId('hidden-translation-revealed-notice')).not.toBeInTheDocument();
      expect(store.getState().readingPreferences.epubBilingualView).toBe('original');

      // A subsequent reveal shows the notice again; clicking "Show translation" restores Both.
      act(() => engine.emitHiddenTranslationRevealed(true, 'translation'));
      const reopenedNotice = screen.getByTestId('hidden-translation-revealed-notice');
      fireEvent.click(within(reopenedNotice).getByRole('button', { name: 'Show translation' }));
      await waitFor(() =>
        expect(store.getState().readingPreferences.epubBilingualView).toBe('both'),
      );
      expect(screen.queryByTestId('hidden-translation-revealed-notice')).not.toBeInTheDocument();

      // In Translation view, revealing a hidden original says "Original text was temporarily shown" + "Show both".
      await store.getState().updateReadingPreferences({ epubBilingualView: 'translation' });
      act(() => engine.emitHiddenTranslationRevealed(true, 'original'));
      const origNotice = screen.getByTestId('hidden-translation-revealed-notice');
      expect(origNotice).toHaveTextContent(/Original text was temporarily shown/i);
      fireEvent.click(within(origNotice).getByRole('button', { name: 'Show both' }));
      await waitFor(() =>
        expect(store.getState().readingPreferences.epubBilingualView).toBe('both'),
      );
    });

    it('passes revealHiddenTranslation=false for reopen and history Back/Forward, and allows reveal for TOC/links (#280)', async () => {
      engine.isBilingual = true;
      const { backend, store, documentId } = await setup();
      await backend.updateDocumentCursor(documentId, {
        format: 'epub',
        cfiRange: FAR_CFI,
        chapterHref: 'OEBPS/chapter2.xhtml',
      });
      const reopened = await reopen(backend);
      render(<Harness store={reopened} documentId={documentId} />);
      await opened();

      // Reopen passes revealHiddenTranslation: false.
      expect(engine.displayCalls[0]).toEqual({
        target: FAR_CFI,
        revealHiddenTranslation: false,
      });

      // Emit a rendered location, then jump via TOC (explicit jump -> default reveal allowed).
      act(() => engine.emitLocation({ cfi: FAR_CFI, href: 'OEBPS/chapter2.xhtml' }));
      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      fireEvent.click(screen.getByRole('treeitem', { name: 'One' }));
      await waitFor(() =>
        expect(engine.displayCalls.at(-1)).toEqual({
          target: 'OEBPS/chapter1.xhtml',
        }),
      );

      // Back navigation passes revealHiddenTranslation: false.
      act(() => engine.emitLocation({ cfi: CFI, href: 'OEBPS/chapter1.xhtml' }));
      fireEvent.keyDown(window, { key: '[', metaKey: true });
      await waitFor(() =>
        expect(engine.displayCalls.at(-1)).toEqual({
          target: FAR_CFI,
          revealHiddenTranslation: false,
        }),
      );

      // Forward navigation also passes revealHiddenTranslation: false.
      act(() => engine.emitLocation({ cfi: FAR_CFI, href: 'OEBPS/chapter2.xhtml' }));
      fireEvent.keyDown(window, { key: ']', metaKey: true });
      await waitFor(() =>
        expect(engine.displayCalls.at(-1)).toEqual({
          target: CFI,
          revealHiddenTranslation: false,
        }),
      );
      void store;
    });

    it('swaps original and translation via button/command and persists per book across reopen (#277)', async () => {
      engine.isBilingual = true;
      const { backend, store, documentId } = await setup();
      const { unmount } = render(<Harness store={store} documentId={documentId} />);
      await opened();

      const swapBtn = screen.getByTestId('epub-translation-swap');
      expect(swapBtn).toHaveAttribute('aria-pressed', 'false');
      expect(commandState('view.swapTranslation').enabled).toBe(true);

      fireEvent.click(swapBtn);
      await waitFor(() =>
        expect(
          store.getState().documents.find((d) => d.id === documentId)?.epubBilingualSwapped,
        ).toBe(true),
      );
      expect(swapBtn).toHaveAttribute('aria-pressed', 'true');
      expect(engine.setBilingualSwapped).toHaveBeenLastCalledWith(true);

      // Reopening the book restores the persisted per-book swap preference.
      unmount();
      const reopened = await reopen(backend);
      render(<Harness store={reopened} documentId={documentId} />);
      await opened();
      expect(screen.getByTestId('epub-translation-swap')).toHaveAttribute('aria-pressed', 'true');
    });

    it('updates minutes left immediately when hiding translations without changing % of book (#284)', async () => {
      engine.isBilingual = true;
      engine.measure = vi.fn(async (index: number) =>
        index === 0
          ? { characters: 14_000, cjk: 2_400, primaryCharacters: 9_100, primaryCjk: 0 }
          : { characters: 14_000, cjk: 2_400, primaryCharacters: 9_100, primaryCjk: 0 },
      );
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      act(() =>
        engine.emitLocation({
          cfi: CFI,
          href: 'OEBPS/chapter1.xhtml',
          page: 1,
          totalPages: 10,
          chapterIndex: 0,
          totalChapters: 2,
          chapterStart: 0,
          chapterEnd: 0,
        }),
      );

      await waitFor(() => expect(engine.measure).toHaveBeenCalledTimes(2));
      const readout = screen.getByTestId('reader-footer-readout');
      // Cycle from pages left to minutes left.
      fireEvent.click(readout);
      await waitFor(() => expect(readout).toHaveTextContent('About 17 minutes left in chapter'));
      expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '0');

      // Hide translations via bilingual menu: minutes left drops immediately from 17 to 7 while % of book stays 0%.
      fireEvent.click(screen.getByTestId('epub-translation-toggle'));
      fireEvent.click(screen.getByTestId('bilingual-view-original'));
      await waitFor(() => expect(readout).toHaveTextContent('About 7 minutes left in chapter'));
      expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '0');
    });

    it('recomputes minutes left when toggling trilingual languages and includes untranslated prose in Translation view (#286)', async () => {
      engine.isBilingual = true;
      engine.bilingualLanguages = { primary: 'en', secondary: ['zh', 'ja'] };
      const triBreakdown = {
        unpaired: { characters: 2_600, cjk: 0 },
        pairedPrimary: { 'ja zh': { characters: 6_500, cjk: 0 } },
        secondary: {
          zh: { characters: 1_200, cjk: 1_200 },
          ja: { characters: 6_000, cjk: 6_000 },
        },
      };
      engine.measure = vi.fn(async () => ({
        characters: 16_300,
        cjk: 7_200,
        primaryCharacters: 9_100,
        primaryCjk: 0,
        bilingualBreakdown: triBreakdown,
      }));
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      act(() =>
        engine.emitLocation({
          cfi: CFI,
          href: 'OEBPS/chapter1.xhtml',
          page: 1,
          totalPages: 10,
          chapterIndex: 0,
          totalChapters: 2,
          chapterStart: 0,
          chapterEnd: 0,
        }),
      );
      await waitFor(() => expect(engine.measure).toHaveBeenCalledTimes(2));
      const readout = screen.getByTestId('reader-footer-readout');
      fireEvent.click(readout);
      // Both with zh + ja: 9100 Latin (1300/min = 7) + 7200 CJK (300/min = 24) => 31 min.
      await waitFor(() => expect(readout).toHaveTextContent('About 31 minutes left in chapter'));

      // Uncheck long Japanese translation: drops immediately to 9100 Latin (7) + 1200 CJK (4) => 11 min.
      fireEvent.click(screen.getByTestId('epub-translation-toggle'));
      fireEvent.click(screen.getByTestId('bilingual-lang-ja'));
      await waitFor(() => expect(readout).toHaveTextContent('About 11 minutes left in chapter'));

      // Switch to Translation view (still only Chinese enabled):
      // counts untranslated prose (2600 Latin = 2 min) + Chinese (1200 CJK = 4 min) => 6 min.
      fireEvent.click(screen.getByTestId('bilingual-view-translation'));
      await waitFor(() => expect(readout).toHaveTextContent('About 6 minutes left in chapter'));
    });

    it('shows hidden translation match count in Find and navigates to a match on Show translation (#285)', async () => {
      engine.isBilingual = true;
      const originalChapters = engine.chapters;
      try {
        engine.chapters = [
          {
            href: 'OEBPS/chapter1.xhtml',
            label: 'One',
            cfi: CFI,
            text: 'English only original text.',
          },
          {
            href: 'OEBPS/chapter2.xhtml',
            label: 'Two',
            cfi: FAR_CFI,
            text: 'Second chapter original text.',
          },
        ];
        engine.hiddenMatchCounts.set(0, 3);
        const { store, documentId } = await setup();
        await store.getState().updateReadingPreferences({ epubBilingualView: 'original' });
        render(<Harness store={store} documentId={documentId} />);
        await opened();

        const searchInput = screen.getByTestId('search-input');
        fireEvent.change(searchInput, { target: { value: '量子' } });
        await waitFor(() =>
          expect(screen.getByTestId('search-status')).toHaveTextContent(
            'No matches · 3 in hidden translation',
          ),
        );

        // Clicking Show translation enables both views, updates chapter text to match, and jumps.
        engine.hiddenMatchCounts.clear();
        engine.chapters = [
          {
            href: 'OEBPS/chapter1.xhtml',
            label: 'One',
            cfi: CFI,
            text: 'English only original text. 量子力学解释原子。',
          },
          {
            href: 'OEBPS/chapter2.xhtml',
            label: 'Two',
            cfi: FAR_CFI,
            text: 'Second chapter original text.',
          },
        ];
        engine.displayed.length = 0;
        fireEvent.click(screen.getByTestId('search-show-translation'));
        await waitFor(() =>
          expect(store.getState().readingPreferences.epubBilingualView).toBe('both'),
        );
        await waitFor(() =>
          expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'),
        );
        await waitFor(() => expect(engine.displayed).toContain(CFI));
      } finally {
        engine.chapters = originalChapters;
      }
    });

    it('renders plain-language error views with Close tab and Relink file for damaged and DRM EPUBs (#237)', async () => {
      const { store, documentId } = await setup();
      const onCloseTab = vi.fn();
      const onRelinkFile = vi.fn();

      // 1. Damaged EPUB error
      vi.mocked(openEpubDocument).mockRejectedValueOnce(
        new EpubOpenError(
          'invalid-epub',
          "This file isn't a readable EPUB. It may be damaged or incomplete.",
          'ZIP end-of-central-directory record not found.',
        ),
      );
      const damaged = render(
        <Harness
          store={store}
          documentId={documentId}
          onCloseTab={onCloseTab}
          onRelinkFile={onRelinkFile}
        />,
      );
      const damagedAlert = await screen.findByTestId('epub-open-error');
      expect(damagedAlert).toHaveAttribute('role', 'alert');
      expect(damagedAlert).toHaveAttribute('data-error-kind', 'invalid-epub');
      expect(damagedAlert).toHaveTextContent('Could not open book');
      expect(damagedAlert).toHaveTextContent(
        "This file isn't a readable EPUB. It may be damaged or incomplete.",
      );
      fireEvent.click(screen.getByTestId('epub-error-close-tab'));
      fireEvent.click(screen.getByTestId('epub-error-relink-button'));
      expect(onCloseTab).toHaveBeenCalledTimes(1);
      expect(onRelinkFile).toHaveBeenCalledTimes(1);
      damaged.unmount();

      // 2. DRM EPUB error
      vi.mocked(openEpubDocument).mockRejectedValueOnce(
        new EpubOpenError(
          'drm',
          'This book is protected by DRM, and SynapseRead can only open DRM-free EPUBs.',
          'META-INF/encryption.xml declares encrypted content documents.',
        ),
      );
      render(
        <Harness
          store={store}
          documentId={documentId}
          onCloseTab={onCloseTab}
          onRelinkFile={onRelinkFile}
        />,
      );
      const drmAlert = await screen.findByTestId('epub-open-error');
      expect(drmAlert).toHaveAttribute('data-error-kind', 'drm');
      expect(drmAlert).toHaveTextContent(
        'This book is protected by DRM, and SynapseRead can only open DRM-free EPUBs.',
      );
    });

    it('scrolls across chapter boundaries with edge-settle latch and shows Previous/Next buttons in Scroll mode (#258)', async () => {
      const { store, documentId } = await setup();
      const prevSlot = document.createElement('div');
      const nextSlot = document.createElement('div');
      const baseScrollNavSlots = engine.scrollNavSlots;
      engine.scrollNavSlots = { prev: prevSlot, next: nextSlot };

      try {
        render(<Harness store={store} documentId={documentId} />);
        await opened();

        // Switch to Scroll mode and attach a mocked `.epub-container` with slots.
        fireEvent.click(screen.getByRole('radio', { name: 'Scroll' }));
        const host = screen.getByTestId('epub-host');
        const scroller = document.createElement('div');
        scroller.className = 'epub-container';
        let scrollTop = 0;
        Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 600 });
        Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1800 });
        Object.defineProperty(scroller, 'scrollTop', {
          configurable: true,
          get: () => scrollTop,
          set: (v: number) => {
            scrollTop = v;
          },
        });
        scroller.append(prevSlot, nextSlot);
        host.appendChild(scroller);

        // Chapter 1: shows Next button, no Previous button.
        act(() =>
          engine.emitLocation({
            cfi: CFI,
            href: 'OEBPS/chapter1.xhtml',
            chapterIndex: 0,
            totalChapters: 2,
          }),
        );
        expect(screen.queryByTestId('epub-scroll-prev-chapter')).not.toBeInTheDocument();
        const nextBtn = screen.getByTestId('epub-scroll-next-chapter');
        expect(nextBtn).toHaveTextContent('Next: Two');

        // Mid-chapter wheel down scrolls natively without turning chapter.
        scrollTop = 400;
        const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000);
        try {
          expect(engine.emitWheel({ deltaX: 0, deltaY: 120, ctrlKey: false })).toBe(false);
          expect(engine.next).not.toHaveBeenCalled();

          // Arriving at bottom within EDGE_SETTLE_MS (250 ms) stays latched on Chapter 1.
          scrollTop = 1200;
          nowSpy.mockReturnValue(1100);
          expect(engine.emitWheel({ deltaX: 0, deltaY: 120, ctrlKey: false })).toBe(false);
          expect(engine.next).not.toHaveBeenCalled();

          // After pausing past 250 ms at bottom, scrolling down crosses to Chapter 2.
          nowSpy.mockReturnValue(1400);
          let turned = false;
          act(() => {
            turned = engine.emitWheel({ deltaX: 0, deltaY: 120, ctrlKey: false });
          });
          expect(turned).toBe(true);
          await waitFor(() => expect(engine.next).toHaveBeenCalledTimes(1));

          // Simulate landing at top of Chapter 2: Previous button visible, no Next button.
          scrollTop = 0;
          act(() =>
            engine.emitLocation({
              cfi: FAR_CFI,
              href: 'OEBPS/chapter2.xhtml',
              chapterIndex: 1,
              totalChapters: 2,
            }),
          );
          expect(screen.queryByTestId('epub-scroll-next-chapter')).not.toBeInTheDocument();
          const prevBtn = screen.getByTestId('epub-scroll-prev-chapter');
          expect(prevBtn).toHaveTextContent('Previous: One');

          // Scrolling up past top after edge settle crosses back to Chapter 1.
          nowSpy.mockReturnValue(2000);
          let turnedBack = false;
          act(() => {
            turnedBack = engine.emitWheel({ deltaX: 0, deltaY: -120, ctrlKey: false });
          });
          expect(turnedBack).toBe(true);
          await waitFor(() => expect(engine.previous).toHaveBeenCalledTimes(1));

          // Clicking Previous button navigates directly to Chapter 1.
          engine.displayed.length = 0;
          fireEvent.click(prevBtn);
          await waitFor(() => expect(engine.displayed).toContain('OEBPS/chapter1.xhtml'));

          // Returning to Two pages hides Scroll chapter nav buttons.
          fireEvent.click(screen.getByRole('radio', { name: 'Two pages' }));
          expect(screen.queryByTestId('epub-scroll-prev-chapter')).not.toBeInTheDocument();
          expect(screen.queryByTestId('epub-scroll-next-chapter')).not.toBeInTheDocument();
        } finally {
          nowSpy.mockRestore();
        }
      } finally {
        engine.scrollNavSlots = baseScrollNavSlots;
      }
    });

    it('keeps Scroll Previous button label and target href aligned when two chapters share an XHTML file (#258)', async () => {
      const { store, documentId } = await setup();
      const prevSlot = document.createElement('div');
      const nextSlot = document.createElement('div');
      const baseScrollNavSlots = engine.scrollNavSlots;
      const baseLogicalChapters = engine.logicalChapters;
      const baseChapters = engine.chapters;
      engine.scrollNavSlots = { prev: prevSlot, next: nextSlot };
      engine.chapters = [
        { href: 'OEBPS/part1.xhtml', label: 'Chapter A', cfi: CFI, text: 'Chapter A and B' },
        { href: 'OEBPS/part2.xhtml', label: 'Chapter C', cfi: FAR_CFI, text: 'Chapter C' },
      ];
      engine.logicalChapters = [
        {
          index: 0,
          spineIndex: 0,
          spineHref: 'OEBPS/part1.xhtml',
          targetHref: 'OEBPS/part1.xhtml#ch-a',
          tocId: 'toc-a',
          label: 'Chapter A',
          isSplitSpine: true,
          subIndex: 0,
          subCount: 2,
          startFragment: 'ch-a',
          nextChapterFragment: 'ch-b',
          startCfi: CFI,
          nextChapterStartCfi: null,
          startCharOffset: 0,
          endCharOffset: 500,
          startCjkOffset: 0,
          endCjkOffset: 0,
          spineTotalChars: 1000,
          spineTotalCjk: 0,
        },
        {
          index: 1,
          spineIndex: 0,
          spineHref: 'OEBPS/part1.xhtml',
          targetHref: 'OEBPS/part1.xhtml#ch-b',
          tocId: 'toc-b',
          label: 'Chapter B',
          isSplitSpine: true,
          subIndex: 1,
          subCount: 2,
          startFragment: 'ch-b',
          nextChapterFragment: null,
          startCfi: null,
          nextChapterStartCfi: null,
          startCharOffset: 500,
          endCharOffset: 1000,
          startCjkOffset: 0,
          endCjkOffset: 0,
          spineTotalChars: 1000,
          spineTotalCjk: 0,
        },
        {
          index: 2,
          spineIndex: 1,
          spineHref: 'OEBPS/part2.xhtml',
          targetHref: 'OEBPS/part2.xhtml',
          tocId: 'toc-c',
          label: 'Chapter C',
          isSplitSpine: false,
          subIndex: 0,
          subCount: 1,
          startFragment: null,
          nextChapterFragment: null,
          startCfi: FAR_CFI,
          nextChapterStartCfi: null,
          startCharOffset: 0,
          endCharOffset: 600,
          startCjkOffset: 0,
          endCjkOffset: 0,
          spineTotalChars: 600,
          spineTotalCjk: 0,
        },
      ];

      try {
        render(<Harness store={store} documentId={documentId} />);
        await opened();

        fireEvent.click(screen.getByRole('radio', { name: 'Scroll' }));
        const host = screen.getByTestId('epub-host');
        const scroller = document.createElement('div');
        scroller.className = 'epub-container';
        scroller.append(prevSlot, nextSlot);
        host.appendChild(scroller);

        // On Chapter C (spine 1), Previous must both say "Chapter B" and jump to `part1.xhtml#ch-b`.
        act(() =>
          engine.emitLocation({
            cfi: FAR_CFI,
            href: 'OEBPS/part2.xhtml',
            chapterIndex: 1,
            totalChapters: 2,
            tocChapterIndex: 2,
            tocTotalChapters: 3,
            tocEntryId: 'toc-c',
            tocEntryLabel: 'Chapter C',
          }),
        );
        const prevBtn = screen.getByTestId('epub-scroll-prev-chapter');
        expect(prevBtn).toHaveTextContent('Previous: Chapter B');
        engine.displayed.length = 0;
        fireEvent.click(prevBtn);
        await waitFor(() => expect(engine.displayed).toContain('OEBPS/part1.xhtml#ch-b'));
      } finally {
        engine.scrollNavSlots = baseScrollNavSlots;
        engine.logicalChapters = baseLogicalChapters;
        engine.chapters = baseChapters;
      }
    });

    it('opens ExternalLinkCard with Copy Link, restores chapter link focus on Escape, and falls back to reader host when unloaded (#236)', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      });

      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await opened();

      const restoreMounted = vi.fn(() => true);
      act(() =>
        engine.emitExternalLink('https://example.org/docs', {
          rect: { top: 120, left: 160, bottom: 138, right: 260 },
          restoreFocus: restoreMounted,
        }),
      );

      const card = await screen.findByTestId('external-link-card');
      expect(within(card).getByTestId('external-link-url')).toHaveTextContent(
        'https://example.org/docs',
      );
      const copyBtn = within(card).getByTestId('external-link-copy');
      fireEvent.click(copyBtn);
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('https://example.org/docs'));
      await waitFor(() => expect(copyBtn).toHaveTextContent('Copied'));

      fireEvent.keyDown(copyBtn, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByTestId('external-link-card')).toBeNull());
      expect(restoreMounted).toHaveBeenCalledTimes(1);

      // When the chapter has unloaded (restoreFocus returns false), Escape falls back to epub-host.
      const restoreUnloaded = vi.fn(() => false);
      act(() =>
        engine.emitExternalLink('https://example.org/unloaded', {
          rect: { top: 120, left: 160, bottom: 138, right: 260 },
          restoreFocus: restoreUnloaded,
        }),
      );
      const unloadedCopyBtn = within(await screen.findByTestId('external-link-card')).getByTestId(
        'external-link-copy',
      );
      fireEvent.keyDown(unloadedCopyBtn, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByTestId('external-link-card')).toBeNull());
      expect(restoreUnloaded).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(screen.getByTestId('epub-host'));
    });
  });
});
