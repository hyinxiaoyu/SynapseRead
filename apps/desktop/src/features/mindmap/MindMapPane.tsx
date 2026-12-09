import '@xyflow/react/dist/style.css';

import {
  Background,
  type Connection,
  Controls,
  type Edge,
  type EdgeChange,
  MiniMap,
  type NodeChange,
  PanOnScrollMode,
  ReactFlow,
  useReactFlow,
  useStore,
} from '@xyflow/react';
import { Copy, Link2, Pencil, Plus, Trash2, Waypoints } from 'lucide-react';
import {
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { Button } from '@/components/ui/button';
import { copyTextToClipboard, formatCardMarkdown } from '@/lib/markdownExport';
import { commandDefinition, commandTooltip, formatShortcut } from '@/features/commands/commands';
import { ESCAPE_LAYER, useEscapeLayer } from '@/features/commands/escape';
import { isEditableShortcutTarget, runCommand, useCommands } from '@/features/commands/registry';
import { cardAriaLabel, edgeAriaLabel, mindMapAriaLabelConfig } from '@/features/mindmap/a11y';
import { type CardFlowNode, type CardLinkRole, CardNode } from '@/features/mindmap/CardNode';
import { type LinkCandidate, LinkCardPicker } from '@/features/mindmap/LinkCardPicker';
import { MindMapEdge } from '@/features/mindmap/MindMapEdge';
import type { NodeSize } from '@/features/mindmap/placement';
import {
  MIN_REVEAL_ZOOM,
  prefersReducedMotion,
  REVEAL_DURATION_MS,
  viewportRevealing,
} from '@/features/mindmap/reveal';
import { useCanvasGestures } from '@/features/mindmap/useCanvasGestures';
import { registerBeforeCloseFlush } from '@/lib/flushBeforeClose';
import { formatCardSource } from '@/lib/sourceAttribution';
import {
  isAnnotationNeedsReview,
  selectCardsNeedingReviewCount,
  selectLatestUndoableDeletion,
  selectLatestUndoableDeletionKind,
  useStudySyncStore,
} from '@/stores/useStudySyncStore';

const NODE_TYPES = { card: CardNode };
const EDGE_TYPES = { mindmap: MindMapEdge };
type Measured = NonNullable<CardFlowNode['measured']>;
/** A card's size until React Flow has measured it: `w-60`, about three lines tall. */
const UNMEASURED_CARD = { width: 240, height: 96 };
/** Coalesces rapid arrow-key nudges into one layout write (#182). */
export const KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS = 300;
/**
 * React Flow viewport navigation props (#199): two-finger scroll pans freely in
 * any direction without zooming, while pinch (and Ctrl/⌘+wheel) zooms around the
 * pointer.
 */
export const MINDMAP_VIEWPORT_PROPS = {
  panOnScroll: true,
  panOnScrollMode: PanOnScrollMode.Free,
  zoomOnScroll: false,
  zoomOnPinch: true,
  zoomOnDoubleClick: false,
  zoomActivationKeyCode: null,
} as const;

type CanvasMenuState =
  | { kind: 'card'; nodeId: string; x: number; y: number }
  | { kind: 'edge'; edgeId: string; x: number; y: number }
  | { kind: 'pane'; x: number; y: number; flowX: number; flowY: number };

interface ActiveDrag {
  origin: { posX: number; posY: number };
  kind: 'mouse' | 'touch';
  touchIds: ReadonlySet<number>;
}

function changedTouchIds(event: unknown): Set<number> {
  const ids = new Set<number>();
  if (typeof event !== 'object' || event === null) return ids;
  const candidate = event as {
    changedTouches?: ArrayLike<{ identifier: number }>;
  };
  const list = candidate.changedTouches;
  if (!list) return ids;
  for (let i = 0; i < list.length; i += 1) {
    const touch = list[i];
    if (touch !== undefined) ids.add(touch.identifier);
  }
  return ids;
}

function isTouchDragEvent(event: unknown): boolean {
  if (typeof event !== 'object' || event === null) return false;
  const type = (event as { type?: unknown }).type;
  return typeof type === 'string' && type.startsWith('touch');
}

function isCancelDragEvent(event: unknown): boolean {
  if (typeof event !== 'object' || event === null) return false;
  const type = (event as { type?: unknown }).type;
  return type === 'touchcancel' || type === 'pointercancel';
}

function focusedCanvasNodeId(container: HTMLElement | null): string | null {
  if (!container) return null;
  const active = document.activeElement;
  if (!(active instanceof Element) || !container.contains(active)) return null;
  return active.closest<HTMLElement>('.react-flow__node[data-id]')?.dataset.id ?? null;
}

const LINK_DELETE_EXCLUDED_CONTROLS =
  '.react-flow__controls, .react-flow__panel, .react-flow__minimap, button, a[href], [role="button"], [role="menu"], [role="listbox"], [role="combobox"]';

function resolveLinkDeleteScope(container: HTMLElement | null): Element | null {
  if (!container) return null;
  const active = document.activeElement;
  if (
    active instanceof Element &&
    container.contains(active) &&
    active.closest(LINK_DELETE_EXCLUDED_CONTROLS) !== null
  ) {
    return null;
  }
  return container.querySelector('.react-flow__renderer');
}

function isFocusedCanvasEdge(container: HTMLElement | null): boolean {
  if (!container) return false;
  const active = document.activeElement;
  if (!(active instanceof Element) || !container.contains(active)) return false;
  return active.closest('.react-flow__edge') !== null;
}

/**
 * The store owns graph state; React Flow is a controlled view of it. Measured
 * sizes, edge selection, and the card context menu are purely presentational,
 * so they stay local.
 *
 * `open` is whether the pane is showing: a collapsed pane stays mounted, and a
 * card it is asked to reveal waits until it opens.
 */
export function MindMapPane({
  open,
  inspectorOpen = false,
}: {
  open: boolean;
  inspectorOpen?: boolean;
}) {
  const notebook = useStudySyncStore((state) => state.notebook);
  const nodes = useStudySyncStore((state) => state.nodes);
  const cards = useStudySyncStore((state) => state.cards);
  const edges = useStudySyncStore((state) => state.edges);
  const annotations = useStudySyncStore((state) => state.annotations);
  const documents = useStudySyncStore((state) => state.documents);
  const selectedNodeId = useStudySyncStore((state) => state.selectedNodeId);
  const latestUndoableKind = useStudySyncStore(selectLatestUndoableDeletionKind);
  const initialViewport = useStudySyncStore((state) => state.notebook?.viewport);
  const createOwnCard = useStudySyncStore((state) => state.createOwnCard);
  const selectNode = useStudySyncStore((state) => state.selectNode);
  const setSelectedNode = useStudySyncStore((state) => state.setSelectedNode);
  const setNestingTarget = useStudySyncStore((state) => state.setNestingTarget);
  const inspectNode = useStudySyncStore((state) => state.inspectNode);
  const reportNodeSizes = useStudySyncStore((state) => state.reportNodeSizes);
  const jumpToNode = useStudySyncStore((state) => state.jumpToNode);
  const removeCard = useStudySyncStore((state) => state.removeCard);
  const undoRemoveCard = useStudySyncStore((state) => state.undoRemoveCard);
  const dragNode = useStudySyncStore((state) => state.dragNode);
  const commitNodeLayout = useStudySyncStore((state) => state.commitNodeLayout);
  const connectNodes = useStudySyncStore((state) => state.connectNodes);
  const removeEdge = useStudySyncStore((state) => state.removeEdge);
  const undoRemoveEdge = useStudySyncStore((state) => state.undoRemoveEdge);
  const saveViewport = useStudySyncStore((state) => state.saveViewport);

  const rawId = useId();
  const markerPrefix = useMemo(
    () => `mindmap-arrow-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`,
    [rawId],
  );
  const sectionRef = useRef<HTMLElement>(null);
  const screenToFlowRef = useRef<
    ((position: { x: number; y: number }) => { x: number; y: number }) | null
  >(null);
  const clickSequenceRef = useRef<{
    nodeId: string;
    previousTarget: string | null;
    expectedNonce: number;
  } | null>(null);
  const [measured, setMeasured] = useState<Record<string, Measured>>({});
  const [selectedEdgeIds, setSelectedEdgeIds] = useState<ReadonlySet<string>>(new Set());
  const [prevOpen, setPrevOpen] = useState(open);
  const [prevSelectedNodeId, setPrevSelectedNodeId] = useState(selectedNodeId);
  const [prevEdges, setPrevEdges] = useState(edges);

  // Clear edge selection when MindMap collapses, when a card is selected, or when
  // a selected edge disappears (e.g. its card was deleted) so Backspace/Delete
  // never acts on a hidden link and Undo never resurrects a stale selection (#221).
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (!open && selectedEdgeIds.size > 0) {
      setSelectedEdgeIds(new Set());
    }
  }
  if (selectedNodeId !== prevSelectedNodeId) {
    setPrevSelectedNodeId(selectedNodeId);
    if (selectedNodeId !== null && selectedEdgeIds.size > 0) {
      setSelectedEdgeIds(new Set());
    }
  }
  if (edges !== prevEdges) {
    setPrevEdges(edges);
    if (selectedEdgeIds.size > 0) {
      const existingIds = new Set(edges.map((edge) => edge.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of selectedEdgeIds) {
        if (existingIds.has(id)) next.add(id);
        else changed = true;
      }
      if (changed) {
        setSelectedEdgeIds(next);
      }
    }
  }

  const selectedEdgeIdsRef = useRef<ReadonlySet<string>>(selectedEdgeIds);
  useLayoutEffect(() => {
    selectedEdgeIdsRef.current = selectedEdgeIds;
  }, [selectedEdgeIds]);
  const clearSelectedEdges = useCallback(() => {
    selectedEdgeIdsRef.current = new Set();
    setSelectedEdgeIds((current) => (current.size === 0 ? current : new Set()));
  }, []);
  const [focusedNodeId, setFocusedNodeId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<CanvasMenuState | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<{
    kind: 'copied' | 'failed';
    message: string;
  } | null>(null);
  const copyFeedbackTimerRef = useRef<number | null>(null);
  const copyRequestIdRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyFeedbackTimerRef.current !== null) {
        window.clearTimeout(copyFeedbackTimerRef.current);
      }
    };
  }, []);

  const handleCopyCardMarkdown = useCallback(async (markdown: string) => {
    const requestId = ++copyRequestIdRef.current;
    const ok = await copyTextToClipboard(markdown);
    if (!mountedRef.current || requestId !== copyRequestIdRef.current) return;
    setCopyFeedback(
      ok
        ? { kind: 'copied', message: 'Copied card as Markdown' }
        : { kind: 'failed', message: 'Could not copy to clipboard' },
    );
    if (copyFeedbackTimerRef.current !== null) {
      window.clearTimeout(copyFeedbackTimerRef.current);
    }
    copyFeedbackTimerRef.current = window.setTimeout(
      () => {
        copyFeedbackTimerRef.current = null;
        if (mountedRef.current && requestId === copyRequestIdRef.current) {
          setCopyFeedback(null);
        }
      },
      ok ? 1800 : 3000,
    );
  }, []);
  const [linkingSourceNodeId, setLinkingSourceNodeId] = useState<string | null>(null);

  const pendingLayoutsRef = useRef<Map<string, { posX: number; posY: number }>>(new Map());
  const activeDragsRef = useRef<Map<string, ActiveDrag>>(new Map());
  const layoutTimerRef = useRef<number | null>(null);
  const inFlightLayoutRef = useRef<Promise<void> | null>(null);

  const clearLayoutTimer = useCallback(() => {
    if (layoutTimerRef.current !== null) {
      window.clearTimeout(layoutTimerRef.current);
      layoutTimerRef.current = null;
    }
  }, []);

  const hasNonDraggingPendingLayout = useCallback(() => {
    for (const id of pendingLayoutsRef.current.keys()) {
      if (!activeDragsRef.current.has(id)) return true;
    }
    return false;
  }, []);

  const trackLayoutWrite = useCallback((work: () => Promise<void>): Promise<void> => {
    const previous = inFlightLayoutRef.current ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(work)
      .finally(() => {
        if (inFlightLayoutRef.current === next) {
          inFlightLayoutRef.current = null;
        }
      });
    inFlightLayoutRef.current = next;
    return next;
  }, []);

  const flushPendingLayouts = useCallback(
    ({ includeDragging = false }: { includeDragging?: boolean } = {}): Promise<void> => {
      const entries: Array<[string, { posX: number; posY: number }]> = [];
      for (const [id, position] of pendingLayoutsRef.current) {
        if (includeDragging || !activeDragsRef.current.has(id)) {
          entries.push([id, position]);
          pendingLayoutsRef.current.delete(id);
        }
      }
      if (!hasNonDraggingPendingLayout()) {
        clearLayoutTimer();
      }
      if (entries.length === 0) {
        return inFlightLayoutRef.current ?? Promise.resolve();
      }
      return trackLayoutWrite(async () => {
        for (const [id, position] of entries) {
          if (!useStudySyncStore.getState().nodes.some((candidate) => candidate.id === id)) {
            continue;
          }
          await commitNodeLayout(id, position);
        }
      });
    },
    [clearLayoutTimer, commitNodeLayout, hasNonDraggingPendingLayout, trackLayoutWrite],
  );

  const flushPendingLayoutsRef = useRef(flushPendingLayouts);
  useEffect(() => {
    flushPendingLayoutsRef.current = flushPendingLayouts;
  }, [flushPendingLayouts]);

  const scheduleLayoutTimer = useCallback(() => {
    clearLayoutTimer();
    if (!hasNonDraggingPendingLayout()) return;
    layoutTimerRef.current = window.setTimeout(() => {
      layoutTimerRef.current = null;
      void flushPendingLayoutsRef.current({ includeDragging: false });
    }, KEYBOARD_MOVE_COMMIT_DEBOUNCE_MS);
  }, [clearLayoutTimer, hasNonDraggingPendingLayout]);

  const scheduleLayoutCommit = useCallback(
    (nodeId: string, position: { posX: number; posY: number }) => {
      pendingLayoutsRef.current.set(nodeId, position);
      scheduleLayoutTimer();
    },
    [scheduleLayoutTimer],
  );

  const isAnyNodeDragging = useCallback(() => {
    if (activeDragsRef.current.size === 0) return false;
    const currentNodes = useStudySyncStore.getState().nodes;
    for (const id of [...activeDragsRef.current.keys()]) {
      if (!currentNodes.some((candidate) => candidate.id === id)) {
        activeDragsRef.current.delete(id);
      }
    }
    return activeDragsRef.current.size > 0;
  }, []);

  const markNodeDragging = useCallback(
    (
      nodeId: string,
      origin: { posX: number; posY: number },
      kind: 'mouse' | 'touch' = 'mouse',
      touchIds?: ReadonlySet<number>,
    ) => {
      if (!activeDragsRef.current.has(nodeId)) {
        activeDragsRef.current.set(nodeId, {
          origin,
          kind,
          touchIds: touchIds ?? new Set<number>(),
        });
      }
      if (!hasNonDraggingPendingLayout()) {
        clearLayoutTimer();
      }
    },
    [clearLayoutTimer, hasNonDraggingPendingLayout],
  );

  const cancelNodeDrag = useCallback(
    (nodeId: string, expectedDrag?: ActiveDrag) => {
      const active = activeDragsRef.current.get(nodeId);
      if (!active) return;
      if (expectedDrag !== undefined && active !== expectedDrag) return;
      activeDragsRef.current.delete(nodeId);
      // Restore the pre-drag position on screen so a cancelled drag never leaves
      // uncommitted mid-drag coordinates visible or persisted (#182).
      dragNode(nodeId, active.origin.posX, active.origin.posY);
      // Re-arm debounce for any preserved pre-drag keyboard move; if none exists,
      // no layout write is scheduled.
      scheduleLayoutTimer();
    },
    [dragNode, scheduleLayoutTimer],
  );

  const settleNodeDrag = useCallback(
    (nodeId: string, finalPosition: { posX: number; posY: number }) => {
      activeDragsRef.current.delete(nodeId);
      // The completed drag supersedes any unsaved keyboard-move snapshot for this node.
      pendingLayoutsRef.current.delete(nodeId);
      if (!hasNonDraggingPendingLayout()) {
        clearLayoutTimer();
      }
      void trackLayoutWrite(() => commitNodeLayout(nodeId, finalPosition));
    },
    [clearLayoutTimer, commitNodeLayout, hasNonDraggingPendingLayout, trackLayoutWrite],
  );

  const cancelNodeDragRef = useRef(cancelNodeDrag);
  useEffect(() => {
    cancelNodeDragRef.current = cancelNodeDrag;
  }, [cancelNodeDrag]);

  // Flush any pending arrow-key move before tab hide, unmount, or native quit (#182).
  useEffect(() => {
    const flushAll = async () => {
      while (pendingLayoutsRef.current.size > 0 || inFlightLayoutRef.current !== null) {
        await flushPendingLayoutsRef.current({ includeDragging: true });
      }
    };
    const onPageHide = () => {
      void flushAll();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        void flushAll();
      }
    };
    const onTouchGestureEnded = (event: TouchEvent) => {
      if (activeDragsRef.current.size === 0) return;
      // Only `changedTouches` lists the touch points that actually ended or were
      // cancelled; `touches` holds points that are still active on screen (#182).
      const endedIds = changedTouchIds(event);
      if (endedIds.size === 0) return;
      const matchingDrags: Array<[string, ActiveDrag]> = [];
      for (const [id, active] of activeDragsRef.current) {
        if (active.kind !== 'touch') continue;
        for (const touchId of endedIds) {
          if (active.touchIds.has(touchId)) {
            matchingDrags.push([id, active]);
            break;
          }
        }
      }
      if (matchingDrags.length === 0) return;
      // Defer to the next macrotask (not a microtask, which browsers drain between
      // capture and target listeners of the same native event) so `XYDrag.on('end')`
      // finishes both `updateNodePositions(dragItems, false)` and `onNodeDragStop`
      // first. Guarding with the matched `ActiveDrag` instance ensures a stale
      // callback can never cancel a newer drag on the same card.
      const timer = window.setTimeout(() => {
        cancelFallbackTimers.delete(timer);
        for (const [id, expectedDrag] of matchingDrags) {
          cancelNodeDragRef.current(id, expectedDrag);
        }
      }, 0);
      cancelFallbackTimers.add(timer);
    };
    const cancelFallbackTimers = new Set<number>();
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('touchcancel', onTouchGestureEnded, true);
    window.addEventListener('touchend', onTouchGestureEnded, true);
    document.addEventListener('visibilitychange', onVisibilityChange);
    const unregisterFlush = registerBeforeCloseFlush({
      isDirty: () => pendingLayoutsRef.current.size > 0 || inFlightLayoutRef.current !== null,
      flush: flushAll,
    });
    return () => {
      for (const timer of cancelFallbackTimers) {
        window.clearTimeout(timer);
      }
      cancelFallbackTimers.clear();
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('touchcancel', onTouchGestureEnded, true);
      window.removeEventListener('touchend', onTouchGestureEnded, true);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      unregisterFlush();
      void flushAll();
    };
  }, []);

  const closeContextMenu = useCallback(() => setContextMenu(null), []);

  const handleSectionFocus = useCallback((event: ReactFocusEvent<HTMLElement>) => {
    const nodeElement = event.target.closest<HTMLElement>('.react-flow__node[data-id]');
    setFocusedNodeId(nodeElement?.dataset.id ?? null);
  }, []);

  const handleSectionBlur = useCallback((event: ReactFocusEvent<HTMLElement>) => {
    const next = event.relatedTarget;
    if (next instanceof Element && sectionRef.current?.contains(next)) {
      const nodeElement = next.closest<HTMLElement>('.react-flow__node[data-id]');
      setFocusedNodeId(nodeElement?.dataset.id ?? null);
    } else {
      setFocusedNodeId(null);
    }
  }, []);

  const ariaLabelConfig = useMemo(() => mindMapAriaLabelConfig(), []);
  const cardById = useMemo(() => new Map(cards.map((card) => [card.id, card])), [cards]);
  const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);

  const cardsNeedingReviewCount = useStudySyncStore((state) =>
    selectCardsNeedingReviewCount(
      state.cards,
      state.annotations,
      state.documents,
      state.anchorVerificationByDocumentId,
    ),
  );
  const activeLinkingSourceNode = useMemo(
    () => (open && linkingSourceNodeId ? (nodeById.get(linkingSourceNodeId) ?? null) : null),
    [open, linkingSourceNodeId, nodeById],
  );
  const linkingLinkedIds = useMemo(() => {
    if (!activeLinkingSourceNode) return new Set<string>();
    return new Set(
      edges
        .filter((edge) => edge.sourceNodeId === activeLinkingSourceNode.id)
        .map((edge) => edge.targetNodeId),
    );
  }, [activeLinkingSourceNode, edges]);
  const linkCandidates = useMemo<LinkCandidate[]>(() => {
    if (!activeLinkingSourceNode) return [];
    const candidates: LinkCandidate[] = [];
    for (const candidate of nodes) {
      if (candidate.id === activeLinkingSourceNode.id) continue;
      const candidateCard = cardById.get(candidate.cardId);
      candidates.push({
        nodeId: candidate.id,
        title: candidateCard?.title?.trim() || 'Untitled card',
        sourceLabel: candidateCard ? formatCardSource(candidateCard, annotations, documents) : null,
        alreadyLinked: linkingLinkedIds.has(candidate.id),
      });
    }
    return candidates.sort((a, b) => Number(a.alreadyLinked) - Number(b.alreadyLinked));
  }, [activeLinkingSourceNode, nodes, cardById, annotations, documents, linkingLinkedIds]);

  const focusNodeElement = useCallback((nodeId: string) => {
    const nodeElements = sectionRef.current?.querySelectorAll<HTMLElement>(
      '.react-flow__node[data-id]',
    );
    if (!nodeElements) return;
    for (const element of nodeElements) {
      if (element.dataset.id === nodeId) {
        element.focus();
        break;
      }
    }
  }, []);

  const cancelLinking = useCallback(
    (restoreFocus = false) => {
      const sourceId = linkingSourceNodeId;
      setLinkingSourceNodeId(null);
      if (restoreFocus && sourceId) {
        focusNodeElement(sourceId);
      }
    },
    [linkingSourceNodeId, focusNodeElement],
  );

  const completeLinking = useCallback(
    (targetNodeId: string, restoreFocus = false) => {
      const source = activeLinkingSourceNode;
      if (!source) return;
      if (targetNodeId === source.id || linkingLinkedIds.has(targetNodeId)) return;
      setLinkingSourceNodeId(null);
      void connectNodes(source.id, targetNodeId);
      if (restoreFocus) {
        focusNodeElement(source.id);
      }
    },
    [activeLinkingSourceNode, linkingLinkedIds, connectNodes, focusNodeElement],
  );

  const flowNodes = useMemo<CardFlowNode[]>(
    () =>
      nodes.map((node) => {
        const size = measured[node.id];
        const card = cardById.get(node.cardId);
        const parentNode = node.parentNodeId ? nodeById.get(node.parentNodeId) : undefined;
        const parentTitle = parentNode ? (cardById.get(parentNode.cardId)?.title ?? null) : null;
        const sourceLabel = card ? formatCardSource(card, annotations, documents) : null;
        let linkRole: CardLinkRole | undefined;
        if (activeLinkingSourceNode) {
          if (node.id === activeLinkingSourceNode.id) linkRole = 'source';
          else if (linkingLinkedIds.has(node.id)) linkRole = 'linked';
          else linkRole = 'candidate';
        }
        return {
          id: node.id,
          type: 'card',
          position: { x: node.posX, y: node.posY },
          data: {
            cardId: node.cardId,
            ...(linkRole !== undefined ? { linkRole } : {}),
          },
          selected: node.id === selectedNodeId,
          ariaLabel: cardAriaLabel({ card, parentTitle, sourceLabel }),
          // Card deletion routes through the command registry (`edit.deleteCard`) so
          // keyboard, context menu, Inspector, and native menu all share one path.
          deletable: false,
          ...(size ? { measured: size } : {}),
        };
      }),
    [
      nodes,
      measured,
      selectedNodeId,
      cardById,
      nodeById,
      annotations,
      documents,
      activeLinkingSourceNode,
      linkingLinkedIds,
    ],
  );

  const flowEdges = useMemo<Edge[]>(
    () =>
      edges.map((edge) => {
        const sourceNode = nodeById.get(edge.sourceNodeId);
        const targetNode = nodeById.get(edge.targetNodeId);
        const sourceTitle = sourceNode ? (cardById.get(sourceNode.cardId)?.title ?? null) : null;
        const targetTitle = targetNode ? (cardById.get(targetNode.cardId)?.title ?? null) : null;
        const isNesting = targetNode?.parentNodeId === edge.sourceNodeId;
        const isSelected = selectedEdgeIds.has(edge.id);
        return {
          id: edge.id,
          type: 'mindmap',
          source: edge.sourceNodeId,
          target: edge.targetNodeId,
          selected: isSelected,
          className: isNesting ? 'mindmap-edge--nesting' : 'mindmap-edge--cross',
          markerEnd: isSelected
            ? `${markerPrefix}-selected`
            : isNesting
              ? `${markerPrefix}-nesting`
              : `${markerPrefix}-cross`,
          ariaLabel: edgeAriaLabel({
            sourceTitle,
            targetTitle,
            isNesting,
            label: edge.label,
          }),
          ...(edge.label === null ? {} : { label: edge.label }),
        };
      }),
    [edges, selectedEdgeIds, nodeById, cardById, markerPrefix],
  );

  const handleSectionKeyDownCapture = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (
        (event.key === 'ArrowUp' ||
          event.key === 'ArrowDown' ||
          event.key === 'ArrowLeft' ||
          event.key === 'ArrowRight') &&
        isAnyNodeDragging()
      ) {
        if (event.target instanceof Element && event.target.closest('input, textarea, select')) {
          return;
        }
        // Ignore arrow nudges while a pointer drag is active so React Flow never moves
        // the dragged card, announces a bogus shift, or queues mid-drag coordinates (#182).
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.key !== ' ') return;
      if (!(event.target instanceof Element)) return;
      const nodeEl = event.target.closest<HTMLElement>('.react-flow__node[data-id]');
      if (!nodeEl || event.target.closest('button, a, input, textarea, select')) return;
      // Space deliberately selects the focused card as the nesting target, even when an
      // excerpt already selected it (React Flow skips `onNodesChange` for already-selected nodes).
      if (nodeEl.dataset.id) {
        clickSequenceRef.current = null;
        clearSelectedEdges();
        selectNode(nodeEl.dataset.id);
      }
    },
    [clearSelectedEdges, isAnyNodeDragging, selectNode],
  );

  const onNodesChange = useCallback(
    (changes: NodeChange<CardFlowNode>[]) => {
      const sizeUpdates: Record<string, NodeSize> = {};
      let hasSizeUpdate = false;
      for (const change of changes) {
        if (change.type === 'position' && change.position) {
          const existing = useStudySyncStore
            .getState()
            .nodes.find((candidate) => candidate.id === change.id);
          const moved =
            existing !== undefined &&
            (existing.posX !== change.position.x || existing.posY !== change.position.y);
          if (change.dragging === true) {
            markNodeDragging(
              change.id,
              existing
                ? { posX: existing.posX, posY: existing.posY }
                : { posX: change.position.x, posY: change.position.y },
            );
          }
          dragNode(change.id, change.position.x, change.position.y);
          if (change.dragging !== true && moved && !activeDragsRef.current.has(change.id)) {
            // Only non-drag moves (keyboard arrows) queue a debounced commit; active
            // pointer/touch drags are settled exclusively by `onNodeDragStop` or drag cancel.
            scheduleLayoutCommit(change.id, {
              posX: change.position.x,
              posY: change.position.y,
            });
          }
        } else if (change.type === 'dimensions' && change.dimensions) {
          const { dimensions, id } = change;
          setMeasured((current) => ({ ...current, [id]: dimensions }));
          if (dimensions.width > 0 && dimensions.height > 0) {
            sizeUpdates[id] = { width: dimensions.width, height: dimensions.height };
            hasSizeUpdate = true;
          }
        } else if (change.type === 'select') {
          // React Flow fires `select` changes on drag start, keyboard Enter, and internal
          // deselections; keep those visual-only so dragging or editing never alters the
          // nesting target (#127).
          if (change.selected) {
            clearSelectedEdges();
            setSelectedNode(change.id);
          } else if (useStudySyncStore.getState().selectedNodeId === change.id) {
            setSelectedNode(null);
          }
        }
      }
      if (hasSizeUpdate) {
        reportNodeSizes(sizeUpdates);
      }
    },
    [
      clearSelectedEdges,
      dragNode,
      markNodeDragging,
      reportNodeSizes,
      scheduleLayoutCommit,
      setSelectedNode,
    ],
  );

  const onEdgesChange = useCallback(
    (changes: EdgeChange[]) => {
      for (const change of changes) {
        if (change.type === 'select') {
          setSelectedEdgeIds((current) => {
            const next = new Set(current);
            if (change.selected) next.add(change.id);
            else next.delete(change.id);
            return next;
          });
        } else if (change.type === 'remove') {
          setSelectedEdgeIds((current) => {
            if (!current.has(change.id)) return current;
            const next = new Set(current);
            next.delete(change.id);
            return next;
          });
          void removeEdge(change.id);
        }
      }
    },
    [removeEdge],
  );

  const onConnect = useCallback(
    ({ source, target }: Connection) => void connectNodes(source, target),
    [connectNodes],
  );

  const selectedNode = useMemo(
    () => (selectedNodeId ? nodes.find((candidate) => candidate.id === selectedNodeId) : undefined),
    [nodes, selectedNodeId],
  );
  const activeFocusedNode = useMemo(
    () =>
      open && focusedNodeId ? nodes.find((candidate) => candidate.id === focusedNodeId) : undefined,
    [open, focusedNodeId, nodes],
  );
  const hasSelectedEdge = useMemo(
    () => edges.some((edge) => selectedEdgeIds.has(edge.id)),
    [edges, selectedEdgeIds],
  );
  const canUndoCard = latestUndoableKind === 'card';
  const canUndoEdge = latestUndoableKind === 'edge';

  // When keyboard focus rests on a canvas card, keyboard actions target that card
  // rather than a stale selection elsewhere; explicit Inspector and context-menu
  // actions move focus off the card and target `selectedNode` (#116).
  const resolveTargetNode = () => {
    const state = useStudySyncStore.getState();
    if (open) {
      const focusedId = focusedCanvasNodeId(sectionRef.current);
      if (focusedId) {
        const focused = state.nodes.find((candidate) => candidate.id === focusedId);
        if (focused) return focused;
      }
    }
    return state.selectedNodeId
      ? state.nodes.find((candidate) => candidate.id === state.selectedNodeId)
      : undefined;
  };

  // Bare Return and Backspace act on a card or link only when pressed on the
  // canvas; in the reader, sidebar, or toolbar they belong there, whatever card
  // an excerpt just selected (#123, #221). The context menu, Inspector, and Edit
  // menu still reach the selected card/link.
  const canvasKeyboardScope = () => (open ? sectionRef.current : null);
  // While keyboard focus sits on an unselected edge, Backspace/Delete must not
  // fall through to deleting a previously selected card.
  const cardDeleteKeyboardScope = () =>
    open && !isFocusedCanvasEdge(sectionRef.current) ? sectionRef.current : null;
  // Confine link Backspace/Delete to the React Flow canvas/edge surface so
  // canvas toolbar buttons (Zoom In, Fit View, etc.) and other controls never
  // accidentally delete a selected link (#221).
  const edgeDeleteKeyboardScope = () => (open ? resolveLinkDeleteScope(sectionRef.current) : null);

  useCommands({
    'edit.newCard': {
      run: () => {
        closeContextMenu();
        cancelLinking();
        void createOwnCard();
      },
      enabled: notebook !== null,
    },
    'edit.editCard': {
      run: () => {
        const target = resolveTargetNode();
        if (target) inspectNode(target.id);
      },
      enabled: open && (activeFocusedNode !== undefined || selectedNode !== undefined),
      keyboardScope: canvasKeyboardScope,
    },
    'edit.linkCard': {
      run: () => {
        const target = resolveTargetNode();
        if (target && useStudySyncStore.getState().nodes.length >= 2) {
          closeContextMenu();
          setLinkingSourceNodeId(target.id);
        }
      },
      enabled:
        open &&
        nodes.length >= 2 &&
        (activeFocusedNode !== undefined || selectedNode !== undefined),
    },
    'edit.deleteCard': {
      run: () => {
        const target = resolveTargetNode();
        if (target) {
          closeContextMenu();
          void removeCard(target.cardId);
        }
      },
      enabled:
        (open && activeFocusedNode !== undefined) ||
        ((open || inspectorOpen) && selectedNode !== undefined),
      keyboardScope: cardDeleteKeyboardScope,
    },
  });
  const activeEdgeMenu = useMemo(() => {
    if (!open || !contextMenu || contextMenu.kind !== 'edge') return null;
    const edge = edges.find((candidate) => candidate.id === contextMenu.edgeId);
    if (!edge) return null;
    return contextMenu;
  }, [open, contextMenu, edges]);

  // Route link deletion through the command registry with `edgeDeleteKeyboardScope`
  // instead of React Flow's document-level `deleteKeyCode`, so Backspace/Delete
  // never deletes a selected link from the reader, canvas controls, a collapsed
  // MindMap, or behind a modal dialog (#221). Inactive while the link context
  // menu owns `edit.deleteCard`, so moving focus to a card and back to the menu
  // cannot re-register this layer above the menu's handler.
  useCommands(
    {
      'edit.deleteCard': {
        run: () => {
          const selectedIds = selectedEdgeIdsRef.current;
          const targetIds = useStudySyncStore
            .getState()
            .edges.filter((edge) => selectedIds.has(edge.id))
            .map((edge) => edge.id);
          if (targetIds.length === 0) return;
          closeContextMenu();
          clearSelectedEdges();
          for (const edgeId of targetIds) {
            void removeEdge(edgeId);
          }
        },
        enabled: true,
        title: 'Delete Link',
        keyboardScope: edgeDeleteKeyboardScope,
      },
    },
    open && hasSelectedEdge && activeFocusedNode === undefined && activeEdgeMenu === null,
  );
  // Register Undo Delete Card / Undo Delete Link as active-gated layers so deleting
  // on the canvas always lands above an already-open reader tab's handler (#116, #183, #186).
  useCommands(
    {
      'edit.undoDelete': {
        run: () => {
          const latest = selectLatestUndoableDeletion(useStudySyncStore.getState());
          if (latest?.kind === 'card') {
            void undoRemoveCard(latest.opId > 0 ? latest.opId : undefined);
          }
        },
        enabled: true,
        title: 'Undo Delete Card',
      },
    },
    canUndoCard,
  );
  useCommands(
    {
      'edit.undoDelete': {
        run: () => {
          const latest = selectLatestUndoableDeletion(useStudySyncStore.getState());
          if (latest?.kind === 'edge') {
            void undoRemoveEdge(latest.opId > 0 ? latest.opId : undefined);
          }
        },
        enabled: true,
        title: 'Undo Delete Link',
      },
    },
    canUndoEdge,
  );

  const activeCardMenu = useMemo(() => {
    if (!open || !contextMenu || contextMenu.kind !== 'card') return null;
    const node = nodes.find((candidate) => candidate.id === contextMenu.nodeId);
    if (!node) return null;
    const card = cards.find((candidate) => candidate.id === node.cardId);
    if (!card) return null;
    return { ...contextMenu, card };
  }, [open, contextMenu, nodes, cards]);

  // While the link context menu is open, route `edit.deleteCard` for its
  // Delete Link item through the command registry using the menu's recorded
  // edgeId, keeping other menus and modal dialogs blocked (#221, ADR 0006).
  useCommands(
    {
      'edit.deleteCard': {
        run: () => {
          if (!activeEdgeMenu) return;
          const edgeId = activeEdgeMenu.edgeId;
          closeContextMenu();
          setSelectedEdgeIds((current) => {
            if (!current.has(edgeId)) return current;
            const next = new Set(current);
            next.delete(edgeId);
            selectedEdgeIdsRef.current = next;
            return next;
          });
          void removeEdge(edgeId);
        },
        enabled: true,
        title: 'Delete Link',
        keyboardScope: () =>
          sectionRef.current?.querySelector('[data-command-delete-link]') ?? null,
      },
    },
    activeEdgeMenu !== null,
  );

  const activePaneMenu =
    open && contextMenu?.kind === 'pane' && notebook !== null ? contextMenu : null;

  // Esc closes any open canvas context menu or linking picker before clearing canvas selection.
  useEscapeLayer(
    ESCAPE_LAYER.mindMapMenu,
    activeCardMenu || activeEdgeMenu || activePaneMenu || activeLinkingSourceNode
      ? () => {
          if (activeCardMenu || activeEdgeMenu || activePaneMenu) {
            closeContextMenu();
            return true;
          }
          if (activeLinkingSourceNode) {
            cancelLinking(true);
            return true;
          }
          return false;
        }
      : null,
  );

  // Esc on the canvas puts the selection away, and with it the nesting target.
  useEscapeLayer(
    ESCAPE_LAYER.mindMap,
    open
      ? (event) => {
          const { target } = event;
          if (!(target instanceof Node) || !sectionRef.current?.contains(target)) return false;
          if (isEditableShortcutTarget(target)) return false;
          const { selectedNodeId: selected, nestingTargetNodeId } = useStudySyncStore.getState();
          if (selected === null && nestingTargetNodeId === null && !hasSelectedEdge) return false;
          clickSequenceRef.current = null;
          if (hasSelectedEdge) clearSelectedEdges();
          if (selected !== null || nestingTargetNodeId !== null) selectNode(null);
          return true;
        }
      : null,
  );

  const focusCanvasSection = useCallback(() => {
    const section = sectionRef.current;
    if (!section || document.activeElement === section) return;
    section.focus({ preventScroll: true });
  }, []);

  const handleSectionMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (event.button !== 0 || !(event.target instanceof Element)) return;
      // Clicking or dragging empty canvas keeps keyboard focus inside the MindMap
      // section so canvas shortcuts (⌘+/−/0/8) reach it instead of the reader (#217).
      if (
        event.target.classList.contains('react-flow__pane') ||
        event.target.classList.contains('react-flow__renderer')
      ) {
        focusCanvasSection();
      }
    },
    [focusCanvasSection],
  );

  const handleSectionDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (!notebook) return;
      if (!(event.target instanceof Element)) return;
      if (!event.target.classList.contains('react-flow__pane')) return;
      closeContextMenu();
      if (activeLinkingSourceNode) {
        cancelLinking();
        return;
      }
      const flowPos = screenToFlowRef.current?.({
        x: event.clientX,
        y: event.clientY,
      });
      void createOwnCard(flowPos ? { position: { x: flowPos.x, y: flowPos.y } } : undefined);
    },
    [notebook, closeContextMenu, activeLinkingSourceNode, cancelLinking, createOwnCard],
  );

  const isEmpty = nodes.length === 0;

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      aria-label="MindMap canvas"
      className="relative h-full focus:outline-none"
      onMouseDown={handleSectionMouseDown}
      onFocus={handleSectionFocus}
      onBlur={handleSectionBlur}
      onKeyDownCapture={handleSectionKeyDownCapture}
      onDoubleClick={handleSectionDoubleClick}
    >
      <ReactFlow<CardFlowNode>
        colorMode="system"
        ariaLabelConfig={ariaLabelConfig}
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={NODE_TYPES}
        edgeTypes={EDGE_TYPES}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        {...MINDMAP_VIEWPORT_PROPS}
        // React Flow reports no change for a click on a card that is already
        // selected, as one an excerpt selected is; a plain click still chooses it.
        onNodeClick={(event, node) => {
          closeContextMenu();
          if (activeLinkingSourceNode) {
            completeLinking(node.id);
            return;
          }
          if (hasSelectedEdge) clearSelectedEdges();
          // Only the start of a browser click sequence (`detail === 1`, or synthetic `0`)
          // sets the nesting target. Capture the prior target and mutation nonce so the
          // paired `dblclick` rolls back only this sequence, with no fixed timeout (#127).
          if (event.detail <= 1) {
            const previousTarget = useStudySyncStore.getState().nestingTargetNodeId;
            selectNode(node.id);
            clickSequenceRef.current = {
              nodeId: node.id,
              previousTarget,
              expectedNonce: useStudySyncStore.getState().nestingTargetNonce,
            };
          }
        }}
        // Double-clicking a card opens it for editing in the Inspector without making
        // it the nesting target (#127). Only roll back the `detail === 1` click that
        // started this exact sequence, and skip rollback if an explicit target change
        // (Esc, Space, reader clear, etc.) happened in between.
        onNodeDoubleClick={(_event, node) => {
          closeContextMenu();
          if (activeLinkingSourceNode) return;
          const sequence = clickSequenceRef.current;
          clickSequenceRef.current = null;
          if (
            sequence &&
            sequence.nodeId === node.id &&
            useStudySyncStore.getState().nestingTargetNonce === sequence.expectedNonce
          ) {
            setNestingTarget(sequence.previousTarget);
          }
          inspectNode(node.id);
        }}
        // Right-clicking highlights the card for Edit/Link/Jump/Delete without changing
        // the nesting target (#127).
        onNodeContextMenu={(event, node) => {
          event.preventDefault();
          cancelLinking();
          clearSelectedEdges();
          setSelectedNode(node.id);
          setContextMenu({ kind: 'card', nodeId: node.id, x: event.clientX, y: event.clientY });
        }}
        onEdgeClick={(event) => {
          closeContextMenu();
          if (activeLinkingSourceNode) {
            cancelLinking();
          }
          // Clicking an SVG edge path does not consistently move focus to the
          // focusable `<g class="react-flow__edge">` in WebKit; focus it so
          // scoped Backspace/Delete and Escape work immediately after a click (#221).
          const edgeElement =
            event.target instanceof Element
              ? event.target.closest<SVGElement | HTMLElement>('.react-flow__edge')
              : null;
          if (edgeElement && document.activeElement !== edgeElement) {
            edgeElement.focus({ preventScroll: true });
          }
        }}
        onEdgeContextMenu={(event, edge) => {
          event.preventDefault();
          cancelLinking();
          setSelectedNode(null);
          setSelectedEdgeIds(new Set([edge.id]));
          setContextMenu({ kind: 'edge', edgeId: edge.id, x: event.clientX, y: event.clientY });
        }}
        onPaneClick={() => {
          focusCanvasSection();
          clickSequenceRef.current = null;
          closeContextMenu();
          if (activeLinkingSourceNode) {
            cancelLinking();
            return;
          }
          if (hasSelectedEdge) clearSelectedEdges();
          selectNode(null);
        }}
        onPaneContextMenu={(event) => {
          event.preventDefault();
          if (!notebook) return;
          cancelLinking();
          const flowPos = screenToFlowRef.current?.({
            x: event.clientX,
            y: event.clientY,
          });
          setContextMenu({
            kind: 'pane',
            x: event.clientX,
            y: event.clientY,
            flowX: flowPos?.x ?? event.clientX,
            flowY: flowPos?.y ?? event.clientY,
          });
        }}
        onNodeDragStart={(event, node) => {
          clickSequenceRef.current = null;
          const existing = useStudySyncStore
            .getState()
            .nodes.find((candidate) => candidate.id === node.id);
          const origin = existing
            ? { posX: existing.posX, posY: existing.posY }
            : { posX: node.position.x, posY: node.position.y };
          const touch = isTouchDragEvent(event);
          markNodeDragging(
            node.id,
            origin,
            touch ? 'touch' : 'mouse',
            touch ? changedTouchIds(event) : undefined,
          );
        }}
        onNodeDragStop={(event, node) => {
          if (isCancelDragEvent(event)) {
            cancelNodeDrag(node.id);
            return;
          }
          const current = useStudySyncStore
            .getState()
            .nodes.find((candidate) => candidate.id === node.id);
          settleNodeDrag(
            node.id,
            current
              ? { posX: current.posX, posY: current.posY }
              : { posX: node.position.x, posY: node.position.y },
          );
        }}
        onMoveEnd={(_event, viewport) => void saveViewport(viewport)}
        {...(initialViewport ? { defaultViewport: initialViewport } : {})}
        minZoom={MIN_REVEAL_ZOOM}
        maxZoom={2.5}
        multiSelectionKeyCode={null}
        // Both card and link deletion route through the command registry (`edit.deleteCard`)
        // with `canvasKeyboardScope`, so Backspace/Delete never fires globally from the
        // reader, a collapsed MindMap, or behind a modal dialog (#123, #221).
        deleteKeyCode={null}
      >
        <svg aria-hidden="true" className="pointer-events-none absolute size-0 overflow-hidden">
          <defs>
            <marker
              id={`${markerPrefix}-nesting`}
              className="mindmap-arrowhead mindmap-arrowhead--nesting"
              markerWidth="12"
              markerHeight="12"
              viewBox="-10 -6 11 12"
              markerUnits="userSpaceOnUse"
              orient="auto-start-reverse"
              refX="0"
              refY="0"
            >
              <path d="M -9 -4.5 L 0 0 L -9 4.5 Z" />
            </marker>
            <marker
              id={`${markerPrefix}-cross`}
              className="mindmap-arrowhead mindmap-arrowhead--cross"
              markerWidth="12"
              markerHeight="12"
              viewBox="-10 -6 11 12"
              markerUnits="userSpaceOnUse"
              orient="auto-start-reverse"
              refX="0"
              refY="0"
            >
              <path d="M -9 -4.5 L 0 0 L -9 4.5 Z" />
            </marker>
            <marker
              id={`${markerPrefix}-selected`}
              className="mindmap-arrowhead mindmap-arrowhead--selected"
              markerWidth="12"
              markerHeight="12"
              viewBox="-10 -6 11 12"
              markerUnits="userSpaceOnUse"
              orient="auto-start-reverse"
              refX="0"
              refY="0"
            >
              <path d="M -9 -4.5 L 0 0 L -9 4.5 Z" />
            </marker>
          </defs>
        </svg>
        <Background />
        <Controls />
        {!isEmpty && <MiniMap pannable zoomable />}
        <RevealOnRequest open={open} />
        <FlowBridge
          open={open}
          nodeCount={nodes.length}
          sectionRef={sectionRef}
          screenToFlowRef={screenToFlowRef}
        />
      </ReactFlow>
      {cardsNeedingReviewCount > 0 && (
        <div
          role="status"
          data-testid="mindmap-needs-review-count"
          className="pointer-events-none absolute top-2 right-2 z-20 rounded-md border border-destructive/30 bg-background/95 px-2.5 py-1 text-xs font-medium text-destructive shadow-xs backdrop-blur-xs"
        >
          {cardsNeedingReviewCount}{' '}
          {cardsNeedingReviewCount === 1 ? 'card source needs' : 'card sources need'} review
        </div>
      )}
      {activeLinkingSourceNode && (
        <LinkCardPicker
          sourceTitle={cardById.get(activeLinkingSourceNode.cardId)?.title ?? ''}
          candidates={linkCandidates}
          onSelect={(targetNodeId) => completeLinking(targetNodeId, true)}
          onCancel={() => cancelLinking(true)}
        />
      )}
      {isEmpty && (
        <EmptyCanvasHint
          canCreate={notebook !== null}
          onNewCard={() => {
            runCommand('edit.newCard', 'toolbar');
          }}
        />
      )}
      {copyFeedback && (
        <div
          role="status"
          aria-live="polite"
          data-testid="mindmap-copy-status"
          className={
            copyFeedback.kind === 'failed'
              ? 'pointer-events-none absolute top-2 left-2 z-20 rounded-md border border-destructive/30 bg-background/95 px-2.5 py-1 text-xs font-medium text-destructive shadow-xs backdrop-blur-xs'
              : 'pointer-events-none absolute top-2 left-2 z-20 rounded-md border bg-background/95 px-2.5 py-1 text-xs font-medium text-foreground shadow-xs backdrop-blur-xs'
          }
        >
          {copyFeedback.message}
        </div>
      )}
      {activeCardMenu && (
        <CardContextMenu
          x={activeCardMenu.x}
          y={activeCardMenu.y}
          hasSource={activeCardMenu.card.annotationIds.length > 0}
          canLink={nodes.length >= 2}
          onEdit={() => {
            closeContextMenu();
            runCommand('edit.editCard', 'toolbar');
          }}
          onLink={() => {
            closeContextMenu();
            runCommand('edit.linkCard', 'toolbar');
          }}
          onJump={() => {
            closeContextMenu();
            jumpToNode(activeCardMenu.nodeId);
          }}
          onCopyMarkdown={() => {
            const verificationByDocId = useStudySyncStore.getState().anchorVerificationByDocumentId;
            const markdown = formatCardMarkdown(activeCardMenu.card, {
              annotations,
              documents,
              nodeId: activeCardMenu.nodeId,
              nodes,
              edges,
              cards,
              isNeedsReview: (annotation) =>
                isAnnotationNeedsReview(annotation, documents, verificationByDocId),
            });
            closeContextMenu();
            void handleCopyCardMarkdown(markdown);
          }}
          onDelete={() => {
            closeContextMenu();
            runCommand('edit.deleteCard', 'toolbar');
          }}
          onClose={closeContextMenu}
        />
      )}
      {activeEdgeMenu && (
        <EdgeContextMenu
          x={activeEdgeMenu.x}
          y={activeEdgeMenu.y}
          onDelete={() => {
            runCommand('edit.deleteCard', 'toolbar');
          }}
          onClose={closeContextMenu}
        />
      )}
      {activePaneMenu && (
        <PaneContextMenu
          x={activePaneMenu.x}
          y={activePaneMenu.y}
          onNewCardHere={() => {
            const position = { x: activePaneMenu.flowX, y: activePaneMenu.flowY };
            closeContextMenu();
            void createOwnCard({ position });
          }}
          onClose={closeContextMenu}
        />
      )}
    </section>
  );
}

