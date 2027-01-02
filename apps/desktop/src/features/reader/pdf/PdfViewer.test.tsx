import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { type NodeProps, ReactFlowProvider } from '@xyflow/react';
import { useMemo } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { forgetRecentCommandRuns, runCommand } from '@/features/commands/registry';
import { InspectorPane } from '@/features/inspector/InspectorPane';
import { type CardFlowNode, CardNode } from '@/features/mindmap/CardNode';
import { SEARCH_HIGHLIGHT_ID } from '@/features/reader/DocumentSearch';
import { PAGE_TURN_ANIMATION_ID, SCRUB_IDLE_MS } from '@/features/reader/paging/pageTurn';
import { PULSE_MS } from '@/features/reader/pulse';
import { INFO_NOTICE_MS, NOTICE_FADE_MS } from '@/features/reader/ReaderNotice';
import { createMemoryBackend } from '@/lib/backend/memoryBackend';
import {
  createStudySyncStore,
  selectBookmarks,
  selectDocumentAnnotations,
  selectHighlights,
  useStudySyncStore,
} from '@/stores/useStudySyncStore';
import {
  DEFAULT_READING_PREFERENCES,
  type PdfAnchor,
  type PdfLayout,
  type ReadingPreferences,
} from '@/types/domain';

import type {
  OpenPdfDocumentOptions,
  PdfOutlineItem,
  PdfPageAnnotations,
  PdfPageText,
} from './pdfEngine';
import { getBoundedLru, MAX_CACHED_TEXT_PAGES, setBoundedLru } from './pdfGeometry';
import { PdfViewer } from './PdfViewer';
import { WHEEL_ZOOM_IDLE_MS } from './usePinchZoom';

// jsdom cannot run pdf.js or draw a canvas: this replaces only the engine seam, and
// `pnpm e2e` drives the real one. Everything above that seam here is real.
const engineState = vi.hoisted(() => ({
  usesRealWorker: true,
  pageCount: 5,
  opened: 0,
  destroyed: 0,
  outline: [] as PdfOutlineItem[],
  pageTextGate: null as (() => Promise<void>) | null,
  pageTextCalls: 0,
  pageSearchTextCalls: 0,
  useFastSearchText: false,
  pageAnnotations: new Map<number, PdfPageAnnotations>(),
  /** Holds back one page's annotations until the test resolves it. */
  pageAnnotationsGate: new Map<number, Promise<void>>(),
  pageLabels: null as string[] | null,
  pageLabelsGate: null as (() => Promise<void>) | null,
  metadataTitle: null as string | null,
  /** Runs added to a page's text, such as a footnote marker. */
  extraRuns: new Map<number, PdfPageText['runs']>(),
  /** Optional full override for a page's runs, for testing changed PDF content (#181). */
  overrideRuns: new Map<number, PdfPageText['runs']>(),
  /** Optional raw PdfPageText override (e.g. failed or partial glyph measurement, #181). */
  overridePageText: new Map<number, PdfPageText>(),
  /** Optional page size overrides for mixed-spread layout tests (#220, #226). */
  overridePageSizes: new Map<number, { width: number; height: number }>(),
  /** Page indices whose text reads throw, to verify unreadable pages stay unknown (#216). */
  failingSearchPages: new Set<number>(),
  /** When set, mocked `openPdfDocument` prompts via `onPassword` until this password is given (#201). */
  requiredPassword: null as string | null,
  /** When set, mocked `openPdfDocument` rejects with this error (#201). */
  openError: null as unknown,
  /** Count of aborted `openPdfDocument` calls (#201). */
  abortedOpens: 0,
}));

function withDefaultCharRects(runs: PdfPageText['runs']): PdfPageText['runs'] {
  return runs.map((run) => {
    if (run.charRects !== undefined) return run;
    const chars = Array.from(run.text);
    const step = chars.length > 0 ? run.rect.width / chars.length : 0;
    return {
      ...run,
      charRects: chars.map((_, index) => ({
        x: run.rect.x + step * index,
        y: run.rect.y,
        width: step,
        height: run.rect.height,
      })),
    };
  });
}

const PNG = 'iVBORw0KGgoAAAA';

vi.mock('./pdfEngine', () => ({
  cropCanvasToPng: vi.fn(() => PNG),
  openPdfDocument: vi.fn(async (_source: unknown, options?: OpenPdfDocumentOptions) => {
    engineState.opened += 1;
    if (engineState.openError !== null) {
      throw engineState.openError;
    }
    if (engineState.requiredPassword !== null) {
      const expectedPassword = engineState.requiredPassword;
      const signal = options?.signal;
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          engineState.abortedOpens += 1;
          reject(new DOMException('PDF open aborted', 'AbortError'));
          return;
        }
        const onAbort = () => {
          engineState.abortedOpens += 1;
          reject(new DOMException('PDF open aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        const ask = (reason: 'need-password' | 'incorrect-password') => {
          if (signal?.aborted) return;
          if (!options?.onPassword) {
            signal?.removeEventListener('abort', onAbort);
            const err = new Error(
              reason === 'incorrect-password' ? 'Incorrect Password' : 'No password given',
            );
            err.name = 'PasswordException';
            reject(err);
            return;
          }
          options.onPassword((submitted) => {
            if (signal?.aborted) return;
            if (submitted === expectedPassword) {
              signal?.removeEventListener('abort', onAbort);
              resolve();
            } else {
              ask('incorrect-password');
            }
          }, reason);
        };
        ask('need-password');
      });
    }
    const done = () => ({ promise: Promise.resolve(), cancel() {} });
    return {
      get pageCount() {
        return engineState.pageCount;
      },
      get usesRealWorker() {
        return engineState.usesRealWorker;
      },
      getOutline: async () => engineState.outline,
      getPageLabels: async () => {
        if (engineState.pageLabelsGate) {
          await engineState.pageLabelsGate();
        }
        return engineState.pageLabels;
      },
      getMetadataTitle: async () => engineState.metadataTitle,
      getPageAnnotations: async (pageIndex: number): Promise<PdfPageAnnotations> => {
        await engineState.pageAnnotationsGate.get(pageIndex);
        return (
          engineState.pageAnnotations.get(pageIndex) ?? {
            links: [],
            embeddedAnnotations: [],
            unsupportedSubtypes: [],
          }
        );
      },
      getPageText: async (pageIndex: number): Promise<PdfPageText> => {
        engineState.pageTextCalls += 1;
        if (engineState.pageTextGate) {
          await engineState.pageTextGate();
        }
        const rawOverride = engineState.overridePageText.get(pageIndex);
        if (rawOverride) {
          return rawOverride;
        }
        const overridden = engineState.overrideRuns.get(pageIndex);
        if (overridden) {
          return { pageIndex, hasGlyphGeometry: true, runs: withDefaultCharRects(overridden) };
        }
        return {
          pageIndex,
          hasGlyphGeometry: true,
          runs: withDefaultCharRects([
            {
              text: `First line of page ${pageIndex}`,
              rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.03 },
              hasEOL: true,
            },
            {
              text:
                pageIndex === 4
                  ? `Second line of page ${pageIndex} with 汉字 and Fox`
                  : `Second line of page ${pageIndex}`,
              rect: { x: 0.1, y: 0.4, width: 0.6, height: 0.03 },
            },
            ...(engineState.extraRuns.get(pageIndex) ?? []),
          ]),
        };
      },
      pageSize: async (index: number) =>
        engineState.overridePageSizes.get(index) ??
        (index === 3 ? { width: 306, height: 400 } : { width: 612, height: 800 }),
      ...(engineState.useFastSearchText
        ? {
            getPageSearchText: async (pageIndex: number): Promise<PdfPageText> => {
              engineState.pageSearchTextCalls += 1;
              if (engineState.failingSearchPages.has(pageIndex)) {
                throw new Error(`failed to read page ${pageIndex}`);
              }
              const rawOverride = engineState.overridePageText.get(pageIndex);
              if (rawOverride) return rawOverride;
              const overridden = engineState.overrideRuns.get(pageIndex);
              if (overridden) {
                return { pageIndex, hasGlyphGeometry: false, runs: overridden };
              }
              return {
                pageIndex,
                hasGlyphGeometry: false,
                runs: [
                  {
                    text: `First line of page ${pageIndex}`,
                    rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.03 },
                    hasEOL: true,
                  },
                  {
                    text:
                      pageIndex === 4
                        ? `Second line of page ${pageIndex} with 汉字 and Fox`
                        : `Second line of page ${pageIndex}`,
                    rect: { x: 0.1, y: 0.4, width: 0.6, height: 0.03 },
                  },
                ],
              };
            },
          }
        : {}),
      renderPage: done,
      renderTextLayer(pageIndex: number, container: HTMLElement) {
        container.replaceChildren();
        if (engineState.failingSearchPages.has(pageIndex)) {
          return {
            promise: Promise.reject(new Error(`failed to render text layer ${pageIndex}`)),
            cancel() {},
          };
        }
        const rawOverride = engineState.overridePageText.get(pageIndex);
        const overridden = engineState.overrideRuns.get(pageIndex);
        const lines = rawOverride
          ? rawOverride.runs.map((run) => run.text)
          : overridden
            ? overridden.map((run) => run.text)
            : [`First line of page ${pageIndex}`, `Second line of page ${pageIndex}`];
        for (const line of lines) {
          const span = document.createElement('span');
          span.textContent = line;
          container.append(span, document.createElement('br'));
        }
        return done();
      },
      destroy() {
        engineState.destroyed += 1;
      },
    };
  }),
}));

const PANE_PX = 636; // 12 px of padding either side leaves 612, so scale is exactly 1.
const VIEWPORT_PX = 600;
const GAP_PX = 12;
const PAGE_PX = 800;

type Store = ReturnType<typeof createStudySyncStore>;

function Harness({
  store,
  documentId,
  isActive = true,
  chromeHidden = false,
  preferences,
  onPreferencesChange,
  onDocumentTitle,
  onCloseTab,
  onRelinkFile,
  isRelinking,
}: {
  store: Store;
  documentId: string;
  isActive?: boolean;
  chromeHidden?: boolean;
  preferences?: ReadingPreferences;
  onPreferencesChange?: (patch: Partial<ReadingPreferences>) => void;
  onDocumentTitle?: (title: string, sourceFileHash: string) => void;
  onCloseTab?: () => void;
  onRelinkFile?: () => void;
  isRelinking?: boolean;
}) {
  const state = store();
  const document = state.documents.find((candidate) => candidate.id === documentId);
  // As ReaderPane does: the layout comes from the store once loaded.
  const pdfLayout = state.pdfLayouts[documentId];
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
  if (document?.format !== 'pdf') throw new Error('expected a pdf document');
  return (
    <PdfViewer
      document={{ ...document, format: 'pdf' }}
      isActive={isActive}
      {...(chromeHidden ? { chromeHidden } : {})}
      content={state.content}
      highlights={highlights}
      jumpRequest={state.jumpRequest?.documentId === documentId ? state.jumpRequest : null}
      onSelectionChange={state.setSelection}
      onJumpHandled={state.completeJump}
      onCursorChange={(anchor) => state.reportCursor(documentId, anchor)}
      {...(preferences ? { preferences } : {})}
      {...(onPreferencesChange ? { onPreferencesChange } : {})}
      {...(pdfLayout
        ? {
            pdfLayout,
            onPdfLayoutChange: (layout: PdfLayout) => void state.savePdfLayout(documentId, layout),
          }
        : {})}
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
      {...(isRelinking !== undefined ? { isRelinking } : {})}
    />
  );
}

