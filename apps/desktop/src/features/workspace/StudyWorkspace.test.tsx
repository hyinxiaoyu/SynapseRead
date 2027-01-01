import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MENUS } from '@/features/commands/commands';
import { dispatchEscape } from '@/features/commands/escape';
import {
  commandState,
  forgetRecentCommandRuns,
  runCommand,
  useCommands,
} from '@/features/commands/registry';
import { INFO_NOTICE_MS, NOTICE_FADE_MS } from '@/features/reader/ReaderNotice';
import { TOOLBAR_HEIGHT_PX } from '@/features/reader/ReaderToolbar';
import { useFocusPageOnActivate } from '@/features/reader/focusPage';
import { AUTO_HIDE_DELAY_MS } from '@/features/workspace/UnifiedToolbar';
import { createMemoryBackend, createMemoryBackendWithPreview } from '@/lib/backend/memoryBackend';
import type { MenuItemState, StudyBackend } from '@/lib/backend/types';
import { createStudySyncStore, useStudySyncStore } from '@/stores/useStudySyncStore';
import {
  type AnchorLocation,
  DEFAULT_WORKSPACE_PANE_LAYOUT,
  type DocumentFormat,
  type DocumentViewerProps,
  INITIAL_LAN_SHARE_SNAPSHOT,
} from '@/types/domain';

import { StudyWorkspace } from './StudyWorkspace';

const SAMPLE_ANCHOR: Record<DocumentFormat, AnchorLocation> = {
  pdf: { format: 'pdf', pageIndex: 0, rects: [{ x: 0.1, y: 0.2, width: 0.6, height: 0.04 }] },
  epub: { format: 'epub', cfiRange: 'epubcfi(/6/4!/4/2,/1:0,/1:24)', chapterHref: 'a.xhtml' },
  txt: { format: 'txt', startByteOffset: 0, endByteOffset: 4, lineIndex: 0 },
  md: { format: 'md', astNodeId: 'paragraph-1', offset: 0 },
};

/**
 * These tests are about the Reader <-> MindMap loop, so a small stand-in fulfils
 * the viewer contract. Each real engine is driven by its own tests.
 */
function FakeViewer({
  document,
  isActive,
  highlights,
  jumpRequest,
  onSelectionChange,
  onJumpHandled,
  canUndoAnnotationDelete,
  canUndoAnnotationCommand,
  onUndoAnnotationDelete,
  onExcerptAnnotation,
  onShowAnnotationCard,
}: DocumentViewerProps) {
  const [localState, setLocalState] = useState(0);
  const pageRef = useRef<HTMLDivElement>(null);
  useFocusPageOnActivate(pageRef, isActive);
  const pulsing = jumpRequest?.annotationId;
  useEffect(() => {
    if (!jumpRequest) return;
    const timer = window.setTimeout(() => onJumpHandled(jumpRequest.nonce), 1000);
    return () => window.clearTimeout(timer);
  }, [jumpRequest, onJumpHandled]);
  // Mirror real viewers (`useReaderCommands`): only claim global `edit.undoDelete`
  // when `canUndoAnnotationCommand` grants ownership, while the panel button follows
  // `canUndoAnnotationDelete`.
  const claimsGlobalUndo = canUndoAnnotationCommand ?? Boolean(canUndoAnnotationDelete);
  useCommands(
    claimsGlobalUndo && onUndoAnnotationDelete
      ? {
          'edit.undoDelete': {
            run: onUndoAnnotationDelete,
            enabled: true,
            title: 'Undo Delete Highlight',
          },
        }
      : {},
    isActive,
  );
  if (document.title.includes('corrupted-crash')) {
    throw new Error('corrupted document stream');
  }
  return (
    <div ref={pageRef} tabIndex={-1} data-testid="fake-reader-page">
      <h2>{document.title}</h2>
      <button type="button" onClick={() => setLocalState((value) => value + 1)}>
        Local state of {document.title}: {localState}
      </button>
      <button
        type="button"
        onClick={() =>
          onSelectionChange({
            documentId: document.id,
            anchor: SAMPLE_ANCHOR[document.format],
            text: `Excerpt from ${document.title}`,
            imagePng: null,
          })
        }
      >
        Simulate selection
      </button>
      {canUndoAnnotationDelete && onUndoAnnotationDelete && (
        <button
          type="button"
          aria-label="Undo annotation deletion"
          data-testid="undo-delete-annotation-button"
          onClick={onUndoAnnotationDelete}
        >
          Undo
        </button>
      )}
      <section aria-label="Highlights">
        {highlights.map(({ annotationId }) => (
          <p
            key={annotationId}
            data-annotation-id={annotationId}
            className={pulsing === annotationId ? 'anchor-pulse' : undefined}
          >
            {onExcerptAnnotation && (
              <button type="button" onClick={() => onExcerptAnnotation(annotationId)}>
                Promote {annotationId}
              </button>
            )}
            {onShowAnnotationCard && (
              <button type="button" onClick={() => onShowAnnotationCard(annotationId)}>
                Show card {annotationId}
              </button>
            )}
          </p>
        ))}
      </section>
    </div>
  );
}

vi.mock('@/features/reader/viewerRegistry', () => ({
  viewerRegistry: new Proxy({}, { get: () => FakeViewer }),
}));

// The memory backend behind the singleton store outlives each reset, so a test
// may reload cards from earlier tests: assert on the newest one.
const initialState = useStudySyncStore.getState();

