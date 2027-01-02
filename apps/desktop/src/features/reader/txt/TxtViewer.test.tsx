import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useMemo } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SEARCH_HIGHLIGHT_ID } from '@/features/reader/DocumentSearch';
import { readMarkupDefaults } from '@/features/reader/markup/markupDefaults';
import { PAGE_TURN_ANIMATION_ID } from '@/features/reader/paging/pageTurn';
import { PULSE_MS } from '@/features/reader/pulse';
import { createMemoryBackend, type MemoryFile } from '@/lib/backend/memoryBackend';
import type { StudyBackend } from '@/lib/backend/types';
import {
  createStudySyncStore,
  selectBookmarks,
  selectDocumentAnnotations,
  selectHighlights,
} from '@/stores/useStudySyncStore';
import { documentFixture } from '@/test/fixtures';
import type { TxtAnchor } from '@/types/domain';

import { ROW_ESTIMATE_PX, TxtViewer } from './TxtViewer';

// Matching the estimate keeps offsets exact for rows that have not been measured.
const ROW_PX = ROW_ESTIMATE_PX;
const VIEWPORT_PX = 400;
// In jsdom without Range.getClientRects, computeScrollPageStep uses fallbackOverlap = 48 for H = 400.
const FALLBACK_STEP_PX = VIEWPORT_PX - 48;

type AnimateFn = (keyframes: Keyframe[], options?: KeyframeAnimationOptions) => Animation;

const attachFadeSpy = () => {
  const docEl = screen.getByRole('document');
  const active: Array<{ id: string; cancel: ReturnType<typeof vi.fn> }> = [];
  const animate = vi.fn<AnimateFn>(() => {
    const entry = {
      id: '',
      cancel: vi.fn(() => {
        const index = active.indexOf(entry);
        if (index >= 0) active.splice(index, 1);
      }),
    };
    active.push(entry);
    return entry as unknown as Animation;
  });
  docEl.animate = animate as unknown as HTMLElement['animate'];
  docEl.getAnimations = vi.fn(() => active as unknown as Animation[]);
  return { docEl, animate, active };
};

type Store = ReturnType<typeof createStudySyncStore>;

/** Wires a viewer to a real store and memory backend, as `ReaderPane` does. */
function Harness({
  store,
  documentId,
  chromeHidden = false,
}: {
  store: Store;
  documentId: string;
  chromeHidden?: boolean;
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
  if (document?.format !== 'txt') throw new Error('expected a txt document');
  return (
    <TxtViewer
      document={{ ...document, format: 'txt' }}
      isActive
      chromeHidden={chromeHidden}
      content={state.content}
      highlights={highlights}
      jumpRequest={state.jumpRequest?.documentId === documentId ? state.jumpRequest : null}
      onSelectionChange={state.setSelection}
      onJumpHandled={state.completeJump}
      onCursorChange={(anchor) => state.reportCursor(documentId, anchor)}
      preferences={state.readingPreferences}
      onPreferencesChange={(patch) => void state.updateReadingPreferences(patch)}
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
      cardSourceAnnotationIds={new Set(state.cards.flatMap((card) => card.annotationIds))}
      onExcerptSelection={() => void state.excerptSelection()}
      canExcerpt={!state.isExcerpting}
      onAnchorVerificationChange={state.reportAnchorVerification}
      onReanchorAnnotation={(annotationId, anchor, locationLabel, expectedFileHash, excerptText) =>
        state.reanchorAnnotation(annotationId, anchor, locationLabel, expectedFileHash, excerptText)
      }
      onSourceInvalidated={() => void state.verifyDocumentSource(documentId)}
    />
  );
}

const setup = async (file: MemoryFile, chunkBytes?: number) => {
  const backend = createMemoryBackend({
    library: { '/books/book.txt': file },
    ...(chunkBytes === undefined ? {} : { chunkBytes }),
  });
  const store = createStudySyncStore(backend);
  await store.getState().initialize();
  await store.getState().openDocument();
  const documentId = store.getState().activeDocumentId as string;
  return { backend, store, documentId };
};

const scroller = () => screen.getByTestId('txt-scroll');

/** A rendered text segment containing `text`. */
const segmentWith = async (text: string) =>
  waitFor(() => {
    const match = [...scroller().querySelectorAll('[data-unit]')].find((element) =>
      element.textContent?.includes(text),
    );
    if (!match) throw new Error(`no rendered segment contains: ${text}`);
    return match as HTMLElement;
  });

/** Makes a real DOM selection over `text`, then tells the viewer, as a browser would. */
const selectText = async (text: string) => {
  const segment = await segmentWith(text);
  const node = segment.firstChild as Text;
  const start = (node.textContent as string).indexOf(text);
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, start + text.length);
  const selection = window.getSelection() as Selection;
  selection.removeAllRanges();
  selection.addRange(range);
  act(() => void document.dispatchEvent(new Event('selectionchange')));
};

const clearSelection = () => {
  window.getSelection()?.removeAllRanges();
  act(() => void document.dispatchEvent(new Event('selectionchange')));
};

const scrollTo = (top: number) => {
  const element = scroller();
  element.scrollTop = top;
  act(() => void element.dispatchEvent(new Event('scroll')));
};

const sourceSlice = (bytes: Uint8Array, anchor: TxtAnchor) =>
  bytes.slice(anchor.startByteOffset, anchor.endByteOffset);