const setup = async () => {
  const backend = createMemoryBackend({ library: { '/books/book.pdf': new Uint8Array([1]) } });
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

const scroller = () => screen.findByTestId('pdf-scroll');

const pageElement = (index: number) =>
  waitFor(() => {
    const page = document.querySelector<HTMLElement>(`[data-page-index="${index}"]`);
    if (!page?.querySelector('.textLayer span')) throw new Error(`page ${index} is not rendered`);
    return page;
  });

const textNode = (page: HTMLElement, line: number) =>
  page.querySelectorAll('.textLayer span')[line]?.firstChild as Text;

/** Selects DOM text from one point to another, and notifies as a browser would. */
const select = (start: [Text, number], end: [Text, number]) => {
  const range = document.createRange();
  range.setStart(...start);
  range.setEnd(...end);
  const selection = window.getSelection() as Selection;
  selection.removeAllRanges();
  selection.addRange(range);
  act(() => void document.dispatchEvent(new Event('selectionchange')));
};

const scrollTo = async (top: number) => {
  const element = await scroller();
  element.scrollTop = top;
  act(() => void element.dispatchEvent(new Event('scroll')));
};

describe('PdfViewer', () => {
  beforeEach(() => {
    engineState.usesRealWorker = true;
    engineState.pageCount = 5;
    engineState.opened = 0;
    engineState.destroyed = 0;
    engineState.pageTextGate = null;
    engineState.pageTextCalls = 0;
    engineState.pageSearchTextCalls = 0;
    engineState.useFastSearchText = false;
    engineState.pageAnnotations = new Map();
    engineState.pageAnnotationsGate = new Map();
    engineState.pageLabels = null;
    engineState.pageLabelsGate = null;
    engineState.metadataTitle = null;
    engineState.extraRuns = new Map();
    engineState.overrideRuns = new Map();
    engineState.overridePageText = new Map();
    engineState.overridePageSizes = new Map();
    engineState.failingSearchPages = new Set();
    engineState.requiredPassword = null;
    engineState.openError = null;
    engineState.abortedOpens = 0;
    engineState.outline = [
      {
        id: 'outline-0',
        title: 'Part One',
        pageIndex: 0,
        children: [{ id: 'outline-0-0', title: 'Blue Box Section', pageIndex: 2, children: [] }],
      },
      { id: 'outline-1', title: 'Part Two', pageIndex: 3, children: [] },
    ];
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(PANE_PX);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(VIEWPORT_PX);
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(100_000);
    Element.prototype.scrollTo = function (this: Element, options) {
      this.scrollTop = (options as ScrollToOptions).top ?? 0;
      this.dispatchEvent(new Event('scroll'));
    };
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ) {
      if (this.matches('[data-page-index], [data-testid="pdf-capture-surface"]')) {
        return { left: 100, top: 50, width: 612, height: 800 } as DOMRect;
      }
      return { left: 0, top: 0, width: 0, height: 0 } as DOMRect;
    });
    // Each line of the fake text layer sits at a known place on the page.
    Range.prototype.getClientRects = function (this: Range) {
      const span = this.startContainer.parentElement as Element;
      const line = [...(span.parentElement as Element).children]
        .filter((child) => child.tagName === 'SPAN')
        .indexOf(span);
      const rect = {
        left: 100 + 61.2 + this.startOffset,
        top: 50 + 80 + line * 40,
        width: this.endOffset - this.startOffset,
        height: 16,
      };
      return [rect] as unknown as DOMRectList;
    };
  });

  afterEach(() => {
    window.getSelection()?.removeAllRanges();
  });

  it('gives the page the keyboard on open and on tab activation, unless a field has focus', async () => {
    const { store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} isActive={false} />);
    const surface = await scroller();
    expect(surface).not.toHaveFocus();

    view.rerender(<Harness store={store} documentId={documentId} isActive />);
    await waitFor(() => expect(screen.getByTestId('pdf-scroll')).toHaveFocus());

    // Switching tabs while typing must not take the keyboard away from the field.
    const field = screen.getByTestId('search-input') as HTMLInputElement;
    field.focus();
    view.rerender(<Harness store={store} documentId={documentId} isActive={false} />);
    view.rerender(<Harness store={store} documentId={documentId} isActive />);
    expect(field).toHaveFocus();
  });

  it('runs text selection -> normalized anchor -> persist -> reopen', async () => {
    const { backend, store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} />);
    const page = await pageElement(0);
    const node = textNode(page, 0);

    select([node, 0], [node, 10]);
    const selection = store.getState().selection;
    expect(selection?.text).toBe('First line');
    expect(selection?.imagePng).toBeNull();
    expect(selection?.anchor).toEqual({
      format: 'pdf',
      pageIndex: 0,
      rects: [{ x: 0.1, y: 0.1, width: expect.closeTo(10 / 612, 5), height: 0.02 }],
    });

    await act(() => store.getState().excerptSelection());
    const annotationId = store.getState().annotations[0]?.id as string;
    const painted = page.querySelector<HTMLElement>(`[data-annotation-id="${annotationId}"]`);
    expect(painted?.style.left).toBe('10%');
    expect(painted?.style.top).toBe('10%');
    view.unmount();

    const reopened = await reopen(backend);
    render(<Harness store={reopened} documentId={documentId} />);
    const repainted = await pageElement(0);
    expect(repainted.querySelector(`[data-annotation-id="${annotationId}"]`)).not.toBeNull();
  });

  it('tints page canvases for a Dark theme without changing the bitmap', async () => {
    const { store, documentId } = await setup();
    const dark: ReadingPreferences = {
      ...DEFAULT_READING_PREFERENCES,
      theme: 'dark',
      tintPdfPages: true,
    };
    const view = render(<Harness store={store} documentId={documentId} preferences={dark} />);
    const page = await pageElement(0);
    const canvas = page.querySelector('canvas');
    expect(canvas).not.toBeNull();
    expect(getComputedStyle(canvas as HTMLElement).filter).toContain('invert');
    expect(page.dataset.pageTint).toBe('on');
    expect(
      document.querySelector('[data-testid="pdf-viewer"]')?.getAttribute('data-tint-pdf'),
    ).toBe('dark');

    // A filled highlight turns translucent while tinted, so the inverted page
    // text stays visible; the untinted page keeps its multiply blending.
    select([textNode(page, 0), 0], [textNode(page, 0), 10]);
    await act(() => store.getState().createAnnotationFromSelection());
    const annotationId = store.getState().annotations[0]?.id as string;
    await waitFor(() => {
      expect(
        page.querySelector<HTMLElement>(`[data-annotation-id="${annotationId}"]`)?.className,
      ).toContain('opacity-40');
    });

    // The page keeps its own colors when the switch is off, and in Light.
    view.rerender(
      <Harness
        store={store}
        documentId={documentId}
        preferences={{ ...dark, tintPdfPages: false }}
      />,
    );
    await waitFor(() => {
      expect(getComputedStyle(canvas as HTMLElement).filter).toBe('none');
      expect(
        page.querySelector<HTMLElement>(`[data-annotation-id="${annotationId}"]`)?.className,
      ).toBe('pointer-events-none absolute mix-blend-multiply');
    });
    expect(page.dataset.pageTint).toBeUndefined();
    view.rerender(
      <Harness store={store} documentId={documentId} preferences={{ ...dark, theme: 'light' }} />,
    );
    await waitFor(() => {
      expect(getComputedStyle(canvas as HTMLElement).filter).toBe('none');
    });
  });

  it('closes the appearance popover when focus mode begins', async () => {
    const { store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    fireEvent.click(await screen.findByRole('button', { name: 'Reading appearance' }));
    expect(await screen.findByTestId('appearance-popover')).toBeInTheDocument();

    view.rerender(<Harness store={store} documentId={documentId} chromeHidden />);
    await waitFor(() => expect(screen.queryByTestId('appearance-popover')).toBeNull());
  });

  it('merges a selection into one rectangle per line, with its line breaks', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    const page = await pageElement(1);

    select([textNode(page, 0), 6], [textNode(page, 1), 6]);
    const selection = store.getState().selection;
    expect(selection?.text).toBe('line of page 1\nSecond');
    expect((selection?.anchor as PdfAnchor).pageIndex).toBe(1);
    expect((selection?.anchor as PdfAnchor).rects).toHaveLength(2);
  });

  it('captures a selection that crosses pages with pageSpans and renders highlights across both pages', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    const first = await pageElement(0);
    const second = await pageElement(1);

    select([textNode(first, 1), 0], [textNode(second, 0), 5]);
    const selection = store.getState().selection;
    const anchor = selection?.anchor as PdfAnchor;
    expect(anchor.pageIndex).toBe(0);
    expect(anchor.pageSpans).toHaveLength(2);
    expect(anchor.pageSpans?.[0]?.pageIndex).toBe(0);
    expect(anchor.pageSpans?.[1]?.pageIndex).toBe(1);
    expect(selection?.text).toBe('Second line of page 0\nFirst');

    await act(() => store.getState().createAnnotationFromSelection());
    const annotationId = store.getState().annotations[0]?.id as string;
    expect(first.querySelector(`[data-annotation-id="${annotationId}"]`)).not.toBeNull();
    expect(second.querySelector(`[data-annotation-id="${annotationId}"]`)).not.toBeNull();
  });

  it('clears the selection when the browser selection collapses', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    const node = textNode(await pageElement(0), 0);
    select([node, 0], [node, 5]);
    expect(store.getState().selection).not.toBeNull();

    window.getSelection()?.removeAllRanges();
    act(() => void document.dispatchEvent(new Event('selectionchange')));
    expect(store.getState().selection).toBeNull();
  });

  describe('rectangle capture', () => {
    const dragCapture = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Capture area' }));
      const surface = (await waitFor(() => {
        const element = document.querySelector(
          '[data-page-index="0"] [data-testid="pdf-capture-surface"]',
        );
        if (!element) throw new Error('no capture surface');
        return element;
      })) as HTMLElement;
      fireEvent.pointerDown(surface, { clientX: 100 + 61.2, clientY: 50 + 80, pointerId: 1 });
      fireEvent.pointerMove(surface, { clientX: 100 + 306, clientY: 50 + 400, pointerId: 1 });
      fireEvent.pointerUp(surface, { clientX: 100 + 306, clientY: 50 + 400, pointerId: 1 });
    };

    it('runs drag -> PNG selection -> stored capture -> reopen', async () => {
      const { backend, store, documentId } = await setup();
      const view = render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);
      await dragCapture();

      const selection = store.getState().selection;
      expect(selection?.text).toBeNull();
      expect(selection?.imagePng).toBe(PNG);
      expect(selection?.locationLabel).toBe('Part One · p. 1');
      const anchor = selection?.anchor as PdfAnchor;
      expect(anchor.rects[0]?.x).toBeCloseTo(0.1, 5);
      expect(anchor.rects[0]?.y).toBeCloseTo(0.1, 5);
      expect(anchor.rects[0]?.width).toBeCloseTo(0.4, 5);
      expect(anchor.rects[0]?.height).toBeCloseTo(0.4, 5);
      expect(screen.getByTestId('pdf-capture-box')).toBeInTheDocument();
      expect(screen.queryByTestId('pdf-capture-surface')).not.toBeInTheDocument();

      await act(() => store.getState().excerptSelection());
      const annotation = store.getState().annotations[0];
      expect(annotation?.excerptImagePath).toBe(`captures/${annotation?.id}.png`);
      expect(annotation?.locationLabel).toBe('Part One · p. 1');
      expect(store.getState().cards[0]?.title).toBe('Figure · Part One · p. 1');
      expect(await store.getState().captureUrl(annotation?.id as string)).toBe(
        `data:image/png;base64,${PNG}`,
      );
      expect(screen.queryByTestId('pdf-capture-box')).not.toBeInTheDocument();
      view.unmount();

      const reopened = await reopen(backend);
      render(<Harness store={reopened} documentId={documentId} />);
      const page = await pageElement(0);
      expect(page.querySelector(`[data-annotation-id="${annotation?.id}"]`)).not.toBeNull();
    });

    it('ignores a stray click', async () => {
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);
      fireEvent.click(await screen.findByRole('button', { name: 'Capture area' }));
      const surface = (await screen.findAllByTestId('pdf-capture-surface'))[0] as HTMLElement;
      fireEvent.pointerDown(surface, { clientX: 200, clientY: 200, pointerId: 1 });
      fireEvent.pointerUp(surface, { clientX: 201, clientY: 201, pointerId: 1 });
      expect(store.getState().selection).toBeNull();
    });

    it('discards a capture when capture mode is turned on again', async () => {
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);
      await dragCapture();
      expect(store.getState().selection).not.toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Capture area' }));
      expect(store.getState().selection).toBeNull();
    });

    it('does not lose a capture to the selection change it causes', async () => {
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);
      await dragCapture();
      act(() => void document.dispatchEvent(new Event('selectionchange')));
      expect(store.getState().selection?.imagePng).toBe(PNG);
    });
  });

  it('runs a jump round trip: scroll, pulse, complete', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);

    await act(async () => {
      store.getState().setSelection({
        documentId,
        anchor: {
          format: 'pdf',
          pageIndex: 2,
          rects: [{ x: 0.1, y: 0.5, width: 0.5, height: 0.02 }],
        },
        text: 'far away',
        imagePng: null,
      });
      await store.getState().excerptSelection();
    });
    const nodeId = store.getState().nodes[0]?.id as string;

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      act(() => store.getState().jumpToNode(nodeId));
      const expectedTop = 2 * (PAGE_PX + GAP_PX) + 0.5 * PAGE_PX - VIEWPORT_PX / 3;
      expect((await scroller()).scrollTop).toBeCloseTo(expectedTop, 0);

      const page = await pageElement(2);
      expect(page.querySelector('.anchor-pulse')).not.toBeNull();
      await act(async () => void vi.advanceTimersByTime(PULSE_MS + 10));
      expect(store.getState().jumpRequest).toBeNull();
      expect(page.querySelector('.anchor-pulse')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('completes a jump to a page that no longer exists, and says so', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    act(() =>
      store.setState({
        jumpRequest: {
          nonce: 9,
          documentId,
          annotationId: 'gone',
          anchor: {
            format: 'pdf',
            pageIndex: 99,
            rects: [{ x: 0, y: 0, width: 1, height: 1 }],
          },
        },
      }),
    );
    await waitFor(() => expect(store.getState().jumpRequest).toBeNull());
    expect(await screen.findByText(/does not have/)).toHaveAttribute('role', 'status');
  });

  it('reopens at the last reading position, including within a page', async () => {
    const { backend, store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    const pageStart = 2 * (PAGE_PX + GAP_PX);
    await scrollTo(pageStart + PAGE_PX / 4);
    await waitFor(
      () => {
        const cursor = store.getState().documents[0]?.lastCursorAnchor as PdfAnchor | null;
        expect(cursor?.pageIndex).toBe(2);
        expect(cursor?.rects[0]?.y).toBeCloseTo(0.25, 2);
      },
      { timeout: 2000 },
    );
    view.unmount();

    const reopened = await reopen(backend);
    const update = vi.spyOn(backend, 'updateDocumentCursor');
    render(<Harness store={reopened} documentId={documentId} />);
    await waitFor(async () =>
      expect((await scroller()).scrollTop).toBeCloseTo(pageStart + PAGE_PX / 4, 0),
    );
    await new Promise((resolve) => window.setTimeout(resolve, 500));
    expect(update).not.toHaveBeenCalled();
  });

  it('accounts for pages of different sizes when placing later pages', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    act(() =>
      store.setState({
        jumpRequest: {
          nonce: 3,
          documentId,
          annotationId: 'x',
          anchor: { format: 'pdf', pageIndex: 4, rects: [{ x: 0, y: 0, width: 1, height: 0.1 }] },
        },
      }),
    );
    // Page 3 is half as wide and proportionally taller once fit to the same width.
    const heights = [800, 800, 800, 800, 800].map((height, index) =>
      index === 3 ? (612 / 306) * 400 : height,
    );
    const start = heights.slice(0, 4).reduce((sum, height) => sum + height + GAP_PX, 0);
    await waitFor(async () =>
      expect((await scroller()).scrollTop).toBeCloseTo(start - VIEWPORT_PX / 3, 0),
    );
  });

  it('labels a fallback to the main thread, which otherwise renders silently', async () => {
    engineState.usesRealWorker = false;
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    expect(await screen.findByTestId('pdf-viewer')).toHaveAttribute(
      'data-pdf-worker',
      'main-thread',
    );
  });

  it('shows why a document could not open', async () => {
    const backend = createMemoryBackend({
      library: {
        '/books/book.pdf': async () => {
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

  it('opens once, and releases the document when the tab closes', async () => {
    const { store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    act(() =>
      store.getState().reportCursor(documentId, {
        format: 'pdf',
        pageIndex: 1,
        rects: [{ x: 0, y: 0, width: 1, height: 0.001 }],
      }),
    );
    await pageElement(0);
    expect(engineState.opened).toBe(1);
    view.unmount();
    expect(engineState.destroyed).toBe(1);
  });

  it('validates page input, navigates to valid pages, and returns to previous locations', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);

    const pageInput = screen.getByLabelText('Page number') as HTMLInputElement;
    expect(pageInput).toHaveValue('1');
    expect(screen.getByTestId('pdf-page-count')).toHaveTextContent('of 5');

    // Invalid page inputs are rejected and marked aria-invalid.
    fireEvent.change(pageInput, { target: { value: '99' } });
    fireEvent.submit(pageInput.closest('form') as HTMLFormElement);
    expect(pageInput).toHaveAttribute('aria-invalid', 'true');
    expect((await scroller()).scrollTop).toBe(0);

    fireEvent.blur(pageInput);
    expect(pageInput).toHaveValue('1');
    expect(pageInput).toHaveAttribute('aria-invalid', 'false');

    // Valid page input scrolls to page 3 (0-based index 2) and enables returning back.
    fireEvent.change(pageInput, { target: { value: '3' } });
    fireEvent.submit(pageInput.closest('form') as HTMLFormElement);
    expect(pageInput).toHaveAttribute('aria-invalid', 'false');
    expect((await scroller()).scrollTop).toBeCloseTo(2 * (PAGE_PX + GAP_PX), 0);
    // Return gives the page the keyboard back, as the other readers' Go To box does.
    expect(await scroller()).toHaveFocus();

    // Go to Page (⌥⌘G) selects the field; Esc puts the current page back and leaves.
    fireEvent.keyDown(window, { key: 'g', code: 'KeyG', altKey: true, ctrlKey: true });
    expect(pageInput).toHaveFocus();
    fireEvent.change(pageInput, { target: { value: '5' } });
    fireEvent.keyDown(pageInput, { key: 'Escape', code: 'Escape' });
    expect(pageInput).toHaveValue('3');
    expect(await scroller()).toHaveFocus();
    expect((await scroller()).scrollTop).toBeCloseTo(2 * (PAGE_PX + GAP_PX), 0);

    const backButton = await screen.findByRole('button', { name: 'Return to previous location' });
    fireEvent.click(backButton);
    expect((await scroller()).scrollTop).toBeCloseTo(0, 0);
    expect(pageInput).toHaveValue('1');
  });

  it('opens in its saved layout, reports every change whole, and keeps it across a restart', async () => {
    const { backend, store, documentId } = await setup();
    await store.getState().loadPdfLayout(documentId);
    const view = render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    const viewer = screen.getByTestId('pdf-viewer');
    expect(viewer).toHaveAttribute('data-display-mode', 'continuous');
    expect(screen.queryByRole('button', { name: 'Cover page alone' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: 'Two pages' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cover page alone' }));
    fireEvent.click(screen.getByRole('button', { name: 'Rotate clockwise' }));
    fireEvent.click(screen.getByRole('button', { name: 'Fit page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    const zoomed = screen.getByTestId('pdf-zoom-level').textContent;

    const chosen = expect.objectContaining({
      displayMode: 'two-page',
      zoomMode: 'custom',
      rotation: 90,
      coverPageAlone: true,
    });
    await waitFor(() => expect(store.getState().pdfLayouts[documentId]).toEqual(chosen));
    await expect(backend.getPdfLayout(documentId)).resolves.toEqual(chosen);
    const saved = await backend.getPdfLayout(documentId);
    view.unmount();

    // A restart: a new store over the same backend, and a clean mount.
    const restarted = await reopen(backend);
    expect(restarted.getState().activeDocumentId).toBe(documentId);
    await restarted.getState().loadPdfLayout(documentId);
    expect(restarted.getState().pdfLayouts[documentId]).toEqual(saved);
    const saveSpy = vi.spyOn(backend, 'savePdfLayout');
    render(<Harness store={restarted} documentId={documentId} />);
    await pageElement(0);
    const reopened = screen.getByTestId('pdf-viewer');
    expect(reopened).toHaveAttribute('data-display-mode', 'two-page');
    expect(reopened).toHaveAttribute('data-zoom-mode', 'custom');
    expect(reopened).toHaveAttribute('data-rotation', '90');
    expect(reopened).toHaveAttribute('data-cover-page-alone', 'true');
    expect(screen.getByTestId('pdf-zoom-level')).toHaveTextContent(zoomed ?? '');
    expect(screen.getByRole('button', { name: 'Cover page alone' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    // Opening in a layout is not a change to it.
    expect(saveSpy).not.toHaveBeenCalled();
  });

  it('shows the cover page alone in two pages, then pairs 2-3 and 4-5', async () => {
    window.localStorage.clear();
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    const pane = await scroller();
    vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, PANE_PX, 600));
    const readout = screen.getByTestId('reader-footer-readout');
    fireEvent.click(readout); // Page N of M
    /** The pages drawn side by side with `index`. */
    const rowWith = (index: number) => {
      const page = document.querySelector(`[data-page-index="${index}"]`);
      const row = page?.parentElement?.parentElement;
      return [...(row?.querySelectorAll('[data-page-index]') ?? [])].map((element) =>
        Number(element.getAttribute('data-page-index')),
      );
    };

    fireEvent.click(screen.getByRole('radio', { name: 'Two pages' }));
    await pageElement(1);
    expect(rowWith(0)).toEqual([0, 1]);
    expect(rowWith(2)).toEqual([2, 3]);

    fireEvent.click(screen.getByRole('button', { name: 'Cover page alone' }));
    expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-cover-page-alone', 'true');
    await waitFor(() => expect(rowWith(0)).toEqual([0]));
    expect(rowWith(1)).toEqual([1, 2]);

    // A turn moves a whole spread, whether it holds one page or two.
    const edgeClick = (x: number) =>
      fireEvent.click(pane, { clientX: x, clientY: 300, button: 0, detail: 1 });
    edgeClick(PANE_PX - 10);
    expect(readout).toHaveTextContent('Page 2 of 5');
    edgeClick(PANE_PX - 10);
    expect(readout).toHaveTextContent('Page 4 of 5');
    await waitFor(() => expect(rowWith(3)).toEqual([3, 4]));
    edgeClick(10);
    expect(readout).toHaveTextContent('Page 2 of 5');
    edgeClick(10);
    expect(readout).toHaveTextContent('Page 1 of 5');
  });

  it('shows printed page labels and jumps by label or physical page', async () => {
    engineState.pageLabels = ['i', 'ii', '1', '2', '3'];
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    const pageInput = screen.getByLabelText('Page number') as HTMLInputElement;
    const form = pageInput.closest('form') as HTMLFormElement;
    await waitFor(() => expect(pageInput).toHaveValue('i'));
    expect(screen.getByTestId('pdf-page-count')).toHaveTextContent('(1 of 5)');

    // A printed label wins: "2" is the fourth page.
    fireEvent.change(pageInput, { target: { value: '2' } });
    fireEvent.submit(form);
    expect(pageInput).toHaveAttribute('aria-invalid', 'false');
    expect((await scroller()).scrollTop).toBeCloseTo(3 * (PAGE_PX + GAP_PX), 0);
    expect(pageInput).toHaveValue('2');
    expect(screen.getByTestId('pdf-page-count')).toHaveTextContent('(4 of 5)');

    // #n is the nth page, shown by its label.
    fireEvent.change(pageInput, { target: { value: '#2' } });
    fireEvent.submit(form);
    expect((await scroller()).scrollTop).toBeCloseTo(PAGE_PX + GAP_PX, 0);
    expect(pageInput).toHaveValue('ii');
    expect(screen.getByTestId('pdf-page-count')).toHaveTextContent('(2 of 5)');

    fireEvent.change(pageInput, { target: { value: 'iv' } });
    fireEvent.submit(form);
    expect(pageInput).toHaveAttribute('aria-invalid', 'true');
    fireEvent.blur(pageInput);
    expect(pageInput).toHaveValue('ii');

    // No page is printed 5, and the fifth page is printed 3: reject, do not jump.
    fireEvent.change(pageInput, { target: { value: '5' } });
    fireEvent.submit(form);
    expect(pageInput).toHaveAttribute('aria-invalid', 'true');
    expect((await scroller()).scrollTop).toBeCloseTo(PAGE_PX + GAP_PX, 0);
  });

  it('jumps to the nearest of repeated labels', async () => {
    // Two sections, each numbered from 1.
    engineState.pageLabels = ['1', '2', '1', '2', '3'];
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    const pageInput = screen.getByLabelText('Page number') as HTMLInputElement;
    const form = pageInput.closest('form') as HTMLFormElement;
    await waitFor(() => expect(pageInput).toHaveValue('1'));

    fireEvent.change(pageInput, { target: { value: '#5' } });
    fireEvent.submit(form);
    expect(screen.getByTestId('pdf-page-count')).toHaveTextContent('(5 of 5)');
    // From the second section, "1" is that section's first page, not the book's.
    fireEvent.change(pageInput, { target: { value: '1' } });
    fireEvent.submit(form);
    expect((await scroller()).scrollTop).toBeCloseTo(2 * (PAGE_PX + GAP_PX), 0);
    expect(screen.getByTestId('pdf-page-count')).toHaveTextContent('(3 of 5)');
  });

  it('shows plain page numbers when the labels only repeat them', async () => {
    engineState.pageLabels = ['1', '2', '3', '4', '5'];
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    expect(screen.getByLabelText('Page number')).toHaveValue('1');
    expect(screen.getByTestId('pdf-page-count')).toHaveTextContent('of 5');
    expect(screen.getByTestId('pdf-page-count')).not.toHaveTextContent('(');
  });

  it('shows page progress in a footer, chapter ticks, and the chapter as the toolbar subtitle', async () => {
    window.localStorage.clear();
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);

    expect(await screen.findByTestId('reader-toolbar-subtitle')).toHaveTextContent('Part One');
    const readout = screen.getByTestId('reader-footer-readout');
    // Part Two starts on page 4.
    expect(readout).toHaveTextContent('2 pages left in chapter');
    fireEvent.click(readout);
    expect(readout).toHaveTextContent('Page 1 of 5');
    fireEvent.click(readout);
    expect(readout).toHaveTextContent('20%');

    const slider = screen.getByRole('slider', { name: 'Reading position' });
    expect(slider).toHaveAttribute('aria-valuetext', 'Page 1 of 5, Part One, 20%');
    const ticks = screen.getAllByTestId('progress-scrubber-tick');
    expect(ticks).toHaveLength(1);
    expect(ticks[0]).toHaveStyle({ left: '75%' });

    vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 20));
    fireEvent.pointerMove(slider, { clientX: 100 });
    expect(screen.getByTestId('progress-scrubber-tooltip')).toHaveTextContent('Part Two · p. 5');
    fireEvent.pointerDown(slider, { clientX: 100, button: 0, pointerId: 1 });
    fireEvent.pointerUp(slider, { clientX: 100, button: 0, pointerId: 1 });
    expect(readout).toHaveTextContent('100%');
    expect(screen.getByTestId('reader-toolbar-subtitle')).toHaveTextContent('Part Two');
    const chip = screen.getByTestId('reader-back-chip');
    expect(chip).toHaveTextContent('Back to page 1');
    fireEvent.click(chip);
    expect(readout).toHaveTextContent('20%');
    expect(screen.queryByTestId('reader-back-chip')).not.toBeInTheDocument();
  });

  it('turns pages by edge click, swipe, and keys in single and two-page modes only', async () => {
    window.localStorage.clear();
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    const pane = await scroller();
    vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, PANE_PX, 600));
    const readout = screen.getByTestId('reader-footer-readout');
    fireEvent.click(readout); // Page N of M
    const edgeClick = (x: number) =>
      fireEvent.click(pane, { clientX: x, clientY: 300, button: 0, detail: 1 });

    // Continuous scroll disables edge zones and chevrons, while Space steps by viewport.
    edgeClick(PANE_PX - 10);
    expect(readout).toHaveTextContent('Page 1 of 5');
    expect(screen.queryByRole('button', { name: 'Next Page' })).not.toBeInTheDocument();
    expect(fireEvent.keyDown(pane, { key: ' ', code: 'Space' })).toBe(false);
    expect(pane.scrollTop).toBeGreaterThan(0);
    expect(fireEvent.keyDown(pane, { key: ' ', code: 'Space', shiftKey: true })).toBe(false);
    expect(pane.scrollTop).toBe(0);

    fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
    edgeClick(PANE_PX - 10);
    expect(readout).toHaveTextContent('Page 2 of 5');
    edgeClick(10);
    expect(readout).toHaveTextContent('Page 1 of 5');
    edgeClick(PANE_PX / 2);
    expect(readout).toHaveTextContent('Page 1 of 5');
    expect(fireEvent.keyDown(pane, { key: ' ', code: 'Space' })).toBe(false);
    expect(readout).toHaveTextContent('Page 2 of 5');
    fireEvent.keyDown(pane, { key: 'PageUp', code: 'PageUp' });
    expect(readout).toHaveTextContent('Page 1 of 5');
    // A swipe drags the strip live, and turns the page when the fingers lift.
    fireEvent.wheel(pane, { deltaX: 80, deltaY: 0 });
    fireEvent.wheel(pane, { deltaX: 80, deltaY: 0 });
    expect(screen.getByTestId('pdf-stage').style.transform).toBe('translateX(-160px)');
    await waitFor(() => expect(readout).toHaveTextContent('Page 2 of 5'));
    expect(screen.getByTestId('pdf-stage').style.transform).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Next Page' }));
    expect(readout).toHaveTextContent('Page 3 of 5');

    // Chapters: ⌥↓ to Part Two, End to its last page, Home back to its start.
    fireEvent.keyDown(pane, { key: 'ArrowDown', code: 'ArrowDown', altKey: true });
    expect(readout).toHaveTextContent('Page 4 of 5');
    fireEvent.keyDown(pane, { key: 'End', code: 'End' });
    expect(readout).toHaveTextContent('Page 5 of 5');
    fireEvent.keyDown(pane, { key: 'Home', code: 'Home' });
    expect(readout).toHaveTextContent('Page 4 of 5');
    fireEvent.keyDown(pane, { key: 'ArrowUp', code: 'ArrowUp', altKey: true });
    expect(readout).toHaveTextContent('Page 1 of 5');

    // Two pages turn a whole spread.
    fireEvent.click(screen.getByRole('radio', { name: 'Two pages' }));
    edgeClick(PANE_PX - 10);
    expect(readout).toHaveTextContent('Page 3 of 5');
  });

  it('renders nested PDF outlines, jumps to outline destinations, and handles empty outlines', async () => {
    const { store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);

    // ⌥⌘3: Contents, in Preview's mapping.
    fireEvent.keyDown(window, { key: '3', code: 'Digit3', altKey: true, metaKey: true });
    expect(screen.getByTestId('reader-toc')).toBeInTheDocument();
    expect(await screen.findByRole('treeitem', { name: 'Part One' })).toHaveAttribute(
      'aria-current',
      'location',
    );
    const nested = screen.getByRole('treeitem', { name: 'Blue Box Section' });
    expect(nested).toHaveAttribute('aria-level', '2');
    // Page numbers sit right-aligned beside each title.
    expect(nested).toHaveTextContent('3');

    fireEvent.click(nested);
    expect((await scroller()).scrollTop).toBeCloseTo(2 * (PAGE_PX + GAP_PX), 0);
    expect(screen.getByRole('treeitem', { name: 'Blue Box Section' })).toHaveAttribute(
      'aria-current',
      'location',
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Return to previous location' }));
    expect((await scroller()).scrollTop).toBeCloseTo(0, 0);
    view.unmount();

    // Empty outline state
    engineState.outline = [];
    render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    // The sidebar reopens on the tab chosen last time.
    fireEvent.click(screen.getByTestId('sidebar-toggle'));
    expect(screen.getByTestId('reader-toc')).toHaveTextContent('No outline in this document.');
  });

  it('supports fit-width, fit-page, actual-size, and explicit zoom while preserving the reading target across mixed page sizes', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);

    const viewer = screen.getByTestId('pdf-viewer');
    const zoomLevel = screen.getByTestId('pdf-zoom-level');
    expect(viewer).toHaveAttribute('data-zoom-mode', 'fit-width');
    expect(zoomLevel).toHaveTextContent('100%');

    // Scroll to 25% into page 2 (0-based index 2).
    const page2StartAtFitWidth = 2 * (PAGE_PX + GAP_PX);
    await scrollTo(page2StartAtFitWidth + PAGE_PX * 0.25);

    // Switch to Fit page: available height is VIEWPORT_PX - 2 * GAP_PX = 576, so scale is 576 / 800 = 0.72 (72%).
    fireEvent.click(screen.getByRole('button', { name: 'Fit page' }));
    expect(viewer).toHaveAttribute('data-zoom-mode', 'fit-page');
    expect(zoomLevel).toHaveTextContent('72%');
    const fitPageHeight = PAGE_PX * (576 / 800);
    const expectedFitPageTop = 2 * (fitPageHeight + GAP_PX) + fitPageHeight * 0.25;
    expect((await scroller()).scrollTop).toBeCloseTo(expectedFitPageTop, 0);

    // Zoom in from 72% snaps to 75%, then 100%, then 125%, preserving page 2 at 25%.
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(viewer).toHaveAttribute('data-zoom-mode', 'custom');
    expect(zoomLevel).toHaveTextContent('75%');
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(zoomLevel).toHaveTextContent('100%');
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(zoomLevel).toHaveTextContent('125%');
    const custom125Height = PAGE_PX * 1.25;
    expect((await scroller()).scrollTop).toBeCloseTo(
      2 * (custom125Height + GAP_PX) + custom125Height * 0.25,
      0,
    );

    // Navigate to page 4 (0-based index 3, which is 306x400) and compare Fit width vs Actual size.
    const pageInput = screen.getByLabelText('Page number');
    fireEvent.change(pageInput, { target: { value: '4' } });
    fireEvent.submit(pageInput.closest('form') as HTMLFormElement);

    fireEvent.click(screen.getByRole('button', { name: 'Fit width' }));
    expect(viewer).toHaveAttribute('data-zoom-mode', 'fit-width');
    // Page 3 is 306px wide in a 612px content width -> 200% scale.
    expect(zoomLevel).toHaveTextContent('200%');

    fireEvent.click(screen.getByRole('button', { name: 'Actual size' }));
    expect(viewer).toHaveAttribute('data-zoom-mode', 'actual-size');
    expect(zoomLevel).toHaveTextContent('100%');
    const page3El = await pageElement(3);
    expect(page3El.parentElement?.style.width).toBe('306px');
    expect(page3El.parentElement?.style.height).toBe('400px');
  });

  it('handles keyboard zoom shortcuts and ignores them inside text inputs', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);

    const viewer = screen.getByTestId('pdf-viewer');
    const zoomLevel = screen.getByTestId('pdf-zoom-level');

    fireEvent.keyDown(window, { key: '+', metaKey: true });
    expect(viewer).toHaveAttribute('data-zoom-mode', 'custom');
    expect(zoomLevel).toHaveTextContent('125%');

    fireEvent.keyDown(window, { key: '-', ctrlKey: true });
    expect(zoomLevel).toHaveTextContent('100%');

    fireEvent.keyDown(window, { key: '8', metaKey: true });
    expect(viewer).toHaveAttribute('data-zoom-mode', 'fit-page');
    expect(zoomLevel).toHaveTextContent('72%');

    fireEvent.keyDown(window, { key: '0', metaKey: true });
    expect(viewer).toHaveAttribute('data-zoom-mode', 'actual-size');
    expect(zoomLevel).toHaveTextContent('100%');

    fireEvent.keyDown(window, { key: '9', metaKey: true });
    expect(viewer).toHaveAttribute('data-zoom-mode', 'fit-width');
    expect(zoomLevel).toHaveTextContent('100%');

    // Shortcuts fired inside the page number input must not trigger zoom changes.
    const pageInput = screen.getByLabelText('Page number');
    fireEvent.keyDown(pageInput, { key: '+', metaKey: true });
    expect(viewer).toHaveAttribute('data-zoom-mode', 'fit-width');
    expect(zoomLevel).toHaveTextContent('100%');
  });

  describe('pinch and ctrl-wheel zoom', () => {
    /** WebKit's GestureEvent, which jsdom lacks: a plain event with its fields. */
    const gesture = (type: string, scale: number, clientX = 318, clientY = 300) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { scale, clientX, clientY });
      return event;
    };
    const content = (element: HTMLElement) => element.firstElementChild as HTMLElement;

    it('previews ctrl-wheel with a transform, then re-lays out once with the pointer anchored', async () => {
      const { backend, store, documentId } = await setup();
      await store.getState().loadPdfLayout(documentId);
      render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);
      const saveSpy = vi.spyOn(backend, 'savePdfLayout');
      const element = await scroller();
      // Halfway down page 1, which starts at 812; the pointer is on its middle.
      await scrollTo(PAGE_PX + GAP_PX + 100);
      const zoomLevel = screen.getByTestId('pdf-zoom-level');

      // A plain wheel scrolls as ever.
      expect(fireEvent.wheel(element, { deltaY: 40, clientX: 318, clientY: 300 })).toBe(true);
      expect(content(element).style.transform).toBe('');

      // One notch up, which a webview would otherwise take as zooming the whole app.
      expect(
        fireEvent.wheel(element, { deltaY: -100, ctrlKey: true, clientX: 318, clientY: 300 }),
      ).toBe(false);
      expect(content(element).style.transform).toMatch(/^scale\(1\.22\d*\)$/);
      expect(content(element).style.transformOrigin).toBe('318px 1212px');
      // Nothing re-renders during the gesture.
      expect(zoomLevel).toHaveTextContent('100%');
      expect(saveSpy).not.toHaveBeenCalled();

      await waitFor(() => expect(zoomLevel).toHaveTextContent('122%'));
      expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-zoom-mode', 'custom');
      expect(content(element).style.transform).toBe('');
      // Page 1 is 976 px tall now and starts at 988, so its middle is at 1476; the
      // pointer is 300 px down. Across, 746.64 px from 12 puts the middle at 385.32.
      expect(element.scrollTop).toBeCloseTo(1476 - 300, 0);
      expect(element.scrollLeft).toBeCloseTo(385.32 - 318, 0);
      await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
      expect(saveSpy).toHaveBeenCalledWith(
        documentId,
        expect.objectContaining({ zoomMode: 'custom', scale: 1.22 }),
      );
    });

    it('follows WebKit gesture events, stops at the zoom limit, and ignores the ctrl-wheel WebKit also sends', async () => {
      const { backend, store, documentId } = await setup();
      await store.getState().loadPdfLayout(documentId);
      render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);
      const saveSpy = vi.spyOn(backend, 'savePdfLayout');
      const element = await scroller();
      const zoomLevel = screen.getByTestId('pdf-zoom-level');

      const start = gesture('gesturestart', 1);
      act(() => void element.dispatchEvent(start));
      expect(start.defaultPrevented).toBe(true);
      act(() => void element.dispatchEvent(gesture('gesturechange', 2)));
      expect(content(element).style.transform).toBe('scale(2)');
      fireEvent.wheel(element, { deltaY: -100, ctrlKey: true, clientX: 318, clientY: 300 });
      expect(content(element).style.transform).toBe('scale(2)');
      act(() => void element.dispatchEvent(gesture('gestureend', 2)));
      expect(zoomLevel).toHaveTextContent('200%');
      expect(content(element).style.transform).toBe('');

      // Past 400% the preview stops growing, and the scale stops there.
      act(() => void element.dispatchEvent(gesture('gesturestart', 1)));
      act(() => void element.dispatchEvent(gesture('gesturechange', 5)));
      expect(content(element).style.transform).toBe('scale(2)');
      act(() => void element.dispatchEvent(gesture('gestureend', 5)));
      expect(zoomLevel).toHaveTextContent('400%');

      // At the limit a pinch out changes nothing and leaves no transform behind.
      act(() => void element.dispatchEvent(gesture('gesturestart', 1)));
      act(() => void element.dispatchEvent(gesture('gesturechange', 1.5)));
      act(() => void element.dispatchEvent(gesture('gestureend', 1.5)));
      expect(zoomLevel).toHaveTextContent('400%');
      expect(content(element).style.transform).toBe('');
      await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(2));
    });

    it('drops a ctrl-wheel pinch when the toolbar zooms before it ends', async () => {
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);
      const element = await scroller();
      const zoomLevel = screen.getByTestId('pdf-zoom-level');
      fireEvent.wheel(element, { deltaY: -100, ctrlKey: true, clientX: 318, clientY: 300 });
      expect(content(element).style.transform).toMatch(/^scale\(1\.22\d*\)$/);

      fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
      // The preview belonged to the old layout, so it goes as the new one appears.
      expect(zoomLevel).toHaveTextContent('125%');
      expect(content(element).style.transform).toBe('');
      // Past the idle window nothing commits: 125% × 1.22 would be 153%.
      await new Promise((resolve) => window.setTimeout(resolve, WHEEL_ZOOM_IDLE_MS + 100));
      expect(zoomLevel).toHaveTextContent('125%');
      expect(content(element).style.transform).toBe('');
    });

    it('drops a WebKit pinch when the pages rotate under it, and ignores the rest of it', async () => {
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);
      const element = await scroller();
      const zoomLevel = screen.getByTestId('pdf-zoom-level');
      act(() => void element.dispatchEvent(gesture('gesturestart', 1)));
      act(() => void element.dispatchEvent(gesture('gesturechange', 1.5)));
      expect(content(element).style.transform).toBe('scale(1.5)');

      fireEvent.click(screen.getByTestId('pdf-rotate-button'));
      expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-rotation', '90');
      // Fit width again, for a page now 800 px wide.
      expect(zoomLevel).toHaveTextContent('77%');
      expect(content(element).style.transform).toBe('');
      // The fingers are still down: neither the gesture nor WebKit's ctrl-wheel restarts it.
      act(() => void element.dispatchEvent(gesture('gesturechange', 2)));
      fireEvent.wheel(element, { deltaY: -100, ctrlKey: true, clientX: 318, clientY: 300 });
      expect(content(element).style.transform).toBe('');
      act(() => void element.dispatchEvent(gesture('gestureend', 2)));
      expect(zoomLevel).toHaveTextContent('77%');

      // Once it has ended, the next pinch works as ever: 76.5% × 1.22.
      fireEvent.wheel(element, { deltaY: -100, ctrlKey: true, clientX: 318, clientY: 300 });
      expect(content(element).style.transform).toMatch(/^scale\(1\.22\d*\)$/);
      await waitFor(() => expect(zoomLevel).toHaveTextContent('93%'));
    });

    it('drops a pinch when the pane resizes, but not when its preview brings in a scrollbar', async () => {
      const notify: Array<() => void> = [];
      vi.stubGlobal(
        'ResizeObserver',
        class implements ResizeObserver {
          constructor(callback: ResizeObserverCallback) {
            notify.push(() => callback([], this));
          }
          observe() {}
          unobserve() {}
          disconnect() {}
        },
      );
      try {
        let paneWidth = PANE_PX;
        vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(() => paneWidth);
        vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(VIEWPORT_PX);
        const { store, documentId } = await setup();
        render(<Harness store={store} documentId={documentId} />);
        await pageElement(0);
        const element = await scroller();
        const zoomLevel = screen.getByTestId('pdf-zoom-level');
        const observe = () => act(() => notify.forEach((callback) => callback()));

        // Scaled up, the preview overflows the pane and a classic scrollbar takes
        // some of its height: the client size changes, the pane does not.
        fireEvent.wheel(element, { deltaY: -100, ctrlKey: true, clientX: 318, clientY: 300 });
        vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(VIEWPORT_PX - 15);
        observe();
        expect(content(element).style.transform).toMatch(/^scale\(1\.22\d*\)$/);
        await waitFor(() => expect(zoomLevel).toHaveTextContent('122%'));

        // The pane itself is resized mid-pinch: that pinch is dropped.
        fireEvent.wheel(element, { deltaY: -100, ctrlKey: true, clientX: 318, clientY: 300 });
        expect(content(element).style.transform).toMatch(/^scale\(/);
        paneWidth = PANE_PX + 200;
        observe();
        expect(content(element).style.transform).toBe('');
        await new Promise((resolve) => window.setTimeout(resolve, WHEEL_ZOOM_IDLE_MS + 100));
        expect(zoomLevel).toHaveTextContent('122%');
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('records and reports where the browser actually scrolled on release', async () => {
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);
      const element = await scroller();
      // An eighth of the way into page 1.
      await scrollTo(PAGE_PX + GAP_PX + 100);
      const cursor = () => store.getState().documents[0]?.lastCursorAnchor as PdfAnchor | null;
      await waitFor(() => expect(cursor()?.rects[0]?.y).toBeCloseTo(0.125, 3), { timeout: 2000 });

      // Near the end the browser stops short of the top asked for, and a scroll event
      // may come a frame later or, when the top does not move, not at all.
      const maxScrollTop = 500;
      Element.prototype.scrollTo = function (this: Element, options) {
        this.scrollTop = Math.min(maxScrollTop, (options as ScrollToOptions).top ?? 0);
      };
      // One notch out, about the middle of page 1, to 82%.
      fireEvent.wheel(element, { deltaY: 100, ctrlKey: true, clientX: 318, clientY: 300 });
      await waitFor(() => expect(screen.getByTestId('pdf-zoom-level')).toHaveTextContent('82%'));
      // Asked for 696 (page 1 starts at 668 and is 656 tall, its middle 300 px down),
      // but stopped at 500: 500 / 656 of the way down page 0.
      expect(element.scrollTop).toBe(maxScrollTop);
      await waitFor(
        () => {
          expect(cursor()?.pageIndex).toBe(0);
          expect(cursor()?.rects[0]?.y).toBeCloseTo(500 / 656, 3);
        },
        { timeout: 2000 },
      );
    });

    it('drops a pinch in progress when the tab is put away', async () => {
      const { store, documentId } = await setup();
      const view = render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);
      const element = await scroller();
      act(() => void element.dispatchEvent(gesture('gesturestart', 1)));
      act(() => void element.dispatchEvent(gesture('gesturechange', 1.5)));
      expect(content(element).style.transform).toBe('scale(1.5)');
      view.rerender(<Harness store={store} documentId={documentId} isActive={false} />);
      expect(content(element).style.transform).toBe('');
      act(() => void element.dispatchEvent(gesture('gestureend', 1.5)));
      expect(screen.getByTestId('pdf-zoom-level')).toHaveTextContent('100%');
    });
  });

  it('searches across rendered and unrendered PDF pages, highlights matches, and supports return', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    // Page 4 is far off-screen and not rendered in the virtualizer.
    expect(document.querySelector('[data-page-index="4"]')).toBeNull();

    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    const searchInput = await screen.findByTestId('search-input');

    // Search for "First line of page", which matches all 5 pages.
    fireEvent.change(searchInput, { target: { value: 'First line of page' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 5'));
    // Every match is tinted, not just the active one, and the scrubber marks each page.
    await waitFor(() =>
      expect(document.querySelector('[data-annotation-id^="__search_match_"]')).not.toBeNull(),
    );
    expect(screen.getAllByTestId('progress-scrubber-search-mark')).toHaveLength(5);
    // The active match paints once (orange); no inactive tint is stacked on its page.
    expect(
      document.querySelector('[data-page-index="0"] [data-annotation-id^="__search_match_"]'),
    ).toBeNull();
    // Typing leaves the sidebar alone, so the field's list button opens the results.
    expect(screen.queryByTestId('navigator-sidebar')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show search results' }));
    const resultItems = screen.getAllByTestId('search-result-item');
    expect(resultItems).toHaveLength(5);
    // Grouped by page in the sidebar, with the match in bold.
    expect(screen.getAllByTestId('search-result-location')[4]).toHaveTextContent('Page 5');
    expect(resultItems[0]?.querySelector('mark')).toHaveTextContent('First line of page');

    // Direct jump to the 5th match (unrendered page index 4).
    fireEvent.click(resultItems[4] as HTMLElement);
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('5 of 5'));
    expect(screen.getByLabelText('Page number')).toHaveValue('5');
    const page4 = await pageElement(4);
    const painted = page4.querySelector<HTMLElement>(
      `[data-annotation-id="${SEARCH_HIGHLIGHT_ID}"]`,
    );
    expect(painted).not.toBeNull();
    expect(painted).toHaveClass('anchor-pulse');

    // Return to previous location returns to page 1.
    fireEvent.click(screen.getByRole('button', { name: 'Return to previous location' }));
    expect(screen.getByLabelText('Page number')).toHaveValue('1');

    // Case-sensitive search for "fox" vs "Fox" on page 5.
    fireEvent.change(searchInput, { target: { value: 'fox' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'));
    fireEvent.click(screen.getByRole('button', { name: 'Search options' }));
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /Match case/ }));
    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent('No matches'),
    );

    // Single-page mode: searching from page 1 for a match on page 5 still turns to page 5 (#55).
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    fireEvent.click(screen.getByRole('button', { name: 'Return to previous location' }));
    expect(screen.getByLabelText('Page number')).toHaveValue('1');
    fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
    expect(screen.getByLabelText('Page number')).toHaveValue('1');
    fireEvent.change(searchInput, { target: { value: 'Fox' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'));
    // The turn to the match is its own commit, so the page box catches up after it.
    await waitFor(() => expect(screen.getByLabelText('Page number')).toHaveValue('5'));
  });

  it('cancels an in-flight PDF search on explicit cancel or tab deactivation', async () => {
    const { store, documentId } = await setup();
    let releaseGate: (() => void) | undefined;
    engineState.pageTextGate = () =>
      new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

    const view = render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);

    const searchInput = await screen.findByTestId('search-input');
    fireEvent.change(searchInput, { target: { value: 'Second line' } });

    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent('Searching…'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Cancel search' }));
    expect(screen.getByTestId('search-status')).toHaveTextContent('Search cancelled');
    releaseGate?.();

    // Start another slow search and switch away from the tab (`isActive = false`).
    engineState.pageTextGate = () =>
      new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
    fireEvent.change(searchInput, { target: { value: 'First line' } });
    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent('Searching…'),
    );
    view.rerender(<Harness store={store} documentId={documentId} isActive={false} />);
    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent('Search cancelled'),
    );
    releaseGate?.();
  });

  it('adds, lists, jumps to, persists, removes, and handles stale bookmarks without creating cards or annotations', async () => {
    const { backend, store, documentId } = await setup();
    const first = render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);

    // Jump to Page 3 (pageIndex 2) and bookmark with Cmd/Ctrl+D.
    const pageInput = screen.getByLabelText('Page number') as HTMLInputElement;
    fireEvent.change(pageInput, { target: { value: '3' } });
    fireEvent.submit(pageInput.closest('form') as HTMLFormElement);
    expect(pageInput).toHaveValue('3');

    fireEvent.keyDown(window, { key: 'd', metaKey: true });
    await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
    expect(store.getState().annotations).toEqual([]);
    expect(store.getState().cards).toEqual([]);
    expect(store.getState().nodes).toEqual([]);
    expect(screen.getByTestId('toggle-bookmark-button')).toHaveAttribute('aria-pressed', 'true');

    // Cmd/Ctrl+D inside the page number input is ignored.
    fireEvent.keyDown(pageInput, { key: 'd', metaKey: true });
    expect(store.getState().bookmarks).toHaveLength(1);

    // Navigate back to Page 1, open bookmarks list, and jump to the saved bookmark.
    fireEvent.change(pageInput, { target: { value: '1' } });
    fireEvent.submit(pageInput.closest('form') as HTMLFormElement);
    expect(pageInput).toHaveValue('1');
    expect(screen.getByTestId('toggle-bookmark-button')).toHaveAttribute('aria-pressed', 'false');

    fireEvent.keyDown(window, { key: '5', code: 'Digit5', altKey: true, metaKey: true });
    await screen.findByTestId('bookmark-item');
    expect(screen.getByTestId('bookmark-label')).toHaveTextContent('Page 3');
    const jumpButton = screen.getByTestId('bookmark-jump-button');
    fireEvent.click(jumpButton);
    expect(pageInput).toHaveValue('3');
    expect(jumpButton).toHaveAttribute('aria-current', 'location');

    // Return to previous location returns to Page 1.
    fireEvent.click(screen.getByRole('button', { name: 'Return to previous location' }));
    expect(pageInput).toHaveValue('1');

    // Add a stale bookmark on an out-of-range page and verify stale badge & status.
    await act(() =>
      store.getState().addBookmark(
        documentId,
        {
          format: 'pdf',
          pageIndex: 99,
          rects: [{ x: 0, y: 0, width: 1, height: 0.01 }],
        },
        'Page 100',
      ),
    );
    expect(await screen.findByTestId('bookmark-stale')).toHaveTextContent('Stale');
    const jumpButtons = screen.getAllByTestId('bookmark-jump-button');
    fireEvent.click(jumpButtons[1] as HTMLElement);
    expect(await screen.findByText(/page this file does not have/)).toHaveAttribute(
      'role',
      'status',
    );

    // Persist across reopen and remove bookmarks.
    first.unmount();
    const reopened = await reopen(backend);
    render(<Harness store={reopened} documentId={documentId} />);
    await pageElement(0);
    fireEvent.click(screen.getByTestId('sidebar-toggle'));
    expect(await screen.findAllByTestId('bookmark-item')).toHaveLength(2);

    const removeButtons = screen.getAllByTestId('bookmark-remove-button');
    fireEvent.click(removeButtons[0] as HTMLElement);
    await waitFor(() => expect(reopened.getState().bookmarks).toHaveLength(1));
  });

  it('creates, lists, jumps to, edits, deletes, and undoes independent highlights and notes without creating MindMap cards', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    const page0 = await pageElement(0);
    const node = textNode(page0, 0);

    // Pick Green in the markup bar, select text, and add a note from the popover.
    fireEvent.click(screen.getByTestId('markup-toggle'));
    fireEvent.click(screen.getByTestId('markup-color-green'));
    select([node, 0], [node, 10]);
    const popover = await screen.findByTestId('selection-popover');
    // The composer is mounted but inert until Add Note asks for it.
    expect(screen.getByTestId('popover-note-form').closest('[inert]')).not.toBeNull();
    fireEvent.click(within(popover).getByRole('button', { name: 'Add Note' }));
    expect(screen.getByTestId('popover-note-form').closest('[inert]')).toBeNull();
    const noteComposerInput = await screen.findByTestId('popover-note-input');
    fireEvent.change(noteComposerInput, { target: { value: 'Margin note on page 1' } });
    fireEvent.click(screen.getByTestId('popover-note-save'));

    await waitFor(() => expect(store.getState().annotations).toHaveLength(1));
    expect(store.getState().cards).toEqual([]);
    expect(store.getState().nodes).toEqual([]);
    expect(store.getState().annotations[0]).toMatchObject({
      excerptText: 'First line',
      color: '#86efac',
      note: 'Margin note on page 1',
    });

    // A click on the highlight opens the popover in edit mode, here to make it an underline.
    const mark = await waitFor(() => {
      const element = document.querySelector<HTMLElement>(
        '[data-page-index="0"] [data-annotation-id]',
      );
      if (!element) throw new Error('no highlight yet');
      return element;
    });
    // The note shows on the page as a marker where the highlight ends.
    const marker = document.querySelector<HTMLElement>('[data-page-index="0"] [data-note-marker]');
    expect(marker?.dataset.noteMarker).toBe(store.getState().annotations[0]?.id);
    expect(marker?.style.backgroundColor).not.toBe('');
    fireEvent.click(mark);
    const editor = await screen.findByTestId('selection-popover');
    expect(editor).toHaveAttribute('data-popover-mode', 'edit');
    // It opens with the note showing and an Edit button.
    expect(within(editor).getByTestId('popover-note-text')).toHaveTextContent(
      'Margin note on page 1',
    );
    expect(within(editor).getByTestId('popover-note-edit')).toBeInTheDocument();
    fireEvent.click(within(editor).getByRole('button', { name: 'Underline' }));
    await waitFor(() => expect(store.getState().annotations[0]?.style).toBe('underline'));
    await waitFor(() =>
      expect(
        document.querySelector<HTMLElement>('[data-page-index="0"] [data-annotation-id]')?.dataset
          .annotationStyle,
      ).toBe('underline'),
    );
    fireEvent.keyDown(within(editor).getByRole('button', { name: 'Underline' }), {
      key: 'Escape',
    });
    expect(screen.queryByTestId('selection-popover')).toBeNull();

    // Open annotations panel, edit note & color, jump to annotation, delete, and undo delete.
    fireEvent.keyDown(window, { key: '4', code: 'Digit4', altKey: true, metaKey: true });
    const item = await screen.findByTestId('annotation-item');
    expect(item).toHaveTextContent('Page 1');
    expect(item).toHaveTextContent('First line');
    expect(screen.getByTestId('annotation-note-preview')).toHaveTextContent(
      'Margin note on page 1',
    );
    // Grouped under the outline chapter that holds the page.
    expect(await screen.findByTestId('annotation-group')).toHaveTextContent('Part One');

    fireEvent.click(screen.getByTestId('annotation-edit-button'));
    const editNoteInput = screen.getByTestId('annotation-note-input') as HTMLInputElement;
    expect(editNoteInput).toHaveValue('Margin note on page 1');
    fireEvent.change(editNoteInput, { target: { value: 'Revised margin note' } });
    fireEvent.blur(editNoteInput);
    await waitFor(() => expect(store.getState().annotations[0]?.note).toBe('Revised margin note'));

    fireEvent.click(screen.getByTestId('annotation-item-color-blue'));
    await waitFor(() => expect(store.getState().annotations[0]?.color).toBe('#93c5fd'));

    // Navigate away to Page 3, then jump back via annotation list.
    const pageInput = screen.getByLabelText('Page number') as HTMLInputElement;
    fireEvent.change(pageInput, { target: { value: '3' } });
    fireEvent.submit(pageInput.closest('form') as HTMLFormElement);
    expect(pageInput).toHaveValue('3');

    fireEvent.click(screen.getByTestId('annotation-jump-button'));
    expect(pageInput).toHaveValue('1');

    // Delete annotation and undo within the current session.
    fireEvent.click(screen.getByTestId('annotation-delete-button'));
    await waitFor(() => expect(store.getState().annotations).toHaveLength(0));
    expect(screen.getByTestId('annotations-empty')).toBeInTheDocument();

    fireEvent.click(await screen.findByTestId('undo-delete-annotation-button'));
    await waitFor(() => expect(store.getState().annotations).toHaveLength(1));
    expect(store.getState().annotations[0]).toMatchObject({
      excerptText: 'First line',
      color: '#93c5fd',
      note: 'Revised margin note',
    });
  });

  it('gives a type a later page adds to the unsupported-annotations notice its full time on screen', async () => {
    const annotations = (subtype: string): PdfPageAnnotations => ({
      links: [],
      embeddedAnnotations: [],
      unsupportedSubtypes: [subtype],
    });
    engineState.pageAnnotations.set(0, annotations('Stamp'));
    engineState.pageAnnotations.set(1, annotations('Sound'));
    let releasePage1 = () => undefined as void;
    engineState.pageAnnotationsGate.set(
      1,
      new Promise<void>((settle) => {
        releasePage1 = settle;
      }),
    );

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      const notice = () => screen.queryByTestId('pdf-unsupported-annotations-notice');
      await waitFor(() => expect(notice()).toHaveTextContent('Stamp'));
      expect(notice()).not.toHaveTextContent('Sound');

      await act(async () => void vi.advanceTimersByTime(INFO_NOTICE_MS - 1000));
      await act(async () => releasePage1());
      await waitFor(() => expect(notice()).toHaveTextContent('Sound, Stamp'));

      // Past the first type's 6 s, the notice is still up, not fading, for the one
      // just added. Stepped, so each timer's effects run before the next second.
      for (let second = 0; second < 2; second += 1) {
        await act(async () => void vi.advanceTimersByTime(1000));
      }
      expect(notice()).not.toBeNull();
      expect(notice()).not.toHaveAttribute('data-fading');

      await act(async () => void vi.advanceTimersByTime(INFO_NOTICE_MS + NOTICE_FADE_MS));
      await waitFor(() => expect(notice()).toBeNull());
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a footnote beside its marker and goes to it with Go to Note (#49)', async () => {
    engineState.pageAnnotations.set(0, {
      links: [
        {
          id: 'note-1',
          rect: { x: 0.75, y: 0.19, width: 0.02, height: 0.05 },
          targetPageIndex: 3,
          targetFraction: 0.45,
        },
      ],
      embeddedAnnotations: [],
      unsupportedSubtypes: [],
    });
    engineState.extraRuns.set(0, [
      { text: '1', rect: { x: 0.755, y: 0.2, width: 0.01, height: 0.02 } },
    ]);
    // Markup in a PDF's text is only characters: the card shows it as written.
    const note = '1 The endnote says <img src=x onerror=alert(1)> plainly.';
    engineState.extraRuns.set(3, [
      { text: note, rect: { x: 0.1, y: 0.5, width: 0.8, height: 0.03 } },
    ]);

    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    const pageInput = screen.getByLabelText('Page number') as HTMLInputElement;

    fireEvent.click(await screen.findByTestId('pdf-internal-link'));
    const card = await screen.findByTestId('link-peek');
    expect(screen.getByTestId('link-peek-text').textContent).toBe(note);
    expect(card.querySelector('img')).toBeNull();
    // Peeking goes nowhere.
    expect(pageInput).toHaveValue('1');
    expect(screen.getByTestId('link-peek-go')).toHaveFocus();

    // A press elsewhere puts it away.
    fireEvent.pointerDown(await scroller());
    expect(screen.queryByTestId('link-peek')).toBeNull();

    fireEvent.click(screen.getByTestId('pdf-internal-link'));
    fireEvent.click(await screen.findByTestId('link-peek-go'));
    expect(pageInput).toHaveValue('4');
    expect((await scroller()).scrollTop).toBeCloseTo(3 * (PAGE_PX + GAP_PX) + 0.45 * PAGE_PX, 0);
    expect(screen.getByTestId('reader-back-chip')).toHaveTextContent('Back to page 1');
    expect(screen.queryByTestId('link-peek')).toBeNull();
    expect(await scroller()).toHaveFocus();
  });

  describe('a footnote card that the reader moved away from (#49)', () => {
    const noteLink = () => {
      engineState.pageAnnotations.set(0, {
        links: [
          {
            id: 'note-1',
            rect: { x: 0.75, y: 0.19, width: 0.02, height: 0.05 },
            targetPageIndex: 3,
            targetFraction: 0.45,
          },
        ],
        embeddedAnnotations: [],
        unsupportedSubtypes: [],
      });
      engineState.extraRuns.set(0, [
        { text: '1', rect: { x: 0.755, y: 0.2, width: 0.01, height: 0.02 } },
      ]);
      engineState.extraRuns.set(3, [
        { text: '1 The note.', rect: { x: 0.1, y: 0.5, width: 0.8, height: 0.03 } },
      ]);
    };

    it('closes when its tab goes to the background, and stays closed', async () => {
      noteLink();
      const { store, documentId } = await setup();
      const view = render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);
      fireEvent.click(await screen.findByTestId('pdf-internal-link'));
      await screen.findByTestId('link-peek');

      // Switching tabs from the keyboard presses nothing in the window.
      view.rerender(<Harness store={store} documentId={documentId} isActive={false} />);
      expect(screen.queryByTestId('link-peek')).toBeNull();
      view.rerender(<Harness store={store} documentId={documentId} />);
      expect(screen.queryByTestId('link-peek')).toBeNull();
    });

    it('closes when the layout moves the marker without a scroll', async () => {
      noteLink();
      // As a browser does: a scroll that ends where it started fires no event, so at
      // the top of the document the card cannot rely on one.
      Element.prototype.scrollTo = function (this: Element, options) {
        const top = (options as ScrollToOptions).top ?? 0;
        if (top === this.scrollTop) return;
        this.scrollTop = top;
        this.dispatchEvent(new Event('scroll'));
      };
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);
      // A click with no press, as Cmd+R or Cmd+= would arrive.
      for (const name of ['Rotate clockwise', 'Zoom in']) {
        fireEvent.click(await screen.findByTestId('pdf-internal-link'));
        await screen.findByTestId('link-peek');
        fireEvent.click(screen.getByRole('button', { name }));
        expect(screen.queryByTestId('link-peek'), name).toBeNull();
      }
    });

    it('never opens, or jumps, once the reader moved on while it was reading', async () => {
      noteLink();
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);
      const pageInput = screen.getByLabelText('Page number') as HTMLInputElement;
      const link = await screen.findByTestId('pdf-internal-link');

      let release = () => undefined as void;
      const held = new Promise<void>((resolve) => (release = resolve));
      engineState.pageTextGate = () => held;
      fireEvent.click(link);
      fireEvent.pointerDown(await scroller());
      engineState.pageTextGate = null;
      await act(async () => release());

      expect(screen.queryByTestId('link-peek')).toBeNull();
      expect(pageInput).toHaveValue('1');
    });
  });

  it('supports lazy thumbnails, continuous/single/two-page display modes, view rotation, internal links, and embedded annotations disclosure', async () => {
    engineState.pageAnnotations.set(0, {
      links: [
        {
          id: 'link-0-0',
          rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.04 },
          targetPageIndex: 3,
          targetFraction: 0.25,
        },
      ],
      embeddedAnnotations: [
        {
          id: 'embed-0-0',
          subtype: 'Highlight',
          rects: [{ x: 0.15, y: 0.3, width: 0.4, height: 0.03 }],
          contents: 'Embedded PDF review note',
          author: 'Reviewer',
          color: 'rgba(255, 217, 51, 0.38)',
        },
      ],
      unsupportedSubtypes: ['Stamp'],
    });

    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    const page0 = await pageElement(0);

    // Embedded annotation and unsupported subtype disclosure on Page 1.
    const embedded = await screen.findByTestId('pdf-embedded-annotation');
    expect(embedded).toHaveAttribute('data-annotation-subtype', 'Highlight');
    expect(screen.getByTestId('pdf-embedded-annotation-note')).toHaveTextContent(
      'Embedded PDF review note',
    );
    expect(await screen.findByTestId('pdf-unsupported-annotations-notice')).toHaveTextContent(
      /Stamp/,
    );
    // It only informs, so it can be closed and fades by itself (ReaderNotice.test.tsx).
    expect(screen.getByTestId('pdf-unsupported-annotations-notice')).toHaveAttribute(
      'data-tone',
      'info',
    );
    fireEvent.click(
      within(screen.getByTestId('pdf-unsupported-annotations-notice')).getByRole('button', {
        name: 'Close notice',
      }),
    );
    expect(screen.queryByTestId('pdf-unsupported-annotations-notice')).toBeNull();

    // Create a user highlight on Page 1 to verify geometry across rotation and display modes.
    const node = textNode(page0, 0);
    select([node, 0], [node, 10]);
    fireEvent.click(await screen.findByRole('button', { name: 'Yellow highlight' }));
    await waitFor(() => expect(store.getState().annotations).toHaveLength(1));

    const highlightEl = () =>
      document.querySelector<HTMLElement>('[data-page-index="0"] [data-annotation-id]');
    expect(highlightEl()?.style.left).toBe('10%');
    expect(highlightEl()?.style.top).toBe('10%');

    // Rotate clockwise (0 -> 90 -> 180 -> 270 -> 0) and verify rotated highlight geometry.
    fireEvent.click(screen.getByTestId('pdf-rotate-button'));
    expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-rotation', '90');
    // At 90° clockwise, canonical (x=0.1, y=0.1, h=0.02) maps to x' = 1 - (0.1 + 0.02) = 0.88, y' = 0.1.
    expect(parseFloat(highlightEl()?.style.left ?? '0')).toBeCloseTo(88, 2);
    expect(parseFloat(highlightEl()?.style.top ?? '0')).toBeCloseTo(10, 2);

    fireEvent.click(screen.getByTestId('pdf-rotate-button'));
    expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-rotation', '180');
    fireEvent.click(screen.getByTestId('pdf-rotate-button'));
    expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-rotation', '270');
    fireEvent.click(screen.getByTestId('pdf-rotate-button'));
    expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-rotation', '0');
    expect(highlightEl()?.style.left).toBe('10%');

    // Internal link on Page 1 navigates to Page 4 (pageIndex 3), partway down it,
    // with a chip that leads back.
    const pageInput = screen.getByLabelText('Page number') as HTMLInputElement;
    // The link's words are no note marker, so it jumps once its text is read (#49).
    fireEvent.click(await screen.findByTestId('pdf-internal-link'));
    await waitFor(() => expect(pageInput).toHaveValue('4'));
    expect(screen.queryByTestId('link-peek')).toBeNull();
    expect((await scroller()).scrollTop).toBeCloseTo(3 * (PAGE_PX + GAP_PX) + 0.25 * PAGE_PX, 0);
    expect(screen.getByTestId('reader-back-chip')).toHaveTextContent('Back to page 1');
    fireEvent.click(screen.getByRole('button', { name: 'Return to previous location' }));
    expect(pageInput).toHaveValue('1');

    // Lazy thumbnails sidebar shows active page and jumps on click.
    fireEvent.keyDown(window, { key: '2', code: 'Digit2', altKey: true, metaKey: true });
    expect(await screen.findByTestId('pdf-thumbnails-sidebar')).toBeInTheDocument();
    expect(screen.getByTestId('pdf-thumbnail-0')).toHaveAttribute('aria-current', 'page');
    fireEvent.click(screen.getByTestId('pdf-thumbnail-2'));
    expect(pageInput).toHaveValue('3');
    expect(screen.getByTestId('pdf-thumbnail-2')).toHaveAttribute('aria-current', 'page');

    // Display modes: Single page and Two pages preserve current reading location (Page 3).
    fireEvent.click(screen.getByTestId('pdf-mode-single'));
    expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-display-mode', 'single');
    expect(pageInput).toHaveValue('3');
    // The paged stage keeps the pages either side rendered, so a turn never has to
    // wait for a canvas: three slots, and no more.
    expect(document.querySelectorAll('[data-page-index]')).toHaveLength(3);
    expect(document.querySelector('[data-page-index="1"]')).not.toBeNull();
    expect(document.querySelector('[data-page-index="2"]')).not.toBeNull();
    expect(document.querySelector('[data-page-index="3"]')).not.toBeNull();

    fireEvent.click(screen.getByTestId('pdf-mode-two-page'));
    expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-display-mode', 'two-page');
    expect(pageInput).toHaveValue('3');
    expect(document.querySelector('[data-page-index="2"]')).not.toBeNull();
    expect(document.querySelector('[data-page-index="3"]')).not.toBeNull();

    fireEvent.click(screen.getByTestId('pdf-mode-continuous'));
    expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-display-mode', 'continuous');
    expect(pageInput).toHaveValue('3');
  });

  it('releases unmounted page and thumbnail canvas bitmaps and bounds per-document LRU caches', async () => {
    const cache = new Map<number, string>();
    for (let i = 0; i < MAX_CACHED_TEXT_PAGES + 8; i += 1) {
      setBoundedLru(cache, i, `page-${i}`, MAX_CACHED_TEXT_PAGES);
    }
    expect(cache.size).toBe(MAX_CACHED_TEXT_PAGES);
    expect(cache.has(0)).toBe(false);
    expect(cache.has(7)).toBe(false);
    expect(getBoundedLru(cache, 8)).toBe('page-8');
    setBoundedLru(cache, 999, 'page-999', MAX_CACHED_TEXT_PAGES);
    expect(cache.has(8)).toBe(true);
    expect(cache.has(9)).toBe(false);

    const { store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} />);
    const page0 = await pageElement(0);
    const page0Canvas = page0.querySelector('canvas') as HTMLCanvasElement;
    expect(page0Canvas.width).toBeGreaterThan(0);

    fireEvent.click(screen.getByTestId('sidebar-toggle'));
    fireEvent.click(screen.getByTestId('navigator-tab-thumbnails'));
    const thumb0 = await screen.findByTestId('pdf-thumbnail-0');
    const thumb0Canvas = thumb0.querySelector('canvas') as HTMLCanvasElement;
    expect(thumb0Canvas.width).toBeGreaterThan(0);

    // Hiding the sidebar (⌥⌘1) unmounts thumbnail canvases and zeroes their backing store.
    fireEvent.keyDown(window, { key: '1', code: 'Digit1', altKey: true, metaKey: true });
    expect(screen.queryByTestId('navigator-sidebar')).not.toBeInTheDocument();
    expect(thumb0Canvas.width).toBe(0);
    expect(thumb0Canvas.height).toBe(0);

    // Unmounting the viewer zeroes page canvas backing stores and clears text layers.
    view.unmount();
    expect(page0Canvas.width).toBe(0);
    expect(page0Canvas.height).toBe(0);
  });

  it('peels stationary stage slots in curl mode, tracks horizontal scrubs, and resets on settle', async () => {
    const { store, documentId } = await setup();
    render(
      <Harness
        store={store}
        documentId={documentId}
        preferences={{ ...DEFAULT_READING_PREFERENCES, pageTransition: 'curl' }}
      />,
    );

    fireEvent.click(await screen.findByTestId('pdf-mode-two-page'));
    await pageElement(0);
    const scroll = await scroller();
    const stage = screen.getByTestId('pdf-stage');

    const frames: FrameRequestCallback[] = [];
    let clock = 0;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => clock);

    try {
      fireEvent.click(screen.getByRole('button', { name: 'Next Page' }));

      const outgoingSlot = stage.querySelector<HTMLElement>('[data-stage-row="0"]')!;
      const incomingSlot = stage.querySelector<HTMLElement>('[data-stage-row="1"]')!;
      const shadow = screen.getByTestId('page-turn-shadow');
      const leaf = shadow.querySelector<HTMLElement>('[data-curl-part="leaf"]')!;
      const spine = shadow.querySelector<HTMLElement>('[data-curl-part="spine"]')!;

      // Initial curl frame starts cleanly; mid-turn frame clips outgoing slot without rotateY.
      clock = 40;
      act(() => {
        frames.shift()?.(clock);
      });
      expect(stage.style.transform).toBe('');
      expect(outgoingSlot.style.zIndex).toBe('2');
      expect(incomingSlot.style.zIndex).toBe('1');
      expect(outgoingSlot.style.clipPath).toContain('polygon(');
      expect(Number(leaf.style.opacity)).toBeGreaterThan(0.5);
      expect(Number(spine.style.opacity)).toBeGreaterThan(0.2);

      // Finishing the rAF loop clears clipPath, zIndex overrides, and shadow opacity.
      clock = 500;
      act(() => {
        frames.shift()?.(clock);
      });
      expect(outgoingSlot.style.clipPath).toBe('');
      expect(outgoingSlot.style.zIndex).toBe('');
      expect(leaf.style.opacity).toBe('0');

      // Horizontal trackpad wheel scrubs the curl 1:1 from the landed spread before release.
      vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, PANE_PX, 600));
      act(() => {
        fireEvent.wheel(scroll, { deltaX: -80, deltaY: 0 });
      });
      const scrubbingSlot = stage.querySelector<HTMLElement>('[data-stage-row="1"]')!;
      expect(scrubbingSlot.style.clipPath).toContain('polygon(');
      expect(Number(leaf.style.opacity)).toBeGreaterThan(0.1);
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it('commits rapid successive turns and reversals cleanly in slide mode', async () => {
    const originalAnimate = HTMLElement.prototype.animate;
    const pending: {
      resolve: () => void;
      cancel: ReturnType<typeof vi.fn<() => void>>;
    }[] = [];
    HTMLElement.prototype.animate = vi.fn(function () {
      let resolveFinished: () => void = () => undefined;
      let rejectFinished: (reason?: unknown) => void = () => undefined;
      const finished = new Promise<Animation>((resolve, reject) => {
        resolveFinished = () => resolve({} as Animation);
        rejectFinished = reject;
      });
      const cancel = vi.fn(() => {
        rejectFinished(new DOMException('AbortError', 'AbortError'));
      });
      const entry = { resolve: resolveFinished, cancel };
      pending.push(entry);
      return {
        id: '',
        finished,
        cancel,
      } as unknown as Animation;
    });

    try {
      window.localStorage.clear();
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);
      fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
      const readout = screen.getByTestId('reader-footer-readout');
      fireEvent.click(readout); // Page 1 of 5
      expect(readout).toHaveTextContent('Page 1 of 5');

      const nextButton = screen.getByRole('button', { name: 'Next Page' });
      const prevButton = screen.getByRole('button', { name: 'Previous Page' });

      // Rapid double Next Page before the first slide settles -> Page 3 of 5.
      fireEvent.click(nextButton);
      fireEvent.click(nextButton);
      expect(pending).toHaveLength(2);
      expect(pending[0]?.cancel).toHaveBeenCalledTimes(1);
      await act(async () => {
        pending.at(-1)?.resolve();
      });
      expect(readout).toHaveTextContent('Page 3 of 5');
      expect(screen.getByTestId('pdf-stage').style.transform).toBe('');

      // Rapid Next Page then immediate Previous Page reversal -> back to Page 3 of 5.
      fireEvent.click(nextButton);
      fireEvent.click(prevButton);
      expect(pending).toHaveLength(4);
      expect(pending[2]?.cancel).toHaveBeenCalledTimes(1);
      await act(async () => {
        pending.at(-1)?.resolve();
      });
      expect(readout).toHaveTextContent('Page 3 of 5');
      expect(screen.getByTestId('pdf-stage').style.transform).toBe('');
    } finally {
      HTMLElement.prototype.animate = originalAnimate;
    }
  });

  it('saves the page a two-page turn lands on, though the pane never scrolls', async () => {
    const { backend, store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    fireEvent.click(screen.getByRole('radio', { name: 'Two pages' }));
    await pageElement(1);
    const pane = await scroller();
    expect(pane.scrollTop).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: 'Next Page' }));
    const readout = screen.getByTestId('reader-footer-readout');
    fireEvent.click(readout);
    expect(readout).toHaveTextContent('Page 3 of 5');
    // Each staged spread starts at the top, so the turn writes 0 over 0 and no
    // scroll event can carry the new page: the explicit report is what saves it.
    expect(pane.scrollTop).toBe(0);
    await waitFor(
      () => {
        const cursor = store.getState().documents[0]?.lastCursorAnchor as PdfAnchor | null;
        expect(cursor?.pageIndex).toBe(2);
      },
      { timeout: 2000 },
    );
    view.unmount();

    const reopened = await reopen(backend);
    render(<Harness store={reopened} documentId={documentId} />);
    await pageElement(2);
    expect(screen.getByTestId('reader-footer-readout')).toHaveTextContent('Page 3 of 5');
  });

  it('lets a jump made during a slide win over the slide it interrupted', async () => {
    const originalAnimate = HTMLElement.prototype.animate;
    const pending: { resolve: () => void; cancel: ReturnType<typeof vi.fn<() => void>> }[] = [];
    HTMLElement.prototype.animate = vi.fn(function () {
      let resolveFinished: () => void = () => undefined;
      let rejectFinished: (reason?: unknown) => void = () => undefined;
      const finished = new Promise<Animation>((resolve, reject) => {
        resolveFinished = () => resolve({} as Animation);
        rejectFinished = reject;
      });
      const cancel = vi.fn(() => rejectFinished(new DOMException('AbortError', 'AbortError')));
      pending.push({ resolve: resolveFinished, cancel });
      return { id: '', finished, cancel } as unknown as Animation;
    });

    try {
      window.localStorage.clear();
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);
      fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
      const readout = screen.getByTestId('reader-footer-readout');
      fireEvent.click(readout);
      expect(readout).toHaveTextContent('Page 1 of 5');

      fireEvent.click(screen.getByRole('button', { name: 'Next Page' }));
      expect(pending).toHaveLength(1);
      const pageInput = screen.getByLabelText('Page number');
      fireEvent.change(pageInput, { target: { value: '4' } });
      fireEvent.submit(pageInput.closest('form') as HTMLFormElement);
      expect(readout).toHaveTextContent('Page 4 of 5');
      expect(pending[0]?.cancel).toHaveBeenCalledTimes(1);

      // The interrupted slide must not drag the reader back to the page it wanted.
      await act(async () => {
        pending[0]?.resolve();
      });
      expect(readout).toHaveTextContent('Page 4 of 5');
      expect(screen.getByTestId('pdf-stage').style.transform).toBe('');
    } finally {
      HTMLElement.prototype.animate = originalAnimate;
    }
  });

  it('keeps zoomed stage slots from overlapping, so the neighbour never covers the page', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' })); // 125%
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' })); // 150%
    expect(screen.getByTestId('pdf-zoom-level')).toHaveTextContent('150%');

    const stage = screen.getByTestId('pdf-stage');
    const boxes = [...stage.querySelectorAll<HTMLElement>('[data-stage-row]')].map((slot) => ({
      row: Number(slot.dataset.stageRow),
      left: Number.parseFloat(slot.style.left),
      width: Number.parseFloat(slot.style.width),
    }));
    const current = boxes.find((box) => box.row === 0);
    const next = boxes.find((box) => box.row === 1);
    expect(current).toBeDefined();
    expect(next).toBeDefined();
    // A 612 px page at 150% is 918 px: wider than the 612 px pane.
    expect(current?.width).toBeCloseTo(612 * 1.5, 0);
    expect(next?.left).toBeGreaterThanOrEqual((current?.left ?? 0) + (current?.width ?? 0));
    // The column scrolls the whole zoomed page, and still clips the neighbours.
    expect(stage.parentElement?.style.width).toBe(`${Math.ceil(612 * 1.5 + 24)}px`);
  });

  it('bounds the scrollable column to a smaller page between larger ones', async () => {
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' })); // 125%
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' })); // 150%
    expect(screen.getByTestId('pdf-zoom-level')).toHaveTextContent('150%');

    const pageInput = screen.getByLabelText('Page number');
    fireEvent.change(pageInput, { target: { value: '4' } });
    fireEvent.submit(pageInput.closest('form') as HTMLFormElement);
    await pageElement(3);

    const stage = screen.getByTestId('pdf-stage');
    const column = stage.parentElement as HTMLElement;
    // Page 4 is 306 x 400, so 459 x 600 at 150%; pages 3 and 5 are 918 x 1200. The
    // column follows the page being read, so it cannot scroll into blank space.
    expect(column.style.height).toBe('600px');
    expect(column.style.width).toBe('100%');
    // The larger neighbours are still staged, ready for the turn.
    const rows = [...stage.querySelectorAll<HTMLElement>('[data-stage-row]')].map((slot) =>
      Number(slot.dataset.stageRow),
    );
    expect(rows).toEqual([2, 3, 4]);
  });

  it('lets a taller page paint during the turn, then bounds the column again', async () => {
    const originalAnimate = HTMLElement.prototype.animate;
    const pending: (() => void)[] = [];
    HTMLElement.prototype.animate = vi.fn(function () {
      let resolveFinished: () => void = () => undefined;
      const finished = new Promise<Animation>((resolve) => {
        resolveFinished = () => resolve({} as Animation);
      });
      pending.push(resolveFinished);
      return { id: '', finished, cancel: vi.fn() } as unknown as Animation;
    });

    try {
      window.localStorage.clear();
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);
      fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
      fireEvent.click(screen.getByRole('button', { name: 'Actual size' }));
      fireEvent.click(screen.getByRole('button', { name: 'Zoom in' })); // 125%
      const pageInput = screen.getByLabelText('Page number');
      fireEvent.change(pageInput, { target: { value: '4' } });
      fireEvent.submit(pageInput.closest('form') as HTMLFormElement);
      await pageElement(3);

      const stage = screen.getByTestId('pdf-stage');
      const column = stage.parentElement as HTMLElement;
      // Page 4 is 306 x 400, so 382 x 500 at 125%: narrower and shorter than the pane.
      expect(column.style.height).toBe('500px');
      expect(column.style.width).toBe('100%');

      // Page 5 is 612 x 792, so 765 x 1000: the column holds it while the stage slides,
      // or the part below page 4's boundary would be cut off until the turn commits.
      fireEvent.click(screen.getByRole('button', { name: 'Next Page' }));
      expect(column.style.height).toBe('1000px');
      expect(column.style.width).toBe(`${Math.ceil(612 * 1.25 + 24)}px`);
      await act(async () => {
        pending.at(-1)?.();
      });
      // At rest the column is the page being read again: page 5, which is the tall one.
      expect(column.style.height).toBe('1000px');

      // Back the other way: the taller page is now the outgoing one, and the column
      // must still hold it while it slides away.
      fireEvent.click(screen.getByRole('button', { name: 'Previous Page' }));
      expect(column.style.height).toBe('1000px');
      await act(async () => {
        pending.at(-1)?.();
      });
      expect(column.style.height).toBe('500px');
      expect(column.style.width).toBe('100%');
    } finally {
      HTMLElement.prototype.animate = originalAnimate;
    }
  });

  it('settles a swipe with the configured transition instead of always sliding', async () => {
    const originalAnimate = HTMLElement.prototype.animate;
    const calls: Keyframe[][] = [];
    HTMLElement.prototype.animate = vi.fn(function (keyframes: Keyframe[]) {
      calls.push(keyframes);
      return {
        id: '',
        finished: Promise.resolve({} as Animation),
        cancel: vi.fn(),
      } as unknown as Animation;
    });

    try {
      window.localStorage.clear();
      const { store, documentId } = await setup();
      const view = render(
        <Harness
          store={store}
          documentId={documentId}
          preferences={{ ...DEFAULT_READING_PREFERENCES, pageTransition: 'none' }}
        />,
      );
      await pageElement(0);
      fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
      const pane = await scroller();
      vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, PANE_PX, 600));
      const readout = screen.getByTestId('reader-footer-readout');
      fireEvent.click(readout);
      expect(readout).toHaveTextContent('Page 1 of 5');

      fireEvent.wheel(pane, { deltaX: 80, deltaY: 0 });
      fireEvent.wheel(pane, { deltaX: 80, deltaY: 0 });
      expect(screen.getByTestId('pdf-stage').style.transform).toBe('translateX(-160px)');
      await act(async () => {
        await new Promise((resolve) => window.setTimeout(resolve, SCRUB_IDLE_MS + 30));
      });
      // None: the page is committed at once, and nothing animates.
      expect(readout).toHaveTextContent('Page 2 of 5');
      expect(screen.getByTestId('pdf-stage').style.transform).toBe('');
      expect(calls).toHaveLength(0);

      // Fade and stack play on the incoming page rather than sliding the strip.
      view.rerender(
        <Harness
          store={store}
          documentId={documentId}
          preferences={{ ...DEFAULT_READING_PREFERENCES, pageTransition: 'fade' }}
        />,
      );
      fireEvent.wheel(pane, { deltaX: 80, deltaY: 0 });
      fireEvent.wheel(pane, { deltaX: 80, deltaY: 0 });
      await act(async () => {
        await new Promise((resolve) => window.setTimeout(resolve, SCRUB_IDLE_MS + 30));
      });
      expect(readout).toHaveTextContent('Page 3 of 5');
      expect(calls.at(-1)).toEqual([{ opacity: 0.2 }, { opacity: 1 }]);
      expect(screen.getByTestId('pdf-stage').style.transform).toBe('');
    } finally {
      HTMLElement.prototype.animate = originalAnimate;
    }
  });

  describe('continuous scroll fade and viewport step (#103)', () => {
    it('shows only None and Fade in AppearanceMenu while continuous, preserving pageTransition across mode switches', async () => {
      const { store, documentId } = await setup();
      await act(() => store.getState().updateReadingPreferences({ pageTransition: 'curl' }));

      function StorePrefsHarness() {
        const prefs = store((s) => s.readingPreferences);
        return (
          <Harness
            store={store}
            documentId={documentId}
            preferences={prefs}
            onPreferencesChange={(patch) => void store.getState().updateReadingPreferences(patch)}
          />
        );
      }

      render(<StorePrefsHarness />);
      await pageElement(0);

      fireEvent.click(screen.getByRole('button', { name: 'Reading appearance' }));
      let popover = await screen.findByTestId('appearance-popover');
      let pageTurnGroup = within(popover).getByRole('radiogroup', { name: 'Page turn' });
      expect(
        within(pageTurnGroup)
          .getAllByRole('radio')
          .map((el) => el.textContent),
      ).toEqual(['None', 'Fade']);
      expect(within(pageTurnGroup).getByRole('radio', { name: 'Fade' })).toHaveAttribute(
        'aria-checked',
        'true',
      );

      fireEvent.click(within(pageTurnGroup).getByRole('radio', { name: 'None' }));
      expect(store.getState().readingPreferences.scrollPageTransition).toBe('none');
      expect(store.getState().readingPreferences.pageTransition).toBe('curl');
      fireEvent.click(screen.getByRole('button', { name: 'Reading appearance' }));

      // Switch to Single page: all 5 transitions reappear with Curl still active.
      fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
      fireEvent.click(screen.getByRole('button', { name: 'Reading appearance' }));
      popover = await screen.findByTestId('appearance-popover');
      pageTurnGroup = within(popover).getByRole('radiogroup', { name: 'Page turn' });
      expect(
        within(pageTurnGroup)
          .getAllByRole('radio')
          .map((el) => el.textContent),
      ).toEqual(['None', 'Slide', 'Fade', 'Curl', 'Stack']);
      expect(within(pageTurnGroup).getByRole('radio', { name: 'Curl' })).toHaveAttribute(
        'aria-checked',
        'true',
      );
      fireEvent.click(screen.getByRole('button', { name: 'Reading appearance' }));

      // Switch back to Continuous scroll: None remains active for scrolling.
      fireEvent.click(screen.getByRole('radio', { name: 'Continuous scroll' }));
      fireEvent.click(screen.getByRole('button', { name: 'Reading appearance' }));
      popover = await screen.findByTestId('appearance-popover');
      pageTurnGroup = within(popover).getByRole('radiogroup', { name: 'Page turn' });
      expect(within(pageTurnGroup).getByRole('radio', { name: 'None' })).toHaveAttribute(
        'aria-checked',
        'true',
      );
    });

    it('steps by viewport with obscured-line continuity and fades only visible continuous rows', async () => {
      const originalAnimate = HTMLElement.prototype.animate;
      const animatedTargets: { element: HTMLElement; keyframes: Keyframe[] }[] = [];
      HTMLElement.prototype.animate = vi.fn(function (this: HTMLElement, keyframes: Keyframe[]) {
        animatedTargets.push({ element: this, keyframes });
        return {
          id: PAGE_TURN_ANIMATION_ID,
          finished: Promise.resolve({} as Animation),
          cancel: vi.fn(),
        } as unknown as Animation;
      });

      const originalGetClientRects = Range.prototype.getClientRects;
      try {
        // Place the second span of page 0 straddling the bottom of the 600 px viewport (588..612).
        Range.prototype.getClientRects = function (this: Range) {
          const span = this.startContainer.parentElement as Element;
          const page = span.closest('[data-page-index]');
          const pageIndex = Number(page?.getAttribute('data-page-index') ?? 0);
          const line = [...(span.parentElement as Element).children]
            .filter((child) => child.tagName === 'SPAN')
            .indexOf(span);
          const top =
            pageIndex === 0 && line === 1 ? 588 : 50 + pageIndex * (PAGE_PX + GAP_PX) + line * 40;
          return [new DOMRect(161, top, 120, 24)] as unknown as DOMRectList;
        };

        const { store, documentId } = await setup();
        render(
          <Harness
            store={store}
            documentId={documentId}
            preferences={{ ...DEFAULT_READING_PREFERENCES, pageTransition: 'curl' }}
          />,
        );
        await pageElement(0);
        const pane = await scroller();
        vi.spyOn(pane, 'scrollHeight', 'get').mockReturnValue(5 * (PAGE_PX + GAP_PX));
        const pageContent = pane.firstElementChild as HTMLElement;
        const readout = screen.getByTestId('reader-footer-readout');
        fireEvent.click(readout); // Page 1 of 5

        // Space steps forward keeping the straddling line (588..612) wholly visible with 24px context pad -> 564.
        expect(fireEvent.keyDown(pane, { key: ' ', code: 'Space' })).toBe(false);
        expect(pane.scrollTop).toBe(564);
        expect(animatedTargets.length).toBeGreaterThan(0);
        expect(animatedTargets.some((entry) => entry.element === pageContent)).toBe(false);
        expect(
          animatedTargets.every((entry) => entry.element.hasAttribute('data-continuous-row')),
        ).toBe(true);
        expect(animatedTargets.every((entry) => entry.keyframes.length === 2)).toBe(true);
        expect(animatedTargets[0]?.keyframes).toEqual([{ opacity: 0.2 }, { opacity: 1 }]);
        const animatedRows = animatedTargets.map((entry) => entry.element.dataset.continuousRow);
        expect(animatedRows).toContain('0');
        expect(animatedRows).toContain('1');
        expect(animatedRows).not.toContain('2');

        // Go menu, PageDown, ArrowRight, and scrubber arrows all trigger continuous step + fade.
        animatedTargets.length = 0;
        forgetRecentCommandRuns();
        act(() => void runCommand('go.nextPage', 'menu'));
        forgetRecentCommandRuns();
        expect(pane.scrollTop).toBeGreaterThan(564);
        expect(animatedTargets.length).toBeGreaterThan(0);
        expect(readout).toHaveTextContent('Page 2 of 5');

        animatedTargets.length = 0;
        const scrubber = screen.getByTestId('progress-scrubber');
        fireEvent.keyDown(scrubber, { key: 'ArrowLeft', code: 'ArrowLeft' });
        expect(animatedTargets.length).toBeGreaterThan(0);

        animatedTargets.length = 0;
        fireEvent.keyDown(pane, { key: 'PageDown', code: 'PageDown' });
        expect(animatedTargets.length).toBeGreaterThan(0);

        animatedTargets.length = 0;
        fireEvent.keyDown(pane, { key: 'ArrowLeft', code: 'ArrowLeft' });
        expect(animatedTargets.length).toBeGreaterThan(0);

        // Shift+Space and PageUp step backward with top-straddling line continuity.
        const beforeBack = pane.scrollTop;
        animatedTargets.length = 0;
        fireEvent.keyDown(pane, { key: ' ', code: 'Space', shiftKey: true });
        expect(pane.scrollTop).toBeLessThan(beforeBack);
        expect(animatedTargets.length).toBeGreaterThan(0);

        animatedTargets.length = 0;
        fireEvent.keyDown(pane, { key: 'PageUp', code: 'PageUp' });
        expect(animatedTargets.length).toBeGreaterThan(0);

        // Stepping forward again syncs cursor anchor after debounce.
        fireEvent.keyDown(pane, { key: ' ', code: 'Space' });
        await waitFor(
          () => {
            const cursor = store.getState().documents[0]?.lastCursorAnchor as PdfAnchor | null;
            expect(cursor).not.toBeNull();
            expect(cursor?.rects[0]?.y).toBeGreaterThan(0);
          },
          { timeout: 2000 },
        );

        // Normal wheel and non-page-turn jumps (Go To page, Back) stay instant without fade.
        animatedTargets.length = 0;
        expect(fireEvent.wheel(pane, { deltaY: 120 })).toBe(true);
        expect(animatedTargets).toHaveLength(0);

        const pageInput = screen.getByLabelText('Page number');
        fireEvent.change(pageInput, { target: { value: '4' } });
        fireEvent.submit(pageInput.closest('form') as HTMLFormElement);
        expect(readout).toHaveTextContent('Page 4 of 5');
        expect(animatedTargets).toHaveLength(0);
      } finally {
        HTMLElement.prototype.animate = originalAnimate;
        Range.prototype.getClientRects = originalGetClientRects;
      }
    });

    it('is a no-op at document boundaries and skips animation for none or reduced motion', async () => {
      const originalAnimate = HTMLElement.prototype.animate;
      const animateSpy = vi.fn(function () {
        return {
          id: PAGE_TURN_ANIMATION_ID,
          finished: Promise.resolve({} as Animation),
          cancel: vi.fn(),
        } as unknown as Animation;
      });
      HTMLElement.prototype.animate = animateSpy;

      try {
        const { store, documentId } = await setup();
        const maxHeight = 5 * (PAGE_PX + GAP_PX);
        const view = render(
          <Harness
            store={store}
            documentId={documentId}
            preferences={{
              ...DEFAULT_READING_PREFERENCES,
              pageTransition: 'curl',
              scrollPageTransition: null,
            }}
          />,
        );
        await pageElement(0);
        const pane = await scroller();
        vi.spyOn(pane, 'scrollHeight', 'get').mockReturnValue(maxHeight);

        // Top boundary: Previous Page does not scroll or animate.
        expect(pane.scrollTop).toBe(0);
        fireEvent.keyDown(pane, { key: 'ArrowLeft', code: 'ArrowLeft' });
        expect(pane.scrollTop).toBe(0);
        expect(animateSpy).not.toHaveBeenCalled();

        // Bottom boundary: Next Page does not scroll or animate.
        await scrollTo(maxHeight - VIEWPORT_PX);
        fireEvent.keyDown(pane, { key: ' ', code: 'Space' });
        expect(pane.scrollTop).toBe(maxHeight - VIEWPORT_PX);
        expect(animateSpy).not.toHaveBeenCalled();

        // scrollPageTransition: 'none' steps scrollTop without calling animate.
        await scrollTo(0);
        view.rerender(
          <Harness
            store={store}
            documentId={documentId}
            preferences={{
              ...DEFAULT_READING_PREFERENCES,
              pageTransition: 'curl',
              scrollPageTransition: 'none',
            }}
          />,
        );
        fireEvent.keyDown(pane, { key: 'PageDown', code: 'PageDown' });
        expect(pane.scrollTop).toBeGreaterThan(0);
        expect(animateSpy).not.toHaveBeenCalled();

        // Reduced motion skips animation even when scrollPageTransition is 'fade'.
        await scrollTo(0);
        view.rerender(
          <Harness
            store={store}
            documentId={documentId}
            preferences={{
              ...DEFAULT_READING_PREFERENCES,
              pageTransition: 'slide',
              scrollPageTransition: 'fade',
            }}
          />,
        );
        const originalMatchMedia = window.matchMedia;
        window.matchMedia = vi.fn((query: string) => ({
          matches: query === '(prefers-reduced-motion: reduce)',
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })) as unknown as typeof window.matchMedia;
        try {
          fireEvent.keyDown(pane, { key: 'ArrowRight', code: 'ArrowRight' });
          expect(pane.scrollTop).toBeGreaterThan(0);
          expect(animateSpy).not.toHaveBeenCalled();
        } finally {
          window.matchMedia = originalMatchMedia;
        }
      } finally {
        HTMLElement.prototype.animate = originalAnimate;
      }
    });
  });

  describe('paginated vertical mouse wheel and zoom priority (#106)', () => {
    it('turns immediately in fit-page for single and two-page modes, while leaving continuous untouched', async () => {
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);
      const pane = await scroller();
      vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, PANE_PX, 600));
      const readout = screen.getByTestId('reader-footer-readout');
      fireEvent.click(readout); // Page 1 of 5

      // Continuous mode keeps native vertical wheel scrolling.
      expect(fireEvent.wheel(pane, { deltaY: 120 })).toBe(true);
      expect(readout).toHaveTextContent('Page 1 of 5');

      // Single page + Fit page (576 <= 601): immediate turns on mouse notch, line mode, and trackpad ticks.
      fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
      fireEvent.click(screen.getByRole('button', { name: 'Fit page' }));
      expect(readout).toHaveTextContent('Page 1 of 5');

      // At page 0 boundary wheeling up stays at Page 1 and prevents outer rubber-banding.
      expect(fireEvent.wheel(pane, { deltaY: -120 })).toBe(false);
      expect(readout).toHaveTextContent('Page 1 of 5');

      // Pixel notch down -> Page 2.
      expect(fireEvent.wheel(pane, { deltaY: 120 })).toBe(false);
      expect(readout).toHaveTextContent('Page 2 of 5');

      // DOM_DELTA_LINE notch down -> Page 3.
      expect(fireEvent.wheel(pane, { deltaY: 1, deltaMode: 1 })).toBe(false);
      expect(readout).toHaveTextContent('Page 3 of 5');

      // Trackpad vertical stream accumulation -> Page 4, then up -> Page 3.
      expect(fireEvent.wheel(pane, { deltaY: 22 })).toBe(false);
      expect(fireEvent.wheel(pane, { deltaY: 22 })).toBe(false);
      expect(readout).toHaveTextContent('Page 4 of 5');
      expect(fireEvent.wheel(pane, { deltaY: -120 })).toBe(false);
      expect(readout).toHaveTextContent('Page 3 of 5');

      // Two pages + Fit page turns whole spreads.
      fireEvent.click(screen.getByRole('radio', { name: 'Two pages' }));
      expect(readout).toHaveTextContent('Page 3 of 5');
      expect(fireEvent.wheel(pane, { deltaY: 120 })).toBe(false);
      expect(readout).toHaveTextContent('Page 5 of 5');
      // Last spread boundary absorbs without advancing.
      expect(fireEvent.wheel(pane, { deltaY: 120 })).toBe(false);
      expect(readout).toHaveTextContent('Page 5 of 5');
      expect(fireEvent.wheel(pane, { deltaY: -120 })).toBe(false);
      expect(readout).toHaveTextContent('Page 3 of 5');
    });

    it('scrolls overflowing zoomed pages first and enforces the 250ms edge-settle latch', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const { store, documentId } = await setup();
        render(
          <Harness
            store={store}
            documentId={documentId}
            preferences={{ ...DEFAULT_READING_PREFERENCES, pageTransition: 'none' }}
          />,
        );
        await pageElement(0);
        const pane = await scroller();
        vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, PANE_PX, 600));
        const readout = screen.getByTestId('reader-footer-readout');
        fireEvent.click(readout);

        // Single page at Fit width: page height is 800 > viewport 600.
        fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
        expect(readout).toHaveTextContent('Page 1 of 5');

        // At top (scrollTop = 0), wheeling down lets the page scroll natively.
        expect(fireEvent.wheel(pane, { deltaY: 120 })).toBe(true);
        expect(readout).toHaveTextContent('Page 1 of 5');

        // Middle of page (scrollTop = 100): both up and down allow native page scroll.
        pane.scrollTop = 100;
        act(() => void pane.dispatchEvent(new Event('scroll')));
        expect(fireEvent.wheel(pane, { deltaY: 120 })).toBe(true);
        expect(fireEvent.wheel(pane, { deltaY: -120 })).toBe(true);
        expect(readout).toHaveTextContent('Page 1 of 5');

        // Reach bottom edge (scrollTop = 200): decaying momentum within 250ms is absorbed without turning.
        pane.scrollTop = 200;
        act(() => void pane.dispatchEvent(new Event('scroll')));
        vi.advanceTimersByTime(100);
        expect(fireEvent.wheel(pane, { deltaY: 120 })).toBe(true);
        expect(readout).toHaveTextContent('Page 1 of 5');

        // Refreshing momentum at 150ms keeps the latch alive; 200ms later it is still latched.
        vi.advanceTimersByTime(200);
        expect(fireEvent.wheel(pane, { deltaY: 120 })).toBe(true);
        expect(readout).toHaveTextContent('Page 1 of 5');

        // Once settled >= 250ms at the bottom edge, wheeling down turns to Page 2.
        vi.advanceTimersByTime(260);
        expect(fireEvent.wheel(pane, { deltaY: 120 })).toBe(false);
        expect(readout).toHaveTextContent('Page 2 of 5');

        // On Page 2 at top (scrollTop = 0), simulate scrolling up to the top edge then settling.
        pane.scrollTop = 80;
        act(() => void pane.dispatchEvent(new Event('scroll')));
        pane.scrollTop = 0;
        act(() => void pane.dispatchEvent(new Event('scroll')));
        vi.advanceTimersByTime(100);
        expect(fireEvent.wheel(pane, { deltaY: -120 })).toBe(true);
        expect(readout).toHaveTextContent('Page 2 of 5');
        vi.advanceTimersByTime(260);
        expect(fireEvent.wheel(pane, { deltaY: -120 })).toBe(false);
        expect(readout).toHaveTextContent('Page 1 of 5');

        // Two-page zoomed in (125% -> 1000 px tall): overflows vertically, waits for edge settle.
        fireEvent.click(screen.getByRole('radio', { name: 'Two pages' }));
        fireEvent.click(screen.getByRole('button', { name: 'Zoom in' })); // 50%
        fireEvent.click(screen.getByRole('button', { name: 'Zoom in' })); // 75%
        fireEvent.click(screen.getByRole('button', { name: 'Zoom in' })); // 100%
        fireEvent.click(screen.getByRole('button', { name: 'Zoom in' })); // 125%
        vi.spyOn(pane, 'scrollWidth', 'get').mockReturnValue(2000);
        pane.scrollTop = 0;
        expect(fireEvent.wheel(pane, { deltaY: 120 })).toBe(true);
        expect(readout).toHaveTextContent('Page 1 of 5');
        pane.scrollTop = 400;
        vi.advanceTimersByTime(300);
        expect(fireEvent.wheel(pane, { deltaY: 120 })).toBe(false);
        expect(readout).toHaveTextContent('Page 3 of 5');
      } finally {
        vi.useRealTimers();
      }
    });

    it('treats an incoming slide page as top-aligned and preserves zoom/modifiers/drag priority', async () => {
      const originalAnimate = HTMLElement.prototype.animate;
      const pending: { resolve: () => void; cancel: ReturnType<typeof vi.fn<() => void>> }[] = [];
      HTMLElement.prototype.animate = vi.fn(function () {
        let resolveFinished: () => void = () => undefined;
        let rejectFinished: (reason?: unknown) => void = () => undefined;
        const finished = new Promise<Animation>((resolve, reject) => {
          resolveFinished = () => resolve({} as Animation);
          rejectFinished = reject;
        });
        const cancel = vi.fn(() => rejectFinished(new DOMException('AbortError', 'AbortError')));
        pending.push({ resolve: resolveFinished, cancel });
        return { id: PAGE_TURN_ANIMATION_ID, finished, cancel } as unknown as Animation;
      });

      try {
        const { store, documentId } = await setup();
        render(
          <Harness
            store={store}
            documentId={documentId}
            preferences={{ ...DEFAULT_READING_PREFERENCES, pageTransition: 'slide' }}
          />,
        );
        await pageElement(0);
        const pane = await scroller();
        vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, PANE_PX, 600));
        const readout = screen.getByTestId('reader-footer-readout');
        fireEvent.click(readout);
        fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));

        // At bottom of overflowing page 1, turn to page 2 -> slide starts (activeSlideRef active).
        pane.scrollTop = 200;
        expect(fireEvent.wheel(pane, { deltaY: 120 })).toBe(false);
        expect(pending).toHaveLength(1);
        // While sliding to page 2, another wheel down scrolls page 2 instead of skipping to page 3.
        expect(fireEvent.wheel(pane, { deltaY: 120 })).toBe(true);
        await act(async () => {
          pending[0]?.resolve();
        });
        expect(readout).toHaveTextContent('Page 2 of 5');

        // Modifiers (Ctrl+wheel zoom, Meta, Alt, Shift) and active drag (buttons: 1) never turn pages.
        fireEvent.click(screen.getByRole('button', { name: 'Fit page' }));
        expect(
          fireEvent.wheel(pane, { deltaY: -100, ctrlKey: true, clientX: 318, clientY: 300 }),
        ).toBe(false);
        expect((pane.firstElementChild as HTMLElement).style.transform).toMatch(/^scale\(/);
        await waitFor(() => expect(screen.getByTestId('pdf-zoom-level')).toHaveTextContent('88%'));
        expect(readout).toHaveTextContent('Page 2 of 5');

        expect(fireEvent.wheel(pane, { deltaY: 120, metaKey: true })).toBe(true);
        expect(fireEvent.wheel(pane, { deltaY: 120, altKey: true })).toBe(true);
        expect(fireEvent.wheel(pane, { deltaY: 120, shiftKey: true })).toBe(true);
        expect(fireEvent.wheel(pane, { deltaY: 120, buttons: 1 })).toBe(true);
        expect(readout).toHaveTextContent('Page 2 of 5');

        // WebKit pinch gestures remain intact alongside vertical wheel turns.
        const gStart = new Event('gesturestart', { bubbles: true, cancelable: true });
        Object.assign(gStart, { scale: 1, clientX: 318, clientY: 300 });
        const gChange = new Event('gesturechange', { bubbles: true, cancelable: true });
        Object.assign(gChange, { scale: 1.5, clientX: 318, clientY: 300 });
        const gEnd = new Event('gestureend', { bubbles: true, cancelable: true });
        Object.assign(gEnd, { scale: 1.5, clientX: 318, clientY: 300 });
        act(() => {
          pane.dispatchEvent(gStart);
          pane.dispatchEvent(gChange);
        });
        expect((pane.firstElementChild as HTMLElement).style.transform).toBe('scale(1.5)');
        act(() => void pane.dispatchEvent(gEnd));
        expect(screen.getByTestId('pdf-zoom-level')).toHaveTextContent('132%');
        expect(readout).toHaveTextContent('Page 2 of 5');
      } finally {
        HTMLElement.prototype.animate = originalAnimate;
      }
    });

    it('absorbs decaying fling inertia after a zoomed wheel turn and lands backward wheel turns at the bottom', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const { store, documentId } = await setup();
        render(
          <Harness
            store={store}
            documentId={documentId}
            preferences={{ ...DEFAULT_READING_PREFERENCES, pageTransition: 'none' }}
          />,
        );
        await pageElement(0);
        const pane = await scroller();
        vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, PANE_PX, 600));
        const readout = screen.getByTestId('reader-footer-readout');
        fireEvent.click(readout);
        fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));

        // At bottom of overflowing Page 1 (800px tall in 600px viewport): trackpad fling
        // [30, 30, 25, 15, 5] commits to Page 2 and absorbs all remaining tail deltas.
        pane.scrollTop = 200;
        expect(fireEvent.wheel(pane, { deltaY: 30 })).toBe(false);
        vi.advanceTimersByTime(16);
        expect(fireEvent.wheel(pane, { deltaY: 30 })).toBe(false);
        expect(readout).toHaveTextContent('Page 2 of 5');
        expect(pane.scrollTop).toBe(0);

        for (const tail of [25, 15, 5]) {
          vi.advanceTimersByTime(16);
          expect(fireEvent.wheel(pane, { deltaY: tail })).toBe(false);
          expect(pane.scrollTop).toBe(0);
        }

        // After idle (> 90ms), a fresh downward wheel scrolls Page 2 natively.
        vi.advanceTimersByTime(110);
        expect(fireEvent.wheel(pane, { deltaY: 40 })).toBe(true);

        // Discrete pixel notch fling [120, 90, 60, 30] at bottom of Page 2 absorbs tail at scrollTop = 0.
        pane.scrollTop = 200;
        vi.advanceTimersByTime(300);
        expect(fireEvent.wheel(pane, { deltaY: 120 })).toBe(false);
        expect(readout).toHaveTextContent('Page 3 of 5');
        expect(pane.scrollTop).toBe(0);
        for (const tail of [90, 60, 30]) {
          vi.advanceTimersByTime(16);
          expect(fireEvent.wheel(pane, { deltaY: tail })).toBe(false);
          expect(pane.scrollTop).toBe(0);
        }

        // Scrolling UP past top of Page 3 via wheel lands at the bottom of Page 2 (800 - 600 = 200)
        // and absorbs the upward fling tail without scrolling up from the bottom.
        vi.advanceTimersByTime(110);
        expect(fireEvent.wheel(pane, { deltaY: -120 })).toBe(false);
        expect(readout).toHaveTextContent('Page 2 of 5');
        expect(pane.scrollTop).toBe(200);
        for (const tail of [-80, -40]) {
          vi.advanceTimersByTime(16);
          expect(fireEvent.wheel(pane, { deltaY: tail })).toBe(false);
          expect(pane.scrollTop).toBe(200);
        }

        // Non-wheel backward turns (blank left-margin click and toolbar Previous Page) still land at the top.
        fireEvent.pointerDown(pane, { button: 0, clientX: 20, clientY: 120 });
        fireEvent.click(pane, { button: 0, detail: 1, clientX: 20, clientY: 120 });
        expect(readout).toHaveTextContent('Page 1 of 5');
        expect(pane.scrollTop).toBe(0);

        // Toolbar Next -> Previous also lands at the top.
        fireEvent.click(screen.getByRole('button', { name: 'Next Page' }));
        expect(readout).toHaveTextContent('Page 2 of 5');
        fireEvent.click(screen.getByRole('button', { name: 'Previous Page' }));
        expect(readout).toHaveTextContent('Page 1 of 5');
        expect(pane.scrollTop).toBe(0);

        // Horizontal discrete tilt-wheel backward on a tall fit-width page lands at the top,
        // matching click, keyboard, and trackpad swipe semantics.
        fireEvent.click(screen.getByRole('button', { name: 'Next Page' }));
        expect(readout).toHaveTextContent('Page 2 of 5');
        expect(fireEvent.wheel(pane, { deltaX: -120, deltaY: 0 })).toBe(false);
        expect(readout).toHaveTextContent('Page 1 of 5');
        expect(pane.scrollTop).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('applies wheelSensitivity across PDF single and two-page modes while keeping continuous untouched (#111)', async () => {
      const { store, documentId } = await setup();
      function StorePrefsHarness() {
        const prefs = store((s) => s.readingPreferences);
        return (
          <Harness
            store={store}
            documentId={documentId}
            preferences={prefs}
            onPreferencesChange={(patch) => void store.getState().updateReadingPreferences(patch)}
          />
        );
      }

      render(<StorePrefsHarness />);
      await pageElement(0);
      const pane = await scroller();
      vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, PANE_PX, 600));
      const readout = screen.getByTestId('reader-footer-readout');
      fireEvent.click(readout);

      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        // Single page + Fit page: gentle [8, 8] = 16px does not turn at sensitivity 1, turns at 5.
        fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
        fireEvent.click(screen.getByRole('button', { name: 'Fit page' }));
        await act(async () => store.getState().updateReadingPreferences({ wheelSensitivity: 1 }));
        expect(fireEvent.wheel(pane, { deltaY: 8 })).toBe(false);
        vi.advanceTimersByTime(16);
        expect(fireEvent.wheel(pane, { deltaY: 8 })).toBe(false);
        vi.advanceTimersByTime(120);
        expect(readout).toHaveTextContent('Page 1 of 5');

        await act(async () => store.getState().updateReadingPreferences({ wheelSensitivity: 5 }));
        expect(fireEvent.wheel(pane, { deltaY: 8 })).toBe(false);
        vi.advanceTimersByTime(16);
        expect(fireEvent.wheel(pane, { deltaY: 8 })).toBe(false);
        expect(readout).toHaveTextContent('Page 2 of 5');
        vi.advanceTimersByTime(120);

        // Two-page + Fit page also scales in both directions.
        fireEvent.click(screen.getByRole('radio', { name: 'Two pages' }));
        expect(fireEvent.wheel(pane, { deltaY: 8 })).toBe(false);
        vi.advanceTimersByTime(16);
        expect(fireEvent.wheel(pane, { deltaY: 8 })).toBe(false);
        expect(readout).toHaveTextContent('Page 3 of 5');
        vi.advanceTimersByTime(120);
        expect(fireEvent.wheel(pane, { deltaY: -8 })).toBe(false);
        vi.advanceTimersByTime(16);
        expect(fireEvent.wheel(pane, { deltaY: -8 })).toBe(false);
        expect(readout).toHaveTextContent('Page 1 of 5');

        // Continuous mode still leaves wheel native even at sensitivity 5.
        fireEvent.click(screen.getByRole('radio', { name: 'Continuous scroll' }));
        expect(fireEvent.wheel(pane, { deltaY: 120 })).toBe(true);
        expect(readout).toHaveTextContent('Page 1 of 5');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('consecutive blank-area clicks and curl reversal (#107)', () => {
    it('turns on detail > 1 blank-area clicks across transitions without dropping or duplicating turns', async () => {
      const { store, documentId } = await setup();
      const view = render(
        <Harness
          store={store}
          documentId={documentId}
          preferences={{ ...DEFAULT_READING_PREFERENCES, pageTransition: 'fade' }}
        />,
      );
      await pageElement(0);
      const pane = await scroller();
      vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, PANE_PX, 600));
      const readout = screen.getByTestId('reader-footer-readout');
      fireEvent.click(readout);

      fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
      const clickAt = (x: number, detail: number) => {
        fireEvent.pointerDown(pane, { clientX: x, clientY: 300, button: 0, pointerId: 1 });
        fireEvent.click(pane, { clientX: x, clientY: 300, button: 0, detail });
      };

      // Consecutive double/triple clicks on right margin advance 1 page per click.
      clickAt(PANE_PX - 10, 1);
      clickAt(PANE_PX - 10, 2);
      clickAt(PANE_PX - 10, 3);
      expect(readout).toHaveTextContent('Page 4 of 5');

      // Reversing with detail: 2 on left margin steps back cleanly.
      clickAt(10, 1);
      clickAt(10, 2);
      expect(readout).toHaveTextContent('Page 2 of 5');

      // Two-page mode with rapid detail: 2 advances a spread.
      fireEvent.click(screen.getByRole('radio', { name: 'Two pages' }));
      clickAt(PANE_PX - 10, 2);
      expect(readout).toHaveTextContent('Page 3 of 5');

      // Dismissing an active selection consumes Click 1 and turns once on Click 2 (detail: 2).
      const page2 = await pageElement(2);
      const node = textNode(page2, 0);
      select([node, 0], [node, 5]);
      fireEvent.pointerDown(pane, { clientX: 10, clientY: 300, button: 0, pointerId: 1 });
      window.getSelection()?.removeAllRanges();
      act(() => void document.dispatchEvent(new Event('selectionchange')));
      fireEvent.click(pane, { clientX: 10, clientY: 300, button: 0, detail: 1 });
      expect(readout).toHaveTextContent('Page 3 of 5');
      clickAt(10, 2);
      expect(readout).toHaveTextContent('Page 1 of 5');

      view.unmount();
    });

    it('clears pendingCurlRef and turning on same-batch +1/-1 curl reversal and handles mid-curl reversals', async () => {
      const frames: FrameRequestCallback[] = [];
      let clock = 0;
      const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        frames.push(cb);
        return frames.length;
      });
      const cancelSpy = vi
        .spyOn(window, 'cancelAnimationFrame')
        .mockImplementation(() => undefined);
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => clock);

      try {
        const { store, documentId } = await setup();
        render(
          <Harness
            store={store}
            documentId={documentId}
            preferences={{ ...DEFAULT_READING_PREFERENCES, pageTransition: 'curl' }}
          />,
        );
        await pageElement(0);
        fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
        fireEvent.click(screen.getByRole('button', { name: 'Actual size' }));
        const pageInput = screen.getByLabelText('Page number');
        fireEvent.change(pageInput, { target: { value: '4' } });
        fireEvent.submit(pageInput.closest('form') as HTMLFormElement);
        await pageElement(3);

        const stage = screen.getByTestId('pdf-stage');
        const column = stage.parentElement as HTMLElement;
        expect(column.style.height).toBe('400px');

        const nextBtn = screen.getByRole('button', { name: 'Next Page' });
        const prevBtn = screen.getByRole('button', { name: 'Previous Page' });

        // Same-batch +1 then -1 leaves page unchanged at 4 and must NOT leave turning=true or start a curl.
        frames.length = 0;
        act(() => {
          nextBtn.click();
          prevBtn.click();
        });
        expect(pageInput).toHaveValue('4');
        expect(column.style.height).toBe('400px');
        expect(frames).toHaveLength(0);

        // Subsequent committed curl +1 -> +1/-1 mid-curl reversal recovers cleanly.
        fireEvent.click(nextBtn);
        expect(pageInput).toHaveValue('5');
        expect(column.style.height).toBe('800px');
        expect(frames.length).toBeGreaterThan(0);

        // Mid-curl reversal back to page 4 cancels first curl and curls back to page 4 cleanly.
        fireEvent.click(prevBtn);
        expect(pageInput).toHaveValue('4');
        clock = 500;
        act(() => {
          frames.at(-1)?.(clock);
        });
        expect(column.style.height).toBe('400px');
        expect(stage.querySelector<HTMLElement>('[data-stage-row="4"]')?.style.clipPath).toBe('');

        // Mid-curl jump to the current page via Go To cancels the active curl cleanly.
        fireEvent.click(nextBtn);
        expect(pageInput).toHaveValue('5');
        clock = 1000;
        act(() => {
          frames.at(-1)?.(clock);
        });
        fireEvent.click(prevBtn);
        expect(pageInput).toHaveValue('4');
        expect(column.style.height).toBe('800px');
        fireEvent.submit(pageInput.closest('form') as HTMLFormElement);
        expect(column.style.height).toBe('400px');
        expect(stage.querySelector<HTMLElement>('[data-stage-row="4"]')?.style.clipPath).toBe('');
      } finally {
        rafSpy.mockRestore();
        cancelSpy.mockRestore();
        nowSpy.mockRestore();
      }
    });

    it('preserves double-click word selection on highlights without opening the popover or turning', async () => {
      engineState.pageAnnotations.set(0, {
        links: [
          {
            id: 'link-0',
            rect: { x: 0.88, y: 0.2, width: 0.08, height: 0.04 },
            targetPageIndex: 2,
          },
        ],
        embeddedAnnotations: [],
        unsupportedSubtypes: [],
      });

      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      const page0 = await pageElement(0);
      const pane = await scroller();
      vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, PANE_PX, 600));

      const node = textNode(page0, 0);
      select([node, 0], [node, 10]);
      fireEvent.click(await screen.findByRole('button', { name: 'Yellow highlight' }));
      await waitFor(() => expect(store.getState().annotations).toHaveLength(1));

      fireEvent.click(screen.getByRole('radio', { name: 'Single page' }));
      const readout = screen.getByTestId('reader-footer-readout');
      fireEvent.click(readout);
      expect(readout).toHaveTextContent('Page 1 of 5');

      const singlePage0 = await pageElement(0);
      const mark = singlePage0.querySelector<HTMLElement>('[data-annotation-id]')!;
      // Double-click on the highlighted word (even inside the outer 12% margin zone) must NOT
      // open the edit popover or turn the page, and leaves the word selected.
      select([textNode(singlePage0, 0), 0], [textNode(singlePage0, 0), 5]);
      fireEvent.pointerDown(mark, { clientX: 40, clientY: 135, button: 0, pointerId: 1 });
      fireEvent.click(mark, { clientX: 40, clientY: 135, button: 0, detail: 2 });
      expect(screen.queryByTestId('selection-popover')).toBeNull();
      expect(window.getSelection()?.toString()).toBe('First');
      expect(readout).toHaveTextContent('Page 1 of 5');
      window.getSelection()?.removeAllRanges();
      act(() => void document.dispatchEvent(new Event('selectionchange')));

      // Double-clicking an internal link near the right edge navigates the link rather than turning via edge gesture.
      const link = await screen.findByTestId('pdf-internal-link');
      fireEvent.click(link, { detail: 2 });
      expect(readout).toHaveTextContent('Page 3 of 5');
    });
  });

  describe('hostile anchor recovery (T-38)', () => {
    it.each([
      { label: 'past pageCount', pageIndex: 99 },
      { label: 'negative pageIndex', pageIndex: -1 },
    ])('falls back safely to page 1 when lastCursorAnchor has $label', async ({ pageIndex }) => {
      const { store, documentId } = await setup();
      const hostileAnchor: PdfAnchor = {
        format: 'pdf',
        pageIndex,
        rects: [{ x: 0, y: 0.5, width: 0.5, height: 0.02 }],
      };
      store.setState((state) => ({
        documents: state.documents.map((doc) =>
          doc.id === documentId ? { ...doc, lastCursorAnchor: hostileAnchor } : doc,
        ),
      }));

      render(<Harness store={store} documentId={documentId} />);
      expect(await pageElement(0)).toBeInTheDocument();
      const readout = screen.getByTestId('reader-footer-readout');
      fireEvent.click(readout);
      expect(readout).toHaveTextContent('Page 1 of 5');
    });
  });

  describe('metadata title reporting (#129)', () => {
    it('reports a meaningful PDF metadata title and skips null', async () => {
      const onDocumentTitle = vi.fn();
      engineState.metadataTitle = 'Attention Is All You Need';
      const { store, documentId } = await setup();
      const sourceFileHash = store.getState().documents.find((d) => d.id === documentId)?.fileHash;
      render(<Harness store={store} documentId={documentId} onDocumentTitle={onDocumentTitle} />);
      expect(await pageElement(0)).toBeInTheDocument();
      await waitFor(() =>
        expect(onDocumentTitle).toHaveBeenCalledWith('Attention Is All You Need', sourceFileHash),
      );

      onDocumentTitle.mockClear();
      engineState.metadataTitle = null;
      const { store: s2, documentId: d2 } = await setup();
      render(<Harness store={s2} documentId={d2} onDocumentTitle={onDocumentTitle} />);
      expect(await pageElement(0)).toBeInTheDocument();
      expect(onDocumentTitle).not.toHaveBeenCalled();
    });
  });

  describe('selection locationLabel (#125)', () => {
    it('publishes outline chapter and printed page label for text selections and persists Roman numeral ranges', async () => {
      engineState.pageLabels = ['i', 'ii', '1', '2', '3'];
      engineState.outline = [
        { id: 'o-1', title: 'Preface', pageIndex: 0, children: [] },
        { id: 'o-2', title: 'Ch. 1', pageIndex: 2, children: [] },
      ];
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      const page0 = await pageElement(0);
      const page1 = await pageElement(1);
      await waitFor(() => {
        expect(screen.getByLabelText('Page number')).toHaveValue('i');
      });

      // Single-page selection uses outline chapter + printed page label.
      const node0 = textNode(page0, 0);
      select([node0, 0], [node0, 5]);
      expect(store.getState().selection?.locationLabel).toBe('Preface · p. i');

      // Cross-page Roman numeral range persists accurately.
      const node1 = textNode(page1, 0);
      select([node0, 0], [node1, 5]);
      expect(store.getState().selection?.locationLabel).toBe('Preface · pp. i–ii');
      await act(() => store.getState().excerptSelection());
      expect(store.getState().annotations[0]?.locationLabel).toBe('Preface · pp. i–ii');
    });

    it('disambiguates duplicate printed page labels with #n for single-page and cross-page excerpts', async () => {
      engineState.pageLabels = ['A', 'A', 'B', 'C', 'D'];
      engineState.outline = [];
      const { store, documentId } = await setup();
      render(<Harness store={store} documentId={documentId} />);
      const page0 = await pageElement(0);
      const page1 = await pageElement(1);
      await waitFor(() => {
        expect(screen.getByLabelText('Page number')).toHaveValue('A');
      });

      // Single-page excerpt on a duplicated printed label includes `#1`.
      const node0 = textNode(page0, 0);
      select([node0, 0], [node0, 5]);
      expect(store.getState().selection?.locationLabel).toBe('p. A (#1)');
      await act(() => store.getState().excerptSelection());
      expect(store.getState().annotations[0]?.locationLabel).toBe('p. A (#1)');

      // Cross-page excerpt from first A to second A stays a range (`pp. A (#1)–A (#2)`), never `p. A`.
      const node1 = textNode(page1, 0);
      select([node0, 0], [node1, 5]);
      const crossAnchor = store.getState().selection?.anchor as PdfAnchor;
      expect(crossAnchor.pageSpans).toHaveLength(2);
      expect(store.getState().selection?.locationLabel).toBe('pp. A (#1)–A (#2)');
      await act(() => store.getState().excerptSelection());
      expect(store.getState().annotations[1]?.locationLabel).toBe('pp. A (#1)–A (#2)');
    });

    it('preserves full page numbers in persisted labels, Inspector, and jump labels under a 170-char outline title', async () => {
      const longTitle = '汉'.repeat(170);
      engineState.pageLabels = ['i', 'ii', '1', '2', '3'];
      engineState.outline = [{ id: 'o-long', title: longTitle, pageIndex: 0, children: [] }];
      const { store, documentId } = await setup();
      const viewer = render(<Harness store={store} documentId={documentId} />);
      const page0 = await pageElement(0);
      const page1 = await pageElement(1);
      await waitFor(() => {
        expect(screen.getByLabelText('Page number')).toHaveValue('i');
      });

      // 1. Single-page text excerpt on printed page `i`.
      const node0 = textNode(page0, 0);
      select([node0, 0], [node0, 5]);
      await act(() => store.getState().excerptSelection());
      const singleAnn = store.getState().annotations[0]!;
      expect(Array.from(singleAnn.locationLabel ?? '').length).toBeLessThanOrEqual(160);
      expect(singleAnn.locationLabel?.endsWith('… · p. i')).toBe(true);

      // 2. Cross-page text excerpt across `i`–`ii`.
      const node1 = textNode(page1, 0);
      select([node0, 0], [node1, 5]);
      await act(() => store.getState().excerptSelection());
      const crossAnn = store.getState().annotations[1]!;
      expect(Array.from(crossAnn.locationLabel ?? '').length).toBeLessThanOrEqual(160);
      expect(crossAnn.locationLabel?.endsWith('… · pp. i–ii')).toBe(true);

      // 3. Area capture on printed page `i`.
      fireEvent.click(screen.getByRole('button', { name: 'Capture area' }));
      const surface = screen.getAllByTestId('pdf-capture-surface')[0] as HTMLElement;
      surface.getBoundingClientRect = () =>
        ({ left: 100, top: 200, width: 400, height: 600 }) as DOMRect;
      fireEvent.pointerDown(surface, { clientX: 140, clientY: 260, pointerId: 1 });
      fireEvent.pointerMove(surface, { clientX: 300, clientY: 500, pointerId: 1 });
      fireEvent.pointerUp(surface, { clientX: 300, clientY: 500, pointerId: 1 });
      await act(() => store.getState().excerptSelection());
      const captureAnn = store.getState().annotations[2]!;
      expect(Array.from(captureAnn.locationLabel ?? '').length).toBeLessThanOrEqual(160);
      expect(captureAnn.locationLabel?.endsWith('… · p. i')).toBe(true);
      viewer.unmount();

      // Verify CardNode, InspectorPane, and both jump buttons preserve the full page suffix.
      const prevGlobal = useStudySyncStore.getState();
      try {
        for (const [index, expectedSuffix] of [
          [0, '· p. i'],
          [1, '· pp. i–ii'],
          [2, '· p. i'],
        ] as const) {
          const node = store.getState().nodes[index]!;
          useStudySyncStore.setState({
            documents: store.getState().documents,
            annotations: store.getState().annotations,
            cards: store.getState().cards,
            nodes: store.getState().nodes,
            selectedNodeId: node.id,
          });
          const cardProps = {
            id: node.id,
            data: { cardId: node.cardId },
            selected: false,
          } as NodeProps<CardFlowNode>;
          const view = render(
            <ReactFlowProvider>
              <CardNode {...cardProps} />
              <InspectorPane open />
            </ReactFlowProvider>,
          );
          expect(screen.getByTestId('card-source-attribution').textContent).toContain(
            expectedSuffix,
          );
          expect(screen.getByTestId('inspector-excerpt-source').textContent).toContain(
            expectedSuffix,
          );
          const cardJump = screen.getByRole('button', { name: /^Jump to source of / });
          const inspectorJump = screen.getByRole('button', { name: /^Jump to this excerpt / });
          expect(cardJump.getAttribute('aria-label')).toContain(expectedSuffix);
          expect(inspectorJump.getAttribute('aria-label')).toContain(expectedSuffix);
          view.unmount();
        }
      } finally {
        useStudySyncStore.setState(prevGlobal, true);
      }
    });

    it('refreshes a pending PDF capture when delayed pageLabels arrive, preserving PNG/rect and ignoring cancelled captures (#125)', async () => {
      let releaseLabels!: () => void;
      const labelsGate = new Promise<void>((resolve) => {
        releaseLabels = resolve;
      });
      engineState.outline = [];
      engineState.pageLabels = ['i', 'ii', '1', '2', '3'];
      engineState.pageLabelsGate = () => labelsGate;

      const { backend, store, documentId } = await setup();
      const viewer = render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);

      // Complete an area capture on physical page 1 BEFORE printed page labels resolve.
      fireEvent.click(screen.getByRole('button', { name: 'Capture area' }));
      const surface = screen.getAllByTestId('pdf-capture-surface')[0] as HTMLElement;
      surface.getBoundingClientRect = () =>
        ({ left: 100, top: 200, width: 400, height: 600 }) as DOMRect;
      fireEvent.pointerDown(surface, { clientX: 140, clientY: 260, pointerId: 1 });
      fireEvent.pointerMove(surface, { clientX: 300, clientY: 500, pointerId: 1 });
      fireEvent.pointerUp(surface, { clientX: 300, clientY: 500, pointerId: 1 });

      const initialSelection = store.getState().selection;
      expect(initialSelection?.imagePng).toBe(PNG);
      expect(initialSelection?.locationLabel).toBe('p. 1');

      // Now printed page labels arrive (`['i', 'ii', '1', '2', '3']`): page input shows `i`
      // and the pending capture refreshes to `p. i` while keeping the exact PNG and anchor.
      await act(async () => {
        releaseLabels();
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(screen.getByLabelText('Page number')).toHaveValue('i');
      });
      await waitFor(() => {
        expect(store.getState().selection?.locationLabel).toBe('p. i');
      });
      expect(store.getState().selection?.imagePng).toBe(initialSelection?.imagePng);
      expect(store.getState().selection?.anchor).toEqual(initialSelection?.anchor);

      // Saving persists `p. i` in the backend and displays it in Inspector & CardNode.
      await act(() => store.getState().excerptSelection());
      const notebookId = store.getState().notebook!.id;
      const persistedGraph = await backend.loadNotebookGraph(notebookId);
      expect(persistedGraph.annotations[0]?.locationLabel).toBe('p. i');
      expect(persistedGraph.cards[0]?.title).toBe('Figure · p. i');
      viewer.unmount();

      const prevGlobal = useStudySyncStore.getState();
      try {
        const node = store.getState().nodes[0]!;
        useStudySyncStore.setState({
          documents: store.getState().documents,
          annotations: store.getState().annotations,
          cards: store.getState().cards,
          nodes: store.getState().nodes,
          selectedNodeId: node.id,
        });
        const cardProps = {
          id: node.id,
          data: { cardId: node.cardId },
          selected: false,
        } as NodeProps<CardFlowNode>;
        const ui = render(
          <ReactFlowProvider>
            <CardNode {...cardProps} />
            <InspectorPane open />
          </ReactFlowProvider>,
        );
        expect(screen.getByTestId('inspector-excerpt-source')).toHaveTextContent('book · p. i');
        expect(screen.getByTestId('card-source-attribution')).toHaveTextContent('book · p. i');
        ui.unmount();
      } finally {
        useStudySyncStore.setState(prevGlobal, true);
      }
    });

    it('does not resurrect a cancelled capture when delayed pageLabels arrive, and uses physical page numbers when a PDF has no printed labels (#125)', async () => {
      // 1. Cancelled capture must stay null when delayed labels arrive.
      {
        let releaseLabels!: () => void;
        const labelsGate = new Promise<void>((resolve) => {
          releaseLabels = resolve;
        });
        engineState.outline = [];
        engineState.pageLabels = ['i', 'ii', '1', '2', '3'];
        engineState.pageLabelsGate = () => labelsGate;

        const { store, documentId } = await setup();
        const viewer = render(<Harness store={store} documentId={documentId} />);
        await pageElement(0);

        fireEvent.click(screen.getByRole('button', { name: 'Capture area' }));
        const surface = screen.getAllByTestId('pdf-capture-surface')[0] as HTMLElement;
        surface.getBoundingClientRect = () =>
          ({ left: 100, top: 200, width: 400, height: 600 }) as DOMRect;
        fireEvent.pointerDown(surface, { clientX: 140, clientY: 260, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 300, clientY: 500, pointerId: 1 });
        fireEvent.pointerUp(surface, { clientX: 300, clientY: 500, pointerId: 1 });
        expect(store.getState().selection?.locationLabel).toBe('p. 1');

        // Cancel the capture before labels arrive.
        fireEvent.click(screen.getByRole('button', { name: 'Capture area' }));
        expect(store.getState().selection).toBeNull();

        await act(async () => {
          releaseLabels();
          await Promise.resolve();
        });
        await waitFor(() => {
          expect(screen.getByLabelText('Page number')).toHaveValue('i');
        });
        expect(store.getState().selection).toBeNull();
        viewer.unmount();
      }

      // 2. A PDF without printed page labels (`null`) keeps the physical page label `p. 1`.
      {
        let releaseLabels!: () => void;
        const labelsGate = new Promise<void>((resolve) => {
          releaseLabels = resolve;
        });
        engineState.outline = [];
        engineState.pageLabels = null;
        engineState.pageLabelsGate = () => labelsGate;

        const { backend, store, documentId } = await setup();
        const viewer = render(<Harness store={store} documentId={documentId} />);
        await pageElement(0);

        fireEvent.click(screen.getByRole('button', { name: 'Capture area' }));
        const surface = screen.getAllByTestId('pdf-capture-surface')[0] as HTMLElement;
        surface.getBoundingClientRect = () =>
          ({ left: 100, top: 200, width: 400, height: 600 }) as DOMRect;
        fireEvent.pointerDown(surface, { clientX: 140, clientY: 260, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 300, clientY: 500, pointerId: 1 });
        fireEvent.pointerUp(surface, { clientX: 300, clientY: 500, pointerId: 1 });

        await act(async () => {
          releaseLabels();
          await Promise.resolve();
        });
        await act(() => store.getState().excerptSelection());
        const persisted = await backend.loadNotebookGraph(store.getState().notebook!.id);
        expect(persisted.annotations[0]?.locationLabel).toBe('p. 1');
        expect(persisted.cards[0]?.title).toBe('Figure · p. 1');
        viewer.unmount();
      }
    });
  });

  describe('anchor drift protection and recovery (#181)', () => {
    it('suppresses mismatched highlights, captures, and bookmarks after a content-changing relink, guards jumps, and re-anchors on request', async () => {
      let pdfBytes = new Uint8Array([1, 2, 3]);
      const backend = createMemoryBackend({
        library: { '/books/paper.pdf': async () => pdfBytes },
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;
      const oldHash = store.getState().documents.find((d) => d.id === documentId)!.fileHash;

      // Seed an unchanged text highlight on page 0, a shifted text card excerpt on page 0,
      // an area capture on page 0, and a bookmark on page 0 (all stamped with oldHash).
      store.getState().setSelection({
        documentId,
        anchor: {
          format: 'pdf',
          pageIndex: 0,
          rects: [{ x: 0.1, y: 0.2, width: 0.5, height: 0.03 }],
        },
        text: 'First line of page 0',
        imagePng: null,
        locationLabel: 'p. 1',
        sourceFileHash: oldHash,
      });
      const unchangedAnn = (await store.getState().createAnnotationFromSelection())!;

      store.getState().setSelection({
        documentId,
        anchor: {
          format: 'pdf',
          pageIndex: 0,
          rects: [{ x: 0.1, y: 0.4, width: 0.6, height: 0.03 }],
        },
        text: 'Second line of page 0',
        imagePng: null,
        locationLabel: 'p. 1',
        sourceFileHash: oldHash,
      });
      await store.getState().excerptSelection();
      const shiftedAnn = store
        .getState()
        .annotations.find((a) => a.excerptText === 'Second line of page 0')!;
      const cardNodeId = store.getState().nodes[0]!.id;

      store.getState().setSelection({
        documentId,
        anchor: {
          format: 'pdf',
          pageIndex: 0,
          rects: [{ x: 0.2, y: 0.6, width: 0.3, height: 0.15 }],
        },
        text: null,
        imagePng: PNG,
        locationLabel: 'p. 1',
        sourceFileHash: oldHash,
      });
      const captureAnn = (await store.getState().createAnnotationFromSelection())!;

      await store.getState().addBookmark(
        documentId,
        {
          format: 'pdf',
          pageIndex: 0,
          rects: [{ x: 0, y: 0, width: 1, height: 0.001 }],
        },
        'Page 1',
      );

      // Update the PDF: line 1 on page 0 stays put, line 2 on page 0 changed, and the old
      // "Second line of page 0" text moved onto page 1.
      pdfBytes = new Uint8Array([9, 8, 7]);
      engineState.overrideRuns.set(0, [
        {
          text: 'First line of page 0',
          rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.03 },
          hasEOL: true,
        },
        {
          text: 'Totally rewritten paragraph',
          rect: { x: 0.1, y: 0.4, width: 0.6, height: 0.03 },
        },
      ]);
      engineState.overrideRuns.set(1, [
        {
          text: 'Second line of page 0',
          rect: { x: 0.1, y: 0.3, width: 0.6, height: 0.03 },
        },
      ]);

      const relinked = await act(() => store.getState().relinkDocument(documentId, true));
      expect(relinked?.contentChanged).toBe(true);

      const viewer = render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);

      // Wait for verification to settle: only the unchanged highlight is painted on page 0.
      await waitFor(() => {
        const report = store.getState().anchorVerificationByDocumentId[documentId];
        expect(report?.matchedAnnotationIds).toEqual([unchangedAnn.id]);
        expect(report?.mismatchedAnnotationIds).toEqual(
          expect.arrayContaining([shiftedAnn.id, captureAnn.id]),
        );
        expect(report?.mismatchedBookmarkIds).toHaveLength(1);
      });

      const page0 = await pageElement(0);
      expect(page0.querySelector(`[data-annotation-id="${unchangedAnn.id}"]`)).not.toBeNull();
      expect(page0.querySelector(`[data-annotation-id="${shiftedAnn.id}"]`)).toBeNull();
      expect(page0.querySelector(`[data-annotation-id="${captureAnn.id}"]`)).toBeNull();

      // Jumping from the shifted card shows the passage-changed notice instead of pulsing.
      act(() => store.getState().jumpToNode(cardNodeId));
      expect(await screen.findByTestId('passage-changed-notice')).toHaveTextContent(
        /This passage changed/i,
      );

      // Highlights & Notes counts 2 needing review and offers to re-anchor the moved text to page 2.
      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      fireEvent.click(screen.getByTestId('navigator-tab-notes'));
      expect(await screen.findByTestId('annotations-needs-review-count')).toHaveTextContent(
        '2 need review',
      );
      const reanchorBtn = await screen.findByTestId('annotation-reanchor-button');
      expect(reanchorBtn).toHaveTextContent(/Update highlight/);

      await act(async () => {
        fireEvent.click(reanchorBtn);
      });
      await waitFor(() => {
        const updated = store.getState().annotations.find((a) => a.id === shiftedAnn.id)!;
        expect(updated.anchor.format).toBe('pdf');
        if (updated.anchor.format === 'pdf') {
          expect(updated.anchor.pageIndex).toBe(1);
        }
        expect(updated.sourceFileHash).toBe(relinked!.document.fileHash);
      });
      viewer.unmount();
    });

    it('rejects PDF highlights whose painted rect only partially covers the excerpt and re-anchors with full-coverage rects', async () => {
      let pdfBytes = new Uint8Array([1, 2, 3]);
      const backend = createMemoryBackend({
        library: { '/books/rect-strict.pdf': async () => pdfBytes },
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;
      const oldHash = store.getState().documents[0]!.fileHash;

      // Full run on page 0 spans x = [0.10, 0.40] for 15 chars ("The quick brown", 0.02/char).
      // Truncated old rect spans x = [0.12, 0.36], covering only "he quick brow" (missing 'T' and 'n')
      // — within the old 0.015 padding margin, so only strict actual-rect extraction rejects it.
      const truncatedRect = { x: 0.12, y: 0.2, width: 0.24, height: 0.03 };
      store.getState().setSelection({
        documentId,
        anchor: { format: 'pdf', pageIndex: 0, rects: [truncatedRect] },
        text: 'The quick brown',
        imagePng: null,
        locationLabel: 'p. 1',
        sourceFileHash: oldHash,
      });
      const partialAnn = (await store.getState().createAnnotationFromSelection())!;

      pdfBytes = new Uint8Array([4, 5, 6]);
      engineState.overrideRuns.set(0, [
        {
          text: 'The quick brown',
          rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.03 },
        },
      ]);
      const relinked = await act(() => store.getState().relinkDocument(documentId, true));
      expect(relinked?.contentChanged).toBe(true);

      const viewer = render(<Harness store={store} documentId={documentId} />);
      const page0 = await pageElement(0);

      // Must NOT trust or paint the truncated rect covering only "he quick brow".
      await waitFor(() => {
        const report = store.getState().anchorVerificationByDocumentId[documentId];
        expect(report?.mismatchedAnnotationIds).toEqual([partialAnn.id]);
      });
      expect(page0.querySelector(`[data-annotation-id="${partialAnn.id}"]`)).toBeNull();

      // Re-anchor suggestion produces rects that cover the FULL "The quick brown" strictly.
      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      fireEvent.click(screen.getByTestId('navigator-tab-notes'));
      const reanchorBtn = await screen.findByTestId('annotation-reanchor-button');
      expect(reanchorBtn).toHaveTextContent(/Found at .*Update highlight/);
      await act(async () => {
        fireEvent.click(reanchorBtn);
      });
      await waitFor(() => {
        const updated = store.getState().annotations.find((a) => a.id === partialAnn.id)!;
        expect(updated.sourceFileHash).toBe(relinked!.document.fileHash);
        expect(updated.anchor.format).toBe('pdf');
        if (updated.anchor.format === 'pdf') {
          expect(updated.anchor.rects[0]!.x).toBeCloseTo(0.1, 3);
          expect(updated.anchor.rects[0]!.width).toBeCloseTo(0.3, 3);
        }
        expect(page0.querySelector(`[data-annotation-id="${partialAnn.id}"]`)).not.toBeNull();
      });
      viewer.unmount();
    });

    it('verifies unknown-provenance (pre-v21) PDF highlights strictly while keeping image captures and bookmarks in Needs review', async () => {
      const backend = createMemoryBackend({
        library: { '/books/legacy-pdf.pdf': new Uint8Array([7, 8, 9]) },
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;
      const notebookId = store.getState().notebook!.id;

      engineState.overrideRuns.set(0, [
        {
          text: 'The quick brown',
          rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.03 },
        },
      ]);

      store.setState({
        annotations: [
          {
            id: 'legacy-pdf-text',
            documentId,
            notebookId,
            anchor: {
              format: 'pdf',
              pageIndex: 0,
              rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.03 }],
            },
            excerptText: 'The quick brown',
            excerptImagePath: null,
            note: null,
            color: '#fde047',
            style: 'highlight',
            locationLabel: 'p. 1',
            sourceFileHash: null,
            createdAt: new Date().toISOString(),
          },
          {
            id: 'legacy-pdf-capture',
            documentId,
            notebookId,
            anchor: {
              format: 'pdf',
              pageIndex: 0,
              rects: [{ x: 0.2, y: 0.5, width: 0.3, height: 0.2 }],
            },
            excerptText: null,
            excerptImagePath: 'captures/legacy-pdf-capture.png',
            note: null,
            color: '#fde047',
            style: 'highlight',
            locationLabel: 'p. 1',
            sourceFileHash: null,
            createdAt: new Date().toISOString(),
          },
        ],
        bookmarks: [
          {
            id: 'legacy-pdf-bm',
            documentId,
            anchor: {
              format: 'pdf',
              pageIndex: 0,
              rects: [{ x: 0, y: 0, width: 1, height: 0.001 }],
            },
            label: 'Page 1',
            sourceFileHash: null,
            createdAt: new Date().toISOString(),
          },
        ],
      });

      const viewer = render(<Harness store={store} documentId={documentId} />);
      const page0 = await pageElement(0);
      await waitFor(() => {
        const report = store.getState().anchorVerificationByDocumentId[documentId];
        expect(report?.matchedAnnotationIds).toEqual(['legacy-pdf-text']);
        expect(report?.mismatchedAnnotationIds).toEqual(['legacy-pdf-capture']);
        expect(report?.mismatchedBookmarkIds).toEqual(['legacy-pdf-bm']);
      });
      expect(page0.querySelector('[data-annotation-id="legacy-pdf-text"]')).not.toBeNull();
      expect(page0.querySelector('[data-annotation-id="legacy-pdf-capture"]')).toBeNull();
      viewer.unmount();
    });

    it('keeps drifted PDF highlights in Needs review without painting or offering Update highlight when glyph measurement fails or is partial (#181)', async () => {
      for (const mode of ['whole-page-fallback', 'partial-missing-char-rects'] as const) {
        engineState.overridePageText = new Map();
        engineState.overrideRuns = new Map();

        let pdfBytes = new Uint8Array([1, 2, 3]);
        const backend = createMemoryBackend({
          library: { [`/books/${mode}.pdf`]: async () => pdfBytes },
        });
        const store = createStudySyncStore(backend);
        await store.getState().initialize();
        await store.getState().openDocument();
        const documentId = store.getState().activeDocumentId as string;
        const oldHash = store.getState().documents[0]!.fileHash;

        store.getState().setSelection({
          documentId,
          anchor: {
            format: 'pdf',
            pageIndex: 0,
            rects: [{ x: 0.38, y: 0.2, width: 0.12, height: 0.04 }],
          },
          text: 'iiii',
          imagePng: null,
          locationLabel: 'p. 1',
          sourceFileHash: oldHash,
        });
        const driftedAnn = (await store.getState().createAnnotationFromSelection())!;

        pdfBytes = new Uint8Array([4, 5, 6]);
        if (mode === 'whole-page-fallback') {
          for (let p = 0; p < 5; p += 1) {
            engineState.overridePageText.set(p, {
              pageIndex: p,
              hasGlyphGeometry: false,
              runs:
                p === 0
                  ? [{ text: 'WWiiii', rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.04 } }]
                  : [],
            });
          }
        } else {
          for (let p = 0; p < 5; p += 1) {
            engineState.overridePageText.set(p, {
              pageIndex: p,
              hasGlyphGeometry: true,
              runs:
                p === 0
                  ? [
                      {
                        text: 'WWiiii',
                        rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.04 },
                        charRects: [
                          { x: 0.1, y: 0.2, width: 0.14, height: 0.04 },
                          { x: 0.24, y: 0.2, width: 0.14, height: 0.04 },
                          null, // missing glyph rect
                          { x: 0.41, y: 0.2, width: 0.03, height: 0.04 },
                          { x: 0.44, y: 0.2, width: 0.03, height: 0.04 },
                          { x: 0.47, y: 0.2, width: 0.03, height: 0.04 },
                        ],
                      },
                    ]
                  : [],
            });
          }
        }

        const relinked = await act(() => store.getState().relinkDocument(documentId, true));
        expect(relinked?.contentChanged).toBe(true);

        const viewer = render(<Harness store={store} documentId={documentId} />);
        const page0 = await pageElement(0);

        await waitFor(() => {
          const report = store.getState().anchorVerificationByDocumentId[documentId];
          expect(report?.mismatchedAnnotationIds).toEqual([driftedAnn.id]);
        });
        // Old highlight must NOT paint on the page.
        expect(page0.querySelector(`[data-annotation-id="${driftedAnn.id}"]`)).toBeNull();

        // Sidebar shows Needs review and MUST NOT offer an Update highlight candidate.
        fireEvent.click(screen.getByTestId('sidebar-toggle'));
        fireEvent.click(screen.getByTestId('navigator-tab-notes'));
        expect(await screen.findByTestId('annotations-needs-review-count')).toHaveTextContent(
          '1 needs review',
        );
        // Allow async re-anchor search to settle, then verify no re-anchor button exists.
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(screen.queryByTestId('annotation-reanchor-button')).toBeNull();
        expect(page0.querySelector(`[data-annotation-id="${driftedAnn.id}"]`)).toBeNull();

        viewer.unmount();
      }
    });

    it('blocks sidebar annotation clicks while PDF verification is checking and routes by result once settled (#181)', async () => {
      let pdfBytes = new Uint8Array([1, 2, 3]);
      const backend = createMemoryBackend({
        library: { '/books/checking-click.pdf': async () => pdfBytes },
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;
      const oldHash = store.getState().documents[0]!.fileHash;

      // Two annotations on page 3 (far down the document): one stays matched, one drifts.
      store.getState().setSelection({
        documentId,
        anchor: {
          format: 'pdf',
          pageIndex: 3,
          rects: [{ x: 0.1, y: 0.2, width: 0.5, height: 0.03 }],
        },
        text: 'First line of page 3',
        imagePng: null,
        locationLabel: 'p. 4',
        sourceFileHash: oldHash,
      });
      const matchedAnn = (await store.getState().createAnnotationFromSelection())!;

      store.getState().setSelection({
        documentId,
        anchor: {
          format: 'pdf',
          pageIndex: 3,
          rects: [{ x: 0.1, y: 0.4, width: 0.6, height: 0.03 }],
        },
        text: 'Old shifted passage on page 3',
        imagePng: null,
        locationLabel: 'p. 4',
        sourceFileHash: oldHash,
      });
      const driftedAnn = (await store.getState().createAnnotationFromSelection())!;

      let releasePageText!: () => void;
      const gate = new Promise<void>((resolve) => {
        releasePageText = resolve;
      });
      engineState.pageTextGate = () => gate;
      pdfBytes = new Uint8Array([4, 5, 6]);
      await act(() => store.getState().relinkDocument(documentId, true));

      const viewer = render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);
      const scrollEl = await scroller();
      scrollEl.scrollTop = 0;

      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      fireEvent.click(screen.getByTestId('navigator-tab-notes'));
      const rows = await screen.findAllByTestId('annotation-item');
      const driftedRow = rows.find((el) =>
        el.textContent?.includes('Old shifted passage on page 3'),
      )!;
      const matchedRow = rows.find((el) => el.textContent?.includes('First line of page 3'))!;

      // While verification is still `checking`, clicking either sidebar annotation MUST NOT
      // scroll or show a passage-changed / missed-jump notice.
      fireEvent.click(within(driftedRow).getByRole('button', { name: /Old shifted passage/i }));
      fireEvent.click(within(matchedRow).getByRole('button', { name: /First line of page 3/i }));
      expect(scrollEl.scrollTop).toBe(0);
      expect(screen.queryByTestId('passage-changed-notice')).toBeNull();
      expect(screen.queryByTestId('missed-jump-notice')).toBeNull();

      // Settle verification: `driftedAnn` -> needs_review, `matchedAnn` -> matched.
      await act(async () => {
        releasePageText();
        await gate;
      });
      await waitFor(() => {
        const report = store.getState().anchorVerificationByDocumentId[documentId];
        expect(report?.matchedAnnotationIds).toEqual([matchedAnn.id]);
        expect(report?.mismatchedAnnotationIds).toEqual([driftedAnn.id]);
      });

      // Clicking the needs_review row now shows passage-changed-notice without scrolling.
      fireEvent.click(within(driftedRow).getByRole('button', { name: /Old shifted passage/i }));
      expect(await screen.findByTestId('passage-changed-notice')).toHaveTextContent(
        /This passage changed/i,
      );
      expect(scrollEl.scrollTop).toBe(0);

      // Clicking the matched row scrolls down to page 3 cleanly.
      fireEvent.click(within(matchedRow).getByRole('button', { name: /First line of page 3/i }));
      await waitFor(() => {
        expect(scrollEl.scrollTop).toBeGreaterThan(0);
      });
      viewer.unmount();
    });

    it('does not rescan the PDF or dismiss approximate re-anchor confirmation on unrelated edits, new highlights, or async pageLabels (#181)', async () => {
      let pdfBytes = new Uint8Array([1, 2, 3]);
      const backend = createMemoryBackend({
        library: { '/books/stable-confirm.pdf': async () => pdfBytes },
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;
      const oldHash = store.getState().documents[0]!.fileHash;

      store.getState().setSelection({
        documentId,
        anchor: {
          format: 'pdf',
          pageIndex: 0,
          rects: [{ x: 0.1, y: 0.2, width: 0.2, height: 0.03 }],
        },
        text: 'alpha',
        imagePng: null,
        locationLabel: 'p. 1',
        sourceFileHash: oldHash,
      });
      const driftedAnn = (await store.getState().createAnnotationFromSelection())!;

      // Delay pageLabels until after the user has opened the approximate confirmation box.
      let releaseLabels!: () => void;
      const labelsGate = new Promise<void>((resolve) => {
        releaseLabels = resolve;
      });
      engineState.pageLabels = ['i', 'ii', 'iii', 'iv', 'v'];
      engineState.pageLabelsGate = () => labelsGate;

      // Updated page 0 has case-changed "Alpha" -> approximate suggestion (exact: false).
      pdfBytes = new Uint8Array([4, 5, 6]);
      engineState.overrideRuns.set(0, [
        {
          text: 'Preface changed',
          rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.03 },
          hasEOL: true,
        },
        { text: 'Alpha', rect: { x: 0.1, y: 0.4, width: 0.2, height: 0.03 } },
      ]);
      const relinked = await act(() => store.getState().relinkDocument(documentId, true));
      const newHash = relinked!.document.fileHash;

      const viewer = render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);

      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      fireEvent.click(screen.getByTestId('navigator-tab-notes'));
      const reviewBtn = await screen.findByTestId('annotation-reanchor-review-button');
      fireEvent.click(reviewBtn);
      expect(await screen.findByTestId('annotation-reanchor-confirm')).toBeInTheDocument();

      const callsAfterSettle = engineState.pageTextCalls;

      // 1. Edit note and color of the drifted annotation.
      await act(async () => {
        await store
          .getState()
          .updateAnnotation(driftedAnn.id, { note: 'Keep confirm open', color: '#93c5fd' });
      });
      // 2. Create a new highlight on the current file hash.
      await act(async () => {
        store.getState().setSelection({
          documentId,
          anchor: {
            format: 'pdf',
            pageIndex: 0,
            rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.03 }],
          },
          text: 'Preface changed',
          imagePng: null,
          locationLabel: 'p. 1',
          sourceFileHash: newHash,
        });
        await store.getState().createAnnotationFromSelection();
      });
      // 3. Resolve async pageLabels while confirmation is open.
      await act(async () => {
        releaseLabels();
        await labelsGate;
      });

      // Confirmation box MUST stay mounted and reflect the resolved label, with zero PDF rescan!
      await waitFor(() => {
        expect(screen.getByTestId('annotation-reanchor-confirm')).toHaveTextContent(
          'Text changed at Part One · p. i',
        );
      });
      expect(engineState.pageTextCalls).toBe(callsAfterSettle);
      viewer.unmount();
    });

    it('clears stale deleted IDs from anchorVerificationByDocumentId when the last Needs review annotation and bookmark are deleted (#181)', async () => {
      let pdfBytes = new Uint8Array([1, 2, 3]);
      const backend = createMemoryBackend({
        library: { '/books/clear-last-review.pdf': async () => pdfBytes },
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;
      const oldHash = store.getState().documents[0]!.fileHash;

      store.getState().setSelection({
        documentId,
        anchor: {
          format: 'pdf',
          pageIndex: 0,
          rects: [{ x: 0.1, y: 0.2, width: 0.4, height: 0.03 }],
        },
        text: 'Old drifted quote',
        imagePng: null,
        locationLabel: 'p. 1',
        sourceFileHash: oldHash,
      });
      const driftedAnn = (await store.getState().createAnnotationFromSelection())!;
      const driftedBm = (await store
        .getState()
        .addBookmark(
          documentId,
          { format: 'pdf', pageIndex: 0, rects: [{ x: 0, y: 0, width: 1, height: 0.001 }] },
          'Page 1',
          oldHash,
        ))!;

      pdfBytes = new Uint8Array([4, 5, 6]);
      await act(() => store.getState().relinkDocument(documentId, true));

      const viewer = render(<Harness store={store} documentId={documentId} />);
      await pageElement(0);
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
      viewer.unmount();
    });
  });

  it('scans PDF search pages with getPageSearchText and only measures matching pages with getPageText', async () => {
    engineState.useFastSearchText = true;
    const { store, documentId } = await setup();
    const viewer = render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);

    engineState.pageTextCalls = 0;
    engineState.pageSearchTextCalls = 0;

    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    const searchInput = await screen.findByTestId('search-input');
    fireEvent.change(searchInput, { target: { value: '汉字' } });

    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'));
    expect(engineState.pageSearchTextCalls).toBe(5);
    expect(engineState.pageTextCalls).toBe(1);
    viewer.unmount();
  });

  it('turns spreads on PDF Find in two-page mode with and without cover page alone (#220)', async () => {
    const { store, documentId } = await setup();
    const viewer = render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);

    // Switch to Two pages + Fit page (spreads: [0, 1], [2, 3], [4]).
    fireEvent.click(screen.getByTestId('pdf-mode-two-page'));
    fireEvent.click(screen.getByRole('button', { name: 'Fit page' }));
    const pageInput = screen.getByLabelText('Page number') as HTMLInputElement;
    expect(pageInput).toHaveValue('1');

    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    const searchInput = await screen.findByTestId('search-input');

    // A match already visible on page 2 of spread [0, 1] does not trigger an unnecessary jump.
    fireEvent.change(searchInput, { target: { value: 'First line of page 1' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'));
    expect(pageInput).toHaveValue('1');
    expect(screen.queryByTestId('reader-back-chip')).toBeNull();
    expect(
      document.querySelector(`[data-page-index="1"] [data-annotation-id="${SEARCH_HIGHLIGHT_ID}"]`),
    ).not.toBeNull();

    // Searching for a match on page 5 turns to spread [4], highlights it, and offers one Back chip.
    fireEvent.change(searchInput, { target: { value: 'Fox' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'));
    await waitFor(() => expect(pageInput).toHaveValue('5'));
    expect(
      document.querySelector(`[data-page-index="4"] [data-annotation-id="${SEARCH_HIGHLIGHT_ID}"]`),
    ).not.toBeNull();
    expect(screen.getByTestId('reader-back-chip')).toHaveTextContent('Back to page 1');
    fireEvent.click(screen.getByTestId('reader-back-chip'));
    expect(pageInput).toHaveValue('1');

    // Stepping across spreads via Enter / Cmd+G / Shift+Cmd+G / Search Results works in two-page mode.
    fireEvent.change(searchInput, { target: { value: 'First line of page' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 5'));
    expect(pageInput).toHaveValue('1');

    // Match 2 is on page 2 (same spread [0, 1]), Match 3 is on page 3 (spread [2, 3]).
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('2 of 5'));
    fireEvent.keyDown(window, { key: 'g', metaKey: true });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('3 of 5'));
    await waitFor(() => expect(pageInput).toHaveValue('3'));
    expect(screen.getByTestId('reader-back-chip')).toHaveTextContent('Back to page 1');

    // Shift+Cmd+G steps back to page 2 on spread [0, 1].
    fireEvent.keyDown(window, { key: 'g', metaKey: true, shiftKey: true });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('2 of 5'));
    await waitFor(() => expect(pageInput).toHaveValue('2'));

    // Clicking the 5th item in Search Results jumps to spread [4] (page 5).
    fireEvent.click(screen.getByRole('button', { name: 'Show search results' }));
    const resultItems = screen.getAllByTestId('search-result-item');
    fireEvent.click(resultItems[4] as HTMLElement);
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('5 of 5'));
    await waitFor(() => expect(pageInput).toHaveValue('5'));

    // Cover page alone ON (spreads: [0], [1, 2], [3, 4]) + zoomed Fit width:
    // From page 1 alone, a match on page 2 is now on a different spread and must turn to it.
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    fireEvent.click(screen.getByRole('button', { name: 'Return to previous location' }));
    expect(pageInput).toHaveValue('1');
    fireEvent.click(screen.getByRole('button', { name: 'Fit width' }));
    fireEvent.click(screen.getByTestId('pdf-cover-page-alone'));
    expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-cover-page-alone', 'true');

    fireEvent.change(searchInput, { target: { value: 'First line of page 1' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'));
    await waitFor(() => expect(pageInput).toHaveValue('2'));
    expect(
      document.querySelector(`[data-page-index="1"] [data-annotation-id="${SEARCH_HIGHLIGHT_ID}"]`),
    ).not.toBeNull();

    viewer.unmount();
  });

  it('uses rotated coordinates for Find, highlight jumps, and MindMap jumps at 180°, 90°, and 270° (#226)', async () => {
    engineState.overrideRuns.set(0, [
      {
        text: 'Canonical top-left target',
        rect: { x: 0.1, y: 0.08, width: 0.2, height: 0.03 },
        hasEOL: true,
      },
      {
        text: 'Canonical top-right target',
        rect: { x: 0.75, y: 0.1, width: 0.15, height: 0.03 },
        hasEOL: true,
      },
      {
        text: 'Canonical bottom target',
        rect: { x: 0.1, y: 0.85, width: 0.3, height: 0.03 },
      },
    ]);

    const { store, documentId } = await setup();
    // Create two excerpts (which are both highlights in the sidebar and MindMap cards)
    // using canonical 0° coordinates.
    await act(async () => {
      store.getState().setSelection({
        documentId,
        anchor: {
          format: 'pdf',
          pageIndex: 0,
          rects: [{ x: 0.1, y: 0.08, width: 0.2, height: 0.03 }],
        },
        text: 'Canonical top-left target',
        imagePng: null,
      });
      await store.getState().excerptSelection();
      store.getState().setSelection({
        documentId,
        anchor: {
          format: 'pdf',
          pageIndex: 0,
          rects: [{ x: 0.75, y: 0.1, width: 0.15, height: 0.03 }],
        },
        text: 'Canonical top-right target',
        imagePng: null,
      });
      await store.getState().excerptSelection();
    });

    const [topLeftNode, topRightNode] = store.getState().nodes;
    const viewer = render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    const pane = await scroller();

    // Switch to Single page and zoom in to 200% so the page overflows both vertically and horizontally.
    fireEvent.click(screen.getByTestId('pdf-mode-single'));
    fireEvent.click(screen.getByRole('button', { name: 'Actual size' }));
    for (let i = 0; i < 4; i += 1) {
      fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    }
    expect(screen.getByTestId('pdf-zoom-level')).toHaveTextContent('200%');

    // ---- 180° rotation: page is 1224 x 1600 (612x800 * 2) ----
    fireEvent.click(screen.getByTestId('pdf-rotate-button'));
    fireEvent.click(screen.getByTestId('pdf-rotate-button'));
    expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-rotation', '180');
    pane.scrollTop = 0;
    pane.scrollLeft = 0;

    // 180° Find: canonical top-left (y=0.08..0.11, x=0.10..0.30) sits at rotated y'=0.89..0.92, x'=0.70..0.90.
    // Must scroll down and right from (0, 0) instead of treating y=0.08 as already visible.
    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    const searchInput = await screen.findByTestId('search-input');
    fireEvent.change(searchInput, { target: { value: 'Canonical top-left target' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'));
    const expected180Top = 0.89 * (800 * 2) - VIEWPORT_PX / 3;
    expect(pane.scrollTop).toBeCloseTo(expected180Top, 0);
    expect(pane.scrollLeft).toBeGreaterThan(0);

    // 180° Find: canonical bottom (y=0.85..0.88, x=0.10..0.40) sits at rotated y'=0.12..0.15, x'=0.60..0.90.
    // When already scrolled to the rotated top-right where it is visible, Find must skip scrolling.
    pane.scrollTop = 0;
    pane.scrollLeft = 600;
    fireEvent.change(searchInput, { target: { value: 'Canonical bottom target' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'));
    expect(pane.scrollTop).toBe(0);
    expect(pane.scrollLeft).toBe(600);

    // 180° findSearchStart: from halfway down the rotated page (fraction 0.5), searching "target"
    // must pick Match 1 (rotated y'=0.89 >= 0.5), not Match 3 (canonical y=0.85, rotated y'=0.12 < 0.5).
    await scrollTo(0.5 * (800 * 2));
    fireEvent.change(searchInput, { target: { value: 'target' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 3'));
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));

    // 180° Highlights & Notes sidebar jump: clicking the top-left highlight scrolls to rotated bottom (y'=0.89).
    pane.scrollTop = 0;
    pane.scrollLeft = 0;
    fireEvent.keyDown(window, { key: '4', code: 'Digit4', altKey: true, metaKey: true });
    const sidebarItems = await screen.findAllByTestId('annotation-jump-button');
    fireEvent.click(sidebarItems[0] as HTMLElement);
    expect(pane.scrollTop).toBeCloseTo(expected180Top, 0);
    expect(pane.scrollLeft).toBeGreaterThan(0);

    // 180° MindMap Jump to source: jumps to rotated bottom (y'=0.89) and aligns horizontally.
    pane.scrollTop = 0;
    pane.scrollLeft = 0;
    act(() => store.getState().jumpToNode(topLeftNode!.id));
    await waitFor(() => expect(pane.scrollTop).toBeCloseTo(expected180Top, 0));
    expect(pane.scrollLeft).toBeGreaterThan(0);

    // ---- 90° rotation: page is 1600 x 1224 (800x612 * 2) ----
    // Rotate 180 -> 270 -> 0 -> 90.
    fireEvent.click(screen.getByTestId('pdf-rotate-button'));
    fireEvent.click(screen.getByTestId('pdf-rotate-button'));
    fireEvent.click(screen.getByTestId('pdf-rotate-button'));
    expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-rotation', '90');

    // Canonical top-right (x=0.75..0.90, y=0.10..0.13) at 90° sits at rotated x'=0.87..0.90, y'=0.75..0.90.
    const expected90Top = 0.75 * (612 * 2) - VIEWPORT_PX / 3;
    pane.scrollTop = 0;
    pane.scrollLeft = 0;
    fireEvent.change(searchInput, { target: { value: 'Canonical top-right target' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'));
    expect(pane.scrollTop).toBeCloseTo(expected90Top, 0);
    expect(pane.scrollLeft).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));

    // 90° sidebar highlight jump & MindMap jump to top-right highlight.
    pane.scrollTop = 0;
    pane.scrollLeft = 0;
    fireEvent.click(screen.getAllByTestId('annotation-jump-button')[1] as HTMLElement);
    expect(pane.scrollTop).toBeCloseTo(expected90Top, 0);
    expect(pane.scrollLeft).toBeGreaterThan(0);

    pane.scrollTop = 0;
    pane.scrollLeft = 0;
    act(() => store.getState().jumpToNode(topRightNode!.id));
    await waitFor(() => expect(pane.scrollTop).toBeCloseTo(expected90Top, 0));
    expect(pane.scrollLeft).toBeGreaterThan(0);

    // ---- 270° rotation: page is 1600 x 1224 (800x612 * 2) ----
    fireEvent.click(screen.getByTestId('pdf-rotate-button'));
    fireEvent.click(screen.getByTestId('pdf-rotate-button'));
    expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-rotation', '270');

    // Canonical top-left (x=0.10..0.30, y=0.08..0.11) at 270° sits at rotated x'=0.08..0.11, y'=0.70..0.90.
    const expected270Top = 0.7 * (612 * 2) - VIEWPORT_PX / 3;
    pane.scrollTop = 0;
    pane.scrollLeft = 0;
    fireEvent.change(searchInput, { target: { value: 'Canonical top-left target' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'));
    expect(pane.scrollTop).toBeCloseTo(expected270Top, 0);

    pane.scrollTop = 0;
    act(() => store.getState().jumpToNode(topLeftNode!.id));
    await waitFor(() => expect(pane.scrollTop).toBeCloseTo(expected270Top, 0));

    viewer.unmount();
  });

  it('applies vertical and horizontal jumps after a taller destination spread commits (#220, #226)', async () => {
    // Pages 1-2 form a short spread (440x220 each); page 3 is a tall spread (850x1100).
    engineState.overridePageSizes.set(0, { width: 440, height: 220 });
    engineState.overridePageSizes.set(1, { width: 440, height: 220 });
    engineState.overridePageSizes.set(2, { width: 850, height: 1100 });
    engineState.overrideRuns.set(2, [
      {
        text: 'Tall spread top target',
        rect: { x: 0.08, y: 0.05, width: 0.25, height: 0.03 },
      },
    ]);

    const { store, documentId } = await setup();
    await act(async () => {
      store.getState().setSelection({
        documentId,
        anchor: {
          format: 'pdf',
          pageIndex: 2,
          rects: [{ x: 0.08, y: 0.05, width: 0.25, height: 0.03 }],
        },
        text: 'Tall spread top target',
        imagePng: null,
      });
      await store.getState().excerptSelection();
    });
    const tallNodeId = store.getState().nodes[0]?.id as string;

    const viewer = render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    const pane = await scroller();
    const contentEl = pane.firstElementChild as HTMLElement;

    // Simulate real browser clamping of scrollTop/scrollLeft against the currently committed
    // content box size (which still belongs to the outgoing spread until React commits).
    let clampedTop = 0;
    let clampedLeft = 0;
    Object.defineProperty(pane, 'scrollTop', {
      configurable: true,
      get: () => clampedTop,
      set: (value: number) => {
        const height = parseFloat(contentEl.style.height) || 0;
        const maxTop = Math.max(0, height - pane.clientHeight);
        clampedTop = Math.min(Math.max(0, value), maxTop);
      },
    });
    Object.defineProperty(pane, 'scrollLeft', {
      configurable: true,
      get: () => clampedLeft,
      set: (value: number) => {
        const widthPx = contentEl.style.width.endsWith('px')
          ? parseFloat(contentEl.style.width)
          : pane.clientWidth;
        const maxLeft = Math.max(0, widthPx - pane.clientWidth);
        clampedLeft = Math.min(Math.max(0, value), maxLeft);
      },
    });

    // Two pages at Actual size, rotated 180°: outgoing spread is 892x220 (maxScrollTop=0),
    // incoming spread (page 3) is 850x1100 (maxScrollTop=500 with VIEWPORT_PX=600).
    fireEvent.click(screen.getByTestId('pdf-mode-two-page'));
    fireEvent.click(screen.getByRole('button', { name: 'Actual size' }));
    fireEvent.click(screen.getByTestId('pdf-rotate-button'));
    fireEvent.click(screen.getByTestId('pdf-rotate-button'));
    expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-rotation', '180');
    const pageInput = screen.getByLabelText('Page number') as HTMLInputElement;
    expect(pageInput).toHaveValue('1');
    expect(pane.scrollTop).toBe(0);

    // 1. First Find from short spread -> tall spread must apply both vertical and horizontal scroll
    // after page 3 commits (not remain clamped at 0 against the outgoing 220px spread).
    // At 180°, y=0.05..0.08 maps to y'=0.92..0.95 (top=1012), clamped to maxScrollTop=500.
    // x=0.08..0.33 maps to x'=0.67..0.92 on an 850px page, panning horizontally right.
    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    const searchInput = await screen.findByTestId('search-input');
    fireEvent.change(searchInput, { target: { value: 'Tall spread top target' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'));
    await waitFor(() => expect(pageInput).toHaveValue('3'));
    expect(pane.scrollTop).toBeCloseTo(1100 - VIEWPORT_PX, 0);
    expect(pane.scrollLeft).toBeGreaterThan(0);

    // 2. Sidebar highlight jump from short spread -> tall spread shares the same post-commit path.
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    fireEvent.click(screen.getByTestId('reader-back-chip'));
    await waitFor(() => expect(pageInput).toHaveValue('1'));
    expect(pane.scrollTop).toBe(0);

    fireEvent.keyDown(window, { key: '4', code: 'Digit4', altKey: true, metaKey: true });
    const sidebarJump = await screen.findByTestId('annotation-jump-button');
    fireEvent.click(sidebarJump);
    await waitFor(() => expect(pageInput).toHaveValue('3'));
    expect(pane.scrollTop).toBeCloseTo(1100 - VIEWPORT_PX, 0);
    expect(pane.scrollLeft).toBeGreaterThan(0);

    // 3. MindMap Jump to source from short spread -> tall spread also lands at the post-commit offsets.
    fireEvent.click(screen.getByRole('button', { name: 'Return to previous location' }));
    await waitFor(() => expect(pageInput).toHaveValue('1'));
    expect(pane.scrollTop).toBe(0);

    act(() => store.getState().jumpToNode(tallNodeId));
    await waitFor(() => expect(pageInput).toHaveValue('3'));
    expect(pane.scrollTop).toBeCloseTo(1100 - VIEWPORT_PX, 0);
    expect(pane.scrollLeft).toBeGreaterThan(0);

    viewer.unmount();
  });

  it('restores both vertical and horizontal reading position on Back for same-page and cross-spread jumps (#226)', async () => {
    engineState.overrideRuns.set(0, [
      {
        text: 'Same page top-left match',
        rect: { x: 0.1, y: 0.08, width: 0.2, height: 0.03 },
      },
    ]);
    engineState.overrideRuns.set(2, [
      {
        text: 'Cross spread match alpha',
        rect: { x: 0.1, y: 0.08, width: 0.2, height: 0.03 },
      },
    ]);
    engineState.overrideRuns.set(4, [
      {
        text: 'Cross spread match beta',
        rect: { x: 0.1, y: 0.08, width: 0.2, height: 0.03 },
      },
    ]);

    const { store, documentId } = await setup();
    const viewer = render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    const pane = await scroller();
    const pageInput = screen.getByLabelText('Page number') as HTMLInputElement;

    // Single page, 180°, 300% zoom: pan to (scrollLeft=42, scrollTop=60).
    fireEvent.click(screen.getByTestId('pdf-mode-single'));
    fireEvent.click(screen.getByRole('button', { name: 'Actual size' }));
    for (let i = 0; i < 8; i += 1) {
      fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    }
    expect(screen.getByTestId('pdf-zoom-level')).toHaveTextContent('300%');
    fireEvent.click(screen.getByTestId('pdf-rotate-button'));
    fireEvent.click(screen.getByTestId('pdf-rotate-button'));
    expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-rotation', '180');

    pane.scrollLeft = 42;
    await scrollTo(60);

    // Same-page Find pans right and down; Back restores both (42, 60) and Forward returns.
    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    const searchInput = await screen.findByTestId('search-input');
    fireEvent.change(searchInput, { target: { value: 'Same page top-left match' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'));
    expect(pane.scrollTop).toBeGreaterThan(1000);
    expect(pane.scrollLeft).toBeGreaterThan(500);
    const jumpedTop = pane.scrollTop;
    const jumpedLeft = pane.scrollLeft;

    fireEvent.click(screen.getByTestId('reader-back-chip'));
    expect(pane.scrollTop).toBeCloseTo(60, 0);
    expect(pane.scrollLeft).toBeCloseTo(42, 0);

    fireEvent.click(screen.getByRole('button', { name: 'Go forward' }));
    expect(pane.scrollTop).toBeCloseTo(jumpedTop, 0);
    expect(pane.scrollLeft).toBeCloseTo(jumpedLeft, 0);

    // Cross-spread search in Two pages mode with multiple matches:
    // keeps one history entry per search and restores both axes on Back.
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    fireEvent.click(screen.getByRole('button', { name: 'Return to previous location' }));
    fireEvent.click(screen.getByTestId('pdf-mode-two-page'));
    expect(pageInput).toHaveValue('1');
    pane.scrollLeft = 42;
    await scrollTo(60);

    fireEvent.change(searchInput, { target: { value: 'Cross spread match' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 2'));
    await waitFor(() => expect(pageInput).toHaveValue('3'));
    expect(screen.getByTestId('reader-back-chip')).toHaveTextContent('Back to page 1');

    // Step to the second match on spread [4]; Back still returns straight to page 1 at (42, 60).
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('2 of 2'));
    await waitFor(() => expect(pageInput).toHaveValue('5'));
    expect(screen.getByTestId('reader-back-chip')).toHaveTextContent('Back to page 1');

    fireEvent.click(screen.getByTestId('reader-back-chip'));
    await waitFor(() => expect(pageInput).toHaveValue('1'));
    expect(pane.scrollTop).toBeCloseTo(60, 0);
    expect(pane.scrollLeft).toBeCloseTo(42, 0);

    viewer.unmount();
  });

  it('defers horizontal alignment in Continuous mode until an unmounted wide page mounts (#226)', async () => {
    engineState.pageCount = 9;
    for (let i = 0; i < 8; i += 1) {
      engineState.overridePageSizes.set(i, { width: 440, height: 220 });
    }
    engineState.overridePageSizes.set(8, { width: 1650, height: 1100 });
    engineState.overrideRuns.set(8, [
      {
        // Canonical x=30/1650, y=(1100-800)/1100 -> at 180° sits near the far right edge.
        text: 'Wide continuous target',
        rect: { x: 30 / 1650, y: 300 / 1100, width: 160 / 1650, height: 20 / 1100 },
      },
    ]);

    const { store, documentId } = await setup();
    const viewer = render(<Harness store={store} documentId={documentId} />);
    await pageElement(0);
    const pane = await scroller();
    const contentEl = pane.firstElementChild as HTMLElement;

    // Simulate real browser clamping of scrollLeft against the currently committed column width.
    let clampedLeft = 0;
    Object.defineProperty(pane, 'scrollLeft', {
      configurable: true,
      get: () => clampedLeft,
      set: (value: number) => {
        const widthPx = contentEl.style.width.endsWith('px')
          ? parseFloat(contentEl.style.width)
          : pane.clientWidth;
        const maxLeft = Math.max(0, widthPx - pane.clientWidth);
        clampedLeft = Math.min(Math.max(0, value), maxLeft);
      },
    });

    // Continuous mode at Actual size and 180°: pages 1-8 are 440px wide, so column width is 100%
    // and page 9 (1650px wide) is outside the initial virtualized window.
    fireEvent.click(screen.getByRole('button', { name: 'Actual size' }));
    fireEvent.click(screen.getByTestId('pdf-rotate-button'));
    fireEvent.click(screen.getByTestId('pdf-rotate-button'));
    expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-display-mode', 'continuous');
    expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-rotation', '180');
    expect(document.querySelector('[data-continuous-row="8"]')).toBeNull();
    expect(contentEl.style.width).toBe('100%');

    // First Find must jump vertically to page 9 AND apply scrollLeft once row 8 mounts and widens the column.
    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    const searchInput = await screen.findByTestId('search-input');
    fireEvent.change(searchInput, { target: { value: 'Wide continuous target' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'));
    await waitFor(() => expect(document.querySelector('[data-continuous-row="8"]')).not.toBeNull());
    expect(screen.getByLabelText('Page number')).toHaveValue('9');
    expect(pane.scrollTop).toBeGreaterThan(8 * (220 + GAP_PX));
    expect(pane.scrollLeft).toBeGreaterThan(500);

    viewer.unmount();
  });

  it('places embedded annotation triggers above .textLayer and renders StrikeOut as a centered strikethrough (#228)', async () => {
    engineState.pageAnnotations.set(0, {
      links: [],
      embeddedAnnotations: [
        {
          id: 'embed-highlight',
          subtype: 'Highlight',
          rects: [{ x: 0.15, y: 0.2, width: 0.4, height: 0.03 }],
          contents: 'Embedded highlight review note',
          author: 'Reviewer',
          color: 'rgba(255, 217, 51, 0.38)',
        },
        {
          id: 'embed-text',
          subtype: 'Text',
          rects: [{ x: 0.72, y: 0.35, width: 0.04, height: 0.04 }],
          contents: 'Sticky note comment',
          author: 'Editor',
          color: '#fde047',
        },
        {
          id: 'embed-strikeout',
          subtype: 'StrikeOut',
          rects: [{ x: 0.15, y: 0.45, width: 0.35, height: 0.03 }],
          contents: 'Remove this sentence',
          author: 'Copyeditor',
          color: '#e11d48',
        },
      ],
      unsupportedSubtypes: [],
    });

    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    const page0 = await pageElement(0);
    const textLayer = within(page0).getByTestId('pdf-text-layer');

    const triggers = await within(page0).findAllByTestId('pdf-embedded-annotation-trigger');
    expect(triggers).toHaveLength(3);

    // Every trigger is rendered AFTER .textLayer in DOM order and elevated with z-10.
    for (const trigger of triggers) {
      expect(
        Boolean(textLayer.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING),
      ).toBe(true);
      expect(trigger.className).toContain('z-10');
    }

    // Visual overlays stay pointer-events-none and visually transparent so pdf.js's
    // canvas rendering is the single visual renderer with no double fills or extra lines (#250).
    const visuals = within(page0).getAllByTestId('pdf-embedded-annotation');
    for (const visual of visuals) {
      expect(visual.className).toContain('pointer-events-none');
      expect(visual.className).not.toContain('mix-blend-multiply');
      expect(visual.className).not.toContain('border-b-2');
      expect(visual.style.backgroundColor).toBe('');
    }
    expect(within(page0).queryByTestId('pdf-embedded-strikeout-line')).toBeNull();

    // Hovering the Highlight trigger reveals author and comment text.
    const highlightTrigger = triggers.find(
      (el) => el.getAttribute('data-annotation-subtype') === 'Highlight',
    )!;
    expect(highlightTrigger).toHaveAttribute('title', 'Reviewer: Embedded highlight review note');
    fireEvent.mouseEnter(highlightTrigger);
    const popover = await screen.findByTestId('pdf-embedded-annotation-popover');
    expect(popover).toHaveAttribute('data-pinned', 'false');
    expect(within(popover).getByTestId('pdf-embedded-annotation-author')).toHaveTextContent(
      'Reviewer',
    );
    expect(
      within(popover).getByTestId('pdf-embedded-annotation-popover-contents'),
    ).toHaveTextContent('Embedded highlight review note');

    // Clicking the Text sticky-note trigger pins the popover; Escape dismisses it.
    const textTrigger = triggers.find(
      (el) => el.getAttribute('data-annotation-subtype') === 'Text',
    )!;
    fireEvent.click(textTrigger);
    const pinnedPopover = await screen.findByTestId('pdf-embedded-annotation-popover');
    expect(pinnedPopover).toHaveAttribute('data-pinned', 'true');
    expect(within(pinnedPopover).getByTestId('pdf-embedded-annotation-author')).toHaveTextContent(
      'Editor',
    );
    expect(
      within(pinnedPopover).getByTestId('pdf-embedded-annotation-popover-contents'),
    ).toHaveTextContent('Sticky note comment');
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('pdf-embedded-annotation-popover')).toBeNull());

    // Selecting text underneath the embedded highlight still works cleanly.
    const node = textNode(page0, 0);
    select([node, 0], [node, 10]);
    expect(await screen.findByRole('button', { name: 'Yellow highlight' })).toBeInTheDocument();

    // Rotating 90° still leaves pdf.js canvas as the single renderer (no extra StrikeOut DOM line).
    fireEvent.click(screen.getByTestId('pdf-rotate-button'));
    expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-rotation', '90');
    expect(within(page0).queryByTestId('pdf-embedded-strikeout-line')).toBeNull();
  });

  it('announces image-only PDFs with a Capture Area action and reports no searchable text in Find (#216)', async () => {
    engineState.pageCount = 3;
    engineState.useFastSearchText = true;
    for (let index = 0; index < 3; index += 1) {
      engineState.overrideRuns.set(index, []);
    }

    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await waitFor(() =>
      expect(
        document.querySelector('[data-page-index="0"] [data-testid="pdf-text-layer"]'),
      ).not.toBeNull(),
    );

    // One-time notice is announced via role="status" and offers Capture Area.
    const notice = await screen.findByTestId('pdf-no-text-notice');
    expect(notice).toHaveAttribute('data-tone', 'warning');
    expect(within(notice).getByRole('status')).toHaveTextContent(
      /This PDF has no selectable text\. It may be scanned\. Use Capture Area/,
    );

    // Find in an image-only PDF reports no searchable text instead of "No matches".
    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    const searchInput = await screen.findByTestId('search-input');
    fireEvent.change(searchInput, { target: { value: 'quick' } });
    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent(
        'No searchable text in this PDF',
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Show search results' }));
    expect(await screen.findByTestId('search-results-no-text')).toHaveTextContent(
      /No searchable text in this PDF.*Capture Area/,
    );

    // Clicking the notice's Capture Area button enters capture mode and dismisses the notice.
    fireEvent.click(within(notice).getByRole('button', { name: 'Capture Area' }));
    await waitFor(() => expect(screen.queryByTestId('pdf-no-text-notice')).toBeNull());
    expect(await screen.findAllByTestId('pdf-capture-surface')).not.toHaveLength(0);
  });

  it('skips the no-text notice on mixed PDFs and mentions pages without text in Find (#216)', async () => {
    engineState.pageCount = 4;
    engineState.useFastSearchText = true;
    // Pages 0 and 2 are image-only; pages 1 and 3 contain text.
    engineState.overrideRuns.set(0, []);
    engineState.overrideRuns.set(1, [
      {
        text: 'Chapter One has searchable words',
        rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.03 },
      },
    ]);
    engineState.overrideRuns.set(2, []);
    engineState.overrideRuns.set(3, [
      { text: 'Appendix notes on page four', rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.03 } },
    ]);

    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    await pageElement(1);

    // Give the sample probe a chance to settle; page 1 has text so no scanned-PDF notice appears.
    await waitFor(() => expect(engineState.pageSearchTextCalls).toBeGreaterThanOrEqual(0));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId('pdf-no-text-notice')).toBeNull();

    // Searching for a missing term mentions the 2 pages without text.
    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    const searchInput = await screen.findByTestId('search-input');
    fireEvent.change(searchInput, { target: { value: 'missing-word' } });
    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent(
        'No matches · 2 pages have no text',
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Show search results' }));
    expect(await screen.findByTestId('search-results-partial-no-text')).toHaveTextContent(
      /2 pages have no text/,
    );

    // Searching for an existing term still finds it AND mentions the 2 unsearchable pages.
    fireEvent.change(searchInput, { target: { value: 'searchable' } });
    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent(
        '1 of 1 · 2 pages have no text',
      ),
    );
    expect(screen.getByTestId('search-results-partial-no-text')).toHaveTextContent(
      '2 pages have no text and could not be searched.',
    );
  });

  it('merges overlapping Highlight and StrikeOut triggers, respects intrinsic /Rotate, and manages popover focus and lifecycle (#228)', async () => {
    const sharedRect = { x: 0.15, y: 0.25, width: 0.4, height: 0.03 };
    engineState.pageAnnotations.set(0, {
      pageRotate: 90,
      links: [
        {
          id: 'link-0',
          rect: { x: 0.15, y: 0.65, width: 0.2, height: 0.04 },
          targetPageIndex: 2,
        },
      ],
      embeddedAnnotations: [
        {
          id: 'overlap-hl',
          subtype: 'Highlight',
          rects: [sharedRect],
          contents: 'Overlapping highlight note',
          author: 'Reviewer',
          color: 'rgba(255, 217, 51, 0.38)',
        },
        {
          id: 'overlap-so',
          subtype: 'StrikeOut',
          rects: [sharedRect],
          contents: 'Overlapping strikeout note',
          author: 'Copyeditor',
          color: '#e11d48',
        },
        {
          id: 'separate-text',
          subtype: 'Text',
          rects: [{ x: 0.72, y: 0.45, width: 0.05, height: 0.04 }],
          contents: 'Separate sticky note',
          author: 'Editor',
          color: '#fde047',
        },
      ],
      unsupportedSubtypes: [],
    });

    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    const page0 = await pageElement(0);

    // Overlapping Highlight + StrikeOut merge into one trigger while the separate Text note stays its own trigger.
    const triggers = await within(page0).findAllByTestId('pdf-embedded-annotation-trigger');
    expect(triggers).toHaveLength(2);
    expect(within(page0).queryByTestId('pdf-embedded-strikeout-line')).toBeNull();
    const mergedTrigger = triggers[0]!;
    const secondTrigger = triggers[1]!;
    expect(mergedTrigger).toHaveAttribute('data-embedded-annotation-count', '2');

    // Opening the merged trigger lists BOTH annotations with their subtype, author, and body.
    mergedTrigger.focus();
    fireEvent.click(mergedTrigger);
    const popover = await screen.findByTestId('pdf-embedded-annotation-popover');
    const items = within(popover).getAllByTestId('pdf-embedded-annotation-item');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveAttribute('data-annotation-subtype', 'Highlight');
    expect(items[0]).toHaveTextContent(/Reviewer.*Overlapping highlight note/);
    expect(items[1]).toHaveAttribute('data-annotation-subtype', 'StrikeOut');
    expect(items[1]).toHaveTextContent(/Copyeditor.*Overlapping strikeout note/);

    // Pressing Escape restores keyboard focus to the original trigger (not the scroll container).
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(popover).getByRole('button', { name: 'Close embedded notes' }),
      ),
    );
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('pdf-embedded-annotation-popover')).toBeNull());
    expect(document.activeElement).toBe(mergedTrigger);

    // Clicking outside preserves focus on the clicked outside target.
    fireEvent.click(secondTrigger);
    await screen.findByTestId('pdf-embedded-annotation-popover');
    const searchInput = screen.getByTestId('search-input');
    fireEvent.pointerDown(searchInput);
    searchInput.focus();
    await waitFor(() => expect(screen.queryByTestId('pdf-embedded-annotation-popover')).toBeNull());
    expect(document.activeElement).toBe(searchInput);

    // Rotating via keyboard shortcut Cmd+R while pinned closes the stale popover.
    fireEvent.click(mergedTrigger);
    await screen.findByTestId('pdf-embedded-annotation-popover');
    fireEvent.keyDown(window, { key: 'r', code: 'KeyR', metaKey: true });
    await waitFor(() =>
      expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-rotation', '90'),
    );
    expect(screen.queryByTestId('pdf-embedded-annotation-popover')).toBeNull();

    // Resizing the window while a popover is pinned closes it immediately so it never anchors at stale coordinates.
    const triggersAfterRotate = await within(page0).findAllByTestId(
      'pdf-embedded-annotation-trigger',
    );
    fireEvent.click(triggersAfterRotate[0]!);
    await screen.findByTestId('pdf-embedded-annotation-popover');
    fireEvent(window, new Event('resize'));
    await waitFor(() => expect(screen.queryByTestId('pdf-embedded-annotation-popover')).toBeNull());
  });

  it('qualifies the no-text notice when only leading pages were checked and upgrades or clears after full inspection (#216)', async () => {
    // Part A: 6-page all-empty PDF starts with partial wording, upgrades to full wording after Find checks all 6 pages.
    engineState.pageCount = 6;
    engineState.useFastSearchText = true;
    for (let index = 0; index < 6; index += 1) {
      engineState.overrideRuns.set(index, []);
    }

    const first = await setup();
    const view1 = render(<Harness store={first.store} documentId={first.documentId} />);
    const notice1 = await screen.findByTestId('pdf-no-text-notice');
    expect(within(notice1).getByRole('status')).toHaveTextContent(
      /The checked pages have no selectable text\. This PDF may be scanned\. Use Capture Area/,
    );
    expect(notice1.querySelector('[data-no-text-scope="partial"]')).not.toBeNull();

    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    fireEvent.change(await screen.findByTestId('search-input'), { target: { value: 'hello' } });
    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent(
        'No searchable text in this PDF',
      ),
    );
    await waitFor(() =>
      expect(
        screen.getByTestId('pdf-no-text-notice').querySelector('[data-no-text-scope="all"]'),
      ).not.toBeNull(),
    );
    expect(within(screen.getByTestId('pdf-no-text-notice')).getByRole('status')).toHaveTextContent(
      /This PDF has no selectable text\. It may be scanned\. Use Capture Area/,
    );
    view1.unmount();

    // Part B: 6-page PDF where pages 1-5 are empty and page 6 has text starts partial, then clears on Find.
    engineState.overrideRuns.set(5, [
      {
        text: 'Real prose begins on page six',
        rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.03 },
      },
    ]);
    const second = await setup();
    const view2 = render(<Harness store={second.store} documentId={second.documentId} />);
    const notice2 = await screen.findByTestId('pdf-no-text-notice');
    expect(notice2.querySelector('[data-no-text-scope="partial"]')).not.toBeNull();

    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    const searchInput2 = await screen.findByTestId('search-input');
    fireEvent.change(searchInput2, { target: { value: 'prose' } });
    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent(
        '1 of 1 · 5 pages have no text',
      ),
    );
    expect(screen.queryByTestId('pdf-no-text-notice')).toBeNull();

    fireEvent.change(searchInput2, { target: { value: 'nonexistent' } });
    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent(
        'No matches · 5 pages have no text',
      ),
    );
    view2.unmount();

    // Part C: Failed page probe stays unknown, so a 3-page PDF with 1 unreadable page stays partial.
    engineState.pageCount = 3;
    engineState.overrideRuns.clear();
    engineState.overrideRuns.set(0, []);
    engineState.overrideRuns.set(1, []);
    engineState.overrideRuns.set(2, []);
    engineState.failingSearchPages.add(1);
    const third = await setup();
    const view3 = render(<Harness store={third.store} documentId={third.documentId} />);
    const notice3 = await screen.findByTestId('pdf-no-text-notice');
    expect(notice3.querySelector('[data-no-text-scope="partial"]')).not.toBeNull();
    view3.unmount();
  });

  it('routes unplaceable embedded annotations on a full-page-link PDF to an off-page dock without covering links (#228)', async () => {
    engineState.pageAnnotations.set(0, {
      links: [
        {
          id: 'full-page-link',
          rect: { x: 0, y: 0, width: 1, height: 1 },
          targetPageIndex: 1,
        },
        {
          id: 'small-nested-link',
          rect: { x: 0.25, y: 0.25, width: 0.12, height: 0.04 },
          targetPageIndex: 2,
        },
      ],
      embeddedAnnotations: [
        {
          id: 'docked-hl',
          subtype: 'Highlight',
          rects: [{ x: 0.25, y: 0.25, width: 0.12, height: 0.04 }],
          author: 'Reviewer',
          contents: 'Comment on fully linked page',
          color: '#fde047',
        },
      ],
      unsupportedSubtypes: [],
    });

    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    const page0 = await pageElement(0);

    const dock = await screen.findByTestId('pdf-embedded-annotation-dock');
    expect(dock.className).toContain('max-h-24');
    expect(dock.className).toContain('overflow-y-auto');
    const dockTrigger = within(dock).getByTestId('pdf-embedded-annotation-trigger');
    expect(dockTrigger).toHaveAttribute('data-trigger-placement', 'dock');
    // Zero in-page trigger buttons render over the page's full-page and small nested links.
    expect(within(page0).queryByTestId('pdf-embedded-annotation-trigger')).toBeNull();

    fireEvent.click(dockTrigger);
    const popover = await screen.findByTestId('pdf-embedded-annotation-popover');
    expect(within(popover).getByTestId('pdf-embedded-annotation-author')).toHaveTextContent(
      'Reviewer',
    );
    expect(
      within(popover).getByTestId('pdf-embedded-annotation-popover-contents'),
    ).toHaveTextContent('Comment on fully linked page');
  });

  it('asks for a password in-tab, retries on wrong password, opens on the right one, and asks again when reopened (#201)', async () => {
    engineState.requiredPassword = 'course-password';
    engineState.metadataTitle = 'Protected Course Reader';
    const onDocumentTitle = vi.fn();
    const onCloseTab = vi.fn();

    const { backend, store, documentId } = await setup();
    const firstRender = render(
      <Harness
        store={store}
        documentId={documentId}
        onDocumentTitle={onDocumentTitle}
        onCloseTab={onCloseTab}
      />,
    );

    const prompt = await screen.findByTestId('pdf-password-prompt');
    expect(prompt).toHaveTextContent('book is protected');
    expect(prompt).toHaveTextContent('Enter its password to open it.');
    expect(screen.getByTestId('reader-toolbar-title')).toHaveTextContent('book');
    const input = screen.getByTestId('pdf-password-input') as HTMLInputElement;
    const submit = screen.getByTestId('pdf-password-submit') as HTMLButtonElement;
    expect(submit).toBeDisabled();
    expect(screen.getByTestId('pdf-password-close-tab')).toBeInTheDocument();

    // Show/hide toggle switches input visibility without losing the typed password.
    fireEvent.change(input, { target: { value: 'wrong-pass' } });
    expect(submit).not.toBeDisabled();
    const toggle = screen.getByRole('button', { name: 'Show password' });
    expect(input.type).toBe('password');
    fireEvent.click(toggle);
    expect(input.type).toBe('text');
    fireEvent.click(screen.getByRole('button', { name: 'Hide password' }));
    expect(input.type).toBe('password');

    // Wrong password keeps the form open and reports the mistake.
    fireEvent.click(submit);
    const errorAlert = await screen.findByTestId('pdf-password-error');
    expect(errorAlert).toHaveTextContent('Incorrect password. Try again.');
    expect(screen.queryByTestId('pdf-viewer')).toBeNull();
    expect(input).toHaveAttribute('aria-invalid', 'true');

    // Correct password unlocks the document and reports its metadata title.
    fireEvent.change(input, { target: { value: 'course-password' } });
    fireEvent.click(submit);
    await screen.findByTestId('pdf-viewer');
    expect(screen.queryByTestId('pdf-password-prompt')).toBeNull();
    await waitFor(() =>
      expect(onDocumentTitle).toHaveBeenCalledWith('Protected Course Reader', expect.any(String)),
    );

    // Password is never persisted to backend state or browser storage.
    const [session, documents] = await Promise.all([
      backend.getWorkspaceSession(),
      backend.listDocuments(),
    ]);
    expect(JSON.stringify({ session, documents })).not.toContain('course-password');
    firstRender.unmount();

    // Restoring / reopening in a fresh store asks for the password again.
    const restoredStore = await reopen(backend);
    render(
      <Harness
        store={restoredStore}
        documentId={restoredStore.getState().activeDocumentId as string}
        onCloseTab={onCloseTab}
      />,
    );
    expect(await screen.findByTestId('pdf-password-prompt')).toBeInTheDocument();
  });

  it('closes cleanly and aborts the in-flight PDF open when Close tab is clicked on the password prompt (#201)', async () => {
    engineState.requiredPassword = 'course-password';
    const onCloseTab = vi.fn();

    const { store, documentId } = await setup();
    const view = render(<Harness store={store} documentId={documentId} onCloseTab={onCloseTab} />);

    await screen.findByTestId('pdf-password-prompt');
    fireEvent.click(screen.getByTestId('pdf-password-close-tab'));
    expect(onCloseTab).toHaveBeenCalledTimes(1);

    view.unmount();
    expect(engineState.abortedOpens).toBe(1);
  });

  it('explains invalid PDF and unknown open errors in plain words with Close tab and Relink file where applicable (#201)', async () => {
    const invalidErr = new Error('Invalid PDF structure.');
    invalidErr.name = 'InvalidPDFException';
    engineState.openError = invalidErr;
    const onCloseTab = vi.fn();
    const onRelinkFile = vi.fn();

    const first = await setup();
    const view1 = render(
      <Harness
        store={first.store}
        documentId={first.documentId}
        onCloseTab={onCloseTab}
        onRelinkFile={onRelinkFile}
      />,
    );

    const errorView = await screen.findByTestId('pdf-open-error');
    expect(errorView).toHaveTextContent('Could not open book');
    expect(errorView).toHaveTextContent(
      'This file isn’t a readable PDF. It may be damaged or incomplete.',
    );
    const details = screen.getByTestId('pdf-error-details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details).toHaveTextContent('Invalid PDF structure.');

    fireEvent.click(screen.getByTestId('pdf-error-relink-button'));
    expect(onRelinkFile).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('pdf-error-close-tab'));
    expect(onCloseTab).toHaveBeenCalledTimes(1);
    view1.unmount();

    // Non-file error hides Relink file… while still offering Close tab and secondary technical details.
    engineState.openError = new Error('Worker crashed');
    const second = await setup();
    const view2 = render(
      <Harness
        store={second.store}
        documentId={second.documentId}
        onCloseTab={onCloseTab}
        onRelinkFile={onRelinkFile}
      />,
    );
    const unknownView = await screen.findByTestId('pdf-open-error');
    expect(unknownView).toHaveTextContent('SynapseRead couldn’t open this PDF.');
    expect(screen.queryByTestId('pdf-error-relink-button')).toBeNull();
    expect(screen.getByTestId('pdf-error-close-tab')).toBeInTheDocument();
    expect(screen.getByTestId('pdf-error-details')).toHaveTextContent('Worker crashed');
    view2.unmount();
  });

  it('shows interactive triggers for commented Square, Ink, and Squiggly annotations with no unsupported notice (#250)', async () => {
    engineState.pageAnnotations.set(0, {
      links: [],
      externalLinks: [],
      embeddedAnnotations: [
        {
          id: 'sq-1',
          subtype: 'Square',
          rects: [{ x: 0.1, y: 0.2, width: 0.4, height: 0.1 }],
          contents: 'Rewrite this paragraph before submission',
          author: 'Supervisor',
          color: '#2563eb',
        },
        {
          id: 'ink-1',
          subtype: 'Ink',
          rects: [{ x: 0.1, y: 0.4, width: 0.3, height: 0.08 }],
          contents: 'Check diagram arrow',
          author: 'Reviewer',
          color: '#dc2626',
        },
        {
          id: 'sqg-1',
          subtype: 'Squiggly',
          rects: [{ x: 0.1, y: 0.6, width: 0.35, height: 0.03 }],
          contents: 'Awkward phrasing',
          author: 'Copyeditor',
          color: '#16a34a',
        },
      ],
      unsupportedSubtypes: [],
    });

    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    const page0 = await pageElement(0);

    expect(screen.queryByTestId('pdf-unsupported-annotations-notice')).toBeNull();
    const triggers = await within(page0).findAllByTestId('pdf-embedded-annotation-trigger');
    expect(triggers).toHaveLength(3);

    const squareTrigger = triggers.find(
      (el) => el.getAttribute('data-annotation-subtype') === 'Square',
    )!;
    fireEvent.click(squareTrigger);
    const popover = await screen.findByTestId('pdf-embedded-annotation-popover');
    expect(within(popover).getByTestId('pdf-embedded-annotation-author')).toHaveTextContent(
      'Supervisor',
    );
    expect(
      within(popover).getByTestId('pdf-embedded-annotation-popover-contents'),
    ).toHaveTextContent('Rewrite this paragraph before submission');

    // Text underneath the Square stays selectable.
    const node = textNode(page0, 0);
    select([node, 0], [node, 10]);
    expect(await screen.findByRole('button', { name: 'Yellow highlight' })).toBeInTheDocument();
  });

  it('shows the external link card with Copy Link when clicking a PDF URI link (#236)', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    engineState.pageAnnotations.set(0, {
      links: [],
      externalLinks: [
        {
          id: 'ext-1',
          rect: { x: 0.15, y: 0.3, width: 0.3, height: 0.04 },
          url: 'https://example.org/paper',
          title: 'Cited dataset',
        },
      ],
      embeddedAnnotations: [],
      unsupportedSubtypes: [],
    });

    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);
    const page0 = await pageElement(0);

    const extLink = await within(page0).findByTestId('pdf-external-link');
    expect(extLink.className).toContain('cursor-pointer');
    expect(extLink).toHaveAttribute('aria-label', 'Cited dataset (https://example.org/paper)');

    fireEvent.click(extLink);
    const card = await screen.findByTestId('external-link-card');
    expect(within(card).getByTestId('external-link-url')).toHaveTextContent(
      'https://example.org/paper',
    );

    const copyBtn = within(card).getByTestId('external-link-copy');
    fireEvent.click(copyBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('https://example.org/paper'));
    await waitFor(() => expect(copyBtn).toHaveTextContent('Copied'));

    fireEvent.keyDown(copyBtn, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('external-link-card')).toBeNull());
    expect(document.activeElement).toBe(extLink);
  });

  it('extends a PDF Continuous selection across unmounted pages via Shift-click (#238)', async () => {
    engineState.pageCount = 8;
    engineState.useFastSearchText = true;
    const { store, documentId } = await setup();
    render(<Harness store={store} documentId={documentId} />);

    // Page 0 is mounted at the top in Continuous mode.
    const page0 = await pageElement(0);
    const page0Text = textNode(page0, 0);

    const origCaretPosition = (
      document as Document & {
        caretPositionFromPoint?: (
          x: number,
          y: number,
        ) => { offsetNode: Node; offset: number } | null;
      }
    ).caretPositionFromPoint;
    let mockCaret: { offsetNode: Node; offset: number } | null = {
      offsetNode: page0Text,
      offset: 0,
    };
    Object.defineProperty(document, 'caretPositionFromPoint', {
      configurable: true,
      value: () => mockCaret,
    });

    try {
      // 1. Plain click at the start of page 0.
      fireEvent.mouseDown(page0Text.parentElement!, { button: 0, clientX: 80, clientY: 100 });
      fireEvent.mouseUp(page0Text.parentElement!, { button: 0, clientX: 80, clientY: 100 });

      // 2. Scroll to page 6 so page 0..4 unmount (OVERSCAN_PAGES = 1).
      const scrollerEl = screen.getByTestId('pdf-scroll');
      scrollerEl.scrollTop = (PAGE_PX + GAP_PX) * 6;
      act(() => void scrollerEl.dispatchEvent(new Event('scroll')));

      const page6 = await pageElement(6);
      await waitFor(() => expect(document.querySelector('[data-page-index="0"]')).toBeNull());

      // 3. Shift-click at the end of line 1 on page 6.
      const page6Text = textNode(page6, 0);
      mockCaret = {
        offsetNode: page6Text,
        offset: page6Text.data.length,
      };
      fireEvent.mouseDown(page6Text.parentElement!, {
        button: 0,
        shiftKey: true,
        clientX: 200,
        clientY: 120,
      });
      fireEvent.mouseUp(page6Text.parentElement!, {
        button: 0,
        shiftKey: true,
        clientX: 200,
        clientY: 120,
      });

      await waitFor(() => expect(store.getState().selection).not.toBeNull());
      const sel = store.getState().selection!;
      const anchor = sel.anchor as PdfAnchor;
      expect(anchor.pageIndex).toBe(0);
      expect(anchor.pageSpans?.map((span) => span.pageIndex)).toEqual([0, 1, 2, 3, 4, 5, 6]);
      expect(sel.text).toContain('First line of page 0');
      expect(sel.text).toContain('First line of page 3');
      expect(sel.text).toContain('First line of page 6');

      // Popover opens and saving a highlight persists all 7 pageSpans.
      const highlightBtn = await screen.findByRole('button', { name: 'Yellow highlight' });
      fireEvent.click(highlightBtn);
      await waitFor(() => expect(store.getState().annotations).toHaveLength(1));
      const savedAnchor = store.getState().annotations[0]?.anchor as PdfAnchor;
      expect(savedAnchor.pageSpans?.map((span) => span.pageIndex)).toEqual([0, 1, 2, 3, 4, 5, 6]);

      // 4. Bare Shift-click without a recorded anchor selects nothing.
      fireEvent.mouseDown(page6Text.parentElement!, {
        button: 0,
        shiftKey: true,
        clientX: 200,
        clientY: 120,
      });
      fireEvent.mouseUp(page6Text.parentElement!, {
        button: 0,
        shiftKey: true,
        clientX: 200,
        clientY: 120,
      });
      expect(store.getState().selection).toBeNull();
    } finally {
      Object.defineProperty(document, 'caretPositionFromPoint', {
        configurable: true,
        value: origCaretPosition,
      });
    }
  });
});