describe('StudyWorkspace', () => {
  beforeEach(() => {
    for (const id of [...useStudySyncStore.getState().openDocumentIds]) {
      useStudySyncStore.getState().closeDocument(id);
    }
    useStudySyncStore.getState().setImmersive(false);
    useStudySyncStore.getState().setPaneLayout(DEFAULT_WORKSPACE_PANE_LAYOUT);
    useStudySyncStore.setState(initialState, true);
    forgetRecentCommandRuns();
  });

  const renderReady = async () => {
    render(<StudyWorkspace />);
    return screen.findByRole('region', { name: 'Document reader' });
  };

  it('starts with MindMap and inspector hidden for full-screen reading, and toggles them', async () => {
    await renderReady();
    expect(screen.getByRole('region', { name: 'MindMap canvas' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Card inspector' })).toBeInTheDocument();

    const showMindMap = screen.getByRole('button', { name: 'Show MindMap' });
    const showInspector = screen.getByRole('button', { name: 'Show inspector' });
    expect(showMindMap).toHaveAttribute('aria-pressed', 'false');
    expect(showInspector).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(showMindMap);
    expect(screen.getByRole('button', { name: 'Hide MindMap' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    fireEvent.click(showInspector);
    expect(screen.getByRole('button', { name: 'Hide inspector' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('labels a session that will not be saved', async () => {
    await renderReady();
    expect(screen.getByText(/nothing is saved/i)).toBeInTheDocument();
  });

  it('only enables excerpting while something is selected', async () => {
    await renderReady();
    const excerpt = screen.getByRole('button', { name: 'Excerpt to MindMap' });
    expect(excerpt).toBeDisabled();
    // Inactive, it is a ghost button whose tooltip says why, not a dark primary one.
    expect(excerpt).toHaveAttribute('aria-description', expect.stringMatching(/select text/i));
    expect(screen.getByTestId('excerpt-button-wrapper')).toHaveAttribute(
      'title',
      expect.stringMatching(/select text/i),
    );
    expect(excerpt.className).not.toMatch(/\bbg-primary\b/);

    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Simulate selection' }));
    expect(excerpt).toBeEnabled();
    expect(excerpt).not.toHaveAttribute('aria-description');
    expect(excerpt.className).toMatch(/\bbg-primary\b/);
  });

  it('runs selection -> excerpt -> highlight -> inspector', async () => {
    await renderReady();
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Simulate selection' }));
    fireEvent.click(screen.getByRole('button', { name: 'Excerpt to MindMap' }));

    const highlights = await screen.findByRole('region', { name: 'Highlights' });
    expect(highlights.querySelector('[data-annotation-id]')).not.toBeNull();
    expect(screen.getByLabelText('Title')).toHaveValue(
      useStudySyncStore.getState().cards.at(-1)?.title,
    );
    expect(screen.getByRole('button', { name: 'Excerpt to MindMap' })).toBeDisabled();
  });

  describe('excerpt confirmation (#98)', () => {
    const excerpt = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Simulate selection' }));
      fireEvent.click(screen.getByRole('button', { name: 'Excerpt to MindMap' }));
    };

    it('announces an excerpt while the MindMap is collapsed, and Show opens it at the card', async () => {
      await renderReady();
      // The live region is mounted empty before any excerpt so AT sees updates.
      const status = screen.getByTestId('excerpt-status');
      expect(status).toHaveAttribute('role', 'status');
      expect(status).toHaveTextContent('');

      await excerpt();

      const notice = await screen.findByTestId('excerpt-added-notice');
      expect(notice).toHaveAttribute('data-tone', 'info');
      expect(notice).toHaveTextContent('Added to MindMap');
      expect(within(notice).queryByRole('status')).toBeNull();
      expect(screen.getByTestId('excerpt-status')).toBe(status);
      expect(status).toHaveTextContent('Added to MindMap');
      const reader = screen.getByRole('region', { name: 'Document reader' });
      expect(reader).toContainElement(notice);
      expect(reader.querySelector('header')).not.toContainElement(notice);
      expect(screen.getByRole('region', { name: 'Card inspector' })).not.toContainElement(notice);
      expect(screen.getByRole('region', { name: 'MindMap canvas' })).not.toContainElement(notice);

      const newest = useStudySyncStore.getState().nodes.at(-1)?.id;
      // Something else selected meanwhile; Show still lands on the new card.
      act(() => useStudySyncStore.setState({ selectedNodeId: null }));
      fireEvent.click(within(notice).getByRole('button', { name: 'Show' }));

      expect(screen.getByRole('button', { name: 'Hide MindMap' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(screen.queryByTestId('excerpt-added-notice')).not.toBeInTheDocument();
      expect(useStudySyncStore.getState().selectedNodeId).toBe(newest);
      // Showing it is not choosing it as the parent for the next excerpt.
      expect(useStudySyncStore.getState().nestingTargetNodeId).toBeNull();
      expect(document.querySelector(`.react-flow__node[data-id="${newest}"]`)).toHaveClass(
        'selected',
      );
    });

    it('clears and repopulates the same status node on consecutive excerpts', async () => {
      await renderReady();
      const status = screen.getByTestId('excerpt-status');
      const seenTexts: string[] = [];
      const observer = new MutationObserver(() => {
        seenTexts.push(status.textContent ?? '');
      });
      observer.observe(status, { childList: true, characterData: true, subtree: true });
      try {
        await excerpt();
        await waitFor(() => expect(status).toHaveTextContent('Added to MindMap'));

        fireEvent.click(screen.getByRole('button', { name: 'Simulate selection' }));
        fireEvent.click(screen.getByRole('button', { name: 'Excerpt to MindMap' }));
        await waitFor(() =>
          expect(seenTexts).toEqual(['Added to MindMap', '', 'Added to MindMap']),
        );
        expect(screen.getByTestId('excerpt-status')).toBe(status);
      } finally {
        observer.disconnect();
      }
    });

    it('drops the pending reveal when the notice is closed', async () => {
      await renderReady();
      await excerpt();

      fireEvent.click(
        within(await screen.findByTestId('excerpt-added-notice')).getByRole('button', {
          name: 'Close notice',
        }),
      );

      expect(screen.queryByTestId('excerpt-added-notice')).not.toBeInTheDocument();
      expect(useStudySyncStore.getState().revealRequest).toBeNull();
    });

    it('shows no notice while the MindMap is open', async () => {
      // The canvas has a size, so it can reveal the card itself.
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
      ) {
        const size = this.classList.contains('react-flow')
          ? { width: 800, height: 600 }
          : { width: 0, height: 0 };
        return DOMRect.fromRect({ x: 0, y: 0, ...size });
      });
      await renderReady();
      fireEvent.click(screen.getByRole('button', { name: 'Show MindMap' }));
      await excerpt();

      await vi.waitFor(() => expect(useStudySyncStore.getState().revealRequest).toBeNull());
      expect(screen.queryByTestId('excerpt-added-notice')).not.toBeInTheDocument();
    });

    it('reports a failed excerpt through the error banner, not the notice', async () => {
      await renderReady();
      fireEvent.click(screen.getByRole('button', { name: 'Open' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Simulate selection' }));
      // As the store does when the write fails: an error, and nothing to reveal.
      act(() =>
        useStudySyncStore.setState({
          excerptSelection: async () => {
            useStudySyncStore.setState({ error: 'disk full' });
          },
        }),
      );
      fireEvent.click(screen.getByRole('button', { name: 'Excerpt to MindMap' }));

      expect(await screen.findByRole('alert')).toHaveTextContent('disk full');
      expect(screen.queryByTestId('excerpt-added-notice')).not.toBeInTheDocument();
    });

    it('announces an excerpt politely during focus mode without a visible banner until focus mode ends', async () => {
      await renderReady();
      const status = screen.getByTestId('excerpt-status');
      expect(status).toHaveTextContent('');
      fireEvent.click(screen.getByRole('button', { name: 'Open' }));
      await screen.findByRole('tab');
      fireEvent.keyDown(window, { key: 'F', code: 'KeyF', metaKey: true, shiftKey: true });
      expect(useStudySyncStore.getState().immersive).toBe(true);

      fireEvent.click(await screen.findByRole('button', { name: 'Simulate selection' }));
      fireEvent.keyDown(window, { key: 'E', code: 'KeyE', metaKey: true, shiftKey: true });

      await waitFor(() => expect(status).toHaveTextContent('Added to MindMap'));
      expect(screen.getByTestId('excerpt-status')).toBe(status);
      expect(status).toHaveClass('sr-only');
      expect(screen.queryByTestId('excerpt-added-notice')).not.toBeInTheDocument();

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(useStudySyncStore.getState().immersive).toBe(false);
      const notice = await screen.findByTestId('excerpt-added-notice');
      expect(notice).toBeVisible();
      expect(within(notice).queryByRole('status')).toBeNull();
    });

    it('shows the active nesting target in the reader toolbar and notice, and lets the reader clear it while MindMap is hidden (#127)', async () => {
      await renderReady();
      const initialNodeCount = useStudySyncStore.getState().nodes.length;
      const initialEdgeCount = useStudySyncStore.getState().edges.length;
      await excerpt();
      await waitFor(() =>
        expect(useStudySyncStore.getState().nodes).toHaveLength(initialNodeCount + 1),
      );
      const parentNode = useStudySyncStore.getState().nodes.at(-1)!;
      const parentCard = useStudySyncStore
        .getState()
        .cards.find((candidate) => candidate.id === parentNode.cardId)!;

      // Deliberately selecting the card makes it the nesting target even with MindMap collapsed.
      act(() => useStudySyncStore.getState().selectNode(parentNode.id));

      const excerptBtn = screen.getByTestId('excerpt-button');
      expect(excerptBtn).toHaveAccessibleName(`Excerpt under ‘${parentCard.title}’`);
      expect(screen.getByTestId('excerpt-button-wrapper')).toHaveAttribute(
        'title',
        expect.stringContaining(`Excerpt under ‘${parentCard.title}’`),
      );

      // Excerpting while MindMap is hidden announces and shows "Added under ‘<title>’".
      fireEvent.click(screen.getByRole('button', { name: 'Simulate selection' }));
      fireEvent.click(excerptBtn);

      await waitFor(() =>
        expect(screen.getByTestId('excerpt-added-notice')).toHaveTextContent(
          `Added under ‘${parentCard.title}’`,
        ),
      );
      await waitFor(() =>
        expect(screen.getByTestId('excerpt-status')).toHaveTextContent(
          `Added under ‘${parentCard.title}’`,
        ),
      );
      expect(useStudySyncStore.getState().nodes).toHaveLength(initialNodeCount + 2);
      expect(useStudySyncStore.getState().nodes.at(-1)?.parentNodeId).toBe(parentNode.id);
      expect(useStudySyncStore.getState().edges).toHaveLength(initialEdgeCount + 1);

      // Reader clears the nesting target directly from the toolbar without opening MindMap.
      fireEvent.click(screen.getByRole('button', { name: 'Simulate selection' }));
      const clearBtn = screen.getByTestId('clear-nesting-target-button');
      expect(clearBtn).toHaveAccessibleName(`Clear nesting target ‘${parentCard.title}’`);
      fireEvent.click(clearBtn);

      expect(useStudySyncStore.getState().nestingTargetNodeId).toBeNull();
      // Selection stays alive so the reader can immediately excerpt as a new root.
      expect(useStudySyncStore.getState().selection).not.toBeNull();
      expect(screen.getByTestId('excerpt-button')).toHaveAccessibleName('Excerpt to MindMap');
      expect(screen.queryByTestId('clear-nesting-target-button')).toBeNull();

      fireEvent.click(screen.getByTestId('excerpt-button'));
      await waitFor(() =>
        expect(useStudySyncStore.getState().nodes).toHaveLength(initialNodeCount + 3),
      );
      expect(useStudySyncStore.getState().nodes.at(-1)?.parentNodeId).toBeNull();
      expect(useStudySyncStore.getState().edges).toHaveLength(initialEdgeCount + 1);
      await waitFor(() =>
        expect(screen.getByTestId('excerpt-added-notice')).toHaveTextContent('Added to MindMap'),
      );
    });
  });

  describe('card deleted notice (#123)', () => {
    const excerpt = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Simulate selection' }));
      fireEvent.click(screen.getByRole('button', { name: 'Excerpt to MindMap' }));
      await waitFor(() => expect(useStudySyncStore.getState().selectedNodeId).not.toBeNull());
    };

    it('gets its own node and timer when it replaces a fading excerpt notice, and Undo restores the card', async () => {
      // Advancing with the clock keeps the memory backend's promises moving.
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        await renderReady();
        const status = screen.getByTestId('card-deleted-status');
        expect(status).toHaveTextContent('');
        // MindMap hidden, Inspector open.
        fireEvent.click(screen.getByRole('button', { name: 'Show inspector' }));
        await excerpt();
        const cardId = useStudySyncStore.getState().cards.at(-1)?.id;
        const cardCount = useStudySyncStore.getState().cards.length;

        const excerptNotice = await screen.findByTestId('excerpt-added-notice');
        act(() => void vi.advanceTimersByTime(INFO_NOTICE_MS));
        expect(excerptNotice).toHaveAttribute('data-fading', 'true');

        fireEvent.click(screen.getByRole('button', { name: /Delete Card/ }));
        const deletedNotice = await screen.findByTestId('card-deleted-notice');
        expect(useStudySyncStore.getState().cards).toHaveLength(cardCount - 1);
        expect(deletedNotice).not.toBe(excerptNotice);
        expect(deletedNotice).not.toHaveAttribute('data-fading');
        expect(screen.queryByTestId('excerpt-added-notice')).not.toBeInTheDocument();
        expect(screen.getByTestId('card-deleted-status')).toBe(status);
        await waitFor(() => expect(status).toHaveTextContent('Card deleted'));

        // Well past the excerpt notice's fade, Undo is still there.
        act(() => void vi.advanceTimersByTime(NOTICE_FADE_MS * 2));
        expect(screen.getByTestId('card-deleted-notice')).toBe(deletedNotice);
        expect(deletedNotice).not.toHaveAttribute('data-fading');

        fireEvent.click(within(deletedNotice).getByRole('button', { name: 'Undo' }));
        await waitFor(() =>
          expect(useStudySyncStore.getState().cards.map((card) => card.id)).toContain(cardId),
        );
        expect(useStudySyncStore.getState().cards).toHaveLength(cardCount);

        // Its own timer: a full info interval, not what was left of the excerpt's.
        fireEvent.click(screen.getByRole('button', { name: /Delete Card/ }));
        const again = await screen.findByTestId('card-deleted-notice');
        act(() => void vi.advanceTimersByTime(INFO_NOTICE_MS - 100));
        expect(again).not.toHaveAttribute('data-fading');
        act(() => void vi.advanceTimersByTime(200));
        expect(again).toHaveAttribute('data-fading', 'true');
      } finally {
        vi.useRealTimers();
      }
    });

    it('shows Undo at once in focus mode, after a canvas Backspace on a map reopened from the toolbar', async () => {
      // The canvas has a size, so React Flow lays out and the card can be focused.
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
      ) {
        const size = this.classList.contains('react-flow')
          ? { width: 800, height: 600 }
          : { width: 0, height: 0 };
        return DOMRect.fromRect({ x: 0, y: 0, ...size });
      });
      await renderReady();
      await excerpt();
      const cardId = useStudySyncStore.getState().cards.at(-1)?.id;
      const nodeId = useStudySyncStore.getState().selectedNodeId;
      const cardCount = useStudySyncStore.getState().cards.length;

      fireEvent.keyDown(window, { key: 'F', code: 'KeyF', metaKey: true, shiftKey: true });
      expect(useStudySyncStore.getState().immersive).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: 'Show MindMap' }));
      await screen.findByRole('button', { name: 'Hide MindMap' });

      const card = await waitFor(() => {
        const element = document.querySelector<HTMLElement>(
          `.react-flow__node[data-id="${nodeId}"]`,
        );
        expect(element).not.toBeNull();
        return element as HTMLElement;
      });
      card.focus();
      fireEvent.keyDown(card, { key: 'Backspace', code: 'Backspace' });

      const notice = await screen.findByTestId('card-deleted-notice');
      expect(useStudySyncStore.getState().immersive).toBe(true);
      expect(useStudySyncStore.getState().cards).toHaveLength(cardCount - 1);
      expect(notice).toBeVisible();
      expect(notice.parentElement).toHaveStyle({ top: `${8 + TOOLBAR_HEIGHT_PX}px` });
      expect(screen.getByRole('region', { name: 'Document reader' })).toContainElement(notice);
      expect(screen.getByTestId('card-deleted-status')).toHaveTextContent('Card deleted');
      // Focus mode still defers the excerpt notice; only the deletion shows.
      expect(screen.queryByTestId('excerpt-added-notice')).not.toBeInTheDocument();

      fireEvent.click(within(notice).getByRole('button', { name: 'Undo' }));
      await waitFor(() =>
        expect(useStudySyncStore.getState().cards.map((entry) => entry.id)).toContain(cardId),
      );
      expect(useStudySyncStore.getState().immersive).toBe(true);
      expect(screen.queryByTestId('card-deleted-notice')).not.toBeInTheDocument();
    });
  });

  it('pulses the source highlight on a jump, then completes it', async () => {
    await renderReady();
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Simulate selection' }));
    fireEvent.click(screen.getByRole('button', { name: 'Excerpt to MindMap' }));
    const highlights = await screen.findByRole('region', { name: 'Highlights' });

    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole('button', { name: /^Jump to this excerpt/ }));
      expect(useStudySyncStore.getState().jumpRequest).not.toBeNull();
      expect(highlights.querySelector('.anchor-pulse')).not.toBeNull();

      act(() => void vi.advanceTimersByTime(2000));
      expect(highlights.querySelector('.anchor-pulse')).toBeNull();
      expect(useStudySyncStore.getState().jumpRequest).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps each tab mounted, with its state, across a tab switch', async () => {
    await renderReady();
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    const firstState = await screen.findByRole('button', { name: /Local state of/ });
    fireEvent.click(firstState);
    expect(firstState).toHaveTextContent(': 1');

    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(2));
    // Hidden, so it leaves the accessibility tree, but not unmounted.
    expect(firstState).toBeInTheDocument();
    expect(firstState).not.toBeVisible();

    fireEvent.click(screen.getAllByRole('tab')[0] as HTMLElement);
    expect(firstState).toBeVisible();
    expect(firstState).toHaveTextContent(': 1');
  });

  it('saves card edits when the selection moves on without a blur', async () => {
    await renderReady();
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Simulate selection' }));
    fireEvent.click(screen.getByRole('button', { name: 'Excerpt to MindMap' }));

    const notes = await screen.findByLabelText('Notes');
    fireEvent.change(notes, { target: { value: 'unsaved thought' } });
    act(() => useStudySyncStore.getState().selectNode(null));

    await vi.waitFor(() =>
      expect(useStudySyncStore.getState().cards.at(-1)?.markdownNotes).toBe('unsaved thought'),
    );
  });

  it('shows store errors until dismissed', async () => {
    await renderReady();
    act(() => useStudySyncStore.setState({ error: 'disk full' }));
    expect(screen.getByRole('alert')).toHaveTextContent('disk full');

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss error' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows a drop indicator on file drag and opens dropped files automatically', async () => {
    await renderReady();
    const main = screen.getByRole('main');
    const file = new File(['dropped text content'], 'dropped-note.txt', { type: 'text/plain' });

    fireEvent.dragEnter(main, {
      dataTransfer: { files: [file], types: ['Files'] },
    });
    expect(screen.getByRole('status', { name: 'Drop files to open' })).toHaveTextContent(
      'Drop PDF, EPUB, TXT, or Markdown files to open',
    );

    fireEvent.drop(main, {
      dataTransfer: { files: [file], types: ['Files'] },
    });
    expect(screen.queryByRole('status', { name: 'Drop files to open' })).not.toBeInTheDocument();

    expect(await screen.findByRole('tab', { name: 'dropped-note' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByRole('heading', { name: 'dropped-note' })).toBeInTheDocument();
  });

  it('opens a dropped Markdown file as a readable text document (#99)', async () => {
    await renderReady();
    const main = screen.getByRole('main');
    const file = new File(['# Notes\n\nRead me.\n'], 'README.md', { type: 'text/markdown' });

    fireEvent.drop(main, { dataTransfer: { files: [file], types: ['Files'] } });

    expect(await screen.findByRole('tab', { name: 'README' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const opened = useStudySyncStore.getState().documents.find((d) => d.title === 'README');
    expect(opened?.format).toBe('txt');
    expect(screen.queryByText(/Markdown support arrives/)).not.toBeInTheDocument();
  });

  it('lists recent documents with continue-reading progress and reopens them on click', async () => {
    await renderReady();
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    const firstTab = await screen.findByRole('tab');
    const firstTitle = firstTab.textContent ?? '';
    const firstDocId = useStudySyncStore.getState().activeDocumentId as string;

    act(() => {
      useStudySyncStore.getState().reportCursor(firstDocId, {
        format: 'txt',
        startByteOffset: 120,
        endByteOffset: 160,
        lineIndex: 14,
      });
    });

    fireEvent.click(screen.getByRole('button', { name: `Close ${firstTitle}` }));
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();

    const emptyRecent = screen.getByTestId('empty-state-recent-documents');
    expect(emptyRecent).toHaveTextContent(firstTitle);
    expect(emptyRecent).toHaveTextContent('Continue reading · Line 15');

    // An EPUB position names a chapter file; Recent leaves it out rather than show it.
    act(() => {
      useStudySyncStore.getState().reportCursor(firstDocId, {
        format: 'epub',
        cfiRange: 'epubcfi(/6/4!/4/2/1:0)',
        chapterHref: 'OEBPS/chapter1.xhtml',
      });
    });
    expect(emptyRecent).toHaveTextContent('Continue reading');
    expect(emptyRecent).not.toHaveTextContent('chapter1.xhtml');

    const recentButtons = screen.getAllByTestId('recent-document-item');
    const targetButton = recentButtons.find((btn) => btn.textContent?.includes(firstTitle));
    expect(targetButton).toBeDefined();
    fireEvent.click(targetButton as HTMLElement);

    expect(await screen.findByRole('tab', { name: firstTitle })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('isolates a broken document tab behind an error boundary without blocking other open tabs', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await renderReady();
      const main = screen.getByRole('main');
      const healthy = new File(['healthy content'], 'healthy-doc.txt', { type: 'text/plain' });
      const broken = new File(['corrupt'], 'corrupted-crash.txt', { type: 'text/plain' });

      fireEvent.drop(main, {
        dataTransfer: { files: [healthy, broken], types: ['Files'] },
      });

      const fallback = await screen.findByTestId('broken-document-fallback');
      expect(fallback).toHaveTextContent('Could not render corrupted-crash');
      expect(fallback).toHaveTextContent('corrupted document stream');

      // Switching to the healthy tab works normally despite the broken sibling tab.
      fireEvent.click(screen.getByRole('tab', { name: 'healthy-doc' }));
      expect(screen.getByRole('heading', { name: 'healthy-doc' })).toBeVisible();

      // Switch back to the broken tab and close it via the fallback button.
      fireEvent.click(screen.getByRole('tab', { name: 'corrupted-crash' }));
      fireEvent.click(screen.getByRole('button', { name: 'Close tab' }));
      await waitFor(() =>
        expect(screen.queryByRole('tab', { name: 'corrupted-crash' })).not.toBeInTheDocument(),
      );
      expect(screen.getByRole('heading', { name: 'healthy-doc' })).toBeVisible();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('supports Cmd/Ctrl+O and Cmd/Ctrl+W shortcuts and ignores them inside editable fields', async () => {
    await renderReady();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();

    // Cmd+O opens a document.
    fireEvent.keyDown(window, { key: 'o', metaKey: true });
    const tab = await screen.findByRole('tab');
    expect(tab).toBeInTheDocument();

    // Open a selection and excerpt so the card inspector shows editable inputs.
    fireEvent.click(await screen.findByRole('button', { name: 'Simulate selection' }));
    fireEvent.click(screen.getByRole('button', { name: 'Excerpt to MindMap' }));
    const titleInput = await screen.findByLabelText('Title');

    // Pressing Cmd+W or Ctrl+O inside an input must be ignored by workspace shortcuts.
    const tabCountBefore = screen.getAllByRole('tab').length;
    fireEvent.keyDown(titleInput, { key: 'w', metaKey: true });
    fireEvent.keyDown(titleInput, { key: 'o', ctrlKey: true });
    expect(screen.getAllByRole('tab')).toHaveLength(tabCountBefore);

    // Pressing Cmd+W outside editable fields closes the active document tab.
    fireEvent.keyDown(window, { key: 'w', metaKey: true });
    await waitFor(() => expect(screen.queryByRole('tab')).not.toBeInTheDocument());
  });

  it('shows source recovery dialog for missing and changed files, preserves notes, and recovers on relink', async () => {
    await renderReady();
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    const tab = await screen.findByRole('tab');
    const docTitle = tab.textContent ?? '';
    const docId = useStudySyncStore.getState().activeDocumentId as string;

    // Create an excerpt so there is a preserved annotation to display in the recovery view.
    fireEvent.click(await screen.findByRole('button', { name: 'Simulate selection' }));
    fireEvent.click(screen.getByRole('button', { name: 'Excerpt to MindMap' }));
    await screen.findByRole('region', { name: 'Highlights' });

    // Simulate the source file becoming missing on disk: viewer is replaced by SourceRecoveryDialog,
    // and preserved notes are shown.
    act(() => {
      useStudySyncStore.setState((prev) => ({
        documentSourceStatuses: {
          ...prev.documentSourceStatuses,
          [docId]: {
            documentId: docId,
            state: 'missing',
            currentFileHash: null,
            fileSizeBytes: null,
          },
        },
      }));
    });

    const missingDialog = await screen.findByTestId('source-recovery-dialog');
    expect(missingDialog).toHaveAttribute('data-source-state', 'missing');
    expect(missingDialog).toHaveTextContent(
      `${docTitle} could not be found at its original location`,
    );
    expect(screen.getByTestId('preserved-notes-summary')).toHaveTextContent(
      `Excerpt from ${docTitle}`,
    );
    expect(screen.queryByTestId('confirm-changed-file-button')).not.toBeInTheDocument();

    // Simulate the source file being modified in-place on disk (`changed` state):
    // both `Relink file…` and `Use updated file` are offered, and stale anchors are not silently applied.
    act(() => {
      useStudySyncStore.setState((prev) => ({
        documentSourceStatuses: {
          ...prev.documentSourceStatuses,
          [docId]: {
            documentId: docId,
            state: 'changed',
            currentFileHash: 'modified-hash',
            fileSizeBytes: 512,
          },
        },
      }));
    });

    const changedDialog = await screen.findByTestId('source-recovery-dialog');
    expect(changedDialog).toHaveAttribute('data-source-state', 'changed');
    expect(changedDialog).toHaveTextContent(`${docTitle} has changed on disk`);
    const confirmBtn = screen.getByTestId('confirm-changed-file-button');
    fireEvent.click(confirmBtn);

    await waitFor(() =>
      expect(screen.queryByTestId('source-recovery-dialog')).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('heading', { name: docTitle })).toBeVisible();
  });

  it('supports keyboard-only tab navigation, roving tabIndex, tabpanel ARIA linkage, and Escape menu dismissal', async () => {
    await renderReady();
    // Open three tabs.
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(3));

    const tabs = screen.getAllByRole('tab');
    const [tab0, tab1, tab2] = tabs as [HTMLElement, HTMLElement, HTMLElement];

    // Active tab (tab2) has tabIndex=0 and aria-selected=true; inactive tabs have tabIndex=-1.
    expect(tab2).toHaveAttribute('aria-selected', 'true');
    expect(tab2).toHaveAttribute('tabIndex', '0');
    expect(tab0).toHaveAttribute('tabIndex', '-1');
    expect(tab1).toHaveAttribute('tabIndex', '-1');

    // Verify tab <-> tabpanel ARIA linkage.
    const controlledPanelId = tab2.getAttribute('aria-controls') as string;
    const controlledPanel = document.getElementById(controlledPanelId);
    expect(controlledPanel).not.toBeNull();
    expect(controlledPanel).toHaveAttribute('role', 'tabpanel');
    expect(controlledPanel).toHaveAttribute('aria-labelledby', tab2.id);

    // ArrowRight wraps from tab2 -> tab0 and focuses tab0.
    tab2.focus();
    fireEvent.keyDown(tab2, { key: 'ArrowRight' });
    expect(tab0).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(tab0);

    // ArrowLeft wraps from tab0 -> tab2.
    fireEvent.keyDown(tab0, { key: 'ArrowLeft' });
    expect(tab2).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(tab2);

    // Home jumps to tab0; End jumps to tab2.
    fireEvent.keyDown(tab2, { key: 'Home' });
    expect(tab0).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(tab0, { key: 'End' });
    expect(tab2).toHaveAttribute('aria-selected', 'true');

    // Recent documents menu closes on Escape.
    fireEvent.click(screen.getByTestId('recent-documents-toggle'));
    expect(await screen.findByTestId('recent-documents-menu')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('recent-documents-menu')).not.toBeInTheDocument();
  });

  it('puts the reader controls in one unified toolbar above the tab bar', async () => {
    await renderReady();
    const toolbar = screen.getByTestId('unified-toolbar');
    // The toolbar is the first band, the tabs the second; the product name is
    // left to the window title.
    expect(screen.queryByText('SynapseRead')).not.toBeInTheDocument();
    expect(toolbar).toHaveTextContent('My Notebook');
    const mindMap = screen.getByRole('button', { name: 'Show MindMap' });
    expect(toolbar).toContainElement(mindMap);
    expect(mindMap.getAttribute('title')).toMatch(/^Show MindMap \((⇧⌘M|Ctrl\+Shift\+M)\)$/);

    fireEvent.keyDown(window, { key: 'o', metaKey: true });
    await screen.findByRole('tab');
    expect(screen.getByRole('tablist').closest('header')).not.toBe(toolbar);
    expect(toolbar).not.toHaveTextContent('My Notebook');
  });

  it('runs native menu choices as commands and keeps menu items in step with what applies', async () => {
    let chooseMenuItem: (commandId: string) => void = () => undefined;
    const setMenuItemStates = vi.fn<(states: readonly MenuItemState[]) => Promise<void>>(
      async () => undefined,
    );
    useStudySyncStore.setState({
      onMenuCommand: (listener) => {
        chooseMenuItem = listener;
        return () => undefined;
      },
      setMenuItemStates,
    });
    await renderReady();

    const latestState = (id: string) =>
      setMenuItemStates.mock.calls
        .flatMap(([states]) => states)
        .filter((state) => state?.id === id)
        .at(-1);
    await waitFor(() =>
      expect(latestState('file.open')).toEqual({ id: 'file.open', enabled: true }),
    );
    expect(latestState('file.closeTab')).toEqual({ id: 'file.closeTab', enabled: false });
    expect(latestState('view.rotateLeft')).toEqual({ id: 'view.rotateLeft', enabled: false });

    act(() => chooseMenuItem('file.open'));
    expect(await screen.findByRole('tab')).toBeInTheDocument();
    await waitFor(() =>
      expect(latestState('file.closeTab')).toEqual({ id: 'file.closeTab', enabled: true }),
    );

    act(() => chooseMenuItem('window.mindMap'));
    expect(screen.getByRole('button', { name: 'Hide MindMap' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await waitFor(() =>
      expect(latestState('window.mindMap')).toEqual({
        id: 'window.mindMap',
        enabled: true,
        title: 'Hide MindMap',
      }),
    );

    // Ids that are not app commands (predefined items) are ignored.
    act(() => chooseMenuItem('copy'));
    act(() => chooseMenuItem('file.closeTab'));
    await waitFor(() => expect(screen.queryByRole('tab')).not.toBeInTheDocument());
  });

  it('enters focus mode, collapsing panes and tabs, and Esc restores them', async () => {
    await renderReady();
    fireEvent.keyDown(window, { key: 'o', metaKey: true });
    await screen.findByRole('tab');
    fireEvent.click(screen.getByRole('button', { name: 'Show MindMap' }));
    expect(screen.getByRole('button', { name: 'Hide MindMap' })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'F', code: 'KeyF', metaKey: true, shiftKey: true });
    expect(useStudySyncStore.getState().immersive).toBe(true);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Show MindMap' })).toBeInTheDocument(),
    );
    expect(screen.getByRole('tablist').closest('header')).toHaveClass('hidden');
    expect(screen.getByTestId('unified-toolbar')).toHaveAttribute('data-immersive', 'true');
    expect(screen.getByRole('button', { name: 'Exit focus mode' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Esc first closes what is open (here, Help ▸ Keyboard Shortcuts) and stays in focus mode.
    fireEvent.keyDown(window, { key: '/', code: 'Slash', metaKey: true });
    expect(screen.getByTestId('keyboard-shortcuts-dialog')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('keyboard-shortcuts-dialog')).not.toBeInTheDocument();
    expect(useStudySyncStore.getState().immersive).toBe(true);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useStudySyncStore.getState().immersive).toBe(false);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Hide MindMap' })).toBeInTheDocument(),
    );
    expect(screen.getByRole('tablist').closest('header')).not.toHaveClass('hidden');
  });

  it('lets Esc leave focus mode even when focus stayed inside the collapsed MindMap', async () => {
    await renderReady();
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Simulate selection' }));
    fireEvent.click(screen.getByRole('button', { name: 'Excerpt to MindMap' }));
    fireEvent.click(screen.getByRole('button', { name: 'Show MindMap' }));
    expect(screen.getByRole('button', { name: 'Hide MindMap' })).toBeInTheDocument();

    const mindMapPane = document.querySelector('.react-flow__pane') as HTMLElement;
    fireEvent.keyDown(window, { key: 'F', code: 'KeyF', metaKey: true, shiftKey: true });
    expect(useStudySyncStore.getState().immersive).toBe(true);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Show MindMap' })).toBeInTheDocument(),
    );

    // Even if focus remained inside the collapsed MindMap panel with a selected card,
    // Esc reaches focusMode instead of being swallowed by the hidden MindMap layer.
    const selectedBefore = useStudySyncStore.getState().selectedNodeId;
    expect(selectedBefore).not.toBeNull();
    fireEvent.keyDown(mindMapPane, { key: 'Escape' });
    expect(useStudySyncStore.getState().immersive).toBe(false);
    expect(useStudySyncStore.getState().selectedNodeId).toBe(selectedBefore);
  });

  it('leaves focus mode on Esc forwarded from a chapter frame, but not on Esc in a text field', async () => {
    await renderReady();
    fireEvent.keyDown(window, { key: 'o', metaKey: true });
    await screen.findByRole('tab');
    fireEvent.keyDown(window, { key: 'F', code: 'KeyF', metaKey: true, shiftKey: true });
    expect(useStudySyncStore.getState().immersive).toBe(true);

    // Text entry keeps its own Esc.
    const field = document.createElement('input');
    document.body.append(field);
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(useStudySyncStore.getState().immersive).toBe(true);
    field.remove();

    // An EPUB chapter is another document: its keys reach the app only as the
    // reader forwards them.
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const chapter = frame.contentDocument as Document;
    chapter.addEventListener('keydown', (event) => dispatchEscape(event));
    act(() => {
      chapter.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(useStudySyncStore.getState().immersive).toBe(false);
    frame.remove();
  });

  it('closes a toolbar menu when focus moves into a chapter frame, so a forwarded Esc still leaves focus mode', async () => {
    await renderReady();
    fireEvent.keyDown(window, { key: 'o', metaKey: true });
    await screen.findByRole('tab');
    fireEvent.keyDown(window, { key: 'F', code: 'KeyF', metaKey: true, shiftKey: true });
    expect(useStudySyncStore.getState().immersive).toBe(true);
    fireEvent.click(screen.getByTestId('recent-documents-toggle'));
    expect(await screen.findByTestId('recent-documents-menu')).toBeInTheDocument();

    // A click into the chapter moves focus to its iframe and blurs this window,
    // without any pointerdown reaching it.
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const chapter = frame.contentDocument as Document;
    chapter.addEventListener('keydown', (event) => dispatchEscape(event));
    frame.focus();
    expect(document.activeElement).toBe(frame);
    act(() => {
      window.dispatchEvent(new FocusEvent('blur'));
    });
    expect(screen.queryByTestId('recent-documents-menu')).not.toBeInTheDocument();

    act(() => {
      chapter.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(useStudySyncStore.getState().immersive).toBe(false);
    frame.remove();
  });

  it('toggles full screen from its shortcut and retitles the command', async () => {
    const setFullscreen = vi.fn(async (fullscreen: boolean) => {
      useStudySyncStore.setState({ fullscreen });
    });
    useStudySyncStore.setState({ setFullscreen });
    await renderReady();

    // ⌃⌘F on macOS; F11 here, as on Windows and Linux.
    fireEvent.keyDown(window, { key: 'F11', code: 'F11' });
    expect(setFullscreen).toHaveBeenLastCalledWith(true);
    expect(await screen.findByRole('button', { name: 'Exit full screen' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Exit full screen' }));
    expect(setFullscreen).toHaveBeenLastCalledWith(false);
  });

  describe('opening Inspector from a card and persisting pane layout (#119)', () => {
    it('does not open Inspector on excerpt, opens it on double-click or Edit Card, and focuses Notes', async () => {
      await renderReady();
      fireEvent.click(screen.getByRole('button', { name: 'Show MindMap' }));
      fireEvent.click(screen.getByRole('button', { name: 'Open' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Simulate selection' }));
      fireEvent.click(screen.getByRole('button', { name: 'Excerpt to MindMap' }));

      await waitFor(() => expect(useStudySyncStore.getState().nodes.length).toBeGreaterThan(0));
      const newestNode = useStudySyncStore.getState().nodes.at(-1);
      expect(newestNode).toBeDefined();

      // Excerpting never auto-opens the Inspector.
      expect(screen.getByRole('button', { name: 'Show inspector' })).toHaveAttribute(
        'aria-pressed',
        'false',
      );

      // Double-clicking the card opens Inspector and focuses Notes.
      const cardEl = document.querySelector(
        `.react-flow__node[data-id="${newestNode?.id}"]`,
      ) as HTMLElement;
      fireEvent.doubleClick(cardEl);

      expect(screen.getByRole('button', { name: 'Hide inspector' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Notes')));

      // Collapse Inspector again and verify Enter (`edit.editCard`) reopens and focuses Notes.
      fireEvent.click(screen.getByRole('button', { name: 'Hide inspector' }));
      expect(screen.getByRole('button', { name: 'Show inspector' })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      cardEl.focus();
      fireEvent.keyDown(cardEl, { key: 'Enter', code: 'Enter' });

      expect(screen.getByRole('button', { name: 'Hide inspector' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Notes')));
    });

    it('persists MindMap and Inspector open state across relaunch while keeping focus mode restore', async () => {
      const first = render(<StudyWorkspace />);
      await screen.findByRole('region', { name: 'Document reader' });

      fireEvent.click(screen.getByRole('button', { name: 'Show MindMap' }));
      fireEvent.click(screen.getByRole('button', { name: 'Show inspector' }));
      expect(useStudySyncStore.getState().paneLayout).toMatchObject({
        mindMapOpen: true,
        inspectorOpen: true,
      });

      // Focus mode collapses both visually without overwriting persisted pane layout, and restores them.
      fireEvent.click(screen.getByRole('button', { name: 'Enter focus mode' }));
      expect(screen.getByRole('button', { name: 'Show MindMap' })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      expect(screen.getByRole('button', { name: 'Show inspector' })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      expect(useStudySyncStore.getState().paneLayout).toMatchObject({
        mindMapOpen: true,
        inspectorOpen: true,
      });

      fireEvent.click(screen.getByRole('button', { name: 'Exit focus mode' }));
      expect(screen.getByRole('button', { name: 'Hide MindMap' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(screen.getByRole('button', { name: 'Hide inspector' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );

      // Simulate relaunch: unmount, reset in-memory store state to idle, remount against same backend.
      first.unmount();
      useStudySyncStore.setState(initialState, true);

      render(<StudyWorkspace />);
      await screen.findByRole('region', { name: 'Document reader' });
      expect(screen.getByRole('button', { name: 'Hide MindMap' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(screen.getByRole('button', { name: 'Hide inspector' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    });
  });

  describe('LAN sharing indicator (R2-06, R3-04)', () => {
    it('stays visible on empty state, open books, and after the toolbar auto-hides in Focus Mode', async () => {
      await renderReady();
      expect(screen.queryByTestId('lan-share-indicator')).not.toBeInTheDocument();

      const listeningSnapshot = {
        ...INITIAL_LAN_SHARE_SNAPSHOT,
        status: { state: 'listening' as const, failedAttempts: 0, maxFailedAttempts: 5 },
        address: '192.168.1.42:49319',
        interfaceName: 'en0',
        pairingCode: '482913',
        codeExpiresAtMs: Date.now() + 600_000,
        permissions: { positions: true, bookmarks: true },
        sharedBookCount: 1,
      };
      act(() => {
        useStudySyncStore.setState((state) => ({
          lanShare: {
            ...state.lanShare,
            snapshot: listeningSnapshot,
          },
          refreshLanShareStatus: vi.fn(async () => listeningSnapshot),
        }));
      });

      // Visible on empty state inside UnifiedToolbar workspaceControls.
      const toolbarIndicator = screen.getByTestId('lan-share-indicator');
      expect(screen.getByTestId('unified-toolbar')).toContainElement(toolbarIndicator);
      expect(toolbarIndicator).toHaveTextContent('Sharing');

      // Also stays visible when a book is open (`R2-06`).
      fireEvent.click(screen.getByRole('button', { name: 'Open' }));
      expect(await screen.findByRole('tab')).toBeInTheDocument();
      expect(screen.getByTestId('lan-share-indicator')).toBeInTheDocument();

      vi.useFakeTimers();
      try {
        // Enter Focus Mode via keyboard shortcut (so the pointer is not hovering over the toolbar)
        // and let UnifiedToolbar auto-hide (`inert`, `data-hidden="true"`).
        fireEvent.keyDown(window, { key: 'F', code: 'KeyF', metaKey: true, shiftKey: true });
        expect(useStudySyncStore.getState().immersive).toBe(true);
        expect(screen.getByTestId('unified-toolbar')).toHaveAttribute('data-immersive', 'true');
        act(() => {
          vi.advanceTimersByTime(AUTO_HIDE_DELAY_MS + 100);
        });
        expect(screen.getByTestId('unified-toolbar')).toHaveAttribute('data-hidden', 'true');

        // Floating indicator stays visible & clickable outside the hidden toolbar.
        const floatingIndicator = screen.getByTestId('lan-share-floating-indicator');
        expect(floatingIndicator).toBeVisible();
        fireEvent.click(floatingIndicator);
        expect(screen.getByTestId('lan-share-dialog')).toBeInTheDocument();

        // Closing the Share dialog keeps sharing active and the indicator visible.
        fireEvent.keyDown(window, { key: 'Escape' });
        expect(screen.queryByTestId('lan-share-dialog')).not.toBeInTheDocument();
        expect(screen.getByTestId('lan-share-floating-indicator')).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it('isolates both DOM shortcuts and native menu commands while Share modal is open, keeping modal inputs editable (#168)', async () => {
      let emitMenuCommand: ((id: string) => void) | null = null;
      const setMenuItemStates = vi.fn<(states: readonly MenuItemState[]) => Promise<void>>(
        async () => undefined,
      );
      const originalOpenDocument = useStudySyncStore.getState().openDocument;
      const openDocSpy = vi.fn(async () => originalOpenDocument());
      const toggleBookmarkSpy = vi.fn(async () => undefined);

      act(() => {
        useStudySyncStore.setState({
          onMenuCommand: (listener) => {
            emitMenuCommand = listener;
            return () => {
              if (emitMenuCommand === listener) emitMenuCommand = null;
            };
          },
          setMenuItemStates,
        });
      });

      await renderReady();

      // Open one document tab so closeTab, bookmarks, and Focus Mode are all active.
      fireEvent.click(screen.getByRole('button', { name: 'Open' }));
      expect(await screen.findByRole('tab')).toBeInTheDocument();

      const activeDocId = useStudySyncStore.getState().activeDocumentId;
      expect(activeDocId).not.toBeNull();
      act(() => {
        useStudySyncStore.setState({
          openDocument: openDocSpy,
          toggleBookmark: toggleBookmarkSpy,
        });
      });

      const offSnapshotWithBook = { ...INITIAL_LAN_SHARE_SNAPSHOT };
      act(() => {
        useStudySyncStore.setState((state) => ({
          lanShare: {
            ...state.lanShare,
            snapshot: {
              ...offSnapshotWithBook,
              status: { state: 'listening', failedAttempts: 0, maxFailedAttempts: 5 },
              address: '192.168.1.42:49319',
            },
          },
          refreshLanShareStatus: vi.fn(async () => ({
            ...offSnapshotWithBook,
            status: { state: 'listening' as const, failedAttempts: 0, maxFailedAttempts: 5 },
            address: '192.168.1.42:49319',
          })),
        }));
      });

      fireEvent.click(screen.getByTestId('lan-share-indicator'));
      expect(await screen.findByTestId('lan-share-dialog')).toBeInTheDocument();

      // Wait past useNativeMenu's 16ms debounce and confirm menu items were disabled.
      await waitFor(() => {
        const disabledCalls = setMenuItemStates.mock.calls.flatMap((args) => args[0]);
        expect(disabledCalls).toContainEqual({ id: 'file.closeTab', enabled: false });
        expect(disabledCalls).toContainEqual({ id: 'file.open', enabled: false });
        expect(disabledCalls).toContainEqual({ id: 'bookmarks.toggle', enabled: false });
        expect(disabledCalls).toContainEqual({ id: 'view.immersive', enabled: false });
      });

      // Fire BOTH DOM shortcuts and native menu `onMenuCommand` events while modal is open.
      for (const init of [
        { key: 'w', code: 'KeyW', metaKey: true },
        { key: 'o', code: 'KeyO', metaKey: true },
        { key: 'd', code: 'KeyD', metaKey: true },
        { key: 'F', code: 'KeyF', metaKey: true, shiftKey: true },
      ]) {
        fireEvent.keyDown(window, init);
      }
      act(() => {
        emitMenuCommand?.('file.closeTab');
        emitMenuCommand?.('file.open');
        emitMenuCommand?.('bookmarks.toggle');
        emitMenuCommand?.('view.immersive');
      });

      // Background state stayed completely untouched.
      expect(screen.getAllByRole('tab')).toHaveLength(1);
      expect(useStudySyncStore.getState().openDocumentIds).toEqual([activeDocId]);
      expect(openDocSpy).not.toHaveBeenCalled();
      expect(toggleBookmarkSpy).not.toHaveBeenCalled();
      expect(useStudySyncStore.getState().immersive).toBe(false);

      // Modal inputs still allow typing and clipboard shortcuts when not active-listening.
      await act(async () => {
        useStudySyncStore.setState((state) => ({
          lanShare: { ...state.lanShare, snapshot: { ...INITIAL_LAN_SHARE_SNAPSHOT } },
          refreshLanShareStatus: vi.fn(async () => ({ ...INITIAL_LAN_SHARE_SNAPSHOT })),
        }));
      });
      fireEvent.click(screen.getByTestId('lan-share-scope-selected'));
      const searchInput = await screen.findByTestId('lan-share-book-search');
      searchInput.focus();
      const copyEvent = new KeyboardEvent('keydown', {
        key: 'c',
        code: 'KeyC',
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      searchInput.dispatchEvent(copyEvent);
      expect(copyEvent.defaultPrevented).toBe(false);

      // Close modal -> native menu re-enables and commands work again.
      setMenuItemStates.mockClear();
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByTestId('lan-share-dialog')).not.toBeInTheDocument();

      await waitFor(() => {
        const reenabled = setMenuItemStates.mock.calls.flatMap((args) => args[0]);
        expect(reenabled).toContainEqual({ id: 'file.closeTab', enabled: true });
        expect(reenabled).toContainEqual({ id: 'file.open', enabled: true });
      });

      act(() => {
        emitMenuCommand?.('file.closeTab');
      });
      await waitFor(() => {
        expect(useStudySyncStore.getState().openDocumentIds).toHaveLength(0);
      });
    });

    it('exposes both File menu LAN sync commands atomically and opens both dialogs (#149)', async () => {
      const fileMenu = MENUS.find((menu) => menu.id === 'file');
      expect(fileMenu?.items).toContain('file.shareOnNetwork');
      expect(fileMenu?.items).toContain('file.importFromDevice');

      await renderReady();

      expect(commandState('file.shareOnNetwork').enabled).toBe(true);
      expect(commandState('file.importFromDevice').enabled).toBe(true);

      act(() => {
        expect(runCommand('file.shareOnNetwork', 'menu')).toBe(true);
      });
      expect(await screen.findByTestId('lan-share-dialog')).toBeInTheDocument();

      // Modal dialog lock prevents menu commands while Share modal is open (#168).
      expect(commandState('file.importFromDevice').enabled).toBe(false);
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByTestId('lan-share-dialog')).not.toBeInTheDocument();

      act(() => {
        expect(runCommand('file.importFromDevice', 'menu')).toBe(true);
      });
      expect(await screen.findByTestId('lan-import-dialog')).toBeInTheDocument();
    });
  });

  describe('Import-to-Share switch guard across async phases (#170)', () => {
    let unbindStore: (() => void) | null = null;

    afterEach(() => {
      unbindStore?.();
      unbindStore = null;
      vi.useRealTimers();
      vi.restoreAllMocks();
      useStudySyncStore.setState(initialState, true);
      document.body.innerHTML = '';
    });

    function createDeferred<T = void>() {
      let resolve!: (value: T) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    function bindWorkspaceStore(backend: StudyBackend) {
      unbindStore?.();
      const temp = createStudySyncStore(backend);
      useStudySyncStore.setState(temp.getState(), true);
      unbindStore = temp.subscribe((next) => {
        useStudySyncStore.setState(next);
      });
      return temp;
    }

    function assertShareBlocked(
      emitMenuCommand: (id: 'file.shareOnNetwork') => void,
      disconnectSpy: { mock: { calls: unknown[] } },
    ) {
      const disconnectsBefore = disconnectSpy.mock.calls.length;
      expect(commandState('file.shareOnNetwork').enabled).toBe(false);
      expect(runCommand('file.shareOnNetwork', 'menu')).toBe(false);
      act(() => {
        emitMenuCommand('file.shareOnNetwork');
      });
      const toolbarIndicator = screen.getByTestId('lan-share-indicator');
      expect(toolbarIndicator).toBeDisabled();
      fireEvent.click(toolbarIndicator);
      expect(screen.queryByTestId('lan-share-dialog')).not.toBeInTheDocument();
      expect(screen.getByTestId('lan-import-dialog')).toBeInTheDocument();
      expect(disconnectSpy).toHaveBeenCalledTimes(disconnectsBefore);
    }

    it('rejects switching to Share via native menu or indicator across connect, catalog, plan, cursor flush, and execute', async () => {
      const preview = createMemoryBackendWithPreview();
      const store = bindWorkspaceStore(preview.backend);

      const disconnectSpy = vi.spyOn(preview.backend, 'lanImportDisconnect');

      const connectGate = createDeferred();
      const origConnect = preview.backend.lanImportConnect.bind(preview.backend);
      vi.spyOn(preview.backend, 'lanImportConnect').mockImplementationOnce(async (input) => {
        await connectGate.promise;
        return origConnect(input);
      });

      await renderReady();
      fireEvent.click(screen.getByRole('button', { name: 'Open' }));
      expect(await screen.findByRole('tab')).toBeInTheDocument();
      const activeId = useStudySyncStore.getState().activeDocumentId;
      const sampleDoc = useStudySyncStore.getState().documents.find((doc) => doc.id === activeId);
      if (!sampleDoc) {
        throw new Error('Expected open document after clicking Open');
      }
      await preview.backend.lanShareStart({
        documentIds: [sampleDoc.id],
        positions: true,
        bookmarks: true,
      });
      const sharedBytes = new TextEncoder().encode('LAN switch guard sample text');
      preview.lan.setBooks([
        {
          bookId: sampleDoc.fileHash,
          title: sampleDoc.title,
          format: sampleDoc.format,
          extension: 'txt',
          bytes: sharedBytes,
          fileAvailable: true,
          position: { anchor: SAMPLE_ANCHOR[sampleDoc.format], progress: 0.72 },
          bookmarks: [{ anchor: SAMPLE_ANCHOR[sampleDoc.format], label: 'Peer note' }],
        },
      ]);
      await store.getState().refreshLanShareStatus();
      expect(screen.getByTestId('lan-share-indicator')).toBeEnabled();

      // 1. Connecting stage blocked while `lanImportConnect` is pending.
      act(() => {
        expect(runCommand('file.importFromDevice', 'menu')).toBe(true);
      });
      expect(await screen.findByTestId('lan-import-dialog')).toBeInTheDocument();
      fireEvent.change(screen.getByTestId('lan-import-address-input'), {
        target: { value: '192.168.1.42' },
      });
      fireEvent.change(screen.getByTestId('lan-import-code-input'), {
        target: { value: '123456' },
      });
      fireEvent.click(screen.getByTestId('lan-import-connect-submit'));
      await waitFor(() => {
        expect(useStudySyncStore.getState().lanImport.phase).toBe('connecting');
      });
      assertShareBlocked(preview.emitMenuCommand, disconnectSpy);

      // 2. Paired Catalog stage (both idle and while a slow refresh is pending).
      await act(async () => {
        connectGate.resolve();
      });
      await screen.findByTestId('lan-import-catalog-list');
      assertShareBlocked(preview.emitMenuCommand, disconnectSpy);

      const catalogGate = createDeferred();
      const origCatalog = preview.backend.lanImportCatalog.bind(preview.backend);
      vi.spyOn(preview.backend, 'lanImportCatalog').mockImplementationOnce(async (sessionId) => {
        await catalogGate.promise;
        return origCatalog(sessionId);
      });
      fireEvent.click(screen.getByTestId('lan-import-catalog-refresh'));
      await waitFor(() => {
        expect(screen.getByTestId('lan-import-catalog-refresh')).toBeDisabled();
      });
      assertShareBlocked(preview.emitMenuCommand, disconnectSpy);
      await act(async () => {
        catalogGate.resolve();
      });
      await waitFor(() => {
        expect(screen.getByTestId('lan-import-catalog-refresh')).toBeEnabled();
      });

      // 3. Planning stage blocked while `lanImportPlan` is pending.
      const planGate = createDeferred();
      const origPlan = preview.backend.lanImportPlan.bind(preview.backend);
      vi.spyOn(preview.backend, 'lanImportPlan').mockImplementationOnce(
        async (input, onProgress) => {
          await planGate.promise;
          return origPlan(input, onProgress);
        },
      );
      const catalogCheckbox = screen.getByTestId(
        `lan-import-catalog-checkbox-${sampleDoc.fileHash}`,
      );
      expect(catalogCheckbox).toBeEnabled();
      fireEvent.click(catalogCheckbox);
      expect(catalogCheckbox).toBeChecked();
      const reviewButton = screen.getByTestId('lan-import-review');
      expect(reviewButton).toBeEnabled();
      fireEvent.click(reviewButton);
      await waitFor(() => {
        expect(useStudySyncStore.getState().lanImport.phase).toBe('planning');
      });
      assertShareBlocked(preview.emitMenuCommand, disconnectSpy);
      await act(async () => {
        planGate.resolve();
      });
      await screen.findByTestId('lan-import-start-execute');

      // 4. Closing open tab + flushing pending `updateDocumentCursor` write before `execute`.
      const posCheckbox = screen.getByTestId(
        `lan-import-position-checkbox-${sampleDoc.fileHash}`,
      ) as HTMLInputElement;
      expect(posCheckbox.closest('label')).toHaveTextContent('Close and use source position');
      if (!posCheckbox.checked) {
        fireEvent.click(posCheckbox);
      }
      expect(posCheckbox).toBeChecked();

      const cursorGate = createDeferred();
      const origUpdateCursor = preview.backend.updateDocumentCursor.bind(preview.backend);
      vi.spyOn(preview.backend, 'updateDocumentCursor').mockImplementationOnce(
        async (docId, anchor, progress) => {
          await cursorGate.promise;
          return origUpdateCursor(docId, anchor, progress);
        },
      );
      const executeGate = createDeferred();
      const origExecute = preview.backend.lanImportExecute.bind(preview.backend);
      const executeSpy = vi
        .spyOn(preview.backend, 'lanImportExecute')
        .mockImplementationOnce(async (input, onProgress) => {
          await executeGate.promise;
          return origExecute(input, onProgress);
        });

      act(() => {
        useStudySyncStore
          .getState()
          .reportCursor(sampleDoc.id, SAMPLE_ANCHOR[sampleDoc.format], 0.12);
      });
      fireEvent.click(screen.getByTestId('lan-import-start-execute'));
      await waitFor(() => {
        expect(useStudySyncStore.getState().openDocumentIds).not.toContain(sampleDoc.id);
      });
      expect(executeSpy).not.toHaveBeenCalled();
      assertShareBlocked(preview.emitMenuCommand, disconnectSpy);

      // 5. Importing stage blocked while `lanImportExecute` is pending.
      await act(async () => {
        cursorGate.resolve();
      });
      await waitFor(() => {
        expect(executeSpy).toHaveBeenCalledTimes(1);
        expect(useStudySyncStore.getState().lanImport.phase).toBe('importing');
      });
      assertShareBlocked(preview.emitMenuCommand, disconnectSpy);

      await act(async () => {
        executeGate.resolve();
      });
      await screen.findByTestId('lan-import-results');

      // Clean exit disconnects once and restores Share access.
      fireEvent.click(screen.getByTestId('lan-import-done'));
      await waitFor(() => {
        expect(screen.queryByTestId('lan-import-dialog')).not.toBeInTheDocument();
      });
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(commandState('file.shareOnNetwork').enabled).toBe(true);
      expect(screen.getByTestId('lan-share-indicator')).toBeEnabled();

      act(() => {
        expect(runCommand('file.shareOnNetwork', 'menu')).toBe(true);
      });
      expect(await screen.findByTestId('lan-share-dialog')).toBeInTheDocument();
    });

    it('calls disconnect once and prevents late connect/catalog responses from reviving an exited session', async () => {
      const preview = createMemoryBackendWithPreview();
      bindWorkspaceStore(preview.backend);

      const disconnectSpy = vi.spyOn(preview.backend, 'lanImportDisconnect');
      const connectResultGate =
        createDeferred<Awaited<ReturnType<StudyBackend['lanImportConnect']>>>();
      const catalogResultGate =
        createDeferred<Awaited<ReturnType<StudyBackend['lanImportCatalog']>>>();

      const origConnect = preview.backend.lanImportConnect.bind(preview.backend);
      const origCatalog = preview.backend.lanImportCatalog.bind(preview.backend);

      await renderReady();

      // Case A: Slow `lanImportConnect` finishes after user cancels and closes Import to open Share.
      vi.spyOn(preview.backend, 'lanImportConnect').mockImplementationOnce(async (input) => {
        const realSession = await origConnect(input);
        return await connectResultGate.promise.then(() => realSession);
      });
      act(() => {
        expect(runCommand('file.importFromDevice', 'menu')).toBe(true);
      });
      fireEvent.change(await screen.findByTestId('lan-import-address-input'), {
        target: { value: '192.168.1.42' },
      });
      fireEvent.change(screen.getByTestId('lan-import-code-input'), {
        target: { value: '123456' },
      });
      fireEvent.click(screen.getByTestId('lan-import-connect-submit'));
      await waitFor(() => {
        expect(useStudySyncStore.getState().lanImport.phase).toBe('connecting');
      });

      fireEvent.click(screen.getByTestId('lan-import-connect-cancel'));
      fireEvent.click(screen.getByRole('button', { name: 'Close Import from Another Device' }));
      await waitFor(() => {
        expect(screen.queryByTestId('lan-import-dialog')).not.toBeInTheDocument();
      });

      act(() => {
        expect(runCommand('file.shareOnNetwork', 'menu')).toBe(true);
      });
      expect(await screen.findByTestId('lan-share-dialog')).toBeInTheDocument();

      await act(async () => {
        connectResultGate.resolve({
          sessionId: 'stale-session',
          address: '192.168.1.42:49319',
          idleTimeoutSeconds: 600,
          permissions: { positions: true, bookmarks: true },
        });
      });
      // Late connect resolution must neither revive UI state nor leak an orphaned source session.
      expect(useStudySyncStore.getState().lanImport.session).toBeNull();
      expect(useStudySyncStore.getState().lanImport.phase).toBe('idle');
      await waitFor(() => {
        expect(disconnectSpy).toHaveBeenCalledTimes(1);
      });

      const shareDialog = screen.getByTestId('lan-share-dialog');
      fireEvent.click(within(shareDialog).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => {
        expect(screen.queryByTestId('lan-share-dialog')).not.toBeInTheDocument();
      });

      // Case B: Paired catalog refresh in flight when user closes Import; late catalog cannot revive session.
      disconnectSpy.mockClear();
      act(() => {
        expect(runCommand('file.importFromDevice', 'menu')).toBe(true);
      });
      fireEvent.change(await screen.findByTestId('lan-import-address-input'), {
        target: { value: '192.168.1.42' },
      });
      fireEvent.change(screen.getByTestId('lan-import-code-input'), {
        target: { value: '123456' },
      });
      fireEvent.click(screen.getByTestId('lan-import-connect-submit'));
      await screen.findByTestId('lan-import-catalog-list');

      let slowCatalogSessionId = '';
      vi.spyOn(preview.backend, 'lanImportCatalog').mockImplementationOnce(async (sessionId) => {
        slowCatalogSessionId = sessionId;
        const realBooks = await origCatalog(sessionId);
        return await catalogResultGate.promise.then(() => realBooks);
      });
      fireEvent.click(screen.getByTestId('lan-import-catalog-refresh'));
      await waitFor(() => {
        expect(slowCatalogSessionId).not.toBe('');
      });

      const dialog = screen.getByTestId('lan-import-dialog');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
      await waitFor(() => {
        expect(screen.queryByTestId('lan-import-dialog')).not.toBeInTheDocument();
      });
      expect(disconnectSpy).toHaveBeenCalledTimes(1);

      act(() => {
        expect(runCommand('file.shareOnNetwork', 'menu')).toBe(true);
      });
      expect(await screen.findByTestId('lan-share-dialog')).toBeInTheDocument();

      await act(async () => {
        catalogResultGate.resolve([]);
      });
      expect(useStudySyncStore.getState().lanImport.session).toBeNull();
      expect(useStudySyncStore.getState().lanImport.catalog).toEqual([]);
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('promotes an existing highlight via viewer callback and opens a collapsed MindMap on Show in MindMap (#124)', async () => {
    await renderReady();
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Simulate selection' }));

    const annotation = await act(async () =>
      useStudySyncStore.getState().createAnnotationFromSelection({ note: 'Highlight note' }),
    );
    expect(annotation).not.toBeNull();
    const countBefore = useStudySyncStore.getState().annotations.length;

    // MindMap starts collapsed; promoting shows the post-excerpt notice and creates one card.
    fireEvent.click(await screen.findByRole('button', { name: `Promote ${annotation!.id}` }));
    await waitFor(() => {
      expect(
        useStudySyncStore.getState().cards.some((c) => c.annotationIds.includes(annotation!.id)),
      ).toBe(true);
    });
    expect(useStudySyncStore.getState().annotations).toHaveLength(countBefore);
    const card = useStudySyncStore
      .getState()
      .cards.find((c) => c.annotationIds.includes(annotation!.id))!;
    expect(card.markdownNotes).toBe('Highlight note');
    expect(screen.getByTestId('excerpt-added-notice')).toBeInTheDocument();

    // Dismiss the notice; MindMap is still collapsed.
    fireEvent.click(
      within(screen.getByTestId('excerpt-added-notice')).getByRole('button', {
        name: 'Close notice',
      }),
    );
    expect(screen.getByRole('button', { name: 'Show MindMap' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );

    // Clicking Show in MindMap opens the collapsed MindMap and selects the card without flashing the added notice.
    fireEvent.click(screen.getByRole('button', { name: `Show card ${annotation!.id}` }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Hide MindMap' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    });
    expect(screen.queryByTestId('excerpt-added-notice')).toBeNull();
    const expectedNode = useStudySyncStore.getState().nodes.find((n) => n.cardId === card.id)!;
    expect(useStudySyncStore.getState().selectedNodeId).toBe(expectedNode.id);
  });

  describe('batch file drop failure messages (#130)', () => {
    it('opens valid files, shows a dismissible notice naming skipped unsupported files, and announces to AT', async () => {
      await renderReady();
      const main = screen.getByRole('main');
      const liveRegion = screen.getByTestId('drop-status');
      expect(liveRegion).toHaveAttribute('role', 'status');
      expect(liveRegion).toHaveTextContent('');

      const docx = new File(['doc'], 'Thesis draft.docx', { type: 'application/octet-stream' });
      const xlsx = new File(['sheet'], 'Reading log.xlsx', { type: 'application/octet-stream' });
      const jpg = new File(['img'], 'Scan.jpg', { type: 'image/jpeg' });
      const txt = new File(['Field notes body'], 'Field notes.txt', { type: 'text/plain' });

      fireEvent.drop(main, {
        dataTransfer: { files: [docx, xlsx, jpg, txt], types: ['Files'] },
      });

      expect(await screen.findByRole('tab', { name: 'Field notes' })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      // Partial drop failure uses a dismissible notice, not the persistent error banner.
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      const notice = await screen.findByTestId('drop-failure-notice');
      expect(notice).toHaveAttribute('data-tone', 'warning');
      expect(notice).toHaveTextContent(
        "Couldn't open 3 files: Thesis draft.docx, Reading log.xlsx, Scan.jpg. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
      );
      expect(liveRegion).toHaveTextContent(
        "Couldn't open 3 files: Thesis draft.docx, Reading log.xlsx, Scan.jpg. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
      );

      fireEvent.click(within(notice).getByRole('button', { name: 'Close notice' }));
      expect(screen.queryByTestId('drop-failure-notice')).not.toBeInTheDocument();
      // Closing the notice clears the live region so stale text is not left behind.
      expect(liveRegion).toHaveTextContent('');
    });

    it('replaces and clears feedback across all-fail -> partial -> all-valid batches, re-announces after dismiss, and preserves global errors', async () => {
      await renderReady();
      const main = screen.getByRole('main');
      const liveRegion = screen.getByTestId('drop-status');

      // Seed an unrelated global error (e.g. from a failed save) that drops must not erase.
      act(() => useStudySyncStore.setState({ error: 'disk full' }));

      // Batch 1: all-fail drop shows drop error alert (and keeps live region empty).
      fireEvent.drop(main, {
        dataTransfer: {
          files: [new File(['doc'], 'First batch.docx', { type: 'application/octet-stream' })],
          types: ['Files'],
        },
      });
      const dropAlert = await screen.findByTestId('drop-error-alert');
      expect(dropAlert).toHaveAttribute('role', 'alert');
      expect(dropAlert).toHaveTextContent(
        "Couldn't open First batch.docx. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
      );
      expect(screen.queryByTestId('drop-failure-notice')).not.toBeInTheDocument();
      expect(liveRegion).toHaveTextContent('');
      expect(screen.getByText('disk full')).toBeInTheDocument();

      // Batch 2: partial success replaces Batch 1's red drop alert with yellow notice and opens valid tab.
      fireEvent.drop(main, {
        dataTransfer: {
          files: [
            new File(['doc'], 'Second batch.docx', { type: 'application/octet-stream' }),
            new File(['body 2'], 'Second batch.txt', { type: 'text/plain' }),
          ],
          types: ['Files'],
        },
      });
      expect(await screen.findByRole('tab', { name: 'Second batch' })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      expect(screen.queryByTestId('drop-error-alert')).not.toBeInTheDocument();
      const partialNotice = await screen.findByTestId('drop-failure-notice');
      expect(partialNotice).toHaveTextContent(
        "Couldn't open Second batch.docx. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
      );
      expect(liveRegion).toHaveTextContent(
        "Couldn't open Second batch.docx. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
      );
      expect(screen.getByText('disk full')).toBeInTheDocument();

      // Dismissing the partial notice clears the live region; repeating the same partial batch re-announces it.
      fireEvent.click(within(partialNotice).getByRole('button', { name: 'Close notice' }));
      expect(screen.queryByTestId('drop-failure-notice')).not.toBeInTheDocument();
      expect(liveRegion).toHaveTextContent('');

      fireEvent.drop(main, {
        dataTransfer: {
          files: [
            new File(['doc'], 'Second batch.docx', { type: 'application/octet-stream' }),
            new File(['body 2'], 'Second batch.txt', { type: 'text/plain' }),
          ],
          types: ['Files'],
        },
      });
      expect(await screen.findByTestId('drop-failure-notice')).toHaveTextContent(
        "Couldn't open Second batch.docx. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
      );
      expect(liveRegion).toHaveTextContent(
        "Couldn't open Second batch.docx. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
      );

      // Replacing partial notice with an all-fail batch clears the live region and shows the drop alert.
      fireEvent.drop(main, {
        dataTransfer: {
          files: [new File(['doc'], 'Another bad.docx', { type: 'application/octet-stream' })],
          types: ['Files'],
        },
      });
      expect(await screen.findByTestId('drop-error-alert')).toHaveTextContent(
        "Couldn't open Another bad.docx. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
      );
      expect(screen.queryByTestId('drop-failure-notice')).not.toBeInTheDocument();
      expect(liveRegion).toHaveTextContent('');

      // Batch 3: all-valid drop clears drop alert & live region, opens tab, and keeps global error intact.
      fireEvent.drop(main, {
        dataTransfer: {
          files: [new File(['body 3'], 'Third batch.txt', { type: 'text/plain' })],
          types: ['Files'],
        },
      });
      expect(await screen.findByRole('tab', { name: 'Third batch' })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      expect(screen.queryByTestId('drop-error-alert')).not.toBeInTheDocument();
      expect(screen.queryByTestId('drop-failure-notice')).not.toBeInTheDocument();
      expect(liveRegion).toHaveTextContent('');
      expect(screen.getByText('disk full')).toBeInTheDocument();
    });

    it('summarizes more than three unsupported files with (+k more)', async () => {
      await renderReady();
      const main = screen.getByRole('main');
      const valid = new File(['notes'], 'Notes.txt', { type: 'text/plain' });
      const badFiles = ['a.docx', 'b.xlsx', 'c.jpg', 'd.pptx', 'e.png'].map(
        (name) => new File(['x'], name, { type: 'application/octet-stream' }),
      );

      fireEvent.drop(main, {
        dataTransfer: { files: [...badFiles, valid], types: ['Files'] },
      });

      const notice = await screen.findByTestId('drop-failure-notice');
      expect(notice).toHaveTextContent(
        "Couldn't open 5 files: a.docx, b.xlsx, c.jpg (+2 more). SynapseRead opens PDF, EPUB, TXT, and Markdown.",
      );
    });

    it('shows a dedicated folder message when a directory is dropped, never an empty format name', async () => {
      await renderReady();
      const main = screen.getByRole('main');
      const folderFile = new File([], 'Course readings');
      const folderItem = {
        kind: 'file',
        getAsFile: () => folderFile,
        webkitGetAsEntry: () => ({ isDirectory: true, name: 'Course readings' }),
      };

      fireEvent.drop(main, {
        dataTransfer: {
          items: [folderItem],
          files: [folderFile],
          types: ['Files'],
        },
      });

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(
        "Couldn't open folder Course readings. Folders can't be opened; drop the files inside.",
      );
      expect(alert).not.toHaveTextContent(/unsupported document format/i);
    });
  });

  describe('pane visibility width protection (#180)', () => {
    it('gives hidden side pane width back to the reader and preserves saved widths across toggle sequences', async () => {
      const offsetWidthSpy = vi
        .spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
        .mockImplementation(function (this: HTMLElement) {
          if (this.hasAttribute('data-panel')) return 480;
          if (this.dataset.slot === 'resizable-panel-group') return 1440;
          return 0;
        });
      const clientWidthSpy = vi
        .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
        .mockImplementation(function (this: HTMLElement) {
          return this.querySelector('[data-slot="resizable-panel-group"]') ? 1440 : 0;
        });
      try {
        useStudySyncStore.getState().setPaneLayout({
          mindMapOpen: true,
          inspectorOpen: true,
          mindMapSize: 42,
          inspectorSize: 25,
        });
        await Promise.resolve();

        const first = render(<StudyWorkspace />);
        await screen.findByRole('region', { name: 'Document reader' });

        const readWidths = () => ({
          reader: Number.parseFloat(
            (document.getElementById('reader') as HTMLElement).style.flexGrow || '0',
          ),
          mindmap: Number.parseFloat(
            (document.getElementById('mindmap') as HTMLElement).style.flexGrow || '0',
          ),
          inspector: Number.parseFloat(
            (document.getElementById('inspector') as HTMLElement).style.flexGrow || '0',
          ),
        });

        expect(readWidths()).toEqual({ reader: 33, mindmap: 42, inspector: 25 });

        // Hiding MindMap widens the reader and leaves the Inspector unchanged, without mutating saved sizes.
        fireEvent.click(screen.getByRole('button', { name: 'Hide MindMap' }));
        expect(readWidths()).toEqual({ reader: 75, mindmap: 0, inspector: 25 });
        expect(useStudySyncStore.getState().paneLayout).toEqual({
          mindMapOpen: false,
          inspectorOpen: true,
          mindMapSize: 42,
          inspectorSize: 25,
        });

        // Hiding Inspector, then bringing both back restores the exact same widths.
        fireEvent.click(screen.getByRole('button', { name: 'Hide inspector' }));
        expect(readWidths()).toEqual({ reader: 100, mindmap: 0, inspector: 0 });

        fireEvent.click(screen.getByRole('button', { name: 'Show MindMap' }));
        expect(readWidths()).toEqual({ reader: 58, mindmap: 42, inspector: 0 });

        fireEvent.click(screen.getByRole('button', { name: 'Show inspector' }));
        expect(readWidths()).toEqual({ reader: 33, mindmap: 42, inspector: 25 });

        // Hiding Inspector widens the reader and leaves MindMap unchanged.
        fireEvent.click(screen.getByRole('button', { name: 'Hide inspector' }));
        expect(readWidths()).toEqual({ reader: 58, mindmap: 42, inspector: 0 });
        fireEvent.click(screen.getByRole('button', { name: 'Show inspector' }));
        expect(readWidths()).toEqual({ reader: 33, mindmap: 42, inspector: 25 });

        // Relaunch restores the exact same widths.
        first.unmount();
        useStudySyncStore.setState(initialState, true);
        render(<StudyWorkspace />);
        await screen.findByRole('region', { name: 'Document reader' });
        expect(readWidths()).toEqual({ reader: 33, mindmap: 42, inspector: 25 });
      } finally {
        offsetWidthSpy.mockRestore();
        clientWidthSpy.mockRestore();
      }
    });

    it('relaunches at 960px with constrained dragged widths and keeps sibling width stable on hide', async () => {
      const offsetWidthSpy = vi
        .spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
        .mockImplementation(function (this: HTMLElement) {
          if (this.hasAttribute('data-panel')) return 320;
          if (this.dataset.slot === 'resizable-panel-group') return 960;
          return 0;
        });
      const clientWidthSpy = vi
        .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
        .mockImplementation(function (this: HTMLElement) {
          return this.parentElement?.tagName === 'MAIN' && this.classList.contains('flex-1')
            ? 960
            : 0;
        });
      try {
        useStudySyncStore.getState().setPaneLayout({
          mindMapOpen: true,
          inspectorOpen: true,
          mindMapSize: 42,
          inspectorSize: 20,
        });
        await Promise.resolve();

        const first = render(<StudyWorkspace />);
        await screen.findByRole('region', { name: 'Document reader' });

        const readWidths = () => ({
          reader: Number.parseFloat(
            (document.getElementById('reader') as HTMLElement).style.flexGrow || '0',
          ),
          mindmap: Number.parseFloat(
            (document.getElementById('mindmap') as HTMLElement).style.flexGrow || '0',
          ),
          inspector: Number.parseFloat(
            (document.getElementById('inspector') as HTMLElement).style.flexGrow || '0',
          ),
        });

        expect(readWidths()).toEqual({ reader: 43.9, mindmap: 36.1, inspector: 20 });

        // Hiding Inspector at 960px keeps MindMap at 36.1% and returns 20% to Reader.
        fireEvent.click(screen.getByRole('button', { name: 'Hide inspector' }));
        expect(readWidths()).toEqual({ reader: 63.9, mindmap: 36.1, inspector: 0 });
        expect(useStudySyncStore.getState().paneLayout).toEqual({
          mindMapOpen: true,
          inspectorOpen: false,
          mindMapSize: 42,
          inspectorSize: 20,
        });

        // Re-showing Inspector and relaunching at 960px produces the identical 960px layout.
        fireEvent.click(screen.getByRole('button', { name: 'Show inspector' }));
        expect(readWidths()).toEqual({ reader: 43.9, mindmap: 36.1, inspector: 20 });

        first.unmount();
        useStudySyncStore.setState(initialState, true);
        render(<StudyWorkspace />);
        await screen.findByRole('region', { name: 'Document reader' });
        expect(readWidths()).toEqual({ reader: 43.9, mindmap: 36.1, inspector: 20 });
      } finally {
        offsetWidthSpy.mockRestore();
        clientWidthSpy.mockRestore();
      }
    });

    it('keeps single-pane boundary widths identical across hide/show, focus mode, and 960px relaunch', async () => {
      const offsetWidthSpy = vi
        .spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
        .mockImplementation(function (this: HTMLElement) {
          if (this.hasAttribute('data-panel')) return 320;
          if (this.dataset.slot === 'resizable-panel-group') return 960;
          return 0;
        });
      const clientWidthSpy = vi
        .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
        .mockImplementation(function (this: HTMLElement) {
          return this.parentElement?.tagName === 'MAIN' && this.classList.contains('flex-1')
            ? 960
            : 0;
        });
      try {
        const readWidths = () => ({
          reader: Number.parseFloat(
            (document.getElementById('reader') as HTMLElement).style.flexGrow || '0',
          ),
          mindmap: Number.parseFloat(
            (document.getElementById('mindmap') as HTMLElement).style.flexGrow || '0',
          ),
          inspector: Number.parseFloat(
            (document.getElementById('inspector') as HTMLElement).style.flexGrow || '0',
          ),
        });

        // 1) MindMap alone at its 960px boundary (36.1%): hide/show, focus mode, and relaunch match.
        useStudySyncStore.getState().setPaneLayout({
          mindMapOpen: true,
          inspectorOpen: false,
          mindMapSize: 36.1,
          inspectorSize: null,
        });
        await Promise.resolve();

        const mindMapSession = render(<StudyWorkspace />);
        await screen.findByRole('region', { name: 'Document reader' });
        expect(readWidths()).toEqual({ reader: 63.9, mindmap: 36.1, inspector: 0 });

        fireEvent.click(screen.getByRole('button', { name: 'Hide MindMap' }));
        fireEvent.click(screen.getByRole('button', { name: 'Show MindMap' }));
        expect(readWidths()).toEqual({ reader: 63.9, mindmap: 36.1, inspector: 0 });

        fireEvent.click(screen.getByRole('button', { name: 'Enter focus mode' }));
        fireEvent.click(screen.getByRole('button', { name: 'Exit focus mode' }));
        expect(readWidths()).toEqual({ reader: 63.9, mindmap: 36.1, inspector: 0 });

        mindMapSession.unmount();
        useStudySyncStore.setState(initialState, true);
        const mindMapRelaunch = render(<StudyWorkspace />);
        await screen.findByRole('region', { name: 'Document reader' });
        expect(readWidths()).toEqual({ reader: 63.9, mindmap: 36.1, inspector: 0 });
        mindMapRelaunch.unmount();

        // 2) Inspector alone at its 960px boundary (21.1%): hide/show, focus mode, and relaunch match.
        useStudySyncStore.getState().setPaneLayout({
          mindMapOpen: false,
          inspectorOpen: true,
          mindMapSize: null,
          inspectorSize: 21.1,
        });
        await Promise.resolve();
        useStudySyncStore.setState(initialState, true);

        const inspectorSession = render(<StudyWorkspace />);
        await screen.findByRole('region', { name: 'Document reader' });
        expect(readWidths()).toEqual({ reader: 78.9, mindmap: 0, inspector: 21.1 });

        fireEvent.click(screen.getByRole('button', { name: 'Hide inspector' }));
        fireEvent.click(screen.getByRole('button', { name: 'Show inspector' }));
        expect(readWidths()).toEqual({ reader: 78.9, mindmap: 0, inspector: 21.1 });

        fireEvent.click(screen.getByRole('button', { name: 'Enter focus mode' }));
        fireEvent.click(screen.getByRole('button', { name: 'Exit focus mode' }));
        expect(readWidths()).toEqual({ reader: 78.9, mindmap: 0, inspector: 21.1 });

        inspectorSession.unmount();
        useStudySyncStore.setState(initialState, true);
        render(<StudyWorkspace />);
        await screen.findByRole('region', { name: 'Document reader' });
        expect(readWidths()).toEqual({ reader: 78.9, mindmap: 0, inspector: 21.1 });
      } finally {
        offsetWidthSpy.mockRestore();
        clientWidthSpy.mockRestore();
      }
    });
  });

  describe('own cards (#186)', () => {
    it('opens MindMap and Inspector with Title focused when edit.newCard runs while both panes are collapsed', async () => {
      await renderReady();
      const cardCountBefore = useStudySyncStore.getState().cards.length;
      expect(screen.getByRole('button', { name: 'Show MindMap' })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      expect(screen.getByRole('button', { name: 'Show inspector' })).toHaveAttribute(
        'aria-pressed',
        'false',
      );

      act(() => {
        expect(runCommand('edit.newCard', 'menu')).toBe(true);
      });

      await waitFor(() => {
        expect(useStudySyncStore.getState().cards).toHaveLength(cardCountBefore + 1);
        expect(screen.getByRole('button', { name: 'Hide MindMap' })).toHaveAttribute(
          'aria-pressed',
          'true',
        );
        expect(screen.getByRole('button', { name: 'Hide inspector' })).toHaveAttribute(
          'aria-pressed',
          'true',
        );
      });

      const titleInput = screen.getByLabelText('Title') as HTMLInputElement;
      expect(document.activeElement).toBe(titleInput);
      expect(titleInput.value).toBe('Untitled card');
      expect(useStudySyncStore.getState().cards.at(-1)?.origin).toBe('own');
    });

    it('exposes queued card deletions to Edit menu and Cmd/Ctrl+Z Undo across empty history, earlier highlight delete, delete failure, and interleaved highlight delete', async () => {
      const unbindRef: { current: (() => void) | null } = { current: null };
      const setupWorkspace = async () => {
        unbindRef.current?.();
        const { backend } = createMemoryBackendWithPreview({
          library: {
            '/books/habits.txt': new TextEncoder().encode(
              'Cue, craving, response, reward, and repetition.',
            ),
          },
        });
        const temp = createStudySyncStore(backend);
        useStudySyncStore.setState(temp.getState(), true);
        unbindRef.current = temp.subscribe((next) => {
          useStudySyncStore.setState(next);
        });
        const rendered = render(<StudyWorkspace />);
        await screen.findByRole('region', { name: 'Document reader' });
        await act(async () => {
          await temp.getState().openDocument();
        });
        fireEvent.click(screen.getByRole('button', { name: 'Show MindMap' }));
        const notebookId = temp.getState().notebook!.id;
        const docId = temp.getState().activeDocumentId!;
        return { backend, temp, notebookId, docId, unmount: rendered.unmount };
      };

      const blurActiveField = () => {
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
      };

      try {
        // 1) No earlier deletion: queued card delete immediately enables Edit ▸ Undo Delete Card
        //    and works from both Edit menu and Cmd/Ctrl+Z.
        for (const trigger of ['menu', 'shortcut'] as const) {
          forgetRecentCommandRuns();
          const { backend, temp, notebookId, unmount } = await setupWorkspace();
          const parent = (await act(async () =>
            temp.getState().createOwnCard({ title: `Parent ${trigger}` }),
          ))!;
          act(() => temp.getState().selectNode(parent.node.id));
          blurActiveField();

          const originalCreateCard = backend.createCard.bind(backend);
          const restoreCardSpy = vi.spyOn(backend, 'restoreCard');
          let releaseCreate!: () => void;
          let markCommitted!: () => void;
          const committed = new Promise<void>((resolve) => {
            markCommitted = resolve;
          });
          vi.spyOn(backend, 'createCard').mockImplementationOnce(async (input) => {
            const created = await originalCreateCard(input);
            markCommitted();
            await new Promise<void>((resolve) => {
              releaseCreate = resolve;
            });
            return created;
          });

          const childPromise = temp.getState().createOwnCard({ title: `Child ${trigger}` });
          await committed;

          // Delete parent via Edit menu while child response is still paused.
          act(() => {
            expect(runCommand('edit.deleteCard', 'menu')).toBe(true);
          });

          await waitFor(() => {
            expect(commandState('edit.undoDelete')).toEqual({
              id: 'edit.undoDelete',
              enabled: true,
              title: 'Undo Delete Card',
            });
          });

          // Trigger Undo while parent delete is still queued behind child create.
          blurActiveField();
          act(() => {
            if (trigger === 'menu') {
              expect(runCommand('edit.undoDelete', 'menu')).toBe(true);
            } else {
              fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', ctrlKey: true });
            }
          });
          await waitFor(() => {
            expect(commandState('edit.undoDelete').enabled).toBe(false);
          });

          releaseCreate();
          const child = (await childPromise)!;
          await waitFor(async () => {
            const graph = await backend.loadNotebookGraph(notebookId);
            expect(graph.cards.some((c) => c.id === parent.card.id)).toBe(true);
            expect(graph.nodes.find((n) => n.id === child.node.id)?.parentNodeId).toBe(
              parent.node.id,
            );
            expect(graph.edges).toMatchObject([
              { sourceNodeId: parent.node.id, targetNodeId: child.node.id },
            ]);
          });
          expect(restoreCardSpy).toHaveBeenCalledWith(parent.card.id);
          expect(temp.getState().nodes.find((n) => n.id === child.node.id)?.parentNodeId).toBe(
            parent.node.id,
          );
          unmount();
        }

        // 2) Earlier highlight deletion exists: queued card delete takes over Edit ▸ Undo Delete Card,
        //    Undo restores the card + edge without touching the earlier highlight, and the earlier
        //    highlight stays undoable afterwards.
        {
          forgetRecentCommandRuns();
          const { backend, temp, notebookId, docId, unmount } = await setupWorkspace();
          const annOld = (await act(async () => {
            temp.getState().setSelection({
              documentId: docId,
              anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 12, lineIndex: 0 },
              text: 'Cue, craving',
              imagePng: null,
            });
            return temp.getState().createAnnotationFromSelection();
          }))!;
          await act(async () => {
            await temp.getState().removeAnnotation(annOld.id);
          });
          await waitFor(() => {
            expect(commandState('edit.undoDelete')).toEqual({
              id: 'edit.undoDelete',
              enabled: true,
              title: 'Undo Delete Highlight',
            });
          });

          const parent = (await act(async () =>
            temp.getState().createOwnCard({ title: 'Parent with old highlight' }),
          ))!;
          act(() => temp.getState().selectNode(parent.node.id));
          blurActiveField();

          const originalCreateCard = backend.createCard.bind(backend);
          const restoreAnnSpy = vi.spyOn(backend, 'restoreAnnotation');
          let releaseCreate!: () => void;
          let markCommitted!: () => void;
          const committed = new Promise<void>((resolve) => {
            markCommitted = resolve;
          });
          vi.spyOn(backend, 'createCard').mockImplementationOnce(async (input) => {
            const created = await originalCreateCard(input);
            markCommitted();
            await new Promise<void>((resolve) => {
              releaseCreate = resolve;
            });
            return created;
          });

          const childPromise = temp.getState().createOwnCard({ title: 'Child under parent' });
          await committed;

          act(() => {
            expect(runCommand('edit.deleteCard', 'menu')).toBe(true);
          });
          await waitFor(() => {
            expect(commandState('edit.undoDelete')).toEqual({
              id: 'edit.undoDelete',
              enabled: true,
              title: 'Undo Delete Card',
            });
          });

          // Trigger Undo from Edit menu while delete is queued -> locks card delete, leaves annOld deleted.
          act(() => {
            expect(runCommand('edit.undoDelete', 'menu')).toBe(true);
          });
          expect(restoreAnnSpy).not.toHaveBeenCalled();

          releaseCreate();
          const child = (await childPromise)!;
          await waitFor(async () => {
            const graph = await backend.loadNotebookGraph(notebookId);
            expect(graph.cards.some((c) => c.id === parent.card.id)).toBe(true);
            expect(graph.nodes.find((n) => n.id === child.node.id)?.parentNodeId).toBe(
              parent.node.id,
            );
            expect(graph.edges).toMatchObject([
              { sourceNodeId: parent.node.id, targetNodeId: child.node.id },
            ]);
            expect(graph.annotations.some((a) => a.id === annOld.id)).toBe(false);
          });
          expect(restoreAnnSpy).not.toHaveBeenCalled();

          // Earlier highlight deletion is still available for the next Undo.
          await waitFor(() => {
            expect(commandState('edit.undoDelete')).toEqual({
              id: 'edit.undoDelete',
              enabled: true,
              title: 'Undo Delete Highlight',
            });
          });
          act(() => {
            expect(runCommand('edit.undoDelete', 'menu')).toBe(true);
          });
          await waitFor(async () => {
            const graph = await backend.loadNotebookGraph(notebookId);
            expect(graph.annotations.some((a) => a.id === annOld.id)).toBe(true);
          });
          unmount();
        }

        // 3) Queued card delete fails while an earlier highlight deletion exists:
        //    Undo triggered while queued locks onto the failed card delete, finishes cleanly
        //    without restoring the earlier highlight, and keeps the earlier highlight undoable.
        {
          forgetRecentCommandRuns();
          const { backend, temp, notebookId, docId, unmount } = await setupWorkspace();
          const annOld = (await act(async () => {
            temp.getState().setSelection({
              documentId: docId,
              anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 12, lineIndex: 0 },
              text: 'Cue, craving',
              imagePng: null,
            });
            return temp.getState().createAnnotationFromSelection();
          }))!;
          await act(async () => {
            await temp.getState().removeAnnotation(annOld.id);
          });

          const parent = (await act(async () =>
            temp.getState().createOwnCard({ title: 'Parent whose delete fails' }),
          ))!;
          act(() => temp.getState().selectNode(parent.node.id));
          blurActiveField();

          const originalCreateCard = backend.createCard.bind(backend);
          const restoreCardSpy = vi.spyOn(backend, 'restoreCard');
          const restoreAnnSpy = vi.spyOn(backend, 'restoreAnnotation');
          let releaseCreate!: () => void;
          let markCommitted!: () => void;
          const committed = new Promise<void>((resolve) => {
            markCommitted = resolve;
          });
          vi.spyOn(backend, 'createCard').mockImplementationOnce(async (input) => {
            const created = await originalCreateCard(input);
            markCommitted();
            await new Promise<void>((resolve) => {
              releaseCreate = resolve;
            });
            return created;
          });
          vi.spyOn(backend, 'deleteCard').mockRejectedValueOnce(new Error('delete failed'));

          const childPromise = temp.getState().createOwnCard({ title: 'Child kept on fail' });
          await committed;

          act(() => {
            expect(runCommand('edit.deleteCard', 'menu')).toBe(true);
          });
          await waitFor(() => {
            expect(commandState('edit.undoDelete')).toEqual({
              id: 'edit.undoDelete',
              enabled: true,
              title: 'Undo Delete Card',
            });
          });

          // Press Cmd+Z while parent delete is queued.
          blurActiveField();
          act(() => {
            fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', metaKey: true });
          });

          releaseCreate();
          const child = (await childPromise)!;
          await waitFor(() => {
            expect(temp.getState().error).toContain('delete failed');
          });
          const graphAfterFail = await backend.loadNotebookGraph(notebookId);
          expect(graphAfterFail.cards.some((c) => c.id === parent.card.id)).toBe(true);
          expect(graphAfterFail.nodes.find((n) => n.id === child.node.id)?.parentNodeId).toBe(
            parent.node.id,
          );
          expect(graphAfterFail.annotations.some((a) => a.id === annOld.id)).toBe(false);
          expect(restoreCardSpy).not.toHaveBeenCalled();
          expect(restoreAnnSpy).not.toHaveBeenCalled();

          // Earlier highlight deletion survived and is restored by the next Undo.
          expect(commandState('edit.undoDelete')).toEqual({
            id: 'edit.undoDelete',
            enabled: true,
            title: 'Undo Delete Highlight',
          });
          // Clear the 150ms menu/keyboard key-equivalent dedup window between distinct user Undos.
          forgetRecentCommandRuns();
          act(() => {
            expect(runCommand('edit.undoDelete', 'menu')).toBe(true);
          });
          await waitFor(async () => {
            const graph = await backend.loadNotebookGraph(notebookId);
            expect(graph.annotations.some((a) => a.id === annOld.id)).toBe(true);
          });
          unmount();
        }

        // 3b) Queued card delete fails WITHOUT prior Undo: failed card record is removed
        //     and Edit ▸ Undo reverts cleanly to the earlier highlight deletion.
        {
          forgetRecentCommandRuns();
          const { backend, temp, notebookId, docId, unmount } = await setupWorkspace();
          const annOld = (await act(async () => {
            temp.getState().setSelection({
              documentId: docId,
              anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 12, lineIndex: 0 },
              text: 'Cue, craving',
              imagePng: null,
            });
            return temp.getState().createAnnotationFromSelection();
          }))!;
          await act(async () => {
            await temp.getState().removeAnnotation(annOld.id);
          });

          const parent = (await act(async () =>
            temp.getState().createOwnCard({ title: 'Parent whose delete fails passively' }),
          ))!;
          act(() => temp.getState().selectNode(parent.node.id));
          blurActiveField();

          const originalCreateCard = backend.createCard.bind(backend);
          let releaseCreate!: () => void;
          let markCommitted!: () => void;
          const committed = new Promise<void>((resolve) => {
            markCommitted = resolve;
          });
          vi.spyOn(backend, 'createCard').mockImplementationOnce(async (input) => {
            const created = await originalCreateCard(input);
            markCommitted();
            await new Promise<void>((resolve) => {
              releaseCreate = resolve;
            });
            return created;
          });
          vi.spyOn(backend, 'deleteCard').mockRejectedValueOnce(new Error('passive delete failed'));

          const childPromise = temp.getState().createOwnCard({ title: 'Child kept passively' });
          await committed;

          act(() => {
            expect(runCommand('edit.deleteCard', 'menu')).toBe(true);
          });
          await waitFor(() => {
            expect(commandState('edit.undoDelete')).toEqual({
              id: 'edit.undoDelete',
              enabled: true,
              title: 'Undo Delete Card',
            });
          });

          releaseCreate();
          await childPromise;
          await waitFor(() => {
            expect(temp.getState().error).toContain('passive delete failed');
            expect(commandState('edit.undoDelete')).toEqual({
              id: 'edit.undoDelete',
              enabled: true,
              title: 'Undo Delete Highlight',
            });
          });

          act(() => {
            expect(runCommand('edit.undoDelete', 'menu')).toBe(true);
          });
          await waitFor(async () => {
            const graph = await backend.loadNotebookGraph(notebookId);
            expect(graph.annotations.some((a) => a.id === annOld.id)).toBe(true);
            expect(graph.cards.some((c) => c.id === parent.card.id)).toBe(true);
          });
          unmount();
        }

        // 4) Highlight deleted WHILE card deletion is still queued:
        //    Undo routes to the newer highlight first, then flips back to the queued card delete.
        {
          forgetRecentCommandRuns();
          const { backend, temp, notebookId, docId, unmount } = await setupWorkspace();
          const annDuringQueue = (await act(async () => {
            temp.getState().setSelection({
              documentId: docId,
              anchor: { format: 'txt', startByteOffset: 14, endByteOffset: 22, lineIndex: 0 },
              text: 'response',
              imagePng: null,
            });
            return temp.getState().createAnnotationFromSelection();
          }))!;

          const parent = (await act(async () =>
            temp.getState().createOwnCard({ title: 'Parent queued before highlight' }),
          ))!;
          act(() => temp.getState().selectNode(parent.node.id));
          blurActiveField();

          const originalCreateCard = backend.createCard.bind(backend);
          let releaseCreate!: () => void;
          let markCommitted!: () => void;
          const committed = new Promise<void>((resolve) => {
            markCommitted = resolve;
          });
          vi.spyOn(backend, 'createCard').mockImplementationOnce(async (input) => {
            const created = await originalCreateCard(input);
            markCommitted();
            await new Promise<void>((resolve) => {
              releaseCreate = resolve;
            });
            return created;
          });

          const childPromise = temp.getState().createOwnCard({ title: 'Child interleaved' });
          await committed;

          // Queue parent card delete first -> Undo Delete Card is active.
          act(() => {
            expect(runCommand('edit.deleteCard', 'menu')).toBe(true);
          });
          await waitFor(() => {
            expect(commandState('edit.undoDelete')).toEqual({
              id: 'edit.undoDelete',
              enabled: true,
              title: 'Undo Delete Card',
            });
          });

          // While card delete is still queued, delete a highlight -> highlight Undo takes precedence.
          await act(async () => {
            await temp.getState().removeAnnotation(annDuringQueue.id);
          });
          await waitFor(() => {
            expect(commandState('edit.undoDelete')).toEqual({
              id: 'edit.undoDelete',
              enabled: true,
              title: 'Undo Delete Highlight',
            });
          });

          // First Undo (Edit menu) restores the newer highlight, then exposes queued card delete again.
          act(() => {
            expect(runCommand('edit.undoDelete', 'menu')).toBe(true);
          });
          await waitFor(() => {
            expect(temp.getState().annotations.some((a) => a.id === annDuringQueue.id)).toBe(true);
            expect(commandState('edit.undoDelete')).toEqual({
              id: 'edit.undoDelete',
              enabled: true,
              title: 'Undo Delete Card',
            });
          });

          // Second Undo (Cmd/Ctrl+Z) locks and restores the queued card delete once queue finishes.
          blurActiveField();
          forgetRecentCommandRuns();
          act(() => {
            fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', ctrlKey: true });
          });

          releaseCreate();
          const child = (await childPromise)!;
          await waitFor(async () => {
            const graph = await backend.loadNotebookGraph(notebookId);
            expect(graph.annotations.some((a) => a.id === annDuringQueue.id)).toBe(true);
            expect(graph.cards.some((c) => c.id === parent.card.id)).toBe(true);
            expect(graph.nodes.find((n) => n.id === child.node.id)?.parentNodeId).toBe(
              parent.node.id,
            );
            expect(graph.edges).toMatchObject([
              { sourceNodeId: parent.node.id, targetNodeId: child.node.id },
            ]);
          });
          unmount();
        }
      } finally {
        unbindRef.current?.();
      }
    });

    it('keeps Highlights & Notes panel Undo visible after deleting a card and restores only the highlight while preserving card Undo', async () => {
      const unbindRef: { current: (() => void) | null } = { current: null };
      try {
        const { backend } = createMemoryBackendWithPreview({
          library: {
            '/books/habits.txt': new TextEncoder().encode(
              'Cue, craving, response, reward, and repetition.',
            ),
          },
        });
        const temp = createStudySyncStore(backend);
        useStudySyncStore.setState(temp.getState(), true);
        unbindRef.current = temp.subscribe((next) => {
          useStudySyncStore.setState(next);
        });

        render(<StudyWorkspace />);
        await screen.findByRole('region', { name: 'Document reader' });
        await act(async () => {
          await temp.getState().openDocument();
        });
        fireEvent.click(screen.getByRole('button', { name: 'Show MindMap' }));
        const notebookId = temp.getState().notebook!.id;
        const docId = temp.getState().activeDocumentId!;

        // 1) Delete an independent highlight: panel Undo button appears and global Undo targets it.
        const annOld = (await act(async () => {
          temp.getState().setSelection({
            documentId: docId,
            anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 12, lineIndex: 0 },
            text: 'Cue, craving',
            imagePng: null,
          });
          return temp.getState().createAnnotationFromSelection();
        }))!;
        await act(async () => {
          await temp.getState().removeAnnotation(annOld.id);
        });
        expect(screen.getByTestId('undo-delete-annotation-button')).toBeInTheDocument();
        expect(commandState('edit.undoDelete')).toEqual({
          id: 'edit.undoDelete',
          enabled: true,
          title: 'Undo Delete Highlight',
        });

        // 2) Create and delete an own card: global Undo switches to the card, but the panel's
        //    dedicated Undo annotation deletion button remains visible.
        const ownCard = (await act(async () =>
          temp.getState().createOwnCard({ title: 'Own card to keep deleted' }),
        ))!;
        act(() => temp.getState().selectNode(ownCard.node.id));
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
        await act(async () => {
          await temp.getState().removeCard(ownCard.card.id);
        });

        await waitFor(() => {
          expect(commandState('edit.undoDelete')).toEqual({
            id: 'edit.undoDelete',
            enabled: true,
            title: 'Undo Delete Card',
          });
        });
        const panelUndoButton = screen.getByTestId('undo-delete-annotation-button');
        expect(panelUndoButton).toBeInTheDocument();

        // 3) Click the panel button: only the highlight is restored; the card stays deleted
        //    and remains undoable via global Edit ▸ Undo / Cmd+Z.
        fireEvent.click(panelUndoButton);
        await waitFor(async () => {
          const graph = await backend.loadNotebookGraph(notebookId);
          expect(graph.annotations.some((a) => a.id === annOld.id)).toBe(true);
          expect(graph.cards.some((c) => c.id === ownCard.card.id)).toBe(false);
        });
        expect(temp.getState().annotations.some((a) => a.id === annOld.id)).toBe(true);
        expect(temp.getState().cards.some((c) => c.id === ownCard.card.id)).toBe(false);
        expect(screen.queryByTestId('undo-delete-annotation-button')).not.toBeInTheDocument();
        expect(commandState('edit.undoDelete')).toEqual({
          id: 'edit.undoDelete',
          enabled: true,
          title: 'Undo Delete Card',
        });

        // 4) Global Undo now restores the deleted own card.
        forgetRecentCommandRuns();
        act(() => {
          expect(runCommand('edit.undoDelete', 'menu')).toBe(true);
        });
        await waitFor(async () => {
          const graph = await backend.loadNotebookGraph(notebookId);
          expect(graph.cards.some((c) => c.id === ownCard.card.id)).toBe(true);
          expect(graph.annotations.some((a) => a.id === annOld.id)).toBe(true);
        });
        expect(commandState('edit.undoDelete').enabled).toBe(false);
      } finally {
        unbindRef.current?.();
      }
    });

    it('preserves chronological opId order when restoring an older deletion fails while a newer deletion happens', async () => {
      const unbindRef: { current: (() => void) | null } = { current: null };
      const setupWorkspace = async () => {
        unbindRef.current?.();
        const { backend } = createMemoryBackendWithPreview({
          library: {
            '/books/habits.txt': new TextEncoder().encode(
              'Cue, craving, response, reward, and repetition.',
            ),
          },
        });
        const temp = createStudySyncStore(backend);
        useStudySyncStore.setState(temp.getState(), true);
        unbindRef.current = temp.subscribe((next) => {
          useStudySyncStore.setState(next);
        });
        const rendered = render(<StudyWorkspace />);
        await screen.findByRole('region', { name: 'Document reader' });
        await act(async () => {
          await temp.getState().openDocument();
        });
        fireEvent.click(screen.getByRole('button', { name: 'Show MindMap' }));
        const notebookId = temp.getState().notebook!.id;
        const docId = temp.getState().activeDocumentId!;
        return { backend, temp, notebookId, docId, unmount: rendered.unmount };
      };

      try {
        // Direction 1: Highlight restore fails while a newer card deletion happens in flight.
        {
          forgetRecentCommandRuns();
          const { backend, temp, notebookId, docId, unmount } = await setupWorkspace();
          const annOld = (await act(async () => {
            temp.getState().setSelection({
              documentId: docId,
              anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 12, lineIndex: 0 },
              text: 'Cue, craving',
              imagePng: null,
            });
            return temp.getState().createAnnotationFromSelection();
          }))!;
          await act(async () => {
            await temp.getState().removeAnnotation(annOld.id);
          });

          const cardNew = (await act(async () =>
            temp.getState().createOwnCard({ title: 'Newer deleted card' }),
          ))!;

          let rejectAnnRestore!: (err: Error) => void;
          let markAnnRestoreStarted!: () => void;
          const annRestoreStarted = new Promise<void>((resolve) => {
            markAnnRestoreStarted = resolve;
          });
          vi.spyOn(backend, 'restoreAnnotation').mockImplementationOnce(
            () =>
              new Promise((_resolve, reject) => {
                markAnnRestoreStarted();
                rejectAnnRestore = reject;
              }),
          );

          // Start restoring annOld via Edit menu.
          act(() => {
            expect(runCommand('edit.undoDelete', 'menu')).toBe(true);
          });
          await annRestoreStarted;

          // Delete cardNew while annOld restore is in flight.
          await act(async () => {
            await temp.getState().removeCard(cardNew.card.id);
          });
          await waitFor(() => {
            expect(commandState('edit.undoDelete')).toEqual({
              id: 'edit.undoDelete',
              enabled: true,
              title: 'Undo Delete Card',
            });
          });

          // Fail annOld restore: annOld must re-enter BELOW cardNew, not jump ahead of it.
          rejectAnnRestore(new Error('restore highlight failed'));
          await waitFor(() => {
            expect(temp.getState().error).toContain('restore highlight failed');
          });
          expect(commandState('edit.undoDelete')).toEqual({
            id: 'edit.undoDelete',
            enabled: true,
            title: 'Undo Delete Card',
          });
          expect(screen.getByTestId('undo-delete-annotation-button')).toBeInTheDocument();

          // First Edit ▸ Undo restores cardNew; second Edit ▸ Undo restores annOld.
          forgetRecentCommandRuns();
          act(() => {
            expect(runCommand('edit.undoDelete', 'menu')).toBe(true);
          });
          await waitFor(async () => {
            const graph = await backend.loadNotebookGraph(notebookId);
            expect(graph.cards.some((c) => c.id === cardNew.card.id)).toBe(true);
            expect(graph.annotations.some((a) => a.id === annOld.id)).toBe(false);
          });
          expect(commandState('edit.undoDelete')).toEqual({
            id: 'edit.undoDelete',
            enabled: true,
            title: 'Undo Delete Highlight',
          });

          forgetRecentCommandRuns();
          act(() => {
            expect(runCommand('edit.undoDelete', 'menu')).toBe(true);
          });
          await waitFor(async () => {
            const graph = await backend.loadNotebookGraph(notebookId);
            expect(graph.annotations.some((a) => a.id === annOld.id)).toBe(true);
          });
          unmount();
        }

        // Direction 2: Card restore fails while a newer highlight deletion happens in flight.
        {
          forgetRecentCommandRuns();
          const { backend, temp, notebookId, docId, unmount } = await setupWorkspace();
          const cardOld = (await act(async () =>
            temp.getState().createOwnCard({ title: 'Older deleted card' }),
          ))!;
          const annNew = (await act(async () => {
            temp.getState().setSelection({
              documentId: docId,
              anchor: { format: 'txt', startByteOffset: 14, endByteOffset: 22, lineIndex: 0 },
              text: 'response',
              imagePng: null,
            });
            return temp.getState().createAnnotationFromSelection();
          }))!;
          await act(async () => {
            await temp.getState().removeCard(cardOld.card.id);
          });

          let rejectCardRestore!: (err: Error) => void;
          let markCardRestoreStarted!: () => void;
          const cardRestoreStarted = new Promise<void>((resolve) => {
            markCardRestoreStarted = resolve;
          });
          vi.spyOn(backend, 'restoreCard').mockImplementationOnce(
            () =>
              new Promise((_resolve, reject) => {
                markCardRestoreStarted();
                rejectCardRestore = reject;
              }),
          );

          // Start restoring cardOld via Edit menu.
          act(() => {
            expect(runCommand('edit.undoDelete', 'menu')).toBe(true);
          });
          await cardRestoreStarted;

          // Delete annNew while cardOld restore is in flight.
          await act(async () => {
            await temp.getState().removeAnnotation(annNew.id);
          });
          await waitFor(() => {
            expect(commandState('edit.undoDelete')).toEqual({
              id: 'edit.undoDelete',
              enabled: true,
              title: 'Undo Delete Highlight',
            });
          });

          // Fail cardOld restore: cardOld must re-enter BELOW annNew, not jump ahead of it.
          rejectCardRestore(new Error('restore card failed'));
          await waitFor(() => {
            expect(temp.getState().error).toContain('restore card failed');
          });
          expect(commandState('edit.undoDelete')).toEqual({
            id: 'edit.undoDelete',
            enabled: true,
            title: 'Undo Delete Highlight',
          });

          // First Edit ▸ Undo restores annNew; second Edit ▸ Undo restores cardOld.
          forgetRecentCommandRuns();
          act(() => {
            expect(runCommand('edit.undoDelete', 'menu')).toBe(true);
          });
          await waitFor(async () => {
            const graph = await backend.loadNotebookGraph(notebookId);
            expect(graph.annotations.some((a) => a.id === annNew.id)).toBe(true);
            expect(graph.cards.some((c) => c.id === cardOld.card.id)).toBe(false);
          });
          expect(commandState('edit.undoDelete')).toEqual({
            id: 'edit.undoDelete',
            enabled: true,
            title: 'Undo Delete Card',
          });

          forgetRecentCommandRuns();
          act(() => {
            expect(runCommand('edit.undoDelete', 'menu')).toBe(true);
          });
          await waitFor(async () => {
            const graph = await backend.loadNotebookGraph(notebookId);
            expect(graph.cards.some((c) => c.id === cardOld.card.id)).toBe(true);
          });
          unmount();
        }
      } finally {
        unbindRef.current?.();
      }
    });

    it('scopes highlight Undo to the active document so Cmd+Z in another tab never silently restores a hidden highlight (#253)', async () => {
      const unbindRef: { current: (() => void) | null } = { current: null };
      try {
        const { backend } = createMemoryBackendWithPreview({
          library: {
            '/books/alpha.txt': new TextEncoder().encode('Alpha text line one.\n'),
            '/books/beta.txt': new TextEncoder().encode('Beta text line one.\n'),
          },
        });
        const temp = createStudySyncStore(backend);
        useStudySyncStore.setState(temp.getState(), true);
        unbindRef.current = temp.subscribe((next) => {
          useStudySyncStore.setState(next);
        });

        render(<StudyWorkspace />);
        await screen.findByRole('region', { name: 'Document reader' });

        // Open Doc A and Doc B; Doc A becomes active first, then switch between them.
        await act(async () => {
          await temp.getState().openDocument();
        });
        const docAId = temp.getState().activeDocumentId!;
        await act(async () => {
          await temp.getState().openDocument();
        });
        const docBId = temp.getState().activeDocumentId!;
        expect(docBId).not.toBe(docAId);
        const notebookId = temp.getState().notebook!.id;

        // Switch to Doc A, create a highlight, and delete it.
        act(() => {
          temp.getState().activateDocument(docAId);
        });
        const annA = (await act(async () => {
          temp.getState().setSelection({
            documentId: docAId,
            anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 10, lineIndex: 0 },
            text: 'Alpha text',
            imagePng: null,
          });
          return temp.getState().createAnnotationFromSelection();
        }))!;
        await act(async () => {
          await temp.getState().removeAnnotation(annA.id);
        });

        const titleFor = (docId: string) =>
          temp.getState().documents.find((d) => d.id === docId)!.title;
        const pageFor = (docId: string) =>
          screen
            .getAllByTestId('fake-reader-page')
            .find((page) => page.querySelector('h2')?.textContent === titleFor(docId))!;

        await waitFor(() => {
          expect(commandState('edit.undoDelete')).toEqual({
            id: 'edit.undoDelete',
            enabled: true,
            title: 'Undo Delete Highlight',
          });
        });
        expect(
          within(pageFor(docAId)).getByTestId('undo-delete-annotation-button'),
        ).toBeInTheDocument();
        expect(
          within(pageFor(docBId)).queryByTestId('undo-delete-annotation-button'),
        ).not.toBeInTheDocument();

        // Switch to Doc B: Edit ▸ Undo is disabled, Doc B has no panel Undo button, and Cmd+Z does nothing.
        act(() => {
          temp.getState().activateDocument(docBId);
        });
        await waitFor(() => {
          expect(commandState('edit.undoDelete')).toEqual({
            id: 'edit.undoDelete',
            enabled: false,
            title: 'Undo Delete',
          });
        });
        expect(
          within(pageFor(docBId)).queryByTestId('undo-delete-annotation-button'),
        ).not.toBeInTheDocument();

        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
        forgetRecentCommandRuns();
        act(() => {
          fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', metaKey: true });
          fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', ctrlKey: true });
        });
        expect(runCommand('edit.undoDelete', 'menu')).toBe(false);
        expect(temp.getState().annotations.some((a) => a.id === annA.id)).toBe(false);

        // Delete a highlight in Doc B: Undo restores Doc B's highlight, then stops without touching Doc A's.
        const annB = (await act(async () => {
          temp.getState().setSelection({
            documentId: docBId,
            anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 9, lineIndex: 0 },
            text: 'Beta text',
            imagePng: null,
          });
          return temp.getState().createAnnotationFromSelection();
        }))!;
        await act(async () => {
          await temp.getState().removeAnnotation(annB.id);
        });
        await waitFor(() => {
          expect(commandState('edit.undoDelete')).toEqual({
            id: 'edit.undoDelete',
            enabled: true,
            title: 'Undo Delete Highlight',
          });
        });

        forgetRecentCommandRuns();
        act(() => {
          expect(runCommand('edit.undoDelete', 'menu')).toBe(true);
        });
        await waitFor(() => {
          expect(temp.getState().annotations.some((a) => a.id === annB.id)).toBe(true);
          expect(commandState('edit.undoDelete')).toEqual({
            id: 'edit.undoDelete',
            enabled: false,
            title: 'Undo Delete',
          });
        });
        expect(temp.getState().annotations.some((a) => a.id === annA.id)).toBe(false);

        // Return to Doc A: Edit ▸ Undo Delete Highlight and panel Undo return and restore annA.
        act(() => {
          temp.getState().activateDocument(docAId);
        });
        await waitFor(() => {
          expect(commandState('edit.undoDelete')).toEqual({
            id: 'edit.undoDelete',
            enabled: true,
            title: 'Undo Delete Highlight',
          });
        });
        expect(screen.getByTestId('undo-delete-annotation-button')).toBeInTheDocument();

        forgetRecentCommandRuns();
        act(() => {
          expect(runCommand('edit.undoDelete', 'menu')).toBe(true);
        });
        await waitFor(async () => {
          const graph = await backend.loadNotebookGraph(notebookId);
          expect(graph.annotations.some((a) => a.id === annA.id)).toBe(true);
        });
      } finally {
        unbindRef.current?.();
      }
    });

    it('keeps MindMap card Undo reachable in Doc B when Doc A has a newer deleted highlight (#253)', async () => {
      const unbindRef: { current: (() => void) | null } = { current: null };
      try {
        const { backend } = createMemoryBackendWithPreview({
          library: {
            '/books/alpha.txt': new TextEncoder().encode('Alpha text line one.\n'),
            '/books/beta.txt': new TextEncoder().encode('Beta text line one.\n'),
          },
        });
        const temp = createStudySyncStore(backend);
        useStudySyncStore.setState(temp.getState(), true);
        unbindRef.current = temp.subscribe((next) => {
          useStudySyncStore.setState(next);
        });

        render(<StudyWorkspace />);
        await screen.findByRole('region', { name: 'Document reader' });

        await act(async () => {
          await temp.getState().openDocument();
        });
        const docAId = temp.getState().activeDocumentId!;
        await act(async () => {
          await temp.getState().openDocument();
        });
        const docBId = temp.getState().activeDocumentId!;
        const notebookId = temp.getState().notebook!.id;

        // Delete a MindMap card first, then delete a highlight in Doc A.
        const card = (await act(async () =>
          temp.getState().createOwnCard({ title: 'Canvas card' }),
        ))!;
        await act(async () => {
          await temp.getState().removeCard(card.card.id);
        });

        act(() => {
          temp.getState().activateDocument(docAId);
        });
        const annA = (await act(async () => {
          temp.getState().setSelection({
            documentId: docAId,
            anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 10, lineIndex: 0 },
            text: 'Alpha text',
            imagePng: null,
          });
          return temp.getState().createAnnotationFromSelection();
        }))!;
        await act(async () => {
          await temp.getState().removeAnnotation(annA.id);
        });

        // In Doc A, the newer highlight deletion is on top.
        await waitFor(() => {
          expect(commandState('edit.undoDelete')).toEqual({
            id: 'edit.undoDelete',
            enabled: true,
            title: 'Undo Delete Highlight',
          });
        });

        // Switching to Doc B skips Doc A's highlight and exposes the MindMap card deletion.
        act(() => {
          temp.getState().activateDocument(docBId);
        });
        await waitFor(() => {
          expect(commandState('edit.undoDelete')).toEqual({
            id: 'edit.undoDelete',
            enabled: true,
            title: 'Undo Delete Card',
          });
        });

        forgetRecentCommandRuns();
        act(() => {
          expect(runCommand('edit.undoDelete', 'menu')).toBe(true);
        });
        await waitFor(async () => {
          const graph = await backend.loadNotebookGraph(notebookId);
          expect(graph.cards.some((c) => c.id === card.card.id)).toBe(true);
          expect(graph.annotations.some((a) => a.id === annA.id)).toBe(false);
        });

        // Returning to Doc A still offers Undo Delete Highlight for annA.
        act(() => {
          temp.getState().activateDocument(docAId);
        });
        await waitFor(() => {
          expect(commandState('edit.undoDelete')).toEqual({
            id: 'edit.undoDelete',
            enabled: true,
            title: 'Undo Delete Highlight',
          });
        });
      } finally {
        unbindRef.current?.();
      }
    });
  });

  describe('card links and link Undo (#183)', () => {
    it('shows Link deleted · Undo notice, announces in live region, routes Cmd/Ctrl+Z to Undo Delete Link, and interleaves with card deletions', async () => {
      await renderReady();
      fireEvent.click(screen.getByRole('button', { name: 'Open' }));
      await screen.findByRole('button', { name: 'Simulate selection' });

      const linkStatus = screen.getByTestId('link-deleted-status');
      expect(linkStatus).toHaveTextContent('');

      const a = (await act(async () =>
        useStudySyncStore.getState().createOwnCard({ title: 'First', position: { x: 40, y: 40 } }),
      ))!;
      const b = (await act(async () =>
        useStudySyncStore
          .getState()
          .createOwnCard({ title: 'Second', position: { x: 360, y: 40 } }),
      ))!;
      const c = (await act(async () =>
        useStudySyncStore
          .getState()
          .createOwnCard({ title: 'Third', position: { x: 360, y: 220 } }),
      ))!;
      await act(async () => {
        await useStudySyncStore.getState().connectNodes(a.node.id, b.node.id);
      });
      const edge = useStudySyncStore
        .getState()
        .edges.find((e) => e.sourceNodeId === a.node.id && e.targetNodeId === b.node.id)!;

      // Delete the link -> shows notice, populates status, sets menu command title to Undo Delete Link.
      await act(async () => {
        await useStudySyncStore.getState().removeEdge(edge.id);
      });
      const linkNotice = await screen.findByTestId('link-deleted-notice');
      expect(linkNotice).toHaveTextContent('Link deleted');
      expect(linkStatus).toHaveTextContent('Link deleted');
      expect(commandState('edit.undoDelete')).toEqual({
        id: 'edit.undoDelete',
        enabled: true,
        title: 'Undo Delete Link',
      });

      // Click Undo on the notice -> restores the exact link and dismisses the notice.
      fireEvent.click(within(linkNotice).getByRole('button', { name: 'Undo' }));
      await waitFor(() => {
        expect(useStudySyncStore.getState().edges).toContainEqual(edge);
      });
      expect(screen.queryByTestId('link-deleted-notice')).not.toBeInTheDocument();

      // Interleaving: delete Card C, then delete Link A->B -> Link takes precedence over Card notice & Undo.
      await act(async () => {
        await useStudySyncStore.getState().removeCard(c.card.id);
      });
      expect(await screen.findByTestId('card-deleted-notice')).toBeInTheDocument();
      expect(commandState('edit.undoDelete').title).toBe('Undo Delete Card');

      await act(async () => {
        await useStudySyncStore.getState().removeEdge(edge.id);
      });
      expect(await screen.findByTestId('link-deleted-notice')).toBeInTheDocument();
      expect(screen.queryByTestId('card-deleted-notice')).not.toBeInTheDocument();
      expect(commandState('edit.undoDelete').title).toBe('Undo Delete Link');

      // First Cmd+Z restores Link A->B, yielding Undo back to Card C.
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      forgetRecentCommandRuns();
      fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', metaKey: true });
      await waitFor(() => {
        expect(useStudySyncStore.getState().edges).toContainEqual(edge);
      });
      expect(commandState('edit.undoDelete').title).toBe('Undo Delete Card');

      // Second Cmd+Z restores Card C.
      forgetRecentCommandRuns();
      fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', metaKey: true });
      await waitFor(() => {
        expect(useStudySyncStore.getState().cards.some((card) => card.id === c.card.id)).toBe(true);
      });
      expect(commandState('edit.undoDelete').enabled).toBe(false);
    });

    it('withdraws stale link notice when another edge delete queues ahead and keeps notice Undo and global Cmd+Z targeting the right edge across delayed queues', async () => {
      const unbindRef: { current: (() => void) | null } = { current: null };
      const { backend } = createMemoryBackendWithPreview({
        library: {
          '/books/links.txt': new TextEncoder().encode('Alpha beta gamma delta.'),
        },
      });
      const temp = createStudySyncStore(backend);
      useStudySyncStore.setState(temp.getState(), true);
      unbindRef.current = temp.subscribe((next) => {
        useStudySyncStore.setState(next);
      });
      const rendered = render(<StudyWorkspace />);

      try {
        await screen.findByRole('region', { name: 'Document reader' });
        await act(async () => {
          await temp.getState().openDocument();
        });
        fireEvent.click(screen.getByRole('button', { name: 'Show MindMap' }));
        const notebookId = temp.getState().notebook!.id;

        const a = (await act(async () =>
          temp.getState().createOwnCard({ title: 'A', position: { x: 40, y: 40 } }),
        ))!;
        const b = (await act(async () =>
          temp.getState().createOwnCard({ title: 'B', position: { x: 360, y: 40 } }),
        ))!;
        const c = (await act(async () =>
          temp.getState().createOwnCard({ title: 'C', position: { x: 360, y: 220 } }),
        ))!;
        await act(async () => {
          await temp.getState().connectNodes(a.node.id, b.node.id);
          await temp.getState().connectNodes(b.node.id, c.node.id);
        });
        const edgeA = temp
          .getState()
          .edges.find((e) => e.sourceNodeId === a.node.id && e.targetNodeId === b.node.id)!;
        const edgeB = temp
          .getState()
          .edges.find((e) => e.sourceNodeId === b.node.id && e.targetNodeId === c.node.id)!;

        // --- Timing 1: Delete edgeA (notice shown), then queue delete edgeB while cardGraphQueue is held ---
        await act(async () => {
          await temp.getState().removeEdge(edgeA.id);
        });
        expect(await screen.findByTestId('link-deleted-notice')).toBeInTheDocument();

        // Hold cardGraphQueue with a slow createCard so removeEdge(edgeB) enqueues in
        // undoableDeletions BEFORE its snapshot enters deletedEdgeHistory.
        const origCreateCard = backend.createCard.bind(backend);
        let releaseBlocker1!: () => void;
        let markBlocker1Started!: () => void;
        const blocker1Started = new Promise<void>((resolve) => {
          markBlocker1Started = resolve;
        });
        const blocker1Gate = new Promise<void>((resolve) => {
          releaseBlocker1 = resolve;
        });
        vi.spyOn(backend, 'createCard').mockImplementationOnce(async (input) => {
          markBlocker1Started();
          await blocker1Gate;
          return origCreateCard(input);
        });

        let blocker1Promise!: Promise<unknown>;
        act(() => {
          blocker1Promise = temp.getState().createOwnCard({ title: 'Blocker 1' });
        });
        await blocker1Started;

        let removeBPromise!: Promise<void>;
        act(() => {
          removeBPromise = temp.getState().removeEdge(edgeB.id);
        });

        // edgeB is now on top of undoableDeletions while its snapshot is not written yet:
        // edgeA's stale notice MUST be withdrawn immediately so Undo cannot claim edgeB.
        expect(temp.getState().deletedEdgeHistory.map((s) => s.edge.id)).toEqual([edgeA.id]);
        expect(temp.getState().undoableDeletions.at(-1)?.targetId).toBe(edgeB.id);
        expect(screen.queryByTestId('link-deleted-notice')).not.toBeInTheDocument();

        // Global Cmd+Z while edgeB is still queued targets edgeB (not edgeA).
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
        forgetRecentCommandRuns();
        fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', metaKey: true });

        releaseBlocker1();
        await act(async () => {
          await Promise.all([blocker1Promise, removeBPromise]);
        });
        await waitFor(async () => {
          const graph = await backend.loadNotebookGraph(notebookId);
          expect(graph.edges.some((e) => e.id === edgeB.id)).toBe(true);
          expect(graph.edges.some((e) => e.id === edgeA.id)).toBe(false);
        });

        // Second global Cmd+Z restores edgeA.
        forgetRecentCommandRuns();
        fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', metaKey: true });
        await waitFor(async () => {
          const graph = await backend.loadNotebookGraph(notebookId);
          expect(graph.edges.some((e) => e.id === edgeA.id)).toBe(true);
          expect(graph.edges.some((e) => e.id === edgeB.id)).toBe(true);
        });

        // --- Timing 2: Older delete (edgeA) updates deletedEdgeHistory AFTER newer delete (edgeB) is queued ---
        let releaseBlocker2!: () => void;
        let markBlocker2Started!: () => void;
        const blocker2Started = new Promise<void>((resolve) => {
          markBlocker2Started = resolve;
        });
        const blocker2Gate = new Promise<void>((resolve) => {
          releaseBlocker2 = resolve;
        });
        vi.spyOn(backend, 'createCard').mockImplementationOnce(async (input) => {
          markBlocker2Started();
          await blocker2Gate;
          return origCreateCard(input);
        });

        const origDeleteEdge = backend.deleteEdge.bind(backend);
        let releaseDeleteA!: () => void;
        let markDeleteAEntered!: () => void;
        const deleteAEntered = new Promise<void>((resolve) => {
          markDeleteAEntered = resolve;
        });
        const deleteAGate = new Promise<void>((resolve) => {
          releaseDeleteA = resolve;
        });
        vi.spyOn(backend, 'deleteEdge').mockImplementationOnce(async (edgeId) => {
          markDeleteAEntered();
          await deleteAGate;
          return origDeleteEdge(edgeId);
        });

        let blocker2Promise!: Promise<unknown>;
        act(() => {
          blocker2Promise = temp.getState().createOwnCard({ title: 'Blocker 2' });
        });
        await blocker2Started;

        // Enqueue edgeA first, then edgeB before edgeA's queue callback runs.
        let removeA2Promise!: Promise<void>;
        let removeB2Promise!: Promise<void>;
        act(() => {
          removeA2Promise = temp.getState().removeEdge(edgeA.id);
          removeB2Promise = temp.getState().removeEdge(edgeB.id);
        });
        expect(temp.getState().undoableDeletions.map((u) => u.targetId)).toEqual([
          edgeA.id,
          edgeB.id,
        ]);

        // Release blocker2 -> edgeA writes its snapshot to deletedEdgeHistory while paused in
        // backend.deleteEdge, with edgeB already ahead of it in undoableDeletions.
        releaseBlocker2();
        await deleteAEntered;
        expect(temp.getState().deletedEdgeHistory.map((s) => s.edge.id)).toEqual([edgeA.id]);
        // Notice must NOT pop up for overtaken edgeA!
        expect(screen.queryByTestId('link-deleted-notice')).not.toBeInTheDocument();

        // Release deleteA -> edgeB runs, writes its snapshot, and shows the notice bound to edgeB.
        releaseDeleteA();
        await act(async () => {
          await Promise.all([blocker2Promise, removeA2Promise, removeB2Promise]);
        });
        const noticeForB = await screen.findByTestId('link-deleted-notice');

        // Clicking Undo on the notice restores edgeB (leaving edgeA deleted).
        const statusEl = screen.getByTestId('link-deleted-status');
        const seenAfterB: string[] = [];
        const observerAfterB = new MutationObserver(() =>
          seenAfterB.push(statusEl.textContent ?? ''),
        );
        observerAfterB.observe(statusEl, { childList: true, characterData: true, subtree: true });
        try {
          fireEvent.click(within(noticeForB).getByRole('button', { name: 'Undo' }));
          await waitFor(async () => {
            const graph = await backend.loadNotebookGraph(notebookId);
            expect(graph.edges.some((e) => e.id === edgeB.id)).toBe(true);
            expect(graph.edges.some((e) => e.id === edgeA.id)).toBe(false);
          });
          // Undoing B must NOT re-announce A as a new link deletion.
          expect(screen.queryByTestId('link-deleted-notice')).not.toBeInTheDocument();
          expect(seenAfterB).toEqual([]);
        } finally {
          observerAfterB.disconnect();
        }

        // Global Cmd+Z next restores edgeA.
        forgetRecentCommandRuns();
        fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', metaKey: true });
        await waitFor(async () => {
          const graph = await backend.loadNotebookGraph(notebookId);
          expect(graph.edges.some((e) => e.id === edgeA.id)).toBe(true);
        });
      } finally {
        rendered.unmount();
        unbindRef.current?.();
      }
    });

    it('surfaces the notice and announces once for edgeA when a queued newer edgeB delete fails and rolls back', async () => {
      const unbindRef: { current: (() => void) | null } = { current: null };
      const { backend } = createMemoryBackendWithPreview({
        library: {
          '/books/links-rollback.txt': new TextEncoder().encode('Alpha beta gamma delta.'),
        },
      });
      const temp = createStudySyncStore(backend);
      useStudySyncStore.setState(temp.getState(), true);
      unbindRef.current = temp.subscribe((next) => {
        useStudySyncStore.setState(next);
      });
      const rendered = render(<StudyWorkspace />);

      try {
        await screen.findByRole('region', { name: 'Document reader' });
        await act(async () => {
          await temp.getState().openDocument();
        });
        fireEvent.click(screen.getByRole('button', { name: 'Show MindMap' }));
        const notebookId = temp.getState().notebook!.id;

        const a = (await act(async () =>
          temp.getState().createOwnCard({ title: 'A', position: { x: 40, y: 40 } }),
        ))!;
        const b = (await act(async () =>
          temp.getState().createOwnCard({ title: 'B', position: { x: 360, y: 40 } }),
        ))!;
        const c = (await act(async () =>
          temp.getState().createOwnCard({ title: 'C', position: { x: 360, y: 220 } }),
        ))!;
        await act(async () => {
          await temp.getState().connectNodes(a.node.id, b.node.id);
          await temp.getState().connectNodes(b.node.id, c.node.id);
        });
        const edgeA = temp
          .getState()
          .edges.find((e) => e.sourceNodeId === a.node.id && e.targetNodeId === b.node.id)!;
        const edgeB = temp
          .getState()
          .edges.find((e) => e.sourceNodeId === b.node.id && e.targetNodeId === c.node.id)!;

        const linkStatus = screen.getByTestId('link-deleted-status');
        const seenAnnouncements: string[] = [];
        const observer = new MutationObserver(() => {
          seenAnnouncements.push(linkStatus.textContent ?? '');
        });
        observer.observe(linkStatus, { childList: true, characterData: true, subtree: true });

        try {
          // Hold deleteEdge(edgeA) so edgeB is enqueued BEFORE edgeA finishes; then let
          // edgeA succeed and make edgeB fail on the backend.
          const origDeleteEdge = backend.deleteEdge.bind(backend);
          let markDeleteAEntered!: () => void;
          const deleteAEntered = new Promise<void>((resolve) => {
            markDeleteAEntered = resolve;
          });
          let releaseDeleteA!: () => void;
          const deleteAGate = new Promise<void>((resolve) => {
            releaseDeleteA = resolve;
          });
          let markDeleteBEntered!: () => void;
          const deleteBEntered = new Promise<void>((resolve) => {
            markDeleteBEntered = resolve;
          });
          let rejectDeleteB!: (err: Error) => void;
          const deleteBGate = new Promise<never>((_resolve, reject) => {
            rejectDeleteB = reject;
          });

          vi.spyOn(backend, 'deleteEdge')
            .mockImplementationOnce(async (edgeId) => {
              markDeleteAEntered();
              await deleteAGate;
              return origDeleteEdge(edgeId);
            })
            .mockImplementationOnce(async () => {
              markDeleteBEntered();
              return deleteBGate;
            });

          // 1. Enqueue edgeA, wait until it enters backend.deleteEdge, then enqueue edgeB.
          let removeAPromise!: Promise<void>;
          let removeBPromise!: Promise<void>;
          act(() => {
            removeAPromise = temp.getState().removeEdge(edgeA.id);
          });
          await deleteAEntered;
          act(() => {
            removeBPromise = temp.getState().removeEdge(edgeB.id);
          });
          expect(temp.getState().undoableDeletions.map((u) => u.targetId)).toEqual([
            edgeA.id,
            edgeB.id,
          ]);

          // 2. Let edgeA succeed while edgeB enters backend.deleteEdge (still pending on top).
          releaseDeleteA();
          await deleteBEntered;
          expect(screen.queryByTestId('link-deleted-notice')).not.toBeInTheDocument();
          expect(seenAnnouncements).toEqual([]);

          // 3. Fail edgeB -> rollback leaves only edgeB on canvas/backend and puts edgeA back on top.
          rejectDeleteB(new Error('edge B write failed'));
          await act(async () => {
            await Promise.all([removeAPromise, removeBPromise]);
          });

          expect(temp.getState().edges.map((e) => e.id)).toEqual([edgeB.id]);
          const graphAfterRollback = await backend.loadNotebookGraph(notebookId);
          expect(graphAfterRollback.edges.map((e) => e.id)).toEqual([edgeB.id]);
          expect(temp.getState().undoableDeletions.map((u) => u.targetId)).toEqual([edgeA.id]);

          // Notice surfaces for edgeA and live region announces exactly once.
          const noticeForA = await screen.findByTestId('link-deleted-notice');
          expect(noticeForA).toHaveTextContent('Link deleted');
          await waitFor(() => expect(seenAnnouncements).toEqual(['Link deleted']));

          // Clicking Undo on the notice restores edgeA (keeping edgeB intact).
          fireEvent.click(within(noticeForA).getByRole('button', { name: 'Undo' }));
          await waitFor(async () => {
            const graph = await backend.loadNotebookGraph(notebookId);
            expect(graph.edges.map((e) => e.id).sort()).toEqual([edgeA.id, edgeB.id].sort());
          });
          expect(
            temp
              .getState()
              .edges.map((e) => e.id)
              .sort(),
          ).toEqual([edgeA.id, edgeB.id].sort());
          expect(screen.queryByTestId('link-deleted-notice')).not.toBeInTheDocument();
        } finally {
          observer.disconnect();
        }
      } finally {
        rendered.unmount();
        unbindRef.current?.();
      }
    });
  });

  describe('File ▸ Export Notebook as Markdown (#187)', () => {
    it('registers file.exportMarkdown in the File menu, exports the notebook, and shows a notice', async () => {
      const exported: string[] = [];
      const backend = createMemoryBackend({
        onExportMarkdown: (markdown) => {
          exported.push(markdown);
        },
      });
      const temp = createStudySyncStore(backend);
      useStudySyncStore.setState(temp.getState(), true);
      const unbind = temp.subscribe((next) => {
        useStudySyncStore.setState(next);
      });
      const rendered = render(<StudyWorkspace />);
      try {
        await waitFor(() => expect(temp.getState().status).toBe('ready'));
        await act(async () => {
          await temp.getState().createOwnCard({ title: 'Exported Card' });
        });

        const fileMenu = MENUS.find((menu) => menu.id === 'file');
        expect(fileMenu?.items).toContain('file.exportMarkdown');
        expect(commandState('file.exportMarkdown').enabled).toBe(true);

        await act(async () => {
          expect(runCommand('file.exportMarkdown', 'menu')).toBe(true);
        });

        await waitFor(() => expect(exported).toHaveLength(1));
        expect(exported[0]).toContain('## Exported Card');
        expect(await screen.findByTestId('markdown-export-notice')).toHaveTextContent(
          'Exported notebook as Markdown (1 card).',
        );
      } finally {
        rendered.unmount();
        unbind();
      }
    });

    it('aborts export when Inspector draft persistence fails twice, keeps the draft, and exports latest edits after recovery (#187)', async () => {
      const exported: string[] = [];
      const backend = createMemoryBackend({
        onExportMarkdown: (markdown) => {
          exported.push(markdown);
        },
      });
      const exportSpy = vi.spyOn(backend, 'exportNotebookMarkdown');
      const realUpdateCard = backend.updateCard.bind(backend);
      let failSavesRemaining = 2;
      vi.spyOn(backend, 'updateCard').mockImplementation(async (cardId, patch) => {
        if (failSavesRemaining > 0) {
          failSavesRemaining -= 1;
          throw new Error('disk busy');
        }
        return realUpdateCard(cardId, patch);
      });

      const temp = createStudySyncStore(backend);
      useStudySyncStore.setState(temp.getState(), true);
      const unbind = temp.subscribe((next) => {
        useStudySyncStore.setState(next);
      });
      const rendered = render(<StudyWorkspace />);
      try {
        await waitFor(() => expect(temp.getState().status).toBe('ready'));
        await act(async () => {
          await temp.getState().createOwnCard({ title: 'Old Title' });
        });
        // Open Inspector so CardEditor mounts for the selected card.
        act(() => {
          expect(runCommand('window.inspector', 'menu')).toBe(true);
        });
        const titleInput = await screen.findByLabelText('Title');
        const notesInput = screen.getByLabelText('Notes');
        const tagsInput = screen.getByLabelText('Tags');

        fireEvent.change(titleInput, { target: { value: 'Fresh Title' } });
        fireEvent.change(notesInput, { target: { value: 'Fresh **notes** body' } });
        fireEvent.change(tagsInput, { target: { value: 'revised, final' } });

        // First export attempt: both initial save and retry fail -> export must abort.
        await act(async () => {
          expect(runCommand('file.exportMarkdown', 'menu')).toBe(true);
        });
        expect(await screen.findByTestId('markdown-export-error')).toHaveTextContent(
          'Could not save pending card edits',
        );
        expect(screen.queryByTestId('markdown-export-notice')).toBeNull();
        expect(exportSpy).not.toHaveBeenCalled();
        expect(exported).toEqual([]);
        // Draft stays intact in Inspector.
        expect(titleInput).toHaveValue('Fresh Title');
        expect(notesInput).toHaveValue('Fresh **notes** body');
        expect(tagsInput).toHaveValue('revised, final');

        // Retry after save recovers -> persists draft and exports latest title, tags, and notes.
        await act(async () => {
          expect(runCommand('file.exportMarkdown', 'menu')).toBe(true);
        });
        await waitFor(() => expect(exported).toHaveLength(1));
        expect(screen.queryByTestId('markdown-export-error')).toBeNull();
        expect(await screen.findByTestId('markdown-export-notice')).toHaveTextContent(
          'Exported notebook as Markdown (1 card).',
        );
        expect(exported[0]).toContain('## Fresh Title');
        expect(exported[0]).toContain('Tags: #revised, #final');
        expect(exported[0]).toContain('Fresh **notes** body');
        expect(exported[0]).not.toContain('## Old Title');
      } finally {
        rendered.unmount();
        unbind();
      }
    });

    it('waits for an in-flight unmount save after deselecting a card before exporting (#187)', async () => {
      const exported: string[] = [];
      const backend = createMemoryBackend({
        onExportMarkdown: (markdown) => {
          exported.push(markdown);
        },
      });
      const exportSpy = vi.spyOn(backend, 'exportNotebookMarkdown');
      const realUpdateCard = backend.updateCard.bind(backend);
      let releaseSave!: () => void;
      let markSaveStarted!: () => void;
      const saveStarted = new Promise<void>((resolve) => {
        markSaveStarted = resolve;
      });
      vi.spyOn(backend, 'updateCard').mockImplementationOnce(async (cardId, patch) => {
        markSaveStarted();
        await new Promise<void>((resolve) => {
          releaseSave = resolve;
        });
        return realUpdateCard(cardId, patch);
      });

      const temp = createStudySyncStore(backend);
      useStudySyncStore.setState(temp.getState(), true);
      const unbind = temp.subscribe((next) => {
        useStudySyncStore.setState(next);
      });
      const rendered = render(<StudyWorkspace />);
      try {
        await waitFor(() => expect(temp.getState().status).toBe('ready'));
        await act(async () => {
          await temp.getState().createOwnCard({ title: 'Stale Title' });
        });
        act(() => {
          expect(runCommand('window.inspector', 'menu')).toBe(true);
        });
        const titleInput = await screen.findByLabelText('Title');
        fireEvent.change(titleInput, { target: { value: 'Updated After Deselect' } });

        // Deselect the card so CardEditor unmounts and triggers an in-flight save.
        act(() => {
          temp.getState().selectNode(null);
        });
        await saveStarted;

        // Trigger File ▸ Export Markdown while the unmount save is still in flight.
        act(() => {
          expect(runCommand('file.exportMarkdown', 'menu')).toBe(true);
        });
        // Flush must wait for the in-flight save before calling the export backend.
        await Promise.resolve();
        expect(exportSpy).not.toHaveBeenCalled();

        // Release the delayed save -> export proceeds with the updated title.
        await act(async () => {
          releaseSave();
        });
        await waitFor(() => expect(exported).toHaveLength(1));
        expect(exported[0]).toContain('## Updated After Deselect');
        expect(exported[0]).not.toContain('## Stale Title');
        expect(await screen.findByTestId('markdown-export-notice')).toHaveTextContent(
          'Exported notebook as Markdown (1 card).',
        );
      } finally {
        rendered.unmount();
        unbind();
      }
    });

    it('aborts export when an unmount save fails after switching cards, keeps the draft, and exports after recovery (#187)', async () => {
      const exported: string[] = [];
      const backend = createMemoryBackend({
        onExportMarkdown: (markdown) => {
          exported.push(markdown);
        },
      });
      const exportSpy = vi.spyOn(backend, 'exportNotebookMarkdown');
      const realUpdateCard = backend.updateCard.bind(backend);
      // Fail unmount commit + export flush initial try and retry (3 attempts); succeed on the 4th.
      let failSavesRemaining = 3;
      vi.spyOn(backend, 'updateCard').mockImplementation(async (cardId, patch) => {
        if (failSavesRemaining > 0) {
          failSavesRemaining -= 1;
          throw new Error('storage locked');
        }
        return realUpdateCard(cardId, patch);
      });

      const temp = createStudySyncStore(backend);
      useStudySyncStore.setState(temp.getState(), true);
      const unbind = temp.subscribe((next) => {
        useStudySyncStore.setState(next);
      });
      const rendered = render(<StudyWorkspace />);
      try {
        await waitFor(() => expect(temp.getState().status).toBe('ready'));
        const firstCard = (await act(async () =>
          temp.getState().createOwnCard({ title: 'First Old Title' }),
        ))!;
        const secondCard = (await act(async () =>
          temp.getState().createOwnCard({ title: 'Second Card' }),
        ))!;
        act(() => {
          temp.getState().selectNode(firstCard.node.id);
          expect(runCommand('window.inspector', 'menu')).toBe(true);
        });
        const titleInput = await screen.findByLabelText('Title');
        fireEvent.change(titleInput, { target: { value: 'First Revised Title' } });

        // Switch to the second card so the first CardEditor unmounts and its save fails.
        await act(async () => {
          temp.getState().selectNode(secondCard.node.id);
        });

        // Trigger File ▸ Export Markdown while the switched-away card's retry also fails.
        await act(async () => {
          expect(runCommand('file.exportMarkdown', 'menu')).toBe(true);
        });
        expect(await screen.findByTestId('markdown-export-error')).toHaveTextContent(
          'Could not save pending card edits',
        );
        expect(screen.queryByTestId('markdown-export-notice')).toBeNull();
        expect(exportSpy).not.toHaveBeenCalled();
        expect(exported).toEqual([]);

        // Switching back to the first card still shows its retained unsaved draft.
        act(() => {
          temp.getState().selectNode(firstCard.node.id);
        });
        expect(await screen.findByLabelText('Title')).toHaveValue('First Revised Title');

        // Retry export after persistence recovers -> exports the revised title.
        await act(async () => {
          expect(runCommand('file.exportMarkdown', 'menu')).toBe(true);
        });
        await waitFor(() => expect(exported).toHaveLength(1));
        expect(screen.queryByTestId('markdown-export-error')).toBeNull();
        expect(exported[0]).toContain('## First Revised Title');
        expect(exported[0]).not.toContain('## First Old Title');
      } finally {
        rendered.unmount();
        unbind();
      }
    });
  });

  describe('collapsed side pane inertness and focus return (#196)', () => {
    it('marks collapsed MindMap, Inspector, and their resize handles inert across toggles and focus mode', async () => {
      await renderReady();
      fireEvent.click(screen.getByRole('button', { name: 'Open' }));
      await screen.findByRole('button', { name: 'Simulate selection' });

      const mindMapPanel = document.getElementById('mindmap') as HTMLElement;
      const inspectorPanel = document.getElementById('inspector') as HTMLElement;
      const handles = [...document.querySelectorAll<HTMLElement>('[data-slot="resizable-handle"]')];
      expect(handles).toHaveLength(2);
      const [mindMapHandle, inspectorHandle] = handles as [HTMLElement, HTMLElement];

      // Fresh launch: both side panes and their separators are collapsed and inert.
      expect(mindMapPanel).toHaveAttribute('inert');
      expect(inspectorPanel).toHaveAttribute('inert');
      expect(mindMapHandle).toHaveAttribute('inert');
      expect(inspectorHandle).toHaveAttribute('inert');

      // Showing MindMap clears inert only on MindMap and its handle; Inspector stays inert.
      fireEvent.click(screen.getByRole('button', { name: 'Show MindMap' }));
      expect(mindMapPanel).not.toHaveAttribute('inert');
      expect(mindMapHandle).not.toHaveAttribute('inert');
      expect(inspectorPanel).toHaveAttribute('inert');
      expect(inspectorHandle).toHaveAttribute('inert');

      // Showing Inspector clears inert on Inspector and its handle too.
      fireEvent.click(screen.getByRole('button', { name: 'Show inspector' }));
      expect(mindMapPanel).not.toHaveAttribute('inert');
      expect(inspectorPanel).not.toHaveAttribute('inert');
      expect(mindMapHandle).not.toHaveAttribute('inert');
      expect(inspectorHandle).not.toHaveAttribute('inert');

      // Focus mode collapses both panels and makes them inert again; exiting clears inert.
      fireEvent.click(screen.getByRole('button', { name: 'Enter focus mode' }));
      expect(mindMapPanel).toHaveAttribute('inert');
      expect(inspectorPanel).toHaveAttribute('inert');
      expect(mindMapHandle).toHaveAttribute('inert');
      expect(inspectorHandle).toHaveAttribute('inert');

      fireEvent.click(screen.getByRole('button', { name: 'Exit focus mode' }));
      expect(mindMapPanel).not.toHaveAttribute('inert');
      expect(inspectorPanel).not.toHaveAttribute('inert');
      expect(mindMapHandle).not.toHaveAttribute('inert');
      expect(inspectorHandle).not.toHaveAttribute('inert');
    });

    it('moves focus to the reading page when hiding a focused side pane, without stealing focus on show', async () => {
      await renderReady();
      fireEvent.click(screen.getByRole('button', { name: 'Open' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Simulate selection' }));
      fireEvent.click(screen.getByRole('button', { name: 'Excerpt to MindMap' }));
      await waitFor(() => expect(useStudySyncStore.getState().nodes.length).toBeGreaterThan(0));

      const readerPage = screen.getByTestId('fake-reader-page');

      // Focus a control inside MindMap, hide via shortcut -> focus returns to the reader page.
      fireEvent.click(screen.getByRole('button', { name: 'Show MindMap' }));
      const mindMapControl = within(document.getElementById('mindmap') as HTMLElement).getByRole(
        'button',
        { name: 'Zoom In' },
      );
      mindMapControl.focus();
      expect(mindMapControl).toHaveFocus();

      forgetRecentCommandRuns();
      fireEvent.keyDown(window, { key: 'M', code: 'KeyM', metaKey: true, shiftKey: true });
      await waitFor(() => expect(document.getElementById('mindmap')).toHaveAttribute('inert'));
      expect(readerPage).toHaveFocus();

      // Re-showing MindMap does not steal focus from the reader page.
      forgetRecentCommandRuns();
      fireEvent.keyDown(window, { key: 'M', code: 'KeyM', metaKey: true, shiftKey: true });
      await waitFor(() => expect(document.getElementById('mindmap')).not.toHaveAttribute('inert'));
      expect(readerPage).toHaveFocus();

      // Focus an input inside Inspector, hide Inspector via menu command -> focus returns to the reader page.
      fireEvent.click(screen.getByRole('button', { name: 'Show inspector' }));
      const titleInput = within(document.getElementById('inspector') as HTMLElement).getByLabelText(
        'Title',
      );
      titleInput.focus();
      expect(titleInput).toHaveFocus();

      forgetRecentCommandRuns();
      act(() => {
        expect(runCommand('window.inspector', 'menu')).toBe(true);
      });
      await waitFor(() => expect(document.getElementById('inspector')).toHaveAttribute('inert'));
      expect(readerPage).toHaveFocus();

      // Re-showing Inspector does not steal focus from the reader page.
      forgetRecentCommandRuns();
      act(() => {
        expect(runCommand('window.inspector', 'menu')).toBe(true);
      });
      await waitFor(() =>
        expect(document.getElementById('inspector')).not.toHaveAttribute('inert'),
      );
      expect(readerPage).toHaveFocus();
    });
  });

  describe('non-blocking launch verification (#218)', () => {
    it('renders restored workspace and tabs immediately while gating content and writes until verification settles, with retry on error', async () => {
      const runCase = async (outcome: 'ok' | 'changed' | 'missing' | 'error-then-ok') => {
        const backend = createMemoryBackend({
          library: {
            '/lib/large-paper.pdf': new TextEncoder().encode('%PDF-1.4\nlarge-paper'),
          },
        });
        const restoredDoc = (await backend.pickDocument())!.document;
        await backend.saveWorkspaceSession({
          openDocumentIds: [restoredDoc.id],
          activeDocumentId: restoredDoc.id,
          immersive: false,
        });

        const cursorSpy = vi.spyOn(backend, 'updateDocumentCursor');
        const bookmarkSpy = vi.spyOn(backend, 'createBookmark');

        let resolveVerify!: (
          status: Awaited<ReturnType<StudyBackend['verifyDocumentSource']>>,
        ) => void;
        let rejectVerify!: (err: unknown) => void;
        vi.spyOn(backend, 'verifyDocumentSource').mockImplementationOnce(
          () =>
            new Promise((resolve, reject) => {
              resolveVerify = resolve;
              rejectVerify = reject;
            }),
        );

        const temp = createStudySyncStore(backend);
        useStudySyncStore.setState(temp.getState(), true);
        const unsub = temp.subscribe((next) => useStudySyncStore.setState(next, true));
        const view = render(<StudyWorkspace />);
        try {
          // Workspace and restored tab appear immediately without waiting for SHA-256 verification.
          await waitFor(() => {
            expect(document.getElementById(`reader-tab-${restoredDoc.id}`)).toBeInTheDocument();
          });
          expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
          expect(screen.getByTestId('source-verification-pending')).toBeInTheDocument();
          expect(screen.queryByTestId('fake-reader-page')).not.toBeInTheDocument();
          expect(resolveVerify).toBeTypeOf('function');

          // Document writes stay blocked until verification succeeds.
          temp.getState().reportCursor(restoredDoc.id, SAMPLE_ANCHOR.pdf, 0.5);
          const blockedBookmark = await temp
            .getState()
            .addBookmark(restoredDoc.id, SAMPLE_ANCHOR.pdf, 'Blocked');
          expect(blockedBookmark).toBeNull();
          expect(cursorSpy).not.toHaveBeenCalled();
          expect(bookmarkSpy).not.toHaveBeenCalled();

          if (outcome === 'changed') {
            act(() => {
              resolveVerify({
                documentId: restoredDoc.id,
                state: 'changed',
                currentFileHash: 'modified-hash',
                fileSizeBytes: 1234,
              });
            });
            await waitFor(() => {
              expect(screen.getByTestId('source-recovery-dialog')).toBeInTheDocument();
            });
            expect(screen.queryByTestId('fake-reader-page')).not.toBeInTheDocument();
          } else if (outcome === 'missing') {
            act(() => {
              resolveVerify({
                documentId: restoredDoc.id,
                state: 'missing',
                currentFileHash: null,
                fileSizeBytes: null,
              });
            });
            await waitFor(() => {
              expect(screen.getByTestId('source-recovery-dialog')).toBeInTheDocument();
            });
            expect(screen.queryByTestId('fake-reader-page')).not.toBeInTheDocument();
          } else if (outcome === 'ok') {
            act(() => {
              resolveVerify({
                documentId: restoredDoc.id,
                state: 'ok',
                currentFileHash: restoredDoc.fileHash,
                fileSizeBytes: 20,
              });
            });
            await waitFor(() => {
              expect(screen.getByTestId('fake-reader-page')).toBeInTheDocument();
            });
            const allowedBookmark = await temp
              .getState()
              .addBookmark(restoredDoc.id, SAMPLE_ANCHOR.pdf, 'Allowed');
            expect(allowedBookmark).not.toBeNull();
            expect(bookmarkSpy).toHaveBeenCalledTimes(1);
          } else {
            act(() => {
              rejectVerify(new Error('permission denied'));
            });
            await waitFor(() => {
              expect(screen.getByTestId('source-verification-error')).toBeInTheDocument();
            });
            expect(screen.queryByTestId('fake-reader-page')).not.toBeInTheDocument();

            // Clicking Retry re-runs verification and opens the viewer on success.
            fireEvent.click(
              within(screen.getByTestId('source-verification-error')).getByRole('button', {
                name: 'Retry',
              }),
            );
            await waitFor(() => {
              expect(screen.getByTestId('fake-reader-page')).toBeInTheDocument();
            });
          }
        } finally {
          view.unmount();
          unsub();
        }
      };

      await runCase('ok');
      await runCase('changed');
      await runCase('missing');
      await runCase('error-then-ok');
    });
  });
});