/** Onboarding hint shown while a notebook has no cards (#120, #186). */
function EmptyCanvasHint({ canCreate, onNewCard }: { canCreate: boolean; onNewCard: () => void }) {
  const excerpt = commandDefinition('edit.excerpt');
  const shortcut = excerpt.shortcut ? formatShortcut(excerpt.shortcut) : null;
  const newCard = commandDefinition('edit.newCard');
  return (
    <div
      data-testid="mindmap-empty-hint"
      className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-6 select-none"
    >
      <div className="flex max-w-xs flex-col items-center gap-3 rounded-md bg-background/90 px-4 py-3 text-center text-sm text-muted-foreground">
        <p>
          Select text in the reader and choose{' '}
          <span className="font-medium text-foreground">{excerpt.title}</span>
          {shortcut && (
            <>
              {' '}
              (<kbd className="font-sans text-foreground">{shortcut}</kbd>)
            </>
          )}{' '}
          to add an excerpt, or double-click the canvas to add your own card.
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!canCreate}
          title={commandTooltip(newCard.title, 'edit.newCard')}
          className="pointer-events-auto text-foreground"
          onClick={onNewCard}
        >
          <Plus className="size-3.5" />
          {newCard.title}
        </Button>
      </div>
    </div>
  );
}

function PaneContextMenu({
  x,
  y,
  onNewCardHere,
  onClose,
}: {
  x: number;
  y: number;
  onNewCardHere: () => void;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const first = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]');
    first?.focus();

    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      onClose();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [onClose]);

  const left =
    typeof window === 'undefined' ? x : Math.max(8, Math.min(x, window.innerWidth - 208));
  const top = typeof window === 'undefined' ? y : Math.max(8, Math.min(y, window.innerHeight - 64));

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="Canvas actions"
      data-testid="canvas-context-menu"
      style={{ left, top }}
      className="fixed z-50 min-w-48 rounded-md border bg-background p-1 text-foreground shadow-md"
    >
      <button
        type="button"
        role="menuitem"
        className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground focus:outline-none"
        onClick={onNewCardHere}
      >
        <Plus className="size-3.5 shrink-0" />
        <span className="flex-1">New Card Here</span>
      </button>
    </div>
  );
}

