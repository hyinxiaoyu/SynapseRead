import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { PanOnScrollMode } from '@xyflow/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { commandDefinition, formatShortcut } from '@/features/commands/commands';
import { ESCAPE_LAYER, registerEscapeLayer } from '@/features/commands/escape';
import {
  commandState,
  dispatchCommandKeydown,
  forgetRecentCommandRuns,
  onCommandRun,
  registerCommands,
  runCommand,
} from '@/features/commands/registry';
import { flushBeforeClose } from '@/lib/flushBeforeClose';
import { type DeletedEdgeSnapshot, useStudySyncStore } from '@/stores/useStudySyncStore';
import type {
  Annotation,
  MindMapEdge,
  MindMapNode,
  NoteCard,
  StudyDocument,
  StudyNotebook,
} from '@/types/domain';

import {
  KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS,
  MINDMAP_VIEWPORT_PROPS,
  MindMapPane,
} from './MindMapPane';

const initialState = useStudySyncStore.getState();
const PANE = { width: 800, height: 600 };

const notebook: StudyNotebook = {
  id: 'notebook',
  title: 'Notebook',
  viewport: { x: 0, y: 0, zoom: 1 },
  createdAt: '2026-01-01T00:00:00Z',
};

const card = (id: string): NoteCard => ({
  id: `card-${id}`,
  notebookId: notebook.id,
  title: `Card ${id}`,
  markdownNotes: '',
  tags: [],
  annotationIds: [],
  origin: 'excerpt',
  createdAt: '2026-01-01T00:00:00Z',
});

const node = (id: string, posX: number, posY: number): MindMapNode => ({
  id,
  notebookId: notebook.id,
  cardId: `card-${id}`,
  parentNodeId: null,
  posX,
  posY,
  isCollapsed: false,
  style: null,
});

/** The viewport transform React Flow applies to its content. */
const viewportTransform = () =>
  (document.querySelector('.react-flow__viewport') as HTMLElement).style.transform;
const panned = (x: number, y: number) => `translate(${x}px,${y}px) scale(1)`;
const UNMOVED = panned(0, 0);
/** A 240 x 96 card at (2000, 1500), centered in the 800 x 600 pane at zoom 1. */
const CENTERED_FAR = panned(400 - (2000 + 120), 300 - (1500 + 48));

const cardElement = (id: string) =>
  document.querySelector(`.react-flow__node[data-id="${id}"]`) as HTMLElement;

function seed(nodes: MindMapNode[], extra: Partial<ReturnType<typeof useStudySyncStore.getState>>) {
  useStudySyncStore.setState({
    notebook,
    nodes,
    cards: nodes.map((candidate) => card(candidate.id)),
    edges: [],
    ...extra,
  });
}

function mockMediaQueries({
  reduceMotion = false,
  dark = false,
}: {
  reduceMotion?: boolean;
  dark?: boolean;
}) {
  const listeners = new Map<string, Set<() => void>>();
  let currentDark = dark;
  let currentReduce = reduceMotion;
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      get matches() {
        if (query.includes('prefers-color-scheme: dark')) return currentDark;
        if (query.includes('reduce')) return currentReduce;
        return false;
      },
      media: query,
      addEventListener: (_event: string, listener: () => void) => {
        const set = listeners.get(query) ?? new Set();
        set.add(listener);
        listeners.set(query, set);
      },
      removeEventListener: (_event: string, listener: () => void) => {
        listeners.get(query)?.delete(listener);
      },
    })),
  );
  return {
    setDark(next: boolean) {
      currentDark = next;
      for (const [query, set] of listeners) {
        if (query.includes('prefers-color-scheme: dark')) {
          for (const listener of set) listener();
        }
      }
    },
    setReduceMotion(next: boolean) {
      currentReduce = next;
    },
  };
}

function mockReducedMotion(reduce: boolean) {
  mockMediaQueries({ reduceMotion: reduce });
}