describe('TxtViewer', () => {
  beforeEach(() => {
    // jsdom has no layout, so give the virtualizer a viewport and row heights.
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(VIEWPORT_PX);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(800);
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(ROW_PX * 10_000);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(ROW_PX);
    Element.prototype.scrollTo = function (this: Element, options) {
      this.scrollTop = (options as ScrollToOptions).top ?? 0;
      this.dispatchEvent(new Event('scroll'));
    };
  });

  afterEach(() => {
    window.getSelection()?.removeAllRanges();
  });

  describe('with the plain fixture', () => {
    const bytes = documentFixture('sample.txt');
    const decoded = new TextDecoder().decode(bytes);

    it('shows line and byte progress in the footer, and scrubs with a Back chip', async () => {
      const { store, documentId } = await setup(bytes);
      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('SynapseRead sample text');

      const readout = await screen.findByTestId('reader-footer-readout');
      await waitFor(() => expect(readout).toHaveTextContent(/^Line 1 of \d+$/));
      fireEvent.click(readout);
      expect(readout).toHaveTextContent('0%');

      const slider = screen.getByRole('slider', { name: 'Reading position' });
      expect(slider).toHaveAttribute(
        'aria-valuetext',
        expect.stringMatching(/^Line 1 of \d+, 0%$/),
      );
      vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 20));
      fireEvent.pointerDown(slider, { clientX: 99, button: 0, pointerId: 1 });
      fireEvent.pointerUp(slider, { clientX: 99, button: 0, pointerId: 1 });
      await waitFor(() => expect(scroller().scrollTop).toBeGreaterThan(0));
      const chip = await screen.findByTestId('reader-back-chip');
      expect(chip).toHaveTextContent('Back to line 1');
      fireEvent.click(chip);
      expect(scroller().scrollTop).toBe(0);
      expect(screen.queryByTestId('reader-back-chip')).not.toBeInTheDocument();
    });

    it('pages along the reading axis with edge clicks, Space, and Page Down, and goes to the ends with Home and End', async () => {
      const { store, documentId } = await setup(bytes);
      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('SynapseRead sample text');
      const page = scroller();
      vi.spyOn(screen.getByRole('document'), 'getBoundingClientRect').mockReturnValue(
        new DOMRect(0, 0, 800, VIEWPORT_PX),
      );
      const step = FALLBACK_STEP_PX;

      fireEvent.click(page, { clientX: 790, clientY: 100, button: 0, detail: 1 });
      expect(page.scrollTop).toBe(step);
      fireEvent.click(page, { clientX: 10, clientY: 100, button: 0, detail: 1 });
      expect(page.scrollTop).toBe(0);
      // The middle of the page never turns it.
      fireEvent.click(page, { clientX: 400, clientY: 100, button: 0, detail: 1 });
      expect(page.scrollTop).toBe(0);

      fireEvent.keyDown(page, { key: ' ', code: 'Space' });
      expect(page.scrollTop).toBe(step);
      fireEvent.keyDown(page, { key: 'PageDown', code: 'PageDown' });
      expect(page.scrollTop).toBe(step * 2);
      fireEvent.keyDown(page, { key: ' ', code: 'Space', shiftKey: true });
      expect(page.scrollTop).toBe(step);
      // Page turns travel down the page; they never nudge the rows sideways.
      expect(page.scrollLeft).toBe(0);
      // Space on a focused button presses the button instead.
      fireEvent.keyDown(screen.getByRole('button', { name: 'Next Page' }), {
        key: ' ',
        code: 'Space',
      });
      expect(page.scrollTop).toBeCloseTo(step, 0);

      fireEvent.keyDown(page, { key: 'End', code: 'End' });
      expect(page.scrollTop).toBe(ROW_PX * 10_000);
      fireEvent.keyDown(page, { key: 'Home', code: 'Home' });
      expect(scroller().scrollTop).toBe(0);
    });

    it('keeps consecutive turns advancing from current scrollTop and lets jumps cancel fade', async () => {
      const { store, documentId } = await setup(bytes);
      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('SynapseRead sample text');
      const page = scroller();
      const { animate, active } = attachFadeSpy();
      const step = FALLBACK_STEP_PX;

      // Two consecutive turns step twice from current scrollTop and restart fade cleanly.
      fireEvent.keyDown(page, { key: 'PageDown', code: 'PageDown' });
      fireEvent.keyDown(page, { key: 'PageDown', code: 'PageDown' });
      expect(page.scrollTop).toBe(step * 2);
      expect(animate).toHaveBeenCalledTimes(2);
      expect(active).toHaveLength(1);

      // An explicit jump cancels any in-flight fade and moves without starting another.
      fireEvent.keyDown(page, { key: 'End', code: 'End' });
      expect(page.scrollTop).toBe(ROW_PX * 10_000);
      expect(animate).toHaveBeenCalledTimes(2);
      expect(active).toHaveLength(0);
    });

    it('clamps a turn at either end so reversing it still moves the reader', async () => {
      const { store, documentId } = await setup(bytes);
      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('SynapseRead sample text');
      const page = scroller();
      const { animate } = attachFadeSpy();
      const step = FALLBACK_STEP_PX;
      const end = ROW_PX * 10_000 - VIEWPORT_PX;

      // At the end, Next Page cannot move (and does not animate); Previous Page moves back.
      scrollTo(end);
      fireEvent.keyDown(page, { key: 'PageDown', code: 'PageDown' });
      expect(animate).not.toHaveBeenCalled();
      fireEvent.keyDown(page, { key: 'PageUp', code: 'PageUp' });
      expect(page.scrollTop).toBe(end - step);
      expect(animate).toHaveBeenCalledTimes(1);

      // The same in reverse at the start of the file.
      scrollTo(0);
      fireEvent.keyDown(page, { key: 'PageUp', code: 'PageUp' });
      expect(animate).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(page, { key: 'PageDown', code: 'PageDown' });
      expect(page.scrollTop).toBe(step);
      expect(animate).toHaveBeenCalledTimes(2);
    });

    it('clamps near either end and skips boundary animation when already at the boundary', async () => {
      const { store, documentId } = await setup(bytes);
      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('SynapseRead sample text');
      const page = scroller();
      const { animate } = attachFadeSpy();
      const end = ROW_PX * 10_000 - VIEWPORT_PX;

      // 300 px before the end, first Next Page clamps to end and fades; second at end is a no-op.
      scrollTo(end - 300);
      fireEvent.keyDown(page, { key: 'PageDown', code: 'PageDown' });
      expect(page.scrollTop).toBe(end);
      expect(animate).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(page, { key: 'PageDown', code: 'PageDown' });
      expect(page.scrollTop).toBe(end);
      expect(animate).toHaveBeenCalledTimes(1);

      // The same at the start with Previous Page.
      scrollTo(300);
      fireEvent.keyDown(page, { key: 'PageUp', code: 'PageUp' });
      expect(page.scrollTop).toBe(0);
      expect(animate).toHaveBeenCalledTimes(2);
      fireEvent.keyDown(page, { key: 'PageUp', code: 'PageUp' });
      expect(page.scrollTop).toBe(0);
      expect(animate).toHaveBeenCalledTimes(2);
    });

    it('virtualizes: renders only rows near the viewport', async () => {
      const { store, documentId } = await setup(bytes);
      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('SynapseRead sample text');
      const rendered = scroller().querySelectorAll('[data-index]').length;
      expect(rendered).toBeGreaterThan(0);
      expect(rendered).toBeLessThan(decoded.split('\n').length / 2);
      expect(screen.queryByText(/final target sentence/)).not.toBeInTheDocument();
    });

    it('turns a DOM selection into an anchor on the source bytes', async () => {
      const { store, documentId } = await setup(bytes);
      render(<Harness store={store} documentId={documentId} />);
      await selectText('café and € and 😀');

      const selection = store.getState().selection;
      expect(selection?.text).toBe('café and € and 😀');
      const anchor = selection?.anchor as TxtAnchor;
      expect(new TextDecoder().decode(sourceSlice(bytes, anchor))).toBe('café and € and 😀');
      expect(anchor.lineIndex).toBe(3);

      clearSelection();
      expect(store.getState().selection).toBeNull();
    });

    it('runs selection -> anchor -> persist -> reopen', async () => {
      const { backend, store, documentId } = await setup(bytes);
      const first = render(<Harness store={store} documentId={documentId} />);
      await selectText('quick brown fox');
      await act(() => store.getState().excerptSelection());

      const painted = await segmentWith('quick brown fox');
      const annotation = store.getState().annotations[0];
      expect(painted).toHaveAttribute('data-annotation-id', annotation?.id);
      expect(painted.textContent).toBe('quick brown fox');
      expect(store.getState().cards[0]?.title).toBe('quick brown fox');
      first.unmount();

      // A new session over the same backend: everything comes back from storage.
      const reopened = createStudySyncStore(backend);
      await reopened.getState().initialize();
      await reopened.getState().openDocument();
      render(<Harness store={reopened} documentId={documentId} />);

      const repainted = await segmentWith('quick brown fox');
      expect(repainted).toHaveAttribute('data-annotation-id', annotation?.id);
      expect(repainted.textContent).toBe('quick brown fox');
    });

    it('reopens at the last reading position, without overwriting it first', async () => {
      const { backend, store, documentId } = await setup(bytes);
      const first = render(<Harness store={store} documentId={documentId} />);
      await segmentWith('SynapseRead sample text');

      scrollTo(60 * ROW_PX);
      await waitFor(
        () =>
          expect(store.getState().documents[0]?.lastCursorAnchor).toMatchObject({ lineIndex: 60 }),
        { timeout: 2000 },
      );
      first.unmount();

      const reopened = createStudySyncStore(backend);
      await reopened.getState().initialize();
      await reopened.getState().openDocument();
      const update = vi.spyOn(backend, 'updateDocumentCursor');
      render(<Harness store={reopened} documentId={documentId} />);

      await waitFor(() => expect(scroller().scrollTop).toBe(60 * ROW_PX));
      await new Promise((resolve) => window.setTimeout(resolve, 500));
      // The scroll from restoring is not news: storage must still say line 60.
      expect(update).not.toHaveBeenCalled();
      expect(reopened.getState().documents[0]?.lastCursorAnchor).toMatchObject({ lineIndex: 60 });
    });

    it('flushes a debounced position when the tab closes', async () => {
      const { backend, store, documentId } = await setup(bytes);
      const view = render(<Harness store={store} documentId={documentId} />);
      await segmentWith('SynapseRead sample text');
      const update = vi.spyOn(backend, 'updateDocumentCursor');

      scrollTo(30 * ROW_PX);
      view.unmount();

      expect(update).toHaveBeenCalledWith(
        documentId,
        expect.objectContaining({ format: 'txt', lineIndex: 30 }),
        undefined,
      );
    });

    it('runs a jump round trip: scroll, pulse, complete', async () => {
      const { store, documentId } = await setup(bytes);
      render(<Harness store={store} documentId={documentId} />);

      // Make an excerpt near the end of the document.
      const start = decoded.indexOf('final target sentence');
      await act(async () => {
        store.getState().setSelection({
          documentId,
          anchor: {
            format: 'txt',
            startByteOffset: new TextEncoder().encode(decoded.slice(0, start)).length,
            endByteOffset: bytes.length - 1,
            lineIndex: decoded.slice(0, start).split('\n').length - 1,
          },
          text: 'final target sentence',
          imagePng: null,
        });
        await store.getState().excerptSelection();
      });
      expect(screen.queryByText(/final target sentence/)).not.toBeInTheDocument();
      const nodeId = store.getState().nodes[0]?.id as string;

      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        act(() => store.getState().jumpToNode(nodeId));
        const target = await segmentWith('final target sentence');
        expect(target).toHaveClass('anchor-pulse');
        expect(store.getState().jumpRequest).not.toBeNull();

        await act(async () => void vi.advanceTimersByTime(PULSE_MS + 10));
        expect(store.getState().jumpRequest).toBeNull();
        expect(await segmentWith('final target sentence')).not.toHaveClass('anchor-pulse');

        // Return to the previous location before the jump.
        const backButton = screen.getByRole('button', { name: 'Return to previous location' });
        act(() => backButton.click());
        expect(scroller().scrollTop).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('completes a jump whose bytes no longer exist, and says so', async () => {
      const { store, documentId } = await setup(bytes);
      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('SynapseRead sample text');

      act(() =>
        store.setState({
          jumpRequest: {
            nonce: 77,
            documentId,
            annotationId: 'gone',
            anchor: {
              format: 'txt',
              startByteOffset: bytes.length + 10,
              endByteOffset: bytes.length + 20,
              lineIndex: 0,
            },
          },
        }),
      );
      await waitFor(() => expect(store.getState().jumpRequest).toBeNull());
      expect(await screen.findByText(/past the end/)).toHaveAttribute('role', 'status');
    });

    it('keeps the selected rows rendered while scrolled away', async () => {
      const { store, documentId } = await setup(bytes);
      render(<Harness store={store} documentId={documentId} />);
      await selectText('SynapseRead sample');
      const selected = await segmentWith('SynapseRead sample');

      scrollTo(100 * ROW_PX);
      await waitFor(() => expect(scroller().querySelector('[data-index="100"]')).not.toBeNull());
      expect(selected).toBeInTheDocument();
      expect(store.getState().selection?.text).toBe('SynapseRead sample');
    });

    it('applies appearance preferences, preserves reading location, and persists across reopen', async () => {
      const { backend, store, documentId } = await setup(bytes);
      const first = render(<Harness store={store} documentId={documentId} />);
      await segmentWith('SynapseRead sample text');

      scrollTo(40 * ROW_PX);
      await act(async () => {
        screen.getByRole('button', { name: 'Reading appearance' }).click();
      });
      // TXT has no publisher fonts, so Original reads as the default face.
      expect(screen.getByRole('radio', { name: 'Default' })).toHaveAttribute(
        'aria-checked',
        'true',
      );
      for (const [role, name] of [
        ['radio', 'Dark'],
        ['radio', 'Monospace'],
        ['button', 'Increase font size'],
        ['button', 'Customize'],
        ['radio', 'Relaxed'],
        ['radio', 'Narrow'],
        ['switch', 'Justify'],
      ] as const) {
        await act(async () => {
          screen.getByRole(role, { name }).click();
        });
      }
      // Image dimming only applies to formats with images.
      expect(screen.queryByRole('switch', { name: /Dim images/ })).not.toBeInTheDocument();

      const viewer = screen.getByTestId('txt-viewer');
      expect(viewer).toHaveAttribute('data-reading-theme', 'dark');
      expect(viewer).toHaveAttribute('data-reading-margins', 'narrow');
      expect(scroller().scrollTop).toBe(40 * ROW_PX);
      expect(scroller().style.backgroundColor).toBe('rgb(24, 24, 27)');
      const docEl = screen.getByRole('document');
      expect(docEl.style.fontSize).toBe('1.1rem');
      expect(docEl.style.lineHeight).toBe('2.1');
      // Capped at 75ch of the 100% base size (fallback 0.5em of 16 px = 8 px) plus 32 px a side:
      // font size changes glyph size without widening the page column.
      expect(docEl.style.maxWidth).toBe(`${75 * 8 + 64}px`);
      const pageWidthGroup = screen.getByRole('radiogroup', { name: 'Page width' });
      await act(async () => {
        within(pageWidthGroup).getByRole('radio', { name: 'Wide' }).click();
      });
      expect(docEl.style.fontSize).toBe('1.1rem');
      expect(docEl.style.maxWidth).toBe(`${110 * 8 + 64}px`);
      await act(async () => {
        within(pageWidthGroup).getByRole('radio', { name: 'Standard' }).click();
      });
      // Adjusting font size up to 200% after setting Standard width keeps Standard width.
      for (let step = 0; step < 9; step += 1) {
        await act(async () => {
          screen.getByRole('button', { name: 'Increase font size' }).click();
        });
      }
      expect(docEl.style.fontSize).toBe('2rem');
      expect(docEl.style.maxWidth).toBe(`${75 * 8 + 64}px`);
      await act(async () => {
        within(pageWidthGroup).getByRole('radio', { name: 'Full width' }).click();
      });
      expect(docEl.style.fontSize).toBe('2rem');
      expect(docEl.style.maxWidth).toBe('100%');
      expect(scroller().scrollTop).toBe(40 * ROW_PX);
      const row = docEl.querySelector<HTMLElement>('[data-index]');
      expect(row?.style.textAlign).toBe('start');
      first.unmount();

      const reopened = createStudySyncStore(backend);
      await reopened.getState().initialize();
      await reopened.getState().openDocument();
      render(<Harness store={reopened} documentId={documentId} />);
      await waitFor(() => expect(scroller().scrollTop).toBe(40 * ROW_PX));
      expect(screen.getByRole('document').style.fontSize).toBe('2rem');
      expect(screen.getByRole('document').style.maxWidth).toBe('100%');
      expect(reopened.getState().readingPreferences.fontSize).toBe(200);
      expect(reopened.getState().readingPreferences.pageWidth).toBe('full');
      expect(screen.getByTestId('txt-viewer')).toHaveAttribute('data-reading-theme', 'dark');
      expect(screen.getByTestId('txt-viewer')).toHaveAttribute('data-reading-margins', 'narrow');
    });
  });

  describe('with BOM, CRLF, and malformed bytes', () => {
    const bytes = documentFixture('sample-lossy.txt');

    /** The source bytes for a passage, found by searching the raw file. */
    const sourceRange = (text: string, fromIndex = 0) => {
      const needle = new TextEncoder().encode(text);
      for (let index = fromIndex; index <= bytes.length - needle.length; index += 1) {
        if (needle.every((byte, offset) => bytes[index + offset] === byte)) {
          return { start: index, end: index + needle.length };
        }
      }
      throw new Error(`not in source: ${text}`);
    };

    it.each([4, 7, 16, 64 * 1024])(
      'anchors exactly, at chunk size %i, where decoded length would drift',
      async (chunkBytes) => {
        const { store, documentId } = await setup(bytes, chunkBytes);
        render(<Harness store={store} documentId={documentId} />);

        await selectText('middle target');
        const expected = sourceRange('middle target');
        expect(store.getState().selection?.anchor).toMatchObject({
          startByteOffset: expected.start,
          endByteOffset: expected.end,
          lineIndex: 1,
        });

        await selectText('汉字 target two');
        const second = sourceRange('汉字 target two');
        expect(store.getState().selection?.anchor).toMatchObject({
          startByteOffset: second.start,
          endByteOffset: second.end,
          lineIndex: 2,
        });
      },
    );

    it('persists across a reopen at a different chunk size', async () => {
      const backend = createMemoryBackend({
        library: { '/books/book.txt': bytes },
        chunkBytes: 7,
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;
      const first = render(<Harness store={store} documentId={documentId} />);
      await selectText('middle target');
      const text = store.getState().selection?.text;
      await act(() => store.getState().excerptSelection());
      first.unmount();

      const rechunked = createMemoryBackend({
        library: { '/books/book.txt': bytes },
        chunkBytes: 4096,
      });
      const anchors = await backend.loadNotebookGraph(store.getState().notebook?.id as string);
      const second = createStudySyncStore(rechunked);
      await second.getState().initialize();
      await second.getState().openDocument();
      act(() =>
        second.setState({
          annotations: anchors.annotations.map((annotation) => ({
            ...annotation,
            documentId: second.getState().activeDocumentId as string,
          })),
        }),
      );
      render(<Harness store={second} documentId={second.getState().activeDocumentId as string} />);

      const painted = await segmentWith('middle target');
      expect(painted.textContent).toBe(text);
    });

    it('tells the reader the file has malformed bytes', async () => {
      const { store, documentId } = await setup(bytes);
      render(<Harness store={store} documentId={documentId} />);
      expect(await screen.findByText(/not valid UTF-8/)).toHaveAttribute('role', 'status');
    });

    it('keeps the malformed-bytes notice off the page in focus mode, and lets it be closed', async () => {
      const { store, documentId } = await setup(bytes);
      const view = render(<Harness store={store} documentId={documentId} />);
      expect(await screen.findByText(/not valid UTF-8/)).toBeInTheDocument();
      expect(screen.getByTestId('txt-replacements-notice')).toHaveAttribute('data-tone', 'warning');

      view.rerender(<Harness store={store} documentId={documentId} chromeHidden />);
      expect(screen.queryByText(/not valid UTF-8/)).toBeNull();
      view.rerender(<Harness store={store} documentId={documentId} />);
      fireEvent.click(screen.getByRole('button', { name: 'Close notice' }));
      expect(screen.queryByText(/not valid UTF-8/)).toBeNull();
    });

    it('warns again about malformed bytes after the file is reopened with another encoding', async () => {
      const { store, documentId, backend } = await setup(bytes);
      // The memory backend decodes only UTF-8; the point is the reload, not the decoder.
      const originalRead = backend.readTextStream.bind(backend);
      backend.readTextStream = vi.fn((docId, _encoding, onChunk, signal) =>
        originalRead(docId, 'utf-8', onChunk, signal),
      );
      render(<Harness store={store} documentId={documentId} />);
      expect(await screen.findByText(/not valid UTF-8/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Close notice' }));
      expect(screen.queryByText(/not valid UTF-8/)).toBeNull();

      act(() =>
        store.setState((state) => ({
          documents: state.documents.map((document) =>
            document.id === documentId ? { ...document, encoding: 'windows-1252' } : document,
          ),
        })),
      );
      expect(await screen.findByText(/not valid UTF-8/)).toBeInTheDocument();
    });

    it('searches lossy TXT files while retaining source-byte highlight mapping', async () => {
      const { store, documentId } = await setup(bytes, 7);
      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('middle target');

      fireEvent.keyDown(window, { key: 'f', metaKey: true });
      const searchInput = await screen.findByTestId('search-input');
      fireEvent.change(searchInput, { target: { value: '汉字 target two' } });

      await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'));
      const highlighted = await segmentWith('汉字 target two');
      expect(highlighted).toHaveAttribute('data-annotation-id', SEARCH_HIGHLIGHT_ID);
    });
  });

  it('opens search with Cmd/Ctrl+F, searches unrendered rows, highlights matches, and supports return', async () => {
    const bytes = documentFixture('sample.txt');
    const { store, documentId } = await setup(bytes);
    render(<Harness store={store} documentId={documentId} />);
    await segmentWith('SynapseRead sample text');
    expect(screen.queryByText(/final target sentence/)).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchInput = await screen.findByTestId('search-input');
    expect(searchInput).toHaveFocus();
    expect(searchInput).toHaveAttribute('role', 'searchbox');
    expect(searchInput).toHaveAttribute('placeholder', 'Search');
    expect(screen.getByTestId('search-status').textContent).toBe('');
    expect(screen.queryByTestId('navigator-sidebar')).not.toBeInTheDocument();

    // Search for a phrase that exists both near the top and in an unrendered row at the end.
    fireEvent.change(searchInput, { target: { value: 'final target sentence' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'));
    // Typing does not open the sidebar: that would resize the page under the reader.
    expect(screen.queryByTestId('navigator-sidebar')).not.toBeInTheDocument();
    // The field's list button lists the results where the reader asks for them.
    fireEvent.click(screen.getByRole('button', { name: 'Show search results' }));
    expect(screen.getByTestId('navigator-sidebar')).toHaveAttribute('data-navigator-tab', 'search');
    expect(screen.getByTestId('search-result-location')).toHaveTextContent(/Line \d+/);
    expect(screen.getByTestId('search-result-snippet')).toHaveTextContent('final target sentence');

    // The virtualizer scrolled to the unrendered row and painted the search highlight.
    const highlighted = await segmentWith('final target sentence');
    expect(highlighted).toHaveAttribute('data-annotation-id', SEARCH_HIGHLIGHT_ID);
    expect(highlighted).toHaveClass('anchor-pulse');
    expect(scroller().scrollTop).toBeGreaterThan(0);

    // Return to previous location restores the top scroll position.
    fireEvent.click(screen.getByRole('button', { name: 'Return to previous location' }));
    expect(scroller().scrollTop).toBe(0);

    // Case sensitivity and no-match behavior.
    fireEvent.change(searchInput, { target: { value: 'QUICK BROWN FOX' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'));
    fireEvent.click(screen.getByRole('button', { name: 'Search options' }));
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /Match case/ }));
    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent('No matches'),
    );

    // Empty query resets search state, and the sidebar the reader opened stays as it is.
    fireEvent.change(searchInput, { target: { value: '   ' } });
    expect(screen.getByTestId('search-status').textContent).toBe('');
    expect(screen.getByTestId('navigator-sidebar')).toHaveAttribute(
      'data-navigator-tab',
      'contents',
    );

    // Esc clears the query and gives focus back to the text.
    fireEvent.change(searchInput, { target: { value: 'quick' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of'));
    fireEvent.keyDown(searchInput, { key: 'Escape' });
    expect(searchInput).toHaveValue('');
    expect(scroller()).toHaveFocus();
  });

  it('finds a phrase across a line break and tints every match on the rendered rows', async () => {
    const bytes = documentFixture('sample.txt');
    const { store, documentId } = await setup(bytes);
    render(<Harness store={store} documentId={documentId} />);
    await segmentWith('SynapseRead sample text');

    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    const searchInput = await screen.findByTestId('search-input');

    // The fixture has "lazy dog." on one line and "Pack my box" on the next.
    fireEvent.change(searchInput, { target: { value: 'dog. Pack' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1'));

    fireEvent.change(searchInput, { target: { value: 'quick' } });
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 2'));
    // "quick" sits on two rendered lines: the inactive one is tinted, and the
    // active one keeps its orange highlight; both tick the scrubber.
    expect(document.querySelectorAll('[data-annotation-id^="__search_match_"]')).toHaveLength(1);
    const activeMark = document.querySelector('[data-annotation-id="__search_active__"]');
    expect(activeMark).not.toBeNull();
    // The active match keeps its own orange layer; no inactive tint is stacked on it.
    expect(
      activeMark?.closest('[data-index]')?.querySelector('[data-annotation-id^="__search_match_"]'),
    ).toBeNull();
    expect(screen.queryAllByTestId('progress-scrubber-search-mark')).toHaveLength(2);
  });

  it('uses the selection for Find with Cmd/Ctrl+E', async () => {
    const bytes = documentFixture('sample.txt');
    const { store, documentId } = await setup(bytes);
    render(<Harness store={store} documentId={documentId} />);
    await selectText('quick brown fox');
    fireEvent.keyDown(window, { key: 'e', code: 'KeyE', ctrlKey: true });
    const searchInput = await screen.findByTestId('search-input');
    expect(searchInput).toHaveValue('quick brown fox');
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of'));
  });

  it('adds, lists, jumps to, persists, removes, and handles stale bookmarks without creating cards or annotations', async () => {
    const bytes = documentFixture('sample.txt');
    const { backend, store, documentId } = await setup(bytes);
    const first = render(<Harness store={store} documentId={documentId} />);
    await segmentWith('SynapseRead sample text');

    // Scroll to row 20 and add a bookmark with Cmd/Ctrl+D.
    scrollTo(20 * ROW_PX);
    fireEvent.keyDown(window, { key: 'd', ctrlKey: true });

    await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
    expect(store.getState().annotations).toEqual([]);
    expect(store.getState().cards).toEqual([]);
    expect(store.getState().nodes).toEqual([]);
    expect(screen.getByTestId('toggle-bookmark-button')).toHaveAttribute('aria-pressed', 'true');

    // Cmd/Ctrl+D inside an editable input is ignored.
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchInput = await screen.findByTestId('search-input');
    fireEvent.keyDown(searchInput, { key: 'd', ctrlKey: true });
    expect(store.getState().bookmarks).toHaveLength(1);
    fireEvent.keyDown(searchInput, { key: 'Escape' });

    // Scroll back to top, show Bookmarks in the sidebar (⌥⌘5), and jump to the saved bookmark.
    scrollTo(0);
    expect(screen.getByTestId('toggle-bookmark-button')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.keyDown(window, { key: '5', code: 'Digit5', altKey: true, ctrlKey: true });
    expect(screen.getByTestId('navigator-tab-bookmarks')).toHaveAttribute('aria-selected', 'true');
    await screen.findByTestId('bookmark-item');
    expect(screen.getByTestId('bookmark-label')).toHaveTextContent(/Line 21/);
    const jumpButton = screen.getByTestId('bookmark-jump-button');
    fireEvent.click(jumpButton);
    expect(scroller().scrollTop).toBe(20 * ROW_PX);
    expect(jumpButton).toHaveAttribute('aria-current', 'location');

    // Return to previous location restores the top scroll position.
    fireEvent.click(screen.getByRole('button', { name: 'Return to previous location' }));
    expect(scroller().scrollTop).toBe(0);

    // Add a stale bookmark past the end of the file and verify stale status handling.
    await act(() =>
      store.getState().addBookmark(
        documentId,
        {
          format: 'txt',
          startByteOffset: bytes.byteLength + 500,
          endByteOffset: bytes.byteLength + 520,
          lineIndex: 999,
        },
        'Stale line',
      ),
    );
    expect(await screen.findByTestId('bookmark-stale')).toHaveTextContent('Stale');
    const jumpButtons = screen.getAllByTestId('bookmark-jump-button');
    fireEvent.click(jumpButtons[1] as HTMLElement);
    expect(await screen.findByText(/past the end of this file/)).toHaveAttribute('role', 'status');

    // Persist across reopen and remove bookmarks.
    first.unmount();
    const reopened = createStudySyncStore(backend);
    await reopened.getState().initialize();
    await reopened.getState().openDocument();
    render(<Harness store={reopened} documentId={documentId} />);
    await segmentWith('SynapseRead sample text');
    // The sidebar remembers the Bookmarks tab for TXT documents.
    fireEvent.click(screen.getByTestId('sidebar-toggle'));
    expect(screen.getByTestId('navigator-tab-bookmarks')).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findAllByTestId('bookmark-item')).toHaveLength(2);

    const removeButtons = screen.getAllByTestId('bookmark-remove-button');
    fireEvent.click(removeButtons[0] as HTMLElement);
    await waitFor(() => expect(reopened.getState().bookmarks).toHaveLength(1));

    // ⌘Z puts it back; ⌫ on a focused row removes it again.
    fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', ctrlKey: true });
    await waitFor(() => expect(reopened.getState().bookmarks).toHaveLength(2));
    const rows = await screen.findAllByTestId('bookmark-jump-button');
    (rows[0] as HTMLElement).focus();
    fireEvent.keyDown(rows[0] as HTMLElement, { key: 'ArrowDown' });
    expect(rows[1]).toHaveFocus();
    fireEvent.keyDown(rows[1] as HTMLElement, { key: 'Backspace' });
    await waitFor(() => expect(reopened.getState().bookmarks).toHaveLength(1));
  });

  it('creates, lists, jumps to, edits, deletes, and undoes independent highlights and notes without creating MindMap cards', async () => {
    const bytes = documentFixture('sample.txt');
    const { store, documentId } = await setup(bytes);
    render(<Harness store={store} documentId={documentId} />);

    // The markup bar (⇧⌘A) picks the color new marks use.
    expect(screen.queryByTestId('markup-bar')).toBeNull();
    fireEvent.keyDown(window, { key: 'a', code: 'KeyA', shiftKey: true, ctrlKey: true });
    fireEvent.click(
      within(await screen.findByTestId('markup-bar')).getByRole('button', {
        name: 'Pink highlight',
      }),
    );

    await selectText('quick brown fox');
    const popover = await screen.findByTestId('selection-popover');
    // The note stays mounted so its disclosure can grow, but inert until asked for.
    expect(screen.getByTestId('popover-note-form').closest('[inert]')).not.toBeNull();
    fireEvent.click(within(popover).getByRole('button', { name: 'Add Note' }));
    expect(screen.getByTestId('popover-note-form').closest('[inert]')).toBeNull();
    const composerInput = await screen.findByTestId('popover-note-input');
    fireEvent.change(composerInput, { target: { value: 'TXT note on line 2' } });
    fireEvent.click(screen.getByTestId('popover-note-save'));

    await waitFor(() => expect(store.getState().annotations).toHaveLength(1));
    expect(store.getState().annotations[0]?.color).toBe('#f9a8d4');
    expect(store.getState().cards).toEqual([]);
    expect(store.getState().nodes).toEqual([]);
    const annotationId = store.getState().annotations[0]?.id as string;
    const painted = await segmentWith('quick brown fox');
    expect(painted).toHaveAttribute('data-annotation-id', annotationId);

    // Show Highlights & Notes (⌥⌘4): the row has its color, note, and date.
    fireEvent.keyDown(window, { key: '4', code: 'Digit4', altKey: true, ctrlKey: true });
    expect(await screen.findByTestId('annotation-note-preview')).toHaveTextContent(
      'TXT note on line 2',
    );
    expect(screen.getByTestId('annotation-date').textContent).not.toBe('');

    // Edit note & color.
    fireEvent.click(screen.getByTestId('annotation-edit-button'));
    const editNoteInput = await screen.findByTestId('annotation-note-input');
    fireEvent.change(editNoteInput, { target: { value: 'Updated TXT note' } });
    fireEvent.blur(editNoteInput);
    await waitFor(() => expect(store.getState().annotations[0]?.note).toBe('Updated TXT note'));

    // Delete and undo within the current session.
    fireEvent.click(screen.getByTestId('annotation-delete-button'));
    await waitFor(() => expect(store.getState().annotations).toHaveLength(0));

    fireEvent.click(await screen.findByTestId('undo-delete-annotation-button'));
    await waitFor(() => expect(store.getState().annotations).toHaveLength(1));
    expect(store.getState().annotations[0]?.note).toBe('Updated TXT note');

    // ⌫ on the focused row deletes; ⌘Z restores.
    const row = await screen.findByTestId('annotation-jump-button');
    row.focus();
    fireEvent.keyDown(row, { key: 'Backspace' });
    await waitFor(() => expect(store.getState().annotations).toHaveLength(0));
    expect(await screen.findByTestId('annotations-empty')).toHaveTextContent(/highlight it/);
    fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', ctrlKey: true });
    await waitFor(() => expect(store.getState().annotations).toHaveLength(1));
  });

  it('recolors a highlight without changing the default, and treats a blank note as none', async () => {
    localStorage.clear();
    try {
      const { store, documentId } = await setup(documentFixture('sample.txt'));
      render(<Harness store={store} documentId={documentId} />);

      await selectText('quick brown fox');
      const popover = await screen.findByTestId('selection-popover');
      fireEvent.click(within(popover).getByTestId('popover-color-green'));
      await waitFor(() => expect(store.getState().annotations).toHaveLength(1));
      expect(readMarkupDefaults().color).toBe('#86efac');
      clearSelection();

      fireEvent.click(await segmentWith('quick brown fox'));
      const editor = await screen.findByTestId('selection-popover');
      fireEvent.click(within(editor).getByTestId('popover-color-pink'));
      await waitFor(() => expect(store.getState().annotations[0]?.color).toBe('#f9a8d4'));
      // A new highlight still takes the color last chosen for one.
      expect(readMarkupDefaults().color).toBe('#86efac');

      // Older data can hold a note that is only whitespace: it shows as no note.
      act(() =>
        store.setState({
          annotations: store
            .getState()
            .annotations.map((annotation) => ({ ...annotation, note: '  \n ' })),
        }),
      );
      const painted = await segmentWith('quick brown fox');
      expect(painted).not.toHaveAttribute('data-note-end');
      fireEvent.click(painted);
      const blank = await screen.findByTestId('selection-popover');
      expect(within(blank).queryByTestId('popover-note-view')).toBeNull();
      expect(within(blank).getByRole('button', { name: 'Add Note' })).toBeInTheDocument();
    } finally {
      localStorage.clear();
    }
  });

  it('marks a noted highlight without changing its text, and opens it with the note showing', async () => {
    const { store, documentId } = await setup(documentFixture('sample.txt'));
    render(<Harness store={store} documentId={documentId} />);

    await selectText('quick brown fox');
    const popover = await screen.findByTestId('selection-popover');
    fireEvent.click(within(popover).getByRole('button', { name: 'Add Note' }));
    fireEvent.change(await screen.findByTestId('popover-note-input'), {
      target: { value: 'first line\nsecond line' },
    });
    fireEvent.click(screen.getByTestId('popover-note-save'));
    await waitFor(() => expect(store.getState().annotations).toHaveLength(1));
    expect(store.getState().annotations[0]?.note).toBe('first line\nsecond line');
    clearSelection();

    // The marker is generated content on the span that ends the highlight: the
    // text, and so every offset read from it, is exactly the source.
    const painted = await segmentWith('quick brown fox');
    await waitFor(() => expect(painted).toHaveAttribute('data-note-end'));
    expect(painted.textContent).toBe('quick brown fox');
    const plain = await segmentWith('jumps');
    expect(plain).not.toHaveAttribute('data-note-end');

    fireEvent.click(painted);
    const editor = await screen.findByTestId('selection-popover');
    expect(editor).toHaveAttribute('data-popover-mode', 'edit');
    // Shown as written, line break included, before anything is pressed.
    expect(within(editor).getByTestId('popover-note-text').textContent).toBe(
      'first line\nsecond line',
    );
    expect(within(editor).getByTestId('popover-note-text')).toHaveClass('whitespace-pre-wrap');
    fireEvent.click(within(editor).getByTestId('popover-note-edit'));
    const field = await screen.findByTestId('popover-note-input');
    expect(field).toHaveValue('first line\nsecond line');
    expect(within(editor).queryByTestId('popover-note-view')).toBeNull();
    fireEvent.change(field, { target: { value: 'first line\nsecond line\nthird line' } });
    fireEvent.click(screen.getByTestId('popover-note-save'));
    await waitFor(() =>
      expect(store.getState().annotations[0]?.note).toBe('first line\nsecond line\nthird line'),
    );

    // Clearing the note takes the marker away.
    act(() => {
      void store.getState().updateAnnotation(store.getState().annotations[0]?.id as string, {
        note: '',
        color: null,
      });
    });
    await waitFor(async () =>
      expect(await segmentWith('quick brown fox')).not.toHaveAttribute('data-note-end'),
    );
  });

  it('offers a selection popover with named swatches, the keyboard, edit mode, and excerpting', async () => {
    const { store, documentId } = await setup(documentFixture('sample.txt'));
    render(<Harness store={store} documentId={documentId} />);

    // Nothing to act on yet: no popover, and no disabled Highlight or Add Note buttons.
    await segmentWith('quick brown fox');
    expect(screen.queryByTestId('selection-popover')).toBeNull();
    expect(screen.queryByRole('button', { name: /highlight selection/i })).toBeNull();

    await selectText('quick brown fox');
    const popover = await screen.findByTestId('selection-popover');
    expect(popover).toHaveAttribute('data-popover-mode', 'create');
    const swatches = within(popover).getAllByRole('button', { name: / highlight$/ });
    expect(swatches.map((swatch) => swatch.getAttribute('aria-label'))).toEqual([
      'Yellow highlight',
      'Green highlight',
      'Blue highlight',
      'Pink highlight',
      'Purple highlight',
    ]);
    // The last color is marked by a check, not by its hue alone.
    expect(swatches[0]).toHaveAttribute('aria-pressed', 'true');
    expect(swatches[0]?.querySelector('svg')).not.toBeNull();
    for (const name of ['Underline', 'Add Note', 'Excerpt to MindMap', 'Copy']) {
      expect(within(popover).getByRole('button', { name })).toBeInTheDocument();
    }

    // ⇧F10 moves focus into the popover; arrows move along it; Esc puts it away.
    fireEvent.keyDown(window, { key: 'F10', code: 'F10', shiftKey: true });
    expect(swatches[0]).toHaveFocus();
    fireEvent.keyDown(swatches[0] as HTMLElement, { key: 'ArrowRight' });
    expect(swatches[1]).toHaveFocus();
    fireEvent.keyDown(swatches[1] as HTMLElement, { key: 'Escape' });
    expect(screen.queryByTestId('selection-popover')).toBeNull();
    // The context-menu key brings it back.
    fireEvent.keyDown(window, { key: 'ContextMenu', code: 'ContextMenu' });
    expect(await screen.findByTestId('selection-popover')).toBeInTheDocument();

    // Underline uses the last color.
    fireEvent.click(screen.getByRole('button', { name: 'Underline' }));
    await waitFor(() => expect(store.getState().annotations).toHaveLength(1));
    const underlined = store.getState().annotations[0];
    expect(underlined?.style).toBe('underline');
    expect(underlined?.color).toBe('#fde047');
    const painted = await segmentWith('quick brown fox');
    expect(painted).toHaveAttribute('data-annotation-style', 'underline');
    expect(painted.style.textDecorationLine).toBe('underline');
    expect(screen.queryByTestId('selection-popover')).toBeNull();

    // Clicking it opens the same popover in edit mode: color, note, delete.
    fireEvent.click(painted);
    const editor = await screen.findByTestId('selection-popover');
    expect(editor).toHaveAttribute('data-popover-mode', 'edit');
    expect(within(editor).getByRole('button', { name: 'Underline' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(editor).queryByRole('button', { name: 'Excerpt to MindMap' })).toBeNull();
    fireEvent.click(within(editor).getByRole('button', { name: 'Green highlight' }));
    await waitFor(() => expect(store.getState().annotations[0]?.color).toBe('#86efac'));
    expect(store.getState().annotations[0]?.style).toBe('underline');
    fireEvent.click(within(editor).getByRole('button', { name: 'Underline' }));
    await waitFor(() => expect(store.getState().annotations[0]?.style).toBe('highlight'));
    expect(screen.getByTestId('popover-note-form').closest('[inert]')).not.toBeNull();
    fireEvent.click(within(editor).getByRole('button', { name: 'Add Note' }));
    expect(screen.getByTestId('popover-note-form').closest('[inert]')).toBeNull();
    fireEvent.change(await screen.findByTestId('popover-note-input'), {
      target: { value: 'Edited in place' },
    });
    fireEvent.click(screen.getByTestId('popover-note-save'));
    await waitFor(() => expect(store.getState().annotations[0]?.note).toBe('Edited in place'));
    fireEvent.click(within(editor).getByRole('button', { name: 'Delete Highlight' }));
    await waitFor(() => expect(store.getState().annotations).toHaveLength(0));
    expect(screen.queryByTestId('selection-popover')).toBeNull();

    // ⇧⌘H highlights with the last color and style chosen for a new highlight
    // (yellow underline); recoloring the one above did not change them.
    await selectText('quick brown fox');
    fireEvent.keyDown(window, { key: 'h', code: 'KeyH', shiftKey: true, ctrlKey: true });
    await waitFor(() => expect(store.getState().annotations).toHaveLength(1));
    expect(store.getState().annotations[0]?.color).toBe('#fde047');
    expect(store.getState().annotations[0]?.style).toBe('underline');

    // Excerpt to MindMap from the popover.
    await selectText('quick brown fox');
    fireEvent.click(
      within(await screen.findByTestId('selection-popover')).getByRole('button', {
        name: 'Excerpt to MindMap',
      }),
    );
    await waitFor(() => expect(store.getState().cards).toHaveLength(1));
  });

  it('highlights every pointer selection while highlight mode is on', async () => {
    const { store, documentId } = await setup(documentFixture('sample.txt'));
    render(<Harness store={store} documentId={documentId} />);
    await segmentWith('quick brown fox');

    // ⌃⌘H arms it and shows the markup bar, where it reads as on.
    fireEvent.keyDown(window, { key: 'h', code: 'KeyH', altKey: true, ctrlKey: true });
    const toggle = within(await screen.findByTestId('markup-bar')).getByRole('switch', {
      name: 'Highlight Mode',
    });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Underline' }));

    fireEvent.pointerDown(scroller(), { button: 0 });
    await selectText('quick brown fox');
    expect(screen.queryByTestId('selection-popover')).toBeNull();
    fireEvent.pointerUp(window, { button: 0 });
    await waitFor(() => expect(store.getState().annotations).toHaveLength(1));
    expect(store.getState().annotations[0]?.style).toBe('underline');
    expect(screen.queryByTestId('selection-popover')).toBeNull();

    // Off again, a selection gets the popover instead.
    fireEvent.click(toggle);
    fireEvent.pointerDown(scroller(), { button: 0 });
    await selectText('quick brown fox');
    fireEvent.pointerUp(window, { button: 0 });
    expect(await screen.findByTestId('selection-popover')).toBeInTheDocument();
    expect(store.getState().annotations).toHaveLength(1);
  });

  it('shows a read failure instead of an empty page', async () => {
    const { store, documentId } = await setup(async () => {
      throw { code: 'io', message: 'file is gone' };
    });
    render(<Harness store={store} documentId={documentId} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('file is gone');
  });

  it('cancels in-flight backend text streams when the reader tab unmounts and bounds DOM rows for large files', async () => {
    const largeLines = Array.from(
      { length: 2400 },
      (_, index) => `Line ${index + 1}: large text fixture payload for bounded virtualization`,
    ).join('\n');
    const largeBytes = new TextEncoder().encode(largeLines);
    const { store, documentId, backend } = await setup(largeBytes, 4096);

    let receivedSignal: AbortSignal | undefined;
    const originalRead = backend.readTextStream.bind(backend);
    backend.readTextStream = vi.fn((docId, encoding, onChunk, signal) => {
      receivedSignal = signal;
      return originalRead(docId, encoding, onChunk, signal);
    });

    const view = render(<Harness store={store} documentId={documentId} />);
    await segmentWith('Line 1: large text fixture payload');

    // Only the visible window + overscan rows are mounted in the DOM, never all 2,400 lines.
    const renderedRows = document.querySelectorAll('[data-testid="txt-scroll"] [data-index]');
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(renderedRows.length).toBeLessThan(80);
    expect(receivedSignal?.aborted).toBe(false);

    // Unmounting (closing the tab) immediately aborts the backend stream signal.
    view.unmount();
    expect(receivedSignal?.aborted).toBe(true);

    // A stream invoked with an already-aborted signal delivers 0 chunks.
    const abortedController = new AbortController();
    abortedController.abort();
    let chunksDeliveredAfterAbort = 0;
    const count = await originalRead(
      documentId,
      'utf-8',
      () => {
        chunksDeliveredAfterAbort += 1;
      },
      abortedController.signal,
    );
    expect(count).toBe(0);
    expect(chunksDeliveredAfterAbort).toBe(0);
  });
  describe('with chapter headings (#52)', () => {
    const filler = (chapter: string) =>
      Array.from({ length: 30 }, (_, line) => `${chapter} prose line ${line + 1} goes on.`);
    const lines = [
      'A Book of Chapters',
      '',
      'Chapter 1. The Start',
      ...filler('One'),
      '',
      'Chapter 2',
      ...filler('Two'),
      '',
      'Part II',
      '',
      'Chapter 3',
      ...filler('Three'),
      '',
      '第四章 归来',
      ...filler('Four'),
    ];
    const text = lines.join('\n');
    const rowOf = (line: string) => lines.indexOf(line);
    const subtitle = () => screen.queryByTestId('reader-toolbar-subtitle')?.textContent ?? null;

    const open = async () => {
      const { store, documentId } = await setup(new TextEncoder().encode(text), 97);
      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('A Book of Chapters');
      // The last chunk arrives, and with it the last heading.
      await waitFor(() => expect(screen.getAllByTestId('progress-scrubber-tick')).toHaveLength(5));
    };

    it('lists the headings in Contents, nested under their part, and jumps to them', async () => {
      await open();
      expect(subtitle()).toBeNull();
      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      expect(screen.getByTestId('navigator-tab-contents')).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByRole('treeitem', { name: 'Chapter 1. The Start' })).toHaveAttribute(
        'aria-level',
        '1',
      );
      const part = screen.getByRole('treeitem', { name: 'Part II' });
      expect(part).toHaveAttribute('aria-expanded', 'false');

      fireEvent.click(screen.getByRole('treeitem', { name: 'Chapter 2' }));
      await waitFor(() => expect(scroller().scrollTop).toBe(rowOf('Chapter 2') * ROW_PX));
      expect(subtitle()).toBe('Chapter 2');
      expect(screen.getByRole('treeitem', { name: 'Chapter 2' })).toHaveAttribute(
        'aria-current',
        'location',
      );
      expect(await screen.findByTestId('reader-back-chip')).toHaveTextContent('Back to line 1');
      fireEvent.click(screen.getByRole('button', { name: 'Return to previous location' }));
      expect(scroller().scrollTop).toBe(0);
    });

    it('moves by chapter with the chapter commands and the scrubber', async () => {
      await open();
      fireEvent.keyDown(scroller(), { key: 'ArrowDown', code: 'ArrowDown', altKey: true });
      await waitFor(() => expect(subtitle()).toBe('Chapter 1. The Start'));
      expect(scroller().scrollTop).toBe(rowOf('Chapter 1. The Start') * ROW_PX);
      fireEvent.keyDown(scroller(), { key: 'ArrowDown', code: 'ArrowDown', altKey: true });
      fireEvent.keyDown(scroller(), { key: 'ArrowDown', code: 'ArrowDown', altKey: true });
      await waitFor(() => expect(subtitle()).toBe('Part II'));
      // Part II and Chapter 3 open one stretch of text: one stop, not two.
      fireEvent.keyDown(scroller(), { key: 'ArrowDown', code: 'ArrowDown', altKey: true });
      await waitFor(() => expect(subtitle()).toBe('第四章 归来'));
      expect(scroller().scrollTop).toBe(rowOf('第四章 归来') * ROW_PX);
      fireEvent.keyDown(scroller(), { key: 'ArrowUp', code: 'ArrowUp', altKey: true });
      await waitFor(() => expect(subtitle()).toBe('Part II'));
      expect(scroller().scrollTop).toBe(rowOf('Part II') * ROW_PX);

      // Home goes to the start of the chapter being read, not of the file.
      scrollTo((rowOf('Chapter 3') + 10) * ROW_PX);
      expect(subtitle()).toBe('Chapter 3');
      fireEvent.keyDown(scroller(), { key: 'Home', code: 'Home' });
      expect(scroller().scrollTop).toBe(rowOf('Part II') * ROW_PX);
      fireEvent.keyDown(scroller(), { key: 'ArrowUp', code: 'ArrowUp', altKey: true });
      await waitFor(() => expect(subtitle()).toBe('Chapter 2'));

      // Page Down on the scrubber is the next chapter too.
      fireEvent.keyDown(screen.getByRole('slider'), { key: 'PageDown', code: 'PageDown' });
      await waitFor(() => expect(subtitle()).toBe('Part II'));
      expect(screen.getByRole('slider').getAttribute('aria-valuetext')).toMatch(/^Line \d+ of/);
    });

    it('goes to a line or a percentage from the Go To box, and gives the page the keyboard', async () => {
      await open();
      const input = screen.getByTestId('go-to-input');
      expect(input).toHaveAccessibleName('Go to line or percentage');

      fireEvent.keyDown(window, { key: 'g', code: 'KeyG', altKey: true, ctrlKey: true });
      expect(input).toHaveFocus();

      fireEvent.change(input, { target: { value: '40' } });
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(scroller().scrollTop).toBe(39 * ROW_PX));
      expect(scroller()).toHaveFocus();
      expect(input).toHaveValue('');
      expect(await screen.findByTestId('reader-back-chip')).toHaveTextContent('Back to line 1');

      // A line past the end is refused, and the box keeps the keyboard to fix it.
      input.focus();
      fireEvent.change(input, { target: { value: '9999' } });
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(input).toHaveFocus();
      expect(scroller().scrollTop).toBe(39 * ROW_PX);

      // Esc leaves without going anywhere.
      fireEvent.keyDown(input, { key: 'Escape', code: 'Escape' });
      expect(scroller()).toHaveFocus();
      expect(input).toHaveValue('');
      expect(scroller().scrollTop).toBe(39 * ROW_PX);

      // A percentage is of the file's bytes, as the footer counts it.
      input.focus();
      fireEvent.change(input, { target: { value: '100%' } });
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(subtitle()).toBe('第四章 归来'));
      input.focus();
      fireEvent.change(input, { target: { value: '0 %' } });
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(scroller().scrollTop).toBe(0));
    });

    /** A file whose last two chapters share the last page, laid out with a clamped offset. */
    const openShortEnding = async () => {
      const short = (chapter: string) =>
        Array.from({ length: 3 }, (_, line) => `${chapter} line ${line + 1}.`);
      const tail = [
        'Chapter 1',
        ...filler('One'),
        '',
        'Chapter 2',
        ...filler('Two'),
        '',
        'Epilogue',
        ...short('Epilogue'),
        '',
        'Afterword',
        ...short('Afterword'),
      ];
      // Lay the file out as a browser would: the offset clamps where the text ends.
      const maxTop = tail.length * ROW_PX - VIEWPORT_PX;
      vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(tail.length * ROW_PX);
      Element.prototype.scrollTo = function (this: Element, options) {
        this.scrollTop = Math.min(Math.max((options as ScrollToOptions).top ?? 0, 0), maxTop);
        this.dispatchEvent(new Event('scroll'));
      };
      const { store, documentId } = await setup(new TextEncoder().encode(tail.join('\n')));
      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('One prose line 1 goes on.');
      await waitFor(() => expect(screen.getAllByTestId('progress-scrubber-tick')).toHaveLength(3));

      return { tail, maxTop };
    };

    it('steps back from the end even when the last chapters fit on one page', async () => {
      const { tail, maxTop } = await openShortEnding();
      // At the very end the last chapter is the one being read, though it never reaches the top.
      scrollTo(maxTop);
      await waitFor(() => expect(subtitle()).toBe('Afterword'));
      // The Epilogue is on the same page, so going to it cannot move the view.
      fireEvent.keyDown(scroller(), { key: 'ArrowUp', code: 'ArrowUp', altKey: true });
      await waitFor(() => expect(subtitle()).toBe('Epilogue'));
      expect(scroller().scrollTop).toBe(maxTop);
      fireEvent.keyDown(scroller(), { key: 'ArrowUp', code: 'ArrowUp', altKey: true });
      await waitFor(() => expect(subtitle()).toBe('Chapter 2'));
      expect(scroller().scrollTop).toBe(tail.indexOf('Chapter 2') * ROW_PX);

      // Contents can pick the Epilogue at the end too, and scrolling by hand lets go of it.
      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      fireEvent.click(screen.getByRole('treeitem', { name: 'Epilogue' }));
      await waitFor(() => expect(subtitle()).toBe('Epilogue'));
      expect(screen.getByRole('treeitem', { name: 'Epilogue' })).toHaveAttribute(
        'aria-current',
        'location',
      );
      fireEvent.wheel(scroller());
      scrollTo(maxTop - 1);
      scrollTo(maxTop);
      await waitFor(() => expect(subtitle()).toBe('Afterword'));
    });

    it("lets go of a jump's row on Back and Forward, even where the offset cannot move", async () => {
      const { maxTop } = await openShortEnding();
      scrollTo(maxTop);
      const topLine = Math.floor(maxTop / ROW_PX) + 1;
      await waitFor(() => expect(subtitle()).toBe('Afterword'));
      const slider = () => screen.getByRole('slider').getAttribute('aria-valuetext') ?? '';
      expect(slider()).toMatch(new RegExp(`^Line ${topLine} of`));

      // The Epilogue is on this page: the jump pins it, though nothing scrolls.
      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      fireEvent.click(screen.getByRole('treeitem', { name: 'Epilogue' }));
      await waitFor(() => expect(subtitle()).toBe('Epilogue'));
      expect(screen.getByTestId('reader-back-chip')).toHaveTextContent(`Back to line ${topLine}`);

      // Back (the chip sits outside the page, so no press on the page lets go first).
      fireEvent.click(screen.getByRole('button', { name: 'Return to previous location' }));
      await waitFor(() => expect(subtitle()).toBe('Afterword'));
      expect(slider()).toMatch(new RegExp(`^Line ${topLine} of`));
      expect(scroller().scrollTop).toBe(maxTop);

      // Forward returns to the same offset; it does not leave a row pinned either.
      fireEvent.click(screen.getByRole('treeitem', { name: 'Epilogue' }));
      await waitFor(() => expect(subtitle()).toBe('Epilogue'));
      fireEvent.keyDown(window, { key: '[', code: 'BracketLeft', ctrlKey: true });
      await waitFor(() => expect(subtitle()).toBe('Afterword'));
      fireEvent.keyDown(window, { key: ']', code: 'BracketRight', ctrlKey: true });
      expect(slider()).toMatch(new RegExp(`^Line ${topLine} of`));
      expect(subtitle()).toBe('Afterword');
    });

    it('offers no way back from a jump to where the reader already is', async () => {
      await open();
      const input = screen.getByTestId('go-to-input');
      input.focus();
      fireEvent.change(input, { target: { value: '1' } });
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
      expect(scroller()).toHaveFocus();
      expect(screen.queryByTestId('reader-back-chip')).toBeNull();

      // Contents on the chapter already shown keeps the way back to where the jump began.
      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      fireEvent.click(screen.getByRole('treeitem', { name: 'Chapter 2' }));
      await waitFor(() => expect(scroller().scrollTop).toBe(rowOf('Chapter 2') * ROW_PX));
      expect(await screen.findByTestId('reader-back-chip')).toHaveTextContent('Back to line 1');
      fireEvent.click(screen.getByRole('treeitem', { name: 'Chapter 2' }));
      expect(screen.getByTestId('reader-back-chip')).toHaveTextContent('Back to line 1');
      // One step back is the start, not Chapter 2 again.
      fireEvent.click(screen.getByRole('button', { name: 'Return to previous location' }));
      expect(scroller().scrollTop).toBe(0);
    });

    it('marks no tick for a heading on the first line, after a BOM too', async () => {
      const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
      const body = new TextEncoder().encode(
        ['Chapter 1', ...filler('One'), '', 'Chapter 2', ...filler('Two')].join('\n'),
      );
      const { store, documentId } = await setup(new Uint8Array([...bom, ...body]));
      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('One prose line 1 goes on.');
      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      await screen.findByRole('treeitem', { name: 'Chapter 2' });
      expect(screen.getByRole('treeitem', { name: 'Chapter 1' })).toBeInTheDocument();
      expect(screen.getAllByTestId('progress-scrubber-tick')).toHaveLength(1);
    });

    it('keeps Home and End on the file edges when it has no headings', async () => {
      const { store, documentId } = await setup(new TextEncoder().encode(filler('x').join('\n')));
      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('x prose line 1 goes on.');
      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      expect(
        await screen.findByText('No chapter headings found in this file.'),
      ).toBeInTheDocument();
      expect(screen.queryAllByTestId('progress-scrubber-tick')).toHaveLength(0);
      fireEvent.keyDown(scroller(), { key: 'End', code: 'End' });
      expect(scroller().scrollTop).toBe(ROW_PX * 10_000);
    });
  });

  describe('continuous scroll paging, fade transitions, and gesture isolation (#103, #106, #107)', () => {
    const sampleLines = Array.from(
      { length: 120 },
      (_, index) => `Line ${index + 1} of the plain text book.`,
    );
    const sampleBytes = new TextEncoder().encode(sampleLines.join('\n'));

    it('uses fade-only transitions without slide or curl DOM regardless of paginated pageTransition', async () => {
      for (const pageTransition of ['slide', 'curl', 'stack', 'fade'] as const) {
        const { store, documentId } = await setup(sampleBytes);
        await store.getState().updateReadingPreferences({
          pageTransition,
          scrollPageTransition: null,
        });
        const view = render(<Harness store={store} documentId={documentId} />);
        await segmentWith('Line 1 of the plain text book.');

        expect(screen.queryByTestId('txt-curl-host')).toBeNull();
        expect(screen.queryByTestId('page-turn-shadow')).toBeNull();

        const scroll = scroller();
        Object.defineProperty(scroll, 'scrollHeight', { value: 3000, configurable: true });
        const { animate } = attachFadeSpy();
        vi.spyOn(screen.getByRole('document'), 'getBoundingClientRect').mockReturnValue(
          new DOMRect(0, 0, 800, VIEWPORT_PX),
        );

        fireEvent.click(screen.getByRole('button', { name: 'Next Page' }));
        expect(scroll.scrollTop).toBe(FALLBACK_STEP_PX);
        expect(animate).toHaveBeenCalledTimes(1);
        expect(animate.mock.calls[0]?.[0]).toEqual([{ opacity: 0.2 }, { opacity: 1 }]);
        expect(animate.mock.calls[0]?.[1]).toMatchObject({ duration: 200 });
        expect(animate.mock.calls[0]?.[1]?.fill).toBeUndefined();
        expect(animate.mock.results[0]?.value.id).toBe(PAGE_TURN_ANIMATION_ID);

        fireEvent.keyDown(scroll, { key: 'ArrowRight', code: 'ArrowRight' });
        expect(scroll.scrollTop).toBe(FALLBACK_STEP_PX * 2);
        expect(animate).toHaveBeenCalledTimes(2);

        fireEvent.keyDown(screen.getByTestId('progress-scrubber'), {
          key: 'ArrowLeft',
          code: 'ArrowLeft',
        });
        expect(scroll.scrollTop).toBe(FALLBACK_STEP_PX);
        expect(animate).toHaveBeenCalledTimes(3);

        fireEvent.click(scroll, { clientX: 10, clientY: 100, button: 0, detail: 1 });
        expect(scroll.scrollTop).toBe(0);
        expect(animate).toHaveBeenCalledTimes(4);

        view.unmount();
      }
    });

    it('preserves paginated pageTransition while toggling scrollPageTransition in the appearance menu', async () => {
      const { store, documentId } = await setup(sampleBytes);
      await store.getState().updateReadingPreferences({
        pageTransition: 'curl',
        scrollPageTransition: null,
      });
      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('Line 1 of the plain text book.');

      const scroll = scroller();
      Object.defineProperty(scroll, 'scrollHeight', { value: 3000, configurable: true });
      vi.spyOn(screen.getByRole('document'), 'getBoundingClientRect').mockReturnValue(
        new DOMRect(0, 0, 800, VIEWPORT_PX),
      );
      const { animate } = attachFadeSpy();

      fireEvent.click(screen.getByRole('button', { name: 'Reading appearance' }));
      fireEvent.click(screen.getByRole('button', { name: 'Customize' }));
      const turnGroup = within(screen.getByRole('radiogroup', { name: 'Page turn' }));
      expect(turnGroup.getAllByRole('radio').map((radio) => radio.textContent)).toEqual([
        'None',
        'Fade',
      ]);
      expect(turnGroup.getByRole('radio', { name: 'Fade' })).toHaveAttribute(
        'aria-checked',
        'true',
      );

      // Switching TXT to None sets scrollPageTransition without touching pageTransition='curl'.
      fireEvent.click(turnGroup.getByRole('radio', { name: 'None' }));
      await waitFor(() =>
        expect(store.getState().readingPreferences.scrollPageTransition).toBe('none'),
      );
      expect(store.getState().readingPreferences.pageTransition).toBe('curl');

      fireEvent.click(screen.getByRole('button', { name: 'Next Page' }));
      expect(scroll.scrollTop).toBe(FALLBACK_STEP_PX);
      expect(animate).not.toHaveBeenCalled();

      // Switching back to Fade restores fade animations while still keeping pageTransition='curl'.
      fireEvent.click(turnGroup.getByRole('radio', { name: 'Fade' }));
      await waitFor(() =>
        expect(store.getState().readingPreferences.scrollPageTransition).toBe('fade'),
      );
      expect(store.getState().readingPreferences.pageTransition).toBe('curl');

      fireEvent.click(screen.getByRole('button', { name: 'Previous Page' }));
      expect(scroll.scrollTop).toBe(0);
      expect(animate).toHaveBeenCalledTimes(1);
    });

    it('honors pre-existing pageTransition="none" when scrollPageTransition is null', async () => {
      const { store, documentId } = await setup(sampleBytes);
      await store.getState().updateReadingPreferences({
        pageTransition: 'none',
        scrollPageTransition: null,
      });
      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('Line 1 of the plain text book.');

      const scroll = scroller();
      Object.defineProperty(scroll, 'scrollHeight', { value: 3000, configurable: true });
      vi.spyOn(screen.getByRole('document'), 'getBoundingClientRect').mockReturnValue(
        new DOMRect(0, 0, 800, VIEWPORT_PX),
      );
      const { animate } = attachFadeSpy();

      fireEvent.click(screen.getByRole('button', { name: 'Next Page' }));
      expect(scroll.scrollTop).toBe(FALLBACK_STEP_PX);
      expect(animate).not.toHaveBeenCalled();
    });

    it('steps with reading-continuity overlap for partially obscured bottom and top lines', async () => {
      const { store, documentId } = await setup(sampleBytes);
      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('Line 1 of the plain text book.');

      const scroll = scroller();
      Object.defineProperty(scroll, 'scrollHeight', { value: 3000, configurable: true });
      vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(
        new DOMRect(0, 20, 800, VIEWPORT_PX),
      );

      const originalGetClientRects = Range.prototype.getClientRects;
      Range.prototype.getClientRects = function (this: Range) {
        const text = this.startContainer.nodeValue ?? '';
        if (text.includes('Line 1 ')) {
          return [new DOMRect(40, 20 + 24, 300, 24)] as unknown as DOMRectList;
        }
        if (text.includes('Line 15 ')) {
          // Bottom-straddling line inside 400px viewport (viewport y = 386..410, height = 24).
          return [new DOMRect(40, 20 + 386, 300, 24)] as unknown as DOMRectList;
        }
        if (text.includes('Line 39 ')) {
          // Top-straddling line when scrolled to 1000px (viewport y = -10..14, height = 24).
          return [new DOMRect(40, 20 - 10, 300, 24)] as unknown as DOMRectList;
        }
        return [] as unknown as DOMRectList;
      };

      try {
        // Forward from scrollTop=0: straddling line at y=386 moves to y=24 -> step = 386 - 24 = 362.
        fireEvent.click(screen.getByRole('button', { name: 'Next Page' }));
        expect(scroll.scrollTop).toBe(362);

        // Backward from scrollTop=1000: top-straddling line bottom=14 moves to 400-24=376 -> step=362.
        scrollTo(1000);
        await segmentWith('Line 39 ');
        fireEvent.click(screen.getByRole('button', { name: 'Previous Page' }));
        expect(scroll.scrollTop).toBe(1000 - 362);
      } finally {
        Range.prototype.getClientRects = originalGetClientRects;
      }
    });

    it('does not scroll or animate at document boundaries or when the file fits on one screen', async () => {
      const { store, documentId } = await setup(sampleBytes);
      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('Line 1 of the plain text book.');

      const scroll = scroller();
      Object.defineProperty(scroll, 'scrollHeight', { value: 3000, configurable: true });
      vi.spyOn(screen.getByRole('document'), 'getBoundingClientRect').mockReturnValue(
        new DOMRect(0, 0, 800, VIEWPORT_PX),
      );
      const { animate } = attachFadeSpy();
      const maxTop = 3000 - VIEWPORT_PX;

      // Within 1px of top boundary: Previous Page is a no-op.
      scrollTo(0);
      fireEvent.click(screen.getByRole('button', { name: 'Previous Page' }));
      scrollTo(1);
      fireEvent.click(screen.getByRole('button', { name: 'Previous Page' }));
      expect(scroll.scrollTop).toBe(1);
      expect(animate).not.toHaveBeenCalled();

      // Within 1px of bottom boundary: Next Page is a no-op.
      scrollTo(maxTop - 1);
      fireEvent.click(screen.getByRole('button', { name: 'Next Page' }));
      scrollTo(maxTop);
      fireEvent.click(screen.getByRole('button', { name: 'Next Page' }));
      expect(scroll.scrollTop).toBe(maxTop);
      expect(animate).not.toHaveBeenCalled();

      // Non-scrollable document (scrollHeight <= clientHeight): neither direction animates.
      Object.defineProperty(scroll, 'scrollHeight', { value: VIEWPORT_PX, configurable: true });
      scrollTo(0);
      fireEvent.click(screen.getByRole('button', { name: 'Next Page' }));
      fireEvent.click(screen.getByRole('button', { name: 'Previous Page' }));
      expect(scroll.scrollTop).toBe(0);
      expect(animate).not.toHaveBeenCalled();
    });

    it('moves synchronously without calling animate when prefers-reduced-motion is enabled', async () => {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query.includes('reduce'),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
      try {
        const { store, documentId } = await setup(sampleBytes);
        await store.getState().updateReadingPreferences({ scrollPageTransition: 'fade' });
        render(<Harness store={store} documentId={documentId} />);
        await segmentWith('Line 1 of the plain text book.');

        const scroll = scroller();
        Object.defineProperty(scroll, 'scrollHeight', { value: 3000, configurable: true });
        const { animate } = attachFadeSpy();

        fireEvent.click(screen.getByRole('button', { name: 'Next Page' }));
        expect(scroll.scrollTop).toBe(FALLBACK_STEP_PX);
        expect(animate).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('keeps non-page-turn jumps instant without fade and cancels any in-flight fade', async () => {
      const chaptered = [
        'Chapter 1',
        ...Array.from({ length: 40 }, (_, i) => `One line ${i + 1}.`),
        'Chapter 2',
        ...Array.from({ length: 40 }, (_, i) => `Two line ${i + 1}.`),
      ].join('\n');
      const { store, documentId } = await setup(new TextEncoder().encode(chaptered));
      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('One line 1.');
      await waitFor(() => expect(screen.getAllByTestId('progress-scrubber-tick')).toHaveLength(1));

      const scroll = scroller();
      const { animate, active } = attachFadeSpy();

      // Page turn starts a fade.
      fireEvent.click(screen.getByRole('button', { name: 'Next Page' }));
      expect(animate).toHaveBeenCalledTimes(1);
      expect(active).toHaveLength(1);

      // TOC jump cancels the active fade and does not trigger another animation.
      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      fireEvent.click(screen.getByRole('treeitem', { name: 'Chapter 2' }));
      expect(animate).toHaveBeenCalledTimes(1);
      expect(active).toHaveLength(0);

      // Back, GoTo, Home/End, and Search never call animate.
      fireEvent.click(screen.getByRole('button', { name: 'Return to previous location' }));
      const goToInput = screen.getByTestId('go-to-input');
      fireEvent.change(goToInput, { target: { value: '20' } });
      fireEvent.keyDown(goToInput, { key: 'Enter', code: 'Enter' });
      fireEvent.keyDown(scroll, { key: 'End', code: 'End' });
      fireEvent.keyDown(scroll, { key: 'Home', code: 'Home' });
      expect(animate).toHaveBeenCalledTimes(1);

      // Switching transition to 'none' mid-fade cancels the in-flight fade on the next turn.
      fireEvent.click(screen.getByRole('button', { name: 'Next Page' }));
      expect(animate).toHaveBeenCalledTimes(2);
      expect(active).toHaveLength(1);
      await store.getState().updateReadingPreferences({ scrollPageTransition: 'none' });
      fireEvent.click(screen.getByRole('button', { name: 'Next Page' }));
      expect(animate).toHaveBeenCalledTimes(2);
      expect(active).toHaveLength(0);
    });

    it('leaves vertical wheel scrolling native (#106) and preserves horizontal overflow without scrubbing (#103)', async () => {
      const { store, documentId } = await setup(sampleBytes);
      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('Line 1 of the plain text book.');

      const scroll = scroller();
      Object.defineProperty(scroll, 'scrollHeight', { value: 3000, configurable: true });
      vi.spyOn(screen.getByRole('document'), 'getBoundingClientRect').mockReturnValue(
        new DOMRect(0, 0, 800, VIEWPORT_PX),
      );
      const { animate } = attachFadeSpy();

      // Vertical wheel notches and trackpad scroll never trigger page turns or preventDefault.
      for (const init of [
        { deltaX: 0, deltaY: 120, deltaMode: 0 },
        { deltaX: 0, deltaY: -120, deltaMode: 0 },
        { deltaX: 0, deltaY: 3, deltaMode: 1 },
        { deltaX: 0, deltaY: 20, deltaMode: 0 },
        { deltaX: 0, deltaY: 20, deltaMode: 0 },
      ]) {
        const event = new WheelEvent('wheel', { ...init, bubbles: true, cancelable: true });
        act(() => void scroll.dispatchEvent(event));
        expect(event.defaultPrevented).toBe(false);
      }
      expect(scroll.scrollTop).toBe(0);
      expect(animate).not.toHaveBeenCalled();

      // Horizontal overflow (e.g. long unwrapped lines / narrow pane) keeps native horizontal scroll.
      Object.defineProperty(scroll, 'scrollWidth', { value: 1200, configurable: true });
      for (const init of [
        { deltaX: 120, deltaY: 0, deltaMode: 0 },
        { deltaX: 25, deltaY: 0, deltaMode: 0 },
      ]) {
        const event = new WheelEvent('wheel', { ...init, bubbles: true, cancelable: true });
        act(() => void scroll.dispatchEvent(event));
        expect(event.defaultPrevented).toBe(false);
      }
      expect(scroll.scrollTop).toBe(0);
      expect(animate).not.toHaveBeenCalled();

      // Without horizontal overflow, intermediate horizontal trackpad moves do not scrub scrollTop,
      // and a discrete horizontal notch steps one page with fade (gated by canTurn at boundaries).
      Object.defineProperty(scroll, 'scrollWidth', { value: 800, configurable: true });
      vi.useFakeTimers();
      try {
        const swipeMove = new WheelEvent('wheel', {
          deltaX: 20,
          deltaY: 0,
          deltaMode: 0,
          bubbles: true,
          cancelable: true,
        });
        act(() => void scroll.dispatchEvent(swipeMove));
        expect(swipeMove.defaultPrevented).toBe(true);
        expect(scroll.scrollTop).toBe(0);
        expect(animate).not.toHaveBeenCalled();

        // Wait out idle without reaching commit threshold, then test discrete notch vs boundary.
        act(() => void vi.advanceTimersByTime(120));
        expect(scroll.scrollTop).toBe(0);

        const notchNext = new WheelEvent('wheel', {
          deltaX: 120,
          deltaY: 0,
          deltaMode: 0,
          bubbles: true,
          cancelable: true,
        });
        act(() => void scroll.dispatchEvent(notchNext));
        expect(scroll.scrollTop).toBe(FALLBACK_STEP_PX);
        expect(animate).toHaveBeenCalledTimes(1);

        // At top boundary, backward discrete notch does not turn or animate.
        scrollTo(0);
        const notchPrev = new WheelEvent('wheel', {
          deltaX: -120,
          deltaY: 0,
          deltaMode: 0,
          bubbles: true,
          cancelable: true,
        });
        act(() => void scroll.dispatchEvent(notchPrev));
        expect(scroll.scrollTop).toBe(0);
        expect(animate).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('turns on rapid consecutive blank-area and chevron clicks (#107) while respecting selection and boundaries', async () => {
      const { store, documentId } = await setup(sampleBytes);
      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('Line 1 of the plain text book.');

      const scroll = scroller();
      Object.defineProperty(scroll, 'scrollHeight', { value: 3000, configurable: true });
      vi.spyOn(screen.getByRole('document'), 'getBoundingClientRect').mockReturnValue(
        new DOMRect(0, 0, 800, VIEWPORT_PX),
      );
      const { animate, active } = attachFadeSpy();

      // Rapid consecutive right-margin clicks (detail 1 -> 2 -> 3) turn 3 pages and restart fade.
      for (const detail of [1, 2, 3]) {
        fireEvent.pointerDown(scroll, { clientX: 790, clientY: 100, button: 0 });
        fireEvent.click(scroll, { clientX: 790, clientY: 100, button: 0, detail });
      }
      expect(scroll.scrollTop).toBe(FALLBACK_STEP_PX * 3);
      expect(animate).toHaveBeenCalledTimes(3);
      expect(active).toHaveLength(1);

      // Rapid consecutive left-margin clicks return cleanly to 0; extra click at 0 does not animate.
      for (const detail of [1, 2, 3, 4]) {
        fireEvent.pointerDown(scroll, { clientX: 10, clientY: 100, button: 0 });
        fireEvent.click(scroll, { clientX: 10, clientY: 100, button: 0, detail });
      }
      expect(scroll.scrollTop).toBe(0);
      expect(animate).toHaveBeenCalledTimes(6);

      // Rapid chevron clicks step cleanly and clamp at end without extra boundary animation.
      const nextBtn = screen.getByRole('button', { name: 'Next Page' });
      const prevBtn = screen.getByRole('button', { name: 'Previous Page' });
      fireEvent.click(nextBtn, { detail: 1 });
      fireEvent.click(nextBtn, { detail: 2 });
      fireEvent.click(prevBtn, { detail: 1 });
      expect(scroll.scrollTop).toBe(FALLBACK_STEP_PX);
      expect(animate).toHaveBeenCalledTimes(9);

      // Click 1 while text is selected dismisses without turning; Click 2 after clearing turns once.
      scrollTo(0);
      await selectText('Line 1 of the plain text book.');
      fireEvent.pointerDown(scroll, { clientX: 790, clientY: 100, button: 0 });
      clearSelection();
      fireEvent.click(scroll, { clientX: 790, clientY: 100, button: 0, detail: 1 });
      expect(scroll.scrollTop).toBe(0);
      expect(animate).toHaveBeenCalledTimes(9);

      fireEvent.pointerDown(scroll, { clientX: 790, clientY: 100, button: 0 });
      fireEvent.click(scroll, { clientX: 790, clientY: 100, button: 0, detail: 2 });
      expect(scroll.scrollTop).toBe(FALLBACK_STEP_PX);
      expect(animate).toHaveBeenCalledTimes(10);
    });

    it('preserves double-click text selection on highlighted words and body text without opening edit popover or turning (#107)', async () => {
      const { store, documentId } = await setup(documentFixture('sample.txt'));
      render(<Harness store={store} documentId={documentId} />);
      const scroll = scroller();
      vi.spyOn(screen.getByRole('document'), 'getBoundingClientRect').mockReturnValue(
        new DOMRect(0, 0, 800, VIEWPORT_PX),
      );

      // Highlight "quick brown fox" and clear the selection.
      await selectText('quick brown fox');
      const createPopover = await screen.findByTestId('selection-popover');
      fireEvent.click(within(createPopover).getByTestId('popover-color-yellow'));
      await waitFor(() => expect(store.getState().annotations).toHaveLength(1));
      clearSelection();

      const painted = await segmentWith('quick brown fox');
      expect(painted).toHaveAttribute('data-annotation-id');

      // Double-clicking a highlighted word (detail: 2) must NOT open the highlight edit popover or turn.
      fireEvent.click(painted, { button: 0, detail: 2 });
      expect(screen.queryByTestId('selection-popover')).toBeNull();
      expect(scroll.scrollTop).toBe(0);

      // Full realistic double-click over the highlight (click 1 -> pointerDown 2 + word selection -> click 2)
      // leaves selection active instead of opening edit mode.
      fireEvent.pointerDown(painted, { button: 0 });
      fireEvent.click(painted, { button: 0, detail: 1 });
      expect(await screen.findByTestId('selection-popover')).toHaveAttribute(
        'data-popover-mode',
        'edit',
      );
      fireEvent.pointerDown(painted, { button: 0 });
      await selectText('quick');
      fireEvent.click(painted, { button: 0, detail: 2 });
      fireEvent.pointerUp(window, { button: 0 });
      const selectionPopover = await screen.findByTestId('selection-popover');
      expect(selectionPopover).toHaveAttribute('data-popover-mode', 'create');
      expect(scroll.scrollTop).toBe(0);
      clearSelection();

      // Double-clicking body text glyphs inside the 12% edge zone never turns the page.
      const textNode = painted.firstChild as Text;
      const docWithCaret = document as Document & {
        caretRangeFromPoint?: (x: number, y: number) => Range | null;
      };
      const originalCaretRange = docWithCaret.caretRangeFromPoint;
      const originalGetClientRects = Range.prototype.getClientRects;
      docWithCaret.caretRangeFromPoint = () => {
        const range = document.createRange();
        range.setStart(textNode, 0);
        return range;
      };
      Range.prototype.getClientRects = () =>
        [new DOMRect(770, 90, 40, 20)] as unknown as DOMRectList;
      try {
        fireEvent.pointerDown(painted, { clientX: 790, clientY: 100, button: 0 });
        fireEvent.click(painted, { clientX: 790, clientY: 100, button: 0, detail: 1 });
        fireEvent.pointerDown(painted, { clientX: 790, clientY: 100, button: 0 });
        fireEvent.click(painted, { clientX: 790, clientY: 100, button: 0, detail: 2 });
        expect(scroll.scrollTop).toBe(0);
      } finally {
        docWithCaret.caretRangeFromPoint = originalCaretRange;
        Range.prototype.getClientRects = originalGetClientRects;
      }
    });
  });

  describe('hostile anchor recovery (T-38)', () => {
    it('falls back cleanly to the start when lastCursorAnchor.startByteOffset is past EOF', async () => {
      const text = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} content`).join('\n');
      const { store, documentId } = await setup(new TextEncoder().encode(text), 64);

      const hostileAnchor: TxtAnchor = {
        format: 'txt',
        startByteOffset: 999_999,
        endByteOffset: 1_000_010,
        lineIndex: 9999,
      };
      store.setState((state) => ({
        documents: state.documents.map((doc) =>
          doc.id === documentId ? { ...doc, lastCursorAnchor: hostileAnchor } : doc,
        ),
      }));

      render(<Harness store={store} documentId={documentId} />);
      await segmentWith('Line 1 content');
      expect(scroller().scrollTop).toBe(0);

      // Once streaming completes, restored.current is set so subsequent scrolling reports valid cursors.
      vi.useFakeTimers();
      try {
        scroller().scrollTop = ROW_PX * 10;
        fireEvent.scroll(scroller());
        act(() => {
          vi.advanceTimersByTime(500);
        });
      } finally {
        vi.useRealTimers();
      }
      const updatedAnchor = store
        .getState()
        .documents.find((d) => d.id === documentId)?.lastCursorAnchor;
      expect(updatedAnchor?.format).toBe('txt');
      if (updatedAnchor?.format === 'txt') {
        expect(updatedAnchor.startByteOffset).toBeLessThan(text.length);
      }
    });
  });

  describe('selection locationLabel (#125)', () => {
    it('publishes Line N for plain text and Chapter · Line N when under a heading', async () => {
      const plain = new TextEncoder().encode('First line\nSecond line\nThird line\n');
      const first = await setup(plain);
      const view1 = render(<Harness store={first.store} documentId={first.documentId} />);
      await selectText('Second line');
      expect(first.store.getState().selection?.locationLabel).toBe('Line 2');
      await act(() => first.store.getState().excerptSelection());
      expect(first.store.getState().annotations[0]?.locationLabel).toBe('Line 2');
      view1.unmount();

      const chaptered = new TextEncoder().encode(
        'Chapter 1: Arrival\n\nArrival line 01\nArrival line 02\n\nChapter 2: Departure\n\nDeparture line 01\n',
      );
      const second = await setup(chaptered);
      render(<Harness store={second.store} documentId={second.documentId} />);
      await selectText('Arrival line 01');
      expect(second.store.getState().selection?.locationLabel).toBe('Chapter 1: Arrival · Line 3');
      await act(() => second.store.getState().excerptSelection());
      expect(second.store.getState().annotations[0]?.locationLabel).toBe(
        'Chapter 1: Arrival · Line 3',
      );
    });
  });

  describe('anchor drift protection and recovery (#181)', () => {
    it('never paints shifted highlights after a content-changing relink, lists them for review, guards jumps, re-anchors to new byte offsets, and restores on relink back', async () => {
      const originalText = [
        'Header stays fixed.',
        '',
        'The quick brown fox jumps over the lazy dog.',
        'Pack my box with five dozen liquor jugs.',
        '',
      ].join('\n');
      const updatedText = [
        'Header stays fixed.',
        '',
        'Preface: this line was added after the highlights were made.',
        'The quick brown fox jumps over the lazy dog.',
        'Pack my box with five dozen liquor jugs.',
        '',
      ].join('\n');
      const originalBytes = new TextEncoder().encode(originalText);
      const updatedBytes = new TextEncoder().encode(updatedText);
      let activeBytes = originalBytes;

      const backend = createMemoryBackend({
        library: { '/books/notes.txt': async () => activeBytes },
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;

      const view = render(<Harness store={store} documentId={documentId} />);
      await segmentWith('Header stays fixed.');

      // 1. Highlight line 1 (will stay in place) and excerpt line 3 (will shift), plus bookmark line 3.
      await selectText('Header stays fixed.');
      await act(() => store.getState().createAnnotationFromSelection());
      await selectText('The quick brown fox jumps over the lazy dog.');
      await act(() => store.getState().excerptSelection());
      const shiftedAnn = store
        .getState()
        .annotations.find((a) => a.excerptText === 'The quick brown fox jumps over the lazy dog.')!;
      const cardNodeId = store.getState().nodes[0]!.id;

      await act(() =>
        store
          .getState()
          .addBookmark(
            documentId,
            shiftedAnn.anchor,
            'Line 3 · The quick brown fox jumps over the lazy dog.',
          ),
      );

      // Both highlights paint cleanly on the original file.
      await waitFor(() => {
        const paintedTexts = [...scroller().querySelectorAll('[data-annotation-id]')].map(
          (el) => el.textContent,
        );
        expect(paintedTexts).toContain('Header stays fixed.');
        expect(paintedTexts).toContain('The quick brown fox jumps over the lazy dog.');
      });

      // 2. Mutate the file bytes and relink in place (`Use updated file`).
      activeBytes = updatedBytes;
      const relinked = await act(() => store.getState().relinkDocument(documentId, true));
      expect(relinked?.contentChanged).toBe(true);

      // Remount the viewer as ReaderPane does when `relinkedNonce` increments.
      view.rerender(<Harness key="relinked-1" store={store} documentId={documentId} />);
      await segmentWith('Preface: this line was added after the highlights were made.');

      // Unchanged highlight still paints; shifted highlight does NOT paint wrong text.
      await waitFor(() => {
        const paintedTexts = [...scroller().querySelectorAll('[data-annotation-id]')].map(
          (el) => el.textContent,
        );
        expect(paintedTexts).toEqual(['Header stays fixed.']);
      });

      // Store received the verification report.
      await waitFor(() => {
        const report = store.getState().anchorVerificationByDocumentId[documentId];
        expect(report?.mismatchedAnnotationIds).toEqual([shiftedAnn.id]);
        expect(report?.mismatchedBookmarkIds).toHaveLength(1);
      });

      // Jump from the affected card explains why instead of landing on wrong text or pulsing.
      act(() => store.getState().jumpToNode(cardNodeId));
      expect(await screen.findByTestId('passage-changed-notice')).toHaveTextContent(
        /This passage changed/i,
      );
      expect(scroller().querySelector('.anchor-pulse')).toBeNull();

      // Open Highlights & Notes: shifted highlight is listed as Needs review with a re-anchor button.
      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      fireEvent.click(screen.getByTestId('navigator-tab-notes'));
      expect(await screen.findByTestId('annotations-needs-review-count')).toHaveTextContent(
        '1 needs review',
      );
      expect(screen.getByTestId('annotation-needs-review')).toHaveTextContent('Needs review');
      const reanchorBtn = await screen.findByTestId('annotation-reanchor-button');
      expect(reanchorBtn).toHaveTextContent('Found at Line 4 · Update highlight');

      // Bookmarks tab also lists and counts the shifted bookmark as Needs review.
      fireEvent.click(screen.getByTestId('navigator-tab-bookmarks'));
      expect(await screen.findByTestId('bookmarks-needs-review-count')).toHaveTextContent(
        '1 needs review',
      );
      expect(screen.getByTestId('bookmark-needs-review')).toHaveTextContent('Needs review');

      // 3. Click Update highlight -> re-anchors to exact new byte offsets and paints the exact passage.
      fireEvent.click(screen.getByTestId('navigator-tab-notes'));
      await act(async () => {
        fireEvent.click(screen.getByTestId('annotation-reanchor-button'));
      });
      await waitFor(() => {
        expect(screen.queryByTestId('annotation-needs-review')).not.toBeInTheDocument();
        const paintedTexts = [...scroller().querySelectorAll('[data-annotation-id]')].map(
          (el) => el.textContent,
        );
        expect(paintedTexts).toContain('The quick brown fox jumps over the lazy dog.');
      });
      const updatedAnn = store.getState().annotations.find((a) => a.id === shiftedAnn.id)!;
      expect(updatedAnn.anchor.format).toBe('txt');
      if (updatedAnn.anchor.format === 'txt') {
        expect(new TextDecoder().decode(sourceSlice(updatedBytes, updatedAnn.anchor))).toBe(
          'The quick brown fox jumps over the lazy dog.',
        );
      }

      // 4. Relinking back to the original file restores the untouched bookmark cleanly.
      activeBytes = originalBytes;
      await act(() => store.getState().relinkDocument(documentId, true));
      view.rerender(<Harness key="relinked-2" store={store} documentId={documentId} />);
      await segmentWith('Header stays fixed.');
      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      fireEvent.click(screen.getByTestId('navigator-tab-bookmarks'));
      await waitFor(() => {
        expect(screen.getByTestId('bookmark-item')).toBeInTheDocument();
        expect(screen.queryByTestId('bookmark-needs-review')).not.toBeInTheDocument();
      });
    });

    it('verifies unknown-provenance (pre-v21) highlights and bookmarks on A->B, unchanged A, and relink back to A', async () => {
      const bytesA = new TextEncoder().encode('alpha\nsecond line\n');
      const bytesB = new TextEncoder().encode('other\nsecond line\n');
      let activeBytes = bytesB;
      const backend = createMemoryBackend({
        library: { '/books/legacy.txt': async () => activeBytes },
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;
      const notebookId = store.getState().notebook!.id;

      // Simulate pre-v21 unknown-provenance records (`sourceFileHash: null`) loaded on a
      // document that was already relinked A -> B before migration 0021.
      const legacyAnnId = 'legacy-ann-1';
      const legacySnippetBmId = 'legacy-bm-snippet';
      const legacyPlainBmId = 'legacy-bm-plain';
      store.setState({
        annotations: [
          {
            id: legacyAnnId,
            documentId,
            notebookId,
            anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 5, lineIndex: 0 },
            excerptText: 'alpha',
            excerptImagePath: null,
            note: null,
            color: '#fde047',
            style: 'highlight',
            locationLabel: 'Line 1',
            sourceFileHash: null,
            createdAt: new Date().toISOString(),
          },
        ],
        bookmarks: [
          {
            id: legacySnippetBmId,
            documentId,
            anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 5, lineIndex: 0 },
            label: 'Line 1 · alpha',
            sourceFileHash: null,
            createdAt: new Date().toISOString(),
          },
          {
            id: legacyPlainBmId,
            documentId,
            anchor: { format: 'txt', startByteOffset: 6, endByteOffset: 17, lineIndex: 1 },
            label: 'Line 2',
            sourceFileHash: null,
            createdAt: new Date().toISOString(),
          },
        ],
      });

      const view = render(<Harness key="on-b" store={store} documentId={documentId} />);
      await segmentWith('other');

      // On B: legacy highlight (alpha vs other) and both legacy bookmarks are Needs review;
      // nothing paints over "other".
      await waitFor(() => {
        const report = store.getState().anchorVerificationByDocumentId[documentId];
        expect(report?.mismatchedAnnotationIds).toEqual([legacyAnnId]);
        expect(report?.mismatchedBookmarkIds).toEqual(
          expect.arrayContaining([legacySnippetBmId, legacyPlainBmId]),
        );
      });
      expect(scroller().querySelectorAll('[data-annotation-id]')).toHaveLength(0);

      // Relink back to A: legacy `sourceFileHash` stays `null`, text highlight and snippet
      // bookmark verify as matched on A, while plain "Line 2" bookmark without passage evidence
      // stays Needs review.
      activeBytes = bytesA;
      await act(() => store.getState().relinkDocument(documentId, true));
      expect(store.getState().annotations[0]?.sourceFileHash).toBeNull();
      expect(store.getState().bookmarks[0]?.sourceFileHash).toBeNull();

      view.rerender(<Harness key="back-on-a" store={store} documentId={documentId} />);
      await segmentWith('alpha');
      await waitFor(() => {
        const report = store.getState().anchorVerificationByDocumentId[documentId];
        expect(report?.matchedAnnotationIds).toEqual([legacyAnnId]);
        expect(report?.matchedBookmarkIds).toEqual([legacySnippetBmId]);
        expect(report?.mismatchedBookmarkIds).toEqual([legacyPlainBmId]);
      });
      await waitFor(() => {
        const paintedTexts = [...scroller().querySelectorAll('[data-annotation-id]')].map(
          (el) => el.textContent,
        );
        expect(paintedTexts).toEqual(['alpha']);
      });
    });

    it('requires explicit confirmation for non-exact folded matches, updates excerptText and card source, and survives reopen and card jump', async () => {
      const bytesA = new TextEncoder().encode('alpha\nsecond line\n');
      const bytesB = new TextEncoder().encode('Alpha\nsecond line\n');
      let activeBytes = bytesA;
      const backend = createMemoryBackend({
        library: { '/books/case.txt': async () => activeBytes },
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;

      const view = render(<Harness key="v1" store={store} documentId={documentId} />);
      await segmentWith('alpha');

      await selectText('alpha');
      await act(() => store.getState().excerptSelection());
      const ann = store.getState().annotations[0]!;
      const card = store.getState().cards[0]!;
      const cardNodeId = store.getState().nodes[0]!.id;
      await act(() =>
        store.getState().updateCard(card.id, {
          title: 'My Custom Card Title',
          markdownNotes: 'My custom notes',
          tags: null,
        }),
      );

      // Update file from "alpha" to "Alpha" and relink.
      activeBytes = bytesB;
      const relinked = await act(() => store.getState().relinkDocument(documentId, true));
      expect(relinked?.contentChanged).toBe(true);

      view.rerender(<Harness key="v2" store={store} documentId={documentId} />);
      await segmentWith('Alpha');

      // Does not paint "Alpha" automatically, and offers Review change (NOT direct Update highlight).
      await waitFor(() => {
        expect(scroller().querySelectorAll('[data-annotation-id]')).toHaveLength(0);
      });
      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      fireEvent.click(screen.getByTestId('navigator-tab-notes'));
      expect(screen.queryByTestId('annotation-reanchor-button')).not.toBeInTheDocument();
      const reviewBtn = await screen.findByTestId('annotation-reanchor-review-button');
      expect(reviewBtn).toHaveTextContent(/Similar match at Line 1 · Review change/);

      // Clicking Review change shows saved vs updated text; Cancel leaves saved excerpt untouched.
      fireEvent.click(reviewBtn);
      expect(screen.getByTestId('reanchor-saved-text')).toHaveTextContent('“alpha”');
      expect(screen.getByTestId('reanchor-candidate-text')).toHaveTextContent('“Alpha”');
      fireEvent.click(screen.getByTestId('annotation-reanchor-cancel-button'));
      expect(store.getState().annotations[0]?.excerptText).toBe('alpha');
      expect(screen.getByTestId('annotation-needs-review')).toBeInTheDocument();

      // Explicit confirmation updates excerptText to "Alpha", paints "Alpha", and keeps card title/notes.
      fireEvent.click(screen.getByTestId('annotation-reanchor-review-button'));
      await act(async () => {
        fireEvent.click(screen.getByTestId('annotation-reanchor-confirm-button'));
      });
      await waitFor(() => {
        const updated = store.getState().annotations[0]!;
        expect(updated.excerptText).toBe('Alpha');
        expect(updated.sourceFileHash).toBe(relinked!.document.fileHash);
        const paintedTexts = [...scroller().querySelectorAll('[data-annotation-id]')].map(
          (el) => el.textContent,
        );
        expect(paintedTexts).toEqual(['Alpha']);
      });
      const updatedCard = store.getState().cards.find((c) => c.id === card.id)!;
      expect(updatedCard.title).toBe('My Custom Card Title');
      expect(updatedCard.markdownNotes).toBe('My custom notes');
      view.unmount();

      // Reopen with a fresh store against the same backend: highlight paints "Alpha" cleanly and
      // jumping from the MindMap card lands on and pulses "Alpha".
      const reopenedStore = createStudySyncStore(backend);
      await reopenedStore.getState().initialize();
      const reopenedView = render(
        <Harness key="reopened" store={reopenedStore} documentId={documentId} />,
      );
      await segmentWith('Alpha');
      await waitFor(() => {
        const paintedTexts = [...scroller().querySelectorAll('[data-annotation-id]')].map(
          (el) => el.textContent,
        );
        expect(paintedTexts).toEqual(['Alpha']);
      });
      act(() => reopenedStore.getState().jumpToNode(cardNodeId, ann.id));
      await waitFor(() => {
        const pulsed = scroller().querySelector('.anchor-pulse');
        expect(pulsed?.textContent).toBe('Alpha');
      });
      reopenedView.unmount();
    });

    it('excludes needs-review bookmarks from toggle, avoids same-location overwrite, and restores original sourceFileHash on Undo', async () => {
      const bytesA = new TextEncoder().encode('alpha line\nsecond line\n');
      const bytesB = new TextEncoder().encode('beta line\nsecond line\n');
      let activeBytes = bytesA;
      const backend = createMemoryBackend({
        library: { '/books/bm-drift.txt': async () => activeBytes },
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;
      const hashA = store.getState().documents[0]!.fileHash;

      const view = render(<Harness key="bm-a" store={store} documentId={documentId} />);
      await segmentWith('alpha line');

      // Bookmark line 1 on file A.
      await act(async () => {
        fireEvent.click(screen.getByTestId('toggle-bookmark-button'));
      });
      await waitFor(() => {
        expect(store.getState().bookmarks).toHaveLength(1);
      });
      const bmA = store.getState().bookmarks[0]!;
      expect(bmA.sourceFileHash).toBe(hashA);

      // Update file to B and relink.
      activeBytes = bytesB;
      const relinked = await act(() => store.getState().relinkDocument(documentId, true));
      const hashB = relinked!.document.fileHash;
      view.rerender(<Harness key="bm-b" store={store} documentId={documentId} />);
      await segmentWith('beta line');

      // On B, line 1 has A's Needs review bookmark at offset 0: toolbar toggle must NOT be pressed!
      await waitFor(() => {
        const report = store.getState().anchorVerificationByDocumentId[documentId];
        expect(report?.mismatchedBookmarkIds).toEqual([bmA.id]);
      });
      expect(screen.getByTestId('toggle-bookmark-button')).toHaveAttribute('aria-pressed', 'false');

      // Clicking toggle creates a NEW bookmark for B at line 1 WITHOUT overwriting A's old bookmark!
      await act(async () => {
        fireEvent.click(screen.getByTestId('toggle-bookmark-button'));
      });
      await waitFor(() => {
        expect(store.getState().bookmarks).toHaveLength(2);
      });
      const bmB = store.getState().bookmarks.find((b) => b.id !== bmA.id)!;
      expect(bmB.sourceFileHash).toBe(hashB);
      expect(store.getState().bookmarks.find((b) => b.id === bmA.id)?.sourceFileHash).toBe(hashA);
      expect(screen.getByTestId('toggle-bookmark-button')).toHaveAttribute('aria-pressed', 'true');

      // Deleting A's Needs review bookmark and pressing Undo restores A's exact bookmark with hashA
      // (still Needs review on B, NEVER turned into a matched bookmark for B!).
      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      fireEvent.click(screen.getByTestId('navigator-tab-bookmarks'));
      const bmItems = await screen.findAllByTestId('bookmark-item');
      const itemA = bmItems.find((el) => el.textContent?.includes('alpha line'))!;
      await act(async () => {
        fireEvent.click(itemA.querySelector('[data-testid="bookmark-remove-button"]')!);
      });
      await waitFor(() => {
        expect(store.getState().bookmarks.some((b) => b.id === bmA.id)).toBe(false);
      });

      // Trigger Undo (Cmd+Z) in the reader: restores original bmA with hashA, still Needs review!
      await act(async () => {
        fireEvent.keyDown(window, { key: 'z', metaKey: true });
      });
      await waitFor(() => {
        const restored = store.getState().bookmarks.find((b) => b.id === bmA.id);
        expect(restored).toBeDefined();
        expect(restored?.sourceFileHash).toBe(hashA);
      });
      await waitFor(() => {
        const report = store.getState().anchorVerificationByDocumentId[documentId];
        expect(report?.mismatchedBookmarkIds).toEqual([bmA.id]);
        expect(screen.getAllByTestId('bookmark-needs-review')).toHaveLength(1);
      });

      // Relinking back to A restores A's bookmark as active/matched while B's becomes Needs review.
      activeBytes = bytesA;
      await act(() => store.getState().relinkDocument(documentId, true));
      view.rerender(<Harness key="bm-back-a" store={store} documentId={documentId} />);
      await segmentWith('alpha line');
      await waitFor(() => {
        const report = store.getState().anchorVerificationByDocumentId[documentId];
        expect(report?.mismatchedBookmarkIds).toEqual([bmB.id]);
        expect(screen.getByTestId('toggle-bookmark-button')).toHaveAttribute(
          'aria-pressed',
          'true',
        );
      });
    });

    it('waits for paused bookmark delete on immediate Undo, keeps undo retryable on failure/conflict, and preserves live same-version bookmarks (#181)', async () => {
      const bytesA = new TextEncoder().encode('alpha line\nsecond line\n');
      const bytesB = new TextEncoder().encode('beta line\nsecond line\n');
      let activeBytes = bytesA;
      const baseBackend = createMemoryBackend({
        library: { '/books/bm-undo-race.txt': async () => activeBytes },
      });

      let deleteGate: { attach: (fn: () => void) => void } | null = null;
      let failNextDelete = false;
      let failNextRestore = false;
      const backend = {
        ...baseBackend,
        async deleteBookmark(bookmarkId: string) {
          if (deleteGate) {
            const gate = deleteGate;
            deleteGate = null;
            await new Promise<void>((resolve) => gate.attach(resolve));
          }
          if (failNextDelete) {
            failNextDelete = false;
            throw { code: 'io', message: 'simulated bookmark delete failure' };
          }
          return baseBackend.deleteBookmark(bookmarkId);
        },
        async restoreBookmark(bookmarkId: string) {
          if (failNextRestore) {
            failNextRestore = false;
            throw { code: 'io', message: 'simulated bookmark restore failure' };
          }
          return baseBackend.restoreBookmark(bookmarkId);
        },
      };

      const makeGate = () => {
        let releaseFn: (() => void) | null = null;
        let enteredResolve!: () => void;
        const entered = new Promise<void>((resolve) => {
          enteredResolve = resolve;
        });
        return {
          gate: {
            attach(fn: () => void) {
              releaseFn = fn;
              enteredResolve();
            },
          },
          entered,
          release() {
            releaseFn?.();
          },
        };
      };

      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;
      const hashA = store.getState().documents[0]!.fileHash;

      const view = render(<Harness key="race-a" store={store} documentId={documentId} />);
      await segmentWith('alpha line');

      // Bookmark line 1 on file A, then relink to B and create a B bookmark at line 1 too.
      await act(async () => {
        fireEvent.click(screen.getByTestId('toggle-bookmark-button'));
      });
      await waitFor(() => expect(store.getState().bookmarks).toHaveLength(1));
      const bmA = store.getState().bookmarks[0]!;
      expect(bmA.sourceFileHash).toBe(hashA);

      activeBytes = bytesB;
      const relinked = await act(() => store.getState().relinkDocument(documentId, true));
      const hashB = relinked!.document.fileHash;
      view.rerender(<Harness key="race-b" store={store} documentId={documentId} />);
      await segmentWith('beta line');

      await act(async () => {
        fireEvent.click(screen.getByTestId('toggle-bookmark-button'));
      });
      await waitFor(() => expect(store.getState().bookmarks).toHaveLength(2));
      const bmB = store.getState().bookmarks.find((b) => b.id !== bmA.id)!;
      expect(bmB.sourceFileHash).toBe(hashB);

      fireEvent.click(screen.getByTestId('sidebar-toggle'));
      fireEvent.click(screen.getByTestId('navigator-tab-bookmarks'));

      // 1. Immediate Undo while deleteBookmark is paused: restore waits for delete and brings bmA back!
      const pause1 = makeGate();
      deleteGate = pause1.gate;
      const itemA1 = (await screen.findAllByTestId('bookmark-item')).find((el) =>
        el.textContent?.includes('alpha line'),
      )!;
      fireEvent.click(itemA1.querySelector('[data-testid="bookmark-remove-button"]')!);
      await pause1.entered;
      expect(store.getState().bookmarks.some((b) => b.id === bmA.id)).toBe(false);
      // Immediately press Undo before delete finishes.
      fireEvent.keyDown(window, { key: 'z', metaKey: true });
      pause1.release();
      await waitFor(() => {
        const restored = store.getState().bookmarks.find((b) => b.id === bmA.id);
        expect(restored?.sourceFileHash).toBe(hashA);
      });
      expect(store.getState().error).toBeNull();
      expect(await baseBackend.listBookmarks()).toHaveLength(2);

      // 2. Delete failure rolls back cleanly in UI and backend.
      const pause2 = makeGate();
      deleteGate = pause2.gate;
      failNextDelete = true;
      const itemA2 = (await screen.findAllByTestId('bookmark-item')).find((el) =>
        el.textContent?.includes('alpha line'),
      )!;
      fireEvent.click(itemA2.querySelector('[data-testid="bookmark-remove-button"]')!);
      await pause2.entered;
      pause2.release();
      await waitFor(() => {
        expect(store.getState().bookmarks.some((b) => b.id === bmA.id)).toBe(true);
      });
      expect(store.getState().error).toContain('simulated bookmark delete failure');
      store.getState().dismissError();

      // 3. Restore failure preserves the undo entry so retrying Undo succeeds.
      const itemA3 = (await screen.findAllByTestId('bookmark-item')).find((el) =>
        el.textContent?.includes('alpha line'),
      )!;
      await act(async () => {
        fireEvent.click(itemA3.querySelector('[data-testid="bookmark-remove-button"]')!);
      });
      await waitFor(() =>
        expect(store.getState().bookmarks.some((b) => b.id === bmA.id)).toBe(false),
      );

      failNextRestore = true;
      await act(async () => {
        fireEvent.keyDown(window, { key: 'z', metaKey: true });
      });
      await waitFor(() => {
        expect(store.getState().error).toContain('simulated bookmark restore failure');
      });
      expect(store.getState().bookmarks.some((b) => b.id === bmA.id)).toBe(false);
      store.getState().dismissError();
      // Retry Undo: succeeds because the failed attempt kept bmA on the undo stack!
      await act(async () => {
        fireEvent.keyDown(window, { key: 'z', metaKey: true });
      });
      await waitFor(() => {
        expect(store.getState().bookmarks.find((b) => b.id === bmA.id)?.sourceFileHash).toBe(hashA);
      });

      // 4. Same-version same-location conflict: deleting bmB, creating replacement bmB2 at line 1
      //    on version B, then hitting Undo preserves bmB2 (does NOT delete it!) and surfaces conflict.
      const itemB = (await screen.findAllByTestId('bookmark-item')).find((el) =>
        el.textContent?.includes('beta line'),
      )!;
      await act(async () => {
        fireEvent.click(itemB.querySelector('[data-testid="bookmark-remove-button"]')!);
      });
      await waitFor(() =>
        expect(store.getState().bookmarks.some((b) => b.id === bmB.id)).toBe(false),
      );
      await act(async () => {
        fireEvent.click(screen.getByTestId('toggle-bookmark-button'));
      });
      await waitFor(() => expect(store.getState().bookmarks).toHaveLength(2));
      const bmB2 = store.getState().bookmarks.find((b) => b.id !== bmA.id)!;
      expect(bmB2.id).not.toBe(bmB.id);
      expect(bmB2.sourceFileHash).toBe(hashB);

      await act(async () => {
        fireEvent.keyDown(window, { key: 'z', metaKey: true });
      });
      await waitFor(() => {
        expect(store.getState().error).toMatch(/already exists/i);
      });
      // Both bmA (version A) and bmB2 (version B) remain intact in live UI AND after full reload!
      expect(
        store
          .getState()
          .bookmarks.map((b) => b.id)
          .sort(),
      ).toEqual([bmA.id, bmB2.id].sort());
      view.unmount();

      const reloaded = createStudySyncStore(baseBackend);
      await reloaded.getState().initialize();
      expect(
        reloaded
          .getState()
          .bookmarks.map((b) => b.id)
          .sort(),
      ).toEqual([bmA.id, bmB2.id].sort());
      expect(reloaded.getState().bookmarks.find((b) => b.id === bmA.id)?.sourceFileHash).toBe(
        hashA,
      );
      expect(reloaded.getState().bookmarks.find((b) => b.id === bmB2.id)?.sourceFileHash).toBe(
        hashB,
      );
    });

    it('never scrolls to old coordinates when card jump overlaps with in-flight re-anchor or streaming verification (#181)', async () => {
      const originalLines = [
        'Target passage at line 1.',
        ...Array.from(
          { length: 130 },
          (_, i) => `Original filler line ${String(i + 2).padStart(3, '0')}.`,
        ),
      ];
      const updatedLines = [
        ...Array.from(
          { length: 120 },
          (_, i) => `Inserted preface line ${String(i + 1).padStart(3, '0')}.`,
        ),
        'Target passage at line 1.',
        ...Array.from(
          { length: 10 },
          (_, i) => `Tail filler line ${String(i + 1).padStart(3, '0')}.`,
        ),
      ];
      const originalBytes = new TextEncoder().encode(`${originalLines.join('\n')}\n`);
      const updatedBytes = new TextEncoder().encode(`${updatedLines.join('\n')}\n`);
      let activeBytes = originalBytes;

      const baseBackend = createMemoryBackend({
        library: { '/books/long-jump.txt': async () => activeBytes },
      });

      let reanchorGate: { attach: (fn: () => void) => void } | null = null;
      const backend = {
        ...baseBackend,
        async reanchorAnnotation(input: Parameters<typeof baseBackend.reanchorAnnotation>[0]) {
          const saved = await baseBackend.reanchorAnnotation(input);
          if (reanchorGate) {
            const gate = reanchorGate;
            reanchorGate = null;
            await new Promise<void>((resolve) => gate.attach(resolve));
          }
          return saved;
        },
      };

      const makeGate = () => {
        let releaseFn: (() => void) | null = null;
        let enteredResolve!: () => void;
        const entered = new Promise<void>((resolve) => {
          enteredResolve = resolve;
        });
        return {
          gate: {
            attach(fn: () => void) {
              releaseFn = fn;
              enteredResolve();
            },
          },
          entered,
          release() {
            releaseFn?.();
          },
        };
      };

      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;
      const oldHash = store.getState().documents[0]!.fileHash;

      // Excerpt line 1 on version A.
      store.getState().setSelection({
        documentId,
        anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 25, lineIndex: 0 },
        text: 'Target passage at line 1.',
        imagePng: null,
        locationLabel: 'Line 1',
        sourceFileHash: oldHash,
      });
      await store.getState().excerptSelection();
      const ann = store.getState().annotations[0]!;
      const cardNodeId = store.getState().nodes[0]!.id;

      // Relink to version B where "Target passage at line 1." moved to line 121 (index 120).
      activeBytes = updatedBytes;
      const relinked = await act(() => store.getState().relinkDocument(documentId, true));
      const newHash = relinked!.document.fileHash;
      const newStartByte = new TextEncoder().encode(
        `${updatedLines.slice(0, 120).join('\n')}\n`,
      ).byteLength;
      const newAnchor = {
        format: 'txt' as const,
        startByteOffset: newStartByte,
        endByteOffset: newStartByte + 25,
        lineIndex: 120,
      };

      // Case 1: Jump BEFORE re-anchor commits -> reader refuses to scroll to old line 0.
      const view = render(<Harness key="overlap-1" store={store} documentId={documentId} />);
      await segmentWith('Inserted preface line 001.');
      await waitFor(() => {
        expect(
          store.getState().anchorVerificationByDocumentId[documentId]?.mismatchedAnnotationIds,
        ).toEqual([ann.id]);
      });
      // Scroll away from top so scrolling back to line 0 would be immediately observable.
      scroller().scrollTop = 1200;
      const pause = makeGate();
      reanchorGate = pause.gate;
      const reanchorPromise = store
        .getState()
        .reanchorAnnotation(ann.id, newAnchor, 'Line 121', newHash);
      await pause.entered;

      // Jump while re-anchor response is still held -> blocked as needs_review, never scrolls to 0.
      act(() => store.getState().jumpToNode(cardNodeId));
      expect(await screen.findByTestId('passage-changed-notice')).toHaveTextContent(
        /This passage changed/i,
      );
      expect(scroller().scrollTop).toBe(1200);
      view.unmount();

      // Case 2: Jump initiated while re-anchor is pending, and re-anchor commits BEFORE
      // the reader mounts/handles the jump -> store updates jumpRequest.anchor to line 121,
      // so the very first jump lands on line 121 (NEVER line 0!).
      act(() => store.getState().jumpToNode(cardNodeId));
      expect(store.getState().jumpRequest?.anchor).toEqual(ann.anchor);
      pause.release();
      expect(await reanchorPromise).toBe(true);
      expect(store.getState().jumpRequest?.anchor).toEqual(newAnchor);

      const view2 = render(<Harness key="overlap-2" store={store} documentId={documentId} />);
      await waitFor(() => {
        expect(scroller().querySelector('.anchor-pulse')?.textContent).toBe(
          'Target passage at line 1.',
        );
      });
      // Must have scrolled down near line 121, never sitting at the old top (line 1).
      expect(scroller().scrollTop).toBeGreaterThan(1000);
      view2.unmount();

      // Case 3: Jump while reader is still streaming/checking (un-reanchored annotation at line 121
      // on a chunked stream) -> must not scroll to old location while checking, and must block once
      // verification completes as needs_review.
      const chunkedBackend = createMemoryBackend({
        library: { '/books/streaming.txt': updatedBytes },
        chunkBytes: 1024,
      });
      const chunkStore = createStudySyncStore(chunkedBackend);
      await chunkStore.getState().initialize();
      await chunkStore.getState().openDocument();
      const streamDocId = chunkStore.getState().activeDocumentId as string;
      const streamNbId = chunkStore.getState().notebook!.id;
      chunkStore.setState({
        annotations: [
          {
            id: 'stream-ann',
            documentId: streamDocId,
            notebookId: streamNbId,
            anchor: newAnchor,
            excerptText: 'Completely different excerpt',
            excerptImagePath: null,
            note: null,
            color: '#fde047',
            style: 'highlight',
            locationLabel: null,
            sourceFileHash: oldHash,
            createdAt: new Date().toISOString(),
          },
        ],
        jumpRequest: {
          nonce: 1,
          documentId: streamDocId,
          annotationId: 'stream-ann',
          anchor: newAnchor,
        },
      });
      const view3 = render(
        <Harness key="stream-check" store={chunkStore} documentId={streamDocId} />,
      );
      expect(await screen.findByTestId('passage-changed-notice')).toHaveTextContent(
        /This passage changed/i,
      );
      expect(scroller().scrollTop).toBe(0);
      expect(scroller().querySelector('.anchor-pulse')).toBeNull();
      view3.unmount();
    });
  });

  describe('windowed multi-GB TXT mode', () => {
    it('opens large files in windowed mode, jumps via Go To and Search across windows, and closes the session on unmount', async () => {
      const lines: string[] = ['Chapter 1: Beginning'];
      for (let i = 2; i <= 6000; i += 1) {
        if (i === 5500) {
          lines.push('Line 5500: distant needle-target inside second window');
        } else {
          lines.push(`Line ${i}: filler prose for windowed virtualization`);
        }
      }
      const bytes = new TextEncoder().encode(lines.join('\n'));
      const backend = createMemoryBackend({
        library: { '/books/huge.txt': bytes },
        largeTextThresholdBytes: 512,
      });
      const closeSpy = vi.spyOn(backend, 'closeTextWindowSession');
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;

      const view = render(<Harness store={store} documentId={documentId} />);
      await segmentWith('Chapter 1: Beginning');

      const readout = await screen.findByTestId('reader-footer-readout');
      await waitFor(() => expect(readout).toHaveTextContent('Line 1 of 6000'));

      // Jump past TXT_WINDOW_SIZE (4000) via Go To.
      const goToInput = screen.getByTestId('go-to-input');
      fireEvent.change(goToInput, { target: { value: '5500' } });
      fireEvent.keyDown(goToInput, { key: 'Enter', code: 'Enter' });

      await waitFor(() => expect(readout).toHaveTextContent('Line 5500 of 6000'));
      await segmentWith('distant needle-target');

      // Back chip returns to window 0 (Line 1).
      const backButton = await screen.findByTestId('reader-back-chip');
      expect(backButton).toHaveTextContent('Back to line 1');
      fireEvent.click(backButton);
      await segmentWith('Chapter 1: Beginning');

      // Search finds the distant line across the full session and jumps there.
      const searchInput = screen.getByTestId('search-input');
      fireEvent.change(searchInput, { target: { value: 'needle-target' } });
      await waitFor(() => {
        expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 1');
      });
      await segmentWith('needle-target');

      view.unmount();
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    it('rejects stale session reads after file replacement and triggers source recovery', async () => {
      const lines: string[] = ['Original line 1'];
      for (let i = 2; i <= 6000; i += 1) {
        lines.push(`Line ${i}: original prose`);
      }
      let currentBytes = new TextEncoder().encode(lines.join('\n'));
      const backend = createMemoryBackend({
        library: { '/books/replace.txt': async () => currentBytes },
        largeTextThresholdBytes: 512,
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;

      const view = render(<Harness store={store} documentId={documentId} />);
      await segmentWith('Original line 1');

      // Replace the file on disk while the reader still holds the old session & sourceFileHash.
      const replacedLines: string[] = ['REPLACED line 1'];
      for (let i = 2; i <= 6000; i += 1) {
        replacedLines.push(`Line ${i}: REPLACED needle prose`);
      }
      currentBytes = new TextEncoder().encode(replacedLines.join('\n'));

      // Jump across windows -> readTextWindow detects version mismatch, discards result, and triggers source recovery.
      const goToInput = screen.getByTestId('go-to-input');
      fireEvent.change(goToInput, { target: { value: '5500' } });
      fireEvent.keyDown(goToInput, { key: 'Enter', code: 'Enter' });

      await waitFor(() => {
        expect(store.getState().documentSourceStatuses[documentId]?.state).toBe('changed');
      });
      // Search after invalidation fails instead of reporting a false completed zero-hit search.
      const searchInput = screen.getByTestId('search-input');
      fireEvent.change(searchInput, { target: { value: 'REPLACED' } });
      await waitFor(() => {
        expect(screen.getByTestId('search-status')).toHaveTextContent('Search failed');
      });
      expect(screen.getByTestId('search-status')).not.toHaveTextContent('No matches');
      expect(scroller().textContent).not.toContain('REPLACED');

      view.unmount();
    });

    it('reports search failure and triggers source recovery when Find first detects file replacement', async () => {
      const lines: string[] = ['Original line 1'];
      for (let i = 2; i <= 6000; i += 1) {
        lines.push(`Line ${i}: original prose`);
      }
      let currentBytes = new TextEncoder().encode(lines.join('\n'));
      const backend = createMemoryBackend({
        library: { '/books/replace-via-find.txt': async () => currentBytes },
        largeTextThresholdBytes: 512,
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;

      const view = render(<Harness store={store} documentId={documentId} />);
      await segmentWith('Original line 1');

      // Replace the file on disk while the windowed session is still live.
      const replacedLines: string[] = ['REPLACED line 1'];
      for (let i = 2; i <= 6000; i += 1) {
        replacedLines.push(`Line ${i}: REPLACED needle prose`);
      }
      currentBytes = new TextEncoder().encode(replacedLines.join('\n'));

      // Find is the first operation to hit the replaced file: it triggers source recovery and reports failure.
      const searchInput = screen.getByTestId('search-input');
      fireEvent.change(searchInput, { target: { value: 'REPLACED' } });
      await waitFor(() => {
        expect(store.getState().documentSourceStatuses[documentId]?.state).toBe('changed');
        expect(screen.getByTestId('search-status')).toHaveTextContent('Search failed');
      });
      expect(screen.getByTestId('search-status')).not.toHaveTextContent('No matches');
      expect(scroller().textContent).not.toContain('REPLACED');

      view.unmount();
    });

    it('verifies anchors consistently across in-window, cross-boundary, and out-of-window positions with BOM, invalid UTF-8, and CRLF', async () => {
      // File starts with UTF-8 BOM, then Hello\r\nworld, then an invalid 0xFF byte before "safe", then 6,000 lines.
      const prefixBytes = [0xef, 0xbb, 0xbf];
      const textEncoder = new TextEncoder();
      const parts: number[] = [...prefixBytes];
      const pushStr = (s: string) => {
        for (const b of textEncoder.encode(s)) parts.push(b);
      };
      // Bytes 3..15 = "Hello\r\nworld"
      const helloStart = parts.length;
      pushStr('Hello\r\nworld');
      const helloEnd = parts.length;
      pushStr('\r\n');
      // Invalid byte 0xFF followed by "safe"
      pushStr('pre ');
      parts.push(0xff);
      const safeStart = parts.length;
      pushStr('safe');
      const safeEnd = parts.length;
      pushStr('\r\n');
      for (let i = 4; i <= 6000; i += 1) {
        pushStr(`Line ${i}: filler prose for cross-window anchor verification\r\n`);
      }
      const bytesV1 = new Uint8Array(parts);
      let currentBytes = bytesV1;
      const backend = createMemoryBackend({
        library: { '/books/verify.txt': async () => currentBytes },
        largeTextThresholdBytes: 512,
      });
      const pickedDoc = (await backend.pickDocument())!.document;
      const documentId = pickedDoc.id;
      const notebook =
        (await backend.listNotebooks())[0] ?? (await backend.createNotebook('Notes'));
      const notebookId = notebook.id;

      // Create two annotations on V1:
      // 1) Multi-line CRLF "Hello\r\nworld" (line 0..1)
      // 2) "safe" right after 0xFF (line 2)
      const annHello = await backend.createAnnotation({
        documentId,
        notebookId,
        anchor: {
          format: 'txt',
          startByteOffset: helloStart,
          endByteOffset: helloEnd,
          lineIndex: 0,
        },
        excerptText: 'Hello\nworld',
        excerptImagePng: null,
        note: null,
        color: '#fde047',
        style: 'highlight',
      });
      const annSafe = await backend.createAnnotation({
        documentId,
        notebookId,
        anchor: {
          format: 'txt',
          startByteOffset: safeStart,
          endByteOffset: safeEnd,
          lineIndex: 2,
        },
        excerptText: 'safe',
        excerptImagePng: null,
        note: null,
        color: '#86efac',
        style: 'highlight',
      });

      // Append lines at EOF and relink in-place so sourceFileHash differs while both passages are unchanged.
      const extra = textEncoder.encode('Line 6001: appended tail\r\n');
      const bytesV2 = new Uint8Array(bytesV1.length + extra.length);
      bytesV2.set(bytesV1, 0);
      bytesV2.set(extra, bytesV1.length);
      currentBytes = bytesV2;
      await backend.relinkDocument(documentId, true);

      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().reopenRecentDocument(documentId);

      // 1. Scroll position = cross-boundary first (row 1 "world" in window, row 0 "Hello" before window!).
      const readSpy = vi.spyOn(backend, 'readTextWindow');
      const origReadWindow = backend.readTextWindow!.bind(backend);
      readSpy.mockImplementationOnce(async (sessionId, _startRow, rowCount) =>
        origReadWindow(sessionId, 1, rowCount),
      );

      const view = render(<Harness store={store} documentId={documentId} />);
      await segmentWith('world');

      // Even though window starts at row 1 ("world"), Hello\nworld must verify as matched (never needs_review)!
      await waitFor(() => {
        const verification = store.getState().anchorVerificationByDocumentId[documentId];
        expect(verification?.matchedAnnotationIds).toContain(annHello.id);
        expect(verification?.matchedAnnotationIds).toContain(annSafe.id);
        expect(verification?.mismatchedAnnotationIds).toEqual([]);
      });
      expect(screen.queryByTestId('anchor-review-notice')).not.toBeInTheDocument();

      // 2. Jump completely out-of-window (line 5500): verification stays matched!
      readSpy.mockRestore();
      const goToInput = screen.getByTestId('go-to-input');
      fireEvent.change(goToInput, { target: { value: '5500' } });
      fireEvent.keyDown(goToInput, { key: 'Enter', code: 'Enter' });
      await segmentWith('Line 5500: filler prose');
      expect(
        store.getState().anchorVerificationByDocumentId[documentId]?.mismatchedAnnotationIds,
      ).toEqual([]);
      expect(
        store.getState().anchorVerificationByDocumentId[documentId]?.matchedAnnotationIds,
      ).toEqual(expect.arrayContaining([annHello.id, annSafe.id]));

      // 3. Jump back to line 1 (fully in-window): verification stays matched!
      fireEvent.change(goToInput, { target: { value: '1' } });
      fireEvent.keyDown(goToInput, { key: 'Enter', code: 'Enter' });
      await segmentWith('Hello');
      expect(
        store.getState().anchorVerificationByDocumentId[documentId]?.mismatchedAnnotationIds,
      ).toEqual([]);
      view.unmount();

      // 4. Explicit slice failure (read failure / limit exceeded) must NOT falsely mark unchanged highlight as needs_review.
      let failBytes = bytesV2;
      const sliceFailBackend = createMemoryBackend({
        library: { '/books/verify.txt': async () => failBytes },
        largeTextThresholdBytes: 512,
      });
      vi.spyOn(sliceFailBackend, 'readTextWindowSlice').mockRejectedValue({
        code: 'text_slice_limit_exceeded',
        message: 'too large',
      });
      const failPicked = (await sliceFailBackend.pickDocument())!.document;
      const failDocId = failPicked.id;
      const failNotebook =
        (await sliceFailBackend.listNotebooks())[0] ??
        (await sliceFailBackend.createNotebook('Notes'));
      await sliceFailBackend.createAnnotation({
        documentId: failDocId,
        notebookId: failNotebook.id,
        anchor: {
          format: 'txt',
          startByteOffset: helloStart,
          endByteOffset: helloEnd,
          lineIndex: 0,
        },
        excerptText: 'Hello\nworld',
        excerptImagePng: null,
        note: null,
        color: '#fde047',
        style: 'highlight',
      });
      const bytesV3 = new Uint8Array(bytesV2.length + 1);
      bytesV3.set(bytesV2, 0);
      bytesV3[bytesV2.length] = 0x20;
      failBytes = bytesV3;
      await sliceFailBackend.relinkDocument(failDocId, true);
      const failStore = createStudySyncStore(sliceFailBackend);
      await failStore.getState().initialize();
      await failStore.getState().reopenRecentDocument(failDocId);
      const origReadFail = sliceFailBackend.readTextWindow!.bind(sliceFailBackend);
      vi.spyOn(sliceFailBackend, 'readTextWindow').mockImplementationOnce(
        async (sessionId, _startRow, rowCount) => origReadFail(sessionId, 1, rowCount),
      );
      const failHarness = render(<Harness store={failStore} documentId={failDocId} />);
      await segmentWith('world');
      await waitFor(() => expect(sliceFailBackend.readTextWindowSlice).toHaveBeenCalled());
      expect(
        failStore.getState().anchorVerificationByDocumentId[failDocId]?.mismatchedAnnotationIds ??
          [],
      ).toEqual([]);
      expect(screen.queryByTestId('anchor-review-notice')).not.toBeInTheDocument();
      failHarness.unmount();
    });

    it('matches Find semantics across the large-TXT threshold and surfaces truncated results', async () => {
      const parts: string[] = [
        'A café and a cafe\u0301 and inter-\nnational.\n',
        'The lazy dog.\n\n  Pack my box.\n',
        `${'z'.repeat(4092)} splitword tail\n`,
      ];
      for (let i = 0; i < 2005; i += 1) {
        parts.push(`Row ${i}: bulkneedle\n`);
      }
      const bytes = new TextEncoder().encode(parts.join(''));

      const runCorpus = async (thresholdBytes: number) => {
        const backend = createMemoryBackend({
          library: { '/books/corpus.txt': bytes },
          largeTextThresholdBytes: thresholdBytes,
        });
        const store = createStudySyncStore(backend);
        await store.getState().initialize();
        await store.getState().openDocument();
        const docId = store.getState().activeDocumentId as string;
        const view = render(<Harness store={store} documentId={docId} />);
        await segmentWith('café');
        await waitFor(() =>
          expect(screen.getByTestId('reader-footer-readout')).not.toHaveTextContent('…'),
        );
        return { backend, store, docId, view };
      };

      const streamRun = await runCorpus(10 * 1024 * 1024);
      const searchStream = async (query: string, matchDiacritics = false) => {
        const input = screen.getByTestId('search-input');
        if (matchDiacritics) {
          fireEvent.click(screen.getByRole('button', { name: 'Search options' }));
          fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /Match diacritics/ }));
        }
        fireEvent.change(input, { target: { value: query } });
        await waitFor(() =>
          expect(screen.getByTestId('search-status').textContent).not.toMatch(/Searching|^\s*$/),
        );
        const statusText = screen.getByTestId('search-status').textContent ?? '';
        if (matchDiacritics) {
          fireEvent.click(screen.getByRole('button', { name: 'Search options' }));
          fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /Match diacritics/ }));
        }
        return statusText;
      };

      expect(await searchStream('cafe', false)).toBe('1 of 2');
      expect(await searchStream('cafe', true)).toBe('No matches');
      expect(await searchStream('international', false)).toBe('1 of 1');
      expect(await searchStream('dog. Pack', false)).toBe('1 of 1');
      expect(await searchStream('splitword', false)).toBe('1 of 1');
      expect(await searchStream('bulkneedle', false)).toBe('1 of 2005');
      streamRun.view.unmount();

      const windowedRun = await runCorpus(512);
      expect(await searchStream('cafe', false)).toBe('1 of 2');
      expect(await searchStream('cafe', true)).toBe('No matches');
      expect(await searchStream('international', false)).toBe('1 of 1');
      expect(await searchStream('dog. Pack', false)).toBe('1 of 1');
      expect(await searchStream('splitword', false)).toBe('1 of 1');
      // Over 2,000 hits in windowed mode surfaces truncated indicator in toolbar and results panel.
      expect(await searchStream('bulkneedle', false)).toBe('1 of 2000+');
      fireEvent.click(screen.getByRole('button', { name: 'Show search results' }));
      expect(await screen.findByTestId('search-results-truncated')).toHaveTextContent(
        'Showing the first 2000 matches',
      );
      // Compare exact anchors across threshold for diacritics toggle, newline, 4096-split, and >2000 hits.
      const wInfo = await windowedRun.backend.openTextWindowSession!(windowedRun.docId, null);
      const sInfo = await streamRun.backend.openTextWindowSession!(streamRun.docId, null);
      expect(sInfo).toBeNull();
      const { TxtTextModel } = await import('./textModel');
      const { streamUtf8Lossy } = await import('@/lib/backend/memoryTextStream');
      const streamModel = new TxtTextModel();
      streamUtf8Lossy(bytes, 64 * 1024, (chunk) => streamModel.append(chunk));
      for (const [q, matchDiacritics] of [
        ['cafe', false],
        ['cafe', true],
        ['café', true],
        ['international', false],
        ['dog. Pack', false],
        ['splitword', false],
      ] as const) {
        const expected = streamModel.search(q, {
          caseSensitive: false,
          wholeWord: false,
          matchDiacritics,
        });
        const actual = await windowedRun.backend.searchTextWindow!(wInfo!.sessionId, q, {
          caseSensitive: false,
          wholeWord: false,
          matchDiacritics,
          maxMatches: 5000,
        });
        expect(actual.matches.map((m) => m.anchor)).toEqual(expected.map((m) => m.anchor));
      }
      const streamBulk = streamModel.search('bulkneedle', {
        caseSensitive: false,
        wholeWord: false,
        matchDiacritics: false,
      });
      const winBulk = await windowedRun.backend.searchTextWindow!(wInfo!.sessionId, 'bulkneedle', {
        caseSensitive: false,
        wholeWord: false,
        matchDiacritics: false,
        maxMatches: 5000,
      });
      expect(streamBulk).toHaveLength(2005);
      expect(winBulk.matches.map((m) => m.anchor)).toEqual(streamBulk.map((m) => m.anchor));
      windowedRun.view.unmount();
    }, 15_000);

    it('prevents stale cross-window jumps from overwriting newer Go To across far->near, far->far, and retry after failure', async () => {
      const lines: string[] = [];
      for (let i = 1; i <= 6000; i += 1) {
        lines.push(`Line ${i}: navigation sequence target`);
      }
      const bytes = new TextEncoder().encode(lines.join('\n'));
      const backend = createMemoryBackend({
        library: { '/books/nav-seq.txt': bytes },
        largeTextThresholdBytes: 512,
      });
      const origRead = backend.readTextWindow!.bind(backend);
      type ReadResult = Awaited<ReturnType<typeof origRead>>;
      const pendingReads: Array<{
        startRow: number;
        resolve: (value: ReadResult) => void;
        reject: (err: unknown) => void;
      }> = [];
      let intercept = false;
      vi.spyOn(backend, 'readTextWindow').mockImplementation((sessionId, startRow, rowCount) => {
        if (!intercept) return origRead(sessionId, startRow, rowCount);
        return new Promise<ReadResult>((resolve, reject) => {
          pendingReads.push({
            startRow,
            resolve: (val) => resolve(val),
            reject,
          });
        });
      });

      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;

      const view = render(<Harness store={store} documentId={documentId} />);
      const readout = await screen.findByTestId('reader-footer-readout');
      await waitFor(() => expect(readout).toHaveTextContent('Line 1 of 6000'));
      const goToInput = screen.getByTestId('go-to-input');

      // 1. Far -> Near: stall Go To 5500, then Go To 100 (in-window), then resolve 5500 late.
      intercept = true;
      fireEvent.change(goToInput, { target: { value: '5500' } });
      fireEvent.keyDown(goToInput, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(pendingReads).toHaveLength(1));

      fireEvent.change(goToInput, { target: { value: '100' } });
      fireEvent.keyDown(goToInput, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(readout).toHaveTextContent('Line 100 of 6000'));
      await segmentWith('Line 100: navigation sequence target');

      // Resolve stalled read for 5500 -> must NOT overwrite Line 100!
      const stale5500 = pendingReads.shift()!;
      const staleResult = await origRead(
        (await backend.openTextWindowSession!(documentId, null))!.sessionId,
        stale5500.startRow,
        4000,
      );
      await act(async () => {
        stale5500.resolve(staleResult);
        await Promise.resolve();
      });
      expect(readout).toHaveTextContent('Line 100 of 6000');
      await segmentWith('Line 100: navigation sequence target');

      // 2. Far -> Far: stall 5500, then Go To 4800, resolve 5500 first then 4800 -> ends at 4800.
      fireEvent.change(goToInput, { target: { value: '5500' } });
      fireEvent.keyDown(goToInput, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(pendingReads).toHaveLength(1));

      fireEvent.change(goToInput, { target: { value: '4800' } });
      fireEvent.keyDown(goToInput, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(pendingReads).toHaveLength(2));

      const reqA = pendingReads.shift()!;
      const reqB = pendingReads.shift()!;
      intercept = false;
      const tempSession = (await backend.openTextWindowSession!(documentId, null))!.sessionId;
      const resA = await origRead(tempSession, reqA.startRow, 4000);
      const resB = await origRead(tempSession, reqB.startRow, 4000);
      await act(async () => {
        reqA.resolve(resA);
        await Promise.resolve();
      });
      // Stale reqA must NOT move to 5500.
      expect(readout).not.toHaveTextContent('Line 5500 of 6000');
      await act(async () => {
        reqB.resolve(resB);
        await Promise.resolve();
      });
      await waitFor(() => expect(readout).toHaveTextContent('Line 4800 of 6000'));
      await segmentWith('Line 4800: navigation sequence target');

      // 3. Failure -> Retry: fail Go To 200 (far from 4800 window), verify pending cleared, then retry Go To 200.
      intercept = true;
      fireEvent.change(goToInput, { target: { value: '200' } });
      fireEvent.keyDown(goToInput, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(pendingReads).toHaveLength(1));
      const failedReq = pendingReads.shift()!;
      await act(async () => {
        failedReq.reject(new Error('transient io failure'));
        await Promise.resolve();
      });
      expect(readout).toHaveTextContent('Line 4800 of 6000');

      intercept = false;
      fireEvent.change(goToInput, { target: { value: '200' } });
      fireEvent.keyDown(goToInput, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(readout).toHaveTextContent('Line 200 of 6000'));
      await segmentWith('Line 200: navigation sequence target');

      // Unmount flushes the saved cursor anchor matching the final jump (Line 200, lineIndex 199).
      // 4. Stalled percentage offset resolution (far) -> in-window Go To 100 (near) must stay at 100.
      const origResolve = backend.resolveTextWindowOffset!.bind(backend);
      let resolveDelayedOffset: ((pos: Awaited<ReturnType<typeof origResolve>>) => void) | null =
        null;
      vi.spyOn(backend, 'resolveTextWindowOffset').mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveDelayedOffset = resolve;
          }),
      );
      fireEvent.change(goToInput, { target: { value: '90%' } });
      fireEvent.keyDown(goToInput, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(resolveDelayedOffset).not.toBeNull());

      fireEvent.change(goToInput, { target: { value: '100' } });
      fireEvent.keyDown(goToInput, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(readout).toHaveTextContent('Line 100 of 6000'));
      await segmentWith('Line 100: navigation sequence target');

      const realPos = await origResolve(
        (await backend.openTextWindowSession!(documentId, null))!.sessionId,
        Math.floor(bytes.length * 0.9),
      );
      await act(async () => {
        resolveDelayedOffset!(realPos);
        await Promise.resolve();
      });
      expect(readout).toHaveTextContent('Line 100 of 6000');

      view.unmount();
      await waitFor(() => {
        const doc = store.getState().documents.find((d) => d.id === documentId);
        expect(doc?.lastCursorAnchor).toEqual(
          expect.objectContaining({ format: 'txt', lineIndex: 99 }),
        );
      });
    });

    it('resolves store jumpRequest across windows, pulses the highlight, completes only after pulse, and returns on Back (#197)', async () => {
      const lines: string[] = ['Chapter 1: Windowed Jumps'];
      for (let i = 2; i <= 6000; i += 1) {
        if (i === 5) {
          lines.push('Line 5: early source passage for card jump');
        } else if (i === 5500) {
          lines.push('Line 5500: distant reading spot in another window');
        } else {
          lines.push(`Line ${i}: filler prose for cross-window jump test`);
        }
      }
      const text = lines.join('\n');
      const bytes = new TextEncoder().encode(text);
      const backend = createMemoryBackend({
        library: { '/books/cross-window-jump.txt': bytes },
        largeTextThresholdBytes: 512,
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;

      // Create an excerpt card pointing to Line 5 near the start of the file.
      const phrase = 'early source passage';
      const startOffset = new TextEncoder().encode(text.slice(0, text.indexOf(phrase))).length;
      const endOffset = startOffset + new TextEncoder().encode(phrase).length;
      await act(async () => {
        store.getState().setSelection({
          documentId,
          anchor: {
            format: 'txt',
            startByteOffset: startOffset,
            endByteOffset: endOffset,
            lineIndex: 4,
          },
          text: phrase,
          imagePng: null,
        });
        await store.getState().excerptSelection();
      });
      const nodeId = store.getState().nodes[0]?.id as string;

      const view = render(<Harness store={store} documentId={documentId} />);
      await segmentWith('Chapter 1: Windowed Jumps');

      // Move to Line 5500 so Line 5 is outside the loaded 4,000-row window.
      const goToInput = screen.getByTestId('go-to-input');
      fireEvent.change(goToInput, { target: { value: '5500' } });
      fireEvent.keyDown(goToInput, { key: 'Enter', code: 'Enter' });
      const readout = await screen.findByTestId('reader-footer-readout');
      await waitFor(() => expect(readout).toHaveTextContent('Line 5500 of 6000'));
      await segmentWith('distant reading spot in another window');

      // Pause `resolveTextWindowOffset` so any stale 0ms timer would fire before it resolves.
      const origResolve = backend.resolveTextWindowOffset!.bind(backend);
      let releaseResolve!: () => void;
      const resolveGate = new Promise<void>((resolve) => {
        releaseResolve = resolve;
      });
      vi.spyOn(backend, 'resolveTextWindowOffset').mockImplementationOnce(
        async (sessionId, byteOffset) => {
          await resolveGate;
          return origResolve(sessionId, byteOffset);
        },
      );

      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        act(() => store.getState().jumpToNode(nodeId));
        expect(store.getState().jumpRequest).not.toBeNull();

        // Advance past any 0ms timeout while lookup is still in flight: must not fail or complete early.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(50);
        });
        expect(store.getState().jumpRequest).not.toBeNull();
        expect(screen.queryByText(/past the end of this file/i)).not.toBeInTheDocument();

        // Release lookup: reader loads Line 5's window, scrolls there, and pulses the highlight.
        await act(async () => {
          releaseResolve();
          await Promise.resolve();
        });
        const target = await segmentWith('early source passage');
        expect(target).toHaveClass('anchor-pulse');
        expect(screen.queryByText(/past the end of this file/i)).not.toBeInTheDocument();
        expect(store.getState().jumpRequest).not.toBeNull();

        // `completeJump` runs only after the pulse duration finishes.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(PULSE_MS + 20);
        });
        expect(store.getState().jumpRequest).toBeNull();
        expect(await segmentWith('early source passage')).not.toHaveClass('anchor-pulse');
        expect(screen.queryByText(/past the end of this file/i)).not.toBeInTheDocument();

        // Back returns to Line 5500 where the reader was before jumping.
        const backButton = screen.getByRole('button', { name: 'Return to previous location' });
        expect(backButton).toBeEnabled();
        act(() => backButton.click());
        await waitFor(() => expect(readout).toHaveTextContent('Line 5500 of 6000'));
        await segmentWith('distant reading spot in another window');
      } finally {
        vi.useRealTimers();
      }
      view.unmount();
    });

    it('keeps past-the-end notice for out-of-range anchors and triggers source recovery when file changes before cross-window jump (#197)', async () => {
      const lines: string[] = ['Line 1: origin'];
      for (let i = 2; i <= 6000; i += 1) {
        lines.push(`Line ${i}: body prose`);
      }
      const text = lines.join('\n');
      let activeBytes = new TextEncoder().encode(text);
      const backend = createMemoryBackend({
        library: { '/books/windowed-errors.txt': async () => activeBytes },
        largeTextThresholdBytes: 512,
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;

      // 1. Genuinely out-of-range anchor (> totalBytes) still shows the past-the-end notice.
      await act(async () => {
        store.getState().setSelection({
          documentId,
          anchor: {
            format: 'txt',
            startByteOffset: activeBytes.length + 100,
            endByteOffset: activeBytes.length + 120,
            lineIndex: 9999,
          },
          text: 'past end excerpt',
          imagePng: null,
        });
        await store.getState().excerptSelection();
      });
      const outOfRangeNodeId = store.getState().nodes[0]?.id as string;

      // 2. Valid anchor on Line 5 for testing source-changed recovery later.
      const phrase = 'Line 5: body prose';
      const start5 = new TextEncoder().encode(text.slice(0, text.indexOf(phrase))).length;
      await act(async () => {
        store.getState().setSelection({
          documentId,
          anchor: {
            format: 'txt',
            startByteOffset: start5,
            endByteOffset: start5 + new TextEncoder().encode(phrase).length,
            lineIndex: 4,
          },
          text: phrase,
          imagePng: null,
        });
        await store.getState().excerptSelection();
      });
      const validNodeId = store.getState().nodes[1]?.id as string;

      const view = render(<Harness store={store} documentId={documentId} />);
      await segmentWith('Line 1: origin');

      act(() => store.getState().jumpToNode(outOfRangeNodeId));
      await waitFor(() => {
        expect(screen.getByText(/past the end of this file/i)).toBeInTheDocument();
        expect(store.getState().jumpRequest).toBeNull();
      });

      // Move to Line 5500, replace the file on disk, then jump to Line 5 -> triggers #181 recovery.
      const goToInput = screen.getByTestId('go-to-input');
      fireEvent.change(goToInput, { target: { value: '5500' } });
      fireEvent.keyDown(goToInput, { key: 'Enter', code: 'Enter' });
      const readout = await screen.findByTestId('reader-footer-readout');
      await waitFor(() => expect(readout).toHaveTextContent('Line 5500 of 6000'));

      activeBytes = new TextEncoder().encode(
        lines.map((line) => line.replace('body', 'mutated')).join('\n'),
      );
      act(() => store.getState().jumpToNode(validNodeId));
      await waitFor(() => {
        expect(store.getState().documentSourceStatuses[documentId]?.state).toBe('changed');
        expect(store.getState().jumpRequest).toBeNull();
      });

      view.unmount();
    });

    it('settles a superseded cross-window store jump without a false notice when Go To runs during offset lookup or window load (#197)', async () => {
      const lines: string[] = ['Line 1: start of file'];
      for (let i = 2; i <= 10000; i += 1) {
        if (i === 5500) {
          lines.push('Line 5500: intermediate Go To window');
        } else if (i === 9500) {
          lines.push('Line 9500: far card source anchor');
        } else {
          lines.push(`Line ${i}: filler prose for superseded jump test`);
        }
      }
      const text = lines.join('\n');
      const bytes = new TextEncoder().encode(text);
      const backend = createMemoryBackend({
        library: { '/books/superseded-jump.txt': bytes },
        largeTextThresholdBytes: 512,
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const documentId = store.getState().activeDocumentId as string;

      // Card at Line 9500 (outside both window [0..4000) and Go To 5500's window [3500..7500)).
      const phrase = 'far card source anchor';
      const start9500 = new TextEncoder().encode(text.slice(0, text.indexOf(phrase))).length;
      await act(async () => {
        store.getState().setSelection({
          documentId,
          anchor: {
            format: 'txt',
            startByteOffset: start9500,
            endByteOffset: start9500 + new TextEncoder().encode(phrase).length,
            lineIndex: 9499,
          },
          text: phrase,
          imagePng: null,
        });
        await store.getState().excerptSelection();
      });
      const farNodeId = store.getState().nodes[0]?.id as string;

      const view = render(<Harness store={store} documentId={documentId} />);
      await segmentWith('Line 1: start of file');
      const readout = await screen.findByTestId('reader-footer-readout');
      const goToInput = screen.getByTestId('go-to-input');

      // 1. Superseded while `resolveTextWindowOffset` is in flight.
      const origResolve = backend.resolveTextWindowOffset!.bind(backend);
      let releaseOffset!: () => void;
      const offsetGate = new Promise<void>((resolve) => {
        releaseOffset = resolve;
      });
      vi.spyOn(backend, 'resolveTextWindowOffset').mockImplementationOnce(
        async (sessionId, byteOffset) => {
          await offsetGate;
          return origResolve(sessionId, byteOffset);
        },
      );

      act(() => store.getState().jumpToNode(farNodeId));
      expect(store.getState().jumpRequest).not.toBeNull();

      // User runs Go To 5500 (different window, leaving Line 9500 still out-of-window).
      fireEvent.change(goToInput, { target: { value: '5500' } });
      fireEvent.keyDown(goToInput, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(readout).toHaveTextContent('Line 5500 of 10000'));
      await segmentWith('intermediate Go To window');

      // Superseded store request is cleared immediately without a false out-of-range notice.
      expect(store.getState().jumpRequest).toBeNull();
      expect(screen.queryByText(/past the end of this file/i)).not.toBeInTheDocument();

      // Releasing the stale offset lookup keeps Line 5500 and leaves no notice or stale jumpRequest.
      await act(async () => {
        releaseOffset();
        await Promise.resolve();
      });
      expect(readout).toHaveTextContent('Line 5500 of 10000');
      expect(store.getState().jumpRequest).toBeNull();
      expect(screen.queryByText(/past the end of this file/i)).not.toBeInTheDocument();

      // 2. Superseded while `readTextWindow` (`loadWindow`) is in flight.
      const origReadWindow = backend.readTextWindow!.bind(backend);
      let releaseWindow!: () => void;
      const windowGate = new Promise<void>((resolve) => {
        releaseWindow = resolve;
      });
      let windowStarted = false;
      vi.spyOn(backend, 'readTextWindow').mockImplementationOnce(
        async (sessionId, startRow, count) => {
          windowStarted = true;
          await windowGate;
          return origReadWindow(sessionId, startRow, count);
        },
      );

      act(() => store.getState().jumpToNode(farNodeId));
      await waitFor(() => expect(windowStarted).toBe(true));
      expect(store.getState().jumpRequest).not.toBeNull();

      // User runs Go To 100 (window [0..4000), Line 9500 still outside window) before window load settles.
      fireEvent.change(goToInput, { target: { value: '100' } });
      fireEvent.keyDown(goToInput, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(readout).toHaveTextContent('Line 100 of 10000'));
      expect(store.getState().jumpRequest).toBeNull();
      expect(screen.queryByText(/past the end of this file/i)).not.toBeInTheDocument();

      // Releasing the stale window load keeps Line 100 and leaves no notice.
      await act(async () => {
        releaseWindow();
        await Promise.resolve();
      });
      expect(readout).toHaveTextContent('Line 100 of 10000');
      expect(store.getState().jumpRequest).toBeNull();
      expect(screen.queryByText(/past the end of this file/i)).not.toBeInTheDocument();

      view.unmount();
    });

    it('blocks streaming replaced text and document writes until restored small-TXT launch verification settles (#218)', async () => {
      const originalText = 'Original verified chapter content\nLine 2 original\n';
      const replacedText = 'REPLACED UNVERIFIED CONTENT MUST NOT LEAK\n';

      const runCase = async (outcome: 'ok' | 'changed' | 'missing' | 'error-then-ok') => {
        let onDiskBytes = new TextEncoder().encode(originalText);
        const backend = createMemoryBackend({
          library: {
            '/lib/small-restored.txt': async () => onDiskBytes,
          },
        });
        const doc = (await backend.pickDocument())!.document;
        await backend.saveWorkspaceSession({
          openDocumentIds: [doc.id],
          activeDocumentId: doc.id,
          immersive: false,
        });

        if (outcome === 'changed') {
          onDiskBytes = new TextEncoder().encode(replacedText);
        }

        const readStreamSpy = vi.spyOn(backend, 'readTextStream');
        const cursorSpy = vi.spyOn(backend, 'updateDocumentCursor');
        const bookmarkSpy = vi.spyOn(backend, 'createBookmark');

        let resolveVerify!: (
          status: Awaited<ReturnType<StudyBackend['verifyDocumentSource']>>,
        ) => void;
        let rejectVerify!: (err: unknown) => void;
        let verifyStarted = false;
        const verifySpy = vi.spyOn(backend, 'verifyDocumentSource').mockImplementationOnce(
          () =>
            new Promise((resolve, reject) => {
              verifyStarted = true;
              resolveVerify = resolve;
              rejectVerify = reject;
            }),
        );

        const store = createStudySyncStore(backend);
        const unregisterWorkspace = store.getState().registerWorkspaceHost();
        let view: ReturnType<typeof render> | null = null;
        try {
          await store.getState().initialize();
          expect(store.getState().status).toBe('ready');
          expect(store.getState().openDocumentIds).toEqual([doc.id]);
          expect(store.getState().documentSourceVerifications[doc.id]?.phase).toBe('pending');

          view = render(<Harness store={store} documentId={doc.id} />);
          await waitFor(() => expect(verifyStarted).toBe(true));

          // While verification is suspended, streaming content and all writes stay blocked.
          expect(readStreamSpy).not.toHaveBeenCalled();
          expect(screen.queryByText(/REPLACED UNVERIFIED CONTENT/)).not.toBeInTheDocument();
          expect(screen.queryByText(/Original verified chapter/)).not.toBeInTheDocument();

          store
            .getState()
            .reportCursor(
              doc.id,
              { format: 'txt', startByteOffset: 0, endByteOffset: 8, lineIndex: 0 },
              0.25,
            );
          const blockedBookmark = await store
            .getState()
            .addBookmark(
              doc.id,
              { format: 'txt', startByteOffset: 0, endByteOffset: 8, lineIndex: 0 },
              'Blocked while pending',
            );
          expect(blockedBookmark).toBeNull();
          expect(cursorSpy).not.toHaveBeenCalled();
          expect(bookmarkSpy).not.toHaveBeenCalled();

          if (outcome === 'changed') {
            act(() => {
              resolveVerify({
                documentId: doc.id,
                state: 'changed',
                currentFileHash: 'replaced-hash',
                fileSizeBytes: replacedText.length,
              });
            });
            await waitFor(() => {
              expect(store.getState().documentSourceStatuses[doc.id]?.state).toBe('changed');
              expect(store.getState().documentSourceVerifications[doc.id]?.phase).toBe('verified');
            });
            expect(readStreamSpy).not.toHaveBeenCalled();
            expect(screen.queryByText(/REPLACED UNVERIFIED CONTENT/)).not.toBeInTheDocument();
          } else if (outcome === 'missing') {
            act(() => {
              resolveVerify({
                documentId: doc.id,
                state: 'missing',
                currentFileHash: null,
                fileSizeBytes: null,
              });
            });
            await waitFor(() => {
              expect(store.getState().documentSourceStatuses[doc.id]?.state).toBe('missing');
              expect(store.getState().documentSourceVerifications[doc.id]?.phase).toBe('verified');
            });
            expect(readStreamSpy).not.toHaveBeenCalled();
          } else if (outcome === 'ok') {
            act(() => {
              resolveVerify({
                documentId: doc.id,
                state: 'ok',
                currentFileHash: doc.fileHash,
                fileSizeBytes: originalText.length,
              });
            });
            await waitFor(() => {
              expect(store.getState().documentSourceVerifications[doc.id]?.phase).toBe('verified');
              expect(readStreamSpy).toHaveBeenCalledTimes(1);
            });
            await segmentWith('Original verified chapter content');
            const created = await store
              .getState()
              .addBookmark(
                doc.id,
                { format: 'txt', startByteOffset: 0, endByteOffset: 8, lineIndex: 0 },
                'Allowed after verified',
              );
            expect(created).not.toBeNull();
            expect(bookmarkSpy).toHaveBeenCalledTimes(1);
          } else {
            act(() => {
              rejectVerify(new Error('transient disk error'));
            });
            await waitFor(() => {
              expect(store.getState().documentSourceVerifications[doc.id]).toEqual({
                phase: 'error',
                message: 'transient disk error',
              });
            });
            expect(readStreamSpy).not.toHaveBeenCalled();

            // Retry recovers cleanly and unblocks verification.
            const retryStatus = await store.getState().verifyDocumentSource(doc.id);
            expect(retryStatus?.state).toBe('ok');
            expect(store.getState().documentSourceVerifications[doc.id]?.phase).toBe('verified');
            expect(verifySpy).toHaveBeenCalledTimes(2);
          }
        } finally {
          view?.unmount();
          unregisterWorkspace();
        }
      };

      await runCase('changed');
      await runCase('missing');
      await runCase('ok');
      await runCase('error-then-ok');
    });
  });

  it('sets dir="auto" on every rendered row for mixed RTL and LTR text (#249)', async () => {
    const mixed = new TextEncoder().encode('هذا سطر عربي.\nשורה בעברית.\nEnglish line.\n');
    const { store, documentId } = await setup(mixed);
    render(<Harness store={store} documentId={documentId} />);
    await segmentWith('هذا سطر عربي.');

    const rows = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="txt-scroll"] [data-index]'),
    );
    expect(rows.length).toBeGreaterThanOrEqual(3);
    for (const row of rows) {
      expect(row).toHaveAttribute('dir', 'auto');
    }
  });

  it('auto-joins hard-wrapped TXT paragraphs, preserves verse/tables, and keeps exact CRLF anchors (#259)', async () => {
    const gutenberg = [
      'CHAPTER I',
      '',
      'It is a truth universally acknowledged, that a single man in',
      'possession of a good fortune, must be in want of a wife. However',
      'little known the feelings or views of such a man may be on his',
      'first entering a neighbourhood, this truth is well fixed.',
      '',
      'My dear Mr. Bennet, said his lady to him one day, have you heard',
      'that Netherfield Park is let at last? Mr. Bennet replied that he',
      'had not. But it is, returned she, for Mrs. Long has just been',
      'here, and she told me all about it in great detail.',
      '',
      'Why, my dear, you must know, Mrs. Long says that Netherfield is',
      'taken by a young man of large fortune from the north of England;',
      'that he came down on Monday in a chaise and four to see the',
      'place, and was so much delighted with it immediately.',
      '',
      '    Whose woods these are I think I know.',
      '    His house is in the village though;',
      '',
      '| Item  | Cost |',
      '| ----- | ---- |',
      '| Book  | 10   |',
    ].join('\r\n');
    const encoded = new TextEncoder().encode(gutenberg);
    const { store, documentId } = await setup(encoded);
    render(<Harness store={store} documentId={documentId} />);
    await segmentWith('truth universally acknowledged');

    const viewer = screen.getByTestId('txt-viewer');
    expect(viewer).toHaveAttribute('data-join-wrapped', 'on');

    // First paragraph (rows 2..5) is rendered as one joined display block.
    const joinedBlock = document.querySelector<HTMLElement>(
      '[data-testid="txt-scroll"] [data-start-row="2"][data-end-row="5"]',
    );
    expect(joinedBlock).not.toBeNull();
    expect(joinedBlock?.textContent).toContain('single man in possession of a good fortune');

    // Indented verse lines and table rows stay on separate blocks.
    expect(
      document.querySelector('[data-testid="txt-scroll"] [data-start-row="17"][data-end-row="17"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-testid="txt-scroll"] [data-start-row="18"][data-end-row="18"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-testid="txt-scroll"] [data-start-row="20"][data-end-row="20"]'),
    ).not.toBeNull();

    // Selecting across the CRLF joiner preserves exact source bytes with no migration.
    const startSeg = await segmentWith('single man in');
    const endSeg = await segmentWith('possession of a good fortune');
    const startText = startSeg.firstChild as Text;
    const endText = endSeg.firstChild as Text;
    const range = document.createRange();
    range.setStart(startText, startText.data.indexOf('single man in'));
    range.setEnd(endText, endText.data.indexOf('possession') + 'possession'.length);
    const selection = window.getSelection() as Selection;
    selection.removeAllRanges();
    selection.addRange(range);
    act(() => void document.dispatchEvent(new Event('selectionchange')));

    const sel = store.getState().selection;
    expect(sel).not.toBeNull();
    const anchor = sel!.anchor as TxtAnchor;
    expect(new TextDecoder().decode(sourceSlice(encoded, anchor))).toBe(
      'single man in\r\npossession',
    );

    // Toggling "Join wrapped lines" off in Aa restores one-block-per-source-line layout.
    fireEvent.click(screen.getByRole('button', { name: 'Reading appearance' }));
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }));
    const toggle = screen.getByTestId('join-wrapped-lines-switch');
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(toggle);
    expect(viewer).toHaveAttribute('data-join-wrapped', 'off');
    expect(
      document.querySelector('[data-testid="txt-scroll"] [data-start-row="2"][data-end-row="2"]'),
    ).not.toBeNull();
  });

  it('extends a TXT selection via Shift-click after the start row scrolls out of view (#238)', async () => {
    const bytes = documentFixture('sample.txt');
    const { store, documentId } = await setup(bytes);
    render(<Harness store={store} documentId={documentId} />);

    const startSeg = await segmentWith('The quick brown fox');
    const startText = startSeg.firstChild as Text;
    const startOffset = startText.data.indexOf('quick brown fox');

    const origCaretPosition = (
      document as Document & {
        caretPositionFromPoint?: (
          x: number,
          y: number,
        ) => { offsetNode: Node; offset: number } | null;
      }
    ).caretPositionFromPoint;
    let mockCaret: { offsetNode: Node; offset: number } | null = {
      offsetNode: startText,
      offset: startOffset,
    };
    Object.defineProperty(document, 'caretPositionFromPoint', {
      configurable: true,
      value: () => mockCaret,
    });

    try {
      // 1. Plain click at "quick brown fox" (row 5).
      fireEvent.mouseDown(startSeg, { button: 0, clientX: 50, clientY: 50 });
      fireEvent.mouseUp(startSeg, { button: 0, clientX: 50, clientY: 50 });

      // 2. Scroll far down so row 5 unmounts completely from the virtualizer.
      scrollTo(ROW_PX * 95);
      const endSeg = await segmentWith('Filler line 090');
      expect(
        [...scroller().querySelectorAll('[data-unit]')].some((el) =>
          el.textContent?.includes('quick brown fox'),
        ),
      ).toBe(false);

      // 3. Shift-click on "Filler line 090".
      const endText = endSeg.firstChild as Text;
      mockCaret = {
        offsetNode: endText,
        offset: 'Filler line 090'.length,
      };
      fireEvent.mouseDown(endSeg, { button: 0, shiftKey: true, clientX: 120, clientY: 160 });
      fireEvent.mouseUp(endSeg, { button: 0, shiftKey: true, clientX: 120, clientY: 160 });

      await waitFor(() => expect(store.getState().selection).not.toBeNull());
      const active = store.getState().selection!;
      expect(active.text?.slice(0, 40)).toMatch(/^quick brown fox/);
      expect(active.text?.slice(-40)).toMatch(/Filler line 090$/);
      expect(active.text).toContain('Filler line 050');
      const anchor = active.anchor as TxtAnchor;
      expect(new TextDecoder().decode(sourceSlice(bytes, anchor))).toBe(active.text);

      // 4. Excerpting persists the full A..B passage.
      await store.getState().excerptSelection();
      expect(store.getState().annotations).toHaveLength(1);
      expect(store.getState().annotations[0]?.excerptText).toBe(active.text);

      // 5. After annotating clears the anchor, a bare Shift-click without a prior click
      // must select nothing instead of fabricating a wrong start.
      fireEvent.mouseDown(endSeg, { button: 0, shiftKey: true, clientX: 120, clientY: 160 });
      fireEvent.mouseUp(endSeg, { button: 0, shiftKey: true, clientX: 120, clientY: 160 });
      expect(store.getState().selection).toBeNull();
    } finally {
      Object.defineProperty(document, 'caretPositionFromPoint', {
        configurable: true,
        value: origCaretPosition,
      });
    }
  });
});