function CardContextMenu({
  x,
  y,
  hasSource,
  canLink,
  onEdit,
  onLink,
  onJump,
  onCopyMarkdown,
  onDelete,
  onClose,
}: {
  x: number;
  y: number;
  hasSource: boolean;
  canLink: boolean;
  onEdit: () => void;
  onLink: () => void;
  onJump: () => void;
  onCopyMarkdown: () => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const editDef = commandDefinition('edit.editCard');
  const linkDef = commandDefinition('edit.linkCard');
  const deleteDef = commandDefinition('edit.deleteCard');
  const editShortcut = editDef.shortcut ? formatShortcut(editDef.shortcut) : null;
  const linkShortcut = linkDef.shortcut ? formatShortcut(linkDef.shortcut) : null;
  const deleteShortcut = deleteDef.shortcut ? formatShortcut(deleteDef.shortcut) : null;

  useEffect(() => {
    const first = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]');
    first?.focus();

    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      onClose();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [onClose]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ??
        [],
    );
    if (items.length === 0) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    const next = (current + delta + items.length) % items.length;
    items[next]?.focus();
  };

  // Clamp coordinates so the menu stays on screen even near viewport edges.
  const left =
    typeof window === 'undefined' ? x : Math.max(8, Math.min(x, window.innerWidth - 208));
  const top =
    typeof window === 'undefined' ? y : Math.max(8, Math.min(y, window.innerHeight - 180));

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="Card actions"
      data-testid="card-context-menu"
      style={{ left, top }}
      className="fixed z-50 min-w-48 rounded-md border bg-background p-1 text-foreground shadow-md"
      onKeyDown={handleKeyDown}
    >
      <button
        type="button"
        role="menuitem"
        className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground focus:outline-none"
        onClick={onEdit}
      >
        <Pencil className="size-3.5 shrink-0" />
        <span className="flex-1">{editDef.title}</span>
        {editShortcut && <kbd className="font-sans text-muted-foreground">{editShortcut}</kbd>}
      </button>
      <button
        type="button"
        role="menuitem"
        disabled={!canLink}
        aria-disabled={!canLink || undefined}
        className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent"
        onClick={onLink}
      >
        <Waypoints className="size-3.5 shrink-0" />
        <span className="flex-1">{linkDef.title}</span>
        {linkShortcut && <kbd className="font-sans text-muted-foreground">{linkShortcut}</kbd>}
      </button>
      {hasSource && (
        <button
          type="button"
          role="menuitem"
          className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground focus:outline-none"
          onClick={onJump}
        >
          <Link2 className="size-3.5 shrink-0" />
          <span className="flex-1">Jump to Source</span>
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground focus:outline-none"
        onClick={onCopyMarkdown}
      >
        <Copy className="size-3.5 shrink-0" />
        <span className="flex-1">Copy as Markdown</span>
      </button>
      <div role="separator" className="my-1 h-px bg-border" />
      <button
        type="button"
        role="menuitem"
        className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs text-destructive hover:bg-accent focus:bg-accent focus:outline-none"
        onClick={onDelete}
      >
        <Trash2 className="size-3.5 shrink-0" />
        <span className="flex-1">{deleteDef.title}</span>
        {deleteShortcut && <kbd className="font-sans text-muted-foreground">{deleteShortcut}</kbd>}
      </button>
    </div>
  );
}

function EdgeContextMenu({
  x,
  y,
  onDelete,
  onClose,
}: {
  x: number;
  y: number;
  onDelete: () => void;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const deleteDef = commandDefinition('edit.deleteCard');
  const deleteShortcut = deleteDef.shortcut ? formatShortcut(deleteDef.shortcut) : null;

  useEffect(() => {
    const first = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]');
    first?.focus();

    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      onClose();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [onClose]);

  const left =
    typeof window === 'undefined' ? x : Math.max(8, Math.min(x, window.innerWidth - 208));
  const top = typeof window === 'undefined' ? y : Math.max(8, Math.min(y, window.innerHeight - 64));

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="Link actions"
      data-testid="edge-context-menu"
      style={{ left, top }}
      className="fixed z-50 min-w-48 rounded-md border bg-background p-1 text-foreground shadow-md"
    >
      <button
        type="button"
        role="menuitem"
        data-command-delete-link=""
        className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs text-destructive hover:bg-accent focus:bg-accent focus:outline-none"
        onClick={onDelete}
      >
        <Trash2 className="size-3.5 shrink-0" />
        <span className="flex-1">Delete Link</span>
        {deleteShortcut && <kbd className="font-sans text-muted-foreground">{deleteShortcut}</kbd>}
      </button>
    </div>
  );
}

/**
 * Bridges React Flow's viewport instance to the enclosing pane:
 * - exposes `screenToFlowPosition` for double-click and pane context menus
 * - registers focus-scoped canvas zoom commands (`view.zoomIn`, `view.zoomOut`,
 *   `view.actualSize`, `view.zoomToFit`) so ⌘+/−/0/8 zoom the canvas while focus
 *   is in the MindMap instead of resizing the reader (#217)
 * - handles WebKit trackpad pinch (`gesture*`) and ⌘/Shift wheel gestures (#199)
 */
function FlowBridge({
  open,
  nodeCount,
  sectionRef,
  screenToFlowRef,
}: {
  open: boolean;
  nodeCount: number;
  sectionRef: RefObject<HTMLElement | null>;
  screenToFlowRef: RefObject<
    ((position: { x: number; y: number }) => { x: number; y: number }) | null
  >;
}) {
  const { screenToFlowPosition, zoomIn, zoomOut, zoomTo, fitView, getViewport, setViewport } =
    useReactFlow();
  const domNode = useStore((state) => state.domNode);
  const zoom = useStore((state) => state.transform[2]);
  const minZoom = useStore((state) => state.minZoom);
  const maxZoom = useStore((state) => state.maxZoom);

  useEffect(() => {
    screenToFlowRef.current = screenToFlowPosition;
    return () => {
      screenToFlowRef.current = null;
    };
  }, [screenToFlowPosition, screenToFlowRef]);

  useCanvasGestures({
    open,
    domNode,
    minZoom,
    maxZoom,
    getViewport,
    setViewport,
  });

  const canvasFocusScope = () => (open ? sectionRef.current : null);
  const canZoomIn = zoom < maxZoom - 1e-4;
  const canZoomOut = zoom > minZoom + 1e-4;

  useCommands(
    {
      'view.zoomIn': {
        run: () => {
          void zoomIn();
        },
        enabled: canZoomIn,
        title: 'Zoom In',
        focusScope: canvasFocusScope,
      },
      'view.zoomOut': {
        run: () => {
          void zoomOut();
        },
        enabled: canZoomOut,
        title: 'Zoom Out',
        focusScope: canvasFocusScope,
      },
      'view.actualSize': {
        run: () => {
          void zoomTo(1);
        },
        enabled: true,
        title: 'Actual Size',
        focusScope: canvasFocusScope,
      },
      'view.zoomToFit': {
        run: () => {
          void fitView();
        },
        enabled: nodeCount > 0,
        title: 'Zoom to Fit',
        focusScope: canvasFocusScope,
      },
    },
    open,
  );

  return null;
}

/** Pans to a card the store asks to reveal, if it is not already fully in view. */
function RevealOnRequest({ open }: { open: boolean }) {
  const request = useStudySyncStore((state) => state.revealRequest);
  const node = useStudySyncStore((state) =>
    request ? state.nodes.find((candidate) => candidate.id === request.nodeId) : undefined,
  );
  const completeReveal = useStudySyncStore((state) => state.completeReveal);
  const domNode = useStore((state) => state.domNode);
  // A pane that has only just expanded may not be laid out yet; its next
  // measurement runs this again.
  const paneWidth = useStore((state) => state.width);
  const paneHeight = useStore((state) => state.height);
  const { getInternalNode, getViewport, setViewport } = useReactFlow();

  useEffect(() => {
    if (!request || !open) return;
    if (!node) {
      completeReveal(request.nonce);
      return;
    }
    const pane = domNode?.getBoundingClientRect();
    if (!pane || pane.width === 0 || pane.height === 0) return;
    const size = getInternalNode(node.id)?.measured;
    const next = viewportRevealing(
      {
        x: node.posX,
        y: node.posY,
        width: size?.width ?? UNMEASURED_CARD.width,
        height: size?.height ?? UNMEASURED_CARD.height,
      },
      getViewport(),
      pane,
    );
    if (next) {
      void setViewport(next, { duration: prefersReducedMotion() ? 0 : REVEAL_DURATION_MS });
    }
    completeReveal(request.nonce);
  }, [
    request,
    open,
    node,
    domNode,
    paneWidth,
    paneHeight,
    completeReveal,
    getInternalNode,
    getViewport,
    setViewport,
  ]);

  return null;
}