describe('MindMapPane', () => {
  beforeEach(() => {
    useStudySyncStore.setState(initialState, true);
    useStudySyncStore.setState({ saveViewport: vi.fn(async () => {}) });
    forgetRecentCommandRuns();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      const size = this.classList.contains('react-flow') ? PANE : { width: 0, height: 0 };
      return DOMRect.fromRect({ x: 0, y: 0, ...size });
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  describe('nesting target (#96)', () => {
    it('clears the nesting target on a click on empty canvas', () => {
      seed([node('a', 40, 40)], { selectedNodeId: 'a', nestingTargetNodeId: 'a' });
      render(<MindMapPane open />);

      fireEvent.click(document.querySelector('.react-flow__pane') as HTMLElement);

      expect(useStudySyncStore.getState().nestingTargetNodeId).toBeNull();
      expect(useStudySyncStore.getState().selectedNodeId).toBeNull();
    });

    it('clears the nesting target on Esc on the canvas, but not on Esc elsewhere', () => {
      // An excerpt selected `b`; the reader chose `a` earlier.
      seed([node('a', 40, 40), node('b', 400, 40)], {
        selectedNodeId: 'b',
        nestingTargetNodeId: 'a',
      });
      render(
        <>
          <MindMapPane open />
          <button type="button">Elsewhere</button>
        </>,
      );

      fireEvent.keyDown(screen.getByRole('button', { name: 'Elsewhere' }), { key: 'Escape' });
      expect(useStudySyncStore.getState().nestingTargetNodeId).toBe('a');

      fireEvent.keyDown(document.querySelector('.react-flow__pane') as HTMLElement, {
        key: 'Escape',
      });
      expect(useStudySyncStore.getState().nestingTargetNodeId).toBeNull();
      expect(useStudySyncStore.getState().selectedNodeId).toBeNull();
    });

    it('clears the nesting target on Esc on a card React Flow would select instead', () => {
      seed([node('a', 40, 40), node('b', 400, 40)], {
        selectedNodeId: 'b',
        nestingTargetNodeId: 'b',
      });
      render(<MindMapPane open />);

      // React Flow's own Esc selects a focused card that is not selected.
      fireEvent.keyDown(cardElement('a'), { key: 'Escape' });

      expect(useStudySyncStore.getState().nestingTargetNodeId).toBeNull();
      expect(useStudySyncStore.getState().selectedNodeId).toBeNull();
    });

    it('makes a click on the card an excerpt selected the nesting target', () => {
      seed([node('a', 40, 40)], { selectedNodeId: 'a', nestingTargetNodeId: null });
      render(<MindMapPane open />);

      fireEvent.click(cardElement('a'));

      expect(useStudySyncStore.getState().nestingTargetNodeId).toBe('a');
      expect(useStudySyncStore.getState().selectedNodeId).toBe('a');
    });

    it('does not consume Esc while the pane is collapsed', () => {
      seed([node('a', 40, 40)], { selectedNodeId: 'a', nestingTargetNodeId: 'a' });
      const below = vi.fn(() => true);
      const stop = registerEscapeLayer(ESCAPE_LAYER.focusMode, () => below);
      try {
        render(<MindMapPane open={false} />);

        fireEvent.keyDown(document.querySelector('.react-flow__pane') as HTMLElement, {
          key: 'Escape',
        });

        expect(useStudySyncStore.getState().nestingTargetNodeId).toBe('a');
        expect(useStudySyncStore.getState().selectedNodeId).toBe('a');
        expect(below).toHaveBeenCalledTimes(1);
      } finally {
        stop();
      }
    });

    it('does not set the nesting target on Jump to source link, right-click menu, or double-click (#127)', () => {
      const linkedCard: NoteCard = {
        ...card('a'),
        annotationIds: ['ann-a'],
      };
      const jumpToNode = vi.fn();
      const inspectNode = vi.fn();
      useStudySyncStore.setState({
        notebook,
        nodes: [node('a', 40, 40), node('b', 400, 40)],
        cards: [linkedCard, card('b')],
        edges: [],
        selectedNodeId: 'a',
        nestingTargetNodeId: null,
        jumpToNode,
        inspectNode,
      });
      render(<MindMapPane open />);

      // 1. Clicking the Jump to source link on the card jumps without setting nestingTargetNodeId.
      // React Flow hides unmeasured nodes with `visibility: hidden` in jsdom, so query by aria-label.
      const jumpButton = document.querySelector(
        'button[aria-label="Jump to source of Card a"]',
      ) as HTMLButtonElement;
      expect(jumpButton).not.toBeNull();
      fireEvent.mouseDown(jumpButton);
      fireEvent.click(jumpButton);
      expect(jumpToNode).toHaveBeenCalledWith('a');
      expect(useStudySyncStore.getState().nestingTargetNodeId).toBeNull();

      // 2. Right-clicking opens the context menu and Jump to Source does not set nestingTargetNodeId.
      fireEvent.contextMenu(cardElement('a'));
      const menu = screen.getByRole('menu', { name: 'Card actions' });
      expect(useStudySyncStore.getState().nestingTargetNodeId).toBeNull();
      fireEvent.click(within(menu).getByRole('menuitem', { name: /Jump to Source/i }));
      expect(jumpToNode).toHaveBeenCalledTimes(2);
      expect(useStudySyncStore.getState().nestingTargetNodeId).toBeNull();

      // 3. Double-clicking (including the browser's preceding click sequence) opens Inspector
      // without leaving the card as the nesting target.
      fireEvent.click(cardElement('b'), { detail: 1 });
      fireEvent.click(cardElement('b'), { detail: 2 });
      fireEvent.doubleClick(cardElement('b'));
      expect(inspectNode).toHaveBeenCalledWith('b');
      expect(useStudySyncStore.getState().nestingTargetNodeId).toBeNull();

      // 4. Right-clicking another card preserves an existing deliberately chosen target.
      fireEvent.click(cardElement('a'), { detail: 1 });
      expect(useStudySyncStore.getState().nestingTargetNodeId).toBe('a');
      fireEvent.contextMenu(cardElement('b'));
      expect(useStudySyncStore.getState().nestingTargetNodeId).toBe('a');
      expect(useStudySyncStore.getState().selectedNodeId).toBe('b');
    });

    it('lets Space select a focused card as nesting target while Enter edits without nesting (#127)', () => {
      seed([node('a', 40, 40), node('b', 400, 40)], {
        selectedNodeId: 'a',
        nestingTargetNodeId: null,
      });
      const inspectNode = vi.fn();
      useStudySyncStore.setState({ inspectNode });
      render(<MindMapPane open />);

      const cardB = cardElement('b');
      cardB.focus();
      fireEvent.keyDown(cardB, { key: 'Enter', code: 'Enter' });
      expect(inspectNode).toHaveBeenCalledWith('b');
      expect(useStudySyncStore.getState().nestingTargetNodeId).toBeNull();

      fireEvent.keyDown(cardB, { key: ' ', code: 'Space' });
      expect(useStudySyncStore.getState().nestingTargetNodeId).toBe('b');
    });

    it('keeps independent and slow double-clicks from undoing valid targets, and respects intervening explicit changes (#127)', () => {
      seed([node('a', 40, 40), node('b', 400, 40)], {
        selectedNodeId: null,
        nestingTargetNodeId: null,
      });
      const inspectNode = vi.fn();
      useStudySyncStore.setState({ inspectNode });
      render(<MindMapPane open />);

      // 1. Click A once -> A becomes target. Then immediately perform a separate double-click
      // on A (starts a new `detail: 1` click sequence): Inspector opens for A and A stays target.
      fireEvent.click(cardElement('a'), { detail: 1 });
      expect(useStudySyncStore.getState().nestingTargetNodeId).toBe('a');

      fireEvent.click(cardElement('a'), { detail: 1 });
      fireEvent.click(cardElement('a'), { detail: 2 });
      fireEvent.doubleClick(cardElement('a'));
      expect(inspectNode).toHaveBeenLastCalledWith('a');
      expect(useStudySyncStore.getState().nestingTargetNodeId).toBe('a');

      // 2. With A as target, a slow double-click on B (> 760 ms between clicks) edits B and
      // still restores A as the nesting target without relying on a wall-clock timeout.
      vi.useFakeTimers();
      try {
        fireEvent.click(cardElement('b'), { detail: 1 });
        vi.advanceTimersByTime(760);
        fireEvent.click(cardElement('b'), { detail: 2 });
        fireEvent.doubleClick(cardElement('b'));
        expect(inspectNode).toHaveBeenLastCalledWith('b');
        expect(useStudySyncStore.getState().nestingTargetNodeId).toBe('a');
      } finally {
        vi.useRealTimers();
      }

      // 3. With no target, double-clicking B edits B and keeps target null.
      act(() => useStudySyncStore.getState().setNestingTarget(null));
      fireEvent.click(cardElement('b'), { detail: 1 });
      fireEvent.click(cardElement('b'), { detail: 2 });
      fireEvent.doubleClick(cardElement('b'));
      expect(inspectNode).toHaveBeenLastCalledWith('b');
      expect(useStudySyncStore.getState().nestingTargetNodeId).toBeNull();

      // 4. An explicit change (e.g. reader clear or Space) between click 1 and dblclick
      // invalidates the pending click sequence so dblclick does not overwrite newer intent.
      act(() => useStudySyncStore.getState().selectNode('a'));
      fireEvent.click(cardElement('b'), { detail: 1 });
      expect(useStudySyncStore.getState().nestingTargetNodeId).toBe('b');
      act(() => useStudySyncStore.getState().setNestingTarget(null));
      fireEvent.click(cardElement('b'), { detail: 2 });
      fireEvent.doubleClick(cardElement('b'));
      expect(useStudySyncStore.getState().nestingTargetNodeId).toBeNull();

      // Same when Space picks A between click 1 on B and dblclick on B.
      fireEvent.click(cardElement('b'), { detail: 1 });
      cardElement('a').focus();
      fireEvent.keyDown(cardElement('a'), { key: ' ', code: 'Space' });
      expect(useStudySyncStore.getState().nestingTargetNodeId).toBe('a');
      fireEvent.click(cardElement('b'), { detail: 2 });
      fireEvent.doubleClick(cardElement('b'));
      expect(useStudySyncStore.getState().nestingTargetNodeId).toBe('a');
    });
  });

  describe('revealing a new card (#98)', () => {
    it('brings an off-screen card into view, at once under reduced motion', () => {
      mockReducedMotion(true);
      seed([node('far', 2000, 1500)], {
        selectedNodeId: 'far',
        revealRequest: { nonce: 1, nodeId: 'far' },
      });
      render(<MindMapPane open />);

      expect(viewportTransform()).toBe(CENTERED_FAR);
      expect(useStudySyncStore.getState().revealRequest).toBeNull();
    });

    it('animates the pan when motion is allowed', async () => {
      mockReducedMotion(false);
      seed([node('far', 2000, 1500)], { revealRequest: { nonce: 1, nodeId: 'far' } });
      render(<MindMapPane open />);

      expect(viewportTransform()).toBe(UNMOVED);
      await vi.waitFor(() => expect(viewportTransform()).toBe(CENTERED_FAR));
    });

    it('leaves the canvas alone when the new card is already in view', () => {
      mockReducedMotion(true);
      seed([node('near', 100, 100)], { revealRequest: { nonce: 1, nodeId: 'near' } });
      render(<MindMapPane open />);

      expect(viewportTransform()).toBe(UNMOVED);
      expect(useStudySyncStore.getState().revealRequest).toBeNull();
    });

    it('waits while the pane is collapsed, and reveals once it opens', () => {
      mockReducedMotion(true);
      seed([node('far', 2000, 1500)], { revealRequest: { nonce: 1, nodeId: 'far' } });
      const { rerender } = render(<MindMapPane open={false} />);

      expect(viewportTransform()).toBe(UNMOVED);
      expect(useStudySyncStore.getState().revealRequest).not.toBeNull();

      act(() => rerender(<MindMapPane open />));
      expect(viewportTransform()).toBe(CENTERED_FAR);
      expect(useStudySyncStore.getState().revealRequest).toBeNull();
    });
  });

  describe('empty canvas onboarding hint (#120)', () => {
    it('shows the non-interactive hint with registry shortcut and hides MiniMap while empty, then hides hint once a card exists', () => {
      seed([], {});
      const { rerender } = render(<MindMapPane open />);

      const hint = screen.getByTestId('mindmap-empty-hint');
      const excerpt = commandDefinition('edit.excerpt');
      const shortcut = excerpt.shortcut ? formatShortcut(excerpt.shortcut) : '';
      expect(hint).toHaveTextContent(excerpt.title);
      if (shortcut) expect(hint).toHaveTextContent(shortcut);
      expect(hint.className).toContain('pointer-events-none');
      expect(document.querySelector('.react-flow__minimap')).toBeNull();

      act(() => seed([node('a', 40, 40)], {}));
      rerender(<MindMapPane open />);
      expect(screen.queryByTestId('mindmap-empty-hint')).toBeNull();
      expect(document.querySelector('.react-flow__minimap')).not.toBeNull();
    });
  });

  describe('editing and deleting cards (#116, #119)', () => {
    it('opens Inspector on double-click and on Enter (`edit.editCard`)', () => {
      seed([node('a', 40, 40)], { selectedNodeId: 'a' });
      const inspectNode = vi.fn();
      useStudySyncStore.setState({ inspectNode });
      render(<MindMapPane open />);

      fireEvent.doubleClick(cardElement('a'));
      expect(inspectNode).toHaveBeenCalledWith('a');

      const ran = vi.fn();
      const stop = onCommandRun(ran);
      try {
        fireEvent.keyDown(cardElement('a'), { key: 'Enter', code: 'Enter' });
        expect(inspectNode).toHaveBeenCalledTimes(2);
        expect(ran).toHaveBeenCalledWith('edit.editCard', 'keyboard');
      } finally {
        stop();
      }
    });

    it('deletes a selected card via Backspace, Delete, and right-click context menu, and undoes via Cmd+Z', () => {
      seed([node('a', 40, 40), node('b', 400, 40)], { selectedNodeId: 'a' });
      const removeCard = vi.fn(async (cardId: string) => {
        useStudySyncStore.setState((state) => ({
          cards: state.cards.filter((c) => c.id !== cardId),
          nodes: state.nodes.filter((n) => n.cardId !== cardId),
          selectedNodeId: null,
          deletedCardHistory: [
            ...state.deletedCardHistory,
            {
              card: state.cards.find((c) => c.id === cardId) as NoteCard,
              nodes: state.nodes.filter((n) => n.cardId === cardId),
              edges: [],
              childParentLinks: [],
            },
          ],
          deletionOrder: [...state.deletionOrder, 'card'],
        }));
      });
      const undoRemoveCard = vi.fn(async () => null);
      useStudySyncStore.setState({ removeCard, undoRemoveCard });
      render(<MindMapPane open />);

      // Backspace routes through `edit.deleteCard` and deletes the "Source removed" card.
      const ran = vi.fn();
      const stop = onCommandRun(ran);
      try {
        fireEvent.keyDown(cardElement('a'), { key: 'Backspace', code: 'Backspace' });
        expect(removeCard).toHaveBeenCalledWith('card-a');
        expect(ran).toHaveBeenCalledWith('edit.deleteCard', 'keyboard');

        // Cmd+Z triggers `edit.undoDelete` for the deleted card.
        fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', metaKey: true });
        expect(undoRemoveCard).toHaveBeenCalledTimes(1);

        // Right-click opens context menu (`role="menu"`) and Delete Card routes through the command registry.
        fireEvent.contextMenu(cardElement('b'));
        const menu = screen.getByRole('menu', { name: 'Card actions' });
        fireEvent.click(within(menu).getByRole('menuitem', { name: /Delete Card/i }));
        expect(removeCard).toHaveBeenCalledWith('card-b');
        expect(ran).toHaveBeenCalledWith('edit.deleteCard', 'toolbar');
        expect(screen.queryByRole('menu', { name: 'Card actions' })).toBeNull();
      } finally {
        stop();
      }
    });

    it('deletes and edits the keyboard-focused card rather than a stale selected card (#116)', () => {
      seed([node('a', 40, 40), node('b', 400, 40)], { selectedNodeId: 'a' });
      const removeCard = vi.fn(async () => {});
      const inspectNode = vi.fn();
      useStudySyncStore.setState({ removeCard, inspectNode });
      render(
        <>
          <MindMapPane open inspectorOpen />
          <button type="button">Outside canvas</button>
        </>,
      );

      // Select A, then move keyboard focus to B without selecting B.
      const cardB = cardElement('b');
      cardB.focus();
      expect(document.activeElement).toBe(cardB);
      expect(useStudySyncStore.getState().selectedNodeId).toBe('a');

      // Pressing Enter targets focused card B, not selected card A.
      fireEvent.keyDown(cardB, { key: 'Enter', code: 'Enter' });
      expect(inspectNode).toHaveBeenCalledWith('b');

      // Pressing Backspace deletes focused card B, leaving A untouched.
      fireEvent.keyDown(cardB, { key: 'Backspace', code: 'Backspace' });
      expect(removeCard).toHaveBeenCalledWith('card-b');
      expect(removeCard).not.toHaveBeenCalledWith('card-a');

      // Once focus leaves the canvas (e.g., clicking Inspector Delete Card), explicit
      // actions still target the selected card A.
      const outside = screen.getByRole('button', { name: 'Outside canvas' });
      outside.focus();
      fireEvent.contextMenu(cardElement('a'));
      const menu = screen.getByRole('menu', { name: 'Card actions' });
      fireEvent.click(within(menu).getByRole('menuitem', { name: /Delete Card/i }));
      expect(removeCard).toHaveBeenLastCalledWith('card-a');
    });
  });
  describe('card keys outside the canvas (#123)', () => {
    const CARD_KEYS = [
      { key: 'Backspace', code: 'Backspace' },
      { key: 'Delete', code: 'Delete' },
      { key: 'Enter', code: 'Enter' },
    ];

    /** Stand-ins for the reading surfaces and chrome around the canvas. */
    function ReadingSurfaces() {
      return (
        <>
          <div role="document" tabIndex={0} data-testid="txt-page">
            The quick brown fox
          </div>
          <div tabIndex={0} data-testid="pdf-scroller">
            <div data-testid="pdf-text-layer">jumps over</div>
          </div>
          <div role="dialog" aria-label="Highlight" data-testid="highlight-popover">
            <span>green highlight</span>
          </div>
          <aside data-testid="reader-sidebar">
            <button type="button">Contents entry</button>
          </aside>
          <div role="toolbar" aria-label="Reader toolbar">
            <button type="button">Show MindMap</button>
          </div>
          <iframe title="EPUB chapter" data-testid="epub-frame" />
        </>
      );
    }

    function renderBeside(pane: { open: boolean; inspectorOpen?: boolean }) {
      seed([node('a', 40, 40)], { selectedNodeId: 'a' });
      const removeCard = vi.fn(async () => {});
      const inspectNode = vi.fn();
      useStudySyncStore.setState({ removeCard, inspectNode });
      render(
        <>
          <MindMapPane open={pane.open} inspectorOpen={pane.inspectorOpen ?? false} />
          <ReadingSurfaces />
        </>,
      );
      return { removeCard, inspectNode };
    }

    function readerTargets(): HTMLElement[] {
      const frameDocument = (screen.getByTestId('epub-frame') as HTMLIFrameElement)
        .contentDocument as Document;
      const chapterParagraph = frameDocument.createElement('p');
      frameDocument.body.append(chapterParagraph);
      return [
        screen.getByTestId('txt-page'),
        screen.getByTestId('pdf-text-layer'),
        screen.getByText('green highlight'),
        screen.getByRole('button', { name: 'Contents entry' }),
        screen.getByRole('button', { name: 'Show MindMap' }),
        document.body,
        chapterParagraph,
      ];
    }

    function pressEverywhere(targets: HTMLElement[]) {
      for (const target of targets) {
        for (const init of CARD_KEYS) {
          const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
          if (target.ownerDocument === document) {
            target.focus();
            target.dispatchEvent(event);
          } else {
            // An EPUB chapter forwards its keydowns to the registry.
            target.dispatchEvent(event);
            dispatchCommandKeydown(event);
          }
        }
      }
    }

    it('leaves the selected card alone for Backspace, Delete, and Return pressed while reading', () => {
      const { removeCard, inspectNode } = renderBeside({ open: true, inspectorOpen: true });
      pressEverywhere(readerTargets());
      expect(removeCard).not.toHaveBeenCalled();
      expect(inspectNode).not.toHaveBeenCalled();
      expect(useStudySyncStore.getState().selectedNodeId).toBe('a');
    });

    it('leaves the selected card alone when only the Inspector shows it', () => {
      const { removeCard, inspectNode } = renderBeside({ open: false, inspectorOpen: true });
      pressEverywhere(readerTargets());
      expect(removeCard).not.toHaveBeenCalled();
      expect(inspectNode).not.toHaveBeenCalled();
    });

    it('still deletes and edits from the canvas pane, the Edit menu, and the context menu', () => {
      const { removeCard, inspectNode } = renderBeside({ open: true, inspectorOpen: true });

      const canvasPane = document.querySelector('.react-flow__pane') as HTMLElement;
      fireEvent.keyDown(canvasPane, { key: 'Enter', code: 'Enter' });
      expect(inspectNode).toHaveBeenCalledWith('a');
      fireEvent.keyDown(canvasPane, { key: 'Delete', code: 'Delete' });
      expect(removeCard).toHaveBeenCalledWith('card-a');

      forgetRecentCommandRuns();
      screen.getByTestId('txt-page').focus();
      expect(runCommand('edit.deleteCard', 'menu')).toBe(true);
      expect(runCommand('edit.editCard', 'menu')).toBe(true);
      expect(removeCard).toHaveBeenCalledTimes(2);
      expect(inspectNode).toHaveBeenCalledTimes(2);

      fireEvent.contextMenu(cardElement('a'));
      const menu = screen.getByRole('menu', { name: 'Card actions' });
      fireEvent.click(within(menu).getByRole('menuitem', { name: /Delete Card/i }));
      expect(removeCard).toHaveBeenCalledTimes(3);
    });

    it('keeps the Inspector Delete Card route when the map is hidden', () => {
      const { removeCard } = renderBeside({ open: false, inspectorOpen: true });
      expect(runCommand('edit.deleteCard', 'toolbar')).toBe(true);
      expect(removeCard).toHaveBeenCalledWith('card-a');
    });
  });

  describe('system Dark Mode (#184)', () => {
    it('follows prefers-color-scheme and reacts live when system appearance changes', () => {
      const media = mockMediaQueries({ dark: true });
      seed([node('a', 40, 40)], {});
      render(<MindMapPane open />);

      const flow = document.querySelector('.react-flow') as HTMLElement;
      expect(flow.classList.contains('dark')).toBe(true);
      expect(flow.classList.contains('light')).toBe(false);

      act(() => media.setDark(false));
      expect(flow.classList.contains('light')).toBe(true);
      expect(flow.classList.contains('dark')).toBe(false);

      act(() => media.setDark(true));
      expect(flow.classList.contains('dark')).toBe(true);
    });
  });

  describe('keyboard arrow movement persistence (#182)', () => {
    it('coalesces a burst of arrow-key and Shift+arrow-key moves into one updateNodeLayout write', async () => {
      vi.useFakeTimers();
      try {
        // Exercise the real store -> memoryBackend.updateNodeLayout path.
        await useStudySyncStore.getState().initialize();
        await useStudySyncStore.getState().openDocument();
        const activeDoc = useStudySyncStore.getState().documents[0];
        expect(activeDoc).toBeDefined();
        useStudySyncStore.getState().setSelection({
          documentId: activeDoc!.id,
          anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 15, lineIndex: 0 },
          text: 'The quick brown',
          imagePng: null,
          locationLabel: 'Line 1',
        });
        await useStudySyncStore.getState().excerptSelection();
        const createdNode = useStudySyncStore.getState().nodes[0];
        expect(createdNode).toBeDefined();
        const startX = createdNode!.posX;
        const startY = createdNode!.posY;
        const writesBefore = window.__synapsePreview?.getNodeLayoutWrites().length ?? 0;

        render(<MindMapPane open />);

        const cardEl = cardElement(createdNode!.id);
        cardEl.focus();

        // Three regular presses (+15y) and one Shift press (+20x) within the debounce window.
        fireEvent.keyDown(cardEl, { key: 'ArrowDown' });
        fireEvent.keyDown(cardEl, { key: 'ArrowDown' });
        fireEvent.keyDown(cardEl, { key: 'ArrowDown' });
        fireEvent.keyDown(cardEl, { key: 'ArrowRight', shiftKey: true });

        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({
          posX: startX + 20,
          posY: startY + 15,
        });
        expect((window.__synapsePreview?.getNodeLayoutWrites().length ?? 0) - writesBefore).toBe(0);

        await act(async () => {
          vi.advanceTimersByTime(KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS);
        });

        const writes = (window.__synapsePreview?.getNodeLayoutWrites() ?? []).slice(writesBefore);
        expect(writes).toEqual([
          {
            nodeId: createdNode!.id,
            posX: startX + 20,
            posY: startY + 15,
            isCollapsed: false,
          },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('flushes a pending keyboard move immediately via flushBeforeClose before quitting', async () => {
      vi.useFakeTimers();
      try {
        const commits: Array<{ id: string; posX: number; posY: number }> = [];
        const commitNodeLayout = vi.fn(async (nodeId: string) => {
          const target = useStudySyncStore.getState().nodes.find((n) => n.id === nodeId);
          if (target) commits.push({ id: nodeId, posX: target.posX, posY: target.posY });
        });
        seed([node('a', 40, 40)], { selectedNodeId: 'a', commitNodeLayout });
        render(<MindMapPane open />);

        const cardA = cardElement('a');
        cardA.focus();
        fireEvent.keyDown(cardA, { key: 'ArrowDown' });
        expect(commitNodeLayout).not.toHaveBeenCalled();

        await act(async () => {
          await flushBeforeClose();
        });

        expect(commits).toEqual([{ id: 'a', posX: 40, posY: 45 }]);

        // Advancing past the original debounce must not write a second time.
        await act(async () => {
          vi.advanceTimersByTime(KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS * 2);
        });
        expect(commitNodeLayout).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('flushes pending keyboard moves on pagehide, visibilitychange: hidden, and unmount', async () => {
      vi.useFakeTimers();
      try {
        const commits: Array<{ id: string; posX: number; posY: number }> = [];
        const commitNodeLayout = vi.fn(async (nodeId: string) => {
          const target = useStudySyncStore.getState().nodes.find((n) => n.id === nodeId);
          if (target) commits.push({ id: nodeId, posX: target.posX, posY: target.posY });
        });
        seed([node('a', 40, 40)], { selectedNodeId: 'a', commitNodeLayout });
        const { unmount } = render(<MindMapPane open />);

        const cardA = cardElement('a');
        cardA.focus();

        // 1. Flush via pagehide.
        fireEvent.keyDown(cardA, { key: 'ArrowRight' });
        await act(async () => {
          window.dispatchEvent(new Event('pagehide'));
        });
        expect(commits).toEqual([{ id: 'a', posX: 45, posY: 40 }]);

        // 2. Flush via visibilitychange -> hidden.
        fireEvent.keyDown(cardA, { key: 'ArrowDown' });
        const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          value: 'hidden',
        });
        try {
          await act(async () => {
            document.dispatchEvent(new Event('visibilitychange'));
          });
        } finally {
          if (originalVisibility) {
            Object.defineProperty(document, 'visibilityState', originalVisibility);
          } else {
            delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState;
          }
        }
        expect(commits).toEqual([
          { id: 'a', posX: 45, posY: 40 },
          { id: 'a', posX: 45, posY: 45 },
        ]);

        // 3. Flush via unmount.
        fireEvent.keyDown(cardA, { key: 'ArrowUp', shiftKey: true });
        await act(async () => {
          unmount();
        });
        expect(commits).toEqual([
          { id: 'a', posX: 45, posY: 40 },
          { id: 'a', posX: 45, posY: 45 },
          { id: 'a', posX: 45, posY: 25 },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('skips flushing a deleted node and never throws', async () => {
      vi.useFakeTimers();
      try {
        const commitNodeLayout = vi.fn(async () => {});
        seed([node('a', 40, 40)], { selectedNodeId: 'a', commitNodeLayout });
        render(<MindMapPane open />);

        const cardA = cardElement('a');
        cardA.focus();
        fireEvent.keyDown(cardA, { key: 'ArrowDown' });

        // Remove the node from state before the debounce timer fires.
        act(() => {
          useStudySyncStore.setState({ nodes: [], cards: [], selectedNodeId: null });
        });

        await act(async () => {
          vi.advanceTimersByTime(KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS);
        });
        expect(commitNodeLayout).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('preserves an unsaved keyboard move if close fires mid-drag, and writes final position once on normal release (#182)', async () => {
      vi.useFakeTimers();
      try {
        const commits: Array<{ id: string; posX: number; posY: number }> = [];
        const commitNodeLayout = vi.fn(
          async (nodeId: string, position?: { posX: number; posY: number }) => {
            const target = useStudySyncStore.getState().nodes.find((n) => n.id === nodeId);
            const posX = position?.posX ?? target?.posX ?? 0;
            const posY = position?.posY ?? target?.posY ?? 0;
            commits.push({ id: nodeId, posX, posY });
          },
        );
        seed([node('a', 40, 40)], { selectedNodeId: 'a', commitNodeLayout });
        render(<MindMapPane open />);

        const cardA = cardElement('a');
        const dispatchMouse = (
          target: EventTarget,
          type: 'mousedown' | 'mousemove' | 'mouseup',
          init: MouseEventInit,
        ) => {
          const event = new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            button: 0,
            ...init,
          });
          Object.defineProperty(event, 'view', { value: window });
          act(() => {
            target.dispatchEvent(event);
          });
        };
        cardA.focus();

        // 1. Keyboard move (40, 40) -> (45, 40), then start mouse drag to (69, 52) without releasing.
        fireEvent.keyDown(cardA, { key: 'ArrowRight' });
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 45, posY: 40 });
        dispatchMouse(cardA, 'mousedown', { clientX: 50, clientY: 50 });
        // First move crosses React Flow's default `nodeDragThreshold` (1 px) to start dragging.
        dispatchMouse(window, 'mousemove', { buttons: 1, clientX: 52, clientY: 50 });
        dispatchMouse(window, 'mousemove', { buttons: 1, clientX: 76, clientY: 62 });
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 69, posY: 52 });
        expect(commits).toEqual([]);

        // Close fires before mouseUp: must flush the last completed keyboard move (45, 40), not (69, 52).
        await act(async () => {
          await flushBeforeClose();
        });
        expect(commits).toEqual([{ id: 'a', posX: 45, posY: 40 }]);

        // Finish the drag cleanly.
        dispatchMouse(window, 'mouseup', { clientX: 76, clientY: 62 });
        await act(async () => {
          await Promise.resolve();
        });
        expect(commits).toEqual([
          { id: 'a', posX: 45, posY: 40 },
          { id: 'a', posX: 69, posY: 52 },
        ]);

        // 2. Keyboard move (69, 52) -> (74, 52), then drag and release at (94, 62): writes ONCE with (94, 62).
        commits.length = 0;
        cardA.focus();
        fireEvent.keyDown(cardA, { key: 'ArrowRight' });
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 74, posY: 52 });
        dispatchMouse(cardA, 'mousedown', { clientX: 80, clientY: 60 });
        dispatchMouse(window, 'mousemove', { buttons: 1, clientX: 82, clientY: 60 });
        dispatchMouse(window, 'mousemove', { buttons: 1, clientX: 102, clientY: 70 });
        // Even if the drag lasts past the 300 ms debounce, it must not flush mid-drag.
        await act(async () => {
          vi.advanceTimersByTime(KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS * 2);
        });
        expect(commits).toEqual([]);

        dispatchMouse(window, 'mouseup', { clientX: 102, clientY: 70 });
        await act(async () => {
          vi.advanceTimersByTime(KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS * 2);
        });
        expect(commits).toEqual([{ id: 'a', posX: 94, posY: 62 }]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('ignores arrow keys pressed mid-drag so no intermediate coordinates are written or announced (#182)', async () => {
      vi.useFakeTimers();
      try {
        const commits: Array<{ id: string; posX: number; posY: number }> = [];
        const commitNodeLayout = vi.fn(
          async (nodeId: string, position?: { posX: number; posY: number }) => {
            const target = useStudySyncStore.getState().nodes.find((n) => n.id === nodeId);
            commits.push({
              id: nodeId,
              posX: position?.posX ?? target?.posX ?? 0,
              posY: position?.posY ?? target?.posY ?? 0,
            });
          },
        );
        seed([node('a', 40, 40)], { selectedNodeId: 'a', commitNodeLayout });
        render(<MindMapPane open />);

        const cardA = cardElement('a');
        const dispatchMouse = (
          target: EventTarget,
          type: 'mousedown' | 'mousemove' | 'mouseup',
          init: MouseEventInit,
        ) => {
          const event = new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            button: 0,
            ...init,
          });
          Object.defineProperty(event, 'view', { value: window });
          act(() => {
            target.dispatchEvent(event);
          });
        };
        cardA.focus();

        // 1. Drag from (40, 40) to (64, 52), hold mouse pressed, press ArrowDown, wait > 300 ms:
        //    must stay at (64, 52), keep live region empty, write 0 times before release, then 1 time on release.
        dispatchMouse(cardA, 'mousedown', { clientX: 50, clientY: 50 });
        dispatchMouse(window, 'mousemove', { buttons: 1, clientX: 52, clientY: 50 });
        dispatchMouse(window, 'mousemove', { buttons: 1, clientX: 76, clientY: 62 });
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 64, posY: 52 });

        fireEvent.keyDown(cardA, { key: 'ArrowDown' });
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 64, posY: 52 });
        const liveRegion = document.querySelector('[id^="react-flow__aria-live-"]');
        expect(liveRegion?.textContent ?? '').toBe('');

        await act(async () => {
          vi.advanceTimersByTime(KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS * 2);
        });
        expect(commits).toEqual([]);

        dispatchMouse(window, 'mouseup', { clientX: 76, clientY: 62 });
        await act(async () => {
          vi.advanceTimersByTime(KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS * 2);
        });
        expect(commits).toEqual([{ id: 'a', posX: 64, posY: 52 }]);

        // 2. Keyboard move (64, 52) -> (69, 52), start dragging to (93, 64), press ArrowDown mid-drag,
        //    wait > 300 ms (still 0 writes), then close before release -> writes ONLY pre-drag (69, 52).
        commits.length = 0;
        cardA.focus();
        fireEvent.keyDown(cardA, { key: 'ArrowRight' });
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 69, posY: 52 });

        dispatchMouse(cardA, 'mousedown', { clientX: 80, clientY: 60 });
        dispatchMouse(window, 'mousemove', { buttons: 1, clientX: 82, clientY: 60 });
        dispatchMouse(window, 'mousemove', { buttons: 1, clientX: 106, clientY: 72 });
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 93, posY: 64 });

        fireEvent.keyDown(cardA, { key: 'ArrowDown' });
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 93, posY: 64 });

        await act(async () => {
          vi.advanceTimersByTime(KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS * 2);
        });
        expect(commits).toEqual([]);

        await act(async () => {
          await flushBeforeClose();
        });
        expect(commits).toEqual([{ id: 'a', posX: 69, posY: 52 }]);

        dispatchMouse(window, 'mouseup', { clientX: 106, clientY: 72 });
      } finally {
        vi.useRealTimers();
      }
    });

    it('restores pre-drag coordinates and preserves pending keyboard moves on touchcancel, ignores unrelated cancels, and commits once on touchend (#182)', async () => {
      vi.useFakeTimers();
      const originalMaxTouchPoints = Object.getOwnPropertyDescriptor(
        Navigator.prototype,
        'maxTouchPoints',
      );
      Object.defineProperty(Navigator.prototype, 'maxTouchPoints', {
        configurable: true,
        get: () => 5,
      });
      try {
        const commits: Array<{ id: string; posX: number; posY: number }> = [];
        const commitNodeLayout = vi.fn(
          async (nodeId: string, position?: { posX: number; posY: number }) => {
            const target = useStudySyncStore.getState().nodes.find((n) => n.id === nodeId);
            commits.push({
              id: nodeId,
              posX: position?.posX ?? target?.posX ?? 0,
              posY: position?.posY ?? target?.posY ?? 0,
            });
          },
        );
        seed([node('a', 40, 40)], { selectedNodeId: 'a', commitNodeLayout });
        render(<MindMapPane open />);

        const cardA = cardElement('a');
        const dispatchTouch = (
          target: EventTarget,
          type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
          identifier: number,
          clientX: number,
          clientY: number,
        ) => {
          const touch = { identifier, clientX, clientY, pageX: clientX, pageY: clientY, target };
          const event = new Event(type, { bubbles: true, cancelable: true });
          Object.defineProperties(event, {
            changedTouches: { value: [touch] },
            touches: { value: type === 'touchend' || type === 'touchcancel' ? [] : [touch] },
            targetTouches: { value: type === 'touchend' || type === 'touchcancel' ? [] : [touch] },
            view: { value: window },
          });
          act(() => {
            target.dispatchEvent(event);
          });
        };
        const dispatchMouse = (
          target: EventTarget,
          type: 'mousedown' | 'mousemove' | 'mouseup',
          init: MouseEventInit,
        ) => {
          const event = new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            button: 0,
            ...init,
          });
          Object.defineProperty(event, 'view', { value: window });
          act(() => {
            target.dispatchEvent(event);
          });
        };

        // 1. Pending keyboard move (40, 40) -> (45, 40), touch drag to (63, 50), then touchcancel:
        //    must snap UI back to (45, 40) and persist ONLY (45, 40) once after debounce.
        cardA.focus();
        fireEvent.keyDown(cardA, { key: 'ArrowRight' });
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 45, posY: 40 });

        dispatchTouch(cardA, 'touchstart', 1, 50, 50);
        dispatchTouch(cardA, 'touchmove', 1, 52, 50);
        dispatchTouch(cardA, 'touchmove', 1, 70, 60);
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 63, posY: 50 });
        expect(commits).toEqual([]);

        dispatchTouch(cardA, 'touchcancel', 1, 70, 60);
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 45, posY: 40 });
        expect(commits).toEqual([]);

        await act(async () => {
          vi.advanceTimersByTime(KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS);
        });
        expect(commits).toEqual([{ id: 'a', posX: 45, posY: 40 }]);

        // 2. Touch drag with NO pending keyboard move, then touchcancel:
        //    must snap UI back to (45, 40), write 0 times, and allow subsequent arrow keys.
        commits.length = 0;
        dispatchTouch(cardA, 'touchstart', 2, 50, 50);
        dispatchTouch(cardA, 'touchmove', 2, 52, 50);
        dispatchTouch(cardA, 'touchmove', 2, 70, 60);
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 63, posY: 50 });

        dispatchTouch(cardA, 'touchcancel', 2, 70, 60);
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 45, posY: 40 });

        await act(async () => {
          vi.advanceTimersByTime(KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS * 2);
        });
        expect(commits).toEqual([]);

        cardA.focus();
        fireEvent.keyDown(cardA, { key: 'ArrowDown' });
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 45, posY: 45 });
        await act(async () => {
          vi.advanceTimersByTime(KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS);
        });
        expect(commits).toEqual([{ id: 'a', posX: 45, posY: 45 }]);

        // 3. Normal touch drag ending with touchend: writes final position once, no duplicates.
        commits.length = 0;
        dispatchTouch(cardA, 'touchstart', 3, 50, 50);
        dispatchTouch(cardA, 'touchmove', 3, 52, 50);
        dispatchTouch(cardA, 'touchmove', 3, 72, 65);
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 65, posY: 60 });
        dispatchTouch(cardA, 'touchend', 3, 72, 65);
        await act(async () => {
          vi.advanceTimersByTime(KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS * 2);
        });
        expect(commits).toEqual([{ id: 'a', posX: 65, posY: 60 }]);

        // 4. An unrelated pointercancel or unrelated touchcancel during an active mouse drag
        //    must not clear the active mouse drag state.
        //    Advance past d3-drag's 500 ms ghost-click suppression window after touchend.
        await act(async () => {
          vi.advanceTimersByTime(600);
        });
        commits.length = 0;
        dispatchMouse(cardA, 'mousedown', { clientX: 80, clientY: 70 });
        dispatchMouse(window, 'mousemove', { buttons: 1, clientX: 82, clientY: 70 });
        dispatchMouse(window, 'mousemove', { buttons: 1, clientX: 100, clientY: 80 });
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 83, posY: 70 });

        act(() => {
          window.dispatchEvent(new Event('pointercancel'));
        });
        dispatchTouch(window, 'touchcancel', 99, 0, 0);

        // Arrow key must STILL be suppressed because the mouse drag is still active.
        fireEvent.keyDown(cardA, { key: 'ArrowDown' });
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 83, posY: 70 });
        await act(async () => {
          vi.advanceTimersByTime(KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS * 2);
        });
        expect(commits).toEqual([]);

        dispatchMouse(window, 'mouseup', { clientX: 100, clientY: 80 });
        await act(async () => {
          vi.advanceTimersByTime(KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS * 2);
        });
        expect(commits).toEqual([{ id: 'a', posX: 83, posY: 70 }]);

        // 5. Dual-touch: touch 1 drags card to (101, 80) and stays pressed while touch 2 taps
        //    and releases outside (`changedTouches: [touch2], touches: [touch1]`). Must NOT
        //    snap back, must keep arrow keys blocked, must write 0 times before touch 1 ends,
        //    and must write once at (101, 80) when touch 1 releases.
        commits.length = 0;
        const pane = document.querySelector('.react-flow__pane') as HTMLElement;
        const touch1Start = {
          identifier: 10,
          clientX: 90,
          clientY: 80,
          pageX: 90,
          pageY: 80,
          target: cardA,
        };
        const touch1Thresh = {
          identifier: 10,
          clientX: 92,
          clientY: 80,
          pageX: 92,
          pageY: 80,
          target: cardA,
        };
        const touch1Moved = {
          identifier: 10,
          clientX: 110,
          clientY: 90,
          pageX: 110,
          pageY: 90,
          target: cardA,
        };
        const touch2Outside = {
          identifier: 11,
          clientX: 500,
          clientY: 500,
          pageX: 500,
          pageY: 500,
          target: pane,
        };
        const sendRawTouch = (
          target: EventTarget,
          type: 'touchstart' | 'touchmove' | 'touchend',
          changedTouches: unknown[],
          touches: unknown[],
        ) => {
          const event = new Event(type, { bubbles: true, cancelable: true });
          Object.defineProperties(event, {
            changedTouches: { value: changedTouches },
            touches: { value: touches },
            targetTouches: { value: touches },
            view: { value: window },
          });
          act(() => {
            target.dispatchEvent(event);
          });
        };

        sendRawTouch(cardA, 'touchstart', [touch1Start], [touch1Start]);
        sendRawTouch(cardA, 'touchmove', [touch1Thresh], [touch1Thresh]);
        sendRawTouch(cardA, 'touchmove', [touch1Moved], [touch1Moved]);
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 101, posY: 80 });

        // Unrelated touch 2 taps outside and releases while touch 1 stays in `touches`.
        sendRawTouch(pane, 'touchstart', [touch2Outside], [touch1Moved, touch2Outside]);
        sendRawTouch(pane, 'touchend', [touch2Outside], [touch1Moved]);

        // Advance past both 0 ms fallback macrotask and > 300 ms debounce.
        await act(async () => {
          vi.advanceTimersByTime(KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS * 2);
        });
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 101, posY: 80 });
        cardA.focus();
        fireEvent.keyDown(cardA, { key: 'ArrowRight' });
        expect(useStudySyncStore.getState().nodes[0]).toMatchObject({ posX: 101, posY: 80 });
        await act(async () => {
          vi.advanceTimersByTime(KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS * 2);
        });
        expect(commits).toEqual([]);

        // Releasing touch 1 commits (101, 80) once.
        sendRawTouch(cardA, 'touchend', [touch1Moved], []);
        await act(async () => {
          vi.advanceTimersByTime(KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS * 2);
        });
        expect(commits).toEqual([{ id: 'a', posX: 101, posY: 80 }]);
      } finally {
        if (originalMaxTouchPoints) {
          Object.defineProperty(Navigator.prototype, 'maxTouchPoints', originalMaxTouchPoints);
        } else {
          delete (Navigator.prototype as { maxTouchPoints?: number }).maxTouchPoints;
        }
        vi.useRealTimers();
      }
    });

    it('waits for an in-flight layout write and any follow-up move before flushBeforeClose resolves (#182)', async () => {
      vi.useFakeTimers();
      try {
        let releaseFirstWrite: (() => void) | null = null;
        const commits: Array<{ id: string; posX: number; posY: number }> = [];
        const commitNodeLayout = vi.fn(
          async (nodeId: string, position?: { posX: number; posY: number }) => {
            if (commits.length === 0 && releaseFirstWrite === null) {
              await new Promise<void>((resolve) => {
                releaseFirstWrite = resolve;
              });
            }
            const target = useStudySyncStore.getState().nodes.find((n) => n.id === nodeId);
            commits.push({
              id: nodeId,
              posX: position?.posX ?? target?.posX ?? 0,
              posY: position?.posY ?? target?.posY ?? 0,
            });
          },
        );
        seed([node('a', 40, 40)], { selectedNodeId: 'a', commitNodeLayout });
        render(<MindMapPane open />);

        const cardA = cardElement('a');
        cardA.focus();
        fireEvent.keyDown(cardA, { key: 'ArrowRight' });
        await act(async () => {
          vi.advanceTimersByTime(KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS);
        });
        expect(releaseFirstWrite).not.toBeNull();

        // While the first write is still in flight, move again and trigger close.
        fireEvent.keyDown(cardA, { key: 'ArrowDown' });
        let closeDone = false;
        const closePromise = flushBeforeClose().then(() => {
          closeDone = true;
        });
        await act(async () => {
          await Promise.resolve();
        });
        expect(closeDone).toBe(false);

        await act(async () => {
          releaseFirstWrite?.();
          await closePromise;
        });
        expect(closeDone).toBe(true);
        expect(commits).toEqual([
          { id: 'a', posX: 45, posY: 40 },
          { id: 'a', posX: 45, posY: 45 },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('screen reader names and descriptions (#185)', () => {
    it('gives cards and links title-based accessible names and accurate keyboard descriptions', () => {
      const OriginalResizeObserver = globalThis.ResizeObserver;
      const originalDOMMatrixReadOnly = globalThis.DOMMatrixReadOnly;
      const originalOffsetWidth = Object.getOwnPropertyDescriptor(
        HTMLElement.prototype,
        'offsetWidth',
      );
      const originalOffsetHeight = Object.getOwnPropertyDescriptor(
        HTMLElement.prototype,
        'offsetHeight',
      );

      const observers: Array<{
        callback: ResizeObserverCallback;
        targets: Element[];
        instance: ResizeObserver;
      }> = [];
      class MeasuringResizeObserver implements ResizeObserver {
        private entry: {
          callback: ResizeObserverCallback;
          targets: Element[];
          instance: ResizeObserver;
        };
        constructor(callback: ResizeObserverCallback) {
          this.entry = { callback, targets: [], instance: this };
          observers.push(this.entry);
        }
        observe(target: Element) {
          this.entry.targets.push(target);
        }
        unobserve() {}
        disconnect() {}
      }
      globalThis.ResizeObserver = MeasuringResizeObserver;
      if (typeof globalThis.DOMMatrixReadOnly === 'undefined') {
        globalThis.DOMMatrixReadOnly = class {
          m22 = 1;
        } as unknown as typeof DOMMatrixReadOnly;
      }
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
        configurable: true,
        get() {
          if (this.classList.contains('react-flow')) return PANE.width;
          if (this.classList.contains('react-flow__node')) return 240;
          if (this.classList.contains('react-flow__handle')) return 6;
          return 0;
        },
      });
      Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
        configurable: true,
        get() {
          if (this.classList.contains('react-flow')) return PANE.height;
          if (this.classList.contains('react-flow__node')) return 96;
          if (this.classList.contains('react-flow__handle')) return 6;
          return 0;
        },
      });
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
      ) {
        if (this.classList.contains('react-flow')) {
          return DOMRect.fromRect({ x: 0, y: 0, ...PANE });
        }
        if (this.classList.contains('react-flow__node')) {
          return DOMRect.fromRect({ x: 0, y: 0, width: 240, height: 96 });
        }
        if (this.classList.contains('react-flow__handle')) {
          const isRight = this.classList.contains('react-flow__handle-right');
          return DOMRect.fromRect({ x: isRight ? 237 : -3, y: 45, width: 6, height: 6 });
        }
        return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
      });

      try {
        const doc: StudyDocument = {
          id: 'doc-1',
          filePath: '/books/habits.txt',
          fileHash: 'hash',
          format: 'txt',
          title: 'Habits Book',
          displayTitle: null,
          encoding: 'utf-8',
          lastCursorAnchor: null,
          lastOpenedAt: '2026-01-01T00:00:00Z',
          createdAt: '2026-01-01T00:00:00Z',
        };
        const annParent: Annotation = {
          id: 'ann-parent',
          documentId: doc.id,
          notebookId: notebook.id,
          anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 10, lineIndex: 0 },
          excerptText: 'Habits',
          excerptImagePath: null,
          note: null,
          color: 'yellow',
          style: 'highlight',
          locationLabel: 'Line 1',
          createdAt: '2026-01-01T00:00:00Z',
        };
        const annChild: Annotation = {
          ...annParent,
          id: 'ann-child',
          excerptText: 'The quick brown fox',
          locationLabel: 'Line 6',
        };
        const parentCard: NoteCard = {
          id: 'card-parent-uuid',
          notebookId: notebook.id,
          title: 'Habits',
          markdownNotes: '',
          tags: [],
          annotationIds: [annParent.id],
          origin: 'excerpt',
          createdAt: '2026-01-01T00:00:00Z',
        };
        const childCard: NoteCard = {
          id: 'card-child-uuid',
          notebookId: notebook.id,
          title: 'The quick brown fox',
          markdownNotes: 'Important takeaway',
          tags: ['focus', 'routine'],
          annotationIds: [annChild.id],
          origin: 'excerpt',
          createdAt: '2026-01-01T00:00:00Z',
        };
        const peerCard: NoteCard = {
          id: 'card-peer-uuid',
          notebookId: notebook.id,
          title: 'Memory',
          markdownNotes: '',
          tags: [],
          annotationIds: [],
          origin: 'excerpt',
          createdAt: '2026-01-01T00:00:00Z',
        };
        const parentNode: MindMapNode = {
          ...node('node-parent-uuid', 40, 40),
          cardId: parentCard.id,
        };
        const childNode: MindMapNode = {
          ...node('node-child-uuid', 360, 40),
          cardId: childCard.id,
          parentNodeId: parentNode.id,
        };
        const peerNode: MindMapNode = {
          ...node('node-peer-uuid', 360, 220),
          cardId: peerCard.id,
        };
        const nestingEdge: MindMapEdge = {
          id: 'edge-nesting-uuid',
          notebookId: notebook.id,
          sourceNodeId: parentNode.id,
          targetNodeId: childNode.id,
          label: null,
        };
        const crossEdge: MindMapEdge = {
          id: 'edge-cross-uuid',
          notebookId: notebook.id,
          sourceNodeId: childNode.id,
          targetNodeId: peerNode.id,
          label: null,
        };

        useStudySyncStore.setState({
          notebook,
          documents: [doc],
          annotations: [annParent, annChild],
          cards: [parentCard, childCard, peerCard],
          nodes: [parentNode, childNode, peerNode],
          edges: [nestingEdge, crossEdge],
          selectedNodeId: childNode.id,
        });

        render(<MindMapPane open />);
        act(() => {
          for (const { callback, targets, instance } of observers) {
            const entries = targets
              .filter(
                (target) =>
                  target.classList.contains('react-flow__node') ||
                  target.classList.contains('react-flow'),
              )
              .map((target) => {
                const isFlow = target.classList.contains('react-flow');
                const width = isFlow ? PANE.width : 240;
                const height = isFlow ? PANE.height : 96;
                return {
                  target,
                  contentRect: DOMRect.fromRect({ x: 0, y: 0, width, height }),
                  borderBoxSize: [{ inlineSize: width, blockSize: height }],
                  contentBoxSize: [{ inlineSize: width, blockSize: height }],
                  devicePixelContentBoxSize: [{ inlineSize: width, blockSize: height }],
                } as ResizeObserverEntry;
              });
            if (entries.length > 0) callback(entries, instance);
          }
        });

        const childEl = cardElement(childNode.id);
        expect(childEl.getAttribute('aria-label')).toBe(
          'Card: The quick brown fox, from Habits Book · Line 6, nested under ‘Habits’, has notes, 2 tags',
        );
        expect(childEl.getAttribute('aria-label')).not.toContain('uuid');

        const peerEl = cardElement(peerNode.id);
        expect(peerEl.getAttribute('aria-label')).toBe('Card: Memory, source removed');

        const nodeDescId = childEl.getAttribute('aria-describedby');
        expect(nodeDescId).toBeTruthy();
        const nodeDesc = document.getElementById(nodeDescId as string)?.textContent ?? '';
        expect(nodeDesc).toContain('to edit card');
        expect(nodeDesc).toContain(
          'Space to select this card and make it the target for the next excerpt',
        );
        expect(nodeDesc).toContain('Once selected, use the arrow keys to move it');
        expect(nodeDesc).toContain('to delete it');
        expect(nodeDesc).toContain('to undo');
        expect(nodeDesc).not.toContain('Press enter or space to select a node');

        const nestingEl = document.querySelector(
          `.react-flow__edge[data-id="${nestingEdge.id}"]`,
        ) as Element | null;
        expect(nestingEl).not.toBeNull();
        expect(nestingEl?.getAttribute('aria-label')).toBe(
          '‘The quick brown fox’ nested under ‘Habits’',
        );

        const crossEl = document.querySelector(
          `.react-flow__edge[data-id="${crossEdge.id}"]`,
        ) as Element | null;
        expect(crossEl).not.toBeNull();
        expect(crossEl?.getAttribute('aria-label')).toBe(
          'Link from ‘The quick brown fox’ to ‘Memory’',
        );

        const edgeDescId = nestingEl?.getAttribute('aria-describedby');
        expect(edgeDescId).toBeTruthy();
        const edgeDesc = document.getElementById(edgeDescId as string)?.textContent ?? '';
        expect(edgeDesc).toContain('to select this link');
        expect(edgeDesc).toContain('to remove it');
        expect(edgeDesc).not.toContain('select an edge');

        // Arrow-key movement announces direction without raw x/y pixel coordinates.
        childEl.focus();
        fireEvent.keyDown(childEl, { key: 'ArrowDown' });
        const liveRegion = document.querySelector('[id^="react-flow__aria-live-"]');
        expect(liveRegion?.textContent).toBe('Moved selected card down.');
      } finally {
        globalThis.ResizeObserver = OriginalResizeObserver;
        globalThis.DOMMatrixReadOnly = originalDOMMatrixReadOnly;
        if (originalOffsetWidth) {
          Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth);
        }
        if (originalOffsetHeight) {
          Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight);
        }
      }
    });
  });

  describe('own cards (#186)', () => {
    it('creates an own card from the empty-canvas hint button via edit.newCard', () => {
      const createOwnCard = vi.fn(async () => null);
      seed([], { createOwnCard });
      render(<MindMapPane open />);

      const hint = screen.getByTestId('mindmap-empty-hint');
      const newCardButton = within(hint).getByRole('button', { name: 'New Card' });
      const ran = vi.fn();
      const stop = onCommandRun(ran);
      try {
        fireEvent.click(newCardButton);
        expect(createOwnCard).toHaveBeenCalledTimes(1);
        expect(createOwnCard).toHaveBeenCalledWith();
        expect(ran).toHaveBeenCalledWith('edit.newCard', 'toolbar');
      } finally {
        stop();
      }
    });

    it('creates an own card at the double-clicked empty-canvas spot without zooming', () => {
      const createOwnCard = vi.fn(async () => null);
      seed([node('a', 40, 40)], { createOwnCard });
      render(<MindMapPane open />);

      const beforeTransform = viewportTransform();
      const pane = document.querySelector('.react-flow__pane') as HTMLElement;
      fireEvent.doubleClick(pane, { clientX: 320, clientY: 210 });

      expect(createOwnCard).toHaveBeenCalledTimes(1);
      expect(createOwnCard).toHaveBeenCalledWith({ position: { x: 320, y: 210 } });
      expect(viewportTransform()).toBe(beforeTransform);
    });

    it('opens a canvas context menu with New Card Here on empty-canvas right-click and closes on Esc', () => {
      const createOwnCard = vi.fn(async () => null);
      seed([node('a', 40, 40)], { createOwnCard });
      render(<MindMapPane open />);

      const pane = document.querySelector('.react-flow__pane') as HTMLElement;
      fireEvent.contextMenu(pane, { clientX: 410, clientY: 180 });

      const menu = screen.getByTestId('canvas-context-menu');
      expect(within(menu).getByRole('menuitem', { name: 'New Card Here' })).toBeVisible();

      // Esc closes the canvas menu before clearing selection.
      fireEvent.keyDown(document.activeElement ?? menu, { key: 'Escape', code: 'Escape' });
      expect(screen.queryByTestId('canvas-context-menu')).toBeNull();
      expect(createOwnCard).not.toHaveBeenCalled();

      // Re-open and invoke New Card Here -> creates at the right-clicked coordinates.
      fireEvent.contextMenu(pane, { clientX: 410, clientY: 180 });
      fireEvent.click(screen.getByRole('menuitem', { name: 'New Card Here' }));
      expect(screen.queryByTestId('canvas-context-menu')).toBeNull();
      expect(createOwnCard).toHaveBeenCalledTimes(1);
      expect(createOwnCard).toHaveBeenCalledWith({ position: { x: 410, y: 180 } });
    });

    it('handles the edit.newCard command even while the MindMap pane is collapsed', () => {
      const createOwnCard = vi.fn(async () => null);
      seed([node('a', 40, 40)], { createOwnCard, nestingTargetNodeId: 'a' });
      render(<MindMapPane open={false} />);

      const ok = runCommand('edit.newCard', 'menu');
      expect(ok).toBe(true);
      expect(createOwnCard).toHaveBeenCalledTimes(1);
      expect(createOwnCard).toHaveBeenCalledWith();
    });
  });

  function withMeasuredCanvas(
    run: (view: ReturnType<typeof render>, flushMeasure: () => void) => void,
  ) {
    const OriginalResizeObserver = globalThis.ResizeObserver;
    const originalDOMMatrixReadOnly = globalThis.DOMMatrixReadOnly;
    const originalOffsetWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'offsetWidth',
    );
    const originalOffsetHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'offsetHeight',
    );
    const observers: Array<{
      callback: ResizeObserverCallback;
      targets: Element[];
      instance: ResizeObserver;
    }> = [];
    class MeasuringResizeObserver implements ResizeObserver {
      private entry: {
        callback: ResizeObserverCallback;
        targets: Element[];
        instance: ResizeObserver;
      };
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, targets: [], instance: this };
        observers.push(this.entry);
      }
      observe(target: Element) {
        this.entry.targets.push(target);
      }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MeasuringResizeObserver;
    if (typeof globalThis.DOMMatrixReadOnly === 'undefined') {
      globalThis.DOMMatrixReadOnly = class {
        m22 = 1;
      } as unknown as typeof DOMMatrixReadOnly;
    }
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get() {
        if (this.classList.contains('react-flow')) return PANE.width;
        if (this.classList.contains('react-flow__node')) return 240;
        if (this.classList.contains('react-flow__handle')) return 24;
        return 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get() {
        if (this.classList.contains('react-flow')) return PANE.height;
        if (this.classList.contains('react-flow__node')) return 96;
        if (this.classList.contains('react-flow__handle')) return 24;
        return 0;
      },
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList.contains('react-flow')) {
        return DOMRect.fromRect({ x: 0, y: 0, ...PANE });
      }
      if (this.classList.contains('react-flow__node')) {
        return DOMRect.fromRect({ x: 0, y: 0, width: 240, height: 96 });
      }
      if (this.classList.contains('react-flow__handle')) {
        const isRight = this.classList.contains('react-flow__handle-right');
        return DOMRect.fromRect({ x: isRight ? 228 : -12, y: 36, width: 24, height: 24 });
      }
      return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
    });

    const flushMeasure = () => {
      act(() => {
        for (const { callback, targets, instance } of observers) {
          const entries = targets
            .filter(
              (target) =>
                target.classList.contains('react-flow__node') ||
                target.classList.contains('react-flow'),
            )
            .map((target) => {
              const isFlow = target.classList.contains('react-flow');
              const width = isFlow ? PANE.width : 240;
              const height = isFlow ? PANE.height : 96;
              return {
                target,
                contentRect: DOMRect.fromRect({ x: 0, y: 0, width, height }),
                borderBoxSize: [{ inlineSize: width, blockSize: height }],
                contentBoxSize: [{ inlineSize: width, blockSize: height }],
                devicePixelContentBoxSize: [{ inlineSize: width, blockSize: height }],
              } as ResizeObserverEntry;
            });
          if (entries.length > 0) callback(entries, instance);
        }
      });
    };

    try {
      const view = render(<MindMapPane open />);
      flushMeasure();
      run(view, flushMeasure);
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
      globalThis.DOMMatrixReadOnly = originalDOMMatrixReadOnly;
      if (originalOffsetWidth) {
        Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth);
      }
      if (originalOffsetHeight) {
        Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight);
      }
    }
  }

  describe('card links, quick linking, edge menu, and undo (#183)', () => {
    it('renders distinct nesting vs cross-link classes and arrowhead markers (unselected & selected)', () => {
      const parent = node('a', 40, 40);
      const child: MindMapNode = { ...node('b', 360, 40), parentNodeId: 'a' };
      const peer = node('c', 360, 220);
      const nestingEdge: MindMapEdge = {
        id: 'edge-nesting',
        notebookId: notebook.id,
        sourceNodeId: 'a',
        targetNodeId: 'b',
        label: null,
      };
      const crossEdge: MindMapEdge = {
        id: 'edge-cross',
        notebookId: notebook.id,
        sourceNodeId: 'b',
        targetNodeId: 'c',
        label: null,
      };
      seed([parent, child, peer], { edges: [nestingEdge, crossEdge] });

      withMeasuredCanvas(() => {
        const nestingGroup = document.querySelector(
          `.react-flow__edge[data-id="${nestingEdge.id}"]`,
        ) as SVGGElement;
        const crossGroup = document.querySelector(
          `.react-flow__edge[data-id="${crossEdge.id}"]`,
        ) as SVGGElement;
        expect(nestingGroup.classList.contains('mindmap-edge--nesting')).toBe(true);
        expect(crossGroup.classList.contains('mindmap-edge--cross')).toBe(true);

        const nestingPath = nestingGroup.querySelector('.react-flow__edge-path')!;
        const crossPath = crossGroup.querySelector('.react-flow__edge-path')!;
        const nestingMarker = nestingPath.getAttribute('marker-end') ?? '';
        const crossMarker = crossPath.getAttribute('marker-end') ?? '';
        expect(nestingMarker).toMatch(/^url\('#.+-nesting'\)$/);
        expect(crossMarker).toMatch(/^url\('#.+-cross'\)$/);

        const nestingMarkerId = nestingMarker.slice(6, -2);
        const crossMarkerId = crossMarker.slice(6, -2);
        expect(document.getElementById(nestingMarkerId)).not.toBeNull();
        expect(document.getElementById(crossMarkerId)).not.toBeNull();

        // Selecting an edge swaps its arrowhead marker to the selected marker.
        fireEvent.click(crossGroup);
        const selectedMarker = crossPath.getAttribute('marker-end') ?? '';
        expect(selectedMarker).toMatch(/^url\('#.+-selected'\)$/);
        expect(document.getElementById(selectedMarker.slice(6, -2))).not.toBeNull();
      });
    });

    it('starts Link to Card… from the card context menu (disabled with 1 card) and links by clicking a card without changing nestingTargetNodeId', () => {
      // Single card -> Link to Card… is disabled.
      seed([node('a', 40, 40)], {});
      const { rerender } = render(<MindMapPane open />);
      fireEvent.contextMenu(cardElement('a'));
      const singleMenu = screen.getByTestId('card-context-menu');
      const disabledLinkItem = within(singleMenu).getByRole('menuitem', {
        name: /Link to Card/i,
      });
      expect(disabledLinkItem).toBeDisabled();
      fireEvent.keyDown(disabledLinkItem, { key: 'Escape', code: 'Escape' });

      // Two cards -> Link to Card… enters linking mode; clicking Card B creates link and preserves nesting target.
      const connectNodes = vi.fn(async () => {});
      seed([node('a', 40, 40), node('b', 360, 40)], {
        nestingTargetNodeId: 'a',
        connectNodes,
      });
      rerender(<MindMapPane open />);

      fireEvent.contextMenu(cardElement('a'));
      const menu = screen.getByTestId('card-context-menu');
      fireEvent.click(within(menu).getByRole('menuitem', { name: /Link to Card/i }));
      expect(screen.getByTestId('link-card-picker')).toBeVisible();

      fireEvent.click(cardElement('b'));
      expect(connectNodes).toHaveBeenCalledWith('a', 'b');
      expect(screen.queryByTestId('link-card-picker')).toBeNull();
      expect(useStudySyncStore.getState().nestingTargetNodeId).toBe('a');
    });

    it('links via edit.linkCard command and keyboard filter/Enter, disables already-linked cards, and cancels on Esc restoring focus', () => {
      const connectNodes = vi.fn(async () => {});
      const existingEdge: MindMapEdge = {
        id: 'edge-ab',
        notebookId: notebook.id,
        sourceNodeId: 'a',
        targetNodeId: 'b',
        label: null,
      };
      seed([node('a', 40, 40), node('b', 360, 40), node('c', 360, 220)], {
        edges: [existingEdge],
        selectedNodeId: 'a',
        connectNodes,
      });
      render(<MindMapPane open />);

      const cardA = cardElement('a');
      cardA.focus();
      act(() => {
        expect(runCommand('edit.linkCard', 'menu')).toBe(true);
      });

      const picker = screen.getByTestId('link-card-picker');
      const input = within(picker).getByRole('combobox', { name: 'Choose a card to link to' });
      expect(document.activeElement).toBe(input);

      // Card B is already linked -> disabled; Card C is linkable.
      const optionB = within(picker).getByRole('option', { name: /Card b/i });
      expect(optionB).toBeDisabled();
      expect(optionB).toHaveAttribute('aria-disabled', 'true');

      // Filter by title and confirm with Enter -> connects A -> C and returns focus to Card A.
      fireEvent.change(input, { target: { value: 'Card c' } });
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
      expect(connectNodes).toHaveBeenCalledWith('a', 'c');
      expect(screen.queryByTestId('link-card-picker')).toBeNull();
      expect(document.activeElement).toBe(cardElement('a'));

      // Re-open via Shift+CmdOrCtrl+L shortcut and cancel with Esc -> restores focus without connecting.
      forgetRecentCommandRuns();
      fireEvent.keyDown(cardElement('a'), {
        key: 'l',
        code: 'KeyL',
        metaKey: true,
        shiftKey: true,
      });
      const picker2 = screen.getByTestId('link-card-picker');
      const input2 = within(picker2).getByRole('combobox', { name: 'Choose a card to link to' });
      fireEvent.keyDown(input2, { key: 'Escape', code: 'Escape' });
      expect(screen.queryByTestId('link-card-picker')).toBeNull();
      expect(connectNodes).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(cardElement('a'));
    });

    it('leaves IME composition Enter, Arrow, and Escape keys to the input method and submits on normal Enter afterward', () => {
      const connectNodes = vi.fn(async () => {});
      seed([node('a', 40, 40), node('b', 360, 40), node('c', 360, 220)], {
        selectedNodeId: 'a',
        connectNodes,
      });
      render(<MindMapPane open />);

      const cardA = cardElement('a');
      cardA.focus();
      act(() => {
        expect(runCommand('edit.linkCard', 'menu')).toBe(true);
      });

      const picker = screen.getByTestId('link-card-picker');
      const input = within(picker).getByRole('combobox', { name: 'Choose a card to link to' });
      const optionB = within(picker).getByRole('option', { name: /Card b/i });
      const optionC = within(picker).getByRole('option', { name: /Card c/i });
      expect(input).toHaveAttribute('aria-activedescendant', optionB.id);

      // 1. Switching IME candidates with ArrowDown / ArrowUp during composition must not move list selection.
      fireEvent.compositionStart(input);
      fireEvent.keyDown(input, { key: 'ArrowDown', code: 'ArrowDown', isComposing: true });
      fireEvent.keyDown(input, { key: 'ArrowUp', code: 'ArrowUp', isComposing: true });
      expect(input).toHaveAttribute('aria-activedescendant', optionB.id);

      // 2. Confirming IME candidate with Enter (standard `isComposing: true` and WebKit post-compositionend `keyCode: 229`) must not submit.
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', isComposing: true });
      expect(connectNodes).not.toHaveBeenCalled();
      expect(screen.getByTestId('link-card-picker')).toBeVisible();

      fireEvent.compositionEnd(input);
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', isComposing: false, keyCode: 229 });
      expect(connectNodes).not.toHaveBeenCalled();
      expect(screen.getByTestId('link-card-picker')).toBeVisible();

      // 3. Cancelling IME composition with Escape must not close the picker (even with window Escape layer active).
      fireEvent.compositionStart(input);
      fireEvent.keyDown(input, { key: 'Escape', code: 'Escape', isComposing: true });
      expect(screen.getByTestId('link-card-picker')).toBeVisible();
      fireEvent.keyDown(input, { key: 'Escape', code: 'Escape', isComposing: false, keyCode: 229 });
      expect(screen.getByTestId('link-card-picker')).toBeVisible();
      fireEvent.compositionEnd(input);

      // 4. After composition ends, normal ArrowDown and Enter navigate and submit the chosen target.
      fireEvent.keyDown(input, { key: 'ArrowDown', code: 'ArrowDown' });
      expect(input).toHaveAttribute('aria-activedescendant', optionC.id);
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
      expect(connectNodes).toHaveBeenCalledTimes(1);
      expect(connectNodes).toHaveBeenCalledWith('a', 'c');
      expect(screen.queryByTestId('link-card-picker')).toBeNull();
      expect(document.activeElement).toBe(cardElement('a'));
    });

    it('deletes a link via edge context menu, keeps card keys isolated from focused edges, and routes Cmd+Z to Undo Delete Link', () => {
      const edge: MindMapEdge = {
        id: 'edge-1',
        notebookId: notebook.id,
        sourceNodeId: 'a',
        targetNodeId: 'b',
        label: null,
      };
      const snapshot: DeletedEdgeSnapshot = { edge, unnestedNodeId: null, opId: 1 };
      const removeEdge = vi.fn(async (edgeId: string) => {
        useStudySyncStore.setState((state) => ({
          edges: state.edges.filter((e) => e.id !== edgeId),
          deletedEdgeHistory: [...state.deletedEdgeHistory, snapshot],
          undoableDeletions: [{ opId: 1, kind: 'edge', targetId: edgeId }],
          deletionOrder: [...state.deletionOrder, 'edge'],
        }));
      });
      const undoRemoveEdge = vi.fn(async () => null);
      const removeCard = vi.fn(async () => {});
      const inspectNode = vi.fn();
      seed([node('a', 40, 40), node('b', 360, 40)], {
        edges: [edge],
        selectedNodeId: 'a',
        removeEdge,
        undoRemoveEdge,
        removeCard,
        inspectNode,
      });

      withMeasuredCanvas(() => {
        const edgeGroup = document.querySelector(
          `.react-flow__edge[data-id="${edge.id}"]`,
        ) as SVGGElement;

        // Focused unselected edge keeps Backspace / Delete / Enter from triggering card actions.
        edgeGroup.focus();
        fireEvent.keyDown(edgeGroup, { key: 'Backspace', code: 'Backspace' });
        fireEvent.keyDown(edgeGroup, { key: 'Delete', code: 'Delete' });
        fireEvent.keyDown(edgeGroup, { key: 'Enter', code: 'Enter' });
        expect(inspectNode).not.toHaveBeenCalled();
        expect(removeCard).not.toHaveBeenCalled();
        expect(removeEdge).not.toHaveBeenCalled();
        expect(edgeGroup.classList.contains('selected')).toBe(true);
        fireEvent.keyDown(edgeGroup, { key: 'Escape', code: 'Escape' });
        expect(edgeGroup.classList.contains('selected')).toBe(false);

        // Esc clears edge selection after click.
        fireEvent.click(edgeGroup);
        expect(edgeGroup.classList.contains('selected')).toBe(true);
        fireEvent.keyDown(edgeGroup, { key: 'Escape', code: 'Escape' });
        expect(edgeGroup.classList.contains('selected')).toBe(false);

        // Right-clicking the edge opens Link actions -> Delete Link.
        fireEvent.contextMenu(edgeGroup, { clientX: 200, clientY: 120 });
        const menu = screen.getByTestId('edge-context-menu');
        fireEvent.click(within(menu).getByRole('menuitem', { name: /Delete Link/i }));
        expect(removeEdge).toHaveBeenCalledWith(edge.id);
        expect(screen.queryByTestId('edge-context-menu')).toBeNull();

        expect(commandState('edit.undoDelete')).toEqual({
          id: 'edit.undoDelete',
          enabled: true,
          title: 'Undo Delete Link',
        });

        fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', metaKey: true });
        expect(undoRemoveEdge).toHaveBeenCalledWith(1);
      });
    });

    it('copies a card as Markdown from its context menu (#187)', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
      });

      const doc = {
        id: 'doc-1',
        title: 'notes',
        displayTitle: 'Study Guide',
        filePath: '/books/notes.txt',
        fileHash: 'h1',
        format: 'txt' as const,
        encoding: 'utf-8',
        lastCursorAnchor: null,
        lastOpenedAt: null,
        createdAt: '2026-01-01T00:00:00Z',
        lastProgress: null,
        hiddenFromRecentAt: null,
      };
      const ann = {
        id: 'ann-1',
        documentId: 'doc-1',
        notebookId: 'nb-1',
        anchor: { format: 'txt' as const, startByteOffset: 0, endByteOffset: 10, lineIndex: 0 },
        excerptText: 'Key passage',
        excerptImagePath: null,
        note: null,
        color: '#fde047',
        style: 'highlight' as const,
        locationLabel: 'Line 1',
        sourceFileHash: null,
        createdAt: '2026-01-01T00:00:00Z',
      };
      const card = {
        id: 'card-1',
        notebookId: 'nb-1',
        title: 'Menu Card',
        markdownNotes: 'Card body.',
        tags: ['topic'],
        annotationIds: ['ann-1'],
        origin: 'excerpt' as const,
        createdAt: '2026-01-01T00:00:00Z',
      };
      const node = {
        id: 'node-1',
        notebookId: 'nb-1',
        cardId: 'card-1',
        parentNodeId: null,
        posX: 0,
        posY: 0,
        isCollapsed: false,
        style: null,
      };
      useStudySyncStore.setState({
        documents: [doc],
        annotations: [ann],
        cards: [card],
        nodes: [node],
        edges: [],
      });

      render(<MindMapPane open />);
      const cardEl = screen.getByText('Menu Card').closest('.react-flow__node')!;
      fireEvent.contextMenu(cardEl, { clientX: 120, clientY: 120 });
      const menu = screen.getByTestId('card-context-menu');
      await act(async () => {
        fireEvent.click(within(menu).getByRole('menuitem', { name: /Copy as Markdown/i }));
      });

      expect(writeText).toHaveBeenCalledWith(
        [
          '## Menu Card',
          'Tags: #topic',
          'Card body.',
          '> Key passage\n>\n> — Study Guide, Line 1',
        ].join('\n\n'),
      );
      expect(screen.queryByTestId('card-context-menu')).toBeNull();
      expect(screen.getByTestId('mindmap-copy-status')).toHaveTextContent(
        'Copied card as Markdown',
      );

      // Clipboard rejection surfaces a visible failure status rather than failing silently.
      writeText.mockRejectedValueOnce(new Error('denied'));
      fireEvent.contextMenu(cardEl, { clientX: 120, clientY: 120 });
      const retryMenu = screen.getByTestId('card-context-menu');
      await act(async () => {
        fireEvent.click(within(retryMenu).getByRole('menuitem', { name: /Copy as Markdown/i }));
      });
      expect(screen.getByTestId('mindmap-copy-status')).toHaveTextContent(
        'Could not copy to clipboard',
      );
    });
  });

  describe('link deletion keyboard scope (#221)', () => {
    function setupLinkedCanvas() {
      const edge: MindMapEdge = {
        id: 'edge-1',
        notebookId: notebook.id,
        sourceNodeId: 'a',
        targetNodeId: 'b',
        label: null,
      };
      const removeEdge = vi.fn(async (edgeId: string) => {
        useStudySyncStore.setState((state) => ({
          edges: state.edges.filter((candidate) => candidate.id !== edgeId),
          undoableDeletions: [{ opId: 1, kind: 'edge', targetId: edgeId }],
          deletionOrder: [...state.deletionOrder, 'edge'],
        }));
      });
      const removeCard = vi.fn(async (cardId: string) => {
        useStudySyncStore.setState((state) => {
          const removedIds = new Set(
            state.nodes.filter((n) => n.cardId === cardId).map((n) => n.id),
          );
          return {
            cards: state.cards.filter((c) => c.id !== cardId),
            nodes: state.nodes.filter((n) => n.cardId !== cardId),
            edges: state.edges.filter(
              (e) => !removedIds.has(e.sourceNodeId) && !removedIds.has(e.targetNodeId),
            ),
          };
        });
      });
      seed([node('a', 40, 40), node('b', 360, 40)], {
        edges: [edge],
        removeEdge,
        removeCard,
      });
      return { edge, removeEdge, removeCard };
    }

    it('keeps a selected link intact when Backspace or Delete is pressed outside the MindMap or behind a modal', () => {
      const { edge, removeEdge } = setupLinkedCanvas();
      withMeasuredCanvas(() => {
        const edgeGroup = document.querySelector(
          `.react-flow__edge[data-id="${edge.id}"]`,
        ) as SVGGElement;
        fireEvent.click(edgeGroup);
        expect(edgeGroup.classList.contains('selected')).toBe(true);
        expect(document.activeElement).toBe(edgeGroup);

        // Reader page, Bookmarks/Highlights sidebar (`data-arrow-keys`), Inspector, and toolbar.
        const readerPage = document.createElement('div');
        readerPage.setAttribute('role', 'document');
        readerPage.tabIndex = 0;
        const sidebarList = document.createElement('ol');
        sidebarList.setAttribute('data-arrow-keys', '');
        const sidebarRow = document.createElement('button');
        sidebarList.append(sidebarRow);
        const toolbarButton = document.createElement('button');
        document.body.append(readerPage, sidebarList, toolbarButton);
        try {
          for (const target of [readerPage, sidebarRow, toolbarButton, document.body]) {
            target.focus();
            for (const keyName of ['Backspace', 'Delete']) {
              const event = new KeyboardEvent('keydown', {
                key: keyName,
                code: keyName,
                bubbles: true,
                cancelable: true,
              });
              target.dispatchEvent(event);
              expect(event.defaultPrevented, `${keyName} on ${target.tagName}`).toBe(false);
            }
          }
          expect(removeEdge).not.toHaveBeenCalled();

          // A modal dialog blocks Backspace/Delete even when dispatched from inside the canvas.
          const modal = document.createElement('div');
          modal.setAttribute('role', 'dialog');
          modal.setAttribute('aria-modal', 'true');
          const modalButton = document.createElement('button');
          modal.append(modalButton);
          document.body.append(modal);
          try {
            modalButton.focus();
            for (const target of [modalButton, edgeGroup]) {
              for (const keyName of ['Backspace', 'Delete']) {
                target.dispatchEvent(
                  new KeyboardEvent('keydown', {
                    key: keyName,
                    code: keyName,
                    bubbles: true,
                    cancelable: true,
                  }),
                );
              }
            }
            expect(removeEdge).not.toHaveBeenCalled();
          } finally {
            modal.remove();
          }

          // Once back on the focused edge with no modal open, Backspace deletes the link.
          edgeGroup.focus();
          fireEvent.keyDown(edgeGroup, { key: 'Backspace', code: 'Backspace' });
          expect(removeEdge).toHaveBeenCalledTimes(1);
          expect(removeEdge).toHaveBeenCalledWith(edge.id);
          expect(commandState('edit.undoDelete')).toMatchObject({
            enabled: true,
            title: 'Undo Delete Link',
          });
        } finally {
          readerPage.remove();
          sidebarList.remove();
          toolbarButton.remove();
        }
      });
    });

    it('also deletes a selected link with Delete when the edge has focus', () => {
      const { edge, removeEdge } = setupLinkedCanvas();
      withMeasuredCanvas(() => {
        const edgeGroup = document.querySelector(
          `.react-flow__edge[data-id="${edge.id}"]`,
        ) as SVGGElement;
        fireEvent.click(edgeGroup);
        expect(edgeGroup.classList.contains('selected')).toBe(true);

        fireEvent.keyDown(edgeGroup, { key: 'Delete', code: 'Delete' });
        expect(removeEdge).toHaveBeenCalledTimes(1);
        expect(removeEdge).toHaveBeenCalledWith(edge.id);
      });
    });

    it('clears edge selection when MindMap collapses and prevents Backspace/Delete while hidden', () => {
      const { edge, removeEdge } = setupLinkedCanvas();
      withMeasuredCanvas((view) => {
        const edgeGroup = document.querySelector(
          `.react-flow__edge[data-id="${edge.id}"]`,
        ) as SVGGElement;
        fireEvent.click(edgeGroup);
        expect(edgeGroup.classList.contains('selected')).toBe(true);

        // Collapse MindMap (stays mounted with open=false).
        view.rerender(<MindMapPane open={false} />);
        expect(edgeGroup.classList.contains('selected')).toBe(false);

        fireEvent.keyDown(edgeGroup, { key: 'Backspace', code: 'Backspace' });
        fireEvent.keyDown(document.body, { key: 'Backspace', code: 'Backspace' });
        fireEvent.keyDown(document.body, { key: 'Delete', code: 'Delete' });
        expect(removeEdge).not.toHaveBeenCalled();

        // Reopening MindMap does not resurrect the cleared edge selection.
        view.rerender(<MindMapPane open />);
        const reopenedEdge = document.querySelector(
          `.react-flow__edge[data-id="${edge.id}"]`,
        ) as SVGGElement;
        expect(reopenedEdge.classList.contains('selected')).toBe(false);
        reopenedEdge.focus();
        fireEvent.keyDown(reopenedEdge, { key: 'Backspace', code: 'Backspace' });
        expect(removeEdge).not.toHaveBeenCalled();
      });
    });

    it('clears edge selection on card right-click and when a linked card is deleted so Undo does not resurrect it', () => {
      const { edge, removeEdge } = setupLinkedCanvas();
      withMeasuredCanvas((_view, flushMeasure) => {
        const edgeGroup = document.querySelector(
          `.react-flow__edge[data-id="${edge.id}"]`,
        ) as SVGGElement;
        fireEvent.click(edgeGroup);
        expect(edgeGroup.classList.contains('selected')).toBe(true);

        // Right-clicking a card clears edge selection.
        fireEvent.contextMenu(cardElement('a'), { clientX: 80, clientY: 80 });
        expect(edgeGroup.classList.contains('selected')).toBe(false);
        expect(screen.getByTestId('card-context-menu')).toBeInTheDocument();

        // Re-select the edge, then delete a referenced card from the store and restore it (Undo).
        fireEvent.click(edgeGroup);
        expect(edgeGroup.classList.contains('selected')).toBe(true);

        const savedState = {
          cards: useStudySyncStore.getState().cards,
          nodes: useStudySyncStore.getState().nodes,
          edges: useStudySyncStore.getState().edges,
        };
        act(() => {
          useStudySyncStore.setState({
            cards: savedState.cards.filter((c) => c.id !== 'card-a'),
            nodes: savedState.nodes.filter((n) => n.id !== 'a'),
            edges: [],
          });
        });
        act(() => {
          useStudySyncStore.setState(savedState);
        });
        flushMeasure();

        const restoredEdge = document.querySelector(
          `.react-flow__edge[data-id="${edge.id}"]`,
        ) as SVGGElement;
        expect(restoredEdge).not.toBeNull();
        expect(restoredEdge.classList.contains('selected')).toBe(false);
        restoredEdge.focus();
        fireEvent.keyDown(restoredEdge, { key: 'Backspace', code: 'Backspace' });
        expect(removeEdge).not.toHaveBeenCalled();
      });
    });

    it('keeps a selected nesting link intact when canvas Controls buttons have focus, then deletes and undoes once focus returns to the edge', () => {
      const nestingEdge: MindMapEdge = {
        id: 'edge-nesting',
        notebookId: notebook.id,
        sourceNodeId: 'a',
        targetNodeId: 'b',
        label: null,
      };
      const snapshot: DeletedEdgeSnapshot = {
        edge: nestingEdge,
        unnestedNodeId: 'b',
        opId: 7,
      };
      const removeEdge = vi.fn(async (edgeId: string) => {
        useStudySyncStore.setState((state) => ({
          edges: state.edges.filter((candidate) => candidate.id !== edgeId),
          nodes: state.nodes.map((candidate) =>
            candidate.id === 'b' ? { ...candidate, parentNodeId: null } : candidate,
          ),
          deletedEdgeHistory: [...state.deletedEdgeHistory, snapshot],
          undoableDeletions: [{ opId: 7, kind: 'edge', targetId: edgeId }],
          deletionOrder: [...state.deletionOrder, 'edge'],
        }));
      });
      const undoRemoveEdge = vi.fn(async () => null);
      seed([node('a', 40, 40), { ...node('b', 360, 40), parentNodeId: 'a' }], {
        edges: [nestingEdge],
        removeEdge,
        undoRemoveEdge,
      });

      withMeasuredCanvas(() => {
        const edgeGroup = document.querySelector(
          `.react-flow__edge[data-id="${nestingEdge.id}"]`,
        ) as SVGGElement;
        fireEvent.click(edgeGroup);
        expect(edgeGroup.classList.contains('selected')).toBe(true);

        const zoomInButton = document.querySelector<HTMLButtonElement>(
          '.react-flow__controls-zoomin',
        );
        const fitViewButton = document.querySelector<HTMLButtonElement>(
          '.react-flow__controls-fitview',
        );
        expect(zoomInButton).not.toBeNull();
        expect(fitViewButton).not.toBeNull();

        for (const button of [zoomInButton!, fitViewButton!]) {
          button.focus();
          fireEvent.keyDown(button, { key: 'Backspace', code: 'Backspace' });
          fireEvent.keyDown(button, { key: 'Delete', code: 'Delete' });
        }
        expect(removeEdge).not.toHaveBeenCalled();
        expect(useStudySyncStore.getState().edges).toHaveLength(1);
        expect(
          useStudySyncStore.getState().nodes.find((candidate) => candidate.id === 'b')
            ?.parentNodeId,
        ).toBe('a');

        // Moving focus back to the selected edge restores Backspace delete + Undo.
        edgeGroup.focus();
        fireEvent.keyDown(edgeGroup, { key: 'Backspace', code: 'Backspace' });
        expect(removeEdge).toHaveBeenCalledTimes(1);
        expect(removeEdge).toHaveBeenCalledWith(nestingEdge.id);
        expect(commandState('edit.undoDelete')).toMatchObject({
          enabled: true,
          title: 'Undo Delete Link',
        });

        fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', metaKey: true });
        expect(undoRemoveEdge).toHaveBeenCalledWith(7);
      });
    });

    it('deletes the menu-targeted link on Backspace/Delete in EdgeContextMenu, supports Undo, and keeps CardContextMenu and modals blocked', () => {
      const edge1: MindMapEdge = {
        id: 'edge-1',
        notebookId: notebook.id,
        sourceNodeId: 'a',
        targetNodeId: 'b',
        label: null,
      };
      const edge2: MindMapEdge = {
        id: 'edge-2',
        notebookId: notebook.id,
        sourceNodeId: 'b',
        targetNodeId: 'c',
        label: null,
      };
      let nextOpId = 1;
      const removeEdge = vi.fn(async (edgeId: string) => {
        const opId = nextOpId++;
        const deleted = useStudySyncStore.getState().edges.find((e) => e.id === edgeId)!;
        const snapshot: DeletedEdgeSnapshot = { edge: deleted, unnestedNodeId: null, opId };
        useStudySyncStore.setState((state) => ({
          edges: state.edges.filter((candidate) => candidate.id !== edgeId),
          deletedEdgeHistory: [...state.deletedEdgeHistory, snapshot],
          undoableDeletions: [...state.undoableDeletions, { opId, kind: 'edge', targetId: edgeId }],
          deletionOrder: [...state.deletionOrder, 'edge'],
        }));
      });
      const undoRemoveEdge = vi.fn(async () => null);
      const removeCard = vi.fn(async () => {});
      seed([node('a', 40, 40), node('b', 360, 40), node('c', 360, 220)], {
        edges: [edge1, edge2],
        removeEdge,
        undoRemoveEdge,
        removeCard,
      });

      withMeasuredCanvas(() => {
        const ran = vi.fn();
        const stopObserving = onCommandRun(ran);
        try {
          const edge2Group = document.querySelector(
            `.react-flow__edge[data-id="${edge2.id}"]`,
          ) as SVGGElement;
          fireEvent.contextMenu(edge2Group, { clientX: 220, clientY: 140 });
          const edgeMenu = screen.getByTestId('edge-context-menu');
          const deleteLinkItem = within(edgeMenu).getByRole('menuitem', { name: /Delete Link/i });
          expect(document.activeElement).toBe(deleteLinkItem);

          // Modal dialog blocks Backspace/Delete even inside EdgeContextMenu.
          const modal = document.createElement('div');
          modal.setAttribute('role', 'dialog');
          modal.setAttribute('aria-modal', 'true');
          document.body.append(modal);
          try {
            fireEvent.keyDown(deleteLinkItem, { key: 'Backspace', code: 'Backspace' });
            fireEvent.keyDown(deleteLinkItem, { key: 'Delete', code: 'Delete' });
            expect(removeEdge).not.toHaveBeenCalled();
            expect(ran).not.toHaveBeenCalled();
          } finally {
            modal.remove();
          }

          // Moving focus from the edge context menu to a card and back (across separate
          // React commits) must not let the canvas link-delete layer re-register above
          // the menu handler.
          act(() => {
            cardElement('a').focus();
          });
          act(() => {
            deleteLinkItem.focus();
          });
          expect(document.activeElement).toBe(deleteLinkItem);

          // Pressing Backspace on the focused Delete Link item routes through the
          // command registry once and deletes edge-2 (not edge-1).
          fireEvent.keyDown(deleteLinkItem, { key: 'Backspace', code: 'Backspace' });
          expect(ran).toHaveBeenCalledTimes(1);
          expect(ran).toHaveBeenLastCalledWith('edit.deleteCard', 'keyboard');
          expect(removeEdge).toHaveBeenCalledTimes(1);
          expect(removeEdge).toHaveBeenCalledWith(edge2.id);
          expect(screen.queryByTestId('edge-context-menu')).toBeNull();
          expect(useStudySyncStore.getState().edges.map((e) => e.id)).toEqual([edge1.id]);

          ran.mockClear();
          fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', metaKey: true });
          expect(undoRemoveEdge).toHaveBeenCalledWith(1);

          // Delete key also routes through the command registry once after a card focus round-trip.
          ran.mockClear();
          const edge1Group = document.querySelector(
            `.react-flow__edge[data-id="${edge1.id}"]`,
          ) as SVGGElement;
          fireEvent.contextMenu(edge1Group, { clientX: 200, clientY: 100 });
          const edge1DeleteItem = within(screen.getByTestId('edge-context-menu')).getByRole(
            'menuitem',
            { name: /Delete Link/i },
          );
          act(() => {
            cardElement('a').focus();
          });
          act(() => {
            edge1DeleteItem.focus();
          });
          fireEvent.keyDown(edge1DeleteItem, { key: 'Delete', code: 'Delete' });
          expect(ran).toHaveBeenCalledTimes(1);
          expect(ran).toHaveBeenLastCalledWith('edit.deleteCard', 'keyboard');
          expect(removeEdge).toHaveBeenCalledTimes(2);
          expect(removeEdge).toHaveBeenLastCalledWith(edge1.id);

          // CardContextMenu remains blocked from bare Backspace/Delete.
          ran.mockClear();
          fireEvent.contextMenu(cardElement('a'), { clientX: 80, clientY: 80 });
          const cardDeleteItem = within(screen.getByTestId('card-context-menu')).getByRole(
            'menuitem',
            { name: /Delete Card/i },
          );
          cardDeleteItem.focus();
          fireEvent.keyDown(cardDeleteItem, { key: 'Backspace', code: 'Backspace' });
          fireEvent.keyDown(cardDeleteItem, { key: 'Delete', code: 'Delete' });
          expect(removeCard).not.toHaveBeenCalled();
          expect(ran).not.toHaveBeenCalled();
        } finally {
          stopObserving();
        }
      });
    });
  });

  describe('canvas keyboard zoom and View menu scoping (#217)', () => {
    function parseViewport(transform: string): { x: number; y: number; zoom: number } {
      const match = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)\s*scale\(([-\d.]+)\)/.exec(transform);
      if (!match) {
        throw new Error(`Unexpected viewport transform: ${transform}`);
      }
      return {
        x: Number(match[1]),
        y: Number(match[2]),
        zoom: Number(match[3]),
      };
    }

    it('routes ⌘+, ⌘−, ⌘0, and ⌘8 (keyboard and menu) to the canvas while focused, leaving the reader alone', () => {
      const readerZoomIn = vi.fn();
      const readerZoomOut = vi.fn();
      const readerActualSize = vi.fn();
      const readerZoomToFit = vi.fn();

      seed([node('a', 40, 40)], {});
      render(
        <>
          <div data-testid="fake-reader" tabIndex={-1}>
            Reader
          </div>
          <MindMapPane open />
        </>,
      );

      // Register reader commands AFTER MindMapPane mounted to mirror opening
      // or switching a reader tab while MindMap is already open.
      const unregisterReader = registerCommands(() => ({
        'view.zoomIn': { run: readerZoomIn, title: 'Bigger Text' },
        'view.zoomOut': { run: readerZoomOut, title: 'Smaller Text' },
        'view.actualSize': { run: readerActualSize, title: 'Actual Text Size' },
        'view.zoomToFit': { run: readerZoomToFit, title: 'Zoom to Fit' },
      }));

      try {
        const reader = screen.getByTestId('fake-reader');
        const cardA = cardElement('a');
        const pane = document.querySelector('.react-flow__pane') as HTMLElement;
        const section = screen.getByLabelText('MindMap canvas');

        // 1. Reader focused -> reader keeps zoom shortcuts and View menu titles.
        reader.focus();
        expect(commandState('view.zoomIn').title).toBe('Bigger Text');
        expect(commandState('view.zoomOut').title).toBe('Smaller Text');
        expect(commandState('view.actualSize').title).toBe('Actual Text Size');
        fireEvent.keyDown(reader, { key: '=', code: 'Equal', metaKey: true });
        expect(readerZoomIn).toHaveBeenCalledTimes(1);
        expect(parseViewport(viewportTransform()).zoom).toBeCloseTo(1, 5);

        // 2. Card focused -> View menu titles switch to canvas and ⌘+/⌘−/⌘0 zoom the canvas.
        cardA.focus();
        expect(commandState('view.zoomIn')).toMatchObject({ enabled: true, title: 'Zoom In' });
        expect(commandState('view.zoomOut')).toMatchObject({ enabled: true, title: 'Zoom Out' });
        expect(commandState('view.actualSize')).toMatchObject({
          enabled: true,
          title: 'Actual Size',
        });
        expect(commandState('view.zoomToFit')).toMatchObject({
          enabled: true,
          title: 'Zoom to Fit',
        });

        fireEvent.keyDown(cardA, { key: '=', code: 'Equal', metaKey: true });
        const afterZoomIn = parseViewport(viewportTransform()).zoom;
        expect(afterZoomIn).toBeGreaterThan(1.1);
        expect(readerZoomIn).toHaveBeenCalledTimes(1);

        fireEvent.keyDown(cardA, { key: '-', code: 'Minus', metaKey: true });
        const afterZoomOut = parseViewport(viewportTransform()).zoom;
        expect(afterZoomOut).toBeCloseTo(1, 3);
        expect(readerZoomOut).not.toHaveBeenCalled();

        // Zoom in via native menu while focused on card, then reset via ⌘0.
        forgetRecentCommandRuns();
        expect(runCommand('view.zoomIn', 'menu')).toBe(true);
        expect(parseViewport(viewportTransform()).zoom).toBeGreaterThan(1.1);
        expect(readerZoomIn).toHaveBeenCalledTimes(1);

        fireEvent.keyDown(cardA, { key: '0', code: 'Digit0', metaKey: true });
        expect(parseViewport(viewportTransform()).zoom).toBeCloseTo(1, 5);
        expect(readerActualSize).not.toHaveBeenCalled();

        // 3. Clicking empty canvas keeps focus on the canvas section so ⌘+ still zooms it.
        forgetRecentCommandRuns();
        fireEvent.click(pane);
        expect(document.activeElement).toBe(section);
        expect(commandState('view.zoomIn').title).toBe('Zoom In');
        fireEvent.keyDown(section, { key: '=', code: 'Equal', metaKey: true });
        expect(parseViewport(viewportTransform()).zoom).toBeGreaterThan(1.1);
        expect(readerZoomIn).toHaveBeenCalledTimes(1);

        // ⌘8 runs canvas Fit View without calling the reader's Fit Page.
        fireEvent.keyDown(section, { key: '8', code: 'Digit8', metaKey: true });
        expect(readerZoomToFit).not.toHaveBeenCalled();

        // 4. Returning focus to the reader restores reader zoom shortcuts & titles.
        reader.focus();
        expect(commandState('view.zoomIn').title).toBe('Bigger Text');
        fireEvent.keyDown(reader, { key: '-', code: 'Minus', metaKey: true });
        expect(readerZoomOut).toHaveBeenCalledTimes(1);
      } finally {
        unregisterReader();
      }
    });

    it('yields zoom commands back to the reader when MindMap is collapsed', () => {
      const readerZoomIn = vi.fn();
      seed([node('a', 40, 40)], {});
      const unregisterReader = registerCommands(() => ({
        'view.zoomIn': { run: readerZoomIn, title: 'Bigger Text' },
      }));
      try {
        render(<MindMapPane open={false} />);
        const section = screen.getByLabelText('MindMap canvas');
        section.focus();
        expect(commandState('view.zoomIn').title).toBe('Bigger Text');
        fireEvent.keyDown(section, { key: '=', code: 'Equal', metaKey: true });
        expect(readerZoomIn).toHaveBeenCalledTimes(1);
      } finally {
        unregisterReader();
      }
    });
  });

  describe('scroll panning and pinch zoom (#199)', () => {
    function parseViewport(transform: string): { x: number; y: number; zoom: number } {
      const match = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)\s*scale\(([-\d.]+)\)/.exec(transform);
      if (!match) {
        throw new Error(`Unexpected viewport transform: ${transform}`);
      }
      return {
        x: Number(match[1]),
        y: Number(match[2]),
        zoom: Number(match[3]),
      };
    }

    it('configures React Flow for free scroll panning with wheel zoom off and pinch zoom on', () => {
      expect(MINDMAP_VIEWPORT_PROPS).toMatchObject({
        panOnScroll: true,
        panOnScrollMode: PanOnScrollMode.Free,
        zoomOnScroll: false,
        zoomOnPinch: true,
        zoomOnDoubleClick: false,
      });
    });

    it('pans vertically, horizontally, diagonally, and with Shift+wheel without losing existing deltaX or zooming', () => {
      const uaSpy = vi
        .spyOn(navigator, 'userAgent', 'get')
        .mockReturnValue(
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
        );
      try {
        seed([node('a', 40, 40)], {});
        render(<MindMapPane open />);

        const pane = document.querySelector('.react-flow__pane') as HTMLElement;
        expect(parseViewport(viewportTransform())).toEqual({ x: 0, y: 0, zoom: 1 });

        // Vertical two-finger scroll pans Y and never changes scale.
        fireEvent.wheel(pane, { deltaX: 0, deltaY: 60, clientX: 300, clientY: 200 });
        const afterVertical = parseViewport(viewportTransform());
        expect(afterVertical.y).toBeLessThan(0);
        expect(afterVertical.x).toBe(0);
        expect(afterVertical.zoom).toBe(1);

        // Horizontal two-finger scroll pans X and never changes scale.
        fireEvent.wheel(pane, { deltaX: 40, deltaY: 0, clientX: 300, clientY: 200 });
        const afterHorizontal = parseViewport(viewportTransform());
        expect(afterHorizontal.x).toBeLessThan(0);
        expect(afterHorizontal.y).toBeCloseTo(afterVertical.y, 5);
        expect(afterHorizontal.zoom).toBe(1);

        // Plain diagonal scroll (no Shift) moves both X and Y without zooming.
        fireEvent.wheel(pane, { deltaX: 40, deltaY: 60, clientX: 300, clientY: 200 });
        const afterDiagonal = parseViewport(viewportTransform());
        expect(afterDiagonal.x).toBeCloseTo(afterHorizontal.x - 20, 5);
        expect(afterDiagonal.y).toBeCloseTo(afterHorizontal.y - 30, 5);
        expect(afterDiagonal.zoom).toBe(1);

        // On non-macOS, Shift+wheel with (70, 0), (70, 20), and (0, 70) must each
        // pan X by -35px (at 0.5 speed), preserving Y and scale without React Flow
        // overwriting an existing deltaX with deltaY.
        let prev = afterDiagonal;
        for (const [deltaX, deltaY] of [
          [70, 0],
          [70, 20],
          [0, 70],
        ] as const) {
          fireEvent.wheel(pane, {
            deltaX,
            deltaY,
            shiftKey: true,
            clientX: 300,
            clientY: 200,
          });
          const next = parseViewport(viewportTransform());
          expect(next.x).toBeCloseTo(prev.x - 35, 5);
          expect(next.y).toBeCloseTo(prev.y, 5);
          expect(next.zoom).toBe(1);
          prev = next;
        }
      } finally {
        uaSpy.mockRestore();
      }
    });

    it('zooms around the pointer on Ctrl+wheel, ⌘+wheel, and WebKit gesture pinch without double-zooming', () => {
      seed([node('a', 40, 40)], {});
      render(<MindMapPane open />);

      const pane = document.querySelector('.react-flow__pane') as HTMLElement;
      const renderer = document.querySelector('.react-flow__renderer') as HTMLElement;

      // 1. Ctrl+wheel (Chromium pinch / mouse Ctrl+wheel) zooms.
      fireEvent.wheel(pane, { deltaY: -20, ctrlKey: true, clientX: 250, clientY: 180 });
      const afterCtrlWheel = parseViewport(viewportTransform());
      expect(afterCtrlWheel.zoom).toBeGreaterThan(1);

      // 2. ⌘+wheel zooms around pointer, keeping the flow point beneath (300, 200) fixed.
      const beforeMeta = parseViewport(viewportTransform());
      const metaPointer = { x: 300, y: 200 };
      const metaFlowPoint = {
        x: (metaPointer.x - beforeMeta.x) / beforeMeta.zoom,
        y: (metaPointer.y - beforeMeta.y) / beforeMeta.zoom,
      };
      fireEvent.wheel(pane, {
        deltaY: -40,
        metaKey: true,
        clientX: metaPointer.x,
        clientY: metaPointer.y,
      });
      const afterMeta = parseViewport(viewportTransform());
      expect(afterMeta.zoom).toBeGreaterThan(beforeMeta.zoom);
      expect(afterMeta.x + metaFlowPoint.x * afterMeta.zoom).toBeCloseTo(metaPointer.x, 3);
      expect(afterMeta.y + metaFlowPoint.y * afterMeta.zoom).toBeCloseTo(metaPointer.y, 3);

      // 3. WebKit gesturestart / gesturechange / gestureend zooms around pointer,
      // prevents default, and suppresses duplicate ctrl+wheel events mid-gesture.
      const beforeGesture = parseViewport(viewportTransform());
      const pinchPointer = { x: 240, y: 160 };
      const pinchFlowPoint = {
        x: (pinchPointer.x - beforeGesture.x) / beforeGesture.zoom,
        y: (pinchPointer.y - beforeGesture.y) / beforeGesture.zoom,
      };
      const makeGesture = (type: string, scale: number) => {
        const event = new UIEvent(type, { bubbles: true, cancelable: true });
        Object.defineProperties(event, {
          scale: { value: scale },
          clientX: { value: pinchPointer.x },
          clientY: { value: pinchPointer.y },
        });
        return event;
      };

      const startEvent = makeGesture('gesturestart', 1);
      renderer.dispatchEvent(startEvent);
      expect(startEvent.defaultPrevented).toBe(true);

      const changeEvent = makeGesture('gesturechange', 1.25);
      renderer.dispatchEvent(changeEvent);
      expect(changeEvent.defaultPrevented).toBe(true);
      const afterGestureChange = parseViewport(viewportTransform());
      expect(afterGestureChange.zoom).toBeCloseTo(Math.min(2.5, beforeGesture.zoom * 1.25), 4);
      expect(afterGestureChange.x + pinchFlowPoint.x * afterGestureChange.zoom).toBeCloseTo(
        pinchPointer.x,
        3,
      );
      expect(afterGestureChange.y + pinchFlowPoint.y * afterGestureChange.zoom).toBeCloseTo(
        pinchPointer.y,
        3,
      );

      // A synthetic ctrl+wheel while the WebKit gesture is active is swallowed.
      const dupWheel = new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: -40,
        clientX: pinchPointer.x,
        clientY: pinchPointer.y,
      });
      pane.dispatchEvent(dupWheel);
      expect(dupWheel.defaultPrevented).toBe(true);
      expect(parseViewport(viewportTransform()).zoom).toBeCloseTo(afterGestureChange.zoom, 5);

      const endEvent = makeGesture('gestureend', 1.25);
      renderer.dispatchEvent(endEvent);
      expect(endEvent.defaultPrevented).toBe(true);
    });

    it('leaves scrolling inside the LinkCardPicker list to the list rather than panning the canvas', () => {
      seed([node('a', 40, 40), node('b', 340, 40), node('c', 640, 40)], { selectedNodeId: 'a' });
      render(<MindMapPane open />);

      act(() => {
        expect(runCommand('edit.linkCard', 'menu')).toBe(true);
      });
      const picker = screen.getByTestId('link-card-picker');
      const listbox = within(picker).getByRole('listbox', { name: 'Cards' });
      const before = viewportTransform();

      const wheel = new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        deltaY: 80,
        clientX: 400,
        clientY: 120,
      });
      listbox.dispatchEvent(wheel);

      expect(wheel.defaultPrevented).toBe(false);
      expect(viewportTransform()).toBe(before);
    });
  });
});
